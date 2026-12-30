import { readdir } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { eligibleAngularTargets } from '../config/angularTargets.js';
import type { FrameworkInputs } from '../config/frameworkInputs.js';
import { matchesIgnoredPath } from '../config/ignorePaths.js';
import type { ProjectConfig } from '../config/readProjectConfig.js';
import { membership } from '../config/typescriptMembership.js';
import type { TypeScriptGraph } from '../config/typescriptGraph.js';
import type { ProjectManifest, ProjectManifestData } from '../scanner/projectManifest.js';
import { isSupportedFile, sourceDiscoveryDefaults } from '../scanner/sourceFiles.js';
import { nextPolicy, overlaps, protectedOutput } from './nextProject.js';

type Data = Readonly<Record<string, unknown>>;
function record(value: unknown): Data | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Data) : undefined;
}

function cachePath(document: Data): string | undefined {
  const cache = record(record(document['cli'])?.['cache']);
  if (!cache) return '.angular/cache';
  if (cache['enabled'] !== undefined && cache['enabled'] !== true) return;
  if (
    cache['environment'] !== undefined &&
    (typeof cache['environment'] !== 'string' ||
      !['local', 'ci', 'all'].includes(cache['environment']))
  )
    return;
  if (Object.keys(cache).some((k) => !['enabled', 'environment', 'path'].includes(k))) return;
  const path = cache['path'];
  return typeof path === 'string' ? path : '.angular/cache';
}

function outputBase(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  const output = record(value);
  if (!output || typeof output['base'] !== 'string') return;
  for (const [key, name] of Object.entries(output)) {
    if (key === 'base') continue;
    if (
      !['browser', 'server', 'media'].includes(key) ||
      typeof name !== 'string' ||
      (key === 'media' && !name) ||
      name === '.' ||
      name === '..' ||
      !/^[-\w.]*$/u.test(name)
    )
      return;
  }
  return output['base'];
}

const excluded = new Set(sourceDiscoveryDefaults().excludedDirectories);

// Probe only exact entries under the workspace, without following symlinks
// or enumerating unrelated directories before the effective scan policy exists.
async function owned(root: string, path: string, directory: boolean): Promise<boolean> {
  let parent = root;
  const parts = path.split('/');
  for (const [i, part] of parts.entries()) {
    if (!part || part === '.' || part === '..' || excluded.has(part)) return false;
    const entries = await readdir(parent, { withFileTypes: true });
    if (i && entries.some((e) => e.name === 'package.json')) return false;
    const entry = entries.find((e) => e.name === part);
    if (!directory && i === parts.length - 1) return !!entry?.isFile();
    if (!entry?.isDirectory()) return false;
    parent = join(parent, part);
  }
  return true;
}

// An output cannot swallow a nested package or an independent compiler project.
async function separateTree(
  root: string,
  path: string,
  ignore: readonly string[],
  graph: TypeScriptGraph,
): Promise<boolean> {
  const pending = [path];
  while (pending.length) {
    const dir = pending.pop();
    if (!dir) break;
    for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
      if (['package.json', 'tsconfig.json', 'jsconfig.json'].includes(entry.name)) return true;
      const child = dir + '/' + entry.name;
      if (matchesIgnoredPath(child, ignore)) continue;
      if (entry.isDirectory() && !excluded.has(entry.name)) pending.push(child);
      // A wildcard with no fixed prefix can still select authored sources.
      if (
        entry.isFile() &&
        isSupportedFile(child) &&
        graph.projects.some((project) => project.include?.length && membership(project, child))
      )
        return true;
    }
  }
  return false;
}

function authoredPaths(document: Data, graph: TypeScriptGraph): string[] {
  const paths: string[] = [];
  function add(value: unknown): void {
    if (
      typeof value === 'string' &&
      value &&
      !value.startsWith('node_modules/') &&
      !value.includes('://')
    )
      paths.push(value);
  }
  for (const item of Object.values(record(document['projects']) ?? {})) {
    const project = record(item);
    if (!project) continue;
    add(project['sourceRoot']);
    const root = project['root'];
    if (typeof root === 'string' && root && root !== '.' && !project['sourceRoot']) add(root);
  }
  for (const { compiler } of graph.angular ?? []) {
    const opts = compiler.options;
    for (const key of ['main', 'browser', 'server', 'tsConfig', 'webWorkerTsConfig', 'karmaConfig'])
      add(opts[key]);
    const index = opts['index'];
    add(record(index)?.['input'] ?? index);
    add(record(opts['ssr'])?.['entry']);
    add(record(opts['prerender'])?.['routesFile']);
    const includePaths = record(opts['stylePreprocessorOptions'])?.['includePaths'];
    if (Array.isArray(includePaths)) for (const path of includePaths) add(path);
    for (const key of ['styles', 'scripts', 'polyfills', 'assets', 'fileReplacements']) {
      const items = opts[key];
      for (const item of Array.isArray(items) ? (items as unknown[]) : [items]) {
        const object = record(item);
        if (!object) add(item);
        else {
          add(object['input']);
          add(object['replace']);
          add(object['with']);
        }
      }
    }
  }
  return paths;
}

// Static scans and compiler snapshots must see the same generated directories.
export async function frameworkPolicy(
  manifest: ProjectManifest,
  raw: ProjectManifestData['raw'],
  original: ProjectConfig,
  inputs: FrameworkInputs,
  graph: TypeScriptGraph,
  capture?: (file: string, bytes: Buffer) => void,
): Promise<ProjectConfig> {
  const policy = await nextPolicy(manifest, raw, original, inputs, graph, capture);
  const workspace = inputs.selected.find((i) => i.family === 'angular');
  if (!workspace || !graph.angular?.length || graph.skipped.length) return policy;
  const inventory = new Map<string, boolean>();
  for (const { compiler } of graph.angular) {
    for (const key of ['main', 'browser']) {
      const value = compiler.options[key];
      if (typeof value !== 'string') continue;
      const path = posix.normalize(value);
      if (
        inventory.has(path) ||
        !isSupportedFile(path) ||
        matchesIgnoredPath(path, policy.ignorePaths)
      )
        continue;
      inventory.set(path, await owned(manifest.root, path, false).catch(() => false));
    }
  }
  const targets = eligibleAngularTargets(graph, inventory);
  if (!targets.length) return policy;
  const outputs = new Set<string>();
  const cache = cachePath(workspace.document);
  if (cache) outputs.add(cache);
  for (const { compiler } of targets) {
    if (!compiler.pointer.endsWith('/build')) continue;
    const value = outputBase(compiler.options['outputPath']);
    if (typeof value === 'string') outputs.add(value);
  }
  const paths = authoredPaths(workspace.document, graph);
  const ignored = [...policy.ignorePaths];
  for (const value of [...outputs].sort()) {
    const output = posix.normalize(value).replace(/\/$/u, '');
    if (
      !output ||
      matchesIgnoredPath(output, ignored) ||
      protectedOutput(output, raw, graph, 'angular') ||
      paths.some((path) => overlaps(output, path))
    )
      continue;
    try {
      if (
        (await owned(manifest.root, output, true)) &&
        !(await separateTree(manifest.root, output, policy.ignorePaths, graph))
      )
        ignored.push(output);
    } catch {
      // If directory identity cannot be established, keep authored inputs visible.
    }
  }
  return ignored.length === policy.ignorePaths.length
    ? policy
    : { ...policy, ignorePaths: ignored.sort() };
}
