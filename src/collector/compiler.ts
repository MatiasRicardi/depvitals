import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { compileFunction } from 'node:vm';

import type { VirtualSource } from './graphInputs.js';
import { graphCompiler } from './artifact.js';
import type * as TypeScript from 'typescript';

import {
  compilerConfigName,
  jsonDiskPath,
  readCompilerConfig,
  sha256,
  type TypeScriptInputs,
} from './inputs.js';

type Compiler = typeof TypeScript & {
  isInExpressionContext(node: TypeScript.Node): boolean;
  // This entry point is present in the exact supported compiler build.
  getSetExternalModuleIndicator(
    options: TypeScript.CompilerOptions,
  ): (file: TypeScript.SourceFile) => void;
  matchFiles(
    path: string,
    extensions: readonly string[],
    excludes: readonly string[] | undefined,
    includes: readonly string[],
    caseSensitive: boolean,
    currentDirectory: string,
    depth: number | undefined,
    entries: (path: string) => { files: string[]; directories: string[] },
    realpath: (path: string) => string,
  ): readonly string[];
};

export const supportedVersion = '5.9.3';
export const compilerDigests = {
  '5.8.3': 'dd17428736a07e1db1a138d8a14295ddb2699ba780ee15038acdd2c6da5373a0',
  '5.9.2': 'e5f1f6b3e82228a89873cc7b941b2465185e839c0692860f83e3e63e53f94c2b',
  '5.9.3': graphCompiler.entrySha256,
} as const;

export type CompilerIdentity = {
  readonly name: 'typescript';
  readonly version: keyof typeof compilerDigests;
  readonly entrySha256: string;
};

type LocalPackage = {
  readonly root: string;
  readonly manifest: Readonly<Record<string, unknown>>;
};

export function isInside(parent: string, path: string): boolean {
  const child = relative(parent, path);
  return child !== '' && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Resolve only npm's flat layout or a package's real location in the local pnpm virtual store. */
export function localPackage(project: string, name: string): LocalPackage | undefined {
  const modules = join(project, 'node_modules');
  try {
    if (!lstatSync(modules).isDirectory()) return undefined;
    const root = realpathSync(join(modules, name));
    const parts = relative(modules, root).split(sep);
    const nameParts = name.split('/');
    const flat = relative(join(modules, name), root) === '';
    const pnpm =
      parts.length === 3 + nameParts.length &&
      parts[0] === '.pnpm' &&
      parts[2] === 'node_modules' &&
      parts.slice(3).join('/') === name;
    if (!isInside(modules, root) || (!flat && !pnpm) || !lstatSync(root).isDirectory()) {
      return undefined;
    }

    const path = join(root, 'package.json');
    if (!lstatSync(path).isFile()) return undefined;
    const manifest = object(JSON.parse(readFileSync(path, 'utf8')) as unknown);
    return manifest?.['name'] === name ? { root, manifest } : undefined;
  } catch {
    return undefined;
  }
}

export function loadCompiler(
  project: string,
  automatic: boolean,
): { api: Compiler; identity: CompilerIdentity } {
  const compiler = localPackage(project, 'typescript');
  if (compiler === undefined) {
    throw new Error(
      `Install TypeScript ${supportedVersion} in the selected project's npm or pnpm node_modules`,
    );
  }
  const version = compiler.manifest['version'];
  if (
    version !== supportedVersion &&
    !(automatic && (version === '5.9.2' || version === '5.8.3'))
  ) {
    if (automatic) throw new Error('Supported TypeScript versions: 5.8.3, 5.9.2, 5.9.3');
    throw new Error(`The selected project must use TypeScript ${supportedVersion}`);
  }

  const path = join(compiler.root, 'lib', 'typescript.js');
  const require = createRequire(join(project, 'package.json'));
  let bytes: Buffer;
  try {
    if (
      !lstatSync(path).isFile() ||
      relative(path, realpathSync(path)) !== '' ||
      relative(path, realpathSync(require.resolve('typescript'))) !== ''
    ) {
      throw new Error('Unexpected compiler entry');
    }
    bytes = readFileSync(path);
  } catch (cause) {
    throw new Error('The project-local TypeScript entry must be a regular lib/typescript.js file', {
      cause,
    });
  }

  const entrySha256 = sha256(bytes);
  if (automatic && compilerDigests[version] !== entrySha256)
    throw new Error(`Unverified TypeScript ${version} compiler digest`);
  let api: Compiler;
  try {
    // Evaluate the captured bytes of the caller's trusted compiler. Node's path-based CommonJS
    // cache cannot substitute code from an earlier read of this entry.
    const module = { exports: {} as unknown };
    const execute = compileFunction(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      ['exports', 'require', 'module', '__filename', '__dirname'],
      { filename: path },
    ) as (
      exports: unknown,
      projectRequire: (id: string) => unknown,
      module: { exports: unknown },
      filename: string,
      directory: string,
    ) => void;
    const localRequire = createRequire(path);
    function compilerRequire(id: string): unknown {
      if (automatic && !isBuiltin(id))
        throw new Error('Automatic TypeScript loading permits only Node builtins');
      return localRequire(id) as unknown;
    }
    execute.call(
      module.exports,
      module.exports,
      automatic ? compilerRequire : localRequire,
      module,
      path,
      dirname(path),
    );
    api = module.exports as Compiler;
    if (
      api.version !== version ||
      typeof api.createProgram !== 'function' ||
      typeof api.matchFiles !== 'function' ||
      typeof api.isInExpressionContext !== 'function'
    ) {
      throw new Error('Unexpected compiler API');
    }
  } catch (cause) {
    throw new Error(`Could not load the project-local TypeScript ${supportedVersion} compiler`, {
      cause,
    });
  }

  return {
    api,
    identity: {
      name: 'typescript',
      version,
      entrySha256,
    },
  };
}

const unsupportedOptions = [
  'checkJs',
  'customConditions',
  'moduleSuffixes',
  'noResolve',
  'plugins',
  'preserveSymlinks',
  'resolvePackageJsonExports',
  'resolvePackageJsonImports',
  'rootDirs',
  'typeRoots',
];

export function failDiagnostic(api: Compiler, diagnostics: readonly TypeScript.Diagnostic[]): void {
  const error = diagnostics.find(({ category }) => category === api.DiagnosticCategory.Error);
  if (error === undefined) return;
  const location = error.file === undefined ? '' : ` in ${error.file.fileName}`;
  throw new Error(
    `TypeScript TS${String(error.code)}${location}: ${api.flattenDiagnosticMessageText(error.messageText, ' ')}`,
  );
}

function assertProjectSource(project: string, file: string): void {
  if (!isInside(project, file)) {
    throw new Error(`TypeScript selected a source outside the project: ${file}`);
  }
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (info === undefined) {
    throw new Error(`TypeScript could not read configured source: ${file}`);
  }
  if (!info.isFile() || relative(file, realpathSync(file)) !== '') {
    throw new Error(`TypeScript source must be a regular file without symlinks: ${file}`);
  }
}

function decodeCompilerText(bytes: Buffer): string {
  // Match the project compiler's BOM handling on the exact bytes already hashed.
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return bytes
      .subarray(2, bytes.length - (bytes.length % 2))
      .swap16()
      .toString('utf16le');
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString('utf16le', 2);
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  return bytes.toString('utf8', bom ? 3 : 0);
}

function scopedConfigHost(
  api: Compiler,
  project: string,
  output?: string,
): TypeScript.ParseConfigHost {
  const caseSensitive = api.sys.useCaseSensitiveFileNames;
  return {
    useCaseSensitiveFileNames: caseSensitive,
    fileExists: (file) => isInside(project, file) && api.sys.fileExists(file),
    readFile: (file) => {
      if (!isInside(project, file) || !api.sys.fileExists(file)) return undefined;
      if (!isInside(project, realpathSync(file))) return undefined;
      return api.sys.readFile(file);
    },
    readDirectory: (root, extensions, excludes, includes, depth) =>
      api.matchFiles(
        root,
        extensions,
        excludes,
        includes,
        caseSensitive,
        project,
        depth,
        (name) => {
          const directory = resolve(project, name);
          if (relative(project, directory) !== '' && !isInside(project, directory)) {
            throw new Error(
              `tsconfig.json include reaches outside the selected project: ${directory}`,
            );
          }
          const files: string[] = [];
          const directories: string[] = [];
          if (
            lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() &&
            relative(directory, realpathSync(directory)) === ''
          ) {
            for (const entry of readdirSync(directory, { withFileTypes: true })) {
              if (entry.isDirectory()) directories.push(entry.name);
              else if (entry.isFile() || entry.isSymbolicLink()) files.push(entry.name);
            }
          }
          // Let TypeScript apply its include/exclude rules to a future output.
          // Only directory matching sees it. A selected destination fails before program creation.
          if (
            output?.endsWith('.json') &&
            relative(directory, dirname(output)) === '' &&
            !files.includes(basename(output))
          ) {
            files.push(basename(output));
          }
          return { files, directories };
        },
        (name) => name,
      ),
  };
}

export async function openCompilerProgram(
  project: string,
  inputs?: Pick<
    TypeScriptInputs,
    'configBytes' | 'fileDigests' | 'scopedAliasResolution' | 'coverJavaScript'
  >,
  output?: string,
  automatic = false,
  graph?: {
    compiler: ReturnType<typeof loadCompiler>;
    virtual: ReadonlyMap<string, VirtualSource>;
  },
): Promise<{
  readonly api: Compiler;
  readonly identity: CompilerIdentity;
  readonly program: TypeScript.Program;
  readonly verifySources: () => void;
}> {
  const configBytes = inputs?.configBytes ?? (await readCompilerConfig(project));
  let config: string;
  try {
    config = new TextDecoder('utf-8', { fatal: true }).decode(configBytes);
  } catch (cause) {
    throw new Error('The root tsconfig.json must be valid UTF-8', { cause });
  }
  const { api, identity } = graph?.compiler ?? loadCompiler(project, automatic);
  const filename = join(project, compilerConfigName);
  const decoded = api.parseConfigFileTextToJson(filename, config);
  if (decoded.error !== undefined) failDiagnostic(api, [decoded.error]);
  const raw = object(decoded.config as unknown);
  if (raw === undefined) throw new Error('Root tsconfig.json must contain an object');
  for (const key of ['extends', 'references']) {
    if (Object.hasOwn(raw, key)) throw new Error(`Unsupported tsconfig.json field: ${key}`);
  }
  const options = object(raw['compilerOptions']);
  for (const key of unsupportedOptions) {
    if (options !== undefined && Object.hasOwn(options, key)) {
      throw new Error(`Unsupported tsconfig.json compiler option: ${key}`);
    }
  }
  const parsed = api.parseJsonConfigFileContent(
    raw,
    scopedConfigHost(api, project, output),
    project,
    { noEmit: true, incremental: false, composite: false, traceResolution: false },
    filename,
  );
  failDiagnostic(api, parsed.errors);
  const { module: moduleKind, moduleResolution } = parsed.options;
  if (parsed.options.allowJs === true && inputs !== undefined && !inputs.coverJavaScript) {
    throw new Error('Use an unambiguous root compilerOptions object for allowJs');
  }
  const node16 =
    moduleKind === api.ModuleKind.Node16 &&
    (moduleResolution === undefined || moduleResolution === api.ModuleResolutionKind.Node16);
  const commonjs =
    moduleKind === api.ModuleKind.CommonJS &&
    (moduleResolution === undefined || moduleResolution === api.ModuleResolutionKind.Node10);
  const modern =
    (automatic || graph !== undefined) &&
    ((moduleKind === api.ModuleKind.NodeNext &&
      (moduleResolution === undefined || moduleResolution === api.ModuleResolutionKind.NodeNext)) ||
      moduleResolution === api.ModuleResolutionKind.Bundler);
  if (
    graph &&
    modern &&
    moduleResolution === api.ModuleResolutionKind.Bundler &&
    moduleKind !== api.ModuleKind.ESNext
  )
    throw new Error('Unsupported Bundler module mode');
  if (!node16 && !commonjs && !modern) {
    throw new Error(
      automatic
        ? 'Use Node16, NodeNext, Bundler or CommonJS with Node resolution'
        : 'Set tsconfig.json module to Node16 or CommonJS with matching Node16 or node resolution',
    );
  }
  if (
    (parsed.options.baseUrl !== undefined || parsed.options.paths !== undefined) &&
    !modern &&
    inputs?.scopedAliasResolution !== true
  ) {
    throw new Error(
      'Use baseUrl and paths with a supported standalone CommonJS config and Node resolution',
    );
  }
  if (parsed.fileNames.length === 0) throw new Error('Root tsconfig.json selected no source files');
  function fingerprintRequired(file: string): boolean {
    return (
      inputs?.coverJavaScript === true ||
      (parsed.options.resolveJsonModule === true && file.endsWith('.json'))
    );
  }

  function inputPath(name: string): string {
    const file = resolve(project, name);
    if (!isInside(project, file) || inNodeModules(file) || inputs?.fileDigests.has(file))
      return file;
    return jsonDiskPath(file);
  }

  for (const name of parsed.fileNames) {
    const file = inputPath(name);
    if (output !== undefined && relative(file, output) === '') {
      throw new Error(`TypeScript evidence output must not replace a project input: ${output}`);
    }
    if (graph?.virtual.has(file)) continue;
    assertProjectSource(project, file);
    if (inputs !== undefined && fingerprintRequired(file) && !inputs.fileDigests.has(file)) {
      throw new Error(
        `Unsupported tsconfig.json input outside the collector fingerprint: ${file}. Check files, include and scan exclusions.`,
      );
    }
  }

  const host = api.createCompilerHost(parsed.options);
  const compilerReadFile = host.readFile.bind(host);
  const sourceDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const sourceDigests = new Map<string, string>();
  const declarationPaths = new Map<string, string>();
  let readFailure: Error | undefined;

  function localDirectory(directory: string): boolean {
    if (relative(project, directory) === '') return true;
    if (!isInside(project, directory) || !api.sys.directoryExists(directory)) return false;
    return isInside(project, realpathSync(directory));
  }

  function inNodeModules(file: string): boolean {
    return relative(project, file).split(sep).includes('node_modules');
  }

  function canRead(file: string): boolean {
    if (!isInside(project, file)) return false;
    if (inputs === undefined || !fingerprintRequired(file) || inNodeModules(file)) return true;
    if (inputs.fileDigests.has(file)) return true;
    if (file.endsWith('.json') && (file === output || api.sys.fileExists(file))) {
      readFailure ??= new Error(
        `Unsupported JSON resolution target outside the collector fingerprint: ${file}`,
      );
      throw readFailure;
    }
    return false;
  }

  if (graph?.virtual.size) {
    // Vue scripts are modules even without imports. Override only virtual
    // source creation so ordinary global scripts retain their configured scope.
    const getSourceFile = host.getSourceFile.bind(host);
    const setExternalModuleIndicator = api.getSetExternalModuleIndicator({
      ...parsed.options,
      moduleDetection: api.ModuleDetectionKind.Force,
    });
    host.getSourceFile = (name, options, onError, fresh) => {
      if (!graph.virtual.has(inputPath(name))) return getSourceFile(name, options, onError, fresh);
      const settings = typeof options === 'number' ? { languageVersion: options } : options;
      return getSourceFile(name, { ...settings, setExternalModuleIndicator }, onError, fresh);
    };
  }
  host.getCurrentDirectory = () => project;
  host.fileExists = (name) => {
    const file = inputPath(name);
    return graph?.virtual.has(file) === true || (canRead(file) && api.sys.fileExists(file));
  };
  host.directoryExists = (name) => localDirectory(resolve(project, name));
  host.getDirectories = (name) => {
    const directory = resolve(project, name);
    return localDirectory(directory) ? api.sys.getDirectories(directory) : [];
  };
  host.readFile = (filename) => {
    const file = inputPath(filename);
    const virtual = graph?.virtual.get(file);
    if (virtual) return virtual.text;
    if (!canRead(file)) return undefined;
    try {
      if (
        inNodeModules(file) ||
        (!(file.endsWith('.json') && fingerprintRequired(file)) &&
          !/\.(?:[cm]?ts|tsx)$/u.test(file) &&
          !(inputs?.coverJavaScript === true && /\.(?:[cm]?js|jsx)$/u.test(file)))
      ) {
        if (!api.sys.fileExists(file)) return undefined;
        const canonical = realpathSync(file);
        if (!isInside(project, canonical)) return undefined;
        if (graph && inNodeModules(file) && !inputs?.fileDigests.has(canonical))
          throw new Error('Unbound installed compiler input: ' + file);
        if (inNodeModules(file) && /\.d\.[cm]?ts$/iu.test(file)) {
          // Track both the resolved bytes and the link used by npm or pnpm.
          assertProjectSource(project, canonical);
          const bytes = readFileSync(canonical);
          const digest = sha256(bytes);
          if (
            (graph && inputs?.fileDigests.get(canonical) !== digest) ||
            (declarationPaths.get(file) ?? canonical) !== canonical ||
            (sourceDigests.get(canonical) ?? digest) !== digest
          ) {
            throw new Error('Declaration changed while building the TypeScript Program');
          }
          declarationPaths.set(file, canonical);
          sourceDigests.set(canonical, digest);
          return decodeCompilerText(bytes);
        }
        return compilerReadFile(file);
      }
      // TypeScript's getSourceFile calls this reader. Retain the original BOM and bytes for offsets.
      if (lstatSync(file, { throwIfNoEntry: false }) === undefined) return undefined;
      assertProjectSource(project, file);
      const bytes = readFileSync(file);
      const digest = sha256(bytes);
      const previous = sourceDigests.get(file) ?? inputs?.fileDigests.get(file);
      if (previous !== undefined && previous !== digest) {
        throw new Error('Source changed while building the TypeScript Program');
      }
      const text = file.endsWith('.json') ? decodeCompilerText(bytes) : sourceDecoder.decode(bytes);
      sourceDigests.set(file, digest);
      return text;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      // TypeScript can turn a thrown read into an empty source and a semantic diagnostic.
      readFailure ??= new Error(`Could not read TypeScript input ${file}: ${message}`, { cause });
      throw readFailure;
    }
  };
  host.writeFile = () => {
    throw new Error('The TypeScript collector does not emit files');
  };
  const program = api.createProgram({ rootNames: parsed.fileNames, options: parsed.options, host });
  if (readFailure !== undefined) throw readFailure;
  const optionDiagnostics = program.getOptionsDiagnostics();
  // TypeScript resolves paths from the config directory even when TS5090 flags a bare target.
  failDiagnostic(
    api,
    inputs?.scopedAliasResolution === true && parsed.options.baseUrl === undefined
      ? optionDiagnostics.filter(({ code }) => code !== 5090)
      : optionDiagnostics,
  );
  for (const file of program.getSourceFiles()) {
    if (
      !program.isSourceFileFromExternalLibrary(file) &&
      !program.isSourceFileDefaultLibrary(file)
    ) {
      const path = inputPath(file.fileName);
      if (!graph?.virtual.has(path)) assertProjectSource(project, path);
    }
  }
  return {
    api,
    identity,
    program,
    verifySources: () => {
      if (readFailure !== undefined) throw readFailure;
      for (const [file, canonical] of declarationPaths) {
        if (realpathSync(file) !== canonical)
          throw new Error('TypeScript declaration target changed during collection: ' + file);
      }
      for (const [file, digest] of sourceDigests) {
        try {
          assertProjectSource(project, file);
          if (sha256(readFileSync(file)) === digest) continue;
        } catch (cause) {
          throw new Error(`Could not recheck TypeScript source after collection: ${file}`, {
            cause,
          });
        }
        throw new Error(`TypeScript source changed during collection: ${file}`);
      }
    },
  };
}
