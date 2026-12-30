import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { graphCompiler } from '../src/collector/artifact.js';
import { analyzeProjectDetailed, projectPackageExplanation } from '../src/core/analyzeProject.js';
import { sortedUniqueEvidence, type FrameworkEvidence } from '../src/core/evidence.js';
import { createScanContext } from '../src/core/scanContext.js';
import { createJsonReport, createJsonReportV5 } from '../src/reporters/jsonReporter.js';

const dir = mkdtempSync(join(tmpdir(), 'depvitals-v5-'));
const reader = join(dir, 'verify-report-v5.mjs');
beforeAll(() => {
  const modules = join(dir, 'node_modules');
  const schemas = join(modules, 'depvitals', 'schemas');
  mkdirSync(schemas, { recursive: true });
  symlinkSync(
    dirname(createRequire(import.meta.url).resolve('ajv/package.json')),
    join(modules, 'ajv'),
    'junction',
  );
  copyFileSync('schemas/report-v5.schema.json', join(schemas, 'report-v5.schema.json'));
  copyFileSync('docs/examples/ci/verify-report-v5.mjs', reader);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function fixture(name: string, version = 5): string {
  return readFileSync(join('schemas', 'examples', 'v' + String(version), name + '.json'), 'utf8');
}
function verify(stdout: string | Buffer, status = 0, stderr = ''): number | null {
  const output = join(dir, 'output');
  const diagnostic = join(dir, 'diagnostic');
  const exit = join(dir, 'status');
  writeFileSync(output, stdout);
  writeFileSync(diagnostic, stderr);
  writeFileSync(exit, String(status) + '\n');
  const run = spawnSync(process.execPath, [reader, output, diagnostic, exit], { encoding: 'utf8' });
  expect(run.error).toBeUndefined();
  return run.status;
}
const react: FrameworkEvidence = {
  kind: 'framework',
  rule: 'react.jsx',
  owner: 'react',
  selector: 'react/jsx-runtime',
  origin: { file: 'src/App.tsx', position: { offset: 12, line: 1, column: 13 }, selector: '<' },
  provider: { file: 'tsconfig.app.json', pointer: '/compilerOptions/jsx', value: 'react-jsx' },
};
describe('v5 projection', () => {
  it('keeps complete identities in canonical order', () => {
    const other = {
      ...react,
      provider: { file: 'tsconfig.json', pointer: '/compilerOptions/jsx', value: 'react-jsx' },
    };
    const dev = { ...react, selector: 'react/jsx-dev-runtime' };
    expect(sortedUniqueEvidence([other, react, dev, react])).toEqual([dev, react, other]);
  });
  it('credits declared hints only and projects diagnostics and local explanations', async () => {
    const root = join(dir, 'project');
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src/App.tsx'), 'const app = <div/>;');
    writeFileSync(join(root, 'tsconfig.app.json'), '{"compilerOptions":{"jsx":"react-jsx"}}');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { react: '1' } }));
    const result = await analyzeProjectDetailed(await createScanContext(root), {
      diagnostics: true,
      frameworkEvidence: [
        react,
        react,
        { ...react, owner: 'other', selector: 'other/jsx-runtime' },
      ],
    });
    expect(result.packages).toMatchObject([{ name: 'react', status: 'used', evidence: [react] }]);
    if (!result.diagnostics) throw new Error('Missing diagnostics');
    const input = { mode: 'scan' as const, result, diagnostics: result.diagnostics };
    expect(() => createJsonReport(input, '0.9.0')).toThrow();
    const scan = createJsonReportV5(input, '0.9.0', [
      { file: 'vite.config.ts', reason: 'unsupported' },
      { file: 'angular.json', reason: 'invalid' },
    ]);
    expect(scan.diagnostics?.notices.slice(-2)).toMatchObject([
      { file: 'angular.json' },
      { file: 'vite.config.ts' },
    ]);
    expect(verify(JSON.stringify(scan))).toBe(0);
    const query = createJsonReportV5(
      { mode: 'explain', result: projectPackageExplanation(result, 'react') },
      '0.9.0',
    );
    expect(verify(JSON.stringify(query))).toBe(0);
  });
  it('verifies an automatic runtime pragma overriding classic JSX in an eligible JS module', async () => {
    const root = join(dir, 'automatic');
    mkdirSync(root);
    writeFileSync(join(root, 'package.json'), '{"dependencies":{"react":"1"}}');
    writeFileSync(
      join(root, 'tsconfig.json'),
      '{"compilerOptions":{"jsx":"react","allowJs":true}}',
    );
    writeFileSync(join(root, 'view.mjs'), '/** @jsxRuntime automatic */ export default <div/>;');
    const result = await analyzeProjectDetailed(await createScanContext(root));
    expect(result.packages).toMatchObject([
      {
        name: 'react',
        status: 'used',
        evidence: [
          {
            selector: 'react/jsx-runtime',
            provider: { selector: 'automatic', position: { offset: 16 } },
          },
        ],
      },
    ]);
    const json = JSON.stringify(createJsonReportV5({ mode: 'scan', result }, '0.9.0'));
    expect(verify(json)).toBe(0);
    expect(verify(json.replace('react/jsx-runtime', 'react/jsx-dev-runtime'))).toBe(2);
  });
  it('requires graph metadata even without compiler claims', async () => {
    const root = join(dir, 'empty');
    mkdirSync(root);
    writeFileSync(join(root, 'package.json'), '{}');
    const result = await analyzeProjectDetailed(await createScanContext(root));
    const project = (artifactVersion: 1 | 2): ReturnType<typeof createJsonReportV5> =>
      createJsonReportV5(
        {
          mode: 'scan',
          result: {
            ...result,
            typescriptResolution: {
              artifactVersion,
              compiler: graphCompiler,
              config: 'tsconfig.json',
              inputSha256: 'a'.repeat(64),
            },
          },
        },
        '0.9.0',
      );
    expect(() => project(1)).toThrow(/v2/u);
    expect(verify(JSON.stringify(project(2)))).toBe(0);
  });
});
describe('standalone v5 verifier', () => {
  it.each([
    'scan-clean',
    'scan-diagnostics',
    'scan-legacy',
    'explain-framework',
    'typescript-clean',
    'typescript-zero',
    'scan-findings',
    'typescript-findings',
    'explain-unknown',
  ])('checks %s', (name) => {
    const status = name.includes('findings') || name === 'explain-unknown' ? 1 : 0;
    expect(verify(fixture(name), status)).toBe(status);
  });
  it.each([
    ['scan-clean', '"column": 13', '"column": 1'],
    ['scan-clean', '"owner": "react"', '"owner": "preact"'],
    ['scan-clean', '"status": "used"', '"status": "unused"'],
    ['scan-clean', '"missingDependencies": 0', '"missingDependencies": 1'],
    ['scan-clean', '/compilerOptions/jsx', '/compilerOptions/~2'],
    ['scan-clean', 'src/App.tsx', 'node_modules/App.tsx'],
    ['scan-clean', '"vue-script-src"', '"vue-script-src-invalid"'],
    ['scan-clean', '"specifier": "widget"', '"specifier": "widget/%2e%2e/main"'],
    ['scan-clean', '"specifier": "widget"', '"specifier": "widget/a&amp;b"'],
    ['typescript-zero', '"artifactVersion": 2', '"artifactVersion": 1'],
    ['typescript-zero', '"mode": "typescript"', '"mode": "static"'],
    ['typescript-zero', '5.9.3', '5.9.4'],
    ['explain-framework', '"known": true', '"known": false'],
    ['scan-diagnostics', '"unsupported"', '"unexpected"'],
  ])('rejects %s mutation of %s', (name, from, to) => {
    const original = fixture(name);
    const changed = original.replaceAll(from, to);
    expect(changed).not.toBe(original);
    expect(verify(changed)).toBe(2);
  });
  it('rejects conflicting Vue provider tokens at the same source location', () => {
    const changed = fixture('scan-clean')
      .replace('"offset": 160', '"offset": 100')
      .replace('"column": 161', '"column": 101');
    expect(verify(changed)).toBe(2);
  });
  it.each([
    ['next  build', 0],
    [' next\tbuild', 0],
    ['next build&& echo done', 0],
    ['"next" build', 0],
    ['next build;echo done', 0],
    ['next build other', 2],
    ['next dev', 2],
    ['wrapper next build', 2],
    ['next buildtools', 2],
  ] as const)('validates Next script %s against its selector', (command, status) => {
    const doc = fixture('scan-clean').replace(
      '"value": "next build"',
      '"value": ' + JSON.stringify(command),
    );
    expect(verify(doc)).toBe(status);
  });
  it.each([
    ['next build --port 3000', 2],
    ['next build --hostname=localhost', 2],
    ['next build --profile --no-lint', 0],
    ['next dev --port abc', 2],
    ['next dev --port=abc', 2],
    ['next dev -p 8080 --hostname=localhost', 0],
    ['next dev --keepAliveTimeout 200', 2],
    ['next dev --profile', 2],
    ['next dev --experimental-https', 0],
    ['next start --keepAliveTimeout abc', 2],
    ['next start --keepAliveTimeout=abc', 2],
    ['next start --port=3000 --keepAliveTimeout 1500', 0],
    ['next start --experimental-https', 2],
    ['next start -H ::1', 0],
    ['next dev --webpack', 2],
  ] as const)('validates Next options for %s', (command, status) => {
    const selector = command.split(' ').slice(0, 2).join(' ');
    const doc = fixture('scan-clean')
      .replace('"value": "next build"', '"value": ' + JSON.stringify(command))
      .replace('"selector": "next build"', '"selector": ' + JSON.stringify(selector));
    expect(verify(doc)).toBe(status);
  });
  it('checks compound Next page suffixes without admitting arbitrary filenames', () => {
    const clean = fixture('scan-clean');
    for (const suffix of ['view.tsx', 'web.page.jsx'])
      expect(verify(clean.replace('app/page.tsx', 'app/page.' + suffix))).toBe(0);
    for (const path of ['app/helper.view.tsx', 'app/page./bad.tsx', 'app/page..tsx'])
      expect(verify(clean.replace('app/page.tsx', path))).toBe(2);
  });
  it('allows Next and JSX to share an opening token but rejects competing origins', () => {
    const doc = JSON.parse(fixture('scan-clean')) as {
      packages: { name: string; evidence: FrameworkEvidence[] }[];
    };
    const jsx = doc.packages.find((pkg) => pkg.name === 'react')?.evidence[0];
    const next = doc.packages.find((pkg) => pkg.name === 'react-dom')?.evidence[0];
    if (!jsx || !next || !('position' in next.origin)) throw new Error('Missing route evidence');
    jsx.origin = { ...next.origin, selector: '<' };
    expect(verify(JSON.stringify(doc))).toBe(2);
    next.origin.selector = '<';
    expect(verify(JSON.stringify(doc))).toBe(0);
  });
  it.each([
    ['grunt-cli', 'grunt-command'],
    ['grunt-contrib-uglify', 'grunt-alias'],
    ['grunt-contrib-uglify', 'grunt-task'],
  ])('verifies %s with a projected %s hint', async (name, reason) => {
    const root = join(dir, reason);
    mkdirSync(join(root, 'grunt'), { recursive: true });
    const loader = reason === 'grunt-task';
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        scripts: { build: 'grunt build' },
        devDependencies: {
          grunt: '1',
          'grunt-cli': '1',
          'grunt-contrib-uglify': '1',
          ...(loader
            ? { 'grunt-contrib-uglify-es': '1', 'load-grunt-config': '1', 'jit-grunt': '1' }
            : {}),
        },
      }),
    );
    writeFileSync(join(root, 'grunt/aliases.yml'), 'build: [uglify:prod]');
    if (loader)
      writeFileSync(
        join(root, 'Gruntfile.js'),
        "require('load-grunt-config')(grunt,{jitGrunt:true});",
      );
    const result = await analyzeProjectDetailed(await createScanContext(root));
    const explanation = projectPackageExplanation(result, name);
    expect(explanation).toMatchObject({
      packages: [{ name, status: 'needs-review' }],
      legacyHints: [{ packageName: name, reason }],
    });
    const report = createJsonReportV5({ mode: 'explain', result: explanation }, '0.9.0');
    expect(verify(JSON.stringify(report))).toBe(0);
    expect(
      verify(
        JSON.stringify({
          ...report,
          legacyHints: explanation.legacyHints?.map((h) => ({ ...h, value: 'invalid' })),
        }),
      ),
    ).toBe(2);
    const hints = explanation.legacyHints ?? [];
    for (const change of [{ file: 'unrelated.txt' }, { value: 'invalid!' }]) {
      const extra = hints.map((h) => ({ ...h, ...change }));
      expect(verify(JSON.stringify({ ...report, legacyHints: [...hints, ...extra] }))).toBe(2);
    }
    // Full scans still need the supporting command or competing declarations.
    expect(verify(JSON.stringify({ ...report, mode: 'scan', query: null }))).toBe(2);
    expect(verify(JSON.stringify(createJsonReportV5({ mode: 'scan', result }, '0.9.0')))).toBe(0);
  });
  it('rejects ignored hints even when direct evidence already establishes usage', () => {
    const report = JSON.parse(fixture('explain-framework')) as object;
    const hint = {
      packageName: 'react',
      reason: 'grunt-alias',
      file: 'grunt/aliases.yml',
      value: 'uglify:prod',
    };
    expect(verify(JSON.stringify({ ...report, legacyHints: [hint] }))).toBe(2);
  });
  it('checks Bower hints independently of package status', () => {
    const report = JSON.parse(fixture('scan-legacy')) as { legacyHints: object[] };
    const asset = {
      packageName: 'ui',
      reason: 'bower-asset',
      file: 'index.html',
      value: 'bower_components/UI/ui.js',
    };
    const umd = { packageName: 'ui', reason: 'bower-umd', file: 'vendor/widget.js', value: 'ui' };
    const check = (...extra: object[]): number | null =>
      verify(JSON.stringify({ ...report, legacyHints: [...report.legacyHints, ...extra] }));
    expect(check(asset, umd)).toBe(0);
    expect(check({ ...asset, value: 'bower_components/UI/../ui.js' })).toBe(2);
    expect(check(asset, { ...umd, file: 'src/widget.js' })).toBe(2);
    expect(check(asset, { ...umd, value: 'other' })).toBe(2);
  });
  it('keeps an unused grunt-cli explanation when only the command collides', async () => {
    const root = join(dir, 'command-only');
    mkdirSync(root);
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        scripts: { build: 'grunt build' },
        devDependencies: { grunt: '1', 'grunt-cli': '1' },
      }),
    );
    const scan = await analyzeProjectDetailed(await createScanContext(root), { diagnostics: true });
    if (!scan.diagnostics) throw new Error('Expected diagnostic scan');
    const report = createJsonReportV5({ mode: 'scan', result: scan }, '0.9.0');
    expect(verify(JSON.stringify(report), 1)).toBe(1);
    expect(verify(JSON.stringify({ ...report, diagnostics: scan.diagnostics }), 1)).toBe(1);
    const result = projectPackageExplanation(scan, 'grunt-cli');
    expect(result).toMatchObject({
      packages: [{ status: 'unused' }],
      legacyHints: [{ reason: 'grunt-command' }],
    });
    expect(
      verify(JSON.stringify(createJsonReportV5({ mode: 'explain', result }, '0.9.0')), 1),
    ).toBe(1);
  });
  it('accepts dynamic pages but excludes API-only routes', () => {
    const page = fixture('scan-clean').replace('app/page.tsx', 'pages/docs/[...slug].tsx');
    expect(verify(page)).toBe(0);
    expect(verify(page.replace('pages/docs/', 'pages/api/'))).toBe(2);
    expect(verify(fixture('scan-clean').replace('app/page.tsx', 'app/_draft/page.tsx'))).toBe(2);
  });
  it('rejects two independently plausible runtimes for one JSX site', () => {
    const doc = JSON.parse(fixture('scan-clean')) as {
      packages: { name: string; evidence: FrameworkEvidence[] }[];
    };
    const index = doc.packages.findIndex((pkg) => pkg.name === 'react');
    doc.packages.splice(index, 0, {
      ...doc.packages[index],
      name: 'preact',
      evidence: [
        {
          ...react,
          owner: 'preact',
          selector: 'preact/jsx-runtime',
          provider: {
            file: 'tsconfig.app.json',
            pointer: '/compilerOptions/jsxImportSource',
            value: 'preact',
          },
        },
      ],
    });
    expect(verify(JSON.stringify(doc))).toBe(2);
  });
  it('derives the owner independently and rejects duplicate or unordered rows', () => {
    expect(verify(fixture('explain-framework').replaceAll('"react"', '"preact"'))).toBe(2);
    const doc = JSON.parse(fixture('scan-clean')) as {
      packages: { evidence: FrameworkEvidence[] }[];
    };
    const first = doc.packages[0]?.evidence;
    if (!first) throw new Error('Missing proof');
    first.push(...first);
    expect(verify(JSON.stringify(doc))).toBe(2);
    first.pop();
    doc.packages.reverse();
    expect(verify(JSON.stringify(doc))).toBe(2);
  });
  it('distinguishes failed analysis, fallback and broken artifacts', () => {
    expect(verify('', 1, 'Analysis failed\n')).toBe(1);
    expect(
      verify(
        fixture('scan-clean'),
        0,
        'Warning: TypeScript analysis unavailable. Failed. Continuing with static analysis.\n',
      ),
    ).toBe(0);
    expect(verify(fixture('scan-clean'), 1)).toBe(2);
    expect(verify(fixture('scan-findings'))).toBe(2);
    expect(verify(Buffer.from([255]))).toBe(2);
    for (const version of [3, 4]) expect(verify(fixture('scan-clean', version))).toBe(2);
  });
});

it('checks Angular stylesheet owners and their source-relative links independently', async () => {
  const root = join(dir, 'angular-assets');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ dependencies: { bootstrap: '1', '@angular/core': '1' } }),
  );
  writeFileSync(
    join(root, 'angular.json'),
    JSON.stringify({
      version: 1,
      projects: {
        app: {
          root: '',
          projectType: 'application',
          architect: {
            build: {
              builder: '@angular/build:application',
              options: { tsConfig: 'app.json', styles: ['src/view.css'] },
            },
          },
        },
      },
    }),
  );
  writeFileSync(join(root, 'app.json'), '{}');
  writeFileSync(
    join(root, 'src/main.ts'),
    "import {Component} from '@angular/core'; @Component({styleUrl:'./view.css'}) class App {}",
  );
  writeFileSync(join(root, 'src/view.css'), '@import "bootstrap/site.css";');
  const result = await analyzeProjectDetailed(await createScanContext(root));
  const doc = JSON.stringify(
    createJsonReportV5(
      { mode: 'explain', result: projectPackageExplanation(result, 'bootstrap') },
      '0.9.0',
    ),
  );
  expect(doc).toContain('angular.asset');
  expect(verify(doc)).toBe(0);
  expect(verify(doc.replace('./view.css', './view.css/.'))).toBe(2);
  expect(verify(doc.replace('"value":"src/view.css"', '"value":"src/view.css/."'))).toBe(2);
  expect(verify(doc.replace('./view.css', './other.css'))).toBe(2);
  expect(verify(doc.replaceAll('bootstrap/site.css', 'other/site.css'))).toBe(2);
});

it('accepts Angular build-first AOT proof and rejects another target or a traversal', () => {
  const doc = JSON.parse(fixture('scan-clean')) as {
    packages: { evidence: FrameworkEvidence[] }[];
  };
  const fact = doc.packages.flatMap((row) => row.evidence).find((e) => e.rule === 'angular.aot');
  if (!fact) throw new Error('missing AOT fixture');
  [fact.origin, fact.provider] = [fact.provider, fact.origin];
  const text = JSON.stringify(doc);
  expect(verify(text)).toBe(0);
  expect(
    verify(text.replace('/architect/build/options/tsConfig', '/architect/test/options/tsConfig')),
  ).toBe(2);
  expect(
    verify(text.replace('"value":"tsconfig.app.json"', '"value":"../tsconfig.app.json"')),
  ).toBe(2);
});
