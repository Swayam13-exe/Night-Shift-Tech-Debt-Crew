// Reads the failing tests out of a node:test run, so a fix can be judged against
// the failures the clean base branch already has. Pure and deterministic.

const ANSI = /\u001B\[[0-9;]*m/g;
const SPEC_TIME = /^\d+(?:\.\d+)?ms$/;
const TAP_HEAD = /^not ok \d+ - /;
const isSpace = (char) => char !== undefined && char.trim() === '';

/** The test name in a spec line such as "✖ name (12ms)", or undefined. Linear time. */
export function specName(line) {
  const text = line.trim();
  if (!text.startsWith('✖') || !isSpace(text[1])) return undefined;
  const body = text.slice(1).trim();
  if (body === '') return undefined;
  if (body.endsWith(')')) {
    const open = body.lastIndexOf('(');
    const head = body.slice(0, open);
    if (open > 0 && isSpace(head.at(-1)) && head.trim() !== '' && SPEC_TIME.test(body.slice(open + 1, -1))) {
      return head.trim();
    }
  }
  return body;
}

/** The test name in a TAP line such as "not ok 3 - name # note", or undefined. Linear time. */
export function tapName(line) {
  const text = line.trimStart();
  const head = TAP_HEAD.exec(text);
  if (!head) return undefined;
  const rest = text.slice(head[0].length);
  const first = rest.search(/\S/);
  if (first === -1) return undefined;
  for (let at = rest.indexOf('#'); at !== -1; at = rest.indexOf('#', at + 1)) {
    if (at > first && isSpace(rest[at - 1])) return rest.slice(0, at).trim();
  }
  return rest.trim();
}
// Headings and counters that also start with a cross but name no test.
const NOT_A_TEST = /^(?:failing tests:?|fail \d+)$/i;
const TMP_RACE = /\btmp-\d+\b/;

const normalise = (name) => name.replaceAll('\\', '/').trim();

/** The sorted names of the failing tests (and failing test files) in the output. */
export function parseFailures(output) {
  const names = new Set();
  for (const line of String(output ?? '').replace(ANSI, '').split(/\r?\n/)) {
    const name = specName(line) ?? tapName(line);
    if (name && !NOT_A_TEST.test(name)) names.add(normalise(name));
  }
  return [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** True when the output shows the temporary-directory race known on Windows. */
export function looksLikeTmpRace(output) {
  return TMP_RACE.test(String(output ?? ''));
}

/** The failures a run has beyond `baseline`. */
export function newFailures(failures, baseline) {
  const known = new Set(baseline);
  return failures.filter((name) => !known.has(name));
}
