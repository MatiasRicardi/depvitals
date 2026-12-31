/**
 * Dependency analysis.
 *
 * This module combines the outputs of the manifest loader, source discovery, module-specifier
 * extraction, package-specifier classification and script-usage detection into the first real
 * dependency-analysis engine.
 *
 * It answers exactly three questions about a single Node.js project:
 * - which `dependencies` are never referenced (neither by source files nor by `package.json`
 *   scripts)?
 * - which `devDependencies` are never referenced?
 * - which external packages are referenced by source files but are not declared anywhere?
 *
 * It deliberately does not:
 * - decide whether a dependency is misplaced, a misconfigured peer/optional, or a scoped
 *   dependency (that belongs to later releases);
 * - resolve specifiers against `node_modules`, `package.json#imports` or bundler aliases;
 * - render terminal output, JSON, evidence or confidence (that belongs to later steps);
 * - execute or import any analyzed source, run package scripts, or mutate the analyzed project;
 * - consult the network or the npm registry.
 *
 * The pipeline is intentionally sequential and single-pass: each discovered source file is read
 * once and parsed once. No concurrency pool, cache or index is introduced before a measured need
 * appears.
 *
 * Usage/missing formulas (`usedNames` is the union of source-external package roots, script-used
 * package names and validated configuration-only package names; `declaredDependencyNames` is the
 * union of every declared dependency section):
 *
 * ```text
 * sourceUsedNames = external package roots extracted from source files
 * scriptUsedNames = findPackageScriptUsage(scripts, dependencies ∪ devDependencies)
 * configUsedNames = validated configuration-only names handed to the analyzer (empty for now)
 * usedNames       = sourceUsedNames ∪ scriptUsedNames ∪ configUsedNames
 * unusedDependencies    = dependencies    − usedNames − informational
 * unusedDevDependencies = devDependencies − usedNames − informational
 * missingDependencies   = sourceUsedNames − declaredDependencyNames
 * ```
 *
 * The evidence sources are deliberately asymmetric:
 * - source imports and requires may contribute to `missingDependencies`;
 * - package scripts and validated static tool configuration may only suppress an unused finding and
 *   can never create a missing finding, because a command or configuration string is not evidence
 *   that source code references the package.
 *
 * Peer/optional declarations suppress false missing results through `declaredDependencyNames`.
 */

import { lstat, readFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';

import {
  loadPackageScope,
  loadProjectManifest,
  type PackageScopeMetadata,
  type ProjectManifest,
} from '../scanner/projectManifest.js';
import {
  vueComponentProvider,
  skippedVueComponentMayShadow,
  vueComponentEvidence,
  generatedVueComponents,
} from '../detectors/vueComponents.js';
import {
  generatedVueAutoImports,
  vueApiEvidence,
  vueApiScriptEvidence,
  vueApisDisabled,
  vueAutoImports,
} from '../detectors/vueAutoImports.js';
import { createVueTemplateCollector, type VueTemplateOccurrence } from '../scanner/vueTemplate.js';
import { vueJsxEnabled } from '../config/frameworkInputs.js';
import { AngularAssets } from '../detectors/angularAssets.js';
import { angularBuilderEvidence, eligibleAngularTargets } from '../config/angularTargets.js';
import { nextRoutes } from '../detectors/nextProject.js';
import { jsxRuntimeEvidence } from '../detectors/jsxRuntime.js';
import { LegacyTooling, type LegacyHint, type LegacyNotice } from '../detectors/legacyTooling.js';
import {
  discoverSourceFiles,
  isHtmlFile,
  isSupportedFile,
  isTypeScriptSource,
} from '../scanner/sourceFiles.js';
import {
  type Token,
  collectModuleSpecifiers,
  createSourcePositioner,
  ModuleSpecifierError,
  hasJsxTagHint,
  type PositionedModuleSpecifierOccurrence,
} from '../scanner/moduleSpecifiers.js';
import { classifyPackageSpecifier, isPackageSelfReference } from '../scanner/packageSpecifier.js';
import { createTypeScriptSourceResolver } from '../scanner/typescriptAliases.js';
import { collectPackageScriptUsage } from '../scanner/scriptUsage.js';
import {
  collectVueScriptSpans,
  VueScriptError,
  type VueScriptSpan,
} from '../scanner/vueScriptSpans.js';
import { isExactPackageRoot } from '../config/ignoreDependencies.js';
import { AnalysisError } from './analysisError.js';
import type { ScanContext } from './scanContext.js';
import {
  declarationGroupsFor,
  evidencePath,
  FINDING_CATEGORIES,
  sortedUniqueEvidence,
  type Evidence,
  type FrameworkEvidence,
  type FindingCategory,
  type PackageFact,
  type PackageStatus,
} from './evidence.js';

/**
 * The structured outcome of a dependency analysis.
 *
 * Every package-name list is sorted alphabetically and contains no duplicates. The result carries
 * only the facts needed by the `v0.1.0` report: the project root and the three unused/missing
 * categories. Confidence, explanations, evidence, severity and JSON schema version are deliberately
 * absent: they are future roadmap concepts.
 */
export type AnalysisResult = {
  /** Absolute, normalized project root (from the manifest). */
  projectRoot: string;
  /** Unused `dependencies`, sorted alphabetically. */
  unusedDependencies: readonly string[];
  /** Unused `devDependencies`, sorted alphabetically. */
  unusedDevDependencies: readonly string[];
  /** External packages referenced by source but not declared anywhere, sorted alphabetically. */
  missingDependencies: readonly string[];
};

/** Internal categories before or after dependency policy; no additional finding kind. */
export type AnalysisFindings = Pick<
  AnalysisResult,
  'unusedDependencies' | 'unusedDevDependencies' | 'missingDependencies'
>;

/** Scope observations from a completed scan, independent of findings and exclusion policy. */
export type ScanDiagnostics = {
  readonly sourceFilesScanned: number;
  readonly nestedPackageSourceFiles: number;
  readonly notices: readonly (
    | 'no-supported-sources'
    | 'nested-package-inputs'
    | 'workspace-declared'
    | 'tsconfig-skipped'
    | LegacyNotice
  )[];
};

/** Complete internal scan facts. Presentation projects explicit fields instead of serializing this object. */
type TypeScriptResolution = Omit<
  NonNullable<ScanContext['typescriptEvidence']>['artifact'],
  'claims'
>;

export type DetailedAnalysisResult = {
  readonly projectRoot: string;
  readonly manifest: ProjectManifest;
  readonly config: ScanContext['config'];
  readonly underlyingFindings: AnalysisFindings;
  readonly findings: AnalysisFindings;
  readonly packages: readonly PackageFact[];
  readonly diagnostics?: ScanDiagnostics;
  readonly legacyHints?: readonly LegacyHint[];
  readonly typescriptResolution?: TypeScriptResolution;
};

/**
 * Internal handoff for package names recognized by a validated static configuration reader.
 *
 * This is deliberately not the future public `why` evidence model: it carries no location, kind, or
 * explanation, and it is never rendered or exposed. A configuration reader hands the package names it
 * recognized to the analyzer through this set; only {@link analyzeProject} turns them into final
 * unused/missing categories, so no configuration reader may edit report arrays directly.
 *
 * The analyzer validates every entry with {@link classifyPackageSpecifier} before using it, so
 * arbitrary configuration text can never be treated as a package name. Accepted entries are collapsed
 * to their package root and deduplicated case-sensitively, matching package-specifier classification
 * (names are compared case-sensitively throughout DepVitals).
 *
 * The set may only suppress unused findings; it is never merged into the source-derived names that
 * produce missing findings.
 */
export type ConfigUsageHints = ReadonlySet<string>;

/**
 * Optional inputs for {@link analyzeProject}.
 */
export type AnalysisOptions = {
  /**
   * Validated configuration-only package names, see {@link ConfigUsageHints}.
   *
   * Omitted or empty is the default, which is the state of the released product: no configuration
   * rule is active yet, so the default keeps every report byte-for-byte identical.
   */
  readonly configUsedNames?: ConfigUsageHints | undefined;
  /** Validated, normalized literal paths excluded from source discovery only; omitted is empty. */
  readonly ignorePaths?: readonly string[] | undefined;
  /** Validated exact package roots omitted from final findings only; never usage evidence. */
  readonly ignoreDependencies?: readonly string[] | undefined;
};

export { AnalysisError, type AnalysisErrorCode } from './analysisError.js';

/**
 * Analyze the single project rooted at `projectRoot` and return the structured unused/missing result.
 *
 * The supplied root is resolved to an absolute path; `process.cwd()` is never changed and the target
 * project is never written to.
 *
 * @param projectRoot - Directory to analyze.
 * @param options - Optional static tool hints and validated source exclusions; omitted inputs change nothing.
 * @throws {AnalysisError} when a discovered source file cannot be read or cannot be safely analyzed.
 * @throws {ProjectManifestError} when the manifest is missing, unreadable, invalid or malformed.
 * @throws {SourceFilesError} when the root is missing, is not a directory, or cannot be read.
 */
export async function analyzeProject(
  projectRoot: string,
  options: AnalysisOptions = {},
): Promise<AnalysisResult> {
  const manifest = await loadProjectManifest(projectRoot);
  const usage = await collectUsage(manifest, options.ignorePaths);
  // Legacy names-only hints keep their finding semantics without creating fictional provenance.
  const used = unionNames([
    [...usage.usedNames],
    [...usage.informational.keys()],
    [...normalizeConfigHints(options.configUsedNames)],
  ]);
  const underlying = classifyFindings(manifest, usage.sourceUsedNames, used);
  return legacyResult(
    manifest.root,
    applyDependencyPolicy(underlying, new Set(options.ignoreDependencies ?? [])),
  );
}

/** Keep the small CLI/legacy result projection while collecting the same complete scan facts. */
export async function analyzeProjectWithContext(context: ScanContext): Promise<AnalysisResult> {
  return projectAnalysisResult(await analyzeProjectDetailed(context));
}

/** Detailed analysis accepts eligible typed facts only, never the legacy names-only hint seam. */
export async function analyzeProjectDetailed(
  context: ScanContext,
  options: {
    readonly diagnostics?: boolean;
    readonly frameworkEvidence?: readonly FrameworkEvidence[];
  } = {},
): Promise<DetailedAnalysisResult> {
  const { manifest, config, typescriptEvidence } = context;
  const ignored = new Set(config.ignoreDependencies);
  const usage = await collectUsage(
    manifest,
    config.ignorePaths,
    context.configEvidence,
    typescriptEvidence,
    context.typescriptGraph,
    options.frameworkEvidence,
    context.frameworkInputs,
    context.rootEntries,
  );
  const artifact = typescriptEvidence?.artifact;
  const underlyingFindings = classifyFindings(
    manifest,
    usage.sourceUsedNames,
    new Set([...usage.usedNames, ...usage.informational.keys()]),
  );
  const findings = applyDependencyPolicy(underlyingFindings, ignored);
  return {
    projectRoot: manifest.root,
    manifest,
    config,
    underlyingFindings,
    findings,
    ...(usage.legacyHints.length ? { legacyHints: usage.legacyHints } : {}),
    packages: packageFacts(
      manifest,
      usage.evidence,
      usage.informational,
      ignored,
      underlyingFindings,
      findings,
    ),
    ...(artifact === undefined
      ? {}
      : {
          typescriptResolution: {
            artifactVersion: artifact.artifactVersion,
            compiler: artifact.compiler,
            config: artifact.config,
            inputSha256: artifact.inputSha256,
          },
        }),
    ...(options.diagnostics
      ? {
          diagnostics: scanDiagnostics(
            usage,
            context.rawManifest['workspaces'],
            context.tsconfigSkipped,
            context.rootEntries,
          ),
        }
      : {}),
  };
}

/** Optional workspace metadata is descriptive and never expands the scan inventory. */
function scanDiagnostics(
  usage: CollectedUsage,
  workspaces: unknown,
  tsconfigSkipped: boolean,
  rootEntries: readonly string[],
): ScanDiagnostics {
  const patterns: unknown =
    typeof workspaces === 'object' && workspaces !== null && !Array.isArray(workspaces)
      ? (workspaces as Record<string, unknown>)['packages']
      : workspaces;
  const workspaceDeclared =
    Array.isArray(patterns) &&
    patterns.length > 0 &&
    patterns.every((pattern: unknown) => typeof pattern === 'string' && pattern.trim().length > 0);
  const notices: ScanDiagnostics['notices'][number][] = [];
  if (usage.sourceFilesScanned === 0) notices.push('no-supported-sources');
  if (usage.nestedPackageSourceFiles > 0) notices.push('nested-package-inputs');
  if (workspaceDeclared) notices.push('workspace-declared');
  if (tsconfigSkipped) notices.push('tsconfig-skipped');
  if (rootEntries.includes('bower.json') || rootEntries.includes('bower_components'))
    notices.push('bower-project');
  notices.push(...usage.legacyNotices);
  return {
    sourceFilesScanned: usage.sourceFilesScanned,
    nestedPackageSourceFiles: usage.nestedPackageSourceFiles,
    notices,
  };
}

/** Pure legacy projection; no collection, reclassification or input reads. */
export function projectAnalysisResult(result: DetailedAnalysisResult): AnalysisResult {
  return legacyResult(result.projectRoot, result.findings);
}

/** Internal package-local outcome; effective scan policy remains available to later reporters. */
export type PackageExplanation = {
  readonly projectRoot: string;
  readonly config: DetailedAnalysisResult['config'];
  readonly findings: AnalysisFindings;
  readonly counts: Readonly<Record<FindingCategory, number>>;
  readonly packages: readonly [PackageFact];
  readonly query: { readonly packageName: string; readonly known: boolean };
  readonly exitCode: 0 | 1;
  readonly legacyHints?: readonly LegacyHint[];
  readonly typescriptResolution?: TypeScriptResolution;
};

/** Project only completed scan facts. This function performs no collection or resolution. */
export function projectPackageExplanation(
  result: DetailedAnalysisResult,
  packageName: string,
): PackageExplanation {
  if (!isExactPackageRoot(packageName)) {
    throw new TypeError(
      'Invalid value for --explain: expected an exact package root (name or @scope/name), at most 214 characters.',
    );
  }
  const selected = result.packages.find((pkg) => pkg.name === packageName);
  const known = selected !== undefined;
  const pkg: PackageFact = selected ?? {
    name: packageName,
    status: 'unknown',
    declaredIn: [],
    excluded: false,
    underlyingFindings: [],
    findings: [],
    evidence: [],
  };
  const findings: AnalysisFindings = {
    unusedDependencies: result.findings.unusedDependencies.filter((name) => name === packageName),
    unusedDevDependencies: result.findings.unusedDevDependencies.filter(
      (name) => name === packageName,
    ),
    missingDependencies: result.findings.missingDependencies.filter((name) => name === packageName),
  };
  const counts = {
    unusedDependencies: findings.unusedDependencies.length,
    unusedDevDependencies: findings.unusedDevDependencies.length,
    missingDependencies: findings.missingDependencies.length,
  };
  return {
    projectRoot: result.projectRoot,
    config: result.config,
    findings,
    counts,
    ...(result.legacyHints
      ? { legacyHints: result.legacyHints.filter((h) => h.packageName === packageName) }
      : {}),
    packages: [pkg],
    query: { packageName, known },
    ...(result.typescriptResolution === undefined
      ? {}
      : { typescriptResolution: result.typescriptResolution }),
    exitCode: !known || Object.values(counts).some((count) => count > 0) ? 1 : 0,
  };
}

type OwnedPackageScope = PackageScopeMetadata & { readonly nested: boolean };

function stylePackages(language: string): string[] {
  switch (language) {
    case 'sass':
    case 'scss':
      return ['sass', 'sass-embedded'];
    case 'less':
      return ['less'];
    case 'styl':
    case 'stylus':
      return ['stylus'];
    default:
      return [];
  }
}

type InformationalStatus = 'externally-used' | 'needs-review';

type CollectedUsage = {
  readonly informational: ReadonlyMap<string, InformationalStatus>;
  readonly legacyHints: readonly LegacyHint[];
  readonly legacyNotices: readonly LegacyNotice[];
  readonly sourceFilesScanned: number;
  readonly nestedPackageSourceFiles: number;
  readonly sourceUsedNames: ReadonlySet<string>;
  readonly usedNames: ReadonlySet<string>;
  readonly evidence: ReadonlyMap<string, readonly Evidence[]>;
};

async function collectUsage(
  manifest: ProjectManifest,
  ignorePaths: AnalysisOptions['ignorePaths'],
  configFacts: ScanContext['configEvidence'] = [],
  typescriptEvidence?: ScanContext['typescriptEvidence'],
  graph?: ScanContext['typescriptGraph'],
  frameworkEvidence: readonly FrameworkEvidence[] = [],
  inputs?: ScanContext['frameworkInputs'],
  rootEntries: readonly string[] = [],
): Promise<CollectedUsage> {
  const evidence = new Map<string, Evidence[]>();
  const add = (name: string, fact: Evidence): void => {
    const facts = evidence.get(name);
    if (facts === undefined) evidence.set(name, [fact]);
    else facts.push(fact);
  };
  const pendingUmd: { file: string; occurrence: PositionedModuleSpecifierOccurrence }[] = [];
  const legacy = new LegacyTooling(manifest.declaredDependencyNames);
  const isData = (file: string): boolean => isHtmlFile(file) || /\.ya?ml$/u.test(file);
  const next = inputs ? nextRoutes(manifest, inputs) : undefined;
  let skippedLocalButton = false;
  const sourceFiles = await discoverSourceFiles(manifest.root, {
    includeToolInputs: true,
    onRootDirectory: (name) => next?.rootDirectory(name),
    onSkippedPath: (path, isDirectory) => {
      if (inputs && skippedVueComponentMayShadow(path, isDirectory)) skippedLocalButton = true;
    },
    ignorePaths,
  });

  // External package roots referenced by source files, collapsed to their package root.
  const sourceUsedNames = new Set<string>();
  const verifiedSourcePaths = typescriptEvidence === undefined ? undefined : new Set<string>();
  // Seed the selected root so scope lookup never consults a parent outside the scan.
  const scopeByDirectory = new Map<string, OwnedPackageScope>([
    [
      manifest.root,
      { packageType: manifest.packageType, selfReference: manifest.selfReference, nested: false },
    ],
  ]);

  const provider =
    inputs && vueComponentProvider(manifest, inputs, sourceFiles, skippedLocalButton);
  const apis = inputs && vueAutoImports(manifest, inputs);
  const generated = new Set<string>();
  const plugin = inputs?.selected.find((input) => input.family === 'vite')?.reactPlugin;
  let angular: FrameworkEvidence[] = [];
  let assets: AngularAssets | undefined;
  let resolveSource: ReturnType<typeof createTypeScriptSourceResolver> | undefined;
  const vueJsx =
    inputs && typescriptEvidence?.artifact.artifactVersion !== 1 && vueJsxEnabled(inputs);
  // Vue eligibility is checked later. Only inspect manifest presence for alias ownership.
  const vueOwnership = new Map([[manifest.root, true]]);
  async function ownsComponent(directory: string): Promise<boolean> {
    const known = vueOwnership.get(directory);
    if (known !== undefined) return known;
    const boundary = await lstat(join(directory, 'package.json')).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    });
    const owned = !boundary && (await ownsComponent(dirname(directory)));
    vueOwnership.set(directory, owned);
    return owned;
  }
  if (graph?.projects.length) {
    const inventory = new Map<string, boolean>();
    for (const file of sourceFiles) {
      if (!isSupportedFile(file)) continue;
      const owned =
        extname(file) === '.vue'
          ? await ownsComponent(dirname(file))
          : !(await packageScopeForDirectory(dirname(file), scopeByDirectory)).nested;
      inventory.set(evidencePath(manifest.root, file), owned);
    }
    const targets = eligibleAngularTargets(graph, inventory);
    angular = angularBuilderEvidence(targets, manifest.declaredDependencyNames);
    if (targets.length)
      assets = new AngularAssets(targets, manifest, inventory, rootEntries, ignorePaths ?? []);
    resolveSource = createTypeScriptSourceResolver(graph, manifest, inventory);
  }

  let sourceFilesScanned = 0;
  let nestedPackageSourceFiles = 0;
  for (const file of sourceFiles) {
    const directory = dirname(file);
    const isVue = extname(file) === '.vue';
    // Vue eligibility is independent of package type. Inert components do not select a manifest.
    const nodeScope = isVue
      ? undefined
      : await packageScopeForDirectory(directory, scopeByDirectory);
    const relativeFile = evidencePath(manifest.root, file);
    if (relativeFile === 'bower.json' || isData(file)) {
      if (!nodeScope?.nested)
        legacy.readData(relativeFile, (await readContents(file)).toString('utf8'));
      continue;
    }
    const verifySource =
      typescriptEvidence !== undefined &&
      ((nodeScope?.nested === false && isTypeScriptSource(relativeFile)) ||
        (typescriptEvidence.projectInputs.coverJavaScript &&
          (!isVue || typescriptEvidence.artifact.artifactVersion === 2) &&
          isSupportedFile(file)))
        ? (bytes: Buffer): void => {
            typescriptEvidence.verifySource(relativeFile, bytes);
            verifiedSourcePaths?.add(relativeFile);
          }
        : undefined;
    const styles: { language: string; pointer: string }[] = [];
    const vitePlugin = /\.[jt]sx$/u.test(relativeFile) ? plugin : undefined;
    let jsx: { source: string; offsets: readonly number[] } | undefined;
    const inspect =
      nodeScope?.nested === false
        ? (next?.inspector(relativeFile) ?? legacy.inspector(relativeFile))
        : undefined;
    const component = assets?.inspector(relativeFile);
    const ownsSfc = isVue && (provider || apis?.sfc) ? await ownsComponent(directory) : false;
    const inspectTemplate =
      ownsSfc && (provider || apis?.template)
        ? (
            items: readonly VueTemplateOccurrence[],
            componentsDisabled: boolean,
            apisDisabled: boolean,
          ): boolean => {
            const facts =
              provider && !componentsDisabled
                ? vueComponentEvidence(relativeFile, provider, items)
                : [];
            if (apis?.template && !apisDisabled)
              facts.push(
                ...vueApiEvidence(
                  relativeFile,
                  apis.bindings,
                  items.filter((item) => item.kind === 'identifier' && item.name === item.selector),
                ),
              );
            for (const fact of facts) add(fact.owner, fact);
            return facts.length > 0;
          }
        : undefined;
    const inspectApis =
      apis &&
      (isVue
        ? ownsSfc && apis.sfc
        : nodeScope?.nested === false &&
          relativeFile !== apis.configFile &&
          /\.[jt]sx?$/u.test(relativeFile) &&
          !relativeFile.endsWith('.d.ts'))
        ? (source: string, spans?: readonly VueScriptSpan[]): void => {
            for (const fact of vueApiScriptEvidence(relativeFile, source, apis.bindings, spans, {
              oxc: isVue ? apis.sfcOxc : apis.oxc,
              vueJsx: !!vueJsx,
            }))
              add(fact.owner, fact);
          }
        : undefined;
    const occurrences = await readAndExtract(
      file,
      nodeScope?.packageType,
      isVue,
      !!(
        vueJsx &&
        (!isVue ||
          ((await ownsComponent(directory)) &&
            (!typescriptEvidence || resolveSource?.(relativeFile).selected)))
      ),
      verifySource,
      (language, index) => styles.push({ language, pointer: '/style/' + String(index) + '/lang' }),
      component
        ? (tokens, source, openings) => {
            inspect?.(tokens, source, openings);
            component(tokens, source);
          }
        : inspect,
      nodeScope?.nested === false && (resolveSource || vitePlugin)
        ? (source, offsets) => {
            jsx = { source, offsets };
          }
        : undefined,
      inspectTemplate,
      relativeFile.endsWith('.d.ts')
        ? (source) => {
            if (!generatedVueComponents(source) && !generatedVueAutoImports(source)) return false;
            generated.add(relativeFile);
            return true;
          }
        : undefined,
      inspectApis,
    );
    for (const item of occurrences ?? []) {
      if (item.reference === 'vue-script-src') continue;
      const path = item.specifier.split(/[?#]/u, 1)[0] ?? '';
      const lang = /\.(scss|sass|less|stylus|styl)$/u.exec(path)?.[1];
      if (
        lang &&
        item.kind !== 'jsdoc-import' &&
        !/[?&](?:raw|url)(?:[&#]|$)/u.test(item.specifier)
      )
        styles.push({ language: lang, pointer: '/import/' + String(item.position.offset) });
    }
    if (styles.length && manifest.declaredDependencyNames.has('vite')) {
      const styleScope = nodeScope ?? (await packageScopeForDirectory(directory, scopeByDirectory));
      if (!styleScope.nested) {
        for (const { language, pointer } of styles) {
          const candidates = stylePackages(language).filter((name) =>
            manifest.declaredDependencyNames.has(name),
          );
          const owner = candidates[0];
          if (owner && candidates.length === 1)
            add(owner, {
              kind: 'config',
              detector: 'style',
              file: relativeFile,
              pointer,
              value: language,
            });
        }
      }
    }
    if (occurrences === undefined) continue;
    const scope = nodeScope ?? (await packageScopeForDirectory(directory, scopeByDirectory));
    sourceFilesScanned += 1;
    if (scope.nested) nestedPackageSourceFiles += 1;

    const sourceContext =
      !scope.nested && (occurrences.length || jsx) ? resolveSource?.(relativeFile) : undefined;
    if (sourceContext) assets?.recordImports(relativeFile, occurrences, sourceContext.candidates);
    if (jsx) {
      for (const fact of jsxRuntimeEvidence(
        relativeFile,
        jsx.source,
        jsx.offsets,
        sourceContext,
        manifest.declaredDependencyNames,
        vitePlugin,
      ))
        add(fact.owner, fact);
    }
    for (const occurrence of occurrences) {
      const specifier = occurrence.specifier;
      if (isPackageSelfReference(specifier, scope.selfReference)) continue;
      const classified = classifyPackageSpecifier(specifier);

      if (classified.kind === 'external') {
        if (sourceContext?.resolve(specifier, occurrence.kind).kind === 'local') continue;
        if (
          !scope.nested &&
          specifier === 'primevue/chart' &&
          occurrence.kind !== 'jsdoc-import' &&
          (manifest.optionalDependencies['primevue'] ??
            manifest.dependencies['primevue'] ??
            manifest.devDependencies['primevue']) === '3.25.0' &&
          manifest.declaredDependencyNames.has('chart.js')
        ) {
          add('chart.js', {
            kind: 'config',
            detector: 'primevue',
            file: relativeFile,
            pointer: '/import/' + String(occurrence.position.offset),
            value: specifier,
          });
        }
        if (
          occurrence.kind === 'require' &&
          specifier === classified.packageName &&
          legacy.isUmd(relativeFile, occurrence.position.offset)
        ) {
          pendingUmd.push({ file: relativeFile, occurrence });
          continue;
        }
        sourceUsedNames.add(classified.packageName);
        add(classified.packageName, {
          kind: 'source',
          file: relativeFile,
          reference: occurrence.reference ?? occurrence.kind,
          specifier,
          position: occurrence.position,
        });
      }
    }
  }

  // Script usage is only meaningful for the packages that may be reported as unused: dependencies
  // and devDependencies. Peer/optional declarations are excluded from this input by design.
  const declaredCandidates = unionNames([
    Object.keys(manifest.dependencies),
    Object.keys(manifest.devDependencies),
  ]);

  const scripts = collectPackageScriptUsage(manifest.scripts, declaredCandidates);
  const legacyNotices = legacy.finish(
    scripts.some((fact) => fact.evidence.command === 'grunt'),
    manifest.scripts,
  );
  // Browser assets may sort after their UMD wrappers in discovery order.
  for (const { file, occurrence } of pendingUmd) {
    const { specifier, position, kind: reference } = occurrence;
    if (legacy.isBrowserArm(file, specifier)) continue;
    sourceUsedNames.add(specifier);
    add(specifier, { kind: 'source', file, reference, specifier, position });
  }
  for (const fact of scripts) {
    add(fact.packageName, fact.evidence);
  }
  // Framework proof only credits a declaration, never a missing dependency.
  for (const fact of [
    ...frameworkEvidence,
    ...angular,
    ...((await assets?.evidence()) ?? []),
    ...(next?.evidence(manifest.declaredDependencyNames) ?? []),
  ]) {
    if (manifest.declaredDependencyNames.has(fact.owner)) add(fact.owner, fact);
  }
  for (const fact of [...configFacts, ...legacy.facts]) {
    // Config facts cannot enlarge the external inventory with undeclared packages.
    if (manifest.declaredDependencyNames.has(fact.packageName))
      add(fact.packageName, fact.evidence);
  }
  if (verifiedSourcePaths !== undefined) {
    await typescriptEvidence?.verifySourceInventory(verifiedSourcePaths);
  }
  for (const claim of typescriptEvidence?.artifact.claims ?? []) {
    if (
      !generated.has(claim.file) &&
      verifiedSourcePaths?.has(claim.file) &&
      manifest.declaredDependencyNames.has(claim.owner)
    ) {
      const { file, reference, specifier, position, owner, declaration } = claim;
      add(owner, {
        kind: 'typescript-resolution',
        file,
        reference,
        specifier,
        position,
        owner,
        declaration,
      });
    }
  }
  // Only qualifying unused candidates can move to an informational section.
  // Keep the npm evidence map limited to actual attributions.
  const informational = new Map<string, InformationalStatus>();
  // A command collision alone retains the existing exact-name script policy.
  const gruntProject =
    legacyNotices.includes('grunt-project') ||
    legacy.hints.some((hint) => hint.reason === 'grunt-alias');
  for (const { packageName, reason } of legacy.hints) {
    if (evidence.has(packageName) || !declaredCandidates.has(packageName)) continue;
    if (reason === 'bower-duplicate') informational.set(packageName, 'externally-used');
    else if (
      !informational.has(packageName) &&
      (reason === 'grunt-task' ||
        reason === 'grunt-alias' ||
        reason === 'grunt-jit' ||
        (gruntProject && reason === 'grunt-command' && packageName === 'grunt-cli'))
    )
      informational.set(packageName, 'needs-review');
  }
  return {
    informational,
    sourceUsedNames,
    legacyHints: legacy.hints,
    legacyNotices,
    usedNames: new Set(evidence.keys()),
    evidence,
    sourceFilesScanned,
    nestedPackageSourceFiles,
  };
}

/** Existing formulas, evaluated against full inventory before dependency exclusions. */
function classifyFindings(
  manifest: ProjectManifest,
  sourceUsedNames: ReadonlySet<string>,
  usedNames: ReadonlySet<string>,
): AnalysisFindings {
  return {
    unusedDependencies: declaredMinus(Object.keys(manifest.dependencies), usedNames),
    unusedDevDependencies: declaredMinus(Object.keys(manifest.devDependencies), usedNames),
    missingDependencies: declaredMinus([...sourceUsedNames], manifest.declaredDependencyNames),
  };
}

function applyDependencyPolicy(
  underlying: AnalysisFindings,
  ignored: ReadonlySet<string>,
): AnalysisFindings {
  return {
    unusedDependencies: underlying.unusedDependencies.filter((name) => !ignored.has(name)),
    unusedDevDependencies: underlying.unusedDevDependencies.filter((name) => !ignored.has(name)),
    missingDependencies: underlying.missingDependencies.filter((name) => !ignored.has(name)),
  };
}

function legacyResult(projectRoot: string, findings: AnalysisFindings): AnalysisResult {
  return {
    projectRoot,
    unusedDependencies: findings.unusedDependencies,
    unusedDevDependencies: findings.unusedDevDependencies,
    missingDependencies: findings.missingDependencies,
  };
}

function categoryMembership(
  findings: AnalysisFindings,
): Record<FindingCategory, ReadonlySet<string>> {
  return {
    unusedDependencies: new Set(findings.unusedDependencies),
    unusedDevDependencies: new Set(findings.unusedDevDependencies),
    missingDependencies: new Set(findings.missingDependencies),
  };
}

function packageFacts(
  manifest: ProjectManifest,
  evidenceByPackage: ReadonlyMap<string, readonly Evidence[]>,
  informational: ReadonlyMap<string, InformationalStatus>,
  ignored: ReadonlySet<string>,
  underlying: AnalysisFindings,
  visible: AnalysisFindings,
): readonly PackageFact[] {
  const underlyingMembership = categoryMembership(underlying);
  const visibleMembership = categoryMembership(visible);
  const names = unionNames([
    [...manifest.declaredDependencyNames],
    [...evidenceByPackage.keys()],
    [...ignored],
  ]);
  return [...names].map((name) => {
    const declaredIn = declarationGroupsFor(name, manifest);
    const excluded = ignored.has(name);
    const underlyingFindings = FINDING_CATEGORIES.filter((category) =>
      underlyingMembership[category].has(name),
    );
    const findings = FINDING_CATEGORIES.filter((category) => visibleMembership[category].has(name));
    const evidence = sortedUniqueEvidence(evidenceByPackage.get(name) ?? []);
    const status: PackageStatus = excluded
      ? 'excluded'
      : underlyingFindings.includes('missingDependencies')
        ? 'missing'
        : underlyingFindings.length > 0
          ? 'unused'
          : evidence.length > 0
            ? 'used'
            : (informational.get(name) ?? (declaredIn.length > 0 ? 'declared' : 'unknown'));
    return { name, status, declaredIn, excluded, underlyingFindings, findings, evidence };
  });
}

/**
 * Resolve the nearest package scope for one discovered source file.
 *
 * An existing nested `package.json` starts a new scope even when it omits `type`; directories
 * without one inherit their parent. Ownership and module mode share this walk and cache. The
 * selected root is always seeded before lookup, so traversal stops there.
 */
async function packageScopeForDirectory(
  directory: string,
  cache: Map<string, OwnedPackageScope>,
): Promise<OwnedPackageScope> {
  const cached = cache.get(directory);
  if (cached !== undefined) return cached;

  const ownScope = await loadPackageScope(directory);
  const scope =
    ownScope === undefined
      ? await packageScopeForDirectory(dirname(directory), cache)
      : { ...ownScope, nested: true };
  cache.set(directory, scope);
  return scope;
}

/**
 * Read a discovered source file and extract its statically known specifiers.
 *
 * A filesystem read failure becomes {@link AnalysisError} with code `unreadable-source`; a lexical
 * or structural failure from the source extractor becomes {@link AnalysisError} with code `invalid-source`. Both
 * preserve the original error as `cause` and include the affected path, so a broken file never
 * yields a partial result or a misleading "clean" analysis.
 */
async function readContents(file: string, binary = false): Promise<string | Buffer> {
  try {
    return await readFile(file, !binary ? 'utf8' : null);
  } catch (error) {
    throw new AnalysisError(
      `Could not read source file ${file}: ${messageOf(error)}`,
      'unreadable-source',
      error,
    );
  }
}
// External SFC scripts resolve like imports, but have their own report reference.
type SourceOccurrence = PositionedModuleSpecifierOccurrence & {
  readonly reference?: 'vue-script-src';
};

async function readAndExtract(
  file: string,
  packageType: string | undefined,
  isVue: boolean,
  vueJsx: boolean,
  verifySource?: (bytes: Buffer) => void,
  onStyle?: (language: string, index: number) => void,
  inspectTokens?: (tokens: readonly Token[], source: string, openings: readonly number[]) => void,
  inspectJsx?: (source: string, offsets: readonly number[]) => void,
  inspectTemplate?: VueTemplateInspection,
  generatedDeclaration?: (source: string) => boolean,
  inspectApis?: VueApiInspection,
): Promise<readonly SourceOccurrence[] | undefined> {
  const contents = await readContents(file, verifySource !== undefined);
  if (typeof contents !== 'string') verifySource?.(contents);
  const source = typeof contents === 'string' ? contents : contents.toString('utf8');

  /**
   * Determine the narrow Node source mode needed for top-level `await`.
   *
   * Explicit module extensions win over the package type. CommonJS extensions remain scripts even
   * under a module package. Ambiguous `.js` scopes use bounded syntax detection; JSX/TypeScript
   * extensions retain the existing nearest-scope `type: "module"` policy.
   */
  function sourceModuleMode(file: string, packageType: string | undefined): boolean | 'detect' {
    const lower = file.toLowerCase();

    if (lower.endsWith('.mjs') || lower.endsWith('.mts')) {
      return true;
    }

    if (lower.endsWith('.cjs') || lower.endsWith('.cts')) {
      return false;
    }

    if (lower.endsWith('.js') && packageType !== 'module' && packageType !== 'commonjs') {
      return 'detect';
    }

    return (
      (lower.endsWith('.js') ||
        lower.endsWith('.jsx') ||
        lower.endsWith('.ts') ||
        lower.endsWith('.tsx')) &&
      packageType === 'module'
    );
  }

  try {
    if (isVue)
      return collectVueModuleSpecifiers(
        source,
        vueJsx,
        onStyle,
        basename(file),
        inspectTemplate,
        inspectApis,
      );
    if (generatedDeclaration?.(source)) return [];
    const apiLanguage = file.endsWith('.tsx') ? 'tsx' : file.endsWith('.ts') ? 'ts' : undefined;
    if (inspectApis && !vueApisDisabled(source, apiLanguage, vueJsx)) inspectApis(source);
    return collectModuleSpecifiers(source, {
      ...(inspectTokens ? { inspectTokens } : {}),
      ...(inspectJsx ? { inspectJsx } : {}),
      jsx: usesJsxSyntax(file, source),
      typescript: /\.(?:[cm]?ts|tsx)$/u.test(file),
      module: sourceModuleMode(file, packageType),
    });
  } catch (error) {
    if (error instanceof ModuleSpecifierError || error instanceof VueScriptError) {
      throw AnalysisError.invalidSource(file, error);
    }

    throw error;
  }
}

type VueTemplateInspection = (
  items: readonly VueTemplateOccurrence[],
  componentsDisabled: boolean,
  apisDisabled: boolean,
) => boolean;
type VueApiInspection = (source: string, spans?: readonly VueScriptSpan[]) => void;

/**
 * Run each nonempty inline Vue script in module mode and keep original component positions.
 * Undefined means no eligible body. An empty occurrence list still counts as scanned.
 */
function collectVueModuleSpecifiers(
  source: string,
  vueJsx: boolean,
  onStyle: ((language: string, index: number) => void) | undefined,
  file: string,
  inspectTemplate?: VueTemplateInspection,
  inspectApis?: VueApiInspection,
): readonly SourceOccurrence[] | undefined {
  const template = inspectTemplate ? createVueTemplateCollector(source, file) : undefined;
  const external: SourceOccurrence[] = [];
  const spans = collectVueScriptSpans(
    source,
    onStyle,
    vueJsx,
    (specifier, quote) => {
      // Only literal npm selectors have package meaning. Relative files stay
      // under ordinary discovery, with its ignore, symlink and ownership checks.
      if (
        !/^(?:@[\w.-]+\/)?[\w-][\w.-]*(?:\/[\w.@+-]+)*$/u.test(specifier) ||
        specifier
          .split('/')
          .some((part) => part === '.' || part === '..' || part === 'node_modules')
      )
        return;
      const pkg = classifyPackageSpecifier(specifier);
      if (pkg.kind !== 'external' || !isExactPackageRoot(pkg.packageName)) return;
      external.push({
        kind: 'import',
        reference: 'vue-script-src',
        specifier,
        position: createSourcePositioner(source)(quote),
      });
    },
    template,
  );
  // The components plugin skips JavaScript and JSX modules containing this marker.
  // Explicit imports and styles remain evidence regardless of the transform.
  const componentsDisabled =
    template &&
    spans.some(
      ({ start, end, language }) =>
        language !== 'ts' &&
        language !== 'tsx' &&
        source.slice(start, end).includes('/* unplugin-vue-components disabled */'),
    );
  const apisDisabled =
    !!inspectApis &&
    spans.some(({ start, end, language }) =>
      vueApisDisabled(source.slice(start, end), language, vueJsx),
    );
  const attributed =
    template && inspectTemplate?.(template.finish(spans), !!componentsDisabled, apisDisabled);
  if (!apisDisabled) inspectApis?.(source, spans);
  if (spans.length === 0) return external.length || attributed ? external : undefined;

  const positionAt = createSourcePositioner(source);
  return spans.flatMap(({ start, end, language }) =>
    collectModuleSpecifiers(source.slice(start, end), {
      module: true,
      typescript: language === 'ts' || language === 'tsx',
      jsx: language === 'jsx' || language === 'tsx',
    }).map((occurrence) => ({
      ...occurrence,
      position: positionAt(start + occurrence.position.offset),
    })),
  );
}

/**
 * Whether a discovered source file may contain JSX syntax.
 *
 * `.jsx` and `.tsx` always enable the extractor's bounded JSX mode. Plain JavaScript extensions
 * (`.js`, `.mjs` and `.cjs`) enable it only when the source contains a JSX-like closing or
 * self-closing tag. TypeScript extensions other than `.tsx` stay in plain mode, so a `.ts` type
 * assertion (`<Foo>value`) is never mistaken for markup. Extension checks are case-insensitive.
 */
function usesJsxSyntax(file: string, source: string): boolean {
  const lower = file.toLowerCase();

  if (lower.endsWith('.jsx') || lower.endsWith('.tsx')) {
    return true;
  }

  return /\.(?:js|mjs|cjs)$/.test(lower) && hasJsxTagHint(source);
}

/**
 * Turn the internal configuration handoff into validated package roots.
 *
 * The entries come from configuration reading code, not from the trusted analyzer, so each one is
 * re-validated with the same utility that classifies source specifiers. Builtins, relative or
 * absolute paths, malformed scoped names, URIs, whitespace and version suffixes are dropped instead
 * of being trusted as package names. Accepted entries collapse to their package root and are
 * deduplicated case-sensitively; an omitted set behaves exactly like an empty one.
 */
function normalizeConfigHints(hints: ConfigUsageHints | undefined): ReadonlySet<string> {
  const names = new Set<string>();

  if (hints === undefined) {
    return names;
  }

  for (const hint of hints) {
    const classified = classifyPackageSpecifier(hint);

    if (classified.kind === 'external') {
      names.add(classified.packageName);
    }
  }

  // Rebuilt from sorted names so iteration order never depends on the caller's set insertion order.
  return new Set<string>([...names].sort(compareNames));
}

/**
 * Union of the names of every supplied list, sorted alphabetically.
 */
function unionNames(lists: readonly (readonly string[])[]): ReadonlySet<string> {
  const names = new Set<string>();

  for (const list of lists) {
    for (const name of list) {
      names.add(name);
    }
  }

  return new Set([...names].sort(compareNames));
}

/**
 * The sorted names of `declared` that are not contained in `used`.
 */
function declaredMinus(declared: readonly string[], used: ReadonlySet<string>): readonly string[] {
  const unused = declared.filter((name) => !used.has(name));
  return [...new Set(unused)].sort(compareNames);
}

/**
 * A short, human-readable reason extracted from an unknown thrown value, for error messages only.
 */
function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

/**
 * Locale-independent lexicographic ordering, so the same project always yields the same order.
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
