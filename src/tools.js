// Finds git and tirion once and remembers their absolute paths, so that no spawn
// leaves the search to PATH.

import { accessSync, constants, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';

const OVERRIDES = { git: 'GIT_BIN', tirion: 'TIRION_BIN' };
// Node starts only these without a shell; .cmd and .bat wrappers need one.
const STARTABLE = ['.com', '.exe'];
// A drive or a network share. "\tools\git.exe" still depends on the current drive.
const WINDOWS_FULL_PATH = /^(?:[a-z]:[\\/]|\\\\)/i;
const found = new Map();

function isProgram(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function rules(platform, env) {
  if (platform !== 'win32') return { paths: posix, isFull: posix.isAbsolute, extensions: [''] };
  const extensions = (env.PATHEXT || '.COM;.EXE').toLowerCase().split(';').filter((ext) => STARTABLE.includes(ext));
  return { paths: win32, isFull: (path) => WINDOWS_FULL_PATH.test(path), extensions };
}

function checkOverride(variable, file, { paths, isFull }, platform, exists) {
  if (!isFull(file)) throw new Error(`${variable} must be an absolute path, not "${file}"`);
  if (platform === 'win32' && !STARTABLE.includes(paths.extname(file).toLowerCase())) {
    throw new Error(`${variable} must name an .exe or .com file, not "${file}"`);
  }
  if (!exists(file)) throw new Error(`${variable} points to ${file}, which is not a program`);
  return file;
}

/** The override variable if set, otherwise the first match in an absolute PATH entry. */
export function findTool(name, { env = process.env, platform = process.platform, exists = isProgram } = {}) {
  const variable = OVERRIDES[name];
  const system = rules(platform, env);
  const override = env[variable]?.trim();
  if (override) return checkOverride(variable, override, system, platform, exists);

  const entries = (env.PATH ?? env.Path ?? '').split(system.paths.delimiter).map((entry) => entry.replaceAll('"', ''));
  const file = entries.filter((entry) => system.isFull(entry))
    .flatMap((entry) => system.extensions.map((extension) => system.paths.join(entry, `${name}${extension}`)))
    .find((candidate) => exists(candidate));
  if (!file) throw new Error(`Cannot find ${name} on PATH. Install it, or set ${variable} to its absolute path.`);
  return file;
}

export function toolPath(name) {
  if (!found.has(name)) found.set(name, findTool(name));
  return found.get(name);
}
