/**
 * Hourly VPS check (run by .github/workflows/vps-health.yml, no npm install needed): reads the
 * VPS status file and runs one real query against the database, then writes `count` and `report`
 * to $GITHUB_OUTPUT (or prints them).
 *
 *   TURSO_DATABASE_URL=... TURSO_AUTH_TOKEN=... node scripts/vps_health.mjs
 */
import fs from 'node:fs';
import { pipelineUrl, queryProblem, statusProblems } from './lib/vps_health.mjs';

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

async function timedQuery() {
  const t0 = Date.now();
  try {
    const r = await fetch(pipelineUrl(process.env.TURSO_DATABASE_URL), {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.TURSO_AUTH_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requests: [{ type: 'execute', stmt: { sql: 'SELECT 1' } }, { type: 'close' }] }),
      signal: AbortSignal.timeout(30_000),
    });
    const ms = Date.now() - t0;
    if (!r.ok) return { ok: false, ms, error: `HTTP ${r.status}` };
    const body = await r.json();
    if (body?.results?.[0]?.type !== 'ok') return { ok: false, ms, error: 'query error' };
    return { ok: true, ms };
  } catch (err) {
    return { ok: false, ms: Date.now() - t0, error: err?.name === 'TimeoutError' ? 'no answer within 30 s' : String(err?.message ?? err) };
  }
}

const problems = statusProblems(await readStatus());

if (process.env.TURSO_DATABASE_URL && process.env.TURSO_AUTH_TOKEN) {
  // Two tries a minute apart, so one slow moment does not open an issue.
  let best = await timedQuery();
  if (!best.ok || best.ms > 10_000) {
    await new Promise((r) => setTimeout(r, 60_000));
    const again = await timedQuery();
    if (again.ok && (!best.ok || again.ms < best.ms)) best = again;
  }
  console.log(`SELECT 1 from GitHub: ${best.ok ? `${best.ms} ms` : `failed (${best.error})`}`);
  const p = queryProblem(best);
  if (p) problems.push(p);
} else {
  console.log('No database credentials: skipped the query test.');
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
