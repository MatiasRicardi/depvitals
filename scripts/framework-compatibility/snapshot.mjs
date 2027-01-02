import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, lstat, mkdir, rename, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import { archiveDigest, commitSha, repositoryName } from './catalog.mjs';

const maxArchive = 256 * 1024 * 1024;
const extractor = fileURLToPath(new URL('./extract.py', import.meta.url));

export class SnapshotError extends Error {}

async function copyBounded(input, destination, limit = maxArchive) {
  const digest = createHash('sha256');
  let size = 0;
  const bounded = new Transform({
    transform(chunk, encoding, done) {
      size += chunk.length;
      if (size > limit) return done(new Error('Archive exceeded its size limit.'));
      digest.update(chunk);
      done(null, chunk);
    },
  });
  await pipeline(input, bounded, createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
  if (size === 0) throw new Error('Empty archive.');
  return digest.digest('hex');
}

async function response(url, fetcher, timeoutMs, headers = {}) {
  const result = await fetcher(url, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!result.ok || !result.body) throw new Error('GitHub response unavailable.');
  return result;
}

export async function resolveHead(repository, fetcher = fetch) {
  if (!repositoryName.test(repository)) throw new SnapshotError('Invalid repository.');
  try {
    const result = await response(
      'https://api.github.com/repos/' + repository + '/commits/HEAD',
      fetcher,
      15_000,
      { Accept: 'application/vnd.github.sha' },
    );
    const bytes = new Uint8Array(40);
    let offset = 0;
    for await (const chunk of result.body) {
      if (offset + chunk.length > bytes.length) throw new Error('Unexpected SHA response.');
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const commit = new TextDecoder().decode(bytes.subarray(0, offset));
    if (!commitSha.test(commit)) throw new Error('Invalid default-branch commit.');
    return commit;
  } catch {
    throw new SnapshotError('Default-branch commit unavailable.');
  }
}

export async function obtainSnapshot({
  project,
  commit,
  cache,
  directory,
  offline = false,
  fetcher = fetch,
}) {
  if (!repositoryName.test(project.repository) || !commitSha.test(commit)) {
    throw new SnapshotError('Invalid snapshot identity.');
  }
  const expected = commit === project.commit ? project.archiveSha256 : undefined;
  if (expected !== undefined && !archiveDigest.test(expected))
    throw new SnapshotError('Invalid archive digest.');
  const staged = join(directory, 'source.tar.gz');
  const tree = join(directory, 'tree');
  const cached = expected === undefined ? undefined : join(cache, expected + '.tar.gz');
  const entry =
    cached === undefined
      ? undefined
      : await lstat(cached).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
          return undefined;
        });
  let digest;
  if (entry) {
    try {
      if (!entry.isFile() || entry.size > maxArchive) throw new Error('Invalid cache entry.');
      digest = await copyBounded(
        createReadStream(cached, { flags: constants.O_RDONLY | constants.O_NOFOLLOW }),
        staged,
      );
    } catch {
      throw new SnapshotError('Invalid cached archive.');
    }
  } else {
    if (offline) throw new SnapshotError('Archive is absent from the offline cache.');
    try {
      const result = await response(
        'https://codeload.github.com/' + project.repository + '/tar.gz/' + commit,
        fetcher,
        75_000,
      );
      const length = Number(result.headers.get('content-length'));
      if (length > maxArchive) throw new Error('Archive is too large.');
      digest = await copyBounded(Readable.fromWeb(result.body), staged);
    } catch {
      throw new SnapshotError('Archive download unavailable or exceeded limits.');
    }
  }
  if (expected !== undefined && digest !== expected) {
    throw new SnapshotError('Archive does not match the reviewed SHA-256.');
  }
  await mkdir(tree, { mode: 0o700 });
  const result = spawnSync('python3', ['-I', extractor, staged, tree], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 100_000,
    maxBuffer: 64 * 1024,
  });
  if (result.status !== 0 || result.error)
    throw new SnapshotError('Archive extraction rejected or exceeded limits.');
  if (cached !== undefined && !entry) {
    // A private staging file and an atomic rename keep partially copied data out of the cache.
    const temporary = cached + '.' + process.pid + '.tmp';
    try {
      await copyFile(staged, temporary, constants.COPYFILE_EXCL);
      await rename(temporary, cached);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  return { digest, tree };
}
