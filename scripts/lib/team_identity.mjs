/**
 * One team, one row.
 *
 * mika writes the same team several ways: "A, B" on day lists, "A, A, B, B" on Overall lists, and the
 * member order can differ. The results table is unique on (race_id, full_name, division), so a team
 * read under a new spelling used to become a second row. That put 34,374 duplicate team rows into 11
 * races (Oct–Nov 2026), deleted on 2027-01-01 (backup in data/fix-backups/).
 *
 * A result is identified by its mika id (mika_idp): writers skip or update by it, and a unique index on
 * (race_id, mika_idp) enforces it. The member match below is only the bridge for rows stored before
 * they had an id (old imports); discovery gives those rows their id. Every writer therefore:
 *   1. writes team names in one form (collapseRepeatedMembers: each member once, order kept), and
 *   2. before its upsert, renames each incoming team to the name already stored for the same team
 *      (alignToStoredTeams), so the upsert updates that row instead of adding one.
 * scripts/check_duplicate_teams.mjs finds any duplicate that still gets through, nightly.
 */
import { collapseRepeatedMembers } from './extra_results.mjs';
import { baseIdp } from './mika_list.mjs';

export { collapseRepeatedMembers };

export const isTeamDivision = (division) => /DOUBLES|RELAY/i.test(String(division ?? ''));

const normMember = (s) => String(s ?? '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/\([a-z]{2,3}\)/g, '')
  .replace(/[^a-z]/g, '');

/** The team's members as one key, independent of spelling repeats and order: "a b|c d" -> "ab|cd". */
export function memberKey(name) {
  const members = [...new Set(String(name ?? '').split(',').map(normMember).filter(Boolean))].sort();
  return members.join('|');
}

const timeKey = (t) => {
  const s = String(t ?? '').trim();
  return /^\d{1,2}:\d{2}(:\d{2})?$/.test(s) ? s.padStart(8, '0') : '';
};

/** Same team: same division and members, plus the same finish time when both have one. */
export function teamKey(row) {
  return `${row.division}|${memberKey(row.full_name)}|${timeKey(row.total_time)}`;
}

/**
 * Renames incoming team results to the stored name of the same team, in place.
 *   athletes: rows about to be upserted ({ race_id, full_name, division, total_time, mika_idp? })
 *   stored:   stored rows of the same race(s) ({ id, race_id, full_name, division, total_time, mika_idp })
 * A team matches a stored row with the same division, members and finish time, or, when one side has
 * no time yet (a live race), the only stored row of that division with those members. Returns the
 * number of renamed results.
 */
export function alignToStoredTeams(athletes, stored) {
  const byFull = new Map();
  const byMembers = new Map();
  for (const r of stored) {
    if (!isTeamDivision(r.division)) continue;
    const mk = `${r.race_id}|${r.division}|${memberKey(r.full_name)}`;
    if (!memberKey(r.full_name)) continue;
    const fk = `${r.race_id}|${teamKey(r)}`;
    byFull.set(fk, byFull.has(fk) ? null : r);
    byMembers.set(mk, byMembers.has(mk) ? null : r);
  }
  let renamed = 0;
  for (const a of athletes) {
    if (!isTeamDivision(a.division)) continue;
    a.full_name = collapseRepeatedMembers(a.full_name, a.division);
    if (!memberKey(a.full_name)) continue;
    let hit = timeKey(a.total_time) ? byFull.get(`${a.race_id}|${teamKey(a)}`) : null;
    if (!hit) {
      // Without a shared time, only when one side has no time yet (a live race): the same members
      // with two different times can be two real entries.
      const only = byMembers.get(`${a.race_id}|${a.division}|${memberKey(a.full_name)}`);
      if (only && (!timeKey(a.total_time) || !timeKey(only.total_time))) hit = only;
    }
    // The mika id decides: a stored row with another id is another entry, never this one.
    const otherId = hit && hit.mika_idp && a.mika_idp && baseIdp(hit.mika_idp) !== baseIdp(a.mika_idp);
    if (hit && !otherId && hit.full_name !== a.full_name) {
      a.full_name = hit.full_name;
      renamed++;
    }
  }
  return renamed;
}

/**
 * Duplicate team rows in one race's stored rows: groups of the same team (teamKey, or the same
 * members without a time on one side). Each group lists the row to keep first (it has a mika id /
 * the most data), then the extra rows.
 */
export function findDuplicateTeams(rows) {
  const groups = new Map();
  for (const r of rows) {
    if (!isTeamDivision(r.division) || !memberKey(r.full_name)) continue;
    const k = teamKey(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const score = (r) => (r.mika_idp ? 100 : 0) + (r.run_1 ? 10 : 0) + (r.overall_rank != null ? 1 : 0);
  const out = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    // Same members and time but two different mika ids: two real entries (e.g. a team that started
    // twice), not a duplicate.
    const idps = new Set(list.map((r) => r.mika_idp).filter(Boolean));
    if (idps.size > 1) continue;
    list.sort((a, b) => score(b) - score(a) || Number(a.id) - Number(b.id));
    out.push(list);
  }
  return out;
}

/** Stored (team) rows of one race for alignToStoredTeams / findDuplicateTeams, read in pages of 5,000. */
export async function loadRaceRows(query, raceId, { columns = 'id, race_id, full_name, division, total_time, mika_idp', teamsOnly = true } = {}) {
  const rows = [];
  let last = 0;
  const teams = teamsOnly ? ` AND (division LIKE '%DOUBLES%' OR division LIKE '%RELAY%')` : '';
  for (;;) {
    const page = await query(`SELECT ${columns} FROM hyrox_athlete_results WHERE race_id = ?${teams} AND id > ? ORDER BY id LIMIT 5000`, [raceId, last]);
    rows.push(...page);
    if (page.length < 5000) break;
    last = page[page.length - 1].id;
  }
  return rows;
}
