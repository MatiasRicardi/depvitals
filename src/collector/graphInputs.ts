/** Data-only graph snapshot shared by the worker and the saved artifact reader. */
import { lstat, readdir, realpath } from 'node:fs/promises';
import { join, relative, sep, isAbsolute } from 'node:path';
import { selectFrameworkInputs } from '../config/frameworkInputs.js';
import { readTypeScriptGraph, type TypeScriptProject } from '../config/typescriptGraph.js';
import { sourceProjects } from '../config/typescriptMembership.js';
import { compareStrings, evidencePath } from '../core/evidence.js';
import { collectVueScriptSpans } from '../scanner/vueScriptSpans.js';
import { isTypeScriptDeclaration, isTypeScriptSource } from '../scanner/sourceFiles.js';
import type { ProjectManifest } from '../scanner/projectManifest.js';
import type { ProjectConfig } from '../config/readProjectConfig.js';
import { decodeText, InvalidEvidenceData, type GraphProject, type GraphSpan } from './artifact.js';

export type VirtualSource = { file: string; text: string; indices: number[] };
export type GraphSnapshot = {
  inputs: Awaited<ReturnType<typeof selectFrameworkInputs>>;
  graph: Awaited<ReturnType<typeof readTypeScriptGraph>>;
  config: string;
  projects: GraphProject[];
  spans: GraphSpan[];
  selected: Map<string, string>;
  configs: ReadonlyMap<string, TypeScriptProject>;
  virtual: Map<string, VirtualSource>;
};

function mask(source: string): string {
  // Deliberately replace code units, including both halves of a surrogate pair.
  return source.replace(/[^\r\n\u2028\u2029]/g, ' ');
}

export async function prepareGraph(
  manifest: ProjectManifest,
  policy: ProjectConfig,
  entries: readonly string[],
  rootBytes: Buffer,
  capture: (file: string, bytes: Buffer) => void,
): Promise<Pick<GraphSnapshot, 'inputs' | 'graph'>> {
  const inputs = await selectFrameworkInputs(
    manifest,
    policy,
    entries,
    { bytes: rootBytes },
    capture,
  );
  const graph = await readTypeScriptGraph(inputs, entries, policy.ignorePaths, capture);
  return { inputs, graph };
}

export async function graphSnapshot(
  root: string,
  { inputs, graph }: Pick<GraphSnapshot, 'inputs' | 'graph'>,
  owned: Set<string>,
  components: Map<string, Buffer>,
  ownedJsonPath: (name: string) => Promise<string | undefined>,
): Promise<GraphSnapshot> {
  const vueJsx = inputs.selected.some(
    (input) =>
      input.family === 'vite' &&
      input.calls.some(
        (call) =>
          call.specifier === '@vitejs/plugin-vue-jsx' && /^\/plugins\/\d+$/u.test(call.pointer),
      ),
  );
  const primary =
    inputs.selected.find((input) => input.family === 'typescript')?.file ?? graph.projects[0]?.file;
  if (
    !primary ||
    graph.skipped.length ||
    inputs.skipped.some((skip) =>
      ['tsconfig.json', 'jsconfig.json', 'angular.json'].includes(skip.file),
    )
  )
    throw new InvalidEvidenceData('Missing or unsupported local TypeScript graph');
  const selected = new Map<string, string>();
  const virtual = new Map<string, VirtualSource>();
  const spans: GraphSpan[] = [];
  const projects: GraphProject[] = [];
  const members = new Map<string, string[]>();
  for (const project of graph.projects) {
    if (project.unresolvedBases.length)
      throw new InvalidEvidenceData('Unsupported external compiler base in ' + project.file);
    const jsonRoots = new Set<string>();
    // Explicit JSON roots belong to the Program but never to the claim inventory.
    for (const name of new Set(project.files)) {
      if (owned.has(name)) continue;
      if (name.endsWith('.json') && project.options['resolveJsonModule'] === true) {
        const path = await ownedJsonPath(name);
        if (path !== undefined) {
          jsonRoots.add(path);
          continue;
        }
      }
      throw new InvalidEvidenceData('Configured source outside the collector fingerprint: ' + name);
    }
    const files = [...jsonRoots];
    members.set(project.file, files);
    projects.push({
      config: project.file,
      bases: project.bases,
      references: [...project.references].sort(compareStrings),
      files,
    });
  }
  for (const file of [...owned].sort(compareStrings)) {
    const membership = sourceProjects(graph, file, owned);
    if (membership.ambiguous)
      throw new InvalidEvidenceData('Conflicting TypeScript projects for ' + file);
    if (!membership.selected) continue;
    const component = components.get(file);
    if (component) {
      const source = decodeText(component);
      const blocks = collectVueScriptSpans(source, undefined, vueJsx).filter(
        (block) => block.language !== 'js',
      );
      if (!blocks.length) continue;
      const name = join(root, file + '.' + (blocks[0]?.language ?? 'ts'));
      if (
        await lstat(name).catch((err: unknown) => {
          if (!(err instanceof Error) || !('code' in err) || err.code !== 'ENOENT') throw err;
          return undefined;
        })
      )
        throw new InvalidEvidenceData('Conflicting virtual source for ' + file);
      let cursor = 0;
      let text = '';
      const indices: number[] = [];
      for (const { language, start, end } of blocks) {
        if (language === 'js') continue;
        text += mask(source.slice(cursor, start)) + source.slice(start, end);
        cursor = end;
        indices.push(spans.length);
        spans.push({ file, start, end, language });
      }
      virtual.set(name, { file, text: text + mask(source.slice(cursor)), indices });
    }
    for (const project of membership.candidates) members.get(project.file)?.push(file);
    if (component || (isTypeScriptSource(file) && !isTypeScriptDeclaration(file)))
      selected.set(file, membership.selected.file);
  }
  for (const files of members.values()) files.sort(compareStrings);
  if (!projects.some((row) => row.files.length))
    throw new InvalidEvidenceData('TypeScript graph selected no source files');
  return {
    inputs,
    graph,
    config: primary,
    projects,
    spans,
    configs: graph.configs,
    selected,
    virtual,
  };
}

// Include installed declaration and package data even for zero claims. Walk real
// directories once. Bind pnpm links by relative target without traversing them.
export async function declarationInventory(
  root: string,
  capture: (path: string, link?: string) => Promise<void>,
): Promise<void> {
  const modules = join(root, 'node_modules');
  if (!(await lstat(modules)).isDirectory())
    throw new InvalidEvidenceData('Expected local node_modules');
  async function visit(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isSymbolicLink()) {
        const target = await realpath(path);
        const local = relative(modules, target);
        if (!local || isAbsolute(local) || local.split(sep)[0] === '..')
          throw new InvalidEvidenceData('Unsupported external package link');
        await capture(path, evidencePath(root, target));
      } else if (entry.isFile() && (entry.name === 'package.json' || isTypeScriptDeclaration(path)))
        await capture(path);
    }
  }
  await visit(modules);
}
