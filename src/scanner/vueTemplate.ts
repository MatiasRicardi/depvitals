import type { SourceEvidence } from '../core/evidence.js';
import {
  collectModuleSpecifiers,
  createSourcePositioner,
  indexClosingDelimiters,
  moduleVariables,
  ModuleSpecifierError,
  type Token,
} from './moduleSpecifiers.js';
import {
  collectVueScriptSpans,
  type VueTemplateAttribute,
  type VueTemplateVisitor,
} from './vueScriptSpans.js';

type Candidate = {
  kind: 'component' | 'directive' | 'identifier';
  name: string;
  selector: string;
  start: number;
  end: number;
};
export type VueTemplateOccurrence = Candidate & {
  position: SourceEvidence['position'];
};

function words(value: string): Set<string> {
  return new Set(value.trim().split(/\s+/u));
}

// Native spellings are case sensitive. <Button> can be a component.
const native = words(`
html body base head link meta style title address article aside footer header h1 h2 h3 h4 h5 h6 hgroup main nav section search
blockquote dd div dl dt figcaption figure hr li menu ol p pre ul a abbr b bdi bdo br cite code data dfn em i kbd mark q rp rt ruby s samp small span strong sub sup time u var wbr
area audio img map track video embed iframe object param picture portal source canvas noscript script del ins caption col colgroup table tbody td tfoot th thead tr
button datalist fieldset form input label legend meter optgroup option output progress select textarea details dialog summary template slot
svg animate animateMotion animateTransform circle clipPath defs desc ellipse feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feImage feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile feTurbulence filter foreignObject g image line linearGradient marker mask metadata mpath path pattern polygon polyline radialGradient rect set stop switch symbol text textPath tspan use view
math maction maligngroup malignmark menclose merror mfenced mfrac mglyph mi mlabeledtr mlongdiv mmultiscripts mn mo mover mpadded mphantom mprescripts mroot mrow ms mscarries mscarry msgroup msline mspace msqrt msrow mstack mstyle msub msubsup msup mtable mtd mtext mtr munder munderover semantics annotation annotation-xml
`);
const builtins = words(
  'Component Slot Template Teleport Suspense KeepAlive BaseTransition Transition TransitionGroup',
);
const directives = words(
  'bind on model html text show if else else-if for slot pre once memo cloak',
);
const reserved = words(
  'true false null undefined this typeof void delete new instanceof in of return await async yield throw function class const let var if else for while switch case default break continue try catch finally import export super as satisfies NaN Infinity Math Date Array Object Map Set JSON Number String Boolean RegExp BigInt Intl console parseInt parseFloat isNaN isFinite encodeURI decodeURI encodeURIComponent decodeURIComponent $event',
);

function pascal(value: string): string {
  return value.replace(/(?:^|-)([a-zA-Z0-9_])/gu, (_, c: string) => c.toUpperCase());
}
function text(t: Token | undefined): string | undefined {
  return t?.kind === 'identifier' || t?.kind === 'punct' ? t.value : undefined;
}
function key(t: Token | undefined): string | undefined {
  return t?.kind === 'identifier' || t?.kind === 'string' ? t.value : undefined;
}
function lex(source: string, typescript = false, jsx = false): readonly Token[] {
  let result: readonly Token[] = [];
  collectModuleSpecifiers(source, {
    typescript,
    jsx,
    module: true,
    inspectTokens(tokens) {
      result = tokens;
    },
  });
  return result;
}

// A failed expression is opaque. It must not change the SFC boundary/error policy.
function expressionTokens(source: string): readonly Token[] | undefined {
  if (!source.trim() || /&(?:#\d+|#x[\da-f]+|[a-z]+);/iu.test(source)) return;
  try {
    const tokens = lex('(' + source + ')');
    const last = tokens.at(-1);
    if (last?.kind === 'punct' && last.matchingOpen === 0) return tokens;
  } catch (error) {
    if (!(error instanceof ModuleSpecifierError)) throw error;
  }
  return;
}

function aliases(value: string): Set<string> | undefined {
  const source = 'const [' + value + ']=[]';
  try {
    const tokens = lex(source);
    if (indexClosingDelimiters(tokens).get(1) !== tokens.length - 4) return;
    const bindings = moduleVariables(tokens, source);
    return bindings.size ? bindings : undefined;
  } catch (error) {
    if (!(error instanceof ModuleSpecifierError)) throw error;
  }
  return;
}

type Locals = { values: Set<string>; components: Set<string>; directives: Set<string> };
function register(locals: Locals, name: string): void {
  locals.values.add(name);
  locals.components.add(pascal(name));
}

// Examine direct keys only. A similarly named nested object does not register
// a component. Skip nested values using the scanner's delimiter index.
function scriptBindings(tokens: readonly Token[], source: string, locals: Locals): void {
  const close = indexClosingDelimiters(tokens);
  for (const name of moduleVariables(tokens, source)) register(locals, name);
  function fields(open: number, visit: (name: string, value: number) => void): void {
    const end = close.get(open);
    if (end === undefined || text(tokens[open]) !== '{') return;
    for (let i = open + 1; i < end; i++) {
      if (
        i === open + 1 ||
        text(tokens[i - 1]) === ',' ||
        text(tokens[i - 1]) === ';' ||
        (tokens[i]?.lineBreakBefore && [':', '?'].includes(text(tokens[i + 1]) ?? ''))
      ) {
        const name = key(tokens[i]);
        if (name) visit(name, i + 2);
      }
      i = close.get(i) ?? i;
    }
  }
  function props(open: number): void {
    if (text(tokens[open]) === '[') {
      const end = close.get(open) ?? open;
      for (let i = open + 1; i < end; i++) {
        const t = tokens[i];
        if (t?.kind === 'string') locals.values.add(t.value);
        i = close.get(i) ?? i;
      }
    } else fields(open, (name) => locals.values.add(name));
  }

  function options(open: number): void {
    fields(open, (option, value) => {
      if (option === 'name') {
        const name = key(tokens[value]);
        if (name) locals.components.add(pascal(name));
      } else if (option === 'props') props(value);
      else if (option === 'setup' || option === 'data') {
        // Only inspect a direct return from an object method. Nested
        // callbacks can return unrelated objects with the same keys.
        const args = value - 1;
        if (text(tokens[args]) !== '(') return;
        const body = (close.get(args) ?? -1) + 1;
        if (text(tokens[body]) !== '{') return;
        const end = close.get(body) ?? body;
        for (let j = body + 1; j < end; j++) {
          if (text(tokens[j]) === 'return' && !tokens[j + 1]?.lineBreakBefore)
            fields(j + 1, (name) => {
              register(locals, name);
            });
          j = close.get(j) ?? j;
        }
      } else if (['components', 'directives', 'methods', 'computed'].includes(option)) {
        fields(value, (name) => {
          if (option === 'components') locals.components.add(pascal(name));
          else if (option === 'directives') locals.directives.add('v' + pascal(name));
          else locals.values.add(name);
        });
      }
    });
  }

  for (const [i, t] of tokens.entries()) {
    if (t.kind !== 'identifier' || !t.topLevel) continue;
    let j = i + 1;
    if (t.value === 'function' || t.value === 'class' || t.value === 'enum') {
      if (text(tokens[j]) === '*') j++;
      const name = key(tokens[j]);
      if (name) register(locals, name);
    }
    if (t.value === 'import') {
      if (
        text(tokens[j]) === 'type' &&
        text(tokens[j + 1]) !== 'from' &&
        text(tokens[j + 1]) !== ','
      )
        continue;
      const first = tokens[j];
      if (first?.kind === 'identifier') {
        register(locals, first.value);
        if (text(tokens[++j]) !== ',') continue;
        j++;
      }
      if (text(tokens[j]) === '*' && text(tokens[j + 1]) === 'as') {
        const name = key(tokens[j + 2]);
        if (name) register(locals, name);
      }
      fields(j, (name, value) => {
        if (text(tokens[value - 1]) === 'as') name = key(tokens[value]) ?? name;
        else if (name === 'type' && tokens[value - 1]?.kind === 'identifier') return;
        register(locals, name);
      });
    }
    if (t.value === 'export' && text(tokens[j]) === 'default') {
      j++;
      if (text(tokens[j]) === 'defineComponent' && text(tokens[j + 1]) === '(') j += 2;
      options(j);
    } else if (t.value === 'defineOptions' && text(tokens[j]) === '(') options(j + 1);
    else if (t.value === 'defineProps' && (text(tokens[j]) === '(' || text(tokens[j]) === '<'))
      props(j + 1);
  }
}

class Template implements VueTemplateVisitor {
  readonly candidates: Candidate[] = [];
  private readonly scopes: string[][] = [];
  private readonly bound = new Map<string, number>();
  private opaque = 0;
  constructor(private readonly source: string) {}
  private bind(names: Set<string> | undefined): void {
    if (!names) {
      this.opaque = this.scopes.length;
      return;
    }
    for (const name of names) {
      this.scopes.at(-1)?.push(name);
      this.bound.set(name, (this.bound.get(name) ?? 0) + 1);
    }
  }
  close(): void {
    if (this.opaque === this.scopes.length) this.opaque = 0;
    for (const name of this.scopes.pop() ?? []) {
      const count = this.bound.get(name) ?? 0;
      if (count <= 1) this.bound.delete(name);
      else this.bound.set(name, count - 1);
    }
  }
  private add(kind: Candidate['kind'], selector: string, offset: number, name = selector): void {
    if (this.opaque || this.bound.has(name) || (kind === 'component' && this.bound.has(selector)))
      return;
    this.candidates.push({ kind, selector, name, start: offset, end: offset + selector.length });
  }
  open(tag: string, offset: number, attrs: readonly VueTemplateAttribute[]): void {
    this.scopes.push([]);
    if (this.opaque) return;
    if (new Set(attrs.map((attr) => attr.name)).size !== attrs.length) {
      this.bind(undefined);
      return;
    }
    const loop = attrs.find((a) => a.name === 'v-for');
    // v-if on the same node is evaluated before the loop establishes aliases.
    for (const attr of attrs)
      if (attr.name === 'v-if' || attr.name === 'v-else-if') this.value(attr);
    if (loop) {
      const match = typeof loop.value === 'string' && /\s(?:in|of)\s/u.exec(loop.value);
      if (!match || typeof loop.value !== 'string') {
        this.bind(undefined);
        return;
      }
      const lhs = loop.value.slice(0, match.index).trim();
      this.expression(
        loop.valueStart + match.index + match[0].length,
        loop.valueStart + loop.value.length,
      );
      this.bind(aliases(lhs.startsWith('(') && lhs.endsWith(')') ? lhs.slice(1, -1) : lhs));
    }
    const component = pascal(tag);
    if (
      !native.has(tag) &&
      !builtins.has(component) &&
      /^[A-Za-z][\w]*(?:-[\w]+)*$/u.test(tag) &&
      !attrs.some(
        (a) =>
          a.name === 'v-is' ||
          (a.name === 'is' && typeof a.value === 'string' && a.value.startsWith('vue:')),
      )
    )
      this.add('component', tag, offset, component);
    let slot: VueTemplateAttribute | undefined;
    for (const a of attrs) {
      if (a.name.startsWith('#') || /^v-slot(?:$|:)/u.test(a.name)) {
        slot = a;
        continue;
      }
      if (
        a.name.includes('[') ||
        ['v-if', 'v-else-if', 'v-for', 'v-is', ':is', 'v-bind:is'].includes(a.name)
      )
        continue;
      const directive = /^v-([a-zA-Z][\w-]*)(?:[.:]|$)/u.exec(a.name)?.[1];
      if (!directive && !/^[:@.]/u.test(a.name)) continue;
      if (directive && !directives.has(directive))
        this.add('directive', directive, a.offset + 2, 'v' + pascal(directive));
      if (a.value === true && /^:[$a-zA-Z_][$\w]*$/u.test(a.name))
        this.add('identifier', a.name.slice(1), a.offset + 1);
      else this.value(a);
    }
    if (slot && typeof slot.value === 'string' && slot.value.trim()) this.bind(aliases(slot.value));
  }
  private value(attr: VueTemplateAttribute): void {
    if (typeof attr.value === 'string')
      this.expression(attr.valueStart, attr.valueStart + attr.value.length);
  }
  expression(start: number, end: number): void {
    if (this.opaque) return;
    const body = this.source.slice(start, end);
    const tokens = expressionTokens(body);
    if (!tokens) return;
    // Arrow parameters hide reads only within that callback. A sibling
    // expression can still use a provider with the same name.
    const parameters = new Map<number, { start: number; names: Set<string> }>();
    for (const [i, t] of tokens.entries()) {
      if (
        t.kind === 'identifier' &&
        !t.propertyName &&
        ['function', 'class', 'const', 'let', 'var', 'catch'].includes(t.value)
      )
        return;
      if (t.kind !== 'punct' || t.operator !== 'arrow') continue;
      const prev = tokens[i - 1];
      if (prev?.kind === 'identifier')
        parameters.set(i - 1, { start: i, names: new Set([prev.value]) });
      else if (prev?.kind === 'punct' && prev.matchingOpen !== undefined) {
        const open = tokens[prev.matchingOpen];
        if (!open) return;
        const params = body.slice(open.endOffset - 1, prev.offset - 1);
        if (!params.trim()) continue;
        const names = aliases(params);
        if (!names) return;
        parameters.set(prev.matchingOpen, { start: i, names });
      } else return;
    }
    const scopes: { depth: number; names: Set<string> }[] = [];
    let depth = 0;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      const params = parameters.get(i);
      if (params) {
        if (scopes.length >= 64) return;
        scopes.push({ depth, names: params.names });
        i = params.start;
        continue;
      }
      if (t?.kind === 'punct') {
        if (['(', '[', '{'].includes(t.value)) depth++;
        if ([',', ';', ')', ']', '}'].includes(t.value)) {
          while (scopes.at(-1)?.depth === depth) scopes.pop();
          if (t.value !== ',' && t.value !== ';') depth--;
        }
        continue;
      }
      if (
        t?.kind !== 'identifier' ||
        t.propertyName ||
        reserved.has(t.value) ||
        scopes.some((scope) => scope.names.has(t.value))
      )
        continue;
      const prev = text(tokens[i - 1]);
      if ((prev === '{' || prev === ',') && text(tokens[i + 1]) === ':') continue;
      if (body.slice(t.offset - 1, t.endOffset - 1) !== t.value) continue;
      this.add('identifier', t.value, start + t.offset - 1);
    }
  }
}

// Occurrences are an internal handoff. No package name, provider or usage is
// inferred from a template spelling alone.
export function collectVueTemplateOccurrences(
  source: string,
  options: { jsx?: boolean; file?: string } = {},
): readonly VueTemplateOccurrence[] {
  const template = new Template(source);
  const spans = collectVueScriptSpans(source, undefined, options.jsx, undefined, template);
  if (!template.candidates.length) return [];
  const locals: Locals = { values: new Set(), components: new Set(), directives: new Set() };
  if (options.file)
    locals.components.add(
      pascal(
        options.file
          .split('/')
          .at(-1)
          ?.replace(/\.vue$/u, '') ?? '',
      ),
    );
  for (const span of spans) {
    const body = source.slice(span.start, span.end);
    scriptBindings(
      lex(
        body,
        span.language === 'ts' || span.language === 'tsx',
        span.language === 'jsx' || span.language === 'tsx',
      ),
      body,
      locals,
    );
  }
  const position = createSourcePositioner(source);
  return template.candidates
    .filter(({ kind, name }) =>
      kind === 'component'
        ? !locals.components.has(name)
        : !locals.values.has(name) && !(kind === 'directive' && locals.directives.has(name)),
    )
    .sort((a, b) => a.start - b.start)
    .map((item) => ({ ...item, position: position(item.start) }));
}
