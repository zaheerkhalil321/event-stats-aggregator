import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@libsql/client';
import { dropForeignIds } from '../scripts/lib/extra_results.mjs';
import { SHARED_IDS_SQL } from '../scripts/check_cross_race_ids.mjs';

describe('one mika id, one race', () => {
  it('leaves out results whose id is stored under another race (the Bangkok / Paris Spring case)', () => {
    const idRace = new Map([['P1', 'paris-spring-2025'], ['B1', 'bangkok-2025']]);
    const { keep, foreign } = dropForeignIds([
      { race_id: 'bangkok-2025', mika_idp: 'P1' },
      { race_id: 'bangkok-2025', mika_idp: 'B1' },
      { race_id: 'bangkok-2025', mika_idp: 'NEW' },
      { race_id: 'bangkok-2025', mika_idp: null },
    ], 'bangkok-2025', idRace);
    assert.deepEqual(keep.map((a) => a.mika_idp), ['B1', 'NEW', null]);
    assert.deepEqual(foreign, { 'paris-spring-2025': 1 });
  });

  it('finds ids stored in two races', async () => {
    const db = createClient({ url: ':memory:' });
    await db.execute('CREATE TABLE hyrox_athlete_results (id INTEGER PRIMARY KEY, race_id TEXT, mika_idp TEXT)');
    await db.execute(`INSERT INTO hyrox_athlete_results (race_id, mika_idp) VALUES ('a', 'X'), ('a', 'Y'), ('b', 'X'), ('b', 'Z'), ('c', NULL)`);
    const rows = (await db.execute({ sql: SHARED_IDS_SQL, args: ['a'] })).rows;
    assert.deepEqual(rows.map((r) => [r.other, Number(r.n)]), [['b', 1]]);
  });

  it('discovery never writes an id that is already stored', async () => {
    const db = createClient({ url: ':memory:' });
    await db.execute('CREATE TABLE hyrox_athlete_results (id INTEGER PRIMARY KEY, race_id TEXT, mika_idp TEXT, mika_event TEXT, updated_at TEXT)');
    await db.execute(`INSERT INTO hyrox_athlete_results (id, race_id, mika_idp) VALUES (1, 'asia-open', 'S1'), (2, 'singapore', NULL)`);
    await db.execute({ sql: `UPDATE hyrox_athlete_results SET mika_idp = ?, mika_event = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND (mika_idp IS NULL OR mika_idp = '') AND NOT EXISTS (SELECT 1 FROM hyrox_athlete_results x WHERE x.mika_idp = ?)`, args: ['S1', 'E', 2, 'S1'] });
    assert.equal((await db.execute('SELECT mika_idp FROM hyrox_athlete_results WHERE id = 2')).rows[0].mika_idp, null);
  });
});
