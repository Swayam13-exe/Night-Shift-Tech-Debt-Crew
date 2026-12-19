// Runs a command to completion. A failure is a result, not an exception, and a
// timeout ends the whole process tree.

import { spawn, spawnSync } from 'node:child_process';
import { win32 } from 'node:path';

const KEEP = 1_000_000;

/** Windows ships taskkill here, so PATH is never searched for it. */
export function taskkillPath(env = process.env) {
  return win32.join(env.SystemRoot || String.raw`C:\Windows`, 'System32', 'taskkill.exe');
}

/** Ends one process and its children. Used for the PIDs the crew recorded itself. */
export function killPid(pid) {
  try {
    if (process.platform !== 'win32') {
      process.kill(-pid, 'SIGKILL');
      return;
    }
    // taskkill can be refused, for instance inside a restricted process.
    if (spawnSync(taskkillPath(), ['/pid', String(pid), '/t', '/f']).status !== 0) process.kill(pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

let tracker;

/** Hands every child the crew starts to `next` ({ add(pid, label), remove(pid) }), or stops with undefined. */
export function setChildTracker(next) {
  tracker = next;
}

/** Records a started child until it exits. */
export function trackChild(child, label) {
  const pid = child.pid;
  const current = tracker;
  if (!current || !pid) return;
  current.add(pid, label);
  child.once('exit', () => current.remove(pid));
  child.once('error', () => current.remove(pid));
}

const killTree = (child) => killPid(child.pid);

export function run(command, args = [], { cwd, env = process.env, timeoutMs = 600_000, shell = false } = {}) {
  return new Promise((done) => {
    const child = spawn(command, args, {
      cwd, env, shell, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe']
    });
    // The label never carries the other arguments, so a secret in one cannot reach the record.
    trackChild(child, `${String(command).split(/[\\/]/).at(-1)} ${args[0] ?? ''}`.trim().slice(0, 60));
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
