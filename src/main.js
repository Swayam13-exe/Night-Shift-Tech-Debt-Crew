// Entry point: `npm start`. Resumes an unfinished run or starts a new one.

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { runCrew } from './crew.js';
import { createGeminiGate, createGeminiProvider } from './gemini.js';
import { basicAuth } from './git.js';
import { createJournal, createScrubber } from './journal.js';
import { createGitHubClient } from './publish.js';
import { createSonarClient } from './sonar.js';
import { acquireLock, openRun } from './store.js';
import { toolPath } from './tools.js';
import { createWorkspace } from './workspace.js';

const runsDir = fileURLToPath(new URL('../runs', import.meta.url));

const config = loadConfig();
// Resolved before anything starts, so a missing tool stops the crew at once.
const tools = { git: toolPath('git'), tirion: toolPath('tirion') };
const release = acquireLock(runsDir);
try {
  const run = openRun(runsDir);
  const secrets = [config.sonarToken, config.githubToken, config.geminiApiKey, basicAuth(config.githubToken)];
  const journal = createJournal(run.dir, { secrets });
  journal.record('crew', 'tools', `Using git at ${tools.git} and tirion at ${tools.tirion}`, tools);
  const gate = createGeminiGate({
    usageFile: join(runsDir, 'gemini-usage.json'),
    rpm: config.geminiRpm,
    rpd: config.geminiRpd,
    maxRetries: config.geminiMaxRetries,
    onEvent: (event, message) => journal.record('gemini', event, message)
  });
  const sonar = createSonarClient({
    hostUrl: config.sonarHostUrl, token: config.sonarToken,
    projectKey: config.sonarProjectKey, organization: config.sonarOrganization
  });
  const github = createGitHubClient({ repo: config.targetGithubRepo, token: config.githubToken, forkOwner: config.forkOwner });
  const treesDir = join(tmpdir(), 'night-crew', config.targetGithubRepo.replaceAll('/', '-'));
  const result = await runCrew({
    config, run, journal, gate, sonar, github,
    provider: createGeminiProvider({ model: config.geminiModel, apiKey: config.geminiApiKey, gate }),
    workspace: createWorkspace({ config, sonar, github, treesDir }),
    scrub: createScrubber(secrets)
  });
  console.log(`Run ${result.status}: ${result.stopReason}\nReport: ${result.reportFile}`);
} finally {
  release();
}
