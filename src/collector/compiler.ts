import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { compileFunction } from 'node:vm';

import type * as TypeScript from 'typescript';

type Compiler = typeof TypeScript & {
  isInExpressionContext(node: TypeScript.Node): boolean;
  // This entry point is present in the exact supported compiler build.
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

const supportedVersion = '5.9.3';
export const compilerConfigName = 'tsconfig.json';

export type CompilerIdentity = {
  readonly name: 'typescript';
  readonly version: typeof supportedVersion;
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

function loadCompiler(project: string): { api: Compiler; identity: CompilerIdentity } {
  const compiler = localPackage(project, 'typescript');
  if (compiler === undefined) {
    throw new Error(
      `Install TypeScript ${supportedVersion} in the selected project's npm or pnpm node_modules`,
    );
  }
  if (compiler.manifest['version'] !== supportedVersion) {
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
      projectRequire: NodeJS.Require,
      module: { exports: unknown },
      filename: string,
      directory: string,
    ) => void;
    execute.call(module.exports, module.exports, createRequire(path), module, path, dirname(path));
    api = module.exports as Compiler;
    if (
      api.version !== supportedVersion ||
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
      version: supportedVersion,
      entrySha256: sha256(bytes),
    },
  };
}

const unsupportedOptions = [
  'allowJs',
  'baseUrl',
  'checkJs',
  'customConditions',
  'moduleSuffixes',
  'noResolve',
  'paths',
  'plugins',
  'preserveSymlinks',
  'resolvePackageJsonExports',
  'resolvePackageJsonImports',
  'rootDirs',
  'typeRoots',
];

/** Read one exact regular root config and leave its interpretation to the selected compiler. */
async function readConfig(project: string): Promise<string> {
  const file = join(project, compilerConfigName);
  try {
    if (!(await readdir(project)).includes(compilerConfigName) || !(await lstat(file)).isFile()) {
      throw new Error('Expected a regular config file');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file));
  } catch (cause) {
    throw new Error('Select a project with a regular root tsconfig.json encoded as UTF-8', {
      cause,
    });
  }
}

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

function scopedConfigHost(api: Compiler, project: string): TypeScript.ParseConfigHost {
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
          return { files, directories };
        },
        (name) => name,
      ),
  };
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function openCompilerProgram(project: string): Promise<{
  readonly api: Compiler;
  readonly identity: CompilerIdentity;
  readonly program: TypeScript.Program;
  readonly verifySources: () => void;
}> {
  const config = await readConfig(project);
  const { api, identity } = loadCompiler(project);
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
    scopedConfigHost(api, project),
    project,
    { noEmit: true, incremental: false, composite: false, traceResolution: false },
    filename,
  );
  failDiagnostic(api, parsed.errors);
  if (
    parsed.options.module !== api.ModuleKind.Node16 ||
    (parsed.options.moduleResolution !== undefined &&
      parsed.options.moduleResolution !== api.ModuleResolutionKind.Node16)
  ) {
    throw new Error('Set tsconfig.json module to Node16 and use Node16 module resolution');
  }
  if (parsed.fileNames.length === 0) throw new Error('Root tsconfig.json selected no source files');
  for (const file of parsed.fileNames) assertProjectSource(project, file);

  const host = api.createCompilerHost(parsed.options);
  const compilerReadFile = host.readFile.bind(host);
  const sourceDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const sourceDigests = new Map<string, string>();
  let readFailure: Error | undefined;

  function localDirectory(directory: string): boolean {
    if (relative(project, directory) === '') return true;
    if (!isInside(project, directory) || !api.sys.directoryExists(directory)) return false;
    return isInside(project, realpathSync(directory));
  }

  host.getCurrentDirectory = () => project;
  host.fileExists = (name) => {
    const file = resolve(project, name);
    return isInside(project, file) && api.sys.fileExists(file);
  };
  host.directoryExists = (name) => localDirectory(resolve(project, name));
  host.getDirectories = (name) => {
    const directory = resolve(project, name);
    return localDirectory(directory) ? api.sys.getDirectories(directory) : [];
  };
  host.readFile = (filename) => {
    const file = resolve(project, filename);
    if (!isInside(project, file)) return undefined;
    try {
      const inModules = relative(project, file).split(sep).includes('node_modules');
      if (!/\.(?:[cm]?ts|tsx)$/u.test(file) || inModules) {
        if (!api.sys.fileExists(file) || !isInside(project, realpathSync(file))) return undefined;
        return compilerReadFile(file);
      }
      // TypeScript's getSourceFile calls this reader. Retain the original BOM and bytes for offsets.
      if (lstatSync(file, { throwIfNoEntry: false }) === undefined) return undefined;
      assertProjectSource(project, file);
      const bytes = readFileSync(file);
      const digest = sha256(bytes);
      const previous = sourceDigests.get(file);
      if (previous !== undefined && previous !== digest) {
        throw new Error('Source changed while building the TypeScript Program');
      }
      const text = sourceDecoder.decode(bytes);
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
  failDiagnostic(api, program.getOptionsDiagnostics());
  for (const file of program.getSourceFiles()) {
    if (
      !program.isSourceFileFromExternalLibrary(file) &&
      !program.isSourceFileDefaultLibrary(file)
    ) {
      assertProjectSource(project, resolve(project, file.fileName));
    }
  }
  return {
    api,
    identity,
    program,
    verifySources: () => {
      if (readFailure !== undefined) throw readFailure;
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
