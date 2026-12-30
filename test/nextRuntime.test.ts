import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runCli } from '../src/cli/runCli.js';
import { analyzeProjectDetailed } from '../src/core/analyzeProject.js';
import { createScanContext } from '../src/core/scanContext.js';
import { NextRoutes } from '../src/detectors/nextRuntime.js';
import { collectModuleSpecifiers } from '../src/scanner/moduleSpecifiers.js';

let root: string;
const dependencies = { next: '15.3.2', react: '19.1.0', 'react-dom': '19.1.0' };
const page = 'export default function Home() { return <main/>; }';
async function put(file: string, data: unknown): Promise<void> {
  const path = join(root, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof data === 'string' ? data : JSON.stringify(data));
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'depvitals-next-'));
  await put('package.json', { dependencies, scripts: { dev: 'next dev', build: 'next build' } });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
async function scan(): ReturnType<typeof analyzeProjectDetailed> {
  return analyzeProjectDetailed(await createScanContext(root));
}
async function origins(): Promise<string[]> {
  const result = await scan();
  return result.packages.flatMap((pkg) =>
    pkg.evidence.flatMap((e) =>
      e.kind === 'framework' && e.rule === 'next.runtime' ? [e.origin.file] : [],
    ),
  );
}
it.each([
  'app/page.js',
  'src/app/(group)/[slug]/page.tsx',
  'pages/index.jsx',
  'src/pages/docs/[...slug].tsx',
])('credits both declared runtimes from the first real JSX opening in %s', async (file) => {
  const source = "'use client';\r\n/* 😃 <X/> */ export default () => <><A/></>;";
  await put(file, source);
  const result = await scan();
  expect(result.findings).toEqual({
    missingDependencies: [],
    unusedDependencies: [],
    unusedDevDependencies: [],
  });
  for (const owner of ['react', 'react-dom']) {
    const offset = source.indexOf('<>');
    expect(result.packages.find((p) => p.name === owner)?.evidence).toEqual([
      {
        kind: 'framework',
        owner,
        rule: 'next.runtime',
        selector: 'next build',
        origin: {
          file,
          selector: '<',
          position: { offset, line: 2, column: offset - source.indexOf('\n') },
        },
        provider: { file: 'package.json', pointer: '/scripts/build', value: 'next build' },
      },
    ]);
  }
});
it('selects router directories separately, even with an empty root directory', async () => {
  await mkdir(join(root, 'app'));
  await put('src/app/page.jsx', page);
  await put('src/pages/index.js', page);
  expect(await origins()).toEqual(['src/pages/index.js', 'src/pages/index.js']);
  await put('app/blog/[id]/page.tsx', page);
  await put('pages/contact.ts', 'export default function Contact(){return null;}');
  expect(await origins()).toEqual([
    'app/blog/[id]/page.tsx',
    'pages/contact.ts',
    'app/blog/[id]/page.tsx',
    'pages/contact.ts',
  ]);
});
it('preserves explicit imports, TypeScript aliases, JSX and unused and missing controls', async () => {
  await put('package.json', {
    scripts: { 'dev/web~': 'next dev --turbopack' },
    dependencies: { ...dependencies, unused: '1', ui: '1' },
  });
  await put('tsconfig.json', {
    compilerOptions: {
      jsx: 'react-jsx',
      module: 'esnext',
      moduleResolution: 'bundler',
      paths: { '@/*': ['src/*'] },
    },
  });
  await put('src/card.ts', 'export const card=1;');
  await put(
    'src/app/page.tsx',
    "import 'react-dom/client';import 'ui/main.css';import '@/card';import 'missing';" + page,
  );
  const result = await scan();
  expect(result.findings).toEqual({
    missingDependencies: ['missing'],
    unusedDependencies: ['unused'],
    unusedDevDependencies: [],
  });
  expect(result.packages.find((p) => p.name === 'react-dom')?.evidence).toMatchObject([
    { kind: 'source', specifier: 'react-dom/client' },
    {
      rule: 'next.runtime',
      selector: 'next dev',
      provider: { pointer: '/scripts/dev~1web~0', value: 'next dev --turbopack' },
    },
  ]);
  expect(result.packages.find((p) => p.name === 'react')?.evidence).toMatchObject([
    { rule: 'next.runtime' },
    { rule: 'react.jsx' },
  ]);
  const query = await runCli(
    ['--typescript', 'off', '--format', 'json', '--explain', 'react-dom'],
    { cwd: root, version: '0.9.0' },
  );
  expect(query.exitCode).toBe(0);
  expect(JSON.parse(query.stdout)).toMatchObject({
    packages: result.packages.filter((p) => p.name === 'react-dom'),
  });
});
it.each([
  'export default Home;',
  "export { Home as default } from './home';",
  "export { default } from './home';",
])('uses the actual default token for %s', async (source) => {
  await put('pages/index.ts', source);
  const row = (await scan()).packages.find((pkg) => pkg.name === 'react');
  expect(row?.evidence).toMatchObject([
    { origin: { selector: 'default', position: { offset: source.indexOf('default') } } },
  ]);
});
it.each([
  '',
  'next lint',
  'next devtools',
  'next build other',
  'next start --help',
  'echo next build',
  'npx next build',
  'wrapper next dev',
  'next build $(pwd)',
])('requires an eligible root command instead of %s', async (command) => {
  await put('package.json', { dependencies, scripts: { test: command } });
  await put('app/page.js', page);
  expect(await origins()).toEqual([]);
});
it('cannot infer missing declarations from a Next route', async () => {
  await put('package.json', {
    dependencies: { next: '15.3.2' },
    scripts: { start: 'next start -p 4000' },
  });
  await put('app/page.tsx', page);
  expect((await scan()).findings.missingDependencies).toEqual([]);
  expect(await origins()).toEqual([]);
});
it('ignores layouts, reserved pages, API files, declarations, nested ownership and lookalikes', async () => {
  await put('depvitals.config.json', { ignorePaths: ['app/ignored'] });
  for (const file of [
    'app/layout.js',
    'application/page.js',
    'app/ignored/page.js',
    'app/_private/page.js',
    'app/child/page.js',
    'pages/api/demo.ts',
    'pages/_error.jsx',
    'pages/_app.js',
    'pages/_document.js',
    'pages/index.d.ts',
    '.next/app/page.js',
  ])
    await put(file, file.endsWith('.ts') ? 'export default handler;' : page);
  await put('app/child/package.json', {});
  await put('app/route.js', 'export async function GET(){return null;}');
  await put('app/no-default/page.tsx', 'export const View=()=> <X/>;');
  await put(
    'pages/decoy.js',
    "const text='export default Foo'; /* export default */ const x=<div>export default</div>;",
  );
  await put('pages/types.ts', "export type { Foo as default } from './foo';");
  await put('pages/more.ts', "export { type Foo as default } from './foo';");
  await put('pages/shape.ts', 'export default interface Shape {}');
  expect(await origins()).toEqual([]);
  expect((await scan()).findings.unusedDependencies).toEqual(['react', 'react-dom']);
});
it('does not infer a UI runtime for a conflicting page and handler', async () => {
  await put('app/page.tsx', page);
  await put('app/route.ts', 'export const GET = () => null;');
  expect(await origins()).toEqual([]);
});
it('withholds ambiguous routes and unsupported configuration wrappers', async () => {
  await put('app/page.js', page);
  await put('app/page.tsx', page);
  expect(await origins()).toEqual([]);
  await put('pages/about.jsx', page);
  await put('next.config.js', 'module.exports = withPlugins({});');
  expect(await origins()).toEqual([]);
});
it.each([
  ['export async function GET(){}', true],
  ['export const POST=()=>null;', true],
  ['export {read as GET};', true],
  ['export default function GET(){}', false],
  ['export function get(){}', false],
  ['const GET=()=>null;', false],
] as const)('tracks handler-only Next identity for %s', (source, expected) => {
  const routes = new NextRoutes({ start: 'next start' });
  routes.rootDirectory('app');
  const inspectTokens = routes.inspector('app/api/[id]/route.ts');
  if (!inspectTokens) throw new Error('Missing route inspector');
  collectModuleSpecifiers(source, { typescript: true, inspectTokens });
  expect(routes.identified).toBe(expected);
  expect(routes.evidence(new Set(['react', 'react-dom']))).toEqual([]);
});

it.each([
  'next  build',
  ' next\tbuild',
  'next build&& echo done',
  'next build;echo done',
  '"next" build',
  'next build||echo failed',
])('accepts the direct command %s', async (command) => {
  await put('package.json', { dependencies, scripts: { build: command } });
  await put('pages/index.tsx', page);
  const result = await scan();
  expect(result.packages.find((p) => p.name === 'react')?.evidence).toMatchObject([
    { selector: 'next build', provider: { value: command } },
  ]);
});
it.each([
  ['app/(a)/about/page.tsx', 'app/(b)/about/page.tsx'],
  ['app/[id]/page.tsx', 'app/[slug]/page.tsx'],
  ['pages/about.tsx', 'app/about/page.tsx'],
  ['pages/index.tsx', 'app/page.tsx'],
  ['pages/posts/[...id]/index.tsx', 'app/(x)/posts/[...rest]/page.tsx'],
  ['pages/blog/[[...a]].tsx', 'app/blog/[[...b]]/route.ts'],
])('withholds conflicting URLs %s and %s without losing other pages', async (a, b) => {
  await put(a, page);
  await put(b, b.endsWith('route.ts') ? 'export function GET(){}' : page);
  expect(await origins()).toEqual([]);
  await put('pages/unique.tsx', page);
  expect(await origins()).toEqual(['pages/unique.tsx', 'pages/unique.tsx']);
});
it('keeps Pages parentheses and different dynamic patterns distinct', async () => {
  const files = [
    'app/(web)/about/page.tsx',
    'pages/(web)/about.tsx',
    'pages/[id].tsx',
    'pages/[...id].tsx',
    'pages/[[...id]].tsx',
  ];
  for (const file of files) await put(file, page);
  expect((await origins()).sort()).toEqual([...files, ...files].sort());
});
it.each([
  'interface Home {} export default Home;',
  'interface Home {} export { Home as default };',
  "export {Home as 'default'}; type Home=string;",
  "import type Home from './home';export default Home;",
  "import type { X as Home } from './home';export default Home;",
  "import {type X as Home} from './home';export {Home as default};",
  "export {type Home as 'default'} from './home';",
])('ignores erased bindings in %s', async (source) => {
  await put('pages/index.ts', source);
  expect(await origins()).toEqual([]);
});
it.each([
  "export {Home as 'default'} from '../home';",
  'const Home=()=>null; export { Home as "default" };',
  "interface Home {} export {Home as 'default'} from '../home';",
  'interface Home {} function Home(){} export default Home;',
  'type Home=string; const Home=()=>null;export {Home as default};',
  'function inner(){interface Home {}} export default Home;',
  "import {type X, Home} from './home';export default Home;",
])('preserves value exports in %s', async (source) => {
  await put('pages/index.ts', source);
  expect(await origins()).toEqual(['pages/index.ts', 'pages/index.ts']);
});
it('ignores helper extensions while preserving imports', async () => {
  await put('next.config.js', "module.exports={pageExtensions:['page.tsx','page.ts']};");
  await put('pages/helper.ts', "import 'react-dom/client';export default function helper(){}");
  expect(await origins()).toEqual([]);
  expect((await scan()).findings.unusedDependencies).toEqual(['react']);
  await put('next.config.js', 'module.exports={reactStrictMode:true};');
  expect(await origins()).toHaveLength(2);
});

it.each([
  ['next build --port 3000', 2],
  ['next build --hostname=localhost', 2],
  ['next build --profile --no-lint', 0],
  ['next dev --port abc', 2],
  ['next dev --port=abc', 2],
  ['next dev -p 8080 --hostname=localhost', 0],
  ['next dev --keepAliveTimeout 200', 2],
  ['next dev --profile', 2],
  ['next dev --experimental-https', 0],
  ['next start --keepAliveTimeout abc', 2],
  ['next start --keepAliveTimeout=abc', 2],
  ['next start --port=3000 --keepAliveTimeout 1500', 0],
  ['next start --experimental-https', 2],
  ['next start -H ::1', 0],
  ['next dev --webpack', 2],
] as const)('checks action-specific options for %s', async (command, status) => {
  await put('package.json', { dependencies, scripts: { run: command } });
  await put('pages/home.tsx', page);
  expect(await origins()).toHaveLength(status === 0 ? 2 : 0);
});
it.each(['next.config.js', 'next.config.mjs', 'next.config.ts'])(
  'withholds runtime for excluded %s',
  async (file) => {
    await put('depvitals.config.json', { ignorePaths: [file] });
    await put(file, "export default {pageExtensions:['page.tsx','page.ts']};");
    await put('pages/index.js', page);
    expect(await origins()).toEqual([]);
  },
);
it.each([
  'interface Home {} let first: keyof\nShape, Home = () => null; export default Home;',
  'interface Home {} const other = 0, Home = () => null; export default Home;',
  'type Home = {}; const other = fn(1,2), Home = () => null; export { Home as default };',
  'interface Home {} const other=\n fn(1,2), Home=()=>null; export default Home;',
  'interface Home {} const {Home}=views; export default Home;',
  'interface Home {} const other=0, {view: [Home]}=views; export default Home;',
  'interface Home {} const [other,Home]=views; export default Home;',
  "import {type as Home} from './home'; export default Home;",
])('finds runtime declarations in %s', async (source) => {
  await put('pages/index.ts', source);
  expect(await origins()).toHaveLength(2);
});
it.each([
  "import { type as as Home } from './home'; export default Home;",
  "export { type as as default } from './home';",
  'interface Home {} const {Home: Other}=views; export default Home;',
  'interface Home {} const other = fn<X, Home, Y>(); export default Home;',
  'interface Home {} const other = fn<X, Home>(); export default Home;',
  'interface Home {} const other = fn(0, Home); export default Home;',
  'interface Home {} const other = () => {const Home = 1;}; export default Home;',
])('keeps type-only bindings erased in %s', async (source) => {
  await put('pages/index.ts', source);
  expect(await origins()).toEqual([]);
});

it.each([
  'pages/index.view.tsx',
  'src/pages/posts/[slug].view.tsx',
  'app/page.view.tsx',
  'src/app/(group)/about/page.view.tsx',
])('selects %s by the whole configured suffix', async (file) => {
  await put(
    'next.config.ts',
    "import type {NextConfig as Config} from 'next';const settings:Config={pageExtensions:['view.tsx','view.ts']};export default settings;",
  );
  await put(file, page);
  const base = file.startsWith('src/') ? 'src/' : '';
  await put(base + 'pages/helper.ts', 'export default 1;');
  await put(base + 'app/other/page.tsx', page);
  expect(await origins()).toEqual([file, file]);
});
it('checks collisions after removing the configured suffix', async () => {
  await put(
    'next.config.ts',
    "import type {NextConfig} from 'next';export default {pageExtensions:['view.tsx','view.ts']} satisfies NextConfig;",
  );
  await put('app/page.view.tsx', page);
  expect(await origins()).toHaveLength(2);
  await put('pages/index.view.ts', 'export default Home;');
  expect(await origins()).toEqual([]);
  await put('app/posts/route.view.ts', 'export function GET(){}');
  await put('pages/posts.view.tsx', page);
  expect(await origins()).toEqual([]);
});
it.each([
  [],
  ['tsx', 'page.tsx'],
  ['tsx', 'tsx'],
  ['tsx', 2],
  ['bad/path.tsx'],
  ['[a].ts'],
  ['mdx'],
])('does not guess ambiguous or unsupported suffixes %j', async (...values) => {
  await put('next.config.js', 'module.exports=' + JSON.stringify({ pageExtensions: values }));
  await put('pages/index.tsx', page);
  expect(await origins()).toEqual([]);
});
it('uses an imported analyzer with literal options and preserves explicit tool imports', async () => {
  await put(
    'next.config.mjs',
    "import analyze from '@next/bundle-analyzer';export default analyze({enabled:true})({pageExtensions:['view.tsx']});",
  );
  await put('pages/index.view.tsx', page);
  await put('pages/helper.tsx', page);
  await put(
    'postcss.config.mjs',
    "import css from 'css-plugin'; export default {plugins:[css()]};",
  );
  expect(await origins()).toEqual(['pages/index.view.tsx', 'pages/index.view.tsx']);
  expect((await scan()).findings.missingDependencies).toEqual([
    '@next/bundle-analyzer',
    'css-plugin',
  ]);
  await put(
    'next.config.mjs',
    "import analyze from 'unknown';export default analyze({enabled:true})({});",
  );
  expect(await origins()).toEqual([]);
  expect((await scan()).findings.missingDependencies).toContain('unknown');
});
it('reports a contained Next output as a root-relative exclusion and preserves namesakes', async () => {
  await put('next.config.js', "module.exports={distDir:'artifacts/site'}");
  await put('app/page.tsx', "'use client'; import 'ui/styles.css'; import('lazy');" + page);
  await put('artifacts/site/server/index.js', "import 'generated';");
  await put('artifacts/site/types/probe.ts', "import 'generated-type';");
  await put('.next/probe.ts', "import 'default-output';");
  await put('nested/artifacts/site/file.ts', "import 'nested';");
  await put('src/cache.js', "import 'authored';");
  const result = await runCli(['--typescript', 'off', '--format', 'json'], {
    cwd: root,
    version: '0.9.0',
  });
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    scope: { ignorePaths: ['artifacts/site'] },
    findings: { missingDependencies: ['authored', 'lazy', 'nested', 'ui'] },
  });
});
it.each(['src', 'app', 'pages', 'public', 'lib', 'scripts', 'src/cache', 'custom'])(
  'protects authored roots and entry files in %s',
  async (output) => {
    await put('package.json', {
      dependencies,
      main: 'custom/start.js',
      scripts: { start: 'next start' },
    });
    await put('next.config.js', 'module.exports=' + JSON.stringify({ distDir: output }));
    await put('app/page.tsx', page);
    await put(output + '/start.js', "import 'authored';");
    expect((await scan()).findings.missingDependencies).toEqual(['authored']);
  },
);
it('requires unambiguous root-owned routes and directory ownership before pruning', async () => {
  await put('next.config.mjs', "export default {distDir:'target'}");
  await put('target/file.js', "import 'probe';");
  await put('app/sub/package.json', {});
  await put('app/sub/page.tsx', page);
  expect((await scan()).findings.missingDependencies).toContain('probe');
  await put('src/pages/index.tsx', page);
  expect((await scan()).findings.missingDependencies).toEqual([]);
  await put('target/package.json', { name: 'child' });
  expect((await scan()).findings.missingDependencies).toContain('probe');
});
it('supports handlers without inferring React and protects explicit compiler inputs', async () => {
  await put('next.config.mjs', "export default {distDir:'target'}");
  await put('app/route.ts', 'export function GET(){}');
  await put('target/entry.ts', "import 'probe';");
  expect((await scan()).findings).toMatchObject({
    unusedDependencies: ['react', 'react-dom'],
    missingDependencies: [],
  });
  await put('tsconfig.json', { files: ['target/entry.ts'] });
  expect((await scan()).findings.missingDependencies).toContain('probe');
});

it('keeps authored paths when a selected output collides with a TypeScript alias', async () => {
  await put('next.config.mjs', "export default {distDir:'custom'}");
  await put('pages/index.tsx', page);
  await put('tsconfig.json', { compilerOptions: { paths: { '@local/*': ['custom/*'] } } });
  await put('custom/authored.ts', "import 'authored';");
  expect((await scan()).findings.missingDependencies).toEqual(['authored']);
});
it('recognizes generated build metadata but does not follow a linked output', async () => {
  await put('app/page.js', page);
  await put('next.config.js', "module.exports={distDir:'custom'}");
  await put('custom/server/file.js', "import 'probe';");
  await put('custom/package.json', { type: 'commonjs' });
  expect((await scan()).findings.missingDependencies).toContain('probe');
  await put('custom/build-manifest.json', {});
  await put('custom/routes-manifest.json', {});
  expect((await scan()).config.ignorePaths).toEqual(['custom']);
  await symlink(join(root, 'custom'), join(root, 'linked'), 'junction');
  await put('next.config.js', "module.exports={distDir:'linked'}");
  expect((await scan()).config.ignorePaths).toEqual([]);
});
it.each([
  "module.exports={distDir:'../target'}",
  "module.exports={distDir:'.'}",
  'module.exports={distDir:choose()}',
  "module.exports={distDir:'target',...extra}",
])('keeps probes visible for unverified config %s', async (source) => {
  await put('app/page.js', page);
  await put('target/authored.js', "import 'probe';");
  await put('next.config.js', source);
  expect((await scan()).findings.missingDependencies).toContain('probe');
  expect(await origins()).toEqual([]);
});

it.each([{ rootDir: '.' }, { rootDirs: ['.'] }, { typeRoots: ['target'] }])(
  'protects compiler roots %j from custom output pruning',
  async (compilerOptions) => {
    await put('pages/index.tsx', page);
    await put('next.config.js', "module.exports={distDir:'target'}");
    await put('tsconfig.json', { compilerOptions });
    await put('target/custom-types/index.d.ts', "import 'authored';");
    expect((await scan()).findings.missingDependencies).toContain('authored');
  },
);
it.each([
  ['target', './*/entry.js'],
  ['custom/site', './custom/*/entry.js'],
  ['custom/site', './custom/s*/entry.js'],
])('protects %s when exports can target it through %s', async (output, pattern) => {
  await put('package.json', {
    dependencies,
    scripts: { build: 'next build' },
    exports: { './*': { import: [pattern] } },
  });
  await put('pages/index.tsx', page);
  await put('next.config.js', 'module.exports=' + JSON.stringify({ distDir: output }));
  await put(output + '/entry.js', "import 'authored';");
  expect((await scan()).findings.missingDependencies).toContain('authored');
});
it.each([
  "import { type NextConfig } from 'next'; export default {distDir:'target'} satisfies NextConfig;",
  "import { type NextConfig as C } from 'next'; const config:C={distDir:'target'}; export default config;",
  "import type from 'some-plugin'; export default {distDir:'target'};",
  "import type, { type NextConfig as C } from 'next'; export default {distDir:'target'} satisfies C;",
  "import type from '@next/bundle-analyzer'; export default type()({distDir:'target'});",
])('handles Next type and value bindings in %s', async (source) => {
  await put('pages/index.tsx', page);
  await put('next.config.ts', source);
  await put('target/file.js', "import 'generated';");
  expect(await origins()).toHaveLength(2);
  expect((await scan()).config.ignorePaths).toEqual(['target']);
});
it.each([
  "import { type default as analyze } from '@next/bundle-analyzer'; export default analyze()({});",
  "import type analyze from '@next/bundle-analyzer'; export default analyze()({});",
  "import {type NextConfig} from 'wrong';export default {} satisfies NextConfig;",
])('rejects type-only factories and unverified Next types in %s', async (source) => {
  await put('pages/index.tsx', page);
  await put('next.config.ts', source);
  expect(await origins()).toEqual([]);
});
it.each([
  ['**/*.ts', 'target/x.ts', true],
  ['*/x.ts', 'target/x.ts', true],
  ['**/*.ts', 'target/x.js', false],
  ['**/other/*.ts', 'target/x.ts', false],
] as const)('checks compiler include %s against %s', async (pattern, file, protectedFile) => {
  await put('tsconfig.json', { include: [pattern] });
  await put('pages/index.tsx', page);
  await put('next.config.js', "module.exports={distDir:'target'}");
  await put(file, "import 'authored';");
  expect((await scan()).findings.missingDependencies).toEqual(protectedFile ? ['authored'] : []);
});

it.each([
  "import {type as as} from 'plugin';",
  "import {type as /* alias */ as, type NextConfig} from 'next';",
  "import {type as as Name} from 'plugin';",
])('accepts valid contextual imports in %s', async (clause) => {
  await put('pages/index.tsx', page);
  await put('next.config.ts', clause + ' export default {};');
  expect(await origins()).toHaveLength(2);
});
it.each([
  [true, ['**/*.ts'], 'target/authored.ts', true],
  [true, ['**/*.ts'], 'target/extra.js', false],
  [false, undefined, 'target/authored.ts', true],
  [false, ['**/*.ts', 'target/types/**/*.ts'], 'target/types/x.ts', true],
  [false, ['**/*.ts', 'target/types/**/*.ts'], 'target/types/app/page.ts', true],
] as const)(
  'protects compiler files in Next outputs (markers %s, include %j, file %s)',
  async (marked, include, file, retain) => {
    await put('pages/index.tsx', page);
    await put('next.config.js', "module.exports={distDir:'target',cleanDistDir:false}");
    await put('tsconfig.json', { compilerOptions: { jsx: 'preserve' }, include });
    if (marked) {
      await put('target/package.json', { type: 'commonjs' });
      await put('target/build-manifest.json', {});
      await put('target/routes-manifest.json', {});
    }
    await put(file, "import 'authored';");
    const result = await scan();
    expect(result.findings.missingDependencies).toEqual(retain ? ['authored'] : []);
    expect(result.config.ignorePaths).toEqual(retain ? [] : ['target']);
  },
);
it('preserves JS compiler inputs next to marked server bundles', async () => {
  await put('pages/index.js', page);
  await put('next.config.js', "module.exports={distDir:'target'}");
  await put('jsconfig.json', {});
  await put('target/package.json', { type: 'commonjs' });
  await put('target/build-manifest.json', {});
  await put('target/routes-manifest.json', {});
  await put('target/server/pages/helper.js', "import 'authored';");
  await put(
    'target/server/pages/index.js',
    "(()=>{var e={};e.id=88,e.ids=[88],e.modules={};import('generated')})();",
  );
  const result = await scan();
  expect(result.findings.missingDependencies).toEqual(['authored']);
  expect(result.config.ignorePaths).toEqual(['target/server/pages/index.js']);
});
it('separates a generated Next type guard from its authored sibling', async () => {
  await put('app/page.tsx', page);
  await put('next.config.js', "module.exports={distDir:'target'}");
  await put('tsconfig.json', { include: ['**/*.ts', 'target/types/**/*.ts'] });
  await put(
    'target/types/app/page.ts',
    "// File: /project/app/page.tsx\nimport * as entry from '../../../app/page.js'\nimport type { ResolvingMetadata } from 'next/dist/lib/metadata/types/metadata-interface.js'\ntype TEntry = typeof import('../../../app/page.js')\ncheckFields<Diff<{},TEntry>>()\n",
  );
  await put('target/types/x.ts', "import 'authored';");
  const result = await scan();
  expect(result.config.ignorePaths).toEqual(['target/types/app/page.ts']);
  expect(result.findings.missingDependencies).toEqual(['authored']);
});
