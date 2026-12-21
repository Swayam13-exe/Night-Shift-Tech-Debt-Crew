import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { coverageFile, fakeCrew, issue } from './fake-crew.js';

const tempDir = () => mkdtempSync(join(tmpdir(), 'rescan-'));
const read = (file) => readFileSync(file, 'utf8');
const lines = (calls) => (existsSync(calls) ? read(calls).trim().split('\n').filter(Boolean) : []);
const count = (text, pattern) => text.split('\n').filter((line) => pattern.test(line)).length;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START = Date.parse('2026-01-01T00:00:00Z');
const MINUTE = 60_000;

/** A fake clock: sleeping only moves the time on. */
function clock(start = START) {
  let time = start;
  const slept = [];
  return { slept, at: () => (time - START) / MINUTE, now: () => time, sleep: async (ms) => { slept.push(ms); time += ms; } };
}
const total = (slept) => slept.reduce((sum, ms) => sum + ms, 0) / MINUTE;

test('with rescans off an empty cycle ends the run without waiting', async () => {
  const time = clock();
  const { result } = await fakeCrew(tempDir(), { issues: [], ...time });
  assert.equal(result.stopReason, 'no eligible issues are left');
  assert.deepEqual(time.slept, []);
});

test('an empty cycle waits, scans again and picks up a new finding', async () => {
  const time = clock();
  let scans = 0;
  const { result, calls, journal, run } = await fakeCrew(tempDir(), {
    ...time, config: { rescanMinutes: 20, maxCycles: 1 },
    sonar: { openIssues: async () => { scans += 1; return scans < 3 ? [] : [issue('a', 'src/a.js')]; } },
    workspace: { snapshot: () => ({ files: ['src/a.js'], readFile: () => '' }) }
  });
  assert.deepEqual(lines(calls), ['fix a'], 'the two empty cycles did not count toward MAX_CYCLES');
  assert.equal(result.stopReason, 'the limit of 1 cycles was reached');
  assert.equal(scans, 3);
  assert.equal(total(time.slept), 40);
  assert.equal(run.state.idleCycles, 2);
  assert.equal(run.state.wait, undefined);
  const timeline = read(journal.timelineFile);
  assert.match(timeline, /waiting until 2026-01-01T00:20:00\.000Z to scan again/);
  assert.match(timeline, /waiting until 2026-01-01T00:40:00\.000Z to scan again/);
});

test('the deadline cuts a wait short and ends the run', async () => {
  const time = clock();
  const { result } = await fakeCrew(tempDir(), { issues: [], ...time, config: { rescanMinutes: 45 } });
  assert.equal(result.stopReason, 'the time limit of 1 hours was reached');
  assert.equal(time.at(), 60);
  assert.equal(total(time.slept), 60);
});

test('finished attempts, verified or failed, are not repeated after a rescan', async () => {
  const time = clock();
  const { calls, result, run } = await fakeCrew(tempDir(), {
    ...time, config: { jobs: ['fix', 'tests'], rescanMinutes: 30 },
    issues: [issue('a', 'src/a.js'), issue('b', 'src/b.js')],
    coverage: [coverageFile('lib/big.js', 90), coverageFile('lib/mid.js', 40)],
    workspace: {
      verify: async ({ issue: item }) => (item.key === 'b' ? { passed: false, tests: 'failed', gate: 'not run', reason: 'broke' } : { passed: true, tests: 'passed', gate: 'OK' }),
      verifyTests: async ({ path }) => (path === 'lib/mid.js' ? { passed: false, tests: 'failed', gate: 'not run', reason: 'broke' } : { passed: true, tests: 'passed', gate: 'not run' })
    }
  });
  assert.deepEqual(lines(calls), ['fix a', 'fix b', 'tests lib/big.js', 'tests lib/mid.js']);
  assert.equal(result.stopReason, 'the time limit of 1 hours was reached');
  assert.ok(run.state.idleCycles >= 2);
});

test('a file held by an open pull request is taken once that pull request is closed, and the report follows', async () => {
  const time = clock();
  let reads = 0;
  const { calls, run, result, journal } = await fakeCrew(tempDir(), {
    ...time, config: { jobs: ['tests'], rescanMinutes: 20 },
    coverage: [coverageFile('lib/big.js', 90)],
    github: { openPullRequestFiles: async () => { reads += 1; return reads < 3 ? [{ number: 1, url: 'u', files: ['lib/big.js'] }] : []; } }
  });
  assert.deepEqual(lines(calls), ['tests lib/big.js']);
  assert.equal(Object.values(run.state.steps).some((step) => step?.status === 'skipped'), false);
  assert.doesNotMatch(read(result.reportFile), /an open pull request already changes this file/);
  assert.equal(count(read(journal.timelineFile), /Skipped lib\/big\.js/), 1);
});

test('a fix hold is worked out again each cycle, costs no planner request, and ends when the fix pull request closes', async () => {
  const issues = [issue('a', 'src/a.js'), issue('a2', 'src/a.js')];
  const url = 'https://github.example/pr/a';
  for (const closes of [false, true]) {
    const time = clock();
    let asked = 0;
    const planner = () => { asked += 1; return { content: '{"veto":[]}' }; };
    const { calls, run, result } = await fakeCrew(tempDir(), {
      ...time, issues, config: { rescanMinutes: 20 }, turns: Array(20).fill(planner),
      github: { openPullRequestFiles: async () => (closes && time.at() >= 20 ? [] : [{ number: 1, url, files: ['src/a.js'] }]) }
    });
    assert.deepEqual(lines(calls), closes ? ['fix a', 'fix a2'] : ['fix a']);
    // One veto, one summary; the second veto only once the hold ended.
    assert.equal(asked, closes ? 3 : 2);
    assert.equal(run.state.steps['done:a2']?.status, closes ? 'pull_request' : undefined);
    if (!closes) assert.match(read(result.reportFile), /another fix in this file is waiting for review: 1 \(src\/a\.js\)/);
  }
});

test('report.md is written after each cycle as interim, and the last one is not', async () => {
  const time = clock();
  const seen = [];
  let dir;
  const runsDir = tempDir();
  const { result } = await fakeCrew(runsDir, {
    now: time.now,
    config: { rescanMinutes: 30 },
    sleep: async (ms) => {
      const [name] = (await import('node:fs')).readdirSync(runsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      dir = join(runsDir, name);
      seen.push(read(join(dir, 'report.md')));
      await time.sleep(ms);
    }
  });
  assert.match(seen[0], /^# Night crew report, run \S+ \(interim, run still going\)/);
  assert.match(seen[0], /Interim, run still going\. Verified fixes: 2\./);
  assert.doesNotMatch(read(result.reportFile), /interim|run still going/i);
  assert.match(read(result.reportFile), /Ended because the time limit/);
});

/** Runs a crew with a clock that hangs in its first sleep, and kills it there. */
async function killedInWait(runsDir, marker) {
  const script = `
    import { writeFileSync } from 'node:fs';
    import { fakeCrew } from ${JSON.stringify(new URL('./fake-crew.js', import.meta.url).href)};
    await fakeCrew(${JSON.stringify(runsDir)}, {
      config: { rescanMinutes: 30 }, now: () => ${START},
      sleep: () => { writeFileSync(${JSON.stringify(marker)}, 'x'); return new Promise(() => setInterval(() => {}, 1000)); }
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try {
    for (const started = Date.now(); !existsSync(marker) && child.exitCode === null; ) {
      assert.ok(Date.now() - started < 30_000, 'never reached the wait');
      await pause(25);
    }
    assert.ok(existsSync(marker), 'the child ended before the wait');
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
}

test('a run killed during a wait sleeps only what is left, once, and repeats nothing', async () => {
  for (const [restart, left] of [[10, 20], [45, 0]]) {
    const runsDir = tempDir();
    await killedInWait(runsDir, join(runsDir, 'in-wait'));
    const time = clock(START + restart * MINUTE);
    const scans = [];
    const { calls, journal } = await fakeCrew(runsDir, {
      ...time, config: { rescanMinutes: 30, maxCycles: 1 },
      sonar: { openIssues: async () => { scans.push(time.at()); return [issue('a', 'src/a.js'), issue('n', 'src/n.js')]; } },
      workspace: { snapshot: () => ({ files: ['src/a.js', 'src/n.js'], readFile: () => '' }) }
    });
    // The killed run used up its one counted cycle, so the resumed one ends without scanning or waiting again.
    assert.deepEqual(lines(calls), ['fix a', 'fix b']);
    assert.deepEqual(scans, []);
    assert.deepEqual(time.slept, []);
    assert.equal(count(read(journal.timelineFile), /Resuming run/), 1);

    const againDir = tempDir();
    await killedInWait(againDir, join(againDir, 'in-wait'));
    const later = clock(START + restart * MINUTE);
    const seen = [];
    const again = await fakeCrew(againDir, {
      ...later, config: { rescanMinutes: 30, maxCycles: 2 },
      sonar: { openIssues: async () => { seen.push(later.at()); return [issue('a', 'src/a.js'), issue('n', 'src/n.js')]; } },
      workspace: { snapshot: () => ({ files: ['src/a.js', 'src/n.js'], readFile: () => '' }) }
    });
    assert.equal(total(later.slept), left);
    assert.equal(seen[0], restart + left, 'no early rescan');
    assert.deepEqual(lines(again.calls), ['fix a', 'fix b', 'fix n'], 'a and b are not repeated');
  }
});
