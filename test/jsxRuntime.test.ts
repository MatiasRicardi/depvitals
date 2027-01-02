import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { analyzeProjectDetailed } from '../src/core/analyzeProject.js';
import type { FrameworkEvidence } from '../src/core/evidence.js';
import { createScanContext } from '../src/core/scanContext.js';

let root: string;
async function put(file: string, data: unknown): Promise<void> {
  const path = join(root, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof data === 'string' ? data : JSON.stringify(data));
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'depvitals-jsx-'));
  await put('package.json', { dependencies: { react: '1', preact: '1', '@custom/ui': '1' } });
  await put('tsconfig.json', { compilerOptions: { jsx: 'react-jsx', allowJs: true } });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
async function facts(): Promise<FrameworkEvidence[]> {
  const result = await analyzeProjectDetailed(await createScanContext(root));
  return result.packages.flatMap((pkg) => pkg.evidence.filter((e) => e.kind === 'framework'));
}
it.each([
  ['react-jsx', 'react/jsx-runtime'],
  ['react-jsxdev', 'react/jsx-dev-runtime'],
] as const)(
  'uses the %s mode as proof when an empty source overrides Preact',
  async (jsx, selector) => {
    await put('base.json', { compilerOptions: { jsx, jsxImportSource: 'preact' } });
    await put('tsconfig.json', {
      extends: './base.json',
      compilerOptions: { jsxImportSource: '' },
    });
    await put('view.tsx', 'export default <X/>;');
    expect(await facts()).toMatchObject([
      {
        owner: 'react',
        selector,
        provider: { file: 'base.json', pointer: '/compilerOptions/jsx', value: jsx },
      },
    ]);
  },
);
it('treats empty and absent import sources as agreeing across projects', async () => {
  await put('tsconfig.json', {
    files: [],
    references: [{ path: './a.json' }, { path: './b.json' }],
  });
  await put('a.json', { compilerOptions: { jsx: 'react-jsx', jsxImportSource: '' } });
  await put('b.json', { compilerOptions: { jsx: 'react-jsx' } });
  await put('view.tsx', 'export default <X/>;');
  expect(await facts()).toMatchObject([
    {
      owner: 'react',
      selector: 'react/jsx-runtime',
      provider: { pointer: '/compilerOptions/jsx' },
    },
  ]);
});
it('keeps original opening positions, fragments and explicit source facts together', async () => {
  const code =
    "import React from 'react';\r\nconst x = '😃'; export default <><A title='<B/>' /* can't see <Fake/> or require('fake') */ />{ok && <C/>}</>;";
  await put('app.tsx', code);
  const report = await analyzeProjectDetailed(await createScanContext(root));
  expect(report.findings.missingDependencies).toEqual([]);
  const rows = report.packages.find((p) => p.name === 'react')?.evidence;
  expect(rows).toHaveLength(4);
  expect(rows?.[0]).toMatchObject({
    kind: 'source',
    specifier: 'react',
    position: { offset: 18, line: 1, column: 19 },
  });
  expect(rows?.slice(1)).toEqual(
    ['<>', '<A', '<C'].map((tag) => {
      const offset = code.indexOf(tag);
      return {
        kind: 'framework',
        rule: 'react.jsx',
        owner: 'react',
        selector: 'react/jsx-runtime',
        origin: {
          file: 'app.tsx',
          selector: '<',
          position: { offset, line: 2, column: offset - code.indexOf('\n') },
        },
        provider: { file: 'tsconfig.json', pointer: '/compilerOptions/jsx', value: 'react-jsx' },
      };
    }),
  );
});
it.each(['js', 'jsx', 'cjs', 'mjs', 'tsx'])(
  'recognizes a bare fragment once in .%s',
  async (ext) => {
    await put('app.' + ext, 'const x = <>hi</>;');
    expect(await facts()).toMatchObject([
      { origin: { file: 'app.' + ext, position: { offset: 10 } } },
    ]);
  },
);
it('separates JSX expressions from type parameters, comparisons and inert markup', async () => {
  await put(
    'app.tsx',
    [
      'const identity = <T,>(x:T) => x;',
      'const compare = a < b && b > c;',
      "const text = '<X/>'; /* <Q/> */ // <>",
      'const regex = /<div\\/>/;',
      'const template = `<T/>`;',
      "export {x} from 'other'; const y = require('dep');",
    ].join('\n'),
  );
  await put('types.ts', 'const assertion = <T>value;');
  expect(await facts()).toEqual([]);
  const report = await analyzeProjectDetailed(await createScanContext(root));
  expect(report.findings.missingDependencies).toEqual(['dep', 'other']);
  await put('app.tsx', 'const text = `<notCode/> $' + '{<X/>}`;');
  expect(await facts()).toMatchObject([{ origin: { position: { offset: 27 } } }]);
});
it('keeps app membership and exact option provenance across references and inheritance', async () => {
  await put('tsconfig.json', { files: [], references: [{ path: './app.json' }] });
  await put('app.json', { extends: './base.json', include: ['src'], exclude: ['src/excluded'] });
  await put('base.json', {
    compilerOptions: { jsx: 'react-jsxdev', jsxImportSource: '@custom/ui' },
  });
  for (const file of [
    'src/a.tsx',
    'src/excluded/x.tsx',
    'src/nested/b.tsx',
    'tools/c.tsx',
    'src/no.js',
  ])
    await put(file, 'const view = <div/>;');
  await put('src/nested/package.json', {});
  expect(await facts()).toMatchObject([
    {
      owner: '@custom/ui',
      selector: '@custom/ui/jsx-dev-runtime',
      origin: { file: 'src/a.tsx' },
      provider: {
        file: 'base.json',
        pointer: '/compilerOptions/jsxImportSource',
        value: '@custom/ui',
      },
    },
  ]);
});
it('uses the leading block pragma and preserves development mode', async () => {
  await put('tsconfig.json', {
    compilerOptions: { jsx: 'react-jsxdev', jsxImportSource: '@custom/ui' },
  });
  const source =
    '// @jsxRuntime classic\r\n/** @jsxImportSource preact */\r\nexport default <X/>; /* @jsxRuntime classic */';
  await put('view.tsx', source);
  expect(await facts()).toMatchObject([
    {
      owner: 'preact',
      selector: 'preact/jsx-dev-runtime',
      provider: {
        file: 'view.tsx',
        selector: 'preact',
        position: { offset: source.indexOf('preact'), line: 2, column: 22 },
      },
    },
  ]);
});
it.each([
  ['react', ''],
  ['preserve', '/** @jsxRuntime automatic */'],
  ['react-native', ''],
  ['react-jsx', '/** @jsxRuntime classic */'],
  ['react-jsx', '/** @jsxRuntime unknown */'],
  ['react-jsx', '/** @jsxImportSource ./local */'],
  ['react-jsx', '/** @jsxImportSource undeclared */'],
  ['react-jsx', '/** @jsxImportSource preact */\n/** @jsxImportSource react */'],
  ['react-jsx', '/** @jsxRuntime automatic @jsxImportSource preact */'],
  ['react-jsx', '/** @jsxImportSource preact*/'],
  ['react-jsx', '/** @jsx h */'],
])('withholds implicit evidence for %s %s', async (jsx, pragma) => {
  await put('tsconfig.json', { compilerOptions: { jsx } });
  await put('view.tsx', pragma + '\nexport default <div/>;');
  expect(await facts()).toEqual([]);
  expect(
    (await analyzeProjectDetailed(await createScanContext(root))).findings.missingDependencies,
  ).toEqual([]);
});
it('withholds credit for overlapping projects with different transforms', async () => {
  await put('tsconfig.json', {
    files: [],
    references: [{ path: './a.json' }, { path: './b.json' }],
  });
  await put('a.json', { compilerOptions: { jsx: 'react-jsx' } });
  await put('b.json', { compilerOptions: { jsx: 'preserve' } });
  await put('view.tsx', 'export default <div/>;');
  expect(await facts()).toEqual([]);
});
