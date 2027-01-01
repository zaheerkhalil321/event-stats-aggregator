/**
 * Stored results the results site does not have (the "extra" side of scripts/verify_race_counts.mjs).
 *
 * Kinds, per race:
 *  - test:      mika test entries ("TESTN …, TESTV …") stored during a live race.
 *  - duplicate: one mika id stored twice in one division of the race, usually a team written two ways by mika's lists
 *               ("A, B" and "A, A, B, B"; Frankfurt 2026: 19 teams). The row with the most data stays.
 *  - foreign:   the race's lists do not name the id, another race's lists do and that race already
 *               stores it (Paris 2026 held 316 Gent Pro results).
 *  - unlisted:  the site no longer lists the id anywhere and it is not marked disqualified. Reported
 *               only: deleting a result needs proof, and a failed list read looks the same.
 * Disqualified rows (disqual_reason set) are kept on purpose (scripts/lib/live_dsq.mjs) and are not
 * counted as extra.
 */
import { isTestResult } from './mika_list.mjs';

const SPLIT_FIELDS = ['run_1', 'skierg', 'wall_balls', 'station_ranks', 'cumulative_times', 'team_members', 'overall_rank', 'age_group'];

/**
 * Team names: mika's Overall lists repeat each member ("A, A, B, B" or three times each), the day
 * lists do not ("A, B"). Only for team divisions: single names are "Last, First".
 */
export function collapseRepeatedMembers(name, division) {
  const n = String(name ?? '');
  if (!/DOUBLES|RELAY/i.test(String(division ?? ''))) return n;
  const parts = n.split(',').map((p) => p.trim()).filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const p of parts) {
    const k = p.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(p);
  }
  return out.length === parts.length ? n : out.join(', ');
}

const filled = (r) => SPLIT_FIELDS.reduce((a, f) => a + (r[f] != null && r[f] !== '' ? 1 : 0), 0);
const isDsq = (r) => r.disqual_reason != null && String(r.disqual_reason).trim() !== '';

/** At most this many rows of a race are deleted in one pass; more points to a bad read. */
export function dropLimit(rowCount) {
  return Math.max(5, Math.ceil(rowCount * 0.03));
}

/**
 * rows:            stored rows of one race ({ id, mika_idp, full_name, division, disqual_reason, …splits })
 * listed:          Set of ids this race's lists name (day waves and Overall), or null when not read
 * storedElsewhere: Map id -> other race id, for ids another race both lists and stores
 * Returns { drop: [{ row, kind, keep? }], unlisted: [row], tooMany }.
 */
export function planExtraCleanup(rows, { listed = null, storedElsewhere = new Map() } = {}) {
  const drop = [];
  const dropped = new Set();
  const add = (row, kind, extra = {}) => {
    if (dropped.has(row.id)) return;
    dropped.add(row.id);
    drop.push({ row, kind, ...extra });
  };

  for (const r of rows) if (isTestResult(r.full_name)) add(r, 'test');

  const byIdp = new Map();
  for (const r of rows) {
    if (!r.mika_idp || dropped.has(r.id)) continue;
    const k = String(r.mika_idp);
    if (!byIdp.has(k)) byIdp.set(k, []);
    byIdp.get(k).push(r);
  }
  for (const group of byIdp.values()) {
    // Same id in two divisions: mika moved the result (e.g. Open to Pro) and nothing here says which
    // row is current, so neither is touched.
    if (group.length < 2 || new Set(group.map((r) => r.division)).size > 1) continue;
    const sorted = [...group].sort((a, b) =>
      filled(b) - filled(a)
      || (collapseRepeatedMembers(a.full_name, a.division) === a.full_name ? 0 : 1) - (collapseRepeatedMembers(b.full_name, b.division) === b.full_name ? 0 : 1)
      || Number(a.id) - Number(b.id));
    for (const r of sorted.slice(1)) add(r, 'duplicate', { keep: sorted[0].id });
  }

  const unlisted = [];
  if (listed) {
    for (const r of rows) {
      if (!r.mika_idp || dropped.has(r.id) || listed.has(String(r.mika_idp))) continue;
      const other = storedElsewhere.get(String(r.mika_idp));
      if (other) add(r, 'foreign', { race: other });
      else if (!isDsq(r)) unlisted.push(r);
    }
  }

  const tooMany = drop.length > dropLimit(rows.length);
  return { drop: tooMany ? [] : drop, held: tooMany ? drop.length : 0, unlisted, tooMany };
}

/** mika id of a list row's detail link ("…&idp=LR3MS4JI5F2014_HEM&…" -> "LR3MS4JI5F2014"). */
export function idpFromDetailUrl(url) {
  const m = String(url ?? '').match(/[?&]idp=([A-Za-z0-9_]+)/);
  return m ? m[1].split('_')[0] : null;
}

/**
 * Rows of the weekly sync (sync_events.mjs) before they are stored: each gets its mika id and one
 * spelling of its team name, and results already stored in the race under that id are left out.
 * That sync matched rows by name only and stored no id, so a name written another way than the
 * live sync's ("O'Connor" / "O’Connor", "Matt" / "Matthew", a Chinese and a Latin spelling) became
 * a second row without an id (Kuala Lumpur, Sydney, Nashville… on 2026-12-15: 44 rows).
 * storedIdps: Set of ids stored in the race.
 */
/**
 * One mika id, one race: results whose id is already stored under another race are left out.
 * idRace: Map mika id -> race id it is stored under (any race). Returns { keep, foreign } where
 * foreign counts the left-out results per other race. A big share of foreign ids means the sync read
 * the wrong race group (Oct 2026: Paris Spring 2025 stored as Bangkok 2025, 2,931 rows).
 */
export function dropForeignIds(athletes, raceId, idRace) {
  const keep = [];
  const foreign = {};
  for (const a of athletes ?? []) {
    const other = a.mika_idp ? idRace.get(String(a.mika_idp)) : null;
    if (other && other !== raceId) {
      foreign[other] = (foreign[other] ?? 0) + 1;
      continue;
    }
    keep.push(a);
  }
  return { keep, foreign };
}

export function prepareListResults(athletes, storedIdps = new Set()) {
  const out = [];
  for (const a of athletes ?? []) {
    const mika_idp = a.mika_idp ?? idpFromDetailUrl(a.detail_url);
    if (mika_idp && storedIdps.has(mika_idp)) continue;
    out.push({ ...a, mika_idp, full_name: collapseRepeatedMembers(a.full_name, a.division) });
  }
  return out;
}
