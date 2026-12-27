/**
 * THE DUMB APPLY, AND THE ONE MODULE THAT READS THE HOST.
 *
 * Three functions, and the split between them is the whole safety story of a provisioner
 * that runs as root on a box with a museum's live public site on it:
 *
 *   - `observeHost(layout)` — the ONLY code in this subsystem that looks at a real machine.
 *     It answers "who exists, what stands at each path, what do our own files currently
 *     say" into the plain `HostState` record `plan()` consumes. Nothing else here stats,
 *     spawns `id`, or reads a directory.
 *   - `apply(actions, io)` — executes an ALREADY DECIDED plan, in the order it was given,
 *     through an injected io. It decides NOTHING: whether a unit changed, whether a reload
 *     is warranted, whether a credential may be rewritten — all of that is `plan.ts`,
 *     against a HostState, in a pure function a gate can assert on.
 *   - `check(actions)` — reports that same plan and touches nothing. It takes no io at all,
 *     so a dry run cannot become a wet one by a later edit. That is the difference between
 *     a provisioner and an installer.
 *
 * WHY THE DECIDING LIVES NEXT DOOR. `plan()` is pure, so "the group action precedes the
 * user action that names it with `--gid`" is a test over an array rather than an experiment
 * on a live host — which is the defect this phase closes (`deploy/dedalo-ts.service:45-51`:
 * a `useradd` with no `--user-group` under a unit that hard-requires the group). If this
 * module decided anything, that decision would only be testable against a real machine.
 *
 * THE THREE RULES THIS MODULE DOES OWN, because they are execution and not policy:
 *
 *   1. IN ORDER, AND HALT ON THE FIRST FAILURE. The plan's order IS its meaning — `plan.ts`
 *      places `web_configtest` immediately before `web_reload` precisely so that halting is
 *      what makes reloading a broken configuration impossible. One bad vhost does not take
 *      down one site; it takes down every site the web server serves, this museum's and
 *      every other museum's on the box.
 *   2. NOTHING IS ROLLED BACK. §4's words are the right ones: a failure leaves the previous
 *      state intact and NAMES THE STEP. Undoing would mean deleting files on a museum's
 *      host to recover from a command that failed — a bigger operation than the one that
 *      went wrong.
 *   3. WRITE ONLY WHAT IS NOT ALREADY THERE. The plan already decided this from its
 *      HostState, but the HostState was read a moment earlier; between then and now a
 *      colleague may have edited the vhost. Re-reading costs a read and is the last thing
 *      standing between a stale plan and a surprise. When the bytes already agree, the
 *      write is skipped and SAID to be skipped.
 *
 * NO SECRET IN A REPORT. A report is printed to a terminal and pasted into a ticket, so:
 * this module never puts a credential's bytes into an outcome, a token it mints is written
 * and never returned, and the passwords it hashes for an htpasswd are read inside one
 * function that returns hashes and holds nothing. `check` cannot even reach a filesystem.
 *
 * Precedent: `src/core/media/protection.ts` in the engine — pure builders, a body hash in
 * the header, write only on drift, and a status path that writes nothing.
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  constants as FS,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { agentHomeFor, agentUnitNames, isAgentOrdinal, TURN_HOME_CONFIG, TURN_HOME_SKELETON, TURN_STATE_CLI_DIR } from '../drivers/agent_identity';
import { agentSliceNames, type LiveSlice } from '../drivers/agent_slice';
import { DOORS } from '../drivers/network_profile';
import { SYSTEMD_FLOOR } from '../drivers/unit_properties';
import { certificatePaths } from './certificates';
import { daemonCodeDigest } from './daemon_code';
import { listens } from './daemon_up';
import { parseStamp } from './hash';
import { type AgentLedger, ledgerAllOrdinals, ledgerOrdinals, parseAgentLedger } from './identities';
import { INSTANCE_MARKER, type InstanceLayout, type InstanceManifest, USER_PREFIX } from './layout';
import { linkOwnerCommand, withLinkOwnerCommand } from './link_owner';
import { fileFingerprint, settleReceipt } from './loaded';
import { inPinnedDirectory, inPinnedParent, isUnsupportedDirectoryFlush, mkdirPinned, type PinOptions, renamePinned, syncOf } from './pinned_path';
import {
  type Action,
  type ArchiveAction,
  changesTheHost,
  type EntryType,
  type FileAction,
  type HostState,
  type HtpasswdUser,
  observedPaths,
  type PathObservation,
  parsePolkitVersion,
  releaseStore,
  type TurnHomeRebuildAction,
} from './plan';
import { retiredName } from './remove';
import { renderAll } from './render';
import { SHIM_RELATIVE } from './render/agent_units';
import { foreignEntryArgv, ownIds, type RestoredTree, type RestoredTrees, restoredTree, siteTrees } from './restored_trees';
import { observeSelinux, type SelinuxObservation } from './selinux';
import { movedSites, releaseStores } from './site_moves';

/* ────────────────────────────────────────────────────────────────────────────────────
 * The io seam
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * What a stat tells us that matters here. Deliberately the same three facts a
 * `PathObservation` carries, and deliberately NAMES rather than uids: an action says
 * `owner: 'www-data'`, and a second place in this subsystem that resolved that name to a
 * number would be a second place that could resolve it wrongly.
 *
 * LSTAT SEMANTICS. A symlink reports `type: 'symlink'` and never what it points at — the
 * served links are the museum's published state, and a provisioner that followed one while
 * setting a mode would be setting the mode of a release directory.
 */
export interface PathFacts {
  readonly type: EntryType;
  /** Permission bits only (`& 0o7777`), setgid included — never the file-type bits. */
  readonly mode: number;
  readonly owner: string;
  readonly group: string;
  /**
   * The filesystem it lives on (`st_dev`). Read by the one rename that must prove it stays on one
   * filesystem before it moves anything (the turn HOME rebuild); absent from a stand-in io that
   * does not state it, which that rebuild refuses rather than assumes.
   */
  readonly dev?: number;
  /** Which file it is (`loaded.ts` `fileFingerprint`): recorded for a credential minted by this run. */
  readonly ino?: number;
  readonly size?: number;
  readonly mtimeMs?: number;
}

/** The result of running one command. `code` is the exit status; 127 means "not found". */
export interface ExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** An archived tree (the retired shared HOME, a removed site's agent state): root:root, this. */
export const ARCHIVE_MODE = 0o700;

/**
 * EVERYTHING `apply` IS ALLOWED TO DO, as one injected interface.
 *
 * It exists so a gate can run a FULL apply against a temporary prefix with `exec` stubbed,
 * and — the property that matters most — so a second apply can be proven to be a no-op BY
 * COUNTING THE CALLS rather than by reading the report the same code wrote. A report that
 * says "nothing changed" is a claim; zero `writeFile` calls is a fact.
 *
 * Deliberately small, and deliberately not a filesystem: no `readdir`, no `rm`, no copy. A
 * provisioner that could delete is a provisioner that will one day delete a museum's
 * published site, and removal is a separate verb with its own refusals (`--purge-published`,
 * archive rather than delete) that does not belong behind this interface.
 *
 * `mintToken` and `hashPassword` are in here with the filesystem doors for one reason: they
 * are the two operations whose RESULT must never be asserted on. A gate that could predict
 * the token would be a gate demanding the token be predictable. Injected, they are also
 * fast — a suite that bcrypt-hashed for real would pay 100ms a run to prove nothing.
 */
export interface ProvisionIo {
  /** Facts about a path, or null when it does not exist. Never throws for absence. */
  stat(path: string): PathFacts | null;
  /** The bytes, or null when the path is absent or unreadable. Never throws for absence. */
  readFile(path: string): string | null;
  /** Create a directory, parents included. The mode is asserted separately: umask lies. */
  mkdir(path: string): void;
  /** Make `path` hold exactly these bytes, with this mode. Atomic where the host allows. */
  writeFile(path: string, body: string, mode: number): void;
  /** Create a symlink at `path` pointing at `target`. Never re-points an existing one. */
  symlink(path: string, target: string): void;
  /** `chown -h`: sets the LINK's ownership, never the target's. */
  chown(path: string, owner: string, group: string): void;
  chmod(path: string, mode: number): void;
  /**
   * Run a command. The argv comes from the plan; it never carries a credential VALUE — and never
   * a path under a declared tree (`assertPlanIsCoherent`, law 5): a command that works over one
   * names it `.` and is run IN it (`inDir`), the directory reached pinned (RCX-113). A directory
   * that cannot be reached that way is a failed command (126), never a run somewhere else.
   */
  exec(argv: readonly string[], inDir?: string): ExecResult;
  /**
   * Rename a tree aside (LEAD-1b: the retired agent HOME, a removed site's agent state). The
   * one way this io moves bytes; nothing is ever copied or deleted through it.
   */
  rename(from: string, to: string): void;
  /**
   * Remove ONE generated agent unit file of a site that is no longer declared. The plan may
   * emit nothing else for it (`assertPlanIsCoherent`), and it follows no link.
   */
  unlink(path: string): void;
  /** Mint a credential. Returned to the writer and to nothing else, ever. */
  mintToken(bytes: number, encoding: 'base64url'): string;
  /** One bcrypt line's worth of hash. The password reaches this and stops here. */
  hashPassword(password: string): string;
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * The reports
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * WHAT HAPPENED TO ONE ACTION. Three statuses and no fourth: it was carried out, it was
 * deliberately not carried out, or it failed. "Skipped" is a first-class outcome and always
 * carries its reason, because silence must not read as success — a run that printed only
 * what it did would look identical whether it reloaded nothing because nothing had changed
 * or because it never got that far.
 */
export interface ActionOutcome {
  /** The action itself, so the caller formats it with `plan.describe()` — one voice. */
  readonly action: Action;
  readonly status: 'done' | 'skipped' | 'failed';
  /** WHY, in one line: paths, modes, owners, command output. Never a byte of content. */
  readonly detail: string;
}

export interface ApplyReport {
  /** False as soon as one action failed. The caller's exit status. */
  readonly ok: boolean;
  /** One entry per action, in the order the plan gave them. Length always matches. */
  readonly outcomes: readonly ActionOutcome[];
  readonly done: number;
  readonly skipped: number;
  readonly failed: number;
  /** Did anything on the host actually change? False is the answer a second run gives. */
  readonly changed: boolean;
  /** Every path whose bytes were written, in write order. */
  readonly written: readonly string[];
  /**
   * Files an OPERATOR must place — a provider key, an adopted password file. Not failures:
   * the run did everything it could, and this is the list of what remains. A caller that
   * exits 0 with a non-empty `awaiting` has told a museum its daemon is provisioned when
   * it cannot start, so the CLI treats this as non-zero and says so.
   */
  readonly awaiting: readonly string[];
  /** The action that stopped the run, or null. Named so the caller need not search. */
  readonly failure: ActionOutcome | null;
}

/**
 * The dry run, as a record. It carries the plan itself rather than a rendering of it: the
 * CLI owns the words (`plan.describe()`), so a `check` report and an `apply` report cannot
 * describe one action two different ways.
 */
export interface CheckReport {
  readonly actions: readonly Action[];
  /** Would this run change the host at all? An `awaiting` file alone is not a change. */
  readonly willChange: boolean;
  /** How many of each kind — the one-line summary an operator reads first. */
  readonly byKind: Readonly<Record<string, number>>;
  /** Paths whose bytes would be written, each with the disposition the plan gave. */
  readonly writes: readonly { readonly path: string; readonly disposition: string }[];
  /** Commands that would run, verbatim. An operator must read the exact argv beforehand. */
  readonly execs: readonly (readonly string[])[];
  /** Per entry of `execs`: the directory the command runs IN (its `.`), or null. Absent = all null. */
  readonly execDirs?: readonly (string | null)[];
  /** Files only an operator can supply. A non-empty list is a run that will not finish. */
  readonly awaiting: readonly string[];
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * apply
 * ──────────────────────────────────────────────────────────────────────────────────── */

/** `20261001T000000Z` — a compact UTC instant for an archived tree's name. */
/** Where an archive goes, as a plan or a dry run spells it (the instant is apply's). */
export function archiveTarget(action: ArchiveAction): string {
  return 'beside' in action.to ? `${action.from}.retired-<utc>` : `${action.to.dir}/${action.to.stem}.<utc>`;
}

function archiveStamp(at: Date): string {
  return at.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/** Mode as an operator reads it in a §3 row: four octal digits, setgid visible. */
function octal(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, '0');
}

/**
 * The first lines of a command's own output, bounded — a report is read, not archived. Control
 * characters are shown as `?`: `find` prints names an agent chose, and a name carrying a
 * terminal escape must not rewrite what the operator reads (RDA-100).
 */
function firstLines(text: string, lines = 2, max = 400): string {
  const trimmed = text
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '?')
    .split('\n')
    .filter(line => line.trim() !== '')
    .slice(0, lines)
    .join(' | ');
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/** The run's own bookkeeping. Not exported: it is the run, not the report. */
interface RunState {
  readonly written: string[];
  readonly awaiting: string[];
}

/**
 * Bring one path's mode and ownership to what the action states, and say what moved.
 *
 * Re-asserted on every run, including runs that write nothing: a mode is not something set
 * once at install time, it is a property the host must hold, and a hand `chmod 777` on a
 * museum's htpasswd is exactly what a scheduled provisioner exists to put back. It costs a
 * `stat`, and when the host already agrees it performs ZERO mutating calls — which is what
 * lets the idempotence gate count calls instead of trusting a report.
 */
function reconcileAccess(
  io: ProvisionIo,
  path: string,
  owner: string,
  group: string,
  mode: number | null,
): string[] {
  const facts = io.stat(path);
  if (!facts) return [];
  const moved: string[] = [];
  // A symlink has no mode worth setting — §3 writes the mode column as '—' for the served
  // links — and chmod on one would silently apply to whatever it points at on some hosts.
  if (mode !== null && facts.type !== 'symlink' && (facts.mode & 0o7777) !== (mode & 0o7777)) {
    io.chmod(path, mode);
    moved.push(`mode ${octal(facts.mode)} → ${octal(mode)}`);
  }
  if (facts.owner !== owner || facts.group !== group) {
    io.chown(path, owner, group);
    moved.push(`owner ${facts.owner}:${facts.group} → ${owner}:${group}`);
  }
  return moved;
}

/** Run one command and turn it into an outcome. The argv is reported verbatim. */
function runCommand(
  io: ProvisionIo,
  argv: readonly string[],
  succeedsOn: readonly number[] = [0],
  inDir?: string,
): { ok: boolean; detail: string } {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some(part => typeof part !== 'string')) {
    return {
      ok: false,
      detail:
        'the action carries no runnable argv. Every command this provisioner runs is spelled by ' +
        'the plan, so that an operator reads the exact argv in --check before it runs as root.',
    };
  }
  const result = inDir === undefined ? io.exec(argv) : io.exec(argv, inDir);
  const spelled = inDir === undefined ? argv.join(' ') : `${argv.join(' ')} (in ${inDir})`;
  if (succeedsOn.includes(result.code)) return { ok: true, detail: spelled };
  const output = firstLines(`${result.stderr}\n${result.stdout}`);
  return { ok: false, detail: `\`${spelled}\` exited ${result.code}${output ? `: ${output}` : ''}` };
}

/**
 * EXECUTE THE PLAN, IN ORDER, AND STOP AT THE FIRST FAILURE.
 *
 * In order and never reordered: a sort here would quietly overrule the gate that asserts on
 * the array, and the array is where the ordering law lives. Everything after a failure is
 * reported as skipped, by name, so the report is a complete account of the plan rather than
 * a truncated one — an operator must be able to see what did NOT happen.
 */
export function apply(actions: readonly Action[], io: ProvisionIo): ApplyReport {
  const outcomes: ActionOutcome[] = [];
  const state: RunState = { written: [], awaiting: [] };
  let failure: ActionOutcome | null = null;

  for (const action of actions) {
    if (failure) {
      outcomes.push({
        action,
        status: 'skipped',
        detail: `not attempted — the run stopped at the previous failure (${failure.action.kind})`,
      });
      continue;
    }
    // A THROWN io ERROR IS A NAMED FAILURE, NOT A STACK TRACE. `mkdir` on a read-only
    // filesystem, a rename across a full disk, a `chown` that cannot resolve a group the
    // declaration named: all of them are ordinary conditions on a museum's host, and all of
    // them must leave the operator with the same report as any other failure — the step,
    // the reason, and everything after it marked not attempted. A provisioner that died
    // mid-run would leave the host in a state nothing described.
    let outcome: ActionOutcome;
    try {
      outcome = executeOne(action, io, state);
    } catch (error) {
      outcome = {
        action,
        status: 'failed',
        detail: `${action.kind}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    outcomes.push(outcome);
    if (outcome.status === 'failed') failure = outcome;
  }

  const done = outcomes.filter(entry => entry.status === 'done').length;
  const skipped = outcomes.filter(entry => entry.status === 'skipped').length;
  const failed = outcomes.filter(entry => entry.status === 'failed').length;

  return Object.freeze({
    ok: failed === 0,
    outcomes: Object.freeze(outcomes),
    done,
    skipped,
    failed,
    changed: state.written.length > 0 || outcomes.some(entry => entry.status === 'done'),
    written: Object.freeze([...state.written]),
    awaiting: Object.freeze([...state.awaiting]),
    failure,
  });
}

/** One action, one outcome. Every branch either changes the host or explains why it did not. */
function executeOne(action: Action, io: ProvisionIo, state: RunState): ActionOutcome {
  switch (action.kind) {
    // ── The identities. NOT idempotent by nature (`groupadd` on an existing group is an
    // error, not a no-op), which is exactly why they are plan-decided: the planner has the
    // host's users and groups in its HostState and emits these only when they are missing.
    // This module runs the argv it was handed, in the position it was handed it — which is
    // what makes "the group comes first" assertable.
    case 'group': {
      const result = runCommand(io, action.argv);
      return result.ok
        ? { action, status: 'done', detail: `group '${action.name}' created — ${result.detail}` }
        : { action, status: 'failed', detail: `group '${action.name}': ${result.detail}` };
    }

    case 'user': {
      const result = runCommand(io, action.argv);
      return result.ok
        ? {
            action,
            status: 'done',
            detail: `user '${action.name}' created in group '${action.group}' — ${result.detail}`,
          }
        : { action, status: 'failed', detail: `user '${action.name}': ${result.detail}` };
    }

    // ── A root, a config directory, a webspace. The mode is not decoration: 2750 on a
    // webspace is what keeps one museum's UNPUBLISHED preprod tree out of every other uid
    // on the box, and the setgid bit is what makes a published release readable by the web
    // server at all.
    case 'dir': {
      const facts = io.stat(action.path);
      if (facts && facts.type !== 'dir') {
        return {
          action,
          status: 'failed',
          detail:
            `'${action.path}' exists and is a ${facts.type}, not a directory. The declaration ` +
            'says it is a root; nothing was created and nothing was changed.',
        };
      }
      if (!facts) {
        io.mkdir(action.path);
        // Fresh, so both are asserted rather than compared: `mkdir` is subject to the umask,
        // and a directory created by root is owned by root until it is not.
        io.chmod(action.path, action.mode);
        io.chown(action.path, action.owner, action.group);
        state.written.push(action.path);
        return {
          action,
          status: 'done',
          detail: `created ${action.path} ${action.owner}:${action.group} ${octal(action.mode)}`,
        };
      }
      const moved = reconcileAccess(io, action.path, action.owner, action.group, action.mode);
      return moved.length === 0
        ? {
            action,
            status: 'skipped',
            detail: `${action.path} already ${action.owner}:${action.group} ${octal(action.mode)}`,
          }
        : { action, status: 'done', detail: `${action.path}: ${moved.join(', ')}` };
    }

    // ── One file: a rendered artifact, a root marker, a minted token, a hashed htpasswd, or
    // a credential only a human can place. WHICH of those it is, is the plan's word
    // (`disposition` + `content`), and this branch is where all four become bytes.
    case 'file':
      return applyFile(action, io, state);

    // ── A served link. CREATE-IF-ABSENT AND NOTHING ELSE: an existing link points at
    // whatever the daemon last published, and re-pointing it here would roll a museum's live
    // site back to an empty placeholder. The provisioner's only job is that the path EXISTS
    // before the web server is reloaded.
    case 'symlink': {
      const facts = io.stat(action.path);
      if (facts && facts.type === 'symlink') {
        const moved = reconcileAccess(io, action.path, action.owner, action.group, null);
        return moved.length === 0
          ? {
              action,
              status: 'skipped',
              detail: `${action.path} is already a link — a published site is never re-pointed`,
            }
          : { action, status: 'done', detail: `${action.path}: ${moved.join(', ')}` };
      }
      if (facts) {
        return {
          action,
          status: 'failed',
          detail:
            `'${action.path}' is a ${facts.type} where the served link must be. Replacing it ` +
            'means deleting a directory a museum may have published into; refusing.',
        };
      }
      // The parent, if the host does not have it. Same reading as a `dir` action's own
      // `mkdir -p`: the ancestors this subsystem does not derive (the webspace base, the
      // web server's `sites-enabled/`) are ordinary root-owned 0755 directories with no
      // matrix row, and creating one as a side effect is the honest reading of that. It is
      // not a decision — the plan already decided this link must exist, and failing on
      // `ENOENT` for a directory every distro ships would name the wrong problem.
      io.mkdir(dirname(action.path));
      io.symlink(action.path, action.target);
      // `chown -h`, never through the link: the target is a release store owned by the same
      // uid, and following the link would be setting ownership on published content.
      io.chown(action.path, action.owner, action.group);
      state.written.push(action.path);
      return {
        action,
        status: 'done',
        detail: `linked ${action.path} -> ${action.target} (${action.owner}:${action.group})`,
      };
    }

    // ── A command. EVERY exec is fatal on failure, which is what the plan's ordering relies
    // on: `web_configtest` stands immediately before `web_reload`, so halting here is the
    // mechanism that makes reloading a broken configuration impossible.
    case 'exec': {
      const result = runCommand(io, action.argv, action.succeedsOn, action.in);
      if (result.ok) return { action, status: 'done', detail: result.detail };
      // A failure over a path that does not exist (a declared site's workspace the museum
      // has not created yet) is a skip, and says so; any other failure halts the run.
      if (action.absentOk !== undefined && io.stat(action.absentOk) === null) {
        return { action, status: 'skipped', detail: `${action.absentOk} does not exist yet — nothing to ${action.step}` };
      }
      const consequence =
        action.step === 'web_configtest'
          ? ' — NOTHING was reloaded and the running configuration is untouched'
          : '';
      return { action, status: 'failed', detail: `${action.step}: ${result.detail}${consequence}` };
    }

    // ── A tree moved aside (LEAD-1b). Renamed, never copied and never deleted; its name is
    // stamped with THIS instant, and an existing archive is never overwritten.
    case 'archive': {
      const facts = io.stat(action.from);
      if (!facts) return { action, status: 'skipped', detail: `${action.from} is not there — nothing to archive` };
      const now = new Date();
      const to = 'beside' in action.to ? retiredName(action.from, now) : join(action.to.dir, `${action.to.stem}.${archiveStamp(now)}`);
      if (io.stat(to)) {
        return { action, status: 'failed', detail: `'${to}' already exists; an archive is never overwritten` };
      }
      // CLOSED BEFORE IT MOVES: an archive is root's alone. The retired shared HOME was 2770
      // <svc>:<instance group>, and `beside` leaves it in the state dir (root 0755) — readable to
      // every site identity, whose PRIMARY group is the instance group, so every site's run could
      // read every other site's pre-migration `~/.claude`. The directory ITSELF is re-owned and
      // re-moded (never recursively: nothing is followed through what an agent planted inside),
      // and only a directory: `chmod` follows a link.
      if (facts.type !== 'dir') {
        return { action, status: 'failed', detail: `'${action.from}' is a ${facts.type}, not a directory; an archive is never a link` };
      }
      io.chown(action.from, 'root', 'root');
      io.chmod(action.from, ARCHIVE_MODE);
      io.rename(action.from, to);
      state.written.push(to);
      return { action, status: 'done', detail: `archived ${action.from} -> ${to}` };
    }

    // ── A removed site's generated agent unit file. Absent is a skip; a symlink is refused.
    case 'unlink': {
      const facts = io.stat(action.path);
      if (!facts) return { action, status: 'skipped', detail: `${action.path} is already gone` };
      if (facts.type !== 'file') {
        return { action, status: 'failed', detail: `'${action.path}' is a ${facts.type}, not the generated unit file; refusing` };
      }
      io.unlink(action.path);
      state.written.push(action.path);
      return { action, status: 'done', detail: `removed ${action.path}` };
    }

    // ── A pre-S3 turn HOME rebuilt root's (S3-HOME). Staged, carried by rename, archived,
    // swapped — never re-owned in place, never copied, never deleted.
    case 'turn_home_rebuild':
      return rebuildTurnHome(action, io, state);

    default: {
      // Exhaustiveness as a compile error. A new action kind must be given an execution
      // rule HERE, in the same commit that adds it — never defaulted to "ignore", which
      // would make the provisioner silently skip the one step the release added.
      const unreachable: never = action;
      throw new Error(
        `apply: action kind '${String((unreachable as Action).kind)}' has no execution rule. ` +
          'Every action the plan can emit is executed by name; nothing is ignored.',
      );
    }
  }
}

/** Owner and group of a skeleton row, resolved for one rebuild. */
function skeletonOwner(action: TurnHomeRebuildAction, owner: 'root' | 'identity'): { owner: string; group: string } {
  return owner === 'root' ? { owner: 'root', group: 'root' } : { owner: action.identity, group: action.group };
}

/**
 * A directory of the staging tree, as the skeleton says: created when absent, its owner and
 * mode re-asserted when present (staging sits in root's 0755 site directory and its only
 * identity-owned part belongs to an identity the plan proved idle). Anything else standing
 * there is refused — the staging tree is never written through.
 */
function ensureStagedDir(io: ProvisionIo, path: string, owner: string, group: string, mode: number): void {
  const facts = io.stat(path);
  if (facts && facts.type !== 'dir') {
    throw new Error(`'${path}' is a ${facts.type} where the staged turn HOME needs a directory; nothing more was moved`);
  }
  if (!facts) {
    io.mkdir(path);
    io.chmod(path, mode);
    io.chown(path, owner, group);
    return;
  }
  reconcileAccess(io, path, owner, group, mode);
}

/**
 * Is a staged turn HOME complete enough to swap in? Every directory row of the skeleton is a
 * directory with the skeleton's owner. (The io has no readdir, by design: staging is root's
 * and sits in root's directory, and the one identity-owned part belongs to a proved-idle
 * identity — so the rows are what can be in it. Conformance checks the closed world before
 * any run.)
 */
function stagedProblem(action: TurnHomeRebuildAction, io: ProvisionIo): string | null {
  for (const row of TURN_HOME_SKELETON) {
    if (row.type !== 'dir') continue;
    const path = row.rel === '.' ? action.staging : join(action.staging, row.rel);
    const facts = io.stat(path);
    const want = skeletonOwner(action, row.owner);
    if (!facts || facts.type !== 'dir' || facts.owner !== want.owner) {
      return `'${path}' is ${facts ? `a ${facts.type} of ${facts.owner}` : 'absent'}, and the staged turn HOME needs a directory of ${want.owner}`;
    }
  }
  return null;
}

/**
 * A CARRY SOURCE, PROVED: `from` (relative to the old HOME) is a real entry of `type` owned by the
 * identity, and EVERY directory between the HOME and it is the identity's real directory — so a
 * rename by root moves exactly what the identity left in its own HOME, never what a planted link
 * points at (`state` → `/etc`, `.claude` → another site's tree). The identity is proved idle
 * (`pgrep -U`, earlier in the plan), so nothing swaps a component between this and the rename.
 * Null when it may be carried; else why not (or `absent`).
 */
function carrySourceProblem(io: ProvisionIo, home: string, entry: TurnHomeRebuildAction['carry'][number], identity: string): string | null {
  const parts = entry.from.split('/');
  let path = home;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const facts = io.stat(path);
    if (!facts) return 'absent';
    const last = index === parts.length - 1;
    const want = last ? entry.type : 'dir';
    if (facts.type !== want || facts.owner !== identity) {
      return `${last ? '' : `its parent '${parts.slice(0, index + 1).join('/')}' is `}a ${facts.type} of ${facts.owner}, not the identity's ${want}`;
    }
  }
  return null;
}

/**
 * S3-HOME — REBUILD ONE TURN HOME ROOT'S (`TurnHomeRebuildAction`). In order:
 *
 *   1. RESUME: `staging` present and `home` absent is the one crash state — checked, swapped.
 *   2. GUARDS: a `home` that is not a directory is refused; so is a rebuild whose HOME, site
 *      directory and archive are not ONE filesystem (`st_dev`), whose archive directory is
 *      missing, or whose archive name is taken — each refused with NOTHING moved (a rename across
 *      filesystems would fail half-way; an archive is never overwritten).
 *   3. STAGE: the skeleton's directories at `staging` (root 0755, `state` the identity's 0700,
 *      `.config` root 0755). The `.gitconfig` is the artifact phase's, after this.
 *   4. CARRY, by rename and only the allowlist (`TURN_HOME_CARRY`): a real entry of the expected
 *      type owned by the identity, under the identity's real directories (`carrySourceProblem`).
 *      A link or a foreign entry is NOT carried — it is named in the result and archived with the
 *      rest. A carry target that already exists (a resumed partial run, or an earlier source of
 *      the same state) is never overwritten. The CLI's directory (`state/claude`) exists after.
 *   5. ARCHIVE: the old HOME closed root:root 0700 (the directory itself, never recursively —
 *      nothing is followed through what a turn planted inside) and renamed to
 *      `<retired.dir>/<stem>.<utc>` (the name proved free in step 2).
 *   6. SWAP: `staging` renamed to `home`.
 */
function rebuildTurnHome(action: TurnHomeRebuildAction, io: ProvisionIo, state: RunState): ActionOutcome {
  const { home, staging } = action;
  const homeFacts = io.stat(home);

  if (!homeFacts) {
    if (!io.stat(staging)) {
      return {
        action,
        status: 'failed',
        detail: `neither '${home}' nor its staging '${staging}' exists — the host changed since the plan was made; re-run`,
      };
    }
    const problem = stagedProblem(action, io);
    if (problem) return { action, status: 'failed', detail: `the staged turn HOME cannot be swapped in: ${problem}` };
    io.rename(staging, home);
    state.written.push(home);
    return { action, status: 'done', detail: `resumed: ${staging} -> ${home} (the staged turn HOME swapped in)` };
  }
  if (homeFacts.type !== 'dir') {
    return { action, status: 'failed', detail: `'${home}' is a ${homeFacts.type}, not a directory; nothing was moved` };
  }

  // 2. ONE FILESYSTEM, proved before anything moves.
  const archiveFacts = io.stat(action.retired.dir);
  const siteFacts = io.stat(dirname(home));
  if (!archiveFacts || archiveFacts.type !== 'dir') {
    return { action, status: 'failed', detail: `the archive directory '${action.retired.dir}' is ${archiveFacts ? `a ${archiveFacts.type}` : 'absent'}; nothing was moved` };
  }
  const devices = [homeFacts.dev, siteFacts?.dev, archiveFacts.dev];
  if (devices.some(dev => dev === undefined) || new Set(devices).size !== 1) {
    return {
      action,
      status: 'failed',
      detail:
        `'${home}', its site directory and the archive '${action.retired.dir}' are not one filesystem ` +
        `(st_dev ${devices.map(dev => (dev === undefined ? '?' : String(dev))).join(', ')}): the rebuild moves by rename, ` +
        `which cannot cross one. Nothing was moved; put the agent state root on one filesystem`,
    };
  }

  // …and the archive's name is free: an archive is never overwritten, and a refusal after the
  // carry would leave the state half-moved — so it is refused HERE, before anything moves.
  const archive = join(action.retired.dir, `${action.retired.stem}.${archiveStamp(new Date())}`);
  if (io.stat(archive)) {
    return { action, status: 'failed', detail: `'${archive}' already exists; an archive is never overwritten. Nothing was moved` };
  }

  // 3. The skeleton's directories, staged.
  for (const row of TURN_HOME_SKELETON) {
    if (row.type !== 'dir') continue;
    const { owner, group } = skeletonOwner(action, row.owner);
    ensureStagedDir(io, row.rel === '.' ? staging : join(staging, row.rel), owner, group, row.mode);
  }
  const identityMode = TURN_HOME_SKELETON.find(row => row.owner === 'identity' && row.type === 'dir')?.mode ?? 0o700;

  // 4. The CLI's state, carried by rename — the allowlist only.
  const carried: string[] = [];
  const notCarried: string[] = [];
  for (const entry of action.carry) {
    const to = join(staging, entry.to);
    const problem = carrySourceProblem(io, home, entry, action.identity);
    if (problem === 'absent') continue;
    if (problem !== null) {
      notCarried.push(`${entry.from} (${problem})`);
      continue;
    }
    if (io.stat(to)) {
      notCarried.push(`${entry.from} (its target ${entry.to} already exists)`);
      continue;
    }
    // Every directory above a nested target (`state/claude/…`): the identity's, 0700.
    let parent = staging;
    for (const part of dirname(entry.to).split('/')) {
      parent = join(parent, part);
      if (!io.stat(parent)) ensureStagedDir(io, parent, action.identity, action.group, identityMode);
    }
    io.rename(join(home, entry.from), to);
    carried.push(entry.from);
  }
  // The CLI's own directory, fresh when nothing was carried into it.
  if (!io.stat(join(staging, TURN_STATE_CLI_DIR))) {
    ensureStagedDir(io, join(staging, TURN_STATE_CLI_DIR), action.identity, action.group, identityMode);
  }

  // 5. The old HOME, closed and archived (never deleted).
  io.chown(home, 'root', 'root');
  io.chmod(home, ARCHIVE_MODE);
  io.rename(home, archive);

  // 6. The swap.
  io.rename(staging, home);
  state.written.push(home, archive);
  return {
    action,
    status: 'done',
    detail:
      `rebuilt ${home} root's; carried ${carried.length > 0 ? carried.join(', ') : 'nothing'}` +
      `${notCarried.length > 0 ? `; NOT carried (archived): ${notCarried.join(', ')}` : ''}; old HOME archived -> ${archive}`,
  };
}

/**
 * THE FILE BRANCH — the only place in this subsystem that overwrites a file on a live host,
 * and therefore the one with the most refusals.
 *
 * The dispositions, and why each behaves as it does:
 *
 *   - `awaiting` — the file must exist and only a human can supply it. NOTHING is written,
 *     and the path is reported so a run cannot end silently green with a museum's daemon
 *     unable to start.
 *   - `metadata` — the bytes are right and the access is not. The content is never touched:
 *     this is the disposition a CREDENTIAL gets, and re-writing one would destroy the value
 *     the museum placed there.
 *   - `create` / `rewrite` — produce the bytes and write them. A rewrite carries the plan's
 *     `drift` word (hand-edited, stale, unstamped, foreign) and this reports it BY NAME,
 *     because §4 requires a run that reverts a hand edit to say so rather than quietly
 *     reverting it.
 */
function applyFile(action: FileAction, io: ProvisionIo, state: RunState): ActionOutcome {
  if (action.disposition === 'awaiting') {
    state.awaiting.push(action.path);
    return {
      action,
      status: 'skipped',
      detail: `AWAITING AN OPERATOR: ${action.path} — ${action.reason}`,
    };
  }

  if (action.disposition === 'metadata') {
    const facts = io.stat(action.path);
    if (!facts) {
      return {
        action,
        status: 'failed',
        detail:
          `'${action.path}' was there when the plan was made and is gone now. Nothing was ` +
          'written — re-run, and the plan will be made against the host as it is.',
      };
    }
    const moved = reconcileAccess(io, action.path, action.owner, action.group, action.mode);
    return moved.length === 0
      ? { action, status: 'skipped', detail: `${action.path} already ${action.owner}:${action.group}` }
      : { action, status: 'done', detail: `${action.path}: ${moved.join(', ')}` };
  }

  // A CREDENTIAL IS NEVER REWRITTEN, and the check is here as well as in the planner. The
  // planner only ever mints a `random` file it observed to be ABSENT; if one is on disk now,
  // the host changed under the plan and the value on it is the museum's. Re-minting would
  // silently break the engine pairing that value already serves.
  if (action.content.source === 'random' && io.stat(action.path) !== null) {
    return {
      action,
      status: 'skipped',
      detail:
        `${action.path} already holds a credential — it appeared since the plan was made, and ` +
        'a value this tool did not place is never overwritten',
    };
  }

  const made = materialize(action, io);
  if ('refused' in made) {
    return {
      action,
      status: 'failed',
      detail: `'${action.path}': ${made.refused}. Nothing was written, and no part of what was read appears here.`,
    };
  }
  const { body } = made;

  // WRITE ONLY ON DRIFT — re-checked at the instant of the write, not at plan time. The
  // comparison is skipped for the two non-deterministic sources: a bcrypt is salted and a
  // minted token is random, so "the bytes differ" says nothing about either.
  if (action.content.source === 'literal' && io.readFile(action.path) === body) {
    const moved = reconcileAccess(io, action.path, action.owner, action.group, action.mode);
    return moved.length === 0
      ? { action, status: 'skipped', detail: `${action.path} already holds these bytes` }
      : { action, status: 'done', detail: `${action.path}: ${moved.join(', ')}` };
  }

  io.writeFile(action.path, body, action.mode);
  io.chown(action.path, action.owner, action.group);
  state.written.push(action.path);

  // WHAT IS SAID ABOUT IT. Never the content: a rendered artifact's body is harmless and a
  // token's is not, and a report that printed one would be a report an operator learns it is
  // safe to paste. The drift word is stated because reverting a hand edit in silence is how
  // a second source of truth survives to win later.
  const what =
    action.artifactKind !== undefined ? `${action.artifactKind} artifact` : contentNoun(action);
  const why = action.drift ? `, drift: ${action.drift}` : '';
  return {
    action,
    status: 'done',
    detail:
      `${action.disposition === 'create' ? 'wrote' : 'rewrote'} ${action.path} (${what}${why}) ` +
      `${action.owner}:${action.group} ${octal(action.mode)}`,
  };
}

/** What a file IS, in a word — never what it says. */
function contentNoun(action: FileAction): string {
  switch (action.content.source) {
    case 'literal':
    case 'receipt':
      return 'generated file';
    case 'random':
      return 'minted credential';
    case 'htpasswd':
      return 'password file';
    case 'operator':
      return 'operator-supplied file';
  }
}

/**
 * THE BYTES A FILE ACTION ASKS FOR, or why the recipe could not be followed — which the
 * caller turns into a failure that names the FILE and nothing it read.
 *
 * This is the one function in the subsystem that reads a password. It reads it, hashes it,
 * and returns hashes; the plaintext exists inside this call and nowhere else. It is not
 * returned, not logged, not put in an outcome, and not kept — which is the whole reason the
 * plan carries a RECIPE (login names and file paths) instead of content.
 */
function materialize(action: FileAction, io: ProvisionIo): { readonly body: string } | { readonly refused: string } {
  const content = action.content;
  switch (content.source) {
    case 'literal':
      return { body: content.body };

    case 'receipt':
      return { body: settleReceipt(content.body, path => io.stat(path)) };

    case 'random':
      // Written and never returned to the caller. `plan.ts` states the recipe (32 bytes,
      // base64url) precisely so that no value has to travel through a printable plan.
      return { body: `${io.mintToken(content.bytes, content.encoding)}\n` };

    case 'htpasswd':
      return htpasswdBody(content, action.path, io);

    case 'operator':
      // Only ever paired with `awaiting` or `metadata`, both of which returned above. A
      // `create` carrying it would mean the planner asked this module to invent a museum's
      // credential, which is the one thing it must never do.
      return { refused: 'only an operator can supply this file' };
  }
}

/**
 * THE LONGEST PASSWORD BCRYPT TAKES, in bytes (RDA-499). `crypt(3)` — what Apache and nginx check a
 * login with — reads the first 72 and ignores the rest; `Bun.password` hashes a longer one another
 * way, so the reviewer it was written for could never log in, with nothing anywhere saying why.
 */
const BCRYPT_MAX_BYTES = 72;

/**
 * What no login prompt can send (RDA-1780): a line break or another control character, and the byte-order
 * mark some editors put first. Hashed with the password, they make a login that always answers 401.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters ARE the refusal
const UNTYPABLE = /[\u0000-\u001f\u007f]|^\ufeff/;

interface HtpasswdLine {
  readonly name: string;
  readonly line: string;
}

/** The logins of an htpasswd, each with its line as written. */
function htpasswdLines(text: string): HtpasswdLine[] {
  return text
    .split('\n')
    .map(line => line.trim())
    .filter(line => !line.startsWith('#') && line.indexOf(':') > 0)
    .map(line => ({ name: line.slice(0, line.indexOf(':')), line }));
}

/** The lines of the logins that stay (the first of a name, the one a web server reads), or why one could not be kept. */
function keptLines(keep: readonly string[], path: string, io: ProvisionIo): readonly string[] | { readonly refused: string } {
  if (keep.length === 0) return [];
  const present = htpasswdLines(io.readFile(path) ?? '');
  const lines: string[] = [];
  for (const name of keep) {
    const found = present.find(entry => entry.name === name);
    if (!found) return { refused: `the login of reviewer '${name}', whose password file is missing, could not be read from it, and writing it again would lose that login` };
    lines.push(found.line);
  }
  return lines;
}

function htpasswdBody(
  content: { readonly users: readonly HtpasswdUser[]; readonly keep: readonly string[] },
  path: string,
  io: ProvisionIo,
): { readonly body: string } | { readonly refused: string } {
  const kept = keptLines(content.keep, path, io);
  if ('refused' in kept) return kept;
  const lines: string[] = [...kept];
  for (const user of content.users) {
    const text = io.readFile(user.passwordFile);
    if (text === null) return { refused: `the password file '${user.passwordFile}' of reviewer '${user.name}' could not be read` };
    // The trailing newline of a file an operator wrote with an editor is not part of the
    // password. Nothing else is trimmed: leading spaces are somebody's deliberate choice.
    const password = text.replace(/\r?\n$/, '');
    // Hashed, it would be a login that asks for nothing: preprod open to whoever knows the name.
    if (password.trim() === '') {
      return {
        refused:
          `the password file '${user.passwordFile}' of reviewer '${user.name}' holds no password: that login would ` +
          `ask for nothing. Write one in it and apply again`,
      };
    }
    if (Buffer.byteLength(password, 'utf8') > BCRYPT_MAX_BYTES) {
      return {
        refused:
          `the password in '${user.passwordFile}' of reviewer '${user.name}' is longer than ${BCRYPT_MAX_BYTES} bytes, ` +
          `the most a web server's password check reads: that reviewer could not log in. Write a shorter one and apply again`,
      };
    }
    if (UNTYPABLE.test(password)) {
      return {
        refused:
          `the password file '${user.passwordFile}' of reviewer '${user.name}' holds more than one line of plain text (a blank ` +
          `line at its end, a control character or a byte-order mark), which nobody can type: that reviewer could not log ` +
          `in. Write the password alone, on one line, and apply again`,
      };
    }
    lines.push(`${user.name}:${io.hashPassword(password)}`);
  }
  return { body: `${lines.join('\n')}\n` };
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * check
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * THE SAME PLAN, REPORTED, WITH NOTHING TOUCHED.
 *
 * It takes no io at all — not an io it declines to use, none. A dry run holding a handle to
 * a filesystem is one edit away from writing, and the whole value of `--check` is that an
 * operator can run it against a production host at any hour without reading the code first.
 * The signature is the guarantee.
 */
export function check(actions: readonly Action[]): CheckReport {
  const byKind: Record<string, number> = {};
  const writes: { path: string; disposition: string }[] = [];
  const execs: (readonly string[])[] = [];
  const execDirs: (string | null)[] = [];
  const awaiting: string[] = [];

  for (const action of actions) {
    byKind[action.kind] = (byKind[action.kind] ?? 0) + 1;
    switch (action.kind) {
      case 'file':
        if (action.disposition === 'awaiting') awaiting.push(action.path);
        else writes.push({ path: action.path, disposition: action.disposition });
        break;
      case 'dir':
        writes.push({ path: action.path, disposition: action.changes.join('+') });
        break;
      case 'symlink':
        writes.push({ path: action.path, disposition: `link -> ${action.target}` });
        break;
      case 'exec':
        execs.push(action.argv);
        execDirs.push(action.in ?? null);
        break;
      case 'group':
      case 'user':
        execs.push(action.argv);
        execDirs.push(null);
        break;
      case 'archive':
        writes.push({ path: action.from, disposition: `archive -> ${archiveTarget(action)}` });
        break;
      case 'unlink':
        writes.push({ path: action.path, disposition: 'unlink' });
        break;
      case 'turn_home_rebuild':
        writes.push({
          path: action.home,
          disposition: `rebuild root's (staged at ${action.staging}; old HOME archived -> ${action.retired.dir}/${action.retired.stem}.<utc>)`,
        });
        break;
    }
  }

  return Object.freeze({
    actions: Object.freeze([...actions]),
    // An `awaiting` file is not a change: the run will write nothing for it. `plan.ts` owns
    // that distinction (`changesTheHost`), so this asks rather than restating it.
    willChange: actions.some(changesTheHost),
    byKind: Object.freeze(byKind),
    writes: Object.freeze(writes.map(entry => Object.freeze(entry))),
    execs: Object.freeze(execs),
    execDirs: Object.freeze(execDirs),
    awaiting: Object.freeze(awaiting),
  });
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * hostIo — the seam, for real
 * ──────────────────────────────────────────────────────────────────────────────────── */

/** uid → name, gid → name. A number is useless in a report and unusable in a comparison. */
function nameOfUser(uid: number): string {
  const result = spawnSync('id', ['-nu', String(uid)], { encoding: 'utf8' });
  return (result.status === 0 ? result.stdout.trim() : '') || String(uid);
}

function nameOfGroup(gid: number): string {
  const result = spawnSync('getent', ['group', String(gid)], { encoding: 'utf8' });
  const line = result.status === 0 ? result.stdout.trim() : '';
  return (line.split(':')[0] ?? '') || String(gid);
}

/** lstat, as PathFacts. Null for absence — a missing path is normal, not exceptional. */
function factsOf(path: string): PathFacts | null {
  try {
    const entry = lstatSync(path);
    const type: EntryType = entry.isDirectory()
      ? 'dir'
      : entry.isSymbolicLink()
        ? 'symlink'
        : entry.isFile()
          ? 'file'
          : 'other';
    return Object.freeze({
      type,
      mode: entry.mode & 0o7777,
      owner: nameOfUser(entry.uid),
      group: nameOfGroup(entry.gid),
      dev: Number(entry.dev),
      ino: entry.ino,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
    });
  } catch {
    return null;
  }
}

/**
 * A REGULAR FILE'S BYTES, OR NULL — never a read that can block. Opened `O_NONBLOCK` (a FIFO
 * opens at once instead of waiting for a writer) and `fstat`-proved a regular file ON THE HANDLE
 * before a byte is read from it: a FIFO, socket or device at the path is null, i.e. "could not be
 * read", which every caller already handles. Before: a path read (`readFileSync(path)`) — a FIFO
 * planted where `provision remove` reads a pre-S3 turn HOME's `.gitconfig`, or where `provision
 * adopt` reads a pre-instance workspace's `site.json` (both agent-writable), hung the root CLI
 * forever. Links are FOLLOWED here (operator-supplied paths — a password file, `--declare` — may
 * be links); the observer's contentful reads, which must not follow one, use
 * `readRegularFileNoFollow`.
 */
export function readRegularFile(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, FS.O_RDONLY | FS.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    return fstatSync(fd).isFile() ? readFileSync(fd, 'utf8') : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * THE TEMPORARY BESIDE `path` (RCX-113): 128 random bits, never the pid. The provisioner is
 * root and three of the directories it writes into are not root's (the workspaces root, every
 * webspace: the daemon's, and the agent identities can write the first). A name their owner can
 * compute — the pid is a small range, and readable in /proc — is a name they plant a link at.
 */
export function temporaryNameFor(path: string): string {
  return join(dirname(path), `.${basename(path)}.dedalo-provision.${randomBytes(16).toString('hex')}.tmp`);
}

/**
 * WRITE SOMEWHERE ELSE, THEN RENAME — THROUGH NOTHING THE DIRECTORY'S OWNER PLANTED (RCX-113).
 *
 * The temporary is opened `O_CREAT|O_EXCL|O_NOFOLLOW`: the name must not exist. A file, a link
 * or a dangling link standing there is `EEXIST` and is never opened, never truncated, never
 * removed (it is not ours). The old writer was `writeFileSync` (`O_CREAT|O_TRUNC`, links
 * followed) plus `chmod` on the PATH: a link planted at the predictable name made root truncate
 * and re-mode whatever it pointed at — /etc/shadow, a sudoers file. The mode is set on the
 * HANDLE (`fchmod`: creation honours the umask), the bytes go through the handle, and only then
 * is the name renamed over `path` — after an fsync of the handle, and followed by one of the
 * directory, so neither an empty file nor a missing entry survives a power cut (a directory
 * `mkdir` or `rename` just changed is flushed by those doors: pinned_path.ts). What the owner of the directory can still do after the
 * exclusive create — unlink or swap OUR temporary — moves names inside a directory that is
 * theirs anyway; no byte and no mode of root's ever lands outside the inode root created.
 */
export function writeFileAtomic(
  path: string,
  body: string,
  mode: number,
  temporary: string = temporaryNameFor(path),
  sync: (fd: number) => void = syncOf(),
): void {
  const fd = openSync(temporary, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, mode);
  try {
    try {
      fchmodSync(fd, mode);
      writeFileSync(fd, body, { encoding: 'utf8' });
      // The bytes reach the disk BEFORE the name does: a rename journalled ahead of its data
      // is, after a power cut, the final name over an empty file — a vhost or a unit that is
      // a syntax error at the next boot. A failed fsync fails the write (the temp is removed).
      sync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // Already gone. Nothing to clean up, and nothing to say.
    }
    throw error;
  }
  syncDirectoryOf(path, sync);
}

/**
 * fsync the DIRECTORY a rename just changed, so the new entry survives a power cut with the
 * bytes the file's own fsync forced. A directory that cannot be opened (`O_NOFOLLOW`: never
 * through a link) or a filesystem that does not flush a directory handle is skipped; any other
 * flush error (EIO) is thrown — the file is in place, but not reported durable. Under `hostIo` the path is a
 * bare name and `.` is the PINNED parent.
 */
function syncDirectoryOf(path: string, sync: (fd: number) => void): void {
  let fd: number;
  try {
    fd = openSync(dirname(path), FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW);
  } catch {
    return;
  }
  try {
    sync(fd);
  } catch (error) {
    // Only "this filesystem does not flush a directory handle" is skipped; EIO is the write's failure.
    if (!isUnsupportedDirectoryFlush(error)) throw error;
  } finally {
    closeSync(fd);
  }
}

/**
 * `chmod` THAT NEVER FOLLOWS A LINK (RCX-113). `chmodSync(path)` follows one, and every caller
 * looks first (`stat` says "a directory", "not a symlink") and sets the mode after: a directory
 * its owner swaps for a link in between had root re-mode the link's target. So the path is
 * OPENED `O_NOFOLLOW` (a link is ELOOP: a refusal), proved a regular file or a directory ON THE
 * HANDLE, and the mode is set on that handle. `O_NONBLOCK`: a FIFO planted there opens at once
 * and is then refused, instead of hanging the root CLI.
 */
export function chmodNoFollow(path: string, mode: number, shown: string = path): void {
  let fd: number;
  try {
    fd = openSync(path, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'error';
    // ELOOP is what O_NOFOLLOW answers for a link (EMLINK on some BSDs). Anything else — a path
    // that is gone, a table of handles that is full, a permission — is said as what it is.
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new Error(
        `apply: chmod '${shown}' refused (${code}): it is a symlink. ` +
          'A mode is only ever set on the file or directory that is really there.',
      );
    }
    throw new Error(`apply: chmod '${shown}' failed (${code}): it could not be opened.`);
  }
  try {
    const entry = fstatSync(fd);
    if (!entry.isFile() && !entry.isDirectory()) {
      throw new Error(`apply: chmod '${shown}' refused: it is neither a regular file nor a directory.`);
    }
    fchmodSync(fd, mode);
  } finally {
    closeSync(fd);
  }
}

/**
 * Everything here is the boring implementation; the decisions are all in `apply`.
 *
 * EVERY MUTATING DOOR REACHES ITS DIRECTORY PINNED (./pinned_path.ts, RCX-113): the parent is
 * walked from `/` one real directory at a time and the operation uses the bare name inside it —
 * a link the owner of an intermediate directory plants or swaps in is a refusal, never a detour.
 * `pin` is for gates (PinOptions); production passes nothing.
 */
export function hostIo(pin: PinOptions = {}, provedChown: () => string = linkOwnerCommand): ProvisionIo {
  let proved: string | undefined;
  // Proved once, at the first use. Any other account than root can give nothing away.
  const chownCommand = (): string => {
    proved ??= process.geteuid?.() === 0 || provedChown !== linkOwnerCommand ? provedChown() : 'chown';
    return proved;
  };
  return {
    stat: factsOf,
    readFile: readRegularFile,
    mkdir(path: string): void {
      mkdirPinned(path, pin);
    },
    /**
     * WRITE SOMEWHERE ELSE, THEN RENAME. A vhost is read by a running web server and a unit
     * by systemd; a half-written file is a syntax error at exactly the moment nobody is
     * looking. The temporary lands in the same directory, so the rename cannot cross a
     * filesystem, and it is created with the FINAL mode — the bytes of a minted token are
     * never readable through a wider mode than §3 allows, not even briefly.
     */
    writeFile(path: string, body: string, mode: number): void {
      inPinnedParent(path, name => writeFileAtomic(name, body, mode, undefined, syncOf(pin)), pin);
    },
    symlink(path: string, target: string): void {
      inPinnedParent(path, name => symlinkSync(target, name), pin, true);
    },
    chown(path: string, owner: string, group: string): void {
      // Through `chown -h`, with the NAMES: the action carries 'www-data', and resolving
      // that to a number here would be a second place in the subsystem deciding what a group
      // name means. `-h` keeps a served link's ownership off the release it points at. The
      // child inherits the PINNED working directory and is handed the bare name (`./`: a name
      // is never read as an option).
      inPinnedParent(
        path,
        name => {
          const result = spawnSync(chownCommand(), ['-h', `${owner}:${group}`, `./${name}`], { encoding: 'utf8' });
          if (result.status !== 0) {
            throw new Error(
              `apply: chown -h ${owner}:${group} '${path}' failed (${result.status ?? 'not run'}): ` +
                `${firstLines(result.stderr ?? '')}`,
            );
          }
        },
        pin,
      );
    },
    chmod(path: string, mode: number): void {
      inPinnedParent(path, name => chmodNoFollow(name, mode, path), pin);
    },
    rename(from: string, to: string): void {
      renamePinned(from, to, pin);
    },
    unlink(path: string): void {
      // lstat first: never through a link (the plan names a file this provisioner wrote).
      inPinnedParent(
        path,
        name => {
          if (lstatSync(name).isSymbolicLink()) throw new Error(`apply: '${path}' is a symlink; refusing to unlink through it`);
          unlinkSync(name);
        },
        pin,
        true,
      );
    },
    exec(argv: readonly string[], inDir?: string): ExecResult {
      const run = (): ExecResult => {
        const [command, ...args] = withLinkOwnerCommand(argv, chownCommand);
        const result = spawnSync(command as string, args, { encoding: 'utf8' });
        return Object.freeze({
          // A command that could not be spawned at all reports no status; 127 is the shell's
          // own "not found", which is what an operator will recognise in the report.
          code: result.status ?? 127,
          stdout: result.stdout ?? '',
          stderr: result.stderr ?? (result.error ? String(result.error.message) : ''),
        });
      };
      // IN a directory: reached pinned, and the child inherits that working directory — the
      // command's `.` is the inode walked to, whatever its path names by now. A directory that
      // cannot be reached that way (a link on the way, absent) is a command that did not run:
      // 126, the shell's "found but cannot be run", with the refusal as its message. So is a host
      // whose chown follows links.
      try {
        return inDir === undefined ? run() : inPinnedDirectory(inDir, run, pin);
      } catch (error) {
        return Object.freeze({ code: 126, stdout: '', stderr: error instanceof Error ? error.message : String(error) });
      }
    },
    mintToken(bytes: number, encoding: 'base64url'): string {
      return randomBytes(bytes).toString(encoding);
    },
    hashPassword(password: string): string {
      // bcrypt, and `$2y$` on the wire: Apache's htpasswd and nginx's auth_basic both read
      // that prefix, while `$2b$` — what most libraries emit — is not recognised by every
      // crypt(3) a museum's distro might ship. The hashes are identical otherwise.
      const hashed = Bun.password.hashSync(password, { algorithm: 'bcrypt', cost: 12 });
      return hashed.replace(/^\$2[abxy]\$/, '$2y$');
    },
  };
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * observeHost — the only code here that touches a real machine
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * Does this user exist? `id -u` rather than a read of /etc/passwd, because a host may
 * resolve its users through LDAP or SSSD, and a provisioner that decided "absent" from a
 * file would run `useradd` for a user that already exists elsewhere — the exact collision
 * the isolation model cannot survive.
 */
function userExists(name: string): boolean {
  return spawnSync('id', ['-u', name], { encoding: 'utf8' }).status === 0;
}

/** The same NSS reasoning for groups. Absent `getent` (macOS) reads as "no group". */
function groupExists(name: string): boolean {
  return spawnSync('getent', ['group', name], { encoding: 'utf8' }).status === 0;
}

/** `systemctl <verb> <unit>` succeeded. False on a host with no systemd, which is honest. */
function systemctlSays(verb: string, unit: string): boolean {
  return spawnSync('systemctl', [verb, unit], { encoding: 'utf8' }).status === 0;
}

/**
 * THE PATHS WHOSE BYTES ARE READ, and no others.
 *
 * A WHITELIST rather than an exclusion list, because the difference between the two is a
 * museum's provider key in a HostState the moment somebody adds a path to the declaration
 * and forgets this file. What is here: the stamped artifacts (drift is a byte comparison)
 * and the root markers (§5 turns on which instance one names). What is deliberately not:
 * every credential file, and the htpasswd — whose LOGIN NAMES are observed separately and
 * whose hashes no plan needs (`htpasswdBody` reads the lines it keeps when it writes the file).
 */
/**
 * THE PATHS WHOSE BYTES THIS HOST OBSERVER MUST READ.
 *
 * DERIVED from the renderers, never listed by hand. This was a second hand-maintained
 * census of the rendered artifacts sitting beside `RENDERERS` — the same two-independent-
 * derivations defect the whole subsystem exists to delete — and it had already drifted: the
 * site table was added as a sixth artifact and never added here, so `sites.json` was written
 * once and then never drift-checked again. A hand edit to the file that tells the daemon
 * where every museum's webspace is would have been invisible to `check`.
 *
 * The markers are added separately because no renderer produces them: `plan.ts` mints them
 * from the instance name. They are the only contentful paths that are not artifacts.
 */
function contentfulPaths(
  layout: InstanceLayout,
  manifest: InstanceManifest,
  identities: ReadonlyMap<string, number>,
): Set<string> {
  const facts = { agentIdentities: identities, systemdVersion: SYSTEMD_FLOOR };
  const paths = new Set<string>(renderAll(layout, manifest, facts).map(artifact => artifact.path));
  // The daemon's roots, every webspace — and the retired shared agent HOME, whose marker the
  // plan reads before it archives the tree (never another instance's).
  for (const root of [layout.roots.workspaces, layout.roots.home, layout.roots.audit, ...layout.sites.map(site => site.webspace)]) {
    paths.add(join(root, INSTANCE_MARKER));
  }
  // The load receipt: root's, and what tells the plan which step an earlier run never reached.
  paths.add(layout.loadReceiptPath);
  return paths;
}

/** The login names on an htpasswd — never a hash, and never the file's bytes anywhere else. */
function htpasswdNames(path: string): readonly string[] | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  return htpasswdLines(text).map(entry => entry.name);
}

/**
 * READ THE HOST — the only function in this subsystem that does.
 *
 * It reads and never writes, so it is safe to run against a production host at any hour,
 * which is what makes `--check` meaningful. It takes no io seam on purpose: this IS the
 * other side of that seam, and a gate never calls it — a gate builds a `HostState` literal
 * and hands it to `plan()`, which is exactly why the planning rules are testable without a
 * machine.
 *
 * WHAT IT DELIBERATELY DOES NOT READ: the bytes of any credential file. Presence, mode,
 * owner and mtime are facts the plan needs; the value is not, in any mode, ever.
 */
/** Directory → its entry names, for the directories that could be read. */
/**
 * THE INSTANCE STAMPED INSIDE EACH CANDIDATE VHOST — path → instance, for every listed `.conf`
 * whose name carries `prefix`; a file with no readable stamp has no entry. Read like every
 * other provisioner read (`readRegularFile`: never blocks; an enabled LINK is read through to
 * the file it enables — both vhost directories are root's). The names select; the stamp proves.
 */
export function vhostStamps(listings: Readonly<Record<string, readonly string[]>>, prefix: string): Record<string, string> {
  const stamps: Record<string, string> = {};
  for (const [dir, names] of Object.entries(listings)) {
    for (const name of names.filter(entry => entry.startsWith(prefix) && entry.endsWith('.conf'))) {
      const instance = parseStamp(readRegularFile(join(dir, name)) ?? '')?.instance;
      if (instance !== undefined) stamps[join(dir, name)] = instance;
    }
  }
  return Object.freeze(stamps);
}

function directoryListings(dirs: readonly string[], opts: { readonly realDirsOnly?: boolean } = {}): Record<string, readonly string[]> {
  const listings: Record<string, readonly string[]> = {};
  for (const dir of new Set(dirs)) {
    try {
      // A directory an identity wrote is listed only when it IS one: a planted link there would
      // have root list (and the report print) the names of whatever directory it points at.
      const names = opts.realDirsOnly ? listRealDirectory(dir) : readdirSync(dir);
      if (names === undefined) continue;
      listings[dir] = Object.freeze([...names].sort());
    } catch {
      // Absent or unreadable. "I did not look" must not read as "it was empty", so the
      // directory contributes no entry at all and the plan reports no orphan for it.
    }
  }
  return listings;
}

/**
 * READS IN A DIRECTORY AN IDENTITY CAN WRITE — on the handle, never on the path twice.
 *
 * Since S3-HOME root observes paths inside a pre-S3 turn HOME (its `.gitconfig`, the HOME and
 * its `.config` listed). The identity owns that HOME until the rebuild, so between an `lstat`
 * and a path-based read it can swap the name: to a link (root reads, and the plan's report
 * prints, whatever root can read) or to a FIFO (the read blocks and `provision apply` hangs).
 * So each read OPENS the name `O_NOFOLLOW` (a link is a refusal, not a redirect) and
 * `O_NONBLOCK` (a FIFO opens and is refused, never waited on), then asks `fstat` of THE HANDLE
 * — a regular file with ONE name (a hard link is the same inode under a second name, which
 * `O_NOFOLLOW` cannot see) — and reads from the handle. Anything else is `undefined`: no
 * content, i.e. drift, which apply rewrites by a rename over the name (never into the inode).
 * The same law as `util/shared_tree.ts`'s readers, synchronous because the observer is.
 */
export function readRegularFileNoFollow(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const facts = fstatSync(fd);
    if (!facts.isFile() || facts.nlink !== 1) return undefined;
    return readFileSync(fd, 'utf8');
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * A DIRECTORY'S NAMES, only when the name IS a real directory at the moment it is read. Opened
 * `O_DIRECTORY|O_NOFOLLOW` (a link is refused). Linux lists THE HANDLE (`/proc/self/fd/<fd>`,
 * which names the opened directory itself, not the path again): no window at all. Elsewhere
 * (a developer's macOS, which has no fd-relative listing) the path is listed and then proved to
 * still be the opened inode (same dev and ino) — a swap during the listing is caught unless it
 * is swapped back by then, a residual window of the fallback only. `undefined` = not listed.
 */
export function listRealDirectory(path: string): readonly string[] | undefined {
  let fd: number;
  try {
    fd = openSync(path, FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isDirectory()) return undefined;
    const viaHandle = `/proc/self/fd/${fd}`;
    if (existsSync(viaHandle)) return readdirSync(viaHandle);
    const names = readdirSync(path);
    const after = lstatSync(path);
    return after.isDirectory() && after.dev === opened.dev && after.ino === opened.ino ? names : undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * EACH TURN HOME AND ITS `.config`, LISTED (S3-HOME) — the closed world the daemon holds a HOME
 * to, as the plan's predicate reads it (`HostState.turnHomeEntries`). The HOMEs of every ordinal
 * the ledger binds AND of every `s<k>` directory standing under the agent state root (a HOME is a
 * HOME whether or not the ledger still names its identity; the plan judges only the ones it
 * binds). NAMES only, and only of a REAL directory: a `.config` (or HOME) that is a link is not
 * listed — root would otherwise list, and the report print, whatever directory it names; its own
 * row refuses it as a link. `at` maps a host path to where it is read: the identity on a host, a
 * gate's scratch prefix in a test observer (which must list exactly as this one does).
 */
export function turnHomeListings(
  layout: InstanceLayout,
  ordinals: Iterable<number>,
  at: (path: string) => string = path => path,
): Record<string, readonly string[]> {
  const ks = new Set<number>(ordinals);
  try {
    for (const name of readdirSync(at(layout.agentStateRoot))) {
      const match = /^s([1-9][0-9]*)$/.exec(name);
      if (match && isAgentOrdinal(Number(match[1]))) ks.add(Number(match[1]));
    }
  } catch {
    // No state root yet: only the ledger's ordinals (whose HOMEs are then absent too).
  }
  const dirs = [...ks].sort((a, b) => a - b).flatMap(k => {
    const home = agentHomeFor(layout.agentStateRoot, k, 'turn');
    return [home, join(home, TURN_HOME_CONFIG)];
  });
  const listed = directoryListings(dirs.map(at), { realDirsOnly: true });
  const out: Record<string, readonly string[]> = {};
  for (const dir of dirs) {
    const names = listed[at(dir)];
    if (names !== undefined) out[dir] = names;
  }
  return out;
}

/**
 * THE SITE-IDENTITY LEDGER, READ (LEAD-1b) — `getent passwd`/`shadow`/`group` (NSS, so an
 * LDAP/SSSD user resolves as PID 1 will resolve `User=`), parsed by `identities.ts`. Retired is
 * the shadow EXPIRY, never the password lock (see there); `shadow` needs root, and an account
 * whose entry was not read is refused by the plan rather than guessed. `/etc/login.defs` gives
 * the SYSTEM id ranges the plan's budget check counts against.
 */
export function readAgentLedger(layout: InstanceLayout): AgentLedger {
  const read = (database: string): string | null => {
    const result = spawnSync('getent', [database], { encoding: 'utf8' });
    return result.status === 0 ? String(result.stdout) : null;
  };
  let loginDefs: string | null = null;
  try {
    loginDefs = readFileSync('/etc/login.defs', 'utf8');
  } catch {
    loginDefs = null; // shadow-utils' compiled-in defaults apply
  }
  return parseAgentLedger(layout, { passwd: read('passwd'), shadow: read('shadow'), group: read('group'), loginDefs });
}

/**
 * WHAT THE AGENT UNITS' ExecStart RESOLVES TO: `realpath` of the declared runtime and of the
 * shim under the declared checkout, keyed by the declared path. A path that does not resolve
 * (absent) contributes no entry — "I could not look" is never "it is its own realpath".
 */
export function resolvedExecPaths(layout: InstanceLayout): Record<string, string> {
  const out: Record<string, string> = {};
  for (const path of [layout.daemon.bun, join(layout.daemon.workingDirectory, SHIM_RELATIVE)]) {
    try {
      out[path] = realpathSync(path);
    } catch {
      // Absent or unreadable: not observed.
    }
  }
  return out;
}

/**
 * The site trees another host's accounts still own, or hold entries of (`restored_trees.ts`). The question runs IN the tree, reached pinned and never through a
 * link; a tree that is absent contributes nothing.
 */
export function restoredTreesOf(
  layout: InstanceLayout,
  ledger: AgentLedger,
  identities: ReadonlyMap<string, number>,
  pin: PinOptions = {},
): RestoredTrees {
  const found: Record<string, RestoredTree> = {};
  // The service user exists and the enumeration does not list it (a directory service that does not
  // enumerate): its number is unknown here, so nothing can be called foreign.
  const unlisted = !ledger.accounts.some(account => account.name === layout.identity.user) && userExists(layout.identity.user);
  if (unlisted) return found;
  for (const tree of siteTrees(layout, releaseStore)) {
    const own = ownIds(layout, ledger, identities.get(tree.slug));
    const [command, ...args] = foreignEntryArgv(own);
    const gid = tree.kind === 'workspace' ? own.group : own.webGroup;
    try {
      inPinnedDirectory(tree.root, () => {
        const result = spawnSync(command as string, args, { encoding: 'utf8' });
        const restored = restoredTree(lstatSync('.'), { uid: own.user, gid }, result.stdout !== '');
        if (restored !== undefined) found[tree.root] = restored;
      }, pin);
    } catch {
      // Not there (a site declared before its workspace exists), or no real directory: its own row says so.
    }
  }
  return found;
}

/** The daemon's code as it stands on the disk (`daemon_code.ts`): the checkout's, and the Bun it is run by. */
function daemonCodeOf(layout: InstanceLayout): string | undefined {
  let runtime = 'no runtime';
  try {
    runtime = fileFingerprint(statSync(layout.daemon.bun));
  } catch {
    // Absent: the unit cannot start at all, which is not this digest's to say.
  }
  return daemonCodeDigest(layout.daemon.workingDirectory, runtime, { file: readRegularFileNoFollow, names: listRealDirectory });
}

/** PID 1's release (`systemctl show -p Version --value`, leading integer), or null. */
function readPid1Version(): number | null {
  const result = spawnSync('systemctl', ['show', '-p', 'Version', '--value'], { encoding: 'utf8' });
  const match = result.status === 0 ? /^(\d+)/.exec(String(result.stdout).trim()) : null;
  return match ? Number(match[1]) : null;
}

/** polkit's release (`pkaction --version`), normalised; null when unreadable. */
function readPolkitVersion(): number | null {
  const result = spawnSync('pkaction', ['--version'], { encoding: 'utf8' });
  return result.status === 0 ? parsePolkitVersion(String(result.stdout)) : null;
}

/** The agent sockets of every ordinal the ledger knows that `systemctl <verb>` reports (`is-enabled` / `is-active`). */
function readSockets(layout: InstanceLayout, ordinals: readonly number[], verb: 'is-enabled' | 'is-active'): string[] {
  const out: string[] = [];
  for (const k of ordinals) {
    for (const door of DOORS) {
      const socket = agentUnitNames(layout.agentUnitPrefix, k, door).socket;
      if (systemctlSays(verb, socket)) out.push(socket);
    }
  }
  return out;
}

export function observeHost(layout: InstanceLayout, manifest: InstanceManifest): HostState {
  const agentLedger = readAgentLedger(layout);
  const identities = ledgerOrdinals(layout, agentLedger);
  const contentful = contentfulPaths(layout, manifest, identities);

  const entries: Record<string, PathObservation> = {};
  for (const path of observedPaths(layout, manifest, identities)) {
    const facts = factsOf(path);
    // AN OBSERVER THAT CANNOT STAT A PATH OMITS THE ENTRY. `PathObservation`'s header says
    // why: a blank observation is read as drift, and "I did not look" must never read as
    // "it was correct".
    if (!facts) continue;

    let content: string | undefined;
    // ONLY A REGULAR FILE'S bytes, never through a link, never off a FIFO: since S3-HOME a
    // contentful path can sit in a directory an identity wrote (a pre-S3 turn HOME's `.gitconfig`,
    // before its rebuild). The `lstat` above is NOT trusted for it — the name can be swapped after
    // it — so the reader asks the handle it reads from (`readRegularFileNoFollow`). Anything but a
    // one-name regular file reads as no content — drift, rewritten by a rename over it.
    if (contentful.has(path)) {
      const bytes = readRegularFileNoFollow(path);
      if (bytes !== undefined) content = bytes;
    }

    let target: string | undefined;
    if (facts.type === 'symlink') {
      target = readLinkOrUndefined(path);
    }

    let empty: boolean | undefined;
    if (facts.type === 'dir') {
      empty = directoryIsEmpty(path);
    }

    entries[path] = Object.freeze({
      type: facts.type,
      mode: facts.mode,
      owner: facts.owner,
      group: facts.group,
      ...(content !== undefined ? { content } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(empty !== undefined ? { empty } : {}),
      ino: facts.ino,
      size: facts.size,
      mtimeMs: facts.mtimeMs,
    });
  }

  const declaredNames = [
    layout.identity.user,
    layout.identity.group,
    layout.identity.webGroup,
    layout.identity.engineGroup,
  ];

  const web = observeWebServer(layout);
  return Object.freeze({
    // The service user (the retired per-museum agent is read into the ledger instead: it is
    // only ever locked, never created).
    users: Object.freeze([layout.identity.user].filter(userExists)),
    groups: Object.freeze(
      declaredNames
        .filter((name, index) => declaredNames.indexOf(name) === index)
        .filter(groupExists),
    ),
    entries: Object.freeze(entries),
    unitEnabled: systemctlSays('is-enabled', layout.unitName),
    unitActive: systemctlSays('is-active', layout.unitName),
    htpasswdUsers: htpasswdNames(layout.htpasswd),
    nologinShell: [`/usr/sbin/nologin`, `/sbin/nologin`].find(shell => existsSync(shell)),
    // The web server's unit and the orphan census — ONE observer, shared with `remove`.
    ...web,
    certificates: observeCertificates(certificatePaths(layout)),
    certificateFiles: certificatePrints(certificatePaths(layout)),
    publishedWebspaces: publishedWebspaces(layout, entries[layout.siteTablePath]?.content),
    // EACH TURN HOME, LISTED (S3-HOME): the closed world the daemon holds it to — a stray entry
    // at HOME level or in `.config` is what the plan rebuilds the HOME for. Root reads it; the
    // names only, never a byte of what a turn wrote.
    turnHomeEntries: turnHomeListings(layout, identities.values()),
    agentLedger,
    resolvedPaths: resolvedExecPaths(layout),
    daemonCode: daemonCodeOf(layout),
    restoredTrees: restoredTreesOf(layout, agentLedger, identities),
    pid1Version: readPid1Version(),
    polkitVersion: readPolkitVersion(),
    enabledSockets: Object.freeze(readSockets(layout, ledgerAllOrdinals(layout, agentLedger), 'is-enabled')),
    activeSockets: Object.freeze(readSockets(layout, ledgerAllOrdinals(layout, agentLedger), 'is-active')),
    daemonSocket: listens(layout.socketPath, readRegularFile) ? factsOf(layout.socketPath) : null,
    liveSlices: liveSlices(layout),
    selinux: observeLabels(layout),
  });
}

/** This host's SELinux labels for this instance (`selinux.ts`); undefined where there is no SELinux. */
export function observeLabels(layout: InstanceLayout): SelinuxObservation | undefined {
  return observeSelinux(layout.daemon.bun, layout.sites.map(site => site.webspace));
}

/** The museum's agent slices that stand now, with the limit PID 1 loaded and the one the kernel holds. */
export function liveSlices(layout: InstanceLayout): LiveSlice[] {
  const { machine, runs } = agentSliceNames(layout.instance);
  return [
    [machine, join(CGROUP_ROOT, machine)],
    [runs, join(CGROUP_ROOT, machine, runs)],
  ].flatMap(([name, dir]) => {
    const kernel = readRegularFile(join(dir as string, 'memory.max'))?.trim();
    if (kernel === undefined) return [];
    const shown = spawnSync('systemctl', ['show', '-p', 'MemoryMax', '--value', name as string], { encoding: 'utf8' });
    return shown.status === 0 ? [{ name: name as string, loaded: String(shown.stdout).trim(), kernel }] : [];
  });
}

const CGROUP_ROOT = '/sys/fs/cgroup';

/**
 * DOES EACH CERTIFICATE PATH RESOLVE TO SOMETHING (RDA-111)? Followed through links — certbot's
 * `live/` holds nothing else. Only "it is not there" is recorded as absent: a path this process
 * may not look at (`live/` is root's 0700) contributes no entry, and nothing is decided on it.
 */
export function observeCertificates(paths: readonly string[]): Record<string, boolean> {
  const seen: Record<string, boolean> = {};
  for (const path of paths) {
    try {
      statSync(path);
      seen[path] = true;
    } catch (error) {
      if (isAbsence(error)) seen[path] = false;
    }
  }
  return seen;
}

/** Which file each of those paths is now (RDA-1499), links followed: a pair replaced in place owes a reload. */
export function certificatePrints(paths: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    paths.flatMap(path => {
      try {
        return [[path, fileFingerprint(statSync(path))] as const];
      } catch {
        return []; // swallow:probe absent, or not this process's to see: nothing is claimed about it
      }
    }),
  );
}

function isAbsence(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes(String((error as NodeJS.ErrnoException)?.code));
}

/**
 * WHICH WEBSPACES HOLD RELEASES (RDA-120), among those a declared site is moving from or to —
 * none on an ordinary run. Names only, and only of a real directory (`listRealDirectory`): the
 * webspace is the service user's, so a link planted at a store is not listed through.
 */
export function publishedWebspaces(layout: InstanceLayout, table: string | undefined): readonly string[] {
  const candidates = new Set(movedSites(layout, table).flatMap(move => [move.from, move.to]));
  return [...candidates].filter(webspace => releaseStores(webspace).some(store => (listRealDirectory(store)?.length ?? 0) > 0));
}

/** The enabled links of this instance's generated names whose target is not there (RDA-102). */
function danglingLinks(dir: string, names: readonly string[], prefix: string): string[] {
  return names
    .filter(name => name.startsWith(prefix) && name.endsWith('.conf'))
    .map(name => join(dir, name))
    .filter(path => !existsSync(path));
}

/** What `observeWebServer` reads: the unit, and the census `orphanedVhosts` judges. */
export interface WebServerObservation {
  readonly webServerUnit?: string;
  readonly vhostDirEntries: Readonly<Record<string, readonly string[]>>;
  readonly vhostStamps: Readonly<Record<string, string>>;
  readonly danglingVhostLinks: readonly string[];
}

/**
 * THE WEB SERVER, AS THIS HOST HAS IT — read by `observeHost()` for `check`/`apply` AND by
 * `provision remove`, so the two verbs cannot disagree about it (RCZ-055, RCZ-204): which unit
 * a reload names, and which generated vhosts of this instance stand in its directories.
 *
 *   - THE TWO VHOST DIRECTORIES, LISTED. Not a named path but a directory's contents: it is
 *     what lets a verb see a vhost belonging to a site the declaration used to carry
 *     (`orphanedVhosts`), which nothing else on the host remembers. A directory that cannot be
 *     read contributes no entry rather than an empty one — the same rule as every stat.
 *   - WHOSE each candidate is, by the stamp INSIDE it (RCY-286): a name carrying this
 *     instance's prefix is only a candidate — instance `ab-x`'s vhosts carry `ab`'s prefix too.
 *   - The UNIT as the host spells it (`webServerUnitOf`); absent when nothing answers, and the
 *     one default is `plan.ts` `webServerUnitFor`.
 */
export function observeWebServer(layout: InstanceLayout): WebServerObservation {
  const listing = directoryListings([layout.vhostDir, layout.vhostEnabledDir]);
  const unit = webServerUnitOf(layout);
  const prefix = `${USER_PREFIX}${layout.instance}-`;
  return Object.freeze({
    ...(unit !== undefined ? { webServerUnit: unit } : {}),
    vhostDirEntries: Object.freeze(listing),
    vhostStamps: vhostStamps(listing, prefix),
    danglingVhostLinks: Object.freeze(danglingLinks(layout.vhostEnabledDir, listing[layout.vhostEnabledDir] ?? [], prefix)),
  });
}

/** The web server's systemd unit AS THIS HOST SPELLS IT — `apache2` on Debian, `httpd` on
 * RHEL. A wrong guess is a reload that silently never happens, so it is observed rather
 * than assumed; when nothing answers, the field is omitted and the plan uses its default. */
function webServerUnitOf(layout: InstanceLayout): string | undefined {
  const candidates = layout.webServer === 'apache' ? ['apache2', 'httpd'] : ['nginx'];
  return candidates.find(unit => spawnSync('systemctl', ['cat', `${unit}.service`]).status === 0);
}

function readLinkOrUndefined(path: string): string | undefined {
  try {
    // Verbatim, relative targets included: `build/promote.ts` keeps them relative so the
    // surface tree stays relocatable, and resolving one here would report drift forever.
    return readlinkSync(path);
  } catch {
    return undefined;
  }
}

function directoryIsEmpty(path: string): boolean | undefined {
  // The same handle-checked listing: a dir swapped for a link after the `lstat` says nothing.
  const names = listRealDirectory(path);
  return names === undefined ? undefined : names.length === 0;
}

