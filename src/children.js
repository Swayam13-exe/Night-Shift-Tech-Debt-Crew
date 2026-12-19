// The processes the crew starts are written to the run folder, so that a restart
// can end the ones a hard kill left behind before it touches their folders.
// Only recorded PIDs are ever ended, never a process picked by its name.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { killPid } from './proc.js';

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readList(file) {
  if (!existsSync(file)) return [];
  try {
    const { children } = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(children) ? children.filter((item) => Number.isInteger(item?.pid) && item.pid > 0) : [];
  } catch {
    return []; // a half-written file holds nothing we can trust
  }
}

function writeList(file, children) {
  writeFileSync(`${file}.tmp`, `${JSON.stringify({ children }, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

/** A file of the live child processes: add on start, remove on exit. */
export function createChildRegistry(file, { now = () => new Date() } = {}) {
  const children = [];
  return {
    file,
    add(pid, label) {
      children.push({ pid, label, startedAt: now().toISOString() });
      writeList(file, children);
    },
    remove(pid) {
      const at = children.findIndex((item) => item.pid === pid);
      if (at === -1) return;
      children.splice(at, 1);
      writeList(file, children);
    }
  };
}

/**
 * Ends every recorded process that is still alive, then empties the record.
 * Returns { ended, gone } as lists of { pid, label }.
 */
export function reapChildren(file, { alive = isAlive, kill = killPid, self = process.pid } = {}) {
  const ended = [];
  const gone = [];
  for (const item of readList(file)) {
    if (item.pid === self) continue;
    if (alive(item.pid)) {
      kill(item.pid);
      ended.push({ pid: item.pid, label: item.label });
    } else {
      gone.push({ pid: item.pid, label: item.label });
    }
  }
  if (existsSync(file)) writeList(file, []);
  return { ended, gone };
}
