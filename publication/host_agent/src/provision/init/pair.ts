/**
 * B5 — PAIR THE NEW AGENT WITH THE WORK SYSTEM ON THIS MACHINE, OR SAY HOW (spec §6, D5).
 *
 * One machine: a running Dédalo work engine (`dedalo-ts` / `dedalo-ts@<site>`) is found among
 * the discovered units, and the work system's OWN pairing command
 * (scripts/publication_host_pair.ts — the only way in, spec §2.1) is run AS THE ENGINE USER
 * through initExec().pairAsEngine: `setsid --wait runuser -u <user> -- <bun> --no-install
 * <checkout>/scripts/publication_host_pair.ts add|replace <name> --fragment <f> --token-stdin`.
 * The token reaches the child's STDIN ONLY (exec.ts refuses it anywhere else); `setsid` leaves
 * the child without a controlling terminal; `runuser` writes no sudo log; the environment is
 * the unit's `DEDALO_*` entries plus PATH, HOME, LC_ALL — never NODE_ENV, never the unit's
 * EnvironmentFile (init never reads the engine's env file).
 *
 * Two machines (a tls listener): `pair.package` seals the engine fragment, the token and the
 * engine bundle into ONE file under a one-time passphrase (pairing_package.ts), shown once on the
 * terminal; the work host opens it with `dedalo:pair-publication-host add <name> --package`.
 * `--no-pair` or no work unit on a socket listener: nothing is run; twoMachineInstructions
 * prints the guide's step 6/8 commands with this instance's paths (the loose-file path, D5).
 *
 * WHAT THIS MODULE DECIDES, and what it leaves to the orchestrator: `pairPlan` (pure) turns the
 * facts into one of five shapes and `pairItem` (pure) into the §4.1 Item the report shows;
 * `pairOneMachine` (I/O through the injected exec) runs the dry run, then the real pairing,
 * and classifies the child's exit (spec §6 B5 step 5). Choosing among several units, the
 * EnvironmentFile decision and the replace/twin decisions are the operator's, asked by the
 * orchestrator with the options returned here.
 *
 * ZERO-DEPENDENCY-COMPATIBLE: the I/O is injected (PairPorts), and every import is
 * exec_contract.ts, layout.ts or the init contract — draft.ts (pure) imports `unitOptionId`
 * from here, so this file must stay importable by a zero-dep module.
 *
 * OUTPUT LAW: every child line passes `ports.sanitize` (report.ts sanitizeLine in production)
 * and any occurrence of the token is replaced before a line is returned — the token, read here
 * as root from the credential file, never leaves this module.
 */

import { dirname, join } from 'node:path';
import { AUDIT_ACTION_ORIGIN } from '../../audit_actions';
import type { InitExec } from '../exec_contract';
import { PAIR_NAME_PATTERN } from '../exec_contract';
import { executeRuleRuntime } from '../fapolicyd_instance';
import type { FapolicydRules, RootOnlyRuntime } from '../fapolicyd_rules';
import { FAPOLICYD_RULE_DIR, fapolicydRulesPath, RECOMMENDED_RUNTIME_ROOT, runtimeRefusedAdvice } from '../fapolicyd_rules';
import type { AgentLayout } from '../layout';
import { ABSOLUTE_PATH_PATTERN, dedicatedEngineGroup } from '../layout';
import { INIT_BASE } from '../lock';
import { newPassphrase, PairingPackageRefused, sealPairingPackage } from '../pairing_package';
import { FINGERPRINT_PENDING } from '../render/engine_fragment';
import { checkedItem } from './item_rules';
import { BY_HAND_ONLY, whyOf } from './item_text';
import type { BackwardRead, GroupRow, HostFacts, InitArgs, InitIo, Item, ItemOption, PairInvocation, PasswdRow, WorkUnit } from './types';
import { AUDIT_SCAN_BUDGET_BYTES, DRAFT_WORK_UNIT, scanBoundWords } from './types';

/** The work engine's units (spec §6 B5 step 1). */
export const WORK_UNIT_PATTERN = /^dedalo-ts(@[A-Za-z0-9_.-]{1,64})?$/;
/** PATH of the pairing child (spec §6 B5 step 2). */
export const PAIR_CHILD_PATH = '/usr/local/bin:/usr/bin:/bin';
/** The unit Environment= keys that may reach the child (exec.ts PAIR_ENV_KEY, DEDALO_* half). */
const DEDALO_ENV_KEY = /^DEDALO_[A-Z0-9_]+$/;
/** The work system's pairing command, as run from its checkout (package.json script). */
export const PAIR_SCRIPT_NAME = 'dedalo:pair-publication-host';

/** The file the pairing makes the work system's Bun open first (what PAIR_SCRIPT_NAME runs). */
export const WORK_PAIR_SOURCE = 'scripts/publication_host_pair.ts';

/** The fapolicyd rule file's name for a work account (compare.ts host.fapolicyd_work): `work-<account>`. */
export function workRulesName(user: string): string {
  return `work-${user.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`.slice(0, 64);
}

/**
 * May a fapolicyd execute rule name the directory of this unit's Bun? THE ONE DOOR
 * (fapolicyd_instance.ts executeRuleRuntime, RCY-123): root's alone all the way up (observe.ts
 * bunLevelsOf) AND holding the Bun alone (observe.ts bunDirNamesOf; not listed = refused).
 */
function workRuntime(unit: Pick<WorkUnit, 'bun' | 'bunLevels' | 'bunDirNames'>): ReturnType<typeof executeRuleRuntime> {
  const dir = dirname(unit.bun);
  return executeRuleRuntime(unit.bun, path => unit.bunLevels?.get(path) ?? null, at => (at === dir ? (unit.bunDirNames ?? null) : null));
}

/** Why no rule is printed for a work unit's Bun, with where Bun belongs. */
function workRuntimeRefused(bun: string, verdict: { readonly reason: string; readonly strangers?: true }): string {
  if (verdict.strangers !== true) return runtimeRefusedAdvice(bun, verdict.reason);
  return `no rule is printed for the Bun at ${bun}: ${verdict.reason}, which the same rule would let every account run (a fapolicyd execute rule names the Bun's directory whole). Bun belongs in a directory of its own: install it under ${RECOMMENDED_RUNTIME_ROOT}/<version>/ (root-owned, mode 0755: the layout the Dédalo installer uses), point the work system's service at it, then run init again`;
}

export interface WorkRuleFiles {
  /** One rule file per work account, by name; each carries EVERY runtime and tree of that account. */
  readonly files: readonly FapolicydRules[];
  /** Why a work unit gets no rule (one line per unit left out), for the operator. */
  readonly refused: readonly string[];
}

/**
 * The rule files `host.fapolicyd_work` prints (review 2c8d3d9bb9 F2, F9), for the accounts of the
 * units in `needing`:
 *   - ONE file per account (workRulesName) holding ALL of that account's work units — the file
 *     is rewritten whole, so a second unit of the same account never replaces the first one's
 *     rules, and a unit already covered by it stays covered;
 *   - a unit's runtime only when its directory is root's alone all the way up AND holds that Bun
 *     alone (workRuntime → fapolicyd_instance.ts executeRuleRuntime, the one door):
 *     otherwise no execute rule, and the reason with where Bun belongs;
 *   - sorted (accounts, runtimes, trees): a re-run on the same host prints the same bytes.
 */
export function workRuleFiles(work: readonly WorkUnit[], needing: readonly WorkUnit[]): WorkRuleFiles {
  const refused: string[] = [];
  const files: FapolicydRules[] = [];
  for (const name of [...new Set(needing.map(unit => workRulesName(unit.user)))].sort()) {
    const runtimes = new Map<string, RootOnlyRuntime>();
    const trees = new Set<string>();
    for (const unit of work.filter(row => workRulesName(row.user) === name)) {
      const verdict = workRuntime(unit);
      const problem = !verdict.ok
        ? workRuntimeRefused(unit.bun, verdict)
        : FAPOLICYD_RULE_DIR.test(unit.checkout)
          ? null
          : `${unit.checkout} cannot be named in a fapolicyd rule (a space or a sign fapolicyd reads apart): move it to a plain path`;
      if (problem !== null || !verdict.ok) {
        if (needing.includes(unit)) refused.push(problem as string);
        continue;
      }
      if (!runtimes.has(verdict.runtime.dir)) runtimes.set(verdict.runtime.dir, verdict.runtime);
      trees.add(unit.checkout);
    }
    if (runtimes.size === 0) continue;
    files.push({
      name,
      writer: 'provision init (the work system on this host)',
      runtimes: [...runtimes.keys()].sort().map(dir => runtimes.get(dir) as RootOnlyRuntime),
      trees: [...trees].sort(),
    });
  }
  return { files, refused };
}

/** A child's denial: what fapolicyd (and a file mode) answers — never the network. */
const DENIED_PATTERN = /\bEPERM\b|Operation not permitted/;

/**
 * C6 campaign 2026-11-30, S4: the pairing died reading scripts/publication_host_pair.ts with EPERM
 * (fapolicyd denying the work system's Bun) and init said only "ended with exit 1". A denial is
 * named by its cause, with the fix; null when the output holds none.
 */
export function pairDeniedReason(text: string, invocation: Pick<PairInvocation, 'bun' | 'checkout' | 'user'>, fapolicydActive: boolean): string | null {
  if (!DENIED_PATTERN.test(text)) return null;
  if (!fapolicydActive) {
    return `the work system's Bun (${invocation.bun}) was denied a file of ${invocation.checkout} (EPERM, 'Operation not permitted') — not a network problem: the account ${invocation.user} cannot read or run it (a file mode, a noexec mount); safe to re-run once fixed`;
  }
  return `fapolicyd denied the work system's Bun (${invocation.bun}) its checkout ${invocation.checkout} (EPERM, 'Operation not permitted') — not a network problem: no Dédalo rule file lets that Bun run and open it. Write ${fapolicydRulesPath(workRulesName(invocation.user))} with the commands of the item host.fapolicyd_work (run provision init again to see them: they are listed under it even when you answered 'leave it' before; --decide host.fapolicyd_work=manual asks again), then run init again; the pairing is safe to re-run`;
}
/** The pairing CLI's two slot refusals (scripts/publication_host_pair.ts assertSlot). */
export const ALREADY_REGISTERED = /already registered\. Use `replace`/;
/**
 * The work system's refusal when the name it is asked to add ALREADY holds this very agent (same
 * address, same fingerprint of instance + service token: pair_flow.ts assertSlot): it was paired
 * before — by hand, or by a run whose journal is gone. Nothing to do, and never a failure.
 */
export const SAME_AGENT_REGISTERED = /is already registered with this same agent/;
/**
 * The proof's own closing line (scripts/publication_host_pair.ts, `--dry-run`). True of the proof
 * alone: when the real pairing follows it is not relayed (C8 S1 F7: it read as if the pairing
 * had been a dry run).
 */
export const PROOF_CLOSING = /^\[publication_host_pair\] --dry-run: nothing was kept\b/;
export const TWIN_REGISTERED = /this agent is already registered as '([a-z][a-z0-9_]{1,31})'/;
/** The pairing CLI's exit codes (scripts/publication_host_pair.ts EXIT). */
const PAIR_EXIT = Object.freeze({ ok: 0, usage: 2, refused: 3, failed: 4 });
const TIMEOUT_EXIT = 124;
const MIN_TOKEN_LENGTH = 32;

/* ── detection and the plan (pure) ─────────────────────────────────────────────────── */

export type WorkDetection =
  | { readonly kind: 'none' }
  | { readonly kind: 'one'; readonly unit: WorkUnit }
  | { readonly kind: 'several'; readonly units: readonly WorkUnit[] };

/** Spec §6 B5 step 1: `dedalo-ts` or `dedalo-ts@*`; several are a decision; none gives instructions. */
export function detectWorkSystem(work: readonly WorkUnit[]): WorkDetection {
  // The draft's `work` block (observe.ts adds it only when no unit runs) counts as the one engine.
  const units = work.filter(unit => (unit.origin === 'draft' && unit.unit === DRAFT_WORK_UNIT) || WORK_UNIT_PATTERN.test(unit.unit));
  if (units.length === 0) return { kind: 'none' };
  if (units.length === 1) return { kind: 'one', unit: units[0] as WorkUnit };
  return { kind: 'several', units };
}

/** How a message names the work system's source: the unit, or the draft's `work` block. */
export function workUnitLabel(unit: WorkUnit): string {
  return unit.origin === 'draft' ? "the draft's work block" : `${unit.unit}.service`;
}

/** The pairing child's environment (spec §6 B5 step 2): DEDALO_* of the unit + PATH, HOME, LC_ALL. */
export function pairEnv(unit: WorkUnit, home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(unit.env)) {
    if (DEDALO_ENV_KEY.test(key) && !/[\0\r\n]/.test(value)) env[key] = value;
  }
  return { ...env, PATH: PAIR_CHILD_PATH, HOME: home, LC_ALL: 'C' };
}

export interface PairChoice {
  readonly name: string;
  readonly verb: 'add' | 'replace';
  readonly dryRun: boolean;
  /** The site's origin init judged (final_screen.ts siteOrigin): the work system records it. */
  readonly publicUrl?: string | null;
}

/** The token-free invocation (InitAction `pair`); exec.ts validates every field again. */
export function pairInvocation(unit: WorkUnit, layout: AgentLayout, home: string, choice: PairChoice): Omit<PairInvocation, 'token'> {
  if (!PAIR_NAME_PATTERN.test(choice.name)) throw new Error(`pair: '${choice.name}' must match ${PAIR_NAME_PATTERN.source}`);
  return Object.freeze({
    user: unit.user,
    bun: unit.bun,
    checkout: unit.checkout,
    verb: choice.verb,
    name: choice.name,
    fragment: layout.engineFragmentPath,
    dryRun: choice.dryRun,
    env: Object.freeze(pairEnv(unit, home)),
    publicUrl: choice.publicUrl ?? null,
  });
}

function passwdRow(users: readonly PasswdRow[], name: string): PasswdRow | null {
  return users.find(row => row.name === name) ?? null;
}

/** `user` is in group `group` (primary by gid, or a supplementary member). */
function inGroup(accounts: HostFacts['accounts'], user: PasswdRow, group: string): boolean {
  const row: GroupRow | undefined = accounts.groups.find(g => g.name === group);
  if (row === undefined) return false;
  return row.gid === user.gid || row.members.includes(user.name);
}

/**
 * Spec §6 B5 steps 2-3: every reason this unit cannot be paired with in-process, each sentence
 * carrying its fix. Empty = pairable.
 */
export function pairPreconditions(unit: WorkUnit, layout: AgentLayout, accounts: HostFacts['accounts']): string[] {
  const problems: string[] = [];
  const draft = unit.origin === 'draft';
  const source = workUnitLabel(unit);
  if (unit.user === '' || unit.user === 'root') {
    problems.push(
      `${source} ${draft ? 'names' : 'runs as'} ${unit.user === '' ? 'no named user' : 'root'}: the pairing command runs only as the user that owns the work system's private directory (${draft ? 'work.user: the account that runs Dédalo' : 'set User= in the unit'})`,
    );
    return problems;
  }
  if (!unit.checkout.startsWith('/')) problems.push(`${source} has no absolute ${draft ? 'work.checkout' : 'WorkingDirectory'}: the pairing command runs from the work checkout`);
  if (!unit.bun.startsWith('/')) problems.push(`${draft ? "the draft's work.bun is not" : `${source}'s ExecStart does not start with`} an absolute Bun path`);
  const user = passwdRow(accounts.users, unit.user);
  if (user === null) {
    problems.push(`the engine user '${unit.user}' is not in the user database (getent passwd ${unit.user})`);
    return problems;
  }
  if (user.uid === 0) problems.push(`the engine user '${unit.user}' has uid 0; the pairing command refuses root`);
  if (unit.privateUid === null) {
    problems.push(`the work system's private directory ${unit.privateDir} does not exist: start the work system once, then re-run init`);
  } else if (unit.privateUid !== user.uid) {
    problems.push(
      `the work system's private directory ${unit.privateDir} is owned by uid ${unit.privateUid}, not by '${unit.user}': chown -R ${unit.user} ${unit.privateDir}`,
    );
  }
  const engineGroup = layout.identity.engineGroup;
  if (engineGroup !== null && !inGroup(accounts, user, engineGroup)) {
    problems.push(
      `'${unit.user}', the account that runs Dédalo, is not in the group '${engineGroup}' that may reach the agent (engine_group), so it cannot open the agent's socket. Run init again: it shows what that group needs, and creates it when it is the account's own (${dedicatedEngineGroup(unit.user) ?? 'a group with that account alone in it'})`,
    );
  }
  if (unit.fragmentPending === null) {
    problems.push(`the engine fragment ${layout.engineFragmentPath} does not exist yet: provision apply writes it`);
  } else if (unit.fragmentPending) {
    problems.push(`the engine fragment ${layout.engineFragmentPath} still holds a pending fingerprint: re-run provision apply ${layout.instance}`);
  }
  return problems;
}

export type PairPlan =
  | { readonly kind: 'instructions'; readonly reason: string; readonly lines: readonly string[] }
  /** Two machines: write the sealed package at `path`; `lines` say what to do with it on the work host. */
  | { readonly kind: 'package'; readonly name: string; readonly path: string; readonly lines: readonly string[]; readonly manual: readonly string[] }
  | { readonly kind: 'blocked'; readonly unit: WorkUnit; readonly problems: readonly string[]; readonly lines: readonly string[] }
  | {
      readonly kind: 'environment_files';
      readonly unit: WorkUnit;
      readonly files: readonly string[];
      readonly invocation: Omit<PairInvocation, 'token'>;
      readonly lines: readonly string[];
    }
  | { readonly kind: 'invoke'; readonly unit: WorkUnit; readonly invocation: Omit<PairInvocation, 'token'> };

export interface PairPlanOptions {
  /**
   * The unit's EnvironmentFiles= per unit name (systemctl show). GAP: WorkUnit (types.ts) does
   * not carry it yet, so the orchestrator passes it here; a unit with any is a decision.
   */
  readonly environmentFiles?: ReadonlyMap<string, readonly string[]>;
  /**
   * The unit chosen among several: draft.ts's `declaration.work_unit` answer (its
   * `completion.workUnit.unit`). Without it, several units block B5 with that decision named.
   */
  readonly chosenUnit?: string;
  /** The operator answered `pair.engine=replace` (the name is already registered): verb `replace`. */
  readonly replace?: boolean;
  /** `<INIT_BASE>/<instance>` (default: the production INIT_BASE): where the sealed package is written. */
  readonly initDir?: string;
  /**
   * The site's public origin as init judged it from the vhost (final_screen.ts siteOrigin): every
   * pairing command, run or printed, passes it as `--public-url`, so the work system's panel opens
   * the addresses init's last screen fetched (a vhost on 8443, or without TLS, is not
   * `https://<domain>`).
   */
  readonly publicUrl?: string | null;
}

/* ── the package after the pairing (stale, removed) ───────────────────────────────── */

/** `--decide pair.package=remove` / `=keep`: the written package's decision (writtenPackageItem). */
export const PACKAGE_REMOVE = 'remove';
export const PACKAGE_KEEP = 'keep';

/** Automatic records, not work-host commands: they prove nothing about the pairing (derived, never listed). */
const NOT_ENGINE_ACTIONS: ReadonlySet<string> = new Set(
  Object.entries(AUDIT_ACTION_ORIGIN)
    .filter(([, origin]) => origin === 'agent')
    .map(([action]) => action),
);

/**
 * THE HOST ANSWERS AS PAIRED: the agent's own audit trail (root reads it) records a command after
 * `since` (the journal's `done` of pair.package). The agent audits only what an AUTHENTICATED
 * request asked for — the engine's bearer over its mTLS client certificate, the very credentials
 * the package seals — so such a record means the work host holds them: the package is stale. The
 * pairing's own live proof is read-only and never audited; the first command after it (the panel's
 * or the CLI's apply_rules) is. ISO-8601 UTC timestamps on both sides compare as text.
 *
 * One trail line, judged: a work-host command after `since`, 'older' (at or before `since`), or
 * null (torn, foreign, automatic). trailContact (below) walks the trail with it.
 */
function auditEntryOf(line: string, since: string): { readonly action: string; readonly ts: string } | 'older' | null {
  let entry: { ts?: unknown; action?: unknown } | null = null;
  try {
    entry = JSON.parse(line) as { ts?: unknown; action?: unknown };
  } catch {
    return null; // a torn or foreign line proves nothing
  }
  if (typeof entry?.ts !== 'string' || typeof entry.action !== 'string') return null;
  // An automatic record proves nothing — not even "older": its wall-clock stamp may step back (NTP,
  // a VM resume) after a newer contact, and must not end the search before it (review C9-2 #4).
  if (NOT_ENGINE_ACTIONS.has(entry.action)) return null;
  return entry.ts <= since ? 'older' : { action: entry.action, ts: entry.ts };
}

/**
 * What the audit trail says about a work host's contact since `since`, read FROM ITS END (the
 * live trail is append-only — a long-lived host's passes any whole-file cap, and a
 * whole-file read made init say "not known" forever — C9 follow-up). The walk stops at the first
 * (newest) work-host command after `since`, else at the start of the file or after `budgetBytes`.
 * A stamp proves no ORDER: the agent stamps wall-clock time, which may step back (NTP, a VM resume),
 * so an entry stamped at or before `since` can sit after a newer contact — it neither ends the walk
 * (review C9-3 #2) nor stands for "reached back past `since`" (review C9-4 #4). Only the start of
 * the file proves nothing older is unread.
 *   contact — a work-host command after `since`;
 *   none    — no file, or the walk reached the start of the file: no command after `since` anywhere;
 *   beyond  — the budget spent with no command after `since`, whatever older stamps it saw: the rest unread;
 *   unread  — the file exists but the door refused it (the only "could not read");
 *   rotated — the walk reached the live file's START line (audit_chain.ts) and that segment began
 *             after `since`: the lines before it are in sealed segments init does not read, so no
 *             command after `since` is NOT KNOWN — never "none".
 */
export type TrailContact =
  | { readonly kind: 'contact'; readonly action: string; readonly ts: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'beyond'; readonly budgetBytes: number }
  | { readonly kind: 'unread' }
  | { readonly kind: 'rotated'; readonly started: string };

/** The live trail's START line (audit_chain.ts startLine), when this line is one: when its segment began. */
function segmentStartOf(line: string): string | null {
  if (!line.startsWith('{"audit_chain":"start"')) return null;
  try {
    const started = (JSON.parse(line) as { started?: unknown }).started;
    return typeof started === 'string' ? started : null;
  } catch {
    return null;
  }
}

export function trailContact(
  read: (visit: (line: string) => boolean, budgetBytes: number) => BackwardRead | null,
  exists: boolean,
  since: string,
  budgetBytes: number = AUDIT_SCAN_BUDGET_BYTES,
): TrailContact {
  if (!exists) return { kind: 'none' };
  let found: { readonly action: string; readonly ts: string } | null = null;
  let started: string | null = null;
  const ended = read((line) => {
    started ??= segmentStartOf(line);
    const entry = auditEntryOf(line, since);
    if (entry === 'older') return false; // never a stop, never "reached": a stepped-back clock can put it after a newer contact
    if (entry !== null) found = entry;
    return entry !== null;
  }, budgetBytes);
  if (ended === null) return { kind: 'unread' };
  if (found !== null) return { kind: 'contact', ...(found as { action: string; ts: string }) };
  if (started !== null && (started as string) > since) return { kind: 'rotated', started };
  return ended === 'budget' ? { kind: 'beyond', budgetBytes } : { kind: 'none' };
}

/**
 * The package an earlier run wrote: gone (removed) → right; stale (`contact`) or the operator asked
 * (`--decide pair.package=remove`) → the decision to remove it, `remove` by default; else right,
 * naming how to remove it once the work host is paired.
 */
export function writtenPackageItem(
  planned: Item,
  path: string,
  state: {
    readonly present: boolean;
    readonly contact: { readonly action: string; readonly ts: string } | null;
    readonly removeAsked: boolean;
    /** The trail did not answer (its path, and why): the contact is NOT KNOWN, never "none". */
    readonly unknown?: { readonly path: string; readonly why: 'unread' | 'beyond' | 'rotated'; readonly budgetBytes?: number };
  },
): Item {
  const again = `a new one (new passphrase), if a work host must pair again: --decide pair.package=again`;
  if (!state.present) {
    return Object.freeze({ ...planned, list: 'right', title: `the sealed pairing package was written and is gone (${path})`, facts: [again], commands: [], action: undefined });
  }
  if (state.contact === null && !state.removeAsked) {
    return Object.freeze({
      ...planned,
      list: 'right',
      title: `the sealed pairing package was written (${path})`,
      facts: [
        state.unknown === undefined
          ? 'an earlier run wrote it (journal); the agent has recorded no work-host command since, so the pairing is not proved yet'
          : state.unknown.why === 'unread'
            ? `an earlier run wrote it (journal); init could not read the agent's audit trail (${state.unknown.path}), so whether a work host has used it is not known: look at that file as root (ls -l ${state.unknown.path})`
            : state.unknown.why === 'rotated'
            ? `an earlier run wrote it (journal); the agent's audit trail (${state.unknown.path}) was rotated since, and its live part records no work-host command, so whether a work host has used it is not known from what init reads (the sealed segments are beside it, in segments/)`
            : `an earlier run wrote it (journal); ${scanBoundWords(state.unknown.budgetBytes ?? AUDIT_SCAN_BUDGET_BYTES)} of the agent's audit trail (${state.unknown.path}) record no work-host command and are not the whole trail, so whether a work host has used it is not known from what init reads`,
        `remove it once the work host is paired: --decide pair.package=${PACKAGE_REMOVE}`,
        again,
      ],
      commands: [],
      action: undefined,
    });
  }
  return checkedItem(Object.freeze({
    ...planned,
    list: 'decision',
      why: whyOf('pair.package'),
    title:
      state.contact === null
        ? `remove the sealed pairing package (${path})`
        : `the sealed pairing package is stale: the work host used its credentials (${state.contact.action} at ${state.contact.ts})`,
    facts: [
      `${path} seals the agent's service token and the engine TLS key; once the work host is paired nothing needs it, and a copy of it is a copy of those secrets`,
      again,
    ],
    commands: [],
    options: [
        // Typed (decision_class.ts): removing a secret is confirmed by typing.
        {
          id: PACKAGE_REMOVE,
          label: `Remove ${path}`,
          resolves: 'act' as const,
          confirm: 'typed' as const,
          effect:
            'init deletes the file. Right once the work system is paired: nothing needs the package after that',
        },
        {
          id: PACKAGE_KEEP,
          label: 'Keep it for now',
          resolves: 'skip' as const,
          effect:
            'the file stays, with the access token and the TLS key sealed inside it. Right only while the work system is not paired yet; init asks again on its next run',
        },
    ],
    defaultOption: PACKAGE_REMOVE,
    action: { kind: 'pair_package_remove' as const, path },
  }));
}

/** The file name of the sealed package under `<INIT_BASE>/<instance>/`. */
export const PAIRING_PACKAGE_SUFFIX = '.pairing';
/** Root 0600: written so, and removed (pair.package=remove) only while it still is. */
export const PAIRING_PACKAGE_MODE = 0o600;

export function pairingPackagePath(initDir: string, name: string): string {
  if (!PAIR_NAME_PATTERN.test(name)) throw new Error(`pair: '${name}' must match ${PAIR_NAME_PATTERN.source}`);
  return join(initDir, `${name}${PAIRING_PACKAGE_SUFFIX}`);
}

/** Spec §6 B5: what pairing will do, from the facts alone. */
export function pairPlan(
  layout: AgentLayout,
  facts: Pick<HostFacts, 'work' | 'accounts'>,
  args: Pick<InitArgs, 'pairName' | 'noPair'>,
  options: PairPlanOptions = {},
): PairPlan {
  const publicUrl = options.publicUrl ?? null;
  const detection = detectWorkSystem(facts.work);
  const anyUnit = detection.kind === 'one' ? detection.unit : null;
  const instructions = (reason: string, engine: WorkUnit | null = anyUnit): PairPlan => ({
    kind: 'instructions',
    reason,
    lines: twoMachineInstructions(layout, args.pairName, engine, publicUrl),
  });
  if (args.noPair) return instructions('--no-pair: pairing is printed, not run');
  if (layout.listen.kind === 'tls') {
    const path = pairingPackagePath(options.initDir ?? join(INIT_BASE, layout.instance), args.pairName);
    return { kind: 'package', name: args.pairName, path, lines: packageInstructions(path, args.pairName, publicUrl), manual: twoMachineInstructions(layout, args.pairName, null, publicUrl) };
  }
  if (detection.kind === 'none') return instructions('no Dédalo work unit (dedalo-ts, dedalo-ts@*) runs on this machine', null);
  let unit: WorkUnit;
  if (detection.kind === 'several') {
    const chosen = detection.units.find(u => u.unit === options.chosenUnit);
    if (chosen === undefined) {
      // The choice is draft.ts's `declaration.work_unit` decision (it also fills engine_group);
      // B5 never asks it a second time.
      const first = detection.units[0] as WorkUnit;
      const ids = detection.units.map(u => unitOptionId(u.unit)).join(' | ');
      return {
        kind: 'blocked',
        unit: first,
        problems: [`several Dédalo work units run here and none was chosen: answer --decide declaration.work_unit=<${ids}>`],
        lines: twoMachineInstructions(layout, args.pairName, null, publicUrl),
      };
    }
    unit = chosen;
  } else {
    unit = detection.unit;
  }
  const problems = pairPreconditions(unit, layout, facts.accounts);
  if (problems.length > 0) return { kind: 'blocked', unit, problems, lines: twoMachineInstructions(layout, args.pairName, unit, publicUrl) };
  const home = passwdRow(facts.accounts.users, unit.user)?.home ?? '/nonexistent';
  const invocation = pairInvocation(unit, layout, home, { name: args.pairName, verb: options.replace === true ? 'replace' : 'add', dryRun: false, publicUrl });
  const files = options.environmentFiles?.get(unit.unit) ?? [];
  if (files.length > 0) {
    return { kind: 'environment_files', unit, files, invocation, lines: twoMachineInstructions(layout, args.pairName, unit, publicUrl) };
  }
  return { kind: 'invoke', unit, invocation };
}

/** A stable `--decide` option id for a unit name (`dedalo-ts@museum` → `dedalo-ts_museum`). */
export function unitOptionId(unit: string): string {
  return unit.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
}

/** Pairing is never required for the run to finish (the item is optional), so "by hand" never stops it. */
const MANUAL: ItemOption = Object.freeze({
  ...BY_HAND_ONLY,
  label: "I'll pair by hand",
  effect:
    'init does not pair. It finishes everything else and shows the pairing commands again at the end; nothing can be published to this server until you run them',
});

/** The §4.3 item 19 the report shows: `pair.engine` (one machine) or `pair.instructions`. */
export function pairItem(plan: PairPlan, layout: AgentLayout): Item {
  return checkedItem(pairItemUnchecked(plan, layout));
}

function pairItemUnchecked(plan: PairPlan, layout: AgentLayout): Item {
  const base = { area: 'pair' as const, after: ['verify.agent'], blocking: false, optional: true, operatorFile: false, hostWide: false };
  switch (plan.kind) {
    case 'instructions':
      return {
        ...base,
        id: 'pair.instructions',
        list: 'decision',
        title: 'pair the agent with the work system (by hand)',
        why: whyOf('pair.instructions'),
        facts: [plan.reason],
        commands: plan.lines,
        options: [MANUAL],
        defaultOption: 'manual',
      };
    case 'package':
      return {
        ...base,
        id: 'pair.package',
        list: 'change',
        title: `write the sealed pairing package for the work host (${plan.path})`,
        facts: [
          'two machines: the engine fragment, the service token and the engine TLS bundle, sealed in one file (root 0600)',
          'its one-time passphrase is shown ONCE on this terminal, never stored or logged; without a terminal the package is not written',
          'the loose-file pairing (--fragment, --bundle, --token-file) stays available: see the guide',
        ],
        commands: plan.lines,
        action: { kind: 'pair_package', name: plan.name, path: plan.path },
      };
    case 'blocked':
      return {
        ...base,
        id: 'pair.engine',
        list: 'decision',
        title: `pairing through ${workUnitLabel(plan.unit)} cannot run yet`,
        why: whyOf('pair.engine'),
        facts: plan.problems,
        commands: plan.lines,
        options: [MANUAL],
        defaultOption: 'manual',
      };
    case 'environment_files':
      return {
        ...base,
        id: 'pair.engine',
        list: 'decision',
        title: `${workUnitLabel(plan.unit)} reads an EnvironmentFile init never reads`,
        why: whyOf('pair.engine'),
        facts: [
          `EnvironmentFile: ${plan.files.join(', ')}`,
          "init pairs with the settings written in the service file itself (its Environment= lines). A setting that exists only in that other file is not seen: if it moves the work system's private directory (DEDALO_PRIVATE_DIR), the pairing would be recorded in the wrong place",
        ],
        commands: plan.lines,
        options: [
          {
            id: 'act',
            label: 'Pair now',
            resolves: 'act',
            effect:
              'init pairs with the settings in the service file only. Right when that other file does not set DEDALO_PRIVATE_DIR',
          },
          MANUAL,
        ],
        noRecommendation:
          "init cannot tell which is right without reading that file, and it holds the work system's secrets",
        action: { kind: 'pair', invocation: plan.invocation },
      };
    case 'invoke':
      return {
        ...base,
        id: 'pair.engine',
        list: 'change',
        title: `pair '${plan.invocation.name}' with the work system as ${plan.invocation.user} (${workUnitLabel(plan.unit)})`,
        facts: [
          `the work system's own pairing command runs as ${plan.invocation.user}, from ${plan.invocation.checkout}; the token reaches it on stdin only`,
          `fragment: ${layout.engineFragmentPath}`,
          ...(plan.unit.origin === 'draft' ? ["no dedalo-ts unit runs here: the work system is the one the draft's work block names (its own panel wrote it)"] : []),
        ],
        commands: [displayCommand(plan.invocation, layout)],
        action: { kind: 'pair', invocation: plan.invocation },
      };
  }
}

/** The pairing as a reader would type it (never run as shown: exec.ts builds the real argv). */
function displayCommand(invocation: Omit<PairInvocation, 'token'>, layout: AgentLayout): string {
  return (
    `cat ${layout.serviceTokenPath} | setsid --wait runuser -u ${invocation.user} -- ${invocation.bun} --no-install ` +
    `${invocation.checkout}/scripts/publication_host_pair.ts ${invocation.verb} ${invocation.name} --fragment ${invocation.fragment} --token-stdin${publicUrlArg(invocation.publicUrl)}`
  );
}

/** ` --public-url <origin>`, or nothing (no site): every pairing command init runs or prints carries it. */
export function publicUrlArg(publicUrl: string | null): string {
  return publicUrl === null ? '' : ` --public-url ${publicUrl}`;
}

/**
 * The pairing command an operator types, up to its verb: THE ONE builder of it. sudo resets the
 * environment, so a relocated private directory (a unit's Environment=, the draft's work.private_dir) is
 * passed by `env`, or the command would act on <checkout>/../private — another registry (RDA-537: the
 * remove/add pair printed for an agent registered under another name did).
 */
function pairCommandLine({ user, checkout, bun, env }: { readonly user: string; readonly checkout: string; readonly bun: string; readonly env: Readonly<Record<string, string>> }): string {
  const privateDir = env.DEDALO_PRIVATE_DIR;
  const withEnv = privateDir !== undefined && ABSOLUTE_PATH_PATTERN.test(privateDir) ? `env DEDALO_PRIVATE_DIR=${privateDir} ` : '';
  return `cd ${checkout} && sudo -u ${user} ${withEnv}${bun} run ${PAIR_SCRIPT_NAME}`;
}

/* ── the instructions (pure) ───────────────────────────────────────────────────────── */

/**
 * The guide's step 6 and step 8 commands for this instance (docs/install/publication_host_manual.md),
 * with the engine's real user, checkout and Bun when a work unit is known, placeholders
 * otherwise. Two machines: carry the bundle and the fragment, never `--bundle` on a socket,
 * the token by a 0600 engine-owned `--token-file` or `--token-stdin`, every copy deleted.
 */
export function twoMachineInstructions(layout: AgentLayout, pairName: string, engine: WorkUnit | null, publicUrl: string | null = null): string[] {
  const user = engine?.user ?? '<engine user>';
  const checkout = engine?.checkout ?? '<work checkout>';
  const bun = engine?.bun ?? '<the work system\'s pinned bun>';
  const pair = pairCommandLine({ user, checkout, bun, env: engine?.env ?? {} });
  if (layout.listen.kind === 'unix') {
    return [
      '# one machine: run as root or an administrator; the command itself runs as the engine user',
      `sudo cat ${layout.serviceTokenPath} | (${pair} add ${pairName} --fragment ${layout.engineFragmentPath} --token-stdin${publicUrlArg(publicUrl)})`,
      '# never pass --bundle on a socket pairing: the socket group is the access decision',
    ];
  }
  const dir = '<a 0700 directory the engine user owns, outside the checkout>';
  return [
    '# step 6 — on THIS host, as root: carry these two files to the work host over a channel you trust',
    `#   ${layout.engineBundlePath}`,
    `#   ${layout.engineFragmentPath}`,
    `# on the work host, as root: chown ${user} <the two copies> && chmod 600 <the bundle copy>`,
    `# the token: read it here as root (cat ${layout.serviceTokenPath}); carry it as a 0600 file owned by ${user} (--token-file), or pipe it (--token-stdin) — never as an argument`,
    '# step 8 — on the work host, as root or an administrator; the command runs as the engine user:',
    `${pair} add ${pairName} --fragment ${dir}/engine.env.fragment --bundle ${dir}/engine_bundle.pem --token-file ${dir}/token${publicUrlArg(publicUrl)}`,
    '# then delete every copy you carried (the token file, the bundle copy, any client.pem / ca.pem); the work system keeps its own',
  ];
}

/** What the operator does with the sealed package (the passphrase itself is shown separately, once). */
export function packageInstructions(path: string, pairName: string, publicUrl: string | null = null): string[] {
  return [
    `# carry ${path} to the work host over a channel you trust (it is encrypted; the passphrase never travels with it)`,
    '# on the work host, as root: put the copy in a directory the engine user owns (install -d -o <engine user> -m 0700 <dir>; never root\'s home, which it cannot pass), then chown <engine user> <the copy> && chmod 600 <the copy>',
    '# then, as root or an administrator (the command runs as the engine user and asks for the passphrase):',
    `cd <work checkout> && sudo -u <engine user> <the work system's pinned bun> run ${PAIR_SCRIPT_NAME} add ${pairName} --package <the copy>${publicUrlArg(publicUrl)}`,
    `# then delete both copies: rm ${path} here, the copy on the work host`,
  ];
}

export interface PackagePorts {
  readonly io: Pick<InitIo, 'readRootFile' | 'writeBytesAtomic'>;
  readonly root: { readonly uid: number; readonly gid: number };
  /** randomBytes in production (a gate fixes it). */
  readonly random?: (n: number) => Uint8Array;
}

export type PackageOutcome =
  | { readonly kind: 'done'; readonly path: string; readonly passphrase: string }
  | { readonly kind: 'failed'; readonly reason: string };

/**
 * Seals the three pairing parts into `path` (root 0600, written atomically) and returns the
 * passphrase for the caller to show ONCE. The parts are read as root here and never returned;
 * the passphrase is returned only on success, and never reaches a reason string.
 */
export function writePairingPackage(layout: AgentLayout, path: string, ports: PackagePorts): PackageOutcome {
  const fragment = ports.io.readRootFile(layout.engineFragmentPath);
  if (fragment === null) return { kind: 'failed', reason: `the engine fragment ${layout.engineFragmentPath} does not exist: run provision apply ${layout.instance}` };
  if (fragment.includes(FINGERPRINT_PENDING)) {
    return { kind: 'failed', reason: `the engine fragment ${layout.engineFragmentPath} still holds a pending fingerprint: re-run provision apply ${layout.instance}` };
  }
  const token = ports.io.readRootFile(layout.serviceTokenPath)?.trim() ?? '';
  if (token.length < MIN_TOKEN_LENGTH) {
    return { kind: 'failed', reason: `the service token at ${layout.serviceTokenPath} is missing or short: run provision apply ${layout.instance}` };
  }
  const bundle = ports.io.readRootFile(layout.engineBundlePath);
  if (bundle === null || bundle.trim() === '') {
    return { kind: 'failed', reason: `the engine bundle ${layout.engineBundlePath} does not exist: run provision apply ${layout.instance}` };
  }
  const passphrase = newPassphrase(ports.random);
  let sealed: Uint8Array;
  try {
    sealed = sealPairingPackage({ fragment, token, bundle }, passphrase, ports.random);
  } catch (error) {
    if (error instanceof PairingPackageRefused) return { kind: 'failed', reason: error.message };
    throw error;
  }
  ports.io.writeBytesAtomic(path, sealed, PAIRING_PACKAGE_MODE, ports.root.uid, ports.root.gid);
  return { kind: 'done', path, passphrase };
}

/* ── running it (I/O through the injected exec) ────────────────────────────────────── */

export interface PairPorts {
  readonly exec: Pick<InitExec, 'pairAsEngine'>;
  readonly io: Pick<InitIo, 'readRootFile'>;
  /** report.ts sanitizeLine in production: strips C0/C1 controls and ESC sequences. */
  readonly sanitize: (line: string) => string;
}

export type PairOutcome =
  | { readonly kind: 'done'; readonly lines: readonly string[] }
  /** The work system already holds THIS agent under this name (SAME_AGENT_REGISTERED): nothing to do. */
  | { readonly kind: 'paired'; readonly lines: readonly string[] }
  /** `add` met an existing name: the operator chooses replace / skip / manual. */
  | { readonly kind: 'decision'; readonly id: 'replace'; readonly options: readonly ItemOption[]; readonly lines: readonly string[] }
  /** The same agent is registered under another name: manual (remove it, then add) / skip. */
  | {
      readonly kind: 'decision';
      readonly id: 'twin';
      readonly twin: string;
      readonly options: readonly ItemOption[];
      readonly commands: readonly string[];
      readonly lines: readonly string[];
    }
  | { readonly kind: 'refused'; readonly lines: readonly string[] }
  | { readonly kind: 'failed'; readonly reason: string; readonly lines: readonly string[] };

/** One run's lines as relayed: a successful proof the real pairing follows loses its closing line (PROOF_CLOSING). */
function relayed(lines: readonly string[], run: { readonly dryRun: boolean; readonly dryRunOnly: boolean; readonly code: number }): readonly string[] {
  const proofThenReal = run.dryRun && !run.dryRunOnly && run.code === PAIR_EXIT.ok;
  return proofThenReal ? lines.filter(line => !PROOF_CLOSING.test(line)) : lines;
}

/** The child's output, sanitized, the token replaced, empty lines dropped. */
function childLines(stdout: string, stderr: string, token: string, sanitize: (line: string) => string): string[] {
  return `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .map(line => sanitize(token.length > 0 ? line.split(token).join('[token]') : line))
    .filter(line => line.trim().length > 0);
}

/**
 * Spec §6 B5 steps 4-5: the dry run, then the real pairing (`dryRunOnly` stops after the
 * proof). Exit 0 done; 3 "already registered. Use `replace`" → decision replace/skip/manual;
 * 3 "this agent is already registered as '<twin>'" → decision manual/skip; any other 3 →
 * refused; 4 → failed "safe to re-run"; a timeout → failed.
 */
export function pairOneMachine(
  invocation: Omit<PairInvocation, 'token'>,
  layout: AgentLayout,
  ports: PairPorts,
  options: { readonly dryRunOnly?: boolean; readonly fapolicydActive?: boolean } = {},
): PairOutcome {
  const token = ports.io.readRootFile(layout.serviceTokenPath)?.trim() ?? '';
  if (token.length < MIN_TOKEN_LENGTH) {
    return { kind: 'failed', reason: `the service token at ${layout.serviceTokenPath} is missing or short: run provision apply ${layout.instance}`, lines: [] };
  }
  const collected: string[] = [];
  for (const dryRun of options.dryRunOnly === true ? [true] : [true, false]) {
    let result: { code: number; stdout: string; stderr: string };
    try {
      result = ports.exec.pairAsEngine({ ...invocation, dryRun, token });
    } catch (error) {
      // exec.ts validation: its messages never carry the token (exec: …).
      const message = error instanceof Error ? error.message : String(error);
      return { kind: 'refused', lines: [...collected, ...childLines(message, '', token, ports.sanitize)] };
    }
    const lines = childLines(result.stdout, result.stderr, token, ports.sanitize);
    // Each fact once (C10 S1 F4 / S3 #5 = C9 F10): the real pairing proves the channel again and
    // says so in the very words of the proof before it — a line already relayed is not relayed twice.
    collected.push(...relayed(lines, { dryRun, dryRunOnly: options.dryRunOnly === true, code: result.code }).filter(line => dryRun || !collected.includes(line)));
    if (result.code === PAIR_EXIT.ok) continue;
    const text = lines.join('\n');
    if (result.code === PAIR_EXIT.refused) {
      if (SAME_AGENT_REGISTERED.test(text)) return { kind: 'paired', lines: collected };
      if (ALREADY_REGISTERED.test(text)) {
        return {
          kind: 'decision',
          id: 'replace',
          options: replaceOptions(invocation.name),
          lines: collected,
        };
      }
      const twin = TWIN_REGISTERED.exec(text)?.[1];
      if (twin !== undefined) {
        const pairCmd = pairCommandLine(invocation);
        return {
          kind: 'decision',
          id: 'twin',
          twin,
          options: [
            MANUAL,
            {
              id: 'skip',
              label: `Keep it registered as '${twin}'`,
              resolves: 'skip',
              effect: `nothing is changed on the work system: this agent stays registered under the name '${twin}'`,
            },
          ],
          commands: [
            `${pairCmd} remove ${twin}`,
            `sudo cat ${layout.serviceTokenPath} | (${pairCmd} add ${invocation.name} --fragment ${invocation.fragment} --token-stdin${publicUrlArg(invocation.publicUrl)})`,
          ],
          lines: collected,
        };
      }
      return { kind: 'refused', lines: collected };
    }
    const denied = pairDeniedReason(text, invocation, options.fapolicydActive === true);
    if (denied !== null) return { kind: 'failed', reason: denied, lines: collected };
    if (result.code === TIMEOUT_EXIT) {
      return { kind: 'failed', reason: 'the pairing command did not finish in time (killed after 120 s); safe to re-run', lines: collected };
    }
    if (result.code === PAIR_EXIT.failed) {
      return { kind: 'failed', reason: `the pairing command failed (exit 4)${dryRun ? ' during its dry run' : ''}; safe to re-run`, lines: collected };
    }
    return { kind: 'failed', reason: `the pairing command ended with exit ${result.code}; safe to re-run`, lines: collected };
  }
  return { kind: 'done', lines: collected };
}

/** The answers to "the name is already registered" (the run asks them; `--questions` lists them). */
export function replaceOptions(name: string): ItemOption[] {
  return [
    {
      id: 'replace',
      label: `Pair '${name}' again`,
      resolves: 'replace',
      confirm: 'typed',
      effect: "the work system replaces the access token and address it holds for this name with this agent's. Its public URL, qualities and probe files are kept",
    },
    {
      id: 'skip',
      label: 'Leave the existing registration',
      resolves: 'skip',
      effect: 'nothing is changed on the work system: it keeps what it already holds for this name',
    },
    MANUAL,
  ];
}

/**
 * THE NAME IS ALREADY REGISTERED ON THE WORK SYSTEM, and what is registered is not this agent: the
 * question a terminal run asks right then (run.ts, after the pairing command said so) — a numbered
 * choice, `replace` confirmed by typing yes (it replaces a pairing). Without a terminal nothing is
 * asked: the run stops and names `--decide pair.engine=replace` (pairPortResult).
 */
export function registeredDecisionItem(name: string, options: readonly ItemOption[]): Item {
  return checkedItem({
    id: 'pair.engine',
    list: 'decision',
    area: 'pair',
    title: `the work system already has a publication host named '${name}'`,
    why: 'the work system keeps one publication host per name, and the one it holds under this name is not this agent. Pairing again makes that name mean this server',
    facts: [`the pairing command answered that '${name}' is already registered, with another agent's identity`],
    commands: [],
    options,
    noRecommendation: 'init cannot tell whether the registered host is an earlier install of this same server or another server that is in use',
    after: ['verify.agent'],
    blocking: false,
    optional: true,
    operatorFile: false,
    hostWide: false,
  });
}

/* ── the act-port adapter ──────────────────────────────────────────────────────────── */

/** act.ts ActPorts.pair's result shape (structural: this file does not import act.ts). */
export interface PairPortResult {
  readonly outcome: 'done' | 'noop' | 'failed' | 'refused';
  readonly reason?: string;
}

/**
 * A PairOutcome as the act loop records it. A decision the child surfaced (replace, twin) is
 * `refused` naming its options: init never re-pairs or removes a registration without the
 * operator's answer.
 */
export function pairPortResult(outcome: PairOutcome): PairPortResult {
  switch (outcome.kind) {
    case 'done':
      return { outcome: 'done' };
    case 'paired':
      // Already right: the run records it, and every later run reports the pairing as done.
      return { outcome: 'noop' };
    case 'failed':
      return { outcome: 'failed', reason: outcome.reason };
    case 'refused':
      return { outcome: 'refused', reason: outcome.lines.at(-1) ?? 'the pairing command refused' };
    case 'decision':
      return outcome.id === 'replace'
        ? {
            outcome: 'refused',
            reason:
              'this name is already registered on the work system. To pair it again, replacing what is registered, re-run with --decide pair.engine=replace',
          }
        : { outcome: 'refused', reason: `this agent is already registered as '${outcome.twin}': ${outcome.commands.join(' ; then ')}` };
  }
}
