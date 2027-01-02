import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

describe('CI action integrity', () => {
  it('pins every external action to an immutable full commit SHA', () => {
    const workflow = readFileSync(
      new URL('../../.github/workflows/ci.yml', import.meta.url),
      'utf8',
    );
    const actions = [...workflow.matchAll(/^\s*uses:\s*(\S+)/gm)].map((match) => match[1]);

    expect(actions.length).toBeGreaterThan(0);
    for (const action of actions) {
      expect(action).toMatch(/^[\w.-]+\/[\w./-]+@[a-f0-9]{40}$/);
    }
  });

  it('runs the latest published npx smoke in the full verify matrix and keeps failures required', () => {
    const workflow = readFileSync(
      new URL('../../.github/workflows/ci.yml', import.meta.url),
      'utf8',
    );
    const verify = workflow.split('  verify:')[1]?.split('  package-smoke:')[0] ?? '';
    expect(verify).toContain('runs-on: ${{ matrix.os }}');
    const npxStep = verify
      .split('      - name: Verify latest published CLI with npx')[1]
      ?.split('      - name:')[0];
    expect(npxStep).toContain('run: node scripts/verify-published-npx.mjs');
    expect(npxStep).not.toMatch(/^\s*(?:if|continue-on-error):/m);
    expect(workflow).toContain('needs: [verify, package-smoke, framework-compatibility]');
    expect(workflow).toContain('name: CI');
  });

  it('keeps the upstream monitor outside CI and issue permission in the trusted reporting job', () => {
    const pinned = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const upstream = readFileSync(
      new URL('../../.github/workflows/framework-upstream.yml', import.meta.url),
      'utf8',
    );
    expect(pinned).toContain('run.mjs pinned');
    expect(pinned).toContain('needs.framework-compatibility.result');
    expect(pinned).not.toContain('issues: write');
    expect(pinned).not.toContain('pull_request_target');
    expect(upstream).toContain('schedule:');
    expect(upstream).toContain('workflow_dispatch:');
    expect(upstream).not.toContain('pull_request');
    const [scan, report] = upstream.split('  report:');
    expect(scan).toContain('run.mjs upstream');
    expect(scan).not.toMatch(/issues: write|github.token|secrets\./);
    expect(report).toContain('needs: scan');
    expect(report).toContain('issues: write');
    for (const job of [scan, report]) {
      expect(job).toContain(
        "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
      );
      expect(job).toContain('ref: ${{ github.sha }}');
    }
    for (const match of upstream.matchAll(/^\s*uses:\s*(\S+)/gm)) {
      expect(match[1]).toMatch(/^[\w.-]+\/[\w./-]+@[a-f0-9]{40}$/);
    }
  });

  it('overwrites framework compatibility artifacts on reruns and downloads the alert by name', () => {
    const pinned = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const upstream = readFileSync(
      new URL('../../.github/workflows/framework-upstream.yml', import.meta.url),
      'utf8',
    );
    for (const [workflow, name] of [
      [pinned, 'framework-pinned-evidence'],
      [upstream, 'framework-upstream-evidence'],
      [upstream, 'framework-upstream-alerts'],
    ] as const) {
      const upload = workflow
        .split('\n      - name: ')
        .find(
          (step) =>
            step.includes('uses: actions/upload-artifact@') &&
            step.includes('name: ' + name + '\n'),
        );
      expect(upload).toMatch(/^ {10}overwrite: true$/mu);
    }
    const download = upstream
      .split('\n      - name: ')
      .find((step) => step.includes('uses: actions/download-artifact@'));
    expect(download).toMatch(/^ {10}name: framework-upstream-alerts$/mu);
  });

  it('covers Node.js 22, 24 and 26 on each platform and the exact minimum on Linux', () => {
    const workflow = readFileSync(
      new URL('../../.github/workflows/ci.yml', import.meta.url),
      'utf8',
    );
    const verify = workflow.split('  verify:')[1]?.split('  package-smoke:')[0] ?? '';
    const entries = [
      ...verify.matchAll(/^ +- os: (\S+)\n +node-version: '([^']+)'(?:\n +(coverage: true))?/gm),
    ];
    for (const os of ['ubuntu-latest', 'macos-latest', 'windows-latest']) {
      const versions = entries.filter((entry) => entry[1] === os).map((entry) => entry[2]);
      expect(versions.sort()).toEqual(
        os === 'ubuntu-latest' ? ['22', '22.13.0', '24', '26'] : ['22', '24', '26'],
      );
    }
    expect(
      entries.filter((entry) => entry[3] !== undefined).map((entry) => entry.slice(1, 3)),
    ).toEqual([['ubuntu-latest', '22']]);
  });

  it('provides Python and validates required Linux timer APIs before tests', () => {
    const workflow = readFileSync(
      new URL('../../.github/workflows/ci.yml', import.meta.url),
      'utf8',
    );
    const verify = workflow.split('  verify:')[1]?.split('  package-smoke:')[0] ?? '';
    const setup = verify
      .split('      - name: Setup Python for Linux child-timer tests')[1]
      ?.split('      - name:')[0];
    expect(setup).toContain("if: ${{ runner.os == 'Linux' }}");
    expect(setup).toMatch(/uses: actions\/setup-python@[a-f0-9]{40}/);
    expect(setup).toContain("python-version: '3.14'");
    const prerequisiteIndex = verify.indexOf('Verify Linux timer prerequisites');
    const testIndex = verify.indexOf('Test (with coverage)');
    expect(prerequisiteIndex).toBeGreaterThanOrEqual(0);
    expect(testIndex).toBeGreaterThanOrEqual(0);
    expect(prerequisiteIndex).toBeLessThan(testIndex);
    expect(verify).toContain("('wait4', 'pidfd_open')");
    expect(verify).toContain("hasattr(signal, 'pidfd_send_signal')");
  });
});
