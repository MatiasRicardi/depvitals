import { describe, expect, it } from 'vitest';

import {
  collectModuleSpecifiers,
  ModuleSpecifierError,
} from '../../../src/scanner/moduleSpecifiers.js';
import { collectVueScriptSpans, VueScriptError } from '../../../src/scanner/vueScriptSpans.js';
import type { VueScriptSpan } from '../../../src/scanner/vueScriptSpans.js';

type KindAndLanguage = readonly [VueScriptSpan['kind'], VueScriptSpan['language']];

// The marked body boundaries are independent of tag parsing. Removing the markers also keeps
// expectations in the original string's UTF-16 units, including a BOM, CRLF and astral characters.
function markedFixture(
  marked: string,
  meanings: readonly KindAndLanguage[],
): {
  source: string;
  spans: VueScriptSpan[];
} {
  let source = '';
  const spans: VueScriptSpan[] = [];
  for (const [index, part] of marked.split(/[«»]/u).entries()) {
    if (index % 2 === 1) {
      const [kind, language] = meanings[spans.length] ?? [];
      if (kind === undefined || language === undefined) throw new Error('Missing span expectation');
      spans.push({ kind, language, start: source.length, end: source.length + part.length });
    }
    source += part;
  }
  expect(spans).toHaveLength(meanings.length);
  return { source, spans };
}

describe('collectVueScriptSpans', () => {
  it.each<[string, string, readonly KindAndLanguage[]]>([
    ['normal JavaScript', "<script>«import 'used-demo';»</script>", [['normal', 'js']]],
    [
      'quoted attributes',
      "<script data-attr='a>b' lang=\"js\">«export {x} from 'demo';»</script>",
      [['normal', 'js']],
    ],
    [
      'unquoted language and setup',
      "<script lang=ts setup>«import type {X} from 'demo';»</script>",
      [['setup', 'ts']],
    ],
    [
      'normal first',
      '<script lang=ts>«first()»</script><script setup lang=ts>«second()»</script>',
      [
        ['normal', 'ts'],
        ['setup', 'ts'],
      ],
    ],
    [
      'setup first',
      '<script setup>«first()»</script><script>«second()»</script>',
      [
        ['setup', 'js'],
        ['normal', 'js'],
      ],
    ],
    ['empty twin', '<script>  </script><script>«run()»</script>', [['normal', 'js']]],
    ['self-closing twin', '<script/><script>«run()»</script>', [['normal', 'js']]],
    [
      'BOM, CRLF and astral input',
      "\uFEFF<!-- 😺 -->\r\n<script setup>«/* 😺 */ import 'demo';\r\n»</script>",
      [['setup', 'js']],
    ],
    [
      'JS line separators',
      "<script>«/* x */\u2028import 'one';\u2029import 'two';»</script>",
      [['normal', 'js']],
    ],
    [
      'raw closing tag name boundary',
      "<script>«const value = '</script-source></script/>';»</script>",
      [['normal', 'js']],
    ],
    ['case-insensitive raw closing tag', '<script>«run()»</SCRIPT>', [['normal', 'js']]],
    [
      'setup by literal attribute presence',
      '<script setup=false>«run()»</script>',
      [['setup', 'js']],
    ],
    [
      'non-matching attribute and tag names',
      "<script-source>ignored()</script-source><script data-setup setup-other data-src>«import 'demo'»</script>",
      [['normal', 'js']],
    ],
    [
      'attribute values with script lookalikes',
      '<script data-tag="<script setup>ignore()</script>">«run()»</script>',
      [['normal', 'js']],
    ],
    [
      'opaque comment and markup regions',
      '<!-- <script>decoy()</script> --><template><template v-if="a > b"><div>{{ \'</template><script>decoy()</script>\' }}</div><script>decoy()</script></template></template><style>syntactically ] invalid <script </style><docs>raw <script>decoy()</script></docs><script>«run()»</script>',
      [['normal', 'js']],
    ],
    [
      'textarea and nested v-pre',
      '<template><textarea></template><script>decoy()</script></textarea><div v-pre><template>{{</template></div></template><script>«run()»</script>',
      [['normal', 'js']],
    ],
    [
      'textarea interpolation with fake closing tags',
      '<template><textarea>{{ "</textarea></template><script>decoy()</script>" }}</textarea></template><script>«run()»</script>',
      [['normal', 'js']],
    ],
    [
      'empty template language preserves HTML interpolation',
      '<template lang=""><div>{{ "</template>" }}</div></template><script>«run()»</script>',
      [['normal', 'js']],
    ],
    [
      'bounded malformed template descendants',
      '<template><div></template><script>«run()»</script>',
      [['normal', 'js']],
    ],
    [
      'opaque template preprocessor',
      '<template lang=pug>div {{</template><script>«run()»</script>',
      [['normal', 'js']],
    ],
    [
      'standalone external script followed by other opaque regions',
      '<script src=./external.js></script><template><p/></template><docs>raw</docs>',
      [],
    ],
    [
      'unsupported language bodies',
      '<script lang=tsx>syntactically invalid ]</script><style>anything</style>',
      [],
    ],
    [
      'bare, empty and entity-encoded languages',
      '<script lang>ignored()</script><script lang="">ignored()</script><script lang="&#116;s">ignored()</script>',
      [],
    ],
    ['only markup', '<template><p>example</p></template>', []],
    ['empty input', '', []],
  ])('finds independent spans for %s', (_name, marked, meanings) => {
    const { source, spans } = markedFixture(marked, meanings);

    expect(collectVueScriptSpans(source)).toEqual(spans);
  });

  it.each<[string, string, RegExp]>([
    ['unbounded script', '<script>run()', /Unterminated Vue <script>/u],
    [
      'unbounded template',
      '<template><div><script>decoy()</script>',
      /Unterminated Vue <template>/u,
    ],
    ['unbounded comment', '<!-- <script>decoy()</script>', /Unterminated Vue markup/u],
    [
      'unbounded interpolation',
      '<template>{{</template><script>run()</script>',
      /Unterminated Vue interpolation/u,
    ],
    ['unbounded tag quote', '<script data-x="unclosed>run()</script>', /Unterminated Vue tag/u],
    [
      'unexpected root closing tag',
      '<script>run()</script></script>',
      /Unexpected Vue closing tag/u,
    ],
    [
      'raw closing tag inside a string',
      "<script>const x = '</script>'; ignored()</script>",
      /Unexpected Vue closing tag/u,
    ],
    ['duplicate normal', '<script>one()</script><script>two()</script>', /Duplicate Vue script/u],
    [
      'duplicate setup',
      '<script setup>one()</script><script setup>two()</script>',
      /Duplicate Vue script/u,
    ],
    [
      'duplicate unsupported and supported block',
      '<script lang=coffee>one()</script><script>two()</script>',
      /Duplicate Vue script/u,
    ],
    [
      'duplicate external and inline block',
      '<script src="./external.js"/><script>run()</script>',
      /Duplicate Vue script/u,
    ],
    [
      'duplicate language attribute',
      '<script lang=js lang=ts>run()</script>',
      /Ambiguous Vue script attribute/u,
    ],
    [
      'incompatible languages',
      '<script>one()</script><script setup lang=ts>two()</script>',
      /Incompatible Vue script pair/u,
    ],
    [
      'absent and explicit js languages',
      '<script lang=js>one()</script><script setup>two()</script>',
      /Incompatible Vue script pair/u,
    ],
    [
      'eligible and unsupported pair',
      '<script lang=tsx>one()</script><script setup lang=ts>two()</script>',
      /Incompatible Vue script pair/u,
    ],
    ['external setup', '<script setup src="./external.js"/>', /Vue script setup cannot use src/u],
    [
      'external normal paired with setup',
      '<script src="./external.js"/><script setup>run()</script>',
      /Incompatible Vue script pair/u,
    ],
  ])('fails without returning partial spans for %s', (_name, source, message) => {
    expect(() => collectVueScriptSpans(source)).toThrow(VueScriptError);
    expect(() => collectVueScriptSpans(source)).toThrow(message);
  });

  it('records the original UTF-16 offset where selection fails', () => {
    const before = '\uFEFF<!-- 😺 -->\r\n<script>run()</script>';

    expect(() => collectVueScriptSpans(before + '<script>duplicate()</script>')).toThrow(
      expect.objectContaining({ code: 'invalid-source', offset: before.length }),
    );
  });

  it('passes a bounded malformed body intact to the existing module lexer', () => {
    const source = "<script setup lang=ts>const unfinished = 'x\n</script>";
    const [span] = collectVueScriptSpans(source);
    expect(span).toEqual({ kind: 'setup', language: 'ts', start: 22, end: 44 });
    expect(() =>
      collectModuleSpecifiers(source.slice(span?.start, span?.end), {
        module: true,
        typescript: true,
      }),
    ).toThrow(ModuleSpecifierError);
  });
});
