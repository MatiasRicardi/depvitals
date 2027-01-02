import { spawnSync } from 'node:child_process';
import {
  createReadStream,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, extname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

const sourceRepository = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(import.meta.url);
const decoder = new TextDecoder('utf-8', { fatal: true });
const sourceDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const jsdocTags = new Set([
  'type',
  'param',
  'return',
  'returns',
  'typedef',
  'property',
  'extends',
  'implements',
]);
const groups = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const frameworks = [
  'react',
  'react-dom',
  'vite',
  '@vitejs/plugin-react',
  '@vitejs/plugin-react-swc',
  'next',
  '@angular/core',
  '@angular/cli',
  '@angular/build',
  '@angular-devkit/build-angular',
  'vue',
  '@vitejs/plugin-vue',
  '@vitejs/plugin-vue-jsx',
  'unplugin-auto-import',
  'unplugin-vue-components',
  'typescript',
];
const reportNames = ['report.json', 'stderr.txt', 'status.txt'];

export function isolatedEnv(home) {
  return {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: home,
    CI: 'true',
    LANG: 'C.UTF-8',
    DEPVITALS_NO_UPDATE_CHECK: '1',
    npm_config_userconfig: join(home, 'npm-userconfig'),
    npm_config_globalconfig: join(home, 'npm-globalconfig'),
    npm_config_update_notifier: 'false',
  };
}

export function installConsumer(workspace) {
  const consumer = join(workspace, 'consumer');
  mkdirSync(consumer, { mode: 0o700 });
  const env = isolatedEnv(workspace);
  const npm = (args, cwd) =>
    spawnSync('npm', args, {
      cwd,
      env,
      encoding: 'utf8',
      maxBuffer: 2 * 1024 * 1024,
      timeout: 120_000,
    });
  const pack = npm(
    ['pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', workspace],
    sourceRepository,
  );
  if (pack.error || pack.status !== 0) {
    throw new Error('Unable to pack the built DepVitals checkout.', { cause: pack.error });
  }
  const packageInfo = JSON.parse(pack.stdout)[0];
  if (
    packageInfo.name !== 'depvitals' ||
    !/^depvitals-[0-9A-Za-z.+-]+\.tgz$/u.test(packageInfo.filename)
  ) {
    throw new Error('Unexpected package identity.');
  }
  writeFileSync(
    join(consumer, 'package.json'),
    '{"name":"framework-compatibility-consumer","private":true}\n',
  );
  const install = npm(
    [
      'install',
      '--offline',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      join(workspace, packageInfo.filename),
    ],
    consumer,
  );
  if (install.error || install.status !== 0) {
    throw new Error('Unable to install the local DepVitals tarball.', { cause: install.error });
  }
  const verifier = join(consumer, 'verify-report-v5.mjs');
  copyFileSync(join(sourceRepository, 'docs/examples/ci/verify-report-v5.mjs'), verifier);
  const cli = join(consumer, 'node_modules/depvitals/dist/cli/index.js');
  symlinkSync(
    dirname(require.resolve('ajv/package.json')),
    join(consumer, 'node_modules/ajv'),
    'dir',
  );
  return { consumer, env, cli, verifier, version: packageInfo.version };
}

export async function sha256File(file) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

function readBoundedFile(path, limit = 2 * 1024 * 1024) {
  const info = statSync(path);
  if (!info.isFile() || info.size > limit) throw new Error('Expected a bounded regular file.');
  return readFileSync(path);
}

// A missing entry is distinct from one that cannot be read safely.
function readSnapshotSource(root, file) {
  const parts = file.split('/');
  if (/[\\:]|\p{Cc}/u.test(file) || parts.some((part) => !part || part === '.' || part === '..'))
    return undefined;
  try {
    if (!lstatSync(root).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  try {
    let path = root;
    // These are private extracted trees. Never traverse an archive-provided symlink.
    for (const [index, part] of parts.entries()) {
      path = join(path, part);
      const info = lstatSync(path);
      if (index === parts.length - 1 ? !info.isFile() : !info.isDirectory()) return undefined;
    }
    return readBoundedFile(path);
  } catch (error) {
    return error.code === 'ENOENT' ? null : undefined;
  }
}

function indexScriptReferences(references, file, source, base = 0) {
  // Only parse text with the repo's pinned dev compiler. No program, project configuration or
  // target dependency participates in proving the reported literal.
  const script = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  if (script.parseDiagnostics.length) return false;
  const typescript = /\.(?:[cm]?ts|tsx)$/u.test(file);
  const bareRequires = [];
  let ambiguousRequire = false;
  const record = (literal, reference) => {
    if (!literal || !ts.isStringLiteral(literal)) return;
    const offset = literal.getStart(script);
    const quote = source[offset];
    if ((quote === '"' || quote === "'") && source[literal.end - 1] === quote) {
      references.set(base + offset, { reference, specifier: literal.text });
    }
  };

  function isAmbientModuleStatement(node) {
    if (
      !typescript ||
      !node.parent ||
      !ts.isModuleBlock(node.parent) ||
      ts.isExternalModule(script)
    )
      return false;
    const declaration = node.parent.parent;
    return (
      ts.isModuleDeclaration(declaration) &&
      declaration.parent === script &&
      ts.isStringLiteral(declaration.name) &&
      !ts.isExternalModuleNameRelative(declaration.name.text) &&
      (script.isDeclarationFile ||
        declaration.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword))
    );
  }

  function visit(node, doc = false) {
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && (doc || typescript)) {
      record(node.argument.literal, doc ? 'jsdoc-import' : 'dynamic-import');
    }
    if (!doc) {
      if (node.parent === script || isAmbientModuleStatement(node)) {
        if (ts.isImportDeclaration(node) && (typescript || !node.importClause?.isTypeOnly)) {
          record(node.moduleSpecifier, 'import');
        } else if (ts.isExportDeclaration(node) && (typescript || !node.isTypeOnly)) {
          record(node.moduleSpecifier, 'export-from');
        } else if (
          typescript &&
          ts.isImportEqualsDeclaration(node) &&
          ts.isExternalModuleReference(node.moduleReference)
        ) {
          record(node.moduleReference.expression, 'require');
        }
      }
      if (ts.isCallExpression(node) && !node.questionDotToken && !node.typeArguments) {
        const [specifier, options] = node.arguments;
        if (
          node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          (node.arguments.length === 1 ||
            (node.arguments.length === 2 && ts.isObjectLiteralExpression(options)))
        ) {
          record(specifier, 'dynamic-import');
        } else if (
          node.arguments.length === 1 &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'require'
        ) {
          bareRequires.push(specifier);
        }
      }
      // Without binding or execution, other uses of `require` can be a local binding, write,
      // or indirect call. Keep their containing script from proving a bare require.
      if (
        ts.isWithStatement(node) ||
        (ts.isIdentifier(node) &&
          node.text === 'require' &&
          !(ts.isCallExpression(node.parent) && node.parent.expression === node))
      ) {
        ambiguousRequire = true;
      }
      if (!script.jsDocDiagnostics?.length) {
        for (const comment of node.jsDoc ?? []) {
          for (const tag of comment.tags ?? []) {
            if (jsdocTags.has(tag.tagName.text)) visit(tag, true);
          }
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, doc));
  }

  visit(script);
  if (!ambiguousRequire) {
    for (const literal of bareRequires) record(literal, 'require');
  }
  return true;
}

function indexChangedReferences(pinnedRoot, upstreamRoot, file) {
  const before = readSnapshotSource(pinnedRoot, file);
  const after = readSnapshotSource(upstreamRoot, file);
  if (!after || (before !== null && (!before || before.equals(after)))) return undefined;

  try {
    const source = sourceDecoder.decode(after);
    const extension = extname(file).toLowerCase();
    const references = new Map();
    if (extension === '.vue') {
      // Reuse only the built SFC container reader. Its script bodies are parsed independently.
      const { collectVueScriptSpans } = require('../../dist/scanner/vueScriptSpans.js');
      const spans = collectVueScriptSpans(source, undefined, false, (specifier, offset) => {
        references.set(offset, { reference: 'vue-script-src', specifier });
      });
      for (const { start, end, language } of spans) {
        if (
          !indexScriptReferences(references, 'script.' + language, source.slice(start, end), start)
        )
          return undefined;
      }
    } else if (
      !/^\.(?:[cm]?[jt]s|[jt]sx)$/u.test(extension) ||
      !indexScriptReferences(
        references,
        (/\.d\.[cm]?ts$/iu.test(file) ? 'script.d' : 'script') + extension,
        source,
      )
    ) {
      return undefined;
    }
    return references;
  } catch {
    // Invalid UTF-8, malformed Vue markup and parser failures leave the alert eligible.
    return undefined;
  }
}

export function compareSourceInputs(pinnedRoot, upstreamRoot) {
  let previousFile;
  let changedReferences;
  return ({ file, reference, specifier, position }) => {
    if (file !== previousFile) {
      previousFile = file;
      changedReferences = indexChangedReferences(pinnedRoot, upstreamRoot, file);
    }
    const proof = changedReferences?.get(position.offset);
    return proof !== undefined && proof.reference === reference && proof.specifier === specifier;
  };
}

export function inspectManifest(root) {
  const manifest = JSON.parse(decoder.decode(readBoundedFile(join(root, 'package.json'))));
  const declarations = Object.assign(Object.create(null), ...groups.map((key) => manifest[key]));
  return {
    packageDeclared: (name) => Object.hasOwn(declarations, name),
    frameworkVersions: Object.fromEntries(
      frameworks.flatMap((key) =>
        typeof declarations[key] === 'string' ? [[key, declarations[key]]] : [],
      ),
    ),
  };
}

export function findWitness(root, check) {
  const files = [check.witness, ...(check.witnesses ?? [])].map(({ file, contains }) => {
    try {
      const bytes = readBoundedFile(join(root, file));
      return {
        file,
        present: decoder.decode(bytes).includes(contains),
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    } catch {
      return { file, present: false, sha256: null };
    }
  });
  return { present: files.every(({ present }) => present), files };
}

export const argsFor = (root) => [root, '--format', 'json', '--diagnostics', '--typescript', 'off'];

export function scan(installation, root, scratch) {
  const options = {
    cwd: installation.consumer,
    env: installation.env,
    timeout: 120_000,
    maxBuffer: 32 * 1024 * 1024,
  };
  const start = performance.now();
  const result = spawnSync(process.execPath, [installation.cli, ...argsFor(root)], options);
  const ms = Math.round(performance.now() - start);
  const channels = {
    status: result.status,
    signal: result.signal,
    stdoutBytes: result.stdout?.length ?? 0,
    stderrBytes: result.stderr?.length ?? 0,
  };
  if (
    result.error ||
    ![0, 1].includes(result.status) ||
    !channels.stdoutBytes ||
    channels.stderrBytes
  ) {
    return {
      ms,
      channels,
      error: 'Unsuccessful status or unexpected output channels.',
      detail: result.error?.code ?? result.stderr?.subarray(0, 8192).toString('utf8'),
    };
  }
  const paths = reportNames.map((name) => join(scratch, name));
  [result.stdout, result.stderr, String(result.status) + '\n'].forEach((data, index) =>
    writeFileSync(paths[index], data),
  );
  const verify = spawnSync(process.execPath, [installation.verifier, ...paths], options);
  if (verify.error || verify.status !== result.status) {
    return {
      ms,
      channels,
      error: 'Invalid report schema or report semantics.',
      detail: verify.error?.code ?? verify.stderr?.subarray(0, 8192).toString('utf8'),
    };
  }
  const report = JSON.parse(decoder.decode(result.stdout));
  if (
    report.analysis.mode !== 'static' ||
    !report.diagnostics ||
    report.query ||
    report.tool.version !== installation.version
  ) {
    return {
      ms,
      channels,
      error: 'Expected a complete static diagnostic scan from the installed build.',
    };
  }
  return { ms, channels, report };
}
