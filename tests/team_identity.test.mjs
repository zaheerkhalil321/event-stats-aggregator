import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { alignToStoredTeams, findDuplicateTeams, memberKey } from '../scripts/lib/team_identity.mjs';

const D = 'HYROX DOUBLES MEN';

describe('team identity', () => {
  it('sees the same members in any spelling, repeat or order', () => {
    const k = memberKey('Robert Van Herk, Cem Ter Burg');
    assert.equal(memberKey('Robert Van Herk, Robert Van Herk, Cem Ter Burg, Cem Ter Burg'), k);
    assert.equal(memberKey('Cem Ter Burg, Robert Van Herk'), k);
    assert.equal(memberKey('Théo Manssens, Jeremy Courteaux'), memberKey('Jeremy Courteaux, Theo Manssens'));
  });

  it('renames an incoming team to the row already stored for it (the Maastricht case)', () => {
    const stored = [{ id: 1, race_id: 'm', division: D, total_time: '00:50:30', mika_idp: 'X1', full_name: 'Robert Van Herk, Robert Van Herk, Cem Ter Burg, Cem Ter Burg' }];
    const incoming = [{ race_id: 'm', division: D, total_time: '00:50:30', full_name: 'Robert Van Herk, Cem Ter Burg' }];
    assert.equal(alignToStoredTeams(incoming, stored), 1);
    assert.equal(incoming[0].full_name, stored[0].full_name);
  });

  it('writes a new team in one form: each member once', () => {
    const incoming = [{ race_id: 'm', division: D, total_time: '01:00:00', full_name: 'A B, A B, C D, C D' }];
    alignToStoredTeams(incoming, []);
    assert.equal(incoming[0].full_name, 'A B, C D');
  });

  it('keeps two real entries of the same pair with different times apart', () => {
    const stored = [{ id: 1, race_id: 'm', division: D, total_time: '01:00:00', full_name: 'A B, C D' }];
    const incoming = [{ race_id: 'm', division: D, total_time: '01:10:00', full_name: 'C D, A B' }];
    alignToStoredTeams(incoming, stored);
    assert.equal(incoming[0].full_name, 'C D, A B');
  });

  it('matches a live team without a time yet to its only stored row', () => {
    const stored = [{ id: 1, race_id: 'm', division: D, total_time: null, full_name: 'A B, A B, C D, C D' }];
    const incoming = [{ race_id: 'm', division: D, total_time: '01:00:00', full_name: 'A B, C D' }];
    alignToStoredTeams(incoming, stored);
    assert.equal(incoming[0].full_name, 'A B, A B, C D, C D');
  });

  it('leaves single names alone', () => {
    const incoming = [{ race_id: 'm', division: 'HYROX MEN', total_time: '01:00:00', full_name: 'Smith, John' }];
    assert.equal(alignToStoredTeams(incoming, [{ id: 1, race_id: 'm', division: 'HYROX MEN', total_time: '01:00:00', full_name: 'John Smith' }]), 0);
    assert.equal(incoming[0].full_name, 'Smith, John');
  });

  it('finds duplicates, keeps the row with the mika id, ignores two real ids', () => {
    const rows = [
      { id: 1, division: D, total_time: '00:50:30', mika_idp: null, full_name: 'A B, C D' },
      { id: 2, division: D, total_time: '00:50:30', mika_idp: 'X', full_name: 'A B, A B, C D, C D' },
      { id: 3, division: D, total_time: '01:00:00', mika_idp: 'Y', full_name: 'E F, G H' },
      { id: 4, division: D, total_time: '01:00:00', mika_idp: 'Z', full_name: 'G H, E F' },
    ];
    const groups = findDuplicateTeams(rows);
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0].map((r) => r.id), [2, 1]);
  });

  it('never matches a stored row that has another mika id', () => {
    const stored = [{ id: 1, race_id: 'm', division: D, total_time: '00:50:30', mika_idp: 'AAA', full_name: 'A B, C D' }];
    const incoming = [{ race_id: 'm', division: D, total_time: '00:50:30', mika_idp: 'BBB', full_name: 'A B, A B, C D, C D' }];
    assert.equal(alignToStoredTeams(incoming, stored), 0);
  });
});
