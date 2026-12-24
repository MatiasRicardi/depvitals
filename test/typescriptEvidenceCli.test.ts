import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import Ajv from 'ajv';
import { describe, expect, it, vi } from 'vitest';

import { runCliEntry } from '../src/cli/entry.js';
import { graphCompiler as compiler } from '../src/collector/artifact.js';
import { readTypeScriptInputs } from '../src/collector/inputs.js';
import type { JsonReportV5 } from '../src/reporters/jsonReporter.js';

const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const schemaUrl = new URL('../schemas/report-v5.schema.json', import.meta.url);

function run(
  cwd: string,
  args: readonly string[],
  preload: readonly string[] = [],
): SpawnSyncReturns<string> {
  const result = spawnSync(process.execPath, [...preload, cli, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, DEPVITALS_NO_UPDATE_CHECK: '1' },
  });
  expect(result.error).toBeUndefined();
  return result;
}

async function fixture(
  check: (scratch: string, root: string, artifactFile: string) => void | Promise<void>,
  empty = false,
): Promise<void> {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'depvitals-opt-in-')));
  const root = join(scratch, 'project');
  try {
    await mkdir(root);
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'opt-in',
        dependencies: { plain: '1', 'vue-runtime': '1' },
        devDependencies: { '@types/plain': '1' },
      }),
    );
    await writeFile(join(root, 'tsconfig.json'), '{"compilerOptions":{"module":"Node16"}}');
    const text = 'import type { Shape } from "plain";';
    await writeFile(join(root, 'main.ts'), text);
    await writeFile(join(root, 'App.vue'), '<script>import "vue-runtime";</script>');
    const artifactFile = join(scratch, 'evidence file.json');
    const install = join(root, 'node_modules');
    await cp(
      dirname(createRequire(import.meta.url).resolve('typescript/package.json')),
      join(install, 'typescript'),
      { recursive: true },
    );
    const provider = join(install, '@types/plain');
    await mkdir(provider, { recursive: true });
    await writeFile(join(provider, 'package.json'), '{"name":"@types/plain","types":"index.d.ts"}');
    await writeFile(join(provider, 'index.d.ts'), 'export interface Shape {}');
    const { inputSha256, graph } = await readTypeScriptInputs(
      root,
      undefined,
      undefined,
      false,
      true,
    );
    if (!graph) throw new Error('Expected project graph');
    const offset = text.indexOf('"plain"');
    await writeFile(
      artifactFile,
      JSON.stringify({
        artifactVersion: 2,
        projects: graph.projects,
        spans: graph.spans,
        inputSha256,
        compiler,
        config: 'tsconfig.json',
        claims: empty
          ? []
          : [
              {
                file: 'main.ts',
                project: 'tsconfig.json',
                spanIndex: null,
                reference: 'import',
                specifier: 'plain',
                position: { offset, line: 1, column: offset + 1 },
                owner: '@types/plain',
                declaration: 'index.d.ts',
              },
            ],
      }),
    );
    await check(scratch, root, artifactFile);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

describe('public TypeScript evidence CLI', () => {
  it('selects v5 for an explicit relative artifact, including scan diagnostics and explain', async () => {
    const schema = JSON.parse(await readFile(schemaUrl, 'utf8')) as object;
    const validate = new Ajv().compile(schema);
    await fixture((scratch) => {
      const defaultResult = run(scratch, ['project', '--typescript', 'off', '--format', 'json']);
      expect(defaultResult).toMatchObject({ status: 1, stderr: '' });
      expect(JSON.parse(defaultResult.stdout) as unknown).toMatchObject({
        schemaVersion: 5,
        analysis: { mode: 'static' },
      });

      const result = run(scratch, [
        '--typescript-evidence',
        'evidence file.json',
        'project',
        '--format',
        'json',
        '--diagnostics',
      ]);
      expect(result).toMatchObject({ status: 0, stderr: '' });
      const scan = JSON.parse(result.stdout) as JsonReportV5;
      expect(validate(scan), JSON.stringify(validate.errors)).toBe(true);
      expect(scan).toMatchObject({
        schemaVersion: 5,
        analysis: { mode: 'typescript' },
        typescriptResolution: { compiler },
        diagnostics: { sourceFilesScanned: 2 },
      });
      expect(scan.packages.find(({ name }) => name === 'vue-runtime')?.evidence[0]).toMatchObject({
        kind: 'source',
        file: 'App.vue',
      });
      const explain = run(scratch, [
        'project',
        '--explain',
        '@types/plain',
        '--typescript-evidence',
        'evidence file.json',
        '--format',
        'json',
      ]);
      expect(explain).toMatchObject({ status: 0, stderr: '' });
      const report = JSON.parse(explain.stdout) as JsonReportV5;
      expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
      expect(report).toMatchObject({
        schemaVersion: 5,
        analysis: { mode: 'typescript' },
        typescriptResolution: scan.typescriptResolution,
        query: { packageName: '@types/plain', known: true },
        packages: [{ evidence: [{ kind: 'typescript-resolution', owner: '@types/plain' }] }],
      });
      expect(report).not.toHaveProperty('diagnostics');
      const terminal = run(scratch, [
        'project',
        '--explain',
        '@types/plain',
        '--typescript-evidence',
        'evidence file.json',
      ]);
      expect(terminal.status).toBe(0);
      expect(terminal.stdout).toContain('typescript-resolution');
    });
  });

  it('selects v5 even when the validated artifact has no claims', async () => {
    await fixture((scratch, root, path) => {
      const result = run(scratch, [root, '--typescript-evidence', path, '--format', 'json']);
      expect(result).toMatchObject({ status: 1, stderr: '' });
      expect(JSON.parse(result.stdout) as unknown).toMatchObject({
        schemaVersion: 5,
        analysis: { mode: 'typescript' },
        findings: { unusedDevDependencies: ['@types/plain'] },
      });
    }, true);
  });

  it('rejects bad flags before reads and fails on missing, malformed or stale evidence', async () => {
    await fixture(async (scratch, root, path) => {
      expect(run(scratch, ['--help']).stdout).toContain('--typescript-evidence <path>');
      for (const [args, message] of [
        [['--typescript-evidence'], 'requires a value'],
        [['--typescript-evidence', 'a', '--typescript-evidence', 'b'], 'only once'],
        [['--typescript-evidence=a'], 'Unknown option'],
        [['--typescript-evidence', 'missing', '--help'], '--help must be used alone'],
        [
          ['--typescript-evidence', 'missing', '--diagnostics', '--explain', 'plain'],
          'cannot be combined',
        ],
      ] as const) {
        const result = run(scratch, args);
        expect(result).toMatchObject({ status: 1, stdout: '' });
        expect(result.stderr).toContain(message);
      }
      const args = [root, '--format', 'json', '--typescript-evidence'];
      const missing = run(scratch, [...args, 'missing']);
      expect(missing).toMatchObject({ status: 1, stdout: '' });
      expect(
        missing.stderr.startsWith(`Invalid TypeScript evidence at ${join(scratch, 'missing')}:`),
      ).toBe(true);
      await writeFile(join(root, 'main.ts'), 'export {};');
      const stale = run(scratch, [...args, path]);
      expect(stale).toMatchObject({ status: 1, stdout: '' });
      expect(stale.stderr.startsWith(`Invalid TypeScript evidence at ${path}:`)).toBe(true);
      expect(stale.stderr).toContain('fingerprint changed');
      await writeFile(path, '{');
      const malformed = run(scratch, [...args, path]);
      expect(malformed).toMatchObject({ status: 1, stdout: '' });
      expect(malformed.stderr.startsWith(`Invalid TypeScript evidence at ${path}:`)).toBe(true);
      const explained = run(scratch, [...args, path, '--explain', '@types/plain']);
      expect(explained).toMatchObject({ status: 1, stdout: '', stderr: malformed.stderr });
    });
  });

  it('bypasses the notifier even for opted-in interactive terminal scans', async () => {
    await fixture(async (scratch, root, path) => {
      const updateNotice = vi.fn();
      const stdout = vi.fn();
      const stderr = vi.fn();
      const status = await runCliEntry([root, '--typescript-evidence', path], {
        cwd: scratch,
        version: '0.8.0',
        env: {},
        updateNotice,
        stdout: { isTTY: true, write: stdout },
        stderr: { isTTY: true, write: stderr },
      });
      expect(status).toBe(0);
      expect(stdout).toHaveBeenCalledWith(expect.stringContaining('No dependency issues'));
      expect(stderr).not.toHaveBeenCalled();
      expect(updateNotice).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['--help', 'EPIPE'],
    ['--version', 'ENOTCONN'],
  ] as const)('keeps collector %s successful on disconnected output (%s)', (flag, code) => {
    const collector = fileURLToPath(new URL('../dist/collector/index.js', import.meta.url));
    const disconnect = `process.stdout.write = () => {
      queueMicrotask(() => process.stdout.emit('error',
        Object.assign(new Error('disconnect'), {code:${JSON.stringify(code)}})));
      return true;
    };`;
    const result = spawnSync(
      process.execPath,
      ['--import', 'data:text/javascript,' + encodeURIComponent(disconnect), collector, flag],
      { encoding: 'utf8', timeout: 10000 },
    );
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ status: 0, signal: null, stdout: '', stderr: '' });
  });

  it.each([
    ['EPIPE', 0],
    ['ENOTCONN', 1],
  ] as const)('retains the v5 scan status after output disconnects (%s)', async (code, status) => {
    await fixture(async (scratch, root, path) => {
      const preload = join(scratch, 'disconnect.mjs');
      await writeFile(
        preload,
        `process.stdout.write = () => {
        queueMicrotask(() => process.stdout.emit('error', Object.assign(new Error('disconnect'), {code:${JSON.stringify(code)}})));
        return true;
      };`,
      );
      const result = run(
        scratch,
        [root, '--typescript-evidence', path, '--format', 'json'],
        ['--import', pathToFileURL(preload).href],
      );
      expect(result).toMatchObject({ status, signal: null, stdout: '', stderr: '' });
    }, status === 1);
  });
});
