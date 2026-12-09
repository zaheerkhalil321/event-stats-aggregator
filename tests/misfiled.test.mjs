// Results mika filed under the wrong race (Guangzhou 2026 held 621 Dallas Doubles teams and 22
// Poznan athletes; Dallas held 29 Poznan teams): planning the moves and carrying them out safely.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@libsql/client';
import { buildOwnerMap, planMisfiledRepairs, reassignByOwner } from '../scripts/lib/mika_list.mjs';
import { idpMatch, relocateResult, relocationStatements } from '../scripts/lib/misfiled.mjs';

// ---------- live sync: reassignByOwner with proof ----------

test('a wave that is mostly another race moves when the own Overall list proves it (Guangzhou/Dallas)', () => {
  const owner = buildOwnerMap([
    { raceId: 'dallas-2026', idps: ['D1_DFW', 'D2_DFW', 'D3_DFW'] },
    { raceId: 'guangzhou-2026', idps: ['G1_CAN'] },
  ]);
  const wave = ['G1', 'D1', 'D2', 'D3'].map((id) => ({ mika_idp: id, race_id: 'guangzhou-2026' }));
  const held = reassignByOwner(wave, 'guangzhou-2026', owner);
  assert.equal(held.moved.length, 0, 'without proof 75% of a wave is too much to move');
  assert.equal(held.skipped, 3);
  const r = reassignByOwner(wave, 'guangzhou-2026', owner, { proven: true });
  assert.deepEqual(r.moved.map((a) => a.mika_idp), ['D1', 'D2', 'D3']);
  assert.ok(r.moved.every((a) => a.race_id === 'dallas-2026' && a.moved_from === 'guangzhou-2026'));
  assert.deepEqual(r.kept.map((a) => a.mika_idp), ['G1']);
});

test('proof never moves a result no other race claims, nor one two races claim', () => {
  const owner = buildOwnerMap([
    { raceId: 'dallas-2026', idps: ['BOTH_DFW'] },
    { raceId: 'guangzhou-2026', idps: ['BOTH_CAN'] },
  ]);
  const wave = [{ mika_idp: 'BOTH' }, { mika_idp: 'NONE' }, { mika_idp: null }].map((a) => ({ ...a, race_id: 'guangzhou-2026' }));
  const r = reassignByOwner(wave, 'guangzhou-2026', owner, { proven: true });
  assert.equal(r.moved.length, 0);
  assert.equal(r.kept.length, 3);
});

test('reassignByOwner matches suffixed ids in the wave too', () => {
  const owner = buildOwnerMap([{ raceId: 'dallas-2026', idps: ['D1_DFW'] }]);
  const r = reassignByOwner([{ mika_idp: 'D1_CAN', race_id: 'guangzhou-2026' }, { mika_idp: 'G', race_id: 'guangzhou-2026' }, { mika_idp: 'H', race_id: 'guangzhou-2026' }, { mika_idp: 'I', race_id: 'guangzhou-2026' }, { mika_idp: 'J', race_id: 'guangzhou-2026' }, { mika_idp: 'K', race_id: 'guangzhou-2026' }], 'guangzhou-2026', owner);
  assert.equal(r.moved.length, 1);
});

// ---------- nightly repair: planMisfiledRepairs ----------

const row = (id, race_id, mika_idp, division = 'HYROX DOUBLES MEN') => ({ id, race_id, mika_idp, division });

test('plan: stored rows another race claims move, with proof from the own Overall list of that family', () => {
  const owners = buildOwnerMap([
    { raceId: 'dallas-2026', idps: ['D1_DFW', 'D2_DFW'] },
    { raceId: 'guangzhou-2026', idps: ['G1_CAN'] },
  ]);
  const rows = [row(1, 'guangzhou-2026', 'G1'), row(2, 'guangzhou-2026', 'D1'), row(3, 'guangzhou-2026', 'D2'), row(4, 'dallas-2026', 'D1')];
  const families = new Map([['guangzhou-2026', new Set(['doubles'])], ['dallas-2026', new Set(['doubles'])]]);
  const ownerRows = new Map([['dallas-2026|D1', 4]]);
  const { moves, held } = planMisfiledRepairs(rows, { owners, families, ownerRows });
  assert.equal(held.length, 0);
  assert.deepEqual(moves.map((m) => [m.row.id, m.to, m.ownerRowId]), [[2, 'dallas-2026', 4], [3, 'dallas-2026', null]]);
});

test('plan: without an own Overall list for the family, a large share is held back and reported', () => {
  const owners = buildOwnerMap([{ raceId: 'dallas-2026', idps: ['D1_DFW', 'D2_DFW'] }]);
  const rows = [row(1, 'guangzhou-2026', 'D1', 'HYROX PRO MEN'), row(2, 'guangzhou-2026', 'D2', 'HYROX PRO MEN'), row(3, 'guangzhou-2026', 'G3', 'HYROX PRO MEN')];
  const families = new Map([['guangzhou-2026', new Set(['single', 'doubles'])]]); // no pro Overall list
  const { moves, held } = planMisfiledRepairs(rows, { owners, families });
  assert.equal(moves.length, 0);
  assert.deepEqual(held, [{ race_id: 'guangzhou-2026', family: 'pro', claimed: 2, rows: 3 }]);
});

test('plan: without proof a single stray result still moves (Barcelona-sized cases)', () => {
  const owners = buildOwnerMap([{ raceId: 'barcelona', idps: ['B1_BAR'] }]);
  const rows = [row(1, 'dusseldorf', 'B1'), ...Array.from({ length: 9 }, (_, i) => row(i + 2, 'dusseldorf', `X${i}`))];
  const { moves, held } = planMisfiledRepairs(rows, { owners });
  assert.equal(held.length, 0);
  assert.equal(moves.length, 1);
});

test('plan: rows without an id, rows in their own race and suffixed ids', () => {
  const owners = buildOwnerMap([{ raceId: 'nice-2026', idps: ['N1_NCE'] }, { raceId: 'other', idps: ['O1_OTH'] }]);
  const rows = [row(1, 'nice-2026', 'N1_NCE'), row(2, 'nice-2026', null), row(3, 'nice-2026', 'O1_NCE'), ...Array.from({ length: 6 }, (_, i) => row(10 + i, 'nice-2026', `Z${i}`))];
  const { moves } = planMisfiledRepairs(rows, { owners, families: new Map([['nice-2026', new Set(['doubles'])]]) });
  assert.deepEqual(moves.map((m) => [m.row.id, m.to]), [[3, 'other']]);
});

// ---------- carrying a move out (real SQLite) ----------

async function freshDb() {
  const db = createClient({ url: ':memory:' });
  await db.execute(`CREATE TABLE hyrox_athlete_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT, race_id TEXT NOT NULL, full_name TEXT NOT NULL, division TEXT,
    mika_idp TEXT, bib_number TEXT, nationality TEXT, age_group TEXT, total_time TEXT,
    run_1 TEXT, run_2 TEXT, run_3 TEXT, run_4 TEXT, run_5 TEXT, run_6 TEXT, run_7 TEXT, run_8 TEXT,
    skierg TEXT, sled_push TEXT, sled_pull TEXT, burpee_jumps TEXT, rowing TEXT, farmers_carry TEXT,
    sandbag_lunges TEXT, wall_balls TEXT, roxzone TEXT, run_total TEXT, best_run_lap TEXT,
    penalty_time TEXT, bonus_time TEXT, disqual_reason TEXT, station_ranks TEXT, team_members TEXT, cumulative_times TEXT)`);
  await db.execute(`CREATE UNIQUE INDEX u ON hyrox_athlete_results(race_id, full_name COLLATE NOCASE, division)`);
  return db;
}
const add = (db, r) => db.execute({
  sql: 'INSERT INTO hyrox_athlete_results (race_id, full_name, division, mika_idp, run_1, wall_balls, nationality) VALUES (?, ?, ?, ?, ?, ?, ?)',
  args: [r.race_id, r.full_name, r.division ?? 'HYROX DOUBLES MEN', r.mika_idp, r.run_1 ?? null, r.wall_balls ?? null, r.nationality ?? null],
});
const all = async (db) => (await db.execute('SELECT race_id, full_name, mika_idp, run_1, wall_balls, nationality FROM hyrox_athlete_results ORDER BY id')).rows.map((r) => ({ ...r }));
const exec = (db) => (sql) => db.execute(sql);

test('move: the copy goes to its race when that race does not hold it, splits kept', async () => {
  const db = await freshDb();
  await add(db, { race_id: 'guangzhou-2026', full_name: 'Luke Ruff, Ryan Steinbrunner', mika_idp: 'D1', run_1: '00:04:10' });
  assert.equal(await relocateResult(exec(db), 'guangzhou-2026', 'dallas-2026', 'D1'), 'moved');
  assert.deepEqual(await all(db), [{ race_id: 'dallas-2026', full_name: 'Luke Ruff, Ryan Steinbrunner', mika_idp: 'D1', run_1: '00:04:10', wall_balls: null, nationality: null }]);
});

test('merge: when the race holds it, missing details are copied over, nothing overwritten, copy dropped', async () => {
  const db = await freshDb();
  await add(db, { race_id: 'dallas-2026', full_name: 'Team A', mika_idp: 'D1', run_1: '00:04:00', nationality: 'USA' });
  await add(db, { race_id: 'guangzhou-2026', full_name: 'Team A', mika_idp: 'D1', run_1: '00:09:99', wall_balls: '00:05:00', nationality: 'XX' });
  assert.equal(await relocateResult(exec(db), 'guangzhou-2026', 'dallas-2026', 'D1'), 'merged');
  assert.deepEqual(await all(db), [{ race_id: 'dallas-2026', full_name: 'Team A', mika_idp: 'D1', run_1: '00:04:00', wall_balls: '00:05:00', nationality: 'USA' }]);
});

test('kept: a name clash in the right race stops the move and the copy is NOT deleted', async () => {
  const db = await freshDb();
  await add(db, { race_id: 'dallas-2026', full_name: 'Same Name', mika_idp: 'OTHER' });
  await add(db, { race_id: 'guangzhou-2026', full_name: 'Same Name', mika_idp: 'D1', run_1: '00:04:10' });
  const logs = [];
  assert.equal(await relocateResult(exec(db), 'guangzhou-2026', 'dallas-2026', 'D1', { log: (m) => logs.push(m) }), 'kept');
  assert.equal((await all(db)).length, 2, 'both rows still there');
  assert.equal(logs.length, 1);
});

test('suffixed ids on either side are matched to the same result', async () => {
  const db = await freshDb();
  await add(db, { race_id: 'nice-2026', full_name: 'Team N', mika_idp: 'N1_NCE', run_1: '00:04:00' });
  await add(db, { race_id: 'other-2026', full_name: 'Team N', mika_idp: 'N1' });
  assert.equal(await relocateResult(exec(db), 'other-2026', 'nice-2026', 'N1_OTH'), 'merged');
  const rows = await all(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].race_id, 'nice-2026');
});

test('a similar-looking id never matches (prefix of another id)', async () => {
  const db = await freshDb();
  await add(db, { race_id: 'guangzhou-2026', full_name: 'Team Long', mika_idp: 'D10' });
  assert.equal(await relocateResult(exec(db), 'guangzhou-2026', 'dallas-2026', 'D1'), 'kept');
  assert.equal((await all(db))[0].race_id, 'guangzhou-2026');
  assert.match(idpMatch('D1'), /LIKE 'D1\\_%' ESCAPE/);
});

test('rows of other races and other results are never touched; running twice changes nothing', async () => {
  const db = await freshDb();
  await add(db, { race_id: 'guangzhou-2026', full_name: 'Real Guangzhou', mika_idp: 'G1' });
  await add(db, { race_id: 'poznan-2026', full_name: 'Team P', mika_idp: 'P1' });
  await add(db, { race_id: 'guangzhou-2026', full_name: 'Team P', mika_idp: 'P1' });
  await add(db, { race_id: 'dallas-2026', full_name: 'Team P', mika_idp: 'P1' });
  await relocateResult(exec(db), 'guangzhou-2026', 'poznan-2026', 'P1');
  await relocateResult(exec(db), 'dallas-2026', 'poznan-2026', 'P1');
  const once = await all(db);
  await relocateResult(exec(db), 'guangzhou-2026', 'poznan-2026', 'P1');
  assert.deepEqual(await all(db), once);
  assert.deepEqual(once.map((r) => `${r.race_id}:${r.mika_idp}`), ['guangzhou-2026:G1', 'poznan-2026:P1']);
});

test('no statements for a move to the same race or without an id', () => {
  assert.deepEqual(relocationStatements('a', 'a', 'X'), []);
  assert.deepEqual(relocationStatements('a', 'b', null), []);
  assert.deepEqual(relocationStatements('a', 'b', ''), []);
});

test('ids with quotes cannot break out of the SQL', async () => {
  const db = await freshDb();
  await add(db, { race_id: 'a', full_name: 'Q', mika_idp: "X'Y" });
  assert.equal(await relocateResult(exec(db), 'a', 'b', "X'Y"), 'moved');
  assert.equal((await all(db))[0].race_id, 'b');
});
