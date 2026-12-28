import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runCli } from '../src/cli/runCli.js';
import { analyzeProjectDetailed } from '../src/core/analyzeProject.js';
import { createScanContext } from '../src/core/scanContext.js';
import type { FrameworkEvidence } from '../src/core/evidence.js';

let root: string;
const react = '@vitejs/plugin-react';
const swc = '@vitejs/plugin-react-swc';
async function put(file: string, data: unknown): Promise<void> {
  const path = join(root, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof data === 'string' ? data : JSON.stringify(data));
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'depvitals-vite-'));
  await put('package.json', {
    dependencies: { react: '1', preact: '1', 'react-dom': '1' },
    devDependencies: { [react]: '1', [swc]: '1', vite: '1', vitest: '1' },
    scripts: { dev: 'vite', test: 'vitest run' },
  });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
function config(plugin = react, options = ''): string {
  return (
    "import {defineConfig as define} from 'vite';\r\nimport view from '" +
    plugin +
    "';\r\nexport default define({plugins:[view(" +
    options +
    ')]});'
  );
}
async function facts(): Promise<FrameworkEvidence[]> {
  const result = await analyzeProjectDetailed(await createScanContext(root));
  return result.packages.flatMap((pkg) => pkg.evidence.filter((e) => e.kind === 'framework'));
}
it.each([
  [react, 'js', 'jsx'],
  [swc, 'mts', 'tsx'],
] as const)(
  'binds %s to the call and preserves explicit facts',
  async (plugin, extension, language) => {
    const file = 'vite.config.' + extension;
    const source = config(plugin);
    await put(file, source);
    await put(
      'src/app.' + language,
      "import 'react-dom/client';import 'missing/theme.css';export default <div/>;",
    );
    if (language === 'tsx') {
      await put('tsconfig.json', {
        files: [],
        references: [{ path: './app.json' }, { path: './tools.json' }],
      });
      await put('app.json', {
        include: ['src'],
        compilerOptions: {
          jsx: 'react-jsx',
          module: 'esnext',
          moduleResolution: 'bundler',
          paths: { '@/*': ['./src/*'] },
        },
      });
      await put('tools.json', { files: [file], compilerOptions: { jsx: 'preserve' } });
      await put('src/use.ts', "import '@/app';");
    }
    const result = await analyzeProjectDetailed(await createScanContext(root));
    expect(result.findings).toEqual({
      unusedDependencies: ['preact'],
      unusedDevDependencies: [plugin === react ? swc : react],
      missingDependencies: ['missing'],
    });
    expect(result.packages.find((p) => p.name === plugin)?.evidence).toMatchObject([
      { kind: 'source', file, specifier: plugin },
    ]);
    expect(result.packages.find((p) => p.name === 'react-dom')?.evidence).toMatchObject([
      { kind: 'source', specifier: 'react-dom/client' },
    ]);
    const query = await runCli(['--typescript', 'off', '--format', 'json', '--explain', 'react'], {
      cwd: root,
      version: '0.9.0',
    });
    expect(query.exitCode).toBe(0);
    expect(JSON.parse(query.stdout)).toMatchObject({
      packages: [
        {
          name: 'react',
          evidence: [
            {
              kind: 'framework',
              rule: 'react.jsx',
              selector: 'react/jsx-runtime',
              provider: {
                file,
                selector: plugin,
                position: { offset: source.indexOf('view('), line: 3, column: 33 },
              },
            },
          ],
        },
      ],
    });
  },
);
it.each([react, swc])('records the literal runtime source for %s', async (plugin) => {
  const source = config(plugin, "{jsxImportSource:'preact'}");
  await put('vite.config.mjs', source);
  await put('app.jsx', 'export default <></>;');
  expect(await facts()).toMatchObject([
    {
      owner: 'preact',
      selector: 'preact/jsx-runtime',
      provider: {
        file: 'vite.config.mjs',
        selector: 'preact',
        position: { offset: source.indexOf("'preact'") },
      },
    },
  ]);
  await put('app.jsx', '/** @jsxImportSource react */\nexport default <X/>;');
  expect(await facts()).toMatchObject([
    { owner: 'react', provider: { file: 'app.jsx', selector: 'react' } },
  ]);
});
it.each([
  "import view from '@vitejs/plugin-react';export default {plugins:[]};",
  "import view from 'other';export default {plugins:[view()]};",
  config(react, "{jsxRuntime:'classic'}"),
  config(react, "{jsxRuntime:'unknown'}"),
  config(react, "{jsxImportSource:'unlisted'}"),
  config(react, '{jsxImportSource:42}'),
  config(react, "{exclude:'src/**'}"),
  config().replace('view()', 'flag && view()'),
  config().replace('view()', 'view(),view()'),
  config().replace('plugins:', 'esbuild:false,plugins:'),
])('avoids implicit credit for %s', async (source) => {
  await put('vite.config.js', source);
  await put('src/app.jsx', 'export default <X/>;');
  expect(await facts()).toEqual([]);
});
it('limits plugin inference to owned JSX sources and selected configurations', async () => {
  await put('vite.config.js', config());
  await put('depvitals.config.json', { ignorePaths: ['ignored'] });
  await put('ignored/main.jsx', 'export default <No/>;');
  await put('nested/package.json', {});
  await put('nested/view.jsx', 'export default <No/>;');
  await put('view.jsx', "const x = '<div/>'; // <No/>");
  expect(await facts()).toEqual([]);
  await put('view.jsx', 'export default <Yes/>;');
  await put('vite.config.ts', config(swc));
  expect(await facts()).toEqual([]);
});
it('retains effective project settings and rejects competing explicit providers', async () => {
  await put('vite.config.ts', config());
  await put('view.tsx', 'export default <X/>;');
  await put('tsconfig.json', { compilerOptions: { jsx: 'preserve' } });
  expect(await facts()).toEqual([]);
  await put('tsconfig.json', {
    compilerOptions: { jsx: 'react-jsxdev', jsxImportSource: 'preact' },
  });
  expect(await facts()).toMatchObject([
    { owner: 'preact', selector: 'preact/jsx-dev-runtime', provider: { file: 'tsconfig.json' } },
  ]);
  await put('vite.config.ts', config(react, "{jsxImportSource:'react'}"));
  expect(await facts()).toEqual([]);
  await put('view.tsx', '/** @jsxImportSource preact */\nexport default <X/>;');
  expect(await facts()).toMatchObject([
    { owner: 'preact', selector: 'preact/jsx-dev-runtime', provider: { file: 'view.tsx' } },
  ]);
});

it.each([
  ['react-jsx', 'react/jsx-runtime'],
  ['react-jsxdev', 'react/jsx-dev-runtime'],
] as const)('keeps %s proof when a directive overrides a classic plugin', async (jsx, selector) => {
  await put('vite.config.js', config(react, "{jsxRuntime:'classic'}"));
  await put('tsconfig.json', { compilerOptions: { jsx } });
  await put('app.tsx', 'export default <X/>;');
  expect(await facts()).toEqual([]);
  await put('app.tsx', '/** @jsxRuntime automatic */ export default <X/>;');
  expect(await facts()).toMatchObject([
    {
      owner: 'react',
      selector,
      provider: { file: 'tsconfig.json', pointer: '/compilerOptions/jsx', value: jsx },
    },
  ]);
});
it('distinguishes default SWC and React plugin providers and honors file overrides', async () => {
  await put('view.tsx', 'export default <X/>;');
  await put('tsconfig.json', { compilerOptions: { jsxImportSource: 'preact' } });
  await put('vite.config.ts', config(react));
  expect(await facts()).toMatchObject([{ owner: 'preact', selector: 'preact/jsx-runtime' }]);
  await put('vite.config.ts', config(swc));
  expect(await facts()).toEqual([]);
  await put('view.tsx', '/** @jsxImportSource preact */ export default <X/>;');
  expect(await facts()).toMatchObject([{ owner: 'preact', provider: { file: 'view.tsx' } }]);
  await put('view.tsx', 'export default <X/>;');
  await put('tsconfig.json', { compilerOptions: { jsxImportSource: 'react' } });
  expect(await facts()).toMatchObject([{ owner: 'react', selector: 'react/jsx-runtime' }]);
});
it('keeps Vue JSX selected without inferring React from competing transforms', async () => {
  await put(
    'vite.config.ts',
    "import vue from '@vitejs/plugin-vue-jsx';" + config().replace('view()', 'view(),vue()'),
  );
  await put('app.jsx', 'export default <X/>;');
  const { frameworkInputs } = await createScanContext(root);
  expect(frameworkInputs.skipped).toEqual([]);
  expect(frameworkInputs.selected[0]?.calls.map((call) => call.specifier)).toEqual([
    react,
    '@vitejs/plugin-vue-jsx',
  ]);
  expect(frameworkInputs.selected[0]?.reactPlugin).toBeUndefined();
  expect(await facts()).toEqual([]);
});
