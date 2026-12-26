/**
 * INIT'S REAL FILESYSTEM DOORS (spec §2.2) — `initHostIo(exec): InitIo` is the provisioner's
 * own `hostIo()` (every ProvisionIo door, unchanged) plus init's doors, on the SAME two rules:
 *
 *   1. the ancestry is re-verified at the moment of the write (`safeParent`): every directory
 *      between the trust root and the target is a real directory (lstat, not a link) and — all
 *      but the immediate parent — root-owned and not group/world-writable. writeBytesAtomic's one
 *      exception: an untrusted grandparent under a root parent, which is then pinned (apply.ts
 *      pinnedParentOf / withPinnedDir — the API files in the agent's `publication_api/<api>/shared/`,
 *      whose MODES row the caller states as the pin's expectation: act.ts sharedPin);
 *   2. root never follows a link it did not create: every open is O_NOFOLLOW (O_NONBLOCK
 *      against FIFOs), the descriptor is fstat'ed (a regular single-link file, or a directory),
 *      and ownership/mode are set on that descriptor. Temps are O_CREAT|O_EXCL|O_NOFOLLOW.
 *
 * Init's additions: `writeBytesAtomic` (temp `<dir>/.<base>.dedalo-init.tmp` → fsync → fchown →
 * fchmod → rename → fsync of the directory), `writeTempNamed`, `removeInitTemp` (that suffix
 * only), `removeTree` (lstat walk, never follows a link, only under `mustBeUnder`; RCY-102's
 * judge first — a non-directory is ONE unlink),
 * `renameDir`, `appendSync` (O_APPEND + fsync; the journal), `readOperatorFile` (bytes + owner
 * + mode + sha, one descriptor), `readRootFile`, and `readProcFile` — reads ONLY the /proc
 * paths of a CLOSED allowlist (PROC_ALLOWLIST). Not every /proc read of init goes through it:
 * observe.ts reads /proc/cpuinfo with readRootFile, and the provisioner's own media check
 * (apply.ts) reads /proc/self/mountinfo through its own reader. The directory fsync after a
 * rename is apply.ts `fsyncDir`, and every write is write_all.ts `writeAllSync` (a short write
 * continued, never dropped) — the copies both doors share.
 *
 * The scratch-root seam (spec §2.2, non-root real-fs gates on macOS): `trustRoot` narrows the
 * judged ancestry to a scratch tree and `rootUid` names the uid that counts as root there (the
 * test's own) — the same seam hostIo's gate uses. Production: '/' and the host's root uid.
 */
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import {
  closeSync,
  constants as FS,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { writeAllSync } from '../../write_all';
import { fsyncDir, hostIo, pinnedParentOf, returnDirOf, withPinnedDir } from '../apply';
import type { ProvisionExec } from '../exec_contract';
import type { PathFacts, PinExpectation } from '../plan';
import { ancestorsBelow, trustProblem } from '../plan';
import { takeInitHandover, writeRuleKept } from './handover';
import type { BackwardRead, FoundFile, InitIo, OperatorFile, StageRead } from './types';
import { BINARY_READ_CAP_BYTES } from './types';

/** S_ISVTX (node's fs.constants does not carry it): in a directory, only an entry's owner (or the directory's) may rename or unlink it. */
const STICKY_BIT = 0o1000;

/** Suffix of every temp init writes. `removeInitTemp` refuses anything else. */
export const INIT_TEMP_SUFFIX = '.dedalo-init.tmp';

/** The temp writeBytesAtomic uses for `path`: hidden, beside it, so no include glob (`*.conf`) matches it. */
export function initTempPath(path: string): string {
  return join(dirname(path), `.${basename(path)}${INIT_TEMP_SUFFIX}`);
}

/**
 * THE /proc ALLOWLIST (spec §2.2): `/proc/self/*` (environ, cmdline, mountinfo, attr/current…),
 * `/proc/net/*` (tcp, tcp6), the boot id, the kernel release, `/proc/locks`. Nothing else.
 */
export const PROC_ALLOWLIST: readonly RegExp[] = Object.freeze([
  /^\/proc\/self\/[a-z_]+(?:\/[a-z_]+)?$/,
  /^\/proc\/net\/[a-z0-9_]+$/,
  /^\/proc\/sys\/kernel\/random\/boot_id$/,
  /^\/proc\/sys\/kernel\/osrelease$/,
  /^\/proc\/locks$/,
  // One process's status (its Gid and Groups lines): does the running work system hold the socket group?
  /^\/proc\/[1-9][0-9]{0,9}\/status$/,
]);

export function procPathAllowed(path: string): boolean {
  return PROC_ALLOWLIST.some(pattern => pattern.test(path));
}

/** The largest file the readers load (an operator vhost, a root file, a /proc file). */
export const READ_CAP_BYTES = 8 * 1024 * 1024;

export interface InitHostIoOptions {
  /** Ancestors at or above this directory are not judged. Production: '/'. */
  readonly trustRoot?: string;
  /** The uid that counts as root for the ancestry judgement (production: exec.userId('root') ?? 0). */
  readonly rootUid?: number;
  /** Where readProcFile reads an allowlisted path from (production: the path itself). A gate maps it into a scratch tree. */
  readonly procRoot?: string;
  /** GATES ONLY: runs inside withPinnedDir between the pin and the write (the substitute-after-pin race). */
  readonly onPinned?: (dir: string) => void;
}

function errno(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? 'error';
}

function cleanAbsolute(path: string, what: string): void {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0') || path.split('/').some(s => s === '..' || s === '.')) {
    throw new Error(`init io: refusing ${what} '${String(path)}': not a clean absolute path`);
  }
}

function entryType(stats: Stats): PathFacts['type'] {
  if (stats.isSymbolicLink()) return 'symlink';
  if (stats.isDirectory()) return 'dir';
  if (stats.isFile()) return 'file';
  return 'other';
}

/** lstat facts, never following a link; null when absent or not inspectable. */
export function lstatFacts(path: string): PathFacts | null {
  try {
    const stats = lstatSync(path);
    return { type: entryType(stats), uid: stats.uid, gid: stats.gid, mode: stats.mode & 0o7777 };
  } catch {
    return null;
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Reads a whole descriptor, capped. */
function readAll(fd: number, size: number, what: string, cap: number = READ_CAP_BYTES): Uint8Array {
  if (size > cap) throw new Error(`init io: refusing '${what}': ${size} bytes is over the ${cap}-byte cap`);
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.alloc(64 * 1024);
    const read = readSync(fd, chunk, 0, chunk.length, null);
    if (read === 0) break;
    total += read;
    if (total > cap) throw new Error(`init io: refusing '${what}': over the ${cap}-byte cap`);
    chunks.push(chunk.subarray(0, read));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** The chunk a backward read takes at a time. */
export const BACKWARD_CHUNK_BYTES = 64 * 1024;

/**
 * Lines of the open file `fd` (`size` bytes at open), newest first, LINE-SAFE: a line split by a
 * chunk boundary is carried to the next (older) chunk and handed over whole; the file's last line
 * is handed over even without a final newline (a torn write: the visitor's parse refuses it). A
 * line longer than the budget is never seen. Exported for the gate (pure over a descriptor).
 */
export function readLinesBackward(
  fd: number,
  size: number,
  visit: (line: string) => boolean,
  budgetBytes: number,
  chunkBytes: number = BACKWARD_CHUNK_BYTES,
): BackwardRead {
  return linesBackward(size, (start, length) => {
    const chunk = Buffer.alloc(length);
    let got = 0;
    while (got < length) {
      const read = readSync(fd, chunk, got, length - got, start + got);
      if (read === 0) throw new Error('init io: the file shrank while it was read');
      got += read;
    }
    return chunk;
  }, visit, budgetBytes, chunkBytes);
}

/** The same walk over bytes in memory (the fake host's door; `spentOut` reports the bytes taken). */
export function readLinesBackwardOver(
  bytes: Uint8Array,
  visit: (line: string) => boolean,
  budgetBytes: number,
  spentOut: (bytes: number) => void = () => {},
  chunkBytes: number = BACKWARD_CHUNK_BYTES,
): BackwardRead {
  let spent = 0;
  const ended = linesBackward(bytes.length, (start, length) => {
    spent += length;
    return Buffer.from(bytes.subarray(start, start + length));
  }, visit, budgetBytes, chunkBytes);
  spentOut(spent);
  return ended;
}

function linesBackward(
  size: number,
  readAt: (start: number, length: number) => Buffer,
  visit: (line: string) => boolean,
  budgetBytes: number,
  chunkBytes: number,
): BackwardRead {
  let end = size;
  let carry = Buffer.alloc(0);
  let spent = 0;
  while (end > 0) {
    if (spent >= budgetBytes) return 'budget';
    const length = Math.min(chunkBytes, end, budgetBytes - spent);
    const start = end - length;
    const text = Buffer.concat([readAt(start, length), carry]);
    spent += length;
    end = start;
    // Every complete line in this window, newest first; what precedes the first newline is the
    // tail of an older line (or, at the start of the file, the first line).
    let tail = text.length;
    let cut = text.lastIndexOf(0x0a);
    while (cut >= 0) {
      const line = text.subarray(cut + 1, tail).toString('utf8');
      if (line.length > 0 && visit(line)) return 'stopped';
      tail = cut;
      cut = cut === 0 ? -1 : text.lastIndexOf(0x0a, cut - 1);
    }
    carry = Buffer.from(text.subarray(0, tail));
  }
  if (carry.length > 0 && visit(carry.toString('utf8'))) return 'stopped';
  return 'start';
}

/**
 * fsyncs every directory of a tree (lstat only: a symlink is never followed), so the entries
 * created in it reach the disk with the rename that publishes it. Best-effort like fsyncDir.
 */
function fsyncDirTree(root: string): void {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    fsyncDir(dir);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const path = join(dir, name);
      try {
        if (lstatSync(path).isDirectory()) stack.push(path);
      } catch {
        // vanished: nothing to sync
      }
    }
  }
}

/**
 * A file install.sh wrote into the stage `dir` it started init in (rerun_args.ts), read as DATA —
 * on a USAGE exit, before init builds its world (no `id -u root` spawned: root is uid `rootUid`, 0
 * on every supported host). The stage is judged by itself, not by its ancestry (the guards judge
 * INIT_BASE's chain, later): a real directory owned by root or by the uid running init (the line
 * install.sh → init runs as one account), 0700; the file opened without following a link, regular,
 * one link, the same owner, 0600, at most `capBytes`, and valid UTF-8 (decoded fatally: a byte
 * that is not would become U+FFFD, and the word printed would not be the one given — beta9 review
 * of 93bebcd72d #2). `absent` only for "no such file".
 * `seam` (gates): root's uid and the uid running init (default: 0 and this process's euid), and the
 * two stat calls — a gate off root has no file of another owner to stat.
 */
export interface StageReadSeam {
  readonly rootUid?: number;
  readonly selfUid?: number;
  readonly lstat?: (path: string) => Stats;
  readonly fstat?: (fd: number) => Stats;
}

export function readStageFileAt(dir: string, name: string, capBytes: number, seam: StageReadSeam = {}): StageRead {
  const path = join(dir, name);
  const rootUid = seam.rootUid ?? 0;
  const owners = new Set([rootUid, seam.selfUid ?? (typeof process.geteuid === 'function' ? process.geteuid() : rootUid)]);
  try {
    const stage = (seam.lstat ?? lstatSync)(dir);
    if (stage.isSymbolicLink() || !stage.isDirectory()) throw new Error(`'${dir}' is not a real directory`);
    if (!owners.has(stage.uid) || (stage.mode & 0o777) !== 0o700) throw new Error(`'${dir}' is not root's own 0700 stage (uid ${stage.uid}, mode ${(stage.mode & 0o777).toString(8)})`);
    let fd: number;
    try {
      fd = openSync(path, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
    } catch (error) {
      const code = errno(error);
      if (code === 'ENOENT') return { absent: true };
      throw new Error(code === 'ELOOP' || code === 'EMLINK' ? `'${path}' is a symbolic link` : `cannot open '${path}' (${code})`);
    }
    try {
      const stats = (seam.fstat ?? fstatSync)(fd);
      if (!stats.isFile() || stats.nlink !== 1) throw new Error(`'${path}' is not a regular file with one link`);
      if (!owners.has(stats.uid) || (stats.mode & 0o7777) !== 0o600) throw new Error(`'${path}' is not root's own 0600 file (uid ${stats.uid}, mode ${(stats.mode & 0o7777).toString(8)})`);
      const bytes = readAll(fd, stats.size, path, capBytes);
      try {
        return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
      } catch {
        throw new Error(`'${path}' is not UTF-8`);
      }
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return { why: (error instanceof Error ? error.message : String(error)).replace(/^init io: refusing /, '') };
  }
}

/**
 * `fn` with the working directory held on `dir`, whoever owns it: the operator's kit is where the operator
 * copied it, a home of an account more often than not (RDA-415: judging the owner refused every home, and
 * the removal init offers never worked there). The names `fn` uses are names of THIS directory, so a
 * directory or an ancestor swapped meanwhile changes nothing: at worst its owner loses an entry of their own.
 */
function inOperatorDir(dir: string, refuse: (why: string) => never, fn: () => void): void {
  let fd: number;
  try {
    fd = openSync(dir, FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch (error) {
    return refuse(`its directory cannot be opened without following a link (${errno(error)})`);
  }
  const before = returnDirOf();
  let moved = false;
  try {
    process.chdir(dir);
    moved = true;
    const pinned = fstatSync(fd);
    const here = statSync('.');
    if (here.dev !== pinned.dev || here.ino !== pinned.ino) refuse('its directory was replaced while it was being opened');
    fn();
  } finally {
    if (moved) process.chdir(before);
    closeSync(fd);
  }
}

export function initHostIo(exec: ProvisionExec, options: InitHostIoOptions = {}): InitIo {
  const trustRoot = options.trustRoot ?? '/';
  const rootUid = options.rootUid ?? exec.userId('root') ?? 0;
  const procRoot = options.procRoot ?? '';
  // hostIo judges with exec.userId('root'): hand it the same uid, so both door sets agree.
  const base = hostIo({ ...exec, userId: name => (name === 'root' ? rootUid : exec.userId(name)) }, { trustRoot, ...(options.onPinned ? { onPinned: options.onPinned } : {}) });

  const safeParent = (path: string): void => {
    cleanAbsolute(path, 'path');
    const chain = ancestorsBelow(path, trustRoot);
    chain.forEach((dir, index) => {
      let stats: Stats;
      try {
        stats = lstatSync(dir);
      } catch (error) {
        throw new Error(`init io: refusing '${path}': its ancestor '${dir}' cannot be inspected (${errno(error)})`);
      }
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new Error(`init io: refusing '${path}': '${dir}' is not a real directory — a link there could redirect a root write`);
      }
      if (index < chain.length - 1) {
        const problem = trustProblem({ uid: stats.uid, mode: stats.mode & 0o7777 }, rootUid);
        if (problem) throw new Error(`init io: refusing '${path}': its ancestor '${dir}' is ${problem}`);
      }
    });
  };

  /**
   * Rule 1's one exception (apply.ts pinnedParentOf / withPinnedDir), writeBytesAtomic only: the
   * state tree's `publication_api/v1/` was the AGENT's and `shared/` in it root's, so the API file
   * init writes there (`server_config_api.php`) had an untrusted grandparent — rule 1 alone refused
   * it (measured: the Debian drill's api_config.v2_env, then in the same tree). The
   * write is pinned to the root parent and done by name relative to it — and only when the caller
   * states what that parent must be (`pin`: the MODES row of `shared/`, review S3-1); without one,
   * or naming another directory, the write is refused.
   */
  const pinnedParent = (path: string): string | null => {
    cleanAbsolute(path, 'path');
    return pinnedParentOf(path, trustRoot, rootUid, 'init io');
  };

  /** Opens without following and hands the descriptor + fstat to `fn` (rule 2). */
  const openNoFollow = <T>(path: string, flags: number, fn: (fd: number, stats: Stats) => T): T => {
    let fd: number;
    try {
      fd = openSync(path, flags | FS.O_NOFOLLOW | FS.O_NONBLOCK);
    } catch (error) {
      const code = errno(error);
      throw new Error(
        code === 'ELOOP' || code === 'EMLINK'
          ? `init io: refusing '${path}': it is a symbolic link — root never follows a link it did not create`
          : `init io: refusing '${path}': cannot open it (${code})`,
      );
    }
    try {
      return fn(fd, fstatSync(fd));
    } finally {
      closeSync(fd);
    }
  };

  const regularFile = (path: string, stats: Stats): void => {
    if (!stats.isFile()) throw new Error(`init io: refusing '${path}': not a regular file`);
    if (stats.nlink !== 1) throw new Error(`init io: refusing '${path}': it has ${stats.nlink} hard links`);
  };

  /** Creates `temp` exclusively and writes `bytes` through its descriptor. */
  const createExclusive = (temp: string, bytes: Uint8Array, mode: number, after?: (fd: number) => void): void => {
    const fd = openSync(temp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, mode & 0o777);
    try {
      writeAllSync(fd, bytes);
      fsyncSync(fd);
      after?.(fd);
    } finally {
      closeSync(fd);
    }
  };

  /** Unlinks a stale temp; a directory or anything we cannot inspect is refused, never recursed. */
  const clearStale = (temp: string): void => {
    const found = lstatFacts(temp);
    if (found === null) return;
    if (found.type === 'dir') throw new Error(`init io: refusing '${temp}': a directory sits at the temp name`);
    unlinkSync(temp); // unlink removes a link itself, never its target
  };

  /**
   * RCY-102: a tree root removes or renames must be one no other account can change. removeWalk
   * walks by path, so an account that owns a directory in the tree (or its parent) could swap a name
   * for a link between the walk's lstat and its unlink and have root unlink — recursively — what
   * the link names. With every entry root's and every directory (the parent included) writable by
   * root alone, nothing can move under the walk: a path walk is then as safe as a pinned one. Judged
   * WHOLE before the first unlink, so a refusal removes nothing. Never follows a link.
   */
  const strangerIn = (path: string): string | null => {
    const stats = lstatSync(path);
    const facts = { uid: stats.uid, mode: stats.mode & 0o7777 };
    const isDir = stats.isDirectory() && !stats.isSymbolicLink();
    const problem = isDir ? trustProblem(facts, rootUid) : trustProblem({ uid: facts.uid, mode: 0 }, rootUid);
    if (problem !== null) return `'${path}' is ${problem}`;
    if (!isDir) return null;
    for (const name of readdirSync(path)) {
      const found = strangerIn(join(path, name));
      if (found !== null) return found;
    }
    return null;
  };

  /**
   * The directory a name lives in decides who may swap that name (RCY-102). ONE exemption, for a
   * `leaf` (a root-owned non-directory removeTree unlinks, never walks): a root-owned STICKY
   * directory — the host map's contrib/, root:<pubhost> 0o3770 by design (MODES.hostNginxContrib).
   * Sticky, only root (the entry's and the directory's owner) may rename or unlink root's entry
   * there, so the name cannot be swapped under the unlink — the same reason rule 1 lets a write's
   * immediate parent be writable (safeParent). A tree, a non-sticky directory or one not root's:
   * judged in full.
   */
  const parentProblem = (path: string, leaf = false): string | null => {
    const parent = lstatSync(dirname(path));
    const mode = parent.mode & 0o7777;
    const rootSticky = (mode & STICKY_BIT) !== 0 && trustProblem({ uid: parent.uid, mode: 0 }, rootUid) === null;
    if (leaf && rootSticky) return null;
    const problem = trustProblem({ uid: parent.uid, mode }, rootUid);
    return problem === null ? null : `its directory '${dirname(path)}' is ${problem}`;
  };

  /** `tree`: the entry and all below it are judged too; false: only the directory it lands in. `leaf`: parentProblem's exemption. */
  const refuseStranger = (verb: string, path: string, tree = true, leaf = false): void => {
    const problem = parentProblem(path, leaf) ?? (tree ? strangerIn(path) : null);
    if (problem !== null) {
      throw new Error(`init io: refusing to ${verb} '${path}': ${problem} — root never removes or renames a tree another account can change; take it out as its owner, then re-run`);
    }
  };

  const removeWalk = (path: string): void => {
    const stats = lstatSync(path);
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      unlinkSync(path);
      return;
    }
    for (const name of readdirSync(path)) removeWalk(join(path, name));
    rmdirSync(path);
  };

  /** InitIo.readRootFileOrWhy: the root-file read, with what refused it. */
  const readRootFileOrWhy = (path: string, pin?: PinExpectation): { readonly text: string } | { readonly absent: true } | { readonly why: string } => {
    try {
      // C9 campaign S1 F3 / S2 F3 / S3 F3 / S4 F4: the API files have an untrusted grandparent,
      // so rule 1 refused this read and every re-run's last screen lost its read-only line. Read
      // by name inside the pinned parent, exactly as writeBytesAtomic writes there.
      const pinned = pinnedParent(path);
      if (pinned !== null) {
        if (pin === undefined) throw new Error(`init io: refusing '${path}': its grandparent is not root's, and no pinned parent was stated`);
        if (pin.parent !== pinned) throw new Error(`init io: refusing '${path}': the pinned parent stated is '${pin.parent}', not '${pinned}'`);
        return {
          text: withPinnedDir(pin, rootUid, () =>
            openNoFollow(basename(path), FS.O_RDONLY, (fd, stats) => {
              regularFile(path, stats);
              return Buffer.from(readAll(fd, stats.size, path)).toString('utf8');
            }),
          'init io'),
        };
      }
      safeParent(path);
      return {
        text: openNoFollow(path, FS.O_RDONLY, (fd, stats) => {
          regularFile(path, stats);
          return Buffer.from(readAll(fd, stats.size, path)).toString('utf8');
        }),
      };
    } catch (error) {
      const read = error instanceof Error ? error.message : String(error);
      // ONLY "no such file" is absent (review C10 S3): EIO, EACCES/ENOTDIR/ELOOP on a component and
      // the like are a file init could not inspect — said, never taken for "there is none".
      let inspected: string | null = null;
      try {
        lstatSync(path);
      } catch (lstatError) {
        if (errno(lstatError) === 'ENOENT') return { absent: true };
        inspected = errno(lstatError);
      }
      return { why: inspected === null ? read : `${read}; it cannot be inspected either (${inspected})` };
    }
  };

  return Object.freeze({
    ...base,
    writeBytesAtomic(path: string, bytes: Uint8Array, mode: number, uid: number, gid: number, pin?: PinExpectation): void {
      const pinned = pinnedParent(path);
      if (pinned !== null) {
        if (pin === undefined || pin.parent !== pinned) {
          throw new Error(
            `init io: refusing '${path}': its grandparent is untrusted, so its parent '${pinned}' is pinned — ` +
              (pin === undefined ? 'and the caller stated no expectation for it' : `but the caller's expectation names '${pin.parent}'`),
          );
        }
        // By name, relative to the pinned working directory (apply.ts withPinnedDir).
        withPinnedDir(pin, rootUid, () => {
          const name = basename(path);
          const temp = basename(initTempPath(path));
          clearStale(temp);
          try {
            createExclusive(temp, bytes, 0o600, fd => {
              fchownSync(fd, uid, gid);
              fchmodSync(fd, mode);
            });
            renameSync(temp, name);
          } catch (error) {
            rmSync(temp, { force: true });
            throw error;
          }
          fsyncDir('.');
        }, 'init io', options.onPinned);
        return;
      }
      safeParent(path);
      const temp = initTempPath(path);
      clearStale(temp);
      try {
        createExclusive(temp, bytes, 0o600, fd => {
          fchownSync(fd, uid, gid);
          fchmodSync(fd, mode);
        });
        renameSync(temp, path);
      } catch (error) {
        rmSync(temp, { force: true });
        throw error;
      }
      fsyncDir(dirname(path));
    },
    writeTempNamed(dir: string, name: string, bytes: Uint8Array, mode: number): string {
      if (name === '' || name.includes('/') || name === '.' || name === '..' || name.includes('\0')) {
        throw new Error(`init io: refusing temp name '${name}': a plain file name is required`);
      }
      const path = join(dir, name);
      safeParent(path);
      createExclusive(path, bytes, mode);
      return path;
    },
    removeInitTemp(path: string, pin?: PinExpectation): void {
      if (!basename(path).endsWith(INIT_TEMP_SUFFIX)) throw new Error(`init io: refusing to remove '${path}' — not an init temp file`);
      const pinned = pinnedParent(path);
      if (pinned !== null) {
        // The temp of a pinned write (an interrupted v2.env / v1 config, --resume): the same pin.
        if (pin === undefined || pin.parent !== pinned) {
          throw new Error(`init io: refusing to remove '${path}': its parent '${pinned}' is pinned and the caller stated no matching expectation`);
        }
        withPinnedDir(pin, rootUid, () => {
          const name = basename(path);
          const found = lstatFacts(name);
          if (found === null) return;
          if (found.type === 'dir') throw new Error(`init io: refusing to remove '${path}': it is a directory`);
          unlinkSync(name);
        }, 'init io', options.onPinned);
        return;
      }
      safeParent(path);
      const found = lstatFacts(path);
      if (found === null) return;
      if (found.type === 'dir') throw new Error(`init io: refusing to remove '${path}': it is a directory`);
      unlinkSync(path);
    },
    removeTree(path: string, mustBeUnder: string): void {
      cleanAbsolute(mustBeUnder, 'tree root');
      cleanAbsolute(path, 'tree');
      if (!path.startsWith(`${mustBeUnder.replace(/\/$/, '')}/`)) {
        throw new Error(`init io: refusing to remove '${path}': it is not under '${mustBeUnder}'`);
      }
      safeParent(path);
      const found = lstatFacts(path);
      if (found === null) return;
      if (found.type !== 'dir') {
        // A leaf: judged (it must be root's; its directory root's alone, or root's and sticky), then
        // ONE unlink — never a walk, and an unlink removes a link itself, never its target.
        refuseStranger('remove', path, true, true);
        unlinkSync(path);
        return;
      }
      refuseStranger('remove', path);
      removeWalk(path);
    },
    renameDir(from: string, to: string): void {
      safeParent(from);
      safeParent(to);
      const found = lstatFacts(from);
      if (found?.type !== 'dir') throw new Error(`init io: refusing to rename '${from}': not a real directory`);
      if (lstatFacts(to) !== null) throw new Error(`init io: refusing to rename onto '${to}': it exists`);
      refuseStranger('rename', from);
      refuseStranger('rename onto', to, false);
      renameSync(from, to);
      // the same durability as writeBytesAtomic: the tree's own entries, then both parents' renames
      fsyncDirTree(to);
      fsyncDir(dirname(to));
      if (dirname(from) !== dirname(to)) fsyncDir(dirname(from));
    },
    appendSync(path: string, text: string): void {
      safeParent(path);
      const created = lstatFacts(path) === null;
      let fd: number;
      try {
        fd = openSync(path, FS.O_WRONLY | FS.O_APPEND | FS.O_CREAT | FS.O_NOFOLLOW | FS.O_NONBLOCK, 0o600);
      } catch (error) {
        throw new Error(`init io: refusing to append to '${path}': cannot open it without following a link (${errno(error)})`);
      }
      try {
        regularFile(path, fstatSync(fd));
        writeAllSync(fd, Buffer.from(text, 'utf8'));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (created) fsyncDir(dirname(path));
    },
    readOperatorFile(path: string, capBytes: number = READ_CAP_BYTES): OperatorFile {
      safeParent(path);
      const cap = Math.min(capBytes, BINARY_READ_CAP_BYTES);
      return openNoFollow(path, FS.O_RDONLY, (fd, stats) => {
        regularFile(path, stats);
        const bytes = readAll(fd, stats.size, path, cap);
        return Object.freeze({ bytes, uid: stats.uid, gid: stats.gid, mode: stats.mode & 0o7777, sha: sha256(bytes) });
      });
    },
    readFoundFile(path: string): FoundFile {
      cleanAbsolute(path, 'path');
      return openNoFollow(path, FS.O_RDONLY, (fd, stats) => {
        if (!stats.isFile()) throw new Error(`init io: refusing '${path}': not a regular file`);
        const bytes = readAll(fd, stats.size, path);
        return Object.freeze({ bytes, uid: stats.uid, gid: stats.gid, mode: stats.mode & 0o7777, sha: sha256(bytes), links: stats.nlink });
      });
    },
    readRootFile(path: string, pin?: PinExpectation): string | null {
      const read = readRootFileOrWhy(path, pin);
      return 'text' in read ? read.text : null;
    },
    leaveWorkingDirectory(): void {
      process.chdir('/');
    },
    takeHandover(say: (line: string) => void): string | null {
      return takeInitHandover(process.cwd(), say);
    },
    markRuleKept(dir: string, why: string, say: (line: string) => void): void {
      writeRuleKept(dir, why, say);
    },
    readRootFileOrWhy,
    readRootFileBackward(path: string, visit: (line: string) => boolean, budgetBytes: number, pin?: PinExpectation): BackwardRead | null {
      try {
        const pinned = pinnedParent(path);
        if (pinned !== null) {
          if (pin === undefined || pin.parent !== pinned) return null;
          return withPinnedDir(pin, rootUid, () =>
            openNoFollow(basename(path), FS.O_RDONLY, (fd, stats) => {
              regularFile(path, stats);
              return readLinesBackward(fd, stats.size, visit, budgetBytes);
            }),
          'init io');
        }
        safeParent(path);
        return openNoFollow(path, FS.O_RDONLY, (fd, stats) => {
          regularFile(path, stats);
          return readLinesBackward(fd, stats.size, visit, budgetBytes);
        });
      } catch {
        return null;
      }
    },
    removeOperatorFile(path: string, expected: string): void {
      const refuse = (why: string): never => {
        throw new Error(`init io: refusing to remove '${path}': ${why}`);
      };
      inOperatorDir(dirname(path), refuse, () => {
        const name = basename(path);
        const inode = openNoFollow(name, FS.O_RDONLY, (fd, stats) => {
          regularFile(path, stats);
          const got = sha256(readAll(fd, stats.size, path, BINARY_READ_CAP_BYTES));
          if (got !== expected) refuse(`its sha256 is ${got}, not the ${expected} confirmed — it is not the file you gave`);
          return { dev: stats.dev, ino: stats.ino };
        });
        options.onPinned?.(dirname(path));
        const now = lstatSync(name);
        if (!now.isFile() || now.dev !== inode.dev || now.ino !== inode.ino) refuse('it was replaced while it was checked');
        unlinkSync(name);
      });
    },
    readProcFile(path: string): string | null {
      if (!procPathAllowed(path)) throw new Error(`init io: refusing to read '${path}': not on the /proc allowlist`);
      try {
        // /proc/self is itself a link (to /proc/<pid>): only the LAST component is opened O_NOFOLLOW.
        return openNoFollow(`${procRoot}${path}`, FS.O_RDONLY, (fd, stats) => {
          if (!stats.isFile()) throw new Error('not a regular file');
          // /proc files report size 0: read until EOF, capped.
          return Buffer.from(readAll(fd, 0, path)).toString('utf8');
        });
      } catch {
        return null;
      }
    },
  });
}

/** One directory of init's own state: created root-owned with exactly `mode` when missing; an existing non-directory is refused, an existing directory kept as it is. */
export function ensureDir(io: InitIo, path: string, mode: number, uid: number, gid: number, lstat: (p: string) => PathFacts | null): void {
  const found = lstat(path);
  if (found !== null) {
    if (found.type !== 'dir') throw new Error(`init io: '${path}' is a ${found.type}, not a directory`);
    return;
  }
  io.mkdir(path, mode);
  io.chown(path, uid, gid);
  io.chmod(path, mode);
}
