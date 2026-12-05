/**
 * Results disqualified after they were stored.
 *
 * During a live race a finisher can be stored and later disqualified: mika then drops the result
 * from every list and its detail page shows "DSQ" for the rank and the overall time. Without this
 * check the row stays a finisher in our data (Anaheim 2026: 65 extra results, about 1%).
 *
 * Flow (sync_live.mjs): for a division whose waves were all read in full this pass, rows that have
 * a finish time but are no longer listed become candidates; each candidate's detail page is opened
 * and only a page that really says DSQ (or gives a disqualification reason) marks the row. Rows are
 * never deleted and the finish time is kept; disqual_reason is set.
 */

const VALID_TIME = /^\d{2}:[0-5]\d:[0-5]\d/;

/** At most this many candidates per division and pass; more means the list read was off, not DSQs. */
export function candidateLimit(rowCount) {
  return Math.max(5, Math.ceil(rowCount * 0.05));
}

/**
 * Stored finishers of one race/division that the site no longer lists.
 * dbRows: [{ id, mika_idp, total_time, disqual_reason }], seenIdps: Set of idps listed this pass.
 * Returns { candidates, tooMany }.
 */
export function dsqCandidates(dbRows, seenIdps) {
  const candidates = (dbRows ?? []).filter((r) =>
    r.mika_idp
    && !seenIdps.has(String(r.mika_idp))
    && VALID_TIME.test(String(r.total_time ?? ''))
    && !r.disqual_reason);
  const tooMany = candidates.length > candidateLimit((dbRows ?? []).length);
  return { candidates: tooMany ? [] : candidates, tooMany };
}

const DSQ_VALUE = /^(DSQ|DQ|DISQ\.?|DISQUALIFIED)$/i;

/**
 * Reads a detail page's label -> value table. A result counts as disqualified when its overall
 * time or rank says DSQ, or a disqualification reason is given.
 */
export function parseDsqDetail(table) {
  const entries = Object.entries(table ?? {}).map(([k, v]) => [String(k).trim().toLowerCase(), String(v ?? '').replace(/\s+/g, ' ').trim()]);
  const get = (...keys) => entries.find(([k, v]) => v && keys.some((key) => k.includes(key)))?.[1] ?? null;
  const overall = get('overall time');
  const rank = get('rank (m/w)', 'rank (ag)', 'overall rank');
  const reasonRaw = get('disqual reason', 'dq reason');
  const reason = reasonRaw && !/^[-–—]+$/.test(reasonRaw) && !/^(disqual(ification)?\s*reason|dq\s*reason)$/i.test(reasonRaw)
    ? reasonRaw
    : null;
  const dsq = Boolean(reason) || DSQ_VALUE.test(overall ?? '') || DSQ_VALUE.test(rank ?? '');
  return { dsq, reason: dsq ? (reason ?? 'DSQ') : null };
}
