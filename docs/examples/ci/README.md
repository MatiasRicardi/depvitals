# Fixed-version DepVitals checks in GitHub Actions

## Report v5 on the development branch

Use Node.js 22.13.0 or newer, npm and an Ubuntu runner. Install the [local tarball](#pre-release-local-consumer) with `ajv@6.15.0` before publication. Once released, pin `depvitals@0.9.0` and Ajv exactly. Commit the lockfile, workflow and scripts together. The development package may still show an earlier tool version. Select the schema by `schemaVersion`.

Copy the selected workflow into `.github/workflows/`. Copy its capture script and [verify-report-v5.mjs](verify-report-v5.mjs) into `.github/depvitals/` without renaming them.

| Analysis                        | Workflow                                                                     | Capture script                                                     |
| ------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Static, with `--typescript off` | [check-dependencies-v5.yml](check-dependencies-v5.yml)                       | [capture-report-v5.sh](capture-report-v5.sh)                       |
| Required compiler evidence      | [check-dependencies-typescript-v5.yml](check-dependencies-typescript-v5.yml) | [capture-report-typescript-v5.sh](capture-report-typescript-v5.sh) |

The compiler workflow requires project-local TypeScript 5.9.3. It regenerates a v2 artifact after the locked install. Run it only on trusted projects. Discard saved v1 artifacts. A direct `--typescript strict` scan can also bind compiler evidence in memory.

DepVitals scans package scripts for tool usage. Commands in the copied shell scripts and workflows do not count. If you install `depvitals` solely for this check, add it to `ignoreDependencies` in `depvitals.config.json`. Include `typescript` only when the compiler workflow is its only use. For example, when both are CI-only, merge this list into your existing configuration.

```json
{
  "ignoreDependencies": ["depvitals", "typescript"]
}
```

Keep packages used by project scripts out of this list. For example, omit `typescript` if your build runs `tsc`. The copied verifier imports `ajv` directly.

Run from the project root. The output directory must be fresh and outside the project. Omit `--diagnostics` to skip scope notices.

```sh
npm ci --ignore-scripts --include=dev
report_dir="$(mktemp -d)/report"
bash .github/depvitals/capture-report-v5.sh "$report_dir" --diagnostics
node .github/depvitals/verify-report-v5.mjs "$report_dir/depvitals-report.json" "$report_dir/depvitals-diagnostics.txt" "$report_dir/depvitals-status.txt"
```

The workflow uploads artifacts before verification. The status file contains exactly `0` or `1` followed by LF. The reader uses the installed [v5 schema](../../../schemas/report-v5.schema.json) and [semantic checks](../../../schemas/README.md#report-v5-semantic-contract). It returns 0 for a clean result, 1 for findings, an unknown query or a valid operational failure, and 2 for invalid or incompatible artifacts. An operational failure has empty stdout and a nonblank diagnostic. Scope notices stay inside the JSON report. A direct automatic scan may also produce one fallback warning on stderr.

## Historical workflows

Keep `depvitals@0.8.8` with its [tagged static v3 or compiler v4 workflow](https://github.com/MatiasRicardi/depvitals/tree/v0.8.8/docs/examples/ci) until all consumers can move together. The archived unversioned scripts here implement v3. The scripts ending in `-v4` require v4. Both reject v5. For earlier versions use the matching [v0.6.1](https://github.com/MatiasRicardi/depvitals/tree/v0.6.1/docs/examples/ci) or [v0.5.0](https://github.com/MatiasRicardi/depvitals/tree/v0.5.0/docs/examples/ci) recipe.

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
