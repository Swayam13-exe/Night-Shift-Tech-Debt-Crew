// A crew wired to fakes: no network, no Gemini, no Tirion.

import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { scriptedModel } from '@future-agi/omega-core/testing';
import { runCrew } from '../src/crew.js';
import { createJournal } from '../src/journal.js';
import { openRun } from '../src/store.js';

export const issue = (key, path) => ({
  key, rule: 'javascript:S1128', component: `p:${path}`, message: `unused in ${path}`,
  type: 'CODE_SMELL', severity: 'MINOR', effort: '1min'
});

const ISSUES = [issue('a', 'src/a.js'), issue('b', 'src/b.js'), issue('c', 'src/c.js'), issue('s', 'src/auth.js')];

const reply = (request) => ({
  content: request.agent.id === 'planner' ? '{"veto":[{"key":"c","reason":"needs a decision"}]}' : 'Two fixes.'
});

export async function fakeCrew(runsDir, { issues = ISSUES, config = {}, workspace = {}, github = {}, turns, gate } = {}) {
  const run = openRun(runsDir);
  const journal = createJournal(run.dir);
  const calls = join(runsDir, 'calls.txt');
  const result = await runCrew({
    config: { maxFixes: 5, maxAttempts: 10, maxCycles: 0, maxRunHours: 1, maxEffortMinutes: 15, ...config },
    run,
    journal,
    provider: scriptedModel({ id: 'scripted', turns: turns ?? Array(20).fill(reply) }),
    gate: gate ?? { exhausted: false, usage: () => ({ count: 2 }) },
    sonar: { openIssues: async () => issues },
    github: { findPullRequest: async () => undefined, ...github },
    workspace: {
      sync: async () => {},
      snapshot: () => ({ files: issues.map((item) => item.component.slice(2)), readFile: () => '' }),
      fix: async ({ issue: item }) => {
        appendFileSync(calls, `fix ${item.key}\n`);
        return { committed: true };
      },
      verify: async () => ({ passed: true, tests: 'passed', gate: 'OK' }),
      publish: async ({ issue: item }) => ({ status: 'pull_request', url: `https://github.example/pr/${item.key}`, tests: 'passed', gate: 'OK' }),
      ...workspace
    }
  });
  return { result, run, journal, calls };
}
