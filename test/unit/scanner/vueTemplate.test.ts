import { expect, it } from 'vitest';
import { collectVueTemplateOccurrences as collect } from '../../../src/scanner/vueTemplate.js';
import { collectVueScriptSpans, VueScriptError } from '../../../src/scanner/vueScriptSpans.js';

function names(markup: string, script = ''): string[] {
  return collect('<template>' + markup + '</template>' + script).map((item) => item.name);
}

it('retains original quoted expression, directive and tag positions in source order', () => {
  const source =
    '\uFEFF<!-- 😺 -->\r\n<template>\r\n  <el-button v-focus-trap:x.stop="ref(item)" :title="user.name" v-if="ok">\r\n  {{ useRouter().currentRoute }}<ElButton/>\r\n  </el-button></template>';
  const entries = collect(source);
  expect(entries.map(({ kind, name, selector }) => [kind, name, selector])).toEqual([
    ['component', 'ElButton', 'el-button'],
    ['directive', 'vFocusTrap', 'focus-trap'],
    ['identifier', 'ref', 'ref'],
    ['identifier', 'item', 'item'],
    ['identifier', 'user', 'user'],
    ['identifier', 'ok', 'ok'],
    ['identifier', 'useRouter', 'useRouter'],
    ['component', 'ElButton', 'ElButton'],
  ]);
  let cursor = 0;
  for (const item of entries) {
    const start = source.indexOf(item.selector, cursor);
    const lines = source.slice(0, start).split('\r\n');
    expect(item.start).toBe(start);
    expect(item.end).toBe(start + item.selector.length);
    expect(item.position).toEqual({
      offset: start,
      line: lines.length,
      column: (lines.at(-1)?.length ?? 0) + 1,
    });
    cursor = item.end;
  }
});

it('keeps repeated occurrences and preserves script boundaries regardless of block order', () => {
  const source =
    '<script setup lang="ts">const count = 0;</script><template><ElButton @click="count++">{{count}}</ElButton><el-button/><ElButton/></template>';
  const spans = collectVueScriptSpans(source);
  expect(collect(source).map((x) => x.selector)).toEqual(['ElButton', 'el-button', 'ElButton']);
  expect(collectVueScriptSpans(source)).toEqual(spans);
  expect(collect('<template><ElButton/></template>')[0]?.position).toEqual({
    offset: 11,
    line: 1,
    column: 12,
  });
});

it.each([
  ['<template lang="pug">ElButton {{ ref() }}</template>'],
  ['<template src="./view.html"><ElButton/></template>'],
  ['<template v-pre><ElButton/>{{ref()}}</template>'],
  ['<docs><ElButton/></docs><style>ref()</style>'],
  [
    '<template><!-- <ElButton/> -->ElButton ref() <div title="ref()"/><span v-pre><ElButton/>{{ref()}}</span></template>',
  ],
  [
    '<template><component :is="ElButton"/><component is="el-button"/><Foo.Bar/><div :[name]="value" @[event]="act"/></template>',
  ],
  [
    '<template><transition><keep-alive><slot/><Teleport to="body"/></keep-alive></transition><svg><g><path/><circle/></g></svg><math><mi>x</mi></math></template>',
  ],
  ['<template><script>ref()</script><style>.x{}</style></template>'],
  [
    '<template><div :title="\'ref()\'" v-bind:data="&quot;ref&quot;"/>{{ /ref/.test("ref") }}</template>',
  ],
  ['<template><div :title="ref(">{{ "unfinished }}</div></template>'],
])('ignores inert or unsupported markup: %s', (source) => {
  expect(collect(source)).toEqual([]);
});

it('restores v-for bindings after nested scopes and evaluates its RHS and v-if in the parent', () => {
  expect(
    names(
      '<ul><li v-if="ref" v-for="({item: ref}, i) of rows" :key="i">{{ref}}<template v-for="ref in ref.items"><el-button :label="ref"/>{{useRouter()}}</template>{{ref}}</li></ul>{{ref}}',
    ),
  ).toEqual(['ref', 'rows', 'ElButton', 'useRouter', 'ref']);
});
it('binds slot props only in descendants of their own slot', () => {
  expect(
    names(
      '<Panel :item="ref"><template #default="{ value: ref, useRouter }">{{ref()}} {{useRouter()}} {{defineStore()}}</template><template v-slot:other="ref">{{ref}}</template>{{ref()}}</Panel>',
    ),
  ).toEqual(['Panel', 'ref', 'defineStore', 'ref']);
});
it('does not leak loop or malformed aliases across siblings and self-closing nodes', () => {
  expect(
    names(
      '<ElButton v-for="ElButton in buttons"/><div v-for="??"><Hidden/>{{ref}}</div><ElButton/>{{ref}}',
    ),
  ).toEqual(['buttons', 'ElButton', 'ref']);
});
it('ignores member names, object keys, literals, comments and callback bindings', () => {
  expect(
    names(
      '<div @click="handle($event)" :class="{ ref: state.ref, useRouter: obj?.useRouter, ok: ready }">{{items.map(ref => ref(item)) + ref()}} {{ xs.map(({id: ref}) => ref + outer) }} {{ /* ref() */ flag ? left : right }}</div>',
    ),
  ).toEqual([
    'handle',
    'state',
    'obj',
    'ready',
    'items',
    'item',
    'ref',
    'xs',
    'outer',
    'flag',
    'left',
    'right',
  ]);
});
it('handles RCDATA interpolation, shorthand and literal dynamic arguments conservatively', () => {
  expect(
    names(
      '<textarea>ref() {{ref()}}</textarea><input :value v-model="form.name"/><div v-focus:arg="choice" v-show="visible"/>',
    ),
  ).toEqual(['ref', 'value', 'form', 'vFocus', 'choice', 'visible']);
});
it('respects renamed imports, setup destructuring, directives and value versus type bindings', () => {
  const script = `<script setup lang="ts">
 import Local, {ElButton as Alias, type Other} from 'ui';
 import type {TypeCard} from 'types';
 import {ref as localRef} from 'vue';
 const {key: useRouter} = services;
 const vFocus = {}; function defineStore() {}
 </script>`;
  expect(
    names(
      '<Local/><Alias/><el-button/><TypeCard/><Other/><div v-focus>{{ref(localRef)}} {{useRouter()}} {{defineStore()}}</div>',
      script,
    ),
  ).toEqual(['ElButton', 'TypeCard', 'Other', 'ref']);
});
it('recognizes literal options registrations and the SFC name', () => {
  const sfc = `<template><el-button/><MyView/><Badge/><Other v-focus>{{ref()}} {{free()}}</Other></template>
 <script>export default defineComponent({components:{'el-button': Custom,Badge},directives:{focus},methods:{ref(){}}})</script>`;
  expect(collect(sfc, { file: 'src/my-view.vue' }).map((x) => x.name)).toEqual(['Other', 'free']);
});
it('retains the SFC error boundary and discards unsupported expressions', () => {
  expect(() => collect('<template><ElButton/></template><template/>')).toThrow(VueScriptError);
  expect(() => collect('<template>{{ref()</template>')).toThrow(VueScriptError);
  expect(names('<div>{{"bad}}</div><Good/>')).toEqual(['Good']);
});
it('walks deeply nested templates without a recursive stack', () => {
  expect(names('<div>'.repeat(4000) + '<el-button/>' + '</div>'.repeat(4000))).toEqual([
    'ElButton',
  ]);
});

it.each([
  'defineProps({msg:String, ref:Function})',
  'defineProps<{msg:string; ref?: () => void}>()',
  "defineProps(['msg','ref'])",
  "defineOptions({props:['msg','ref']})",
])('excludes local Vue props from %s', (setup) => {
  expect(
    names('{{msg}} {{ref()}} {{useRouter()}}', '<script setup lang="ts">' + setup + '</script>'),
  ).toEqual(['useRouter']);
});

it('limits options bindings to directly returned setup and data fields', () => {
  const script = `<script>export default {
 setup(){const nested=()=>{return {useRouter}};return {ref: localRef,inc,dec}},
 data(){return {count:0}},
 computed:{total(){return 1}}
 }</script>`;
  expect(
    names(
      '<button @click="inc()">{{ref(count)}} {{dec()}} {{total}} {{useRouter()}}</button>',
      script,
    ),
  ).toEqual(['useRouter']);
});

it('keeps the same scope visible after closing a v-pre region and nested slots', () => {
  expect(
    names(
      '<div v-for="ref of refs"><span v-pre>{{ref}}</span><template #default="{ref}">{{ref}}</template>{{ref}}</div>{{ref}}',
    ),
  ).toEqual(['refs', 'ref']);
});

it('only exposes module locals alongside script setup', () => {
  const script = "<script>import {ElButton} from 'ui'; const helper=1; export default {}</script>";
  const template = '<ElButton/>{{helper}}';
  expect(names(template, script)).toEqual(['ElButton', 'helper']);
  expect(names(template, script + '<script setup>const x=1</script>')).toEqual([]);
});
it('ends declarations at implicit statement boundaries', () => {
  expect(
    names(
      '{{local}} {{NotLocal}} {{second}}',
      '<script setup>const local = 1\nfoo(), NotLocal\nconst first =\nfoo(),\nsecond=2</script>',
    ),
  ).toEqual(['NotLocal']);
});
it('keeps callback scopes inside conditional branches and across template strings', () => {
  expect(names('{{ flag ? ref => ref : ref() }} {{ flag ? x => ok ? x : x : x }}')).toEqual([
    'flag',
    'ref',
    'flag',
    'ok',
    'x',
  ]);
  expect(names('{{ items.map(ref => `${ref} ${outer}`) }}')).toEqual(['items', 'outer']);
});
it('reads binding keys and defaults at original offsets', () => {
  const source =
    '<template><Panel v-slot="{[key]: item = fallback}">{{item}} {{items.map((item = makeItem()) => item)}}<b v-for="({id = init}, i) in rows">{{id+i}}</b></Panel></template>';
  const entries = collect(source);
  expect(entries.map((x) => x.name)).toEqual([
    'Panel',
    'key',
    'fallback',
    'items',
    'makeItem',
    'init',
    'rows',
  ]);
  for (const x of entries) expect(source.slice(x.start, x.end)).toBe(x.name);
});
it('keeps empty pattern scopes transparent', () => {
  expect(
    names(
      '<Panel v-slot="{}"><Other/></Panel><b v-for="[] in rows">{{free}}</b>{{xs.map(({})=>free)}}',
    ),
  ).toEqual(['Panel', 'Other', 'rows', 'free', 'xs', 'free']);
});
it('scopes object method names and parameters', () => {
  expect(
    names(
      '<Widget :config="{ format(value) { return value } }" :data="{foo(arg){return arg + outer}}"/>',
    ),
  ).toEqual(['Widget', 'outer']);
});
it('skips TS assertions and generic arguments, retaining value arguments', () => {
  expect(
    names(
      '{{ (foo as Bar).x }} {{fn<Type>(arg)}} {{run&lt;Other&gt;(val)}}',
      '<script setup lang="ts">const foo=1</script>',
    ),
  ).toEqual(['fn', 'arg', 'run', 'val']);
});
it('retains normalized names alongside their exact source spellings', () => {
  const source = '<template><div :text-content/>{{ \\u0072ef() }}</template>';
  expect(collect(source).map((x) => [x.name, x.selector, source.slice(x.start, x.end)])).toEqual([
    ['textContent', 'text-content', 'text-content'],
    ['ref', '\\u0072ef', '\\u0072ef'],
  ]);
  expect(names('<div :text-content/>', '<script setup>const textContent=1</script>')).toEqual([]);
});
it.each([
  'methods:{async save(){}}',
  'async setup(){return {save}}',
  'data:function(){return {save:1}}',
  'data:()=>({save:1})',
  'setup:async ()=>{return {save}}',
  "inject:['save']",
  "inject:{save:'remote'}",
])('exposes %s', (opt) => {
  expect(names('{{save}} {{remote}}', '<script>export default {' + opt + '}</script>')).toEqual([
    'remote',
  ]);
});
it.each([
  'defineProps<{readonly msg:string}>()',
  'const props=withDefaults(defineProps<{msg?:string}>(),{msg:"hi"})',
  'interface Props {msg:string}; defineProps<Props>()',
  'type Props={msg:string}; type Alias=Props;defineProps<Alias>()',
])('resolves fields of %s', (setup) => {
  expect(names('{{msg}} {{other}}', '<script setup lang="ts">' + setup + '</script>')).toEqual([
    'other',
  ]);
});
it('normalizes declared props', () => {
  expect(
    names('{{fooBar}} {{other}}', "<script>export default {props:['foo-bar']}</script>"),
  ).toEqual(['other']);
});

it('preserves method parameters through statements and typed callback arguments', () => {
  expect(names('<div :data="{format(arg){use(arg);return arg + outer}}"/>')).toEqual([
    'use',
    'outer',
  ]);
  expect(
    names('{{xs.map((x: Foo)=>x+bar)}}', '<script setup lang="ts">const n=1</script>'),
  ).toEqual(['xs', 'bar']);
});
it('distinguishes literal member names from modifiers and stops cyclic aliases', () => {
  expect(
    names(
      '{{async}} {{readonly}} {{free}}',
      '<script setup lang="ts">defineProps<{async:string;readonly:string}>()</script>',
    ),
  ).toEqual(['free']);
  expect(
    names('{{free}}', '<script setup lang="ts">type A=B;type B=A;defineProps<A>()</script>'),
  ).toEqual(['free']);
});

it('keeps control conditions visible alongside object methods named after keywords', () => {
  expect(names('{{ items.map(item => { if (ready) { use(item) } }) }}')).toEqual([
    'items',
    'ready',
    'use',
  ]);
  expect(names('{{ items.map(item => { while (check(item)) { use(item) } }) }}')).toEqual([
    'items',
    'check',
    'use',
  ]);
  expect(names('<div :data="{ if(ready) { return ready + outer } }"/>')).toEqual(['outer']);
});

it.each([
  'function\n named() {}',
  'class\n Named {}',
  'class Named\n extends Base {}',
  'class extends\n Base {}',
])('keeps later bindings after a multiline %s head', (head) => {
  expect(
    names(
      '{{second}} {{outside}}',
      '<script setup>const first = ' + head + ', second = 1\nfoo(), outside</script>',
    ),
  ).toEqual(['outside']);
});

it('distinguishes a multiline class body from a statement after a property access', () => {
  expect(
    names(
      '{{second}} {{outside}}',
      '<script setup>const first = class Named\n{}, second = obj.function\nfoo(), outside</script>',
    ),
  ).toEqual(['outside']);
});

it('binds multiline object accessors without hiding conditions', () => {
  expect(
    names('<div :data="{ set\nvalue(arg) { use(arg) }, get\nother(){return source} }"/>'),
  ).toEqual(['use', 'source']);
});

it.each(['keyof\nShape', 'readonly\nstring[]', 'unique\nsymbol'])(
  'continues variable annotations after %s',
  (type) => {
    expect(
      names(
        '{{second}} {{outside}}',
        '<script setup lang="ts">let first: ' + type + ', second=1\nfoo(), outside</script>',
      ),
    ).toEqual(['outside']);
  },
);

it.each([
  'data(): { x: number } { return { x: 1 } }',
  'setup(): State { return { x } }',
  'setup: (): {x: number} => ({ x: 1 })',
  'data: function(): State { return {x:1} }',
  'async setup(): Promise<{x:number}> { return {x:1} }',
])('exposes only runtime return keys from %s', (option) => {
  expect(
    names(
      '{{x}} {{other}}',
      '<script lang="ts">export default {' + option + ', unrelated(){return {other}}}</script>',
    ),
  ).toEqual(['other']);
});

it('keeps named expressions private while exposing actual declarations', () => {
  const script =
    '<script setup>const fn = function inside(){}; const cls = class Inside {}; const task = async function hidden(){}; function visible(){} class Local{} </script>';
  expect(
    names('{{inside}} <Inside/> {{Inside}} {{hidden}} {{visible}} <Local/> {{fn}} {{cls}}', script),
  ).toEqual(['inside', 'Inside', 'Inside', 'hidden']);
});

it.each([
  "defineModel('title')",
  "defineModel<string>('title', {required:true})",
  'defineModel()',
  'defineModel<string>(opts)',
  'defineModel<number>({default:0})',
])('exposes the prop declared by %s', (call) => {
  expect(
    names(
      '{{title}} {{modelValue}} {{other}}',
      '<script setup lang="ts">const model=' + call + '</script>',
    ),
  ).toEqual([call.includes('title') ? 'modelValue' : 'title', 'other']);
});

it('keeps generic calls intact in parameter and slot defaults', () => {
  expect(
    names(
      '{{xs.map((x = get<A,B>(fallback)) => x)}}<div v-slot="{ value = get<A,B>(other) }">{{value}}</div>',
      '<script setup lang="ts">const local=1</script>',
    ),
  ).toEqual(['xs', 'get', 'fallback', 'get', 'other']);
});

it('keeps a runtime identifier named readonly separate from type operators', () => {
  expect(
    names(
      '{{outside}}',
      '<script setup lang="ts">const first: string = readonly\nfoo(), outside</script>',
    ),
  ).toEqual(['outside']);
});
it('does not register keys from an annotation or nested callback', () => {
  expect(
    names(
      '{{local}} {{typeOnly}} {{nested}}',
      '<script lang="ts">export default {setup: (): {local: number; typeOnly?: string} => {const f=()=>{return {nested}};return {local:1}}}</script>',
    ),
  ).toEqual(['typeOnly', 'nested']);
});
