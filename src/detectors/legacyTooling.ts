import { posix } from 'node:path';
import { isExactPackageRoot } from '../config/ignoreDependencies.js';
import type { ConfigOccurrence } from '../core/evidence.js';
import { isRootGruntfile } from '../scanner/sourceFiles.js';
import type { Token } from '../scanner/moduleSpecifiers.js';

const providers = new Map<string, string[]>([
  ['connect', ['grunt-contrib-connect']],
  ['copy', ['grunt-contrib-copy']],
  ['less', ['grunt-contrib-less']],
  ['watch', ['grunt-contrib-watch']],
  ['uglify', ['grunt-contrib-uglify', 'grunt-contrib-uglify-es']],
  ['filerev', ['grunt-filerev']],
  ['filerev_replace', ['grunt-filerev-replace']],
  ['jslint', ['grunt-jslint']],
  ['jsonlint', ['grunt-jsonlint']],
  ['processhtml', ['grunt-processhtml']],
  ['svg_sprite', ['grunt-svg-sprite']],
  ['webfont', ['grunt-webfont']],
]);

// Treat node_modules as a project asset prefix, never as an instruction to read a file.
function assetOwner(value: string, file: string): { name: string; bower: boolean } | undefined {
  const path = value.split(/[?#]/u, 1)[0] ?? '';
  const prefix = /^(?:\/|(?:\.\.?\/)*)(node_modules|bower_components)\//u.exec(path);
  if (!prefix || /[\\{}%]/u.test(path)) return;
  const bower = prefix[1] === 'bower_components';
  if (
    prefix[0].includes('../') &&
    !posix.join(posix.dirname(file), path).startsWith(bower ? 'bower_components/' : 'node_modules/')
  )
    return;
  const parts = path.slice(prefix[0].length).split('/');
  if (
    parts.some(
      (p) => !p || p === '..' || p === '.' || p === 'node_modules' || p === 'bower_components',
    )
  )
    return;
  const size = parts[0]?.startsWith('@') ? 2 : 1;
  const name = parts.slice(0, size).join('/');
  return parts.length > size && isExactPackageRoot(name) ? { name, bower } : undefined;
}

// Consume complete tags, including quoted attributes, before looking for another start tag.
export function htmlAssets(
  source: string,
  emit: (value: string, offset: number, tag: 'script' | 'link') => void,
): void {
  const tags = /<([a-z][\w:-]*)(?=[\s/>])|<!--/giu;
  for (let match = tags.exec(source); match; match = tags.exec(source)) {
    const tag = match[1]?.toLowerCase();
    if (!tag) {
      const end = source.indexOf('-->', tags.lastIndex);
      if (end < 0) return;
      tags.lastIndex = end + 3;
      continue;
    }
    const attrs = new Map<string, string>();
    const attr = /\s*([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/uy;
    let cursor = tags.lastIndex;
    while (cursor < source.length) {
      attr.lastIndex = cursor;
      const item = attr.exec(source);
      if (!item) break;
      const key = item[1]?.toLowerCase();
      if (key && !attrs.has(key)) attrs.set(key, item[2] ?? item[3] ?? item[4] ?? '');
      cursor = attr.lastIndex;
    }
    const end = /\s*\/?>/uy;
    end.lastIndex = cursor;
    if (!end.test(source)) return;
    tags.lastIndex = end.lastIndex;
    const value =
      tag === 'script'
        ? attrs.get('src')
        : tag === 'link' && attrs.get('rel')?.toLowerCase().split(/\s+/u).includes('stylesheet')
          ? attrs.get('href')
          : undefined;
    if (value && (tag === 'script' || tag === 'link')) emit(value, match.index, tag);
    if (['script', 'style', 'textarea', 'title'].includes(tag)) {
      const close = /<\/(script|style|textarea|title)\s*>/giu;
      close.lastIndex = tags.lastIndex;
      let found;
      do {
        found = close.exec(source);
        if (!found) return;
      } while (found[1]?.toLowerCase() !== tag);
      tags.lastIndex = close.lastIndex;
    }
  }
}

export type LegacyNotice = 'bower-project' | 'grunt-project' | 'grunt-ambiguous' | 'grunt-jit';

export type LegacyHint = {
  readonly packageName: string;
  readonly reason:
    | 'bower-asset'
    | 'bower-duplicate'
    | 'bower-umd'
    | 'grunt-command'
    | 'grunt-task'
    | 'grunt-alias'
    | 'grunt-jit';
  readonly file: string;
  readonly value: string;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// A guard alone is insufficient. Require both branches to call the same factory
// and record only the literal's quote offset, preserving other imports in the file.
function umdOffsets(tokens: readonly Token[]): Set<number> {
  const offsets = new Set<number>();
  const word = (index: number): string | undefined => {
    const token = tokens[index];
    return token?.kind === 'identifier' || token?.kind === 'punct' ? token.value : undefined;
  };
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== 'identifier' || token.value !== 'if') continue;
    let cursor = index + 1;
    function consume(...parts: string[]): boolean {
      if (!parts.every((part, i) => word(cursor + i) === part)) return false;
      cursor += parts.length;
      return true;
    }
    function comparison(operator: '=' | '!', value: string): boolean {
      if (!consume(operator, '=')) return false;
      consume('=');
      const literal = tokens[cursor++];
      return literal?.kind === 'string' && literal.value === value;
    }
    if (!consume('(', 'typeof', 'module')) continue;
    if (word(cursor) === '!') {
      if (
        !comparison('!', 'undefined') ||
        !consume('&', '&', 'typeof', 'module', '.', 'exports') ||
        !comparison('=', 'object')
      )
        continue;
    } else if (!comparison('=', 'object') || !consume('&', '&', 'module', '.', 'exports')) continue;
    if (!consume(')', '{', 'module', '.', 'exports', '=')) continue;
    const factory = tokens[cursor++];
    if (factory?.kind !== 'identifier' || !consume('(', 'require', '(')) continue;
    const arg = tokens[cursor++];
    if (arg?.kind !== 'string' || !consume(')', ')')) continue;
    consume(';');
    if (!consume('}', 'else')) continue;
    consume('{');
    if (consume('return') && tokens[cursor]?.lineBreakBefore === true) continue;
    if (!consume(factory.value, '(')) continue;
    const globalName = word(cursor++);
    if (
      globalName &&
      ['root', 'window', 'global', 'globalThis', 'this'].includes(globalName) &&
      consume('.', arg.value, ')')
    )
      offsets.add(arg.offset);
  }
  return offsets;
}

export class LegacyTooling {
  readonly hints: LegacyHint[] = [];
  private readonly bowerNames = new Map<string, string | null>();
  private readonly assets: { name: string; file: string; value: string }[] = [];
  private readonly loaded = new Set<string>();
  private readonly umd = new Map<string, Set<number>>();
  private readonly explicit = new Set<string>();
  private jitFile = '';
  private readBower(source: string): void {
    let manifest: unknown;
    try {
      manifest = JSON.parse(source.replace(/^\uFEFF/u, ''));
    } catch {
      return;
    }
    if (!record(manifest)) return;
    for (const group of ['dependencies', 'devDependencies']) {
      const entries = manifest[group];
      if (!record(entries)) continue;
      for (const [name, version] of Object.entries(entries)) {
        if (!isExactPackageRoot(name) || typeof version !== 'string' || !version.trim()) continue;
        const key = name.toLowerCase();
        const prior = this.bowerNames.get(key);
        this.bowerNames.set(key, prior === undefined || prior === name ? name : null);
      }
    }
  }
  isUmd(file: string, offset: number): boolean {
    return this.umd.get(file)?.has(offset) === true;
  }
  isBrowserArm(file: string, name: string): boolean {
    if (this.declared.has(name) || !this.loaded.has(name)) return false;
    this.hints.push({ packageName: name, reason: 'bower-umd', file, value: name });
    return true;
  }
  private finishBower(): void {
    for (const { name, file, value } of this.assets) {
      const packageName = name.toLowerCase();
      if (this.bowerNames.get(packageName) !== name) continue;
      if (/\.[cm]?js$/iu.test(value.split(/[?#]/u, 1)[0] ?? '')) this.loaded.add(packageName);
      this.hints.push({
        packageName,
        file,
        value,
        reason: this.declared.has(packageName) ? 'bower-duplicate' : 'bower-asset',
      });
    }
  }

  readonly facts: ConfigOccurrence[] = [];
  private readonly tasks: { alias: string; file: string; value: string; pointer: string }[] = [];
  private readonly aliases = new Set<string>();
  private loader = false;
  private grunt = false;
  private jit = false;
  private collision = false;
  private readonly declared: ReadonlySet<string>;
  constructor(declared: ReadonlySet<string>) {
    this.declared = declared;
  }

  private asset(file: string, value: string, offset: number, detector: 'html' | 'grunt'): void {
    const owner = assetOwner(value, file);
    if (!owner) return;
    const packageName = owner.name;
    if (owner.bower) this.assets.push({ name: packageName, file, value });
    else
      this.facts.push({
        packageName,
        evidence: { kind: 'config', detector, file, value, pointer: '/asset/' + String(offset) },
      });
  }

  readData(file: string, source: string): void {
    if (file === 'bower.json') {
      this.readBower(source);
      return;
    }
    if (!file.endsWith('.yml') && !file.endsWith('.yaml')) {
      htmlAssets(source, (value, offset) => {
        this.asset(file, value, offset, 'html');
      });
      return;
    }
    // Only top-level task aliases with simple lists. Never expand tags, anchors or nested maps.
    let active: string | undefined;
    for (const [line, raw] of source.split(/\r?\n/u).entries()) {
      const text = raw.replace(/(?:^|\s)#.*/u, '').trimEnd();
      if (!text) continue;
      const header = /^(['"]?)([\w-]+)\1:(?:\s*\[([^\]]*)\])?$/u.exec(text);
      const alias = header?.[2];
      const list = header?.[3];
      if (alias) this.aliases.add(alias);
      const item: string | undefined = active ? /^\s*-\s+(.+)$/u.exec(text)?.[1] : undefined;
      active = item !== undefined ? active : list === undefined ? alias : undefined;
      const owner = alias ?? active;
      if (!owner) continue;
      const values = list?.split(',') ?? (item ? [item] : []);
      for (const [index, part] of values.entries()) {
        const value = /^(['"]?)([\w-]+(?::[\w.-]+)*)\1$/u.exec(part.trim())?.[2];
        if (value)
          this.tasks.push({
            alias: owner,
            file,
            value,
            pointer: '/task/' + String(line) + '/' + String(index),
          });
      }
    }
  }

  inspector(file: string): ((tokens: readonly Token[]) => void) | undefined {
    if (/^(?:lib|vendor|vendors)\/.*\.js$/u.test(file))
      return (tokens) => {
        const offsets = umdOffsets(tokens);
        if (offsets.size) this.umd.set(file, offsets);
      };
    const root = isRootGruntfile(file);
    if (!root && !/^grunt\/.*\.[cm]?js$/u.test(file)) return;
    return (tokens) => {
      this.inspect(file, root, tokens);
    };
  }

  private inspect(file: string, root: boolean, tokens: readonly Token[]): void {
    if (root) {
      this.grunt = true;
    }
    const word = (i: number): string | undefined => {
      const t = tokens[i];
      return t?.kind === 'identifier' || t?.kind === 'punct' ? t.value : undefined;
    };
    // A similarly named property elsewhere in the Gruntfile is not a loader option.
    let optionsStart = -1;
    let depth = 0;
    for (const [i, t] of tokens.entries()) {
      if (i === optionsStart || depth > 0) {
        if (word(i) === '{') depth++;
        else if (word(i) === '}') depth--;
        else if (
          depth === 1 &&
          (word(i - 1) === '{' || word(i - 1) === ',') &&
          (t.kind === 'identifier' || t.kind === 'string') &&
          t.value === 'jitGrunt' &&
          word(i + 1) === ':' &&
          word(i + 2) === 'true' &&
          (word(i + 3) === ',' || word(i + 3) === '}')
        ) {
          this.jit = true;
          this.jitFile = file;
        }
      }
      if (t.kind !== 'string') continue;
      const close = word(i + 1) === ',' ? i + 2 : i + 1;
      const singleArgument = word(i - 1) === '(' && word(close) === ')';
      if (
        root &&
        t.value === 'load-grunt-config' &&
        word(i - 3) !== '.' &&
        word(i - 2) === 'require' &&
        singleArgument &&
        word(close + 1) === '(' &&
        word(close + 2) === 'grunt' &&
        (word(close + 3) === ')' || word(close + 3) === ',')
      ) {
        this.loader = true;
        if (word(close + 3) === ',' && word(close + 4) === '{') optionsStart = close + 4;
      }
      if (
        word(i - 5) !== '.' &&
        word(i - 4) === 'grunt' &&
        word(i - 3) === '.' &&
        word(i - 2) === 'loadNpmTasks' &&
        singleArgument &&
        isExactPackageRoot(t.value)
      ) {
        this.explicit.add(t.value);
        this.facts.push({
          packageName: t.value,
          evidence: {
            kind: 'config',
            detector: 'grunt',
            file,
            pointer: '/loadNpmTasks/' + String(t.offset),
            value: t.value,
          },
        });
      } else if (
        ['[', ',', ':', '='].includes(word(i - 1) ?? '') &&
        [']', ',', '}', ';'].includes(word(i + 1) ?? '')
      )
        this.asset(file, t.value, t.offset, 'grunt');
    }
  }

  finish(gruntCommand: boolean, scripts: Readonly<Record<string, string>>): LegacyNotice[] {
    this.finishBower();
    const notices: LegacyNotice[] = [];
    if (this.grunt) notices.push('grunt-project');
    const invoked = new Set<string>();
    if (gruntCommand && !this.loader) {
      for (const script of Object.values(scripts)) {
        const alias = /^grunt[ \t]+(\w[\w-]*)$/u.exec(script.trim())?.[1];
        if (alias) invoked.add(alias);
      }
    }
    if (this.loader || invoked.size) {
      for (const { alias, ...task } of this.tasks) {
        if (!this.loader && !invoked.has(alias)) continue;
        const name = task.value.split(':')[0] ?? '';
        if (this.aliases.has(name)) continue;
        const candidates = providers.get(name)?.filter((p) => this.declared.has(p)) ?? [];
        if (!this.loader || candidates.length > 1) {
          if (candidates.length > 1) this.collision = true;
          for (const packageName of candidates)
            this.hints.push({
              packageName,
              reason: this.loader ? 'grunt-task' : 'grunt-alias',
              file: task.file,
              value: task.value,
            });
        }
        if (!this.loader) continue;
        const selected =
          candidates.length > 1 ? candidates.filter((p) => this.explicit.has(p)) : candidates;
        if (selected.length === 1 && selected[0])
          this.facts.push({
            packageName: selected[0],
            evidence: { kind: 'config', detector: 'grunt', ...task },
          });
      }
    }
    const competingCommands =
      gruntCommand && this.declared.has('grunt') && this.declared.has('grunt-cli');
    if (this.collision || competingCommands) notices.push('grunt-ambiguous');
    if (this.loader && this.jit) notices.push('grunt-jit');
    if (competingCommands) {
      for (const packageName of ['grunt', 'grunt-cli'])
        this.hints.push({
          packageName,
          reason: 'grunt-command',
          file: 'package.json',
          value: 'grunt',
        });
    }
    if (this.loader && this.jit && this.declared.has('jit-grunt'))
      this.hints.push({
        packageName: 'jit-grunt',
        reason: 'grunt-jit',
        file: this.jitFile,
        value: 'jitGrunt',
      });
    return notices;
  }
}
