import { posix } from 'node:path';
import type { FrameworkInputs } from './frameworkInputs.js';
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
export function supportedBuilder(pointer: string, selector: unknown): selector is string {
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
  // Original location for each effective option, including inherited keys.
  optionPointer: (key: string) => string;
};
function record(value: unknown): value is Options {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function validName(value: string): boolean {
  return value.length > 0 && !/[:,\s]|\p{Cc}/u.test(value);
}

export function angularVariants(pointer: string, target: Options): Variant[] {
  const selector = target['builder'];
  if (!supportedBuilder(pointer, selector)) return [];
  const schema = schemas.get(selector);
  const base = target['options'] ?? {};
  const configs = target['configurations'] ?? {};
  if (!schema || !record(base) || !record(configs)) return [];
  // Unknown base keys survive every override. Reject them before copying the base.
  if (Object.keys(base).some((key) => !schema.has(key))) return [];
  const fallback = target['defaultConfiguration'];
  if (
    fallback !== undefined &&
    (typeof fallback !== 'string' || !validName(fallback) || !Object.hasOwn(configs, fallback))
  )
    return [];
  const result: Variant[] = [];
  const add = (name: string, overrides: Options): void => {
    const options = { ...base, ...overrides };
    if (!validOptions(schema, options)) return;
    result.push({
      pointer,
      selector,
      name,
      options,
      optionPointer: (key) =>
        pointer +
        (Object.hasOwn(overrides, key)
          ? jsonPointer('configurations', name, key)
          : jsonPointer('options', key)),
    });
  };
  if (fallback === undefined) add('', {});
  for (const [name, overrides] of Object.entries(configs)) {
    if (validName(name) && record(overrides)) add(name, overrides);
  }
  return result;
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
    (!options['outputPath'] || !options['main'] || !options['index'])
  )
    return false;
  for (const key of ['browser', 'main']) {
    const file = options[key];
    if (typeof file === 'string' && !inventory.get(posix.normalize(file))) return false;
  }
  return true;
}

export function angularBuilderEvidence(
  inputs: FrameworkInputs,
  graph: TypeScriptGraph,
  inventory: ReadonlyMap<string, boolean>,
  declared: ReadonlySet<string>,
): FrameworkEvidence[] {
  const workspace = inputs.selected.find((input) => input.family === 'angular');
  if (!workspace || graph.skipped.length) return [];
  // readTypeScriptGraph has checked the project root, sourceRoot, package
  // boundaries and compiler files for supported build and test targets.
  const configs = new Set(graph.projects.map((project) => project.file));
  const facts: FrameworkEvidence[] = [];
  const builds = new Map<string, Set<string>>();
  function credit(variant: Variant): void {
    const { selector, pointer } = variant;
    const owner = selector.slice(0, selector.indexOf(':'));
    if (!declared.has(owner)) return;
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
  for (const [pointer, target] of workspace.targets) {
    if (pointer.endsWith('/serve')) continue;
    const eligible = angularVariants(pointer, target).filter((variant) =>
      compilerTarget(variant, configs, inventory),
    );
    const first = eligible[0];
    if (!first) continue;
    credit(first);
    if (pointer.endsWith('/build')) {
      const names = new Set(eligible.map((variant) => variant.name));
      const fallback = target['defaultConfiguration'];
      if (typeof fallback === 'string' && names.has(fallback)) names.add('');
      builds.set(pointer, names);
    }
  }
  for (const [pointer, target] of workspace.targets) {
    if (!pointer.endsWith('/serve')) continue;
    const names = builds.get(pointer.replace(/[/]serve$/u, '/build'));
    if (!names) continue;
    const id = pointer.split('/')[2]?.replaceAll('~1', '/').replaceAll('~0', '~');
    const selected = angularVariants(pointer, target).find(({ options }) => {
      const ref = options['buildTarget'];
      if (typeof ref !== 'string') return false;
      const [project, slot, configuration, ...rest] = ref.split(':');
      return (
        project === id &&
        slot === 'build' &&
        !rest.length &&
        configuration !== '' &&
        names.has(configuration ?? '')
      );
    });
    if (selected) credit(selected);
  }
  return facts;
}
