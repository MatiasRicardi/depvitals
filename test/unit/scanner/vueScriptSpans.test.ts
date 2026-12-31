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
      'bare, empty and unsupported named entity languages',
      '<script lang>ignored()</script><script lang="">ignored()</script><script lang="&ts;">ignored()</script>',
      [],
    ],
    [
      'comparison operators in dynamic shorthand and longhand arguments',
      '<template><div :[a<b?x:y]="value" v-on:[a>=b?x:y].once="handler" :[a&lt;b?x:y]="value"/></template><script>«run()»</script>',
      [['normal', 'js']],
    ],
    [
      'case-sensitive void tag recognition preserves a component v-pre scope',
      '<template><Input v-pre>{{</Input></template><script>«run()»</script>',
      [['normal', 'js']],
    ],
    [
      'PascalCase component with closing tags in interpolation',
      "<template><Script>{{ '</Script></template>' }}</Script></template><script>«run()»</script>",
      [['normal', 'js']],
    ],
    [
      'SVG script behaves as template markup and raw HTML resumes after SVG',
      "<template><svg><script>{{ '</script></template>' }}</script></svg><script>const x = '{{';</script></template><script setup>«real()»</script>",
      [['setup', 'js']],
    ],
    [
      'MathML script behaves as template markup',
      "<template><math><script>{{ '</script></template>' }}</script></math></template><script setup>«real()»</script>",
      [['setup', 'js']],
    ],
    [
      'foreignObject does not switch raw token dispatch before parsing its child',
      "<template><svg><foreignObject><script>{{ '</script></template>' }}</script></foreignObject></svg></template><script setup>«real()»</script>",
      [['setup', 'js']],
    ],
    [
      'raw SVG script restores XML mode before the next sibling',
      "<template><svg><foreignObject><div><i/></div></foreignObject><script>first()</script><script>{{ '</script></template>' }}</script></svg></template><script setup>«real()»</script>",
      [['setup', 'js']],
    ],
    ...['text/html', 'text/htm&#108;', 'application&sol;xhtml&plus;xml'].map(
      (encoding): [string, string, readonly KindAndLanguage[]] => [
        `MathML annotation applies HTML mode for ${encoding}`,
        `<template><math><annotation-xml encoding="${encoding}"><div><i/></div><script>const x = '{{';</script></annotation-xml></math></template><script setup>«real()»</script>`,
        [['setup', 'js']],
      ],
    ),
    [
      'other MathML annotation encodings preserve XML traversal',
      '<template><math><annotation-xml encoding="text/html&amp;"><div><i/></div><script>{{ "</script></template>" }}</script></annotation-xml></math></template><script setup>«real()»</script>',
      [['setup', 'js']],
    ],
    [
      'root interpolation with a fake normal script',
      "{{ '<script>decoy()</script>' }}<script setup>«real()»</script>",
      [['setup', 'js']],
    ],
    [
      'DOCTYPE quoted identifiers with a decoy script',
      '<!DoCtYpE html PUBLIC \'a> <script>decoy()</script>\' "b><script>other()</script>"><script setup>«real()»</script>',
      [['setup', 'js']],
    ],
    [
      'numeric references normalize language before comparing a script pair',
      '<script lang=&#116;s>«first()»</script><script setup lang="&#x74;&#x73;">«second()»</script>',
      [
        ['normal', 'ts'],
        ['setup', 'ts'],
      ],
    ],
    [
      'hexadecimal and semicolonless decimal language references',
      '<script lang="&#X6a&#115">«run()»</script>',
      [['normal', 'js']],
    ],
    [
      'unknown, nested and out-of-range language references remain unsupported',
      '<script lang="&js;">ignored()</script><script lang="&#38;#106;s">ignored()</script><script lang="&#1114112;s">ignored()</script>',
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
      'unbounded dynamic argument',
      '<template><div :[a<b="value"/></template><script>run()</script>',
      /Unterminated Vue dynamic directive argument/u,
    ],
    [
      'unbounded quoted DOCTYPE',
      '<!DOCTYPE html SYSTEM "a><script>decoy()</script>',
      /Unterminated Vue DOCTYPE/u,
    ],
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
    [
      'duplicate top-level template',
      '<template><div/></template><script>run()</script><template><p/></template>',
      /Duplicate Vue template block/u,
    ],
    [
      'duplicate empty or external template',
      '<template/><template src="./page.html"></template><script>run()</script>',
      /Duplicate Vue template block/u,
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

it.each(['jsx', 'tsx'])('selects both %s spans only under the Vue JSX transform', (language) => {
  const first = '\r\nconst icon = <i/>;\r\n';
  const second = 'const view = <div/>;';
  const source =
    '\uFEFF<!-- 😺 -->\r\n<script lang="' +
    language +
    '">' +
    first +
    '</script><script setup lang="' +
    language +
    '">' +
    second +
    '</script>';
  expect(collectVueScriptSpans(source)).toEqual([]);
  expect(collectVueScriptSpans(source, undefined, true)).toEqual([
    {
      kind: 'normal',
      language,
      start: source.indexOf(first),
      end: source.indexOf(first) + first.length,
    },
    {
      kind: 'setup',
      language,
      start: source.indexOf(second),
      end: source.indexOf(second) + second.length,
    },
  ]);
});
it.each([
  '<script lang="jsx">x</script><script setup lang="tsx">y</script>',
  '<script lang="jsx" lang="coffee">x</script>',
  '<script lang="jsx" setup src="pkg"/>',
  '<script lang="tsx" src="pkg">export default {}</script>',
  '<script src="pkg">import "another"</script>',
  '<script src="one"/><script src="two"/>',
  '<script src="one" src="two"/>',
  '<script src="pkg"/><script setup lang="jsx">x</script>',
  '<script lang="tsx">x',
])('rejects ambiguous or malformed Vue scripts %s', (source) => {
  expect(() => collectVueScriptSpans(source, undefined, true)).toThrow(VueScriptError);
});
