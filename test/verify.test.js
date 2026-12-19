import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { git } from '../src/git.js';
import { run, taskkillPath } from '../src/proc.js';
import { createGitHubClient, publishFix } from '../src/publish.js';
import { rankIssues } from '../src/rank.js';
import { looksLikeTmpRace } from '../src/testresults.js';
import { SWAP_REASON, swapsNumberGlobals, verifyFix } from '../src/verify.js';

const raw = { key: 'k1', rule: 'javascript:S1128', component: 'p:src/a.js', message: 'unused', type: 'CODE_SMELL', severity: 'MINOR', effort: '1min' };
const baseline = rankIssues([raw]);
const config = { targetTestCommand: 'node --version', fixTimeoutSeconds: 60, sonarHostUrl: 'https://sonar.example', sonarProjectKey: 'p', sonarToken: 'fake' };

async function verify({ command = config.targetTestCommand, testBaseline, run: runner, testEnv, cleanup } = {}) {
  const worktree = mkdtempSync(join(tmpdir(), 'verify-'));
  await git(worktree, ['init', '--quiet']);
  writeFileSync(join(worktree, 'tracked.txt'), 'x');
  await git(worktree, ['add', '.']);
  await git(worktree, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '--quiet', '-m', 'start']);
  return verifyFix({
    worktree, env: process.env,
    config: { ...config, targetTestCommand: command, targetTestEnv: testEnv },
    testBaseline, cleanup,
    ...(runner ? { run: runner } : {})
  });
}

const failing = (...names) => ({ ok: false, timedOut: false, stdout: names.map((name) => `✖ ${name} (1ms)`).join('\n'), stderr: '' });

test('a fix passes with the baseline failures but not with a new one', async () => {
  const same = await verify({ testBaseline: ['test/unit/auth.test.js'], run: async () => failing('test/unit/auth.test.js') });
  assert.deepEqual([same.passed, same.tests], [true, 'passed']);
  const added = await verify({ testBaseline: ['old'], run: async () => failing('old', 'fresh') });
  assert.deepEqual([added.passed, added.tests], [false, 'failed']);
  assert.match(added.reason, /beyond the baseline: fresh/);
  const unnamed = await verify({ testBaseline: ['old'], run: async () => ({ ok: false, stdout: 'boom', stderr: '' }) });
  assert.equal(unnamed.tests, 'failed');
});

test('repeats a run that fails on the tmp race once, and sets the test environment only for it', async () => {
  const seen = [];
  const run = async (command, args, options) => {
    seen.push(options.env);
    return seen.length === 1 ? { ok: false, stdout: '✖ racy (1ms)\nENOENT tmp-7', stderr: '' } : { ok: true, stdout: '', stderr: '' };
  };
  const result = await verify({ run, testEnv: { GIT_CONFIG_COUNT: '1' } });
  assert.equal(result.passed, true);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].GIT_CONFIG_COUNT, '1');
  assert.equal(process.env.GIT_CONFIG_COUNT, undefined);
  const stays = await verify({ run: async () => ({ ok: false, stdout: '✖ racy (1ms)\ntmp-7', stderr: '' }) });
  assert.equal(stays.tests, 'failed');
});

test('the repeat on the tmp race absorbs test/unit/tmp-6 only once the debris of the first run is gone', async () => {
  assert.ok(looksLikeTmpRace('✖ test/unit/tmp-6 (1ms)'));
  assert.ok(!looksLikeTmpRace('✖ test/unit/tmp-six (1ms)'));
  // test/unit/tmp-6 is left behind by the first run, so a repeat on top of it fails the same way.
  const make = () => {
    const state = { debris: false, runs: 0 };
    const runner = async () => {
      state.runs += 1;
      if (state.runs === 1) state.debris = true;
      return state.debris ? failing('test/unit/tmp-6') : { ok: true, stdout: '', stderr: '' };
    };
    return { state, runner, cleanup: async () => { state.debris = false; } };
  };
  const stuck = make();
  const without = await verify({ run: stuck.runner, testBaseline: [] });
  assert.equal(without.tests, 'failed');
  assert.match(without.reason, /beyond the baseline: test\/unit\/tmp-6/);
  assert.equal(stuck.state.runs, 2);

  const cleared = make();
  const withClean = await verify({ run: cleared.runner, testBaseline: [], cleanup: cleared.cleanup });
  assert.equal(withClean.passed, true);
  assert.equal(cleared.state.runs, 2);
});

test('passes locally with the tests alone, and leaves the gate to the pull request', async () => {
  const result = await verify();
  assert.deepEqual([result.passed, result.tests, result.gate], [true, 'passed', 'not run']);
  assert.equal(result.summary, 'no new failures (0 known failing on the clean base)');
});

test('reports the first check that fails', async () => {
  const failedTests = await verify({ command: 'node -e "process.exit(1)"' });
  assert.deepEqual([failedTests.passed, failedTests.tests, failedTests.gate], [false, 'failed', 'not run']);
  assert.match((await verify({ command: 'node -e "require(\'fs\').writeFileSync(\'tracked.txt\',\'y\')"' })).reason, /modified tracked files/);
});

test('spots an isNaN/isFinite swap but allows parseInt and property swaps', async () => {
  assert.ok(swapsNumberGlobals('-  if (isNaN(x)) return;\n+  if (Number.isNaN(x)) return;'));
  assert.ok(swapsNumberGlobals('-  return isFinite (v);\n+  return Number.isFinite(v);'));
  assert.ok(!swapsNumberGlobals('-  parseInt(a, 10);\n+  Number.parseInt(a, 10);'));
  assert.ok(!swapsNumberGlobals('-  parseFloat(a);\n+  Number.parseFloat(a);'));
  assert.ok(!swapsNumberGlobals('-  x === NaN;\n+  x === Number.NaN;'));
  assert.ok(!swapsNumberGlobals('-  Number.isNaN(x);\n+  Number.isNaN(y);'));

  const ran = [];
  const worktree = mkdtempSync(join(tmpdir(), 'swap-'));
  await git(worktree, ['init', '--quiet']);
  writeFileSync(join(worktree, 'a.js'), 'if (isNaN(x)) {}\n');
  await git(worktree, ['add', '.']);
  await git(worktree, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '--quiet', '-m', 'start']);
  writeFileSync(join(worktree, 'a.js'), 'if (Number.isNaN(x)) {}\n');
  await git(worktree, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '--quiet', '-am', 'swap']);
  const result = await verifyFix({
    worktree, env: process.env, config,
    run: async () => ran.push('tests')
  });
  assert.deepEqual([result.passed, result.skipped, result.reason, result.tests], [false, true, SWAP_REASON, 'not run']);
  assert.deepEqual(ran, []);
});

test('names taskkill by its absolute path', () => {
  assert.equal(taskkillPath({ SystemRoot: String.raw`D:\Win` }), String.raw`D:\Win\System32\taskkill.exe`);
  assert.equal(taskkillPath({}), String.raw`C:\Windows\System32\taskkill.exe`);
});

test('ends a command that runs too long', async () => {
  const result = await run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 200 });
  assert.deepEqual([result.ok, result.timedOut], [false, true]);
});

test('opens one draft pull request, reuses it, and opens none for an unverified fix', async () => {
  const pulls = [];
  const bodies = [];
  const fetchImpl = async (url, options) => {
    if (options.method === 'POST') {
      bodies.push(JSON.parse(options.body));
      pulls.push({ number: 1, state: 'open', draft: true, html_url: 'https://github.example/pr/1' });
    }
    if (url.endsWith('/repos/o/r')) return { ok: true, json: async () => ({ full_name: 'o/r', owner: { login: 'o' } }) };
    return { ok: true, json: async () => (options.method === 'POST' ? pulls.at(-1) : pulls) };
  };
  const pushes = [];
  const options = {
    github: createGitHubClient({ repo: 'o/r', token: 'fake', forkOwner: 'o', fetchImpl }), issue: baseline[0],
    verification: { passed: true, tests: 'passed', gate: 'OK' }, worktree: 'w', branch: 'crew/k1', base: 'main', env: {},
    push: async (request) => pushes.push(request)
  };
  assert.equal((await publishFix(options)).url, 'https://github.example/pr/1');
  assert.equal((await publishFix(options)).url, 'https://github.example/pr/1');
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].title, 'fix: resolve S1128 in src/a.js');
  assert.equal(bodies[0].base, 'main');
  assert.equal(bodies[0].head, 'crew/k1');
  assert.equal(bodies[0].draft, true);
  assert.equal(pushes.length, 2);
  pulls[0].state = 'closed';
  await assert.rejects(publishFix(options), /already closed/);
  await assert.rejects(publishFix({ ...options, verification: { passed: false } }), /did not pass/);

  const refused = createGitHubClient({ repo: 'o/r', token: 'fake', forkOwner: 'o', fetchImpl: async () => ({ ok: false, status: 403 }) });
  await assert.rejects(refused.findPullRequest('crew/k1'), /403/);
});

test('refuses to open a pull request outside the fork owner', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push(options.method ?? 'GET');
    return { ok: true, json: async () => ({ full_name: 'nodejs/node-core-utils', owner: { login: 'nodejs' } }) };
  };
  const verification = { passed: true, tests: 'passed', gate: 'OK' };
  const base = { issue: baseline[0], verification, worktree: 'w', branch: 'crew/k1', base: 'main', env: {}, push: async () => assert.fail('pushed') };
  const upstream = createGitHubClient({ repo: 'nodejs/node-core-utils', token: 'fake', forkOwner: 'Swayam13-exe', fetchImpl });
  await assert.rejects(publishFix({ ...base, github: upstream }), /owner is not Swayam13-exe/);
  await assert.rejects(upstream.createPullRequest({ branch: 'b', base: 'main', title: 't', body: '' }), /owner is not/);
  const lying = createGitHubClient({ repo: 'Swayam13-exe/node-core-utils', token: 'fake', forkOwner: 'Swayam13-exe', fetchImpl });
  await assert.rejects(lying.createPullRequest({ branch: 'b', base: 'main', title: 't', body: '' }), /owner is not/);
  const unset = createGitHubClient({ repo: 'o/r', token: 'fake', fetchImpl });
  await assert.rejects(unset.createPullRequest({ branch: 'b', base: 'main', title: 't', body: '' }), /FORK_OWNER is not set/);
  assert.ok(!requests.includes('POST'));
});
