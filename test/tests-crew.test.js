import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectFacts, renderReport } from '../src/report.js';
import { testBranchFor } from '../src/select.js';
import { coverageFile, fakeCrew } from './fake-crew.js';

const tempDir = () => mkdtempSync(join(tmpdir(), 'tests-crew-'));
const read = (file) => readFileSync(file, 'utf8');
const count = (text, pattern) => text.split('\n').filter((line) => pattern.test(line)).length;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const FILES = [coverageFile('lib/big.js', 90), coverageFile('lib/mid.js', 40), coverageFile('lib/small.js', 9), coverageFile('lib/low.js', 12)];
const only = (jobs, { config = {}, ...extra } = {}) => ({ coverage: FILES, ...extra, config: { jobs, ...config } });
const lines = (calls) => (existsSync(calls) ? read(calls).trim().split('\n').filter(Boolean) : []);

test('JOBS=tests runs no fix steps and no Gemini request, and ranks by uncovered lines', async () => {
  const { result, calls, run } = await fakeCrew(tempDir(), only(['tests'], { config: { maxTestPrs: 5 } }));
  assert.deepEqual(lines(calls), ['tests lib/big.js', 'tests lib/mid.js', 'tests lib/low.js']);
  assert.equal(result.stopReason, 'no job has work left');
  assert.equal(Object.keys(run.state.steps).some((key) => /^(scout|plan|veto|fix|done):/.test(key)), false);
  assert.match(read(result.reportFile), /Tests added/);
  assert.match(read(result.reportFile), /too few uncovered lines: 1 files/);
});

test('JOBS=fix runs no tests job', async () => {
  let asked = 0;
  const { calls, run } = await fakeCrew(tempDir(), { ...only(['fix']), sonar: { coverageFiles: async () => { asked += 1; return FILES; } } });
  assert.equal(asked, 0);
  assert.deepEqual(lines(calls), ['fix a', 'fix b']);
  assert.equal(Object.keys(run.state.steps).some((key) => key.startsWith('tests')), false);
});

test('fix runs first in a cycle, then tests; the end reason names the jobs', async () => {
  const { calls, result } = await fakeCrew(tempDir(), only(['tests', 'fix'], { config: { maxTestPrs: 1 } }));
  assert.deepEqual(lines(calls), ['fix a', 'fix b', 'tests lib/big.js']);
  assert.match(result.stopReason, /the limit of 1 verified test pull requests was reached/);
});

test('each job has its own limit, and tdone: steps never count as fixes', async () => {
  const both = await fakeCrew(tempDir(), only(['fix', 'tests'], { config: { maxFixes: 1, maxTestPrs: 1 } }));
  assert.deepEqual(lines(both.calls), ['fix a', 'tests lib/big.js']);
  assert.match(both.result.stopReason, /limit of 1 verified fixes was reached; the limit of 1 verified test pull requests was reached/);
  assert.match(read(both.result.reportFile), /Verified fixes: 1\. Attempts: 2\. Verified test pull requests: 1\./);

  // Test pull requests recorded first must leave MAX_FIXES untouched.
  const runsDir = tempDir();
  const first = await fakeCrew(runsDir, only(['tests'], { config: { maxTestPrs: 2 } }));
  assert.equal(first.run.state.steps['tdone:' + testBranchFor('lib/big.js').slice(11)].status, 'pull_request');
  const none = await fakeCrew(tempDir(), only(['fix'], { config: { maxFixes: 1 } }));
  assert.match(none.result.stopReason, /limit of 1 verified fixes/);
});

test('MAX_TEST_PRS=0 means no test pull requests', async () => {
  const { calls, result } = await fakeCrew(tempDir(), only(['tests'], { config: { maxTestPrs: 0 } }));
  assert.deepEqual(lines(calls), []);
  assert.match(result.stopReason, /MAX_TEST_PRS is 0/);
});

test('MAX_ATTEMPTS counts both job types', async () => {
  const { calls, result } = await fakeCrew(tempDir(), only(['fix', 'tests'], { config: { maxFixes: 5, maxTestPrs: 5, maxAttempts: 3 } }));
  assert.deepEqual(lines(calls), ['fix a', 'fix b', 'tests lib/big.js']);
  assert.match(result.stopReason, /limit of 3 attempts was reached \(2 verified fixes, 1 verified test pull requests\)/);
});

test('skips a file with a pull request, held by a fix, or changed by an open pull request, and logs each', async () => {
  const branch = testBranchFor('lib/big.js');
  const { calls, journal, run } = await fakeCrew(tempDir(), {
    ...only(['tests'], { config: { maxTestPrs: 5 } }),
    github: {
      findPullRequest: async (name) => (name === branch ? 'https://github.example/pr/old' : undefined),
      openPullRequestFiles: async () => [{ number: 3, url: 'u', files: ['lib/mid.js'] }]
    }
  });
  assert.deepEqual(lines(calls), ['tests lib/low.js']);
  const timeline = read(journal.timelineFile);
  assert.equal(count(timeline, /Skipped lib\/big\.js \(tests job\): already has a pull request/), 1);
  assert.equal(count(timeline, /Skipped lib\/mid\.js \(tests job\): an open pull request already changes this file/), 1);
  assert.deepEqual(Object.keys(run.state.steps).filter((key) => run.state.steps[key]?.status === 'skipped'), [`tdone:${branch.slice(11)}`]);

  const held = await fakeCrew(tempDir(), {
    ...only(['fix', 'tests'], { config: { maxTestPrs: 5 } }),
    coverage: [coverageFile('src/a.js', 50), coverageFile('lib/low.js', 12)]
  });
  assert.deepEqual(lines(held.calls), ['fix a', 'fix b', 'tests lib/low.js']);
  assert.match(read(held.journal.timelineFile), /Skipped src\/a\.js \(tests job\): another fix in this file is waiting for review/);
});

test('an unreadable open pull request list means the tests job takes nothing', async () => {
  const { calls, journal } = await fakeCrew(tempDir(), {
    ...only(['tests']), github: { openPullRequestFiles: async () => { throw new Error('GitHub answered 500'); } }
  });
  assert.deepEqual(lines(calls), []);
  assert.match(read(journal.timelineFile), /Could not read the open pull requests/);
});

test('rejected or failing tests are failed attempts, not test pull requests', async () => {
  const { result, run } = await fakeCrew(tempDir(), {
    ...only(['tests'], { config: { maxTestPrs: 1 } }),
    workspace: { verifyTests: async () => ({ passed: false, rejected: true, tests: 'not run', gate: 'not run', reason: 'the worker changed a file outside test/: lib/x.js' }) }
  });
  assert.equal(run.state.steps['tdone:' + testBranchFor('lib/big.js').slice(11)].status, 'failed');
  assert.match(read(result.reportFile), /failed: tests for lib\/big\.js: the worker changed a file outside test\//);
  assert.doesNotMatch(result.stopReason, /verified test pull requests was reached/);
});

// ---- kill and resume ----

async function killedCrew(runsDir, workspaceSource, marker) {
  const script = `
    import { writeFileSync } from 'node:fs';
    import { coverageFile, fakeCrew } from ${JSON.stringify(new URL('./fake-crew.js', import.meta.url).href)};
    const hang = () => new Promise(() => setInterval(() => {}, 1000));
    await fakeCrew(${JSON.stringify(runsDir)}, {
      coverage: [coverageFile('lib/big.js', 90), coverageFile('lib/mid.js', 40)],
      config: { jobs: ['tests'] }, workspace: ${workspaceSource}
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script.replaceAll('MARKER', JSON.stringify(marker))], { stdio: 'ignore' });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  for (const started = Date.now(); !existsSync(marker) && child.exitCode === null; ) {
    assert.ok(Date.now() - started < 30_000, 'never reached the kill point');
    await pause(25);
  }
  assert.ok(existsSync(marker), 'the child ended before the kill point');
  child.kill('SIGKILL');
  await exited;
}

const resumedRun = (runsDir) => fakeCrew(runsDir, { coverage: [coverageFile('lib/big.js', 90), coverageFile('lib/mid.js', 40)], config: { jobs: ['tests'] } });

test('a kill during Tirion runs the tests for that file again, and nothing else twice', async () => {
  const runsDir = tempDir();
  const marker = join(runsDir, 'in-tirion');
  await killedCrew(runsDir, '{ writeTests: async () => { writeFileSync(MARKER, "x"); await hang(); } }', marker);
  const { result, journal, calls } = await resumedRun(runsDir);
  assert.equal(result.status, 'finished');
  assert.deepEqual(lines(calls), ['tests lib/big.js', 'tests lib/mid.js']);
  const timeline = read(journal.timelineFile);
  assert.equal(count(timeline, /Handing tests for lib\/big\.js/), 2, 'big was really started again');
  assert.equal(count(timeline, /Handing tests for lib\/mid\.js/), 1);
  assert.equal(count(timeline, /Cycle 1: tests scout already done, skipped \(resumed\)/), 1);
  assert.equal(count(timeline, /Resuming run .* steps already saved/), 1);
});

test('a kill after the commit verifies without writing the tests again', async () => {
  const runsDir = tempDir();
  const marker = join(runsDir, 'after-commit');
  await killedCrew(runsDir, '{ verifyTests: async () => { writeFileSync(MARKER, "x"); await hang(); } }', marker);
  const { result, journal, calls } = await resumedRun(runsDir);
  assert.equal(result.status, 'finished');
  // The killed child wrote big once; the resumed run must only add mid.
  assert.deepEqual(lines(calls), ['tests lib/big.js', 'tests lib/mid.js']);
  const timeline = read(journal.timelineFile);
  assert.equal(count(timeline, /Test job: tests for lib\/big\.js \(.*\) already done, skipped \(resumed\)/), 1);
  assert.match(read(result.reportFile), /lib\/big\.js: https:\/\/github\.example\/pr\/tests-lib\/big\.js/);
});

test('a kill during the pull request wait resumes without writing the tests again', async () => {
  const runsDir = tempDir();
  const marker = join(runsDir, 'in-publish');
  await killedCrew(runsDir, '{ publishTests: async () => { writeFileSync(MARKER, "x"); await hang(); } }', marker);
  const { result, journal, calls, run } = await resumedRun(runsDir);
  assert.equal(result.status, 'finished');
  assert.deepEqual(lines(calls), ['tests lib/big.js', 'tests lib/mid.js'], 'big was written once, by the killed run');
  assert.equal(run.state.status, 'finished');
  const timeline = read(journal.timelineFile);
  assert.equal(count(timeline, /Test job: tests for lib\/big\.js \(.*\) already done, skipped \(resumed\)/), 1);
  assert.equal(count(timeline, /Test job: lib\/big\.js: tests passed/), 1);
});

// ---- the report ----

test('the report lists tests added with coverage, and moves issues that have a pull request to Skipped', async () => {
  const { result } = await fakeCrew(tempDir(), {
    ...only(['fix', 'tests'], { config: { maxFixes: 1, maxTestPrs: 1 } }),
    github: { findPullRequest: async (branch) => (branch === 'crew/b' ? 'https://github.example/pr/b' : undefined) }
  });
  const report = read(result.reportFile);
  assert.match(report, /## Tests added\n\n- lib\/big\.js: https:\/\/github\.example\/pr\/tests-lib\/big\.js \(coverage of lib\/big\.js: 41\.0% on main, 78\.5% on this PR\)/);
  assert.match(report, /already has a pull request: 1 \(src\/b\.js\)/);
  assert.doesNotMatch(report, /Approved but not attempted\n\n- javascript:S1128 in src\/b\.js/);
});

test('report facts keep tests out of the fix lists and write "not measured" without numbers', () => {
  const state = {
    runId: 'r', steps: {
      'tdone:x': { key: 'x', kind: 'tests', path: 'lib/x.js', status: 'pull_request', url: 'u', tests: 'passed', gate: 'OK', coverage: { main: 41, pr: null } },
      'plan:1': { selected: [{ key: 'k', rule: 'r', path: 'src/k.js' }], skipped: [] }
    }
  };
  const facts = collectFacts(state, { stopReason: 'done', geminiRequests: 0, alreadyHavePr: new Set(['k']) });
  assert.deepEqual([facts.opened.length, facts.testsAdded.length, facts.waiting.length], [0, 1, 0]);
  const report = renderReport(facts);
  assert.match(report, /coverage of lib\/x\.js: 41\.0% on main, not measured on this PR/);
  assert.match(report, /already has a pull request: 1 \(src\/k\.js\)/);
});
