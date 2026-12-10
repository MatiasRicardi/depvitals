/** Explicit, compiler-free validation of portable TypeScript evidence. */
import { constants, lstat, open, realpath } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { relative, resolve } from 'node:path';

import {
  isPortableEvidencePath,
  sameTypeScriptOccurrence,
  typeScriptEvidenceByteLimit,
  typeScriptEvidenceClaimLimit,
  typeScriptEvidenceTextLimit,
} from '../collector/artifact.js';
import type { TypeScriptCollection } from '../collector/collect.js';
import { readTypeScriptInputs, sha256, type TypeScriptInputs } from '../collector/inputs.js';
import { compareTypeScriptClaims, evidencePath, type TypeScriptClaim } from '../core/evidence.js';
import { collectTypeScriptReferences, createSourcePositioner } from './moduleSpecifiers.js';
import { TypeScriptEvidenceError } from './typescriptEvidenceError.js';

export type TypeScriptEvidence = TypeScriptCollection & {
  readonly artifactVersion: 1;
  readonly inputSha256: string;
};

export type BoundTypeScriptEvidence = {
  readonly artifact: TypeScriptEvidence;
  readonly projectInputs: Pick<
    TypeScriptInputs,
    'manifest' | 'rawManifest' | 'policy' | 'rootEntries' | 'configBytes'
  >;
  readonly verifySource: (file: string, bytes: Buffer) => void;
  readonly verifySourceInventory: (files: ReadonlySet<string>) => void;
};

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const digest = /^[0-9a-f]{64}$/u;

/** Read only the explicitly requested file and bind its claims to the selected root. */
export async function readTypeScriptEvidence(
  projectRoot: string,
  artifactPath: string,
): Promise<TypeScriptEvidence> {
  return (await readBoundTypeScriptEvidence(projectRoot, artifactPath)).artifact;
}

/** Carry the validated fingerprints forward to the ordinary source scan. */
export async function readBoundTypeScriptEvidence(
  projectRoot: string,
  artifactPath: string,
): Promise<BoundTypeScriptEvidence> {
  const path = resolve(artifactPath);
  try {
    const artifact = parseTypeScriptEvidence(await readArtifact(path));
    const byFile = new Map<string, TypeScriptClaim[]>();
    for (const claim of artifact.claims) {
      const claims = byFile.get(claim.file);
      if (claims === undefined) byFile.set(claim.file, [claim]);
      else claims.push(claim);
    }
    let bindingFailure: Error | undefined;
    const inputs = await readTypeScriptInputs(projectRoot, (file, bytes, packageType) => {
      const claims = byFile.get(file);
      if (claims !== undefined) {
        if (bindingFailure === undefined) {
          try {
            bindReferences(file, bytes, packageType, claims);
          } catch (cause) {
            bindingFailure = new Error(
              `could not bind references in ${file}: ${cause instanceof Error ? cause.message : String(cause)}`,
              { cause },
            );
          }
        }
        byFile.delete(file);
      }
    });
    if (artifact.inputSha256 !== inputs.inputSha256) {
      throw new Error(
        'project input fingerprint changed. Regenerate the artifact for this project',
      );
    }
    if (bindingFailure !== undefined) throw bindingFailure;
    if (byFile.size > 0) {
      throw new Error(`ineligible source file ${byFile.keys().next().value ?? ''}`);
    }
    for (const { owner } of artifact.claims) {
      if (!inputs.manifest.declaredDependencyNames.has(owner)) {
        throw new Error(`undeclared owner ${owner}`);
      }
    }
    // Re-discover as well as re-hash so additions and removals can invalidate this read.
    // This is an observed consistency check, not an atomic filesystem snapshot.
    const current = await readTypeScriptInputs(projectRoot);
    await inputs.verifyRoot();
    if (current.inputSha256 !== inputs.inputSha256) {
      throw new Error(
        'project inputs changed during validation. Regenerate the artifact for this project',
      );
    }
    const sourceDigests = new Map(
      inputs.coveredSources.map((file) => [
        evidencePath(inputs.project, file),
        inputs.fileDigests.get(file),
      ]),
    );
    return {
      artifact,
      projectInputs: {
        manifest: inputs.manifest,
        rawManifest: inputs.rawManifest,
        policy: inputs.policy,
        rootEntries: inputs.rootEntries,
        configBytes: inputs.configBytes,
      },
      verifySource(file, bytes) {
        if (sourceDigests.get(file) !== sha256(bytes)) {
          throw new TypeScriptEvidenceError(
            path,
            `source ${file} changed before analysis. Regenerate the artifact for this project`,
          );
        }
      },
      verifySourceInventory(files) {
        // Each scanned path has already been matched to its expected digest.
        if (files.size !== sourceDigests.size) {
          throw new TypeScriptEvidenceError(
            path,
            'source inventory changed before analysis. Regenerate the artifact for this project',
          );
        }
      },
    };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new TypeScriptEvidenceError(path, message, { cause });
  }
}

async function readArtifact(path: string): Promise<Buffer> {
  const entry = await lstat(path);
  if (!entry.isFile() || relative(path, await realpath(path)) !== '') {
    throw new Error('expected a regular artifact file without symlinks');
  }
  if (entry.size > typeScriptEvidenceByteLimit) throw new Error('artifact exceeds 8 MiB');

  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.dev !== entry.dev || before.ino !== entry.ino) {
      throw new Error('artifact changed before reading');
    }
    if (before.size > typeScriptEvidenceByteLimit) throw new Error('artifact exceeds 8 MiB');
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (
      offset !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs
    ) {
      throw new Error('artifact changed while reading');
    }
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

function bindReferences(
  file: string,
  bytes: Buffer,
  packageType: string | undefined,
  claims: readonly TypeScriptClaim[],
): void {
  const source = utf8.decode(bytes);
  const module = file.endsWith('.mts') || (!file.endsWith('.cts') && packageType === 'module');
  const references = collectTypeScriptReferences(source, file.endsWith('.tsx'), module);
  const positionAt = createSourcePositioner(source);
  for (const { reference, specifier, position } of claims) {
    const found = references.get(position.offset);
    if (found?.reference !== reference || found.specifier !== specifier) {
      throw new Error(
        `reference does not match source syntax in ${file} at offset ${String(position.offset)}`,
      );
    }
    const { line, column } = positionAt(position.offset);
    if (line !== position.line || column !== position.column) {
      throw new Error(`incorrect source position in ${file} at offset ${String(position.offset)}`);
    }
  }
}

/** JSON.parse handles the grammar. Track decoded member names before it collapses duplicates. */
function rejectDuplicateMembers(text: string): void {
  const containers: (Set<string> | undefined)[] = [];
  for (let i = 0; i < text.length; i++) {
    const character = text[i];
    if (character === '{' || character === '[') {
      if (containers.length === 4) throw new Error('invalid artifact nesting');
      containers.push(character === '{' ? new Set<string>() : undefined);
    } else if (character === '}' || character === ']') {
      containers.pop();
    } else if (character === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\') i++;
      }
      const members = containers[containers.length - 1];
      if (members === undefined) continue;
      let after = i + 1;
      while (/[ \t\r\n]/u.test(text[after] ?? '')) after++;
      if (text[after] === ':') {
        const name = JSON.parse(text.slice(start, i + 1)) as string;
        if (members.has(name)) throw new Error('duplicate JSON member');
        members.add(name);
      }
    }
  }
}

function recordWithKeys(
  value: unknown,
  keys: readonly string[],
  label: string,
): Record<string, unknown> {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key))
  ) {
    throw new Error(`invalid ${label} fields`);
  }
  return value as Record<string, unknown>;
}

function integer(value: unknown, minimum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
}

function parseClaim(value: unknown): TypeScriptClaim {
  const row = recordWithKeys(
    value,
    ['file', 'reference', 'specifier', 'position', 'owner', 'declaration'],
    'claim',
  );
  const { file, reference, specifier, owner, declaration } = row;
  if (
    typeof file !== 'string' ||
    !isPortableEvidencePath(file) ||
    typeof declaration !== 'string' ||
    !isPortableEvidencePath(declaration) ||
    !/\.d\.[cm]?ts$/u.test(declaration)
  ) {
    throw new Error('invalid claim source or declaration path');
  }
  if (
    typeof specifier !== 'string' ||
    specifier === '' ||
    Buffer.byteLength(specifier) > typeScriptEvidenceTextLimit ||
    (reference !== 'import' &&
      reference !== 'export-from' &&
      reference !== 'import-equals' &&
      reference !== 'process') ||
    (reference === 'process' && specifier !== 'process')
  ) {
    throw new Error('invalid claim reference or specifier');
  }
  if (
    typeof owner !== 'string' ||
    !/^@types\/[a-z0-9][a-z0-9._-]*$/u.test(owner) ||
    ((reference === 'process' || specifier.startsWith('node:') || isBuiltin(specifier)) &&
      owner !== '@types/node')
  ) {
    throw new Error('invalid claim owner');
  }
  const { offset, line, column } = recordWithKeys(
    row['position'],
    ['offset', 'line', 'column'],
    'position',
  );
  if (!integer(offset, 0) || !integer(line, 1) || !integer(column, 1)) {
    throw new Error('invalid claim position');
  }
  return { file, reference, specifier, position: { offset, line, column }, owner, declaration };
}

export function parseTypeScriptEvidence(bytes: Buffer): TypeScriptEvidence {
  if (bytes.length > typeScriptEvidenceByteLimit) throw new Error('artifact exceeds 8 MiB');
  const text = utf8.decode(bytes);
  if (text.startsWith('\uFEFF')) throw new Error('artifact must be UTF-8 without BOM');
  rejectDuplicateMembers(text);
  const value: unknown = JSON.parse(text);
  const { artifactVersion, compiler, config, inputSha256, claims } = recordWithKeys(
    value,
    ['artifactVersion', 'compiler', 'config', 'inputSha256', 'claims'],
    'artifact',
  );
  if (
    artifactVersion !== 1 ||
    config !== 'tsconfig.json' ||
    typeof inputSha256 !== 'string' ||
    !digest.test(inputSha256) ||
    !Array.isArray(claims)
  ) {
    throw new Error('invalid artifact version, config, fingerprint or claims');
  }
  if (claims.length > typeScriptEvidenceClaimLimit)
    throw new Error('artifact exceeds 50,000 claims');
  const { name, version, entrySha256 } = recordWithKeys(
    compiler,
    ['name', 'version', 'entrySha256'],
    'compiler',
  );
  if (
    name !== 'typescript' ||
    version !== '5.9.3' ||
    typeof entrySha256 !== 'string' ||
    !digest.test(entrySha256)
  ) {
    throw new Error('invalid compiler identity');
  }
  const checked: TypeScriptClaim[] = [];
  for (const row of claims as unknown[]) {
    const claim = parseClaim(row);
    const last = checked[checked.length - 1];
    if (last !== undefined) {
      if (compareTypeScriptClaims(last, claim) >= 0) {
        throw new Error('duplicate or out-of-order claims');
      }
      if (sameTypeScriptOccurrence(last, claim) && last.owner !== claim.owner) {
        throw new Error('conflicting owners for one source occurrence');
      }
    }
    checked.push(claim);
  }
  return {
    artifactVersion,
    compiler: { name, version, entrySha256 },
    config,
    inputSha256,
    claims: checked,
  };
}
