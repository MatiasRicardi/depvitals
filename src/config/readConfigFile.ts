import { constants, lstat, open, realpath } from 'node:fs/promises';
import { relative } from 'node:path';
import { InputError } from './inputError.js';

/** Read only from the descriptor whose identity matches the selected regular file. */
export async function readConfigFile(
  path: string,
  options: { maxBytes?: number; canonical?: boolean } = {},
): Promise<Buffer> {
  const stat = await lstat(path);
  if (!stat.isFile()) throw new InputError('unsafe');
  if (options.canonical && relative(path, await realpath(path)) !== '')
    throw new InputError('unsafe');
  if (options.maxBytes !== undefined && stat.size > options.maxBytes) throw new InputError('limit');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await file.stat();
    if (!current.isFile() || stat.ino !== current.ino || stat.dev !== current.dev)
      throw new InputError('unsafe');
    // Preserve the historical TS reader's size policy. Framework selection
    // enforces its own limit when the shared bytes are parsed.
    if (options.maxBytes === undefined) return await file.readFile();
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== stat.size) throw new InputError('invalid');
    return bytes.subarray(0, length);
  } finally {
    await file.close();
  }
}
