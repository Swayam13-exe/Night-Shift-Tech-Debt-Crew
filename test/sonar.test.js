import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSonarClient } from '../src/sonar.js';

function fakeFetch(replies) {
  const seen = [];
  const fetchImpl = async (url, options) => {
    seen.push({ url, options });
    const { status = 200, body = {} } = replies.shift();
    return { ok: status < 300, status, json: async () => body };
  };
  return { seen, fetchImpl };
}

const client = (fetchImpl) => createSonarClient({
  hostUrl: 'https://sonar.example', token: 'fake', projectKey: 'o_r', fetchImpl, sleep: async () => {}
});

test('reads every page of open issues', async () => {
  const { seen, fetchImpl } = fakeFetch([
    { body: { issues: [{ key: 'a' }], paging: { total: 2 } } },
    { body: { issues: [{ key: 'b' }], paging: { total: 2 } } }
  ]);
  const issues = await client(fetchImpl).openIssues({ branch: 'crew/x' });

  assert.deepEqual(issues.map((issue) => issue.key), ['a', 'b']);
  assert.equal(seen[1].url.searchParams.get('p'), '2');
  assert.equal(seen[0].url.searchParams.get('branch'), 'crew/x');
  assert.equal(seen[0].url.searchParams.has('organization'), false);
  assert.equal(seen[0].options.headers.authorization, 'Bearer fake');
});

test('retries a busy server and then reads the task and gate', async () => {
  const { fetchImpl } = fakeFetch([
    { status: 429 },
    { body: { task: { status: 'SUCCESS' } } },
    { body: { projectStatus: { status: 'OK' } } }
  ]);
  const sonar = client(fetchImpl);
  assert.equal((await sonar.analysisTask('t1')).status, 'SUCCESS');
  assert.equal((await sonar.qualityGate('a1')).status, 'OK');
});

test('reads the gate of a pull request by its number', async () => {
  const { seen, fetchImpl } = fakeFetch([{ body: { projectStatus: { status: 'OK' } } }, { body: { issues: [], paging: { total: 0 } } }]);
  const sonar = client(fetchImpl);
  assert.equal((await sonar.pullRequestGate(7)).status, 'OK');
  assert.equal(seen[0].url.pathname, '/api/qualitygates/project_status');
  assert.equal(seen[0].url.searchParams.get('pullRequest'), '7');
  assert.equal(seen[0].url.searchParams.get('projectKey'), 'o_r');
  assert.equal(seen[0].url.searchParams.has('branch'), false);
  await sonar.openIssues({ pullRequest: 7 });
  assert.equal(seen[1].url.searchParams.get('pullRequest'), '7');
});

test('gives up at once on a refused request and after repeated server errors', async () => {
  await assert.rejects(client(fakeFetch([{ status: 401 }]).fetchImpl).openIssues(), /401/);
  const busy = fakeFetch(Array.from({ length: 4 }, () => ({ status: 503 })));
  await assert.rejects(client(busy.fetchImpl).openIssues(), /503/);
  assert.equal(busy.seen.length, 4);
});
