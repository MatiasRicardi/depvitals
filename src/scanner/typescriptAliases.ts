import { posix } from 'node:path';
import type { TypeScriptAliases } from '../config/readRootTsconfig.js';
import { evidencePath } from '../core/evidence.js';

const suffixes = ['.ts', '.tsx', '.d.ts', '.js', '.jsx'];
const substitutions: Readonly<Record<string, readonly string[]>> = {
  '.js': suffixes,
  '.jsx': ['.tsx', '.d.ts', '.jsx'],
  '.mjs': ['.mts', '.d.mts', '.mjs'],
  '.cjs': ['.cts', '.d.cts', '.cjs'],
};

function mapTargets(
  specifier: string,
  paths: NonNullable<TypeScriptAliases['paths']>,
): readonly string[] {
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
  if (match === undefined) return [];
  const { captured, targets } = match;
  return targets.map((target) => target.replace('*', () => captured));
}

/** Resolve only local file candidates already selected by ordinary source discovery. */
export function createTypeScriptAliasCheck(
  root: string,
  files: readonly string[],
  aliases: TypeScriptAliases,
): (specifier: string) => boolean {
  const localFiles = new Set(files.map((file) => evidencePath(root, file)));
  const safePath = /^[A-Za-z0-9._@/-]+$/u;
  const base = aliases.baseUrl ?? '.';
  const portable = (path: string): boolean => safePath.test(path) && !posix.isAbsolute(path);
  if (!portable(base) || posix.normalize(base).split('/')[0] === '..') return () => false;

  function hasLocalFile(target: string): boolean {
    if (!portable(target)) return false;
    const file = posix.join(base, target).replace(/\/$/u, '');
    const extension = posix.extname(file);
    const replacements = Object.hasOwn(substitutions, extension)
      ? substitutions[extension]
      : undefined;
    if (replacements !== undefined) {
      return replacements.some((suffix) =>
        localFiles.has(file.slice(0, -extension.length) + suffix),
      );
    }
    if (extension !== '' && /\.(?:[cm]?ts|tsx)$/u.test(extension)) return localFiles.has(file);
    return (
      suffixes.some((suffix) => localFiles.has(file + suffix)) ||
      suffixes.some((suffix) => localFiles.has(posix.join(file, 'index' + suffix)))
    );
  }

  return (specifier) =>
    (aliases.paths !== undefined && mapTargets(specifier, aliases.paths).some(hasLocalFile)) ||
    (aliases.baseUrl !== undefined && hasLocalFile(specifier));
}
