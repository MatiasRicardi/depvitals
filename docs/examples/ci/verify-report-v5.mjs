// Standalone v5 consumer. The published v3 and v4 verifiers keep their own contracts.
import { readFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { posix } from 'node:path';

const require = createRequire(import.meta.url);
const artifactDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const invalidReport = 'Expected one complete UTF-8 JSON report.';
const categories = ['unusedDependencies', 'unusedDevDependencies', 'missingDependencies'];
const declarationOrder = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
];
// Fixed scanner scope for the v5 producer. The verifier is copied independently of its internals.
const previousExclusions = [
  '.cache',
  '.git',
  '.next',
  '.nuxt',
  '.turbo',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'out',
];
const evidenceKindOrder = ['source', 'script', 'config', 'typescript-resolution', 'framework'];
const referenceOrder = [
  'import',
  'export-from',
  'dynamic-import',
  'require',
  'jsdoc-import',
  'vue-script-src',
];
const scriptViaOrder = ['direct', 'mapping', 'runner', 'node-preload'];
const detectorOrder = [
  'eslint',
  'jest',
  'typescript',
  'nodemon',
  'style',
  'primevue',
  'html',
  'grunt',
];
const noticeOrder = [
  'no-supported-sources',
  'nested-package-inputs',
  'workspace-declared',
  'tsconfig-skipped',
  'bower-project',
  'grunt-project',
  'grunt-ambiguous',
  'grunt-jit',
];

function readArtifacts(paths) {
  if (paths.length !== 3) throw new Error('Expected report, diagnostics and status paths.');
  try {
    return paths.map((path) => readFileSync(path));
  } catch {
    throw new Error('Required analysis artifact is missing or unreadable.');
  }
}

function decodeArtifact(bytes, message) {
  try {
    return artifactDecoder.decode(bytes);
  } catch {
    throw new Error(message);
  }
}

function verifySchema(report) {
  let validate;
  try {
    const Ajv = require('ajv');
    if (require('ajv/package.json').version !== '6.15.0')
      throw new Error('Unexpected Ajv version.');
    const schema = JSON.parse(
      readFileSync(require.resolve('depvitals/schemas/report-v5.schema.json'), 'utf8'),
    );
    if (
      schema.$schema !== 'http://json-schema.org/draft-07/schema#' ||
      schema.properties?.schemaVersion?.const !== 5
    ) {
      throw new Error('Unexpected installed report schema.');
    }
    validate = new Ajv().compile(schema);
  } catch {
    throw new Error('Installed Ajv 6.15.0 or DepVitals report v5 schema is missing or invalid.');
  }
  if (!validate(report)) throw new Error('Expected a valid DepVitals v5 report.');
}

function taskOwners(task) {
  return ['copy', 'less', 'watch', 'connect', 'uglify'].includes(task)
    ? ['grunt-contrib-' + task, ...(task === 'uglify' ? ['grunt-contrib-uglify-es'] : [])]
    : [
          'filerev',
          'filerev_replace',
          'jslint',
          'jsonlint',
          'processhtml',
          'svg_sprite',
          'webfont',
        ].includes(task)
      ? ['grunt-' + task.replaceAll('_', '-')]
      : [];
}

function proofKey(proof) {
  return proof.position ? [proof.file, 0, proof.position.offset] : [proof.file, 1, proof.pointer];
}
function details(proof) {
  return proof.position
    ? [proof.selector, proof.position.line, proof.position.column]
    : [proof.value];
}
function packageRoot(value) {
  if (
    !/^(?:@[\w.-]+\/)?[\w-][\w.-]*(?:\/[^/?#:\\\s]+)*$/u.test(value) ||
    value.split('/').some((part) => part === '.' || part === '..' || part === 'node_modules') ||
    isBuiltin(value)
  )
    return undefined;
  return value.split('/', value.startsWith('@') ? 2 : 1).join('/');
}
function inScope(file, scope) {
  const parts = file.split('/');
  return (
    !/[\\:]|\p{Cc}/u.test(file) &&
    parts.every((part) => part && part !== '.' && part !== '..') &&
    !parts.slice(0, -1).some((part) => scope.excludedDirectories.includes(part)) &&
    !scope.ignorePaths.some((path) => file === path || file.startsWith(path + '/'))
  );
}
function angularBuilder(proof) {
  const match = /^\/projects\/([^/]+)\/(architect|targets)\/(build|serve|test)\/builder$/u.exec(
    proof.pointer,
  );
  if (proof.file !== 'angular.json' || !match) return undefined;
  const [owner, builder, ...rest] = proof.value.split(':');
  if (rest.length || !['@angular/build', '@angular-devkit/build-angular'].includes(owner))
    return undefined;
  if (
    match[3] === 'build'
      ? builder === 'application' ||
        (builder === 'browser' && owner === '@angular-devkit/build-angular')
      : builder === (match[3] === 'serve' ? 'dev-server' : 'karma')
  )
    return owner;
  return undefined;
}

// Validate the first direct command independently of the scanner. Supported
// words contain no literal quotes, whitespace or shell separators.
function nextCommandMatches(value, selector) {
  const first = value.split(/&&|[;|\n]/u, 1)[0];
  const words = [];
  for (const raw of first.split(/[ \t\r\f\v]+/u)) {
    if (!raw) continue;
    if (raw.startsWith('#')) break;
    const word = raw.replace(/'([^']*)'|"([^"]*)"/gu, '$1$2');
    if (/['"&]/u.test(word)) return false;
    words.push(word);
  }
  if (words.slice(0, 2).join(' ') !== selector || words.length < 2) return false;
  const action = words[1];
  const flags =
    action === 'build'
      ? ['--turbo', '--turbopack', '--no-lint', '--debug', '--profile']
      : action === 'dev'
        ? ['--turbo', '--turbopack', '--experimental-https']
        : ['--turbo', '--turbopack'];
  for (let i = 2; i < words.length; i++) {
    const arg = words[i];
    if (!arg) return false;
    if (flags.includes(arg)) continue;
    if (action === 'build') return false;
    const equal = arg.indexOf('=');
    if (equal >= 0 && !arg.startsWith('--')) return false;
    const option = equal < 0 ? arg : arg.slice(0, equal);
    const operand = equal < 0 ? words[++i] : arg.slice(equal + 1);
    if (!operand) return false;
    if (option === '-H' || option === '--hostname') {
      if (!/^[\w.:][\w.:-]*$/u.test(operand)) return false;
    } else if (
      option === '-p' ||
      option === '--port' ||
      (action === 'start' && option === '--keepAliveTimeout')
    ) {
      if (!/^\d+$/u.test(operand)) return false;
    } else return false;
  }
  return true;
}

function linkedAngularAsset(origin, provider, selector, owner) {
  const html = /\.html?$/u.test(origin.file);
  if (!html && !/\.(?:css|scss|sass|less)$/u.test(origin.file)) return false;
  if (!/\.(?:css|scss|sass|less)$/u.test(selector) || packageRoot(selector) !== owner) return false;
  if (
    origin.selector === 'node_modules/' + selector
      ? selector === owner
      : html || origin.selector !== selector
  )
    return false;
  const path = provider.position ? provider.selector : provider.value;
  if (!path || path.startsWith('/') || /[\\:?#%\p{Cc}]/u.test(path) || path.trim() !== path)
    return false;
  // Normalization would otherwise erase invalid suffixes such as /.
  if (!(html ? /\.html?$/u : /\.(?:css|scss|sass|less)$/u).test(path)) return false;
  if (provider.position) {
    return (
      /(?<!\.d)\.ts$/u.test(provider.file) &&
      posix.join(posix.dirname(provider.file), path) === origin.file
    );
  }
  return (
    !html &&
    provider.file === 'angular.json' &&
    /^\/projects\/[^/]+\/(?:architect|targets)\/(?:build|test)\/(?:options|configurations\/[^/]+)\/styles\/(?:0|[1-9]\d*)(?:\/input)?$/u.test(
      provider.pointer,
    ) &&
    posix.normalize(path) === origin.file
  );
}

// Derive candidate owners from the proof fields, independently of the package row.
function provesFramework({ rule, origin: o, provider: p, selector: s, owner }) {
  const same = () =>
    compareEvidenceKeys([...proofKey(o), ...details(o)], [...proofKey(p), ...details(p)]) === 0;
  const plugin = p.position && /^vite\.config\.(?:[cm]?js|mts|ts)$/u.test(p.file);
  const script =
    o.position && /\.(?:[cm]?[jt]s|[jt]sx|vue)$/u.test(o.file) && !/[.]d[.][cm]?ts$/u.test(o.file);
  const option =
    /^(\/projects\/[^/]+\/(?:architect|targets)\/(?:build|serve|test))\/(?:options|configurations\/[^/]+)\/(.+)$/u.exec(
      o.pointer,
    );
  switch (rule) {
    case 'react.jsx': {
      if (
        !script ||
        !/\.(?:[cm]?js|jsx|tsx)$/u.test(o.file) ||
        o.selector !== '<' ||
        packageRoot(s) !== owner
      )
        return false;
      const runtime = s.slice(owner.length);
      if (!['/jsx-runtime', '/jsx-dev-runtime'].includes(runtime)) return false;
      if (p.pointer) {
        if (!/\.json$/u.test(p.file)) return false;
        if (p.pointer === '/compilerOptions/jsxImportSource') return p.value === owner;
        return (
          owner === 'react' &&
          p.pointer === '/compilerOptions/jsx' &&
          p.value.toLowerCase() === (runtime === '/jsx-runtime' ? 'react-jsx' : 'react-jsxdev')
        );
      }
      if (plugin && ['@vitejs/plugin-react', '@vitejs/plugin-react-swc'].includes(p.selector))
        return owner === 'react' && runtime === '/jsx-runtime';
      if (p.file === o.file && p.selector === 'automatic' && owner === 'react')
        return runtime === '/jsx-runtime';
      return (plugin || p.file === o.file) && p.selector === owner;
    }
    case 'next.runtime': {
      const page =
        /^(?:src\/)?(?:app\/(?:(?!_)[^/]+\/)*page(?:\.[A-Za-z0-9_-]+)*|pages\/(?!api\/|_(?:app|document|error)\.).+)\.[jt]sx?$/u;
      return (
        script &&
        page.test(o.file) &&
        ['<', 'default'].includes(o.selector) &&
        ['react', 'react-dom'].includes(owner) &&
        p.file === 'package.json' &&
        /^\/scripts\/[^/]+$/u.test(p.pointer) &&
        /^next (?:dev|build|start)$/u.test(s) &&
        nextCommandMatches(p.value, s)
      );
    }
    case 'angular.builder':
      return same() && s === o.value && angularBuilder(o) === owner;
    case 'angular.aot': {
      // The original v5 example placed the compiler config first.
      const [builder, config] = option ? [p, o] : [o, p];
      const target =
        /^(\/projects\/[^/]+\/(?:architect|targets)\/build)\/(?:options|configurations\/[^/]+)\/tsConfig$/u.exec(
          config.pointer,
        );
      return (
        config.file === 'angular.json' &&
        target &&
        /\.json$/u.test(config.value) &&
        !/[\\:?#]|\p{Cc}/u.test(config.value) &&
        config.value
          .replace(/^\.\//u, '')
          .split('/')
          .every((part) => part && part !== '.' && part !== '..') &&
        builder.pointer === target[1] + '/builder' &&
        !!angularBuilder(builder) &&
        ['@angular/compiler-cli', '@angular/compiler', 'typescript'].includes(s) &&
        s === owner
      );
    }
    case 'angular.polyfill':
      if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*(?:\/[\w.@+-]+)*$/u.test(s)) return false;
      return (
        same() &&
        o.file === 'angular.json' &&
        option &&
        !option[1].endsWith('/serve') &&
        /^polyfills(?:\/(?:0|[1-9]\d*))?$/u.test(option[2]) &&
        o.value === s &&
        packageRoot(s) === owner
      );
    case 'angular.asset':
      if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*(?:\/[\w.@+-]+)*$/u.test(s)) return false;
      if (o.position) return linkedAngularAsset(o, p, s, owner);
      return (
        same() &&
        o.file === 'angular.json' &&
        option &&
        !option[1].endsWith('/serve') &&
        (option[2].startsWith('styles/')
          ? /\.(?:css|scss|sass|less)$/u.test(s)
          : /\.[cm]?[jt]sx?$/u.test(s)) &&
        /^(?:styles|scripts)\/(?:0|[1-9]\d*)(?:\/input)?$/u.test(option[2]) &&
        o.value === 'node_modules/' + s &&
        s !== owner &&
        packageRoot(s) === owner
      );
    case 'vue.component':
      return (
        script &&
        o.file.endsWith('.vue') &&
        ['ElButton', 'el-button'].includes(o.selector) &&
        plugin &&
        p.selector === 'ElementPlusResolver' &&
        s === 'element-plus/es' &&
        owner === 'element-plus'
      );
    case 'vue.api':
      return (
        script &&
        plugin &&
        /^[A-Za-z_$][\w$]*$/u.test(o.selector) &&
        { ref: 'vue', useRouter: 'vue-router', defineStore: 'pinia' }[s] === owner &&
        p.selector === owner
      );
    default:
      return false;
  }
}

function verifyProvenance(report) {
  const coordinates = new Map();
  const fields = new Map();
  const claimed = new Map();
  function checkLocation(proof) {
    if (!inScope(proof.file, report.scope)) throw new Error('Evidence outside scan scope.');
    if (proof.position) {
      const { offset, line, column } = proof.position;
      if (
        ![offset, line, column].every(Number.isSafeInteger) ||
        line + column - 2 > offset ||
        (line === 1 && column !== offset + 1)
      )
        throw new Error('Impossible source coordinates.');
      const positions = coordinates.get(proof.file) ?? new Map();
      const previous = positions.get(offset);
      if (previous && (previous.line !== line || previous.column !== column))
        throw new Error('Conflicting source coordinates.');
      if (
        previous?.selector !== undefined &&
        proof.selector !== undefined &&
        previous.selector !== proof.selector
      )
        throw new Error('Conflicting framework selectors at one source location.');
      positions.set(offset, {
        offset,
        line,
        column,
        selector: proof.selector ?? previous?.selector,
      });
      coordinates.set(proof.file, positions);
    } else {
      const key = JSON.stringify(proofKey(proof));
      if (fields.has(key) && fields.get(key) !== proof.value)
        throw new Error('Conflicting configuration values.');
      fields.set(key, proof.value);
    }
  }
  if (report.typescriptResolution && !inScope(report.typescriptResolution.config, report.scope))
    throw new Error('Invalid compiler config path.');
  for (const pkg of report.packages) {
    for (const e of pkg.evidence) {
      if (e.position) checkLocation({ file: e.file, position: e.position });
      if (
        e.kind === 'source' &&
        e.reference === 'vue-script-src' &&
        (!e.file.endsWith('.vue') ||
          packageRoot(e.specifier) !== pkg.name ||
          pkg.name.length > 214 ||
          !/^(?:[a-zA-Z0-9][\w.-]*|@[a-zA-Z0-9][\w.-]*\/[\w-][\w.-]*)(?:\/[\w.@+-]+)*$/u.test(
            e.specifier,
          ))
      )
        throw new Error('Invalid Vue script source.');
      if (e.kind !== 'framework') continue;
      checkLocation(e.origin);
      checkLocation(e.provider);
      if (!pkg.declaredIn.length || pkg.name !== e.owner || !provesFramework(e))
        throw new Error('Invalid framework proof or owner.');
      // Next UI routes and Angular AOT intentionally prove several packages.
      const key = JSON.stringify([
        e.rule,
        ...proofKey(e.origin),
        ...(['next.runtime', 'angular.aot'].includes(e.rule) ? [e.owner] : []),
      ]);
      if (claimed.has(key) && claimed.get(key) !== e.owner)
        throw new Error('Conflicting framework owners.');
      claimed.set(key, e.owner);
    }
  }
  for (const positions of coordinates.values()) {
    let last;
    for (const point of [...positions.values()].sort((a, b) => a.offset - b.offset)) {
      if (last) {
        const distance = point.offset - last.offset;
        if (
          point.line < last.line ||
          (point.line === last.line
            ? point.column - last.column !== distance
            : point.line - last.line + point.column - 1 > distance)
        )
          throw new Error('Inconsistent positions in one source.');
      }
      last = point;
    }
  }
}

function verifyEvidenceOwnership(pkg, verifyTypeScriptEvidence) {
  if (pkg.status === 'unknown') return;
  const declared = pkg.declaredIn.length > 0;
  const acceptsScriptEvidence =
    pkg.declaredIn.includes('dependencies') || pkg.declaredIn.includes('devDependencies');
  let hasSourceEvidence = false;
  for (const evidence of pkg.evidence) {
    if (evidence.kind === 'source') hasSourceEvidence = true;
    if (evidence.kind === 'typescript-resolution') {
      verifyTypeScriptEvidence(evidence, pkg);
      continue;
    }
    if (evidence.kind === 'script' && !acceptsScriptEvidence) {
      throw new Error('Script evidence requires a dependency or devDependency declaration.');
    }
    if (evidence.kind !== 'config') continue;
    if (!declared) throw new Error('Config evidence requires a package declaration.');
    if (evidence.detector === 'html' || evidence.detector === 'grunt') {
      const { file, pointer, value, detector } = evidence;
      const buildFile = /^gruntfile\.[cm]?js$/iu.test(file) || /^grunt\/.*\.[cm]?js$/u.test(file);
      const asset = /^\/asset\/(?:0|[1-9]\d*)$/u.test(pointer);
      const assetPath = value.split(/[?#]/u, 1)[0];
      const prefix = /^(?:\/|(?:\.\.?\/)*)node_modules\//u.exec(assetPath);
      if (
        asset &&
        prefix &&
        assetPath.slice(prefix[0].length).startsWith(pkg.name + '/') &&
        (detector === 'html' ? /\.html?$/iu.test(file) : buildFile)
      )
        continue;
      if (detector === 'grunt') {
        if (buildFile && /^\/loadNpmTasks\/(?:0|[1-9]\d*)$/u.test(pointer) && value === pkg.name)
          continue;
        const task = value.split(':', 1)[0];
        const owners = taskOwners(task);
        if (
          /^grunt\/aliases\.ya?ml$/u.test(file) &&
          /^\/task\/(?:0|[1-9]\d*)\/(?:0|[1-9]\d*)$/u.test(pointer) &&
          owners.includes(pkg.name)
        )
          continue;
      }
      throw new Error('Legacy tooling evidence disagrees with its package or location.');
    }
    if (evidence.detector === 'style') {
      const owners = {
        scss: ['sass', 'sass-embedded'],
        sass: ['sass', 'sass-embedded'],
        less: ['less'],
        styl: ['stylus'],
        stylus: ['stylus'],
      };
      if (
        !Object.hasOwn(owners, evidence.value) ||
        !owners[evidence.value].includes(pkg.name) ||
        !/^\/(?:style\/(?:0|[1-9][0-9]*)\/lang|import\/(?:0|[1-9][0-9]*))$/u.test(evidence.pointer)
      ) {
        throw new Error('Style evidence disagrees with its preprocessor or location.');
      }
    }
    if (
      evidence.detector === 'primevue' &&
      (pkg.name !== 'chart.js' ||
        evidence.value !== 'primevue/chart' ||
        !/^\/import\/(?:0|[1-9][0-9]*)$/u.test(evidence.pointer))
    ) {
      throw new Error('PrimeVue Chart evidence disagrees with its package or location.');
    }
    if (evidence.detector === 'nodemon' && evidence.value !== pkg.name) {
      throw new Error('Nodemon executable disagrees with its owning package.');
    }
    if (evidence.detector === 'typescript') {
      // Draft 7 has already checked the pointer and its corresponding selector grammar.
      const owner = evidence.pointer.startsWith('/compilerOptions/types/')
        ? `@types/${evidence.value}`
        : evidence.value.split('/', evidence.value.startsWith('@') ? 2 : 1).join('/');
      if (owner !== pkg.name) {
        throw new Error('TypeScript config selector disagrees with its owning package.');
      }
    }
  }
  if (!declared && !hasSourceEvidence && !pkg.excluded) {
    throw new Error('Package record requires a declaration, source evidence or exclusion.');
  }
}

function createTypeScriptEvidenceVerifier(scope) {
  const fixedExcludedDirectories = [...previousExclusions, 'bower_components'].sort();
  const byOccurrence = new Map();
  if (
    scope.excludedDirectories.length !== fixedExcludedDirectories.length ||
    !fixedExcludedDirectories.every((name, index) => name === scope.excludedDirectories[index])
  ) {
    throw new Error('Excluded directories disagree with the fixed v5 scan scope.');
  }
  const excludedDirectories = new Set(fixedExcludedDirectories);
  const extensions = new Set(scope.sourceExtensions);
  let claims = 0;
  return (evidence, pkg) => {
    const { file, reference, specifier, position, owner, declaration } = evidence;
    if (
      ++claims > 50_000 ||
      [file, specifier, declaration].some((value) => Buffer.byteLength(value) > 1024)
    ) {
      throw new Error('TypeScript evidence exceeds its record or field limit.');
    }
    if (owner !== pkg.name || pkg.declaredIn.length === 0) {
      throw new Error('TypeScript evidence disagrees with its declared owning package.');
    }
    if (
      (specifier.startsWith('node:') || (reference !== 'symbol' && isBuiltin(specifier))) &&
      owner !== '@types/node'
    ) {
      throw new Error('Node builtin evidence requires the @types/node owner.');
    }
    if (
      !extensions.has(posix.extname(file)) ||
      file
        .split('/')
        .slice(0, -1)
        .some((part) => excludedDirectories.has(part)) ||
      scope.ignorePaths.some((rule) => file === rule || file.startsWith(rule + '/'))
    ) {
      throw new Error('TypeScript evidence file is outside the effective scan scope.');
    }
    const occurrence = JSON.stringify([file, position.offset]);
    const attribution = JSON.stringify([
      owner,
      reference,
      specifier,
      position.line,
      position.column,
    ]);
    const previous = byOccurrence.get(occurrence);
    if (previous !== undefined && previous !== attribution) {
      throw new Error('Conflicting TypeScript attribution for one source occurrence.');
    }
    byOccurrence.set(occurrence, attribution);
  };
}

function validBowerAsset(name, file, value) {
  if (
    !/^gruntfile\.[cm]?js$/iu.test(file) &&
    !/^grunt\/.*\.[cm]?js$/u.test(file) &&
    !/\.html?$/iu.test(file)
  )
    return false;
  const path = value.split(/[?#]/u, 1)[0];
  const prefix = /^(?:\/|(?:\.\.?\/)*)bower_components\//u.exec(path);
  if (!prefix || /[\\{}%]/u.test(path)) return false;
  if (
    prefix[0].includes('../') &&
    !posix.join(posix.dirname(file), path).startsWith('bower_components/')
  )
    return false;
  const asset = path.slice(prefix[0].length);
  return (
    asset.toLowerCase().startsWith(name + '/') &&
    asset
      .split('/')
      .every((part) => part && !['.', '..', 'node_modules', 'bower_components'].includes(part))
  );
}

function validLegacyHint(
  { packageName: name, reason, file, value },
  { declared, explaining, command, scope },
) {
  if (reason !== 'grunt-command' && !inScope(file, scope)) return false;
  if (reason.startsWith('bower-')) {
    if (
      name.length > 214 ||
      !/^(?:[a-z0-9][a-z0-9._-]*|@[a-z0-9][a-z0-9._-]*\/[a-z0-9_-][a-z0-9._-]*)$/u.test(name)
    )
      return false;
    if (declared.has(name) !== (reason === 'bower-duplicate')) return false;
    if (reason === 'bower-umd')
      return /^(?:lib|vendor|vendors)\/.*\.js$/u.test(file) && value === name;
    return validBowerAsset(name, file, value);
  }
  if (!declared.has(name)) return false;
  switch (reason) {
    case 'grunt-command':
      return (
        file === 'package.json' &&
        value === 'grunt' &&
        ['grunt', 'grunt-cli'].includes(name) &&
        (explaining || (command && declared.has('grunt') && declared.has('grunt-cli')))
      );
    case 'grunt-jit':
      return /^gruntfile\.[cm]?js$/iu.test(file) && value === 'jitGrunt' && name === 'jit-grunt';
    case 'grunt-alias':
    case 'grunt-task': {
      if (!/^grunt\/aliases\.ya?ml$/u.test(file) || !/^[\w-]+(?::[\w.-]+)*$/u.test(value))
        return false;
      const owners = taskOwners(value.split(':', 1)[0]);
      if (!owners.includes(name)) return false;
      return reason === 'grunt-alias'
        ? explaining || command
        : owners.length > 1 && (explaining || owners.every((owner) => declared.has(owner)));
    }
    default:
      return false;
  }
}

function informationalStatuses(report) {
  const statuses = new Map();
  // Explanations retain only the selected package and its own hints. Cross-package
  // command evidence and competing declarations are visible only in full scans.
  const explaining = report.mode === 'explain';
  const command = report.packages.some(
    (pkg) =>
      ['grunt', 'grunt-cli'].includes(pkg.name) &&
      pkg.evidence.some((e) => e.kind === 'script' && e.command === 'grunt'),
  );
  const declared = new Set(report.packages.filter((p) => p.declaredIn.length).map((p) => p.name));
  // A command collision alone leaves grunt-cli unused. Diagnostics identify
  // a Grunt project. Without that context, both producer outcomes are possible.
  const cli = report.packages.find((pkg) => pkg.name === 'grunt-cli');
  const reviewCommand =
    report.legacyHints?.some((hint) =>
      ['grunt-alias', 'grunt-task', 'grunt-jit'].includes(hint.reason),
    ) ||
    (report.diagnostics?.notices.includes('grunt-project') ?? cli?.underlyingFindings.length === 0);
  const context = { declared, explaining, command, scope: report.scope };
  for (const hint of report.legacyHints ?? []) {
    // Validate even hints shadowed by direct evidence or a higher-priority status.
    if (!validLegacyHint(hint, context)) throw new Error('Invalid legacy hint.');
    const { packageName: name, reason } = hint;
    if (reason === 'bower-duplicate') statuses.set(name, 'externally-used');
    else if (
      !statuses.has(name) &&
      reason.startsWith('grunt-') &&
      (reason !== 'grunt-command' || (name === 'grunt-cli' && reviewCommand))
    ) {
      statuses.set(name, 'needs-review');
    }
  }
  return statuses;
}

function verifyPackageFindings(report) {
  const informational = informationalStatuses(report);
  const remaining = new Map(categories.map((key) => [key, new Set(report.findings[key])]));
  for (const [key, names] of remaining) {
    if (names.size !== report.counts[key]) throw new Error('Invalid findings or counts.');
  }

  const excludedNames = new Set(report.scope.ignoreDependencies);
  const verifyTypeScriptEvidence = createTypeScriptEvidenceVerifier(report.scope);
  const seen = new Set();
  for (const pkg of report.packages) {
    if (seen.has(pkg.name)) throw new Error('Duplicate package name.');
    seen.add(pkg.name);
    for (const category of pkg.findings) {
      if (!remaining.get(category).delete(pkg.name)) {
        throw new Error('Package findings disagree with report findings.');
      }
    }

    if (pkg.excluded !== excludedNames.has(pkg.name)) {
      throw new Error('Package exclusion disagrees with report scope.');
    }
    const expectedVisible = pkg.excluded ? [] : pkg.underlyingFindings;
    if (
      pkg.findings.length !== expectedVisible.length ||
      !pkg.findings.every((category) => expectedVisible.includes(category))
    ) {
      throw new Error('Package findings disagree with underlying findings.');
    }
    const expectedUnderlying = [];
    if (pkg.declaredIn.length === 0 && pkg.evidence.some(({ kind }) => kind === 'source')) {
      expectedUnderlying.push('missingDependencies');
    }
    const info =
      pkg.evidence.length === 0 &&
      pkg.declaredIn.some((group) => group === 'dependencies' || group === 'devDependencies')
        ? informational.get(pkg.name)
        : undefined;
    if (pkg.evidence.length === 0 && !info) {
      if (pkg.declaredIn.includes('dependencies')) expectedUnderlying.push('unusedDependencies');
      if (pkg.declaredIn.includes('devDependencies'))
        expectedUnderlying.push('unusedDevDependencies');
    }
    if (
      pkg.underlyingFindings.length !== expectedUnderlying.length ||
      !pkg.underlyingFindings.every((category) => expectedUnderlying.includes(category))
    ) {
      throw new Error('Package underlying findings disagree with declarations or evidence.');
    }
    const expectedStatus =
      report.query?.known === false
        ? 'unknown'
        : pkg.excluded
          ? 'excluded'
          : expectedUnderlying.includes('missingDependencies')
            ? 'missing'
            : expectedUnderlying.length > 0
              ? 'unused'
              : pkg.evidence.length > 0
                ? 'used'
                : (info ?? 'declared');
    if (pkg.status !== expectedStatus) throw new Error('Package status disagrees with findings.');
    verifyEvidenceOwnership(pkg, verifyTypeScriptEvidence);
  }

  if (report.mode === 'scan' && [...excludedNames].some((name) => !seen.has(name))) {
    throw new Error('Report scope excludes an unlisted package.');
  }
  if ([...remaining.values()].some((names) => names.size > 0)) {
    throw new Error('Report findings disagree with package findings.');
  }
}

function requireIncreasing(values, label) {
  for (let index = 1; index < values.length; index++) {
    if (values[index - 1] >= values[index]) {
      throw new Error(`${label} are out of order or contain duplicates.`);
    }
  }
}

// Equal sort keys also identify the same semantic record. Additive properties are ignored.
function evidenceKey(evidence) {
  const common = [evidenceKindOrder.indexOf(evidence.kind), evidence.file];
  switch (evidence.kind) {
    case 'framework':
      return [
        common[0],
        evidence.rule,
        evidence.owner,
        ...proofKey(evidence.origin),
        ...proofKey(evidence.provider),
        evidence.selector,
        ...details(evidence.origin),
        ...details(evidence.provider),
      ];
    case 'source': {
      const { offset, line, column } = evidence.position;
      return [
        ...common,
        offset,
        referenceOrder.indexOf(evidence.reference),
        evidence.specifier,
        line,
        column,
      ];
    }
    case 'typescript-resolution':
      return [
        ...common,
        evidence.position.offset,
        evidence.reference,
        evidence.specifier,
        evidence.owner,
        evidence.declaration,
        evidence.position.line,
        evidence.position.column,
      ];
    case 'script':
      return [
        ...common,
        evidence.pointer,
        evidence.occurrence,
        scriptViaOrder.indexOf(evidence.via),
        evidence.command,
      ];
    case 'config':
      return [
        ...common,
        evidence.pointer,
        detectorOrder.indexOf(evidence.detector),
        evidence.value,
      ];
  }
}

function compareEvidenceKeys(left, right) {
  for (const [index, value] of left.entries()) {
    const other = right[index];
    if (value !== other) return value < other ? -1 : 1;
  }
  return 0;
}

function verifyEvidenceSequence(records) {
  let previous;
  for (const evidence of records) {
    if (
      evidence.kind !== 'framework' &&
      evidence.file.split('/').some((part) => part === '' || part === '.' || part === '..')
    ) {
      throw new Error('Evidence file must use a project-relative path.');
    }
    const key = evidenceKey(evidence);
    if (previous !== undefined) {
      const order = compareEvidenceKeys(previous, key);
      if (order === 0) throw new Error('Duplicate semantic evidence.');
      if (order > 0) throw new Error('Package evidence is out of order.');
    }
    previous = key;
  }
}

function verifyCanonicalSequences(report) {
  for (const field of [
    'sourceExtensions',
    'excludedDirectories',
    'ignorePaths',
    'ignoreDependencies',
  ]) {
    requireIncreasing(report.scope[field], `Scope ${field} entries`);
  }
  for (const category of categories) {
    requireIncreasing(report.findings[category], `Finding names in ${category}`);
  }
  requireIncreasing(
    report.packages.map(({ name }) => name),
    'Package names',
  );
  for (const pkg of report.packages) {
    requireIncreasing(
      pkg.declaredIn.map((group) => declarationOrder.indexOf(group)),
      'Declaration groups',
    );
    requireIncreasing(
      pkg.underlyingFindings.map((category) => categories.indexOf(category)),
      'Underlying finding categories',
    );
    requireIncreasing(
      pkg.findings.map((category) => categories.indexOf(category)),
      'Visible finding categories',
    );
    verifyEvidenceSequence(pkg.evidence);
  }
}

function verifyDiagnostics(diagnostics) {
  if (diagnostics === undefined) return;
  const { sourceFilesScanned: total, nestedPackageSourceFiles: nested, notices } = diagnostics;
  if (
    nested > total ||
    notices.includes('no-supported-sources') !== (total === 0) ||
    notices.includes('nested-package-inputs') !== nested > 0
  ) {
    throw new Error('Diagnostic notices disagree with source counts.');
  }
  let previous = '';
  for (const notice of notices) {
    if (typeof notice === 'string') {
      if (previous) throw new Error('Skipped input must follow ordinary notices.');
    } else {
      if (notice.file <= previous) throw new Error('Duplicate or unordered skipped input.');
      previous = notice.file;
    }
  }
  if (
    notices
      .filter((n) => typeof n === 'string')
      .some(
        (notice, index) =>
          index > 0 && noticeOrder.indexOf(notices[index - 1]) >= noticeOrder.indexOf(notice),
      )
  ) {
    throw new Error('Diagnostic notices are out of order.');
  }
}

function verify(paths) {
  const [reportBytes, diagnosticsBytes, statusBytes] = readArtifacts(paths);
  const status = decodeArtifact(statusBytes, 'Invalid scan status.');
  const diagnostics = decodeArtifact(diagnosticsBytes, 'Expected UTF-8 diagnostics.');
  const stdout = decodeArtifact(reportBytes, invalidReport);
  if (status !== '0\n' && status !== '1\n') throw new Error('Invalid scan status.');
  if (status === '1\n' && stdout.length === 0 && diagnostics.trim() !== '') {
    console.error('DepVitals analysis failed. See the diagnostics artifact.');
    return 1;
  }

  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    throw new Error(invalidReport);
  }

  verifySchema(report);
  if (
    diagnostics !== '' &&
    !(
      report.analysis.mode === 'static' &&
      /^Warning: TypeScript analysis unavailable\. [^\r\n]+ Continuing with static analysis\.\n$/u.test(
        diagnostics,
      )
    )
  )
    throw new Error('Unexpected diagnostics for a completed report.');
  if (report.query) {
    const [pkg] = report.packages;
    if (
      pkg.name !== report.query.packageName ||
      report.query.known !== (pkg.status !== 'unknown') ||
      (!report.query.known && (pkg.declaredIn.length || pkg.excluded || pkg.evidence.length)) ||
      report.legacyHints?.some((h) => h.packageName !== pkg.name)
    )
      throw new Error('Invalid package explanation.');
  }
  verifyProvenance(report);
  if (report.tool.version.trim() === '') {
    throw new Error('Expected a DepVitals v5 scan report.');
  }
  verifyPackageFindings(report);
  verifyDiagnostics(report.diagnostics);
  verifyCanonicalSequences(report);
  const [unused, unusedDev, missing] = categories.map((key) => report.counts[key]);
  const hasFindings = report.query?.known === false || unused > 0 || unusedDev > 0 || missing > 0;
  if (status !== (hasFindings ? '1\n' : '0\n')) {
    throw new Error('Scan status disagrees with report findings.');
  }
  if (report.query?.known === false) {
    console.error('Unknown package.');
    return 1;
  }
  if (hasFindings) {
    console.error(
      `DepVitals findings: ${unused} unused, ${unusedDev} unused dev, ${missing} missing.`,
    );
    return 1;
  }
  console.log('DepVitals scan passed.');
  return 0;
}

try {
  process.exitCode = verify(process.argv.slice(2));
} catch (error) {
  console.error(`Invalid DepVitals analysis artifacts. ${error.message}`);
  process.exitCode = 2;
}
