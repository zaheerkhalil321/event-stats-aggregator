import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@libsql/client';
import {
  queryLiveDivisionCounts,
  refreshRaceDivisionCounts,
  refreshStatements,
} from '../scripts/lib/race_division_counts.mjs';
import {
  parseArgs as parseRebuildArgs,
  rebuildRaceDivisionCounts,
} from '../scripts/rebuild_race_division_counts.mjs';
import {
  parseArgs as parseVerifyArgs,
  verifyRaceDivisionCounts,
} from '../scripts/verify_race_division_counts.mjs';

async function createTestDb({ withSummaryTable = true } = {}) {
  const db = createClient({ url: ':memory:' });
  await db.execute(`
    CREATE TABLE hyrox_races (
      id TEXT PRIMARY KEY,
      name TEXT,
      date TEXT,
      status TEXT
    )
  `);
  await db.execute(`
    CREATE TABLE hyrox_athlete_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      race_id TEXT NOT NULL,
      full_name TEXT NOT NULL,
      division TEXT NOT NULL,
      total_time TEXT,
      disqual_reason TEXT
    )
  `);
  if (withSummaryTable) {
    await db.execute(`
      CREATE TABLE race_division_counts (
        race_id    TEXT NOT NULL,
        division   TEXT NOT NULL,
        results    INTEGER NOT NULL,
        finishers  INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (race_id, division)
      )
    `);
  }
  return db;
}

describe('refreshRaceDivisionCounts', () => {
  it('computes results and valid finishers (matching ranks.ts validTime rules) and removes stale divisions', async () => {
    const db = await createTestDb();
    await db.execute(`INSERT INTO hyrox_races (id, name, date, status) VALUES ('london-2026', 'HYROX London', '2026-05-01', 'live')`);

    // Seed results covering every VALID_FINISHER_SQL branch:
    // - valid finish (>= 00:40:00, no disqual_reason) -> finisher
    // - valid finish with empty-string disqual_reason '' -> finisher
    // - disqualified after finishing (valid time + disqual_reason = 'DSQ') -> NOT finisher
    // - implausible time (< 00:40:00) in non-adaptive division -> NOT finisher
    // - DNS / DNF non-time string -> NOT finisher
    // - adaptive division with time < 00:40:00 -> finisher
    const rows = [
      ['london-2026', 'Alice', 'HYROX MEN', '01:05:12', null],
      ['london-2026', 'Bob', 'HYROX MEN', '01:12:00', ''],
      ['london-2026', 'Carl DSQ', 'HYROX MEN', '01:03:00', 'DSQ'],
      ['london-2026', 'Fast Bug', 'HYROX MEN', '00:25:10', null],
      ['london-2026', 'No Show', 'HYROX MEN', 'DNS', null],
      ['london-2026', 'Team A', 'HYROX DOUBLES MIXED', '00:58:44', null],
      ['london-2026', 'Adaptive Fast', 'HYROX ADAPTIVE MEN', '00:35:00', null],
      ['london-2026', 'Adaptive DSQ', 'HYROX ADAPTIVE MEN', '00:36:00', 'Missed lap'],
    ];
    for (const args of rows) {
      await db.execute({
        sql: 'INSERT INTO hyrox_athlete_results (race_id, full_name, division, total_time, disqual_reason) VALUES (?, ?, ?, ?, ?)',
        args,
      });
    }

    // Pre-seed a stale division that no longer exists in hyrox_athlete_results
    await db.execute(`
      INSERT INTO race_division_counts (race_id, division, results, finishers, updated_at)
      VALUES ('london-2026', 'STALE DIVISION', 99, 99, '2026-01-01T00:00:00Z')
    `);

    const now = '2026-05-01T12:00:00.000Z';
    const res = await refreshRaceDivisionCounts(db, 'london-2026', { now });
    assert.deepEqual(res, { ok: true, skipped: false });

    const out = await db.execute(`
      SELECT division, results, finishers, updated_at
      FROM race_division_counts
      WHERE race_id = 'london-2026'
      ORDER BY division ASC
    `);
    assert.deepEqual(
      out.rows.map((r) => ({
        division: r.division,
        results: Number(r.results),
        finishers: Number(r.finishers),
        updated_at: r.updated_at,
      })),
      [
        { division: 'HYROX ADAPTIVE MEN', results: 2, finishers: 1, updated_at: now },
        { division: 'HYROX DOUBLES MIXED', results: 1, finishers: 1, updated_at: now },
        { division: 'HYROX MEN', results: 5, finishers: 2, updated_at: now },
      ],
    );
  });

  it('skips writes in dryRun mode and handles missing table without throwing', async () => {
    const db = await createTestDb();
    await db.execute(`INSERT INTO hyrox_athlete_results (race_id, full_name, division, total_time) VALUES ('r1', 'A', 'HYROX MEN', '01:00:00')`);

    const dry = await refreshRaceDivisionCounts(db, 'r1', { dryRun: true });
    assert.deepEqual(dry, { ok: true, skipped: true });
    const countAfterDry = await db.execute('SELECT COUNT(*) AS n FROM race_division_counts');
    assert.equal(Number(countAfterDry.rows[0].n), 0);

    // Missing table: must NOT throw (catches + warns)
    const dbNoTable = await createTestDb({ withSummaryTable: false });
    const failed = await refreshRaceDivisionCounts(dbNoTable, 'r1');
    assert.equal(failed.ok, false);
    assert.equal(failed.skipped, false);
    assert.match(String(failed.error), /no such table/i);
  });

  it('uses a single DELETE + INSERT statement pair per race', () => {
    const stmts = refreshStatements('berlin-2026', '2026-05-01T00:00:00Z');
    assert.equal(stmts.length, 2);
    assert.match(stmts[0].sql, /^DELETE FROM race_division_counts WHERE race_id = \?$/);
    assert.deepEqual(stmts[0].args, ['berlin-2026']);
    assert.match(stmts[1].sql, /^INSERT INTO race_division_counts/);
    assert.deepEqual(stmts[1].args, ['2026-05-01T00:00:00Z', 'berlin-2026']);
  });
});

describe('rebuildRaceDivisionCounts & verifyRaceDivisionCounts', () => {
  it('rebuilds all races, supports --race and --dry-run, and verifies zero mismatches', async () => {
    const db = await createTestDb();
    await db.execute(`INSERT INTO hyrox_races (id, name, date, status) VALUES ('r-live', 'Live Race', '2026-05-02', 'live')`);
    await db.execute(`INSERT INTO hyrox_races (id, name, date, status) VALUES ('r-done', 'Done Race', '2026-04-01', 'completed')`);
    await db.execute(`INSERT INTO hyrox_races (id, name, date, status) VALUES ('r-empty', 'Upcoming Race', '2026-09-01', 'upcoming')`);

    await db.execute(`INSERT INTO hyrox_athlete_results (race_id, full_name, division, total_time) VALUES ('r-live', 'A1', 'HYROX MEN', '01:05:00')`);
    await db.execute(`INSERT INTO hyrox_athlete_results (race_id, full_name, division, total_time, disqual_reason) VALUES ('r-live', 'A2', 'HYROX MEN', '01:06:00', 'DSQ')`);
    await db.execute(`INSERT INTO hyrox_athlete_results (race_id, full_name, division, total_time) VALUES ('r-done', 'B1', 'HYROX WOMEN', '01:10:00')`);

    // Dry run prints counts without writing
    const logs = [];
    const drySummary = await rebuildRaceDivisionCounts(db, { dryRun: true, delayMs: 0, log: (m) => logs.push(m) });
    assert.equal(drySummary.total, 3);
    assert.equal(drySummary.totalResults, 3);
    assert.equal(drySummary.totalFinishers, 2);
    assert.equal(Number((await db.execute('SELECT COUNT(*) AS n FROM race_division_counts')).rows[0].n), 0);

    // Rebuild single race
    const one = await rebuildRaceDivisionCounts(db, { raceId: 'r-live', delayMs: 0, log: () => {} });
    assert.equal(one.refreshed, 1);

    // Verify detects missing r-done before full rebuild
    const preCheck = await verifyRaceDivisionCounts(db, { sample: 30, log: () => {} });
    assert.equal(preCheck.checked, 3);
    assert.equal(preCheck.liveCount, 1);
    assert.equal(preCheck.mismatches.length, 1);
    assert.equal(preCheck.mismatches[0].raceId, 'r-done');
    assert.equal(preCheck.mismatches[0].kind, 'missing_in_summary');

    // Full rebuild
    const full = await rebuildRaceDivisionCounts(db, { delayMs: 0, log: () => {} });
    assert.equal(full.refreshed, 3);
    assert.equal(full.failed, 0);

    // Verify now reports 0 mismatches
    const postCheck = await verifyRaceDivisionCounts(db, { sample: 30, log: () => {} });
    assert.equal(postCheck.mismatches.length, 0);

    // Corrupt a finisher count and confirm verify catches it
    await db.execute(`UPDATE race_division_counts SET finishers = 999 WHERE race_id = 'r-live' AND division = 'HYROX MEN'`);
    const driftCheck = await verifyRaceDivisionCounts(db, { sample: 30, log: () => {} });
    assert.equal(driftCheck.mismatches.length, 1);
    assert.equal(driftCheck.mismatches[0].kind, 'count_mismatch');

    // Live helper matches expected rows
    const liveCounts = await queryLiveDivisionCounts(db, 'r-live');
    assert.deepEqual(liveCounts, [{ division: 'HYROX MEN', results: 2, finishers: 1 }]);
  });

  it('parses CLI flags for rebuild and verify scripts', () => {
    assert.deepEqual(parseRebuildArgs(['--race', 'london-2026', '--dry-run', '--delay', '50']), {
      raceId: 'london-2026',
      dryRun: true,
      delayMs: 50,
    });
    assert.deepEqual(parseVerifyArgs(['--sample', '25', '--race', 'berlin-2026']), {
      raceId: 'berlin-2026',
      sample: 25,
    });
  });
});
