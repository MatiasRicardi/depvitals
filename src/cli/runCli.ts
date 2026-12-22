/**
 * Asynchronous CLI orchestration.
 *
 * `runCli` turns parsed arguments into a plain {@link CliResult}. It performs no process I/O of its
 * own beyond launching the optional compiler worker. The thin adapter in
 * `index.ts` is the only code that renders the result.
 *
 * The responsibilities here are:
 * - delegate argument validation to the pure {@link parseCliArgs};
 * - prepare one validated root/policy/detector context for the analyzer, which alone owns findings;
 * - run one full detailed dependency scan;
 * - render the selected terminal or JSON scan/query projection;
 * - decide the scan exit code from `hasDependencyIssues`, not from the report string;
 * - convert operational failures into a concise CLI error result.
 *
 * It deliberately does not implement any scanning or dependency-analysis logic: that stays in
 * `src/core`, and the reporter stays in `src/reporters`.
 */

import { ProjectConfigError } from '../config/readProjectConfig.js';
import { collectAutomaticEvidence } from '../collector/launch.js';
import {
  AnalysisError,
  analyzeProjectDetailed,
  projectAnalysisResult,
  projectPackageExplanation,
} from '../core/analyzeProject.js';
import { createScanContext } from '../core/scanContext.js';
import { EslintRcJsonError } from '../detectors/eslintRcJsonConfig.js';
import {
  formatTerminalExplanation,
  formatTerminalReport,
  escapeControlCharacters,
  hasDependencyIssues,
} from '../reporters/terminalReporter.js';
import { ProjectManifestError } from '../scanner/projectManifest.js';
import { SourceFilesError } from '../scanner/sourceFiles.js';
import { TypeScriptEvidenceError } from '../scanner/typescriptEvidenceError.js';

import { formatJsonReportV5, orderedSkippedInputs } from '../reporters/jsonReporter.js';
import { parseCliArgs, type ParsedCommand } from './parseCliArgs.js';

/**
 * The rendered CLI result: an exit code and the text to write to each stream. Exactly one of
 * stdout/stderr is non-empty for every command, so a successful scan never mixes a report with an
 * error and a failure never prints a misleading clean report.
 */
export type CliResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

/**
 * Options supplied by the process adapter. Injecting `cwd` (rather than reading `process.cwd()`)
 * keeps the orchestration pure and fully testable without mutating the working directory.
 */
export type CliOptions = {
  version: string;
  cwd: string;
};

const HELP_MESSAGE = [
  'DepVitals',
  '',
  'A simple, lightweight dependency health checker for Node.js projects.',
  '',
  'Usage:',
  '  depvitals [project] [--format terminal|json] [--explain <package>] [--diagnostics] [--typescript-evidence <path>]',
  '',
  'Arguments:',
  '  project          Project directory to analyze (default: current directory)',
  '',
  'Options:',
  '  --format <format>    Output format: terminal or json (default: terminal)',
  '  --explain <package>  Explain one exact package root (default: full scan)',
  '  --diagnostics        Include scan scope diagnostics (full scans only)',
  '  --typescript auto|off|strict  Collect compiler evidence automatically (default), disable it or require it',
  '  --typescript-evidence <path>  Use a validated TypeScript evidence artifact',
  '  -h, --help       Show help',
  '  -v, --version    Show version',
].join('\n');

/**
 * Orchestrate the CLI for the given arguments.
 *
 * @param args - The raw arguments after `node` and the script path.
 * @param options - The package version and the current working directory.
 * @returns The exit code and the stdout/stderr text to render.
 */
export async function runCli(args: readonly string[], options: CliOptions): Promise<CliResult> {
  const command = parseCliArgs(args, options.cwd);

  switch (command.kind) {
    case 'help':
      return { exitCode: 0, stdout: `${HELP_MESSAGE}\n`, stderr: '' };
    case 'version':
      return { exitCode: 0, stdout: `${options.version}\n`, stderr: '' };
    case 'error':
      return { exitCode: 1, stdout: '', stderr: `${command.message}\n` };
    case 'scan':
      return await runScan(command, options.version);
  }
}

/**
 * Run the scan for a single project and render its report.
 *
 * Operational failures from the scanner are converted into a concise CLI error result (exit 1,
 * empty stdout). Any other thrown value is surfaced through a generic fallback message so the CLI
 * never leaks internal error objects and never leaves an unhandled rejection.
 */
async function runScan(
  command: Extract<ParsedCommand, { kind: 'scan' }>,
  version: string,
): Promise<CliResult> {
  const artifactVersion = 2;
  const projectPath = command.projectPath;
  try {
    let context = await createScanContext(
      projectPath,
      command.typescriptEvidencePath === undefined
        ? {}
        : { typescriptEvidencePath: command.typescriptEvidencePath, artifactVersion },
    );
    const mode = command.typescript ?? context.config.typescript ?? 'auto';
    let warning = '';
    let summary = '';
    if (!context.typescriptEvidence && mode !== 'off') {
      const result = collectAutomaticEvidence(projectPath, context, mode, artifactVersion);
      if (result && 'bytes' in result) {
        try {
          context = await createScanContext(projectPath, { memory: result.bytes, artifactVersion });
        } catch (cause) {
          if (mode !== 'auto' || !(cause instanceof TypeScriptEvidenceError)) throw cause;
          // Drop both the rejected evidence and the original project snapshot.
          context = await createScanContext(projectPath);
          warning =
            'Warning: TypeScript analysis unavailable. ' +
            escapeControlCharacters(cause.message) +
            ' Continuing with static analysis.\n';
        }
        const artifact = context.typescriptEvidence?.artifact;
        if (artifact && command.format !== 'json') {
          const count = new Set(artifact.claims.map((claim) => claim.owner)).size;
          summary = `TypeScript analysis enabled (${artifact.compiler.version}). Declaration packages attributed: ${String(count)}.\n\n`;
        }
      } else if (result) {
        const reason = escapeControlCharacters(result.failure);
        if (mode === 'strict')
          return { exitCode: 1, stdout: '', stderr: `TypeScript analysis failed: ${reason}\n` };
        warning = `Warning: TypeScript analysis unavailable. ${reason} Continuing with static analysis.\n`;
      }
    }
    const detailed = await analyzeProjectDetailed(context, {
      diagnostics: command.diagnostics === true,
    });
    const skipped = command.diagnostics
      ? [...context.frameworkInputs.skipped, ...context.typescriptGraph.skipped]
      : [];
    if (command.explain !== undefined) {
      const result = projectPackageExplanation(detailed, command.explain);
      return {
        exitCode: result.exitCode,
        stdout:
          command.format === 'json'
            ? formatJsonReportV5({ mode: 'explain', result }, version)
            : summary + formatTerminalExplanation(result),
        stderr: warning,
      };
    }
    const result = projectAnalysisResult(detailed);
    return {
      exitCode: hasDependencyIssues(result) ? 1 : 0,
      stdout:
        command.format === 'json'
          ? formatJsonReportV5(
              {
                mode: 'scan',
                result: detailed,
                ...(detailed.diagnostics === undefined
                  ? {}
                  : { diagnostics: detailed.diagnostics }),
              },
              version,
              skipped,
            )
          : summary +
            formatTerminalReport(
              result,
              detailed.diagnostics,
              detailed.typescriptResolution !== undefined,
              detailed.packages,
              orderedSkippedInputs(skipped),
            ),
      stderr: warning,
    };
  } catch (error) {
    const message = isOperationalError(error)
      ? error.message
      : unexpectedErrorMessage(projectPath, error);
    return { exitCode: 1, stdout: '', stderr: `${escapeControlCharacters(message)}\n` };
  }
}

/**
 * Operational errors from project inputs and analysis have actionable diagnostics.
 * Other errors use the unexpected-failure fallback.
 */
function isOperationalError(
  error: unknown,
): error is
  | ProjectManifestError
  | SourceFilesError
  | AnalysisError
  | EslintRcJsonError
  | ProjectConfigError
  | TypeScriptEvidenceError {
  return (
    error instanceof ProjectManifestError ||
    error instanceof SourceFilesError ||
    error instanceof AnalysisError ||
    error instanceof EslintRcJsonError ||
    error instanceof ProjectConfigError ||
    error instanceof TypeScriptEvidenceError
  );
}

/**
 * The fallback message for an unexpected thrown value. The path is always included so the failure
 * is traceable; the underlying message is only appended when it is a non-empty, useful `Error`
 * message, so unknown throwables never leak serialized internals.
 */
function unexpectedErrorMessage(projectPath: string, error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return `Unexpected error while analyzing project ${projectPath}: ${error.message}`;
  }

  return `Unexpected error while analyzing project ${projectPath}.`;
}
