import { jsonPointer } from '../core/evidence.js';
import { readString, readTrivia } from '../scanner/moduleSpecifiers.js';
import { InputError } from './inputError.js';

type Binding = { specifier: string; imported: string; importOffset: number };
export type PluginCall = Binding & {
  local: string;
  offset: number;
  pointer: string;
  options: Readonly<Record<string, unknown>>;
};

// Module bindings are strict, including await, eval and arguments. Property
// keys and the imported side of a named alias are IdentifierNames instead.
const forbiddenBindings = new Set(
  `arguments await break case catch class const continue debugger default delete do else enum
   eval export extends false finally for function if implements import in instanceof interface
   let new null package private protected public return static super switch this throw true try
   typeof var void while with yield`.split(/\s+/u),
);

export function isLiteralBinding(name: string): boolean {
  return /^[A-Za-z_$][\w$]*$/u.test(name) && !forbiddenBindings.has(name);
}

function checkBinding(name: string): void {
  if (forbiddenBindings.has(name)) throw new InputError('invalid');
}

const plugins = new Set([
  '@vitejs/plugin-react',
  '@vitejs/plugin-react-swc',
  '@vitejs/plugin-vue',
  '@vitejs/plugin-vue-jsx',
  'unplugin-vue-components/vite',
  'unplugin-auto-import/vite',
]);

/**
 * Consume the entire module, including statement boundaries. A successful parse
 * has one export and no places where an import could be shadowed or reassigned.
 * The calls table is separate from literal values so data cannot impersonate a call.
 */
export function readLiteralConfig(
  source: string,
  vite: boolean,
  nextTypescript = false,
): {
  document: Record<string, unknown>;
  calls: readonly PluginCall[];
  offsets: ReadonlyMap<string, number>;
  keyOffsets: ReadonlyMap<string, number>;
} {
  const imports = new Map<string, Binding>();
  const calls: PluginCall[] = [];
  const offsets = new Map<string, number>();
  const keyOffsets = new Map<string, number>();
  const word = /[a-zA-Z_$][\w$]*/y;
  const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  // Limit expanded provenance too. A long ancestor key may occur in many pointers.
  let pointerBudget = 4 * 1024 * 1024;
  let cursor = 0;
  let lineBreak = false;
  function advance(end: number): void {
    const trivia = readTrivia(source, end, source.length);
    cursor = trivia.end;
    lineBreak = trivia.lineBreak;
  }
  function wordAt(index: number): string | undefined {
    word.lastIndex = index;
    return word.exec(source)?.[0];
  }
  function take(text: string): boolean {
    if (!source.startsWith(text, cursor)) return false;
    if (/^\w/.test(text) && /[\w$]/.test(source[cursor + text.length] ?? '')) return false;
    advance(cursor + text.length);
    return true;
  }
  function expect(text: string): void {
    if (!take(text)) throw new InputError('unsupported');
  }
  function match(pattern: RegExp): string {
    pattern.lastIndex = cursor;
    const result = pattern.exec(source);
    if (!result) throw new InputError('unsupported');
    advance(pattern.lastIndex);
    return result[0];
  }
  function quoted(): boolean {
    return source[cursor] === "'" || source[cursor] === '"';
  }
  function string(): string {
    if (!quoted()) throw new InputError('unsupported');
    const result = readString(source, cursor, 'module');
    advance(result.next);
    return result.value;
  }
  function endStatement(): void {
    if (!take(';') && !lineBreak && cursor !== source.length) throw new InputError('invalid');
  }

  const typeImports = new Set<string>();
  function importClause(): void {
    // 'type' can itself be a default import or the name being aliased.
    let typeOnly = false;
    if (nextTypescript && wordAt(cursor) === 'type') {
      const next = readTrivia(source, cursor + 4, source.length).end;
      if (source[next] !== ',' && wordAt(next) !== 'from') typeOnly = take('type');
    }
    const bindings = new Map<string, string>();
    function bind(local: string, imported: string): void {
      checkBinding(local);
      if (imports.has(local) || bindings.has(local)) throw new InputError('ambiguous');
      bindings.set(local, imported);
    }
    if (!quoted()) {
      if (source[cursor] !== '{') {
        bind(match(word), 'default');
        if (source[cursor] === '{') throw new InputError('invalid');
        if (take(',') && source[cursor] !== '{') throw new InputError('unsupported');
      }
      if (take('{')) {
        while (!take('}')) {
          let name = match(word);
          let inline = false;
          if (nextTypescript && name === 'type') {
            const following = wordAt(cursor);
            // "type as as" aliases the value type to as. A type-only
            // import of as needs a further local name after the second as.
            const alias =
              following === 'as' ? readTrivia(source, cursor + 2, source.length).end : undefined;
            if (
              following &&
              (alias === undefined ||
                (wordAt(alias) === 'as' &&
                  wordAt(readTrivia(source, alias + 2, source.length).end)))
            ) {
              if (typeOnly) throw new InputError('invalid');
              inline = true;
              name = match(word);
            }
          }
          const local = take('as') ? match(word) : name;
          bind(local, name);
          if (inline) typeImports.add(local);
          if (!take(',')) {
            expect('}');
            break;
          }
        }
      }
      expect('from');
    }
    const importOffset = cursor;
    const specifier = string();
    for (const [local, imported] of bindings) {
      if (typeOnly) typeImports.add(local);
      imports.set(local, { specifier, imported, importOffset });
    }
    endStatement();
  }

  function object(path: string[], depth: number): Record<string, unknown> {
    if (depth > 16) throw new InputError('limit');
    expect('{');
    const entries = new Map<string, unknown>();
    while (!take('}')) {
      const keyOffset = cursor;
      const key = quoted() ? string() : match(word);
      if (entries.has(key)) throw new InputError('ambiguous');
      if (key === '__proto__') throw new InputError('unsafe');
      expect(':');
      const parts = [...path, key];
      entries.set(key, value(parts, depth + 1));
      keyOffsets.set(jsonPointer(...parts), keyOffset);
      if (!take(',')) {
        expect('}');
        break;
      }
    }
    return Object.fromEntries(entries);
  }

  function call(path: string[], depth: number): null {
    const offset = cursor;
    const local = match(word);
    const binding = imports.get(local);
    const resolver = path.length === 4 && path[2] === 'resolvers';
    if (!binding || !vite || path[0] !== 'plugins') throw new InputError('unsupported');
    if (resolver) {
      if (
        binding.specifier !== 'unplugin-vue-components/resolvers' ||
        binding.imported !== 'ElementPlusResolver'
      )
        throw new InputError('unsupported');
    } else if (
      path.length !== 2 ||
      binding.imported !== 'default' ||
      !plugins.has(binding.specifier)
    )
      throw new InputError('unsupported');
    expect('(');
    const before = calls.length;
    const options = take(')') ? {} : argumentsObject(path, depth);
    if (calls.length !== before) {
      const resolvers = options['resolvers'];
      if (
        binding.specifier !== 'unplugin-vue-components/vite' ||
        !Array.isArray(resolvers) ||
        resolvers.length !== calls.length - before
      )
        throw new InputError('unsupported');
      if (resolvers.length > 1) throw new InputError('ambiguous');
    }
    const pointer = jsonPointer(...path);
    calls.push({ ...binding, local, offset, pointer, options });
    return null;
  }

  function argumentsObject(path: string[], depth: number): Record<string, unknown> {
    const options = object(path, depth + 1);
    take(',');
    expect(')');
    return options;
  }

  function value(path: string[], depth: number): unknown {
    const pointer = jsonPointer(...path);
    pointerBudget -= pointer.length;
    if (pointerBudget < 0) throw new InputError('limit');
    offsets.set(pointer, cursor);
    if (quoted()) return string();
    if (take('true')) return true;
    if (take('false')) return false;
    if (take('null')) return null;
    if (source[cursor] === '{') return object(path, depth);
    if (take('[')) {
      if (depth > 16) throw new InputError('limit');
      const items: unknown[] = [];
      while (!take(']')) {
        items.push(value([...path, String(items.length)], depth + 1));
        if (!take(',')) {
          expect(']');
          break;
        }
      }
      return items;
    }
    if (/[-0-9]/.test(source[cursor] ?? '')) {
      const result = Number(match(number));
      if (!Number.isFinite(result)) throw new InputError('invalid');
      return result;
    }
    return call(path, depth);
  }

  function config(): Record<string, unknown> {
    if (source[cursor] === '{') return object([], 1);
    const local = match(word);
    const wrapper = imports.get(local);
    // @next/bundle-analyzer 15.3.2 copies the passed Next settings and adds
    // a webpack hook. Only the imported factory with literal options qualifies.
    if (
      !vite &&
      !typeImports.has(local) &&
      wrapper?.specifier === '@next/bundle-analyzer' &&
      wrapper.imported === 'default'
    ) {
      expect('(');
      if (!take(')')) {
        const options = argumentsObject(['$analyzer'], 0);
        for (const [key, value] of Object.entries(options)) {
          if (!['enabled', 'openAnalyzer'].includes(key) || typeof value !== 'boolean')
            throw new InputError('unsupported');
        }
      }
      expect('(');
      return argumentsObject([], 0);
    }
    if (!vite || wrapper?.specifier !== 'vite' || wrapper.imported !== 'defineConfig')
      throw new InputError('unsupported');
    expect('(');
    return argumentsObject([], 0);
  }
  function nextType(): void {
    const binding = imports.get(match(word));
    if (binding?.specifier !== 'next' || binding.imported !== 'NextConfig')
      throw new InputError('unsupported');
  }
  advance(0);
  while (take('import')) importClause();
  let document: Record<string, unknown>;
  if (take('const')) {
    const name = match(word);
    checkBinding(name);
    if (imports.has(name)) throw new InputError('ambiguous');
    if (nextTypescript && take(':')) nextType();
    expect('=');
    document = config();
    if (nextTypescript && take('satisfies')) nextType();
    endStatement();
    expect('export');
    expect('default');
    expect(name);
  } else if (take('export')) {
    expect('default');
    document = config();
    if (nextTypescript && take('satisfies')) nextType();
  } else {
    if (imports.has('module')) throw new InputError('ambiguous');
    expect('module');
    expect('.');
    expect('exports');
    expect('=');
    document = object([], 1);
  }
  take(';');
  if (cursor !== source.length) throw new InputError('unsupported');
  return { document, calls: calls.sort((a, b) => a.offset - b.offset), offsets, keyOffsets };
}
