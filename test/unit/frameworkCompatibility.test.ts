import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Check = {
  id: string;
  package: string;
  status: string;
  witness: { file: string; contains: string };
  witnesses?: { file: string; contains: string }[];
  evidence?: Record<string, unknown>;
  forbidEvidence?: Record<string, unknown>;
};
type CatalogProject = {
  id: string;
  repository: string;
  framework: string;
  coverage: string;
  root: string;
  commit: string;
  archiveSha256: string;
  reportSha256: string;
  modes: string[];
  checks: Check[];
  diagnostics: Diagnostics;
  lockfiles: { path: string; sha256: string }[];
};
type Diagnostics = {
  sourceFilesScanned: number;
  nestedPackageSourceFiles: number;
  notices: unknown[];
};
type FindingNames = {
  unusedDependencies: string[];
  unusedDevDependencies: string[];
  missingDependencies: string[];
};
type Report = {
  tool: { version: string };
  project: { root: string };
  packages: { name: string; status: string; evidence: Record<string, unknown>[] }[];
  diagnostics: Diagnostics;
  findings: FindingNames;
  scope: { ignorePaths: string[]; excludedDirectories: string[]; sourceExtensions: string[] };
};
type Snapshot = {
  commit: string;
  state: string;
  report?: Report;
  timingsMs: number[];
  frameworkVersions: Record<string, string>;
  declared: Record<string, boolean>;
  witnesses: Record<
    string,
    {
      present: boolean;
      files: { file: string; present: boolean; sha256: string }[];
    }
  >;
};
type SourceChanged = (evidence: Record<string, unknown>) => boolean;
type Failure = { check: string };
type Alert = { category: string; check: string };
type Comparison = {
  alerts: Alert[];
  changes: { kind: string; check: string }[];
  addedFindings?: FindingNames;
};
type AlertRow = Alert & { project: string; reviewed: string; upstream: string | null };
type AlertGroup = {
  project: CatalogProject;
  category: string;
  upstream: string | null;
  checks: Set<string>;
};
type IssueBody = { title: string; body: string; state?: string };
type Issue = IssueBody & { number: number; user: { login: string } };

const tooling = new URL('../../scripts/framework-compatibility/', import.meta.url);
const { validateCatalog } = (await import(new URL('catalog.mjs', tooling).href)) as {
  validateCatalog: (data: unknown) => CatalogProject[];
};
const { compareUpstream, pinnedFailures, reviewedReportDigest } = (await import(
  new URL('triage.mjs', tooling).href
)) as {
  reviewedReportDigest: (report: Report) => string;
  pinnedFailures: (project: CatalogProject, snapshot: Snapshot) => Failure[];
  compareUpstream: (
    project: CatalogProject,
    pin: Snapshot,
    upstream: Snapshot,
    failures: Failure[],
    sourceChanged?: SourceChanged,
  ) => Comparison;
};
const { groupAlerts, publishAlerts } = (await import(new URL('report.mjs', tooling).href)) as {
  groupAlerts: (payload: unknown, projects: CatalogProject[]) => AlertGroup[];
  publishAlerts: (
    groups: AlertGroup[],
    options: {
      repository: string;
      runId: string;
      runNumber?: string;
      dryRun: boolean;
      api: {
        list: () => Promise<Issue[]>;
        create: (body: IssueBody) => Promise<void>;
        update: (number: number, body: IssueBody) => Promise<void>;
      };
    },
  ) => Promise<{ action: string; project: string; category: string }[]>;
};
type ScanTarget = { state: string; commit: string };
const { scanSnapshots, serializeEvidence } = (await import(new URL('run.mjs', tooling).href)) as {
  scanSnapshots: (
    pin: ScanTarget,
    upstream: ScanTarget | undefined,
    scanSnapshot: (snapshot: ScanTarget) => void,
  ) => void;
  serializeEvidence: (data: unknown) => string;
};
const { obtainSnapshot, resolveHead } = (await import(new URL('snapshot.mjs', tooling).href)) as {
  obtainSnapshot: (options: {
    project: CatalogProject;
    commit: string;
    cache: string;
    directory: string;
    offline?: boolean;
    fetcher?: typeof fetch;
  }) => Promise<{ tree: string; digest: string }>;
  resolveHead: (repository: string, fetcher: typeof fetch) => Promise<string>;
};
type Installation = {
  consumer: string;
  cli: string;
  version: string;
  verifier: string;
  env: object;
};
const { compareSourceInputs, findWitness, installConsumer, scan } = (await import(
  new URL('scan.mjs', tooling).href
)) as {
  compareSourceInputs: (pin: string, upstream: string) => SourceChanged;
  findWitness: (root: string, check: Check) => Snapshot['witnesses'][string];
  installConsumer: (workspace: string) => Installation;
  scan: (
    installation: Installation,
    root: string,
    scratch: string,
  ) => {
    report?: Report;
    channels: { status: number; stderrBytes: number };
    error?: string;
    detail?: string;
  };
};

const positive: Check = {
  id: 'reviewed-use',
  package: 'reviewed-dep',
  status: 'used',
  witness: { file: 'index.js', contains: "import 'reviewed-dep'" },
  evidence: { kind: 'source', file: 'index.js', specifier: 'reviewed-dep' },
};
const negative: Check = {
  id: 'reviewed-unused',
  package: 'unused-dep',
  status: 'unused',
  witness: { file: 'package.json', contains: '"unused-dep":' },
};
const diagnostics: Diagnostics = {
  sourceFilesScanned: 1,
  nestedPackageSourceFiles: 0,
  notices: [],
};
const report: Report = {
  tool: { version: '1.0.0' },
  project: { root: '/local/snapshot' },
  packages: [
    { name: positive.package, status: positive.status, evidence: [positive.evidence ?? {}] },
    { name: negative.package, status: negative.status, evidence: [] },
  ],
  scope: { ignorePaths: [], excludedDirectories: [], sourceExtensions: ['.js'] },
  diagnostics,
  findings: {
    unusedDependencies: ['unused-dep'],
    unusedDevDependencies: [],
    missingDependencies: [],
  },
};
const digest = (value: Buffer): string => createHash('sha256').update(value).digest('hex');
const catalog: CatalogProject[] = [
  ['react-vite', 'split-typescript'],
  ['react-vite', 'alternate-jsx'],
  ['next', 'app-router'],
  ['next', 'pages-router'],
  ['angular', 'standalone'],
  ['angular', 'ngmodule'],
  ['vue', 'auto-import'],
  ['vue', 'sfc-typescript'],
].map(([framework = '', coverage = ''], index) => ({
  id: 'project-' + String(index),
  repository: 'example/app-' + String(index),
  framework,
  coverage,
  root: '.',
  commit: String(index).repeat(40),
  archiveSha256: String(index).repeat(64),
  reportSha256: reviewedReportDigest(report),
  lockfiles: [{ path: 'package-lock.json', sha256: 'a'.repeat(64) }],
  modes: ['off'],
  checks: [positive, negative],
  diagnostics,
}));
const firstProject = catalog[0];
if (!firstProject) {
  throw new Error('Fixture project is missing.');
}
const project: CatalogProject = firstProject;
const sourceWitness = {
  present: true,
  files: [{ file: 'index.js', present: true, sha256: 'a'.repeat(64) }],
};
const manifestWitness = {
  present: true,
  files: [{ file: 'package.json', present: true, sha256: 'b'.repeat(64) }],
};
const pinned: Snapshot = {
  commit: project.commit,
  state: 'complete',
  report,
  timingsMs: [100, 120, 110],
  frameworkVersions: { react: '^19.0.0', vite: '^7.0.0' },
  declared: { 'reviewed-dep': true, 'unused-dep': true },
  witnesses: { 'reviewed-use': sourceWitness, 'reviewed-unused': manifestWitness },
};
const latest = 'a'.repeat(40);

describe('saved framework evidence', () => {
  it('escapes invisible characters without changing the decoded report or its digest', () => {
    const value = 'file\u001b\u0085\u202e\u2028\u2029\u{e0001}\n.js';
    const observed = {
      ...report,
      findings: {
        ...report.findings,
        missingDependencies: [value],
      },
      scope: { ...report.scope, ignorePaths: [value, '\\u202e'] },
      extra: {
        ['key\u202e']: value,
        'key\\u{202e}': 'previous escape notation',
        'key\\u202e': 'JSON escape notation',
      },
    };
    const saved = serializeEvidence({ report: observed });
    expect(saved).toContain('{\n  "report": {\n');
    expect(saved).toContain('\\u0085\\u202e\\u2028\\u2029\\udb40\\udc01\\n');
    expect(saved.replaceAll('\n', '')).not.toMatch(/[\p{Cc}\p{Cf}\u2028\u2029]/u);
    const decoded = JSON.parse(saved) as { report: Report };
    expect(decoded.report).toEqual(observed);
    expect(reviewedReportDigest(decoded.report)).toBe(reviewedReportDigest(observed));
  });

  it('escapes controls in command errors printed to the console', () => {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('run.mjs', tooling)), '--invalid-\u202e\u001b'],
      { encoding: 'utf8' },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('--invalid-\\u{202e}\\u{1b}');
    expect(result.stderr).not.toContain('\u202e');
    expect(result.stderr).not.toContain('\u001b');
  });
});

describe('reviewed project coverage and report gate', () => {
  it('requires eight unique pinned repositories, complete pairs and positive and negative controls', () => {
    expect(validateCatalog({ projects: catalog })).toHaveLength(8);
    expect(() => validateCatalog({ projects: catalog.slice(0, 7) })).toThrow('eight reviewed');
    const clone = structuredClone(catalog);
    const second = clone[1];
    if (!second) {
      throw new Error('Fixture project is missing.');
    }
    clone[1] = { ...second, repository: project.repository.toUpperCase() };
    expect(() => validateCatalog({ projects: clone })).toThrow('identities must be unique');
    clone[1] = { ...second, coverage: project.coverage };
    expect(() => validateCatalog({ projects: clone })).toThrow('framework pair');
    clone[1] = { ...second, checks: [positive] };
    expect(() => validateCatalog({ projects: clone })).toThrow('Invalid reviewed project');
  });

  it('detects changes beyond sampled evidence and diagnostics while ignoring path and version', () => {
    expect(pinnedFailures(project, pinned)).toEqual([]);
    const altered = structuredClone(report);
    altered.tool.version = '1.1.0';
    altered.project.root = '/other/temporary/path';
    expect(pinnedFailures(project, { ...pinned, report: altered })).toEqual([]);
    altered.findings.missingDependencies.push('unreviewed-change');
    expect(pinnedFailures(project, { ...pinned, report: altered })).toContainEqual({
      check: 'complete-report',
    });
  });

  it('forbids framework credit at a specific origin for any command selector', () => {
    const check = {
      ...negative,
      forbidEvidence: { kind: 'framework', rule: 'next.runtime', origin: { file: 'index.js' } },
    };
    const reviewed = { ...project, checks: [positive, check] };
    expect(validateCatalog({ projects: [reviewed, ...catalog.slice(1)] })).toHaveLength(8);

    const seeded = structuredClone(report);
    const pkg = seeded.packages.find(({ name }) => name === negative.package);
    if (!pkg) {
      throw new Error('Fixture package is missing.');
    }
    pkg.evidence = [{ ...check.forbidEvidence, selector: 'next dev' }];
    const failure = pinnedFailures(reviewed, { ...pinned, report: seeded }).find(
      ({ check }) => check === 'reviewed-unused',
    );
    expect(failure).toMatchObject({ forbiddenEvidence: true });
  });

  it('blocks loss of reviewed evidence and missing witnesses at the pin', () => {
    const seeded = structuredClone(report);
    const pkg = seeded.packages.find(({ name }) => name === positive.package);
    if (!pkg) throw new Error('Fixture package is missing.');
    pkg.evidence = [];
    expect(
      pinnedFailures(project, { ...pinned, report: seeded }).map(({ check }) => check),
    ).toEqual(['reviewed-use', 'complete-report']);
    const witnesses = { ...pinned.witnesses, 'reviewed-use': { ...sourceWitness, present: false } };
    expect(pinnedFailures(project, { ...pinned, witnesses }).map(({ check }) => check)).toEqual([
      'reviewed-use',
    ]);
  });
});

describe('upstream comparison and reporting', () => {
  it('records new findings without alerting and distinguishes absent or removed proof', () => {
    const legitimate = structuredClone(report);
    legitimate.findings.missingDependencies.push('new-upstream-dependency');
    const upstream = { ...pinned, commit: latest, report: legitimate };
    expect(compareUpstream(project, pinned, upstream, [])).toMatchObject({
      alerts: [],
      addedFindings: { missingDependencies: ['new-upstream-dependency'] },
    });

    const pkg = legitimate.packages.find(({ name }) => name === positive.package);
    if (!pkg) throw new Error('Fixture package is missing.');
    pkg.status = 'unused';
    pkg.evidence = [];
    expect(compareUpstream(project, pinned, upstream, []).alerts).toEqual([
      { category: 'false-positive', check: 'reviewed-use' },
    ]);
    const changed = {
      ...upstream,
      witnesses: { ...pinned.witnesses, 'reviewed-use': { ...sourceWitness, present: false } },
    };
    expect(compareUpstream(project, pinned, changed, [])).toMatchObject({
      alerts: [],
      changes: [{ kind: 'upstream-input-changed', check: 'reviewed-use' }],
    });
    const commentedWitness = {
      present: true,
      files: [{ file: 'index.js', present: true, sha256: 'c'.repeat(64) }],
    };
    expect(
      compareUpstream(
        project,
        pinned,
        {
          ...upstream,
          witnesses: { ...pinned.witnesses, 'reviewed-use': commentedWitness },
        },
        [],
      ),
    ).toMatchObject({
      alerts: [],
      changes: [{ kind: 'upstream-input-changed', check: 'reviewed-use' }],
    });
    const unfinished: Snapshot = { ...upstream };
    delete unfinished.report;
    expect(compareUpstream(project, pinned, { ...unfinished, state: 'missing-input' }, [])).toEqual(
      {
        alerts: [],
        changes: [{ kind: 'upstream-change', check: 'upstream' }],
      },
    );
    expect(compareUpstream(project, pinned, { ...unfinished, state: 'incomplete' }, [])).toEqual({
      alerts: [],
      changes: [{ kind: 'incomplete', check: 'upstream' }],
    });
  });

  it('flags a reviewed unused dependency incorrectly reported as used on unchanged inputs', () => {
    const upstreamReport = structuredClone(report);
    const pkg = upstreamReport.packages.find(({ name }) => name === negative.package);
    if (!pkg) throw new Error('Fixture package is missing.');
    pkg.status = 'used';
    upstreamReport.findings.unusedDependencies = [];
    const upstream = { ...pinned, commit: latest, report: upstreamReport };
    expect(compareUpstream(project, pinned, upstream, [])).toEqual({
      alerts: [{ category: 'false-negative', check: 'reviewed-unused' }],
      changes: [],
    });

    const changed = {
      ...upstream,
      witnesses: {
        ...upstream.witnesses,
        'reviewed-unused': { ...manifestWitness, present: false },
      },
    };
    expect(compareUpstream(project, pinned, changed, [])).toEqual({
      alerts: [],
      changes: [{ kind: 'upstream-input-changed', check: 'reviewed-unused' }],
    });
  });

  it('keeps unsupported, unrelated and out-of-scope evidence alertable', () => {
    const upstreamReport = structuredClone(report);
    const pkg = upstreamReport.packages.find(({ name }) => name === negative.package);
    if (!pkg) throw new Error('Fixture package is missing.');
    pkg.status = 'used';
    upstreamReport.findings.unusedDependencies = [];
    const upstream = { ...pinned, commit: latest, report: upstreamReport };
    const source = {
      kind: 'source',
      reference: 'import',
      file: 'new.js',
      specifier: negative.package,
    };
    const sourceChanged = vi.fn<SourceChanged>().mockReturnValue(true);
    for (const evidence of [
      { kind: 'script', file: 'package.json' },
      { ...source, specifier: negative.package + '-other/client' },
      { ...source, file: 'node_modules/new.js' },
      { ...source, file: 'ignored/new.js' },
    ]) {
      upstreamReport.scope.ignorePaths = ['ignored'];
      upstreamReport.scope.excludedDirectories = ['node_modules'];
      pkg.evidence = [evidence];
      expect(compareUpstream(project, pinned, upstream, [], sourceChanged)).toEqual({
        alerts: [{ category: 'false-negative', check: negative.id }],
        changes: [],
      });
    }
    expect(sourceChanged).not.toHaveBeenCalled();
  });

  it.each(['unused', 'missing'])(
    'flags a used dependency reported as %s even when forbidden evidence is also present',
    (status) => {
      const forbidEvidence = { kind: 'framework', rule: 'react.runtime' };
      const reviewed = { ...project, checks: [{ ...positive, forbidEvidence }, negative] };
      const upstreamReport = structuredClone(report);
      const pkg = upstreamReport.packages.find(({ name }) => name === positive.package);
      if (!pkg) throw new Error('Fixture package is missing.');
      pkg.status = status;
      pkg.evidence = [forbidEvidence];
      const upstream = { ...pinned, commit: latest, report: upstreamReport };
      expect(compareUpstream(reviewed, pinned, upstream, []).alerts).toEqual([
        { category: 'false-positive', check: 'reviewed-use' },
      ]);
      pkg.status = 'used';
      expect(compareUpstream(reviewed, pinned, upstream, []).alerts).toEqual([
        { category: 'false-negative', check: 'reviewed-use' },
      ]);
    },
  );

  it('records changed framework versions as changed inputs and keeps scan errors alertable', () => {
    const upstreamReport = structuredClone(report);
    const pkg = upstreamReport.packages.find(({ name }) => name === positive.package);
    if (!pkg) throw new Error('Fixture package is missing.');
    pkg.status = 'unused';
    pkg.evidence = [];
    const upstream = {
      ...pinned,
      commit: latest,
      report: upstreamReport,
      frameworkVersions: { vite: '^7.0.0', react: '^19.0.0' },
    };
    expect(compareUpstream(project, pinned, upstream, []).alerts).toEqual([
      { category: 'false-positive', check: 'reviewed-use' },
    ]);
    for (const frameworkVersions of [
      { ...pinned.frameworkVersions, react: '^20.0.0' },
      { ...pinned.frameworkVersions, typescript: '^6.0.0' },
      { vite: '^7.0.0' },
    ]) {
      expect(compareUpstream(project, pinned, { ...upstream, frameworkVersions }, [])).toEqual({
        alerts: [],
        changes: [{ kind: 'upstream-input-changed', check: 'reviewed-use' }],
      });
    }
    const failed: Snapshot = { ...upstream, state: 'analysis-error', frameworkVersions: {} };
    delete failed.report;
    expect(compareUpstream(project, pinned, failed, []).alerts).toEqual([
      { category: 'analysis-error', check: 'upstream' },
    ]);
  });

  it('alternates scan calls and scans a shared pin only once', () => {
    const pin = { state: 'ready', commit: pinned.commit };
    const upstream = { state: 'ready', commit: latest };
    const scanSnapshot = vi.fn<(snapshot: ScanTarget) => void>();
    scanSnapshots(pin, upstream, scanSnapshot);
    expect(scanSnapshot.mock.calls.flat()).toEqual([pin, upstream, pin, upstream, pin, upstream]);

    scanSnapshot.mockClear();
    scanSnapshots(pin, pin, scanSnapshot);
    expect(scanSnapshot.mock.calls.flat()).toEqual([pin]);

    scanSnapshot.mockClear();
    scanSnapshots(pin, undefined, scanSnapshot);
    expect(scanSnapshot.mock.calls.flat()).toEqual([pin]);
  });

  it('alerts only on repeatable timing regressions beyond source growth', () => {
    const upstream = { ...pinned, commit: latest, timingsMs: [720, 680, 740] };
    expect(compareUpstream(project, pinned, upstream, []).alerts).toContainEqual({
      category: 'performance',
      check: 'repeated-scan',
    });
    expect(
      compareUpstream(project, pinned, { ...upstream, timingsMs: [710, 190, 730] }, []).alerts,
    ).toEqual([]);
    const grown = structuredClone(report);
    grown.diagnostics.sourceFilesScanned = 8;
    expect(compareUpstream(project, pinned, { ...upstream, report: grown }, []).alerts).toEqual([]);
  });

  it('resolves one exact upstream commit and classifies unavailable repositories', async () => {
    const resolve = vi.fn<typeof fetch>().mockResolvedValue(new Response(latest));
    await expect(resolveHead(project.repository, resolve)).resolves.toBe(latest);
    expect(resolve).toHaveBeenCalledWith(
      'https://api.github.com/repos/example/app-0/commits/HEAD',
      expect.objectContaining({ redirect: 'error' }),
    );
    expect(resolve).toHaveBeenCalledTimes(1);
    const unavailable = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 404 }));
    await expect(resolveHead(project.repository, unavailable)).rejects.toThrow(
      'commit unavailable',
    );
  });

  it('dry-runs, deduplicates repeated failures, and rejects references outside the allowlist', async () => {
    const alert: AlertRow = {
      project: project.id,
      reviewed: project.commit,
      upstream: latest,
      category: 'false-positive',
      check: 'reviewed-use',
    };
    const groups = groupAlerts([alert, alert], catalog);
    expect(groups).toHaveLength(1);
    const existing: Issue[] = [];
    const api = {
      list: vi.fn().mockImplementation(() => Promise.resolve(existing)),
      create: vi.fn().mockImplementation((issue: IssueBody) => {
        existing.push({
          ...issue,
          state: 'open',
          number: 5,
          user: { login: 'github-actions[bot]' },
        });
        return Promise.resolve();
      }),
      update: vi
        .fn<(number: number, issue: IssueBody) => Promise<void>>()
        .mockResolvedValue(undefined),
    };
    const options = { api, repository: 'example/depvitals', runId: '123', dryRun: true };
    await expect(publishAlerts(groups, options)).resolves.toMatchObject([{ action: 'create' }]);
    expect(api.create).not.toHaveBeenCalled();
    await expect(publishAlerts(groups, { ...options, dryRun: false })).resolves.toMatchObject([
      { action: 'create' },
    ]);
    await expect(publishAlerts(groups, { ...options, dryRun: false })).resolves.toMatchObject([
      { action: 'unchanged' },
    ]);
    await expect(
      publishAlerts(groups, { ...options, dryRun: false, runId: '124' }),
    ).resolves.toMatchObject([{ action: 'update' }]);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.update).toHaveBeenCalledOnce();
    const [number, update] = api.update.mock.calls[0] ?? [];
    expect(number).toBe(5);
    expect(update?.body).toContain('/actions/runs/124');

    const saved = existing[0];
    if (!saved) throw new Error('Fixture issue is missing.');
    saved.body = saved.body.replace('/actions/runs/123', '/actions/runs/9007199254740993');
    saved.state = 'closed';
    api.update.mockClear();
    for (const dryRun of [true, false]) {
      await expect(
        publishAlerts(groups, { ...options, dryRun, runId: '9007199254740992' }),
      ).resolves.toMatchObject([{ action: 'stale' }]);
    }
    expect(api.update).not.toHaveBeenCalled();
    await expect(
      publishAlerts(groups, { ...options, dryRun: false, runId: '9007199254740994' }),
    ).resolves.toMatchObject([{ action: 'update' }]);
    expect(api.update).toHaveBeenCalledWith(5, expect.objectContaining({ state: 'open' }));

    saved.body = saved.body.replace('example/depvitals/actions', 'other/repository/actions');
    await expect(publishAlerts(groups, options)).resolves.toMatchObject([{ action: 'update' }]);
    expect(api.update).toHaveBeenCalledOnce();
    expect(() => groupAlerts([{ ...alert, project: 'foreign' }], catalog)).toThrow('allowlist');
    expect(() => groupAlerts([{ ...alert, check: '@everyone' }], catalog)).toThrow('allowlist');
    expect(() => groupAlerts([{ ...alert, category: 'arbitrary' }], catalog)).toThrow('allowlist');
  });
  it('uses the workflow run number for issue updates when both runs have one', async () => {
    const existing: Issue[] = [];
    const api = {
      list: () => Promise.resolve(existing),
      create: (issue: IssueBody) => {
        existing.push({
          ...issue,
          state: 'open',
          number: 5,
          user: { login: 'github-actions[bot]' },
        });
        return Promise.resolve();
      },
      update: vi
        .fn<(number: number, issue: IssueBody) => Promise<void>>()
        .mockResolvedValue(undefined),
    };
    const groups = [
      { project, upstream: latest, category: 'false-positive', checks: new Set([positive.id]) },
    ];
    const options = {
      api,
      repository: 'example/depvitals',
      runId: '500',
      runNumber: '12',
      dryRun: false,
    };
    await expect(publishAlerts(groups, options)).resolves.toMatchObject([{ action: 'create' }]);
    expect(existing[0]?.body).toContain('<!-- depvitals-framework-run-number 12 -->');
    await expect(publishAlerts(groups, options)).resolves.toMatchObject([{ action: 'unchanged' }]);
    await expect(
      publishAlerts(groups, { ...options, runId: '600', runNumber: '11' }),
    ).resolves.toMatchObject([{ action: 'stale' }]);
    expect(api.update).not.toHaveBeenCalled();
    await expect(
      publishAlerts(groups, { ...options, runId: '400', runNumber: '13' }),
    ).resolves.toMatchObject([{ action: 'update' }]);
    expect(api.update.mock.calls[0]?.[1].body).toContain('/actions/runs/400');
  });
});

describe.skipIf(process.platform !== 'linux')('framework execution and archive controls', () => {
  let scratch: string;
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'framework-control-'));
  });
  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  function makeArchive(
    name: string,
    kind: 'REGTYPE' | 'SYMTYPE' | 'FIFOTYPE' | 'LNKTYPE' = 'REGTYPE',
  ): Buffer {
    const filename = join(scratch, 'fixture.tar.gz');
    const result = spawnSync('python3', [
      '-I',
      '-c',
      [
        'import io, sys, tarfile',
        'with tarfile.open(sys.argv[1], "w:gz") as archive:',
        '    directory = tarfile.TarInfo("repo/")',
        '    directory.type = tarfile.DIRTYPE',
        '    archive.addfile(directory)',
        '    member = tarfile.TarInfo(sys.argv[2])',
        '    member.type = getattr(tarfile, sys.argv[3])',
        '    if member.isfile():',
        '        member.size = 4',
        '        archive.addfile(member, io.BytesIO(b"test"))',
        '    else:',
        '        member.linkname = "../target"',
        '        archive.addfile(member)',
      ].join('\n'),
      filename,
      name,
      kind,
    ]);
    expect(result.status).toBe(0);
    return readFileSync(filename);
  }

  it('bounds and hashes snapshots and extracts only regular files and directories', async () => {
    const cache = join(scratch, 'cache');
    mkdirSync(cache);
    const good = makeArchive('repo/index.js');
    const reviewed = { ...project, archiveSha256: digest(good) };
    const provider = vi.fn<typeof fetch>().mockResolvedValue(new Response(new Uint8Array(good)));
    const obtain = (
      name: string,
      entry: CatalogProject,
      offline = true,
    ): Promise<{ tree: string; digest: string }> => {
      const directory = join(scratch, name);
      mkdirSync(directory);
      return obtainSnapshot({
        project: entry,
        commit: project.commit,
        cache,
        directory,
        offline,
        fetcher: provider,
      });
    };
    await expect(obtain('unavailable', reviewed)).rejects.toThrow('absent from the offline cache');
    const result = await obtain('download', reviewed, false);
    expect(readFileSync(join(result.tree, 'index.js'), 'utf8')).toBe('test');
    await expect(obtain('cached', reviewed)).resolves.toMatchObject({
      digest: reviewed.archiveSha256,
    });
    expect(provider).toHaveBeenCalledTimes(1);
    writeFileSync(join(cache, reviewed.archiveSha256 + '.tar.gz'), 'corrupted');
    await expect(obtain('corrupt', reviewed)).rejects.toThrow('reviewed SHA-256');

    const traversal = makeArchive('repo/../../escape.js');
    const bad = { ...project, archiveSha256: digest(traversal) };
    writeFileSync(join(cache, bad.archiveSha256 + '.tar.gz'), traversal);
    await expect(obtain('traversal', bad)).rejects.toThrow('extraction rejected');
    expect(existsSync(join(scratch, 'escape.js'))).toBe(false);

    const symlink = makeArchive('repo/link', 'SYMTYPE');
    const linked = { ...project, archiveSha256: digest(symlink) };
    writeFileSync(join(cache, linked.archiveSha256 + '.tar.gz'), symlink);
    const unpacked = await obtain('symlink', linked);
    const marker = join(unpacked.tree, 'link');
    expect(lstatSync(marker).isSymbolicLink()).toBe(true);
    expect(readlinkSync(marker)).toBe(join(scratch, 'symlink', 'unavailable-link-target'));
    expect(existsSync(marker)).toBe(false);

    const hardlink = makeArchive('repo/hardlink', 'LNKTYPE');
    const hardlinked = { ...project, archiveSha256: digest(hardlink) };
    writeFileSync(join(cache, hardlinked.archiveSha256 + '.tar.gz'), hardlink);
    await expect(obtain('hardlink', hardlinked)).rejects.toThrow('extraction rejected');

    const fifo = makeArchive('repo/pipe', 'FIFOTYPE');
    const special = { ...project, archiveSha256: digest(fifo) };
    writeFileSync(join(cache, special.archiveSha256 + '.tar.gz'), fifo);
    await expect(obtain('special', special)).rejects.toThrow('extraction rejected');

    provider.mockResolvedValueOnce(
      new Response('large', {
        headers: { 'content-length': String(256 * 1024 * 1024 + 1) },
      }),
    );
    const large = { ...project, archiveSha256: digest(Buffer.from('large')) };
    await expect(obtain('large', large, false)).rejects.toThrow('download unavailable or exceeded');
  });

  it('attributes new Next application imports to upstream and keeps forbidden proof alertable', () => {
    const before = join(scratch, 'pin');
    const after = join(scratch, 'upstream');
    const checked: Check = {
      id: 'handler-is-not-ui',
      package: 'react-dom',
      status: 'unused',
      witness: { file: 'src/app/route.ts', contains: 'export function GET(' },
      witnesses: [{ file: 'package.json', contains: '"react-dom":' }],
      forbidEvidence: {
        kind: 'framework',
        rule: 'next.runtime',
        origin: { file: 'src/app/route.ts' },
      },
    };
    const existingFile = 'src/app/client.tsx';
    const newFile = 'src/app/hydrate.tsx';
    const original = "// import { createRoot } from 'react-dom/client';\nexport {};\n";
    const plain = "'use client';\nimport { createRoot } from 'react-dom/client';\n";
    const decoys = [
      "// import 'react-dom/client';",
      "/* import 'react-dom/client'; */",
      `const text = "import 'react-dom/client';";`,
      "const path = 'react-dom/client';",
    ];
    // Preserve the BOM and supplementary character in the source offset.
    const escaped =
      '\uFEFF// 📦\n' + decoys.join('\n') + '\n' + String.raw`import 'react-dom\/client';`;
    const manifest = JSON.stringify({
      name: 'framework-next',
      dependencies: { next: '16.2.4', react: '19.2.5', 'react-dom': '19.2.5' },
    });

    for (const root of [before, after]) {
      mkdirSync(join(root, 'src/app'), { recursive: true });
      writeFileSync(join(root, 'package.json'), manifest);
      writeFileSync(
        join(root, checked.witness.file),
        "export function GET() { return new Response('ok'); }\n",
      );
      writeFileSync(join(root, existingFile), original);
    }

    const installation = installConsumer(scratch);
    function snapshot(root: string, commit: string): Snapshot & { report: Report } {
      const observed = scan(installation, root, root);
      expect(observed.channels).toMatchObject({ stderrBytes: 0 });
      if (!observed.report) throw new Error(observed.detail ?? observed.error ?? 'Missing report.');
      return {
        ...pinned,
        commit,
        report: observed.report,
        frameworkVersions: { next: '16.2.4', react: '19.2.5', 'react-dom': '19.2.5' },
        declared: { [checked.package]: true },
        witnesses: { [checked.id]: findWitness(root, checked) },
      };
    }

    const pin = snapshot(before, project.commit);
    const reviewed = {
      ...project,
      checks: [checked],
      diagnostics: pin.report.diagnostics,
      reportSha256: reviewedReportDigest(pin.report),
    };
    expect(pinnedFailures(reviewed, pin)).toEqual([]);
    const change = { kind: 'upstream-input-changed', check: checked.id };
    const alert = { category: 'false-negative', check: checked.id };

    for (const [file, added] of [
      [newFile, plain],
      [existingFile, escaped],
    ] as const) {
      writeFileSync(join(after, file), added);
      const upstream = snapshot(after, latest);
      const pkg = upstream.report.packages.find(({ name }) => name === checked.package);
      if (!pkg) throw new Error('Fixture package is missing.');
      expect(pkg).toMatchObject({
        status: 'used',
        evidence: [
          {
            kind: 'source',
            file,
            reference: 'import',
            specifier: 'react-dom/client',
            position: { offset: added.lastIndexOf("'react-dom") },
          },
        ],
      });
      const compare = (): Comparison =>
        compareUpstream(reviewed, pin, upstream, [], compareSourceInputs(before, after));

      const result = compare();
      expect(result.alerts).toEqual([]);
      expect(result.changes).toContainEqual(change);
      if (checked.forbidEvidence === undefined)
        throw new Error('Missing forbidden evidence fixture.');
      pkg.evidence.push(checked.forbidEvidence);
      expect(compare().alerts).toEqual([alert]);
      pkg.evidence.pop();

      if (file === existingFile) {
        const realEvidence = pkg.evidence;
        for (const decoy of decoys) {
          // Simulate the scanner crediting the decoy while a real import of the same package exists.
          const offset = added.indexOf(decoy) + decoy.indexOf("'react-dom");
          pkg.evidence = realEvidence.map((item) => ({
            ...item,
            position: {
              offset,
              line: 2 + decoys.indexOf(decoy),
              column: 1 + decoy.indexOf("'react-dom"),
            },
          }));
          const forged = compare();
          expect(forged.alerts).toEqual([alert]);
          expect(forged.changes).not.toContainEqual(change);
        }
        pkg.evidence = realEvidence;
      }

      // A source file already present with identical bytes provides no proof of an input change.
      writeFileSync(join(before, file), added);
      expect(compare().alerts).toEqual([alert]);
      rmSync(join(before, file));
      rmSync(join(after, file));
    }

    expect(readFileSync(join(after, 'package.json'), 'utf8')).toBe(manifest);
    expect(existsSync(join(after, 'node_modules'))).toBe(false);
  }, 20_000);

  it('requires bounded, local source syntax at the reported offset', () => {
    const before = join(scratch, 'pin');
    const after = join(scratch, 'upstream');
    mkdirSync(before);
    mkdirSync(after);
    const evidence = {
      file: 'index.js',
      reference: 'import',
      specifier: 'react-dom/client',
      position: { offset: 7 },
    };
    const source = "import 'react-dom/client';\n";
    const compare = (item = evidence): boolean => compareSourceInputs(before, after)(item);

    writeFileSync(join(after, evidence.file), source);
    expect(compare()).toBe(true);
    expect(compare({ ...evidence, position: { offset: 8 } })).toBe(false);
    expect(compare({ ...evidence, reference: 'export-from' })).toBe(false);
    expect(compare({ ...evidence, specifier: 'react-dom/server' })).toBe(false);
    expect(compare({ ...evidence, file: '../index.js' })).toBe(false);
    writeFileSync(join(after, evidence.file), source + 'const malformed = ;\n');
    expect(compare()).toBe(false);
    writeFileSync(
      join(after, evidence.file),
      Buffer.concat([Buffer.from(source), Buffer.from([255])]),
    );
    expect(compare()).toBe(false);
    writeFileSync(join(after, evidence.file), source + ' '.repeat(2 * 1024 * 1024));
    expect(compare()).toBe(false);

    rmSync(join(after, evidence.file));
    const outside = join(scratch, 'outside.js');
    writeFileSync(outside, source);
    symlinkSync(outside, join(after, evidence.file));
    expect(compare()).toBe(false);
    rmSync(join(after, evidence.file));

    writeFileSync(join(after, evidence.file), source);
    symlinkSync(outside, join(before, evidence.file));
    expect(compare()).toBe(false);
  });

  it.each([
    ['index.mjs', "export { createRoot } from 'react-dom/client';", 'export-from', true],
    ['index.js', "import('react-dom/client', { with: { type: 'json' } });", 'dynamic-import', true],
    ['index.cjs', "require(/* arg */ 'react-dom/client',);", 'require', true],
    [
      'index.cjs',
      "function load(require) { return require('react-dom/client'); }",
      'require',
      false,
    ],
    ['index.cjs', "loader.require('react-dom/client');", 'require', false],
    ['index.cts', "import root = require('react-dom/client');", 'require', true],
    ['index.ts', "type Root = import('react-dom/client').Root;", 'dynamic-import', true],
    ['index.js', "/** @type {import('react-dom/client').Root} */\nlet root;", 'jsdoc-import', true],
    ['index.js', "/** Example: import('react-dom/client') */\nlet root;", 'jsdoc-import', false],
    ['index.jsx', "const view = <div>import 'react-dom/client';</div>;", 'import', false],
    ['index.vue', "<script setup lang='ts'>import 'react-dom/client';</script>", 'import', true],
    ['index.vue', "<script src='react-dom/client'></script>", 'vue-script-src', true],
    ['index.vue', "<template>import 'react-dom/client';</template>", 'import', false],
  ])('verifies %s reference in %s', (file, source, reference, verified) => {
    const before = join(scratch, 'pin');
    const after = join(scratch, 'upstream');
    mkdirSync(before);
    mkdirSync(after);
    writeFileSync(join(after, file), source);
    expect(
      compareSourceInputs(
        before,
        after,
      )({
        file,
        reference,
        specifier: 'react-dom/client',
        position: { offset: source.indexOf("'react-dom") },
      }),
    ).toBe(verified);
  });

  it.each([
    [
      'index.ts',
      "declare module 'local' { import type { Root } from 'react-dom/client'; export type Local = Root; }",
      'import',
      true,
    ],
    [
      'index.d.ts',
      "module 'local' { export type { Root } from 'react-dom/client'; }",
      'export-from',
      true,
    ],
    [
      'index.d.mts',
      "declare module 'local' { export * from 'react-dom/client'; }",
      'export-from',
      true,
    ],
    ['index.d.cts', "module 'local' { import 'react-dom/client'; }", 'import', true],
    ['index.ts', "declare module './local' { import 'react-dom/client'; }", 'import', false],
    [
      'index.d.ts',
      "export {}; declare module 'local' { export * from 'react-dom/client'; }",
      'export-from',
      false,
    ],
    [
      'index.ts',
      "declare module 'local' { namespace Nested { import 'react-dom/client'; } }",
      'import',
      false,
    ],
    ['index.ts', "module 'local' { import 'react-dom/client'; }", 'import', false],
    [
      'index.ts',
      "export {}; declare module 'local' { import 'react-dom/client'; }",
      'import',
      false,
    ],
    [
      'index.ts',
      "declare namespace Local { module 'local' { import 'react-dom/client'; } }",
      'import',
      false,
    ],
    ['index.ts', "function local() { import 'react-dom/client'; }", 'import', false],
    ['index.ts', "{ export * from 'react-dom/client'; }", 'export-from', false],
    ['index.js', "declare module 'local' { import 'react-dom/client'; }", 'import', false],
    ['index.ts', "declare module 'local' { import 'react-dom/client';", 'import', false],
  ])('checks ambient syntax in %s: %s', (file, source, reference, verified) => {
    const before = join(scratch, 'pin');
    const after = join(scratch, 'upstream');
    mkdirSync(before);
    mkdirSync(after);
    writeFileSync(join(after, file), source);
    const compare = compareSourceInputs(before, after);
    const evidence = {
      file,
      reference,
      specifier: 'react-dom/client',
      position: { offset: source.indexOf("'react-dom") },
    };
    expect(compare(evidence)).toBe(verified);
    expect(
      compare({ ...evidence, reference: reference === 'import' ? 'export-from' : 'import' }),
    ).toBe(false);
    expect(compare({ ...evidence, specifier: 'react-dom/server' })).toBe(false);
    expect(compare({ ...evidence, position: { offset: evidence.position.offset + 1 } })).toBe(
      false,
    );
  });

  it('attributes ambient imports and re-exports in installed upstream scans', () => {
    const before = join(scratch, 'pin');
    const after = join(scratch, 'upstream');
    const checked: Check = {
      id: 'ambient-react-dom',
      package: 'react-dom',
      status: 'unused',
      witness: { file: 'package.json', contains: '"react-dom":' },
    };
    const manifest = JSON.stringify({
      name: 'ambient-fixture',
      dependencies: { 'react-dom': '19.2.5' },
    });
    for (const root of [before, after]) {
      mkdirSync(root);
      writeFileSync(join(root, 'package.json'), manifest);
      writeFileSync(join(root, 'index.ts'), 'export {};\n');
    }
    const installation = installConsumer(scratch);
    function snapshot(root: string, commit: string): Snapshot & { report: Report } {
      const observed = scan(installation, root, scratch);
      expect(observed.channels).toMatchObject({ stderrBytes: 0 });
      if (!observed.report) throw new Error(observed.detail ?? observed.error ?? 'Missing report.');
      return {
        ...pinned,
        commit,
        report: observed.report,
        frameworkVersions: { 'react-dom': '19.2.5' },
        declared: { 'react-dom': true },
        witnesses: { [checked.id]: findWitness(root, checked) },
      };
    }
    const pin = snapshot(before, project.commit);
    const reviewed = {
      ...project,
      checks: [checked],
      diagnostics: pin.report.diagnostics,
      reportSha256: reviewedReportDigest(pin.report),
    };
    expect(pinnedFailures(reviewed, pin)).toEqual([]);
    for (const [file, source, reference] of [
      [
        'ambient.ts',
        "declare module 'local' { import type { Root } from 'react-dom/client'; export type Local = Root; }",
        'import',
      ],
      [
        'ambient.d.ts',
        "module 'local' { export type { Root } from 'react-dom/client'; }",
        'export-from',
      ],
    ] as const) {
      writeFileSync(join(after, file), source);
      const upstream = snapshot(after, latest);
      const pkg = upstream.report.packages.find(({ name }) => name === checked.package);
      expect(pkg).toMatchObject({
        status: 'used',
        evidence: [
          {
            kind: 'source',
            file,
            reference,
            specifier: 'react-dom/client',
            position: { offset: source.indexOf("'react-dom") },
          },
        ],
      });
      const result = compareUpstream(
        reviewed,
        pin,
        upstream,
        [],
        compareSourceInputs(before, after),
      );
      expect(result.alerts).toEqual([]);
      expect(result.changes).toContainEqual({ kind: 'upstream-input-changed', check: checked.id });
      expect(readFileSync(join(after, file), 'utf8')).toBe(source);
      rmSync(join(after, file));
    }
    expect(readFileSync(join(after, 'package.json'), 'utf8')).toBe(manifest);
    expect(existsSync(join(after, 'node_modules'))).toBe(false);
  }, 20_000);

  it('accepts findings from an isolated installed consumer without evaluating target scripts or config', () => {
    const target = join(scratch, 'target');
    mkdirSync(target);
    const source = "import 'reviewed-dep';\n";
    const manifest = JSON.stringify({
      name: 'framework-smoke',
      dependencies: { 'reviewed-dep': '1.0.0', 'unused-dep': '1.0.0' },
      scripts: { preinstall: 'node -e "throw new Error(\'project script never runs\')"' },
    });
    const config = "throw new Error('target config never runs');\n";
    writeFileSync(join(target, 'package.json'), manifest);
    writeFileSync(join(target, 'index.js'), source);
    writeFileSync(join(target, 'vite.config.js'), config);
    const installation = installConsumer(scratch);
    const observed = scan(installation, target, scratch);
    expect(observed).toMatchObject({
      channels: { status: 1, stderrBytes: 0 },
      report: {
        findings: { unusedDependencies: ['unused-dep'], missingDependencies: [] },
      },
    });
    expect(observed.report?.packages.find(({ name }) => name === 'reviewed-dep')?.status).toBe(
      'used',
    );
    expect(readFileSync(join(target, 'package.json'), 'utf8')).toBe(manifest);
    expect(readFileSync(join(target, 'index.js'), 'utf8')).toBe(source);
    expect(readFileSync(join(target, 'vite.config.js'), 'utf8')).toBe(config);
    expect(existsSync(join(target, 'node_modules'))).toBe(false);

    const failingCli = join(scratch, 'failing-cli.mjs');
    writeFileSync(failingCli, 'process.stderr.write("x".repeat(9000)); process.exitCode = 1;');
    const failed = scan({ ...installation, cli: failingCli }, target, scratch);
    expect(failed.channels).toMatchObject({ status: 1, stderrBytes: 9000 });
    expect(failed.detail).toHaveLength(8192);

    const faultyVerifier = join(scratch, 'faulty-verifier.mjs');
    writeFileSync(faultyVerifier, 'console.error("verifier failure"); process.exitCode = 2;');
    const invalid = scan({ ...installation, verifier: faultyVerifier }, target, scratch);
    expect(invalid.detail?.trim()).toBe('verifier failure');
  }, 20_000);
});
