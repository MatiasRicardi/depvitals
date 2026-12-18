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
function assetOwner(value: string, file: string): string | undefined {
  const path = value.split(/[?#]/u, 1)[0] ?? '';
  if (!/^(?:\/|(?:\.\.?\/)*)node_modules\//u.test(path) || /[\\{}%]/u.test(path)) return;
  if (path.startsWith('../') && !posix.join(posix.dirname(file), path).startsWith('node_modules/'))
    return;
  const parts = path.slice(path.indexOf('node_modules/') + 13).split('/');
  if (parts.some((p) => !p || p === '..' || p === '.' || p === 'node_modules')) return;
  const size = parts[0]?.startsWith('@') ? 2 : 1;
  const name = parts.slice(0, size).join('/');
  return parts.length > size && isExactPackageRoot(name) ? name : undefined;
}

// Consume complete tags, including quoted attributes, before looking for another start tag.
function htmlAssets(source: string, emit: (value: string, offset: number) => void): void {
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
    if (value) emit(value, match.index);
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

export class LegacyTooling {
  readonly facts: ConfigOccurrence[] = [];
  private readonly tasks: { file: string; value: string; pointer: string }[] = [];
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
    const packageName = assetOwner(value, file);
    if (packageName)
      this.facts.push({
        packageName,
        evidence: { kind: 'config', detector, file, value, pointer: '/asset/' + String(offset) },
      });
  }

  readData(file: string, source: string): void {
    if (!file.endsWith('.yml') && !file.endsWith('.yaml')) {
      htmlAssets(source, (value, offset) => {
        this.asset(file, value, offset, 'html');
      });
      return;
    }
    // Only top-level task aliases with simple lists. Never expand tags, anchors or nested maps.
    let active = false;
    for (const [line, raw] of source.split(/\r?\n/u).entries()) {
      const text = raw.replace(/(?:^|\s)#.*/u, '').trimEnd();
      if (!text) continue;
      const header = /^(['"]?)([\w-]+)\1:(?:\s*\[([^\]]*)\])?$/u.exec(text);
      const alias = header?.[2];
      const list = header?.[3];
      if (alias) this.aliases.add(alias);
      const item: string | undefined = active ? /^\s*-\s+(.+)$/u.exec(text)?.[1] : undefined;
      active = (alias !== undefined && list === undefined) || item !== undefined;
      const values = list?.split(',') ?? (item ? [item] : []);
      for (const [index, part] of values.entries()) {
        const value = /^(['"]?)([\w-]+(?::[\w.-]+)*)\1$/u.exec(part.trim())?.[2];
        if (value)
          this.tasks.push({ file, value, pointer: '/task/' + String(line) + '/' + String(index) });
      }
    }
  }

  inspector(file: string): ((tokens: readonly Token[]) => void) | undefined {
    const root = isRootGruntfile(file);
    if (!root && !/^grunt\/.*\.[cm]?js$/u.test(file)) return;
    return (tokens) => {
      this.inspect(file, root, tokens);
    };
  }

  private inspect(file: string, root: boolean, tokens: readonly Token[]): void {
    if (root) this.grunt = true;
    const word = (i: number): string | undefined => {
      const t = tokens[i];
      return t?.kind === 'identifier' || t?.kind === 'punct' ? t.value : undefined;
    };
    for (const [i, t] of tokens.entries()) {
      if (
        root &&
        t.kind === 'identifier' &&
        t.value === 'jitGrunt' &&
        word(i + 1) === ':' &&
        word(i + 2) === 'true'
      )
        this.jit = true;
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
        word(close + 2) === 'grunt'
      )
        this.loader = true;
      if (
        word(i - 5) !== '.' &&
        word(i - 4) === 'grunt' &&
        word(i - 3) === '.' &&
        word(i - 2) === 'loadNpmTasks' &&
        singleArgument &&
        isExactPackageRoot(t.value)
      ) {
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

  finish(gruntCommand: boolean): LegacyNotice[] {
    const notices: LegacyNotice[] = [];
    if (this.grunt) notices.push('grunt-project');
    if (this.loader) {
      for (const task of this.tasks) {
        const name = task.value.split(':')[0] ?? '';
        if (this.aliases.has(name)) continue;
        const candidates = providers.get(name)?.filter((p) => this.declared.has(p)) ?? [];
        if (candidates.length > 1) this.collision = true;
        else if (candidates[0])
          this.facts.push({
            packageName: candidates[0],
            evidence: { kind: 'config', detector: 'grunt', ...task },
          });
      }
    }
    if (
      this.collision ||
      (gruntCommand && this.declared.has('grunt') && this.declared.has('grunt-cli'))
    )
      notices.push('grunt-ambiguous');
    if (this.loader && this.jit) notices.push('grunt-jit');
    return notices;
  }
}
