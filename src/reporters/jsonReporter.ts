/** Pure versioned JSON projection; internal scan objects never cross the document boundary. */
import type { InputError } from '../config/inputError.js';
import type {
  AnalysisFindings,
  DetailedAnalysisResult,
  PackageExplanation,
  ScanDiagnostics,
} from '../core/analyzeProject.js';
import {
  compareStrings,
  DECLARATION_GROUPS,
  FINDING_CATEGORIES,
  sortedUniqueEvidence,
  type Evidence,
  type FrameworkProof,
  type FindingCategory,
  type PackageFact,
} from '../core/evidence.js';
import { sourceDiscoveryDefaults } from '../scanner/sourceFiles.js';

export type JsonReportInput =
  | {
      readonly mode: 'scan';
      readonly result: DetailedAnalysisResult;
      readonly diagnostics?: ScanDiagnostics;
    }
  | { readonly mode: 'explain'; readonly result: PackageExplanation; readonly diagnostics?: never };

type PublishedEvidence = Exclude<Evidence, { kind: 'framework' }>;
type ReportEvidence = Exclude<PublishedEvidence, { kind: 'typescript-resolution' }>;
type ReportPackage<Fact extends Evidence> = Omit<PackageFact, 'evidence'> & {
  readonly evidence: readonly Fact[];
};

type ReportBody<Fact extends Evidence> = {
  readonly tool: { readonly name: 'depvitals'; readonly version: string };
  readonly mode: 'scan' | 'explain';
  readonly project: { readonly root: string };
  readonly scope: {
    readonly sourceExtensions: readonly string[];
    readonly excludedDirectories: readonly string[];
    readonly ignorePaths: readonly string[];
    readonly ignoreDependencies: readonly string[];
  };
  readonly findings: AnalysisFindings;
  readonly counts: Readonly<Record<FindingCategory, number>>;
  readonly packages: readonly ReportPackage<Fact>[];
  readonly query: { readonly packageName: string; readonly known: boolean } | null;
  readonly legacyHints?: NonNullable<DetailedAnalysisResult['legacyHints']>;
  readonly diagnostics?: ScanDiagnostics;
};

export type JsonReport = { readonly schemaVersion: 3 } & ReportBody<ReportEvidence>;

export type JsonReportV4 = { readonly schemaVersion: 4 } & ReportBody<PublishedEvidence> & {
    readonly typescriptResolution: NonNullable<DetailedAnalysisResult['typescriptResolution']>;
  };

/** Retain the v3 projection for historical contract tests. */
export function createJsonReport(input: JsonReportInput, version: string): JsonReport {
  if (input.result.typescriptResolution !== undefined) {
    throw new Error('Selected TypeScript evidence requires JSON report v4');
  }
  return { schemaVersion: 3, ...projectReport(input, version, legacyEvidenceRecord) };
}

export function createJsonReportV4(input: JsonReportInput, version: string): JsonReportV4 {
  const provenance = input.result.typescriptResolution;
  if (provenance === undefined) throw new Error('Report v4 requires selected TypeScript evidence');
  const { artifactVersion, compiler, config, inputSha256 } = provenance;
  return {
    schemaVersion: 4,
    ...projectReport(input, version, publishedEvidence),
    typescriptResolution: {
      artifactVersion,
      compiler: {
        name: compiler.name,
        version: compiler.version,
        entrySha256: compiler.entrySha256,
      },
      config,
      inputSha256,
    },
  };
}

function projectReport<Fact extends Evidence>(
  input: JsonReportInput,
  version: string,
  projectEvidence: (evidence: Evidence) => Fact,
): ReportBody<Fact> {
  const { result } = input;
  const defaults = sourceDiscoveryDefaults();
  const findings = {
    unusedDependencies: names(result.findings.unusedDependencies),
    unusedDevDependencies: names(result.findings.unusedDevDependencies),
    missingDependencies: names(result.findings.missingDependencies),
  };
  return {
    tool: { name: 'depvitals', version },
    mode: input.mode,
    project: { root: result.projectRoot },
    scope: {
      sourceExtensions: defaults.sourceExtensions,
      excludedDirectories: defaults.excludedDirectories,
      ignorePaths: names(result.config.ignorePaths),
      ignoreDependencies: names(result.config.ignoreDependencies),
    },
    findings,
    counts: {
      unusedDependencies: findings.unusedDependencies.length,
      unusedDevDependencies: findings.unusedDevDependencies.length,
      missingDependencies: findings.missingDependencies.length,
    },
    ...(result.legacyHints?.length
      ? { legacyHints: result.legacyHints.map((hint) => ({ ...hint })) }
      : {}),
    packages: [...result.packages]
      .sort((a, b) => compareStrings(a.name, b.name))
      .map((pkg) => packageRecord(pkg, projectEvidence)),
    query:
      input.mode === 'explain'
        ? { packageName: input.result.query.packageName, known: input.result.query.known }
        : null,
    ...(input.mode === 'scan' && input.diagnostics !== undefined
      ? {
          diagnostics: {
            sourceFilesScanned: input.diagnostics.sourceFilesScanned,
            nestedPackageSourceFiles: input.diagnostics.nestedPackageSourceFiles,
            notices: [...input.diagnostics.notices],
          },
        }
      : {}),
  };
}

/** Historical v3/v4 formatter used by compatibility tests. */
export function formatJsonReport(input: JsonReportInput, version: string): string {
  const report =
    input.result.typescriptResolution === undefined
      ? createJsonReport(input, version)
      : createJsonReportV4(input, version);
  return JSON.stringify(report, null, 2) + '\n';
}

function names(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareStrings);
}
function ordered<T extends string>(values: readonly T[], order: readonly T[]): T[] {
  return [...values].sort((a, b) => order.indexOf(a) - order.indexOf(b));
}
function packageRecord<Fact extends Evidence>(
  pkg: PackageFact,
  projectEvidence: (evidence: Evidence) => Fact,
): ReportPackage<Fact> {
  return {
    name: pkg.name,
    status: pkg.status,
    declaredIn: ordered(pkg.declaredIn, DECLARATION_GROUPS),
    excluded: pkg.excluded,
    underlyingFindings: ordered(pkg.underlyingFindings, FINDING_CATEGORIES),
    findings: ordered(pkg.findings, FINDING_CATEGORIES),
    evidence: sortedUniqueEvidence(pkg.evidence).map(projectEvidence),
  };
}
function legacyEvidenceRecord(fact: Evidence): ReportEvidence {
  if (fact.kind === 'typescript-resolution') {
    throw new Error('TypeScript resolution facts require JSON report v4');
  }
  if (fact.kind === 'framework' || (fact.kind === 'source' && fact.reference === 'vue-script-src'))
    throw new Error('Framework facts require report v5');
  return evidenceRecord(fact);
}

function publishedEvidence(fact: Evidence): PublishedEvidence {
  if (fact.kind === 'framework' || (fact.kind === 'source' && fact.reference === 'vue-script-src'))
    throw new Error('Framework facts require report v5');
  return evidenceRecord(fact);
}
function proofRecord(proof: FrameworkProof): FrameworkProof {
  if ('pointer' in proof) return { file: proof.file, pointer: proof.pointer, value: proof.value };
  const { offset, line, column } = proof.position;
  return { file: proof.file, position: { offset, line, column }, selector: proof.selector };
}
function evidenceRecord(fact: ReportEvidence): ReportEvidence;
function evidenceRecord(fact: PublishedEvidence): PublishedEvidence;
function evidenceRecord(fact: Evidence): Evidence;
function evidenceRecord(fact: Evidence): Evidence {
  switch (fact.kind) {
    case 'framework':
      return {
        kind: fact.kind,
        rule: fact.rule,
        owner: fact.owner,
        origin: proofRecord(fact.origin),
        provider: proofRecord(fact.provider),
        selector: fact.selector,
      };
    case 'typescript-resolution':
      return {
        kind: 'typescript-resolution',
        file: fact.file,
        reference: fact.reference,
        specifier: fact.specifier,
        position: {
          offset: fact.position.offset,
          line: fact.position.line,
          column: fact.position.column,
        },
        owner: fact.owner,
        declaration: fact.declaration,
      };
    case 'source':
      return {
        kind: 'source',
        file: fact.file,
        reference: fact.reference,
        specifier: fact.specifier,
        position: {
          offset: fact.position.offset,
          line: fact.position.line,
          column: fact.position.column,
        },
      };
    case 'script':
      return {
        kind: 'script',
        file: fact.file,
        pointer: fact.pointer,
        command: fact.command,
        via: fact.via,
        occurrence: fact.occurrence,
      };
    case 'config':
      return {
        kind: 'config',
        file: fact.file,
        pointer: fact.pointer,
        value: fact.value,
        detector: fact.detector,
      };
  }
}

type SkippedInput = {
  file: string;
  reason: InputError['reason'];
};
type V5Diagnostics = Omit<ScanDiagnostics, 'notices'> & {
  readonly notices: readonly (
    ScanDiagnostics['notices'][number] | (SkippedInput & { kind: 'framework-input-skipped' })
  )[];
};
type V5Body = Omit<ReportBody<Evidence>, 'diagnostics'> & {
  schemaVersion: 5;
  diagnostics?: V5Diagnostics;
};
export type JsonReportV5 = V5Body &
  (
    | { analysis: { mode: 'static' }; typescriptResolution?: never }
    | {
        analysis: { mode: 'typescript' };
        typescriptResolution: NonNullable<DetailedAnalysisResult['typescriptResolution']>;
      }
  );

export function orderedSkippedInputs(skipped: readonly SkippedInput[]): SkippedInput[] {
  return [...skipped]
    .sort((a, b) => compareStrings(a.file, b.file) || compareStrings(a.reason, b.reason))
    .filter((item, index, all) => all[index - 1]?.file !== item.file);
}

/** The CLI uses one wire version for static and compiler-backed results. */
export function createJsonReportV5(
  input: JsonReportInput,
  version: string,
  skipped: readonly SkippedInput[] = [],
): JsonReportV5 {
  const provenance = input.result.typescriptResolution;
  const { diagnostics, ...body } = projectReport(input, version, evidenceRecord);
  const report: V5Body = { schemaVersion: 5, ...body };
  if (diagnostics) {
    const notices: V5Diagnostics['notices'][number][] = [...diagnostics.notices];
    for (const { file, reason } of orderedSkippedInputs(skipped)) {
      notices.push({ kind: 'framework-input-skipped', file, reason });
    }
    report.diagnostics = { ...diagnostics, notices };
  }
  for (const pkg of body.packages) {
    for (const fact of pkg.evidence) {
      if (fact.kind === 'typescript-resolution' && !provenance)
        throw new Error('Static report cannot contain compiler claims');
      if (
        (fact.kind === 'framework' || fact.kind === 'typescript-resolution') &&
        (!pkg.declaredIn.length || pkg.name !== fact.owner)
      )
        throw new Error('Evidence requires its declared owner');
    }
  }
  if (!provenance) return { ...report, analysis: { mode: 'static' } };
  const { artifactVersion, compiler, config, inputSha256 } = provenance;
  if (artifactVersion !== 2)
    throw new Error('Regenerate TypeScript evidence with the v2 collector');
  return {
    ...report,
    analysis: { mode: 'typescript' },
    typescriptResolution: {
      artifactVersion,
      compiler: {
        name: compiler.name,
        version: compiler.version,
        entrySha256: compiler.entrySha256,
      },
      config,
      inputSha256,
    },
  };
}

export function formatJsonReportV5(
  input: JsonReportInput,
  version: string,
  skipped: readonly SkippedInput[] = [],
): string {
  return JSON.stringify(createJsonReportV5(input, version, skipped), null, 2) + '\n';
}
