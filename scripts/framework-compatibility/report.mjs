import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { commitSha, readCatalog, repositoryName } from './catalog.mjs';
import { categories } from './triage.mjs';

const runIdentity = /^[1-9][0-9]{0,20}$/u;
const runNumberMarker = /^<!-- depvitals-framework-run-number ([1-9][0-9]{0,20}) -->$/u;

const fixedChecks = new Map([
  ['analysis-error', ['reviewed-pin', 'upstream']],
  ['pinned-regression', ['diagnostics', 'complete-report']],
  ['performance', ['repeated-scan']],
]);

const descriptions = new Map([
  [
    'false-positive',
    'A reviewed source or configuration witness remains present and the scan reports the wrong dependency finding.',
  ],
  [
    'false-negative',
    'A reviewed dependency finding or direct source witness is missing from the scan.',
  ],
  [
    'lost-configuration',
    'A reviewed configuration witness remains present and the scan lost its expected evidence.',
  ],
  [
    'analysis-error',
    'The scan failed or its output did not satisfy the installed report contract.',
  ],
  [
    'performance',
    'Three alternating measurements exceeded the reviewed scan budget after adjusting for source-file growth.',
  ],
  [
    'pinned-regression',
    'The default-branch DepVitals build disagrees with the reviewed snapshot expectation.',
  ],
]);

export function groupAlerts(payload, projects) {
  if (!Array.isArray(payload) || payload.length > 800)
    throw new Error('Invalid upstream alert artifact.');
  const catalog = new Map(projects.map((project) => [project.id, project]));
  const grouped = new Map();
  for (const row of payload) {
    const project = catalog.get(row?.project);
    if (
      !project ||
      !categories.includes(row.category) ||
      Object.keys(row).sort().join(' ') !== 'category check project reviewed upstream' ||
      row.reviewed !== project.commit ||
      !(
        row.upstream === null ||
        (typeof row.upstream === 'string' && commitSha.test(row.upstream))
      ) ||
      !(
        fixedChecks.get(row.category)?.includes(row.check) ||
        (!['analysis-error', 'performance'].includes(row.category) &&
          project.checks.some(({ id }) => id === row.check))
      )
    ) {
      throw new Error('Upstream alert does not match the trusted project and category allowlist.');
    }
    const key = project.id + '/' + row.category;
    let group = grouped.get(key);
    if (!group) {
      group = { project, category: row.category, upstream: row.upstream, checks: new Set() };
      grouped.set(key, group);
    }
    if (group.upstream !== row.upstream) throw new Error('Conflicting upstream alert identities.');
    group.checks.add(row.check);
  }
  return [...grouped.values()];
}

function isStale(body, evidenceLink, runId, runNumber) {
  const lines = body.split(/\r?\n/u);
  const prefix = evidenceLink.toLowerCase();
  const previousRunId = lines
    .find((line) => line.toLowerCase().startsWith(prefix))
    ?.slice(evidenceLink.length);
  if (!runIdentity.test(previousRunId)) return false;
  const previousRunNumber = lines[1]?.match(runNumberMarker)?.[1];
  return previousRunNumber && runNumber
    ? BigInt(previousRunNumber) > BigInt(runNumber)
    : BigInt(previousRunId) > BigInt(runId);
}

export async function publishAlerts(groups, { repository, runId, runNumber, api, dryRun }) {
  if (
    !repositoryName.test(repository) ||
    !runIdentity.test(runId) ||
    (runNumber !== undefined && !runIdentity.test(runNumber))
  ) {
    throw new Error('Invalid GitHub Actions run identity.');
  }
  if (groups.length === 0) return [];
  const previous = api ? await api.list() : [];
  const actions = [];
  const evidenceLink =
    '- Evidence, scan commands and timings https://github.com/' + repository + '/actions/runs/';
  for (const { project, category, upstream, checks } of groups) {
    const title = 'Framework compatibility ' + project.id + ' / ' + category;
    const marker = '<!-- depvitals-framework-compatibility ' + project.id + '/' + category + ' -->';
    const body = [
      marker,
      ...(runNumber === undefined
        ? []
        : ['<!-- depvitals-framework-run-number ' + runNumber + ' -->']),
      descriptions.get(category),
      '',
      '- Upstream repository https://github.com/' + project.repository,
      '- Reviewed SHA `' + project.commit + '`',
      '- Upstream SHA ' + (upstream === null ? 'unavailable' : '`' + upstream + '`'),
      '- Affected checks ' +
        [...checks]
          .sort()
          .map((check) => '`' + check + '`')
          .join(', '),
      ...project.checks
        .filter(({ id }) => checks.has(id))
        .map(
          ({ id, package: name, status, witness }) =>
            '  - `' +
            id +
            '` reviews `' +
            name +
            '` as `' +
            status +
            '` using `' +
            witness.file +
            '`.',
        ),
      evidenceLink + runId,
      '',
      'Review the run evidence to confirm the issue before treating it as a release regression.',
    ].join('\n');
    const existing = previous.find(
      (issue) =>
        !issue.pull_request &&
        issue.user?.login === 'github-actions[bot]' &&
        issue.title === title &&
        issue.body?.startsWith(marker + '\n') &&
        Number.isSafeInteger(issue.number) &&
        issue.number > 0,
    );
    const action = !existing
      ? 'create'
      : isStale(existing.body, evidenceLink, runId, runNumber)
        ? 'stale'
        : existing.body === body && existing.state === 'open'
          ? 'unchanged'
          : 'update';
    if (!dryRun && action === 'create') {
      await api.create({ title, body });
    } else if (!dryRun && action === 'update') {
      await api.update(existing.number, { title, body, state: 'open' });
    }
    actions.push({ action, project: project.id, category });
  }
  return actions;
}

function githubApi(repository, token) {
  const base = 'https://api.github.com/repos/' + repository + '/issues';
  const request = async (method, suffix, data) => {
    const result = await fetch(base + suffix, {
      method,
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    if (!result.ok)
      throw new Error('GitHub issue API request failed with HTTP ' + result.status + '.');
    return result.json();
  };
  return {
    async list() {
      const issues = [];
      for (let page = 1; page <= 20; page++) {
        const batch = await request(
          'GET',
          '?state=all&creator=github-actions%5Bbot%5D&per_page=100&page=' + page,
        );
        if (!Array.isArray(batch)) throw new Error('Unexpected GitHub issue list.');
        issues.push(...batch);
        if (batch.length < 100) return issues;
      }
      throw new Error('GitHub issue pagination limit reached.');
    },
    create: (data) => request('POST', '', data),
    update: (number, data) => request('PATCH', '/' + number, data),
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      alerts: { type: 'string' },
      catalog: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  const repository = process.env.GITHUB_REPOSITORY;
  const runId = process.env.GITHUB_RUN_ID;
  const token = process.env.GH_TOKEN;
  if (!values.alerts || !repository || !runId || (!values['dry-run'] && !token)) {
    throw new Error('Expected an alert artifact and GitHub Actions run identity.');
  }
  const bytes = readFileSync(values.alerts);
  if (bytes.length > 256 * 1024) throw new Error('Alert artifact exceeds its size limit.');
  const groups = groupAlerts(JSON.parse(bytes.toString('utf8')), readCatalog(values.catalog));
  const actions = await publishAlerts(groups, {
    repository,
    runId,
    runNumber: process.env.GITHUB_RUN_NUMBER,
    api: token ? githubApi(repository, token) : undefined,
    dryRun: values['dry-run'],
  });
  for (const { action, project, category } of actions) {
    console.log((values['dry-run'] ? 'Dry run ' : '') + action + ' ' + project + '/' + category);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
