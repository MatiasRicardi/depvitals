/** Internal input reader for the canonical tsconfig in the selected scan root. */
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export type RootTsconfig =
  | { readonly kind: 'absent' | 'skipped' }
  | {
      readonly kind: 'usable';
      readonly extends: string | readonly string[] | undefined;
      readonly types?: readonly string[];
    };

export const ROOT_TSCONFIG_FILENAME = 'tsconfig.json';
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Select only an exact root entry from the scan's existing directory snapshot. */
export async function readRootTsconfig(
  root: string,
  rootEntries: readonly string[],
): Promise<RootTsconfig> {
  if (!rootEntries.includes(ROOT_TSCONFIG_FILENAME)) return { kind: 'absent' };

  const path = join(root, ROOT_TSCONFIG_FILENAME);
  try {
    if (!(await lstat(path)).isFile()) return { kind: 'skipped' };
    return parseRootTsconfig(await readFile(path));
  } catch {
    return { kind: 'skipped' };
  }
}

/** Interpret the exact tsconfig bytes already selected by the evidence reader. */
export function parseRootTsconfig(bytes: Buffer): RootTsconfig {
  try {
    const text = UTF8.decode(bytes);
    return readDocument(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return { kind: 'skipped' };
  }
}

function readDocument(text: string): RootTsconfig {
  const { json, ambiguousTypes } = stripJsoncTrivia(text);
  const parsed: unknown = JSON.parse(json);
  if (!isObject(parsed)) return { kind: 'skipped' };

  const extendsValue = parsed['extends'];
  if (
    extendsValue !== undefined &&
    typeof extendsValue !== 'string' &&
    !isStringArray(extendsValue)
  ) {
    return { kind: 'skipped' };
  }

  const result = { kind: 'usable', extends: extendsValue } as const;
  if (ambiguousTypes || typeof extendsValue === 'string' || (extendsValue?.length ?? 0) > 0) {
    return result;
  }

  const options = parsed['compilerOptions'];
  if (!isObject(options) || Object.hasOwn(options, 'typeRoots')) return result;

  const types = options['types'];
  return isStringArray(types) ? { ...result, types } : result;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry: unknown) => typeof entry === 'string');
}

/**
 * Leave JSON.parse in charge of JSON grammar, and remove only comment text and an eligible
 * trailing comma. Track relevant decoded keys before JSON.parse can collapse duplicates.
 */
function stripJsoncTrivia(text: string): { json: string; ambiguousTypes: boolean } {
  const chunks: string[] = [];
  let segmentStart = 0;
  let trailingComma: number | undefined;
  let depth = 0;
  let rootObject = false;
  let rootProperty: string | undefined;
  let seenExtends = false;
  let compilerOptionsCount = 0;
  let compilerOptionsObject = false;
  let typesCount = 0;
  let previous: string | undefined;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (ch === '/' && (next === '/' || next === '*')) {
      chunks.push(text.slice(segmentStart, i), ' ');
      i = commentEnd(text, i, next) - 1;
      segmentStart = i + 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue;

    if (ch === '}' || ch === ']') {
      if (trailingComma !== undefined) chunks[trailingComma] = '';
      if (depth === 2) compilerOptionsObject = false;
      depth--;
    } else if (ch === '{' || ch === '[') {
      if (previous === undefined) rootObject = ch === '{';
      if (depth === 1 && ch === '{' && previous === ':' && rootProperty === 'compilerOptions') {
        compilerOptionsObject = true;
      }
      depth++;
    } else if (ch === '"') {
      const end = stringEnd(text, i);
      if (previous === '{' || previous === ',') {
        if (rootObject && depth === 1) {
          rootProperty = JSON.parse(text.slice(i, end)) as string;
          if (rootProperty === 'extends') {
            if (seenExtends) throw new SyntaxError('Duplicate root extends');
            seenExtends = true;
          } else if (rootProperty === 'compilerOptions') {
            compilerOptionsCount++;
          }
        } else if (
          compilerOptionsObject &&
          depth === 2 &&
          JSON.parse(text.slice(i, end)) === 'types'
        ) {
          typesCount++;
        }
      }
      i = end - 1;
    }

    trailingComma = undefined;
    if (ch === ',' && previous !== '{' && previous !== '[' && previous !== ',') {
      chunks.push(text.slice(segmentStart, i), ',');
      trailingComma = chunks.length - 1;
      segmentStart = i + 1;
    }
    previous = ch;
  }

  chunks.push(text.slice(segmentStart));
  return { json: chunks.join(''), ambiguousTypes: compilerOptionsCount > 1 || typesCount > 1 };
}

function commentEnd(text: string, start: number, marker: '*' | '/'): number {
  if (marker === '*') {
    const closing = text.indexOf('*/', start + 2);
    if (closing === -1) throw new SyntaxError('Unterminated block comment');
    return closing + 2;
  }

  let end = start + 2;
  while (end < text.length && text[end] !== '\r' && text[end] !== '\n') end++;
  return end;
}

function stringEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '"') return i + 1;
    if (text[i] === '\\') i++;
  }
  throw new SyntaxError('Unterminated JSON string');
}
