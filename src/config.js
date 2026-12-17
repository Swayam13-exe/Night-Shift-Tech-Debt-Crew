// Every setting the crew reads from the environment. Nothing about the target
// repository, the tokens or the model is hardcoded anywhere else.

export const DEFAULT_MODEL = 'gemini-3.5-flash-lite';

const REQUIRED = ['TARGET_REPO_DIR', 'TARGET_GITHUB_REPO', 'SONAR_TOKEN', 'SONAR_PROJECT_KEY', 'GITHUB_TOKEN'];

const NUMBERS = {
  MAX_FIXES: { key: 'maxFixes', fallback: 5, min: 1 },
  MAX_CYCLES: { key: 'maxCycles', fallback: 0, min: 0 },
  MAX_RUN_HOURS: { key: 'maxRunHours', fallback: 8, min: 1 },
  // The free tier allows 15 requests a minute, so the crew stays below it.
  GEMINI_RPM: { key: 'geminiRpm', fallback: 12, min: 1, max: 14 },
  GEMINI_RPD: { key: 'geminiRpd', fallback: 500, min: 1 },
  GEMINI_MAX_RETRIES: { key: 'geminiMaxRetries', fallback: 4, min: 0 },
  MAX_EFFORT_MINUTES: { key: 'maxEffortMinutes', fallback: 15, min: 1 },
  FIX_TIMEOUT_SECONDS: { key: 'fixTimeoutSeconds', fallback: 900, min: 60 }
};

const TEXT = {
  TARGET_REPO_DIR: { key: 'targetRepoDir' },
  TARGET_GITHUB_REPO: { key: 'targetGithubRepo' },
  TARGET_BASE_BRANCH: { key: 'targetBaseBranch', fallback: 'main' },
  TARGET_TEST_COMMAND: { key: 'targetTestCommand', fallback: 'npm test' },
  TARGET_SETUP_COMMAND: { key: 'targetSetupCommand', fallback: 'npm ci --ignore-scripts' },
  SONAR_TOKEN: { key: 'sonarToken' },
  SONAR_PROJECT_KEY: { key: 'sonarProjectKey' },
  SONAR_HOST_URL: { key: 'sonarHostUrl', fallback: 'https://sonarcloud.io' },
  SONAR_ORGANIZATION: { key: 'sonarOrganization' },
  GITHUB_TOKEN: { key: 'githubToken' },
  GEMINI_MODEL: { key: 'geminiModel', fallback: DEFAULT_MODEL },
  VORTEX_CLOUD: { key: 'vortexCloud' },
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
  return Object.freeze(config);
}
