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

test('TEST_MAX_UNCOVERED_LINES skips big files with a counted reason and keeps the order below the cap', async () => {
  const { calls, result } = await fakeCrew(tempDir(), {
    coverage: [coverageFile('lib/big.js', 90), coverageFile('lib/huge.js', 400), coverageFile('lib/mid.js', 40), coverageFile('lib/low.js', 12)],
    config: { jobs: ['tests'], maxTestPrs: 5, testMaxUncoveredLines: 50 }
  });
  assert.deepEqual(lines(calls), ['tests lib/mid.js', 'tests lib/low.js']);
  assert.match(read(result.reportFile), /- too many uncovered lines \(cap 50\): 2 \(lib\/huge\.js, lib\/big\.js\)/);
  const none = await fakeCrew(tempDir(), { coverage: [coverageFile('lib/huge.js', 400), coverageFile('lib/mid.js', 40)], config: { jobs: ['tests'], maxTestPrs: 5, testMaxUncoveredLines: 0 } });
  assert.deepEqual(lines(none.calls), ['tests lib/huge.js', 'tests lib/mid.js']);
});

test('the local coverage figure is kept in the step and the report, after a kill and resume of the test job', async () => {
  const runsDir = tempDir();
  const marker = join(runsDir, 'in-publish-local');
  await killedCrew(runsDir, '{ publishTests: async () => { writeFileSync(MARKER, "x"); await hang(); } }', marker);
  const local = { measured: true, percent: 62.5, covered: 5, total: 8 };
  const { result, run } = await fakeCrew(runsDir, {
    coverage: [coverageFile('lib/big.js', 90), coverageFile('lib/mid.js', 40)], config: { jobs: ['tests'] },
    workspace: { publishTests: async ({ path }) => ({ status: 'pull_request', url: `https://github.example/pr/${path}`, tests: 'passed', gate: 'OK', coverage: { main: 41, pr: null }, local }) }
  });
  assert.equal(result.status, 'finished');
  assert.deepEqual(run.state.steps['tdone:' + testBranchFor('lib/big.js').slice(11)].local, local);
  const report = read(result.reportFile);
  assert.match(report, /coverage of lib\/big\.js: 41\.0% on main, not measured on this PR; local: the new test file alone covers 62\.5% of lib\/big\.js \(5 of 8 lines, node's line count, not SonarQube's\)/);
  assert.doesNotMatch(report, /SonarQube[^\n]*local:/);
  const none = renderReport(collectFacts({ runId: 'r', steps: { 'tdone:o': { key: 'o', kind: 'tests', path: 'lib/o.js', status: 'pull_request', url: 'u', tests: 'passed', gate: 'OK', coverage: { main: 1, pr: null }, local: { measured: false } } } }, { stopReason: 's', geminiRequests: 0 }));
  assert.match(none, /local: not measured/);
});

test('skip counts are of distinct files across cycles, and the few-lines count is the latest cycle', () => {
  const skip = (path, reason) => ({ path, reason });
  const cycle = (big) => ({ selected: [], skipped: [skip('lib/huge.js', `too many uncovered lines (${big}, cap 50)`), skip('lib/mid.js', 'an open pull request already changes this file'), skip('lib/held.js', 'another fix in this file is waiting for review'), skip('lib/had.js', 'already has a pull request')], fewLines: 2 });
  const state = {
    runId: 'r', steps: {
      'plan:1': { selected: [], skipped: [{ key: 'k', path: 'src/k.js', reason: 'rule not on the allowlist' }] },
      'plan:2': { selected: [], skipped: [{ key: 'k', path: 'src/k.js', reason: 'rule not on the allowlist' }] },
      'tests-scout:1': cycle(400), 'tests-scout:2': cycle(401), 'tests-scout:3': { ...cycle(400), fewLines: 5 },
      'tdone:a': { key: 'a', kind: 'tests', path: 'lib/had.js', status: 'skipped', reason: 'already has a pull request' }
    }
  };
  const text = renderReport(collectFacts(state, { stopReason: 's', geminiRequests: 0 }));
  assert.match(text, /- too many uncovered lines \(cap 50\): 1 \(lib\/huge\.js\)/);
  assert.match(text, /- an open pull request already changes this file: 1 \(lib\/mid\.js\)/);
  assert.match(text, /- another fix in this file is waiting for review: 1 \(lib\/held\.js\)/);
  assert.match(text, /- already has a pull request: 1 \(lib\/had\.js\)/);
  assert.match(text, /- rule not on the allowlist: 1 \(src\/k\.js\)/);
  assert.match(text, /- too few uncovered lines: 5 files/);

  // An older state: scout steps without skipped or fewLines, a plan step without skipped.
  const old = renderReport(collectFacts({ runId: 'r', steps: { 'tests-scout:1': { selected: [] }, 'plan:1': { selected: [] } } }, { stopReason: 's', geminiRequests: 0 }));
  assert.doesNotMatch(old, /too few uncovered lines/);
  assert.match(old, /## Skipped\n\nNothing\./);
});

test('a failed test run keeps its first error, masked and cut to 300 characters, in the step and the report', async () => {
  const secret = 'ghp_SECRETSECRETSECRETSECRET1234';
  const { result, run } = await fakeCrew(tempDir(), {
    ...only(['tests'], { config: { maxTestPrs: 1 } }),
    scrub: (text) => text.replaceAll(secret, '[masked]'),
    workspace: { verifyTests: async () => ({ passed: false, tests: 'failed', gate: 'not run', reason: 'lib/big.js failed when run alone', detail: `not ok 1 - ${secret} ${'y'.repeat(400)}` }) }
  });
  const step = run.state.steps['tdone:' + testBranchFor('lib/big.js').slice(11)];
  assert.equal(step.status, 'failed');
  assert.ok(step.detail.length <= 300);
  assert.match(step.detail, /^not ok 1 - \[masked\] y/);
  assert.doesNotMatch(JSON.stringify(run.state), new RegExp(secret));
  const report = read(result.reportFile);
  assert.match(report, /failed: tests for lib\/big\.js: lib\/big\.js failed when run alone; first error: not ok 1 - \[masked\]/);
  assert.doesNotMatch(report, new RegExp(secret));
  // An older step without detail renders as before.
  assert.doesNotMatch(renderReport(collectFacts({ runId: 'r', steps: { 'tdone:o': { key: 'o', kind: 'tests', path: 'lib/o.js', status: 'failed', reason: 'old', tests: 'failed', gate: 'not run' } } }, { stopReason: 's', geminiRequests: 0 })), /first error/);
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

test('the quality gate section counts test pull requests apart from fixes, and the Gemini facts say the same', async () => {
  const facts = collectFacts({ runId: 'r', steps: { 'tdone:x': { key: 'x', kind: 'tests', path: 'lib/x.js', status: 'pull_request', tests: 'passed', gate: 'OK' } } }, { stopReason: 'done', geminiRequests: 0 });
  const text = renderReport(facts);
  assert.match(text, /## Quality gate\n\nThe gate ran for 1 of 1 test pull requests: 1 passed, 0 failed\./);
  assert.doesNotMatch(text, /No fix reached/);

  const mixed = collectFacts({ runId: 'r', steps: {
    'done:a': { key: 'a', status: 'pull_request', gate: 'OK' },
    'tdone:x': { key: 'x', kind: 'tests', path: 'lib/x.js', status: 'failed', gate: 'ERROR' },
    'tdone:y': { key: 'y', kind: 'tests', path: 'lib/y.js', status: 'unverified', gate: 'not run' },
    'tdone:z': { key: 'z', kind: 'tests', path: 'lib/z.js', status: 'skipped', reason: 'held' }
  } }, { stopReason: 'done', geminiRequests: 0 });
  const mixedText = renderReport(mixed);
  assert.match(mixedText, /The gate ran for 1 of 1 attempted fixes: 1 passed, 0 failed\./);
  assert.match(mixedText, /The gate ran for 1 of 2 test pull requests: 0 passed, 1 failed\./);

  const none = renderReport(collectFacts({ runId: 'r', steps: {} }, { stopReason: 'done', geminiRequests: 0 }));
  assert.match(none, /No fix or test pull request reached the quality gate\./);

  const seen = [];
  const { result } = await fakeCrew(tempDir(), {
    ...only(['tests'], { config: { maxTestPrs: 1 } }),
    turns: Array(20).fill((request) => { seen.push(JSON.stringify(request)); return { content: 'Summary.' }; })
  });
  assert.ok(seen.some((request) => request.includes('The gate ran for 1 of 1 test pull requests: 1 passed')), 'Gemini was given the test gate count');
  assert.match(read(result.reportFile), /The gate ran for 1 of 1 test pull requests: 1 passed/);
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
