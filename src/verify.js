// The verifier's deterministic checks, in order. The first failure wins, and
// only a result with passed: true may ever become a pull request.

import { changedFiles } from './git.js';
import { analyzeBranch } from './scan.js';
import { run as runProcess } from './proc.js';

const same = (a) => (b) => a.rule === b.rule && a.path === b.path && a.message === b.message;

/**
 * `baseline` lists the ranked issues of the main branch. `env` must not hold the
 * crew's secrets: the tests run code the worker has edited.
 */
export async function verifyFix({ issue, baseline, worktree, branch, config, sonar, env, rankIssues, analyze = analyzeBranch, run = runProcess }) {
  const result = { passed: false, tests: 'not run', gate: 'not run' };
  const before = (await changedFiles(worktree)).map((file) => file.path);

  const tests = await run(config.targetTestCommand, [], { cwd: worktree, env, shell: true, timeoutMs: config.fixTimeoutSeconds * 1000 });
  result.tests = tests.ok ? 'passed' : 'failed';
  if (!tests.ok) return { ...result, reason: tests.timedOut ? 'the tests timed out' : 'the tests failed' };

  const touched = (await changedFiles(worktree)).filter((file) => file.status !== '??' && !before.includes(file.path));
  if (touched.length > 0) return { ...result, reason: `the tests modified tracked files: ${touched.map((file) => file.path).join(', ')}` };

  const analysis = await analyze({ worktree, branch, config, sonar, env });
  if (!analysis.analysed) return { ...result, reason: analysis.reason };
  result.gate = analysis.gate;
  if (analysis.gate !== 'OK') return { ...result, reason: `the quality gate failed: ${analysis.failed.join(', ')}` };

  const remaining = rankIssues(await sonar.openIssues({ branch }));
  if (remaining.filter(same(issue)).length >= baseline.filter(same(issue)).length) {
    return { ...result, reason: 'SonarQube still reports the issue on the fix branch' };
  }
  return { ...result, passed: true };
}
