import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acquireLock, openRun } from '../src/store.js';

const tempDir = () => mkdtempSync(join(tmpdir(), 'store-'));

test('a finished step is not run again', async () => {
  const runsDir = tempDir();
  let calls = 0;
  const work = () => ({ calls: ++calls });
  await openRun(runsDir).step('scout', work);

  const resumed = openRun(runsDir);
  assert.equal(resumed.resumed, true);
  assert.deepEqual(await resumed.step('scout', work), { calls: 1 });
  assert.equal(calls, 1);
});

test('a failed step stays unfinished', async () => {
  const run = openRun(tempDir());
  await assert.rejects(run.step('fix', () => Promise.reject(new Error('boom'))), /boom/);
  assert.equal(await run.step('fix', () => 'done'), 'done');
});

test('a finished run is not resumed, a stopped one is', () => {
  const runsDir = tempDir();
  let hour = 0;
  const now = () => new Date(Date.UTC(2026, 0, 1, hour++));
  const first = openRun(runsDir, { now });
  first.setStatus('stopped');
  assert.equal(openRun(runsDir, { now }).state.runId, first.state.runId);

  first.setStatus('finished');
  const second = openRun(runsDir, { now });
  assert.equal(second.resumed, false);
  assert.notEqual(second.state.runId, first.state.runId);
});

test('resumes after the process is killed in the middle of a step', async () => {
  const runsDir = tempDir();
  const marker = join(runsDir, 'second-step-started');
  const script = `
    import { writeFileSync } from 'node:fs';
    import { openRun } from ${JSON.stringify(new URL('../src/store.js', import.meta.url).href)};
    const run = openRun(${JSON.stringify(runsDir)});
    await run.step('first', () => 'saved before the kill');
    await run.step('second', () => {
      writeFileSync(${JSON.stringify(marker)}, 'x');
      return new Promise(() => setInterval(() => {}, 1000));
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  for (const started = Date.now(); !existsSync(marker); ) {
    assert.ok(child.exitCode === null && Date.now() - started < 30_000, 'child never reached the second step');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  child.kill('SIGKILL');
  await exited;

  const run = openRun(runsDir);
  const ran = [];
  await run.step('first', () => ran.push('first'));
  await run.step('second', () => ran.push('second'));
  assert.deepEqual(ran, ['second']);
  assert.equal(run.state.steps.first, 'saved before the kill');
});

test('refuses a second crew and takes over a dead lock', () => {
  const runsDir = tempDir();
  const release = acquireLock(runsDir);
  assert.throws(() => acquireLock(runsDir), /Another crew is running/);
  release();

  const file = join(runsDir, 'crew.pid.lock');
  writeFileSync(file, 'not-a-pid');
  const releaseAgain = acquireLock(runsDir);
  assert.equal(readFileSync(file, 'utf8'), String(process.pid));
  releaseAgain();
  assert.equal(existsSync(file), false);
});
