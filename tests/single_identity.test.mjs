import { test } from 'node:test';
import assert from 'node:assert/strict';
import { singleKey, alignToStoredSingles, findDuplicateSingles } from '../scripts/lib/single_identity.mjs';

const R = 'taipei-2026';
const row = (o) => ({ race_id: R, division: 'HYROX MEN', total_time: '01:09:04', ...o });

test('singleKey ignores a club suffix, accents and casing, not teams or missing times', () => {
  assert.equal(singleKey(row({ full_name: 'Kao, Chris (HYROX_TPE)' })), singleKey(row({ full_name: 'KAO, Chris' })));
  assert.equal(singleKey(row({ full_name: 'Böttcher, Lina' })), singleKey(row({ full_name: 'Bottcher, Lina' })));
  assert.equal(singleKey(row({ full_name: 'A, B', division: 'HYROX DOUBLES MEN' })), '');
  assert.equal(singleKey(row({ full_name: 'Kao, Chris', total_time: null })), '');
  assert.notEqual(singleKey(row({ full_name: 'Kao, Chris' })), singleKey(row({ full_name: 'Kao, Chris', total_time: '01:09:05' })));
});

test('alignToStoredSingles renames an incoming result to its stored id-less row', () => {
  const incoming = [row({ full_name: 'Kao, Chris (HYROX_TPE)', mika_idp: 'LR3MS4JI1' })];
  const n = alignToStoredSingles(incoming, [row({ id: 1, full_name: 'Kao, Chris', mika_idp: null })]);
  assert.equal(n, 1);
  assert.equal(incoming[0].full_name, 'Kao, Chris');
});

test('alignToStoredSingles leaves it when the stored result already has an id or is ambiguous', () => {
  const a = [row({ full_name: 'Kao, Chris (HYROX_TPE)', mika_idp: 'X' })];
  assert.equal(alignToStoredSingles(a, [
    row({ id: 1, full_name: 'Kao, Chris', mika_idp: null }),
    row({ id: 2, full_name: 'KAO, CHRIS', mika_idp: 'X' }),
  ]), 0);
  const b = [row({ full_name: 'Kao, Chris (HYROX_TPE)' })];
  assert.equal(alignToStoredSingles(b, [row({ id: 1, full_name: 'Kao, Chris' }), row({ id: 2, full_name: 'Káo, Chris' })]), 0);
  assert.equal(b[0].full_name, 'Kao, Chris (HYROX_TPE)');
});

test('alignToStoredSingles does not rename onto a name another incoming row already uses', () => {
  const a = [row({ full_name: 'Kao, Chris (HYROX_TPE)' }), row({ full_name: 'Kao, Chris' })];
  alignToStoredSingles(a, [row({ id: 1, full_name: 'Kao, Chris' })]);
  assert.deepEqual(a.map((x) => x.full_name), ['Kao, Chris (HYROX_TPE)', 'Kao, Chris']);
});

test('findDuplicateSingles keeps the row with the id and lists the id-less copy', () => {
  const groups = findDuplicateSingles([
    row({ id: 5, full_name: 'Kao, Chris (HYROX_TPE)', mika_idp: null }),
    row({ id: 9, full_name: 'Kao, Chris', mika_idp: 'LR3MS4JI1', run_1: '00:04:00' }),
    row({ id: 7, full_name: 'Chen, Yen Ting', mika_idp: 'LR3MS4JI2' }),
  ]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].map((r) => r.id), [9, 5]);
});

test('findDuplicateSingles: two different mika ids are two real entries', () => {
  assert.equal(findDuplicateSingles([
    row({ id: 1, full_name: 'Lee, Min', mika_idp: 'A1' }),
    row({ id: 2, full_name: 'LEE, Min', mika_idp: 'B2' }),
  ]).length, 0);
});
