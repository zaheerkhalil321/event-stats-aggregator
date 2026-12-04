/**
 * Saves HYROX / mika:timing wave codes into the `race_codes` table
 * (hyrox-results-api/docs/sql/007_race_codes.sql) so the API can resolve
 * HYROX race codes (H_LR3MS4JI19E1, HD_..., HPRO_..., ..._OVERALL) directly
 * from the database without guessing or waiting for a backfill.
 *
 * Scraper rows always use source='scraper' and win over backfill rows.
 * Only writes to `race_codes`; never touches any other table.
 */

const VALID_CODE = /^[A-Z0-9_]{4,80}$/;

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
  updated_at = excluded.updated_at`;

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
    for (let i = 0; i < uniqueCodes.length; i += 100) {
      const chunk = uniqueCodes.slice(i, i + 100);
      const stmts = chunk.map((code) => ({
        sql: UPSERT_SQL,
        args: [code, normalizedRaceId, normalizedSeason, source, now, now],
      }));
      if (typeof db.batch === 'function') {
        await db.batch(stmts, 'write');
      } else {
        for (const stmt of stmts) await db.execute(stmt);
      }
    }
    return { written: uniqueCodes.length };
  } catch (err) {
    console.warn(`⚠️ race_codes upsert failed for ${normalizedRaceId}: ${err?.message || err}`);
    return { written: 0, error: err?.message || String(err) };
  }
}
