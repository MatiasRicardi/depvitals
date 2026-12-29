import { posix } from 'node:path';
import { isTypeScriptSource } from '../scanner/sourceFiles.js';
import type { TypeScriptGraph, TypeScriptProject } from './typescriptGraph.js';

const packageFolders = new Set(['node_modules', 'bower_components', 'jspm_packages']);

// Match stars without compiling untrusted patterns into regular expressions.
// A star consumes characters in one segment, ** consumes whole directories.
function wildcard(
  pattern: string | readonly string[],
  value: string | readonly string[],
  star: string,
  accept: (a: string, b: string) => boolean,
  canConsume?: (index: number) => boolean,
): boolean {
  let p = 0,
    v = 0,
    retry = -1,
    start = 0;
  while (v < value.length) {
    const a = pattern[p],
      b = value[v];
    if (a === star) {
      retry = p++;
      start = v;
    } else if (a !== undefined && b !== undefined && accept(a, b)) {
      p++;
      v++;
    } else if (retry >= 0) {
      if (canConsume && !canConsume(start)) return false;
      p = retry + 1;
      v = ++start;
    } else return false;
  }
  while (pattern[p] === star) p++;
  return p === pattern.length;
}

function match(pattern: string, file: string, exclude: boolean): boolean {
  const parts = pattern === '.' ? [] : pattern.split('/');
  const leaf = parts.at(-1) ?? '';
  if (!exclude && !/[.*?]/u.test(leaf)) parts.push('**', '*');
  if (exclude) parts.push('**');
  const segments = file.split('/');
  const filename = segments.at(-1);
  return wildcard(
    parts,
    segments,
    '**',
    (a, b) => {
      if (!exclude && b.startsWith('.') && !a.startsWith('.')) return false;
      if (!exclude && packageFolders.has(b) && a !== b) return false;
      // A star cannot consume the dot starting a final .min.js suffix.
      // A literal dot or question mark can still match that position.
      const restricted = !exclude && b === filename && b.endsWith('.min.js');
      return wildcard(
        a,
        b,
        '*',
        (x, y) => x === '?' || x === y,
        restricted ? (index) => index !== b.length - '.min.js'.length : undefined,
      );
    },
    exclude
      ? undefined
      : (index) => {
          const segment = segments[index];
          return segment !== undefined && !segment.startsWith('.') && !packageFolders.has(segment);
        },
  );
}

// The compiler host retains explicit JSON globs in addition to graph roots.
export function jsonIncludes(project: TypeScriptProject): readonly string[] | undefined {
  return project.options['resolveJsonModule'] === true
    ? project.include?.filter((pattern) => pattern.endsWith('.json'))
    : undefined;
}

export function membership(
  project: TypeScriptProject,
  file: string,
): 'explicit' | 'glob' | undefined {
  const { options, files, include, exclude } = project;
  if (files?.includes(file)) return 'explicit';
  const json = file.endsWith('.json');
  const allowJs =
    options['allowJs'] === true ||
    (options['allowJs'] === undefined && options['checkJs'] === true);
  if (
    !json &&
    !isTypeScriptSource(file) &&
    !file.endsWith('.vue') &&
    !(allowJs && /\.(?:[cm]?js|jsx)$/u.test(file))
  )
    return undefined;
  const patterns = json
    ? (jsonIncludes(project) ?? [])
    : (include ?? (files ? [] : [posix.join(posix.dirname(project.file), '**/*')]));
  if (!patterns.some((pattern) => match(pattern, file, false))) return undefined;
  const denied =
    exclude ??
    [options['outDir'], options['declarationDir']].filter(
      (x): x is string => typeof x === 'string',
    );
  if (denied.some((pattern) => match(pattern, file, true))) return undefined;
  return 'glob';
}

// Only a sibling in the same project can suppress a glob match. Explicit files
// survive even when a higher priority extension exists.
function shadowed(project: TypeScriptProject, file: string, owned: ReadonlySet<string>): boolean {
  const suffix = /\.d\.[cm]?ts$|\.[cm]?[jt]sx?$/u.exec(file)?.[0];
  if (!suffix) return false;
  const order =
    suffix.endsWith('mts') || suffix === '.mjs'
      ? ['.mts', '.d.mts', '.mjs']
      : suffix.endsWith('cts') || suffix === '.cjs'
        ? ['.cts', '.d.cts', '.cjs']
        : ['.ts', '.tsx', '.d.ts', '.js', '.jsx'];
  for (const other of order) {
    if (other === suffix) break;
    if (other === '.d.ts' && (suffix === '.js' || suffix === '.jsx')) continue;
    const sibling = file.slice(0, -suffix.length) + other;
    if (owned.has(sibling) && membership(project, sibling)) return true;
  }
  return false;
}

function signature(project: TypeScriptProject): string {
  const { options, origins } = project;
  const paths = options['paths'];
  const origin = origins.get('paths');
  const base = options['baseUrl'] ?? (origin ? posix.dirname(origin) : undefined);
  const lower = (key: string): string | undefined =>
    typeof options[key] === 'string' ? options[key].toLowerCase() : undefined;
  const mode = lower('moduleResolution');
  return JSON.stringify([
    lower('module'),
    mode === 'node' ? 'node10' : mode,
    base,
    paths,
    lower('jsx'),
    options['jsxImportSource'] === '' ? undefined : options['jsxImportSource'],
    options['resolveJsonModule'] ?? false,
    options['customConditions'],
    options['moduleSuffixes'],
    options['rootDirs'],
    options['resolvePackageJsonExports'],
    options['resolvePackageJsonImports'],
    options['typeRoots'],
    options['noResolve'] ?? false,
    options['preserveSymlinks'] ?? false,
    project.unresolvedBases,
  ]);
}

export type SourceProjects = {
  readonly candidates: readonly TypeScriptProject[];
  readonly selected?: TypeScriptProject;
  readonly ambiguous: boolean;
};

/** Apply only to the caller's discovered, policy-filtered sources. Never rescan the tree. */
export function sourceProjects(
  graph: TypeScriptGraph,
  file: string,
  owned: ReadonlySet<string>,
): SourceProjects {
  const candidates: TypeScriptProject[] = [];
  if (!owned.has(file)) return { candidates, ambiguous: false };
  let explicit = false;
  let deepest = -1;
  let selected: TypeScriptProject | undefined;
  let ambiguous = false;
  for (const project of graph.projects) {
    const via = membership(project, file);
    if (!via || (via === 'glob' && shadowed(project, file, owned))) continue;
    candidates.push(project);
    const dir = posix.dirname(project.file);
    const depth = dir === '.' ? 0 : file.startsWith(dir + '/') ? dir.split('/').length : -1;
    const direct = via === 'explicit';
    if (!selected || (direct && !explicit) || (direct === explicit && depth > deepest)) {
      selected = project;
      deepest = depth;
      explicit = direct;
      ambiguous = false;
    } else if (
      direct === explicit &&
      depth === deepest &&
      signature(project) !== signature(selected)
    ) {
      ambiguous = true;
    }
  }
  return { candidates, ambiguous, ...(ambiguous || !selected ? {} : { selected }) };
}
