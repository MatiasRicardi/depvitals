import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runCli } from '../src/cli/runCli.js';
import { analyzeProjectDetailed } from '../src/core/analyzeProject.js';
import { createScanContext } from '../src/core/scanContext.js';

const owners = ['@angular/compiler', '@angular/compiler-cli', 'typescript'];
const dependencies = Object.fromEntries([...owners, 'tslib', 'rxjs'].map((name) => [name, '1']));
const builder = '@angular/build:application';
const options = { tsConfig: 'app.json', browser: 'src/main.ts' };
const build = { builder, options };
const base = '/projects/shop/architect/build';
let scratch: string;
let root: string;
async function put(file: string, data: unknown): Promise<void> {
  const path = join(root, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof data === 'string' ? data : JSON.stringify(data));
}
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'depvitals-angular-tools-'));
  root = join(scratch, 'projects', 'shop');
  await put('package.json', { dependencies });
  await put('src/main.ts', 'export {};');
  await put('app.json', { files: ['src/main.ts'] });
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});
async function workspace(
  architect: object = { build },
  cache: unknown = {},
  project: object = {},
): Promise<void> {
  await put('angular.json', {
    version: 1,
    cli: { cache },
    projects: {
      shop: { projectType: 'application', root: '', sourceRoot: 'src', architect, ...project },
    },
  });
}
async function scan(): ReturnType<typeof analyzeProjectDetailed> {
  return analyzeProjectDetailed(await createScanContext(root), { diagnostics: true });
}
it.each([
  builder,
  '@angular-devkit/build-angular:application',
  '@angular-devkit/build-angular:browser',
])('proves only the declared AOT owners for %s', async (selector) => {
  const browser = { main: 'src/main.ts', tsConfig: 'app.json', index: '', outputPath: 'dist/site' };
  await workspace({
    build: { builder: selector, options: selector.endsWith(':browser') ? browser : options },
  });
  const result = await scan();
  expect(result.findings).toEqual({
    unusedDependencies: ['rxjs', 'tslib'],
    unusedDevDependencies: [],
    missingDependencies: [],
  });
  for (const owner of owners) {
    const row = result.packages.find((p) => p.name === owner);
    expect(row?.evidence).toEqual([
      {
        kind: 'framework',
        rule: 'angular.aot',
        owner,
        selector: owner,
        origin: { file: 'angular.json', pointer: base + '/builder', value: selector },
        provider: { file: 'angular.json', pointer: base + '/options/tsConfig', value: 'app.json' },
      },
    ]);
    const cli = await runCli(['--typescript', 'off', '--explain', owner, '--format', 'json'], {
      cwd: root,
      version: '0.9.0',
    });
    expect(cli.exitCode).toBe(0);
    expect(JSON.parse(cli.stdout)).toMatchObject({ packages: [row] });
  }
});
it('preserves the selected config pointer, deduplicates inherited proof and ignores disabled variants', async () => {
  await put('prod.json', { files: ['src/main.ts'] });
  await workspace({
    build: {
      builder,
      options: { ...options, aot: false },
      configurations: {
        'prod~/x': { tsConfig: 'prod.json', aot: true },
        first: { aot: true },
        second: { aot: true },
      },
    },
  });
  const row = (await scan()).packages.find((p) => p.name === 'typescript');
  expect(row?.evidence).toMatchObject([
    { provider: { pointer: base + '/configurations/prod~0~1x/tsConfig', value: 'prod.json' } },
    { provider: { pointer: base + '/options/tsConfig', value: 'app.json' } },
  ]);
});
it.each([
  { build: { builder, options: { ...options, aot: false } } },
  {
    build: {
      builder,
      options,
      defaultConfiguration: 'jit',
      configurations: { jit: { aot: false } },
    },
  },
  { test: { builder: '@angular/build:karma', options: { tsConfig: 'app.json', aot: true } } },
  { serve: { builder: '@angular/build:dev-server', options: { buildTarget: 'shop:build' } } },
  { build: { builder: 'unrelated:application', options } },
  { build: { builder, options: { ...options, browser: 'absent.ts' } } },
  { build: { builder, options: { tsConfig: 'absent.json' } } },
])('does not infer compiler usage for %j', async (targets) => {
  await workspace(targets);
  expect((await scan()).findings.unusedDependencies).toEqual(Object.keys(dependencies).sort());
});
it('leaves undeclared owners absent and respects direct helper imports', async () => {
  await put('package.json', { dependencies: { tslib: '1' } });
  await put('src/main.ts', "import {__assign} from 'tslib';");
  await workspace();
  expect((await scan()).findings).toEqual({
    unusedDependencies: [],
    unusedDevDependencies: [],
    missingDependencies: [],
  });
});
it('reports exact selected cache and output directories, preserving nested namesakes and authored code', async () => {
  await workspace({
    build: {
      builder,
      options: { ...options, outputPath: 'release/site' },
      configurations: { qa: { outputPath: { base: 'artifacts/qa' } } },
    },
  });
  for (const path of ['.angular/cache', 'release/site', 'artifacts/qa'])
    await put(path + '/generated.js', "import 'generated';import 'tslib';");
  await put('nested/.angular/cache/main.js', "import 'nested-cache';");
  await put('nested/release/site/main.js', "import 'nested-output';");
  await put('src/cache.js', "import 'authored';");
  const cli = await runCli(['--typescript', 'off', '--diagnostics', '--format', 'json'], {
    cwd: root,
    version: '0.9.0',
  });
  expect(cli.exitCode).toBe(1);
  expect(JSON.parse(cli.stdout)).toMatchObject({
    scope: { ignorePaths: ['.angular/cache', 'artifacts/qa', 'release/site'] },
    diagnostics: { sourceFilesScanned: 4 },
    findings: {
      unusedDependencies: ['rxjs', 'tslib'],
      missingDependencies: ['authored', 'nested-cache', 'nested-output'],
    },
  });
});
it('preserves the source filename on parse failure with and without build output', async () => {
  await workspace({ build: { builder, options: { ...options, outputPath: 'release' } } });
  await put('src/main.ts', "import 'unfinished");
  const alias = join(scratch, 'alias');
  await symlink(dirname(root), alias, 'junction');
  const cwd = join(alias, 'shop');
  const run = (): ReturnType<typeof runCli> =>
    runCli(['--typescript', 'off', '--format', 'json'], {
      cwd,
      version: '0.9.0',
    });
  const baseline = await run();
  expect(baseline).toEqual({
    exitCode: 1,
    stdout: '',
    stderr: `Source file ${join(cwd, 'src/main.ts')} could not be analyzed: Unterminated string literal\n`,
  });
  await put('release/bundle.js', "import 'generated';");
  expect(await run()).toEqual(baseline);
  await put('release/bundle.js', "import 'broken");
  expect(await run()).toEqual(baseline);
});
it('scans a project beneath a linked parent with populated Vite cache and build output', async () => {
  await workspace({ build: { builder, options: { ...options, outputPath: 'release' } } });
  await put('src/main.ts', "import 'rxjs';");
  await put('release/bundle.js', "import 'output-probe';");
  const deps = '.angular/cache/20.3.0/shop/vite/deps';
  await put(deps + '/package.json', { type: 'module' });
  await put(deps + '/bundle.js', "import 'cache-probe';");
  const alias = join(scratch, 'alias');
  await symlink(dirname(root), alias, 'junction');
  const cli = await runCli(['--typescript', 'off', '--format', 'json', '--diagnostics'], {
    cwd: join(alias, 'shop'),
    version: '0.9.0',
  });
  expect(cli.stderr).toBe('');
  expect(cli.exitCode).toBe(1);
  expect(JSON.parse(cli.stdout)).toMatchObject({
    scope: { ignorePaths: ['.angular/cache', 'release'] },
    diagnostics: { sourceFilesScanned: 1 },
    findings: { unusedDependencies: ['tslib'], missingDependencies: [] },
  });
});
it('uses the configured cache instead of the default and retains existing ignores', async () => {
  await put('depvitals.config.json', { ignorePaths: ['vendor'] });
  await workspace({ build }, { enabled: true, path: './work/cache/', environment: 'all' });
  await put('work/cache/generated.js', "import 'generated';");
  await put('.angular/cache/actual.js', "import 'actual';");
  const result = await scan();
  expect(result.config.ignorePaths).toEqual(['vendor', 'work/cache']);
  expect(result.findings.missingDependencies).toEqual(['actual']);
});
it.each([
  { enabled: false },
  { enabled: 'yes' },
  { path: '../unsafe' },
  { path: '.' },
  { environment: 'unknown' },
])('retains probes with disabled or invalid cache %j', async (cache) => {
  await workspace({ build }, cache);
  await put('.angular/cache/actual.js', "import 'actual';");
  expect((await scan()).findings.missingDependencies).toEqual(['actual']);
});
it.each([
  'root',
  'entry',
  'config',
  'manifest',
  'child',
  'nested',
  'source',
  'include',
  'alias',
  'asset',
  'missing',
  'unsupported',
  'symlink',
  'unverified',
])('protects %s output collisions', async (mode) => {
  const dir = 'release';
  await put(dir + '/actual.js', "import 'actual';");
  if (mode === 'config') await put(dir + '/tsconfig.json', {});
  if (mode === 'manifest')
    await put('package.json', { dependencies, exports: { '.': './release/actual.js' } });
  if (mode === 'child') await put(dir + '/package.json', {});
  if (mode === 'nested') await put(dir + '/sub/package.json', {});
  if (mode === 'source') await put('app.json', { files: ['release/actual.js'] });
  if (mode === 'include') await put('app.json', { include: ['release/**/*.ts'] });
  if (mode === 'alias')
    await put('app.json', { compilerOptions: { paths: { 'ui/*': ['./release/*'] } } });
  if (mode === 'symlink') await symlink(join(root, dir), join(root, 'linked'), 'junction');
  const target = {
    builder: mode === 'unsupported' ? 'other:build' : builder,
    options: {
      ...options,
      outputPath: mode === 'symlink' ? 'linked' : mode === 'root' ? '.' : dir,
      ...(mode === 'entry'
        ? { browser: 'release/actual.js' }
        : mode === 'missing'
          ? { browser: 'missing.ts' }
          : mode === 'asset'
            ? { scripts: [{ input: 'release/actual.js' }] }
            : {}),
    },
  };
  await workspace({ build: target }, {}, mode === 'unverified' ? { sourceRoot: 'release' } : {});
  const result = await scan();
  expect(result.config.ignorePaths).toEqual([]);
  expect(result.findings.missingDependencies).toEqual(['actual']);
});

it.each([
  { base: 'release', browser: '../unsafe' },
  { base: 'release', extra: true },
  { base: 'release', media: '' },
  '../release',
  '/release',
  'C:/release',
])('does not prune ambiguous or escaping output %j', async (outputPath) => {
  await put('release/actual.js', "import 'actual';");
  await workspace({ build: { builder, options: { ...options, outputPath } } });
  expect((await scan()).findings.missingDependencies).toEqual(['actual']);
});
it.each([
  { config: {}, selected: true },
  { config: { include: ['**/*.ts'] }, selected: true },
  { config: { exclude: ['release'] }, selected: false },
  { config: { files: ['src/main.ts'] }, selected: false },
])(
  'checks output files against TypeScript membership for $config',
  async ({ config, selected }) => {
    await put('release/helper.ts', "import 'rxjs'; import 'actual';");
    await put('app.json', config);
    await workspace({ build: { builder, options: { ...options, outputPath: 'release' } } });
    const result = await scan();
    expect(result.config.ignorePaths).toEqual(selected ? [] : ['release']);
    expect(result.findings.missingDependencies).toEqual(selected ? ['actual'] : []);
    expect(result.findings.unusedDependencies).toEqual(selected ? ['tslib'] : ['rxjs', 'tslib']);
  },
);
it('ignores a cache namesake without a verified workspace', async () => {
  await put('.angular/cache/actual.js', "import 'actual';");
  expect((await scan()).findings.missingDependencies).toEqual(['actual']);
  await workspace({ build: { builder: 'other:application', options } });
  expect((await scan()).findings.missingDependencies).toEqual(['actual']);
});
it('keeps an overridden output in scope and prunes only the selected replacement', async () => {
  await put('previous/main.js', "import 'actual';");
  await put('current/main.js', "import 'generated';");
  await workspace({
    build: {
      builder,
      options: { ...options, outputPath: 'previous' },
      defaultConfiguration: 'prod',
      configurations: { prod: { outputPath: { base: 'current', browser: '' } } },
    },
  });
  const result = await scan();
  expect(result.config.ignorePaths).toEqual(['current']);
  expect(result.findings.missingDependencies).toEqual(['actual']);
});

it.each(['cache', 'real package', 'other path', 'other manifest', 'build', 'shared path'])(
  'checks Vite optimizer boundaries in %s',
  async (mode) => {
    const outputPath =
      mode === 'shared path' ? '.angular/cache' : mode === 'build' ? 'release' : 'site';
    const dir = mode === 'build' ? 'release' : '.angular/cache';
    const deps = dir + '/20.3.0/shop/' + (mode === 'other path' ? 'lib' : 'vite') + '/deps';
    await workspace({ build: { builder, options: { ...options, outputPath } } });
    await put(
      deps + '/package.json',
      mode === 'real package' ? { type: 'module', name: 'child' } : { type: 'module' },
    );
    if (mode === 'other manifest') await put(dir + '/child/package.json', {});
    await put(deps + '/bundle.js', "import 'rxjs'; import 'probe';");
    const result = await scan();
    expect(result.config.ignorePaths).toEqual(mode === 'cache' ? [dir] : []);
    if (mode === 'cache') {
      expect(result.findings.missingDependencies).toEqual([]);
      expect(result.findings.unusedDependencies).toContain('rxjs');
    }
  },
);

const component =
  "import {Component} from '@angular/core'; @Component({styleUrl:'../release/theme.scss'}) class App {}";
const entrySources = {
  helper: "import '../release/helper';",
  style: component,
  template: component.replace(
    "styleUrl:'../release/theme.scss'",
    "templateUrl:'../release/view.html'",
  ),
  transitive: "import './barrel';",
  unreachable: 'export {};',
  missing: component.replace('theme.scss', 'absent.scss'),
};
it.each(Object.entries(entrySources))(
  'protects reachable Angular inputs in a build directory (%s)',
  async (mode, source) => {
    await put('package.json', {
      dependencies: { ...dependencies, bootstrap: '1', '@angular/core': '1' },
    });
    await workspace({
      build: { builder, options: { ...options, outputPath: 'release', deleteOutputPath: false } },
    });
    await put('src/main.ts', source);
    await put('src/barrel.ts', "import './main'; import './view';");
    await put('src/view.ts', component);
    if (mode === 'helper') await put('release/helper.ts', "import 'rxjs';");
    else if (mode === 'template')
      await put(
        'release/view.html',
        '<link rel="stylesheet" href="node_modules/bootstrap/site.css">',
      );
    else await put('release/theme.scss', '@import "bootstrap/site.css";');
    const result = await scan();
    const excluded = mode === 'unreachable' || mode === 'missing';
    expect(result.config.ignorePaths).toEqual(excluded ? ['release'] : []);
    if (excluded) expect(result.findings.unusedDependencies).toContain('bootstrap');
    else
      expect(result.findings.unusedDependencies).not.toContain(
        mode === 'helper' ? 'rxjs' : 'bootstrap',
      );
  },
);
