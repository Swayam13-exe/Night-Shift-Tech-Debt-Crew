import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { commitFix } from '../src/change.js';
import { authEnv, git, prepareWorktree, pushBranch } from '../src/git.js';

const issue = { rule: 'javascript:S1128', path: 'src/a.js' };

function write(repo, path, text) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
}

async function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'repo-'));
  await git(repo, ['init', '--quiet', '--initial-branch=main']);
  write(repo, 'src/a.js', 'import x from "x";\nexport const a = 1;\n');
  write(repo, 'test/a.test.js', 'check one\ncheck two\n');
  await git(repo, ['add', '.']);
  await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '--quiet', '-m', 'start']);
  return repo;
}

async function outcome(edit, before) {
  const repo = await makeRepo();
  edit(repo);
  return commitFix({ worktree: repo, issue, before });
}

const fix = (repo) => write(repo, 'src/a.js', 'export const a = 1;\n');

test('commits a fix to the issue file and added tests, ignoring setup output', async () => {
  const result = await outcome((repo) => {
    fix(repo);
    write(repo, 'test/more.test.js', 'check three\n');
    write(repo, 'setup.log', 'noise');
  }, ['setup.log']);
  assert.deepEqual(result, { committed: true, files: ['src/a.js', 'test/more.test.js'] });
});

test('refuses changes that could hide a problem', async () => {
  const cases = [
    [() => {}, /changed nothing/],
    [(repo) => write(repo, 'test/a.test.js', 'check one\ncheck two\nmore\n'), /did not change the file/],
    [(repo) => { fix(repo); write(repo, 'package.json', '{}'); }, /other files: package.json/],
    [(repo) => { fix(repo); rmSync(join(repo, 'test/a.test.js')); }, /deleted/],
    [(repo) => { fix(repo); write(repo, 'test/a.test.js', 'check one\n'); }, /removed lines from a test/],
    [(repo) => write(repo, 'src/a.js', 'import x from "x"; // NOSONAR\n'), /NOSONAR/]
  ];
  for (const [edit, reason] of cases) {
    const result = await outcome(edit);
    assert.equal(result.committed, false);
    assert.match(result.reason, reason);
  }
});

test('starts a worktree over and pushes only crew branches', async () => {
  const repoDir = await makeRepo();
  const remote = mkdtempSync(join(tmpdir(), 'remote-'));
  await git(remote, ['init', '--quiet', '--bare']);
  const dir = join(mkdtempSync(join(tmpdir(), 'trees-')), 'one');
  const options = { repoDir, dir, branch: 'crew/one', baseRef: 'main' };
  await prepareWorktree(options);
  write(dir, 'half-done.txt', 'x');
  await prepareWorktree(options);
  assert.equal(await git(dir, ['status', '--porcelain']), '');

  await pushBranch({ worktree: dir, remoteUrl: remote, branch: 'crew/one' });
  assert.match(await git(remote, ['branch', '--list', 'crew/one']), /crew\/one/);
  await assert.rejects(pushBranch({ worktree: dir, remoteUrl: remote, branch: 'main' }), /not a crew branch/);
});

test('passes the token to git in the environment only', () => {
  const env = authEnv('fake', {});
  assert.equal(env.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${Buffer.from('x-access-token:fake').toString('base64')}`);
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
});
