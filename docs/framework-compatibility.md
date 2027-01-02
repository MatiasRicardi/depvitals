# Framework compatibility checks

The required GitHub Actions `CI` check includes eight independently maintained applications. The
[reviewed catalog](../scripts/framework-compatibility/projects.json) identifies two repositories each
for React with Vite, Next.js, Angular CLI and Vue. Each entry binds an exact commit, archive
SHA-256, project root, lockfile identities, independently reviewed evidence and negative controls.
The check validates the installed PR build's v5 static report and its exit channels. The reviewed
report digest additionally detects changes anywhere in the report, with the temporary root and
DepVitals version normalized. An exit of 1 passes when it matches the reviewed findings.

## Replay a checkout locally

From a checkout with the locked development dependencies installed, use Linux and Python 3.11 or
newer. Build before replaying the catalog.

```sh
pnpm run build
node scripts/framework-compatibility/run.mjs pinned \
  --cache /tmp/depvitals-framework-cache \
  --output /tmp/depvitals-pinned-evidence
```

Choose a new output directory for every run. The runner verifies snapshots on every read from
the cache. Archive filenames are their SHA-256 digests followed by `.tar.gz`. Downloads go only
to GitHub codeload. Use `--offline` to require all snapshots to be present in the cache.
The runner installs the freshly packed checkout into a temporary consumer with lifecycle scripts
disabled and scans the snapshots using `--typescript off`. Snapshot files are data. The runner
does not install project dependencies or execute project scripts, hooks or configuration. Symbolic
links retain their directory entries with unreachable targets. The extractor rejects hard links.
Compiler-backed checks use the repository's isolated fixtures.

A catalog update belongs in a reviewed PR. Include the old and new commits, archive and lockfile
digests, changed findings or evidence, and the source or configuration behind each changed
expectation. After reviewing a complete report, calculate its normalized digest with
`reviewedReportDigest` from `scripts/framework-compatibility/triage.mjs`.

## Weekly upstream monitoring

The separate workflow runs on Tuesdays at 06:24 UTC and can be dispatched on the default
branch. It compares the reviewed snapshots with the current default-branch commits using the
same DepVitals build. Manual dispatch defaults to a dry run for issue reporting. Weekly runs
publish or update alerts. The workflow retains the exact revisions, archive identities, declared
framework versions, command line, exit channels, reports and observations in its evidence
artifact. To reproduce an upstream scan, retrieve its recorded archive URL, verify its SHA-256
against the artifact, and run the recorded command from an installed copy of that workflow
revision's DepVitals package.

Review any finding against its source and declaration. Changed inputs, changed diagnostic counts
and additional findings can be normal upstream changes. Missing downloads make the comparison
incomplete. Before alerting on a failed dependency assertion, the runner compares the declared
framework versions and verifies that source and configuration witness files retain their original
hashes. A reviewed unused dependency can become an upstream input change when a new or changed
source file contains a verified reference at the reported UTF-16 opening-quote offset. The
runner uses the locked development TypeScript parser to match the reference kind and decoded
specifier. It checks quoted Vue script sources and ordinary JavaScript and TypeScript script
blocks with the SFC markup reader. Vue script blocks requiring JSX or TSX project opt-in, malformed
inputs, and bare `require` calls in scripts with other uses of `require` can leave the assertion
alertable. The parser reads source text without loading project configuration or resolving modules.

Evidence includes bounded diagnostic excerpts for failed scan processes. The runner flags a timing
regression only if three alternating measurements show more than a twofold increase after adjusting
for growth in scanned files, with at least 500 ms between the slowest reviewed run and the fastest
upstream run.

The reporting job creates at most one issue per repository and alert category. Subsequent alerts
update that issue with a run link and the affected check IDs. A rerun of an older workflow run
leaves newer issue evidence in place. Scan evidence stays in the downloadable artifact. Confirm a
suspected regression before using an alert in release triage.
