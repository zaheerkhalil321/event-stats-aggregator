/**
 * HYROX seasons run from late June to mid June ("25/26": 2025-06-28 .. 2026-06-18). mika's season
 * pages are season-N (season-8 = 25/26). A season page can list a city twice in one year ("2026 Sao
 * Paulo" in season-8 for April 2026 and in season-9 for October 2026), so a group is matched only to a
 * race of that page's season. Mapping the season-9 label onto the April race overwrote its season and
 * gave it the October race's wave codes (2027-01-02).
 */

/** "25/26" for 2025-06-20 .. 2026-06-19; null without a usable date. */
export function seasonOfDate(date) {
  const m = String(date ?? '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const y = Number(m[1]);
  const start = Number(m[2]) > 6 || (Number(m[2]) === 6 && Number(m[3]) >= 20) ? y : y - 1;
  return `${String(start % 100).padStart(2, '0')}/${String((start + 1) % 100).padStart(2, '0')}`;
}

/** "season-8" -> "25/26" (season-1 = 18/19). */
export function seasonLabelOfSlug(slug) {
  const n = Number(String(slug ?? '').match(/^season-(\d+)$/)?.[1]);
  if (!n) return null;
  const start = 2017 + n;
  return `${String(start % 100).padStart(2, '0')}/${String((start + 1) % 100).padStart(2, '0')}`;
}

/**
 * Whether a stored race can be the race of a season-page group: its date falls in that season. A
 * placeholder date (YYYY-12-31, date unknown) or no date does not rule it out.
 */
export function raceInSeason(race, seasonLabel) {
  if (!seasonLabel) return true;
  const date = String(race?.date ?? '');
  if (!date || /-12-31$/.test(date)) return true;
  const s = seasonOfDate(date);
  return !s || s === seasonLabel;
}
