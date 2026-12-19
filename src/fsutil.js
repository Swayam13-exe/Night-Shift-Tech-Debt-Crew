// Deleting folders on Windows: a killed test run leaves read-only files and
// handles that are released a moment later, so one rmSync is not enough.

import { chmodSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Makes `path` and everything below it writable. Symlinks are left alone. */
export function clearReadOnly(path) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  try {
    chmodSync(path, stat.mode | (stat.isDirectory() ? 0o700 : 0o200));
  } catch {
    // the delete below reports what still cannot be changed
  }
  if (!stat.isDirectory()) return;
  try {
    for (const name of readdirSync(path)) clearReadOnly(join(path, name));
  } catch {
    // unreadable now; the delete below reports it
  }
}

/**
 * Deletes a folder, clearing read-only attributes and retrying a few times.
 * When it still fails, the error names the folder.
 */
export async function removeDir(dir, { attempts = 4, delayMs = 250, rm = rmSync, sleep = pause } = {}) {
  let last;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      last = error;
      clearReadOnly(dir);
      if (attempt < attempts) await sleep(delayMs * attempt);
    }
  }
  throw new Error(`could not delete the folder ${dir} after ${attempts} tries: ${last.code ?? 'error'} ${last.message}`);
}
