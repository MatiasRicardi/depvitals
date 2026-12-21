#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { constants, readFileSync, realpathSync } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { handleOutputError } from '../cli/outputError.js';
import { CONFIG_FILENAME } from '../config/readProjectConfig.js';
import { escapeControlCharacters } from '../reporters/terminalReporter.js';
import {
  encodeTypeScriptEvidence,
  isTypeScriptEvidenceOutput,
  typeScriptEvidenceByteLimit,
} from './artifact.js';
import { collectGraphEvidence, collectFromInputs } from './collect.js';
import { supportedVersion } from './compiler.js';
import { compilerConfigName, jsonDiskPath, readTypeScriptInputs } from './inputs.js';

export { collectTypeScriptDeclarations } from './collect.js';

const usage = 'Usage: depvitals-collect-typescript <project> --output <path>';
const help = [
  'DepVitals TypeScript evidence collector',
  '',
  usage,
  '',
  `Requires project-local TypeScript ${supportedVersion} and a local project graph using Node16, NodeNext, CommonJS/Node or ESNext/Bundler. Writes TypeScript evidence v2.`,
  'Run this command against a project and compiler you trust.',
  '',
  '  -h, --help     Show help',
  '  -v, --version  Show version',
].join('\n');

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

  let existing;
  try {
    existing = await lstat(output);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  if (!existing.isFile()) {
    throw new Error('TypeScript evidence output must be a regular file without symlinks');
  }
  if (
    existing.size > typeScriptEvidenceByteLimit ||
    !(await matchesEvidenceOutput(output, existing.size))
  ) {
    throw new Error(
      `TypeScript evidence output must not replace an existing non-artifact file: ${output}. Choose a new output path.`,
    );
  }
}

async function matchesEvidenceOutput(output: string, size: number): Promise<boolean> {
  const handle = await open(output, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    // Read at most one byte beyond the observed size to detect growth without an unbounded read.
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset === size && isTypeScriptEvidenceOutput(bytes.subarray(0, offset));
  } finally {
    await handle.close();
  }
}

async function writeArtifact(
  project: string,
  output: string,
  text: string,
  verifySources: () => Promise<void>,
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

    // Serialize the final snapshot check and rename across collector processes.
    const lock = output + '.depvitals.lock';
    try {
      await mkdir(lock, { mode: 0o700 });
    } catch (cause) {
      if (cause instanceof Error && 'code' in cause && cause.code === 'EEXIST') {
        throw new Error(
          `TypeScript evidence output is locked: ${lock}. Retry when the other collector finishes.`,
          { cause },
        );
      }
      throw cause;
    }
    try {
      await assertOutput(project, output);
      // Recheck sources after reading the previous artifact, immediately before publication.
      await verifySources();
      await rename(temporary, output);
      published = true;
    } finally {
      await rmdir(lock);
    }
  } finally {
    if (!published) await rm(temporary, { force: true });
  }
}

export async function runCollector(args: readonly string[], version: 1 | 2 = 2): Promise<number> {
  try {
    const [flag] = args;
    if (args.length === 1 && (flag === '--help' || flag === '-h')) {
      process.stdout.write(help + '\n');
      return 0;
    }
    if (args.length === 1 && (flag === '--version' || flag === '-v')) {
      const { version } = JSON.parse(
        readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
      ) as { version: string };
      process.stdout.write(version + '\n');
      return 0;
    }
    const { project, output: requestedOutput } = parseArguments(args);
    const output = jsonDiskPath(requestedOutput);
    if (version === 2) {
      const root = await realpath(project);
      await assertOutput(root, output);
      const { text, verifySources } = await collectGraphEvidence(project, output);
      await writeArtifact(root, output, text, verifySources);
      return 0;
    }
    const inputs = await readTypeScriptInputs(project, undefined, output);
    await assertOutput(inputs.project, output);
    const { collection, verifySources } = await collectFromInputs(inputs, output);
    const text = encodeTypeScriptEvidence(collection, inputs.inputSha256);
    await writeArtifact(inputs.project, output, text, verifySources);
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
  process.stdout.on('error', handleOutputError);
  process.stderr.on('error', handleOutputError);
  process.exitCode = await runCollector(process.argv.slice(2));
}
