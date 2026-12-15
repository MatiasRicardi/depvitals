import { extname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import type { TypeScriptAliases } from '../config/readRootTsconfig.js';
import { isTypeScriptSource } from './sourceFiles.js';

const suffixes = ['.ts', '.tsx', '.d.ts', '.js', '.jsx'];
const jsxSuffixes = ['.tsx', '.ts', '.d.ts', '.jsx', '.js'];
const esmSuffixes = ['.mts', '.d.mts', '.mjs'];
const cjsSuffixes = ['.cts', '.d.cts', '.cjs'];
const substitutions = new Map([
  ['.ts', suffixes],
  ['.d.ts', suffixes],
  ['.js', suffixes],
  ['.tsx', jsxSuffixes],
  ['.jsx', jsxSuffixes],
  ['.mts', esmSuffixes],
  ['.d.mts', esmSuffixes],
  ['.mjs', esmSuffixes],
  ['.cts', cjsSuffixes],
  ['.d.cts', cjsSuffixes],
  ['.cjs', cjsSuffixes],
]);

function mapTargets(
  specifier: string,
  paths: NonNullable<TypeScriptAliases['paths']>,
): readonly string[] | undefined {
  const exact = paths.get(specifier);
  if (exact !== undefined && !specifier.includes('*')) return exact;
  let match: { prefixLength: number; captured: string; targets: readonly string[] } | undefined;
  for (const [pattern, targets] of paths) {
    const star = pattern.indexOf('*');
    if (star === -1 || (match !== undefined && match.prefixLength >= star)) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (
      specifier.length >= prefix.length + suffix.length &&
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix)
    ) {
      match = {
        prefixLength: star,
        captured: specifier.slice(star, specifier.length - suffix.length),
        targets,
      };
    }
  }
  if (match === undefined) return undefined;
  const { captured, targets } = match;
  return captured === ''
    ? targets
    : targets.map((target) => target.replaceAll('*', () => captured));
}

/** Only root-owned files establish local evidence. Known or potentially external targets stop lookup. */
export function createTypeScriptAliasCheck(
  root: string,
  files: ReadonlyMap<string, boolean>,
  aliases: TypeScriptAliases,
): (specifier: string) => boolean {
  function localPath(from: string, path: string): string | undefined {
    const normalized = path.replaceAll('\\', '/');
    if (normalized.includes('\0') || (win32.isAbsolute(normalized) && !isAbsolute(normalized)))
      return undefined;
    const resolved = resolve(from, normalized);
    const fromRoot = relative(root, resolved);
    return isAbsolute(fromRoot) || fromRoot.split(sep)[0] === '..' ? undefined : resolved;
  }

  const base = localPath(root, aliases.baseUrl ?? '.');
  if (base === undefined) return () => false;
  const baseDirectory = base;

  function resolveTarget(
    target: string,
    explicit: boolean,
    typeScriptPass: boolean,
  ): boolean | undefined {
    const file = localPath(baseDirectory, target);
    // Do not probe the filesystem outside the scan. A later target cannot prove locality.
    if (file === undefined) return false;
    const extension = /\.d\.[cm]?ts$/u.exec(file)?.[0] ?? extname(file);
    const replacements = substitutions.get(extension);
    if (explicit && replacements !== undefined) {
      const exact = files.get(file);
      if (exact !== undefined) return exact;
    }
    const stem = extension === '' ? file : file.slice(0, -extension.length);
    for (const suffix of replacements ?? []) {
      if (isTypeScriptSource(suffix) !== typeScriptPass) continue;
      const candidate = files.get(stem + suffix);
      if (candidate !== undefined) return candidate;
    }
    for (const suffix of suffixes) {
      if (isTypeScriptSource(suffix) !== typeScriptPass) continue;
      const candidate = files.get(file + suffix);
      if (candidate !== undefined) return candidate;
    }
    for (const suffix of suffixes) {
      if (isTypeScriptSource(suffix) !== typeScriptPass) continue;
      const candidate = files.get(join(file, 'index' + suffix));
      if (candidate !== undefined) return candidate;
    }
    return undefined;
  }

  function resolveTargets(
    targets: readonly string[],
    explicit: boolean,
    typeScriptPass: boolean,
  ): boolean | undefined {
    for (const target of targets) {
      const resolved = resolveTarget(target, explicit, typeScriptPass);
      if (resolved !== undefined) return resolved;
    }
    return undefined;
  }

  return (specifier) => {
    const mapped = aliases.paths === undefined ? undefined : mapTargets(specifier, aliases.paths);
    if (mapped === undefined && aliases.baseUrl === undefined) return false;
    const targets = mapped ?? [specifier];
    const explicit = mapped !== undefined;
    // Node10 checks TypeScript and declarations across the entire mapping before implicit JS.
    return (
      resolveTargets(targets, explicit, true) ?? resolveTargets(targets, explicit, false) ?? false
    );
  };
}
