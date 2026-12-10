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
    expect(workflow).toContain('needs: [verify, package-smoke]');
    expect(workflow).toContain('name: CI');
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
