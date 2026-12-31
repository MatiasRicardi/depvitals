import { describe, expect, it } from 'vitest';

import { vueApisDisabled, vueApiScriptEvidence } from '../../../src/detectors/vueAutoImports.js';
import { collectVueScriptSpans } from '../../../src/scanner/vueScriptSpans.js';

describe('Vue API disable markers after TypeScript preprocessing', () => {
  it.each([
    String.raw`const marker = "\x40imports-disable"; ref(0);`,
    String.raw`const marker = "@unimp\u006frt-disabl\u{65}"; ref(0);`,
    String.raw`const marker = "\@imports-dis\able"; ref(0);`,
    String.raw`import type from "\x40imports-disable"; type(ref(0));`,
    String.raw`import { type T } from "\x40imports-disable"; ref(0);`,
    "const marker = '@imports-dis\\\nable'; ref(0);",
    'const marker = `\\x40imports-disable`; ref(0);',
    'const marker = `@unim\\u0070ort-disable:${x}`; ref(0);',
    'const marker = a > `\\x40imports-disable`; ref(0);',
    'const marker = `outer ${`\\x40imports-disable`}`; ref(0);',
    'const marker = a < "@imports-disable" > .5; ref(0);',
  ])('detects a surviving marker in %s', (source) => {
    expect(vueApisDisabled(source, 'ts')).toBe(true);
  });

  it.each([
    String.raw`type Marker = "\x40imports-disable"; ref(0);`,
    String.raw`import type { T } from "\x40imports-disable"; ref(0);`,
    String.raw`export type { T } from "\x40imports-disable"; ref(0);`,
    String.raw`import type T = require("\x40imports-disable"); ref(0);`,
    String.raw`declare const marker = "\x40imports-disable"; ref(0);`,
    String.raw`declare enum E { Marker = "\x40imports-disable" }; ref(0);`,
    String.raw`const value: "@imports-dis\u0061ble" = ref(0);`,
    String.raw`visit<"@unimp\u006frt-disable">(1); ref(0);`,
    String.raw`interface Marker { value: "\x40imports-disable" } ref(0);`,
    String.raw`// \x40imports-disable
ref(0);`,
    String.raw`/*! \x40imports-disable */ ref(0);`,
    String.raw`const marker = "\\x40imports-disable"; ref(0);`,
    'const marker = tag`\\x40imports-disable`; ref(0);',
    'const marker = tag<T>`\\x40imports-disable`; ref(0);',
    'const marker = tag<T<U>>`\\x40imports-disable`; ref(0);',
    'const marker = `\\x40imports${x}-disable`; ref(0);',
    'type Marker = `\\x40imports-disable`; ref(0);',
    'type Marker = `\\x40imports-disable ${string}`; ref(0);',
    'const marker = a < "@imports-disable" >\n.5; ref(0);',
    'const marker = f<"@imports-disable">.x; ref(0);',
    'const marker = f<"@imports-disable">?.x; ref(0);',
    'call(...f<"@imports-disable">); ref(0);',
  ])('ignores a marker absent after transformation in %s', (source) => {
    expect(vueApisDisabled(source, 'ts')).toBe(false);
  });

  it('decodes a TSX string expression and leaves JSX attribute text untouched', () => {
    expect(
      vueApisDisabled(
        String.raw`const x = <div title={"\x40imports-disable"}>{ref(0)}</div>;`,
        'tsx',
      ),
    ).toBe(true);
    expect(
      vueApisDisabled(
        String.raw`const x = <div title="\x40imports-disable">{ref(0)}</div>;`,
        'tsx',
      ),
    ).toBe(false);
  });

  it('checks JavaScript as raw source', () => {
    expect(vueApisDisabled(String.raw`const x = "\x40imports-disable"; ref(0);`, 'js')).toBe(false);
    expect(vueApisDisabled('/* @imports-disable */ ref(0);', 'js')).toBe(true);
    expect(vueApisDisabled('/*! @unimport-disable */ ref(0);', 'ts')).toBe(true);
  });
});

describe('Vue API script macro aliases', () => {
  const bindings = new Map(
    ['defineProps', 'ref'].map((name) => [
      name,
      {
        owner: 'vue',
        exported: 'ref',
        proof: { file: 'vite.config.ts', pointer: '/imports/0/vue', value: 'ref' },
      },
    ]),
  );

  function selectors(source: string, sfc = true): string[] {
    const spans = sfc ? collectVueScriptSpans(source) : undefined;
    return vueApiScriptEvidence(sfc ? 'App.vue' : 'app.ts', source, bindings, spans).map((fact) =>
      'selector' in fact.origin ? fact.origin.selector : '',
    );
  }

  it('recognizes a macro-named alias in a normal script', () => {
    expect(selectors('<script>defineProps(1); ref(2)</script>')).toEqual(['defineProps', 'ref']);
  });

  it('excludes macro-named aliases in setup', () => {
    expect(selectors('<script setup>defineProps(1); ref(2)</script>')).toEqual(['ref']);
  });

  it('keeps normal and setup references distinct in a mixed SFC', () => {
    expect(
      selectors(
        '<script>defineProps(1); ref(2)</script><script setup>defineProps(3); ref(4)</script>',
      ),
    ).toEqual(['defineProps', 'ref', 'ref']);
  });

  it('honors hoisted setup imports when shadowing a normal script alias', () => {
    expect(
      selectors(
        '<script>defineProps(1); ref(2)</script><script setup>import { ref as defineProps } from "vue"; defineProps(3)</script>',
      ),
    ).toEqual(['ref']);
  });

  it('recognizes macro-named aliases in ordinary TypeScript', () => {
    expect(selectors('defineProps(1); ref(2)', false)).toEqual(['defineProps', 'ref']);
  });
});
