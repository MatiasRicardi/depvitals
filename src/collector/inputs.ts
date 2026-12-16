/** Data-only input selection and fingerprinting shared by the collector and artifact reader. */
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

import { readProjectConfigSnapshot, type ProjectConfig } from '../config/readProjectConfig.js';
import { parseRootTsconfig } from '../config/readRootTsconfig.js';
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
  isTypeScriptDeclaration,
  isTypeScriptSource,
} from '../scanner/sourceFiles.js';
import {
  isPortableEvidencePath,
  isTypeScriptEvidenceOutput,
  typeScriptEvidenceByteLimit,
} from './artifact.js';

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
  readonly project: string;
  readonly manifest: ProjectManifest;
  readonly rawManifest: ProjectManifestData['raw'];
  readonly policy: ProjectConfig;
  readonly rootEntries: readonly string[];
  readonly configBytes: Buffer;
  readonly sources: readonly string[];
  readonly evidenceFiles: ReadonlySet<string>;
  readonly coveredSources: readonly string[];
  readonly coverJavaScript: boolean;
  readonly scopedAliasResolution: boolean;
  readonly fileDigests: ReadonlyMap<string, string>;
  readonly inputSha256: string;
  readonly verifyRoot: () => Promise<void>;
};

export function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function readRegularFile(file: string): Promise<Buffer> {
  if (!(await lstat(file)).isFile() || relative(file, await realpath(file)) !== '') {
    throw new TypeScriptInputError(
      `TypeScript evidence input must be a regular file without symlinks: ${file}`,
    );
  }
  return readFile(file);
}

export async function readCompilerConfig(project: string): Promise<Buffer> {
  try {
    if (!(await readdir(project)).includes(compilerConfigName)) {
      throw new TypeScriptInputError('Missing root tsconfig.json');
    }
    return await readRegularFile(join(project, compilerConfigName));
  } catch (cause) {
    if (!(cause instanceof TypeScriptInputError) && !isFileSystemError(cause)) throw cause;
    throw new TypeScriptInputError('Select a project with a regular root tsconfig.json', { cause });
  }
}

export async function readTypeScriptInputs(
  projectRoot: string,
  inspectSource?: (file: string, bytes: Buffer, packageType: string | undefined) => void,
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
  const { config: policy, rootEntries } = await readProjectConfigSnapshot(project, captureText);
  const configBytes = await readCompilerConfig(project);
  fileDigests.set(join(project, compilerConfigName), sha256(configBytes));
  const rootConfig = parseRootTsconfig(configBytes);
  const scopedAliasResolution = rootConfig.kind === 'usable' && rootConfig.aliases !== undefined;

  const coverJavaScript =
    scopedAliasResolution || (rootConfig.kind === 'usable' && rootConfig.allowJs === true);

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
  const includeJsonInputs = rootConfig.kind === 'usable' && rootConfig.resolveJsonModule === true;
  for (const file of await discoverSourceFiles(project, {
    ignorePaths: policy.ignorePaths,
    includeJsonInputs,
  })) {
    if (file.endsWith('.json')) {
      if (fileDigests.has(file)) continue;
      const bytes = await readRegularFile(file);
      // Keep artifacts visible to the compiler so an import cannot be overwritten.
      if (bytes.length <= typeScriptEvidenceByteLimit && isTypeScriptEvidenceOutput(bytes))
        evidenceFiles.add(file);
      fileDigests.set(file, sha256(bytes));
      continue;
    }
    const typeScript = isTypeScriptSource(file);
    if (!typeScript && !(coverJavaScript && /\.(?:[cm]?js|jsx)$/u.test(file))) continue;
    const owned = await belongsToRoot(dirname(file));
    if (!owned && !coverJavaScript) continue;
    coveredSources.push(file);
    const bytes = await readRegularFile(file);
    fileDigests.set(file, sha256(bytes));
    if (owned && typeScript && !isTypeScriptDeclaration(file)) {
      sources.push(file);
      inspectSource?.(evidencePath(project, file), bytes, manifest.packageType);
    }
  }

  const entries = [...fileDigests]
    .filter(([file]) => !evidenceFiles.has(file))
    .map(([file, digest]) => {
      const path = evidencePath(project, file);
      if (!isPortableEvidencePath(path)) {
        throw new TypeScriptInputError(
          `TypeScript evidence input has a non-portable path: ${path}`,
        );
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
    sources,
    coveredSources,
    evidenceFiles,
    scopedAliasResolution,
    coverJavaScript,
    fileDigests,
    inputSha256: sha256(JSON.stringify(entries)),
    verifyRoot,
  };
}
