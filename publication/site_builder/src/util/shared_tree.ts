/**
 * THE TREE TWO UIDS SHARE — the modes that make a confined turn able to work at all,
 * and the ONE way this daemon writes into a directory the agent can also write.
 *
 * WHAT WAS WRONG (first). The turn became a second unix identity (`drivers/confinement.ts`),
 * and the PROVISIONED roots were opened to it (`MODES.workspaces`, `MODES.home` — 2770,
 * setgid, world-closed). But a site's own workspace is not a provisioned artifact: it is
 * created at RUNTIME by this daemon, with `mkdir(dir, {recursive:true})` and the daemon's
 * own `UMask=0027`. The result was drwxr-x--- <daemon>:<group> holding -rw-r----- files, so
 * the agent uid — a member of the group and never the owner — could read the site and write
 * nothing. A turn would have started, been authorized, and failed on its first Write.
 *
 * WHAT WAS WRONG (second, and it is what this module exists to close). Opening the tree to
 * the agent MADE A PLANT POSSIBLE that the 0750 tree had not. Every path here is built by
 * `confinedPath`, which is LEXICAL ONLY — it proves the spelling stays under the root and
 * knows nothing about what is on disk. A daemon-side `writeFile`/`chmod`/`mkdir` on such a
 * path FOLLOWS SYMLINKS, so an agent that dropped `site.json.tmp -> ../../audit/audit.jsonl`
 * and waited for the publisher to click publish would have had the daemon truncate its own
 * 0600 audit trail, refill it with agent-authored text, and re-mode it 0660 — readable by
 * the very group the agent is in. That is PUB-01 (`read … the global actor audit log`)
 * handed back by the fix for PUB-01, with the daemon's own uid doing the write.
 *
 * SO EVERY WRITER BELOW IS FD-BASED AND `O_NOFOLLOW`:
 *
 *   - The caller states a TRUSTED ROOT and a RELATIVE path. The root is provisioned (created
 *     by the installer, owned by root or the service user, never inside a tree the agent may
 *     write); everything BELOW it is untrusted and is opened one component at a time.
 *   - Directories are created NON-recursively, level by level, and each level is then opened
 *     `O_DIRECTORY|O_NOFOLLOW` — a symlink there is `ELOOP`, i.e. a refusal, not a redirect.
 *   - Files are opened `O_CREAT|O_NOFOLLOW` and the mode is set with `fchmod` ON THE HANDLE,
 *     so the thing moded is the thing written, with no window in between.
 *   - A refusal is `PlantedSymlinkError`, which names the path: a workspace with a symlink
 *     where the daemon writes is an incident, not a retry.
 *   - A file is opened WITHOUT `O_TRUNC` and its link count is read off the handle first: a
 *     symlink is not the only way to redirect a write. `O_NOFOLLOW` says nothing about a HARD
 *     link, which is the same inode under a second name, so a turn that links an instance
 *     file into its own tree would have had the daemon truncate the original. More than one
 *     name on a file this daemon is about to write is `PlantedHardLinkError`, and the
 *     truncation happens after that question, never as a side effect of the open.
 *   - And the inode is asked WHOSE IT IS. Neither question above says who owns it, and the
 *     agent uid can create files anywhere in the shared tree: writing into one lands the
 *     body (the museum's Publication API key, in the MCP config) in a file whose mode the
 *     agent chose, with the closing `fchmod` failing EPERM only after the bytes are down.
 *     A file this daemon writes is a file this daemon owns — `ForeignOwnerError` otherwise.
 *
 * AND SO IS EVERY READER, because a confused deputy has two directions. `readFile` on a
 * lexical `confinedPath` follows a planted link exactly as `writeFile` did, and the bytes go
 * out over the museum's own API: a link at `<slug>/.builder/builds/<id>.log` was measured
 * being served through `GET /sites/<slug>/builds/<id>`, which is the instance `.env`, the
 * credential store or the 0600 audit trail one link away. `readFileShared`,
 * `readFilePrivate` and `readdirShared` walk the same chain and read off the same kind of
 * handle; an ABSENT file answers `null`, a PLANTED one throws.
 *
 * AND EVERY DAEMON-SIDE WRITER INTO THAT TREE GOES THROUGH THIS MODULE — not the modules of
 * one directory. The census that holds it is TOTAL over `src/` and keyed by DESTINATION
 * (`test/unit/agent_confinement_tripwire.test.ts`), in BOTH DIRECTIONS: a path-based
 * filesystem mutation, or a path-based read of a file's content, is a finding unless the
 * file states per entry that its destination is outside `SITES_ROOT` and outside every
 * workspace. `sites/git.ts`, both drivers' MCP configs and the session store were each an
 * instance of the write plant until they were routed here; the build record, the build log,
 * `site.json` and the session transcript were each an instance of the read one.
 *
 * THE MODES, in one place, because root and runtime must not drift (`MODES.workspaces` and
 * `MODES.home` in `provision/layout.ts` READ these constants):
 *
 *   - DIRECTORIES 2770. Group rwx so the other uid may create, rename and unlink inside
 *     them; SETGID so what it creates stays in the instance's group instead of the agent's
 *     own (the daemon has to read those files back to build and commit them); world 0 so no
 *     other uid on the host — another museum's daemon or agent included — can see a draft.
 *   - FILES 0660. Group rw, for the same reason in the other direction: the daemon writes
 *     `site.json` and `AGENTS.md`, and the agent has to be able to edit what it was given.
 *
 * AND THE MODE IS APPLIED, NEVER REQUESTED. `mkdir`'s mode argument is masked by the process
 * umask (0027 on a provisioned host, which is precisely the bit that must not be removed),
 * and `writeFile` has no way to state one at all. Every helper below therefore follows the
 * write with an explicit `fchmod`, which the umask does not touch.
 *
 * WHAT IS *NOT* SHARED. `.builder/` — the daemon's own per-site state (build records, logs)
 * — is created 0710 (traverse-only to the group, `DAEMON_STATE_DIR_MODE`) by `mkdirPrivate`,
 * everything inside it 0700, and its files 0600 by `writeFilePrivate` /
 * `appendFilePrivate`. It sits inside a directory the agent can write, so this is a
 * statement of intent and not a wall (a turn can still unlink the directory itself and
 * recreate it — which is exactly why every write into it re-verifies its chain with
 * `O_NOFOLLOW` instead of trusting the directory it created earlier).
 *
 * AND A LEVEL THAT ALREADY EXISTS IS PROVED, NEVER RE-MODED. `mkdirPrivate('<slug>/.builder/
 * builds')` used to mode every component it walked with the SHARED mode and only the leaf
 * with the private one, so the first build of a site re-opened `.builder` — the daemon's own
 * 0700 state — to 2770: group rwx for the uid the agent runs as, which could then unlink a
 * 0600 build record and write its own in its place, for the API to serve back as the
 * daemon's. So a component is moded only by the call that CREATED it; a component that was
 * already there is opened `O_NOFOLLOW` to prove it is a real directory and is otherwise left
 * exactly as it is. A mode is restated over a tree by `applySharedModes`, which is the one
 * function whose job that is.
 */

import { constants as FS } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative as relativePath, resolve, sep } from 'node:path';
import { confinedPath } from './paths';

/** Directories both uids work in: setgid, group-writable, world-closed. */
export const SHARED_DIR_MODE = 0o2770;

/** Files both uids work on. */
export const SHARED_FILE_MODE = 0o660;

/**
 * The daemon's own files that the AGENT must be able to READ and must not be able to WRITE.
 *
 * The MCP configuration is the whole of this class: the turn's own process has to read the
 * museum's Publication API key out of it, and nothing the turn writes may change where that
 * turn's MCP client points. Group r, never group w.
 */
export const AGENT_READABLE_FILE_MODE = 0o640;

/** The daemon's own state inside a shared tree: its uid alone. */
export const PRIVATE_DIR_MODE = 0o700;

/**
 * `.builder` ITSELF — the daemon's, and TRAVERSE-ONLY to the instance group (0710).
 *
 * A confined turn runs as the SITE's identity (LEAD-1b), not as the daemon, and Claude Code
 * must OPEN the per-turn MCP configuration the daemon writes at `.builder/mcp.json` (0640,
 * `AGENT_READABLE_FILE_MODE`). Behind a 0700 `.builder` that open is EACCES for every turn:
 * the 0640 meant nothing. The group's `x` lets the identity reach a name it is GIVEN and
 * nothing more — it cannot list `.builder` (no `r`), nor create, rename or unlink in it (no
 * `w`) — and everything else inside stays 0700 / 0600, closed even by name.
 */
export const DAEMON_STATE_DIR_MODE = 0o710;

/** The daemon's own FILES inside a shared tree: its uid alone. */
export const PRIVATE_FILE_MODE = 0o600;

/** Names inside a workspace that stay the daemon's, and are never opened to the agent. */
export const PRIVATE_NAMES: readonly string[] = Object.freeze(['.builder']);

/**
 * Names `applySharedModes` does not walk into, each for its own reason:
 *
 *   - `.builder` — the daemon's private state (above).
 *   - `.git` — a repository states its own modes, and on a provisioned host it is CREATED
 *     by the agent (git runs confined, `sites/git.ts`), so it already carries them. Walking
 *     it would also make every hook and every object group-writable, which is a wider tree
 *     than anything here needs.
 *   - `node_modules` — a build's own output, up to hundreds of thousands of entries. A
 *     chmod walk over it is a workspace create that takes minutes, and the agent created
 *     it in the first place.
 */
export const NOT_WALKED: readonly string[] = Object.freeze(['.builder', '.git', 'node_modules']);

/**
 * A daemon-side write met a symlink where it expected a real directory or file.
 *
 * There is no benign spelling of this inside a site workspace: the daemon creates every
 * path it writes, so a link in the way was planted by the other uid. It is raised instead
 * of "resolved", and nothing is written.
 */
export class PlantedSymlinkError extends Error {
  constructor(readonly path: string) {
    super(
      `shared_tree: refusing to write through a symlink at '${path}'. Everything under a ` +
        `site workspace is agent-authored; a link where this daemon writes redirects its ` +
        `own uid out of the tree. Nothing was written.`,
    );
    this.name = 'PlantedSymlinkError';
  }
}

/**
 * A file this daemon was about to write already has MORE THAN ONE NAME.
 *
 * `O_NOFOLLOW` refuses a symlink and says nothing about a hard link, which is not a pointer
 * at all — it is the same inode under a second name, so a write through it is a write to the
 * original with no link anywhere for a check to see. An agent uid that can read an
 * instance file (0660, its own group) can link it into its own workspace under a name the
 * daemon writes. Everything this module creates it creates itself, so a link count above one
 * is never benign here.
 *
 * (On Linux `fs.protected_hardlinks` already refuses to link a file the linking uid does not
 * own; that sysctl is the host's decision and not this daemon's, and the files at risk are
 * group-writable to the agent anyway, which satisfies it.)
 */
export class PlantedHardLinkError extends Error {
  constructor(
    readonly path: string,
    readonly links: number,
  ) {
    super(
      `shared_tree: refusing to write '${path}': the file has ${links} names. A second ` +
        `hard link to a file this daemon writes redirects the write to whatever the other ` +
        `name refers to, and O_NOFOLLOW cannot see it. Nothing was written.`,
    );
    this.name = 'PlantedHardLinkError';
  }
}

/**
 * A FILE THIS DAEMON WAS ABOUT TO WRITE (OR TO READ BACK AS ITS OWN) IS NOT ITS OWN.
 *
 * `O_NOFOLLOW` proves the name was not a link and `nlink === 1` proves there is no second
 * name; neither says WHO OWNS THE INODE. The agent uid can create files anywhere in the
 * shared tree — it can unlink `opencode.json` and author its own in its place — and a
 * write into an agent-owned inode is two defects at once: the body (the museum's
 * Publication API key) lands in a file whose MODE the agent chose, and the `fchmod` that
 * was supposed to close it is EPERM, so it fails AFTER the secret is on disk. In the read
 * direction it is the same inode question: a build record or a session transcript this
 * daemon serves back as its own must be one it wrote.
 *
 * So the law is stated once, at the door: this daemon writes and re-reads only inodes it
 * owns. Anything else is an incident and is refused with nothing written and nothing read.
 */
export class ForeignOwnerError extends Error {
  constructor(
    readonly path: string,
    readonly uid: number,
  ) {
    super(
      `shared_tree: refusing '${path}': it is owned by uid ${uid}, not by this ` +
        `daemon. Everything this module writes it creates itself, so a file under another ` +
        `uid was put there by the agent; writing into it would hand it the body and leave ` +
        `the mode its own. Nothing was written or read.`,
    );
    this.name = 'ForeignOwnerError';
  }
}

/**
 * WHICH ERRNO MEANS "A LINK WAS IN THE WAY" — and it is not one errno.
 *
 * `O_NOFOLLOW` answers `ELOOP` on Linux and `EMLINK` on some BSDs; with `O_DIRECTORY` set,
 * macOS answers `ENOTDIR` instead — which is ALSO what a plain file in a directory's place
 * gives. So the errno only says "stop", and `lstat` says WHY: a symlink is the plant this
 * module exists to refuse, anything else is the caller's own ordinary error, re-thrown
 * unchanged rather than dressed up as an attack.
 */
const REFUSAL_CODES = new Set(['ELOOP', 'EMLINK', 'ENOTDIR']);

async function openNoFollow(path: string, flags: number, mode?: number) {
  try {
    return await open(path, flags | FS.O_NOFOLLOW, mode);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && REFUSAL_CODES.has(code) && (await isSymlink(path))) {
      throw new PlantedSymlinkError(path);
    }
    throw error;
  }
}

async function isSymlink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Set a mode on the OPEN handle — never on the path, which a link can move under us. */
async function chmodHandle(path: string, flags: number, mode: number): Promise<void> {
  const handle = await openNoFollow(path, flags);
  try {
    await handle.chmod(mode);
  } finally {
    await handle.close();
  }
}

/**
 * THE DURABILITY HALF — a `rename` is ATOMIC against a process death, not DURABLE against a power
 * cut or a kernel crash. Only what was forced to disk survives one: a file's BYTES once its
 * handle was synced after the last write, a DIRECTORY ENTRY (a mkdir, a rename) once its
 * directory was synced after the change. On ext4/XFS with delayed allocation a NEW inode renamed
 * into place and never synced comes back ZERO-LENGTH — and the driver record
 * (`sites/driver_record.ts`) is exactly that, and fail-closed: an empty one locked its site out of
 * every driver-less session, boot after boot. So the atomic doors sync the tmp's bytes before the
 * rename and the directory after it, and a level `ensureDir` / `mkdirSharedFresh` CREATES is made
 * durable in its parent. Gate: `tests/durable_state.test.ts` (a page-cache model over these calls).
 *
 * The directory is opened through the same `O_NOFOLLOW` door as everything else here (a link in
 * its place is an incident, said, never followed). A filesystem that cannot fsync a directory
 * (some network/FUSE ones: EINVAL, ENOTSUP) is SAID, not failed: the bytes are as durable as that
 * filesystem can make them, and refusing the write would lose them for certain.
 */
const DIRECTORY_SYNC_UNSUPPORTED = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP']);

async function syncDirectory(path: string): Promise<void> {
  const handle = await openNoFollow(path, FS.O_RDONLY | FS.O_DIRECTORY);
  try {
    await handle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === undefined || !DIRECTORY_SYNC_UNSUPPORTED.has(code)) throw error;
    console.warn(`[shared_tree] the filesystem of '${path}' refuses a directory fsync (${code}): entries in it are not power-cut durable`);
  } finally {
    await handle.close();
  }
}

/** The components of `relative` under `root`, refused if the spelling escapes. */
function segmentsUnder(root: string, relative: string): { target: string; segments: string[] } {
  const target = confinedPath(root, relative);
  const segments = relativePath(resolve(root), target)
    .split(sep)
    .filter(part => part.length > 0);
  if (segments.length === 0) {
    throw new Error(`shared_tree: '${relative}' names the root itself, not a path inside it`);
  }
  return { target, segments };
}

/**
 * THE ONE `mkdir(2)` of the module: `true` when this call created `path`, `false` when anything
 * at all already stood there (never followed, never opened). Every other errno is thrown.
 */
async function makeLevel(path: string): Promise<boolean> {
  try {
    await mkdir(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return false;
  }
}

/**
 * Create one level and state its mode on the handle — or, if it was already there, prove it
 * is a real directory and leave its mode alone.
 *
 * The mode belongs to the call that CREATES a directory. Re-stating it on the way past would
 * mean every nested call re-decides the mode of its parents, which is how `.builder` (then 0700,
 * the daemon's own) was re-opened to 2770 by the first build under it.
 */
async function mkdirLevel(path: string, mode: number): Promise<void> {
  if (!(await makeLevel(path))) {
    // Existing: the ONE question left is whether it is a directory or a link planted where
    // one was expected. `O_DIRECTORY|O_NOFOLLOW` asks it and answers nothing else.
    const handle = await openNoFollow(path, FS.O_RDONLY | FS.O_DIRECTORY);
    await handle.close();
    return;
  }
  await chmodHandle(path, FS.O_RDONLY | FS.O_DIRECTORY, mode);
  // CREATED here: its entry lives in the parent, durable only once the parent is synced.
  await syncDirectory(dirname(path));
}

/**
 * Walk (without creating) every directory component below `root`, refusing a link — and, with
 * `ownedFrom`, refusing a component at or past that depth that is not THIS daemon's inode.
 */
async function assertRealChain(
  root: string,
  segments: readonly string[],
  ownedFrom = Number.POSITIVE_INFINITY,
  ownerOf: OwnerSeam = (_path, uid) => uid,
): Promise<void> {
  let path = resolve(root);
  for (const [depth, segment] of segments.entries()) {
    path = join(path, segment);
    const handle = await openNoFollow(path, FS.O_RDONLY | FS.O_DIRECTORY);
    try {
      if (depth >= ownedFrom) {
        const uid = ownerOf(path, (await handle.stat()).uid);
        if (uid !== process.getuid?.()) throw new ForeignOwnerError(path, uid);
      }
    } finally {
      await handle.close();
    }
  }
}

/**
 * WHERE THE DAEMON'S OWN WORD STARTS IN A CHAIN — the depth from which `readFilePrivate` requires
 * every directory to be the daemon's inode. Depth 0 (`<slug>`, or `.driver_records`) is a direct
 * child of the trusted root: no run can rename or create one there (the root is read-only in
 * every agent unit), and a workspace is shared by construction. Everything BELOW it is in a
 * directory a run CAN write: a build's postinstall or a git hook can `mv .builder .x` (a
 * same-parent rename needs no permission on the renamed directory) and recreate `.builder` as
 * its own — then rename a daemon-owned, single-linked file it could already write (`site.json`,
 * 0660) into place as `.builder/sessions/<sid>.meta.json`. The file passes the file-level
 * owner check; the directory above it does not.
 */
const PRIVATE_CHAIN_OWNED_FROM = 1;

/**
 * A GATE'S SEAM for the owner a directory of the chain is read as — a non-root suite cannot make
 * a directory another uid's. Production never passes one (the owner is the inode's).
 */
export type OwnerSeam = (path: string, uid: number) => number;

/**
 * A LEVEL A CALLER SAID ALREADY EXISTS, AND DOES NOT. Its parent's owner made it (a create);
 * whoever writes below it may not — a writer that re-created `<slug>/` under the trusted root
 * after a delete manufactured a directory that is not a site, which no create could claim
 * again (`sites/workspace.ts`). Nothing was created.
 */
export class AbsentDirectoryError extends Error {
  readonly code = 'ENOENT';
  constructor(readonly path: string) {
    super(`shared_tree: '${path}' does not exist, and it is not this call's to create. Nothing was created.`);
    this.name = 'AbsentDirectoryError';
  }
}

async function ensureDir(
  root: string,
  relative: string,
  mode: number | ((segment: string) => number),
  existingLevels = 0,
): Promise<string> {
  const { target, segments } = segmentsUnder(root, relative);
  let path = resolve(root);
  for (const [depth, segment] of segments.entries()) {
    path = join(path, segment);
    if (depth < existingLevels) {
      // PROVED, NEVER MADE: a real directory (`O_NOFOLLOW|O_DIRECTORY`), or the refusal. The
      // `mkdir(2)` of the next level cannot create this one if it vanishes in between.
      let handle: FileHandle;
      try {
        handle = await openNoFollow(path, FS.O_RDONLY | FS.O_DIRECTORY);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new AbsentDirectoryError(path);
        throw error;
      }
      await handle.close();
      continue;
    }
    await mkdirLevel(path, typeof mode === 'number' ? mode : mode(segment));
  }
  return target;
}

/** A shared path never runs through the daemon's private state (see `mkdirShared`). */
function refuseSharedThroughPrivate(relative: string, segments: readonly string[]): void {
  const priv = segments.find((segment) => PRIVATE_NAMES.includes(segment));
  if (priv) {
    throw new Error(
      `shared_tree: '${relative}' passes through '${priv}', which is the daemon's own ` +
        `state and is never created shared. Use mkdirPrivate.`,
    );
  }
}

/**
 * Create a directory (and its missing parents) that BOTH uids can work in.
 *
 * `root` is the trusted prefix — a provisioned root, never a path the agent can replace.
 * Every component of `relative` is created and moded through its own file descriptor.
 */
export async function mkdirShared(root: string, relative: string): Promise<string> {
  // A shared path may not RUN THROUGH the daemon's private state: `mkdirShared` modes what
  // it creates, so `.builder/x` asked for here would create `.builder` group-writable and
  // hand the agent the directory this module exists to keep. The private door states the
  // private mode; there is no spelling that reaches one through the other.
  const { segments } = segmentsUnder(root, relative);
  refuseSharedThroughPrivate(relative, segments);
  return ensureDir(root, relative, SHARED_DIR_MODE);
}

/**
 * Create a SHARED directory that must NOT exist yet — the claim of a path by the one caller
 * that will own everything under it. Parents are made as `mkdirShared` makes them; the final
 * level by a single `mkdir(2)`, which is the atomic check: `true` when this call created it,
 * `false` when anything at all already stood there (a directory, a file, a link — none is
 * followed, none is touched). A caller that gets `false` owns nothing at that path and must
 * neither write into it nor remove it.
 */
export async function mkdirSharedFresh(root: string, relative: string): Promise<boolean> {
  const { target, segments } = segmentsUnder(root, relative);
  refuseSharedThroughPrivate(relative, segments);
  if (segments.length > 1) await ensureDir(root, segments.slice(0, -1).join(sep), SHARED_DIR_MODE);
  if (!(await makeLevel(target))) return false;
  await chmodHandle(target, FS.O_RDONLY | FS.O_DIRECTORY, SHARED_DIR_MODE);
  await syncDirectory(dirname(target));
  return true;
}

/**
 * Create a directory only this daemon may enter (its per-site private state).
 *
 * Every level this call creates is 0700 — including an intermediate. A private path whose
 * parent does not exist yet is a private path: creating its parent shared would be this
 * function widening the very thing it is asked to close. The ONE exception is a level named
 * `.builder` itself, created traverse-only (`DAEMON_STATE_DIR_MODE`, 0710) so the site's
 * identity can open the one file it is handed there.
 */
export async function mkdirPrivate(
  root: string,
  relative: string,
  options: {
    /**
     * How many leading levels of `relative` must ALREADY be real directories: proved, never
     * created (`AbsentDirectoryError` when one is missing). A writer of per-site state passes 1
     * — the workspace is the create's to make (`mkdirSharedFresh`), never a writer's.
     */
    readonly existingLevels?: number;
  } = {},
): Promise<string> {
  return ensureDir(
    root,
    relative,
    segment => (PRIVATE_NAMES.includes(segment) ? DAEMON_STATE_DIR_MODE : PRIVATE_DIR_MODE),
    options.existingLevels ?? 0,
  );
}

/**
 * RESTATE `.builder`'s own mode (`DAEMON_STATE_DIR_MODE`) — the one directory this module
 * re-modes after creating it, because every `.builder` made before 0710 is 0700 and a confined
 * turn cannot open its MCP configuration through it. Through the handle, `O_NOFOLLOW`, and only
 * when the inode is this daemon's: a `.builder` the agent replaced with its own is not this
 * daemon's to chmod (EPERM), and every write into it is proved on its own anyway.
 */
export async function restateDaemonStateDir(root: string, relative: string): Promise<void> {
  const { target, segments } = segmentsUnder(root, relative);
  if (!PRIVATE_NAMES.includes(segments[segments.length - 1] as string)) {
    throw new Error(`shared_tree: '${relative}' is not the daemon's state directory (${PRIVATE_NAMES.join(', ')}).`);
  }
  await assertRealChain(root, segments.slice(0, -1));
  const handle = await openNoFollow(target, FS.O_RDONLY | FS.O_DIRECTORY);
  try {
    const stats = await handle.stat();
    // SEC7-203: refuse foreign-owned daemon state directory instead of silently ignoring it.
    if (stats.uid !== process.getuid?.()) throw new ForeignOwnerError(target, stats.uid);
    if ((stats.mode & 0o7777) !== DAEMON_STATE_DIR_MODE) {
      await handle.chmod(DAEMON_STATE_DIR_MODE);
    }
  } finally {
    await handle.close();
  }
}

/**
 * THE TWO QUESTIONS AN OPEN HANDLE CAN STILL BE ASKED — asked before anything is written.
 *
 * `O_NOFOLLOW` proved the NAME was not a link. It did not prove the inode has only this one
 * name (`nlink`), and it did not prove the inode is this daemon's (`uid`). Both are ways for
 * the other uid in the tree to put its own inode where this daemon writes: a hard link makes
 * the write land on the original file under the other name, and an agent-created file makes
 * the body land in a file whose mode the agent chose, with the closing `fchmod` failing
 * EPERM only AFTER the bytes are on disk.
 */
async function assertOwnInode(handle: FileHandle, path: string): Promise<void> {
  const stats = await handle.stat();
  if (stats.nlink > 1) throw new PlantedHardLinkError(path, stats.nlink);
  if (stats.uid !== process.getuid?.()) throw new ForeignOwnerError(path, stats.uid);
}

/** How a write goes through the one door. */
interface WriteHow {
  readonly mode: number;
  /**
   * Is the directory chain the DAEMON's (`PRIVATE_CHAIN_OWNED_FROM`), or shared with the agent?
   * No default: a new door that forgot it would write the daemon's state into a `.builder/` a run
   * re-created as its own (SEC7-203).
   */
  readonly requireOwn: boolean;
  readonly flags?: number;
  readonly durable?: boolean;
  readonly ownerOf?: OwnerSeam;
}

async function writeThroughHandle(root: string, relative: string, body: string, how: WriteHow): Promise<string> {
  const { mode, flags = 0 } = how;
  const { target, segments } = segmentsUnder(root, relative);
  // SEC7-203: enforce owner check on daemon-private chains so writes never land in an agent-replaced .builder/.
  await assertRealChain(
    root,
    segments.slice(0, -1),
    how.requireOwn ? PRIVATE_CHAIN_OWNED_FROM : undefined,
    how.ownerOf,
  );
  // NO `O_TRUNC` HERE. Truncation at open time happens BEFORE any question can be asked of
  // the thing opened, so a hard-linked victim would already be empty by the time its link
  // count was read. The file is opened, interrogated, and only then emptied.
  //
  // AND `O_NONBLOCK`, the write-side twin of the readers' (`openForRead`): a fifo at the name
  // (`mkfifo site.json.tmp` from a build, or `.builder/mcp.json` in a `.builder` the agent
  // renamed away and re-made) parks a blocking write-open until a reader comes — forever, in
  // an fs worker no turn deadline returns, and repeated, the pool every other site's fs needs.
  // Non-blocking, a fifo with no reader is ENXIO, and one with a reader is refused below by
  // `fstat` before anything is truncated or written. On a regular file the flag is inert.
  let handle: FileHandle;
  try {
    handle = await openNoFollow(target, flags | FS.O_WRONLY | FS.O_CREAT | FS.O_NONBLOCK, mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENXIO') throw new NotRegularFileError(target);
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) throw new NotRegularFileError(target);
    await assertOwnInode(handle, target);
    if ((flags & FS.O_APPEND) === 0) await handle.truncate(0);
    await handle.writeFile(body, 'utf8');
    await handle.chmod(mode);
    // The bytes AND the mode on disk before anything (a rename) may publish this inode.
    if (how.durable) await handle.sync();
  } finally {
    await handle.close();
  }
  return target;
}

/** Write a file both uids can then read AND rewrite. */
export async function writeFileShared(root: string, relative: string, body: string): Promise<void> {
  await writeThroughHandle(root, relative, body, { mode: SHARED_FILE_MODE, requireOwn: false });
}

/**
 * Write a file atomically, shared. The mode is set on the TEMPORARY file, because
 * `rename` carries the inode — and with it the mode — over the target.
 *
 * The tmp name is inside the agent's tree too, so it is written through the same
 * `O_NOFOLLOW` door: `site.json.tmp -> <somewhere else>` was the exact plant this closes.
 *
 * It is ALSO the door for a directory this daemon does not own — `.git/info/`, created by
 * the agent's own `git init` on a provisioned host. A file already there is the agent's, so
 * `fchmod` on it would be EPERM; a tmp sibling this daemon creates is this daemon's, and
 * `rename` carries that inode over whatever was in the way without writing through it.
 */
export async function writeFileSharedAtomic(
  root: string,
  relative: string,
  body: string,
): Promise<void> {
  const tmp = await writeThroughHandle(root, `${relative}.tmp`, body, { mode: SHARED_FILE_MODE, requireOwn: false, durable: true });
  // `rename` does not follow a symlink at the destination — it replaces it — and the
  // directory chain above it was just proved link-free.
  const target = confinedPath(root, relative);
  await rename(tmp, target);
  await syncDirectory(dirname(target));
}

/** Write one of the DAEMON's own files (0600) inside a tree the agent can write. */
export async function writeFilePrivate(root: string, relative: string, body: string, ownerOf?: OwnerSeam): Promise<void> {
  await writeThroughHandle(root, relative, body, { mode: PRIVATE_FILE_MODE, requireOwn: true, ownerOf });
}

/**
 * Write one of the DAEMON's own files (0600) ATOMICALLY, through a tmp sibling + `rename`.
 *
 * For the daemon's own state that a CONCURRENT READER polls — the build record the UI polls
 * while a build settles, the session meta the SSE door reads on every message. A truncating
 * write through one descriptor is not atomic (this process awaits between `truncate(0)` and
 * `writeFile`, and serves HTTP on the same event loop), so a poller could read an EMPTY file
 * and the caller above it would answer "no such build" for a build that exists — and a
 * process death mid-write would leave that emptiness permanently, which is how a 'running'
 * session stops being sweepable at boot.
 *
 * The tmp sibling is NOT the plant it would be if it were path-based: it is written through
 * the same `O_NOFOLLOW`, hard-link and owner door as any other file here, and `rename`
 * carries the daemon's own inode — with its 0600 — over whatever was in the way instead of
 * writing through it.
 */
export async function writeFilePrivateAtomic(
  root: string,
  relative: string,
  body: string,
  ownerOf?: OwnerSeam,
): Promise<void> {
  const how = { mode: PRIVATE_FILE_MODE, requireOwn: true, durable: true, ownerOf };
  const tmp = await writeThroughHandle(root, `${relative}.tmp`, body, how);
  const target = confinedPath(root, relative);
  await rename(tmp, target);
  await syncDirectory(dirname(target));
}

/**
 * Write one of the DAEMON's own files that the AGENT must be able to read (0640).
 *
 * The MCP configuration, in both drivers. It carries the museum's Publication API key: the
 * turn reads it, the turn may not rewrite it, and no other uid on the host may see it.
 */
export async function writeFileAgentReadable(
  root: string,
  relative: string,
  body: string,
  ownerOf?: OwnerSeam,
): Promise<string> {
  return writeThroughHandle(root, relative, body, { mode: AGENT_READABLE_FILE_MODE, requireOwn: true, ownerOf });
}

/** Append to one of the DAEMON's own files (0600), creating it 0600 if absent. */
export async function appendFilePrivate(
  root: string,
  relative: string,
  text: string,
  ownerOf?: OwnerSeam,
): Promise<void> {
  await writeThroughHandle(root, relative, text, { mode: PRIVATE_FILE_MODE, requireOwn: true, flags: FS.O_APPEND, ownerOf });
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * THE READ DIRECTION — the same class, the same door.
 *
 * Closing every daemon-side WRITE and leaving the reads path-based closes half of it. A
 * `readFile(confinedPath(...))` follows a planted link exactly as a `writeFile` did, and the
 * daemon then hands the bytes to the museum's own API: a link at
 * `<slug>/.builder/builds/<id>.log` was measured being served through
 * `GET /sites/<slug>/builds/<id>` as the build's own output, so anything the daemon uid can
 * read and the agent uid cannot — the instance `.env`, `$CREDENTIALS_DIRECTORY`, the 0600
 * actor audit trail — was one planted link away. That is the confused deputy in the read
 * direction, and it is refused at the same door: the parent chain is walked `O_NOFOLLOW`,
 * the target is opened `O_NOFOLLOW`, and the content is read off the HANDLE, never the path.
 *
 * `readFilePrivate` adds the owner question, because the daemon's own state is also its own
 * word: a build record or a session transcript it serves back as its own must be an inode it
 * wrote, not one the agent authored in a `.builder` it recreated.
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * Open a REGULAR file for reading with the whole chain proved, or `null` when it is not there.
 * Every reader, not only the bounded one: a fifo at `site.json` or at a session meta parks a
 * blocking read-open until a writer comes, exactly as it parks the write side.
 */
async function openForRead(root: string, relative: string, requireOwn: boolean, ownerOf?: OwnerSeam): Promise<FileHandle | null> {
  const { target, segments } = segmentsUnder(root, relative);
  try {
    await assertRealChain(root, segments.slice(0, -1), requireOwn ? PRIVATE_CHAIN_OWNED_FROM : Number.POSITIVE_INFINITY, ownerOf);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let handle: FileHandle;
  try {
    // O_NONBLOCK: a fifo planted at the name would otherwise block the open until a writer
    // comes — forever, in a daemon thread. Non-blocking it opens at once, and `fstat` refuses it.
    handle = await openNoFollow(target, FS.O_RDONLY | FS.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new NotRegularFileError(target);
    if (stats.nlink > 1) throw new PlantedHardLinkError(target, stats.nlink);
    if (requireOwn && stats.uid !== process.getuid?.()) {
      throw new ForeignOwnerError(target, stats.uid);
    }
  } catch (error) {
    await handle.close();
    throw error;
  }
  return handle;
}

/**
 * A NAME THE DAEMON READS OR WRITES AS A FILE IS NOT ONE. A fifo, a socket or a device at a path
 * inside an agent-writable tree was put there by the agent: a fifo parks a blocking open in
 * either direction, a device is a read or a write of the host. Refused, never read or written.
 */
export class NotRegularFileError extends Error {
  constructor(readonly path: string) {
    super(
      `shared_tree: refusing '${path}': it is not a regular file (a fifo, socket or ` +
        `device the agent put there). Nothing was read or written.`,
    );
    this.name = 'NotRegularFileError';
  }
}

/**
 * READ AT MOST `maxBytes` OF A REGULAR FILE inside a tree the agent can write — the same
 * link, hard-link, chain and regular-file refusals as `readFileShared` (opened `O_NONBLOCK`:
 * a planted fifo never blocks, a device is never read), plus: never more than `maxBytes`
 * read off the handle, whatever size the agent gave the file
 * (a sparse multi-GB file costs `maxBytes`, not its size). `size` is the file's real size, so
 * a caller can say it cut. `null` when it is not there.
 */
export async function readFileSharedBounded(
  root: string,
  relative: string,
  maxBytes: number,
): Promise<{ readonly bytes: Buffer; readonly size: number } | null> {
  const handle = await openForRead(root, relative, false);
  if (handle === null) return null;
  try {
    const size = (await handle.stat()).size;
    return { bytes: await readSpan(handle, 0, Math.min(maxBytes, size)), size };
  } finally {
    await handle.close();
  }
}

/** `length` bytes from `from`, fewer when the file ends first. */
async function readSpan(handle: FileHandle, from: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, from + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

/**
 * Read the LAST `maxBytes` of one of the DAEMON's own files, with every refusal of
 * `readFilePrivate`. For a file whose length an agent decides (a build's log): what is read costs
 * `maxBytes`, whatever was printed. `null` when it is not there.
 */
export async function readFilePrivateTail(
  root: string,
  relative: string,
  maxBytes: number,
): Promise<{ readonly bytes: Buffer; readonly size: number } | null> {
  const handle = await openForRead(root, relative, true);
  if (handle === null) return null;
  try {
    const size = (await handle.stat()).size;
    const length = Math.min(maxBytes, size);
    return { bytes: await readSpan(handle, size - length, length), size };
  } finally {
    await handle.close();
  }
}

async function readThroughHandle(
  root: string,
  relative: string,
  requireOwn: boolean,
  ownerOf?: OwnerSeam,
): Promise<string | null> {
  const handle = await openForRead(root, relative, requireOwn, ownerOf);
  if (handle === null) return null;
  try {
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Read a file inside a tree the agent can write — refusing a link, refusing a second name,
 * and answering `null` for a file that is simply not there.
 *
 * A REFUSAL IS NOT A `null`. An absent file is an ordinary answer ("no such build"); a
 * PLANTED one is an incident, and it is THROWN so the caller cannot fold it into the same
 * shrug — which is how a leak would become a quiet 404 instead of an alarm.
 */
export async function readFileShared(root: string, relative: string): Promise<string | null> {
  return readThroughHandle(root, relative, false);
}

/**
 * Read one of the DAEMON's OWN files back: link-free, single-named, its own inode — in its own
 * directories (every component below the root's first level the daemon's: PRIVATE_CHAIN_OWNED_FROM).
 */
export async function readFilePrivate(root: string, relative: string, ownerSeam?: OwnerSeam): Promise<string | null> {
  return readThroughHandle(root, relative, true, ownerSeam);
}

/**
 * REMOVE one of the DAEMON's OWN files — the module's ONE `unlink(2)`. A path-based `rm` follows
 * every link on the way to its last component: a turn that renames `.builder` away and plants
 * `.builder -> <any directory the daemon can write>` aimed the cleanup of a fixed name
 * (`.builder/mcp.json`, `.builder/opencode-brief.md`) at that directory. So the chain is walked
 * `O_NOFOLLOW` and, from `PRIVATE_CHAIN_OWNED_FROM`, must be the daemon's inode (the readers'
 * rule): a planted or re-created `.builder` is REFUSED (`PlantedSymlinkError` /
 * `ForeignOwnerError`), and nothing is removed. The last component is unlinked, which never
 * follows it — a link standing there is removed as a link. Absent (any level) = nothing to do.
 * What remains is the module's one stated race (a name swapped between the walk and the call),
 * the same as every door here.
 */
export async function removeFilePrivate(root: string, relative: string, ownerSeam?: OwnerSeam): Promise<void> {
  const { target, segments } = segmentsUnder(root, relative);
  try {
    await assertRealChain(root, segments.slice(0, -1), PRIVATE_CHAIN_OWNED_FROM, ownerSeam);
    await unlink(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

/**
 * List a directory inside a tree the agent can write, with every component of the chain —
 * the directory itself included — proved to be a real directory and not a link.
 *
 * `null` when it is not there. The listing itself is by path after the proof, because node
 * exposes no descriptor-relative `readdir`; what that costs is a race on the NAMES in a
 * directory this daemon created, never a read through a link, because every file those names
 * lead to is opened through the doors above.
 */
export async function readdirShared(root: string, relative: string): Promise<string[] | null> {
  const { target, segments } = segmentsUnder(root, relative);
  try {
    await assertRealChain(root, segments);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return readdir(target);
}

/**
 * The path of `absolute` RELATIVE to a trusted root, refused when it is not under it.
 *
 * The writers take (trusted root, untrusted relative) because that is the only shape in
 * which a chain can be walked. A caller that holds an absolute workspace path — the drivers
 * do, it is what the agent process is given — converts it here rather than by string
 * arithmetic of its own, and a workspace that is not under the root is a bug loud at the
 * first write instead of a write outside the tree.
 */
export function relativeUnderRoot(root: string, absolute: string): string {
  const rel = relativePath(resolve(root), resolve(absolute));
  if (rel.length === 0 || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`shared_tree: '${absolute}' is not inside '${root}'`);
  }
  return rel;
}

/**
 * Re-state the shared modes over a whole tree.
 *
 * For the paths this daemon does not write itself — a template copied with `cp`, a
 * repository created by `git init` — where following every individual write would mean
 * teaching another program this module's rules. `NOT_WALKED` names are skipped entirely,
 * and so is every symlink: the mode is set on a descriptor opened `O_NOFOLLOW`, so a link
 * swapped in between the `readdir` and the `chmod` is refused rather than followed.
 */
export async function applySharedModes(root: string): Promise<void> {
  await chmodHandle(root, FS.O_RDONLY | FS.O_DIRECTORY, SHARED_DIR_MODE);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (NOT_WALKED.includes(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      await applySharedModes(path);
    } else if (entry.isFile()) {
      // O_NONBLOCK: `isFile()` came from the readdir's lstat, and a fifo swapped in after
      // it would otherwise park this open until someone opened the other end.
      await chmodHandle(path, FS.O_RDONLY | FS.O_NONBLOCK, SHARED_FILE_MODE);
    }
  }
}
