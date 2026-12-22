import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  graphCompiler,
  encodeTypeScriptEvidence,
  typeScriptEvidenceClaimLimit,
} from '../src/collector/artifact.js';
import {
  collectFromInputs,
  collectTypeScriptDeclarations,
  type TypeScriptClaim,
  type TypeScriptCollection,
} from '../src/collector/collect.js';
import { createScanContext } from '../src/core/scanContext.js';
import { analyzeProjectDetailed } from '../src/core/analyzeProject.js';
import { readBoundTypeScriptEvidence } from '../src/scanner/typescriptEvidence.js';
import { openCompilerProgram } from '../src/collector/compiler.js';
import { readTypeScriptInputs } from '../src/collector/inputs.js';

const collector = fileURLToPath(new URL('../dist/collector/index.js', import.meta.url));
const compilerPath = dirname(createRequire(import.meta.url).resolve('typescript/package.json'));
const digest = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const fixtureClaim: TypeScriptClaim = {
  file: 'src/a.ts',
  reference: 'export-from',
  specifier: 'demo',
  position: { offset: 14, line: 1, column: 15 },
  owner: '@types/demo',
  declaration: 'index.d.ts',
};
const fixtureCollection = {
  compiler: {
    name: 'typescript',
    version: '5.9.3',
    entrySha256: 'c'.repeat(64),
  },
  config: 'tsconfig.json',
  claims: [fixtureClaim],
} satisfies TypeScriptCollection;

const previousEvidence = encodeTypeScriptEvidence(fixtureCollection, 'a'.repeat(64));

function run(
  cwd: string,
  args: readonly string[],
  preload?: string,
  timeout = 10000,
): SpawnSyncReturns<string> {
  const options = preload === undefined ? [] : ['--import', pathToFileURL(preload).href];
  const result = spawnSync(process.execPath, [...options, collector, ...args], {
    cwd,
    encoding: 'utf8',
    timeout,
  });
  expect(result.error).toBeUndefined();
  return result;
}

const rootManifest = '{"name":"target","type":"module","devDependencies":{"@types/demo":"1"}}';
const rootConfig =
  '{"compilerOptions":{"module":"Node16","jsx":"preserve"},"files":["src/view.tsx"]}';
const projectPolicy = '{"ignorePaths":["ignored"]}';
const jsxSource = '\uFEFF/* 😺 */ export { item } from "demo";\r\n';
const outsideProgram = 'export const unused = true;\n';

async function fixture(check: (scratch: string, project: string) => Promise<void>): Promise<void> {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'depvitals-artifact-')));
  const project = join(scratch, 'project');
  try {
    await mkdir(join(project, 'src'), { recursive: true });
    await mkdir(join(project, 'ignored'), { recursive: true });
    await mkdir(join(project, 'nested'), { recursive: true });
    const dir = join(project, 'node_modules/typescript');
    await cp(compilerPath, dir, { recursive: true });
    const provider = join(project, 'node_modules/@types/demo');
    await mkdir(provider, { recursive: true });
    await writeFile(join(provider, 'package.json'), '{"name":"@types/demo","types":"index.d.ts"}');
    await writeFile(join(provider, 'index.d.ts'), 'export declare const item: string;');
    for (const [file, contents] of [
      ['package.json', rootManifest],
      ['tsconfig.json', rootConfig],
      ['depvitals.config.json', projectPolicy],
      ['src/view.tsx', jsxSource],
      ['src/not-in-program.ts', outsideProgram],
      ['ignored/not-in-scope.ts', 'excluded'],
      ['nested/package.json', '{}'],
      ['nested/not-in-scope.ts', 'separate owner'],
    ] as const) {
      await writeFile(join(project, file), contents);
    }
    await check(scratch, project);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

describe('TypeScript evidence encoding and publication', () => {
  it('sorts claims by path and then numeric offset and retains exact field ordering', () => {
    const late = {
      ...fixtureClaim,
      position: { offset: 90, line: 9, column: 1 },
    };
    const other = { ...fixtureClaim, file: 'src/z.ts' };
    const left = encodeTypeScriptEvidence(
      { ...fixtureCollection, claims: [other, late, fixtureClaim] },
      'a'.repeat(64),
    );
    const right = encodeTypeScriptEvidence(
      { ...fixtureCollection, claims: [fixtureClaim, other, late] },
      'a'.repeat(64),
    );
    expect(left).toBe(right);
    expect(left).toBe(
      JSON.stringify({
        artifactVersion: 1,
        compiler: fixtureCollection.compiler,
        config: 'tsconfig.json',
        inputSha256: 'a'.repeat(64),
        claims: [fixtureClaim, late, other],
      }) + '\n',
    );
  });

  it('rejects duplicate, non-portable and oversized claim data', () => {
    const encode = (claims: readonly TypeScriptClaim[]): string =>
      encodeTypeScriptEvidence({ ...fixtureCollection, claims }, 'a'.repeat(64));
    expect(() => encode([fixtureClaim, fixtureClaim])).toThrow('Duplicate TypeScript attribution');
    expect(() => encode([{ ...fixtureClaim, declaration: '../index.d.ts' }])).toThrow(
      'non-portable',
    );
    expect(() => encode([{ ...fixtureClaim, file: 'C:/src/a.ts' }])).toThrow('non-portable');
    expect(() => encode([{ ...fixtureClaim, specifier: 'é'.repeat(513) }])).toThrow(
      'invalid claim fields',
    );
    expect(() => encode(Array.from({ length: 50_001 }, () => fixtureClaim))).toThrow('50,000');
    const long = Array.from({ length: 9000 }, (_, offset) => ({
      ...fixtureClaim,
      position: { offset, line: 1, column: offset + 1 },
      specifier: 'a'.repeat(1024),
    }));
    expect(() => encode(long)).toThrow('8 MiB');
  });

  it('writes identical bytes from the compiled command and fingerprints the exact covered file inventory', async () => {
    await fixture(async (scratch, project) => {
      const outcome = run(scratch, ['./project', '--output', 'first.json']);
      expect(outcome).toMatchObject({ status: 0, stdout: '', stderr: '' });
      const reference = [
        ['depvitals.config.json', digest(projectPolicy)],
        ['nested/package.json', digest('{}')],
        ['nested/not-in-scope.ts', digest('separate owner')],
        ['package.json', digest(rootManifest)],
        ['src/not-in-program.ts', digest(outsideProgram)],
        ['src/view.tsx', digest(jsxSource)],
        ['tsconfig.json', digest(rootConfig)],
      ];
      const first = await readFile(join(scratch, 'first.json'), 'utf8');
      const matches = JSON.parse(first) as {
        claims: TypeScriptClaim[];
        inputSha256: string;
      };
      const modules = join(project, 'node_modules');
      for (const path of await readdir(modules, { recursive: true })) {
        const name = path.replaceAll('\\', '/');
        if (
          name.endsWith('/package.json') ||
          name.endsWith('.d.ts') ||
          name === 'typescript/lib/typescript.js'
        )
          reference.push(['node_modules/' + name, digest(await readFile(join(modules, path)))]);
      }
      reference.sort(([a = ''], [b = '']) => (a < b ? -1 : a > b ? 1 : 0));
      const projects = [
        { config: 'tsconfig.json', bases: [], references: [], files: ['src/view.tsx'] },
      ];
      expect(matches).toMatchObject({
        artifactVersion: 2,
        compiler: graphCompiler,
        projects,
        spans: [],
      });
      expect(matches.inputSha256).toBe(
        digest(JSON.stringify([2, graphCompiler, projects, [], reference])),
      );
      expect(matches.claims).toEqual([
        {
          file: 'src/view.tsx',
          project: 'tsconfig.json',
          spanIndex: null,
          reference: 'export-from',
          specifier: 'demo',
          position: {
            offset: jsxSource.indexOf('"demo"'),
            line: 1,
            column: jsxSource.indexOf('"demo"') + 1,
          },
          owner: '@types/demo',
          declaration: 'index.d.ts',
        },
      ]);
      expect(first).not.toContain(scratch);

      await writeFile(join(project, 'ignored/not-in-scope.ts'), 'changed exclusion');
      await writeFile(join(project, 'nested/not-in-scope.ts'), 'changed nested source');
      expect(run(scratch, ['--output', 'second.json', './project'])).toMatchObject({
        status: 0,
        stdout: '',
        stderr: '',
      });
      const nestedChange = JSON.parse(
        await readFile(join(scratch, 'second.json'), 'utf8'),
      ) as typeof matches;
      expect(nestedChange.inputSha256).not.toBe(matches.inputSha256);
      expect(nestedChange.claims).toEqual(matches.claims);
      await writeFile(join(project, 'nested/not-in-scope.ts'), 'separate owner');

      await writeFile(join(project, 'src/not-in-program.ts'), 'export const unused = false;\n');
      expect(run(scratch, ['./project', '--output', 'second.json'])).toMatchObject({
        status: 0,
        stdout: '',
        stderr: '',
      });
      const replaced = JSON.parse(
        await readFile(join(scratch, 'second.json'), 'utf8'),
      ) as typeof matches;
      expect(replaced.inputSha256).not.toBe(matches.inputSha256);
      expect(replaced.claims).toEqual(matches.claims);
    });
  }, 15000);

  it('preserves previous output on failure and refuses project inputs and linked outputs', async () => {
    await fixture(async (scratch, project) => {
      const output = join(scratch, 'evidence.json');
      await writeFile(output, previousEvidence);
      await symlink(output, join(scratch, 'link.json'), 'file');
      const before = await readdir(scratch);
      for (const forbidden of [
        'project/src/view.tsx',
        'project/tsconfig.json',
        'project/node_modules/@types/demo/index.d.ts',
        'link.json',
      ]) {
        const outcome = run(scratch, ['./project', '--output', forbidden]);
        expect(outcome).toMatchObject({ status: 1, stdout: '' });
        expect(outcome.stderr).toMatch(/project input|regular file without symlinks/u);
      }
      const data = join(project, 'data.json');
      await writeFile(data, previousEvidence);
      await writeFile(
        join(project, 'tsconfig.json'),
        '{"compilerOptions":{"module":"Node16","jsx":"preserve","resolveJsonModule":true},"files":["src/view.tsx"]}',
      );
      await writeFile(join(project, 'src/view.tsx'), 'import data from "../data.json";');
      const selectedJson = run(scratch, ['./project', '--output', 'project/data.json']);
      expect(selectedJson).toMatchObject({ status: 1, stdout: '' });
      expect(selectedJson.stderr).toContain('must not replace a project input');
      await expect(collectTypeScriptDeclarations(project)).rejects.toThrow(
        'artifact selected as a TypeScript input',
      );
      expect(await readFile(data, 'utf8')).toBe(previousEvidence);
      await writeFile(join(project, 'src/view.tsx'), 'const = ;');
      const outcome = run(scratch, ['./project', '--output', 'evidence.json']);
      expect(outcome).toMatchObject({ status: 1, stdout: '' });
      expect(outcome.stderr).toContain('TypeScript TS');
      expect(await readFile(output, 'utf8')).toBe(previousEvidence);
      expect(await readdir(scratch)).toEqual(before);
    });
  }, 15000);
  it('refuses to replace existing non-artifacts and refreshes an existing artifact', async () => {
    await fixture(async (scratch, project) => {
      const lock = join(project, 'package-lock.json');
      const notes = join(scratch, 'notes.txt');
      const output = join(project, 'evidence.json');
      const lockContents = '{"lockfileVersion":3,"packages":{}}';
      await writeFile(lock, lockContents);
      await writeFile(notes, 'project notes');
      await writeFile(output, previousEvidence);

      for (const forbidden of [lock, notes]) {
        const outcome = run(scratch, ['./project', '--output', forbidden]);
        expect(outcome).toMatchObject({ status: 1, stdout: '' });
        expect(outcome.stderr).toContain('must not replace an existing non-artifact file');
      }
      expect(await readFile(lock, 'utf8')).toBe(lockContents);
      expect(await readFile(notes, 'utf8')).toBe('project notes');
      expect(run(scratch, ['./project', '--output', output])).toMatchObject({
        status: 0,
        stdout: '',
        stderr: '',
      });
      expect(await readFile(output, 'utf8')).not.toBe(previousEvidence);
    });
  }, 15000);

  it('rejects excess claims during collection before encoding', async () => {
    await fixture(async (_scratch, project) => {
      await writeFile(
        join(project, 'src/view.tsx'),
        'import "demo";\n'.repeat(typeScriptEvidenceClaimLimit + 1),
      );
      await expect(collectTypeScriptDeclarations(project)).rejects.toThrow('50,000 claims');
    });
  }, 60000);

  it('rejects a new JSON output matched by include and respects an explicit exclusion', async () => {
    await fixture(async (scratch, project) => {
      const output = join(project, 'generated/evidence.json');
      await mkdir(dirname(output));
      const config = {
        compilerOptions: { module: 'Node16', resolveJsonModule: true, jsx: 'preserve' },
        include: ['src/**/*.tsx', 'generated/*.json'],
      };
      await writeFile(join(project, 'tsconfig.json'), JSON.stringify(config));
      const args = [project, '--output', output];
      const rejected = run(scratch, args);
      expect(rejected.status).toBe(1);
      expect(rejected.stderr).toContain('must not replace a project input');
      expect(await readdir(dirname(output))).toEqual([]);
      await writeFile(
        join(project, 'tsconfig.json'),
        JSON.stringify({ ...config, exclude: ['generated/evidence.json'] }),
      );
      expect(run(scratch, args).status).toBe(0);
      expect(run(scratch, args).status).toBe(0);
      await expect(
        readBoundTypeScriptEvidence(project, output, undefined, 2),
      ).resolves.toBeDefined();
    });
  }, 30000);

  it('decodes UTF-16LE, UTF-16BE and UTF-8 JSON from the fingerprinted bytes', async () => {
    await fixture(async (_scratch, project) => {
      await writeFile(
        join(project, 'tsconfig.json'),
        rootConfig.replace('"jsx"', '"resolveJsonModule":true,"jsx"'),
      );
      const text = '{"name":"café 😺"}';
      const files = ['le.json', 'be.json', 'utf8.json'];
      await writeFile(
        join(project, 'src/view.tsx'),
        files.map((file) => 'import "./' + file + '";').join('\n'),
      );
      const bytes = Buffer.from('\uFEFF' + text, 'utf16le');
      await writeFile(join(project, 'src/le.json'), bytes);
      await writeFile(join(project, 'src/be.json'), Buffer.from(bytes).swap16());
      await writeFile(join(project, 'src/utf8.json'), '\uFEFF' + text);
      const { program, verifySources } = await openCompilerProgram(
        project,
        await readTypeScriptInputs(project),
      );
      for (const file of files)
        expect(program.getSourceFile(join(project, 'src', file))?.text).toBe(text);
      verifySources();
      await writeFile(join(project, 'src/le.json'), text);
      expect(verifySources).toThrow('source changed during collection');
    });
  }, 15000);

  it('uses the disk spelling for JSON roots, imports and refreshed outputs on the host filesystem', async () => {
    await fixture(async (scratch, project) => {
      const original = join(project, 'src/data.json');
      const variant = join(project, 'src/Data.json');
      await writeFile(original, '{"a":1}');
      const insensitive = await readFile(variant, 'utf8').then(
        () => true,
        () => false,
      );
      if (!insensitive) await writeFile(variant, '{"a":2}');
      await writeFile(join(project, 'src/view.tsx'), 'import "./Data.json";');
      await writeFile(
        join(project, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: { module: 'Node16', resolveJsonModule: true, jsx: 'preserve' },
          files: ['src/view.tsx', 'src/Data.json'],
        }),
      );
      const { program } = await openCompilerProgram(project, await readTypeScriptInputs(project));
      expect(program.getSourceFile(variant)?.text).toBe(insensitive ? '{"a":1}' : '{"a":2}');
      const initial = join(project, 'Evidence.json');
      const output = join(project, 'evidence.json');
      await writeFile(initial, previousEvidence);
      const result = run(scratch, [project, '--output', output]);
      expect(result).toMatchObject({ status: 0, stderr: '' });
      const { artifact } = await readBoundTypeScriptEvidence(project, output, undefined, 2);
      expect(artifact).toMatchObject({
        projects: [{ files: [insensitive ? 'src/data.json' : 'src/Data.json', 'src/view.tsx'] }],
      });
      if (!insensitive) expect(await readFile(initial, 'utf8')).toBe(previousEvidence);
    });
  }, 30000);

  it('protects ignored JSON imports from replacement and permits missing candidates', async () => {
    await fixture(async (scratch, project) => {
      await writeFile(
        join(project, 'tsconfig.json'),
        rootConfig.replace('"jsx"', '"resolveJsonModule":true,"jsx"'),
      );
      const output = join(project, 'ignored/other.json');
      await writeFile(output, previousEvidence);
      await writeFile(join(project, 'src/view.tsx'), 'import data from "../ignored/other.json";');
      const result = run(scratch, [project, '--output', output]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('other.json');
      expect(await readFile(output, 'utf8')).toBe(previousEvidence);
      await writeFile(join(project, 'src/view.tsx'), 'import data from "../ignored/missing.json";');
      await expect(collectTypeScriptDeclarations(project)).resolves.toMatchObject({ claims: [] });
    });
  }, 30000);

  it('invalidates evidence when an artifact appears at a missing alias target', async () => {
    await fixture(async (scratch, project) => {
      await writeFile(
        join(project, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            module: 'commonjs',
            moduleResolution: 'node',
            resolveJsonModule: true,
            jsx: 'preserve',
            paths: { demo: ['./choice.json'] },
          },
          files: ['src/view.tsx'],
        }),
      );
      const output = join(scratch, 'saved.json');
      const choice = join(project, 'choice.json');
      expect(run(scratch, [project, '--output', output]).status).toBe(0);
      const saved = await readBoundTypeScriptEvidence(project, output, undefined, 2);
      expect(saved.artifact.claims).toHaveLength(1);
      await writeFile(choice, previousEvidence);
      await expect(readBoundTypeScriptEvidence(project, output, undefined, 2)).rejects.toThrow(
        'fingerprint changed',
      );
      const before = await readTypeScriptInputs(project);
      await writeFile(choice, encodeTypeScriptEvidence(fixtureCollection, 'b'.repeat(64)));
      expect((await readTypeScriptInputs(project)).inputSha256).toBe(before.inputSha256);
      await expect(collectTypeScriptDeclarations(project)).rejects.toThrow('artifact selected');
    });
  }, 30000);

  it('hashes ordinary JSON including oversized files and rechecks after binding', async () => {
    await fixture(async (scratch, project) => {
      await writeFile(
        join(project, 'tsconfig.json'),
        rootConfig.replace('"jsx"', '"resolveJsonModule":true,"jsx"'),
      );
      const data = join(project, 'other.json');
      const ordinary = previousEvidence.replace(/"claims":.*$/mu, '"claims":[{}]}');
      await writeFile(data, ordinary);
      await writeFile(join(project, 'src/view.tsx'), 'import data from "../other.json";');
      const large = join(project, 'large.json');
      await writeFile(large, ' '.repeat(9 * 1024 * 1024) + '{}');
      const output = join(scratch, 'saved.json');
      expect(run(scratch, [project, '--output', output]).status).toBe(0);
      const context = await createScanContext(project, {
        typescriptEvidencePath: output,
        artifactVersion: 2,
      });
      await writeFile(data, ordinary + ' ');
      await expect(analyzeProjectDetailed(context)).rejects.toThrow(
        'inputs changed during analysis',
      );
      await writeFile(data, ordinary);
      await writeFile(large, ' '.repeat(9 * 1024 * 1024) + '[]');
      await expect(readBoundTypeScriptEvidence(project, output, undefined, 2)).rejects.toThrow(
        'fingerprint changed',
      );
    });
  }, 30000);

  it('recognizes selected artifacts even when package scope was read first', async () => {
    await fixture(async (_scratch, project) => {
      await writeFile(join(project, 'nested/package.json'), previousEvidence);
      await writeFile(join(project, 'nested/a.ts'), 'export {};');
      await writeFile(
        join(project, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: { module: 'Node16', resolveJsonModule: true },
          files: ['nested/package.json'],
        }),
      );
      await expect(collectTypeScriptDeclarations(project)).rejects.toThrow('artifact selected');
    });
  }, 15000);

  it('binds included and imported JSON without treating the output as an input', async () => {
    await fixture(async (scratch, project) => {
      await writeFile(
        join(project, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            module: 'commonjs',
            moduleResolution: 'node',
            allowJs: true,
            baseUrl: './',
            resolveJsonModule: true,
            jsx: 'preserve',
          },
          include: ['src/**/*', 'src/**/*.json'],
        }),
      );
      await mkdir(join(project, 'src/config'));
      const selected = join(project, 'src/config/default.json');
      const imported = join(project, 'settings.json');
      await writeFile(selected, '{}');
      await writeFile(imported, '{}');
      await writeFile(
        join(project, 'src/view.tsx'),
        jsxSource + 'import settings = require("../settings.json");',
      );
      const output = join(project, 'evidence.json');
      const args = [project, '--output', output];
      expect(run(scratch, args)).toMatchObject({ status: 0, stderr: '', stdout: '' });
      const evidence = await readBoundTypeScriptEvidence(project, output, undefined, 2);
      expect(evidence.artifact.claims).toEqual([
        expect.objectContaining({ owner: '@types/demo', specifier: 'demo' }),
      ]);
      for (const file of [selected, imported]) {
        await writeFile(file, '{"changed":true}');
        await expect(readBoundTypeScriptEvidence(project, output, undefined, 2)).rejects.toThrow(
          'fingerprint changed',
        );
        await writeFile(file, '{}');
      }
      await writeFile(join(project, 'depvitals.config.json'), '{"ignorePaths":["src/config"]}');
      const rejected = run(scratch, args);
      expect(rejected.status).toBe(1);
      expect(rejected.stderr).toContain('Unsupported tsconfig.json input');
      expect(rejected.stderr).toContain('default.json');
    });
  }, 30000);

  it('rechecks JavaScript outside the program and the full inventory before returning', async () => {
    await fixture(async (_scratch, project) => {
      await writeFile(
        join(project, 'tsconfig.json'),
        rootConfig.replace('"jsx"', '"allowJs":true,"jsx"'),
      );
      const helper = join(project, 'src/helper.js');
      await writeFile(helper, outsideProgram);
      const inputs = await readTypeScriptInputs(project);
      const { verifySources } = await collectFromInputs(inputs);
      await writeFile(helper, 'export {};');
      await expect(verifySources()).rejects.toThrow('inputs changed during collection');
      await writeFile(helper, outsideProgram);
      await writeFile(join(project, 'src/new.js'), outsideProgram);
      await expect(verifySources()).rejects.toThrow('inputs changed during collection');
    });
  }, 15000);

  it('blocks a competing publisher until the atomic rename completes', async () => {
    await fixture(async (scratch, project) => {
      const output = join(scratch, 'evidence.json');
      const preload = join(scratch, 'compete.mjs');
      await writeFile(output, previousEvidence);
      await writeFile(
        preload,
        `import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const rename = fs.rename;
fs.rename = async (from, to) => {
  if (to === ${JSON.stringify(output)}) {
    const other = spawnSync(process.execPath, process.argv.slice(1), {encoding:'utf8', timeout:10000});
    if (other.status !== 1 || !other.stderr.includes('output is locked')) {
      throw new Error('Competing collector was not blocked: ' + other.status + other.stderr);
    }
  }
  return rename(from, to);
};
syncBuiltinESMExports();`,
      );
      const before = await readdir(scratch);
      const result = run(scratch, [project, '--output', output], preload, 30000);
      expect(result).toMatchObject({ status: 0, stdout: '', stderr: '' });
      expect(await readFile(output, 'utf8')).not.toBe(previousEvidence);
      expect(await readdir(scratch)).toEqual(before);
    });
  }, 35000);

  it('rejects a compiler source edit during the final output read', async () => {
    await fixture(async (scratch, project) => {
      const output = join(scratch, 'evidence.json');
      const preload = join(scratch, 'edit-during-read.mjs');
      await writeFile(output, previousEvidence);
      await writeFile(
        preload,
        `import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const open = fs.open;
fs.open = async (path, ...args) => {
  const handle = await open(path, ...args);
  if (path === ${JSON.stringify(output)} && existsSync(path + '.depvitals.lock')) {
    const read = handle.read.bind(handle);
    handle.read = async (...args) => {
      const result = await read(...args);
      if (result.bytesRead > 0) await fs.writeFile('project/src/view.tsx', 'export {};');
      return result;
    };
  }
  return handle;
};
syncBuiltinESMExports();`,
      );
      const before = await readdir(scratch);
      const result = run(scratch, [project, '--output', output], preload);
      expect(await readFile(join(project, 'src/view.tsx'), 'utf8')).toBe('export {};');
      expect(result).toMatchObject({ status: 1, stdout: '' });
      expect(result.stderr).toContain('inputs changed during collection');
      expect(await readFile(output, 'utf8')).toBe(previousEvidence);
      expect(await readdir(scratch)).toEqual(before);
    });
  }, 15000);

  it.each([
    ['src/not-in-program.ts', 'inputs changed during collection'],
    ['src/local.d.ts', 'inputs changed during collection'],
    ['src/outside.js', 'inputs changed during collection'],
  ])(
    'preserves the previous artifact when %s changes before publication',
    async (changed, diagnostic) => {
      await fixture(async (scratch, project) => {
        await writeFile(join(project, 'src/local.d.ts'), 'export {};');
        const config = rootConfig.replace('"src/view.tsx"', '"src/view.tsx","src/local.d.ts"');
        if (changed.endsWith('.js')) await writeFile(join(project, changed), outsideProgram);
        await writeFile(
          join(project, 'tsconfig.json'),
          changed.endsWith('.js') ? config.replace('"jsx"', '"allowJs":true,"jsx"') : config,
        );
        const output = join(scratch, 'evidence.json');
        const preload = join(scratch, 'change-input.mjs');
        await writeFile(output, previousEvidence);
        await writeFile(
          preload,
          `import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const open = fs.open;
fs.open = async (path, ...args) => {
  const handle = await open(path, ...args);
  if (typeof path === 'string' && path.includes('.depvitals-evidence-')) {
    const sync = handle.sync.bind(handle);
    handle.sync = async () => {
      await sync();
      await fs.writeFile(${JSON.stringify('project/' + changed)}, 'export const edited = true;');
    };
  }
  return handle;
};
syncBuiltinESMExports();`,
        );
        const before = await readdir(scratch);
        const outcome = run(scratch, ['./project', '--output', 'evidence.json'], preload);
        expect(outcome).toMatchObject({ status: 1, stdout: '' });
        expect(outcome.stderr).toContain(diagnostic);
        expect(await readFile(output, 'utf8')).toBe(previousEvidence);
        expect(await readdir(scratch)).toEqual(before);
      });
    },
    15000,
  );
});
