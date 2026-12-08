import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { encodeTypeScriptEvidence } from '../../../src/collector/artifact.js';
import { readTypeScriptInputs } from '../../../src/collector/inputs.js';
import {
  analyzeProjectDetailed,
  projectPackageExplanation,
  type PackageExplanation,
} from '../../../src/core/analyzeProject.js';
import {
  sortedUniqueEvidence,
  type TypeScriptClaim,
  type TypeScriptResolutionEvidence,
} from '../../../src/core/evidence.js';
import { createScanContext } from '../../../src/core/scanContext.js';
import { createJsonReport } from '../../../src/reporters/jsonReporter.js';
import { formatTerminalExplanation } from '../../../src/reporters/terminalReporter.js';
import type * as evidenceReader from '../../../src/scanner/typescriptEvidence.js';

const validation = vi.hoisted(() => ({
  after: undefined as (() => Promise<void>) | undefined,
}));

vi.mock('../../../src/scanner/typescriptEvidence.js', async (importOriginal) => {
  const actual = await importOriginal<typeof evidenceReader>();
  return {
    ...actual,
    readBoundTypeScriptEvidence: async (
      ...args: Parameters<typeof actual.readBoundTypeScriptEvidence>
    ): ReturnType<typeof actual.readBoundTypeScriptEvidence> => {
      const bound = await actual.readBoundTypeScriptEvidence(...args);
      await validation.after?.();
      return bound;
    },
  };
});

const source = [
  'import { demo } from "demo";',
  'import type { Shape } from "shape";',
  'import "node:fs";',
  'process.cwd();',
  'import "ignored";',
  'import "@types/ordered";',
  'import "bundled";',
  'import "peer";',
  'import "optional";',
].join('\n');

function claim(
  specifier: string,
  owner: string,
  reference: TypeScriptClaim['reference'] = 'import',
  declaration = 'index.d.ts',
): TypeScriptClaim {
  const offset = source.indexOf(reference === 'process' ? specifier : '"' + specifier + '"');
  const prefix = source.slice(0, offset);
  return {
    file: 'src/main.ts',
    reference,
    specifier,
    owner,
    declaration,
    position: {
      offset,
      line: prefix.split('\n').length,
      column: offset - prefix.lastIndexOf('\n'),
    },
  };
}

const compiler = { name: 'typescript', version: '5.9.3', entrySha256: 'a'.repeat(64) } as const;
const ordinary = claim('demo', '@types/demo');
const typeOnly = claim('shape', '@types/shape');
const nodeBuiltin = claim('node:fs', '@types/node', 'import', 'fs.d.ts');
const processGlobal = claim('process', '@types/node', 'process', 'process.d.ts');
const processDeclaration = claim('process', '@types/node', 'process', 'globals.d.ts');
const allClaims = [
  claim('optional', '@types/optional'),
  claim('peer', '@types/peer'),
  processGlobal,
  processDeclaration,
  claim('@types/ordered', '@types/ordered'),
  claim('ignored', '@types/ignored'),
  nodeBuiltin,
  typeOnly,
  ordinary,
];

async function fixture(
  run: (root: string, path: string, fingerprint: string) => Promise<void>,
): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'depvitals-typescript-facts-')));
  const path = join(root, 'typescript-evidence.json');
  try {
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src/main.ts'), source);
    await writeFile(join(root, 'src/helper.ts'), 'export const helper = true;');
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'attribution-fixture',
        type: 'module',
        dependencies: { demo: '1', bundled: '1', ignored: '1', peer: '1', optional: '1' },
        devDependencies: {
          '@types/demo': '1',
          '@types/Demo': '1',
          '@types/node': '1',
          '@types/shape': '1',
          '@types/bundled': '1',
          '@types/implicit': '1',
          '@types/ignored': '1',
          '@types/ignored-extra': '1',
          '@types/ordered': '1',
        },
        peerDependencies: { '@types/peer': '1' },
        optionalDependencies: { '@types/optional': '1' },
        scripts: { check: 'npx @types/ordered' },
      }),
    );
    await writeFile(
      join(root, 'tsconfig.json'),
      '{"compilerOptions":{"module":"Node16","types":["ordered"]}}',
    );
    await writeFile(
      join(root, 'depvitals.config.json'),
      '{"ignoreDependencies":["@types/ignored"]}',
    );
    const { inputSha256 } = await readTypeScriptInputs(root);
    await run(root, path, inputSha256);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

async function writeArtifact(
  path: string,
  inputSha256: string,
  claims: readonly TypeScriptClaim[],
): Promise<void> {
  await writeFile(
    path,
    encodeTypeScriptEvidence({ compiler, config: 'tsconfig.json', claims }, inputSha256),
  );
}

describe('TypeScript attribution in the analysis pipeline', () => {
  it('credits exact declared owners, retains distinct evidence and preserves query-local results', async () => {
    await fixture(async (root, path, inputSha256) => {
      await writeArtifact(path, inputSha256, allClaims);
      const baseline = await analyzeProjectDetailed(await createScanContext(root));
      expect(baseline).not.toHaveProperty('typescriptResolution');
      expect(baseline.findings.unusedDevDependencies).toContain('@types/demo');

      const context = await createScanContext(root, { typescriptEvidencePath: path });
      const result = await analyzeProjectDetailed(context);
      expect(result.typescriptResolution).toEqual({
        artifactVersion: 1,
        compiler,
        config: 'tsconfig.json',
        inputSha256,
      });
      expect(result.findings).toEqual({
        unusedDependencies: [],
        unusedDevDependencies: [
          '@types/Demo',
          '@types/bundled',
          '@types/ignored-extra',
          '@types/implicit',
        ],
        missingDependencies: ['shape'],
      });
      expect(result.findings.missingDependencies).toEqual(baseline.findings.missingDependencies);

      const explanation = (name: string): PackageExplanation =>
        projectPackageExplanation(result, name);
      for (const reference of [ordinary, typeOnly]) {
        const used = explanation(reference.owner);
        expect(used.exitCode).toBe(0);
        expect(used.packages[0]).toMatchObject({
          status: 'used',
          evidence: [{ kind: 'typescript-resolution', ...reference }],
        });
        expect(used.typescriptResolution).toEqual(result.typescriptResolution);
        expect(used.findings.missingDependencies).toEqual([]);
      }
      expect(explanation('shape')).toMatchObject({
        exitCode: 1,
        findings: { missingDependencies: ['shape'] },
      });
      expect(explanation('@types/bundled').exitCode).toBe(1);
      expect(explanation('@types/implicit').exitCode).toBe(1);
      expect(explanation('@types/unknown')).toMatchObject({ exitCode: 1, query: { known: false } });

      const excluded = explanation('@types/ignored');
      expect(excluded.exitCode).toBe(0);
      expect(excluded.packages[0]).toMatchObject({
        status: 'excluded',
        underlyingFindings: [],
        findings: [],
        evidence: [{ kind: 'typescript-resolution', ...claim('ignored', '@types/ignored') }],
      });
      for (const [owner, group] of [
        ['@types/peer', 'peerDependencies'],
        ['@types/optional', 'optionalDependencies'],
      ] as const) {
        expect(explanation(owner).packages[0]).toMatchObject({
          status: 'used',
          declaredIn: [group],
          evidence: [{ kind: 'typescript-resolution', owner }],
        });
      }
      const ordered = explanation('@types/ordered').packages[0].evidence.map((item) => item.kind);
      expect(ordered).toEqual(['source', 'script', 'config', 'typescript-resolution']);

      const node = explanation('@types/node');
      expect(node.packages[0].evidence).toEqual(
        [nodeBuiltin, processDeclaration, processGlobal].map((entry) => ({
          kind: 'typescript-resolution',
          ...entry,
        })),
      );
      expect(formatTerminalExplanation(node)).toContain(
        'typescript-resolution "src/main.ts":4:1 process "process" → "@types/node" "process.d.ts"',
      );
      expect(() => createJsonReport({ mode: 'explain', result: node }, '0.7.0')).toThrow(
        'requires JSON report v4',
      );
    });
  });

  it('uses the manifest, policy and tsconfig captured with the validated fingerprint', async () => {
    await fixture(async (root, path, inputSha256) => {
      await writeArtifact(path, inputSha256, [ordinary]);
      validation.after = async () => {
        await writeFile(join(root, 'package.json'), '{"name":"replacement","type":"commonjs"}');
        await writeFile(join(root, 'depvitals.config.json'), '{"ignorePaths":["src"]}');
        await writeFile(join(root, 'tsconfig.json'), '{"compilerOptions":{"module":"Node16"}}');
      };
      try {
        const context = await createScanContext(root, { typescriptEvidencePath: path });
        expect(context.manifest.name).toBe('attribution-fixture');
        expect(context.config.ignorePaths).toEqual([]);
        expect(
          context.configEvidence.some(
            ({ packageName, evidence }) =>
              packageName === '@types/ordered' && evidence.detector === 'typescript',
          ),
        ).toBe(true);
        const result = await analyzeProjectDetailed(context);
        expect(projectPackageExplanation(result, '@types/demo').packages[0].status).toBe('used');
      } finally {
        validation.after = undefined;
      }
    });
  });

  it('keeps artifact selection explicit and rejects an undeclared owner before analyzing facts', async () => {
    await fixture(async (root, path, inputSha256) => {
      await writeFile(path, 'invalid artifact');
      const baseline = await analyzeProjectDetailed(await createScanContext(root));
      expect(createJsonReport({ mode: 'scan', result: baseline }, '0.7.0').schemaVersion).toBe(3);
      await expect(createScanContext(root, { typescriptEvidencePath: path })).rejects.toThrow(
        'Invalid TypeScript evidence',
      );
      await writeArtifact(path, inputSha256, [{ ...ordinary, owner: '@types/undeclared' }]);
      await expect(createScanContext(root, { typescriptEvidencePath: path })).rejects.toThrow(
        'undeclared owner @types/undeclared',
      );

      await writeArtifact(path, inputSha256, []);
      const empty = await analyzeProjectDetailed(
        await createScanContext(root, { typescriptEvidencePath: path }),
      );
      expect(empty.findings).toEqual(baseline.findings);
      expect(empty.typescriptResolution?.inputSha256).toBe(inputSha256);
      expect(() => createJsonReport({ mode: 'scan', result: empty }, '0.7.0')).toThrow(
        'requires JSON report v4',
      );
    });
  });

  it.each(['claimed edit', 'unclaimed edit', 'added source', 'deleted source'] as const)(
    'rejects a %s between artifact validation and source analysis',
    async (change) => {
      await fixture(async (root, path, inputSha256) => {
        await writeArtifact(path, inputSha256, [ordinary]);
        const context = await createScanContext(root, { typescriptEvidencePath: path });
        if (change === 'claimed edit') {
          await writeFile(join(root, 'src/main.ts'), source + '\nexport {};');
        } else if (change === 'unclaimed edit') {
          await writeFile(join(root, 'src/helper.ts'), 'export const helper = false;');
        } else if (change === 'added source') {
          await writeFile(join(root, 'src/added.ts'), 'export {};');
        } else {
          await rm(join(root, 'src/main.ts'));
        }
        await expect(analyzeProjectDetailed(context)).rejects.toThrow(
          /Invalid TypeScript evidence.*changed before analysis/u,
        );
      });
    },
  );

  it('deduplicates exact TypeScript facts without collapsing different declaration paths', () => {
    const first: TypeScriptResolutionEvidence = {
      kind: 'typescript-resolution',
      ...processDeclaration,
    };
    const second: TypeScriptResolutionEvidence = {
      kind: 'typescript-resolution',
      ...processGlobal,
    };
    expect(sortedUniqueEvidence([second, first, { ...first }])).toEqual([first, second]);
  });
});
