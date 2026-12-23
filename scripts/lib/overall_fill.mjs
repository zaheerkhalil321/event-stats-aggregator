/**
 * Results only mika's Overall list has. Some day lists come back empty or short while the Overall
 * list of the same family is complete (Helsinki 2026: the Saturday Doubles and Women lists were
 * empty, 8 Doubles Men teams were never stored). The live sync reads day lists only, so a re-sync
 * cannot find them; scripts/verify_race_counts.mjs adds them from the Overall list instead. Splits
 * follow from the backfill (it picks up rows with a mika id and no splits).
 */
import { baseIdp, isTestResult } from './mika_list.mjs';
import { collapseRepeatedMembers } from './extra_results.mjs';

const SEX_WORD = { M: 'MEN', W: 'WOMEN', X: 'MIXED' };

/** At most this many results of one family and sex are added in one pass; more points to a wrong race mapping. */
export function fillLimit(listed) {
  return Math.max(20, Math.ceil(listed * 0.1));
}

/**
 * items:         one Overall list (parseListPage items) of `family` ("HYROX DOUBLES") and `sex`
 * raceId:        the race whose Overall list this is
 * storedAnywhere: Set of base ids stored in any race
 * owners:        Map base id -> race id from all Overall lists read (an id two races claim is absent)
 * Returns { rows, held }: rows ready to insert, or held = how many were held back.
 */
export function planOverallFill(items, { family, sex, raceId, storedAnywhere, owners = new Map() }) {
  const division = `${family} ${SEX_WORD[sex]}`;
  const seen = new Set();
  const rows = [];
  for (const it of items ?? []) {
    const id = baseIdp(it.idp);
    if (!id || seen.has(id) || storedAnywhere.has(id) || isTestResult(it.name)) continue;
    seen.add(id);
    const owner = owners.get(id);
    if (owner && owner !== raceId) continue;
    if (!it.time || !/^\d{1,2}:\d\d:\d\d/.test(it.time)) continue; // finishers only
    rows.push({
      race_id: raceId,
      full_name: collapseRepeatedMembers(String(it.name ?? '').trim(), division),
      division,
      gender: sex,
      nationality: it.nation ?? 'XX',
      age_group: it.ageGroup ?? null,
      total_time: it.time,
      mika_idp: id,
    });
  }
  if (rows.length > fillLimit((items ?? []).length)) return { rows: [], held: rows.length };
  return { rows, held: 0 };
}
