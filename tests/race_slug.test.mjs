import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { citySlug, legacyCitySlug, pickRaceId } from '../scripts/lib/race_slug.mjs';

describe('race ids from mika labels', () => {
  it('keeps accented letters as plain letters', () => {
    assert.equal(citySlug('Düsseldorf'), 'dusseldorf');
    assert.equal(citySlug('São Paulo'), 'sao-paulo');
    assert.equal(citySlug('Kraków'), 'krakow');
    assert.equal(citySlug('London Excel'), 'london-excel');
  });

  it('finds the race the calendar stored, not a new copy (d-sseldorf-2026)', () => {
    const known = new Set(['dusseldorf-2026']);
    assert.equal(pickRaceId('Düsseldorf', '2026', (id) => known.has(id)), 'dusseldorf-2026');
  });

  it('keeps an old accent-less id that only exists that way', () => {
    const known = new Set(['m-nchen-2023', 'malm-2023']);
    assert.equal(legacyCitySlug('München'), 'm-nchen');
    assert.equal(pickRaceId('München', '2023', (id) => known.has(id)), 'm-nchen-2023');
    assert.equal(pickRaceId('Malmö', '2023', (id) => known.has(id)), 'malm-2023');
  });

  it('a new race gets the plain-letter id', () => {
    assert.equal(pickRaceId('Málaga', '2027', () => false), 'malaga-2027');
  });
});
