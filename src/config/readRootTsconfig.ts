/** Internal input reader for the canonical tsconfig in the selected scan root. */
import { join } from 'node:path';
import { InputError } from './inputError.js';
import { readConfigFile } from './readConfigFile.js';

export type TypeScriptAliases = {
  readonly baseUrl?: string;
  readonly paths?: ReadonlyMap<string, readonly string[]>;
};

export type RootTsconfig =
  | { readonly kind: 'absent' | 'skipped' }
  | {
      readonly kind: 'usable';
      readonly extends: string | readonly string[] | undefined;
      readonly types?: readonly string[];
      readonly allowJs?: true;
      readonly resolveJsonModule?: true;
      readonly aliases?: TypeScriptAliases;
    };

export const ROOT_TSCONFIG_FILENAME = 'tsconfig.json';
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Select only an exact root entry from the scan's existing directory snapshot. */
export async function readRootTsconfig(
  root: string,
  rootEntries: readonly string[],
): Promise<RootTsconfig> {
  return (await readRootTsconfigSnapshot(root, rootEntries)).config;
}

/** Share the selected bytes with the stricter framework reader, without rereading the file. */
export async function readRootTsconfigSnapshot(
  root: string,
  rootEntries: readonly string[],
): Promise<{
  config: RootTsconfig;
  bytes?: Buffer;
  unsafe?: boolean;
}> {
  if (!rootEntries.includes(ROOT_TSCONFIG_FILENAME)) return { config: { kind: 'absent' } };
  const path = join(root, ROOT_TSCONFIG_FILENAME);
  try {
    const bytes = await readConfigFile(path);
    return { config: parseRootTsconfig(bytes), bytes };
  } catch (error) {
    return {
      config: { kind: 'skipped' },
      unsafe: error instanceof InputError && error.reason === 'unsafe',
    };
  }
}

export function readFrameworkJson(text: string): Record<string, unknown> {
  const { json } = stripJsoncTrivia(text, true);
  const document: unknown = JSON.parse(json);
  if (!isObject(document)) throw new InputError('invalid');
  return document;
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

export function compilerDocument(bytes: Buffer): Record<string, unknown> {
  const { json, ambiguousOptions, ambiguousTypes, ambiguousAliases } = stripJsoncTrivia(
    UTF8.decode(bytes).replace(/^\uFEFF/u, ''),
  );
  const value: unknown = JSON.parse(json);
  if (
    !isObject(value) ||
    ambiguousOptions ||
    ambiguousTypes ||
    ambiguousAliases ||
    (value['compilerOptions'] !== undefined && !isObject(value['compilerOptions']))
  ) {
    throw new Error('Expected unambiguous compiler options for local extends');
  }
  return value;
}

function readDocument(text: string): RootTsconfig {
  const { json, ambiguousOptions, ambiguousTypes, ambiguousAliases } = stripJsoncTrivia(text);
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
  if (ambiguousOptions || typeof extendsValue === 'string' || (extendsValue?.length ?? 0) > 0) {
    return result;
  }

  const options = parsed['compilerOptions'];
  if (!isObject(options)) return result;
  const types =
    !ambiguousTypes && !Object.hasOwn(options, 'typeRoots') ? options['types'] : undefined;
  const aliases =
    ambiguousAliases || Object.hasOwn(parsed, 'references') ? undefined : readAliases(options);
  return {
    ...result,
    ...(options['resolveJsonModule'] === true ? { resolveJsonModule: true as const } : {}),
    ...(options['allowJs'] === true ? { allowJs: true as const } : {}),
    ...(isStringArray(types) ? { types } : {}),
    ...(aliases === undefined ? {} : { aliases }),
  };
}

function readAliases(options: Record<string, unknown>): TypeScriptAliases | undefined {
  const moduleKind = options['module'];
  const resolution = options['moduleResolution'];
  if (
    typeof moduleKind !== 'string' ||
    moduleKind.toLowerCase() !== 'commonjs' ||
    (resolution !== undefined &&
      (typeof resolution !== 'string' || !['node', 'node10'].includes(resolution.toLowerCase()))) ||
    ['moduleSuffixes', 'rootDirs', 'noResolve'].some((key) => Object.hasOwn(options, key))
  )
    return undefined;

  const baseUrl = options['baseUrl'];
  const rawPaths = options['paths'];
  if (baseUrl !== undefined && typeof baseUrl !== 'string') return undefined;
  if (baseUrl === undefined && rawPaths === undefined) return undefined;

  const paths = readAliasPaths(rawPaths);
  if (!paths) return undefined;
  return { ...(baseUrl === undefined ? {} : { baseUrl }), paths };
}

export function readAliasPaths(
  rawPaths: unknown,
): ReadonlyMap<string, readonly string[]> | undefined {
  if (rawPaths !== undefined && !isObject(rawPaths)) return undefined;
  const paths = new Map<string, readonly string[]>();
  for (const [pattern, targets] of Object.entries(rawPaths ?? {})) {
    if (
      !isStringArray(targets) ||
      pattern.split('*').length > 2 ||
      targets.some((target) => target.split('*').length > 2)
    )
      return undefined;
    paths.set(pattern, targets);
  }
  return paths;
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
function stripJsoncTrivia(
  text: string,
  strict = false,
): {
  json: string;
  ambiguousOptions: boolean;
  ambiguousTypes: boolean;
  ambiguousAliases: boolean;
} {
  const chunks: string[] = [];
  const keys: (Set<string> | undefined)[] = [];
  let segmentStart = 0;
  let trailingComma: number | undefined;
  let depth = 0;
  let rootObject = false;
  let rootProperty: string | undefined;
  let seenExtends = false;
  let compilerOptionsCount = 0;
  let compilerOptionsObject = false;
  let typesCount = 0;
  const aliasKeys = new Set<string>();
  let ambiguousAliases = false;
  let aliasPaths = false;
  let optionKey: string | undefined;
  const pathKeys = new Set<string>();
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
      if (depth === 3) aliasPaths = false;
      if (strict) keys.pop();
      depth--;
    } else if (ch === '{' || ch === '[') {
      if (previous === undefined) rootObject = ch === '{';
      if (depth === 1 && ch === '{' && previous === ':' && rootProperty === 'compilerOptions') {
        compilerOptionsObject = true;
      }
      if (
        compilerOptionsObject &&
        depth === 2 &&
        ch === '{' &&
        previous === ':' &&
        optionKey === 'paths'
      )
        aliasPaths = true;
      if (strict) {
        if (depth >= 16) throw new InputError('limit');
        keys.push(ch === '{' ? new Set<string>() : undefined);
      }
      depth++;
    } else if (ch === '"') {
      const end = stringEnd(text, i);
      if (previous === '{' || previous === ',') {
        const current = keys.at(-1);
        if (current) {
          const key = JSON.parse(text.slice(i, end)) as string;
          if (current.has(key)) throw new InputError('ambiguous');
          current.add(key);
        }
        if (rootObject && depth === 1) {
          rootProperty = JSON.parse(text.slice(i, end)) as string;
          if (rootProperty === 'extends') {
            if (seenExtends) throw new SyntaxError('Duplicate root extends');
            seenExtends = true;
          } else if (rootProperty === 'compilerOptions') {
            compilerOptionsCount++;
          }
        } else if (compilerOptionsObject && depth === 2) {
          optionKey = JSON.parse(text.slice(i, end)) as string;
          if (optionKey === 'types') typesCount++;
          if (['baseUrl', 'paths', 'module', 'moduleResolution'].includes(optionKey)) {
            if (aliasKeys.has(optionKey)) ambiguousAliases = true;
            aliasKeys.add(optionKey);
          }
        } else if (aliasPaths && depth === 3) {
          const key = JSON.parse(text.slice(i, end)) as string;
          if (pathKeys.has(key)) ambiguousAliases = true;
          pathKeys.add(key);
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
  return {
    json: chunks.join(''),
    ambiguousOptions: compilerOptionsCount > 1,
    ambiguousTypes: typesCount > 1,
    ambiguousAliases,
  };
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
