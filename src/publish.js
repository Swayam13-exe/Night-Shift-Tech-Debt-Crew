// Opens the pull request for a verified fix. Nothing is ever merged.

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

export function createGitHubClient({ repo, token, forkOwner, fetchImpl = fetch, apiUrl = 'https://api.github.com' }) {
  const owner = repo.split('/')[0];
  async function call(path, options = {}) {
    const response = await fetchImpl(`${apiUrl}/repos/${repo}${path}`, {
      ...options,
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' }
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path.split('?')[0]}`);
    return response.json();
  }
  return {
    remoteUrl: `https://github.com/${repo}.git`,
    async findPullRequest(branch) {
      const query = new URLSearchParams({ head: `${owner}:${branch}`, state: 'all' });
      return (await call(`/pulls?${query}`))[0]?.html_url;
    },
    /** Asks GitHub who owns the base repository and refuses anyone but the fork owner. */
    async verifyBaseRepository() {
      assertForkOwner(repo, forkOwner);
      const info = await call('');
      assertForkOwner(info.full_name ?? '', forkOwner);
      assertForkOwner(`${info.owner?.login ?? ''}/`, forkOwner);
    },
    async createPullRequest({ branch, base, title, body }) {
      await this.verifyBaseRepository();
      const created = await call('/pulls', { method: 'POST', body: JSON.stringify({ head: branch, base, title, body }) });
      return created.html_url;
    }
  };
}

/** Safe to repeat: an existing pull request for the branch is returned as is. */
export async function publishFix({ github, issue, verification, worktree, branch, base, env, push = pushBranch }) {
  if (verification.passed !== true) throw new Error('Refusing to publish a fix that did not pass verification');
  await github.verifyBaseRepository();
  const existing = await github.findPullRequest(branch);
  if (existing) return existing;
  await push({ worktree, remoteUrl: github.remoteUrl, branch, env });
  return github.createPullRequest({
    branch,
    base,
    title: conventionalTitle(issue),
    body: [
      'Opened by the tech debt night crew. Please review before merging.',
      '',
      `- SonarQube issue: \`${issue.key}\` (${issue.rule})`,
      `- Tests: ${verification.tests}`,
      `- Quality gate on this branch: ${verification.gate}`
    ].join('\n')
  });
}
