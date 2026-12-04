import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { collectTypeScriptDeclarations } from '../src/collector/index.js';

const compilerLocation = dirname(createRequire(import.meta.url).resolve('typescript/package.json'));
const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));

async function write(root: string, file: string, text: string): Promise<void> {
  const path = join(root, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

async function project(run: (root: string, scratch: string) => Promise<void>): Promise<void> {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'depvitals-typescript-')));
  const root = join(scratch, 'project');
  const manifest = {
    name: 'project',
    type: 'module',
    dependencies: { plain: '1', '@lab/service': '1', bundled: '1' },
    devDependencies: {
      '@types/plain': '1',
      '@types/bundled': '1',
      '@types/lab__service': '1',
      '@types/node': '1',
      '@types/implicit': '1',
      '@types/ambig-a': '1',
      '@types/ambig-b': '1',
    },
    scripts: { postinstall: 'node src/index.ts' },
  };
  try {
    await write(root, 'package.json', JSON.stringify(manifest));
    await write(root, 'tsconfig.json', '{ // JSONC\n "compilerOptions": {"module": "Node16",}, }');
    await run(root, scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function packagePath(root: string, name: string, layout: 'npm' | 'pnpm'): string {
  return layout === 'npm'
    ? join(root, 'node_modules', name)
    : join(root, 'node_modules/.pnpm', name.replaceAll('/', '+') + '@1', 'node_modules', name);
}

async function expose(
  root: string,
  name: string,
  canonical: string,
  layout: 'npm' | 'pnpm',
): Promise<void> {
  if (layout === 'npm') return;
  const link = join(root, 'node_modules', name);
  await mkdir(dirname(link), { recursive: true });
  await symlink(canonical, link, 'junction');
}

async function installCompiler(root: string, layout: 'npm' | 'pnpm' = 'npm'): Promise<void> {
  const dir = packagePath(root, 'typescript', layout);
  await mkdir(dir, { recursive: true });
  await cp(compilerLocation, dir, { recursive: true });
  await expose(root, 'typescript', dir, layout);
}

const tsSource = [
  '\uFEFF/* 😺 */ import { api } from "plain";\r\n',
  'import type { Item } from "@lab/service";\r\n',
  'import type { Stats } from "node:fs";\n',
  'import { bundled } from "bundled";\n',
  'import { one, two } from "ambiguous-module";\n',
  'import { extra } from "extra-module";\n',
  'import "node:path";\n',
  'import "node:invented";\n',
  'import "unresolved-module";\n',
  'const root = process.cwd();\n',
  'function shadow(process: { cwd: string }) { return process.cwd; }\n',
  'const decoys = { process: "process.cwd()" };\n',
  'const failure: number = "partial type error";\n',
  'throw new Error("The analyzed source must never execute");\n',
].join('');

describe('isolated TypeScript collection', () => {
  it.each(['npm', 'pnpm'] as const)(
    'attributes exact references from the %s layout',
    async (layout) => {
      await project(async (root) => {
        await installCompiler(root, layout);
        for (const [name, declaration] of Object.entries({
          '@types/plain': 'export declare const api: string;',
          '@types/lab__service': 'export interface Item { value: string }',
          '@types/node':
            'declare module "node:fs" { export interface Stats {} }\ndeclare var process: { cwd(): string };\ndeclare module "node:invented" { export const arbitrary: number; }',
          bundled: 'export declare const bundled: string;',
          '@types/bundled': 'export declare const bundled: number;',
          '@types/implicit':
            'declare const implicit: boolean;\ndeclare module "node:path" { export const fake: boolean; }',
          '@types/ambig-a': 'declare module "ambiguous-module" { export const one: boolean; }',
          '@types/ambig-b': 'declare module "ambiguous-module" { export const two: boolean; }',
          '@types/extra': 'declare module "extra-module" { export const extra: boolean; }',
        })) {
          const dir = packagePath(root, name, layout);
          await write(
            dir,
            'package.json',
            JSON.stringify({ name, version: '1.0.0', types: 'index.d.ts' }),
          );
          await write(dir, 'index.d.ts', declaration);
          await expose(root, name, dir, layout);
        }
        await write(root, 'src/index.ts', tsSource);
        await write(root, 'src/nested/package.json', '{"name":"child"}');
        await write(root, 'src/nested/child.ts', 'import "plain";');
        await write(root, 'excluded/control.ts', 'import "plain";');
        await write(root, 'depvitals.config.json', '{"ignorePaths":["excluded"]}');
        const result = await collectTypeScriptDeclarations(root);
        expect(result.compiler).toMatchObject({ name: 'typescript', version: '5.9.3' });
        expect(result.compiler.entrySha256).toMatch(/^[0-9a-f]{64}$/u);
        expect(result.config).toBe('tsconfig.json');
        expect(result.claims).toEqual(
          [
            ['import', 'plain', '"plain"', '@types/plain'],
            ['import', '@lab/service', '"@lab/service"', '@types/lab__service'],
            ['import', 'node:fs', '"node:fs"', '@types/node'],
            ['process', 'process', 'process.cwd();', '@types/node'],
          ].map(([reference, specifier, token, owner]) => {
            const offset = tsSource.indexOf(token ?? '');
            const lines = tsSource.slice(0, offset).split(/\r\n|\n/u);
            return {
              file: 'src/index.ts',
              reference,
              specifier,
              position: { offset, line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 },
              owner,
              declaration: 'index.d.ts',
            };
          }),
        );
        expect(await readFile(join(root, 'src/index.ts'), 'utf8')).toBe(tsSource);
      });
    },
    15000,
  );

  it('rejects unsupported compiler identity and outside-root links before loading code', async () => {
    await project(async (root, scratch) => {
      const name = 'typescript';
      const payload = 'throw new Error("compiler must not execute");';
      await write(
        scratch,
        'external/package.json',
        JSON.stringify({ name, version: '5.9.3', main: './lib/typescript.js' }),
      );
      await write(scratch, 'external/lib/typescript.js', payload);
      await mkdir(join(root, 'node_modules'));
      const entry = join(root, 'node_modules/typescript');
      await symlink(join(scratch, 'external'), entry, 'junction');
      await expect(collectTypeScriptDeclarations(root)).rejects.toThrow('selected project');
      await rm(entry);
      await write(
        entry,
        'package.json',
        JSON.stringify({ name, version: '6.0.0', main: './lib/typescript.js' }),
      );
      await write(entry, 'lib/typescript.js', payload);
      await expect(collectTypeScriptDeclarations(root)).rejects.toThrow(
        'must use TypeScript 5.9.3',
      );
      const result = spawnSync(process.execPath, [cli, root, '--format', 'json'], {
        env: { ...process.env, DEPVITALS_NO_UPDATE_CHECK: '1' },
        encoding: 'utf8',
        timeout: 10000,
      });
      expect(result.error).toBeUndefined();
      expect(result.stderr).toBe('');
      expect(result.stdout).toContain('"schemaVersion": 3');
    });
  });

  it('rejects unusable configs and linked project source with actionable errors', async () => {
    await project(async (root, scratch) => {
      await installCompiler(root);
      for (const [raw, diagnostic] of [
        ['{"extends":"./never-load.json"}', 'Unsupported tsconfig.json field: extends'],
        [
          '{"compilerOptions":{"module":"Node16","plugins":[{"name":"never-load"}]}}',
          'Unsupported tsconfig.json compiler option: plugins',
        ],
        ['{"compilerOptions":{"module":"CommonJS"},"files":["ready.ts"]}', 'module to Node16'],
        ['{"compilerOptions":{"module":"Node16"},"files":["missing.ts"]}', 'configured source'],
        ['{"compilerOptions":{"module":"Node16"},"files":["ready.ts"]}', 'TypeScript TS'],
      ] as const) {
        await write(root, 'ready.ts', 'const = ;');
        await write(root, 'tsconfig.json', raw);
        await expect(collectTypeScriptDeclarations(root)).rejects.toThrow(diagnostic);
      }
      await write(scratch, 'external.ts', 'export const outside = true;');
      await symlink(join(scratch, 'external.ts'), join(root, 'linked.ts'), 'file');
      await write(
        root,
        'tsconfig.json',
        '{"compilerOptions":{"module":"Node16"},"files":["linked.ts"]}',
      );
      await expect(collectTypeScriptDeclarations(root)).rejects.toThrow('without symlinks');
    });
  }, 15000);
});
