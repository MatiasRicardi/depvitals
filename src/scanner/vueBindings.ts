import {
  collectModuleSpecifiers,
  expressionTypeArgumentEnd,
  indexClosingDelimiters,
  moduleVariables,
  type Token,
} from './moduleSpecifiers.js';

export function camel(value: string): string {
  return value.replace(/-(\w)/gu, (_, c: string) => c.toUpperCase());
}
export function pascal(value: string): string {
  return value.replace(/(?:^|-)([a-zA-Z0-9_])/gu, (_, c: string) => c.toUpperCase());
}
export function text(t: Token | undefined): string | undefined {
  return t?.kind === 'identifier' || t?.kind === 'punct' ? t.value : undefined;
}
function key(t: Token | undefined): string | undefined {
  return t?.kind === 'identifier' || t?.kind === 'string' ? t.value : undefined;
}
export function lex(source: string, typescript = false, jsx = false): readonly Token[] {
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

// Return the token after the type arguments of a generic call. The lexer
// checks the following parenthesis to distinguish comparisons.
export function callArguments(
  tokens: readonly Token[],
  index: number,
  source: string,
  bounds: Map<number, number | null>,
): number {
  const open = tokens[index];
  if (open?.kind !== 'punct' || open.value !== '<') return index;
  const end = expressionTypeArgumentEnd(source, open.offset, source.length, bounds);
  if (end === undefined) return index;
  while ((tokens[index]?.offset ?? source.length) < end) index++;
  return index;
}

export type Locals = { values: Set<string>; components: Set<string>; directives: Set<string> };
function register(locals: Locals, name: string): void {
  locals.values.add(name);
  locals.components.add(pascal(name));
}

// Examine direct keys only. A similarly named nested object does not register
// a component. Skip nested values using the scanner's delimiter index.
export function scriptBindings(
  tokens: readonly Token[],
  source: string,
  locals: Locals,
  hasSetup: boolean,
  setup: boolean,
): void {
  const close = indexClosingDelimiters(tokens);
  const bounds = new Map<number, number | null>();
  if (hasSetup) for (const name of moduleVariables(tokens, source)) register(locals, name);
  function fields(open: number, visit: (name: string, value: number) => void): void {
    const end = close.get(open);
    if (end === undefined || text(tokens[open]) !== '{') return;
    for (let i = open + 1; i < end; i++) {
      if (
        i === open + 1 ||
        text(tokens[i - 1]) === ',' ||
        text(tokens[i - 1]) === ';' ||
        (tokens[i]?.lineBreakBefore &&
          ([':', '?'].includes(text(tokens[i + 1]) ?? '') || text(tokens[i]) === 'readonly'))
      ) {
        const modifier = text(tokens[i]);
        if (
          modifier &&
          ['async', 'readonly', 'get', 'set'].includes(modifier) &&
          key(tokens[i + 1]) &&
          ['(', ':', '?'].includes(text(tokens[i + 2]) ?? '')
        )
          i++;
        const name = key(tokens[i]);
        if (name) visit(name, i + 2);
      }
      i = close.get(i) ?? i;
    }
  }
  function props(open: number, inject = false): void {
    function expose(name: string): void {
      locals.values.add(inject ? name : camel(name));
    }
    if (text(tokens[open]) === '[') {
      const end = close.get(open) ?? open;
      for (let i = open + 1; i < end; i++) {
        const t = tokens[i];
        if (t?.kind === 'string') expose(t.value);
        i = close.get(i) ?? i;
      }
    } else fields(open, expose);
  }

  function options(open: number): void {
    fields(open, (option, value) => {
      if (option === 'name') {
        const name = key(tokens[value]);
        if (name) locals.components.add(pascal(name));
      } else if (option === 'props' || option === 'inject') props(value, option === 'inject');
      else if (option === 'setup' || option === 'data') {
        const expose = (name: string): void => {
          register(locals, name);
        };
        let args = value - 1;
        if (text(tokens[args]) === ':') {
          args++;
          if (text(tokens[args]) === 'async') args++;
          if (text(tokens[args]) === 'function') {
            args++;
            if (tokens[args]?.kind === 'identifier') args++;
          }
        }
        let body = text(tokens[args]) === '(' ? (close.get(args) ?? -1) + 1 : args + 1;
        if (text(tokens[body]) === ':') {
          // The lexer distinguishes an object return type from a body and
          // a function type's arrow from the runtime arrow.
          const end = close.get(open) ?? body;
          while (body < end) {
            const t = tokens[body];
            if (t?.kind === 'punct' && t.typedBody) {
              // The lexer confirms a typed arrow at the second token of =>.
              if (t.value === '>') body--;
              break;
            }
            body = (close.get(body) ?? body) + 1;
          }
          if (body >= end) return;
        }
        if (text(tokens[body]) === '=' && text(tokens[body + 1]) === '>') {
          body += 2;
          if (text(tokens[body]) === '(') {
            fields(body + 1, expose);
            return;
          }
        }
        // Nested callbacks can return unrelated objects.
        if (text(tokens[body]) !== '{') return;
        const end = close.get(body) ?? body;
        for (let j = body + 1; j < end; j++) {
          if (text(tokens[j]) === 'return' && !tokens[j + 1]?.lineBreakBefore)
            fields(j + 1, expose);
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

  // Resolve local type literals and simple aliases regardless of declaration order.
  const types = new Map<string, number>();
  if (setup)
    for (const [i, t] of tokens.entries()) {
      if (t.kind !== 'identifier' || !t.topLevel) continue;
      const name = key(tokens[i + 1]);
      if (!name) continue;
      if (t.value === 'interface' && text(tokens[i + 2]) === '{') types.set(name, i + 2);
      if (t.value === 'type' && text(tokens[i + 2]) === '=') types.set(name, i + 3);
    }
  function defineProps(open: number): void {
    if (text(tokens[open]) === '(') {
      props(open + 1);
      return;
    }
    if (text(tokens[open]) !== '<') return;
    let target = open + 1;
    const seen = new Set<number>();
    while (tokens[target]?.kind === 'identifier') {
      const next = types.get(text(tokens[target]) ?? '');
      if (next === undefined || seen.has(next)) return;
      seen.add(next);
      target = next;
    }
    if (text(tokens[target]) === '{') props(target);
  }
  for (const [i, t] of tokens.entries()) {
    if (t.kind !== 'identifier' || !t.topLevel) continue;
    let j = i + 1;
    if (hasSetup && (t.declarationKeyword || t.value === 'enum')) {
      if (text(tokens[j]) === '*') j++;
      const name = key(tokens[j]);
      if (name) register(locals, name);
    }
    if (hasSetup && t.value === 'import') {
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
    } else if (setup) {
      if (t.value === 'defineOptions' && text(tokens[j]) === '(') options(j + 1);
      if (t.value === 'defineProps') defineProps(j);
      if (t.value === 'defineModel') {
        const args = callArguments(tokens, j, source, bounds);
        if (text(tokens[args]) === '(') {
          const first = tokens[args + 1];
          if (first?.kind === 'string' && [',', ')'].includes(text(tokens[args + 2]) ?? ''))
            locals.values.add(camel(first.value));
          else locals.values.add('modelValue');
        }
      }
      if (
        t.value === 'withDefaults' &&
        text(tokens[j]) === '(' &&
        text(tokens[j + 1]) === 'defineProps'
      )
        defineProps(j + 2);
    }
  }
}
