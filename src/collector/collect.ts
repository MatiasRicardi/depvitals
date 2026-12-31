/** Compiler-backed declaration attribution for the isolated command. */
import { jsonIncludes } from '../config/typescriptMembership.js';
import { realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { basename, dirname, join, posix } from 'node:path';

import type { Diagnostic, Identifier, Node, SourceFile, Symbol } from 'typescript';

import {
  compareTypeScriptClaims,
  compareStrings,
  evidencePath,
  type TypeScriptClaim,
} from '../core/evidence.js';
import {
  loadCompiler,
  failDiagnostic,
  openCompilerProgram,
  type CompilerIdentity,
} from './compiler.js';
import {
  graphCompiler,
  parseGraphEvidence,
  type GraphClaim,
  type GraphEvidence,
  typeScriptEvidenceClaimLimit,
  typeScriptEvidenceTextLimit,
} from './artifact.js';
import {
  compilerConfigName,
  localPackage,
  readTypeScriptInputs,
  type TypeScriptInputs,
} from './inputs.js';

export type { TypeScriptClaim } from '../core/evidence.js';

export type TypeScriptCollection = {
  readonly compiler: CompilerIdentity;
  readonly config: typeof compilerConfigName;
  readonly claims: readonly TypeScriptClaim[];
};

const declarationExtension = /\.d\.[cm]?ts$/u;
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
  symbol: Symbol | undefined,
  providerFor: (file: SourceFile) => ReturnType<typeof locateProvider>,
): { owner: string; paths: string[] } | undefined {
  let owner: string | undefined;
  const paths = new Set<string>();
  for (const node of symbol?.getDeclarations() ?? []) {
    const selected = providerFor(node.getSourceFile());
    if (selected === undefined || (owner !== undefined && owner !== selected.owner)) {
      return undefined;
    }
    owner = selected.owner;
    paths.add(selected.declaration);
  }
  return owner === undefined ? undefined : { owner, paths: [...paths].sort(compareStrings) };
}

/**
 * Read declarations through the selected project's trusted compiler and return attribution facts.
 * Collection performs no writes.
 */
export async function collectTypeScriptDeclarations(
  projectRoot: string,
): Promise<TypeScriptCollection> {
  const { collection, verifySources } = await collectFromInputs(
    await readTypeScriptInputs(projectRoot),
  );
  await verifySources();
  return collection;
}

export async function collectFromInputs(
  inputs: TypeScriptInputs,
  output?: string,
  automatic = false,
): Promise<{ collection: TypeScriptCollection; verifySources: () => Promise<void> }> {
  const { project } = inputs;
  const {
    api,
    identity,
    program,
    verifySources: verifyCompilerSources,
  } = await openCompilerProgram(project, inputs, output, automatic);
  const claims = collectClaims({ api, program }, inputs, output, automatic);
  return {
    collection: { compiler: identity, config: compilerConfigName, claims },
    async verifySources() {
      // The fingerprint also covers discovered files outside the compiler program.
      const current = await readTypeScriptInputs(project, undefined, output, automatic);
      await inputs.verifyRoot();
      if (current.inputSha256 !== inputs.inputSha256) {
        throw new Error(
          'TypeScript evidence inputs changed during collection. Run the collector again.',
        );
      }
      verifyCompilerSources();
    },
  };
}

function collectClaims(
  { api, program }: Pick<Awaited<ReturnType<typeof openCompilerProgram>>, 'api' | 'program'>,
  inputs: TypeScriptInputs,
  output: string | undefined,
  automatic: boolean,
  checkReference?: (file: string, start: number, end: number) => void,
): TypeScriptClaim[] {
  const { project, manifest, sources } = inputs;
  if (output !== undefined && program.getSourceFile(output) !== undefined) {
    throw new Error(`TypeScript evidence output must not replace a project input: ${output}`);
  }
  for (const file of inputs.evidenceFiles) {
    if (program.getSourceFile(file) !== undefined) {
      throw new Error(
        `Unsupported evidence artifact selected as a TypeScript input: ${file}. Move it outside the project.`,
      );
    }
  }
  const checker = program.getTypeChecker();
  const providers = new Map<string, string>();
  for (const name of manifest.declaredDependencyNames) {
    if (!typeOwner.test(name)) continue;
    const provider = localPackage(project, name);
    if (provider !== undefined) providers.set(provider.root, name);
  }

  const claims: TypeScriptClaim[] = [];
  // Resolve each declaration once per Program, even for thousands of imports of the same module.
  const declarationProviders = new Map<SourceFile, ReturnType<typeof locateProvider>>();
  function providerFor(file: SourceFile): ReturnType<typeof locateProvider> {
    if (declarationProviders.has(file)) return declarationProviders.get(file);
    const provider = locateProvider(providers, file.fileName);
    const invalid =
      provider &&
      program
        .getSyntacticDiagnostics(file)
        .some((diagnostic) => diagnostic.category === api.DiagnosticCategory.Error);
    const selected = invalid ? undefined : provider;
    declarationProviders.set(file, selected);
    return selected;
  }

  function processSymbol(node: Identifier): Symbol | undefined {
    const parent = node.parent;
    if (api.isShorthandPropertyAssignment(parent) && parent.name === node) {
      return checker.getShorthandAssignmentValueSymbol(parent);
    }
    if (!api.isInExpressionContext(node)) return undefined;
    if (api.isPropertyAccessExpression(parent) && parent.name === node) return undefined;
    if (
      (api.isJsxSelfClosingElement(parent) ||
        api.isJsxOpeningElement(parent) ||
        api.isJsxClosingElement(parent)) &&
      parent.tagName === node
    ) {
      return undefined;
    }
    return checker.getSymbolAtLocation(node);
  }

  for (const path of sources) {
    const file = program.getSourceFile(path);
    if (
      file === undefined ||
      file.isDeclarationFile ||
      program.isSourceFileFromExternalLibrary(file)
    ) {
      continue;
    }
    failDiagnostic(api, program.getSyntacticDiagnostics(file));
    const relative = evidencePath(project, path);
    const attributedProcess = new Set<Node>();
    function visit(node: Node, source: SourceFile): void {
      if (
        api.isTypeNode(node) ||
        api.isInterfaceDeclaration(node) ||
        (api.isHeritageClause(node) && node.token === api.SyntaxKind.ImplementsKeyword) ||
        (api.canHaveModifiers(node) &&
          api
            .getModifiers(node)
            ?.some((modifier) => modifier.kind === api.SyntaxKind.DeclareKeyword))
      ) {
        return;
      }
      if (api.isImportDeclaration(node) && api.isStringLiteral(node.moduleSpecifier)) {
        addClaim(source, node.moduleSpecifier, 'import', node.moduleSpecifier.text);
      } else if (
        api.isExportDeclaration(node) &&
        node.moduleSpecifier !== undefined &&
        api.isStringLiteral(node.moduleSpecifier)
      ) {
        addClaim(source, node.moduleSpecifier, 'export-from', node.moduleSpecifier.text);
      } else if (
        api.isImportEqualsDeclaration(node) &&
        api.isExternalModuleReference(node.moduleReference) &&
        api.isStringLiteral(node.moduleReference.expression)
      ) {
        const literal = node.moduleReference.expression;
        addClaim(source, literal, 'import-equals', literal.text);
      } else if (api.isIdentifier(node) && node.text === 'process') {
        const symbol = processSymbol(node);
        if (symbol !== undefined) addClaim(source, node, 'process', 'process', symbol);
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
      symbol = checker.getSymbolAtLocation(literal),
    ): void {
      const declarations = selectedDeclarations(symbol, providerFor);
      if (declarations === undefined) return;
      const builtin = reference !== 'symbol' && isBuiltin(specifier);
      if (specifier.startsWith('node:') && !builtin) return;
      if ((reference === 'process' || builtin) && declarations.owner !== '@types/node') return;
      if (claims.length + declarations.paths.length > typeScriptEvidenceClaimLimit) {
        throw new Error('TypeScript evidence exceeds 50,000 claims');
      }
      if (reference === 'process') attributedProcess.add(literal);
      const offset = literal.getStart(source);
      checkReference?.(path, offset, literal.end);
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

    // Resolve concrete type references and members through the checker, including
    // members whose declarations come from a dependency of an imported package.
    function visitSymbol(node: Node, source: SourceFile): void {
      if (
        api.isIdentifier(node) &&
        !attributedProcess.has(node) &&
        Buffer.byteLength(node.text) <= typeScriptEvidenceTextLimit &&
        node.getText(source) === node.text
      ) {
        const parent = node.parent;
        if (
          api.isQualifiedName(parent) ||
          api.isTypeReferenceNode(parent) ||
          api.isTypeQueryNode(parent) ||
          api.isPropertyAccessExpression(parent) ||
          api.isInExpressionContext(node)
        ) {
          const symbol = checker.getSymbolAtLocation(node);
          if (symbol !== undefined && !(symbol.flags & api.SymbolFlags.Alias))
            addClaim(source, node, 'symbol', node.text, symbol);
        }
      }
      api.forEachChild(node, (child) => {
        visitSymbol(child, source);
      });
    }
    if (automatic && providers.size > 0) visitSymbol(file, file);
  }
  return claims;
}

// The graph already applied inheritance and membership. Give each Program only
// the selected roots, never a second glob walk or an installed config preset.
export async function collectGraphEvidence(
  root: string,
  output?: string,
  automatic = false,
): Promise<{ text: string; verifySources: () => Promise<void> }> {
  const inputs = await readTypeScriptInputs(root, undefined, output, automatic, true);
  const { project, graph } = inputs;
  if (!graph) throw new Error('Missing TypeScript graph');
  const compiler = loadCompiler(project, true);
  if (compiler.identity.version !== graphCompiler.version)
    throw new Error('Graph collection requires TypeScript 5.9.3');
  const claims: GraphClaim[] = [];
  const checks: (() => void)[] = [];
  const virtualNames = new Map([...graph.virtual].map(([name, source]) => [source.file, name]));
  for (const row of graph.projects) {
    const config = graph.configs.get(row.config);
    if (!config) throw new Error('Missing selected project');
    if (!row.files.length) {
      if (!row.references.length) throw new Error('Empty compiler project ' + row.config);
      continue;
    }
    const options = { ...config.options };
    if (options['paths'] !== undefined && options['baseUrl'] === undefined) {
      const origin = posix.dirname(config.origins.get('paths') ?? row.config);
      const paths = options['paths'] as Record<string, string[]>;
      options['paths'] = Object.fromEntries(
        Object.entries(paths).map(([key, targets]) => [
          key,
          targets.map((target) => posix.join(origin, target)),
        ]),
      );
    }
    const names = row.files.map((file) => virtualNames.get(file) ?? join(project, file));
    const sources = names.filter(
      (name) =>
        graph.selected.get(graph.virtual.get(name)?.file ?? evidencePath(project, name)) ===
        row.config,
    );
    // The graph owns script membership. Let the scoped compiler host also
    // check JSON globs against ignored inputs and the future output path.
    const include = jsonIncludes(config);
    const current = {
      ...inputs,
      sources,
      scopedAliasResolution: true,
      configBytes: Buffer.from(
        JSON.stringify({
          compilerOptions: options,
          files: names,
          include,
          exclude: config.exclude,
        }),
      ),
    };
    const opened = await openCompilerProgram(project, current, output, true, {
      compiler,
      virtual: graph.virtual,
    });
    checks.push(opened.verifySources);
    for (const name of sources) {
      const source = opened.program.getSourceFile(name);
      if (
        !source ||
        source.isDeclarationFile ||
        opened.program.isSourceFileFromExternalLibrary(source)
      )
        throw new Error('Incomplete source coverage in ' + row.config);
      const virtual = graph.virtual.get(name);
      if (!virtual) continue;
      // A comment or unfinished expression in one script must not swallow
      // statements from the following script in the combined virtual source.
      if (virtual.indices.length > 1) {
        let statements = 0;
        for (const i of virtual.indices) {
          const span = graph.spans[i];
          if (!span) throw new Error('Missing Vue script span');
          const fragment = compiler.api.createSourceFile(
            name,
            virtual.text.slice(span.start, span.end),
            compiler.api.ScriptTarget.Latest,
          ) as SourceFile & { readonly parseDiagnostics: readonly Diagnostic[] };
          // The pinned parser reports fragment errors even when the combined
          // source happens to close the first block's comment in the second.
          try {
            failDiagnostic(compiler.api, fragment.parseDiagnostics);
          } catch (cause) {
            throw new Error('Invalid Vue script block in ' + virtual.file, { cause });
          }
          statements += fragment.statements.length;
        }
        if (statements !== source.statements.length)
          throw new Error('Vue statement crosses script blocks in ' + virtual.file);
      }
      for (const statement of source.statements) {
        if (
          !virtual.indices.some((index) => {
            const range = graph.spans[index];
            return range && statement.getStart(source) >= range.start && statement.end <= range.end;
          })
        )
          throw new Error('Vue statement crosses script blocks in ' + virtual.file);
      }
    }
    const collected = collectClaims(opened, current, output, automatic, (file, start, end) => {
      const virtual = graph.virtual.get(file);
      if (
        virtual &&
        !virtual.indices.some((i) => {
          const span = graph.spans[i];
          return span && start >= span.start && end <= span.end;
        })
      ) {
        throw new Error('Unbound Vue reference in ' + virtual.file);
      }
    });
    for (const claim of collected) {
      const virtual = graph.virtual.get(join(project, claim.file));
      const index = virtual?.indices.find((i) => {
        const span = graph.spans[i];
        return span && span.start <= claim.position.offset && claim.position.offset < span.end;
      });
      if (virtual && index === undefined) throw new Error('Unbound Vue reference');
      claims.push({
        ...claim,
        file: virtual?.file ?? claim.file,
        project: row.config,
        spanIndex: index ?? null,
      });
      if (claims.length > typeScriptEvidenceClaimLimit)
        throw new Error('TypeScript evidence exceeds 50,000 claims');
    }
  }
  const artifact: GraphEvidence = {
    artifactVersion: 2,
    compiler: graphCompiler,
    config: graph.config,
    inputSha256: inputs.inputSha256,
    projects: graph.projects,
    spans: graph.spans,
    claims: claims.sort(compareTypeScriptClaims),
  };
  const text = JSON.stringify(artifact) + '\n';
  parseGraphEvidence(Buffer.from(text), automatic);
  return {
    text,
    async verifySources() {
      const latest = await readTypeScriptInputs(root, undefined, output, automatic, true);
      await inputs.verifyRoot();
      if (inputs.inputSha256 !== latest.inputSha256)
        throw new Error('TypeScript graph inputs changed during collection');
      for (const check of checks) check();
    },
  };
}
