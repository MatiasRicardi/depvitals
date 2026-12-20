import { constants, lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { compareStrings, jsonPointer } from '../core/evidence.js';
import type { ProjectManifest } from '../scanner/projectManifest.js';
import { matchesIgnoredPath } from './ignorePaths.js';
import { InputError } from './inputError.js';
import { readLiteralConfig, type PluginCall } from './literalConfig.js';
import type { ProjectConfig } from './readProjectConfig.js';
import { readFrameworkJson, ROOT_TSCONFIG_FILENAME } from './readRootTsconfig.js';

const limit = 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
type Family = 'vite' | 'next' | 'angular' | 'typescript';
type Selected = {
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
  readonly root: string;
  readonly selected: readonly Selected[];
  readonly skipped: readonly Skipped[];
};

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

function compilerOptions(doc: Record<string, unknown>): void {
  if (!('compilerOptions' in doc)) return;
  const options = record(doc['compilerOptions']);
  if (!('paths' in options)) return;
  const targets = Object.values(record(options['paths']));
  if (targets.length > 128) throw new InputError('limit');
  for (const paths of targets) {
    if (!Array.isArray(paths) || paths.some((path: unknown) => typeof path !== 'string'))
      throw new InputError('invalid');
    if (paths.length > 16) throw new InputError('limit');
  }
}

function parse(family: Family, file: string, bytes: Buffer): Selected {
  if (bytes.length > limit) throw new InputError('limit');
  const source = decoder.decode(bytes);
  if (family === 'vite' || family === 'next') {
    const parsed = readLiteralConfig(source, family === 'vite');
    if (family === 'next' && 'distDir' in parsed.document) relative(parsed.document['distDir']);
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
        if (selectors.has(key)) throw new InputError('ambiguous');
        selectors.add(key);
      }
    }
    return { family, file, ...parsed, targets: new Map() };
  }
  const document = readFrameworkJson(source.replace(/^\uFEFF/u, ''));
  if (family === 'typescript') compilerOptions(document);
  const targets =
    family === 'angular' ? workspace(document) : new Map<string, Record<string, unknown>>();
  return { family, file, document, targets, calls: [], offsets: new Map() };
}

async function readOptional(path: string): Promise<Buffer> {
  const stat = await lstat(path);
  if (!stat.isFile()) throw new InputError('unsafe');
  if (stat.size > limit) throw new InputError('limit');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await file.stat();
    if (!current.isFile() || stat.ino !== current.ino || stat.dev !== current.dev)
      throw new InputError('unsafe');
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== stat.size) throw new InputError('invalid');
    return bytes.subarray(0, length);
  } finally {
    await file.close();
  }
}

/** Only exact basenames from the validated root snapshot can reach a reader. */
export async function selectFrameworkInputs(
  manifest: ProjectManifest,
  policy: ProjectConfig,
  entries: readonly string[],
  ts: { bytes?: Buffer; unsafe?: boolean },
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
            : await readOptional(join(manifest.root, file));
        if (!bytes) throw new InputError(ts.unsafe ? 'unsafe' : 'invalid');
        selected.push(parse(family, file, bytes));
      } catch (error) {
        skipped.push({ file, reason: error instanceof InputError ? error.reason : 'invalid' });
      }
    }
  }
  skipped.sort((a, b) => compareStrings(a.file, b.file));
  return { root: manifest.root, selected, skipped };
}
