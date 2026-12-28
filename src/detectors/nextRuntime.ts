import {
  compareStrings,
  jsonPointer,
  type FrameworkEvidence,
  type FrameworkProof,
} from '../core/evidence.js';
import { createSourcePositioner, type Token } from '../scanner/moduleSpecifiers.js';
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

// Only module-level value exports qualify. Keep offsets in the original file,
// including named re-exports such as export { Home as default }.
function routeExport(tokens: readonly Token[], handler: boolean): number | undefined {
  const wanted = (word: string | undefined): boolean =>
    word !== undefined && (handler ? methods.has(word) : word === 'default');
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== 'identifier' || !token.topLevelExport) continue;
    let i = index + 1;
    const first = identifier(tokens[i]);
    if (!handler && first === 'default') {
      const next = tokens[i + 1];
      if (next && !punct(next, ';') && identifier(next) !== 'interface') return tokens[i]?.offset;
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
    while (tokens[i]?.kind === 'identifier') {
      if (identifier(tokens[i]) === 'type' && identifier(tokens[i + 1]) !== 'as') {
        while (tokens[i] && !punct(tokens[i], ',') && !punct(tokens[i], '}')) i++;
      } else {
        if (identifier(tokens[i + 1]) === 'as') i += 2;
        if (wanted(identifier(tokens[i]))) return tokens[i]?.offset;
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

  constructor(scripts: Readonly<Record<string, string>>) {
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
    const [, src, router, path, extension] = match;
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
    const key = router + '/' + (handler ? path.replace(/route$/u, 'page') : path);
    if (this.routes.has(key)) {
      this.routes.set(key, undefined);
      return undefined;
    }
    this.routes.set(key, undefined);
    return (tokens, source, openings) => {
      const offset = routeExport(tokens, handler);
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
