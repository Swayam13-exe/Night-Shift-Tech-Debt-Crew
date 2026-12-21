import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fakeCrew } from './fake-crew.js';

const tempDir = () => mkdtempSync(join(tmpdir(), 'run-end-'));

test('the report counts the summary request, whether or not it succeeds', async () => {
  for (const fails of [false, true]) {
    let sent = 0;
    const answer = () => {
      sent += 1;
      if (fails) throw new Error('no answer');
      return { content: 'A quiet night.' };
    };
    // Only the tests job, so the summary is the one Gemini request of the run.
    const { result } = await fakeCrew(tempDir(), {
      config: { jobs: ['tests'] }, turns: Array(20).fill(answer), gate: { exhausted: false, usage: () => ({ count: sent }) }
    });
    const report = readFileSync(result.reportFile, 'utf8');
    assert.ok(sent > 0);
    assert.ok(report.includes(`Gemini requests today: ${sent}.`), report);
    assert.equal(report.includes('A quiet night.'), !fails);
  }
});

test('the report text sent for the summary has no Gemini request count', async () => {
  const asked = [];
  const answer = (request) => {
    asked.push(JSON.stringify(request.messages));
    return { content: 'A quiet night.' };
  };
  const { result } = await fakeCrew(tempDir(), { config: { jobs: ['tests'] }, turns: Array(20).fill(answer) });
  assert.equal(asked.length, 1);
  assert.match(asked[0], /Night crew report/);
  assert.doesNotMatch(asked[0], /Gemini requests/);
  assert.match(readFileSync(result.reportFile, 'utf8'), /Gemini requests today: 2\./);
});

test('a time limit of more than one hour is written in the plural', async () => {
  let time = 0;
  const { result } = await fakeCrew(tempDir(), {
    issues: [], config: { maxRunHours: 2, rescanMinutes: 180 }, now: () => time, sleep: async (ms) => { time += ms; }
  });
  assert.equal(result.stopReason, 'the time limit of 2 hours was reached');
});
