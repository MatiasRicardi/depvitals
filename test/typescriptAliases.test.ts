import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { createTypeScriptAliasCheck } from '../src/scanner/typescriptAliases.js';

const root = resolve('example');
const files = new Map<string, boolean>([
  [resolve(root, 'src/é space/a.ts'), true],
  [resolve(root, 'src/index.js'), true],
  [resolve(root, 'src/view.tsx'), true],
  [resolve(root, 'src/model.d.mts'), true],
  [resolve(root, 'src/item.cts'), true],
  [resolve(root, 'nested/index.ts'), false],
  [resolve(root, 'nested/first.js'), false],
]);
it('uses exact keys before longest matching wildcard and preserves literal captures', () => {
  const local = createTypeScriptAliasCheck(root, files, {
    paths: new Map([
      ['*', ['absent/*']],
      ['lib/*', ['src/*']],
      ['lib/*/view', ['nested/*']],
      ['lib/special', ['src/model.mjs']],
      ['app/*/data', ['src/*']],
      ['app/exact/*', ['src/*']],
    ]),
  });
  expect(local('lib/special')).toBe(true);
  expect(local('lib/é space/a')).toBe(true);
  expect(local('lib/view.jsx')).toBe(true);
  expect(local('app/item.cjs/data')).toBe(true);
  expect(local('app/exact/view')).toBe(true);
  expect(local('lib/')).toBe(false);
  expect(local('missing')).toBe(false);
});
it('stops at nested or outside targets and completes TypeScript lookup before implicit JS', () => {
  const local = createTypeScriptAliasCheck(root, files, {
    baseUrl: '',
    paths: new Map([
      ['package', ['nested/first', 'src/view']],
      ['outside', ['../other', 'src/view']],
      ['nested', ['nested', 'src/view']],
      ['explicit', ['nested/first.js', 'src/view']],
      ['fallback', ['missing', 'src']],
      ['src', ['absent']],
      ['exact', ['src/item.cts']],
    ]),
  });
  for (const id of ['package', 'fallback', 'exact', 'src/view', 'src/model.mjs'])
    expect(local(id), id).toBe(true);
  for (const id of ['outside', 'nested', 'explicit', 'src', 'src/\0bad'])
    expect(local(id), id).toBe(false);
});
it('requires an eligible base or matching path and resolves directory indexes', () => {
  expect(createTypeScriptAliasCheck(root, files, { baseUrl: '../other' })('src')).toBe(false);
  expect(createTypeScriptAliasCheck(root, files, { paths: new Map() })('src')).toBe(false);
  expect(createTypeScriptAliasCheck(root, files, { baseUrl: root })('src')).toBe(true);
});
