// The morning report, built only from what the run recorded.

import { readFileSync } from 'node:fs';
import { coverageSummary, localSummary } from './review.js';

function steps(state, prefix) {
  return Object.entries(state.steps).filter(([key]) => key.startsWith(prefix)).map(([, value]) => value);
}

export const HELD_BY_FIX = 'another fix in this file is waiting for review';
export const FIX_RUNNING = 'a fix in this file is in progress';
export const HELD_BY_PULL_REQUEST = 'an open pull request already changes this file';
/** Holds that can end during a run. */
const TEMPORARY = new Set([HELD_BY_FIX, FIX_RUNNING, HELD_BY_PULL_REQUEST]);

/** The tests job's scout steps, oldest cycle first. */
function testScouts(state) {
  const cycle = (key) => Number(key.slice('tests-scout:'.length)) || 0;
  return Object.entries(state.steps).filter(([key]) => key.startsWith('tests-scout:'))
    .sort(([a], [b]) => cycle(a) - cycle(b))
    .map(([, value]) => value);
}

/** Lasting skips from every cycle; holds only from the latest scout that could judge them, and not for a file since attempted. */
function testScoutSkips(state) {
  const scouts = testScouts(state);
  const latest = scouts.filter((scout) => scout.openRead !== false).at(-1);
  const attempted = new Set(steps(state, 'tdone:').filter((item) => item.status !== 'skipped').map((item) => item.path));
  return scouts.flatMap((scout) => (scout.skipped ?? [])
    .filter((item) => !TEMPORARY.has(item.reason) || (scout === latest && !attempted.has(item.path))));
}

/** The count of files below the minimum from the latest scout cycle: the scout sees all files each cycle, so cycles never add up. */
function latestFewLines(state) {
  return testScouts(state).at(-1)?.fewLines ?? 0;
}

/** One entry per file and reason: a skip recorded again in a later cycle is the same skip. Counts in the reason ("400, cap 50") do not make it a new one. */
function distinctSkips(items) {
  const seen = new Set();
  return items.filter((item) => {
    const id = `${item.path ?? item.key}|${String(item.reason).replace(/\(\d+, cap /, '(cap ')}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/**
 * `alreadyHavePr` holds the keys of approved issues the run never reached but which already
 * have a pull request: they are reported as skipped, not as waiting. Test steps (tdone:,
 * tests-scout:) are read apart from the fix steps and never count as fixes.
 */
export function collectFacts(state, { stopReason, geminiRequests, fixes = 0, attempts = 0, testPrs = 0, alreadyHavePr = new Set(), interim = false, interruptions }) {
  const done = steps(state, 'done:');
  const of = (status) => done.filter((item) => item.status === status);
  const tdone = steps(state, 'tdone:');
  const testsOf = (...statuses) => tdone.filter((item) => statuses.includes(item.status));
  const base = [
    ...steps(state, 'plan:').flatMap((plan) => plan.skipped ?? []),
    ...steps(state, 'veto:').flatMap((veto) => veto.vetoed.map((item) => ({ ...item, reason: `vetoed by the planner: ${item.reason}` }))),
    ...of('skipped')
  ];
  const held = Object.values(state.held ?? {}).filter((item) => !Object.hasOwn(state.steps, `done:${item.key}`));
  const heldTests = Object.values(state.heldTests ?? {}).filter((item) => !Object.hasOwn(state.steps, `tdone:${item.key}`));
  const handled = new Set([...done, ...base, ...held].map((item) => item.key));
  const approved = steps(state, 'plan:').flatMap((plan) => plan.selected);
  const paths = new Map(approved.map((item) => [item.key, item.path]));
  const unattempted = approved.filter((item) => !handled.has(item.key));
  const skipped = [
    ...base,
    ...unattempted.filter((item) => alreadyHavePr.has(item.key)).map((item) => ({ key: item.key, path: item.path, reason: 'already has a pull request' })),
    ...testScoutSkips(state),
    ...held,
    ...heldTests,
    ...testsOf('skipped')
  ];
  return {
    runId: state.runId,
    interim,
    stopReason,
    geminiRequests,
    fixes,
    attempts,
    testPrs,
    opened: of('pull_request'),
    unverified: of('unverified'),
    failed: of('failed'),
    testsAdded: testsOf('pull_request'),
    testsNotAdded: testsOf('unverified', 'failed'),
    fewLines: latestFewLines(state),
    skipped: distinctSkips(skipped.map((item) => ({ ...item, path: item.path ?? paths.get(item.key) }))),
    waiting: unattempted.filter((item) => !alreadyHavePr.has(item.key)),
    interruptions
  };
}

const FORBIDDEN_CLAIM = /\b(?:merged|approved|reviewed)\b/i;

/** True when a written summary says anything was merged, approved or reviewed: the crew never does any of that. */
export function claimsDecision(summary) {
  return FORBIDDEN_CLAIM.test(String(summary ?? ''));
}

/** A fixed summary built only from the log counts, used when Gemini's summary is not allowed. */
export function templateSummary(facts) {
  return `The run ended because ${facts.stopReason}. It made ${facts.fixes} verified fixes and ${facts.testPrs} verified test pull requests in ${facts.attempts} attempts. `
    + `${facts.failed.length + facts.testsNotAdded.filter((item) => item.status === 'failed').length} attempts failed and `
    + `${facts.unverified.length + facts.testsNotAdded.filter((item) => item.status === 'unverified').length} could not be verified. `
    + `${facts.skipped.length} items were skipped and ${facts.waiting.length} were not attempted. The crew only opens draft pull requests for people to look at; the lists below come from the log.`;
}

function section(title, lines) {
  return [`## ${title}`, '', ...(lines.length > 0 ? lines : ['Nothing.']), ''];
}

function gateSentence(all, singular, plural) {
  const count = (gate) => all.filter((item) => item.gate === gate).length;
  const ran = all.length - count('not run');
  if (ran === 0) return `No ${singular} reached the quality gate.`;
  return `The gate ran for ${ran} of ${all.length} ${plural}: ${count('OK')} passed, ${ran - count('OK')} failed.`;
}

/** One sentence per job type: fixes, and test pull requests. A type with no attempts is left out unless neither had any. */
export function gateLines({ opened, unverified, failed, testsAdded = [], testsNotAdded = [] }) {
  const fixes = [...opened, ...unverified, ...failed];
  const tests = [...testsAdded, ...testsNotAdded];
  const lines = [];
  if (fixes.length > 0) lines.push(gateSentence(fixes, 'fix', 'attempted fixes'));
  if (tests.length > 0) lines.push(gateSentence(tests, 'test pull request', 'test pull requests'));
  return lines.length > 0 ? lines : ['No fix or test pull request reached the quality gate.'];
}

function skippedLines(skipped) {
  // Files over the cap share one line, whatever their own counts.
  const byReason = Map.groupBy(skipped, (item) => item.reason.replace(/\(\d+, cap /, '(cap '));
  return [...byReason].map(([reason, items]) => {
    const paths = [...new Set(items.map((item) => item.path ?? item.key))];
    const more = paths.length > 3 ? ` and ${paths.length - 3} more files` : '';
    return `- ${reason}: ${items.length} (${paths.slice(0, 3).join(', ')}${more})`;
  });
}

/**
 * Every "resume" event of the run log, with the time of the line before it. Returns undefined when the log
 * cannot be read, so the report then has no Interruptions section.
 */
export function readInterruptions(logFile) {
  let text;
  try {
    text = readFileSync(logFile, 'utf8');
  } catch {
    return undefined;
  }
  const found = [];
  let previous;
  let beforeTools;
  for (const raw of text.split('\n')) {
    let entry;
    try {
      entry = JSON.parse(raw);
    } catch {
      continue;
    }
    if (entry === null || typeof entry !== 'object') continue;
    if (entry.event === 'resume') {
      const saved = /\((\d+) steps already saved\)/.exec(String(entry.message ?? ''));
      found.push({ time: entry.time, steps: saved ? Number(saved[1]) : undefined, stoppedAt: beforeTools });
      beforeTools = undefined;
    }
    if (entry.event === 'tools') beforeTools = previous;
    if (entry.time !== undefined) previous = entry.time;
  }
  return found;
}

function interruptionLines(items) {
  if (items.length === 0) return ['None: the run was not interrupted.'];
  return items.map((item) => `- ${item.stoppedAt ? `last activity at ${item.stoppedAt} (UTC), ` : ''}resumed at ${item.time} (UTC) with ${item.steps ?? 'an unknown number of'} saved steps`);
}

export function renderReport(facts, summary) {
  const line = (item) => `- ${item.rule} in ${item.path}`;
  const approval = [
    ...facts.opened.map((item) => `- Review and merge: ${item.url}`),
    ...facts.testsAdded.map((item) => `- Review and merge the tests for ${item.path}: ${item.url}`),
    ...facts.unverified.map((item) => `- Unverified, look at ${item.url ?? `local branch \`${item.branch}\``} (${item.path}): ${item.reason}`)
  ];
  const closed = (item) => (item.closed ? `; pull request closed${item.branchDeleted ? ', fix branch deleted' : ', fix branch kept'}: ${item.url}` : '');
  return [
    `# Night crew report, run ${facts.runId}${facts.interim ? ' (interim, run still going)' : ''}`,
    '',
    `${facts.interim ? 'Interim, run still going' : `Ended because ${facts.stopReason}`}. Verified fixes: ${facts.fixes}. Attempts: ${facts.attempts}. Verified test pull requests: ${facts.testPrs}.${facts.geminiRequests === undefined ? '' : ` Gemini requests today: ${facts.geminiRequests}.`}`,
    '',
    ...(summary ? ['## Summary (written by Gemini; the lists below come from the log)', '', summary.trim(), ''] : []),
    ...section('Fixed, pull request ready for review', facts.opened.map((item) => `${line(item)}: ${item.url} (tests ${item.tests}, gate ${item.gate})`)),
    ...section('Unverified (tests or gate did not run; not counted as fixes)', facts.unverified.map((item) => `- unverified: ${item.rule} in ${item.path}: ${item.reason} (tests ${item.tests}, gate ${item.gate})`)),
    ...section('Failed', facts.failed.map((item) => `${line(item)}: ${item.reason} (tests ${item.tests}, gate ${item.gate}${closed(item)})`)),
    ...section('Tests added', facts.testsAdded.map((item) => `- ${item.path}: ${item.url} (${coverageSummary(item.path, item.coverage)}${item.local ? `; ${localSummary(item.path, item.local)}` : ''})`)),
    ...section('Test attempts that did not pass', facts.testsNotAdded.map((item) => `- ${item.repaired && item.status === 'failed' ? 'failed after one repair' : item.status}: tests for ${item.path}: ${item.reason}${item.detail ? `; first error: ${item.detail}` : ''}${item.local ? `; ${localSummary(item.path, item.local)}` : ''}${item.url ? ` (${item.url})` : ''}${item.closed ? '; pull request closed' : ''}`)),
    ...section('Quality gate', gateLines(facts)),
    ...(facts.interruptions === undefined ? [] : section('Interruptions', interruptionLines(facts.interruptions))),
    ...section('Needs your approval', approval),
    ...section('Skipped', [...skippedLines(facts.skipped), ...(facts.fewLines > 0 ? [`- too few uncovered lines: ${facts.fewLines} files`] : [])]),
    ...section('Approved but not attempted', facts.waiting.map(line))
  ].join('\n');
}
