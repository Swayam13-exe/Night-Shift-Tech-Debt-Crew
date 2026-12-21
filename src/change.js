// Checks what the worker changed before any of it is committed.

import { changedFiles, git } from './git.js';
import { TEST_PATH } from './select.js';

const AUTHOR = ['-c', 'user.name=Night Crew', '-c', 'user.email=night-crew@users.noreply.github.com'];

// Rules whose fix restyles code without changing what it does.
const REFACTOR_RULES = new Set(['S7773']);
const HEADER_LIMIT = 72;

/** A conventional commit header such as "fix: resolve S930 in lib/a.js". */
export function conventionalTitle(issue) {
  const id = issue.rule.split(':').at(-1);
  const type = REFACTOR_RULES.has(id) ? 'refactor' : 'fix';
  const title = (file) => `${type}: resolve ${id} in ${file}`;
  const full = title(issue.path);
  return full.length <= HEADER_LIMIT ? full : title(issue.path.split('/').at(-1));
}

/** A conventional commit header such as "test: add tests for lib/a.js". */
export function testsTitle(path) {
  const full = `test: add tests for ${path}`;
  return full.length <= HEADER_LIMIT ? full : `test: add tests for ${path.split('/').at(-1)}`;
}

/** Commits whatever the tests worker changed. The verifier decides whether it may stay. */
export async function commitTests({ worktree, path, before = [] }) {
  const files = (await changedFiles(worktree)).filter((file) => !before.includes(file.path));
  if (files.length === 0) return { committed: false, reason: 'the worker changed nothing' };
  await git(worktree, ['add', '--all', '--', ...files.map((file) => file.path)]);
  await git(worktree, [...AUTHOR, 'commit', '-m', testsTitle(path)]);
  return { committed: true, files: files.map((file) => file.path) };
}

/** Marks the commit of a repaired test change, so a resumed run never repairs it twice. */
const REPAIR_MARK = 'Night-Crew-Repair: 1';

export async function isRepaired(worktree) {
  return (await git(worktree, ['log', '-1', '--format=%B'])).includes(REPAIR_MARK);
}

/** Folds a repair into the tests commit, so the checks still see the whole change. Only `files` may differ. */
export async function commitRepair({ worktree, path, files, before = [] }) {
  const changed = (await changedFiles(worktree)).filter((file) => !before.includes(file.path));
  if (changed.length === 0) return { committed: false, reason: 'the repair changed nothing' };
  const outside = changed.filter((file) => !files.includes(file.path));
  if (outside.length > 0) return { committed: false, reason: `the repair changed other files: ${outside.map((file) => file.path).join(', ')}` };
  await git(worktree, ['add', '--all', '--', ...changed.map((file) => file.path)]);
  await git(worktree, [...AUTHOR, 'commit', '--amend', '-m', testsTitle(path), '-m', REPAIR_MARK]);
  return { committed: true, files };
}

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
  await git(worktree, [...AUTHOR, 'commit', '-m', conventionalTitle(issue)]);
  return { committed: true, files: files.map((file) => file.path) };
}
