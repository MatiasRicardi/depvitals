import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, it, expect } from 'vitest';
import { runCli } from '../src/cli/runCli.js';
import { analyzeProjectDetailed } from '../src/core/analyzeProject.js';
import type { FrameworkEvidence } from '../src/core/evidence.js';
import { createScanContext } from '../src/core/scanContext.js';

let root: string;
async function put(file: string, value: unknown): Promise<void> {
  const path = join(root, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'depvitals-ng-assets-'));
  await put('package.json', {
    dependencies: {
      '@angular/core': '1',
      'zone.js': '1',
      bootstrap: '1',
      '@ui/theme': '1',
      unused: '1',
    },
  });
  await put('app.json', { include: ['src/**/*.ts'] });
  await put('src/main.ts', 'export {};');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
async function workspace(
  options: object,
  extra: object = {},
  builder = '@angular/build:application',
): Promise<void> {
  await put('angular.json', {
    version: 1,
    projects: {
      shop: {
        projectType: 'application',
        root: '',
        sourceRoot: 'src',
        architect: {
          build: { builder, options: { tsConfig: 'app.json', ...options }, ...extra },
          other: { builder, options: { polyfills: ['unused'] } },
        },
      },
    },
  });
}
async function scan(): ReturnType<typeof analyzeProjectDetailed> {
  return analyzeProjectDetailed(await createScanContext(root));
}
async function facts(): Promise<FrameworkEvidence[]> {
  return (await scan()).packages.flatMap((row) =>
    row.evidence.flatMap((e) => (e.kind === 'framework' ? [e] : [])),
  );
}
const css = 'node_modules/bootstrap/dist/a.css';
const script = 'node_modules/bootstrap/dist/b.js';
it('retains original literal pointers, including named overrides and inherited keys', async () => {
  await workspace(
    {
      polyfills: ['zone.js', 'zone.js/testing', 'unknown'],
      styles: [css],
      scripts: [{ input: script, bundleName: 'extra', inject: false }],
    },
    { configurations: { 'dev~/x': { styles: [{ input: 'node_modules/@ui/theme/app.css' }] } } },
  );
  const result = await scan();
  expect(result.findings).toMatchObject({
    unusedDependencies: ['@angular/core', 'unused'],
    missingDependencies: [],
  });
  const rows = await facts();
  expect(rows).toHaveLength(5);
  for (const [key, value] of [
    ['options/styles/0', css],
    ['options/scripts/0/input', script],
    ['configurations/dev~0~1x/styles/0/input', 'node_modules/@ui/theme/app.css'],
    ['options/polyfills/0', 'zone.js'],
    ['options/polyfills/1', 'zone.js/testing'],
  ] as const) {
    const proof = { file: 'angular.json', pointer: '/projects/shop/architect/build/' + key, value };
    expect(rows).toContainEqual({
      kind: 'framework',
      rule: value.startsWith('zone') ? 'angular.polyfill' : 'angular.asset',
      origin: proof,
      provider: proof,
      owner: value.startsWith('zone')
        ? 'zone.js'
        : value.includes('@ui/')
          ? '@ui/theme'
          : 'bootstrap',
      selector: value.replace('node_modules/', ''),
    });
  }
  const cli = await runCli(['--typescript', 'off', '--format', 'json', '--explain', 'bootstrap'], {
    cwd: root,
    version: '0.9.0',
  });
  expect(cli.exitCode).toBe(0);
  expect(JSON.parse(cli.stdout)).toMatchObject({
    packages: [result.packages.find((p) => p.name === 'bootstrap')],
  });
});
it('honors defaults replacing whole arrays and scalar browser polyfills', async () => {
  await workspace(
    { main: 'src/main.ts', index: '', outputPath: 'dist', styles: [css], polyfills: 'zone.js' },
    { defaultConfiguration: 'prod', configurations: { prod: { styles: [] } } },
    '@angular-devkit/build-angular:browser',
  );
  expect(await facts()).toMatchObject([
    { owner: 'zone.js', origin: { pointer: '/projects/shop/architect/build/options/polyfills' } },
  ]);
});
it('rejects local collisions, unsafe subpaths, invalid objects and undeclared hints independently', async () => {
  await put('zone.js', 'export {};');
  await workspace({
    polyfills: [
      'zone.js',
      'zone.js/testing',
      './unused',
      'unused/../x',
      'https://unused',
      'node_modules/unused/a',
      'node:fs',
      'absent',
    ],
    styles: [
      { input: css, unknown: true },
      { input: css, inject: 'true' },
      { input: css, bundleName: 'a/b' },
      null,
      {},
      'https://example.org/' + css,
      'bootstrap/a.css',
      'node_modules/unused/../a.css',
      'node_modules/unused/%2e%2e/a.css',
      'node_modules/unused/a.js',
      script,
    ],
    scripts: [css, 'node_modules/absent/b.js', 'node_modules/unused/./x.js', { input: script }],
  });
  expect(await facts()).toMatchObject([{ selector: 'bootstrap/dist/b.js' }]);
  expect((await scan()).findings.missingDependencies).toEqual([]);
});
it('follows literal component styles and templates with UTF-16 locations', async () => {
  const source =
    "import { Component as C } from '@angular/core';\r\n@C({selector:'🟢',templateUrl:'./view.html',styleUrls:['./view.css', dynamic]}) export class App {}";
  await put('src/main.ts', source);
  const html = '<unused></unused><link rel="stylesheet" href="' + css + '">';
  await put('src/view.html', html);
  const style = '/* 🟢 */\r\n@import "@ui/theme/file.css";';
  await put('src/view.css', style);
  await workspace({});
  const rows = await facts();
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual(
    expect.objectContaining({
      owner: '@ui/theme',
      origin: {
        file: 'src/view.css',
        selector: '@ui/theme/file.css',
        position: { offset: style.indexOf('"'), line: 2, column: 9 },
      },
      provider: {
        file: 'src/main.ts',
        position: {
          offset: source.indexOf("'./view.css"),
          line: 2,
          column: source.indexOf("'./view.css") - source.indexOf('\n'),
        },
        selector: './view.css',
      },
    }),
  );
  expect(rows.find((r) => r.owner === 'bootstrap')).toMatchObject({
    origin: { file: 'src/view.html', position: { offset: html.indexOf('<link') } },
    provider: { file: 'src/main.ts', selector: './view.html' },
  });
});
it('keeps local stylesheet provenance for component and workspace links', async () => {
  await put(
    'src/main.ts',
    "import {Component} from '@angular/core'; @Component({styleUrl:'./file.css',template:'<unused />'}) class A {}",
  );
  await put('src/file.css', "/* @import 'unused/a.css'; */ @import 'bootstrap/dist/a.css';");
  await workspace({ styles: [{ input: 'src/file.css' }] });
  expect((await facts()).map((r) => r.provider.file).sort()).toEqual([
    'angular.json',
    'src/main.ts',
  ]);
});
it.each([
  'linked',
  'ignored',
  'child',
  'escape',
  'dynamic',
  'other',
  'inline',
  'comment',
  'unselected',
])('does not follow %s references', async (mode) => {
  const path = mode === 'escape' ? '../../file.css' : './theme/file.css';
  await put('file.css', "@import 'unused/file.css';");
  if (mode === 'linked') {
    await mkdir(join(root, 'src/theme'));
    await symlink(join(root, 'file.css'), join(root, 'src/theme/file.css'));
  } else await put('src/theme/file.css', "@import 'unused/file.css';");
  if (mode === 'child') await put('src/theme/package.json', {});
  if (mode === 'ignored') await put('depvitals.config.json', { ignorePaths: ['src/theme'] });
  if (mode === 'unselected') await put('app.json', { include: ['other/**/*.ts'] });
  const value = mode === 'dynamic' ? "'./theme/file.css'+suffix" : "'" + path + "'";
  const props = mode === 'inline' ? "template:'<unused />'" : 'styleUrl:' + value;
  await put(
    'src/main.ts',
    "import { Component } from '" +
      (mode === 'other' ? 'other' : '@angular/core') +
      "'; " +
      (mode === 'comment' ? '//' : '') +
      '@Component({' +
      props +
      '}) class A {}',
  );
  await workspace({});
  expect(await facts()).toEqual([]);
});

it('discards stylesheet imports that can name a local sibling', async () => {
  await workspace({ styles: ['src/global.css'] });
  await put('src/global.css', `@import "bootstrap/site.css"; @import "https://unused/file.css";`);
  await put('src/bootstrap/site.css', '');
  expect(await facts()).toEqual([]);
});
it('keeps test polyfills independent of unsupported builds', async () => {
  await put('angular.json', {
    version: 1,
    projects: {
      shop: {
        projectType: 'application',
        root: '',
        targets: {
          build: { builder: 'other:application', options: { tsConfig: 'app.json', styles: [css] } },
          test: {
            builder: '@angular/build:karma',
            options: { tsConfig: 'app.json', polyfills: ['zone.js/testing'] },
          },
        },
      },
    },
  });
  expect(await facts()).toMatchObject([
    {
      selector: 'zone.js/testing',
      origin: { pointer: '/projects/shop/targets/test/options/polyfills/0' },
    },
  ]);
});

it('keeps legacy script facts separate from Angular template stylesheets', async () => {
  await workspace({});
  await put(
    'src/main.ts',
    "import {Component} from '@angular/core'; @Component({templateUrl:'./view.html'}) class App {}",
  );
  await put(
    'src/view.html',
    '<script src="' +
      css +
      '"></script><link rel="stylesheet" href="node_modules/@ui/theme/site.css">',
  );
  expect(await facts()).toMatchObject([{ owner: '@ui/theme' }]);
  expect((await scan()).packages.find((p) => p.name === 'bootstrap')?.evidence).toMatchObject([
    { kind: 'config', detector: 'html' },
  ]);
});
it('ignores Component imports scoped to ambient modules', async () => {
  await workspace({});
  await put(
    'src/main.ts',
    `declare module 'foreign' { import {Component} from '@angular/core'; }
 function Component(_opts:unknown){return () => {};}
 @Component({styleUrl:'./view.css'}) class App {}`,
  );
  await put('src/view.css', '@import "bootstrap/site.css";');
  expect(await facts()).toEqual([]);
});
it.each(['@Extra()', '@ns.Extra({items:[one(),two()]}) @Marker'])(
  'accepts additional class decorators %s',
  async (decorator) => {
    await workspace({});
    await put(
      'src/main.ts',
      "import {Component} from '@angular/core'; @Component({styleUrl:'./view.css'}) " +
        decorator +
        ' export class App {}',
    );
    await put('src/view.css', '@import "bootstrap/site.css";');
    expect(await facts()).toMatchObject([{ owner: 'bootstrap' }]);
  },
);
it.each(['screen', 'print, screen and (min-width: 40em)'])(
  'keeps qualified CSS imports and following rules for %s',
  async (media) => {
    await workspace({ styles: ['src/view.css'] });
    await put(
      'src/main.ts',
      "import {Component} from '@angular/core'; @Component({styleUrl:'./view.css'}) class App {}",
    );
    await put(
      'src/view.css',
      '@import "bootstrap/site.css" ' + media + '; @import "@ui/theme/app.css";',
    );
    const rows = await facts();
    expect(rows.map((row) => row.owner).sort()).toEqual([
      '@ui/theme',
      '@ui/theme',
      'bootstrap',
      'bootstrap',
    ]);
    expect(
      rows
        .filter((row) => row.owner === 'bootstrap')
        .map((row) => row.provider.file)
        .sort(),
    ).toEqual(['angular.json', 'src/main.ts']);
  },
);

it.each(['screen and (', '#{dynamic}', 'screen @import "unused/site.css"'])(
  'skips malformed or dynamic CSS media text %s',
  async (media) => {
    await workspace({ styles: ['src/view.css'] });
    await put('src/view.css', '@import "bootstrap/site.css" ' + media + ';');
    expect(await facts()).toEqual([]);
  },
);

it.each(['scss', 'less', 'sass'])(
  'ignores semicolons and imports inside %s line comments',
  async (ext) => {
    const path = 'src/view.' + ext;
    await workspace({ styles: [path] });
    await put(
      path,
      '@import "bootstrap/site.css" // old; @import "unused/site.css";\r\n;\n// heading;\n@import "@ui/theme/app.css";',
    );
    expect((await facts()).map((row) => row.owner).sort()).toEqual(['@ui/theme', 'bootstrap']);
    expect((await scan()).findings.unusedDependencies).toContain('unused');
  },
);

it.each(['direct', 'barrel', 'lazy', 'alias'])(
  'follows %s component imports from the compiler entry point',
  async (mode) => {
    await workspace({});
    await put('app.json', {
      files: ['src/main.ts'],
      include: ['src/**/*.d.ts'],
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'bundler',
        paths: { '@app/*': ['./src/*'] },
      },
    });
    await put(
      'src/main.ts',
      mode === 'direct'
        ? "import {App} from './app.component';"
        : mode === 'lazy'
          ? "void import('./app.component.js');"
          : "import './routes';",
    );
    await put(
      'src/routes/index.ts',
      "import '../main'; export {App} from '" +
        (mode === 'alias' ? '@app/app.component' : '../app.component') +
        "';",
    );
    await put(
      'src/app.component.ts',
      "import {Component} from '@angular/core'; @Component({styleUrl:'./view.css'}) export class App {}",
    );
    await put('src/view.css', '@import "bootstrap/site.css";');
    expect(await facts()).toMatchObject([
      { owner: 'bootstrap', provider: { file: 'src/app.component.ts', selector: './view.css' } },
    ]);
  },
);
it.each(['other-target', 'child', 'ignored', 'unreachable', 'noResolve', 'linked'])(
  'does not follow %s component imports',
  async (mode) => {
    await workspace({});
    await put('app.json', {
      files: ['src/main.ts'],
      compilerOptions: { noResolve: mode === 'noResolve' },
    });
    await put(
      'src/main.ts',
      mode === 'other-target' || mode === 'unreachable' ? 'export {};' : "import './bridge';",
    );
    await put('src/bridge/index.ts', "export * from '../app.component';");
    if (mode === 'child') await put('src/bridge/package.json', {});
    if (mode === 'ignored') await put('depvitals.config.json', { ignorePaths: ['src/bridge'] });
    if (mode === 'linked') {
      await rm(join(root, 'src/bridge'), { recursive: true });
      await put('src/real/index.ts', "export * from '../app.component';");
      await symlink(join(root, 'src/real'), join(root, 'src/bridge'), 'junction');
    }
    if (mode === 'other-target') await put('tsconfig.json', { files: ['src/bridge/index.ts'] });
    await put(
      'src/app.component.ts',
      "import {Component} from '@angular/core'; @Component({styleUrl:'./view.css'}) export class App {}",
    );
    await put('src/view.css', '@import "bootstrap/site.css";');
    expect(await facts()).toEqual([]);
  },
);

it.each(['ui', '@ui/kit/app'])(
  'follows the local mapping for declared %s while retaining package credit',
  async (specifier) => {
    const owner = specifier === 'ui' ? 'ui' : '@ui/kit';
    await workspace({});
    await put('package.json', {
      dependencies: { [owner]: '1', '@angular/core': '1', bootstrap: '1' },
    });
    await put('app.json', {
      files: ['src/main.ts'],
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'bundler',
        paths: { [specifier]: ['./src/app.component.ts'] },
      },
    });
    await put('src/main.ts', "import {App} from '" + specifier + "';");
    await put(
      'src/app.component.ts',
      "import {Component} from '@angular/core'; @Component({styleUrl:'./view.css'}) export class App {}",
    );
    await put('src/view.css', '@import "bootstrap/site.css";');
    const result = await scan();
    expect(result.packages.find((p) => p.name === owner)).toMatchObject({
      status: 'used',
      evidence: [{ kind: 'source', file: 'src/main.ts', specifier }],
    });
    expect(result.packages.find((p) => p.name === 'bootstrap')).toMatchObject({
      status: 'used',
      evidence: [{ rule: 'angular.asset', provider: { file: 'src/app.component.ts' } }],
    });
    expect(result.findings.unusedDependencies).toEqual([]);
  },
);

it.each([
  ['CommonJS', 'node10', '@ui/theme'],
  ['ES2022', 'node', '@ui/theme'],
  ['ESNext', 'node', '@ui/theme'],
  ['ESNext', 'Node10', '@ui/theme'],
  ['ESNext', 'bundler', 'bootstrap'],
  ['Node16', 'node16', 'bootstrap'],
] as const)(
  'resolves relative component imports in %s / %s order',
  async (module, moduleResolution, owner) => {
    await workspace({});
    await put('app.json', {
      files: ['src/main.ts'],
      compilerOptions: { module, moduleResolution, allowJs: true },
    });
    await put('src/main.ts', "import './bridge';");
    await put('src/bridge.js', "export * from './js-component';");
    await put('src/bridge/index.ts', "export * from '../ts-component';");
    for (const [name, pkg] of [
      ['js', 'bootstrap'],
      ['ts', '@ui/theme'],
    ] as const) {
      await put(
        'src/' + name + '-component.ts',
        "import {Component} from '@angular/core'; @Component({styleUrl:'./" +
          name +
          ".css'}) export class App {}",
      );
      await put('src/' + name + '.css', '@import "' + pkg + '/site.css";');
    }
    expect(await facts()).toMatchObject([{ owner }]);
    if (owner === '@ui/theme') {
      expect((await scan()).findings.unusedDependencies).toContain('bootstrap');
      await rm(join(root, 'src/bridge/index.ts'));
      expect(await facts()).toMatchObject([{ owner: 'bootstrap' }]);
    }
  },
);
