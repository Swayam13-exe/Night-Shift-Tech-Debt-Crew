import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChildRegistry, isAlive, reapChildren } from '../src/children.js';
import { removeDir } from '../src/fsutil.js';
import { git } from '../src/git.js';
import { run, setChildTracker } from '../src/proc.js';
import { acquireLock } from '../src/store.js';
import { createWorkspace } from '../src/workspace.js';
import { fakeCrew } from './fake-crew.js';

const tempDir = (name = 'resilience-') => mkdtempSync(join(tmpdir(), name));
const read = (file) => readFileSync(file, 'utf8');
const count = (text, pattern) => text.split('\n').filter((line) => pattern.test(line)).length;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const idle = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
const exitOf = (child) => new Promise((resolve) => (child.exitCode === null ? child.once('exit', resolve) : resolve()));

async function waitFor(check, what) {
  for (const started = Date.now(); !check(); ) {
    assert.ok(Date.now() - started < 30_000, `never saw ${what}`);
    await pause(25);
  }
}

// ---- deleting folders ----

test('deletes a folder with read-only files', async () => {
  const dir = tempDir();
  mkdirSync(join(dir, 'deep'));
  const file = join(dir, 'deep', 'locked.txt');
  writeFileSync(file, 'x');
  chmodSync(file, 0o444);
  await removeDir(dir);
  assert.equal(existsSync(dir), false);
});

test('retries a locked folder with growing pauses, then names the folder', async () => {
  const dir = join(tempDir(), 'baseline');
  const pauses = [];
  let tries = 0;
  const flaky = () => {
    tries += 1;
    if (tries < 3) throw Object.assign(new Error('EPERM, Permission denied'), { code: 'EPERM' });
  };
  await removeDir(dir, { rm: flaky, sleep: async (ms) => pauses.push(ms), delayMs: 10 });
  assert.deepEqual([tries, pauses], [3, [10, 20]]);

  const locked = () => {
    throw Object.assign(new Error('EBUSY, resource busy'), { code: 'EBUSY' });
  };
  await assert.rejects(
    removeDir(dir, { rm: locked, sleep: async () => {}, attempts: 3 }),
    (error) => error.message.includes(`could not delete the folder ${dir} after 3 tries`) && error.message.includes('EBUSY')
  );
});

// ---- recorded child processes ----

test('records a child while it runs and forgets it when it exits', async () => {
  const events = [];
  setChildTracker({ add: (pid, label) => events.push(['add', typeof pid, label]), remove: () => events.push(['remove']) });
  try {
    const result = await run(process.execPath, ['-e', '0', 'a-secret-looking-argument']);
    assert.equal(result.ok, true);
  } finally {
    setChildTracker(undefined);
  }
  assert.deepEqual(events.map((event) => event[0]), ['add', 'remove']);
  assert.equal(events[0][1], 'number');
  assert.doesNotMatch(events[0][2], /secret/);
});

test('after a kill, ends the recorded survivors and only those, and takes over the stale lock', async () => {
  const runsDir = tempDir();
  const file = join(runsDir, 'children.json');
  const survivor = idle();
  const bystander = idle();
  const gone = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  await exitOf(gone);
  try {
    await waitFor(() => survivor.pid && bystander.pid, 'both processes');
    const registry = createChildRegistry(file);
    registry.add(gone.pid, 'git status');
    registry.add(survivor.pid, 'npm test');
    // The killed crew's lock names a process that is dead.
    writeFileSync(join(runsDir, 'crew.pid.lock'), String(gone.pid));
    const release = acquireLock(runsDir);

    const reaped = reapChildren(file);
    assert.deepEqual(reaped.ended.map((item) => [item.pid, item.label]), [[survivor.pid, 'npm test']]);
    assert.deepEqual(reaped.gone.map((item) => item.pid), [gone.pid]);
    await exitOf(survivor);
    assert.equal(isAlive(survivor.pid), false);
    assert.equal(isAlive(bystander.pid), true, 'a process that was never recorded must stay');
    assert.deepEqual(JSON.parse(read(file)).children, []);
    release();
  } finally {
    survivor.kill();
    bystander.kill();
  }
});

test('never ends itself, and an unreadable record ends nothing', () => {
  const file = join(tempDir(), 'children.json');
  const killed = [];
  createChildRegistry(file).add(process.pid, 'me');
  assert.deepEqual(reapChildren(file, { kill: (pid) => killed.push(pid) }).ended, []);
  writeFileSync(file, '{"children": [{"pid"');
  assert.deepEqual(reapChildren(file, { kill: (pid) => killed.push(pid) }), { ended: [], gone: [] });
  assert.deepEqual(killed, []);
});

// ---- work folders ----

async function workspaceFixture({ config = {}, ...overrides } = {}) {
  const repo = tempDir('target-');
  await git(repo, ['init', '--quiet', '--initial-branch=main']);
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'a.js'), 'unused\nkept\n');
  await git(repo, ['add', '.']);
  await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '--quiet', '-m', 'start']);
  await git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  const treesDir = tempDir('trees-');
  const workspace = createWorkspace({
    config: {
      targetRepoDir: repo, targetBaseBranch: 'main', targetSetupCommand: 'node --version', targetTestCommand: 'node --version',
      targetTestEnv: {}, fixTimeoutSeconds: 60, githubToken: 'fake', sonarToken: 'fake', ...config
    },
    treesDir,
    env: { ...process.env },
    fetchBase: async () => {},
    worker: async ({ worktree }) => {
      writeFileSync(join(worktree, 'src', 'a.js'), 'kept\n');
      return { ok: true };
    },
    verifier: async (options) => options,
    ...overrides
  });
  return { workspace, treesDir };
}

const issue = { rule: 'javascript:S1128', path: 'src/a.js', line: 1, message: 'm' };
const branch = 'crew/a';

function plantDebris(dir) {
  mkdirSync(join(dir, 'test', 'unit', 'tmp-6'), { recursive: true });
  writeFileSync(join(dir, 'test', 'unit', 'tmp-6', 'leftover.js'), 'x');
  writeFileSync(join(dir, '.gitignore'), '*.log\n');
  writeFileSync(join(dir, 'ignored.log'), 'x');
  mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), 'x');
  writeFileSync(join(dir, 'src', 'a.js'), 'half written by a killed test run\n');
}

test('before verifying a resumed fix, removes debris and ignored files but keeps node_modules', async () => {
  const { workspace } = await workspaceFixture();
  await workspace.fix({ issue, branch });
  const first = await workspace.verify({ issue, branch, testBaseline: [] });
  const tree = first.worktree;

  plantDebris(tree);
  const again = await workspace.verify({ issue, branch, testBaseline: [] });
  assert.equal(again.worktree, tree);
  assert.equal(existsSync(join(tree, 'test', 'unit', 'tmp-6')), false);
  assert.equal(existsSync(join(tree, 'ignored.log')), false);
  assert.equal(existsSync(join(tree, 'node_modules', 'pkg', 'index.js')), true);
  assert.equal(read(join(tree, 'src', 'a.js')).trim(), 'kept');

  // The verifier gets the same cleaning, for the gap before its repeat on the tmp race.
  plantDebris(tree);
  await again.cleanup();
  assert.equal(existsSync(join(tree, 'test', 'unit', 'tmp-6')), false);
  assert.equal(existsSync(join(tree, 'node_modules', 'pkg', 'index.js')), true);
});

test('a kill during a fix leaves nothing behind: the next attempt starts from the base branch', async () => {
  const { workspace } = await workspaceFixture();
  assert.equal((await workspace.fix({ issue, branch })).committed, true);
  const tree = (await workspace.verify({ issue, branch, testBaseline: [] })).worktree;
  mkdirSync(join(tree, 'test', 'unit', 'tmp-6'), { recursive: true });
  writeFileSync(join(tree, 'half.txt'), 'edited when the crew was killed');
  assert.equal((await workspace.fix({ issue, branch })).committed, true);
  assert.equal(existsSync(join(tree, 'test', 'unit', 'tmp-6')), false);
  assert.equal(existsSync(join(tree, 'half.txt')), false);
});

test('a kill during the baseline: old folders go at the start of a run, even read-only ones', async () => {
  const { workspace, treesDir } = await workspaceFixture();
  const stale = join(treesDir, 'baseline');
  mkdirSync(join(stale, 'node_modules'), { recursive: true });
  const locked = join(stale, 'node_modules', 'locked.txt');
  writeFileSync(locked, 'held by a killed test run');
  chmodSync(locked, 0o444);
  mkdirSync(join(treesDir, 'baseline-old'));
  await workspace.prepare();
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(join(treesDir, 'baseline-old')), false);
});

test('every baseline attempt runs in its own new folder and removes it afterwards', async () => {
  const log = join(tempDir(), 'folders.txt');
  const record = `node -e "require('fs').appendFileSync(process.env.FOLDER_LOG, process.cwd() + '\\n')"`;
  const { workspace } = await workspaceFixture({
    config: { targetSetupCommand: record },
    env: { ...process.env, FOLDER_LOG: log }
  });
  await workspace.testBaseline();
  await workspace.testBaseline();
  const folders = read(log).trim().split(/\r?\n/);
  assert.equal(folders.length, 2);
  assert.notEqual(folders[0], folders[1]);
  for (const folder of folders) {
    assert.match(folder, /baseline-/);
    assert.equal(existsSync(folder), false);
  }
});
// ---- kills and the log on resume ----

/** Runs a fake crew in a child, kills it once it writes `marker`, and returns. */
async function killedCrew(runsDir, workspaceSource, marker) {
  const script = `
    import { writeFileSync } from 'node:fs';
    import { fakeCrew } from ${JSON.stringify(new URL('./fake-crew.js', import.meta.url).href)};
    const hang = () => new Promise(() => setInterval(() => {}, 1000));
    await fakeCrew(${JSON.stringify(runsDir)}, { workspace: ${workspaceSource} });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script.replaceAll('MARKER', JSON.stringify(marker))], { stdio: 'ignore' });
  const exited = exitOf(child);
  await waitFor(() => existsSync(marker) || child.exitCode !== null, 'the kill point');
  assert.ok(existsSync(marker), 'the child ended before the kill point');
  child.kill('SIGKILL');
  await exited;
}

test('a kill during the baseline runs the baseline again and nothing else twice', async () => {
  const runsDir = tempDir();
  const marker = join(runsDir, 'in-baseline');
  await killedCrew(runsDir, '{ testBaseline: async () => { writeFileSync(MARKER, "x"); await hang(); } }', marker);

  const { result, run: resumed, journal } = await fakeCrew(runsDir, { workspace: { testBaseline: async () => ({ failing: [] }) } });
  assert.equal(result.status, 'finished');
  assert.deepEqual(resumed.state.steps['baseline:tests'], { failing: [] });
  const timeline = read(journal.timelineFile);
  assert.equal(count(timeline, /Resuming run/), 1);
  assert.equal(count(timeline, /Clean base has 0 failing/), 1);
  assert.equal(count(timeline, /Test baseline already done/), 0);
});

test('a kill during the pull request wait resumes without repeating the fix, and the timeline says so', async () => {
  const runsDir = tempDir();
  const marker = join(runsDir, 'in-publish');
  await killedCrew(runsDir, '{ publish: async () => { writeFileSync(MARKER, "x"); await hang(); } }', marker);

  const { result, journal, calls } = await fakeCrew(runsDir);
  assert.equal(result.status, 'finished');
  assert.equal(read(calls), 'fix a\nfix b\n');
  const timeline = read(journal.timelineFile);

  assert.equal(count(timeline, /Handing .* in src\/a\.js to Tirion/), 1);
  assert.equal(count(timeline, /Committed a fix on crew\/a$/), 1);
  assert.equal(count(timeline, /Handing .* in src\/b\.js to Tirion/), 1);
  assert.equal(count(timeline, /Skipped src\/auth\.js/), 1);
  assert.equal(count(timeline, /Vetoed c:/), 1);
  assert.equal(count(timeline, /Rules approved 3, skipped 1/), 1);

  assert.equal(count(timeline, /Resuming run .* steps already saved/), 1);
  assert.equal(count(timeline, /Cycle 1: scout and planner rules already done, skipped \(resumed\)/), 1);
  assert.equal(count(timeline, /Cycle 1: planner veto already done, skipped \(resumed\)/), 1);
  assert.equal(count(timeline, /Fix for src\/a\.js \(a\) already done, skipped \(resumed\)/), 1);
});

test('a kill during a fix on the second issue: the first is reported as finished, not redone', async () => {
  const runsDir = tempDir();
  const marker = join(runsDir, 'in-fix');
  await killedCrew(runsDir, '{ fix: async ({ issue }) => { if (issue.key === "b") { writeFileSync(MARKER, "x"); await hang(); } return { committed: true }; } }', marker);

  const { result, journal } = await fakeCrew(runsDir);
  assert.equal(result.status, 'finished');
  const timeline = read(journal.timelineFile);
  assert.equal(count(timeline, /Handing .* in src\/a\.js to Tirion/), 1);
  assert.equal(count(timeline, /Handing .* in src\/b\.js to Tirion/), 2, 'b really was started again');
  assert.equal(count(timeline, /1 issue\(s\) already finished in cycle 1, skipped \(resumed\)/), 1);
  assert.equal(count(timeline, /Skipped src\/auth\.js/), 1);
});
