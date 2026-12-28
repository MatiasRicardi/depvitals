import type { ViteReactPlugin } from '../config/frameworkInputs.js';
import { isExactPackageRoot } from '../config/ignoreDependencies.js';
import type { FrameworkEvidence, FrameworkProof } from '../core/evidence.js';
import { createSourcePositioner, readTrivia } from '../scanner/moduleSpecifiers.js';
import type { TypeScriptSourceContext } from '../scanner/typescriptAliases.js';

type Directive = { value: string; offset: number };

// TypeScript reads JSX pragmas from leading block comments only. Reject conflicting or
// unsupported forms instead of silently falling back to React.
function directives(source: string): { runtime?: Directive; importSource?: Directive } | undefined {
  const result: { runtime?: Directive; importSource?: Directive; invalid: boolean } = {
    invalid: false,
  };
  const start = source.startsWith('#!')
    ? (/^[^\r\n\u2028\u2029]*/u.exec(source)?.[0].length ?? 0)
    : 0;
  readTrivia(source, start, source.length, undefined, (from, to) => {
    // Keep the terminator in the token stream. Without a separating space, the
    // compiler includes it in the argument. Multiple pragmas per line are ambiguous.
    const body = source.slice(from, to);
    for (const line of body.matchAll(/[^\r\n\u2028\u2029]+/gu)) {
      if (!/@jsx/iu.test(line[0])) continue;
      const match = /^[^@]*@jsx(Runtime|ImportSource)[ \t]+(\S+)[ \t]*(?:\*\/)?$/iu.exec(line[0]);
      const value = match?.[2];
      if (!match || !value) {
        result.invalid = true;
        continue;
      }
      const option = match[1]?.toLowerCase() === 'runtime' ? 'runtime' : 'importSource';
      if (result[option] && result[option].value !== value) result.invalid = true;
      result[option] = { value, offset: from + line.index + line[0].lastIndexOf(value) };
    }
  });
  return result.invalid ? undefined : result;
}

export function jsxRuntimeEvidence(
  file: string,
  source: string,
  offsets: readonly number[],
  context: TypeScriptSourceContext | undefined,
  declared: ReadonlySet<string>,
  plugin?: ViteReactPlugin,
): FrameworkEvidence[] {
  const { selected, jsx, jsxImportSource } = context ?? {};
  if (context?.ambiguous || selected?.unresolvedBases.length || (!jsx && !plugin)) return [];
  if (jsx && !['react', 'react-jsx', 'react-jsxdev'].includes(jsx.value)) return [];
  const overrides = directives(source);
  if (!overrides || (overrides.runtime && overrides.runtime.value !== 'automatic')) return [];
  const { runtime, importSource } = overrides;
  if ((jsx?.value === 'react' || plugin?.classic) && !runtime && !importSource) return [];
  // SWC passes React explicitly when its option is omitted. The React plugin
  // leaves it to esbuild, which can use the project's import source instead.
  const pluginSource = plugin?.importSource ?? (plugin?.swc ? 'react' : undefined);
  if (!importSource && jsxImportSource && pluginSource && pluginSource !== jsxImportSource.value)
    return [];
  const owner = importSource?.value ?? jsxImportSource?.value ?? pluginSource ?? 'react';
  if (
    !declared.has(owner) ||
    !isExactPackageRoot(owner) ||
    owner.split('/').includes('node_modules')
  )
    return [];
  const positionAt = createSourcePositioner(source);
  let provider: FrameworkProof;
  if (importSource) provider = { file, position: positionAt(importSource.offset), selector: owner };
  else if (jsxImportSource)
    provider = {
      file: jsxImportSource.file,
      pointer: '/compilerOptions/jsxImportSource',
      value: owner,
    };
  else if (plugin?.importSource) provider = plugin.proof;
  else if (runtime && (jsx?.value === 'react' || (plugin?.classic && !jsx)))
    provider = { file, position: positionAt(runtime.offset), selector: runtime.value };
  // An agreeing production transform can cite the active plugin call.
  // Only the compiler mode proves a development runtime.
  else if (plugin && !plugin.classic && jsx?.value !== 'react-jsxdev') provider = plugin.proof;
  else {
    if (!selected || !jsx) return [];
    const value = selected.options['jsx'];
    if (typeof value !== 'string') return [];
    provider = { file: jsx.file, pointer: '/compilerOptions/jsx', value };
  }
  if ('pointer' in provider && !provider.file.endsWith('.json')) return [];
  const selector = owner + (jsx?.value === 'react-jsxdev' ? '/jsx-dev-runtime' : '/jsx-runtime');
  return offsets.map((offset) => ({
    kind: 'framework',
    rule: 'react.jsx',
    origin: { file, position: positionAt(offset), selector: '<' },
    provider,
    owner,
    selector,
  }));
}
