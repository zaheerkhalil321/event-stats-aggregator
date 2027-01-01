#!/usr/bin/env node
/**
 * Builds table division_stats: per division, everything the API's percentile and division-stats
 * endpoints used to compute live by scanning ~1.5M rows (one call took ~20 s on the small VPS).
 *
 * It reads one race at a time (index on race_id) with a short pause between races, so the database
 * never runs one huge query. Only the 93-ish result rows are written.
 *
 * It skips work when nothing changed: a fingerprint of row counts per race (cheap, index only) is
 * stored in stats_meta. Splits added to old races do not change counts, so a full rebuild is forced
 * when the last one is older than --max-age-days (default 7).
 *
 * Usage:
 *   node scripts/build_division_stats.mjs                       # rebuild if counts changed or older than 7 days
 *   node scripts/build_division_stats.mjs --force               # always rebuild
 *   node scripts/build_division_stats.mjs --divisions "HYROX PRO MEN,HYROX PRO WOMEN" --force
 *   node scripts/build_division_stats.mjs --target-url http://127.0.0.1:8081 --target-token local
 *       (read from the live DB, write the stats somewhere else, e.g. a local test DB)
 *   node scripts/build_division_stats.mjs --dry-run             # compute and print, write nothing
 *   node scripts/build_division_stats.mjs --dry-run --races london-2026,paris-2026   # only these races (testing)
 */

import crypto from 'crypto';
import { createClient } from '@libsql/client';
import dotenv from 'dotenv';
import { reconnectingClient } from './lib/db_retry.mjs';
import { STATIONS, newDivisionAcc, addRow, divisionRow, DIVISION_STATS_DDL } from './lib/division_stats.mjs';

dotenv.config();

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const FORCE = flag('--force');
const DRY = flag('--dry-run');
const MAX_AGE_DAYS = Number(opt('--max-age-days', '7'));
const PAUSE_MS = Number(opt('--pause-ms', '250'));
// Rows per query. One answer for a whole big race (London 2026: 25k+ rows) is more than the
// database sends at once (RESPONSE_TOO_LARGE, every weekly run from 15 Dec 2026), so races are read
// in pages of this many rows, in id order.
const PAGE = Number(opt('--page', '5000'));
const RACES = opt('--races', '')
  .split(',')
  .map((r) => r.trim())
  .filter(Boolean);
const ONLY = opt('--divisions', '')
  .split(',')
  .map((d) => d.trim().toUpperCase())
  .filter(Boolean);

const source = reconnectingClient(() => createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN }));
const target = reconnectingClient(() => createClient({
  url: opt('--target-url', process.env.TURSO_DATABASE_URL),
  authToken: opt('--target-token', process.env.TURSO_AUTH_TOKEN),
}));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STATS_VERSION = 'v2-no-dsq';

async function main() {
  const t0 = Date.now();
  if (RACES.length && !DRY) throw new Error('--races is for testing: use it with --dry-run (stats from some races only must not be saved)');
  if (!DRY) for (const ddl of DIVISION_STATS_DDL) await target.execute(ddl);

  // 1. Fingerprint: row count per race, read from the race_id index only.
  const counts = await source.execute(
    'SELECT race_id, COUNT(*) AS n FROM hyrox_athlete_results INDEXED BY idx_turso_race_id GROUP BY race_id ORDER BY race_id',
  );
  const raceIds = counts.rows.map((r) => String(r.race_id)).filter((id) => !RACES.length || RACES.includes(id));
  const fingerprint = crypto
    .createHash('sha1')
    // STATS_VERSION changes the fingerprint when the rules change (v2: DSQ times left out).
    .update(`${STATS_VERSION}|` + counts.rows.map((r) => `${r.race_id}:${r.n}`).join('|') + `|${ONLY.join(',')}`)
    .digest('hex');

  if (!FORCE && !DRY) {
    const meta = await target.execute({
      sql: "SELECT key, value FROM stats_meta WHERE key IN ('division_stats_fingerprint', 'division_stats_built_at')",
      args: [],
    });
    const m = Object.fromEntries(meta.rows.map((r) => [r.key, r.value]));
    const ageDays = m.division_stats_built_at ? (Date.now() - Date.parse(m.division_stats_built_at)) / 86400_000 : Infinity;
    if (m.division_stats_fingerprint === fingerprint && ageDays < MAX_AGE_DAYS) {
      console.log(`No change since ${m.division_stats_built_at} (${ageDays.toFixed(1)} days). Nothing to do.`);
      return;
    }
  }

  // 2. Read race by race and accumulate per division.
  const cols = ['id', 'division', 'total_time', 'disqual_reason', ...STATIONS].join(', ');
  const divFilter = ONLY.length ? ` AND division IN (${ONLY.map(() => '?').join(', ')})` : '';
  const accs = new Map();
  let rows = 0;
  for (let i = 0; i < raceIds.length; i++) {
    for (let lastId = 0; ;) {
      const res = await source.execute({
        sql: `SELECT ${cols} FROM hyrox_athlete_results WHERE race_id = ? AND id > ?${divFilter} ORDER BY id LIMIT ${PAGE}`,
        args: [raceIds[i], lastId, ...ONLY],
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
    if ((i + 1) % 50 === 0) console.log(`  ${i + 1}/${raceIds.length} races, ${rows.toLocaleString()} rows`);
    if (PAUSE_MS) await sleep(PAUSE_MS);
  }

  const now = new Date().toISOString();
  const out = [...accs.entries()].map(([division, acc]) => divisionRow(division, acc));
  console.log(`Read ${rows.toLocaleString()} rows from ${raceIds.length} races into ${out.length} divisions in ${((Date.now() - t0) / 1000).toFixed(1)} s.`);

  if (DRY) {
    for (const r of out.sort((a, b) => b.rows_total - a.rows_total).slice(0, 10)) {
      console.log(`  ${r.division}: rows ${r.rows_total}, valid ${r.valid_total}, p50 ${r.p50}s, p10 ${r.p10}s`);
    }
    return;
  }

  // 3. Write everything in one batch (one transaction): readers see the old or the new set, never half.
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
  const meta = [
    ['division_stats_fingerprint', fingerprint],
    ['division_stats_built_at', now],
  ].map(([k, v]) => ({
    sql: 'INSERT INTO stats_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    args: [k, v, now],
  }));
  await target.batch([...stmts, ...meta], 'write');
  const bytes = out.reduce((n, r) => n + r.pct_cumulative.length + r.station_medians.length, 0);
  console.log(`Wrote ${out.length} division rows (~${Math.round(bytes / 1024)} KB) in ${((Date.now() - t0) / 1000).toFixed(1)} s total.`);
}

main().catch((err) => {
  console.error('build_division_stats failed:', err.message);
  process.exit(1);
});
