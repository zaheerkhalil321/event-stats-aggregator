import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'child_process';
import fs from 'fs';

function parseYamlWithRuby(filePath) {
  const cmd = `ruby -e 'require "yaml"; require "json"; puts JSON.generate(YAML.load_file("${filePath}"))'`;
  const output = execSync(cmd, { encoding: 'utf8' });
  return JSON.parse(output);
}

describe('GitHub Actions Workflow Architecture & Integrity', () => {
  it('TC24: live-sync.yml is valid YAML and parses without error', () => {
    assert.doesNotThrow(() => {
      const doc = parseYamlWithRuby('.github/workflows/live-sync.yml');
      assert.strictEqual(doc.name, '⚡ Live Weekend Sync');
    });
  });

  it('TC25: live-sync.yml contains concurrency lock to prevent overlapping runs', () => {
    const doc = parseYamlWithRuby('.github/workflows/live-sync.yml');
    assert.ok(doc.concurrency, 'Workflow must have a concurrency block');
    assert.strictEqual(doc.concurrency.group, 'live-weekend-sync');
    assert.strictEqual(doc.concurrency['cancel-in-progress'], false);
  });

  it('TC26: live-sync.yml gatekeeper step executes before install steps', () => {
    const doc = parseYamlWithRuby('.github/workflows/live-sync.yml');
    // The plan job checks the gatekeeper first; the lanes only start when it found a race.
    const steps = doc.jobs.plan.steps;
    assert.strictEqual(doc.jobs['live-sync'].needs, 'plan');
    assert.strictEqual(doc.jobs['live-sync'].if, "needs.plan.outputs.active == 'true'");
    assert.match(String(doc.jobs['live-sync'].strategy.matrix), /fromJSON\(needs\.plan\.outputs\.matrix\)/);
    
    const gatekeeperIndex = steps.findIndex(s => s.id === 'gatekeeper');
    assert.ok(gatekeeperIndex !== -1, 'Gatekeeper step with id: gatekeeper must exist');

    // Subsequent heavy steps must check gatekeeper output
    const downstreamSteps = steps.slice(gatekeeperIndex + 1);
    for (const s of downstreamSteps) {
      assert.strictEqual(
        s.if,
        "steps.gatekeeper.outputs.active == 'true'",
        `Step "${s.name}" must be guarded by gatekeeper active check`
      );
    }
  });

  it('TC27: pipeline.yml is valid YAML and parses without error', () => {
    assert.doesNotThrow(() => {
      const doc = parseYamlWithRuby('.github/workflows/pipeline.yml');
      assert.strictEqual(doc.name, '🚀 Event Data Pipeline (Deep Monday Sync)');
    });
  });

  it('TC28: Checkpoint scripts exist and are readable on disk', () => {
    assert.ok(fs.existsSync('check_active_today.mjs'));
    assert.ok(fs.existsSync('sync_live.mjs'));
    assert.ok(fs.existsSync('sync_events.mjs'));
  });

  it('TC29: verify-counts.yml is valid YAML and includes nightly race_division_counts rebuild', () => {
    const doc = parseYamlWithRuby('.github/workflows/verify-counts.yml');
    assert.strictEqual(doc.name, '🔎 Verify race counts');
    const step = doc.jobs.verify.steps.find((s) => String(s.run ?? '').includes('rebuild_race_division_counts.mjs'));
    assert.ok(step, 'verify-counts.yml must run scripts/rebuild_race_division_counts.mjs');
    assert.strictEqual(step['continue-on-error'], true);
  });

  it('TC30: sync-course-maps.yml is valid YAML and runs scripts/sync_course_maps.mjs', () => {
    const doc = parseYamlWithRuby('.github/workflows/sync-course-maps.yml');
    assert.strictEqual(doc.name, '🗺️ Sync Course Maps to R2');
    const step = doc.jobs['sync-maps'].steps.find((s) => String(s.run ?? '').includes('sync_course_maps.mjs'));
    assert.ok(step, 'sync-course-maps.yml must run scripts/sync_course_maps.mjs');
  });

  it('verify-history.yml reads past seasons from saved counts within a time budget', () => {
    const doc = parseYamlWithRuby('.github/workflows/verify-history.yml');
    assert.strictEqual(doc.concurrency.group, 'verify-counts');
    assert.ok(doc.jobs.verify['timeout-minutes'] <= 180);
    const step = doc.jobs.verify.steps.find((s) => s.id === 'verify');
    assert.match(step.run, /--refresh-saved --limit/);
    assert.match(step.run, /--from-saved/);
    assert.ok(Number(step.env.BUDGET_MIN) + 60 < doc.jobs.verify['timeout-minutes'], 'a season started at the end of the budget must still finish');
  });

  it('verify-counts.yml keeps the site counts of the races it checks', () => {
    const doc = parseYamlWithRuby('.github/workflows/verify-counts.yml');
    const step = doc.jobs.verify.steps.find((s) => s.id === 'verify');
    assert.match(step.run, /--save-site-counts/);
  });

  it('verify-counts.yml checks the race list and raises the data-check issue for it', () => {
    const doc = parseYamlWithRuby('.github/workflows/verify-counts.yml');
    const steps = doc.jobs.verify.steps;
    const races = steps.find((s) => s.id === 'races');
    assert.match(races.run, /check_race_list\.mjs/);
    const open = steps.find((s) => String(s.name).startsWith('Open or update the data-check issue'));
    assert.match(open.if, /steps\.races\.outputs\.exit_code == '2'/);
  });
});
