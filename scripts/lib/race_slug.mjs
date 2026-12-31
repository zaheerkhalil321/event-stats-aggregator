/**
 * Race ids from mika's dropdown labels ("2026 Düsseldorf" -> "dusseldorf-2026").
 *
 * Accented letters become their plain letter (ü -> u, ñ -> n), as the official calendar's ids have
 * them. The old rule dropped them ("d-sseldorf-2026"), which made a second, empty-dated copy of a
 * race the calendar had already stored. Races stored long ago under such an old id
 * (m-nchen-2023, malm-2023) keep it: see pickRaceId.
 */
export function citySlug(city) {
  return String(city ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** The slug as it was made before accents were kept as plain letters. */
export function legacyCitySlug(city) {
  return String(city ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/**
 * `<city>-<year>`, or the old accent-less id when only that one is a known race.
 * `isKnown(id)` says whether a race with that id has real dates (code table or database).
 */
export function pickRaceId(city, year, isKnown) {
  const id = `${citySlug(city)}-${year}`;
  const legacy = `${legacyCitySlug(city)}-${year}`;
  if (legacy !== id && !isKnown(id) && isKnown(legacy)) return legacy;
  return id;
}
