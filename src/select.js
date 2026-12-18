// The planner's safety rules. An issue is chosen only when every rule passes;
// otherwise the first failing rule is the logged reason.

import { posix } from 'node:path';

const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|java|kt|go|rb|cs|php)$/i;
export const TEST_PATH = /(?:(?:^|\/)(?:tests?|__tests__|spec)\/|[._-](?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+\.py$|Tests?\.(?:java|kt|cs)$)/;
const GENERATED = /(?:(?:^|\/)(?:vendor|dist|build|node_modules|generated|third_party)\/|\.min\.|\.d\.ts$)/i;
const SENSITIVE = /(?:(?:^|\/)(?:\.github|migrations?|infra|deploy)\/|auth|crypt|passw|secret|token|payment|billing|\.config\.)/i;
// Fixes that cannot change behaviour in a meaningful way, so the build and the
// analysis are enough to check them even without a test of their own.
const MECHANICAL_RULES = new Set(['S1116', 'S1128', 'S125', 'S1481', 'S7772']);

function stem(path) {
  return posix.basename(path).replace(/\.[^.]+$/, '');
}

function testedStem(testPath) {
  return stem(testPath).replace(/(?:[._-](?:test|spec)|Tests?)$/, '').replace(/^test_/, '');
}

function importsFile(testSource, testPath, path) {
  const target = path.replace(/\.[^./]+$/, '');
  return [...testSource.matchAll(/(?:from|import|require)[\s(]*['"](\.{1,2}\/[^'"]+)['"]/g)]
    .some(([, spec]) => posix.join(posix.dirname(testPath), spec).replace(/\.[^./]+$/, '') === target);
}

/** True when a test is named after the file or imports it directly. */
export function hasTests(path, files, readFile) {
  return files.filter((file) => TEST_PATH.test(file) && CODE_FILE.test(file))
    .some((file) => testedStem(file) === stem(path) || importsFile(readFile(file), file, path));
}

const RULES = [
  [
    (c, { allowedRules }) => allowedRules.length > 0 && !allowedRules.includes(c.rule),
    () => 'rule is not on the allowlist for this target'
  ],
  [(c) => c.security, () => 'security issue: needs a person'],
  [(c) => c.severity === 'BLOCKER', () => 'blocker severity: too risky to fix unattended'],
  [(c, { maxMinutes }) => c.minutes > maxMinutes, (c, { maxMinutes }) => `effort is over ${maxMinutes} minutes`],
  [(c, { files }) => !files.includes(c.path), () => 'file is not in the repository'],
  [(c) => !CODE_FILE.test(c.path), () => 'not a source code file'],
  [(c) => TEST_PATH.test(c.path), () => 'test file: changing it would weaken the check'],
  [(c) => GENERATED.test(c.path), () => 'generated or vendored file'],
  [(c) => SENSITIVE.test(c.path), () => 'sensitive area (auth, secrets, payments, CI or config)'],
  [
    (c, { files, readFile }) => !MECHANICAL_RULES.has(c.rule.split(':').at(-1)) && !hasTests(c.path, files, readFile),
    () => 'no tests cover the file and the rule is not a mechanical one'
  ]
];

/** Splits ranked candidates into those safe to fix and those skipped. */
export function selectSafe(candidates, { files, readFile, maxMinutes, allowedRules = [] }) {
  const context = { files, readFile, maxMinutes, allowedRules };
  const selected = [];
  const skipped = [];
  for (const candidate of candidates) {
    const rule = RULES.find(([fails]) => fails(candidate, context));
    if (rule) skipped.push({ key: candidate.key, path: candidate.path, reason: rule[1](candidate, context) });
    else selected.push(candidate);
  }
  return { selected, skipped };
}
