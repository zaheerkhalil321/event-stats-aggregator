#!/usr/bin/env node
/**
 * Read-only verification: compares `race_division_counts` against a live
 * `COUNT(*) … GROUP BY division` query for 30 random races + all live races.
 *
 * Usage:
 *   node scripts/verify_race_division_counts.mjs                # 30 random + all live races
 *   node scripts/verify_race_division_counts.mjs --sample 50
 *   node scripts/verify_race_division_counts.mjs --race london-2026
 */
import 'dotenv/config';
import { createClient } from '@libsql/client';
import { queryLiveDivisionCounts } from './lib/race_division_counts.mjs';

export function parseArgs(argv = process.argv.slice(2)) {
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
  };
  const sampleRaw = get('--sample');
  const sample = sampleRaw !== null ? Math.max(0, Number(sampleRaw)) : 30;
  return {
    raceId: get('--race'),
    sample: Number.isFinite(sample) ? sample : 30,
  };
}

export async function verifyRaceDivisionCounts(
  db,
  { raceId = null, sample = 30, log = console.log } = {},
) {
  let raceIds;
  let liveCount = 0;

  if (raceId) {
    raceIds = [String(raceId).trim()];
  } else {
    const liveRes = await db.execute(`SELECT id FROM hyrox_races WHERE status = 'live' ORDER BY id ASC`);
    const liveIds = (liveRes.rows ?? []).map((r) => String(r.id));
    liveCount = liveIds.length;

    const randRes = await db.execute({
      sql: `SELECT id FROM hyrox_races WHERE status != 'live' OR status IS NULL ORDER BY RANDOM() LIMIT ?`,
      args: [sample],
    });
    const randIds = (randRes.rows ?? []).map((r) => String(r.id));

    raceIds = [...new Set([...liveIds, ...randIds])];
  }

  const mismatches = [];

  for (const id of raceIds) {
    const [liveRows, summaryRes] = await Promise.all([
      queryLiveDivisionCounts(db, id),
      db.execute({
        sql: 'SELECT division, results, finishers FROM race_division_counts WHERE race_id = ?',
        args: [id],
      }),
    ]);

    const liveMap = new Map(liveRows.map((r) => [r.division, r]));
    const summaryMap = new Map(
      (summaryRes.rows ?? []).map((r) => [
        String(r.division ?? ''),
        { division: String(r.division ?? ''), results: Number(r.results ?? 0), finishers: Number(r.finishers ?? 0) },
      ]),
    );

    const allDivs = new Set([...liveMap.keys(), ...summaryMap.keys()]);
    for (const div of [...allDivs].sort()) {
      const live = liveMap.get(div);
      const sum = summaryMap.get(div);
      if (!live) {
        mismatches.push({ raceId: id, division: div, kind: 'extra_in_summary', live: null, summary: sum });
      } else if (!sum) {
        mismatches.push({ raceId: id, division: div, kind: 'missing_in_summary', live, summary: null });
      } else if (live.results !== sum.results || live.finishers !== sum.finishers) {
        mismatches.push({ raceId: id, division: div, kind: 'count_mismatch', live, summary: sum });
      }
    }
  }

  log(`Checked ${raceIds.length} races (${liveCount} live + ${raceIds.length - liveCount} sampled): ${mismatches.length} mismatches.`);
  for (const m of mismatches) {
    log(`  ❌ ${m.raceId} | ${m.division} | ${m.kind} | live=${JSON.stringify(m.live)} summary=${JSON.stringify(m.summary)}`);
  }

  return { checked: raceIds.length, liveCount, mismatches };
}

async function main() {
  const opts = parseArgs();
  const url = process.env.TURSO_DATABASE_URL;
  if (!url) {
    console.error('❌ Missing TURSO_DATABASE_URL in environment.');
    process.exit(1);
  }
  const db = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN });
  const result = await verifyRaceDivisionCounts(db, opts);
  if (result.mismatches.length > 0) process.exit(1);
}

if (process.argv[1] && process.argv[1].endsWith('verify_race_division_counts.mjs')) {
  main().catch((err) => {
    console.error('❌ Verification failed:', err);
    process.exit(1);
  });
}
