// The run log. Lines are only ever appended: log.jsonl for machines and
// timeline.md for people. Both are committed to git, so secrets are masked first.

import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';

const TOKEN_SHAPES = [/gh[pousr]_[A-Za-z0-9]{20,}/g, /github_pat_\w{20,}/g, /AIza[\w-]{30,}/g];

export function createScrubber(secrets = []) {
  const known = secrets.filter((secret) => typeof secret === 'string' && secret.length >= 6);
  return (text) => {
    let clean = text;
    for (const secret of known) clean = clean.replaceAll(secret, '***');
    for (const shape of TOKEN_SHAPES) clean = clean.replaceAll(shape, '***');
    return clean;
  };
}

// A process killed mid-write can leave half a line. Start on a fresh line
// rather than editing what is already there.
function endsMidLine(file) {
  if (!existsSync(file)) return false;
  const handle = openSync(file, 'r');
  try {
    const { size } = fstatSync(handle);
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    readSync(handle, last, 0, 1, size - 1);
    return last.toString() !== '\n';
  } finally {
    closeSync(handle);
  }
}

function append(file, line) {
  appendFileSync(file, `${endsMidLine(file) ? '\n' : ''}${line}\n`);
}

export function createJournal(dir, { secrets = [], now = () => new Date() } = {}) {
  mkdirSync(dir, { recursive: true });
  const scrub = createScrubber(secrets);
  const logFile = join(dir, 'log.jsonl');
  const timelineFile = join(dir, 'timeline.md');
  return {
    logFile,
    timelineFile,
    record(agent, event, message, data) {
      const time = now().toISOString();
      append(logFile, scrub(JSON.stringify({ time, agent, event, message, data })));
      append(timelineFile, scrub(`- ${time} **${agent}**: ${message.replaceAll(/\s+/g, ' ')}`));
    }
  };
}
