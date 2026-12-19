// The few SonarQube Cloud Web API calls the crew needs. All of them read.

import { setTimeout as delay } from 'node:timers/promises';
import { readCoverage } from './rank.js';

const PAGE_SIZE = 500;
const RESULT_LIMIT = 10_000;
const ATTEMPTS = 4;
const COVERAGE_METRICS = 'coverage,uncovered_lines,lines_to_cover';

const NO_COVERAGE = Object.freeze({ coverage: null, uncoveredLines: null, linesToCover: null });

export function createSonarClient({ hostUrl, token, projectKey, organization, fetchImpl = fetch, sleep = delay }) {
  async function get(path, params) {
    const url = new URL(path, hostUrl);
    for (const [name, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    for (let attempt = 1; ; attempt += 1) {
      const response = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` } });
      if (response.ok) return response.json();
      const temporary = response.status === 429 || response.status >= 500;
      if (!temporary || attempt >= ATTEMPTS) throw new Error(`SonarQube answered ${response.status} for ${path}`);
      await sleep(attempt * 2000);
    }
  }

  return {
    /** Open issues on the main branch, or on `branch` when given. */
    async openIssues({ branch, pullRequest } = {}) {
      const issues = [];
      for (let page = 1; (page - 1) * PAGE_SIZE < RESULT_LIMIT; page += 1) {
        const body = await get('/api/issues/search', {
          componentKeys: projectKey, organization, branch, pullRequest, resolved: false, ps: PAGE_SIZE, p: page
        });
        issues.push(...body.issues);
        if (body.issues.length === 0 || issues.length >= body.paging.total) break;
      }
      return issues;
    },
    /**
     * Source files with their coverage, most uncovered lines first. Read-only.
     * Files with no coverage data are left out by SonarQube (withMeasuresOnly).
     */
    async coverageFiles({ branch, pullRequest } = {}) {
      const files = [];
      for (let page = 1; (page - 1) * PAGE_SIZE < RESULT_LIMIT; page += 1) {
        const body = await get('/api/measures/component_tree', {
          component: projectKey, organization, branch, pullRequest, qualifiers: 'FIL', strategy: 'all',
          metricKeys: COVERAGE_METRICS, s: 'metric', metricSort: 'uncovered_lines', metricSortFilter: 'withMeasuresOnly',
          asc: false, ps: PAGE_SIZE, p: page
        });
        files.push(...(body.components ?? []));
        if ((body.components ?? []).length === 0 || files.length >= (body.paging?.total ?? 0)) break;
      }
      return files;
    },
    /** Coverage measures of one file as { coverage, uncoveredLines, linesToCover }, each null when SonarQube has none. */
    async fileCoverage(path, { branch, pullRequest } = {}) {
      // A missing file, a refusal or a server that stays down all mean "not measured", never an error.
      try {
        const body = await get('/api/measures/component', {
          component: `${projectKey}:${path}`, organization, branch, pullRequest, metricKeys: COVERAGE_METRICS
        });
        return readCoverage(body.component?.measures);
      } catch {
        return { ...NO_COVERAGE };
      }
    },
    /** The per-line hit data of a file, as SonarQube's "line=hits;..." text, or undefined. */
    async lineHits(path, { branch, pullRequest } = {}) {
      try {
        const body = await get('/api/measures/component', {
          component: `${projectKey}:${path}`, organization, branch, pullRequest, metricKeys: 'coverage_line_hits_data'
        });
        return body.component?.measures?.find((item) => item.metric === 'coverage_line_hits_data')?.value;
      } catch {
        return undefined;
      }
    },
    async analysisTask(taskId) {
      return (await get('/api/ce/task', { id: taskId })).task;
    },
    async qualityGate(analysisId) {
      return (await get('/api/qualitygates/project_status', { analysisId })).projectStatus;
    },
    /** The quality gate of a pull request's analysis, which exists once its checks have run. */
    async pullRequestGate(pullRequest) {
      return (await get('/api/qualitygates/project_status', { projectKey, organization, pullRequest })).projectStatus;
    }
  };
}
