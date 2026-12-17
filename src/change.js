// Checks what the worker changed before any of it is committed.

import { changedFiles, git } from './git.js';
import { TEST_PATH } from './select.js';

const AUTHOR = ['-c', 'user.name=Night Crew', '-c', 'user.email=night-crew@users.noreply.github.com'];

async function rejection(worktree, issue, files) {
  if (!files.some((file) => file.path === issue.path)) return 'the worker did not change the file with the issue';
  const outside = files.filter((file) => file.path !== issue.path && !TEST_PATH.test(file.path));
  if (outside.length > 0) return `the worker changed other files: ${outside.map((file) => file.path).join(', ')}`;
  if (files.some((file) => file.status === 'D')) return 'the worker deleted a file';

  const numstat = await git(worktree, ['diff', '--cached', '--numstat', '--no-renames']);
  const weakened = numstat.split('\n').map((line) => line.split('\t'))
    .find(([, removed, path]) => path !== undefined && TEST_PATH.test(path) && removed !== '0');
  if (weakened) return `the worker removed lines from a test: ${weakened[2]}`;

  const diff = await git(worktree, ['diff', '--cached', '--unified=0', '--no-renames']);
  if (/^\+(?!\+\+).*NOSONAR/m.test(diff)) return 'the worker silenced the issue with NOSONAR';
  return undefined;
}

/**
 * Commits the worker's change, or says why it is refused. `before` holds the
 * paths that were already changed before the worker ran (setup output).
 */
export async function commitFix({ worktree, issue, before = [] }) {
  const files = (await changedFiles(worktree)).filter((file) => !before.includes(file.path));
  if (files.length === 0) return { committed: false, reason: 'the worker changed nothing' };
  await git(worktree, ['add', '--all', '--', ...files.map((file) => file.path)]);
  const reason = await rejection(worktree, issue, files);
  if (reason) return { committed: false, reason };
  await git(worktree, [...AUTHOR, 'commit', '-m', `Fix ${issue.rule} in ${issue.path}`]);
  return { committed: true, files: files.map((file) => file.path) };
}
