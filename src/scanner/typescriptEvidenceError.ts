export class TypeScriptEvidenceError extends Error {
  constructor(path: string, detail: string, options?: ErrorOptions) {
    super(`Invalid TypeScript evidence at ${path}: ${detail}`, options);
    this.name = 'TypeScriptEvidenceError';
  }
}
