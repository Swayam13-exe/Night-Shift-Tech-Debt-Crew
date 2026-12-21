// Every setting the crew reads from the environment. Nothing about the target
// repository, the tokens or the model is hardcoded anywhere else.

export const DEFAULT_MODEL = 'gemini-3.5-flash-lite';

const REQUIRED = ['TARGET_REPO_DIR', 'TARGET_GITHUB_REPO', 'FORK_OWNER', 'SONAR_TOKEN', 'SONAR_PROJECT_KEY', 'GITHUB_TOKEN'];

const NUMBERS = {
  MAX_FIXES: { key: 'maxFixes', fallback: 5, min: 1 },
  // Bounds every attempt that was not skipped, verified or not, so failures cannot run up cost.
  MAX_ATTEMPTS: { key: 'maxAttempts', fallback: 10, min: 1 },
  // Verified test pull requests per run. Only the tests job counts here; 0 means none.
  MAX_TEST_PRS: { key: 'maxTestPrs', fallback: 3, min: 0 },
  // A file needs at least this many uncovered lines before the tests job takes it.
  MIN_UNCOVERED_LINES: { key: 'minUncoveredLines', fallback: 10, min: 1 },
  // A file with more uncovered lines than this is skipped by the tests job; 0 means no cap.
  TEST_MAX_UNCOVERED_LINES: { key: 'testMaxUncoveredLines', fallback: 300, min: 0 },
  MAX_CYCLES: { key: 'maxCycles', fallback: 0, min: 0 },
  MAX_RUN_HOURS: { key: 'maxRunHours', fallback: 8, min: 1 },
  // When no job finds work, wait this long and scan again instead of ending; 0 means off.
  RESCAN_MINUTES: { key: 'rescanMinutes', fallback: 0, min: 0, max: 240 },
  // The free tier allows 15 requests a minute, so the crew stays below it.
  GEMINI_RPM: { key: 'geminiRpm', fallback: 12, min: 1, max: 14 },
  GEMINI_RPD: { key: 'geminiRpd', fallback: 500, min: 1 },
  GEMINI_MAX_RETRIES: { key: 'geminiMaxRetries', fallback: 4, min: 0 },
  MAX_EFFORT_MINUTES: { key: 'maxEffortMinutes', fallback: 15, min: 1 },
  FIX_TIMEOUT_SECONDS: { key: 'fixTimeoutSeconds', fallback: 900, min: 60 },
  // How long to wait for a pull request's required checks before calling the fix unverified.
  CHECKS_TIMEOUT_MINUTES: { key: 'checksTimeoutMinutes', fallback: 10, min: 1 }
};

const TEXT = {
  TARGET_REPO_DIR: { key: 'targetRepoDir' },
  TARGET_GITHUB_REPO: { key: 'targetGithubRepo' },
  // Pull requests are opened only in a repository owned by this account.
  FORK_OWNER: { key: 'forkOwner' },
  TARGET_BASE_BRANCH: { key: 'targetBaseBranch', fallback: 'main' },
  // Job types, comma separated: fix, tests.
  JOBS: { key: 'jobs', fallback: 'fix,tests' },
  // Relative folder (inside the target) where the tests job may add or change files.
  TARGET_TEST_DIR: { key: 'targetTestDir', fallback: 'test' },
  // Runs one test file: the file's path is appended. Used by the tests job to run a new test alone.
  TARGET_TEST_FILE_COMMAND: { key: 'targetTestFileCommand', fallback: 'node --test' },
  TARGET_TEST_COMMAND: { key: 'targetTestCommand', fallback: 'npm test' },
  TARGET_SETUP_COMMAND: { key: 'targetSetupCommand', fallback: 'npm ci --ignore-scripts' },
  // KEY=VALUE pairs separated by commas, set for the target's test runs only.
  TARGET_TEST_ENV: { key: 'targetTestEnv' },
  // Rule keys separated by commas. Empty means every rule the planner's checks allow.
  RULE_ALLOWLIST: { key: 'ruleAllowlist' },
  // Names (or parts of names, any case) of the checks a pull request must pass, separated by commas.
  REQUIRED_CHECKS: { key: 'requiredChecks', fallback: 'sonar,commit,eslint,ubuntu' },
  SONAR_TOKEN: { key: 'sonarToken' },
  SONAR_PROJECT_KEY: { key: 'sonarProjectKey' },
  SONAR_HOST_URL: { key: 'sonarHostUrl', fallback: 'https://sonarcloud.io' },
  SONAR_ORGANIZATION: { key: 'sonarOrganization' },
  GITHUB_TOKEN: { key: 'githubToken' },
  GEMINI_MODEL: { key: 'geminiModel', fallback: DEFAULT_MODEL },
  VORTEX_CLOUD: { key: 'vortexCloud' },
  // on or off: whether Omega writes its tool journal in the run folder.
  OMEGA_JOURNAL: { key: 'omegaJournal', fallback: 'on' },
  // Read by src/tools.js.
  GIT_BIN: { key: 'gitBin' },
  TIRION_BIN: { key: 'tirionBin' }
};

const API_KEYS = ['GEMINI_API_KEY', 'GOOGLE_API_KEY'];

export const VARIABLES = [...Object.keys(TEXT), ...API_KEYS, ...Object.keys(NUMBERS)];

function read(env, name) {
  return env[name]?.trim() || undefined;
}

function readNumber(env, name, { fallback, min, max = Number.MAX_SAFE_INTEGER }) {
  const text = read(env, name);
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

function parseTestEnv(text) {
  const env = {};
  for (const pair of (text ?? '').split(',').map((item) => item.trim()).filter(Boolean)) {
    const at = pair.indexOf('=');
    if (at < 1) throw new Error('TARGET_TEST_ENV must be KEY=VALUE pairs separated by commas');
    env[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
  }
  return env;
}

export const JOB_NAMES = ['fix', 'tests'];

function parseJobs(text) {
  const jobs = [...new Set(text.split(',').map((item) => item.trim().toLowerCase()).filter(Boolean))];
  if (jobs.length === 0 || jobs.some((job) => !JOB_NAMES.includes(job))) {
    throw new Error(`JOBS must be a comma list of: ${JOB_NAMES.join(', ')}`);
  }
  return Object.freeze(jobs);
}

function parseSwitch(name, text) {
  const value = text.toLowerCase();
  if (value !== 'on' && value !== 'off') throw new Error(`${name} must be on or off`);
  return value === 'on';
}

/** A relative folder inside the target, written with forward slashes and no "..". */
export function parseTestDir(text) {
  const slashed = text.replaceAll('\\', '/');
  const parts = slashed.split('/').filter((part) => part !== '' && part !== '.');
  const bad = slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed) || parts.length === 0 || parts.includes('..') || parts.some((part) => /[\0:*?"<>|]/.test(part));
  if (bad) throw new Error('TARGET_TEST_DIR must be a relative folder inside the target, without ".."');
  return parts.join('/');
}

/** Reads the settings, naming every missing variable at once. Values are never put in errors. */
export function loadConfig(env = process.env) {
  const missing = REQUIRED.filter((name) => read(env, name) === undefined);
  const geminiApiKey = API_KEYS.map((name) => read(env, name)).find(Boolean);
  if (geminiApiKey === undefined) missing.push(API_KEYS.join(' or '));
  if (missing.length > 0) throw new Error(`Missing environment variables: ${missing.join(', ')}`);

  const config = { geminiApiKey };
  for (const [name, { key, fallback }] of Object.entries(TEXT)) {
    config[key] = read(env, name) ?? fallback;
  }
  for (const [name, rule] of Object.entries(NUMBERS)) {
    config[rule.key] = readNumber(env, name, rule);
  }
  if (config.testMaxUncoveredLines !== 0 && config.minUncoveredLines > config.testMaxUncoveredLines) {
    throw new Error('MIN_UNCOVERED_LINES must not be above TEST_MAX_UNCOVERED_LINES (use 0 for no cap)');
  }
  config.jobs = parseJobs(config.jobs);
  config.omegaJournal = parseSwitch('OMEGA_JOURNAL', config.omegaJournal);
  config.targetTestDir = parseTestDir(config.targetTestDir);
  config.targetTestEnv = Object.freeze(parseTestEnv(config.targetTestEnv));
  config.ruleAllowlist = Object.freeze((config.ruleAllowlist ?? '').split(',').map((item) => item.trim()).filter(Boolean));
  config.requiredChecks = Object.freeze(config.requiredChecks.split(',').map((item) => item.trim()).filter(Boolean));
  if (config.requiredChecks.length === 0) throw new Error('REQUIRED_CHECKS must name at least one check');
  const owner = config.targetGithubRepo.split('/')[0];
  if (owner.toLowerCase() !== config.forkOwner.toLowerCase()) {
    throw new Error('TARGET_GITHUB_REPO must belong to FORK_OWNER: pull requests are only opened in your own fork');
  }
  return Object.freeze(config);
}
