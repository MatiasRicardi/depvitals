// Standalone v4 consumer. The archived v3 verifier keeps its own contract.
import { readFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { posix } from 'node:path';

const require = createRequire(import.meta.url);
const artifactDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const invalidReport = 'Expected one complete UTF-8 JSON report.';
const categories = ['unusedDependencies', 'unusedDevDependencies', 'missingDependencies'];
const declarationOrder = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
];
// Fixed scanner scope for the v4 producer. The verifier is copied independently of its internals.
const previousExclusions = [
  '.cache',
  '.git',
  '.next',
  '.nuxt',
  '.turbo',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'out',
];
const evidenceKindOrder = ['source', 'script', 'config', 'typescript-resolution'];
const referenceOrder = ['import', 'export-from', 'dynamic-import', 'require', 'jsdoc-import'];
const scriptViaOrder = ['direct', 'mapping', 'runner', 'node-preload'];
const detectorOrder = [
  'eslint',
  'jest',
  'typescript',
  'nodemon',
  'style',
  'primevue',
  'html',
  'grunt',
];
const noticeOrder = [
  'no-supported-sources',
  'nested-package-inputs',
  'workspace-declared',
  'tsconfig-skipped',
  'bower-project',
  'grunt-project',
  'grunt-ambiguous',
  'grunt-jit',
];

function readArtifacts(paths) {
  if (paths.length !== 3) throw new Error('Expected report, diagnostics and status paths.');
  try {
    return paths.map((path) => readFileSync(path));
  } catch {
    throw new Error('Required analysis artifact is missing or unreadable.');
  }
}

function decodeArtifact(bytes, message) {
  try {
    return artifactDecoder.decode(bytes);
  } catch {
    throw new Error(message);
  }
}

function verifySchema(report) {
  let validate;
  try {
    const Ajv = require('ajv');
    if (require('ajv/package.json').version !== '6.15.0')
      throw new Error('Unexpected Ajv version.');
    const schema = JSON.parse(
      readFileSync(require.resolve('depvitals/schemas/report-v4.schema.json'), 'utf8'),
    );
    if (
      schema.$schema !== 'http://json-schema.org/draft-07/schema#' ||
      schema.properties?.schemaVersion?.const !== 4
    ) {
      throw new Error('Unexpected installed report schema.');
    }
    validate = new Ajv().compile(schema);
  } catch {
    throw new Error('Installed Ajv 6.15.0 or DepVitals report v4 schema is missing or invalid.');
  }
  if (!validate(report)) throw new Error('Expected a valid DepVitals v4 report.');
}

function taskOwners(task) {
  return ['copy', 'less', 'watch', 'connect', 'uglify'].includes(task)
    ? ['grunt-contrib-' + task, ...(task === 'uglify' ? ['grunt-contrib-uglify-es'] : [])]
    : [
          'filerev',
          'filerev_replace',
          'jslint',
          'jsonlint',
          'processhtml',
          'svg_sprite',
          'webfont',
        ].includes(task)
      ? ['grunt-' + task.replaceAll('_', '-')]
      : [];
}

function verifyEvidenceOwnership(pkg, verifyTypeScriptEvidence) {
  const declared = pkg.declaredIn.length > 0;
  const acceptsScriptEvidence =
    pkg.declaredIn.includes('dependencies') || pkg.declaredIn.includes('devDependencies');
  let hasSourceEvidence = false;
  for (const evidence of pkg.evidence) {
    if (evidence.kind === 'source') hasSourceEvidence = true;
    if (evidence.kind === 'typescript-resolution') {
      verifyTypeScriptEvidence(evidence, pkg);
      continue;
    }
    if (evidence.kind === 'script' && !acceptsScriptEvidence) {
      throw new Error('Script evidence requires a dependency or devDependency declaration.');
    }
    if (evidence.kind !== 'config') continue;
    if (!declared) throw new Error('Config evidence requires a package declaration.');
    if (evidence.detector === 'html' || evidence.detector === 'grunt') {
      const { file, pointer, value, detector } = evidence;
      const buildFile = /^gruntfile\.[cm]?js$/iu.test(file) || /^grunt\/.*\.[cm]?js$/u.test(file);
      const asset = /^\/asset\/(?:0|[1-9]\d*)$/u.test(pointer);
      const assetPath = value.split(/[?#]/u, 1)[0];
      const prefix = /^(?:\/|(?:\.\.?\/)*)node_modules\//u.exec(assetPath);
      if (
        asset &&
        prefix &&
        assetPath.slice(prefix[0].length).startsWith(pkg.name + '/') &&
        (detector === 'html' ? /\.html?$/iu.test(file) : buildFile)
      )
        continue;
      if (detector === 'grunt') {
        if (buildFile && /^\/loadNpmTasks\/(?:0|[1-9]\d*)$/u.test(pointer) && value === pkg.name)
          continue;
        const task = value.split(':', 1)[0];
        const owners = taskOwners(task);
        if (
          /^grunt\/aliases\.ya?ml$/u.test(file) &&
          /^\/task\/(?:0|[1-9]\d*)\/(?:0|[1-9]\d*)$/u.test(pointer) &&
          owners.includes(pkg.name)
        )
          continue;
      }
      throw new Error('Legacy tooling evidence disagrees with its package or location.');
    }
    if (evidence.detector === 'style') {
      const owners = {
        scss: ['sass', 'sass-embedded'],
        sass: ['sass', 'sass-embedded'],
        less: ['less'],
        styl: ['stylus'],
        stylus: ['stylus'],
      };
      if (
        !Object.hasOwn(owners, evidence.value) ||
        !owners[evidence.value].includes(pkg.name) ||
        !/^\/(?:style\/(?:0|[1-9][0-9]*)\/lang|import\/(?:0|[1-9][0-9]*))$/u.test(evidence.pointer)
      ) {
        throw new Error('Style evidence disagrees with its preprocessor or location.');
      }
    }
    if (
      evidence.detector === 'primevue' &&
      (pkg.name !== 'chart.js' ||
        evidence.value !== 'primevue/chart' ||
        !/^\/import\/(?:0|[1-9][0-9]*)$/u.test(evidence.pointer))
    ) {
      throw new Error('PrimeVue Chart evidence disagrees with its package or location.');
    }
    if (evidence.detector === 'nodemon' && evidence.value !== pkg.name) {
      throw new Error('Nodemon executable disagrees with its owning package.');
    }
    if (evidence.detector === 'typescript') {
      // Draft 7 has already checked the pointer and its corresponding selector grammar.
      const owner = evidence.pointer.startsWith('/compilerOptions/types/')
        ? `@types/${evidence.value}`
        : evidence.value.split('/', evidence.value.startsWith('@') ? 2 : 1).join('/');
      if (owner !== pkg.name) {
        throw new Error('TypeScript config selector disagrees with its owning package.');
      }
    }
  }
  if (!declared && !hasSourceEvidence && !pkg.excluded) {
    throw new Error('Package record requires a declaration, source evidence or exclusion.');
  }
}

function createTypeScriptEvidenceVerifier(scope, version) {
  const fixedExcludedDirectories = /^0\.8\.[0-5]$/u.test(version)
    ? previousExclusions
    : [...previousExclusions, 'bower_components'].sort();
  const byOccurrence = new Map();
  if (
    scope.excludedDirectories.length !== fixedExcludedDirectories.length ||
    !fixedExcludedDirectories.every((name, index) => name === scope.excludedDirectories[index])
  ) {
    throw new Error('Excluded directories disagree with the fixed v4 scan scope.');
  }
  const excludedDirectories = new Set(fixedExcludedDirectories);
  const extensions = new Set(scope.sourceExtensions);
  let claims = 0;
  return (evidence, pkg) => {
    const { file, reference, specifier, position, owner, declaration } = evidence;
    if (
      ++claims > 50_000 ||
      [file, specifier, declaration].some((value) => Buffer.byteLength(value) > 1024)
    ) {
      throw new Error('TypeScript evidence exceeds its record or field limit.');
    }
    if (owner !== pkg.name || pkg.declaredIn.length === 0) {
      throw new Error('TypeScript evidence disagrees with its declared owning package.');
    }
    if (
      (specifier.startsWith('node:') || (reference !== 'symbol' && isBuiltin(specifier))) &&
      owner !== '@types/node'
    ) {
      throw new Error('Node builtin evidence requires the @types/node owner.');
    }
    if (
      !extensions.has(posix.extname(file)) ||
      file
        .split('/')
        .slice(0, -1)
        .some((part) => excludedDirectories.has(part)) ||
      scope.ignorePaths.some((rule) => file === rule || file.startsWith(rule + '/'))
    ) {
      throw new Error('TypeScript evidence file is outside the effective scan scope.');
    }
    const occurrence = JSON.stringify([file, position.offset]);
    const attribution = JSON.stringify([
      owner,
      reference,
      specifier,
      position.line,
      position.column,
    ]);
    const previous = byOccurrence.get(occurrence);
    if (previous !== undefined && previous !== attribution) {
      throw new Error('Conflicting TypeScript attribution for one source occurrence.');
    }
    byOccurrence.set(occurrence, attribution);
  };
}

// Older scans can carry the same hints while still reporting unused findings.
function informationalStatuses(report) {
  const statuses = new Map();
  const command = report.packages.some(
    (pkg) =>
      ['grunt', 'grunt-cli'].includes(pkg.name) &&
      pkg.evidence.some((e) => e.kind === 'script' && e.command === 'grunt'),
  );
  const declared = new Set(report.packages.filter((p) => p.declaredIn.length).map((p) => p.name));
  for (const { packageName: name, reason, file, value } of report.legacyHints ?? []) {
    const build = /^(?:gruntfile|grunt\/.+)\.[cm]?js$/iu.test(file);
    if (reason === 'bower-duplicate' && (build || /\.html?$/iu.test(file))) {
      const path = value
        .split(/[?#]/u, 1)[0]
        .replace(/^(?:\/|(?:\.\.?\/)*)bower_components\//u, '');
      if (
        path !== value.split(/[?#]/u, 1)[0] &&
        path.toLowerCase().startsWith(name + '/') &&
        path.split('/').every((part) => part && part !== '.' && part !== '..')
      )
        statuses.set(name, 'externally-used');
    } else if (
      !statuses.has(name) &&
      ((reason === 'grunt-command' &&
        command &&
        file === 'package.json' &&
        value === 'grunt' &&
        name === 'grunt-cli' &&
        declared.has('grunt')) ||
        (reason === 'grunt-jit' && build && value === 'jitGrunt' && name === 'jit-grunt') ||
        (reason === 'grunt-alias' &&
          command &&
          /^grunt\/aliases\.ya?ml$/u.test(file) &&
          /^[\w-]+(?::[\w.-]+)*$/u.test(value) &&
          taskOwners(value.split(':')[0]).includes(name)) ||
        (reason === 'grunt-task' &&
          /^grunt\/aliases\.ya?ml$/u.test(file) &&
          /^uglify(?::[\w.-]+)*$/u.test(value) &&
          ['grunt-contrib-uglify', 'grunt-contrib-uglify-es'].includes(name) &&
          declared.has('grunt-contrib-uglify') &&
          declared.has('grunt-contrib-uglify-es')))
    )
      statuses.set(name, 'needs-review');
  }
  return statuses;
}

function verifyPackageFindings(report) {
  const informational = informationalStatuses(report);
  const remaining = new Map(categories.map((key) => [key, new Set(report.findings[key])]));
  for (const [key, names] of remaining) {
    if (names.size !== report.counts[key]) throw new Error('Invalid findings or counts.');
  }

  const excludedNames = new Set(report.scope.ignoreDependencies);
  const verifyTypeScriptEvidence = createTypeScriptEvidenceVerifier(
    report.scope,
    report.tool.version,
  );
  const seen = new Set();
  for (const pkg of report.packages) {
    if (seen.has(pkg.name)) throw new Error('Duplicate package name.');
    seen.add(pkg.name);
    for (const category of pkg.findings) {
      if (!remaining.get(category).delete(pkg.name)) {
        throw new Error('Package findings disagree with report findings.');
      }
    }

    if (pkg.excluded !== excludedNames.has(pkg.name)) {
      throw new Error('Package exclusion disagrees with report scope.');
    }
    const expectedVisible = pkg.excluded ? [] : pkg.underlyingFindings;
    if (
      pkg.findings.length !== expectedVisible.length ||
      !pkg.findings.every((category) => expectedVisible.includes(category))
    ) {
      throw new Error('Package findings disagree with underlying findings.');
    }
    const expectedUnderlying = [];
    if (pkg.declaredIn.length === 0 && pkg.evidence.some(({ kind }) => kind === 'source')) {
      expectedUnderlying.push('missingDependencies');
    }
    const info =
      pkg.evidence.length === 0 &&
      pkg.underlyingFindings.length === 0 &&
      pkg.declaredIn.some((group) => group === 'dependencies' || group === 'devDependencies')
        ? informational.get(pkg.name)
        : undefined;
    if (pkg.evidence.length === 0 && !info) {
      if (pkg.declaredIn.includes('dependencies')) expectedUnderlying.push('unusedDependencies');
      if (pkg.declaredIn.includes('devDependencies'))
        expectedUnderlying.push('unusedDevDependencies');
    }
    if (
      pkg.underlyingFindings.length !== expectedUnderlying.length ||
      !pkg.underlyingFindings.every((category) => expectedUnderlying.includes(category))
    ) {
      throw new Error('Package underlying findings disagree with declarations or evidence.');
    }
    const expectedStatus = pkg.excluded
      ? 'excluded'
      : expectedUnderlying.includes('missingDependencies')
        ? 'missing'
        : expectedUnderlying.length > 0
          ? 'unused'
          : pkg.evidence.length > 0
            ? 'used'
            : (info ?? 'declared');
    if (pkg.status !== expectedStatus) throw new Error('Package status disagrees with findings.');
    verifyEvidenceOwnership(pkg, verifyTypeScriptEvidence);
  }

  if ([...excludedNames].some((name) => !seen.has(name))) {
    throw new Error('Report scope excludes an unlisted package.');
  }
  if ([...remaining.values()].some((names) => names.size > 0)) {
    throw new Error('Report findings disagree with package findings.');
  }
}

function requireIncreasing(values, label) {
  for (let index = 1; index < values.length; index++) {
    if (values[index - 1] >= values[index]) {
      throw new Error(`${label} are out of order or contain duplicates.`);
    }
  }
}

// Equal sort keys also identify the same semantic record. Additive properties are ignored.
function evidenceKey(evidence) {
  const common = [evidenceKindOrder.indexOf(evidence.kind), evidence.file];
  switch (evidence.kind) {
    case 'source': {
      const { offset, line, column } = evidence.position;
      return [
        ...common,
        offset,
        referenceOrder.indexOf(evidence.reference),
        evidence.specifier,
        line,
        column,
      ];
    }
    case 'typescript-resolution':
      return [
        ...common,
        evidence.position.offset,
        evidence.reference,
        evidence.specifier,
        evidence.owner,
        evidence.declaration,
        evidence.position.line,
        evidence.position.column,
      ];
    case 'script':
      return [
        ...common,
        evidence.pointer,
        evidence.occurrence,
        scriptViaOrder.indexOf(evidence.via),
        evidence.command,
      ];
    case 'config':
      return [
        ...common,
        evidence.pointer,
        detectorOrder.indexOf(evidence.detector),
        evidence.value,
      ];
  }
}

function compareEvidenceKeys(left, right) {
  for (const [index, value] of left.entries()) {
    const other = right[index];
    if (value !== other) return value < other ? -1 : 1;
  }
  return 0;
}

function verifyEvidenceSequence(records) {
  let previous;
  for (const evidence of records) {
    if (evidence.file.split('/').some((part) => part === '' || part === '.' || part === '..')) {
      throw new Error('Evidence file must use a project-relative path.');
    }
    const key = evidenceKey(evidence);
    if (previous !== undefined) {
      const order = compareEvidenceKeys(previous, key);
      if (order === 0) throw new Error('Duplicate semantic evidence.');
      if (order > 0) throw new Error('Package evidence is out of order.');
    }
    previous = key;
  }
}

function verifyCanonicalSequences(report) {
  for (const field of [
    'sourceExtensions',
    'excludedDirectories',
    'ignorePaths',
    'ignoreDependencies',
  ]) {
    requireIncreasing(report.scope[field], `Scope ${field} entries`);
  }
  for (const category of categories) {
    requireIncreasing(report.findings[category], `Finding names in ${category}`);
  }
  requireIncreasing(
    report.packages.map(({ name }) => name),
    'Package names',
  );
  for (const pkg of report.packages) {
    requireIncreasing(
      pkg.declaredIn.map((group) => declarationOrder.indexOf(group)),
      'Declaration groups',
    );
    requireIncreasing(
      pkg.underlyingFindings.map((category) => categories.indexOf(category)),
      'Underlying finding categories',
    );
    requireIncreasing(
      pkg.findings.map((category) => categories.indexOf(category)),
      'Visible finding categories',
    );
    verifyEvidenceSequence(pkg.evidence);
  }
}

function verifyDiagnostics(diagnostics) {
  if (diagnostics === undefined) return;
  const { sourceFilesScanned: total, nestedPackageSourceFiles: nested, notices } = diagnostics;
  if (
    nested > total ||
    notices.includes('no-supported-sources') !== (total === 0) ||
    notices.includes('nested-package-inputs') !== nested > 0
  ) {
    throw new Error('Diagnostic notices disagree with source counts.');
  }
  if (
    notices.some(
      (notice, index) =>
        index > 0 && noticeOrder.indexOf(notices[index - 1]) >= noticeOrder.indexOf(notice),
    )
  ) {
    throw new Error('Diagnostic notices are out of order.');
  }
}

function verify(paths) {
  const [reportBytes, diagnosticsBytes, statusBytes] = readArtifacts(paths);
  const status = decodeArtifact(statusBytes, 'Invalid scan status.');
  const diagnostics = decodeArtifact(diagnosticsBytes, 'Expected UTF-8 diagnostics.');
  const stdout = decodeArtifact(reportBytes, invalidReport);
  if (status !== '0\n' && status !== '1\n') throw new Error('Invalid scan status.');
  if (status === '1\n' && stdout.length === 0 && diagnostics.trim() !== '') {
    console.error('DepVitals analysis failed. See the diagnostics artifact.');
    return 1;
  }
  if (diagnostics !== '') throw new Error('Unexpected diagnostics for a completed scan.');

  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    throw new Error(invalidReport);
  }

  verifySchema(report);
  if (report.mode !== 'scan' || report.tool.version.trim() === '') {
    throw new Error('Expected a DepVitals v4 scan report.');
  }
  verifyPackageFindings(report);
  verifyDiagnostics(report.diagnostics);
  verifyCanonicalSequences(report);
  const [unused, unusedDev, missing] = categories.map((key) => report.counts[key]);
  const hasFindings = unused > 0 || unusedDev > 0 || missing > 0;
  if (status !== (hasFindings ? '1\n' : '0\n')) {
    throw new Error('Scan status disagrees with report findings.');
  }
  if (hasFindings) {
    console.error(
      `DepVitals findings: ${unused} unused, ${unusedDev} unused dev, ${missing} missing.`,
    );
    return 1;
  }
  console.log('DepVitals scan passed.');
  return 0;
}

try {
  process.exitCode = verify(process.argv.slice(2));
} catch (error) {
  console.error(`Invalid DepVitals analysis artifacts. ${error.message}`);
  process.exitCode = 2;
}
