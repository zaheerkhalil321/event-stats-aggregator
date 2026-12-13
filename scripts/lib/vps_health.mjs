/**
 * Rules for the hourly VPS check (.github/workflows/vps-health.yml). Pure functions, so the
 * thresholds are tested in tests/vps_health.test.mjs.
 *
 * Dec 2026 outage: the database volume was 79% full (under the old 80% alarm), sqld could not
 * write a replication snapshot ("No space left on device"), crashed, rebuilt a log as big as the
 * database on every restart and crash-looped for ~37 hours until every query hung. The VPS status
 * still said db_up=true because sqld's /health kept answering. Hence: a lower disk alarm, alarms on
 * the signs of a stuck compaction, and a real query from outside.
 */

export const LIMITS = {
  rootDiskPct: 85,
  dataDiskPct: 70,
  toCompactMb: 500, // replication logs waiting to be compacted; normally 0
  restarts24h: 2, // sqld restarts in the last 24 hours
  statusMaxAgeS: 30 * 60,
  fullBackupMaxAgeS: 36 * 3600,
  accountsBackupMaxAgeS: 3 * 3600,
  querySlowMs: 10_000,
};

const ageS = (iso, nowMs) => {
  const t = Date.parse(iso ?? '');
  return Number.isFinite(t) ? (nowMs - t) / 1000 : Infinity;
};
const num = (v) => (v == null || v === '' ? null : Number(v));

/** Problems found in the VPS status file (null = the file could not be read). */
export function statusProblems(s, nowMs = Date.now()) {
  if (!s) return ['The VPS status file could not be read (the VPS or Caddy may be down).'];
  const out = [];
  if (num(s.disk_used_pct) >= LIMITS.rootDiskPct) {
    out.push(`Disk is ${s.disk_used_pct}% full (${s.disk_free_mb} MB free). Free space before the database stops writing.`);
  }
  if (num(s.data_disk_used_pct) >= LIMITS.dataDiskPct) {
    out.push(`The database volume is ${s.data_disk_used_pct}% full (${s.data_disk_free_mb} MB free). sqld needs free space about the size of the database (${s.db_size_mb} MB) to recover from a crash. Increase the volume size in DigitalOcean.`);
  }
  const toCompact = num(s.to_compact_mb);
  if (toCompact != null && toCompact > LIMITS.toCompactMb) {
    out.push(`${toCompact} MB of sqld replication logs are waiting to be compacted (normally 0): compaction is failing. Check \`journalctl -u sqld\` for "No space left on device".`);
  }
  const restarts = num(s.sqld_restarts_24h);
  if (restarts != null && restarts > LIMITS.restarts24h) {
    out.push(`sqld restarted ${restarts} times in the last 24 hours (crash loop?). Check \`journalctl -u sqld\`.`);
  }
  const noSpace = num(s.sqld_no_space_24h);
  if (noSpace != null && noSpace > 0) {
    out.push(`sqld logged "No space left on device" ${noSpace} times in the last 24 hours.`);
  }
  if (s.db_up !== true && s.db_up !== 'true') out.push('The database (sqld) does not answer on the VPS.');
  if (ageS(s.updated_at, nowMs) > LIMITS.statusMaxAgeS) {
    out.push(`The status file is older than 30 minutes (last update ${s.updated_at}); the status cron may have stopped.`);
  }
  if (ageS(s.full_backup_last_ok, nowMs) > LIMITS.fullBackupMaxAgeS) {
    out.push(`No full backup for more than 36 hours (last good one: ${s.full_backup_last_ok || 'never'}).`);
  }
  if (ageS(s.accounts_backup_last_ok, nowMs) > LIMITS.accountsBackupMaxAgeS) {
    out.push(`No account backup for more than 3 hours (last good one: ${s.accounts_backup_last_ok || 'never'}).`);
  }
  return out;
}

/** Problem for the outside query test: { ok, ms, error } of the best of the tries. */
export function queryProblem(r) {
  if (!r) return null;
  if (!r.ok) return `A real query (SELECT 1) from GitHub failed: ${r.error ?? 'no answer'}. sqld may be up but stuck; \`systemctl restart sqld\` on the VPS.`;
  if (r.ms > LIMITS.querySlowMs) return `A real query (SELECT 1) from GitHub took ${Math.round(r.ms / 1000)} s. The database is overloaded or stuck.`;
  return null;
}

/**
 * Problem for the outside write test (BEGIN IMMEDIATE + ROLLBACK: takes the write lock, changes
 * nothing). Reads can work while writes hang, when a stuck write transaction keeps the lock.
 */
export function writeProblem(r) {
  if (!r) return null;
  if (!r.ok) return `The database cannot start a write from GitHub: ${r.error ?? 'no answer'}. Reads may still work, but a stuck write is holding the lock, so nothing new is saved and nobody can log in. \`systemctl restart sqld\` on the VPS.`;
  if (r.ms > LIMITS.querySlowMs) return `Starting a write from GitHub took ${Math.round(r.ms / 1000)} s. Another write is holding the lock for a long time.`;
  return null;
}

/** HTTP pipeline URL of a libsql:// or https:// database URL. */
export function pipelineUrl(dbUrl) {
  return `${String(dbUrl).trim().replace(/^libsql:\/\//, 'https://').replace(/\/+$/, '')}/v2/pipeline`;
}
