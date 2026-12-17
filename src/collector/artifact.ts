/** Version 1 limits, portable fields and deterministic JSON encoding. */
import { isBuiltin } from 'node:module';
import { compareTypeScriptClaims, type TypeScriptClaim } from '../core/evidence.js';
import type { TypeScriptCollection } from './collect.js';

export const typeScriptEvidenceByteLimit = 8 * 1024 * 1024;
export const typeScriptEvidenceClaimLimit = 50_000;
export const typeScriptEvidenceTextLimit = 1024;
const digestPattern = /^[0-9a-f]{64}$/u;

const artifactPrefix = Buffer.from('{"artifactVersion":1');

// Only the exact serialization emitted by this collector qualifies for replacement.
export function isTypeScriptEvidenceOutput(bytes: Buffer): boolean {
  if (
    bytes.length > typeScriptEvidenceByteLimit ||
    !bytes.subarray(0, artifactPrefix.length).equals(artifactPrefix)
  )
    return false;
  try {
    const artifact = parseTypeScriptEvidence(bytes);
    return bytes.equals(Buffer.from(encodeTypeScriptEvidence(artifact, artifact.inputSha256)));
  } catch (cause) {
    if (cause instanceof InvalidEvidenceData) return false;
    throw cause;
  }
}

export function isPortableEvidencePath(path: string): boolean {
  return (
    Buffer.byteLength(path) <= typeScriptEvidenceTextLimit &&
    // eslint-disable-next-line no-control-regex -- Portable paths exclude control characters.
    !/[\\:\u0000-\u001f\u007f-\u009f]/u.test(path) &&
    path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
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

export type TypeScriptEvidence = TypeScriptCollection & {
  readonly artifactVersion: 1;
  readonly inputSha256: string;
};

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class InvalidEvidenceData extends SyntaxError {}

export function decodeText(bytes: Buffer): string {
  try {
    return utf8.decode(bytes);
  } catch (cause) {
    if (
      cause instanceof TypeError &&
      'code' in cause &&
      cause.code === 'ERR_ENCODING_INVALID_ENCODED_DATA'
    ) {
      throw new InvalidEvidenceData(cause.message, { cause });
    }
    throw cause;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (cause) {
    if (cause instanceof SyntaxError) throw new InvalidEvidenceData(cause.message, { cause });
    throw cause;
  }
}

/** JSON.parse handles the grammar. Track decoded member names before it collapses duplicates. */
function rejectDuplicateMembers(text: string): void {
  const containers: (Set<string> | undefined)[] = [];
  for (let i = 0; i < text.length; i++) {
    const character = text[i];
    if (character === '{' || character === '[') {
      if (containers.length === 4) throw new InvalidEvidenceData('invalid artifact nesting');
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
        const name = parseJson(text.slice(start, i + 1)) as string;
        if (members.has(name)) throw new InvalidEvidenceData('duplicate JSON member');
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
    throw new InvalidEvidenceData(`invalid ${label} fields`);
  }
  return value as Record<string, unknown>;
}

function integer(value: unknown, minimum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
}

function parseClaim(value: unknown, automatic: boolean): TypeScriptClaim {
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
    throw new InvalidEvidenceData('invalid claim source or declaration path');
  }
  if (
    typeof specifier !== 'string' ||
    specifier === '' ||
    Buffer.byteLength(specifier) > typeScriptEvidenceTextLimit ||
    (reference !== 'import' &&
      reference !== 'export-from' &&
      reference !== 'import-equals' &&
      reference !== 'process' &&
      !(automatic && reference === 'symbol')) ||
    (reference === 'process' && specifier !== 'process')
  ) {
    throw new InvalidEvidenceData('invalid claim reference or specifier');
  }
  if (
    typeof owner !== 'string' ||
    !/^@types\/[a-z0-9][a-z0-9._-]*$/u.test(owner) ||
    ((reference === 'process' ||
      specifier.startsWith('node:') ||
      (reference !== 'symbol' && isBuiltin(specifier))) &&
      owner !== '@types/node')
  ) {
    throw new InvalidEvidenceData('invalid claim owner');
  }
  const { offset, line, column } = recordWithKeys(
    row['position'],
    ['offset', 'line', 'column'],
    'position',
  );
  if (!integer(offset, 0) || !integer(line, 1) || !integer(column, 1)) {
    throw new InvalidEvidenceData('invalid claim position');
  }
  return { file, reference, specifier, position: { offset, line, column }, owner, declaration };
}

export function parseTypeScriptEvidence(bytes: Buffer, automatic = false): TypeScriptEvidence {
  if (bytes.length > typeScriptEvidenceByteLimit)
    throw new InvalidEvidenceData('artifact exceeds 8 MiB');
  const text = decodeText(bytes);
  if (text.startsWith('\uFEFF'))
    throw new InvalidEvidenceData('artifact must be UTF-8 without BOM');
  rejectDuplicateMembers(text);
  const value = parseJson(text);
  const { artifactVersion, compiler, config, inputSha256, claims } = recordWithKeys(
    value,
    ['artifactVersion', 'compiler', 'config', 'inputSha256', 'claims'],
    'artifact',
  );
  if (
    artifactVersion !== 1 ||
    config !== 'tsconfig.json' ||
    typeof inputSha256 !== 'string' ||
    !digestPattern.test(inputSha256) ||
    !Array.isArray(claims)
  ) {
    throw new InvalidEvidenceData('invalid artifact version, config, fingerprint or claims');
  }
  if (claims.length > typeScriptEvidenceClaimLimit)
    throw new InvalidEvidenceData('artifact exceeds 50,000 claims');
  const { name, version, entrySha256 } = recordWithKeys(
    compiler,
    ['name', 'version', 'entrySha256'],
    'compiler',
  );
  if (
    name !== 'typescript' ||
    (version !== '5.9.3' && !(automatic && (version === '5.8.3' || version === '5.9.2'))) ||
    typeof entrySha256 !== 'string' ||
    !digestPattern.test(entrySha256)
  ) {
    throw new InvalidEvidenceData('invalid compiler identity');
  }
  const checked: TypeScriptClaim[] = [];
  for (const row of claims as unknown[]) {
    const claim = parseClaim(row, automatic);
    const last = checked[checked.length - 1];
    if (last !== undefined) {
      if (compareTypeScriptClaims(last, claim) >= 0) {
        throw new InvalidEvidenceData('duplicate or out-of-order claims');
      }
      if (sameTypeScriptOccurrence(last, claim) && last.owner !== claim.owner) {
        throw new InvalidEvidenceData('conflicting owners for one source occurrence');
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
