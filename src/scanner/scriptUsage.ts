/**
 * Basic package.json script usage detection.
 *
 * This module answers exactly one narrow question: which declared dependencies are referenced by
 * the static strings found in a project's `package.json` `scripts`? It turns those strings into a
 * conservative set of package names that have clear static usage evidence, so later steps can avoid
 * reporting them as unused.
 *
 * It deliberately does not:
 * - execute, expand, substitute, resolve, spawn, source or evaluate anything;
 * - shell-out, read the filesystem or consult `node_modules`;
 * - map arbitrary shell binaries to packages; only the small, explicit `BINARY_TO_PACKAGE` list is
 *   ever translated, and only against declared packages;
 * - report missing dependencies (undeclared command tokens are ignored);
 * - inspect installed `bin` metadata, config, workspaces or framework detectors.
 *
 * The strings are treated as inert text. This module performs no I/O and has no side effects.
 *
 * Recognition is intentionally conservative:
 * - a shell segment's first effective command token counts only when that token is exactly a package
 *   name, so paths and package subpaths (`scripts/build.js`, `eslint/bin/cli`) are never usage
 *   evidence for the package they point into;
 * - the explicit `BINARY_TO_PACKAGE` allowlist translates a recognized direct executable (for
 *   example `tsc` -> `typescript`) to its declared package; every other command keeps exact-name
 *   matching. Collision-sensitive entries keep exact-name precedence instead (see
 *   `COLLISION_SENSITIVE_BINARIES`), so one executable never marks two competing providers as used.
 * - the catalog is a static allowlist of known executable aliases: every entry was verified against
 *   the published `bin` metadata of its package before being added. It is not auto-discovery of npm
 *   `bin` fields and it is not framework support - any other executable keeps exact-name matching;
 * - the five documented package-runner forms count (`npx`, `npm exec`, `pnpm exec`, `pnpm dlx`,
 *   `yarn dlx`) with the package in its immediate position;
 * - the supported option prefix of exact `node` commands can credit explicit preload modules;
 * - leading POSIX environment assignments (`NODE_ENV=test`, `FOO=1 BAR=2`) are skipped;
 * - quoted tokens keep their content, so separators and text inside quotes are not misread.
 *
 * Shell syntax this scanner does not understand invalidates the segment that contains it: single `&`
 * (background execution), redirection (`<`, `>`), command and parameter expansion (`$(...)`,
 * `${...}`), legacy backtick substitution and backslash escapes outside single quotes, plus a quote
 * that is still open at the end of the script. Each such region is consumed as an opaque block, so a
 * separator inside it never delimits the surrounding script. An invalidated segment yields no
 * evidence at all, while the neighbouring segments delimited by real supported separators are still
 * analyzed normally. Here-document payloads stay opaque; scanning resumes only after a proven
 * literal closing delimiter. Unknown headers discard the unproven remainder.
 */

import {
  compareEvidence,
  compareStrings,
  jsonPointer,
  type ConfigOccurrence,
  type ScriptEvidence,
} from '../core/evidence.js';

import { isExactPackageRoot } from '../config/ignoreDependencies.js';

import { classifyPackageSpecifier } from './packageSpecifier.js';

/**
 * A single lexical token produced by the script scanner.
 *
 * `value` is the token content with surrounding quotes removed. A quoted token such as `'prettier'`
 * yields the value `prettier`; an assignment token such as `FOO="a;b"` yields `FOO=a;b`.
 * `isAssignment` records an unquoted name and equals sign in the original word.
 * `hasParameterExpansion` tracks active simple shell parameter expansion for the Node preload prefix only.
 */
type Token = {
  readonly value: string;
  readonly isAssignment: boolean;
  readonly hasParameterExpansion: boolean;
};

/**
 * One command segment delimited by a supported separator (`&&`, `||`, `;`, `|`, newline).
 *
 * `unsupported` is segment-local: once a segment contains shell syntax the scanner does not
 * understand, the whole segment stops producing evidence. It is reset by every real separator, so an
 * ambiguous construct never discards an independent neighbouring segment.
 */
type Segment = {
  readonly tokens: readonly Token[];
  readonly unsupported: boolean;
};

/**
 * Package-manager command words that are never evidence that the manager itself is a used dependency.
 *
 * Invoked without a supported runner form (for example `npm run build`, `pnpm test`, `yarn lint`),
 * they do not prove usage of a declared dependency. The package they actually run (if any) is what
 * may count, and only through the supported runner forms above.
 */
const PACKAGE_MANAGER_COMMANDS: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn', 'npx']);

/**
 * Leading POSIX-style environment assignment prefix, e.g. `NODE_ENV=`, `FOO=`.
 *
 * Match the name and equals sign in the raw word so the value can be quoted independently.
 */
const ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Explicit static executable -> declared-package mappings for supported direct command positions.
 *
 * A shell command position carries binaries and file paths, not package names, so this list is
 * strictly opt-in: each executable here is known to provide exactly the mapped package.
 * - `tsc` is the compiler front-end of the `typescript` package; the deprecated standalone `tsc`
 *   npm package is intentionally NOT treated as providing the TypeScript compiler.
 * - `docsify` is the executable provided by the `docsify-cli` package.
 * - `ng` is the executable provided by the `@angular/cli` package.
 * - `nest` is the executable provided by the `@nestjs/cli` package.
 * - `babel` is the executable provided by the `@babel/cli` package.
 * - `swc` is one of the executables provided by the `@swc/cli` package; the sibling `spack`
 *   executable is deliberately not mapped.
 * - `postcss` is the executable provided by the `postcss-cli` package, and `dotenv` the one provided
 *   by `dotenv-cli`. Both are collision-sensitive: a real unrelated package with the exact same name
 *   exists, so they are listed in `COLLISION_SENSITIVE_BINARIES` and keep exact-name precedence.
 * - `changeset` (singular only) is the executable provided by the `@changesets/cli` package; the
 *   plural `changesets` is not a published bin and is deliberately not matched.
 * - `commitlint` is the executable provided by the `@commitlint/cli` package.
 * - `graphql-codegen`, `gql-gen` and `graphql-code-generator` are three published executables of the
 *   same `@graphql-codegen/cli` package; several commands may map to one package, and the result is
 *   still a single usage classification. The additional `graphql-codegen-cjs` / `graphql-codegen-esm`
 *   bins are not candidates and stay unmapped.
 * - `openapi-generator-cli` is the executable provided by
 *   `@openapitools/openapi-generator-cli`.
 * - `run-p` and `run-s` are the executables provided by `npm-run-all`, `conc` by `concurrently`, and
 *   `ncu` by `npm-check-updates`. These are runners: they are recognized as the tool that runs, never
 *   followed into their arguments, so `run-p vite` never marks a declared `vite` as used and `conc
 *   "vite" "tsc"` never marks `vite` or `typescript` as used.
 * - `gulp` is the executable provided by `gulp-cli`, `grunt` by `grunt-cli`, and `sequelize` by
 *   `sequelize-cli`. All three names are also plausible declared packages, so each is
 *   collision-sensitive: the same-name package keeps precedence when declared, and a single command
 *   never marks a CLI and its library as used together. Task runners and database CLIs are never
 *   executed and their task names are never interpreted.
 * - `ngc` and `ng-xi18n` are executables provided by `@angular/compiler-cli` (verified for the published
 *   17.x/20.x/22.x line). They are unrelated to the `ng` command, which keeps mapping to `@angular/cli`
 *   alone: `ng build` never credits `@angular/compiler-cli`, and the older `ngcc` executable is not a
 *   candidate and stays unmapped. `ngc` is itself a published package, so it is collision-sensitive and
 *   keeps exact-name precedence; `ng-xi18n` is not published under that name.
 * - `biome` is the executable provided by `@biomejs/biome`. The platform-specific `@biomejs/cli-*`
 *   packages are optional dependencies of that package and are never inferred from the command: only the
 *   declared `@biomejs/biome` receives evidence. `biome` is also an unrelated published package, so it is
 *   collision-sensitive and keeps exact-name precedence. No lint or format run is executed.
 * - `markdownlint`, `remark` and `rehype` are the executables provided by `markdownlint-cli`,
 *   `remark-cli` and `rehype-cli`. All three names are also published as unrelated library packages with
 *   no bin at all, so all three are collision-sensitive and keep exact-name precedence: a project that
 *   declares the `markdownlint` library and runs `markdownlint README.md` credits the library, not
 *   `markdownlint-cli`. The libraries, their plugins (`remark-parse`, `rehype-stringify`, ...) and the
 *   separate `markdownlint-cli2` package are never inferred from these commands, and nothing is executed.
 * - `depcruise`, `depcruise-baseline` and `depcruise-fmt` are three published executables of the
 *   `dependency-cruiser` package (verified against the published `bin` metadata, latest 18.6.0). `depcruise` is the
 *   primary shorthand; the other two are the baseline and formatting helper binaries. The bare
 *   `depcruise` name is also published as a defensive placeholder package (1.0.0, no bin) whose only
 *   purpose is to prevent dependency confusion, so it is collision-sensitive and keeps exact-name
 *   precedence, while `depcruise-baseline` and `depcruise-fmt` are not published under their own names
 *   and simply credit `dependency-cruiser`. None of the three runs a real dependency-cruiser report and
 *   no config is evaluated.
 * - `tsserver` is the language-server executable shipped by the `typescript` package next to `tsc`
 *   (verified for the published 4.x/5.x/6.x line; the 7.x package no longer lists this bin, which is
 *   irrelevant here because no version resolution is performed and `typescript` is the only provider of
 *   that executable name). It is not collision-sensitive: no `tsserver` package exists on the registry.
 *   The language server is never started, only recognized as a command token.
 * - `ts-node-cwd`, `ts-node-esm`, `ts-node-script` and `ts-node-transpile-only` are additional
 *   executables provided by `ts-node`. Each name is also published as a separate package (a wrapper for
 *   the same binary, or an unrelated example package), so all four are collision-sensitive and keep
 *   exact-name precedence. The plain `ts-node` command keeps its existing exact-name match and is not a
 *   mapping, and `ts-script` is not a candidate.
 * - `vue-cli-service` is the executable provided by `@vue/cli-service`, and `babel-node` by
 *   `@babel/node`. Both names are also published as separate packages, so they are collision-sensitive
 *   and keep exact-name precedence. Neither command implies the runtime libraries: `vue` and
 *   `@babel/core` receive no evidence from `vue-cli-service` or `babel-node`, and no build or
 *   transpilation is executed.
 * - `cross-env-shell` is the executable provided by the `cross-env` package alongside the plain
 *   `cross-env`. `lessc` is the Less compiler executable provided by the `less` package, and
 *   `coffee`/`cake` (the task runner) are the executables provided by the modern `coffeescript`
 *   package. All four names are also published as separate packages (`cross-env-shell@7.0.3` a legacy
 *   wrapper, `lessc@1.0.2` a no-op npx shim, `coffee@5.5.1` an unrelated CLI, `cake@0.1.1` a legacy
 *   CoffeeScript make), so all four are collision-sensitive and keep exact-name precedence: a project
 *   that declares the same-named package credits it, and only when that exact-name package is absent
 *   does the command credit `cross-env`, `less` or `coffeescript`. The legacy `coffee-script` package
 *   is never inferred, `cross-env-shell`'s nested shell string is never parsed, and nothing is
 *   compiled or executed.
 * - `uglifyjs` is the minifier executable provided by the `uglify-js` package, and `css-beautify`
 *   /`html-beautify` are two of the three executables provided by the `js-beautify` package (the
 *   third is the plain `js-beautify`). `uglifyjs` and `html-beautify` are also published as separate
 *   packages (`uglifyjs@2.4.11` a legacy redirect to `uglify-js`, `html-beautify@1.0.4` an unrelated
 *   formatter), so those two are collision-sensitive and keep exact-name precedence, while `css-beautify`
 *   is not published under its own name and simply credits `js-beautify`. The plain `js-beautify`
 *   command keeps its existing exact-name match, and nothing is minified or formatted.
 * - `esparse` and `esvalidate` are the two auxiliary CLIs provided by the legacy `esprima` package
 *   (verified in the published 4.0.1 `bin` map). Both names are also published as separate packages
 *   (`esparse@0.6.11` an older ECMAScript parser, `esvalidate@0.1.3` a validation CLI), so both are
 *   collision-sensitive and keep exact-name precedence: a project that declares the same-named package
 *   credits it, and only when that exact-name package is absent does the command credit `esprima`. The
 *   parser is never run, only recognized as a command token.
 * - `cap` and `capacitor` are the two executables provided by the hybrid-app CLI `@capacitor/cli`
 *   (verified in the published 8.5.3 `bin` map). `tauri` is the desktop-app CLI of `@tauri-apps/cli`
 *   (2.12.3) and `ionic` the mobile-app CLI of `@ionic/cli` (7.2.1). Every one of these four names is
 *   also published as a separate, unrelated package (`cap@0.2.1` packet capture, `capacitor@0.5.6`
 *   an old Flux library, `tauri@0.15.0` a multi-binding toolkit, `ionic@5.4.16` an old framework
 *   tool), so all four are collision-sensitive and keep exact-name precedence: a project that declares
 *   the same-named package credits it, and only when that exact-name package is absent does the command
 *   credit `@capacitor/cli`, `@tauri-apps/cli` or `@ionic/cli`. These mappings never imply the
 *   companion runtime packages (`@tauri-apps/api`, `@ionic/core`); the apps are never built.
 * - `vue` is the legacy Vue CLI executable of `@vue/cli` (5.0.9). `eas` the Expo EAS CLI of
 *   `eas-cli` (25.2.0). Neither `vue@3.5.44` nor `eas@0.1.0` publishes those executable names, so
 *   both mappings are ordinary (Category B) and always credit the real CLI package when declared:
 *   `vue create` credits `@vue/cli` and `eas build` credits `eas-cli`. These mappings never imply
 *   companion packages (`vue` never implies the framework, `eas` never implies `expo`).
 * - `electron-forge` is the desktop tooling CLI of `@electron-forge/cli` (8.0.1). Unlike the two
 *   names above, `electron-forge@5.2.4` does publish an `electron-forge` executable, so the exact-name
 *   package is a real competing provider: `electron-forge` is collision-sensitive and keeps exact-name
 *   precedence, crediting `@electron-forge/cli` only when the `electron-forge` package is absent.
 *   Neither command implies the core `electron` runtime; the apps are never built.
 * - `firebase`, `netlify` and `cdk` are the Firebase CLI (`firebase-tools`), the Netlify CLI
 *   (`netlify-cli`) and the AWS CDK toolkit (`aws-cdk`) executables. Verified in the published `bin`
 *   maps: `firebase-tools@15.34.0` (2026-10-14, unchanged in `firebase-tools@14.25.0`) publishes
 *   `firebase`, `netlify-cli@27.13.0` (2026-10-16, unchanged in `netlify-cli@17.38.1`) publishes `netlify`
 *   next to its `ntl` alias, and `aws-cdk@2.1145.0` (2026-10-08, unchanged in `aws-cdk@1.204.0`) publishes
 *   `cdk`. `cdk` alone needs the collision rule because `cdk@2.1145.0` is the published wrapper of the same
 *   toolkit (it depends on `aws-cdk@2.1145.0`) and ships the identical executable, so it is registered
 *   below and keeps exact-name precedence. The `firebase` SDK and the `netlify` client library never
 *   publish their homonymous executables (`firebase@8.10.1`, `11.10.0` and `13.0.0` publish no bin, and
 *   `netlify@0.3.3`, `2.4.8`, `8.0.0`, `12.0.0` and `13.0.0` publish none while `netlify@22.0.0`, `23.0.0`
 *   and `27.13.0` publish only `npxnetlify`), so those two mappings are ordinary and a declared `firebase`
 *   or `netlify` runtime package is never credited from a CLI command. `aws-cdk-lib@2.273.0` publishes no
 *   bin at all, so `cdk` never credits the CDK construct library; no cloud project is contacted or
 *   deployed.
 * - `sls`, `cz` and `manypkg` are the short command names of the Serverless Framework CLI
 *   (`serverless`), the Commitizen CLI (`commitizen`) and the monorepo package-lint CLI (`@manypkg/cli`).
 *   Verified in the published `bin` maps: `serverless@4.44.0` (2026-10-14, unchanged in
 *   `serverless@3.38.0` and `2.72.4`) publishes `sls` next to `serverless`, `commitizen@4.3.2`
 *   (2026-06-12) publishes `cz` next to `git-cz`/`commitizen`, and `@manypkg/cli@0.25.1` (2025-08-28,
 *   unchanged in `0.19.0` and `0.21.1`) publishes `manypkg`. Only `sls` needs the collision rule: the
 *   unrelated `sls@0.1.0` directory-listing tool ships its own `bin/sls`, so a declared `sls` keeps
 *   exact-name precedence and `serverless` is not additionally credited from the same command.
 *   `cz@1.8.2` is a config utility with no bin and `manypkg` is not a published package at all, so those
 *   two mappings are ordinary and a declared `cz` package never receives evidence from a `cz` command.
 *   The `cz` bin itself only exists since `commitizen@4.2.0` (the older lines published `git-cz` and
 *   `commitizen`), which is accepted here because no version resolution is performed: the declared
 *   `commitizen` package is the only provider of the `cz` name. The Commitizen adapters
 *   (`cz-conventional-changelog`) and the `@manypkg/*` libraries stay uncalled, and nothing is
 *   committed, deployed or rewritten.
 * - `dotenvx` is the CLI of the scoped `@dotenvx/dotenvx` package. Verified in the published `bin` maps:
 *   `@dotenvx/dotenvx@2.38.0` (2026-10-16) publishes `dotenvx` next to its `dx` alias, and the same
 *   `dotenvx` key is published by `@dotenvx/dotenvx@1.24.2` and `1.0.0`, so the executable is stable across
 *   the major lines. The mapping is ordinary because the bare `dotenvx` name is not published at all
 *   (registry 404) and therefore is not a competing provider. Its short `dx` alias is deliberately not
 *   mapped: `dx@1.1.6` is an unrelated published package that ships its own `bin/dx`, which would need the
 *   collision rule. A `dotenvx` command never credits the `dotenv` library (`dotenv@18.0.8`, a separate
 *   collision-sensitive mapping key), `dotenv-cli`, or `dotenv-flow@4.1.0`, and `dotenv` never credits
 *   `@dotenvx/dotenvx`; no environment file is read, loaded or written.
 *
 * Ambiguous providers are deliberately absent from the list. `tailwindcss` is the published executable
 * of `tailwindcss` in v3 and of `@tailwindcss/cli` in v4, `playwright` is published by both `playwright`
 * and `@playwright/test`, and `webpack-cli` publishes no `webpack` bin at all. Choosing one provider
 * statically would invent usage, so those commands only ever credit an exactly declared same-name
 * package and otherwise produce no evidence.
 *
 * Only these lowercase executables map; runner forms such as `npx tsc` keep their own (unmapped)
 * semantics. A CLI executable never stands in for a related library package: `@babel/core` and
 * `@swc/core` are separate declarations and receive no evidence from `babel`/`swc`.
 *
 * The mapping is applied after safe command extraction and can only match a package that is actually
 * declared, so it can never create a missing-dependency finding. When both a bare package name and
 * its mapped package are declared (for example `docsify` and `docsify-cli`), only the declared
 * mapped package (`docsify-cli`) receives this evidence; the bare `docsify` package is unaffected
 * unless independent source or script evidence supports it.
 */
const BINARY_TO_PACKAGE: ReadonlyMap<string, string> = new Map([
  ['tsc', 'typescript'],
  ['docsify', 'docsify-cli'],
  ['ng', '@angular/cli'],
  ['nest', '@nestjs/cli'],
  ['babel', '@babel/cli'],
  ['swc', '@swc/cli'],
  ['postcss', 'postcss-cli'],
  ['dotenv', 'dotenv-cli'],
  ['changeset', '@changesets/cli'],
  ['commitlint', '@commitlint/cli'],
  ['graphql-codegen', '@graphql-codegen/cli'],
  ['gql-gen', '@graphql-codegen/cli'],
  ['graphql-code-generator', '@graphql-codegen/cli'],
  ['openapi-generator-cli', '@openapitools/openapi-generator-cli'],
  ['run-p', 'npm-run-all'],
  ['run-s', 'npm-run-all'],
  ['conc', 'concurrently'],
  ['ncu', 'npm-check-updates'],
  ['gulp', 'gulp-cli'],
  ['grunt', 'grunt-cli'],
  ['sequelize', 'sequelize-cli'],
  ['vue-cli-service', '@vue/cli-service'],
  ['babel-node', '@babel/node'],
  ['tsserver', 'typescript'],
  ['ts-node-cwd', 'ts-node'],
  ['ts-node-esm', 'ts-node'],
  ['ts-node-script', 'ts-node'],
  ['ts-node-transpile-only', 'ts-node'],
  ['ngc', '@angular/compiler-cli'],
  ['ng-xi18n', '@angular/compiler-cli'],
  ['biome', '@biomejs/biome'],
  ['markdownlint', 'markdownlint-cli'],
  ['remark', 'remark-cli'],
  ['rehype', 'rehype-cli'],
  ['depcruise', 'dependency-cruiser'],
  ['depcruise-baseline', 'dependency-cruiser'],
  ['depcruise-fmt', 'dependency-cruiser'],
  ['cross-env-shell', 'cross-env'],
  ['lessc', 'less'],
  ['coffee', 'coffeescript'],
  ['cake', 'coffeescript'],
  ['uglifyjs', 'uglify-js'],
  ['css-beautify', 'js-beautify'],
  ['html-beautify', 'js-beautify'],
  ['esparse', 'esprima'],
  ['esvalidate', 'esprima'],
  ['cap', '@capacitor/cli'],
  ['capacitor', '@capacitor/cli'],
  ['tauri', '@tauri-apps/cli'],
  ['ionic', '@ionic/cli'],
  ['vue', '@vue/cli'],
  ['electron-forge', '@electron-forge/cli'],
  ['eas', 'eas-cli'],
  ['firebase', 'firebase-tools'],
  ['netlify', 'netlify-cli'],
  ['cdk', 'aws-cdk'],
  ['sls', 'serverless'],
  ['cz', 'commitizen'],
  ['manypkg', '@manypkg/cli'],
  ['dotenvx', '@dotenvx/dotenvx'],
]);

/**
 * Mapped executables whose package name is also a real, unrelated published package.
 *
 * For these, the exact-name package keeps precedence whenever it is declared, so a single command
 * such as `postcss src/index.css -o dist/index.css` never marks both `postcss` and `postcss-cli` as
 * used. Only when the exact-name package is absent may the mapping provide evidence for the declared
 * CLI package. A same-named package may also be the wrapper of the very same CLI (`cdk@2.1145.0`); the
 * rule is unchanged and the declared exact-name package wins. Every other mapped executable keeps the
 * opposite (Category A) precedence described on {@link BINARY_TO_PACKAGE}.
 */
const COLLISION_SENSITIVE_BINARIES: ReadonlySet<string> = new Set([
  'postcss',
  'dotenv',
  'gulp',
  'grunt',
  'sequelize',
  'vue-cli-service',
  'babel-node',
  'ts-node-cwd',
  'ts-node-esm',
  'ts-node-script',
  'ts-node-transpile-only',
  'ngc',
  'biome',
  'markdownlint',
  'remark',
  'rehype',
  'depcruise',
  'cross-env-shell',
  'lessc',
  'coffee',
  'cake',
  'uglifyjs',
  'html-beautify',
  'esparse',
  'esvalidate',
  'cap',
  'capacitor',
  'tauri',
  'ionic',
  'electron-forge',
  'cdk',
  'sls',
]);

/**
 * Recognize the declared dependencies that `package.json` scripts clearly reference.
 *
 * For every script command the module collects the package names that have clear static usage
 * evidence (a command token, a recognized executable mapped through `BINARY_TO_PACKAGE`, or a
 * supported runner package position) and keeps only those that are present in
 * {@link declaredPackageNames}. Undeclared command tokens and undeclared mapped packages are ignored:
 * this module never creates missing-dependency findings. The declared names are also consulted when
 * resolving a collision-sensitive executable, which needs them to keep exact-name precedence.
 *
 * The result is built in alphabetical package-name order so iteration is deterministic. Neither
 * {@link scripts} nor {@link declaredPackageNames} is mutated.
 *
 * @param scripts - `package.json` `scripts` entries as static strings (never executed).
 * @param declaredPackageNames - the declared dependency names that may be suppressed as used.
 */
export function findPackageScriptUsage(
  scripts: Readonly<Record<string, string>>,
  declaredPackageNames: ReadonlySet<string>,
): ReadonlySet<string> {
  return new Set(
    collectPackageScriptUsage(scripts, declaredPackageNames).map(({ packageName }) => packageName),
  );
}

/** Internal package owner plus the exact script evidence that belongs to it. */
export type PackageScriptOccurrence = {
  readonly packageName: string;
  readonly evidence: ScriptEvidence;
};

/** A direct, unoverridden Nodemon script can select the manifest's inert exec command. */
export function collectNodemonExecUsage(
  scripts: Readonly<Record<string, string>>,
  config: unknown,
  rootEntries: readonly string[],
  declared: ReadonlySet<string>,
): readonly ConfigOccurrence[] {
  if (
    !declared.has('nodemon') ||
    rootEntries.includes('nodemon.json') ||
    !Object.values(scripts).some((script) => {
      // A preceding command can change the working directory or shell state.
      const first = splitSegments(script).find(
        ({ tokens, unsupported }) => unsupported || tokens.length > 0,
      );
      if (first === undefined || first.unsupported) return false;
      const command = skipLeadingAssignments(first.tokens);
      return (
        command.length === 1 && command[0]?.value === 'nodemon' && !command[0].hasParameterExpansion
      );
    })
  )
    return [];
  if (config === null || typeof config !== 'object' || !Object.hasOwn(config, 'exec')) return [];
  const exec = (config as Record<string, unknown>)['exec'];
  if (typeof exec !== 'string') return [];
  return collectScriptCandidates(exec, declared).flatMap(({ packageName, via }) =>
    via === 'direct' && declared.has(packageName)
      ? [
          {
            packageName,
            evidence: {
              kind: 'config',
              file: 'package.json',
              pointer: '/nodemonConfig/exec',
              value: packageName,
              detector: 'nodemon',
            },
          },
        ]
      : [],
  );
}

type ScriptCandidate = {
  readonly packageName: string;
  readonly command: string;
  readonly via: ScriptEvidence['via'];
};

/**
 * Authoritative script collector. Ordinals enumerate existing candidate events over the entire
 * script, before the declaration gate. Exact key/ordinal pairs already distinguish occurrences;
 * repeated selectors and independent script keys must not be collapsed into one fact.
 */
export function collectPackageScriptUsage(
  scripts: Readonly<Record<string, string>>,
  declaredPackageNames: ReadonlySet<string>,
): readonly PackageScriptOccurrence[] {
  const occurrences: PackageScriptOccurrence[] = [];
  for (const [key, script] of Object.entries(scripts)) {
    const pointer = jsonPointer('scripts', key);
    for (const [occurrence, candidate] of collectScriptCandidates(
      script,
      declaredPackageNames,
    ).entries()) {
      if (declaredPackageNames.has(candidate.packageName)) {
        occurrences.push({
          packageName: candidate.packageName,
          evidence: {
            kind: 'script',
            file: 'package.json',
            pointer,
            command: candidate.command,
            via: candidate.via,
            occurrence,
          },
        });
      }
    }
  }
  return occurrences.sort(
    (a, b) =>
      compareStrings(a.packageName, b.packageName) || compareEvidence(a.evidence, b.evidence),
  );
}

/**
 * Collect the package-name candidates referenced by a single script command.
 *
 * Each shell segment can contribute its ordinary command or runner candidate. An exact Node
 * command can also contribute its accepted preload candidates, after the outer command.
 * Segments containing unsupported shell syntax contribute nothing.
 *
 * `declaredPackageNames` is only used to resolve collision-sensitive executables, which need to know
 * whether the exact-name package is declared before choosing the candidate.
 */
function collectScriptCandidates(
  command: string,
  declaredPackageNames: ReadonlySet<string>,
): readonly ScriptCandidate[] {
  const candidates: ScriptCandidate[] = [];

  for (const segment of splitSegments(command)) {
    // An unsupported segment is never partially trusted, not even its leading command.
    if (segment.unsupported) {
      continue;
    }

    // Empty words and quoted assignment text can occupy the command slot without a package selector.
    const significant = skipLeadingAssignments(segment.tokens);
    const commandName = significant[0]?.value;
    if (commandName === undefined || commandName === '' || ASSIGNMENT_PATTERN.test(commandName)) {
      continue;
    }

    const runnerPackage = matchRunnerPackage(significant);
    if (runnerPackage !== undefined && isExactPackageRoot(runnerPackage)) {
      candidates.push({ packageName: runnerPackage, command: runnerPackage, via: 'runner' });
      continue;
    }

    // A package manager invoked without a supported runner form is never evidence that the manager
    // itself is a used dependency.
    if (PACKAGE_MANAGER_COMMANDS.has(commandName)) {
      continue;
    }

    // Only the first effective command token is inspected, and it must be exactly the package root.
    // Shell command position carries binaries and file paths, so a package subpath such as
    // `eslint/bin/cli` or a script path such as `scripts/build.js` is never usage evidence.
    const classification = classifyPackageSpecifier(commandName);
    if (classification.kind === 'external' && commandName === classification.packageName) {
      // A single executable always yields at most one piece of usage evidence. Unmapped commands and
      // Category A mappings resolve to the mapped package (`tsc` is `typescript`, never a
      // hypothetical `tsc` package). Collision-sensitive executables keep exact-name precedence, so
      // the same command never marks two competing providers as used.
      const mapped = BINARY_TO_PACKAGE.get(commandName);
      if (mapped === undefined) {
        candidates.push({ packageName: commandName, command: commandName, via: 'direct' });
      } else if (COLLISION_SENSITIVE_BINARIES.has(commandName)) {
        const exact = declaredPackageNames.has(commandName);
        candidates.push({
          packageName: exact ? commandName : mapped,
          command: commandName,
          via: exact ? 'direct' : 'mapping',
        });
      } else {
        candidates.push({ packageName: mapped, command: commandName, via: 'mapping' });
      }
    }

    if (commandName === 'node') {
      for (const preload of collectNodePreloads(significant)) candidates.push(preload);
    }
  }

  return candidates;
}

/** Stage a Node segment's preloads until its complete supported prefix is known. */
function collectNodePreloads(tokens: readonly Token[]): readonly ScriptCandidate[] {
  const preloads: ScriptCandidate[] = [];
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    const option = token?.value ?? '';
    if (token?.hasParameterExpansion) {
      // A fixed path prefix makes the first shell field a script operand even if its tail expands.
      if (option.startsWith('/') || option.startsWith('./') || option.startsWith('../')) break;
      return [];
    }
    // A lone dash is the script operand for stdin.
    if (option === '-' || option === '--' || !option.startsWith('-')) break;
    if (option === '--test') continue;

    let selector: string | undefined;
    if (option === '-r' || option === '--require' || option === '--import') {
      index += 1;
      const operand = tokens[index];
      selector = operand?.value;
      if (operand?.hasParameterExpansion || selector?.startsWith('-')) return [];
    } else if (option.startsWith('--require=') || option.startsWith('--import=')) {
      selector = option.slice(option.indexOf('=') + 1);
    }
    if (selector === undefined || selector === '') return [];

    const classification = classifyPackageSpecifier(selector);
    if (classification.kind === 'external') {
      preloads.push({
        packageName: classification.packageName,
        command: selector,
        via: 'node-preload',
      });
    }
  }
  return preloads;
}

/**
 * Drop leading `VAR=value` assignments so the first real command token can be inspected.
 */
function skipLeadingAssignments(segment: readonly Token[]): readonly Token[] {
  let index = 0;

  while (segment[index]?.isAssignment === true) {
    index += 1;
  }

  return segment.slice(index);
}

/**
 * Recognize the package position of the five supported runner forms.
 *
 * Selects the immediate runner argument. The caller accepts only an exact package root before
 * assigning an ordinal, so flags, version/tag suffixes and subpaths cannot create candidates.
 */
function matchRunnerPackage(significant: readonly Token[]): string | undefined {
  const command = significant[0]?.value;

  if (command === 'npx') {
    return significant[1]?.value;
  }

  if (command === 'npm') {
    return significant[1]?.value === 'exec' ? significant[2]?.value : undefined;
  }

  if (command === 'pnpm') {
    const subcommand = significant[1]?.value;
    return subcommand === 'exec' || subcommand === 'dlx' ? significant[2]?.value : undefined;
  }

  if (command === 'yarn') {
    return significant[1]?.value === 'dlx' ? significant[2]?.value : undefined;
  }

  return undefined;
}

/**
 * Split a script string into segments on the supported separators (`&&`, `||`, `;`, `|`, newline
 * outside quotes).
 *
 * The scanner only needs enough shell awareness to preserve quoted tokens, to keep separators and
 * text inside quotes from being misread, and to detect the syntax it refuses to interpret. It never
 * executes, expands or substitutes anything.
 *
 * A `#` at a word boundary starts a POSIX comment that runs to the next line terminator; its body is
 * skipped before any separator inside it can be interpreted, so a commented command is never credited
 * (Step 68.1). Unsupported constructs (single `&`, redirection, `$(...)`, `${...}`, quotes left open
 * at the end of the script) mark the current segment as unsupported instead of guessing tokens from
 * inside it. The marker is reset by the next real separator, so invalidation stays local to the
 * affected segment. Here-document payloads are the exception: a literal closing delimiter must be
 * proven before scanning resumes; unknown headers discard the unproven remainder.
 */
function splitSegments(script: string): readonly Segment[] {
  const segments: Segment[] = [];
  let tokens: Token[] = [];
  let unsupported = false;
  let i = 0;
  const length = script.length;

  // A real separator ends the current segment and clears its unsupported marker.
  const flush = (): void => {
    segments.push({ tokens, unsupported });
    tokens = [];
    unsupported = false;
  };

  while (i < length) {
    const ch = script[i];
    if (ch === undefined) {
      break;
    }

    // Whitespace separates tokens within a segment.
    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }

    // A `#` at a word boundary (start of script, after a separator, or after whitespace) starts a
    // POSIX comment. Everything up to the next LF is inert: separators inside it (`;`, `&&`, ...) are
    // skipped with the comment, so they never reach the segment logic and cannot split a segment or be
    // misread as commands. The line terminator that ends the comment then flushes the segment that
    // preceded it, so commands before the comment keep their evidence and commands on later lines are
    // still analyzed. This is detected here, before any separator inside the comment could run, and
    // never inside a token: `abc#def` and quoted `"#"` stay ordinary words, and `${#foo}` is consumed
    // as an unsupported expansion by `scanToken` before the `#` could be seen at the loop boundary.
    if (ch === '#') {
      i = skipCommentToEndOfLine(script, i);
      continue;
    }

    // A here-document owns its entire payload, including apparent commands and quotes.
    // Only the bounded literal header can establish a trusted resumption point.
    if (ch === '<' && script[i + 1] === '<') {
      const next = unsupported ? undefined : skipHereDocument(script, i);
      unsupported = true;
      if (next === undefined) break;
      i = next;
      flush();
      continue;
    }

    // Supported separators. `&&`/`||` are two-character; `;`, `|` and newline are single-character.
    if (ch === ';' || ch === '\n') {
      i += 1;
      flush();
      continue;
    }

    if (ch === '|') {
      i += script[i + 1] === '|' ? 2 : 1;
      flush();
      continue;
    }

    // A single `&` is background execution, which is unsupported in v0.1.0. It deliberately does not
    // behave like `&&`: it never splits the segment, it only invalidates it, so `eslint & prettier`
    // yields no evidence instead of two independently trusted commands.
    if (ch === '&') {
      if (script[i + 1] === '&') {
        i += 2;
        flush();
      } else {
        i += 1;
        unsupported = true;
      }
      continue;
    }

    // Every other character starts a word, including a quoted empty word.
    const { next, unsupported: wordUnsupported, ...token } = scanToken(script, i);
    unsupported ||= wordUnsupported;
    tokens.push(token);
    i = next;
  }

  segments.push({ tokens, unsupported });
  return segments;
}

/** Locate a single literal << / <<- payload without interpreting or expanding any of it. */
function skipHereDocument(script: string, start: number): number | undefined {
  let i = start + 2;
  const stripTabs = script[i] === '-';
  if (stripTabs) i++;
  while (script[i] === ' ' || script[i] === '\t') i++;
  const quote = script[i] === "'" || script[i] === '"' ? script[i++] : undefined;
  const delimiterStart = i;
  while (i < script.length && /[A-Za-z0-9_]/.test(script[i] ?? '')) i++;
  if (i === delimiterStart) return undefined;
  const delimiter = script.slice(delimiterStart, i);
  if (quote !== undefined) {
    if (script[i] !== quote) return undefined;
    i++;
  }
  const delimiterEnd = i;
  while (script[i] === ' ' || script[i] === '\t') i++;
  // An adjacent # is part of the delimiter word, not a shell comment.
  if (i > delimiterEnd && script[i] === '#') i = skipCommentToEndOfLine(script, i);
  if (script[i] === '\r' && script[i + 1] === '\n') i++;
  if (script[i] !== '\n') return undefined;
  i++;

  while (i < script.length) {
    const newline = script.indexOf('\n', i);
    let end = newline < 0 ? script.length : newline;
    if (newline >= 0 && script[end - 1] === '\r') end--;
    if (quote === undefined && newline >= 0) {
      // Unquoted payloads remove an unescaped backslash-newline before delimiter matching.
      // Logical-line reconstruction is outside the resume subset: do not trust the remainder.
      let escapeStart = end;
      while (escapeStart > i && script[escapeStart - 1] === '\\') escapeStart--;
      if ((end - escapeStart) % 2 === 1) return undefined;
    }
    let content = i;
    if (stripTabs) while (script[content] === '\t') content++;
    if (script.slice(content, end) === delimiter) {
      return newline < 0 ? script.length : newline + 1;
    }
    if (newline < 0) return undefined;
    i = newline + 1;
  }
  return undefined;
}

/**
 * Skip a POSIX comment that starts at `start`, which must point at a `#`, and return the index just
 * at the next LF, or the end of the script when none follows.
 *
 * Only the terminator that ends the comment is left for the loop: it is then treated as a separator
 * that flushes the preceding segment. A lone CR (no LF) is left for the loop to skip as whitespace,
 * so both LF and CRLF line endings end the comment and let the next line be analyzed. The comment
 * body is never tokenized, so no separator or command inside it is ever interpreted.
 */
function skipCommentToEndOfLine(script: string, start: number): number {
  let i = start + 1;
  const length = script.length;
  while (i < length && script[i] !== '\n') {
    i += 1;
  }
  return i;
}

/**
 * A word and the scanner state needed to resume at the next boundary.
 */
type ScannedToken = Token & {
  readonly next: number;
  readonly unsupported: boolean;
};

/**
 * Scan a single shell word starting at `start`.
 *
 * Quoted runs inside the token are consumed with their content kept verbatim, so `"eslint"`,
 * `FOO="a;b"` and `echo "a && b"` tokenize safely. Redirection and shell expansion are reported as
 * unsupported rather than interpreted, and a quote left open at the end of the script drops the
 * partially accumulated token entirely.
 */
function scanToken(script: string, start: number): ScannedToken {
  let value = '';
  let unsupported = false;
  let hasParameterExpansion = false;
  let i = start;

  while (i < script.length) {
    const ch = script[i];
    if (ch === undefined) {
      break;
    }

    if (isWhitespace(ch) || ch === ';' || ch === '\n' || ch === '|' || ch === '&') {
      break;
    }

    // Let the outer scanner consume a here-document even when it is attached to a word.
    if (ch === '<' && script[i + 1] === '<') break;

    // Redirection is not parsed in v0.1.0; its presence alone invalidates the segment.
    if (ch === '<' || ch === '>') {
      unsupported = true;
      i += 1;
      continue;
    }

    // `$(...)`, `${...}` and backticks are never parsed or expanded here. The whole region is
    // consumed as an opaque block so that separators (`;`, `|`, `&&`, newline) found inside it can
    // never reach the outer segment logic and flush the current segment.
    if (isUnsupportedRegionStart(script, i)) {
      unsupported = true;
      i = skipUnsupportedRegion(script, i);
      continue;
    }

    // Outside single quotes a backslash escapes the following character, so that character can never
    // act as a separator. The pair is consumed together; its exact meaning is irrelevant here.
    if (ch === '\\') {
      unsupported = true;
      value += ch + (script[i + 1] ?? '');
      i += 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const run = scanQuoted(script, i + 1, ch);
      if (run.open) {
        // EOF before the quote closes: the segment is invalid and the partial token is dropped.
        return {
          value: '',
          next: run.next,
          unsupported: true,
          isAssignment: false,
          hasParameterExpansion,
        };
      }
      if (run.expands) {
        unsupported = true;
      }
      hasParameterExpansion ||= run.hasParameterExpansion;
      value += run.text;
      i = run.next;
      continue;
    }

    hasParameterExpansion ||= ch === '$' && startsShellParameter(script[i + 1]);
    value += ch;
    i += 1;
  }

  return {
    value,
    next: i,
    unsupported,
    isAssignment: ASSIGNMENT_PATTERN.test(script.slice(start, i)),
    hasParameterExpansion,
  };
}

/**
 * A quoted run that starts right after the opening quote.
 *
 * `open` reports a quote that was never closed before the end of the script. `expands` reports shell
 * expansion or escape that makes the segment opaque. Simple parameter expansion inside double quotes is tracked
 * separately for Node preload recognition; single quotes are fully literal.
 */
type QuotedRun = {
  readonly text: string;
  readonly next: number;
  readonly open: boolean;
  readonly expands: boolean;
  readonly hasParameterExpansion: boolean;
};

/**
 * Consume a quoted run, keeping its content verbatim.
 *
 * Separators and redirection characters inside quotes stay literal text. Single quotes are fully
 * literal. Inside double quotes `$(...)`, `${...}`, backticks and a backslash count as expansion or
 * escape and invalidate the segment; each such region is still consumed as an opaque block. Newlines
 * are literal in both quote forms, so a quoted string may span several lines; only an unclosed quote
 * at the end of the script is malformed.
 */
function scanQuoted(script: string, start: number, quote: string): QuotedRun {
  const doubleQuoted = quote === '"';
  let text = '';
  let expands = false;
  let hasParameterExpansion = false;
  let i = start;

  while (i < script.length) {
    const ch = script[i];
    if (ch === undefined) {
      break;
    }

    if (ch === quote) {
      return { text, next: i + 1, open: false, expands, hasParameterExpansion };
    }

    if (doubleQuoted && isUnsupportedRegionStart(script, i)) {
      // Inside double quotes, `$(...)`, `${...}` and backticks are real expansion. The region is
      // consumed as an opaque block so its inner separators never reach the outer segment, while the
      // expansion itself still invalidates the segment.
      expands = true;
      i = skipUnsupportedRegion(script, i);
      continue;
    }

    // Inside double quotes a backslash escapes the following character, so that character can never
    // close the quoted run. The pair is consumed together and invalidates the segment.
    if (doubleQuoted && ch === '\\') {
      expands = true;
      text += ch + (script[i + 1] ?? '');
      i += 2;
      continue;
    }

    hasParameterExpansion ||= doubleQuoted && ch === '$' && startsShellParameter(script[i + 1]);
    text += ch;
    i += 1;
  }

  return { text, next: i, open: true, expands, hasParameterExpansion };
}

function startsShellParameter(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_*@#?$!-]/.test(ch);
}

/**
 * Whether the character right after `$` opens a shell expansion (`$(` or `${`).
 */
function opensExpansion(next: string | undefined): boolean {
  return next === '(' || next === '{';
}

/**
 * Whether an unsupported opaque region starts at `index`: `$(`, `${` or a legacy backtick.
 */
function isUnsupportedRegionStart(script: string, index: number): boolean {
  const ch = script[index];
  if (ch === '`') {
    return true;
  }

  return ch === '$' && opensExpansion(script[index + 1]);
}

/**
 * The delimiter that closes an open region: `)` for `$(`, `}` for `${`, a backtick for a legacy
 * command substitution, and the two quote characters for a quoted run.
 */
type RegionDelimiter = ')' | '}' | '`' | '"' | "'";

type RegionFrame = {
  readonly close: RegionDelimiter;
  readonly group: boolean;
  wordBoundary: boolean;
  commandStart: boolean;
};

/**
 * Skip one unsupported shell region starting at `start`, which must point at `$(`, `${` or a
 * backtick, and return the index just past its matching closing delimiter.
 *
 * The region is consumed opaquely: its contents are never interpreted, so separators found inside it
 * can never flush the outer segment. Every open region is pushed onto a stack, which keeps mixed
 * nesting balanced (`${A:-$(...)}`, `$(echo ${X})`, ``${X:-`cmd`}``) no matter which delimiter type
 * opened it. Quoted runs are stack entries too, so a closing delimiter inside a quote never ends a
 * region early, and a backslash consumes the character after it so an escaped `\)`, `\}` or backtick
 * cannot close a region either. A single quote is literal text inside a double-quoted run, which is
 * the one quote form that does not nest.
 *
 * Inside $(), command-position grouping parentheses own their closers and word-boundary comments
 * stay inert through LF. Literal here-document boundaries are delegated to the same bounded helper.
 * Arithmetic, case patterns, function declarations and unprovable group boundaries retain the remainder.
 *
 * If EOF is reached first the region is unterminated and `script.length` is returned, leaving the
 * current outer segment unsupported. This never interprets shell semantics; it only locates opaque
 * region boundaries safely.
 */
function skipUnsupportedRegion(script: string, start: number): number {
  const length = script.length;
  const stack: RegionFrame[] = [];
  const push = (close: RegionDelimiter, group = false): void => {
    stack.push({ close, group, wordBoundary: true, commandStart: true });
  };
  const pop = (): void => {
    const closed = stack.pop();
    const parent = stack.at(-1);
    if (parent !== undefined) {
      parent.wordBoundary = closed?.group === true;
      parent.commandStart = false;
    }
  };
  const first = script[start];
  const second = script[start + 1];
  let i: number;
  if (first === '`') {
    push('`');
    i = start + 1;
  } else if (first === '$' && (second === '(' || second === '{')) {
    if (second === '(' && script[start + 2] === '(') return length;
    push(second === '(' ? ')' : '}');
    i = start + 2;
  } else {
    return start + 1;
  }

  while (i < length && stack.length > 0) {
    const ch = script[i];
    const top = stack.at(-1);
    if (ch === undefined || top === undefined) break;

    if (top.close === "'") {
      if (ch === "'") pop();
      i++;
      continue;
    }
    if (ch === '\\') {
      // A removed line continuation does not begin a new shell word.
      if (script[i + 1] !== '\n') {
        top.wordBoundary = false;
        top.commandStart = false;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (ch === "'" && top.close === '"') {
        i++;
        continue;
      }
      if (ch === '"' && top.close === '"') pop();
      else {
        top.wordBoundary = false;
        top.commandStart = false;
        push(ch);
      }
      i++;
      continue;
    }

    const next = script[i + 1];
    if (ch === '$' && opensExpansion(next)) {
      if (next === '(' && script[i + 2] === '(') return length;
      top.wordBoundary = false;
      top.commandStart = false;
      push(next === '(' ? ')' : '}');
      i += 2;
      continue;
    }
    if (ch === '`') {
      if (top.close === '`') pop();
      else {
        top.wordBoundary = false;
        top.commandStart = false;
        push('`');
      }
      i++;
      continue;
    }

    if (top.close === ')') {
      if (ch === '#' && top.wordBoundary) {
        i = skipCommentToEndOfLine(script, i);
        continue;
      }
      // A standalone pipeline negation leaves the following command in command position.
      if (ch === '!' && top.commandStart && isRegionWordBoundary(next)) {
        top.wordBoundary = true;
        i++;
        continue;
      }
      // These reserved words leave the next word in command position.
      if (top.commandStart && top.wordBoundary) {
        const lead = ['if', 'then', 'do', 'else', 'elif', 'while', 'until', 'time', '{'].find(
          (word) => script.startsWith(word, i) && isRegionWordBoundary(script[i + word.length]),
        );
        if (lead !== undefined) {
          i += lead.length;
          top.wordBoundary = true;
          continue;
        }
      }
      // Case patterns and arithmetic/function syntax cannot be balanced as simple groups.
      if (
        top.commandStart &&
        ['case', 'function'].some(
          (word) => script.startsWith(word, i) && isRegionWordBoundary(script[i + word.length]),
        )
      )
        return length;
      if (ch === '<' && next === '<') {
        const after = skipHereDocument(script, i);
        if (after === undefined) return length;
        i = after;
        top.wordBoundary = true;
        top.commandStart = true;
        continue;
      }
      if (ch === '(') {
        if (!top.commandStart || next === '(') return length;
        top.wordBoundary = false;
        top.commandStart = false;
        push(')', true);
        i++;
        continue;
      }
      if (isWhitespace(ch) || ch === '\n' || ch === ';' || ch === '|' || ch === '&') {
        top.wordBoundary = true;
        if (ch === '\n' || ch === ';' || ch === '|' || ch === '&') top.commandStart = true;
      } else {
        top.wordBoundary = ch === '<' || ch === '>';
        top.commandStart = false;
      }
    }
    if ((ch === ')' || ch === '}') && ch === top.close) pop();
    i++;
  }

  return stack.length === 0 ? i : length;
}

function isRegionWordBoundary(ch: string | undefined): boolean {
  return (
    ch === undefined || isWhitespace(ch) || ['\n', ';', '|', '&', '(', ')', '<', '>'].includes(ch)
  );
}

/**
 * Whether a character is whitespace (spaces, tabs, CR, FF, VT).
 */
function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v';
}

/** A direct Next command for this root. A positional project argument, wrapper
 * or dynamic segment cannot establish which project the command runs. */
export function nextRootCommand(script: string): string | undefined {
  const segment = splitSegments(script)[0];
  if (!segment || segment.unsupported) return undefined;
  const [binary, action] = segment.tokens;
  if (binary?.value !== 'next' || !action || !['build', 'dev', 'start'].includes(action.value))
    return undefined;
  if (segment.tokens.some((token) => token.hasParameterExpansion)) return undefined;
  return validNextOptions(
    action.value,
    segment.tokens.map((token) => token.value),
  )
    ? 'next ' + action.value
    : undefined;
}

// Keep the standalone v5 reader in sync with the supported Next 15.3.2 options.
function validNextOptions(action: string, words: readonly string[]): boolean {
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
