/**
 * Project manifest discovery.
 *
 * This module answers exactly one question: "what does this package declare?". It loads the root
 * `package.json` of a single Node.js project and turns it into a deterministic dependency
 * inventory.
 *
 * It deliberately does not:
 * - decide whether a dependency is used, unused or missing (that belongs to the analyzers);
 * - walk upward looking for a parent manifest or interpret workspaces (`v0.1.0` is
 *   single-package);
 * - execute or import anything from the analyzed project;
 * - mutate the analyzed project.
 *
 * The manifest is read as text and parsed with `JSON.parse`, so no target-project code runs. The
 * text is read as UTF-8 and one leading BOM is removed. A manifest that `JSON.parse` rejects is reported
 * as invalid instead of being silently normalized.
 */

import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { assertReadableRoot, SourceFilesError } from './sourceFiles.js';
import {
  createPackageSelfReferenceScope,
  type PackageSelfReferenceScope,
} from './packageSpecifier.js';

/**
 * A dependency section: package name mapped to the version specifier declared for it.
 *
 * Version specifiers are kept verbatim; DepVitals never validates semver ranges here.
 */
export type DependencyMap = Readonly<Record<string, string>>;

/**
 * The declared contents of one project manifest.
 *
 * `declaredDependencyNames` is the union of every dependency section and exists only to suppress
 * obviously wrong "missing" results later. Unused analysis is restricted to `dependencies` and
 * `devDependencies`; peer and optional dependencies are never reported as unused in `v0.1.0`.
 */
export type ProjectManifest = {
  /** Absolute, normalized project root as supplied to {@link loadProjectManifest}. */
  root: string;
  /** Path of the `package.json` that was loaded from `root`. */
  packageJsonPath: string;
  /** Package name. Omitted when the manifest declares none. */
  name?: string;
  dependencies: DependencyMap;
  devDependencies: DependencyMap;
  peerDependencies: DependencyMap;
  optionalDependencies: DependencyMap;
  declaredDependencyNames: ReadonlySet<string>;
  /** `scripts` entries as static strings, never executed. */
  scripts: Readonly<Record<string, string>>;
  /** Root package type, used only to classify `.js` top-level await without executing config. */
  packageType: string | undefined;
  /** Bounded exact exports ownership; never a dependency inventory. */
  selfReference: PackageSelfReferenceScope;
};

/** Validated root inventory and its already-parsed JSON, scoped to one read. */
export type ProjectManifestData = {
  readonly manifest: ProjectManifest;
  readonly raw: Readonly<Record<string, unknown>>;
};

/** The package-type hint declared by one package scope, or `undefined` when no manifest exists. */
export type PackageTypeHint = {
  packageType: string | undefined;
};

/** One existing package scope, including nameless/no-exports scope boundaries. */
export type PackageScopeMetadata = PackageTypeHint & {
  selfReference: PackageSelfReferenceScope;
};

/**
 * Why a manifest could not be turned into a {@link ProjectManifest}.
 *
 * - `missing`: no `package.json` exists at the expected path.
 * - `unreadable`: the entry is linked/non-regular, or a present file could not be read.
 * - `invalid-json`: the file content is not valid JSON.
 * - `invalid-shape`: the JSON is valid but its structure is not what the model requires.
 */
export type ProjectManifestErrorCode = 'missing' | 'unreadable' | 'invalid-json' | 'invalid-shape';

const MANIFEST_FILENAME = 'package.json';

/**
 * Operational error for manifest loading. The `code` lets callers (the CLI in a later step) render
 * a clean message without matching on error strings.
 */
export class ProjectManifestError extends Error {
  readonly code: ProjectManifestErrorCode;

  constructor(message: string, code: ProjectManifestErrorCode, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ProjectManifestError';
    this.code = code;
  }
}

/**
 * Load the root `package.json` of the project rooted at `projectRoot`.
 *
 * The supplied root is resolved to an absolute path; `process.cwd()` is never changed and the
 * target project is never written to.
 *
 * @throws {ProjectManifestError} when the manifest is missing, unreadable, invalid JSON, or has an
 * unexpected structure.
 * @throws {SourceFilesError} when the selected root is linked or is not a directory.
 */
export async function loadProjectManifest(
  projectRoot: string,
  readText?: (file: string) => Promise<string>,
): Promise<ProjectManifest> {
  return (await loadProjectManifestData(projectRoot, readText)).manifest;
}

/** Read and validate root metadata once while retaining raw detector fields. */
export async function loadProjectManifestData(
  projectRoot: string,
  readText?: (file: string) => Promise<string>,
): Promise<ProjectManifestData> {
  const root = resolve(projectRoot);
  const packageJsonPath = join(root, MANIFEST_FILENAME);

  try {
    await assertReadableRoot(root);
  } catch (error) {
    // Preserve manifest-loader diagnostics for missing/unreadable roots, but reject linked roots
    // with the same typed root error as source discovery before any target input is consulted.
    if (error instanceof SourceFilesError && error.code !== 'not-a-directory') {
      throw toReadError(packageJsonPath, error.cause ?? error);
    }
    throw error;
  }
  const text = await readManifestText(packageJsonPath, readText);

  return parseManifest(root, packageJsonPath, text);
}

/**
 * Read only the static `type` hint from the manifest in `directory`.
 *
 * The combined scope reader below supplies analysis with ownership too. A missing manifest means the
 * parent scope remains applicable; an existing manifest with no string `type` starts a new scope
 * whose `.js` files are ambiguous rather than inheriting the parent's explicit module mode.
 */
export async function loadPackageTypeHint(directory: string): Promise<PackageTypeHint | undefined> {
  const scope = await loadPackageScope(directory);
  return scope === undefined ? undefined : { packageType: scope.packageType };
}

/** Read module mode and bounded ownership together, with the same mandatory manifest guard. */
export async function loadPackageScope(
  directory: string,
  readText?: (file: string) => Promise<string>,
): Promise<PackageScopeMetadata | undefined> {
  const packageJsonPath = join(resolve(directory), MANIFEST_FILENAME);

  let text: string;
  try {
    text = await readManifestText(packageJsonPath, readText);
  } catch (error) {
    if (error instanceof ProjectManifestError && error.code === 'missing') return undefined;
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ProjectManifestError(`${packageJsonPath} is not valid JSON`, 'invalid-json', error);
  }

  if (!isPlainRecord(parsed)) {
    throw new ProjectManifestError(
      `${packageJsonPath} must contain a JSON object`,
      'invalid-shape',
    );
  }

  return {
    packageType: readOptionalString(parsed, 'type'),
    selfReference: createPackageSelfReferenceScope(parsed),
  };
}

/**
 * Read mandatory manifest text only from a non-linked regular file. Only absence at lstat means
 * no scope; a present entry that cannot be read (including disappearance after lstat) is an error.
 * This checks stable filesystem entries, not adversarial replacement between calls.
 */
export async function readManifestText(
  packageJsonPath: string,
  readText: (file: string) => Promise<string> = (file) => readFile(file, 'utf8'),
): Promise<string> {
  let info;
  try {
    info = await lstat(packageJsonPath);
  } catch (error) {
    throw toReadError(packageJsonPath, error);
  }
  if (!info.isFile()) {
    throw new ProjectManifestError(
      `${packageJsonPath} must be a regular file; symlinks and non-regular entries are not read`,
      'unreadable',
    );
  }
  try {
    const text = await readText(packageJsonPath);
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  } catch (error) {
    throw new ProjectManifestError(
      `Could not read ${MANIFEST_FILENAME} at ${packageJsonPath}`,
      'unreadable',
      error,
    );
  }
}

/**
 * Classify a filesystem failure: a missing manifest is expected and reported separately from any
 * other I/O problem. Missing nested scopes may inherit only when the entry was absent at lstat.
 */
function toReadError(packageJsonPath: string, error: unknown): ProjectManifestError {
  if (isNotFoundError(error)) {
    return new ProjectManifestError(
      `No ${MANIFEST_FILENAME} found at ${packageJsonPath}`,
      'missing',
      error,
    );
  }

  return new ProjectManifestError(
    `Could not read ${MANIFEST_FILENAME} at ${packageJsonPath}`,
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

/**
 * Parse manifest text into the internal model.
 */
function parseManifest(root: string, packageJsonPath: string, text: string): ProjectManifestData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ProjectManifestError(`${packageJsonPath} is not valid JSON`, 'invalid-json', error);
  }

  if (!isPlainRecord(parsed)) {
    throw new ProjectManifestError(
      `${packageJsonPath} must contain a JSON object`,
      'invalid-shape',
    );
  }

  const dependencies = readStringRecord(parsed, 'dependencies', packageJsonPath);
  const devDependencies = readStringRecord(parsed, 'devDependencies', packageJsonPath);
  const optionalDependencies = readStringRecord(parsed, 'optionalDependencies', packageJsonPath);
  const peerDependencies = readStringRecord(parsed, 'peerDependencies', packageJsonPath);
  const scripts = readStringRecord(parsed, 'scripts', packageJsonPath);
  const name = readName(parsed, packageJsonPath);
  const packageType = readOptionalString(parsed, 'type');

  const manifest: ProjectManifest = {
    root,
    packageJsonPath,
    dependencies,
    devDependencies,
    peerDependencies,
    optionalDependencies,
    declaredDependencyNames: declaredNames([
      dependencies,
      devDependencies,
      optionalDependencies,
      peerDependencies,
    ]),
    scripts,
    packageType,
    selfReference: createPackageSelfReferenceScope(parsed),
  };

  return { manifest: name === undefined ? manifest : { ...manifest, name }, raw: parsed };
}

function readOptionalString(manifest: Record<string, unknown>, key: string): string | undefined {
  const value = manifest[key];

  if (value === undefined) {
    return undefined;
  }

  return typeof value === 'string' ? value : undefined;
}

/**
 * Read the optional `name` field. Its type is validated, but npm package-name rules are not.
 */
function readName(manifest: Record<string, unknown>, packageJsonPath: string): string | undefined {
  const value: unknown = manifest['name'];

  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== 'string') {
    throw new ProjectManifestError(
      `${packageJsonPath} field "name" must be a string when present`,
      'invalid-shape',
    );
  }

  return value;
}

/**
 * Read one manifest section as a string map.
 *
 * A missing section is empty. A present section must be an object whose values are all strings;
 * anything else is an explicit error rather than a silent guess. Keys are package names or script
 * names and are kept verbatim (no package-name validation at this stage).
 */
function readStringRecord(
  manifest: Record<string, unknown>,
  section: string,
  packageJsonPath: string,
): Readonly<Record<string, string>> {
  const value: unknown = manifest[section];

  if (value === undefined) {
    return {};
  }

  if (!isPlainRecord(value)) {
    throw new ProjectManifestError(
      `${packageJsonPath} field "${section}" must be an object of string values`,
      'invalid-shape',
    );
  }

  const entries: [string, string][] = [];

  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') {
      throw new ProjectManifestError(
        `${packageJsonPath} field "${section}" must map every name to a string, but "${key}" is not a string`,
        'invalid-shape',
      );
    }

    entries.push([key, entry]);
  }

  entries.sort(([a], [b]) => compareNames(a, b));

  // Rebuilt from sorted entries so later scanner steps never depend on JSON property order.
  return Object.fromEntries(entries);
}

/**
 * Deterministic union of the dependency names of every supplied section.
 */
function declaredNames(sections: readonly DependencyMap[]): ReadonlySet<string> {
  const names = new Set<string>();

  for (const section of sections) {
    for (const name of Object.keys(section)) {
      names.add(name);
    }
  }

  // Rebuilt from sorted names so iteration is deterministic even when sections overlap.
  return new Set<string>([...names].sort(compareNames));
}

/**
 * A JSON object (not an array, not `null`) whose keys are strings.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Locale-independent lexicographic ordering, so the same manifest always yields the same order.
 */
function compareNames(a: string, b: string): number {
  if (a < b) {
    return -1;
  }

  if (a > b) {
    return 1;
  }

  return 0;
}
