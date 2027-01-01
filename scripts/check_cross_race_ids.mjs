#!/usr/bin/env node
/**
 * Nightly check: one mika id, one race.
 *
 * A mika id (mika_idp) names one result of one race. The unique index uq_results_race_mika_idp stops
 * an id twice within a race, not in two races. In Oct 2026 the sync stored whole races under the wrong
 * race (Paris Spring 2025 under Bangkok 2025, Málaga 2023 under Hong Kong Spring 2023, …): 7,756 copies,
 * deleted on 2027-01-02 (backup in data/fix-backups/). This finds any mika id stored in two races.
 *
 * Report only: which of the two races is right needs the results site (verify_race_counts.mjs), so
 * nothing is deleted here. One indexed query per race (~2 s for the largest).
 *
 *   node scripts/check_cross_race_ids.mjs [--race dallas-2026] [--markdown cross.md]
 * Exit code: 0 none, 2 ids in two races, 1 error.
 */
import 'dotenv/config';
import fs from 'node:fs';
import { createClient } from '@libsql/client';

const args = process.argv.slice(2);
const arg = (k) => {
  const i = args.indexOf(`--${k}`);
  return i !== -1 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null;
};
const RACE = arg('race');
const MARKDOWN = arg('markdown');

let db; // connected in main, so tests can import SHARED_IDS_SQL

export const SHARED_IDS_SQL = `
  SELECT b.race_id AS other, COUNT(*) AS n
  FROM hyrox_athlete_results a
  JOIN hyrox_athlete_results b ON b.mika_idp = a.mika_idp AND b.race_id != a.race_id
  WHERE a.race_id = ? AND a.mika_idp IS NOT NULL AND a.mika_idp != ''
  GROUP BY b.race_id`;

async function main() {
  db = createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN });
  const races = RACE
    ? [{ id: RACE }]
    : (await db.execute(`SELECT id FROM hyrox_races WHERE status IN ('completed', 'live') ORDER BY date DESC`)).rows;
  const pairs = new Map(); // "a|b" (sorted) -> shared ids
  const started = Date.now();
  for (const race of races) {
    const raceId = String(race.id);
    for (const r of (await db.execute({ sql: SHARED_IDS_SQL, args: [raceId] })).rows) {
      const key = [raceId, String(r.other)].sort().join('|');
      pairs.set(key, Math.max(pairs.get(key) ?? 0, Number(r.n)));
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const list = [...pairs].sort((a, b) => b[1] - a[1]);
  const total = list.reduce((s, [, n]) => s + n, 0);
  for (const [k, n] of list) console.log(`⚠️ ${k.replace('|', ' + ')}: ${n} mika id(s) in both`);
  console.log(`\nChecked ${races.length} races in ${Math.round((Date.now() - started) / 1000)}s: ${list.length} race pair(s) share ${total} mika id(s).`);
  if (MARKDOWN) {
    const lines = ['## Mika ids stored in two races', ''];
    if (!list.length) lines.push(`None in ${races.length} races.`);
    for (const [k, n] of list) lines.push(`- **${k.replace('|', '** + **')}**: ${n} id(s)`);
    fs.writeFileSync(MARKDOWN, lines.join('\n') + '\n');
  }
  return list.length ? 2 : 0;
}

if (process.argv[1] && process.argv[1].endsWith('check_cross_race_ids.mjs')) {
  main().then((code) => process.exit(code)).catch((err) => { console.error(err.message); process.exit(1); });
}
