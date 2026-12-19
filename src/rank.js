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

/** The coverage measures of a component, each a number or null when absent. */
export function readCoverage(measures = []) {
  const value = (metric) => {
    const text = measures.find((item) => item.metric === metric)?.value;
    const number = text === undefined ? Number.NaN : Number(text);
    return Number.isFinite(number) ? number : null;
  };
  return { coverage: value('coverage'), uncoveredLines: value('uncovered_lines'), linesToCover: value('lines_to_cover') };
}

/** A component_tree file with its coverage measures as numbers; unreadable measures are null. */
export function toCoverageFile(component) {
  const { coverage, uncoveredLines, linesToCover } = readCoverage(component.measures);
  return {
    path: component.path ?? component.key.slice(component.key.indexOf(':') + 1),
    uncoveredLines, linesToCover, coverage
  };
}

/**
 * Files with the most uncovered lines first; ties break on the path. Files without
 * a readable uncovered_lines count are dropped, never guessed.
 */
export function rankCoverage(components) {
  return components.map(toCoverageFile)
    .filter((file) => file.uncoveredLines !== null)
    .sort((a, b) => b.uncoveredLines - a.uncoveredLines || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Ranges of uncovered lines from SonarQube's "line=hits;line=hits" text, such as
 * [{ from: 3, to: 5 }, { from: 9, to: 9 }]. Lines with zero hits are uncovered.
 */
export function uncoveredRanges(hitData) {
  const lines = String(hitData ?? '').split(';')
    .map((pair) => pair.split('='))
    .filter(([line, hits]) => /^\d+$/.test(line ?? '') && hits === '0')
    .map(([line]) => Number(line))
    .sort((a, b) => a - b);
  const ranges = [];
  for (const line of lines) {
    const last = ranges.at(-1);
    if (last && line === last.to + 1) last.to = line;
    else if (!last || line > last.to) ranges.push({ from: line, to: line });
  }
  return ranges;
}

/** Bugs first, then by severity, then the quickest. Ties break on the key. */
export function rankIssues(issues) {
  return issues.map(toCandidate).sort((a, b) =>
    position(TYPE_ORDER, a.type) - position(TYPE_ORDER, b.type) ||
    position(SEVERITY_ORDER, a.severity) - position(SEVERITY_ORDER, b.severity) ||
    a.minutes - b.minutes ||
    a.key.localeCompare(b.key));
}
