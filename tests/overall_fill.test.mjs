import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fillLimit, planOverallFill } from '../scripts/lib/overall_fill.mjs';

const item = (idp, extra = {}) => ({ idp: `${idp}_HEM`, name: `A ${idp}, A ${idp}, B ${idp}, B ${idp}`, time: '01:31:56', ageGroup: '30-34', nation: null, ...extra });
const listOf = (n) => Array.from({ length: n }, (_, i) => item(`S${i}`));

describe('planOverallFill', () => {
  const base = { family: 'HYROX DOUBLES', sex: 'M', raceId: 'helsinki-i-2026' };

  it('adds Overall results stored nowhere, with a clean team name', () => {
    const items = [...listOf(100), item('NEW1')];
    const storedAnywhere = new Set(listOf(100).map((i) => i.idp.split('_')[0]));
    const { rows, held } = planOverallFill(items, { ...base, storedAnywhere });
    assert.equal(held, 0);
    assert.deepEqual(rows, [{
      race_id: 'helsinki-i-2026', full_name: 'A NEW1, B NEW1', division: 'HYROX DOUBLES MEN', gender: 'M',
      nationality: 'XX', age_group: '30-34', total_time: '01:31:56', mika_idp: 'NEW1',
    }]);
  });

  it('skips results another race claims, test rows and non-finishers', () => {
    const items = [item('OTHER'), item('T', { name: 'Test, Test' }), item('DNF', { time: 'DNF' }), item('OK')];
    const { rows } = planOverallFill(items, { ...base, storedAnywhere: new Set(), owners: new Map([['OTHER', 'gent-2026'], ['OK', 'helsinki-i-2026']]) });
    assert.deepEqual(rows.map((r) => r.mika_idp), ['OK']);
  });

  it('holds back when too many would be added (wrong race mapping)', () => {
    const { rows, held } = planOverallFill(listOf(300), { ...base, storedAnywhere: new Set() });
    assert.deepEqual([rows.length, held], [0, 300]);
    assert.equal(fillLimit(533), 54);
    assert.equal(fillLimit(10), 20);
  });
});
