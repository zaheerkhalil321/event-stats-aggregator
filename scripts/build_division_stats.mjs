#!/usr/bin/env node
/**
 * Builds table division_stats: per division, everything the API's percentile, simulator and
 * division-stats endpoints read (a scan of ~1.8M rows would take ~20 s per API call).
 *
 * Incremental (once table race_division_hist exists): each race's histograms per division are saved
 * there. A run reads a cheap signature per race (one small answer per race) and reads the rows only
 * of races that are new or changed (results added, removed, moved, disqualified, times corrected,
 * splits filled in); every other race's saved histograms are added as they are. Adding histograms
 * gives exactly the numbers a full scan gives. A full re-read of every race is done when the last
 * one is older than --full-every-days (default 30), or with --full.
 *
 * Without race_division_hist (before it is created) it reads every race, as it always did.
 *
 * Races are read in id order, --page rows a query (default 5000): one answer for a whole big race
 * (London 2026, 25k+ rows) is more than the database sends at once (RESPONSE_TOO_LARGE).
 *
 * Usage:
 *   node scripts/build_division_stats.mjs                  # read new/changed races, rebuild stats
 *   node scripts/build_division_stats.mjs --full           # read every race again
 *   node scripts/build_division_stats.mjs --create-table   # create race_division_hist and stop
 *   node scripts/build_division_stats.mjs --dry-run        # compute and print, write nothing
 *   node scripts/build_division_stats.mjs --target-url file:/tmp/stats.db --target-token x --races a,b
 *       (read the live DB, write somewhere else: with --races only to a non-live target)
 */

import { createClient } from '@libsql/client';
import dotenv from 'dotenv';
import { reconnectingClient } from './lib/db_retry.mjs';
import {
  STATIONS, newDivisionAcc, addRow, divisionRow, DIVISION_STATS_DDL,
  RACE_HIST_DDL, RACE_SIGNATURE_SQL, signatureOf, serializeAcc, deserializeAcc, mergeAcc,
} from './lib/division_stats.mjs';

dotenv.config();

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const FULL = flag('--full') || flag('--force');
const DRY = flag('--dry-run');
const FULL_EVERY_DAYS = Number(opt('--full-every-days', '30'));
const PAUSE_MS = Number(opt('--pause-ms', '150'));
const PAGE = Number(opt('--page', '5000'));
const RACES = opt('--races', '').split(',').map((r) => r.trim()).filter(Boolean);
const ONLY = opt('--divisions', '').split(',').map((d) => d.trim().toUpperCase()).filter(Boolean);
const TARGET_URL = opt('--target-url', process.env.TURSO_DATABASE_URL);
const TARGET_IS_LIVE = TARGET_URL === process.env.TURSO_DATABASE_URL;

const source = reconnectingClient(() => createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN }));
const target = reconnectingClient(() => createClient({ url: TARGET_URL, authToken: opt('--target-token', process.env.TURSO_AUTH_TOKEN) }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const seconds = (t0) => ((Date.now() - t0) / 1000).toFixed(1);

/** Reads one race's rows in pages and returns Map(division -> accumulator). */
async function readRace(raceId) {
  const cols = ['id', 'division', 'total_time', 'disqual_reason', ...STATIONS].join(', ');
  const accs = new Map();
  let rows = 0;
  for (let lastId = 0; ;) {
    const res = await source.execute({
      sql: `SELECT ${cols} FROM hyrox_athlete_results WHERE race_id = ? AND id > ? ORDER BY id LIMIT ${PAGE}`,
      args: [raceId, lastId],
    });
    for (const row of res.rows) {
      const division = String(row.division ?? '');
      if (!accs.has(division)) accs.set(division, newDivisionAcc());
      addRow(accs.get(division), row);
    }
    rows += res.rows.length;
    if (res.rows.length < PAGE) break;
    lastId = Number(res.rows[res.rows.length - 1].id);
  }
  return { accs, rows };
}

async function raceSignatures(raceId) {
  const res = await source.execute({ sql: RACE_SIGNATURE_SQL, args: [raceId] });
  return new Map(res.rows.map((r) => [String(r.division ?? ''), signatureOf(r)]));
}

const sameSignatures = (a, b) => a && b && a.size === b.size && [...a].every(([d, s]) => b.get(d) === s);

async function tableExists(db, name) {
  const r = await db.execute({ sql: "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", args: [name] });
  return r.rows.length > 0;
}

async function main() {
  const t0 = Date.now();
  if (RACES.length && !DRY && TARGET_IS_LIVE) {
    throw new Error('--races is for testing: use --dry-run, or --target-url to a test database');
  }
  if (flag('--create-table')) {
    await target.execute(RACE_HIST_DDL);
    console.log('race_division_hist is ready.');
    return;
  }
  if (!DRY) for (const ddl of DIVISION_STATS_DDL) await target.execute(ddl);
  const incremental = await tableExists(target, 'race_division_hist');

  const meta = Object.fromEntries(
    (await target.execute("SELECT key, value FROM stats_meta WHERE key LIKE 'division_stats_%'").catch(() => ({ rows: [] }))).rows.map((r) => [r.key, String(r.value)]),
  );
  const lastFull = meta.division_stats_full_at ? Date.parse(meta.division_stats_full_at) : 0;
  const full = !incremental || FULL || Date.now() - lastFull > FULL_EVERY_DAYS * 86_400_000;

  // 1. Races with results (race_id index only).
  const counts = await source.execute('SELECT race_id FROM hyrox_athlete_results INDEXED BY idx_turso_race_id GROUP BY race_id ORDER BY race_id');
  const raceIds = counts.rows.map((r) => String(r.race_id)).filter((id) => !RACES.length || RACES.includes(id));

  // 2. Which races to read: all (full) or the new and changed ones.
  const saved = new Map(); // race -> Map(division -> signature)
  if (incremental) {
    const res = await target.execute('SELECT race_id, division, signature FROM race_division_hist');
    for (const r of res.rows) {
      const race = String(r.race_id);
      if (!saved.has(race)) saved.set(race, new Map());
      saved.get(race).set(String(r.division), String(r.signature));
    }
  }
  const signatures = new Map();
  const toRead = [];
  for (const id of raceIds) {
    const sig = incremental ? await raceSignatures(id) : null;
    signatures.set(id, sig);
    if (full || !sameSignatures(sig, saved.get(id))) toRead.push(id);
    if (incremental && PAUSE_MS) await sleep(PAUSE_MS / 3);
  }
  const gone = incremental && !RACES.length ? [...saved.keys()].filter((id) => !raceIds.includes(id)) : [];
  console.log(`${incremental ? (full ? 'Full rebuild' : 'Incremental') : 'Full rebuild (no race_division_hist yet)'}: `
    + `${raceIds.length} races, ${toRead.length} to read, ${gone.length} removed (${seconds(t0)} s).`);

  if (!full && toRead.length === 0 && gone.length === 0 && meta.division_stats_built_at) {
    console.log(`No race changed since ${meta.division_stats_built_at}. Nothing to do.`);
    return;
  }

  // 3. Read the races that need it; save their histograms.
  const fresh = new Map(); // race -> Map(division -> acc)
  let rows = 0;
  for (const [i, id] of toRead.entries()) {
    const r = await readRace(id);
    fresh.set(id, r.accs);
    rows += r.rows;
    if (incremental && !DRY) {
      const now = new Date().toISOString();
      const sig = signatures.get(id);
      await target.batch([
        { sql: 'DELETE FROM race_division_hist WHERE race_id = ?', args: [id] },
        ...[...r.accs].map(([division, acc]) => ({
          sql: 'INSERT INTO race_division_hist (race_id, division, signature, data, computed_at) VALUES (?, ?, ?, ?, ?)',
          args: [id, division, sig?.get(division) ?? '', serializeAcc(acc), now],
        })),
      ], 'write');
    }
    if ((i + 1) % 50 === 0) console.log(`  read ${i + 1}/${toRead.length} races, ${rows.toLocaleString()} rows`);
    if (PAUSE_MS) await sleep(PAUSE_MS);
  }
  if (gone.length && !DRY) {
    for (const id of gone) await target.execute({ sql: 'DELETE FROM race_division_hist WHERE race_id = ?', args: [id] });
  }

  // 4. Add everything up per division: fresh races + saved histograms of the others.
  const keep = (division) => !ONLY.length || ONLY.includes(division.toUpperCase());
  const totals = new Map();
  const add = (division, acc) => {
    if (!keep(division)) return;
    if (!totals.has(division)) totals.set(division, newDivisionAcc());
    mergeAcc(totals.get(division), acc);
  };
  for (const accs of fresh.values()) for (const [d, acc] of accs) add(d, acc);
  if (incremental && !full) {
    const wanted = new Set(raceIds.filter((id) => !fresh.has(id)));
    let loaded = 0;
    for (let last = 0; ;) {
      const res = await target.execute({
        sql: 'SELECT rowid AS rid, race_id, division, data FROM race_division_hist WHERE rowid > ? ORDER BY rowid LIMIT 200',
        args: [last],
      });
      for (const r of res.rows) {
        if (wanted.has(String(r.race_id))) {
          add(String(r.division), deserializeAcc(String(r.data)));
          loaded++;
        }
      }
      if (res.rows.length < 200) break;
      last = Number(res.rows[res.rows.length - 1].rid);
    }
    console.log(`Added saved histograms of ${wanted.size} unchanged races (${loaded} division rows).`);
  }

  const now = new Date().toISOString();
  const out = [...totals.entries()].map(([division, acc]) => divisionRow(division, acc));
  console.log(`Read ${rows.toLocaleString()} rows from ${toRead.length} races; ${out.length} divisions in ${seconds(t0)} s.`);

  if (DRY) {
    for (const r of out.sort((a, b) => b.rows_total - a.rows_total).slice(0, 10)) {
      console.log(`  ${r.division}: rows ${r.rows_total}, valid ${r.valid_total}, p50 ${r.p50}s, p10 ${r.p10}s`);
    }
    return;
  }

  // 5. Write everything in one batch (one transaction): readers see the old or the new set, never half.
  const stmts = out.map((r) => ({
    sql: `INSERT INTO division_stats
            (division, rows_total, valid_total, pct_cumulative, p10, p25, p50, p75, p90, station_medians, station_samples, computed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(division) DO UPDATE SET
            rows_total = excluded.rows_total, valid_total = excluded.valid_total,
            pct_cumulative = excluded.pct_cumulative,
            p10 = excluded.p10, p25 = excluded.p25, p50 = excluded.p50, p75 = excluded.p75, p90 = excluded.p90,
            station_medians = excluded.station_medians, station_samples = excluded.station_samples,
            computed_at = excluded.computed_at`,
    args: [r.division, r.rows_total, r.valid_total, r.pct_cumulative, r.p10, r.p25, r.p50, r.p75, r.p90,
      r.station_medians, r.station_samples, now],
  }));
  const metaRows = [['division_stats_built_at', now], ...(full ? [['division_stats_full_at', now]] : [])].map(([k, v]) => ({
    sql: 'INSERT INTO stats_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    args: [k, v, now],
  }));
  await target.batch([...stmts, ...metaRows], 'write');
  console.log(`Wrote ${out.length} division rows in ${seconds(t0)} s total.`);
}

main().catch((err) => {
  console.error('build_division_stats failed:', err.message);
  process.exit(1);
});
