import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it, expect } from 'vitest';

import { type CliResult, runCli } from '../src/cli/runCli.js';

async function scan(files: Record<string, string>, args: string[] = []): Promise<unknown> {
  const result = await invoke(files, ['--format', 'json', ...args]);
  return JSON.parse(result.stdout) as unknown;
}

async function invoke(files: Record<string, string>, args: string[] = []): Promise<CliResult> {
  const root = await mkdtemp(join(tmpdir(), 'depvitals-tooling-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), content);
    }
    const result = await runCli(args, { cwd: root, version: '0.8.8' });
    expect(result.stderr).toBe('');
    return result;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it('credits root npm assets independently of vendor trees and server imports', async () => {
  const files = {
    'package.json': JSON.stringify({
      dependencies: { 'angular-toastr': '1', '@ui/css': '1', angular: '1', fake: '1', local: '1' },
    }),
    'src/index.html':
      '<script src="/node_modules/angular-toastr/dist/angular-toastr.tpls.js"></script><link REL="stylesheet" href="../node_modules/@ui/css/index.css?v=1"><script src="bower_components/angular/angular.js"></script>',
    'index.htm':
      '<!-- <script src="/node_modules/fake/a.js"></script> --><script data-src="node_modules/fake/x.js">require("not-source")</script><link rel="icon" href="node_modules/fake/i.png"><script src="https://cdn/node_modules/fake/a.js"></script>',
    'nested/package.json': '{}',
    'nested/index.html': '<script src="node_modules/fake/index.js"></script>',
    'bower_components/foo/main.js': 'require("vendor")',
    'src/bower_components/bar/other.js': 'require("vendor")',
    'grunt/copy.js': "module.exports={src:['node_modules/local/dist/lib.js']};",
    'server.js': "require('express'); require('compression');",
  };
  expect(await scan(files, ['--diagnostics'])).toMatchObject({
    diagnostics: { sourceFilesScanned: 2, notices: ['bower-project'] },
    findings: {
      unusedDependencies: ['angular', 'fake'],
      missingDependencies: ['compression', 'express'],
    },
  });
  expect(await scan(files, ['--explain', 'angular-toastr'])).toMatchObject({
    packages: [{ evidence: [{ detector: 'html', file: 'src/index.html', pointer: '/asset/0' }] }],
  });
});
it('distinguishes direct Grunt loads from aliases, ambiguous providers and JIT options', async () => {
  const files = {
    'package.json': JSON.stringify({
      scripts: { build: 'grunt build' },
      devDependencies: {
        grunt: '1',
        'grunt-cli': '1',
        'load-grunt-config': '1',
        'jit-grunt': '1',
        'grunt-contrib-uglify': '1',
        'grunt-contrib-uglify-es': '1',
        'grunt-contrib-copy': '1',
        'grunt-contrib-less': '1',
        'grunt-filerev-replace': '1',
        'grunt-jslint': '1',
      },
    }),
    'GruntFile.js':
      "module.exports=function(grunt){require('load-grunt-config')(grunt,{jitGrunt:true});grunt.loadNpmTasks('grunt-contrib-uglify-es'); /* grunt.loadNpmTasks('grunt-jslint') */};",
    'grunt/aliases.yml':
      "build:\n  - copy:deps\n  - 'less' # style\n  - uglify:prod\ndev: [filerev_replace:html]",
  };
  expect(await scan(files, ['--diagnostics'])).toMatchObject({
    diagnostics: { notices: ['grunt-project', 'grunt-ambiguous', 'grunt-jit'] },
    findings: {
      unusedDevDependencies: ['grunt-jslint'],
      missingDependencies: [],
    },
  });
  expect(await scan(files, ['--explain', 'grunt-contrib-copy'])).toMatchObject({
    packages: [
      { evidence: [{ detector: 'grunt', file: 'grunt/aliases.yml', value: 'copy:deps' }] },
    ],
  });
});
it('ignores inactive aliases and dynamic loads while accepting a standalone CLI', async () => {
  expect(
    await scan({
      'package.json': JSON.stringify({
        scripts: { build: 'grunt' },
        devDependencies: { 'grunt-cli': '1', 'grunt-contrib-copy': '1' },
      }),
      'grunt/aliases.yaml': 'build: [copy]',
      'Gruntfile.js': "grunt.loadNpmTasks('grunt-contrib-copy'+suffix)",
    }),
  ).toMatchObject({ findings: { unusedDevDependencies: ['grunt-contrib-copy'] } });
});

it('limits markup hints to local assets and respects ignored paths', async () => {
  const files = {
    'package.json': JSON.stringify({ dependencies: { real: '1', fake: '1' } }),
    'depvitals.config.json': '{"ignorePaths":["unused.html","grunt/aliases.yaml"]}',
    'unused.html': '<script src="/node_modules/fake/x.js"></script>',
    'a.html':
      '<script>const tag = "<link rel=stylesheet href=node_modules/fake/x.css>";</script><style><script src="/node_modules/fake/x"></script></style><script src="../node_modules/fake/x"></script><script src="/node_modules/fake/../x"></script><script src="node_modules/real/x.js"></script>',
    'b.html': '<!-- <script src="node_modules/fake/x.js">',
    'c.html': '<title> <script src="node_modules/fake/x"> </script>',
    'd.html': '<script src="node_modules/fake/x.js"',
  };
  expect(await scan(files, ['--diagnostics'])).toMatchObject({
    diagnostics: { sourceFilesScanned: 0, notices: ['no-supported-sources'] },
    findings: { unusedDependencies: ['fake'], missingDependencies: [] },
  });
});
it('keeps local task aliases separate from plugin tasks and flags command collisions', async () => {
  const files = {
    'package.json': JSON.stringify({
      scripts: { build: 'grunt' },
      devDependencies: {
        grunt: '1',
        'grunt-cli': '1',
        'load-grunt-config': '1',
        'grunt-contrib-copy': '1',
        'grunt-contrib-watch': '1',
      },
    }),
    'gruntfile.cjs': "require('load-grunt-config')(grunt);",
    'grunt/aliases.yaml':
      'copy: [custom]\n\n# local tasks\nbuild:\n  - copy\n  - watch:dev\n  - unknown\n  - !include dynamic\n',
  };
  expect(await scan(files, ['--diagnostics'])).toMatchObject({
    diagnostics: { notices: ['grunt-project', 'grunt-ambiguous'] },
    findings: { unusedDevDependencies: ['grunt-contrib-copy'] },
  });
});

const gruntManifest = JSON.stringify({
  devDependencies: {
    'load-grunt-config': '1',
    'grunt-contrib-copy': '1',
    'grunt-contrib-less': '1',
  },
});
it('accepts trailing commas in both single-literal Grunt calls', async () => {
  expect(
    await scan({
      'package.json': gruntManifest,
      'Gruntfile.js':
        "require('load-grunt-config',)(grunt);grunt.loadNpmTasks('grunt-contrib-copy', /* end */);",
      'grunt/aliases.yml': 'build: [less]',
    }),
  ).toMatchObject({ findings: { unusedDevDependencies: [] } });
});
it.each([', extra', ' + suffix', ',,'])(
  'rejects a non-single argument ending in %s',
  async (ending) => {
    const file =
      "require('load-grunt-config'" +
      ending +
      ")(grunt);grunt.loadNpmTasks('grunt-contrib-copy'" +
      ending +
      ');';
    expect(
      await scan({
        'package.json': gruntManifest,
        'Gruntfile.js': file,
        'grunt/aliases.yml': 'build: [less]',
      }),
    ).toMatchObject({
      findings: {
        unusedDevDependencies: ['grunt-contrib-copy', 'grunt-contrib-less', 'load-grunt-config'],
      },
    });
  },
);
it.each(['Gruntfile.JS', 'GRUNTFILE.CJS', 'Gruntfile.MjS'])(
  'finds direct loads in %s only at the root',
  async (file) => {
    expect(
      await scan({
        'package.json': gruntManifest,
        [file]: "grunt.loadNpmTasks('grunt-contrib-copy');",
        ['child/' + file]: "grunt.loadNpmTasks('grunt-contrib-less');",
        'other.JS': "require('unexpected');",
      }),
    ).toMatchObject({
      findings: {
        unusedDevDependencies: ['grunt-contrib-less', 'load-grunt-config'],
        missingDependencies: [],
      },
    });
  },
);
it.each([
  '\'build\': [less, copy]\n"copy": [custom]',
  '"build":\n  - less\n  - copy\n\'copy\': [custom]',
])('reads quoted alias names and honors local overrides in %s', async (aliases) => {
  expect(
    await scan({
      'package.json': gruntManifest,
      'Gruntfile.js': "require('load-grunt-config')(grunt);",
      'grunt/aliases.yml': aliases,
    }),
  ).toMatchObject({ findings: { unusedDevDependencies: ['grunt-contrib-copy'] } });
});

const wrapper =
  "(function(root,factory){if(typeof module === 'object' && module.exports){module.exports=factory(require('angular'));}else{factory(root.angular);}})(this,function(angular){});";
const browser = {
  'package.json': '{}',
  'bower.json': JSON.stringify({ dependencies: { angular: '1' } }),
  'lib/dynamic-number.js': wrapper,
  'src/index.html': '<script src="../bower_components/angular/angular.js"></script>',
};
it('discounts only the matching UMD require and preserves runtime omissions', async () => {
  const project = { ...browser, 'server.js': "require('express');require('compression');" };
  expect(await scan(project)).toMatchObject({
    findings: { missingDependencies: ['compression', 'express'] },
  });
  expect(await scan(project, ['--explain', 'angular'])).toMatchObject({
    legacyHints: [
      { reason: 'bower-asset', file: 'src/index.html' },
      { reason: 'bower-umd', file: 'lib/dynamic-number.js' },
    ],
  });
  for (const file of ['server.js', 'lib/dynamic-number.js']) {
    const text = file === 'server.js' ? '' : wrapper;
    expect(
      await scan({ ...browser, [file]: text + "require('angular');" }, ['--explain', 'angular']),
    ).toMatchObject({ packages: [{ status: 'missing', evidence: [{ file }] }] });
  }
});
it.each([
  { 'bower.json': '{' },
  { 'bower.json': 'null' },
  { 'src/index.html': '<link rel="stylesheet" href="/bower_components/angular/theme.css">' },
  { 'src/index.html': '<script src="./../../bower_components/angular/angular.js"></script>' },
  { 'bower.json': '{"dependencies":{"angular":false}}' },
  { 'bower.json': '{"dependencies":{"angular":"1","Angular":"2"}}' },
  { 'depvitals.config.json': '{"ignorePaths":["bower.json"]}' },
  { 'src/index.html': '<script src="https://example.org/bower_components/angular/x.js"></script>' },
  { 'lib/dynamic-number.js': wrapper.replace('root.angular', 'root.other') },
  { 'lib/dynamic-number.js': wrapper.replace("typeof module === 'object'", 'enabled') },
  { 'lib/dynamic-number.js': wrapper.replace('factory(root.angular)', 'other(root.angular)') },
  { 'lib/dynamic-number.js': '', 'server.js': wrapper },
  { 'lib/package.json': '{}' },
])('keeps missing findings without matching root browser evidence %j', async (change) => {
  expect(await scan({ ...browser, ...change })).toMatchObject({
    findings: { missingDependencies: ['angular'] },
  });
});
it('keeps npm declarations separate from case-normalized Bower assets', async () => {
  const project = {
    'package.json': '{"dependencies":{"angularjs-toaster":"1","highcharts-ng":"1"}}',
    'bower.json': '{"devDependencies":{"AngularJS-Toaster":"1","highcharts-ng":"1"}}',
    'grunt/uglify.js':
      "module.exports={src:['bower_components/AngularJS-Toaster/toaster.js','bower_components/highcharts-ng/index.js']}",
  };
  expect(await scan(project, ['--explain', 'angularjs-toaster'])).toMatchObject({
    packages: [{ status: 'externally-used', evidence: [] }],
    legacyHints: [
      { reason: 'bower-duplicate', packageName: 'angularjs-toaster', file: 'grunt/uglify.js' },
    ],
  });
  expect(await scan({ ...project, 'index.js': "require('highcharts-ng')" })).toMatchObject({
    findings: { unusedDependencies: [] },
  });
});
it('explains ambiguous providers and attributes aliases to the unique explicit load', async () => {
  const project = {
    'package.json': JSON.stringify({
      scripts: { build: 'grunt build' },
      devDependencies: {
        grunt: '1',
        'grunt-cli': '1',
        'grunt-contrib-uglify': '1',
        'grunt-contrib-uglify-es': '1',
        'load-grunt-config': '1',
        'jit-grunt': '1',
      },
    }),
    'Gruntfile.js':
      "require('load-grunt-config')(grunt,{jitGrunt:true});grunt.loadNpmTasks('grunt-contrib-uglify-es');",
    'grunt/aliases.yml': 'build: [uglify:prod]',
  };
  for (const [name, reason] of [
    ['grunt-cli', 'grunt-command'],
    ['jit-grunt', 'grunt-jit'],
    ['grunt-contrib-uglify', 'grunt-task'],
  ] as const) {
    expect(await scan(project, ['--explain', name])).toMatchObject({
      legacyHints: [{ packageName: name, reason }],
      packages: [{ status: 'needs-review', evidence: [], underlyingFindings: [] }],
    });
  }
  expect(await scan(project, ['--explain', 'grunt-contrib-uglify-es'])).toMatchObject({
    packages: [{ evidence: [{ file: 'Gruntfile.js' }, { file: 'grunt/aliases.yml' }] }],
  });
});

it('recognizes the guarded Angular fallback with a return, preserving other imports', async () => {
  const guarded = wrapper
    .replace(
      "typeof module === 'object' && module.exports",
      "typeof module !== 'undefined' && typeof module.exports ===\n'object'",
    )
    .replace('factory(root.angular)', 'return factory(root.angular)');
  const file = 'lib/dynamic-number.js';
  expect(await scan({ ...browser, [file]: guarded })).toMatchObject({
    findings: { missingDependencies: [] },
    legacyHints: [{ reason: 'bower-asset' }, { reason: 'bower-umd' }],
  });
  for (const source of [
    guarded.replace("'undefined'", "'object'"),
    guarded.replace('module.exports ===', 'other.exports ==='),
    guarded.replace('root.angular', 'root.other'),
    guarded + "require('angular')",
  ]) {
    expect(await scan({ ...browser, [file]: source })).toMatchObject({
      findings: { missingDependencies: ['angular'] },
    });
  }
});

it('keeps review and browser ownership nonblocking and honors direct usage and policy', async () => {
  const files = {
    'package.json': JSON.stringify({
      scripts: { build: 'grunt build' },
      dependencies: { ui: '1' },
      devDependencies: { grunt: '1', 'grunt-cli': '1' },
      optionalDependencies: { style: '1' },
    }),
    'Gruntfile.js': 'module.exports = function(grunt) {};',
    'bower.json': '{"dependencies":{"ui":"1","style":"1"}}',
    'index.html':
      '<script src="bower_components/ui/ui.js"></script><link rel="stylesheet" href="bower_components/style/style.css">',
  };
  const terminal = await invoke(files);
  expect(terminal.exitCode).toBe(0);
  expect(terminal.stdout).toContain('Externally used (Bower) (1)\n  ui');
  expect(terminal.stdout).toContain('Needs review (Grunt) (1)\n  grunt-cli');
  const explanation = await invoke(files, ['--explain', 'grunt-cli']);
  expect(explanation.exitCode).toBe(0);
  expect(explanation.stdout).toContain('Status: needs-review');
  expect(await scan(files, ['--explain', 'style'])).toMatchObject({
    packages: [{ status: 'declared' }],
  });
  expect(await scan({ ...files, 'app.js': "require('ui')" }, ['--explain', 'ui'])).toMatchObject({
    packages: [{ status: 'used', evidence: [{ kind: 'source' }] }],
  });
  const ignored = { ...files, 'depvitals.config.json': '{"ignoreDependencies":["ui"]}' };
  expect(await scan(ignored, ['--explain', 'ui'])).toMatchObject({
    packages: [{ status: 'excluded', underlyingFindings: [], findings: [] }],
  });
  expect((await invoke(ignored)).stdout).not.toContain('Externally used');
});

it('flags only the explicitly invoked alias for review without a confirmed loader', async () => {
  const files = {
    'package.json': JSON.stringify({
      scripts: { build: 'grunt build' },
      devDependencies: {
        grunt: '1',
        'grunt-cli': '1',
        'grunt-contrib-uglify': '1',
        'grunt-contrib-less': '1',
      },
    }),
    'grunt/aliases.yml': 'build:\n  - uglify:prod\nother: [less]',
  };
  expect(await scan(files)).toMatchObject({
    findings: { unusedDevDependencies: ['grunt-contrib-less'] },
  });
  expect(await scan(files, ['--explain', 'grunt-contrib-uglify'])).toMatchObject({
    packages: [{ status: 'needs-review', evidence: [] }],
    legacyHints: [{ reason: 'grunt-alias', value: 'uglify:prod' }],
  });
});

it('keeps unrelated JIT settings from suppressing an unused dependency', async () => {
  const files = {
    'package.json': '{"devDependencies":{"jit-grunt":"1","load-grunt-config":"1"}}',
    'Gruntfile.js':
      "const other={jitGrunt:true};require('load-grunt-config')(grunt,{nested:{jitGrunt:true}});",
  };
  expect(await scan(files)).toMatchObject({ findings: { unusedDevDependencies: ['jit-grunt'] } });
});

it.each([
  ['jitGrunt: true', 'needs-review'],
  ['a: 1, jitGrunt: true', 'needs-review'],
  ["a: 1, 'jitGrunt': true", 'needs-review'],
  ['custom: flag ? jitGrunt : true', 'unused'],
  ["custom: flag ? 'jitGrunt' : true, a: 1", 'unused'],
])('checks the JIT option key in %s', async (options, status) => {
  const files = {
    'package.json': '{"devDependencies":{"jit-grunt":"1","load-grunt-config":"1"}}',
    'Gruntfile.js': "require('load-grunt-config')(grunt,{" + options + '});',
  };
  expect(await scan(files, ['--explain', 'jit-grunt'])).toMatchObject({
    packages: [{ status, evidence: [] }],
    findings: { unusedDevDependencies: status === 'unused' ? ['jit-grunt'] : [] },
  });
});

it.each(['\n', '\r\n', ' /*\n*/ '])(
  'keeps a missing import when a line break %j ends return',
  async (gap) => {
    const file = 'lib/dynamic-number.js';
    const source = wrapper.replace(
      'factory(root.angular)',
      'return' + gap + 'factory(root.angular)',
    );
    expect(await scan({ ...browser, [file]: source }, ['--explain', 'angular'])).toMatchObject({
      packages: [{ status: 'missing', evidence: [{ file }] }],
      findings: { missingDependencies: ['angular'] },
    });
  },
);
