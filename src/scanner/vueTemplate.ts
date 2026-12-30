import {
  callArguments,
  camel,
  lex,
  pascal,
  scriptBindings,
  text,
  type Locals,
} from './vueBindings.js';
import type { SourceEvidence } from '../core/evidence.js';
import {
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
  type VueScriptSpan,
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

// A failed expression is opaque. It must not change the SFC boundary/error policy.
function expressionTokens(source: string, typescript: boolean): readonly Token[] | undefined {
  if (!source.trim() || /&(?:#\d+|#x[\da-f]+|[a-z]+);/iu.test(source)) return;
  try {
    const tokens = lex('(' + source + ')', typescript);
    const last = tokens.at(-1);
    if (last?.kind === 'punct' && last.matchingOpen === 0) return tokens;
  } catch (error) {
    if (!(error instanceof ModuleSpecifierError)) throw error;
  }
  return;
}

type Pattern = { names: Set<string>; reads: [number, number][] };
function aliases(value: string, offset: number, typescript: boolean): Pattern | undefined {
  const prefix = 'const [';
  const source = prefix + value + ']=[]';
  const base = offset - prefix.length;
  try {
    const tokens = lex(source, typescript);
    const close = indexClosingDelimiters(tokens);
    const end = tokens.length - 4;
    if (close.get(1) !== end) return;
    const names = moduleVariables(tokens, source);
    // A typed parameter is a binding even though a colon in an object
    // destructuring pattern introduces a different binding.
    if (typescript)
      for (let i = 2; i < end; i++) {
        const t = tokens[i];
        if (
          (i === 2 || text(tokens[i - 1]) === ',') &&
          t?.kind === 'identifier' &&
          text(tokens[i + 1]) === ':'
        )
          names.add(t.value);
        i = close.get(i) ?? i;
      }
    const reads: [number, number][] = [];
    const bounds = new Map<number, number | null>();
    // Patterns can read values in computed keys and initializers. Leave
    // nested expressions to the ordinary expression walker.
    for (let i = 2; i < end; i++) {
      const t = tokens[i];
      if (t?.kind !== 'punct') continue;
      const last = close.get(i);
      if (t.value === '[' && last !== undefined && text(tokens[last + 1]) === ':') {
        reads.push([base + t.endOffset, base + (tokens[last]?.offset ?? t.endOffset)]);
        i = last;
      } else if (t.operator === 'assignment') {
        let j = i + 1;
        while (j < end && ![',', ']', '}'].includes(text(tokens[j]) ?? '')) {
          if (typescript && tokens[j - 1]?.kind === 'identifier')
            j = callArguments(tokens, j, source, bounds);
          j = (close.get(j) ?? j) + 1;
        }
        reads.push([base + t.endOffset, base + (tokens[j]?.offset ?? t.endOffset)]);
        i = j - 1;
      }
    }
    if (!names.size && !/^\s*(?:\{\s*\}|\[[,\s]*\])\s*,?\s*$/u.test(value)) return;
    return { names, reads };
  } catch (error) {
    if (!(error instanceof ModuleSpecifierError)) throw error;
  }
  return;
}

class Template implements VueTemplateVisitor {
  readonly candidates: Candidate[] = [];
  private readonly scopes: string[][] = [];
  private readonly bound = new Map<string, number>();
  private opaque = 0;
  constructor(
    private readonly source: string,
    private readonly typescript: boolean,
  ) {}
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
      const wrapped = lhs.startsWith('(') && lhs.endsWith(')');
      this.pattern(
        wrapped ? lhs.slice(1, -1) : lhs,
        loop.valueStart + loop.value.indexOf(lhs) + (wrapped ? 1 : 0),
      );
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
      const shorthand =
        a.value === true && /^(?:v-bind)?:([$a-zA-Z_][$\w]*(?:-\w+)*)$/u.exec(a.name)?.[1];
      if (shorthand)
        this.add(
          'identifier',
          shorthand,
          a.offset + a.name.length - shorthand.length,
          camel(shorthand),
        );
      else this.value(a);
    }
    if (slot && typeof slot.value === 'string' && slot.value.trim())
      this.pattern(slot.value, slot.valueStart);
  }
  private pattern(value: string, offset: number): void {
    const pattern = aliases(value, offset, this.typescript);
    this.bind(pattern?.names);
    if (pattern) for (const [start, end] of pattern.reads) this.expression(start, end);
  }
  private value(attr: VueTemplateAttribute): void {
    if (typeof attr.value === 'string')
      this.expression(attr.valueStart, attr.valueStart + attr.value.length);
  }
  expression(start: number, end: number, outer: readonly Set<string>[] = [], nesting = 0): void {
    if (this.opaque || nesting >= 32) return;
    const raw = this.source.slice(start, end);
    // Keep UTF-16 positions aligned for escaped generic call delimiters.
    const body = this.typescript ? raw.replaceAll('&lt;', '<   ').replaceAll('&gt;', '>   ') : raw;
    const tokens = expressionTokens(body, this.typescript);
    if (!tokens) return;
    const wrapped = '(' + body + ')';
    const bounds = new Map<number, number | null>();
    const parameters = new Map<number, Pattern & { skip: number; method: boolean }>();
    for (const [i, t] of tokens.entries()) {
      if (
        t.kind === 'identifier' &&
        !t.propertyName &&
        ['function', 'class', 'const', 'let', 'var', 'catch'].includes(t.value)
      )
        return;
      if (t.kind !== 'punct') continue;
      // Control heads also end in ') {'. Only object method signatures
      // bind parameters here (class bodies are unsupported above).
      const method: boolean =
        t.value === ')' &&
        t.matchingOpen !== undefined &&
        tokens[t.matchingOpen]?.signatureContext?.isClassMember === false &&
        text(tokens[i + 1]) === '{';
      if (!method && t.operator !== 'arrow') continue;
      const prev: Token | undefined = method ? t : tokens[i - 1];
      if (prev?.kind === 'identifier') {
        parameters.set(i - 1, { skip: i, names: new Set([prev.value]), reads: [], method });
      } else if (prev?.kind === 'punct' && prev.matchingOpen !== undefined) {
        const index = prev.matchingOpen;
        const open = tokens[index];
        if (!open) return;
        const params = body.slice(open.endOffset - 1, prev.offset - 1);
        const pattern = params.trim()
          ? aliases(params, start + open.endOffset - 1, this.typescript)
          : { names: new Set<string>(), reads: [] };
        if (!pattern) return;
        let first = index;
        if (method) {
          if (tokens[index - 1]?.kind !== 'identifier') return;
          first--;
          if (['get', 'set', 'async'].includes(text(tokens[first - 1]) ?? '')) first--;
        }
        parameters.set(first, { ...pattern, skip: method ? i + 1 : i, method });
      } else return;
    }
    const scopes: { depth: number; branch: number; method: boolean; names: Set<string> }[] = [];
    const branches: number[] = [];
    let depth = 0;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      const params = parameters.get(i);
      if (params) {
        if (scopes.length >= 64) return;
        if (params.method) depth++;
        scopes.push({ depth, branch: branches.length, method: params.method, names: params.names });
        for (const [a, b] of params.reads)
          this.expression(a, b, [...outer, ...scopes.map((s) => s.names)], nesting + 1);
        i = params.skip;
        continue;
      }
      if (t?.kind === 'punct') {
        const ch = t.syntheticBoundary ? (wrapped[t.offset] === '$' ? '{' : '}') : t.value;
        if (this.typescript && ch === '<' && tokens[i - 1]?.kind === 'identifier') {
          const args = callArguments(tokens, i, wrapped, bounds);
          if (args !== i) {
            i = args - 1;
            continue;
          }
        }
        if (['(', '[', '{'].includes(ch)) depth++;
        if (
          ch === '?' &&
          !['?', '.'].includes(wrapped[t.offset + 1] ?? '') &&
          wrapped[t.offset - 1] !== '?'
        )
          branches.push(depth);
        if (ch === ':' && branches.at(-1) === depth) {
          while (scopes.at(-1)?.depth === depth && scopes.at(-1)?.branch === branches.length)
            scopes.pop();
          branches.pop();
        }
        if ([',', ';', ')', ']', '}'].includes(ch)) {
          while (scopes.at(-1)?.depth === depth && (!scopes.at(-1)?.method || ch === '}'))
            scopes.pop();
          if (ch !== ',' && ch !== ';') depth--;
        }
        continue;
      }
      if (
        t?.kind !== 'identifier' ||
        t.propertyName ||
        t.typeOnly ||
        reserved.has(t.value) ||
        outer.some((names) => names.has(t.value)) ||
        scopes.some((scope) => scope.names.has(t.value))
      )
        continue;
      const prev = text(tokens[i - 1]);
      if ((prev === '{' || prev === ',') && text(tokens[i + 1]) === ':') continue;
      this.add(
        'identifier',
        raw.slice(t.offset - 1, t.endOffset - 1),
        start + t.offset - 1,
        t.value,
      );
    }
  }
}

// Occurrences are an internal handoff. No package name, provider or usage is
// inferred from a template spelling alone.
export function collectVueTemplateOccurrences(
  source: string,
  options: { jsx?: boolean; file?: string } = {},
): readonly VueTemplateOccurrence[] {
  const collector = createVueTemplateCollector(source, options.file);
  const spans = collectVueScriptSpans(source, undefined, options.jsx, undefined, collector);
  return collector.finish(spans);
}

export function createVueTemplateCollector(
  source: string,
  file?: string,
): VueTemplateVisitor & {
  finish(spans: readonly VueScriptSpan[]): readonly VueTemplateOccurrence[];
} {
  let unresolved = false;
  // Script language can appear after the template. Replay the bounded markup
  // walk once its expression grammar is known.
  const events: ((template: Template) => void)[] = [];
  return {
    unresolvedScript() {
      unresolved = true;
    },
    open(tag, offset, attrs) {
      events.push((t) => {
        t.open(tag, offset, attrs);
      });
    },
    close() {
      events.push((t) => {
        t.close();
      });
    },
    expression(start, end) {
      events.push((t) => {
        t.expression(start, end);
      });
    },
    finish(spans) {
      if (unresolved) return [];
      return templateOccurrences(source, file, events, spans);
    },
  };
}

function templateOccurrences(
  source: string,
  file: string | undefined,
  events: readonly ((t: Template) => void)[],
  spans: readonly VueScriptSpan[],
): readonly VueTemplateOccurrence[] {
  const hasSetup = spans.some((span) => span.kind === 'setup');
  const template = new Template(
    source,
    spans.some((span) => span.language === 'ts' || span.language === 'tsx'),
  );
  for (const event of events) event(template);
  if (!template.candidates.length) return [];
  const locals: Locals = { values: new Set(), components: new Set(), directives: new Set() };
  if (file)
    locals.components.add(
      pascal(
        file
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
      hasSetup,
      span.kind === 'setup',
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
