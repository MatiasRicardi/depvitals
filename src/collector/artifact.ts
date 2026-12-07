/** Version 1 limits, portable fields and deterministic JSON encoding. */
import { compareStrings } from '../core/evidence.js';
import type { TypeScriptClaim, TypeScriptCollection } from './collect.js';

export const typeScriptEvidenceByteLimit = 8 * 1024 * 1024;
export const typeScriptEvidenceClaimLimit = 50_000;
export const typeScriptEvidenceTextLimit = 1024;
const digestPattern = /^[0-9a-f]{64}$/u;

/** Recognize the envelope emitted by this command before replacing an existing output. */
export function isTypeScriptEvidenceOutput(bytes: Buffer): boolean {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return false;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;

  const { artifactVersion, compiler, config, inputSha256, claims } = value as Record<
    string,
    unknown
  >;
  if (
    Object.keys(value).length !== 5 ||
    artifactVersion !== 1 ||
    config !== 'tsconfig.json' ||
    typeof inputSha256 !== 'string' ||
    !digestPattern.test(inputSha256) ||
    !Array.isArray(claims) ||
    typeof compiler !== 'object' ||
    compiler === null ||
    Array.isArray(compiler)
  ) {
    return false;
  }
  const { name, version, entrySha256 } = compiler as Record<string, unknown>;
  return (
    Object.keys(compiler).length === 3 &&
    name === 'typescript' &&
    version === '5.9.3' &&
    typeof entrySha256 === 'string' &&
    digestPattern.test(entrySha256)
  );
}

export function isPortableEvidencePath(path: string): boolean {
  return (
    Buffer.byteLength(path) <= typeScriptEvidenceTextLimit &&
    // eslint-disable-next-line no-control-regex -- Portable paths exclude control characters.
    !/[\\:\u0000-\u001f\u007f-\u009f]/u.test(path) &&
    path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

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

export function sameTypeScriptOccurrence(left: TypeScriptClaim, right: TypeScriptClaim): boolean {
  return left.file === right.file && left.position.offset === right.position.offset;
}

function encodeClaim(claim: TypeScriptClaim): string {
  const { file, reference, specifier, position, owner, declaration } = claim;
  const { offset, line, column } = position;

  if (!isPortableEvidencePath(file) || !isPortableEvidencePath(declaration)) {
    throw new Error(
      `TypeScript attribution has a non-portable source or declaration path: ${file}`,
    );
  }
  if (
    !/\.d\.[cm]?ts$/u.test(declaration) ||
    !/^@types\/[a-z0-9][a-z0-9._-]*$/u.test(owner) ||
    specifier === '' ||
    Buffer.byteLength(specifier) > typeScriptEvidenceTextLimit ||
    ![offset, line, column].every(Number.isSafeInteger) ||
    offset < 0 ||
    line < 1 ||
    column < 1
  ) {
    throw new Error(`TypeScript attribution contains invalid claim fields for ${file}`);
  }

  return JSON.stringify({
    file,
    reference,
    specifier,
    position: { offset, line, column },
    owner,
    declaration,
  });
}

export function encodeTypeScriptEvidence(
  collection: TypeScriptCollection,
  inputSha256: string,
): string {
  const { compiler, config, claims } = collection;
  if (!digestPattern.test(inputSha256) || !digestPattern.test(compiler.entrySha256)) {
    throw new Error('TypeScript evidence requires SHA-256 input and compiler digests');
  }
  if (claims.length > typeScriptEvidenceClaimLimit)
    throw new Error('TypeScript evidence exceeds 50,000 claims');

  const header = JSON.stringify({
    artifactVersion: 1,
    compiler: { name: compiler.name, version: compiler.version, entrySha256: compiler.entrySha256 },
    config,
    inputSha256,
  }).slice(0, -1);
  const start = header + ',"claims":[';
  const end = ']}\n';
  const parts = [start];
  let size = Buffer.byteLength(start) + Buffer.byteLength(end);
  let previous: TypeScriptClaim | undefined;

  for (const claim of [...claims].sort(compareTypeScriptClaims)) {
    if (previous !== undefined) {
      if (compareTypeScriptClaims(previous, claim) === 0) {
        throw new Error(`Duplicate TypeScript attribution for ${claim.file}`);
      }
      if (sameTypeScriptOccurrence(previous, claim) && previous.owner !== claim.owner) {
        throw new Error(`Conflicting TypeScript declaration owners for ${claim.file}`);
      }
    }

    const chunk = (previous === undefined ? '' : ',') + encodeClaim(claim);
    size += Buffer.byteLength(chunk);
    if (size > typeScriptEvidenceByteLimit) throw new Error('TypeScript evidence exceeds 8 MiB');
    parts.push(chunk);
    previous = claim;
  }

  parts.push(end);
  return parts.join('');
}
