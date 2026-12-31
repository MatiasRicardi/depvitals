import type { FrameworkInputs, VueAutoImportConfig } from '../config/frameworkInputs.js';
import { isLiteralBinding } from '../config/literalConfig.js';
import {
  jsonPointer,
  type FrameworkEvidence,
  type FrameworkProof,
  type SourceEvidence,
} from '../core/evidence.js';
import {
  collectFreeValueReferences,
  collectTypeScriptErasure,
  createSourcePositioner,
  ModuleSpecifierError,
} from '../scanner/moduleSpecifiers.js';
import type { VueScriptSpan } from '../scanner/vueScriptSpans.js';
import type { ProjectManifest } from '../scanner/projectManifest.js';

type Mapping = { owner: string; exported: string; proof: FrameworkProof };
type VueAutoImports = {
  bindings: ReadonlyMap<string, Mapping>;
  template: boolean;
  sfc: boolean;
  configFile: string;
  oxc: boolean;
  sfcOxc: boolean;
};
const verified = new Map([
  ['vue', 'ref'],
  ['vue-router', 'useRouter'],
  ['pinia', 'defineStore'],
]);

// Preset names that can compete with an explicit alias. Only the three
// verified exports above can produce evidence.
const presetNames: ReadonlyMap<string, readonly string[]> = new Map([
  [
    'vue',
    `EffectScope computed createApp customRef defineAsyncComponent defineComponent
    effectScope getCurrentInstance getCurrentScope h inject isProxy isReactive isReadonly
    isRef markRaw nextTick onActivated onBeforeMount onBeforeUnmount onBeforeUpdate
    onDeactivated onErrorCaptured onMounted onRenderTracked onRenderTriggered onScopeDispose
    onServerPrefetch onUnmounted onUpdated onWatcherCleanup provide reactive readonly
    ref resolveComponent shallowReactive shallowReadonly shallowRef toRaw toRef toRefs
    toValue triggerRef unref useAttrs useCssModule useCssVars useId useModel useSlots
    useTemplateRef watch watchEffect watchPostEffect watchSyncEffect
    Component Slot Slots ComponentPublicInstance ComputedRef DirectiveBinding
    ExtractDefaultPropTypes ExtractPropTypes ExtractPublicPropTypes InjectionKey PropType
    Ref MaybeRef MaybeRefOrGetter VNode WritableComputedRef`.split(/\s+/u),
  ],
  [
    'pinia',
    `acceptHMRUpdate createPinia defineStore getActivePinia mapActions mapGetters
    mapState mapStores mapWritableState setActivePinia setMapStoreSuffix storeToRefs`.split(/\s+/u),
  ],
  ['vue-router', `onBeforeRouteLeave onBeforeRouteUpdate useLink useRoute useRouter`.split(/\s+/u)],
]);

function importBindings(
  config: VueAutoImportConfig,
  declared: ReadonlySet<string>,
): ReadonlyMap<string, Mapping> | undefined {
  const imports = config.options['imports'];
  const entries: readonly unknown[] = Array.isArray(imports) ? imports : [imports];
  const candidates = new Map<string, Mapping>();
  const seen = new Set<string>();
  function add(owner: string, exported: string, local: string, proof: FrameworkProof): void {
    if (seen.has(local)) candidates.delete(local);
    else if (verified.get(owner) === exported && declared.has(owner))
      candidates.set(local, { owner, exported, proof });
    seen.add(local);
  }
  for (const [index, entry] of entries.entries()) {
    const pointer = Array.isArray(imports) ? '/' + String(index) : '';
    if (typeof entry === 'string') {
      const name = verified.get(entry);
      const proof = config.proofs.get(pointer);
      if (!name || !proof) return undefined;
      for (const presetName of presetNames.get(entry) ?? [])
        add(entry, presetName, presetName, proof);
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
    for (const [owner, exports] of Object.entries(entry as Record<string, unknown>)) {
      const proof = config.proofs.get(pointer + jsonPointer(owner));
      // The other custom preset form uses the keys from and imports.
      if (!proof || owner === 'from' || owner === 'imports' || !Array.isArray(exports))
        return undefined;
      for (const item of exports as unknown[]) {
        const pair: readonly unknown[] =
          typeof item === 'string' ? [item, item] : Array.isArray(item) ? item : [];
        const [exported, local] = pair;
        if (
          pair.length !== 2 ||
          typeof exported !== 'string' ||
          typeof local !== 'string' ||
          !isLiteralBinding(local)
        )
          return undefined;
        add(owner, exported, local, proof);
      }
    }
  }
  return candidates;
}

export function vueAutoImports(
  manifest: ProjectManifest,
  inputs: FrameworkInputs,
): VueAutoImports | undefined {
  const vite = inputs.selected.find((input) => input.family === 'vite');
  const config = vite?.vueAutoImport;
  if (
    !vite ||
    !config ||
    'root' in vite.document ||
    'resolve' in vite.document ||
    'esbuild' in vite.document
  )
    return undefined;
  const groups = [
    manifest.dependencies,
    manifest.devDependencies,
    manifest.optionalDependencies,
    manifest.peerDependencies,
  ];
  const versions = (name: string): string[] =>
    groups.map((group) => group[name]).filter((version) => version !== undefined);
  const autoImport = versions('unplugin-auto-import');
  if (!autoImport.length || autoImport.some((version) => version !== '19.3.0')) return undefined;
  // File filters, resolvers and directory scans can change or replace the
  // selected binding. Keep this proof within the default transform.
  const { options } = config;
  if (Object.keys(options).some((key) => !['imports', 'dts', 'vueTemplate'].includes(key)))
    return undefined;
  const template = options['vueTemplate'];
  const dts = options['dts'];
  if (template !== undefined && typeof template !== 'boolean') return undefined;
  if (dts !== undefined && typeof dts !== 'boolean' && dts !== 'auto-imports.d.ts')
    return undefined;
  const bindings = importBindings(config, manifest.declaredDependencyNames);
  if (!bindings?.size) return undefined;
  const vueCalls = vite.calls.filter((call) => call.specifier === '@vitejs/plugin-vue');
  const sfc = vueCalls.length === 1 && Object.keys(vueCalls[0]?.options ?? {}).length === 0;
  // Only the known default Oxc path can credit names that esbuild would qualify.
  const viteVersions = versions('vite');
  const oxc =
    !('oxc' in vite.document) &&
    viteVersions.length > 0 &&
    viteVersions.every((version) => /^[~^]?8(?:\.(?:0|[1-9]\d*)){0,2}$/u.test(version.trim()));
  const pluginVersions = versions('@vitejs/plugin-vue');
  // Vue's SFC plugin selects its own TypeScript transform. Version 6.0.8
  // selects Oxc when Vite supplies it.
  const sfcOxc =
    oxc &&
    pluginVersions.length > 0 &&
    pluginVersions.every((version) => /^[~^]?6\.0\.8$/u.test(version.trim()));
  return { bindings, template: sfc && template === true, sfc, configFile: vite.file, oxc, sfcOxc };
}

export function vueApiEvidence(
  file: string,
  bindings: VueAutoImports['bindings'],
  items: Iterable<{ readonly selector: string; readonly position: SourceEvidence['position'] }>,
): FrameworkEvidence[] {
  const facts: FrameworkEvidence[] = [];
  for (const { selector, position } of items) {
    const mapping = bindings.get(selector);
    if (!mapping) continue;
    facts.push({
      kind: 'framework',
      rule: 'vue.api',
      owner: mapping.owner,
      selector: mapping.exported,
      origin: { file, selector, position },
      provider: mapping.proof,
    });
  }
  return facts;
}

// Vue's compiler consumes these bare calls before the API transform sees
// an identifier. They cannot establish an implicit provider within an SFC.
const vueMacros = new Set([
  'defineProps',
  'defineEmits',
  'defineExpose',
  'defineOptions',
  'defineSlots',
  'defineModel',
  'withDefaults',
]);

// Unimport checks raw substrings in the transformed module. Esbuild decodes
// escapes in runtime strings and untagged templates. Vue JSX preserves
// their raw escapes when it processes TSX through Babel.
export function vueApisDisabled(
  source: string,
  language?: VueScriptSpan['language'],
  vueJsx = false,
): boolean {
  const marker = /@(?:unimport|imports)-disable/gu;
  const occurrences = [...source.matchAll(marker)];
  if (language !== 'ts' && language !== 'tsx') return occurrences.length > 0;
  const babel = language === 'tsx' && vueJsx;
  const decodeText = !babel && source.includes('\\');
  if (!occurrences.length && !decodeText) return false;
  try {
    const { comments, types, decodedText } = collectTypeScriptErasure(
      source,
      language === 'tsx',
      decodeText,
    );
    if (decodedText.some((value) => marker.test(value))) return true;
    const stripped = [...types];
    for (const range of comments) {
      const text = source.slice(range.offset, range.endOffset);
      if (text[2] === '!' || /@(?:license|preserve)\b/u.test(text)) {
        if (marker.test(text)) return true;
      } else {
        stripped.push(range);
      }
    }
    stripped.sort((a, b) => a.offset - b.offset);
    let rangeIndex = 0;
    let strippedEnd = 0;
    for (const { index, 0: text } of occurrences) {
      let range = stripped[rangeIndex];
      while (range !== undefined && range.offset <= index) {
        strippedEnd = Math.max(strippedEnd, range.endOffset);
        rangeIndex++;
        range = stripped[rangeIndex];
      }
      if (index + text.length > strippedEnd) return true;
    }
    return false;
  } catch (error) {
    if (error instanceof ModuleSpecifierError) return true;
    throw error;
  }
}

export function vueApiScriptEvidence(
  file: string,
  source: string,
  bindings: VueAutoImports['bindings'],
  spans?: readonly VueScriptSpan[],
  options: { oxc?: boolean; vueJsx?: boolean } = {},
): FrameworkEvidence[] {
  const parts =
    spans ??
    ([
      {
        kind: 'normal',
        start: 0,
        end: source.length,
        language: /\.tsx?$/u.test(file)
          ? file.endsWith('.tsx')
            ? 'tsx'
            : 'ts'
          : file.endsWith('.jsx')
            ? 'jsx'
            : 'js',
      },
    ] satisfies readonly VueScriptSpan[]);
  const names = new Set(bindings.keys());
  if (!names.size || ![...names].some((name) => source.includes(name))) return [];
  const found: { offset: number; selector: string }[] = [];
  try {
    const scripts = parts.map(({ start, end, language, kind }) => ({
      start,
      kind,
      ...collectFreeValueReferences(
        source.slice(start, end),
        names,
        language === 'ts' || language === 'tsx',
        language === 'jsx' || language === 'tsx',
        !options.oxc || (language === 'tsx' && options.vueJsx === true),
      ),
    }));
    const normal = scripts.find((script) => script.kind === 'normal');
    const setup = scripts.find((script) => script.kind === 'setup');
    for (const { start, kind, references } of scripts) {
      // The normal block encloses setup. Setup value bindings stay inside
      // that function, while Vue hoists its explicit imports to module scope.
      const outer = kind === 'setup' ? normal?.bindings : setup?.imports;
      for (const { offset, selector } of references)
        if (!(spans && kind === 'setup' && vueMacros.has(selector)) && !outer?.has(selector))
          found.push({ offset: start + offset, selector });
    }
  } catch (error) {
    // The scoped API probe is optional. Ordinary import analysis owns source errors.
    if (error instanceof ModuleSpecifierError) return [];
    throw error;
  }
  const position = createSourcePositioner(source);
  return vueApiEvidence(
    file,
    bindings,
    found
      .sort((a, b) => a.offset - b.offset)
      .map(({ offset, selector }) => ({ selector, position: position(offset) })),
  );
}

const header = `/* eslint-disable */
/* prettier-ignore */
// @ts-nocheck
// noinspection JSUnusedGlobalSymbols
// Generated by unplugin-auto-import
// biome-ignore lint: disable
export {}
declare global {
`;
const declaration = /^ {2}const [A-Za-z_$][\w$]*: typeof import\('[^']+'\)(?:\['[^']+'\])?$/u;
const templateDeclaration =
  /^ {4}readonly [A-Za-z_$][\w$]*: UnwrapRef<typeof import\('[^']+'\)(?:\['[^']+'\])?>$/u;

/** The complete generated declaration grammar is required even at the default path. */
export function generatedVueAutoImports(source: string): boolean {
  const normalized = source.replaceAll('\r\n', '\n');
  if (!normalized.startsWith(header)) return false;
  const lines = normalized.slice(header.length).trimEnd().split('\n');
  let i = 0;
  while (declaration.test(lines[i] ?? '')) i++;
  if (lines[i++] !== '}') return false;
  if (lines[i] === '// for type re-export') {
    if (lines[++i] !== 'declare global {') return false;
    i++;
    while (lines[i] === '  // @ts-ignore') {
      if (!/^ {2}export type \{ [\w$, ]+ \} from '[^']+'$/u.test(lines[++i] ?? '')) return false;
      if (!/^ {2}import\('[^']+'\)$/u.test(lines[++i] ?? '')) return false;
      i++;
    }
    if (lines[i++] !== '}') return false;
  }
  if (lines[i] === '') i++;
  if (lines[i] === '// for vue template auto import') {
    if (
      lines[++i] !== "import { UnwrapRef } from 'vue'" ||
      lines[++i] !== "declare module 'vue' {" ||
      lines[++i] !== '  interface GlobalComponents {}' ||
      lines[++i] !== '  interface ComponentCustomProperties {'
    )
      return false;
    i++;
    while (templateDeclaration.test(lines[i] ?? '')) i++;
    if (lines[i++] !== '  }' || lines[i++] !== '}') return false;
  }
  return i === lines.length;
}
