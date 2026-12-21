# DepVitals

[![npm version](https://img.shields.io/npm/v/depvitals)](https://www.npmjs.com/package/depvitals)
[![Runtime dependencies: 0](https://img.shields.io/badge/runtime_dependencies-0-brightgreen)](https://github.com/MatiasRicardi/depvitals/blob/main/package.json)
[![CI](https://github.com/MatiasRicardi/depvitals/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/MatiasRicardi/depvitals/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/MatiasRicardi/depvitals/graph/badge.svg?branch=main)](https://codecov.io/gh/MatiasRicardi/depvitals)
[![CodeQL](https://github.com/MatiasRicardi/depvitals/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/MatiasRicardi/depvitals/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/MatiasRicardi/depvitals/blob/main/LICENSE)

DepVitals is a lightweight, [Depcheck](https://github.com/depcheck/depcheck)-inspired **npm dependency analyzer for Node.js, JavaScript and TypeScript projects**. It finds **unused dependencies, unused devDependencies and missing (undeclared) dependencies** using a custom static scanner with **zero runtime dependencies**.

Designed for fast, zero-config dependency checks during development, maintenance and CI, its CLI can also be used in scripts and AI coding-agent workflows. It analyzes one project root at a time; review findings before changing `package.json`.

For [legacy builds](docs/reference.md#html-grunt-and-bower), DepVitals 0.8.6 skips
`bower_components` and recognizes npm assets in HTML and Grunt configuration.
Use `--diagnostics` to review ambiguous Grunt providers. Starting in 0.8.7,
`depvitals --explain angular` can show which assets Bower supplies and why a browser
wrapper was skipped. Run `depvitals --explain grunt-cli` to inspect competing command providers.

In 0.8.8, a confirmed Bower asset can move a duplicate npm declaration to
`externally-used`. Uncertain Grunt providers appear under `needs-review`.
Both are informational and exit 0 on their own. Verify which copy or provider
your build uses before removing a package. If you validate JSON in CI, update
the [schema and verifier](docs/examples/ci/README.md) together with the CLI.

## From scan to decision

Run `depvitals ./project`. For a project that declares `demo-unused` and contains
`import 'demo-missing';` in `index.mjs`, the scan prints:

```text
DepVitals

Unused dependencies (1)
  demo-unused

Missing dependencies (1)
  demo-missing
```

Run `depvitals ./project --explain demo-missing` to locate the reference. The explanation
includes this excerpt:

```text
Package: demo-missing
Status: missing
```

```text
Evidence (1)
  source "index.mjs":1:8 import "demo-missing"
```

Both commands exit **1** for this project. Open `index.mjs:1:8` and check whether that import
belongs in the project before declaring the dependency. Review the uses of `demo-unused`
and test the project before removing it.

See the [CLI reference](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md#cli-and-json-reports),
[JSON schema and examples](https://github.com/MatiasRicardi/depvitals/blob/main/schemas/README.md),
[Depcheck migration guide](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md#manual-migration-from-depcheck)
and [v0.6.0 release notes](https://github.com/MatiasRicardi/depvitals/blob/main/docs/releases/v0.6.0.md).

## Quick start

Requires **Node.js 22.13.0 or newer**. Scan the current directory containing `package.json`, or pass a project path:

```sh
npx depvitals
npx depvitals ./path/to/project
```

### Install globally

```sh
npm i -g depvitals
depvitals
depvitals ./path/to/project
```

Use `depvitals --help` or `depvitals --version` for standalone help/version; the same flags work with `npx depvitals`.

These commands use the npm release. Documentation on `main` can describe unreleased changes; see the [changelog](https://github.com/MatiasRicardi/depvitals/blob/main/CHANGELOG.md). To try the development checkout, [build and run the local CLI](https://github.com/MatiasRicardi/depvitals/blob/main/CONTRIBUTING.md#local-setup).

## Results

| Finding                | Meaning                                                                                |
| ---------------------- | -------------------------------------------------------------------------------------- |
| Unused dependencies    | Declared in `dependencies`, without supported usage evidence.                          |
| Unused devDependencies | The same check for `devDependencies`.                                                  |
| Missing dependencies   | Referenced by supported source imports/exports/requires, but undeclared in all groups. |

**Missing means undeclared.** DepVitals checks the manifest and supported evidence. Review each unused finding before editing your manifest. Peer and optional dependencies suppress missing findings and are never reported unused.

Reports use stdout; operational errors use stderr without a partial report. Exit **0** means clean/help/version; **1** means findings/errors. An optional update notice can use stderr without changing the status.

### Understand scan scope

Use `--diagnostics` for terminal
output or combine it with `--format json`.

For a small reproduced example, create `scope-demo/package.json` containing `{}`,
`scope-demo/packages/child/package.json` containing
`{"dependencies":{"child-only":"1"}}`, and `scope-demo/packages/child/index.mjs`
containing `import 'child-only';` followed by a newline. Run from outside `scope-demo`:

```sh
depvitals ./scope-demo --diagnostics
```

```text
DepVitals

Missing dependencies (1)
  child-only

Scan diagnostics
  Source files scanned: 1
  Nested-package source files: 1
  Some source files belong to nested packages. Findings use the selected root inventory. Scan a nested package separately to use its inventory.
```

The command exits **1**: the selected parent inventory does not declare `child-only`.
Scan `depvitals ./scope-demo/packages/child --diagnostics` to use the child's declaration;
that scan is clean and exits **0**. If omitting the child is intentional policy, use a literal
`ignorePaths` rule and review the narrower scope.

```sh
depvitals ./scope-demo --format json --diagnostics > scope-report.json
```

The JSON command also exits **1** and appends a scope object to the report. A clean scan with
zero supported sources is possible; supported script/config hints may still contribute evidence.
Workspace declarations provide context without discovering or aggregating members. See the
[scope facts and notice examples](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md#scan-scope-diagnostics),
[reviewed six-project comparison](https://github.com/MatiasRicardi/depvitals/blob/main/docs/compatibility/v0.6.0.md)
and [v0.6.0 release notes](https://github.com/MatiasRicardi/depvitals/blob/main/docs/releases/v0.6.0.md).

## JSON reports and package explanations

DepVitals supports terminal and JSON package explanations. To use a development checkout, run
`node /path/to/depvitals/dist/cli/index.js` in place of `depvitals` after
[building the development checkout](https://github.com/MatiasRicardi/depvitals/blob/main/CONTRIBUTING.md#local-setup).

The commands below use the project from [the walkthrough](#from-scan-to-decision). Run them
from outside the selected project.

```sh
depvitals ./project --format json > depvitals-report.json
depvitals ./project --explain demo-missing
depvitals --format json --explain demo-missing ./project
```

An explanation reports one exact package. Its exit status follows that package's result. Use a full
scan to enforce a project-wide check. This development build emits report v5 for every completed scan and explanation. Check `analysis.mode` for `static` or `typescript`, including runs with zero compiler claims. Use `schemaVersion` to select the matching [schema and examples](https://github.com/MatiasRicardi/depvitals/blob/main/schemas/README.md).
`tool.version` identifies the CLI package version.
For v0.6.1, use the [tagged report v2 schema and guide](https://github.com/MatiasRicardi/depvitals/tree/v0.6.1/schemas).
For the historical v0.5.0 producer, use its [report v1 schema and guide](https://github.com/MatiasRicardi/depvitals/tree/v0.5.0/schemas).

## Vue single-file components in v0.8.0

The default scan reads supported inline JavaScript and TypeScript in lowercase `.vue` files.
Run the usual scan and use `--explain` to find the original component, line and column for an
import. See the [Vue walkthrough and supported syntax](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md#vue-single-file-components).

Since v0.8.5, Vite projects can credit declared Sass, Less and Stylus preprocessors
from Vue style blocks and stylesheet imports. DepVitals also recognizes JSDoc type
imports, the PrimeVue 3.25.0 Chart integration and literal legacy ESLint configurations
in CommonJS and simple YAML. See the [supported selectors](docs/reference.md#legacy-eslint-hints).

## TypeScript type declarations

An unused `@types` finding means the scan found no supported evidence. Automatic analysis covers supported projects. Your build may depend on declarations through globals
or other packages. Run the project's type check and build before removing declarations.

An eligible root `tsconfig.json` with `"types": ["node"]` in `compilerOptions` credits
a declared `@types/node` when the manifest leaves the bare `node` package undeclared.
A scan omits the credited package from its unused findings. An explanation shows the
decoded selector and its original array position.

```sh
depvitals ./types-demo --format json
depvitals ./types-demo --format json --explain @types/node
```

The [TypeScript walkthrough](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md#walkthrough-explicit-node-types)
provides the project files and explains when a type list is eligible. To try it before release,
use the local tarball procedure in the CI guide. The
[pinned Puppeteer Stream example](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md#public-example-puppeteer-stream)
shows the same behavior for both Node and Chrome types in a public project.

### Automatic TypeScript analysis

Run `depvitals` as usual. With a root tsconfig and a declared or installed TypeScript
compiler, DepVitals tries to collect and validate evidence in memory. It writes no
artifact. The worker checks the local compiler entry against pinned SHA-256 digests
for TypeScript 5.9.3 before loading it.

- `--typescript auto` (default) warns on collection failure and continues with a static scan.
- `--typescript off` selects static analysis.
- `--typescript strict` requires successful collection and produces JSON report v5 with `--format json`.

Set `{"typescript":"off"}` in `depvitals.config.json` for a persistent preference.
The command line takes precedence. See [supported configurations](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md#automatic-typescript-analysis).

### Explicit compiler evidence

The explicit workflow can credit a declared `@types` package when the selected project's
TypeScript compiler resolves a supported source reference to that declaration. It requires
project-local TypeScript **5.9.3** and a supported local project graph.
The development build requires evidence v2. Regenerate all saved v1 artifacts.
Generate the artifact with `depvitals-collect-typescript`, then pass its path to a scan or
explanation with `--typescript-evidence`. Run the collector on a project and compiler you trust.
Regenerate the artifact after changes to covered inputs, the compiler or the installed dependency tree.
See the [commands, supported inputs and walkthrough](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md#compiler-backed-typescript-evidence-in-v080).

## CI with a fixed version

For the v0.9.0 development build, install the locally packed CLI and use the
[v5 workflows and verifier](https://github.com/MatiasRicardi/depvitals/blob/main/docs/examples/ci/README.md).
Upgrade the CLI, copied scripts, verifier and lockfile in the same change.

### Historical v0.8.8 workflows

For the published v3 static workflow, pin DepVitals v0.8.8 and commit
the npm lockfile. For a build before publication, follow the [local tarball procedure](https://github.com/MatiasRicardi/depvitals/blob/main/docs/examples/ci/README.md#pre-release-local-consumer).

```sh
npm install --ignore-scripts --save-dev --save-exact depvitals@0.8.8
```

Add this entry to `scripts` in `package.json`:

```json
{ "check:dependencies": "depvitals --typescript off --format json" }
```

In CI, install from the lockfile and run the check directly so its exit status reaches the job.

```sh
npm ci --ignore-scripts --include=dev
npm run --silent check:dependencies
```

The [historical v3 CI recipe](https://github.com/MatiasRicardi/depvitals/blob/v0.8.8/docs/examples/ci/README.md)
captures and uploads the report, diagnostics and status, then enforces the result with the
installed v3 schema and requires `ajv@6.15.0` as an exact dev dependency. When adopting the recipe,
update the DepVitals and Ajv pins, copied recipe files and lockfile in the same change. For v2, keep `depvitals@0.6.1` and its
[tagged v2 recipe](https://github.com/MatiasRicardi/depvitals/tree/v0.6.1/docs/examples/ci).
Use `--diagnostics` to include scope facts. Notices alone do
not fail a check. For a historical JSON v1 workflow, pair the exact `depvitals@0.5.0` pin with its
[tagged v1 recipe](https://github.com/MatiasRicardi/depvitals/tree/v0.5.0/docs/examples/ci).

For the opt-in workflow, use the [v4 CI recipe](https://github.com/MatiasRicardi/depvitals/blob/v0.8.8/docs/examples/ci/README.md#opt-in-to-typescript-evidence-on-v08).
It runs the collector after the locked install and verifies the scan with the installed v4 schema.

## Optional configuration

Requires DepVitals **0.3.0 or newer**. Create `depvitals.config.json` at the scanned project root:

```json
{
  "ignorePaths": ["examples", "src/generated"],
  "ignoreDependencies": ["some-adapter"]
}
```

`ignorePaths` excludes literal source paths/subtrees; `ignoreDependencies` hides exact package names from findings. No globs. Exclusions narrow what a clean report means; excluding the only source reference can make a dependency unused. See the [configuration reference](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md#optional-project-configuration) for validation and precedence.

The [packaged editor schema](https://github.com/MatiasRicardi/depvitals/blob/main/schemas/depvitals-config.schema.json)
checks both exclusion lists and the optional `typescript` mode (since 0.8.4). Follow the [workspace association example](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md#editor-validation),
using the installed local asset or the version-pinned URL. Keep `$schema` out of the project
configuration; the CLI rejects unknown keys and still enforces complete literal-path rules.

## Scope and privacy

Scans cover JS/TS, JSX/TSX, declaration files and supported inline Vue scripts, literal ESM/CommonJS references, supported
script commands and bounded ESLint/Jest hints. The selected root's `tsconfig.json` can credit an
exact declared package through `extends` or an eligible explicit `compilerOptions.types` list.
`--explain` shows the selector. Only source evidence creates missing findings.
Compiler analysis supports local base configs and project references. Static scanning
recognizes [local aliases](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md#local-typescript-specifiers)
in supported CommonJS, Node16 and ESNext/Bundler projects. Workspace aggregation,
blanket `@types` inference and automatic fixes remain outside the scope. See the
[TypeScript configuration rules](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md#root-typescript-configuration)
and [v0.6.0 release notes](https://github.com/MatiasRicardi/depvitals/blob/main/docs/releases/v0.6.0.md).

Scanning is offline and read-only in both modes. The explicit collector loads the trusted
project's installed TypeScript compiler, reads declarations and writes the selected artifact.
Manual evidence scans consume the selected artifact as data. After completed interactive scans, an optional update check requests public metadata for **DepVitals itself**, caches it outside the project and uploads no project data. CI, non-TTY, help/version and failed scans skip it. JSON scans and all explanations also skip it before any cache or network access. The `--diagnostics` and `--typescript-evidence` modes also bypass it in both output formats. Set `DEPVITALS_NO_UPDATE_CHECK=1` to disable it; see [privacy and shell examples](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md#update-notice-and-privacy).

[Technical reference](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md) · [Contributing](https://github.com/MatiasRicardi/depvitals/blob/main/CONTRIBUTING.md) · [Changelog](https://github.com/MatiasRicardi/depvitals/blob/main/CHANGELOG.md) · [MIT license](https://github.com/MatiasRicardi/depvitals/blob/main/LICENSE)
