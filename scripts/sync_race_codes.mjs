#!/usr/bin/env node
/**
 * Fills race_codes (HYROX / mika:timing wave code -> race id), which the API uses to accept HYROX ids
 * and to show hyrox_event_codes. Nothing else wrote it for new races, so it only grew when someone ran
 * hyrox-results-api/scripts/sync-race-codes.mjs by hand. This is the same logic, with every mika
 * request through lib/mika_http.mjs, run nightly by verify-counts.yml for the current seasons.
 *
 *   node scripts/sync_race_codes.mjs                          # season-9 and season-8
 *   node scripts/sync_race_codes.mjs --seasons all            # every season (backfill)
 *   node scripts/sync_race_codes.mjs --dry-run                # print only
 *
 * One season page per season (?pid=list) lists every race with its wave codes; each race is matched to
 * hyrox_races by year + city/name words. When a city has two races in a year, each race day is settled
 * by looking up a few of its athletes' mika_idp in our results. Ambiguous or unmatched races are listed
 * and left out, never guessed. Rows with source 'scraper' are never changed. Only race_codes is written.
 */
import { raceInSeason, seasonLabelOfSlug } from './lib/season.mjs';
import 'dotenv/config';
import { createClient } from '@libsql/client';
import { createMikaClient } from './lib/mika_http.mjs';
import { parseSeasonGroups } from './lib/mika_list.mjs';

const args = process.argv.slice(2);
const arg = (k, d = null) => {
  const i = args.indexOf(`--${k}`);
  return i !== -1 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d;
};
const DRY_RUN = args.includes('--dry-run');
const ALL = ['season-1', 'season-2', 'season-3', 'season-4', 'season-5', 'season-6', 'season-7', 'season-8', 'season-9'];
const seasonsArg = arg('seasons', 'season-9,season-8');
const SEASONS = seasonsArg === 'all' ? ALL : seasonsArg.split(',').map((s) => s.trim()).filter(Boolean);
const BASE = 'https://results.hyrox.com';

const labelWords = (s) => String(s ?? '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().split(/[^a-z0-9]+/)
  .filter((w) => w && w !== 'hyrox' && !/^\d{4}$/.test(w));

/**
 * Best race row for a season-page group ("2026 Lisboa"), or null when none; { ambiguous } on a tie.
 * With season ("season-8"), only races dated in that season count (lib/season.mjs).
 */
export function pickRace(label, races, season = null) {
  const seasonLabel = seasonLabelOfSlug(season);
  const m = String(label).match(/^(\d{4})\s+(.*)$/);
  if (!m) return null;
  const year = m[1];
  const groupWords = labelWords(m[2]);
  if (!groupWords.length) return null;
  const scored = [];
  for (const race of races) {
    const raceYear = String(race.date ?? '').slice(0, 4) || String(race.id).match(/(\d{4})/)?.[1];
    if (raceYear !== year) continue;
    if (!raceInSeason(race, seasonLabel)) continue;
    const raceWords = new Set([...labelWords(race.name), ...labelWords(race.city), ...labelWords(race.id)]);
    const cityWords = labelWords(race.city);
    const labelInRace = groupWords.every((w) => raceWords.has(w));
    const cityInLabel = cityWords.length > 0 && cityWords.every((w) => groupWords.includes(w));
    if (!labelInRace && !cityInLabel) continue;
    const score = groupWords.filter((w) => raceWords.has(w)).length
      + (labelInRace ? 2 : 0)
      - (labelInRace ? 0 : groupWords.filter((w) => !raceWords.has(w)).length);
    scored.push({ race, score });
  }
  scored.sort((a, b) => b.score - a.score);
  if (!scored.length) return null;
  if (scored.length > 1 && scored[1].score === scored[0].score) return { ambiguous: scored.slice(0, 3).map((s) => String(s.race.id)) };
  return { race: scored[0].race };
}

/** Race-day part of a wave code: H_LR3MS4JI1966 and HD_LR3MS4JI1966 share LR3MS4JI1966. */
const dayKey = (code) => code.toUpperCase().split('_').slice(1).join('_');

async function resolveByAthletes(db, mika, season, groupCodes, candidates) {
  const byDay = new Map();
  for (const code of groupCodes) {
    const k = dayKey(code);
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(code.toUpperCase());
  }
  const out = { codes: {}, unresolved: [] };
  for (const [day, waves] of byDay) {
    let winner = null;
    for (const wave of waves.slice(0, 3)) { // a wave can be empty (e.g. adaptive): try up to 3
      const res = await mika.get(`${BASE}/${season}/?event=${encodeURIComponent(wave)}&pid=list&num_results=25`);
      if (res.status !== 200 || !res.text) continue;
      const idps = [...new Set([...res.text.matchAll(/[?&](?:amp;)?idp=([A-Za-z0-9_]+)/g)].map((m) => m[1]))].slice(0, 25);
      if (!idps.length) continue;
      const rows = (await db.execute({
        sql: `SELECT race_id, COUNT(*) AS n FROM hyrox_athlete_results
              WHERE mika_idp IN (${idps.map(() => '?').join(',')}) GROUP BY race_id ORDER BY n DESC`,
        args: idps,
      })).rows.filter((r) => !candidates || candidates.includes(String(r.race_id)));
      if (rows.length && Number(rows[0].n) >= Math.min(3, idps.length) && (rows.length === 1 || Number(rows[1].n) < Number(rows[0].n))) {
        winner = String(rows[0].race_id);
        break;
      }
    }
    if (winner) for (const w of waves) out.codes[w] = winner;
    else out.unresolved.push(day);
  }
  // "…_OVERALL" waves merge all days of one race: when every settled day went to one race, so do they.
  const settled = new Set(Object.values(out.codes));
  if (candidates && settled.size === 1) {
    const only = [...settled][0];
    out.unresolved = out.unresolved.filter((day) => {
      if (!/OVERALL/.test(day)) return true;
      for (const w of byDay.get(day)) out.codes[w] = only;
      return false;
    });
  }
  return out;
}

async function main() {
  if (!process.env.TURSO_DATABASE_URL) throw new Error('TURSO_DATABASE_URL is not set');
  const db = createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN });
  const mika = createMikaClient({ rate: 1, maxRate: 3 });
  const races = (await db.execute('SELECT id, name, city, date FROM hyrox_races')).rows;
  const before = Number((await db.execute('SELECT COUNT(*) AS n FROM race_codes')).rows[0].n);

  const codes = {};
  const unmatched = [];
  const ambiguous = [];
  for (const season of SEASONS) {
    const res = await mika.get(`${BASE}/${season}/?pid=list`);
    if (res.status !== 200 || !res.text) { console.warn(`${season}: HTTP ${res.status}, skipped`); continue; }
    const groups = parseSeasonGroups(res.text);
    let mapped = 0;
    for (const group of groups) {
      const groupCodes = group.options.map((o) => o.val);
      // "sonstige" (misc) holds the waves of many older events under no race name: each race day is
      // settled by its athletes alone, among all races.
      if (/^sonstige$/i.test(group.label)) {
        const resolved = await resolveByAthletes(db, mika, season, groupCodes, null);
        for (const [code, raceId] of Object.entries(resolved.codes)) {
          if (codes[code] && codes[code].race !== raceId) { ambiguous.push(`${code}: ${codes[code].race} vs ${raceId}`); continue; }
          codes[code] = { race: raceId, season, source: 'athlete-match', keepExisting: true };
          mapped++;
        }
        if (resolved.unresolved.length) console.log(`${season} | sonstige: ${resolved.unresolved.length} race days not matched to our results`);
        continue;
      }
      const pick = pickRace(group.label, races, season);
      if (!pick) { unmatched.push(`${season} | ${group.label}`); continue; }
      if (pick.ambiguous) {
        const resolved = await resolveByAthletes(db, mika, season, groupCodes, pick.ambiguous);
        for (const [code, raceId] of Object.entries(resolved.codes)) {
          if (codes[code] && codes[code].race !== raceId) { ambiguous.push(`${code}: ${codes[code].race} vs ${raceId}`); continue; }
          codes[code] = { race: raceId, season, source: 'athlete-match' };
          mapped++;
        }
        if (resolved.unresolved.length) ambiguous.push(`${season} | ${group.label} -> ${pick.ambiguous.join(', ')} (unresolved days: ${resolved.unresolved.join(', ')})`);
        continue;
      }
      for (const code of groupCodes) {
        const key = code.toUpperCase();
        if (codes[key] && codes[key].race !== pick.race.id) { ambiguous.push(`${key}: ${codes[key].race} vs ${pick.race.id}`); continue; }
        codes[key] = { race: String(pick.race.id), season, source: 'season-page-match' };
        mapped++;
      }
    }
    console.log(`${season}: ${groups.length} races on the page, ${mapped} codes mapped`);
  }

  const entries = Object.entries(codes);
  console.log(`\n${entries.length} codes found`);
  if (DRY_RUN) {
    const known = new Map((await db.execute('SELECT code, race_id, source FROM race_codes')).rows.map((r) => [String(r.code), r]));
    const fresh = entries.filter(([code]) => !known.has(code));
    const moved = entries.filter(([code, v]) => known.has(code) && String(known.get(code).race_id) !== v.race);
    console.log(`--dry-run: ${moved.length} codes would move to another race (scraper rows are kept):`);
    const pairs = {};
    for (const [code, v] of moved) { const k = `${known.get(code).race_id} -> ${v.race} (${known.get(code).source})`; pairs[k] = (pairs[k] || 0) + 1; }
    for (const [k, n] of Object.entries(pairs)) console.log(`  ${k}: ${n}`);
    const racesNew = [...new Set(fresh.map(([, v]) => v.race))];
    console.log(`--dry-run: ${fresh.length} new codes for ${racesNew.length} races, nothing written`);
    if (racesNew.length) console.log('  ' + racesNew.join(', '));
  } else {
    const now = new Date().toISOString();
    for (let i = 0; i < entries.length; i += 200) {
      const stmts = entries.slice(i, i + 200).map(([code, v]) => ({
        sql: `INSERT INTO race_codes (code, race_id, season, source, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(code) DO UPDATE SET race_id = excluded.race_id, season = excluded.season,
                source = excluded.source, updated_at = excluded.updated_at
              WHERE race_codes.source <> 'scraper' AND race_codes.race_id <> excluded.race_id AND ${v.keepExisting ? 0 : 1}`,
        args: [code, v.race, v.season, v.source, now, now],
      }));
      for (let attempt = 0; ; attempt++) {
        try { await db.batch(stmts, 'write'); break; } catch (err) {
          if (attempt >= 10) throw err;
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    }
    const after = Number((await db.execute('SELECT COUNT(*) AS n FROM race_codes')).rows[0].n);
    console.log(`race_codes: ${before} -> ${after} rows`);
  }
  if (unmatched.length) console.log(`\nNot matched to a race (${unmatched.length}):\n  ` + unmatched.join('\n  '));
  if (ambiguous.length) console.log(`\nAmbiguous, left out (${ambiguous.length}):\n  ` + ambiguous.join('\n  '));
}

if (process.argv[1] && process.argv[1].endsWith('sync_race_codes.mjs')) {
  main().then(() => process.exit(0)).catch((err) => { console.error(err.message); process.exit(1); });
}
