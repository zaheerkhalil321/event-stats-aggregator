import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { copyOf, placeholderRaces } from '../scripts/lib/race_list_check.mjs';

describe('race list check', () => {
  it('flags finished or live races dated 12-31, not upcoming or allowed ones', () => {
    const races = [
      { id: 'london-excel-2026', date: '2026-12-31', status: 'live' },
      { id: 'red-bull-2026', date: '2026-12-31', status: 'upcoming' },
      { id: 'new-york-2021', date: '2021-12-31', status: 'completed' },
      { id: 'paris-2026', date: '2026-12-12', status: 'completed' },
    ];
    assert.deepEqual(placeholderRaces(races, { allow: new Set(['new-york-2021']) }).map((r) => r.id), ['london-excel-2026']);
  });

  it('a race whose sampled results are mostly in another race is a copy', () => {
    assert.deepEqual(copyOf(50, new Map([['london-2026', 50]])), { race: 'london-2026', n: 50 });
    assert.equal(copyOf(50, new Map([['mexico-city-2024', 10]])), null); // a few misfiled results only
    assert.equal(copyOf(5, new Map([['x', 5]])), null); // too small a sample to say
  });
});
