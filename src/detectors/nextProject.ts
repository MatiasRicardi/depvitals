import { readdir } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { FrameworkInputs } from '../config/frameworkInputs.js';
import { membership, jsonIncludes } from '../config/typescriptMembership.js';
import { matchesIgnoredPath } from '../config/ignorePaths.js';
import { readConfigFile } from '../config/readConfigFile.js';
import type { ProjectConfig } from '../config/readProjectConfig.js';
import type { TypeScriptGraph } from '../config/typescriptGraph.js';
import { evidencePath } from '../core/evidence.js';
import { collectModuleSpecifiers, hasJsxTagHint } from '../scanner/moduleSpecifiers.js';
import type { ProjectManifest, ProjectManifestData } from '../scanner/projectManifest.js';
import { discoverSourceFiles, sourceDiscoveryDefaults } from '../scanner/sourceFiles.js';
import { NextRoutes } from './nextRuntime.js';

export function nextRoutes(
  manifest: ProjectManifest,
  inputs: FrameworkInputs,
): NextRoutes | undefined {
  if (
    inputs.excludedNextConfig ||
    inputs.skipped.some((input) => input.file.startsWith('next.config.'))
  )
    return undefined;
  const config = inputs.selected.find((input) => input.family === 'next');
  return new NextRoutes(manifest.scripts, config?.pageExtensions);
}

export function overlaps(output: string, path: string): boolean {
  const local = posix.normalize(path).replace(/\/$/u, '');
  // Export targets may substitute multiple path segments for '*'. Only
  // the portion before the first wildcard constrains the directory.
  const star = local.indexOf('*');
  if (star >= 0) {
    const prefix = local.slice(0, star);
    return output.startsWith(prefix) || prefix.startsWith(output + '/');
  }
  return (
    local === '.' ||
    local === output ||
    local.startsWith(output + '/') ||
    output.startsWith(local + '/')
  );
}

export function protectedOutput(
  output: string,
  raw: ProjectManifestData['raw'],
  graph: TypeScriptGraph,
  framework: 'next' | 'angular',
): boolean {
  const parts = output.split('/');
  if (
    graph.skipped.length ||
    output.length > 512 ||
    parts.some(
      (part) =>
        !/^[-.\w]+$/u.test(part) ||
        part === '.' ||
        part === '..' ||
        sourceDiscoveryDefaults().excludedDirectories.includes(part),
    )
  )
    return true;
  if (
    /^(?:app|pages|src|public|components|lib|styles|assets|packages|test|tests|scripts|config)(?:\/|$)/iu.test(
      output,
    )
  )
    return true;
  const paths: unknown[] = [
    raw['main'],
    raw['module'],
    raw['types'],
    raw['typings'],
    raw['exports'],
    raw['bin'],
    raw['browser'],
  ];
  for (const project of graph.configs.values()) {
    paths.push(
      project.file,
      project.files,
      project.options['rootDir'],
      project.options['rootDirs'],
      project.options['typeRoots'],
      project.options['baseUrl'],
    );
    for (const pattern of project.include ?? []) {
      const prefix = pattern.split(/[*?]/u)[0] ?? '';
      if (
        prefix &&
        overlaps(output, prefix) &&
        (framework !== 'next' || !prefix.startsWith(output + '/types/'))
      )
        return true;
    }
    const aliases = project.options['paths'];
    if (aliases && typeof aliases === 'object') {
      const baseUrl = project.options['baseUrl'];
      const base =
        typeof baseUrl === 'string'
          ? baseUrl
          : posix.dirname(project.origins.get('paths') ?? project.file);
      for (const targets of Object.values(aliases) as unknown[]) {
        if (Array.isArray(targets))
          for (const value of targets as unknown[])
            if (typeof value === 'string') {
              const prefix = posix.join(base, value.split('*')[0] ?? '');
              // A catch-all alias with no fixed target directory is not a source root.
              if (!value.includes('*') || posix.normalize(prefix).replace(/\/$/u, '') !== '.')
                paths.push(prefix);
            }
      }
    }
  }
  while (paths.length) {
    const value: unknown = paths.pop();
    if (typeof value === 'string' && overlaps(output, value)) return true;
    if (value && typeof value === 'object')
      for (const child of Object.values(value) as unknown[]) paths.push(child);
  }
  return false;
}

// Next 15.3.2 emits these declarations and route guards. An include
// pattern alone is not proof that a file in types/ came from Next.
async function generatedType(file: string, path: string): Promise<boolean> {
  const guard = /^types\/app\/(?:[^/]+\/)*(?:page|layout|route)\.ts$/u.test(path);
  if (!guard && path !== 'types/cache-life.d.ts' && path !== 'types/link.d.ts') return false;
  const source = (await readConfigFile(file, { maxBytes: 1024 * 1024 })).toString('utf8');
  if (guard)
    return (
      source.startsWith('// File: ') &&
      source.includes("import * as entry from '") &&
      source.includes("type TEntry = typeof import('") &&
      source.includes('checkFields<Diff<')
    );
  if (path === 'types/cache-life.d.ts')
    return (
      source.startsWith('// Type definitions for Next.js cacheLife configs') &&
      source.includes("declare module 'next/cache'")
    );
  return (
    source.startsWith('// Type definitions for Next.js routes') &&
    source.includes('declare namespace __next_route_internal_types__')
  );
}

// A build manifest identifies the output tree, not every file below it.
// Limit the JS exception to Next chunk and manifest names and webpack entries.
async function generatedScript(file: string, path: string): Promise<boolean> {
  if (/^static\/(?:chunks\/.+-[a-f0-9]{16}|[^/]+\/_(?:ssg|build)Manifest)\.js$/u.test(path))
    return true;
  if (!path.startsWith('server/') || !path.endsWith('.js')) return false;
  if (
    /^server\/(?:webpack-runtime|[^/]+-manifest|chunks\/\d+|app\/.+_client-reference-manifest)\.js$/u.test(
      path,
    )
  )
    return true;
  if (!/^server\/(?:pages|app)\//u.test(path)) return false;
  const source = (await readConfigFile(file, { maxBytes: 8 * 1024 * 1024 })).toString(
    'utf8',
    0,
    512,
  );
  return source.includes('.ids=[') && source.includes('.modules={');
}

// Require exact real directory entries at every level. A Next build writes
// its own one-field CommonJS manifest next to its build and routes manifests.
async function outputExclusions(
  root: string,
  output: string,
  graph: TypeScriptGraph,
  policy: ProjectConfig,
): Promise<string[]> {
  let directory = root;
  for (const part of output.split('/')) {
    const entries = await readdir(directory, { withFileTypes: true });
    if (directory !== root && entries.some((e) => e.name === 'package.json')) return [];
    if (!entries.some((e) => e.name === part && e.isDirectory())) return [];
    directory = join(directory, part);
  }
  const entries = await readdir(directory, { withFileTypes: true });
  if (entries.some((e) => e.name === 'tsconfig.json' || e.name === 'jsconfig.json')) return [];
  const marked = entries.some((e) => e.name === 'package.json');
  if (marked) {
    if (
      !['build-manifest.json', 'routes-manifest.json'].every((name) =>
        entries.some((e) => e.name === name && e.isFile()),
      )
    )
      return [];
    const bytes = await readConfigFile(join(directory, 'package.json'), { maxBytes: 128 });
    if (!/^\s*\{\s*"type"\s*:\s*"commonjs"\s*\}\s*$/u.test(bytes.toString('utf8'))) return [];
  }
  const projects = graph.projects.filter((project) =>
    project.include === undefined ? !project.files : project.include.length > 0,
  );
  if (!projects.length) return [output];
  const files = await discoverSourceFiles(directory, {
    includeJsonInputs: projects.some((project) => jsonIncludes(project)?.length),
    ignorePaths: policy.ignorePaths
      .filter((rule) => rule.startsWith(output + '/'))
      .map((rule) => rule.slice(output.length + 1)),
  });
  // Even a marked build may contain authored files when cleanDistDir is
  // disabled. In a mixed tree exclude only identifiable build products.
  const generated: string[] = [];
  let authored = false;
  for (const file of files) {
    const name = evidencePath(root, file);
    const path = evidencePath(directory, file);
    if ((marked && (await generatedScript(file, path))) || (await generatedType(file, path))) {
      generated.push(name);
    } else if (projects.some((project) => membership(project, name))) authored = true;
  }
  return authored ? generated : [output];
}

// Only a custom output requires a route preflight. Use the same discovery,
// export parser and policy as the scan, before enumerating any output files.
export async function nextPolicy(
  manifest: ProjectManifest,
  raw: ProjectManifestData['raw'],
  policy: ProjectConfig,
  inputs: FrameworkInputs,
  graph: TypeScriptGraph,
  capture?: (file: string, bytes: Buffer) => void,
): Promise<ProjectConfig> {
  const output = inputs.selected.find((input) => input.family === 'next')?.document['distDir'];
  if (
    typeof output !== 'string' ||
    matchesIgnoredPath(output, policy.ignorePaths) ||
    protectedOutput(output, raw, graph, 'next')
  )
    return policy;
  const routes = nextRoutes(manifest, inputs);
  if (!routes?.hasCommand) return policy;
  const files = await discoverSourceFiles(manifest.root, {
    onRootDirectory: (name) => {
      routes.rootDirectory(name);
    },
    stopAtPackage: true,
    descend: (path) => path === 'src' || /^(?:src\/)?(?:app|pages)(?:\/|$)/u.test(path),
    ignorePaths: policy.ignorePaths,
  });
  for (const file of files) {
    const name = evidencePath(manifest.root, file);
    const inspectTokens = routes.inspector(name);
    if (!inspectTokens) continue;
    const bytes = await readConfigFile(file);
    capture?.(name, bytes);
    const source = bytes.toString('utf8');
    try {
      collectModuleSpecifiers(source, {
        inspectTokens,
        typescript: /\.tsx?$/u.test(name),
        jsx: /\.[jt]sx$/u.test(name) || (name.endsWith('.js') && hasJsxTagHint(source)),
        module:
          name.endsWith('.js') && !manifest.packageType
            ? 'detect'
            : manifest.packageType === 'module',
      });
    } catch {
      // The regular source pass reports syntax errors with the original path.
      return policy;
    }
  }
  if (!routes.identified) return policy;
  try {
    const excluded = await outputExclusions(manifest.root, output, graph, policy);
    if (excluded.length)
      return { ...policy, ignorePaths: [...policy.ignorePaths, ...excluded].sort() };
  } catch {
    // Uncertain directory identity must not remove a source from the scan.
  }
  return policy;
}
