/**
 * Hourly VPS check (run by .github/workflows/vps-health.yml, no npm install needed): reads the
 * VPS status file, runs one real query and one empty write (takes the write lock, changes nothing)
 * against the database, then writes `count` and `report`
 * to $GITHUB_OUTPUT (or prints them).
 *
 *   TURSO_DATABASE_URL=... TURSO_AUTH_TOKEN=... node scripts/vps_health.mjs
 */
import fs from 'node:fs';
import { pipelineUrl, queryProblem, statusProblems, writeProblem } from './lib/vps_health.mjs';

const STATUS_URL = process.env.VPS_STATUS_URL || 'https://db.hyroxresultsapi.com/vps-status.json';

async function readStatus() {
  try {
    const r = await fetch(STATUS_URL, { signal: AbortSignal.timeout(20_000) });
    if (!r.ok) return null;
    const s = await r.json();
    console.log(JSON.stringify(s, null, 2));
    return s;
  } catch {
    return null;
  }
}

async function timedQuery(sqls) {
  const t0 = Date.now();
  try {
    const r = await fetch(pipelineUrl(process.env.TURSO_DATABASE_URL), {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.TURSO_AUTH_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: [...sqls.map((sql) => ({ type: 'execute', stmt: { sql } })), { type: 'close' }],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const ms = Date.now() - t0;
    if (!r.ok) return { ok: false, ms, error: `HTTP ${r.status}` };
    const body = await r.json();
    const bad = (body?.results ?? []).slice(0, sqls.length).find((x) => x?.type !== 'ok');
    if (bad || (body?.results?.length ?? 0) < sqls.length) return { ok: false, ms, error: 'query error' };
    return { ok: true, ms };
  } catch (err) {
    return { ok: false, ms: Date.now() - t0, error: err?.name === 'TimeoutError' ? 'no answer within 30 s' : String(err?.message ?? err) };
  }
}

const problems = statusProblems(await readStatus());

if (process.env.TURSO_DATABASE_URL && process.env.TURSO_AUTH_TOKEN) {
  const SELECT = ['SELECT 1'];
  const WRITE = ['BEGIN IMMEDIATE', 'ROLLBACK']; // takes the write lock, changes nothing
  for (const [label, sqls, toProblem] of [
    ['SELECT 1', SELECT, queryProblem],
    ['Empty write', WRITE, writeProblem],
  ]) {
    // Two tries a minute apart, so one slow moment does not open an issue.
    let best = await timedQuery(sqls);
    if (!best.ok || best.ms > 10_000) {
      await new Promise((r) => setTimeout(r, 60_000));
      const again = await timedQuery(sqls);
      if (again.ok && (!best.ok || again.ms < best.ms)) best = again;
    }
    console.log(`${label} from GitHub: ${best.ok ? `${best.ms} ms` : `failed (${best.error})`}`);
    const p = toProblem(best);
    if (p) problems.push(p);
  }
} else {
  console.log('No database credentials: skipped the query and write tests.');
}

const report = [
  `VPS check on ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC:`,
  '',
  ...problems.map((p) => `- ${p}`),
  '',
  `Status file: ${STATUS_URL}`,
].join('\n');

if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `count=${problems.length}\nreport<<EOF\n${report}\nEOF\n`);
}
console.log(report);
