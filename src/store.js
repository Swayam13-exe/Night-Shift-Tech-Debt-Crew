// Saved progress. state.json is replaced in one rename after every step, so a
// killed process leaves either the old state or the new one, never half of each.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const STATE_FILE = 'state.json';
const LOCK_FILE = 'crew.pid.lock';

function writeJson(file, value) {
  writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

function readState(dir) {
  return JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8'));
}

function latestUnfinished(runsDir) {
  const newest = readdirSync(runsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(runsDir, entry.name, STATE_FILE)))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b))
    .at(-1);
  if (newest === undefined) return undefined;
  return readState(join(runsDir, newest)).status === 'finished' ? undefined : newest;
}

function wrap(dir, state, resumed) {
  const save = () => writeJson(join(dir, STATE_FILE), state);
  return {
    dir,
    state,
    resumed,
    save,
    /**
     * Runs `work` once per key and remembers its JSON result. A step interrupted
     * by a kill runs again, so `work` must check for side effects it already made.
     */
    async step(key, work) {
      if (Object.hasOwn(state.steps, key)) return state.steps[key];
      const result = (await work()) ?? null;
      state.steps[key] = result;
      save();
      return result;
    },
    setStatus(status) {
      state.status = status;
      save();
    }
  };
}

/** Resumes the newest unfinished run, or starts a new one. */
export function openRun(runsDir, { now = () => new Date() } = {}) {
  mkdirSync(runsDir, { recursive: true });
  const existing = latestUnfinished(runsDir);
  if (existing !== undefined) {
    const dir = join(runsDir, existing);
    const run = wrap(dir, readState(dir), true);
    run.setStatus('running');
    return run;
  }
  const startedAt = now().toISOString();
  const runId = startedAt.replaceAll(/[:.]/g, '-');
  const dir = join(runsDir, runId);
  mkdirSync(dir);
  const run = wrap(dir, { runId, startedAt, status: 'running', steps: {} }, false);
  run.save();
  return run;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Stops two crews working at once. A lock left by a dead process is taken over. */
export function acquireLock(runsDir) {
  mkdirSync(runsDir, { recursive: true });
  const file = join(runsDir, LOCK_FILE);
  const claim = () => writeFileSync(file, String(process.pid), { flag: 'wx' });
  try {
    claim();
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const owner = Number(readFileSync(file, 'utf8'));
    if (Number.isInteger(owner) && owner > 0 && isAlive(owner)) {
      throw new Error(`Another crew is running (process ${owner}). If it is not, delete ${file}.`);
    }
    rmSync(file);
    claim();
  }
  return () => rmSync(file, { force: true });
}
