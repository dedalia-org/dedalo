/**
 * THE DOORS OF THE API v2 MOVE (v2_move.ts says what is moved, and in which order).
 *
 * ROOT READS A TREE THE AGENT OWNS. The old releases are the agent's, and in beta.10's layout so was the
 * directory that holds `shared/`: a path in there can be repointed between any two looks. So nothing below
 * the old tree is opened by path. Each directory is entered by its NAME, from inside its parent, through a
 * descriptor opened O_NOFOLLOW, and the working directory is proved to be that very inode; each file is
 * opened O_NOFOLLOW and must be a single-link regular file. Everything must belong to the agent or to
 * root: root can then copy nothing the agent could not already read, so no link or swap turns the copy
 * into a way to read another account's file.
 *
 * WHAT IS MADE IS ROOT'S UNTIL IT IS WHOLE: under a temporary name in the new root, which only root
 * writes, fsynced, given to the agent, then renamed.
 */
import type { Stats } from 'node:fs';
import {
  chownSync,
  closeSync,
  constants as FS,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  lchownSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { writeAllSync } from '../write_all';
import type { V2CurrentMoveAction, V2EnvMoveAction, V2MoveReader, V2ReleaseMoveAction } from './v2_move';

/** What the doors need of the provisioner's own (apply.ts hostIo). */
export interface V2MoveDoorContext {
  readonly rootUid: number;
  /** apply.ts rule 1: every ancestor real and root's, the immediate parent aside. */
  safeParent(path: string): void;
  fsyncDir(dir: string): void;
  /** Where the process returns to (apply.ts returnDirOf). */
  returnDir(): string;
}

/** The disk, for observeV2Move: lstat, never through a link. */
export const V2_MOVE_READER: V2MoveReader = Object.freeze({
  lstat(path: string) {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st === undefined) return null;
    if (st.isDirectory()) return 'dir' as const;
    if (st.isSymbolicLink()) return 'symlink' as const;
    return st.isFile() ? ('file' as const) : ('other' as const);
  },
  readlink: (path: string) => orNull(() => readlinkSync(path)),
  list: (dir: string) => orNull(() => readdirSync(dir)),
  bytes: (path: string) => orNull(() => readOwned(path, null)),
  mtime(path: string) {
    const at = lstatSync(path, { throwIfNoEntry: false })?.mtimeMs;
    return at === undefined ? null : Math.round(at);
  },
});

function orNull<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

/** A single-link regular file's bytes, never through a link; `owners` null = not judged. */
function readOwned(path: string, owners: ReadonlySet<number> | null): Buffer {
  return withOwned(path, owners, fd => readFileSync(fd));
}

function withOwned<T>(path: string, owners: ReadonlySet<number> | null, fn: (fd: number, stats: Stats) => T): T {
  const fd = openSync(path, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.nlink !== 1) throw new Error(`apply: refusing '${path}': it is not a regular file with one name`);
    assertOwner(path, stats, owners);
    return fn(fd, stats);
  } finally {
    closeSync(fd);
  }
}

function assertOwner(path: string, stats: Stats, owners: ReadonlySet<number> | null): void {
  if (owners !== null && !owners.has(stats.uid)) throw new Error(`apply: refusing '${path}': it is owned by uid ${stats.uid}, neither the agent nor root`);
}

const sameInode = (a: Stats, b: Stats): boolean => a.dev === b.dev && a.ino === b.ino;

/** Runs `fn` inside the directory `name` of the working directory, proved to be the one opened, and comes back. */
function inside<T>(name: string, owners: ReadonlySet<number>, fn: (stats: Stats) => T): T {
  const parent = statSync('.');
  const fd = openSync(name, FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    assertOwner(name, stats, owners);
    if (stats.dev !== parent.dev) throw new Error(`apply: refusing '${name}': another filesystem is mounted there`);
    process.chdir(name);
    if (!sameInode(statSync('.'), stats)) throw new Error(`apply: refusing '${name}': it was replaced while it was being opened`);
    const result = fn(stats);
    process.chdir('..');
    if (!sameInode(statSync('.'), parent)) throw new Error(`apply: refusing '${name}': it was moved while it was being read`);
    return result;
  } finally {
    closeSync(fd);
  }
}

/** Enters `start` (whose ancestors are root's) and then each of `names`, one at a time; restores the working directory. */
function descend<T>(ctx: V2MoveDoorContext, start: string, names: readonly string[], owners: ReadonlySet<number>, fn: (stats: Stats) => T): T {
  const before = ctx.returnDir();
  ctx.safeParent(join(start, 'x'));
  try {
    process.chdir(start);
    const step = (rest: readonly string[]): T => {
      const [name, ...more] = rest as [string, ...string[]];
      return inside(name, owners, stats => (more.length === 0 ? fn(stats) : step(more)));
    };
    return step(names);
  } finally {
    process.chdir(before);
  }
}

/** Writes a new file whole: exclusive, synced, then owned and moded through its descriptor. */
function writeWhole(path: string, bytes: Uint8Array, mode: number, uid: number, gid: number): void {
  const fd = openSync(path, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
  try {
    writeAllSync(fd, bytes);
    fchownSync(fd, uid, gid);
    fchmodSync(fd, mode);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Nothing of a release is writable by group or others, nor setuid, whatever a hand changed. */
const releaseMode = (stats: Stats): number => stats.mode & 0o755;

interface CopyContext {
  readonly owners: ReadonlySet<number>;
  readonly uid: number;
  readonly gid: number;
  fsyncDir(dir: string): void;
}

/** The working directory's entries into `to` (made here, root's until the caller names it). */
function copyHere(to: string, stats: Stats, ctx: CopyContext): void {
  mkdirSync(to, { mode: 0o700 });
  for (const name of readdirSync('.').sort()) copyEntry(name, join(to, name), ctx);
  chownSync(to, ctx.uid, ctx.gid);
  const fd = openSync(to, FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW);
  try {
    fchmodSync(fd, releaseMode(stats));
  } finally {
    closeSync(fd);
  }
  ctx.fsyncDir(to);
}

function copyEntry(name: string, to: string, ctx: CopyContext): void {
  const stats = lstatSync(name);
  if (stats.isDirectory()) {
    inside(name, ctx.owners, dir => copyHere(to, dir, ctx));
    return;
  }
  if (stats.isSymbolicLink()) {
    symlinkSync(readlinkSync(name), to);
    lchownSync(to, ctx.uid, ctx.gid);
    return;
  }
  withOwned(name, ctx.owners, (fd, file) => writeWhole(to, readFileSync(fd), releaseMode(file), ctx.uid, ctx.gid));
}

/** `current` or a release at `path` already: an earlier run, or the agent itself, put it there. */
function assertFree(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) throw new Error(`apply: refusing '${path}': it appeared after the plan was made — run provision apply again`);
}

/** v2_move.ts step 1: the environment's bytes, from a `shared/` only root writes, into a root 0600 file. */
export function moveEnv(action: V2EnvMoveAction, ctx: V2MoveDoorContext, temp: string): void {
  const shared = dirname(action.from);
  const oldRoot = dirname(shared);
  const any = new Set([ctx.rootUid, lstatSync(oldRoot).uid]);
  const bytes = descend(ctx, dirname(oldRoot), [basename(oldRoot), basename(shared)], any, stats => {
    if (stats.uid !== ctx.rootUid || (stats.mode & 0o022) !== 0) {
      throw new Error(`apply: refusing '${action.from}': its directory is not root's alone, so another account may have written it`);
    }
    return readOwned(basename(action.from), null);
  });
  ctx.safeParent(action.path);
  assertFree(action.path);
  try {
    writeWhole(temp, bytes, action.mode, action.uid, action.gid);
    renameSync(temp, action.path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  ctx.fsyncDir(dirname(action.path));
}

/** v2_move.ts step 2: one release, whole or not at all; its own time is kept (the agent orders releases by it). */
export function moveRelease(action: V2ReleaseMoveAction, ctx: V2MoveDoorContext): void {
  const releases = dirname(action.from);
  const oldRoot = dirname(releases);
  const owners = new Set([ctx.rootUid, action.uid]);
  ctx.safeParent(action.path);
  assertFree(action.path);
  rmSync(action.temp, { recursive: true, force: true });
  try {
    const stats = descend(ctx, dirname(oldRoot), [basename(oldRoot), basename(releases), action.id], owners, found => {
      copyHere(action.temp, found, { owners, uid: action.uid, gid: action.gid, fsyncDir: ctx.fsyncDir });
      return found;
    });
    utimesSync(action.temp, stats.atime, stats.mtime);
    renameSync(action.temp, action.path);
  } catch (error) {
    rmSync(action.temp, { recursive: true, force: true });
    throw error;
  }
  ctx.fsyncDir(dirname(action.path));
}

/** v2_move.ts step 3: `current`, made in the new root (only root writes there) and renamed into the agent's links/. */
export function moveCurrent(action: V2CurrentMoveAction, ctx: V2MoveDoorContext): void {
  ctx.safeParent(action.path);
  if (!action.replaces || !lstatSync(action.path).isSymbolicLink()) assertFree(action.path);
  rmSync(action.temp, { force: true });
  symlinkSync(`../releases/${action.id}`, action.temp);
  lchownSync(action.temp, action.uid, action.gid);
  lutimesSync(action.temp, action.switchedAt / 1000, action.switchedAt / 1000);
  renameSync(action.temp, action.path);
  ctx.fsyncDir(dirname(action.path));
}
