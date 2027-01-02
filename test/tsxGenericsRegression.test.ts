import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { runCli } from '../src/cli/runCli.js';
import { analyzeProject } from '../src/core/analyzeProject.js';
import {
  collectModuleSpecifiers,
  collectTypeScriptErasure,
  extractModuleSpecifiers,
  ModuleSpecifierError,
} from '../src/scanner/moduleSpecifiers.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const FIXTURES = join(ROOT, 'test', 'fixtures', 'analysis');
const CLEAN = 'DepVitals\n\nNo dependency issues found.\n';
const MISSING = 'DepVitals\n\nMissing dependencies (1)\n  real\n';
const OPTIONS = { version: '0.1.2', cwd: tmpdir() };

const GENERICS = [
  `const f = <T,>(x: T) => x;`,
  `const f = <T ,>(x: T) => x;`,
  `const f = <T /* note */,>(x: T) => x;`,
  `const f = <T = string>(x: T) => x;`,
  `const f = <T = string,>(x: T) => x;`,
  `const f = <T /* note */ = string>(x: T) => x;`,
  `const f = <T extends object>(x: T) => x;`,
  `const f = <T /* note */ extends object>(x: T) => x;`,
  `const f = <const T,>(x: T) => x;`,
  `const f = <const /* note */ T,>(x: T) => x;`,
  `type Fn = <T>(x: T) => T;`,
  `type Fn = <T>(x: ')', y: (x: T) => T) /* note */ => T;`,
  `type Fn = <T>(x: T /* ) */) => T;`,
  `const f = <T\n,>(x: T) => x;`,
  `const f = <T\n= string>(x: T) => x;`,
  `const f = <T // note\n,>(x: T) => x;`,
];

// Generic signatures whose parameter list contains a delimiter whose own text holds `)`. The
// TypeScript parser rejects these as TSX (a `<T>(...)` arrow at statement position is ambiguous
// with JSX), so they are not asserted for TSX validity. The lightweight scanner, however, must not
// miscount the delimiter contents and must still extract the trailing require.
const GENERIC_SIGNATURE_WITH_INERT_PARENS = [
  'const f = <T>(x = `a)b`) => T;',
  'const f = <T>(x: `a)b`) => T;',
  `const f = <T>(x = /a/) => T;`,
];

const COMPONENTS: readonly (readonly [string, readonly string[]])[] = [
  [`<Comp<string> value="a" />`, []],
  [`<Comp<string> value={require('real')} />`, ['real']],
  [`<Comp<Array<string>> />`, []],
  [`<Comp<{value: string}> />`, []],
  [`<Comp<() => void> />`, []],
  [`<Comp<(value: Array<string>) => {value: string}> />`, []],
  [`<UI.Comp<string>>hello</UI.Comp>`, []],
  [`<Comp<"require('fake')"> />`, []],
  [`<Comp<"require('fake') >"> />`, []],
  [`<Comp<import('types-pkg').Item> />`, ['types-pkg']],
  [`<Comp<Array<import('types-pkg').Item>> />`, ['types-pkg']],
  [`<Comp<string /* > require('fake') */> />`, []],
  [`<Comp<string // > require('fake')\n> />`, []],
  [`<><Comp<string> value={require('real')} />{require('child')}</>`, ['real', 'child']],
  [`<div>{<Comp<string> value={require('real')} />}</div>`, ['real']],
  [`<Comp<{value: "import('fake')"; item: import('types-pkg').Item}> />`, ['types-pkg']],
];

function specifiers(source: string): readonly string[] {
  return extractModuleSpecifiers(source, { jsx: true }).map((entry) => entry.specifier);
}

function tsxSyntaxDiagnostics(source: string): readonly ts.Diagnostic[] {
  const file = ts.createSourceFile(
    'fixture.tsx',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const host: ts.CompilerHost = {
    ...ts.createCompilerHost({ noLib: true }),
    getSourceFile: (name) => (name === 'fixture.tsx' ? file : undefined),
    fileExists: (name) => name === 'fixture.tsx',
    readFile: (name) => (name === 'fixture.tsx' ? source : undefined),
  };
  const program = ts.createProgram(
    ['fixture.tsx'],
    { noLib: true, jsx: ts.JsxEmit.Preserve },
    host,
  );

  return program.getSyntacticDiagnostics(file);
}

function expectValidTsx(source: string): void {
  expect(
    tsxSyntaxDiagnostics(source).map((diagnostic) =>
      ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
    ),
  ).toEqual([]);
}

describe('Step 68.5 TSX syntax validation (no execution or semantic resolution)', () => {
  it.each(GENERICS)('accepts %s as TSX', (declaration) => {
    expectValidTsx(`${declaration} require('real');`);
  });

  it.each(COMPONENTS)('accepts %s as TSX', (component) => {
    expectValidTsx(`const view = ${component}; require('after');`);
  });
});

describe('Step 68.5 bounded TSX extraction', () => {
  it.each(GENERICS)('preserves the require after %s', (declaration) => {
    expect(specifiers(`${declaration} require('real');`)).toEqual(['real']);
  });

  // Generic signatures whose delimiter text contains `)` are not valid TSX, but the scanner must
  // still skip the delimiter contents and extract the trailing require rather than miscounting.
  it.each(GENERIC_SIGNATURE_WITH_INERT_PARENS)('skips delimiter text in %s', (declaration) => {
    expect(specifiers(`${declaration} require('real');`)).toEqual(['real']);
  });

  it.each(COMPONENTS)('preserves exact evidence in %s', (component, expected) => {
    expect(specifiers(`const view = ${component}; require('after');`)).toEqual([
      ...expected,
      'after',
    ]);
  });

  it.each([
    `<div extendsFoo="a">don't</div>`,
    `<div implementsFoo="b" />`,
    // `extends`/`implements` as a real JSX attribute (not a generic constraint) must stay JSX, so
    // call-looking child text is never scanned as JavaScript and reported as a dependency.
    `<Comp extends={x}>call()</Comp>`,
    `<Comp implements={x}>call()</Comp>`,
    `<Comp extends="a">call()</Comp>`,
    `<Comp implements="a">call()</Comp>`,
    `<Comp title="require('fake')" />`,
    `<Comp title="import('fake')" />`,
    `<div>(don't)</div>`,
    `<div>(/* inert text)</div>`,
    `<div>/* inert text</div>`,
  ])('retains normal JSX for %s', (component) => {
    expectValidTsx(`const view = ${component};`);
    expect(specifiers(`const view = ${component}; require('real');`)).toEqual(['real']);
  });

  it('does not join tokens across markup, type arguments or sibling expressions', () => {
    expect(
      specifiers(`const view = <Comp<"fake">>{import}{('fake')}{require}{('fake')}</Comp>;`),
    ).toEqual([]);
  });

  it('restores the nearest async context after typed JSX', () => {
    expect(
      specifiers(`
        async function outer() {
          const view = <Comp<() => void> value={await /require('fake')/} />;
          await /require('fake')/;
          function inner(await) {
            const other = <Comp<string> />;
            return await / require('real') / 2;
          }
        }
      `),
    ).toEqual(['real']);
  });

  it('restores the outer arrow expression context after typed JSX', () => {
    expect(
      specifiers(`
        const render = async () => <Comp<string> value={await /require('fake')/} />;
        const other = await / require('real') / 2;
      `),
    ).toEqual(['real']);
  });

  it.each([
    `const view = <Comp<Array<string`,
    `const view = <Comp<string>`,
    `const view = <Comp<"unterminated`,
    `const view = <Comp<string /* unterminated`,
    `const view = <Comp<string> value={require('real')`,
    `const view = <Comp<string> value={'unterminated} />`,
    'const view = <Comp<string> value={`unterminated} />',
    `const view = <Comp<string> value={/unterminated} />`,
  ])('rejects lexically incomplete TSX: %s', (source) => {
    expect(() => specifiers(source)).toThrow(ModuleSpecifierError);
  });

  it('fails explicitly rather than extracting from unsupported template literal types', () => {
    expect(() => specifiers('const view = <Comp<`require("fake")`> />;')).toThrow(
      'Template literal types in JSX type arguments are not supported',
    );
  });
});

const PROJECTS: readonly (readonly [string, number, string])[] = [
  ['tsx-generic-default', 0, CLEAN],
  ['tsx-generic-comment', 1, MISSING],
  ['tsx-component-clean', 0, CLEAN],
  ['tsx-component-missing', 1, MISSING],
  ['tsx-component-declared', 0, CLEAN],
  ['tsx-type-string', 1, 'DepVitals\n\nUnused dependencies (1)\n  fake\n'],
  ['tsx-type-import', 1, 'DepVitals\n\nMissing dependencies (1)\n  types-pkg\n'],
];

function snapshot(project: string): Readonly<Record<string, string>> {
  return Object.fromEntries(
    readdirSync(project).map((name) => [name, readFileSync(join(project, name), 'utf8')]),
  );
}

describe('JSX opening-tag comments', () => {
  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ])('preserves dependency and JSX positions with %s', (_name, newline) => {
    const source = [
      "import 'renderer';",
      'const view = <Panel><PropertyChipRow',
      "  // formulas can't read relations: <Fake/> {import('fake-line')}",
      `  title="can't read /* quoted" properties={require('relations')}`,
      '  />',
      "  /* child text can't call require('fake-child')",
      '</Panel>;',
      'const chart = <BarChart chartData={data}',
      "  // Counts keep the chart's default axis labels.",
      "  /** @type {import('fake-doc').Value} */",
      "  renderYLabel={import('labels')}",
      '/>;',
    ].join(newline);

    expectValidTsx(source);
    const openings: number[] = [];
    expect(
      collectModuleSpecifiers(source, {
        jsx: true,
        typescript: true,
        inspectJsx: (_source, offsets) => openings.push(...offsets),
      }),
    ).toEqual([
      {
        specifier: 'renderer',
        kind: 'import',
        position: { offset: source.indexOf("'renderer'"), line: 1, column: 8 },
      },
      {
        specifier: 'relations',
        kind: 'require',
        position: { offset: source.indexOf("'relations'"), line: 4, column: 52 },
      },
      {
        specifier: 'labels',
        kind: 'dynamic-import',
        position: { offset: source.indexOf("'labels'"), line: 11, column: 24 },
      },
    ]);
    expect(openings).toEqual(
      ['<Panel', '<PropertyChipRow', '<BarChart'].map((tag) => source.indexOf(tag)),
    );
  });

  it('preserves an async arrow signature with a JSX default parameter', () => {
    const source = [
      'const identity = <T /* generic */,>(value: T) => value;',
      "const render = async (require, chart = <Chart /* can't close /> or ) */<string>",
      "  data={import('data')} />): Promise<unknown> => [require('shadowed'), await /require('fake-regex')/];",
      "require('after');",
    ].join('\n');

    expectValidTsx(source);
    expect(extractModuleSpecifiers(source, { jsx: true, typescript: true })).toEqual([
      { specifier: 'data', kind: 'dynamic-import' },
      { specifier: 'after', kind: 'require' },
    ]);
  });

  it.each(['/ >', "/ /* don't close /> here */ >", "/ // don't close /> here\n >"])(
    'handles trivia inside the self-closing delimiter %s',
    (close) => {
      const source = `const ratio = <Chart ${close} / require('divisor');`;
      expectValidTsx(source);
      expect(specifiers(source)).toEqual(['divisor']);
    },
  );

  it.each([
    ["const view = <Chart /* can't close />", 'Unterminated block comment'],
    ["const view = <Chart / /* can't close >", 'Unterminated block comment'],
    ["const view = <Chart // can't close />", 'Unterminated JSX element'],
    [
      "const view = <Chart label='unclosed /* not a comment */ />",
      'Unterminated JSX attribute value',
    ],
    [
      "const view = <Chart / /* comment */ label='invalid' />",
      'Expected > after JSX self-closing slash',
    ],
  ])('rejects malformed JSX %s', (source, error) => {
    expect(tsxSyntaxDiagnostics(source)).not.toEqual([]);
    expect(() => specifiers(source)).toThrow(
      expect.objectContaining({ code: 'invalid-source', message: error }),
    );
  });
});

describe('JSX member tag trivia', () => {
  it.each([
    `<UI./* hi */A<string> />`,
    `<UI.A<string>></UI./* > */A>`,
    `<UI /* > */ . A . // member\r\n View<import('types').Value> />`,
    `<UI.Panel<string> />`,
    `<svg:rect data-label="a.b" />`,
    `<my-widget data-label="a.b" />`,
  ])('keeps type arguments and following imports in %s', (tag) => {
    const source = `const view = ${tag};\nimport('after');`;
    expectValidTsx(source);
    const openings: number[] = [];
    const occurrences = collectModuleSpecifiers(source, {
      jsx: true,
      typescript: true,
      inspectJsx: (_source, offsets) => openings.push(...offsets),
    });
    expect(occurrences.map((item) => item.specifier)).toEqual(
      tag.includes("'types'") ? ['types', 'after'] : ['after'],
    );
    expect(occurrences.at(-1)).toEqual({
      specifier: 'after',
      kind: 'dynamic-import',
      position: { offset: source.indexOf("'after'"), line: source.split('\n').length, column: 8 },
    });
    expect(openings).toEqual([source.indexOf(tag)]);
  });

  it('observes name, attribute and closing tag comments once in source order', () => {
    const comments = [
      '/* before > */',
      '/* after */',
      '/* attribute */',
      '/* closing > */',
    ] as const;
    const [before, after, attribute, closing] = comments;
    const source = `const view = <UI ${before} . ${after} Pane ${attribute}></UI.Pane ${closing}>;`;
    expectValidTsx(source);
    expect(collectTypeScriptErasure(source, true, false).comments).toEqual(
      comments.map((comment) => {
        const offset = source.indexOf(comment);
        return { offset, endOffset: offset + comment.length };
      }),
    );
  });

  it('keeps a typed arrow signature with member trivia in both tags of its JSX default', () => {
    const source = [
      'const render = async (require, chart = <UI /* > */ . Chart<string>',
      "  data={import('data')}></UI./* > */Chart>): Promise<unknown> =>",
      "  [require('shadowed'), await /require('fake-regex')/];",
      "require('after');",
    ].join('\n');
    expectValidTsx(source);
    expect(extractModuleSpecifiers(source, { jsx: true, typescript: true })).toEqual([
      { specifier: 'data', kind: 'dynamic-import' },
      { specifier: 'after', kind: 'require' },
    ]);
  });

  it.each([
    [`const view = <UI./* unclosed`, 'Unterminated block comment'],
    [`const view = <UI.A></UI./* no closing angle */A`, 'Unterminated JSX element'],
  ])('rejects incomplete member tag markup %s', (source, message) => {
    expect(tsxSyntaxDiagnostics(source)).not.toEqual([]);
    expect(() => specifiers(source)).toThrow(
      expect.objectContaining({ code: 'invalid-source', message }),
    );
  });
});

describe('Step 68.5 CLI and analyzer fixtures', () => {
  it.each(PROJECTS)(
    '%s has exact output and is deterministic and read-only',
    async (name, exitCode, stdout) => {
      const project = join(FIXTURES, name);
      const before = snapshot(project);

      expectValidTsx(readFileSync(join(project, 'index.tsx'), 'utf8'));
      const first = await runCli([project], OPTIONS);
      expect(first).toEqual({ exitCode, stdout, stderr: '' });
      expect(await runCli([project], OPTIONS)).toEqual(first);
      expect(snapshot(project)).toEqual(before);
    },
  );

  it('preserves the exact analyzer arrays for a type import', async () => {
    const project = join(FIXTURES, 'tsx-type-import');
    expect(await analyzeProject(project)).toEqual({
      projectRoot: project,
      unusedDependencies: [],
      unusedDevDependencies: [],
      missingDependencies: ['types-pkg'],
    });
  });

  it('does not return a partial report for incomplete type arguments', async () => {
    const project = join(FIXTURES, 'tsx-types-incomplete');
    const before = snapshot(project);
    const result = await runCli([project], OPTIONS);
    expect(result).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `Source file ${join(FIXTURES, 'tsx-types-incomplete', 'index.tsx')} could not be analyzed: Unterminated JSX type arguments\n`,
    });
    expect(await runCli([project], OPTIONS)).toEqual(result);
    expect(snapshot(project)).toEqual(before);
  });

  it('reports incomplete type arguments through the compiled CLI without partial stdout', () => {
    const project = join(FIXTURES, 'tsx-types-incomplete');
    const result = spawnSync(process.execPath, [join(ROOT, 'dist', 'cli', 'index.js'), project], {
      cwd: tmpdir(),
      encoding: 'utf8',
      env: { ...process.env, DEPVITALS_NO_UPDATE_CHECK: '1' },
      timeout: 10_000,
    });

    expect(result.error).toBeUndefined();
    expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({
      status: 1,
      stdout: '',
      stderr: `Source file ${join(project, 'index.tsx')} could not be analyzed: Unterminated JSX type arguments\n`,
    });
  });

  it.each(PROJECTS)('%s also works through the compiled CLI', (name, status, stdout) => {
    const result = spawnSync(
      process.execPath,
      [join(ROOT, 'dist', 'cli', 'index.js'), join(FIXTURES, name)],
      {
        cwd: tmpdir(),
        encoding: 'utf8',
        env: { ...process.env, DEPVITALS_NO_UPDATE_CHECK: '1' },
        timeout: 10_000,
      },
    );

    expect(result.error).toBeUndefined();
    expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({
      status,
      stdout,
      stderr: '',
    });
  });
});
