import { lstat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { AngularSelection } from '../config/angularTargets.js';
import { matchesIgnoredPath } from '../config/ignorePaths.js';
import { isExactPackageRoot } from '../config/ignoreDependencies.js';
import { readConfigFile } from '../config/readConfigFile.js';
import type { TypeScriptProject } from '../config/typescriptGraph.js';
import type { FrameworkEvidence, FrameworkProof } from '../core/evidence.js';
import {
  createSourcePositioner,
  type ModuleSpecifierOccurrence,
  type Token,
} from '../scanner/moduleSpecifiers.js';
import { classifyPackageSpecifier } from '../scanner/packageSpecifier.js';
import type { ProjectManifest } from '../scanner/projectManifest.js';
import { projectImportResolver } from '../scanner/typescriptAliases.js';
import {
  isTypeScriptDeclaration,
  isTypeScriptSource,
  sourceDiscoveryDefaults,
} from '../scanner/sourceFiles.js';
import { htmlAssets } from './legacyTooling.js';

const excluded = new Set(sourceDiscoveryDefaults().excludedDirectories);
const prefix = 'node_modules/';
const style = /\.(?:css|scss|sass|less)$/u;
const template = /\.html?$/u;
function input(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const item = value as Record<string, unknown>;
  if (
    Object.keys(item).some((k) => !['input', 'bundleName', 'inject'].includes(k)) ||
    ('inject' in item && typeof item['inject'] !== 'boolean') ||
    ('bundleName' in item &&
      (typeof item['bundleName'] !== 'string' || !/^[-\w.]*$/u.test(item['bundleName'])))
  )
    return;
  return typeof item['input'] === 'string' ? item['input'] : undefined;
}

function token(t: Token | undefined): string | undefined {
  return t?.kind === 'identifier' || t?.kind === 'punct' ? t.value : undefined;
}

// Split one balanced metadata object or array at its own commas only.
function fields(
  tokens: readonly Token[],
  start: number,
): { end: number; items: Token[][] } | undefined {
  const close = new Map([
    ['{', '}'],
    ['[', ']'],
    ['(', ')'],
  ]);
  const stack: string[] = [];
  const items: Token[][] = [];
  let first = start + 1;
  for (let i = start; i < tokens.length; i++) {
    const text = token(tokens[i]) ?? '';
    const end = close.get(text);
    if (end) {
      stack.push(end);
      continue;
    }
    if (['}', ']', ')'].includes(text)) {
      if (stack.pop() !== text) return;
      if (!stack.length) {
        if (first < i) items.push(tokens.slice(first, i));
        return { end: i, items };
      }
    } else if (text === ',' && stack.length === 1) {
      items.push(tokens.slice(first, i));
      first = i + 1;
    }
  }
  return;
}

// Accept other named or qualified class decorators without interpreting their arguments.
function decoratesClass(tokens: readonly Token[], start: number): boolean {
  let i = start;
  while (token(tokens[i]) === '@') {
    i++;
    if (tokens[i]?.kind !== 'identifier') return false;
    i++;
    while (token(tokens[i]) === '.' && tokens[i + 1]?.kind === 'identifier') i += 2;
    if (token(tokens[i]) === '(') {
      const args = fields(tokens, i);
      if (!args) return false;
      i = args.end + 1;
    }
  }
  while (['export', 'default', 'abstract'].includes(token(tokens[i]) ?? '')) i++;
  return token(tokens[i]) === 'class';
}

export function componentLinks(tokens: readonly Token[], source: string): Token[] {
  if (!source.includes('Component') || !source.includes('@angular/core')) return [];
  const names = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const keyword = tokens[i];
    if (
      keyword?.kind !== 'identifier' ||
      !keyword.topLevel ||
      keyword.value !== 'import' ||
      token(tokens[i + 1]) !== '{'
    )
      continue;
    const list = fields(tokens, i + 1);
    if (!list) continue;
    const pkg = tokens[list.end + 2];
    if (
      token(tokens[list.end + 1]) !== 'from' ||
      pkg?.kind !== 'string' ||
      pkg.value !== '@angular/core'
    )
      continue;
    for (const part of list.items) {
      if (token(part[0]) !== 'Component') continue;
      const name =
        part.length === 1
          ? 'Component'
          : part.length === 3 && token(part[1]) === 'as'
            ? token(part[2])
            : undefined;
      if (name) names.add(name);
    }
  }
  const result: Token[] = [];
  function accept(part: Token[], pattern: RegExp): void {
    const first = part[0];
    if (
      part.length === 1 &&
      first?.kind === 'string' &&
      pattern.test(first.value) &&
      source.slice(first.offset + 1, first.endOffset - 1) === first.value
    )
      result.push(first);
  }
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (token(tokens[i]) === '{') depth++;
    if (token(tokens[i]) === '}') depth--;
    if (
      depth !== 0 ||
      token(tokens[i]) !== '@' ||
      !names.has(token(tokens[i + 1]) ?? '') ||
      token(tokens[i + 2]) !== '(' ||
      token(tokens[i + 3]) !== '{'
    )
      continue;
    const obj = fields(tokens, i + 3);
    if (!obj || token(tokens[obj.end + 1]) !== ')') continue;
    if (!decoratesClass(tokens, obj.end + 2)) continue;
    const props = new Map<string, Token[]>();
    for (const field of obj.items) {
      const key = field[0];
      if (
        !key ||
        !['string', 'identifier'].includes(key.kind) ||
        !('value' in key) ||
        token(field[1]) !== ':' ||
        props.has(key.value)
      ) {
        props.clear();
        break;
      }
      props.set(key.value, field.slice(2));
    }
    if (!props.has('template')) {
      const t = props.get('templateUrl');
      if (t) accept(t, template);
    }
    const single = props.get('styleUrl'),
      many = props.get('styleUrls');
    if (single && many) continue;
    if (single) accept(single, style);
    if (many && token(many[0]) === '[') {
      const list = fields(many, 0);
      if (list?.end === many.length - 1) for (const part of list.items) accept(part, style);
    }
    i = obj.end;
  }
  return result.sort((a, b) => a.offset - b.offset);
}

// Consume a static media list up to the terminator. A broken or dynamic
// qualifier must not swallow the following rule or manufacture an import.
function importEnd(source: string, start: number, lineComments: boolean): number | undefined {
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    const c = source.charAt(i);
    if (c === ';') return depth === 0 ? i + 1 : undefined;
    if (c === '(') depth++;
    else if (c === ')') {
      if (!depth) return;
      depth--;
    } else if (source.startsWith('//', i)) {
      if (!lineComments) return;
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') i++;
    } else if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) return;
      i = end + 1;
    } else if (!/[\s\w.,:%<>=+/-]/u.test(c)) return;
  }
  return;
}

export class AngularAssets {
  private readonly facts: FrameworkEvidence[] = [];
  private readonly links = new Map<string, FrameworkProof[]>();
  private readonly inventory: ReadonlyMap<string, boolean>;
  private readonly imports = new Map<string, readonly ModuleSpecifierOccurrence[]>();
  private readonly roots: Set<string>;
  private readonly configs = new Set<string>();
  private readonly entries = new Map<TypeScriptProject, Set<string>>();
  private readonly manifest: ProjectManifest;
  private readonly ignore: readonly string[];
  constructor(
    targets: readonly AngularSelection[],
    manifest: ProjectManifest,
    inventory: ReadonlyMap<string, boolean>,
    entries: readonly string[],
    ignore: readonly string[],
  ) {
    this.inventory = inventory;
    this.manifest = manifest;
    this.ignore = ignore;
    this.roots = new Set(entries);
    const seen = new Set<string>();
    for (const { compiler } of targets) {
      this.configs.add(posix.normalize(String(compiler.options['tsConfig'])));
      const script =
        compiler.selector.endsWith(':browser') ||
        compiler.selector === '@angular-devkit/build-angular:karma'
          ? /\.[cm]?jsx?$/u
          : /\.[cm]?[jt]sx?$/u;
      for (const key of ['polyfills', 'styles', 'scripts']) {
        const raw = compiler.options[key];
        const path = compiler.optionPointer(key);
        if (raw === undefined || seen.has(path)) continue;
        seen.add(path);
        const polyfill = key === 'polyfills';
        const values: unknown[] = Array.isArray(raw) ? raw : [raw];
        for (const [i, item] of values.entries()) {
          const value = polyfill ? item : input(item);
          if (typeof value !== 'string' || !value) continue;
          const pointer =
            path +
            (Array.isArray(raw) ? '/' + String(i) : '') +
            (typeof item === 'string' ? '' : '/input');
          const proof = { file: 'angular.json', pointer, value };
          if (polyfill) this.credit(value, proof, proof, true);
          else if (key === 'styles' ? style.test(value) : script.test(value)) {
            if (value.startsWith(prefix)) this.credit(value, proof, proof, false);
            else if (key === 'styles') this.link('.', value, proof);
          }
        }
      }
    }
  }

  private credit(
    value: string,
    origin: FrameworkProof,
    provider: FrameworkProof,
    polyfill: boolean,
  ): void {
    const explicit = value.startsWith(prefix);
    if (polyfill && explicit) return;
    const selector = explicit ? value.slice(prefix.length) : value;
    if (
      !/^(?:@[\w.-]+\/)?[\w-][\w.-]*(?:\/[\w.@+-]+)*$/u.test(selector) ||
      selector.split('/').some((p) => ['.', '..', 'node_modules'].includes(p))
    )
      return;
    const pkg = classifyPackageSpecifier(selector);
    if (
      pkg.kind !== 'external' ||
      !isExactPackageRoot(pkg.packageName) ||
      !this.manifest.declaredDependencyNames.has(pkg.packageName)
    )
      return;
    if (explicit) {
      if (selector === pkg.packageName || matchesIgnoredPath(value, this.ignore)) return;
    } else {
      const first = selector.split('/')[0] ?? '';
      if (
        this.roots.has(first) ||
        matchesIgnoredPath(selector, this.ignore) ||
        ['.ts', '.js', '.mjs', '.cjs', '.tsx', '.jsx'].some((ext) => this.roots.has(selector + ext))
      )
        return;
    }
    this.facts.push({
      kind: 'framework',
      rule: polyfill ? 'angular.polyfill' : 'angular.asset',
      owner: pkg.packageName,
      origin,
      provider,
      selector,
    });
  }

  private link(dir: string, value: string, provider: FrameworkProof): void {
    if (!value || value.startsWith('/') || /[\\:?#%\p{Cc}]/u.test(value) || value.trim() !== value)
      return;
    const file = posix.join(dir, value);
    if (
      file.split('/').some((p) => p === '..' || excluded.has(p)) ||
      matchesIgnoredPath(file, this.ignore)
    )
      return;
    const providers = this.links.get(file) ?? [];
    providers.push(provider);
    this.links.set(file, providers);
  }

  recordImports(
    file: string,
    occurrences: readonly ModuleSpecifierOccurrence[],
    candidates: readonly TypeScriptProject[],
  ): void {
    if (
      !this.inventory.get(file) ||
      isTypeScriptDeclaration(file) ||
      !/\.[cm]?[jt]sx?$/u.test(file)
    )
      return;
    const imports = occurrences.filter(
      (item) =>
        item.kind === 'import' || item.kind === 'export-from' || item.kind === 'dynamic-import',
    );
    if (!imports.length) return;
    this.imports.set(file, imports);
    for (const project of candidates) {
      if (!this.configs.has(project.file)) continue;
      const files = this.entries.get(project) ?? new Set<string>();
      files.add(file);
      this.entries.set(project, files);
    }
  }

  private reachableComponents(): Set<string> {
    // Delay link selection until all source tokens have been seen. A barrel
    // can sort after its component, and two targets can map an alias differently.
    const reachable = new Set<string>();
    for (const [project, pending] of this.entries) {
      const resolve = projectImportResolver(project, this.manifest, this.inventory);
      const allowJs =
        project.options['allowJs'] === true ||
        (project.options['allowJs'] === undefined && project.options['checkJs'] === true);
      // Set iteration visits newly appended files once, including cycles.
      for (const file of pending) {
        reachable.add(file);
        for (const { specifier, kind } of this.imports.get(file) ?? []) {
          const target = resolve(file, specifier, kind);
          if (target && !isTypeScriptDeclaration(target) && (isTypeScriptSource(target) || allowJs))
            pending.add(target);
        }
      }
    }
    return reachable;
  }

  inspector(file: string): ((tokens: readonly Token[], source: string) => void) | undefined {
    if (!file.endsWith('.ts') || file.endsWith('.d.ts') || !this.inventory.get(file)) return;
    return (tokens, source) => {
      const assets = componentLinks(tokens, source);
      if (!assets.length) return;
      const position = createSourcePositioner(source);
      for (const t of assets) {
        if (t.kind !== 'string') continue;
        this.link(posix.dirname(file), t.value, {
          file,
          position: position(t.offset),
          selector: t.value,
        });
      }
    };
  }

  private async read(file: string): Promise<string | undefined> {
    let dir = this.manifest.root;
    for (const part of file.split('/').slice(0, -1)) {
      dir = join(dir, part);
      if (!(await lstat(dir)).isDirectory()) return;
      const boundary = await lstat(join(dir, 'package.json')).catch((err: unknown) => {
        if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return undefined;
        throw err;
      });
      if (boundary) return;
    }
    const bytes = await readConfigFile(join(this.manifest.root, file), { maxBytes: 1024 * 1024 });
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  }

  async evidence(): Promise<FrameworkEvidence[]> {
    if (!this.links.size) return this.facts;
    const reachable = this.reachableComponents();
    for (const [file, links] of this.links) {
      const providers = links.filter((link) => 'pointer' in link || reachable.has(link.file));
      if (!providers.length) continue;
      const source = await this.read(file).catch(() => undefined);
      if (!source) continue;
      const position = createSourcePositioner(source);
      const emit = (selector: string, offset: number): void => {
        const origin = { file, position: position(offset), selector };
        for (const provider of providers) this.credit(selector, origin, provider, false);
      };
      if (template.test(file)) {
        htmlAssets(source, (value, offset, tag) => {
          if (tag === 'link' && value.startsWith(prefix) && style.test(value)) emit(value, offset);
        });
      } else {
        // Only leading, quoted CSS imports. Never evaluate Sass, URLs or expressions.
        const lineComments = !file.endsWith('.css');
        const header =
          /(?:\s+|\/\/[^\r\n]*|\/\*[^]*?\*\/|@charset\s+"[^"]+"\s*;|@import\s+(?:"([^"]+)"|'([^']+)'))/uy;
        for (let m = header.exec(source); m; m = header.exec(source)) {
          if (!lineComments && m[0].startsWith('//')) break;
          const value = m[1] ?? m[2];
          if (!value) continue;
          const end = importEnd(source, header.lastIndex, lineComments);
          if (end === undefined) break;
          header.lastIndex = end;
          if (!style.test(value)) continue;
          // CSS resolves local files relative to the importing stylesheet.
          // A sibling directory, including a symlink, makes a bare path ambiguous.
          const first = value.split('/')[0];
          if (!first || !/^@?[\w.-]+$/u.test(first)) continue;
          if (!value.startsWith(prefix)) {
            const local = await lstat(join(this.manifest.root, posix.dirname(file), first)).then(
              () => true,
              (err: unknown) => !(err instanceof Error && 'code' in err && err.code === 'ENOENT'),
            );
            if (local) continue;
          }
          emit(value, m.index + m[0].indexOf(value) - 1);
        }
      }
    }
    return this.facts;
  }
}
