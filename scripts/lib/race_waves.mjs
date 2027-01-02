/**
 * Which mika waves (`&event=` values) to try for an athlete's detail page.
 *
 * A detail page only shows the athlete with the right wave; with a wrong one mika returns the
 * page layout with every field empty. Guessing the wave from the season page by city name picked
 * the wrong group for cities with several events in a season (Birmingham 2026 got the waves of
 * another Birmingham event), and every athlete of the race was then stored as a DNS.
 *
 * race_codes (filled nightly by sync_race_codes.mjs) lists each race's own waves, so the candidates
 * come from there first. Wave codes start with a division prefix: H_ singles, HPRO_ pro, HD_ doubles,
 * HDP_ pro doubles, HMR_ relay, HA_ adaptive.
 */

const MAX_FALLBACK_WAVES = 12;

// The wave code prefix for a stored division, or null when the division has no standard prefix.
export function divisionPrefix(division) {
  const d = String(division || '').toUpperCase();
  if (/ELITE|GORUCK|YOUNGSTARS|CHALLENGER|CORPORATE|TRAINING CLUB|PUBLIC FUNCTION/.test(d)) return null;
  if (d.includes('ADAPTIVE')) return 'HA_';
  if (d.includes('RELAY')) return 'HMR_';
  const pro = d.includes('PRO');
  const doubles = d.includes('DOUBLES');
  if (pro && doubles) return 'HDP_';
  if (pro) return 'HPRO_';
  if (doubles) return 'HD_';
  return 'H_';
}

const isOverall = (code) => /_OVERALL$/i.test(code);

/**
 * Candidate waves for one division from a race's codes: codes with the division's prefix (day
 * waves before the _OVERALL list). Divisions without a standard prefix, or races whose codes have
 * none for it, try every code of the race (at most MAX_FALLBACK_WAVES).
 */
export function wavesFromRaceCodes(codes, division) {
  const all = [...new Set((codes || []).map((c) => String(c).toUpperCase()).filter(Boolean))];
  const byOverallLast = (list) => [...list.filter((c) => !isOverall(c)), ...list.filter(isOverall)];
  const prefix = divisionPrefix(division);
  if (prefix) {
    const own = all.filter((c) => c.startsWith(prefix));
    if (own.length > 0) return byOverallLast(own);
  }
  return byOverallLast(all).slice(0, MAX_FALLBACK_WAVES);
}

/**
 * True when a parsed detail page shows an athlete. A page requested with the wrong wave (or an id
 * mika does not know) has no bib, no event and no meeting, and must not be taken for a DNS.
 */
export function detailShowsAthlete(parsed) {
  return Boolean(parsed && (parsed.bib_number || parsed.start_wave || parsed.meeting));
}
