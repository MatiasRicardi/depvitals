import { lstat, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, sep } from 'node:path';
import { compareStrings } from '../core/evidence.js';
import { sourceDiscoveryDefaults } from '../scanner/sourceFiles.js';
import { type FrameworkInputs, validateCompilerOptions } from './frameworkInputs.js';
import { angularSelections, type AngularSelection } from './angularTargets.js';
import { matchesIgnoredPath } from './ignorePaths.js';
import { InputError } from './inputError.js';
import { readConfigFile } from './readConfigFile.js';
import { readFrameworkJson } from './readRootTsconfig.js';

type Document = Readonly<Record<string, unknown>>;
type Issue = { file: string; reason: InputError['reason'] };
export type TypeScriptProject = {
  readonly file: string;
  readonly bases: readonly string[];
  readonly references: readonly string[];
  readonly unresolvedBases: readonly string[];
  readonly options: Document;
  readonly unsetOptions: readonly string[];
  readonly origins: ReadonlyMap<string, string>;
  // Portable patterns relative to the selected inventory, not the inheriting child.
  readonly files?: readonly string[];
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
};
export type TypeScriptGraph = {
  readonly configs: ReadonlyMap<string, TypeScriptProject>;
  readonly projects: readonly TypeScriptProject[];
  readonly angular?: readonly AngularSelection[];
  readonly skipped: readonly Issue[];
};

const excluded = new Set(sourceDiscoveryDefaults().excludedDirectories);
const decoder = new TextDecoder('utf-8', { fatal: true });

function object(value: unknown): Document {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError('invalid');
  return value as Document;
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((entry: unknown) => typeof entry !== 'string' || !entry))
    throw new InputError('invalid');
  return value as string[];
}

function local(directory: string, request: string): string {
  if (!request || request.startsWith('/') || /[\\:]|\p{Cc}/u.test(request))
    throw new InputError('unsafe');
  const path = posix.join(directory, request).replace(/\/$/u, '');
  if (path === '..' || path.startsWith('../')) throw new InputError('unsafe');
  return path;
}

function settings(
  root: string,
  file: string,
  doc: Document,
  bases: TypeScriptProject[],
  unresolved: string[],
): TypeScriptProject {
  validateCompilerOptions(doc);
  const options = new Map<string, unknown>();
  const origins = new Map<string, string>();
  // TS 5.9.3 converts null to undefined. Retain resets through multiple
  // bases so a later base can clear an earlier base's value and origin.
  const unsetOptions = new Set<string>();
  function unset(key: string): void {
    options.delete(key);
    origins.delete(key);
    unsetOptions.add(key);
  }
  if (posix.basename(file) === 'jsconfig.json') {
    options.set('allowJs', true);
    origins.set('allowJs', file);
  }
  const patterns: Partial<Record<'files' | 'include' | 'exclude', readonly string[]>> = {};
  for (const base of bases) {
    for (const key of base.unsetOptions) unset(key);
    for (const [key, origin] of base.origins) {
      unsetOptions.delete(key);
      options.set(key, base.options[key]);
      origins.set(key, origin);
    }
    for (const key of ['files', 'include', 'exclude'] as const) {
      if (base[key] !== undefined) patterns[key] = base[key];
    }
  }
  const directory = posix.dirname(file);
  for (const key of ['files', 'include', 'exclude'] as const) {
    if (!(key in doc)) continue;
    patterns[key] = strings(doc[key]).map((request) => {
      const path = local(directory, request);
      if (
        (key === 'files' && /[*?]/u.test(path)) ||
        (key === 'include' && posix.basename(path) === '**') ||
        path.split('/').some((segment) => segment.includes('**') && segment !== '**')
      )
        throw new InputError('unsupported');
      return path;
    });
  }
  const own = doc['compilerOptions'] === undefined ? {} : object(doc['compilerOptions']);
  for (const [key, value] of Object.entries(own)) {
    if (value === null) {
      unset(key);
      continue;
    }
    unsetOptions.delete(key);
    if (['allowJs', 'checkJs', 'resolveJsonModule'].includes(key) && typeof value !== 'boolean')
      throw new InputError('invalid');
    if (
      ['module', 'moduleResolution', 'jsx', 'jsxImportSource'].includes(key) &&
      typeof value !== 'string'
    )
      throw new InputError('invalid');
    if (key === 'rootDirs' || key === 'typeRoots') {
      options.set(
        key,
        strings(value).map((path) => local(directory, path)),
      );
    } else if (
      key === 'baseUrl' ||
      key === 'rootDir' ||
      key === 'outDir' ||
      key === 'declarationDir'
    ) {
      if (typeof value !== 'string') throw new InputError('invalid');
      // Preserve standalone absolute baseUrl only when it resolves inside this root.
      if (key === 'baseUrl' && isAbsolute(value)) {
        const path = relative(root, value).split(sep).join('/');
        options.set(key, local('.', path || '.'));
      } else options.set(key, local(directory, value || '.'));
    } else options.set(key, value);
    origins.set(key, file);
  }
  return {
    file,
    bases: bases.map((base) => base.file),
    references: [],
    ...patterns,
    unresolvedBases: [
      ...new Set([...bases.flatMap((base) => base.unresolvedBases), ...unresolved]),
    ],
    unsetOptions: [...unsetOptions],
    options: Object.fromEntries(options),
    origins,
  };
}

// Resolve the base chain independently of project references. In solution
// layouts the referenced child often extends the solution that refers to it.
export async function readTypeScriptGraph(
  inputs: FrameworkInputs,
  rootEntries: readonly string[],
  ignore: readonly string[],
  capture?: (file: string, bytes: Buffer) => void,
): Promise<TypeScriptGraph> {
  const configs = new Map<string, TypeScriptProject>();
  const documents = new Map<string, Document>();
  const root = inputs.selected.find((entry) => entry.family === 'typescript');
  if (root) documents.set(root.file, root.document);
  const rootNames = new Set(rootEntries);
  const entries = new Map<string, Set<string>>();
  const projects = new Set<string>();
  const resolving = new Set<string>();
  const visiting = new Set<string>();
  // A shallow first visit must not bypass the depth bound on a later path.
  const heights = new Map<string, number>();
  const referenceHeights = new Map<string, number>();
  const angular: AngularSelection[] = [];
  const checked = new Map<string, boolean>();
  const skipped: Issue[] = [];
  let current = root?.file ?? 'angular.json';
  let canonicalRoot: string | undefined;

  async function directory(path: string): Promise<Set<string>> {
    let parent = '.';
    let names = rootNames;
    if (path === '.') return names;
    for (const part of path.split('/')) {
      parent = posix.join(parent, part);
      if (excluded.has(part) || matchesIgnoredPath(parent, ignore) || !names.has(part))
        throw new InputError('unsafe');
      let children = entries.get(parent);
      if (!children) {
        const absolute = join(inputs.root, parent);
        if (!(await lstat(absolute)).isDirectory()) throw new InputError('unsafe');
        children = new Set(await readdir(absolute));
        if (children.has('package.json')) throw new InputError('unsafe');
        entries.set(parent, children);
      }
      names = children;
    }
    return names;
  }

  async function resolveConfig(path: string, base: boolean): Promise<string> {
    // A directory marker cannot identify a skipped config. Keep the requesting file.
    if (path === '.') {
      if (base) throw new InputError('invalid');
      return resolveConfig('tsconfig.json', false);
    }
    if (Buffer.byteLength(path) > 1024) throw new InputError('limit');
    current = path;
    if (matchesIgnoredPath(path, ignore)) throw new InputError('unsafe');
    const names = await directory(posix.dirname(path));
    if (base && !names.has(posix.basename(path)) && !path.endsWith('.json')) path += '.json';
    if (!names.has(posix.basename(path))) throw new InputError('invalid');
    if (!base && (await lstat(join(inputs.root, path))).isDirectory()) {
      if (!(await directory(path)).has('tsconfig.json')) throw new InputError('invalid');
      path = posix.join(path, 'tsconfig.json');
    }
    if (Buffer.byteLength(path) > 1024) throw new InputError('limit');
    current = path;
    if (matchesIgnoredPath(path, ignore)) throw new InputError('unsafe');
    if (!documents.has(path)) {
      if (documents.size >= 64) throw new InputError('limit');
      canonicalRoot ??= await realpath(inputs.root);
      const bytes = await readConfigFile(join(canonicalRoot, path), {
        canonical: true,
        maxBytes: 1024 * 1024,
      });
      capture?.(path, bytes);
      documents.set(path, readFrameworkJson(decoder.decode(bytes)));
    }
    return path;
  }

  async function inherit(file: string, depth: number): Promise<TypeScriptProject> {
    current = file;
    if (depth > 16) throw new InputError('limit');
    if (resolving.has(file)) throw new InputError('ambiguous');
    const cached = configs.get(file);
    if (cached) {
      if (depth + (heights.get(file) ?? 0) > 16) throw new InputError('limit');
      return cached;
    }
    resolving.add(file);
    const doc = documents.get(file);
    if (!doc) throw new InputError('invalid');
    const value = doc['extends'];
    const parents = value === undefined ? [] : strings(typeof value === 'string' ? [value] : value);
    const bases: TypeScriptProject[] = [];
    const unresolved: string[] = [];
    for (const request of parents) {
      current = file;
      if (!/^\.{1,2}(?:\/|$)/u.test(request)) {
        if (
          !/^(?:@[-\w.]+\/)?[\w-][\w.-]*(?:\/[\w.-]+)*$/u.test(request) ||
          request.split('/').includes('..')
        )
          throw new InputError('unsafe');
        unresolved.push(request);
        continue;
      }
      const path = await resolveConfig(local(posix.dirname(file), request), true);
      bases.push(await inherit(path, depth + 1));
    }
    current = file;
    heights.set(
      file,
      bases.reduce((height, base) => Math.max(height, 1 + (heights.get(base.file) ?? 0)), 0),
    );
    const project = settings(inputs.root, file, doc, bases, unresolved);
    configs.set(file, project);
    resolving.delete(file);
    return project;
  }

  async function visit(file: string, depth: number): Promise<void> {
    current = file;
    if (depth > 16) throw new InputError('limit');
    if (visiting.has(file)) throw new InputError('ambiguous');
    if (projects.has(file)) {
      if (depth + (referenceHeights.get(file) ?? 0) > 16) throw new InputError('limit');
      return;
    }
    visiting.add(file);
    const project = await inherit(file, 1);
    const refs = documents.get(file)?.['references'];
    const references = new Set<string>();
    if (refs !== undefined) {
      if (!Array.isArray(refs)) throw new InputError('invalid');
      for (const ref of refs) {
        current = file;
        const request = object(ref)['path'];
        if (typeof request !== 'string') throw new InputError('invalid');
        const path = local(posix.dirname(file), request);
        if (!references.has(path)) references.add(await resolveConfig(path, false));
      }
    }
    configs.set(file, { ...project, references: [...references] });
    for (const path of references) await visit(path, depth + 1);
    referenceHeights.set(
      file,
      Math.max(0, ...[...references].map((ref) => 1 + (referenceHeights.get(ref) ?? 0))),
    );
    visiting.delete(file);
    projects.add(file);
  }

  function skipVariant(error: unknown): void {
    if (error instanceof InputError && error.reason === 'limit') throw error;
    skipped.push({ file: current, reason: error instanceof InputError ? error.reason : 'invalid' });
  }

  try {
    if (root) await visit(root.file, 1);
    for (const input of inputs.selected) {
      if (input.family !== 'angular') continue;
      for (const [pointer, target] of input.targets) {
        current = input.file;
        if (pointer.endsWith('/serve')) continue;
        const id = pointer.split('/')[2]?.replaceAll('~1', '/').replaceAll('~0', '~');
        if (!id) throw new InputError('invalid');
        const selections = angularSelections(input.targets, pointer, target, id);
        if (!selections.length) continue;
        const project = object(object(input.document['projects'])[id]);
        try {
          await directory(local('.', String(project['root']) || '.'));
          if (typeof project['sourceRoot'] === 'string')
            await directory(local('.', project['sourceRoot'] || '.'));
        } catch (error) {
          skipVariant(error);
          continue;
        }
        for (const selection of selections) {
          const tsConfig = selection.compiler.options['tsConfig'];
          if (typeof tsConfig !== 'string') continue;
          if (checked.has(tsConfig)) {
            if (checked.get(tsConfig) && selection.compiler.validBuilderOptions)
              angular.push(selection);
            continue;
          }
          const before = new Set(projects);
          const previousConfigs = new Map(configs);
          try {
            await visit(await resolveConfig(local('.', tsConfig), false), 1);
            checked.set(tsConfig, true);
            if (selection.compiler.validBuilderOptions) angular.push(selection);
          } catch (error) {
            // A failed reference tree must not leave partial projects or
            // recursion markers in the next independently selectable variant.
            for (const file of projects) if (!before.has(file)) projects.delete(file);
            checked.set(tsConfig, false);
            configs.clear();
            for (const [file, config] of previousConfigs) configs.set(file, config);
            visiting.clear();
            resolving.clear();
            skipVariant(error);
          }
        }
      }
    }
  } catch (error) {
    skipped.push({ file: current, reason: error instanceof InputError ? error.reason : 'invalid' });
    return { configs: new Map(), projects: [], skipped };
  }
  return {
    configs,
    ...(angular.length ? { angular } : {}),
    projects: [...configs.values()]
      .filter((p) => projects.has(p.file))
      .sort((a, b) => compareStrings(a.file, b.file)),
    skipped,
  };
}
