import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { STATIONS, newDivisionAcc, addRow, divisionRow, serializeAcc, deserializeAcc, mergeAcc, signatureOf } from '../scripts/lib/division_stats.mjs';

// Deterministic pseudo-random rows.
let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const mmss = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
const hms = (s) => `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
function row() {
  const r = { total_time: hms(3300 + Math.floor(rnd() * 3600)), disqual_reason: rnd() < 0.03 ? 'DSQ' : null };
  for (const k of STATIONS) r[k] = rnd() < 0.1 ? null : mmss(60 + Math.floor(rnd() * 300));
  if (rnd() < 0.02) r.total_time = null;
  return r;
}

describe('incremental division stats', () => {
  it('saved histograms of several races add up to exactly the full-scan result', () => {
    const races = [Array.from({ length: 900 }, row), Array.from({ length: 1400 }, row), Array.from({ length: 35 }, row)];
    const all = newDivisionAcc();
    for (const rows of races) for (const r of rows) addRow(all, r);

    const merged = newDivisionAcc();
    for (const rows of races) {
      const acc = newDivisionAcc();
      for (const r of rows) addRow(acc, r);
      mergeAcc(merged, deserializeAcc(serializeAcc(acc))); // saved and read back, as the build does
    }
    assert.deepEqual(divisionRow('HYROX MEN', merged), divisionRow('HYROX MEN', all));
  });

  it('an empty race adds nothing', () => {
    const a = newDivisionAcc();
    addRow(a, row());
    const before = divisionRow('X', a);
    mergeAcc(a, deserializeAcc(serializeAcc(newDivisionAcc())));
    assert.deepEqual(divisionRow('X', a), before);
  });

  it('the signature changes when a count, a time or a split changes', () => {
    const base = { n: 10, dq: 1, t: 40000, u: '2026-12-01', ...Object.fromEntries(STATIONS.map((k) => [`s_${k}`, 100])) };
    const s = signatureOf(base);
    assert.notEqual(signatureOf({ ...base, n: 11 }), s);
    assert.notEqual(signatureOf({ ...base, t: 40010 }), s);
    assert.notEqual(signatureOf({ ...base, s_skierg: 130 }), s);
    assert.notEqual(signatureOf({ ...base, dq: 0 }), s);
    assert.equal(signatureOf({ ...base }), s);
  });
});
