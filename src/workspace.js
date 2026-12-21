// The crew's hands on the target repository: fix, verify and publish, each in a
// throwaway worktree outside both checkouts.

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { commitFix, commitRepair, commitTests, isRepaired, testsTitle } from './change.js';
import { uncoveredRanges } from './rank.js';
import { removeDir } from './fsutil.js';
import { authEnv, changedFiles, git, prepareWorktree, removeWorktree, restoreWorktree } from './git.js';
import { run } from './proc.js';
import { publishFix } from './publish.js';
import { reviewPullRequest } from './review.js';
import { clip, fixPrompt, repairPrompt, runTirion, testPrompt, workerEnv } from './tirion.js';
import { toolPath } from './tools.js';
import { lintTests, localCoverage as localCoverageRun, runTests, verifyFix, verifyTests } from './verify.js';

export function createWorkspace({ config, sonar, github, treesDir, env = process.env, worker = runTirion, verifier = verifyFix, testVerifier = verifyTests, linter = lintTests, publisher = publishFix, reviewer = reviewPullRequest, fetchBase, warn = () => {} }) {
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
      // A killed test run leaves debris (test/unit/tmp-*) that would fail the next run.
      await restoreWorktree(dir);
    } else {
      await git(repoDir, ['worktree', 'prune']);
      await git(repoDir, ['worktree', 'add', '--force', dir, branch]);
      await setup(dir);
    }
    return dir;
  }

  return {
    /**
     * Removes every work folder an earlier run left, the baseline included. Fixes live on
     * their branches, so a worktree is built again when it is needed.
     */
    async prepare() {
      await removeDir(treesDir);
      await git(repoDir, ['worktree', 'prune']);
    },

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

    /** Hands a file to Tirion for tests and commits what it wrote. The verifier decides whether it stays. */
    async writeTests({ path, branch }) {
      const dir = treeOf(branch);
      await prepareWorktree({ repoDir, dir, branch, baseRef });
      await setup(dir);
      const before = (await changedFiles(dir)).map((file) => file.path);
      const ranges = uncoveredRanges(await sonar.lineHits(path));
      const result = await worker({
        prompt: testPrompt({ path, ranges, testDir: config.targetTestDir }), worktree: dir, workDir: `${dir}.work`,
        timeoutSeconds: config.fixTimeoutSeconds, vortex, env
      });
      if (!result.ok) {
        return { committed: false, reason: `Tirion exited ${result.exitCode} (${result.classification ?? 'no result'}): ${clip(result.diagnostics, 500)}` };
      }
      return commitTests({ worktree: dir, path, before });
    },

    /** Gives Tirion the failed check once, on the same branch. A repair already committed is not run again. */
    async repairTests({ path, branch, files, reason, excerpt }) {
      const dir = await reopen(branch);
      if (await isRepaired(dir)) return { committed: true, files };
      const before = (await changedFiles(dir)).map((file) => file.path);
      const result = await worker({
        prompt: repairPrompt({ path, files, reason, excerpt, testDir: config.targetTestDir }), worktree: dir, workDir: `${dir}.work`,
        timeoutSeconds: config.fixTimeoutSeconds, vortex, env
      });
      if (!result.ok) {
        return { committed: false, reason: `Tirion exited ${result.exitCode} (${result.classification ?? 'no result'}): ${clip(result.diagnostics, 500)}` };
      }
      return commitRepair({ worktree: dir, path, files, before });
    },

    async verifyTests({ path, branch, testBaseline }) {
      const worktree = await reopen(branch);
      const verification = await testVerifier({ path, testBaseline, worktree, config, env: clean, cleanup: () => restoreWorktree(worktree) });
      if (!verification.passed || !verification.testFiles) return verification;
      // The target's own ESLint on the changed test files only, before anything is pushed.
      const problem = await linter({ worktree, files: verification.testFiles, env: clean, config }).catch(() => undefined);
      return problem ? { ...verification, passed: false, rejected: true, reason: problem } : verification;
    },

    /** Same push, draft pull request and review as a fix; only the title, body and evidence differ. */
    async publishTests({ path, verification, branch }) {
      const pr = await publisher({
        github, verification, branch, worktree: treeOf(branch), base: config.targetBaseBranch, env: authEnv(config.githubToken, clean),
        title: testsTitle(path), details: [`- Tests for \`${path}\``]
      });
      return reviewer({
        github, sonar, pr, verification, branch, job: { path, lines: [`- Tests added for: \`${path}\``] },
        required: config.requiredChecks, timeoutMs: config.checksTimeoutMinutes * 60_000,
        // Read only when SonarQube has no coverage for the pull request; the review catches any failure of it.
        localCoverage: async () => {
          const dir = treeOf(branch);
          const testPath = verification.testFiles?.[0];
          if (!testPath || !existsSync(join(dir, '.git'))) return { measured: false };
          return localCoverageRun({ worktree: dir, config, testPath, sourcePath: path, env: clean, cleanup: () => restoreWorktree(dir) });
        }
      });
    },

    async verify({ branch, testBaseline }) {
      const worktree = await reopen(branch);
      return verifier({ testBaseline, worktree, config, env: clean, cleanup: () => restoreWorktree(worktree) });
    },

    /** Runs the tests once on the clean base branch and returns the failing ones. */
    async testBaseline() {
      // A new folder per attempt: a folder a killed run still holds can never block this one.
      const dir = join(treesDir, `baseline-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`);
      await git(repoDir, ['worktree', 'add', '--force', '--detach', dir, baseRef]);
      try {
        await setup(dir);
        const tests = await runTests({ config, worktree: dir, env: clean, cleanup: () => restoreWorktree(dir) });
        if (tests.timedOut) throw new Error('the baseline test run timed out');
        if (!tests.ok && tests.failing === null) throw new Error('the baseline tests failed without naming a failing test');
        return { failing: tests.failing };
      } finally {
        // The next start removes it too, so a folder that will not go must not hide the test result.
        await removeWorktree(repoDir, dir).catch((error) => warn(error.message));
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
