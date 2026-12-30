import { readdir, realpath } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { eligibleAngularTargets } from '../config/angularTargets.js';
import type { FrameworkInputs } from '../config/frameworkInputs.js';
import { matchesIgnoredPath } from '../config/ignorePaths.js';
import type { ProjectConfig } from '../config/readProjectConfig.js';
import { membership } from '../config/typescriptMembership.js';
import type { TypeScriptGraph } from '../config/typescriptGraph.js';
import type { ProjectManifest, ProjectManifestData } from '../scanner/projectManifest.js';
import {
  discoverSourceFiles,
  isSupportedFile,
  isTypeScriptSource,
  isTypeScriptDeclaration,
  sourceDiscoveryDefaults,
} from '../scanner/sourceFiles.js';
import { readConfigFile } from '../config/readConfigFile.js';
import { AnalysisError } from '../core/analysisError.js';
import { evidencePath } from '../core/evidence.js';
import {
  collectModuleSpecifiers,
  hasJsxTagHint,
  ModuleSpecifierError,
  type ModuleSpecifierOccurrence,
} from '../scanner/moduleSpecifiers.js';
import { projectImportResolver } from '../scanner/typescriptAliases.js';
import { componentLinks } from './angularAssets.js';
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

// A package boundary or compiler root vetoes exclusion. Otherwise keep the
// exact files that local imports and component metadata could still reach.
async function outputFiles(
  root: string,
  path: string,
  ignore: readonly string[],
  graph: TypeScriptGraph,
  optimizerCache: boolean,
): Promise<Set<string> | undefined> {
  const files = new Set<string>();
  const pending = [path];
  while (pending.length) {
    const dir = pending.pop();
    if (!dir) break;
    for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
      if (entry.name === 'package.json') {
        // Vite marks prebundled modules as ESM. No other package boundary is disposable.
        if (
          !optimizerCache ||
          !entry.isFile() ||
          !/^\.angular\/cache\/\d+\.\d+\.\d+\/[^/]+\/vite\/deps$/u.test(dir)
        )
          return;
        const marker = await readConfigFile(join(root, dir, entry.name), {
          canonical: true,
          maxBytes: 256,
        });
        if (!/^\s*\{\s*"type"\s*:\s*"module"\s*\}\s*$/u.test(marker.toString('utf8'))) return;
        continue;
      }
      if (entry.name === 'tsconfig.json' || entry.name === 'jsconfig.json') return;
      const child = dir + '/' + entry.name;
      if (matchesIgnoredPath(child, ignore)) continue;
      if (entry.isDirectory() && !excluded.has(entry.name)) pending.push(child);
      if (!entry.isFile()) continue;
      if (isSupportedFile(child) || /\.(?:json|css|scss|sass|less|html?)$/u.test(child))
        files.add(child);
      // TypeScript can select authored sources through an implicit include.
      if (
        (isSupportedFile(child) || child.endsWith('.json')) &&
        graph.projects.some((project) => membership(project, child))
      )
        return;
    }
  }
  return files;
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

// A files list describes roots only. Follow local edges before pruning outputs,
// including components reached through barrels. Never tokenize unreferenced bundles.
async function reachableInputs(
  manifest: ProjectManifest,
  displayRoot: string,
  graph: TypeScriptGraph,
  ignore: readonly string[],
  capture?: (file: string, bytes: Buffer) => void,
): Promise<Set<string>> {
  const files = new Map<string, boolean>();
  for (const absolute of await discoverSourceFiles(manifest.root, {
    ignorePaths: ignore,
    stopAtPackage: true,
  })) {
    files.set(evidencePath(manifest.root, absolute), true);
  }
  const reachable = new Set<string>();
  const imports = new Map<string, readonly ModuleSpecifierOccurrence[]>();
  for (const project of graph.projects) {
    const resolve = projectImportResolver(project, manifest, files);
    const pending = new Set<string>();
    for (const file of files.keys()) if (membership(project, file)) pending.add(file);
    for (const file of pending) {
      reachable.add(file);
      if (file.endsWith('.vue') || isTypeScriptDeclaration(file)) continue;
      let edges = imports.get(file);
      if (!edges) {
        const bytes = await readConfigFile(join(manifest.root, file), { canonical: true });
        capture?.(file, bytes);
        const source = bytes.toString('utf8');
        try {
          edges = collectModuleSpecifiers(source, {
            typescript: isTypeScriptSource(file),
            jsx: /\.[jt]sx$/u.test(file) || (/\.[cm]?js$/u.test(file) && hasJsxTagHint(source)),
            module: 'detect',
            inspectTokens(tokens) {
              if (!file.endsWith('.ts')) return;
              for (const link of componentLinks(tokens, source)) {
                if (link.kind === 'string')
                  reachable.add(posix.join(posix.dirname(file), link.value));
              }
            },
          });
        } catch (error) {
          if (error instanceof ModuleSpecifierError)
            throw AnalysisError.invalidSource(join(displayRoot, file), error);
          throw error;
        }
        imports.set(file, edges);
      }
      for (const { specifier, kind } of edges) {
        const target = resolve(file, specifier, kind);
        if (target) pending.add(target);
        if (project.options['resolveJsonModule'] === true && /^\.{1,2}\/.*\.json$/u.test(specifier))
          reachable.add(posix.join(posix.dirname(file), specifier));
      }
    }
  }
  return reachable;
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
  // A parent of the selected root may be an alias (e.g. /tmp on macOS).
  // Keep canonical checks below the root without changing reported paths.
  const root = await realpath(manifest.root);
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
      inventory.set(path, await owned(root, path, false).catch(() => false));
    }
  }
  const targets = eligibleAngularTargets(graph, inventory);
  if (!targets.length) return policy;
  const outputs = new Set<string>();
  const cache = cachePath(workspace.document);

  for (const { compiler } of targets) {
    if (!compiler.pointer.endsWith('/build')) continue;
    const value = outputBase(compiler.options['outputPath']);
    if (typeof value === 'string') outputs.add(posix.normalize(value).replace(/\/$/u, ''));
  }
  const optimizerCache =
    cache !== undefined &&
    posix.normalize(cache).replace(/\/$/u, '') === '.angular/cache' &&
    ![...outputs].some((output) => overlaps(output, '.angular/cache'));
  if (cache) outputs.add(posix.normalize(cache).replace(/\/$/u, ''));
  const paths = authoredPaths(workspace.document, graph);
  const ignored = [...policy.ignorePaths];
  const candidates = new Map<string, Set<string>>();
  for (const output of [...outputs].sort()) {
    if (
      !output ||
      matchesIgnoredPath(output, ignored) ||
      protectedOutput(output, raw, graph, 'angular') ||
      paths.some((path) => overlaps(output, path))
    )
      continue;
    try {
      if (!(await owned(root, output, true))) continue;
      const files = await outputFiles(
        root,
        output,
        policy.ignorePaths,
        graph,
        optimizerCache && output === '.angular/cache',
      );
      if (files) candidates.set(output, files);
    } catch {
      // If directory identity cannot be established, keep authored inputs visible.
    }
  }
  const reachable = [...candidates.values()].some((files) => files.size)
    ? await reachableInputs(
        { ...manifest, root },
        manifest.root,
        graph,
        policy.ignorePaths,
        capture,
      )
    : new Set<string>();
  for (const [output, files] of candidates) {
    if (!matchesIgnoredPath(output, ignored) && ![...files].some((file) => reachable.has(file)))
      ignored.push(output);
  }
  return ignored.length === policy.ignorePaths.length
    ? policy
    : { ...policy, ignorePaths: ignored.sort() };
}
