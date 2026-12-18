# Fixed-version DepVitals checks in GitHub Actions

When upgrading to 0.8.8, refresh the verifier for your report version alongside
the CLI. Earlier copies can reject the new informational Bower and Grunt statuses.

The default recipe selects `--typescript off` to consume report v3, including default Vue scans on DepVitals v0.8.8.
When upgrading from 0.8.0, update the installed package and the copied verifier
together. v0.8.1 and later can emit the new `nodemon` config detector in both v3 and v4.
Earlier schemas and verifiers can reject reports containing that detector.
The separate TypeScript evidence recipe consumes report v4. Both use Node.js 22
(minimum 22.13.0), npm and an Ubuntu Actions runner.

## Install the pinned versions

Once v0.8.8 is published, install the pinned CLI with Vue support and the
verifier dependency, then commit the generated lockfile with the copied recipe.

```sh
npm install --ignore-scripts --save-dev --save-exact depvitals@0.8.8 ajv@6.15.0
```

Before publication, use the [local tarball instructions](#pre-release-local-consumer).
For a pinned v0.7.0 workflow without Vue scanning, use its [tagged v3 recipe](https://github.com/MatiasRicardi/depvitals/tree/v0.7.0/docs/examples/ci).

The artifact verifier uses the installed report schema and the pinned Ajv dev dependency.
For a direct CLI check, the DepVitals package and this script suffice. Run
`npm run --silent check:dependencies` for machine-readable output and the scan exit status:

```json
{
  "scripts": {
    "check:dependencies": "depvitals --typescript off --format json"
  }
}
```

Copy [check-dependencies.yml](check-dependencies.yml) to `.github/workflows/check-dependencies.yml`
and place [capture-report.sh](capture-report.sh) and [verify-report.mjs](verify-report.mjs) under
`.github/depvitals/`. The workflow installs from the committed lockfile with lifecycle scripts
disabled. It captures the installed binary's output directly, then uploads the report, diagnostics
and recorded scan status from a fresh runner-temporary directory. The final step restores the
outcome after the artifact upload. A missing installation or capture leaves no valid status.

| Outcome                      | Verification exit | Artifact                                      |
| ---------------------------- | ----------------: | --------------------------------------------- |
| Clean                        |                 0 | JSON report with zero findings                |
| Dependency findings          |                 1 | JSON report with findings and category counts |
| Operational failure          |                 1 | Empty report and a nonblank UTF-8 diagnostic  |
| Invalid or missing artifacts |                 2 | Any available files for diagnosis             |

The verifier decodes report, diagnostic and status artifacts as strict UTF-8.
The status file must contain exactly `0\n` or `1\n`. Completed reports must use
canonical ordering with project-relative evidence paths and no duplicate evidence.
The verifier enforces a subset of the [v3 semantic rules](../../../schemas/README.md#report-v3-semantic-contract).
TypeScript config selector ownership is part of that subset. Matching a normalized source
specifier to the enclosing package's name is outside the verifier's checks.

## Opt in to TypeScript evidence on v0.8

For the v0.8 workflow, pin DepVitals 0.8.8, Ajv 6.15.0 and TypeScript 5.9.3
in the project's dev dependencies and commit the generated lockfile.
Before publication, use the local tarball for DepVitals.

The collector requires project-local TypeScript 5.9.3 and a standalone root
`tsconfig.json` with Node16 module and resolution, or CommonJS and Node resolution (`node`/
`node10`). The CommonJS mode supports local `baseUrl` and `paths` targets
selected within scan scope. Those settings are unsupported in Node16 mode.
Both modes support `allowJs` from v0.8.2. JavaScript inputs participate in the fingerprint.
Only eligible TypeScript references can supply compiler evidence.
The root config cannot use `extends` or `references`. The collector also rejects
these `compilerOptions` when present:

- `checkJs`, `customConditions`, `moduleSuffixes`, `noResolve`
- `plugins`, `preserveSymlinks`, `resolvePackageJsonExports`
- `resolvePackageJsonImports`, `rootDirs`, `typeRoots`

Use `--typescript off` for a v3 scan if your project needs any of these settings.

If DepVitals and TypeScript are installed only for this workflow, add them
to the root `depvitals.config.json` so the CI-only calls do not produce unused
findings. Merge these entries into any existing `ignoreDependencies` array.

```json
{
  "ignoreDependencies": ["depvitals", "typescript"]
}
```

Keep packages out of this list when your project already credits them through
actual npm scripts, such as a dependency check or `tsc --noEmit`. The copied
verifier supplies source evidence for Ajv when the file is in scan scope. If an
`ignorePaths` rule excludes its path (for example, `.github`) and the verifier
is your only use of Ajv, add `ajv` to `ignoreDependencies` too.

Copy [check-dependencies-v4.yml](check-dependencies-v4.yml) to
`.github/workflows/check-dependencies-v4.yml`. Place
[capture-report-v4.sh](capture-report-v4.sh) and
[verify-report-v4.mjs](verify-report-v4.mjs) under `.github/depvitals/`.
The recipe collects evidence after the locked install and consumes it in the
same job and checkout. It preserves the scan status and uploads the report,
diagnostic and status files. The v4 verifier reads those files against the
installed schema. A completed v4 scan keeps exit 0 for a clean result and 1 for findings.
A failed collection or scan preserves exit 1 with an empty report and a diagnostic.
The verifier returns 2 for malformed or crossed scan artifacts. Validate explanations
against the matching schema.

For a direct CI scan without the verifier, only DepVitals and TypeScript are needed:

```bash
set -e
npm ci --ignore-scripts --include=dev
evidence_dir=$(mktemp -d)
trap 'rm -rf "$evidence_dir"' EXIT
./node_modules/.bin/depvitals-collect-typescript . --output "$evidence_dir/evidence.json"
./node_modules/.bin/depvitals . --typescript-evidence "$evidence_dir/evidence.json" --format json
```

Regenerate the evidence after reinstalling dependencies or changing the
compiler, dependency tree, or covered project inputs. Cache the package
manager's downloads as usual and collect a fresh evidence file in each job
that uses it. The scan checks the local source and configuration fingerprint.
The collector attests to the installed declarations at collection time. Run it with a
project and local compiler you trust. See the [installed walkthrough](../../reference.md#walkthrough-with-fallback-declarations-and-a-bundled-control)
for a positive case and a bundled-declaration control.

## Keep v2 or upgrade to v3

To keep consuming v2, install `depvitals@0.6.1` and Ajv 6.15.0, and keep the capture,
verifier and workflow from the [v0.6.1 tag](https://github.com/MatiasRicardi/depvitals/tree/v0.6.1/docs/examples/ci).

```sh
npm install --ignore-scripts --save-dev --save-exact depvitals@0.6.1 ajv@6.15.0
```

To upgrade, use the [exact v3 pins](#install-the-pinned-versions) for
`depvitals@0.8.8` and `ajv@6.15.0`. Commit the regenerated lockfile with both
pins and the v3 capture script, verifier and workflow from the matching release.
Verify the locked install with `npm ci --ignore-scripts --include=dev` and run
the copied workflow to exercise the artifact verifier.

| Artifact                                                                     | v0.6.1 verifier             | v3 verifier                 |
| ---------------------------------------------------------------------------- | --------------------------- | --------------------------- |
| Completed v2 scan                                                            | 0 for clean, 1 for findings | 2                           |
| Completed v3 scan                                                            | 2                           | 0 for clean, 1 for findings |
| Genuine operational failure with empty report, valid diagnostic and status 1 | 1                           | 1                           |
| Explanation artifact                                                         | 2                           | 2                           |

Both readers validate their own scan artifacts. Keep explanation consumers on the
matching report schema and use scan reports with this recipe.

## Optional scope diagnostics

The copied workflow keeps its ordinary JSON capture by default. To include scope diagnostics,
replace only its capture command with:

```sh
bash .github/depvitals/capture-report.sh "$REPORT_DIR" --diagnostics
```

For the minimal npm-script workflow, the optional script value is
`"check:dependencies": "depvitals --typescript off --format json --diagnostics"`. Continue to invoke it with
`npm run --silent check:dependencies`; npm banners are not JSON. A zero-source scan with no findings
still exits 0 even when it reports `no-supported-sources`. Findings and operational failures still
exit 1. Capture records the CLI status for enforcement after upload; a successful capture command
alone does not mean the scan passed. Invalid or extra capture arguments exit 2 before creating an
artifact directory. Supply exactly one optional literal `--diagnostics`.

The optional object belongs in `depvitals-report.json`. The existing
`depvitals-diagnostics.txt` artifact is stderr and stays empty on a completed scan, including one
with scope notices. An operational error has an empty report and a nonblank UTF-8 stderr
artifact. See the [report schema](../../../schemas/report-v3.schema.json),
[diagnostic fields](../../../schemas/README.md) and [scope diagnostics and notice rules](../../reference.md#scan-scope-diagnostics).

The verifier checks the installed Draft 7 schema and the v3 scan's findings, package facts,
diagnostic counts and recorded status. For v1 workflows, pin `depvitals@0.5.0` and use the
[tagged v0.5.0 recipe](https://github.com/MatiasRicardi/depvitals/tree/v0.5.0/docs/examples/ci).
Each tagged verifier accepts its matching report version.

## Pre-release local consumer

To verify a development build, install its **local tarball** by absolute path. npm generates the matching lockfile from that tarball. Use the version shown by the
installed executable when checking the build. Keep the tarball and its local lockfile in a
temporary consumer and use the registry-pinned lockfile for the published workflow.

```sh
npm install --save-dev --save-exact --ignore-scripts --package-lock --lockfile-version=3 \
  /absolute/path/to/depvitals-candidate.tgz ajv@6.15.0
npm ci --ignore-scripts --include=dev
```

The repository's package smoke tests the capture and verification commands against an isolated
consumer installed from its local tarball. GitHub artifact upload belongs to the copied workflow.
