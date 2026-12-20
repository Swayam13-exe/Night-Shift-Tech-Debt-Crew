// Decides the fate of a draft pull request: waits (with a time limit) for the
// required checks, reads the SonarQube gate of that pull request, then either marks
// it ready for review or closes it and deletes the branch. Nothing is ever merged.

import { setTimeout as delay } from 'node:timers/promises';

const FAILED = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale']);

/** Sorts the required checks into failed and pending. Names match by part, any case. */
export function evaluateChecks(runs, required) {
  const failed = [];
  const pending = [];
  for (const name of required) {
    const matches = runs.filter((item) => item.name.toLowerCase().includes(name.toLowerCase()));
    if (matches.length === 0) pending.push(name);
    for (const item of matches) {
      if (item.status !== 'completed') pending.push(item.name);
      else if (FAILED.has(item.conclusion)) failed.push(item.name);
      else if (item.conclusion !== 'success') pending.push(item.name);
    }
  }
  return { failed: [...new Set(failed)], pending: [...new Set(pending)] };
}

async function waitForChecks({ github, sha, required, deadline, pollMs, sleep, now }) {
  for (;;) {
    const { failed, pending } = evaluateChecks(await github.checkRuns(sha), required);
    if (failed.length > 0) return { state: 'failed', failed, pending };
    if (pending.length === 0) return { state: 'green', failed, pending };
    if (now() + pollMs > deadline) return { state: 'timeout', failed, pending };
    await sleep(pollMs);
  }
}

async function waitForGate({ sonar, number, deadline, pollMs, sleep, now }) {
  for (;;) {
    const gate = await sonar.pullRequestGate(number);
    if (gate.status === 'OK' || gate.status === 'ERROR') return gate;
    if (now() + pollMs > deadline) return gate;
    await sleep(pollMs);
  }
}

const failedConditions = (gate) => (gate?.conditions ?? []).filter((item) => item.status === 'ERROR').map((item) => item.metricKey);

const percent = (value) => (Number.isInteger(value * 10) ? value.toFixed(1) : String(value));

/** A report phrase for a file's coverage numbers; a number that was not read says "not measured". */
export function coverageSummary(path, coverage) {
  if (!coverage) return `coverage of ${path}: not measured`;
  const on = (value) => (value === null || value === undefined ? 'not measured' : `${percent(value)}%`);
  return `coverage of ${path}: ${on(coverage.main)} on main, ${on(coverage.pr)} on this PR`;
}

/** A report phrase for the local run. Always starts with "local:", so it is never read as a SonarQube figure. */
export function localSummary(path, local) {
  if (!local || local.measured !== true) return 'local: not measured';
  return `local: the new test file alone covers ${percent(local.percent)}% of ${path} (${local.covered} of ${local.total} lines, node's line count, not SonarQube's)`;
}

/** The evidence line for a file's coverage. A number SonarQube did not give is never replaced by another. */
export function coverageLine(path, { main, pr }) {
  const onMain = main === null ? 'not measured' : `${percent(main)}%`;
  if (pr === null) {
    return `- Coverage: not measured (SonarQube has no coverage for this file on the pull request); on main: ${onMain}`;
  }
  return `- Coverage of \`${path}\`: ${onMain} on main, ${percent(pr)}% on this PR`;
}

/** Reads the file's coverage on main and on the pull request. Waits (bounded) for the analysis to show it when asked. */
async function readCoverageNumbers({ sonar, path, number, wait, waitMs, pollMs, sleep, now }) {
  const read = (options) => Promise.resolve(sonar.fileCoverage(path, options)).then((item) => item?.coverage ?? null, () => null);
  const end = now() + waitMs;
  let pr = await read({ pullRequest: number });
  // Each round pauses once and reads again; it ends when the data shows or the next pause would pass the deadline.
  for (let attempt = 0; wait && pr === null; attempt += 1) {
    if (now() + pollMs > end) break;
    await sleep(pollMs);
    pr = await read({ pullRequest: number });
  }
  return { main: await read(), pr };
}

function evidence({ issue, job, verification, checks, gate, verdict, coverage, local }) {
  const conditions = failedConditions(gate);
  const checksLine = {
    green: 'all required checks passed',
    failed: `failed: ${checks?.failed?.join(', ')}`,
    timeout: `not finished in time: ${checks?.pending?.join(', ')}`
  }[checks?.state] ?? 'not checked';
  const gateLine = gate ? `${gate.status}${conditions.length > 0 ? ` (failed conditions: ${conditions.join(', ')})` : ''}` : 'not read';
  return [
    '### Night crew evidence',
    '',
    ...(job?.lines ?? [`- Rule: \`${issue.rule}\` (SonarQube issue \`${issue.key}\`)`, `- File: \`${issue.path}\``]),
    `- Tests against the clean-base baseline: ${verification.summary ?? verification.tests}`,
    ...(coverage ? [coverageLine(job.path, coverage)] : []),
    ...(local ? [`- ${localSummary(job.path, local)} (measured on this machine, not by SonarQube)`] : []),
    `- Required checks: ${checksLine}`,
    `- SonarQube quality gate for this pull request: ${gateLine}`,
    `- Verdict: ${verdict}`
  ].join('\n');
}

/**
 * Returns { status, url, tests, gate, reason }. `pull_request` means the pull
 * request was marked ready; `failed` means it was closed with a comment and its
 * branch deleted; `unverified` means the checks or the gate gave no verdict, so
 * the pull request stays a draft for a person.
 */
export async function reviewPullRequest({
  github, sonar, pr, issue, job, verification, branch, required, timeoutMs = 600_000, pollMs = 15_000, sleep = delay, now = Date.now,
  coverageWaitMs = 120_000, localCoverage
}) {
  const deadline = now() + timeoutMs;
  const base = { url: pr.url, tests: verification.tests, branch };

  const settle = async (status, gate, checks, reason) => {
    const verdict = status === 'pull_request' ? 'passed, marked ready for review' : reason;
    // Only a tests job (job.path) reports coverage; it waits for the analysis only when the pull request passed.
    const coverage = job?.path
      ? await readCoverageNumbers({ sonar, path: job.path, number: pr.number, wait: status === 'pull_request', waitMs: coverageWaitMs, pollMs, sleep, now })
      : undefined;
    // Only when SonarQube gave no number for the pull request. Informational: it never changes the status.
    let local;
    if (coverage && coverage.pr === null && localCoverage) {
      try {
        local = await localCoverage();
      } catch {
        local = { measured: false };
      }
      if (!local || typeof local !== 'object') local = { measured: false };
    }
    await github.comment(pr.number, evidence({ issue, job, verification, checks, gate, verdict, coverage, local }));
    return { ...base, status, reason, gate: gate?.status ?? 'not run', ...(coverage ? { coverage } : {}), ...(local ? { local } : {}) };
  };

  /** Closes the pull request, which already carries the comment saying why. */
  const close = async (result) => {
    await github.close(pr.number);
    try {
      await github.deleteBranch(branch);
      return { ...result, closed: true, branchDeleted: true };
    } catch (error) {
      return { ...result, closed: true, branchDeleted: false, reason: `${result.reason} (the branch could not be deleted: ${error.message})` };
    }
  };

  try {
    const checks = await waitForChecks({ github, sha: pr.sha, required, deadline, pollMs, sleep, now });
    if (checks.state === 'timeout') {
      return await settle('unverified', undefined, checks, `required checks did not finish within ${Math.round(timeoutMs / 60_000)} minutes: ${checks.pending.join(', ')}`);
    }
    if (checks.state === 'failed') {
      return await close(await settle('failed', undefined, checks, `required checks failed: ${checks.failed.join(', ')}`));
    }
    const gate = await waitForGate({ sonar, number: pr.number, deadline, pollMs, sleep, now });
    if (gate.status === 'ERROR') {
      return await close(await settle('failed', gate, checks, `the quality gate failed: ${failedConditions(gate).join(', ')}`));
    }
    if (gate.status !== 'OK') {
      return await settle('unverified', gate, checks, `the quality gate gave no verdict (${gate.status})`);
    }
    const done = await settle('pull_request', gate, checks);
    if (pr.draft) await github.markReady(pr.nodeId);
    return done;
  } catch (error) {
    // Nothing was decided, so the pull request stays a draft.
    return { ...base, status: 'unverified', gate: 'not run', reason: `could not complete the review: ${error.message}` };
  }
}
