import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const categories = [
  'false-positive',
  'false-negative',
  'lost-configuration',
  'analysis-error',
  'performance',
  'pinned-regression',
];
const findingKinds = ['unusedDependencies', 'unusedDevDependencies', 'missingDependencies'];

function matches(expected, actual, moving) {
  if (expected === null || typeof expected !== 'object') return expected === actual;
  if (actual === null || typeof actual !== 'object') return false;
  if (Array.isArray(expected)) return isDeepStrictEqual(expected, actual);
  return Object.entries(expected).every(([key, value]) => {
    if (!Object.hasOwn(actual, key)) return false;
    if (moving && key === 'position') return true;
    if (
      moving &&
      key === 'pointer' &&
      typeof value === 'string' &&
      typeof actual[key] === 'string'
    ) {
      const stable = (pointer) => pointer.replace(/\/(?:0|[1-9]\d*)(?=\/|$)/gu, '/*');
      return stable(value) === stable(actual[key]);
    }
    return matches(value, actual[key], moving);
  });
}

function statusChecks(project, snapshot, moving) {
  const packages = new Map(snapshot.report.packages.map((pkg) => [pkg.name, pkg]));
  return project.checks.flatMap((check) => {
    const actual = packages.get(check.package);
    const status = actual?.status ?? 'absent';
    const evidence = actual?.evidence ?? [];
    const failure = {
      check: check.id,
      expectedStatus: check.status,
      status,
      hasWitness: snapshot.witnesses[check.id].present,
      expectedEvidence: check.evidence !== undefined,
      hasEvidence:
        check.evidence === undefined ||
        evidence.some((item) => matches(check.evidence, item, moving)),
      forbiddenEvidence:
        check.forbidEvidence !== undefined &&
        evidence.some((item) => matches(check.forbidEvidence, item, moving)),
    };
    return !failure.hasWitness ||
      status !== check.status ||
      !failure.hasEvidence ||
      failure.forbiddenEvidence
      ? [failure]
      : [];
  });
}

export function reviewedReportDigest(report) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        ...report,
        tool: { ...report.tool, version: '<version>' },
        project: { ...report.project, root: '<root>' },
      }),
    )
    .digest('hex');
}

export function pinnedFailures(project, snapshot) {
  if (!snapshot.report) return [{ check: snapshot.state }];
  const findings = statusChecks(project, snapshot, false);
  if (!isDeepStrictEqual(project.diagnostics, snapshot.report.diagnostics)) {
    findings.push({ check: 'diagnostics' });
  }
  if (reviewedReportDigest(snapshot.report) !== project.reportSha256)
    findings.push({ check: 'complete-report' });
  return findings;
}

function inScope(file, scope) {
  return (
    !file
      .split('/')
      .slice(0, -1)
      .some((part) => scope.excludedDirectories.includes(part)) &&
    !scope.ignorePaths.some((path) => file === path || file.startsWith(path + '/'))
  );
}

function findingDelta(before, after) {
  return Object.fromEntries(
    findingKinds.map((kind) => {
      const previous = new Set(before[kind]);
      return [kind, after[kind].filter((name) => !previous.has(name))];
    }),
  );
}

function repeatableRegression(pinned, upstream) {
  const reviewed = pinned.timingsMs;
  const latest = upstream.timingsMs;
  if (reviewed.length !== 3 || latest.length !== 3) return false;
  const baseline = Math.max(...reviewed);
  const newFloor = Math.min(...latest);
  const oldFiles = pinned.report.diagnostics.sourceFilesScanned;
  const newFiles = upstream.report.diagnostics.sourceFilesScanned;
  return (
    newFloor - baseline >= 500 &&
    newFloor > 2 * baseline * Math.max(1, newFiles / Math.max(1, oldFiles))
  );
}

function hasNewSourceEvidence(name, pinned, upstream, sourceChanged) {
  if (!sourceChanged) return false;
  const actual = upstream.report.packages.find((pkg) => pkg.name === name);
  return actual.evidence.some((evidence) => {
    if (evidence.kind !== 'source') return false;
    const { file, specifier } = evidence;
    const packageName = specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/');
    return (
      packageName === name &&
      [pinned.report.scope, upstream.report.scope].every(
        (scope) => inScope(file, scope) && scope.sourceExtensions.includes(extname(file)),
      ) &&
      sourceChanged(evidence)
    );
  });
}

export function compareUpstream(project, pinned, upstream, pinFailures, sourceChanged) {
  const alerts = [];
  const changes = [];
  let additions;
  const alert = (category, check) => alerts.push({ category, check });
  const change = (kind, check) => changes.push({ kind, check });

  if (!pinned.report || pinned.state !== 'complete') {
    if (pinned.state === 'analysis-error') alert('analysis-error', 'reviewed-pin');
    else change('incomplete', 'reviewed-pin');
  } else if (pinFailures.length > 0) {
    for (const { check } of pinFailures) alert('pinned-regression', check);
  }
  if (!upstream.report || upstream.state !== 'complete') {
    if (upstream.state === 'analysis-error') alert('analysis-error', 'upstream');
    else change(upstream.state === 'missing-input' ? 'upstream-change' : 'incomplete', 'upstream');
    return { alerts, changes };
  }
  if (!pinned.report || pinFailures.length > 0 || upstream.commit === pinned.commit)
    return { alerts, changes };

  const frameworkVersionsChanged = !isDeepStrictEqual(
    pinned.frameworkVersions,
    upstream.frameworkVersions,
  );
  for (const failure of statusChecks(project, upstream, true)) {
    const check = project.checks.find(({ id }) => id === failure.check);
    const declaredChanged = pinned.declared[check.package] !== upstream.declared[check.package];
    const witnessInScope = [check.witness, ...(check.witnesses ?? [])].every(({ file }) =>
      inScope(file, upstream.report.scope),
    );
    const witnessChanged = !isDeepStrictEqual(
      pinned.witnesses[check.id],
      upstream.witnesses[check.id],
    );
    if (
      frameworkVersionsChanged ||
      !failure.hasWitness ||
      !witnessInScope ||
      declaredChanged ||
      witnessChanged
    ) {
      change('upstream-input-changed', check.id);
    } else if (
      check.status === 'used' &&
      (failure.status === 'unused' || failure.status === 'missing')
    ) {
      alert('false-positive', check.id);
    } else if (failure.forbiddenEvidence) {
      alert(check.status === 'absent' ? 'false-positive' : 'false-negative', check.id);
    } else if (
      check.status === 'unused' &&
      failure.status === 'used' &&
      hasNewSourceEvidence(check.package, pinned, upstream, sourceChanged)
    ) {
      change('upstream-input-changed', check.id);
    } else if (
      (check.status === 'missing' && failure.status !== 'missing') ||
      (check.status === 'unused' && failure.status === 'used')
    ) {
      alert('false-negative', check.id);
    } else if (
      failure.expectedEvidence &&
      !failure.hasEvidence &&
      ['config', 'framework', 'script'].includes(check.evidence.kind)
    ) {
      alert('lost-configuration', check.id);
    } else if (failure.expectedEvidence && !failure.hasEvidence) {
      alert('false-negative', check.id);
    } else {
      change('upstream-status-changed', check.id);
    }
  }

  const added = findingDelta(pinned.report.findings, upstream.report.findings);
  if (Object.values(added).some((names) => names.length)) additions = added;
  if (!isDeepStrictEqual(pinned.report.diagnostics, upstream.report.diagnostics)) {
    change('upstream-diagnostics-changed', 'diagnostics');
  }
  if (repeatableRegression(pinned, upstream)) alert('performance', 'repeated-scan');
  return { alerts, changes, ...(additions ? { addedFindings: additions } : {}) };
}
