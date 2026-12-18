// Reads the failing tests out of a node:test run, so a fix can be judged against
// the failures the clean base branch already has. Pure and deterministic.

const ANSI = /\u001B\[[0-9;]*m/g;
const SPEC_FAIL = /^\s*✖\s+(.+?)(?:\s+\(\d+(?:\.\d+)?ms\))?\s*$/;
const TAP_FAIL = /^\s*not ok \d+ - (.+?)(?:\s+#.*)?\s*$/;
// Headings and counters that also start with a cross but name no test.
const NOT_A_TEST = /^(?:failing tests:?|fail \d+)$/i;
const TMP_RACE = /\btmp-\d+\b/;

const normalise = (name) => name.replaceAll('\\', '/').trim();

/** The sorted names of the failing tests (and failing test files) in the output. */
export function parseFailures(output) {
  const names = new Set();
  for (const line of String(output ?? '').replace(ANSI, '').split(/\r?\n/)) {
    const name = (SPEC_FAIL.exec(line) ?? TAP_FAIL.exec(line))?.[1];
    if (name && !NOT_A_TEST.test(name)) names.add(normalise(name));
  }
  return [...names].sort();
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
