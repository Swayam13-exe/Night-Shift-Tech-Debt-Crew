// Opens the pull request for a verified fix. Nothing is ever merged.

import { pushBranch } from './git.js';

export function createGitHubClient({ repo, token, fetchImpl = fetch, apiUrl = 'https://api.github.com' }) {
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
    async createPullRequest({ branch, base, title, body }) {
      const created = await call('/pulls', { method: 'POST', body: JSON.stringify({ head: branch, base, title, body }) });
      return created.html_url;
    }
  };
}

/** Safe to repeat: an existing pull request for the branch is returned as is. */
export async function publishFix({ github, issue, verification, worktree, branch, base, env, push = pushBranch }) {
  if (verification.passed !== true) throw new Error('Refusing to publish a fix that did not pass verification');
  const existing = await github.findPullRequest(branch);
  if (existing) return existing;
  await push({ worktree, remoteUrl: github.remoteUrl, branch, env });
  return github.createPullRequest({
    branch,
    base,
    title: `Fix ${issue.rule} in ${issue.path}`,
    body: [
      'Opened by the tech debt night crew. Please review before merging.',
      '',
      `- SonarQube issue: \`${issue.key}\` (${issue.rule})`,
      `- Tests: ${verification.tests}`,
      `- Quality gate on this branch: ${verification.gate}`
    ].join('\n')
  });
}
