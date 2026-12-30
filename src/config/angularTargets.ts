import { posix } from 'node:path';
import type { TypeScriptGraph } from './typescriptGraph.js';
import { jsonPointer, type FrameworkEvidence } from '../core/evidence.js';

type Options = Readonly<Record<string, unknown>>;
const modern = '@angular/build';
const devkit = '@angular-devkit/build-angular';
const builders = new Map([
  [modern + ':application', 'build'],
  [devkit + ':application', 'build'],
  [devkit + ':browser', 'build'],
  [modern + ':dev-server', 'serve'],
  [devkit + ':dev-server', 'serve'],
  [modern + ':karma', 'test'],
  [devkit + ':karma', 'test'],
]);

/** The graph and the evidence producer must agree on the builder's slot. */
function supportedBuilder(pointer: string, selector: unknown): selector is string {
  if (typeof selector !== 'string') return false;
  const slot = builders.get(selector);
  return slot !== undefined && pointer.endsWith('/' + slot);
}

// Angular CLI 20.3.0 top-level schema keys and value kinds. Validate
// selection data here. Assets and toolchain proof have separate semantics.
type Shape = ReadonlyMap<string, string>;
function shape(groups: Record<string, string>, base?: Shape): Shape {
  const keys = new Map(base);
  for (const [kinds, list] of Object.entries(groups))
    for (const key of list.split(' ')) keys.set(key, kinds);
  return keys;
}
const build = shape({
  array: 'assets scripts styles fileReplacements budgets allowedCommonJsDependencies',
  string:
    'tsConfig deployUrl inlineStyleLanguage baseHref i18nMissingTranslation i18nDuplicateTranslation outputHashing webWorkerTsConfig crossOrigin',
  object: 'stylePreprocessorOptions',
  boolean:
    'aot verbose progress watch deleteOutputPath preserveSymlinks extractLicenses namedChunks subresourceIntegrity statsJson',
  'boolean object': 'optimization sourceMap',
  'boolean array': 'localize',
  number: 'poll',
});
const application = shape(
  {
    string: 'browser outputMode',
    array: 'polyfills externalDependencies conditions',
    'string boolean': 'server serviceWorker',
    object: 'security loader define',
    boolean: 'clearScreen appShell',
    'object string': 'outputPath',
    'string object boolean': 'index',
    'boolean object': 'prerender ssr',
  },
  build,
);
const browser = shape(
  {
    string: 'main outputPath resourcesOutputPath ngswConfigPath',
    'array string': 'polyfills',
    boolean: 'vendorChunk commonChunk buildOptimizer serviceWorker',
    'string object': 'index',
  },
  build,
);
const test = shape({
  string: 'main tsConfig karmaConfig inlineStyleLanguage webWorkerTsConfig',
  array: 'assets scripts styles include exclude codeCoverageExclude fileReplacements reporters',
  object: 'stylePreprocessorOptions',
  'object boolean': 'sourceMap',
  boolean: 'progress watch preserveSymlinks codeCoverage aot',
  number: 'poll',
  'string boolean': 'browsers',
});
const serve = shape({
  string: 'buildTarget host proxyConfig sslKey sslCert servePath',
  number: 'port poll',
  boolean: 'ssl open verbose liveReload hmr watch',
  object: 'headers',
  'string boolean': 'inspect',
  'boolean object': 'prebundle',
});
const schemas = new Map([
  [modern + ':application', application],
  [devkit + ':application', application],
  [devkit + ':browser', browser],
  [
    modern + ':karma',
    shape({ array: 'polyfills externalDependencies', object: 'loader define' }, test),
  ],
  [devkit + ':karma', shape({ 'array string': 'polyfills', string: 'builderMode' }, test)],
  [modern + ':dev-server', shape({ 'array boolean': 'allowedHosts' }, serve)],
  [
    devkit + ':dev-server',
    shape(
      { string: 'publicHost', boolean: 'disableHostCheck forceEsbuild', array: 'allowedHosts' },
      serve,
    ),
  ],
]);

function validOptions(schema: Shape, options: Options): boolean {
  for (const [key, value] of Object.entries(options)) {
    const kind = Array.isArray(value) ? 'array' : typeof value;
    if (value === null || !schema.get(key)?.split(' ').includes(kind)) return false;
  }
  return true;
}

type Variant = {
  pointer: string;
  selector: string;
  name: string;
  options: Options;
  validBuilderOptions: boolean;
  // Original location for each effective option, including inherited keys.
  optionPointer: (key: string) => string;
};
function record(value: unknown): value is Options {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function validName(value: string): boolean {
  return value.length > 0 && !/[:,\s]|\p{Cc}/u.test(value);
}

export function angularVariants(
  pointer: string,
  target: Options,
  requested: Iterable<string> = [],
): Variant[] {
  const selector = target['builder'];
  if (!supportedBuilder(pointer, selector)) return [];
  const schema = schemas.get(selector);
  const base = target['options'] ?? {};
  const configs = target['configurations'] ?? {};
  if (!schema || !record(base) || !record(configs)) return [];
  // A newer CLI may add options without changing TypeScript resolution.
  // Keep the effective tsConfig but never credit an unrecognized option set.
  const knownBase = Object.fromEntries(Object.entries(base).filter(([key]) => schema.has(key)));
  const knownKeys = Object.keys(base).length === Object.keys(knownBase).length;
  const fallback = target['defaultConfiguration'];
  const names = new Set(Object.keys(configs).filter(validName));
  if (fallback === undefined) names.add('');
  else if (typeof fallback === 'string' && fallback) names.add(fallback);
  for (const name of requested) if (name) names.add(name);
  const result: Variant[] = [];
  for (const name of names) {
    let supported = knownKeys;
    const options: Record<string, unknown> = { ...knownBase };
    const origins = new Map<string, string>();
    // Architect applies whole-key overrides left to right. Validate only
    // after the final override and keep the last writer for each pointer.
    const complete =
      !name ||
      name.split(',').every((part) => {
        const key = part.trim();
        const override = configs[key];
        if (!validName(key) || !Object.hasOwn(configs, key) || !record(override)) return false;
        for (const [field, value] of Object.entries(override)) {
          if (!schema.has(field)) {
            supported = false;
            continue;
          }
          options[field] = value;
          origins.set(field, key);
        }
        return true;
      });
    if (!complete) continue;
    result.push({
      pointer,
      selector,
      name,
      options,
      validBuilderOptions: supported && validOptions(schema, options),
      optionPointer: (key) => {
        const source = origins.get(key);
        return (
          pointer +
          (source === undefined
            ? jsonPointer('options', key)
            : jsonPointer('configurations', source, key))
        );
      },
    });
  }
  return result;
}

export type AngularSelection = { compiler: Variant; server?: Variant };

export function angularSelections(
  targets: ReadonlyMap<string, Options>,
  pointer: string,
  target: Options,
  id: string,
): AngularSelection[] {
  const servers = new Map<string, Variant>();
  if (pointer.endsWith('/build')) {
    const path = pointer.replace(/[/]build$/u, '/serve');
    const serveTarget = targets.get(path);
    if (serveTarget) {
      for (const variant of angularVariants(path, serveTarget)) {
        if (!variant.validBuilderOptions) continue;
        const ref = variant.options['buildTarget'];
        if (typeof ref !== 'string') continue;
        const [project, slot, configuration, ...rest] = ref.split(':');
        if (project !== id || slot !== 'build' || rest.length || configuration === '') continue;
        const name = configuration ?? target['defaultConfiguration'] ?? '';
        if (typeof name === 'string') servers.set(name, variant);
      }
    }
  }
  return angularVariants(pointer, target, servers.keys()).map((compiler) => {
    const server = servers.get(compiler.name);
    return server ? { compiler, server } : { compiler };
  });
}

function compilerTarget(
  variant: Variant,
  configs: ReadonlySet<string>,
  inventory: ReadonlyMap<string, boolean>,
): boolean {
  const { options, selector } = variant;
  const ts = options['tsConfig'];
  if (typeof ts !== 'string' || !configs.has(posix.normalize(ts))) return false;
  if (
    selector === devkit + ':browser' &&
    (!options['outputPath'] || !options['main'] || !Object.hasOwn(options, 'index'))
  )
    return false;
  for (const key of ['browser', 'main']) {
    const file = options[key];
    if (typeof file === 'string' && !inventory.get(posix.normalize(file))) return false;
  }
  return true;
}

export function eligibleAngularTargets(
  graph: TypeScriptGraph,
  inventory: ReadonlyMap<string, boolean>,
): AngularSelection[] {
  const configs = new Set(graph.projects.map((project) => project.file));
  return (graph.angular ?? []).filter(({ compiler }) =>
    compilerTarget(compiler, configs, inventory),
  );
}

// Angular CLI 20.3 application and browser builds default to AOT.
// Compiler dependencies are justified by the build, never by a serve/test
// target, a dependency of a plugin, or the presence of a root tsconfig.
function aotEvidence(compiler: Variant, declared: ReadonlySet<string>): FrameworkEvidence[] {
  const { pointer, options, selector } = compiler;
  const ts = options['tsConfig'];
  if (
    !pointer.endsWith('/build') ||
    options['aot'] === false ||
    typeof ts !== 'string' ||
    !ts.endsWith('.json') ||
    /[\\:?#]|\p{Cc}/u.test(ts) ||
    ts
      .replace(/^\.\//u, '')
      .split('/')
      .some((part) => !part || part === '.' || part === '..')
  )
    return [];
  const origin = { file: 'angular.json', pointer: pointer + '/builder', value: selector };
  const provider = { file: 'angular.json', pointer: compiler.optionPointer('tsConfig'), value: ts };
  const facts: FrameworkEvidence[] = [];
  for (const owner of ['@angular/compiler', '@angular/compiler-cli', 'typescript']) {
    if (declared.has(owner))
      facts.push({
        kind: 'framework',
        rule: 'angular.aot',
        owner,
        origin,
        provider,
        selector: owner,
      });
  }
  return facts;
}

export function angularBuilderEvidence(
  targets: readonly AngularSelection[],
  declared: ReadonlySet<string>,
): FrameworkEvidence[] {
  const facts: FrameworkEvidence[] = [];
  const credited = new Set<string>();
  function credit(variant: Variant): void {
    const { selector, pointer } = variant;
    const owner = selector.slice(0, selector.indexOf(':'));
    if (!declared.has(owner) || credited.has(pointer)) return;
    credited.add(pointer);
    const proof = { file: 'angular.json', pointer: pointer + '/builder', value: selector };
    facts.push({
      kind: 'framework',
      rule: 'angular.builder',
      owner,
      origin: proof,
      provider: proof,
      selector,
    });
  }
  for (const { compiler, server } of targets) {
    credit(compiler);
    facts.push(...aotEvidence(compiler, declared));
    if (server) credit(server);
  }
  return facts;
}
