// Moving a stored result that mika filed under the wrong race into the race it belongs to.
// Used by sync_live.mjs (while a race runs) and scripts/verify_race_counts.mjs (nightly repair).
import { baseIdp } from './mika_list.mjs';

/** SQL string literal (the same quoting sync_live.mjs uses). */
export function sqlLiteral(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
  return `'${String(val).replace(/'/g, "''")}'`;
}

/**
 * Detail columns a misfiled copy may hold that the right race's row lacks (splits, ranks per
 * station, team members). They are copied over before the copy is dropped, never overwritten.
 */
export const MERGE_COLUMNS = [
  'bib_number', 'nationality', 'age_group',
  'run_1', 'run_2', 'run_3', 'run_4', 'run_5', 'run_6', 'run_7', 'run_8',
  'skierg', 'sled_push', 'sled_pull', 'burpee_jumps', 'rowing', 'farmers_carry', 'sandbag_lunges', 'wall_balls', 'roxzone',
  'run_total', 'best_run_lap', 'penalty_time', 'bonus_time', 'disqual_reason',
  'station_ranks', 'team_members', 'cumulative_times',
];

/**
 * SQL condition for "this row is result idp". Stored ids sometimes keep the race suffix of an
 * Overall list ("LR3MS4JI5BDE89_NCE"), so both forms match.
 */
export function idpMatch(idp, alias = '') {
  const id = baseIdp(idp);
  const col = `${alias ? `${alias}.` : ''}mika_idp`;
  return `(${col} = ${sqlLiteral(id)} OR ${col} LIKE ${sqlLiteral(`${id}\\_%`)} ESCAPE '\\')`;
}

/**
 * Statements that put result idp, stored under race `from`, into race `to`, in this order:
 *  1. merge: when `to` already holds the result, copy the detail columns it lacks from the copy;
 *  2. move:  when `to` does not hold it, change the copy's race (may fail on a same-name row in
 *            `to`; the caller catches that and the copy then stays);
 *  3. drop:  delete the copy only when `to` now holds the result, so nothing is ever lost.
 */
export function relocationStatements(from, to, idp) {
  if (!from || !to || from === to || !baseIdp(idp)) return [];
  const F = sqlLiteral(from);
  const T = sqlLiteral(to);
  const inTo = `EXISTS (SELECT 1 FROM hyrox_athlete_results o WHERE o.race_id = ${T} AND ${idpMatch(idp, 'o')})`;
  const copy = (col) => `(SELECT c.${col} FROM hyrox_athlete_results c WHERE c.race_id = ${F} AND ${idpMatch(idp, 'c')} LIMIT 1)`;
  return [
    {
      kind: 'merge',
      sql: `UPDATE hyrox_athlete_results SET ${MERGE_COLUMNS.map((c) => `${c} = COALESCE(${c}, ${copy(c)})`).join(', ')}
        WHERE race_id = ${T} AND ${idpMatch(idp)}
          AND EXISTS (SELECT 1 FROM hyrox_athlete_results c WHERE c.race_id = ${F} AND ${idpMatch(idp, 'c')})`,
    },
    {
      kind: 'move',
      sql: `UPDATE hyrox_athlete_results SET race_id = ${T}
        WHERE race_id = ${F} AND ${idpMatch(idp)} AND NOT ${inTo}`,
    },
    {
      kind: 'drop',
      sql: `DELETE FROM hyrox_athlete_results WHERE race_id = ${F} AND ${idpMatch(idp)} AND ${inTo}`,
    },
  ];
}

/**
 * Runs relocationStatements for one result with `exec(sql)`. A failed move (name clash in the
 * right race) is reported, not thrown: the copy then stays where it is.
 * Returns 'merged' | 'moved' | 'kept' (the copy could not be moved).
 */
export async function relocateResult(exec, from, to, idp, { log = () => {} } = {}) {
  const [merge, move, drop] = relocationStatements(from, to, idp);
  if (!merge) return 'kept';
  const merged = Number((await exec(merge.sql))?.rowsAffected ?? 0) > 0;
  let moved = false;
  try {
    moved = Number((await exec(move.sql))?.rowsAffected ?? 0) > 0;
  } catch (err) {
    log(`could not move ${idp} from ${from} to ${to}: ${err.message}`);
  }
  const dropped = Number((await exec(drop.sql))?.rowsAffected ?? 0) > 0;
  if (moved) return 'moved';
  if (dropped || merged) return 'merged';
  return 'kept';
}
