/**
 * sync_live.mjs
 * ─────────────────────────────────────────────────────────────────────────────
 * Dedicated Live Event & Active Weekend Engine for HYROX stats aggregator.
 *
 * Architecture:
 *  1. Discovers currently active / live races (e.g. Season 26/27 Tenerife, Washington DC).
 *  2. Uses direct URL-based GET navigation (?event=...&search[sex]=...&num_results=100&page=...)
 *     which is 10x faster, completely avoids flaky DOM clicks, and fetches 100 athletes/page.
 *  3. Auto-registers & updates races in `hyrox_races` with status = 'live'.
 *  4. Sequentially processes races and active waves to prevent race conditions.
 *  5. Parses split times, rankings, bibs, and penalties from detail pages.
 *  6. Upserts results with ON CONFLICT (race_id, full_name, division) DO UPDATE.
 *  7. Automatically updates `athletes_count` and `updated_at` in `hyrox_races`.
 *
 * Usage:
 *   node sync_live.mjs                  # Full live sync to Supabase
 *   node sync_live.mjs --test           # Dry-run (scrape without DB writes)
 *   node sync_live.mjs --race=tenerife  # Sync only Tenerife
 *   node sync_live.mjs --splits=50      # Deep splits limit per division (default 50)
 * ─────────────────────────────────────────────────────────────────────────────
 */

import dotenv from 'dotenv';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { createClient } from '@libsql/client';
import { reconnectingClient } from './scripts/lib/db_retry.mjs';
import { createMikaClient } from './scripts/lib/mika_http.mjs';
import { assignDistinctNames, baseIdp, divisionLabel as waveDivision, extraWavesFor, isOverallWave, isTestResult, normalizeFinishTime, parseListPage, reassignByOwner, resolveCalendarRace, waveFamily } from './scripts/lib/mika_list.mjs';
import { raceOwners } from './scripts/lib/overall_owners.mjs';
import { relocateResult } from './scripts/lib/misfiled.mjs';
import { STALE_MINUTES, STARTLIST_DDL, looksUnmatched, raceInStartlistWindow, racingFreshness, recordPassStats, refreshRacing, removeOldStartlists, syncStartlist } from './scripts/lib/live_tracking.mjs';
import { laneFilter } from './scripts/lib/live_planner.mjs';
import { cleanDisqualReason } from './scripts/lib/athlete_update_sql.mjs';
import { upsertRaceCodes } from './scripts/lib/race_codes.mjs';
import { refreshRaceDivisionCounts } from './scripts/lib/race_division_counts.mjs';
import { dsqCandidates, parseDsqDetail } from './scripts/lib/live_dsq.mjs';
import { collapseRepeatedMembers } from './scripts/lib/extra_results.mjs';

dotenv.config();

// Every mika:timing page load goes through the shared self-tuning pacer (scripts/lib/mika_http.mjs):
// steady spacing below the firewall limit, and a 403 is waited out instead of failing the page.
const mika = createMikaClient({ rate: 2, maxRate: 5 });

async function mikaGoto(page, url, options) {
  let response = null;
  await mika.paced(async () => {
    response = await page.goto(url, options);
    return response?.status() ?? 0;
  });
  return response;
}

const TURSO_URL = process.env.TURSO_DATABASE_URL;
const TURSO_TOKEN = process.env.TURSO_AUTH_TOKEN;
const PROJECT_REF = process.env.SUPABASE_PROJECT_REF;
const TOKEN = process.env.SUPABASE_ACCESS_TOKEN;

// Waits out "database is locked" (another job writing) and dropped connections instead of failing the pass.
const turso = (TURSO_URL && TURSO_TOKEN)
  ? reconnectingClient(() => createClient({ url: TURSO_URL, authToken: TURSO_TOKEN }), { retries: 4, delayMs: 1500 })
  : null;

const IS_TEST = process.argv.includes('--test') || process.argv.includes('--dry-run');
const FORCE_RACE = process.argv.find(arg => arg.startsWith('--race='))?.split('=')[1]
                   || (process.argv.includes('--race') ? process.argv[process.argv.indexOf('--race') + 1] : null);

const splitsLimitArg = process.argv.find(arg => arg.startsWith('--splits='))?.split('=')[1]
                       || (process.argv.includes('--splits') ? process.argv[process.argv.indexOf('--splits') + 1] : null);
const DEEP_SPLITS_LIMIT = splitsLimitArg ? (splitsLimitArg === 'all' || splitsLimitArg === 'Infinity' ? Infinity : parseInt(splitsLimitArg, 10)) : Infinity;
// --until <unix seconds>: after this, only list pages are read; detail pages left over are filled by the backfill.
const untilArg = process.argv.find(arg => arg.startsWith('--until='))?.split('=')[1]
                 || (process.argv.includes('--until') ? process.argv[process.argv.indexOf('--until') + 1] : null);
const DETAIL_DEADLINE = untilArg ? parseInt(untilArg, 10) * 1000 : Infinity;

// Lanes (scripts/lib/live_planner.mjs): --races=a,b syncs only those races, --exclude=c,d all others.
const listArg = (name) => process.argv.find(arg => arg.startsWith(`--${name}=`))?.split('=')[1]?.split(',').filter(Boolean) || null;
const LANE_RACES = listArg('races');
const LANE_EXCLUDE = listArg('exclude');
const IS_LANE = Boolean(LANE_RACES || LANE_EXCLUDE);
const LANE_IDLE_FILE = '.live-lane-idle';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('\n' + '='.repeat(68));
console.log('  ⚡ HYROX LIVE & WEEKEND RACE ENGINE');
console.log('  Target: Active Live Heats (Season 9 / Current Weekends)');
console.log(`  Mode:   ${IS_TEST ? 'DRY-RUN (No DB Writes)' : (turso ? 'LIVE → Turso Cloud ⚡' : 'LIVE → Supabase')}`);
if (FORCE_RACE) console.log(`  Filter: "${FORCE_RACE}"`);
console.log('='.repeat(68) + '\n');

if (!IS_TEST && !turso && (!PROJECT_REF || !TOKEN)) {
  console.error('❌ Missing TURSO_DATABASE_URL or SUPABASE credentials in .env');
  process.exit(1);
}

// ─────────────────────────────────────────────────────────────────────────────
// Database Query Runner (Turso Cloud primary, with Supabase fallback)
// ─────────────────────────────────────────────────────────────────────────────
async function runQuery(sql, retries = 3, delayMs = 1500) {
  const isSelect = sql.trim().toUpperCase().startsWith('SELECT');
  if (IS_TEST && !isSelect) return [{ count: 0 }];

  if (turso) {
    const cleanSql = sql
      .replace(/::text/gi, '')
      .replace(/\bNOW\(\)/gi, 'CURRENT_TIMESTAMP')
      .replace(/\bON CONFLICT \(race_id, full_name, division\)/gi, 'ON CONFLICT (race_id, full_name COLLATE NOCASE, division)');

    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const res = await turso.execute(cleanSql);
        return res.rows;
      } catch (err) {
        if (attempt < retries) {
          await sleep(delayMs);
          delayMs *= 2;
          continue;
        }
        throw new Error(`Turso error: ${err.message}`);
      }
    }
  }

  // 2. Fallback: Supabase SQL API
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(
        `https://api.supabase.com/v1/projects/${PROJECT_REF}/database/query`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ query: sql }),
        }
      );

      if (res.status === 429 || res.status >= 500) {
        const errText = await res.text().catch(() => '');
        console.warn(`   ⚠️ Supabase rate-limit/error (${res.status}) attempt ${attempt}/${retries}. Retrying in ${delayMs}ms...`);
        if (attempt < retries) {
          await sleep(delayMs);
          delayMs *= 2;
          continue;
        }
        throw new Error(`Supabase (${res.status}): ${errText.slice(0, 200)}`);
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Supabase error (${res.status}): ${errText.slice(0, 250)}`);
      }

      return res.json();
    } catch (err) {
      if (attempt < retries && (err.message.includes('429') || err.message.includes('fetch failed'))) {
        await sleep(delayMs);
        delayMs *= 2;
        continue;
      }
      throw err;
    }
  }
}

function esc(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') return isNaN(val) ? 'NULL' : String(val);
  return `'${String(val).replace(/'/g, "''")}'`;
}

function timeToSeconds(timeStr) {
  if (!timeStr || typeof timeStr !== 'string') return 0;
  const parts = timeStr.trim().split(':').map(Number);
  if (parts.some(isNaN)) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

function secondsToTime(seconds) {
  if (isNaN(seconds) || seconds < 0) return null;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Scrape Single Wave via Direct GET URL
// ─────────────────────────────────────────────────────────────────────────────
async function scrapeWaveDirect(page, seasonSlug, raceId, waveText, waveVal, sex) {
  const athletes = [];
  const sexParam = sex ? `&search[sex]=${sex}` : '';
  let baseLabel = waveText.replace(/\s*-\s*(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)/i, '').trim();
  let divisionLabel = baseLabel;
  if (sex === 'M') divisionLabel = `${baseLabel} MEN`;
  else if (sex === 'W') divisionLabel = `${baseLabel} WOMEN`;
  else if (sex === 'X') divisionLabel = `${baseLabel} MIXED`;
  divisionLabel = divisionLabel.toUpperCase().trim();

  const MAX_PAGES = 300; // safety stop only; the real end is a page with fewer than 100 rows
  let shownPages = '?';
  // complete: the list was read to its last page (used before treating unlisted results as dropped).
  athletes.complete = false;

  for (let p = 1, attempt = 1; p <= MAX_PAGES; ) {
    const url = `https://results.hyrox.com/${seasonSlug}/?event=${waveVal}&pid=list&num_results=100${sexParam}&page=${p}`;
    try {
      await mikaGoto(page, url, { waitUntil: 'domcontentloaded', timeout: 15000 });
      await sleep(1000);

      // Page count from the pagination bar, for the progress line only (the bar may not list every page).
      if (p === 1) {
        shownPages = await page.evaluate(() => {
          const pageItems = Array.from(document.querySelectorAll('.pages li, .pagination li')).map(p => p.innerText.trim());
          const numPages = pageItems.filter(t => /^\d+$/.test(t));
          return numPages.length ? Math.max(...numPages.map(Number)) : 1;
        });
      }

      const { list: pageAthletes, listed } = await page.evaluate(({ rId, divLabel, genderCode, sSlug }) => {
        const items = Array.from(document.querySelectorAll('li.list-group-item:not(.list-group-header)'));
        const list = [];
        let listed = 0; // every result row on the page, including ones skipped below
        for (const item of items) {
          const link = item.querySelector('a[href*="content=detail"]');
          if (!link) continue;
          listed++;
          const rawFullName = link.textContent?.trim() || '';
          const fullName = rawFullName.replace(/\s*\([A-Za-z]{2,3}\)$/i, '').trim();
          if (!fullName) continue;

          const rankEl = item.querySelector('.type-place.place-primary, .type-place');
          const rankText = rankEl?.textContent?.replace(/Rank/gi, '')?.trim();
          const rank = rankText ? parseInt(rankText, 10) : null;

          const timeEl = item.querySelector('.type-time');
          const rawTime = timeEl?.textContent?.replace(/Total|Finish\s*Time/gi, '')?.trim();

          const ageEl = item.querySelector('.type-age_class');
          const ageGroup = ageEl?.textContent?.replace(/Age\s*Group/gi, '')?.trim() || null;

          const bibEl = item.querySelector('.type-start_number');
          const bib = bibEl?.textContent?.replace(/Start\s*Number|Bib/gi, '')?.trim() || null;

          const natEl = item.querySelector('.nation__abbr, .nation__icon, .country-flag, .type-nation');
          const nation = natEl ? (natEl.getAttribute('title') || natEl.textContent)?.trim()?.slice(0, 3)?.toUpperCase() : (rawFullName.match(/\(([A-Za-z]{2,3})\)$/)?.[1]?.toUpperCase() || 'XX');

          const href = link.getAttribute('href') || '';
          const cleanHref = href.startsWith('/') ? href.slice(1) : href;
          const detailUrl = href.startsWith('http') ? href : `https://results.hyrox.com/${sSlug}/${cleanHref}`;
          const idpMatch = href.match(/idp=([A-Za-z0-9_]+)/);
          const mikaIdp = idpMatch ? idpMatch[1] : null;

          list.push({
            race_id: rId,
            full_name: fullName,
            detail_url: detailUrl,
            overall_rank: isNaN(rank) ? null : rank,
            total_time: rawTime || null,
            age_group: ageGroup,
            bib_number: bib,
            nationality: nation || 'XX',
            division: divLabel,
            gender: genderCode,
            mika_idp: mikaIdp,
          });
        }
        return { list, listed };
      }, { rId: raceId, divLabel: divisionLabel, genderCode: sex || 'M', sSlug: seasonSlug });

      if (listed === 0) { athletes.complete = true; break; }

      // One spelling per team: mika's lists write "A, B" or "A, A, B, B", which stored two rows for one team.
      athletes.push(...pageAthletes.map((a) => ({ ...a, full_name: collapseRepeatedMembers(a.full_name, a.division), total_time: normalizeFinishTime(a.total_time) })));
      if (pageAthletes.length < listed) {
        console.log(`\n      ⚠️ [${divisionLabel}] page ${p}: ${listed - pageAthletes.length} result(s) without a name skipped`);
      }
      process.stdout.write(`      📄 [${divisionLabel}] Page ${p}/${shownPages} (${athletes.length} athletes)\r`);

      // Last page: fewer than 100 rows on the page itself. Count the page's rows, not the athletes
      // kept: one result without a name used to end the wave early (Mexico City 2026 lost 1,100).
      if (listed < 100) { athletes.complete = true; break; }
      p++;
      attempt = 1;
    } catch (err) {
      console.warn(`\n      ⚠️ Page ${p} load warning (attempt ${attempt}): ${err.message.slice(0, 80)}`);
      // Retry the same page instead of silently dropping the rest of the wave.
      if (attempt >= 3) {
        console.warn(`      ❌ [${divisionLabel}] stopped at page ${p}; the remaining pages are read on the next pass.`);
        break;
      }
      attempt++;
      await sleep(5000);
    }
  }

  // mika's test rows ("Test, Test", "Ament-…") are not results.
  const real = athletes.filter((a) => !isTestResult(a.full_name));
  real.complete = athletes.complete;
  return real;
}

// ─────────────────────────────────────────────────────────────────────────────
// Scrape Splits from Detail Page
// ─────────────────────────────────────────────────────────────────────────────
async function scrapeSplits(page, athlete) {
  if (!athlete.detail_url) return;
  try {
    await mikaGoto(page, athlete.detail_url, { waitUntil: 'domcontentloaded', timeout: 12000 });
    await page.waitForSelector('table tr, .table tr', { timeout: 3000 }).catch(() => {});

    const tableData = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('table tr, .table tr'));
      const data = {};
      for (const r of rows) {
        const th = r.querySelector('th')?.textContent?.trim();
        const td = r.querySelector('td')?.textContent?.trim();
        if (th && td) data[th] = td;
      }
      return data;
    });

    const getVal = (...keys) => {
      for (const k of keys) {
        for (const [tableKey, tableVal] of Object.entries(tableData)) {
          if (tableKey.toLowerCase().includes(k.toLowerCase()) && tableVal && tableVal !== '–' && tableVal !== '-' && tableVal !== '—') {
            return tableVal;
          }
        }
      }
      return null;
    };

    const bib = getVal('Bib Number', 'Startnummer', 'Bib');
    const ageGroup = getVal('Age Group', 'Altersklasse', 'AK');
    const nat = getVal('Nat', 'Nation', 'Country');
    const rankMW = getVal('Rank (M/W)', 'Gender Rank');
    const rankAG = getVal('Rank (AG)', 'Age Group Rank');

    if (bib) athlete.bib_number = bib;
    if (ageGroup) athlete.age_group = ageGroup;
    if (nat) athlete.nationality = nat.slice(0, 3).toUpperCase();
    if (rankMW && !isNaN(parseInt(rankMW, 10))) athlete.division_rank = parseInt(rankMW, 10);
    if (rankAG && !isNaN(parseInt(rankAG, 10))) athlete.age_group_rank = parseInt(rankAG, 10);

    athlete.run_1 = getVal('Running 1');
    athlete.skierg = getVal('SkiErg', '1000m SkiErg');
    athlete.run_2 = getVal('Running 2');
    athlete.sled_push = getVal('Sled Push', '50m Sled Push');
    athlete.run_3 = getVal('Running 3');
    athlete.sled_pull = getVal('Sled Pull', '50m Sled Pull');
    athlete.run_4 = getVal('Running 4');
    athlete.burpee_jumps = getVal('Burpee', '80m Burpee Broad Jump');
    athlete.run_5 = getVal('Running 5');
    athlete.rowing = getVal('Row', '1000m Row');
    athlete.run_6 = getVal('Running 6');
    athlete.farmers_carry = getVal('Farmers', '200m Farmers Carry');
    athlete.run_7 = getVal('Running 7');
    athlete.sandbag_lunges = getVal('Sandbag', '100m Sandbag Lunges');
    athlete.run_8 = getVal('Running 8');
    athlete.wall_balls = getVal('Wall Balls');
    athlete.roxzone = getVal('Roxzone', 'Roxzone Time');
    athlete.run_total = getVal('Run Total');
    athlete.best_run_lap = getVal('Best Run Lap');
    athlete.penalty_time = getVal('Penalty', '*Penalty');
    athlete.bonus_time = getVal('Bonus', '*Bonus');
    athlete.disqual_reason = cleanDisqualReason(getVal('Disqual Reason'));
    athlete.bib_number = athlete.bib_number || getVal('Bib Number', 'Bib', 'Startnummer');

    // Extract station ranks from table rows
    const stationRanks = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('table tr, .table tr'));
      const ranks = {};
      const mapping = [
        ['skierg', 'skierg'],
        ['sled_push', 'sled push'],
        ['sled_pull', 'sled pull'],
        ['burpee_jumps', 'burpee'],
        ['rowing', 'row'],
        ['farmers_carry', 'farmers'],
        ['sandbag_lunges', 'sandbag'],
        ['wall_balls', 'wall balls'],
        ['roxzone', 'roxzone'],
        ['run_total', 'run total'],
        ['best_run_lap', 'best run lap']
      ];
      for (const r of rows) {
        const th = r.querySelector('th')?.textContent?.toLowerCase() || '';
        const lastTd = r.querySelector('td.last, td:last-child')?.textContent?.trim() || '';
        const rankNum = parseInt(lastTd.replace(/[^0-9]/g, ''), 10);
        if (!isNaN(rankNum) && rankNum > 0) {
          for (const [key, term] of mapping) {
            if (th.includes(term) && !ranks[key]) {
              ranks[key] = rankNum;
            }
          }
        }
      }
      return Object.keys(ranks).length > 0 ? JSON.stringify(ranks) : null;
    }).catch(() => null);
    athlete.station_ranks = stationRanks;

    if (!athlete.roxzone || athlete.roxzone === '–') {
      const totalSec = timeToSeconds(athlete.total_time);
      const splits = [
        athlete.run_1, athlete.skierg, athlete.run_2, athlete.sled_push,
        athlete.run_3, athlete.sled_pull, athlete.run_4, athlete.burpee_jumps,
        athlete.run_5, athlete.rowing, athlete.run_6, athlete.farmers_carry,
        athlete.run_7, athlete.sandbag_lunges, athlete.run_8, athlete.wall_balls
      ].map(timeToSeconds);

      if (totalSec > 0 && splits.every(s => s > 0)) {
        const sumSplits = splits.reduce((a, b) => a + b, 0);
        const diff = totalSec - sumSplits;
        if (diff >= 0 && diff < totalSec) {
          athlete.roxzone = secondsToTime(diff);
        }
      }
    }
  } catch (e) {}
}

// ─────────────────────────────────────────────────────────────────────────────
// Upsert Athletes to Supabase
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Two different athletes with one name in one division would share a database row (the later one
 * overwrote the earlier). Give the later one a "(bib N)" or "(#idp)" name, keeping names already stored.
 */
async function separateSameNames(athletes) {
  const raceId = athletes[0].race_id;
  const nameOfIdp = new Map();
  const ownerOfName = new Map();
  const idps = [...new Set(athletes.map(a => a.mika_idp).filter(Boolean))];
  const names = [...new Set(athletes.map(a => a.full_name.trim().toLowerCase()))];
  for (let i = 0; i < idps.length; i += 300) {
    const rows = await runQuery(`SELECT mika_idp, full_name FROM hyrox_athlete_results
      WHERE race_id = ${esc(raceId)} AND mika_idp IN (${idps.slice(i, i + 300).map(esc).join(',')})`);
    for (const r of rows || []) nameOfIdp.set(String(r.mika_idp), String(r.full_name));
  }
  for (let i = 0; i < names.length; i += 300) {
    const rows = await runQuery(`SELECT full_name, division, mika_idp FROM hyrox_athlete_results
      WHERE race_id = ${esc(raceId)} AND lower(full_name) IN (${names.slice(i, i + 300).map(esc).join(',')})`);
    for (const r of rows || []) {
      ownerOfName.set(`${String(r.full_name).trim().toLowerCase()}|${r.division}`, r.mika_idp == null ? null : String(r.mika_idp));
    }
  }
  const out = assignDistinctNames(athletes, { nameOfIdp, ownerOfName });
  const renamed = out.filter((a, i) => a.full_name !== athletes[i].full_name).length;
  if (renamed) console.log(`\n      👥 ${renamed} athlete(s) share a name with another athlete: stored with their bib`);
  return out;
}

async function upsertLiveAthletes(athletes) {
  if (athletes.length === 0 || IS_TEST) return;
  athletes = await separateSameNames(athletes);

  // Deduplicate within batch to prevent collisions on both (race, name, div) and (race, mika_idp)
  const uniqueMap = new Map();
  const idpSeen = new Map();
  for (const a of athletes) {
    const key = `${a.race_id}:::${a.full_name.trim().toLowerCase()}:::${a.division}`;
    const idpKey = a.mika_idp ? `${a.race_id}:::${a.mika_idp}` : null;

    if (idpKey && idpSeen.has(idpKey)) {
      const prevKey = idpSeen.get(idpKey);
      const prev = uniqueMap.get(prevKey);
      if (a.total_time && !prev?.total_time) {
        uniqueMap.delete(prevKey);
        uniqueMap.set(key, a);
        idpSeen.set(idpKey, key);
      }
      continue;
    }

    if (!uniqueMap.has(key) || (a.total_time && !uniqueMap.get(key)?.total_time)) {
      uniqueMap.set(key, a);
      if (idpKey) idpSeen.set(idpKey, key);
    }
  }
  const cleanAthletes = Array.from(uniqueMap.values());

  const CHUNK = 50;
  for (let i = 0; i < cleanAthletes.length; i += CHUNK) {
    const batch = cleanAthletes.slice(i, i + CHUNK);

    // 🛡️ Pre-align existing rows in DB where mika_idp matches but full_name or division was changed by MikaTiming
    const idpAthletes = batch.filter(a => a.mika_idp);
    if (idpAthletes.length > 0) {
      const idpValues = idpAthletes.map(a => esc(a.mika_idp)).join(',');
      const raceIdEsc = esc(batch[0].race_id);
      try {
        const existingRows = await runQuery(`
          SELECT id, mika_idp, full_name, division 
          FROM hyrox_athlete_results 
          WHERE race_id = ${raceIdEsc} AND mika_idp IN (${idpValues})
        `);

        if (existingRows && existingRows.length > 0) {
          const idpToScraped = new Map(idpAthletes.map(a => [a.mika_idp, a]));
          for (const row of existingRows) {
            const scraped = idpToScraped.get(row.mika_idp);
            if (scraped && (scraped.full_name !== row.full_name || scraped.division !== row.division)) {
              await runQuery(`
                UPDATE hyrox_athlete_results 
                SET full_name = ${esc(scraped.full_name)}, division = ${esc(scraped.division)} 
                WHERE id = ${row.id}
              `);
            }
          }
        }
      } catch (err) {
        // Not fatal (the insert below still runs), but a failed rename can leave one result in two
        // rows, so it is logged; verify_race_counts.mjs removes such duplicates after the race.
        console.log(`\n      ⚠️ Could not align stored rows by mika id: ${err.message.slice(0, 120)}`);
      }
    }

    const rows = batch.map(a => `(
      ${esc(a.race_id)}, ${esc(a.full_name)}, ${esc(a.bib_number)},
      ${esc(a.nationality)}, ${esc(a.gender)}, ${esc(a.age_group)}, ${esc(a.division)},
      ${esc(a.total_time)}, ${a.overall_rank ?? 'NULL'}, ${a.division_rank ?? a.overall_rank ?? 'NULL'}, ${a.age_group_rank ?? 'NULL'},
      ${esc(a.run_1)}, ${esc(a.run_2)}, ${esc(a.run_3)}, ${esc(a.run_4)},
      ${esc(a.run_5)}, ${esc(a.run_6)}, ${esc(a.run_7)}, ${esc(a.run_8)},
      ${esc(a.skierg)}, ${esc(a.sled_push)}, ${esc(a.sled_pull)}, ${esc(a.burpee_jumps)},
      ${esc(a.rowing)}, ${esc(a.farmers_carry)}, ${esc(a.sandbag_lunges)}, ${esc(a.wall_balls)},
      ${esc(a.roxzone)}, ${esc(a.mika_idp)},
      ${esc(a.run_total)}, ${esc(a.best_run_lap)}, ${esc(a.penalty_time)},
      ${esc(a.bonus_time)}, ${esc(a.disqual_reason)}, ${esc(a.station_ranks)}
    )`).join(',\n');

    const sql = `
      INSERT INTO hyrox_athlete_results (
        race_id, full_name, bib_number,
        nationality, gender, age_group, division,
        total_time, overall_rank, division_rank, age_group_rank,
        run_1, run_2, run_3, run_4, run_5, run_6, run_7, run_8,
        skierg, sled_push, sled_pull, burpee_jumps,
        rowing, farmers_carry, sandbag_lunges, wall_balls, roxzone,
        mika_idp, run_total, best_run_lap, penalty_time, bonus_time, disqual_reason, station_ranks
      ) VALUES ${rows}
      ON CONFLICT (race_id, full_name, division) DO UPDATE SET
        total_time     = EXCLUDED.total_time,
        overall_rank   = EXCLUDED.overall_rank,
        division_rank  = EXCLUDED.division_rank,
        age_group_rank = EXCLUDED.age_group_rank,
        bib_number     = COALESCE(EXCLUDED.bib_number, hyrox_athlete_results.bib_number),
        mika_idp       = COALESCE(EXCLUDED.mika_idp, hyrox_athlete_results.mika_idp),
        nationality    = EXCLUDED.nationality,
        gender         = EXCLUDED.gender,
        age_group      = EXCLUDED.age_group,
        run_1          = COALESCE(EXCLUDED.run_1,          hyrox_athlete_results.run_1),
        run_2          = COALESCE(EXCLUDED.run_2,          hyrox_athlete_results.run_2),
        run_3          = COALESCE(EXCLUDED.run_3,          hyrox_athlete_results.run_3),
        run_4          = COALESCE(EXCLUDED.run_4,          hyrox_athlete_results.run_4),
        run_5          = COALESCE(EXCLUDED.run_5,          hyrox_athlete_results.run_5),
        run_6          = COALESCE(EXCLUDED.run_6,          hyrox_athlete_results.run_6),
        run_7          = COALESCE(EXCLUDED.run_7,          hyrox_athlete_results.run_7),
        run_8          = COALESCE(EXCLUDED.run_8,          hyrox_athlete_results.run_8),
        skierg         = COALESCE(EXCLUDED.skierg,         hyrox_athlete_results.skierg),
        sled_push      = COALESCE(EXCLUDED.sled_push,      hyrox_athlete_results.sled_push),
        sled_pull      = COALESCE(EXCLUDED.sled_pull,      hyrox_athlete_results.sled_pull),
        burpee_jumps   = COALESCE(EXCLUDED.burpee_jumps,   hyrox_athlete_results.burpee_jumps),
        rowing         = COALESCE(EXCLUDED.rowing,         hyrox_athlete_results.rowing),
        farmers_carry  = COALESCE(EXCLUDED.farmers_carry,  hyrox_athlete_results.farmers_carry),
        sandbag_lunges = COALESCE(EXCLUDED.sandbag_lunges, hyrox_athlete_results.sandbag_lunges),
        wall_balls     = COALESCE(EXCLUDED.wall_balls,     hyrox_athlete_results.wall_balls),
        roxzone        = COALESCE(EXCLUDED.roxzone,        hyrox_athlete_results.roxzone),
        run_total      = COALESCE(EXCLUDED.run_total,      hyrox_athlete_results.run_total),
        best_run_lap   = COALESCE(EXCLUDED.best_run_lap,   hyrox_athlete_results.best_run_lap),
        penalty_time   = COALESCE(EXCLUDED.penalty_time,   hyrox_athlete_results.penalty_time),
        bonus_time     = COALESCE(EXCLUDED.bonus_time,     hyrox_athlete_results.bonus_time),
        disqual_reason = COALESCE(EXCLUDED.disqual_reason, hyrox_athlete_results.disqual_reason),
        station_ranks  = COALESCE(EXCLUDED.station_ranks,  hyrox_athlete_results.station_ranks),
        updated_at     = NOW();
    `;

    await runQuery(sql);
    process.stdout.write(`      💾 Synced [${Math.min(i + CHUNK, athletes.length)}/${athletes.length}] to Supabase\r`);
  }
  console.log('');
}

// ─────────────────────────────────────────────────────────────────────────────
// Header and Count Sync
// ─────────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────
// Header and Count Sync
// ─────────────────────────────────────────────────────────────────────────────
const KNOWN_DATES = {
  // Season 26/27 Completed Races
  'cape-town-2026': { date: '2026-08-01', end_date: '2026-08-03' },
  'shenzhen-2026': { date: '2026-08-15', end_date: '2026-08-16' },
  'perth-2026': { date: '2026-08-21', end_date: '2026-08-23' },
  'washington-dc-sep-2026': { date: '2026-09-03', end_date: '2026-09-07' },
  'tenerife-2026': { date: '2026-09-04', end_date: '2026-09-06' },
  'beijing-sep-2026': { date: '2026-09-10', end_date: '2026-09-13' },
  'acapulco-2026': { date: '2026-09-04', end_date: '2026-09-06' },
  'athens-2026': { date: '2026-09-05', end_date: '2026-09-06' },

  // Live / Upcoming September 2026 Races (Official hyrox.com verified)
  'maastricht-2026': { date: '2026-09-17', end_date: '2026-09-20' },
  'mumbai-2026': { date: '2026-09-17', end_date: '2026-09-20' },
  'salt-lake-city-2026': { date: '2026-09-18', end_date: '2026-09-20' },
  'izmir-2026': { date: '2026-09-19', end_date: '2026-09-20' },
  'maastricht-youngstars-2026': { date: '2026-09-19', end_date: '2026-09-20' },
  'salt-lake-city-youngstars-2026': { date: '2026-09-19', end_date: '2026-09-20' },
  'rome-2026': { date: '2026-09-23', end_date: '2026-09-27' },
  'oslo-2026': { date: '2026-09-25', end_date: '2026-09-27' },
  'bangkok-2026': { date: '2026-08-13', end_date: '2026-08-16' },

  // October 2026
  'bordeaux-2026': { date: '2026-09-30', end_date: '2026-10-04' },
  'karlsruhe-2026': { date: '2026-10-01', end_date: '2026-10-04' },
  'toronto-2026': { date: '2026-10-01', end_date: '2026-10-04' },
  'boston-2026': { date: '2026-10-08', end_date: '2026-10-11' },
  'geneva-2026': { date: '2026-10-09', end_date: '2026-10-11' },
  'gdansk-2026': { date: '2026-10-10', end_date: '2026-10-11' },
  'valencia-2026': { date: '2026-10-15', end_date: '2026-10-18' },
  'budapest-2026': { date: '2026-10-17', end_date: '2026-10-17' },
  'tampa-2026': { date: '2026-10-22', end_date: '2026-10-25' },
  'abu-dhabi-2026': { date: '2026-10-23', end_date: '2026-10-25' },
  'birmingham-2026': { date: '2026-10-27', end_date: '2026-11-01' },
  'hamburg-2026': { date: '2026-10-28', end_date: '2026-11-01' },
  'mexico-city-2026': { date: '2026-10-29', end_date: '2026-11-01' },
  'chiba-2026': { date: '2026-10-31', end_date: '2026-11-02' },

  // November 2026
  'istanbul-2026': { date: '2026-11-07', end_date: '2026-11-09' },
  'dublin-2026': { date: '2026-11-11', end_date: '2026-11-15' },
  'dusseldorf-2026': { date: '2026-11-11', end_date: '2026-11-15' },
  'denver-2026': { date: '2026-11-12', end_date: '2026-11-15' },
  'seoul-2026': { date: '2026-11-13', end_date: '2026-11-15' },
  'cairo-2026': { date: '2026-11-14', end_date: '2026-11-15' },
  'delhi-2026': { date: '2026-11-14', end_date: '2026-11-16' },
  'dallas-2026': { date: '2026-11-18', end_date: '2026-11-22' },
  'poznan-2026': { date: '2026-11-20', end_date: '2026-11-22' },
  'guangzhou-2026': { date: '2026-11-21', end_date: '2026-11-22' },
  'rio-de-janeiro-2026': { date: '2026-11-21', end_date: '2026-11-22' },
  'utrecht-2026': { date: '2026-11-26', end_date: '2026-11-30' },
  'gujarat-2026': { date: '2026-11-26', end_date: '2026-11-28' },
  'dubai-2026': { date: '2026-11-27', end_date: '2026-11-28' },
  'chengdu-2026': { date: '2026-11-28', end_date: '2026-11-30' },

  // December 2026
  'london-2026': { date: '2026-12-02', end_date: '2026-12-06' },
  'anaheim-2026': { date: '2026-12-03', end_date: '2026-12-06' },
  'milan-2026': { date: '2026-12-04', end_date: '2026-12-06' },
  'hangzhou-2026': { date: '2026-12-05', end_date: '2026-12-07' },
  'sanya-2026': { date: '2026-12-05', end_date: '2026-12-06' },
  'melbourne-2026': { date: '2026-12-09', end_date: '2026-12-13' },
  'nashville-2026': { date: '2026-12-09', end_date: '2026-12-13' },
  'stockholm-2026': { date: '2026-12-10', end_date: '2026-12-13' },
  'frankfurt-2026': { date: '2026-12-10', end_date: '2026-12-13' },
  'kuala-lumpur-2026': { date: '2026-12-10', end_date: '2026-12-13' },
  'sydney-2026': { date: '2026-12-12', end_date: '2026-12-14' },
  'jakarta-2026': { date: '2026-12-19', end_date: '2026-12-21' },
  'gent-2026': { date: '2026-12-17', end_date: '2026-12-20' },
  'vancouver-2026': { date: '2026-12-17', end_date: '2026-12-20' },
};

function getRaceMetadata(label) {
  const clean = label.replace(/^(\d{4})\s+/, '');
  const yearMatch = label.match(/^(\d{4})/);
  const year = yearMatch ? yearMatch[1] : '2026';
  const city = clean.trim();
  // Strip accents first: "Düsseldorf" -> "dusseldorf" (not "d-sseldorf").
  const slug = city.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  
  let id = `${slug}-${year}`;
  if (slug === 'washington-dc') {
    id = `washington-dc-sep-${year}`;
  } else if (slug === 'beijing') {
    id = `beijing-sep-${year}`;
  }

  // Country & code mapping
  let country = 'International';
  let countryCode = 'XX';
  const cl = city.toLowerCase();
  if (cl.includes('athens')) { country = 'Greece'; countryCode = 'GR'; }
  else if (cl.includes('acapulco') || cl.includes('cancun') || cl.includes('mexico')) { country = 'Mexico'; countryCode = 'MX'; }
  else if (cl.includes('tenerife') || cl.includes('madrid') || cl.includes('barcelona') || cl.includes('valencia') || cl.includes('malaga') || cl.includes('bilbao')) { country = 'Spain'; countryCode = 'ES'; }
  else if (cl.includes('washington') || cl.includes('new york') || cl.includes('chicago') || cl.includes('miami') || cl.includes('houston') || cl.includes('dallas') || cl.includes('phoenix') || cl.includes('las vegas') || cl.includes('salt lake city')) { country = 'United States'; countryCode = 'US'; }
  else if (cl.includes('perth') || cl.includes('sydney') || cl.includes('melbourne') || cl.includes('brisbane')) { country = 'Australia'; countryCode = 'AU'; }
  else if (cl.includes('bangkok')) { country = 'Thailand'; countryCode = 'TH'; }
  else if (cl.includes('cape town')) { country = 'South Africa'; countryCode = 'ZA'; }
  else if (cl.includes('beijing') || cl.includes('shenzhen') || cl.includes('chengdu') || cl.includes('hangzhou') || cl.includes('shanghai')) { country = 'China'; countryCode = 'CN'; }
  else if (cl.includes('chiba') || cl.includes('osaka') || cl.includes('tokyo')) { country = 'Japan'; countryCode = 'JP'; }
  else if (cl.includes('istanbul') || cl.includes('izmir')) { country = 'Turkey'; countryCode = 'TR'; }
  else if (cl.includes('delhi') || cl.includes('mumbai')) { country = 'India'; countryCode = 'IN'; }
  else if (cl.includes('jakarta')) { country = 'Indonesia'; countryCode = 'ID'; }
  else if (cl.includes('maastricht') || cl.includes('amsterdam')) { country = 'Netherlands'; countryCode = 'NL'; }

  const known = KNOWN_DATES[id] || {};
  const raceDate = known.date || '2026-12-31';
  const endDate = known.end_date || '2026-12-31';
  
  let raceName = `HYROX ${city} ${year}`;
  if (slug === 'washington-dc') {
    raceName = `HYROX Washington DC September ${year}`;
  } else if (slug === 'beijing') {
    raceName = `HYROX Beijing September ${year}`;
  }

  return {
    id,
    name: raceName,
    city,
    country,
    country_code: countryCode,
    date: raceDate,
    end_date: endDate,
    season: '26/27',
  };
}

function getCalculatedStatus(startDate, endDate) {
  const today = new Date().toISOString().slice(0, 10);
  if (startDate && startDate > today) return 'upcoming';
  if (endDate && endDate < today) return 'completed';
  return 'live';
}

async function upsertLiveRaceHeader(race) {
  if (IS_TEST) return;
  const status = getCalculatedStatus(race.date, race.end_date);
  const sql = `
    INSERT INTO hyrox_races (id, name, city, country, country_code, date, end_date, season, status, athletes_count)
    VALUES (
      ${esc(race.id)}, ${esc(race.name)}, ${esc(race.city)},
      ${esc(race.country)}, ${esc(race.country_code)}, ${esc(race.date)},
      ${esc(race.end_date)}, ${esc(race.season)}, ${esc(status)}, 0
    )
    ON CONFLICT (id) DO UPDATE SET
      name         = EXCLUDED.name,
      city         = EXCLUDED.city,
      country      = EXCLUDED.country,
      country_code = EXCLUDED.country_code,
      status       = ${esc(status)},
      season       = EXCLUDED.season,
      date         = CASE 
        WHEN EXCLUDED.date::text NOT LIKE '%12-31' THEN EXCLUDED.date
        WHEN hyrox_races.date IS NOT NULL THEN hyrox_races.date 
        ELSE EXCLUDED.date 
      END,
      end_date     = CASE 
        WHEN EXCLUDED.end_date::text NOT LIKE '%12-31' THEN EXCLUDED.end_date
        WHEN hyrox_races.end_date IS NOT NULL THEN hyrox_races.end_date 
        ELSE EXCLUDED.end_date 
      END,
      updated_at   = NOW();
  `;
  await runQuery(sql);
}

async function updateLiveRaceCount(raceId, raceStartDate, raceEndDate) {
  if (IS_TEST) return 0;
  try {
    // 🛡️ Automatic Dedup Shield: Ensure no summary-bucket clones exist for this race
    await runQuery(`
      DELETE FROM hyrox_athlete_results
      WHERE race_id = ${esc(raceId)}
        AND division IN ('HYROX MEN', 'HYROX WOMEN')
        AND id IN (
          SELECT a_open.id
          FROM hyrox_athlete_results a_open
          JOIN hyrox_athlete_results a_pro
            ON a_open.race_id = a_pro.race_id
           AND a_open.full_name = a_pro.full_name
           AND a_open.total_time = a_pro.total_time
           AND a_open.overall_rank = a_pro.overall_rank
          WHERE a_open.race_id = ${esc(raceId)}
            AND a_open.division IN ('HYROX MEN', 'HYROX WOMEN')
            AND a_pro.division IN ('HYROX PRO MEN', 'HYROX PRO WOMEN')
            AND a_open.id != a_pro.id
        );
    `);

    // 🛡️ Weekday Normalization Shield: Purge any raw weekday-tagged legacy duplicate divisions
    await runQuery(`
      DELETE FROM hyrox_athlete_results
      WHERE race_id = ${esc(raceId)}
        AND (
          division LIKE '% - MONDAY %' OR division LIKE '% - MONDAY'
          OR division LIKE '% - TUESDAY %' OR division LIKE '% - TUESDAY'
          OR division LIKE '% - WEDNESDAY %' OR division LIKE '% - WEDNESDAY'
          OR division LIKE '% - THURSDAY %' OR division LIKE '% - THURSDAY'
          OR division LIKE '% - FRIDAY %' OR division LIKE '% - FRIDAY'
          OR division LIKE '% - SATURDAY %' OR division LIKE '% - SATURDAY'
          OR division LIKE '% - SUNDAY %' OR division LIKE '% - SUNDAY'
        );
    `);

    const res = await runQuery(`
      SELECT COALESCE(sum(count * (CASE WHEN division LIKE '%RELAY%' THEN 4 WHEN division LIKE '%DOUBLES%' THEN 2 ELSE 1 END)), 0) as total
      FROM (
        SELECT division, count(*) as count 
        FROM hyrox_athlete_results 
        WHERE race_id = ${esc(raceId)} 
        GROUP BY division
      ) s;
    `);
    const count = parseInt(res[0]?.total || 0, 10);
    const finalStatus = getCalculatedStatus(raceStartDate, raceEndDate);

    await runQuery(`
      UPDATE hyrox_races
      SET athletes_count = ${count}, status = ${esc(finalStatus)}, updated_at = NOW()
      WHERE id = ${esc(raceId)};
    `);
    return count;
  } catch (err) {
    return 0;
  }
}

let calendarRaces = []; // all rows of hyrox_races, filled by getExistingRacesMap()

async function getExistingRacesMap() {
  try {
    const res = await runQuery(`
      SELECT id, name, city, country, country_code, status, athletes_count, date, end_date, season
      FROM hyrox_races;
    `);
    const map = new Map();
    if (Array.isArray(res)) {
      calendarRaces = res;
      for (const r of res) {
        map.set(r.id, {
          status: r.status,
          athletes_count: parseInt(r.athletes_count || 0, 10),
          date: r.date,
          end_date: r.end_date,
        });
      }
    }
    return map;
  } catch (err) {
    return new Map();
  }
}

// The race a season-page group belongs to: the calendar race when there is one (right id, dates
// and country), otherwise a new race built from the label.
function raceForGroup(label) {
  const today = new Date().toISOString().slice(0, 10);
  const r = resolveCalendarRace(label, calendarRaces, today, '26/27');
  if (!r) return getRaceMetadata(label);
  return {
    id: r.id,
    name: r.name,
    city: r.city,
    country: r.country,
    country_code: r.country_code,
    date: String(r.date).slice(0, 10),
    end_date: r.end_date ? String(r.end_date).slice(0, 10) : String(r.date).slice(0, 10),
    season: r.season || '26/27',
  };
}

async function getRaceDivisionCounts(raceId) {
  try {
    const res = await runQuery(`
      SELECT division, count(*) as count 
      FROM hyrox_athlete_results 
      WHERE race_id = ${esc(raceId)} 
      GROUP BY division;
    `);
    const map = new Map();
    if (Array.isArray(res)) {
      for (const r of res) {
        map.set(r.division.toUpperCase().trim(), parseInt(r.count || 0, 10));
      }
    }
    return map;
  } catch (err) {
    return new Map();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Main Live Sync Orchestrator
// ─────────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────
// Which race a result belongs to (each race's Overall lists)
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Map(result id -> race id) from the Overall lists of every race that runs at the same time as a
 * race we sync, anywhere in the world. mika sometimes files results of one of them in another's
 * day wave (Barcelona teams in Düsseldorf; Dallas teams in Guangzhou, on another continent); the
 * Overall list of the right race still names them. Also returns, per race, the families whose
 * Overall list was read (Map raceId -> Set), which reassignByOwner uses as proof.
 */
async function buildRaceOwners(seasonSlug, allGroups, targetGroups, sonstige) {
  const today = new Date().toISOString().slice(0, 10);
  const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
  const span = (g) => { const r = raceForGroup(g.label); return { g, r, from: r.date, to: r.end_date || r.date }; };
  const targeted = FORCE_RACE && FORCE_RACE.toLowerCase() !== 'all';
  const active = targetGroups.map(span).filter(x => x.from && x.from <= today && (targeted || x.to >= daysAgo(3)));
  if (!active.length) return { owners: new Map(), families: new Map() };
  const overlapping = allGroups.map(span).filter(x => x.from && active.some(a => x.from <= a.to && x.to >= a.from));
  // The Overall lists change slowly; between passes they are reused for up to 30 minutes.
  const CACHE = '.live-owner-cache.json';
  const raceIds = overlapping.map((x) => x.r.id).sort().join(',');
  try {
    const c = JSON.parse(fs.readFileSync(CACHE, 'utf8'));
    if (c.races === raceIds && Array.isArray(c.families) && Date.now() - c.at < 30 * 60 * 1000) {
      console.log(`🧭 Overall lists from ${Math.round((Date.now() - c.at) / 60000)} min ago reused: ${c.owners.length} results mapped to their race.`);
      return { owners: new Map(c.owners), families: new Map(c.families.map(([r, f]) => [r, new Set(f)])) };
    }
  } catch { /* no cache yet */ }
  const { owners, racesWithOverall, families } = await raceOwners(mika, seasonSlug, overlapping.map((x) => ({ raceId: x.r.id, group: x.g })), sonstige);
  if (!IS_TEST) {
    try {
      fs.writeFileSync(CACHE, JSON.stringify({ at: Date.now(), races: raceIds, owners: [...owners], families: [...families].map(([r, f]) => [r, [...f]]) }));
    } catch { /* read again next pass */ }
  }
  console.log(`🧭 Overall lists read for ${racesWithOverall} race(s) running at the same time: ${owners.size} results mapped to their race.`);
  return { owners, families };
}

/**
 * Results that mika listed under the wrong race: the copy we stored there goes to the right race
 * (scripts/lib/misfiled.mjs). Runs after the moved results were stored in their race, so normally
 * the copy's splits are merged into that row and the copy is dropped. A copy is dropped only when
 * the right race holds the result, so a failed move never loses it.
 */
async function relocateStoredResults(moved) {
  if (IS_TEST) return;
  const exec = (sql) => (turso ? turso.execute(sql) : runQuery(sql));
  for (const a of moved) {
    try {
      await relocateResult(exec, a.moved_from, a.race_id, a.mika_idp, { log: (m) => console.log(`      ⚠️ ${m}`) });
    } catch (err) {
      console.log(`      ⚠️ could not move ${a.full_name} (${a.mika_idp}): ${err.message}`);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Wave state between passes (the workflow runs one pass every 10 minutes in the same workspace)
// ─────────────────────────────────────────────────────────────────────────────
const STATE_FILE = '.live-wave-state.json';
const FULL_RESCAN_MS = 60 * 60 * 1000; // read every wave in full at least once an hour (late corrections)

function loadWaveState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    const cutoff = Date.now() - 2 * 86_400_000;
    for (const [k, v] of Object.entries(s.waves ?? {})) if (!(v.fullAt > cutoff)) delete s.waves[k];
    return { waves: s.waves ?? {}, mismatch: s.mismatch ?? {} };
  } catch {
    return { waves: {}, mismatch: {} };
  }
}

function saveWaveState(state) {
  if (IS_TEST) return;
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(state)); } catch { /* next pass rescans */ }
}

/** Results the site lists for one wave and sex, from its first list page (cheap, plain HTTP). */
async function siteWaveTotal(seasonSlug, waveVal, sex) {
  const r = await mika.get(`https://results.hyrox.com/${seasonSlug}/?event=${waveVal}&pid=list&num_results=100&search[sex]=${sex}&page=1`);
  if (!r?.text) return { total: null, exact: false };
  const page = parseListPage(r.text);
  const real = page.items.filter(i => !isTestResult(i.name)).length;
  if (page.items.length < 100) return { total: real, exact: true };
  if (page.total && !page.totalIsLowerBound) return { total: page.total, exact: true };
  return { total: null, exact: false };
}

async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
      '--window-size=1920,1080',
    ],
  });

  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    viewport: { width: 1920, height: 1080 },
    locale: 'en-US',
  });

  const page = await context.newPage();
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  console.log('🌐 Connected to headless browser session.');

  try {
    const existingRacesMap = await getExistingRacesMap();
    console.log(`📊 Loaded database state for ${existingRacesMap.size} existing races.`);

    const seasonSlug = 'season-9';
    const listUrl = `https://results.hyrox.com/${seasonSlug}/?pid=list`;
    await mikaGoto(page, listUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForSelector('select[name="event"]', { timeout: 10000 });

    const rawOptgroups = await page.evaluate(() => {
      const sel = document.querySelector('select[name="event"]');
      if (!sel) return [];
      const ogs = Array.from(sel.querySelectorAll('optgroup'));
      return ogs.map(og => ({
        label: og.getAttribute('label')?.trim() || '',
        options: Array.from(og.querySelectorAll('option')).map(o => ({
          text: o.textContent.trim(),
          val: o.value
        }))
      })).filter(g => g.label);
    });
    // "sonstige" (other) is not a race: mika parks some races' waves there. They are added to their
    // race below (extraWavesFor), so it is taken out of the list of races.
    const sonstige = rawOptgroups.find(g => g.label.toLowerCase().includes('sonstige'));
    const allOptgroups = rawOptgroups.filter(g => g !== sonstige);

    console.log(`📋 Discovered ${allOptgroups.length} Season 9 event groups.`);

    let targetGroups = [];
    if (FORCE_RACE) {
      if (FORCE_RACE.toLowerCase() === 'all') {
        targetGroups = allOptgroups;
      } else {
        targetGroups = allOptgroups.filter(g => 
          g.label.toLowerCase().includes(FORCE_RACE.toLowerCase())
        );
      }
      console.log(`🎯 Filtered to: ${targetGroups.map(g => g.label).join(', ')}`);
    } else {
      // By default in live engine, target all Season 9 event groups!
      targetGroups = allOptgroups;
      console.log(`🎯 Scanning all ${targetGroups.length} Season 9 event groups...`);
    }

    if (IS_LANE) {
      const inLane = laneFilter({ races: LANE_RACES, exclude: LANE_EXCLUDE });
      targetGroups = targetGroups.filter(g => inLane(raceForGroup(g.label).id));
      const inWindow = targetGroups.filter(g => raceInStartlistWindow(raceForGroup(g.label)));
      console.log(`🛣️ Lane: ${targetGroups.length} race(s), ${inWindow.length} running today or tomorrow${inWindow.length ? `: ${inWindow.map(g => g.label).join(', ')}` : ''}.`);
      // The workflow ends this lane's session when none of its races is running.
      try {
        if (inWindow.length) fs.rmSync(LANE_IDLE_FILE, { force: true });
        else fs.writeFileSync(LANE_IDLE_FILE, new Date().toISOString());
      } catch { /* the session just keeps going */ }
    }

    // mika may mix up any two races that run on the same days, also on different continents (Dallas
    // teams were filed in Guangzhou's wave). Every lane reads the Overall lists of every race that
    // overlaps its own, also those another lane syncs, so a mixed-up result still finds its race.
    const { owners: resultOwners, families: overallFamilies } = await buildRaceOwners(seasonSlug, allOptgroups, targetGroups, sonstige).catch((err) => {
      console.log(`⚠️ Overall lists could not be read (${err.message}); results stay in the race of their wave.`);
      return { owners: new Map(), families: new Map() };
    });

    const waveState = loadWaveState();
    const syncedRaces = [];

    // Live tracking (docs/live-tracking-plan.md): start lists of races running today, and the detail
    // pages of athletes racing right now. Needs the libSQL client (batches, json_extract).
    const liveDeps = turso ? {
      mika,
      query: async (sql, args = []) => (await turso.execute({ sql, args })).rows,
      batch: async (stmts) => (IS_TEST ? null : turso.batch(stmts, 'write')),
      log: console.log,
    } : null;
    const liveRaces = [];
    if (liveDeps && !IS_TEST) {
      for (const ddl of STARTLIST_DDL) await turso.execute(ddl);
      await removeOldStartlists(liveDeps).catch((err) => console.log(`⚠️ Old start lists not removed: ${err.message}`));
    }

    /**
     * One wave and sex of one race: skipped when the site still lists the same number of results
     * as at the last full read (less than an hour ago); otherwise read, stored, and results another
     * race's Overall list claims moved there.
     */
    async function syncWave(ctx, opt, sex, { force }) {
      const { race } = ctx;
      const key = `${opt.val}|${sex}`;
      const div = waveDivision(opt.text, sex);
      const site = await siteWaveTotal(seasonSlug, opt.val, sex).catch(() => ({ total: null, exact: false }));
      const prev = waveState.waves[key];
      const unchanged = !force && prev && site.exact && prev.total === site.total && Date.now() - prev.fullAt < FULL_RESCAN_MS;
      const entry = { key, opt, sex, div, siteTotal: site.exact ? site.total : null };
      ctx.waves.push(entry);
      if (unchanged) {
        entry.movedOut = prev.movedOut ?? {};
        return { kept: 0, skipped: true };
      }
      if (site.exact && site.total === 0 && !prev) {
        entry.movedOut = {};
        waveState.waves[key] = { total: 0, fullAt: Date.now(), movedOut: {}, race: race.id, div };
        return { kept: 0 };
      }

      const athletes = await scrapeWaveDirect(page, seasonSlug, race.id, opt.text, opt.val, sex);
      entry.read = true;
      entry.complete = athletes.complete === true;
      entry.idps = new Set(athletes.map((a) => a.mika_idp).filter(Boolean));
      const proven = overallFamilies.get(race.id)?.has(waveFamily(opt.val)) === true;
      const { kept, moved, skipped } = reassignByOwner(athletes, race.id, resultOwners, { proven });
      if (athletes.length > 0) {
        console.log(`\n      ✅ Found ${athletes.length} athletes for [${opt.text}] (${sex})`);
        if (skipped) console.log(`      ⚠️ ${skipped} of ${athletes.length} results are claimed by another race's Overall list; too many to trust, kept in ${race.id}.`);
        await upsertLiveAthletes(kept);
        if (moved.length) {
          const byRace = new Map();
          for (const a of moved) byRace.set(a.race_id, [...(byRace.get(a.race_id) ?? []), a]);
          console.log(`      🧭 ${moved.length} result(s) of [${opt.text}] belong to another race: ${[...byRace].map(([r, l]) => `${l.length} -> ${r}`).join(', ')}`);
          for (const list of byRace.values()) await upsertLiveAthletes(list);
          await relocateStoredResults(moved);
        }
        const candidates = [...kept, ...moved].slice(0, ctx.effectiveSplitsLimit);
        ctx.enrich.push(...candidates.filter(a => !a.mika_idp || !ctx.doneIdps.has(a.mika_idp)));
      }
      const movedOut = {};
      for (const a of moved) movedOut[a.race_id] = (movedOut[a.race_id] ?? 0) + 1;
      entry.movedOut = movedOut;
      if (entry.siteTotal === null) entry.siteTotal = athletes.length;
      waveState.waves[key] = { total: site.exact ? site.total : athletes.length, fullAt: Date.now(), movedOut, race: race.id, div };
      return { kept: kept.length };
    }

    /** What the site lists per race and division this pass (moved results counted where they belong). */
    function expectedCounts() {
      const expected = new Map();
      const add = (raceId, div, n) => {
        if (!expected.has(raceId)) expected.set(raceId, new Map());
        const m = expected.get(raceId);
        m.set(div, (m.get(div) ?? 0) + n);
      };
      for (const ctx of syncedRaces) {
        for (const w of ctx.waves) {
          if (w.siteTotal == null) continue;
          const out = Object.values(w.movedOut ?? {}).reduce((a, b) => a + b, 0);
          add(ctx.race.id, w.div, w.siteTotal - out);
          for (const [raceId, n] of Object.entries(w.movedOut ?? {})) add(raceId, w.div, n);
        }
      }
      return expected;
    }

    async function findGaps() {
      const expected = expectedCounts();
      const gaps = [];
      for (const ctx of syncedRaces) {
        const db = await getRaceDivisionCounts(ctx.race.id);
        for (const [div, exp] of expected.get(ctx.race.id) ?? []) {
          const have = db.get(div) ?? 0;
          if (have < exp - Math.max(2, Math.ceil(exp * 0.005))) gaps.push({ ctx, div, exp, have });
        }
      }
      return gaps;
    }

    /**
     * After every pass: does each race/division hold what the site lists? Gaps are re-read at once
     * (not left for the nightly check); a gap that stays is reported as a GitHub warning.
     */
    /**
     * Results disqualified after they were stored (scripts/lib/live_dsq.mjs): in a division whose
     * waves were all read in full this pass, stored finishers that are no longer listed are checked
     * on their detail page, and only a page that says DSQ marks the row (disqual_reason). Nothing is
     * deleted. Capped per pass so it cannot eat the pass budget.
     */
    async function markDroppedResults() {
      const MAX_CHECKS = 80;
      let checks = 0;
      const markedRaces = new Set();
      const seenAll = new Set();
      for (const ctx of syncedRaces) for (const w of ctx.waves) for (const idp of w.idps ?? []) seenAll.add(idp);
      try {
        for (const ctx of syncedRaces) {
          const byDiv = new Map();
          for (const w of ctx.waves) byDiv.set(w.div, [...(byDiv.get(w.div) ?? []), w]);
          for (const [div, waves] of byDiv) {
            if (!waves.every((w) => w.read && w.complete)) continue; // only fully read divisions
            const rows = await runQuery(`
              SELECT id, mika_idp, total_time, disqual_reason FROM hyrox_athlete_results
              WHERE race_id = ${esc(ctx.race.id)} AND division = ${esc(div)}
            `) || [];
            const { candidates, tooMany } = dsqCandidates(rows, seenAll);
            if (tooMany) {
              console.log(`::warning title=Many unlisted results::${ctx.race.id} ${div}: too many stored results are not listed; not treated as disqualifications.`);
              continue;
            }
            for (const c of candidates) {
              if (checks >= MAX_CHECKS) return;
              checks++;
              try {
                const url = `https://results.hyrox.com/${seasonSlug}/?content=detail&fpid=list&pid=list&idp=${encodeURIComponent(c.mika_idp)}&event=${encodeURIComponent(waves[0].opt.val)}`;
                await mikaGoto(page, url, { waitUntil: 'domcontentloaded', timeout: 12000 });
                const table = await page.evaluate(() => {
                  const data = {};
                  for (const r of Array.from(document.querySelectorAll('table tr, .table tr'))) {
                    const th = r.querySelector('th')?.textContent?.trim();
                    const td = r.querySelector('td')?.textContent?.trim();
                    if (th) data[th] = td ?? '';
                  }
                  return data;
                });
                const verdict = parseDsqDetail(table);
                if (!verdict.dsq) continue;
                await runQuery(`
                  UPDATE hyrox_athlete_results SET disqual_reason = ${esc(verdict.reason)}
                  WHERE id = ${Number(c.id)} AND disqual_reason IS NULL
                `);
                markedRaces.add(ctx.race.id);
                console.log(`   🚩 ${ctx.race.id} ${div}: ${c.mika_idp} disqualified after finishing (${verdict.reason}); marked.`);
              } catch (err) {
                console.log(`   ⚠️ DSQ check of ${c.mika_idp} failed: ${err.message.slice(0, 80)}`);
              }
            }
          }
        }
      } finally {
        if (!IS_TEST) {
          for (const rid of markedRaces) {
            await refreshRaceDivisionCounts(turso, rid);
          }
        }
      }
    }

    async function verifyPass() {
      if (!syncedRaces.length || IS_TEST) return;
      await markDroppedResults().catch((err) => console.log(`⚠️ DSQ check skipped: ${err.message}`));
      let gaps = await findGaps();
      if (!gaps.length) {
        console.log('🔎 Pass check: every live race and division matches the results site.');
        waveState.mismatch = {};
        return;
      }
      const resyncedRaces = new Set();
      for (const g of gaps) {
        console.log(`🔎 Pass check: ${g.ctx.race.id} ${g.div} has ${g.have}, the site lists ${g.exp}. Re-reading its waves…`);
        for (const w of g.ctx.waves.filter(x => x.div === g.div)) {
          g.ctx.waves.splice(g.ctx.waves.indexOf(w), 1);
          await syncWave(g.ctx, w.opt, w.sex, { force: true });
          resyncedRaces.add(g.ctx.race.id);
        }
      }
      for (const rid of resyncedRaces) {
        await refreshRaceDivisionCounts(turso, rid);
      }
      gaps = await findGaps();
      const now = {};
      for (const g of gaps) {
        const k = `${g.ctx.race.id}|${g.div}`;
        now[k] = (waveState.mismatch[k] ?? 0) + 1;
        console.log(`::warning title=Live count gap::${g.ctx.race.id} ${g.div}: database ${g.have}, results site ${g.exp} (pass ${now[k]} in a row)`);
      }
      waveState.mismatch = now;
      if (!gaps.length) console.log('🔎 Pass check: gaps fixed by re-reading.');
    }

    /** Detail pages (splits) of new finishers, within the pass budget, then stored again. */
    async function fetchSplits(ctx) {
      if (!ctx.enrich.length) return;
      let fetched = 0;
      for (const athlete of ctx.enrich) {
        if (Date.now() >= DETAIL_DEADLINE) break;
        await scrapeSplits(page, athlete);
        fetched++;
        if (athlete.mika_idp && athlete.run_1) ctx.doneIdps.add(athlete.mika_idp);
        if (fetched % 10 === 0 || fetched === ctx.enrich.length) process.stdout.write(`      ⏱️ Deep splits: [${fetched}/${ctx.enrich.length}] new\r`);
      }
      console.log('');
      if (fetched < ctx.enrich.length) console.log(`      ⏱️ Pass time budget reached: ${ctx.enrich.length - fetched} detail pages left for the next pass / backfill.`);
      const done = ctx.enrich.slice(0, fetched).filter(a => a.run_1);
      const byRace = new Map();
      for (const a of done) byRace.set(a.race_id, [...(byRace.get(a.race_id) ?? []), a]);
      for (const list of byRace.values()) await upsertLiveAthletes(list);
    }

    for (const group of targetGroups) {
      console.log(`\n${'═'.repeat(60)}`);
      console.log(`🔴 EVENT: ${group.label}`);
      console.log('═'.repeat(60));

      const extraWaves = extraWavesFor(group, sonstige);
      if (extraWaves.length) {
        console.log(`   ➕ ${extraWaves.length} wave(s) of this race listed under "sonstige": ${extraWaves.map(o => o.text).join(', ')}`);
      }
      const activeOptions = [...group.options, ...extraWaves].filter(o => {
        const t = o.text.toUpperCase();
        return !t.includes('OVERALL') && t !== 'ALL' && !isOverallWave(o.val);
      });

      if (activeOptions.length === 0) {
        console.log(`   ⏩ No active waves configured for "${group.label}". Skipping.`);
        continue;
      }

      const race = raceForGroup(group.label);
      console.log(`   🔗 "${group.label}" -> ${race.id} (${race.date} to ${race.end_date})`);

      // Save all wave codes (including OVERALL and sonstige waves) as soon as the race appears on
      // the timing site, so the API resolves HYROX codes before and during live weekends immediately.
      const allGroupWaves = [...group.options, ...extraWaves];
      if (!IS_TEST && turso && allGroupWaves.length > 0) {
        const { written } = await upsertRaceCodes(turso, {
          raceId: race.id,
          season: seasonSlug,
          codes: allGroupWaves,
        });
        if (written > 0) console.log(`   🏷️ Saved ${written} race_codes for ${race.id}`);
      }

      if (liveDeps && raceInStartlistWindow(race)) {
        try {
          const sl = await syncStartlist(liveDeps, race, allGroupWaves, resultOwners);
          if (sl.skipped) console.log('   📋 Start list stored less than 3 h ago; not read again yet.');
          else console.log(`   📋 Start list: ${sl.stored} entries stored${sl.removed ? `, ${sl.removed} no longer listed removed` : ''}${sl.complete === false ? ' (some pages failed; nothing removed)' : ''}.`);
          if (sl.foreign?.length) console.log(`::warning title=Start list from another race::${race.id}: the site answered wave(s) ${sl.foreign.join(', ')} with another race's list; ignored${sl.dropped ? `, ${sl.dropped} old entries dropped` : ''}.`);
          if (sl.unverified?.length) console.log(`::warning title=Start list not verified::${race.id}: rows of wave(s) ${sl.unverified.join(', ')} name no wave (page format changed?); nothing stored. Check scripts/lib/startlist.mjs.`);
          liveRaces.push(race);
        } catch (err) {
          console.log(`   ⚠️ Start list of ${race.id} failed: ${err.message}`);
        }
      }
      const isPastRace = race.end_date && race.end_date < new Date().toISOString().slice(0, 10);
      const isFutureRace = race.date && race.date > new Date().toISOString().slice(0, 10);
      const isTargetingSpecificRace = FORCE_RACE && FORCE_RACE.toLowerCase() !== 'all';
      const effectiveSplitsLimit = (isPastRace && !isTargetingSpecificRace) ? 0 : DEEP_SPLITS_LIMIT;

      // 🛡️ 1. RACE-LEVEL CHECKPOINT: If past race is already completed with real count in DB, SKIP!
      const existing = existingRacesMap.get(race.id);
      if (isPastRace && !isTargetingSpecificRace && existing && existing.status === 'completed' && existing.athletes_count > 500) {
        console.log(`   ⏩ [RACE COMPLETE] "${race.name}" (${race.id}) already has ${existing.athletes_count} athletes in DB. Skipping entire race in 0.01s!`);
        continue;
      }

      // 🛡️ 2. UPCOMING RACE CHECKPOINT: If race start date is in the future, register header & skip!
      if (isFutureRace && !isTargetingSpecificRace) {
        console.log(`   ⏩ [UPCOMING RACE] "${race.name}" (${race.id}) scheduled for ${race.date}. Skipping until event weekend.`);
        if (!existing) {
          await upsertLiveRaceHeader(race);
        }
        continue;
      }

      // ⚡ Pre-flight check: verify if any results exist for this event before deep scanning
      const probeOpt = activeOptions[0];
      let hasResults = false;
      try {
        const probeUrl = `https://results.hyrox.com/${seasonSlug}/?event=${probeOpt.val}&pid=list&num_results=1`;
        await mikaGoto(page, probeUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });
        hasResults = await page.evaluate(() => 
          document.querySelectorAll('li.list-group-item a[href*="content=detail"]').length > 0
        );
      } catch (err) {
        hasResults = false;
      }

      if (!hasResults && !isTargetingSpecificRace) {
        console.log(`   ⏩ [PRE-FLIGHT] No active heats or results yet for "${group.label}". Skipping.`);
        continue;
      }

      console.log(`   📌 Registering "${race.name}" (${race.id}) in Supabase...`);
      await upsertLiveRaceHeader(race);
      console.log(`   ⚡ Scanning ${activeOptions.length} wave categories sequentially...\n`);

      let totalRaceAthletes = 0;

      // Athletes whose splits are already stored are not opened again: each pass only fetches
      // detail pages of new finishers, so a 10,000-athlete race fits into a short pass.
      const doneIdps = new Set((await runQuery(`
        SELECT mika_idp FROM hyrox_athlete_results
        WHERE race_id = ${esc(race.id)} AND mika_idp IS NOT NULL AND mika_idp != ''
          AND run_1 IS NOT NULL AND run_1 != ''
      `) || []).map(r => r.mika_idp));
      console.log(`   ♻️ ${doneIdps.size} athletes of this race already have splits — their detail pages are skipped.`);

      const listStarted = Date.now();
      const ctx = { race, waves: [], enrich: [], effectiveSplitsLimit, doneIdps };
      for (const opt of activeOptions) {
        const upper = opt.text.toUpperCase();
        const sexesToQuery = upper.includes('DOUBLES') || upper.includes('RELAY') ? ['M', 'W', 'X'] : ['M', 'W'];
        for (const sex of sexesToQuery) {
          const r = await syncWave(ctx, opt, sex, { force: false });
          totalRaceAthletes += r.kept;
        }
      }
      syncedRaces.push(ctx);

      const finalCount = await updateLiveRaceCount(race.id, race.date, race.end_date);
      if (!IS_TEST) await refreshRaceDivisionCounts(turso, race.id);
      console.log(`\n   🏁 ${race.name} lists stored. Total athletes in DB: ${finalCount}`);
      if (liveDeps && !IS_TEST) {
        await recordPassStats(liveDeps, race.id, { listSeconds: (Date.now() - listStarted) / 1000 }).catch(() => {});
      }
    }

    // Athletes on the course first (up to 4 minutes, shared by the races), so their position is at most
    // one pass old; then detail pages of new finishers until the pass budget ends.
    if (liveRaces.length) {
      // At least 2 minutes even when the lists ran past the pass budget (a start list refresh is slow).
      const racingEnd = Math.max(Math.min(DETAIL_DEADLINE, Date.now() + 4 * 60 * 1000), Date.now() + 2 * 60 * 1000);
      for (const [i, race] of liveRaces.entries()) {
        const share = Date.now() + (racingEnd - Date.now()) / (liveRaces.length - i);
        try {
          const r = await refreshRacing(liveDeps, seasonSlug, race.id, Math.min(racingEnd, share));
          if (r.racing) console.log(`🏃 ${race.id}: ${r.racing} on the course, ${r.read} detail pages read in ${Math.round(r.seconds)} s.`);
          if (looksUnmatched(r)) console.log(`::warning title=Live pages empty::${race.id}: ${r.read} detail pages read, none shows a timing mat. The start list probably does not belong to this race.`);
          // How old the positions are now; the planner and a warning use it.
          const fresh = await racingFreshness(liveDeps, race.id);
          if (!IS_TEST) {
            await recordPassStats(liveDeps, race.id, {
              secondsPerPage: r.read >= 20 ? r.seconds / r.read : null,
              racing: fresh?.racing ?? 0,
              freshness: fresh?.minutes ?? null,
            }).catch(() => {});
          }
          if (fresh && fresh.minutes > STALE_MINUTES) {
            console.log(`::warning title=Live positions old::${race.id}: ${fresh.racing} athletes on the course, positions ${fresh.minutes} min old on average (target under ${STALE_MINUTES}).`);
          }
        } catch (err) {
          console.log(`⚠️ Racing athletes of ${race.id} could not be read: ${err.message}`);
        }
      }
    }
    for (const ctx of syncedRaces) await fetchSplits(ctx);

    await verifyPass();
    saveWaveState(waveState);

    console.log('\n' + '='.repeat(68));
    console.log('🎉 ALL LIVE EVENTS SYNCED SUCCESSFULLY!');
    console.log('='.repeat(68) + '\n');
  } catch (err) {
    console.error('\n❌ Fatal error in live sync:', err);
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main();
