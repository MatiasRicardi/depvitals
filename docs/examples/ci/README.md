# Fixed-version DepVitals checks in GitHub Actions

This recipe consumes report schema v2 from **DepVitals 0.6.0** and the v0.6.1 patch.
It uses Node.js 22 (minimum 22.13.0),
npm and an Ubuntu Actions runner.

For the published v0.6.0 producer, install the exact versions in your project and commit the
generated `package-lock.json`. For a v0.6.1 development build, follow the
[local tarball instructions](#pre-release-local-consumer).

```sh
npm install --ignore-scripts --save-dev --save-exact depvitals@0.6.0 ajv@6.15.0
```

The artifact verifier uses the installed report schema and the pinned Ajv dev dependency.
For a direct CLI check, the DepVitals package and this script suffice. Run
`npm run --silent check:dependencies` for machine-readable output and the scan exit status:

```json
{
  "scripts": {
    "check:dependencies": "depvitals --format json"
  },
  "devDependencies": {
    "depvitals": "0.6.0"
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
The verifier enforces a subset of the [v2 semantic rules](../../../schemas/README.md#report-v2-semantic-contract).
TypeScript config selector ownership is part of that subset. Matching a normalized source
specifier to the enclosing package's name is outside the verifier's checks.

## Optional scope diagnostics

The copied workflow keeps its ordinary JSON capture by default. To include scope diagnostics,
replace only its capture command with:

```sh
bash .github/depvitals/capture-report.sh "$REPORT_DIR" --diagnostics
```

For the minimal npm-script workflow, the optional script value is
`"check:dependencies": "depvitals --format json --diagnostics"`. Continue to invoke it with
`npm run --silent check:dependencies`; npm banners are not JSON. A zero-source scan with no findings
still exits 0 even when it reports `no-supported-sources`. Findings and operational failures still
exit 1. Capture records the CLI status for enforcement after upload; a successful capture command
alone does not mean the scan passed. Invalid or extra capture arguments exit 2 before creating an
artifact directory. Supply exactly one optional literal `--diagnostics`.

The optional object belongs in `depvitals-report.json`. The existing
`depvitals-diagnostics.txt` artifact is stderr and stays empty on a completed scan, including one
with scope notices. An operational error has an empty report and a nonblank UTF-8 stderr
artifact. See the [report schema](../../../schemas/report-v2.schema.json),
[diagnostic fields](../../../schemas/README.md) and [scope diagnostics and notice rules](../../reference.md#scan-scope-diagnostics).

The verifier checks the installed Draft 7 schema and the v2 scan's findings, package facts,
diagnostic counts and recorded status. For the original v2 verifier, use the
[tagged v0.6.0 recipe](https://github.com/MatiasRicardi/depvitals/tree/v0.6.0/docs/examples/ci).
For v1 workflows, pin `depvitals@0.5.0` and use the
[tagged v0.5.0 recipe](https://github.com/MatiasRicardi/depvitals/tree/v0.5.0/docs/examples/ci).
The v1 and v2 verifiers reject reports from the other schema version.

## v0.6.1 pin

Once v0.6.1 is available on npm, set the DepVitals dev dependency to exactly `0.6.1`
and keep Ajv at `6.15.0`. Refresh the lockfile and copy all three recipe files from the
v0.6.1 release together. The same DepVitals pin applies to the minimal npm-script workflow.

## Pre-release local consumer

To verify a development build, substitute an absolute path to its **local tarball** in the install
command. npm generates the matching lockfile from that tarball. Use the version shown by the
installed executable when checking the build. Keep the tarball and its local lockfile in a
temporary consumer and use the registry-pinned lockfile for the published workflow.

```sh
npm install --save-dev --save-exact --ignore-scripts --package-lock --lockfile-version=3 \
  /absolute/path/to/depvitals-candidate.tgz ajv@6.15.0
npm ci --ignore-scripts --include=dev
```

The repository's package smoke tests the capture and verification commands against an isolated
consumer installed from its local tarball. GitHub artifact upload belongs to the copied workflow.
