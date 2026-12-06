/**
 * PINNED DIRECTORIES — how root reaches the directory it writes in (RCX-113, the residual).
 *
 * `provision apply` is root and three trees it writes under are NOT root's: the workspaces root,
 * every webspace and the agent state are the daemon's or an agent identity's. Closing the FINAL
 * component (O_EXCL|O_NOFOLLOW temporaries, `fchmod` on a handle, `chown -h`) left every component
 * ABOVE it resolved by path, by the kernel, at the moment of each call: the owner of any
 * intermediate directory swaps it for a link between the plan's look and root's act, and root's
 * `mkdir -p`, `chown`, `rename`, `symlink`, write or unlink then lands under /etc.
 *
 * THE LAW. A mutating door never hands the kernel a multi-component path. It WALKS to the parent
 * from `/`, one component at a time, each opened `O_DIRECTORY|O_NOFOLLOW` RELATIVE TO THE
 * DIRECTORY ALREADY PINNED, and then acts on a bare NAME inside the pinned directory. A link at an
 * intermediate component is a refusal — with one exception that is not a hole: a link standing in
 * a directory that is root's and closed to group/other writes was put there by root (`/srv` →
 * `/mnt/data/srv`, macOS's `/var`), and is followed by restarting the walk on its target, under
 * the same law. Nothing a non-root account could have planted is ever followed.
 *
 * THE PRIMITIVES, AND WHAT THE RUNTIME LACKS. `node:fs` (Bun and Node alike) exposes no
 * `openat(2)`, `mkdirat`, `fchownat`, `renameat`, `symlinkat`, `unlinkat`, and no `fchdir(2)`. The
 * equivalent built here, per step:
 *   1. `open(name, O_DIRECTORY|O_NOFOLLOW)` relative to the working directory — which IS the
 *      pinned directory (the kernel binds a working directory to an inode, not to a path);
 *   2. `chdir(name)`, then prove `.` is the inode just opened (same st_dev and st_ino as the
 *      handle). A swap between 1 and 2 lands the process somewhere else — which is a READ of a
 *      location, not a write — and the proof refuses it. That is `fchdir(fd)` by construction.
 *   3. the operation by bare name: `mkdir(name)`, `chown -h … ./name` (the child inherits the
 *      pinned working directory), `symlink(target, name)`, `unlink(name)`, the exclusive write.
 *      A command that walks a whole tree (`chown -R`, `find`) runs with the tree's root AS its
 *      working directory and `.` as its operand (inPinnedDirectory).
 *      A bare name relative to a pinned working directory is exactly the `*at(dirfd, name)` call.
 * No residual window for any single-directory operation, on any platform.
 *
 * RENAME ACROSS TWO DIRECTORIES needs two pinned directories at once, and a process has one
 * working directory. Linux: the source is named `/proc/self/fd/<fd>/<name>` — the kernel resolves
 * that magic link to the pinned INODE, so it is `renameat(fd, name, AT_FDCWD, name)` exactly; no
 * window. Where `/proc/self/fd` does not exist (a developer's macOS — never a provisioned host:
 * the provisioner needs systemd) the source directory is pinned, proved by path to still be that
 * inode immediately before the rename, and renamed by path: the residual window is between that
 * proof and the `rename(2)`, on that fallback only. A Linux host without /proc is refused, never
 * downgraded. A rename inside one directory is two bare names and has no window anywhere.
 *
 * HONEST LIMIT — THE macOS WINDOW (owner ruling 2026-12-06 #4: a recorded platform limit,
 * WC-2026-12-06-pinned-rename-macos-window). The fallback cannot PREVENT a swap inside that window:
 * Node has no `renameat`, and macOS no handle path. It DETECTS one: the source entry's dev+ino is
 * read by BARE NAME in the pinned source directory, right after its walk (no path can redirect
 * that read: it is the `fstatat(dirfd, name)` the header's law describes), and the entry the rename
 * delivered is read after it, by bare name in the pinned destination. A swap anywhere between the
 * two — before the proof and swapped back for it, inside the window, or swapped back after the
 * rename — moved another inode than the one read, and the door refuses loudly, naming the
 * destination to inspect. What it cannot do is stop the move: the outside entry is already in the
 * destination when it is refused. Production Linux never reaches the fallback.
 *
 * DURABILITY. A directory whose entries a door changed is flushed through the handle already
 * held: the parent after a `mkdir`, a `symlink` or an `unlink`, both parents after a rename. A
 * filesystem that does not flush a directory handle is skipped; any other flush error (EIO) is
 * thrown. The file writer flushes its own file and directory (apply.ts writeFileAtomic).
 *
 * THE WORKING DIRECTORY IS PROCESS STATE. Every door restores it before returning; the
 * provisioner is one synchronous CLI, so nothing else can observe the walk in between.
 */

import { closeSync, constants as FS, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readlinkSync, renameSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

/** How many root-placed links one walk may follow before it is a loop. */
const MAX_LINK_HOPS = 40;

export interface PinOptions {
  /**
   * Whose directories may hold a link the walk follows (default 0: root). GATES ONLY — a suite
   * runs as an ordinary user and passes its own uid to drive the followed-link branch.
   */
  readonly trustedUid?: number;
  /**
   * GATES ONLY: called once the parent is pinned and before the operation — the
   * substitute-after-pin race is driven through it.
   */
  readonly onPinned?: (dir: string) => void;
  /**
   * GATES ONLY: called for each component between its `open` and the `chdir` into it — the one
   * instant a swap can land the process elsewhere, which the dev+ino proof then refuses.
   */
  readonly onEntering?: (name: string) => void;
  /**
   * GATES ONLY: what flushes a handle to disk (default `fsyncSync` — `syncOf`). Every door that
   * changes a directory's entries hands the handles it flushes to this.
   */
  readonly sync?: (fd: number) => void;
  /**
   * GATES ONLY: `false` drives the by-path fallback of a rename across directories where
   * `/proc/self/fd` exists (a Linux CI host), with an injected non-Linux platform.
   */
  readonly byHandle?: boolean;
  /**
   * GATES ONLY: called in the by-path fallback's residual window — after the source directory's
   * proof, before the `rename(2)` — so a swap there is driven and the post-rename proof judged.
   */
  readonly onRenameWindow?: () => void;
  /**
   * GATES ONLY: called in the by-path fallback just before the source entry's reference is read
   * (by bare name in the pinned source directory) — a swap there must not change what is read.
   */
  readonly onEntryRead?: () => void;
  /**
   * GATES ONLY: called in the by-path fallback after the `rename(2)`, before the delivered entry's
   * proof — so a swap undone there (swapped back) is driven and still refused.
   */
  readonly onRenamed?: () => void;
  /** GATES ONLY: the platform renamePinned judges (default `process.platform`) — the refusal's gate. */
  readonly platform?: string;
}

/**
 * THE GATES-ONLY OPTIONS ARE UNFORGEABLE (review of 61fbefb4c6 #2 — a STRUCTURE, not a spelling
 * census): every door resolves its options through `optionsOf`, which admits an empty object (the
 * production path: nothing) or one `gatePin` registered — anything else is a throw at the first
 * door, however it was spelled, aliased or wrapped. `gatePin` is the one registration; no module
 * under src/ imports it (tests/provision_host_io.test.ts: the import census).
 */
const GATE_PINS = new WeakSet<PinOptions>();

/** GATES ONLY: register `options` as a gate's (frozen). Never imported under src/. */
export function gatePin(options: PinOptions): PinOptions {
  const pin = Object.freeze({ ...options });
  GATE_PINS.add(pin);
  return pin;
}

/** The options a door may honour: none, or a registered gate's. */
export function optionsOf(options: PinOptions): PinOptions {
  if (GATE_PINS.has(options) || Object.keys(options).length === 0) return options;
  throw new Error(
    `pinned_path: gates-only options (${Object.keys(options).join(', ')}) reached a door from a caller that is not a gate — refused`,
  );
}

/** THE ONE resolution of the flush: `fsyncSync` unless a gate injected a recorder. */
export function syncOf(options: PinOptions = {}): (fd: number) => void {
  return optionsOf(options).sync ?? fsyncSync;
}

/**
 * The errnos that mean "this filesystem does not flush a DIRECTORY handle" — the one harmless
 * failure of a directory fsync. Anything else (EIO above all: the entry may not be on disk) is
 * the door's failure and is thrown.
 */
const DIRECTORY_FLUSH_UNSUPPORTED: ReadonlySet<string> = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EBADF']);

export function isUnsupportedDirectoryFlush(error: unknown): boolean {
  return DIRECTORY_FLUSH_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? '');
}

/**
 * Flush a pinned DIRECTORY, so the entry just created, moved or removed in it survives a power
 * cut. A filesystem that does not support the flush is skipped (isUnsupportedDirectoryFlush);
 * every other error is thrown — the change is made, but the caller must not report it durable.
 */
function syncDirectory(dir: Pinned, options: PinOptions): void {
  try {
    syncOf(options)(dir.fd);
  } catch (error) {
    if (!isUnsupportedDirectoryFlush(error)) throw error;
  }
}

/** A directory held open: its handle, its identity, and whether only root can change its entries. */
interface Pinned {
  readonly fd: number;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly trusted: boolean;
}

function codeOf(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? 'error';
}

function refuse(path: string, why: string): Error {
  return new Error(`apply: refusing '${path}': ${why}`);
}

function components(path: string): string[] {
  if (!isAbsolute(path)) throw refuse(path, 'a root write needs an absolute path');
  return resolve(path).split('/').filter(part => part !== '');
}

/** Open `name` in the working directory as a REAL directory and move into it; prove it is that inode. */
function stepInto(name: string, path: string, options: PinOptions): Pinned {
  const trustedUid = options.trustedUid ?? 0;
  let fd: number;
  try {
    fd = openSync(name, FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch (error) {
    // ELOOP on Linux, ENOTDIR or ELOOP elsewhere: the caller asks lstat what is there.
    throw Object.assign(new Error(`cannot open '${name}' as a directory (${codeOf(error)})`), { code: codeOf(error), step: name, path });
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isDirectory()) throw refuse(path, `'${name}' is not a directory`);
    options.onEntering?.(name);
    process.chdir(name);
    const here = statSync('.', { bigint: true });
    if (here.dev !== opened.dev || here.ino !== opened.ino) {
      throw refuse(path, `the directory '${name}' was replaced while it was being entered — a link there could redirect a root write`);
    }
    return { fd, dev: opened.dev, ino: opened.ino, trusted: Number(opened.uid) === trustedUid && (Number(opened.mode) & 0o022) === 0 };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * Walk `/` → `parts`, leaving the working directory IN the last one, and return it pinned (the
 * caller closes `fd`). `create`: a missing component is made (`mkdir -p`), by name, in the pinned
 * directory, and then entered like any other — a link swapped in for it is refused.
 */
function walk(path: string, parts: readonly string[], create: boolean, options: PinOptions, beforeLast?: () => void): Pinned {
  const trustedUid = options.trustedUid ?? 0;
  let queue = [...parts];
  let hops = 0;
  for (;;) {
    process.chdir('/');
    let current = stepIntoRoot(trustedUid);
    const walked: string[] = [];
    let restart = false;
    try {
      while (queue.length > 0) {
        const name = queue[0] as string;
        if (queue.length === 1) beforeLast?.();
        let next: Pinned;
        try {
          next = stepInto(name, path, options);
        } catch (error) {
          if ((error as { step?: string }).step !== name) throw error;
          const here = `/${[...walked, name].join('/')}`;
          let entry: ReturnType<typeof lstatSync> | null;
          try {
            entry = lstatSync(name);
          } catch {
            entry = null;
          }
          if (entry === null) {
            if (!create) throw Object.assign(refuse(path, `'${here}' does not exist`), { code: 'ENOENT' });
            // By name, in the pinned directory. EEXIST = something appeared since the look: enter it
            // under the same law (a link is refused on the next turn of this loop).
            try {
              mkdirSync(name);
              // The new entry in the directory held: a file written under it is only as durable.
              syncDirectory(current, options);
            } catch (mkdirError) {
              if (codeOf(mkdirError) !== 'EEXIST') throw mkdirError;
            }
            try {
              next = stepInto(name, path, options);
            } catch (again) {
              if ((again as { step?: string }).step !== name) throw again;
              throw refuse(path, `'${here}' was replaced as it was created — it is not a real directory`);
            }
          } else if (entry.isSymbolicLink()) {
            if (!current.trusted) {
              throw refuse(
                path,
                `'${here}' is a symbolic link in a directory that is not root's alone — root never follows a link it did not create`,
              );
            }
            if (++hops > MAX_LINK_HOPS) throw refuse(path, `too many symbolic links (at '${here}')`);
            // Only root can change this directory's entries, so the link read by name is the link seen.
            const target = readlinkSync(name);
            const base = isAbsolute(target) ? target : `/${[...walked, target].join('/')}`;
            queue = [...components(base), ...queue.slice(1)];
            restart = true;
            break;
          } else if (!entry.isDirectory()) {
            throw refuse(path, `'${here}' is not a directory`);
          } else {
            throw refuse(path, `'${here}' cannot be entered (${codeOf(error)})`);
          }
        }
        closeSync(current.fd);
        current = next;
        walked.push(name);
        queue = queue.slice(1);
      }
    } catch (error) {
      closeSync(current.fd);
      throw error;
    }
    if (!restart) return current;
    closeSync(current.fd);
  }
}

function stepIntoRoot(trustedUid: number): Pinned {
  const fd = openSync('.', FS.O_RDONLY | FS.O_DIRECTORY);
  const opened = fstatSync(fd, { bigint: true });
  return { fd, dev: opened.dev, ino: opened.ino, trusted: Number(opened.uid) === trustedUid && (Number(opened.mode) & 0o022) === 0 };
}

/**
 * The directory to come back to: the caller's working directory, or `/` when it was removed (an
 * installer's stage, cleaned up before the provisioner is done). `process.cwd()` THROWS (ENOENT) on
 * a removed one, which failed every pinned door; nothing can return to it anyway.
 */
export function returnDirOf(cwd: () => string = () => process.cwd()): string {
  try {
    return cwd();
  } catch {
    return '/';
  }
}

/** Run `fn` and put the working directory back (`/` when it was removed), whatever happened. */
function restoringCwd<T>(fn: () => T): T {
  const before = returnDirOf();
  try {
    return fn();
  } finally {
    process.chdir(before);
  }
}

/**
 * `mkdir -p path`, every component entered as a real directory. Existing directories are left as
 * they are (the mode is asserted separately by the caller: umask lies).
 */
export function mkdirPinned(path: string, given: PinOptions = {}): void {
  const options = optionsOf(given);
  restoringCwd(() => {
    const onPinned = options.onPinned;
    const made = walk(path, components(path), true, options, onPinned ? () => onPinned(resolve(path, '..')) : undefined);
    closeSync(made.fd);
  });
}

/**
 * Run `fn(name)` with the working directory PINNED to `path`'s parent: `name` is the final
 * component, to be used bare. The parent must exist (`mkdirPinned` makes one). `changesEntries`:
 * `fn` adds or removes an entry of the parent (symlink, unlink), so the parent is flushed after it.
 */
export function inPinnedParent<T>(path: string, fn: (name: string) => T, given: PinOptions = {}, changesEntries = false): T {
  const options = optionsOf(given);
  return restoringCwd(() => {
    const parts = components(path);
    if (parts.length === 0) throw refuse(path, 'the filesystem root is not an entry of anything');
    const parent = walk(path, parts.slice(0, -1), false, options);
    try {
      options.onPinned?.(resolve(path, '..'));
      const result = fn(parts[parts.length - 1] as string);
      if (changesEntries) syncDirectory(parent, options);
      return result;
    } finally {
      closeSync(parent.fd);
    }
  });
}

/**
 * Run `fn` with the working directory PINNED to `path` ITSELF (every component, the last one
 * included, entered as a real directory). For a command that must work over a whole tree: the
 * child inherits this working directory and is handed `.`, so no component of the tree's own path
 * is resolved again by the command (apply.ts hostIo().exec with a directory).
 */
export function inPinnedDirectory<T>(path: string, fn: () => T, given: PinOptions = {}): T {
  const options = optionsOf(given);
  return restoringCwd(() => {
    const dir = walk(path, components(path), false, options);
    try {
      options.onPinned?.(resolve(path));
      return fn();
    } finally {
      closeSync(dir.fd);
    }
  });
}

/** Whether this host names an open directory by handle (`/proc/self/fd/<fd>`): Linux with /proc. */
function handlePath(fd: number): string | null {
  const via = `/proc/self/fd/${fd}`;
  try {
    return statSync(via).isDirectory() ? via : null;
  } catch {
    return null;
  }
}

/**
 * `rename(from, to)` with BOTH parents pinned (see the header for the two-directory case).
 * The platform is injectable for the gate of the refusal only (a gate pin's `platform`).
 */
/** An entry's dev+ino by bare name in the working directory, or null when there is none. */
function entryIdentity(name: string): { dev: bigint; ino: bigint } | null {
  try {
    const stats = lstatSync(name, { bigint: true });
    return { dev: stats.dev, ino: stats.ino };
  } catch {
    return null;
  }
}

export function renamePinned(from: string, to: string, given: PinOptions = {}): void {
  const options = optionsOf(given);
  const platform = options.platform ?? process.platform;
  restoringCwd(() => {
    const fromParts = components(from);
    const toParts = components(to);
    if (fromParts.length === 0 || toParts.length === 0) throw refuse(from, 'the filesystem root cannot be renamed');
    const fromName = fromParts[fromParts.length - 1] as string;
    const toName = toParts[toParts.length - 1] as string;
    const source = walk(from, fromParts.slice(0, -1), false, options);
    try {
      // The macOS fallback's reference: the entry, by bare name in the pinned source directory
      // (the working directory now) — read before the target walk moves it (HONEST LIMIT).
      options.onEntryRead?.();
      const entry = entryIdentity(fromName);
      // The working directory ends in the DESTINATION's parent.
      const target = walk(to, toParts.slice(0, -1), false, options);
      try {
        options.onPinned?.(resolve(to, '..'));
        if (source.dev === target.dev && source.ino === target.ino) {
          renameSync(fromName, toName);
          syncDirectory(target, options);
          return;
        }
        const via = options.byHandle === false ? null : handlePath(source.fd);
        if (via !== null) {
          renameSync(`${via}/${fromName}`, toName);
          syncDirectory(target, options);
          syncDirectory(source, options);
          return;
        }
        if (platform === 'linux') {
          throw refuse(from, '/proc/self/fd is not available, so its directory cannot be named by handle for a rename across directories');
        }
        // No fd-relative rename here (see the header): prove the source directory by path, then
        // rename, then prove the entry the rename delivered is the one proved (HONEST LIMIT).
        const sourceDir = resolve(from, '..');
        if (entry === null) throw Object.assign(refuse(from, `'${from}' does not exist`), { code: 'ENOENT' });
        const named = lstatSync(sourceDir, { bigint: true });
        if (!named.isDirectory() || named.dev !== source.dev || named.ino !== source.ino) {
          throw refuse(from, `'${sourceDir}' was replaced while it was being walked — a link there could redirect a root rename`);
        }
        options.onRenameWindow?.();
        renameSync(from, toName);
        options.onRenamed?.();
        const delivered = lstatSync(toName, { bigint: true });
        if (delivered.dev !== entry.dev || delivered.ino !== entry.ino) {
          throw refuse(from, `'${sourceDir}' was replaced during the rename — '${resolve(to)}' may now hold an entry from outside the tree: inspect it before anything else runs`);
        }
        syncDirectory(target, options);
        syncDirectory(source, options);
      } finally {
        closeSync(target.fd);
      }
    } finally {
      closeSync(source.fd);
    }
  });
}
