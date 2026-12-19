// Git work on the target repository. Each fix gets its own worktree and branch,
// so the checkout the person works in is never touched.

import { removeDir } from './fsutil.js';
import { run } from './proc.js';
import { toolPath } from './tools.js';

export async function git(cwd, args, { env } = {}) {
  const result = await run(toolPath('git'), args, { cwd, env });
  if (!result.ok) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

export function basicAuth(token) {
  return Buffer.from(`x-access-token:${token}`).toString('base64');
}

/** Hands git the GitHub token through the environment, never argv or a file. */
export function authEnv(token, env = process.env) {
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basicAuth(token)}`
  };
}

export async function removeWorktree(repoDir, dir) {
  await run(toolPath('git'), ['worktree', 'remove', '--force', dir], { cwd: repoDir });
  await removeDir(dir);
  await git(repoDir, ['worktree', 'prune']);
}

/**
 * Puts a worktree back to its committed state: untracked and ignored debris, such
 * as the test/unit/tmp-* folders of a killed test run, goes. node_modules stays.
 */
export async function restoreWorktree(dir) {
  await git(dir, ['reset', '--hard', '--quiet']);
  await git(dir, ['clean', '-ffdx', '--quiet', '-e', 'node_modules']);
}

/** Starts over from `baseRef`, discarding what an interrupted attempt left. */
export async function prepareWorktree({ repoDir, dir, branch, baseRef }) {
  await removeWorktree(repoDir, dir);
  await git(repoDir, ['worktree', 'add', '--force', '-B', branch, dir, baseRef]);
}

/** Changed and untracked files as { status, path }. */
export async function changedFiles(worktree) {
  const out = await git(worktree, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all']);
  return out.split('\0').filter(Boolean).map((entry) => ({ status: entry.slice(0, 2).trim(), path: entry.slice(3) }));
}

/** The branches `crew/*` belong to the crew, so a repeated push may replace them. */
export async function pushBranch({ worktree, remoteUrl, branch, env }) {
  if (!branch.startsWith('crew/')) throw new Error(`Refusing to push ${branch}: not a crew branch`);
  await git(worktree, ['push', remoteUrl, `+HEAD:refs/heads/${branch}`], { env });
}
