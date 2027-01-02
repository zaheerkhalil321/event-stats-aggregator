import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { divisionPrefix, wavesFromRaceCodes, detailShowsAthlete } from '../scripts/lib/race_waves.mjs';
import { findWaveCandidates, parseDeepDetail } from '../scripts/backfill_splits.mjs';

// birmingham-2026 as race_codes holds it
const BIRMINGHAM = [
  'H_LR3MS4JI1940', 'HA_LR3MS4JI1940', 'HD_LR3MS4JI1940', 'H_LR3MS4JI1941', 'HD_LR3MS4JI1941',
  'HPRO_LR3MS4JI1943', 'HMR_LR3MS4JI1943', 'HDP_LR3MS4JI1944', 'HD_BHX26_OVERALL', 'H_BHX26_OVERALL',
];

describe('division prefix', () => {
  it('maps the standard divisions', () => {
    assert.equal(divisionPrefix('HYROX MEN'), 'H_');
    assert.equal(divisionPrefix('HYROX PRO WOMEN'), 'HPRO_');
    assert.equal(divisionPrefix('HYROX DOUBLES MIXED'), 'HD_');
    assert.equal(divisionPrefix('HYROX PRO DOUBLES MEN'), 'HDP_');
    assert.equal(divisionPrefix('HYROX TEAM RELAY MIXED'), 'HMR_');
    assert.equal(divisionPrefix('HYROX ADAPTIVE WOMEN'), 'HA_');
  });
  it('has no prefix for special divisions', () => {
    assert.equal(divisionPrefix('HYROX ELITE 15 WOMEN'), null);
    assert.equal(divisionPrefix('HYROX CORPORATE RELAY MEN'), null);
  });
});

describe('waves from race_codes', () => {
  it('keeps only the division’s waves, day waves before the overall list', () => {
    assert.deepEqual(wavesFromRaceCodes(BIRMINGHAM, 'HYROX DOUBLES MEN'),
      ['HD_LR3MS4JI1940', 'HD_LR3MS4JI1941', 'HD_BHX26_OVERALL']);
    assert.deepEqual(wavesFromRaceCodes(BIRMINGHAM, 'HYROX PRO DOUBLES WOMEN'), ['HDP_LR3MS4JI1944']);
    assert.deepEqual(wavesFromRaceCodes(BIRMINGHAM, 'HYROX PRO MEN'), ['HPRO_LR3MS4JI1943']);
  });
  it('tries every code when the division has no standard prefix', () => {
    const waves = wavesFromRaceCodes(BIRMINGHAM, 'HYROX ELITE 15 MEN');
    assert.equal(waves.length, BIRMINGHAM.length);
    assert.ok(waves.slice(-2).every((w) => w.endsWith('_OVERALL')));
  });
  it('returns nothing without codes', () => {
    assert.deepEqual(wavesFromRaceCodes([], 'HYROX MEN'), []);
  });
});

describe('season page fallback', () => {
  const optgroups = [
    { label: '2027 Birmingham', options: [{ val: 'HD_OTHER1', text: 'HYROX DOUBLES' }] },
    { label: '2026 Birmingham', options: [{ val: 'HD_LR3MS4JI1940', text: 'HYROX DOUBLES - Tuesday' }, { val: 'H_LR3MS4JI1940', text: 'HYROX - Tuesday' }] },
  ];
  it('prefers the group with the race’s year', () => {
    assert.deepEqual(findWaveCandidates(optgroups, 'Birmingham', 'HYROX DOUBLES MEN', '2026'), ['HD_LR3MS4JI1940']);
  });
  it('keeps every group of the city when no year matches', () => {
    assert.deepEqual(findWaveCandidates(optgroups, 'Birmingham', 'HYROX DOUBLES MEN'), ['HD_OTHER1', 'HD_LR3MS4JI1940']);
  });
});

describe('empty detail page', () => {
  const cell = (cls, v) => `<td class="${cls}">${v}</td>`;
  it('is not the athlete’s page when bib, event and meeting are empty', () => {
    const html = cell('f-start_no_text', '&ndash;') + cell('f-__event', '&ndash;') + cell('f-__meeting', '&ndash;');
    assert.equal(detailShowsAthlete(parseDeepDetail(html)), false);
  });
  it('is the athlete’s page when the event is filled in', () => {
    const html = cell('f-start_no_text', '152005') + cell('f-__event', 'HYROX DOUBLES - Tuesday') + cell('f-__meeting', '2026 Birmingham');
    const parsed = parseDeepDetail(html);
    assert.equal(detailShowsAthlete(parsed), true);
    assert.equal(parsed.meeting, '2026 Birmingham');
  });
});
