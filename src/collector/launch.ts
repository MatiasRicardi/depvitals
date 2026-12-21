import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { typeScriptEvidenceByteLimit } from './artifact.js';
import type { ScanContext } from '../core/scanContext.js';

/** The worker path is fixed by the installed CLI. Never select a launcher from the target. */
export function collectAutomaticEvidence(
  projectPath: string,
  context: ScanContext,
  mode: 'auto' | 'strict',
  version: 1 | 2 = 1,
): { bytes: Buffer } | { failure: string } | undefined {
  if (
    mode === 'auto' &&
    ((!context.rootEntries.includes('tsconfig.json') &&
      !(version === 2 && context.typescriptGraph.projects.length > 0)) ||
      (!context.manifest.declaredDependencyNames.has('typescript') &&
        !existsSync(join(projectPath, 'node_modules/typescript/package.json'))))
  )
    return undefined;
  const worker = fileURLToPath(new URL('../../dist/collector/automatic.js', import.meta.url));
  const child = spawnSync(
    process.execPath,
    ['--max-old-space-size=1024', worker, projectPath, ...(version === 2 ? ['2'] : [])],
    {
      timeout: 60000,
      killSignal: 'SIGKILL',
      maxBuffer: typeScriptEvidenceByteLimit + 1024,
      env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' },
    },
  );

  if (child.status === 0 && child.stdout.length > 0) return { bytes: child.stdout };
  return {
    failure:
      child.error?.message ?? (child.stderr.toString('utf8').trim() || 'Compiler worker failed'),
  };
}
