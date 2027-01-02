#!/usr/bin/env node
/**
 * Nightly check: one team, one row (see scripts/lib/team_identity.mjs), and one athlete, one row
 * (scripts/lib/single_identity.mjs).
 *
 * Reads the team rows (Doubles / Relay) of every race, one race and 5,000 rows at a time, and finds
 * the same team stored more than once: same division, same members (any spelling or order) and the
 * same finish time, with at most one mika id between them. For singles it reads only the rows without
 * a mika id and the rows sharing their finish time, and finds the same name (normName) stored twice.
 * Any row kind: an id-less row that is another division's row with an id (same words, same time).
 *
 *   node scripts/check_duplicate_teams.mjs                      # report only
 *   node scripts/check_duplicate_teams.mjs --fix                # also delete the safe extras
 *   node scripts/check_duplicate_teams.mjs --race madrid-2025   # one race
 *   node scripts/check_duplicate_teams.mjs --markdown dups.md --backup dups.json
 *   node scripts/check_duplicate_teams.mjs --fix --no-limit --backup b.json   # reviewed one-off cleanup
 *
 * --fix deletes only extra rows without a mika id (the kept row has the id or the most data), at most 3% of a race's
 * rows per run (more points to a bad read), and writes every deleted row to --backup first.
 * Exit code: 0 clean (or everything fixed), 2 duplicates left, 1 error.
 */
import 'dotenv/config';
import fs from 'node:fs';
import { createClient } from '@libsql/client';
import { findDuplicateTeams, loadRaceRows } from './lib/team_identity.mjs';
import { findCrossDivisionCopies, findDuplicateSingles, loadIdlessSingles } from './lib/single_identity.mjs';
import { dropLimit } from './lib/extra_results.mjs';

const args = process.argv.slice(2);
const arg = (k) => {
  const i = args.indexOf(`--${k}`);
  return i !== -1 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null;
};
const FIX = args.includes('--fix');
const NO_LIMIT = args.includes('--no-limit'); // a reviewed one-off cleanup: no 3% cap
const RACE = arg('race');
const MARKDOWN = arg('markdown');
const BACKUP = arg('backup') || (FIX ? `duplicate-teams-${new Date().toISOString().slice(0, 10)}.json` : null);

const db = createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN });
const query = async (sql, a) => (await db.execute({ sql, args: a })).rows;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const races = RACE
    ? [{ id: RACE }]
    : (await db.execute(`SELECT id FROM hyrox_races WHERE status IN ('completed', 'live') ORDER BY date DESC`)).rows;
  const found = [];
  const deletedRows = [];
  const started = Date.now();
  for (const race of races) {
    const raceId = String(race.id);
    const cols = 'id, race_id, full_name, division, total_time, mika_idp, run_1, overall_rank';
    const rows = await loadRaceRows(query, raceId, { columns: cols });
    const singles = await loadIdlessSingles(query, raceId, { columns: cols });
    const groups = [...findDuplicateTeams(rows), ...findDuplicateSingles(singles)];
    // The same result in another division (any row kind): only the id-less copy is an extra.
    const listed = new Set(groups.flatMap((g) => g.slice(1).map((r) => Number(r.id))));
    for (const g of findCrossDivisionCopies(await loadIdlessSingles(query, raceId, { columns: cols, teams: true }))) {
      if (!listed.has(Number(g[1].id))) { groups.push(g); listed.add(Number(g[1].id)); }
    }
    if (groups.length) {
      // The 3% cap counts every result of the race (team rows alone for a mostly-singles race are few).
      const total = Number((await query('SELECT COUNT(*) AS n FROM hyrox_athlete_results WHERE race_id = ?', [raceId]))[0].n);
      const extras = groups.flatMap((g) => g.slice(1));
      // A group holds at most one mika id (findDuplicateTeams), so every extra without an id is the
      // same result stored again; the kept row is the one with the id / the most data.
      const safe = groups.flatMap((g) => g.slice(1).filter((r) => !r.mika_idp));
      let deleted = 0;
      if (FIX && safe.length && (NO_LIMIT || safe.length <= dropLimit(total))) {
        const full = [];
        for (let i = 0; i < safe.length; i += 300) {
          const ids = safe.slice(i, i + 300).map((r) => r.id);
          full.push(...(await query(`SELECT * FROM hyrox_athlete_results WHERE id IN (${ids.map(() => '?').join(',')})`, ids)));
        }
        deletedRows.push(...full);
        fs.writeFileSync(BACKUP, JSON.stringify(deletedRows));
        for (let i = 0; i < safe.length; i += 300) {
          const ids = safe.slice(i, i + 300).map((r) => r.id);
          const r = await db.execute({ sql: `DELETE FROM hyrox_athlete_results WHERE id IN (${ids.map(() => '?').join(',')}) AND (mika_idp IS NULL OR mika_idp = '')`, args: ids });
          deleted += Number(r.rowsAffected ?? 0);
        }
      }
      found.push({ raceId, rows: total, extras: extras.length, deleted, sample: groups.slice(0, 2).map((g) => g.map((r) => `${r.full_name} ${r.total_time ?? ''} ${r.mika_idp ?? '(no id)'}`)) });
      console.log(`⚠️ ${raceId}: ${extras.length} duplicate row(s)${FIX ? `, ${deleted} deleted` : ''}`);
    }
    await sleep(100);
  }

  const left = found.reduce((s, f) => s + f.extras - f.deleted, 0);
  const secs = Math.round((Date.now() - started) / 1000);
  console.log(`\nChecked ${races.length} races in ${secs}s: ${found.reduce((s, f) => s + f.extras, 0)} duplicate rows, ${found.reduce((s, f) => s + f.deleted, 0)} deleted, ${left} left.`);
  if (MARKDOWN) {
    const lines = ['## Duplicate rows (teams, singles, other division)', ''];
    if (!found.length) lines.push(`No duplicates in ${races.length} races.`);
    for (const f of found) {
      lines.push(`- **${f.raceId}**: ${f.extras} extra row(s)${FIX ? `, ${f.deleted} deleted` : ''}`);
      for (const g of f.sample) lines.push(`  - ${g.join(' / ')}`);
    }
    fs.writeFileSync(MARKDOWN, lines.join('\n') + '\n');
  }
  return left > 0 ? 2 : 0;
}

main().then((code) => process.exit(code)).catch((err) => { console.error(err.message); process.exit(1); });
