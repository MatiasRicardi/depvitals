/**
 * Why the analysis could not complete.
 *
 * - `unreadable-source`: a discovered source file could not be read from disk.
 * - `invalid-source`: a discovered source file reached a lexical state from which the specifier
 *   extractor cannot safely continue (an unterminated string/comment/template/regex, or a malformed
 *   string escape).
 */
export type AnalysisErrorCode = 'unreadable-source' | 'invalid-source';

/**
 * Operational error for the dependency-analysis engine.
 *
 * The `code` lets callers (the CLI in a later step) render a clean message without matching on error
 * strings, and the preserved `cause` keeps the original filesystem or parsing failure. The affected
 * source-file path is always included in the message so an unreadable or invalid file is never
 * silently skipped.
 */
export class AnalysisError extends Error {
  readonly code: AnalysisErrorCode;

  constructor(message: string, code: AnalysisErrorCode, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'AnalysisError';
    this.code = code;
  }

  static invalidSource(file: string, cause: Error): AnalysisError {
    return new AnalysisError(
      `Source file ${file} could not be analyzed: ${cause.message}`,
      'invalid-source',
      cause,
    );
  }
}
