/** Internal per-invocation inputs. No global cache or atomic filesystem snapshot is implied. */
import { frameworkPolicy } from '../detectors/frameworkPolicy.js';
import { readdir } from 'node:fs/promises';
import { selectFrameworkInputs, type FrameworkInputs } from '../config/frameworkInputs.js';
import { readProjectConfigSnapshot, type ProjectConfig } from '../config/readProjectConfig.js';
import { parseRootTsconfig, readRootTsconfigSnapshot } from '../config/readRootTsconfig.js';
import {
  collectEslintConfigUsage,
  legacyEslintPrecedenceFromEntries,
  selectedLegacyModule,
  type LegacyEslintPrecedence,
} from '../detectors/eslintManifestConfig.js';
import {
  collectEslintRcJsonUsageForManifest,
  collectLegacyModule,
  EslintRcJsonError,
} from '../detectors/eslintRcJsonConfig.js';
import {
  collectJestConfigUsage,
  hasRootJestConfigEntries,
} from '../detectors/jestManifestConfig.js';
import {
  collectTypescriptConfigUsage,
  collectTypescriptTypeUsage,
} from '../detectors/typescriptConfig.js';
import { readTypeScriptGraph, type TypeScriptGraph } from '../config/typescriptGraph.js';
import { loadProjectManifestData, type ProjectManifest } from '../scanner/projectManifest.js';
import { collectNodemonExecUsage } from '../scanner/scriptUsage.js';
import type { BoundTypeScriptEvidence } from '../scanner/typescriptEvidence.js';
import { compareEvidence, compareStrings, type ConfigOccurrence } from './evidence.js';

export type ScanContext = {
  readonly manifest: ProjectManifest;
  readonly rawManifest: Readonly<Record<string, unknown>>;
  readonly config: ProjectConfig;
  readonly frameworkInputs: FrameworkInputs;
  readonly typescriptGraph: TypeScriptGraph;
  readonly rootEntries: readonly string[];
  readonly eslintPrecedence: LegacyEslintPrecedence;
  readonly jestConfigBarrier: boolean;
  readonly tsconfigSkipped: boolean;
  readonly configEvidence: readonly ConfigOccurrence[];
  readonly typescriptEvidence?: BoundTypeScriptEvidence;
};

/** Validate root/manifest, then strict policy, then collect only the selected detector sources. */
export async function createScanContext(
  projectRoot: string,
  options: {
    readonly typescriptEvidencePath?: string;
    readonly memory?: Buffer;
    readonly artifactVersion?: 1 | 2;
  } = {},
): Promise<ScanContext> {
  const typescriptEvidence =
    options.typescriptEvidencePath === undefined && options.memory === undefined
      ? undefined
      : await (
          await import('../scanner/typescriptEvidence.js')
        ).readBoundTypeScriptEvidence(
          projectRoot,
          options.typescriptEvidencePath ?? projectRoot,
          options.memory,
          options.artifactVersion,
        );
  const bound = typescriptEvidence?.projectInputs;
  const { manifest, raw } =
    bound === undefined
      ? await loadProjectManifestData(projectRoot)
      : { manifest: bound.manifest, raw: bound.rawManifest };
  const { config, rootEntries } =
    bound === undefined
      ? await readProjectConfigSnapshot(manifest.root)
      : { config: bound.policy, rootEntries: bound.rootEntries };
  let eslintEntries = rootEntries;
  const jestConfigBarrier = hasRootJestConfigEntries(rootEntries);
  const configEvidence: ConfigOccurrence[] = [];
  for (let attempt = 0; ; attempt++) {
    const legacyModule = selectedLegacyModule(eslintEntries);
    if (!legacyModule) break;
    const facts = await collectLegacyModule(manifest, legacyModule);
    if (facts !== undefined) {
      configEvidence.push(...facts);
      break;
    }
    if (attempt > 0)
      throw new EslintRcJsonError(
        'ESLint configuration changed repeatedly during discovery',
        'unreadable',
      );
    eslintEntries = await readdir(manifest.root);
  }
  const eslintPrecedence = legacyEslintPrecedenceFromEntries(eslintEntries);
  if (!eslintPrecedence.hardBarrier) {
    if (eslintPrecedence.legacyRcJsonEntryName !== undefined) {
      const occurrences = await collectEslintRcJsonUsageForManifest(manifest, eslintPrecedence);
      for (const occurrence of occurrences) configEvidence.push(occurrence);
    } else if (!eslintPrecedence.legacyRcByName) {
      const occurrences = collectEslintConfigUsage(
        raw['eslintConfig'],
        manifest.declaredDependencyNames,
      );
      for (const occurrence of occurrences) configEvidence.push(occurrence);
    }
  }
  if (!jestConfigBarrier) {
    const occurrences = collectJestConfigUsage(raw['jest'], manifest.declaredDependencyNames);
    for (const occurrence of occurrences) configEvidence.push(occurrence);
  }
  const snapshot =
    bound === undefined
      ? await readRootTsconfigSnapshot(manifest.root, rootEntries)
      : { config: parseRootTsconfig(bound.rootBytes), bytes: bound.rootBytes };
  const tsconfig = snapshot.config;
  const frameworkInputs =
    bound?.graph?.inputs ?? (await selectFrameworkInputs(manifest, config, rootEntries, snapshot));
  const typescriptGraph =
    bound?.graph?.graph ??
    (await readTypeScriptGraph(frameworkInputs, rootEntries, config.ignorePaths));
  const primary = bound?.graph?.configs.get('tsconfig.json');
  const origin = primary?.origins.get('types');
  const typesConfig =
    primary && origin
      ? parseRootTsconfig(Buffer.from(JSON.stringify({ compilerOptions: primary.options })))
      : bound && bound.configBytes !== bound.rootBytes
        ? parseRootTsconfig(bound.configBytes)
        : tsconfig;
  const declaredNames = manifest.declaredDependencyNames;
  configEvidence.push(
    ...collectNodemonExecUsage(manifest.scripts, raw['nodemonConfig'], rootEntries, declaredNames),
  );
  for (const occurrence of collectTypescriptConfigUsage(tsconfig, declaredNames)) {
    configEvidence.push(occurrence);
  }
  for (const occurrence of collectTypescriptTypeUsage(
    typesConfig,
    declaredNames,
    origin ?? bound?.typesFile,
  )) {
    configEvidence.push(occurrence);
  }
  configEvidence.sort(
    (a, b) =>
      compareStrings(a.packageName, b.packageName) || compareEvidence(a.evidence, b.evidence),
  );
  return {
    manifest,
    rawManifest: raw,
    config: bound
      ? config
      : await frameworkPolicy(manifest, raw, config, frameworkInputs, typescriptGraph),
    rootEntries,
    frameworkInputs,
    typescriptGraph,
    eslintPrecedence,
    jestConfigBarrier,
    tsconfigSkipped: tsconfig.kind === 'skipped',
    configEvidence,
    ...(typescriptEvidence === undefined ? {} : { typescriptEvidence }),
  };
}
