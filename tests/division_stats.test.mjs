import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  newDivisionAcc, addRow, divisionRow, percentileFromHist, cumulative, fasterThan, timeToSeconds,
} from '../scripts/lib/division_stats.mjs';

// Reference implementation copied from hyrox-results-api/src/lib/utils.ts
function calculatePercentile(sortedValues, percentile) {
  if (sortedValues.length === 0) return 0;
  if (sortedValues.length === 1) return sortedValues[0];
  const index = (percentile / 100) * (sortedValues.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  const weight = index - lower;
  return Math.round(sortedValues[lower] * (1 - weight) + sortedValues[upper] * weight);
}

function rand(seed) {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
}

test('histogram percentile equals the API calculatePercentile on random data', () => {
  const r = rand(7);
  for (let round = 0; round < 50; round++) {
    const n = 1 + Math.floor(r() * 400);
    const values = Array.from({ length: n }, () => 3000 + Math.floor(r() * 3000));
    const hist = new Map();
    for (const v of values) hist.set(v, (hist.get(v) || 0) + 1);
    const sorted = [...values].sort((a, b) => a - b);
    for (const q of [10, 25, 50, 75, 90]) {
      assert.equal(percentileFromHist(hist, q), calculatePercentile(sorted, q), `n=${n} q=${q}`);
    }
  }
});

test('fasterThan equals a string compare on HH:MM:SS (the old SQL)', () => {
  const times = ['01:05:00', '01:05:00', '01:04:59', '00:59:59', '01:30:00', '02:00:01'];
  const acc = newDivisionAcc();
  for (const t of times) addRow(acc, { total_time: t });
  const cum = cumulative(acc.pct);
  for (const probe of ['00:50:00', '01:04:59', '01:05:00', '01:05:01', '03:00:00']) {
    const sqlLike = times.filter((t) => t < probe).length;
    assert.equal(fasterThan(cum, timeToSeconds(probe)), sqlLike, probe);
  }
});

test('odd and empty times count in rows_total but never as faster', () => {
  const acc = newDivisionAcc();
  for (const t of ['', null, 's62:08.40', '01:00:00']) addRow(acc, { total_time: t });
  const row = divisionRow('HYROX MEN', acc);
  assert.equal(row.rows_total, 4);
  assert.equal(row.valid_total, 1);
  assert.equal(fasterThan(JSON.parse(row.pct_cumulative), 99999), 1);
});

test('station medians ignore empty and zero splits', () => {
  const acc = newDivisionAcc();
  addRow(acc, { total_time: '01:00:00', skierg: '00:04:00', rowing: '' });
  addRow(acc, { total_time: '01:10:00', skierg: '00:05:00', rowing: '00:00:00' });
  addRow(acc, { total_time: '01:20:00', skierg: null, rowing: '00:04:30' });
  const row = divisionRow('X', acc);
  const med = JSON.parse(row.station_medians);
  const n = JSON.parse(row.station_samples);
  assert.equal(med.skierg, 270); // (240 + 300) / 2
  assert.equal(n.skierg, 2);
  assert.equal(med.rowing, 270);
  assert.equal(n.rowing, 1);
  assert.equal(med.wall_balls, 0);
});

test('addRow: a disqualified result counts as a row but adds no times', async () => {
  const { newDivisionAcc, addRow, divisionRow } = await import('../scripts/lib/division_stats.mjs');
  const acc = newDivisionAcc();
  addRow(acc, { total_time: '01:00:00', skierg: '00:04:00' });
  addRow(acc, { total_time: '00:30:00', skierg: '00:02:00', disqual_reason: 'Missing station' });
  addRow(acc, { total_time: '01:10:00', disqual_reason: '' });
  const r = divisionRow('HYROX MEN', acc);
  assert.equal(r.rows_total, 3);
  assert.equal(r.valid_total, 2);
  assert.ok(r.p10 >= 3600, 'the 30-minute DSQ time does not pull the fastest percentile down');
});
