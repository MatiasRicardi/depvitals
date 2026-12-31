# DepVitals technical reference

This reference describes the current checkout. See the [README](../README.md) for commands and the [changelog](../CHANGELOG.md) for release boundaries. DepVitals statically analyzes dependencies for a single project root.

## Findings and evidence

| Evidence                                     | Suppresses unused for declared packages | Creates missing findings |
| -------------------------------------------- | --------------------------------------- | ------------------------ |
| Supported source imports/exports/requires    | Yes                                     | Yes                      |
| Recognized `package.json` script command     | Yes                                     | No                       |
| Supported static configuration hint          | Yes                                     | No                       |
| Explicit compiler-backed TypeScript evidence | Yes, for its declared `@types` owner    | No                       |
| Arbitrary text or unsupported pattern        | No                                      | No                       |

Unused findings apply separately to `dependencies` and `devDependencies`. Missing means a source-referenced external package is undeclared in all four groups, including `peerDependencies` and `optionalDependencies`. Those last two groups are never reported unused. Installation state is not checked; an installed but undeclared package can still be missing.

A clean report means no issues were found through supported evidence. It does not establish that every dependency is needed, that removing an unused package is safe, or that the project will build. Findings are deduplicated and sorted alphabetically within the fixed category order: unused dependencies, unused devDependencies, missing dependencies.

## CLI and JSON reports

The current build supports static JSON v5 reports, compiler-backed JSON v5 reports, package explanations and optional full-scan diagnostics.
Check the installed version with standalone `--version`. JSON reports and explanations have been
available since v0.4.0; `--diagnostics` was added in v0.5.0.

```text
depvitals [project] [--format terminal|json] [--explain <package>] [--diagnostics] [--typescript auto|off|strict | --typescript-evidence <path>]
depvitals --help
depvitals --version
```

- With no path, scan the current directory. Supply at most one nonempty project path. The
  positional argument `why` still names a directory. Prefix a dash-leading path with `./`.
- `--format` defaults to `terminal` and also accepts lowercase `json`. `--explain` takes one
  exact, case-sensitive package root, including scoped names. It uses the [dependency name grammar](#dependency-finding-exclusions)
  and its 214-character limit.
- Each option can occur once, before or after the path and in either order. Use separate option
  and value tokens. Equals forms, `--json`, short format/query aliases and standalone `--` are
  argument errors. Missing, empty or dash-leading option values also fail.
- `--diagnostics` is a case-sensitive, valueless flag for full scans only. Use it once, before
  or after the path/format option. It cannot be combined with `--explain`. `--diagnostics=true`,
  `--no-diagnostics` and `-d` are invalid. `--diagnostics true` selects the directory `true`;
  the word is not a boolean value. `--format --diagnostics` is a missing-format-value error.
- [Automatic analysis](#automatic-typescript-analysis) can warn on stderr alongside a completed static report.
- Use `--typescript-evidence <path>` once for scan or explain. A relative evidence path is
  resolved from the invoking directory. The flag bypasses the update check.
- Help (`-h`, `--help`) and version (`-v`, `--version`) must be used alone. They skip the project.

| Invocation result                                   | Exit | stdout                  | stderr                                     |
| --------------------------------------------------- | ---: | ----------------------- | ------------------------------------------ |
| Clean full scan                                     |    0 | Report                  | Optional fallback warning or update notice |
| Full scan with findings                             |    1 | Report                  | Optional fallback warning or update notice |
| Explanation for `used`, `declared` or `excluded`    |    0 | One package explanation | Optional fallback warning                  |
| Explanation for `externally-used` or `needs-review` |    0 | One package explanation | Optional fallback warning                  |
| Explanation for `unused`, `missing` or `unknown`    |    1 | One package explanation | Optional fallback warning                  |
| Invalid arguments or operational failure            |    1 | Empty                   | Diagnostic                                 |
| Standalone help or version                          |    0 | Help or version         | Empty                                      |

Argument errors retain their precedence: a non-standalone help/version flag fails first;
other token errors (unknown/missing/duplicate options) fail left to right, followed by too many
paths, an empty path, then a valid diagnostics/explanation conflict. The conflict is checked
before filesystem reads. For example, duplicate diagnostics wins over a later explanation
conflict, while a second path wins over the conflict.

A completed diagnostic scan exits 0 for no findings or 1 for findings, with empty stderr.
Its optional notices do not change findings, evidence or status. Argument/operational failures
exit 1, emit no report or partial counters, and put an escaped diagnostic on stderr. Diagnostics
bypass the notifier before cache or network access even in interactive terminals.

An explanation comes from a complete scan. An unrelated fatal input can prevent a query result.
Unrelated dependency findings do not change the query's exit status, findings or counts. A
declaration, retained source reference or exact dependency exclusion makes a package known.
An absent package gets an `unknown` record. A name listed only in `ignoreDependencies` gets an
`excluded` record. The explanation preserves usage evidence and underlying findings for excluded
packages.

Terminal text and error diagnostics escape control characters in paths, arguments and error text; JSON keeps decoded values. A reader that closes an output pipe early leaves the computed scan status intact.

JSON stdout is one UTF-8 document with two-space indentation and one trailing LF. An operational
error produces empty stdout, including with `--format json`. The package ships the
[Draft 7 report v5 schema](../schemas/report-v5.schema.json), [semantic contract](../schemas/README.md#report-v5-semantic-contract) and [examples](../schemas/examples/v5/README.md).
Every completed scan and explanation emits `schemaVersion: 5`. Read `analysis.mode` to distinguish static analysis from TypeScript analysis, including successful compiler runs with no claims. The latter always include `typescriptResolution` with artifact version 2. The installed CLI version appears in `tool.version`. See [reader migration](examples/ci/README.md) for archived versions.

The report identifies the absolute native project root, effective source extensions, fixed
directory exclusions and normalized user exclusions. Evidence paths are project-relative with
`/` separators. A source position points to the opening quote in the original UTF-8-decoded text.
Offsets are zero-based UTF-16 code units, with one-based line and column. CRLF counts as one line
break and two offset units. Script and config records identify fields with escaped RFC 6901
JSON Pointers. The [format guide](../schemas/README.md#evidence-meaning-and-position-units) defines
the full position and evidence rules.

## Scan scope diagnostics

Both commands opt into
facts collected during the same scan; reporters do not rescan the project:

```sh
depvitals ./project --diagnostics
depvitals ./project --format json --diagnostics
```

Terminal output appends a blank line and `Scan diagnostics` after the ordinary report, then
`Source files scanned` and `Nested-package source files` with two-space indentation. Applicable
notice sentences follow in the fixed code order below. Ordinary terminal output has no scope
section. Ordinary JSON and explanations omit the object entirely.

Diagnostic JSON appends `diagnostics` after `query`. Its members appear as `sourceFilesScanned`,
`nestedPackageSourceFiles`, `notices`. Counts are safe nonnegative integers (at most
9007199254740991); nested is at most total. These counts cover supported files whose existing
read/extraction finished, including empty/comment-only sources and declaration files. A file
with many references counts once. Pruned or linked sources do not count. Manifest, lockfile and
configuration reads are not source counts unless that file was itself an eligible source.
A required malformed/linked nested manifest still fails the scan; it produces no partial counts.

| Notice code             | Condition and meaning                                                                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no-supported-sources`  | Total source count is zero. Script/config evidence can still contribute.                                                                                                     |
| `nested-package-inputs` | Nested source count is positive; its nearest manifest lies below the selected root. Findings still use the selected root inventory.                                          |
| `workspace-declared`    | The root has a nonempty `workspaces` array, or `workspaces.packages` array, containing only strings with nonblank trimmed values. Patterns are context and are not expanded. |
| `tsconfig-skipped`      | The exact root `tsconfig.json` entry was selected and could not be read as supported configuration. An absent entry emits no notice.                                         |
| `bower-project`         | Root Bower metadata or components detected.                                                                                                                                  |
| `grunt-project`         | A root Gruntfile was discovered.                                                                                                                                             |
| `grunt-ambiguous`       | Multiple declared packages can supply the task or command.                                                                                                                   |
| `grunt-jit`             | A Gruntfile uses load-grunt-config and contains a literal jitGrunt flag.                                                                                                     |

Notices are unique and always follow this order; the first two cannot co-occur. A nameless or
empty nested manifest still establishes ownership. A nested source need not belong to a declared
workspace. Empty/mixed/blank workspace arrays, nested declarations and `pnpm-workspace.yaml` alone
supply no workspace notice. A recognized declaration does not prove that members exist or that
another tool accepts its patterns. No workspace inventory is aggregated.

### Zero sources

For `empty-project/package.json` containing `{}` and no other files, run
`depvitals ./empty-project --diagnostics` from outside it. Exit is 0, stderr is empty, and stdout is:

```text
DepVitals

No dependency issues found.

Scan diagnostics
  Source files scanned: 0
  Nested-package source files: 0
  No supported source files were scanned.
```

The JSON command `depvitals ./empty-project --format json --diagnostics` also exits 0 and appends
this object to its complete report:

```json
{
  "sourceFilesScanned": 0,
  "nestedPackageSourceFiles": 0,
  "notices": ["no-supported-sources"]
}
```

### Nested inputs and workspace context

The [nested README example](../README.md#understand-scan-scope) scans one child source against
an empty parent inventory and reports the child's dependency as missing. Select the child as
root to use its inventory, or deliberately exclude its path through `ignorePaths`. Exclusions
narrow the result; the notice does not decide which scope is appropriate for your project.

For `workspace-only/package.json` containing `{"workspaces":["packages/*"]}` and no other files,
`depvitals ./workspace-only --diagnostics` exits 0 with empty stderr and this stdout:

```text
DepVitals

No dependency issues found.

Scan diagnostics
  Source files scanned: 0
  Nested-package source files: 0
  No supported source files were scanned.
  The root package.json declares workspaces. This scan uses only the selected root inventory.
```

No member directory is needed. `depvitals ./workspace-only --format json --diagnostics` appends:

```json
{
  "sourceFilesScanned": 0,
  "nestedPackageSourceFiles": 0,
  "notices": ["no-supported-sources", "workspace-declared"]
}
```

The [complete v2 diagnostic example](../schemas/examples/v2/scan-diagnostics.json) uses an
illustrative CLI version of 0.6.0 and root `/example/project`. It also shows a skipped TypeScript
configuration. Actual reports use the installed package version and selected absolute root.
The [v5 semantic contract](../schemas/README.md#report-v5-semantic-contract) defines the skip
predicate and required notice order. Structural validation and semantic count/notice checks
are separate.

The [six-root comparison](compatibility/v0.6.0.md) and
[reviewed expectation ledger](../test/fixtures/external-corpus/v0.5.0/review.json) record immutable inputs,
ordinary-output agreement, explanation samples, diagnostic scope facts and shared-host cost
observations. They establish behavior on those inputs, not safe-removal or framework-wide claims.

## Optional project configuration

This configuration requires DepVitals 0.3.0 or newer. The npm commands in the README use the npm release; check `depvitals --version` when using an older installation.

A scan reads only `<selected project root>/depvitals.config.json`, using that exact filename and casing. There is no parent/child config search, `package.json` field, executable config, alternate format, inheritance, preset or CLI override for exclusions. Help/version bypass project/config reads. No file, `{}`, and empty arrays all use the corrected defaults.

The file must contain a strict JSON object with the optional string `typescript` (auto, off or strict) and these optional string-array fields:

| Field                | Effect                                                                                |
| -------------------- | ------------------------------------------------------------------------------------- |
| `ignorePaths`        | Skip matching source files and prune matching directory subtrees before reading them. |
| `ignoreDependencies` | Omit exact selected package names from all three final findings categories.           |

A leading UTF-8 BOM is accepted; comments/JSON5 are not. Unknown keys, wrong types and invalid entries reject the whole configuration; there is no coercion, trimming or partial application. Duplicate normalized entries are removed deterministically. A present file must be a readable, non-symlink regular file. Invalid JSON, invalid rules, unreadable files, symlinks (including dangling ones), directories and other non-regular entries fail with exit 1, empty stdout and a path-identifying stderr diagnostic; field/index information is included for invalid rules. Failed scans do not access the notifier cache or network.

### Editor validation

The package includes `schemas/depvitals-config.schema.json` (available since v0.5.0). Install DepVitals in your
workspace to use the local schema, including while offline.

In VS Code, add this mapping to `.vscode/settings.json` in the workspace root. Merge the entry
into any existing `json.schemas` array.

```json
{
  "json.schemas": [
    {
      "fileMatch": ["/depvitals.config.json"],
      "url": "./node_modules/depvitals/schemas/depvitals-config.schema.json"
    }
  ]
}
```

The URL resolves relative to the workspace root. The mapping selects the root
`depvitals.config.json`. Keep its contents in normal JSON mode with the supported keys.

```json
{
  "typescript": "auto",
  "ignorePaths": ["test/generated", "./sample data//inputs/"],
  "ignoreDependencies": ["Foo", "@scope/_demo", "@scope/-demo"]
}
```

The configuration reader rejects `$schema` as an unknown configuration key. Editor association
belongs in the workspace settings shown above. Both exclusion arrays accept duplicates, which
the CLI normalizes. The editor schema checks nonblank path strings and exact package names.
The CLI additionally enforces portable literal paths and normalization, including rejection of
`../outside`, `src/*.js` and `./.`. VS Code supports workspace settings and relative schema
URLs. [VS Code JSON schema settings](https://code.visualstudio.com/docs/languages/json#_json-schemas-and-settings)

After the v0.8.4 release, pin editor validation including the `typescript` option to
`https://raw.githubusercontent.com/MatiasRicardi/depvitals/v0.8.4/schemas/depvitals-config.schema.json`.
The installed-schema URL also supports offline editing.

### Source path exclusions

Paths are literal and relative to the selected project root. Matching is case-sensitive on every platform: use the discovered casing. A rule matches an exact normalized path or its subtree at a full segment boundary: `src/gen` does not match `src/generator`. Nonexistent valid rules have no effect. Fixed discovery exclusions remain active.

Both `/` and `\` are accepted as separators on every host. Leading `./`, repeated separators, trailing separators and `.` segments normalize away; normalized empty/root rules are invalid. Any `..` segment is rejected, even if it would stay inside the project. POSIX/Windows absolute, rooted, UNC and drive-relative paths such as `C:src` are rejected on every platform, as are colons, control characters and leading/trailing whitespace, including whitespace exposed by normalization. Interior spaces are literal.

Globs, negation and pattern matching are unsupported: `*`, `?`, `[`, `]`, `{`, `}` and `!` are reserved and rejected even in literal filenames. Exclude a containing literal directory instead. `$` and `~` remain literal; there is no environment/home expansion or following of rule destinations.

Path exclusions apply to source discovery, not mandatory metadata or dedicated detector reads. Ignoring `package.json` does not bypass required manifest validation; retained source still requires its nearest scope metadata. Ignoring `.eslintrc.json` or `tsconfig.json` does not bypass its dedicated detector read. Ignoring `eslint.config.js` skips its imports but its presence still blocks legacy ESLint hints. No ignored file can reactivate a lower-priority detector source.

### Dependency finding exclusions

Names match exactly and case-sensitively: `foo` does not hide `foo-extra`, and scopes remain distinct. The accepted forms are a single component or `@scope/component`, at most 214 characters combined. Components use ASCII letters/digits, `.`, `_` or `-`. They start with a letter or digit, with `_` and `-` also allowed at the start of the name after `@scope/`. Uppercase legacy names are preserved. This is a bounded identifier grammar, not an npm publication validator.

Subpaths, trailing slashes, versions/tags, whitespace, URLs, paths, patterns and empty components are invalid. An undeclared name is allowed, so a rule can suppress missing findings. Builtin-like names such as `fs` are accepted independently of source builtin filtering; there is no registry or installation lookup.

Exclusions are applied after evidence collection and classification using the original dependency inventory. A selected name declared in both dependencies and devDependencies disappears from both unused categories. Rules do not create usage evidence or change script-command collisions: declaring both `gulp` and `gulp-cli` keeps the original command ownership. Retained source still gets parsed; ignoring a dependency cannot hide a source read/lexical error.

### Precedence and meaning of clean output

A scan validates the selected root and root manifest, validates this configuration once, collects static detector hints, analyzes retained sources/scripts, applies exact dependency exclusions, then renders the ordinary report. The optional notifier follows the existing eligibility policy. Configuration adds no flags, output categories or result headings.

Exclusions narrow the scope of a clean report. Removing the only source usage can make a declared package unused; suppressing a name hides a finding, rather than proving that the dependency is used or safe to remove. No configuration means the corrected default at the same implementation, not preservation of earlier incorrect findings.

## Source scanning and discovery

Supported extensions are `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.mts`, `.cts` and lowercase `.vue`. This includes declaration files such as `.d.ts`. Literal static imports, side-effect imports, `import type`, `export ... from`, dynamic `import('package')` and CommonJS `require('package')` supply evidence. JavaScript template literal expressions and expressions in supported JSX source are scanned. Comments, ordinary strings, template literal text, JSX text in supported JSX source, and regex text stay inert.

An opening JSX tag or fragment in a root-owned `.tsx`, `.jsx`, `.js`, `.mjs` or `.cjs` file can prove use of a declared runtime package. For TypeScript-based inference, the selected project must include the file. With `react-jsx`, the default selector is `react/jsx-runtime`. With `react-jsxdev`, it is `react/jsx-dev-runtime`. A package name in `jsxImportSource` changes the provider. For example, `/** @jsxImportSource preact */` at the top of a file overrides that setting for the file.

Leading block comments can switch between `@jsxRuntime classic` and `@jsxRuntime automatic`. Classic output, preserved JSX, conflicting project settings and unsupported directives give no implicit credit. A v5 `react.jsx` fact records the opening angle and the configuration field or directive responsible for the provider. Explicit imports keep their own source evidence. An undeclared implicit provider alone never creates a missing finding.

In a Vite application, a literal call to the default import of `@vitejs/plugin-react` or `@vitejs/plugin-react-swc` in the root configuration's `plugins` array can also prove automatic runtime use in root-owned `.jsx` and `.tsx` files. The evidence points to the call or its literal `jsxImportSource`. Importing the plugin alone contributes only ordinary source evidence. The React plugin also supports `jsxRuntime` set to `automatic` or `classic`.

The scanner checks one `vite.config.js`, `.mjs`, `.ts` or `.mts` file without executing it. Dynamic plugin lists, competing JSX plugins, custom roots, explicit esbuild settings and other plugin options disable this Vite inference. The React plugin can inherit the project's import source. SWC defaults to `react` even when the project specifies a different provider. Conflicting import sources need a per-file override to identify the provider. A competing Vue JSX plugin remains available for Vue SFC analysis.

### Angular CLI builder usage

DepVitals reads a root `angular.json` workspace (version 1) as data. It considers application projects with one `architect` or `targets` map. Project directories, source roots and compiler configs must be contained in the selected package. Ignored paths, symlinks and child packages cannot supply ownership.

| Target  | `@angular/build` | `@angular-devkit/build-angular` |
| ------- | ---------------- | ------------------------------- |
| `build` | `application`    | `application`, `browser`        |
| `serve` | `dev-server`     | `dev-server`                    |
| `test`  | `karma`          | `karma`                         |

The scanner checks exact selectors and supported top-level option shapes against the Angular CLI 20.3.0 matrix. Build and test targets need a selected `tsConfig`. For supported selectors, an unknown option or unsupported option type prevents builder credit while the selected compiler config can still resolve local aliases. Named configurations replace whole option values. Comma-separated defaults and build references apply overrides from left to right. A broken compiler path in one variant does not suppress builder evidence for other valid variants. A serve target must reference a selectable build of the same project through `buildTarget`, for example `shop:build:development`. The scanner considers all selectable variants and records each literal builder once.

The v5 `angular.builder` fact points to the original field, such as `/projects/shop/architect/build/builder`, with its decoded value. Only declared providers receive this credit. Ordinary imports in components, modules and tests retain independent source evidence. No builder or application code runs.

For selectable build and test variants, declared module polyfills such as `zone.js/testing` get `angular.polyfill` evidence. Literal `styles` and `scripts` entries under `node_modules/<package>/` get `angular.asset` evidence. Objects support `input`, `bundleName` and `inject`. The pointer identifies the option that supplied the value, including named overrides. Paths under `node_modules` are read as strings only.

Global stylesheets and direct TypeScript `@Component` metadata (`templateUrl`, `styleUrl`, `styleUrls`) can link to files within the package. Component selection follows local imports, re-exports and literal dynamic imports from each selected TypeScript project, including components outside its root file globs. The scanner skips line comments in SCSS, Sass and Less and recognizes leading quoted CSS `@import` statements for package stylesheets, including static media qualifiers, and explicit `node_modules` stylesheet links in HTML. Evidence pairs the original import or tag with its config field or component literal. The scanner follows one link, skips ignored paths, symlinks and nested packages, and does not evaluate templates or preprocessors. Unsupported and undeclared asset hints do not create missing dependencies.

Eligible application and browser builds with ahead-of-time compilation (`aot`, enabled by default) credit declared `@angular/compiler-cli`, `@angular/compiler` and `typescript`. The `angular.aot` origin is the build selector and its provider identifies the effective `tsConfig` field. Test and serve targets alone do not establish this usage. Packages such as `tslib` and `rxjs` need independent evidence.

For verified Angular CLI targets, existing generated directories appear in the report's effective `scope.ignorePaths`. DepVitals considers the workspace's `.angular/cache` or its configured `cli.cache.path` unless caching is disabled, and the selected build's `outputPath` or `outputPath.base`. The static scan and compiler collector use the same directories. The scanner preserves nested namesakes, linked paths, package boundaries and paths that overlap known authored inputs. Built-in exclusions such as `dist` still apply.

### Next.js runtime usage

A direct `next dev`, `next build` or `next start` command in the root package scripts and a page with a default export can establish use of declared `react` and `react-dom` packages. Examples include `app/products/[id]/page.tsx` and `src/pages/blog/[...slug].jsx`. The scanner selects `app` and `pages` independently. A router directory at the root takes precedence over its counterpart in `src`, even when the root directory is empty.

The v5 `next.runtime` fact points to the first JSX opening or the default export token and to the selected package script. The scanner chooses the first eligible script by key. It keeps direct imports and JSX transform evidence separate. Layouts, private App Router folders, API handlers, reserved Pages Router entries, excluded files and nested packages cannot establish UI usage alone. A handler exporting an HTTP method can establish Next identity without adding React evidence. Excluded, conflicting or dynamic Next configuration and wrapped commands disable implicit runtime evidence. Pages that map to the same route are excluded. Type-only local bindings do not establish a page.

#### Next.js configuration and generated files

DepVitals reads one root `next.config.js`, `next.config.mjs` or `next.config.ts` as data. The reader accepts literal objects, a constant exported by default and a TypeScript annotation or `satisfies` bound to an imported `NextConfig` from `next`. The default import of `@next/bundle-analyzer` may wrap a literal object as `analyze({ enabled: true })({ ... })` with literal boolean `enabled` and `openAnalyzer` options. It never runs a configuration or plugin. Explicit imports in Next and PostCSS files keep ordinary source evidence. Plugin names in arbitrary option keys alone do not imply usage.

A literal `pageExtensions` array replaces the default extensions. For example, `['view.tsx', 'view.ts']` selects `pages/index.view.tsx` and `app/page.view.tsx` in their respective layouts and leaves `pages/helper.ts` as ordinary source. The scanner accepts up to 32 distinct, non-overlapping suffixes ending in `js`, `jsx`, `ts` or `tsx`. Invalid or unsupported lists disable implicit route inference. Static route recognition does not guarantee a successful Next build.

The default `.next` exclusion remains in effect. With a direct command and a verified page or handler, a literal `distDir` such as `artifacts/site` can add that exact root-relative directory to `scope.ignorePaths`. The scanner and TypeScript collector share this selection. Nested namesakes remain visible. Paths crossing links, package boundaries, known source roots, explicit compiler inputs and package entry points are protected. The scanner checks default and explicit compiler includes even when Next build manifests are present. JSON inputs require `resolveJsonModule` and a matching JSON include. In a mixed output tree, recognized Next bundles and generated type guards can appear individually in `scope.ignorePaths`. A `types` directory alone does not identify generated code. The normal root TypeScript or JavaScript configuration and project references govern aliases. Declarations such as `next-env.d.ts` remain compiler inputs when included.

### Other source syntax

Lowercase `.vue` components contribute source evidence from eligible top-level scripts. Each component with an eligible nonempty inline script or a literal package script source counts once. Evidence locations refer to the original component text. More than one top-level `<template>` block causes an operational error.

Literal `require` and dynamic `import` calls accept an optional trailing comma. Dynamic imports also accept a literal specifier followed by balanced object-literal options, for example `import('package', { with: { type: 'json' } })`, including legacy `assert` objects, quoted keys, nested objects, trivia and an optional comma after the options. Option values are not evaluated or used as package hints, and recognizing the specifier does not validate runtime attributes or module exports. Non-object options (variables, calls or arrays), wrapped/continued object expressions and additional arguments remain unsupported for the outer import. Independently supported imports/requires inside their expressions are still scanned. `require` remains limited to one literal argument.

The custom static scanner has tested structural handling for functions, arrows, classes and TypeScript annotations/assertions. It preserves real imports/requires across those boundaries; this is not a guarantee for every language construct. Incomplete strings, comments, templates, regexes or JSX constructs that cannot be safely scanned cause an operational error rather than a partial report.

For ordinary/async/generator function signatures, single-identifier and parenthesized arrows (including async arrows), and object/class methods (including async and generator methods), a parameter binding named `require` suppresses module evidence from calls owned by that function's parameter initializers and body, including inherited nested scopes. Defaults, rest and destructuring bound names are supported; a property key (`{ require: load }`) or annotation type named `require` is not a binding. Global calls outside the owner and real imports/reexports remain evidence. This bounded parameter rule does not resolve local variable declarations, imported aliases, reassignment, or eval/with. Expression-arrow boundaries restore the surrounding scope; computed method keys are evaluated in that surrounding scope, and a method/property name `require` alone does not bind the name.

Package subpaths collapse to their roots: `lodash/chunk` becomes `lodash`, and `@scope/ui/button` becomes `@scope/ui`. Node builtins with or without `node:` and relative/absolute file paths do not create missing findings. URI schemes and unsupported `#`, `@/` and `~/` aliases supply no package evidence.

A source reference is internal when its nearest package scope has a matching name and supported exact `exports` metadata. The supported subset is a direct root `./...` target string or a map consisting entirely of exact subpath keys with safe direct string targets. For example, `self-pkg/feature` is internal for `{ "name": "self-pkg", "exports": { "./feature": "./feature.js" } }`; `self-pkg/missing-key` stays external. Names and raw subpaths match case-sensitively before package-root normalization. Targets need not exist and are never loaded to establish ownership. Conditions, arrays, patterns, mixed maps and unsafe/unsupported lexical paths (including traversal, node_modules segments, backslashes, percent-encoded forms and URL/query/fragment forms) do not prove ownership. An unsupported entry leaves the whole exports map unsupported. A child manifest without name/exports blocks root ownership; child source cannot borrow the root scope's exports to suppress a reference to the root package. Only the root dependency inventory is used. A declared self dependency can remain unused when its only source references are internal.

Discovery skips symlinked entries and rejects a symlinked project root. It prunes these directories wherever encountered: `.git`, `node_modules`, `bower_components`, `dist`, `build`, `coverage`, `out`, `.cache`, `.turbo`, `.next`, `.nuxt`. It does not interpret `.gitignore`; optional `ignorePaths` rules only narrow discovery further. Nested source directories are traversed, but child manifests and lockfiles do not become separate dependency inventories; nested package scopes inform source module mode and bounded self-reference ownership. There is no workspace aggregation.

The selected root is validated before manifest or detector reads. Root and required nested `package.json` entries must be regular files checked with `lstat`; symlinks (including dangling links), directories and other non-regular entries fail operationally without reading their contents. Only an absent nested manifest inherits the parent scope. A present unreadable or invalid manifest fails instead. These checks cover stable filesystem entries; they are not a general filesystem sandbox or a guarantee against replacement between checks and reads. Optional `.eslintrc.json` keeps its separate skip and presence-barrier rules.

For source-mode purposes, `.mjs`/`.mts` are modules and `.cjs`/`.cts` are scripts. An explicit nearest `type: "module"` or `type: "commonjs"` controls `.js`; a child manifest without `type` starts its own ambiguous scope. For ambiguous `.js`, bounded static detection recognizes static imports/exports, `import.meta` and supported unambiguous top-level `await` operands, including awaited regexes. Dynamic import alone is not a module signal. This follows the selected subset of [Node syntax detection](https://nodejs.org/download/release/v22.23.3/docs/api/packages.html#syntax-detection), enabled by default since Node 22.7.0. JSX/TypeScript extensions retain the existing explicit package-type policy. Detection is not a universal Node resolver: it does not model runtime flags or lexical redeclarations of CommonJS wrapper names. Calls, indexing, tags, unary `+`/`-` and flag-like identifier divisors (for example, the `g` in `await / value /g`) remain script-compatible absent a separate module signal. Without a flag-like divisor, binary continuations such as `===` after an awaited regex establish module grammar. This bounded choice does not resolve bindings to decide between otherwise ambiguous expressions. Source is read once; ambiguous `.js` gets a lexical probe and a definitive extraction, without execution or catch-and-retry on lexical failures.

### Local TypeScript specifiers

For supported CommonJS, Node16 and ESNext/Bundler projects, the
default scan recognizes bare imports and re-exports that match a local
`baseUrl` or `paths` target. Exact mappings take precedence over single-star
mappings. A matched mapping uses its configured target order. Without a
`baseUrl`, mapping targets are relative to the config that declared them. Directory indexes
and supported file extension substitutions follow Node resolution. A candidate
must be a discovered root-owned file. A preceding target outside the root
leaves the reference external. Nested package source, CommonJS `require()`,
and runtime alias setup are outside this rule.

### Vue single-file components

DepVitals reads inline `<script>` and `<script setup>` blocks with absent, `js` or
`ts` language. A pair of nonempty blocks must use matching language attributes.
For root-owned components, a direct call to the imported `@vitejs/plugin-vue-jsx`
in the selected Vite plugins array enables `jsx` and `tsx`. Custom roots and
custom include or exclude filters are outside this rule. In compiler mode,
the component must belong to a selected TypeScript project for this extension.
Only TypeScript and TSX script bodies provide virtual compiler spans.

A quoted package request such as `<script src="@demo/widget/main.js"/>` records
a direct `vue-script-src` reference at the opening quote. An undeclared package
can produce a missing dependency. Relative targets follow ordinary file
discovery and count once even if several components reference them. The scanner
does not follow symlinks or resolve remote URLs, queries, fragments or escapes.
Combining a supported script source with inline code or setup is an error.

Custom blocks and unsupported script languages supply no dependency evidence.
Root-owned Vue style blocks with content or an external
source can credit a declared preprocessor when Vite is declared. Literal stylesheet
imports also count, except for raw and URL requests. SCSS and Sass select a single
declared `sass` or `sass-embedded` implementation. Less selects `less` and Stylus
(`styl` or `stylus`) selects `stylus`. Ambiguous Sass declarations receive no hint.

An unbound `ElButton` or `el-button` template tag can credit declared
Element Plus through the verified `unplugin-vue-components` 28.7.0
resolver. API auto-imports use a separate rule.

A selected literal Vite configuration can use the default import from
`unplugin-auto-import/vite` with an exact `unplugin-auto-import` 19.3.0
manifest declaration. The supported presets and explicit mappings credit
unshadowed references to `ref` from Vue, `useRouter` from Vue Router and
`defineStore` from Pinia. An explicit mapping such as
`imports: [{ vue: [['ref', 'box']] }]` uses the alias `box` in source. The
default standalone transform covers `.js`, `.ts`, `.jsx` and `.tsx`. Vue
script blocks and template expressions require the selected default Vue plugin
with empty options. A call such as `vue({customElement: true})` disables both
SFC paths even when `vueTemplate: true` is set. Standalone files remain eligible.
The literal `vueTemplate: true` option also enables eligible unbound template
expressions. Each fact carries the original identifier and the literal
provider location. It can credit only a declared package.

Top-level Vite `root`, `resolve` or `esbuild` settings disable API attribution
for all files, including standalone files. Custom roots, filters, resolvers and
ambiguous mappings do not establish API usage. A preset outside the supported
list disables all API inference, even when mixed with supported presets, because
competing names cannot be verified. Providers used only through APIs outside the
allowlist, such as `computed()` or `useRoute()`, may therefore be reported unused.
The `@unimport-disable` and `@imports-disable` markers suppress
API inference when they survive the transform. Ordinary TypeScript comments
are removed before the API transform. Recognized generated API declaration files do not credit a
provider by themselves, including when API inference cannot run. Authored type and value imports keep their usual
dependency semantics.

For the verified PrimeVue 3.25.0 integration, an exact manifest pin and an application
import of `primevue/chart` credit declared `chart.js`. This static rule models the
component's `chart.js/auto` import. It does not enumerate installed dependencies.
Direct imports of CSS subpaths still require a declared package root.

Single-line JSDoc type expressions in `@type`, `@param`, `@return`, `@returns`,
`@typedef`, `@property`, `@extends` and `@implements` can supply literal type imports
such as `/** @type {import('chart.js').ChartData} */` in supported sources. A malformed boundary or supported script that cannot be scanned safely
can fail the scan with exit 1 and empty stdout.

In a fresh directory, set `DEPVITALS_PACKAGE` to the absolute path of a local tarball built
from the v0.9.0 development branch. Both this walkthrough and the compiler walkthrough below
require a CLI that produces v5 reports. The published v0.8.8 CLI produces v3 or v4 reports.

```sh
mkdir -p tools vue-demo
npm install --prefix tools --ignore-scripts --save-exact "${DEPVITALS_PACKAGE:?Set DEPVITALS_PACKAGE to the absolute path of the development tarball}"
cat > vue-demo/package.json <<'EOF'
{"dependencies":{"demo-vue-dep":"1.0.0"}}
EOF
cat > vue-demo/App.vue <<'EOF'
<template><div /></template>
<script setup lang="ts">
import "demo-vue-dep";
</script>
EOF
```

```sh
./tools/node_modules/.bin/depvitals ./vue-demo --format json --diagnostics > vue-report.json
./tools/node_modules/.bin/depvitals ./vue-demo --explain demo-vue-dep
```

Both commands exit 0. The v5 scan counts one source file. The explanation shows
`source "App.vue":3:8 import "demo-vue-dep"`. The fixture demonstrates static evidence without
installing or executing the component's dependency.

### Corrected source boundaries

These examples describe supported recognition, not execution of the source:

- A member named `import` or `export` is not a declaration. `box.export * from` followed by a separate string statement does not reexport that string; an actual `export * from 'package'` does supply evidence.
- `const f = () => function() {} / require('real') / 2;` retains the real call after the function expression; the same ownership rules cover supported class expressions and await/yield contexts.
- A `require` template tag does not turn its interpolation text into a call. Actual `require('real')` calls inside template expressions remain evidence.
- In an ambiguous `.js`, `var await = 4, g = 2; await / require('real') /g;` keeps real division evidence. In contrast, `await /require('fake')/ === 1;` is an unambiguous awaited regex and contributes no fake call. Explicit/nearest package type and extension rules still take precedence.
- A regex statement on the next line after a semicolon-free TypeScript `import fs = require('node:fs')` stays inert. The same holds after a completed uninitialized variable declaration such as `let value` or `let value: number`. Division in an initializer still supplies evidence from a real call.
- In a class method, `return this.#return / require('demo-pkg') / 2;` includes the real `require`. Private member names can match keywords without changing the division boundary.

## HTML, Grunt and Bower

From 0.8.6, literal npm asset paths such as `/node_modules/angular-toastr/dist/angular-toastr.tpls.js`
can credit a declared package in HTML script sources and stylesheet links. Root-owned
`.htm` and `.html` files supply config hints only. Inline JavaScript is skipped.
Bare `node_modules/` prefixes and relative paths such as `../node_modules/@ui/theme/app.css`
are supported. Remote URLs and Bower assets give no npm credit. Discovery prunes
`bower_components` at any depth.

In 0.8.7 the root `bower.json` supplies a browser inventory from string entries in
`dependencies` and `devDependencies`. A literal HTML or Grunt path must match the
Bower spelling exactly. DepVitals looks up the corresponding lowercase npm name
when the Bower spelling is unambiguous. For example, `--explain angularjs-toaster`
can show `bower_components/AngularJS-Toaster/toaster.min.js`. A browser asset
can explain a duplicate declaration even when the npm copy remains unused.
Starting in 0.8.8, the status is `externally-used` when the package would otherwise
be unused. A Bower declaration alone is insufficient. Check whether the npm copy
is redundant before removing it.

For root-owned JavaScript under `lib/`, `vendor/` or `vendors/`, the scanner can
recognize a guarded UMD branch of this form.

```js
if (typeof module === 'object' && module.exports) {
  module.exports = factory(require('angular'));
} else {
  factory(root.angular);
}
```

The guard may also use `typeof module !== 'undefined' && typeof module.exports === 'object'`.
The browser arm may return the factory result directly, as in `return factory(root.angular)`.

When the manifest and a JavaScript asset identify the same Bower package, the
scanner discounts just this require for an undeclared npm name. The fallback
must call the same factory with a matching global property. Inspect this hint
before using the wrapper in Node, where the CommonJS branch can run.
Malformed Bower JSON, missing assets and ambiguous names leave the require visible.
`ignorePaths` applies to these files.

Direct imports in application, test and server code still count toward missing dependencies.

Root Gruntfiles (case-insensitive JS, CJS and MJS) and scripts in `grunt/` can
supply literal asset paths and direct `grunt.loadNpmTasks('plugin')` calls.
With `require('load-grunt-config')(grunt, ...)`, simple task lists in
`grunt/aliases.yml` or `grunt/aliases.yaml` can credit declared providers for
`connect`, `copy`, `less`, `watch`, `uglify`, `filerev`, `filerev_replace`,
`jslint`, `jsonlint`, `processhtml`, `svg_sprite` and `webfont`. Task suffixes
such as `:prod` select targets. Custom task aliases take precedence.
If multiple declared plugins can provide a task, a single explicit plugin load
selects the provider. Otherwise the task remains ambiguous. Use `--explain`
to inspect command, task and JIT hints for each affected package. The command `grunt`
prefers a declared `grunt` over `grunt-cli`. The loader can supply its own
`jit-grunt`, so `jitGrunt: true` alone does not credit a direct dependency.
In 0.8.8, the competing CLI in a project with a root Gruntfile or a matched task alias, unresolved task providers and the possible JIT
dependency receive `needs-review` when they lack direct evidence. Without a
recognized loader, a literal script such as `grunt build` matching the `build`
alias also flags its declared task providers for review. Other aliases remain
inactive. Explicit npm evidence takes priority over both informational statuses.
Neither status adds a finding. Peer and optional declarations alone remain
outside unused checks. Dependency exclusions still take precedence.

These static hints respect discovery exclusions and package boundaries. Dynamic
expressions, custom task directories and general YAML evaluation are outside this support.

## Nodemon manifest configuration

If the selected manifest declares Nodemon and a script starts with a bare
`nodemon` command, DepVitals can credit a directly named, declared executable
in `nodemonConfig.exec`. Leading assignments and comments are supported.
Earlier commands such as `cd child` leave the configuration uncertain.
A root `nodemon.json` takes precedence. For example,
`"exec": "ts-node src/index.ts"` credits `ts-node` and the explanation points
to `package.json#/nodemonConfig/exec`. Commands are scanned as static text.

## Script commands

Only `package.json#scripts` is examined, and scripts are never executed. The first effective command of a supported segment can credit an exact package name or a known executable mapping. Leading POSIX assignments are skipped. Supported separators are `&&`, `||`, `;`, `|` and newline outside quotes. POSIX comments are ignored.

With `eslint` declared, `FLAG="on off" eslint` credits it at occurrence 0. A quoted
assignment-like word in `"FLAG=on" eslint` occupies the command slot and supplies no
`eslint` evidence. An explicit empty word keeps its original slot. For example,
`'' eslint` and `npm '' exec eslint` leave `eslint` unused when no other evidence exists.

For example, with `typescript` declared:

```json
{ "scripts": { "build": "tsc -p tsconfig.json" } }
```

This suppresses unused `typescript`. The [production catalog](../src/scanner/scriptUsage.ts) owns the explicit executable mappings. Collision-sensitive mappings give a declared exact-name package precedence: `gulp` wins over `gulp-cli` when both are declared. Other mappings, such as `tsc` to `typescript`, use the mapped provider. A command never credits two competing providers.

The immediate package positions in `npx PKG`, `npm exec PKG`, `pnpm exec PKG`, `pnpm dlx PKG` and `yarn dlx PKG` also support exact package-name matching. Executable mappings do not apply to those arguments: `npx tsc` does not imply `typescript`. Unsupported runner arguments such as flags, version/tag suffixes and subpaths do not consume script evidence ordinals.

In v0.4.0, supported explicit Node preloads also credit declared dependencies or devDependencies.
The prefix starts with the exact `node` command after supported leading assignments. It accepts
`-r MODULE`, `--require MODULE`, `--require=MODULE`, `--import MODULE`, `--import=MODULE` and
the pass-through `--test` flag. Collection stops at the first operand or `--`. An unsupported
or malformed prefix option, including eval, print, loader and compact flags, discards all preload
candidates in that Node segment, including earlier ones. Ordinary outer command credit follows
the existing shell rules. Named, positional and special shell parameters discard the preload batch
when they can affect options or a selector. Single-quoted text is literal, and an entry path with a
fixed `./`, `../` or `/` prefix ends option parsing even when its suffix expands.

Preloads are classified as module specifiers. For example, `node --test --import=tsx/esm` credits
declared `tsx` and retains `tsx/esm` in the script evidence with its pointer and ordinal.
The scanner neither resolves nor runs the preloaded module. Preload evidence cannot create missing
findings.

Arguments, paths, `node -e` text and nested shell commands do not imply usage of the packages they mention. Ambiguous aliases such as `tailwindcss`, `playwright` and `webpack` remain unmapped. Redirection, background execution, shell expansion/substitution, unsupported escapes and unfinished quotes invalidate their segment; independent supported segments can still contribute evidence. Here-document payloads are opaque. Scanning resumes only for a single `<<` or `<<-` header ending at a newline, with a nonempty ASCII alphanumeric/underscore delimiter that is unquoted or wholly single/double quoted, followed only by optional spaces/TABs and an optional whitespace-separated comment. LF/CRLF are accepted; the closing line must match exactly. `<<-` removes leading TABs for this comparison, never spaces. The redirected command itself remains unsupported. Multiple simultaneous documents, mixed/expanded delimiters, extra header operators/redirections, here-strings, headers in already unsupported segments and unterminated documents discard the unproven remainder; independently proven preceding segments remain eligible. Unquoted payloads with an unescaped backslash-newline continuation also discard the remainder, since their logical closing line is outside this resume subset. Quoted delimiters keep backslashes literal; escaped backslash pairs do not continue a line. No payload expansion or script execution occurs.

Within `$()` substitutions, simple command-position grouping parentheses and word-boundary `#` comments are balanced without collecting command evidence from their contents. Quotes and escaped closers remain opaque; `#` inside a word, quote or parameter expansion is literal. Supported literal here-document boundaries are reused inside substitutions. Arithmetic syntax, case patterns, function declarations and other unproven boundaries conservatively keep the remainder opaque. Independently proven exterior segments retain their evidence; substitutions are never executed.

There is no arbitrary executable discovery, installed `bin` inspection or lookup in `node_modules`.

## Legacy ESLint hints

The CLI reads one root configuration. Since 0.8.5 it recognizes `google` and
`eslint-config-google` in extends, `plugin:vue/<preset>` and the plugin names
`vue` and `eslint-plugin-vue` in addition to the selectors below. A supported
selector in a CommonJS or YAML file also credits declared `eslint`.

| Field                      | Accepted values → declared package                                                                                                                                               |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `extends`, string or array | `prettier` / `eslint-config-prettier` → `eslint-config-prettier`; `airbnb` / `eslint-config-airbnb` → `eslint-config-airbnb`; `plugin:react/recommended` → `eslint-plugin-react` |
| `plugins`, array           | `react` / `eslint-plugin-react` → `eslint-plugin-react`                                                                                                                          |

For example, with `eslint-config-prettier` declared:

```json
{ "eslintConfig": { "extends": "prettier" } }
```

No hints come from `overrides`, rules, unknown/scoped shorthands or arbitrary config names. A bare `eslint-plugin-react` in `extends` is not a supported plugin reference.

Root configuration precedence uses case-insensitive filenames.

1. Any `eslint.config.js`, `.mjs`, `.cjs`, `.ts`, `.mts` or `.cts` disables legacy hints. Otherwise the first available `.eslintrc.js`, `.cjs`, `.yaml` or `.yml` wins. The JS reader accepts a single literal `module.exports` object with JSON-like values, comments and trailing commas. YAML supports simple top-level selectors and lists. Dynamic expressions are skipped.
2. Otherwise `.eslintrc.json` displaces the manifest block. Only a regular, non-symlink file is read, using its actual on-disk casing; canonical lowercase wins if both spellings exist.
3. An extensionless `.eslintrc` also displaces the manifest block but is not read and does not disable the JSON reader. These sources are never merged as competing ESLint configurations.

The JSON file accepts a leading UTF-8 BOM, but no comments/JSON5. A present regular file that is unreadable or invalid JSON fails operationally. Valid JSON with an unusable top-level shape contributes no evidence. A skipped non-regular entry still displaces the manifest by name. No config module, parent configuration or `extends` file is loaded.

## Jest manifest hints

Only `package.json#jest` fields below contribute configuration evidence:

| Field              | Supported subset                                                                  |
| ------------------ | --------------------------------------------------------------------------------- |
| `preset`           | `ts-jest`, including literal package subpaths                                     |
| `testEnvironment`  | `jest-environment-jsdom`, including literal package subpaths                      |
| `transform` values | `ts-jest` or `["ts-jest", optionsObject]`, including literal transformer subpaths |

For example, with `ts-jest` declared:

```json
{ "jest": { "transform": { "^.+\\.tsx?$": ["ts-jest", {}] } } }
```

Transform keys and options contents are not package evidence. The `jsdom` shorthand, unknown transformers and local/rootDir/URL paths are unsupported. Tuples must have exactly two elements and an object as the second element.

A root `jest.config.js`, `.mjs`, `.cjs`, `.ts` or `.json` entry disables all manifest Jest hints, regardless of contents or filesystem entry type. Names match case-insensitively. `.mts`/`.cts` are not in this fixed barrier list. Script arguments do not activate that barrier. Ordinary imports in supported JS/TS config files remain source evidence, not broad framework-configuration support.

## Root TypeScript configuration

The exact lowercase `tsconfig.json` in the selected root can supply config evidence. The reader
accepts a regular UTF-8 JSON object with one optional leading BOM, line or block comments, and a
trailing comma after the last object member or array item. A single top-level `extends` may be
a string or an array of strings. An absent field or an empty array supplies no evidence. A
duplicate decoded `extends` key or a non-string array item makes the whole input unusable.

A package selector such as `@scope/shared/node22.json` credits an exact, case-sensitive root
declaration for `@scope/shared`. Relative and absolute paths and unsupported selectors supply
no evidence. Other eligible elements in a valid array still count. A selector supplies no
missing finding when the package is undeclared. All four declaration groups can retain evidence.
Only `dependencies` and `devDependencies` are checked for unused findings.

This example uses `@scope/shared` declared in `devDependencies`.

```jsonc
{
  // Credit only the explicit package selector.
  "extends": ["./local.json", "@scope/shared/node22.json"],
}
```

`depvitals ./project --format json --explain @scope/shared` exits 0, reports `used` and includes
one `config` record with detector `typescript`, file `tsconfig.json`, pointer `/extends/1` and
value `@scope/shared/node22.json`. A scalar uses `/extends`. An exact dependency exclusion
keeps the evidence and changes the status to `excluded`.

### Explicit ambient type lists

A root `compilerOptions.types` list can credit an exact declared `@types` package.
The root must omit `extends` or supply `extends: []`. A duplicate decoded root
`extends` key makes the whole config unusable, prevents type-list and `extends`
evidence, and triggers `tsconfig-skipped` in a completed diagnostic scan.
Any own `typeRoots` key, including `typeRoots: []`, makes the list ineligible. `compilerOptions` must be a
single object with a single `types` key whose value is an array of strings.
Duplicate `compilerOptions` or `types` keys, including escaped spellings, make
the optional list ineligible. Unrelated duplicate keys such as `strict` leave an
otherwise eligible list active.
An invalid list shape in otherwise usable JSONC leaves independently valid
`extends` evidence intact.

Each eligible selector is a simple unscoped name. The scanner preserves case and
requires an exact declared `@types/<selector>` owner. A declaration for the bare
selector in any dependency group makes it ambiguous. An unsupported string such
as `*`, `vite/client` or `@scope/pkg` supplies no fact. Other entries retain their
original array indices, including repeated selectors. Type-list facts can clear
unused findings and remain visible for excluded packages.

The static type-list detector reads the selected root config. With compiler evidence the root can inherit a type list from a local base. The report names the file that supplied it.
Built-in imports and ambient type availability alone supply no type-list evidence.

A selected but unusable entry contributes a single `tsconfig-skipped` notice
in completed diagnostic scans. An ineligible optional list by itself adds no notice.
An absent entry produces no notice. A mandatory input failure still produces an
operational error with empty stdout. See the [v5 schema guide](../schemas/README.md#report-v5-semantic-contract).

### Walkthrough: Explicit Node types

Use an installed CLI that emits report v5 and has its binary on your `PATH`.
Before release, use the [local tarball procedure](examples/ci/README.md#pre-release-local-consumer).
That procedure installs the CLI under the consumer's `node_modules/.bin`.
Prepend that directory's absolute path to `PATH`, or replace `depvitals` in the
commands below with the absolute path to the installed binary.

From an empty scratch directory, create a project and scan it:

```sh
mkdir types-demo
cat > types-demo/package.json <<'JSON'
{"name":"types-demo","private":true,"devDependencies":{"@types/node":"22.0.0"}}
JSON
cat > types-demo/tsconfig.json <<'JSON'
{"compilerOptions":{"types":["node"]}}
JSON
printf 'export {};\n' > types-demo/index.ts
depvitals ./types-demo --format json
depvitals ./types-demo --format json --explain @types/node
```

The scan exits 0 with zero findings. The explanation also exits 0, reports
`@types/node` as `used` and includes this evidence record:

```json
{
  "kind": "config",
  "file": "tsconfig.json",
  "pointer": "/compilerOptions/types/0",
  "value": "node",
  "detector": "typescript"
}
```

Both commands emit `schemaVersion: 5` and empty stderr. `tool.version` reports
the installed CLI's metadata. The same project produces an unused
`@types/node` finding with the published v0.6.1 CLI. Its scan and explanation
exit 1 and the explanation has empty evidence.

### Public example: Puppeteer Stream

The pinned [Puppeteer Stream root config](https://github.com/samuelscheit/puppeteer-stream/blob/2932b7f0cdd879232ff5103abd2c4097de9fe722/tsconfig.json#L49)
lists `["node", "chrome"]`. Its
[manifest](https://github.com/samuelscheit/puppeteer-stream/blob/2932b7f0cdd879232ff5103abd2c4097de9fe722/package.json#L28-L30)
declares `@types/node` and `@types/chrome`, and neither bare name is declared.
Use a fresh scratch directory and an installed DepVitals CLI on your `PATH`.
Download the source snapshot and scan it without installing its dependencies:

```sh
commit=2932b7f0cdd879232ff5103abd2c4097de9fe722
curl -fL "https://codeload.github.com/samuelscheit/puppeteer-stream/tar.gz/$commit" -o puppeteer-stream.tgz
tar -xzf puppeteer-stream.tgz
project="./puppeteer-stream-$commit"
depvitals "$project" --format json
depvitals "$project" --format json --explain @types/node
depvitals "$project" --format json --explain @types/chrome
```

| Package         | v0.6.1 explanation | v5 explanation                                               |
| --------------- | ------------------ | ------------------------------------------------------------ |
| `@types/node`   | Unused, exit 1     | Used, exit 0, `/compilerOptions/types/0` with value `node`   |
| `@types/chrome` | Unused, exit 1     | Used, exit 0, `/compilerOptions/types/1` with value `chrome` |

With v5, the two packages leave `unusedDevDependencies`. The full scan still exits 1
because the snapshot has other findings. If your shell stops on a nonzero exit,
run the scan and explanations separately.

## Automatic TypeScript analysis

Since 0.8.4, scans and explanations use `--typescript auto` by default. Set
`typescript` in `depvitals.config.json` or override it with the CLI. A manual
`--typescript-evidence` path bypasses the configured mode and cannot be combined
with the mode flag.

- `auto` attempts collection with a root TypeScript config or selected local project graph and a declared TypeScript
  dependency or a local TypeScript installation. Otherwise scanning stays static.
  Collection or generated-evidence validation failures produce a warning on stderr
  and a fresh static scan. Changes detected during analysis invalidate the scan.
- `strict` always attempts collection. Failure exits 1 with empty stdout and a
  diagnostic. Use this mode for CI that requires compiler evidence.
- `off` skips the compiler. Use it to avoid compiler overhead.

The worker verifies the local npm or pnpm compiler entry against the pinned TypeScript 5.9.3 hash. It runs in a separate process with a 60-second
timeout and a 1024 MiB V8 old-space limit. This process is not a security sandbox.
Evidence travels through memory and uses the same binding and freshness checks
as saved evidence. No temporary artifact or installation is required beyond
the project's own installed compiler and declarations.

The static resolver follows local project references, relative bases and selected Angular configs within the scan root. It resolves aliases per source file against the discovered inventory. Explicit membership has priority over glob matches. Conflicting equally ranked projects disable inference. A local alias cannot hide a declared dependency or cross into a nested package. Rejected optional inputs appear as `framework-input-skipped` notices when diagnostics are requested.

Compiler evidence includes uniquely owned
symbols such as `Buffer`, `NodeJS.Timeout`, `Express.Multer.File` or a member
provided by a transitive declaration. Only declared owners receive credit.
An installed declaration alone does not establish usage.

## Compiler-backed TypeScript evidence in v0.8.0

Use a project-local TypeScript **5.9.3** in a supported npm or pnpm `node_modules` layout.
The collector supports Node16, NodeNext, CommonJS with Node resolution and ESNext with Bundler resolution. It uses local project membership and original Vue script positions. External config bases, unsupported compiler options and ambiguous projects can prevent collection. Use `--typescript off` for a static scan when collection is unavailable.

Run the collector only on trusted projects. Artifact v2 records compiler identity, selected projects, original Vue spans, declaration claims and a fingerprint of project inputs, package metadata and installed declarations. The scanner rechecks these inputs without executing the compiler. Regenerate saved v1 evidence and refresh v2 after input or installation changes. Place output outside the project to keep it separate from JSON inputs.

Collection exits 0 with an artifact and empty stdout and stderr on success. A failed collection
prints a diagnostic and exits 1. Missing, invalid or stale scan evidence exits 1 with empty stdout.
Before replacing the artifact, the collector rechecks the covered inputs and holds
an exclusive directory lock at `<output>.depvitals.lock` through the rename.
If publication overlaps, the competing writer exits 1. Retry after the other collector
finishes. If an interrupted process leaves a lock, confirm that no collector is using
that output before removing the empty lock directory or choose a fresh output path.

Use `depvitals-collect-typescript --help` to see the command syntax. The commands below use POSIX
shells. On Windows, invoke the corresponding `.cmd` files with Windows command syntax.

### Public example with multiple declaration packages

The [Express TypeScript boilerplate at commit 1772701](https://github.com/w3tecch/express-typescript-boilerplate/tree/17727010f7f098d8ca8b78da0a5b3c7297659381)
declares 19 `@types` packages. To repeat the v0.8.3 check in a disposable directory,
install the supported compiler and a compatible Node declaration version. Use the
DepVitals binaries from a separate installation on your PATH.

```sh
git clone https://github.com/w3tecch/express-typescript-boilerplate.git starter
cd starter
git checkout --detach 17727010f7f098d8ca8b78da0a5b3c7297659381
npm install --ignore-scripts --no-audit --no-fund --legacy-peer-deps --no-save typescript@5.9.3 @types/node@12.20.55
node node_modules/typescript/bin/tsc --noEmit --pretty false &&
  depvitals-collect-typescript . --output ../starter-evidence.json &&
  depvitals . --typescript-evidence ../starter-evidence.json --format json > ../starter-report.json
```

The checked installation credited 12 declaration packages, including `@types/express`,
`@types/morgan` and `@types/node`. Other findings produced exit 1. Transitive versions
can vary across npm installs. To exercise JSON roots, set `compilerOptions.allowJs`
to `true`, set the top-level `include` to `["**/*.ts", "src/**/*.json"]` and add
`src/config/default.json` containing `{}`. Save the second run separately.

```sh
node node_modules/typescript/bin/tsc --noEmit --pretty false &&
  depvitals-collect-typescript . --output ../mixed-evidence.json &&
  depvitals . --typescript-evidence ../mixed-evidence.json --format json > ../mixed-report.json
```

Compare the saved artifacts from the starter directory.

```sh
node -e '
  const assert = require("node:assert/strict");
  const first = require("../starter-evidence.json");
  const second = require("../mixed-evidence.json");
  assert.deepEqual(first.claims, second.claims);
  assert.notEqual(first.inputSha256, second.inputSha256);
'
```

### Walkthrough with fallback declarations and a bundled control

From the directory created in the [Vue walkthrough](#vue-single-file-components), build two local
packages outside the scanned root. The runtime package starts with JavaScript only. The second
package supplies its declarations.

```sh
mkdir -p fixtures/runtime fixtures/types types-demo
cat > fixtures/runtime/package.json <<'EOF'
{"name":"demo-runtime","version":"1.0.0","main":"index.js"}
EOF
printf 'exports.label = "demo";\n' > fixtures/runtime/index.js
cat > fixtures/types/package.json <<'EOF'
{"name":"@types/demo-runtime","version":"1.0.0","types":"index.d.ts"}
EOF
printf 'export const label: string;\n' > fixtures/types/index.d.ts
npm pack --ignore-scripts --pack-destination types-demo ./fixtures/runtime
npm pack --ignore-scripts --pack-destination types-demo ./fixtures/types
cat > types-demo/package.json <<'EOF'
{"name":"types-demo","private":true,"type":"module"}
EOF
cat > types-demo/tsconfig.json <<'EOF'
{"compilerOptions":{"module":"Node16"},"files":["main.ts"]}
EOF
cat > types-demo/main.ts <<'EOF'
import { label } from "demo-runtime";
export const result = label;
EOF
cat > types-demo/depvitals.config.json <<'EOF'
{"ignoreDependencies":["typescript"]}
EOF
(
  cd types-demo
  npm install --ignore-scripts --save-exact ./demo-runtime-1.0.0.tgz
  npm install --ignore-scripts --save-dev --save-exact ./types-demo-runtime-1.0.0.tgz "${TYPESCRIPT_PACKAGE:-typescript@5.9.3}"
)
```

For an offline replay, set `TYPESCRIPT_PACKAGE` to the absolute path of the exact TypeScript
5.9.3 npm tarball. The fixture excludes its compiler from final findings because the compiler is tooling for this example.
Each run creates a fresh evidence directory outside the selected root. The collector must
succeed before the scan or explanation starts.

```sh
(
  evidence_dir=$(mktemp -d ./fallback.XXXXXX) || exit 1
  evidence="$evidence_dir/evidence.json"
  ./tools/node_modules/.bin/depvitals-collect-typescript ./types-demo --output "$evidence" &&
    ./tools/node_modules/.bin/depvitals ./types-demo --typescript-evidence "$evidence" --format json > fallback-report.json &&
    ./tools/node_modules/.bin/depvitals ./types-demo --typescript-evidence "$evidence" --explain @types/demo-runtime
)
```

The three commands exit 0. The v5 report and explanation credit `@types/demo-runtime` for the
import in `main.ts`, line 1, column 23, with declaration `index.d.ts` relative to that owner.

Now install a new build of the same runtime with its own declarations. Keep the separate
`@types` package declared so the scan can report it as unused.

```sh
cat > fixtures/runtime/package.json <<'EOF'
{"name":"demo-runtime","version":"1.0.1","main":"index.js","types":"index.d.ts"}
EOF
printf 'export const label: string;\n' > fixtures/runtime/index.d.ts
npm pack --ignore-scripts --pack-destination types-demo ./fixtures/runtime
(cd types-demo && npm install --ignore-scripts --save-exact ./demo-runtime-1.0.1.tgz)
```

The collector exits 0 and writes an artifact with zero claims. The scan and explanation each
exit 1 because the separate types package is unused. The block allows the expected scan status
so it can run the explanation.

```sh
(
  evidence_dir=$(mktemp -d ./bundled.XXXXXX) || exit 1
  evidence="$evidence_dir/evidence.json"
  ./tools/node_modules/.bin/depvitals-collect-typescript ./types-demo --output "$evidence" || exit $?
  scan_status=0
  ./tools/node_modules/.bin/depvitals ./types-demo --typescript-evidence "$evidence" --format json > bundled-report.json || scan_status=$?
  test "$scan_status" -eq 1 && test -s bundled-report.json || exit 1
  ./tools/node_modules/.bin/depvitals ./types-demo --typescript-evidence "$evidence" --explain @types/demo-runtime
)
```

The completed scan still uses report v5. The explanation reports the separate `@types/demo-runtime`
package as unused. The ordinary import still supplies usage evidence for `demo-runtime`.

## Update notice and privacy

Core scanning is offline and never executes or modifies the analyzed project. Only a completed ordinary terminal full scan can trigger the optional update check, after its report is written. Both stdout and stderr must be TTYs; recognized CI environments, opt-out, help/version, argument errors and failed scans suppress cache access, requests and notices. Findings alone do not suppress it. JSON scans, both explanation formats and all scans with `--diagnostics` or `--typescript-evidence` skip the notifier before any cache read, write or transport request, including with both streams interactive.

The check requests public dist-tags for **DepVitals itself** from `https://registry.npmjs.org/-/package/depvitals/dist-tags`. It sends no project path, manifest, dependency list, source, authentication token or telemetry. Strict stable versions are compared; prerelease or malformed versions produce no notice. The lookup defaults to 400 ms and the whole optional check has a 1000 ms budget; cache/network failures are silent and cannot change the scan status.

A successful lookup is cached for about 24 hours in `depvitals/update-check.json` below an absolute `XDG_CACHE_HOME` on POSIX or `LOCALAPPDATA` on Windows, otherwise `~/.cache/depvitals/update-check.json`. The cache stores only the public latest version and check timestamp. Cache reads and writes are skipped when the effective cache directory resolves inside the selected project, including through an existing symlink. A fresh cache avoids a request; unsuccessful lookups are not cached.

Disable the check with exactly `DEPVITALS_NO_UPDATE_CHECK=1`:

POSIX shells:

```sh
DEPVITALS_NO_UPDATE_CHECK=1 npx depvitals
```

PowerShell, for the current session:

```powershell
$env:DEPVITALS_NO_UPDATE_CHECK = '1'
npx depvitals
```

These examples run the npm release; use `node dist/cli/index.js` from a local checkout to test unreleased behavior.

## CI consumer recipe

The [v5 GitHub Actions recipe](examples/ci/README.md) uses `ajv@6.15.0` and the
installed DepVitals v5 schema. Follow its local tarball procedure to rehearse with
the pre-release build.
The workflow captures ordinary JSON by default. The optional second `--diagnostics` capture argument adds
scope facts to the JSON artifact; `depvitals-diagnostics.txt` remains stderr and is empty for
completed static capture runs. Keep `npm run --silent check:dependencies` for direct script enforcement.

The v5 verifier accepts clean diagnostic scans with notices (exit 0), enforces findings and
operational errors (exit 1), and rejects malformed, unsupported, missing or inconsistent artifact
sets (adapter exit 2). The copied workflow uploads available artifacts before enforcing the
recorded result. Hosted upload is separate from local verification of the script steps.

The updated verifier decodes all three artifacts as strict UTF-8. The status file is exactly
`0\n` or `1\n`. An operational error requires status `1\n`, an empty report and a
nonblank UTF-8 diagnostic. Completed scans allow only the single automatic fallback warning on stderr for static results. The verifier checks package-record
provenance, declaration eligibility for script and config evidence, TypeScript selector ownership,
project-relative evidence paths, sorted arrays and duplicate evidence. These checks cover a subset
of the [v5 semantic rules](../schemas/README.md#report-v5-semantic-contract), leaving source
specifier-to-package matching to the producer. Additive report fields remain accepted.
For v2, pin `depvitals@0.6.1` with the [tagged v0.6.1 recipe](https://github.com/MatiasRicardi/depvitals/tree/v0.6.1/docs/examples/ci).

The separate [v5 recipe](examples/ci/README.md) collects
fresh TypeScript evidence and checks the installed v5 report schema. Use the matching verifier
for each scan report and the matching schema for explanation documents.

**Historical v1 compatibility.** The exact v0.4.1 verifier accepted the diagnostic scan reports
introduced in v0.5.0 because those reports used schema version 1. The v1 verifiers reject version 2.
For v1, pin `depvitals@0.5.0` with the [tagged v0.5.0 recipe](https://github.com/MatiasRicardi/depvitals/tree/v0.5.0/docs/examples/ci).

## Manual migration from Depcheck

Review the flags, policy and JSON consumers together. Depcheck documents `--json`, ignore
patterns and a result shape with fields such as `using`, `invalidFiles` and `invalidDirs`. [Depcheck usage and JSON example](https://github.com/depcheck/depcheck#usage).

| Area                | Current DepVitals build                                                                                                                                                                                                             |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Machine output      | Use `--format json`. Read `findings`, `counts` and package `evidence` from the versioned schema.                                                                                                                                    |
| Exclusions          | Review each `.depcheckrc` or CLI ignore rule. Translate intentional exclusions to literal `ignorePaths` or exact `ignoreDependencies` in the selected root's strict `depvitals.config.json`. Expand and review glob rules manually. |
| Invalid input       | Check status and streams. A fatal retained-input failure emits a diagnostic with empty stdout. Handle that path before parsing JSON.                                                                                                |
| Scope and detection | Pick one root inventory per scan. Nested sources may be discovered under that root. Review differences from custom parsers, detectors and framework rules against the supported scope.                                              |

Run the full scan on each chosen root, review unexplained differences, then update automation to
validate the new schema and enforce scan status. Use `--explain` when inspecting one name.

## Errors and remaining limits

Use the [CLI exit table](#cli-and-json-reports) to distinguish completed scans, explanations and operational failures.

Unreadable mandatory inputs fail the scan. Unusable shapes in the bounded ESLint/Jest hint sources contribute no hints, subject to the strict external ESLint JSON errors above. The optional DepVitals configuration is stricter: invalid shapes or rules fail the scan. Non-literal imports, template-literal specifiers, `require.resolve()` and property calls such as `obj.require()` are not supported evidence.

Unsupported areas include runtime alias hooks, blanket ambient `@types` inference, automatic remediation, vulnerability scanning and dependency upgrades. The CLI and versioned report are the supported interfaces.
