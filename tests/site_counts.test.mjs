import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseSaved, planRefresh, savedRow, SITE_COUNTS_DDL } from '../scripts/lib/site_counts.mjs';

const NOW = Date.parse('2026-12-28T00:00:00Z');
const daysAgo = (d) => new Date(NOW - d * 86_400_000).toISOString();

describe('planRefresh', () => {
  it('reads never-saved races first, then the oldest saved, and skips fresh ones', () => {
    const at = new Map([['a', daysAgo(10)], ['b', daysAgo(200)], ['c', daysAgo(120)]]);
    const { take, pending } = planRefresh(['a', 'b', 'c', 'd'], at, { now: NOW });
    assert.deepEqual(take, ['d', 'b', 'c']);
    assert.equal(pending, 0);
  });

  it('takes at most `limit` and reports the rest as pending', () => {
    const { take, pending } = planRefresh(['x', 'y', 'z'], new Map(), { now: NOW, limit: 2 });
    assert.deepEqual(take, ['x', 'y']);
    assert.equal(pending, 1);
  });

  it('nothing to read when every race was saved recently', () => {
    const at = new Map([['a', daysAgo(1)], ['b', daysAgo(89)]]);
    assert.deepEqual(planRefresh(['a', 'b'], at, { now: NOW }), { take: [], pending: 0 });
  });

  it('honours maxAgeDays', () => {
    const at = new Map([['a', daysAgo(31)]]);
    assert.deepEqual(planRefresh(['a'], at, { now: NOW, maxAgeDays: 30 }).take, ['a']);
  });
});

describe('saved rows', () => {
  it('round-trips through the database row shape', () => {
    const q = savedRow({ raceId: 'r1', season: 'season-8', label: 'Berlin', site: { 'HYROX MEN': 900 }, overall: { 'HYROX|M': 900 }, fetchedAt: daysAgo(0) });
    assert.match(q.sql, /ON CONFLICT\(race_id\) DO UPDATE/);
    const [race_id, season, label, site_json, overall_json, fetched_at] = q.args;
    const back = parseSaved({ race_id, season, label, site_json, overall_json, fetched_at });
    assert.deepEqual(back, { raceId: 'r1', season: 'season-8', label: 'Berlin', site: { 'HYROX MEN': 900 }, overall: { 'HYROX|M': 900 }, fetchedAt: daysAgo(0) });
  });

  it('the table is created only if missing', () => {
    assert.match(SITE_COUNTS_DDL, /CREATE TABLE IF NOT EXISTS verify_site_counts/);
  });
});
