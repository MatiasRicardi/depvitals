import type * as fs from 'node:fs/promises';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { runCli } from '../src/cli/runCli.js';
import { graphCompiler, typeScriptEvidenceByteLimit } from '../src/collector/artifact.js';
import { readTypeScriptInputs } from '../src/collector/inputs.js';
import type * as configFile from '../src/config/readConfigFile.js';
import type * as moduleSpecifiers from '../src/scanner/moduleSpecifiers.js';
import {
  parseTypeScriptEvidence,
  readTypeScriptEvidence,
  type TypeScriptEvidence,
} from '../src/scanner/typescriptEvidence.js';
import { TypeScriptEvidenceError } from '../src/scanner/typescriptEvidenceError.js';

const readHooks = vi.hoisted(() => ({
  beforeBind: undefined as (() => void) | undefined,
  beforeRealpath: undefined as ((path: string) => Promise<void>) | undefined,
  afterRead: undefined as ((path: string) => Promise<void>) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    realpath: async (path: string): Promise<string> => {
      await readHooks.beforeRealpath?.(path);
      return actual.realpath(path);
    },
    readFile: async (path: string, encoding?: BufferEncoding): Promise<string | Buffer> => {
      const result = await actual.readFile(path, encoding);
      await readHooks.afterRead?.(path);
      return result;
    },
  };
});

// The root compiler config is read from a checked descriptor, not fs.readFile(path).
vi.mock('../src/config/readConfigFile.js', async (importOriginal) => {
  const actual = await importOriginal<typeof configFile>();
  return {
    readConfigFile: async (...args: Parameters<typeof actual.readConfigFile>): Promise<Buffer> => {
      const result = await actual.readConfigFile(...args);
      await readHooks.afterRead?.(args[0]);
      return result;
    },
  };
});

vi.mock('../src/scanner/moduleSpecifiers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof moduleSpecifiers>();
  return {
    ...actual,
    collectTypeScriptReferences: (
      ...args: Parameters<typeof actual.collectTypeScriptReferences>
    ) => {
      readHooks.beforeBind?.();
      return actual.collectTypeScriptReferences(...args);
    },
  };
});

const file = 'src/main.tsx';
const source = [
  '\uFEFFimport type { Something } from "d\\u0065mo";',
  'export * from "demo";',
  'import type Thing = require("demo");',
  'const icon = <b title="process">process{process["cwd"]()}</b>;',
  'const result = {process};',
  '/* 😺 */ const run = process;',
  'const match = enabled ? process : null;',
  'const nested = {value: process};',
  'const text = "require(\'demo\') process";',
  '// process',
  'const key = {process: false, process() {}};',
  'let member = obj.process;',
  'type Hidden = typeof process;',
  'process: while (false) { break process; }',
  'require("demo");',
  'function f(process: unknown, fallback = process) {}',
  'export {process};',
  'import {process as runtime} from "node:process";',
  'const jsx = <process />;',
  'class C { process; field = process; }',
  'const {process} = runtime;',
  'const {value = process} = runtime;',
  'const x = 0, process = runtime;',
  'const args = [...process.argv];',
  'const env = {...process.env};',
  'class Modified { readonly process; readonly field = process; }',
  'function* process() { yield 1; }',
  'function* values() { yield process.argv; }',
  'let hidden: typeof process;',
  'let typed: typeof process = process;',
  'let complex: Record<string, typeof process>, other: typeof process = process;',
  'let callback: () => typeof process = () => process;',
  'let beforeAsi: typeof process',
  'process.argv;',
  'const computed = predicate ? left : process;',
  'const { value: destructured }: typeof process = process;',
  'const product = factory.function * process;',
  'for (let counter: typeof process = process; false;) {}',
  'for (const arg of enabled ? [] : process.argv) {}',
  'for (const key in enabled ? {} : process.env) {}',
  'while (false) { break; } process.cwd();',
  'while (false) { continue; } process.cwd();',
  'settings.type',
  'process.argv;',
  'obj.const',
  'process.cwd();',
  'const process = 1;',
  'process: while (false) { continue process; }',
  'for (const key in first, enabled ? {} : process.env) {}',
].join('\r\n');

type Claim = TypeScriptEvidence['claims'][number];

function claim(
  line: number,
  prefix: string,
  reference: Claim['reference'],
  specifier = 'demo',
): Claim {
  const row = source.split('\r\n')[line - 1] ?? '';
  const start =
    source
      .split('\r\n')
      .slice(0, line - 1)
      .join('\r\n').length + (line > 1 ? 2 : 0);
  const offset = row.indexOf(prefix) + prefix.length;
  return {
    file,
    reference,
    specifier,
    position: { offset: start + offset, line, column: offset + 1 },
    owner: reference === 'process' ? '@types/node' : '@types/demo',
    declaration: 'index.d.ts',
  };
}

const first = claim(1, 'from ', 'import');
const second = claim(2, 'from ', 'export-from');
const claims: readonly Claim[] = [
  first,
  second,
  claim(3, 'require(', 'import-equals'),
  claim(4, 'process{', 'process', 'process'),
  claim(5, '{', 'process', 'process'),
  claim(6, '= ', 'process', 'process'),
  claim(7, '? ', 'process', 'process'),
  claim(8, 'value: ', 'process', 'process'),
  claim(20, 'field = ', 'process', 'process'),
  claim(22, 'value = ', 'process', 'process'),
  claim(24, '[...', 'process', 'process'),
  claim(25, '{...', 'process', 'process'),
  claim(26, 'field = ', 'process', 'process'),
  claim(28, 'yield ', 'process', 'process'),
  claim(30, '= ', 'process', 'process'),
  claim(31, '= ', 'process', 'process'),
  claim(32, '= () => ', 'process', 'process'),
  claim(34, '', 'process', 'process'),
  claim(35, 'left : ', 'process', 'process'),
  claim(36, '= ', 'process', 'process'),
  claim(37, '* ', 'process', 'process'),
  claim(38, '= ', 'process', 'process'),
  claim(39, ': ', 'process', 'process'),
  claim(40, ': ', 'process', 'process'),
  claim(41, '} ', 'process', 'process'),
  claim(42, '} ', 'process', 'process'),
  claim(44, '', 'process', 'process'),
  claim(46, '', 'process', 'process'),
  claim(49, ': ', 'process', 'process'),
];

function envelope(
  inputSha256 = 'a'.repeat(64),
  rows: readonly Claim[] = claims,
): TypeScriptEvidence {
  return {
    artifactVersion: 1,
    compiler: { name: 'typescript', version: '5.9.3', entrySha256: 'b'.repeat(64) },
    config: 'tsconfig.json',
    inputSha256,
    claims: rows,
  };
}

function bytes(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value));
}

async function fixture(
  check: (
    root: string,
    path: string,
    artifact: TypeScriptEvidence,
    scratch: string,
  ) => Promise<void>,
): Promise<void> {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'depvitals-evidence-reader-')));
  const root = join(scratch, 'project');
  const path = join(scratch, 'evidence.json');
  try {
    await mkdir(join(root, 'src'), { recursive: true });
    await mkdir(join(root, 'ignored'));
    await mkdir(join(root, 'nested'));
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'reader-fixture',
        type: 'module',
        devDependencies: { '@types/demo': '1', '@types/node': '1' },
      }),
    );
    await writeFile(
      join(root, 'tsconfig.json'),
      '{"compilerOptions":{"module":"Node16","jsx":"preserve"}}',
    );
    await writeFile(join(root, 'depvitals.config.json'), '{"ignorePaths":["ignored"]}');
    await writeFile(join(root, 'nested/package.json'), '{}');
    for (const entry of [file, 'ignored/main.tsx', 'nested/main.tsx']) {
      await writeFile(join(root, entry), source);
    }
    const input = await readTypeScriptInputs(root);
    const artifact = envelope(input.inputSha256);
    await writeFile(path, bytes(artifact));
    await check(root, path, artifact, scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

describe('version 1 TypeScript evidence reader', () => {
  it('binds exact syntax and UTF-16 positions without an installed compiler or dependencies', async () => {
    await fixture(async (root, path, artifact) => {
      await expect(readTypeScriptEvidence(root, path)).resolves.toEqual(artifact);
      const extra = { ...first, declaration: 'types/other.d.mts' };
      const multi = { ...artifact, claims: [first, extra, ...claims.slice(1)] };
      await writeFile(path, bytes(multi));
      await expect(readTypeScriptEvidence(root, path)).resolves.toEqual(multi);
      const empty = { ...artifact, claims: [] };
      await writeFile(path, bytes(empty));
      await expect(readTypeScriptEvidence(root, path)).resolves.toEqual(empty);
    });
  });

  it('rejects unavailable, linked, oversized and invalidly encoded artifact files', async () => {
    await fixture(async (root, path, artifact, scratch) => {
      const link = join(scratch, 'linked.json');
      await symlink(path, link, 'file');
      await expect(readTypeScriptEvidence(root, link)).rejects.toThrow(
        /TypeScript evidence.*symlink/u,
      );
      await expect(readTypeScriptEvidence(root, join(scratch, 'missing.json'))).rejects.toThrow(
        'TypeScript evidence',
      );
      await writeFile(path, Buffer.alloc(typeScriptEvidenceByteLimit + 1));
      await expect(readTypeScriptEvidence(root, path)).rejects.toThrow('8 MiB');
      await writeFile(path, Buffer.from([0xff]));
      await expect(readTypeScriptEvidence(root, path)).rejects.toThrow(/utf-8/iu);
      await writeFile(path, '\uFEFF' + JSON.stringify(artifact));
      await expect(readTypeScriptEvidence(root, path)).rejects.toThrow('without BOM');
    });
  });

  it.each(['package.json', 'tsconfig.json', file, 'reference binding'])(
    'reports an internal failure in %s as unexpected',
    async (input) => {
      await fixture(async (root, path, _artifact, scratch) => {
        const bug = new TypeError('internal reader failure');
        readHooks.afterRead = (readPath) => {
          if (readPath === join(root, input)) throw bug;
          return Promise.resolve();
        };
        if (input === 'reference binding')
          readHooks.beforeBind = () => {
            throw bug;
          };
        try {
          await expect(readTypeScriptEvidence(root, path)).rejects.toBe(bug);
          await writeFile(
            path,
            bytes({
              ..._artifact,
              artifactVersion: 2,
              compiler: graphCompiler,
              projects: [{ config: 'tsconfig.json', bases: [], references: [], files: [file] }],
              spans: [],
              claims: _artifact.claims
                .slice(0, 1)
                .map((c) => ({ ...c, project: 'tsconfig.json', spanIndex: null })),
            }),
          );
          const result = await runCli([root, '--typescript-evidence', path, '--format', 'json'], {
            cwd: scratch,
            version: '0.8.0',
          });
          expect(result).toEqual({
            exitCode: 1,
            stdout: '',
            stderr: `Unexpected error while analyzing project ${root}: ${bug.message}\n`,
          });
        } finally {
          readHooks.afterRead = undefined;
          readHooks.beforeBind = undefined;
        }
      });
    },
  );

  it('preserves the evidence diagnostic for expected project-input errors', async () => {
    await fixture(async (root, path) => {
      await writeFile(join(root, 'package.json'), '{');
      await expect(readTypeScriptEvidence(root, path)).rejects.toThrow(TypeScriptEvidenceError);
      await expect(readTypeScriptEvidence(root, path)).rejects.toThrow('is not valid JSON');
    });
    await fixture(async (root, path) => {
      await rm(join(root, 'tsconfig.json'));
      await expect(readTypeScriptEvidence(root, path)).rejects.toThrow(TypeScriptEvidenceError);
      await expect(readTypeScriptEvidence(root, path)).rejects.toThrow(
        'regular root tsconfig.json',
      );
    });
  });

  it('validates strict JSON, exact keys, field limits and canonical claim ordering', () => {
    const raw = JSON.stringify(envelope());
    expect(() => parseTypeScriptEvidence(Buffer.from(raw.slice(0, -1)))).toThrow(SyntaxError);
    expect(() =>
      parseTypeScriptEvidence(Buffer.from(raw.replace('"offset":', '"off\\u0073et":0,"offset":'))),
    ).toThrow('duplicate JSON member');
    expect(() => parseTypeScriptEvidence(bytes({ ...envelope(), extra: true }))).toThrow(
      'invalid artifact fields',
    );
    expect(() =>
      parseTypeScriptEvidence(
        bytes({ ...envelope(), compiler: { ...envelope().compiler, version: '5.9.2' } }),
      ),
    ).toThrow('invalid compiler identity');
    const invalid: readonly [readonly Claim[], string][] = [
      [[second, first], 'out-of-order'],
      [[first, first], 'duplicate'],
      [[first, { ...first, owner: '@types/node' }], 'conflicting owners'],
      [[{ ...first, file: '../main.ts' }], 'invalid claim source'],
      [[{ ...first, declaration: 'C:/file.d.ts' }], 'invalid claim source'],
      [[{ ...first, declaration: 'file.ts' }], 'invalid claim source'],
      [[{ ...first, specifier: 'é'.repeat(513) }], 'invalid claim reference'],
      [
        [{ ...first, position: { ...first.position, offset: Number.MAX_SAFE_INTEGER + 1 } }],
        'invalid claim position',
      ],
    ];
    for (const [rows, diagnostic] of invalid) {
      expect(() => parseTypeScriptEvidence(bytes(envelope(undefined, rows)))).toThrow(diagnostic);
    }
    expect(() =>
      parseTypeScriptEvidence(
        bytes({ ...envelope(), claims: Array.from({ length: 50_001 }, () => null) }),
      ),
    ).toThrow('50,000');
  });

  it('rejects added, edited and removed inputs and a different project root', async () => {
    await fixture(async (root, path, _artifact, scratch) => {
      const added = join(root, 'src/added.ts');
      await writeFile(added, 'export {};');
      await expect(readTypeScriptEvidence(root, path)).rejects.toThrow('fingerprint changed');
      await rm(added);
      await writeFile(join(root, file), 'export {};');
      await expect(readTypeScriptEvidence(root, path)).rejects.toThrow('fingerprint changed');
      await rm(join(root, file));
      await expect(readTypeScriptEvidence(root, path)).rejects.toThrow('fingerprint changed');
      const other = join(scratch, 'other');
      await mkdir(other);
      await writeFile(join(other, 'package.json'), '{}');
      await writeFile(join(other, 'tsconfig.json'), '{}');
      await expect(readTypeScriptEvidence(other, path)).rejects.toThrow('fingerprint changed');
    });
  });

  it('rejects a root replaced by a link between directory selection and canonicalization', async () => {
    await fixture(async (root, path, _artifact, scratch) => {
      readHooks.beforeRealpath = async (selected) => {
        if (selected !== root) return;
        readHooks.beforeRealpath = undefined;
        const moved = join(scratch, 'moved-project');
        await rename(root, moved);
        await symlink(moved, root, 'junction');
      };
      try {
        await expect(readTypeScriptEvidence(root, path)).rejects.toThrow(
          'selected project root changed',
        );
      } finally {
        readHooks.beforeRealpath = undefined;
      }
    });
  });

  it.each(['edit', 'add', 'delete'] as const)(
    'rejects an input %s after the reader has captured the original source bytes',
    async (change) => {
      await fixture(async (root, path) => {
        const sourcePath = join(root, file);
        readHooks.afterRead = async (selected) => {
          if (selected !== sourcePath) return;
          readHooks.afterRead = undefined;
          if (change === 'edit') await writeFile(sourcePath, 'export {};');
          if (change === 'add') await writeFile(join(root, 'src/added.ts'), 'export {};');
          if (change === 'delete') await rm(sourcePath);
        };
        try {
          await expect(readTypeScriptEvidence(root, path)).rejects.toThrow(
            'project inputs changed during validation',
          );
        } finally {
          readHooks.afterRead = undefined;
        }
      });
    },
  );

  it('rejects linked, excluded or nested claim paths and undeclared owners', async () => {
    await fixture(async (root, path, artifact) => {
      await symlink(join(root, file), join(root, 'src/linked.tsx'), 'file');
      for (const file of ['src/linked.tsx', 'ignored/main.tsx', 'nested/main.tsx']) {
        await writeFile(path, bytes({ ...artifact, claims: [{ ...first, file }] }));
        await expect(readTypeScriptEvidence(root, path)).rejects.toThrow('ineligible source');
      }
      await writeFile(
        path,
        bytes({ ...artifact, claims: [{ ...first, owner: '@types/missing' }] }),
      );
      await expect(readTypeScriptEvidence(root, path)).rejects.toThrow('undeclared owner');
    });
  });

  it('rejects mislocated references, syntax lookalikes and incorrect positions', async () => {
    await fixture(async (root, path, artifact) => {
      const variants: readonly Claim[] = [
        { ...first, reference: 'export-from' },
        { ...first, specifier: 'other' },
        claim(9, "demo') ", 'process', 'process'),
        claim(10, '// ', 'process', 'process'),
        claim(11, '{', 'process', 'process'),
        claim(11, 'false, ', 'process', 'process'),
        claim(12, 'obj.', 'process', 'process'),
        claim(13, 'typeof ', 'process', 'process'),
        claim(14, '', 'process', 'process'),
        claim(14, 'break ', 'process', 'process'),
        claim(15, 'require(', 'import-equals'),
        claim(16, 'f(', 'process', 'process'),
        claim(17, '{', 'process', 'process'),
        claim(18, '{', 'process', 'process'),
        claim(19, '<', 'process', 'process'),
        claim(20, 'C { ', 'process', 'process'),
        claim(21, '{', 'process', 'process'),
        claim(23, '0, ', 'process', 'process'),
        claim(26, 'readonly ', 'process', 'process'),
        claim(27, 'function* ', 'process', 'process'),
        claim(29, 'typeof ', 'process', 'process'),
        claim(30, 'typeof ', 'process', 'process'),
        claim(31, 'Record<string, typeof ', 'process', 'process'),
        claim(31, 'other: typeof ', 'process', 'process'),
        claim(32, '() => typeof ', 'process', 'process'),
        claim(33, 'typeof ', 'process', 'process'),
        claim(36, '}: typeof ', 'process', 'process'),
        claim(38, 'typeof ', 'process', 'process'),
        claim(47, 'const ', 'process', 'process'),
        claim(48, 'continue ', 'process', 'process'),
      ];
      for (const variant of variants) {
        await writeFile(path, bytes({ ...artifact, claims: [variant] }));
        await expect(readTypeScriptEvidence(root, path), JSON.stringify(variant)).rejects.toThrow(
          'does not match source syntax',
        );
      }
      await writeFile(
        path,
        bytes({
          ...artifact,
          claims: [
            { ...first, position: { ...first.position, column: first.position.column + 1 } },
          ],
        }),
      );
      await expect(readTypeScriptEvidence(root, path)).rejects.toThrow('incorrect source position');
    });
  });
});
