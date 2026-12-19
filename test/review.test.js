import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHubClient } from '../src/publish.js';
import { evaluateChecks, reviewPullRequest } from '../src/review.js';

const issue = { key: 'k1', rule: 'javascript:S1128', path: 'src/a.js' };
const verification = { passed: true, tests: 'passed', summary: 'no new failures (1 known failing on the clean base)' };
const required = ['sonarqube', 'commit', 'eslint', 'ubuntu'];
const done = (name, conclusion = 'success') => ({ name, status: 'completed', conclusion });
const allGreen = [done('SonarQube'), done('Commit linter'), done('ESLint'), done('Test on ubuntu-latest'), { name: 'Test on macos-latest', status: 'in_progress' }];

/** A fake clock: sleeping advances it, so a timeout takes no real time. */
function clock() {
  let time = 0;
  return { now: () => time, sleep: async (ms) => { time += ms; } };
}

function setup({ runs = [allGreen], gates = [{ status: 'OK' }], draft = true, gateError, deleteError, timeoutMs = 600_000 } = {}) {
  const calls = [];
  const queue = [...runs];
  const github = {
    checkRuns: async (sha) => {
      calls.push(`checks ${sha}`);
      return queue.length > 1 ? queue.shift() : queue[0];
    },
    comment: async (number, text) => calls.push(`comment ${number}\n${text}`),
    markReady: async (id) => calls.push(`ready ${id}`),
    close: async (number) => calls.push(`close ${number}`),
    deleteBranch: async (branch) => {
      if (deleteError) throw new Error(deleteError);
      calls.push(`delete ${branch}`);
    }
  };
  const gateQueue = [...gates];
  const sonar = {
    pullRequestGate: async (number) => {
      calls.push(`gate ${number}`);
      if (gateError) throw new Error(gateError);
      return gateQueue.length > 1 ? gateQueue.shift() : gateQueue[0];
    }
  };
  const options = {
    github, sonar, issue, verification, branch: 'crew/k1', required, timeoutMs, pollMs: 60_000, ...clock(),
    pr: { number: 7, url: 'https://github.example/pr/7', draft, nodeId: 'PR_node', sha: 'abc' }
  };
  return { calls, options };
}

test('waits only for the required checks, not for macOS', () => {
  assert.deepEqual(evaluateChecks(allGreen, required), { failed: [], pending: [] });
  assert.deepEqual(evaluateChecks([done('ESLint', 'failure'), done('SonarQube', 'success')], ['eslint', 'sonarqube', 'ubuntu']), { failed: ['ESLint'], pending: ['ubuntu'] });
  assert.deepEqual(evaluateChecks([done('SonarQube', 'skipped')], ['sonarqube']).pending, ['SonarQube']);
});

test('pass: green checks and an OK gate mark the draft ready, with evidence, and never merge', async () => {
  const { calls, options } = setup();
  const result = await reviewPullRequest(options);
  assert.deepEqual([result.status, result.gate, result.url], ['pull_request', 'OK', 'https://github.example/pr/7']);
  assert.deepEqual(calls.filter((line) => /^(ready|close|delete)/.test(line)), ['ready PR_node']);
  const comment = calls.find((line) => line.startsWith('comment 7'));
  assert.match(comment, /javascript:S1128/);
  assert.match(comment, /src\/a\.js/);
  assert.match(comment, /no new failures \(1 known failing on the clean base\)/);
  assert.match(comment, /quality gate for this pull request: OK/);
  assert.ok(calls.indexOf(comment) < calls.indexOf('ready PR_node'));
});

test('pass on a pull request that is already ready does not mark it again', async () => {
  const { calls, options } = setup({ draft: false });
  assert.equal((await reviewPullRequest(options)).status, 'pull_request');
  assert.ok(!calls.includes('ready PR_node'));
});

test('waits for a gate that is not ready yet, then reads it', async () => {
  const { calls, options } = setup({ gates: [{ status: 'NONE' }, { status: 'OK' }] });
  assert.equal((await reviewPullRequest(options)).status, 'pull_request');
  assert.equal(calls.filter((line) => line === 'gate 7').length, 2);
});

test('gate fail: comments why, closes the pull request and deletes the fix branch', async () => {
  const gates = [{ status: 'ERROR', conditions: [{ status: 'ERROR', metricKey: 'new_coverage' }, { status: 'OK', metricKey: 'x' }] }];
  const { calls, options } = setup({ gates });
  const result = await reviewPullRequest(options);
  assert.deepEqual([result.status, result.gate, result.closed, result.branchDeleted], ['failed', 'ERROR', true, true]);
  assert.match(result.reason, /new_coverage/);
  const verbs = calls.map((line) => line.split(/[ \n]/)[0]);
  assert.deepEqual(verbs.filter((verb) => ['comment', 'close', 'delete', 'ready'].includes(verb)), ['comment', 'close', 'delete']);
  assert.match(calls.find((line) => line.startsWith('comment')), /failed conditions: new_coverage/);
  assert.ok(calls.includes('delete crew/k1'));
});

test('a failed required check closes the pull request without reading the gate', async () => {
  const { calls, options } = setup({ runs: [[done('ESLint', 'failure'), done('SonarQube')]] });
  const result = await reviewPullRequest(options);
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /required checks failed: ESLint/);
  assert.ok(!calls.includes('gate 7'));
  assert.ok(calls.includes('close 7'));
});

test('a branch that cannot be deleted is still reported as failed and closed', async () => {
  const { options } = setup({ gates: [{ status: 'ERROR' }], deleteError: 'GitHub answered 422' });
  const result = await reviewPullRequest(options);
  assert.deepEqual([result.status, result.closed, result.branchDeleted], ['failed', true, false]);
  assert.match(result.reason, /could not be deleted/);
});

test('check timeout: unverified, stays a draft, nothing closed or deleted', async () => {
  const pending = [done('SonarQube'), { name: 'ESLint', status: 'in_progress' }];
  const { calls, options } = setup({ runs: [pending], timeoutMs: 600_000 });
  const result = await reviewPullRequest(options);
  assert.equal(result.status, 'unverified');
  assert.match(result.reason, /did not finish within 10 minutes: .*ESLint/);
  assert.equal(result.gate, 'not run');
  assert.ok(!calls.some((line) => /^(ready|close|delete|gate)/.test(line)));
  assert.match(calls.find((line) => line.startsWith('comment')), /not finished in time/);
  assert.ok(calls.filter((line) => line.startsWith('checks')).length <= 11);
});

test('an unreadable gate leaves the pull request a draft and unverified', async () => {
  const { calls, options } = setup({ gateError: 'SonarQube answered 403 for /api/qualitygates/project_status' });
  const result = await reviewPullRequest(options);
  assert.equal(result.status, 'unverified');
  assert.match(result.reason, /403/);
  assert.ok(!calls.some((line) => /^(ready|close|delete)/.test(line)));
});

test('a gate that never gives a verdict is unverified, not a pass', async () => {
  const { options } = setup({ gates: [{ status: 'NONE' }], timeoutMs: 120_000 });
  const result = await reviewPullRequest(options);
  assert.equal(result.status, 'unverified');
  assert.match(result.reason, /no verdict \(NONE\)/);
});

test('the GitHub client closes, comments, marks ready and deletes only in the fork, and only crew branches', async () => {
  const seen = [];
  const fetchImpl = async (url, options = {}) => {
    seen.push(`${options.method ?? 'GET'} ${url}`);
    if (url.endsWith('/repos/o/r')) return { ok: true, status: 200, json: async () => ({ full_name: 'o/r', owner: { login: 'o' } }) };
    if (url.endsWith('/graphql')) return { ok: true, status: 200, json: async () => ({ data: {} }) };
    return { ok: true, status: options.method === 'DELETE' ? 204 : 200, json: async () => ({ check_runs: [{ name: 'ESLint', status: 'completed', conclusion: 'success' }] }) };
  };
  const github = createGitHubClient({ repo: 'o/r', token: 'fake', forkOwner: 'o', fetchImpl });
  assert.deepEqual(await github.checkRuns('abc'), [{ name: 'ESLint', status: 'completed', conclusion: 'success' }]);
  await github.comment(7, 'x');
  await github.close(7);
  await github.markReady('PR_node');
  await github.deleteBranch('crew/k1');
  await assert.rejects(github.deleteBranch('main'), /not a crew branch/);
  assert.ok(seen.includes('PATCH https://api.github.com/repos/o/r/pulls/7'));
  assert.ok(seen.includes('DELETE https://api.github.com/repos/o/r/git/refs/heads/crew/k1'));
  assert.ok(seen.includes('POST https://api.github.com/graphql'));

  const upstream = createGitHubClient({ repo: 'nodejs/node-core-utils', token: 'fake', forkOwner: 'o', fetchImpl });
  await assert.rejects(upstream.close(7), /owner is not o/);
  await assert.rejects(upstream.deleteBranch('crew/k1'), /owner is not o/);
});
