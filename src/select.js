// The planner's safety rules. An issue is chosen only when every rule passes;
// otherwise the first failing rule is the logged reason.

import { createHash } from 'node:crypto';
import { posix } from 'node:path';

export const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|java|kt|go|rb|cs|php)$/i;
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

/** The branch of a file's test pull request: a short hash of the path keeps it stable across runs. */
export const testBranchFor = (path) => `crew/tests-${createHash('sha1').update(path).digest('hex').slice(0, 8)}`;

/**
 * Splits files ranked by uncovered lines into those the tests job may take and those
 * skipped, each skip with its first failing reason. `held(path)` returns a reason when
 * another job holds the file. Whether a crew test pull request exists is asked by the crew.
 */
export function selectTestTargets(ranked, { files, testDir, minLines, maxLines = 0, held = () => undefined }) {
  const inRepository = new Set(files);
  const selected = [];
  const skipped = [];
  for (const file of ranked) {
    const reason = [
      () => file.uncoveredLines < minLines && `only ${file.uncoveredLines} uncovered lines (needs ${minLines})`,
      () => maxLines > 0 && file.uncoveredLines > maxLines && `too many uncovered lines (${file.uncoveredLines}, cap ${maxLines})`,
      () => !inRepository.has(file.path) && 'file is not in the repository',
      () => !CODE_FILE.test(file.path) && 'not a source code file',
      () => (TEST_PATH.test(file.path) || file.path.startsWith(`${testDir}/`)) && 'test file',
      () => GENERATED.test(file.path) && 'generated or vendored file',
      () => held(file.path)
    ].map((check) => check()).find(Boolean);
    if (reason) skipped.push({ path: file.path, reason });
    else selected.push(file);
  }
  return { selected, skipped };
}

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
