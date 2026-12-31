/**
 * Checks of the race list itself (scripts/check_race_list.mjs): races that should not be shown.
 *
 * - placeholder: a finished or live race dated YYYY-12-31, the date sync_events.mjs used to give a
 *   race it could not date (london-excel-2026, d-sseldorf-2026 showed as live on 31 Dec 2026).
 * - copy: a race whose results are mostly stored under another race too, i.e. a second copy of
 *   that race (sampled by mika result id).
 */
export const PLACEHOLDER = /^\d{4}-12-31$/;

export function placeholderRaces(races, { allow = new Set() } = {}) {
  return races.filter((r) => r.status !== 'upcoming' && PLACEHOLDER.test(String(r.date ?? '').slice(0, 10)) && !allow.has(String(r.id)));
}

/**
 * `sampleSize` ids of one race, `elsewhere` = Map(otherRaceId -> how many of them it also holds).
 * A copy when one other race holds at least `share` of the sample (default 50%).
 */
export function copyOf(sampleSize, elsewhere, { share = 0.5, min = 10 } = {}) {
  if (sampleSize < min) return null;
  let best = null;
  for (const [race, n] of elsewhere) if (!best || n > best.n) best = { race, n };
  return best && best.n / sampleSize >= share ? best : null;
}
