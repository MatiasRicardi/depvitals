#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat, open, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CONFIG_FILENAME } from '../config/readProjectConfig.js';
import { escapeControlCharacters } from '../reporters/terminalReporter.js';
import { encodeTypeScriptEvidence } from './artifact.js';
import { collectFromInputs } from './collect.js';
import { compilerConfigName, readTypeScriptInputs } from './inputs.js';

export { collectTypeScriptDeclarations } from './collect.js';

const usage = 'Usage: depvitals-collect-typescript <project> --output <path>';

function parseArguments(args: readonly string[]): { project: string; output: string } {
  const [first, second, third] = args;
  const [project, option, output] =
    first === '--output' ? [third, first, second] : [first, second, third];
  if (
    args.length !== 3 ||
    option !== '--output' ||
    project === undefined ||
    project === '' ||
    project.startsWith('-') ||
    output === undefined ||
    output === '' ||
    output.startsWith('-')
  ) {
    throw new Error(usage);
  }
  return { project: resolve(project), output: resolve(output) };
}

async function assertOutput(project: string, output: string): Promise<void> {
  const parent = dirname(output);
  if (relative(parent, await realpath(parent)) !== '') {
    throw new Error('TypeScript evidence output directory must not use symlinks');
  }

  const local = relative(project, output);
  if (
    local === '' ||
    (!isAbsolute(local) &&
      local !== '..' &&
      !local.startsWith('..' + sep) &&
      (local.split(sep).some((part) => part.toLowerCase() === 'node_modules') ||
        ['package.json', CONFIG_FILENAME, compilerConfigName].includes(
          basename(local).toLowerCase(),
        ) ||
        /\.(?:[cm]?[jt]s|[jt]sx|vue)$/iu.test(local)))
  ) {
    throw new Error(`TypeScript evidence output must not replace a project input: ${output}`);
  }

  try {
    if (!(await lstat(output)).isFile()) {
      throw new Error('TypeScript evidence output must be a regular file without symlinks');
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
}

async function writeArtifact(
  project: string,
  output: string,
  text: string,
  inputSha256: string,
): Promise<void> {
  const temporary = join(dirname(output), '.depvitals-evidence-' + randomUUID());
  const handle = await open(temporary, 'wx', 0o600);
  let published = false;
  try {
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }

    if ((await readTypeScriptInputs(project)).inputSha256 !== inputSha256) {
      throw new Error(
        'TypeScript evidence inputs changed during collection. Run the collector again.',
      );
    }
    await assertOutput(project, output);
    await rename(temporary, output);
    published = true;
  } finally {
    if (!published) await rm(temporary, { force: true });
  }
}

async function runCollector(args: readonly string[]): Promise<number> {
  try {
    const { project, output } = parseArguments(args);
    const inputs = await readTypeScriptInputs(project);
    await assertOutput(inputs.project, output);
    const collection = await collectFromInputs(inputs, output);
    const text = encodeTypeScriptEvidence(collection, inputs.inputSha256);
    await writeArtifact(inputs.project, output, text, inputs.inputSha256);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(escapeControlCharacters(message) + '\n');
    return 1;
  }
}

function isExecutableEntry(filename: string | undefined): boolean {
  if (filename === undefined) return false;
  try {
    return relative(fileURLToPath(import.meta.url), realpathSync(filename)) === '';
  } catch {
    return false;
  }
}

if (isExecutableEntry(process.argv[1])) {
  process.exitCode = await runCollector(process.argv.slice(2));
}
