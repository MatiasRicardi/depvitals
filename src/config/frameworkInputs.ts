import { join } from 'node:path';
import { createSourcePositioner } from '../scanner/moduleSpecifiers.js';
import { isExactPackageRoot } from './ignoreDependencies.js';
import { compareStrings, jsonPointer, type FrameworkProof } from '../core/evidence.js';
import type { ProjectManifest } from '../scanner/projectManifest.js';
import { matchesIgnoredPath } from './ignorePaths.js';
import { InputError } from './inputError.js';
import { readLiteralConfig, type PluginCall } from './literalConfig.js';
import { readConfigFile } from './readConfigFile.js';
import type { ProjectConfig } from './readProjectConfig.js';
import { readFrameworkJson, ROOT_TSCONFIG_FILENAME } from './readRootTsconfig.js';

const limit = 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
type Family = 'vite' | 'next' | 'angular' | 'typescript';
export type ViteReactPlugin = {
  swc: boolean;
  classic: boolean;
  importSource: string | undefined;
  proof: FrameworkProof;
};
export type VueAutoImportConfig = {
  options: PluginCall['options'];
  proofs: ReadonlyMap<string, FrameworkProof>;
};
type Selected = {
  vueAutoImport?: VueAutoImportConfig;
  pageExtensions?: readonly string[];
  reactPlugin?: ViteReactPlugin;
  componentResolver?: FrameworkProof;
  family: Family;
  file: string;
  document: Readonly<Record<string, unknown>>;
  offsets: ReadonlyMap<string, number>;
  calls: readonly PluginCall[];
  /** Validated Angular target containers, keyed by their original workspace pointer. */
  targets: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
};
type Skipped = { file: string; reason: InputError['reason'] };

export type FrameworkInputs = {
  readonly excludedNextConfig?: boolean;
  readonly root: string;
  readonly selected: readonly Selected[];
  readonly skipped: readonly Skipped[];
};

// Custom roots and filters change which Vue subrequests Vite transforms.
// A literal call in another option (or a package declaration) is not a plugin.
export function vueJsxEnabled(inputs: FrameworkInputs): boolean {
  const vite = inputs.selected.find((input) => input.family === 'vite');
  if (!vite || 'root' in vite.document) return false;
  return vite.calls.some(
    (call) =>
      call.specifier === '@vitejs/plugin-vue-jsx' &&
      /^\/plugins\/\d+$/u.test(call.pointer) &&
      !('include' in call.options) &&
      !('exclude' in call.options),
  );
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError('invalid');
  return value as Record<string, unknown>;
}

function relative(value: unknown, allowRoot = false): void {
  if (typeof value !== 'string') throw new InputError('invalid');
  if (allowRoot && (value === '' || value === '.')) return;
  if (
    value.length === 0 ||
    value === '.' ||
    value.trim() !== value ||
    /[\\:]|\p{Cc}/u.test(value) ||
    value.startsWith('/') ||
    value.split('/').includes('..')
  )
    throw new InputError('unsafe');
}

// This stage validates workspace boundaries. Builder ownership and option
// precedence belong to the Angular detector, never to the config reader.
function workspace(doc: Record<string, unknown>): Selected['targets'] {
  const selected = new Map<string, Readonly<Record<string, unknown>>>();
  if ('cli' in doc) {
    const cli = record(doc['cli']);
    if ('cache' in cli) {
      const cache = record(cli['cache']);
      if ('path' in cache) relative(cache['path']);
    }
  }
  if (doc['version'] !== 1) throw new InputError('unsupported');
  for (const [id, entry] of Object.entries(record(doc['projects']))) {
    const project = record(entry);
    if (project['projectType'] === 'library') continue;
    if (project['projectType'] !== 'application' || !id) throw new InputError('invalid');
    relative(project['root'], true);
    if ('sourceRoot' in project) relative(project['sourceRoot'], true);
    if ('targets' in project && 'architect' in project) throw new InputError('ambiguous');
    const container = 'architect' in project ? 'architect' : 'targets';
    const targets = record(project[container]);
    for (const name of ['build', 'serve', 'test']) {
      if (!Object.hasOwn(targets, name)) continue;
      const target = record(targets[name]);
      if (typeof target['builder'] !== 'string') throw new InputError('invalid');
      selected.set(jsonPointer('projects', id, container, name), target);
      const variants =
        'configurations' in target ? Object.values(record(target['configurations'])) : [];
      if ('options' in target) variants.push(target['options']);
      for (const variant of variants) {
        const options = record(variant);
        for (const key of ['tsConfig', 'main', 'browser']) {
          if (key in options) relative(options[key]);
        }
        if ('outputPath' in options) {
          const path = options['outputPath'];
          relative(typeof path === 'string' ? path : record(path)['base']);
        }
      }
    }
  }
  return selected;
}

export function validateCompilerOptions(doc: Record<string, unknown>): void {
  if (!('compilerOptions' in doc)) return;
  const options = record(doc['compilerOptions']);
  if (!('paths' in options) || options['paths'] === null) return;
  const targets = Object.values(record(options['paths']));
  if (targets.length > 128) throw new InputError('limit');
  for (const paths of targets) {
    if (!Array.isArray(paths) || paths.some((path: unknown) => typeof path !== 'string'))
      throw new InputError('invalid');
    if (paths.length > 16) throw new InputError('limit');
  }
}

function reactPlugin(
  file: string,
  source: string,
  parsed: ReturnType<typeof readLiteralConfig>,
  active: readonly PluginCall[],
): ViteReactPlugin | undefined {
  const plugin = active.find(
    (call) =>
      call.specifier === '@vitejs/plugin-react' || call.specifier === '@vitejs/plugin-react-swc',
  );
  if (!plugin) return undefined;
  // Competing transforms disable React attribution only. The collector still
  // needs the selected Vue JSX call to bind TSX spans in single-file components.
  if (active.some((call) => call.specifier === '@vitejs/plugin-vue-jsx')) return undefined;
  // Only infer the default transform for the known application root and option set.
  if (
    'esbuild' in parsed.document ||
    'root' in parsed.document ||
    Object.keys(plugin.options).some((key) => key !== 'jsxRuntime' && key !== 'jsxImportSource')
  )
    throw new InputError('unsupported');
  const runtime = plugin.options['jsxRuntime'];
  const importSource = plugin.options['jsxImportSource'];
  if (runtime !== undefined && runtime !== 'classic' && runtime !== 'automatic')
    throw new InputError('invalid');
  const swc = plugin.specifier === '@vitejs/plugin-react-swc';
  if (runtime !== undefined && swc) throw new InputError('unsupported');
  if (
    importSource !== undefined &&
    (typeof importSource !== 'string' || !isExactPackageRoot(importSource))
  )
    throw new InputError('invalid');
  const offset =
    importSource === undefined
      ? plugin.offset
      : parsed.offsets.get(plugin.pointer + '/jsxImportSource');
  if (offset === undefined) throw new InputError('invalid');
  return {
    swc,
    classic: runtime === 'classic',
    importSource,
    proof: {
      file,
      position: createSourcePositioner(source)(offset),
      selector: importSource ?? plugin.specifier,
    },
  };
}

function vueAutoImport(
  file: string,
  source: string,
  parsed: ReturnType<typeof readLiteralConfig>,
  active: readonly PluginCall[],
): VueAutoImportConfig | undefined {
  const calls = active.filter((call) => call.specifier === 'unplugin-auto-import/vite');
  const call = calls[0];
  if (!call || calls.length !== 1) return undefined;
  const prefix = call.pointer + '/imports';
  const offsets: { pointer: string; offset: number; selector: string }[] = [];
  function record(entry: unknown, pointer: string): void {
    if (typeof entry === 'string') {
      const offset = parsed.offsets.get(prefix + pointer);
      if (offset !== undefined) offsets.push({ pointer, offset, selector: entry });
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      for (const key of Object.keys(entry)) {
        const path = pointer + jsonPointer(key);
        const offset = parsed.keyOffsets.get(prefix + path);
        if (offset !== undefined) offsets.push({ pointer: path, offset, selector: key });
      }
    }
  }
  const imports = call.options['imports'];
  if (Array.isArray(imports))
    imports.forEach((entry: unknown, i) => {
      record(entry, '/' + String(i));
    });
  else record(imports, '');
  const position = createSourcePositioner(source);
  const proofs = new Map<string, FrameworkProof>();
  for (const { pointer, offset, selector } of offsets.sort((a, b) => a.offset - b.offset))
    proofs.set(pointer, { file, position: position(offset), selector });
  return { options: call.options, proofs };
}

function parse(family: Family, file: string, bytes: Buffer): Selected {
  if (bytes.length > limit) throw new InputError('limit');
  const source = decoder.decode(bytes);
  if (family === 'vite' || family === 'next') {
    const parsed = readLiteralConfig(source, family === 'vite', file === 'next.config.ts');
    if (family === 'next' && 'distDir' in parsed.document) relative(parsed.document['distDir']);
    if (family === 'next' && 'pageExtensions' in parsed.document) {
      const list: unknown = parsed.document['pageExtensions'];
      if (!Array.isArray(list) || !list.length || list.length > 32)
        throw new InputError('unsupported');
      const pageExtensions: string[] = [];
      for (const suffix of list as unknown[]) {
        if (
          typeof suffix !== 'string' ||
          suffix.length > 80 ||
          !/^(?:[A-Za-z0-9_-]+\.)*[jt]sx?$/u.test(suffix)
        )
          throw new InputError('unsupported');
        if (
          pageExtensions.some(
            (other) =>
              other === suffix || other.endsWith('.' + suffix) || suffix.endsWith('.' + other),
          )
        )
          throw new InputError('ambiguous');
        pageExtensions.push(suffix);
      }
      return { family, file, ...parsed, pageExtensions, targets: new Map() };
    }
    if (family === 'vite' && 'plugins' in parsed.document) {
      const list = parsed.document['plugins'];
      if (!Array.isArray(list)) throw new InputError('invalid');
      const active = parsed.calls.filter(
        (call) => call.pointer.startsWith('/plugins/') && call.pointer.split('/').length === 3,
      );
      if (active.length !== list.length) throw new InputError('unsupported');
      const selectors = new Set<string>();
      for (const call of active) {
        const key =
          call.specifier === '@vitejs/plugin-react-swc' ? '@vitejs/plugin-react' : call.specifier;
        // Competing API auto-import calls invalidate this proof alone.
        if (key === 'unplugin-auto-import/vite') continue;
        if (selectors.has(key)) throw new InputError('ambiguous');
        selectors.add(key);
      }
      const plugin = reactPlugin(file, source, parsed, active);
      const autoImport = vueAutoImport(file, source, parsed, active);
      const components = active.find((call) => call.specifier === 'unplugin-vue-components/vite');
      const resolver =
        components &&
        parsed.calls.find(
          (call) =>
            call.pointer === components.pointer + '/resolvers/0' &&
            call.specifier === 'unplugin-vue-components/resolvers' &&
            call.imported === 'ElementPlusResolver',
        );
      const componentResolver =
        resolver &&
        Object.keys(resolver.options).every(
          (key) => key === 'importStyle' && resolver.options[key] === false,
        )
          ? {
              file,
              position: createSourcePositioner(source)(resolver.offset),
              selector: resolver.imported,
            }
          : undefined;
      return {
        family,
        file,
        ...parsed,
        ...(plugin ? { reactPlugin: plugin } : {}),
        ...(autoImport ? { vueAutoImport: autoImport } : {}),
        ...(componentResolver ? { componentResolver } : {}),
        targets: new Map(),
      };
    }
    return { family, file, ...parsed, targets: new Map() };
  }
  const document = readFrameworkJson(source.replace(/^\uFEFF/u, ''));
  if (family === 'typescript') validateCompilerOptions(document);
  const targets =
    family === 'angular' ? workspace(document) : new Map<string, Record<string, unknown>>();
  return { family, file, document, targets, calls: [], offsets: new Map() };
}

/** Only exact basenames from the validated root snapshot can reach a reader. */
export async function selectFrameworkInputs(
  manifest: ProjectManifest,
  policy: ProjectConfig,
  entries: readonly string[],
  ts: { bytes?: Buffer; unsafe?: boolean },
  capture?: (file: string, bytes: Buffer) => void,
): Promise<FrameworkInputs> {
  const selected: Selected[] = [];
  const skipped: Skipped[] = [];
  const candidates: Record<Family, string[]> = {
    angular: ['angular.json'],
    typescript: [
      entries.includes(ROOT_TSCONFIG_FILENAME) ? ROOT_TSCONFIG_FILENAME : 'jsconfig.json',
    ],
    next: ['next.config.js', 'next.config.mjs', 'next.config.ts'],
    vite: ['vite.config.js', 'vite.config.mjs', 'vite.config.ts', 'vite.config.mts'],
  };
  for (const family of Object.keys(candidates) as Family[]) {
    const files = candidates[family].filter(
      (file) => entries.includes(file) && !matchesIgnoredPath(file, policy.ignorePaths),
    );
    for (const file of files) {
      if (files.length > 1) {
        skipped.push({ file, reason: 'ambiguous' });
        continue;
      }
      try {
        const bytes =
          file === ROOT_TSCONFIG_FILENAME
            ? ts.bytes
            : await readConfigFile(join(manifest.root, file), { maxBytes: limit });
        if (!bytes) throw new InputError(ts.unsafe ? 'unsafe' : 'invalid');
        capture?.(file, bytes);
        selected.push(parse(family, file, bytes));
      } catch (error) {
        skipped.push({ file, reason: error instanceof InputError ? error.reason : 'invalid' });
      }
    }
  }
  skipped.sort((a, b) => compareStrings(a.file, b.file));
  const excludedNextConfig = candidates.next.some(
    (file) => entries.includes(file) && matchesIgnoredPath(file, policy.ignorePaths),
  );
  return {
    root: manifest.root,
    selected,
    skipped,
    ...(excludedNextConfig ? { excludedNextConfig: true } : {}),
  };
}
