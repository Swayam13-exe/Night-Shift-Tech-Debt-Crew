import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { git } from '../src/git.js';
import { createWorkspace } from '../src/workspace.js';

async function setup({ config = {}, ...overrides } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'target-'));
  await git(repo, ['init', '--quiet', '--initial-branch=main']);
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'a.js'), 'unused\nkept\n');
  await git(repo, ['add', '.']);
  await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '--quiet', '-m', 'start']);
  await git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  const seen = {};
  const workspace = createWorkspace({
    config: {
      targetRepoDir: repo, targetBaseBranch: 'main', targetSetupCommand: 'node --version', fixTimeoutSeconds: 60,
      githubToken: 'fake', requiredChecks: ['ubuntu'], checksTimeoutMinutes: 2, sonarToken: 'fake', sonarOrganization: 'o', sonarProjectKey: 'p', vortexCloud: 'eu', ...config
    },
    treesDir: mkdtempSync(join(tmpdir(), 'trees-')),
    env: { ...process.env, GITHUB_TOKEN: 'fake' },
    fetchBase: async () => {},
    worker: async (options) => {
      seen.worker = options;
      writeFileSync(join(options.worktree, 'src', 'a.js'), 'kept\n');
      return { ok: true };
    },
    verifier: async (options) => {
      seen.verifier = options;
      return { passed: true };
    },
    publisher: async (options) => {
      seen.publisher = options;
      return { number: 7, url: 'url', draft: true };
    },
    reviewer: async (options) => {
      seen.reviewer = options;
      return { status: 'pull_request', url: 'url' };
    },
    ...overrides
  });
  return { workspace, seen };
}

const issue = { rule: 'javascript:S1128', path: 'src/a.js', line: 1, message: 'm' };
const branch = 'crew/a';

test('reads the base branch, fixes in a worktree and reopens it to verify', async () => {
  const { workspace, seen } = await setup();
  await workspace.sync();
  const snapshot = workspace.snapshot();
  assert.deepEqual(snapshot.files, ['src/a.js']);
  assert.equal(snapshot.readFile('src/a.js'), 'unused\nkept\n');

  assert.deepEqual(await workspace.fix({ issue, branch }), { committed: true, files: ['src/a.js'] });
  assert.equal(seen.worker.vortex.cloud, 'eu');

  writeFileSync(join(seen.worker.worktree, 'src', 'a.js'), 'left over from a killed test run\n');
  await workspace.verify({ issue, baseline: [], branch });
  assert.equal(await git(seen.verifier.worktree, ['status', '--porcelain']), '');
  assert.equal(seen.verifier.env.GITHUB_TOKEN, undefined);

  rmSync(seen.verifier.worktree, { recursive: true, force: true });
  await workspace.verify({ issue, baseline: [], branch });
  assert.equal(await git(seen.verifier.worktree, ['log', '-1', '--format=%s']), 'fix: resolve S1128 in src/a.js\n');

  assert.deepEqual(await workspace.publish({ issue, verification: {}, branch }), { status: 'pull_request', url: 'url' });
  assert.deepEqual([seen.reviewer.pr.number, seen.reviewer.required, seen.reviewer.timeoutMs], [7, ['ubuntu'], 120_000]);
  assert.ok(seen.publisher.env.GIT_CONFIG_VALUE_0);
});

test('a lint error in the new test files rejects the tests before anything is pushed; a clean or missing lint does not', async () => {
  const passed = { passed: true, tests: 'passed', gate: 'not run', summary: 's', testFiles: ['test/a.test.js'] };
  const linted = [];
  const bad = await setup({
    testVerifier: async () => passed,
    linter: async (options) => { linted.push(options); return 'lint failed: no-undef at test/a.test.js:3'; }
  });
  await bad.workspace.sync();
  await bad.workspace.fix({ issue, branch });
  const verdict = await bad.workspace.verifyTests({ path: 'src/a.js', branch });
  assert.deepEqual([verdict.passed, verdict.rejected, verdict.reason], [false, true, 'lint failed: no-undef at test/a.test.js:3']);
  assert.deepEqual(linted[0].files, ['test/a.test.js']);
  assert.equal(linted[0].env.GITHUB_TOKEN, undefined);

  for (const linter of [async () => undefined, async () => { throw new Error('eslint missing'); }]) {
    const fine = await setup({ testVerifier: async () => passed, linter });
    await fine.workspace.sync();
    await fine.workspace.fix({ issue, branch });
    assert.equal((await fine.workspace.verifyTests({ path: 'src/a.js', branch })).passed, true);
  }
  let asked = 0;
  const failed = await setup({ testVerifier: async () => ({ passed: false, reason: 'x' }), linter: async () => { asked += 1; } });
  await failed.workspace.sync();
  await failed.workspace.fix({ issue, branch });
  assert.equal((await failed.workspace.verifyTests({ path: 'src/a.js', branch })).passed, false);
  assert.equal(asked, 0, 'lint is not run when the tests already failed');
});

test('a repair is folded into the tests commit, may touch only the test files, and runs once', async () => {
  const prompts = [];
  let write = (dir) => {
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'test', 'a.test.js'), 'broken\n');
  };
  const { workspace, seen } = await setup({
    config: { targetTestDir: 'test' },
    sonar: { lineHits: async () => '' },
    worker: async (options) => { seen.worker = options; prompts.push(options.prompt); write(options.worktree); return { ok: true }; }
  });
  const written = await workspace.writeTests({ path: 'src/a.js', branch });
  const repair = () => workspace.repairTests({ path: 'src/a.js', branch, files: written.files, reason: 'r', excerpt: 'e' });

  write = (dir) => writeFileSync(join(dir, 'src', 'a.js'), 'changed\n');
  assert.match((await repair()).reason, /changed other files: src\/a\.js/);
  write = () => {};
  assert.equal((await repair()).reason, 'the repair changed nothing');

  write = (dir) => writeFileSync(join(dir, 'test', 'a.test.js'), 'fixed\n');
  assert.deepEqual(await repair(), { committed: true, files: ['test/a.test.js'] });
  const dir = seen.worker.worktree;
  assert.equal(await git(dir, ['rev-list', '--count', 'origin/main..HEAD']), '1\n');
  assert.equal(await git(dir, ['show', 'HEAD:test/a.test.js']), 'fixed\n');
  assert.equal(await git(dir, ['show', 'HEAD:src/a.js']), 'unused\nkept\n');

  const asked = prompts.length;
  assert.equal((await repair()).committed, true);
  assert.equal(prompts.length, asked, 'a committed repair is not run again');
});

test('reports a failed worker or setup instead of committing', async () => {
  const failed = await setup({ worker: async () => ({ ok: false, exitCode: 1, classification: null, diagnostics: 'needs approval' }) });
  assert.match((await failed.workspace.fix({ issue, branch })).reason, /Tirion exited 1 \(no result\): needs approval/);

  const long = await setup({ worker: async () => ({ ok: false, exitCode: 1, classification: 'permission_fail', diagnostics: `permission shell "npm test" ${'x'.repeat(2000)} tail-end` }) });
  const reason = (await long.workspace.fix({ issue, branch })).reason;
  assert.match(reason, /\(permission_fail\): permission shell "npm test" x/);
  assert.doesNotMatch(reason, /tail-end/);

  const broken = await setup({ config: { targetSetupCommand: 'node -e "process.exit(1)"' } });
  await assert.rejects(broken.workspace.fix({ issue, branch }), /setup command failed/);
});
