import { readFileSync, readdirSync } from 'node:fs';

import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';

const schemas = new URL('../schemas/', import.meta.url);
const examples = new URL('examples/', schemas);
const examplesV3 = new URL('v3/', examples);
const ajv = new Ajv({ allErrors: true });
const schema = (version: 1 | 2 | 3): object =>
  JSON.parse(
    readFileSync(new URL(`report-v${String(version)}.schema.json`, schemas), 'utf8'),
  ) as object;
const validateV1 = ajv.compile(schema(1));
const validateV2 = ajv.compile(schema(2));
const validateV3 = ajv.compile(schema(3));

type Fixture = {
  schemaVersion: number;
  packages: [{ name: string; evidence: Record<string, unknown>[] }];
  query: { packageName: string; known: boolean } | null;
  diagnostics?: Record<string, unknown>;
};

function example(name: string, directory = examplesV3): Fixture {
  return JSON.parse(readFileSync(new URL(name, directory), 'utf8')) as Fixture;
}

function withTypeFact(patch: Record<string, unknown>): Fixture {
  const report = example('explain-typescript-used.json');
  report.packages[0].evidence[0] = { ...report.packages[0].evidence[0], ...patch };
  return report;
}

describe('report v3 schema', () => {
  it.each([
    'scan-clean.json',
    'scan-findings.json',
    'scan-diagnostics.json',
    'explain-typescript-used.json',
    'explain-typescript-excluded.json',
  ])('accepts authored example %s only in v3', (name) => {
    const report = example(name);
    expect(validateV3(report), JSON.stringify(validateV3.errors)).toBe(true);
    expect(validateV2(report)).toBe(false);
    expect(validateV1(report)).toBe(false);
  });

  it('preserves the earlier envelope and evidence shapes after changing the schema version', () => {
    for (const directory of [examples, new URL('v2/', examples)]) {
      for (const name of readdirSync(directory).filter((file) => file.endsWith('.json'))) {
        const report = example(name, directory);
        expect(validateV3(report), name).toBe(false);
        expect(validateV3({ ...report, schemaVersion: 3 }), name).toBe(true);
      }
    }
  });

  it.each([
    { file: 'nested/tsconfig.json' },
    { file: 'Tsconfig.json' },
    { pointer: '/compilerOptions/types' },
    { pointer: '/compilerOptions/types/' },
    { pointer: '/compilerOptions/types/01' },
    { pointer: '/compilerOptions/types/-1' },
    { pointer: '/compilerOptions/types/1.0' },
    { pointer: '/compilerOptions/types/1/2' },
    { pointer: '/compilerOptions/types/1\n' },
    { pointer: '/compilerOptions/Types/1' },
    { pointer: '/types/1' },
    { value: '' },
    { value: ['node'] },
    { value: '@scope/node' },
    { value: 'vite/client' },
    { value: '*' },
    { value: ' node' },
    { value: 'node\n' },
    { value: 'node@22' },
    { value: './node' },
    { value: '_node' },
    { value: 'nóde' },
    { value: 'a'.repeat(208) },
  ])('rejects an invalid types fact %j', (patch) => {
    expect(validateV3(withTypeFact(patch))).toBe(false);
  });

  it.each([
    ['/compilerOptions/types/0', 'Node_22.v1-beta'],
    ['/compilerOptions/types/137', 'a'.repeat(207)],
    ['/extends', '@scope/_shared/Node-22/base.json'],
    ['/extends/4', 'shared/subpath'],
  ])('accepts selector shape %s with %s', (pointer, value) => {
    expect(validateV3(withTypeFact({ pointer, value }))).toBe(true);
  });

  it.each([
    ['/extends/00', 'shared/subpath'],
    ['/extends/-1', 'shared/subpath'],
    ['/extends/2\n', 'shared/subpath'],
    ['/extends/5', 'shared/../base'],
    ['/extends', '@scope/' + 'x'.repeat(208) + '/base'],
    ['/compilerOptions/types/5', 'shared/subpath'],
  ])('enforces the pointer-specific selector rules for %s and %s', (pointer, value) => {
    expect(validateV3(withTypeFact({ pointer, value }))).toBe(false);
  });

  it.each(['node', '@types/different'])(
    'leaves ownership for the semantic verifier (%s)',
    (owner) => {
      const report = withTypeFact({ value: 'node' });
      report.packages[0].name = owner;
      if (report.query) report.query.packageName = owner;
      expect(validateV3(report)).toBe(true);
    },
  );

  it('permits additive properties and keeps diagnostics scan-only', () => {
    const report = withTypeFact({ optionalEvidenceProperty: true });
    expect(validateV3({ ...report, optionalReportProperty: 'illustrative' })).toBe(true);
    expect(
      validateV3({ ...report, diagnostics: example('scan-diagnostics.json').diagnostics }),
    ).toBe(false);
  });
});
