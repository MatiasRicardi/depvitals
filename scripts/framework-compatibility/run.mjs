import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { readCatalog } from './catalog.mjs';
import {
  argsFor,
  compareSourceInputs,
  findWitness,
  inspectManifest,
  installConsumer,
  scan,
  sha256File,
} from './scan.mjs';
import { compareUpstream, pinnedFailures, reviewedReportDigest } from './triage.mjs';
import { obtainSnapshot, resolveHead, SnapshotError } from './snapshot.mjs';

const reproduction = argsFor('<snapshot>/<root>');
function sanitizeConsole(value) {
  return value.replace(
    /[\p{Cc}\p{Cf}\u2028\u2029]/gu,
    (character) => '\\u{' + character.codePointAt(0).toString(16) + '}',
  );
}

export function serializeEvidence(data) {
  // JSON.stringify already escapes newlines within strings. Keep the formatting newlines.
  const json = JSON.stringify(data, null, 2).replace(
    /(?!\n)[\p{Cc}\p{Cf}\u2028\u2029]/gu,
    (character) =>
      character
        .split('')
        .map((unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'))
        .join(''),
  );
  return json + '\n';
}

function writeJson(file, data) {
  writeFileSync(file, serializeEvidence(data));
}

async function prepare(project, commit, context) {
  const directory = mkdtempSync(join(context.workspace, project.id + '-'));
  let snapshot;
  try {
    snapshot = await obtainSnapshot({
      project,
      commit,
      cache: context.cache,
      directory,
      offline: context.offline,
    });
  } catch (error) {
    if (!(error instanceof SnapshotError)) throw error;
    return { commit, state: 'incomplete', error: error.message };
  }
  const root = join(snapshot.tree, project.root);
  const identity = {
    commit,
    archiveSha256: snapshot.digest,
    archiveUrl: 'https://codeload.github.com/' + project.repository + '/tar.gz/' + commit,
  };
  if (!existsSync(join(root, 'package.json'))) {
    return { ...identity, state: 'missing-input', error: 'Selected root manifest is absent.' };
  }
  if (commit === project.commit) {
    for (const lockfile of project.lockfiles) {
      const file = join(snapshot.tree, lockfile.path);
      if (!existsSync(file) || (await sha256File(file)) !== lockfile.sha256) {
        return {
          ...identity,
          state: 'incomplete',
          error: 'Reviewed lockfile is absent or changed.',
        };
      }
    }
  }
  let manifest;
  try {
    manifest = inspectManifest(root);
  } catch {
    return { ...identity, state: 'analysis-error', error: 'Selected root manifest is unreadable.' };
  }
  return {
    ...identity,
    state: 'ready',
    frameworkVersions: manifest.frameworkVersions,
    declared: Object.fromEntries(
      project.checks.map(({ package: name }) => [name, manifest.packageDeclared(name)]),
    ),
    witnesses: Object.fromEntries(
      project.checks.map((check) => [check.id, findWitness(root, check)]),
    ),
    root,
    directory,
    timingsMs: [],
    exitChannels: [],
  };
}

function addScan(snapshot, installation) {
  if (snapshot.state !== 'ready') return;
  const result = scan(installation, snapshot.root, snapshot.directory);
  snapshot.timingsMs.push(result.ms);
  snapshot.exitChannels.push(result.channels);
  if ('error' in result) {
    snapshot.state = 'analysis-error';
    snapshot.error = result.error;
    snapshot.detail = result.detail;
    delete snapshot.report;
    return;
  }
  if (
    snapshot.report &&
    reviewedReportDigest(snapshot.report) !== reviewedReportDigest(result.report)
  ) {
    snapshot.state = 'analysis-error';
    snapshot.error = 'Repeated scans produced different reports.';
    delete snapshot.report;
    return;
  }
  snapshot.report = result.report;
}

function finishSnapshot(snapshot) {
  if (snapshot.state === 'ready') snapshot.state = 'complete';
  const publicData = { ...snapshot };
  delete publicData.root;
  delete publicData.directory;
  return publicData;
}

export function scanSnapshots(pinned, upstream, scanSnapshot) {
  const repeat = upstream?.state === 'ready' && upstream !== pinned && pinned.state === 'ready';
  const snapshots = repeat
    ? [pinned, upstream, pinned, upstream, pinned, upstream]
    : [...new Set([pinned, upstream].filter(Boolean))];
  for (const snapshot of snapshots) scanSnapshot(snapshot);
}

async function runProject(project, context) {
  const pinned = await prepare(project, project.commit, context);
  let upstream;
  if (context.mode === 'upstream') {
    try {
      const commit = await resolveHead(project.repository);
      upstream = commit === pinned.commit ? pinned : await prepare(project, commit, context);
    } catch (error) {
      if (!(error instanceof SnapshotError)) throw error;
      upstream = { commit: null, state: 'incomplete', error: error.message };
    }
  }

  scanSnapshots(pinned, upstream, (snapshot) => addScan(snapshot, context.installation));
  const publicPinned = finishSnapshot(pinned);
  const publicUpstream = upstream && finishSnapshot(upstream);
  const failures = pinnedFailures(project, publicPinned);
  return {
    project: project.id,
    repository: project.repository,
    framework: project.framework,
    root: project.root,
    mode: 'off',
    depvitalsVersion: context.installation.version,
    command: ['depvitals', ...reproduction],
    reproduce: [
      'node',
      'scripts/framework-compatibility/run.mjs',
      context.mode,
      '--cache',
      '<cache>',
      '--output',
      '<evidence>',
    ],
    pinned: publicPinned,
    failures,
    ...(publicUpstream && {
      upstream: publicUpstream,
      comparison: compareUpstream(
        project,
        publicPinned,
        publicUpstream,
        failures,
        compareSourceInputs(pinned.root, upstream.root),
      ),
    }),
  };
}

function publishSummary(results, mode, output) {
  const lines = [
    mode === 'pinned'
      ? '### Reviewed framework compatibility'
      : '### Weekly framework compatibility',
    '',
    '| Project | Reviewed SHA | Reviewed result | Upstream SHA | Upstream result | Alert categories |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const result of results) {
    const pin =
      result.failures.length > 0 && result.pinned.state === 'complete'
        ? 'expectation-failed'
        : result.pinned.state;
    const categories =
      [...new Set(result.comparison?.alerts.map(({ category }) => category))].join(', ') || '—';
    const formatSha = (sha) => (sha ? '`' + sha + '`' : '—');
    lines.push(
      '| ' +
        [
          result.project,
          formatSha(result.pinned.commit),
          pin,
          formatSha(result.upstream?.commit),
          result.upstream?.state ?? '—',
          categories,
        ].join(' | ') +
        ' |',
    );
    console.log(
      result.project +
        ' reviewed=' +
        pin +
        (result.upstream ? ' upstream=' + result.upstream.state : ''),
    );
  }
  lines.push(
    '',
    'Download the framework compatibility evidence for the commands, findings, witnesses, diagnostics and timings.',
    '',
  );
  const summary = lines.join('\n');
  writeFileSync(join(output, 'summary.md'), summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}

async function main() {
  const {
    positionals: [mode],
    values,
  } = parseArgs({
    allowPositionals: true,
    options: {
      cache: { type: 'string' },
      output: { type: 'string' },
      catalog: { type: 'string' },
      offline: { type: 'boolean', default: false },
    },
  });
  if (
    !['pinned', 'upstream'].includes(mode) ||
    !values.cache ||
    !values.output ||
    (mode === 'upstream' && values.offline)
  ) {
    throw new Error(
      'Usage: node scripts/framework-compatibility/run.mjs pinned|upstream --cache <dir> --output <new-dir> [--offline] [--catalog <file>]',
    );
  }
  const projects = readCatalog(values.catalog);
  const cache = resolve(values.cache);
  const output = resolve(values.output);
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  mkdirSync(output, { mode: 0o700 });
  const workspace = mkdtempSync(join(tmpdir(), 'depvitals-framework-'));
  try {
    const installation = installConsumer(workspace);
    const results = [];
    for (const project of projects) {
      const projectWorkspace = mkdtempSync(join(workspace, project.id + '-'));
      try {
        const result = await runProject(project, {
          mode,
          cache,
          workspace: projectWorkspace,
          offline: values.offline,
          installation,
        });
        results.push(result);
        writeJson(join(output, project.id + '.json'), result);
      } finally {
        rmSync(projectWorkspace, { recursive: true, force: true });
      }
    }
    if (mode === 'upstream') {
      const alerts = results.flatMap((result) =>
        result.comparison.alerts.map((alert) => ({
          project: result.project,
          reviewed: result.pinned.commit,
          upstream: result.upstream.commit,
          ...alert,
        })),
      );
      writeJson(join(output, 'alerts.json'), alerts);
    }
    publishSummary(results, mode, output);
    if (mode === 'pinned' && results.some((result) => result.failures.length > 0))
      process.exitCode = 1;
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error('Framework compatibility check failed. ' + sanitizeConsole(error.message));
    if (error.cause?.code) console.error('Process error: ' + sanitizeConsole(error.cause.code));
    process.exitCode = 1;
  });
}
