import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createJournal } from '../src/journal.js';

const tempDir = () => mkdtempSync(join(tmpdir(), 'journal-'));

test('appends a log line and a readable timeline line', () => {
  const journal = createJournal(tempDir(), { now: () => new Date('2026-01-02T03:04:05Z') });
  journal.record('scout', 'read', 'read 3 issues', { count: 3 });
  journal.record('planner', 'skip', 'skipped one\nissue');

  const lines = readFileSync(journal.logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((line) => line.agent), ['scout', 'planner']);
  assert.deepEqual(lines[0].data, { count: 3 });
  assert.match(readFileSync(journal.timelineFile, 'utf8'), /- 2026-01-02T03:04:05.000Z \*\*planner\*\*: skipped one issue\n/);
});

test('masks known secrets and token-shaped text', () => {
  const token = `ghp_${'a'.repeat(36)}`;
  const journal = createJournal(tempDir(), { secrets: ['made-up-value', undefined] });
  journal.record('fixer', 'error', `failed with made-up-value and ${token}`);

  for (const file of [journal.logFile, journal.timelineFile]) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes('made-up-value') && !text.includes(token));
    assert.match(text, /failed with \*\*\* and \*\*\*/);
  }
});

test('leaves a half-written line alone and starts a new one', () => {
  const journal = createJournal(tempDir());
  appendFileSync(journal.logFile, '{"half');
  journal.record('scout', 'read', 'after a crash');

  const [half, next] = readFileSync(journal.logFile, 'utf8').split('\n');
  assert.equal(half, '{"half');
  assert.equal(JSON.parse(next).message, 'after a crash');
});
