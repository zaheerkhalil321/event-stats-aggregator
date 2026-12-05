/**
 * Saves HYROX / mika:timing wave codes into the `race_codes` table
 * (hyrox-results-api/docs/sql/007_race_codes.sql) so the API can resolve
 * HYROX race codes (H_LR3MS4JI19E1, HD_..., HPRO_..., ..._OVERALL) directly
 * from the database without guessing or waiting for a backfill.
 *
 * A code is never silently moved to another race: when a row already points somewhere else, it is
 * only replaced if that row came from the name-only backfill ('season-page-match'); rows checked
 * through athletes ('athlete-match') or written by an earlier scraper run are kept and a
 * "race_codes conflict" warning is logged instead. A wrong row is worse than a missing one: the API
 * sends customers from a HYROX code straight to our race.
 * Only writes to `race_codes`; never touches any other table.
 */

const VALID_CODE = /^[A-Z0-9_]{4,80}$/;

/** Race-day part of a wave code: H_LR3MS4JI1966 and HD_LR3MS4JI1966 share "LR3MS4JI1966". */
export function dayKey(code) {
  return String(code ?? '').trim().toUpperCase().split('_').slice(1).join('_');
}

/** Sources another race may take a code over from (only the name-only backfill guess). */
const REPLACEABLE = new Set(['season-page-match']);

/**
 * Normalizes a list of wave codes (strings or `{ val }`/`{ value }` option objects)
 * into unique upper-case mika wave codes.
 */
export function normalizeRaceCodes(codes) {
  if (!Array.isArray(codes) || codes.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const item of codes) {
    const raw = typeof item === 'string' ? item : (item?.val ?? item?.value ?? '');
    const code = String(raw).trim().toUpperCase();
    if (!VALID_CODE.test(code) || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out;
}

const UPSERT_SQL = `INSERT INTO race_codes (code, race_id, season, source, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT(code) DO UPDATE SET
  race_id = excluded.race_id,
  season = excluded.season,
  source = excluded.source,
  updated_at = excluded.updated_at
WHERE race_codes.race_id = excluded.race_id OR race_codes.source = 'season-page-match'`;

/**
 * Upserts wave codes for a race into `race_codes`.
 * Never throws on DB failure (logs a warning instead) so it cannot break a sync run.
 */
export async function upsertRaceCodes(
  db,
  { raceId, season = null, codes, source = 'scraper', now = new Date().toISOString() },
) {
  if (!db || !raceId) return { written: 0 };
  const uniqueCodes = normalizeRaceCodes(codes);
  if (uniqueCodes.length === 0) return { written: 0 };

  const normalizedRaceId = String(raceId).trim();
  const normalizedSeason = season ? String(season).trim() : null;

  try {
    let written = 0;
    const conflicts = [];
    for (let i = 0; i < uniqueCodes.length; i += 100) {
      const chunk = uniqueCodes.slice(i, i + 100);
      // Look at what the table already says about these codes before writing.
      const existing = new Map();
      if (typeof db.execute === 'function') {
        const res = await db.execute({
          sql: `SELECT code, race_id, source FROM race_codes WHERE code IN (${chunk.map(() => '?').join(',')})`,
          args: chunk,
        });
        for (const row of res?.rows ?? []) existing.set(String(row.code), { raceId: String(row.race_id), source: String(row.source) });
      }
      const allowed = chunk.filter((code) => {
        const cur = existing.get(code);
        if (!cur || cur.raceId === normalizedRaceId || REPLACEABLE.has(cur.source)) return true;
        conflicts.push(code);
        console.warn(`⚠️ race_codes conflict: ${code} is ${cur.raceId} (${cur.source}), not moved to ${normalizedRaceId}`);
        return false;
      });
      if (!allowed.length) continue;
      const stmts = allowed.map((code) => ({
        sql: UPSERT_SQL,
        args: [code, normalizedRaceId, normalizedSeason, source, now, now],
      }));
      if (typeof db.batch === 'function') {
        await db.batch(stmts, 'write');
      } else {
        for (const stmt of stmts) await db.execute(stmt);
      }
      written += stmts.length;
    }
    return conflicts.length ? { written, conflicts } : { written };
  } catch (err) {
    console.warn(`⚠️ race_codes upsert failed for ${normalizedRaceId}: ${err?.message || err}`);
    return { written: 0, error: err?.message || String(err) };
  }
}
