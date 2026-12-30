import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect, vi } from 'vitest';
import * as policy from '../src/config/readProjectConfig.js';
import { runCli } from '../src/cli/runCli.js';

async function scan(files: Record<string, string>, args: string[] = []): Promise<unknown> {
  const root = await mkdtemp(join(tmpdir(), 'depvitals-tooling-'));
  try {
    for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
    const result = await runCli(['--format', 'json', ...args], { cwd: root, version: '0.8.6' });
    expect(result.stderr).toBe('');
    return JSON.parse(result.stdout) as unknown;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const manifest = JSON.stringify({
  dependencies: { primevue: '3.25.0', 'chart.js': '4' },
  devDependencies: {
    eslint: '8',
    'eslint-config-google': '1',
    'eslint-plugin-vue': '9',
    vite: '4',
    sass: '1',
    'vite-plugin-mkcert': '1',
    '@vitejs/plugin-basic-ssl': '1',
  },
  scripts: { build: 'vite build' },
});
const project = {
  'package.json': manifest,
  '.eslintrc.cjs':
    "module.exports = {env:{browser:true,},extends:['plugin:vue/vue3-essential','google'],plugins:['vue'],};",
  'vite.config.js':
    "import basicSsl from '@vitejs/plugin-basic-ssl';export default {plugins:[basicSsl()]};",
  'App.vue':
    "<script setup>\nimport Chart from 'primevue/chart';\n/** @type {import('chart.js').ChartData} */\nimport 'tui-color-picker/dist/tui-color-picker.css';\n</script>\n<style lang='scss'>$red:red;</style>",
};
it('credits the Vue build and retains direct CSS findings', async () => {
  expect(await scan(project)).toMatchObject({
    findings: {
      unusedDependencies: [],
      unusedDevDependencies: ['vite-plugin-mkcert'],
      missingDependencies: ['tui-color-picker'],
    },
  });
  expect(await scan(project, ['--explain', 'chart.js'])).toMatchObject({
    packages: [
      {
        evidence: [
          { reference: 'jsdoc-import', position: { line: 3, column: 19 } },
          { detector: 'primevue', value: 'primevue/chart' },
        ],
      },
    ],
  });
});
it('recognizes simple YAML lists and respects flat config precedence', async () => {
  const files = {
    'package.json': manifest,
    '.eslintrc.yml': "extends:\n  - google\nplugins: ['vue']",
  };
  expect(await scan(files, ['--explain', 'eslint-plugin-vue'])).toMatchObject({
    packages: [{ evidence: [{ file: '.eslintrc.yml', pointer: '/plugins/0' }] }],
  });
  expect(
    await scan({ ...files, 'eslint.config.js': 'export default []' }, [
      '--explain',
      'eslint-plugin-vue',
    ]),
  ).toMatchObject({ packages: [{ evidence: [] }] });
});
it('ignores inert text and dynamic config and recognizes standalone style blocks', async () => {
  const files = {
    'package.json': manifest,
    'main.js': "const text=\"/** @type {import('fake').X} */\"; /* import('ignored') */",
    '.eslintrc.js': "module.exports = getConfig({plugins:['vue']});",
    'View.vue':
      "<!-- <style lang='less'>ignored</style> --><style lang='scss'>.test{color:red}</style>",
  };
  expect(await scan(files)).toMatchObject({
    findings: {
      unusedDependencies: ['chart.js', 'primevue'],
      unusedDevDependencies: [
        '@vitejs/plugin-basic-ssl',
        'eslint',
        'eslint-config-google',
        'eslint-plugin-vue',
        'vite-plugin-mkcert',
      ],
      missingDependencies: [],
    },
  });
});
it.each([
  ['scss', 'sass'],
  ['sass', 'sass-embedded'],
  ['less', 'less'],
  ['styl', 'stylus'],
])('recognizes %s imports', async (ext, name) => {
  expect(
    await scan(
      {
        'package.json': JSON.stringify({ devDependencies: { vite: '4', [name]: '1' } }),
        'entry.js': "import './theme." + ext + "';",
      },
      ['--explain', name],
    ),
  ).toMatchObject({ packages: [{ evidence: [{ detector: 'style', value: ext }] }] });
});

it('reselects manifest configuration when a discovered legacy file disappears', async () => {
  const original = policy.readProjectConfigSnapshot;
  const spy = vi.spyOn(policy, 'readProjectConfigSnapshot').mockImplementationOnce(async (root) => {
    const snapshot = await original(root);
    await rm(join(root, '.eslintrc.cjs'));
    return snapshot;
  });
  try {
    const files = {
      'package.json': JSON.stringify({
        eslintConfig: { extends: 'google' },
        devDependencies: { 'eslint-config-google': '1' },
      }),
      '.eslintrc.cjs': 'module.exports={};',
    };
    expect(await scan(files, ['--explain', 'eslint-config-google'])).toMatchObject({
      packages: [{ evidence: [{ file: 'package.json', pointer: '/eslintConfig/extends' }] }],
    });
  } finally {
    spy.mockRestore();
  }
});

it.each(["'use strict';", "'first';\n'use strict'\n"])(
  'accepts directives and negative numeric literals in CommonJS: %s',
  async (prefix) => {
    const files = {
      'package.json': manifest,
      '.eslintrc.cjs': prefix + "module.exports={extends:'google',rules:{indent:[2,-1]}};",
    };
    expect(await scan(files, ['--explain', 'eslint-config-google'])).toMatchObject({
      packages: [{ evidence: [{ pointer: '/extends' }] }],
    });
  },
);

it.each([
  ['extends: google\nplugins: []', 'eslint-config-google', '/extends'],
  ['extends: [google]\nplugins: [ ]', 'eslint-config-google', '/extends/0'],
  ['extends: [google,]\nplugins: []', 'eslint-config-google', '/extends/0'],
  ['extends: []\nplugins: [vue, ]', 'eslint-plugin-vue', '/plugins/0'],
  ['extends: []\nplugins: [vue]', 'eslint-plugin-vue', '/plugins/0'],
])('retains YAML locations and empty lists: %s', async (text, name, pointer) => {
  const files = { 'package.json': manifest, '.eslintrc.yaml': text };
  expect(await scan(files, ['--explain', name])).toMatchObject({
    packages: [{ evidence: [{ pointer }] }],
  });
  expect(await scan(files, ['--explain', 'eslint'])).toMatchObject({
    packages: [{ status: 'used' }],
  });
});

it('skips quoted JSDoc type text and retains the real import in a union', async () => {
  const source =
    "/** @type {\"choose import('fake')\" | 'x import(\"fake2\").T' | import('real').T} */";
  const files = { 'package.json': '{}', 'main.js': source };
  expect(await scan(files)).toMatchObject({
    findings: { missingDependencies: ['real'] },
    packages: [{ evidence: [{ position: { offset: source.indexOf("'real'") } }] }],
  });
});

it('classifies stylesheet paths independently of query and fragment text', async () => {
  const files = {
    'package.json': manifest,
    'main.js':
      "import './plain.css?theme=custom.scss'; import './plain.css#test.scss'; import './theme.scss?inline';",
  };
  expect(await scan(files, ['--explain', 'sass'])).toMatchObject({
    packages: [
      {
        evidence: [
          { value: 'scss', pointer: '/import/' + String(files['main.js'].indexOf("'./theme")) },
        ],
      },
    ],
  });
});

it('uses the optional PrimeVue pin before the regular declaration', async () => {
  const files = {
    'package.json': JSON.stringify({
      dependencies: { 'chart.js': '4', primevue: '3' },
      optionalDependencies: { primevue: '3.25.0' },
    }),
    'main.js': "import Chart from 'primevue/chart';",
  };
  expect(await scan(files, ['--explain', 'chart.js'])).toMatchObject({
    packages: [{ evidence: [{ detector: 'primevue' }] }],
  });
});

it('rejects empty interior YAML items', async () => {
  const files = { 'package.json': manifest, '.eslintrc.yaml': 'extends: [google,,airbnb,]' };
  expect(await scan(files, ['--explain', 'eslint-config-google'])).toMatchObject({
    packages: [{ evidence: [] }],
  });
});

it.each([
  ['1e-3', true],
  ['-1.5E+2', true],
  ['1e-3 + 1', false],
  ['1e -3', false],
])('checks literal CommonJS exponent %s', async (value, valid) => {
  const files = {
    'package.json': manifest,
    '.eslintrc.cjs': "module.exports={extends:'google',rules:{limit:" + value + '}};',
  };
  expect(await scan(files, ['--explain', 'eslint-config-google'])).toMatchObject({
    packages: [{ evidence: valid ? [{ pointer: '/extends' }] : [] }],
  });
});

it.each(['!', '?', '()=>'])(
  'recognizes JSDoc imports after %s outside quoted literals',
  async (prefix) => {
    const source =
      '/** @type {' + prefix + "import('real').T | \"" + prefix + "import('fake').T\"} */";
    expect(await scan({ 'package.json': '{}', 'main.js': source })).toMatchObject({
      findings: { missingDependencies: ['real'] },
      packages: [{ evidence: [{ position: { offset: source.indexOf("'real'") } }] }],
    });
  },
);

const componentProject = {
  'package.json': JSON.stringify({
    dependencies: { 'element-plus': '2.10.4' },
    devDependencies: { '@vitejs/plugin-vue': '5.2.4', 'unplugin-vue-components': '28.7.0' },
  }),
  'vite.config.ts': `import vue from '@vitejs/plugin-vue'
import C from 'unplugin-vue-components/vite'
import {ElementPlusResolver as R} from 'unplugin-vue-components/resolvers'
export default {plugins:[vue(),C({resolvers:[R({importStyle:false})]})]}`,
};

it.each(['', ' setup'])(
  'skips component autoimports for a marked JavaScript script%s',
  async (setup) => {
    const files = {
      ...componentProject,
      'App.vue': `<script${setup}>
/* unplugin-vue-components disabled */
import 'missing-ui';
import './theme.scss';
</script><template><ElButton/></template>`,
    };
    expect(await scan(files)).toMatchObject({
      findings: {
        unusedDependencies: ['element-plus'],
        missingDependencies: ['missing-ui'],
      },
    });
    expect(await scan(files, ['--explain', 'element-plus'])).toMatchObject({
      packages: [{ evidence: [] }],
    });
  },
);

it.each([
  [
    'TypeScript',
    '<script setup lang="ts">/* unplugin-vue-components disabled */</script><template><ElButton/></template>',
  ],
  [
    'outside the script',
    '<!-- /* unplugin-vue-components disabled */ --><script setup>const value = 1</script><template><ElButton/></template>',
  ],
])('retains component autoimports for %s', async (_case, source) => {
  const files = { ...componentProject, 'App.vue': source };
  expect(await scan(files, ['--explain', 'element-plus'])).toMatchObject({
    packages: [{ evidence: [{ kind: 'framework', rule: 'vue.component' }] }],
  });
});
