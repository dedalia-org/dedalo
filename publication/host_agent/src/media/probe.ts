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
 * - web_traversable: pub_readable is measured AS THE AGENT, so it cannot see what the web
 *   server sees. The rules stat `.publication/pub/<key>` as the web user, who is not the
 *   agent and not in its group: every level root → `.publication` → `pub` (down to the deepest
 *   that exists) needs the search bit for OTHERS (o+x), or every media file 404s (T0-6: dirs
 *   minted 0750 under the unit's UMask=0027). false names the FIRST dark level — a fault in
 *   copy mode (the agent owns those levels); ADVISORY in shared mode (the web user may reach
 *   the work host's export as its owner, through its group or through an access list — none of
 *   which these bits show). A mode-bit check, not an identity switch — the agent is an
 *   unprivileged, sandboxed account: ACLs and SELinux labels are not measured here. Who CAN
 *   tell: `provision init` (root: it asks the kernel as the web server's account), and the web
 *   server itself — the work system's panel turns the advisory `false` into OK once its public
 *   gate probe fetched a published file (host_status.ts provenByPublicGate).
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
import { opendir, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { config } from '../config';
import { PRIVATE_FILE_MODE, createFileExact } from './fs_modes';

export interface MediaProbe {
  mode: 'shared' | 'copy' | 'none';
  root: string | null;
  present: boolean;
  read_only: boolean | null;
  pub_readable: boolean | null;
  pub_markers: number | null;
  /** Every level root → `.publication/pub` (deepest existing) has o+x; null when unmeasured. */
  web_traversable: boolean | null;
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

/** The six filesystem questions the probe asks — nothing else is reachable through it. */
export interface ProbeFs {
  /** true for a directory; false for ENOENT/ENOTDIR/not-a-directory; throws on any other errno. */
  isDirectory(path: string): Promise<boolean>;
  /** O_CREAT|O_EXCL create, closed at once. Rejects with the errno on failure. */
  createExclusive(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  /** Regular files directly inside `dir` (subdirectories are not markers). */
  countFiles(dir: string): Promise<number>;
  /** st_mode of `path` (stat: the web server follows links too); null for ENOENT/ENOTDIR. */
  modeOf(path: string): Promise<number | null>;
  /** st_dev of `path` (stat); null for ENOENT/ENOTDIR. */
  deviceOf(path: string): Promise<number | null>;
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

export const nodeProbeFs: ProbeFs = {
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
  async countFiles(dir) {
    let count = 0;
    for await (const entry of await opendir(dir)) {
      if (entry.isFile()) count++;
    }
    return count;
  },
  async modeOf(path) {
    try {
      return (await stat(path)).mode;
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw error;
    }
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
};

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

/** The first level root → `.publication` → `pub` without o+x; null when all (that exist) have it. */
async function firstDarkLevel(root: string, fs: ProbeFs): Promise<{ path: string; mode: number } | null> {
  for (const path of [root, join(root, '.publication'), join(root, PUB_DIR)]) {
    const mode = await fs.modeOf(path);
    if (mode === null) return null;
    if ((mode & 0o001) === 0) return { path, mode };
  }
  return null;
}

/**
 * Copy mode: the agent owns these levels and the web user is "others" — a dark level is a
 * fault. Shared mode: the export is the work host's and the web user may reach it as its
 * owner or group, which mode bits for others cannot tell — the line is ADVISORY.
 */
function darkLevelProblem(mode: MediaMode, path: string, bits: number): string {
  const head = `${path} has no search bit for others (mode ${(bits & 0o777).toString(8)})`;
  if (mode === 'copy') {
    return `${head}: the web server cannot stat the markers below it and the generated rules answer 404 for every media file`;
  }
  // C8 S1 F1: the old line named "owner or group" only, and went on saying so after the operator
  // had run the setfacl lines init printed — an access list is the third way in, and none of the
  // three shows in the bits this unprivileged agent can read. It says who CAN tell. Kept short:
  // the panel shows 300 characters of a problem line.
  return (
    `${head} (advisory: this agent cannot see an access list or a group that lets the web server in; ` +
    `'provision init' checks it as the web server's account): if it cannot pass, every media file answers 404`
  );
}

async function probeTraversable(target: ProbeTarget & { root: string }, fs: ProbeFs, problems: string[]): Promise<boolean | null> {
  const root = target.root;
  try {
    const dark = await firstDarkLevel(root, fs);
    if (dark === null) return true;
    problems.push(darkLevelProblem(target.mode, dark.path, dark.mode));
    return false;
  } catch (error) {
    problems.push(`web traversability of ${root} cannot be measured (${errorCode(error)})`);
    return null;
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
  const unmeasured = { read_only: null, pub_readable: null, pub_markers: null, web_traversable: null, publication_dir: null, own_filesystem: null } as const;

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

  const web_traversable = await probeTraversable({ mode: target.mode, root }, fs, problems);
  const publication_dir = await probePublicationDir(root, fs, problems);
  const own_filesystem = await probeOwnFilesystem(root, fs);
  return { mode: target.mode, root, present: true, read_only, pub_readable, pub_markers, web_traversable, publication_dir, own_filesystem, problems };
}

/** The configured media root, probed with the real filesystem. No route passes a path. */
export async function probeMedia(): Promise<MediaProbe> {
  return probeMediaTarget({ mode: config.MEDIA_MODE, root: config.MEDIA_ROOT ?? null }, nodeProbeFs);
}
