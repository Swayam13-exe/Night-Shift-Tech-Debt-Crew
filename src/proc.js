// Runs a command to completion. A failure is a result, not an exception, and a
// timeout ends the whole process tree.

import { spawn, spawnSync } from 'node:child_process';
import { win32 } from 'node:path';

const KEEP = 1_000_000;

/** Windows ships taskkill here, so PATH is never searched for it. */
export function taskkillPath(env = process.env) {
  return win32.join(env.SystemRoot || String.raw`C:\Windows`, 'System32', 'taskkill.exe');
}

function killTree(child) {
  if (process.platform !== 'win32') {
    process.kill(-child.pid, 'SIGKILL');
    return;
  }
  // taskkill can be refused, for instance inside a restricted process.
  if (spawnSync(taskkillPath(), ['/pid', String(child.pid), '/t', '/f']).status !== 0) child.kill('SIGKILL');
}

export function run(command, args = [], { cwd, env = process.env, timeoutMs = 600_000, shell = false } = {}) {
  return new Promise((done) => {
    const child = spawn(command, args, {
      cwd, env, shell, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-KEEP); });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-KEEP); });
    const finish = (code, error) => {
      clearTimeout(timer);
      done({ ok: code === 0 && !timedOut, code, stdout, stderr: error?.message ?? stderr, timedOut });
    };
    child.on('error', (error) => finish(null, error));
    child.on('close', (code) => finish(code));
  });
}
