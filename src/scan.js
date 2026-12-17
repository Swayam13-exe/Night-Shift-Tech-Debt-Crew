// Analyses a fix branch on SonarQube Cloud and waits for its quality gate. The
// branch does not need to exist on GitHub, so nothing is pushed before this.

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { run as runProcess } from './proc.js';

const SCANNER = fileURLToPath(new URL('../node_modules/@sonar/scan/bin/sonar-scanner.js', import.meta.url));
const POLL_MS = 5000;
const POLLS = 120;

export async function analyzeBranch({ worktree, branch, config, sonar, env, run = runProcess, sleep = delay }) {
  const workDir = join(worktree, '.scannerwork');
  rmSync(workDir, { recursive: true, force: true });
  const properties = {
    'sonar.host.url': config.sonarHostUrl,
    'sonar.projectKey': config.sonarProjectKey,
    'sonar.organization': config.sonarOrganization,
    'sonar.branch.name': branch
  };
  const args = Object.entries(properties).filter(([, value]) => value)
    .flatMap(([name, value]) => ['-D', `${name}=${value}`]);
  const scan = await run(process.execPath, [SCANNER, ...args], {
    cwd: worktree, env: { ...env, SONAR_TOKEN: config.sonarToken }, timeoutMs: 1_200_000
  });
  const report = join(workDir, 'report-task.txt');
  const taskId = existsSync(report) ? /^ceTaskId=(.+)$/m.exec(readFileSync(report, 'utf8'))?.[1].trim() : undefined;
  rmSync(workDir, { recursive: true, force: true });
  if (!scan.ok || !taskId) {
    const detail = `${scan.stdout}\n${scan.stderr}`.split('\n').filter((line) => /ERROR/.test(line)).slice(0, 3).join(' ');
    return { analysed: false, reason: `SonarQube analysis of the branch failed. ${detail}`.trim() };
  }

  for (let poll = 0; poll < POLLS; poll += 1) {
    const task = await sonar.analysisTask(taskId);
    if (task.status === 'SUCCESS') {
      const gate = await sonar.qualityGate(task.analysisId);
      const failed = (gate.conditions ?? []).filter((condition) => condition.status === 'ERROR')
        .map((condition) => condition.metricKey);
      return { analysed: true, gate: gate.status, failed };
    }
    if (task.status !== 'PENDING' && task.status !== 'IN_PROGRESS') {
      return { analysed: false, reason: `SonarQube analysis ended as ${task.status}` };
    }
    await sleep(POLL_MS);
  }
  return { analysed: false, reason: 'SonarQube did not finish the analysis in time' };
}
