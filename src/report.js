// The morning report, built only from what the run recorded.

import { coverageSummary } from './review.js';

function steps(state, prefix) {
  return Object.entries(state.steps).filter(([key]) => key.startsWith(prefix)).map(([, value]) => value);
}

/**
 * `alreadyHavePr` holds the keys of approved issues the run never reached but which already
 * have a pull request: they are reported as skipped, not as waiting. Test steps (tdone:,
 * tests-scout:) are read apart from the fix steps and never count as fixes.
 */
export function collectFacts(state, { stopReason, geminiRequests, fixes = 0, attempts = 0, testPrs = 0, alreadyHavePr = new Set() }) {
  const done = steps(state, 'done:');
  const of = (status) => done.filter((item) => item.status === status);
  const tdone = steps(state, 'tdone:');
  const testsOf = (...statuses) => tdone.filter((item) => statuses.includes(item.status));
  const base = [
    ...steps(state, 'plan:').flatMap((plan) => plan.skipped),
    ...steps(state, 'veto:').flatMap((veto) => veto.vetoed.map((item) => ({ ...item, reason: `vetoed by the planner: ${item.reason}` }))),
    ...of('skipped')
  ];
  const handled = new Set([...done, ...base].map((item) => item.key));
  const approved = steps(state, 'plan:').flatMap((plan) => plan.selected);
  const paths = new Map(approved.map((item) => [item.key, item.path]));
  const unattempted = approved.filter((item) => !handled.has(item.key));
  const skipped = [
    ...base,
    ...unattempted.filter((item) => alreadyHavePr.has(item.key)).map((item) => ({ key: item.key, path: item.path, reason: 'already has a pull request' })),
    ...steps(state, 'tests-scout:').flatMap((scout) => scout.skipped),
    ...testsOf('skipped')
  ];
  return {
    runId: state.runId,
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
    fewLines: Math.max(0, ...steps(state, 'tests-scout:').map((scout) => scout.fewLines ?? 0)),
    skipped: skipped.map((item) => ({ ...item, path: item.path ?? paths.get(item.key) })),
    waiting: unattempted.filter((item) => !alreadyHavePr.has(item.key))
  };
}

function section(title, lines) {
  return [`## ${title}`, '', ...(lines.length > 0 ? lines : ['Nothing.']), ''];
}

function gateLine({ opened, unverified, failed }) {
  const all = [...opened, ...unverified, ...failed];
  const count = (gate) => all.filter((item) => item.gate === gate).length;
  const ran = all.length - count('not run');
  if (ran === 0) return 'No fix reached the quality gate.';
  return `The gate ran for ${ran} of ${all.length} attempted fixes: ${count('OK')} passed, ${ran - count('OK')} failed.`;
}

function skippedLines(skipped) {
  const byReason = Map.groupBy(skipped, (item) => item.reason);
  return [...byReason].map(([reason, items]) => {
    const paths = [...new Set(items.map((item) => item.path ?? item.key))];
    const more = paths.length > 3 ? ` and ${paths.length - 3} more files` : '';
    return `- ${reason}: ${items.length} (${paths.slice(0, 3).join(', ')}${more})`;
  });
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
    `# Night crew report, run ${facts.runId}`,
    '',
    `Ended because ${facts.stopReason}. Verified fixes: ${facts.fixes}. Attempts: ${facts.attempts}. Verified test pull requests: ${facts.testPrs}. Gemini requests today: ${facts.geminiRequests}.`,
    '',
    ...(summary ? ['## Summary (written by Gemini; the lists below come from the log)', '', summary.trim(), ''] : []),
    ...section('Fixed, pull request ready for review', facts.opened.map((item) => `${line(item)}: ${item.url} (tests ${item.tests}, gate ${item.gate})`)),
    ...section('Unverified (tests or gate did not run; not counted as fixes)', facts.unverified.map((item) => `- unverified: ${item.rule} in ${item.path}: ${item.reason} (tests ${item.tests}, gate ${item.gate})`)),
    ...section('Failed', facts.failed.map((item) => `${line(item)}: ${item.reason} (tests ${item.tests}, gate ${item.gate}${closed(item)})`)),
    ...section('Tests added', facts.testsAdded.map((item) => `- ${item.path}: ${item.url} (${coverageSummary(item.path, item.coverage)})`)),
    ...section('Test attempts that did not pass', facts.testsNotAdded.map((item) => `- ${item.status}: tests for ${item.path}: ${item.reason}${item.url ? ` (${item.url})` : ''}${item.closed ? '; pull request closed' : ''}`)),
    ...section('Quality gate', [gateLine(facts)]),
    ...section('Needs your approval', approval),
    ...section('Skipped', [...skippedLines(facts.skipped), ...(facts.fewLines > 0 ? [`- too few uncovered lines: ${facts.fewLines} files`] : [])]),
    ...section('Approved but not attempted', facts.waiting.map(line))
  ].join('\n');
}
