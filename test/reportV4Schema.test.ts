import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';

import { sourceDiscoveryDefaults } from '../src/scanner/sourceFiles.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const ajvPath = dirname(createRequire(import.meta.url).resolve('ajv/package.json'));

type Fact = {
  kind: string;
  file: string;
  reference: string;
  specifier: string;
  owner: string;
  declaration: string;
  position: { offset: number; line: number; column: number };
};
type Package = { name: string; declaredIn: string[]; evidence: Fact[] };
type Example = {
  typescriptResolution?: { config: string; compiler: { entrySha256: string } };
  packages: [Package, Package, ...Package[]];
  scope: { ignorePaths: string[]; sourceExtensions: string[]; excludedDirectories: string[] };
  findings: { unusedDependencies: string[] };
  counts: { unusedDevDependencies: number };
};

async function readExample(name: string, version = 4): Promise<string> {
  return readFile(join(root, 'schemas', 'examples', `v${String(version)}`, name + '.json'), 'utf8');
}

function firstFact(pkg: Package): Fact {
  const first = pkg.evidence[0];
  if (first === undefined) throw new Error('The example needs a compiler fact');
  return first;
}

async function sandbox(
  run: (
    verify: (
      version: 3 | 4,
      stdout: string | Buffer,
      stderr: string | Buffer,
      status: string,
    ) => Promise<SpawnSyncReturns<string>>,
  ) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'depvitals-v4-verifier-'));
  try {
    const schemas = join(dir, 'node_modules/depvitals/schemas');
    await mkdir(schemas, { recursive: true });
    for (const [version, script] of [
      [3, 'verify-report.mjs'],
      [4, 'verify-report-v4.mjs'],
    ] as const) {
      const schema = `report-v${String(version)}.schema.json`;
      await copyFile(join(root, 'schemas', schema), join(schemas, schema));
      await copyFile(join(root, 'docs/examples/ci', script), join(dir, String(version) + '.mjs'));
    }
    await symlink(ajvPath, join(dir, 'node_modules/ajv'), 'junction');
    await run(async (version, stdout, stderr, status) => {
      const artifacts = [
        ['stdout', stdout],
        ['stderr', stderr],
        ['status', status],
      ] as const;
      const paths = await Promise.all(
        artifacts.map(async ([name, text]): Promise<string> => {
          const path = join(dir, name);
          await writeFile(path, text);
          return path;
        }),
      );
      const result = spawnSync(process.execPath, [join(dir, String(version) + '.mjs'), ...paths], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 10000,
      });
      expect(result.error).toBeUndefined();
      return result;
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('staged v4 report', () => {
  it('compiles with the locked validator and accepts both explanation shapes', async () => {
    const ajv = new Ajv();
    const schema = JSON.parse(
      await readFile(join(root, 'schemas/report-v4.schema.json'), 'utf8'),
    ) as object;
    const validate = ajv.compile(schema);
    for (const name of ['explain-typescript-used', 'explain-typescript-excluded']) {
      const explanation: unknown = JSON.parse(await readExample(name));
      expect(validate(explanation), JSON.stringify(validate.errors)).toBe(true);
    }
  });

  it('checks informational ownership and accepts previous unused reports with hints', async () => {
    await sandbox(async (verify) => {
      for (const version of [3, 4] as const) {
        const clean = JSON.parse(await readExample('scan-clean', version)) as Example;
        const name = 'ui';
        const pkg = {
          name,
          declaredIn: ['dependencies'],
          status: 'externally-used',
          excluded: false,
          underlyingFindings: [],
          findings: [],
          evidence: [],
        };
        const hint = {
          packageName: name,
          reason: 'bower-duplicate',
          file: 'index.html',
          value: 'bower_components/UI/app.js',
        };
        const report = { ...clean, legacyHints: [hint], packages: [...clean.packages, pkg] };
        expect((await verify(version, JSON.stringify(report), '', '0\n')).status).toBe(0);
        for (const change of [
          { packageName: 'other' },
          { value: 'bower_components/other/app.js' },
          { reason: 'grunt-jit' },
        ]) {
          expect(
            (
              await verify(
                version,
                JSON.stringify({ ...report, legacyHints: [{ ...hint, ...change }] }),
                '',
                '0\n',
              )
            ).status,
          ).toBe(2);
        }
        const old = {
          ...report,
          findings: { ...report.findings, unusedDependencies: [name] },
          counts: { ...report.counts, unusedDependencies: 1 },
          packages: [
            ...clean.packages,
            {
              ...pkg,
              status: 'unused',
              findings: ['unusedDependencies'],
              underlyingFindings: ['unusedDependencies'],
            },
          ],
        };
        expect((await verify(version, JSON.stringify(old), '', '1\n')).status).toBe(1);
      }
    });
  });

  it('preserves complete outcomes and rejects crossed report versions and channels', async () => {
    await sandbox(async (verify) => {
      const clean = await readExample('scan-clean');
      const findings = await readExample('scan-findings');
      const diagnostic = await readExample('scan-diagnostics');
      expect(await verify(4, clean, '', '0\n')).toMatchObject({
        status: 0,
        stdout: 'DepVitals scan passed.\n',
        stderr: '',
      });
      for (const file of [findings, diagnostic]) {
        expect(await verify(4, file, '', '1\n')).toMatchObject({ status: 1, stdout: '' });
      }
      expect(await verify(4, '', 'could not scan\n', '1\n')).toMatchObject({
        status: 1,
        stdout: '',
      });
      expect((await verify(4, clean, '', '1\n')).status).toBe(2);
      expect((await verify(4, clean, 'stray output', '0\n')).status).toBe(2);
      expect((await verify(4, clean, '', '0\r\n')).status).toBe(2);
      expect((await verify(4, Buffer.from([0xff]), '', '0\n')).status).toBe(2);
      expect((await verify(4, clean, Buffer.from([0xff]), '0\n')).status).toBe(2);
      const legacy = await readExample('scan-findings', 3);
      expect((await verify(4, legacy, '', '1\n')).status).toBe(2);
      expect((await verify(3, findings, '', '1\n')).status).toBe(2);
      expect((await verify(3, legacy, '', '1\n')).status).toBe(1);
      expect(
        (await verify(4, await readExample('explain-typescript-used'), '', '0\n')).status,
      ).toBe(2);
    });
  });

  it('ignores additive properties on inherited evidence and retains semantic identity', async () => {
    const clean = JSON.parse(await readExample('scan-clean')) as Example;
    const demo = clean.packages[1];
    const source = firstFact(demo);
    const annotatedSource = {
      ...source,
      extraInfo: 'annotation',
      position: { ...source.position, extraInfo: 'annotation' },
    };
    const evidence = [
      annotatedSource,
      {
        kind: 'script',
        file: 'package.json',
        pointer: '/scripts/test',
        command: 'demo',
        via: 'direct',
        occurrence: 0,
        extraInfo: 'annotation',
      },
      {
        kind: 'config',
        file: 'package.json',
        pointer: '/jest/preset',
        value: 'demo',
        detector: 'jest',
        extraInfo: 'annotation',
      },
    ];
    await sandbox(async (verify) => {
      const annotated = { ...clean, packages: [clean.packages[0], { ...demo, evidence }] };
      expect(await verify(4, JSON.stringify(annotated), '', '0\n')).toMatchObject({
        status: 0,
        stderr: '',
      });

      evidence.splice(1, 0, { ...annotatedSource, extraInfo: 'different annotation' });
      const duplicate = await verify(4, JSON.stringify(annotated), '', '0\n');
      expect(duplicate.status).toBe(2);
      expect(duplicate.stderr).toContain('Duplicate semantic evidence');
    });
  });

  it('matches source discovery for dotfiles and pins the fixed excluded directories', async () => {
    const clean = JSON.parse(await readExample('scan-clean')) as Example;
    expect([...clean.scope.excludedDirectories, 'bower_components'].sort()).toEqual(
      sourceDiscoveryDefaults().excludedDirectories,
    );
    await sandbox(async (verify) => {
      const fact = firstFact(clean.packages[0]);
      fact.file = 'src/.hidden.ts';
      expect((await verify(4, JSON.stringify(clean), '', '0\n')).status).toBe(0);

      for (const file of ['.ts', 'src/.ts', 'node_modules/pkg/main.ts']) {
        fact.file = file;
        const result = await verify(4, JSON.stringify(clean), '', '0\n');
        expect(result.status, file).toBe(2);
        expect(result.stderr).toContain('outside the effective scan scope');
      }

      clean.scope.excludedDirectories = clean.scope.excludedDirectories.filter(
        (name) => name !== 'node_modules',
      );
      const tampered = await verify(4, JSON.stringify(clean), '', '0\n');
      expect(tampered.status).toBe(2);
      expect(tampered.stderr).toContain('fixed v4 scan scope');
    });
  });

  it('rejects invalid provenance, shape, ownership, scope, ordering and counts', async () => {
    const changes: Record<string, (report: Example) => void> = {
      'missing header': (report) => {
        delete report.typescriptResolution;
      },
      'wrong compiler digest': (report) => {
        if (report.typescriptResolution !== undefined)
          report.typescriptResolution.compiler.entrySha256 = 'A'.repeat(64);
      },
      'header includes claims': (report) => {
        Object.assign(report.typescriptResolution ?? {}, { claims: [] });
      },
      'unknown compiler field': (report) => {
        Object.assign(report.typescriptResolution?.compiler ?? {}, { extraInfo: 'annotation' });
      },
      'wrong owner': (report) => {
        firstFact(report.packages[0]).owner = '@types/elsewhere';
      },
      'undeclared owner': (report) => {
        report.packages[0].declaredIn = [];
      },
      'unsafe source path': (report) => {
        firstFact(report.packages[0]).file = '../main.ts';
      },
      'wrong declaration extension': (report) => {
        firstFact(report.packages[0]).declaration = 'index.ts';
      },
      'unsafe declaration path': (report) => {
        firstFact(report.packages[0]).declaration = 'C:/index.d.ts';
      },
      'declaration as source': (report) => {
        firstFact(report.packages[0]).file = 'src/main.d.ts';
      },
      'oversized UTF-8 specifier': (report) => {
        firstFact(report.packages[0]).specifier = 'é'.repeat(513);
      },
      'unsafe source position': (report) => {
        firstFact(report.packages[0]).position.offset = Number.MAX_SAFE_INTEGER + 1;
      },
      'unknown evidence field': (report) => {
        Object.assign(firstFact(report.packages[0]), { rawPath: '/machine/path' });
      },
      'unknown position field': (report) => {
        Object.assign(firstFact(report.packages[0]).position, { end: 50 });
      },
      'excluded source': (report) => {
        report.scope.ignorePaths.push('src');
      },
      'unsupported source extension': (report) => {
        report.scope.sourceExtensions = ['.js'];
      },
      'duplicate fact': (report) => {
        report.packages[0].evidence.push(firstFact(report.packages[0]));
      },
      'out-of-order declaration facts': (report) => {
        report.packages[1].evidence.reverse();
      },
      'conflicting owner for one occurrence': (report) => {
        const first = firstFact(report.packages[0]);
        report.packages[1].evidence.unshift({ ...first, owner: '@types/node' });
      },
      'inconsistent source position': (report) => {
        const first = firstFact(report.packages[1]);
        report.packages[1].evidence.push({
          ...first,
          declaration: 'z.d.ts',
          position: { ...first.position, column: 2 },
        });
      },
      'wrong counts': (report) => {
        report.counts.unusedDevDependencies = 0;
      },
    };
    const findings = await readExample('scan-findings');
    await sandbox(async (verify) => {
      for (const [label, change] of Object.entries(changes)) {
        const doc = JSON.parse(findings) as Example;
        change(doc);
        const result = await verify(4, JSON.stringify(doc), '', '1\n');
        expect(result.status, label).toBe(2);
        expect(result.stdout, label).toBe('');
      }
    });
  }, 15000);
});
