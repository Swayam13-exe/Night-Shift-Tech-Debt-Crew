import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SqliteOmegaDurableTaskJournalStore } from '@future-agi/omega-core';
import { openRun } from '../src/store.js';
import { fakeCrew } from './fake-crew.js';

const tempDir = () => mkdtempSync(join(tmpdir(), 'omega-journal-'));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const journalFile = (dir) => join(dir, 'omega-journal.sqlite');

async function records(dir) {
  const store = await SqliteOmegaDurableTaskJournalStore.open(journalFile(dir));
  try {
    return await store.list();
  } finally {
    store.close();
  }
}

/** SQLite removes the -wal file when the last connection closes. */
const closed = (dir) => !existsSync(`${journalFile(dir)}-wal`);

test('a run writes its tool steps to the journal in the run folder and closes it', async () => {
  const { result, run } = await fakeCrew(tempDir());
  assert.equal(result.status, 'finished');
  assert.ok(closed(run.dir));
  const saved = await records(run.dir);
  assert.ok(saved.length > 0);
  assert.ok(saved.every((item) => item.taskId === run.state.runId && item.status === 'succeeded'));
});

test('with the journal off no sqlite file is written', async () => {
  const { result, run } = await fakeCrew(tempDir(), { config: { omegaJournal: false } });
  assert.equal(result.status, 'finished');
  assert.deepEqual(readdirSync(run.dir).filter((name) => name.includes('.sqlite')), []);
});

test('a run that stops on an error still closes the journal', async () => {
  const { result, run } = await fakeCrew(tempDir(), { workspace: { sync: async () => { throw new Error('no network'); } } });
  assert.equal(result.status, 'stopped');
  assert.ok(existsSync(journalFile(run.dir)));
  assert.ok(closed(run.dir));
});

test('two crews in one process keep separate journals', async () => {
  const runs = await Promise.all([fakeCrew(tempDir()), fakeCrew(tempDir())]);
  const counts = [];
  for (const { result, run } of runs) {
    assert.equal(result.status, 'finished');
    const saved = await records(run.dir);
    assert.ok(saved.every((item) => item.taskId === run.state.runId));
    counts.push(saved.length);
  }
  assert.equal(counts[0], counts[1]);
});

test('a journal that cannot be opened is logged once and does not stop the run', async () => {
  const runsDir = tempDir();
  mkdirSync(journalFile(openRun(runsDir).dir)); // a folder where the file should be
  const { result, journal } = await fakeCrew(runsDir);
  assert.equal(result.status, 'finished');
  assert.equal(readFileSync(journal.timelineFile, 'utf8').split('Could not open the Omega tool journal').length - 1, 1);
});

test('after a kill the run folder can be copied with its journal, and the run resumes', async () => {
  const runsDir = tempDir();
  const marker = join(runsDir, 'marker');
  const script = `
    import { writeFileSync } from 'node:fs';
    import { fakeCrew } from ${JSON.stringify(new URL('./fake-crew.js', import.meta.url).href)};
    await fakeCrew(${JSON.stringify(runsDir)}, {
      workspace: { verify: async () => { writeFileSync(${JSON.stringify(marker)}, 'x'); return new Promise(() => setInterval(() => {}, 1000)); } }
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try {
    for (const started = Date.now(); !existsSync(marker) && child.exitCode === null; ) {
      assert.ok(Date.now() - started < 30_000, 'never reached the kill point');
      await pause(25);
    }
    assert.ok(existsSync(marker), 'the child ended before the kill point');
  } finally {
    child.kill('SIGKILL');
    await exited;
  }

  const { dir } = openRun(runsDir);
  const copy = join(tempDir(), 'copy');
  cpSync(dir, copy, { recursive: true });
  const copied = await records(copy);
  assert.ok(copied.some((item) => item.status === 'succeeded'));
  assert.ok(copied.some((item) => item.status === 'started'), 'the interrupted step is in the copy');

  const { result, run } = await fakeCrew(runsDir);
  assert.equal(result.status, 'finished');
  assert.ok(closed(run.dir));
});
