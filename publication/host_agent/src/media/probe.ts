/**
 * media.probe — WHAT THE PUBLICATION HOST'S MEDIA ROOT IS, measured on every call (spec §6).
 *
 * A rule hash proves the rules are INSTALLED (§7); this proves the tree they gate is there
 * and shaped as declared. Five measurements, in dependency order:
 *
 * - present: MEDIA_ROOT is a directory. Absent ⇒ nothing else is probed: every later answer
 *   would describe the empty mountpoint, not the media.
 * - read_only: MEASURED BY WRITING, never inferred from mount flags or modes. An exclusive
 *   create (`wx` = O_CREAT|O_EXCL: never clobbers, never follows a planted symlink) of a
 *   uniquely named file. Refused with EROFS/EACCES/EPERM ⇒ true (the agent cannot write
 *   here — the property that matters, whatever the reason). Succeeded ⇒ false, and the file
 *   is unlinked at once; a failed unlink is itself a problem naming the path, so a probe
 *   never leaves a file silently. Any other errno ⇒ null, explained.
 * - pub_readable / pub_markers: `.publication/pub/` (engineering/MEDIA_PROTECTION.md: one
 *   flat file per published record) can be listed, and how many regular files it holds. An
 *   ABSENT pub/ is zero markers in every mode, never a problem: nothing is published yet. pub/
 *   has ONE writer, which makes it with the first marker — the agent in copy mode (copy.ts), the
 *   work system's diffusion in shared mode (media_index.ts; the agent cannot: the export is
 *   read-only to it) — so before the first publication it is not there, and a 404 for every
 *   file is the right answer. Any OTHER errno (EACCES: it exists and the agent cannot list it)
 *   stays a problem. ENOENT is only believed below a root that IS a directory (`present`).
 * - publication_dir / own_filesystem (review febefad040 F3): "zero markers" is what a host
 *   nothing was published to answers — and exactly what an UNMOUNTED shared export answers, whose
 *   mountpoint directory stays there, empty (and what a wrong MEDIA_ROOT answers). The agent
 *   cannot tell the two apart: only the work system knows whether it has published. So the probe
 *   reports the two facts the work system needs to say which it is, and judges neither:
 *   `publication_dir` — `.publication/` itself is a directory (the work system's store is there
 *   from its first login, long before the first marker); `own_filesystem` — the root is on
 *   another device than its parent directory (st_dev), i.e. a filesystem is mounted there. st_dev
 *   and not the mount table: the agent's unit runs in its own mount namespace, where systemd
 *   binds the paths it grants — the root is a "mount point" there whether or not anything is
 *   mounted on the host, but a bind keeps the device of what it binds. The panel
 *   (host_status.ts) compares with the work system's own store.
 * - web_traversable / web_account: pub_readable is measured AS THE AGENT, so it cannot see what
 *   the web server sees. The rules stat `.publication/pub/<key>` as the web server's account: it
 *   must SEARCH every directory from `/` down to `.publication/pub` (the deepest that exists), or
 *   every media file 404s. The agent cannot switch identity, but every fact the kernel decides by
 *   is readable to it — each level's owner, group and mode, its access list (getfacl, through the
 *   exec door), and the account's uid and groups — so the kernel's answer is COMPUTED
 *   (web_access.ts), the same question `provision init` asks as that account (C10, all VMs: the
 *   old o+x-only reading stayed false/UNKNOWN after the setfacl lines init printed, and with the
 *   web account in the directory's group). false names the first level it cannot pass, why, and
 *   the grant; null only when a fact cannot be read (the account not in /etc/passwd, an access
 *   list unread), said. No getfacl on the host: no `acl` package, so no access list was set with
 *   setfacl — the bits are judged for the account (owner / group / others), and the line says so.
 *
 * Expectation by mode: `shared` (§5.1) must be read-only — a writable export lets the
 * publication host rewrite the work host's media; `copy` (§5.2) must be writable — the agent
 * is its only writer; `none` probes nothing.
 *
 * Never throws for a filesystem state: every finding is a `problems[]` sentence, so `status`
 * embeds the probe and still answers. The fs is injected (ProbeFs) because the read-only
 * branch cannot be produced honestly by a suite that may run as root.
 */

import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, opendir, readFile, realpath, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { config } from '../config';
import { exec } from '../exec';
import { shellWord } from '../provision/init/item_rules';
import { fsTypeOf, isNetworkFs, parseMountinfo } from '../provision/init/parse/mounts';
import type { MountRow } from '../provision/init/types';
import { createFileExact, PRIVATE_FILE_MODE } from './fs_modes';
import { type AccessList, type FileFacts, identityOf, mediaChain, parseAccessLists, permits, SEARCH, type WebIdentity, webAccountFor, whyRefused } from './web_access';

export interface MediaProbe {
  mode: 'shared' | 'copy' | 'none';
  root: string | null;
  present: boolean;
  read_only: boolean | null;
  pub_readable: boolean | null;
  pub_markers: number | null;
  /** The web server's account passes every level `/` → `.publication/pub` (deepest existing); null when unmeasured. */
  web_traversable: boolean | null;
  /** The account web_traversable was judged for (www-data, apache, nginx); null when not judged. */
  web_account: string | null;
  /** `<root>/.publication` is a directory; null when unmeasured (mode none, root absent, or it cannot be inspected). */
  publication_dir: boolean | null;
  /** The root is on another device than its parent directory: a filesystem is mounted there. null when unmeasured. */
  own_filesystem: boolean | null;
  problems: string[];
}

export type MediaMode = MediaProbe['mode'];

export interface ProbeTarget {
  mode: MediaMode;
  root: string | null;
}

/** The filesystem questions the probe asks — nothing else is reachable through it. */
export interface ProbeFs {
  /** true for a directory; false for ENOENT/ENOTDIR/not-a-directory; throws on any other errno. */
  isDirectory(path: string): Promise<boolean>;
  /** O_CREAT|O_EXCL create, closed at once. Rejects with the errno on failure. */
  createExclusive(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  /** Regular files directly inside `dir` (subdirectories are not markers). */
  countFiles(dir: string): Promise<number>;
  /** owner, group and st_mode of `path` (stat: the web server follows links too); null for ENOENT/ENOTDIR. */
  statOf(path: string): Promise<FileFacts | null>;
  /** The real path of `path`. */
  realpath(path: string): Promise<string>;
  /** The web server's account (group database files); `unknown` says why it cannot be judged. */
  webIdentity(): Promise<WebIdentity | { readonly unknown: string; readonly account: string | null }>;
  /** The access lists of `paths` (getfacl); null: getfacl is not installed. A path missing from the map was not read. */
  accessLists(paths: readonly string[]): Promise<ReadonlyMap<string, AccessList> | null>;
  /** st_dev of `path` (stat); null for ENOENT/ENOTDIR. */
  deviceOf(path: string): Promise<number | null>;
  /** The agent's mount table (/proc/self/mountinfo: a bind keeps the type of what it binds); null when it cannot be read. */
  mounts(): Promise<readonly MountRow[] | null>;
}

export const PROBE_FILE_PREFIX = '.dedalo_host_agent_probe.';
export const PUBLICATION_DIR = '.publication';
export const PUB_DIR = join(PUBLICATION_DIR, 'pub');
/** The errnos that mean "the agent cannot create a file here". */
export const READ_ONLY_CODES: readonly string[] = Object.freeze(['EROFS', 'EACCES', 'EPERM']);

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown error';
}

/** Reads a system file as text (the group database, os-release, mountinfo). */
export type ReadText = (path: string) => Promise<string>;

/** The web server's account from the system files <read> returns, judged for <server> (see the header). */
export async function systemWebIdentity(
  read: ReadText,
  server: 'apache' | 'nginx',
  backendAccount?: string,
): ReturnType<ProbeFs['webIdentity']> {
  // A media backend (config.ts MEDIA_WEB_ACCOUNT): the work instance's own backend reads the
  // media, never the host web server's account (which is in no instance group — E4).
  const account = backendAccount ?? webAccountFor(await read('/etc/os-release'), server);
  const identity = identityOf(account, await read('/etc/passwd'), await read('/etc/group'));
  return identity ?? { unknown: `the web server's account ${account} is not in /etc/passwd (an account from another directory service cannot be judged here)`, account };
}

/**
 * The real ProbeFs, its system files read through <read> (tests hand it recorded files; production
 * reads the host's). getfacl goes through the exec door (exec(): setExecForTests in tests).
 */
/**
 * RCZ-183 (RCY-257's class, agent side): every /v1/status counts pub/ — and Bun's opendir is NOT
 * incremental (its first read lists the WHOLE directory), so a ~1M-marker store cost a multi-second
 * full read per engine poll (every 5 s during a push). The count is cached per directory and reused
 *   - while pub/ itself is unchanged (dev, ino, mtime and ctime in ns: an entry added, removed or
 *     renamed changes them) — but only a SETTLED count: one taken more than PUB_COUNT_RACY_MS after
 *     the directory's last change. On a coarse-clock kernel a write in the same tick as the count
 *     leaves mtime/ctime equal, so a racy count is never trusted on its identity alone (git's
 *     racy-index rule) and the next status recounts;
 *   - or, for a LARGE store (PUB_COUNT_REUSE_MIN entries and up), for PUB_COUNT_MAX_AGE_MS after it
 *     was taken even if it changed — the SAME store only (dev:ino equal: a replaced or remounted
 *     store is recounted at once). A status then reports a count at most that old, never a recount
 *     per poll while a push marks records. A small store is recounted on any change (cheap, and its
 *     zero is what host_status judges an empty store by).
 */
export const PUB_COUNT_MAX_AGE_MS = 60_000;
export const PUB_COUNT_REUSE_MIN = 10_000;
export const PUB_COUNT_RACY_MS = 2_000;

/** One look at pub/: its node (dev:ino), its full identity, and when it last changed (ms). */
export interface PubDirLook {
  node: string;
  identity: string;
  changedMs: number;
}
/** A count held for one directory, as taken. */
export interface PubCountHeld {
  dir: string;
  node: string;
  identity: string;
  changedMs: number;
  count: number;
  at: number;
}

/** May the held count answer for <dir> as it looks now? (Pure: the cache's whole rule.) */
export function reusablePubCount(held: PubCountHeld | null, dir: string, look: PubDirLook, now: number): boolean {
  if (held === null || held.dir !== dir) return false;
  const settled = held.at - held.changedMs > PUB_COUNT_RACY_MS;
  if (held.identity === look.identity && settled) return true;
  const fresh = now - held.at < PUB_COUNT_MAX_AGE_MS;
  return fresh && held.count >= PUB_COUNT_REUSE_MIN && held.node === look.node;
}

let pubCount: PubCountHeld | null = null;
let pubCountReads = 0;
export function pubCountReadsForTests(): number {
  return pubCountReads;
}

async function lookAtDir(dir: string): Promise<PubDirLook> {
  const st = await stat(dir, { bigint: true });
  const changedNs = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;
  return {
    node: `${st.dev}:${st.ino}`,
    identity: `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}`,
    changedMs: Number(changedNs / 1_000_000n),
  };
}

async function countFilesCached(dir: string, now: number = Date.now()): Promise<number> {
  const look = await lookAtDir(dir); // ENOENT propagates: probeMedia's absent-pub/ branch
  if (reusablePubCount(pubCount, dir, look, now)) {
    // A reused count never hides a lost read grant: pub/ must still be listable by the agent, or
    // the EACCES reaches probeMedia exactly as a full read's would (pub_readable false).
    await access(dir, fsConstants.R_OK | fsConstants.X_OK);
    return (pubCount as PubCountHeld).count;
  }
  let count = 0;
  pubCountReads += 1;
  for await (const entry of await opendir(dir)) {
    if (entry.isFile()) count++;
  }
  pubCount = { dir, ...look, count, at: now };
  return count;
}

export function createNodeProbeFs(read: ReadText): ProbeFs {
  return {
  async isDirectory(path) {
    try {
      return (await stat(path)).isDirectory();
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      throw error;
    }
  },
  async createExclusive(path) {
    await (await createFileExact(path, PRIVATE_FILE_MODE)).close();
  },
  async remove(path) {
    await unlink(path);
  },
  countFiles: dir => countFilesCached(dir),
  async statOf(path) {
    try {
      const facts = await stat(path);
      return { uid: facts.uid, gid: facts.gid, mode: facts.mode };
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw error;
    }
  },
  realpath: path => realpath(path),
  webIdentity: () => systemWebIdentity(read, config.WEB_SERVER, config.MEDIA_WEB_ACCOUNT),
  async accessLists(paths) {
    const result = await exec().mediaAccessLists(paths);
    return result === null ? null : parseAccessLists(result.stdout);
  },
  async deviceOf(path) {
    try {
      return (await stat(path)).dev;
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw error;
    }
  },
  async mounts() {
    try {
      return parseMountinfo(await read('/proc/self/mountinfo'));
    } catch {
      return null;
    }
  },
  };
}

export const nodeProbeFs: ProbeFs = createNodeProbeFs(path => readFile(path, 'utf8'));

async function probeReadOnly(root: string, fs: ProbeFs, problems: string[]): Promise<boolean | null> {
  const probePath = join(root, `${PROBE_FILE_PREFIX}${process.pid}.${randomBytes(8).toString('hex')}`);
  try {
    await fs.createExclusive(probePath);
  } catch (error) {
    const code = errorCode(error);
    if (READ_ONLY_CODES.includes(code)) return true;
    problems.push(`write probe in ${root} failed with ${code}: read-only state unknown`);
    return null;
  }
  try {
    await fs.remove(probePath);
  } catch (error) {
    problems.push(
      `write probe ${probePath} was created but could not be removed (${errorCode(error)}): delete it by hand`,
    );
  }
  return false;
}

/** The panel's cap on one problem line (src/core/area_maintenance/widgets/publication_hosts.ts PROBE_TEXT_MAX). */
export const PROBLEM_LINE_MAX = 300;

/**
 * The command that opens <path> to <account>, as ONE pasteable line (review6 #4: a raw path with a
 * space or a shell sign ran setfacl on other words); null when the path holds a control character
 * (no quoting makes that safe to print).
 */
function grantCommand(account: string, path: string, listsRead: boolean): string | null {
  const word = shellWord(path);
  if (word === null) return null;
  // setfacl ships with getfacl (the acl package): where getfacl is missing, so is setfacl (review2 #7)
  const install = listsRead ? '' : 'apt install acl (or dnf install acl), then ';
  return `as root: ${install}setfacl -m u:${account}:x ${word}`;
}

/**
 * What stands where the web server's account stops: the problem line. The panel cuts a line at
 * PROBLEM_LINE_MAX characters, so the COMMAND comes first, whole (review4 #3: last, it was cut off
 * mid-path); only the explanation after it can be lost to a long path.
 */
function refusedLine(who: WebIdentity, path: string, facts: FileFacts, list: AccessList | null, listsRead: boolean): string {
  const judged = listsRead ? '' : '; no getfacl: mode bits only';
  const why = `the web server's account ${who.account} cannot pass it (${whyRefused(who, facts, list)}${judged}), so every media file answers 404`;
  const command = grantCommand(who.account, path, listsRead);
  if (command === null) return `${JSON.stringify(path)}: ${why}; its name holds a control character, so no command is printed — grant u:${who.account}:x on it with setfacl`;
  return `${command} — ${why}`;
}

/**
 * A level on a network or FUSE filesystem (review2 #3): ITS SERVER decides who passes (NFS: the
 * ACCESS call, idmapping, NFSv4 access lists getfacl cannot show; sshfs: the remote side), never
 * this host's view of the owner, mode and access list — so the agent does not compute it.
 */
function networkFsLine(account: string, path: string, fsType: string): string {
  return (
    `${path} is on a ${fsType} mount: its server decides whether the web server's account ${account} passes, not this host's ` +
    'permissions — not judged here; Probe public gate proves it through the web server'
  );
}

/** The web server's account through every level `/` → `.publication/pub` (see the header). */
async function probeWebAccess(root: string, fs: ProbeFs, problems: string[]): Promise<{ web_traversable: boolean | null; web_account: string | null }> {
  try {
    const who = await fs.webIdentity();
    if ('unknown' in who) {
      problems.push(who.unknown);
      return { web_traversable: null, web_account: who.account };
    }
    const levels: { path: string; facts: FileFacts }[] = [];
    for (const path of mediaChain(await fs.realpath(root))) {
      const facts = await fs.statOf(path);
      if (facts === null) break;
      levels.push({ path, facts });
    }
    const lists = await fs.accessLists(levels.map(level => level.path));
    const mounts = await fs.mounts();
    if (mounts === null) {
      problems.push(`the mount table could not be read: whether the web server's account ${who.account} reaches ${root} is not known`);
      return { web_traversable: null, web_account: who.account };
    }
    for (const { path, facts } of levels) {
      const fsType = fsTypeOf(path, mounts);
      if (fsType !== null && isNetworkFs(fsType)) {
        problems.push(networkFsLine(who.account, path, fsType));
        return { web_traversable: null, web_account: who.account };
      }
      const list = lists === null ? null : lists.get(path);
      if (list === undefined) {
        problems.push(`the access list of ${path} could not be read: whether the web server's account ${who.account} passes it is not known`);
        return { web_traversable: null, web_account: who.account };
      }
      if (!permits(who, facts, list, SEARCH)) {
        problems.push(refusedLine(who, path, facts, list, lists !== null));
        return { web_traversable: false, web_account: who.account };
      }
    }
    return { web_traversable: true, web_account: who.account };
  } catch (error) {
    problems.push(`whether the web server reaches ${root} cannot be measured (${errorCode(error)})`);
    return { web_traversable: null, web_account: null };
  }
}

/** `.publication/` is a directory below a root that is one; null when it cannot be inspected (said). */
async function probePublicationDir(root: string, fs: ProbeFs, problems: string[]): Promise<boolean | null> {
  const dir = join(root, PUBLICATION_DIR);
  try {
    return await fs.isDirectory(dir);
  } catch (error) {
    problems.push(`${dir} cannot be inspected (${errorCode(error)})`);
    return null;
  }
}

/** The root is on another device than its parent (see the header); null when either cannot be read — never a problem line: a fact for the panel. */
async function probeOwnFilesystem(root: string, fs: ProbeFs): Promise<boolean | null> {
  try {
    const [own, parent] = [await fs.deviceOf(root), await fs.deviceOf(dirname(root))];
    return own === null || parent === null ? null : own !== parent;
  } catch {
    return null;
  }
}

export async function probeMediaTarget(target: ProbeTarget, fs: ProbeFs): Promise<MediaProbe> {
  const problems: string[] = [];
  const unmeasured = { read_only: null, pub_readable: null, pub_markers: null, web_traversable: null, web_account: null, publication_dir: null, own_filesystem: null } as const;

  if (target.mode === 'none') {
    return { mode: 'none', root: null, present: false, ...unmeasured, problems };
  }
  const root = target.root;
  if (root === null) {
    problems.push(`MEDIA_MODE=${target.mode} declares a media root but MEDIA_ROOT is not set: nothing can be probed`);
    return { mode: target.mode, root: null, present: false, ...unmeasured, problems };
  }

  let present = false;
  try {
    present = await fs.isDirectory(root);
    if (!present) {
      const why = target.mode === 'shared' ? 'the read-only mount is missing' : 'the copy target was never created';
      problems.push(`media root ${root} is not a directory: ${why}`);
    }
  } catch (error) {
    problems.push(`media root ${root} cannot be inspected (${errorCode(error)})`);
  }
  if (!present) {
    return { mode: target.mode, root, present: false, ...unmeasured, problems };
  }

  const read_only = await probeReadOnly(root, fs, problems);
  if (target.mode === 'shared' && read_only === false) {
    problems.push(`media root ${root} is WRITABLE by the agent: shared mode requires a read-only mount (spec §5.1)`);
  }
  if (target.mode === 'copy' && read_only === true) {
    problems.push(`media root ${root} is read-only: copy mode needs the agent to write it (spec §5.2)`);
  }

  const pubDir = join(root, PUB_DIR);
  let pub_readable = false;
  let pub_markers: number | null = null;
  try {
    pub_markers = await fs.countFiles(pubDir);
    pub_readable = true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      // pub/ is made by its one writer with the first marker (see the header): absent = nothing
      // published yet, in every mode. Measured as a problem twice: RHEL 10.2 drill (a freshly paired
      // copy host), then C7 2026-11-30 on all four OS (a fresh shared host: the panel said BLOCKED
      // and "run init again", and init said everything was right).
      pub_readable = true;
      pub_markers = 0;
    } else {
      problems.push(
        `${pubDir} cannot be listed (${errorCode(error)}): the generated rules answer 404 for every media file`,
      );
    }
  }

  const { web_traversable, web_account } = await probeWebAccess(root, fs, problems);
  const publication_dir = await probePublicationDir(root, fs, problems);
  const own_filesystem = await probeOwnFilesystem(root, fs);
  return { mode: target.mode, root, present: true, read_only, pub_readable, pub_markers, web_traversable, web_account, publication_dir, own_filesystem, problems };
}

/** The configured media root, probed with the real filesystem. No route passes a path. */
export async function probeMedia(): Promise<MediaProbe> {
  return probeMediaTarget({ mode: config.MEDIA_MODE, root: config.MEDIA_ROOT ?? null }, nodeProbeFs);
}
