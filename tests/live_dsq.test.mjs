import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { candidateLimit, dsqCandidates, parseDsqDetail } from '../scripts/lib/live_dsq.mjs';

const row = (id, idp, time = '01:14:47', reason = null) => ({ id, mika_idp: idp, total_time: time, disqual_reason: reason });

describe('dsqCandidates', () => {
  it('picks stored finishers the site no longer lists', () => {
    const rows = Array.from({ length: 100 }, (_, i) => row(i, `IDP${i}`));
    const seen = new Set(rows.slice(0, 98).map((r) => r.mika_idp));
    const { candidates, tooMany } = dsqCandidates(rows, seen);
    assert.equal(tooMany, false);
    assert.deepEqual(candidates.map((r) => r.id), [98, 99]);
  });

  it('skips rows without idp, without a finish time, or already marked', () => {
    const rows = [row(1, null), row(2, 'A', null), row(3, 'B', '–'), row(4, 'C', '01:00:00', 'DSQ'), row(5, 'D')];
    assert.deepEqual(dsqCandidates(rows, new Set()).candidates.map((r) => r.id), [5]);
  });

  it('gives up when too many rows are missing (a bad list read, not disqualifications)', () => {
    const rows = Array.from({ length: 100 }, (_, i) => row(i, `IDP${i}`));
    const { candidates, tooMany } = dsqCandidates(rows, new Set(['IDP0']));
    assert.equal(tooMany, true);
    assert.deepEqual(candidates, []);
  });

  it('limit is 5% with a floor of 5', () => {
    assert.equal(candidateLimit(10), 5);
    assert.equal(candidateLimit(259), 13);
    assert.equal(candidateLimit(3116), 156);
  });
});

describe('parseDsqDetail', () => {
  it('reads the DSQ markers of a disqualified result (Anaheim 2026 relay page)', () => {
    assert.deepEqual(parseDsqDetail({ 'Disqual Reason': '', 'Rank (M/W)': 'DSQ', 'Rank (AG)': 'DSQ', 'Overall Time': 'DSQ' }), { dsq: true, reason: 'DSQ' });
  });

  it('keeps the reason text when the page gives one', () => {
    assert.deepEqual(parseDsqDetail({ 'Disqual Reason': 'Missed station', 'Overall Time': 'DSQ' }), { dsq: true, reason: 'Missed station' });
  });

  it('does not mark a normal finisher or a header-only reason', () => {
    assert.deepEqual(parseDsqDetail({ 'Rank (M/W)': '12', 'Overall Time': '01:14:47', 'Disqual Reason': '–' }), { dsq: false, reason: null });
    assert.deepEqual(parseDsqDetail({ 'Overall Time': '01:14:47', 'Disqual Reason': 'Disqual Reason' }), { dsq: false, reason: null });
    assert.deepEqual(parseDsqDetail({}), { dsq: false, reason: null });
  });
});
