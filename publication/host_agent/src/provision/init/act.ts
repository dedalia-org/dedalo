/**
 * ACT (spec §5, §7) — `executeItems(items, ctx)` runs the confirmed items, in the order compare
 * gave them (§4.3, dependency order), under the instance lock the caller holds, with one
 * journal. Each action records `begin` BEFORE it acts and `done`, `noop`, `failed` or
 * `rolled_back` after; the first failure stops the run (later items are `not reached`).
 *
 *   - IDEMPOTENT: just before acting, the single fact the action changes is re-observed; when it
 *     is already right the record is `noop` and nothing is touched.
 *   - DECIDES NOTHING: an item that is still a `decision` (or a `right` one) never reaches an
 *     action here — `--yes`, a typed answer, `--decide` are run.ts's; an unresolved decision
 *     handed to act is REFUSED before anything runs (the second wall behind the report).
 *   - ACCOUNTS (§5.1) and SELinux BOOLEANS (§5.3) are created/set ONLY here: this file is the one
 *     caller of the InitExec creators and of setsebool (tests/init_account_door.test.ts).
 *   - SECRETS (§5.8): the API configs are rendered from the templates with values typed before
 *     the first `begin` (ctx.secrets), written root 0600 temp → chown → chmod → rename, and
 *     journaled as `{exists, uid, gid, mode}` only — journal_format.ts refuses anything else.
 *   - OPERATOR FILES (§5.10): act re-reads the vhost (realpath, then the bytes) and refuses when
 *     its sha is not the one shown (TOCTOU); it computes `after` HERE with web_edit.ts's pure
 *     edits (ctx.ports.webEdit) from those re-read bytes, then hands the transaction (backup,
 *     write, configtest, reload, rollback — under the host web lock) to web_txn (ctx.ports).
 *
 * `resumeOpen(open, ctx)` (§7 `--resume`) closes the `begin` records an earlier run left open:
 * code trees restored, operator files settled by their sha (configtest+reload, or restore),
 * temps removed, the rest left to the re-run (every action is idempotent; correctness never
 * depends on the journal).
 *
 * The packages this one calls but does not own come in as ctx.ports (typed here, wired by
 * run.ts at integration): P5's Bun install, P6's operator-file transaction and map seed and
 * web_edit.ts, P7's B4/B5, cli.ts's in-process `apply`.
 */
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { parseEnvFile } from '../../env_file';
import { semanageImport } from '../apply';
import { AUDIT_ROTATOR_FILES } from '../audit_rotator';
import type { AdminProvisionRequest, InitExec, ProvisionExec, RestoreconTarget } from '../exec_contract';
import { MARIADB_LOCAL_HOST, NOLOGIN_SHELLS, SELINUX_READ_ONLY_BOOLEANS } from '../exec_contract';
import { fapolicydRulesPath, isOurFapolicydRules, RECOMMENDED_RUNTIME_ROOT } from '../fapolicyd_rules';
import { MAP_RENDERER_FILES } from '../host_map_renderer';
import type { AgentLayout, HostDeclaration, WebServer } from '../layout';
import { ABSOLUTE_PATH_PATTERN, canonicalDeclaration, dedicatedEngineGroup, HOME_ROOT_MODE, initFapolicydRulesName, MODES } from '../layout';
import type { LockHandle } from '../lock';
import { packageHeaderProblem } from '../pairing_package';
import type { PathFacts, PinExpectation } from '../plan';
import { selinuxPaths } from '../plan';
import { rootProgramProblem } from '../root_program';
import { RULES_APPLIER_FILES } from '../rules_applier';
import { v2MovePaths } from '../v2_move';
import type { V1Values, V2Values } from './api_config';
import { ApiConfigRefused, renderV1Config, renderV2Env, verifyV2RoundTrip } from './api_config';
import { installScriptWhole, KEPT_DIR_NAME, KEPT_INSTALL_NAME, MARIADB_TCP_PORT, MARIADB_UNIT, MARIADB_UNIT_NAMES, STAGE_DIR_NAME } from './constants';
import { mariadbNotReached, parseDatabases } from './grants';
import { ensureDir, INIT_TEMP_SUFFIX, initTempPath } from './host_io';
import { shellWord } from './item_rules';
import { restartByHandLine } from './item_text';
import type { Journal } from './journal';
import { JournalFormatError } from './journal_format';
import { processGroupsOf } from './observe';
import { PAIRING_PACKAGE_MODE } from './pair';
import { groupHolders, parseGroup, parsePasswd } from './parse/accounts';
import { parseUnitShow } from './parse/systemd';
import type { TreeReader, TreeWriter } from './tree_copy';
import { commitTree, installTree, newPathOf, prevPathOf, restoreTree, treeDigest } from './tree_copy';
import type { GroupRow, InitAction, InitIo, Item, JournalRecord, PairInvocation, SelinuxMode } from './types';
import type { OperatorFileText } from './web_edit';
import { operatorFileText } from './web_edit';
import { configtestLines, disableModulesAgain, hostMapSeedFiles, modulesToDisable, seedAfterSha } from './web_txn';

/* ── the ports (other packages' modules, wired at integration) ───────────────────────── */

/** web_edit.ts (P6) — the day-0 signatures (spec §2.1): pure text edits, idempotent, CRLF-preserving. */
export interface WebEdit {
  insertApacheReference(text: string, instance: string, includePath: string, atLine?: number): string;
  insertNginxReference(text: string, instance: string, includePath: string, atLine?: number): string;
  removeManualLines(text: string, lines: readonly number[]): string;
}

/** What act hands the operator-file transaction (web_txn.editOperatorFile, P6, spec §5.10). */
export interface OperatorEditRequest {
  readonly item: string;
  /** The realpath act re-read. */
  readonly target: string;
  readonly beforeSha: string;
  readonly after: Uint8Array;
  readonly afterSha: string;
  readonly server: WebServer;
  /** `<INIT_BASE>/<instance>/backup/<seq>-<basename>` (0600), chosen by act and journaled. */
  readonly backup: string;
  /** Debian: the modules to a2enmod inside the same transaction (the ones absent before). */
  readonly mods: readonly string[];
}

export interface TxnResult {
  readonly outcome: 'done' | 'rolled_back' | 'failed';
  /** One of OUR sentences (never file content). */
  readonly reason?: string;
  /** The web server's own configtest lines when it refused (web_txn.ts configtestLines): shown, never journaled. */
  readonly configtestSaid?: readonly string[];
  readonly exit1?: number;
  readonly exit2?: number;
  readonly modsEnabled?: readonly string[];
}

/** The hand-map migration (nginx_map_seed, spec §5.10), one transaction under the host web lock. */
export interface MapSeedRequest {
  readonly item: string;
  readonly target: string;
  readonly beforeSha: string;
  readonly standalone: boolean;
  readonly backup: string;
  /** The files the seed creates (removed again on failure / by resume). */
  readonly seeded: readonly string[];
  /**
   * The sha of what the hand-map file holds once seeded (web_txn.seedAfterSha: the kept lines of a
   * mixed file, the include when it sat at the include's path), null when the file goes. Journaled
   * in the begin so `--resume` recognises a rewrite that finished before a crash (RCZ-184).
   */
  readonly afterSha: string | null;
}

export interface PortResult {
  readonly outcome: 'done' | 'noop' | 'failed' | 'refused';
  readonly reason?: string;
  /** What the journal keeps of a step that ended well (the closed keys of journal_format.ts). */
  readonly detail?: Record<string, unknown>;
}

export interface BunInstallRequest {
  readonly archive: string;
  readonly sums: string | null;
  readonly asset: string;
  readonly pin: string;
  readonly table: string;
  readonly target: string;
}

export interface ActPorts {
  readonly webEdit: WebEdit;
  /** web_txn.editOperatorFile (P6). */
  editOperatorFile(request: OperatorEditRequest): TxnResult;
  /** The nginx_map_seed transaction (P6 web_txn + P8 renderHostMap). */
  seedNginxMap(request: MapSeedRequest): TxnResult;
  /** bun_install.ts installBun (P5): verify, unzip, version, atomic write. */
  installBun(request: BunInstallRequest): PortResult;
  /** cli.ts `run(['apply', instance], {deps, out, err, lockHeld})`: its exit code. */
  runApply(instance: string): number;
  /** parseDeclaration + declarationTrustProblems + siblingProblems of the body about to be written. */
  declarationProblems(body: string): readonly string[];
  /** verify.ts verifyAgent (P7, B4). */
  verifyAgent(): PortResult;
  /** pair.ts (P7, B5): the invocation plus the token it reads itself. */
  pair(invocation: Omit<PairInvocation, 'token'>): PortResult;
  /**
   * pair.ts writePairingPackage (B5, two machines): seals and writes the package, then shows its
   * passphrase ONCE on the terminal. The result never carries the passphrase (it is journaled).
   */
  pairPackage(action: Extract<InitAction, { kind: 'pair_package' }>): PortResult;
}

/* ── the context ──────────────────────────────────────────────────────────────────── */

export interface ActContext {
  readonly instance: string;
  /** The final declaration's layout. */
  readonly layout: AgentLayout;
  /** `<INIT_BASE>/<instance>` (the lock directory: root's own, proven by the instance lock). */
  readonly initDir: string;
  readonly io: InitIo;
  readonly exec: ProvisionExec & InitExec;
  readonly journal: Journal;
  /** lstat, never following a link (production: host_io.ts lstatFacts; the FakeHost's own in tests). */
  readonly lstat: (path: string) => PathFacts | null;
  /** realpath, or null (an operator file is edited at its realpath only). */
  readonly realpath: (path: string) => string | null;
  /** The filesystem type holding a path (parse/mounts.ts fsTypeOf over /proc/self/mountinfo). */
  readonly fsTypeOf: (path: string) => string | null;
  readonly tree: { readonly reader: TreeReader; readonly writer: TreeWriter };
  /** The host web lock (lock.ts acquireHostLockSync('web', …)): held around every configtest+reload act runs itself. */
  readonly webLock: () => LockHandle;
  readonly selinux: {
    readonly mode: SelinuxMode;
    /** selinux.ts REMOVABLE_SELINUX_TYPES (P6): the closed type set a `-d` import line may name (ours and the retired). */
    readonly types: readonly string[];
    /** The `A(/.*)?` rule is already registered (a re-run): restorecon the new agent tree after the swap. */
    readonly agentRuleRegistered: boolean;
  };
  /** The OS row's package family: a2enmod/a2dismod are Debian-only. */
  readonly family: 'debian' | 'el';
  /** Typed BEFORE the first begin (spec §1.2 TTY); absent = nothing typed (no TTY, or aborted). */
  readonly secrets: {
    readonly v2?: V2Values;
    readonly v1?: V1Values;
    /** What init creates in MariaDB itself before it writes the files (api_ask.ts ApiTyped.provision); absent on the by-hand path. */
    readonly provision?: AdminProvisionRequest;
  };
  /** Who "root" is for what act creates (0:0 in production; a scratch gate's own ids). */
  readonly root?: { readonly uid: number; readonly gid: number };
  readonly ports: ActPorts;
  readonly sleepSync: (ms: number) => void;
}

/* ── the report ───────────────────────────────────────────────────────────────────── */

export type ActStatus = 'done' | 'noop' | 'failed' | 'rolled_back' | 'refused' | 'not_reached';

export interface ActOutcome {
  readonly item: string;
  readonly status: ActStatus;
  /** One line. Never a secret, never file content. */
  readonly detail: string;
  /** What the program that refused printed (the web server's configtest), shown under the line as it said it. */
  readonly said?: readonly string[];
  /** What only the operator can do so that this step goes through (C11 S1#5): listed under "needs your action". */
  readonly yours?: OperatorAction;
}

/** Something only the operator can do, with its commands (a failed step's remedy). */
export interface OperatorAction {
  readonly title: string;
  readonly commands: readonly string[];
}

export interface ActReport {
  readonly ok: boolean;
  /** 0 ok, 3 refused, 4 failed (cli.ts EXIT). */
  readonly exit: 0 | 3 | 4;
  readonly outcomes: readonly ActOutcome[];
  /**
   * Commands that UNDO what these items changed, newest first, whether they all finished or not:
   * the run acts in more than one call, and a later one may fail (RDA-1738). run.ts prints them
   * only for a run that did not finish — for an
   * operator who abandons the install, never steps of it: a re-run keeps those changes and goes on
   * (C8 campaign S4 F3: printed under "still to do", they read as steps, and running them undid two
   * decisions just taken). run.ts prints them under their own heading.
   */
  readonly undoIfAbandoned: readonly string[];
}

const EXIT_OK = 0;
const EXIT_REFUSED = 3;
const EXIT_FAILED = 4;

/** The active poll after a restart or reload (spec §5.7, §5.9: 5 s). */
export const ACTIVE_POLL = Object.freeze({ tries: 10, intervalMs: 500 });
/** The filesystems a home may not be given to root on (spec S6). */
export const NETWORK_FILESYSTEMS: readonly string[] = Object.freeze(['nfs', 'nfs4', 'cifs', 'smb3', 'autofs']);
export const BACKUP_DIR_NAME = 'backup';
/**
 * The declared bun_bin/agent_dir as root's kept install.sh reads them back from the declaration on
 * every run (install.sh decl_path_value + SAFE_PATH_RE; owner ruling 2026-12-17, Q12): keep_ref
 * refuses to keep a copy that could not read them.
 */
export const RERUN_PATH_PATTERN = /^\/[A-Za-z0-9._/-]+$/;

/**
 * Records the command that takes a change back, AT the change (printed newest first when the run does
 * not finish): a step that then fails has already said what it left behind (RDA-1698).
 */
type RecordUndo = (line: string) => void;

/** A refusal (exit 3) or a failure (exit 4), with its one line and the journal detail. */
class StepError extends Error {
  readonly refused: boolean;
  readonly detail: Readonly<Record<string, unknown>>;
  readonly rolledBack: boolean;
  /** Lines a program printed that the operator must see (a web server's configtest error): shown under the outcome, never journaled. */
  readonly said: readonly string[];
  readonly yours: OperatorAction | null;
  constructor(message: string, options: { refused?: boolean; detail?: Record<string, unknown>; rolledBack?: boolean; said?: readonly string[]; yours?: OperatorAction } = {}) {
    super(message);
    this.name = 'StepError';
    this.refused = options.refused ?? false;
    this.detail = options.detail ?? {};
    this.rolledBack = options.rolledBack ?? false;
    this.said = options.said ?? [];
    this.yours = options.yours ?? null;
  }
}

interface StepDone {
  readonly outcome: 'done' | 'noop';
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly line?: string;
  /** What this step created, each with the command that takes it back (oldest first; printed newest first). */
  readonly undo?: readonly string[];
}

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function firstLine(text: string): string {
  return (text.split('\n').find(line => line.trim() !== '') ?? '').slice(0, 200);
}

function rootIds(ctx: ActContext): { uid: number; gid: number } {
  return ctx.root ?? { uid: 0, gid: 0 };
}

function octal(mode: number): string {
  return `0${(mode & 0o7777).toString(8)}`;
}

function isNetworkFs(type: string | null): boolean {
  return type !== null && (NETWORK_FILESYSTEMS.includes(type) || type.startsWith('fuse.'));
}

/* ── accounts (§5.1) — the ONLY caller of the creators ───────────────────────────── */

/** The first real file among the nologin shells (spec §5.1). */
function nologinShell(ctx: ActContext): string {
  const shell = NOLOGIN_SHELLS.find(path => ctx.lstat(path)?.type === 'file');
  if (shell === undefined) throw new StepError(`no nologin shell on this host (${NOLOGIN_SHELLS.join(', ')})`);
  return shell;
}

/** exit 0 = present, 2 = absent (getent); anything else is unknown and stops the run. */
function lookup(result: { code: number }, what: string, name: string): boolean {
  if (result.code === 0) return true;
  if (result.code === 2) return false;
  throw new StepError(`getent ${what} ${name} exited ${result.code}: cannot tell whether it exists`);
}

function createAccount(
  ctx: ActContext,
  kind: 'group' | 'user',
  name: string,
  create: () => { code: number; stderr: string; stdout: string },
): StepDone {
  const exists = () =>
    kind === 'group' ? lookup(ctx.exec.groupLookup(name), 'group', name) : lookup(ctx.exec.passwdLookup(name), 'passwd', name);
  if (exists()) return { outcome: 'noop', detail: { name } };
  const result = create();
  if (result.code === 0) return { outcome: 'done', detail: { name } };
  // useradd 9 (name in use) / 4 (uid in use): another process raced us — re-observe.
  if ((result.code === 9 || result.code === 4) && exists()) return { outcome: 'noop', detail: { name, exit: result.code } };
  throw new StepError(`${kind === 'group' ? 'groupadd' : 'useradd'} ${name} exited ${result.code}: ${firstLine(result.stderr) || firstLine(result.stdout) || 'no output'}`, {
    detail: { name, exit: result.code },
  });
}

/* ── the agent's socket group on one machine (owner decision 2026-11-29) ───────────── */

/** `getent group <name>`: its row, or null when absent. */
function groupRow(ctx: ActContext, name: string): GroupRow | null {
  const result = ctx.exec.groupLookup(name);
  if (!lookup(result, 'group', name)) return null;
  return parseGroup(result.stdout)[0] ?? null;
}

/** Everybody who holds `group` now (re-observed), or null when it does not exist. */
function holdersNow(ctx: ActContext, group: string): { readonly gid: number; readonly holders: readonly string[] } | null {
  const row = groupRow(ctx, group);
  if (row === null) return null;
  const passwd = ctx.exec.passwdDb();
  if (passwd.code !== 0) throw new StepError(`getent passwd exited ${passwd.code}: cannot tell who is in '${group}'`);
  return { gid: row.gid, holders: groupHolders(group, parsePasswd(passwd.stdout), [row]) ?? [] };
}

/** `getent passwd` holds `user` now (re-observed). */
function accountExists(ctx: ActContext, user: string): boolean {
  const passwd = ctx.exec.passwdDb();
  if (passwd.code !== 0) throw new StepError(`getent passwd exited ${passwd.code}: cannot tell whether ${user} exists`);
  return parsePasswd(passwd.stdout).some(row => row.name === user);
}

function mustSucceed(result: { code: number; stderr: string; stdout: string }, what: string, detail: Record<string, unknown>): void {
  if (result.code === 0) return;
  throw new StepError(`${what} exited ${result.code}: ${firstLine(result.stderr) || firstLine(result.stdout) || 'no output'}`, { detail: { ...detail, exit: result.code } });
}

/** The running main process of `unit` holds gid `gid`; null when no process of it can be read. */
function processHolds(ctx: ActContext, unit: string, gid: number): boolean | null {
  const mainPid = /^MainPID=(.*)$/m.exec(ctx.exec.unitShow(unit).stdout)?.[1];
  const held = processGroupsOf(ctx.io, mainPid);
  return held === null ? null : held.includes(gid);
}

/**
 * After a restart: the new main process holds the group (or cannot be read). Polled: systemd
 * reports the unit active while its main process is still the forked child that has not taken
 * the account yet (Type=simple: root, no groups, for some milliseconds) — one early read would
 * call a restart that worked a failure.
 */
function holdsAfterRestart(ctx: ActContext, unit: string, gid: number): boolean {
  for (let attempt = 0; attempt < ACTIVE_POLL.tries; attempt += 1) {
    if (processHolds(ctx, unit, gid) !== false) return true;
    if (attempt < ACTIVE_POLL.tries - 1) ctx.sleepSync(ACTIVE_POLL.intervalMs);
  }
  return false;
}

/**
 * Restart the work system so that the RUNNING Dédalo has the group — only when it runs and does
 * not have it. What happened, in the operator's words.
 */
function restartForGroup(ctx: ActContext, action: Extract<InitAction, { kind: 'engine_group' }>, gid: number): { readonly restarted: boolean; readonly line: string } {
  const unit = action.unit;
  const byHand = restartByHandLine(action.user, action.group);
  if (unit === null) return { restarted: false, line: byHand };
  if (!ctx.exec.unitState(unit).active) return { restarted: false, line: `${unit} is not running: it has the group when it is next started (systemctl start ${unit})` };
  if (processHolds(ctx, unit, gid) === true) return { restarted: false, line: `${unit} already runs with the group` };
  mustSucceed(ctx.exec.restartWorkUnit(unit), `systemctl restart ${unit}`, { unit });
  if (!pollActive(ctx, unit)) throw new StepError(`${unit} is not active after its restart; see journalctl -u ${unit} --since -2min -o cat`, { detail: { unit } });
  if (!holdsAfterRestart(ctx, unit, gid)) {
    throw new StepError(`${unit} was restarted and still runs without the group '${action.group}': check User= and Group= in its service file (systemctl cat ${unit})`, { detail: { unit } });
  }
  return { restarted: true, line: `restarted ${unit}` };
}

/**
 * Create the dedicated group when it is absent, add the ONE account, restart Dédalo. Re-observed
 * first: a group somebody else already holds is refused, by name, and NOTHING is changed — a
 * member is never removed, and no other account or group is touched (the exec doors admit only
 * `<account>_pubagent` and only that account into it).
 */
function engineGroupStep(ctx: ActContext, action: Extract<InitAction, { kind: 'engine_group' }>, undo: RecordUndo): StepDone {
  const { group, user } = action;
  if (action.installAccounts.includes(user)) {
    throw new StepError(`${user} is one of the accounts of this install (${action.installAccounts.join(', ')}): init never puts it in the group that may reach the agent, and nothing was changed`, {
      refused: true,
      detail: { group, user },
    });
  }
  const before = holdersNow(ctx, group);
  const others = (before?.holders ?? []).filter(name => name !== user);
  if (others.length > 0) {
    throw new StepError(
      `the group '${group}' is also held by ${others.map(name => `'${name}'`).join(', ')}: init never takes an account out of a group, and nothing was changed. Take ${others.length === 1 ? 'it' : 'them'} out yourself (gpasswd -d <account> ${group}), then run init again`,
      { refused: true, detail: { group, others } },
    );
  }
  const created = before === null;
  const joins = before === null || !before.holders.includes(user);
  // Before anything changes: init creates and fills ONLY the account's own dedicated group (the
  // doors hold the same rule; a half-done change — the group created, the join refused — never starts).
  if (joins && dedicatedEngineGroup(user) !== group) {
    throw new StepError(`init creates and fills only a group it keeps for one account (${dedicatedEngineGroup(user) ?? 'none for this account'}), never '${group}': nothing was changed`, {
      refused: true,
      detail: { group, user },
    });
  }
  // The account must exist BEFORE the group is created: a usermod that then fails on a missing
  // account would leave the group half-done (created, holding nobody).
  if (joins && !accountExists(ctx, user)) {
    throw new StepError(`the account ${user} does not exist on this server (getent passwd ${user}): nothing was changed. Name the account that runs Dédalo in the draft, then run init again`, {
      refused: true,
      detail: { group, user },
    });
  }
  if (created) {
    mustSucceed(ctx.exec.engineGroupCreate(group), `groupadd ${group}`, { group });
    undo(`groupdel ${group}`);
  }
  const joined = joins;
  if (joined) {
    mustSucceed(ctx.exec.engineGroupJoin(group, user, action.installAccounts), `usermod -aG ${group} ${user}`, { group, user });
    undo(`gpasswd -d ${user} ${group}`);
  }
  const after = created || joined ? holdersNow(ctx, group) : before;
  if (after === null || after.holders.length !== 1 || after.holders[0] !== user) {
    throw new StepError(`'${group}' does not hold ${user} alone after the change (getent group ${group})`, { detail: { group, user } });
  }
  const restart = restartForGroup(ctx, action, after.gid);
  const did = [...(created ? [`created ${group}`] : []), ...(joined ? [`added ${user} to it (no other account)`] : []), restart.line];
  const changed = created || joined || restart.restarted;
  return {
    outcome: changed ? 'done' : 'noop',
    detail: { group, user, created, joined, restarted: restart.restarted, ...(action.unit === null ? {} : { unit: action.unit }) },
    ...(changed || action.unit === null ? { line: did.join('; ') } : {}),
  };
}

/* ── paths (§5.2) ─────────────────────────────────────────────────────────────────── */

/** The one item that gives a directory init did not create to root (decision B): its target metadata is fixed. */
export const HOME_ROOT_ITEM = 'home.root';

function pathMeta(ctx: ActContext, item: Item, action: Extract<InitAction, { kind: 'path_meta' }>, undo: RecordUndo): StepDone {
  if (item.id === HOME_ROOT_ITEM) {
    const { uid, gid } = rootIds(ctx);
    if (action.uid !== uid || action.gid !== gid || action.mode !== HOME_ROOT_MODE || ctx.layout.site?.home !== action.path) {
      throw new StepError(`home.root must make the site home ${ctx.layout.site?.home ?? '(none: no site)'} root:root ${octal(HOME_ROOT_MODE)}, nothing else`, { refused: true });
    }
  }
  const facts = ctx.lstat(action.path);
  if (facts === null) throw new StepError(`'${action.path}' does not exist`);
  if (facts.type === 'symlink') throw new StepError(`'${action.path}' is a symbolic link — never given to root`, { refused: true });
  // The API config files (compare.ts api_config.*: a file in the state tree's `shared/`) are the one
  // file this step fixes, and only through the pinned parent (sharedPin); every other target is a directory.
  const pin = sharedPin(ctx, action.path);
  const fileAllowed = item.id.startsWith('api_config.') && pin !== undefined;
  if (facts.type !== 'dir' && !(fileAllowed && facts.type === 'file')) {
    throw new StepError(`'${action.path}' is a ${facts.type}, not a directory`, { refused: true });
  }
  const parent = dirname(action.path);
  const parentFacts = ctx.lstat(parent);
  // SEC7-172: reject group- AND world-writable parent directories (0o022, not 0o002).
  if (parentFacts?.type !== 'dir' || (parentFacts.uid !== 0 && parentFacts.uid !== rootIds(ctx).uid) || (parentFacts.mode & 0o022) !== 0) {
    throw new StepError(`'${parent}' is not a root-owned directory others cannot write; '${action.path}' cannot be given to root`, { refused: true });
  }
  const fs = ctx.fsTypeOf(action.path);
  if (isNetworkFs(fs)) throw new StepError(`'${action.path}' is on a network filesystem (${fs}); it cannot be given to root`, { refused: true });
  const previous = { uid: facts.uid, gid: facts.gid, mode: facts.mode };
  if (facts.uid === action.uid && facts.gid === action.gid && facts.mode === action.mode) {
    return { outcome: 'noop', detail: { path: action.path, previous } };
  }
  ctx.io.chown(action.path, action.uid, action.gid, pin);
  undo(`chown ${previous.uid}:${previous.gid} '${action.path}' && chmod ${octal(previous.mode)} '${action.path}'`);
  ctx.io.chmod(action.path, action.mode, pin);
  return { outcome: 'done', detail: { path: action.path, uid: action.uid, gid: action.gid, mode: action.mode, previous } };
}

const OLD_V2_SHARED_MODE = 0o750;

/**
 * What the directory of an API's configuration must be when init writes in it (security review
 * S3-1): the MODES row exactly, so the door refuses any other directory there. v1's is `shared/` in
 * the state tree, v2's the instance's directory under config_base (owner decision 2026-12-23, item 15).
 * Undefined for a path whose parent is not one of the two — or v2's old `shared/`, as v7.0.0-beta.10
 * provisioned it, which init reads until `provision apply` carried its file (observe.ts v2EnvNow).
 */
export function sharedPin(ctx: Pick<ActContext, 'layout' | 'root'> & { readonly exec: Pick<ProvisionExec, 'groupId'> }, path: string): PinExpectation | undefined {
  const parent = dirname(path);
  const { uid, gid: rootGid } = ctx.root ?? { uid: 0, gid: 0 };
  if (ctx.layout.v1 !== null && parent === ctx.layout.v1.dirs.shared) return { parent, uid, gid: rootGid, mode: MODES.v1Shared.mode };
  if (parent === join(v2MovePaths(ctx.layout).oldRoot, 'shared')) {
    const gid = ctx.exec.groupId(ctx.layout.identity.v2Group);
    return gid === null ? undefined : { parent, uid, gid, mode: OLD_V2_SHARED_MODE };
  }
  if (parent !== ctx.layout.state.apis.v2.shared) return undefined;
  return { parent, uid, gid: rootGid, mode: MODES.instanceDir.mode };
}

function mkdirStep(ctx: ActContext, action: Extract<InitAction, { kind: 'mkdir' }>): StepDone {
  const facts = ctx.lstat(action.path);
  if (facts !== null) {
    if (facts.type === 'dir' && facts.uid === action.uid && facts.gid === action.gid && facts.mode === action.mode) {
      return { outcome: 'noop', detail: { path: action.path } };
    }
    // Never chown an existing directory (spec §5.2, §5.4): it is reported, the operator decides.
    throw new StepError(
      `'${action.path}' exists as a ${facts.type} owned by ${facts.uid}:${facts.gid} mode ${octal(facts.mode)}, not ${action.uid}:${action.gid} ${octal(action.mode)} — never changed by init`,
      { refused: true },
    );
  }
  ctx.io.mkdir(action.path, action.mode);
  ctx.io.chown(action.path, action.uid, action.gid);
  ctx.io.chmod(action.path, action.mode);
  return { outcome: 'done', detail: { path: action.path, uid: action.uid, gid: action.gid, mode: action.mode } };
}

/* ── SELinux (§5.2 relocation, §5.3 booleans) ──────────────────────────────────────── */

/** `getsebool <name>` → its value, or null when unreadable. */
export function readSebool(exec: ProvisionExec, name: string): boolean | null {
  const result = exec.getsebool(name);
  if (result.code !== 0) return null;
  const match = /^(\S+)\s+-->\s+(on|off)\s*$/.exec(result.stdout.trim());
  if (match === null || match[1] !== name) return null;
  return match[2] === 'on';
}

function seboolStep(ctx: ActContext, action: Extract<InitAction, { kind: 'sebool' }>, undo: RecordUndo): StepDone {
  if ((SELINUX_READ_ONLY_BOOLEANS as readonly string[]).includes(action.name)) {
    throw new StepError(`'${action.name}' is read, never written`, { refused: true });
  }
  const current = readSebool(ctx.exec, action.name);
  if (current === null) throw new StepError(`getsebool ${action.name} gave no value`);
  if (current === action.value) return { outcome: 'noop', detail: { name: action.name, value: action.value, previous: current } };
  const result = ctx.exec.setsebool(action.name, action.value);
  if (result.code !== 0) {
    throw new StepError(`setsebool -P ${action.name} ${action.value ? 'on' : 'off'} exited ${result.code}`, {
      detail: { name: action.name, exit: result.code, previous: current },
    });
  }
  undo(`setsebool -P ${action.name} ${current ? 'on' : 'off'}`);
  if (readSebool(ctx.exec, action.name) !== action.value) throw new StepError(`${action.name} does not read back as set`);
  return { outcome: 'done', detail: { name: action.name, value: action.value, previous: current } };
}

/** `fcontext -d` needs the rule's file type: `(/.*)?` rules are `a`, the bin_t rows `f`, the other exact rows `d` (spec S9 table). */
export function relocationFileType(rule: { readonly spec: string; readonly type: string }): 'a' | 'f' | 'd' {
  if (rule.spec.endsWith('(/.*)?')) return 'a';
  return rule.type === 'bin_t' ? 'f' : 'd';
}

/** The path a spec labels (`\.` unescaped, `(/.*)?` stripped). */
export function specPath(spec: string): { path: string; recursive: boolean } {
  const recursive = spec.endsWith('(/.*)?');
  const path = (recursive ? spec.slice(0, -'(/.*)?'.length) : spec).replace(/\\\./g, '.');
  return { path, recursive };
}

/** The `-d` import lines, each held to the closed grammar (spec §5.9) before anything is written. */
export function relocationLines(remove: readonly { readonly spec: string; readonly type: string }[], types: readonly string[]): string[] {
  return remove.map(rule => {
    if (!types.includes(rule.type)) throw new StepError(`fcontext type '${rule.type}' is not one of ours (${types.join(', ')})`, { refused: true });
    const { path } = specPath(rule.spec);
    if (!ABSOLUTE_PATH_PATTERN.test(path) || path.split('/').includes('..') || !/^\/[A-Za-z0-9_/\\.()?*-]+$/.test(rule.spec)) {
      throw new StepError(`fcontext spec '${rule.spec}' is outside the label grammar`, { refused: true });
    }
    if (['/', '/home', '/srv', '/var/www'].includes(path)) throw new StepError(`refusing a rule on '${path}'`, { refused: true });
    return `fcontext -d -f ${relocationFileType(rule)} -t ${rule.type} '${rule.spec}'`;
  });
}

function fcontextRelocate(ctx: ActContext, action: Extract<InitAction, { kind: 'fcontext_relocate' }>): StepDone {
  if (ctx.selinux.mode === 'absent' || action.remove.length === 0) return { outcome: 'noop', detail: { remove: action.remove } };
  const lines = relocationLines(action.remove, ctx.selinux.types);
  const owner = rootIds(ctx);
  ensureDir(ctx.io, ctx.layout.configBase, MODES.configBase.mode, owner.uid, owner.gid, ctx.lstat);
  ensureDir(ctx.io, ctx.layout.instanceDir, MODES.instanceDir.mode, owner.uid, owner.gid, ctx.lstat);
  const result = semanageImport(ctx.io, ctx.exec, { file: selinuxPaths(ctx.layout).importFile, lines, ...owner });
  if (result.code !== 0) throw new StepError(`semanage import exited ${result.code}: ${firstLine(result.stderr) || 'no output'}`, { detail: { exit: result.code, remove: action.remove } });
  if (ctx.selinux.mode === 'permissive' || ctx.selinux.mode === 'enforcing') {
    const targets: RestoreconTarget[] = action.remove.map(rule => specPath(rule.spec)).filter(t => ctx.lstat(t.path) !== null);
    for (let i = 0; i < targets.length; i += 16) {
      const result = ctx.exec.restorecon(targets.slice(i, i + 16), false);
      if (result.code !== 0) throw new StepError(`restorecon exited ${result.code} on the previous layout's paths`, { detail: { exit: result.code, remove: action.remove } });
    }
  }
  return { outcome: 'done', detail: { remove: action.remove } };
}

/* ── Bun and code (§5.4, §5.5) ────────────────────────────────────────────────────── */

/**
 * The version the Bun at `bin` answers, asked ONLY of a program that is root's alone
 * (root_program.ts, RCX-112): this step is root, and `--version` runs the file. A `bin` an
 * account owns, or under a directory an account can write or swap, is never run — `problem`
 * says why, and the version stays unknown.
 */
function bunVersionOf(ctx: ActContext, bin: string): { readonly version: string | null; readonly problem: string | null } {
  if (ctx.lstat(bin) === null) return { version: null, problem: null };
  const problem = rootProgramProblem(bin, ctx.lstat);
  if (problem !== null) return { version: null, problem };
  const result = ctx.exec.bunVersion(bin);
  return { version: result.code === 0 ? result.stdout.trim().replace(/^v/, '') : null, problem: null };
}

function bunInstall(ctx: ActContext, action: Extract<InitAction, { kind: 'bun_install' }>): StepDone {
  const detail = { archive: action.archive, asset: action.asset, pin: action.pin, path: action.target };
  // Not root's alone = not run, so not "already at the pin": the install judges the chain and replaces the file.
  if (bunVersionOf(ctx, action.target).version === action.pin) return { outcome: 'noop', detail };
  const result = ctx.ports.installBun(action);
  if (result.outcome === 'refused') throw new StepError(result.reason ?? 'the Bun archive was refused', { refused: true, detail });
  if (result.outcome === 'failed') throw new StepError(result.reason ?? 'the Bun install failed', { detail });
  const after = bunVersionOf(ctx, action.target);
  if (after.problem !== null) {
    throw new StepError(`'${action.target}' was not run to check its version: ${after.problem}. Root runs bun_bin only from a root-owned chain: declare a bun_bin under one (for example ${RECOMMENDED_RUNTIME_ROOT}/${action.pin}/bun) and run init again`, { refused: true, detail });
  }
  if (after.version !== action.pin) throw new StepError(`'${action.target}' --version is ${after.version ?? 'unreadable'}, not the pin ${action.pin}`, { detail });
  return { outcome: 'done', detail };
}

function digestOrNull(ctx: ActContext, dir: string): string | null {
  if (ctx.lstat(dir)?.type !== 'dir') return null;
  try {
    return treeDigest(dir, ctx.tree.reader);
  } catch {
    return null; // not a code tree as it stands: it is replaced
  }
}

/* ── the declaration (§5.6) ───────────────────────────────────────────────────────── */

function writeDeclaration(ctx: ActContext, action: Extract<InitAction, { kind: 'write_declaration' }>): StepDone {
  const path = ctx.layout.declarationPath;
  // ONE body writer (spec §2.2): what lands on disk is canonicalDeclaration's bytes, never another serialisation.
  let canonical: string | null = null;
  try {
    canonical = canonicalDeclaration(JSON.parse(action.body) as HostDeclaration);
  } catch {
    canonical = null;
  }
  if (canonical !== action.body) throw new StepError('the declaration body is not canonicalDeclaration() output', { refused: true, detail: { path } });
  const problems = ctx.ports.declarationProblems(action.body);
  if (problems.length > 0) throw new StepError(`the declaration would not validate: ${problems[0]}`, { refused: true, detail: { path } });
  const existing = ctx.io.readRootFile(path);
  if (existing === action.body) return { outcome: 'noop', detail: { path, sha: sha256(action.body) } };
  const { uid, gid } = rootIds(ctx);
  ensureDir(ctx.io, ctx.layout.configBase, MODES.configBase.mode, uid, gid, ctx.lstat);
  ctx.io.writeBytesAtomic(path, new TextEncoder().encode(action.body), 0o644, uid, gid);
  return { outcome: 'done', detail: { path, sha: sha256(action.body), hadPrevious: existing !== null } };
}

/* ── units (§5.7) ─────────────────────────────────────────────────────────────────── */

function pollActive(ctx: ActContext, unit: string): boolean {
  for (let attempt = 0; attempt < ACTIVE_POLL.tries; attempt += 1) {
    if (ctx.exec.unitState(unit).active) return true;
    if (attempt < ACTIVE_POLL.tries - 1) ctx.sleepSync(ACTIVE_POLL.intervalMs);
  }
  return false;
}

function restartUnits(ctx: ActContext, units: readonly string[]): StepDone {
  for (const unit of units) {
    const result = ctx.exec.restartUnit(unit);
    if (result.code !== 0) throw new StepError(`systemctl restart ${unit} exited ${result.code}; see journalctl -u ${unit} --since -2min -o cat`, { detail: { unit, exit: result.code } });
    if (!pollActive(ctx, unit)) throw new StepError(`${unit} is not active after its restart; see journalctl -u ${unit} --since -2min -o cat`, { detail: { unit } });
  }
  return { outcome: 'done', detail: { units } };
}

/* ── API config (§5.8) ────────────────────────────────────────────────────────────── */

function secretMeta(ctx: ActContext, path: string): Record<string, unknown> {
  const facts = ctx.lstat(path);
  return facts === null ? { path, exists: false } : { path, exists: true, uid: facts.uid, gid: facts.gid, mode: facts.mode };
}

function templateText(ctx: ActContext, path: string): string {
  const text = ctx.io.readRootFile(path);
  if (text === null) throw new StepError(`the template '${path}' cannot be read — re-run deploy/install.sh with --source`);
  return text;
}

function apiConfig(ctx: ActContext, action: Extract<InitAction, { kind: 'v2_env' | 'v1_config' }>): StepDone {
  // An existing file is never overwritten (spec §4.3 item 11: replacing it is a decision).
  if (ctx.lstat(action.path) !== null) return { outcome: 'noop', detail: secretMeta(ctx, action.path) };
  const template = templateText(ctx, action.sample);
  let bytes: Uint8Array;
  let uid: number;
  let gid: number;
  try {
    if (action.kind === 'v2_env') {
      const typed = ctx.secrets.v2;
      if (typed === undefined) throw new StepError('no database values were typed for v2.env (a secret step needs a terminal)', { refused: true, detail: { path: action.path, exists: false } });
      const values = { ...typed, deploymentMode: action.deploymentMode };
      const rendered = renderV2Env(template, values);
      verifyV2RoundTrip(rendered, values, parseEnvFile);
      bytes = new TextEncoder().encode(rendered);
      // SEC7-170: v2.env is root:root 0o600; systemd reads EnvironmentFile= as root.
      uid = rootIds(ctx).uid;
      gid = rootIds(ctx).gid;
    } else {
      const typed = ctx.secrets.v1;
      if (typed === undefined) throw new StepError('no database values were typed for the v1 configuration (a secret step needs a terminal)', { refused: true, detail: { path: action.path, exists: false } });
      bytes = new TextEncoder().encode(renderV1Config(template, { ...typed, transport: action.transport }));
      const userId = ctx.exec.userId(action.owner);
      if (userId === null) throw new StepError(`user '${action.owner}' has no id on this host`);
      uid = userId;
      gid = rootIds(ctx).gid;
    }
  } catch (error) {
    if (error instanceof ApiConfigRefused) throw new StepError(error.message, { refused: true, detail: { path: action.path, exists: false } });
    throw error;
  }
  const mode = action.kind === 'v2_env' ? MODES.v2Env.mode : MODES.v1Config.mode;
  ctx.io.writeBytesAtomic(action.path, bytes, mode, uid, gid, sharedPin(ctx, action.path));
  // Written only where none was (above): taking it back is removing it.
  return { outcome: 'done', detail: secretMeta(ctx, action.path), undo: [`rm -f -- ${shellWord(action.path) ?? action.path}`] };
}

/* ── the databases and the APIs' account (owner decision 2026-11-30) ────────────────── */

/** What the step did to the account, as the journal names it. */
const ACCOUNT_OUTCOMES = Object.freeze({ create: 'created', reset: 'password_set', keep: 'kept' } as const);

/** The NAMES the journal holds of what was settled: the account and the databases — never a password, never a statement. */
function accountNames(plan: AdminProvisionRequest | undefined): { user: string; databases: string[] } {
  return plan === undefined ? { user: '-', databases: [] } : { user: plan.user, databases: [...plan.databases] };
}

/** Does MariaDB let `user` in through the socket with this password? (`SHOW GRANTS` as the account: the door of the last screen.) */
function accountAnswers(ctx: ActContext, plan: AdminProvisionRequest, password: string): boolean {
  return accountProof(ctx, plan, password).code === 0;
}

/** `SHOW GRANTS` as the account, through the socket file: the door's whole answer. */
function accountProof(ctx: ActContext, plan: AdminProvisionRequest, password: string): { readonly code: number; readonly stderr: string } {
  return ctx.exec.mariadbShowGrants({ socket: plan.socket, host: MARIADB_LOCAL_HOST, port: String(MARIADB_TCP_PORT), user: plan.user, password });
}

/** The unit of this server's MariaDB as systemd knows it (the first of its names that is loaded), else the package's own name. */
function mariadbUnitHere(ctx: ActContext): string {
  return mariadbUnitOn(ctx.exec);
}

/** The MariaDB unit systemd has on this server, under any of its names; MARIADB_UNIT when none answers. */
export function mariadbUnitOn(exec: Pick<ActContext['exec'], 'unitShow'>): string {
  for (const name of MARIADB_UNIT_NAMES) {
    try {
      const load = parseUnitShow(exec.unitShow(name).stdout).get('LoadState');
      if (load !== undefined && load !== 'not-found') return name;
    } catch {
      // no answer for that name: the next one
    }
  }
  return MARIADB_UNIT;
}

/**
 * MariaDB was NOT REACHED (grants.ts MARIADB_NOT_REACHED — C9 campaign S2 F2: a stopped MariaDB,
 * ERROR 2002, was reported as "MariaDB refused it", and the next run recommended creating the
 * account by hand). Nothing was sent, nothing refused: the sentence names the socket file, the
 * unit to start, and that the next run tries again by itself. The journaled sentence quotes the
 * error number: run.ts lastAccountRefusal never reads it as a refusal (grants.ts mariadbNotReached).
 */
function notRunning(ctx: ActContext, plan: AdminProvisionRequest, stderr: string, detail: Record<string, unknown>): StepError {
  const error = /\bERROR (\d{4})\b/.exec(stderr)?.[1] ?? '';
  const unit = mariadbUnitHere(ctx);
  return new StepError(
    `MariaDB is not running: it did not answer through its socket file ${plan.socket} (ERROR ${error}), so nothing was sent to it and the API configuration was not written. Start it — systemctl start ${unit} — then run init again: it tries again by itself, asking nothing`,
    { detail: { ...detail, unit }, yours: { title: 'start MariaDB: it is installed and not running', commands: [`systemctl start ${unit}`] } },
  );
}

/** What was settled is what the plan showed and the operator confirmed: the socket, what is done to the account, its name and its host parts. */
function asPlanned(plan: AdminProvisionRequest, action: Extract<InitAction, { kind: 'mariadb_account' }>): boolean {
  const same = plan.socket === action.socket && plan.account === action.account && plan.user === action.user;
  return same && plan.hosts.join(' ') === action.hosts.join(' ');
}

/** The password typed for an account that keeps its own: the one about to be written into the API files. */
function typedPassword(ctx: ActContext): string | undefined {
  return ctx.secrets.v2?.password ?? ctx.secrets.v1?.password;
}

/**
 * What the conversation settled for this step, held to what the plan showed: the request for the
 * door, and the password the account is then proved with (the generated one, or the one typed
 * for an account that keeps its own). A refusal when nothing was settled, or something else was.
 */
function settledAccount(ctx: ActContext, action: Extract<InitAction, { kind: 'mariadb_account' }>): { plan: AdminProvisionRequest; password: string } {
  const plan = ctx.secrets.provision;
  if (plan === undefined) {
    throw new StepError('the MariaDB account was not settled before the first change (this step needs the answers given on a terminal)', { refused: true });
  }
  const detail = accountNames(plan);
  if (!asPlanned(plan, action)) {
    throw new StepError('what was settled for the MariaDB account is not what the plan showed; nothing was sent to MariaDB', { refused: true, detail });
  }
  const password = plan.password ?? typedPassword(ctx);
  if (password === undefined) throw new StepError(`no password was given for the MariaDB account ${plan.user}`, { refused: true, detail });
  return { plan, password };
}

/** Why the door did not do it, by what it may say: no client, no answer in time, or MariaDB's error number and line — never its text. */
function provisionRefusal(result: { readonly code: number; readonly stderr: string }): string {
  if (result.code === 127) return 'this server has no MariaDB command-line client';
  if (result.code === 124) return 'MariaDB did not answer in time';
  return result.stderr === '' ? `the MariaDB client ended with exit ${result.code}` : `MariaDB answered ${result.stderr}`;
}

/**
 * `api_config.database_account`: init creates in MariaDB what the API configuration files are
 * about to name — each missing database, the read-only account, SELECT on those databases — then
 * PROVES the account by connecting as it, before any file is written. Nothing here journals,
 * prints or returns a password: the detail holds the account's and the databases' NAMES.
 *   - `keep`: the typed password is checked FIRST; a wrong one changes nothing.
 *   - a refusal by MariaDB is reported by its error number alone (the client's own text may
 *     repeat the statement it was running).
 */
function mariadbAccount(ctx: ActContext, action: Extract<InitAction, { kind: 'mariadb_account' }>, undo: RecordUndo): StepDone {
  const { plan, password } = settledAccount(ctx, action);
  const detail = accountNames(plan);
  const kept = plan.account === 'keep';
  if (kept) {
    const proved = accountProof(ctx, plan, password);
    if (proved.code !== 0 && mariadbNotReached(proved.stderr)) throw notRunning(ctx, plan, proved.stderr, detail);
    if (proved.code !== 0) {
      throw new StepError(`MariaDB does not let ${plan.user} in with the password you typed; nothing was changed. Run init again and type it once more, or choose a new password for the account`, { refused: true, detail });
    }
  }
  const before = databasesNow(ctx, plan.socket);
  const result = ctx.exec.mariadbAdminProvision(plan);
  if (result.code !== 0 && mariadbNotReached(result.stderr)) throw notRunning(ctx, plan, result.stderr, detail);
  const answers = accountAnswers(ctx, plan, password);
  if (result.code !== 0 || !answers) for (const line of partialAccountUndo(ctx, plan, before, answers)) undo(line);
  if (result.code !== 0) {
    // The sentence is journaled: the next run reads what MariaDB answered from it (run.ts lastAccountRefusal) and offers the by-hand way first.
    throw new StepError(`init could not create the databases and the account ${plan.user} in MariaDB: ${provisionRefusal(result)}. The API configuration was not written. Run init again: it offers to go on by hand`, { detail: { ...detail, exit: result.code } });
  }
  if (!answers) {
    throw new StepError(`MariaDB took the statements but does not let ${plan.user} in with the password init ${kept ? 'was given' : 'gave it'}; the API configuration was not written. Run init again`, { detail });
  }
  for (const line of accountUndo(plan, before)) undo(line);
  return { outcome: 'done', detail: { ...detail, outcome: ACCOUNT_OUTCOMES[plan.account] }, line: accountDoneLine(plan, before) };
}

/**
 * accountUndo of a step that STOPPED part-way (MariaDB ran some of the statements): only a database
 * absent before and there now, and the account only when it lets the generated password in — CREATE
 * USER IF NOT EXISTS leaves an account somebody else created in between, with ITS password.
 */
function partialAccountUndo(ctx: ActContext, plan: AdminProvisionRequest, before: readonly string[] | null, answers: boolean): string[] {
  const now = databasesNow(ctx, plan.socket) ?? [];
  return accountUndo({ ...plan, databases: plan.databases.filter(name => now.includes(name)), account: answers ? plan.account : 'keep' }, before);
}

/**
 * What the step created in MariaDB, each with the statement that takes it back (C11 S1#1: a run that
 * created the database and the account, then stopped, listed no undo): a database that was absent
 * before (empty when created), an account created now. A kept or re-passworded account, a database
 * found, or a before-state unknown take nothing back: never a DROP of what init did not create.
 * The names passed the value grammar (api_config.ts checkValue) before any statement was built.
 */
export function accountUndo(plan: Pick<AdminProvisionRequest, 'socket' | 'databases' | 'user' | 'hosts' | 'account'>, before: readonly string[] | null): string[] {
  // A statement with quotes of its own goes in double quotes: the names are grammar-checked (no $, `, " or \).
  const quoted = (statement: string) => (statement.includes("'") && !/[$`"\\]/.test(statement) ? `"${statement}"` : (shellWord(statement) ?? statement));
  const sql = (statement: string) => `mariadb --socket=${shellWord(plan.socket) ?? plan.socket} -e ${quoted(statement)}`;
  const created = before === null ? [] : plan.databases.filter(name => !before.includes(name));
  return [
    ...created.map(name => sql(`DROP DATABASE \`${name}\``)),
    ...(plan.account === 'create' ? plan.hosts.map(host => sql(`DROP USER '${plan.user}'@'${host}'`)) : []),
  ];
}

/** The databases MariaDB holds now, as its administrator sees them; null when it did not answer (the line then says less, never more). */
function databasesNow(ctx: ActContext, socket: string): readonly string[] | null {
  try {
    const answer = ctx.exec.mariadbAdminDatabases(socket);
    return answer.code === 0 ? parseDatabases(answer.stdout) : null;
  } catch {
    return null;
  }
}

/**
 * What the step did, by NAME (C8 S1 F3 / S2 F6 / S3 F5: `[done] …: done` named nothing): the
 * databases it created (those absent before it ran) and the ones it found, the account and what
 * it may read. Before-state unknown: the databases are named as "created where missing".
 */
export function accountDoneLine(plan: Pick<AdminProvisionRequest, 'databases' | 'user' | 'hosts' | 'account'>, before: readonly string[] | null): string {
  const names = (list: readonly string[]) => list.join(', ');
  const created = before === null ? [] : plan.databases.filter(name => !before.includes(name));
  const found = before === null ? [] : plan.databases.filter(name => before.includes(name));
  const databases = [
    ...(before === null ? [`database ${names(plan.databases)} created where it was missing`] : []),
    ...(created.length > 0 ? [`created the empty database ${names(created)}`] : []),
    ...(found.length > 0 ? [`database ${names(found)} already there, left as it is`] : []),
  ];
  const account = `${plan.user}@${names(plan.hosts)}`;
  const did = { create: `created the MariaDB account ${account}`, reset: `gave the MariaDB account ${account} a new password`, keep: `kept the MariaDB account ${account} and its password` }[plan.account];
  return `${[...databases, did].join('; ')} — it can only read: SELECT on ${names(plan.databases)}`;
}

/* ── the web server (§5.9 modules, §5.10 operator files) ──────────────────────────── */

/**
 * configtest → reload → active poll, the caller holding the host web lock. On a failed
 * configtest `undo()` runs and configtest is repeated; on an inactive master after the reload
 * `undo()` runs, then configtest and restart (the EL AVC case, spec §5.9). `undo` answers null, or
 * what it could not put back: the reason says that instead of claiming everything is as it was.
 */
function configtestAndReload(ctx: ActContext, undo: () => string | null): { outcome: 'done' | 'rolled_back'; reason?: string; said?: readonly string[]; exit1?: number; exit2?: number } {
  const server = ctx.layout.web.server;
  const first = ctx.exec.webConfigtest(ctx.layout.web.configtestBin, server);
  if (first.code !== 0) {
    const left = undo();
    const second = ctx.exec.webConfigtest(ctx.layout.web.configtestBin, server);
    // Failing again without init's change: the error is in a file init does not manage (C11 S1#1:
    // "configtest failed (exit 1); restored, configtest again exit 1" said no cause). As the vhost
    // transaction says it (web_txn.ts, C9 S4 F6), with the configtest's own words under the line.
    const cause =
      second.code === 0
        ? 'it fails with this change and passes without it'
        : 'the configuration was already broken before this change: it fails without it too, so the error below is not in what init changed — fix it, then run init again';
    return {
      outcome: 'rolled_back',
      reason: `the web server's configtest failed (exit ${first.code}); init's change was ${left === null ? 'put back' : `NOT put back whole — ${left}`} (configtest after that: exit ${second.code}); nothing was reloaded: ${cause}`,
      said: configtestLines(first),
      exit1: first.code,
      exit2: second.code,
    };
  }
  const reload = ctx.exec.reloadUnit(ctx.layout.web.unit);
  if (reload.code === 0 && pollActive(ctx, ctx.layout.web.unit)) return { outcome: 'done' };
  const left = undo();
  const second = ctx.exec.webConfigtest(ctx.layout.web.configtestBin, server);
  const restart = ctx.exec.restartUnit(ctx.layout.web.unit);
  const back = restart.code === 0 && pollActive(ctx, ctx.layout.web.unit);
  return {
    outcome: 'rolled_back',
    reason: `${ctx.layout.web.unit} was not active after the reload; ${left === null ? 'restored' : `NOT restored whole — ${left}`}, configtest exit ${second.code}, restart ${back ? 'brought it back' : 'did NOT bring it back'}`,
    exit1: reload.code,
    exit2: second.code,
  };
}

/**
 * A step of its own, before the vhost edit: a later step that fails leaves the modules enabled (a
 * re-run goes on from them), so their undo is recorded here, and again when a2dismod did not do it.
 */
function apacheModules(ctx: ActContext, action: Extract<InitAction, { kind: 'apache_modules' }>, undo: RecordUndo): StepDone {
  if (ctx.family !== 'debian') throw new StepError('apache modules are enabled by init on Debian/Ubuntu only (EL: conf.modules.d is the operator\'s)', { refused: true });
  if (ctx.layout.web.server !== 'apache') throw new StepError('apache modules on a non-apache host', { refused: true });
  if (action.mods.length === 0) return { outcome: 'noop', detail: { mods: [] } };
  const undoLine = `a2dismod ${modulesToDisable(action.mods).join(' ')} && systemctl reload ${ctx.layout.web.unit}`;
  const disableAgain = (): string | null => {
    const left = disableModulesAgain(ctx.exec, action.mods);
    if (left !== null) undo(undoLine);
    return left;
  };
  const lock = ctx.webLock();
  try {
    const enabled = ctx.exec.enableApacheModules(action.mods);
    if (enabled.code !== 0) {
      const left = disableAgain(); // a2enmod takes them one by one: some may be on
      throw new StepError(`a2enmod exited ${enabled.code}; ${left ?? 'the modules it had enabled were disabled again'}; nothing was reloaded`, { detail: { mods: action.mods, exit: enabled.code } });
    }
    const result = configtestAndReload(ctx, disableAgain);
    if (result.outcome === 'rolled_back') {
      throw new StepError(result.reason as string, { rolledBack: true, said: result.said ?? [], detail: { mods: action.mods, exit1: result.exit1 ?? 0, exit2: result.exit2 ?? 0 } });
    }
    undo(undoLine);
    return { outcome: 'done', detail: { mods: action.mods, modsEnabled: action.mods } };
  } finally {
    lock.release();
  }
}

/** Re-reads an operator file at its realpath and requires the sha that was shown (spec §5.10 steps 1-2). */
function reread(ctx: ActContext, path: string, beforeSha: string): OperatorFileText & { real: string; bytes: Uint8Array; uid: number; gid: number; mode: number } {
  const real = ctx.realpath(path);
  if (real === null) throw new StepError(`'${path}' does not resolve — changed since shown; re-run`, { detail: { path, beforeSha } });
  const file = ctx.io.readOperatorFile(real);
  if (file.sha !== beforeSha) throw new StepError(`'${real}' changed since shown; re-run`, { detail: { path, realpath: real, beforeSha } });
  return { ...operatorFileText(file.bytes), real, bytes: file.bytes, uid: file.uid, gid: file.gid, mode: file.mode };
}

function backupPath(ctx: ActContext, target: string): string {
  return join(ctx.initDir, BACKUP_DIR_NAME, `${ctx.journal.peekSeq()}-${basename(target)}`);
}

function ensureBackupDir(ctx: ActContext): void {
  const { uid, gid } = rootIds(ctx);
  ensureDir(ctx.io, join(ctx.initDir, BACKUP_DIR_NAME), MODES.initState.mode, uid, gid, ctx.lstat);
}

function webIncludePath(ctx: ActContext, server: WebServer): string {
  return join(ctx.layout.instanceDir, `web.${server}.conf`);
}

/** The vhost edit's `after`, computed now from the re-read bytes (spec §4.2). */
function vhostAfter(ctx: ActContext, action: Extract<InitAction, { kind: 'vhost_reference' | 'vhost_manual_removal' }>, text: string): string {
  if (action.kind === 'vhost_manual_removal') return ctx.ports.webEdit.removeManualLines(text, action.lines);
  const include = webIncludePath(ctx, action.server);
  // The guide's hand-written lines go FIRST, in the same transaction: their discovery line
  // numbers then shift every opener below them by exactly what fell above it.
  const removed = action.removeLines ?? [];
  let after = removed.length === 0 ? text : ctx.ports.webEdit.removeManualLines(text, removed);
  // The site's address-family twins in this file (compare siteFiles) are inserted in the same
  // edit, BOTTOM-UP: an insertion shifts only the lines below it, so every opener line still
  // names its opener when its turn comes. Each insertion is idempotent per opener.
  const openers = [...new Set([action.line, ...(action.alsoLines ?? [])])]
    .map(line => line - removed.filter(entry => entry < line).length)
    .sort((x, y) => y - x);
  for (const line of openers) {
    after =
      action.server === 'apache'
        ? ctx.ports.webEdit.insertApacheReference(after, ctx.instance, include, line)
        : ctx.ports.webEdit.insertNginxReference(after, ctx.instance, include, line);
  }
  return after;
}

/* ── one item ─────────────────────────────────────────────────────────────────────── */

interface PendingTree {
  readonly item: string;
  readonly dst: string;
  /** This instance first, then every sibling sharing `dst` (code_install sharedBy). */
  readonly instances: readonly string[];
}

interface RunState {
  /** code_install trees swapped in this run whose `.prev` waits for the restart, and the instances running from each. */
  readonly pendingTrees: PendingTree[];
  readonly undo: string[];
  /** This run's provision_apply started (it may have refreshed the runtime copy from the swapped code). */
  applyRan: boolean;
}

/** The begin record's detail: what resume needs, never a secret. */
function beginDetail(ctx: ActContext, action: InitAction): Record<string, unknown> {
  switch (action.kind) {
    case 'group_add':
    case 'user_add_own':
      return { name: action.name };
    case 'user_add_in':
      return { name: action.name, group: action.group };
    case 'path_meta':
    case 'mkdir':
      return { path: action.path, uid: action.uid, gid: action.gid, mode: action.mode };
    case 'sebool':
      return { name: action.name, value: action.value, previous: action.previous };
    case 'fcontext_relocate':
      return { remove: action.remove };
    case 'bun_install':
      return { archive: action.archive, asset: action.asset, pin: action.pin, path: action.target, temps: [initTempPath(action.target)] };
    case 'code_install':
      return { src: action.src, dst: action.dst, new: newPathOf(action.dst), prev: prevPathOf(action.dst), digest: action.digest };
    case 'write_declaration':
      return { path: ctx.layout.declarationPath, sha: sha256(action.body), temps: [initTempPath(ctx.layout.declarationPath)] };
    case 'provision_apply':
      return { instance: action.instance };
    case 'unit_restart':
      return { units: action.units, ...(action.applyFirst === undefined ? {} : { applyFirst: action.applyFirst }), ...(action.settles === undefined ? {} : { settles: action.settles }) };
    case 'engine_group':
      return { group: action.group, user: action.user, ...(action.unit === null ? {} : { unit: action.unit }) };
    case 'mariadb_account':
      // The names only: the account and the databases (never the password, never a statement).
      return { user: action.user, databases: accountNames(ctx.secrets.provision).databases, outcome: action.account };
    case 'v2_env':
    case 'v1_config':
      return { path: action.path, exists: ctx.lstat(action.path) !== null, temps: [initTempPath(action.path)] };
    case 'apache_modules':
      return { mods: action.mods };
    case 'vhost_reference':
    case 'vhost_manual_removal':
    case 'nginx_map_seed':
      // Not used: the transaction writes its own begin once it has re-read the file (operatorEdit, mapSeed).
      return { path: action.path, beforeSha: action.beforeSha };
    case 'keep_ref':
      return { files: action.files.map(file => basename(file)) };
    case 'verify_agent':
      return {};
    case 'pair':
      return { name: action.invocation.name };
    case 'pair_package':
      return { name: action.name, path: action.path };
    case 'pair_package_remove':
      return { path: action.path, temps: [initTempPath(action.path)] };
    default: {
      const unreachable: never = action;
      throw new StepError(`unknown action ${JSON.stringify(unreachable)}`);
    }
  }
}

function operatorEdit(ctx: ActContext, item: Item, action: Extract<InitAction, { kind: 'vhost_reference' | 'vhost_manual_removal' }>): StepDone {
  const file = reread(ctx, action.path, action.beforeSha);
  const after = vhostAfter(ctx, action, file.text);
  if (after === file.text) return { outcome: 'noop', detail: { path: action.path, realpath: file.real, sha: action.beforeSha } };
  ensureBackupDir(ctx);
  const bytes = file.encode(after);
  const request: OperatorEditRequest = {
    item: item.id,
    target: file.real,
    beforeSha: action.beforeSha,
    after: bytes,
    afterSha: sha256(bytes),
    server: action.server,
    backup: backupPath(ctx, file.real),
    mods: [],
  };
  // The transaction's own begin: everything resume needs to settle the file by its sha.
  ctx.journal.append(item.id, 'begin', {
    target: request.target,
    backup: request.backup,
    beforeSha: request.beforeSha,
    afterSha: request.afterSha,
    server: action.server,
    mods: request.mods,
    previous: { uid: file.uid, gid: file.gid, mode: file.mode },
  });
  return settleTxn(ctx.ports.editOperatorFile(request), { target: request.target, afterSha: request.afterSha });
}

function settleTxn(result: TxnResult, detail: Record<string, unknown>): StepDone {
  const terms = { ...detail, ...(result.exit1 === undefined ? {} : { exit1: result.exit1 }), ...(result.exit2 === undefined ? {} : { exit2: result.exit2 }) };
  if (result.outcome === 'done') return { outcome: 'done', detail: { ...detail, ...(result.modsEnabled ? { modsEnabled: result.modsEnabled } : {}) } };
  throw new StepError(result.reason ?? `the transaction ${result.outcome === 'rolled_back' ? 'was rolled back' : 'failed'}`, {
    rolledBack: result.outcome === 'rolled_back',
    detail: terms,
    ...(result.configtestSaid === undefined ? {} : { said: result.configtestSaid }),
  });
}

/**
 * The files the hand-map seed creates (spec §5.10) — the live map, `_seed.json` and the include —
 * each ONLY when absent now: what a rollback or a resume may remove, so a file that was there
 * before is never removed as "created" (RCY-262; the transaction refuses a live map or seed anyway).
 */
export function seededPaths(ctx: ActContext): string[] {
  const host = ctx.layout.host;
  const { live, seed } = hostMapSeedFiles(host);
  return [live, seed, host.nginxMapInclude].filter(path => ctx.lstat(path) === null);
}

function mapSeed(ctx: ActContext, item: Item, action: Extract<InitAction, { kind: 'nginx_map_seed' }>): StepDone {
  const file = reread(ctx, action.path, action.beforeSha);
  // The bytes the file will hold, computed HERE (as operatorEdit does for a vhost) and journaled:
  // a crash after the rewrite is then settled by --resume from the sha alone (RCZ-184).
  const after = seedAfterSha(file.bytes, file.real, action.standalone, ctx.layout);
  if ('why' in after) throw new StepError(after.why, { detail: { path: action.path, realpath: file.real } });
  ensureBackupDir(ctx);
  const request: MapSeedRequest = {
    item: item.id,
    target: file.real,
    beforeSha: action.beforeSha,
    standalone: action.standalone,
    backup: backupPath(ctx, file.real),
    seeded: seededPaths(ctx),
    afterSha: after.sha,
  };
  ctx.journal.append(item.id, 'begin', {
    target: request.target,
    backup: request.backup,
    beforeSha: request.beforeSha,
    // Only a real sha is journaled (journal_format): a stand-alone file that goes has none.
    ...(request.afterSha === null ? {} : { afterSha: request.afterSha }),
    standalone: request.standalone,
    seeded: request.seeded,
    previous: { uid: file.uid, gid: file.gid, mode: file.mode },
  });
  return settleTxn(ctx.ports.seedNginxMap(request), { target: request.target });
}

/** keep_ref's refusal, or null: bun_bin/agent_dir the kept install.sh could not read back (Q12), an install.sh cut short (finding 6). */
function keepRefusal(layout: AgentLayout, read: readonly { readonly name: string; readonly bytes: Uint8Array }[]): string | null {
  // No rerun.env (owner ruling 2026-12-17, Q12): the kept install.sh reads bun_bin and agent_dir
  // from the declaration on every run (decl_path_value + SAFE_PATH_RE: one grammar, gated equal).
  for (const [key, value] of [['bun_bin', layout.bunBin], ['agent_dir', layout.agentDir]] as const) {
    if (!RERUN_PATH_PATTERN.test(value)) return `${key} '${value}' is outside ${RERUN_PATH_PATTERN.source}: the kept install.sh could not read it back`;
  }
  const cut = read.find(file => file.name === KEPT_INSTALL_NAME && !installScriptWhole(new TextDecoder().decode(file.bytes)));
  return cut === undefined ? null : `the source's ${KEPT_INSTALL_NAME} is cut short (its last line is not its end marker): it is never kept`;
}

function keepRef(ctx: ActContext, action: Extract<InitAction, { kind: 'keep_ref' }>): StepDone {
  const { uid, gid } = rootIds(ctx);
  const kept = join(ctx.initDir, KEPT_DIR_NAME);
  // Every file read and judged before the first is written: the kept install.sh is what every
  // re-run and `apply` runs as root — never one cut short, never one that could not read its paths.
  const read = action.files.map(file => ({ name: basename(file), bytes: ctx.io.readOperatorFile(file).bytes }));
  const refusal = keepRefusal(ctx.layout, read);
  if (refusal !== null) throw new StepError(refusal, { refused: true });
  ensureDir(ctx.io, kept, MODES.initState.mode, uid, gid, ctx.lstat);
  for (const file of read) ctx.io.writeBytesAtomic(join(kept, file.name), file.bytes, 0o600, uid, gid);
  return { outcome: 'done', detail: { files: read.map(file => file.name), path: kept } };
}

function fromPort(result: PortResult, what: string): StepDone {
  if (result.outcome === 'done' || result.outcome === 'noop') return { outcome: result.outcome, ...(result.detail === undefined ? {} : { detail: result.detail }) };
  throw new StepError(result.reason ?? `${what} ${result.outcome}`, { refused: result.outcome === 'refused' });
}

/** A step that names what it created (StepDone.undo): kept for a run that does not finish. */
function withUndo(state: RunState, done: StepDone): StepDone {
  if (done.outcome === 'done') for (const line of done.undo ?? []) state.undo.push(line);
  return done;
}

/** A step that created something: its undo line, kept for a run that does not finish (printed newest first). */
function undoneBy(state: RunState, done: StepDone, undo: string): StepDone {
  if (done.outcome === 'done') state.undo.push(undo);
  return done;
}

function step(ctx: ActContext, item: Item, action: InitAction, state: RunState): StepDone {
  const undo: RecordUndo = line => state.undo.push(line);
  switch (action.kind) {
    case 'group_add':
      return undoneBy(state, createAccount(ctx, 'group', action.name, () => ctx.exec.groupAdd(action.name)), `groupdel ${action.name}`);
    case 'user_add_own':
      // userdel removes the account's own group with it (the group useradd --user-group made).
      return undoneBy(state, createAccount(ctx, 'user', action.name, () => ctx.exec.userAddOwnGroup(action.name, nologinShell(ctx))), `userdel ${action.name}`);
    case 'user_add_in':
      return undoneBy(state, createAccount(ctx, 'user', action.name, () => ctx.exec.userAddInGroup(action.name, action.group, nologinShell(ctx))), `userdel ${action.name}`);
    case 'path_meta':
      return pathMeta(ctx, item, action, undo);
    case 'mkdir':
      return mkdirStep(ctx, action);
    case 'sebool':
      return seboolStep(ctx, action, undo);
    case 'fcontext_relocate':
      return fcontextRelocate(ctx, action);
    case 'bun_install':
      return bunInstall(ctx, action);
    case 'code_install': {
      if (digestOrNull(ctx, action.dst) === action.digest) return { outcome: 'noop', detail: { dst: action.dst, digest: action.digest } };
      const { uid, gid } = rootIds(ctx);
      // Code an earlier run swapped in and never confirmed gives way to the last tree that ran (RDA-508):
      // that one is what a failure of THIS run must bring back. The services run root's copy, not this directory.
      if (ctx.lstat(prevPathOf(action.dst)) !== null) restoreTree(action.dst, ctx.tree.reader, ctx.io);
      const installed = installTree(action.src, action.dst, ctx.tree.reader, ctx.tree.writer, { uid, gid, expectedDigest: action.digest });
      state.pendingTrees.push({ item: item.id, dst: action.dst, instances: [ctx.instance, ...(action.sharedBy ?? [])] });
      if (ctx.selinux.agentRuleRegistered && (ctx.selinux.mode === 'permissive' || ctx.selinux.mode === 'enforcing')) {
        const result = ctx.exec.restorecon([{ path: action.dst, recursive: true }], false);
        if (result.code !== 0) throw new StepError(`restorecon -R ${action.dst} exited ${result.code}`, { detail: { dst: action.dst, exit: result.code } });
      }
      return { outcome: 'done', detail: { dst: action.dst, digest: installed.digest, swapped: true, ...(installed.prev ? { prev: installed.prev } : {}) } };
    }
    case 'write_declaration':
      return writeDeclaration(ctx, action);
    case 'provision_apply': {
      state.applyRan = true;
      const code = ctx.ports.runApply(action.instance);
      if (code === EXIT_OK) return { outcome: 'done', detail: { exit: code } };
      throw new StepError(`provision apply exited ${code}`, { refused: code === EXIT_REFUSED, detail: { exit: code } });
    }
    case 'unit_restart': {
      for (const sibling of action.applyFirst ?? []) applySibling(ctx, sibling);
      const done = restartUnits(ctx, action.units);
      commitTrees(ctx, state);
      if (action.settles !== undefined) commitTree(action.settles, ctx.tree.reader, ctx.io);
      return done;
    }
    case 'engine_group':
      return engineGroupStep(ctx, action, undo);
    case 'mariadb_account':
      return mariadbAccount(ctx, action, undo);
    case 'v2_env':
    case 'v1_config':
      return withUndo(state, apiConfig(ctx, action));
    case 'apache_modules':
      return apacheModules(ctx, action, undo);
    case 'vhost_reference':
    case 'vhost_manual_removal':
      return operatorEdit(ctx, item, action);
    case 'nginx_map_seed':
      return mapSeed(ctx, item, action);
    case 'keep_ref':
      return keepRef(ctx, action);
    case 'verify_agent':
      return fromPort(ctx.ports.verifyAgent(), 'the agent check');
    case 'pair':
      return fromPort(ctx.ports.pair(action.invocation), 'pairing');
    case 'pair_package':
      return fromPort(ctx.ports.pairPackage(action), 'the sealed pairing package');
    case 'pair_package_remove':
      return removePairingPackage(ctx, action);
    default: {
      const unreachable: never = action;
      throw new StepError(`unknown action ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * The sealed package, once the work host paired: removed only while it is still the file init
 * wrote — a regular root 0600 file in the pairing format (its magic and parameters; the
 * passphrase is gone, so nothing more can be read). Anything else is left in place, by name.
 * Renamed to init's temp name, then removed (the temp is what --resume finishes).
 */
function removePairingPackage(ctx: ActContext, action: Extract<InitAction, { kind: 'pair_package_remove' }>): StepDone {
  if (ctx.lstat(action.path) === null) return { outcome: 'noop', detail: { path: action.path } };
  const file = ctx.io.readOperatorFile(action.path);
  const problem = file.uid !== rootIds(ctx).uid || file.mode !== PAIRING_PACKAGE_MODE ? 'it is not root 0600' : packageHeaderProblem(file.bytes);
  if (problem !== null) {
    throw new StepError(`'${action.path}' is not the sealed package init wrote (${problem}): it was left in place — remove it by hand if it is yours`, {
      refused: true,
      detail: { path: action.path },
    });
  }
  const temp = initTempPath(action.path);
  ctx.io.rename(action.path, temp);
  ctx.io.removeInitTemp(temp);
  return { outcome: 'done', detail: { path: action.path } };
}

function commitTrees(ctx: ActContext, state: RunState): void {
  while (state.pendingTrees.length > 0) {
    const tree = state.pendingTrees.shift() as PendingTree;
    commitTree(tree.dst, ctx.tree.reader, ctx.io);
  }
}

/**
 * A sibling sharing the code (unit_restart applyFirst): its own provision apply rebuilds its runtime
 * copy from the new source and restarts it. One that does not finish fails the step, so the swapped
 * tree goes back and every instance on it is applied again (restoreTrees).
 */
function applySibling(ctx: ActContext, instance: string): void {
  const code = ctx.ports.runApply(instance);
  if (code !== EXIT_OK) {
    throw new StepError(`provision apply ${instance} (an instance sharing the code) exited ${code}`, { refused: code === EXIT_REFUSED, detail: { instance, exit: code } });
  }
}

/**
 * A later step failed before the restart succeeded: every tree swapped in this run goes back (spec
 * §5.5) — and then (owner ruling 2026-12-17, Q7) `provision apply` runs again for every instance
 * running from a restored tree, this one and each sibling sharing it: the units run root's runtime
 * copy (RCZ-057), which this run's apply may already have refreshed from the code just taken back,
 * and only an apply makes the copy match its source again (and restarts what runs it).
 *
 * THIS version's apply cannot serve every tree (RDA-818): one of an earlier release lacks files root
 * copies now, and the refusal would come back each time. There no apply is run or advised: what works
 * is the guided install again, with its source.
 */
function restoreTrees(ctx: ActContext, state: RunState): string[] {
  const lines: string[] = [];
  const reapply = new Set<string>();
  while (state.pendingTrees.length > 0) {
    const tree = state.pendingTrees.pop() as PendingTree;
    const did = restoreTree(tree.dst, ctx.tree.reader, ctx.io);
    ctx.journal.append(tree.item, 'rolled_back', { dst: tree.dst, outcome: did, reason: 'a later step failed before the restart' });
    lines.push(`${tree.dst}: previous tree ${did}`);
    // This instance's copy moved only if its apply ran; a declaration written but never applied is
    // not applied by the rollback. Siblings: their apply runs as ruled (it rebuilds from the restored code).
    const owed = tree.instances.filter(instance => instance !== ctx.instance || state.applyRan);
    const why = notServable(ctx, tree.dst);
    if (why === null) for (const instance of owed) reapply.add(instance);
    else if (owed.length > 0) lines.push(`provision apply was not run again for ${owed.join(', ')}: ${why}. Fix what failed above, then run the guided install again with the same --source or --kit; provision apply alone would be refused`);
  }
  for (const instance of reapply) lines.push(reapplyAfterRestore(ctx, instance));
  return lines;
}

/** Why this version's `provision apply` would refuse the restored tree (plan.ts planRootCopy: a root copy's files not whole), or null. */
function notServable(ctx: ActContext, dst: string): string | null {
  if (ctx.lstat(dst) === null) return `there was no earlier agent code to put back in ${dst}`;
  const needed = [...AUDIT_ROTATOR_FILES, ...RULES_APPLIER_FILES, ...(ctx.layout.web.nginxMap === 'conf_d' ? MAP_RENDERER_FILES : [])];
  const missing = needed.find(file => ctx.lstat(join(dst, file))?.type !== 'file');
  return missing === undefined ? null : `the code put back in ${dst} is of an earlier release (it has no ${missing}), while the host's files stay as this run left them`;
}

/** One instance's apply after a restore: the line that says how it ended (a failure here is reported, never thrown over the first). */
function reapplyAfterRestore(ctx: ActContext, instance: string): string {
  let code: number;
  try {
    code = ctx.ports.runApply(instance);
  } catch (error) {
    return `provision apply ${instance} after the restore FAILED (${error instanceof Error ? error.message.split('\n')[0] : String(error)}): run it again so its runtime copy matches the restored code`;
  }
  return code === EXIT_OK
    ? `provision apply ${instance} after the restore: its runtime copy matches the restored code`
    : `provision apply ${instance} after the restore exited ${code}: run it again so its runtime copy matches the restored code`;
}

/** The operator file an action edits (checked BEFORE its own begin: the transaction writes the begin with the backup). */
function ownBegin(action: InitAction): boolean {
  return action.kind !== 'vhost_reference' && action.kind !== 'vhost_manual_removal' && action.kind !== 'nginx_map_seed';
}

/**
 * Runs `items` in order. Items without an action and `right` items are passed over; an item
 * still in the `decision` list is a refusal before anything runs (act decides nothing).
 */
export function executeItems(items: readonly Item[], ctx: ActContext): ActReport {
  const unresolved = items.filter(item => item.list === 'decision');
  if (unresolved.length > 0) {
    return {
      ok: false,
      exit: EXIT_REFUSED,
      outcomes: unresolved.map(item => ({ item: item.id, status: 'refused', detail: 'still needs your decision — nothing was done' })),
      undoIfAbandoned: [],
    };
  }
  const outcomes: ActOutcome[] = [];
  const state: RunState = { pendingTrees: [], undo: [], applyRan: false };
  let exit: 0 | 3 | 4 = EXIT_OK;
  for (const item of items) {
    if (item.list !== 'change' || item.action === undefined) continue;
    if (exit !== EXIT_OK) {
      outcomes.push({ item: item.id, status: 'not_reached', detail: 'not reached — an earlier item did not finish' });
      continue;
    }
    const action = item.action;
    try {
      // The closed label grammar is checked before anything is journaled or written.
      if (action.kind === 'fcontext_relocate') relocationLines(action.remove, ctx.selinux.types);
      if (ownBegin(action)) ctx.journal.append(item.id, 'begin', beginDetail(ctx, action));
      const done = step(ctx, item, action, state);
      ctx.journal.append(item.id, done.outcome, done.detail ?? {});
      outcomes.push({ item: item.id, status: done.outcome, detail: done.line ?? (done.outcome === 'noop' ? 'already right' : 'done') });
    } catch (error) {
      // A detail the journal grammar refuses means the input itself is not admissible: nothing ran, so it is a refusal.
      const failure =
        error instanceof StepError
          ? error
          : new StepError(error instanceof Error ? (error.message.split('\n')[0] as string) : String(error), { refused: error instanceof JournalFormatError });
      const phase = failure.rolledBack ? 'rolled_back' : 'failed';
      const reason = failure.message.slice(0, 300).replace(/[\x00-\x1f\x7f]/g, ' ');
      try {
        ctx.journal.append(item.id, phase, { ...failure.detail, reason });
      } catch {
        ctx.journal.append(item.id, phase, { reason: 'the failure detail is not journalable; see the output' });
      }
      outcomes.push({ item: item.id, status: failure.refused ? 'refused' : phase, detail: failure.message, ...(failure.said.length > 0 ? { said: failure.said } : {}), ...(failure.yours === null ? {} : { yours: failure.yours }) });
      exit = failure.refused ? EXIT_REFUSED : EXIT_FAILED;
      for (const line of restoreTrees(ctx, state)) outcomes.push({ item: item.id, status: 'rolled_back', detail: line });
    }
  }
  if (exit === EXIT_OK) commitTrees(ctx, state);
  // Newest first: what a later step built on (an account in a group) is taken back before it.
  return { ok: exit === EXIT_OK, exit, outcomes, undoIfAbandoned: [...state.undo].reverse() };
}

/**
 * On success (spec §7): the stage and the Bun extract directory go; the journal and kept/ stay.
 * Only directories under the instance's own init directory are ever removed.
 */
export const EXTRACT_DIR_NAME = 'bun_extract';
export function cleanupAfterSuccess(ctx: Pick<ActContext, 'initDir' | 'io' | 'lstat'>): string[] {
  const removed: string[] = [];
  for (const name of [STAGE_DIR_NAME, EXTRACT_DIR_NAME]) {
    const path = join(ctx.initDir, name);
    if (ctx.lstat(path) === null) continue;
    ctx.io.removeTree(path, ctx.initDir);
    removed.push(path);
  }
  return removed;
}

/**
 * The guided install's own fapolicyd rule file (40-dedalo-pubhost-init-<instance>.rules: written
 * by deploy/install.sh for the STAGED Bun, fapolicyd_rules.ts header) goes with the stage: the
 * directory it names is removed, so it would name nothing. Only OUR file (its first line), removed
 * by the hash just read; then fapolicyd is told to read its rules again. Called LAST: this process is
 * that Bun. Returns what to tell the operator, or null when no such file is there.
 *
 * C11 S4b F4: `fagenrules --load` answering 0 is the daemon SIGNALLED, not the rules applied — the
 * daemon rereads LATER (its 'Daemon rules updated' came up to 0.36 s after the line that claimed
 * it). Removing a rule is only observable as a DENIAL of what it let run — the staged Bun, which
 * is this process, in a stage a converged run has already removed — so no probe is run: the line
 * says the load was SENT and that it was read is NOT confirmed, never an outcome it did not observe
 * (bun_admit.ts, whose rule ADMITS a program it can run, probes; install.sh words its own unprobed
 * load the same way).
 */
export function removeInstallerFapolicydRules(ctx: Pick<ActContext, 'instance' | 'io' | 'lstat'>, stageGone = true): string | null {
  const name = initFapolicydRulesName(ctx.instance);
  const path = fapolicydRulesPath(name);
  if (ctx.lstat(path)?.type !== 'file') return null;
  const file = ctx.io.readOperatorFile(path);
  if (!isOurFapolicydRules(new TextDecoder().decode(file.bytes), name)) return null;
  ctx.io.removeOperatorFile(path, file.sha);
  const load = ctx.io.fapolicydExec?.fapolicydRulesLoad() ?? null;
  // A run that did not converge keeps its stage: the next `sh install.sh` writes the file again for it.
  const why = stageGone ? 'the rule that let the staged Bun of this install run: the stage is gone' : 'the rule that let the Bun of this run run; install.sh writes it again when it runs again';
  if (load?.code === 0) return `removed ${path} (${why}); fapolicyd was told to read its rules again (fagenrules --load), but that it did is NOT confirmed: the daemon applies a load moments later, and init does not wait to see it`;
  return `removed ${path} (${why}), but fapolicyd did not read its rules again: it still holds that rule. Run: fagenrules --load`;
}

/* ── resume (§7) ──────────────────────────────────────────────────────────────────── */

export interface ResumeReport {
  /** Items whose open begin was closed here, and how. */
  readonly settled: readonly { readonly item: string; readonly phase: 'done' | 'rolled_back' | 'failed'; readonly detail: string }[];
  /** Items whose state matches neither side: a decision showing the diff against the backup (run.ts renders it). */
  readonly decisions: readonly { readonly item: string; readonly target: string; readonly backup: string }[];
  /** Items left to the re-run (idempotent actions; secrets are prompted again). */
  readonly rerun: readonly string[];
}

function str(detail: Readonly<Record<string, unknown>>, key: string): string | null {
  const value = detail[key];
  return typeof value === 'string' ? value : null;
}

function strings(detail: Readonly<Record<string, unknown>>, key: string): string[] {
  const value = detail[key];
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function removeTemps(ctx: ActContext, temps: readonly string[]): void {
  for (const temp of temps) {
    if (ctx.lstat(temp) === null) continue;
    if (temp.endsWith(INIT_TEMP_SUFFIX)) ctx.io.removeInitTemp(temp, sharedPin(ctx, temp));
    else if (temp.endsWith('.dedalo-provision.tmp')) ctx.io.removeTemp(temp);
  }
}

/** The current sha of a file, or null when it is absent. */
function shaOf(ctx: ActContext, path: string): string | null {
  if (ctx.lstat(path) === null) return null;
  return ctx.io.readOperatorFile(path).sha;
}

function restoreBackup(ctx: ActContext, target: string, backup: string, previous: unknown): void {
  const meta = previous as { uid: number; gid: number; mode: number } | null;
  const bytes = ctx.io.readOperatorFile(backup).bytes;
  ctx.io.writeBytesAtomic(target, bytes, meta?.mode ?? 0o644, meta?.uid ?? 0, meta?.gid ?? 0);
  if (ctx.selinux.mode === 'permissive' || ctx.selinux.mode === 'enforcing') ctx.exec.restorecon([{ path: target, recursive: false }], false);
}

function dismod(ctx: ActContext, mods: readonly string[]): string | null {
  return ctx.family === 'debian' ? disableModulesAgain(ctx.exec, mods) : null;
}

/**
 * Whether the target already holds what the transaction writes: its journaled afterSha — a vhost
 * edit's new bytes, and (RCZ-184) a map seed's too, of BOTH kinds: the kept bytes of a mixed file,
 * the include at the hand map's own path. A seed whose file goes journals none (the journal holds
 * only real shas): there, and for a seed begun before afterSha was journaled, a stand-alone
 * file's absence is the written state.
 */
function reachedAfter(d: Readonly<Record<string, unknown>>, isSeed: boolean, current: string | null): boolean {
  const afterSha = str(d, 'afterSha');
  if (afterSha !== null) return current === afterSha;
  return isSeed && d.standalone === true && current === null;
}

/** An operator-file transaction's open begin, settled by the target's sha (spec §7). */
function resumeOperatorFile(ctx: ActContext, record: JournalRecord): { phase: 'done' | 'rolled_back'; detail: string } | 'decision' {
  const d = record.detail;
  const target = str(d, 'target');
  const backup = str(d, 'backup');
  const beforeSha = str(d, 'beforeSha');
  if (target === null || backup === null || beforeSha === null) {
    // The run died before the transaction's own begin: nothing was touched.
    return { phase: 'rolled_back', detail: 'the transaction never started; nothing to undo' };
  }
  const mods = strings(d, 'mods');
  const seeded = strings(d, 'seeded');
  const isSeed = record.item.startsWith('web.nginx_manual_map') || 'standalone' in d;
  const current = shaOf(ctx, target);
  const backupExists = ctx.lstat(backup) !== null;
  const undo = (): string | null => {
    if (backupExists && current !== beforeSha) restoreBackup(ctx, target, backup, d.previous);
    for (const path of seeded) if (ctx.lstat(path) !== null) ctx.io.removeTree(path, dirname(path));
    return dismod(ctx, mods);
  };
  const lock = ctx.webLock();
  try {
    if (reachedAfter(d, isSeed, current)) {
      const settled = configtestAndReload(ctx, undo);
      return settled.outcome === 'done'
        ? { phase: 'done', detail: 'the edit was in place: configtest and reload passed' }
        : { phase: 'rolled_back', detail: settled.reason as string };
    }
    if (current === beforeSha) {
      for (const path of seeded) if (ctx.lstat(path) !== null) ctx.io.removeTree(path, dirname(path));
      const left = dismod(ctx, mods);
      const test = ctx.exec.webConfigtest(ctx.layout.web.configtestBin, ctx.layout.web.server);
      return { phase: 'rolled_back', detail: `the file was untouched; ${left === null ? '' : `${left}; `}configtest exit ${test.code}` };
    }
    return 'decision';
  } finally {
    lock.release();
  }
}

/**
 * An operator file changed after an interrupted edit, closed AS IT STANDS once the operator said it is
 * right (RDA-853: the refusal's own advice, "fix it by hand, then re-run", met the same refusal for
 * ever). The web server judges it first; nothing is written or put back. Null when closed, else why not.
 */
export function keepOperatorFile(ctx: ActContext, item: string, target: string): string | null {
  const lock = ctx.webLock();
  try {
    const test = ctx.exec.webConfigtest(ctx.layout.web.configtestBin, ctx.layout.web.server);
    if (test.code !== 0) return ['the web server refuses its configuration as it stands (nothing was reloaded); it said:', ...configtestLines(test).map(line => `  ${line}`)].join('\n');
    const unit = ctx.layout.web.unit;
    if (ctx.exec.reloadUnit(unit).code !== 0 || !pollActive(ctx, unit)) return `${unit} is not active after the reload; see journalctl -u ${unit} --since -2min -o cat`;
    ctx.journal.append(item, 'skipped', { resumed: true, target, reason: 'closed by the operator: the file is right as it stands (configtest and reload passed)' });
    return null;
  } finally {
    lock.release();
  }
}

/**
 * `--resume`: closes every open begin (oldest first). Never decides an operator file whose
 * bytes match neither side — that becomes a decision for the operator.
 */
export function resumeOpen(open: readonly JournalRecord[], ctx: ActContext): ResumeReport {
  const settled: { item: string; phase: 'done' | 'rolled_back' | 'failed'; detail: string }[] = [];
  const decisions: { item: string; target: string; backup: string }[] = [];
  const rerun: string[] = [];
  const close = (record: JournalRecord, phase: 'done' | 'rolled_back' | 'failed', detail: string): void => {
    ctx.journal.append(record.item, phase, { resumed: true, reason: detail });
    settled.push({ item: record.item, phase, detail });
  };
  for (const record of open) {
    const d = record.detail;
    removeTemps(ctx, strings(d, 'temps'));
    if ('dst' in d && 'new' in d) {
      const dst = str(d, 'dst') as string;
      const did = restoreTree(dst, ctx.tree.reader, ctx.io);
      close(record, 'rolled_back', `code tree: previous ${did}`);
      rerun.push(record.item);
    } else if ('target' in d || 'beforeSha' in d) {
      const result = resumeOperatorFile(ctx, record);
      if (result === 'decision') decisions.push({ item: record.item, target: str(d, 'target') ?? '', backup: str(d, 'backup') ?? '' });
      else close(record, result.phase, result.detail);
    } else if ('name' in d && 'value' in d && typeof d.value === 'boolean') {
      const name = str(d, 'name') as string;
      if (readSebool(ctx.exec, name) === d.value) close(record, 'done', `${name} has the requested value`);
      else rerun.push(record.item);
    } else {
      // Accounts, paths, the declaration, apply, restarts, API configs (temp removed above; the
      // secret is prompted again): every one is idempotent — the re-run re-observes and acts.
      rerun.push(record.item);
    }
  }
  return { settled, decisions, rerun };
}
