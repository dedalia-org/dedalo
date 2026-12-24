/**
 * APPLY — dumb: runs the plan's actions in order through one injected io, halts on the
 * first failure, and reports every action as done / failed / skipped. It decides nothing:
 * drift, ownership and ordering are plan.ts's. Writes are atomic (temp holding EVERY byte —
 * writeAllSync continues a short write — → chown → chmod → optional validator → rename), so a
 * failed write never leaves a half file in place.
 *
 * Also the host's two real doors: `hostIo()` and `observeHost()`. Mirrors
 * publication/site_builder/src/provision/apply.ts (ProvisionIo, apply, hostIo, observeHost)
 * minus links, archives and removal. Every child process goes through src/exec.ts.
 *
 * ROOT NEVER FOLLOWS A LINK IT DID NOT CREATE. Some managed paths sit inside directories the
 * agent owns (releases/, staging/, links/ of an API's tree), so between
 * observeHost and apply the agent could swap one for a symlink. Every hostIo door therefore:
 *   1. re-verifies, at apply time, every ancestor below the trust root: a real directory
 *      (lstat, not a link), and — all but the immediate parent — root-owned and not
 *      group/world-writable (the layout keeps every managed path at most ONE agent-writable
 *      level below such a directory: instance/roots.ts STATE_TREE_OWNERSHIP). ONE exception, for
 *      the directory doors (mkdir, chown, chmod): an untrusted GRANDPARENT under a root parent,
 *      which is then pinned by descriptor and inode and the entry used by name (pinnedParentOf —
 *      the site's web log directory under Ubuntu's root:syslog 0775 /var/log). The pinned parent
 *      must be the one the action EXPECTS (PinExpectation: owner, group, mode and the observed
 *      dev + ino) and on its own parent's device (withPinnedDir);
 *   2. operates on a FILE DESCRIPTOR opened O_NOFOLLOW (O_DIRECTORY for directories,
 *      O_NONBLOCK against FIFOs): fstat confirms a directory or a single-link regular file
 *      (a hard link to another file is refused), then fchown/fchmod on that fd;
 *   3. mkdir re-opens what it created and refuses it unless this process owns it;
 *   4. creates temp files O_CREAT|O_EXCL|O_NOFOLLOW and writes them through their fd.
 * rename(2) replaces the entry, never a link's target. `appendOnly` re-checks the same way
 * (ancestry + an O_NOFOLLOW single-link regular file) before the closed `chattr +a` runs.
 *
 * THE WEB SERVER AND PHP-FPM (spec §5.9). A write with a `web`/`fpm` validator is installed
 * AFTER the rename under the host web lock (installValidatedPostRename): back up, rename, the
 * server's own configtest; on failure the previous bytes come back and configtest runs again
 * (both exits reported). The rollback stays beside the file until its reload succeeded. Every
 * configtest op holds the host web lock through the reload that follows it; after the reload the
 * unit is POLLED for RELOAD_POLL (an AVC or a bad module kills the master at reload, after a
 * passing configtest run as unconfined root): inactive → restore, configtest, restart, confirm
 * active, `rolled_back{reload}` — for the web server and FPM alike.
 *
 * SELINUX (spec S9, §5.9): one `semanage import` from a root 0600 provisioner temp, then the
 * registration history; restorecon, then the same as a dry run that must find nothing pending. The
 * policy module (selinux_module.ts): `semodule -X 400 -i` of the stamped source, then extracted again
 * and held equal to it; its removal `semodule -X 400 -r`, then its source through the remove door.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import {
  closeSync,
  constants as FS,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  lchownSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { ExecResult, FapolicydExec, ProvisionExec } from '../exec';
import { fapolicydExec, listedScratchInstances, provisionExec, SELINUX_IMPORT_TEMP_NAME } from '../exec';
import { probeAppendOnly } from '../instance/roots';
import { HOST_MAP_BINDINGS_FILE, HOST_MAP_FILE, HOST_MAP_RESULT_FILE, withoutBindings } from '../rules/host_map';
import { MAX_RULES_BYTES } from '../rules/rules_apply_main';
import { RELOAD_ACTIVE_POLL } from '../rules/txn';
import { writeAllSync } from '../write_all';
import type { AccountGroups } from './access';
import type { RuntimeLinkFacts, RuntimeRootEntry, RuntimeTreeEntry } from './agent_runtime';
import { AGENT_RUNTIME_BUN, AGENT_RUNTIME_BUNFIG, AGENT_RUNTIME_VERSION_FILE, digestOfFileHashes, PROVISION_TEMP_SUFFIX, runtimeFileSet, runtimeLinkVerdict } from './agent_runtime';
import { AUDIT_ROTATOR_BUN, AUDIT_ROTATOR_FILES, AUDIT_ROTATOR_VERSION_FILE } from './audit_rotator';
import { RETIRED_SUFFIX } from './exec_contract';
import { instanceRuntimeDirs } from './fapolicyd_instance';
import { flockIo } from './flock';
import { IDENTITIES_FILE, MAP_RENDERER_FILES, MAP_RENDERER_VERSION_FILE, rendererDigest } from './host_map_renderer';
import { isNetworkFs, mountOf, parseMountinfo } from './init/parse/mounts';
import { equivalenceFiles, parseGetenforce, parseGetsebool, parseRestoreconDryRun, parseSelinuxConfig, parseSemanageFcontextLocal, parseSemanagePorts, parseSemoduleList, readEquivalences, singlePorts, tcpPortTypes } from './init/parse/selinux';
import { parseSystemdVersion } from './init/parse/systemd';
import type { AgentLayout } from './layout';
import { APACHE_DUMP_CANDIDATES, FAPOLICYD_GROUP, MODES, PUBHOST_GROUP } from './layout';
import type { LockHandle, LockIo } from './lock';
import { acquireHostLockSync } from './lock';
import type {
  Action,
  AgentTree,
  ContributionFacts,
  EntryType,
  FapolicydRulesLoadAction,
  FapolicydUpdateAction,
  HostLockRef,
  HostState,
  MapUnbindAction,
  PathFacts,
  PinExpectation,
  RemoveAction,
  RemoveTreeAction,
  RestoreEntry,
  RootCopyObserved,
  RuntimeInstallAction,
  SelinuxObserved,
  SiblingFacts,
  UnitFacts,
  WriteAction,
} from './plan';
import {
  AGENT_TREE_WALK_CAP,
  agentDevDependencyPaths,
  agentScratchPath,
  ancestorsBelow,
  describe,
  extraDirectories,
  fapolicydLoadedPath,
  formerLocks,
  hostDirTemp,
  hostLockFiles,
  managedUnitNames,
  mediaRulesPaths,
  PlanRefused,
  POLKIT_DAEMON_USER,
  RENDERERS,
  renderAll,
  ruleFacts,
  selinuxPaths,
  trustProblem,
  VALIDATED_BACKUP_SUFFIX,
  VALIDATED_CREATED_SUFFIX,
  v2EnvPath,
} from './plan';
import type { Renderer } from './render/types';
import { PENDING_FACTS } from './render/types';
import { webIncludePath } from './render/web_include';
import { RESTART_OWED_MODE, renderRestartOwed, restartOwedPath } from './restart_owed';
import { formerV2Unit, parseRecord, recordPath, recordWatch, unionRecordText } from './retire';
import { RULES_APPLIER_CONFIG_FILE, RULES_APPLIER_FILES, RULES_APPLIER_VERSION_FILE } from './rules_applier';
import { isHomeLayout, NO_EQUIVALENCES, restoreconTargets, SELINUX_BOOLEANS } from './selinux';
import type { SelinuxModuleObserved } from './selinux_module';
import { NO_MODULE, SELINUX_MODULE_NAME, SELINUX_MODULE_PRIORITY, selinuxModulePath } from './selinux_module';
import type { V2CurrentMoveAction, V2EnvMoveAction, V2MoveObserved, V2MovePaths, V2ReleaseMoveAction, V2TreeRetireAction } from './v2_move';
import { keepReason, observeV2Move, v2MovePaths } from './v2_move';
import { moveCurrent, moveEnv, moveRelease, V2_MOVE_READER } from './v2_move_io';
import { webReferencePresent } from './web_reference';

/** Suffix of the temp file a write goes through. `removeTemp` refuses anything else. */
export const TEMP_SUFFIX = PROVISION_TEMP_SUFFIX;

/**
 * The previous sudoers file while the new one is checked against the whole policy, and the previous
 * bytes of a web/fpm-validated file until its reload succeeded (plan.ts VALIDATED_BACKUP_SUFFIX).
 * Both this and TEMP_SUFFIX contain a '.', so sudo's #includedir skips them: neither is ever policy.
 */
export const BACKUP_SUFFIX = VALIDATED_BACKUP_SUFFIX;
/** The marker of a web/fpm-validated file this provisioner CREATED, until its reload succeeded. */
export const CREATED_SUFFIX = VALIDATED_CREATED_SUFFIX;

/** How long a reloaded unit must stay active (spec §5.9): polled every `intervalMs`, `count` times. */
/** The post-reload active poll: ONE window for the provisioner and the shared web-config transaction (../rules/txn.ts). */
export const RELOAD_POLL = RELOAD_ACTIVE_POLL;

export interface ProvisionIo {
  /**
   * One level; the plan guarantees the parent. Mode is re-asserted by chmod (umask). `pin`, on the
   * three directory doors: what the parent must be when only the grandparent is untrusted
   * (withPinnedDir); hostIo refuses such a path without one.
   */
  mkdir(path: string, mode: number, pin?: PinExpectation): void;
  /** Writes tempPath(path) — an unpredictable name (SEC7-063) — exclusively, once an interrupted run's are cleared; returns it. */
  writeTemp(path: string, body: string, mode: number): string;
  /**
   * `<dir>/<name>` in a new directory of its own beside `path` (0700, an unpredictable name made
   * exclusively): for a command that demands the file's name, which writeTemp's random one is not.
   * Returns the file; the caller removes its DIRECTORY (removeTemp).
   */
  writeTempNamedAs(path: string, name: string, body: string, mode: number): string;
  /** The entry itself, never a link target. */
  chown(path: string, uid: number, gid: number, pin?: PinExpectation): void;
  /** The entry itself, never a link target. */
  chmod(path: string, mode: number, pin?: PinExpectation): void;
  rename(from: string, to: string): void;
  removeTemp(path: string): void;
  /** A root record's text, never through a link; null = absent. Any other failure throws. */
  readRecord(path: string): string | null;
  /** Sets the append-only attribute on the file itself (the audit trail), never a link target. */
  appendOnly(path: string): void;
  /** base64url of `bytes` random bytes. Returned to the writer and nothing else. */
  randomToken(bytes: number): string;
  readonly exec: ProvisionExec;
  /**
   * The flock door (spec S12): the host web lock around every configtest+reload, the host lock
   * files. Production: ./flock.ts flockIo(). Absent = this io cannot take a lock: an action that
   * needs one FAILS naming it (never runs unlocked).
   */
  readonly lockIo?: LockIo;
  /** The reload poll's wait (production: Bun.sleepSync). */
  sleepSync?(ms: number): void;
  /**
   * Copies a root-owned regular file (never followed) to `dst` atomically (temp O_EXCL|O_NOFOLLOW →
   * fchown/fchmod → rename): every file of a root copy, its bun binary included. Absent = the copy's
   * install FAILS naming it. Returns the sha256 (hex) of the bytes it wrote: a copy must make its
   * digest from them before it is named (review round 3 #4).
   */
  installFile?(src: string, dst: string, mode: number, uid: number, gid: number): string;
  /**
   * Points the symbolic link `link` at `target` (a name beside it, never a path) by rename: a temp
   * link `<link>.dedalo-provision.tmp` made, chowned `uid:gid` (the link itself), renamed over `link`,
   * the directory fsynced — the one atomic switch of root's agent runtime copy (review finding 7).
   * Absent = this io cannot switch: the install FAILS naming it.
   */
  switchLink?(link: string, target: string, uid: number, gid: number): void;
  /**
   * fapolicyd's closed set (src/exec.ts fapolicydExec): the `fapolicyd-rules-load` and
   * `fapolicyd-update` ops. Absent = those ops FAIL naming it (the file changed; the daemon was not told).
   */
  readonly fapolicydExec?: FapolicydExec;
  /** The API v2 move's doors (v2_move.ts; v2_move_io.ts). Absent = those ops FAIL naming it. */
  readonly v2Move?: V2MoveDoors;
}

/** Bytes, never text: the environment holds the site's database credentials and is carried, not read. */
export interface V2MoveDoors {
  moveEnv(action: V2EnvMoveAction): void;
  moveRelease(action: V2ReleaseMoveAction): void;
  moveCurrent(action: V2CurrentMoveAction): void;
  observe(paths: V2MovePaths): V2MoveObserved;
}

export interface ActionOutcome {
  readonly action: Action;
  readonly status: 'done' | 'failed' | 'skipped';
  /** One line. Never content. */
  readonly detail: string;
}

export interface ApplyReport {
  readonly ok: boolean;
  readonly outcomes: readonly ActionOutcome[];
  readonly written: readonly string[];
  readonly failure: ActionOutcome | null;
}

/** The first non-blank line. Our own refusals keep every byte (they name paths); a child's output is capped. */
function firstLine(text: string, cap = Number.POSITIVE_INFINITY): string {
  return (text.split('\n').find(line => line.trim() !== '') ?? '').slice(0, cap);
}

const OUTPUT_LINE_CAP = 200;

/** temp → chown → chmod → rename: the one atomic write, for a writer outside the plan (tls.ts via cli.ts). */
export function writeAtomic(io: ProvisionIo, path: string, body: string, mode: number, uid: number, gid: number): void {
  const temp = io.writeTemp(path, body, mode);
  try {
    io.chown(temp, uid, gid);
    io.chmod(temp, mode);
    io.rename(temp, path);
  } catch (error) {
    io.removeTemp(temp);
    throw error;
  }
}

/**
 * THE SUDOERS INSTALL — still ONE write path (this file), with the second check a single-file
 * `visudo -cf` cannot make: `visudo -c` over the whole policy (a duplicate Cmnd_Alias in
 * another include is only visible there). A broken policy breaks sudo for EVERY user on the
 * host, so on that failure the previous file comes back by rename (its exact bytes, owner and
 * mode), or the new file is removed when there was none. The live path is briefly absent
 * between the two renames: the grant is missing for that instant, nothing else is.
 * The only removal door is removeTemp, so a file to delete is first renamed to the temp name.
 */
function installValidatedSudoers(action: WriteAction, temp: string, io: ProvisionIo): void {
  const backup = `${action.path}${BACKUP_SUFFIX}`;
  const hadPrevious = action.disposition === 'rewrite';
  if (hadPrevious) io.rename(action.path, backup);
  try {
    io.rename(temp, action.path);
  } catch (error) {
    if (hadPrevious) io.rename(backup, action.path);
    io.removeTemp(temp);
    throw error;
  }
  const policy = io.exec.visudoCheckPolicy();
  if (policy.code === 0) {
    if (hadPrevious) {
      io.rename(backup, temp);
      io.removeTemp(temp);
    }
    return;
  }
  if (hadPrevious) {
    io.rename(backup, action.path);
  } else {
    io.rename(action.path, temp);
    io.removeTemp(temp);
  }
  const said = firstLine(policy.stderr, OUTPUT_LINE_CAP) || firstLine(policy.stdout, OUTPUT_LINE_CAP) || 'no output';
  throw new Error(`visudo -c exited ${policy.code} with the new rule in place (${said}); the previous state was restored`);
}

/**
 * A fapolicyd command that failed, said with ITS words (C7 campaign, S4: a full trust database
 * was reported as "did not load within 20000 ms" — the daemon's own line named the cause).
 */
export function fapolicydFailure(command: string, result: ExecResult, consequence: string): string {
  const said = firstLine(result.stderr.trim() || result.stdout.trim(), 300);
  return `fapolicyd: ${command} exited ${result.code}${said === '' ? ' and said nothing' : `: ${said}`}; ${consequence}`;
}

/** The two fapolicyd ops (plan.ts): the rule load after our file was written, the trust update after the retired one went. */
const FAPOLICYD_OPS = {
  'fapolicyd-rules-load': {
    command: 'fagenrules --load',
    did: 'written',
    run: (exec: FapolicydExec) => exec.fapolicydRulesLoad(),
    left: (path: string) => `'${path}' is written but fapolicyd did not load it, so it still denies what the file allows — read why: fagenrules --check; journalctl -u fapolicyd; then re-run (the load is asked again until it succeeds)`,
  },
  'fapolicyd-update': {
    command: 'fapolicyd-cli --update',
    did: 'removed',
    run: (exec: FapolicydExec) => exec.fapolicydUpdate(),
    // True of what a re-run does (review febefad040 F1's sibling): the file is gone, so no later plan asks for this update.
    left: (path: string) => `'${path}' is removed; fapolicyd keeps its lines until it rereads its trust sources, and a re-run will not ask it to (the file is gone) — run: fapolicyd-cli --update (or restart fapolicyd)`,
  },
} as const;

function fapolicydOp(io: ProvisionIo, action: FapolicydRulesLoadAction | FapolicydUpdateAction): void {
  const op = FAPOLICYD_OPS[action.op];
  if (io.fapolicydExec === undefined) throw new Error(`apply: this io has no fapolicyd door — '${action.path}' was ${op.did} but fapolicyd was not told`);
  const result = op.run(io.fapolicydExec);
  if (result.code !== 0) throw new Error(fapolicydFailure(op.command, result, op.left(action.path)));
  // The load happened: only now is it recorded (plan.ts planRulesFile loads again without this).
  if (action.op === 'fapolicyd-rules-load') writeAtomic(io, action.record.path, action.record.body, 0o644, action.record.uid, action.record.gid);
}

function checked(label: string, result: ExecResult): void {
  if (result.code !== 0) {
    throw new Error(`${label} exited ${result.code}: ${firstLine(result.stderr, OUTPUT_LINE_CAP) || firstLine(result.stdout, OUTPUT_LINE_CAP) || '(no output)'}`);
  }
}

export function said(result: ExecResult): string {
  return firstLine(result.stderr, OUTPUT_LINE_CAP) || firstLine(result.stdout, OUTPUT_LINE_CAP) || 'no output';
}

/** The host web lock (spec S12 3), exclusive, through the io's flock door. Throws when the io has none. */
export function takeWebLock(io: ProvisionIo, ref: HostLockRef): LockHandle {
  if (io.lockIo === undefined) {
    throw new Error('apply: this io has no lock door — the host web lock cannot be taken, so nothing is configtested or reloaded');
  }
  return acquireHostLockSync('web', { dir: ref.dir, io: io.lockIo, uid: ref.uid, gid: ref.gid, create: true });
}

/** The configtest a validator or a reload rollback runs. */
export function configtest(io: ProvisionIo, target: { readonly kind: 'web'; readonly server: 'apache' | 'nginx'; readonly bin: string } | { readonly kind: 'fpm'; readonly bin: string }): ExecResult {
  return target.kind === 'web' ? io.exec.webConfigtest(target.bin, target.server) : io.exec.fpmConfigtest(target.bin);
}

/**
 * A root copy's leftover (plan.ts RemoveLeftoverAction). One that is itself a provisioner temp
 * (`x.dedalo-provision.tmp`, left by an install killed mid-file) is removed as one, never renamed.
 */
function removeLeftover(io: ProvisionIo, path: string): void {
  if (path.endsWith(TEMP_SUFFIX)) io.removeTemp(path);
  else removeThroughTemp(io, path);
}

/** The longest entry name a removal's temp name repeats: with tempPath's own parts it stays under NAME_MAX (255 bytes). */
const REMOVAL_NAME_CAP = 180;

/**
 * Removes an entry through the one removal door: renamed to a fresh provisioner temp name beside it,
 * then removeTemp. The entry may be a stranger's (the `contrib/` sweep), so nothing of it may fail the
 * removal, which would skip every later action of this and each next run (RDA-930): a name too long
 * to take the suffix is not repeated, and an entry its owner removed meanwhile is a removal done.
 */
export function removeThroughTemp(io: ProvisionIo, path: string): void {
  const name = basename(path);
  const temp = tempPath(join(dirname(path), Buffer.byteLength(name) > REMOVAL_NAME_CAP ? 'removed' : name));
  try {
    io.rename(path, temp);
  } catch (error) {
    if (errno(error) === 'ENOENT') return;
    throw error;
  }
  io.removeTemp(temp);
}

/**
 * THE POST-RENAME INSTALL (spec §5.9, twin of installValidatedSudoers) for a web/fpm-validated
 * file, under the host web lock: keep the previous bytes as `<path>.dedalo-provision.bak` (or mark
 * a create), rename the new file into place, run the server's configtest; on failure restore and
 * run configtest again, reporting both exits. The rollback stays until the reload succeeded. A rollback
 * that already stands (`action.unloaded`) is of the last state the server LOADED: it is kept, only the
 * file it never loaded is replaced, and a failure goes back to the loaded one (RDA-817).
 */
function installValidatedPostRename(action: WriteAction, temp: string, io: ProvisionIo): void {
  const validator = action.validator;
  if (!validator || validator.kind === 'sudoers' || action.lock === undefined) {
    io.removeTemp(temp);
    throw new Error(`apply: '${action.path}' has a ${action.validate} validator without its configtest or its lock`);
  }
  let lock: LockHandle;
  try {
    lock = takeWebLock(io, action.lock);
  } catch (error) {
    io.removeTemp(temp);
    throw error;
  }
  try {
    const backup = `${action.path}${BACKUP_SUFFIX}`;
    const marker = `${action.path}${CREATED_SUFFIX}`;
    const rollback = action.unloaded ?? action.disposition;
    if (action.unloaded === undefined) keepRollback(action, io, backup, marker);
    try {
      io.rename(temp, action.path);
    } catch (error) {
      if (action.unloaded === undefined) dropKept(action, io, backup, marker);
      io.removeTemp(temp);
      throw error;
    }
    const first = configtest(io, validator);
    if (first.code === 0) return;
    restoreValidated(io, { path: action.path, disposition: rollback });
    const again = configtest(io, validator);
    throw new Error(
      `${validator.bin} -t exited ${first.code} with the new ${action.label} in place (${said(first)}); the previous ` +
        `state was restored and ${validator.bin} -t then exited ${again.code}${again.code === 0 ? '' : ` (${said(again)})`}`,
    );
  } finally {
    lock.release();
  }
}

/** What a failure goes back to: the file the server runs, moved aside, or the mark that there was none. */
function keepRollback(action: WriteAction, io: ProvisionIo, backup: string, marker: string): void {
  if (action.disposition === 'rewrite') io.rename(action.path, backup);
  else writeAtomic(io, marker, '', 0o600, action.uid, action.gid);
}

/** keepRollback undone: the new file never took its place. */
function dropKept(action: WriteAction, io: ProvisionIo, backup: string, marker: string): void {
  if (action.disposition === 'rewrite') io.rename(backup, action.path);
  else removeThroughTemp(io, marker);
}

/** Clears map bindings under the host web lock, from what the file holds THEN (plan.ts MapUnbindAction). */
function unbindMap(action: MapUnbindAction, io: ProvisionIo): boolean {
  const lock = takeWebLock(io, action.lock);
  try {
    const body = withoutBindings(io.readRecord(action.path), action.instances);
    if (body !== null) writeAtomic(io, action.path, body, action.mode, action.uid, action.gid);
    return body !== null;
  } finally {
    lock.release();
  }
}

/** Puts back what a validated write replaced or a retirement removed (the backup), or removes what it created (the marker says so). */
function restoreValidated(io: ProvisionIo, entry: RestoreEntry): void {
  if (entry.disposition === 'rewrite' || entry.disposition === 'retire') io.rename(`${entry.path}${BACKUP_SUFFIX}`, entry.path);
  else {
    removeThroughTemp(io, entry.path);
    removeThroughTemp(io, `${entry.path}${CREATED_SUFFIX}`);
  }
}

/** The reload succeeded: the rollback of every file it loaded goes. */
function dropRollback(io: ProvisionIo, entry: RestoreEntry): void {
  removeThroughTemp(io, `${entry.path}${entry.disposition === 'create' ? CREATED_SUFFIX : BACKUP_SUFFIX}`);
}

/**
 * A RETIRED FPM POOL (retire.ts), under the host web lock: renamed to its backup, then the FPM
 * configtest — a master whose only pool was ours refuses to start, so a failing test puts the pool
 * back (and tests again, reporting both). The backup stays for the reload (`keepRollback`), or goes.
 */
function retireValidated(action: RemoveAction, io: ProvisionIo): void {
  const validator = action.validator;
  if (validator === undefined || action.lock === undefined) throw new Error(`apply: the retirement of '${action.path}' has no configtest or no lock`);
  const lock = takeWebLock(io, action.lock);
  try {
    const entry: RestoreEntry = { path: action.path, disposition: 'retire' };
    io.rename(action.path, `${action.path}${BACKUP_SUFFIX}`);
    const first = configtest(io, validator);
    if (first.code !== 0) {
      restoreValidated(io, entry);
      const again = configtest(io, validator);
      throw new Error(
        `${validator.bin} -t exited ${first.code} without the retired pool (${said(first)}); it was put back and ` +
          `${validator.bin} -t then exited ${again.code}${again.code === 0 ? '' : ` (${said(again)})`} — the FPM install may need another pool first`,
      );
    }
    if (action.keepRollback !== true) dropRollback(io, entry);
  } finally {
    lock.release();
  }
}

/** A directory made by this run: `mode` re-asserted past the umask, owned `uid:gid`. */
function rootDir(io: ProvisionIo, path: string, mode: number, uid: number, gid: number): void {
  io.mkdir(path, mode);
  io.chown(path, uid, gid);
  io.chmod(path, mode);
}

/**
 * ONE VERSION OF ONE OF ROOT'S CODE COPIES — the agent runtime's, the audit rotator's, the host map
 * renderer's (plan.ts RuntimeInstallAction; review finding 7; coordinator ruling 2026-12-17): a
 * leftover of a stopped install at that name retired first (it was never named), then the FRESH
 * directory filled — each file atomic and fsynced, VERSION last — and only then `current` switched
 * to it by rename. Stopped anywhere before that rename, `current` names the previous version, whole.
 */
function installRuntimeVersion(action: RuntimeInstallAction, io: ProvisionIo): void {
  if (io.installFile === undefined || io.switchLink === undefined) {
    throw new Error(`apply: this io cannot copy files or switch a link — ${action.label} was not installed`);
  }
  clearVersionDir(action, io);
  rootDir(io, action.dir, action.mode, action.uid, action.gid);
  for (const sub of action.subdirs) rootDir(io, join(action.dir, sub), action.mode, action.uid, action.gid);
  // The digest was judged at observe time; the copy is what runs. agent_dir or bun_bin changed since
  // (a re-copy, a code install at the same moment): a torn or other copy is never named — the next
  // apply judges agent_dir again and clears this directory (review round 3 #4).
  const made = copyRuntimeFiles(action, io.installFile.bind(io));
  if (made !== basename(action.dir)) {
    throw new Error(`apply: ${action.label} '${action.dir}' does not hold the digest it is named by (the copy makes ${made}): agent_dir or bun_bin changed after the plan judged it — not named, the previous version still serves; run provision apply again`);
  }
  writeAtomic(io, join(action.dir, AGENT_RUNTIME_BUNFIG), '', 0o644, action.uid, action.gid);
  // LAST before the switch: a version directory is named only once its record says it is whole.
  writeAtomic(io, join(action.dir, AGENT_RUNTIME_VERSION_FILE), action.versionBody, 0o644, action.uid, action.gid);
  io.switchLink(action.link, basename(action.dir), action.uid, action.gid);
}

/**
 * Copies the files and the Bun into the version directory; the digest of the bytes WRITTEN
 * (agent_runtime.ts digestOfFileHashes) — the Bun counted when the copy's identity counts it.
 */
function copyRuntimeFiles(action: RuntimeInstallAction, installFile: NonNullable<ProvisionIo['installFile']>): string {
  const copied = action.files.map(file => ({ path: file, sha256: installFile(join(action.sourceDir, file), join(action.dir, file), 0o644, action.uid, action.gid) }));
  const bun = { path: AGENT_RUNTIME_BUN, sha256: installFile(action.bun, join(action.dir, AGENT_RUNTIME_BUN), 0o755, action.uid, action.gid) };
  return digestOfFileHashes(action.bunInDigest ? [...copied, bun] : copied);
}

/**
 * The version directory made free: a retirement of its name cut short finished FIRST (final review
 * #8/#9 — the clear's rename cannot land on a non-empty directory, and two interruptions leave one),
 * then a half-made directory of an earlier stopped install retired.
 */
function clearVersionDir(action: RuntimeInstallAction, io: ProvisionIo): void {
  const retire = { op: 'remove-tree', path: action.dir, temp: `${action.dir}${RETIRED_SUFFIX}`, uid: action.uid, gid: action.gid } as const;
  if (action.resumeRetired) retireTree({ ...retire, resume: true }, io);
  if (action.clear) retireTree({ ...retire, resume: false }, io);
}

/** A RETIRED TREE (retire.ts): out of every other account's reach (root 0700), then `rm -rf --one-file-system`. */
function retireTree(action: RemoveTreeAction, io: ProvisionIo): void {
  if (!action.resume) io.rename(action.path, action.temp);
  io.chown(action.temp, action.uid, action.gid);
  io.chmod(action.temp, 0o700);
  checked(`rm -rf ${action.temp}`, io.exec.removeTree(action.temp));
}

function v2MoveDoors(io: ProvisionIo): V2MoveDoors {
  if (io.v2Move === undefined) throw new Error('apply: this io cannot move API v2 out of the state root — nothing of it was moved');
  return io.v2Move;
}

/** `current` follows the old one as the plan read it. A push or a rollback the agent took since: stopped here, before anything runs from the new place. */
function moveV2Current(action: V2CurrentMoveAction, io: ProvisionIo): void {
  const serving = v2MoveDoors(io).observe(action.paths).oldCurrent;
  if (serving !== action.id) {
    throw new Error(`the agent switched API v2 from release ${action.id} to ${serving ?? 'none'} while this apply ran — '${action.path}' was not moved, and v2 still runs from the old place: run provision apply again`);
  }
  v2MoveDoors(io).moveCurrent(action);
}

/**
 * The old API v2 tree goes (v2_move.ts, step 4), judged at this moment, not at the plan's: v2 is seen
 * running (restarted on the new place just above), and everything the old tree holds is in the new one.
 */
function retireV2Tree(action: V2TreeRetireAction, io: ProvisionIo): void {
  const again = `'${action.path}' is kept, and nothing of it is lost`;
  if (action.unit !== null && !staysActive(io, action.unit)) {
    throw new Error(`${action.unit} is not running from the new place — ${again}: read why (journalctl -u ${action.unit}), then run provision apply again`);
  }
  const keep = keepReason(v2MoveDoors(io).observe(action.paths));
  if (keep !== null) throw new Error(`${again}: ${keep}; run provision apply again`);
  retireTree({ op: 'remove-tree', path: action.path, temp: action.temp, uid: action.uid, gid: action.gid, resume: false }, io);
}

/** True when `unit` stayed active for the whole poll (spec §5.9: an inactive unit after a reload is a failure). */
export function staysActive(io: ProvisionIo, unit: string): boolean {
  const sleep = io.sleepSync?.bind(io) ?? ((ms: number) => Bun.sleepSync(ms));
  for (let attempt = 0; attempt < RELOAD_POLL.count; attempt += 1) {
    if (!io.exec.unitState(unit).active) return false;
    sleep(RELOAD_POLL.intervalMs);
  }
  return io.exec.unitState(unit).active;
}

/**
 * RELOAD, THEN THE ACTIVE POLL (spec §5.9). Inactive after the reload: restore every file this
 * reload was to load, configtest, restart, confirm active — and fail `rolled_back{reload}`. Active:
 * the rollbacks go.
 */
function reloadWithPoll(
  io: ProvisionIo,
  unit: string,
  restore: readonly RestoreEntry[],
  target: { readonly kind: 'web'; readonly server: 'apache' | 'nginx'; readonly bin: string } | { readonly kind: 'fpm'; readonly bin: string },
): void {
  checked(`systemctl reload ${unit}`, io.exec.reloadUnit(unit));
  if (staysActive(io, unit)) {
    for (const entry of restore) dropRollback(io, entry);
    return;
  }
  for (const entry of restore) restoreValidated(io, entry);
  const test = configtest(io, target);
  const restart = io.exec.restartUnit(unit);
  const back = restart.code === 0 && io.exec.unitState(unit).active;
  throw new Error(
    `rolled_back{reload}: ${unit} was not active after the reload; ${restore.length} file(s) restored, ` +
      `${target.bin} -t exited ${test.code}, systemctl restart ${unit} exited ${restart.code}, ` +
      `${unit} is ${back ? 'active again' : 'STILL NOT ACTIVE — the web server or PHP-FPM is down: journalctl -u ' + unit}`,
  );
}

/** At most this many paths per restorecon call (src/exec.ts restorecon validates 1-16). */
const RESTORECON_BATCH = 16;

function relabel(io: ProvisionIo, targets: readonly { path: string; recursive: boolean }[]): void {
  for (let index = 0; index < targets.length; index += RESTORECON_BATCH) {
    const batch = targets.slice(index, index + RESTORECON_BATCH);
    checked('restorecon', io.exec.restorecon(batch, false));
  }
  const left: string[] = [];
  for (let index = 0; index < targets.length; index += RESTORECON_BATCH) {
    const batch = targets.slice(index, index + RESTORECON_BATCH);
    const dry = io.exec.restorecon(batch, true);
    checked('restorecon -n', dry);
    for (const pending of parseRestoreconDryRun(dry.stdout)) left.push(`${pending.path} (${pending.from} → ${pending.to})`);
  }
  if (left.length > 0) {
    throw new Error(`restorecon left ${left.length} path(s) unrelabelled: ${left.slice(0, 5).join(', ')}${left.length > 5 ? ', …' : ''}`);
  }
}

function run(action: Action, io: ProvisionIo, written: string[]): void {
  switch (action.op) {
    case 'mkdir':
      if (action.via !== undefined) {
        // Host-wide (spec §5.9): never visible with the wrong metadata.
        io.mkdir(action.via, action.mode);
        io.chown(action.via, action.uid, action.gid);
        io.chmod(action.via, action.mode);
        io.rename(action.via, action.path);
        return;
      }
      io.mkdir(action.path, action.mode, action.pin);
      io.chown(action.path, action.uid, action.gid, action.pin);
      io.chmod(action.path, action.mode, action.pin);
      return;
    case 'write': {
      const body = action.content.source === 'literal' ? action.content.body : io.randomToken(action.content.bytes);
      const temp = io.writeTemp(action.path, body, action.mode);
      try {
        io.chown(temp, action.uid, action.gid);
        io.chmod(temp, action.mode);
        if (action.validate === 'sudoers') checked('visudo -cf', io.exec.visudoCheck(temp));
      } catch (error) {
        io.removeTemp(temp);
        throw error;
      }
      if (action.validate === 'sudoers') installValidatedSudoers(action, temp, io);
      else if (action.validate === 'web' || action.validate === 'fpm') installValidatedPostRename(action, temp, io);
      else {
        // A failed rename must not leave the temp behind: it may hold a freshly minted credential.
        try {
          io.rename(temp, action.path);
        } catch (error) {
          io.removeTemp(temp);
          throw error;
        }
      }
      written.push(action.path);
      return;
    }
    case 'chown':
      io.chown(action.path, action.uid, action.gid, action.pin);
      return;
    case 'chmod':
      io.chmod(action.path, action.mode, action.pin);
      return;
    case 'append-only':
      io.appendOnly(action.path);
      return;
    case 'remove':
      if (action.validator !== undefined) retireValidated(action, io);
      else removeThroughTemp(io, action.path);
      return;
    case 'map-unbind':
      if (unbindMap(action, io)) written.push(action.path);
      return;
    case 'remove-leftover':
      removeLeftover(io, action.path);
      return;
    case 'remove-tree':
      retireTree(action, io);
      return;
    case 'v2-env-move':
      v2MoveDoors(io).moveEnv(action);
      written.push(action.path);
      return;
    case 'v2-release-move':
      v2MoveDoors(io).moveRelease(action);
      written.push(action.path);
      return;
    case 'v2-current-move':
      moveV2Current(action, io);
      written.push(action.path);
      return;
    case 'v2-tree-retire':
      retireV2Tree(action, io);
      return;
    case 'provision-record':
      writeAtomic(io, action.path, action.body, MODES.provisionRecord.mode, action.uid, action.gid);
      written.push(action.path);
      return;
    case 'runtime-install':
      installRuntimeVersion(action, io);
      written.push(join(action.dir, AGENT_RUNTIME_VERSION_FILE), action.link);
      return;
    case 'daemon-reload':
      checked('systemctl daemon-reload', io.exec.daemonReload());
      return;
    case 'selinux-import': {
      if (action.lines.length > 0) {
        checked('semanage import', semanageImport(io, io.exec, action));
      }
      writeAtomic(io, action.statePath, action.stateBody, 0o644, action.uid, action.gid);
      written.push(action.statePath);
      return;
    }
    case 'selinux-module-install': {
      checked(`semodule -i ${action.file}`, io.exec.semoduleInstall(action.file));
      // What the policy store now holds is what was rendered, byte for byte.
      const extracted = io.exec.semoduleExtract();
      checked(`semodule -E ${SELINUX_MODULE_NAME}`, extracted.result);
      if (extracted.text !== action.body) {
        throw new Error(`semodule -i ${action.file} exited 0, but the installed module '${SELINUX_MODULE_NAME}' is not the rendered source (semodule -X ${SELINUX_MODULE_PRIORITY} -E ${SELINUX_MODULE_NAME})`);
      }
      return;
    }
    case 'selinux-module-remove':
      checked(`semodule -r ${SELINUX_MODULE_NAME}`, io.exec.semoduleRemove());
      if (action.file !== null) removeThroughTemp(io, action.file);
      return;
    case 'selinux-restorecon':
      relabel(io, action.targets);
      return;
    case 'fapolicyd-rules-load':
    case 'fapolicyd-update':
      fapolicydOp(io, action);
      return;
    case 'fpm-configtest':
      checked(`${action.bin} -t`, io.exec.fpmConfigtest(action.bin));
      return;
    case 'fpm-reload':
      reloadWithPoll(io, action.unit, action.restore, { kind: 'fpm', bin: action.bin });
      return;
    case 'web-configtest':
      checked(`${action.bin} -t`, io.exec.webConfigtest(action.bin, action.server));
      return;
    case 'web-reload': {
      if (action.server === undefined || action.bin === undefined) {
        checked(`systemctl reload ${action.unit}`, io.exec.reloadUnit(action.unit));
        return;
      }
      reloadWithPoll(io, action.unit, action.restore ?? [], { kind: 'web', server: action.server, bin: action.bin });
      return;
    }
    case 'enable':
      checked(`systemctl enable ${action.unit}`, io.exec.enableUnit(action.unit));
      return;
    case 'start':
      checked(`systemctl start ${action.unit}`, io.exec.startUnit(action.unit));
      return;
    case 'restart':
      checked(`systemctl restart ${action.unit}`, io.exec.restartUnit(action.unit));
      return;
    case 'group-create':
      checked(`groupadd --system ${action.group}`, io.exec.v2SocketGroupCreate(action.instance, action.group));
      return;
    case 'group-join':
      checked(`usermod -aG ${action.group} ${action.user}`, io.exec.v2SocketGroupJoin(action.instance, action.group, action.user));
      return;
    case 'scratch-clear':
      checked(`systemctl stop ${action.unit}`, io.exec.clearScratchInstance(action.unit));
      return;
    default: {
      const unreachable: never = action;
      throw new Error(`apply: unknown action ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * One `semanage import` transaction: the lines in a root 0600 file of the one name the exec door
 * admits (SELINUX_IMPORT_TEMP_NAME), inside a private directory of its own, removed either way.
 * Provision apply's import and init's relocation both come through here.
 */
export function semanageImport(
  io: Pick<ProvisionIo, 'writeTempNamedAs' | 'chown' | 'chmod' | 'removeTemp'>,
  exec: Pick<ProvisionExec, 'semanageImport'>,
  request: { readonly file: string; readonly lines: readonly string[]; readonly uid: number; readonly gid: number },
): ExecResult {
  const temp = io.writeTempNamedAs(request.file, SELINUX_IMPORT_TEMP_NAME, `${request.lines.join('\n')}\n`, 0o600);
  try {
    io.chown(temp, request.uid, request.gid);
    io.chmod(temp, 0o600);
    return exec.semanageImport(temp);
  } finally {
    io.removeTemp(dirname(temp));
  }
}

/**
 * THE OWED SERVICE ACTIONS, written down before the files that oblige them (restart_owed.ts), in an instance
 * directory that exists (cli.ts step 0). True = recorded.
 */
export function recordOwedRestarts(layout: AgentLayout, host: HostState, io: ProvisionIo, units: readonly string[]): boolean {
  if (units.length === 0) return false;
  writeAtomic(io, restartOwedPath(layout), renderRestartOwed(units), RESTART_OWED_MODE, host.users.get('root') ?? 0, host.groups.get('root') ?? 0);
  return true;
}

/**
 * WHAT THIS APPLY WILL HAVE PROVISIONED, beside what was, on the host before its first retirable file (retire.ts): a
 * run that stops leaves a record of everything it may have made. The plan's last action reduces it to what is.
 */
export function recordProvisioning(host: HostState, io: ProvisionIo, actions: readonly Action[]): void {
  const last = actions.find(action => action.op === 'provision-record');
  if (last === undefined) return;
  const text = host.contents.get(last.path) ?? undefined;
  const body = unionRecordText(text, last.body);
  if (body !== text) writeAtomic(io, last.path, body, MODES.provisionRecord.mode, last.uid, last.gid);
}

/** The whole apply succeeded: nothing is owed any more. */
export function clearOwedRestarts(layout: AgentLayout, io: ProvisionIo): void {
  removeThroughTemp(io, restartOwedPath(layout));
}

export function apply(actions: readonly Action[], io: ProvisionIo): ApplyReport {
  const outcomes: ActionOutcome[] = [];
  const written: string[] = [];
  let failure: ActionOutcome | null = null;
  // The host web lock a configtest op takes is held through the reload that follows it (spec S12 3).
  let held: LockHandle | null = null;
  try {
    for (const action of actions) {
      if (failure) {
        outcomes.push({ action, status: 'skipped', detail: 'not reached — an earlier action failed' });
        continue;
      }
      try {
        if ((action.op === 'web-configtest' || action.op === 'fpm-configtest') && action.lock !== undefined) {
          held?.release();
          held = takeWebLock(io, action.lock);
        }
        run(action, io, written);
        outcomes.push({ action, status: 'done', detail: describe(action) });
      } catch (error) {
        failure = { action, status: 'failed', detail: firstLine(error instanceof Error ? error.message : String(error)) };
        outcomes.push(failure);
      }
      if (action.op === 'web-reload' || action.op === 'fpm-reload' || failure !== null) {
        held?.release();
        held = null;
      }
    }
  } finally {
    held?.release();
  }
  return { ok: failure === null, outcomes, written, failure };
}

/**
 * THE HOST PROVISION LOCK (spec S12 2): `provision apply` holds it around planning AND applying the
 * host-wide items, so two instances' applies never see each other's half-created directories. The
 * lock lives in HOST_LOCKS_DIR, which an apply creates: so the two directories it needs are ensured
 * first, each created under a temporary name and renamed (with exactly its MODES metadata, an
 * existing one with other metadata refused). Throws PlanRefused when the pubhost group is missing.
 */
export function lockHostProvision(
  layout: AgentLayout,
  io: ProvisionIo,
  ids: { readonly rootUid: number; readonly rootGid: number; readonly pubhostGid: number | null },
): LockHandle {
  if (ids.pubhostGid === null) {
    throw new PlanRefused(layout.instance, [
      `group '${PUBHOST_GROUP}' (host-wide: every agent unit's SupplementaryGroups=) does not exist — create it: ` +
        `groupadd --system ${PUBHOST_GROUP}`,
    ]);
  }
  if (io.lockIo === undefined) throw new Error('apply: this io has no lock door — the host provision lock cannot be taken');
  // The host base's missing ancestors first (root 0755, as plan() creates them), then the two lock directories.
  const missingAncestors = ancestorsBelow(layout.host.base, '/').filter(dir => io.lockIo?.lstat(dir) === null);
  for (const [path, row, gid] of [
    ...missingAncestors.map(dir => [dir, MODES.hostBase, ids.rootGid] as const),
    [layout.host.base, MODES.hostBase, ids.rootGid],
    [layout.host.locksDir, MODES.hostLocks, ids.rootGid],
  ] as const) {
    const facts = io.lockIo.lstat(path);
    if (facts === null) {
      const temp = hostDirTemp(path);
      io.mkdir(temp, row.mode);
      io.chown(temp, ids.rootUid, gid);
      io.chmod(temp, row.mode);
      io.rename(temp, path);
      continue;
    }
    if (facts.type !== 'dir' || facts.uid !== ids.rootUid || (facts.mode & 0o7777) !== row.mode) {
      throw new PlanRefused(layout.instance, [
        `'${path}' (host-wide) is not a ${row.mode.toString(8)} directory owned by root — a host-wide anomaly; it is never chowned${path === layout.host.locksDir ? formerLocks(layout) : ''}`,
      ]);
    }
  }
  return acquireHostLockSync('provision', { dir: layout.host.locksDir, io: io.lockIo, uid: ids.rootUid, gid: ids.rootGid, create: true });
}

/* ── the real host ────────────────────────────────────────────────────────────────── */

export interface HostDoorOptions {
  /** Ancestors at or above this directory are not judged. Production: '/'. The scratch gate narrows it. */
  readonly trustRoot?: string;
  /**
   * How observeHost asks whether the audit trail is append-only. Default: the agent's own
   * probeAppendOnly (instance/roots.ts) — the same verdict its boot preflight acts on. The
   * unprivileged real-fs gate (which cannot set FS_APPEND_FL) injects one paired with its stub.
   */
  readonly appendOnlyProbe?: (path: string) => string;
  /**
   * The renderers whose artifact PATHS observeHost watches. Default: plan.ts RENDERERS. The
   * scratch-root gate passes the same set plan() gets (its sudoers renderer substituted: the
   * real one refuses any configtest binary but the canonical path, which a scratch tree cannot own).
   */
  readonly renderers?: readonly Renderer[];
  /** The most entries observeHost walks in agent_dir. Default: plan.ts AGENT_TREE_WALK_CAP; a gate lowers it. */
  readonly agentTreeCap?: number;
  /**
   * The other declarations of this host (cli.ts readSiblings: trusted and parsed there). Absent = not
   * observed: the plan then neither rewrites identities.json nor sweeps contributions (planReport says so).
   */
  readonly siblings?: readonly { readonly layout: AgentLayout }[];
  /** A text file's contents (default: readFileSync). The SELinux config and /proc/self/mountinfo go through it. */
  readonly readText?: (path: string) => string | null;
  /** hostIo's flock door (default: ./flock.ts flockIo()). */
  readonly lockIo?: LockIo;
  /** GATES ONLY: runs inside withPinnedDir between the pin and the operation (the substitute-after-pin race). */
  readonly onPinned?: (dir: string) => void;
  /** hostIo's fapolicyd door (default: src/exec.ts fapolicydExec()). */
  readonly fapolicydExec?: FapolicydExec;
}

function errno(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? 'error';
}

/** Apply-time re-check of the ancestry (see the header, rule 1). Throws one line. */
function assertSafeParent(path: string, trustRoot: string, rootUid: number): void {
  const chain = ancestorsBelow(path, trustRoot);
  chain.forEach((dir, index) => {
    let stats: Stats;
    try {
      stats = lstatSync(dir);
    } catch (error) {
      throw new Error(`apply: refusing '${path}': its ancestor '${dir}' cannot be inspected (${errno(error)})`);
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(`apply: refusing '${path}': '${dir}' is not a real directory — a link there could redirect a root write`);
    }
    if (index < chain.length - 1) {
      const problem = trustProblem({ uid: stats.uid, mode: stats.mode & 0o7777 }, rootUid);
      if (problem) {
        throw new Error(`apply: refusing '${path}': its ancestor '${dir}' is ${problem} — only the immediate parent may be the agent's`);
      }
    }
  });
}

/**
 * RULE 1'S ONE EXCEPTION — THE UNTRUSTED GRANDPARENT, for the directory doors (mkdir, chown,
 * chmod) and init's writeBytesAtomic. Two managed paths sit under a grandparent rule 1 cannot
 * trust while their parent is root's:
 *   - the site's web log directory `/var/log/<server>/<domain>` (layout.ts webLogBase): Ubuntu's
 *     rsyslog makes /var/log root:syslog 0775 (measured, ubuntu:24.04 and 26.04 with rsyslog), so
 *     the syslog group could rename /var/log/apache2 away and put its own in place;
 *   - init's API files `<api>/shared/<file>`: `publication_api/<api>/` is the agent's, `shared/` root's.
 * Such a write is PINNED to the parent instead: opened O_DIRECTORY|O_NOFOLLOW (never a link), its
 * descriptor a root-owned directory closed to group/other writes, the working directory moved into
 * it and checked to be THAT inode (dev + ino of '.' = the descriptor's); the operation then uses the
 * entry's NAME relative to the working directory, which is bound to the inode, not to a path a
 * rename could repoint. Everything above the grandparent is judged as rule 1 judges it (a swap there
 * would repoint the grandparent itself). plan.ts judges the same shape (pinnableGrandparent).
 *
 * Returns the parent to pin, or null when rule 1 holds as it is (the caller then applies rule 1).
 */
export function pinnedParentOf(path: string, trustRoot: string, rootUid: number, who = 'apply'): string | null {
  const chain = ancestorsBelow(path, trustRoot);
  if (chain.length < 2) return null;
  const grandparent = chain[chain.length - 2] as string;
  let stats: Stats;
  try {
    stats = lstatSync(grandparent);
  } catch {
    return null; // rule 1 names it
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) return null;
  if (trustProblem({ uid: stats.uid, mode: stats.mode & 0o7777 }, rootUid) === null) return null;
  const above = ancestorsBelow(grandparent, trustRoot);
  for (const dir of above) {
    let facts: Stats;
    try {
      facts = lstatSync(dir);
    } catch (error) {
      throw new Error(`${who}: refusing '${path}': its ancestor '${dir}' cannot be inspected (${errno(error)})`);
    }
    if (facts.isSymbolicLink() || !facts.isDirectory()) {
      throw new Error(`${who}: refusing '${path}': '${dir}' is not a real directory — a link there could redirect a root write`);
    }
    const problem = trustProblem({ uid: facts.uid, mode: facts.mode & 0o7777 }, rootUid);
    if (problem) throw new Error(`${who}: refusing '${path}': its ancestor '${dir}' is ${problem} — only the grandparent may be untrusted, and then the parent is pinned`);
  }
  return chain[chain.length - 1] as string;
}

export type { PinExpectation };

/** One line naming what `stats` differs in from `expect`, or null when it is that directory. */
export function pinMismatch(stats: { uid: number; gid: number; mode: number; dev?: number; ino?: number }, expect: PinExpectation): string | null {
  const mode = stats.mode & 0o7777;
  if (stats.uid !== expect.uid || stats.gid !== expect.gid || mode !== expect.mode) {
    return `uid ${stats.uid} gid ${stats.gid} mode ${mode.toString(8).padStart(4, '0')}, not the expected uid ${expect.uid} gid ${expect.gid} mode ${expect.mode.toString(8).padStart(4, '0')}`;
  }
  if (expect.dev !== undefined && stats.dev !== expect.dev) return `on device ${stats.dev}, not the observed ${expect.dev}`;
  if (expect.ino !== undefined && stats.ino !== expect.ino) return `inode ${stats.ino}, not the observed ${expect.ino} — it was replaced after it was observed`;
  return null;
}

/**
 * The directory withPinnedDir returns to: the process's working directory, or `/` when it is GONE
 * (C10 S2/S3 F1: `provision init` ran in install.sh's stage and removed it before its last screen;
 * process.cwd() threw ENOENT there, every pinned read was caught as "no file", and every re-run lost
 * its read-only account line). A removed directory cannot be returned to. `cwd` is a seam: the fake
 * host's working directory (tests/support/provision_fake_host.ts) runs through this same guard.
 */
export function returnDirOf(cwd: () => string = () => process.cwd()): string {
  try {
    return cwd();
  } catch {
    return '/';
  }
}

/**
 * Runs `fn` with the working directory pinned to `expect.parent` (see pinnedParentOf); the previous
 * one is restored (`/` when it was removed meanwhile: it cannot be returned to). The directory must be the one EXPECTED (PinExpectation), and on the same device
 * as its own parent — a mount over the name (FUSE needs only an owned mountpoint: the agent could
 * rename the root directory away, make its own, mount a filesystem that reports root:root over it)
 * is a different device from the grandparent it sits in. `onPinned` (gates only) runs between the
 * pin and `fn`: the substitute-after-pin race is driven through it.
 */
export function withPinnedDir<T>(expect: PinExpectation, rootUid: number, fn: () => T, who = 'apply', onPinned?: (dir: string) => void): T {
  const dir = expect.parent;
  let fd: number;
  try {
    fd = openSync(dir, FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch (error) {
    throw new Error(`${who}: refusing to write in '${dir}': it cannot be opened as a real directory without following a link (${errno(error)})`);
  }
  const before = returnDirOf();
  let moved = false;
  try {
    const pinned = fstatSync(fd);
    const problem = pinned.isDirectory() ? trustProblem({ uid: pinned.uid, mode: pinned.mode & 0o7777 }, rootUid) : 'not a directory';
    if (problem) throw new Error(`${who}: refusing to write in '${dir}': it is ${problem} (its parent is untrusted, so only a root directory closed to others may be written in)`);
    const mismatch = pinMismatch(pinned, expect);
    if (mismatch) throw new Error(`${who}: refusing to write in '${dir}': it is ${mismatch} (its parent is untrusted, so only the directory expected may be written in)`);
    process.chdir(dir);
    moved = true;
    const here = statSync('.');
    if (here.dev !== pinned.dev || here.ino !== pinned.ino) throw new Error(`${who}: refusing to write in '${dir}': it was replaced while it was being opened`);
    const up = statSync('..');
    if (up.dev !== pinned.dev) {
      throw new Error(`${who}: refusing to write in '${dir}': it is on device ${pinned.dev}, its parent on ${up.dev} — something is mounted over the name`);
    }
    const named = lstatSync(dirname(dir));
    if (named.dev !== up.dev || named.ino !== up.ino) throw new Error(`${who}: refusing to write in '${dir}': it is no longer in '${dirname(dir)}'`);
    onPinned?.(dir);
    return fn();
  } finally {
    if (moved) process.chdir(before);
    closeSync(fd);
  }
}

/**
 * fsync a DIRECTORY, so the entries a rename created or moved in it survive a power cut with the
 * bytes the file's own fsync already forced. Best-effort durability, never a correctness
 * condition: a directory that cannot be opened (O_NOFOLLOW: never through a link), or a
 * filesystem that refuses a directory fsync, is skipped. THE ONE copy — every write door of the
 * provisioner (hostIo) and of init (init/host_io.ts) ends its rename with it.
 */
export function fsyncDir(dir: string): void {
  let fd: number;
  try {
    fd = openSync(dir, FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW);
  } catch {
    return;
  }
  try {
    fsyncSync(fd);
  } catch {
    // some filesystems refuse fsync on a directory descriptor
  } finally {
    closeSync(fd);
  }
}

/** Open without following, confirm the type, hand the fd to `fn` (header, rule 2). */
function onDescriptor(path: string, extraFlags: number, fn: (fd: number, stats: Stats) => void): void {
  let fd: number;
  try {
    fd = openSync(path, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK | extraFlags);
  } catch (error) {
    const code = errno(error);
    throw new Error(
      code === 'ELOOP'
        ? `apply: refusing '${path}': it is a symbolic link — root never follows a link it did not create`
        : `apply: refusing '${path}': cannot open it (${code})`,
    );
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isDirectory() && !stats.isFile()) {
      throw new Error(`apply: refusing '${path}': it is neither a file nor a directory`);
    }
    if (stats.isFile() && stats.nlink !== 1) {
      throw new Error(`apply: refusing '${path}': it has ${stats.nlink} hard links — the write would land on another file`);
    }
    fn(fd, stats);
  } finally {
    closeSync(fd);
  }
}

/** An unpredictable temporary sibling of `path` (SEC7-063: a fixed name can be squatted by whoever writes there). */
function tempPath(path: string): string {
  return `${path}.${process.pid}.${randomBytes(6).toString('hex')}${TEMP_SUFFIX}`;
}

/**
 * What a write of `path` killed before its rename left beside it (tempPath's names, exactly). The name
 * is random, so nothing else would ever clear one — and logrotate, for one, reads every file of its
 * directory (RDA-454). Only this run writes here: provisioners are serialized by the host provision lock.
 */
function clearStaleTemps(path: string): void {
  const [dir, name] = [dirname(path), basename(path)];
  for (const entry of listOrNull(dir) ?? []) {
    if (!entry.startsWith(`${name}.`) || !entry.endsWith(TEMP_SUFFIX)) continue;
    if (/^\.\d+\.[0-9a-f]{12}$/.test(entry.slice(name.length, -TEMP_SUFFIX.length))) rmSync(join(dir, entry), { force: true, recursive: true });
  }
}

/** Every byte of `body` in a file this call creates, synced; a file that does not hold them all is removed. */
function writeNewFile(path: string, body: string, mode: number): void {
  const fd = openSync(path, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, mode);
  try {
    writeAllSync(fd, body);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(path, { force: true });
    throw error;
  }
  closeSync(fd);
}

export function hostIo(exec: ProvisionExec = provisionExec(), options: HostDoorOptions = {}): ProvisionIo {
  const trustRoot = options.trustRoot ?? '/';
  const rootUid = exec.userId('root') ?? 0;
  const self = typeof process.geteuid === 'function' ? process.geteuid() : -1;
  const safeParent = (path: string): void => assertSafeParent(path, trustRoot, rootUid);
  /** The directory doors: rule 1, or the pinned parent when only the grandparent is untrusted (pinnedParentOf). */
  const dirDoor = (path: string, pin: PinExpectation | undefined, fn: (entry: string) => void): void => {
    const pinned = pinnedParentOf(path, trustRoot, rootUid);
    if (pinned === null) {
      safeParent(path);
      fn(path);
      return;
    }
    if (pin === undefined || pin.parent !== pinned) {
      throw new Error(
        `apply: refusing '${path}': its grandparent is untrusted, so its parent '${pinned}' is pinned — ` +
          (pin === undefined ? 'and the plan stated no expectation for it' : `but the plan's expectation names '${pin.parent}'`),
      );
    }
    withPinnedDir(pin, rootUid, () => fn(basename(path)), 'apply', options.onPinned);
  };
  const v2Move = { rootUid, safeParent, fsyncDir, returnDir: returnDirOf };
  return Object.freeze({
    v2Move: Object.freeze({
      moveEnv(action: V2EnvMoveAction): void {
        clearStaleTemps(action.path);
        moveEnv(action, v2Move, tempPath(action.path));
      },
      moveRelease: (action: V2ReleaseMoveAction) => moveRelease(action, v2Move),
      moveCurrent: (action: V2CurrentMoveAction) => moveCurrent(action, v2Move),
      observe: (paths: V2MovePaths) => observeV2Move(paths, V2_MOVE_READER),
    }),
    mkdir(path: string, mode: number, pin?: PinExpectation): void {
      dirDoor(path, pin, entry => {
        mkdirSync(entry, { mode });
        onDescriptor(entry, FS.O_DIRECTORY, (_fd, stats) => {
          if (stats.uid !== self) {
            throw new Error(`apply: refusing '${path}': the directory just created is owned by uid ${stats.uid}, not this process — it was swapped`);
          }
        });
      });
    },
    writeTemp(path: string, body: string, mode: number): string {
      safeParent(path);
      clearStaleTemps(path);
      const temp = tempPath(path);
      writeNewFile(temp, body, mode);
      return temp;
    },
    writeTempNamedAs(path: string, name: string, body: string, mode: number): string {
      safeParent(path);
      clearStaleTemps(path);
      const dir = tempPath(path);
      // Exclusive: an entry already there (EEXIST) is never entered, and the mode admits root alone.
      mkdirSync(dir, { mode: 0o700 });
      try {
        const file = join(dir, name);
        writeNewFile(file, body, mode);
        return file;
      } catch (error) {
        rmSync(dir, { recursive: true, force: true });
        throw error;
      }
    },
    chown(path: string, uid: number, gid: number, pin?: PinExpectation): void {
      dirDoor(path, pin, entry => onDescriptor(entry, 0, fd => fchownSync(fd, uid, gid)));
    },
    chmod(path: string, mode: number, pin?: PinExpectation): void {
      dirDoor(path, pin, entry => onDescriptor(entry, 0, fd => fchmodSync(fd, mode)));
    },
    rename(from: string, to: string): void {
      safeParent(to);
      renameSync(from, to);
      // The new name (and the old one's removal) survive a power cut, like the bytes behind it.
      fsyncDir(dirname(to));
      if (dirname(from) !== dirname(to)) fsyncDir(dirname(from));
    },
    removeTemp(path: string): void {
      if (!path.endsWith(TEMP_SUFFIX)) throw new Error(`apply: refusing to remove '${path}' — not a provisioner temp file`);
      safeParent(path);
      try {
        const st = lstatSync(path);
        if (!st.isSymbolicLink() && st.isDirectory()) {
          rmSync(path, { recursive: true, force: true });
          return;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      rmSync(path, { force: true });
    },
    readRecord(path: string): string | null {
      safeParent(path);
      if (facts(path, true) === null) return null;
      let text: string | null = null;
      onDescriptor(path, 0, (fd, stats) => {
        if (stats.isFile() && stats.uid === rootUid) text = readFileSync(fd, 'utf8');
      });
      if (text === null) throw new Error(`apply: refusing '${path}': it is not a regular file of root's`);
      return text;
    },
    appendOnly(path: string): void {
      safeParent(path);
      onDescriptor(path, 0, (_fd, stats) => {
        if (!stats.isFile()) throw new Error(`apply: refusing '${path}': only a regular file is made append-only`);
      });
      checked(`chattr +a ${path}`, exec.appendOnly(path));
    },
    randomToken(bytes: number): string {
      return randomBytes(bytes).toString('base64url');
    },
    exec,
    lockIo: options.lockIo ?? flockIo(),
    fapolicydExec: options.fapolicydExec ?? fapolicydExec(),
    sleepSync(ms: number): void {
      Bun.sleepSync(ms);
    },
    installFile(src: string, dst: string, mode: number, uid: number, gid: number): string {
      // The source is root's code (agent_dir, bun_bin — trust-judged by the plan): read through an
      // O_NOFOLLOW descriptor of a single-link regular file, never a link.
      let bytes: Buffer | null = null;
      onDescriptor(src, 0, (fd, stats) => {
        if (!stats.isFile()) throw new Error(`apply: refusing '${src}': not a regular file`);
        bytes = readFileSync(fd);
      });
      if (bytes === null) throw new Error(`apply: '${src}' could not be read`);
      safeParent(dst);
      const temp = `${dst}${TEMP_SUFFIX}`;
      rmSync(temp, { force: true });
      const fd = openSync(temp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
      try {
        writeAllSync(fd, bytes);
        fsyncSync(fd);
        fchownSync(fd, uid, gid);
        fchmodSync(fd, mode);
      } catch (error) {
        closeSync(fd);
        rmSync(temp, { force: true });
        throw error;
      }
      closeSync(fd);
      renameSync(temp, dst);
      fsyncDir(dirname(dst));
      return createHash('sha256').update(bytes).digest('hex');
    },
    switchLink(link: string, target: string, uid: number, gid: number): void {
      // A name beside the link, never a path or a dot name: the link cannot leave its directory.
      if (!/^[^/.][^/]*$/.test(target)) {
        throw new Error(`apply: refusing to point '${link}' at '${target}': a name beside it only`);
      }
      safeParent(link);
      const temp = `${link}${TEMP_SUFFIX}`;
      rmSync(temp, { force: true });
      symlinkSync(target, temp);
      try {
        lchownSync(temp, uid, gid);
        renameSync(temp, link);
      } catch (error) {
        rmSync(temp, { force: true });
        throw error;
      }
      // The switch survives a power cut: the link's new name, with the version it names (fsynced before).
      fsyncDir(dirname(link));
    },
  });
}

function entryType(stats: Stats): EntryType {
  if (stats.isDirectory()) return 'dir';
  if (stats.isFile()) return 'file';
  if (stats.isSymbolicLink()) return 'symlink';
  return 'other';
}

/** lstat facts — never followed: a link is reported as a link (with its resolved target unless `bare`). */
function facts(path: string, bare = false): PathFacts | null {
  try {
    const stats = lstatSync(path);
    const found: PathFacts = { type: entryType(stats), uid: stats.uid, gid: stats.gid, mode: stats.mode & 0o7777, dev: stats.dev, ino: stats.ino };
    if (!stats.isSymbolicLink() || bare) return found;
    try {
      return { ...found, target: realpathSync(path) };
    } catch {
      return found; // dangling: the refusal says it does not resolve
    }
  } catch {
    return null;
  }
}

/**
 * agent_dir's tree, lstat only: a symlink is recorded as an entry and never entered or
 * resolved (the walk stays in the tree). Past `cap` entries, or at a directory it cannot
 * list, the walk STOPS and says why — plan refuses an incomplete tree, never skips it.
 */
function walkAgentTree(root: string, cap: number, paths: Map<string, PathFacts>): AgentTree {
  const rootFacts = facts(root, true);
  if (!rootFacts || rootFacts.type !== 'dir') return { paths: [], incomplete: null }; // refused as pinned code
  if (!paths.has(root)) paths.set(root, rootFacts);
  const listed: string[] = [root];
  const pending: string[] = [root];
  while (pending.length > 0) {
    const dir = pending.shift() as string;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch (error) {
      return { paths: listed, incomplete: `'${dir}' could not be listed (${errno(error)})` };
    }
    for (const name of names) {
      if (listed.length >= cap) return { paths: listed, incomplete: `it holds more than ${cap} entries` };
      const path = join(dir, name);
      const found = facts(path, true);
      if (!found) continue; // gone between readdir and lstat
      if (!paths.has(path)) paths.set(path, found); // a watched path keeps its link target (refusal text)
      listed.push(path);
      if (found.type === 'dir') pending.push(path);
    }
  }
  return { paths: listed, incomplete: null };
}

/** The names in a directory, or null (absent, not a directory, unlistable). */
function listOrNull(dir: string): string[] | null {
  try {
    return readdirSync(dir);
  } catch {
    return null;
  }
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** The SELinux config directory (spec S9: `/etc/selinux/<SELINUXTYPE>/` = the policy store). */
export const SELINUX_CONFIG_DIR = '/etc/selinux';
export const SEMANAGE_BIN = '/usr/sbin/semanage';

/**
 * observeHost's SELinux pass (spec S9, §5.9): the mode; the policy store (the disabled-with-store
 * branch); the local rules and ports; the policy's port types; the booleans; whether the media root
 * may be labelled (local or `seclabel` filesystem); the registration history; and — only when labels
 * are relabelled — what restorecon would still change on this instance's existing targets. Parsed by
 * init/parse/selinux.ts (the one SELinux grammar). Absent tools (exit 127) mean `absent`.
 */
function observeSelinux(
  layout: AgentLayout,
  exec: ProvisionExec,
  readText: (path: string) => string | null,
  exists: (path: string) => boolean,
): SelinuxObserved {
  const mode = parseGetenforce(exec.selinuxMode());
  const empty: SelinuxObserved = {
    mode,
    storePresent: false,
    localFcontext: [],
    equivalences: NO_EQUIVALENCES,
    localPorts: [],
    portTypes: new Map(),
    pending: [],
    state: null,
    booleans: {},
    mediaLabelable: true,
    module: NO_MODULE,
  };
  if (mode === 'absent') return empty;
  const config = parseSelinuxConfig(readText(join(SELINUX_CONFIG_DIR, 'config')) ?? '');
  const storePresent = config.type !== null && exists(join(SELINUX_CONFIG_DIR, config.type)) && exists(SEMANAGE_BIN);
  if (mode === 'disabled' && !storePresent) return { ...empty, storePresent };
  const listed = (result: ExecResult, what: string): string => {
    if (result.code !== 0) throw new Error(`observe: ${what} exited ${result.code}: ${said(result)}`);
    return result.stdout;
  };
  const local = parseSemanageFcontextLocal(listed(exec.semanageLocal('fcontext'), 'semanage fcontext -l -C'));
  const localPorts = singlePorts(parseSemanagePorts(listed(exec.semanageLocal('port'), 'semanage port -l -C')));
  const portTypes = tcpPortTypes(parseSemanagePorts(listed(exec.semanagePortList(), 'semanage port -l')));
  const booleans: Record<string, boolean> = {};
  if (mode !== 'disabled') {
    for (const name of SELINUX_BOOLEANS) {
      const value = parseGetsebool(name, exec.getsebool(name));
      if (value !== null) booleans[name] = value;
    }
  }
  const state = readText(selinuxPaths(layout).stateFile);
  const module = observeModule(exec, listed);
  const base: SelinuxObserved = {
    mode,
    storePresent,
    localFcontext: local.rules.map(rule => ({ spec: rule.spec, type: rule.type })),
    equivalences: config.type === null ? NO_EQUIVALENCES : readEquivalences(join(SELINUX_CONFIG_DIR, config.type), readText),
    localPorts,
    portTypes,
    pending: [],
    state,
    booleans,
    mediaLabelable: mediaLabelable(layout, readText),
    module,
  };
  if (mode === 'disabled') return base;
  const targets = restoreconTargets(layout, ruleFacts(layout, base)).filter(target => exists(target.path));
  const pending = [];
  for (let index = 0; index < targets.length; index += RESTORECON_BATCH) {
    const dry = exec.restorecon(targets.slice(index, index + RESTORECON_BATCH), true);
    pending.push(...parseRestoreconDryRun(listed(dry, 'restorecon -n')));
  }
  return { ...base, pending };
}

/** The provisioner's policy module as the store holds it: every row of its name, and what -E extracts at 400. */
function mediaLabelable(layout: AgentLayout, readText: (path: string) => string | null): boolean {
  if (layout.media.root === null) return true;
  const mount = mountOf(layout.media.root, parseMountinfo(readText('/proc/self/mountinfo') ?? ''));
  return mount === null || !isNetworkFs(mount.fsType) || mount.seclabel;
}

function observeModule(exec: ProvisionExec, listed: (result: ExecResult, what: string) => string): SelinuxModuleObserved {
  const rows = parseSemoduleList(listed(exec.semoduleList(), 'semodule --list-modules=full')).filter(row => row.name === SELINUX_MODULE_NAME);
  if (rows.length === 0) return NO_MODULE;
  let source: string | null = null;
  if (rows.some(row => row.priority === SELINUX_MODULE_PRIORITY)) {
    const extracted = exec.semoduleExtract();
    listed(extracted.result, `semodule -E ${SELINUX_MODULE_NAME}`); // a failed extraction throws, never reads as "absent"
    source = extracted.text;
  }
  return Object.freeze({
    listed: Object.freeze(rows.map(row => Object.freeze({ priority: row.priority, lang: row.lang, disabled: row.disabled }))),
    source,
  });
}

/** The web server's own account of what it loads (spec §5.9 check): true/false, null when the dump failed. */
function observeWebReference(layout: AgentLayout, exec: ProvisionExec, isFile: (path: string) => boolean): boolean | null {
  const include = webIncludePath(layout);
  if (layout.web.server === 'apache') {
    const bin = APACHE_DUMP_CANDIDATES.find(isFile);
    if (bin === undefined) return null;
    const dump = exec.apacheIncludes(bin);
    return dump.code === 0 ? webReferencePresent('apache', `${dump.stdout}\n${dump.stderr}`, include) : null;
  }
  const dump = exec.nginxDump(layout.web.configtestBin);
  return dump.code === 0 ? webReferencePresent('nginx', dump.stdout, include) : null;
}

/**
 * sha-256 digest of THIS agent_dir's copy closure (host_map_renderer.ts rendererDigest) — the
 * host-map renderer's (MAP_RENDERER_FILES) or the audit rotator's (AUDIT_ROTATOR_FILES) — null
 * when not whole. `withBun`: the instance's Bun (bun_bin) is part of the identity too, as `bun`
 * — the audit rotator's copy is this instance's alone, so a Bun-only upgrade (a new .bun-version
 * pin, closure unchanged) must reach root's copied Bun (review of 3b21825d40, S2). The host-wide
 * renderer is ordered by revision across instances, so its Bun stays out (spec §13.5).
 */
function ownRendererDigest(layout: AgentLayout, closure: readonly string[] = MAP_RENDERER_FILES, withBun = false): string | null {
  const files: { path: string; bytes: Uint8Array }[] = [];
  const sources = closure.map(file => ({ file, path: join(layout.agentDir, file) }));
  if (withBun) sources.push({ file: AUDIT_ROTATOR_BUN, path: layout.bunBin });
  for (const { file, path } of sources) {
    let bytes: Buffer | null = null;
    try {
      onDescriptor(path, 0, (fd, stats) => {
        if (stats.isFile()) bytes = readFileSync(fd);
      });
    } catch {
      return null;
    }
    if (bytes === null) return null;
    files.push({ path: file, bytes });
  }
  return rendererDigest(files);
}

/** A regular file's bytes through an O_NOFOLLOW descriptor, or null (absent, a link, not a file, unreadable). */
function readNoFollow(path: string, max = Number.POSITIVE_INFINITY): Buffer | null {
  let bytes: Buffer | null = null;
  try {
    onDescriptor(path, 0, (fd, stats) => {
      if (stats.isFile() && stats.size <= max) bytes = readFileSync(fd);
    });
  } catch {
    return null;
  }
  return bytes;
}

/** A walked tree as agent_runtime.ts entries: package-relative ('' = the root), lstat type. */
function runtimeEntries(root: string, tree: readonly string[], paths: ReadonlyMap<string, PathFacts>): RuntimeTreeEntry[] {
  return tree.map(path => ({ rel: path === root ? '' : path.slice(root.length + 1), type: paths.get(path)?.type ?? 'other' }));
}

/** rendererDigest over the copy's file set read from agent_dir, plus bun_bin's bytes as `bun`; null when any is not readable whole. */
function runtimeDigest(agentDir: string, files: readonly string[], bun: Buffer | null): string | null {
  if (bun === null) return null;
  const read: { path: string; bytes: Uint8Array }[] = [{ path: AGENT_RUNTIME_BUN, bytes: bun }];
  for (const file of files) {
    const bytes = readNoFollow(join(agentDir, file));
    if (bytes === null) return null;
    read.push({ path: file, bytes });
  }
  return rendererDigest(read);
}

/** The instance runtime directory's entries, one level, lstat (never followed); none when it is absent or unlistable. */
function runtimeRootEntries(root: string): RuntimeRootEntry[] {
  const entries: RuntimeRootEntry[] = [];
  for (const name of listOrNull(root) ?? []) {
    const found = facts(join(root, name), true);
    if (found !== null) entries.push({ name, type: found.type });
  }
  return entries;
}

/** `current` as runtimeLinkVerdict judges it: its lstat, its text, and the lstat of what the text names beside it. */
function runtimeLinkFacts(link: string): RuntimeLinkFacts | null {
  const found = facts(link, true);
  if (found === null) return null;
  if (found.type !== 'symlink') return { type: found.type, uid: found.uid, text: null, named: null };
  let text: string;
  try {
    text = readlinkSync(link);
  } catch {
    return { type: found.type, uid: found.uid, text: null, named: null };
  }
  const named = text.includes('/') ? null : facts(join(dirname(link), text), true);
  return { type: found.type, uid: found.uid, text, named };
}

/** `current` judged, and what the version it names holds: its VERSION text and its Bun's bytes (none when no version serves). */
function observeServing(copy: ObservedCopyPaths, rootUid: number): { readonly facts: RootCopyObserved; readonly bun: Buffer | null } {
  const link = runtimeLinkVerdict(copy.link, runtimeLinkFacts(copy.link), rootUid, copy.label);
  const serving = link.active === null ? null : join(copy.root, link.active);
  const read = (name: string): Buffer | null => (serving === null ? null : readNoFollow(join(serving, name)));
  return {
    facts: { installed: read(AGENT_RUNTIME_VERSION_FILE)?.toString('utf8') ?? null, active: link.active, linkProblem: link.problem, entries: runtimeRootEntries(copy.root) },
    bun: read(AGENT_RUNTIME_BUN),
  };
}

/** One of root's code copies to observe: its real directory, its `current` link, whose it is (for the words). */
interface ObservedCopyPaths {
  readonly root: string;
  readonly link: string;
  readonly label: string;
}

/** The file set derived from agent_dir's walked tree (agent_runtime.ts runtimeFileSet), or why it cannot be. */
function observedRuntimeSet(layout: AgentLayout, agentTree: AgentTree, paths: Map<string, PathFacts>): { readonly files: readonly string[]; readonly problems: readonly string[] } {
  if (agentTree.incomplete !== null) return { files: [], problems: [`agent_dir could not be walked whole (${agentTree.incomplete})`] };
  return runtimeFileSet(runtimeEntries(layout.agentDir, agentTree.paths, paths), rel => readNoFollow(join(layout.agentDir, rel))?.toString('utf8') ?? null);
}

/**
 * ROOT'S AGENT RUNTIME COPY AS OBSERVED (plan.ts HostState.agentRuntime; agent_runtime.ts, RCZ-057 +
 * review finding 7): the file set derived from agent_dir's walked tree and its manifests, the digest
 * of that set and bun_bin, `current` judged (runtimeLinkVerdict) and the serving version's VERSION and
 * whether its `bun` already holds bun_bin's bytes (so a code-only upgrade restarts the agent, never
 * v2), and the instance runtime directory's own entries (what a switch leaves is removed).
 */
function observeAgentRuntime(layout: AgentLayout, agentTree: AgentTree, paths: Map<string, PathFacts>, rootUid: number): NonNullable<HostState['agentRuntime']> {
  const serving = observeServing({ root: layout.agentRuntimeRoot, link: layout.agentRuntimeDir, label: "root's agent runtime copy" }, rootUid);
  const set = observedRuntimeSet(layout, agentTree, paths);
  if (set.problems.length > 0) return { ...serving.facts, files: null, problems: set.problems, ownDigest: null, bunCurrent: null };
  const bun = readNoFollow(layout.bunBin);
  return {
    ...serving.facts,
    files: set.files,
    problems: [],
    ownDigest: runtimeDigest(layout.agentDir, set.files, bun),
    bunCurrent: bun === null || serving.bun === null ? null : bun.equals(serving.bun),
  };
}

/**
 * EVERY FILE WHOSE CONTENT observeHost READS (never the credential, never the audit log): the
 * marker, our artifacts, the provision record and what it names, the host-map renderer's two
 * files, the audit rotator's VERSION, the fapolicyd rule file and its loaded record, the policy module's source — and what
 * observeSelinux reads. ONE list, exported, because on a fapolicyd host each of these is opened
 * by the instance's Bun and must be admitted (fapolicyd_instance.ts runtimeOpenClass: the census
 * of tests/init_run.test.ts judges this list beside init's own reads).
 */
export function observedContentPaths(layout: AgentLayout, artifactPaths: readonly string[], recordedFiles: readonly string[]): string[] {
  const mapManaged = layout.web.server === 'nginx' && layout.web.nginxMap === 'conf_d';
  return [
    layout.state.marker,
    ...artifactPaths,
    recordPath(layout),
    restartOwedPath(layout),
    ...recordedFiles,
    ...(mapManaged ? [join(layout.host.mapRendererRoot, IDENTITIES_FILE), join(layout.host.mapRendererDir, MAP_RENDERER_VERSION_FILE)] : []),
    join(layout.auditRotatorDir, AUDIT_ROTATOR_VERSION_FILE),
    join(layout.rulesApplierRoot, RULES_APPLIER_CONFIG_FILE),
    join(layout.rulesApplierDir, RULES_APPLIER_VERSION_FILE),
    join(layout.agentRuntimeDir, AGENT_RUNTIME_VERSION_FILE),
    ...(layout.fapolicyd === null ? [] : [layout.fapolicyd.rules, layout.fapolicyd.loaded]),
    selinuxModulePath(layout),
    join(SELINUX_CONFIG_DIR, 'config'),
    // The policy's path equivalences (EL's policy, `targeted`; another SELINUXTYPE's files are as much the host's own).
    ...Object.values(equivalenceFiles(join(SELINUX_CONFIG_DIR, 'targeted'))),
    '/proc/self/mountinfo',
    selinuxPaths(layout).stateFile,
  ];
}

/**
 * Every fact plan() judges: lstat facts of the watched paths and their ancestors, agent_dir's
 * whole tree (walkAgentTree — capped, links not entered), the accounts' uids and database
 * groups (`id -g` / `id -G`: the access rule's credentials), the groups, the units, and (spec
 * S9-S11, §5.9) the systemd version, the SELinux facts, the host-wide directories, the lock files,
 * the contributions, the renderer copy, the siblings' agent uids and the web-reference proof.
 */
/** The v2 scratch template's instances (plan.ts strayScratchClears); a listing that failed = not observed (no key). */
function observeScratchInstances(layout: AgentLayout, exec: ProvisionExec): Pick<HostState, 'scratchInstances'> {
  const listing = exec.scratchInstances(layout.v2.unit);
  return listing.code === 0 ? { scratchInstances: listedScratchInstances(listing.stdout, layout.v2.unit) } : {};
}

/** Undeclared contrib/ entries one run judges (SEC7-063); the rest wait for the next. */
const CONTRIB_SCAN_CAP = 1024;

export function observeHost(
  layout: AgentLayout,
  exec: ProvisionExec = provisionExec(),
  options: HostDoorOptions = {},
): HostState {
  const trustRoot = options.trustRoot ?? '/';
  const readText = options.readText ?? readOrNull;
  const paths = new Map<string, PathFacts>();
  const contents = new Map<string, string | null>();
  const artifacts = renderAll(layout, PENDING_FACTS, options.renderers ?? RENDERERS);
  const artifactPaths = artifacts.map(art => art.path);
  const extra = extraDirectories(layout);
  const identitiesPath = join(layout.host.mapRendererRoot, IDENTITIES_FILE);
  const validatedMarkers = artifacts
    .filter(art => art.validate === 'web' || art.validate === 'fpm')
    .flatMap(art => [`${art.path}${BACKUP_SUFFIX}`, `${art.path}${CREATED_SUFFIX}`]);
  const watched = [
    ...layout.directories.map(dir => dir.path),
    ...extra.map(dir => dir.path),
    ...extra.filter(dir => dir.hostWide).map(dir => hostDirTemp(dir.path)),
    ...hostLockFiles(layout).map(file => file.path),
    layout.state.marker,
    join(layout.rulesApplierRoot, RULES_APPLIER_CONFIG_FILE),
    layout.serviceTokenPath,
    layout.state.auditFile,
    ...mediaRulesPaths(layout).flatMap(paths => [paths.live, ...paths.companions]),
    v2EnvPath(layout),
    ...artifactPaths,
    ...validatedMarkers,
    layout.web.configtestBin,
    ...(layout.v1 === null ? [] : [layout.v1.phpBin]),
    layout.bunBin,
    layout.agentDir,
    layout.agentEntry,
    agentScratchPath(layout),
    ...agentDevDependencyPaths(layout),
  ];
  if (layout.site?.v1 != null) watched.push(layout.site.v1.fpm.bin);
  // The media backend (layout.media.backend): its httpd and configuration run under sudo as root.
  if (layout.media.backend !== null) watched.push(layout.media.backend.httpd, layout.media.backend.config);
  // fapolicyd (layout.fapolicyd): the instance's rule file, judged and read like an artifact; the
  // retired trust oneshot's record; and every directory a rule names a Bun under (judged root's alone).
  if (layout.fapolicyd !== null) watched.push(layout.fapolicyd.rules, layout.fapolicyd.legacyResult, layout.fapolicyd.loaded, ...instanceRuntimeDirs(layout).map(runtime => runtime.dir));
  else watched.push(fapolicydLoadedPath(layout));
  // The SELinux policy module's source (selinux_module.ts): judged and read like an artifact.
  const moduleSource = selinuxModulePath(layout);
  watched.push(moduleSource);
  // The provision record (retire.ts) and everything it names: what a retirement judges and removes.
  const record = recordPath(layout);
  const recordFacts = facts(record, true);
  const recorded = recordWatch(parseRecord(recordFacts?.type === 'file' ? readOrNull(record) : undefined) ?? { v: 1, artifacts: [], trees: [] });
  // A v2 unit under a former name (retire.ts formerV2Unit): read, so that plan() can tell it is this instance's.
  const formerUnit = formerV2Unit(layout, facts(layout.envFile)?.type === 'file' ? readOrNull(layout.envFile) : undefined);
  const formerUnits = formerUnit === null ? [] : [formerUnit.path];
  watched.push(record, ...recorded.paths, ...formerUnits);
  // Relabel targets the plan does not create (spec S9): a shared media root.
  if (layout.media.root !== null) watched.push(layout.media.root);
  const mapManaged = layout.web.server === 'nginx' && layout.web.nginxMap === 'conf_d';
  if (mapManaged) watched.push(identitiesPath);
  const observed = new Set<string>([trustRoot]);
  for (const path of watched) {
    observed.add(path);
    for (const dir of ancestorsBelow(path, trustRoot)) observed.add(dir);
  }
  for (const path of observed) {
    const found = facts(path);
    if (found) paths.set(path, found);
  }
  const agentTree = walkAgentTree(layout.agentDir, options.agentTreeCap ?? AGENT_TREE_WALK_CAP, paths);
  for (const path of observedContentPaths(layout, artifactPaths, [...recorded.files, ...formerUnits])) {
    if (paths.get(path)?.type === 'file') contents.set(path, readOrNull(path));
  }
  // The media include may be the agent's own (plan.ts takeOverMediaRules): never through a link, never past its bound.
  for (const { live } of mediaRulesPaths(layout)) if (paths.has(live)) contents.set(live, readNoFollow(live, MAX_RULES_BYTES)?.toString('utf8') ?? null);
  const users = new Map<string, number>();
  // No v1 account on a v2-only instance.
  const accounts = [layout.identity.agentUser, ...(layout.v1 === null ? [] : [layout.v1.user]), layout.identity.v2User];
  // The polkit daemon's account: the owner of EL's polkit rules directory (plan.ts POLKIT_DAEMON_USER).
  // RCZ-059: the media backend's account and group are the WORK installer's (layout.media.backend):
  // plan judges their existence and the rulesBackend row's ownership reads the group's gid, so both
  // are looked up like our own — never assumed absent (which refused every backend topology).
  const backend = layout.media.backend;
  // Q5: the web server's account joins the v2 socket group — its database groups say whether it has.
  const web = layout.v2.webAccount === null ? [] : [layout.v2.webAccount];
  for (const name of ['root', ...accounts, POLKIT_DAEMON_USER, ...(backend === null ? [] : [backend.user]), ...web]) {
    const id = exec.userId(name);
    if (id !== null) users.set(name, id);
  }
  const accountGroups = new Map<string, AccountGroups>();
  for (const name of [...accounts, ...web]) {
    const found = users.has(name) ? exec.userGroups(name) : null;
    if (found) accountGroups.set(name, Object.freeze({ primary: found.primary, all: Object.freeze([...found.all]) }));
  }
  const groups = new Map<string, number>();
  const groupNames = ['root', PUBHOST_GROUP, layout.identity.v2Group, layout.v2.socketGroup];
  if (layout.identity.engineGroup !== null) groupNames.push(layout.identity.engineGroup);
  if (backend !== null) groupNames.push(backend.group);
  for (const name of groupNames) {
    const id = exec.groupId(name);
    if (id !== null) groups.set(name, id);
  }
  const units = new Map<string, UnitFacts>();
  // The managed units (their NeedDaemonReload: a reload an interrupted apply did not run) and the timer's state.
  const unitNames = [...managedUnitNames(layout)];
  if (layout.site !== null) unitNames.push(layout.web.unit);
  if (layout.site?.v1 != null) unitNames.push(layout.site.v1.fpm.unit);
  unitNames.push(...recorded.units);
  for (const unit of new Set(unitNames)) units.set(unit, exec.unitState(unit));
  // The audit trail's attribute: probed (an O_NOFOLLOW write-open, never a write), never read.
  const appendOnly = new Set<string>();
  const probe = options.appendOnlyProbe ?? probeAppendOnly;
  if (paths.get(layout.state.auditFile)?.type === 'file' && probe(layout.state.auditFile) === 'append_only') {
    appendOnly.add(layout.state.auditFile);
  }
  const version = exec.systemdVersion();
  const systemdVersion = version.code === 0 ? parseSystemdVersion(version.stdout) : null;
  const exists = (path: string): boolean => facts(path, true) !== null;
  const selinux = observeSelinux(layout, exec, readText, exists);
  let siblings: SiblingFacts[] | undefined;
  if (options.siblings !== undefined) {
    siblings = options.siblings.map(sibling => ({
      layout: sibling.layout,
      agentUid: exec.userId(sibling.layout.identity.agentUser),
      ...(selinux.mode === 'absent' ? {} : { mediaLabelable: mediaLabelable(sibling.layout, readText) }),
    }));
  }
  let contributions: ContributionFacts[] | undefined;
  // root's uid: the owner every root copy's `current` must have (runtimeLinkVerdict).
  const rootUid = exec.userId('root') ?? 0;
  let renderer: HostState['renderer'];
  let hostMap: HostState['hostMap'];
  if (mapManaged) {
    contributions = [];
    try {
      // SEC7-063: the lstat work of one run is capped — but never for the DECLARED names (RDA-492: a
      // flood that sorts first hid this instance's own contribution, and root wrote an empty one over it).
      const own = [layout, ...(options.siblings ?? []).map(sibling => sibling.layout)].map(each => `${each.instance}.json`);
      const others = readdirSync(layout.host.nginxContribDir).sort().filter(name => !own.includes(name));
      for (const name of [...own, ...others.slice(0, CONTRIB_SCAN_CAP)]) {
        const found = facts(join(layout.host.nginxContribDir, name), true);
        if (found) contributions.push({ name, type: found.type, uid: found.uid });
      }
    } catch (error) {
      // Absent: created by this plan, every name is free. Unlistable: not observed.
      if (errno(error) !== 'ENOENT') contributions = undefined;
    }
    const copy = { root: layout.host.mapRendererRoot, link: layout.host.mapRendererDir, label: "root's host map renderer copy" };
    renderer = { ...observeServing(copy, rootUid).facts, ownDigest: ownRendererDigest(layout) };
    hostMap = {
      live: facts(join(layout.host.nginxMapDir, HOST_MAP_FILE), true)?.type === 'file',
      result: readOrNull(join(layout.host.nginxMapDir, HOST_MAP_RESULT_FILE)),
      bindings: readOrNull(join(layout.host.nginxMapDir, HOST_MAP_BINDINGS_FILE)),
    };
  }
  const auditRotator: HostState['auditRotator'] = {
    ...observeServing({ root: layout.auditRotatorRoot, link: layout.auditRotatorDir, label: "root's audit rotator copy" }, rootUid).facts,
    ownDigest: ownRendererDigest(layout, AUDIT_ROTATOR_FILES, true),
  };
  const rulesApplier: HostState['rulesApplier'] = {
    ...observeServing({ root: layout.rulesApplierRoot, link: layout.rulesApplierDir, label: "root's rules applier copy" }, rootUid).facts,
    ownDigest: ownRendererDigest(layout, RULES_APPLIER_FILES, true),
  };
  const agentRuntime = observeAgentRuntime(layout, agentTree, paths, rootUid);
  const isFile = (path: string): boolean => facts(path, true)?.type === 'file';
  const webReference = layout.site === null ? null : observeWebReference(layout, exec, isFile);
  // fapolicyd: the daemon's state, and its own group (a rule file it regrouped is not drift).
  const fapolicyd: HostState['fapolicyd'] =
    layout.fapolicyd === null
      ? undefined
      : { daemonActive: exec.unitState('fapolicyd').active, gid: exec.groupId(FAPOLICYD_GROUP), bunDirEntries: listOrNull(dirname(layout.bunBin)) };
  return {
    trustRoot,
    appendOnly,
    paths,
    contents,
    users,
    groups,
    units,
    accountGroups,
    agentTree,
    systemdVersion,
    selinux,
    ...(siblings === undefined ? {} : { siblings }),
    ...(contributions === undefined ? {} : { contributions }),
    ...(renderer === undefined ? {} : { renderer }),
    auditRotator,
    rulesApplier,
    agentRuntime,
    ...(hostMap === undefined ? {} : { hostMap }),
    ...(fapolicyd === undefined ? {} : { fapolicyd }),
    ...observeScratchInstances(layout, exec),
    v2Move: observeV2Move(v2MovePaths(layout), V2_MOVE_READER),
    webReference,
  };
}
