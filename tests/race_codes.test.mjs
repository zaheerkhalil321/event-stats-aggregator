import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { dayKey, normalizeRaceCodes, upsertRaceCodes } from '../scripts/lib/race_codes.mjs';

describe('normalizeRaceCodes', () => {
  it('uppercases, deduplicates, and extracts values from strings and option objects', () => {
    const out = normalizeRaceCodes([
      'h_lr3ms4ji19e1',
      { val: 'HD_LR3MS4JI19E1', text: 'HYROX DOUBLES' },
      { value: 'H_LR3MS4JI19E1' },
      { val: 'H_BER26_OVERALL' },
      '  ',
      'bad code!',
      'x',
    ]);
    assert.deepEqual(out, ['H_LR3MS4JI19E1', 'HD_LR3MS4JI19E1', 'H_BER26_OVERALL']);
  });

  it('returns empty array for empty or invalid input', () => {
    assert.deepEqual(normalizeRaceCodes([]), []);
    assert.deepEqual(normalizeRaceCodes(null), []);
  });
});

describe('upsertRaceCodes', () => {
  it('batches valid wave codes with source=scraper and exact ON CONFLICT upsert SQL', async () => {
    const calls = [];
    const mockDb = {
      async batch(stmts, mode) {
        calls.push({ stmts, mode });
      },
    };

    const res = await upsertRaceCodes(mockDb, {
      raceId: 'dublin-2026',
      season: 'season-9',
      codes: [
        { val: 'H_LR3MS4JI19E1' },
        { val: 'HPRO_LR3MS4JI19E1' },
        { val: 'H_DUB26_OVERALL' },
        'h_lr3ms4ji19e1', // duplicate
      ],
      now: '2026-12-05T00:00:00.000Z',
    });

    assert.deepEqual(res, { written: 3 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].mode, 'write');
    assert.equal(calls[0].stmts.length, 3);
    assert.match(calls[0].stmts[0].sql, /INSERT INTO race_codes/i);
    assert.match(calls[0].stmts[0].sql, /ON CONFLICT\(code\) DO UPDATE/i);
    assert.deepEqual(calls[0].stmts[0].args, [
      'H_LR3MS4JI19E1',
      'dublin-2026',
      'season-9',
      'scraper',
      '2026-12-05T00:00:00.000Z',
      '2026-12-05T00:00:00.000Z',
    ]);
  });

  it('falls back to execute when batch is unavailable and skips when empty', async () => {
    const executed = [];
    const mockDb = {
      async execute(stmt) {
        executed.push(stmt);
        return { rows: [] };
      },
    };

    assert.deepEqual(await upsertRaceCodes(mockDb, { raceId: 'dublin-2026', codes: [] }), { written: 0 });
    assert.deepEqual(await upsertRaceCodes(null, { raceId: 'dublin-2026', codes: ['H_LR3MS4JI19E1'] }), { written: 0 });
    assert.equal(executed.length, 0);

    const res = await upsertRaceCodes(mockDb, {
      raceId: 'dublin-2026',
      season: 'season-9',
      codes: ['H_LR3MS4JI19E1'],
      now: '2026-12-05T00:00:00.000Z',
    });
    assert.deepEqual(res, { written: 1 });
    assert.equal(executed.length, 2); // existing-rows check + the upsert
    assert.match(executed[0].sql, /^SELECT code, race_id, source FROM race_codes/);
  });

  it('catches DB errors without throwing so sync runs never break', async () => {
    const mockDb = {
      async batch() {
        throw new Error('no such table: race_codes');
      },
    };
    const res = await upsertRaceCodes(mockDb, {
      raceId: 'dublin-2026',
      season: 'season-9',
      codes: ['H_LR3MS4JI19E1'],
    });
    assert.equal(res.written, 0);
    assert.match(res.error, /no such table/);
  });
});

describe('dayKey', () => {
  it('returns the race-day part shared by all divisions of that day', () => {
    assert.equal(dayKey('H_LR3MS4JI1966'), 'LR3MS4JI1966');
    assert.equal(dayKey('hd_lr3ms4ji1966'), 'LR3MS4JI1966');
    assert.equal(dayKey('H_BER26_OVERALL'), 'BER26_OVERALL');
    assert.equal(dayKey('NOPREFIX'), '');
  });
});

describe('upsertRaceCodes never moves a code to another race silently', () => {
  function dbWith(existingRows) {
    const writes = [];
    return {
      writes,
      async execute() { return { rows: existingRows }; },
      async batch(stmts) { writes.push(...stmts); },
    };
  }
  const now = '2026-12-05T00:00:00.000Z';

  it('keeps an athlete-checked row that points to another race', async () => {
    const db = dbWith([{ code: 'H_LR3MS4JI1969', race_id: 'london-excel-youngstars-2026', source: 'athlete-match' }]);
    const res = await upsertRaceCodes(db, { raceId: 'london-2026', codes: ['H_LR3MS4JI1969', 'H_LR3MS4JI1966'], now });
    assert.deepEqual(res, { written: 1, conflicts: ['H_LR3MS4JI1969'] });
    assert.deepEqual(db.writes.map((w) => w.args[0]), ['H_LR3MS4JI1966']);
  });

  it('keeps a row an earlier scraper run wrote for another race (no flip-flop)', async () => {
    const db = dbWith([{ code: 'H_BAR26_OVERALL', race_id: 'barcelona-nov-2026', source: 'scraper' }]);
    const res = await upsertRaceCodes(db, { raceId: 'barcelona-2026', codes: ['H_BAR26_OVERALL'], now });
    assert.deepEqual(res, { written: 0, conflicts: ['H_BAR26_OVERALL'] });
    assert.equal(db.writes.length, 0);
  });

  it('replaces a name-only backfill guess, and refreshes rows of the same race', async () => {
    const db = dbWith([
      { code: 'H_LR3MS4JI19E1', race_id: 'dublin-2026', source: 'season-page-match' },
      { code: 'HD_LR3MS4JI19E1', race_id: 'cork-2026', source: 'season-page-match' },
    ]);
    const res = await upsertRaceCodes(db, { raceId: 'dublin-2026', codes: ['H_LR3MS4JI19E1', 'HD_LR3MS4JI19E1'], now });
    assert.deepEqual(res, { written: 2 });
    assert.equal(db.writes.length, 2);
  });

  it('also guards the move in SQL (ON CONFLICT … WHERE)', async () => {
    const db = dbWith([]);
    await upsertRaceCodes(db, { raceId: 'dublin-2026', codes: ['H_LR3MS4JI19E1'], now });
    assert.match(db.writes[0].sql, /WHERE race_codes\.race_id = excluded\.race_id OR race_codes\.source = 'season-page-match'/);
  });
});
