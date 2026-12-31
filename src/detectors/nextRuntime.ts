import {
  compareStrings,
  jsonPointer,
  type FrameworkEvidence,
  type FrameworkProof,
} from '../core/evidence.js';
import {
  createSourcePositioner,
  hasModuleVariable,
  type Token,
} from '../scanner/moduleSpecifiers.js';
import { nextRootCommand } from '../scanner/scriptUsage.js';

type Command = { selector: string; provider: FrameworkProof };
type Route = { kind: 'page'; origin: FrameworkProof } | { kind: 'handler' };
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']);

function command(scripts: Readonly<Record<string, string>>): Command | undefined {
  for (const key of Object.keys(scripts).sort(compareStrings)) {
    const value = scripts[key];
    if (!key || !value) continue;
    const selector = nextRootCommand(value);
    if (selector)
      return {
        selector,
        provider: { file: 'package.json', pointer: jsonPointer('scripts', key), value },
      };
  }
  return undefined;
}

function identifier(token: Token | undefined): string | undefined {
  return token?.kind === 'identifier' ? token.value : undefined;
}
function punct(token: Token | undefined, value: string): boolean {
  return token?.kind === 'punct' && token.value === value;
}

function routeKey(router: string, path: string): string {
  const parts = path.split('/');
  if (router === 'app' || parts.at(-1) === 'index') parts.pop();
  return parts
    .filter((part) => router !== 'app' || !/^\(.+\)$/u.test(part))
    .map((part) => {
      if (/^\[\[\.\.\.[^\]]+\]\]$/u.test(part)) return '[[...]]';
      if (/^\[\.\.\.[^\]]+\]$/u.test(part)) return '[...]';
      if (/^\[[^\]]+\]$/u.test(part)) return '[]';
      return part;
    })
    .join('/');
}

function exportName(token: Token | undefined): string | undefined {
  return token?.kind === 'string' ? token.value : identifier(token);
}

// In "type as Home", type is a value name. In "type as as Home",
// the first as is the imported type name and the second introduces its alias.
function inlineType(tokens: readonly Token[], i: number): boolean {
  return (
    identifier(tokens[i]) === 'type' &&
    exportName(tokens[i + 1]) !== undefined &&
    (identifier(tokens[i + 1]) !== 'as' ||
      (identifier(tokens[i + 2]) === 'as' && exportName(tokens[i + 3]) !== undefined))
  );
}

// Only withhold a local export when its binding is known to be type-only.
// TypeScript permits a type and a runtime value to share a name.
function erasedBinding(tokens: readonly Token[], name: string, source: string): boolean {
  let typeOnly = false;
  for (const [i, token] of tokens.entries()) {
    if (token.kind !== 'identifier' || !token.topLevel) continue;
    const next = identifier(tokens[i + 1]);
    if (next === name) {
      if (token.value === 'interface' || token.value === 'type') typeOnly = true;
      if (['class', 'function', 'const', 'let', 'var', 'enum', 'namespace'].includes(token.value))
        return false;
    }
    if (token.value !== 'import') continue;
    let j = i + 1;
    const allTypes =
      next === 'type' && identifier(tokens[j + 1]) !== 'from' && !punct(tokens[j + 1], ',');
    if (allTypes) j++;
    if (identifier(tokens[j])) {
      if (identifier(tokens[j]) === name) {
        if (!allTypes) return false;
        typeOnly = true;
      }
      j++;
      if (!punct(tokens[j], ',')) continue;
      j++;
    }
    if (
      punct(tokens[j], '*') &&
      identifier(tokens[j + 1]) === 'as' &&
      identifier(tokens[j + 2]) === name
    )
      return allTypes;
    if (!punct(tokens[j], '{')) continue;
    j++;
    while (exportName(tokens[j]) !== undefined) {
      const inline = inlineType(tokens, j);
      if (inline) j++;
      if (identifier(tokens[j + 1]) === 'as') j += 2;
      if (identifier(tokens[j]) === name) {
        if (!allTypes && !inline) return false;
        typeOnly = true;
      }
      j++;
      if (!punct(tokens[j], ',')) break;
      j++;
    }
  }
  return typeOnly && !hasModuleVariable(tokens, name, source);
}

// Only module-level value exports qualify. Keep offsets in the original file,
// including named re-exports such as export { Home as default }.
function routeExport(
  tokens: readonly Token[],
  handler: boolean,
  typescript: boolean,
  source: string,
): number | undefined {
  const wanted = (word: string | undefined): boolean =>
    word !== undefined && (handler ? methods.has(word) : word === 'default');
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== 'identifier' || !token.topLevel || token.value !== 'export') continue;
    let i = index + 1;
    const first = identifier(tokens[i]);
    if (!handler && first === 'default') {
      const next = tokens[i + 1];
      const name = identifier(next);
      if (typescript && name && erasedBinding(tokens, name, source)) continue;
      if (next && !punct(next, ';') && name !== 'interface') return tokens[i]?.offset;
    }
    if (handler) {
      if (first === 'async') i++;
      if (
        ['const', 'let', 'var', 'function'].includes(identifier(tokens[i]) ?? '') &&
        wanted(identifier(tokens[i + 1]))
      )
        return tokens[i + 1]?.offset;
    }
    if (!punct(tokens[i], '{')) continue;
    i++;
    while (exportName(tokens[i]) !== undefined) {
      if (inlineType(tokens, i)) {
        while (tokens[i] && !punct(tokens[i], ',') && !punct(tokens[i], '}')) i++;
      } else {
        const local = identifier(tokens[i]);
        if (identifier(tokens[i + 1]) === 'as') i += 2;
        if (wanted(exportName(tokens[i]))) {
          if (typescript && local) {
            let end = i + 1;
            while (tokens[end] && !punct(tokens[end], '}')) end++;
            if (identifier(tokens[end + 1]) !== 'from' && erasedBinding(tokens, local, source))
              return undefined;
          }
          return tokens[i]?.offset;
        }
        i++;
      }
      if (!punct(tokens[i], ',')) break;
      i++;
    }
  }
  return undefined;
}

export class NextRoutes {
  private readonly command: Command | undefined;
  private readonly roots = new Set<string>();
  private readonly routes = new Map<string, Route | undefined>();

  constructor(
    scripts: Readonly<Record<string, string>>,
    private readonly extensions: readonly string[] = ['js', 'jsx', 'ts', 'tsx'],
  ) {
    this.command = command(scripts);
  }

  // Directory precedence is independent of whether the root contains a valid page.
  rootDirectory(name: string): void {
    if (name === 'app' || name === 'pages') this.roots.add(name);
  }

  inspector(
    file: string,
  ): ((tokens: readonly Token[], source: string, openings: readonly number[]) => void) | undefined {
    if (!this.command || file.length > 1024 || /[\\:]|\p{Cc}/u.test(file) || file.endsWith('.d.ts'))
      return undefined;
    const match = /^(src\/)?(app|pages)\/(.+)\.([jt]sx?)$/u.exec(file);
    if (!match) return undefined;
    const [, src, router, stem, extension] = match;
    const suffix = this.extensions.find((item) => file.endsWith('.' + item));
    if (!suffix || !stem || !extension) return undefined;
    const path = stem.slice(0, stem.length - (suffix.length - extension.length));
    if (path.endsWith('/')) return undefined;
    if (!router || !path) return undefined;
    const selectedPrefix = this.roots.has(router) ? '' : 'src/';
    if ((src ?? '') !== selectedPrefix) return undefined;
    const handler =
      router === 'app' &&
      /(?:^|\/)route$/u.test(path) &&
      (extension === 'js' || extension === 'ts');
    if (router === 'app') {
      if (!handler && !/(?:^|\/)page$/u.test(path)) return undefined;
      if (path.split('/').some((part) => part.startsWith('_'))) return undefined;
    } else if (/^(?:api\/|_(?:app|document|error)(?:\.|$))/u.test(path)) return undefined;

    // Two extensions for one route, or a page and a request handler at the
    // same App Router segment, cannot establish an unambiguous entry point.
    const key = routeKey(router, path);
    if (this.routes.has(key)) {
      this.routes.set(key, undefined);
      return undefined;
    }
    this.routes.set(key, undefined);
    return (tokens, source, openings) => {
      const offset = routeExport(
        tokens,
        handler,
        extension === 'ts' || extension === 'tsx',
        source,
      );
      if (offset === undefined) return;
      if (handler) {
        this.routes.set(key, { kind: 'handler' });
        return;
      }
      const jsx = openings[0];
      const position = createSourcePositioner(source)(jsx ?? offset);
      const selector = jsx === undefined ? 'default' : '<';
      this.routes.set(key, {
        kind: 'page',
        origin: { file, position, selector },
      });
    };
  }

  get hasCommand(): boolean {
    return !!this.command;
  }
  get identified(): boolean {
    for (const route of this.routes.values()) if (route) return true;
    return false;
  }

  evidence(declared: ReadonlySet<string>): FrameworkEvidence[] {
    const rows: FrameworkEvidence[] = [];
    if (!this.command) return rows;
    for (const route of this.routes.values()) {
      if (route?.kind !== 'page') continue;
      for (const owner of ['react', 'react-dom']) {
        if (declared.has(owner))
          rows.push({
            kind: 'framework',
            rule: 'next.runtime',
            owner,
            origin: route.origin,
            ...this.command,
          });
      }
    }
    return rows;
  }
}
