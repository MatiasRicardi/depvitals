import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import type * as TypeScript from 'typescript';

type Compiler = typeof TypeScript;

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
    api = require(path) as Compiler;
    if (api.version !== supportedVersion || typeof api.createProgram !== 'function') {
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
      entrySha256: createHash('sha256').update(bytes).digest('hex'),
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

function failDiagnostic(api: Compiler, diagnostics: readonly TypeScript.Diagnostic[]): void {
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

export async function openCompilerProgram(project: string): Promise<{
  readonly api: Compiler;
  readonly identity: CompilerIdentity;
  readonly program: TypeScript.Program;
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
    api.sys,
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
  const localDirectory = (directory: string): boolean =>
    relative(project, directory) === '' || isInside(project, directory);

  host.getCurrentDirectory = () => project;
  host.fileExists = (name) => {
    const file = resolve(project, name);
    return isInside(project, file) && api.sys.fileExists(file);
  };
  host.directoryExists = (name) => {
    const directory = resolve(project, name);
    return localDirectory(directory) && api.sys.directoryExists(directory);
  };
  host.getDirectories = (name) => {
    const directory = resolve(project, name);
    return localDirectory(directory) ? api.sys.getDirectories(directory) : [];
  };
  host.readFile = (filename) => {
    const file = resolve(project, filename);
    if (!isInside(project, file)) return undefined;
    const inModules = relative(project, file).split(sep).includes('node_modules');
    if (!/\.(?:[cm]?ts|tsx)$/u.test(file) || inModules) {
      if (!api.sys.fileExists(file) || !isInside(project, realpathSync(file))) return undefined;
      return compilerReadFile(file);
    }
    // TypeScript's default reader strips the BOM. Authored source positions need the original text.
    if (lstatSync(file, { throwIfNoEntry: false }) === undefined) return undefined;
    assertProjectSource(project, file);
    return sourceDecoder.decode(readFileSync(file));
  };
  host.writeFile = () => {
    throw new Error('The TypeScript collector does not emit files');
  };
  const program = api.createProgram({ rootNames: parsed.fileNames, options: parsed.options, host });
  failDiagnostic(api, program.getOptionsDiagnostics());
  for (const file of program.getSourceFiles()) {
    if (
      !program.isSourceFileFromExternalLibrary(file) &&
      !program.isSourceFileDefaultLibrary(file)
    ) {
      assertProjectSource(project, resolve(project, file.fileName));
    }
  }
  failDiagnostic(api, program.getSyntacticDiagnostics());
  return { api, identity, program };
}
