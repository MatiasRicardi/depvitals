import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { runCli } from '../src/cli/runCli.js';

async function scan(files: Record<string, string>, args: string[] = []): Promise<unknown> {
  const root = await mkdtemp(join(tmpdir(), 'depvitals-tooling-'));
  try {
    for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
    const result = await runCli(['--format', 'json', ...args], { cwd: root, version: '0.8.5' });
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
