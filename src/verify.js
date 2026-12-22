// The verifier's local checks, in order. The first failure wins, and only a
// result with passed: true may be pushed as a draft pull request. The quality gate
// is read later, per pull request (src/review.js), so it is 'not run' here.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { changedFiles, git } from './git.js';
import { run as runProcess } from './proc.js';
import { CODE_FILE } from './select.js';
import { looksLikeTmpRace, newFailures, parseFailures } from './testresults.js';

const ANSI = /\u001B\[[0-9;]*[A-Za-z]/g;
const ERROR_LINE = /\b(?:not ok|error|failed|failure|assert\w*|expected|cannot|unexpected)\b|✖/i;

/**
 * The first failing line or error message of a run's output, at most 300 characters, or
 * undefined when there is no output. Not masked here: the crew scrubs it before it is saved.
 */
export function firstErrorLine(output) {
  const lines = outputLines(output);
  const line = lines.find((item) => ERROR_LINE.test(item)) ?? lines[0];
  return line === undefined ? undefined : line.slice(0, 300);
}

const outputLines = (output) => String(output ?? '').replaceAll(ANSI, '').split('\n').map((line) => line.trim()).filter(Boolean);

/** The output from its first error line on, at most 2000 characters: what a repair is given. Not masked here. */
export function failureExcerpt(output) {
  const lines = outputLines(output);
  const from = lines.findIndex((item) => ERROR_LINE.test(item));
  return lines.slice(Math.max(0, from)).join('\n').slice(0, 2000);
}

/**
 * Runs the target's tests. A run that fails only because of the known tmp-N race is
 * repeated once. `failing` is null when the run failed without naming a test.
 */
export async function runTests({ config, worktree, env, run = runProcess, cleanup }) {
  const options = { cwd: worktree, env: { ...env, ...config.targetTestEnv }, shell: true, timeoutMs: config.fixTimeoutSeconds * 1000 };
  let result = await run(config.targetTestCommand, [], options);
  let output = `${result.stdout}\n${result.stderr}`;
  if (!result.ok && !result.timedOut && looksLikeTmpRace(output)) {
    // The race leaves test/unit/tmp-N behind. Repeating on top of it fails the same way.
    await cleanup?.();
    result = await run(config.targetTestCommand, [], options);
    output = `${result.stdout}\n${result.stderr}`;
  }
  const failing = parseFailures(output);
  return {
    ok: result.ok, timedOut: result.timedOut, failing: result.ok ? [] : (failing.length > 0 ? failing : null),
    ...(result.ok ? {} : { detail: firstErrorLine(output) })
  };
}

export const SWAP_REASON = 'isNaN/isFinite swap changes behavior for non-numbers';

/** True when a diff turns a bare isNaN( or isFinite( call into the Number. version. */
export function swapsNumberGlobals(diff) {
  const lines = String(diff).split('\n');
  const removed = lines.filter((line) => line.startsWith('-') && !line.startsWith('---'));
  const added = lines.filter((line) => line.startsWith('+') && !line.startsWith('+++'));
  return ['isNaN', 'isFinite'].some((name) =>
    removed.some((line) => new RegExp(String.raw`(?<![\w.$])${name}\s*\(`).test(line)) &&
    added.some((line) => new RegExp(String.raw`\bNumber\.${name}\s*\(`).test(line)));
}

/** `env` must not hold the crew's secrets: the tests run code the worker has edited. */
export async function verifyFix({ testBaseline = [], worktree, config, env, run = runProcess, cleanup }) {
  const result = { passed: false, tests: 'not run', gate: 'not run' };
  const before = (await changedFiles(worktree)).map((file) => file.path);

  // Checked before any test runs: the swap passes tests that never feed it a non-number.
  if (swapsNumberGlobals(await git(worktree, ['show', 'HEAD', '--format=', '--unified=0', '--no-renames']))) {
    return { ...result, skipped: true, reason: SWAP_REASON };
  }

  return judgeSuite({ testBaseline, worktree, config, env, run, cleanup, before, result });
}

/** The full suite against the clean-base baseline: a change passes if it adds no failing test beyond it. */
async function judgeSuite({ testBaseline, worktree, config, env, run, cleanup, before, result }) {
  const tests = await runTests({ config, worktree, env, run, cleanup });
  const added = tests.ok ? [] : (tests.failing ?? ['unnamed failure']);
  const beyond = tests.failing === null ? added : newFailures(added, testBaseline);
  result.tests = tests.ok || beyond.length === 0 ? 'passed' : 'failed';
  const detail = tests.detail === undefined ? {} : { detail: tests.detail };
  if (tests.timedOut) return { ...result, reason: 'the tests timed out', ...detail };
  if (result.tests === 'failed') return { ...result, reason: `the tests failed${tests.failing === null ? '' : `, beyond the baseline: ${beyond.slice(0, 3).join('; ')}`}`, ...detail };

  const touched = (await changedFiles(worktree)).filter((file) => file.status !== '??' && !before.includes(file.path));
  if (touched.length > 0) return { ...result, reason: `the tests modified tracked files: ${touched.map((file) => file.path).join(', ')}` };

  const failing = tests.failing ?? [];
  const summary = `no new failures (${testBaseline.length} known failing on the clean base)`;
  return { ...result, passed: true, summary, failing: failing.length };
}

const SAFE_PATH = /^[\w./-]+$/;
const SKIPPED_TEST = /\.(?:skip|only|todo)\b|\bx(?:it|describe)\s*\(|\b(?:skip|todo|only)\s*:\s*(?:true|['"`])/;
// Tested on text with all white space removed, so the layout of the test does not matter.
const EMPTY_TEST = /\b(?:it|test)\(['"`][^'"`]*['"`],(?:async)?(?:\([^()]*\)=>|function\([^()]*\))\{\}\)/;
const ASSERTION = /\b(?:assert(?:\.\w+)*|expect|t\.assert(?:\.\w+)*|t\.(?:equal|deepEqual|ok|throws|rejects|is|same|match|true|false))\s*\(/;
const TOKEN_SHAPES = [
  /\bgh[opsur]_[A-Za-z0-9]{20,}/, /\bgithub_pat_[A-Za-z0-9_]{20,}/, /\bAIza[\w-]{30,}/, /\bsq[pua]_[0-9a-f]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, /\bAKIA[0-9A-Z]{16}\b/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[\w.-]{20,}/
];

const isWordChar = (char) => {
  if (char === undefined) return false;
  const code = char.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
};
const isSpaceChar = (char) => char !== undefined && char.trim() === '';
const isQuote = (char) => char === "'" || char === '"' || char === '`';
const skipSpace = (text, at) => {
  let place = at;
  while (isSpaceChar(text[place])) place += 1;
  return place;
};

const SECRET_WORDS = ['token', 'secret', 'passw', 'api_key', 'api-key', 'apikey'];

/** After a secret-like name: an optional quote, then : or =, then a quoted value of 24 or more key characters. */
function secretValueAfter(text, at) {
  let place = at;
  if (text[place] === '"' || text[place] === "'") place += 1;
  place = skipSpace(text, place);
  if (text[place] !== ':' && text[place] !== '=') return false;
  place = skipSpace(text, place + 1);
  if (text[place] !== '"' && text[place] !== "'") return false;
  place += 1;
  const start = place;
  while (place < text.length && (isWordChar(text[place]) || '+/=-'.includes(text[place]))) place += 1;
  return place - start >= 24 && (text[place] === '"' || text[place] === "'");
}

/** True for text such as `apiKey: "<24+ key characters>"`. Linear time; names match in any ASCII case. */
export function looksLikeSecretAssignment(text) {
  const lower = String(text).replaceAll(/[A-Z]/g, (char) => char.toLowerCase());
  let runEnd = -1;
  for (let at = 0; at < lower.length; at += 1) {
    const word = SECRET_WORDS.find((name) => lower.startsWith(name, at));
    if (word === undefined) continue;
    let end = at + word.length;
    if (end <= runEnd) continue; // the same run of word characters was already judged
    while (isWordChar(lower[end])) end += 1;
    runEnd = end;
    if (secretValueAfter(lower, end)) return true;
  }
  return false;
}

const IMPORT_WORDS = ['from', 'import', 'require'];

/** The quoted specifier after from, import or require at `at`, as { text, end }, or undefined. */
function specifierAfter(text, at) {
  let place = skipSpace(text, at);
  if (text[place] === '(') place = skipSpace(text, place + 1);
  if (!isQuote(text[place])) return undefined;
  place += 1;
  const start = place;
  while (place < text.length && !isQuote(text[place]) && text[place] !== '\n') place += 1;
  if (place === start || !isQuote(text[place])) return undefined;
  return { text: text.slice(start, place), end: place + 1 };
}

/**
 * The quoted specifiers that follow from, import or require. By default a match is not
 * searched again; with `overlap` every keyword is tried on its own. Linear time.
 */
export function importSpecifiers(text, { overlap = false } = {}) {
  const found = [];
  for (let at = 0; at < text.length;) {
    const word = IMPORT_WORDS.find((name) => text.startsWith(name, at));
    const spec = word !== undefined && !isWordChar(text[at - 1]) ? specifierAfter(text, at + word.length) : undefined;
    if (spec === undefined) {
      at += 1;
    } else {
      found.push(spec.text);
      at = overlap ? at + 1 : spec.end;
    }
  }
  return found;
}

const NETWORK_MODULES = ['http', 'https', 'net', 'dns', 'tls', 'child_process'];

function isNetworkSpecifier(spec) {
  const name = spec.startsWith('node:') ? spec.slice('node:'.length) : spec;
  return NETWORK_MODULES.some((module) => {
    if (!name.startsWith(module)) return false;
    const rest = name.slice(module.length);
    return rest === '' || (rest[0] === '/' && rest.length > 1 && [...rest.slice(1)].every((char) => char === '/' || isWordChar(char)));
  });
}

/** True when the line imports or requires http, https, net, dns, tls or child_process (node: optional, sub-paths too). */
export const importsNetworkModule = (line) => importSpecifiers(line, { overlap: true }).some(isNetworkSpecifier);

/** Entries of `git diff --raw -z`: { status, oldMode, newMode, paths }. */
export function parseRaw(output) {
  const parts = String(output).split('\0');
  const entries = [];
  for (let at = 0; at < parts.length; at += 1) {
    if (!parts[at].startsWith(':')) continue;
    const [oldMode, newMode, , , status] = parts[at].slice(1).split(' ');
    const count = /^[RC]/.test(status) ? 2 : 1;
    entries.push({ status, oldMode, newMode, paths: parts.slice(at + 1, at + 1 + count) });
    at += count;
  }
  return entries;
}

/** Added lines and the number of removed lines per file of a `git diff -U0`. */
export function parseDiff(diff) {
  const files = new Map();
  let current;
  let header = false;
  let next = 0;
  for (const line of String(diff).split('\n')) {
    if (line.startsWith('diff --git ')) {
      header = true;
      current = undefined;
    } else if (line.startsWith('@@')) {
      header = false;
      next = Number(/\+(\d+)/.exec(line)?.[1] ?? 0);
    } else if (header) {
      if (line.startsWith('+++ ') && line !== '+++ /dev/null') {
        current = { added: [], numbers: [], removed: 0 };
        files.set(line.slice(4).replace(/^b\//, ''), current);
      }
    } else if (current && line.startsWith('+')) {
      current.added.push(line.slice(1));
      current.numbers.push(next);
      next += 1;
    } else if (current && line.startsWith('-')) current.removed += 1;
  }
  return files;
}

function entryProblem({ status, oldMode, newMode, paths }, testDir) {
  if (status.startsWith('D')) return `the worker deleted a file: ${paths[0]}`;
  if (/^[RC]/.test(status)) return `the worker renamed or copied a file: ${paths.join(' -> ')}`;
  if (oldMode === '120000' || newMode === '120000') return `the worker added or changed a symlink: ${paths[0]}`;
  if (status !== 'A' && status !== 'M') return `the worker made a change of type ${status}: ${paths[0]}`;
  if (newMode !== '100644' || (status === 'M' && oldMode !== newMode)) return `the worker changed a file mode: ${paths[0]}`;
  const [path] = paths;
  const clean = posix.normalize(path.replaceAll('\\', '/'));
  if (posix.isAbsolute(clean) || !clean.startsWith(`${testDir}/`) || clean.split('/').includes('..')) {
    return `the worker changed a file outside ${testDir}/: ${path}`;
  }
  if (!SAFE_PATH.test(path)) return `the worker used unusual characters in a path: ${path}`;
  return undefined;
}

/**
 * The first reason a tests change may not be pushed, or undefined. `entries` come from
 * parseRaw, `diff` is the unified=0 diff of the same change. Content rules read only the added lines;
 * only the load check reads the whole resulting file, through `readContent(path)` (added lines when absent).
 */
export function checkTestChange({ entries, diff, testDir, sourcePath, packageName, readContent }) {
  if (entries.length === 0) return 'the worker changed nothing';
  for (const entry of entries) {
    const problem = entryProblem(entry, testDir);
    if (problem) return problem;
  }
  const files = parseDiff(diff);
  for (const { paths: [path] } of entries) {
    const { added = [], numbers = [], removed = 0 } = files.get(path) ?? {};
    const text = added.join('\n');
    if (removed > 0) return `the worker removed or changed ${removed} existing line(s) in ${path}`;
    if (added.some((line) => line.endsWith('\r'))) return `the worker used Windows line endings in ${path}`;
    if (SKIPPED_TEST.test(text)) return `the worker added a skipped, only or todo test in ${path}`;
    if (EMPTY_TEST.test(text.replaceAll(/\s+/g, ''))) return `the worker added an empty test in ${path}`;
    if (TOKEN_SHAPES.some((shape) => shape.test(text)) || looksLikeSecretAssignment(text)) return `the worker added a token-shaped string in ${path}`;
    const outside = added.findIndex((line) => importsNetworkModule(line) || NETWORK.some((shape) => shape.test(line)));
    if (outside !== -1) return `line ${numbers[outside]} of ${path} uses the network or starts a process (http, https, net, dns, tls, child_process, fetch, XMLHttpRequest)`;
    const trivial = added.findIndex((line) => TRIVIAL.some((shape) => shape.test(line)));
    if (trivial !== -1) return `line ${numbers[trivial]} of ${path} holds a trivial assertion that cannot fail`;
    if (!ASSERTION.test(text)) return `the added lines of ${path} hold no assertion call`;
  }
  if (sourcePath !== undefined) {
    const loads = entries.some(({ paths: [path] }) => {
      const whole = readContent?.(path);
      const lines = typeof whole === 'string' ? whole.split('\n') : (files.get(path) ?? {}).added ?? [];
      return loadsSource(lines, path, sourcePath, packageName);
    });
    if (!loads) return `the new tests do not load ${sourcePath}`;
  }
  return undefined;
}

const NETWORK = [
  /(?<![\w$.])fetch\s*\(/, /\b(?:globalThis|global|window|self)\.fetch\s*\(/, /\bXMLHttpRequest\b/
];
const LITERAL = String.raw`(true|false|null|undefined|-?\d+(?:\.\d+)?|'[^'\n]*'|"[^"\n]*"|\x60[^\x60\n]*\x60|[\w$]+(?:\.[\w$]+)*)`;
const TRIVIAL = [
  /\bassert(?:\.ok)?\s*\(\s*(?:true|1|'[^'\n]+'|"[^"\n]+")\s*[,)]/,
  new RegExp(String.raw`\bassert\.(?:equal|strictEqual|deepEqual|deepStrictEqual)\s*\(\s*${LITERAL}\s*,\s*\1\s*[,)]`),
  new RegExp(String.raw`\bexpect\s*\(\s*${LITERAL}\s*\)\s*\.(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)`),
  /\bexpect\s*\(\s*true\s*\)\s*\.toBeTruthy\s*\(\s*\)/, /\bexpect\s*\(\s*false\s*\)\s*\.toBeFalsy\s*\(\s*\)/
];

const withoutExtension = (path) => path.replace(/\.[cm]?[jt]sx?$/, '');

/** True when added lines import or require the source file: by relative path (extension optional) or package name. */
export function loadsSource(added, testPath, sourcePath, packageName) {
  const target = withoutExtension(sourcePath);
  const targets = new Set([target, ...(target.endsWith('/index') ? [target.slice(0, -'/index'.length)] : [])]);
  const text = added.join('\n');
  for (const spec of importSpecifiers(text)) {
    if (spec.startsWith('.')) {
      if (targets.has(withoutExtension(posix.join(posix.dirname(testPath), spec)))) return true;
    } else if (packageName && (spec === packageName || withoutExtension(spec).startsWith(`${packageName}/`) && targets.has(withoutExtension(spec.slice(packageName.length + 1))))) {
      return true;
    }
  }
  return false;
}

/**
 * Local checks of the committed tests change, in order: what it touches and adds, the changed
 * test files run alone twice, then the full suite against the clean-base baseline.
 * `env` must not hold the crew's secrets. `base` is the commit before the tests commit.
 */
export async function verifyTests({ testBaseline = [], worktree, config, env, run = runProcess, cleanup, base = 'HEAD~1', path: sourcePath }) {
  const result = { passed: false, tests: 'not run', gate: 'not run' };
  const reject = (reason) => ({ ...result, rejected: true, reason });
  const before = (await changedFiles(worktree)).map((file) => file.path);

  const entries = parseRaw(await git(worktree, ['diff', '--raw', '-z', '-M', '-C', '--no-abbrev', base, 'HEAD']));
  const diff = await git(worktree, ['-c', 'core.quotePath=false', 'diff', '--unified=0', '--no-color', '-M', '-C', base, 'HEAD']);
  let packageName;
  try {
    packageName = JSON.parse(readFileSync(join(worktree, 'package.json'), 'utf8')).name;
  } catch {
    packageName = undefined; // no package name to accept
  }
  const readContent = (file) => {
    try {
      return readFileSync(join(worktree, file), 'utf8');
    } catch {
      return undefined;
    }
  };
  const problem = checkTestChange({ entries, diff, testDir: config.targetTestDir, sourcePath, packageName, readContent });
  if (problem) return reject(problem);

  const options = { cwd: worktree, env: { ...env, ...config.targetTestEnv }, shell: true, timeoutMs: config.fixTimeoutSeconds * 1000 };
  const changed = entries.map((entry) => entry.paths[0]).filter((path) => CODE_FILE.test(path));
  if (changed.length === 0) return reject('no test file was added or changed');
  for (const path of changed) {
    for (const attempt of [1, 2]) {
      const alone = await run(`${config.targetTestFileCommand} ${path}`, [], options);
      const detail = firstErrorLine(`${alone.stdout}\n${alone.stderr}`);
      const extra = detail === undefined ? {} : { detail };
      if (alone.timedOut) return { ...result, reason: `${path} timed out when run alone (run ${attempt} of 2)`, ...extra };
      if (!alone.ok) return { ...result, tests: 'failed', reason: `${path} failed when run alone (run ${attempt} of 2)`, ...extra, excerpt: failureExcerpt(`${alone.stdout}\n${alone.stderr}`) };
      await cleanup?.();
    }
  }
  const suite = await judgeSuite({ testBaseline, worktree, config, env, run, cleanup, before, result });
  return suite.passed ? { ...suite, summary: `${suite.summary}; ${changed.join(', ')} passed alone, twice`, testFiles: changed } : suite;
}

const slashes = (path) => String(path).replaceAll('\\', '/').replace(/^\.\//, '');

/**
 * Reads the lines of `sourcePath` from lcov text: { covered, total } or undefined. The SF path is matched
 * to the source by normalised path suffix, so an absolute or a relative record both match.
 */
export function readLcov(text, sourcePath) {
  const target = slashes(sourcePath);
  for (const record of String(text ?? '').split('end_of_record')) {
    const file = /^SF:(.+)$/m.exec(record)?.[1]?.trim();
    if (file === undefined) continue;
    const name = slashes(file);
    if (name !== target && !name.endsWith(`/${target}`) && !target.endsWith(`/${name}`)) continue;
    const total = Number(/^LF:(\d+)/m.exec(record)?.[1]);
    const covered = Number(/^LH:(\d+)/m.exec(record)?.[1]);
    if (Number.isInteger(total) && Number.isInteger(covered) && total > 0 && covered <= total) return { covered, total };
  }
  return undefined;
}

/**
 * Runs the target's own ESLint (already installed, nothing is fetched) on only the given test files.
 * Returns "lint failed: <rule> at <file>:<line>" for the first error, or undefined when it is clean or
 * cannot run (no eslint, no config, a timeout, unreadable output): only a real lint error stops a push.
 */
export async function lintTests({ worktree, files, env, config, run = runProcess }) {
  const list = (files ?? []).filter((file) => SAFE_PATH.test(file));
  if (list.length === 0) return undefined;
  const timeoutMs = Math.min(config.fixTimeoutSeconds * 1000, 120_000);
  const result = await run(`npx --no-install eslint --format json -- ${list.join(' ')}`, [], { cwd: worktree, env: { ...env, ...config.targetTestEnv }, shell: true, timeoutMs });
  if (result.timedOut || result.ok) return undefined;
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(report)) return undefined;
  for (const file of report) {
    const message = (file?.messages ?? []).find((item) => item?.severity === 2);
    if (!message) continue;
    const name = slashes(file.filePath ?? '');
    const shown = list.find((path) => name.endsWith(`/${path}`) || name === path) ?? name.split('/').at(-1);
    return `lint failed: ${message.ruleId ?? 'parse error'} at ${shown}:${message.line ?? 0}`;
  }
  return undefined;
}

const LOCAL_LIMIT_MS = 120_000;

/**
 * Runs the new test file alone with node coverage restricted to the target file and returns
 * { measured: true, percent, covered, total }, or { measured: false } on any failure. Informational:
 * it never throws and never decides pass or fail. The lcov report goes to a temporary folder outside the worktree.
 */
export async function localCoverage({ worktree, config, testPath, sourcePath, env, run = runProcess, cleanup }) {
  const unmeasured = { measured: false };
  let folder;
  try {
    if (!testPath || !sourcePath || !SAFE_PATH.test(testPath) || !SAFE_PATH.test(sourcePath)) return unmeasured;
    folder = mkdtempSync(join(tmpdir(), 'local-coverage-'));
    const report = join(folder, 'lcov.info');
    const command = `${config.targetTestFileCommand} --experimental-test-coverage --test-coverage-include=${slashes(sourcePath)} --test-reporter=lcov --test-reporter-destination="${report}" ${testPath}`;
    const timeoutMs = Math.min(config.fixTimeoutSeconds * 1000, LOCAL_LIMIT_MS);
    const result = await run(command, [], { cwd: worktree, env: { ...env, ...config.targetTestEnv }, shell: true, timeoutMs });
    if (result.timedOut || !result.ok || !existsSync(report)) return unmeasured;
    const lines = readLcov(readFileSync(report, 'utf8'), sourcePath);
    if (!lines) return unmeasured;
    return { measured: true, percent: Math.round((lines.covered / lines.total) * 1000) / 10, covered: lines.covered, total: lines.total };
  } catch {
    return unmeasured;
  } finally {
    try {
      if (folder) rmSync(folder, { recursive: true, force: true });
      await cleanup?.();
    } catch {
      // a folder that will not go must not hide the result
    }
  }
}
