/**
 * Saved site counts: how many results results.hyrox.com lists per race and division, kept in the
 * database so past seasons can be checked without reading the site again (their results no longer
 * change). scripts/verify_race_counts.mjs saves them (--save-site-counts, --refresh-saved) and
 * compares the database with them (--from-saved).
 *
 * One row per race: `site_json` = results per division (after results mika filed under another race
 * were moved to their race), `overall_json` = results per "family|sex" from mika's Overall lists.
 */

export const SITE_COUNTS_DDL = `CREATE TABLE IF NOT EXISTS verify_site_counts (
  race_id      TEXT PRIMARY KEY,
  season       TEXT NOT NULL,
  label        TEXT,
  site_json    TEXT NOT NULL,
  overall_json TEXT NOT NULL,
  fetched_at   TEXT NOT NULL
)`;

const DAY = 86_400_000;

export async function siteCountsTableExists(db) {
  const r = await db.execute(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'verify_site_counts'`);
  return r.rows.length > 0;
}

export function savedRow({ raceId, season, label, site, overall, fetchedAt }) {
  return {
    sql: `INSERT INTO verify_site_counts (race_id, season, label, site_json, overall_json, fetched_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(race_id) DO UPDATE SET season = excluded.season, label = excluded.label,
            site_json = excluded.site_json, overall_json = excluded.overall_json, fetched_at = excluded.fetched_at`,
    args: [raceId, season, label ?? null, JSON.stringify(site ?? {}), JSON.stringify(overall ?? {}), fetchedAt],
  };
}

export function parseSaved(row) {
  return {
    raceId: String(row.race_id),
    season: String(row.season),
    label: row.label == null ? null : String(row.label),
    site: JSON.parse(String(row.site_json)),
    overall: JSON.parse(String(row.overall_json)),
    fetchedAt: String(row.fetched_at),
  };
}

/**
 * Which races to read from the site again: never saved first, then saved longest ago, only those
 * older than `maxAgeDays`; at most `limit`. `fetchedAt` maps race id -> ISO time of the saved copy.
 * Returns { take, pending } (pending = races that need reading but did not fit this run).
 */
export function planRefresh(raceIds, fetchedAt, { now = Date.now(), maxAgeDays = 90, limit = Infinity } = {}) {
  const due = raceIds
    .filter((id) => {
      const at = fetchedAt.get(id);
      return !at || now - Date.parse(at) > maxAgeDays * DAY;
    })
    .sort((a, b) => {
      const ta = fetchedAt.has(a) ? Date.parse(fetchedAt.get(a)) : -Infinity;
      const tb = fetchedAt.has(b) ? Date.parse(fetchedAt.get(b)) : -Infinity;
      return ta - tb || a.localeCompare(b);
    });
  const take = due.slice(0, Math.max(0, limit));
  return { take, pending: due.length - take.length };
}
