// Turns raw SonarQube issues into a ranked list. Pure and deterministic.

const TYPE_ORDER = ['BUG', 'VULNERABILITY', 'CODE_SMELL'];
const SEVERITY_ORDER = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'INFO'];
const UNIT_MINUTES = { d: 480, h: 60, min: 1 };

/** SonarQube effort such as "1h30min" in minutes; unknown effort counts as huge. */
export function effortMinutes(effort) {
  const parts = [...String(effort ?? '').matchAll(/(\d{1,6})(d|h|min)/g)];
  if (parts.length === 0) return Number.MAX_SAFE_INTEGER;
  return parts.reduce((total, [, amount, unit]) => total + Number(amount) * UNIT_MINUTES[unit], 0);
}

function position(order, value) {
  const index = order.indexOf(value);
  return index === -1 ? order.length : index;
}

export function toCandidate(issue) {
  return {
    key: issue.key,
    rule: issue.rule,
    type: issue.type,
    severity: issue.severity,
    path: issue.component.slice(issue.component.indexOf(':') + 1),
    line: issue.line ?? null,
    message: issue.message,
    minutes: effortMinutes(issue.effort),
    security: issue.type === 'VULNERABILITY' || (issue.impacts ?? []).some((impact) => impact.softwareQuality === 'SECURITY')
  };
}

/** Bugs first, then by severity, then the quickest. Ties break on the key. */
export function rankIssues(issues) {
  return issues.map(toCandidate).sort((a, b) =>
    position(TYPE_ORDER, a.type) - position(TYPE_ORDER, b.type) ||
    position(SEVERITY_ORDER, a.severity) - position(SEVERITY_ORDER, b.severity) ||
    a.minutes - b.minutes ||
    a.key.localeCompare(b.key));
}
