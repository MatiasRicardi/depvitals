import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';

import type { JsonReport } from '../src/reporters/jsonReporter.js';

const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const validate = new Ajv().compile(
  JSON.parse(
    readFileSync(new URL('../schemas/report-v3.schema.json', import.meta.url), 'utf8'),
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

function json(root: string, status: number, args: readonly string[]): JsonReport {
  const result = command(root, ['--format', 'json', ...args]);
  expect(result.status).toBe(status);
  expect(result.stderr).toBe('');
  const report = JSON.parse(result.stdout) as JsonReport;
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

  it('reports original v3 evidence and counts one nested component for a script pair', async () => {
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
