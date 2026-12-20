/** A rejected optional input is distinct from a fatal manifest or policy error. */
export class InputError extends Error {
  constructor(readonly reason: 'unsupported' | 'ambiguous' | 'limit' | 'unsafe' | 'invalid') {
    super(reason);
  }
}
