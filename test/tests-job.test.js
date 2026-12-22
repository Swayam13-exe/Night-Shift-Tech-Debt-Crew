import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { commitTests, testsTitle } from '../src/change.js';
import { git } from '../src/git.js';
import { createGitHubClient, publishFix } from '../src/publish.js';
import { reviewPullRequest } from '../src/review.js';
import { selectTestTargets, testBranchFor } from '../src/select.js';
import { testPrompt } from '../src/tirion.js';
import { checkTestChange, firstErrorLine, importSpecifiers, importsNetworkModule, lintTests, loadsSource, localCoverage, looksLikeSecretAssignment, parseDiff, parseRaw, readLcov, verifyTests as verifyChange } from '../src/verify.js';

const verifyTests = (options) => verifyChange({ path: 'lib/a.js', ...options });

const testDir = 'test';
const GOOD = 'const assert = require("node:assert/strict");\nconst { add } = require("../lib/a");\n\ntest("adds", () => {\n  assert.equal(add(1, 2), 3);\n});';

// ---- selection -------------------------------------------------------------

const ranked = (...items) => items.map(([path, uncoveredLines]) => ({ path, uncoveredLines, linesToCover: 100, coverage: 10 }));
const repoFiles = ['lib/a.js', 'lib/b.js', 'lib/small.js', 'lib/held.js', 'lib/x.test.js', 'dist/out.js', 'README.md', 'test/helper.js'];

test('skips files with too few lines, not source, test, generated, missing or held', () => {
  const { selected, skipped } = selectTestTargets(
    ranked(['lib/a.js', 50], ['lib/small.js', 9], ['README.md', 40], ['test/helper.js', 40], ['lib/x.test.js', 30],
      ['dist/out.js', 30], ['lib/gone.js', 30], ['lib/held.js', 20], ['lib/b.js', 10]),
    { files: repoFiles, testDir, minLines: 10, held: (path) => (path === 'lib/held.js' ? 'another fix in this file is waiting for review' : undefined) }
  );
  assert.deepEqual(selected.map((file) => file.path), ['lib/a.js', 'lib/b.js']);
  const reasons = Object.fromEntries(skipped.map((item) => [item.path, item.reason]));
  assert.match(reasons['lib/small.js'], /only 9 uncovered lines/);
  assert.equal(reasons['README.md'], 'not a source code file');
  assert.equal(reasons['test/helper.js'], 'test file');
  assert.equal(reasons['lib/x.test.js'], 'test file');
  assert.equal(reasons['dist/out.js'], 'generated or vendored file');
  assert.equal(reasons['lib/gone.js'], 'file is not in the repository');
  assert.match(reasons['lib/held.js'], /waiting for review/);
});

test('files above the uncovered-lines cap are skipped with a counted reason; 0 means no cap; the order is kept', () => {
  const items = ranked(['lib/a.js', 400], ['lib/b.js', 300], ['lib/small.js', 20]);
  const capped = selectTestTargets(items, { files: repoFiles, testDir, minLines: 10, maxLines: 300 });
  assert.deepEqual(capped.selected.map((file) => file.path), ['lib/b.js', 'lib/small.js']);
  assert.deepEqual(capped.skipped, [{ path: 'lib/a.js', reason: 'too many uncovered lines (400, cap 300)' }]);
  const open = selectTestTargets(items, { files: repoFiles, testDir, minLines: 10, maxLines: 0 });
  assert.deepEqual(open.selected.map((file) => file.path), ['lib/a.js', 'lib/b.js', 'lib/small.js']);
});

test('the test branch is a short stable hash of the path', () => {
  assert.match(testBranchFor('lib/a.js'), /^crew\/tests-[0-9a-f]{8}$/);
  assert.equal(testBranchFor('lib/a.js'), testBranchFor('lib/a.js'));
  assert.notEqual(testBranchFor('lib/a.js'), testBranchFor('lib/b.js'));
});

test('lists the files of the open pull requests of the fork, read-only', async () => {
  const seen = [];
  const fetchImpl = async (url, options) => {
    seen.push({ url: String(url), method: options.method });
    const body = String(url).includes('/files') ? [{ filename: 'lib/a.js' }] : [{ number: 4, html_url: 'https://gh/pr/4' }];
    return { ok: true, status: 200, json: async () => body };
  };
  const github = createGitHubClient({ repo: 'me/r', token: 'fake', forkOwner: 'me', fetchImpl });
  assert.deepEqual(await github.openPullRequestFiles(), [{ number: 4, url: 'https://gh/pr/4', files: ['lib/a.js'] }]);
  assert.ok(seen.every((item) => item.method === undefined && item.url.includes('/repos/me/r/')));
  const stranger = createGitHubClient({ repo: 'other/r', token: 'fake', forkOwner: 'me', fetchImpl });
  await assert.rejects(stranger.openPullRequestFiles(), /Refusing/);
});

// ---- prompt ----------------------------------------------------------------

test('the test prompt quotes data, forbids shell and tests, and limits the files', () => {
  const prompt = testPrompt({ path: 'lib/a "x".js', ranges: [{ from: 3, to: 5 }, { from: 9, to: 9 }], testDir });
  assert.ok(prompt.includes(String.raw`File: "lib/a \"x\".js"`));
  assert.ok(prompt.includes('"3-5, 9"'));
  assert.match(prompt, /Only touch files under test\//);
  assert.match(prompt, /Never edit source code/);
  assert.match(prompt, /Do not run tests, linters or any shell command/);
  assert.match(prompt, /about 150 lines at most/);
  assert.match(prompt, /os\.tmpdir\(\)/);
  assert.match(prompt, /Linux/);
  assert.match(prompt, /No network, no real tokens, no real home directory/);
  assert.match(prompt, /copy their framework, naming and style/);
  assert.match(testPrompt({ path: 'a.js', testDir }), /not given/);
});

// ---- the diff rules --------------------------------------------------------

const entry = (status, path, { oldMode = '100644', newMode = '100644', paths } = {}) => ({ status, oldMode, newMode, paths: paths ?? [path] });
const diffOf = (path, added, removed = []) => [
  `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, '@@ -1,0 +1,1 @@',
  ...removed.map((line) => `-${line}`), ...added.map((line) => `+${line}`)
].join('\n');
const check = (entries, diff) => checkTestChange({ entries, diff, testDir, sourcePath: 'lib/a.js' });

test('accepts a small additive test change', () => {
  assert.equal(check([entry('A', 'test/a.test.js')], diffOf('test/a.test.js', GOOD.split('\n'))), undefined);
  assert.equal(check([entry('M', 'test/a.test.js')], diffOf('test/a.test.js', GOOD.split('\n'))), undefined);
});

test('rejects deleted, renamed, symlink, mode-changed and outside paths', () => {
  const diff = diffOf('test/a.test.js', GOOD.split('\n'));
  assert.match(check([entry('D', 'test/a.test.js')], diff), /deleted/);
  assert.match(check([entry('R100', '', { paths: ['test/a.test.js', 'test/b.test.js'] })], diff), /renamed/);
  assert.match(check([entry('A', 'test/l.js', { newMode: '120000' })], diff), /symlink/);
  assert.match(check([entry('M', 'test/a.test.js', { newMode: '100755' })], diff), /file mode/);
  assert.match(check([entry('A', 'test/a.sh', { newMode: '100755' })], diff), /file mode/);
  assert.match(check([entry('A', 'lib/a.js')], diff), /outside test\//);
  assert.match(check([entry('A', 'test/../lib/a.js')], diff), /outside test\//);
  assert.match(check([entry('A', 'testing/a.js')], diff), /outside test\//);
  assert.match(check([entry('A', 'test/a b.js')], diff), /unusual characters/);
  assert.match(check([], ''), /nothing/);
});

test('rejects removed or changed lines in an existing file', () => {
  const diff = diffOf('test/a.test.js', GOOD.split('\n'), ['old line']);
  assert.match(check([entry('M', 'test/a.test.js')], diff), /removed or changed 1 existing line/);
});

test('rejects .skip, .only, .todo, empty tests, tokens, missing assertions and CRLF in the added lines', () => {
  const bad = (lines) => check([entry('A', 'test/a.test.js')], diffOf('test/a.test.js', [...GOOD.split('\n'), ...lines]));
  assert.match(bad(['test.skip("x", () => { assert.ok(1); });']), /skipped, only or todo/);
  assert.match(bad(['it.only("x", () => { assert.ok(1); });']), /skipped, only or todo/);
  assert.match(bad(['test.todo("later");']), /skipped, only or todo/);
  assert.match(bad(['test("x", { skip: true }, () => { assert.ok(1); });']), /skipped, only or todo/);
  assert.match(bad(['test("empty", () => {});']), /empty test/);
  assert.match(bad(['test("empty async", async () => {', '});']), /empty test/);
  assert.match(bad([`const t = "ghp_${'a'.repeat(30)}";`]), /token-shaped/);
  assert.match(bad(['const apiKey = "' + 'Ab1'.repeat(10) + '";']), /token-shaped/);
  assert.match(bad(['const x = 1;\r']), /Windows line endings/);
  const none = check([entry('A', 'test/a.test.js')], diffOf('test/a.test.js', ['test("noop", () => { run(); });']));
  assert.match(none, /no assertion call/);
  // An existing file that already had .skip is fine: only the added lines count.
  assert.equal(check([entry('M', 'test/a.test.js')], diffOf('test/a.test.js', GOOD.split('\n'))), undefined);
});

test('rejects tests that do not load the source file', () => {
  const lines = (...extra) => ['const assert = require("node:assert/strict");', ...extra, 'test("x", () => { assert.equal(f(), 3); });'];
  const verdict = (added, extra = {}) => checkTestChange({ entries: [entry('A', 'test/a.test.js')], diff: diffOf('test/a.test.js', added), testDir, sourcePath: 'lib/a.js', ...extra });
  assert.equal(verdict(lines()), 'the new tests do not load lib/a.js');
  assert.equal(verdict(lines('const f = require("../lib/other");')), 'the new tests do not load lib/a.js');
  for (const spec of ['../lib/a', '../lib/a.js']) assert.equal(verdict(lines(`const f = require("${spec}");`)), undefined, spec);
  assert.equal(verdict(lines('import { f } from "../lib/a.js";')), undefined);
  assert.equal(verdict(lines('const f = await import("../lib/a.js");')), undefined);
  assert.equal(verdict(lines('const f = require("mypkg/lib/a");'), { packageName: 'mypkg' }), undefined);
  assert.equal(verdict(lines('const f = require("mypkg");'), { packageName: 'mypkg' }), undefined);
  assert.equal(verdict(lines('const f = require("mypkg");')), 'the new tests do not load lib/a.js');
  assert.equal(loadsSource(['require("../lib/a")'], 'test/unit/a.test.js', 'lib/a/index.js'), false);
  assert.ok(loadsSource(['require("../../lib/a")'], 'test/unit/a.test.js', 'lib/a/index.js'));
  // One of several changed test files is enough.
  const two = checkTestChange({
    entries: [entry('A', 'test/a.test.js'), entry('A', 'test/b.test.js')], testDir, sourcePath: 'lib/a.js',
    diff: `${diffOf('test/a.test.js', lines('const f = require("../lib/a");'))}\n${diffOf('test/b.test.js', lines())}`
  });
  assert.equal(two, undefined);
});

test('the load check reads the whole resulting file, not only the added lines', () => {
  const added = ['', 'test("more", () => { assert.equal(f(), 4); });'];
  const existing = 'const assert = require("node:assert/strict");\nconst f = require("../lib/a");\ntest("old", () => {});';
  const verdict = (status, content) => checkTestChange({
    entries: [entry(status, 'test/a.test.js')], diff: diffOf('test/a.test.js', added), testDir, sourcePath: 'lib/a.js',
    readContent: () => content
  });
  // An existing file that already imports the target, plus added tests, passes.
  assert.equal(verdict('M', `${existing}\n${added.join('\n')}`), undefined);
  // A changed file that never loads the target still fails.
  assert.equal(verdict('M', `const f = require("../lib/other");\n${added.join('\n')}`), 'the new tests do not load lib/a.js');
  // A new file without the import still fails.
  assert.equal(verdict('A', added.join('\n')), 'the new tests do not load lib/a.js');
  // Other rules still read only added lines: an existing import does not excuse a missing assertion.
  assert.match(checkTestChange({
    entries: [entry('M', 'test/a.test.js')], diff: diffOf('test/a.test.js', ['const x = 1;']), testDir, sourcePath: 'lib/a.js', readContent: () => existing
  }), /hold no assertion call/);
});

test('rejects network and process use in added lines, naming the line', () => {
  const bad = (line) => check([entry('A', 'test/a.test.js')], diffOf('test/a.test.js', [...GOOD.split('\n'), line]));
  const sources = [
    'import http from "node:http";', 'const h = require("http");', 'import https from "https";', 'const n = require("node:net");',
    'import dns from "node:dns";', 'import { promises } from "dns/promises";', 'const t = require("node:tls");',
    'const cp = require("node:child_process");', 'import { exec } from "child_process";',
    'const r = await fetch("x");', 'const r = globalThis.fetch("x");', 'const x = new XMLHttpRequest();'
  ];
  for (const source of sources) assert.match(bad(source), /^line 7 of test\/a\.test\.js uses the network or starts a process/, source);
  // Not network: a method named fetch, assigning a mock, and other node modules.
  for (const fine of ['cache.fetch(1);', 'globalThis.fetch = mock.fn();', 'const fs = require("node:fs");', 'const o = require("node:os");']) assert.equal(bad(fine), undefined, fine);
  // Only added lines count: an existing http import is not our business.
  assert.equal(check([entry('M', 'test/a.test.js')], diffOf('test/a.test.js', GOOD.split('\n'))), undefined);
});

test('rejects trivial assertions on added lines', () => {
  const bad = (line) => check([entry('A', 'test/a.test.js')], diffOf('test/a.test.js', [...GOOD.split('\n'), line]));
  const trivial = [
    'assert(true);', 'assert.ok(true);', 'assert.ok(1);', 'assert.ok("yes");', 'assert.equal(1, 1);', 'assert.strictEqual("a", "a");',
    'assert.deepEqual(null, null);', 'assert.equal(x, x);', 'assert.deepStrictEqual(a.b, a.b);', 'expect(true).toBe(true);',
    'expect(1).toEqual(1);', 'expect(true).toBeTruthy();', 'expect(false).toBeFalsy();'
  ];
  for (const line of trivial) assert.match(bad(line), /^line 7 of test\/a\.test\.js holds a trivial assertion/, line);
  for (const fine of ['assert.equal(add(1, 2), 3);', 'assert.equal(x, y);', 'assert.ok(result);', 'assert.equal(1, 2);', 'expect(add(1, 1)).toBe(2);']) assert.equal(bad(fine), undefined, fine);
});

// ---- linear-time helpers keep the old answers ----

const OLD_SECRET = /(?:token|secret|passw\w*|api[_-]?key)\w*['"]?\s*[:=]\s*['"][\w+/=-]{24,}['"]/i;
const OLD_NETWORK = /\b(?:from|import|require)\s*\(?\s*['"`](?:node:)?(?:https?|net|dns|tls|child_process)(?:\/[\w/]+)?['"`]/;
const OLD_SPECS = (text) => [...text.matchAll(/\b(?:from|import|require)\s*\(?\s*['"`]([^'"`\n]+)['"`]/g)].map((match) => match[1]);
const KEY = 'Ab1'.repeat(10);

test('secret assignments are read the same as before, and hostile text is quick', () => {
  const samples = [
    `token = "${KEY}"`, `const apiKey = '${KEY}';`, `API_KEY:"${KEY}"`, `"password": "${KEY}"`, `secretValue='${KEY}'`,
    `api-key = "${KEY}"`, `passw\n=\n"${KEY}"`, `token = "${KEY.slice(0, 23)}"`, `token = "${KEY}`, `token = ${KEY}`,
    `token "${KEY}"`, `x = "${KEY}"`, `mytoken_x"='${KEY}'`, `tokentoken="${KEY}"`, `token = "${KEY} "`, `token = "a b${KEY}"`,
    `TOKEN: '${KEY}"`, 'token', '', `secret:"${'a'.repeat(24)}"`, `apikey="${'+/=-'.repeat(6)}"`
  ];
  for (const sample of samples) assert.equal(looksLikeSecretAssignment(sample), OLD_SECRET.test(sample), sample);
  assert.equal(looksLikeSecretAssignment(samples[0]), true);
  assert.equal(looksLikeSecretAssignment(samples[7]), false);
  const started = performance.now();
  for (const hostile of ['token'.repeat(40_000), `token${' '.repeat(200_000)}x`, `token="${'a'.repeat(200_000)}`, `api_key${'_'.repeat(200_000)}`, 'token="'.repeat(30_000)]) {
    assert.equal(looksLikeSecretAssignment(hostile), false);
  }
  assert.ok(performance.now() - started < 1000);
});

test('network imports are read the same as before, and hostile text is quick', () => {
  const samples = [
    'import http from "node:http";', 'const h = require("http");', 'import https from "https"', 'require(\'node:net\')', 'import dns from "node:dns"',
    'import p from "dns/promises"', 'require("tls")', 'require( "child_process" )', 'from `node:child_process`', 'import("node:http")',
    'require("httpx")', 'require("http/")', 'require("net//a_b")', 'require("nodehttp")', 'require("node:fs")', 'const http = 1;',
    'myfrom "http"', 'from "http', 'require("a from \'http\'")', 'import\n"https"', 'require("http-proxy")', 'require("net.x")', ''
  ];
  for (const sample of samples) assert.equal(importsNetworkModule(sample), OLD_NETWORK.test(sample), sample);
  const started = performance.now();
  for (const hostile of [`from${' '.repeat(100_000)}x`, 'import('.repeat(15_000), `require("${'a'.repeat(100_000)}`, 'from "'.repeat(15_000), `from ${'"'.repeat(50_000)}`]) {
    importsNetworkModule(hostile);
    importSpecifiers(hostile);
  }
  assert.ok(performance.now() - started < 1000);
});

test('import specifiers are read the same as before', () => {
  const texts = [
    'const a = require("../lib/a");\nimport b from \'./b.js\';', 'import("x")\nfrom "y"', 'require("a from \'b\'")', 'from ""', 'import ""',
    'import "a\nb"', 'xfrom "a"', 'from "a" from `b` require ( "c" )', 'require(', 'from \'a', '', 'import{x}from"y"'
  ];
  for (const text of texts) assert.deepEqual(importSpecifiers(text), OLD_SPECS(text), text);
});

test('parses raw and unified diffs', () => {
  const raw = ':000000 100644 0000 abc A\0test/a.test.js\0:100644 100644 a b R090\0test/o.js\0test/n.js\0';
  assert.deepEqual(parseRaw(raw).map((item) => [item.status, item.paths]), [['A', ['test/a.test.js']], ['R090', ['test/o.js', 'test/n.js']]]);
  const files = parseDiff(`${diffOf('test/a.test.js', ['++ looks like a header', 'x'], ['gone'])}\n`);
  assert.deepEqual(files.get('test/a.test.js'), { added: ['++ looks like a header', 'x'], numbers: [1, 2], removed: 1 });
});

// ---- verifyTests in a real repository ---------------------------------------

const config = { targetTestDir: testDir, targetTestFileCommand: 'run-one', targetTestCommand: 'run-all', fixTimeoutSeconds: 60, targetTestEnv: {} };

async function repo(change) {
  const worktree = mkdtempSync(join(tmpdir(), 'tests-job-'));
  await git(worktree, ['init', '--quiet']);
  mkdirSync(join(worktree, 'test'));
  mkdirSync(join(worktree, 'lib'));
  writeFileSync(join(worktree, 'test', 'old.test.js'), 'test("old", () => { assert.ok(1); });\n');
  writeFileSync(join(worktree, 'lib', 'a.js'), 'exports.a = 1;\n');
  await git(worktree, ['add', '.']);
  await git(worktree, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '--quiet', '-m', 'start']);
  await change(worktree);
  const result = await commitTests({ worktree, path: 'lib/a.js' });
  return { worktree, result };
}

const addGoodTest = (worktree) => writeFileSync(join(worktree, 'test', 'a.test.js'), `${GOOD}\n`);

function recorder({ solo = [true, true], suite = { ok: true, stdout: '', stderr: '' }, soloOut = '' } = {}) {
  const commands = [];
  const queue = [...solo];
  const run = async (command) => {
    commands.push(command);
    if (command.startsWith('run-one')) return { ok: queue.shift() ?? true, timedOut: false, stdout: soloOut, stderr: '' };
    return { timedOut: false, ...suite };
  };
  return { commands, run };
}

test('a good new test file runs alone twice, then the full suite', async () => {
  const { worktree, result } = await repo(addGoodTest);
  assert.equal(result.committed, true);
  const { commands, run } = recorder();
  const verdict = await verifyTests({ worktree, config, env: {}, run, testBaseline: ['known'] });
  assert.equal(verdict.passed, true);
  assert.deepEqual(commands, ['run-one test/a.test.js', 'run-one test/a.test.js', 'run-all']);
  assert.match(verdict.summary, /no new failures \(1 known failing on the clean base\)/);
});

test('rejects a change outside the test folder before any test runs', async () => {
  const { worktree } = await repo((dir) => {
    addGoodTest(dir);
    writeFileSync(join(dir, 'lib', 'a.js'), 'exports.a = 2;\n');
  });
  const { commands, run } = recorder();
  const verdict = await verifyTests({ worktree, config, env: {}, run });
  assert.deepEqual([verdict.passed, verdict.rejected, commands.length], [false, true, 0]);
  assert.match(verdict.reason, /outside test\//);
});

test('rejects a changed existing line, a symlink and a deletion in a real diff', async () => {
  const edit = await repo((dir) => writeFileSync(join(dir, 'test', 'old.test.js'), 'test("changed", () => { assert.ok(1); });\n'));
  assert.match((await verifyTests({ worktree: edit.worktree, config, env: {}, run: recorder().run })).reason, /existing line/);
  const append = await repo((dir) => writeFileSync(join(dir, 'test', 'old.test.js'), `test("old", () => { assert.ok(1); });\n${GOOD}\n`));
  assert.equal((await verifyTests({ worktree: append.worktree, config, env: {}, run: recorder().run })).passed, true);
  const link = await repo((dir) => {
    try {
      symlinkSync('../lib/a.js', join(dir, 'test', 'link.js'));
    } catch {
      return; // no symlink right on this machine: the unit test above covers the rule
    }
  });
  if (link.result.committed) assert.match((await verifyTests({ worktree: link.worktree, config, env: {}, run: recorder().run })).reason, /symlink|mode|assertion/);
});

test('a test that fails alone, even once, is a failure', async () => {
  const { worktree } = await repo(addGoodTest);
  const verdict = await verifyTests({ worktree, config, env: {}, run: recorder({ solo: [true, false] }).run });
  assert.deepEqual([verdict.passed, verdict.tests], [false, 'failed']);
  assert.match(verdict.reason, /run 2 of 2/);
});

test('a new failure in the full suite fails; the known ones do not', async () => {
  const failing = (...names) => ({ ok: false, stdout: names.map((name) => `✖ ${name} (1ms)`).join('\n'), stderr: '' });
  const known = await repo(addGoodTest);
  assert.equal((await verifyTests({ worktree: known.worktree, config, env: {}, run: recorder({ suite: failing('old') }).run, testBaseline: ['old'] })).passed, true);
  const fresh = await repo(addGoodTest);
  const verdict = await verifyTests({ worktree: fresh.worktree, config, env: {}, run: recorder({ suite: failing('old', 'new') }).run, testBaseline: ['old'] });
  assert.deepEqual([verdict.passed, verdict.tests], [false, 'failed']);
});

test('a failed run keeps its first failing line, at most 300 characters', async () => {
  const alone = await repo(addGoodTest);
  const out = `TAP version 13\nok 1 - fine\nnot ok 2 - adds ${'x'.repeat(400)}\nnot ok 3 - later`;
  const verdict = await verifyTests({ worktree: alone.worktree, config, env: {}, run: recorder({ solo: [false], soloOut: out }).run });
  assert.equal(verdict.detail.length, 300);
  assert.match(verdict.detail, /^not ok 2 - adds x/);

  const suite = await repo(addGoodTest);
  const failed = await verifyTests({
    worktree: suite.worktree, config, env: {},
    run: recorder({ suite: { ok: false, stdout: '', stderr: '\u001B[31mTypeError: boom is not a function\u001B[0m\n    at x' } }).run
  });
  assert.equal(failed.tests, 'failed');
  assert.equal(failed.detail, 'TypeError: boom is not a function');

  const passed = await verifyTests({ worktree: (await repo(addGoodTest)).worktree, config, env: {}, run: recorder().run });
  assert.equal('detail' in passed, false);
  assert.equal(firstErrorLine(''), undefined);
  assert.equal(firstErrorLine('first\nsecond'), 'first');
});

test('commitTests says so when the worker changed nothing, and titles stay short', async () => {
  const { result } = await repo(() => {});
  assert.deepEqual(result, { committed: false, reason: 'the worker changed nothing' });
  assert.equal(testsTitle('lib/a.js'), 'test: add tests for lib/a.js');
  assert.ok(testsTitle(`${'d/'.repeat(40)}file.js`).length <= 72);
});

// ---- publishing and the coverage evidence ----------------------------------

test('publishes a tests change with its own title and body', async () => {
  const created = [];
  const github = {
    verifyBaseRepository: async () => {},
    remoteUrl: 'u',
    findPullRequestFor: async () => undefined,
    createPullRequest: async (item) => { created.push(item); return { number: 1 }; }
  };
  await publishFix({
    github, verification: { passed: true, summary: 's' }, branch: 'crew/tests-1', base: 'main', env: {}, push: async () => {},
    title: testsTitle('lib/a.js'), details: ['- Tests for `lib/a.js`']
  });
  assert.equal(created[0].title, 'test: add tests for lib/a.js');
  assert.match(created[0].body, /Tests for `lib\/a\.js`/);
});

test('lintTests names the first rule and line, runs eslint without installing, and ignores what cannot run', async () => {
  const eslint = (messages, ok = false) => async (command) => ({ ok, timedOut: false, stderr: '', stdout: JSON.stringify([{ filePath: 'C:\\w\\test\\a.test.js', messages }]), command });
  const base = { worktree: '.', files: ['test/a.test.js', 'test/b.test.js'], env: { PATH: 'p' }, config: localConfig };
  const seen = [];
  const record = (inner) => async (command, args, options) => { seen.push([command, options.cwd]); return inner(command, args, options); };
  const failing = await lintTests({ ...base, run: record(eslint([{ severity: 1, ruleId: 'warn-only', line: 1 }, { severity: 2, ruleId: 'no-undef', line: 7 }, { severity: 2, ruleId: 'second', line: 9 }])) });
  assert.equal(failing, 'lint failed: no-undef at test/a.test.js:7');
  assert.equal(seen[0][0], 'npx --no-install eslint --format json -- test/a.test.js test/b.test.js');
  assert.equal(await lintTests({ ...base, run: eslint([{ severity: 2, ruleId: null, line: 2, fatal: true }]) }), 'lint failed: parse error at test/a.test.js:2');
  assert.equal(await lintTests({ ...base, run: eslint([], true) }), undefined);
  assert.equal(await lintTests({ ...base, run: eslint([{ severity: 1, ruleId: 'w', line: 1 }]) }), undefined);
  assert.equal(await lintTests({ ...base, run: async () => ({ ok: false, timedOut: false, stdout: '', stderr: 'Cannot find module eslint' }) }), undefined);
  assert.equal(await lintTests({ ...base, run: async () => ({ ok: false, timedOut: true, stdout: '', stderr: '' }) }), undefined);
  assert.equal(await lintTests({ ...base, run: async () => ({ ok: false, timedOut: false, stdout: 'not json', stderr: '' }) }), undefined);
  assert.equal(await lintTests({ ...base, files: ['x y;rm.js'], run: async () => assert.fail('must not run') }), undefined);
});

// ---- local coverage (informational) ----------------------------------------

const LCOV = 'TN:\nSF:/tmp/x/lib/other.js\nLF:10\nLH:10\nend_of_record\nSF:C:\\w\\lib\\x.js\nDA:1,1\nLF:8\nLH:6\nend_of_record\n';
const localConfig = { targetTestFileCommand: 'node --test', fixTimeoutSeconds: 600, targetTestEnv: {} };

test('readLcov matches the target by path suffix and reads LH and LF', () => {
  assert.deepEqual(readLcov(LCOV, 'lib/x.js'), { covered: 6, total: 8 });
  assert.equal(readLcov(LCOV, 'lib/missing.js'), undefined);
  assert.equal(readLcov('SF:lib/x.js\nLF:0\nLH:0\nend_of_record\n', 'lib/x.js'), undefined);
  assert.equal(readLcov('garbage', 'lib/x.js'), undefined);
});

test('local coverage runs the test file alone with coverage limited to the target, and cleans up', async () => {
  const commands = [];
  let folder;
  const run = async (command, args, options) => {
    commands.push([command, options.timeoutMs]);
    const report = /--test-reporter-destination="([^"]+)"/.exec(command)[1];
    folder = join(report, '..');
    writeFileSync(report, LCOV);
    return { ok: true, timedOut: false, stdout: '', stderr: '' };
  };
  const got = await localCoverage({ worktree: '.', config: localConfig, testPath: 'test/x.test.js', sourcePath: 'lib/x.js', env: {}, run });
  assert.deepEqual(got, { measured: true, percent: 75, covered: 6, total: 8 });
  assert.match(commands[0][0], /^node --test --experimental-test-coverage --test-coverage-include=lib\/x\.js --test-reporter=lcov /);
  assert.match(commands[0][0], / test\/x\.test\.js$/);
  assert.ok(commands[0][1] <= 120_000, 'a hard time limit');
  assert.equal(existsSync(folder), false, 'the temporary folder is deleted');
  assert.equal(folder.includes('Night-Shift'), false);
});

test('local coverage says not measured on a timeout, a failed run, no report, no target line, or a throw', async () => {
  const notMeasured = { measured: false };
  const base = { worktree: '.', config: localConfig, testPath: 'test/x.test.js', sourcePath: 'lib/x.js', env: {} };
  assert.deepEqual(await localCoverage({ ...base, run: async () => ({ ok: false, timedOut: true, stdout: '', stderr: '' }) }), notMeasured);
  assert.deepEqual(await localCoverage({ ...base, run: async () => ({ ok: false, timedOut: false, stdout: '', stderr: '' }) }), notMeasured);
  assert.deepEqual(await localCoverage({ ...base, run: async () => ({ ok: true, timedOut: false, stdout: '', stderr: '' }) }), notMeasured);
  const other = async (command) => {
    writeFileSync(/destination="([^"]+)"/.exec(command)[1], 'SF:lib/other.js\nLF:3\nLH:3\nend_of_record\n');
    return { ok: true, timedOut: false, stdout: '', stderr: '' };
  };
  assert.deepEqual(await localCoverage({ ...base, run: other }), notMeasured);
  assert.deepEqual(await localCoverage({ ...base, run: async () => { throw new Error('boom'); } }), notMeasured);
  assert.deepEqual(await localCoverage({ ...base, testPath: 'test/x y;rm.js', run: async () => assert.fail('must not run') }), notMeasured);
});

test('the evidence shows the local figure only when SonarQube has none, labelled local, and it never changes the verdict', async () => {
  const asked = review({ pr: [{ coverage: null }] });
  const result = await reviewPullRequest({ ...asked.options, localCoverage: async () => ({ measured: true, percent: 75, covered: 6, total: 8 }) });
  assert.equal(result.status, 'pull_request');
  assert.deepEqual(result.local, { measured: true, percent: 75, covered: 6, total: 8 });
  assert.match(asked.comments[0], /local: the new test file alone covers 75\.0% of lib\/x\.js \(6 of 8 lines, node's line count, not SonarQube's\)/);
  assert.match(asked.comments[0], /Coverage: not measured \(SonarQube has no coverage/);

  const sonarHas = review({ pr: [{ coverage: 50 }] });
  let called = 0;
  const kept = await reviewPullRequest({ ...sonarHas.options, localCoverage: async () => { called += 1; return { measured: true, percent: 1, covered: 1, total: 100 }; } });
  assert.equal(called, 0);
  assert.equal('local' in kept, false);
  assert.doesNotMatch(sonarHas.comments[0], /local:/);

  const thrown = review({ pr: [{ coverage: null }] });
  const same = await reviewPullRequest({ ...thrown.options, localCoverage: async () => { throw new Error('x'); } });
  assert.deepEqual([same.status, same.gate, same.local], ['pull_request', 'OK', { measured: false }]);
  assert.match(thrown.comments[0], /local: not measured/);

  const failing = review({ pr: [{ coverage: null }], gate: 'ERROR' });
  const closed = await reviewPullRequest({ ...failing.options, localCoverage: async () => ({ measured: true, percent: 100, covered: 8, total: 8 }) });
  assert.equal(closed.status, 'failed');
});

function review({ main = { coverage: 41 }, pr = [{ coverage: 78.5 }], gate = 'OK', draft = true } = {}) {
  const comments = [];
  const queue = [...pr];
  let time = 0;
  const reads = [];
  const options = {
    github: {
      checkRuns: async () => [{ name: 'SonarQube', status: 'completed', conclusion: 'success' }],
      comment: async (number, text) => comments.push(text), markReady: async () => {}, close: async () => {}, deleteBranch: async () => {}
    },
    sonar: {
      pullRequestGate: async () => ({ status: gate, conditions: [] }),
      fileCoverage: async (path, where = {}) => {
        reads.push(where.pullRequest ?? 'main');
        if (where.pullRequest === undefined) return main;
        return queue.length > 1 ? queue.shift() : queue[0];
      }
    },
    pr: { number: 7, url: 'u', draft, nodeId: 'n', sha: 's' },
    issue: undefined, job: { path: 'lib/x.js', lines: ['- File: `lib/x.js`'] },
    verification: { passed: true, tests: 'passed', summary: 'no new failures (0 known failing on the clean base)' },
    branch: 'crew/tests-1', required: ['sonar'], timeoutMs: 600_000, pollMs: 10_000, coverageWaitMs: 60_000,
    now: () => time, sleep: async (ms) => { time += ms; }
  };
  return { comments, reads, options };
}

test('the evidence carries coverage on main and on the pull request', async () => {
  const { comments, options } = review({ main: { coverage: 41 } });
  const result = await reviewPullRequest(options);
  assert.equal(result.status, 'pull_request');
  assert.deepEqual(result.coverage, { main: 41, pr: 78.5 });
  assert.match(comments[0], /Coverage of `lib\/x\.js`: 41\.0% on main, 78\.5% on this PR/);
  assert.doesNotMatch(comments[0], /undefined/);
});

test('without a wait there is one read of the pull request and no pause', async () => {
  const single = review({ pr: [{ coverage: null }] });
  let slept = 0;
  const advance = single.options.sleep;
  single.options.sleep = async (ms) => { slept += 1; await advance(ms); };
  const result = await reviewPullRequest({ ...single.options, pollMs: 10_000 });
  assert.equal(result.coverage.pr, null);
  assert.ok(slept > 0, 'a passing pull request still waits');
  const failing = review({ pr: [{ coverage: null }], gate: 'ERROR' });
  let pauses = 0;
  const tick = failing.options.sleep;
  failing.options.sleep = async (ms) => { pauses += 1; await tick(ms); };
  await reviewPullRequest(failing.options);
  assert.equal(pauses, 0);
  assert.equal(failing.reads.filter((where) => where === 7).length, 1);
});

test('waits a bounded time for the pull request analysis to show coverage', async () => {
  const late = review({ pr: [{ coverage: null }, { coverage: null }, { coverage: 60 }] });
  await reviewPullRequest(late.options);
  assert.match(late.comments[0], /60\.0% on this PR/);
  const never = review({ pr: [{ coverage: null }] });
  const result = await reviewPullRequest(never.options);
  assert.equal(result.status, 'pull_request');
  assert.ok(never.reads.filter((where) => where === 7).length <= 8);
  assert.match(never.comments[0], /Coverage: not measured \(SonarQube has no coverage for this file on the pull request\); on main: 41\.0%/);
  assert.equal(result.coverage.pr, null);
});

test('an unreadable coverage is "not measured", never a guess', async () => {
  const broken = review();
  broken.options.sonar.fileCoverage = async () => { throw new Error('boom'); };
  await reviewPullRequest(broken.options);
  assert.match(broken.comments[0], /Coverage: not measured \(SonarQube has no coverage for this file on the pull request\); on main: not measured/);
});
