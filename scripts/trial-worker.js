// A real end-to-end trial of the Tirion worker on a throwaway repository:
//   node --env-file=.env scripts/trial-worker.js
// With SONAR_TOKEN, SONAR_ORGANIZATION and SONAR_PROJECT_KEY set it also gives
// the worker Vortex, and reports whether Vortex was ready.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixPrompt, runTirion, workerEnv } from '../src/tirion.js';
import { toolPath } from '../src/tools.js';

const { SONAR_TOKEN, SONAR_ORGANIZATION, SONAR_PROJECT_KEY, VORTEX_CLOUD = 'eu' } = process.env;
const vortex = SONAR_TOKEN && SONAR_ORGANIZATION && SONAR_PROJECT_KEY
  ? { token: SONAR_TOKEN, cloud: VORTEX_CLOUD, organization: SONAR_ORGANIZATION, projectKey: SONAR_PROJECT_KEY }
  : undefined;

const repo = mkdtempSync(join(tmpdir(), 'crew-trial-'));
const git = (...args) => execFileSync(toolPath('git'), args, { cwd: repo, encoding: 'utf8' });
mkdirSync(join(repo, 'src'));
mkdirSync(join(repo, 'test'));
writeFileSync(join(repo, 'package.json'), '{ "type": "module", "scripts": { "test": "node --test" } }\n');
writeFileSync(join(repo, 'src', 'sum.js'), "import { join } from 'node:path';\n\nexport const sum = (a, b) => a + b;\n");
writeFileSync(join(repo, 'test', 'sum.test.js'),
  "import assert from 'node:assert';\nimport { test } from 'node:test';\nimport { sum } from '../src/sum.js';\n\ntest('sum', () => assert.equal(sum(1, 2), 3));\n");
git('init', '--quiet');
git('add', '.');
git('-c', 'user.name=trial', '-c', 'user.email=trial@localhost', 'commit', '--quiet', '-m', 'trial');

if (vortex) {
  const status = spawnSync(toolPath('tirion'), ['vortex', 'status', '--json'], { cwd: repo, env: workerEnv(process.env, vortex), encoding: 'utf8' });
  console.log('vortex status:', status.stdout || status.stderr);
} else {
  console.log('vortex: not tried (SONAR_TOKEN, SONAR_ORGANIZATION or SONAR_PROJECT_KEY is missing)');
}

const result = await runTirion({
  prompt: fixPrompt({ rule: 'javascript:S1128', path: 'src/sum.js', line: 1, message: "Remove this unused import of 'join'." }),
  worktree: repo,
  workDir: mkdtempSync(join(tmpdir(), 'crew-trial-work-')),
  timeoutSeconds: 300,
  vortex
});
console.log('worker:', JSON.stringify(result, null, 2));
console.log('changed:', git('status', '--porcelain'));
console.log('tests exit:', spawnSync(process.execPath, ['--test'], { cwd: repo }).status);
