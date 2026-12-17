import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { findTool, toolPath } from '../src/tools.js';

const only = (...files) => (file) => files.includes(file);

test('uses the override instead of searching PATH', () => {
  const env = { GIT_BIN: ' /opt/git/bin/git ', PATH: '/usr/bin' };
  const exists = only('/opt/git/bin/git', '/usr/bin/git');
  assert.equal(findTool('git', { env, platform: 'linux', exists }), '/opt/git/bin/git');
  const windows = { TIRION_BIN: String.raw`D:\apps\tirion.exe` };
  assert.equal(findTool('tirion', { env: windows, platform: 'win32', exists: () => true }), windows.TIRION_BIN);
});

test('rejects a relative or unusable override', () => {
  const find = (value, platform) => () => findTool('git', { env: { GIT_BIN: value }, platform, exists: () => true });
  for (const value of ['git', './git', 'bin/git']) assert.throws(find(value, 'linux'), /GIT_BIN must be an absolute path/);
  for (const value of ['git.exe', String.raw`\tools\git.exe`, 'C:git.exe']) {
    assert.throws(find(value, 'win32'), /GIT_BIN must be an absolute path/);
  }
  assert.throws(find(String.raw`C:\tools\git.cmd`, 'win32'), /\.exe or \.com/);
  assert.throws(() => findTool('git', { env: { GIT_BIN: '/gone/git' }, platform: 'linux', exists: () => false }), /not a program/);
});

test('takes the first match in an absolute PATH entry', () => {
  const env = { PATH: '.:bin:/first:/second' };
  const exists = only('git', 'bin/git', '/first/git', '/second/git');
  assert.equal(findTool('git', { env, platform: 'linux', exists }), '/first/git');
});

test('honours PATHEXT on Windows, skipping wrappers that need a shell', () => {
  const env = { Path: String.raw`.;"C:\one";C:\two`, PATHEXT: '.CMD;.EXE;.COM' };
  const exists = only(String.raw`C:\one\git.cmd`, String.raw`C:\two\git.com`, String.raw`C:\two\git.exe`);
  assert.equal(findTool('git', { env, platform: 'win32', exists }), String.raw`C:\two\git.exe`);
  assert.equal(findTool('git', { env: { Path: String.raw`C:\two` }, platform: 'win32', exists }), String.raw`C:\two\git.com`);
});

test('says clearly when a tool is missing', () => {
  assert.throws(() => findTool('tirion', { env: {}, platform: 'linux' }), /Cannot find tirion on PATH.*TIRION_BIN/);
});

test('finds a real program on this machine and remembers git', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tools-'));
  const file = join(dir, process.platform === 'win32' ? 'tirion.exe' : 'tirion');
  writeFileSync(file, '');
  chmodSync(file, 0o755);
  assert.equal(findTool('tirion', { env: { PATH: [join(dir, 'missing'), dir].join(delimiter) } }), file);
  assert.ok(isAbsolute(toolPath('git')));
  assert.equal(toolPath('git'), toolPath('git'));
});
