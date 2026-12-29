import { readdir } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { FrameworkInputs } from '../config/frameworkInputs.js';
import { membership } from '../config/typescriptMembership.js';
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

function overlaps(output: string, path: string): boolean {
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

function protectedOutput(
  output: string,
  raw: ProjectManifestData['raw'],
  graph: TypeScriptGraph,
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
      if (prefix && overlaps(output, prefix) && !prefix.startsWith(output + '/types/')) return true;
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

// Require exact real directory entries at every level. A Next build writes
// its own one-field CommonJS manifest next to its build and routes manifests.
async function outputDirectory(
  root: string,
  output: string,
  graph: TypeScriptGraph,
  policy: ProjectConfig,
): Promise<boolean> {
  let directory = root;
  for (const part of output.split('/')) {
    const entries = await readdir(directory, { withFileTypes: true });
    if (directory !== root && entries.some((e) => e.name === 'package.json')) return false;
    if (!entries.some((e) => e.name === part && e.isDirectory())) return false;
    directory = join(directory, part);
  }
  const entries = await readdir(directory, { withFileTypes: true });
  if (entries.some((e) => e.name === 'tsconfig.json' || e.name === 'jsconfig.json')) return false;
  if (!entries.some((e) => e.name === 'package.json')) {
    // A broad include such as **/*.ts can select authored files inside
    // an otherwise unmarked output. Check filenames without reading contents.
    const projects = graph.projects.filter((project) =>
      project.include?.some((pattern) => /[*?]/u.test(pattern)),
    );
    if (!projects.length) return true;
    const files = await discoverSourceFiles(directory, {
      ignorePaths: policy.ignorePaths
        .filter((rule) => rule.startsWith(output + '/'))
        .map((rule) => rule.slice(output.length + 1)),
    });
    for (const file of files) {
      const name = evidencePath(root, file);
      for (const project of projects) {
        // Next adds its own generated type glob to the application's includes.
        if (
          name.startsWith(output + '/types/') &&
          name.endsWith('.ts') &&
          project.include?.includes(output + '/types/**/*.ts')
        )
          continue;
        if (membership(project, name)) return false;
      }
    }
    return true;
  }
  if (
    !['build-manifest.json', 'routes-manifest.json'].every((name) =>
      entries.some((e) => e.name === name && e.isFile()),
    )
  )
    return false;
  const bytes = await readConfigFile(join(directory, 'package.json'), { maxBytes: 128 });
  return /^\s*\{\s*"type"\s*:\s*"commonjs"\s*\}\s*$/u.test(bytes.toString('utf8'));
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
    protectedOutput(output, raw, graph)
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
    if (await outputDirectory(manifest.root, output, graph, policy))
      return { ...policy, ignorePaths: [...policy.ignorePaths, output].sort() };
  } catch {
    // Uncertain directory identity must not remove a source from the scan.
  }
  return policy;
}
