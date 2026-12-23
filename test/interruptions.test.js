import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectFacts, readInterruptions, renderReport } from '../src/report.js';

const line = (time, event, message) => JSON.stringify({ time, agent: 'crew', event, message });

function reportFor(lines) {
  const dir = mkdtempSync(join(tmpdir(), 'interruptions-'));
  const file = join(dir, 'log.jsonl');
  if (lines) writeFileSync(file, `${lines.join('\n')}\n`);
  const facts = { ...collectFacts({ runId: 'r', steps: {} }, { stopReason: 's', geminiRequests: 0 }), interruptions: readInterruptions(file) };
  return renderReport(facts);
}

test('no resumes: says the run was not interrupted, between Quality gate and Needs your approval', () => {
  const text = reportFor([line('2026-01-01T00:00:00.000Z', 'start', 'Starting run r')]);
  assert.match(text, /## Quality gate[\s\S]*## Interruptions\n\nNone: the run was not interrupted\.[\s\S]*## Needs your approval/);
});

test('one resume: last activity is the line before the tools event, not before resume', () => {
  const text = reportFor([
    line('2026-01-01T06:00:00.000Z', 'start', 'Starting run r'),
    line('2026-01-01T06:08:16.705Z', 'repair', 'Repairing tests'),
    line('2026-01-01T06:08:37.953Z', 'tools', 'Tools resolved'),
    line('2026-01-01T06:08:37.956Z', 'reaped', 'Reaped'),
    line('2026-01-01T06:08:37.960Z', 'resume', 'Resuming run r (7 steps already saved)')
  ]);
  assert.match(text, /- last activity at 2026-01-01T06:08:16\.705Z \(UTC\), resumed at 2026-01-01T06:08:37\.960Z \(UTC\) with 7 saved steps/);
  assert.doesNotMatch(text, /None: the run/);
});

test('two resumes: both are listed in order', () => {
  const text = reportFor([
    line('2026-01-01T00:00:00.000Z', 'start', 'Starting run r'),
    line('2026-01-01T01:00:00.000Z', 'tools', 't'),
    line('2026-01-01T01:00:00.002Z', 'resume', 'Resuming run r (3 steps already saved)'),
    line('2026-01-01T03:00:00.000Z', 'scout', 'x'),
    line('2026-01-01T04:00:00.000Z', 'tools', 't'),
    line('2026-01-01T04:00:00.002Z', 'resume', 'Resuming run r (9 steps already saved)')
  ]);
  const first = text.indexOf('last activity at 2026-01-01T00:00:00.000Z (UTC), resumed at 2026-01-01T01:00:00.002Z (UTC) with 3 saved steps');
  const second = text.indexOf('last activity at 2026-01-01T03:00:00.000Z (UTC), resumed at 2026-01-01T04:00:00.002Z (UTC) with 9 saved steps');
  assert.ok(first > -1 && second > first);
});

test('collectFacts passes interruptions through to the rendered report', () => {
  const state = { runId: 'r', steps: {} };
  const base = { stopReason: 's', geminiRequests: 0 };
  const withResume = renderReport(collectFacts(state, { ...base, interruptions: [{ time: '2026-12-23T09:24:20.133Z', steps: 9, stoppedAt: '2026-12-23T09:23:50.000Z' }] }));
  assert.match(withResume, /## Interruptions/);
  assert.match(withResume, /resumed at 2026-12-23T09:24:20\.133Z \(UTC\) with 9 saved steps/);
  const none = renderReport(collectFacts(state, { ...base, interruptions: [] }));
  assert.match(none, /None: the run was not interrupted\./);
  const absent = renderReport(collectFacts(state, base));
  assert.doesNotMatch(absent, /Interruptions/);
});

test('missing log: no Interruptions section and the report still renders', () => {
  const text = reportFor(undefined);
  assert.doesNotMatch(text, /Interruptions/);
  assert.match(text, /## Quality gate/);
  assert.match(text, /## Needs your approval/);
});
