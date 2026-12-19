// Pushes a locally verified fix to the fork and opens a DRAFT pull request for it.
// Nothing is ever merged, and nothing is ever opened outside the fork.

import { conventionalTitle } from './change.js';
import { pushBranch } from './git.js';

/** Refuses any repository that is not owned by the fork owner. */
export function assertForkOwner(repo, forkOwner) {
  if (!forkOwner) throw new Error('Refusing to open a pull request: FORK_OWNER is not set');
  const owner = String(repo).split('/')[0];
  if (owner.toLowerCase() !== forkOwner.toLowerCase()) {
    throw new Error(`Refusing to open a pull request in ${repo}: its owner is not ${forkOwner}`);
  }
}

const summarize = (pull) => ({
  number: pull.number,
  url: pull.html_url,
  state: pull.state,
  draft: pull.draft === true,
  nodeId: pull.node_id,
  sha: pull.head?.sha
});

export function createGitHubClient({ repo, token, forkOwner, fetchImpl = fetch, apiUrl = 'https://api.github.com' }) {
  const owner = repo.split('/')[0];
  const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' };
  async function call(path, options = {}) {
    const response = await fetchImpl(`${apiUrl}/repos/${repo}${path}`, { ...options, headers });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path.split('?')[0]}`);
    return response.status === 204 ? null : response.json();
  }
  let verified = false;
  /** Asks GitHub who owns the base repository and refuses anyone but the fork owner. */
  async function verifyBaseRepository() {
    if (verified) return;
    assertForkOwner(repo, forkOwner);
    const info = await call('');
    assertForkOwner(info.full_name ?? '', forkOwner);
    assertForkOwner(`${info.owner?.login ?? ''}/`, forkOwner);
    verified = true;
  }
  return {
    remoteUrl: `https://github.com/${repo}.git`,
    verifyBaseRepository,
    async findPullRequest(branch) {
      const query = new URLSearchParams({ head: `${owner}:${branch}`, state: 'all' });
      return (await call(`/pulls?${query}`))[0]?.html_url;
    },
    /** Read-only: every open pull request of the fork with the files it changes. */
    async openPullRequestFiles() {
      assertForkOwner(repo, forkOwner);
      const result = [];
      for (let page = 1; ; page += 1) {
        const pulls = await call(`/pulls?${new URLSearchParams({ state: 'open', per_page: '100', page: String(page) })}`);
        for (const pull of pulls) {
          const files = [];
          for (let filePage = 1; ; filePage += 1) {
            const batch = await call(`/pulls/${pull.number}/files?${new URLSearchParams({ per_page: '100', page: String(filePage) })}`);
            files.push(...batch.map((item) => item.filename));
            if (batch.length < 100) break;
          }
          result.push({ number: pull.number, url: pull.html_url, files });
        }
        if (pulls.length < 100) return result;
      }
    },
    /** The pull request of a branch in any state, or undefined. */
    async findPullRequestFor(branch) {
      const query = new URLSearchParams({ head: `${owner}:${branch}`, state: 'all' });
      const [pull] = await call(`/pulls?${query}`);
      return pull ? summarize(pull) : undefined;
    },
    /** Always a draft, in the fork, from the crew branch. */
    async createPullRequest({ branch, base, title, body }) {
      await verifyBaseRepository();
      const created = await call('/pulls', { method: 'POST', body: JSON.stringify({ head: branch, base, title, body, draft: true }) });
      return summarize(created);
    },
    async checkRuns(sha) {
      const body = await call(`/commits/${sha}/check-runs?per_page=100`);
      return (body.check_runs ?? []).map((item) => ({ name: item.name, status: item.status, conclusion: item.conclusion }));
    },
    async comment(number, text) {
      await verifyBaseRepository();
      await call(`/issues/${number}/comments`, { method: 'POST', body: JSON.stringify({ body: text }) });
    },
    async close(number) {
      await verifyBaseRepository();
      await call(`/pulls/${number}`, { method: 'PATCH', body: JSON.stringify({ state: 'closed' }) });
    },
    /** GitHub's REST API cannot do this; only GraphQL can take a pull request out of draft. */
    async markReady(nodeId) {
      await verifyBaseRepository();
      const response = await fetchImpl(`${apiUrl}/graphql`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          query: 'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }',
          variables: { id: nodeId }
        })
      });
      if (!response.ok) throw new Error(`GitHub answered ${response.status} for /graphql`);
      const body = await response.json();
      if (body.errors?.length) throw new Error(`GitHub refused to mark the pull request ready: ${body.errors[0].message}`);
    },
    async deleteBranch(branch) {
      if (!branch.startsWith('crew/')) throw new Error(`Refusing to delete ${branch}: not a crew branch`);
      await verifyBaseRepository();
      await call(`/git/refs/heads/${branch}`, { method: 'DELETE' });
    }
  };
}

/**
 * Pushes the branch to the fork and returns its draft pull request. Safe to repeat:
 * an open pull request for the branch is reused, which is what a resumed run needs.
 */
export async function publishFix({ github, issue, verification, worktree, branch, base, env, push = pushBranch, title, details }) {
  if (verification.passed !== true) throw new Error('Refusing to publish a fix that did not pass verification');
  await github.verifyBaseRepository();
  await push({ worktree, remoteUrl: github.remoteUrl, branch, env });
  const existing = await github.findPullRequestFor(branch);
  if (existing) {
    if (existing.state !== 'open') throw new Error(`the pull request for ${branch} is already ${existing.state}: ${existing.url}`);
    return existing;
  }
  return github.createPullRequest({
    branch,
    base,
    title: title ?? conventionalTitle(issue),
    body: [
      'Draft opened by the tech debt night crew. It is marked ready only after the required checks and the quality gate pass.',
      '',
      ...(details ?? [`- SonarQube issue: \`${issue.key}\` (${issue.rule})`]),
      `- Local tests: ${verification.summary ?? verification.tests}`
    ].join('\n')
  });
}
