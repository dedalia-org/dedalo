/**
 * `provision init` — THE ORCHESTRATOR (spec §3.1 flow, §1.2 footgun guards and TTY, §7 locks and
 * journal). Reached ONLY through `deploy/install.sh` (spec S3), which stages the code root-owned,
 * verifies Bun and starts it with `cd $STAGE`, `env -i`, `--no-env-file`, `--no-install`,
 * `--config=<empty bunfig>` — those are the REAL controls; the guards below are footgun guards
 * against a hand start, and say so.
 *
 * One run, in this order (nothing is written before step 6's first journal record, except the
 * instance lock and its directories; the draft's remembered blocks, `draft.kept`, are that first
 * record, written once the plan was confirmed):
 *   1. arguments (USAGE), the footgun guards (REFUSED: "start init through deploy/install.sh");
 *   2. the INSTANCE lock, exclusive (`--dry-run`: a peek, never a wait, never a write), and
 *      INIT_BASE's ancestry judged; the journal opened (an unfinished `begin` needs --resume);
 *   3. the staged source (its digest re-computed and required equal to the confirmed one) or the
 *      kept templates; the draft, or the existing final declaration as the draft;
 *   4. observeHostWide → completeDraft → observeDeclared → completeDraft again (the home reasons,
 *      the relocations) → compare: the three lists. `--resume` settles the open records first and
 *      the host is observed again;
 *   5. the report, rendered WHOLE (report.ts redacts and sanitizes; every line then passes cli.ts
 *      `guarded`); then, on a terminal, each unanswered decision by its class (decision_class.ts
 *      classifyDecision, the one rule — owner-approved 2026-11, P2):
 *        - needs_action (every option is `manual`: init can do nothing) — NOT asked: answered
 *          manual, and listed at the end under "needs your action" with the re-run command;
 *        - auto (exactly one option, not manual, not typed) — answered with it, reported
 *          "auto: the only option";
 *        - typed (edits an operator file, replaces a pairing, removes something, sets an SELinux
 *          boolean / mount option) — asked; the option must be typed, Enter takes nothing;
 *        - choose (the rest) — asked; Enter takes the shown default;
 *      the list recomputed after each answer; `Apply these N changes? [y/N]`; then the secrets
 *      (hidden, twice). No TTY: without --yes a dry run; with --yes the change items run and every
 *      decision stays open — none of the classes above applies (--yes never resolves a decision,
 *      never edits an operator file, never sets a boolean, never types a secret); `--decide`
 *      answers any decision, of any class, before it is classified. On a terminal, the answers an
 *      earlier run that did NOT converge was given (answers_pending.ts, owner 2026-11-30) answer
 *      first every question that is exactly the one they answered — said, never silent — and are
 *      kept again before the first change; convergence and `--abort` forget them;
 *   6. act (init/act.ts executeItems, one journal) in §4.3 order — `provision apply` in-process
 *      with the held lock, so it does not take it again;
 *   7. B4 (verify.ts, async — run between the two act phases) and B5 (pair.ts: pairing runs after
 *      apply wrote the fragment, from facts re-read then);
 *   8. on success the stage and the Bun extract go; "still to do" lists what stayed open;
 *   9. THE LAST SCREEN of a run that converged (final_screen.ts, clarity plan §3.6): every public
 *      address of the site's APIs fetched through the web server of this host, whether the APIs'
 *      MariaDB account is really read-only, the pairing state and the next step. It reads, it
 *      never changes anything, and it never changes the exit code.
 *
 * `--questions` (questions.ts): the questions this host would be asked, listed by running steps
 * 4-5 on a prompter that answers nothing real. A dry run.
 *
 * Exit codes are cli.ts EXIT: 0, 1 (dry run / no TTY and something would change), 2, 3, 4, and 130 (Ctrl-C at a question).
 *
 * I/O: everything goes through the injected InitWorld (production: initHostDeps()). init/* never
 * imports src/config.ts.
 */
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { parseEnvFile } from '../../env_file';
import { initExec, provisionExec } from '../../exec';
import { observeHost as observeProvisionHost } from '../apply';
import type { ProvisionDeps } from '../cli';
import {
  accountNames,
  declarationTrustProblems,
  EXIT,
  guarded,
  hostDeps,
  run as runProvision,
  SecretOutputRefused,
  siblingProblems,
} from '../cli';
import type { BunAsset, GrantsRequest } from '../exec_contract';
import { fapolicydRulesPath } from '../fapolicyd_rules';
import { flockIo } from '../flock';
import type { AgentLayout, HostDeclaration } from '../layout';
import { canonicalDeclaration, DEFAULT_PATHS, initFapolicydRulesName, MODES, PUBHOST_GROUP } from '../layout';
import type { LockHandle, LockState } from '../lock';
import {
  acquireHostLockSync,
  acquireInstanceLockSync,
  describeHolder,
  INIT_BASE,
  LockBusy,
  LockRefused,
  peekInstanceLock,
} from '../lock';
import type { HostState } from '../plan';
import { judgeAncestors, trustProblem } from '../plan';
import { FINGERPRINT_PENDING, renderFacts } from '../render/engine_fragment';
import { DeclarationError, parseDeclaration } from '../schema';
import { canonicalPath, escapeSpec, REMOVABLE_SELINUX_TYPES } from '../selinux';
import type { Sibling } from '../siblings';
import type { ActContext, ActPorts, ActReport, OperatorAction, PortResult, ResumeReport } from './act';
import { cleanupAfterSuccess, executeItems, keepOperatorFile, mariadbUnitOn, removeInstallerFapolicydRules, resumeOpen, sharedPin } from './act';
import { ANSWER_KEPT_ITEM, ANSWER_STATED_ITEM, isKeptAnswer, keptAnswerDetail, keptAnswers, statedAnswerRecords, statedAnswers, withKeptAnswer } from './answers_kept';
import type { PendingAnswers, PendingCollector, PendingIo, PendingRead } from './answers_pending';
import { allConfirmed, confirmedAskedCounts, confirmedAt, confirmedNow, forgetPending, keptDecision, keptLine, keptPrompter, newCollector, pendingIdentity, pendingOf, pendingPath, pendingRunTimes, readPending, runsPhrase, writePending } from './answers_pending';
import type { AccountPlan, ApiNeed, ApiTyped } from './api_ask';
import { askApiValues, proposedAccount } from './api_ask';
import type { HeldConnection, V1Values, V2Values, WrittenAccount } from './api_config';
import { ApiConfigRefused, generatedPassword, readV1Account, readV1Connection, readV2Account, readV2Connection, v1Literals, v2Assignments } from './api_config';
import { SECRET_PROMPTS } from './api_questions';
import { initUsageLines, parseInitArgs } from './args';
import { admitBunInstall } from './bun_admit';
import { BunInstallFailed, BunInstallRefused, installBun } from './bun_install';
import type { ComparedItem } from './compare';
import { accountsAfterEngineGroup, compare, DATABASE_ACCOUNT_ITEM, isKnownItemId, unknownAnswers } from './compare';
import {
  BUN_CONFIG_FLAG_PREFIX,
  BUN_HANDOVER_FLAGS,
  EMPTY_BUNFIG_NAME,
  firstRunInstruction,
  INVOCATION_NAME,
  installScriptWhole,
  KEPT_DIR_NAME,
  KEPT_INSTALL_NAME,
  KEPT_UNINSTALL_VERB,
  keptVerbCommand,
  MARIADB_SOCKET_CANDIDATES,
  MARIADB_TCP_PORT,
  RERUN_ARGS_NAME,
  STAGE_DIR_NAME,
} from './constants';
import { classifyDecision } from './decision_class';
import type { DraftCompletion, DraftDeclaration } from './draft';
import { completeDraft } from './draft';
import { DRAFT_KEPT_ITEM, keptDetail, keptOf, lastKept, sameKept, withKept } from './draft_kept';
import { DraftError, parseDraft } from './draft_schema';
import type { GrantsAccount, PairingState, UncheckedAccount } from './final_screen';
import { finalScreenParts, siteOrigin } from './final_screen';
import { mariadbNotReached, parseDatabases } from './grants';
import type { RefusalId } from './help';
import { helpLine } from './help';
import { initHostIo, readStageFileAt } from './host_io';
import { restartByHandLine } from './item_text';
import type { Journal } from './journal';
import { JOURNAL_NAME, openJournal } from './journal';
import { bunUnconfirmed, decodeJournal, JournalFormatError, unfinished as unfinishedOf } from './journal_format';
import type { SocketState } from './mariadb_prerequisite';
import { asIfMariadbInstalled, MARIADB_ITEM, THIS_MACHINE_HOSTS } from './mariadb_prerequisite';
import type { DeclaredPorts, ObserveFs } from './observe';
import { hostObserveFs, observeDeclared, observeHostWide, v2EnvNow } from './observe';
import {
  PACKAGE_REMOVE,
  pairItem,
  pairOneMachine,
  pairPlan,
  pairPortResult,
  registeredDecisionItem,
  replaceOptions,
  type TrailContact,
  trailContact,
  twoMachineInstructions,
  writePairingPackage,
  writtenPackageItem,
} from './pair';
import { parseGroup, parsePasswd } from './parse/accounts';
import { fsTypeOf } from './parse/mounts';
import { parseSelinuxContext } from './parse/selinux';
import type { AskedQuestion, ConditionalQuestion, Prerequisite } from './questions';
import { censusPrompter, questionLines } from './questions';
import { decideHint, leftLine, renderLists, renderNeedsAction, sanitizeLine } from './report';
import { RERUN_ARGS_MAX, rerunAfterRefusal } from './rerun_args';
import { confirmedDigestProblem, readStagedSource, SourceRefused } from './source';
import type { StopSignalPort } from './stop_signals';
import { armStopWithdrawal, processStopSignals } from './stop_signals';
import { hostTreeReader, hostTreeWriter, type TreeReader, type TreeWriter } from './tree_copy';
import { Interrupted, ttyPrompter } from './tty';
import type {
  AccountKnown,
  DeclaredFacts,
  HostFacts,
  InitAction,
  InitArgs,
  InitPorts,
  Item,
  ItemOption,
  JournalRecord,
  KeptRef,
  Prompter,
  StageDoor,
  StagedSource,
} from './types';
import type { HealthFetch } from './verify';
import { verifyAgent, verifyPortResult } from './verify';
import { insertApacheReference, insertNginxReference, removeManualLines } from './web_edit';
import type { WebTxnPorts } from './web_txn';
import { editOperatorFile, seedNginxMap } from './web_txn';

/* ── the world ───────────────────────────────────────────────────────────────────── */

/**
 * Everything a run touches. InitPorts (types.ts, the day-0 contract) plus the doors the packages
 * turned out to need beyond it (each named by its consumer): discovery's directory reads, the
 * tree walk, the provisioner's own host reader and in-process CLI, the sleeps, B4's request.
 */
export interface InitWorld extends InitPorts {
  /** observe.ts ObserveFs: lstat (never followed), readDir, realpath. */
  readonly fs: ObserveFs;
  /** tree_copy.ts: the agent tree's walk and its writer (code.install). */
  readonly tree: { readonly reader: TreeReader; readonly writer: TreeWriter };
  /** The `*.json` files directly in a directory, sorted (the sibling declarations). */
  listDeclarations(dir: string): string[];
  /** apply.ts observeHost(layout, exec, {siblings}) — plan()'s facts. */
  observeHost(layout: AgentLayout, siblings?: readonly Sibling[]): HostState;
  /** The in-process `provision apply` (cli.ts run) and the sibling check read the host through these. */
  readonly provisionDeps: ProvisionDeps;
  readonly sleepSync: (ms: number) => void;
  readonly sleep: (ms: number) => Promise<void>;
  /** B4's request (default: the global fetch). */
  readonly healthFetch?: HealthFetch;
  /** INIT_BASE in production; a scratch directory in a gate. */
  readonly initBase: string;
  /** Who "root" is: 0:0 in production; a scratch gate's own ids. */
  readonly root: { readonly uid: number; readonly gid: number };
  /** Ancestors at or above this are not judged. Production '/'. */
  readonly trustRoot: string;
  /** The random bytes a generated password is drawn from (default: node:crypto randomBytes; a gate fixes it). */
  readonly random?: (count: number) => Uint8Array;
  /** The process's stop signals (stop_signals.ts; default: the process's own). A gate passes a fake. */
  readonly signals?: StopSignalPort;
}

export interface InitDeps {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** Built on demand (production: spawns `id -u root` while building), so USAGE builds no world. */
  readonly world?: () => InitWorld;
  /** install.sh's stage as found at the start (rerun_args.ts): read only after a refused command. Absent: no re-run line. */
  readonly stage?: StageDoor;
}

/** The production world. */
export function productionWorld(): InitWorld {
  const exec = { ...provisionExec(), ...initExec() };
  const io = initHostIo(exec);
  const lock = flockIo();
  const provision = hostDeps();
  return {
    io,
    exec,
    lock,
    prompter: ttyPrompter(),
    out: line => console.log(line),
    err: line => console.error(line),
    now: () => new Date(),
    euid: () => (typeof process.geteuid === 'function' ? process.geteuid() : null),
    execPath: process.execPath,
    codeDir: import.meta.dir,
    cwd: process.cwd(),
    fs: hostObserveFs(),
    tree: { reader: hostTreeReader(), writer: hostTreeWriter(io) },
    listDeclarations: dir => provision.listDeclarations(dir),
    observeHost: (layout, siblings) => observeProvisionHost(layout, exec, siblings === undefined ? {} : { siblings }),
    provisionDeps: provision,
    sleepSync: ms => Bun.sleepSync(ms),
    sleep: ms => Bun.sleep(ms),
    initBase: INIT_BASE,
    root: { uid: 0, gid: 0 },
    trustRoot: '/',
  };
}

export function initHostDeps(): InitDeps {
  return {
    out: line => console.log(line),
    err: line => console.error(line),
    world: productionWorld,
    stage: { cwd: process.cwd(), read: (dir, name, cap) => readStageFileAt(dir, name, cap) },
  };
}

/* ── the footgun guards (spec §1.2) ─────────────────────────────────────────────── */

const HANDOVER_HINT = 'start init through deploy/install.sh';
/** cwd may hold none of these: Bun would read them (a preload, an env file, a tsconfig). */
const CWD_FORBIDDEN = /^(bunfig\.toml|\.env(\..*)?|tsconfig\.json)$/;
/** /proc/self/environ may hold none of these keys. */
const ENVIRON_FORBIDDEN = /^(BUN_|NODE_|DEDALO_|LD_)/;

function pathTrust(world: InitWorld, label: string, path: string): string[] {
  const problems: string[] = [];
  const facts = world.fs.lstat(path);
  if (facts === null) return [`${label} '${path}' cannot be inspected`];
  const own = trustProblem(facts, world.root.uid);
  if (own) problems.push(`${label} '${path}' is ${own}`);
  problems.push(...judgeAncestors(`${label} '${path}'`, path, world.trustRoot, p => world.fs.lstat(p), world.root.uid, new Set()));
  return problems;
}

/** Every footgun guard's refusal; empty = this process was started the way install.sh starts it. */
export function footgunProblems(world: InitWorld): string[] {
  const problems: string[] = [];
  const euid = world.euid();
  if (euid !== world.root.uid) problems.push(`init runs as root (this process runs as uid ${euid ?? 'unknown'})`);
  problems.push(...pathTrust(world, 'the Bun binary', world.execPath));
  problems.push(...pathTrust(world, 'the init code', world.codeDir));
  problems.push(...pathTrust(world, 'the working directory', world.cwd));
  for (const name of world.fs.readDir(world.cwd) ?? []) {
    if (CWD_FORBIDDEN.test(name)) problems.push(`the working directory holds '${name}', which Bun would read`);
  }
  const environ = world.io.readProcFile('/proc/self/environ');
  if (environ === null) problems.push('/proc/self/environ cannot be read');
  else {
    for (const entry of environ.split('\0')) {
      const key = entry.split('=')[0] ?? '';
      if (ENVIRON_FORBIDDEN.test(key)) problems.push(`the environment holds ${key} (install.sh starts Bun with env -i)`);
    }
  }
  const cmdline = world.io.readProcFile('/proc/self/cmdline');
  if (cmdline === null) problems.push('/proc/self/cmdline cannot be read');
  else {
    const argv = cmdline.split('\0');
    for (const flag of BUN_HANDOVER_FLAGS) if (!argv.includes(flag)) problems.push(`Bun was started without ${flag}`);
    const config = `${BUN_CONFIG_FLAG_PREFIX}${join(world.cwd, EMPTY_BUNFIG_NAME)}`;
    if (!argv.includes(config)) problems.push(`Bun was started without ${config}`);
  }
  if (world.fs.lstat('/sys/fs/selinux/enforce') !== null) {
    const context = world.io.readProcFile('/proc/self/attr/current');
    const type = context === null ? null : (parseSelinuxContext(context)?.type ?? null);
    if (type !== 'unconfined_t') problems.push(`root's SELinux context is ${type ?? 'unreadable'}, not unconfined_t: run install.sh from an unconfined root shell`);
  }
  return problems;
}

/* ── the run's state ─────────────────────────────────────────────────────────────── */

interface Sinks {
  /** One line through the output law: sanitized, then the guard (throws SecretOutputRefused). */
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** A line `provision apply` already judged with ITS declaration's accounts: sanitized, not guarded again with this run's names (RDA-798). */
  readonly judged: Pick<Sinks, 'out' | 'err'>;
}

interface Inputs {
  readonly args: InitArgs;
  /** The guard's names, grown with each layout a run completes (compute): an account's name is no credential. */
  readonly names: Set<string>;
  readonly draft: DraftDeclaration;
  /** The `--draft` as it was parsed; null on a re-run without one (`draft` is then the declaration). */
  readonly given: DraftDeclaration | null;
  readonly existing: HostDeclaration | null;
  readonly source: StagedSource | null;
  readonly kept: KeptRef | null;
  readonly pin: string | null;
  readonly initDir: string;
  readonly lockState: LockState;
  readonly journalOpen: readonly JournalRecord[];
  /** Every journal record of earlier runs (a pairing done before is not repeated). */
  readonly history: readonly JournalRecord[];
}

interface Computed {
  readonly facts: HostFacts;
  readonly completion: DraftCompletion;
  readonly declared: DeclaredFacts | null;
  readonly items: readonly ComparedItem[];
}

/** A refusal: why (help.ts REFUSAL_IDS — its troubleshooting entry is printed last), the exit code, the lines. */
class Refusal extends Error {
  readonly id: RefusalId;
  readonly code: number;
  readonly lines: readonly string[];
  constructor(id: RefusalId, code: number, lines: readonly string[]) {
    super(lines[0] ?? 'refused');
    this.id = id;
    this.code = code;
    this.lines = lines;
  }
}

const refuse = (id: RefusalId, ...lines: string[]) => new Refusal(id, EXIT.REFUSED, lines);
/** The last line of every refusal: where its meaning and its fix are. */
const refusalHelp = (id: RefusalId) => `provision init: ${helpLine(id)}`;

/* ── inputs ──────────────────────────────────────────────────────────────────────── */

function readKept(world: InitWorld, initDir: string): KeptRef | null {
  const dir = join(initDir, KEPT_DIR_NAME);
  const names = world.fs.readDir(dir);
  if (names === null) return null;
  const files: Record<string, string> = {};
  for (const name of names) {
    if (world.fs.lstat(join(dir, name))?.type !== 'file') continue;
    files[name] = world.io.readOperatorFile(join(dir, name)).sha;
  }
  return Object.freeze({ dir, files: Object.freeze(files) });
}

function readJson(world: InitWorld, path: string, what: 'draft' | 'declaration'): unknown {
  const id = `refused.${what}` as const;
  const text = world.io.readRootFile(path);
  if (text === null) throw refuse(id, `provision init: the ${what} '${path}' cannot be read`);
  try {
    return JSON.parse(text);
  } catch {
    throw refuse(id, `provision init: the ${what} '${path}' is not JSON`);
  }
}

function readInputs(world: InitWorld, args: InitArgs, names: Set<string>, initDir: string, journal: Journal | null, lockState: LockState): Inputs {
  // The source: re-digested here and required equal to what the operator confirmed (spec §1.2).
  let source: StagedSource | null = null;
  if (args.source !== null) {
    try {
      source = readStagedSource(args.source, world.tree.reader);
    } catch (error) {
      if (error instanceof SourceRefused) throw refuse('refused.source', `provision init: ${error.message}`);
      throw error;
    }
    const problem = confirmedDigestProblem(source, args.sourceDigestConfirmed);
    if (problem !== null) throw refuse('refused.source', `provision init: ${problem}`);
  }
  const kept = source === null ? readKept(world, initDir) : null;
  const keptPin = kept === null ? null : (world.io.readRootFile(join(kept.dir, '.bun-version'))?.trim() ?? null);
  const pin = source?.pin ?? keptPin;

  // The draft (judged before it is read), then the existing final declaration.
  let draft: DraftDeclaration | null = null;
  if (args.draft !== null) {
    const untrusted = declarationTrustProblems(args.draft, 'the draft', path => world.fs.lstat(path));
    if (untrusted.length > 0) throw refuse('refused.trust', ...untrusted.map(line => `provision init: ${line}`));
    try {
      draft = parseDraft(readJson(world, args.draft, 'draft'), args.draft);
    } catch (error) {
      if (error instanceof DraftError) throw refuse('refused.draft', ...error.message.split('\n').map(line => `provision init: ${line}`));
      throw error;
    }
    if (draft.instance !== args.instance) throw refuse('refused.draft', `provision init: the draft declares instance '${draft.instance}', not '${args.instance}'`);
  }
  const configBase = draft?.paths?.config_base ?? DEFAULT_PATHS.configBase;
  const finalPath = join(configBase, `${args.instance}.json`);
  let existing: HostDeclaration | null = null;
  if (world.fs.lstat(finalPath) !== null) {
    const untrusted = declarationTrustProblems(finalPath, 'the declaration', path => world.fs.lstat(path));
    if (untrusted.length > 0) throw refuse('refused.trust', ...untrusted.map(line => `provision init: ${line}`));
    try {
      existing = parseDeclaration(readJson(world, finalPath, 'declaration'), finalPath).declaration;
    } catch (error) {
      if (error instanceof DeclarationError) throw refuse('refused.declaration', ...error.message.split('\n').map(line => `provision init: ${line}`));
      throw error;
    }
  }
  if (draft === null && existing === null) {
    throw new Refusal('refused.draft', EXIT.USAGE, [`provision init: no --draft and no declaration at '${finalPath}' — a first run needs the draft`]);
  }
  const history = journal?.records() ?? decodeJournal(world.io.readRootFile(join(initDir, JOURNAL_NAME)) ?? '').records;
  return {
    args: pairedArgs(args, history),
    names,
    // A re-run without --draft: the declaration is the draft, with the draft-only blocks an
    // earlier --draft run left in the journal (draft_kept.ts: the work system, the database names).
    draft: draft ?? withKept(existing as DraftDeclaration, lastKept(history)),
    given: draft,
    existing,
    source,
    kept,
    pin,
    initDir,
    lockState,
    journalOpen: journal?.openUnfinished ?? unfinishedOf(history),
    history,
  };
}

/**
 * Keeps the `--draft`'s draft-only blocks for the runs that follow (draft_kept.ts), when they are
 * not what the journal already remembers. A real run only (a dry run has no journal), only when a
 * draft was given (a re-run without one changes nothing), and only once the run reached its acts:
 * the plan shown and confirmed (a declined `--draft B` must not become what the next run plans with).
 */
function rememberDraft(journal: Journal | null, inputs: Inputs): void {
  if (journal === null || inputs.given === null) return;
  const kept = keptOf(inputs.given);
  if (sameKept(kept, lastKept(inputs.history))) return;
  journal.append(DRAFT_KEPT_ITEM, 'done', keptDetail(kept));
}

/** What the journal knows of this host's pairing with the work system: the last run that made it or found it made. */
interface RecordedPairing {
  readonly at: string;
  /** Null: a journal without it. */
  readonly name: string | null;
  /** The pairing fingerprint then (instance and service token); null: recorded by a version that kept none. */
  readonly sha: string | null;
}

function recordedPairing(history: readonly JournalRecord[]): RecordedPairing | null {
  const rows = history.filter(entry => entry.item === 'pair.engine');
  const at = rows.map(entry => entry.phase === 'done' || entry.phase === 'noop').lastIndexOf(true);
  const record = rows[at];
  if (record === undefined) return null;
  const word = (value: unknown) => (typeof value === 'string' ? value : null);
  return { at: record.at, name: word(record.detail.name) ?? word(rows[at - 1]?.detail.name), sha: word(record.detail.sha) };
}

/** A host already paired keeps the name it was paired under, unless `--pair-name` says another. */
function pairedArgs(args: InitArgs, history: readonly JournalRecord[]): InitArgs {
  const name = args.pairNameGiven ? null : (recordedPairing(history)?.name ?? null);
  return name === null ? args : { ...args, pairName: name };
}

/** Why the recorded pairing is not this run's any more (RDA-854), or null: another name asked for, or another token. */
function pairingMoved(record: RecordedPairing, name: string, fingerprint: string | null): string | null {
  if (record.name !== null && record.name !== name) return `a run of ${record.at} paired this agent as '${record.name}', not as '${name}'`;
  if (fingerprint !== null && (record.sha === null || record.sha === fingerprint)) return null;
  return `the service token is not the one the run of ${record.at} paired with: the work system must be given the new one, and refuses to replace what it holds under '${name}' until you say so (--decide pair.engine=replace, or the question asked then)`;
}

/** The pairing fingerprint of the token on this server now; null: there is none yet. */
const fingerprintNow = (world: InitWorld, layout: AgentLayout) => renderFacts(layout, path => world.io.readRootFile(path)).fingerprint;

/* ── discovery and comparison ────────────────────────────────────────────────────── */

function declaredPorts(world: InitWorld): DeclaredPorts {
  return {
    io: world.io,
    exec: world.exec,
    fs: world.fs,
    observeHost: (layout, siblings) => world.observeHost(layout, siblings), // RCZ-197: plans what cli.ts plans
    listDeclarations: dir => world.listDeclarations(dir),
    treeReader: world.tree.reader,
  };
}

/**
 * Pairing on a FRESH host: the engine fragment does not exist until `provision apply` writes it
 * later in this same run, so pair.ts's preconditions name it missing. When that is the ONLY reason
 * and apply is a change, the item is a change whose invocation is computed after apply (B5 runs
 * after B4).
 *
 * A JOURNAL RECORD IS A RECORD, NOT A PROOF (2026-12-03). `pair.engine done` proves a run paired
 * once; it does not prove the work system still holds this agent — the operator may remove the host
 * in its panel and the host is never told (measured: the registry emptied, this run marked the item
 * right and the last screen claimed a pairing that no longer existed). So the item is right ONLY as
 * a RECORD, its fact and the last screen say the record's date and that this run did not verify it,
 * and `--decide pair.engine=replace` pairs again — `add`, which re-adds an agent the registry lost
 * and answers SAME_AGENT_REGISTERED when it still holds it. Re-pairing on EVERY run would verify
 * always, but a converged run touches nothing by design (init_run.test.ts: "the second run: all
 * right, nothing touched"), so the proof is the operator's call.
 */
function adjustPairing(items: ComparedItem[], facts: HostFacts, completion: DraftCompletion, inputs: Inputs, world: InitWorld): ComparedItem[] {
  const layout = completion.layout;
  adjustPackage(items, facts, completion, inputs, world);
  const index = items.findIndex(row => row.id === 'pair.engine');
  if (layout === null || index < 0) return items;
  const current = items[index] as ComparedItem;
  const replace = inputs.args.decide.get('pair.engine') === 'replace';
  // `history` was read before this run appended anything: every record in it is an earlier run's.
  // `noop`: the work system already held this very agent under this name (paired by hand).
  const record = recordedPairing(inputs.history);
  if (record !== null && !replace && current.list === 'change') {
    const moved = pairingMoved(record, inputs.args.pairName, fingerprintNow(world, layout));
    if (moved !== null) {
      items[index] = Object.freeze({ ...current, facts: [...current.facts, moved] }) as ComparedItem;
      return items;
    }
    items[index] = Object.freeze({
      ...current,
      list: 'right',
      title: 'paired with the work system (recorded, not verified by this run)',
      facts: [
        `a run of ${record.at} paired this agent with the work system; this run did not verify it, and the work system can remove a host without telling it`,
        'to pair again — re-adding this agent if the work system no longer holds it: --decide pair.engine=replace',
      ],
      commands: [],
      action: undefined,
    }) as ComparedItem;
    return items;
  }
  const applyChanges = items.some(row => row.id === 'provision.apply' && row.list === 'change');
  if (current.list !== 'decision' || !applyChanges) return items;
  const options = { ...(completion.workUnit === null ? {} : { chosenUnit: completion.workUnit.unit }), publicUrl: siteOrigin(layout, completion.vhost) };
  // As compare planned it: the socket group this run creates counts as held (compare.ts tailItems).
  const accounts = accountsAfterEngineGroup(facts.accounts, items);
  const pretend: Pick<HostFacts, 'work' | 'accounts'> = {
    accounts,
    work: facts.work.map(unit => ({ ...unit, fragmentPending: false })),
  };
  const later = pairPlan(layout, pretend, inputs.args, options);
  const now = pairPlan(layout, { work: facts.work, accounts }, inputs.args, options);
  if (now.kind !== 'blocked' || later.kind !== 'invoke') return items;
  const deferred = pairItem(later, layout);
  items[index] = Object.freeze({
    ...deferred,
    after: current.after,
    facts: [...deferred.facts, 'the engine fragment is written by provision apply earlier in this run; the pairing runs after it'],
  }) as ComparedItem;
  return items;
}

/**
 * The sealed package (two machines): compare planned it under the production INIT_BASE; the path
 * is THIS run's `<INIT_BASE>/<instance>`. A package an earlier run wrote (the journal says so) is
 * not written again (every run would otherwise mint a new passphrase; `--decide pair.package=again`
 * writes a new one, the old passphrase then opens nothing) — and it is STALE once the agent's own
 * audit trail records a work-host command after it was written (writtenPackageItem): the decision
 * to remove it (`--decide pair.package=remove`, the default on a terminal) is offered then, or
 * whenever the operator asks for it.
 */
export const PACKAGE_AGAIN = 'again';

function adjustPackage(items: ComparedItem[], facts: HostFacts, completion: DraftCompletion, inputs: Inputs, world: InitWorld): void {
  const layout = completion.layout;
  const index = items.findIndex(row => row.id === 'pair.package');
  if (layout === null || index < 0) return;
  const plan = pairPlan(layout, facts, inputs.args, { initDir: inputs.initDir, publicUrl: siteOrigin(layout, completion.vhost) });
  if (plan.kind !== 'package') return;
  const planned = pairItem(plan, layout);
  const written = inputs.history.filter(record => record.item === 'pair.package' && record.phase === 'done').at(-1);
  const decided = inputs.args.decide.get('pair.package');
  if (written !== undefined && decided !== PACKAGE_AGAIN) {
    const present = world.fs.lstat(plan.path)?.type === 'file';
    const trail: TrailContact = present ? auditContact(world, layout, written.at) : { kind: 'none' };
    const contact = trail.kind === 'contact' ? { action: trail.action, ts: trail.ts } : null;
    const path = layout.state.auditFile;
    const unknown =
      trail.kind === 'unread' ? { unknown: { path, why: 'unread' as const } }
      : trail.kind === 'beyond' ? { unknown: { path, why: 'beyond' as const, budgetBytes: trail.budgetBytes } }
      : trail.kind === 'rotated' ? { unknown: { path, why: 'rotated' as const } }
      : {};
    items[index] = writtenPackageItem(planned, plan.path, { present, contact, removeAsked: decided === PACKAGE_REMOVE, ...unknown }) as ComparedItem;
    return;
  }
  items[index] = Object.freeze({ ...planned }) as ComparedItem;
}

/** The journal item of the kit's removal (not a compared item: the kit is install.sh's, not the host's). */
export const KIT_REMOVE_ITEM = 'kit.remove';

/**
 * THE KIT, ONCE THE INSTALL CONVERGED (`install.sh --kit` hands it over as --kit-file and
 * --kit-digest-confirmed): it is no longer needed — a re-run uses the installed code — so it is
 * offered for removal: confirmed on a terminal (default no), removed under --yes without one,
 * otherwise named. Only the file install.sh was given, and only while it still hashes to the
 * sha256 install.sh verified (InitIo.removeOperatorFile: a regular file, never a link, the same
 * inode). Journaled. A refusal never fails the run: the install itself is done.
 */
async function offerKitRemoval(world: InitWorld, args: InitArgs, sinks: Sinks, journal: Journal | null): Promise<void> {
  const path = args.kitFile;
  const sha = args.kitDigestConfirmed;
  if (path === null || sha === null || world.fs.lstat(path) === null) return;
  const remove = world.prompter.interactive
    ? await world.prompter.confirm(kitQuestion(path))
    : args.yes;
  if (!remove) {
    sinks.out(`the kit ${path} is no longer needed here: remove it, or keep it to install another host`);
    return;
  }
  journal?.append(KIT_REMOVE_ITEM, 'begin', { path });
  try {
    world.io.removeOperatorFile(path, sha);
  } catch (error) {
    journal?.append(KIT_REMOVE_ITEM, 'failed', { path });
    sinks.err(sanitizeLine(`provision init: the kit was left in place: ${error instanceof Error ? error.message : String(error)}`));
    return;
  }
  journal?.append(KIT_REMOVE_ITEM, 'done', { path });
  sinks.out(`removed the kit ${path}`);
}

/** What MariaDB answered when an earlier run sent it the account's statements: the journaled sentence's own middle, never more. */
const REFUSAL_SAID = /(MariaDB answered ERROR \d{4}(?: at line \d{1,4})?|the MariaDB client ended with exit \d{1,3}|MariaDB did not answer in time|this server has no MariaDB command-line client)/;

/**
 * The LAST outcome of `api_config.database_account` in earlier runs, when it is a refusal by
 * MariaDB itself (the door answered: the record carries its exit code): what it said. Null after
 * a success, or when the step never ran or stopped for another reason (a mistyped password).
 */
function lastAccountRefusal(history: readonly JournalRecord[]): string | null {
  // MariaDB NOT REACHED (stopped: ERROR 2002 …) is not a refusal (C9 campaign S2 F2): nothing was
  // sent, so it neither makes a refusal nor hides an earlier one — such a record is passed over,
  // by the error number its sentence quotes (this version's "… (ERROR 2002) …", or an older run's
  // "MariaDB answered ERROR 2002").
  const answered = (record: JournalRecord) => !mariadbNotReached(typeof record.detail.reason === 'string' ? record.detail.reason : '');
  const last = history.filter(record => record.item === DATABASE_ACCOUNT_ITEM && record.phase !== 'begin' && answered(record)).at(-1);
  if (last === undefined || last.phase !== 'failed' || typeof last.detail.exit !== 'number') return null;
  const said = REFUSAL_SAID.exec(typeof last.detail.reason === 'string' ? last.detail.reason : '');
  return said === null ? 'MariaDB refused what init sent it' : (said[1] as string);
}

/** The API whose configuration file is on this server while the other's is missing (v1 + v2 instances only), or null. */
function configuredAlone(declared: DeclaredFacts | null): 'v2' | 'v1' | null {
  const v2 = declared?.apiConfig.v2?.exists === true;
  const v1 = declared?.apiConfig.v1?.exists === true;
  if (v2 === v1) return null;
  return v2 ? 'v2' : 'v1';
}

/** The account that one file names, and whether MariaDB lets it in through the socket file found here — never its password. */
function heldAccounts(world: InitWorld, layout: AgentLayout | null, declared: DeclaredFacts | null, socket: string | null): AccountKnown['held'] {
  const from = configuredAlone(declared);
  if (layout === null || layout.v1 === null || from === null || socket === null) return {};
  const held = heldBy(world, layout, from);
  return held === null ? {} : { [from]: { user: held.user, accepted: acceptedAt(world, socket, held) } };
}

/**
 * Does an API configuration file ALREADY on this server read from a MariaDB of this machine (C11
 * S3#1)? Read by root, as the last screen reads it: 'socket' — the distribution's own socket file,
 * or v1's `localhost` (PHP's default socket); 'tcp' — an address of this machine (THIS_MACHINE_HOSTS);
 * null — a socket file of its own, another host.
 * A file that could not be read, or does not read as init writes it, says nothing (false): the
 * last screen names it (heldConnection). Measured, so a converged instance whose MariaDB stopped
 * meets the same prerequisite as a first run — never "everything is already right".
 */
function configuredHere(world: InitWorld, layout: AgentLayout | null, declared: DeclaredFacts | null): 'socket' | 'tcp' | null {
  if (layout === null || declared === null) return null;
  const kinds = (['v2', 'v1'] as const).map(from => {
    if (declared.apiConfig[from]?.exists !== true) return null;
    const read = apiConfigRead(world, layout, from);
    if (read === null || !('text' in read)) return null;
    const connection = from === 'v2' ? readV2Connection(read.text, parseEnvFile, String(MARIADB_TCP_PORT)) : readV1Connection(read.text, String(MARIADB_TCP_PORT));
    if (connection === null) return null;
    // A socket file: this machine's own MariaDB only at the distribution's own path (C11 review #7:
    // a container's bind-mounted socket, or a path of its own, is not judged). Debian's /var/run is
    // a symlink to /run: the same file (C11 review2 #2).
    if (connection.socket !== null) return (MARIADB_SOCKET_CANDIDATES as readonly string[]).includes(connection.socket.replace(/^\/var\/run\//, '/run/')) ? 'socket' : null;
    // v1 is PHP: mysqli and PDO read host `localhost` as "the default socket", never TCP (whatever
    // the port) — the distribution's own MariaDB, never a container's published port (C11 review2 #2).
    if (from === 'v1' && connection.host === 'localhost') return 'socket';
    return THIS_MACHINE_HOSTS.has(connection.host) ? 'tcp' : null;
  });
  return kinds.includes('socket') ? 'socket' : kinds.includes('tcp') ? 'tcp' : null;
}

function compute(world: InitWorld, inputs: Inputs, facts: HostFacts, answers: ReadonlyMap<string, string>): Computed {
  const options = { existing: inputs.existing, answers };
  let completion = completeDraft(inputs.draft, facts, options);
  let declared: DeclaredFacts | null = null;
  // observeDeclared on the completed layout, then the completion again with those facts (the home
  // reasons and the relocations it settles); a relocation moves the paths, so observe again.
  for (let round = 0; round < 3 && completion.layout !== null; round += 1) {
    const layout = completion.layout;
    declared = observeDeclared(layout, facts, declaredPorts(world), { trustRoot: world.trustRoot });
    const next = completeDraft(inputs.draft, facts, { ...options, declared });
    const same =
      next.declaration !== null &&
      completion.declaration !== null &&
      canonicalDeclaration(next.declaration) === canonicalDeclaration(completion.declaration);
    completion = next;
    if (same) break;
  }
  if (completion.layout === null) declared = null;
  else for (const name of accountNames(completion.layout)) inputs.names.add(name);
  const ctx = {
    source: inputs.source,
    kept: inputs.kept,
    pin: inputs.pin,
    bunArchive: inputs.args.bunArchive,
    args: inputs.args,
    journalOpen: inputs.journalOpen,
    bunUnconfirmed: bunUnconfirmed(inputs.history),
    lock: inputs.lockState,
    keptInstall: keptInstallOf(world, inputs.initDir),
    account: { refused: lastAccountRefusal(inputs.history), held: heldAccounts(world, completion.layout, declared, facts.mariadb.socket), configuredHere: configuredHere(world, completion.layout, declared) },
  };
  const compared = adjustPairing(compare(facts, completion, declared, ctx), facts, completion, inputs, world);
  const items = keptTemplates(withKeptAnswers(compared, inputs), world, inputs, completion.layout);
  return { facts, completion, declared, items };
}

/**
 * The optional decisions an earlier run's answer still settles (answers_kept.ts): shown as right,
 * never asked again while the host shows the same thing. `--decide <id>=…` decides again.
 */
function withKeptAnswers(items: readonly ComparedItem[], inputs: Inputs): ComparedItem[] {
  const kept = keptAnswers(inputs.history);
  return items.map(item => (inputs.args.decide.has(item.id) ? item : (withKeptAnswer(item, kept) ?? item)));
}

/** Writes down each "leave it as it is" given in this run (answers_kept.ts), unless the journal already holds it. */
function rememberAnswers(journal: Journal | null, inputs: Inputs, items: readonly Item[], answers: ReadonlyMap<string, string>): void {
  if (journal === null) return;
  const kept = keptAnswers(inputs.history);
  for (const item of items) {
    const option = answers.get(item.id);
    if (option === undefined || !isKeptAnswer(item, option)) continue;
    const detail = keptAnswerDetail(item, option);
    const before = kept.get(item.id);
    if (before?.option === option && before.fingerprint === detail.sha) continue;
    journal.append(ANSWER_KEPT_ITEM, 'done', detail);
  }
}

/**
 * init.keep_ref ON A RE-RUN: the root copies of the templates are already what this
 * run would write (same bytes) — the item is right, not "Apply these 1 changes?" on every run of a
 * converged host (C6, every OS).
 */
function keptTemplates(items: ComparedItem[], world: InitWorld, inputs: Inputs, layout: AgentLayout | null): ComparedItem[] {
  const index = items.findIndex(row => row.id === 'init.keep_ref' && row.list === 'change' && row.action?.kind === 'keep_ref');
  const action = items[index]?.action;
  if (layout === null || action?.kind !== 'keep_ref' || !templatesKept(world, inputs.initDir, action.files)) return items;
  items[index] = Object.freeze({
    ...(items[index] as ComparedItem),
    list: 'right',
    title: 'templates for re-runs',
    facts: [`${join(inputs.initDir, KEPT_DIR_NAME)} already holds these templates, byte for byte`],
    action: undefined,
  }) as ComparedItem;
  return items;
}

/** What keep_ref writes (act.ts keepRef) is already there: each kept copy has its source's sha256. */
function templatesKept(world: InitWorld, initDir: string, files: readonly string[]): boolean {
  const kept = readKept(world, initDir);
  if (kept === null) return false;
  try {
    return files.every(file => kept.files[basename(file)] === world.io.readOperatorFile(file).sha);
  } catch {
    return false;
  }
}

/* ── resolution ──────────────────────────────────────────────────────────────────── */

interface Resolution {
  /** The items act runs: every `change`, and every decision answered by an acting option (as a change). */
  readonly acts: Item[];
  /** Decisions nobody answered (or answered by aborting), in order. */
  readonly open: Item[];
  /** Answered `manual`: their commands go to "still to do". */
  readonly manual: Item[];
  /** Answered `skip`, and every item that depends on them. */
  readonly dropped: Item[];
}

function resolve(items: readonly ComparedItem[], answers: ReadonlyMap<string, string>): Resolution {
  const acts: Item[] = [];
  const open: Item[] = [];
  const manual: Item[] = [];
  const dropped = new Set<string>();
  const droppedItems: Item[] = [];
  for (const item of items) {
    if (item.after.some(id => dropped.has(id))) {
      dropped.add(item.id);
      droppedItems.push(item);
      continue;
    }
    if (item.list === 'right') continue;
    const answer = answers.get(item.id);
    if (item.list === 'change') {
      // A change that edits an operator file or the whole host is never a plain change (compare's
      // law); were one to come through, it still needs a typed answer.
      if ((item.operatorFile || item.hostWide) && answer !== 'act') open.push(item);
      else acts.push(item);
      continue;
    }
    const option = item.options?.find(row => row.id === answer);
    if (answer === undefined || option === undefined) {
      open.push(item);
      continue;
    }
    if (option.resolves === 'skip') {
      dropped.add(item.id);
      droppedItems.push(item);
      continue;
    }
    if (option.resolves === 'manual') {
      manual.push(item);
      continue;
    }
    const action = item.optionActions?.[option.id] ?? item.action;
    if (action === undefined) continue; // relocate/replace already folded into the completion
    acts.push(
      Object.freeze({
        ...item,
        list: 'change',
        action,
        commands: item.optionCommands?.[option.id] ?? item.commands,
      }) as Item,
    );
  }
  return { acts, open, manual, dropped: droppedItems };
}

/**
 * The items that may run while `open` decisions stay open: none that (transitively) waits for a
 * REQUIRED one. An optional open item (pairing printed for later, a log suggestion) holds nothing up.
 */
function independent(acts: readonly Item[], open: readonly Item[], items: readonly Item[]): Item[] {
  const blocked = waitingFor(open.filter(row => !row.optional), items);
  return acts.filter(item => !blocked.has(item.id));
}

/** The ids of `prerequisites` and of every item that (transitively) runs after one of them. */
function waitingFor(prerequisites: readonly Item[], items: readonly Item[]): Set<string> {
  const blocked = new Set(prerequisites.map(row => row.id));
  for (const item of items) if (item.after.some(id => blocked.has(id))) blocked.add(item.id);
  return blocked;
}

/**
 * The acts held back by a BLOCKING item answered `manual` (a refusal whose only answer is to fix
 * it by hand): this run does not do that item, so nothing that runs after it may run either. A
 * non-blocking `manual` (restart the siblings yourself, edit the vhost yourself) holds nothing up (measured, RHEL 10.2: provision apply refused — a copy media
 * root whose parent did not exist — answered `manual`, and api_config.v2_env then ran into the state
 * root apply had not created: ENOENT, exit 4, "a change failed" instead of "do this first").
 */
function heldBackByManual(acts: readonly Item[], manual: readonly Item[], items: readonly Item[]): Item[] {
  const required = manual.filter(row => row.blocking && !row.optional);
  if (required.length === 0) return [];
  const waiting = waitingFor(required, items);
  return acts.filter(item => waiting.has(item.id));
}

/** The `manual` items `item` (transitively) waits for. */
function manualPrerequisites(item: Item, manual: readonly Item[], items: readonly Item[]): Item[] {
  return manual.filter(
    (row) => row.blocking && !row.optional && waitingFor([row], items).has(item.id),
  );
}

/** Items named to the operator: by title, never by id (an id belongs in a `--decide` hint only). */
function titles(items: readonly Item[]): string {
  return items.map((item) => item.title).join('; ');
}

/* ── the secrets (spec §5.8) ─────────────────────────────────────────────────────── */

/** The prompt labels (api_questions.ts: the drill and the gates script them by label). */
export { SECRET_PROMPTS };

/**
 * The socket file's state WHEN THE API CONVERSATION SAYS IT — after Apply, which may be minutes
 * after discovery (C11 S1#3/S2#2: MariaDB stopped at the confirmation, and the screen after it said
 * the socket was "found on this server" over an empty /run/mysqld). Looked at again now.
 */
function socketStateNow(world: InitWorld, mariadb: HostFacts['mariadb']): SocketState {
  if (mariadb.socketExpected === true) return 'expected';
  return mariadb.socket !== null && world.fs.lstat(mariadb.socket)?.type !== 'other' ? 'gone' : 'found';
}

/**
 * What the API-configuration conversation (api_ask.ts) has to settle in this run: which of the
 * two files are to be written, v1's transport as its decision settled it, the local socket
 * discovery found, and the database names the draft carries (facts: never asked).
 */
function apiNeed(world: InitWorld, runnable: readonly Item[], computed: Computed, instance: string): ApiNeed {
  const secretItems = runnable.filter(row => row.secret !== undefined);
  const v1 = secretItems.find(row => row.secret === 'v1_config')?.action;
  // The work system's own entity name when its draft carries it (never asked); else the instance.
  const entity = computed.completion.entity ?? instance;
  return {
    entity,
    found: computed.facts.mariadb.socket,
    foundState: socketStateNow(world, computed.facts.mariadb),
    databases: computed.completion.databases,
    v2: secretItems.some(row => row.secret === 'v2_env'),
    v1: v1?.kind === 'v1_config' ? { transport: v1.transport } : null,
    account: apiAccountPlan(world, runnable, computed),
  };
}

/** A configuration file this run is to write: its action says where the account comes from. */
type ConfigAction = Extract<InitAction, { kind: 'v2_env' | 'v1_config' }>;
const isConfigAction = (action: InitAction | undefined): action is ConfigAction => action?.kind === 'v2_env' || action?.kind === 'v1_config';

/**
 * HOW THE APIs' ACCOUNT IS SETTLED IN THIS RUN (api_ask.ts AccountPlan), from what compare decided
 * (each configuration action's `account`) and what the operator answered (the
 * `api_config.database_account` item as resolved: its action says create, keep or reset). The
 * census of the questions and the real run both come through here, so they ask the same.
 */
function apiAccountPlan(world: InitWorld, runnable: readonly Item[], computed: Computed): AccountPlan {
  const config = runnable.map(row => row.action).find(isConfigAction);
  if (config === undefined) return { mode: 'ask', reason: null };
  const source = config.account;
  if (source.how === 'by_hand') return { mode: 'ask', reason: source.reason };
  return source.how === 'sibling' ? reusedPlan(world, runnable, computed, source.from, config) : createdPlan(runnable);
}

/** The account init settles itself: what the resolved `api_config.database_account` item says (create, keep, reset; the account, its host parts). */
function createdPlan(runnable: readonly Item[]): AccountPlan {
  const settled = accountAction(runnable);
  // compare puts every configuration file AFTER the account's item, so one never runs without the
  // other; were it ever to, the account is asked rather than assumed.
  if (settled === null) return { mode: 'ask', reason: 'the step that creates the account is not part of this run' };
  return { mode: settled.account, user: settled.user, hosts: settled.hosts };
}

/** The `api_config.database_account` action this run is to carry out, or null. */
function accountAction(runnable: readonly Item[]): Extract<InitAction, { kind: 'mariadb_account' }> | null {
  const action = runnable.find(row => row.id === DATABASE_ACCOUNT_ITEM)?.action;
  return action?.kind === 'mariadb_account' ? action : null;
}

/**
 * The other API's file holds an account MariaDB accepts: used as it is — and, where this run
 * carries the step that gives THAT account what it lacks (init is the administrator), with its
 * host parts for the grant. Otherwise asked, and said why.
 */
function reusedPlan(world: InitWorld, runnable: readonly Item[], computed: Computed, from: 'v2' | 'v1', writing: ConfigAction): AccountPlan {
  const held = siblingAccount(world, computed, from, writing);
  if (held === null) return { mode: 'ask', reason: `API ${from}'s configuration file on this server holds no account that MariaDB accepts through the socket file found here, and init never changes a configuration file that exists` };
  const grant = accountAction(runnable);
  const grants = grant !== null && grant.account === 'keep' && grant.user === held.user;
  return { mode: 'reuse', user: held.user, password: held.password, from, hosts: grants ? grant.hosts : null };
}

/** Where the other API's configuration file is (layout.ts), or null when this instance has none. */
function siblingPath(world: InitWorld, layout: AgentLayout, from: 'v2' | 'v1'): string | null {
  if (from === 'v2') return v2EnvNow(world.fs, layout);
  return layout.v1 === null ? null : join(layout.v1.dirs.shared, 'server_config_api.php');
}

/**
 * One API's configuration file, read by root THROUGH ITS PINNED PARENT (host_io.ts readRootFile):
 * its grandparent is the agent's, so a plain read was refused — on every real host the re-run's
 * read-only line and the sibling account were silently lost (C9 campaign, S1-S4). The pin is the
 * one the file was written under (act.ts sharedPin). Null when there is none.
 */
function apiConfigText(world: InitWorld, layout: AgentLayout, from: 'v2' | 'v1'): string | null {
  const read = apiConfigRead(world, layout, from);
  return read !== null && 'text' in read ? read.text : null;
}

/** apiConfigText with what refused the read (null: this instance has no such file path). */
function apiConfigRead(world: InitWorld, layout: AgentLayout, from: 'v2' | 'v1'): ({ readonly path: string } & ({ readonly text: string } | { readonly absent: true } | { readonly why: string })) | null {
  const path = siblingPath(world, layout, from);
  if (path === null) return null;
  return { path, ...world.io.readRootFileOrWhy(path, sharedPin({ layout, exec: world.exec, root: world.root }, path)) };
}

/** The account that file holds, read by root: every value under the grammar it was written with, nothing of it printed. */
function heldBy(world: InitWorld, layout: AgentLayout, from: 'v2' | 'v1'): WrittenAccount | null {
  const text = apiConfigText(world, layout, from);
  if (text === null) return null;
  return from === 'v2' ? readV2Account(text, parseEnvFile) : readV1Account(text);
}

/** Does MariaDB let that account in through the socket file? (`SHOW GRANTS` as the account: read-only.) */
function mariadbAccepts(world: InitWorld, socket: string, held: WrittenAccount): boolean {
  try {
    return world.exec.mariadbShowGrants({ socket, host: 'localhost', port: String(MARIADB_TCP_PORT), user: held.user, password: held.password }).code === 0;
  } catch {
    return false;
  }
}

/**
 * The account the OTHER API's configuration file on this server already holds, when it can serve
 * the file about to be written: that file reaches MariaDB through the socket file found here, as
 * the new one will, and MariaDB lets the account in with the password it holds. Null otherwise —
 * the account is then asked.
 */
function siblingAccount(world: InitWorld, computed: Computed, from: 'v2' | 'v1', writing: ConfigAction): WrittenAccount | null {
  const layout = computed.completion.layout;
  const socket = computed.facts.mariadb.socket;
  if (layout === null || socket === null || overNetwork(writing)) return null;
  const held = heldBy(world, layout, from);
  return acceptedAt(world, socket, held) ? held : null;
}

/** The file about to be written reaches MariaDB over the network (v1 decided over TCP): another file's socket account does not serve it. */
function overNetwork(writing: ConfigAction): boolean {
  return writing.kind === 'v1_config' && writing.transport !== 'socket';
}

/** The held account is for THIS socket file, and MariaDB lets it in. */
function acceptedAt(world: InitWorld, socket: string, held: WrittenAccount | null): boolean {
  return held !== null && held.socket === socket && mariadbAccepts(world, socket, held);
}

/**
 * The databases this server's MariaDB holds, as its administrator sees them through the local
 * socket (init runs as root: MariaDB's unix_socket account, no password anywhere). Null when it
 * did not answer — root has a password there, no client, a socket outside the door's grammar:
 * init then prints every CREATE DATABASE with IF NOT EXISTS instead of guessing.
 */
function existingDatabases(world: InitWorld, socket: string): readonly string[] | null {
  try {
    const answer = world.exec.mariadbAdminDatabases(socket);
    return answer.code === 0 ? parseDatabases(answer.stdout) : null;
  } catch {
    return null;
  }
}

/** One secret item's typed values, judged by the grammars; throws ApiConfigRefused naming the field. */
function judgedSecret(item: Item, typed: ApiTyped): { v2?: V2Values; v1?: V1Values } {
  if (item.secret === 'v2_env' && item.action?.kind === 'v2_env' && typed.v2 !== undefined) {
    const values = { ...typed.v2, deploymentMode: item.action.deploymentMode };
    v2Assignments(values);
    return { v2: values };
  }
  if (item.action?.kind === 'v1_config' && typed.v1 !== undefined) {
    const values = { ...typed.v1, transport: item.action.transport };
    v1Literals(values);
    return { v1: values };
  }
  return {};
}

/** A secret item nobody typed (no terminal, or the operator aborted): a decision with its way out. */
function secretNotTyped(item: Item, how: string): Item {
  return Object.freeze({ ...item, list: 'decision', title: `${item.title}: ${how}` }) as Item;
}

interface TypedSecrets {
  readonly secrets: ActContext['secrets'];
  readonly open: Item[];
  /** A typed value was refused by its grammar: the values typed in this conversation are not kept for the next run. */
  readonly refused?: boolean;
}

/**
 * How the conversation speaks. On a terminal: at once. Without one the conversation still runs —
 * where init creates the account itself it may have nothing to ask — but says nothing unless it
 * reached its end (`flush`): a prompt it cannot put ends it, and its lines with it.
 */
function conversationVoice(interactive: boolean, sinks: Sinks): { readonly say: (line: string) => void; readonly flush: () => void } {
  if (interactive) return { say: sinks.out, flush: () => {} };
  const held: string[] = [];
  return {
    say: line => void held.push(line),
    flush: () => {
      for (const line of held) sinks.out(line);
    },
  };
}

/** What init is to create in MariaDB, as the conversation settled it (nothing on the by-hand path). */
function settledProvision(typed: ApiTyped): Pick<ActContext['secrets'], 'provision'> {
  return typed.provision === undefined ? {} : { provision: typed.provision };
}

/** A new password for the account init creates: the world's random bytes (node:crypto's in production). */
function newPassword(world: InitWorld): string {
  return generatedPassword(world.random ?? (count => randomBytes(count)));
}

/**
 * The secrets, typed before the first begin (spec §1.2): ONE conversation for both API files
 * (api_ask.ts), then each item's values judged. No terminal, or an aborted prompt, makes each
 * item a decision; a value outside its grammar is named (never shown) and its item stays open.
 */
async function typeSecrets(world: InitWorld, sinks: Sinks, runnable: readonly Item[], computed: Computed, instance: string, interactive: boolean, prompter: Prompter = world.prompter): Promise<TypedSecrets> {
  const secrets: { v2?: V2Values; v1?: V1Values; provision?: ApiTyped['provision'] } = {};
  const secretItems = runnable.filter(row => row.secret !== undefined);
  if (secretItems.length === 0) return { secrets, open: [] };
  // The step that creates the account waits with the files it serves: what it sends was not settled either.
  const waiting = [...runnable.filter(row => row.id === DATABASE_ACCOUNT_ITEM), ...secretItems];
  const notTyped = (): TypedSecrets => ({ secrets: {}, open: waiting.map(item => secretNotTyped(item, 'create it on a terminal, or by hand as the install guide describes')) });
  const voice = conversationVoice(interactive, sinks);
  let typed: ApiTyped | null;
  try {
    typed = await askApiValues(prompter, voice.say, { ...apiNeed(world, runnable, computed, instance), existing: socket => existingDatabases(world, socket), generate: () => newPassword(world) });
  } catch (error) {
    if (!(error instanceof ApiConfigRefused)) throw error;
    sinks.err(`provision init: ${error.message}`);
    return { secrets: {}, open: waiting.map(item => secretNotTyped(item, 'the typed value was refused')), refused: true };
  }
  if (typed === null) return notTyped();
  voice.flush();
  Object.assign(secrets, settledProvision(typed));
  const open: Item[] = [];
  for (const item of secretItems) {
    try {
      Object.assign(secrets, judgedSecret(item, typed));
    } catch (error) {
      if (!(error instanceof ApiConfigRefused)) throw error;
      sinks.err(`provision init: ${error.message}`);
      open.push(secretNotTyped(item, 'the typed value was refused'));
    }
  }
  return open.length === 0 ? { secrets, open } : { ...withoutAccountStep(secrets, open, waiting), refused: true };
}

/**
 * A configuration file whose values were refused will not be written: the step that creates the
 * account waits with it. An account made with a password no file stores is an account nobody can
 * use — and the next run would meet it as "already exists".
 */
function withoutAccountStep(secrets: ActContext['secrets'], open: readonly Item[], waiting: readonly Item[]): TypedSecrets {
  const { provision: _provision, ...kept } = secrets;
  const account = waiting.filter(item => item.id === DATABASE_ACCOUNT_ITEM).map(item => secretNotTyped(item, 'it waits for the API configuration, whose typed value was refused'));
  return { secrets: kept, open: [...account, ...open] };
}

/* ── act ─────────────────────────────────────────────────────────────────────────── */

interface ActWorld {
  readonly world: InitWorld;
  readonly sinks: Sinks;
  readonly layout: AgentLayout;
  readonly facts: HostFacts;
  readonly completion: DraftCompletion;
  readonly inputs: Inputs;
  readonly journal: Journal;
  readonly lock: LockHandle;
  readonly secrets: ActContext['secrets'];
  readonly answers: ReadonlyMap<string, string>;
  /** B4's outcome, computed between the two act phases (verify is async, act is not). */
  verified: PortResult | null;
  /** Pair again over an existing registration: `--decide pair.engine=replace`, or the answer typed when asked (askReplace). */
  replacePairing?: boolean;
  /** Set by pairNow when the work system said the name is already registered: the options to ask with. */
  alreadyRegistered?: { readonly name: string; readonly options: readonly ItemOption[] } | null;
}

function selinuxOn(facts: HostFacts): boolean {
  return facts.selinux.mode === 'enforcing' || facts.selinux.mode === 'permissive';
}

function pubhostGid(world: InitWorld): number {
  return world.exec.groupId(PUBHOST_GROUP) ?? world.root.gid;
}

function webTxnPorts(a: ActWorld): WebTxnPorts {
  const { world, layout, facts } = a;
  return {
    io: world.io,
    exec: world.exec,
    lockIo: world.lock,
    get webLock() {
      return { dir: layout.host.locksDir, uid: world.root.uid, gid: world.root.gid };
    },
    web: { server: layout.web.server, bin: layout.web.configtestBin, unit: layout.web.unit },
    lstat: path => world.fs.lstat(path),
    trustRoot: world.trustRoot,
    rootUid: world.root.uid,
    rootGid: world.root.gid,
    selinux: selinuxOn(facts),
    debian: facts.os.family !== 'el',
    sleepSync: world.sleepSync,
    layout,
  };
}

/** `getent passwd` / `getent group` as they answer now; the observed ones when either cannot be read. */
function accountsNow(world: InitWorld, observed: HostFacts['accounts']): HostFacts['accounts'] {
  const passwd = world.exec.passwdDb();
  const group = world.exec.groupDb();
  if (passwd.code !== 0 || group.code !== 0) return observed;
  return { users: parsePasswd(passwd.stdout), groups: parseGroup(group.stdout) };
}

/** B5 at the time it runs: the fragment re-read (apply wrote it earlier in this run). */
function pairNow(a: ActWorld): PortResult {
  const { world, layout, facts, completion, inputs, sinks } = a;
  const text = world.io.readRootFile(layout.engineFragmentPath);
  // The account databases are read AGAIN: an earlier item of this run may have created the socket
  // group and added the account to it, and the facts were observed before anything acted.
  const fresh: Pick<HostFacts, 'work' | 'accounts'> = {
    accounts: accountsNow(world, facts.accounts),
    work: facts.work.map(unit => ({ ...unit, fragmentPending: text === null ? null : text.includes(FINGERPRINT_PENDING) })),
  };
  const replace = a.replacePairing ?? a.answers.get('pair.engine') === 'replace';
  const options = { ...(completion.workUnit === null ? {} : { chosenUnit: completion.workUnit.unit }), replace, publicUrl: siteOrigin(layout, completion.vhost) };
  const planned = pairPlan(layout, fresh, inputs.args, options);
  if (planned.kind === 'blocked') return { outcome: 'refused', reason: planned.problems.join('; ') };
  if (planned.kind === 'instructions') return { outcome: 'refused', reason: planned.reason };
  if (planned.kind === 'package') return { outcome: 'refused', reason: 'a tls listener is paired through the sealed package (pair.package)' };
  const outcome = pairOneMachine(planned.invocation, layout, { exec: world.exec, io: world.io, sanitize: sanitizeLine }, { fapolicydActive: facts.fapolicyd.active });
  // Already paired (by hand, or by a run whose journal is gone): said in one plain line, not as
  // the child's refusal — nothing was refused, there was nothing to do.
  if (outcome.kind === 'paired') sinks.out(`pair: the work system already holds this agent as '${planned.invocation.name}': it is paired, nothing was changed`);
  else for (const line of outcome.lines) sinks.out(`pair: ${line}`);
  a.alreadyRegistered = outcome.kind === 'decision' && outcome.id === 'replace' ? { name: planned.invocation.name, options: outcome.options } : null;
  // The name and the token's fingerprint: what a later run compares its own with (pairingMoved).
  return { ...pairPortResult(outcome), detail: { name: planned.invocation.name, sha: fingerprintNow(world, layout) } };
}

/**
 * B5 on two machines: the package is sealed and written, THEN its passphrase is shown once through
 * the prompter (the terminal) — never through the sinks, so never through a captured report, and
 * never in the result (the journal records the outcome only).
 */
function pairPackageNow(a: ActWorld, action: Extract<InitAction, { kind: 'pair_package' }>): PortResult {
  const { world, layout, sinks } = a;
  if (!world.prompter.interactive) return { outcome: 'refused', reason: 'the sealed package needs a terminal: its passphrase is shown once' };
  const outcome = writePairingPackage(layout, action.path, { io: world.io, root: world.root });
  if (outcome.kind === 'failed') return { outcome: 'failed', reason: outcome.reason };
  world.prompter.showOnce([
    '',
    `  the passphrase of ${outcome.path} — shown ONCE, stored nowhere; write it down now:`,
    '',
    `      ${outcome.passphrase}`,
    '',
    '  give it to the work host by a different channel than the file (it opens the package once there)',
    '',
  ]);
  sinks.out(`pair: wrote ${outcome.path} (root 0600); its passphrase was shown above, once`);
  return { outcome: 'done' };
}

function declarationProblems(a: ActWorld, body: string): string[] {
  const { world, layout } = a;
  try {
    const parsed = parseDeclaration(JSON.parse(body), layout.declarationPath);
    return siblingProblems(parsed.layout, layout.declarationPath, world.provisionDeps, new Set());
  } catch (error) {
    if (error instanceof DeclarationError) return error.message.split('\n');
    if (error instanceof SyntaxError) return ['the declaration body is not JSON'];
    throw error;
  }
}

/**
 * fapolicyd running: the door that admits the Bun `bun.install` is about to run (bun_admit.ts).
 * Asked of the daemon at the step, not of the observation: a daemon started meanwhile denies all
 * the same. No fapolicyd door (a host without it): null.
 */
function bunAdmitDoor(a: ActWorld): { readonly admit: (extract: string, target: string) => string } | null {
  const { world, layout, sinks } = a;
  const fapolicyd = world.io.fapolicydExec;
  if (!a.facts.fapolicyd.installed || fapolicyd === undefined || !fapolicyd.fapolicydActive()) return null;
  return {
    admit: (extract, target) =>
      admitBunInstall(extract, target, {
        instance: layout.instance,
        initDir: a.inputs.initDir,
        lstat: path => world.fs.lstat(path),
        list: dir => world.fs.readDir(dir),
        io: world.io,
        // both bounded (FAPOLICYD_PROBE_TIMEOUT_MS, install.sh's PROBE_S): a wedged daemon stops the probing
        load: () => fapolicyd.fapolicydRulesLoadBounded(),
        // the outcome of the reload: the extracted Bun runs (fapolicyd denied it before the rule was read)
        probe: bin => world.exec.bunVersionProbe(bin),
        wait: ms => Bun.sleepSync(ms),
        restart: () => fapolicyd.fapolicydRestart(),
        say: line => sinks.out(line),
      }),
  };
}

function actContext(a: ActWorld): ActContext {
  const { world, layout, facts, journal, sinks } = a;
  const agentSpec = `${escapeSpec(canonicalPath(layout.agentDir, facts.selinux.equivalences))}(/.*)?`;
  const ports: ActPorts = {
    webEdit: { insertApacheReference, insertNginxReference, removeManualLines },
    editOperatorFile: request => editOperatorFile(request, webTxnPorts(a)),
    seedNginxMap: request => seedNginxMap(request, webTxnPorts(a)),
    installBun: request => {
      try {
        installBun(request.archive, request.sums, request.pin, request.asset as BunAsset, request.target, {
          io: world.io,
          exec: world.exec,
          lstat: path => world.fs.lstat(path),
          table: request.table,
          stateDir: a.inputs.initDir,
          fapolicyd: bunAdmitDoor(a),
        });
        return { outcome: 'done' };
      } catch (error) {
        if (error instanceof BunInstallRefused) return { outcome: 'refused', reason: error.message };
        if (error instanceof BunInstallFailed) return { outcome: 'failed', reason: error.message };
        throw error;
      }
    },
    // This instance: its own declaration under the lock this run holds. A sibling (Q7: its runtime
    // copy re-made after a restore of the code it shares): its own declaration, its own lock.
    runApply: instance =>
      runProvision(instance === layout.instance ? ['apply', instance, '--declaration', layout.declarationPath] : ['apply', instance], {
        deps: world.provisionDeps,
        out: line => sinks.judged.out(`  apply: ${line}`),
        err: line => sinks.judged.err(`  apply: ${line}`),
        withheldExit: EXIT.OK,
        ...(instance === layout.instance ? { lockHeld: a.lock } : {}),
      }),
    declarationProblems: body => declarationProblems(a, body),
    verifyAgent: () => a.verified ?? { outcome: 'failed', reason: 'the agent check did not run' },
    pair: () => pairNow(a),
    pairPackage: action => pairPackageNow(a, action),
  };
  return {
    instance: layout.instance,
    layout,
    initDir: a.inputs.initDir,
    io: world.io,
    exec: world.exec,
    journal,
    lstat: path => world.fs.lstat(path),
    realpath: path => world.fs.realpath(path),
    fsTypeOf: path => fsTypeOf(path, facts.mounts),
    tree: world.tree,
    webLock: () => acquireHostLockSync('web', { dir: layout.host.locksDir, io: world.lock, uid: world.root.uid, gid: world.root.gid, create: true }),
    selinux: {
      mode: facts.selinux.mode,
      types: REMOVABLE_SELINUX_TYPES,
      agentRuleRegistered: facts.selinux.localFcontext.some(rule => rule.spec === agentSpec),
    },
    family: facts.os.family === 'el' ? 'el' : 'debian',
    secrets: a.secrets,
    root: world.root,
    ports,
    sleepSync: world.sleepSync,
  };
}

/**
 * THE NAME IS ALREADY REGISTERED (pair.ts registeredDecisionItem): on a terminal the operator is
 * asked right then — a numbered choice, `replace` confirmed by typing yes — and on `replace` the
 * pairing and what waits for it run again. Any other answer (or no terminal) leaves the refusal
 * as it is: it names `--decide pair.engine=replace`.
 */
async function askReplace(a: ActWorld, items: readonly Item[], report: ActReport, ctx: ActContext): Promise<ActReport> {
  const registered = a.alreadyRegistered ?? null;
  const at = items.findIndex(item => item.id === 'pair.engine');
  if (registered === null || at < 0 || !a.world.prompter.interactive) return report;
  const answer = await a.world.prompter.choose(registeredDecisionItem(registered.name, registered.options));
  if (answer !== 'replace') return report;
  a.replacePairing = true;
  const again = executeItems(items.slice(at), ctx);
  const kept = report.outcomes.filter(outcome => !items.slice(at).some(item => item.id === outcome.item));
  return { ok: again.ok, exit: again.exit, outcomes: [...kept, ...again.outcomes], undoIfAbandoned: [...again.undoIfAbandoned, ...report.undoIfAbandoned] };
}

const B4_ITEMS = new Set(['verify.agent', 'pair.engine', 'pair.package', 'init.keep_ref']);

/** Act in two phases around B4 (async): everything before verify.agent, then B4/B5/keep_ref. */
async function act(a: ActWorld, items: readonly Item[]): Promise<ActReport> {
  const ctx = actContext(a);
  const first = items.filter(item => !B4_ITEMS.has(item.id));
  const second = items.filter(item => B4_ITEMS.has(item.id));
  const before = executeItems(first, ctx);
  if (second.length === 0) return before;
  if (!before.ok) {
    const skipped = second.map(item => ({ item: item.id, status: 'not_reached' as const, detail: 'not reached — an earlier item did not finish' }));
    return { ...before, outcomes: [...before.outcomes, ...skipped] };
  }
  if (second.some(item => item.id === 'verify.agent')) {
    const result = await verifyAgent(a.layout, { io: a.world.io, exec: a.world.exec, sleep: a.world.sleep, ...(a.world.healthFetch === undefined ? {} : { fetch: a.world.healthFetch }) }, { selinux: selinuxOn(a.facts) });
    for (const fact of result.facts) a.sinks.out(`verify: ${fact}`);
    if (!result.ok) for (const command of result.commands) a.sinks.out(`verify: see $ ${command}`);
    a.verified = verifyPortResult(result);
  }
  const after = await askReplace(a, second, executeItems(second, ctx), ctx);
  return {
    ok: after.ok,
    exit: after.exit,
    outcomes: [...before.outcomes, ...after.outcomes],
    undoIfAbandoned: [...after.undoIfAbandoned, ...before.undoIfAbandoned],
  };
}

/* ── the run ─────────────────────────────────────────────────────────────────────── */

/**
 * The report. `terminal` is the prompter's (NOT `--dry-run`'s): a manual-only decision is "needs
 * your action" only where run.ts applies needs_action — a run on a terminal; a dry run on one
 * previews that run. Without a terminal it is an open decision, as the --yes refusal says.
 */
function printReport(sinks: Sinks, items: readonly Item[], answers: ReadonlyMap<string, string>, terminal: boolean): void {
  for (const line of renderLists(items, { answers, interactive: terminal })) sinks.out(line);
  sinks.out(`provision init: ${leftLine(items, terminal, answers, notDoneThisRun(items, answers))}`);
}

/** The listed changes this run will NOT do with these answers: dropped by a skip (its cascade), or held back by a blocking manual — the run's own resolution. */
export function notDoneThisRun(items: readonly Item[], answers: ReadonlyMap<string, string>): ReadonlySet<string> {
  const resolution = resolve(items, answers);
  return new Set([...resolution.dropped, ...heldBackByManual(resolution.acts, resolution.manual, items)].map(item => item.id));
}

/**
 * The draft discovery reads: the operator's, with host.web's answer as its `web.server` when the draft
 * names none — the web server's facts (its unit, binaries, vhosts, maps) are observed for ONE server,
 * so the answer must reach discovery, not only the completion.
 */
export function observedDraft(draft: Inputs['draft'], answers: ReadonlyMap<string, string>): Inputs['draft'] {
  const answered = answers.get('host.web');
  if (draft.web?.server !== undefined || (answered !== 'apache' && answered !== 'nginx')) return draft;
  return { ...draft, web: { ...draft.web, server: answered } };
}

/** What settleDecisions settled without asking (decision_class.ts): the run reports both. */
export interface Unasked {
  /** `needs_action` decisions answered manual, by id (the end of the run lists them with the re-run command). */
  readonly needsAction: Set<string>;
  /** `auto` decisions: id → the only option. */
  readonly auto: Map<string, string>;
}

/** The decision classes init settles without a prompt (decision_class.ts). */
const UNPROMPTED_KINDS: ReadonlySet<string> = new Set(['needs_action', 'auto']);

/**
 * True when the run will stop before anything is done, whatever is answered next: a required
 * prerequisite only the operator can provide (a blocking decision init answered `manual` itself,
 * or one that has no option at all). Asking the remaining questions then would only make the next
 * run ask them again.
 */
export function stopsBeforeQuestions(items: readonly Item[], answers: ReadonlyMap<string, string>, unasked: Pick<Unasked, 'needsAction'>): boolean {
  return items.some(
    item =>
      item.list === 'decision' &&
      item.blocking === true &&
      !item.optional &&
      (unasked.needsAction.has(item.id) || (!answers.has(item.id) && (item.options?.length ?? 0) === 0)),
  );
}

/**
 * Settles every unanswered decision (interactive only) by its class (decision_class.ts, the one
 * rule): `needs_action` answered manual and `auto` answered with its only option WITHOUT asking;
 * `typed` and `choose` asked through the prompter (which applies the Enter rule). The list is
 * recomputed after each answer (`recompute`; run.ts: host.web's observes again) — an answer can
 * bring a new decision. A decision the prompter returns null for (aborted, or Enter refused by a
 * script) stays open. Exported for its gates (tests/init_run.test.ts), which recompute nothing.
 */
export async function settleDecisions<T extends { readonly items: readonly Item[] }>(
  prompter: Prompter,
  computed: T,
  answers: Map<string, string>,
  unasked: Unasked,
  recompute: (current: T, id: string, answer: string) => T,
  options: { readonly stopAtPrerequisite?: boolean } = {},
): Promise<T> {
  const declined = new Set<string>();
  let current = computed;
  for (;;) {
    const pending = current.items.filter(item => item.list === 'decision' && !answers.has(item.id) && !declined.has(item.id) && (item.options?.length ?? 0) > 0);
    const first = pending[0];
    if (first === undefined) return current;
    // A prerequisite only the operator can provide, found BEFORE this question (the list's order:
    // the host's own requirements come first), ends the ASKING: the run stops before anything is
    // done, and an answer given now would only be asked again by the next run (C6 Debian 13:
    // polkitd was named after three answers). What init settles by itself is still settled, so the
    // refusal lists everything that is the operator's to do. A prerequisite found after a question
    // may hang on its answer (host.web's brings the vhost of the server chosen): the order is kept.
    const asks = (item: Item) => !UNPROMPTED_KINDS.has(classifyDecision(item).kind);
    const stop = options.stopAtPrerequisite !== false && asks(first) && stopsBeforeQuestions(current.items.slice(0, current.items.indexOf(first)), answers, unasked);
    const next = stop ? pending.find(item => !asks(item)) : first;
    if (next === undefined) return current;
    const prompt = classifyDecision(next);
    let answer: string | null;
    if (prompt.kind === 'needs_action') {
      answer = prompt.enter;
      if (answer !== null) unasked.needsAction.add(next.id);
    } else if (prompt.kind === 'auto') {
      answer = prompt.enter;
      if (answer !== null) unasked.auto.set(next.id, answer);
    } else answer = await prompter.choose(next);
    if (answer === null) {
      declined.add(next.id);
      continue;
    }
    answers.set(next.id, answer);
    current = recompute(current, next.id, answer);
  }
}

/** settleDecisions on the run's world: host.web's answer, when it changes the server, observes again. */
function askDecisions(world: InitWorld, inputs: Inputs, computed: Computed, answers: Map<string, string>, observe: () => HostFacts, unasked: Unasked, prompter: Prompter = world.prompter, options: { readonly stopAtPrerequisite?: boolean } = {}): Promise<Computed> {
  return settleDecisions(prompter, computed, answers, unasked, (current, id, answer) => {
    const reobserve = id === 'host.web' && answer !== current.facts.web.server;
    return compute(world, inputs, reobserve ? observe() : current.facts, answers);
  }, options);
}

/**
 * The command that runs init again for this instance (the end of a run that left something to the
 * operator). Once keep_ref (or `--keep`) wrote root's own copy of install.sh (`keptInstall`), THAT
 * copy, which needs no source — never the one in agent_dir (owner ruling 2026-12-16, RCZ-053: a
 * script in the tree it judges is judged by nobody, and agent_dir may sit in a home). Without the
 * kept copy there is NO fallback to a source-less command (owner ruling 2026-12-17, Q9): only the
 * operator's own command quoted back when it carries `--source` or `--kit` (install.sh wrote it into
 * the stage as INVOCATION_NAME, C8 S2 F2 — a line to copy, not a description), else the instruction
 * to run install.sh once with one of them, which also keeps the copy.
 *
 * `sourceOwed` (RDA-536): this run was given a source and not all of it is in place yet (sourceTaken).
 * The kept copy takes no source: running it would leave, or put back, the old version and
 * say nothing about it. Such a run is repeated with its own source, whether or not a kept copy exists.
 */
export function rerunCommand(instance: string, keptInstall: string | null, invocation: string | null = null, sourceOwed = false): string {
  if (keptInstall !== null && !sourceOwed) return `sh ${keptInstall} ${instance}`;
  const line = invocation === null ? null : invocationLine(invocation);
  if (line !== null && carriesSource(line)) return line;
  if (keptInstall === null) return firstRunInstruction(instance);
  return `sh install.sh ${instance} --source <dir> (or --kit <file>), the one you gave this run: without it the version in place stays`;
}

/** What a source brings (its Bun, its agent code, the copies root keeps) is all in place at the end of this run. */
function sourceTaken(items: readonly ComparedItem[], report: ActReport): boolean {
  const finished = new Set(report.outcomes.filter(({ status }) => status === 'done' || status === 'noop').map(({ item }) => item));
  return report.ok && ['bun.install', 'code.install', 'init.keep_ref'].every(id => finished.has(id) || items.some(item => item.id === id && item.list === 'right'));
}

/** A quoted first command that can run without the kept copy: it names its source (`--source`/`--kit`). */
function carriesSource(line: string): boolean {
  return / --(source|kit)( |=)/.test(line);
}

/**
 * Root's copy of install.sh a re-run runs (rerunCommand), or null. What it runs comes from the
 * declaration on every run (owner ruling 2026-12-17, Q12: no rerun.env). A host installed before
 * RCZ-053 has none: its next re-run needs --source once. A copy cut short (empty, truncated: review
 * finding 6) is none — never named as a command to run as root; the --source run keeps a whole one.
 */
export function keptInstallOf(world: InitWorld, initDir: string): string | null {
  const script = join(initDir, KEPT_DIR_NAME, KEPT_INSTALL_NAME);
  if (world.fs.lstat(script)?.type !== 'file') return null;
  const text = world.io.readRootFile(script);
  return text !== null && installScriptWhole(text) ? script : null;
}

/** The longest invocation line quoted back (install.sh's own command with its paths fits many times over). */
const INVOCATION_MAX = 4096;

/**
 * install.sh's invocation_text, or null: exactly one line, `cd <dir> && sh <script> …`, no other
 * control character, bounded — anything else is not what install.sh writes and is never printed
 * as a command to run as root.
 */
export function invocationLine(text: string): string | null {
  const line = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (line.length === 0 || line.length > INVOCATION_MAX) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (/[\u0000-\u001f\u007f]/.test(line)) return null;
  return /^cd \S.* && sh \S/.test(line) ? line : null;
}

/** The MariaDB prerequisite as compare emits it while it stands (answered `elsewhere`, it is a fact, not this). */
function isMissingMariadb(item: Item): boolean {
  return item.id === MARIADB_ITEM && item.list === 'decision' && item.blocking === true;
}

/** The question offerKitRemoval asks (the census names it too). */
const kitQuestion = (path: string) => `The install converged. Remove the kit ${path} you gave install.sh (a re-run needs no kit)?`;
/** The confirmation before the first change. */
const applyQuestion = (count: number) => (count === 1 ? 'Apply this 1 change?' : `Apply these ${count} changes?`);

/** An earlier run's confirmations (answers_pending.ts), and where to say that one was used. */
interface KeptConfirmations {
  readonly pending: PendingAnswers | null;
  readonly say: (line: string) => void;
}

/**
 * "Apply these N changes?" — not asked when an earlier run that did not converge was answered yes
 * for EVERY one of these changes, each exactly as it is now (answers_pending.ts allConfirmed): said.
 */
async function confirmChanges(prompter: Prompter, runnable: readonly Item[], kept: KeptConfirmations): Promise<boolean> {
  if (!allConfirmed(kept.pending, runnable)) return prompter.confirm(applyQuestion(runnable.length));
  kept.say(keptLine(confirmedAt(kept.pending, runnable), keptConfirmation(confirmedAskedCounts(kept.pending, runnable), runnable.length)));
  return true;
}

/**
 * What a kept "Apply …?" says: the question AS IT WAS ASKED (C11 S4 F3 / C10 F6 — a run that asked
 * about 20 changes was quoted as "Apply these 7 changes? yes" once 13 of them were done), and how
 * the changes left stand to it.
 */
export function keptConfirmation(asked: readonly number[], left: number): string {
  const unchanged = 'and none of them changed since';
  const [only] = asked;
  if (asked.length === 1 && only === left) return `${applyQuestion(left)} yes — you confirmed each of these changes then, ${unchanged}`;
  if (asked.length === 1 && only !== undefined) return `${applyQuestion(only)} yes — ${left === 1 ? 'the 1 change still to do was' : `the ${left} changes still to do were`} among them, ${unchanged}`;
  return `each of the ${left} changes still to do was confirmed when earlier runs asked ${asked.map(count => `"${applyQuestion(count)}"`).join(' and ')} (yes), ${unchanged}`;
}

/**
 * askReplace's question, on a census prompter of its own: asked only when the pairing command
 * answers that the work system already holds the name, which a census never runs to find out.
 * The SAME item askReplace puts (registeredDecisionItem + replaceOptions).
 */
async function replaceQuestion(name: string): Promise<ConditionalQuestion> {
  const census = censusPrompter();
  await census.prompter.choose(registeredDecisionItem(name, replaceOptions(name)));
  return { when: `the work system already holds the name '${name}' for another agent (the pairing command says so)`, question: census.asked[0] as AskedQuestion };
}

/**
 * `--questions`: the run's own asking code (the decisions, the confirmation, the API
 * configuration, the kit) on the census prompter — every question is written down, nothing is
 * typed, nothing is changed. A prerequisite init cannot provide (blocking, by hand only) stops a
 * real run BEFORE its first question: the census names it first, with its commands, then lists
 * the questions the run asks once it is provided.
 */
async function listQuestions(world: InitWorld, sinks: Sinks, inputs: Inputs, computed: Computed, answers: Map<string, string>, observe: () => HostFacts, pending: PendingAnswers | null): Promise<number> {
  const census = await takeCensus(world, sinks.out, inputs, computed, answers, observe, pending);
  for (const line of questionLines(census.asked, census.first, census.conditional, census.yours)) sinks.out(line);
  return EXIT.OK;
}

interface Census {
  readonly asked: readonly AskedQuestion[];
  readonly first: readonly Prerequisite[];
  readonly conditional: readonly ConditionalQuestion[];
  readonly yours: readonly Prerequisite[];
}

/**
 * THE CENSUS — the run's own asking code on the census prompter (listQuestions prints it; a stop
 * before anything forecasts the next run from it, C11 S3#3). `say`: where a kept answer's line goes.
 */
async function takeCensus(world: InitWorld, say: (line: string) => void, inputs: Inputs, computed: Computed, answers: Map<string, string>, observe: () => HostFacts, pending: PendingAnswers | null): Promise<Census> {
  const census = censusPrompter();
  // An earlier run's kept answers are read as the run reads them (answers_pending.ts): what they answer is not listed, it is said.
  const prompter = keptPrompter(census.prompter, pending, newCollector(), say, () => world.now().toISOString());
  const unasked: Unasked = { needsAction: new Set(), auto: new Map() };
  // A MariaDB this server does not have yet (host.mariadb) is named first, and what is listed is
  // what the run asks ONCE IT IS INSTALLED: the host's facts as the command shown leaves them
  // (mariadb_prerequisite.ts) — never the six by-hand questions of a server without one.
  const missingMariadb = computed.items.filter(isMissingMariadb);
  const el = computed.facts.os.family === 'el';
  const asProvided = (facts: HostFacts): HostFacts => (missingMariadb.length > 0 ? asIfMariadbInstalled(facts, el) : facts);
  const start = missingMariadb.length > 0 ? compute(world, inputs, asProvided(computed.facts), answers) : computed;
  // The census goes on past a prerequisite (a real run stops at it before its first question): what
  // is listed is what the run asks once the operator has provided it (C6 Debian 13: the census
  // stopped at polkitd and never named the database account nor the secrets).
  const settled = await askDecisions(world, inputs, start, answers, () => asProvided(observe()), unasked, prompter, { stopAtPrerequisite: false });
  const resolution = resolve(settled.items, answers);
  const stopped = [...resolution.open.filter(item => item.blocking), ...resolution.manual.filter(item => unasked.needsAction.has(item.id) && item.blocking && !item.optional)];
  const provided = { ...resolution, open: resolution.open.filter(item => !stopped.includes(item)), manual: resolution.manual.filter(item => !stopped.includes(item)) };
  const conditional = await askActs(world, prompter, inputs, settled, provided, { pending, say });
  const first = [...missingMariadb, ...stopped].map(item => ({ title: item.title, commands: item.commands }));
  // What the run lists at its end as yours, not asked (C11 S1#5: the census named none of it).
  const yours = needsActionOf(provided, unasked).map(item => ({ title: item.title, commands: item.commands }));
  return { asked: census.asked, first, conditional, yours };
}

/**
 * WHAT THE NEXT RUN ASKS, once the stop's prerequisites are done (C11 S3#3: the MariaDB stop
 * forecast the vhost question only; the next run also asked "Apply these 6 changes?" and the
 * database names). The census itself — the same asking code, on the host as the prerequisite's
 * command leaves it, with this run's answers and the kept ones — so the forecast IS the questions
 * a terminal run puts: the decisions, the confirmation, the values not kept. Nothing is printed.
 */
async function nextRunQuestions(world: InitWorld, inputs: Inputs, computed: Computed, answers: ReadonlyMap<string, string>, observe: () => HostFacts, pending: PendingAnswers | null): Promise<string[]> {
  const census = await takeCensus(world, () => {}, inputs, computed, new Map(answers), observe, pending);
  return census.asked.map(question => question.title);
}

/** The census past the decisions: the confirmation, the API values, the kit — and the questions only a reply would bring. */
async function askActs(world: InitWorld, prompter: Prompter, inputs: Inputs, settled: Computed, resolution: ReturnType<typeof resolve>, kept: KeptConfirmations): Promise<ConditionalQuestion[]> {
  const heldBack = heldBackByManual(resolution.acts, resolution.manual, settled.items);
  const runnable = independent(resolution.acts, resolution.open, settled.items).filter(item => !heldBack.includes(item));
  if (runnable.length > 0) await confirmChanges(prompter, runnable, kept);
  const secretItems = runnable.filter(row => row.secret !== undefined);
  if (secretItems.length > 0) await askApiValues(prompter, () => {}, apiNeed(world, runnable, settled, inputs.args.instance));
  if (inputs.args.kitFile !== null) await prompter.confirm(kitQuestion(inputs.args.kitFile));
  return runnable.some(item => item.id === 'pair.engine') ? [await replaceQuestion(inputs.args.pairName)] : [];
}

/* ── the last screen (final_screen.ts) ───────────────────────────────────────────── */

/**
 * The MariaDB accounts whose configuration THIS run wrote: each one once, as its API reaches
 * MariaDB. The secrets are only ever typed for items the run then executes, and the last screen is
 * reached only when every one of them finished: typed here means written.
 */
function writtenAccounts(secrets: ActContext['secrets']): GrantsAccount[] {
  const accounts: ScreenAccount[] = [];
  const { v2, v1 } = secrets;
  if (v2 !== undefined) addAccount(accounts, { socket: v2.socket, host: v2.host, port: v2.port, user: v2.user, password: v2.password }, v2.dbNames);
  if (v1 !== undefined) addAccount(accounts, { socket: v1.socket, host: v1.host, port: v1.port ?? String(MARIADB_TCP_PORT), user: v1.user, password: v1.password }, [v1.db]);
  return accounts;
}

type ScreenAccount = { request: GrantsRequest; databases: string[] };

/** One account once: an account serving both APIs reads both APIs' databases. */
function addAccount(accounts: ScreenAccount[], request: GrantsRequest, databases: readonly string[]): void {
  const same = (other: GrantsRequest) => other.user === request.user && other.socket === request.socket && other.host === request.host && other.port === request.port;
  const found = accounts.find(account => same(account.request));
  if (found === undefined) accounts.push({ request, databases: [...databases] });
  else for (const name of databases) if (!found.databases.includes(name)) found.databases.push(name);
}

/**
 * The accounts the last screen checks: those THIS run wrote, and — for an API whose file this run
 * did not write (a re-run, C8 S1 F4 / S2 F5 / S3 F3: the read-only line was on the first run's
 * screen only) — the account its configuration file on this server holds, read by root.
 */
function screenAccounts(world: InitWorld, layout: AgentLayout, secrets: ActContext['secrets']): { accounts: GrantsAccount[]; unchecked: UncheckedAccount[] } {
  const accounts = writtenAccounts(secrets) as ScreenAccount[];
  const unchecked: UncheckedAccount[] = [];
  for (const from of ['v2', 'v1'] as const) {
    if (secrets[from] !== undefined) continue;
    const held = heldConnection(world, layout, from);
    if ('unchecked' in held) unchecked.push(held.unchecked);
    else if (held.connection !== null) {
      const { connection } = held;
      addAccount(accounts, { socket: connection.socket, host: connection.host, port: connection.port, user: connection.user, password: connection.password }, connection.databases);
    }
  }
  return { accounts, unchecked };
}

/**
 * The connection one API's configuration file holds, read by root: null when there is no such
 * file; `unchecked` — NAMED on the last screen, never silent (C10 S2/S3 F1: a refused read lost the
 * account line on every re-run, and nothing said so) — when the file is there but could not be
 * read, or does not read as init writes it.
 */
function heldConnection(world: InitWorld, layout: AgentLayout, from: 'v2' | 'v1'): { connection: HeldConnection | null } | { unchecked: UncheckedAccount } {
  const read = apiConfigRead(world, layout, from);
  if (read === null || 'absent' in read) return { connection: null };
  if ('why' in read) return { unchecked: { path: read.path, why: `init could not read it (${read.why})` } };
  const connection = from === 'v2' ? readV2Connection(read.text, parseEnvFile, String(MARIADB_TCP_PORT)) : readV1Connection(read.text, String(MARIADB_TCP_PORT));
  return connection === null ? { unchecked: { path: read.path, why: 'its database settings do not read as init writes them' } } : { connection };
}

/** How the host stands with a work system now: this run's pairing, an earlier one's, or the agent's own record of a work-host command (two machines). */
function pairingState(world: InitWorld, layout: AgentLayout, items: readonly Item[], report: ActReport, history: readonly JournalRecord[]): PairingState {
  if (report.outcomes.some(outcome => outcome.item === 'pair.engine' && (outcome.status === 'done' || outcome.status === 'noop'))) return 'paired';
  if (items.some(item => item.id === 'pair.engine' && item.list === 'right')) {
    // Right from an earlier run's journal record (adjustPairing): a record, never a proof. The
    // screen names that run and says so.
    return { recordedAt: recordedPairing(history)?.at ?? 'an earlier run' };
  }
  if (!items.some(item => item.id === 'pair.package')) return 'not_paired';
  const trail = auditContact(world, layout, '');
  switch (trail.kind) {
    case 'contact':
      return 'paired';
    case 'unread':
      return { unreadAudit: layout.state.auditFile };
    case 'beyond':
      return { beyondAudit: layout.state.auditFile, budgetBytes: trail.budgetBytes };
    case 'rotated':
      return { rotatedAudit: layout.state.auditFile };
    default:
      return 'package';
  }
}

/**
 * A work host's contact since `since`, from the agent's audit trail READ FROM ITS END (pair.ts
 * trailContact; the door is readRootFileBackward — the root-file door, bounded). The trail is
 * append-only and never rotated, so a whole-file read refused it on every long-lived host and init
 * said "not known" forever (C9 follow-up). Its ancestry is root's (STATE_TREE_OWNERSHIP): no pin.
 */
function auditContact(world: InitWorld, layout: AgentLayout, since: string): TrailContact {
  const path = layout.state.auditFile;
  return trailContact((visit, budget) => world.io.readRootFileBackward(path, visit, budget), world.fs.lstat(path) !== null, since);
}

/**
 * THE RESTART OF A DÉDALO NO SERVICE RUNS, said as MEASURED (C10 S2 F3; C11 S1#2/S2#1). A run of
 * init that puts the account in the agent's group says, in its own outcome lines, to start Dédalo
 * again from a new login. Every later converging run reads Dédalo's running processes
 * (observe.ts draftWorkProcesses: the account's bun working in the checkout) and their groups:
 *   - every one holds the group → it was restarted: nothing is said;
 *   - one does not → it was not: the pid, and the restart text;
 *   - none found, or /proc not readable, after a join init made → exactly what was not found,
 *     and the restart text. Never a claim about the panel: init does not read it.
 * A unit's Dédalo is judged by engineGroupNeed (its MainPID; a stale one is restarted).
 */
function owedGroupRestart(history: readonly JournalRecord[], computed: Computed): string[] {
  const group = computed.completion.layout?.identity.engineGroup ?? null;
  const work = computed.facts.work.find(row => row.origin === 'draft');
  if (group === null || work === undefined) return [];
  if (!computed.items.some(item => item.id === 'account.engine_group' && item.list === 'right')) return [];
  const user = work.user;
  const restart = `  ${restartByHandLine(user, group)}`;
  const gid = computed.facts.accounts.groups.find(row => row.name === group)?.gid;
  const processes = work.processes ?? null;
  if (processes !== null && processes.length > 0 && gid !== undefined) {
    const stale = processes.filter(process => !process.groups.includes(gid));
    if (stale.length === 0) return [];
    const pids = stale.map(process => process.pid).join(', ');
    return [`Dédalo runs without the group ${group}: its process${stale.length === 1 ? '' : 'es'} ${pids} (${user}, in ${work.checkout}) ${stale.length === 1 ? 'was' : 'were'} started before ${user} joined it, and cannot reach the publication agent.`, restart];
  }
  const joined = history.filter(record => record.item === 'account.engine_group' && record.phase === 'done' && record.detail.joined === true && record.detail.unit === undefined && record.detail.user === user && record.detail.group === group).at(-1);
  if (joined === undefined) return [];
  const since = `an earlier run of init (${joined.at}) added ${user} to ${group}`;
  return processes === null
    ? [`Dédalo and the group ${group}: ${since}. init could not read this server's processes (/proc), so it cannot tell whether Dédalo was started again since.`, restart]
    : [`Dédalo and the group ${group}: ${since}. init found no running Dédalo of ${user} (a ${basename(work.bun)} process of ${user} working in ${work.checkout}), so it cannot tell whether it was started again since: it is not running, or runs from elsewhere.`, restart];
}

/**
 * Step 9, in parts (final_screen.ts finalScreenParts): a door that throws, or a line the output
 * guard refuses, loses its own part only — the grants WARNING and the next step are always said.
 * The install itself is done.
 */
function printFinalScreen(world: InitWorld, sinks: Sinks, computed: Computed, args: InitArgs, report: ActReport, secrets: ActContext['secrets'], rerun: string, history: readonly JournalRecord[]): void {
  const layout = computed.completion.layout;
  if (layout === null) return;
  const parts = finalScreenParts(
    {
      layout,
      vhost: computed.completion.vhost,
      ...screenAccounts(world, layout, secrets),
      pairing: pairingState(world, layout, computed.items, report, history),
      pairName: args.pairName,
      rerun,
      restartOwed: owedGroupRestart(history, computed),
    },
    { probe: request => world.exec.publicProbe(request), grants: request => world.exec.mariadbShowGrants(request), databases: request => world.exec.mariadbShowDatabases(request), exists: path => world.fs.lstat(path) !== null, mariadbUnit: () => mariadbUnitOn(world.exec) },
  );
  for (const lines of parts) {
    try {
      for (const line of lines) sinks.out(line);
    } catch (error) {
      if (!(error instanceof SecretOutputRefused)) throw error;
      sinks.out('  (the rest of this part was not printed: a line of it looked like it assigned a secret)');
    }
  }
}

/**
 * A killed earlier run (SIGKILL, a power cut) may have left a MariaDB option file, its password
 * inside: every real run removes such leftovers first (exec.ts sweepMariadbOptionDirs), and says so.
 */
function sweepLeftovers(world: InitWorld, sinks: Sinks): void {
  for (const path of world.exec.sweepMariadbOptionDirs()) {
    sinks.out(`provision init: removed ${path}: an earlier run that was stopped left it (it held the password of a MariaDB account)`);
  }
}

function lockFailure(error: unknown, instance: string): Refusal | null {
  if (error instanceof LockBusy) {
    return refuse('refused.locked', `provision init: instance '${instance}' is locked by ${describeHolder(error.holder)}; wait or check that process`);
  }
  if (error instanceof LockRefused) return refuse('refused.locked', `provision init: ${error.message}`);
  return null;
}

/** The journal item of a run the operator stopped with Ctrl-C at a question. */
export const INTERRUPTED_ITEM = 'init.interrupted';

/**
 * Ctrl-C at a question (tty.ts Interrupted): the run ends THERE. Nothing is asked, decided or
 * changed after that point; what was done before it stays done and is in the journal, which
 * gets one more record saying where the run stopped (a dry run has no journal and changed
 * nothing). Exit 130.
 */
/** How the run was stopped at a question: what the stop line says the operator saw, and what the journal records. */
interface StopCause {
  readonly said: string;
  readonly recorded: string;
}
const CTRL_C: StopCause = { said: 'you pressed Ctrl-C at a question', recorded: 'stopped by the operator (Ctrl-C)' };
/**
 * A TERM or HUP while a question waited (C11 S4b F2: it ended 143/129 with only the shell's
 * "Terminated"/"Hangup", no stop line and no command to run again): said as a Ctrl-C there is,
 * naming the signal and where such a signal comes from.
 */
const SIGNAL_CAUSES: Readonly<Record<'SIGTERM' | 'SIGHUP', StopCause>> = {
  SIGTERM: { said: 'init received SIGTERM (a stop sent from outside — kill, a service manager) while a question waited', recorded: 'stopped by SIGTERM' },
  SIGHUP: { said: 'init received SIGHUP (its terminal or ssh session went away) while a question waited', recorded: 'stopped by SIGHUP' },
};

function interrupted(journal: Journal | null, deps: Pick<InitDeps, 'err'>, converged: boolean, rerun: (() => string) | null = null, cause: StopCause = CTRL_C): number {
  if (converged) return interruptedAfterConverging(journal, deps, cause);
  const reason = `${cause.recorded} at a question: nothing was changed after this point`;
  let journaled = journal !== null;
  try {
    journal?.append(INTERRUPTED_ITEM, 'noop', { reason });
  } catch {
    journaled = false;
  }
  deps.err(`provision init: STOPPED — ${cause.said}. Nothing was changed after that point, and no later question was answered for you.`);
  // The exact command (C10 S4 F4: "run the same command again" is no command to copy).
  const command = rerunOrNull(rerun);
  const goOn = command === null ? 'run the same command again to go on' : 'run init again to go on (the command below)';
  const sentence = `${goOn}: init reads this server again and asks what is still open.`;
  deps.err(journaled ? `provision init: the journal records where it stopped. ${sentence[0]?.toUpperCase()}${sentence.slice(1)}` : `provision init: ${sentence}`);
  if (command !== null) deps.err(`then re-run: ${sanitizeLine(command)}`);
  return EXIT.INTERRUPTED;
}

/**
 * Ctrl-C at the one question asked AFTER the install converged (the kit's removal): the install
 * is done and stays done, and what the run still owed the host — its own fapolicyd rule file —
 * was withdrawn on the way out (runInit's `finally`), so "nothing was changed after that point"
 * would not be true here. Said as it is. Exit 130.
 */
function interruptedAfterConverging(journal: Journal | null, deps: Pick<InitDeps, 'err'>, cause: StopCause = CTRL_C): number {
  try {
    journal?.append(INTERRUPTED_ITEM, 'noop', { reason: `${cause.recorded} at the question about the kit: the install had converged` });
  } catch {
    // The journal is a record, never a condition of stopping.
  }
  deps.err(`provision init: STOPPED — ${cause.said}. The install had already converged and nothing of it was undone; the kit was left in place and the last screen was not printed.`);
  deps.err('provision init: run the same command again to see the last screen: init reads this server again and changes nothing that is right.');
  return EXIT.INTERRUPTED;
}

/** How a run that threw ends: stopped by the operator, refused (its lines and where to read more), or failed. */
function failureExit(error: unknown, deps: Pick<InitDeps, 'err'>, journal: Journal | null, converged = false, rerun: (() => string) | null = null, refusedRerun: () => readonly string[] = () => []): number {
  if (error instanceof Interrupted) return interrupted(journal, deps, converged, rerun);
  if (error instanceof Refusal) {
    for (const line of error.lines) deps.err(sanitizeLine(line));
    // a command init refused (USAGE): the command to run again, before the address of the fix (rerun_args.ts)
    if (error.code === EXIT.USAGE) for (const line of refusedRerun()) deps.err(line);
    deps.err(sanitizeLine(refusalHelp(error.id)));
    return error.code;
  }
  if (error instanceof SecretOutputRefused) {
    deps.err(error.message);
    return EXIT.REFUSED;
  }
  const message = error instanceof Error ? error.message : String(error);
  // The cause WHOLE (C10 S4 F5a: a reading command's own words were cut at its first line), then
  // how to run init again: every stop gives it (C10 S3 F3 / S4 F5).
  const [first = '', ...rest] = message.split('\n');
  deps.err(sanitizeLine(`provision init: FAILED: ${first}`));
  for (const line of rest) deps.err(sanitizeLine(line));
  const command = rerunOrNull(rerun);
  if (command !== null) deps.err(`then re-run: ${sanitizeLine(command)}`);
  return EXIT.FAILED;
}

/** The re-run command, or null when the run never got far enough to know it (or reading it failed). */
function rerunOrNull(rerun: (() => string) | null): string | null {
  try {
    return rerun?.() ?? null;
  } catch {
    return null;
  }
}

/** The guided install's own fapolicyd rule file goes with the stage (act.ts removeInstallerFapolicydRules), said in one line. */
function withdrawInstallerRules(world: InitWorld, instance: string, sinks: Sinks, stageGone = true): void {
  const withdrawn = removeInstallerFapolicydRules({ instance, io: world.io, lstat: path => world.fs.lstat(path) }, stageGone);
  if (withdrawn !== null) sinks.out(`provision init: ${withdrawn}`);
}

/**
 * The same, on the way out of a run that is ENDING ANOTHER WAY (Ctrl-C at the kit question, a
 * throw from the last screen): the rule goes all the same, and a failure to remove it is said
 * and never replaces what ended the run.
 */
function withdrawInstallerRulesOnTheWayOut(world: InitWorld, instance: string, sinks: Sinks, stageGone = true): void {
  try {
    withdrawInstallerRules(world, instance, sinks, stageGone);
  } catch (error) {
    const path = fapolicydRulesPath(initFapolicydRulesName(instance));
    try {
      sinks.err(`provision init: ${path} (the rule that let the staged Bun of this install run) could not be removed: ${error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error)}. Remove it: rm ${path} && fagenrules --load`);
    } catch {
      // The output law refused the line: what ended the run is still what is reported.
    }
  }
}

/**
 * The end of a converged run (`last`: the kit question, the verdict, the last screen), with the
 * installer's rule file withdrawn AFTER it on the happy path and on every other way out of it.
 */
async function endConverged(world: InitWorld, args: InitArgs, sinks: Sinks, last: () => Promise<void>, settle: () => void): Promise<void> {
  let ended = false;
  try {
    await last();
    ended = true;
  } finally {
    if (!ended) {
      settle();
      withdrawInstallerRulesOnTheWayOut(world, args.instance, sinks);
    }
  }
  settle();
  withdrawInstallerRules(world, args.instance, sinks);
}

/**
 * This run's answers: `--decide`, over the statements about the host an earlier run was given
 * (answers_kept.ts STATED_ANSWERS). One given NOW is recorded at once (a real run: it has a
 * journal): it must outlive whatever stops this run later.
 */
function answersOfRun(journal: Journal | null, inputs: Inputs, args: InitArgs): Map<string, string> {
  if (journal !== null) for (const record of statedAnswerRecords(inputs.history, args.decide)) journal.append(ANSWER_STATED_ITEM, 'done', record);
  return new Map([...statedAnswers(inputs.history), ...args.decide]);
}

/**
 * After a command init refused (USAGE): the command to run again without its --decide, or why
 * there is none (rerun_args.ts: C11 S4b F5, ONE source on both of install.sh's paths) — read from
 * the stage init STARTED in (`deps.stage`, taken before any world is built), to the operator's
 * terminal only (never the journal). Outside an install stage, or with no stage door: nothing.
 */
function refusedRerunLines(argv: readonly string[], deps: InitDeps): readonly string[] {
  const stage = deps.stage;
  if (stage === undefined) return [];
  try {
    return rerunAfterRefusal(stage.cwd, () => stage.read(stage.cwd, RERUN_ARGS_NAME, RERUN_ARGS_MAX), argv);
  } catch (error) {
    return [`provision init: no command to run again is shown: ${error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error)}`];
  }
}

/** What `--resume` says of a file that is neither as it was shown nor as init writes it: both ways to close it. */
const changedFileLines = (row: ResumeReport['decisions'][number]): string[] => [
  `provision init: '${row.target}' matches neither the shown nor the written bytes: it was changed after the run that stopped. Compare it with ${row.backup}, then either`,
  'provision init:   put it right by hand, run this again on a terminal and answer yes: init tests it with the web server and keeps it as it is; or',
  `provision init:   put the backup back (cat ${row.backup} > ${row.target}), run this again, and make your later change after it`,
];

/** The one question of `--resume` (RDA-853): is the file right as it stands? Refused on no, without a terminal, or when the web server refuses it. */
async function settleChangedFile(world: InitWorld, sinks: Sinks, ctx: ActContext, row: ResumeReport['decisions'][number]): Promise<void> {
  const right =
    world.prompter.interactive &&
    (await world.prompter.confirm(`${row.target} was changed after the run that stopped (what it held before is in ${row.backup}). Is it right as it stands? init tests it with the web server and keeps it`));
  if (!right) throw refuse('refused.unfinished', ...changedFileLines(row));
  const problem = keepOperatorFile(ctx, row.item, row.target);
  if (problem !== null) throw refuse('refused.unfinished', ...problem.split('\n').map(line => `provision init: ${line}`), ...changedFileLines(row));
  sinks.out(`resume: [kept] ${row.item}: ${row.target} stays as it is (the web server accepted it)`);
}

export async function runInit(argv: readonly string[], deps: InitDeps = initHostDeps()): Promise<number> {
  const names = new Set<string>();
  const guardedOut = guarded(deps.out, names);
  const guardedErr = guarded(deps.err, names);
  const sinks: Sinks = { out: line => guardedOut(sanitizeLine(line)), err: line => guardedErr(sanitizeLine(line)), judged: { out: line => deps.out(sanitizeLine(line)), err: line => deps.err(sanitizeLine(line)) } };
  // SEC7-199: route early EXIT.USAGE lines through sanitized + secret-guarded sinks.
  const usageErr = (line: string): void => {
    try {
      sinks.err(line);
    } catch {
      deps.err('provision init: output refused (secret pattern detected)');
    }
  };
  const args = parseInitArgs(argv);
  if ('error' in args) {
    usageErr(`provision init: ${args.error}`);
    for (const line of initUsageLines()) usageErr(line);
    for (const line of refusedRerunLines(argv, deps)) usageErr(line);
    return EXIT.USAGE;
  }
  names.add(args.instance); // and with it every default account (`<instance>_agent`…)
  for (const id of args.decide.keys()) {
    if (!isKnownItemId(id)) {
      usageErr(`provision init: --decide ${id}: no such item`);
      for (const line of refusedRerunLines(argv, deps)) usageErr(line);
      return EXIT.USAGE;
    }
  }
  if (deps.world === undefined) {
    usageErr('provision init: no host to act on (this build was given no world)');
    return EXIT.USAGE;
  }
  let lock: LockHandle | null = null;
  // The run's journal, for the one catch that writes to it (Ctrl-C at a question).
  let journalOfRun: Journal | null = null;
  // The install converged and its stage was removed: what a Ctrl-C after that point may truthfully say.
  let converged = false;
  // endConverged has made its attempt at the rule (done or said): until then a converged run still
  // holds it — a stop signal during the kit question or the last screen withdraws it (beta9 review
  // of 5d5736d463 S2 #4/#5: the `converged` flag alone said "withdrawn" while it was not).
  let settledAtEnd = false;
  const phaseOfRun = (): 'running' | 'converged' | 'settled' => (!converged ? 'running' : settledAtEnd ? 'settled' : 'converged');
  // The host this run acts on, once its guards passed: the way out withdraws the guided install's
  // rule file there. Never before (review 5efca2cddb..1f2927897d #4): a run refused by the footgun
  // guards or by INIT_BASE's ancestry takes no lock and touches no file under a chain it refused.
  let worldOfRun: InitWorld | null = null;
  // How to run init again, once the run knows (its instance directory, and whether root's copy of
  // install.sh is kept there): what a failure that ends the run says last (failureExit).
  let rerunOfRun: (() => string) | null = null;
  // install.sh's stage whose hand-over mark this run took (handover.ts), or null: where a rule this
  // run deliberately leaves is said (INIT_RULE_KEPT_NAME); and the stop-signal withdrawal's disarm.
  let handoverDir: string | null = null;
  let disarmStop: () => void = () => {};
  const keepRule = (why: string): void => {
    if (handoverDir !== null && worldOfRun !== null) worldOfRun.io.markRuleKept(handoverDir, why, line => sinks.err(line));
  };
  try {
    const world = deps.world();
    // 1. The footgun guards, before any other work.
    const guards = footgunProblems(world);
    if (guards.length > 0) throw refuse('refused.start', ...guards.map(line => `provision init: ${line} — ${HANDOVER_HINT}`));

    // 2. INIT_BASE's ancestry, then the instance lock (dry run: a peek).
    const ancestry = judgeAncestors(`the guided install's state directory '${world.initBase}'`, join(world.initBase, args.instance), world.trustRoot, p => world.fs.lstat(p), world.root.uid, new Set());
    if (ancestry.length > 0) throw refuse('refused.trust', ...ancestry.map(line => `provision init: ${line}`));
    worldOfRun = world;
    // From here the way out withdraws the guided install's rule (withdrawAtTheEnd): take
    // install.sh's hand-over mark NOW, never before (handover.ts) — every earlier exit leaves it,
    // and install.sh undoes. Still in the stage: before leaving it.
    handoverDir = world.io.takeHandover(line => sinks.err(line));
    // …and from the same moment a stop signal (TERM, HUP, INT outside a question) withdraws the
    // rule before the process ends as that signal (stop_signals.ts, beta9 review5 S2): the default
    // disposition skipped this `finally`.
    disarmStop = armStopWithdrawal(world.signals ?? processStopSignals, () => withdrawAtTheEnd(worldOfRun, phaseOfRun(), args.questions, args.instance, sinks, lock, keepRule), () => world.prompter.asking?.() === true, (signal) => {
      // A TERM/HUP while a question waited is told as a Ctrl-C there is (C11 S4b F2); elsewhere the
      // run's own failure door, or the shell's line for a signal between steps, says it.
      if (signal === 'SIGINT' || world.prompter.asking?.() !== true) return;
      // the process ends before the question's `finally`: leave it as its Ctrl-C would (review #5)
      try {
        world.prompter.abandon?.();
      } catch {
        // the terminal may be gone (SIGHUP): the journal record and the lines still go
      }
      interrupted(journalOfRun, deps, converged, converged ? null : rerunOfRun, SIGNAL_CAUSES[signal]);
    });
    // The working directory is install.sh's stage, which a converging run REMOVES (cleanupAfterSuccess)
    // before its last screen: from then on process.cwd() throws and every child inherits a removed
    // directory (C10 S2/S3 F1 — the pinned read failed there, silently). The guards have judged it;
    // nothing after them is relative to it. Leave it for `/` now, once.
    world.io.leaveWorkingDirectory();
    const initDir = join(world.initBase, args.instance);
    // Until everything of it is in place, a run given a source is repeated WITH it (rerunCommand's sourceOwed).
    let sourceOwed = args.source !== null;
    const rerun = () => rerunCommand(args.instance, keptInstallOf(world, initDir), world.io.readRootFile(join(initDir, STAGE_DIR_NAME, INVOCATION_NAME)), sourceOwed);
    rerunOfRun = rerun;
    // `--abort` for an instance init never ran here: nothing to forget — and no lock file, no
    // directory is created to say so (review3 #6).
    if (args.abort && world.fs.lstat(initDir) === null) return abortRun(world, sinks, initDir);
    // No TTY without --yes IS a dry run (spec §1.2): no journal, no change compared or asked. ONE
    // write it does make, on its way out (withdrawAtTheEnd): when the guided install's own
    // fapolicyd rule file is there, it takes the instance lock without waiting and withdraws it.
    const dry = isDryRun(args, world.prompter.interactive);
    let lockState: LockState = { held: false };
    if (dry) {
      try {
        lockState = peekInstanceLock(args.instance, { base: world.initBase, io: world.lock, uid: world.root.uid, gid: world.root.gid });
      } catch (error) {
        throw lockFailure(error, args.instance) ?? error;
      }
      if (lockState.held) sinks.out(`provision init: instance '${args.instance}' is being changed by ${describeHolder(lockState.holder)} right now; this report may already be stale`);
    } else {
      try {
        lock = acquireInstanceLockSync(args.instance, 'ex', { base: world.initBase, io: world.lock, verb: 'init', uid: world.root.uid, gid: world.root.gid });
      } catch (error) {
        throw lockFailure(error, args.instance) ?? error;
      }
    }
    // `--abort` under the instance lock alone: the journal is not read (one init cannot read does
    // not stop the answers from being forgotten), nothing else is touched.
    if (args.abort) return abortRun(world, sinks, initDir);
    let journal: Journal | null = null;
    if (!dry) {
      try {
        journal = openJournal(initDir, world.io, { uid: world.root.uid, gid: world.root.gid, now: world.now });
        journalOfRun = journal;
      } catch (error) {
        if (error instanceof JournalFormatError) throw refuse('refused.journal', `provision init: the journal in ${initDir} is not one init wrote: ${error.message}`);
        throw error;
      }
    }

    if (!dry) sweepLeftovers(world, sinks);

    // 3. Inputs.
    let inputs = readInputs(world, args, names, initDir, journal, lockState);
    if (inputs.journalOpen.length > 0 && !args.resume) {
      const open = [...new Set(inputs.journalOpen.map(record => record.item))].join(', ');
      if (dry) sinks.out(`provision init: an earlier run did not finish (${open}); a real run needs --resume`);
      else throw refuse('refused.unfinished', `provision init: an earlier run did not finish: ${open} — re-run with --resume`);
    }

    // 4. Discovery and comparison. A statement about the host an earlier run was given
    // (answers_kept.ts STATED_ANSWERS) is an answer of this run too, unless --decide says otherwise;
    // one given NOW is recorded at once: it must outlive whatever stops this run later.
    const answers = answersOfRun(journal, inputs, args);
    const observe = () => observeHostWide(observedDraft(inputs.draft, answers), world);
    let computed = compute(world, inputs, observe(), answers);
    if (args.resume && journal !== null && journal.openUnfinished.length > 0) {
      const layout = computed.completion.layout;
      if (layout === null) throw refuse('refused.unfinished', 'provision init: --resume needs a declaration whose layout derives; fix the draft first');
      const ctx = actContext({ world, sinks, layout, facts: computed.facts, completion: computed.completion, inputs, journal, lock: lock as LockHandle, secrets: {}, answers, verified: null });
      const resumed = resumeOpen(journal.openUnfinished, ctx);
      for (const row of resumed.settled) sinks.out(`resume: [${row.phase}] ${row.item}: ${row.detail}`);
      // An idempotent action is not settled by resume but by the run below, which re-observes it and
      // acts again with its own begin: its old begin is closed now, or it would stay open forever.
      for (const item of resumed.rerun) {
        if (!resumed.settled.some(row => row.item === item)) {
          journal.append(item, 'skipped', { resumed: true, reason: 'closed by --resume: this run re-observes it and acts again' });
        }
        sinks.out(`resume: ${item} is re-run below`);
      }
      for (const row of resumed.decisions) await settleChangedFile(world, sinks, ctx, row);
      inputs = { ...inputs, history: journal.records() }; // what the resume just closed counts below
      computed = compute(world, inputs, observe(), answers);
    }
    const problems = unknownAnswers(computed.items, answers);
    if (problems.length > 0) throw new Refusal('refused.answer', EXIT.USAGE, problems.map(line => `provision init: ${line}`));

    // The answers an earlier run that did not converge was given (answers_pending.ts): used where
    // the question is exactly the same, by the census as by the run.
    const interactive = world.prompter.interactive && !args.dryRun;
    const { identity, pending } = pendingOfRun(world, sinks, inputs, interactive);

    if (args.questions) return await listQuestions(world, sinks, inputs, computed, answers, observe, pending.answers);

    // 5. The report; the decisions; the confirmation; the secrets.
    // ONE instant per run (C10 S1 F3, S3 #5): every answer this run keeps is stamped with it, so a
    // later run and --abort tell runs apart — never one timestamp per answer, which made one failed
    // run read as three to five.
    const runAt = world.now().toISOString();
    const now = () => runAt;
    const collector = newCollector();
    const prompter = keptPrompter(world.prompter, pending.answers, collector, sinks.out, now);
    const unasked: Unasked = { needsAction: new Set(), auto: new Map() };
    // The decisions an earlier run's kept answer settles are settled BEFORE the report (C10 S3 #5:
    // the report listed them under "needs your decision" and its summary said "you decide", the
    // line before "kept from the run of …" answered them): the report shows what will happen.
    if (interactive) computed = await settleKept(world, inputs, computed, answers, prompter, pending.answers);
    const reported = onceMariadbRuns(world, inputs, computed, answers);
    printReport(sinks, reported, answers, world.prompter.interactive);
    // What the report's list 4 SHOWED (each needs-action item with its commands): a prerequisite
    // stop points at it, and prints what an answer brought after it (C11 review #1).
    // By WHAT was shown, not only the id: an answer can change an item it brings back under the same
    // id (host.web_version: "the apache version could not be read" → "nginx 1.12.2 is below 1.14").
    const shownAction = new Set(world.prompter.interactive ? reported.filter(item => item.list === 'decision' && classifyDecision(item).kind === 'needs_action').map(shownAs) : []);
    if (interactive) {
      const before = new Map(answers);
      computed = await askDecisions(world, inputs, computed, answers, observe, unasked, prompter);
      for (const [id, option] of unasked.auto) {
        // The label of the option as the final list shows it (a recompute may have reworded it).
        const row = computed.items.find((candidate) => candidate.id === id);
        const label = row?.options?.find((candidate) => candidate.id === option)?.label ?? option;
        sinks.out(`${row?.title ?? id}: auto: the only option — ${label}`);
      }
      reprintWithAnswers(sinks, computed.items, answers, before, unasked, pending.answers);
    }
    const resolution = resolve(computed.items, answers);
    const somethingToDo = resolution.acts.length > 0 || resolution.open.some(item => !item.optional);
    if (args.dryRun || (!interactive && !args.yes)) {
      if (!args.dryRun) sinks.out('not a terminal: re-run with --yes (and --decide …) to act');
      return somethingToDo ? EXIT.DRIFT : EXIT.OK;
    }
    const nonOptionalDropped = resolution.dropped.filter(item => !item.optional);
    if (nonOptionalDropped.length > 0) {
      throw refuse(
        'refused.skipped',
        `provision init: skipping leaves required items undone: ${titles(nonOptionalDropped)}`,
      );
    }
    const blockingOpen = resolution.open.filter(item => item.blocking);
    // The decisions init can do nothing about (needs_action: answered manual WITHOUT asking). A
    // blocking one stops the run BEFORE anything is done, exactly as an unanswered blocking decision
    // does: the operator typed nothing, so an unsupported OS or a missing vhost must not let the
    // independent changes run (only an explicit `manual` — typed or --decide — lets them, the
    // pre-P2 rule, heldBackByManual). A non-blocking one is listed at the end of the run.
    const needsAction = needsActionOf(resolution, unasked);
    const blockingAction = needsAction.filter(item => item.blocking && !item.optional);
    if (blockingOpen.length > 0 || blockingAction.length > 0) {
      // What the next run REALLY asks (C10 S1 F2, S4 F2; C11 S3#3): the census on the host once the
      // prerequisite is done — the decisions, the confirmation, the values — never a kept answer.
      // Only for a terminal prerequisite stop: without one the open decisions are still open.
      const next = interactive && blockingAction.length > 0 ? await forecastNextRun(world, inputs, computed, answers, observe, pending.answers) : null;
      stopBeforeAnything(sinks, { blockingOpen, blockingAction, needsAction, next, asked: interactive, shownAction }, rerun());
    }
    // A blocking item answered `manual` holds back what runs after it, exactly as an open decision does.
    const heldBack = heldBackByManual(resolution.acts, resolution.manual, computed.items);
    let runnable = independent(resolution.acts, resolution.open, computed.items).filter(item => !heldBack.includes(item));
    if (interactive && runnable.length > 0) {
      const confirmed = await confirmChanges(prompter, runnable, { pending: pending.answers, say: sinks.out });
      if (!confirmed) throw refuse('refused.declined', 'provision init: declined by the operator; nothing was done');
      confirmedNow(collector, pending.answers, runnable, now());
    }
    // The secrets, typed before the first begin (spec §1.2): no TTY makes each a decision.
    const { secrets, open: secretOpen, refused } = await typeSecrets(world, sinks, runnable, computed, args.instance, interactive, prompter);
    // Kept before the first change: whatever stops this run from here, the next one is not asked again.
    if (interactive) keepPending(world, journal, identity, pending, collector, refused);
    // The sealed package shows its passphrase once on the terminal: without one it is not written
    // (the loose-file pairing instructions stay in its commands).
    if (!interactive) {
      for (const item of runnable.filter(row => row.action?.kind === 'pair_package')) {
        secretOpen.push(Object.freeze({ ...item, list: 'decision', title: `${item.title}: needs a terminal (the passphrase is shown once)`,
          commands: computed.completion.layout === null ? [...item.commands] : twoMachineInstructions(computed.completion.layout, inputs.args.pairName, null, siteOrigin(computed.completion.layout, computed.completion.vhost)),
        }) as Item);
      }
    }
    const stillOpen = [...resolution.open, ...secretOpen];
    runnable = independent(runnable.filter(item => !secretOpen.some(open => open.id === item.id)), stillOpen, computed.items);
    const notReached = secretOpen.length === 0 ? heldBack : heldBack.filter(item => !secretOpen.some(open => open.id === item.id));

    // 6-7. Act, B4, B5. The draft's blocks are remembered only now, once the plan was shown and
    // confirmed: a declined or refused run with another --draft leaves what the journal remembers.
    rememberDraft(journal, inputs);
    rememberAnswers(journal, inputs, computed.items, answers);
    const layout = computed.completion.layout;
    let report: ActReport = { ok: true, exit: 0, outcomes: [], undoIfAbandoned: [] };
    if (runnable.length > 0) {
      if (layout === null || journal === null || lock === null) throw refuse('refused.layout', 'provision init: there is something to do but no layout derives from the draft');
      report = await act({ world, sinks, layout, facts: computed.facts, completion: computed.completion, inputs, journal, lock, secrets, answers, verified: null }, runnable);
      for (const outcome of report.outcomes) {
        const line = `[${outcome.status}] ${outcome.item}: ${outcome.detail}`;
        if (outcome.status === 'failed' || outcome.status === 'refused' || outcome.status === 'rolled_back') sinks.err(line);
        else sinks.out(line);
        if ((outcome.said?.length ?? 0) > 0) {
          sinks.err('    the web server\'s configuration test said:');
          for (const said of outcome.said ?? []) sinks.err(`      ${said}`);
        }
      }
    }

    sourceOwed = sourceOwed && !sourceTaken(computed.items, report);
    // 8. Still to do; cleanup.
    const still = [
      ...resolution.manual
        .filter((item) => !unasked.needsAction.has(item.id))
        .flatMap((item) => [
          `${item.title} (yours to do by hand)`,
          ...item.commands.map((command) => `  $ ${command}`),
        ]),
      ...stillOpen.map(
        (item) => `${item.title} (${item.optional ? 'optional' : 'needs your decision'})`,
      ),
      ...notReached.map(
        (item) =>
          `${item.title} (not done: it waits for ${titles(manualPrerequisites(item, resolution.manual, computed.items))})`,
      ),
    ];
    if (still.length > 0) {
      sinks.out('still to do:');
      for (const line of still) sinks.out(`  ${line}`);
    }
    printUndo(sinks, report.ok ? [] : report.undoIfAbandoned, report.ok ? [] : uninstallCommands(world, layout, initDir));
    // The non-blocking needs_action decisions (a blocking one refused above): last, with their facts
    // and commands, and how to run init again once they are done (the kept copy is looked for NOW:
    // this run's keep_ref may just have written it).
    // The host as this run left it, read again whole (the declaration it wrote, the journal it kept).
    // A host that cannot be read again (C11 S1#1: the web server's configuration broken in a file
    // init does not manage — `apache2ctl -S` fails) never replaces this screen with a FAILED line
    // blaming the reading: the outcomes above say what failed, and what needs action is as judged
    // before the run, said so.
    let unread: string | null = null;
    const stillNeeded = needsActionAfter(needsAction, report.outcomes.some(outcome => outcome.status === 'done'), () => {
      try {
        return compute(world, readInputs(world, args, names, initDir, journal, lockState), observe(), answers).items;
      } catch (error) {
        unread = (error instanceof Error ? error.message : String(error)).split('\n', 1)[0] ?? '';
        return needsAction;
      }
    });
    if (unread !== null) sinks.out(`provision init: this server could not be read again after the changes (${sanitizeLine(unread)}): what needs your action is listed as it was judged before them`);
    // ONE list of what only the operator can do (C11 S1#5): the needs-action decisions, and the
    // remedy of a step that failed for a reason of theirs (MariaDB not running: it was only in the
    // [failed] line).
    const closing = [...stillNeeded, ...report.outcomes.flatMap(outcome => (outcome.yours === undefined ? [] : [failureNeed(outcome.item, outcome.yours)]))];
    if (closing.length > 0) for (const line of renderNeedsAction(closing, rerun())) sinks.out(line);
    const requiredOpen = stillOpen.filter(item => !item.optional);
    const requiredNotReached = notReached.filter(item => !item.optional);
    // EVERY stop gives the command that runs init again (C10 S3 F3: a failed run that changed
    // nothing and needs nothing by hand — MariaDB stopped at the database question — printed none).
    // The needs-action list above already ends with it: once, never twice.
    const stops = !report.ok || requiredOpen.length > 0 || requiredNotReached.length > 0;
    if (stops && closing.length === 0) sinks.out(`then re-run: ${sanitizeLine(rerun())}`);
    if (!report.ok) return report.exit;
    if (requiredOpen.length > 0) {
      // An id is named only where a script needs it: the --decide hint of each open decision.
      for (const item of requiredOpen.filter((row) => (row.options?.length ?? 0) > 0))
        for (const line of [`  ${item.title} — ${decideHint(item)}`, `    ${helpLine(item.id)}`]) sinks.err(line);
      sinks.err(`provision init: REFUSED — still open: ${titles(requiredOpen)}`);
      sinks.err(refusalHelp('refused.open'));
      return EXIT.REFUSED;
    }
    if (requiredNotReached.length > 0) {
      const first = [...new Set(requiredNotReached.flatMap(item => manualPrerequisites(item, resolution.manual, computed.items)))];
      sinks.err(
        `provision init: REFUSED — not done: ${titles(requiredNotReached)}; ` +
          `they wait for ${titles(first)}, which you chose to do by hand: do it (the commands are above), then run init again`,
      );
      sinks.err(refusalHelp('refused.waiting'));
      return EXIT.REFUSED;
    }
    if (journal !== null) {
      cleanupAfterSuccess({ initDir, io: world.io, lstat: path => world.fs.lstat(path) });
      // Converged: an earlier run's answers have served (answers_pending.ts). Never kept past this point.
      forgetPending(pendingIo(world), initDir);
    }
    // The install converged and the stage is gone. From here the installer's own fapolicyd rule
    // file (install.sh's, for the staged Bun: every file) names a directory that no longer
    // exists, and it is withdrawn HOWEVER the run ends (review febefad040 F4: it was the last
    // statement of the happy path — Ctrl-C at the kit question, which exits 130, or a throw from
    // the last screen left it loaded). Still last on the happy path: this process is that Bun.
    converged = true;
    await endConverged(world, args, sinks, async () => {
      await offerKitRemoval(world, args, sinks, journal);
      sinks.out(`provision init: instance '${args.instance}' ${runnable.length === 0 ? 'is right; nothing was changed' : 'converged'}`);
      // 9. The last screen: the end is proved from outside.
      printFinalScreen(world, sinks, computed, inputs.args, report, secrets, rerun(), inputs.history);
    }, () => { settledAtEnd = true; });
    return EXIT.OK;
  } catch (error) {
    return failureExit(error, deps, journalOfRun, converged, converged ? null : rerunOfRun, () => refusedRerunLines(argv, deps));
  } finally {
    // C8 campaign (S4 F2/F7): the guided install's own rule file (install.sh's, for the staged Bun;
    // rewritten by bun.install for the Bun it installs) is for THIS run — it goes however a run
    // that holds the lock ends: refused, failed, stopped by Ctrl-C. A converged run withdrew it
    // already (endConverged). LAST: this process may be that Bun. A run without the lock (a dry
    // run) withdraws it too when the file is there, taking the lock for that alone and without
    // waiting; it leaves it only when another run holds the instance (that run may be using it).
    // The census (--questions) never touches it: install.sh puts it back as it was (questions_undo).
    disarmStop();
    withdrawAtTheEnd(worldOfRun, phaseOfRun(), args.questions, args.instance, sinks, lock, keepRule);
    lock?.release();
  }
}

/** The doors of answers_pending.ts on the run's world. */
function pendingIo(world: InitWorld): PendingIo {
  return {
    readRootFile: path => world.io.readRootFile(path),
    writeBytesAtomic: (path, bytes, mode, uid, gid) => world.io.writeBytesAtomic(path, bytes, mode, uid, gid),
    readSha: path => (world.fs.lstat(path)?.type === 'file' ? world.io.readOperatorFile(path).sha : null),
    removeOperatorFile: (path, sha) => world.io.removeOperatorFile(path, sha),
  };
}

/**
 * The answers this run was given, kept for the next run until the instance converges (root 0600,
 * the journal's row). Values a refused conversation typed are not kept: the next run would refuse
 * them again.
 */
function keepPending(world: InitWorld, journal: Journal | null, identity: string, pending: PendingRead, collector: PendingCollector, refused: boolean | undefined): void {
  if (journal === null) return; // a run that writes nothing keeps nothing
  const initDir = dirname(journal.path);
  if (refused === true) {
    for (const label of collector.values.keys()) collector.dropped.add(label);
    collector.values.clear();
  }
  const kept = pendingOf(identity, pending.answers, collector);
  if (kept.decisions.length + kept.values.length + kept.confirmed.length === 0 && pending.answers === null) return;
  writePending(pendingIo(world), initDir, kept, { uid: world.root.uid, gid: world.root.gid, mode: MODES.journal.mode });
}

/**
 * No TTY without --yes IS a dry run (spec §1.2): no journal, nothing compared is changed. Its one
 * write is the way out's (withdrawAtTheEnd): the guided install's own fapolicyd rule file, when
 * there, is withdrawn under the instance lock taken for that alone (`<INIT_BASE>/<instance>/init.lock`,
 * created with its directories on a fresh host) — under install.sh that file was written for this
 * very run, so the host ends as it was before install.sh, but for the lock file.
 * `--abort` changes nothing on the host but what init itself keeps: it takes the lock, terminal or not.
 */
function isDryRun(args: InitArgs, interactive: boolean): boolean {
  if (args.abort) return false;
  return args.dryRun || (!interactive && !args.yes);
}

/**
 * The answers an earlier run that did not converge kept (answers_pending.ts), for the site this
 * run is for; what is said about them is said where they can be used (a terminal, the census).
 */
function pendingOfRun(world: InitWorld, sinks: Sinks, inputs: Inputs, interactive: boolean): { readonly identity: string; readonly pending: PendingRead } {
  const identity = pendingIdentity(inputs.args.instance, inputs.draft.site?.domain ?? null);
  const pending = readPending(world.io, inputs.initDir, identity);
  if (pending.said !== null && (interactive || inputs.args.questions)) sinks.out(pending.said);
  return { identity, pending };
}

/**
 * `--abort`: forgets the answers a run that did not converge kept (answers_pending.ts) and says
 * exactly that — the file it removed and the runs whose answers they were. It removes nothing else;
 * what the bootstrap that started it withdraws as the run ends (its own fapolicyd rule file) is
 * said by that step itself (review3 #6: "nothing on this server was changed" was not true).
 */
function abortRun(world: InitWorld, sinks: Sinks, initDir: string): number {
  const path = pendingPath(initDir);
  const text = world.fs.lstat(path)?.type === 'file' ? world.io.readRootFile(path) : null;
  const times = text === null ? null : pendingRunTimes(text);
  if (!forgetPending(pendingIo(world), initDir)) {
    sinks.out('provision init: --abort: no answers were kept from an earlier run — nothing to forget, nothing removed');
    return EXIT.OK;
  }
  const whose =
    times === null
      ? 'a file of kept answers init could not read'
      : times.length === 0
        ? 'the kept answers (the file held none)'
        : `the answers kept from ${runsPhrase(times)}`;
  sinks.out(`provision init: --abort forgot ${whose} (removed ${path}): the next run asks every question again. --abort removed nothing else`);
  return EXIT.OK;
}

/**
 * The plan as the operator is told it while MariaDB is missing (host.mariadb: not installed, not
 * running): the prerequisite itself, then every other item judged on the host as the shown command
 * leaves it (asIfMariadbInstalled — what the census lists, and what the next run finds). Never a
 * question derived from the socket a stopped MariaDB has not made yet (C10 S4 F2: "how v1 reaches
 * MariaDB … Over TCP (recommended)" and its SELinux boolean, asked by no later run). Only what is
 * SAID: the run itself stops at the prerequisite and acts on nothing of this.
 */
function onceMariadbRuns(world: InitWorld, inputs: Inputs, computed: Computed, answers: ReadonlyMap<string, string>): readonly ComparedItem[] {
  const missing = computed.items.filter(isMissingMariadb);
  if (missing.length === 0) return computed.items;
  const provided = compute(world, inputs, asIfMariadbInstalled(computed.facts, computed.facts.os.family === 'el'), new Map(answers));
  return [...missing, ...provided.items.filter(item => item.id !== MARIADB_ITEM)];
}

/**
 * The open decisions an earlier run's kept answer settles (keptDecision: the same plan, an acting
 * option), answered through the kept prompter — which says each on its "kept from the run of" line
 * and collects it — and the plan recomputed with them, until none is left (a recompute may bring
 * one more). Never one `--decide` already answered.
 */
async function settleKept(world: InitWorld, inputs: Inputs, computed: Computed, answers: Map<string, string>, prompter: Prompter, kept: PendingAnswers | null): Promise<Computed> {
  let current = computed;
  for (;;) {
    const next = current.items.find(item => item.list === 'decision' && !answers.has(item.id) && keptDecision(kept, item) !== null);
    if (next === undefined) return current;
    const option = await prompter.choose(next);
    if (option === null) return current;
    answers.set(next.id, option);
    current = compute(world, inputs, current.facts, answers);
  }
}

/**
 * After answering: the summary with the answers, ONCE — never the whole report again (C10 S3 #5:
 * 546 lines, the report twice; each fact once). Only when the operator ANSWERED something now:
 * the needs-action items init settles by itself and the kept answers (said on their own lines,
 * before the report) are not.
 */
function reprintWithAnswers(sinks: Sinks, items: readonly Item[], answers: ReadonlyMap<string, string>, before: ReadonlyMap<string, string>, unasked: Unasked, keptAnswers: PendingAnswers | null): void {
  // An answer KEPT from an earlier run was not given now (C9 S4 F7: the report printed twice when
  // every answer was kept): it was said on its own "kept from the run of" line already.
  const keptNow = (id: string) => {
    const item = items.find(row => row.id === id);
    return item !== undefined && keptDecision(keptAnswers, item)?.option === answers.get(id);
  };
  const given = [...answers.keys()].filter(id => !before.has(id) && !unasked.needsAction.has(id) && !keptNow(id));
  if (given.length === 0) return;
  sinks.out(`provision init: with your answers: ${leftLine(items, true, answers, notDoneThisRun(items, answers))}`);
}

interface StopFacts {
  readonly blockingOpen: readonly Item[];
  readonly blockingAction: readonly Item[];
  readonly needsAction: readonly Item[];
  /**
   * What the next run asks once the prerequisites are done (nextRunQuestions: the census), or why it
   * is not known; null when not forecast (C9 S4 F7: the vhost question was left out; C11 S3#3: the
   * confirmation and the database names were).
   */
  readonly next: { readonly questions: readonly string[] } | { readonly unknown: string } | null;
  /** What the printed report's list 4 showed, each item as `shownAs` (C11 review #1). */
  readonly shownAction: ReadonlySet<string>;
  /** A terminal run: the open decisions were left unasked by the stop, never declined. */
  readonly asked: boolean;
}

/**
 * The run stops BEFORE anything is done (C8 campaign S2 F2): a prerequisite only the operator can
 * provide (blockingAction), or a decision left open (blockingOpen). On a prerequisite stop:
 *   - only the prerequisites are shown under "needs your action": an optional item may name an
 *     account this install has not created yet (S2 F1: setfacl for the agent before it existed);
 *   - a decision the stop left UNASKED is what comes next ("once these are done, init asks"),
 *     never "these need your decision" — nothing was asked, and no --decide is needed.
 * The re-run line is the run's own command (rerunCommand).
 */
function stopBeforeAnything(sinks: Sinks, stop: StopFacts, rerun: string): never {
  const prerequisite = stop.blockingAction.length > 0;
  // A prerequisite stop: the report's "needs your action" (list 4), printed just above, shows each
  // with its commands — said once (C11 S2#5: the items twice, the command twice). One an ANSWER
  // brought (the recompute after host.web=nginx adds host.web_version) was never in that report:
  // it is printed here, with its commands (C11 review #1). The refusal gives the re-run once.
  if (!prerequisite) for (const line of renderNeedsAction(stop.needsAction, rerun)) sinks.out(line);
  else for (const line of renderNeedsAction(stop.blockingAction.filter(item => !stop.shownAction.has(shownAs(item))), null)) sinks.out(line);
  // A prerequisite stop is about an ACTION: its help entry is refused.action, never the decision's (C9 S4 F7).
  throw prerequisite ? refuse('refused.action', ...prerequisiteStopLines(stop, rerun)) : refuse('refused.decision', ...openDecisionLines(stop.blockingOpen, rerun));
}

/** An item as the report shows it to the operator: its id, title, facts and commands. */
function shownAs(item: Item): string {
  return JSON.stringify([item.id, item.title, item.facts, item.commands]);
}

/** The prerequisite stop's own words after the titles: the doc quotes them (operator_doc gate reads THIS constant). */
export const PREREQUISITE_STOP_TAIL = 'do them (their commands are above, under "needs your action"), then run init again:';

/** The refusal of a prerequisite stop: on a terminal the open decisions come NEXT (unasked), without one they are still open. */
function prerequisiteStopLines(stop: StopFacts, rerun: string): string[] {
  return [
    ...openDecisionLines(stop.asked ? [] : stop.blockingOpen, rerun),
    ...forecastLines(stop.next),
    `provision init: these need your action before anything is done: ${titles(stop.blockingAction)} — ${PREREQUISITE_STOP_TAIL}`,
    `then re-run: ${rerun}`,
  ];
}

/** The forecast's line: the next run's questions in order, or why they are not known. */
function forecastLines(next: StopFacts['next']): string[] {
  if (next === null) return [];
  if ('unknown' in next) return [`provision init: what the next run asks could not be listed (${next.unknown}): --questions lists it once these are done`];
  if (next.questions.length === 0) return ['provision init: once these are done, init asks nothing more'];
  return [`provision init: once these are done, init asks about: ${next.questions.join('; ')}`];
}

/** nextRunQuestions, or why it could not be listed (one line: a door that threw). */
async function forecastNextRun(world: InitWorld, inputs: Inputs, computed: Computed, answers: ReadonlyMap<string, string>, observe: () => HostFacts, pending: PendingAnswers | null): Promise<NonNullable<StopFacts['next']>> {
  try {
    return { questions: await nextRunQuestions(world, inputs, computed, answers, observe, pending) };
  } catch (error) {
    return { unknown: ((error instanceof Error ? error.message : String(error)).split('\n', 1)[0] ?? '') };
  }
}

/**
 * Decisions left open (without a terminal: --yes resolves none). The report kept each in list 3
 * with its --decide; the refusal names what is still the operator's to do by hand and how to run
 * init again, as the report's own line does.
 */
function openDecisionLines(open: readonly Item[], rerun: string): string[] {
  if (open.length === 0) return [];
  const manualOnlyOpen = open.filter(item => classifyDecision(item).kind === 'needs_action');
  return [
    `provision init: these need your decision before anything is done: ${titles(open)}`,
    // The one place a refusal names an id: how each is answered without a terminal.
    ...open.flatMap(item => [`  ${item.title} — ${decideHint(item)}`, ...item.commands.map(command => `  $ ${command}`), `    ${helpLine(item.id)}`]),
    ...(manualOnlyOpen.length > 0 ? [`provision init: init cannot do this for you (${titles(manualOnlyOpen)}): do it by hand (the commands above), then: ${rerun}`] : []),
  ];
}

/**
 * The needs-action items as they stand at the END of a run that changed the host (C8 campaign S2
 * F1): judged again on the host as it is now — an item may hang on what this run created (the
 * agent's account: the setfacl lines name it, and the kernel can be asked as it only now). One
 * that is right now is gone; the rest carry what is true after the run. A run that changed nothing
 * shows them as judged. A run that FAILED after changing something is judged again too (C9 S3 F5:
 * it created the agent's account, failed later, and still said the account did not exist yet).
 */
/**
 * THE needs-your-action decisions of a resolution: settled `manual` without asking (decision_class
 * needs_action). ONE source for the run's closing list and the census (`--questions`).
 */
function needsActionOf(resolution: Pick<ReturnType<typeof resolve>, 'manual'>, unasked: Pick<Unasked, 'needsAction'>): Item[] {
  return resolution.manual.filter(item => unasked.needsAction.has(item.id));
}

/** A failed step's operator remedy (act.ts OperatorAction) as an entry of the needs-your-action list. */
function failureNeed(id: string, yours: OperatorAction): Item {
  return Object.freeze({ id, list: 'decision' as const, area: id.split('.')[0] as Item['area'], title: yours.title, facts: [], commands: [...yours.commands], after: [], blocking: false, optional: false, operatorFile: false, hostWide: false });
}

function needsActionAfter(needsAction: readonly Item[], changed: boolean, rejudge: () => readonly Item[]): readonly Item[] {
  if (needsAction.length === 0 || !changed) return needsAction;
  const ids = new Set(needsAction.map(item => item.id));
  return rejudge().filter(item => ids.has(item.id) && item.list === 'decision');
}

/**
 * The first lines of that list once this run installed the agent and its declaration (owner ruling
 * 2026-12-24): `provision uninstall`, which takes away what the lines below it do not — services, files,
 * PHP pool, virtual host lines, accounts. Root's own install.sh runs it; before init kept one, `--keep`
 * makes it from the installed tree, after the same walk. None while either is missing: nothing was provisioned.
 */
function uninstallCommands(world: InitWorld, layout: AgentLayout | null, initDir: string): string[] {
  const isFile = (path: string): boolean => world.fs.lstat(path)?.type === 'file';
  if (layout === null || !isFile(layout.declarationPath)) return [];
  const uninstall = keptVerbCommand(world.initBase, layout.instance, KEPT_UNINSTALL_VERB);
  if (isFile(join(initDir, KEPT_DIR_NAME, KEPT_INSTALL_NAME))) return [uninstall];
  const installed = `${layout.agentDir}/deploy/install.sh`;
  return isFile(installed) ? [`sh ${installed} ${layout.instance} --keep`, uninstall] : [];
}

/**
 * What a failed run left changed, and how to take it back — ONLY for an operator who abandons the
 * install (C8 S4 F3). Never "still to do": a re-run keeps these changes and goes on from them.
 */
function printUndo(sinks: Sinks, own: readonly string[], uninstall: readonly string[]): void {
  const undo = [...uninstall, ...own];
  if (undo.length === 0) return;
  sinks.out('to undo what this run changed — ONLY if you abandon the install (a re-run keeps these changes and goes on; do not run them to finish):');
  for (const line of undo) sinks.out(`  $ ${line}`);
  if (uninstall.length > 0) sinks.out('  uninstall lists what it removes and asks first: the services, the files, the virtual host lines and the accounts. A userdel or groupdel below it then finds nothing to remove');
}

/**
 * The guided install's rule file, withdrawn as a run that did not converge ends (runInit's
 * `finally`). A run holding the instance lock withdraws it. A dry run without it (C8 S4 F2:
 * install.sh wrote the file for THIS Bun and it stayed loaded) takes the lock for that alone,
 * without waiting, and only when the file is there: a run that holds the lock may be running by
 * it, and then it is left to that run.
 * The census (`--questions`) is the exception: it changes NOTHING on the host — no withdrawal,
 * and so no lock (taking it creates `<INIT_BASE>/<instance>/init.lock`, and on a fresh host the
 * directories above it; C9 follow-up: install.sh, which now removes only what it made, left them).
 * The file is not the census's to undo: started by install.sh (the only start the footgun guards
 * admit), install.sh put it there for this run and puts it back as it was however the run ends
 * (questions_undo); a file a dead run left is the next real run's.
 */
function withdrawAtTheEnd(world: InitWorld | null, phase: 'running' | 'converged' | 'settled', census: boolean, instance: string, sinks: Sinks, lock: LockHandle | null, keep: (why: string) => void = () => {}): void {
  if (world === null || phase === 'settled') return; // no host known yet, or endConverged made its attempt (done or said)
  // Converged (the stage is gone, the lock held), endConverged not there yet: a stop signal during
  // the kit question or the last screen. The rule goes by its ACTUAL state — the file there and
  // ours (removeInstallerFapolicydRules) — never by what the flag assumed.
  if (phase === 'converged') {
    withdrawInstallerRulesOnTheWayOut(world, instance, sinks, true);
    return;
  }
  if (census) return; // --questions writes nothing: install.sh restores the file (questions_undo)
  if (lock !== null) {
    withdrawInstallerRulesOnTheWayOut(world, instance, sinks, false);
    return;
  }
  if (world.fs.lstat(fapolicydRulesPath(initFapolicydRulesName(instance))) === null) return;
  let taken: LockHandle;
  try {
    taken = acquireInstanceLockSync(instance, 'ex', { base: world.initBase, io: world.lock, verb: 'init', uid: world.root.uid, gid: world.root.gid, waitMs: 0 });
  } catch {
    // Another run holds the instance: the file may be what it runs by. Kept DELIBERATELY — said to
    // install.sh in its stage (INIT_RULE_KEPT_NAME), never left for it to infer. The stage STAYS:
    // install.sh reads the verdict there after init returns. Only a run that holds the lock and
    // converged removes it (cleanupAfterSuccess) — never one that reaches here (no lock held).
    // Gate: init_run.test.ts "the kept verdict outlives the run".
    keep(`another run of init holds the instance '${instance}': its rule file may be what that run runs by`);
    return;
  }
  try {
    withdrawInstallerRulesOnTheWayOut(world, instance, sinks, false);
  } finally {
    taken.release();
  }
}
