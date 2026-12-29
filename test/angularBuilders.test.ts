import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, it, expect } from 'vitest';
import { angularVariants } from '../src/config/angularTargets.js';
import { runCli } from '../src/cli/runCli.js';
import { analyzeProjectDetailed } from '../src/core/analyzeProject.js';
import { createScanContext } from '../src/core/scanContext.js';

const modern = '@angular/build';
const legacy = '@angular-devkit/build-angular';
const build = {
  builder: modern + ':application',
  options: { tsConfig: 'app.json', browser: 'src/main.ts' },
};
const serve = { builder: legacy + ':dev-server', options: { buildTarget: 'shop:build' } };
const test = { builder: modern + ':karma', options: { tsConfig: 'spec.json' } };
it('keeps original option pointers when a named variant replaces a whole key', () => {
  const pointer = '/projects/shop/architect/build';
  const [variant] = angularVariants(pointer, {
    ...build,
    options: { ...build.options, styles: ['base.css'] },
    defaultConfiguration: 'prod~/a',
    configurations: { 'prod~/a': { styles: ['prod.css'] } },
  });
  expect(variant?.options['styles']).toEqual(['prod.css']);
  expect(variant?.optionPointer('styles')).toBe(pointer + '/configurations/prod~0~1a/styles');
  expect(variant?.optionPointer('tsConfig')).toBe(pointer + '/options/tsConfig');
});
let root: string;
async function put(file: string, value: unknown): Promise<void> {
  const path = join(root, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'depvitals-angular-'));
  await put('package.json', {
    devDependencies: { [modern]: '20.3.0', [legacy]: '20.3.0', unused: '1' },
  });
  await put('src/main.ts', 'export {};');
  await put('src/index.html', '<main></main>');
  await put('app.json', { compilerOptions: { module: 'ESNext', moduleResolution: 'bundler' } });
  await put('spec.json', { include: ['src/**/*.spec.ts'] });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
async function workspace(targets: object, fields: object = {}): Promise<void> {
  await put('angular.json', {
    version: 1,
    projects: {
      shop: {
        projectType: 'application',
        root: '',
        sourceRoot: 'src',
        architect: targets,
        ...fields,
      },
    },
  });
}
async function scan(): ReturnType<typeof analyzeProjectDetailed> {
  return analyzeProjectDetailed(await createScanContext(root));
}
async function selectors(): Promise<string[]> {
  return (await scan()).packages
    .flatMap((pkg) =>
      pkg.evidence.flatMap((e) =>
        e.kind === 'framework' && e.rule === 'angular.builder' ? [e.selector] : [],
      ),
    )
    .sort();
}
it.each(['architect', 'targets'])(
  'credits exact %s pointers once across selectable configurations',
  async (container) => {
    const id = 'shop~/web';
    await put('angular.json', {
      version: 1,
      projects: {
        [id]: {
          projectType: 'application',
          root: '',
          sourceRoot: 'src',
          [container]: {
            serve: {
              ...serve,
              options: { port: 4200 },
              defaultConfiguration: 'local',
              configurations: { local: { buildTarget: id + ':build:dev' } },
            },
            build: {
              ...build,
              defaultConfiguration: 'prod',
              configurations: { prod: { optimization: true }, dev: { optimization: false } },
            },
            test: { builder: test.builder, configurations: { ci: test.options } },
            other: { builder: 'unused:task' },
          },
        },
      },
    });
    const result = await scan();
    expect(result.findings).toEqual({
      unusedDependencies: [],
      unusedDevDependencies: ['unused'],
      missingDependencies: [],
    });
    for (const [owner, slots] of [
      [modern, ['build', 'test']],
      [legacy, ['serve']],
    ] as const) {
      const pkg = result.packages.find((p) => p.name === owner);
      expect(pkg?.evidence).toEqual(
        slots.map((slot) => {
          const selector = { build, serve, test }[slot].builder;
          const proof = {
            file: 'angular.json',
            pointer: '/projects/shop~0~1web/' + container + '/' + slot + '/builder',
            value: selector,
          };
          return {
            kind: 'framework',
            rule: 'angular.builder',
            owner,
            origin: proof,
            provider: proof,
            selector,
          };
        }),
      );
      const cli = await runCli(['--typescript', 'off', '--explain', owner, '--format', 'json'], {
        cwd: root,
        version: '0.9.0',
      });
      expect(cli.exitCode).toBe(0);
      expect(JSON.parse(cli.stdout)).toMatchObject({ packages: [pkg] });
    }
  },
);
it.each([modern, legacy])('supports application, dev-server and karma for %s', async (owner) => {
  await workspace({
    build: { ...build, builder: owner + ':application' },
    serve: { ...serve, builder: owner + ':dev-server' },
    test: { ...test, builder: owner + ':karma' },
  });
  expect(await selectors()).toEqual(
    ['application', 'dev-server', 'karma'].map((n) => owner + ':' + n),
  );
});
it('selects a complete browser variant and keeps ordinary Angular imports independent', async () => {
  await put(
    'src/main.ts',
    "import {Component} from '@angular/core';import 'unused'; @Component({selector:'app-root'}) export class App {}",
  );
  const browser = {
    builder: legacy + ':browser',
    options: { tsConfig: 'app.json', index: 'src/index.html', main: 'src/main.ts' },
    configurations: { release: { outputPath: 'dist/site' } },
  };
  await workspace({ build: browser, serve });
  expect(await selectors()).toEqual([browser.builder]);
  await workspace({ build: { ...browser, defaultConfiguration: 'release' }, serve });
  expect(await selectors()).toEqual([browser.builder, serve.builder]);
  expect((await scan()).findings).toMatchObject({
    unusedDevDependencies: [modern],
    missingDependencies: ['@angular/core'],
  });
});
it.each([
  '@angular/build:browser',
  '@angular/build:karma',
  '@angular/build:unit-test',
  '@angular/build:dev-server',
  '@angular/build:application:extra',
  '@angular/build:application ',
  ' @angular/build:application',
  '@Angular/build:application',
  '@angular/build/sub:application',
  'unused:application',
  'constructor',
  '',
])('rejects build selector %s', async (builder) => {
  await workspace({ build: { ...build, builder }, serve });
  expect(await selectors()).toEqual([]);
});
it.each([
  'other:build',
  'shop:test',
  'shop:build:missing',
  'shop:build:',
  'shop:build:dev:extra',
  'shop:build:dev,other',
  ' shop:build',
  'shop:build:bad',
])('rejects an invalid serve reference %s', async (buildTarget) => {
  await workspace({
    build: { ...build, configurations: { dev: { aot: true }, bad: { aot: 'yes' } } },
    serve: { ...serve, options: { buildTarget } },
  });
  expect(await selectors()).toEqual([build.builder]);
});
it.each([
  {},
  { tsConfig: 'missing.json' },
  { tsConfig: 'app.json', unknown: true },
  { tsConfig: 'app.json', aot: 'true' },
  { tsConfig: 'app.json', main: 'src/main.ts' },
  { tsConfig: 'app.json', browser: 'missing.ts' },
])('skips invalid build options %j', async (options) => {
  await workspace({ build: { builder: build.builder, options }, serve });
  expect(await selectors()).toEqual([]);
});
it('does not infer absent providers or turn a builder string into a missing dependency', async () => {
  await put('package.json', { dependencies: { [legacy]: '1' } });
  await workspace({ build, serve, test });
  expect(await selectors()).toEqual([serve.builder]);
  expect((await scan()).findings.missingDependencies).toEqual([]);
});
it('ignores unrelated targets, libraries, invalid defaults and ambiguous maps', async () => {
  await workspace({
    unrelated: build,
    build: { ...build, defaultConfiguration: 'missing' },
    serve,
    test: build,
  });
  expect(await selectors()).toEqual([]);
  await workspace({ build }, { projectType: 'library' });
  expect(await selectors()).toEqual([]);
  await workspace({ build }, { targets: { build } });
  expect(await selectors()).toEqual([]);
});
it.each(['ignored', 'child', 'linked', 'outside', 'entry', 'ignored-config'])(
  'rejects %s workspace inputs',
  async (mode) => {
    await workspace(
      { build, serve, test },
      mode === 'outside'
        ? { root: '../outside' }
        : mode === 'linked'
          ? { sourceRoot: 'linked' }
          : {},
    );
    if (mode === 'ignored' || mode === 'ignored-config')
      await put('depvitals.config.json', {
        ignorePaths: [mode === 'ignored' ? 'src' : 'angular.json'],
      });
    if (mode === 'child') await put('src/package.json', {});
    if (mode === 'linked') await symlink(join(root, 'src'), join(root, 'linked'), 'junction');
    if (mode === 'entry') {
      await put('sub/package.json', {});
      await put('sub/main.ts', 'export {};');
      await workspace({
        build: { ...build, options: { ...build.options, browser: 'sub/main.ts' } },
        serve,
      });
    }
    expect(await selectors()).toEqual([]);
  },
);

it('uses the selected compiler path instead of a shadowed missing base', async () => {
  await workspace({
    build: {
      ...build,
      options: { tsConfig: 'old.json' },
      defaultConfiguration: 'production',
      configurations: { production: build.options },
    },
    serve,
    test,
  });
  expect(await selectors()).toEqual([serve.builder, build.builder, test.builder]);
  expect((await createScanContext(root)).typescriptGraph.skipped).toEqual([]);
});
it('isolates a broken variant and rolls back its partial project references', async () => {
  await put('broken.json', { references: [{ path: 'child.json' }, { path: 'cycle.json' }] });
  await put('child.json', {});
  await put('cycle.json', { extends: './cycle.json' });
  await workspace({
    build: {
      ...build,
      options: { tsConfig: 'broken.json' },
      configurations: { dev: build.options },
    },
    serve,
    test,
  });
  expect(await selectors()).toEqual([build.builder, test.builder]);
  const graph = (await createScanContext(root)).typescriptGraph;
  expect(graph.projects.map((project) => project.file)).toEqual(['app.json', 'spec.json']);
  expect([...graph.configs.keys()].sort()).toEqual(['app.json', 'spec.json']);
});
it('accepts an empty browser index but requires the key', async () => {
  const options = { tsConfig: 'app.json', main: 'src/main.ts', outputPath: 'dist' };
  const builder = legacy + ':browser';
  await workspace({ build: { builder, options: { ...options, index: '' } } });
  expect(await selectors()).toEqual([builder]);
  await workspace({ build: { builder, options } });
  expect(await selectors()).toEqual([]);
});
it.each(['default', 'serve'])(
  'merges %s configuration lists in order before checking required keys',
  async (mode) => {
    const builder = legacy + ':browser';
    const target = {
      builder,
      options: { tsConfig: 'app.json', main: 'src/main.ts' },
      configurations: { dev: { index: '', aot: 'bad' }, extra: { outputPath: 'dist', aot: true } },
    };
    async function select(list: string): Promise<string[]> {
      await workspace(
        mode === 'default'
          ? { build: { ...target, defaultConfiguration: list }, serve }
          : { build: target, serve: { ...serve, options: { buildTarget: 'shop:build:' + list } } },
      );
      return selectors();
    }
    expect(await select('dev,extra')).toEqual([builder, serve.builder]);
    expect(await select('extra,dev')).toEqual([]);
    expect(await select('dev,,extra')).toEqual([]);
    expect(await select('dev,missing,extra')).toEqual([]);
  },
);
it('keeps explicit named builds available when a list default cannot resolve', async () => {
  await workspace({
    build: { ...build, defaultConfiguration: 'dev,missing', configurations: { dev: {} } },
    serve: { ...serve, options: { buildTarget: 'shop:build:dev' } },
  });
  expect(await selectors()).toEqual([serve.builder, build.builder]);
});

it.each(['base', 'named', 'kind'])(
  'keeps local aliases without builder credit for unsupported %s options',
  async (mode) => {
    await put('app.json', {
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'bundler',
        paths: { 'helpers/*': ['./src/helpers/*'] },
      },
    });
    await put('src/helpers/value.ts', 'export const value = 1;');
    await put('src/main.ts', "import 'helpers/value'; import 'missing';");
    const unsupported = mode === 'kind' ? { aot: 'bad' } : { futureOption: true };
    const target =
      mode === 'named'
        ? {
            ...build,
            options: { tsConfig: 'old.json' },
            defaultConfiguration: 'production',
            configurations: { production: { ...build.options, ...unsupported } },
          }
        : { ...build, options: { ...build.options, ...unsupported } };
    await workspace({ build: target, serve });
    expect((await scan()).findings.missingDependencies).toEqual(['missing']);
    expect(await selectors()).toEqual([]);
    expect((await createScanContext(root)).typescriptGraph.skipped).toEqual([]);
  },
);
