/** Data-only input selection and fingerprinting shared by the collector and artifact reader. */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { constants, open, lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { frameworkPolicy } from '../detectors/frameworkPolicy.js';
import {
  prepareGraph,
  graphSnapshot,
  declarationInventory,
  type GraphSnapshot,
} from './graphInputs.js';
import { matchesIgnoredPath } from '../config/ignorePaths.js';
import { InputError } from '../config/inputError.js';
import { readConfigFile } from '../config/readConfigFile.js';
import { readProjectConfigSnapshot, type ProjectConfig } from '../config/readProjectConfig.js';
import { compilerDocument, parseRootTsconfig } from '../config/readRootTsconfig.js';
import { compareStrings, evidencePath } from '../core/evidence.js';
import {
  loadPackageScope,
  loadProjectManifestData,
  type ProjectManifest,
  type ProjectManifestData,
} from '../scanner/projectManifest.js';
import {
  assertReadableRoot,
  discoverSourceFiles,
  sourceDiscoveryDefaults,
  isTypeScriptDeclaration,
  isTypeScriptSource,
} from '../scanner/sourceFiles.js';
import {
  graphCompiler,
  InvalidEvidenceData,
  isPortableEvidencePath,
  isTypeScriptEvidenceOutput,
  typeScriptEvidenceByteLimit,
} from './artifact.js';

type LocalPackage = {
  readonly root: string;
  readonly manifest: Readonly<Record<string, unknown>>;
};

export function isInside(parent: string, path: string): boolean {
  const child = relative(parent, path);
  return child !== '' && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

/** Resolve only npm's flat layout or a package's real location in the local pnpm virtual store. */
export function localPackage(project: string, name: string): LocalPackage | undefined {
  const modules = join(project, 'node_modules');
  try {
    if (!lstatSync(modules).isDirectory()) return undefined;
    const root = realpathSync(join(modules, name));
    const parts = relative(modules, root).split(sep);
    const nameParts = name.split('/');
    const flat = relative(join(modules, name), root) === '';
    const pnpm =
      parts.length === 3 + nameParts.length &&
      parts[0] === '.pnpm' &&
      parts[2] === 'node_modules' &&
      parts.slice(3).join('/') === name;
    if (!isInside(modules, root) || (!flat && !pnpm) || !lstatSync(root).isDirectory()) {
      return undefined;
    }

    const path = join(root, 'package.json');
    if (!lstatSync(path).isFile()) return undefined;
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (
      typeof manifest !== 'object' ||
      manifest === null ||
      !('name' in manifest) ||
      manifest.name !== name
    )
      return undefined;
    return { root, manifest };
  } catch {
    return undefined;
  }
}

export const compilerConfigName = 'tsconfig.json';

export class TypeScriptInputError extends Error {}

export function isFileSystemError(error: unknown): error is NodeJS.ErrnoException {
  return (
    error instanceof Error &&
    'errno' in error &&
    typeof error.errno === 'number' &&
    'syscall' in error &&
    typeof error.syscall === 'string'
  );
}

export type TypeScriptInputs = {
  readonly graph?: GraphSnapshot;
  readonly project: string;
  readonly manifest: ProjectManifest;
  readonly rawManifest: ProjectManifestData['raw'];
  readonly policy: ProjectConfig;
  readonly rootEntries: readonly string[];
  readonly rootBytes: Buffer;
  readonly typesFile: string;
  readonly configBytes: Buffer;
  readonly sources: readonly string[];
  readonly includeJsonInputs: boolean;
  readonly evidenceFiles: ReadonlySet<string>;
  readonly coveredSources: readonly string[];
  readonly coverJavaScript: boolean;
  readonly scopedAliasResolution: boolean;
  readonly fileDigests: ReadonlyMap<string, string>;
  readonly inputSha256: string;
  readonly verifyRoot: () => Promise<void>;
};

// Resolve spelling aliases only for existing regular files. A missing candidate
// or a link must still go through the normal scope and symlink checks.
export function jsonDiskPath(file: string): string {
  if (!file.endsWith('.json') || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return file;
  if (relative(file, realpathSync(file)) !== '') return file;
  const actual = realpathSync.native(file);
  return actual.toLowerCase() === file.toLowerCase() ? actual : file;
}

export function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function assertRegularFile(file: string): Promise<void> {
  if (!(await lstat(file)).isFile() || relative(file, await realpath(file)) !== '') {
    throw new TypeScriptInputError(
      `TypeScript evidence input must be a regular file without symlinks: ${file}`,
    );
  }
}

async function readRegularFile(file: string): Promise<Buffer> {
  await assertRegularFile(file);
  return readFile(file);
}

async function hashJsonInput(file: string): Promise<{ digest: string; artifact: boolean }> {
  await assertRegularFile(file);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash('sha256');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of handle.createReadStream({
      autoClose: false,
    }) as AsyncIterable<Buffer>) {
      hash.update(chunk);
      size += chunk.length;
      if (size <= typeScriptEvidenceByteLimit) chunks.push(chunk);
    }
    return {
      digest: hash.digest('hex'),
      artifact:
        size <= typeScriptEvidenceByteLimit && isTypeScriptEvidenceOutput(Buffer.concat(chunks)),
    };
  } finally {
    await handle.close();
  }
}

export async function readCompilerConfig(project: string): Promise<Buffer> {
  try {
    if (!(await readdir(project)).includes(compilerConfigName)) {
      throw new TypeScriptInputError('Missing root tsconfig.json');
    }
    return await readConfigFile(join(project, compilerConfigName), { canonical: true });
  } catch (cause) {
    if (
      !(cause instanceof TypeScriptInputError) &&
      !(cause instanceof InputError) &&
      !isFileSystemError(cause)
    )
      throw cause;
    throw new TypeScriptInputError('Select a project with a regular root tsconfig.json', { cause });
  }
}

export async function readTypeScriptInputs(
  projectRoot: string,
  inspectSource?: (file: string, bytes: Buffer, packageType: string | undefined) => void,
  output?: string,
  automatic = false,
  graphMode = false,
): Promise<TypeScriptInputs> {
  const requestedRoot = resolve(projectRoot);
  const selected = await assertReadableRoot(requestedRoot);
  const project = await realpath(requestedRoot);
  async function verifyRoot(): Promise<void> {
    const paths =
      relative(requestedRoot, project) === '' ? [requestedRoot] : [project, requestedRoot];
    for (const path of paths) {
      const info = await lstat(path);
      if (!info.isDirectory() || info.dev !== selected.dev || info.ino !== selected.ino) {
        throw new TypeScriptInputError(
          `selected project root changed during TypeScript evidence validation: ${requestedRoot}`,
        );
      }
    }
  }

  // The directory reached by realpath must match the one selected before canonicalization.
  await verifyRoot();
  const fileDigests = new Map<string, string>();

  async function captureText(file: string): Promise<string> {
    const bytes = await readRegularFile(file);
    fileDigests.set(file, sha256(bytes));
    return bytes.toString('utf8');
  }

  const { manifest, raw: rawManifest } = await loadProjectManifestData(project, captureText);
  const { config: originalPolicy, rootEntries } = await readProjectConfigSnapshot(
    project,
    captureText,
  );
  const rootBytes =
    graphMode && !rootEntries.includes(compilerConfigName)
      ? Buffer.from('{}')
      : await readCompilerConfig(project);
  function capture(file: string, bytes: Buffer): void {
    const path = join(project, file);
    const digest = sha256(bytes);
    if (fileDigests.has(path) && fileDigests.get(path) !== digest)
      throw new TypeScriptInputError('Input changed: ' + file);
    fileDigests.set(path, digest);
  }
  const prepared = graphMode
    ? await prepareGraph(manifest, originalPolicy, rootEntries, rootBytes, capture)
    : undefined;
  const policy = prepared
    ? await frameworkPolicy(
        manifest,
        rawManifest,
        originalPolicy,
        prepared.inputs,
        prepared.graph,
        capture,
      )
    : originalPolicy;
  let configBytes = rootBytes;
  let typesFile = compilerConfigName;
  if (rootEntries.includes(compilerConfigName))
    fileDigests.set(join(project, compilerConfigName), sha256(configBytes));
  if (automatic && !graphMode) {
    const config = parseRootTsconfig(rootBytes);
    const base = config.kind === 'usable' ? config.extends : undefined;
    if (typeof base === 'string' && /^\.\/[A-Za-z0-9_.-]+\.json$/u.test(base)) {
      // Siblings share the same origin for relative compiler options.
      const path = join(project, base);
      const bytes = await readRegularFile(path);
      fileDigests.set(path, sha256(bytes));
      const parent = compilerDocument(bytes);
      if (Object.keys(parent).some((key) => key !== 'compilerOptions' && key !== '$schema')) {
        throw new TypeScriptInputError('Local base config supports compilerOptions only');
      }
      const root = compilerDocument(rootBytes);
      delete root['extends'];
      if (!Object.hasOwn(root['compilerOptions'] ?? {}, 'types')) typesFile = base.slice(2);
      root['compilerOptions'] = {
        ...(parent['compilerOptions'] as object),
        ...(root['compilerOptions'] as object),
      };
      configBytes = Buffer.from(JSON.stringify(root));
    }
  }
  const rootConfig = parseRootTsconfig(configBytes);
  const scopedAliasResolution = rootConfig.kind === 'usable' && rootConfig.aliases !== undefined;

  const coverJavaScript =
    graphMode ||
    scopedAliasResolution ||
    (rootConfig.kind === 'usable' && rootConfig.allowJs === true);

  const ownership = new Map([[project, true]]);
  async function belongsToRoot(directory: string): Promise<boolean> {
    const known = ownership.get(directory);
    if (known !== undefined) return known;
    const owned =
      (await loadPackageScope(directory, captureText)) === undefined &&
      (await belongsToRoot(dirname(directory)));
    ownership.set(directory, owned);
    return owned;
  }

  const sources: string[] = [];
  const coveredSources: string[] = [];
  const evidenceFiles = new Set<string>();
  const ownedFiles = new Set<string>();
  const jsonInputs = new Set<string>();
  const components = new Map<string, Buffer>();
  const includeJsonInputs =
    graphMode || (rootConfig.kind === 'usable' && rootConfig.resolveJsonModule === true);
  for (const file of await discoverSourceFiles(project, {
    ignorePaths: policy.ignorePaths,
    includeJsonInputs,
  })) {
    if (file.endsWith('.json')) {
      const { digest, artifact } = await hashJsonInput(file);
      if (fileDigests.has(file) && fileDigests.get(file) !== digest) {
        throw new TypeScriptInputError(`JSON input changed during discovery: ${file}`);
      }
      if (artifact) evidenceFiles.add(file);
      else if (graphMode) jsonInputs.add(file);
      fileDigests.set(file, digest);
      continue;
    }
    const typeScript = isTypeScriptSource(file);
    if (
      !typeScript &&
      !(graphMode && file.endsWith('.vue')) &&
      !(coverJavaScript && /\.(?:[cm]?js|jsx)$/u.test(file))
    )
      continue;
    const owned = await belongsToRoot(dirname(file));
    if (!owned && !coverJavaScript) continue;
    coveredSources.push(file);
    const bytes = await readRegularFile(file);
    capture(evidencePath(project, file), bytes);
    if (graphMode && owned) {
      const name = evidencePath(project, file);
      ownedFiles.add(name);
      if (file.endsWith('.vue')) components.set(name, bytes);
    }
    if (owned && typeScript && !isTypeScriptDeclaration(file)) {
      sources.push(file);
      inspectSource?.(evidencePath(project, file), bytes, manifest.packageType);
    }
  }

  const graph = prepared
    ? await graphSnapshot(project, prepared, ownedFiles, components, async (name) => {
        const file = jsonDiskPath(join(project, name));
        return jsonInputs.has(file) && (await belongsToRoot(dirname(file)))
          ? evidencePath(project, file)
          : undefined;
      })
    : undefined;
  if (graph) {
    for (const component of graph.virtual.values())
      inspectSource?.(component.file, Buffer.from(component.text), manifest.packageType);
    await declarationInventory(project, async (path, link) => {
      fileDigests.set(path, sha256(link ?? (await readRegularFile(path))));
    });
    const installation = localPackage(project, 'typescript');
    if (!installation) throw new InvalidEvidenceData('Unsupported compiler installation');
    const entry = join(installation.root, 'lib', 'typescript.js');
    if (
      !fileDigests.has(join(installation.root, 'package.json')) ||
      installation.manifest['version'] !== graphCompiler.version ||
      sha256(await readRegularFile(entry)) !== graphCompiler.entrySha256
    )
      throw new InvalidEvidenceData('Unverified graph compiler identity');
    fileDigests.set(entry, graphCompiler.entrySha256);
  }
  // Include the destination's future presence so the first in-project write
  // and subsequent reads agree. Never grant the compiler access to a missing file.
  const fingerprintFiles = new Map(fileDigests);
  if (output !== undefined) output = jsonDiskPath(output);
  if (includeJsonInputs && output?.endsWith('.json') && !fileDigests.has(output)) {
    const local = relative(project, output);
    const parts = local.split(sep);
    const { excludedDirectories } = sourceDiscoveryDefaults();
    if (
      !isAbsolute(local) &&
      parts[0] !== '..' &&
      !parts.slice(0, -1).some((part) => excludedDirectories.includes(part)) &&
      !matchesIgnoredPath(parts.join('/'), policy.ignorePaths)
    ) {
      fingerprintFiles.set(output, 'artifact');
    }
  }
  for (const file of evidenceFiles) fingerprintFiles.set(file, 'artifact');
  const entries = [...fingerprintFiles].map(([file, digest]) => {
    const path = evidencePath(project, file);
    if (!isPortableEvidencePath(path)) {
      throw new TypeScriptInputError(`TypeScript evidence input has a non-portable path: ${path}`);
    }
    return [path, digest] as const;
  });
  entries.sort(([left], [right]) => compareStrings(left, right));

  await verifyRoot();
  return {
    project,
    manifest,
    rawManifest,
    policy,
    rootEntries,
    configBytes,
    rootBytes,
    typesFile,
    sources,
    coveredSources,
    includeJsonInputs,
    evidenceFiles,
    scopedAliasResolution,
    coverJavaScript,
    fileDigests,
    ...(graph ? { graph } : {}),
    inputSha256: sha256(
      JSON.stringify(graph ? [2, graphCompiler, graph.projects, graph.spans, entries] : entries),
    ),
    verifyRoot,
  };
}
