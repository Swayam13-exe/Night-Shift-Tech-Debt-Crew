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

test('lists files by uncovered lines through component_tree, read-only', async () => {
  const { seen, fetchImpl } = fakeFetch([
    { body: { components: [{ key: 'o_r:a.js' }], paging: { total: 2 } } },
    { body: { components: [{ key: 'o_r:b.js' }], paging: { total: 2 } } }
  ]);
  const files = await client(fetchImpl).coverageFiles();
  assert.deepEqual(files.map((file) => file.key), ['o_r:a.js', 'o_r:b.js']);
  const params = seen[0].url.searchParams;
  assert.equal(seen[0].url.pathname, '/api/measures/component_tree');
  assert.equal(params.get('component'), 'o_r');
  assert.equal(params.get('qualifiers'), 'FIL');
  assert.equal(params.get('metricKeys'), 'coverage,uncovered_lines,lines_to_cover');
  assert.equal(params.get('metricSort'), 'uncovered_lines');
  assert.equal(params.get('asc'), 'false');
  assert.equal(seen[0].options.method, undefined);
  assert.equal(seen[1].url.searchParams.get('p'), '2');
});

test('reads one file coverage on a pull request and says null when absent', async () => {
  const { seen, fetchImpl } = fakeFetch([
    { body: { component: { measures: [{ metric: 'coverage', value: '78.5' }, { metric: 'uncovered_lines', value: '4' }] } } },
    { body: { component: { measures: [] } } },
    { body: { component: { measures: [{ metric: 'coverage_line_hits_data', value: '1=1;2=0' }] } } }
  ]);
  const sonar = client(fetchImpl);
  assert.deepEqual(await sonar.fileCoverage('lib/x.js', { pullRequest: 7 }), { coverage: 78.5, uncoveredLines: 4, linesToCover: null });
  assert.equal(seen[0].url.searchParams.get('component'), 'o_r:lib/x.js');
  assert.equal(seen[0].url.searchParams.get('pullRequest'), '7');
  assert.deepEqual(await sonar.fileCoverage('lib/x.js'), { coverage: null, uncoveredLines: null, linesToCover: null });
  assert.equal(await sonar.lineHits('lib/x.js'), '1=1;2=0');
});

test('leaves undefined parameters out of the query string', async () => {
  const { seen, fetchImpl } = fakeFetch([{ body: { issues: [], paging: { total: 0 } } }, { body: { component: { measures: [] } } }]);
  const sonar = client(fetchImpl);
  await sonar.openIssues();
  await sonar.fileCoverage('a.js');
  for (const { url } of seen) {
    assert.equal(String(url).includes('undefined'), false);
    for (const name of ['branch', 'pullRequest', 'organization']) assert.equal(url.searchParams.has(name), false);
  }
});

test('file coverage and line hits say "not measured" instead of throwing', async () => {
  const none = { coverage: null, uncoveredLines: null, linesToCover: null };
  for (const status of [404, 403]) {
    const sonar = client(fakeFetch([{ status }, { status }]).fetchImpl);
    assert.deepEqual(await sonar.fileCoverage('a.js'), none);
    assert.equal(await sonar.lineHits('a.js'), undefined);
  }
  const busy = fakeFetch(Array.from({ length: 8 }, () => ({ status: 503 })));
  const sonar = client(busy.fetchImpl);
  assert.deepEqual(await sonar.fileCoverage('a.js'), none);
  assert.equal(await sonar.lineHits('a.js'), undefined);
  assert.equal(busy.seen.length, 8);
});

test('gives up at once on a refused request and after repeated server errors', async () => {
  await assert.rejects(client(fakeFetch([{ status: 401 }]).fetchImpl).openIssues(), /401/);
  const busy = fakeFetch(Array.from({ length: 4 }, () => ({ status: 503 })));
  await assert.rejects(client(busy.fetchImpl).openIssues(), /503/);
  assert.equal(busy.seen.length, 4);
});
