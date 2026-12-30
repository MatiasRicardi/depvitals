import { extname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { readAliasPaths, type TypeScriptAliases } from '../config/readRootTsconfig.js';
import type { TypeScriptGraph, TypeScriptProject } from '../config/typescriptGraph.js';
import { sourceProjects, type SourceProjects } from '../config/typescriptMembership.js';
import type { ProjectManifest } from './projectManifest.js';
import type { ModuleSpecifierKind } from './moduleSpecifiers.js';
import { classifyPackageSpecifier } from './packageSpecifier.js';
import { isTypeScriptSource } from './sourceFiles.js';

const suffixes = ['.ts', '.tsx', '.d.ts', '.js', '.jsx'];
const jsxSuffixes = ['.tsx', '.ts', '.d.ts', '.jsx', '.js'];
const esmSuffixes = ['.mts', '.d.mts', '.mjs'];
const cjsSuffixes = ['.cts', '.d.cts', '.cjs'];
const substitutions = new Map([
  ['.ts', suffixes],
  ['.d.ts', suffixes],
  ['.js', suffixes],
  ['.tsx', jsxSuffixes],
  ['.jsx', jsxSuffixes],
  ['.mts', esmSuffixes],
  ['.d.mts', esmSuffixes],
  ['.mjs', esmSuffixes],
  ['.cts', cjsSuffixes],
  ['.d.cts', cjsSuffixes],
  ['.cjs', cjsSuffixes],
]);

function mapTargets(
  specifier: string,
  paths: NonNullable<TypeScriptAliases['paths']>,
): readonly string[] | undefined {
  const exact = paths.get(specifier);
  if (exact !== undefined && !specifier.includes('*')) return exact;
  let match: { prefixLength: number; captured: string; targets: readonly string[] } | undefined;
  for (const [pattern, targets] of paths) {
    const star = pattern.indexOf('*');
    if (star === -1 || (match !== undefined && match.prefixLength >= star)) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (
      specifier.length >= prefix.length + suffix.length &&
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix)
    ) {
      match = {
        prefixLength: star,
        captured: specifier.slice(star, specifier.length - suffix.length),
        targets,
      };
    }
  }
  if (match === undefined) return undefined;
  const { captured, targets } = match;
  return captured === ''
    ? targets
    : targets.map((target) => target.replaceAll('*', () => captured));
}

/** Only root-owned files establish local evidence. Known or potentially external targets stop lookup. */
export function createTypeScriptAliasCheck(
  root: string,
  files: ReadonlyMap<string, boolean>,
  aliases: TypeScriptAliases,
): (specifier: string) => boolean {
  function localPath(from: string, path: string): string | undefined {
    const normalized = path.replaceAll('\\', '/');
    if (normalized.includes('\0') || (win32.isAbsolute(normalized) && !isAbsolute(normalized)))
      return undefined;
    const resolved = resolve(from, normalized);
    const fromRoot = relative(root, resolved);
    return isAbsolute(fromRoot) || fromRoot.split(sep)[0] === '..' ? undefined : resolved;
  }

  const base = localPath(root, aliases.baseUrl ?? '.');
  if (base === undefined) return () => false;
  const baseDirectory = base;

  function resolveTarget(
    target: string,
    explicit: boolean,
    typeScriptPass: boolean,
  ): boolean | undefined {
    const file = localPath(baseDirectory, target);
    // Do not probe the filesystem outside the scan. A later target cannot prove locality.
    if (file === undefined) return false;
    const extension = /\.d\.[cm]?ts$/u.exec(file)?.[0] ?? extname(file);
    const replacements = substitutions.get(extension);
    if (explicit && replacements !== undefined) {
      const exact = files.get(file);
      if (exact !== undefined) return exact;
    }
    const stem = extension === '' ? file : file.slice(0, -extension.length);
    for (const suffix of replacements ?? []) {
      if (isTypeScriptSource(suffix) !== typeScriptPass) continue;
      const candidate = files.get(stem + suffix);
      if (candidate !== undefined) return candidate;
    }
    for (const suffix of suffixes) {
      if (isTypeScriptSource(suffix) !== typeScriptPass) continue;
      const candidate = files.get(file + suffix);
      if (candidate !== undefined) return candidate;
    }
    for (const suffix of suffixes) {
      if (isTypeScriptSource(suffix) !== typeScriptPass) continue;
      const candidate = files.get(join(file, 'index' + suffix));
      if (candidate !== undefined) return candidate;
    }
    return undefined;
  }

  function resolveTargets(
    targets: readonly string[],
    explicit: boolean,
    typeScriptPass: boolean,
  ): boolean | undefined {
    for (const target of targets) {
      const resolved = resolveTarget(target, explicit, typeScriptPass);
      if (resolved !== undefined) return resolved;
    }
    return undefined;
  }

  return (specifier) => {
    const mapped = aliases.paths === undefined ? undefined : mapTargets(specifier, aliases.paths);
    if (mapped === undefined && aliases.baseUrl === undefined) return false;
    const targets = mapped ?? [specifier];
    const explicit = mapped !== undefined;
    // Node10 checks TypeScript and declarations across the entire mapping before implicit JS.
    return (
      resolveTargets(targets, explicit, true) ?? resolveTargets(targets, explicit, false) ?? false
    );
  };
}

type Resolution =
  | { kind: 'local'; file: string }
  | { kind: 'collision'; packageName: string }
  | { kind: 'external' | 'unresolved' };

type TransformOption = { value: string; file: string };
export type TypeScriptSourceContext = SourceProjects & {
  jsx: TransformOption | undefined;
  jsxImportSource: TransformOption | undefined;
  resolve: (specifier: string, kind: ModuleSpecifierKind) => Resolution;
};

function transform(
  project: TypeScriptProject | undefined,
  key: 'jsx' | 'jsxImportSource',
): TransformOption | undefined {
  const value = project?.options[key];
  // TypeScript falls back to the default JSX provider for an empty import source.
  if (key === 'jsxImportSource' && value === '') return undefined;
  const file = project?.origins.get(key);
  return file && typeof value === 'string'
    ? { file, value: key === 'jsx' ? value.toLowerCase() : value }
    : undefined;
}

type ProjectAliases = {
  mode: 'node10' | 'node16' | 'bundler';
  paths: ReadonlyMap<string, readonly string[]>;
  base: string;
  implicit: boolean;
};
function projectAliases(project: TypeScriptProject): ProjectAliases | undefined {
  const { options, origins } = project;
  const moduleKind = options['module'];
  const resolution = options['moduleResolution'];
  if (
    typeof moduleKind !== 'string' ||
    (resolution !== undefined && typeof resolution !== 'string')
  )
    return undefined;
  const mode = resolution?.toLowerCase();
  const module = moduleKind.toLowerCase();
  const node16 = module === 'node16' && (mode === undefined || mode === 'node16');
  if (
    !node16 &&
    !(module === 'commonjs' && (mode === undefined || mode === 'node' || mode === 'node10')) &&
    !(module === 'esnext' && mode === 'bundler')
  )
    return undefined;
  if (
    options['moduleSuffixes'] !== undefined ||
    options['rootDirs'] !== undefined ||
    options['noResolve'] === true
  )
    return undefined;
  const paths = readAliasPaths(options['paths']);
  if (!paths) return undefined;
  const baseUrl = options['baseUrl'];
  const base =
    typeof baseUrl === 'string' ? baseUrl : posix.dirname(origins.get('paths') ?? project.file);
  return {
    mode: node16 ? 'node16' : module === 'commonjs' ? 'node10' : 'bundler',
    paths,
    base,
    implicit: baseUrl !== undefined,
  };
}

const sourceSuffixes = [...suffixes, '.vue'];
// Node10 tries TS and declarations across all targets before implicit JS.
// Bundler and Node16 exhaust each target before moving to the next.
const node10Passes = ['typescript', 'javascript'] as const;
const combinedPass = ['all'] as const;
function resolutionPasses(mode: string | undefined): typeof node10Passes | typeof combinedPass {
  return mode === 'node' || mode === 'node10' ? node10Passes : combinedPass;
}

// Undefined means a miss. A blocked candidate stops fallback, including across
// configured targets. Never stat a path or follow a link to establish locality.
function findSource(
  root: string,
  files: ReadonlyMap<string, boolean>,
  base: string,
  target: string,
  esm: boolean,
  explicit: boolean,
  pass: 'typescript' | 'javascript' | 'all',
): Resolution | undefined {
  if (!target || /[*?#]|\p{Cc}/u.test(target)) return { kind: 'unresolved' };
  const absolute = isAbsolute(target);
  if (!absolute && (win32.isAbsolute(target) || target.includes(':')))
    return { kind: 'unresolved' };
  const path = absolute
    ? relative(root, target).split(sep).join('/')
    : posix.join(base, target.replaceAll('\\', '/'));
  if (isAbsolute(path) || /[\\:]/u.test(path)) return { kind: 'unresolved' };
  if (path === '..' || path.startsWith('../')) return { kind: 'unresolved' };
  const probe = (file: string): Resolution | undefined => {
    const owned = files.get(file);
    if (owned === undefined) return undefined;
    return owned ? { kind: 'local', file } : { kind: 'unresolved' };
  };
  // Explicit mappings can name an exact JS file even in the first pass.
  // Implicit baseUrl requests must try extension substitutions first.
  if (explicit) {
    const exact = probe(path);
    if (exact) return exact;
  }
  const eligible = (suffix: string): boolean =>
    pass === 'all' || isTypeScriptSource(suffix) === (pass === 'typescript');
  const extension = /\.d\.[cm]?ts$/u.exec(path)?.[0] ?? posix.extname(path);
  if (!explicit && extension === '.vue' && eligible(extension)) {
    const vue = probe(path);
    if (vue) return vue;
  }
  const stem = path.slice(0, -extension.length);
  for (const suffix of substitutions.get(extension) ?? []) {
    if (!eligible(suffix)) continue;
    const hit = probe(stem + suffix);
    if (hit) return hit;
  }
  if (esm) return undefined;
  for (const prefix of [path, posix.join(path, 'index')]) {
    for (const suffix of sourceSuffixes) {
      if (!eligible(suffix)) continue;
      const hit = probe(prefix + suffix);
      if (hit) return hit;
    }
  }
  return undefined;
}

type ResolutionManifest = Pick<ProjectManifest, 'root' | 'declaredDependencyNames' | 'packageType'>;

function esmSource(file: string, manifest: ResolutionManifest): boolean {
  return /\.m[jt]s$/u.test(file) || (manifest.packageType === 'module' && !/\.c[jt]s$/u.test(file));
}

function resolveAlias(
  config: ProjectAliases | undefined,
  root: string,
  files: ReadonlyMap<string, boolean>,
  esm: boolean,
  specifier: string,
  kind: ModuleSpecifierKind,
): Resolution {
  const classified = classifyPackageSpecifier(specifier);
  const fallback: Resolution = {
    kind: classified.kind === 'external' ? 'external' : 'unresolved',
  };
  if (
    !config ||
    kind === 'require' ||
    (classified.kind !== 'external' &&
      !specifier.startsWith('@/') &&
      !specifier.startsWith('~/')) ||
    /[\\:*?#]|\p{Cc}/u.test(specifier) ||
    specifier.split('/').some((part) => !part || part === '.' || part === '..')
  )
    return fallback;
  const mapped = mapTargets(specifier, config.paths);
  if (!mapped && !config.implicit) return fallback;
  const explicitExtension = config.mode === 'node16' && (esm || kind === 'dynamic-import');
  const targets = mapped ?? [specifier];
  for (const pass of resolutionPasses(config.mode)) {
    for (const target of targets) {
      const result = findSource(
        root,
        files,
        config.base,
        target,
        explicitExtension,
        mapped !== undefined,
        pass,
      );
      if (result) return result;
    }
  }
  return { kind: 'unresolved' };
}

// A compiler follows imports under the originating project's options, even
// when the imported file doesn't match that project's root-file globs.
export function projectImportResolver(
  project: TypeScriptProject,
  manifest: ResolutionManifest,
  files: ReadonlyMap<string, boolean>,
): (file: string, specifier: string, kind: ModuleSpecifierKind) => string | undefined {
  const config = projectAliases(project);
  const options = project.options;
  // Relative imports use the project's lookup order even when its module
  // combination is outside the supported paths/baseUrl matrix.
  const resolution = options['moduleResolution'];
  const moduleKind = options['module'];
  const relativePasses = resolutionPasses(
    typeof resolution === 'string'
      ? resolution.toLowerCase()
      : typeof moduleKind === 'string' && moduleKind.toLowerCase() === 'commonjs'
        ? 'node10'
        : undefined,
  );
  return (file, specifier, kind) => {
    if (options['noResolve'] === true || kind === 'jsdoc-import' || kind === 'require') return;
    const esm = esmSource(file, manifest);
    if (!/^\.{1,2}\//u.test(specifier)) {
      const result = resolveAlias(config, manifest.root, files, esm, specifier, kind);
      return result.kind === 'local' ? result.file : undefined;
    }
    if (
      options['rootDirs'] !== undefined ||
      options['moduleSuffixes'] !== undefined ||
      specifier.includes('\\') ||
      specifier.split('/').includes('node_modules')
    )
      return;
    const explicitExtension = config?.mode === 'node16' && (esm || kind === 'dynamic-import');
    for (const pass of relativePasses) {
      const hit = findSource(
        manifest.root,
        files,
        posix.dirname(file),
        specifier,
        explicitExtension,
        false,
        pass,
      );
      if (hit) return hit.kind === 'local' ? hit.file : undefined;
    }
    return;
  };
}

/** One resolver per scan. Keys are portable discovered source paths, false at
 * nested package boundaries. Excluded and generated files must be absent. */
export function createTypeScriptSourceResolver(
  graph: TypeScriptGraph,
  manifest: ResolutionManifest,
  files: ReadonlyMap<string, boolean>,
): (file: string) => TypeScriptSourceContext {
  const owned = new Set<string>();
  for (const [file, local] of files) if (local) owned.add(file);
  const aliases = new Map(graph.projects.map((project) => [project, projectAliases(project)]));
  return (file) => {
    const membership = sourceProjects(graph, file, owned);
    const project = membership.selected;
    const config = project && aliases.get(project);
    const esm = esmSource(file, manifest);
    return {
      ...membership,
      jsx: transform(project, 'jsx'),
      jsxImportSource: transform(project, 'jsxImportSource'),
      resolve(specifier, kind) {
        const result = resolveAlias(config, manifest.root, files, esm, specifier, kind);
        // A declaration affects package credit only. The compiler still
        // follows the local file when traversing a project's imports.
        if (result.kind !== 'local') return result;
        const classified = classifyPackageSpecifier(specifier);
        if (
          classified.kind === 'external' &&
          manifest.declaredDependencyNames.has(classified.packageName)
        )
          return { kind: 'collision', packageName: classified.packageName };
        return result;
      },
    };
  };
}
