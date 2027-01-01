import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pickRace } from '../scripts/sync_race_codes.mjs';

const races = [
  { id: 'dallas-2025', name: 'HYROX Dallas 2025', city: 'Dallas', date: '2025-11-21' },
  { id: 'dallas-2024', name: 'HYROX Dallas 2024', city: 'Dallas', date: '2024-11-23' },
  { id: 'nice-2026', name: 'HYROX Nice 2026', city: 'Nice', date: '2026-03-01' },
  { id: 'nice-oct-2026', name: 'HYROX Nice Oct 2026', city: 'Nice', date: '2026-10-01' },
  { id: 'koln-2024', name: 'HYROX Köln 2024', city: 'Köln', date: '2024-05-04' },
];

describe('race code group matching', () => {
  it('matches a season-page group by year and city', () => {
    assert.equal(pickRace('2025 Dallas', races).race.id, 'dallas-2025');
    assert.equal(pickRace('2024 Köln', races).race.id, 'koln-2024');
  });
  it('reports a tie instead of guessing', () => {
    assert.deepEqual(pickRace('2026 Nice', races).ambiguous.sort(), ['nice-2026', 'nice-oct-2026']);
  });
  it('leaves groups without a year or race alone', () => {
    assert.equal(pickRace('sonstige', races), null);
    assert.equal(pickRace('2025 Oslo', races), null);
  });
});
