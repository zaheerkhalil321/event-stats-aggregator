#!/usr/bin/env node
/**
 * Compares, per race and division, how many results results.hyrox.com lists with how many are in
 * the database. Reads list pages only (no athlete detail pages), through the paced mika client.
 *
 *   node scripts/verify_race_counts.mjs                       # races of the last 21 days
 *   node scripts/verify_race_counts.mjs --from 2026-09-01 --to 2026-10-31
 *   node scripts/verify_race_counts.mjs --race "Mexico City"  # one race (label contains this text)
 *   node scripts/verify_race_counts.mjs --fix                 # re-sync races with missing results and
 *                                                              # move results stored under the wrong race
 *   node scripts/verify_race_counts.mjs --json report.json --markdown report.md
 *   node scripts/verify_race_counts.mjs --season season-7 --season-label 24/25 --from 2024-06-01   # an older season (report only)
 *
 * Saved site counts (table verify_site_counts, scripts/lib/site_counts.mjs), for past seasons whose
 * results no longer change:
 *   --save-site-counts          keep the site counts of every race checked
 *   --refresh-saved             read from the site only races never saved or saved more than
 *                               --max-age-days ago (default 90), at most --limit races; saves them.
 *                               --pending-file F writes how many still wait for a later run.
 *   --from-saved                no site requests: compare the database with the saved counts
 *   --create-table              create verify_site_counts and stop
 *
 * A race counts as "missing" when the site has more results than the database by more than
 * --threshold (default: 5 results or 0.5%, whichever is larger). Combined "Overall" and "ALL" waves
 * are skipped (they repeat other waves); waves mika lists under "sonstige" are added to their race.
 * Results stored under the wrong race (mika filed them in another race's day wave while the races
 * ran; Dallas teams in Guangzhou) are found with the Overall lists of the races in the date range and,
 * with --fix, moved to their race (scripts/lib/misfiled.mjs). Without --fix they are only reported.
 * Exit code 2 when, after any --fix, a race is still missing results.
 */
import dotenv from 'dotenv';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createClient } from '@libsql/client';
import { reconnectingClient } from './lib/db_retry.mjs';
import { alignToStoredTeams, loadRaceRows } from './lib/team_identity.mjs';
import { alignToStoredSingles, loadIdlessSingles } from './lib/single_identity.mjs';
import { createMikaClient } from './lib/mika_http.mjs';
import { baseIdp, divisionLabel, extraWavesFor, isOverallWave, isTestResult, parseListPage, parseSeasonGroups, planMisfiledRepairs, resolveCalendarRace } from './lib/mika_list.mjs';
import { relocateResult } from './lib/misfiled.mjs';
import { refreshRaceDivisionCounts } from './lib/race_division_counts.mjs';
import { raceOwners, waveItems } from './lib/overall_owners.mjs';
import { planExtraCleanup } from './lib/extra_results.mjs';
import { planOverallFill } from './lib/overall_fill.mjs';
import { SITE_COUNTS_DDL, parseSaved, planRefresh, savedRow, siteCountsTableExists } from './lib/site_counts.mjs';

dotenv.config();

const args = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  if (i >= 0 && args[i + 1] && !args[i + 1].startsWith('--')) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.split('=').slice(1).join('=') : fallback;
};
const flag = (name) => args.includes(`--${name}`);

const SEASON = arg('season', 'season-9');
const SEASON_LABEL = arg('season-label', '26/27');
const today = new Date().toISOString().slice(0, 10);
const FROM = arg('from', new Date(Date.now() - 21 * 86_400_000).toISOString().slice(0, 10));
const TO = arg('to', today);
const RACE = arg('race');
// Re-syncing goes through sync_live.mjs, which reads the current season only. Older seasons are
// checked and reported; their gaps are fixed by hand (another importer could file results under
// the wrong race id).
const CURRENT_SEASON = 'season-9';
const FIX = flag('fix') && SEASON === CURRENT_SEASON;
if (flag('fix') && !FIX) console.log(`--fix is only for ${CURRENT_SEASON}; ${SEASON} is checked and reported only.`);
const MIN_GAP = Number(arg('threshold', '5'));
const REFRESH = flag('refresh-saved');
const FROM_SAVED = flag('from-saved');
const SAVE = flag('save-site-counts') || REFRESH;
const LIMIT = Number(arg('limit', 'Infinity'));
const MAX_AGE_DAYS = Number(arg('max-age-days', '90'));
const BASE = `https://results.hyrox.com/${SEASON}/`;

// Reconnects when the connection drops while a re-sync runs (it can take 40+ minutes).
const db = reconnectingClient(() => createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN }));
const mika = createMikaClient({ rate: Number(arg('rate', '1.5')), maxRate: 3, log: () => {} });


const isTestRow = (item) => isTestResult(item.name);

async function listPage(wave, sex, page) {
  const r = await mika.get(`${BASE}?event=${wave}&pid=list&num_results=100&search[sex]=${sex}&page=${page}`);
  if (!r.text) throw new Error(`no answer for ${wave} ${sex} page ${page} (status ${r.status})`);
  return parseListPage(r.text);
}

/** Each result once: some day lists (e.g. 2025 Valencia) show every athlete twice. */
export function uniqueItems(items) {
  const seen = new Set();
  return items.filter((i) => {
    const key = i.idp ? baseIdp(i.idp) : `${i.name}|${i.time ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Results of one wave and sex: exact counter when mika gives one, else a search over page numbers. */
async function countWave(wave, sex) {
  const first = await listPage(wave, sex, 1);
  if (uniqueItems(first.items).length < first.items.length) {
    // Repeated rows: page counts would double, so read every page and count each result once.
    const items = [...first.items];
    for (let p = 2, last = first; last.items.length === 100; p++) {
      last = await listPage(wave, sex, p);
      items.push(...last.items);
    }
    return uniqueItems(items.filter((i) => !isTestRow(i))).length;
  }
  const real = first.items.filter((i) => !isTestRow(i)).length;
  if (first.items.length < 100) return real;
  if (first.total && !first.totalIsLowerBound) return first.total;
  let lo = 1;
  let hi = 2;
  let hiItems = (await listPage(wave, sex, hi)).items.length;
  while (hiItems === 100) {
    lo = hi;
    hi *= 2;
    hiItems = (await listPage(wave, sex, hi)).items.length;
  }
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    const n = (await listPage(wave, sex, mid)).items.length;
    if (n === 100) lo = mid;
    else {
      hi = mid;
      hiItems = n;
    }
  }
  return lo * 100 + hiItems;
}

/**
 * Site results per division. With an owner map (from the Overall lists of the races checked), a
 * result that another race's Overall list claims is counted for that race instead (mika sometimes
 * files a race's results in another race's day wave); those go into `transfers[raceId][division]`.
 */
// Result ids each race's lists name (day waves and Overall lists), filled while counting; a race is
// in listsRead only when its day waves were read item by item (see siteCounts).
const listedByRace = new Map();
const listsRead = new Set();
const listedIn = (raceId) => {
  if (!listedByRace.has(raceId)) listedByRace.set(raceId, new Set());
  return listedByRace.get(raceId);
};

async function siteCounts(group, sonstige, raceId, owners, transfers) {
  if (owners.size) listsRead.add(raceId);
  const waves = [...group.options, ...extraWavesFor(group, sonstige)].filter(
    (o) => !isOverallWave(o.val) && !/OVERALL/i.test(o.text) && o.text.trim().toUpperCase() !== 'ALL',
  );
  const byDivision = {};
  for (const w of waves) {
    const up = w.text.toUpperCase();
    const sexes = up.includes('DOUBLES') || up.includes('RELAY') ? ['M', 'W', 'X'] : ['M', 'W'];
    for (const sex of sexes) {
      const div = divisionLabel(w.text, sex);
      let n;
      if (owners.size === 0) {
        n = await countWave(w.val, sex);
      } else {
        const items = uniqueItems((await waveItems(mika, SEASON, w.val, sex)).filter((i) => !isTestRow(i)));
        n = 0;
        for (const it of items) {
          const to = owners.get(baseIdp(it.idp));
          listedIn(to ?? raceId).add(baseIdp(it.idp));
          if (to && to !== raceId) {
            transfers[to] ??= {};
            transfers[to][div] = (transfers[to][div] ?? 0) + 1;
          } else n++;
        }
      }
      if (n > 0) byDivision[div] = (byDivision[div] ?? 0) + n;
    }
  }
  return byDivision;
}

// ---------- independent check: mika's "Overall" lists ----------
// An "Overall" wave lists every result of one family (H_ = open, HD_ = doubles, ...) across all days
// and groups, wherever mika filed the waves. Comparing those totals with the database does not
// depend on how the scraper finds waves, so it catches waves the wave-by-wave check cannot see.
const FAMILY_OF_PREFIX = { H: 'HYROX', HD: 'HYROX DOUBLES', HA: 'HYROX ADAPTIVE', HPRO: 'HYROX PRO', HDP: 'HYROX PRO DOUBLES', HMR: 'HYROX TEAM RELAY' };

export function familyOfDivision(division) {
  const d = division.toUpperCase();
  const sex = / MIXED$/.test(d) ? 'X' : / WOMEN$/.test(d) ? 'W' : / MEN$/.test(d) ? 'M' : null;
  const base = d.replace(/ (MEN|WOMEN|MIXED)$/, '');
  return sex ? { family: base, sex } : null;
}

async function overallCounts(group, sonstige) {
  const waves = [...group.options, ...extraWavesFor(group, sonstige)].filter((o) => isOverallWave(o.val) && !/^ALL__/i.test(o.val));
  const out = {};
  for (const w of waves) {
    const family = FAMILY_OF_PREFIX[w.val.split('_')[0]];
    if (!family) continue;
    for (const sex of ['M', 'W', 'X']) {
      const n = await countWave(w.val, sex);
      if (n > 0) out[`${family}|${sex}`] = (out[`${family}|${sex}`] ?? 0) + n;
    }
  }
  return out;
}

function compareOverall(overall, dbc) {
  const fromDb = {};
  for (const [division, n] of Object.entries(dbc)) {
    const f = familyOfDivision(division);
    if (f) fromDb[`${f.family}|${f.sex}`] = (fromDb[`${f.family}|${f.sex}`] ?? 0) + n;
  }
  return Object.entries(overall).map(([key, site]) => {
    const [family, sex] = key.split('|');
    return { family, sex, site, db: fromDb[key] ?? 0, diff: (fromDb[key] ?? 0) - site };
  });
}

async function dbCounts(raceId) {
  const r = await db.execute({
    // Disqualified results stay stored (marked, scripts/lib/live_dsq.mjs) but the site does not list them.
    sql: `SELECT division, COUNT(*) AS n FROM hyrox_athlete_results
          WHERE race_id = ? AND (disqual_reason IS NULL OR TRIM(disqual_reason) = '') GROUP BY division`,
    args: [raceId],
  });
  return Object.fromEntries(r.rows.map((x) => [String(x.division), Number(x.n)]));
}

function compare(site, dbc) {
  const divisions = [...new Set([...Object.keys(site), ...Object.keys(dbc)])].sort();
  const rows = divisions.map((d) => ({ division: d, site: site[d] ?? 0, db: dbc[d] ?? 0, diff: (dbc[d] ?? 0) - (site[d] ?? 0) }));
  const siteTotal = rows.reduce((a, r) => a + r.site, 0);
  const missing = rows.reduce((a, r) => a + Math.max(0, -r.diff), 0);
  const extra = rows.reduce((a, r) => a + Math.max(0, r.diff), 0);
  const limit = Math.max(MIN_GAP, Math.ceil(siteTotal * 0.005));
  return { rows, siteTotal, dbTotal: rows.reduce((a, r) => a + r.db, 0), missing, extra, missingOverLimit: missing > limit, limit };
}

/**
 * Results stored under the wrong race. Reads the stored results of `raceIds`, plans the moves with
 * the Overall lists (planMisfiledRepairs) and, with --fix, carries them out. Also lists results that
 * two races hold while no Overall list says which one is right (reported only).
 */
async function repairMisfiled(raceIds, owners, families) {
  const out = { moves: 0, moved: 0, merged: 0, kept: 0, byPair: {}, held: [], unresolved: [] };
  if (!raceIds.length) return out;
  // One race at a time, 5000 rows per query: a single answer for all races of three weeks is too
  // large for the database (RESPONSE_TOO_LARGE, 24 races / 100k+ rows).
  const rows = [];
  for (const raceId of raceIds) {
    for (let lastId = 0; ;) {
      const r = await db.execute({
        sql: `SELECT id, mika_idp, division FROM hyrox_athlete_results
              WHERE race_id = ? AND mika_idp IS NOT NULL AND id > ? ORDER BY id LIMIT 5000`,
        args: [raceId, lastId],
      });
      for (const x of r.rows) rows.push({ id: Number(x.id), race_id: raceId, mika_idp: String(x.mika_idp), division: String(x.division) });
      if (r.rows.length < 5000) break;
      lastId = Number(r.rows[r.rows.length - 1].id);
    }
  }
  const ownerRows = new Map();
  const racesOf = new Map();
  for (const row of rows) {
    const id = baseIdp(row.mika_idp);
    ownerRows.set(`${row.race_id}|${id}`, row.id);
    if (!racesOf.has(id)) racesOf.set(id, new Set());
    racesOf.get(id).add(row.race_id);
  }
  const plan = planMisfiledRepairs(rows, { owners, families, ownerRows });
  out.moves = plan.moves.length;
  out.held = plan.held;
  for (const m of plan.moves) {
    const pair = `${m.row.race_id} -> ${m.to}`;
    out.byPair[pair] = (out.byPair[pair] ?? 0) + 1;
  }
  // Two races hold one result and no Overall list settles it: report, never guess.
  const planned = new Set(plan.moves.map((m) => baseIdp(m.row.mika_idp)));
  for (const [id, set] of racesOf) {
    if (set.size > 1 && !planned.has(id)) out.unresolved.push({ idp: id, races: [...set].sort() });
  }
  for (const [pair, n] of Object.entries(out.byPair)) console.log(`🧭 ${n} result(s) stored under the wrong race: ${pair}${FIX ? '' : ' (report only, run with --fix to move)'}`);
  for (const h of out.held) console.log(`⚠️ ${h.race_id} ${h.family}: ${h.claimed} of ${h.rows} results are claimed by another race, but this race has no Overall list for them; too many to move without proof, left as they are.`);
  if (out.unresolved.length) console.log(`⚠️ ${out.unresolved.length} result(s) are stored in two races and no Overall list says which is right (first: ${out.unresolved.slice(0, 3).map((u) => `${u.idp} in ${u.races.join(' + ')}`).join('; ')}).`);
  if (!FIX || !plan.moves.length) return out;

  const exec = (sql) => db.execute(sql);
  const touched = new Set();
  for (const m of plan.moves) {
    try {
      const r = await relocateResult(exec, m.row.race_id, m.to, m.row.mika_idp, { log: (msg) => console.log(`   ⚠️ ${msg}`) });
      out[r]++;
      if (r !== 'kept') touched.add(m.row.race_id).add(m.to);
    } catch (err) {
      out.kept++;
      console.log(`   ⚠️ ${m.row.mika_idp} (${m.row.race_id} -> ${m.to}) not moved: ${err.message}`);
    }
  }
  for (const raceId of touched) {
    await db.execute({
      sql: `UPDATE hyrox_races SET athletes_count = (
              SELECT COALESCE(SUM(CASE WHEN division LIKE '%RELAY%' THEN 4 WHEN division LIKE '%DOUBLES%' THEN 2 ELSE 1 END), 0)
              FROM hyrox_athlete_results WHERE race_id = ?) WHERE id = ?`,
      args: [raceId, raceId],
    });
    await refreshRaceDivisionCounts(db, raceId);
  }
  console.log(`🧭 Wrong-race results: ${out.moved} moved, ${out.merged} already in their race (copy dropped), ${out.kept} left (could not move).`);
  return out;
}

/**
 * Extra results of one race after it ended (scripts/lib/extra_results.mjs): test rows, one result
 * stored twice, copies another race lists and stores. With --fix they are deleted; every deleted row
 * goes into the JSON report whole (the workflow keeps it as an artifact), so it can be put back.
 * Results the site no longer lists are reported only.
 */
async function cleanupExtras(raceId) {
  const r = await db.execute({
    sql: `SELECT id, mika_idp, full_name, division, disqual_reason, overall_rank, age_group,
            run_1, skierg, wall_balls,
            (station_ranks IS NOT NULL) AS station_ranks, (cumulative_times IS NOT NULL) AS cumulative_times,
            (team_members IS NOT NULL) AS team_members
          FROM hyrox_athlete_results WHERE race_id = ?`,
    args: [raceId],
  });
  const rows = r.rows.map((x) => ({
    ...x,
    station_ranks: Number(x.station_ranks) ? 1 : null,
    cumulative_times: Number(x.cumulative_times) ? 1 : null,
    team_members: Number(x.team_members) ? 1 : null,
  }));
  const listed = listsRead.has(raceId) ? listedIn(raceId) : null;

  // Ids this race does not list but another race both lists and stores.
  const storedElsewhere = new Map();
  if (listed) {
    const notListed = [...new Set(rows.filter((x) => x.mika_idp && !listed.has(String(x.mika_idp))).map((x) => String(x.mika_idp)))];
    for (let i = 0; i < notListed.length; i += 200) {
      const chunk = notListed.slice(i, i + 200);
      const o = await db.execute({
        sql: `SELECT race_id, mika_idp FROM hyrox_athlete_results WHERE race_id != ? AND mika_idp IN (${chunk.map(() => '?').join(',')})`,
        args: [raceId, ...chunk],
      });
      for (const x of o.rows) {
        const other = String(x.race_id);
        if (listsRead.has(other) && listedIn(other).has(String(x.mika_idp))) storedElsewhere.set(String(x.mika_idp), other);
      }
    }
  }

  const plan = planExtraCleanup(rows, { listed, storedElsewhere });
  const out = {
    planned: plan.drop.length,
    byKind: plan.drop.reduce((a, d) => ({ ...a, [d.kind]: (a[d.kind] ?? 0) + 1 }), {}),
    held: plan.held,
    unlisted: plan.unlisted.map((x) => ({ id: Number(x.id), mika_idp: x.mika_idp, full_name: x.full_name, division: x.division })),
    deleted: 0,
    deletedRows: [],
  };
  if (plan.tooMany) console.log(`   ⚠️ ${raceId}: ${plan.held} extra result(s) found, too many to delete safely; report only.`);
  if (!FIX || !plan.drop.length) return out;

  const ids = plan.drop.map((d) => Number(d.row.id));
  const why = new Map(plan.drop.map((d) => [Number(d.row.id), { kind: d.kind, keep: d.keep ?? null, race: d.race ?? null }]));
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const ph = chunk.map(() => '?').join(',');
    const full = await db.execute({ sql: `SELECT * FROM hyrox_athlete_results WHERE race_id = ? AND id IN (${ph})`, args: [raceId, ...chunk] });
    for (const x of full.rows) out.deletedRows.push({ ...why.get(Number(x.id)), row: { ...x } });
    const del = await db.execute({ sql: `DELETE FROM hyrox_athlete_results WHERE race_id = ? AND id IN (${ph})`, args: [raceId, ...chunk] });
    out.deleted += Number(del.rowsAffected ?? 0);
  }
  await db.execute({
    sql: `UPDATE hyrox_races SET athletes_count = (
            SELECT COALESCE(SUM(CASE WHEN division LIKE '%RELAY%' THEN 4 WHEN division LIKE '%DOUBLES%' THEN 2 ELSE 1 END), 0)
            FROM hyrox_athlete_results WHERE race_id = ?) WHERE id = ?`,
    args: [raceId, raceId],
  });
  await refreshRaceDivisionCounts(db, raceId);
  console.log(`   🧹 ${raceId}: ${out.deleted} extra result(s) deleted (${Object.entries(out.byKind).map(([k, n]) => `${n} ${k}`).join(', ')})`);
  return out;
}

/**
 * Results the Overall lists have and the database does not, added from the Overall list itself
 * (scripts/lib/overall_fill.mjs): a re-sync reads day lists only and cannot find them. With --fix.
 */
async function fillFromOverall(group, sonstige, raceId, overallRows, owners) {
  const out = { added: 0, held: 0, byDivision: {} };
  const short = overallRows.filter((r) => r.diff < 0);
  if (!short.length) return out;
  const waves = [...group.options, ...extraWavesFor(group, sonstige)].filter((o) => isOverallWave(o.val) && !/^ALL__/i.test(o.val));
  for (const { family, sex } of short) {
    for (const w of waves.filter((x) => FAMILY_OF_PREFIX[x.val.split('_')[0]] === family)) {
      const items = await waveItems(mika, SEASON, w.val, sex);
      const ids = [...new Set(items.map((i) => baseIdp(i.idp)).filter(Boolean))];
      const storedAnywhere = new Set();
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        const r = await db.execute({ sql: `SELECT DISTINCT mika_idp FROM hyrox_athlete_results WHERE mika_idp IN (${chunk.map(() => '?').join(',')})`, args: chunk });
        for (const x of r.rows) storedAnywhere.add(String(x.mika_idp));
      }
      const { rows, held } = planOverallFill(items, { family, sex, raceId, storedAnywhere, owners });
      // One team, one row: a team stored under another spelling is renamed to it, so the insert below
      // hits the existing row and does nothing (scripts/lib/team_identity.mjs).
      const q = async (sql, args) => (await db.execute({ sql, args })).rows;
      alignToStoredTeams(rows, await loadRaceRows(q, raceId));
      alignToStoredSingles(rows, await loadIdlessSingles(q, raceId));
      out.held += held;
      if (held) console.log(`   ⚠️ ${raceId} ${family} ${sex}: ${held} result(s) only in the Overall list, too many to add safely; report only.`);
      for (const row of rows) {
        const r = await db.execute({
          sql: `INSERT INTO hyrox_athlete_results (race_id, full_name, division, gender, nationality, age_group, total_time, mika_idp)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          args: [row.race_id, row.full_name, row.division, row.gender, row.nationality, row.age_group, row.total_time, row.mika_idp],
        });
        if (Number(r.rowsAffected ?? 0)) {
          out.added++;
          out.byDivision[row.division] = (out.byDivision[row.division] ?? 0) + 1;
        }
      }
    }
  }
  if (out.added) {
    await db.execute({
      sql: `UPDATE hyrox_races SET athletes_count = (
              SELECT COALESCE(SUM(CASE WHEN division LIKE '%RELAY%' THEN 4 WHEN division LIKE '%DOUBLES%' THEN 2 ELSE 1 END), 0)
              FROM hyrox_athlete_results WHERE race_id = ?) WHERE id = ?`,
      args: [raceId, raceId],
    });
    await refreshRaceDivisionCounts(db, raceId);
    console.log(`   ➕ ${raceId}: ${out.added} result(s) added from the Overall lists (${Object.entries(out.byDivision).map(([d, n]) => `${n} ${d}`).join(', ')})`);
  }
  return out;
}

/** Saved site counts of this season (no site requests), compared with the database. */
async function checkFromSaved() {
  const r = await db.execute({ sql: 'SELECT * FROM verify_site_counts WHERE season = ? ORDER BY race_id', args: [SEASON] });
  const saved = r.rows.map(parseSaved).filter((s) => !RACE || (s.label ?? s.raceId).toLowerCase().includes(RACE.toLowerCase()));
  const dates = new Map((await db.execute('SELECT id, date, status FROM hyrox_races')).rows.map((x) => [String(x.id), x]));
  const report = [];
  for (const s of saved) {
    const race = dates.get(s.raceId);
    if (!race) {
      console.log(`⚠️  ${s.raceId}: saved counts, but the race is no longer in hyrox_races`);
      continue;
    }
    if (String(race.date) < FROM || String(race.date) > TO) continue;
    const dbc = await dbCounts(s.raceId);
    const result = compare(s.site, dbc);
    const overallRows = compareOverall(s.overall, dbc);
    const om = overallRows.reduce((a, x) => a + Math.max(0, -x.diff), 0);
    if (om > result.limit) result.missingOverLimit = true;
    result.overallMissing = om;
    const overallExtra = overallRows.reduce((a, x) => a + Math.max(0, x.diff), 0);
    result.extraOverLimit = result.extra > result.limit && (overallRows.length === 0 || overallExtra > result.limit);
    result.overallExtra = overallExtra;
    report.push({ race: s.raceId, label: s.label, date: String(race.date), status: String(race.status), fixed: false, movedIn: 0, siteSavedAt: s.fetchedAt, ...result, overall: overallRows, cleanup: null, overallFill: null });
    logRace(s.raceId, result, overallRows, 0);
  }
  return report;
}

function logRace(raceId, result, overallRows, moved) {
  const mark = result.missingOverLimit ? '❌' : result.extraOverLimit ? '⚠️ ' : '✅';
  console.log(`${mark} ${String(raceId).padEnd(30)} site ${String(result.siteTotal).padStart(6)}  db ${String(result.dbTotal).padStart(6)}  missing ${String(result.missing).padStart(5)}  extra ${String(result.extra).padStart(5)}  | overall lists: missing ${result.overallMissing}${moved ? `  | ${moved} filed by mika under another race` : ''}`);
  for (const r of overallRows.filter((x) => x.diff < 0)) {
    console.log(`     overall ${(r.family + ' ' + r.sex).padEnd(26)} site ${String(r.site).padStart(6)}  db ${String(r.db).padStart(6)}  ${r.diff}`);
  }
  for (const r of result.rows.filter((x) => Math.abs(x.diff) > 0)) {
    console.log(`     ${r.division.padEnd(32)} site ${String(r.site).padStart(6)}  db ${String(r.db).padStart(6)}  ${r.diff > 0 ? '+' : ''}${r.diff}`);
  }
}

async function main() {
  if (flag('create-table')) {
    await db.execute(SITE_COUNTS_DDL);
    console.log('verify_site_counts is ready.');
    return;
  }
  const saveOk = (SAVE || FROM_SAVED) && (await siteCountsTableExists(db));
  if ((SAVE || FROM_SAVED) && !saveOk) {
    console.log('⚠️ Table verify_site_counts is missing (run with --create-table once): site counts are not saved.');
    if (FROM_SAVED || REFRESH) {
      process.exitCode = 1;
      return;
    }
  }
  let report;
  let misfiled = { moves: 0, moved: 0, merged: 0, kept: 0, byPair: {}, held: [], unresolved: [] };
  if (FROM_SAVED) report = await checkFromSaved();
  else ({ report, misfiled } = await checkSite(saveOk));
  writeReports(report, misfiled);
}

async function checkSite(saveOk) {
  const races = (await db.execute('SELECT id, name, city, date, end_date, season, status FROM hyrox_races')).rows;
  const groups = parseSeasonGroups((await mika.get(`${BASE}?pid=list`)).text);
  const sonstige = groups.find((g) => /sonstige/i.test(g.label));
  const report = [];

  // 1. The races to check, matched to the calendar as of their own days.
  const checks = [];
  for (const group of groups) {
    if (group === sonstige) continue;
    if (RACE && !group.label.toLowerCase().includes(RACE.toLowerCase())) continue;
    const candidates = races.filter((r) => String(r.date) >= FROM && String(r.date) <= TO && String(r.date) <= today);
    const race = candidates.find((r) => resolveCalendarRace(group.label, candidates, String(r.date), SEASON_LABEL)?.id === r.id);
    if (race) checks.push({ group, race });
  }

  // 1b. --refresh-saved: only races whose saved counts are missing or old, oldest first.
  if (REFRESH) {
    const saved = await db.execute({ sql: 'SELECT race_id, fetched_at FROM verify_site_counts WHERE season = ?', args: [SEASON] });
    const fetchedAt = new Map(saved.rows.map((x) => [String(x.race_id), String(x.fetched_at)]));
    const { take, pending } = planRefresh(checks.map((c) => String(c.race.id)), fetchedAt, { maxAgeDays: MAX_AGE_DAYS, limit: LIMIT });
    const keep = new Set(take);
    checks.splice(0, checks.length, ...checks.filter((c) => keep.has(String(c.race.id))));
    console.log(`Saved site counts: ${fetchedAt.size} race(s) of ${SEASON}; reading ${take.length} from the site now, ${pending} left for a later run.`);
    if (arg('pending-file')) fs.writeFileSync(arg('pending-file'), String(pending));
  }

  // 2. Which race each result belongs to, from the Overall lists of every race in the date range
  //    (also when only one race is checked, so a race running the same weekend is seen).
  //    A race that started up to two weeks before --from can still overlap a checked race (Dallas
  //    began two days before Guangzhou), so those are candidates too.
  const overlapFrom = new Date(Date.parse(FROM) - 14 * 86_400_000).toISOString().slice(0, 10);
  const inRange = [];
  for (const group of groups) {
    if (group === sonstige) continue;
    const candidates = races
      .filter((r) => String(r.date) >= overlapFrom && String(r.date) <= TO && String(r.date) <= today)
      .sort((x, y) => String(y.date).localeCompare(String(x.date))); // newest first: a city's latest race
    const race = checks.find((c) => c.group === group)?.race ?? candidates.find((r) => resolveCalendarRace(group.label, candidates, String(r.date), SEASON_LABEL)?.id === r.id);
    if (race && checks.some((c) => String(race.date) <= String(c.race.end_date ?? c.race.date) && String(race.end_date ?? race.date) >= String(c.race.date))) {
      inRange.push({ raceId: String(race.id), group });
    }
  }
  const { owners, families } = await raceOwners(mika, SEASON, inRange, sonstige);
  for (const [id, raceId] of owners) listedIn(raceId).add(id);
  console.log(`Overall lists of ${inRange.length} race(s) give ${owners.size} results a race.`);

  // 2b. Results already stored under the wrong race go to their race before anything is counted
  //     (only for the current season: older seasons are reported, see FIX).
  // A failure here must not stop the count check itself.
  const misfiled = await repairMisfiled([...new Set(inRange.map((r) => r.raceId))], owners, families).catch((err) => {
    console.log(`⚠️ Wrong-race check failed: ${err.message}`);
    return { moves: 0, moved: 0, merged: 0, kept: 0, byPair: {}, held: [], unresolved: [], error: err.message };
  });

  // 3. Site counts per race (results moved to the race whose Overall list claims them).
  const transfers = {};
  for (const c of checks) c.site = await siteCounts(c.group, sonstige, String(c.race.id), owners, transfers);
  // Races running at the same time that are not checked themselves can still hold results of a
  // checked race in their waves: read them only for those transfers.
  if (owners.size) {
    for (const r of inRange) {
      if (!checks.some((c) => String(c.race.id) === r.raceId)) await siteCounts(r.group, sonstige, r.raceId, owners, transfers);
    }
  }
  for (const c of checks) {
    for (const [div, n] of Object.entries(transfers[String(c.race.id)] ?? {})) c.site[div] = (c.site[div] ?? 0) + n;
  }

  // 4. Compare with the database, re-sync what is missing.
  for (const { group, race, site } of checks) {
    const overall = await overallCounts(group, sonstige);
    if (saveOk) {
      await db.execute(savedRow({ raceId: String(race.id), season: SEASON, label: group.label, site, overall, fetchedAt: new Date().toISOString() }));
    }
    let result = compare(site, await dbCounts(String(race.id)));
    let overallRows = compareOverall(overall, await dbCounts(String(race.id)));
    const overallMissing = () => overallRows.reduce((a, r) => a + Math.max(0, -r.diff), 0);
    // Missing by either check counts as missing.
    const markMissing = () => {
      const om = overallMissing();
      if (om > result.limit) result.missingOverLimit = true;
      result.overallMissing = om;
    };
    markMissing();
    let fixed = false;
    if (FIX && result.missingOverLimit) {
      console.log(`↻ ${race.id}: ${result.missing} results missing, re-syncing "${group.label}"…`);
      const run = spawnSync('node', ['sync_live.mjs', `--race=${group.label}`, '--splits=0'], { stdio: 'inherit', env: process.env });
      fixed = run.status === 0;
      result = compare(site, await dbCounts(String(race.id)));
      overallRows = compareOverall(overall, await dbCounts(String(race.id)));
      markMissing();
    }
    // Extra results, once the race is over (the site's lists are final by then).
    let cleanup = null;
    if (String(race.end_date ?? race.date) < today) {
      cleanup = await cleanupExtras(String(race.id)).catch((err) => ({ error: err.message }));
      if (cleanup.deleted) {
        result = compare(site, await dbCounts(String(race.id)));
        overallRows = compareOverall(overall, await dbCounts(String(race.id)));
        markMissing();
      }
    }
    // Too many results counts as a difference too, unless mika's own Overall lists agree with the
    // database (some day lists come back empty while the Overall list is complete: Helsinki 2026).
    const overallExtra = overallRows.reduce((a, r) => a + Math.max(0, r.diff), 0);
    result.extraOverLimit = result.extra > result.limit && (overallRows.length === 0 || overallExtra > result.limit);
    result.overallExtra = overallExtra;
    // Still short by the Overall lists: add what only the Overall list has.
    let overallFill = null;
    if (FIX && overallMissing() > 0) {
      overallFill = await fillFromOverall(group, sonstige, String(race.id), overallRows, owners).catch((err) => ({ error: err.message }));
      if (overallFill.added) {
        result = compare(site, await dbCounts(String(race.id)));
        overallRows = compareOverall(overall, await dbCounts(String(race.id)));
        markMissing();
      }
    }
    const moved = Object.values(transfers[String(race.id)] ?? {}).reduce((a, n) => a + n, 0);
    report.push({ race: String(race.id), label: group.label, date: String(race.date), status: String(race.status), fixed, movedIn: moved, ...result, overall: overallRows, cleanup, overallFill });
    logRace(race.id, result, overallRows, moved);
  }
  return { report, misfiled };
}

function writeReports(report, misfiled) {
  const bad = report.filter((r) => r.missingOverLimit);
  const tooMany = report.filter((r) => !r.missingOverLimit && r.extraOverLimit);
  const cleaned = report.filter((r) => r.cleanup && (r.cleanup.planned || r.cleanup.held || r.cleanup.unlisted?.length || r.cleanup.error));
  if (arg('json')) fs.writeFileSync(arg('json'), JSON.stringify({ checkedAt: new Date().toISOString(), from: FROM, to: TO, misfiled, races: report }, null, 2));
  if (arg('markdown')) {
    const lines = [
      FROM_SAVED
        ? `Compared ${report.length} races of ${SEASON} with their saved site counts (saved ${savedSpan(report)}) on ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC.`
        : `Checked ${report.length} races of ${SEASON} (${FROM} to ${TO}) on ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC.`,
      '',
      bad.length || tooMany.length
        ? [bad.length ? `**${bad.length} race(s) still miss results.**` : '', tooMany.length ? `**${tooMany.length} race(s) hold more results than the site.**` : ''].filter(Boolean).join(' ')
        : 'All races match the results site.',
      '',
    ];
    if (misfiled.error) lines.push(`**Wrong-race check failed:** ${misfiled.error}`, '');
    if (misfiled.moves || misfiled.held.length || misfiled.unresolved.length) {
      lines.push('**Results stored under the wrong race** (mika filed them in another race\'s wave):');
      for (const [pair, n] of Object.entries(misfiled.byPair)) lines.push(`- ${n}: ${pair}${FIX ? '' : ' (not moved: report only)'}`);
      if (FIX && misfiled.moves) lines.push(`- done: ${misfiled.moved} moved, ${misfiled.merged} already in their race (copy dropped), ${misfiled.kept} could not be moved`);
      for (const h of misfiled.held) lines.push(`- held back: ${h.race_id} ${h.family}, ${h.claimed} of ${h.rows} claimed by another race without proof from this race's own Overall list`);
      if (misfiled.unresolved.length) lines.push(`- ${misfiled.unresolved.length} result(s) stored in two races with no Overall list to decide, e.g. ${misfiled.unresolved.slice(0, 5).map((u) => `${u.idp} (${u.races.join(' + ')})`).join(', ')}`);
      lines.push('');
    }
    for (const r of bad) {
      lines.push(`- **${r.race}** (${r.date}): site ${r.siteTotal}, database ${r.dbTotal}, missing ${r.missing} (by waves), ${r.overallMissing} (by Overall lists)`);
      for (const o of (r.overall || []).filter((x) => x.diff < 0)) lines.push(`  - Overall ${o.family} ${o.sex}: site ${o.site}, database ${o.db}`);
      for (const d of r.rows.filter((x) => x.diff < 0)) lines.push(`  - ${d.division}: site ${d.site}, database ${d.db}`);
    }
    if (tooMany.length) {
      lines.push('', '**More results than the site** (disqualified results not counted):');
      for (const r of tooMany) {
        lines.push(`- **${r.race}** (${r.date}): site ${r.siteTotal}, database ${r.dbTotal}, extra ${r.extra} (by waves), ${r.overallExtra} (by Overall lists)`);
        for (const d of r.rows.filter((x) => x.diff > 0)) lines.push(`  - ${d.division}: site ${d.site}, database ${d.db}`);
      }
    }
    const filled = report.filter((r) => r.overallFill && (r.overallFill.added || r.overallFill.held || r.overallFill.error));
    if (filled.length) {
      lines.push('', '**Results only mika\'s Overall lists had** (day lists empty or short):');
      for (const r of filled) {
        const f = r.overallFill;
        lines.push(`- ${r.race}: ${f.error ? `failed: ${f.error}` : `${f.added} added${f.held ? `, ${f.held} held back (too many to add safely)` : ''}`}`);
      }
    }
    if (cleaned.length) {
      lines.push('', `**Extra results after the race**${FIX ? '' : ' (report only)'}:`);
      for (const r of cleaned) {
        const c = r.cleanup;
        if (c.error) { lines.push(`- ${r.race}: check failed: ${c.error}`); continue; }
        const kinds = Object.entries(c.byKind).map(([k, n]) => `${n} ${k}`).join(', ');
        const parts = [];
        if (c.planned) parts.push(FIX ? `${c.deleted} deleted (${kinds})` : `${c.planned} to delete (${kinds})`);
        if (c.held) parts.push(`${c.held} held back (too many to delete safely)`);
        if (c.unlisted.length) parts.push(`${c.unlisted.length} no longer listed by the site and not marked disqualified (kept), e.g. ${c.unlisted.slice(0, 3).map((u) => u.full_name).join('; ')}`);
        lines.push(`- ${r.race}: ${parts.join('; ')}`);
      }
      if (FIX) lines.push('', 'Deleted rows are kept whole in report.json (workflow artifact) under races[].cleanup.deletedRows.');
    }
    fs.writeFileSync(arg('markdown'), lines.join('\n') + '\n');
  }
  console.log(`\n${report.length} races checked, ${bad.length} with missing results, ${tooMany.length} with too many.`);
  process.exitCode = bad.length || tooMany.length ? 2 : 0;
}

function savedSpan(report) {
  const at = report.map((r) => r.siteSavedAt?.slice(0, 10)).filter(Boolean).sort();
  return at.length ? (at[0] === at[at.length - 1] ? at[0] : `${at[0]} to ${at[at.length - 1]}`) : 'never';
}

main().catch((err) => {
  console.error('verify failed:', err);
  process.exitCode = 1;
});
