import test from 'node:test';
import assert from 'node:assert/strict';
import { pipelineUrl, queryProblem, statusProblems, writeProblem } from '../scripts/lib/vps_health.mjs';

const NOW = Date.parse('2026-12-12T10:30:00Z');
const healthy = {
  updated_at: '2026-12-12T10:20:01Z',
  disk_used_pct: 45,
  disk_free_mb: 4800,
  data_disk_used_pct: 20,
  data_disk_free_mb: 16000,
  db_size_mb: 3667,
  db_up: true,
  full_backup_last_ok: '2026-12-11T22:24:39Z',
  accounts_backup_last_ok: '2026-12-12T09:17:59Z',
};

test('healthy status has no problems (old status file without the new fields too)', () => {
  assert.deepEqual(statusProblems(healthy, NOW), []);
  assert.deepEqual(statusProblems({ ...healthy, to_compact_mb: 0, sqld_restarts_24h: 0, sqld_no_space_24h: 0 }, NOW), []);
});

test('unreadable status file is a problem', () => {
  assert.equal(statusProblems(null, NOW).length, 1);
});

test('the Dec 2026 outage state is caught: 79% volume, stuck compaction, crash loop', () => {
  const p = statusProblems({ ...healthy, data_disk_used_pct: 79, to_compact_mb: 3700, sqld_restarts_24h: 30, sqld_no_space_24h: 30 }, NOW);
  assert.equal(p.length, 4);
  assert.match(p[0], /79% full/);
  assert.match(p[1], /3700 MB/);
  assert.match(p[2], /restarted 30 times/);
  assert.match(p[3], /No space left/);
});

test('volume alarm starts at 70%', () => {
  assert.equal(statusProblems({ ...healthy, data_disk_used_pct: 69 }, NOW).length, 0);
  assert.equal(statusProblems({ ...healthy, data_disk_used_pct: 70 }, NOW).length, 1);
});

test('a couple of restarts or a small log backlog is not an alarm', () => {
  assert.deepEqual(statusProblems({ ...healthy, sqld_restarts_24h: 2, to_compact_mb: 200 }, NOW), []);
});

test('stale status file and old backups are problems', () => {
  const p = statusProblems({ ...healthy, updated_at: '2026-12-12T09:00:00Z', full_backup_last_ok: '2026-12-10T00:00:00Z', accounts_backup_last_ok: '' }, NOW);
  assert.equal(p.length, 3);
});

test('db_up false is a problem; "true" as a string is fine', () => {
  assert.equal(statusProblems({ ...healthy, db_up: false }, NOW).length, 1);
  assert.equal(statusProblems({ ...healthy, db_up: 'true' }, NOW).length, 0);
});

test('query test: fast is fine, slow or failed is a problem', () => {
  assert.equal(queryProblem({ ok: true, ms: 400 }), null);
  assert.match(queryProblem({ ok: true, ms: 12_000 }), /took 12 s/);
  assert.match(queryProblem({ ok: false, ms: 30_000, error: 'no answer within 30 s' }), /stuck/);
  assert.equal(queryProblem(null), null);
});

test('pipeline URL from libsql:// and https:// URLs', () => {
  assert.equal(pipelineUrl('libsql://db.example.com'), 'https://db.example.com/v2/pipeline');
  assert.equal(pipelineUrl('https://db.example.com/'), 'https://db.example.com/v2/pipeline');
});

test('writeProblem: flags a write lock that is stuck or slow', () => {
  assert.equal(writeProblem({ ok: true, ms: 150 }), null);
  assert.match(writeProblem({ ok: false, ms: 30_000, error: 'no answer within 30 s' }), /holding the lock/);
  assert.match(writeProblem({ ok: true, ms: 15_000 }), /took 15 s/);
  assert.equal(writeProblem(null), null);
});
