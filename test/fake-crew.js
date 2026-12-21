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

/** A SonarQube component_tree entry for a file with `uncovered` uncovered lines. */
export const coverageFile = (path, uncovered) => ({
  key: `p:${path}`, path,
  measures: [{ metric: 'uncovered_lines', value: String(uncovered) }, { metric: 'lines_to_cover', value: '100' }, { metric: 'coverage', value: '40' }]
});

export async function fakeCrew(runsDir, { issues = ISSUES, config = {}, workspace = {}, github = {}, sonar = {}, coverage = [], turns, gate, scrub, now, sleep } = {}) {
  const run = openRun(runsDir);
  const journal = createJournal(run.dir);
  const calls = join(runsDir, 'calls.txt');
  const result = await runCrew({
    config: {
      jobs: ['fix'], maxFixes: 5, maxTestPrs: 3, minUncoveredLines: 10, targetTestDir: 'test',
      maxAttempts: 10, maxCycles: 0, maxRunHours: 1, maxEffortMinutes: 15, ...config
    },
    run,
    journal,
    ...(scrub ? { scrub } : {}),
    ...(now ? { now } : {}),
    ...(sleep ? { sleep } : {}),
    provider: scriptedModel({ id: 'scripted', turns: turns ?? Array(20).fill(reply) }),
    gate: gate ?? { exhausted: false, usage: () => ({ count: 2 }) },
    sonar: { openIssues: async () => issues, coverageFiles: async () => coverage, ...sonar },
    github: { findPullRequest: async () => undefined, openPullRequestFiles: async () => [], ...github },
    workspace: {
      sync: async () => {},
      snapshot: () => ({ files: [...issues.map((item) => item.component.slice(2)), ...coverage.map((item) => item.path)], readFile: () => '' }),
      writeTests: async ({ path }) => {
        appendFileSync(calls, `tests ${path}\n`);
        return { committed: true, files: [`test/${path.split('/').at(-1)}`] };
      },
      verifyTests: async () => ({ passed: true, tests: 'passed', gate: 'not run', summary: 'no new failures (0 known failing on the clean base)' }),
      publishTests: async ({ path }) => ({ status: 'pull_request', url: `https://github.example/pr/tests-${path}`, tests: 'passed', gate: 'OK', coverage: { main: 41, pr: 78.5 } }),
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
