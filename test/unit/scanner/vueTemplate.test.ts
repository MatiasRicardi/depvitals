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
