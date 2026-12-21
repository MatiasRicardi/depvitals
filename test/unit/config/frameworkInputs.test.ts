import { mkdtemp, writeFile, mkdir, rm, symlink, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, it, expect } from 'vitest';
import { createScanContext } from '../../../src/core/scanContext.js';
import { runCli } from '../../../src/cli/runCli.js';

let root: string;
async function put(file: string, data: string | Buffer): Promise<void> {
  await writeFile(join(root, file), data);
}
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'framework-inputs-')));
  await put(
    'package.json',
    JSON.stringify({
      dependencies: { react: '1' },
      devDependencies: { '@vitejs/plugin-react': '1' },
    }),
  );
});
afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

it('binds active imported calls to the selected root and exact source offsets', async () => {
  const source = `// 🚀 export default {}
import {defineConfig as define} from 'vite'
import unused from '@vitejs/plugin-react-swc'
import jsx from '@vitejs/plugin-react'
export default define({plugins:[jsx({jsxImportSource:'preact'}),],literal:[true,null,-3.5,false],})`;
  await put('vite.config.mts', source);
  const context = await createScanContext(root);
  expect(context.frameworkInputs.root).toBe(root);
  expect(context.frameworkInputs.skipped).toEqual([]);
  const input = context.frameworkInputs.selected[0];
  expect(input?.calls).toEqual([
    {
      local: 'jsx',
      imported: 'default',
      specifier: '@vitejs/plugin-react',
      importOffset: source.indexOf("'@vitejs/plugin-react'"),
      pointer: '/plugins/0',
      offset: source.indexOf('jsx('),
      options: { jsxImportSource: 'preact' },
    },
  ]);
  expect(input?.offsets.get('/plugins/0/jsxImportSource')).toBe(source.indexOf("'preact'"));
  expect(context.configEvidence).toEqual([]);
});

it('binds resolver calls only inside the imported component plugin', async () => {
  await put(
    'vite.config.ts',
    `import C from 'unplugin-vue-components/vite';
 import {ElementPlusResolver as R} from 'unplugin-vue-components/resolvers';
 const config={plugins:[C({resolvers:[R({importStyle:false})]})]};
 export default config;`,
  );
  const { frameworkInputs } = await createScanContext(root);
  expect(frameworkInputs.selected[0]?.calls.map((c) => [c.pointer, c.imported])).toEqual([
    ['/plugins/0', 'default'],
    ['/plugins/0/resolvers/0', 'ElementPlusResolver'],
  ]);
});

it('keeps exact root precedence and applies policy before family conflicts', async () => {
  await put('depvitals.config.json', '{"ignorePaths":["vite.config.ts","tsconfig.json"]}');
  await put('tsconfig.json', '{}');
  await put('jsconfig.json', '{}');
  await put('Vite.config.cjs', 'export default {}');
  await put('vite.config.ts', 'export default {}');
  await put('vite.config.js', 'module.exports={a:1}');
  await put('next.config.mts', 'export default {}');
  await mkdir(join(root, 'nested'));
  await put('nested/next.config.js', 'module.exports={}');
  expect((await createScanContext(root)).frameworkInputs.selected.map((i) => i.file)).toEqual([
    'vite.config.js',
  ]);
});

it('isolates conflicting families and never falls back from a present invalid tsconfig', async () => {
  await put('tsconfig.json', '{"compilerOptions":{"paths":{},"pa\\u0074hs":{}}}');
  await put('jsconfig.json', '{}');
  await put('vite.config.mjs', 'export default {}');
  await put('vite.config.ts', 'export default {}');
  await put('next.config.mjs', 'const nextConfig={distDir:"output"}; export default nextConfig');
  const { selected, skipped } = (await createScanContext(root)).frameworkInputs;
  expect(selected.map((i) => i.file)).toEqual(['next.config.mjs']);
  expect(skipped).toEqual(
    ['tsconfig.json', 'vite.config.mjs', 'vite.config.ts'].map((file) => ({
      file,
      reason: 'ambiguous',
    })),
  );
});

it('keeps JSONC data for target and graph selection without following references', async () => {
  await put('jsconfig.json', '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}');
  await put(
    'angular.json',
    '{/* workspace */"version":1,"projects":{"a":{"projectType":"application","root":"","architect":{"build":{"builder":"@angular/build:application","options":{"tsConfig":"tsconfig.app.json"}}}}},}',
  );
  const { selected, skipped } = (await createScanContext(root)).frameworkInputs;
  expect(skipped).toEqual([]);
  expect(selected.map((i) => i.file)).toEqual(['angular.json', 'jsconfig.json']);
  expect(selected[0]?.document).toHaveProperty(
    'projects.a.architect.build.options.tsConfig',
    'tsconfig.app.json',
  );
});

it.each([
  [
    'angular.json',
    '{"version":1,"projects":{"a":{"projectType":"application","root":"../outside"}}}',
    'unsafe',
  ],
  ['angular.json', '{"version":1,"projects":{"a":{},"\\u0061":{}}}', 'ambiguous'],
  ['angular.json', '{"version":1,"projects":[]}', 'invalid'],
  ['jsconfig.json', '{"compilerOptions":', 'invalid'],
  ['next.config.js', 'module.exports={distDir:"../out"}', 'unsafe'],
  ['next.config.ts', "export default {a:1,'\\u0061':2}", 'ambiguous'],
  ['vite.config.ts', 'export default {plugins:[react()]}', 'unsupported'],
  ['vite.config.ts', 'export default {plugins:[null]}', 'unsupported'],
  ['vite.config.ts', 'export default { ...config }', 'unsupported'],
  ['vite.config.ts', 'export default () => ({})', 'unsupported'],
  ['vite.config.ts', 'export default {get plugins(){return []}}', 'unsupported'],
  ['vite.config.ts', 'export default {plugins:[flag ? react() : other()]}', 'unsupported'],
  ['vite.config.ts', 'export default { [key]:true }', 'unsupported'],
  ['vite.config.ts', 'export default {value:1e500}', 'invalid'],
  ['vite.config.ts', 'export default {value:' + '['.repeat(16) + ']'.repeat(16) + '}', 'limit'],
  ['vite.config.ts', 'export default {} /* unfinished', 'invalid'],
  [
    'vite.config.ts',
    "import react from 'other'; export default {plugins:[react()]}",
    'unsupported',
  ],
  [
    'vite.config.ts',
    "import react from '@vitejs/plugin-react'; react=other; export default {plugins:[react()]}",
    'unsupported',
  ],
  [
    'vite.config.ts',
    "import react from '@vitejs/plugin-react'; const react={}; export default react",
    'ambiguous',
  ],
  [
    'vite.config.ts',
    "import react from '@vitejs/plugin-react'; export default {plugins:[react(),react()]}",
    'ambiguous',
  ],
  ['vite.config.ts', '"export default {}"', 'unsupported'],
  [
    'tsconfig.json',
    JSON.stringify({ compilerOptions: { paths: { x: Array<string>(17).fill('a') } } }),
    'limit',
  ],
] as const)('rejects %s input %s', async (file, text, reason) => {
  await put(file, text);
  expect((await createScanContext(root)).frameworkInputs).toEqual({
    root,
    selected: [],
    skipped: [{ file, reason }],
  });
});

it('rejects oversized inputs, invalid UTF-8 and directories', async () => {
  await put('angular.json', Buffer.from([0xff]));
  await mkdir(join(root, 'vite.config.js'));
  await put('next.config.ts', ' '.repeat(1024 * 1024) + 'x');
  expect((await createScanContext(root)).frameworkInputs.skipped).toEqual([
    { file: 'angular.json', reason: 'invalid' },
    { file: 'next.config.ts', reason: 'limit' },
    { file: 'vite.config.js', reason: 'unsafe' },
  ]);
});

it.skipIf(process.platform === 'win32')('does not follow symlinked configs', async () => {
  await put('target', 'export default {}');
  await symlink(join(root, 'target'), join(root, 'next.config.js'));
  expect((await createScanContext(root)).frameworkInputs.skipped).toEqual([
    { file: 'next.config.js', reason: 'unsafe' },
  ]);
});

it('keeps imports as ordinary source evidence without executing config in a static v5 report', async () => {
  await put(
    'vite.config.js',
    `import react from '@vitejs/plugin-react';
 import {writeFileSync} from 'node:fs';
 writeFileSync(${JSON.stringify(join(root, 'executed'))},'yes');
 export default {plugins:[react()]}`,
  );
  const result = await runCli(['--typescript', 'off', '--format', 'json'], {
    cwd: root,
    version: '0.8.8',
  });
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    schemaVersion: 5,
    analysis: { mode: 'static' },
    findings: { unusedDependencies: ['react'], unusedDevDependencies: [] },
  });
  expect(await readdir(root)).not.toContain('executed');
});

it('retains only application targets with original escaped pointers', async () => {
  const build = {
    builder: '@angular/build:application',
    options: { tsConfig: 'tsconfig.app.json' },
  };
  const project = {
    projectType: 'application',
    root: '',
    targets: { build, unknown: { builder: 'unrelated:tool' } },
  };
  await put(
    'angular.json',
    JSON.stringify({ version: 1, projects: { 'a~/b': project, lib: { projectType: 'library' } } }),
  );
  const { frameworkInputs } = await createScanContext(root);
  expect(frameworkInputs.selected[0]?.targets).toEqual(
    new Map([['/projects/a~0~1b/targets/build', build]]),
  );
});

it('rejects a workspace as a unit if a named configuration escapes the root', async () => {
  const build = {
    builder: '@angular/build:application',
    configurations: { release: { tsConfig: '../tsconfig.json' } },
  };
  await put(
    'angular.json',
    JSON.stringify({
      version: 1,
      projects: { app: { projectType: 'application', root: '', architect: { build } } },
    }),
  );
  expect((await createScanContext(root)).frameworkInputs.skipped).toEqual([
    { file: 'angular.json', reason: 'unsafe' },
  ]);
});

it('retains a valid TS root over jsconfig and does not promote inactive imports', async () => {
  await put('tsconfig.json', '{"compilerOptions":{"jsx":"preserve"}}');
  await put('jsconfig.json', '{}');
  await put(
    'vite.config.js',
    "import react from '@vitejs/plugin-react'; export default {label:'react()',plugins:[]}",
  );
  const { selected } = (await createScanContext(root)).frameworkInputs;
  expect(selected.map((input) => input.file)).toEqual(['tsconfig.json', 'vite.config.js']);
  expect(selected[1]?.calls).toEqual([]);
});

it.each([
  "import function from '@vitejs/plugin-react'; export default {plugins:[function()]}",
  "import default from '@vitejs/plugin-react'; export default {plugins:[default()]}",
  "import {default as await} from '@vitejs/plugin-react'; export default {plugins:[await()]}",
  "import {yield} from 'other'; export default {}",
  'const default = {}; export default default',
  'const arguments = {}; export default arguments',
  'const eval = {}; export default eval',
  'const implements = {}; export default implements',
  "import r from '\\100vitejs/plugin-react'; export default {plugins:[r()]}",
  "export default {value:'\\08'}",
  "export default {value:'\\9'}",
  "export default {value:'\\01'}",
])('rejects invalid module syntax in %s', async (source) => {
  await put('vite.config.js', source);
  expect((await createScanContext(root)).frameworkInputs).toEqual({
    root,
    selected: [],
    skipped: [{ file: 'vite.config.js', reason: 'invalid' }],
  });
});

it('allows reserved property and export names, null escapes and literal backslashes', async () => {
  await put(
    'vite.config.js',
    "import {default as react} from '@vitejs/plugin-react'; const cfg={default:true, function:'\\0', path:'\\\\123', plugins:[react()]}; export default cfg",
  );
  const input = (await createScanContext(root)).frameworkInputs.selected[0];
  expect(input?.document).toMatchObject({ default: true, function: '\0', path: '\\123' });
  expect(input?.calls).toHaveLength(1);
});

it('resolves aliases per project in the CLI and retains declared collisions and nonmembers', async () => {
  await put('tsconfig.json', JSON.stringify({ files: [], references: [{ path: './app.json' }] }));
  await put(
    'app.json',
    JSON.stringify({
      files: ['main.ts', 'target.ts'],
      compilerOptions: {
        module: 'commonjs',
        paths: { local: ['./target.ts'], react: ['./target.ts'], outside: ['./target.ts'] },
      },
    }),
  );
  await put('main.ts', 'import "local";import "react";');
  await put('target.ts', 'export {};');
  await put('tool.ts', 'import "outside";');
  const result = await runCli(['--format', 'json', '--typescript', 'off'], {
    cwd: root,
    version: '0.9.0',
  });
  expect(JSON.parse(result.stdout)).toMatchObject({
    analysis: { mode: 'static' },
    findings: { unusedDependencies: [], missingDependencies: ['outside'] },
  });
});
