/**
 * THE PLAN — every change this host needs, decided as a value, before anything is touched.
 *
 * The provisioner is four moves now, not three. DERIVE (`layout.ts` turns one declaration
 * into every name, path, owner and mode), RENDER (`render/` turns that layout into the
 * exact bytes of each artifact), PLAN (this file compares the derived intent against an
 * OBSERVED host and emits the ordered list of changes that closes the gap), APPLY (runs
 * that list and decides nothing). This module is the one that knows what "provisioned"
 * means; `apply.ts` is deliberately too stupid to know.
 *
 * WHY THE PLAN IS A PURE FUNCTION OF AN INJECTED OBSERVATION.
 *
 * `plan(layout, manifest, host)` reads no filesystem, spawns no process, reads no
 * environment and consults no clock. Everything it needs to know about the machine arrives
 * in `host: HostState` — which users and groups exist, what stands at each path with what
 * owner and mode, and the current bytes of each artifact. That is not purity for its own
 * sake. It is the only arrangement in which the ORDER of a provisioning run is testable:
 * the property that a `groupadd` always precedes the `useradd` that names it with `--gid`
 * is a property of a list, and a gate can assert it over a matrix of host states in
 * milliseconds without a container, a uid, or root.
 *
 * That ordering is not hypothetical. The retired `install.sh` ran
 * `useradd --system --create-home` with NO `--user-group`, leaving group creation to distro
 * policy, while the unit it installed hard-required `Group=dedalo-sites`. On a host whose
 * `USERGROUPS_ENAB` says no, the install succeeded and the daemon never started — the
 * engine's own unit documents the identical trap (`deploy/dedalo-ts.service`, the comment
 * above `User=`). Here a `user` action cannot be constructed without a primary group, the
 * group's creation is planned before it, and `assertPlanIsCoherent()` refuses the plan if
 * either is untrue. The defect is not fixed; it is unwritable.
 *
 * WHAT THE PLAN MAY NOT CONTAIN.
 *
 *   NO SECRET VALUE, anywhere. A plan is printed to a terminal by `check`, pasted into
 *   tickets and quoted in bug reports. A credential is therefore named by its FILE and
 *   never by its value: a file whose content the provisioner mints carries a RECIPE
 *   (`{source:'random', bytes, encoding}`), and a file whose content is derived from
 *   passwords carries the password FILES (`{source:'htpasswd', users}`). `describe()` never
 *   prints a body of any source, so there is no path from a declaration to a log line.
 *
 *   NO DELETION. Nothing in this union removes a user, a group, a release or a served
 *   link. A uid must never be reused — a uid freed by a removed instance and handed to the
 *   next one inherits every file the first one left on the host — and a museum's published
 *   site must never disappear because a declaration changed. Removal is a separate,
 *   explicit operator verb (`remove`, which archives and refuses while a site is published)
 *   and it is NOT expressible here. `assertPlanIsCoherent()` checks that too, by argv.
 *
 *   NO ACTION THAT WOULD DO NOTHING. A directory that already exists with the right owner
 *   and mode produces no action at all, and an artifact whose bytes match produces no
 *   action at all. On a settled host `plan()` returns an EMPTY array — which is what makes
 *   a second `apply` a no-op that can be scheduled, and what makes `check` readable: every
 *   line it prints is a line that is actually going to happen.
 *
 * Precedent for the whole shape: `src/core/media/protection.ts` in the engine — pure
 * builders, a body hash inside the artifact, a write that happens only on drift, and a
 * status call that writes nothing. This file is that design with the decision extracted
 * from the writer, because here the writer runs as root on a museum's host.
 */

import { basename, dirname, join, normalize, relative, resolve } from 'node:path';
import {
  agentHomeFor,
  agentIdentityName,
  agentStateSiteDir,
  agentUnitNames,
  egressDirForSite,
  gitconfigDirectives,
  identityGecos,
  isAgentOrdinal,
  legacyTransientUnitGlob,
  STATEFUL_DOORS,
  TURN_HOME_CARRY,
  TURN_HOME_SKELETON,
  type TurnHomeCarry,
  turnHomeShapeProblems,
  turnHomeStagingPath,
} from '../drivers/agent_identity';
import { agentSliceNames, kernelHolds, type LiveSlice } from '../drivers/agent_slice';
import { DOORS } from '../drivers/network_profile';
import { floorRefusal, SYSTEMD_FLOOR } from '../drivers/unit_properties';
import { missingCertificatePaths, type ObservedCertificates, productionCertificate, sitesAwaitingCertificate } from './certificates';
import { hasDrifted, parseStamp } from './hash';
import { type AgentLedger, allocateIdentities, type IdentityAllocation, RETIRED_EXPIRE_DAYS } from './identities';
import type {
  InstanceLayout,
  InstanceManifest,
  ManifestPreprodUser,
  SiteLayout,
  Surface,
} from './layout';
import {
  credentialSources,
  INSTANCE_MARKER,
  isStrictlyWithin,
  MODES,
  markerContent,
  PUBLICATION_API_KEY_KEY,
  ROOT_COPY,
  readWritePaths,
  SURFACES,
  servedSurfaces,
  tmpfilesWritablePaths,
  USER_PREFIX,
} from './layout';
import {
  CERTIFICATE_HOLDING,
  CODE_HOLDING,
  CONSUMERS,
  type Consumer,
  CREDENTIAL_HOLDING,
  type CredentialPrints,
  desiredReceipt,
  fileFingerprint,
  owedNames,
  parseReceipt,
  type Receipt,
  receiptBody,
  settleReceipt,
  unreadFingerprint,
  withLoaded,
  withoutConsumers,
} from './loaded';
import type { Artifact, ArtifactKind, ModeKey, RenderFacts } from './render';
import { renderAll } from './render';
import { SHIM_RELATIVE } from './render/agent_units';
import { SERVICE_TOKEN_KEY } from './render/engine_fragment';
import { foreignInodeProofArgv, type RestoredTree, type RestoredTrees, restoredOwnershipArgvs, type SiteTree, siteTrees, type TreeOwners } from './restored_trees';
import { engineRuntimeRefusal, type SelinuxObservation } from './selinux';
import { assertNoStrandedWebspace, type PublishedWebspaces } from './site_moves';

/* ────────────────────────────────────────────────────────────────────────────────────
 * The observation
 *
 * Everything `plan()` is allowed to know about the machine. `apply.ts::observeHost()`
 * fills it in; a gate builds it by hand. Those two must be able to produce the same shape,
 * which is why every field here is plain data with no methods and no laziness.
 * ──────────────────────────────────────────────────────────────────────────────────── */

/** What kind of thing stands at a path. `other` is a device, a socket, a fifo — anything
 * that is none of the three the provisioner knows how to reason about. */
export type EntryType = 'dir' | 'file' | 'symlink' | 'other';

/**
 * WHAT THE HOST HAS AT ONE PATH.
 *
 * `mode`, `owner` and `group` are NOT optional in spirit even though they are optional in
 * type: an observation that omits them is treated as DRIFT and the plan re-asserts the
 * metadata. That is the safe direction and it is deliberate — these numbers are the
 * isolation model (a `0750` webspace that lost its setgid bit is a museum's unpublished
 * drafts becoming world-readable), so "I did not look" must never read as "it was correct".
 * An observer that cannot stat a path should omit the ENTRY, not report a blank one.
 */
export interface PathObservation {
  readonly type: EntryType;
  /** The full permission word, `st_mode & 0o7777` — setgid INCLUDED. See MODES.webspace. */
  readonly mode?: number;
  /** The resolved user NAME, not the uid: the plan compares against `layout.identity`. */
  readonly owner?: string;
  /** The resolved group NAME. */
  readonly group?: string;
  /** For `type: 'symlink'`, what it points at, verbatim (relative targets stay relative). */
  readonly target?: string;
  /**
   * The complete current bytes — for the paths `observedPaths()` names and no others.
   * NEVER read a credential file into this: nothing in the plan needs a secret's content,
   * and a HostState carrying one would put it one `console.log` away from a ticket.
   */
  readonly content?: string;
  /**
   * Is this directory empty? Only meaningful for `type: 'dir'`, and only consulted for the
   * marked roots — §5's refusal semantics turn on it (an empty unmarked root is ADOPTED,
   * a non-empty unmarked root is REFUSED, because there is something there to lose).
   */
  readonly empty?: boolean;
  /**
   * Last modification (milliseconds), size and inode: which file this is, so a credential the
   * operator replaced is seen as another one without a byte of it being read (`loaded.ts`,
   * `fileFingerprint`).
   */
  readonly mtimeMs?: number;
  readonly size?: number;
  readonly ino?: number;
}

/**
 * THE INJECTED HOST — the whole of what `plan()` may consult.
 *
 * `unitEnabled` / `unitActive` are required rather than optional on purpose. Without them
 * the plan cannot be idempotent: it would either re-issue `systemctl enable --now` on every
 * run (P4 broken, and a `restart` on a live museum every time the tool runs) or never issue
 * it at all. A partial observation is a silently wrong plan, and the compiler is the right
 * place to say so to whoever writes the next observer.
 */
export interface HostState {
  /** Every user name that exists on the host, or at least every one the plan may ask about. */
  readonly users: readonly string[];
  /** Every group name that exists. */
  readonly groups: readonly string[];
  /** Absolute path → what stands there. A path ABSENT from this map does not exist. */
  readonly entries: Readonly<Record<string, PathObservation>>;
  /** `systemctl is-enabled <unit>` succeeded. */
  readonly unitEnabled: boolean;
  /** `systemctl is-active <unit>` succeeded. */
  readonly unitActive: boolean;
  /**
   * The htpasswd's current LOGIN NAMES — never its hashes. It is what decides whether the
   * declared reviewer set still matches the file, and it is secret-free by construction:
   * a name is already in the declaration.
   */
  readonly htpasswdUsers?: readonly string[];
  /**
   * The host's nologin shell, when the observer looked. Debian and RHEL both ship
   * `/usr/sbin/nologin` today, which is the default below; the field exists because a
   * shell that does not exist makes `useradd` fail on the museum's host rather than here.
   */
  readonly nologinShell?: string;
  /**
   * The systemd unit that runs the web server: `nginx` on every distro, `apache2` on
   * Debian and `httpd` on RHEL. Declared by the observer because it is a fact about the
   * host, not about the declaration — and a wrong guess here is a reload that silently
   * never happens.
   */
  readonly webServerUnit?: string;
  /**
   * The NAMES in each vhost directory — `layout.vhostDir` and `layout.vhostEnabledDir`.
   *
   * The one place this module looks at a directory's CONTENTS rather than at named paths,
   * and it is what makes `orphanedVhosts()` possible: a site dropped from the declaration
   * leaves files behind whose names are this instance's own, and nothing else on the host
   * remembers that it was ever declared. Optional because a hand-built `HostState` has no
   * business inventing a listing — an absent one yields no orphans and changes no plan.
   */
  readonly vhostDirEntries?: Readonly<Record<string, readonly string[]>>;
  /**
   * THE INSTANCE STAMPED INSIDE each listed vhost whose name carries this instance's prefix,
   * keyed by its path (an enabled link read through to its file); no entry = no readable stamp.
   * The PROOF `orphanedVhosts()` needs (RCY-286): a name is not one — instance `ab-x`'s
   * `dedalo-site-ab-x-….conf` starts with `ab`'s prefix, and both names are legal.
   */
  readonly vhostStamps?: Readonly<Record<string, string>>;
  /**
   * THE NAMES IN EACH TURN HOME and in its `.config` (S3-HOME), keyed by directory — the closed
   * world `turnHomeShapeProblems` holds a HOME to. Optional in the TYPE (a hand-built state for
   * a host with no turn HOME has none to list), but NOT in the plan: a turn HOME (or its
   * `.config`) observed as a real directory with no listing here is a problem the plan repairs
   * (`plannedTurnHomeProblems`), never a HOME judged on its rows alone.
   */
  readonly turnHomeEntries?: Readonly<Record<string, readonly string[]>>;
  /**
   * THE SITE-IDENTITY LEDGER (LEAD-1b) — `getent passwd`/`shadow`/`group` for this instance's
   * identity namespace, the retired per-museum agent, the service user and the instance group.
   * Absent means an empty ledger (a fresh host): every declared site gets a new identity. See
   * `identities.ts` for how it is verified.
   */
  readonly agentLedger?: AgentLedger;
  /**
   * WHAT THE AGENT UNITS' ExecStart RESOLVES TO — `realpath` of the declared runtime
   * (`engine.bun_bin`) and of the shim under `engine.checkout_dir`, keyed by the declared path.
   * The daemon compares the unit's loaded argv with ITS OWN runtime and shim, which the kernel
   * and Bun report symlink-resolved; a declared path that is not its own realpath would make
   * every confined run `unit_nonconformant`, so the plan refuses it and names the path to
   * declare. Absent (or a path missing from it) = not observed: nothing is refused on it.
   */
  readonly resolvedPaths?: Readonly<Record<string, string>>;
  /**
   * The digest of the daemon's code on the disk (`daemon_code.ts`): an engine update replaces it
   * under a running daemon. Absent = not observed: no restart is owed on its account.
   */
  readonly daemonCode?: string;
  /**
   * The sites' workspaces and release stores whose directory or entries are other accounts' — a
   * tree restored from another host (`restored_trees.ts`). Absent, or a tree absent from it = none
   * found, or not looked at.
   */
  readonly restoredTrees?: RestoredTrees;
  /**
   * PID 1's release (`systemctl show -p Version --value`), which decides the keys the agent
   * units carry. `null` = the observer could not read it, and the plan REFUSES; absent = a
   * hand-built state, rendered for the floor (REQUIRED keys only).
   */
  readonly pid1Version?: number | null;
  /**
   * The agent sockets `systemctl is-enabled` reports enabled. Absent = none observed as
   * enabled, so every declared socket is (re-)enabled — a no-op on a host where they are.
   */
  readonly enabledSockets?: readonly string[];
  /**
   * The agent sockets `systemctl is-active` reports active (LISTENING). An enabled socket that
   * is not — failed on its trigger limit, stopped by hand, stopped with the daemon — accepts
   * no run until it is started again. Absent = not observed: nothing is started on its account.
   */
  readonly activeSockets?: readonly string[];
  /**
   * polkit's release (`pkaction --version`, normalised by `parsePolkitVersion`): the agent rule
   * is a JavaScript `rules.d` file, which polkit reads from 0.106 on. `null` = unreadable, and the
   * plan REFUSES; absent = a hand-built state, not refused on it.
   */
  readonly polkitVersion?: number | null;
  /**
   * Each certificate and key path a production vhost would name → does it resolve to something
   * on this host (`certificates.ts`). `false` = it was looked for and is not there; a path
   * absent from the map (or no map) was not observed, and nothing is decided on it.
   */
  readonly certificates?: ObservedCertificates;
  /** Of those that are there, which file each one is now (`loaded.ts` `fileFingerprint`, links followed). */
  readonly certificateFiles?: Readonly<Record<string, string>>;
  /**
   * Of the webspaces a declared site has now and had in the recorded site table, the ones whose
   * release store holds something (`site_moves.ts`). Absent = not observed.
   */
  readonly publishedWebspaces?: PublishedWebspaces;
  /**
   * The links in the ENABLED vhost directory, of this instance's generated names, whose target
   * does not exist. Such a link is a dangling include: the configuration test of every site on
   * the host fails on it. It has no stamp to read, so the census takes it by its exact name.
   */
  readonly danglingVhostLinks?: readonly string[];
  /**
   * THE DAEMON'S SOCKET, when something listens on it; `null` = nothing does. An active daemon whose
   * socket is not there, or is not the engine's to open, serves nobody. Absent = not observed.
   */
  readonly daemonSocket?: PathObservation | null;
  /** The museum's agent slices that stand on this host now (`agent_slice.ts`). Absent = not observed. */
  readonly liveSlices?: readonly LiveSlice[];
  /** The labels of a host with SELinux (`selinux.ts`). Absent = no SELinux, or not observed. */
  readonly selinux?: SelinuxObservation;
}

/**
 * THE OLDEST polkit THAT READS THE RENDERED RULE. `render/agent_authorization.ts` renders a
 * JavaScript `/etc/polkit-1/rules.d/*.rules` file — the only form that can match the enumerated
 * instance names — and polkit reads that form from 0.106. 0.105 (Ubuntu 22.04's `policykit-1`)
 * reads only `.pkla` files and IGNORES the rule silently: runs still start (socket activation
 * asks polkit nothing), but every stop the daemon sends is denied, so any run that does not exit
 * by itself quarantines its site until RuntimeMaxSec. Refused by name instead of discovered.
 */
export const POLKIT_JS_RULES_FLOOR = 106;

/**
 * `pkaction --version` → one comparable number: `pkaction version 0.105` → 105, `… 0.120` → 120,
 * `… 124` → 124 (polkit dropped the `0.` at 121). Null when the text names no version.
 */
export function parsePolkitVersion(text: string): number | null {
  const match = /version\s+(\d+)(?:\.(\d+))?/.exec(text);
  if (!match) return null;
  const major = Number(match[1]);
  if (major === 0) return match[2] === undefined ? null : Number(match[2]);
  return major;
}

export type { AgentLedger, LedgerAccount, LedgerGroup } from './identities';

/* ────────────────────────────────────────────────────────────────────────────────────
 * The actions
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * THE ORDER, as a value.
 *
 * §4 of `engineering/SITE_BUILDER_INSTANCES.md` states it as prose — "identities → roots
 * and modes → markers → secrets → rendered files → daemon-reload → vhost validate →
 * retirement" — and prose cannot be checked. RETIRE IS LAST: a lock or an archive rename that
 * fails (EXDEV, a mount point) halts only itself, after the daemon is back and the vhosts
 * reloaded, never with the museum's site builder stopped. Every action carries its phase, `plan()` emits them in this
 * order, and `assertPlanIsCoherent()` refuses a plan whose phases ever decrease. A future
 * step inserted in the wrong place is then a red gate rather than a museum whose unit
 * starts before the directory it is confined to exists.
 */
export const PHASES = ['identity', 'tree', 'link', 'secret', 'quiesce', 'artifact', 'service', 'web', 'retire'] as const;
export type Phase = (typeof PHASES)[number];

const PHASE_ORDER: Readonly<Record<Phase, number>> = Object.freeze(
  Object.fromEntries(PHASES.map((phase, index) => [phase, index])) as Record<Phase, number>,
);

interface ActionBase {
  readonly phase: Phase;
  /**
   * WHY this action is in the plan, as one clause an operator reads in a `check` report.
   * Not decoration: an action with no reason is an action nobody can review before it runs
   * as root, and this whole subsystem exists because six files did things nobody reviewed.
   */
  readonly reason: string;
}

/** `groupadd --system <name>`. Always planned BEFORE the user that names it. */
export interface GroupAction extends ActionBase {
  readonly kind: 'group';
  /** The group's name. `name` in both identity actions, so one field means one thing
   * whichever of the two a report is printing; the USER action's `group` is a different
   * fact (whose primary group it is) and keeps its own name for that reason. */
  readonly name: string;
  readonly argv: readonly string[];
}

/**
 * `useradd --system --gid <group> …`. The `--gid` is not optional and cannot be omitted:
 * see the header, and `deploy/dedalo-ts.service`'s comment above `User=` for the same trap
 * documented on the engine's side of the house.
 */
export interface UserAction extends ActionBase {
  readonly kind: 'user';
  readonly name: string;
  /** The PRIMARY group. The unit's `Group=` names it, so it must exist and must be theirs. */
  readonly group: string;
  /** A SITE identity's supplementary group: its own private group (created before it). */
  readonly supplementary?: string;
  /** `--home-dir`. A site identity's is `/nonexistent`: its HOMEs are per door, bound by its units. */
  readonly home: string;
  readonly shell: string;
  readonly argv: readonly string[];
}

/** What is wrong with a directory the host already has. `create` means it is absent. */
export type DirChange = 'create' | 'owner' | 'mode';

/**
 * One directory, with the owner and mode §3's matrix says it has. Every dir action is a
 * `mkdir -p`: the ancestors this subsystem does not derive (`/etc/dedalo_sites/`, the
 * webspace base) carry no matrix row precisely because they are ordinary root-owned 0755
 * directories, and creating them as a side effect is the honest reading of that.
 */
export interface DirAction extends ActionBase {
  readonly kind: 'dir';
  readonly path: string;
  readonly mode: number;
  readonly owner: string;
  readonly group: string;
  /** The MODES row this directory is — provenance, so a report points at §3 and not a number. */
  readonly modeKey: ModeKey;
  /** Never empty: a directory that is already correct produces no action at all. */
  readonly changes: readonly DirChange[];
}

/**
 * WHERE A FILE'S BYTES COME FROM — and the reason a plan can be printed.
 *
 * `literal` is the only source whose bytes are IN the plan, and they are always bytes a
 * renderer produced from the declaration (or a marker's instance name). The others
 * are recipes: `random` mints, `htpasswd` hashes passwords read at apply time from files
 * this record only NAMES (and leaves the lines of the logins in `keep` as they are), `receipt`
 * is the load receipt of a run that mints a credential (the
 * minted file's identity is filled in when it is written), and `operator` means the provisioner cannot produce this file at
 * all and is waiting for a human to place it.
 */
export type FileContent =
  | { readonly source: 'literal'; readonly body: string }
  | { readonly source: 'random'; readonly bytes: number; readonly encoding: 'base64url' }
  | { readonly source: 'htpasswd'; readonly users: readonly HtpasswdUser[]; readonly keep: readonly string[] }
  | { readonly source: 'receipt'; readonly body: string }
  | { readonly source: 'operator' };

/** One preprod reviewer: a login name, and the root-owned file holding their password. */
export interface HtpasswdUser {
  readonly name: string;
  readonly passwordFile: string;
}

/**
 * `create` — absent, write it. `rewrite` — present and its bytes are not ours. `metadata` —
 * the bytes are right and the owner or mode is not. `awaiting` — it must exist and does
 * not, and only a human can supply it; apply writes NOTHING for one of these.
 */
export type FileDisposition = 'create' | 'rewrite' | 'metadata' | 'awaiting';

/** Why a rendered artifact is being rewritten. Reported by name, because §4 requires the
 * run to SAY which file it reverted rather than quietly reverting it. */
export type DriftKind =
  /** Its bytes disagree with its own stamp: somebody edited the file in place. */
  | 'hand_edited'
  /** Stamped, self-consistent, but not what this declaration renders today. */
  | 'stale'
  /** No stamp at all: the file was replaced wholesale. */
  | 'unstamped'
  /** Stamped for ANOTHER instance — one museum's file standing in another's path. */
  | 'foreign';

export interface FileAction extends ActionBase {
  readonly kind: 'file';
  readonly path: string;
  readonly disposition: FileDisposition;
  readonly content: FileContent;
  readonly mode: number;
  readonly owner: string;
  readonly group: string;
  /**
   * The MODES row, or `null` for the instance marker — which has no row, because §3 is a
   * GATED matrix (a `MODES` key with no row in the document is drift, and a row naming no
   * key is drift too) and this module cannot add one to a document it does not own. Its
   * owner and mode are `MARKER_MODE` below, with the reasoning stated there. The day §5's
   * marker gains a row in §3, that constant becomes a `MODES` key and this `null` goes.
   */
  readonly modeKey: ModeKey | null;
  /** Set when this file is a rendered artifact — the kind names the module that wrote it. */
  readonly artifactKind?: ArtifactKind;
  /** Set only on `rewrite`. */
  readonly drift?: DriftKind;
}

/**
 * One served link — `<webspace>/pre` or `<webspace>/web`, the document root of a vhost.
 *
 * CREATE-IF-ABSENT AND NOTHING ELSE. An existing link points at whatever the daemon last
 * published, and re-pointing it here would silently roll a museum's live site back to an
 * empty placeholder. The provisioner's only job is that the path EXISTS before the web
 * server is reloaded (`render/nginx.ts` says so in as many words: "the webspace and the
 * served links must EXIST before nginx is reloaded"), so a fresh site answers 404 from an
 * empty release store instead of failing the vhost.
 *
 * The target is RELATIVE, matching `build/promote.ts`'s own rule — "so the surface tree
 * stays relocatable" — and it points at the release STORE for the surface, a directory the
 * tree phase has already created and which is owned by the same uid as the link. That last
 * detail is load-bearing under Apache: `Options +SymLinksIfOwnerMatch` follows a link only
 * when link and target share an owner, so a placeholder owned by anyone else would be a
 * 403 on a site nobody had touched.
 *
 * There is no `mode`: a symlink has none that matters, and §3's row for `{pre,web}` writes
 * the mode column as `—` for exactly that reason. `lchown` is the whole of its metadata,
 * and apply must not follow the link while setting it.
 */
export interface SymlinkAction extends ActionBase {
  readonly kind: 'symlink';
  readonly path: string;
  readonly target: string;
  readonly owner: string;
  readonly group: string;
}

/**
 * The steps that are commands. Named rather than left as bare argv so a gate can assert an
 * ORDER (`web_configtest` before `web_reload`) without parsing a command line.
 */
export type ExecStep =
  | 'identity_membership'
  | 'identity_lock'
  | 'daemon_stop'
  | 'legacy_runs_stop'
  | 'quiesce_proof'
  | 'shared_inode_proof'
  | 'normalise_ownership'
  | 'normalise_modes'
  | 'agent_sockets_disable'
  | 'agent_runs_stop'
  | 'web_label_restore'
  | 'daemon_reload'
  | 'agent_slices_realise'
  | 'agent_tmpfiles_create'
  | 'agent_sockets_enable'
  | 'agent_sockets_start'
  | 'agent_sockets_restart'
  | 'unit_enable'
  | 'unit_reset_failed'
  | 'unit_start'
  | 'unit_restart'
  | 'web_configtest'
  | 'web_reload';

/**
 * One command. EVERY exec is fatal on failure, so the gating is done by ORDER and needs no
 * flag: `web_configtest` stands immediately before `web_reload`, and an apply that halts on
 * the first failure therefore cannot reload a broken configuration. One bad vhost takes
 * down every site on the host, this museum's and every other museum's, so that ordering is
 * the single most important property in this file after the identity one.
 */
export interface ExecAction extends ActionBase {
  readonly kind: 'exec';
  readonly step: ExecStep;
  readonly argv: readonly string[];
  /**
   * THE DIRECTORY THE COMMAND RUNS IN, when it works over a declared tree (RCX-113). The argv
   * then names that tree `.` and never by path: apply reaches the directory one real component
   * at a time and the command inherits it as its working directory, so a link swapped in above
   * it cannot send a root `chown -R` or `find` somewhere else. Law 5 of `assertPlanIsCoherent`
   * refuses an argv that names a declared tree by path.
   */
  readonly in?: string;
  /**
   * A path whose ABSENCE makes a failure of this command a skip rather than a halt — for the
   * ownership normalisation, which runs over a declared site's workspace that may not have
   * been created yet (a site is declared before the museum creates it).
   */
  readonly absentOk?: string;
  /**
   * The exit codes that mean SUCCESS, when [0] is not the whole answer — the quiesce proof's
   * `pgrep`, whose 1 ("no process matched") is the fact it exists to establish, and whose 0
   * (a process of that uid is still alive) must halt the run before anything is re-owned; and
   * the quiesce's `systemctl stop`, whose 5 ("unit not loaded") means nothing can be running.
   */
  readonly succeedsOn?: readonly number[];
}

/**
 * A TREE MOVED ASIDE, never deleted (LEAD-1b): the retired shared agent HOME, a removed
 * site's agent state. Renamed — never copied — so it must stay on ITS OWN FILESYSTEM:
 *
 *   - `beside`: to `<from>.retired-<utc>` in its own parent (remove.ts `retiredName`, the one
 *     archived spelling). The retired shared HOME is archived so: `roots.home` may be declared
 *     on any volume, and a rename into `retiredDir` (under the state dir) would be EXDEV there;
 *   - `into`: to `<dir>/<stem>.<utc>` — a removed site's state, whose `<agentStateRoot>` and
 *     `retiredDir` are siblings under the state dir.
 *
 * CLOSED FIRST: apply re-owns and re-modes the directory itself root:root 0700 (`ARCHIVE_MODE`,
 * never recursively) BEFORE the rename — the retired shared HOME is 2770 <svc>:<instance group>,
 * and beside itself it would stay readable to every site identity (whose primary group that is).
 *
 * The instant is apply's, so the plan stays pure. Absent at apply time is a skip.
 */
export interface ArchiveAction extends ActionBase {
  readonly kind: 'archive';
  readonly from: string;
  readonly to: { readonly beside: true } | { readonly dir: string; readonly stem: string };
}

/**
 * A GENERATED AGENT UNIT FILE OF A SITE THAT IS NO LONGER DECLARED — the one file this plan
 * may remove, and only after the polkit rule stopped naming its site and its sockets were
 * disabled (`assertPlanIsCoherent`). Absent at apply time is a skip.
 */
export interface UnlinkAction extends ActionBase {
  readonly kind: 'unlink';
  readonly path: string;
}

/**
 * A TURN HOME REBUILT ROOT'S (S3-HOME, `drivers/agent_identity.ts` TURN_HOME_SKELETON) — phase
 * `quiesce`, after the daemon is stopped and the identity proved to have no process. Planned for
 * EXACTLY the HOMEs the daemon's conformance refuses (`turnHomeShapeProblems`, the one predicate):
 * the pre-S3 identity-owned HOME, and any S3 HOME that has drifted (a stray entry, a planted
 * `.config/git`, a `state/` that is a link) — so no refused HOME is left refused.
 *
 * The old HOME may hold anything a turn planted (`~/.gitconfig`, `~/.config/git`,
 * `~/.bunfig.toml`, links). So it is NEVER RE-OWNED IN PLACE (a chown or chmod walk over an
 * agent-planted tree is the walk a swapped component redirects): apply builds the skeleton at
 * `staging` (`<s<k>>/turn.next`, in root's 0755 site directory), moves the CLI's STATE into it by
 * RENAME (`carry`, an allowlist — a real entry of the expected type owned by the identity, every
 * directory above it the identity's real directory; a link or a foreign entry is not carried,
 * and is named), closes the old HOME root:root 0700 (not recursively) and renames it into
 * `retired.dir` (`<agentStateRoot>/retired`, the same filesystem — proved before anything moves)
 * as `<stem>.<utc>`, then renames `staging` to `home`. Nothing is copied and nothing is deleted.
 * `turn.next` present with `home` absent is the one crash state, and the next apply resumes.
 */
export interface TurnHomeRebuildAction extends ActionBase {
  readonly kind: 'turn_home_rebuild';
  readonly k: number;
  /** `<agentStateRoot>/s<k>/turn`. */
  readonly home: string;
  /** `<agentStateRoot>/s<k>/turn.next`. */
  readonly staging: string;
  /** The site identity: owner of `state/` and the only owner whose entries are carried. */
  readonly identity: string;
  readonly group: string;
  /** Where the old HOME is archived: `<dir>/<stem>.<utc>` (`layout.agentArchiveDir`, `s<k>-turn`). */
  readonly retired: { readonly dir: string; readonly stem: string };
  readonly carry: readonly TurnHomeCarry[];
}

export type Action =
  | GroupAction
  | UserAction
  | DirAction
  | FileAction
  | SymlinkAction
  | ExecAction
  | ArchiveAction
  | UnlinkAction
  | TurnHomeRebuildAction;

/* ────────────────────────────────────────────────────────────────────────────────────
 * The few constants this module owns, and why each is here rather than in layout.ts
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * THE MARKER FILE'S OWNER AND MODE — a NAMED EXEMPTION, not an oversight.
 *
 * `MODES` is the executable copy of §3, and that table is gated in BOTH directions: a
 * `MODES` key with no row is drift, and a row naming no key is drift. §3 has no row for
 * §5's marker, so adding one to `MODES` from here would redden the document gate, and
 * editing the document is not this module's to do. The mode is therefore declared here,
 * once, with its reasoning, and the day the marker earns a row in §3 this constant becomes
 * a `MODES` key and the `modeKey: null` above disappears with it.
 *
 * ROOT-OWNED on purpose. The marker is the root's claim about WHOSE it is; a claim the
 * daemon can rewrite is not a claim. World-readable because the daemon must read it at
 * boot from inside a 0700 agent HOME it owns — the enclosing directory is what actually
 * limits who ever sees it.
 */
export const MARKER_MODE = Object.freeze({ owner: 'root', group: 'root', mode: 0o644 });

/**
 * HOW A SERVICE TOKEN IS MINTED. 32 bytes of CSPRNG, base64url — 43 characters, which
 * clears `src/config.ts`'s `SERVICE_TOKEN` minimum of 32 with room to spare, and contains
 * no character that needs quoting in an env file, a systemd unit or a shell.
 *
 * The plan states the RECIPE and never the value: `plan()` is pure, so it could not draw a
 * random number even if that were a good idea, and a token in a printable plan would be a
 * token in a ticket. `apply` draws the bytes, writes the file 0600 root:root, and prints
 * nothing.
 */
export const SERVICE_TOKEN_BYTES = 32;

/** Debian and RHEL both ship it; overridable per host through `HostState.nologinShell`. */
const DEFAULT_NOLOGIN_SHELL = '/usr/sbin/nologin';

/** The web server's systemd unit, when the observer did not say. */
const DEFAULT_WEB_UNITS: Readonly<Record<'nginx' | 'apache', string>> = Object.freeze({
  nginx: 'nginx',
  apache: 'apache2',
});

/**
 * THE WEB SERVER'S UNIT, ONE ANSWER FOR EVERY VERB THAT RELOADS IT (RCZ-204): what the host's
 * observer saw (`apache2` on Debian, `httpd` on RHEL — `apply.ts` `observeWebServer`), else the
 * default. `plan()` and `removalPlan()` both ask HERE: a second, private default in removal
 * planned `systemctl reload apache2` on an httpd host, which halted a decommission half way and
 * let its re-run report "decommissioned" without ever reloading.
 */
export function webServerUnitFor(layout: Pick<InstanceLayout, 'webServer'>, observed: string | undefined): string {
  return observed ?? DEFAULT_WEB_UNITS[layout.webServer];
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * plan()
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * THE WHOLE RUN, AS A LIST — ordered, complete, and empty when the host already agrees.
 *
 * It throws rather than returning a broken plan. A refusal here refuses ONE INSTANCE: the
 * fleet loader catches it, reports that museum by name, and carries on with the rest, so a
 * malformed or hostile-looking host state can never abort provisioning for every museum on
 * the box. What refuses:
 *
 *   - a root that exists, holds something, and does not declare itself this instance's
 *     (§5's marker law — the one rule standing between a mistyped `webspace_base` and
 *     another museum's live site tree);
 *   - a FILE where a directory must be, or a directory where a served link must be — both
 *     are destructive to repair automatically, and neither is this tool's decision;
 *   - a site whose declared webspace changed while its releases are still in the old one
 *     (`assertNoStrandedWebspace`), and a declared certificate or key that is not on the host
 *     (`assertDeclaredCertificatesExist`) — either would take a published site off the air;
 *   - a plan that came out incoherent (`assertPlanIsCoherent`): a user before its group, a
 *     `useradd` without `--gid`, a deletion, a reload before its configtest, a secret
 *     planned for rewrite.
 */
export function plan(
  layout: InstanceLayout,
  manifest: InstanceManifest,
  host: HostState,
): Action[] {
  const actions: Action[] = [];
  const agents = agentPlan(layout, host);
  assertNoStrandedWebspace(layout, host.entries[layout.siteTablePath]?.content, host.publishedWebspaces);
  assertDeclaredCertificatesExist(layout, host);
  const rendered = renderAll(layout, manifest, agents.facts);
  const load = loadState(layout, host, rendered, agents);

  actions.push(...identityActions(layout, host, agents));
  actions.push(...treeActions(layout, host, agents));
  actions.push(...linkActions(layout, host));
  actions.push(...labelActions(host));
  actions.push(...secretActions(layout, host));
  actions.push(...quiesceActions(layout, host, agents));
  // The artifacts are planned against the host AS THE REBUILDS LEAVE IT: a rebuilt turn HOME
  // holds the skeleton's directories and nothing else, so its `.gitconfig` is written after —
  // whatever the old HOME held there (identical bytes included) went to the archive with it.
  actions.push(...artifactActions(layout, rendered, afterTurnHomeRebuilds(layout, host, agents), agents));
  actions.push(...htpasswdActions(layout, host, load));
  actions.push(...serviceActions(layout, host, actions, agents, load));
  actions.push(...webActions(layout, host, actions, load));
  actions.push(...certificateNotices(layout, host));
  // LAST: a retirement that fails (a lock, an archive rename) halts only itself — the daemon
  // is already started and the vhosts reloaded, and a re-run retries exactly what is left.
  actions.push(...retireActions(layout, host, agents));

  // FIRST OF ALL, and known only last: the programs whose files this plan changes leave the load
  // receipt before any of those files is touched (`loaded.ts`, law 2).
  actions.unshift(...receiptInvalidation(layout, host, changedConsumers(layout, actions), load));

  assertPlanIsCoherent(actions, layout);
  assertEnabledVhostsExist(actions, layout, host);
  return actions.map(action => Object.freeze(action));
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * What each program has loaded (RDA-092) — `loaded.ts` states the law
 * ──────────────────────────────────────────────────────────────────────────────────── */

/** What the programs hold by the host's receipt, and what they must hold for this declaration. */
interface LoadState {
  readonly recorded: Receipt;
  readonly desired: Record<Consumer, Readonly<Record<string, string>>>;
}

function loadState(layout: InstanceLayout, host: HostState, rendered: readonly Artifact[], agents: AgentPlan): LoadState {
  const groups = [...agents.allocation.identities.values()].map(k => identityNameOf(layout, k));
  const recorded = parseReceipt(host.entries[layout.loadReceiptPath]?.content, layout.instance);
  return {
    recorded,
    desired: desiredReceipt(layout, rendered, groups, credentialPrints(layout, host, recorded.reviewers), host.daemonCode, certificateHoldings(layout, host)),
  };
}

/**
 * The certificate and key files an operator replaces in place (`tls.mode: files`, RDA-1499). A letsencrypt
 * pair is not among them: certbot's own deploy hook reloads the web server at each renewal.
 */
function certificateHoldings(layout: InstanceLayout, host: HostState): Record<string, string> {
  if (layout.serving.prod.tls.mode !== 'files') return {};
  return Object.fromEntries(Object.entries(host.certificateFiles ?? {}).map(([path, print]) => [`${CERTIFICATE_HOLDING}${path}`, print]));
}

/** The credential files as they are now: the unit's (`LoadCredential=`) and the reviewers'. */
function credentialPrints(layout: InstanceLayout, host: HostState, hashedBefore: Receipt['reviewers'] = {}): CredentialPrints {
  const minted = new Set(credentialFiles(layout).filter(file => file.mintable && !host.entries[file.path]).map(file => file.path));
  const printOf = (path: string): string | undefined => {
    if (minted.has(path)) return unreadFingerprint(path);
    const observed = host.entries[path];
    return observed && fileFingerprint(observed);
  };
  const daemon = Object.entries(credentialSources(layout)).flatMap(([key, path]) => {
    const print = printOf(path);
    return print === undefined ? [] : [[`${CREDENTIAL_HOLDING}${key}`, print] as const];
  });
  // CLAIMED ONLY WHEN THIS PLAN MAKES THE FILE (RDA-616): a receipt that named a rotated password
  // file no hash was made from would keep the old password valid for good.
  const { hashed, kept } = managesHtpasswd(layout, host) ? reviewerLines(layout, host) : { hashed: [], kept: [] };
  const reviewers = hashed.map(user => [user.name, printOf(user.password_file) as string] as const);
  // A line that stays was made from the password file on record, if from any: that record stays with it,
  // and it is what tells a file `apply` wrote from the operator's own (`isOperatorsHtpasswd`).
  const stays = Object.entries(hashedBefore).filter(([name]) => kept.includes(name));
  return { daemon: Object.fromEntries(daemon), reviewers: Object.fromEntries([...reviewers, ...stays]) };
}

/** Does this program hold anything other than what is declared (or nothing on record)? */
function owes(load: LoadState, consumer: Consumer): boolean {
  return owedNames(load.recorded, load.desired, consumer).length > 0;
}

/** The programs that must load again because of what THIS plan changes under them. */
function changedConsumers(layout: InstanceLayout, planned: readonly Action[]): Consumer[] {
  const unitDir = layout.unitDir;
  const changes: Record<Consumer, (action: Action) => boolean> = {
    systemd: action => 'path' in action && dirname(action.path) === unitDir && changesBytes(action),
    sockets: action => 'path' in action && dirname(action.path) === unitDir && action.path.endsWith('.socket') && changesBytes(action),
    daemon: action =>
      ('path' in action && (action.path === layout.unitPath || action.path === layout.envFile) && changesBytes(action)) ||
      (action.kind === 'exec' && action.step === 'identity_membership'),
    web: changesServing,
    reviewers: action => 'path' in action && action.path === layout.htpasswd && changesBytes(action),
  };
  return CONSUMERS.filter(consumer => planned.some(changes[consumer]));
}

/** Does this action leave other bytes (or none) at its path? A `metadata` action does not. */
function changesBytes(action: Action): boolean {
  return action.kind === 'unlink' || (action.kind === 'file' && (action.disposition === 'create' || action.disposition === 'rewrite'));
}

/** A vhost written or re-moded, or a link that enables one: the web server must read it again. */
function changesServing(action: Action): boolean {
  if (action.kind === 'symlink') return action.phase === 'web';
  if (action.kind !== 'file' || action.disposition === 'awaiting') return false;
  return action.artifactKind === 'nginx_vhost' || action.artifactKind === 'apache_vhost';
}

/** The receipt as one file action — root's, like the marker, and with no row in §3 either. */
function receiptAction(layout: InstanceLayout, host: HostState, phase: Phase, receipt: Receipt, reason: string): FileAction {
  const body = receiptBody(layout.instance, receipt);
  const settled = settleReceipt(body, () => null) === body;
  return {
    kind: 'file',
    phase,
    path: layout.loadReceiptPath,
    disposition: host.entries[layout.loadReceiptPath] ? 'rewrite' : 'create',
    content: { source: settled ? 'literal' : 'receipt', body },
    ...MARKER_MODE,
    modeKey: null,
    reason,
  };
}

/** Law 2: whatever the receipt still claims for a program about to change is withdrawn first. */
function receiptInvalidation(layout: InstanceLayout, host: HostState, changed: readonly Consumer[], load: LoadState): Action[] {
  const claimed = changed.filter(consumer => load.recorded[consumer] !== undefined);
  if (claimed.length === 0) return [];
  return [
    receiptAction(
      layout,
      host,
      'identity',
      withoutConsumers(load.recorded, claimed),
      `the files of ${claimed.join(', ')} are about to change; if this run stops before they are loaded, the next one must know`,
    ),
  ];
}

/**
 * Law 3: these programs have just loaded what is declared. `load.recorded` minus what this plan
 * withdrew, plus them — so a program whose own load step comes later is not claimed yet.
 */
function receiptCommit(
  layout: InstanceLayout,
  host: HostState,
  planned: readonly Action[],
  load: LoadState,
  phase: 'service' | 'web',
): Action[] {
  const loadedHere: readonly Consumer[] = phase === 'service' ? ['systemd', 'sockets', 'daemon', 'reviewers'] : ['web'];
  const changed = changedConsumers(layout, planned);
  if (!loadedHere.some(consumer => changed.includes(consumer) || owes(load, consumer))) return [];
  // By the web phase the service phase has loaded its own (each step is fatal on failure).
  const done: readonly Consumer[] = phase === 'service' ? loadedHere : CONSUMERS;
  const receipt = withLoaded(withoutConsumers(load.recorded, changed), load.desired, done);
  return [receiptAction(layout, host, phase, receipt, `${loadedHere.join(', ')} loaded what is declared; recorded so a later run can tell`)];
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * The site identities (LEAD-1b)
 * ──────────────────────────────────────────────────────────────────────────────────── */

/** Everything the plan decided about the agent identities and their units, once. */
export interface AgentPlan {
  readonly allocation: IdentityAllocation;
  /** What the renderers are told: slug → k, PID 1's release, the resume epoch. */
  readonly facts: RenderFacts;
  /**
   * A MIGRATION is under way: the retired per-museum agent is still active, or its shared
   * HOME is still on the host. The daemon is stopped for it, workspaces are re-owned, the
   * legacy account locked and the HOME archived.
   */
  readonly migrating: boolean;
  /**
   * The sites whose workspaces are normalised while the daemon is stopped: re-owned to their
   * (new) identity — each with the EARLIER owners whose files become that identity's (the
   * retired per-museum agent, the slug's retired identities, the ordinal the env last bound it
   * to) — and the service user's entries opened to the group (`normalise_modes`). Every site,
   * on the FIRST apply that binds identities (no env binding yet): a workspace from before
   * per-site identities may hold what an agent wrote AS THE SERVICE USER.
   */
  readonly normalise: readonly NormaliseSite[];
  /**
   * The ordinals whose TURN HOME is rebuilt root's (S3-HOME) while the daemon is stopped: the
   * HOME is a directory the daemon's conformance refuses (`turnHomeShapeProblems` — the pre-S3
   * identity-owned shape, or any drift from the skeleton), or a staged `turn.next` stands where
   * no HOME does (an apply that died between staging and swap).
   */
  readonly homeRebuild: readonly number[];
}

export interface NormaliseSite {
  readonly slug: string;
  readonly k: number;
  readonly name: string;
  readonly from: readonly string[];
}

/** The resume epoch the env currently states (0 when absent — a pre-LEAD-1b env). */
function observedEpoch(layout: InstanceLayout, host: HostState): number {
  const content = host.entries[layout.envFile]?.content ?? '';
  const match = /^AGENT_IDENTITY_EPOCH="?(\d+)"?$/m.exec(content);
  return match ? Number(match[1]) : 0;
}

/**
 * The slug → ordinal binding the env on the host currently states (`AGENT_IDENTITIES`, a
 * JSON object rendered as one quoted value), or null when there is none to read (no env, a
 * pre-LEAD-1b env, a value that does not parse — never guessed).
 */
function observedIdentities(layout: InstanceLayout, host: HostState): ReadonlyMap<string, number> | null {
  const content = host.entries[layout.envFile]?.content ?? '';
  const match = /^AGENT_IDENTITIES=(.*)$/m.exec(content);
  if (!match) return null;
  try {
    let value: unknown = JSON.parse(match[1] as string);
    if (typeof value === 'string') value = JSON.parse(value);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const out = new Map<string, number>();
    for (const [slug, k] of Object.entries(value as Record<string, unknown>)) {
      if (typeof k === 'number' && Number.isInteger(k)) out.set(slug, k);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * ALLOCATE, VERIFY, AND DECIDE THE FACTS — see `identities.ts` for the ledger law. Throws
 * (refusing this instance's plan) on an untrustworthy ledger or an unreadable / too-old PID 1.
 */
export function agentPlan(layout: InstanceLayout, host: HostState): AgentPlan {
  const allocation = allocateIdentities(layout, host.agentLedger);
  if (host.pid1Version === null) {
    throw new Error(
      `plan(${layout.instance}): PID 1's systemd release could not be read (systemctl show -p Version). ` +
        `The agent units are rendered for it — a unit file silently ignores a key its systemd does not ` +
        `know — so nothing was planned.`,
    );
  }
  const version = host.pid1Version ?? SYSTEMD_FLOOR;
  if (version < SYSTEMD_FLOOR) throw new Error(`plan(${layout.instance}): ${floorRefusal(version)}`);
  if (host.polkitVersion === null) {
    throw new Error(
      `plan(${layout.instance}): polkit's release could not be read (pkaction --version). The daemon's only ` +
        `authority over its runs — stop and kill — is a JavaScript rules.d rule, which polkit reads from 0.${POLKIT_JS_RULES_FLOOR}. ` +
        `A server or minimal install often lacks polkit altogether: install it (Debian/Ubuntu: \`apt install polkitd\`; ` +
        `RHEL/Fedora: \`dnf install polkit\`) and run the plan again. Nothing was planned.`,
    );
  }
  if (host.polkitVersion !== undefined && host.polkitVersion < POLKIT_JS_RULES_FLOOR) {
    throw new Error(
      `plan(${layout.instance}): polkit is 0.${host.polkitVersion}, which reads only .pkla files and silently ignores the ` +
        `rendered rules.d rule (JavaScript rules arrived in 0.${POLKIT_JS_RULES_FLOOR}; Ubuntu 22.04 ships 0.105). Every stop ` +
        `the daemon sends would be denied and a run that does not exit by itself would quarantine its site until ` +
        `RuntimeMaxSec. Supported hosts: Ubuntu 24.04+, Debian 12+, RHEL 9+. Nothing was planned.`,
    );
  }
  const engineRuntime = engineRuntimeRefusal(layout.daemon.bun, host.selinux, ROOT_COPY.bun);
  if (engineRuntime !== null) throw new Error(`plan(${layout.instance}): ${engineRuntime}\nNothing was planned.`);
  const legacyHome = host.entries[layout.roots.home];
  const envIdentities = observedIdentities(layout, host);
  // A MIGRATION is under way while the legacy agent is active, or while its shared HOME is
  // here and no env on the host has bound the sites yet. The env is written only after the
  // quiesce re-owned every workspace (apply halts at the first failure), so once it binds
  // them and the legacy account is retired, a HOME still present is ONLY an archive still
  // pending (a failed rename): retried by the retire phase, and it neither stops the daemon
  // nor moves the resume epoch again.
  const migrating = allocation.legacyActive || (legacyHome !== undefined && envIdentities === null);
  // WHICH SITES' IDENTITY CHANGED — decided from the HOST, never from what this run creates:
  // an apply that died after `useradd` and before the env was written leaves an active
  // account the next plan would otherwise take as always having been there. A site changed
  // when the env binds it to another ordinal, or does not bind it at all while the ledger
  // holds a retired identity for its slug (a re-declared site whose env was never written).
  const changed = new Set<string>();
  for (const site of layout.sites) {
    const k = allocation.identities.get(site.slug) as number;
    const envK = envIdentities?.get(site.slug);
    if (envK !== undefined ? envK !== k : (allocation.retiredBySlug.get(site.slug)?.length ?? 0) > 0) changed.add(site.slug);
  }
  const current = observedEpoch(layout, host);
  // A token minted under another identity is dropped by the daemon when the epoch moves
  // (sessions/manager.ts); the epoch moves exactly when an identity changed under a site.
  const identityEpoch = Math.max(1, current + (migrating || changed.size > 0 ? 1 : 0));
  const normalise: NormaliseSite[] = [];
  // The FIRST binding (the env on the host binds no identity yet) normalises every site too:
  // from 2026-07-15 to 2026-09-05 a turn and git ran AS THE SERVICE USER under its unit's
  // UMask=0027, so a workspace of that era holds svc-owned 2750 directories and 0640 files —
  // `.git` among them, which `applySharedModes` never walks — and a host that never had the
  // per-museum agent reaches LEAD-1b with no migration to trigger it. Without this the site's
  // identity cannot create `.git/index.lock` (every turn's commit fails) nor write a file of
  // its own past.
  // Only a workspace that EXISTS: a fresh install has none, and nothing to normalise.
  const firstBinding = envIdentities === null;
  for (const site of layout.sites) {
    const workspaceExists = host.entries[join(layout.roots.workspaces, site.slug)] !== undefined;
    if (!migrating && !changed.has(site.slug) && !(firstBinding && workspaceExists)) continue;
    const k = allocation.identities.get(site.slug) as number;
    const name = identityNameOf(layout, k);
    const envK = envIdentities?.get(site.slug);
    const from = new Set<string>([
      ...(allocation.legacyExists ? [layout.identity.agentUser] : []),
      ...(allocation.retiredBySlug.get(site.slug) ?? []),
      ...(envK !== undefined && envK !== k && knownIdentity(host, layout, envK) ? [identityNameOf(layout, envK)] : []),
    ]);
    from.delete(name);
    normalise.push(Object.freeze({ slug: site.slug, k, name, from: Object.freeze([...from].sort()) }));
  }
  const resolved = host.resolvedPaths ?? {};
  for (const [label, declared] of [
    ['engine.bun_bin', layout.daemon.bun],
    ['engine.checkout_dir (its shim)', join(layout.daemon.workingDirectory, SHIM_RELATIVE)],
  ] as const) {
    const real = resolved[declared];
    if (real !== undefined && real !== declared) {
      throw new Error(
        `plan(${layout.instance}): ${label} resolves through a symlink — '${declared}' is '${real}'. Every agent ` +
          `unit's ExecStart is compared with the daemon's own runtime and shim, which the kernel reports resolved, ` +
          `so every confined run would be refused as nonconformant. Declare the resolved path. Nothing was planned.`,
      );
    }
  }
  const homeRebuild: number[] = [];
  for (const site of layout.sites) {
    const k = allocation.identities.get(site.slug) as number;
    const homePath = agentHomeFor(layout.agentStateRoot, k, 'turn');
    const home = host.entries[homePath];
    const staging = host.entries[turnHomeStagingPath(layout.agentStateRoot, k)];
    if (staging !== undefined && staging.type !== 'dir') {
      throw new Error(
        `plan(${layout.instance}): a ${staging.type} stands at '${turnHomeStagingPath(layout.agentStateRoot, k)}', where ` +
          `only a staged turn HOME may be (S3-HOME). Root's site directory holds nothing else; an operator must ` +
          `inspect it. Nothing was planned.`,
      );
    }
    // ONE PREDICATE REFUSES AND REPAIRS: a HOME the daemon's conformance would refuse
    // (`turnHomeShapeProblems` — the pre-S3 identity-owned HOME, a stray entry, a planted
    // `.config/git`, a `state/` that is a link …) is rebuilt; a HOME that is not a directory at
    // all is dirAction's refusal, never a rename root performs on whatever stands there.
    const refused = home !== undefined && home.type === 'dir' && plannedTurnHomeProblems(layout, host, k, homePath).length > 0;
    // The crash state: staged, not swapped.
    const resume = home === undefined && staging !== undefined;
    if (refused || resume) homeRebuild.push(k);
  }
  return Object.freeze({
    allocation,
    facts: Object.freeze({
      agentIdentities: allocation.identities,
      systemdVersion: version,
      identityEpoch,
      awaitedCertificates: sitesAwaitingCertificate(layout, host.certificates),
    }),
    migrating,
    normalise: Object.freeze(normalise),
    homeRebuild: Object.freeze(homeRebuild.sort((a, b) => a - b)),
  });
}

/** `host` with every rebuilt turn HOME's observed contents removed (the rebuild archives them). */
function afterTurnHomeRebuilds(layout: InstanceLayout, host: HostState, agents: AgentPlan): HostState {
  if (agents.homeRebuild.length === 0) return host;
  const homes = agents.homeRebuild.map(k => agentHomeFor(layout.agentStateRoot, k, 'turn'));
  const entries: Record<string, PathObservation> = {};
  for (const [path, observation] of Object.entries(host.entries)) {
    if (homes.some(home => path === home || path.startsWith(`${home}/`))) continue;
    entries[path] = observation;
  }
  return { ...host, entries };
}

/**
 * The turn HOME of s<k> judged by the daemon's own predicate (`turnHomeShapeProblems`), on what
 * the observer saw: lstat facts by owner NAME, the `.gitconfig`'s bytes (read only from a regular
 * file), and the HOME's listings when observed.
 */
export function plannedTurnHomeProblems(layout: InstanceLayout, host: HostState, k: number, home: string): string[] {
  const identity = identityNameOf(layout, k);
  return turnHomeShapeProblems(home, {
    look(path) {
      const seen = host.entries[path];
      if (seen === undefined) return null;
      const owner = seen.owner ?? '(unobserved)';
      return {
        type: seen.type === 'dir' ? 'dir' : seen.type === 'file' ? 'file' : seen.type === 'symlink' ? 'symlink' : 'other',
        whose: owner === 'root' ? 'root' : owner === identity ? 'identity' : 'other',
        ownerName: `user '${owner}'`,
        mode: (seen.mode ?? 0o7777) & 0o7777,
      };
    },
    // A real directory the observer saw but did not LIST is unknown, never empty: the closed
    // world must not vanish because `observeHost` stopped listing (or a hand-built state lists
    // nothing). A link or an absent dir is named by its own row.
    list: dir =>
      host.turnHomeEntries?.[dir] ?? (host.entries[dir]?.type === 'dir' ? { error: 'its names were not observed' } : null),
    directives(path) {
      const content = host.entries[path]?.content;
      return content === undefined ? { error: 'its bytes were not observed' } : gitconfigDirectives(content);
    },
    identity: `user '${identity}'`,
  });
}

function identityNameOf(layout: InstanceLayout, k: number): string {
  return agentIdentityName(layout.instance, k);
}

/** Does the ledger hold ordinal k's account (so `chown --from=` can name it)? */
function knownIdentity(host: HostState, layout: InstanceLayout, k: number): boolean {
  try {
    const name = identityNameOf(layout, k);
    return (host.agentLedger?.accounts ?? []).some(account => account.name === name);
  } catch {
    return false;
  }
}

/**
 * EVERY PATH `plan()` MAY CONSULT — the observer's shopping list.
 *
 * `observeHost()` cannot guess this, and a guess that came up one path short would produce
 * a plan that re-created a directory that already existed, or reported a settled artifact
 * as absent and rewrote a museum's live vhost. So the module that asks owns the list, and
 * the module that looks reads it from here. The bytes of an artifact are needed (drift is a
 * byte comparison); the bytes of a CREDENTIAL are never needed and must never be read into
 * a `HostState`.
 */
export function observedPaths(
  layout: InstanceLayout,
  manifest: InstanceManifest,
  /**
   * The ordinals the host's ledger already binds (`identities.ts` ledgerOrdinals), so the
   * per-site agent paths — state directories, unit files — are looked at too. Absent, only
   * what the declaration alone names is observed; the plan then (re)asserts the rest.
   */
  identities?: ReadonlyMap<string, number>,
): string[] {
  const paths = new Set<string>();
  for (const entry of treeEntries(layout)) paths.add(entry.path);
  // The retired shared HOME: its PRESENCE is what tells the plan a migration is due, and its
  // marker says WHOSE it is (a pre-LEAD-1b provisioner marked it; a foreign one is refused).
  paths.add(layout.roots.home);
  paths.add(markerPath(layout.roots.home));
  // What systemd-tmpfiles makes in `/run` (the socket folder, the sites' egress gate directories):
  // observed, so a host whose `/run` lost them — or whose earlier state left one the wrong owner,
  // as the older unit's RuntimeDirectory= did — is repaired.
  paths.add(layout.runtimeDir);
  paths.add(layout.agentSocketDir);
  paths.add(join(layout.agentSocketDir, 'egress'));
  for (const [, k] of identities ?? new Map<string, number>()) {
    paths.add(agentStateSiteDir(layout.agentStateRoot, k));
    for (const door of STATEFUL_DOORS) paths.add(agentHomeFor(layout.agentStateRoot, k, door));
    // S3-HOME: every path of the turn HOME's skeleton (lstat facts — whose they are is the
    // question), and the staging directory whose presence alone means a rebuild to resume.
    const turnHome = agentHomeFor(layout.agentStateRoot, k, 'turn');
    for (const row of TURN_HOME_SKELETON) if (row.rel !== '.') paths.add(join(turnHome, row.rel));
    paths.add(turnHomeStagingPath(layout.agentStateRoot, k));
    // The rebuild's archive: its presence, and its device (the rename must not cross one).
    paths.add(layout.agentArchiveDir);
    paths.add(egressDirForSite(layout.agentSocketDir, k));
  }
  for (const root of markedRoots(layout)) paths.add(markerPath(root));
  for (const site of layout.sites) {
    // Each site's WORKSPACE: on the first apply that binds identities, an existing one is
    // normalised (a workspace from before per-site identities — agentPlan `firstBinding`).
    paths.add(join(layout.roots.workspaces, site.slug));
    for (const surface of SURFACES) {
      paths.add(site.linkPath(surface));
      // The ENABLING link. Absent from this list, the plan would see no enabled link on any
      // host and plan one on every run — and, worse, could never see the one case that must
      // stop a run dead: a real file standing where the link belongs.
      paths.add(site.vhostEnabledPaths[surface]);
    }
  }
  // THE ARTIFACTS ARE DERIVED, NEVER LISTED. This function used to enumerate them by hand —
  // unitPath, envFile, siteTablePath, engineFragment, htpasswd, the vhost paths — which is
  // defect 3's exact shape, and it had already been paid for once: the comment that used to
  // sit here recorded that the site table was missing from the list and so was reported
  // absent on every run and rewritten forever. A hand list that is correct today is invisible
  // to every drift comparison; it becomes the defect later, when an artifact is added and
  // this copy is not. So it asks the renderers.
  const facts: RenderFacts | undefined = identities ? { agentIdentities: identities, systemdVersion: SYSTEMD_FLOOR } : undefined;
  for (const artifact of renderAll(layout, manifest, facts)) paths.add(artifact.path);
  paths.add(layout.htpasswd);
  // Not an artifact (no renderer makes it): what each program was last told to load.
  paths.add(layout.loadReceiptPath);
  // The audit FILE, which is not a directory and therefore not in `treeEntries()`. Its
  // absence from this list is the defect this function's own gate caught: an observer that
  // never looked at it reported it missing on every run, and the provisioner re-created a
  // museum's audit trail forever. The list and the reader are one function apart for
  // exactly that reason.
  paths.add(layout.auditFile);
  for (const file of credentialFiles(layout)) paths.add(file.path);
  return [...paths].sort();
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * The sites a declaration used to carry
 * ──────────────────────────────────────────────────────────────────────────────────── */

/** One generated vhost still on this host that no declared site would produce. */
export interface OrphanedVhost {
  /** The absolute path of the file, in the directory it stands in. */
  readonly path: string;
  /** True when it is in the ENABLED directory — the museum is still being served from it. */
  readonly enabled: boolean;
  /**
   * The slug, when the site is STILL DECLARED and only this surface is not served any more
   * (`serving.preprod.enabled: false`, RDA-101). Its webspace is then the live one: retiring
   * the vhost must not touch it.
   */
  readonly declaredSite?: string;
  /** It is the HTTPS copy certbot's Apache installer made of `declaredSite`'s vhost (RDA-626). */
  readonly copy?: true;
}

/**
 * THE VHOSTS THIS HOST STILL HOLDS THAT NO DECLARED SITE WOULD PRODUCE.
 *
 * Three ways to get one (the third is `installerCopies`): a site leaves `sites[]`, or a declared site's draft surface is turned
 * off (`serving.preprod.enabled: false`, RDA-101) — `servedSurfaces` is what "declared" means,
 * the same answer the renderers give.
 *
 * Deleting a site from `sites[]` un-declares it and nothing else. Its two vhosts stay on the
 * host, stay linked into the enabled directory, and stay pointed at a webspace that still
 * holds every release — so the public site goes on answering, indefinitely, with nothing in
 * the declaration saying it exists. Every signal points the other way: the row leaves
 * `sites.json`, no artifact drifts, and `check` reports "converged". That is what makes it
 * dangerous rather than merely incomplete — the operator has every reason to believe the
 * site is gone.
 *
 * IT IS READ OFF THE DIRECTORIES, not out of the previous site table. The table is rewritten
 * by the same run that drops the site, so a memory kept there would last exactly one run and
 * then agree that nothing was wrong. The file names are this instance's own
 * (`<USER_PREFIX><instance>-…`) and each file is STAMPED with the instance that rendered it,
 * so what is on disk is a permanent record of every site this declaration ever provisioned,
 * and the answer is the same on the hundredth run as on the first. The name only selects a
 * candidate; the stamp decides (`isOrphanOf`).
 *
 * IT IS REPORTED AND NEVER ACTED ON. Removing one would be a deletion, and this provisioner
 * does not delete — `provision remove` archives, and it works on a whole tenancy. So the
 * answer is a loud, specific notice naming every file, and a non-zero run. `provision remove`
 * reads the SAME census and REFUSES while it is non-empty (RCZ-055): a decommission that
 * reported "decommissioned" with a dropped site still served would be the last verb ever to
 * look at it. The retirement by hand is `cli.ts` `orphanRemedyLines` — and it ends with the
 * file OUT of these directories (RCZ-174): a stamped file left in `sites-available` is still a
 * candidate here, enabled or not, so a remedy that only removed the link never converged.
 *
 * An observer that did not list the directories (a hand-built `HostState` in a gate) yields
 * nothing: "I did not look" must not read as "there were none", but it must not read as a
 * refusal either — this is a notice, and the plan around it is unaffected.
 */
/** The two observed facts the orphan census reads — all of `HostState` it needs, so `remove` (RCZ-055)
 * feeds it the same listing and stamps `apply` does without observing a whole host. */
export type VhostCensus = Pick<HostState, 'vhostDirEntries' | 'vhostStamps' | 'danglingVhostLinks' | 'certificates'>;

export function orphanedVhosts(layout: InstanceLayout, host: VhostCensus): OrphanedVhost[] {
  const listing = host.vhostDirEntries;
  if (!listing) return [];

  const served = servedSurfaces(layout);
  const ours = vhostNames(layout, served);
  const turnedOff = vhostNames(layout, SURFACES.filter(surface => !served.includes(surface)));
  const copies = installerCopies(layout, host, ours);
  const isOrphan = (dir: string, name: string): boolean =>
    isDanglingLinkOf(turnedOff, host, dir, name) || isOrphanOf(layout, host, dir, name, ours);
  // A stamp says a provisioner wrote it: then it is somebody's vhost of that name, never a copy.
  const isCopy = (dir: string, name: string): boolean => copies.has(name) && host.vhostStamps?.[join(dir, name)] === undefined;

  return Object.entries(listing)
    .flatMap(([dir, names]) => [
      ...names.filter(name => isOrphan(dir, name)).map(name => orphanAt(layout, dir, name, turnedOff.get(name))),
      ...names.filter(name => isCopy(dir, name)).map(name => Object.freeze({ ...orphanAt(layout, dir, name, copies.get(name)), copy: true as const })),
    ])
    .sort((a, b) => byPath(a.path, b.path));
}

/** certbot's Apache installer names the HTTPS copy of `<name>.conf` like this, beside it. */
const INSTALLER_COPY_SUFFIX = '-le-ssl.conf';

/**
 * THE HTTPS COPIES CERTBOT'S APACHE INSTALLER MAY HAVE LEFT (RDA-626), name → slug. This manual asked
 * for that installer until the provisioner rendered port 443 itself. Such a copy is frozen at the
 * day it was made, and Apache reads it BEFORE our file (`-` sorts before `.`), so the public address
 * is served by it and no apply changes that. Not named while the certificate is awaited: the copy is
 * then the only HTTPS the site has.
 */
function installerCopies(layout: InstanceLayout, host: VhostCensus, ours: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  if (layout.webServer !== 'apache') return new Map();
  const awaited = sitesAwaitingCertificate(layout, host.certificates);
  const served = layout.sites.filter(site => productionCertificate(layout, site) !== null && !awaited.has(site.slug));
  return new Map(
    served
      .map(site => [basename(site.vhostPaths.prod).replace(/\.conf$/, INSTALLER_COPY_SUFFIX), site.slug] as const)
      .filter(([name]) => !ours.has(name)),
  );
}

function orphanAt(layout: InstanceLayout, dir: string, name: string, declaredSite: string | undefined): OrphanedVhost {
  return Object.freeze({
    path: join(dir, name),
    enabled: dir === layout.vhostEnabledDir,
    ...(declaredSite !== undefined ? { declaredSite } : {}),
  });
}

function byPath(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** A link left behind for a surface the declaration turned off: its file is gone, the name is ours. */
function isDanglingLinkOf(turnedOff: ReadonlyMap<string, string>, host: VhostCensus, dir: string, name: string): boolean {
  return turnedOff.has(name) && (host.danglingVhostLinks ?? []).includes(join(dir, name));
}

/** The vhost file names of these surfaces, for every declared site → its slug. */
function vhostNames(layout: InstanceLayout, surfaces: readonly Surface[]): ReadonlyMap<string, string> {
  return new Map(
    layout.sites.flatMap(site =>
      surfaces.flatMap(surface => [
        [basename(site.vhostPaths[surface]), site.slug] as const,
        [basename(site.vhostEnabledPaths[surface]), site.slug] as const,
      ]),
    ),
  );
}

/**
 * ONE LISTED NAME: an undeclared vhost THIS instance wrote? Another museum's vhosts, an
 * operator's own and the web server's defaults all live in these directories. The NAME selects
 * (this instance's generated prefix, `.conf`, not a declared site's); the STAMP inside proves
 * (RCY-286): a prefix is not ownership — instance `ab-x`'s files start `dedalo-site-ab-`, and
 * reporting them would tell `ab`'s operator to retire a live museum's site by hand. A file with
 * no readable stamp is not provably ours, and is not spoken about.
 */
function isOrphanOf(layout: InstanceLayout, host: VhostCensus, dir: string, name: string, ours: ReadonlyMap<string, string>): boolean {
  const prefix = `${USER_PREFIX}${layout.instance}-`;
  if (!name.startsWith(prefix) || !name.endsWith('.conf') || ours.has(name)) return false;
  return host.vhostStamps?.[join(dir, name)] === layout.instance;
}

/**
 * Does this action change the host? False for exactly one disposition — `awaiting`, which
 * is the plan telling an operator that a file it cannot create is missing. `check` uses it
 * to answer "will this run do anything", and the idempotence gate uses it to assert that a
 * settled host produces nothing that writes.
 */
export function changesTheHost(action: Action): boolean {
  return !(action.kind === 'file' && action.disposition === 'awaiting');
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * Phase 1 — identities
 * ──────────────────────────────────────────────────────────────────────────────────── */

function identityActions(layout: InstanceLayout, host: HostState, agents: AgentPlan): Action[] {
  const actions: Action[] = [];
  const { user, group } = layout.identity;
  const shell = host.nologinShell ?? DEFAULT_NOLOGIN_SHELL;

  // THE GROUP FIRST, ALWAYS — and separately, never as `useradd --user-group`. The unit
  // states `Group=` explicitly (a museum's daemon must not inherit whatever primary group
  // a distro decided to give it), so the group has to exist as a named thing whether or
  // not the user is being created in the same run: an ADOPTED identity often names a user
  // that already exists beside a group that does not.
  if (!host.groups.includes(group)) {
    actions.push({
      kind: 'group',
      phase: 'identity',
      name: group,
      argv: ['groupadd', '--system', group],
      reason:
        `the unit's Group= names '${group}', and systemd fails a unit whose group does not ` +
        `exist before the daemon is ever executed`,
    });
  }

  if (!host.users.includes(user)) {
    actions.push({
      kind: 'user',
      phase: 'identity',
      name: user,
      group,
      // No HOME: the daemon needs none (its unit sets ProtectHome=, and nothing it runs
      // reads one), and the per-museum agent HOME it used to share is retired (LEAD-1b).
      home: '/nonexistent',
      shell,
      argv: [
        'useradd',
        '--system',
        '--gid',
        group,
        '--home-dir',
        '/nonexistent',
        '--no-create-home',
        '--shell',
        shell,
        '--comment',
        `Dedalo site builder instance ${layout.instance}`,
        user,
      ],
      reason: `instance '${layout.instance}' runs as its own uid, and '${user}' does not exist yet`,
    });
  }

  // ONE IDENTITY PER DECLARED SITE (LEAD-1b, identities.ts): its private group, then the
  // account (primary group = the instance group, so the shared tree is unchanged;
  // supplementary = its private group; GECOS = the slug it is bound to — the ledger), then
  // the service user joins the private group (the egress sockets' group). NEVER the retired
  // per-museum agent: that account is only ever locked.
  for (const identity of agents.allocation.created) {
    // A private group that already exists (an apply that died between groupadd and useradd)
    // was verified and is ADOPTED: `groupadd` on it exits 9 and would wedge every later apply.
    if (!identity.groupExists) {
      actions.push({
        kind: 'group',
        phase: 'identity',
        name: identity.name,
        argv: ['groupadd', '--system', identity.name],
        reason: `site '${identity.slug}' (s${identity.k}) needs its private group before its identity`,
      });
    }
    actions.push({
      kind: 'user',
      phase: 'identity',
      name: identity.name,
      group,
      supplementary: identity.name,
      home: '/nonexistent',
      shell,
      argv: [
        'useradd',
        '--system',
        '--gid',
        group,
        '--groups',
        identity.name,
        '--home-dir',
        '/nonexistent',
        '--no-create-home',
        '--shell',
        shell,
        '--comment',
        identityGecos(identity.slug),
        identity.name,
      ],
      reason:
        `every agent run of site '${identity.slug}' runs as its own uid (s${identity.k}` +
        `${identity.redeclared ? ', a NEW ordinal: the slug was removed once and ordinals are never reused' : ''})`,
    });
    actions.push(membership(layout, identity.name));
  }
  // A private group an EXISTING identity lacks (created by hand, or half a run ago).
  for (const name of agents.allocation.missingPrivateGroups) {
    actions.push({
      kind: 'group',
      phase: 'identity',
      name,
      argv: ['groupadd', '--system', name],
      reason: `the identity '${name}' has no private group — its egress sockets would have no group of their own`,
    });
    actions.push({
      kind: 'exec',
      phase: 'identity',
      step: 'identity_membership',
      argv: ['gpasswd', '-a', name, name],
      reason: `'${name}' must be a member of its own private group`,
    });
    actions.push(membership(layout, name));
  }
  for (const name of agents.allocation.missingServiceMembership) actions.push(membership(layout, name));

  return actions;
}

/** `gpasswd -a <service user> <private group>`: the daemon may chgrp that site's gate to it. */
function membership(layout: InstanceLayout, privateGroup: string): ExecAction {
  return {
    kind: 'exec',
    phase: 'identity',
    step: 'identity_membership',
    argv: ['gpasswd', '-a', layout.identity.user, privateGroup],
    reason:
      `the daemon group-owns this site's egress sockets with '${privateGroup}' (0750/0660), so it must ` +
      `be a member — and nothing else but the site's own identity may be`,
  };
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * Phase 2 — the tree: every directory §3 names, then the markers
 * ──────────────────────────────────────────────────────────────────────────────────── */

interface TreeEntry {
  readonly path: string;
  readonly modeKey: ModeKey;
  readonly what: string;
}

/**
 * EVERY DIRECTORY THIS INSTANCE OWNS, parents before children.
 *
 * The order is the creation order and is not incidental: `mkdir -p` on a child would
 * create its parent with the ambient umask, so `secrets/` created before `configDir` would
 * leave `/etc/dedalo_sites/instances/<i>/` at whatever 0755 root:root happened to mean —
 * which is correct by luck, and `.releases/` under a webspace is the case where the luck
 * runs out (it must be 2750 SU:WG, and an implicit parent would be 0755 root:root).
 *
 * What is in `/run` is NOT in the list: systemd-tmpfiles makes it, at every boot and on apply
 * (`tmpfilesWritablePaths`). Every entry of `ReadWritePaths=` must exist when the unit starts, and
 * the completeness check at the bottom of this function is what guarantees no entry of that set
 * is ever missing from these two. A path that is in the unit's writable set and in no directory action is
 * precisely the EROFS-at-publish-time defect this subsystem was built to delete.
 */
function treeEntries(layout: InstanceLayout): TreeEntry[] {
  const entries: TreeEntry[] = [
    { path: layout.configDir, modeKey: 'configDir', what: 'the instance config directory' },
    { path: layout.secretsDir, modeKey: 'secretsDir', what: 'the credential directory' },
    { path: layout.stateDir, modeKey: 'stateDir', what: 'the parent of the state roots' },
    { path: layout.roots.workspaces, modeKey: 'workspaces', what: 'the workspaces root' },
    { path: layout.roots.audit, modeKey: 'auditDir', what: 'the audit directory' },
    // LEAD-1b: root's agent state root (each site's HOMEs come per identity, below) and the
    // archive the retired shared HOME and a removed site's state are moved into.
    { path: layout.agentStateRoot, modeKey: 'agentStateRoot', what: 'the agent state root' },
    { path: layout.retiredDir, modeKey: 'retired', what: 'the archive of retired agent state' },
    // S3-HOME: the archive of rebuilt turn HOMEs, under the agent state root (every unit masks it).
    { path: layout.agentArchiveDir, modeKey: 'retired', what: 'the archive of rebuilt turn HOMEs' },
  ];

  for (const site of layout.sites) {
    entries.push({
      path: site.webspace,
      modeKey: 'webspace',
      what: `site '${site.slug}'s webspace`,
    });
    // The release STORE itself, spelled from a derived path rather than from the literal
    // `.releases` — layout.ts owns that name, and a second spelling of it here would be a
    // second owner of the one directory that must never be served.
    entries.push({
      path: releaseStore(site),
      modeKey: 'releases',
      what: `site '${site.slug}'s release store`,
    });
    for (const surface of SURFACES) {
      entries.push({
        path: site.releasesDir(surface),
        modeKey: 'releases',
        what: `site '${site.slug}'s ${surface} release store`,
      });
    }
  }

  // THE COMPLETENESS CHECK, on the structure and not on the host: every path the unit will
  // make writable must be a directory this plan creates. It is asserted here rather than in
  // a test because it must hold for EVERY declaration, including the one a museum writes
  // tomorrow with a root override nobody anticipated.
  // The one exception is `/run`'s: a path systemd-tmpfiles creates from the rendered agent
  // tmpfiles.d file (applied by `agent_tmpfiles_create` before the daemon starts, and at every
  // boot before any service). The plan does NOT mkdir it: one maker, the one that also runs at
  // boot (layout.ts `tmpfilesWritablePaths`).
  const planned = new Set([...entries.map(entry => entry.path), ...tmpfilesWritablePaths(layout)]);
  for (const writable of readWritePaths(layout)) {
    if (!planned.has(writable)) {
      throw new Error(
        `plan(${layout.instance}): '${writable}' is in the unit's ReadWritePaths= and in no ` +
          `directory action. ` +
          `Under ProtectSystem=strict systemd fails a unit whose writable set names a path ` +
          `that does not exist — and a '-' prefix would hide it until the museum's first ` +
          `publish failed as EROFS. Nothing was planned.`,
      );
    }
  }

  return entries;
}

/** `<webspace>/.releases` — the parent of both surface stores, derived, never spelled. */
export function releaseStore(site: SiteLayout): string {
  return dirname(site.releasesDir('prod'));
}

/**
 * THE ROOTS THAT CARRY A MARKER (§5). The daemon's state roots (workspaces, audit — the
 * retired shared agent HOME no longer counts: it is archived, never written) and every webspace: exactly
 * the trees where a mistyped path in a declaration would put this instance on top of
 * somebody else's data, and exactly the trees whose destructive operations (a recursive
 * copy over a served tree, the suite's own `rm -rf`) take a root as an ordinary string.
 *
 * EXPORTED because `adopt.ts` stamps the same set. §5 refuses a root that is non-empty and
 * unmarked — which is EVERY root of a pre-instance install — so the claim "this tree is
 * instance <i>'s" has to be made by the one act that is a human saying exactly that, and
 * `provision adopt` is that act. Two lists of which roots carry a marker would be an
 * adopted host with an unmarked webspace: provisioned once, refused forever after.
 */
export function markedRoots(layout: InstanceLayout): string[] {
  return [
    layout.roots.workspaces,
    layout.roots.audit,
    ...layout.sites.map(site => site.webspace),
  ];
}

export function markerPath(root: string): string {
  return join(root, INSTANCE_MARKER);
}

/** The MODES row of each directory of the turn HOME's skeleton (`TURN_HOME_SKELETON`). */
const TURN_HOME_MODE_KEYS: Readonly<Record<string, ModeKey>> = Object.freeze({
  '.': 'agentTurnHome',
  state: 'agentTurnState',
  '.config': 'agentTurnConfig',
});

/**
 * THE AGENT STATE, per declared site k (LEAD-1b): `<stateRoot>/s<k>` (root 0755), and in it
 * one HOME per stateful door — the BUILD HOME the site identity's own, 0700; the TURN HOME
 * root's (S3-HOME): every directory row of `TURN_HOME_SKELETON` (its `.gitconfig` is a
 * rendered artifact). Created right after the identity exists (identity phase), before any
 * unit that binds them is written.
 *
 * A turn HOME in the PRE-S3 shape (or a staged rebuild to resume) gets NO tree action at all:
 * it is rebuilt in the quiesce phase (`TurnHomeRebuildAction`), never re-owned in place.
 */
function agentTreeActions(layout: InstanceLayout, host: HostState, agents: AgentPlan): Action[] {
  const actions: Action[] = [];
  for (const site of layout.sites) {
    const k = agents.allocation.identities.get(site.slug) as number;
    const identity = agentIdentityName(layout.instance, k);
    const siteDir = agentStateSiteDir(layout.agentStateRoot, k);
    const dir = dirAction(layout, host, { path: siteDir, modeKey: 'agentStateSite', what: `site '${site.slug}'s agent state (s${k})` });
    if (dir) actions.push(dir);
    const build = dirAction(
      layout,
      host,
      { path: agentHomeFor(layout.agentStateRoot, k, 'build'), modeKey: 'agentHome', what: `site '${site.slug}'s build HOME` },
      identity,
    );
    if (build) actions.push(build);
    if (agents.homeRebuild.includes(k)) continue;
    const turnHome = agentHomeFor(layout.agentStateRoot, k, 'turn');
    for (const row of TURN_HOME_SKELETON) {
      if (row.type !== 'dir') continue;
      const modeKey = TURN_HOME_MODE_KEYS[row.rel];
      if (modeKey === undefined) {
        throw new Error(`plan(${layout.instance}): the turn HOME row '${row.rel}' has no MODES row. Nothing was planned.`);
      }
      const path = row.rel === '.' ? turnHome : join(turnHome, row.rel);
      const what = row.rel === '.' ? `site '${site.slug}'s turn HOME` : `site '${site.slug}'s turn HOME '${row.rel}'`;
      const action = dirAction(layout, host, { path, modeKey, what }, row.owner === 'identity' ? identity : undefined);
      if (action) actions.push(action);
    }
  }
  return actions;
}

function treeActions(layout: InstanceLayout, host: HostState, agents: AgentPlan): Action[] {
  const actions: Action[] = [];
  const content = markerContent(layout.instance);
  const marked = new Set(markedRoots(layout));

  /**
   * A ROOT IS MARKED THE MOMENT IT EXISTS, NOT AFTER THE WHOLE TREE.
   *
   * The markers used to be appended after every directory action. That left a window in
   * which a root had been created AND FILLED — a webspace gets its `.releases/pre` and
   * `.releases/web` children in this same phase — while still carrying no marker. An apply
   * that died anywhere in that window (a full disk, a killed run, a failed chown) left a
   * non-empty unmarked root, which §5's refusal below then reads as "another instance's
   * tree" on EVERY subsequent run. The museum could never be provisioned again without
   * somebody deleting directories by hand on a live host.
   *
   * Marking each root immediately after its own mkdir closes the window: the root is either
   * absent, or present and already claimed. Its children are created afterwards, so a death
   * between the two leaves an EMPTY marked root, which is exactly the resumable state.
   */
  for (const entry of treeEntries(layout)) {
    const action = dirAction(layout, host, entry);
    if (action) actions.push(action);
    if (marked.has(entry.path)) {
      const markerAction = markerActionFor(layout, host, entry.path, content);
      if (markerAction) actions.push(markerAction);
    }
  }
  actions.push(...agentTreeActions(layout, host, agents));

  // The audit FILE. Created here and chowned to the service user because §3's pairing —
  // root-owned directory, service-user-owned file — is what makes the trail append-only in
  // the filesystem rather than by convention: unlink and rename are permissions on the
  // DIRECTORY. A root-owned directory the daemon could not create a file in would mean no
  // log at all, so the provisioner creates it, once, and NEVER rewrites it afterwards: its
  // content is the record, and a "drifted" audit log is a working one.
  const auditObserved = host.entries[layout.auditFile];
  const auditMode = resolveMode(layout, 'auditFile');
  if (!auditObserved || metadataDrift(auditObserved, auditMode)) {
    actions.push({
      kind: 'file',
      phase: 'tree',
      path: layout.auditFile,
      disposition: auditObserved ? 'metadata' : 'create',
      content: { source: 'literal', body: '' },
      ...auditMode,
      reason:
        `the audit directory is root-owned so the daemon cannot unlink or rename its own ` +
        `log; the file inside it must therefore be created and chowned by the provisioner`,
    });
  }

  return actions;
}

/**
 * The marker action for one root, or null when the root already declares itself correctly.
 * Throws per §5 when the root holds data and does not say it is ours.
 */
function markerActionFor(
  layout: InstanceLayout,
  host: HostState,
  root: string,
  content: string,
): Action | null {
  {
    const path = markerPath(root);
    const observed = host.entries[path];
    const rootObserved = host.entries[root];

    // §5, the refusal that matters: a root that exists, holds something, and does not say
    // it is ours. Refused, never adopted and never overwritten — a path is a claim, and a
    // marker is the directory itself saying whose it is.
    if (rootObserved && rootObserved.empty === false) {
      const found = observed?.content?.trim();
      if (found !== layout.instance) {
        throw new Error(
          `plan(${layout.instance}): '${root}' already holds data and does not declare ` +
            `itself instance ` +
            `'${layout.instance}' (found: ${found ? `'${found}'` : 'no marker'}). This ` +
            `instance would be provisioned on top of another one's tree. Nothing was ` +
            `planned — check the declaration's roots, or mark the directory by hand if it ` +
            `really is this museum's.`,
        );
      }
    }

    if (observed?.content === content && !metadataDrift(observed, MARKER_MODE)) return null;
    return {
      kind: 'file',
      phase: 'tree',
      path,
      disposition: observed ? (observed.content === content ? 'metadata' : 'rewrite') : 'create',
      content: { source: 'literal', body: content },
      mode: MARKER_MODE.mode,
      owner: MARKER_MODE.owner,
      group: MARKER_MODE.group,
      modeKey: null,
      reason: `'${root}' must declare itself instance '${layout.instance}' before the daemon boots`,
    };
  }
}


function dirAction(layout: InstanceLayout, host: HostState, entry: TreeEntry, identity?: string): DirAction | null {
  const expected = resolveMode(layout, entry.modeKey, identity);
  const observed = host.entries[entry.path];

  if (observed && observed.type !== 'dir') {
    throw new Error(
      `plan(${layout.instance}): ${entry.what} must be a directory at '${entry.path}', and ` +
        `the host has a ` +
        `${observed.type} there. Removing it is destructive and is not this tool's ` +
        `decision. Nothing was planned.`,
    );
  }

  const changes: DirChange[] = [];
  if (!observed) changes.push('create');
  if (observed && (observed.owner !== expected.owner || observed.group !== expected.group)) {
    changes.push('owner');
  }
  if (observed && (observed.mode ?? -1) !== expected.mode) changes.push('mode');
  if (changes.length === 0) return null;

  return {
    kind: 'dir',
    phase: 'tree',
    path: entry.path,
    ...expected,
    changes,
    reason: `${entry.what} must be ${expected.owner}:${expected.group} ${octal(expected.mode)}`,
  };
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * Phase 3 — the served links
 * ──────────────────────────────────────────────────────────────────────────────────── */

function linkActions(layout: InstanceLayout, host: HostState): Action[] {
  const actions: Action[] = [];

  for (const site of layout.sites) {
    for (const surface of SURFACES) {
      const path = site.linkPath(surface);
      const observed = host.entries[path];

      // An existing link is the daemon's published state and is left exactly as it is,
      // whatever it points at. Re-pointing it would roll a museum's live site back to an
      // empty placeholder, silently, because a declaration was re-applied.
      if (observed?.type === 'symlink') {
        actions.push(...servedLinkOwner(layout, path, observed));
        continue;
      }

      if (observed) {
        throw new Error(
          `plan(${layout.instance}): site '${site.slug}'s ${surface} document root ` +
            `'${path}' is a ` +
            `${observed.type} on this host and must be a symlink — publishing swaps it with ` +
            `an atomic rename, which cannot replace a directory. Nothing was planned.`,
        );
      }

      actions.push({
        kind: 'symlink',
        phase: 'link',
        path,
        target: relative(site.webspace, site.releasesDir(surface)),
        // §3's symlink row: the service user's, group-owned by the web server's group. The
        // link and its target share an owner so Apache's SymLinksIfOwnerMatch follows it.
        owner: layout.identity.user,
        group: layout.identity.webGroup,
        reason:
          `the ${surface} vhost's DocumentRoot must exist before the web server is ` +
          `reloaded; until the first publish it points at the empty release store`,
      });
    }
  }

  return actions;
}

/**
 * THE LABEL THE HOST'S OWN POLICY GIVES A WEBSPACE, put on it when the web server can read that one
 * and not the one it has (`selinux.ts`, RC1 finding F6). After the tree and the links, so what was
 * made there a moment ago gets it too; run IN the webspace, which is the daemon's.
 */
function labelActions(host: HostState): Action[] {
  return (host.selinux?.webspaces ?? [])
    .filter(({ state }) => state === 'restorable')
    .map(({ webspace }) => ({
      kind: 'exec' as const,
      phase: 'link' as const,
      step: 'web_label_restore' as const,
      argv: ['restorecon', '-R', '.'],
      in: webspace,
      reason: `the web server may not read this webspace's SELinux label, and may read the one the host's policy gives this path`,
    }));
}

/**
 * Its OWNER is not published state: a link that is not the service user's (an adoption that
 * stopped before handing it over) is refused by `SymLinksIfOwnerMatch`, so the site is a 403 —
 * and only the owner is put right.
 */
function servedLinkOwner(layout: InstanceLayout, path: string, observed: PathObservation): Action[] {
  const { user, webGroup } = layout.identity;
  if (observed.owner === user && observed.group === webGroup) return [];
  return [
    {
      kind: 'symlink',
      phase: 'link',
      path,
      target: observed.target ?? '',
      owner: user,
      group: webGroup,
      reason: `the served link must be ${user}:${webGroup}: the web server follows it only when it and its target share an owner; it is not re-pointed`,
    },
  ];
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * Phase 4 — credentials
 * ──────────────────────────────────────────────────────────────────────────────────── */

interface CredentialFile {
  readonly path: string;
  readonly what: string;
  /** Can the provisioner produce this file, or must a human place it? */
  readonly mintable: boolean;
  /** What does not work until a human places it. */
  readonly without: string;
}

const UNIT_WAITS = 'the unit will not start until this file exists';
const REVIEWER_WAITS = 'that reviewer cannot open the drafts until this file exists';
const REVIEWER_KEEPS = 'that reviewer’s login stays as it is on the preview password file until this file exists';

/**
 * EVERY CREDENTIAL FILE THIS DECLARATION NAMES — from all three places it can name one.
 *
 * They are gathered in one function because they get one treatment: the file must EXIST
 * (systemd fails a unit whose `LoadCredential=` source is missing, and nginx answers 500
 * for every preprod request when its `auth_basic_user_file` is not there), and its mode
 * The paths come from `credentialSources(layout)` — the same map `render/unit.ts` renders
 * `LoadCredential=` from and `render/engine_fragment.ts` quotes to the operator — so the file
 * this plan mints is the file the daemon is handed and the file an operator is told to read.
 *
 * The mode must be 0600 root:root WHEN THE PROVISIONER OWNS THE PLACE IT SITS. A credential the
 * declaration puts somewhere else on the host is the operator's placement, and this tool
 * does not chown files outside the directories it derives.
 */
function credentialFiles(layout: InstanceLayout): CredentialFile[] {
  const files: CredentialFile[] = [];
  const seen = new Set<string>();
  const add = (path: string, what: string, mintable: boolean, without = UNIT_WAITS) => {
    if (seen.has(path)) return;
    seen.add(path);
    files.push({ path, what, mintable, without });
  };

  // THE SHARED BEARER. Its path is the same expression `render/engine_fragment.ts` uses —
  // the declaration's own `secrets.SERVICE_TOKEN` if it names one, else the provisioner's
  // canonical place for that key — so the file the fragment tells an operator to `cat` is
  // the file this plan mints. Two spellings of that path would be a pairing that cannot be
  // completed, with both sides looking correct.
  const sources = credentialSources(layout);
  add(
    sources[SERVICE_TOKEN_KEY] as string,
    `the shared bearer '${SERVICE_TOKEN_KEY}' the engine authenticates with`,
    true,
  );

  for (const [key, path] of Object.entries(layout.secrets)) {
    add(path, `the declared credential '${key}'`, false);
  }

  // The Publication API key: the rendered env carries its PATH (`PUBLICATION_API_KEY_FILE`),
  // never its value, so the file has to be there for the daemon to have a key at all.
  const apiKeyFile = sources[PUBLICATION_API_KEY_KEY];
  if (apiKeyFile) add(apiKeyFile, "the Publication API key", false);

  for (const user of preprodUsers(layout)) {
    add(user.password_file, `preprod reviewer '${user.name}'s password`, false, REVIEWER_WAITS);
  }

  return files;
}

function preprodUsers(layout: InstanceLayout): readonly ManifestPreprodUser[] {
  return layout.serving.preprod.auth.users ?? [];
}

function secretActions(layout: InstanceLayout, host: HostState): Action[] {
  const actions: Action[] = [];
  const secretMode = resolveMode(layout, 'secret');
  const { kept } = reviewerLines(layout, host);
  const keepsLogin = new Set(preprodUsers(layout).filter(user => kept.includes(user.name)).map(user => user.password_file));

  for (const file of credentialFiles(layout)) {
    const observed = host.entries[file.path];
    // The provisioner asserts a mode only inside the directory it owns. Elsewhere the
    // placement is the operator's and re-chowning somebody else's file to root:root 0600
    // would break whatever else on the host was reading it.
    const ours = isStrictlyWithin(file.path, layout.secretsDir);

    if (!observed) {
      if (file.mintable) {
        actions.push({
          kind: 'file',
          phase: 'secret',
          path: file.path,
          disposition: 'create',
          content: { source: 'random', bytes: SERVICE_TOKEN_BYTES, encoding: 'base64url' },
          ...secretMode,
          reason:
            `${file.what} does not exist yet; apply mints ${SERVICE_TOKEN_BYTES} random ` +
            `bytes into it and prints nothing`,
        });
      } else {
        actions.push({
          kind: 'file',
          phase: 'secret',
          path: file.path,
          disposition: 'awaiting',
          content: { source: 'operator' },
          ...secretMode,
          reason:
            `${file.what} must be placed by an operator — the provisioner cannot invent a ` +
            `credential, and ${keepsLogin.has(file.path) ? REVIEWER_KEEPS : file.without}`,
        });
      }
      continue;
    }

    // A CREDENTIAL IS NEVER REWRITTEN. Not when it looks wrong, not when it is empty, not
    // when the declaration changed: the value is the museum's, this tool does not hold it,
    // and rotating one is a deliberate operator act. Only the metadata is re-asserted.
    if (ours && metadataDrift(observed, secretMode)) {
      actions.push({
        kind: 'file',
        phase: 'secret',
        path: file.path,
        disposition: 'metadata',
        content: { source: 'operator' },
        ...secretMode,
        reason:
          `${file.what} must be ${secretMode.owner}:${secretMode.group} ` +
          `${octal(secretMode.mode)} — that is what makes LoadCredential worth anything`,
      });
    }
  }

  return actions;
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * Phase 5 — the rendered artifacts, and the one generated file no renderer can produce
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * PHASE 5 — QUIESCE (LEAD-1b, spec §5 steps 4–5). Only while MIGRATING (the retired
 * per-museum agent still active, or its shared HOME still here) or when a site's identity
 * changed under it (a re-declared slug, or an env that binds another ordinal). In order:
 *
 *   1. the daemon is STOPPED (its runs are bound to it and die with it) — ALWAYS, whatever
 *      `is-active` said: a crashed Restart=always daemon in its RestartSec gap reads inactive
 *      and would be restarted mid-walk; `stop` cancels the pending restart (RCY-285);
 *   2. while migrating, every PRE-LEAD-1b transient run of this museum is stopped as root —
 *      `<prefix><uuid>.service`, started by `systemd-run --uid=<agent>`, NOT bound to the
 *      daemon and able to outlive it; the glob is exact-length, so it reaches no other
 *      museum's units;
 *   3. PROOF: no process of any earlier owner, rebuilt identity or the SERVICE USER (the
 *      daemon's own uid) is left (`pgrep -U`, success = exit 1). One that
 *      is HALTS the apply here, before anything is re-owned — a live writer in a workspace
 *      root is about to walk is exactly the race this phase exists to close;
 *   4. PROOF, per workspace: no entry either walk below would change has a SECOND NAME
 *      (`sharedInodeProofArgv`, RCZ-203). A hard link is the one redirect `-P` cannot see —
 *      the same inode under a name inside the workspace and another outside it (the audit
 *      trail, another site's published file) — so a walk that changed it would change the
 *      outside file too. One found HALTS the apply here, naming it, before anything is
 *      re-owned or opened; and both walks match single-link non-directories only
 *      (`-links 1`) besides, so a link planted after the proof is skipped, never followed;
 *   5. each earlier owner's files become the site identity's (`ownershipArgvs`): find(1) `-P`
 *      `-xdev`, `-user <owner>`, directories and SINGLE-LINK entries only, `chown -h` by bare
 *      name via `-execdir` — symlinks changed and never followed, no intermediate component
 *      resolved by path, so neither a component swapped mid-walk nor a hard link can redirect
 *      it out of the workspace. Only the named earlier owners are touched: root's, the
 *      service user's (`.builder/`) and the site's own files stay as they are;
 *   6. the SERVICE USER's entries outside `.builder` are opened to the group, never re-owned
 *      (`normalise_modes`, `svcModesArgv`): what an agent wrote AS the service user before
 *      per-site identities (2750 directories, 0640 files, `.git` included) becomes what the
 *      identity's own UMask=0007 would have made it — directories g+rwx, owner-writable files
 *      g+rw, read-only ones (git objects) left read-only. Not chown: the daemon writes back
 *      only inodes it owns (`util/shared_tree.ts` ForeignOwnerError), so re-owning `site.json`
 *      or `AGENTS.md` to the identity would break every later write of them.
 *
 * Idempotent: a second pass finds nothing to re-own and no process to refuse on.
 */
/** `systemctl`'s exit status for a unit that is not loaded (LSB "not installed"): nothing to stop. */
const SYSTEMCTL_UNIT_NOT_LOADED = 5;

/** The restored trees among this declaration's, each with the uid on its own directory. */
function treesToReclaim(layout: InstanceLayout, host: HostState): { readonly tree: SiteTree; readonly from: RestoredTree }[] {
  return siteTrees(layout, releaseStore).flatMap(tree => {
    const from = host.restoredTrees?.[tree.root];
    return from === undefined ? [] : [{ tree, from }];
  });
}

/** Whose a tree's entries are on this host: `MODES.workspaces` and `MODES.releases` give the group. */
function treeOwners(layout: InstanceLayout, agents: AgentPlan, tree: SiteTree): TreeOwners {
  const { owner: user, group } = resolveMode(layout, tree.kind === 'workspace' ? 'workspaces' : 'releases');
  return { user, group, identity: identityNameOf(layout, agents.allocation.identities.get(tree.slug) as number) };
}

/** RDA-623: the proof over every restored tree first, then the walks (`restored_trees.ts`). */
function reclaimActions(layout: InstanceLayout, host: HostState, agents: AgentPlan): Action[] {
  const trees = treesToReclaim(layout, host);
  const step = (name: ExecStep, tree: SiteTree, argv: readonly string[], reason: string): Action => ({
    kind: 'exec',
    phase: 'quiesce',
    step: name,
    argv,
    in: tree.root,
    absentOk: tree.root,
    reason,
  });
  const what = (tree: SiteTree): string => `site '${tree.slug}'s ${tree.kind === 'workspace' ? 'workspace' : 'release store'}`;
  return [
    ...trees.map(({ tree, from }) =>
      step(
        'shared_inode_proof',
        tree,
        foreignInodeProofArgv(tree, from, treeOwners(layout, agents, tree)),
        `no entry of ${what(tree)} that the walks below would re-own may have a second name (a hard link): it is the ` +
          `same inode as a file elsewhere. One found halts the apply here, named`,
      ),
    ),
    ...trees.flatMap(({ tree, from }) =>
      restoredOwnershipArgvs(tree, from, treeOwners(layout, agents, tree)).map(argv =>
        step(
          'normalise_ownership',
          tree,
          argv,
          `${what(tree)} holds entries of accounts that are not its own (restored from another host, whose numbers ` +
            `they still carry): the daemon, the site's identity and the web server cannot use them`,
        ),
      ),
    ),
  ];
}

function quiesceActions(layout: InstanceLayout, host: HostState, agents: AgentPlan): Action[] {
  const reclaimed = treesToReclaim(layout, host);
  if (agents.normalise.length === 0 && agents.homeRebuild.length === 0 && reclaimed.length === 0) return [];
  // UNCONDITIONAL (RCY-285): `is-active` answers no for a Restart=always daemon waiting out its
  // RestartSec after a crash, and systemd would start it again mid-walk. `stop` cancels that
  // pending restart and exits 0 on an inactive unit; 5 is "not loaded" — no unit, nothing to run.
  const actions: Action[] = [
    {
      kind: 'exec',
      phase: 'quiesce',
      step: 'daemon_stop',
      argv: ['systemctl', 'stop', layout.unitName],
      succeedsOn: [0, SYSTEMCTL_UNIT_NOT_LOADED],
      reason:
        agents.normalise.length + reclaimed.length > 0
          ? `the workspaces are re-owned to their sites' identities, and a live agent run must not race ` +
            `it; the daemon is started again after the rule, the units and the env are in place`
          : `the sites' turn HOMEs are rebuilt root's, and a live agent run must not race it; the daemon is ` +
            `started again once they are in place`,
    },
  ];
  if (agents.migrating) {
    actions.push({
      kind: 'exec',
      phase: 'quiesce',
      step: 'legacy_runs_stop',
      argv: ['systemctl', 'stop', legacyTransientUnitGlob(layout.agentUnitPrefix)],
      reason:
        `a pre-LEAD-1b run (a transient unit of the per-museum agent) is not bound to the daemon and may ` +
        `outlive it; every one of this museum's is stopped before its workspace is re-owned`,
    });
  }
  const rebuilt = agents.homeRebuild.map(k => identityNameOf(layout, k));
  // The SERVICE USER is proved idle too (RCY-285): it is the daemon's uid and owns the
  // workspaces, so it is the writer the stop above must have ended.
  const restored = reclaimed.map(({ tree }) => treeOwners(layout, agents, tree).identity);
  const owners = [...new Set([...agents.normalise.flatMap(site => site.from), ...rebuilt, ...restored, layout.identity.user])].sort();
  for (const owner of owners) {
    actions.push({
      kind: 'exec',
      phase: 'quiesce',
      step: 'quiesce_proof',
      argv: ['pgrep', '-U', owner],
      succeedsOn: [1],
      reason:
        `no process of '${owner}' may still be running while the files it wrote are re-owned or moved; one ` +
        `that is halts the apply here, before anything is changed`,
    });
  }
  // Before the walks below: what a restore left under the old numbers is the service user's, or the
  // identity's, only after this.
  actions.push(...reclaimActions(layout, host, agents));
  // EVERY workspace is proved free of shared inodes BEFORE any of them is walked: a refusal
  // in the second site must not leave the first one half normalised.
  for (const site of agents.normalise) {
    const root = join(layout.roots.workspaces, site.slug);
    actions.push({
      kind: 'exec',
      phase: 'quiesce',
      step: 'shared_inode_proof',
      argv: sharedInodeProofArgv(site.from, layout.identity.user),
      in: root,
      absentOk: root,
      reason:
        `no entry of '${site.slug}' that the walks below would re-own or open may have a second name (a hard ` +
        `link): it is the same inode as a file elsewhere — another site's, the audit trail — and changing it ` +
        `would change that file too. One found halts the apply here, named. Look at what each name is; then, ` +
        `working AS THE ACCOUNT THAT OWNS IT and never as root (an agent writes in this directory, and a name ` +
        `it planted would redirect a root command), remove the extra name or give it its own copy, and apply again`,
    });
  }
  for (const site of agents.normalise) {
    const root = join(layout.roots.workspaces, site.slug);
    for (const owner of site.from) {
      for (const argv of ownershipArgvs(owner, site.name)) {
        actions.push({
          kind: 'exec',
          phase: 'quiesce',
          step: 'normalise_ownership',
          argv,
          in: root,
          absentOk: root,
          reason:
            `site '${site.slug}' now runs as '${site.name}' (s${site.k}); what '${owner}' wrote in its workspace ` +
            `becomes that identity's, so its runs can keep writing it (single-link entries only: a hard link is ` +
            `another file's inode)`,
        });
      }
    }
    for (const argv of svcModesArgvs(layout.identity.user)) {
      actions.push({
        kind: 'exec',
        phase: 'quiesce',
        step: 'normalise_modes',
        argv,
        in: root,
        absentOk: root,
        reason:
          `what an agent wrote in '${site.slug}' as the service user '${layout.identity.user}' before per-site ` +
          `identities (2750 directories, 0640 files — .git included) is opened to the group, so '${site.name}' can ` +
          `commit and edit it; the daemon keeps owning it, and .builder is not entered`,
      });
    }
  }
  for (const k of agents.homeRebuild) {
    const identity = identityNameOf(layout, k);
    const home = agentHomeFor(layout.agentStateRoot, k, 'turn');
    const resume = host.entries[home] === undefined;
    actions.push({
      kind: 'turn_home_rebuild',
      phase: 'quiesce',
      k,
      home,
      staging: turnHomeStagingPath(layout.agentStateRoot, k),
      identity,
      group: resolveMode(layout, 'agentTurnState', identity).group,
      retired: Object.freeze({ dir: layout.agentArchiveDir, stem: `s${k}-turn` }),
      carry: TURN_HOME_CARRY,
      reason: resume
        ? `a rebuild of s${k}'s turn HOME was staged and never swapped in; it is resumed`
        : `s${k}'s turn HOME is not root's skeleton (${plannedTurnHomeProblems(layout, host, k, home)[0] ?? 'drifted'}), so a ` +
          `turn could find configuration a previous turn planted (~/.gitconfig, ~/.config, ~/.bunfig.toml) and ` +
          `the daemon refuses the site; it is rebuilt root's, the CLI state carried into state/, the rest ` +
          `archived root-only — never re-owned in place`,
    });
  }
  return actions;
}

/**
 * THE SERVICE USER'S ENTRIES IN ONE WORKSPACE, OPENED TO THE GROUP — the two argvs, exactly.
 *
 * find(1), `-P` (never follows a link, the starting point included: a workspace that is a
 * link is listed as one and matched by nothing). First the workspace ITSELF (depth 0, a
 * directory of the service user's → g+rwx). Then everything below it (`-mindepth 1`, `-xdev`),
 * `.builder` pruned (the daemon's own state stays 0710/0700/0600), and only the service user's
 * DIRECTORIES (g+rwx) and OWNER-WRITABLE FILES (g+rw): what UMask=0007 makes, where the era's
 * 0027 made 2750/0640 (a read-only git object stays read-only). Below the root, `-execdir` runs
 * each chmod from the entry's own directory on its own name, so no intermediate component is
 * resolved by path (the starting point is kept out of `-execdir`: BSD find runs it from the
 * caller's directory). The starting point is `.`: the action runs IN the workspace (ExecAction
 * `in`), which apply reaches pinned, so the workspace's own path is never resolved by find.
 */
export function svcModesArgvs(serviceUser: string): string[][] {
  const user = ['-user', serviceUser];
  return [
    ['find', '-P', '.', '-maxdepth', '0', ...user, '-type', 'd', '-exec', 'chmod', 'g+rwx', '{}', '+'],
    [
      'find', '-P', '.', '-mindepth', '1', '-xdev',
      '-path', './.builder', '-prune',
      '-o', ...user, '-type', 'd', '-execdir', 'chmod', 'g+rwx', '{}', '+',
      // SINGLE-LINK files only (RCZ-203): a file with a second name is an inode shared with a
      // path outside this workspace, and chmod changes the inode. A directory cannot be hard
      // linked, so the directory branches need no such test (and `-links 1` would match no
      // directory at all).
      '-o', ...user, '-type', 'f', '-links', '1', '-perm', '-u=w', '-execdir', 'chmod', 'g+rw', '{}', '+',
    ],
  ];
}

/**
 * AN EARLIER OWNER'S ENTRIES IN ONE WORKSPACE, RE-OWNED TO THE SITE'S IDENTITY — the two argvs,
 * exactly (RCZ-203). This replaced `chown -R -h -P --from=<owner> <identity> .`: fts never
 * follows a symlink, but a HARD link is no link to it — the same inode under a second name —
 * and `chown -R` re-owned it, handing the file it shares with another site's workspace to this
 * site's identity. find(1) `-P`, the workspace itself first (depth 0, a directory: `-exec` —
 * BSD find would run `-execdir` on the starting point from the caller's directory), then
 * everything below it (`-mindepth 1`, `-xdev`) that the earlier owner owns and that is a
 * DIRECTORY (never hard linked) or has exactly ONE name; `chown -h` (a symlink's own owner,
 * never its target) by bare name from the entry's own directory (`-execdir`).
 */
export function ownershipArgvs(owner: string, identity: string): string[][] {
  const from = ['-user', owner];
  return [
    ['find', '-P', '.', '-maxdepth', '0', ...from, '-type', 'd', '-exec', 'chown', '-h', identity, '{}', '+'],
    [
      'find', '-P', '.', '-mindepth', '1', '-xdev', ...from,
      '(', '-type', 'd', '-o', '-links', '1', ')',
      '-execdir', 'chown', '-h', identity, '{}', '+',
    ],
  ];
}

/**
 * THE PROOF THE TWO WALKS ABOVE DEPEND ON (RCZ-203): no entry either of them would have
 * changed has a second name. Exactly their predicates — an earlier owner's non-directory
 * anywhere (`ownershipArgvs`), the service user's owner-writable file outside `.builder`
 * (`svcModesArgvs`) — with `-links +1`; each one found is PRINTED (the apply's failure detail
 * names it) and `-exec false {} +` makes find exit non-zero, which halts the apply before any
 * walk. Skipping it silently would leave the earlier owner's file unwalkable by the identity
 * with nothing saying why; changing it would change the file it shares an inode with.
 */
export function sharedInodeProofArgv(earlierOwners: readonly string[], serviceUser: string): string[] {
  const terms: string[][] = [
    ...earlierOwners.map(owner => ['-user', owner]),
    ['(', '-user', serviceUser, '-type', 'f', '-perm', '-u=w', '!', '-path', './.builder/*', ')'],
  ];
  const anyOf = terms.flatMap((term, index) => (index === 0 ? term : ['-o', ...term]));
  return ['find', '-P', '.', '-xdev', '!', '-type', 'd', '-links', '+1', '(', ...anyOf, ')', '-print', '-exec', 'false', '{}', '+'];
}

/**
 * THE ARTIFACTS — in a deliberate order. The POLKIT RULE first: it enumerates the declared
 * sites, so writing it first NARROWS the grant before anything of a removed site is touched
 * (spec §5 "removal order"). Then a removed site's agent units go: sockets disabled (and
 * stopped), any live run stopped, the files unlinked. Then every other artifact.
 */
function artifactActions(
  layout: InstanceLayout,
  rendered: readonly Artifact[],
  host: HostState,
  agents: AgentPlan,
): Action[] {
  const actions: Action[] = [];
  const rule = rendered.filter(artifact => artifact.kind === 'agent_authorization');
  const rest = rendered.filter(artifact => artifact.kind !== 'agent_authorization');
  actions.push(...artifactFileActions(layout, host, rule));
  actions.push(...removedSiteUnitActions(layout, host, agents));
  actions.push(...artifactFileActions(layout, host, rest));
  return actions;
}

/**
 * THE LIVE RUNS OF SITE k, AS ROOT'S `systemctl stop` GLOBS — one per door, the literal
 * `<prefix>s<k>-<door>@` before the `*`. Anchored by construction: an instance name holds no
 * `@`, so no other museum's unit (whose prefix may EXTEND this one — `ab` and `ab-agent-s2`)
 * can put `@` where this pattern has it. Never `<prefix>s<k>-*`: that `*` spans into
 * `ab-agent-s2`'s `…-agent-s1-turn@…` (`fleet.ts` states why the rule's regexes are safe; a
 * glob is not a regex and needs its own reason).
 */
export function agentRunGlobs(prefix: string, k: number): string[] {
  return DOORS.map(door => `${agentUnitNames(prefix, k, door).instanceStem}*.service`);
}

/** A removed site's sockets disabled, its runs stopped, its unit files unlinked. */
function removedSiteUnitActions(layout: InstanceLayout, host: HostState, agents: AgentPlan): Action[] {
  const actions: Action[] = [];
  const unitDir = layout.unitDir;
  const enabled = host.enabledSockets;
  for (const removed of agents.allocation.removed) {
    const sockets = DOORS.map(door => agentUnitNames(layout.agentUnitPrefix, removed.k, door).socket);
    const disable = enabled === undefined ? sockets : sockets.filter(socket => enabled.includes(socket));
    if (disable.length > 0) {
      actions.push({
        kind: 'exec',
        phase: 'artifact',
        step: 'agent_sockets_disable',
        argv: ['systemctl', 'disable', '--now', ...disable],
        reason: `site '${removed.slug}' (s${removed.k}) is no longer declared: its doors stop accepting runs`,
      });
    }
    actions.push({
      kind: 'exec',
      phase: 'artifact',
      step: 'agent_runs_stop',
      argv: ['systemctl', 'stop', ...agentRunGlobs(layout.agentUnitPrefix, removed.k)],
      reason: `a run of the removed site '${removed.slug}' still alive is stopped before its units go`,
    });
    for (const door of DOORS) {
      const names = agentUnitNames(layout.agentUnitPrefix, removed.k, door);
      for (const name of [names.socket, names.target, names.template]) {
        actions.push({
          kind: 'unlink',
          phase: 'artifact',
          path: join(unitDir, name),
          reason: `the removed site '${removed.slug}''s agent unit — no run of it may be started again`,
        });
      }
    }
  }
  return actions;
}

function artifactFileActions(layout: InstanceLayout, host: HostState, artifacts: readonly Artifact[]): Action[] {
  const actions: Action[] = [];

  for (const rendered of artifacts) {
    const observed = host.entries[rendered.path];
    const expected = { mode: rendered.mode, owner: rendered.owner, group: rendered.group };

    if (!observed) {
      actions.push(artifactFile(rendered, 'create', undefined, `it is not on this host yet`));
      continue;
    }

    const current = observed.content ?? '';
    if (current !== rendered.body) {
      const drift = classifyDrift(current, layout.instance);
      actions.push(artifactFile(rendered, 'rewrite', drift, driftReason(drift)));
      continue;
    }

    if (metadataDrift(observed, expected)) {
      actions.push(
        artifactFile(
          rendered,
          'metadata',
          undefined,
          `its bytes are current and its access is not: it must be ${rendered.owner}:` +
            `${rendered.group} ${octal(rendered.mode)}`,
        ),
      );
    }
  }

  return actions;
}

function artifactFile(
  rendered: Artifact,
  disposition: FileDisposition,
  drift: DriftKind | undefined,
  reason: string,
): FileAction {
  return {
    kind: 'file',
    phase: 'artifact',
    path: rendered.path,
    disposition,
    content: { source: 'literal', body: rendered.body },
    mode: rendered.mode,
    owner: rendered.owner,
    group: rendered.group,
    modeKey: rendered.modeKey,
    artifactKind: rendered.kind,
    ...(drift ? { drift } : {}),
    reason,
  };
}

/**
 * WHY THE FILE ON THE HOST IS NOT THE FILE WE RENDER — reported by name, because §4 says a
 * run that reverts a hand edit must SAY SO. An artifact that survives a re-render is a
 * second source of truth, and one that is silently reverted is a second source of truth
 * that will win on the day nobody is watching.
 */
function classifyDrift(current: string, instance: string): DriftKind {
  const parsed = parseStamp(current);
  if (!parsed) return 'unstamped';
  if (parsed.instance !== instance) return 'foreign';
  if (hasDrifted(current)) return 'hand_edited';
  return 'stale';
}

function driftReason(drift: DriftKind): string {
  switch (drift) {
    case 'hand_edited':
      return `it was edited in place — the edit is REVERTED; change instance.json instead`;
    case 'unstamped':
      return `it carries no provisioner stamp: the file was replaced wholesale`;
    case 'foreign':
      return `it is stamped for ANOTHER instance — one museum's file in this one's path`;
    case 'stale':
      return `the declaration renders different bytes today`;
    default: {
      const unreachable: never = drift;
      throw new Error(`plan: unknown drift kind '${String(unreachable)}'`);
    }
  }
}

/**
 * DOES THIS PLAN ANSWER FOR THE PREPROD PASSWORD FILE? While drafts are served behind it — and,
 * with drafts turned off, for as long as the file is still here: the retired draft vhost keeps
 * answering until the operator removes it, and it accepts whatever password this file holds
 * (RDA-616). One that is not here is not created for drafts nobody serves.
 */
function managesHtpasswd(layout: InstanceLayout, host: HostState): boolean {
  const preprod = layout.serving.preprod;
  if (preprod.auth.mode !== 'htpasswd') return false;
  return preprod.enabled || (preprodUsers(layout).length > 0 && host.entries[layout.htpasswd] !== undefined);
}

/** Who the password file is written with: the reviewers to hash, and the logins whose line stays as it is. */
interface ReviewerLines {
  readonly hashed: readonly ManifestPreprodUser[];
  readonly kept: readonly string[];
}

/**
 * A declared reviewer whose password file is here is hashed from it. One whose password file is NOT here
 * keeps the line the file already has: a plaintext an operator moved away after the first apply takes no
 * login with it (RDF-3). Names that could not be read count as there, and apply refuses rather than lose a
 * line. A file that does not exist is made only once every password is here.
 */
function reviewerLines(layout: InstanceLayout, host: HostState): ReviewerLines {
  const users = preprodUsers(layout);
  const hashed = users.filter(user => host.entries[user.password_file]);
  const missing = users.filter(user => !host.entries[user.password_file]).map(user => user.name);
  if (host.entries[layout.htpasswd] === undefined) return { hashed: missing.length > 0 ? [] : hashed, kept: [] };
  return { hashed, kept: missing.filter(name => host.htpasswdUsers?.includes(name) ?? true) };
}

/**
 * Is it a password file the declaration PINS elsewhere, with no hash of ours recorded? Then it is still the
 * operator's own, and it is not emptied while every declared reviewer is awaited (RDF-3).
 */
function isOperatorsHtpasswd(layout: InstanceLayout, load: LoadState): boolean {
  return dirname(layout.htpasswd) !== layout.configDir && Object.keys(load.recorded.reviewers ?? {}).length === 0;
}

/** Why an existing password file must be written again, or null. */
function htpasswdDrift(layout: InstanceLayout, host: HostState, load: LoadState, lines: ReviewerLines): string | null {
  const wanted = [...lines.hashed.map(user => user.name), ...lines.kept].sort();
  if (wanted.length === 0 && isOperatorsHtpasswd(layout, load)) return null;
  if (JSON.stringify(wanted) !== JSON.stringify([...(host.htpasswdUsers ?? [])].sort())) {
    return `the declared reviewers who have a password (${wanted.length > 0 ? wanted.join(', ') : 'none'}) are not the ones on the file`;
  }
  return owes(load, 'reviewers')
    ? `a reviewer's password file is not the one the hash on disk was made from — it was rotated, or never recorded`
    : null;
}

/**
 * THE PREPROD PASSWORD FILE — the one generated artifact that is not a rendered one.
 *
 * It cannot be: its content is a bcrypt of a password held in a root-owned 0600 file, plus
 * a random salt. A pure renderer can neither read the one nor draw the other, so the plan
 * carries the RECIPE (the login names and the files their passwords live in) and apply
 * hashes. No password and no hash is ever in this list.
 *
 * WHEN IT IS REWRITTEN, and why the answer is not "always". A bcrypt is salted, so
 * regenerating produces different bytes every time: an unconditional rewrite would report
 * drift on every run forever and would re-hash a museum's credential nightly. Two
 * secret-free signals decide instead — the SET OF LOGIN NAMES on the file (a name is
 * already in the declaration, so observing one leaks nothing), and whether a password file is
 * not the one the load receipt says the hash was made from, which is what an operator rotating
 * a password looks like from the outside (`loaded.ts`).
 */
function htpasswdActions(layout: InstanceLayout, host: HostState, load: LoadState): Action[] {
  if (!managesHtpasswd(layout, host)) return [];

  const path = layout.htpasswd;
  const observed = host.entries[path];
  const expected = resolveMode(layout, 'htpasswd');
  const users = preprodUsers(layout);

  // An adopted declaration may pin an EXISTING htpasswd and declare no users at all (the
  // schema permits exactly that pairing and no other). That file is the operator's: the
  // provisioner requires it to exist — nginx answers 500 for every preprod request without
  // it — re-asserts the access the web server needs, and writes no content into it.
  if (users.length === 0) {
    if (!observed) {
      return [
        {
          kind: 'file',
          phase: 'artifact',
          path,
          disposition: 'awaiting',
          content: { source: 'operator' },
          ...expected,
          reason:
            `the declaration pins this password file and declares no reviewers, so it is ` +
            `the operator's to create; preprod answers 500 for every request until it exists`,
        },
      ];
    }
    return metadataDrift(observed, expected)
      ? [
          {
            kind: 'file',
            phase: 'artifact',
            path,
            disposition: 'metadata',
            content: { source: 'operator' },
            ...expected,
            reason: `the web server reads it as group '${expected.group}' and cannot today`,
          },
        ]
      : [];
  }

  // Every password must be on disk before a hash can be made of it: a missing one is stated by the
  // `awaiting` action of the credential phase. No password file is CREATED until all are there; one
  // that exists is brought to the declaration now, so a login that was removed or whose password was
  // rotated stops working whoever else is still awaited (RDA-1759) — and nobody else's does.
  const lines = reviewerLines(layout, host);
  const recipe: FileContent = {
    source: 'htpasswd',
    users: lines.hashed.map(user => ({ name: user.name, passwordFile: user.password_file })),
    keep: lines.kept,
  };

  if (!observed) {
    if (lines.hashed.length < users.length) return [];
    return [
      {
        kind: 'file',
        phase: 'artifact',
        path,
        disposition: 'create',
        content: recipe,
        ...expected,
        reason: `preprod is served behind Basic auth and this museum has no password file yet`,
      },
    ];
  }

  const drift = htpasswdDrift(layout, host, load, lines);
  if (drift !== null) {
    return [{ kind: 'file', phase: 'artifact', path, disposition: 'rewrite', content: recipe, ...expected, reason: drift }];
  }

  return metadataDrift(observed, expected)
    ? [
        {
          kind: 'file',
          phase: 'artifact',
          path,
          disposition: 'metadata',
          content: recipe,
          ...expected,
          reason: `the web server reads it as group '${expected.group}' and cannot today`,
        },
      ]
    : [];
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * Phase 6 — systemd
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * THE LAST PHASE — RETIRE (LEAD-1b, spec §5 steps 9–10, and site removal), planned after the
 * daemon is started and the web server reloaded, so a failure here halts only itself: the
 * spec put it before the start, and an archive rename that could not happen (EXDEV — a
 * `roots.home` declared on another volume) then left the museum's daemon stopped, and every
 * re-run stopped it again. Identities that no
 * longer have a declared site are LOCKED (`usermod --lock --expiredate 1`, never `userdel`:
 * their uid still owns bytes, and a freed uid is inherited by the next account); so is the
 * retired per-museum agent. The retired shared HOME and a removed site's agent state are
 * ARCHIVED (renamed into `retiredDir`) — never copied into any new HOME: the shared HOME was
 * the cross-site plant channel.
 */
function retireActions(layout: InstanceLayout, host: HostState, agents: AgentPlan): Action[] {
  const actions: Action[] = [];
  // ARCHIVED BEFORE LOCKED (RDA-399): a locked identity is no longer in `removed`, so a run that
  // locked it and stopped would never plan its archive again.
  for (const removed of agents.allocation.removed) {
    actions.push({
      kind: 'archive',
      phase: 'retire',
      from: agentStateSiteDir(layout.agentStateRoot, removed.k),
      to: { dir: layout.retiredDir, stem: `s${removed.k}` },
      reason: `the removed site '${removed.slug}''s agent state (its turn and build HOMEs), kept aside`,
    });
    actions.push(lock(removed.name, `site '${removed.slug}' (s${removed.k}) is no longer declared; its ordinal is never reused`));
  }
  if (agents.allocation.legacyActive) {
    actions.push(
      lock(
        layout.identity.agentUser,
        `the per-museum agent user is retired: every agent run is now its site's own identity`,
      ),
    );
  }
  const legacyHome = host.entries[layout.roots.home];
  if (legacyHome) {
    const claim = host.entries[markerPath(layout.roots.home)]?.content?.trim();
    if (claim !== undefined && claim !== layout.instance) {
      throw new Error(
        `plan(${layout.instance}): the retired agent HOME '${layout.roots.home}' declares instance '${claim}', not ` +
          `'${layout.instance}'. It would be archived by this plan, and archiving another museum's tree is ` +
          `never this plan's to do. Nothing was planned.`,
      );
    }
    if (legacyHome.type !== 'dir') {
      throw new Error(
        `plan(${layout.instance}): the retired agent HOME '${layout.roots.home}' is a ${legacyHome.type}, not a ` +
          `directory. It is archived by rename, never removed; move it aside by hand. Nothing was planned.`,
      );
    }
    actions.push({
      kind: 'archive',
      phase: 'retire',
      from: layout.roots.home,
      // BESIDE ITSELF: `roots.home` may be declared on another volume than the state dir, and
      // a rename across filesystems is EXDEV.
      to: { beside: true },
      reason:
        `the shared agent HOME is retired — closed to root:root 0700 and archived beside itself, NOT copied ` +
        `into any site's HOME: it was the one directory every site's runs could plant in for every other site`,
    });
  }
  return actions;
}

function lock(name: string, why: string): ExecAction {
  return {
    kind: 'exec',
    phase: 'retire',
    step: 'identity_lock',
    // `--expiredate` IS the retirement (the ledger reads the shadow expiry, never the lock).
    argv: ['usermod', '--lock', '--expiredate', String(RETIRED_EXPIRE_DAYS), name],
    reason: `${why} — retired (locked, expired), never deleted`,
  };
}

/**
 * EACH STEP IS OWED BY WHAT IS RUNNING, never only by what this plan wrote (RDA-092): the file
 * may have been written by an earlier run that stopped before the step. `owes` compares the
 * declaration with the load receipt; the receipt is written last, once every step here has run.
 */
function serviceActions(layout: InstanceLayout, host: HostState, planned: Action[], agents: AgentPlan, load: LoadState): Action[] {
  return [
    ...unitReload(layout, host, planned, load),
    ...sliceLimits(layout, host, planned),
    ...runtimeDirectories(layout, host, planned, agents),
    ...socketActions(layout, host, planned, agents, load),
    ...unitEnable(layout, host),
    ...daemonActions(layout, host, planned, load),
    ...receiptCommit(layout, host, planned, load, 'service'),
  ];
}

/** One command of the service phase. */
function serviceExec(step: ExecAction['step'], argv: readonly string[], reason: string): ExecAction {
  return { kind: 'exec', phase: 'service', step, argv, reason };
}

/** Did this plan run that step? */
function ran(planned: readonly Action[], step: ExecAction['step']): boolean {
  return planned.some(action => action.kind === 'exec' && action.step === step);
}

/** Does this action write or remove a file of the systemd directory that belongs to an agent door? */
function changesAgentUnit(action: Action, unitDir: string): boolean {
  if (action.kind === 'unlink') return dirname(action.path) === unitDir;
  return action.kind === 'file' && action.artifactKind === 'agent_units' && dirname(action.path) === unitDir && changesBytes(action);
}

/**
 * ONLY WHEN A UNIT ACTUALLY CHANGED. `daemon-reload` re-reads every unit on the host and
 * is not free; issuing it unconditionally would also make every run of this tool look
 * like it did something, which is the property that teaches an operator to stop reading
 * the output.
 */
function unitReload(layout: InstanceLayout, host: HostState, planned: readonly Action[], load: LoadState): Action[] {
  const unitDir = layout.unitDir;
  const causes: readonly (readonly [boolean, string])[] = [
    [wroteFile(planned, layout.unitPath), `'${layout.unitName}' changed on disk and systemd is still holding the old one`],
    [planned.some(action => changesAgentUnit(action, unitDir)), `the agent units changed on disk and systemd is still holding the old ones`],
    [owes(load, 'systemd'), `the units on disk were never recorded as loaded (an earlier run stopped, or predates that record)`],
    [limitsUnheld(host), `the kernel holds another limit for the agent runs than systemd does, and systemd writes it again only after a reload`],
  ];
  const cause = causes.find(([holds]) => holds);
  return cause ? [serviceExec('daemon_reload', ['systemctl', 'daemon-reload'], cause[1])] : [];
}

/** Does a standing agent slice have another limit in the kernel than the one PID 1 loaded? */
function limitsUnheld(host: HostState): boolean {
  return (host.liveSlices ?? []).some(slice => !kernelHolds(slice));
}

/**
 * A CHANGED LIMIT, INTO A SLICE THAT STANDS. `daemon-reload` makes PID 1 read the file and leaves the
 * kernel with the old limit until PID 1 next starts something in that slice (RC1 finding F8: runs went
 * on under the old one). So something is started in it: `true`, in the inner slice, which makes PID 1
 * write the limits of both. `systemctl set-property --runtime` would write a drop-in that then hides
 * every later change of the file. A slice that does not stand needs nothing: its first run makes it.
 */
function sliceLimits(layout: InstanceLayout, host: HostState, planned: readonly Action[]): Action[] {
  const names = agentSliceNames(layout.instance);
  const rewritten = [names.machine, names.runs].some(name => wroteFile(planned, join(layout.unitDir, name)));
  const live = host.liveSlices ?? [];
  if (live.length === 0 || !(rewritten || limitsUnheld(host))) return [];
  return [
    serviceExec(
      'agent_slices_realise',
      ['systemd-run', '--quiet', '--wait', '--collect', `--slice=${names.runs}`, '/usr/bin/true'],
      `the agent runs' shared limit is not the one the kernel holds for them; starting a command in their slice makes systemd write it`,
    ),
  ];
}

/** Is this directory anything but that owner's, of that group and mode? */
function isNotDir(dir: PathObservation | undefined, owner: string, group: string, mode: number): boolean {
  if (dir?.type !== 'dir') return true;
  return dir.owner !== owner || dir.group !== group || dir.mode !== mode;
}

/**
 * WHAT ROOT MAKES IN `/run`: the socket's folder and the sites' egress directories, applied from the
 * rendered tmpfiles.d file when it changed, or when the host's `/run` does not hold them as declared
 * (a reboot re-creates them; an apply must not wait for one). Before the daemon starts, which binds
 * its socket in the first, and before any agent socket listens: a proxy door's unit binds its
 * directory, and a run the daemon opens refuses one that is not root's.
 */
function runtimeDirectories(layout: InstanceLayout, host: HostState, planned: readonly Action[], agents: AgentPlan): Action[] {
  const socketFolder = resolveMode(layout, 'runtimeDir');
  const drifted =
    isNotDir(host.entries[layout.runtimeDir], socketFolder.owner, socketFolder.group, socketFolder.mode) ||
    isNotDir(host.entries[join(layout.agentSocketDir, 'egress')], 'root', 'root', 0o755) ||
    [...agents.allocation.identities.values()].some(k =>
      isNotDir(host.entries[egressDirForSite(layout.agentSocketDir, k)], 'root', identityNameOf(layout, k), 0o770),
    );
  if (!wroteFile(planned, layout.agentTmpfilesPath) && !drifted) return [];
  return [
    serviceExec(
      'agent_tmpfiles_create',
      ['systemd-tmpfiles', '--create', layout.agentTmpfilesPath],
      `the daemon's socket folder (its setgid bit gives the socket the engine's group) and each site's egress ` +
        `directory (root:<site group> 0770) are root's to make, from '${layout.agentTmpfilesPath}', now and at every boot`,
    ),
  ];
}

/**
 * THE AGENT SOCKETS: every declared (site, door) listens — enabled and started — before
 * the daemon is started; one whose file was rewritten is restarted so PID 1 re-binds it.
 */
function socketActions(layout: InstanceLayout, host: HostState, planned: readonly Action[], agents: AgentPlan, load: LoadState): Action[] {
  const declared = [...agents.allocation.identities.values()]
    .sort((a, b) => a - b)
    .flatMap(k => DOORS.map(door => agentUnitNames(layout.agentUnitPrefix, k, door).socket));
  const enabled = declared.filter(socket => host.enabledSockets?.includes(socket));
  const stale = new Set([...rewrittenAgentUnits(planned), ...owedNames(load.recorded, load.desired, 'sockets')]);
  const silent = (socket: string): boolean => host.activeSockets !== undefined && !host.activeSockets.includes(socket);

  const systemctl = (step: ExecAction['step'], verb: readonly string[], sockets: readonly string[], reason: string): Action[] =>
    sockets.length === 0 ? [] : [serviceExec(step, ['systemctl', ...verb, ...sockets], reason)];
  return [
    ...systemctl(
      'agent_sockets_enable',
      ['enable', '--now'],
      declared.filter(socket => !enabled.includes(socket)),
      `each declared site's doors must listen — the daemon starts no run, it connects to these`,
    ),
    ...systemctl(
      'agent_sockets_restart',
      ['restart'],
      enabled.filter(socket => stale.has(socket)),
      `PID 1 re-binds a listening socket only when it is restarted, and these do not listen as their files say`,
    ),
    // ENABLED IS NOT LISTENING: a socket that hit its trigger limit is FAILED and stays so, and
    // one stopped by hand stays stopped — `is-enabled` says yes to both, and every run of that
    // door would be refused until someone noticed. Started here (neither enabled just now, which
    // `--now` started, nor restarted above).
    ...systemctl(
      'agent_sockets_start',
      ['start'],
      enabled.filter(socket => silent(socket) && !stale.has(socket)),
      `these doors are enabled but not listening (failed on the trigger limit, or stopped): no run reaches them`,
    ),
  ];
}

/** The agent unit files this plan rewrites, by name. */
function rewrittenAgentUnits(planned: readonly Action[]): string[] {
  return planned
    .filter(
      (action): action is FileAction =>
        action.kind === 'file' && action.artifactKind === 'agent_units' && action.disposition === 'rewrite',
    )
    .map(action => basename(action.path));
}

function unitEnable(layout: InstanceLayout, host: HostState): Action[] {
  if (host.unitEnabled) return [];
  return [serviceExec('unit_enable', ['systemctl', 'enable', layout.unitName], `the museum's daemon must come back after a reboot`)];
}

/** The daemon started when it is not running, restarted when it runs with something else. */
function daemonActions(layout: InstanceLayout, host: HostState, planned: readonly Action[], load: LoadState): Action[] {
  const stopped = ran(planned, 'daemon_stop');
  if (host.unitActive && !stopped) return daemonRestart(layout, host, planned, load);
  const start = serviceExec(
    'unit_start',
    ['systemctl', 'start', layout.unitName],
    stopped ? `the daemon was stopped for the identity migration above` : `'${layout.unitName}' is not running`,
  );
  // A START-LIMITED DAEMON CANNOT BE STARTED. New code that boots before this apply (a reboot
  // or crash after an in-app update) refuses the retired env keys and exits; Restart=always
  // with StartLimitBurst=5 per 300 s puts it at start-limit-hit in ~15 s, and a plain `start`
  // then fails 'Start request repeated too quickly' — halting this apply before the web reload
  // and the retire phase, for the rest of the window. Clearing the failed state first is a
  // no-op on a unit that never failed. Only for a unit that was ENABLED (it existed and may have
  // looped); a first install's unit has never started.
  if (host.unitActive || !host.unitEnabled) return [start];
  return [
    serviceExec(
      'unit_reset_failed',
      ['systemctl', 'reset-failed', layout.unitName],
      `'${layout.unitName}' is not running and may be start-limited (a crash loop): its failed state is cleared so it can be started`,
    ),
    start,
  ];
}

/** The declared pairing, held on the real host (RC1 finding F4). Not observed = nothing decided. */
function socketIsNotTheEngines(layout: InstanceLayout, host: HostState): boolean {
  if (host.daemonSocket === undefined) return false;
  return host.daemonSocket === null || metadataDrift(host.daemonSocket, resolveMode(layout, 'socket'));
}

/**
 * The daemon parses its whole environment ONCE, at import (`src/config.ts`), so a
 * rewritten env reaches a running process only through a restart. Stated as its own
 * action, with its own reason, because restarting a museum's daemon interrupts whatever
 * agent session is open and an operator is entitled to see that in `check` first.
 */
function daemonRestart(layout: InstanceLayout, host: HostState, planned: readonly Action[], load: LoadState): Action[] {
  const owed = owedNames(load.recorded, load.desired, 'daemon');
  // A host whose receipt predates the credentials owes them all: that is "never recorded", not a rotation.
  const rotated = owed
    .filter(name => name.startsWith(CREDENTIAL_HOLDING) && load.recorded.daemon?.[name] !== undefined)
    .map(name => name.slice(CREDENTIAL_HOLDING.length));
  const updated = owed.includes(CODE_HOLDING) && load.recorded.daemon?.[CODE_HOLDING] !== undefined;
  const causes: readonly (readonly [boolean, string])[] = [
    [wroteFile(planned, layout.unitPath), `the unit changed and the running daemon is still the old one`],
    [wroteFile(planned, layout.envFile), `the rendered env changed and the daemon reads it once, at start`],
    [ran(planned, 'identity_membership'), `the daemon joined a site's private group, and a process's groups are read once, at start`],
    [rotated.length > 0, `the credential file of ${rotated.join(', ')} was replaced, and systemd hands the daemon its credentials once, at start`],
    [updated, `the daemon's code changed on disk (an engine update) and the running daemon is still the old one`],
    [
      socketIsNotTheEngines(layout, host),
      `the engine cannot reach the running daemon: '${layout.socketPath}' does not listen as ` +
        `${layout.identity.user}:${layout.identity.engineGroup} ${octal(MODES.socket.mode)}, and a socket is made only at start`,
    ],
    [
      owed.length > 0,
      `the running daemon was never recorded as started with the unit, env, groups, credentials and code on this host (an earlier ` +
        `run stopped before the restart, or predates that record)`,
    ],
  ];
  const cause = causes.find(([holds]) => holds);
  return cause ? [serviceExec('unit_restart', ['systemctl', 'restart', layout.unitName], cause[1])] : [];
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * Phase 7 — the web server
 * ──────────────────────────────────────────────────────────────────────────────────── */

function webActions(layout: InstanceLayout, host: HostState, planned: Action[], load: LoadState): Action[] {
  const changed = planned.some(changesServing);
  const owed = owes(load, 'web');

  // THE VHOSTS ARE ENABLED HERE, and this is why the phase is `web` and not `link`: the
  // link must be created AFTER the file it names exists (a dangling include is a syntax
  // error that takes down every site on the host at the next reload, ours and everyone
  // else's) and BEFORE the configtest that gates that reload.
  const enabled = enableActions(layout, host);

  // The reload follows any of three causes: a vhost written now, a link made now, or a vhost
  // the web server was never recorded as having read (an earlier run whose configuration test
  // failed, or that stopped before the reload). A host whose vhosts are settled but whose enabling
  // links were never made is the exact state this defect left behind, and a run that
  // planned the link and then skipped the reload would leave it unserved until something
  // else happened to change a vhost.
  if (!changed && !owed && enabled.length === 0) return [];

  const unit = webServerUnitFor(layout, host.webServerUnit);
  const configtest: readonly string[] =
    layout.webServer === 'apache' ? ['apachectl', 'configtest'] : ['nginx', '-t'];

  return [
    ...enabled,
    {
      kind: 'exec',
      phase: 'web',
      step: 'web_configtest',
      argv: configtest,
      // The reason IS the design: one bad vhost does not take down one site, it takes down
      // every site the web server serves — this museum's and every other museum's on the
      // box. Every exec is fatal, and this one stands immediately before the reload, so an
      // apply that halts on failure cannot reload a configuration that does not parse.
      reason: `vhosts are about to be loaded, and one bad file takes down every site on this host`,
    },
    {
      kind: 'exec',
      phase: 'web',
      step: 'web_reload',
      argv: ['systemctl', 'reload', unit],
      reason: `the vhosts on disk are not being served until '${unit}' re-reads them`,
    },
    ...receiptCommit(layout, host, [...planned, ...enabled], load, 'web'),
  ];
}

/**
 * A DECLARED CERTIFICATE THAT IS NOT ON THE HOST REFUSES THE PLAN (`tls.mode: files`, RDA-111).
 * Both web servers fail their whole configuration on it, so the vhost would be written, enabled,
 * and leave every site on the host one reload away from going down. Nothing here can obtain it —
 * the declaration says the operator places it — so the paths are named before anything changes.
 */
function assertDeclaredCertificatesExist(layout: InstanceLayout, host: HostState): void {
  if (layout.serving.prod.tls.mode !== 'files') return;
  const missing = new Set(layout.sites.flatMap(site => missingCertificatePaths(layout, site, host.certificates)));
  if (missing.size === 0) return;
  throw new Error(
    `plan(${layout.instance}): serving.prod.tls declares ${[...missing].map(path => `'${path}'`).join(' and ')}, which ` +
      `${missing.size === 1 ? 'is' : 'are'} not on this host. ${layout.webServer} refuses its whole configuration over a ` +
      `certificate it cannot open, so every site on this host would fail its next reload. Place the file(s), or correct ` +
      `the declaration. Nothing was planned.`,
  );
}

/**
 * THE CERTIFICATES STILL TO BE OBTAINED, as notices (RDA-111): the challenge-only vhost is
 * served, the ACME client is the operator's to run, and until the pair is on the host this
 * instance is NOT converged — `check` and `apply` say so and exit non-zero.
 */
function certificateNotices(layout: InstanceLayout, host: HostState): Action[] {
  const awaited = sitesAwaitingCertificate(layout, host.certificates);
  return layout.sites
    .filter(site => awaited.has(site.slug))
    .map(site => ({
      kind: 'file',
      phase: 'web',
      path: missingCertificatePaths(layout, site, host.certificates)[0] as string,
      disposition: 'awaiting',
      content: { source: 'operator' },
      ...MARKER_MODE,
      modeKey: null,
      reason:
        `site '${site.slug}' is not served over HTTPS yet: the certificate for '${site.domain}' is not on this host. ` +
        `Its vhost answers the ACME challenge meanwhile. Once the DNS name points here, obtain the certificate with the ACME ` +
        `client's web-root method (web root '${site.webspace}') and apply again: that run serves the site over HTTPS`,
    }));
}

/**
 * ONE SYMLINK PER VHOST, INTO THE DIRECTORY THE WEB SERVER ACTUALLY READS.
 *
 * This is `a2ensite` and `ln -s ../sites-available/x /etc/nginx/sites-enabled/x`, derived
 * rather than typed. Without it a fully converged host — every file written, every mode
 * correct, `provision check` reporting nothing to do — serves NOTHING for the museum,
 * because on Debian `sites-available/` is a library and only `sites-enabled/` is the
 * configuration. That was true of this provisioner until 2026-08-30 and no gate could see
 * it: every artifact it knew about was in place.
 *
 * The target is RELATIVE (`../sites-available/<name>`) for the reason the Debian tooling
 * uses one: the pair moves together under a chroot, a bind mount or a container image, and
 * an absolute target inside a relocated tree points at the host's own configuration.
 *
 * Three answers per vhost and no fourth:
 *   - the enabled directory IS the vhost directory (RHEL's `conf.d/`) → nothing to do, the
 *     file is the configuration;
 *   - a symlink is already there → left exactly as it is when it names our vhost, and the
 *     whole instance is REFUSED when it names something else. A link at this instance's own
 *     generated filename pointing somewhere else was placed by a person, and silently
 *     re-pointing it is how a provisioner overwrites the repair an operator was in the
 *     middle of;
 *   - anything else standing there (a real file — the copy an operator made before this
 *     verb existed) → REFUSED. Removing it would delete a configuration this subsystem did
 *     not write, and leaving it means the museum is served by a file no run will ever
 *     update again.
 */
function enableActions(layout: InstanceLayout, host: HostState): Action[] {
  const actions: Action[] = [];

  for (const site of layout.sites) {
    // Only the surfaces a vhost is RENDERED for (RDA-102): a link to one nobody writes is a
    // dangling include that fails the configuration test of the whole host.
    for (const surface of servedSurfaces(layout)) {
      const path = site.vhostEnabledPaths[surface];
      const target = site.vhostPaths[surface];
      if (path === target) continue;

      const observed = host.entries[path];
      if (observed?.type === 'symlink') {
        const points = resolve(dirname(path), observed.target ?? '');
        if (points === target) continue;
        throw new Error(
          `plan(${layout.instance}): '${path}' is already a symlink, and it points at ` +
            `'${observed.target ?? '(unreadable)'}' rather than at site '${site.slug}'s ` +
            `${surface} vhost '${target}'. That link carries this instance's own generated ` +
            `filename, so a different target is something a person put there; re-pointing it ` +
            `would overwrite a repair somebody is in the middle of. Nothing was planned.`,
        );
      }
      if (observed) {
        throw new Error(
          `plan(${layout.instance}): '${path}' is a ${observed.type} on this host, where the ` +
            `link enabling site '${site.slug}'s ${surface} vhost must be. A COPY of a vhost in ` +
            `the enabled directory is the configuration the web server actually reads, and no ` +
            `run of this tool would ever update it — but removing it is a deletion, which this ` +
            `provisioner never does. Move it aside and re-run. Nothing was planned.`,
        );
      }

      actions.push({
        kind: 'symlink',
        phase: 'web',
        path,
        target: relative(dirname(path), target),
        // §3's hostConfig row is root:root: the vhosts and the links that enable them are
        // the host's configuration, and the service user has no business in that directory.
        owner: 'root',
        group: 'root',
        reason:
          `site '${site.slug}'s ${surface} vhost is written but not enabled — ` +
          `${layout.webServer} reads '${layout.vhostEnabledDir}', so until this link exists ` +
          `the museum's domain is served by whatever the default host is`,
      });
    }
  }

  return actions;
}

/** The vhost file an enabling link names, or null for any other action. */
function enabledVhost(action: Action): string | null {
  return action.kind === 'symlink' && action.phase === 'web' ? resolve(dirname(action.path), action.target) : null;
}

/**
 * EVERY LINK THIS PLAN ENABLES NAMES A VHOST THAT WILL BE THERE — on the host already, or written
 * earlier in this same plan. Checked on every plan because the alternative takes down the whole
 * host, not this instance (RDA-102): the renderers and the plan once disagreed about which
 * surfaces exist. Separate from `assertPlanIsCoherent`: it needs the host.
 */
export function assertEnabledVhostsExist(actions: readonly Action[], layout: InstanceLayout, host: HostState): void {
  const present = new Set(Object.keys(host.entries).filter(path => host.entries[path]?.type === 'file'));
  for (const action of actions) {
    if (action.kind === 'file' && action.disposition !== 'awaiting') present.add(action.path);
    const target = enabledVhost(action);
    if (target === null || present.has(target)) continue;
    throw new Error(
      `plan(${layout.instance}): this plan would enable '${target}', which is not on this host and is not ` +
        `written by this plan. A dangling include fails the configuration test of every site here. Nothing was planned.`,
    );
  }
}

function wroteFile(planned: readonly Action[], path: string): boolean {
  return planned.some(
    action =>
      action.kind === 'file' &&
      action.path === path &&
      (action.disposition === 'create' || action.disposition === 'rewrite'),
  );
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * describe()
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * ONE LINE AN OPERATOR READS BEFORE ANY OF THIS RUNS AS ROOT.
 *
 * It prints WHAT and WHY and never a byte of content. Not the token it is about to mint,
 * not the password behind a hash, not the body of a rendered artifact — a `check` report
 * is pasted into tickets, and the only reliable way to keep a credential out of one is for
 * no function to be able to put it there.
 */
export function describe(action: Action): string {
  switch (action.kind) {
    case 'group':
      return `group   create ${action.name} (system) — ${action.reason}`;
    case 'user':
      return (
        `user    create ${action.name} (system, primary group ${action.group}, ` +
        `home ${action.home}, shell ${action.shell}) — ${action.reason}`
      );
    case 'dir':
      return (
        `dir     ${action.changes.join('+')} ${action.path} ` +
        `${action.owner}:${action.group} ${octal(action.mode)} — ${action.reason}`
      );
    case 'file':
      return (
        `file    ${action.disposition} ${action.path} ${action.owner}:${action.group} ` +
        `${octal(action.mode)} [${contentLabel(action.content)}] — ${action.reason}`
      );
    case 'symlink':
      return (
        `link    create ${action.path} -> ${action.target} ` +
        `${action.owner}:${action.group} — ${action.reason}`
      );
    case 'exec':
      return `exec    ${action.argv.join(' ')}${action.in === undefined ? '' : ` (in ${action.in})`} — ${action.reason}`;
    case 'archive':
      return `archive ${action.from} (closed root:root 0700) -> ${'beside' in action.to ? `${action.from}.retired-<utc>` : `${action.to.dir}/${action.to.stem}.<utc>`} — ${action.reason}`;
    case 'unlink':
      return `unlink  ${action.path} — ${action.reason}`;
    case 'turn_home_rebuild':
      return (
        `rebuild ${action.home} (root's; staged at ${action.staging}; ${action.carry.map(entry => entry.from).join(', ')} ` +
        `carried into state/ as ${action.identity}'s; the rest archived root:root 0700 -> ${action.retired.dir}/${action.retired.stem}.<utc>) ` +
        `— ${action.reason}`
      );
    default: {
      // Exhaustiveness as a compile error: a seventh kind must be described in the same
      // commit that adds it, not fall through to something an operator cannot read.
      const unreachable: never = action;
      throw new Error(`plan: unknown action kind '${String((unreachable as Action).kind)}'`);
    }
  }
}

/** What a file's bytes ARE, in a word — never what they say. */
function contentLabel(content: FileContent): string {
  switch (content.source) {
    case 'literal':
    case 'receipt':
      return `rendered, ${content.body.length} bytes`;
    case 'random':
      return `${content.bytes} random bytes, ${content.encoding}, never printed`;
    case 'htpasswd':
      return [
        ...(content.users.length > 0 ? [`hashed from ${content.users.map(user => user.passwordFile).join(', ')}`] : []),
        ...(content.keep.length > 0 ? [`the login of ${content.keep.join(', ')} kept as it is`] : []),
      ].join('; ');
    case 'operator':
      return `supplied by an operator`;
    default: {
      const unreachable: never = content;
      throw new Error(`plan: unknown content source '${String(unreachable)}'`);
    }
  }
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * The plan checks itself
 *
 * Every property below is one a gate also asserts. It is checked HERE as well because a
 * gate proves it about the declarations a gate happens to hold, and this proves it about
 * the declaration a museum writes tomorrow — on the host, before anything runs as root.
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * THE PLAN'S OWN SAFETY CHECK — exported so it can be HELD, not merely called.
 *
 * `plan()` runs it on every plan it builds, which is where it belongs. But nothing in the
 * suite could ever hand it a plan that VIOLATES one of these rules: a violating plan cannot
 * come out of `plan()` — that is the point of the function — so every refusal below sat
 * unexecuted, and each could be disarmed with the suite green. These are the guards for
 * never-reuse-a-uid and for the retired installer's defect 3, and they are the only
 * enforcement those properties have.
 *
 * So it is a door: `tests/provision_plan.test.ts` builds a REAL plan and perturbs it in
 * each of the five ways, which is exactly the position this function is in the day a
 * planning rule changes and stops producing a lawful list.
 */
/**
 * THE TREES AN INSTANCE DECLARES — derived, never listed: every root of the layout (whatever
 * `roots` holds), every site's webspace, the agent state root, and every directory THIS plan
 * creates for or hands to an account that is not root.
 */
export function declaredTrees(actions: readonly Action[], layout: InstanceLayout): string[] {
  const trees = new Set<string>([...Object.values(layout.roots), ...layout.sites.map(site => site.webspace), layout.agentStateRoot]);
  for (const action of actions) {
    if (action.kind === 'dir' && action.owner !== 'root') trees.add(action.path);
  }
  return [...trees].filter(tree => tree.startsWith('/') && tree !== '/');
}

/**
 * The absolute paths one argv word carries: the word itself, the value after EVERY '=' in it —
 * `--flag=<path>`, a bare `KEY=<path>` (useradd -K, env-style operands) and the nested
 * `--flag=KEY=<path>` alike — and the suffix from its FIRST '/' (RCY-372): a getopt short option
 * takes its value ATTACHED (`-d/<tree>`, `-t<tree>`, `-C<tree>`, bundled `-Rd/<tree>`), with no
 * '=' and no leading '/'. A command reads such a value as a path whatever spells the option.
 * Over-reading is a refusal of a plan that names no tree, never a tree let through.
 */
function argvPaths(word: string): string[] {
  const values = [word];
  for (let at = word.indexOf('='); at >= 0; at = word.indexOf('=', at + 1)) values.push(word.slice(at + 1));
  if (word.indexOf('/') > 0) values.push(word.slice(word.indexOf('/')));
  return values.filter(value => value.startsWith('/')).map(value => normalize(value));
}

export function assertPlanIsCoherent(actions: readonly Action[], layout: InstanceLayout): void {
  // Every refusal below opens with the instance, because `--all` refuses ONE museum and
  // carries on with the rest: a message that does not say whose plan was rejected is a
  // message an operator cannot act on.
  const who = `plan(${layout.instance})`;
  // 1. THE PHASES NEVER GO BACKWARDS. The whole order is one comparison because every
  //    action carries where it belongs — see PHASES for why the prose version was not
  //    enough.
  let highest = -1;
  for (const action of actions) {
    const rank = PHASE_ORDER[action.phase];
    if (rank === undefined) {
      throw new Error(`${who}: action '${describe(action)}' carries no known phase.`);
    }
    if (rank < highest) {
      throw new Error(
        `${who}: '${describe(action)}' is in phase '${action.phase}', after a later phase had ` +
          `already begun. The order is ${PHASES.join(' → ')} and it is not decorative: a ` +
          `unit started before its writable set exists fails as EROFS on a museum's site.`,
      );
    }
    highest = rank;
  }

  // 2. NO USER WITHOUT A PRIMARY GROUP, AND NEVER BEFORE IT. This is defect 3, made
  //    unwritable rather than fixed.
  const groupsCreatedBy = new Map<string, number>();
  actions.forEach((action, index) => {
    if (action.kind === 'group') groupsCreatedBy.set(action.name, index);
  });
  actions.forEach((action, index) => {
    if (action.kind !== 'user') return;
    if (!action.argv.includes('--gid')) {
      throw new Error(
        `${who}: the useradd for '${action.name}' carries no --gid. Group creation would fall ` +
          `to distro policy while the unit hard-requires Group=${action.group}, which is ` +
          `exactly the trap the retired install.sh fell into. Nothing was planned.`,
      );
    }
    const created = groupsCreatedBy.get(action.group);
    if (created !== undefined && created > index) {
      throw new Error(
        `${who}: user '${action.name}' is created before its primary group '${action.group}'. ` +
          `useradd --gid fails on a group that does not exist yet. Nothing was planned.`,
      );
    }
  });

  // 2b. A SITE IDENTITY'S PRIVATE GROUP EXISTS BEFORE IT: `useradd --groups` fails on a
  //     group that does not exist yet.
  actions.forEach((action, index) => {
    if (action.kind !== 'user' || !action.supplementary) return;
    const created = groupsCreatedBy.get(action.supplementary);
    if (created !== undefined && created > index) {
      throw new Error(
        `${who}: user '${action.name}' is created before its private group '${action.supplementary}'. ` +
          `Nothing was planned.`,
      );
    }
  });

  // 2c. ONLY GENERATED AGENT UNIT FILES MAY BE UNLINKED, and never before the rule that named
  //     their site is rewritten in this same plan (the narrowing comes first — spec §5).
  const unitDir = layout.unitDir;
  const agentUnitFile = new RegExp(
    `^${layout.agentUnitPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s[1-9][0-9]{0,2}-(turn|build|git)(\\.socket|\\.target|@\\.service)$`,
  );
  const ruleAt = actions.findIndex(action => action.kind === 'file' && action.artifactKind === 'agent_authorization');
  actions.forEach((action, index) => {
    if (action.kind !== 'unlink') return;
    if (dirname(action.path) !== unitDir || !agentUnitFile.test(basename(action.path))) {
      throw new Error(
        `${who}: '${action.path}' would be unlinked, and it is not a generated agent unit of this instance. ` +
          `A provisioning plan removes nothing else. Nothing was planned.`,
      );
    }
    // No rule action at all means the host already holds the rule this plan renders — which
    // enumerates only DECLARED sites, so it is already narrowed.
    if (ruleAt !== -1 && ruleAt > index) {
      throw new Error(
        `${who}: the agent unit '${action.path}' would be removed before the polkit rule stopped naming ` +
          `its site. The rule is narrowed FIRST. Nothing was planned.`,
      );
    }
  });
  for (const action of actions) {
    if (action.kind !== 'archive') continue;
    const home = action.from === layout.roots.home && 'beside' in action.to;
    const siteState =
      dirname(action.from) === layout.agentStateRoot &&
      /^s[1-9][0-9]{0,2}$/.test(basename(action.from)) &&
      'dir' in action.to &&
      action.to.dir === layout.retiredDir;
    if (!home && !siteState) {
      throw new Error(
        `${who}: '${action.from}' would be archived to ${JSON.stringify(action.to)}. Only the retired shared agent ` +
          `HOME (beside itself) and a removed site's agent state (into '${layout.retiredDir}') are archived by a ` +
          `plan. Nothing was planned.`,
      );
    }
  }

  // 2d. A TURN HOME REBUILD (S3-HOME) MOVES ONLY WHAT IT DERIVES, AND ONLY ON A QUIESCED IDENTITY.
  //     Every path is re-derived from the layout (a rebuild of any other tree is a rename root
  //     would perform on a path nobody declared), the carry list is the one constant, and a
  //     `pgrep -U <identity>` proof stands earlier in the plan: a live run of the identity could
  //     swap a component of the old HOME while it is being moved.
  actions.forEach((action, index) => {
    if (action.kind !== 'turn_home_rebuild') return;
    const k = action.k;
    const derived =
      isAgentOrdinal(k) &&
      action.home === agentHomeFor(layout.agentStateRoot, k, 'turn') &&
      action.staging === turnHomeStagingPath(layout.agentStateRoot, k) &&
      action.identity === identityNameOf(layout, k) &&
      action.retired.dir === layout.agentArchiveDir &&
      action.retired.stem === `s${k}-turn` &&
      JSON.stringify(action.carry) === JSON.stringify(TURN_HOME_CARRY);
    if (!derived) {
      throw new Error(
        `${who}: the turn HOME rebuild of '${action.home}' (staging '${action.staging}', archive ` +
          `${JSON.stringify(action.retired)}) is not the one the layout derives for s${String(k)}. Nothing was planned.`,
      );
    }
    const proved = actions.some(
      (other, at) =>
        at < index &&
        other.kind === 'exec' &&
        other.step === 'quiesce_proof' &&
        other.argv.length === 3 &&
        other.argv[0] === 'pgrep' &&
        other.argv[1] === '-U' &&
        other.argv[2] === action.identity,
    );
    if (!proved) {
      throw new Error(
        `${who}: the turn HOME of s${k} would be rebuilt with no earlier proof that '${action.identity}' has no ` +
          `process left. Nothing was planned.`,
      );
    }
  });

  // 3. NOTHING DELETES. Not a user, not a group, not a path. A uid freed by a deletion is a
  //    uid the next instance can be handed, and it inherits every file the first one left
  //    behind; a museum's published site must never disappear because a declaration was
  //    re-applied. Removal is an explicit operator verb elsewhere, and it archives.
  const destructive = /^(userdel|groupdel|deluser|delgroup|rm|rmdir|unlink|shred|mkfs)$/;
  for (const action of actions) {
    const argv = 'argv' in action ? action.argv : undefined;
    if (argv && argv[0] && destructive.test(argv[0])) {
      throw new Error(
        `${who}: '${argv.join(' ')}' would delete something. Nothing in a provisioning plan ` +
          `may remove a user, a group or a path — a reused uid inherits the previous ` +
          `instance's files, and a removed site is a museum's site going dark. Nothing was ` +
          `planned.`,
      );
    }
  }

  // 5. NO COMMAND NAMES A DECLARED TREE BY PATH (RCX-113). The trees this instance declares —
  //    its roots, every webspace, the agent state, and every directory this very plan gives to
  //    an account that is not root — are owned by accounts that can swap a component for a
  //    link. A path in an argv is resolved by the command, as root, at the moment it runs. A
  //    command that works over such a tree is run IN it (`in`, reached pinned) and says `.`.
  const trees = declaredTrees(actions, layout);
  for (const action of actions) {
    if (action.kind !== 'exec' && action.kind !== 'user' && action.kind !== 'group') continue;
    for (const word of action.argv) {
      const named = argvPaths(word).find(path => trees.some(tree => path === tree || path.startsWith(`${tree}/`)));
      if (named !== undefined) {
        throw new Error(
          `${who}: '${action.argv.join(' ')}' names '${named}', a path under a tree this instance declares. ` +
            `A root command never resolves such a path itself: the action runs IN the directory ` +
            `(ExecAction.in, reached one real directory at a time) and names it '.'. Nothing was planned.`,
        );
      }
    }
  }

  // 4. A MINTED CREDENTIAL IS ONLY EVER CREATED. Never rewritten, never re-minted: a
  //    rotation is an operator act, and a plan that could roll a token would break the
  //    pairing on both sides of the socket at once.
  for (const action of actions) {
    if (action.kind !== 'file') continue;
    if (action.content.source === 'random' && action.disposition !== 'create') {
      throw new Error(
        `${who}: '${action.path}' would be ${action.disposition}n with fresh random bytes. A ` +
          `credential is minted once, when it is absent, and never again. Nothing was planned.`,
      );
    }
    if (action.disposition === 'awaiting' && action.content.source !== 'operator') {
      throw new Error(
        `${who}: '${action.path}' is marked awaiting but carries content the provisioner could ` +
          `write. Nothing was planned.`,
      );
    }
  }

  // 5. THE RELOAD IS GATED BY ITS CONFIGTEST — by ORDER, which is the only mechanism that
  //    survives an apply that knows nothing about web servers.
  const configtest = actions.findIndex(a => a.kind === 'exec' && a.step === 'web_configtest');
  const reload = actions.findIndex(a => a.kind === 'exec' && a.step === 'web_reload');
  if (reload !== -1 && (configtest === -1 || configtest > reload)) {
    throw new Error(
      `${who}: the web server would be reloaded without a passing configuration test in front ` +
        `of it. One bad vhost takes down every site on this host. Nothing was planned.`,
    );
  }

  // 6. EVERY PATH IS ABSOLUTE and belongs to this instance's derived world. A relative path
  //    would be resolved against whatever directory the operator happened to be in.
  for (const action of actions) {
    const path = 'path' in action ? action.path : undefined;
    if (path !== undefined && !path.startsWith('/')) {
      throw new Error(
        `${who}: '${path}' is not absolute. Every path comes from derive(); a relative one ` +
          `means this module spelled it itself. Nothing was planned.`,
      );
    }
  }

}

/* ────────────────────────────────────────────────────────────────────────────────────
 * Small shared helpers
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * THE MATRIX ROW, RESOLVED TO NAMES a `chown` can take.
 *
 * `render/types.ts` performs the identical resolution for artifacts and keeps it private,
 * so this is a second copy of two lines, and it is the one duplication in this file. The
 * right home is an exported helper on `render/types.ts` beside the matrix itself; until
 * that exists, `tests/provision_plan.test.ts` asserts the two agree on EVERY rendered
 * artifact — so the copies cannot drift silently, which is the property that matters.
 *
 * The resolution is an INDEX rather than a switch on purpose: `MODES`'s group vocabulary
 * ('group', 'webGroup', 'engineGroup') is spelled exactly like `layout.identity`'s fields,
 * so 'root' is the only case, and a fifth group added to the matrix resolves here without
 * an edit or silently fails to compile — never resolving to root by a fall-through.
 */
function resolveMode(
  layout: InstanceLayout,
  key: ModeKey,
  /** The site identity, for the one row a SITE owns (`agentHome`). */
  identity?: string,
): { mode: number; owner: string; group: string; modeKey: ModeKey } {
  const row = MODES[key];
  if (row.owner === 'identity' && !identity) {
    throw new Error(`plan(${layout.instance}): the MODES row '${key}' is owned by a site identity, and none was named.`);
  }
  return {
    mode: row.mode,
    owner: row.owner === 'root' ? 'root' : row.owner === 'identity' ? (identity as string) : layout.identity.user,
    group: row.group === 'root' ? 'root' : layout.identity[row.group],
    modeKey: key,
  };
}

/**
 * Does what the host has disagree with what §3 says it must be?
 *
 * An UNOBSERVED field counts as drift. See `PathObservation`: these numbers are the
 * isolation model, and "I did not look" must never be recorded as "it was correct".
 */
function metadataDrift(
  observed: PathObservation,
  expected: { mode: number; owner: string; group: string },
): boolean {
  return (
    observed.owner !== expected.owner ||
    observed.group !== expected.group ||
    (observed.mode ?? -1) !== expected.mode
  );
}

/** A mode as an operator writes it: four digits, setgid included. */
function octal(mode: number): string {
  return mode.toString(8).padStart(4, '0');
}
