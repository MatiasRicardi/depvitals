/** Internal fact model. Collection and classification belong to their owning pipeline stages. */
import * as path from 'node:path';

import type { ModuleSpecifierKind } from '../scanner/moduleSpecifiers.js';
import type { DependencyMap } from '../scanner/projectManifest.js';

export const DECLARATION_GROUPS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const;
export type DeclarationGroup = (typeof DECLARATION_GROUPS)[number];
export type DeclarationInventory = Readonly<Record<DeclarationGroup, DependencyMap>>;
export const FINDING_CATEGORIES = [
  'unusedDependencies',
  'unusedDevDependencies',
  'missingDependencies',
] as const;
export type FindingCategory = (typeof FINDING_CATEGORIES)[number];
/** Precedence only; this module does not classify packages or infer usage. */
export const PACKAGE_STATUSES = [
  'excluded',
  'missing',
  'unused',
  'used',
  'externally-used',
  'needs-review',
  'declared',
  'unknown',
] as const;
export type PackageStatus = (typeof PACKAGE_STATUSES)[number];

export const SOURCE_REFERENCES = [
  'import',
  'export-from',
  'dynamic-import',
  'require',
  'jsdoc-import',
  'vue-script-src',
] as const;
export type SourceReference = ModuleSpecifierKind | 'vue-script-src';
export type SourceEvidence = {
  kind: 'source';
  file: string;
  reference: SourceReference;
  specifier: string;
  /** Original UTF-16 opening-quote offset (zero-based), line and column (one-based). */
  position: { offset: number; line: number; column: number };
};
export const SCRIPT_VIAS = ['direct', 'mapping', 'runner', 'node-preload'] as const;
export type ScriptEvidence = {
  kind: 'script';
  file: 'package.json';
  pointer: string;
  command: string;
  via: (typeof SCRIPT_VIAS)[number];
  /** Script-wide accepted external candidate ordinal, before declaration filtering. */
  occurrence: number;
};
export const CONFIG_DETECTORS = [
  'eslint',
  'jest',
  'typescript',
  'nodemon',
  'style',
  'primevue',
  'html',
  'grunt',
] as const;
export type ConfigEvidence = {
  kind: 'config';
  file: string;
  pointer: string;
  value: string;
  detector: (typeof CONFIG_DETECTORS)[number];
};
export type ConfigOccurrence = {
  readonly packageName: string;
  readonly evidence: ConfigEvidence;
};
export type TypeScriptResolutionEvidence = {
  readonly kind: 'typescript-resolution';
  readonly file: string;
  readonly reference: 'import' | 'export-from' | 'import-equals' | 'process' | 'symbol';
  readonly specifier: string;
  readonly position: SourceEvidence['position'];
  readonly owner: string;
  readonly declaration: string;
};
export type TypeScriptClaim = Omit<TypeScriptResolutionEvidence, 'kind'>;
export type FrameworkProof =
  | { file: string; position: SourceEvidence['position']; selector: string }
  | { file: string; pointer: string; value: string };
export type FrameworkEvidence = {
  kind: 'framework';
  rule:
    | 'react.jsx'
    | 'next.runtime'
    | 'angular.builder'
    | 'angular.aot'
    | 'angular.polyfill'
    | 'angular.asset'
    | 'vue.component'
    | 'vue.api';
  owner: string;
  origin: FrameworkProof;
  provider: FrameworkProof;
  selector: string;
};

function proofLocation(proof: FrameworkProof): (string | number)[] {
  return 'position' in proof
    ? [proof.file, 0, proof.position.offset]
    : [proof.file, 1, proof.pointer];
}
function proofDetails(proof: FrameworkProof): (string | number)[] {
  return 'position' in proof
    ? [proof.selector, proof.position.line, proof.position.column]
    : [proof.value];
}
function frameworkKey(fact: FrameworkEvidence): (string | number)[] {
  return [
    fact.kind,
    fact.rule,
    fact.owner,
    ...proofLocation(fact.origin),
    ...proofLocation(fact.provider),
    fact.selector,
    ...proofDetails(fact.origin),
    ...proofDetails(fact.provider),
  ];
}
export type Evidence =
  | SourceEvidence
  | ScriptEvidence
  | ConfigEvidence
  | TypeScriptResolutionEvidence
  | FrameworkEvidence;
export type PackageFact = {
  name: string;
  status: PackageStatus;
  declaredIn: readonly DeclarationGroup[];
  excluded: boolean;
  underlyingFindings: readonly FindingCategory[];
  findings: readonly FindingCategory[];
  evidence: readonly Evidence[];
};

/** ECMAScript UTF-16 lexicographic order, independent of the host locale. */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Own membership only: prototype properties are not declarations. Names remain case-sensitive. */
export function declarationGroupsFor(
  name: string,
  inventory: DeclarationInventory,
): DeclarationGroup[] {
  return DECLARATION_GROUPS.filter((group) => Object.hasOwn(inventory[group], name));
}

/** Lexical display only. The caller owns filesystem validation and symlink policy. */
export function evidencePath(
  root: string,
  file: string,
  paths: Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'> = path,
): string {
  if (!paths.isAbsolute(root) || !paths.isAbsolute(file)) {
    throw new Error('Evidence paths require an absolute project root and file');
  }
  const relative = paths.relative(root, file);
  const components = relative.split(paths.sep);
  if (
    paths.isAbsolute(relative) ||
    components.some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error('Evidence file must be inside the project root');
  }
  return components.join('/');
}

/** RFC 6901 data pointer, not a URI fragment. An empty token is significant. */
export function jsonPointer(...tokens: readonly string[]): string {
  return tokens.map((token) => '/' + token.replaceAll('~', '~0').replaceAll('/', '~1')).join('');
}

const EVIDENCE_KINDS = [
  'source',
  'script',
  'config',
  'typescript-resolution',
  'framework',
] as const;

export function compareTypeScriptClaims(left: TypeScriptClaim, right: TypeScriptClaim): number {
  return (
    compareStrings(left.file, right.file) ||
    left.position.offset - right.position.offset ||
    compareStrings(left.reference, right.reference) ||
    compareStrings(left.specifier, right.specifier) ||
    compareStrings(left.owner, right.owner) ||
    compareStrings(left.declaration, right.declaration)
  );
}

export function compareEvidence(a: Evidence, b: Evidence): number {
  if (a.kind === 'framework' || b.kind === 'framework') {
    if (a.kind !== 'framework' || b.kind !== 'framework')
      return EVIDENCE_KINDS.indexOf(a.kind) - EVIDENCE_KINDS.indexOf(b.kind);
    const right = frameworkKey(b);
    for (const [i, value] of frameworkKey(a).entries()) {
      const other = right[i];
      if (other !== undefined && value !== other) return value < other ? -1 : 1;
    }
    return 0;
  }
  const common =
    EVIDENCE_KINDS.indexOf(a.kind) - EVIDENCE_KINDS.indexOf(b.kind) ||
    compareStrings(a.file, b.file);
  if (common !== 0) return common;
  if (a.kind === 'source' && b.kind === 'source') {
    return (
      a.position.offset - b.position.offset ||
      SOURCE_REFERENCES.indexOf(a.reference) - SOURCE_REFERENCES.indexOf(b.reference) ||
      compareStrings(a.specifier, b.specifier) ||
      a.position.line - b.position.line ||
      a.position.column - b.position.column
    );
  }
  if (a.kind === 'script' && b.kind === 'script') {
    return (
      compareStrings(a.pointer, b.pointer) ||
      a.occurrence - b.occurrence ||
      SCRIPT_VIAS.indexOf(a.via) - SCRIPT_VIAS.indexOf(b.via) ||
      compareStrings(a.command, b.command)
    );
  }
  if (a.kind === 'config' && b.kind === 'config') {
    return (
      compareStrings(a.pointer, b.pointer) ||
      CONFIG_DETECTORS.indexOf(a.detector) - CONFIG_DETECTORS.indexOf(b.detector) ||
      compareStrings(a.value, b.value)
    );
  }
  if (a.kind === 'typescript-resolution' && b.kind === 'typescript-resolution') {
    return (
      compareTypeScriptClaims(a, b) ||
      a.position.line - b.position.line ||
      a.position.column - b.position.column
    );
  }
  return 0;
}

/** Explicit tuples make exact identity independent of object property insertion order. */
export function evidenceIdentity(evidence: Evidence): string {
  switch (evidence.kind) {
    case 'framework':
      return JSON.stringify(frameworkKey(evidence));
    case 'source':
      return JSON.stringify([
        evidence.kind,
        evidence.file,
        evidence.reference,
        evidence.specifier,
        evidence.position.offset,
        evidence.position.line,
        evidence.position.column,
      ]);
    case 'script':
      return JSON.stringify([
        evidence.kind,
        evidence.file,
        evidence.pointer,
        evidence.command,
        evidence.via,
        evidence.occurrence,
      ]);
    case 'config':
      return JSON.stringify([
        evidence.kind,
        evidence.file,
        evidence.pointer,
        evidence.value,
        evidence.detector,
      ]);
    case 'typescript-resolution':
      return JSON.stringify([
        evidence.kind,
        evidence.file,
        evidence.reference,
        evidence.specifier,
        evidence.position.offset,
        evidence.position.line,
        evidence.position.column,
        evidence.owner,
        evidence.declaration,
      ]);
  }
}

export function sortedUniqueEvidence(records: readonly Evidence[]): Evidence[] {
  const unique = new Map<string, Evidence>();
  for (const record of records) unique.set(evidenceIdentity(record), record);
  return [...unique.values()].sort(compareEvidence);
}
