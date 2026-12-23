import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { collapseRepeatedMembers, dropLimit, planExtraCleanup, prepareListResults } from '../scripts/lib/extra_results.mjs';
import { isTestResult } from '../scripts/lib/mika_list.mjs';

const row = (id, idp, extra = {}) => ({ id, mika_idp: idp, full_name: `Name ${id}`, division: 'HYROX MEN', ...extra });
const many = (n) => Array.from({ length: n }, (_, i) => row(1000 + i, `OK${i}`, { run_1: '00:04:00' }));

describe('collapseRepeatedMembers', () => {
  it('drops repeated team members (mika Overall lists)', () => {
    assert.equal(collapseRepeatedMembers('Claire Licht, Claire Licht, Thomas Redhaber, Thomas Redhaber', 'HYROX DOUBLES MIXED'), 'Claire Licht, Thomas Redhaber');
    assert.equal(collapseRepeatedMembers('Léa STUTZ, Léa STUTZ, Léa STUTZ, Marie HEITZ, Marie HEITZ, Marie HEITZ', 'HYROX DOUBLES WOMEN'), 'Léa STUTZ, Marie HEITZ');
  });
  it('leaves single names and clean team names alone', () => {
    assert.equal(collapseRepeatedMembers('Nichols, Nichols', 'HYROX MEN'), 'Nichols, Nichols');
    assert.equal(collapseRepeatedMembers('A B, C D', 'HYROX DOUBLES MEN'), 'A B, C D');
  });
});

describe('isTestResult', () => {
  it('knows the live placeholder row', () => {
    assert.equal(isTestResult('TESTN 再见, TESTV 你好'), true);
    assert.equal(isTestResult('Testani, Marco'), false);
  });
});

describe('planExtraCleanup', () => {
  it('keeps the fuller row of one id stored twice', () => {
    const rows = [
      ...many(200),
      row(1, 'X', { full_name: 'A, B', division: 'HYROX DOUBLES MIXED', run_1: '00:04:00', station_ranks: '{}' }),
      row(2, 'X', { full_name: 'A, A, B, B', division: 'HYROX DOUBLES MIXED', run_1: '00:04:00' }),
    ];
    const { drop } = planExtraCleanup(rows);
    assert.deepEqual(drop.map((d) => [d.row.id, d.kind, d.keep]), [[2, 'duplicate', 1]]);
  });

  it('prefers the clean team name when both rows hold the same data', () => {
    const rows = [...many(200), row(5, 'X', { full_name: 'A, A, B, B', division: 'HYROX DOUBLES MEN' }), row(6, 'X', { full_name: 'A, B', division: 'HYROX DOUBLES MEN' })];
    assert.deepEqual(planExtraCleanup(rows).drop.map((d) => d.row.id), [5]);
  });

  it('leaves one id in two divisions alone (moved by mika, current row unknown)', () => {
    const rows = [...many(200), row(1, 'X', { division: 'HYROX MEN' }), row(2, 'X', { division: 'HYROX PRO MEN' })];
    assert.deepEqual(planExtraCleanup(rows).drop, []);
  });

  it('drops test rows and copies another race lists and stores', () => {
    const rows = [...many(200), row(1, 'T', { full_name: 'TESTN 再见, TESTV 你好' }), row(2, 'G'), row(3, 'GONE'), row(4, 'DQ', { disqual_reason: '019 - Incorrect Start Time' })];
    const listed = new Set(many(200).map((r) => r.mika_idp));
    const { drop, unlisted } = planExtraCleanup(rows, { listed, storedElsewhere: new Map([['G', 'gent-2026']]) });
    assert.deepEqual(drop.map((d) => [d.row.id, d.kind]), [[1, 'test'], [2, 'foreign']]);
    assert.deepEqual(unlisted.map((r) => r.id), [3]); // reported, never deleted; the DSQ row is neither
  });

  it('does not judge listing when the lists were not read', () => {
    const rows = [...many(10), row(2, 'G')];
    const { drop, unlisted } = planExtraCleanup(rows, { listed: null, storedElsewhere: new Map([['G', 'x']]) });
    assert.deepEqual([drop.length, unlisted.length], [0, 0]);
  });

  it('holds everything back when too much would go', () => {
    const rows = many(100);
    const { drop, held, tooMany } = planExtraCleanup(rows, { listed: new Set(), storedElsewhere: new Map(rows.map((r) => [r.mika_idp, 'other'])) });
    assert.equal(tooMany, true);
    assert.equal(held, 100);
    assert.deepEqual(drop, []);
    assert.equal(dropLimit(100), 5);
    assert.equal(dropLimit(18000), 540);
  });
});

describe('prepareListResults', () => {
  it('adds the mika id, cleans team names and leaves out results stored under their id', () => {
    const list = [
      { full_name: "Rachel O'Connor, Nicola-Georgia Macbeth", division: 'HYROX PRO DOUBLES WOMEN', detail_url: 'https://results.hyrox.com/season-9/?content=detail&idp=LR3MS4JI5F602F&event=HDP_X' },
      { full_name: 'A B, A B, C D, C D', division: 'HYROX DOUBLES MEN', detail_url: '?content=detail&idp=NEW1_HEM&pid=list' },
      { full_name: 'No Link', division: 'HYROX MEN', detail_url: '' },
    ];
    const out = prepareListResults(list, new Set(['LR3MS4JI5F602F']));
    assert.deepEqual(out.map((a) => [a.full_name, a.mika_idp]), [['A B, C D', 'NEW1'], ['No Link', null]]);
  });
});
