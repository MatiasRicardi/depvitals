import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';

import type { JsonReportV5 } from '../src/reporters/jsonReporter.js';

const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const validate = new Ajv().compile(
  JSON.parse(
    readFileSync(new URL('../schemas/report-v5.schema.json', import.meta.url), 'utf8'),
  ) as object,
);

async function project(
  inputs: Readonly<Record<string, string>>,
  run: (root: string, scratch: string) => Promise<void> | void,
): Promise<void> {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'depvitals-vue-')));
  const root = join(scratch, 'project');
  const files = { 'package.json': '{}', ...inputs };

  try {
    for (const [name, text] of Object.entries(files)) {
      const path = join(root, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
    }
    await run(root, scratch);
    for (const [name, text] of Object.entries(files)) {
      expect(await readFile(join(root, name))).toEqual(Buffer.from(text));
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function command(root: string, args: readonly string[]): SpawnSyncReturns<string> {
  const result = spawnSync(process.execPath, [cli, root, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DEPVITALS_NO_UPDATE_CHECK: '1' },
    timeout: 10000,
  });
  expect(result.error).toBeUndefined();
  return result;
}

function json(root: string, status: number, args: readonly string[]): JsonReportV5 {
  const result = command(root, ['--format', 'json', ...args]);
  expect(result.status).toBe(status);
  expect(result.stderr).toBe('');
  const report = JSON.parse(result.stdout) as JsonReportV5;
  expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
  return report;
}

const sfc = [
  '\uFEFF<!-- 😺 -->\r\n',
  '<template><div>{{ "template-only" }}</div></template>\r\n',
  '<script lang="ts">/* 😺 */ import type { Demo } from "used-demo";\r\n',
  'export type { Demo };\r\n</script>\r',
  '<script setup lang="ts">\u2028await import("missing-demo");\u2029import "nested-app/sub";</script>',
].join('');
const files = {
  'package.json': '{"type":"commonjs","dependencies":{"used-demo":"1","standalone-demo":"1"}}',
  'child/package.json': '{"name":"nested-app","exports":{"./sub":"./local.js"}}',
  'child/App.vue': sfc,
  'child/Inert.vue':
    '<template><div/></template><script lang="tsx">import "ignored-lang";</script>',
  'Whitespace.vue': '<script> \r\n </script>',
  'External.vue': '<script src="./use.cjs"></script>',
  'use.cjs': "require('standalone-demo');\n",
  'Ignored.vue': '<script>const broken =',
  'Upper.VUE': '<script>const broken =',
  'depvitals.config.json': '{"ignorePaths":["Ignored.vue"]}',
};

function sourcePosition(quotedSpecifier: string): { offset: number; line: number; column: number } {
  const offset = sfc.indexOf(quotedSpecifier);
  const lines = sfc.slice(0, offset).split(/\r\n|[\r\n\u2028\u2029]/u);
  return { offset, line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 };
}

describe('Vue source analysis through the compiled CLI', () => {
  it('keeps local tilde aliases out of dependency findings', async () => {
    await project(
      {
        'package.json': '{"dependencies":{"vue":"1"}}',
        'App.vue':
          '<script setup lang="ts">import "~/components/Widget.vue"; import "vue";</script>',
      },
      (root) => {
        const result = json(root, 0, []);
        expect(result.findings.missingDependencies).toEqual([]);
        expect(result.packages.map(({ name, status }) => [name, status])).toEqual([
          ['vue', 'used'],
        ]);
      },
    );
  });

  it('reports original v5 evidence and counts one nested component for a script pair', async () => {
    await project(files, async (root, scratch) => {
      const outside = join(scratch, 'Outside.vue');
      const contents = '<script>import "linked-demo";</script>';
      await writeFile(outside, contents);
      await symlink(outside, join(root, 'Linked.vue'), 'file');

      const report = json(root, 1, ['--diagnostics']);
      expect(report.scope.sourceExtensions).toEqual([
        '.cjs',
        '.cts',
        '.js',
        '.jsx',
        '.mjs',
        '.mts',
        '.ts',
        '.tsx',
        '.vue',
      ]);
      expect(report.findings).toEqual({
        unusedDependencies: [],
        unusedDevDependencies: [],
        missingDependencies: ['missing-demo'],
      });
      expect(report.diagnostics).toEqual({
        sourceFilesScanned: 2,
        nestedPackageSourceFiles: 1,
        notices: ['nested-package-inputs'],
      });
      expect(report.packages.find((pkg) => pkg.name === 'used-demo')?.evidence).toEqual([
        {
          kind: 'source',
          file: 'child/App.vue',
          reference: 'import',
          specifier: 'used-demo',
          position: sourcePosition('"used-demo"'),
        },
      ]);
      expect(report.packages.find((pkg) => pkg.name === 'missing-demo')?.evidence).toEqual([
        {
          kind: 'source',
          file: 'child/App.vue',
          reference: 'dynamic-import',
          specifier: 'missing-demo',
          position: sourcePosition('"missing-demo"'),
        },
      ]);
      expect(report.packages.find((pkg) => pkg.name === 'standalone-demo')?.evidence).toHaveLength(
        1,
      );
      expect(await readFile(outside, 'utf8')).toBe(contents);
    });
  });

  it.each([
    ['used-demo', 0, 'used', 'import'],
    ['missing-demo', 1, 'missing', 'dynamic-import'],
  ] as const)('explains %s in JSON and terminal output', async (name, status, fact, reference) => {
    await project(files, (root) => {
      const report = json(root, status, ['--explain', name]);
      const position = sourcePosition(`"${name}"`);
      expect(report.query).toEqual({ packageName: name, known: true });
      expect(report.packages).toMatchObject([{ name, status: fact, evidence: [{ position }] }]);

      const terminal = command(root, ['--explain', name]);
      expect(terminal.status).toBe(status);
      expect(terminal.stderr).toBe('');
      expect(terminal.stdout).toContain(
        `source "child/App.vue":${String(position.line)}:${String(position.column)} ${reference}`,
      );
    });
  });

  it('retains the normal terminal scan and counts only eligible nonempty bodies', async () => {
    await project(files, (root) => {
      const result = command(root, ['--diagnostics']);
      expect(result.status).toBe(1);
      expect(result.stderr).toBe('');
      expect(result.stdout).toContain('missing-demo');
      expect(result.stdout).toContain('Source files scanned: 2');
      expect(result.stdout).toContain('Nested-package source files: 1');
    });
  });

  it.each([
    [
      'duplicate-template',
      '<template/><script>import "ignored";</script><template><div/></template>',
      'Duplicate Vue template block',
    ],
    ['unbounded', '<script>const broken = 1;', 'Unterminated Vue <script> block'],
    ['lexical', "<script>const broken = 'unfinished\n</script>", 'Unterminated string literal'],
  ])('keeps stdout empty for %s Vue input in scan and explain', async (_, source, message) => {
    await project(
      { 'Good.vue': '<script>import "real-demo";</script>', 'Z.vue': source },
      (root) => {
        for (const args of [
          ['--format', 'json', '--diagnostics'],
          ['--format', 'json', '--explain', 'real-demo'],
          ['--diagnostics'],
        ]) {
          const result = command(root, args);
          expect(result.status).toBe(1);
          expect(result.stdout).toBe('');
          expect(result.stderr).toContain('Z.vue');
          expect(result.stderr).toContain(message);
        }
      },
    );
  });
});

const vuePlugin =
  "import transform from '@vitejs/plugin-vue-jsx'; export default {plugins:[transform()]};";

it('maps active JSX and paired TSX to original SFC positions and keeps styles and PrimeVue', async () => {
  const source =
    '\uFEFF<!-- 🍃 -->\r\n<script lang="tsx">import type {T} from "types-pkg"; export default {};</script>\r\n' +
    '<script setup lang="tsx">/* 🍃 */ const el:T=<div>import "text-only"{import("lazy-pkg")}</div>; import "primevue/chart"; import "theme/base.scss";</script>' +
    '<style lang="less" src="./local.less"/>';
  await project(
    {
      'package.json': JSON.stringify({
        dependencies: { 'types-pkg': '1', primevue: '3.25.0', 'chart.js': '1', theme: '1' },
        devDependencies: { vite: '6', sass: '1', less: '1', '@vitejs/plugin-vue-jsx': '4' },
      }),
      'vite.config.ts': vuePlugin,
      'src/View.vue': source,
      'Badge.vue':
        '<script lang="jsx">export default () => <span title="fake">{import("badge")}</span></script>',
      'child/package.json': '{}',
      'child/Ignored.vue': '<script lang="jsx">import "nested-jsx"</script>',
      'child/Normal.vue': '<script>import "nested-js"</script>',
    },
    (root) => {
      const report = json(root, 1, ['--typescript', 'off', '--diagnostics']);
      expect(report.findings.missingDependencies).toEqual(['badge', 'lazy-pkg', 'nested-js']);
      expect(report.findings.unusedDependencies).toEqual([]);
      expect(report.findings.unusedDevDependencies).not.toContain('less');
      expect(report.findings.unusedDevDependencies).not.toContain('sass');
      expect(report.diagnostics).toMatchObject({
        sourceFilesScanned: 4,
        nestedPackageSourceFiles: 1,
      });
      const fact = report.packages.find((pkg) => pkg.name === 'lazy-pkg');
      const offset = source.indexOf('"lazy-pkg"');
      expect(fact?.evidence).toEqual([
        {
          kind: 'source',
          reference: 'dynamic-import',
          file: 'src/View.vue',
          specifier: 'lazy-pkg',
          position: { offset, line: 3, column: offset - source.lastIndexOf('\n') },
        },
      ]);
      expect(json(root, 1, ['--typescript', 'off', '--explain', 'lazy-pkg']).packages).toEqual([
        fact,
      ]);
    },
  );
});

it('reports external package scripts once at the original opening quote and respects ordinary local discovery', async () => {
  const source =
    "\uFEFF<!-- 😺 -->\r\n<script data-x='😺' src = '@demo/widget/main.js' lang='ts' />";
  await project(
    {
      'package.json': '{"dependencies":{"@demo/widget":"1","direct":"1"}}',
      'View.vue': source,
      'nested/package.json': '{}',
      'nested/Remote.vue': '<script src="absent-pkg"></script>',
      'Local.vue': '<script src="./external.ts"></script>',
      'Other.vue': '<script src="./external.ts"/>',
      'external.ts': 'import "direct";',
      'Ignored.vue': '<script src="./ignored.ts"/>',
      'ignored.ts': 'import "excluded";',
      'Linked.vue': '<script src="./linked/external.ts"/>',
      'depvitals.config.json': '{"ignorePaths":["ignored.ts"]}',
    },
    async (root, scratch) => {
      await mkdir(join(scratch, 'outside'));
      await writeFile(join(scratch, 'outside/external.ts'), 'import "outside";');
      await symlink(join(scratch, 'outside'), join(root, 'linked'), 'junction');
      const report = json(root, 1, ['--typescript', 'off', '--diagnostics']);
      expect(report.findings).toEqual({
        unusedDependencies: [],
        unusedDevDependencies: [],
        missingDependencies: ['absent-pkg'],
      });
      expect(report.diagnostics).toMatchObject({
        sourceFilesScanned: 3,
        nestedPackageSourceFiles: 1,
      });
      const offset = source.indexOf("'@demo");
      const fact = report.packages.find((pkg) => pkg.name === '@demo/widget');
      expect(fact?.evidence).toEqual([
        {
          kind: 'source',
          reference: 'vue-script-src',
          file: 'View.vue',
          specifier: '@demo/widget/main.js',
          position: { offset, line: 2, column: offset - source.indexOf('\n') },
        },
      ]);
      expect(json(root, 0, ['--typescript', 'off', '--explain', '@demo/widget']).packages).toEqual([
        fact,
      ]);
      expect(report.packages.find((pkg) => pkg.name === 'direct')?.evidence).toMatchObject([
        { file: 'external.ts', reference: 'import' },
      ]);
    },
  );
});

it('does not invent external script dependencies for unsupported requests', async () => {
  const requests = [
    'https://cdn.example/a',
    'file:x',
    'node:fs',
    'pkg/x?raw',
    'pkg/x#id',
    'pkg/../out',
    'pkg/./x',
    'pkg//x',
    'pkg/',
    'pkg/%2e',
    'pkg/with space',
    'pkg\\x',
    '@/x',
    '~/x',
    'pkg&#47;x',
    '/absolute.js',
    '../outside',
    'fs',
    'node_modules/pkg',
    '@scope',
  ];
  await project(
    {
      ...Object.fromEntries(
        requests.map((src, i) => [String(i) + '.vue', '<script src="' + src + '"/>']),
      ),
      'Unquoted.vue': '<script src=bare></script>',
      'Dynamic.vue': '<script :src="dynamic"/>',
      'Coffee.vue': '<script lang="coffee" src="unsupported"/>',
      'Root.vue': '<script>export default {}</script>',
    },
    (root) => {
      const report = json(root, 0, ['--typescript', 'off', '--diagnostics']);
      expect(report.packages).toEqual([]);
      expect(report.diagnostics?.sourceFilesScanned).toBe(1);
    },
  );
});

it.each([
  vuePlugin.replace('transform()', "transform({exclude:'**/*.vue'})"),
  vuePlugin.replace('transform()', "transform({include:'**/*.jsx'})"),
  vuePlugin.replace('plugins:', "root:'other',plugins:"),
  vuePlugin.replace('transform()', 'other()'),
  vuePlugin.replace('transform()', 'transform(),transform()'),
])('requires an active unrestricted Vue JSX plugin: %s', async (config) => {
  await project(
    {
      'vite.config.js': config,
      'View.vue': '<script lang="jsx">import "inert";</script>',
      'Card.vue': '<script lang="tsx">import "inert"</script>',
    },
    (root) => {
      const report = json(root, 1, ['--typescript', 'off', '--diagnostics']);
      expect(report.findings.missingDependencies).toEqual(['@vitejs/plugin-vue-jsx']);
      expect(report.diagnostics?.sourceFilesScanned).toBe(1);
    },
  );
});

it('keeps template occurrences separate from package findings and source counts', async () => {
  await project(
    {
      'package.json': '{"dependencies":{"element-plus":"1","vue":"3","shown":"1"}}',
      'Only.vue': '<template><ElButton v-focus>{{ ref(1) }}</ElButton></template>',
      'App.vue':
        '<template><el-button @click="useRouter()"/></template><script setup>import "shown";</script>',
    },
    (root) => {
      const report = json(root, 1, ['--typescript', 'off', '--diagnostics']);
      expect(report.findings).toEqual({
        unusedDependencies: ['element-plus', 'vue'],
        unusedDevDependencies: [],
        missingDependencies: [],
      });
      expect(report.diagnostics?.sourceFilesScanned).toBe(1);
      expect(report.packages.find((item) => item.name === 'shown')?.evidence).toMatchObject([
        { file: 'App.vue', reference: 'import' },
      ]);
    },
  );
});

const componentConfig = `import vue from '@vitejs/plugin-vue'
import C from 'unplugin-vue-components/vite'
import {ElementPlusResolver as R} from 'unplugin-vue-components/resolvers'
export default {plugins:[vue(),C({resolvers:[R({importStyle:false})]})]}`;
const componentTools = { '@vitejs/plugin-vue': '5.2.4', 'unplugin-vue-components': '28.7.0' };
const componentProject = {
  'package.json': JSON.stringify({
    dependencies: { 'element-plus': '2.10.4', unrelated: '1' },
    devDependencies: componentTools,
  }),
  'vite.config.ts': componentConfig,
  'App.vue': '<template><ElButton/></template>',
};
const generatedComponents = `/* eslint-disable */
// @ts-nocheck
// Generated by unplugin-vue-components
// Read more: https://github.com/vuejs/core/pull/3399
// biome-ignore lint: disable
export {}

/* prettier-ignore */
declare module 'vue' {
  export interface GlobalComponents {
    ElButton: typeof import('element-plus/es')['ElButton']
    Stale: typeof import('unrelated')['Stale']
  }
}
`;
it('attributes only real unbound Vue tags to the imported resolver in scan and explain', async () => {
  const template = '<template>😺\r\n<ElButton/><el-button/></template>';
  await project(
    {
      ...componentProject,
      'App.vue': template,
      'components.d.ts': generatedComponents,
      'Missing.vue': '<script setup>import "missing-ui"</script>',
    },
    (root) => {
      const scan = json(root, 1, ['--typescript', 'off', '--diagnostics']);
      expect(scan.findings).toEqual({
        unusedDependencies: ['unrelated'],
        unusedDevDependencies: [],
        missingDependencies: ['missing-ui'],
      });
      expect(scan.diagnostics?.sourceFilesScanned).toBe(4);
      const pkg = scan.packages.find((p) => p.name === 'element-plus');
      const configOffset = componentConfig.indexOf('R(');
      expect(pkg?.evidence).toEqual(
        ['ElButton', 'el-button'].map((selector) => ({
          kind: 'framework',
          rule: 'vue.component',
          owner: 'element-plus',
          selector: 'element-plus/es',
          origin: {
            file: 'App.vue',
            selector,
            position: {
              offset: template.indexOf(selector),
              line: 2,
              column: template.indexOf(selector) - template.indexOf('\n'),
            },
          },
          provider: {
            file: 'vite.config.ts',
            selector: 'ElementPlusResolver',
            position: {
              offset: configOffset,
              line: 4,
              column: configOffset - componentConfig.lastIndexOf('\n'),
            },
          },
        })),
      );
      expect(json(root, 0, ['--typescript', 'off', '--explain', 'element-plus']).packages).toEqual([
        pkg,
      ]);
    },
  );
});
it.each([
  componentConfig.replace('R({importStyle:false})', 'R()'),
  componentConfig.replace('resolvers:', 'dirs:[],dts:false,resolvers:'),
])('supports the verified resolver defaults and explicit options in %s', async (config) => {
  await project({ ...componentProject, 'vite.config.ts': config }, (root) => {
    expect(
      json(root, 0, ['--typescript', 'off', '--explain', 'element-plus']).packages[0]?.evidence,
    ).toMatchObject([{ rule: 'vue.component' }]);
  });
});
it.each([
  componentConfig.replace('R({importStyle:false})', 'R(), R()'),
  componentConfig.replace('R({importStyle:false})', 'R({ssr:true})'),
  componentConfig.replace('importStyle:false', 'importStyle:flag'),
  componentConfig.replace('importStyle:false', 'importStyle:true'),
  componentConfig.replace('resolvers:', "include:['other'], resolvers:"),
  componentConfig.replace('ElementPlusResolver', 'OtherResolver'),
  componentConfig.replace('unplugin-vue-components/resolvers', 'other/resolvers'),
  componentConfig.replace('unplugin-vue-components/vite', 'other/vite'),
  componentConfig.replace('vue(),', ''),
  componentConfig.replace('vue(),', 'vue(),C({}),'),
  componentConfig.replace('plugins:', "root:'nested',plugins:"),
])('withholds credit for unproven config %s', async (config) => {
  await project({ ...componentProject, 'vite.config.ts': config }, (root) => {
    expect(
      json(root, 1, ['--typescript', 'off', '--explain', 'element-plus']).packages[0]?.evidence,
    ).toEqual([]);
  });
});
it.each([
  { 'src/components/ElButton.vue': '<template><button/></template>' },
  { 'src/components/ui/el-button/index.vue': '<template><button/></template>' },
  { 'App.vue': '<template><ElButton/></template><script setup>const ElButton = "button"</script>' },
  {
    'App.vue':
      '<template><el-button/></template><script>export default {components:{ElButton: Local}}</script>',
  },
  { 'App.vue': '<template><ElButton/></template><script src="./external.js"/>' },
  {
    'App.vue': '<template><ElInput/><!-- <ElButton/> --></template>',
    'components.d.ts': generatedComponents,
  },
  { 'App.vue': '<template><div v-for="ElButton in items"><ElButton/></div></template>' },
  { 'App.vue': '', 'child/package.json': '{}', 'child/View.vue': componentProject['App.vue'] },
  { 'depvitals.config.json': '{"ignorePaths":["App.vue"]}' },
  { 'depvitals.config.json': '{"ignorePaths":["vite.config.ts"]}' },
  { 'package.json': componentProject['package.json'].replace('28.7.0', '27.0.0') },
  { 'package.json': componentProject['package.json'].replace('2.10.4', '1.0.0') },
])('keeps stale, local, unsupported and excluded components unused (%#)', async (files) => {
  await project({ ...componentProject, ...files }, (root) => {
    const result = json(root, 1, ['--typescript', 'off', '--explain', 'element-plus']);
    expect(result.packages[0]).toMatchObject({ status: 'unused', evidence: [] });
  });
});
it.each([
  ['file', 'src/components/ElButton.vue', 'src/components/ElButton.vue'],
  ['parent directory', 'src/components', 'src/components/ElButton.vue'],
  [
    'nested index',
    'src/components/ui/el-button/index.vue',
    'src/components/ui/el-button/index.vue',
  ],
  ['nested directory', 'src/components/ui', 'src/components/ui/el-button/index.vue'],
  ['source directory', 'src', 'src/components/ElButton.vue'],
])('withholds resolver credit for an excluded local button (%s)', async (_, ignored, file) => {
  await project(
    {
      ...componentProject,
      [file]: '<script>import "hidden-missing"; const broken = \'unfinished</script>',
      'depvitals.config.json': JSON.stringify({ ignorePaths: [ignored] }),
    },
    (root) => {
      const report = json(root, 1, ['--typescript', 'off', '--diagnostics']);
      expect(report.findings).toEqual({
        unusedDependencies: ['element-plus', 'unrelated'],
        unusedDevDependencies: [],
        missingDependencies: [],
      });
      expect(report.packages.find((pkg) => pkg.name === 'element-plus')?.evidence).toEqual([]);
      expect(report.packages.some((pkg) => pkg.name === 'hidden-missing')).toBe(false);
      expect(report.diagnostics?.sourceFilesScanned).toBe(1);
    },
  );
});

it.each([
  ['unrelated file', 'src/components/Other.vue', 'src/components/Other.vue', 2],
  ['nonexistent button', 'src/components/ElButton.vue', 'src/components/Other.vue', 2],
  ['unrelated directory', 'src/components-other', 'src/components-other/ElButton.vue', 2],
])('keeps resolver credit for %s', async (_, ignored, file, count) => {
  await project(
    {
      ...componentProject,
      [file]:
        file === 'src/components/Other.vue' && ignored !== file
          ? '<template><button/></template>'
          : '<script>import "hidden-missing"; const broken = \'unfinished</script>',
      'depvitals.config.json': JSON.stringify({ ignorePaths: [ignored] }),
    },
    (root) => {
      const report = json(root, 1, ['--typescript', 'off', '--diagnostics']);
      expect(report.findings).toEqual({
        unusedDependencies: ['unrelated'],
        unusedDevDependencies: [],
        missingDependencies: [],
      });
      expect(report.packages.find((pkg) => pkg.name === 'element-plus')?.evidence).toMatchObject([
        { kind: 'framework', rule: 'vue.component' },
      ]);
      expect(report.diagnostics?.sourceFilesScanned).toBe(count);
    },
  );
});

it.each([
  ['file', 'src/components/ElButton.vue', 'file', false],
  ['nested directory', 'src/components/ui', 'junction', false],
  ['component directory', 'src/components', 'junction', false],
  ['unrelated file', 'src/components/Other.vue', 'file', true],
] as const)(
  'accounts for a skipped %s link without reading its target',
  async (_, path, type, credited) => {
    await project(componentProject, async (root, scratch) => {
      const outside = join(scratch, 'outside');
      await mkdir(outside);
      const target = join(outside, 'ElButton.vue');
      await writeFile(
        target,
        '<script>import "outside-missing"; const broken = \'unfinished</script>',
      );
      const link = join(root, path);
      await mkdir(dirname(link), { recursive: true });
      await symlink(type === 'file' ? target : outside, link, type);

      const report = json(root, 1, ['--typescript', 'off', '--diagnostics']);
      expect(report.findings).toEqual({
        unusedDependencies: credited ? ['unrelated'] : ['element-plus', 'unrelated'],
        unusedDevDependencies: [],
        missingDependencies: [],
      });
      const evidence = report.packages.find((pkg) => pkg.name === 'element-plus')?.evidence;
      if (credited) expect(evidence).toMatchObject([{ kind: 'framework', rule: 'vue.component' }]);
      else expect(evidence).toEqual([]);
      expect(report.diagnostics?.sourceFilesScanned).toBe(credited ? 2 : 1);
      expect(await readFile(target, 'utf8')).toContain('outside-missing');
    });
  },
);

it('bypasses excluded local buttons when component dirs is empty', async () => {
  await project(
    {
      ...componentProject,
      'vite.config.ts': componentConfig.replace('resolvers:', 'dirs:[],resolvers:'),
      'src/components/ElButton.vue':
        '<script>import "hidden-missing"; const broken = \'unfinished</script>',
      'depvitals.config.json': '{"ignorePaths":["src/components"]}',
    },
    (root) => {
      const report = json(root, 1, ['--typescript', 'off', '--diagnostics']);
      expect(report.findings).toEqual({
        unusedDependencies: ['unrelated'],
        unusedDevDependencies: [],
        missingDependencies: [],
      });
      expect(report.packages.find((pkg) => pkg.name === 'element-plus')?.evidence).toMatchObject([
        { kind: 'framework', rule: 'vue.component' },
      ]);
      expect(report.diagnostics?.sourceFilesScanned).toBe(2);
    },
  );
});
it('preserves authored declaration imports even in components.d.ts', async () => {
  await project(
    {
      ...componentProject,
      'App.vue': '',
      'components.d.ts':
        "declare module 'vue' { export interface GlobalComponents { MyButton: typeof import('element-plus/es')['ElButton'] } }",
    },
    (root) => {
      expect(
        json(root, 0, ['--typescript', 'off', '--explain', 'element-plus']).packages[0]?.evidence,
      ).toMatchObject([{ kind: 'source', file: 'components.d.ts' }]);
    },
  );
});
it('never creates a missing finding from implicit imports or generated registrations', async () => {
  await project(
    {
      ...componentProject,
      'package.json': JSON.stringify({ devDependencies: componentTools }),
      'components.d.ts': generatedComponents,
    },
    (root) => {
      const result = json(root, 0, ['--typescript', 'off']);
      expect(result.packages.map((p) => p.name)).toEqual(Object.keys(componentTools));
    },
  );
});

const apiVersions = {
  vue: '3.5.17',
  'vue-router': '4.5.1',
  pinia: '3.0.3',
};
const apiManifest = JSON.stringify({
  dependencies: apiVersions,
  devDependencies: { ...componentTools, 'unplugin-auto-import': '19.3.0' },
});
const presetList = "['vue','vue-router','pinia']";
const apiConfig = `import vue from '@vitejs/plugin-vue'
import Components from 'unplugin-vue-components/vite'
import {ElementPlusResolver} from 'unplugin-vue-components/resolvers'
import AutoImport from 'unplugin-auto-import/vite'
export default {plugins:[vue(),Components({resolvers:[ElementPlusResolver({importStyle:false})]}),AutoImport({imports:${presetList}})]}
`;
const apiApp = `<template><ElButton @click="count++">{{ count }}</ElButton></template>
<script setup lang="ts">
const count = ref(0)
const router = useRouter()
const store = defineStore('test', {})
</script>
<style>@import "element-plus/dist/index.css";</style>
`;
const allApis = ['pinia', 'vue', 'vue-router'];

function apiFacts(report: JsonReportV5): unknown[] {
  return report.packages.flatMap((pkg) =>
    pkg.evidence.filter((fact) => fact.kind === 'framework' && fact.rule === 'vue.api'),
  );
}

it('attributes the frozen preset occurrences with real source and config positions', async () => {
  await project(
    {
      'package.json': apiManifest.replace(
        '"dependencies":{',
        '"dependencies":{"element-plus":"2.10.4","unrelated":"1",',
      ),
      'vite.config.ts': apiConfig,
      'App.vue': apiApp,
    },
    (root) => {
      const report = json(root, 1, ['--typescript', 'off', '--diagnostics']);
      expect(report.findings.unusedDependencies).toEqual(['unrelated']);
      expect(report.findings.missingDependencies).toEqual([]);
      expect(report.diagnostics?.sourceFilesScanned).toBe(2);
      expect(report.packages.find((pkg) => pkg.name === 'element-plus')?.evidence).toContainEqual(
        expect.objectContaining({ kind: 'framework', rule: 'vue.component' }),
      );
      const expected = [
        ['pinia', 'defineStore', 158, 5, 15, 350, 139],
        ['vue', 'ref', 110, 3, 15, 331, 120],
        ['vue-router', 'useRouter', 132, 4, 16, 337, 126],
      ].map(([owner, selector, offset, line, column, configOffset, configColumn]) => ({
        kind: 'framework',
        rule: 'vue.api',
        owner,
        selector,
        origin: { file: 'App.vue', selector, position: { offset, line, column } },
        provider: {
          file: 'vite.config.ts',
          selector: owner,
          position: { offset: configOffset, line: 5, column: configColumn },
        },
      }));
      expect(apiFacts(report)).toEqual(expected);
      expect(apiFacts(json(root, 0, ['--typescript', 'off', '--explain', 'vue']))).toEqual([
        expected[1],
      ]);
    },
  );
});

it('records the spelling and UTF-16 offset of an explicit API alias and the actual provider key', async () => {
  const config = apiConfig.replace(presetList, "[/* 😺 */ {'vue': ['ref',['ref','box']]}]");
  const app = '/* 😺 */ const foo = box(1); const x = { ref }; const y = foo.ref;';
  await project(
    { 'package.json': apiManifest, 'vite.config.ts': config, 'App.ts': app },
    (root) => {
      const report = json(root, 1, ['--typescript', 'off']);
      const offset = config.indexOf("'vue'");
      expect(report.findings.unusedDependencies).toEqual(['pinia', 'vue-router']);
      expect(apiFacts(report)).toEqual([
        {
          kind: 'framework',
          rule: 'vue.api',
          owner: 'vue',
          selector: 'ref',
          origin: {
            file: 'App.ts',
            selector: 'box',
            position: { offset: 21, line: 1, column: 22 },
          },
          provider: {
            file: 'vite.config.ts',
            selector: 'vue',
            position: { offset, line: 5, column: offset - config.lastIndexOf('\n', offset) },
          },
        },
        {
          kind: 'framework',
          rule: 'vue.api',
          owner: 'vue',
          selector: 'ref',
          origin: {
            file: 'App.ts',
            selector: 'ref',
            position: { offset: 41, line: 1, column: 42 },
          },
          provider: {
            file: 'vite.config.ts',
            selector: 'vue',
            position: { offset, line: 5, column: offset - config.lastIndexOf('\n', offset) },
          },
        },
      ]);
    },
  );
});

it('joins actual template bindings and component evidence independently', async () => {
  const source = `<template>
<ElButton @click="useRouter()">{{ ref(0) }}</ElButton>
<div v-for="ref in items">{{ ref() }}{{ obj.ref() }}</div>
<template #default="{useRouter}">{{useRouter()}}</template>
</template>
<script setup>
/* unplugin-vue-components disabled */
const store = defineStore('demo', {})
</script>`;
  await project(
    {
      'package.json': apiManifest.replace(
        '"dependencies":{',
        '"dependencies":{"element-plus":"2.10.4",',
      ),
      'vite.config.ts': apiConfig.replace('imports:', 'vueTemplate:true,imports:'),
      'App.vue': source,
    },
    (root) => {
      const report = json(root, 1, ['--typescript', 'off', '--diagnostics']);
      expect(report.findings.unusedDependencies).toEqual(['element-plus']);
      expect(apiFacts(report)).toMatchObject([
        { owner: 'pinia', origin: { selector: 'defineStore' } },
        {
          owner: 'vue',
          origin: { selector: 'ref', position: { offset: source.indexOf('ref(0)') } },
        },
        {
          owner: 'vue-router',
          origin: { selector: 'useRouter', position: { offset: source.indexOf('useRouter()') } },
        },
      ]);
      expect(report.diagnostics?.sourceFilesScanned).toBe(2);
    },
  );
});

it('counts a template-only API occurrence exactly once and requires the literal template option', async () => {
  const app = '<template><button @click="useRouter()"/></template>';
  for (const enabled of [false, true]) {
    await project(
      {
        'package.json': apiManifest,
        'vite.config.ts': apiConfig.replace('imports:', `vueTemplate:${String(enabled)},imports:`),
        'App.vue': app,
      },
      (root) => {
        const report = json(root, 1, ['--typescript', 'off', '--diagnostics']);
        expect(report.diagnostics?.sourceFilesScanned).toBe(enabled ? 2 : 1);
        expect(apiFacts(report)).toHaveLength(enabled ? 1 : 0);
      },
    );
  }
});

it.each([
  "/* ref(0) */ const message = 'useRouter()'; const pattern = /defineStore/;",
  'const obj = { ref: 1, useRouter() {}, get defineStore() {return null} }; obj.ref; obj?.useRouter;',
  'type Ref = typeof ref; type Fn<T extends useRouter> = T; interface Types { x: defineStore }',
  'const value: typeof ref = 1; const other = value as useRouter; const x = send<defineStore>(other);',
  'function ref() { return ref() }; const a = function useRouter() { return useRouter() }; const b = (defineStore) => defineStore();',
  'function use({ref}, [useRouter], ...[defineStore]) {ref();useRouter();defineStore();}',
  '{ const { local: ref } = object; ref(); } { let [useRouter] = []; useRouter(); } function f(){ if(x){var defineStore = x} defineStore() }',
  'for (const ref of items) { ref() } try {} catch (useRouter) { useRouter() } class Store { defineStore = 1; }',
  'import local, { value as ref } from "elsewhere"; import * as useRouter from "elsewhere"; import type { defineStore } from "elsewhere"; ref(); useRouter();',
])('rules out local and non-value spellings (%#)', async (source) => {
  await project(
    {
      'package.json': apiManifest.replace('"dependencies":{', '"dependencies":{"elsewhere":"1",'),
      'vite.config.ts': apiConfig,
      'App.ts': source,
    },
    (root) => {
      const report = json(root, 1, ['--typescript', 'off']);
      expect(apiFacts(report)).toEqual([]);
      expect(report.findings.unusedDependencies).toEqual(expect.arrayContaining(allApis));
    },
  );
});

it('keeps free reads after nested shadowing and preserves explicit imports', async () => {
  const normal = 'const defineStore = (id) => id; import { ref as local } from "vue";';
  const setup = `defineStore(); [1].map((ref) => ref(1)); const box = ref(2);
{ let useRouter = () => null; useRouter(); } const router = useRouter();
import "missing-demo";`;
  await project(
    {
      'package.json': apiManifest,
      'vite.config.ts': apiConfig,
      'App.vue': `<script>${normal}</script><script setup>${setup}</script>`,
    },
    (root) => {
      const report = json(root, 1, ['--typescript', 'off']);
      expect(report.findings.missingDependencies).toEqual(['missing-demo']);
      expect(report.findings.unusedDependencies).toEqual(['pinia']);
      expect(apiFacts(report)).toMatchObject([{ owner: 'vue' }, { owner: 'vue-router' }]);
      expect(report.packages.find((pkg) => pkg.name === 'vue')?.evidence).toMatchObject([
        { kind: 'source', specifier: 'vue' },
        { kind: 'framework', rule: 'vue.api' },
      ]);
    },
  );
});

it.each(['App.js', 'App.ts', 'App.jsx', 'App.tsx'])(
  'models the default standalone transform for %s',
  async (file) => {
    await project(
      {
        'package.json': apiManifest,
        'vite.config.ts': apiConfig,
        [file]: 'const router = useRouter();',
      },
      (root) => {
        expect(apiFacts(json(root, 1, ['--typescript', 'off']))).toMatchObject([
          { owner: 'vue-router', origin: { file } },
        ]);
      },
    );
  },
);

it('uses the existing SFC TSX gate and skips nested ownership and ignored inputs', async () => {
  const config = apiConfig
    .replace('import vue', "import jsx from '@vitejs/plugin-vue-jsx'\nimport vue")
    .replace('vue(),', 'vue(),jsx(),');
  await project(
    {
      'package.json': apiManifest.replace(
        '"devDependencies":{',
        '"devDependencies":{"@vitejs/plugin-vue-jsx":"4.2.0",',
      ),
      'vite.config.ts': config,
      'App.vue':
        '<script setup lang="tsx">const v = <div title="useRouter()">{ref(1)}</div></script>',
      'tool.mjs': 'defineStore();',
      'tool.mts': 'defineStore();',
      'tool.cjs': 'defineStore();',
      'tool.cts': 'defineStore();',
      'ignored.ts': 'useRouter();',
      'child/package.json': '{}',
      'child/child.ts': 'useRouter();',
      'child/Child.vue': '<script>useRouter();</script>',
      'depvitals.config.json': '{"ignorePaths":["ignored.ts"]}',
    },
    (root) => {
      expect(apiFacts(json(root, 1, ['--typescript', 'off']))).toMatchObject([
        { owner: 'vue', origin: { file: 'App.vue' } },
      ]);
    },
  );
});

it.each([
  apiConfig.replace('unplugin-auto-import/vite', 'unplugin-auto-import'),
  apiConfig.replace('AutoImport({', '({'),
  apiConfig.replace('imports:', "include:['src/**'],imports:"),
  apiConfig.replace('imports:', "ignore:['ref'],imports:"),
  apiConfig.replace('imports:', "dirs:['src'],imports:"),
  apiConfig.replace(presetList, 'getProviders()'),
  apiConfig.replace(presetList, "['vue','unknown']"),
  apiConfig.replace('AutoImport({', 'AutoImport({}),AutoImport({'),
  apiConfig.replace('plugins:', "root:'child',plugins:"),
  apiConfig.replace('plugins:', "resolve:{alias:{vue:'./shim.ts'}},plugins:"),
])('drops competing or unsupported API configurations (%#)', async (config) => {
  await project(
    {
      'package.json': apiManifest,
      'vite.config.ts': config,
      'App.vue': '<script setup>const x = ref(0)</script>',
    },
    (root) => {
      expect(apiFacts(json(root, 1, ['--typescript', 'off']))).toEqual([]);
    },
  );
});

it('isolates an ambiguous local spelling without discarding independent providers', async () => {
  await project(
    {
      'package.json': apiManifest,
      'vite.config.ts': apiConfig.replace(
        presetList,
        "['vue',{vue:[['ref','watch']],pinia:[['defineStore','ref']]},'vue-router']",
      ),
      'App.ts': 'watch(); ref(); useRouter();',
    },
    (root) => {
      expect(apiFacts(json(root, 1, ['--typescript', 'off']))).toMatchObject([
        { owner: 'vue-router' },
      ]);
    },
  );
});

it.each([
  { 'package.json': apiManifest.replace('19.3.0', '^19.3.0') },
  { 'package.json': apiManifest.replace('19.3.0', '20.0.0') },
  { 'package.json': apiManifest.replace('"vue":"3.5.17",', '') },
  { 'depvitals.config.json': '{"ignorePaths":["vite.config.ts"]}' },
  { 'vite.config.mjs': 'export default {}' },
])(
  'requires the verified plugin, a unique visible config and declared owner (%#)',
  async (override) => {
    await project(
      {
        'package.json': apiManifest,
        'vite.config.ts': apiConfig,
        'App.ts': 'ref(); import "direct-missing";',
        ...override,
      },
      (root) => {
        const report = json(root, 1, ['--typescript', 'off']);
        expect(apiFacts(report)).toEqual([]);
        expect(report.findings.missingDependencies).toEqual(
          expect.arrayContaining(['direct-missing']),
        );
        expect(report.findings.missingDependencies).not.toContain('vue');
      },
    );
  },
);

const generatedApis = `/* eslint-disable */
/* prettier-ignore */
// @ts-nocheck
// noinspection JSUnusedGlobalSymbols
// Generated by unplugin-auto-import
// biome-ignore lint: disable
export {}
declare global {
  const computed: typeof import('vue')['computed']
  const defineStore: typeof import('pinia')['defineStore']
  const useRoute: typeof import('vue-router')['useRoute']
  const useRouter: typeof import('vue-router')['useRouter']
}
// for type re-export
declare global {
  // @ts-ignore
  export type { Ref } from 'vue'
  import('vue')
}

// for vue template auto import
import { UnwrapRef } from 'vue'
declare module 'vue' {
  interface GlobalComponents {}
  interface ComponentCustomProperties {
    readonly useRouter: UnwrapRef<typeof import('vue-router')['useRouter']>
  }
}
`;

it('requires empty Vue plugin options for SFC scripts and templates while keeping standalone files eligible', async () => {
  await project(
    {
      'package.json': apiManifest,
      'vite.config.ts': apiConfig
        .replace('vue(),', 'vue({customElement:true}),')
        .replace('imports:', 'vueTemplate:true,imports:'),
      'App.vue': '<template>{{useRouter()}}</template><script setup>defineStore("x", {})</script>',
      'App.ts': 'const count = ref(0);',
    },
    (root) => {
      const report = json(root, 1, ['--typescript', 'off']);
      expect(report.findings.unusedDependencies).toEqual(['pinia', 'vue-router']);
      expect(apiFacts(report)).toMatchObject([{ owner: 'vue', origin: { file: 'App.ts' } }]);
    },
  );
});

it.each(["root:'child',", "resolve:{alias:{vue:'./shim.ts'}},", 'esbuild:{jsx:"preserve"},'])(
  'disables standalone API attribution with top-level Vite setting %s',
  async (setting) => {
    await project(
      {
        'package.json': apiManifest,
        'vite.config.ts': apiConfig.replace('plugins:', setting + 'plugins:'),
        'App.ts': 'const count = ref(0); const router = useRouter();',
      },
      (root) => {
        const report = json(root, 1, ['--typescript', 'off']);
        expect(report.findings.unusedDependencies).toEqual(allApis);
        expect(apiFacts(report)).toEqual([]);
        for (const name of allApis) {
          expect(report.packages.find((pkg) => pkg.name === name)?.evidence).toEqual([]);
        }
      },
    );
  },
);

it.each([
  [presetList, 'const a = computed(() => 1); const b = useRoute();'],
  ["['vue','vue-router','@vueuse/core']", 'const a = ref(1); const b = useRouter();'],
])(
  'ignores generated declarations when API names or presets cannot be verified (%s)',
  async (presets, source) => {
    await project(
      {
        'package.json': apiManifest.replace(
          '"dependencies":{',
          '"dependencies":{"authored-pkg":"1",',
        ),
        'vite.config.ts': apiConfig.replace(presetList, presets),
        'App.ts': source,
        'auto-imports.d.ts': generatedApis,
        'types/authored.d.ts':
          "import type { Authored } from 'authored-pkg'; export type { Authored };",
      },
      (root) => {
        const report = json(root, 1, ['--typescript', 'off']);
        expect(report.findings.unusedDependencies).toEqual(allApis);
        expect(report.findings.missingDependencies).toEqual([]);
        expect(apiFacts(report)).toEqual([]);
        for (const name of allApis) {
          expect(report.packages.find((pkg) => pkg.name === name)?.evidence).toEqual([]);
        }
        expect(report.packages.find((pkg) => pkg.name === 'authored-pkg')?.evidence).toMatchObject([
          { kind: 'source', file: 'types/authored.d.ts', specifier: 'authored-pkg' },
        ]);
      },
    );
  },
);

it('ignores generated API declaration metadata and preserves an authored file at the default path', async () => {
  for (const generated of [true, false]) {
    await project(
      {
        'package.json': apiManifest,
        'vite.config.ts': apiConfig,
        'auto-imports.d.ts': generated
          ? generatedApis
          : "declare const stale: typeof import('vue')['computed']",
        'Authored.d.ts': generatedApis + "\nimport type { Demo } from 'missing-types';",
      },
      (root) => {
        const report = json(root, 1, ['--typescript', 'off']);
        expect(apiFacts(report)).toEqual([]);
        expect(report.findings.missingDependencies).toContain('missing-types');
        const evidence = report.packages.find((pkg) => pkg.name === 'vue')?.evidence ?? [];
        expect(
          evidence.some((fact) => fact.kind === 'source' && fact.file === 'auto-imports.d.ts'),
        ).toBe(!generated);
      },
    );
  }
});

it.each(['@unimport-disable', '@imports-disable'])(
  'honors %s without disabling explicit imports or component evidence',
  async (marker) => {
    await project(
      {
        'package.json': apiManifest.replace(
          '"dependencies":{',
          '"dependencies":{"element-plus":"2.10.4",',
        ),
        'vite.config.ts': apiConfig.replace('imports:', 'vueTemplate:true,imports:'),
        'App.vue': `<template><ElButton @click="useRouter()"/></template>
<script setup>/* ${marker} */ const x = ref(0); import 'explicit-missing';</script>`,
        'util.js': `const marker = '${marker}'; export const store = defineStore('x', {});`,
      },
      (root) => {
        const report = json(root, 1, ['--typescript', 'off']);
        expect(apiFacts(report)).toEqual([]);
        expect(report.findings.unusedDependencies).toEqual(allApis);
        expect(report.findings.missingDependencies).toEqual(['explicit-missing']);
        expect(report.packages.find((pkg) => pkg.name === 'element-plus')?.evidence).toMatchObject([
          { kind: 'framework', rule: 'vue.component' },
        ]);
      },
    );
  },
);

it('retains component evidence when two literal API plugin calls compete', async () => {
  await project(
    {
      'package.json': apiManifest.replace(
        '"dependencies":{',
        '"dependencies":{"element-plus":"2.10.4",',
      ),
      'vite.config.ts': apiConfig.replace('AutoImport({', 'AutoImport({}),AutoImport({'),
      'App.vue': apiApp,
    },
    (root) => {
      const report = json(root, 1, ['--typescript', 'off']);
      expect(apiFacts(report)).toEqual([]);
      expect(report.packages.find((pkg) => pkg.name === 'element-plus')?.evidence).toContainEqual(
        expect.objectContaining({ kind: 'framework', rule: 'vue.component' }),
      );
    },
  );
});

it('models stripped TypeScript comments and surviving marker text', async () => {
  await project(
    {
      'package.json': apiManifest,
      'vite.config.ts': apiConfig.replace('imports:', 'vueTemplate:true,imports:'),
      'App.vue': `<template>{{useRouter()}}</template>
<script setup lang="ts">/* @imports-disable */ const x = ref(0);</script>`,
      'comment.ts': '// @unimport-disable\nexport const r = ref(1);',
      'alias.ts': 'type Marker = "@imports-disable"; export const r = ref(2);',
      'annotation.ts': 'export const r: "@imports-disable" = ref(3);',
      'interface.ts':
        'interface Opts { marker: "@imports-disable"; field: import("vue").Ref } export const r = ref(4);',
      'template-type.ts': 'type Marker = `@imports-disable`; export const r = ref(5);',
      'generic.ts': 'visit<"@imports-disable">(1); export const r = ref(6);',
      'comment-type.tsx':
        'export const node = <Comp</* @imports-disable */ Array</* @unimport-disable */ string>> value={ref(7)} />;',
      'generic-type.tsx': 'export const node = <Comp<"@imports-disable"> value={ref(8)} />;',
      'runtime-template.ts':
        'export const marker = `@imports-disable`; defineStore("template", {});',
      'runtime-comparison.ts':
        'export const marker = a < "@imports-disable" > !b; defineStore("comparison", {});',
      'string.ts':
        'export const marker = "@unimport-disable"; export const x = defineStore("test", {});',
      'legal.ts': '/*! @imports-disable */ export const x = defineStore("legal", {});',
      'attribute.tsx':
        'export const node = <div title="@imports-disable">{defineStore("tsx", {})}</div>;',
    },
    (root) => {
      const report = json(root, 1, ['--typescript', 'off']);
      expect(report.findings.unusedDependencies).toEqual(['pinia']);
      expect(apiFacts(report)).toMatchObject([
        { owner: 'vue', origin: { file: 'App.vue' } },
        { owner: 'vue', origin: { file: 'alias.ts' } },
        { owner: 'vue', origin: { file: 'annotation.ts' } },
        { owner: 'vue', origin: { file: 'comment-type.tsx' } },
        { owner: 'vue', origin: { file: 'comment.ts' } },
        { owner: 'vue', origin: { file: 'generic-type.tsx' } },
        { owner: 'vue', origin: { file: 'generic.ts' } },
        { owner: 'vue', origin: { file: 'interface.ts' } },
        { owner: 'vue', origin: { file: 'template-type.ts' } },
        { owner: 'vue-router', origin: { file: 'App.vue' } },
      ]);
      expect(report.packages.find((pkg) => pkg.name === 'vue')?.evidence).toContainEqual(
        expect.objectContaining({ kind: 'source', file: 'interface.ts', specifier: 'vue' }),
      );
    },
  );
});

it('replays TypeScript marker erasure, decimal comparisons, loop scopes and emitted declarations', async () => {
  const sources = {
    'ambient.ts':
      'declare namespace N { const item: typeof ref; } namespace T { export type V = typeof ref; }',
    'comparison.ts': 'export const item = a < ref > .5;',
    'decimal-marker.ts': 'const marker = a < "@imports-disable" > .5; ref(0);',
    'enum.ts': 'enum E { useRouter, Count = ref(1).value }; useRouter(2);',
    'escaped.ts': String.raw`const marker = "\x40imports-disable"; ref(0); import { h } from "vue";`,
    'escaped.tsx': String.raw`export const node = <div title={"@unimport-disabl\u{65}"}>{ref(0)}</div>;`,
    'escaped.js': String.raw`const marker = "\x40imports-disable"; ref(0);`,
    'loop.ts': 'for (const ref of values) consume(ref); ref(3);',
    'merged-enum.ts': 'enum Shared { ref = 1 } enum Shared { Count = ref }',
    'namespace.ts':
      'namespace N { export const count = ref(4); var useRouter; useRouter(0); } useRouter(5);',
  };
  await project(
    {
      'package.json': apiManifest,
      'vite.config.ts': apiConfig,
      ...sources,
    },
    (root) => {
      const report = json(root, 1, ['--typescript', 'off', '--diagnostics']);
      expect(report.findings.unusedDependencies).toEqual(['pinia']);
      expect(report.diagnostics?.sourceFilesScanned).toBe(Object.keys(sources).length + 1);
      expect(apiFacts(report)).toMatchObject([
        {
          owner: 'vue',
          origin: {
            file: 'comparison.ts',
            selector: 'ref',
            position: { offset: sources['comparison.ts'].indexOf('ref') },
          },
        },
        {
          owner: 'vue',
          origin: {
            file: 'enum.ts',
            selector: 'ref',
            position: { offset: sources['enum.ts'].indexOf('ref(1)') },
          },
        },
        {
          owner: 'vue',
          origin: {
            file: 'escaped.js',
            selector: 'ref',
            position: { offset: sources['escaped.js'].indexOf('ref(0)') },
          },
        },
        {
          owner: 'vue',
          origin: {
            file: 'loop.ts',
            selector: 'ref',
            position: { offset: sources['loop.ts'].indexOf('ref(3)') },
          },
        },
        {
          owner: 'vue',
          origin: {
            file: 'namespace.ts',
            selector: 'ref',
            position: { offset: sources['namespace.ts'].indexOf('ref(4)') },
          },
        },
        {
          owner: 'vue-router',
          origin: {
            file: 'enum.ts',
            selector: 'useRouter',
            position: { offset: sources['enum.ts'].indexOf('useRouter(2)') },
          },
        },
        {
          owner: 'vue-router',
          origin: {
            file: 'namespace.ts',
            selector: 'useRouter',
            position: { offset: sources['namespace.ts'].indexOf('useRouter(5)') },
          },
        },
      ]);
      expect(report.packages.find((pkg) => pkg.name === 'vue')?.evidence).toContainEqual(
        expect.objectContaining({ kind: 'source', file: 'escaped.ts', specifier: 'vue' }),
      );
    },
  );
});

it.each([
  ['6.3.5', '5.2.4', '', []],
  ['^7.0.0', '5.2.4', '', []],
  ['8', '6.0.8', '', ['App.ts', 'App.vue']],
  ['~8.3.2', '5.2.4', '', ['App.ts']],
  ['^8.3.2', '^6.0.8', '', ['App.ts', 'App.vue']],
  ['8.3.2', '~6.0.8', '', ['App.ts', 'App.vue']],
  ['^7 || ^8', '6.0.8', '', []],
  ['8.3.2', '6.0.8', 'oxc:false,', []],
] as const)(
  'resolves merged TypeScript namespaces with Vite %s and Vue plugin %s',
  async (vite, vuePlugin, options, expected) => {
    const script = [
      'namespace N { export const ref = makeRef; }',
      'namespace N { export const x = ref(0); }',
      'namespace Other { export const y = useRouter(); }',
    ].join('\n');
    await project(
      {
        'package.json': JSON.stringify({
          dependencies: apiVersions,
          devDependencies: {
            ...componentTools,
            '@vitejs/plugin-vue': vuePlugin,
            'unplugin-auto-import': '19.3.0',
            vite,
          },
        }),
        'vite.config.ts': apiConfig.replace('plugins:', options + 'plugins:'),
        'App.ts': script,
        'App.vue': `<script lang="ts">${script}\nexport default {};</script>`,
      },
      (root) => {
        const report = json(root, 1, ['--typescript', 'off']);
        expect(report.findings.unusedDependencies.includes('vue')).toBe(expected.length === 0);
        expect(apiFacts(report)).toMatchObject([
          ...expected.map((file) => ({ owner: 'vue', origin: { file, selector: 'ref' } })),
          ...['App.ts', 'App.vue'].map((file) => ({
            owner: 'vue-router',
            origin: { file, selector: 'useRouter' },
          })),
        ]);
      },
    );
  },
);

it('keeps escaped TSX strings raw when the selected Vue JSX plugin performs preprocessing', async () => {
  await project(
    {
      'package.json': apiManifest.replace(
        '"devDependencies":{',
        '"devDependencies":{"@vitejs/plugin-vue-jsx":"4.2.0",',
      ),
      'vite.config.ts': apiConfig
        .replace('import vue', "import jsx from '@vitejs/plugin-vue-jsx'\nimport vue")
        .replace('vue(),', 'vue(),jsx(),'),
      'App.tsx': String.raw`export const node = <div title={"\x40imports-disable"}>{ref(0)}</div>;`,
      'App.vue': String.raw`<script setup lang="tsx">const node = <div title={"\x40imports-disable"}>{ref(1)}</div>;</script>`,
    },
    (root) => {
      expect(apiFacts(json(root, 1, ['--typescript', 'off']))).toMatchObject([
        { owner: 'vue', origin: { file: 'App.tsx', selector: 'ref' } },
        { owner: 'vue', origin: { file: 'App.vue', selector: 'ref' } },
      ]);
    },
  );
});

it('respects explicit imports hoisted from setup into the normal Vue script scope', async () => {
  await project(
    {
      'package.json': apiManifest,
      'vite.config.ts': apiConfig,
      'App.vue': `<script>export const item = ref(0)</script>
<script setup>import { h as ref } from 'vue'; const router = useRouter();</script>`,
    },
    (root) => {
      const report = json(root, 1, ['--typescript', 'off']);
      expect(apiFacts(report)).toMatchObject([{ owner: 'vue-router' }]);
      expect(report.packages.find((pkg) => pkg.name === 'vue')?.evidence).toMatchObject([
        { kind: 'source', specifier: 'vue' },
      ]);
    },
  );
});
