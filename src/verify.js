// The verifier's local checks, in order. The first failure wins, and only a
// result with passed: true may be pushed as a draft pull request. The quality gate
// is read later, per pull request (src/review.js), so it is 'not run' here.

import { changedFiles, git } from './git.js';
import { run as runProcess } from './proc.js';
import { looksLikeTmpRace, newFailures, parseFailures } from './testresults.js';

/**
 * Runs the target's tests. A run that fails only because of the known tmp-N race is
 * repeated once. `failing` is null when the run failed without naming a test.
 */
export async function runTests({ config, worktree, env, run = runProcess, cleanup }) {
  const options = { cwd: worktree, env: { ...env, ...config.targetTestEnv }, shell: true, timeoutMs: config.fixTimeoutSeconds * 1000 };
  let result = await run(config.targetTestCommand, [], options);
  let output = `${result.stdout}\n${result.stderr}`;
  if (!result.ok && !result.timedOut && looksLikeTmpRace(output)) {
    // The race leaves test/unit/tmp-N behind. Repeating on top of it fails the same way.
    await cleanup?.();
    result = await run(config.targetTestCommand, [], options);
    output = `${result.stdout}\n${result.stderr}`;
  }
  const failing = parseFailures(output);
  return { ok: result.ok, timedOut: result.timedOut, failing: result.ok ? [] : (failing.length > 0 ? failing : null) };
}

export const SWAP_REASON = 'isNaN/isFinite swap changes behavior for non-numbers';

/** True when a diff turns a bare isNaN( or isFinite( call into the Number. version. */
export function swapsNumberGlobals(diff) {
  const lines = String(diff).split('\n');
  const removed = lines.filter((line) => line.startsWith('-') && !line.startsWith('---'));
  const added = lines.filter((line) => line.startsWith('+') && !line.startsWith('+++'));
  return ['isNaN', 'isFinite'].some((name) =>
    removed.some((line) => new RegExp(String.raw`(?<![\w.$])${name}\s*\(`).test(line)) &&
    added.some((line) => new RegExp(String.raw`\bNumber\.${name}\s*\(`).test(line)));
}

/** `env` must not hold the crew's secrets: the tests run code the worker has edited. */
export async function verifyFix({ testBaseline = [], worktree, config, env, run = runProcess, cleanup }) {
  const result = { passed: false, tests: 'not run', gate: 'not run' };
  const before = (await changedFiles(worktree)).map((file) => file.path);

  // Checked before any test runs: the swap passes tests that never feed it a non-number.
  if (swapsNumberGlobals(await git(worktree, ['show', 'HEAD', '--format=', '--unified=0', '--no-renames']))) {
    return { ...result, skipped: true, reason: SWAP_REASON };
  }

  // A fix passes if it adds no failing test beyond the failures of the clean base.
  const tests = await runTests({ config, worktree, env, run, cleanup });
  const added = tests.ok ? [] : (tests.failing ?? ['unnamed failure']);
  const beyond = tests.failing === null ? added : newFailures(added, testBaseline);
  result.tests = tests.ok || beyond.length === 0 ? 'passed' : 'failed';
  if (tests.timedOut) return { ...result, reason: 'the tests timed out' };
  if (result.tests === 'failed') return { ...result, reason: `the tests failed${tests.failing === null ? '' : `, beyond the baseline: ${beyond.slice(0, 3).join('; ')}`}` };

  const touched = (await changedFiles(worktree)).filter((file) => file.status !== '??' && !before.includes(file.path));
  if (touched.length > 0) return { ...result, reason: `the tests modified tracked files: ${touched.map((file) => file.path).join(', ')}` };

  const failing = tests.failing ?? [];
  const summary = `passed: ${failing.length} failing, ${testBaseline.length} in the clean-base baseline, 0 new`;
  return { ...result, passed: true, summary };
}
