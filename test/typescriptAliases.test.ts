import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { relative, resolve, sep } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { analyzeProjectWithContext } from '../src/core/analyzeProject.js';
import { createScanContext } from '../src/core/scanContext.js';
import { discoverSourceFiles } from '../src/scanner/sourceFiles.js';
import {
  createTypeScriptAliasCheck,
  createTypeScriptSourceResolver,
} from '../src/scanner/typescriptAliases.js';

const root = resolve('example');
const files = new Map<string, boolean>([
  [resolve(root, 'src/é space/a.ts'), true],
  [resolve(root, 'src/index.js'), true],
  [resolve(root, 'src/view.tsx'), true],
  [resolve(root, 'src/model.d.mts'), true],
  [resolve(root, 'src/item.cts'), true],
  [resolve(root, 'nested/index.ts'), false],
  [resolve(root, 'nested/first.js'), false],
]);
it('uses exact keys before longest matching wildcard and preserves literal captures', () => {
  const local = createTypeScriptAliasCheck(root, files, {
    paths: new Map([
      ['*', ['absent/*']],
      ['lib/*', ['src/*']],
      ['lib/*/view', ['nested/*']],
      ['lib/special', ['src/model.mjs']],
      ['app/*/data', ['src/*']],
      ['app/exact/*', ['src/*']],
    ]),
  });
  expect(local('lib/special')).toBe(true);
  expect(local('lib/é space/a')).toBe(true);
  expect(local('lib/view.jsx')).toBe(true);
  expect(local('app/item.cjs/data')).toBe(true);
  expect(local('app/exact/view')).toBe(true);
  expect(local('lib/')).toBe(false);
  expect(local('missing')).toBe(false);
});
it('stops at nested or outside targets and completes TypeScript lookup before implicit JS', () => {
  const local = createTypeScriptAliasCheck(root, files, {
    baseUrl: '',
    paths: new Map([
      ['package', ['nested/first', 'src/view']],
      ['outside', ['../other', 'src/view']],
      ['nested', ['nested', 'src/view']],
      ['explicit', ['nested/first.js', 'src/view']],
      ['fallback', ['missing', 'src']],
      ['src', ['absent']],
      ['exact', ['src/item.cts']],
    ]),
  });
  for (const id of ['package', 'fallback', 'exact', 'src/view', 'src/model.mjs'])
    expect(local(id), id).toBe(true);
  for (const id of ['outside', 'nested', 'explicit', 'src', 'src/\0bad'])
    expect(local(id), id).toBe(false);
});
it('requires an eligible base or matching path and resolves directory indexes', () => {
  expect(createTypeScriptAliasCheck(root, files, { baseUrl: '../other' })('src')).toBe(false);
  expect(createTypeScriptAliasCheck(root, files, { paths: new Map() })('src')).toBe(false);
  expect(createTypeScriptAliasCheck(root, files, { baseUrl: root })('src')).toBe(true);
});

let directory: string;
async function put(file: string, doc: unknown): Promise<void> {
  await mkdir(resolve(directory, file, '..'), { recursive: true });
  await writeFile(resolve(directory, file), JSON.stringify(doc));
}
beforeEach(async () => {
  directory = await mkdtemp(resolve(tmpdir(), 'depvitals-alias-'));
  await put('package.json', { type: 'module', dependencies: { react: '19', '@group/ui': '1' } });
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});
const bundler = { module: 'esnext', moduleResolution: 'bundler' };
async function resolver(
  names: string[],
  nested: string[] = [],
): Promise<ReturnType<typeof createTypeScriptSourceResolver>> {
  const { typescriptGraph, manifest } = await createScanContext(directory);
  const sources = new Map<string, boolean>();
  for (const name of names) sources.set(name, true);
  for (const name of nested) sources.set(name, false);
  return createTypeScriptSourceResolver(typescriptGraph, manifest, sources);
}

it('keeps inert Vue files behind nested boundaries without parsing their manifest', async () => {
  await put('tsconfig.json', {
    compilerOptions: {
      module: 'commonjs',
      paths: { child: ['./child/views/App.vue'], local: ['./App.vue'] },
    },
  });
  await put('child/package.json', null);
  await mkdir(resolve(directory, 'child/views'));
  for (const name of ['child/views/App.vue', 'App.vue']) {
    await writeFile(resolve(directory, name), '<template><div /></template>');
  }
  await writeFile(resolve(directory, 'main.ts'), "import 'child'; import 'local';");
  expect(await analyzeProjectWithContext(await createScanContext(directory))).toMatchObject({
    missingDependencies: ['child'],
  });
});

it('normalizes relative Windows targets before checking containment and ownership', async () => {
  await put('tsconfig.json', {
    compilerOptions: {
      ...bundler,
      paths: {
        lib: ['.\\src\\lib'],
        'ui/*': ['.\\src\\*'],
        escape: ['..\\lib', '.\\src\\lib'],
        nested: ['.\\child\\lib', '.\\src\\lib'],
      },
    },
  });
  const app = (await resolver(['main.ts', 'src/lib.ts'], ['child/lib.ts']))('main.ts');
  for (const name of ['lib', 'ui/lib'])
    expect(app.resolve(name, 'import')).toEqual({ kind: 'local', file: 'src/lib.ts' });
  for (const name of ['escape', 'nested'])
    expect(app.resolve(name, 'import').kind).toBe('unresolved');
});

it('resolves absolute alias targets only within the scan root for imports', async () => {
  await put('tsconfig.json', {
    compilerOptions: {
      ...bundler,
      baseUrl: './other',
      paths: {
        lib: [resolve(directory, 'src/lib')],
        outside: [resolve(directory, '../lib'), '../src/lib'],
        nested: [resolve(directory, 'child/lib')],
      },
    },
  });
  const app = (await resolver(['main.ts', 'src/lib.ts'], ['child/lib.ts']))('main.ts');
  expect(app.resolve('lib', 'import')).toEqual({ kind: 'local', file: 'src/lib.ts' });
  expect(app.resolve('lib', 'require').kind).not.toBe('local');
  for (const name of ['outside', 'nested'])
    expect(app.resolve(name, 'import').kind).toBe('unresolved');
});

it('uses the app config, per-option origins and declared names from the graph control', async () => {
  await put('tsconfig.json', {
    files: [],
    references: [{ path: 'app.json' }, { path: 'tools.json' }],
  });
  await put('base.json', {
    compilerOptions: {
      ...bundler,
      jsx: 'preserve',
      jsxImportSource: 'preact',
      baseUrl: '.',
      paths: { '@/*': ['absent/*', 'src/*'], react: ['src/a'], '@group/ui/*': ['src/*'] },
    },
  });
  await put('app.json', {
    extends: './base.json',
    compilerOptions: { jsx: 'React-JSX' },
    include: ['src'],
  });
  await put('tools.json', { compilerOptions: { module: 'commonjs' }, files: ['vite.config.ts'] });
  const context = await resolver(['src/main.tsx', 'src/a.ts', 'vite.config.ts']);
  const app = context('src/main.tsx');
  expect(app.selected?.file).toBe('app.json');
  expect(app.jsx).toEqual({ value: 'react-jsx', file: 'app.json' });
  expect(app.jsxImportSource).toEqual({ value: 'preact', file: 'base.json' });
  expect(app.resolve('@/a', 'import')).toEqual({ kind: 'local', file: 'src/a.ts' });
  expect(app.resolve('@/missing', 'import').kind).toBe('unresolved');
  expect(app.resolve('react', 'import')).toEqual({ kind: 'collision', packageName: 'react' });
  expect(app.resolve('@group/ui/a', 'export-from')).toEqual({
    kind: 'collision',
    packageName: '@group/ui',
  });
  expect(app.resolve('react-dom', 'import').kind).toBe('unresolved');
  expect(context('vite.config.ts').jsx).toBeUndefined();
  expect(context('vite.config.ts').resolve('@/a', 'import').kind).toBe('unresolved');
});

it.each(['main.js', 'main.jsx', 'main.ts', 'main.tsx', 'main.vue'])(
  'resolves inherited paths from their original directory for %s',
  async (file) => {
    await put('shared/base.json', {
      compilerOptions: {
        ...bundler,
        allowJs: true,
        paths: {
          '*': ['./fallback'],
          'lib/*': ['./lib/*'],
          'lib/ui/*': ['../views/*'],
          'lib/ui/card': ['../first', '../second'],
          'lib/missing': ['./absent'],
        },
      },
    });
    await put('tsconfig.json', { extends: './shared/base.json' });
    const context = await resolver([
      file,
      'first.js',
      'second.ts',
      'shared/fallback.ts',
      'views/Button/index.vue',
      'shared/lib/name.d.ts',
      'shared/lib/component.tsx',
    ]);
    const { resolve: lookup } = context(file);
    expect(lookup('lib/ui/card', 'export-from')).toEqual({ kind: 'local', file: 'first.js' });
    expect(lookup('lib/ui/Button', 'import')).toEqual({
      kind: 'local',
      file: 'views/Button/index.vue',
    });
    expect(lookup('lib/name.js', 'import')).toEqual({
      kind: 'local',
      file: 'shared/lib/name.d.ts',
    });
    expect(lookup('lib/component.jsx', 'dynamic-import')).toEqual({
      kind: 'local',
      file: 'shared/lib/component.tsx',
    });
    expect(lookup('other', 'import')).toEqual({ kind: 'local', file: 'shared/fallback.ts' });
    expect(lookup('lib/missing', 'import').kind).toBe('unresolved');
    expect(lookup('lib/name', 'require').kind).toBe('external');
  },
);

it('uses the inherited baseUrl with child paths and never carries old mappings into a new scan', async () => {
  await put('shared/base.json', {
    compilerOptions: { ...bundler, baseUrl: 'source', paths: { old: ['answer'] } },
  });
  await put('tsconfig.json', {
    extends: './shared/base.json',
    compilerOptions: { paths: { new: ['answer'] } },
  });
  const names = ['main.ts', 'shared/source/answer.ts'];
  const app = (await resolver(names))('main.ts');
  for (const key of ['new', 'answer'])
    expect(app.resolve(key, 'import')).toEqual({ kind: 'local', file: 'shared/source/answer.ts' });
  expect(app.resolve('old', 'import').kind).toBe('unresolved');
  await put('tsconfig.json', { extends: './missing.json' });
  const next = (await resolver(names))('main.ts');
  expect(next.selected).toBeUndefined();
  expect(next.resolve('new', 'import').kind).toBe('external');
});

it('never proves locality from blocked, nested, excluded, generated or merely similar inputs', async () => {
  await put('tsconfig.json', {
    compilerOptions: {
      ...bundler,
      paths: {
        'lib/*': ['src/*'],
        escape: ['../elsewhere', 'src/a'],
        absolute: ['/src/a', 'src/a'],
        nested: ['child', 'src/a'],
        generated: ['dist/generated'],
        ignored: ['src/private'],
      },
    },
  });
  const context = await resolver(['main.ts', 'src/a.ts'], ['child/index.ts']);
  const app = context('main.ts');
  for (const id of ['escape', 'absolute', 'nested', 'ignored', 'generated', 'lib/absent'])
    expect(app.resolve(id, 'import').kind, id).toBe('unresolved');
  for (const id of ['library/a', 'lib/../a', '@other/pkg', 'lodash'])
    expect(app.resolve(id, 'import').kind, id).toBe('external');
  for (const id of ['child/index.ts', 'not-discovered.ts'])
    expect(context(id).resolve('lib/a', 'import').kind).toBe('external');
});

it('requires explicit Node16 ESM targets while allowing CommonJS and extension substitutions', async () => {
  await put('tsconfig.json', {
    compilerOptions: {
      module: 'Node16',
      moduleResolution: 'Node16',
      paths: {
        lib: ['src/item'],
        dir: ['src'],
        js: ['src/item.js'],
        esm: ['src/types.mjs'],
        cjs: ['src/other.cjs'],
      },
    },
  });
  const context = await resolver([
    'main.ts',
    'main.mts',
    'main.cts',
    'src/item.ts',
    'src/index.js',
    'src/types.d.mts',
    'src/other.cts',
  ]);
  for (const file of ['main.ts', 'main.mts']) {
    const app = context(file);
    for (const key of ['dir', 'lib']) expect(app.resolve(key, 'import').kind).toBe('unresolved');
    for (const key of ['js', 'esm', 'cjs']) expect(app.resolve(key, 'import').kind).toBe('local');
  }
  const cjs = context('main.cts');
  expect(cjs.resolve('lib', 'import').kind).toBe('local');
  expect(cjs.resolve('dir', 'import').kind).toBe('local');
  expect(cjs.resolve('lib', 'dynamic-import').kind).toBe('unresolved');
});

it('shares agreeing contexts and declines transform and alias inference on conflict', async () => {
  await put('tsconfig.json', {
    files: [],
    references: [{ path: 'one.json' }, { path: 'two.json' }],
  });
  const compilerOptions = {
    module: 'commonjs',
    moduleResolution: 'node10',
    paths: { helper: ['src/helper'] },
    jsx: 'react-jsxdev',
  };
  await put('one.json', { compilerOptions });
  await put('two.json', { compilerOptions });
  const names = ['main.tsx', 'src/helper.js'];
  const app = (await resolver(names))('main.tsx');
  expect(app.candidates).toHaveLength(2);
  expect(app.resolve('helper', 'import').kind).toBe('local');
  expect(app.jsx?.value).toBe('react-jsxdev');
  await put('two.json', { compilerOptions: { ...compilerOptions, jsx: 'preserve' } });
  const conflict = (await resolver(names))('main.tsx');
  expect(conflict.ambiguous).toBe(true);
  expect(conflict.jsx).toBeUndefined();
  expect(conflict.resolve('helper', 'import').kind).toBe('external');
});

it.each([
  { module: 'nodenext' },
  { module: 'esnext', moduleResolution: 'node' },
  { module: 'es2022', moduleResolution: 'node' },
  { ...bundler, moduleSuffixes: ['.native'] },
  { ...bundler, paths: { '**': ['src/*'] } },
])('does not guess lookup for unsupported options %j', async (extra) => {
  await put('tsconfig.json', { compilerOptions: { baseUrl: 'src', ...extra } });
  const app = (await resolver(['main.ts', 'src/lib.ts']))('main.ts');
  expect(app.resolve('lib', 'import').kind).toBe('external');
});

it('uses only discovered targets and preserves explicit dependency evidence in the analyzer', async () => {
  await put('depvitals.config.json', { ignorePaths: ['private'] });
  await put('tsconfig.json', {
    compilerOptions: {
      ...bundler,
      paths: {
        react: ['./local'],
        '@group/ui/*': ['./local'],
        ignored: ['./private/code'],
        generated: ['./dist/code'],
      },
    },
  });
  for (const name of ['dist/code.ts', 'private/code.ts', 'local.ts']) await put(name, {});
  await writeFile(
    resolve(directory, 'main.ts'),
    "import 'react'; import '@group/ui/button'; import 'lodash';",
  );
  const context = await createScanContext(directory);
  const discovered = await discoverSourceFiles(context.manifest.root, {
    ignorePaths: context.config.ignorePaths,
  });
  const filesByName = new Map(
    discovered.map((path) => [relative(context.manifest.root, path).split(sep).join('/'), true]),
  );
  const app = createTypeScriptSourceResolver(
    context.typescriptGraph,
    context.manifest,
    filesByName,
  )('main.ts');
  for (const name of ['react', '@group/ui/button'])
    expect(app.resolve(name, 'import').kind).toBe('collision');
  for (const name of ['ignored', 'generated'])
    expect(app.resolve(name, 'import').kind).toBe('unresolved');
  expect(app.resolve('lodash', 'import').kind).toBe('external');
  expect(await analyzeProjectWithContext(context)).toMatchObject({
    unusedDependencies: [],
    missingDependencies: ['lodash'],
  });
});

it.each(['node10', 'node', undefined])(
  'prioritizes TS across CommonJS targets with resolution %s',
  async (moduleResolution) => {
    await put('tsconfig.json', {
      compilerOptions: {
        module: 'commonjs',
        moduleResolution,
        paths: {
          lib: ['child/first', 'src/second'],
          blocked: ['src/first', 'child/second'],
          owned: ['src/first', 'src/second'],
          exact: ['src/first.js', 'src/second'],
          fallback: ['src/first', 'absent'],
          index: ['src/first', 'src/types'],
        },
      },
    });
    const context = await resolver(
      ['main.ts', 'src/first.js', 'src/second.ts', 'src/types/index.d.ts'],
      ['child/first.js', 'child/second.ts'],
    );
    const app = context('main.ts');
    for (const name of ['lib', 'owned'])
      expect(app.resolve(name, 'import')).toEqual({ kind: 'local', file: 'src/second.ts' });
    expect(app.resolve('blocked', 'import')).toEqual({ kind: 'unresolved' });
    expect(app.resolve('index', 'import')).toEqual({ kind: 'local', file: 'src/types/index.d.ts' });
    for (const name of ['exact', 'fallback'])
      expect(app.resolve(name, 'import')).toEqual({ kind: 'local', file: 'src/first.js' });
  },
);

it.each([{ module: 'commonjs' }, bundler, { module: 'Node16' }])(
  'tries substitutions before implicit baseUrl matches in %j',
  async (options) => {
    await put('tsconfig.json', {
      compilerOptions: { ...options, baseUrl: 'src', paths: { exact: ['helper.js'] } },
    });
    const names = ['main.ts', 'src/helper.js', 'src/App.vue'];
    const app = (await resolver([...names, 'src/helper.ts']))('main.ts');
    expect(app.resolve('helper.js', 'import')).toEqual({ kind: 'local', file: 'src/helper.ts' });
    expect(app.resolve('exact', 'import')).toEqual({ kind: 'local', file: 'src/helper.js' });
    expect(app.resolve('App.vue', 'import')).toEqual({ kind: 'local', file: 'src/App.vue' });
    const blocked = (await resolver(names, ['src/helper.ts']))('main.ts');
    expect(blocked.resolve('helper.js', 'import')).toEqual({ kind: 'unresolved' });
    expect(blocked.resolve('exact', 'import')).toEqual({ kind: 'local', file: 'src/helper.js' });
  },
);

it.each([bundler, { module: 'Node16' }])(
  'retains target order for %j in a CommonJS source',
  async (options) => {
    await put('tsconfig.json', {
      compilerOptions: { ...options, paths: { lib: ['src/first', 'src/second'] } },
    });
    const app = (await resolver(['main.cts', 'src/first.js', 'src/second.ts']))('main.cts');
    expect(app.resolve('lib', 'import')).toEqual({ kind: 'local', file: 'src/first.js' });
  },
);
