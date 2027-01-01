import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { matchItemsToRows, teamMatchName } from '../scripts/lib/mika_list.mjs';

describe('team names in one form (Paris 2025 doubles)', () => {
  it('sees "A, A, B, B", "A, B" and "B, A" as one team', () => {
    const k = teamMatchName('Robert Flockhart, Craig Taylor');
    assert.equal(teamMatchName('Robert Flockhart, Robert Flockhart, Craig Taylor, Craig Taylor'), k);
    assert.equal(teamMatchName('Craig Taylor, Robert Flockhart'), k);
  });

  it('matches a stored "A, B" team to the listed "A, A, B, B" by name and time', () => {
    const items = [{ name: 'Robert Flockhart, Robert Flockhart, Craig Taylor, Craig Taylor', time: '01:03:22', idp: 'LR3MS4JI3F77A8', event: 'HD_LR3MS4JID5F' }];
    const rows = [{ id: 1, full_name: 'Robert Flockhart, Craig Taylor', total_time: '01:03:22', division: 'HYROX DOUBLES MEN' }];
    const m = matchItemsToRows(items, rows);
    assert.equal(m.length, 1);
    assert.equal(m[0].idp, 'LR3MS4JI3F77A8');
    assert.equal(m[0].via, 'family+name+time');
  });

  it('keeps single names as they are ("Smith, John" is one person)', () => {
    const items = [{ name: 'Smith, John', time: '01:00:00', idp: 'X', event: 'H_LR3MS4JID5F' }];
    const rows = [{ id: 1, full_name: 'John, Smith', total_time: '01:00:00', division: 'HYROX MEN' }];
    assert.equal(matchItemsToRows(items, rows).filter((m) => m.via === 'family+name+time').length, 0);
  });
});

describe('World Championships waves and First Last names', () => {
  it('knows numbered and Elite waves', async () => {
    const { waveFamily } = await import('../scripts/lib/mika_list.mjs');
    assert.equal(waveFamily('HP1_LR3MS4JIB2F'), 'pro');
    assert.equal(waveFamily('H2_LR3MS4JIB30'), 'single');
    assert.equal(waveFamily('HDP1_LR3MS4JIB30'), 'pro_doubles');
    assert.equal(waveFamily('HE_LR3MS4JIB2D'), 'elite');
    assert.equal(waveFamily('HPRO_WORLDS25_OVERALL'), 'pro');
  });
  it('matches "Heidi Vesterinen" to "Vesterinen, Heidi" with the same time', () => {
    const items = [{ name: 'Vesterinen, Heidi', time: '01:31:50', idp: 'V1', event: 'HP1_LR3MS4JIB2F' }];
    const rows = [{ id: 1, full_name: 'Heidi Vesterinen', total_time: '01:31:50', division: 'HYROX PRO WOMEN' }];
    const m = matchItemsToRows(items, rows);
    assert.equal(m.length, 1);
    assert.equal(m[0].via, 'single name words+time');
  });
});
