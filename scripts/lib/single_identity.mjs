/**
 * One athlete, one row (singles; teams are in team_identity.mjs).
 *
 * The results table is unique on (race_id, full_name, division), so when mika changes how it writes a
 * name between two reads ("Kao, Chris" -> "Kao, Chris (HYROX_TPE)", casing, accents), the upsert adds
 * a second row instead of updating the first. The new row gets the mika id; the old one keeps none
 * and discovery can never give it one (the id is taken). 1,897 such rows in 89 races (mostly Taipei,
 * Bangkok, Chiba, Osaka; Sep–Nov 2026 re-syncs), deleted on 2027-01-02 (backup in data/fix-backups/).
 *
 * The bridge is the same as for teams: same division, same name after normName (mika_list.mjs: no
 * accents, casing, punctuation or "(club)" suffix) and the same finish time. Writers rename incoming
 * singles to the stored id-less row's name (alignToStoredSingles) so the upsert updates that row, and
 * scripts/check_duplicate_teams.mjs deletes any id-less copy that still gets through, nightly.
 */
import { normName, baseIdp } from './mika_list.mjs';
import { isTeamDivision } from './team_identity.mjs';

const timeKey = (t) => {
  const s = String(t ?? '').trim();
  return /^\d{1,2}:\d{2}(:\d{2})?$/.test(s) ? s.padStart(8, '0') : '';
};

/** Same single result: same race, division, normalised name and finish time. '' when not comparable. */
export function singleKey(row) {
  const name = normName(row.full_name);
  const time = timeKey(row.total_time);
  if (!name || !time || isTeamDivision(row.division)) return '';
  return `${row.race_id ?? ''}|${row.division}|${name}|${time}`;
}

/**
 * Renames incoming single results, in place, to the name of the stored row without a mika id that
 * is the same result (singleKey), so the upsert updates that row and gives it the id. Only when
 * exactly one stored row is that result and it has no id. Returns the number renamed.
 *   athletes: rows about to be upserted ({ race_id, full_name, division, total_time, mika_idp? })
 *   stored:   loadIdlessSingles(..., { withTwins: true }): id-less rows and their same-time rows
 */
export function alignToStoredSingles(athletes, stored) {
  const byKey = new Map();
  for (const r of stored) {
    const k = singleKey(r);
    if (!k) continue;
    // A stored row of this result already has an id: the id-less copy is a duplicate for the nightly
    // check to delete, and giving it the id here would break the (race_id, mika_idp) unique index.
    byKey.set(k, byKey.has(k) || r.mika_idp ? null : r);
  }
  if (!byKey.size) return 0;
  // Incoming names already used, exactly, by another incoming row: renaming onto them would merge two.
  const incomingNames = new Set(athletes.map((a) => `${a.race_id}|${a.division}|${a.full_name}`));
  let renamed = 0;
  for (const a of athletes) {
    const hit = byKey.get(singleKey(a));
    if (!hit || hit.full_name === a.full_name) continue;
    if (incomingNames.has(`${a.race_id}|${a.division}|${hit.full_name}`)) continue;
    a.full_name = hit.full_name;
    byKey.delete(singleKey(a));
    renamed++;
  }
  return renamed;
}

/**
 * Duplicate single rows: groups with the same singleKey, holding at most one mika id. Each group lists
 * the row to keep first (it has the id / the most data), then the extra rows.
 */
export function findDuplicateSingles(rows) {
  const groups = new Map();
  for (const r of rows) {
    const k = singleKey(r);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const score = (r) => (r.mika_idp ? 100 : 0) + (r.run_1 ? 10 : 0) + (r.overall_rank != null ? 1 : 0);
  const out = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    // Two different mika ids: two real entries with the same name and time, not a duplicate.
    const idps = new Set(list.filter((r) => r.mika_idp).map((r) => baseIdp(String(r.mika_idp))));
    if (idps.size > 1) continue;
    list.sort((a, b) => score(b) - score(a) || Number(a.id) - Number(b.id));
    out.push(list);
  }
  return out;
}

/**
 * Stored single rows of one race that could be duplicates: every row without a mika id, plus the rows
 * with an id that share a finish time with one of them. Cheap: most races have no id-less singles.
 * teams: true reads team rows too (findCrossDivisionCopies).
 */
export async function loadIdlessSingles(query, raceId, { columns = 'id, race_id, full_name, division, total_time, mika_idp', withTwins = true, teams = false } = {}) {
  const notTeam = teams ? '' : ` AND division NOT LIKE '%DOUBLES%' AND division NOT LIKE '%RELAY%'`;
  const idless = await query(`SELECT ${columns} FROM hyrox_athlete_results WHERE race_id = ? AND (mika_idp IS NULL OR mika_idp = '')${notTeam}`, [raceId]);
  if (!withTwins || !idless.length) return idless;
  const times = [...new Set(idless.map((r) => r.total_time).filter(Boolean))];
  const twins = [];
  for (let i = 0; i < times.length; i += 300) {
    const chunk = times.slice(i, i + 300);
    twins.push(...(await query(
      `SELECT ${columns} FROM hyrox_athlete_results WHERE race_id = ? AND mika_idp IS NOT NULL AND mika_idp != ''${notTeam} AND total_time IN (${chunk.map(() => '?').join(',')})`,
      [raceId, ...chunk],
    )));
  }
  return [...idless, ...twins];
}

/** The words of a name as one key, independent of order, commas, accents, repeats and "(club)". */
export function wordBag(name) {
  const words = String(name ?? '')
    .normalize('NFKD').replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\([^()]*\)/g, ' ')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  return [...new Set(words)].sort().join(' ');
}

/**
 * The same result stored in two divisions: a row without a mika id whose words (wordBag) and finish
 * time match exactly one row with an id in another division of the race (Berlin 2025: Doubles copies
 * of Pro Doubles teams; 2024 relays: "Team Relay Men" copies of mika's "HYROX TEAM RELAY"). 1,570
 * such rows were deleted on 2027-01-02. The row with the id is mika's and is kept.
 *   rows: loadIdlessSingles(..., { teams: true }) — id-less rows plus id rows sharing their time.
 * Returns groups [kept row, copy].
 */
export function findCrossDivisionCopies(rows) {
  const withId = new Map();
  for (const r of rows) {
    if (!r.mika_idp) continue;
    const t = timeKey(r.total_time);
    const bag = wordBag(r.full_name);
    if (!t || bag.split(' ').length < 2) continue;
    const k = `${t}|${bag}`;
    withId.set(k, withId.has(k) ? null : r);
  }
  const out = [];
  for (const r of rows) {
    if (r.mika_idp) continue;
    const hit = withId.get(`${timeKey(r.total_time)}|${wordBag(r.full_name)}`);
    if (hit && hit.division !== r.division) out.push([hit, r]);
  }
  return out;
}
