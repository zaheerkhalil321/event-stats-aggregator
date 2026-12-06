#!/usr/bin/env node
/**
 * Rebuilds the `race_division_counts` summary table for every race (or one race with --race).
 *
 * Usage:
 *   node scripts/rebuild_race_division_counts.mjs                  # refresh every race
 *   node scripts/rebuild_race_division_counts.mjs --race london-2026
 *   node scripts/rebuild_race_division_counts.mjs --dry-run        # print counts only, no writes
 *   node scripts/rebuild_race_division_counts.mjs --delay 150      # ms pause between races (default 100)
 */
import 'dotenv/config';
import { createClient } from '@libsql/client';
import { reconnectingClient } from './lib/db_retry.mjs';
import { queryLiveDivisionCounts, refreshRaceDivisionCounts } from './lib/race_division_counts.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseArgs(argv = process.argv.slice(2)) {
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
  };
  const delayRaw = get('--delay');
  const delayMs = delayRaw !== null ? Math.max(0, Number(delayRaw)) : 100;
  return {
    raceId: get('--race'),
    dryRun: argv.includes('--dry-run'),
    delayMs: Number.isFinite(delayMs) ? delayMs : 100,
  };
}

export async function rebuildRaceDivisionCounts(
  db,
  { raceId = null, dryRun = false, delayMs = 100, log = console.log } = {},
) {
  let raceIds;
  if (raceId) {
    raceIds = [String(raceId).trim()];
  } else {
    const res = await db.execute('SELECT id FROM hyrox_races ORDER BY date DESC, id ASC');
    raceIds = (res.rows ?? []).map((r) => String(r.id));
  }

  let refreshed = 0;
  let failed = 0;
  let totalDivisions = 0;
  let totalResults = 0;
  let totalFinishers = 0;

  for (let i = 0; i < raceIds.length; i++) {
    const id = raceIds[i];
    if (dryRun) {
      const divs = await queryLiveDivisionCounts(db, id);
      const resCount = divs.reduce((s, d) => s + d.results, 0);
      const finCount = divs.reduce((s, d) => s + d.finishers, 0);
      totalDivisions += divs.length;
      totalResults += resCount;
      totalFinishers += finCount;
      refreshed++;
      log(`[${i + 1}/${raceIds.length}] [dry-run] ${id}: ${divs.length} divisions, ${resCount} results, ${finCount} finishers`);
    } else {
      const r = await refreshRaceDivisionCounts(db, id);
      if (r.ok) {
        refreshed++;
        if ((i + 1) % 25 === 0 || i + 1 === raceIds.length || raceIds.length <= 10) {
          log(`[${i + 1}/${raceIds.length}] refreshed ${id}`);
        }
      } else {
        failed++;
      }
    }
    if (delayMs > 0 && i + 1 < raceIds.length) await sleep(delayMs);
  }

  return { total: raceIds.length, refreshed, failed, totalDivisions, totalResults, totalFinishers };
}

async function main() {
  const opts = parseArgs();
  const url = process.env.TURSO_DATABASE_URL;
  if (!url) {
    console.error('❌ Missing TURSO_DATABASE_URL in environment.');
    process.exit(1);
  }

  const db = reconnectingClient(() => createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN }));
  const started = Date.now();
  console.log(`🔄 Rebuilding race_division_counts (target: ${opts.raceId || 'ALL'}, dryRun: ${opts.dryRun}, delay: ${opts.delayMs} ms)...`);

  const summary = await rebuildRaceDivisionCounts(db, opts);
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`✅ Done in ${secs}s — ${summary.refreshed}/${summary.total} races processed${summary.failed ? `, ${summary.failed} failed` : ''}.`);
  if (summary.failed > 0) process.exit(1);
}

if (process.argv[1] && process.argv[1].endsWith('rebuild_race_division_counts.mjs')) {
  main().catch((err) => {
    console.error('❌ Rebuild failed:', err);
    process.exit(1);
  });
}
