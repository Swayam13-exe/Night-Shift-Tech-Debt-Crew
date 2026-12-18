import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { git } from '../src/git.js';
import { run, taskkillPath } from '../src/proc.js';
import { createGitHubClient, publishFix } from '../src/publish.js';
import { rankIssues } from '../src/rank.js';
import { analyzeBranch } from '../src/scan.js';
import { SWAP_REASON, swapsNumberGlobals, verifyFix } from '../src/verify.js';

const raw = { key: 'k1', rule: 'javascript:S1128', component: 'p:src/a.js', message: 'unused', type: 'CODE_SMELL', severity: 'MINOR', effort: '1min' };
const baseline = rankIssues([raw]);
const config = { targetTestCommand: 'node --version', fixTimeoutSeconds: 60, sonarHostUrl: 'https://sonar.example', sonarProjectKey: 'p', sonarToken: 'fake' };

async function verify({ command = config.targetTestCommand, analysis = { analysed: true, gate: 'OK', failed: [] }, remaining = [], testBaseline, run: runner, testEnv } = {}) {
  const worktree = mkdtempSync(join(tmpdir(), 'verify-'));
  await git(worktree, ['init', '--quiet']);
  writeFileSync(join(worktree, 'tracked.txt'), 'x');
  await git(worktree, ['add', '.']);
  await git(worktree, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '--quiet', '-m', 'start']);
  return verifyFix({
    issue: baseline[0], baseline, worktree, branch: 'crew/k1', env: process.env, rankIssues,
    config: { ...config, targetTestCommand: command, targetTestEnv: testEnv },
    sonar: { openIssues: async () => remaining },
    analyze: async () => analysis,
    testBaseline,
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

test('passes only when tests, gate and issue check all pass', async () => {
  assert.deepEqual(await verify(), { passed: true, tests: 'passed', gate: 'OK' });
});

test('reports the first check that fails', async () => {
  const failedTests = await verify({ command: 'node -e "process.exit(1)"' });
  assert.deepEqual([failedTests.passed, failedTests.tests, failedTests.gate], [false, 'failed', 'not run']);
  assert.match((await verify({ command: 'node -e "require(\'fs\').writeFileSync(\'tracked.txt\',\'y\')"' })).reason, /modified tracked files/);
  assert.match((await verify({ analysis: { analysed: false, reason: 'no branch analysis' } })).reason, /no branch analysis/);
  const gate = await verify({ analysis: { analysed: true, gate: 'ERROR', failed: ['new_coverage'] } });
  assert.deepEqual([gate.passed, gate.gate], [false, 'ERROR']);
  assert.match(gate.reason, /new_coverage/);
  assert.match((await verify({ remaining: [raw] })).reason, /still reports/);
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
    issue: baseline[0], baseline, worktree, branch: 'crew/k1', env: process.env, rankIssues, config,
    sonar: { openIssues: async () => [] },
    run: async () => ran.push('tests'),
    analyze: async () => ran.push('analyze')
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

function scanSetup({ scanOk = true, statuses = [] } = {}) {
  const worktree = mkdtempSync(join(tmpdir(), 'scan-'));
  const calls = [];
  return {
    calls,
    options: {
      worktree, branch: 'crew/k1', config, env: {}, sleep: async () => {},
      sonar: {
        analysisTask: async () => ({ status: statuses.shift(), analysisId: 'a1' }),
        qualityGate: async () => ({ status: 'ERROR', conditions: [{ status: 'ERROR', metricKey: 'new_coverage' }, { status: 'OK', metricKey: 'other' }] })
      },
      run: async (command, args, options) => {
        calls.push({ args, options });
        mkdirSync(join(worktree, '.scannerwork'));
        writeFileSync(join(worktree, '.scannerwork', 'report-task.txt'), 'ceTaskId=t1\n');
        return { ok: scanOk, stdout: 'ERROR not allowed', stderr: '' };
      }
    }
  };
}

test('analyses the branch and waits for its gate', async () => {
  const { calls, options } = scanSetup({ statuses: ['PENDING', 'SUCCESS'] });
  assert.deepEqual(await analyzeBranch(options), { analysed: true, gate: 'ERROR', failed: ['new_coverage'] });
  assert.ok(calls[0].args.includes('sonar.branch.name=crew/k1'));
  assert.equal(calls[0].options.env.SONAR_TOKEN, 'fake');
  assert.ok(!calls[0].args.join(' ').includes('fake'));
});

test('never reports a gate for an analysis that did not finish', async () => {
  assert.match((await analyzeBranch(scanSetup({ scanOk: false }).options)).reason, /not allowed/);
  assert.match((await analyzeBranch(scanSetup({ statuses: ['FAILED'] }).options)).reason, /ended as FAILED/);
  assert.match((await analyzeBranch(scanSetup({ statuses: Array(120).fill('PENDING') }).options)).reason, /in time/);
});

test('opens one pull request, and none for an unverified fix', async () => {
  const pulls = [];
  const bodies = [];
  const fetchImpl = async (url, options) => {
    if (options.method === 'POST') {
      bodies.push(JSON.parse(options.body));
      pulls.push({ html_url: 'https://github.example/pr/1' });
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
  assert.equal(await publishFix(options), 'https://github.example/pr/1');
  assert.equal(await publishFix(options), 'https://github.example/pr/1');
  assert.equal(bodies[0].title, 'fix: resolve S1128 in src/a.js');
  assert.equal(bodies[0].base, 'main');
  assert.equal(pushes.length, 1);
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
