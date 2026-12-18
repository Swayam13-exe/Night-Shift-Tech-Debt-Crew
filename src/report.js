// The morning report, built only from what the run recorded.

function steps(state, prefix) {
  return Object.entries(state.steps).filter(([key]) => key.startsWith(prefix)).map(([, value]) => value);
}

export function collectFacts(state, { stopReason, geminiRequests, fixes = 0, attempts = 0 }) {
  const done = steps(state, 'done:');
  const of = (status) => done.filter((item) => item.status === status);
  const skipped = [
    ...steps(state, 'plan:').flatMap((plan) => plan.skipped),
    ...steps(state, 'veto:').flatMap((veto) => veto.vetoed.map((item) => ({ ...item, reason: `vetoed by the planner: ${item.reason}` }))),
    ...of('skipped')
  ];
  const handled = new Set([...done, ...skipped].map((item) => item.key));
  const approved = steps(state, 'plan:').flatMap((plan) => plan.selected);
  const paths = new Map(approved.map((item) => [item.key, item.path]));
  return {
    runId: state.runId,
    stopReason,
    geminiRequests,
    fixes,
    attempts,
    opened: of('pull_request'),
    unverified: of('unverified'),
    failed: of('failed'),
    skipped: skipped.map((item) => ({ ...item, path: item.path ?? paths.get(item.key) })),
    waiting: approved.filter((item) => !handled.has(item.key))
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
    ...facts.unverified.map((item) => `- Unverified, look at ${item.url ?? `local branch \`${item.branch}\``} (${item.path}): ${item.reason}`)
  ];
  const closed = (item) => (item.closed ? `; pull request closed${item.branchDeleted ? ', fix branch deleted' : ', fix branch kept'}: ${item.url}` : '');
  return [
    `# Night crew report, run ${facts.runId}`,
    '',
    `Ended because ${facts.stopReason}. Verified fixes: ${facts.fixes}. Attempts: ${facts.attempts}. Gemini requests today: ${facts.geminiRequests}.`,
    '',
    ...(summary ? ['## Summary (written by Gemini; the lists below come from the log)', '', summary.trim(), ''] : []),
    ...section('Fixed, pull request ready for review', facts.opened.map((item) => `${line(item)}: ${item.url} (tests ${item.tests}, gate ${item.gate})`)),
    ...section('Unverified (tests or gate did not run; not counted as fixes)', facts.unverified.map((item) => `- unverified: ${item.rule} in ${item.path}: ${item.reason} (tests ${item.tests}, gate ${item.gate})`)),
    ...section('Failed', facts.failed.map((item) => `${line(item)}: ${item.reason} (tests ${item.tests}, gate ${item.gate}${closed(item)})`)),
    ...section('Quality gate', [gateLine(facts)]),
    ...section('Needs your approval', approval),
    ...section('Skipped', skippedLines(facts.skipped)),
    ...section('Approved but not attempted', facts.waiting.map(line))
  ].join('\n');
}
