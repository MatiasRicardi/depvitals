import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';
import * as launch from '../src/collector/launch.js';
import { runCli } from '../src/cli/runCli.js';
import { createScanContext } from '../src/core/scanContext.js';
import { analyzeProjectDetailed } from '../src/core/analyzeProject.js';
import { collectFromInputs, collectGraphEvidence } from '../src/collector/collect.js';

import {
  encodeTypeScriptEvidence,
  graphCompiler,
  parseGraphEvidence,
} from '../src/collector/artifact.js';
import type { JsonReportV5 } from '../src/reporters/jsonReporter.js';
import { createSourcePositioner } from '../src/scanner/moduleSpecifiers.js';
import { readTypeScriptInputs } from '../src/collector/inputs.js';
import {
  readTypeScriptEvidence,
  readBoundTypeScriptEvidence,
} from '../src/scanner/typescriptEvidence.js';
import { openCompilerProgram } from '../src/collector/compiler.js';
import { runCollector, collectTypeScriptDeclarations } from '../src/collector/index.js';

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

describe('automatic TypeScript analysis', () => {
  it('binds ambient and transitive declarations in memory and respects CLI precedence', async () => {
    await project(async (root) => {
      await installCompiler(root);
      await write(
        root,
        'tsconfig.base.json',
        '{ /* base */ "compilerOptions":{"module":"NodeNext",},}',
      );
      for (const name of ['node', 'plain', 'implicit']) {
        await write(
          root,
          'node_modules/@types/' + name + '/package.json',
          JSON.stringify({ name: '@types/' + name, types: 'index.d.ts' }),
        );
      }
      await write(root, 'tsconfig.json', '{"extends":"./tsconfig.base.json"}');
      await write(
        root,
        'package.json',
        JSON.stringify({
          name: 'project',
          type: 'module',
          dependencies: { plain: '1' },
          devDependencies: { '@types/node': '1', '@types/plain': '1', '@types/implicit': '1' },
        }),
      );
      const longName = 'é'.repeat(513);
      await write(
        root,
        'src/index.ts',
        'import { get } from "plain"; const timer: NodeJS.Timer = Buffer.alloc(); get().transitive; get().process(); type Proc = typeof process; process.cwd(); ' +
          longName +
          ';',
      );
      await write(
        root,
        'node_modules/@types/node/index.d.ts',
        'declare namespace NodeJS { interface Timer {} } declare const Buffer: {alloc():NodeJS.Timer}; declare const process:{cwd():string}; declare const ' +
          longName +
          ':string;',
      );
      await write(
        root,
        'node_modules/@types/plain/index.d.ts',
        'import { Remote } from "implicit"; export declare function get(): Remote;',
      );
      await write(
        root,
        'node_modules/@types/implicit/index.d.ts',
        'export interface Remote {transitive: string; process(): void}',
      );
      const scan = (...args: string[]): SpawnSyncReturns<string> =>
        spawnSync(process.execPath, [cli, root, '--format', 'json', ...args], { encoding: 'utf8' });
      function assertEvidence(result: SpawnSyncReturns<string>): void {
        expect(result.stderr).toBe('');
        expect(result.status).toBe(0);
        const report = JSON.parse(result.stdout) as {
          schemaVersion: number;
          packages: {
            name: string;
            evidence: { reference?: string; specifier?: string; owner?: string }[];
          }[];
        };
        expect(report.schemaVersion).toBe(5);
        for (const [owner, specifiers] of Object.entries({
          '@types/node': ['Buffer', 'NodeJS', 'process'],
          '@types/implicit': ['transitive', 'process'],
        })) {
          const rows = report.packages.find((pkg) => pkg.name === owner)?.evidence;
          for (const specifier of specifiers)
            expect(rows).toContainEqual(
              expect.objectContaining({
                kind: 'typescript-resolution',
                reference: 'symbol',
                specifier,
                owner,
              }),
            );
        }
        const evidence = report.packages.flatMap((pkg) => pkg.evidence);
        expect(evidence.filter((row) => row.specifier === 'process')).toHaveLength(3);
        expect(evidence.some((row) => row.specifier === longName)).toBe(false);
      }
      assertEvidence(scan());
      await write(root, 'depvitals.config.json', '{"typescript":"off"}');
      expect(scan().stdout).toContain('"schemaVersion": 5');
      await write(
        root,
        'tsconfig.json',
        '{"compilerOptions":{"module":"ESNext","moduleResolution":"bundler"}}',
      );
      assertEvidence(scan('--typescript', 'strict'));
    });
  }, 60000);

  it('binds root types over an inherited list in v2 and respects inherited typeRoots', async () => {
    await project(async (root) => {
      await installCompiler(root);
      await write(root, 'main.ts', 'export {};');
      await write(
        root,
        'tsconfig.json',
        JSON.stringify({
          extends: './base.json',
          files: ['main.ts'],
          compilerOptions: { types: ['node'] },
        }),
      );
      await write(root, 'node_modules/@types/node/index.d.ts', 'export {};');
      await write(
        root,
        'node_modules/@types/node/package.json',
        '{"name":"@types/node","types":"index.d.ts"}',
      );
      const base = { module: 'NodeNext', types: ['other'] };
      await write(root, 'base.json', JSON.stringify({ compilerOptions: base }));
      const { text } = await collectGraphEvidence(root);
      const context = await createScanContext(root, {
        memory: Buffer.from(text),
        artifactVersion: 2,
      });
      expect(
        context.configEvidence.filter((row) => row.packageName === '@types/node'),
      ).toMatchObject([
        { evidence: { file: 'tsconfig.json', pointer: '/compilerOptions/types/0', value: 'node' } },
      ]);

      await write(
        root,
        'base.json',
        JSON.stringify({ compilerOptions: { ...base, typeRoots: ['./typings'] } }),
      );
      await expect(collectGraphEvidence(root)).rejects.toThrow(
        'Unsupported tsconfig.json compiler option: typeRoots',
      );
    });
  }, 30000);

  it('tracks the effective types list and checks the bound metadata again without JSON modules', async () => {
    await project(async (root) => {
      await installCompiler(root);
      await write(root, 'main.ts', 'export {};');
      for (const name of ['node', 'other']) {
        await write(root, 'node_modules/@types/' + name + '/index.d.ts', 'export {};');
        await write(
          root,
          'node_modules/@types/' + name + '/package.json',
          JSON.stringify({ name: '@types/' + name, types: 'index.d.ts' }),
        );
      }
      await write(
        root,
        'tsconfig.base.json',
        '{"compilerOptions":{"module":"NodeNext","types":["other","node"]}}',
      );
      for (const [options, file, index] of [
        ['{}', 'tsconfig.base.json', 1],
        ['{"types":["node"]}', 'tsconfig.json', 0],
        ['{"types":[]}', undefined, 0],
      ] as const) {
        await write(
          root,
          'tsconfig.json',
          '{"extends":"./tsconfig.base.json","compilerOptions":' + options + '}',
        );
        const inputs = await readTypeScriptInputs(root, undefined, undefined, true);
        const { collection } = await collectFromInputs(inputs, undefined, true);
        const context = await createScanContext(root, {
          memory: Buffer.from(encodeTypeScriptEvidence(collection, inputs.inputSha256)),
        });
        const facts = context.configEvidence.filter((row) => row.packageName === '@types/node');
        if (file === undefined) expect(facts).toEqual([]);
        else
          expect(facts).toMatchObject([
            {
              evidence: { file, pointer: '/compilerOptions/types/' + String(index), value: 'node' },
            },
          ]);
        await appendFile(join(root, 'tsconfig.base.json'), ' ');
        await expect(analyzeProjectDetailed(context)).rejects.toThrow(
          'project inputs changed during analysis',
        );
      }
    });
  }, 30000);

  it('rechecks installed declaration bytes after symbol attribution', async () => {
    await project(async (root) => {
      await installCompiler(root);
      await write(root, 'main.ts', 'type Proc = typeof process;');
      await write(
        root,
        'node_modules/@types/node/package.json',
        '{"name":"@types/node","types":"index.d.ts"}',
      );
      const path = 'node_modules/@types/node/index.d.ts';
      await write(root, path, 'declare const process: object;');
      const inputs = await readTypeScriptInputs(root, undefined, undefined, true);
      const { collection, verifySources } = await collectFromInputs(inputs, undefined, true);
      expect(collection.claims).toMatchObject([
        { reference: 'symbol', specifier: 'process', owner: '@types/node' },
      ]);
      await verifySources();
      await write(root, path, 'declare const other: object;');
      await expect(verifySources()).rejects.toThrow('source changed during collection');
    });
  }, 20000);

  it('falls back only in auto when generated evidence fails validation', async () => {
    await project(async (root) => {
      const worker = vi
        .spyOn(launch, 'collectAutomaticEvidence')
        .mockReturnValue({ bytes: Buffer.from('{}') });
      try {
        const options = { cwd: root, version: '0.8.4' };
        const result = await runCli(['--format', 'json'], options);
        expect(result.stderr).toContain('Continuing with static analysis');
        expect(result.stdout).toContain('"schemaVersion": 5');
        expect(await runCli(['--typescript', 'strict'], options)).toMatchObject({
          exitCode: 1,
          stdout: '',
        });
      } finally {
        worker.mockRestore();
      }
    });
  });

  it('rejects an unverified compiler before execution and falls back only in auto', async () => {
    await project(async (root) => {
      await write(root, 'index.ts', 'process.cwd();');
      await write(
        root,
        'node_modules/typescript/package.json',
        '{"version":"5.9.3","name":"typescript","main":"lib/typescript.js"}',
      );
      await write(
        root,
        'node_modules/typescript/lib/typescript.js',
        'throw new Error("executed counterfeit")',
      );
      const scan = (mode: string): SpawnSyncReturns<string> =>
        spawnSync(process.execPath, [cli, root, '--typescript', mode, '--format', 'json'], {
          encoding: 'utf8',
        });
      const result = scan('auto');
      expect(result.stderr).toContain('Unverified graph compiler');
      expect(result.stdout).toContain('"schemaVersion": 5');
      const strict = scan('strict');
      expect(strict).toMatchObject({ status: 1, stdout: '' });
      expect(strict.stderr).toContain('Unverified graph compiler');
      expect(scan('off').stderr).toBe('');
    });
  }, 30000);
});

describe('v0.8.2 mixed projects', () => {
  it.each([{ module: 'commonjs', moduleResolution: 'node', baseUrl: './' }, { module: 'Node16' }])(
    'binds JavaScript inputs without emitting JS claims for $module',
    { timeout: 30000 },
    async (options) => {
      await project(async (root, scratch) => {
        await installCompiler(root);
        await write(
          root,
          'package.json',
          JSON.stringify({
            dependencies: { plain: '1', '@types/plain': '1' },
            devDependencies: { '@types/node': '1' },
          }),
        );
        await write(
          root,
          'tsconfig.json',
          JSON.stringify({ compilerOptions: { ...options, allowJs: true } }),
        );
        await write(root, 'main.ts', 'import "plain"; import "./helper.js";');
        await write(root, 'helper.js', 'import "plain"; throw new Error("never execute");');
        await write(
          root,
          'node_modules/@types/plain/package.json',
          '{"name":"@types/plain","types":"index.d.ts"}',
        );
        await write(root, 'node_modules/@types/plain/index.d.ts', 'export {};');
        const inputs = await readTypeScriptInputs(root);
        const { program } = await openCompilerProgram(root, inputs);
        expect(program.getSourceFile(join(root, 'helper.js'))?.text).toContain('never execute');
        const collection = await collectTypeScriptDeclarations(root);
        expect(collection.claims).toEqual([
          expect.objectContaining({ file: 'main.ts', owner: '@types/plain' }),
        ]);
        const artifact = join(scratch, 'evidence.json');
        expect(await runCollector([root, '--output', artifact])).toBe(0);
        for (const args of [
          ['--typescript', 'off'],
          ['--typescript-evidence', artifact],
        ]) {
          const scan = spawnSync(process.execPath, [cli, root, ...args], {
            encoding: 'utf8',
            timeout: 10000,
          });
          expect(scan.stderr).toBe('');
          expect(scan.status).toBe(1);
          expect(scan.stdout).toContain('@types/node');
          expect(scan.stdout.includes('@types/plain')).toBe(args[0] === '--typescript');
          expect(scan.stdout).toContain(
            args[0] === '--typescript'
              ? 'static scan does not check compiler usage'
              : 'ambient or transitive',
          );
          expect(scan.stdout.match(/Your build may still need/gu)).toHaveLength(1);
        }
        await appendFile(join(root, 'helper.js'), ' // changed');
        await expect(readBoundTypeScriptEvidence(root, artifact, undefined, 2)).rejects.toThrow(
          'fingerprint changed',
        );
      });
    },
  );
});

describe('v0.8.1 configuration usage', () => {
  const config = JSON.stringify({
    compilerOptions: {
      module: 'commonjs',
      moduleResolution: 'node',
      baseUrl: './',
      paths: { 'local/*': ['src/*'], 'local/exact': ['src/interfaces/example'] },
    },
    include: ['src/**/*.ts'],
  });
  const manifest = JSON.stringify({
    dependencies: { plain: '1', '@types/plain': '1' },
    devDependencies: { nodemon: '1', 'ts-node': '1', helper: '1' },
    scripts: { dev: 'NODE_ENV=development nodemon # use manifest config' },
    nodemonConfig: { exec: 'ts-node src/index.ts helper' },
  });

  it.each([
    ['cd child && nodemon', false],
    ['. ./setup.sh; nodemon', false],
    ['# run from root\nNODE_ENV=development nodemon # use manifest config', true],
  ] as const)(
    'attributes root Nodemon config only from the initial command: %s',
    async (script, used) => {
      await project(async (root) => {
        await write(
          root,
          'package.json',
          JSON.stringify({
            devDependencies: { nodemon: '1', 'ts-node': '1' },
            scripts: { dev: script },
            nodemonConfig: { exec: 'ts-node index.ts' },
          }),
        );
        await write(root, 'child/nodemon.json', '{"exec":"node index.js"}');
        const result = spawnSync(process.execPath, [cli, root, '--format', 'json'], {
          encoding: 'utf8',
          timeout: 10000,
        });
        expect(result.stderr).toBe('');
        expect(result.status).toBe(used ? 0 : 1);
        expect(JSON.parse(result.stdout) as unknown).toMatchObject({
          findings: { unusedDevDependencies: used ? [] : ['ts-node'] },
          packages: expect.arrayContaining([
            expect.objectContaining({
              name: 'ts-node',
              status: used ? 'used' : 'unused',
              evidence: used ? [expect.objectContaining({ detector: 'nodemon' })] : [],
            }),
          ]) as unknown,
        });
      });
    },
  );

  it.each([
    ['JSX to TS', './src/view.jsx', 'src/view.ts', undefined, false],
    ['JSX to JS', './src/view.jsx', 'src/view.js', undefined, false],
    ['TS to declaration', './src/view.ts', 'src/view.d.ts', undefined, false],
    ['TSX to TS', './src/view.tsx', 'src/view.ts', undefined, false],
    ['MTS to declaration', './src/view.mts', 'src/view.d.mts', undefined, false],
    ['CTS to declaration', './src/view.cts', 'src/view.d.cts', undefined, false],
    ['empty base and Unicode path', 'src/mi carpeta/論文.ts', 'src/mi carpeta/論文.ts', '', false],
    ['paths only', 'src/view', 'src/view.ts', undefined, false],
    ['absolute in-root base', 'view', 'src/view.ts', 'absolute', false],
    ['no implicit MTS', './src/view', 'src/view.mts', undefined, true],
    ['no implicit CTS index', './src/view', 'src/view/index.d.cts', undefined, true],
  ] as const)(
    'matches supported Node alias targets: %s',
    async (_case, target, file, base, missing) => {
      await project(async (root) => {
        await write(root, 'package.json', '{}');
        await write(root, file, 'export {};');
        await write(root, 'main.ts', 'import "local";');
        await write(
          root,
          'tsconfig.json',
          JSON.stringify({
            compilerOptions: {
              module: 'commonjs',
              moduleResolution: 'node',
              baseUrl: base === 'absolute' ? join(root, 'src') : base,
              paths: { local: [target] },
            },
          }),
        );
        const result = spawnSync(process.execPath, [cli, root, '--format', 'json'], {
          encoding: 'utf8',
          timeout: 10000,
        });
        expect(result.stderr).toBe('');
        expect(result.status).toBe(missing ? 1 : 0);
        expect(JSON.parse(result.stdout) as unknown).toMatchObject({
          findings: { missingDependencies: missing ? ['local'] : [] },
        });
      });
    },
  );

  it('preserves external evidence when the first matching alias does not prove root ownership', async () => {
    await project(async (root, scratch) => {
      await write(root, 'package.json', '{"dependencies":{"broken":"1"}}');
      await write(
        root,
        'main.ts',
        'import "outside"; import "nested"; import "broken"; import "local";',
      );
      await write(root, 'src/view.ts', 'export {};');
      await write(root, 'nested/package.json', '{"name":"nested"}');
      await write(root, 'nested/view.ts', 'export {};');
      await write(root, 'broken.ts', 'export {};');
      await write(scratch, 'outer.ts', 'export {};');
      await write(
        root,
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            module: 'commonjs',
            moduleResolution: 'node',
            baseUrl: '.',
            paths: {
              outside: ['../outer', './src/view'],
              nested: ['./nested/view', './src/view'],
              broken: ['./absent'],
              local: ['./absent', './src/view'],
            },
          },
        }),
      );
      const result = spawnSync(process.execPath, [cli, root, '--format', 'json'], {
        encoding: 'utf8',
        timeout: 10000,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout) as unknown).toMatchObject({
        findings: { missingDependencies: ['nested', 'outside'], unusedDependencies: [] },
      });
    });
  });

  it('checks every alias target for TypeScript and declarations before implicit JavaScript', async () => {
    await project(async (root) => {
      await write(root, 'package.json', '{}');
      await write(
        root,
        'main.ts',
        'import "local"; import "external"; import "exact"; import "javascript";',
      );
      await write(root, 'nested/package.json', '{"name":"nested"}');
      await write(root, 'nested/local.js', 'module.exports = {};');
      await write(root, 'nested/model/index.d.ts', 'export {};');
      await write(root, 'src/model.ts', 'export {};');
      await write(root, 'src/fallback.js', 'module.exports = {};');
      await write(
        root,
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            module: 'commonjs',
            moduleResolution: 'node',
            baseUrl: '.',
            paths: {
              local: ['nested/local', 'src/model'],
              external: ['src/fallback', 'nested/model'],
              exact: ['nested/local.js', 'src/model'],
              javascript: ['src/fallback', 'src/absent'],
            },
          },
        }),
      );
      const result = spawnSync(process.execPath, [cli, root, '--format', 'json'], {
        encoding: 'utf8',
        timeout: 10000,
      });
      expect(result.stderr).toBe('');
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout) as unknown).toMatchObject({
        findings: { missingDependencies: ['exact', 'external'] },
      });
    });
  });

  it('resolves local aliases and attributes CommonJS declarations through the opt-in scan', async () => {
    await project(async (root, scratch) => {
      await write(root, 'package.json', manifest);
      await write(root, 'tsconfig.json', config);
      await write(root, 'src/interfaces/example.ts', 'export type Example = string;');
      await write(root, 'src/module/index.ts', 'export const marker = 1;');
      await write(
        root,
        'src/index.ts',
        [
          'import type { Example } from "src/interfaces/example";',
          'import type { Example as Alias } from "local/exact";',
          'import { marker } from "local/module";',
          'import type { Example as Wildcard } from "local/interfaces/example.js";',
          'import "local/missing";',
          'import "plain";',
        ].join('\n'),
      );
      await installCompiler(root);
      await write(root, 'node_modules/plain/package.json', '{"name":"plain","main":"index.js"}');
      await write(root, 'node_modules/plain/index.js', 'module.exports = {};');
      await write(
        root,
        'node_modules/@types/plain/package.json',
        '{"name":"@types/plain","types":"index.d.ts"}',
      );
      await write(root, 'node_modules/@types/plain/index.d.ts', 'export {};');
      const artifact = join(scratch, 'evidence.json');
      const collected = await collectTypeScriptDeclarations(root);
      expect(collected.claims).toEqual([
        expect.objectContaining({
          file: 'src/index.ts',
          specifier: 'plain',
          owner: '@types/plain',
          declaration: 'index.d.ts',
        }),
      ]);
      expect(await runCollector([root, '--output', artifact])).toBe(0);

      const scan = (args: readonly string[]): unknown => {
        const result = spawnSync(process.execPath, [cli, root, '--format', 'json', ...args], {
          encoding: 'utf8',
          timeout: 10000,
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toBe('');
        return JSON.parse(result.stdout) as unknown;
      };
      const nodemonClaim = {
        kind: 'config',
        detector: 'nodemon',
        file: 'package.json',
        pointer: '/nodemonConfig/exec',
        value: 'ts-node',
      };
      const common = {
        findings: { unusedDevDependencies: ['helper'], missingDependencies: ['local'] },
        packages: expect.arrayContaining([
          expect.objectContaining({ name: 'ts-node', status: 'used', evidence: [nodemonClaim] }),
          expect.objectContaining({
            name: 'local',
            evidence: [expect.objectContaining({ kind: 'source', specifier: 'local/missing' })],
          }),
        ]) as unknown,
      };
      expect(scan(['--typescript', 'off'])).toMatchObject({
        ...common,
        schemaVersion: 5,
        analysis: { mode: 'static' },
        findings: { ...common.findings, unusedDependencies: ['@types/plain'] },
      });
      expect(scan(['--typescript-evidence', artifact])).toMatchObject({
        ...common,
        schemaVersion: 5,
        analysis: { mode: 'typescript' },
        findings: { ...common.findings, unusedDependencies: [] },
      });
      await write(root, 'plain.js', 'module.exports = {};');
      await expect(readBoundTypeScriptEvidence(root, artifact, undefined, 2)).rejects.toThrow(
        'fingerprint changed',
      );
      await rm(join(root, 'plain.js'));
      const pathsOnly = {
        module: 'commonjs',
        moduleResolution: 'node',
        paths: { 'local/*': ['src/*'], 'local/exact': ['src/interfaces/example'] },
      };
      await write(
        root,
        'tsconfig.json',
        JSON.stringify({ compilerOptions: pathsOnly, include: ['src/**/*.ts'] }),
      );
      await expect(collectTypeScriptDeclarations(root)).resolves.toMatchObject({
        claims: collected.claims,
      });
      await write(root, 'nodemon.json', '{}');
      expect(scan(['--typescript', 'off'])).toMatchObject({
        findings: { unusedDevDependencies: ['helper', 'ts-node'] },
      });
      await write(root, 'tsconfig.json', config.replace('"./"', '"../"'));
      expect(scan(['--typescript', 'off'])).toMatchObject({
        findings: { missingDependencies: ['local', 'src'] },
      });
    });
  }, 15000);
});

describe('isolated TypeScript collection', () => {
  it('invalidates attribution after a local declaration changes compiler resolution', async () => {
    await project(async (root, scratch) => {
      await installCompiler(root);
      await write(root, 'src/main.ts', 'import { api } from "plain";');
      await write(root, 'src/ambient.d.ts', 'declare const unrelated: string;');
      const provider = packagePath(root, '@types/plain', 'npm');
      await write(provider, 'package.json', '{"name":"@types/plain","types":"index.d.ts"}');
      await write(provider, 'index.d.ts', 'export declare const api: string;');

      const inputs = await readTypeScriptInputs(root);
      const first = await collectTypeScriptDeclarations(root);
      expect(first.claims).toMatchObject([{ owner: '@types/plain', file: 'src/main.ts' }]);
      const artifact = join(scratch, 'evidence.json');
      await writeFile(artifact, encodeTypeScriptEvidence(first, inputs.inputSha256));
      await expect(readTypeScriptEvidence(root, artifact)).resolves.toMatchObject(first);

      await write(root, 'src/ambient.d.ts', 'declare module "plain" { export const api: string; }');
      const updated = await collectTypeScriptDeclarations(root);
      expect(updated.claims).toEqual([]);
      await expect(readTypeScriptEvidence(root, artifact)).rejects.toThrow('fingerprint changed');
    });
  }, 15000);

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

  it('captures TSX references, static re-exports, import-equals, and runtime Node process uses', async () => {
    await project(async (root) => {
      await installCompiler(root);
      for (const [name, declaration] of Object.entries({
        '@types/plain': 'export declare const api: string;',
        '@types/lab__service': 'export interface Item { value: string }',
        '@types/node': 'declare var process: { cwd(): string };',
      })) {
        const dir = packagePath(root, name, 'npm');
        await write(
          dir,
          'package.json',
          JSON.stringify({ name, version: '1.0.0', types: 'index.d.ts' }),
        );
        await write(dir, 'index.d.ts', declaration);
      }
      await write(
        root,
        'tsconfig.json',
        '{"compilerOptions":{"module":"Node16","jsx":"preserve"}}',
      );
      const bridge = ['import value = require("plain");', 'import LocalAlias = Local.Member;'].join(
        '\n',
      );
      const view = [
        'import "plain";',
        'export { api as forwarded } from "plain";',
        'export type { Item } from "@lab/service";',
        'export * as namespace from "plain";',
        'const runtime = process;',
        'const bracket = process["cwd"];',
        'consume(process);',
        'const keys = { process: "process" };',
        'keys.process;',
        'type Query = typeof process;',
        'interface TypeOnly { [process]: string }',
        'const jsx = <process process={process} />;',
        'const shorthand = { process };',
        'function shadow(process: object) { consume(process); return process["cwd"]; }',
        'process: while (false) { break process; }',
      ].join('\n');
      await write(root, 'src/bridge.cts', bridge);
      await write(root, 'src/view.tsx', view);
      const result = await collectTypeScriptDeclarations(root);
      const references = [
        ['src/bridge.cts', 1, '"plain"', 'import-equals', 'plain', '@types/plain'],
        ['src/view.tsx', 1, '"plain"', 'import', 'plain', '@types/plain'],
        ['src/view.tsx', 2, '"plain"', 'export-from', 'plain', '@types/plain'],
        ['src/view.tsx', 3, '"@lab/service"', 'export-from', '@lab/service', '@types/lab__service'],
        ['src/view.tsx', 4, '"plain"', 'export-from', 'plain', '@types/plain'],
        ['src/view.tsx', 5, 'process', 'process', 'process', '@types/node'],
        ['src/view.tsx', 6, 'process', 'process', 'process', '@types/node'],
        ['src/view.tsx', 7, 'process', 'process', 'process', '@types/node'],
        ['src/view.tsx', 12, 'process} />', 'process', 'process', '@types/node'],
        ['src/view.tsx', 13, 'process', 'process', 'process', '@types/node'],
      ] as const;
      expect(result.claims).toEqual(
        references.map(([file, line, match, reference, specifier, owner]) => {
          const lines = (file.endsWith('.cts') ? bridge : view).split('\n');
          const column = (lines[line - 1]?.indexOf(match) ?? -1) + 1;
          const offset =
            lines.slice(0, line - 1).reduce((size, row) => size + row.length + 1, 0) + column - 1;
          return {
            file,
            reference,
            specifier,
            position: { offset, line, column },
            owner,
            declaration: 'index.d.ts',
          };
        }),
      );
    });
  }, 15000);

  it('scopes fatal syntax diagnostics and declines declarations that contain syntax errors', async () => {
    await project(async (root) => {
      await installCompiler(root);
      const provider = packagePath(root, '@types/plain', 'npm');
      await write(provider, 'package.json', '{"name":"@types/plain","types":"index.d.ts"}');
      await write(provider, 'index.d.ts', 'export declare const api: string;');
      await write(root, 'main.ts', 'import { api } from "plain";');
      await write(root, 'nested/package.json', '{"name":"nested"}');
      await write(root, 'nested/broken.ts', 'const = ;');
      await write(root, 'excluded/broken.ts', 'const = ;');
      await write(root, 'depvitals.config.json', '{"ignorePaths":["excluded"]}');
      const result = await collectTypeScriptDeclarations(root);
      expect(result.claims).toMatchObject([{ owner: '@types/plain' }]);
      await write(provider, 'index.d.ts', 'export declare const api: string; const = ;');
      await expect(collectTypeScriptDeclarations(root)).resolves.toMatchObject({ claims: [] });
      await write(root, 'main.ts', 'const = ;');
      await expect(collectTypeScriptDeclarations(root)).rejects.toThrow(/TypeScript TS.*main\.ts/u);
    });
  }, 15000);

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
      expect(result.stderr).toContain('TypeScript analysis unavailable');
      expect(result.stdout).toContain('"schemaVersion": 5');
    });
  });

  it('preserves imported source-read errors while allowing ordinary semantic errors', async () => {
    await project(async (root) => {
      await installCompiler(root);
      await write(
        root,
        'tsconfig.json',
        '{"compilerOptions":{"module":"Node16"},"files":["main.ts"]}',
      );
      await write(root, 'main.ts', 'import "./helper.js"; const typeError: number = "text";');
      const helper = join(root, 'helper.ts');
      await writeFile(helper, Buffer.from([0xc3, 0x28]));
      await expect(collectTypeScriptDeclarations(root)).rejects.toThrow(
        /Could not read TypeScript input .*helper\.ts/u,
      );
      await writeFile(helper, 'export const safe = true;');
      await expect(collectTypeScriptDeclarations(root)).resolves.toMatchObject({ claims: [] });
    });
  }, 15000);

  it('never reuses a cached compiler API under the digest of changed entry bytes', async () => {
    await project(async (root) => {
      await installCompiler(root);
      await write(root, 'main.ts', 'export const value = true;');
      const first = await collectTypeScriptDeclarations(root);
      expect(first.compiler.entrySha256).toMatch(/^[0-9a-f]{64}$/u);
      const entry = join(root, 'node_modules/typescript/lib/typescript.js');
      await appendFile(entry, '\n)');
      await expect(collectTypeScriptDeclarations(root)).rejects.toThrow(
        'Could not load the project-local TypeScript 5.9.3 compiler',
      );
    });
  }, 15000);

  it('rejects an outside include and prunes linked directories during local glob expansion', async () => {
    await project(async (root, scratch) => {
      await installCompiler(root);
      await write(root, 'src/main.ts', 'export const value = true;');
      await write(scratch, 'outside/invalid.ts', 'const = ;');
      await symlink(join(scratch, 'outside'), join(root, 'linked'), 'junction');
      await write(
        root,
        'tsconfig.json',
        '{"compilerOptions":{"module":"Node16"},"include":["src/**/*.ts","../outside/**/*.ts"]}',
      );
      await expect(collectTypeScriptDeclarations(root)).rejects.toThrow(
        'include reaches outside the selected project',
      );
      await write(
        root,
        'tsconfig.json',
        '{"compilerOptions":{"module":"Node16"},"include":["**/*.ts"],"exclude":["node_modules"]}',
      );
      await expect(collectTypeScriptDeclarations(root)).resolves.toMatchObject({ claims: [] });
    });
  }, 15000);

  it('rejects a linked imported source before reading its outside contents', async () => {
    await project(async (root, scratch) => {
      await installCompiler(root);
      await write(
        root,
        'tsconfig.json',
        '{"compilerOptions":{"module":"Node16"},"files":["main.ts"]}',
      );
      await write(root, 'main.ts', 'import "./helper.js";');
      const outside = join(scratch, 'outside.ts');
      await writeFile(outside, Buffer.from([0xc3, 0x28]));
      await symlink(outside, join(root, 'helper.ts'), 'file');
      await expect(collectTypeScriptDeclarations(root)).rejects.toThrow(
        /helper\.ts.*without symlinks/u,
      );
    });
  }, 15000);

  it('detects edits to transitive sources after program creation', async () => {
    await project(async (root) => {
      await installCompiler(root);
      await write(
        root,
        'tsconfig.json',
        '{"compilerOptions":{"module":"Node16"},"files":["main.ts"]}',
      );
      await write(root, 'main.ts', 'import "./helper.js";');
      await write(root, 'helper.ts', 'export const count = 1;');
      const { verifySources } = await openCompilerProgram(root);
      expect(() => {
        verifySources();
      }).not.toThrow();
      await write(root, 'helper.ts', 'export const count = 2;');
      expect(() => {
        verifySources();
      }).toThrow(/TypeScript source changed during collection: .*helper\.ts/u);
    });
  }, 15000);

  it('rejects unusable configs and linked project source with actionable errors', async () => {
    await project(async (root, scratch) => {
      await installCompiler(root);
      for (const [raw, diagnostic] of [
        ['{"extends":"./never-load.json"}', 'Unsupported tsconfig.json field: extends'],
        [
          '{"compilerOptions":{"module":"Node16","plugins":[{"name":"never-load"}]}}',
          'Unsupported tsconfig.json compiler option: plugins',
        ],
        ['{"compilerOptions":{"module":"ESNext"},"files":["ready.ts"]}', 'module to Node16'],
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

describe('collector publication and automatic analysis', () => {
  it('prints usage and version without opening a project', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      expect(await runCollector(['-h'])).toBe(0);
      expect(stdout).toHaveBeenCalledWith(expect.stringContaining('--output'));
      expect(await runCollector(['--version'])).toBe(0);
      expect(stdout).toHaveBeenCalledWith(expect.stringMatching(/^\d+\.\d+\.\d+\n$/u));
      for (const args of [[], ['--bad', '--output', 'file'], ['root', '--output', '-']]) {
        expect(await runCollector(args)).toBe(1);
        expect(stderr).toHaveBeenCalledWith(expect.stringContaining('Usage:'));
      }
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });
  it(
    'protects inputs, respects locks and refreshes an existing artifact',
    { timeout: 30000 },
    async () => {
      await project(async (root, scratch) => {
        await installCompiler(root);
        await write(root, 'index.ts', 'export const value=1;');
        const output = join(scratch, 'claims.json');
        const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
        try {
          for (const name of ['index.ts', 'package.json', 'node_modules/new.json']) {
            expect(await runCollector([root, '--output', join(root, name)])).toBe(1);
            expect(stderr).toHaveBeenLastCalledWith(
              expect.stringContaining('must not replace a project input'),
            );
          }
          expect(await runCollector([root, '--output', root])).toBe(1);
          await write(root, 'notes.json', '{}');
          expect(await runCollector([root, '--output', join(root, 'notes.json')])).toBe(1);
          expect(await readFile(join(root, 'notes.json'), 'utf8')).toBe('{}');
          expect(await runCollector(['--output', output, root])).toBe(0);
          const first = await readFile(output, 'utf8');
          await write(root, 'index.ts', 'export const value=2;');
          const lock = output + '.depvitals.lock';
          await mkdir(lock);
          expect(await runCollector([root, '--output', output])).toBe(1);
          expect(stderr).toHaveBeenLastCalledWith(expect.stringContaining('output is locked'));
          expect(await readFile(output, 'utf8')).toBe(first);
          await rm(lock, { recursive: true });
          expect(await runCollector([root, '--output', output])).toBe(0);
          expect(await readFile(output, 'utf8')).not.toBe(first);
        } finally {
          stderr.mockRestore();
        }
      });
    },
  );
  it(
    'distinguishes optional and strict worker failures and accepts a local compiler',
    { timeout: 30000 },
    async () => {
      await project(async (root) => {
        await write(root, 'index.ts', 'export const value=1;');
        const context = await createScanContext(root);
        expect(launch.collectAutomaticEvidence(root, context, 'auto')).toBeUndefined();
        expect(launch.collectAutomaticEvidence(root, context, 'strict')).toHaveProperty(
          'failure',
          expect.stringMatching(/TypeScript/u),
        );
        await installCompiler(root);
        const result = await runCli(['--format', 'json'], { cwd: root, version: '0.8.6' });
        expect(JSON.parse(result.stdout) as unknown).toMatchObject({
          schemaVersion: 5,
          analysis: { mode: 'typescript' },
          typescriptResolution: { compiler: { version: '5.9.3' } },
        });
      });
    },
  );
});

describe('staged v2 project graph', () => {
  const component =
    '<template>😺</template>\r\n<script lang="ts">import { api } from "plain";</script>\r\n<script setup lang="ts">\r\nimport "plain";</script>';
  async function setup(root: string, layout: 'npm' | 'pnpm'): Promise<string> {
    await installCompiler(root, layout);
    const provider = packagePath(root, '@types/plain', layout);
    await write(provider, 'package.json', '{"name":"@types/plain","types":"index.d.ts"}');
    await write(provider, 'index.d.ts', 'export declare const api:string;');
    await expose(root, '@types/plain', provider, layout);
    await write(
      root,
      'tsconfig.json',
      '{"files":[],"references":[{"path":"tools.json"},{"path":"app.json"}]}',
    );
    await write(
      root,
      'shared/base.json',
      '{"compilerOptions":{"module":"ESNext","moduleResolution":"bundler","jsx":"preserve","resolveJsonModule":true,"allowJs":true}}',
    );
    await write(root, 'app.json', '{"extends":"./shared/base.json","include":["src"]}');
    await write(
      root,
      'tools.json',
      '{"compilerOptions":{"module":"commonjs"},"files":["tool.ts"]}',
    );
    await write(root, 'tool.ts', 'import "plain";');
    await write(root, 'src/App.vue', component);
    await write(
      root,
      'vite.config.js',
      "import jsx from '@vitejs/plugin-vue-jsx'; export default {plugins:[jsx()]};",
    );
    await write(
      root,
      'src/Other.vue',
      '<script lang="tsx">import "plain"; const el=<div/>;</script>',
    );
    await write(root, 'src/main.ts', 'import "plain"; import settings from "./data.json";');
    await write(root, 'src/helper.js', 'export const helper=1;');
    await write(root, 'src/data.json', '{}');
    return join(provider, 'index.d.ts');
  }
  it.each(['npm', 'pnpm'] as const)(
    'binds manual and isolated worker claims to %s graph inputs',
    async (layout) => {
      await project(async (root, scratch) => {
        const declaration = await setup(root, layout);
        const output = join(scratch, 'artifact.json');
        expect(await runCollector([root, '--output', output], 2)).toBe(0);
        const bytes = await readFile(output);
        const artifact = parseGraphEvidence(bytes);
        expect(artifact.projects.map((row) => row.config)).toEqual([
          'app.json',
          'tools.json',
          'tsconfig.json',
        ]);
        expect(artifact.projects[0]?.bases).toEqual(['shared/base.json']);
        expect(artifact.spans.map((span) => span.language)).toEqual(['ts', 'ts', 'tsx']);
        expect(
          artifact.claims.map(({ file, project, spanIndex }) => [file, project, spanIndex]),
        ).toEqual([
          ['src/App.vue', 'app.json', 0],
          ['src/App.vue', 'app.json', 1],
          ['src/Other.vue', 'app.json', 2],
          ['src/main.ts', 'app.json', null],
          ['tool.ts', 'tools.json', null],
        ]);
        expect(artifact.claims[0]?.position.offset).toBe(component.indexOf('"plain"'));
        const bound = await createScanContext(root, {
          typescriptEvidencePath: output,
          artifactVersion: 2,
        });
        expect((await analyzeProjectDetailed(bound)).typescriptResolution?.inputSha256).toBe(
          artifact.inputSha256,
        );
        const worker = launch.collectAutomaticEvidence(root, bound, 'strict', 2);
        if (!worker || 'failure' in worker) throw new Error(worker?.failure ?? 'missing worker');
        const automated = await createScanContext(root, {
          memory: worker.bytes,
          artifactVersion: 2,
        });
        expect(automated.typescriptEvidence?.artifact.inputSha256).toBe(artifact.inputSha256);
        expect(automated.typescriptEvidence?.artifact.claims).toMatchObject(artifact.claims);
        await appendFile(declaration, '\n');
        await expect(readBoundTypeScriptEvidence(root, output, undefined, 2)).rejects.toThrow(
          'fingerprint changed',
        );
        await expect(analyzeProjectDetailed(bound)).rejects.toThrow('inputs changed');
      });
    },
    60000,
  );
  it.each(['npm', 'pnpm'] as const)(
    'runs all four modes on Vue scripts with the compiled CLI and %s layout',
    async (layout) => {
      await project(async (root, scratch) => {
        await setup(root, layout);
        const install = async (name: string, declaration: string): Promise<void> => {
          const dir = packagePath(root, name, layout);
          await write(dir, 'package.json', JSON.stringify({ name, types: 'index.d.ts' }));
          await write(dir, 'index.d.ts', declaration);
          await expose(root, name, dir, layout);
        };
        await install('bundled', 'export declare const api: string;');
        await install('@types/bundled', 'export declare const api: number;');
        await install('@types/implicit', 'declare const implicitOnly: string;');
        await install(
          '@types/node',
          'declare var process: { cwd(): string }; declare const Buffer: { from(): string };',
        );
        const provider = packagePath(root, '@types/plain', layout);
        await write(
          provider,
          'index.d.ts',
          'export declare const Component: () => null; declare global { namespace JSX { interface IntrinsicElements { "x-widget": {} } } }',
        );
        await write(provider, 'local.d.ts', 'export {};');
        await write(provider, 'outside.d.ts', 'export {};');
        await write(
          root,
          'app.json',
          JSON.stringify({
            extends: './shared/base.json',
            include: ['src/**/*.vue', 'src/**/*.ts'],
            compilerOptions: { paths: { 'plain/local': ['./missing', './src/local.ts'] } },
          }),
        );
        await write(root, 'src/local.ts', 'export {};');
        await write(root, 'tool.ts', 'import "plain/local";');
        await write(root, 'Outside.vue', '<script lang="ts">import "plain/outside";</script>');
        const tsx =
          '<script lang="tsx">import * as lib from "plain"; const view = <lib.Component />; const intrinsic = <x-widget />;</script>';
        await write(root, 'src/Other.vue', tsx);
        const script = [
          '<template>😺</template>',
          '<script lang="ts">/* é 😺 */ import "plain"; import "plain/local"; import "bundled";',
          'type Proc = typeof process; process.cwd(); Buffer.from();',
          "function local(process: { cwd: string }) { const implicitOnly = ''; return process.cwd + implicitOnly; }",
          '</script>',
          '<script setup lang="ts">',
          'import "pl\\u0061in"; import "missing-vue";',
          '</script>',
        ].join('\r\n');
        await write(root, 'src/App.vue', script);
        const output = join(scratch, 'evidence.json');
        const collector = fileURLToPath(new URL('../dist/collector/index.js', import.meta.url));
        const collect = spawnSync(process.execPath, [collector, root, '--output', output], {
          encoding: 'utf8',
        });
        expect(collect).toMatchObject({ status: 0, stdout: '', stderr: '' });
        const saved = await readFile(output);
        const artifact = parseGraphEvidence(saved);
        const scan = (...args: string[]): SpawnSyncReturns<string> =>
          spawnSync(process.execPath, [cli, root, '--format', 'json', ...args], {
            encoding: 'utf8',
            env: { ...process.env, DEPVITALS_NO_UPDATE_CHECK: '1' },
          });
        const report = (result: SpawnSyncReturns<string>): JsonReportV5 => {
          expect(result).toMatchObject({ status: 1, stderr: '' });
          return JSON.parse(result.stdout) as JsonReportV5;
        };
        const off = report(scan('--typescript', 'off'));
        const auto = report(scan('--typescript', 'auto'));
        const strict = report(scan('--typescript', 'strict'));
        const manual = report(scan('--typescript-evidence', output));
        expect(off.analysis.mode).toBe('static');
        expect(strict).toEqual(auto);
        for (const compiled of [auto, manual]) {
          expect(compiled.typescriptResolution).toMatchObject({
            artifactVersion: 2,
            inputSha256: artifact.inputSha256,
          });
          expect(compiled.findings.missingDependencies).toContain('missing-vue');
          expect(compiled.findings.unusedDevDependencies).toEqual(
            expect.arrayContaining(['@types/bundled', '@types/implicit']),
          );
          const positionAt = createSourcePositioner(script);
          const plain = compiled.packages.find((pkg) => pkg.name === '@types/plain');
          expect(
            plain?.evidence.filter(
              (row) => row.kind !== 'typescript-resolution' || row.reference !== 'symbol',
            ),
          ).toEqual([
            ...['"plain"', '"pl\\u0061in"'].map((literal) => ({
              kind: 'typescript-resolution',
              reference: 'import',
              specifier: 'plain',
              file: 'src/App.vue',
              position: positionAt(script.indexOf(literal)),
              owner: '@types/plain',
              declaration: 'index.d.ts',
            })),
            {
              kind: 'typescript-resolution',
              reference: 'import',
              specifier: 'plain',
              file: 'src/Other.vue',
              position: createSourcePositioner(tsx)(tsx.indexOf('"plain"')),
              owner: '@types/plain',
              declaration: 'index.d.ts',
            },
            {
              kind: 'typescript-resolution',
              reference: 'import',
              specifier: 'plain',
              file: 'src/main.ts',
              position: { offset: 7, line: 1, column: 8 },
              owner: '@types/plain',
              declaration: 'index.d.ts',
            },
            {
              kind: 'typescript-resolution',
              reference: 'import',
              specifier: 'plain/local',
              file: 'tool.ts',
              position: { offset: 7, line: 1, column: 8 },
              owner: '@types/plain',
              declaration: 'local.d.ts',
            },
          ]);
          for (const pkg of ['plain', 'bundled', 'missing-vue']) {
            expect(compiled.packages.find((row) => row.name === pkg)?.evidence).toEqual(
              off.packages.find((row) => row.name === pkg)?.evidence,
            );
          }
        }
        expect(
          auto.packages
            .find((pkg) => pkg.name === '@types/node')
            ?.evidence.filter((row) => row.kind === 'typescript-resolution')
            .map((row) => [row.reference, row.specifier, row.position.offset]),
        ).toEqual([
          ['symbol', 'process', script.indexOf('process;')],
          ['process', 'process', script.indexOf('process.cwd()')],
          ['symbol', 'cwd', script.indexOf('cwd()')],
          ['symbol', 'Buffer', script.indexOf('Buffer')],
          ['symbol', 'from', script.indexOf('from()')],
        ]);
        const positionInTsx = createSourcePositioner(tsx);
        for (const specifier of ['Component', 'x-widget']) {
          expect(auto.packages.find((pkg) => pkg.name === '@types/plain')?.evidence).toContainEqual(
            {
              kind: 'typescript-resolution',
              reference: 'symbol',
              specifier,
              file: 'src/Other.vue',
              position: positionInTsx(tsx.indexOf(specifier)),
              owner: '@types/plain',
              declaration: 'index.d.ts',
            },
          );
        }
        const { text: automatic } = await collectGraphEvidence(root, undefined, true);
        const parsed = parseGraphEvidence(Buffer.from(automatic), true);
        const jsxClaim = parsed.claims.find((claim) => claim.specifier === 'Component');
        if (!jsxClaim) throw new Error('Missing TSX symbol claim');
        await expect(
          readBoundTypeScriptEvidence(
            root,
            output,
            Buffer.from(
              JSON.stringify({
                ...parsed,
                claims: [{ ...jsxClaim, specifier: 'Com' }],
              }),
            ),
            2,
          ),
        ).rejects.toThrow('reference does not match source syntax');
        expect(off.findings.unusedDevDependencies).toContain('@types/plain');
        expect(await readFile(join(root, 'src/App.vue'), 'utf8')).toBe(script);
        expect(await readFile(output)).toEqual(saved);
        await rm(join(root, 'src/App.vue'));
        const stale = scan('--typescript-evidence', output);
        expect(stale).toMatchObject({ status: 1, stdout: '' });
        expect(stale.stderr).toContain('fingerprint changed');
      });
    },
    60000,
  );

  it.each([
    ['string', '<script lang="ts">import "first</script><script setup lang="ts">second";</script>'],
    [
      'comment',
      '<script lang="ts">import "plain"; /*</script><script setup lang="ts">*/ import "plain";</script>',
    ],
  ])(
    'rejects a Vue %s that spans blocks, even with zero claims',
    async (_kind, script) => {
      await project(async (root, scratch) => {
        await setup(root, 'npm');
        await write(root, 'src/App.vue', script);
        const { graph, inputSha256 } = await readTypeScriptInputs(
          root,
          undefined,
          undefined,
          false,
          true,
        );
        const virtual = [...(graph?.virtual.values() ?? [])].find(
          (row) => row.file === 'src/App.vue',
        );
        if (!graph || !virtual) throw new Error('Missing test script');
        const reference = script.indexOf('import "') + 'import '.length;
        const specifier = virtual.text.slice(reference + 1, script.indexOf('";'));
        const output = join(scratch, 'unbound.json');
        const claim = {
          file: virtual.file,
          reference: 'import',
          specifier,
          position: { offset: reference, line: 1, column: reference + 1 },
          owner: '@types/plain',
          declaration: 'index.d.ts',
          project: 'app.json',
          spanIndex: virtual.indices[0],
        };
        for (const claims of [[], [claim]]) {
          await writeFile(
            output,
            JSON.stringify({
              artifactVersion: 2,
              compiler: graphCompiler,
              config: graph.config,
              inputSha256,
              projects: graph.projects,
              spans: graph.spans,
              claims,
            }),
          );
          await expect(readBoundTypeScriptEvidence(root, output, undefined, 2)).rejects.toThrow(
            'could not bind references in src/App.vue',
          );
        }
        await expect(collectGraphEvidence(root)).rejects.toThrow('Invalid Vue script block');
      });
    },
    30000,
  );

  it('rejects a declaration under a different installation or a false package identity', async () => {
    await project(async (root, scratch) => {
      const provider = await setup(root, 'npm');
      await write(dirname(provider), 'node_modules/other/index.d.ts', 'export {};');
      await write(root, 'node_modules/@types/implicit/package.json', '{"name":"other"}');
      await write(root, 'node_modules/@types/implicit/index.d.ts', 'export {};');
      await symlink(
        join(root, 'node_modules/@types/implicit/index.d.ts'),
        join(dirname(provider), 'linked.d.ts'),
        'file',
      );
      const { text } = await collectGraphEvidence(root);
      const artifact = parseGraphEvidence(Buffer.from(text));
      const claim = artifact.claims[0];
      if (!claim) throw new Error('Missing test claim');
      const output = join(scratch, 'unowned.json');
      for (const [mutation, diagnostic] of [
        [{ owner: '@types/implicit' }, 'invalid declaration owner'],
        [{ declaration: 'node_modules/other/index.d.ts' }, 'unowned declaration input'],
        [{ declaration: 'linked.d.ts' }, 'unowned declaration input'],
      ] as const) {
        await writeFile(
          output,
          JSON.stringify({ ...artifact, claims: [{ ...claim, ...mutation }] }),
        );
        await expect(readBoundTypeScriptEvidence(root, output, undefined, 2)).rejects.toThrow(
          diagnostic,
        );
      }
    });
  }, 30000);

  it('rejects stale inputs, edits and source coverage gaps before use', async () => {
    await project(async (root, scratch) => {
      await setup(root, 'npm');
      const output = join(scratch, 'saved.json');
      const { text, verifySources } = await collectGraphEvidence(root);
      await writeFile(output, text);
      const read = (): ReturnType<typeof readBoundTypeScriptEvidence> =>
        readBoundTypeScriptEvidence(root, output, undefined, 2);
      for (const name of [
        'shared/base.json',
        'tools.json',
        'src/App.vue',
        'src/helper.js',
        'src/data.json',
        'package.json',
      ]) {
        const file = join(root, name);
        const original = await readFile(file);
        await appendFile(file, ' ');
        await expect(read()).rejects.toThrow('fingerprint changed');
        await writeFile(file, original);
      }
      await write(root, 'src/new.ts', '');
      await expect(verifySources()).rejects.toThrow('changed during collection');
      await expect(read()).rejects.toThrow('fingerprint changed');
      await rm(join(root, 'src/new.ts'));
      const artifact = parseGraphEvidence(Buffer.from(text));
      const [first, second, ...others] = artifact.spans;
      if (!first || !second) throw new Error('Missing paired spans');
      expect(() =>
        parseGraphEvidence(
          Buffer.from(
            JSON.stringify({
              ...artifact,
              spans: [
                first,
                second,
                { ...second, start: second.end, end: second.end + 1 },
                ...others,
              ],
            }),
          ),
        ),
      ).toThrow('invalid graph span');
      for (const edited of [
        { ...artifact, extra: 1 },
        { ...artifact, spans: [] },
        { ...artifact, projects: artifact.projects.slice().reverse() },
        {
          ...artifact,
          claims: artifact.claims.map((claim) => ({ ...claim, project: 'tools.json' })),
        },
        {
          ...artifact,
          claims: artifact.claims.map((claim) => ({
            ...claim,
            position: { ...claim.position, line: 55 },
          })),
        },
        { ...artifact, compiler: { ...artifact.compiler, entrySha256: '0'.repeat(64) } },
      ]) {
        await writeFile(output, JSON.stringify(edited));
        await expect(read()).rejects.toThrow();
      }
      await writeFile(output, text);
      await rm(join(root, 'src/helper.js'));
      await expect(read()).rejects.toThrow('fingerprint changed');
    });
  }, 60000);
  it('binds zero claims, rejects v1 and preserves auto, strict and off behavior', async () => {
    await project(async (root) => {
      await installCompiler(root);
      await write(root, 'main.ts', 'export const value=1;');
      const output = join(root, 'artifact.json');
      const options = { cwd: root, version: '0.9.0', artifactVersion: 2 as const };
      expect(await runCollector([root, '--output', output], 2)).toBe(0);
      expect(parseGraphEvidence(await readFile(output)).claims).toEqual([]);
      const result = await runCli(['--typescript-evidence', output, '--format', 'json'], options);
      expect(result.stderr).toBe('');
      expect(result.stdout).toContain('"artifactVersion": 2');
      expect(await runCollector([root, '--output', output], 2)).toBe(0);
      const entry = join(root, 'node_modules/typescript/lib/typescript.js');
      const original = await readFile(entry);
      await appendFile(entry, '\n');
      await expect(readBoundTypeScriptEvidence(root, output, undefined, 2)).rejects.toThrow(
        'Unverified graph compiler',
      );
      await writeFile(entry, original);
      await writeFile(output, '{"artifactVersion":1}');
      const legacy = await runCli(['--typescript-evidence', output], options);
      expect(legacy.stdout).toBe('');
      expect(legacy.stderr).toContain('Regenerate');
      await write(root, 'tsconfig.json', '{"references":[{"path":"missing.json"}]}');
      const auto = await runCli(['--typescript', 'auto'], options);
      expect(auto.stderr.match(/Continuing with static analysis/gu)).toHaveLength(1);
      expect(auto.stdout).not.toBe('');
      expect(await runCli(['--typescript', 'strict'], options)).toMatchObject({
        exitCode: 1,
        stdout: '',
      });
      expect((await runCli(['--typescript', 'off'], options)).stderr).toBe('');
    });
  }, 60000);
  it('rejects virtual collisions and statements split across blocks', async () => {
    await project(async (root) => {
      await setup(root, 'npm');
      await rm(join(root, 'vite.config.js'));
      const inputs = await readTypeScriptInputs(root, undefined, undefined, false, true);
      expect(inputs.graph?.spans.map((span) => span.language)).toEqual(['ts', 'ts']);
      await write(root, 'src/App.vue.ts', '');
      await expect(collectGraphEvidence(root)).rejects.toThrow('Conflicting virtual');
      await rm(join(root, 'src/App.vue.ts'));
      await write(
        root,
        'src/App.vue',
        '<script lang="ts">import</script><script setup lang="ts">"plain";</script>',
      );
      await expect(collectGraphEvidence(root)).rejects.toThrow('Invalid Vue script block');
    });
  }, 30000);
});

describe('staged v2 nested project inputs', () => {
  it('resolves a nested rootDir and binds listed JSON without granting source credit', async () => {
    await project(async (root, scratch) => {
      await installCompiler(root);
      await write(root, 'tsconfig.json', '{"files":[],"references":[{"path":"app"}]}');
      await write(
        root,
        'app/tsconfig.json',
        JSON.stringify({
          compilerOptions: { module: 'commonjs', rootDir: './src', resolveJsonModule: true },
          files: ['src/main.ts', 'src/data.json', 'src/data.json', 'src/a.ts'],
        }),
      );
      await write(
        root,
        'app/src/main.ts',
        'import data = require("./data.json"); export const n = data.n;',
      );
      await write(root, 'app/src/a.ts', 'export const a = 1;');
      await write(root, 'app/src/data.json', '{"n":1}');
      const { text, verifySources } = await collectGraphEvidence(root);
      await verifySources();
      const artifact = parseGraphEvidence(Buffer.from(text));
      expect(artifact.projects[0]?.files).toEqual([
        'app/src/a.ts',
        'app/src/data.json',
        'app/src/main.ts',
      ]);
      expect(artifact.claims).toEqual([]);
      const output = join(scratch, 'artifact.json');
      await writeFile(output, text);
      const bound = await readBoundTypeScriptEvidence(root, output, undefined, 2);
      expect(bound.artifact).toEqual(artifact);
      await write(root, 'app/src/data.json', '{"n":2}');
      await expect(verifySources()).rejects.toThrow('changed during collection');
      await expect(readBoundTypeScriptEvidence(root, output, undefined, 2)).rejects.toThrow(
        'fingerprint changed',
      );
    });
  }, 30000);

  it('rejects missing, ignored, nested and disabled JSON roots', async () => {
    await project(async (root) => {
      await write(root, 'main.ts', 'export {};');
      await write(root, 'depvitals.config.json', '{"ignorePaths":["ignored.json"]}');
      await write(root, 'child/package.json', '{}');
      for (const name of ['ignored.json', 'child/data.json', 'data.json'])
        await write(root, name, '{}');
      for (const name of ['missing.json', 'ignored.json', 'child/data.json', 'data.json']) {
        await write(
          root,
          'tsconfig.json',
          JSON.stringify({
            compilerOptions: { module: 'commonjs', resolveJsonModule: name !== 'data.json' },
            files: ['main.ts', name],
          }),
        );
        await expect(readTypeScriptInputs(root, undefined, undefined, false, true)).rejects.toThrow(
          'outside the collector fingerprint',
        );
      }
    });
  });
});

describe('staged v2 Vue source isolation', () => {
  it('keeps import-free components separate and preserves Unicode line breaks and UTF-16 offsets', async () => {
    await project(async (root, scratch) => {
      await installCompiler(root);
      await write(root, 'tsconfig.json', '{"compilerOptions":{"module":"commonjs"}}');
      await write(
        root,
        'node_modules/@types/node/package.json',
        '{"name":"@types/node","types":"index.d.ts"}',
      );
      await write(
        root,
        'node_modules/@types/node/index.d.ts',
        'declare var process: { cwd(): string };',
      );
      await write(root, 'A.vue', '<script lang="ts">const process = {};</script>');
      const source =
        '<template>😺\u2028text\u2029</template><script lang="ts">process.cwd();</script>';
      await write(root, 'B.vue', source);
      const { text } = await collectGraphEvidence(root);
      const artifact = parseGraphEvidence(Buffer.from(text));
      expect(artifact.claims).toMatchObject([
        {
          file: 'B.vue',
          owner: '@types/node',
          reference: 'process',
          position: {
            offset: source.indexOf('process'),
            line: 3,
            column: source.indexOf('process') - source.lastIndexOf('\u2029'),
          },
        },
      ]);
      const output = join(scratch, 'claims.json');
      await writeFile(output, text);
      expect((await readBoundTypeScriptEvidence(root, output, undefined, 2)).artifact).toEqual(
        artifact,
      );

      // Ordinary CommonJS scripts must still share the configured global scope.
      await rm(join(root, 'A.vue'));
      await rm(join(root, 'B.vue'));
      await write(root, 'A.ts', 'const process = {};');
      await write(root, 'B.ts', 'process.cwd();');
      expect(
        parseGraphEvidence(Buffer.from((await collectGraphEvidence(root)).text)).claims,
      ).toEqual([]);
    });
  }, 30000);
  it('shares Next output exclusions, path resolution and stale configuration checks with the scanner', async () => {
    await project(async (root, scratch) => {
      await installCompiler(root);
      await write(
        root,
        'package.json',
        JSON.stringify({
          scripts: { build: 'next build' },
          dependencies: { next: '15.3.2', react: '19.1.0', 'react-dom': '19.1.0', unused: '1' },
        }),
      );
      await write(
        root,
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            module: 'esnext',
            moduleResolution: 'bundler',
            jsx: 'preserve',
            paths: { '@/*': ['src/*'] },
          },
          include: ['**/*.ts', '**/*.tsx', 'target/types/**/*.ts'],
        }),
      );
      await write(
        root,
        'next.config.mjs',
        "export default {distDir:'target',pageExtensions:['view.tsx']};",
      );
      await write(
        root,
        'src/app/page.view.tsx',
        "import '@/lib'; import 'missing'; export default function Home(){return <div/>}",
      );
      await write(root, 'src/lib.ts', 'export {};');
      await write(root, 'next-env.d.ts', '/// <reference types="next" />');
      await write(
        root,
        'target/types/app/page.ts',
        "// File: /project/src/app/page.view.tsx\nimport * as entry from '../../../src/app/page.view.js'\nimport type { ResolvingMetadata } from 'next/dist/lib/metadata/types/metadata-interface.js'\ntype TEntry = typeof import('../../../src/app/page.view.js')\ncheckFields<Diff<{},TEntry>>()\n",
      );
      const output = join(scratch, 'next-evidence.json');
      expect(await runCollector([root, '--output', output], 2)).toBe(0);
      const artifact = parseGraphEvidence(await readFile(output));
      expect(artifact.projects[0]?.files).toEqual([
        'next-env.d.ts',
        'src/app/page.view.tsx',
        'src/lib.ts',
      ]);
      for (const context of [
        await createScanContext(root),
        await createScanContext(root, { typescriptEvidencePath: output, artifactVersion: 2 }),
      ]) {
        const result = await analyzeProjectDetailed(context);
        expect(result.config.ignorePaths).toEqual(['target']);
        expect(result.findings).toMatchObject({
          unusedDependencies: ['unused'],
          missingDependencies: ['missing'],
        });
      }
      await appendFile(join(root, 'next.config.mjs'), '\n');
      await expect(readBoundTypeScriptEvidence(root, output, undefined, 2)).rejects.toThrow(
        'fingerprint changed',
      );
    });
  }, 30000);
  it('binds a Vue-only TSX graph even when React is active in the same Vite config', async () => {
    await project(async (root) => {
      await installCompiler(root);
      await write(
        root,
        'tsconfig.json',
        '{"compilerOptions":{"module":"commonjs","jsx":"preserve"},"include":["src"]}',
      );
      await write(
        root,
        'vite.config.js',
        "import react from '@vitejs/plugin-react'; import vueJsx from '@vitejs/plugin-vue-jsx';export default {plugins:[react(),vueJsx()]};",
      );
      await write(
        root,
        'src/Only.vue',
        '<script lang="tsx">import "plain"; import "missing-vue-import"; const el=<div/>;</script>',
      );
      await write(
        root,
        'src/Badge.vue',
        '<script lang="jsx">export default () => <b>{import("missing-badge")}</b></script>',
      );
      await write(root, 'src/External.vue', '<script lang="ts" src="missing-external"/>');
      const { text } = await collectGraphEvidence(root);
      const context = await createScanContext(root, {
        memory: Buffer.from(text),
        artifactVersion: 2,
      });
      const analysis = await analyzeProjectDetailed(context);
      expect(parseGraphEvidence(Buffer.from(text)).spans.map((span) => span.file)).toEqual([
        'src/Only.vue',
      ]);
      expect(analysis.findings.missingDependencies).toEqual(
        expect.arrayContaining(['missing-badge', 'missing-external']),
      );
      expect(analysis.findings.unusedDependencies).not.toContain('plain');
      expect(analysis.findings.missingDependencies).toContain('missing-vue-import');
      expect(analysis.packages.find((pkg) => pkg.name === 'plain')?.evidence).toMatchObject([
        { kind: 'source', file: 'src/Only.vue' },
      ]);
    });
  }, 30000);
  it('credits imports only in verified TSX spans and keeps the legacy scanner unchanged', async () => {
    await project(async (root, scratch) => {
      await installCompiler(root);
      await write(
        root,
        'tsconfig.json',
        '{"compilerOptions":{"module":"commonjs","jsx":"preserve"},"include":["src"]}',
      );
      await write(
        root,
        'vite.config.js',
        "import jsx from '@vitejs/plugin-vue-jsx'; export default {plugins:[jsx()]};",
      );
      const source =
        '<template>😺\u2028</template><script lang="tsx">import "plain"; const view: unknown = <div>import "decoy"</div>;</script>';
      await write(root, 'src/Only.vue', source);
      await write(root, 'outside.vue', '<script lang="tsx">import "bundled";</script>');
      await write(root, 'src/main.ts', 'export {};');
      const output = join(scratch, 'artifact.json');
      expect(await runCollector([root, '--output', output], 2)).toBe(0);
      const context = await createScanContext(root, {
        typescriptEvidencePath: output,
        artifactVersion: 2,
      });
      const analysis = await analyzeProjectDetailed(context);
      expect(analysis.findings.unusedDependencies).not.toContain('plain');
      expect(analysis.findings.unusedDependencies).toContain('bundled');
      expect(analysis.findings.missingDependencies).not.toContain('decoy');
      expect(analysis.packages.find((pkg) => pkg.name === 'plain')?.evidence).toMatchObject([
        {
          kind: 'source',
          file: 'src/Only.vue',
          position: { offset: source.indexOf('"plain"'), line: 2 },
        },
      ]);
      const legacy = join(scratch, 'legacy.json');
      expect(await runCollector([root, '--output', legacy], 1)).toBe(0);
      const v1 = await createScanContext(root, { typescriptEvidencePath: legacy });
      expect((await analyzeProjectDetailed(v1)).findings.unusedDependencies).toContain('plain');
    });
  }, 30000);
});

it.each([1, 2] as const)(
  'keeps the bound Next inventory for v%i artifacts',
  async (version) => {
    await project(async (root, scratch) => {
      await installCompiler(root);
      await write(
        root,
        'package.json',
        JSON.stringify({ scripts: { build: 'next build' }, dependencies: { next: '15.3.2' } }),
      );
      await write(root, 'next.config.js', "module.exports={distDir:'target'}");
      await write(root, 'pages/index.ts', 'export default function Home(){return null;}');
      await write(root, 'target/x.ts', "import 'authored';");
      await write(
        root,
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: { module: 'CommonJS' },
          include: version === 1 ? ['pages/**/*.ts'] : ['**/*.ts'],
        }),
      );
      const output = join(scratch, 'evidence.json');
      expect(await runCollector([root, '--output', output], version)).toBe(0);
      const context = await createScanContext(root, {
        typescriptEvidencePath: output,
        artifactVersion: version,
      });
      const result = await analyzeProjectDetailed(context);
      expect(result.findings.missingDependencies).toContain('authored');
      if (version === 2)
        expect(parseGraphEvidence(await readFile(output)).projects[0]?.files).toContain(
          'target/x.ts',
        );
    });
  },
  30000,
);

it.each(['default', 'json'] as const)(
  'keeps Next compiler inventory with %s includes',
  async (mode) => {
    await project(async (root, scratch) => {
      await installCompiler(root);
      await write(
        root,
        'package.json',
        JSON.stringify({ scripts: { build: 'next build' }, dependencies: { next: '15.3.2' } }),
      );
      await write(root, 'next.config.js', "module.exports={distDir:'target'}");
      await write(root, 'pages/index.ts', 'export default function Home(){return null;}');
      const json = mode === 'json';
      await write(
        root,
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: { module: 'commonjs', resolveJsonModule: json },
          include: json ? ['pages/**/*.ts', '**/*.json'] : undefined,
        }),
      );
      const file = json ? 'target/x.json' : 'target/x.ts';
      await write(root, file, json ? '{"value":1}' : "import 'authored';");
      const output = join(scratch, 'next-evidence.json');
      expect(await runCollector([root, '--output', output], 2)).toBe(0);
      const context = await createScanContext(root, {
        typescriptEvidencePath: output,
        artifactVersion: 2,
      });
      expect(context.config.ignorePaths).toEqual([]);
      if (!json)
        expect(parseGraphEvidence(await readFile(output)).projects[0]?.files).toContain(file);
      await appendFile(join(root, file), ' ');
      await expect(readBoundTypeScriptEvidence(root, output, undefined, 2)).rejects.toThrow(
        'fingerprint changed',
      );
    });
  },
  30000,
);

it('retains Angular JSON glob inputs in the compiler fingerprint', async () => {
  await project(async (root) => {
    await installCompiler(root);
    await write(
      root,
      'angular.json',
      JSON.stringify({
        version: 1,
        projects: {
          shop: {
            projectType: 'application',
            root: '',
            sourceRoot: 'src',
            architect: {
              build: {
                builder: '@angular/build:application',
                options: {
                  tsConfig: 'tsconfig.json',
                  browser: 'src/main.ts',
                  outputPath: 'release',
                  deleteOutputPath: false,
                },
              },
            },
          },
        },
      }),
    );
    await write(
      root,
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: { module: 'Node16', resolveJsonModule: true },
        files: ['src/main.ts'],
        include: ['**/*.json'],
      }),
    );
    await write(root, 'src/main.ts', "import data from '../release/data.json'; console.log(data);");
    await write(root, 'release/data.json', '{"value":1}');
    const { text } = await collectGraphEvidence(root);
    const context = await createScanContext(root, {
      memory: Buffer.from(text),
      artifactVersion: 2,
    });
    expect(context.config.ignorePaths).toEqual([]);
  });
}, 30000);
