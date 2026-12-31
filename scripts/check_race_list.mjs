#!/usr/bin/env node
/**
 * Read-only check of hyrox_races: lists races that are not real races (scripts/lib/race_list_check.mjs).
 * Runs nightly after the race-count check. Exit code 2 when something is found.
 *
 *   node scripts/check_race_list.mjs [--days 8] [--markdown races.md]
 *
 * Copies are looked for among races created in the last --days days (new races are where they
 * come from: the Monday pipeline), plus every race with a placeholder date.
 */
import 'dotenv/config';
import fs from 'node:fs';
import { createClient } from '@libsql/client';
import { copyOf, placeholderRaces } from './lib/race_list_check.mjs';

const args = process.argv.slice(2);
const arg = (n, d = null) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const DAYS = Number(arg('days', '8'));
// Real races whose true date is not known yet (kept, not reported).
const ALLOW = new Set(['new-york-2021']);

const db = createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN });

const races = (await db.execute('SELECT id, name, date, end_date, status, created_at FROM hyrox_races')).rows.map((r) => ({ ...r, id: String(r.id) }));
const since = new Date(Date.now() - DAYS * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
const placeholders = placeholderRaces(races, { allow: ALLOW });
const toCheck = new Map();
for (const r of races.filter((x) => x.status !== 'upcoming' && String(x.created_at ?? '') >= since)) toCheck.set(r.id, r);
for (const r of placeholders) toCheck.set(r.id, r);

const copies = [];
for (const r of toCheck.values()) {
  const ids = (await db.execute({ sql: 'SELECT mika_idp FROM hyrox_athlete_results WHERE race_id = ? AND mika_idp IS NOT NULL LIMIT 50', args: [r.id] })).rows.map((x) => String(x.mika_idp));
  if (!ids.length) continue;
  const o = await db.execute({
    sql: `SELECT race_id, COUNT(*) AS n FROM hyrox_athlete_results WHERE mika_idp IN (${ids.map(() => '?').join(',')}) AND race_id != ? GROUP BY race_id`,
    args: [...ids, r.id],
  });
  const hit = copyOf(ids.length, new Map(o.rows.map((x) => [String(x.race_id), Number(x.n)])));
  if (hit) copies.push({ race: r, of: hit.race, share: Math.round((hit.n / ids.length) * 100) });
}

const lines = [];
if (placeholders.length || copies.length) {
  lines.push('**Races that are not real races** (shown on the site and in the API):');
  for (const c of copies) lines.push(`- **${c.race.id}** (${c.race.name}, ${c.race.date}, created ${c.race.created_at}): ${c.share}% of sampled results are also stored under **${c.of}**, so it looks like a second copy of that race.`);
  for (const p of placeholders.filter((p) => !copies.some((c) => c.race.id === p.id))) lines.push(`- **${p.id}** (${p.name}): dated ${p.date}, a placeholder date, status ${p.status}.`);
  lines.push('', 'Fix: back up and delete a copy (or give the race its real date), then map its results.hyrox.com label in sync_events.mjs (OWN_IDS or DUPLICATE_RACE_IDS).');
} else {
  lines.push(`Race list: no copies among ${toCheck.size} new or undated race(s), no placeholder dates.`);
}
console.log(lines.join('\n'));
if (arg('markdown')) fs.writeFileSync(arg('markdown'), lines.join('\n') + '\n');
process.exitCode = placeholders.length || copies.length ? 2 : 0;
