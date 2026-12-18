// The crew's hands on the target repository: fix, verify and publish, each in a
// throwaway worktree outside both checkouts.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { commitFix } from './change.js';
import { authEnv, changedFiles, git, prepareWorktree, removeWorktree } from './git.js';
import { run } from './proc.js';
import { publishFix } from './publish.js';
import { reviewPullRequest } from './review.js';
import { clip, fixPrompt, runTirion, workerEnv } from './tirion.js';
import { toolPath } from './tools.js';
import { runTests, verifyFix } from './verify.js';

export function createWorkspace({ config, sonar, github, treesDir, env = process.env, worker = runTirion, verifier = verifyFix, publisher = publishFix, reviewer = reviewPullRequest, fetchBase }) {
  const repoDir = resolve(config.targetRepoDir);
  const baseRef = `origin/${config.targetBaseBranch}`;
  // Setup, tests and git in a worktree never see the crew's secrets.
  const clean = workerEnv(env);
  const treeOf = (branch) => join(treesDir, branch.replaceAll('/', '-'));
  const vortex = config.vortexCloud && config.sonarOrganization
    ? { token: config.sonarToken, cloud: config.vortexCloud, organization: config.sonarOrganization, projectKey: config.sonarProjectKey }
    : undefined;

  async function setup(dir) {
    const result = await run(config.targetSetupCommand, [], { cwd: dir, env: clean, shell: true });
    if (!result.ok) throw new Error(`the setup command failed: ${result.stderr.trim().slice(-300)}`);
  }

  /** The worktree of a committed fix, ready to be checked again after a restart. */
  async function reopen(branch) {
    const dir = treeOf(branch);
    if (existsSync(join(dir, '.git'))) {
      await git(dir, ['reset', '--hard', '--quiet']);
      await git(dir, ['clean', '-fd', '--quiet']);
    } else {
      await git(repoDir, ['worktree', 'prune']);
      await git(repoDir, ['worktree', 'add', '--force', dir, branch]);
      await setup(dir);
    }
    return dir;
  }

  return {
    async sync() {
      if (fetchBase) await fetchBase();
      else await git(repoDir, ['fetch', '--quiet', 'origin', config.targetBaseBranch], { env: authEnv(config.githubToken, clean) });
    },

    /** The files of the base branch, for the planner's rules. */
    snapshot() {
      const read = (args) => execFileSync(toolPath('git'), args, { cwd: repoDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      const cache = new Map();
      return {
        files: read(['ls-tree', '-r', '-z', '--name-only', baseRef]).split('\0').filter(Boolean),
        readFile(path) {
          if (!cache.has(path)) cache.set(path, read(['show', `${baseRef}:${path}`]));
          return cache.get(path);
        }
      };
    },

    async fix({ issue, branch }) {
      const dir = treeOf(branch);
      await prepareWorktree({ repoDir, dir, branch, baseRef });
      await setup(dir);
      const before = (await changedFiles(dir)).map((file) => file.path);
      const result = await worker({
        prompt: fixPrompt(issue), worktree: dir, workDir: `${dir}.work`,
        timeoutSeconds: config.fixTimeoutSeconds, vortex, env
      });
      if (!result.ok) {
        const detail = clip(result.diagnostics, 500);
        return { committed: false, reason: `Tirion exited ${result.exitCode} (${result.classification ?? 'no result'}): ${detail}` };
      }
      return commitFix({ worktree: dir, issue, before });
    },

    async verify({ branch, testBaseline }) {
      const worktree = await reopen(branch);
      return verifier({ testBaseline, worktree, config, env: clean });
    },

    /** Runs the tests once on the clean base branch and returns the failing ones. */
    async testBaseline() {
      const dir = join(treesDir, 'baseline');
      await removeWorktree(repoDir, dir);
      await git(repoDir, ['worktree', 'add', '--force', '--detach', dir, baseRef]);
      try {
        await setup(dir);
        const tests = await runTests({ config, worktree: dir, env: clean });
        if (tests.timedOut) throw new Error('the baseline test run timed out');
        if (!tests.ok && tests.failing === null) throw new Error('the baseline tests failed without naming a failing test');
        return { failing: tests.failing };
      } finally {
        await removeWorktree(repoDir, dir);
      }
    },

    /** Pushes to the fork, opens (or reuses) the draft pull request, then reviews it. */
    async publish({ issue, verification, branch }) {
      const pr = await publisher({
        github, issue, verification, branch, worktree: treeOf(branch),
        base: config.targetBaseBranch, env: authEnv(config.githubToken, clean)
      });
      return reviewer({
        github, sonar, pr, issue, verification, branch,
        required: config.requiredChecks, timeoutMs: config.checksTimeoutMinutes * 60_000
      });
    }
  };
}
