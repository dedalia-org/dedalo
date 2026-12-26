/**
 * What the release store must still hold after a power cut. A rename is atomic to a reader and says
 * nothing about the disk: on a filesystem with delayed allocation the names of a release can survive
 * with empty files, `current` then serves it, and its record says it was verified (RDA-436). So the
 * bytes are forced before the name that vouches for them, and each directory after the name in it.
 */
import { constants as FS } from 'node:fs';
import { open, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** fsyncs in flight at once: the first one of a tree writes most of it, the rest find little left. */
const SYNC_CONCURRENCY = 8;

/** fsync one directory. A filesystem that refuses it on a directory (EINVAL) keeps its own order. */
export async function syncDir(path: string): Promise<void> {
  const handle = await open(path, FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW);
  try {
    await handle.sync().catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EINVAL' && error.code !== 'ENOTSUP') throw error;
    });
  } finally {
    await handle.close();
  }
}

async function syncFile(path: string): Promise<void> {
  const handle = await open(path, FS.O_RDONLY | FS.O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** fsync every regular file of `root`, then every directory (which hold the names, the links included). */
export async function syncTree(root: string): Promise<void> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const at = (entry: (typeof entries)[number]) => join(entry.parentPath, entry.name);
  await eachOf(entries.filter((entry) => entry.isFile()).map(at), syncFile);
  await eachOf([...entries.filter((entry) => entry.isDirectory()).map(at), root], syncDir);
}

async function eachOf(paths: readonly string[], fn: (path: string) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < paths.length) await fn(paths[next++] as string);
  };
  await Promise.all(Array.from({ length: Math.min(SYNC_CONCURRENCY, paths.length) }, worker));
}

/** `path` holds the whole of `text`, or what it held before: a temp beside it, synced, renamed, the directory synced. */
export async function writeDurable(path: string, text: string, mode: number): Promise<void> {
  const temp = `${path}.tmp`;
  await rm(temp, { force: true });
  const handle = await open(temp, 'wx', mode);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, path);
  await syncDir(dirname(path));
}
