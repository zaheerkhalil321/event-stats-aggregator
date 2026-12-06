/**
 * Maintains the precomputed `race_division_counts` summary table
 * (hyrox-results-api/docs/sql/009_race_division_counts.sql) so the API's
 * /v1/events?include_divisions=true and /v1/events/:id read ~500 summary rows
 * instead of scanning ~500k result rows.
 *
 * Only writes to `race_division_counts`; never touches any other table.
 * Never throws on DB failure (logs a warning instead) so it cannot break a sync run.
 */

/** Under this a full HYROX course cannot be finished (adaptive categories excepted). */
export const MIN_FINISH = '00:40:00';

/**
 * True when a `hyrox_athlete_results` row has a real finish time and was not disqualified.
 * Matches `validTime()` in hyrox-results-api/src/lib/ranks.ts.
 */
export const VALID_FINISHER_SQL = `(total_time GLOB '[0-9][0-9]:[0-5][0-9]:[0-5][0-9]*'
  AND (division LIKE '%ADAPTIVE%' OR total_time >= '${MIN_FINISH}')
  AND (disqual_reason IS NULL OR disqual_reason = ''))`;

export const DELETE_RACE_COUNTS_SQL = 'DELETE FROM race_division_counts WHERE race_id = ?';

export const INSERT_RACE_COUNTS_SQL = `INSERT INTO race_division_counts (race_id, division, results, finishers, updated_at)
SELECT race_id, division, COUNT(*), SUM(CASE WHEN ${VALID_FINISHER_SQL} THEN 1 ELSE 0 END), ?
FROM hyrox_athlete_results
WHERE race_id = ?
GROUP BY division`;

export const LIVE_RACE_COUNTS_SQL = `SELECT division, COUNT(*) AS results, SUM(CASE WHEN ${VALID_FINISHER_SQL} THEN 1 ELSE 0 END) AS finishers
FROM hyrox_athlete_results
WHERE race_id = ?
GROUP BY division
ORDER BY results DESC, division ASC`;

/**
 * Builds the atomic DELETE + INSERT statement pair for one race.
 */
export function refreshStatements(raceId, now = new Date().toISOString()) {
  const id = String(raceId).trim();
  return [
    { sql: DELETE_RACE_COUNTS_SQL, args: [id] },
    { sql: INSERT_RACE_COUNTS_SQL, args: [now, id] },
  ];
}

/**
 * Read-only helper: computes live per-division counts for one race directly from
 * `hyrox_athlete_results`. Used by dry-run and verification scripts.
 */
export async function queryLiveDivisionCounts(db, raceId) {
  const res = await db.execute({
    sql: LIVE_RACE_COUNTS_SQL,
    args: [String(raceId).trim()],
  });
  return (res?.rows ?? []).map((r) => ({
    division: String(r.division ?? ''),
    results: Number(r.results ?? 0),
    finishers: Number(r.finishers ?? 0),
  }));
}

/**
 * Refreshes `race_division_counts` for a single race in one write batch/transaction.
 * Never throws on DB failure (logs a warning instead).
 * Skipped when `dryRun` is true or `db`/`raceId` is missing.
 */
export async function refreshRaceDivisionCounts(
  db,
  raceId,
  { dryRun = false, now = new Date().toISOString() } = {},
) {
  if (dryRun || !db || !raceId) return { ok: true, skipped: true };
  const id = String(raceId).trim();
  if (!id) return { ok: true, skipped: true };

  const stmts = refreshStatements(id, now);
  try {
    if (typeof db.batch === 'function') {
      await db.batch(stmts, 'write');
    } else {
      for (const stmt of stmts) await db.execute(stmt);
    }
    return { ok: true, skipped: false };
  } catch (err) {
    console.warn(`⚠️ race_division_counts refresh failed for ${id}: ${err?.message || err}`);
    return { ok: false, skipped: false, error: err?.message || String(err) };
  }
}
