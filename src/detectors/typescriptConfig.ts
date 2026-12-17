/** Lexical usage facts from the selected root's validated TypeScript configuration. */
import { isExactPackageRoot } from '../config/ignoreDependencies.js';
import { ROOT_TSCONFIG_FILENAME, type RootTsconfig } from '../config/readRootTsconfig.js';
import { jsonPointer, type ConfigOccurrence } from '../core/evidence.js';

const INVALID_SUBPATH_CHARACTER = /[^A-Za-z0-9._-]/u;

function selectedPackageRoot(value: string): string | undefined {
  const segments = value.split('/');
  const rootLength = value.startsWith('@') ? 2 : 1;
  const packageName = segments.slice(0, rootLength).join('/');
  if (!isExactPackageRoot(packageName)) return undefined;
  if (
    segments
      .slice(rootLength)
      .some(
        (segment) =>
          segment === '' ||
          segment === '.' ||
          segment === '..' ||
          INVALID_SUBPATH_CHARACTER.test(segment),
      )
  ) {
    return undefined;
  }
  return packageName;
}

function configOccurrence(
  packageName: string,
  pointer: string,
  value: string,
  file: string = ROOT_TSCONFIG_FILENAME,
): ConfigOccurrence {
  return {
    packageName,
    evidence: {
      kind: 'config',
      detector: 'typescript',
      file,
      pointer,
      value,
    },
  };
}

/** Preserve the original value and array index without resolving a selector or its config. */
export function collectTypescriptConfigUsage(
  config: RootTsconfig,
  declaredPackageNames: ReadonlySet<string>,
): readonly ConfigOccurrence[] {
  if (config.kind !== 'usable' || config.extends === undefined) return [];
  const occurrences: ConfigOccurrence[] = [];
  const add = (value: string, index?: number): void => {
    const packageName = selectedPackageRoot(value);
    if (packageName === undefined || !declaredPackageNames.has(packageName)) return;
    const pointer =
      index === undefined ? jsonPointer('extends') : jsonPointer('extends', String(index));
    occurrences.push(configOccurrence(packageName, pointer, value));
  };

  if (typeof config.extends === 'string') {
    add(config.extends);
  } else {
    for (const [index, value] of config.extends.entries()) add(value, index);
  }
  return occurrences;
}

/** Collect eligible declared type facts for activation with report v3. */
export function collectTypescriptTypeUsage(
  config: RootTsconfig,
  declaredPackageNames: ReadonlySet<string>,
  file: string = ROOT_TSCONFIG_FILENAME,
): readonly ConfigOccurrence[] {
  if (config.kind !== 'usable' || config.types === undefined) return [];

  const occurrences: ConfigOccurrence[] = [];
  for (const [index, value] of config.types.entries()) {
    if (value.startsWith('@') || !isExactPackageRoot(value) || declaredPackageNames.has(value)) {
      continue;
    }
    const packageName = `@types/${value}`;
    if (!isExactPackageRoot(packageName) || !declaredPackageNames.has(packageName)) continue;

    const pointer = jsonPointer('compilerOptions', 'types', String(index));
    occurrences.push(configOccurrence(packageName, pointer, value, file));
  }
  return occurrences;
}
