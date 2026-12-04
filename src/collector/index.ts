/** The isolated collector entry. Artifact encoding and the command wrapper are added separately. */
import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { basename, dirname, resolve } from 'node:path';

import type { Node, SourceFile, Symbol } from 'typescript';

import { readProjectConfig } from '../config/readProjectConfig.js';
import { compareStrings, evidencePath, type SourceEvidence } from '../core/evidence.js';
import { loadPackageScope, loadProjectManifest } from '../scanner/projectManifest.js';
import { assertReadableRoot, discoverSourceFiles } from '../scanner/sourceFiles.js';
import {
  compilerConfigName,
  localPackage,
  openCompilerProgram,
  type CompilerIdentity,
} from './compiler.js';

export type TypeScriptClaim = {
  readonly file: string;
  readonly reference: 'import' | 'process';
  readonly specifier: string;
  readonly position: SourceEvidence['position'];
  readonly owner: string;
  readonly declaration: string;
};

export type TypeScriptCollection = {
  readonly compiler: CompilerIdentity;
  readonly config: typeof compilerConfigName;
  readonly claims: readonly TypeScriptClaim[];
};

const declarationExtension = /\.d\.[cm]?ts$/u;
const sourceExtension = /\.[cm]?ts$/u;
const typeOwner = /^@types\/[a-z0-9][a-z0-9._-]*$/u;

function locateProvider(
  providers: ReadonlyMap<string, string>,
  file: string,
): { owner: string; declaration: string } | undefined {
  if (!declarationExtension.test(file)) return undefined;
  let canonical: string;
  try {
    canonical = realpathSync(file);
  } catch {
    return undefined;
  }
  if (!declarationExtension.test(canonical)) return undefined;
  for (let directory = dirname(canonical); ; directory = dirname(directory)) {
    const owner = providers.get(directory);
    if (owner !== undefined) return { owner, declaration: evidencePath(directory, canonical) };
    // A declaration inside a nested installation belongs to that installation.
    if (directory === dirname(directory) || basename(directory) === 'node_modules') {
      return undefined;
    }
  }
}

function selectedDeclarations(
  providers: ReadonlyMap<string, string>,
  symbol: Symbol | undefined,
): { owner: string; paths: string[] } | undefined {
  let owner: string | undefined;
  const paths = new Set<string>();
  for (const node of symbol?.getDeclarations() ?? []) {
    const selected = locateProvider(providers, node.getSourceFile().fileName);
    if (selected === undefined || (owner !== undefined && owner !== selected.owner)) {
      return undefined;
    }
    owner = selected.owner;
    paths.add(selected.declaration);
  }
  return owner === undefined ? undefined : { owner, paths: [...paths].sort(compareStrings) };
}

async function belongsToRoot(directory: string, cache: Map<string, boolean>): Promise<boolean> {
  const known = cache.get(directory);
  if (known !== undefined) return known;
  const owned =
    (await loadPackageScope(directory)) === undefined &&
    (await belongsToRoot(dirname(directory), cache));
  cache.set(directory, owned);
  return owned;
}

/**
 * Read declarations through the selected project's trusted compiler and return attribution facts.
 * The default CLI does not use this entry. Collection performs no writes.
 */
export async function collectTypeScriptDeclarations(
  projectRoot: string,
): Promise<TypeScriptCollection> {
  const requestedRoot = resolve(projectRoot);
  await assertReadableRoot(requestedRoot);
  const project = await realpath(requestedRoot);
  const manifest = await loadProjectManifest(project);
  const policy = await readProjectConfig(project);
  const { api, identity, program } = await openCompilerProgram(project);
  const checker = program.getTypeChecker();
  const providers = new Map<string, string>();
  for (const name of manifest.declaredDependencyNames) {
    if (!typeOwner.test(name)) continue;
    const provider = localPackage(project, name);
    if (provider !== undefined) providers.set(provider.root, name);
  }

  const claims: TypeScriptClaim[] = [];
  const owners = new Map([[project, true]]);
  const files = await discoverSourceFiles(project, { ignorePaths: policy.ignorePaths });
  for (const path of files) {
    if (!sourceExtension.test(path) || declarationExtension.test(path)) continue;
    const file = program.getSourceFile(path);
    if (
      file === undefined ||
      file.isDeclarationFile ||
      program.isSourceFileFromExternalLibrary(file) ||
      !(await belongsToRoot(dirname(path), owners))
    ) {
      continue;
    }

    const relative = evidencePath(project, path);
    function visit(node: Node, source: SourceFile): void {
      if (api.isImportDeclaration(node) && api.isStringLiteral(node.moduleSpecifier)) {
        addClaim(source, node.moduleSpecifier, 'import', node.moduleSpecifier.text);
      } else if (
        api.isPropertyAccessExpression(node) &&
        api.isIdentifier(node.expression) &&
        node.expression.text === 'process'
      ) {
        addClaim(source, node.expression, 'process', 'process');
      }
      api.forEachChild(node, (child) => {
        visit(child, source);
      });
    }

    function addClaim(
      source: SourceFile,
      literal: Node,
      reference: TypeScriptClaim['reference'],
      specifier: string,
    ): void {
      const declarations = selectedDeclarations(providers, checker.getSymbolAtLocation(literal));
      if (declarations === undefined) return;
      const builtin = isBuiltin(specifier);
      if (specifier.startsWith('node:') && !builtin) return;
      if ((reference === 'process' || builtin) && declarations.owner !== '@types/node') return;
      const offset = literal.getStart(source);
      const { line, character } = source.getLineAndCharacterOfPosition(offset);
      for (const declaration of declarations.paths) {
        claims.push({
          file: relative,
          reference,
          specifier,
          position: { offset, line: line + 1, column: character + 1 },
          owner: declarations.owner,
          declaration,
        });
      }
    }

    visit(file, file);
  }
  return { compiler: identity, config: compilerConfigName, claims };
}
