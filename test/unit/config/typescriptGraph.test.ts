import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createScanContext } from '../../../src/core/scanContext.js';
import { sourceProjects } from '../../../src/config/typescriptMembership.js';
import type { TypeScriptGraph } from '../../../src/config/typescriptGraph.js';

function lookup(
  graph: TypeScriptGraph,
  file: string,
  nested: boolean,
): ReturnType<typeof sourceProjects> {
  return sourceProjects(graph, file, new Set(nested ? [] : [file]));
}
let root: string;
async function put(file: string, value: unknown): Promise<void> {
  const target = join(root, file);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(
    target,
    Buffer.isBuffer(value) || typeof value === 'string' ? value : JSON.stringify(value),
  );
}
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'depvitals-graph-')));
  await put('package.json', {});
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
async function graph(): Promise<TypeScriptGraph> {
  return (await createScanContext(root)).typescriptGraph;
}
function refs(...files: string[]): { path: string }[] {
  return files.map((path) => ({ path }));
}

it('reports the owning config for an extends path normalizing to the root', async () => {
  await put('tsconfig.json', { extends: '.' });
  expect((await graph()).skipped).toEqual([{ file: 'tsconfig.json', reason: 'invalid' }]);
  await put('tsconfig.json', { extends: './configs/base.json' });
  await put('configs/base.json', { extends: '..' });
  expect((await graph()).skipped).toEqual([{ file: 'configs/base.json', reason: 'invalid' }]);
});

it('separates Vite app, tools and empty solution membership and coalesces directory references', async () => {
  await put('tsconfig.json', {
    files: [],
    references: refs('./app', 'app/tsconfig.json', './tools.json'),
    compilerOptions: { jsx: 'preserve' },
  });
  await put('app/tsconfig.json', {
    include: ['src'],
    compilerOptions: { jsx: 'react-jsx', moduleResolution: 'bundler' },
  });
  await put('tools.json', { include: ['vite.config.ts'] });
  const g = await graph();
  expect(g.skipped).toEqual([]);
  expect(g.projects.map((p) => p.file)).toEqual([
    'app/tsconfig.json',
    'tools.json',
    'tsconfig.json',
  ]);
  expect(g.configs.get('tsconfig.json')?.references).toEqual(['app/tsconfig.json', 'tools.json']);
  expect(lookup(g, 'app/src/App.tsx', false).selected?.options['jsx']).toBe('react-jsx');
  expect(lookup(g, 'vite.config.ts', false).selected?.options).toEqual({});
  expect(lookup(g, 'app/src/child.ts', true).candidates).toEqual([]);
  expect(lookup(g, 'other.ts', false).candidates).toEqual([]);
});

it('inherits per key from declaring directories without inheriting project references', async () => {
  await put('tsconfig.json', {
    extends: ['./shared/base', './shared/more.json'],
    compilerOptions: { jsx: 'react-jsx', paths: { '@/*': ['lib/*'] } },
    exclude: ['src/**/skip?.ts'],
  });
  await put('shared/base.json', {
    compilerOptions: {
      baseUrl: '../src',
      rootDir: '../src',
      strict: true,
      jsx: 'preserve',
      paths: { old: ['removed'] },
    },
    files: ['../src/skip1.ts'],
    include: ['../src/**/*.ts'],
    references: refs('missing.json'),
  });
  await put('shared/more.json', { compilerOptions: { strict: false } });
  const g = await graph();
  expect(g.projects).toHaveLength(1);
  const app = g.projects[0];
  expect(app?.options).toEqual({
    strict: false,
    jsx: 'react-jsx',
    baseUrl: 'src',
    rootDir: 'src',
    paths: { '@/*': ['lib/*'] },
  });
  expect(app?.origins.get('rootDir')).toBe('shared/base.json');
  expect(app?.origins.get('baseUrl')).toBe('shared/base.json');
  expect(app?.origins.get('paths')).toBe('tsconfig.json');
  expect(app?.references).toEqual([]);
  for (const file of ['src/main.ts', 'src/skip1.ts', 'src/a/deep/main.ts'])
    expect(lookup(g, file, false).selected).toBe(app);
  for (const file of ['src/a/skip2.ts', 'other.ts', 'src/index.js'])
    expect(lookup(g, file, false).selected).toBeUndefined();
});

it('selects Angular build and test configs and permits children extending the solution', async () => {
  await put('tsconfig.json', {
    files: [],
    references: refs('app.json'),
    compilerOptions: { strict: true },
  });
  await put('app.json', {
    extends: './tsconfig.json',
    include: ['src/**/*.ts'],
    exclude: ['src/**/*.spec.ts'],
  });
  await put('spec.json', {
    extends: './tsconfig.json',
    include: ['src/**/*.ts'],
    compilerOptions: { types: ['jasmine'] },
  });
  await put('angular.json', {
    version: 1,
    projects: {
      app: {
        root: '',
        projectType: 'application',
        architect: {
          build: { builder: '@angular/build:application', options: { tsConfig: 'app.json' } },
          test: {
            builder: '@angular/build:karma',
            configurations: { ci: { tsConfig: 'spec.json' } },
          },
          serve: { builder: 'other:unsupported', options: { tsConfig: 'missing.json' } },
        },
      },
    },
  });
  const g = await graph();
  expect(g.skipped).toEqual([]);
  expect(lookup(g, 'src/app.spec.ts', false).selected?.file).toBe('spec.json');
  const match = lookup(g, 'src/app.ts', false);
  expect(match.candidates).toHaveLength(2);
  expect(match.ambiguous).toBe(false);
  expect(match.selected?.options['strict']).toBe(true);
});

it('keeps Vue package bases unresolved and never selects installed configs', async () => {
  await put('tsconfig.json', {
    extends: '@vue/tsconfig/tsconfig.dom.json',
    include: ['src/**/*.vue'],
    compilerOptions: { jsx: 'preserve' },
  });
  await put('node_modules/@vue/tsconfig/tsconfig.dom.json', { compilerOptions: { strict: true } });
  const g = await graph();
  expect(g.configs.size).toBe(1);
  expect(lookup(g, 'src/components/Test.vue', false).selected).toMatchObject({
    unresolvedBases: ['@vue/tsconfig/tsconfig.dom.json'],
    options: { jsx: 'preserve' },
  });
  expect(g.projects[0]?.options).not.toHaveProperty('strict');
});

it('defaults jsconfig to JavaScript and excludes output directories', async () => {
  await put('jsconfig.json', { compilerOptions: { outDir: 'generated' } });
  const g = await graph();
  for (const file of ['app/page.js', 'app/layout.jsx', 'next.config.mjs'])
    expect(lookup(g, file, false).selected?.file).toBe('jsconfig.json');
  expect(lookup(g, 'generated/app.js', false).selected).toBeUndefined();
});

it('uses explicit files before depth, and declines tied conflicting contexts', async () => {
  await put('tsconfig.json', {
    references: refs('child', 'overlap.json'),
    files: ['child/explicit.ts'],
    include: ['**/*'],
    compilerOptions: { moduleResolution: 'bundler' },
  });
  await put('child/tsconfig.json', { compilerOptions: { jsx: 'react-jsx' } });
  await put('overlap.json', {
    include: ['main.ts'],
    compilerOptions: { moduleResolution: 'node16' },
  });
  const g = await graph();
  expect(lookup(g, 'child/explicit.ts', false).selected?.file).toBe('tsconfig.json');
  expect(lookup(g, 'child/other.ts', false).selected?.file).toBe('child/tsconfig.json');
  expect(lookup(g, 'main.ts', false).ambiguous).toBe(true);
  expect(lookup(g, 'main.ts', false).selected).toBeUndefined();
});

it.each([
  ['extends cycle', { extends: './other.json' }, { extends: './tsconfig.json' }, 'ambiguous'],
  ['reference cycle', { references: refs('other.json') }, { references: refs('.') }, 'ambiguous'],
  ['escape', { extends: '../outside.json' }, {}, 'unsafe'],
  ['absolute', { references: refs('/tmp/outside') }, {}, 'unsafe'],
  ['missing', { references: refs('missing.json') }, {}, 'invalid'],
  ['invalid reference', { references: [{}] }, {}, 'invalid'],
  ['invalid pattern', { include: ['foo**bar'] }, {}, 'unsupported'],
  ['malformed', { extends: './other.json' }, '{', 'invalid'],
  ['duplicate', { extends: './other.json' }, '{"a":1,"a":2}', 'ambiguous'],
  ['UTF-8', { extends: './other.json' }, Buffer.from([255]), 'invalid'],
  ['wrong shape', { extends: './other.json' }, { include: 2 }, 'invalid'],
  ['oversized', { extends: './other.json' }, ' '.repeat(1024 * 1024 + 1), 'limit'],
  [
    'excess mappings',
    { extends: './other.json' },
    { compilerOptions: { paths: { x: Array<string>(17).fill('x') } } },
    'limit',
  ],
] as const)('rejects %s without exposing partial settings', async (_name, doc, other, reason) => {
  await put('tsconfig.json', doc);
  await put('other.json', other);
  const g = await graph();
  expect(g.projects).toEqual([]);
  expect(g.skipped[0]?.reason).toBe(reason);
});

it.each(['node_modules', 'ignored', 'child'])('respects the %s boundary', async (dir) => {
  await put('tsconfig.json', { references: refs(dir) });
  await put('depvitals.config.json', { ignorePaths: ['ignored'] });
  await put('child/package.json', {});
  await put(dir + '/tsconfig.json', {});
  expect((await graph()).skipped[0]?.reason).toBe('unsafe');
});

it.skipIf(process.platform === 'win32')(
  'rejects symlinks in both directory and file positions',
  async () => {
    await put('actual/base.json', {});
    await symlink(join(root, 'actual'), join(root, 'linked'), 'dir');
    await symlink(join(root, 'actual/base.json'), join(root, 'link.json'));
    for (const path of ['linked/base.json', 'link.json']) {
      await put('tsconfig.json', { references: refs(path) });
      expect((await graph()).skipped[0]?.reason).toBe('unsafe');
    }
  },
);

it('bounds chain depth and unique configurations', async () => {
  for (let i = 0; i < 64; i++)
    await put(String(i) + '.json', i === 63 ? {} : { extends: './' + String(i + 1) + '.json' });
  await put('tsconfig.json', { extends: './0.json' });
  expect((await graph()).skipped[0]?.reason).toBe('limit');
  await put('tsconfig.json', {
    references: refs(...Array.from({ length: 64 }, (_, i) => String(i) + '.json')),
  });
  expect((await graph()).skipped[0]?.reason).toBe('limit');
});

it('matches only root-owned glob sources and handles TypeScript extension priority', async () => {
  await put('tsconfig.json', {
    compilerOptions: { allowJs: true },
    include: ['src/**/*'],
    files: ['src/explicit.js'],
  });
  const g = await graph();
  const owned = new Set([
    'src/file.ts',
    'src/file.js',
    'src/file.d.ts',
    'src/explicit.js',
    'src/explicit.ts',
    'src/.hidden/module.ts',
    'src/bundle.min.js',
    'src/other.jsx',
  ]);
  const selected = [...owned].filter((file) => sourceProjects(g, file, owned).selected);
  expect(selected).toEqual(['src/file.ts', 'src/explicit.js', 'src/explicit.ts', 'src/other.jsx']);
});

it('checks depth even when the end of the chain was previously selected', async () => {
  for (let i = 0; i < 16; i++)
    await put(String(i) + '.json', i === 15 ? {} : { references: refs(String(i + 1) + '.json') });
  await put('tsconfig.json', { references: refs('1.json', '0.json') });
  expect((await graph()).skipped[0]?.reason).toBe('limit');
});

it.each(['./a.json', './a'])('applies repeated bases in order including %s', async (last) => {
  await put('a.json', { include: ['src'], compilerOptions: { jsx: 'preserve' } });
  await put('b.json', { include: ['tools'], compilerOptions: { jsx: 'react', strict: true } });
  await put('tsconfig.json', { extends: ['./a.json', './b.json', last] });
  const g = await graph();
  expect(g.configs.size).toBe(3);
  expect(lookup(g, 'src/main.ts', false).selected).toMatchObject({
    bases: ['a.json', 'b.json', 'a.json'],
    options: { jsx: 'preserve', strict: true },
  });
  expect(lookup(g, 'tools/main.ts', false).selected).toBeUndefined();
});

it('clears inherited values and origins through multiple bases and root null paths', async () => {
  const compilerOptions = {
    allowJs: true,
    checkJs: true,
    jsx: 'react',
    jsxImportSource: 'x',
    module: 'esnext',
    moduleResolution: 'bundler',
    resolveJsonModule: true,
    outDir: 'out',
    declarationDir: 'types',
    baseUrl: '.',
    outFile: 'x.js',
    noImplicitAny: true,
    paths: { x: ['src'] },
  };
  const reset = Object.fromEntries(Object.keys(compilerOptions).map((key) => [key, null]));
  await put('base.json', { compilerOptions });
  await put('reset.json', { extends: './base.json', compilerOptions: reset });
  await put('tsconfig.json', {
    extends: ['./base.json', './reset.json'],
    compilerOptions: { paths: null, strict: true },
  });
  const g = await graph();
  expect(g.projects[0]?.options).toEqual({ strict: true });
  expect(g.projects[0]?.origins).toEqual(new Map([['strict', 'tsconfig.json']]));
  expect(lookup(g, 'src/main.js', false).selected).toBeUndefined();
  expect(lookup(g, 'out/main.ts', false).selected).toBeDefined();
});

it.each([
  ['customConditions', ['browser']],
  ['moduleSuffixes', ['.native', '']],
  ['rootDirs', ['src']],
  ['resolvePackageJsonExports', false],
  ['resolvePackageJsonImports', false],
  ['typeRoots', ['types']],
  ['preserveSymlinks', true],
  ['noResolve', true],
] as const)('declines equal project matches with different %s', async (key, value) => {
  await put('tsconfig.json', { files: [], references: refs('a.json', 'b.json') });
  await put('a.json', { compilerOptions: { moduleResolution: 'bundler' } });
  await put('b.json', { compilerOptions: { moduleResolution: 'bundler', [key]: value } });
  const match = lookup(await graph(), 'src/main.ts', false);
  expect(match.ambiguous).toBe(true);
  expect(match.selected).toBeUndefined();
});

it('resolves inherited rootDirs relative to their declaring files', async () => {
  await put('tsconfig.json', { files: [], references: refs('a.json', 'b.json') });
  for (const name of ['a', 'b']) {
    await put(name + '/base.json', { compilerOptions: { rootDirs: ['src'] } });
    await put(name + '.json', { extends: './' + name + '/base.json' });
  }
  expect(lookup(await graph(), 'main.ts', false).ambiguous).toBe(true);
});

it.each(['node_modules', 'bower_components', 'jspm_packages'])(
  'requires literal or explicit membership in %s',
  async (folder) => {
    const file = 'src/' + folder + '/util.ts';
    await put('tsconfig.json', {
      include: ['**/*.ts', 'src/*/*.ts', 'src/?*/*.ts', 'src/' + folder + '/literal.ts'],
      files: [file],
    });
    const g = await graph();
    expect(lookup(g, file, false).selected).toBeDefined();
    expect(lookup(g, 'src/' + folder + '/literal.ts', false).selected).toBeDefined();
    expect(lookup(g, 'src/' + folder + '/other.ts', false).selected).toBeUndefined();
    expect(lookup(g, folder + '/util.ts', false).selected).toBeUndefined();
  },
);

it.each([
  ['*.*', true],
  ['*.js', false],
  ['*', false],
  ['*.min.js', true],
  ['bundle?min.js', true],
] as const)(
  'matches minified files with src/%s using TS star semantics',
  async (pattern, expected) => {
    await put('tsconfig.json', { include: ['src/' + pattern], compilerOptions: { allowJs: true } });
    expect(lookup(await graph(), 'src/bundle.min.js', false).candidates.length).toBe(
      expected ? 1 : 0,
    );
  },
);
