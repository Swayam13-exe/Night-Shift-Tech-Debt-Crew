import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DEFAULT_MODEL, VARIABLES, loadConfig } from '../src/config.js';

const base = {
  TARGET_REPO_DIR: 'target',
  TARGET_GITHUB_REPO: 'owner/repo',
  FORK_OWNER: 'owner',
  SONAR_TOKEN: 'fake-sonar',
  SONAR_PROJECT_KEY: 'owner_repo',
  GITHUB_TOKEN: 'fake-github',
  GEMINI_API_KEY: 'fake-gemini'
};

test('fills in defaults', () => {
  const config = loadConfig(base);
  assert.equal(config.geminiModel, DEFAULT_MODEL);
  assert.equal(config.maxFixes, 5);
  assert.equal(config.maxAttempts, 10);
  assert.equal(config.geminiRpd, 500);
  assert.ok(config.geminiRpm < 15);
  assert.equal(config.sonarOrganization, undefined);
});

test('reads the test environment and the rule allowlist', () => {
  const config = loadConfig({
    ...base,
    TARGET_TEST_ENV: 'GIT_CONFIG_COUNT=1, GIT_CONFIG_KEY_0=core.autocrlf,GIT_CONFIG_VALUE_0=false',
    RULE_ALLOWLIST: 'javascript:S7773, javascript:S930'
  });
  assert.deepEqual({ ...config.targetTestEnv }, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'false' });
  assert.deepEqual([...config.ruleAllowlist], ['javascript:S7773', 'javascript:S930']);
  assert.deepEqual({ ...loadConfig(base).targetTestEnv }, {});
  assert.throws(() => loadConfig({ ...base, TARGET_TEST_ENV: 'nonsense' }), /KEY=VALUE/);
});

test('refuses a target repository that the fork owner does not own', () => {
  assert.throws(() => loadConfig({ ...base, TARGET_GITHUB_REPO: 'nodejs/node-core-utils' }), /FORK_OWNER/);
  assert.equal(loadConfig({ ...base, FORK_OWNER: 'OWNER' }).forkOwner, 'OWNER');
});

test('takes the model and fix limit from the environment', () => {
  const config = loadConfig({ ...base, GEMINI_MODEL: 'other-model', MAX_FIXES: '40' });
  assert.equal(config.geminiModel, 'other-model');
  assert.equal(config.maxFixes, 40);
});

test('accepts GOOGLE_API_KEY when GEMINI_API_KEY is blank', () => {
  const config = loadConfig({ ...base, GEMINI_API_KEY: ' ', GOOGLE_API_KEY: 'fake-google' });
  assert.equal(config.geminiApiKey, 'fake-google');
});

test('names every missing variable', () => {
  assert.throws(() => loadConfig({}), /TARGET_REPO_DIR.*SONAR_TOKEN.*GEMINI_API_KEY or GOOGLE_API_KEY/);
});

test('rejects numbers outside their range', () => {
  for (const [name, value] of [['GEMINI_RPM', '15'], ['MAX_FIXES', '0'], ['MAX_CYCLES', '1.5'], ['GEMINI_RPD', 'lots']]) {
    assert.throws(() => loadConfig({ ...base, [name]: value }), new RegExp(name));
  }
});

test('.env.example lists every variable and holds no secrets', () => {
  const text = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  const entries = new Map(text.split(/\r?\n/).filter((line) => /^[A-Z]/.test(line)).map((line) => line.split('=')));
  assert.deepEqual([...entries.keys()].sort(), [...VARIABLES].sort());
  assert.equal(entries.get('TARGET_BASE_BRANCH'), 'main');
  for (const name of ['SONAR_TOKEN', 'GITHUB_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) {
    assert.equal(entries.get(name), '');
  }
});
