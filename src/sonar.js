// The few SonarQube Cloud Web API calls the crew needs. All of them read.

import { setTimeout as delay } from 'node:timers/promises';

const PAGE_SIZE = 500;
const RESULT_LIMIT = 10_000;
const ATTEMPTS = 4;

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
