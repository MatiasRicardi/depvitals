import { readFileSync } from 'node:fs';

const coverage = new Map([
  ['react-vite', ['split-typescript', 'alternate-jsx']],
  ['next', ['app-router', 'pages-router']],
  ['angular', ['standalone', 'ngmodule']],
  ['vue', ['auto-import', 'sfc-typescript']],
]);
const statuses = [
  'used',
  'missing',
  'unused',
  'excluded',
  'externally-used',
  'needs-review',
  'declared',
  'absent',
];
const evidenceKinds = ['source', 'script', 'config', 'framework'];
export const projectId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
export const commitSha = /^[a-f0-9]{40}$/u;
export const archiveDigest = /^[a-f0-9]{64}$/u;
export const repositoryName = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/u;
const packageName = /^(?:@[A-Za-z0-9][A-Za-z0-9_.-]*\/)?[A-Za-z0-9_-][A-Za-z0-9_.-]*$/u;

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const stringMatches = (value, pattern) => typeof value === 'string' && pattern.test(value);

export function relativePath(value) {
  return (
    typeof value === 'string' &&
    value.length <= 1024 &&
    value
      .split('/')
      .every(
        (part) => /^[A-Za-z0-9_.@+()[\] -]{1,255}$/u.test(part) && part !== '.' && part !== '..',
      )
  );
}

function witnessValid(witness) {
  return (
    record(witness) &&
    relativePath(witness.file) &&
    typeof witness.contains === 'string' &&
    witness.contains.length > 0 &&
    witness.contains.length <= 4096
  );
}

function evidenceValid(evidence, forbidden = false) {
  if (!record(evidence) || !evidenceKinds.includes(evidence.kind)) return false;
  if (evidence.kind === 'framework') {
    const origin = record(evidence.origin) && relativePath(evidence.origin.file);
    return (
      typeof evidence.rule === 'string' &&
      (typeof evidence.selector === 'string' ||
        (forbidden && evidence.selector === undefined && origin)) &&
      (origin || (forbidden && evidence.origin === undefined)) &&
      ((forbidden && evidence.provider === undefined) ||
        (record(evidence.provider) && relativePath(evidence.provider.file)))
    );
  }
  return (
    relativePath(evidence.file) &&
    ['specifier', 'pointer', 'command', 'value'].some((key) => typeof evidence[key] === 'string')
  );
}

function diagnosticsValid(diagnostics) {
  return (
    record(diagnostics) &&
    Object.keys(diagnostics).length === 3 &&
    Number.isSafeInteger(diagnostics.sourceFilesScanned) &&
    diagnostics.sourceFilesScanned > 0 &&
    Number.isSafeInteger(diagnostics.nestedPackageSourceFiles) &&
    diagnostics.nestedPackageSourceFiles >= 0 &&
    diagnostics.nestedPackageSourceFiles <= diagnostics.sourceFilesScanned &&
    Array.isArray(diagnostics.notices)
  );
}

function checksValid(checks) {
  return (
    Array.isArray(checks) &&
    checks.length <= 50 &&
    checks.every(
      (check) =>
        record(check) &&
        stringMatches(check.id, projectId) &&
        check.id.length <= 60 &&
        stringMatches(check.package, packageName) &&
        check.package.length <= 214 &&
        statuses.includes(check.status) &&
        witnessValid(check.witness) &&
        (check.witnesses === undefined ||
          (Array.isArray(check.witnesses) &&
            check.witnesses.length <= 8 &&
            check.witnesses.every(witnessValid))) &&
        (check.evidence === undefined || evidenceValid(check.evidence)) &&
        (check.forbidEvidence === undefined || evidenceValid(check.forbidEvidence, true)),
    ) &&
    new Set(checks.map((check) => check.id)).size === checks.length &&
    checks.some((check) => check.status === 'used' && check.evidence !== undefined) &&
    checks.some(
      (check) =>
        ['unused', 'absent', 'missing', 'declared', 'excluded'].includes(check.status) ||
        check.forbidEvidence !== undefined,
    )
  );
}

export function validateCatalog(catalog) {
  const pairs = [...coverage].flatMap(([framework, variants]) =>
    variants.map((variant) => framework + '/' + variant),
  );

  if (
    !record(catalog) ||
    !Array.isArray(catalog.projects) ||
    catalog.projects.length !== pairs.length
  ) {
    throw new Error('Expected exactly eight reviewed projects.');
  }

  const projects = catalog.projects;
  for (const project of projects) {
    if (
      !record(project) ||
      !stringMatches(project.id, projectId) ||
      project.id.length > 60 ||
      !stringMatches(project.repository, repositoryName) ||
      !stringMatches(project.commit, commitSha) ||
      !stringMatches(project.archiveSha256, archiveDigest) ||
      !stringMatches(project.reportSha256, archiveDigest) ||
      !(project.root === '.' || relativePath(project.root)) ||
      !coverage.get(project.framework)?.includes(project.coverage) ||
      !Array.isArray(project.modes) ||
      project.modes.length !== 1 ||
      project.modes[0] !== 'off' ||
      !diagnosticsValid(project.diagnostics) ||
      !checksValid(project.checks) ||
      !Array.isArray(project.lockfiles) ||
      project.lockfiles.length === 0 ||
      !project.lockfiles.every(
        (lockfile) =>
          record(lockfile) &&
          relativePath(lockfile.path) &&
          stringMatches(lockfile.sha256, archiveDigest),
      )
    ) {
      throw new Error('Invalid reviewed project catalog entry.');
    }
  }

  for (const key of ['id', 'repository', 'commit', 'archiveSha256']) {
    if (new Set(projects.map((project) => project[key].toLowerCase())).size !== pairs.length) {
      throw new Error('Reviewed project identities must be unique.');
    }
  }
  if (
    !pairs.every((pair) =>
      projects.some(({ framework, coverage }) => framework + '/' + coverage === pair),
    )
  ) {
    throw new Error('Every framework pair must be covered by the reviewed projects.');
  }
  return projects;
}

export function readCatalog(file = new URL('./projects.json', import.meta.url)) {
  return validateCatalog(JSON.parse(readFileSync(file, 'utf8')));
}
