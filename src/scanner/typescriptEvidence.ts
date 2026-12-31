/** Explicit, compiler-free validation of portable TypeScript evidence. */
import { constants, lstat, open, realpath } from 'node:fs/promises';
import { relative, resolve } from 'node:path';

import { ProjectConfigError } from '../config/projectConfigError.js';
import {
  decodeText,
  InvalidEvidenceData,
  parseGraphEvidence,
  type GraphEvidence,
  type GraphSpan,
  parseTypeScriptEvidence,
  type TypeScriptEvidence,
  typeScriptEvidenceByteLimit,
} from '../collector/artifact.js';
import {
  isFileSystemError,
  jsonDiskPath,
  localPackage,
  readTypeScriptInputs,
  sha256,
  TypeScriptInputError,
  type TypeScriptInputs,
} from '../collector/inputs.js';
import { evidencePath, type TypeScriptClaim } from '../core/evidence.js';
import {
  collectTypeScriptReferences,
  createSourcePositioner,
  matchesTypeScriptIdentifier,
  ModuleSpecifierError,
} from './moduleSpecifiers.js';
import { ProjectManifestError } from './projectManifest.js';
import { SourceFilesError } from './sourceFiles.js';
import { TypeScriptEvidenceError } from './typescriptEvidenceError.js';

export { parseTypeScriptEvidence, type TypeScriptEvidence } from '../collector/artifact.js';

export type BoundTypeScriptEvidence = {
  readonly artifact: TypeScriptEvidence | GraphEvidence;
  readonly projectInputs: Pick<
    TypeScriptInputs,
    | 'graph'
    | 'manifest'
    | 'rawManifest'
    | 'policy'
    | 'rootEntries'
    | 'configBytes'
    | 'rootBytes'
    | 'typesFile'
    | 'coverJavaScript'
  >;
  readonly verifySource: (file: string, bytes: Buffer) => void;
  readonly verifySourceInventory: (files: ReadonlySet<string>) => Promise<void>;
};

function isProjectError(
  error: unknown,
): error is ProjectConfigError | ProjectManifestError | SourceFilesError {
  return (
    error instanceof ProjectConfigError ||
    error instanceof ProjectManifestError ||
    error instanceof SourceFilesError
  );
}

function rethrowValidationError(path: string, cause: unknown): never {
  // Project readers add context to I/O and JSON errors. Preserve an unexpected cause.
  let underlying = cause;
  while (
    isProjectError(underlying) &&
    underlying.cause !== undefined &&
    !(underlying.code === 'invalid-json' && underlying.cause instanceof SyntaxError)
  ) {
    underlying = underlying.cause;
  }
  if (
    !(underlying instanceof InvalidEvidenceData) &&
    !(underlying instanceof TypeScriptInputError) &&
    !isProjectError(underlying) &&
    !isFileSystemError(underlying)
  ) {
    throw underlying;
  }
  const detail = cause instanceof Error ? cause.message : underlying.message;
  throw new TypeScriptEvidenceError(path, detail, { cause });
}

/** Read only the explicitly requested file and bind its claims to the selected root. */
export async function readTypeScriptEvidence(
  projectRoot: string,
  artifactPath: string,
): Promise<TypeScriptEvidence> {
  const { artifact } = await readBoundTypeScriptEvidence(projectRoot, artifactPath);
  if (artifact.artifactVersion !== 1) throw new InvalidEvidenceData('Unexpected graph evidence');
  return artifact;
}

/** Carry the validated fingerprints forward to the ordinary source scan. */
export async function readBoundTypeScriptEvidence(
  projectRoot: string,
  artifactPath: string,
  memory?: Buffer,
  version: 1 | 2 = 1,
): Promise<BoundTypeScriptEvidence> {
  const path = resolve(artifactPath);
  if (path.includes('\0')) throw new TypeScriptEvidenceError(path, 'invalid artifact path');
  try {
    const graphMode = version === 2;
    const artifact = (graphMode ? parseGraphEvidence : parseTypeScriptEvidence)(
      memory ?? (await readArtifact(jsonDiskPath(path))),
      memory !== undefined,
    );
    const byFile = new Map<string, TypeScriptClaim[]>();
    for (const claim of artifact.claims) {
      const claims = byFile.get(claim.file);
      if (claims === undefined) byFile.set(claim.file, [claim]);
      else claims.push(claim);
    }
    const spansByFile = new Map<string, GraphSpan[]>();
    if (artifact.artifactVersion === 2) {
      for (const span of artifact.spans) {
        const known = spansByFile.get(span.file);
        if (known) known.push(span);
        else spansByFile.set(span.file, [span]);
      }
    }
    let bindingFailure: InvalidEvidenceData | undefined;
    const inputs = await readTypeScriptInputs(
      projectRoot,
      (file, bytes, packageType) => {
        const claims = byFile.get(file);
        const spans = spansByFile.get(file);
        if (claims !== undefined || spans !== undefined) {
          if (bindingFailure === undefined) {
            try {
              bindReferences(file, bytes, packageType, claims ?? [], spans);
            } catch (cause) {
              if (
                !(cause instanceof InvalidEvidenceData) &&
                !(cause instanceof ModuleSpecifierError)
              ) {
                throw cause;
              }
              bindingFailure = new InvalidEvidenceData(
                `could not bind references in ${file}: ${cause.message}`,
                { cause },
              );
            }
          }
          byFile.delete(file);
        }
      },
      undefined,
      memory !== undefined,
      graphMode,
    );
    if (artifact.inputSha256 !== inputs.inputSha256) {
      throw new InvalidEvidenceData(
        'project input fingerprint changed. Regenerate the artifact for this project',
      );
    }
    if (artifact.artifactVersion === 2) {
      const graph = inputs.graph;
      if (
        artifact.config !== graph?.config ||
        JSON.stringify(artifact.projects) !== JSON.stringify(graph.projects) ||
        JSON.stringify(artifact.spans) !== JSON.stringify(graph.spans)
      )
        throw new InvalidEvidenceData('graph or span inventory mismatch');
      const providers = new Map<string, string>();
      const declarations = new Set<string>();
      for (const claim of artifact.claims) {
        if (graph.selected.get(claim.file) !== claim.project)
          throw new InvalidEvidenceData('incorrect claim project');
        let provider = providers.get(claim.owner);
        if (provider === undefined) {
          provider = localPackage(inputs.project, claim.owner)?.root;
          if (provider === undefined)
            throw new InvalidEvidenceData('invalid declaration owner ' + claim.owner);
          providers.set(claim.owner, provider);
        }
        const path = resolve(provider, claim.declaration);
        if (declarations.has(path)) continue;
        if (
          claim.declaration.split('/').includes('node_modules') ||
          !inputs.fileDigests.has(path) ||
          relative(path, await realpath(path)) !== ''
        )
          throw new InvalidEvidenceData('missing or unowned declaration input');
        declarations.add(path);
      }
    }
    if (bindingFailure !== undefined) throw bindingFailure;
    if (byFile.size > 0) {
      throw new InvalidEvidenceData(`ineligible source file ${byFile.keys().next().value ?? ''}`);
    }
    for (const { owner } of artifact.claims) {
      if (!inputs.manifest.declaredDependencyNames.has(owner)) {
        throw new InvalidEvidenceData(`undeclared owner ${owner}`);
      }
    }
    // Re-discover as well as re-hash so additions and removals can invalidate this read.
    // This is an observed consistency check, not an atomic filesystem snapshot.
    const current = await readTypeScriptInputs(
      projectRoot,
      undefined,
      undefined,
      memory !== undefined,
      graphMode,
    );
    await inputs.verifyRoot();
    if (current.inputSha256 !== inputs.inputSha256) {
      throw new InvalidEvidenceData(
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
        ...(inputs.graph ? { graph: inputs.graph } : {}),
        manifest: inputs.manifest,
        rawManifest: inputs.rawManifest,
        policy: inputs.policy,
        rootEntries: inputs.rootEntries,
        configBytes: inputs.configBytes,
        rootBytes: inputs.rootBytes,
        typesFile: inputs.typesFile,
        coverJavaScript: inputs.coverJavaScript,
      },
      verifySource(file, bytes) {
        if (sourceDigests.get(file) !== sha256(bytes)) {
          throw new TypeScriptEvidenceError(
            path,
            `source ${file} changed before analysis. Regenerate the artifact for this project`,
          );
        }
      },
      async verifySourceInventory(files) {
        // Each scanned path has already been matched to its expected digest.
        if (files.size !== sourceDigests.size) {
          throw new TypeScriptEvidenceError(
            path,
            'source inventory changed before analysis. Regenerate the artifact for this project',
          );
        }
        if (memory !== undefined || inputs.includeJsonInputs) {
          try {
            const latest = await readTypeScriptInputs(
              projectRoot,
              undefined,
              undefined,
              memory !== undefined,
              graphMode,
            );
            await inputs.verifyRoot();
            if (latest.inputSha256 !== inputs.inputSha256) {
              throw new InvalidEvidenceData(
                'project inputs changed during analysis. Regenerate the artifact for this project',
              );
            }
          } catch (cause) {
            rethrowValidationError(path, cause);
          }
        }
      },
    };
  } catch (cause) {
    rethrowValidationError(path, cause);
  }
}

async function readArtifact(path: string): Promise<Buffer> {
  const entry = await lstat(path);
  if (!entry.isFile() || relative(path, await realpath(path)) !== '') {
    throw new InvalidEvidenceData('expected a regular artifact file without symlinks');
  }
  if (entry.size > typeScriptEvidenceByteLimit)
    throw new InvalidEvidenceData('artifact exceeds 8 MiB');

  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.dev !== entry.dev || before.ino !== entry.ino) {
      throw new InvalidEvidenceData('artifact changed before reading');
    }
    if (before.size > typeScriptEvidenceByteLimit)
      throw new InvalidEvidenceData('artifact exceeds 8 MiB');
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
      throw new InvalidEvidenceData('artifact changed while reading');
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
  spans?: readonly GraphSpan[],
): void {
  const source = decodeText(bytes);
  const module =
    file.endsWith('.vue') ||
    file.endsWith('.mts') ||
    (!file.endsWith('.cts') && packageType === 'module');
  // Parse each original Vue block on its own. Comments, quotes and other
  // lexical state cannot extend into another block through masked markup.
  const vueBlocks = spans?.map(({ start, end, language }) => ({
    start,
    end,
    references: collectTypeScriptReferences(source.slice(start, end), language === 'tsx', true),
  }));
  const standalone = vueBlocks
    ? undefined
    : collectTypeScriptReferences(source, file.endsWith('.tsx'), module);
  const positionAt = createSourcePositioner(source);
  for (const { reference, specifier, position } of claims) {
    const block = vueBlocks?.find(
      ({ start, end }) => position.offset >= start && position.offset < end,
    );
    const found = block
      ? block.references.get(position.offset - block.start)
      : standalone?.get(position.offset);
    const matches =
      reference === 'symbol'
        ? block
          ? position.offset + specifier.length <= block.end &&
            matchesTypeScriptIdentifier(source, position.offset, specifier)
          : standalone !== undefined && source.startsWith(specifier, position.offset)
        : found?.reference === reference && found.specifier === specifier;
    if (!matches) {
      throw new InvalidEvidenceData(
        `reference does not match source syntax in ${file} at offset ${String(position.offset)}`,
      );
    }
    const { line, column } = positionAt(position.offset);
    if (line !== position.line || column !== position.column) {
      throw new InvalidEvidenceData(
        `incorrect source position in ${file} at offset ${String(position.offset)}`,
      );
    }
  }
}
