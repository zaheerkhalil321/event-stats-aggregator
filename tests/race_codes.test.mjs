import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRaceCodes, upsertRaceCodes } from '../scripts/lib/race_codes.mjs';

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
    assert.equal(executed.length, 1);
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
