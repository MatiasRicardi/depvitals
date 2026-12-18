/** Root legacy ESLint configuration readers. Parse data only and preserve selector locations. */
import { constants, lstat, open } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

import {
  loadProjectManifest,
  ProjectManifestError,
  type ProjectManifest,
} from '../scanner/projectManifest.js';
import { readCommonJsObject, ModuleSpecifierError } from '../scanner/moduleSpecifiers.js';
import { SourceFilesError } from '../scanner/sourceFiles.js';
import {
  collectEslintConfigUsage,
  readLegacyEslintPrecedence,
  type EslintConfigOccurrence,
  type LegacyEslintPrecedence,
} from './eslintManifestConfig.js';

/** Read only top-level selectors in a simple YAML mapping. Ignore nested overrides. */
function yamlSelectors(text: string): Record<string, string | string[]> {
  const config: Record<string, string | string[]> = {};
  let key: string | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const clean = line.replace(/(?:^|\s)#.*$/u, '').trimEnd();
    if (!clean) continue;
    if (!/^\s/u.test(clean) && !clean.startsWith('- ')) {
      const field = /^(extends|plugins):(?:\s+(.+))?$/u.exec(clean);
      key = field?.[1];
      if (!key) continue;
      if (Object.hasOwn(config, key)) return {};
      config[key] = [];
      if (!field?.[2]) continue;
    }
    if (!key) continue;
    const value = clean.replace(/^(?:(?:extends|plugins):\s+|\s*-\s+)/u, '');
    if (value === clean) {
      key = undefined;
      continue;
    }
    const flow = value.startsWith('[') && value.endsWith(']');
    const scalar = !flow && !clean.trimStart().startsWith('- ');
    const body = flow ? value.slice(1, -1).trim() : value;
    const items = flow ? (body ? body.split(',') : []) : [body];
    // Only the final separator may omit its following item.
    if (flow && items.at(-1) === '') items.pop();
    const list = config[key];
    if (!Array.isArray(list)) return {};
    for (const item of items) {
      const match = /^(['"]?)([a-zA-Z0-9@:/_.-]+)\1$/u.exec(item.trim());
      if (!match?.[2]) return {};
      if (scalar) config[key] = match[2];
      else list.push(match[2]);
    }
    if (scalar || flow) key = undefined;
  }
  return config;
}

export async function collectLegacyModule(
  manifest: ProjectManifest,
  file: string,
): Promise<readonly EslintConfigOccurrence[] | undefined> {
  const text = await readEslintRcText(join(manifest.root, file));
  if (text === undefined) return undefined;
  if (!text) return [];
  try {
    const config = /\.ya?ml$/iu.test(file) ? yamlSelectors(text) : readCommonJsObject(text);
    const facts = collectEslintConfigUsage(config, manifest.declaredDependencyNames, {
      file,
      pointerTokens: [],
    });
    if (facts.length && manifest.declaredDependencyNames.has('eslint')) {
      return [
        ...facts,
        {
          packageName: 'eslint',
          evidence: { kind: 'config', detector: 'eslint', file, pointer: '/', value: 'eslint' },
        },
      ];
    }
    return facts;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ModuleSpecifierError) return [];
    throw error;
  }
}

const ESLINTRC_FILENAME = '.eslintrc.json';

/**
 * Why a present `.eslintrc.json` could not be used as a configuration data source.
 *
 * - `unreadable`: the entry is a regular file but could not be read (permissions, I/O failure, ...).
 * - `invalid-json`: the file content is not valid JSON, so the configuration it intends to declare
 *   is unknowable rather than empty.
 *
 * A missing file, a non-regular entry (directory, FIFO, socket, symlink) and valid JSON with an
 * unusable top-level shape are not errors: they simply produce no evidence.
 */
export type EslintRcJsonErrorCode = 'unreadable' | 'invalid-json';

/**
 * Operational error for an unusable `.eslintrc.json`.
 *
 * The `code` lets callers render a clean message without matching on error strings, following the
 * existing `ProjectManifestError` / `SourceFilesError` convention. Throwing is deliberate: an
 * unreadable or unparsable configuration that DepVitals silently skipped could otherwise turn into
 * an unfounded `unused` finding.
 */
export class EslintRcJsonError extends Error {
  readonly code: EslintRcJsonErrorCode;

  constructor(message: string, code: EslintRcJsonErrorCode, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'EslintRcJsonError';
    this.code = code;
  }
}

/**
 * Collect the external `.eslintrc.json` hints for the project rooted at `projectRoot`.
 *
 * The returned set is shaped for the analyzer's `configUsedNames` option (the Step 56 handoff),
 * which is the only way configuration evidence reaches the analyzer. Nothing is decided here: the
 * analyzer stays the sole owner of the unused/missing categories, and an undeclared package can
 * never appear in the result.
 *
 * @param projectRoot - Project directory to inspect; resolved to an absolute path.
 * @throws {EslintRcJsonError} when a regular `.eslintrc.json` file exists but cannot be read or
 * parsed as JSON. Absent, skipped and unusable-but-parsable files return the empty set.
 */
export async function findEslintRcJsonUsage(projectRoot: string): Promise<ReadonlySet<string>> {
  return new Set(
    (await collectEslintRcJsonUsage(projectRoot)).map(({ packageName }) => packageName),
  );
}

/** Retain the active rc entry's actual casing and pointers without additional filesystem reads. */
export async function collectEslintRcJsonUsage(
  projectRoot: string,
): Promise<readonly EslintConfigOccurrence[]> {
  const root = resolve(projectRoot);

  // A hard barrier disables every legacy hint, external file included. Precedence is computed once
  // by a helper both legacy readers share, so this file always wins over `package.json#eslintConfig`
  // and the two legacy sources are never combined into one hint set.
  const precedence = await readLegacyEslintPrecedence(root);
  if (precedence.hardBarrier) {
    return [];
  }

  let manifest: ProjectManifest;

  try {
    manifest = await loadProjectManifest(root);
  } catch (error) {
    if (error instanceof ProjectManifestError || error instanceof SourceFilesError) {
      // Manifest failures stay with the manifest loader and the analyzer, which report them as they
      // always have; this detector never duplicates that diagnosis.
      return [];
    }

    throw error;
  }

  return collectEslintRcJsonUsageForManifest(manifest, precedence);
}

/** Read the active rc using the same validated inventory and precedence as the other channels. */
export async function collectEslintRcJsonUsageForManifest(
  manifest: ProjectManifest,
  precedence: LegacyEslintPrecedence,
): Promise<readonly EslintConfigOccurrence[]> {
  if (precedence.hardBarrier) return [];
  const root = manifest.root;
  const declaredPackageNames = manifest.declaredDependencyNames;

  // Reuse the on-disk entry name when the legacy `.eslintrc.json` was found under a different
  // casing, so the reader opens the file that actually exists instead of assuming the canonical
  // lowercase spelling.
  const eslintRcFilename = precedence.legacyRcJsonEntryName ?? ESLINTRC_FILENAME;
  const eslintRcPath = join(root, eslintRcFilename);
  const text = await readEslintRcText(eslintRcPath);

  if (text === undefined || text === null) {
    return [];
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(withoutByteOrderMark(text));
  } catch (error) {
    throw new EslintRcJsonError(
      `${eslintRcFilename} at ${eslintRcPath} is not valid JSON. DepVitals reads strict JSON ` +
        `only, so JavaScript-style comments inside ${eslintRcFilename} are not supported.`,
      'invalid-json',
      error,
    );
  }

  // The whole document is the legacy config object, so the proven matcher is reused verbatim. A
  // top-level value that is not an object simply matches nothing, and nothing undeclared is added.
  return collectEslintConfigUsage(parsed, declaredPackageNames, {
    file: eslintRcFilename,
    pointerTokens: [],
  });
}

// Missing entries permit a precedence retry. Non-regular entries remain barriers.
async function readEslintRcText(path: string): Promise<string | null | undefined> {
  try {
    const selected = await lstat(path);
    if (!selected.isFile()) return null;
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== selected.dev || opened.ino !== selected.ino) {
        throw new Error('ESLint configuration changed before opening');
      }
      const text = await handle.readFile('utf8');
      const current = await lstat(path);
      if (
        !current.isFile() ||
        current.dev !== opened.dev ||
        current.ino !== opened.ino ||
        current.size !== opened.size ||
        current.mtimeMs !== opened.mtimeMs ||
        current.ctimeMs !== opened.ctimeMs
      ) {
        throw new Error('ESLint configuration changed while reading');
      }
      return text;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isNotFoundError(error)) return undefined;
    throw toUnreadableError(path, error);
  }
}

/**
 * Remove a leading UTF-8 BOM, which `readFile(..., 'utf8')` keeps verbatim.
 *
 * A BOM is an encoding artifact of the same JSON document rather than a different configuration
 * format, so it must not turn a readable configuration into an `invalid-json` failure.
 */
function withoutByteOrderMark(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Wrap a filesystem failure on a real `.eslintrc.json` file as an operational error.
 */
function toUnreadableError(eslintRcPath: string, error: unknown): EslintRcJsonError {
  return new EslintRcJsonError(
    `Could not read ${basename(eslintRcPath)} at ${eslintRcPath}`,
    'unreadable',
    error,
  );
}

/**
 * Whether an unknown thrown value is the filesystem `ENOENT` error.
 */
function isNotFoundError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
