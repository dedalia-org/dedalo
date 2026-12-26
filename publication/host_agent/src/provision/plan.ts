/**
 * THE PLAN — pure: (layout, observed host) → the ordered Action[] that makes the host match
 * its declaration, or a PlanRefused naming every reason it will not. Never touches the host.
 *
 * Mirrors publication/site_builder/src/provision/plan.ts (HostState in, Action[] out,
 * describe(), assertPlanIsCoherent()) for one agent, without identities, links or removal.
 *
 * Order, always: mkdir/chown/chmod of directories (parents first, so a drifted parent is
 * fixed before its child is created) → write → chown/chmod of files → append-only (the audit
 * trail, LAST: the kernel refuses chown/chmod on an append-only file) → daemon-reload →
 * web-configtest → web-reload → enable → start → restart. Writes happen ONLY on drift: an
 * absent file, or a file carrying our valid stamp whose bytes differ from the render. A
 * file that is not ours (no stamp) or that was hand-edited (stamp ≠ body) is REFUSED.
 *
 * TRUST (finding: what root runs or grants must not be replaceable from below). The pinned
 * code — the configtest binary (root's rules oneshot runs it), php_bin, bun_bin, agent_dir and
 * its entry point — and every ancestor of each must be real (the leaf not a symlink), owned
 * by root and not group- or world-writable; so must every existing ancestor of every managed
 * tree, outside the trees themselves. Facts are lstat facts (observeHost); ancestors at or
 * above `host.trustRoot` ('/' in production) are not judged.
 *
 * ACCESS (finding: a root-only agent_dir passed every trust check, then systemd failed
 * "Changing to the requested working directory failed: Permission denied"). Trust is not
 * reach: the account that RUNS the pinned code must be able to read and run it, judged like
 * the kernel with the credentials its unit gives it (./access.ts; accessRefusals below). Since
 * owner ruling 2026-12-16 (RCZ-057) the agent and v2 run ROOT'S RUNTIME COPY (agent_runtime.ts,
 * planAgentRuntime): agent_dir and bun_bin are sources only root reads, so the way down to the
 * copy is judged for them, never agent_dir. And on a unix listener engine_group must not be a
 * group our own accounts own (engineGroupRefusal).
 *
 * THE AUDIT TRAIL IS APPEND-ONLY BY THE KERNEL (the audit contract, instance/roots.ts): the
 * file is created empty, agent-owned 0600, then given FS_APPEND_FL (`chattr +a`, an
 * `append-only` action). Once it carries the attribute its owner and mode cannot change in
 * place, so metadata drift on it is REFUSED (fix by hand), never planned.
 *
 * NO TEST SCRATCH TREE IN THE AGENT'S CHECKOUT. The agent's config falls back to the
 * committed `.env.test` (test mode: a public dummy token, unscrubbed 5xx detail) only when
 * `<agent_dir>/.test-tmp/` declares itself the suite's (src/config.ts TEST_SCRATCH_MARKER,
 * planted by the suite's preload). A provisioned agent_dir is root-owned and not writable by
 * the agent, so refusing a `.test-tmp` here makes that fallback unreachable on a host.
 *
 * NO DEVELOPMENT DEPENDENCY IN THE AGENT'S CHECKOUT. The deployment install is frozen and
 * production-only (`bun run hostagent:install` = `bun install --frozen-lockfile --production`):
 * a `<agent_dir>/node_modules/<devDependency>` means the tree was prepared with the dev
 * install or the suite ran in it — build tools the publication host never needs, refused like
 * `.test-tmp` (the OUTCOME is gated, not the script's spelling).
 *
 * SITE, SELINUX AND HOST-WIDE STATE (provision init, step 1; spec S4, S5, S9, S11, §5.9). With a
 * `site`: the web include and the dedicated v1 pool are artifacts with POST-RENAME validators (`web`,
 * `fpm`: apply.ts installValidatedPostRename, under the host web lock), the v1 pool's own
 * directories are created, and the tail gains fpm-configtest → fpm-reload. On an SELinux host the
 * instance's file-context rules are imported in one `semanage import` transaction (and a v2 port label
 * an earlier apply registered is unregistered there: v2 has no port since RCZ-049), then relabelled
 * (restorecon), both before every configtest op; an operator rule on one of our specs with another
 * type is REFUSED (never overridden). A layout
 * whose labels need the provisioner's own policy module (the v2 tree, every layout since 2026-10-09:
 * selinux_module.ts) gets its stamped source written and `semodule -i`'d BEFORE the import that names
 * its type; when no declaration on the host needs it any more, it is removed AFTER the import that
 * unregistered its last rule — a module of that name that is not ours is refused, never replaced. Every
 * declaration ensures the HOST-WIDE directories (HOST_BASE, its locks; on nginx `conf_d` the map and
 * renderer directories) — each created under a temporary name and renamed, an existing one with other
 * metadata refused, never chowned — and the two host lock files; on nginx `conf_d` the plan also
 * rewrites the renderer's identities.json and sweeps contributions no declaration owns. The caller
 * holds the host provision lock around planning and applying (apply.ts lockHostProvision).
 *
 * ZERO-DEPENDENCY.
 */
import { dirname, join } from 'node:path';
import { AUDIT_DIR_CLOSED_MODE } from '../instance/roots';
import { envelopeFolders, envelopePcre, refuseDirectives } from '../rules/directives';
import { HOST_MAP_BINDINGS_FILE, type HostMapIdentity, type HostMapRefusal, parseBindings, parseHostMapResult } from '../rules/host_map';
import { txnPaths } from '../rules/txn';
import type { AccountGroups, Credentials } from './access';
import { accountCredentials, chmodFix, EXECUTE, missingAccess, READ, unitCredentials } from './access';
import type { RuntimeRootEntry } from './agent_runtime';
import { AGENT_RUNTIME_SWITCH_TEMP, AGENT_RUNTIME_VERSION_NAME, agentRuntimeDecision, PROVISION_TEMP_SUFFIX, renderAgentRuntimeVersion, runtimeRemovals } from './agent_runtime';
import { AUDIT_ROTATOR_FILES, auditRotatorDecision, renderAuditRotatorVersion } from './audit_rotator';
import type { RestoreconTarget } from './exec_contract';
import { instanceFapolicydRules } from './fapolicyd_instance';
import type { RuntimeLstat } from './fapolicyd_rules';
import { isOurFapolicydRules, renderFapolicydRules } from './fapolicyd_rules';
import { bodyHash, HOST_STAMP_INSTANCE, hasDrifted, parseStamp } from './hash';
import {
  IDENTITIES_FILE,
  MAP_GRAMMAR,
  MAP_RENDERER_FILES,
  MAP_RENDERER_REVISION,
  parseRendererVersion,
  rendererInstallDecision,
  renderIdentities,
  renderRendererVersion,
} from './host_map_renderer';
import type { AgentLayout, FapolicydLayout, HostLockName, ModeKey, WebServer } from './layout';
import {
  DEFAULT_PATHS,
  ENGINE_ACCOUNT_PLACEHOLDER,
  ENGINE_GROUP_SUFFIX,
  FAPOLICYD_LOADED_NAME,
  groupName,
  HOST_LOCK_FILES,
  HOST_MAP_UNIT,
  MODES,
  markerContent,
  ownerName,
  PUBHOST_GROUP,
  SERVICE_TOKEN_BYTES,
  SYSTEM_LAYOUT,
  SYSTEMD_FLOOR,
  WEB_CONFIGTEST_CANDIDATES,
  webLogBase,
} from './layout';
import { auditRotateTimerRenderer, auditRotateUnitName, auditRotateUnitRenderer } from './render/audit_rotate';
import { engineFragmentRenderer } from './render/engine_fragment';
import { envRenderer } from './render/env';
import { fpmPoolRenderer } from './render/fpm_pool';
import { hostMapUnitRenderer } from './render/host_map_unit';
import { logrotateRenderer, v1LogrotateRenderer } from './render/logrotate';
import { nginxMapIncludeRenderer } from './render/nginx_map_include';
import { polkitRenderer } from './render/polkit';
import { rulesApplyUnitRenderer } from './render/rules_apply_unit';
import { sudoersRenderer } from './render/sudoers';
import type {
  Artifact,
  ArtifactEffect,
  ArtifactKind,
  ArtifactService,
  ArtifactValidator,
  Renderer,
  RenderFacts,
  UnitGroups,
  WriteValidator,
} from './render/types';
import { ARTIFACT_EFFECTS, ARTIFACT_KINDS, PENDING_FACTS } from './render/types';
import { agentUnitGroups, agentUnitRenderer } from './render/unit_agent';
import { v2ScratchUnitRenderer, v2UnitGroups, v2UnitRenderer } from './render/unit_v2';
import { MEDIA_RULES_FILE_PREFIX, webIncludeRenderer } from './render/web_include';
import { owedEffects, POLKIT_UNIT, restartEffects, restartOwedPath } from './restart_owed';
import type { RecordedArtifact, RecordedTree } from './retire';
import {
  currentRecord,
  encodeRecord,
  formerV2Unit,
  formerV2UnitProblem,
  parseRecord,
  RETIRABLE_KINDS,
  RETIRED_SUFFIX,
  recordPath,
  retiredFileProblem,
  retiredOf,
  retiredTreeProblem,
  TRUST_KIND,
  TRUST_UNIT_KIND,
} from './retire';
import {
  RULES_APPLIER_CONFIG_FILE,
  RULES_APPLIER_FILES,
  renderRulesApplierVersion,
  rulesApplierDecision,
} from './rules_applier';
import type { ImportEntry, SelinuxEquivalences, SelinuxRuleFacts } from './selinux';
import {
  encodeSelinuxState,
  fcontextEntry,
  importLines,
  isHomeLayout,
  labelScope,
  moduleNeeded,
  parseSelinuxState,
  portEntry,
  restoreconTargets,
  SELINUX_IMPORT_NAME,
  SELINUX_STATE_NAME,
  selinuxRules,
  siteLogsProvisioned,
  V2_PORT_TYPE,
} from './selinux';
import type { SelinuxModuleObserved } from './selinux_module';
import {
  FOREIGN_MODULE_HINT,
  installedModule,
  moduleSourceProblem,
  renderSelinuxModule,
  SELINUX_MODULE_FILE_MODE,
  SELINUX_MODULE_NAME,
  selinuxModulePath,
  V2_TREE_TYPE,
} from './selinux_module';
import type { V2MoveAction, V2MoveObserved, V2MovePlan } from './v2_move';
import { describeV2Move, planV2Move, v2MoveFact, v2MovePaths } from './v2_move';

/* ── the renderer registry ────────────────────────────────────────────────────────── */

/** One renderer per ARTIFACT_KINDS entry. */
export const RENDERERS: readonly Renderer[] = Object.freeze([
  envRenderer,
  agentUnitRenderer,
  v2UnitRenderer,
  v2ScratchUnitRenderer,
  sudoersRenderer,
  polkitRenderer,
  engineFragmentRenderer,
  webIncludeRenderer,
  fpmPoolRenderer,
  nginxMapIncludeRenderer,
  hostMapUnitRenderer,
  logrotateRenderer,
  v1LogrotateRenderer,
  auditRotateUnitRenderer,
  auditRotateTimerRenderer,
  rulesApplyUnitRenderer,
]);

/** THE CENSUS, both ways: no kind twice, no kind without a renderer. Throws. */
export function assertRendererCensus(renderers: readonly Renderer[]): void {
  const seen = new Set<ArtifactKind>();
  for (const renderer of renderers) {
    if (seen.has(renderer.kind)) {
      throw new Error(`render: two renderers claim the kind '${renderer.kind}'`);
    }
    seen.add(renderer.kind);
  }
  for (const kind of ARTIFACT_KINDS) {
    if (!seen.has(kind)) {
      throw new Error(`render: no renderer is registered for the artifact kind '${kind}'`);
    }
  }
}
assertRendererCensus(RENDERERS);

/** Every artifact this instance should hold, sorted by path; one path one artifact, all stamped. */
export function renderAll(
  layout: AgentLayout,
  facts: RenderFacts = PENDING_FACTS,
  renderers: readonly Renderer[] = RENDERERS,
): Artifact[] {
  const artifacts: Artifact[] = [];
  const byPath = new Map<string, ArtifactKind>();
  for (const renderer of renderers) {
    if (renderer.appliesTo && !renderer.appliesTo(layout)) continue;
    for (const produced of renderer.render(layout, facts)) {
      if (produced.kind !== renderer.kind) {
        throw new Error(`render: the '${renderer.kind}' renderer produced a '${produced.kind}' artifact`);
      }
      const first = byPath.get(produced.path);
      if (first) {
        throw new Error(`render: '${produced.path}' would be written twice (${first}, ${produced.kind})`);
      }
      const parsed = parseStamp(produced.body);
      const stampedFor = produced.hostWide ? HOST_STAMP_INSTANCE : layout.instance;
      if (!parsed || parsed.kind !== produced.kind || parsed.instance !== stampedFor || hasDrifted(produced.body)) {
        throw new Error(`render: the ${produced.kind} artifact for '${produced.path}' is not validly stamped`);
      }
      byPath.set(produced.path, produced.kind);
      artifacts.push(produced);
    }
  }
  return artifacts.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/* ── the observed host ────────────────────────────────────────────────────────────── */

export type EntryType = 'dir' | 'file' | 'symlink' | 'other';

export interface PathFacts {
  readonly type: EntryType;
  readonly uid: number;
  readonly gid: number;
  /** Permission bits only (`& 0o7777`). */
  readonly mode: number;
  /** Device and inode (observeHost's lstat): carried into a pinned door's expectation (PinExpectation). */
  readonly dev?: number;
  readonly ino?: number;
  /** A symlink's fully resolved path (realpath), when it resolves: the refusal names what to declare. */
  readonly target?: string;
}

export interface UnitFacts {
  readonly enabled: boolean;
  readonly active: boolean;
  /**
   * systemd's NeedDaemonReload: its unit file changed on disk since it was loaded. Observed for the
   * units this plan renders (observeHost managedUnitNames); a yes plans `daemon-reload` even with no
   * write — an apply killed between its unit writes and its reload is finished by the next one
   * (coordinator review of the versioned copies, finding 0).
   */
  readonly needsReload?: boolean;
}

/**
 * One of root's code copies as observed (ROOT COPIES SWITCHED WHOLE: agent_runtime.ts): `installed`,
 * the VERSION text of the version `current` names (null = none); `active`, that version directory's
 * name (null = no link); `linkProblem`, why `current` is not root's switch (runtimeLinkVerdict —
 * refused); `entries`, the copy's real directory, one level (what a switch leaves is removed).
 */
export interface RootCopyObserved {
  readonly installed: string | null;
  readonly active: string | null;
  readonly linkProblem: string | null;
  readonly entries: readonly RuntimeRootEntry[];
}

export interface HostState {
  /** Ancestors at or above this directory are not trust-checked. Production: '/'. */
  readonly trustRoot: string;
  /** Managed files observed carrying the append-only attribute (only the audit trail is probed). */
  readonly appendOnly: ReadonlySet<string>;
  /** lstat facts (never followed) of every managed path, the pinned code, and their ancestors. */
  readonly paths: ReadonlyMap<string, PathFacts>;
  /** Contents of the marker and of every artifact path that is a file; null = unreadable. Never a credential, never the audit log. */
  readonly contents: ReadonlyMap<string, string | null>;
  readonly users: ReadonlyMap<string, number>;
  readonly groups: ReadonlyMap<string, number>;
  readonly units: ReadonlyMap<string, UnitFacts>;
  /** Database groups (`id -g`, `id -G`) of agent_user, v1.user and v2.user; absent = unresolved. */
  readonly accountGroups: ReadonlyMap<string, AccountGroups>;
  /** agent_dir's whole tree as observeHost walked it (each path's lstat facts are in `paths`). */
  readonly agentTree: AgentTree;
  // ── provision init, step 1 (all optional: a HostState without them is a host without them) ──
  /** `systemctl --version` (spec S10); absent/null = unknown, the floor is not judged. */
  readonly systemdVersion?: number | null;
  /** The SELinux facts (spec S9); absent = no SELinux on this host. */
  readonly selinux?: SelinuxObserved;
  /**
   * The other declarations in the config base and their agent users' uids (identities.json, the
   * contribution sweep, the port-label lifecycle). ABSENT = not observed: the plan then neither
   * rewrites identities.json nor sweeps (it would drop every other instance) and says so (planReport).
   */
  readonly siblings?: readonly SiblingFacts[];
  /** The entries of the host map's contrib directory (nginx `conf_d`), lstat only. Absent = not listed. */
  readonly contributions?: readonly ContributionFacts[];
  /** With a site: the web server's own dump lists the include (DUMP_INCLUDES / nginx -T). null/absent = unknown. */
  readonly webReference?: boolean | null;
  /**
   * nginx `conf_d` (spec §13.5): root's renderer copy as observed (RootCopyObserved) and the digest of
   * THIS agent_dir's renderer closure (null = it could not be read whole). Absent = not observed: the
   * renderer is then not installed by this plan (planReport says so).
   */
  readonly renderer?: RootCopyObserved & { readonly ownDigest: string | null };
  /**
   * Root's audit-rotator copy (audit_rotator.ts, RCY-100) as observed (RootCopyObserved) and the digest
   * of THIS agent_dir's rotator closure and bun_bin (null = not readable whole). Absent = not observed:
   * the rotator is then not installed by this plan (and the unit cannot run).
   */
  readonly auditRotator?: RootCopyObserved & { readonly ownDigest: string | null };
  readonly rulesApplier?: RootCopyObserved & { readonly ownDigest: string | null };
  /**
   * Root's agent runtime copy (agent_runtime.ts; owner ruling 2026-12-16, RCZ-057): the VERSION text
   * of the version `current` names (null = none), the file set derived from agent_dir (runtimeFileSet;
   * null when `problems` say it cannot be built), the digest of that set and bun_bin (null = not
   * readable whole), whether the serving version's `bun` already holds bun_bin's bytes (null = no
   * version serves). Review finding 7: `active`, the version directory `current` names (null = no
   * link); `linkProblem`, why `current` is not root's switch (runtimeLinkVerdict — refused); `entries`,
   * the instance runtime directory's own entries, one level (what a switch leaves is removed). Absent
   * = not observed: no copy is installed by this plan (and the units cannot start).
   */
  readonly agentRuntime?: RootCopyObserved & {
    readonly files: readonly string[] | null;
    readonly problems: readonly string[];
    readonly ownDigest: string | null;
    readonly bunCurrent: boolean | null;
  };
  /** nginx `conf_d`: the live host map exists, and the root renderer's last `result.json` and its `bindings.json` (null = none). */
  readonly hostMap?: { readonly live: boolean; readonly result: string | null; readonly bindings: string | null };
  /**
   * fapolicyd hosts (layout.fapolicyd): whether the daemon runs, and the gid of fapolicyd's own
   * group (null = no such group). The rule file's lstat facts and text are in `paths` /
   * `contents`. `bunDirEntries`: the names in bun_bin's directory (null = it could not be listed) —
   * the execute rule names that directory whole (fapolicyd_instance.ts runtimeStrangers).
   * Absent on a fapolicyd layout = not observed: the plan refuses (it cannot judge).
   */
  readonly fapolicyd?: { readonly daemonActive: boolean; readonly gid: number | null; readonly bunDirEntries: readonly string[] | null };
  /**
   * The instances of this v2's scratch template systemd lists, failed ones included (exec.ts
   * listedScratchInstances over `systemctl list-units --all`). Absent = not observed (the listing
   * failed): the plan then clears none — "not observed" is never "none listed".
   */
  readonly scratchInstances?: readonly { readonly unit: string; readonly slot: number | null }[];
  /** API v2's old place under the state root, and what the new one lacks of it (v2_move.ts). Absent = not observed. */
  readonly v2Move?: V2MoveObserved;
}

/** What observeHost learns of SELinux (spec S9, §5.9). */
export interface SelinuxObserved {
  readonly mode: 'absent' | 'disabled' | 'permissive' | 'enforcing';
  /** `/etc/selinux/<SELINUXTYPE>/` exists and semanage is installed (the disabled-with-store branch). */
  readonly storePresent: boolean;
  /** `semanage fcontext -l -C`: the local file-context rules. */
  readonly localFcontext: readonly { readonly spec: string; readonly type: string }[];
  /** The policy's path equivalences (`file_contexts.subs`, `.subs_dist`): how a spec must be spelled here. */
  readonly equivalences: SelinuxEquivalences;
  /** `semanage port -l -C`: the local port labels. */
  readonly localPorts: readonly { readonly type: string; readonly proto: string; readonly port: number }[];
  /** `semanage port -l` (policy and local), tcp: port → type. */
  readonly portTypes: ReadonlyMap<number, string>;
  /** `restorecon -n -v` over this instance's existing targets: what would be relabelled. */
  readonly pending: readonly { readonly path: string; readonly from: string; readonly to: string }[];
  /** `<configBase>/<instance>/selinux.state` (what the last apply registered), null = absent. */
  readonly state: string | null;
  /** getsebool of SELINUX_BOOLEANS (read, never written by the provisioner). */
  readonly booleans: Readonly<Record<string, boolean>>;
  /** The media root lies on a local or `seclabel` filesystem (a network mount is labelled by its own `context=`). */
  readonly mediaLabelable: boolean;
  /** The provisioner's policy module as installed (`semodule --list-modules=full`, `-E`); NO_MODULE = none. */
  readonly module: SelinuxModuleObserved;
}

export interface SiblingFacts {
  /** Its media root may be labelled (SelinuxObserved.mediaLabelable, asked for ITS root); absent = yes. */
  readonly mediaLabelable?: boolean;
  readonly layout: AgentLayout;
  /** The sibling's agent user's uid; null = that account does not exist. */
  readonly agentUid: number | null;
}

export interface ContributionFacts {
  /** The file name in the contrib directory. */
  readonly name: string;
  readonly type: EntryType;
  readonly uid: number;
}

/**
 * agent_dir's tree: agent_dir first, then every entry below it — lstat, never followed (a
 * symlink is an entry, not a door out of the tree). `incomplete` says why the walk stopped
 * short (past AGENT_TREE_WALK_CAP, an unlistable directory); plan REFUSES then, never skips.
 */
export interface AgentTree {
  readonly paths: readonly string[];
  readonly incomplete: string | null;
}

/** The most entries observeHost walks in agent_dir. A checkout (src/, node_modules/, package.json…) is a few hundred. */
export const AGENT_TREE_WALK_CAP = 20_000;

/** The suite's scratch tree inside a package checkout (tests/fixtures/instance.ts SCRATCH_DIR_NAME). */
export const TEST_SCRATCH_DIR = '.test-tmp';

/** Where observeHost looks for a test scratch tree in the agent's checkout. */
export function agentScratchPath(layout: AgentLayout): string {
  return join(layout.agentDir, TEST_SCRATCH_DIR);
}

/**
 * The agent package's devDependencies (publication/host_agent/package.json), sorted. A
 * literal, not a package.json import, because this module is zero-dependency
 * (tests/provision_zero_dep.test.ts); tests/provision_plan.test.ts holds it EQUAL to the
 * package's devDependencies, so adding one there without here is red. None may be installed
 * in agent_dir.
 */
export const AGENT_DEV_DEPENDENCIES: readonly string[] = Object.freeze(['@types/bun', 'typescript']);

/** Where observeHost looks for an installed development dependency in the agent's checkout. */
export function agentDevDependencyPaths(layout: AgentLayout): string[] {
  return AGENT_DEV_DEPENDENCIES.map(name => join(layout.agentDir, 'node_modules', name));
}

/* ── trust ────────────────────────────────────────────────────────────────────────── */

/** The strict ancestors of `path` strictly below `trustRoot`, shallowest first. */
export function ancestorsBelow(path: string, trustRoot: string): string[] {
  const out: string[] = [];
  for (let dir = dirname(path); dir !== trustRoot; dir = dirname(dir)) {
    if (dir === dirname(dir)) throw new Error(`plan: '${path}' is not under the trust root '${trustRoot}'`);
    out.unshift(dir);
  }
  return out;
}

/**
 * THE ANCESTRY LAW (spec §2.2, exported for init's footgun guards): every directory strictly between
 * `trustRoot` and `path` must be a real directory (never a link) owned by root and not group- or
 * world-writable. One refusal line per bad directory; a directory already in `judged` is not judged
 * twice (several paths share ancestors); a missing ancestor is skipped (its leaf is refused there).
 */
export function judgeAncestors(
  label: string,
  path: string,
  trustRoot: string,
  lstat: (path: string) => PathFacts | null | undefined,
  rootUid: number,
  judged: Set<string>,
): string[] {
  const refusals: string[] = [];
  for (const dir of ancestorsBelow(path, trustRoot)) {
    if (judged.has(dir)) continue;
    judged.add(dir);
    const facts = lstat(dir);
    if (!facts) continue; // a missing ancestor means a missing leaf: refused there
    if (facts.type !== 'dir') {
      refusals.push(`'${dir}' (above ${label}) is a ${facts.type}, not a real directory — declare the canonical path`);
      continue;
    }
    const problem = trustProblem(facts, rootUid);
    if (problem) refusals.push(`'${dir}' (above ${label}) is ${problem}`);
  }
  return refusals;
}

/**
 * The polkit daemon's account. EL's polkit package ships its rules directory OWNED by it
 * (`/etc/polkit-1/rules.d` polkitd:root 0700, measured RHEL 9.8 polkit-0.117): the daemon that
 * EVALUATES a rules file already decides every grant, so its owning the directory the file sits in
 * gives it nothing it lacks. That one directory — the immediate parent of the instance's polkit rules
 * file, judged for that file only — may be the daemon's, never group- or world-writable
 * (polkitDirTrusted); every other ancestor of every target stays root's (apply.ts assertSafeParent
 * already lets the immediate parent of a renamed-into-place file be another principal's).
 */
export const POLKIT_DAEMON_USER = 'polkitd';

/** Whether `facts` is the polkit rules directory as the polkit package ships it (POLKIT_DAEMON_USER). */
export function polkitDirTrusted(facts: PathFacts | undefined, polkitdUid: number | undefined): boolean {
  return facts?.type === 'dir' && polkitdUid !== undefined && facts.uid === polkitdUid && (facts.mode & 0o022) === 0;
}

/** null when owned by root (uid 0 or the host's `root` uid) and not group/world-writable. */
export function trustProblem(facts: { readonly uid: number; readonly mode: number }, rootUid: number): string | null {
  if (facts.uid !== 0 && facts.uid !== rootUid) return `owned by uid ${facts.uid}, not root`;
  if ((facts.mode & 0o022) !== 0) return `group- or world-writable (mode ${octal(facts.mode & 0o777)})`;
  return null;
}

/**
 * RCZ-167: every directory between agent_dir and a file root copies into its own trees (the audit
 * rotator's closure, the host-map renderer's) must be a REAL directory of the walked tree, never a
 * symbolic link: the walk does not descend a link, so the bytes behind it were never judged, and
 * the copy's O_NOFOLLOW guards the last component only. One line per offending component.
 */
function closureLinkProblems(layout: AgentLayout, host: HostState): string[] {
  const components = new Set<string>();
  for (const file of new Set([...AUDIT_ROTATOR_FILES, ...MAP_RENDERER_FILES])) {
    const parts = file.split('/').slice(0, -1);
    for (let depth = 1; depth <= parts.length; depth += 1) components.add(join(layout.agentDir, ...parts.slice(0, depth)));
  }
  const problems: string[] = [];
  for (const dir of [...components].sort()) {
    const facts = host.paths.get(dir);
    if (facts !== undefined && facts.type !== 'dir') {
      problems.push(`'${dir}' (a ${facts.type} on the path of code root copies — it must be a real directory)`);
    }
  }
  return problems;
}

/**
 * A walk that stopped judged only PART of the tree root copies from — never "the rest is fine". (Once
 * the agent's reach of its checkout was judged, and this refusal lived there; since RCZ-057 the agent
 * never reads agent_dir, so it is the trust walk's own.)
 */
function incompleteWalkRefusals(layout: AgentLayout, host: HostState): string[] {
  if (host.agentTree.incomplete === null) return [];
  return [
    `agent_dir '${layout.agentDir}' could not be walked whole (${host.agentTree.incomplete}) — root copies the code ` +
      'it runs from this tree, so every entry must be judged; agent_dir must hold the agent checkout only (src/, node_modules/, package.json…)',
  ];
}

/**
 * RCY-259: EVERY entry of agent_dir's walked tree is root's and not group/world-writable — not only
 * the top directory and the entry. Root copies the audit rotator, the host-map renderer and the
 * agent runtime (the code the agent and v2 units run, RCZ-057) FROM this tree (audit_rotator.ts,
 * host_map_renderer.ts, agent_runtime.ts), so whoever can write any file of it (a hand
 * copy whose `chown -R` stopped half-way, a file a later edit left 0664) could have root run their
 * bytes. Symbolic links are entries never followed by the walk, so what a link points at is NOT
 * judged here — which is why no link may stand on the path of a file root COPIES (RCZ-167,
 * closureLinkProblems): the copy's reads refuse a link only in the LAST component (O_NOFOLLOW), so a
 * linked `src/provision` would hand root bytes from outside the judged tree.
 */
export function agentTreeTrustRefusals(layout: AgentLayout, host: HostState, rootUid: number): string[] {
  const incomplete = incompleteWalkRefusals(layout, host);
  const untrusted = [...untrustedTreeEntries(host, rootUid), ...closureLinkProblems(layout, host)];
  if (untrusted.length === 0) return incomplete;
  const examples = untrusted.slice(0, TREE_EXAMPLES).join(', ');
  const more = untrusted.length > TREE_EXAMPLES ? ', …' : '';
  return [
    ...incomplete,
    `agent_dir '${layout.agentDir}' holds ${untrusted.length} ${untrusted.length === 1 ? 'entry' : 'entries'} a non-root ` +
      `principal could replace (${examples}${more}) — root copies the code it runs from this tree: ` +
      `chown -R root:root ${layout.agentDir} && ${TREE_FIX(layout.agentDir)}`,
  ];
}

/** Each directory or file of the walked tree a non-root principal could replace, with why (links are closureLinkProblems'). */
function untrustedTreeEntries(host: HostState, rootUid: number): string[] {
  const untrusted: string[] = [];
  for (const path of host.agentTree.paths) {
    const facts = host.paths.get(path);
    if (!facts || (facts.type !== 'dir' && facts.type !== 'file')) continue;
    const problem = trustProblem(facts, rootUid);
    if (problem !== null) untrusted.push(`'${path}' (${problem})`);
  }
  return untrusted;
}

/* ── the account that runs it can read and run it ─────────────────────────────────── */

/**
 * Trust (above) proves no non-root principal can REPLACE the pinned code; this proves the
 * accounts that RUN it can REACH it. Root walks and reads everything, so a tree only root can
 * enter passes every trust check and then the unit dies at start ("Changing to the requested
 * working directory failed: Permission denied"). Judged per account with the credentials its
 * process gets (./access.ts), on lstat facts:
 *   - the agent and v2 (its unit and the scratch template): x on every existing directory above
 *     root's agent runtime copy (agent_runtime.ts, RCZ-057: what both run; the copy itself is
 *     made root 0755/0644 by this plan). agent_dir and bun_bin are sources only root reads;
 *   - the agent: r+x on php_bin (it runs the v1 syntax check — v1 only) and x above it;
 *   - x above state_root for the agent, v2 and v1 (the site's PHP-FPM pool reads the v1
 *     releases and config through it; no v1 account on a v2-only instance). state_root's own tree is the provisioner's (MODES):
 *     not re-judged here.
 */

/** One account that runs something on the host, with what its process gets. */
interface Runner {
  readonly name: string;
  /** `(the agent)`, `(v2)`, `(v1)`. */
  readonly role: string;
  readonly cred: Credentials;
}

/** A gid no file carries: the stand-in of a group this run creates (runners). */
const UNCREATED_GID = -1;

/** The agent's, v2's and v1's credentials, from the units this provisioner renders (render/unit_*.ts). */
function runners(layout: AgentLayout, host: HostState, refusals: string[]): { agent: Runner | null; v2: Runner | null; v1: Runner | null } {
  const { agentUser, v2User } = layout.identity;
  const v1User = layout.v1?.user ?? null;
  const database = (user: string, field: string): AccountGroups | null => {
    if (!host.users.has(user)) return null; // refused where accounts are checked
    const found = host.accountGroups.get(user);
    if (!found) refusals.push(`the groups of user '${user}' (${field}) could not be read (id -G ${user}) — this host's user database does not answer`);
    return found ?? null;
  };
  // The v2 socket group this run creates (socketGroupActions) is judged as held: no path the plan
  // judges is owned by it (only systemd's runtime directory is), so a gid nothing carries answers
  // exactly what the real one will — never "unresolved", which would skip judging the agent and v2.
  const gid = (group: string): number | null => host.groups.get(group) ?? (group === layout.v2.socketGroup ? UNCREATED_GID : null);

  // The credentials a unit gives: exactly the Group=/SupplementaryGroups= its renderer emits
  // (render/types.ts UnitGroups — the renderer writes its lines from the same value). A group
  // that does not resolve is refused where groups are checked: no runner is judged then.
  const fromUnit = (user: string, db: AccountGroups | null, groups: UnitGroups): Credentials | null => {
    if (!db) return null;
    const group = groups.group === null ? null : gid(groups.group);
    if (groups.group !== null && group === null) return null;
    const supplementary = groups.supplementary.map(gid);
    if (!supplementary.every((value): value is number => value !== null)) return null;
    return unitCredentials(host.users.get(user) as number, group, supplementary, db);
  };

  let agent: Runner | null = null;
  const agentCred = fromUnit(agentUser, database(agentUser, 'agent_user'), agentUnitGroups(layout));
  if (agentCred) agent = { name: agentUser, role: 'the agent', cred: agentCred };

  let v2: Runner | null = null;
  const v2Cred = fromUnit(v2User, database(v2User, 'v2.user'), v2UnitGroups(layout));
  if (v2Cred) v2 = { name: v2User, role: 'v2', cred: v2Cred };

  let v1: Runner | null = null;
  const v1Db = v1User === null ? null : database(v1User, 'v1.user');
  if (v1Db && v1User !== null) v1 = { name: v1User, role: 'v1', cred: accountCredentials(host.users.get(v1User) as number, v1Db) };
  return { agent, v2, v1 };
}

/** "read", "executed", "read and executed" — what the missing bits deny, for a file. */
function fileVerb(missing: number): string {
  const verbs = [missing & READ ? 'readable' : '', missing & EXECUTE ? 'executable' : ''].filter(Boolean);
  return verbs.join(' and ');
}

const TREE_FIX = (agentDir: string): string => `chmod -R u=rwX,go=rX ${agentDir}`;
const TREE_EXAMPLES = 3;

/** Every "cannot reach what it runs" problem, one line each: ACCOUNT, PATH and the exact fix. */
export function accessRefusals(layout: AgentLayout, host: HostState): string[] {
  const refusals: string[] = [];
  const { agent, v2, v1 } = runners(layout, host, refusals);
  const seen = new Set<string>();
  const once = (key: string, line: string): void => {
    if (seen.has(key)) return;
    seen.add(key);
    refusals.push(line);
  };
  const who = (runner: Runner): string => `${runner.name} (${runner.role})`;

  /** x on every directory strictly between the trust root and `target`. */
  const traverse = (runner: Runner | null, target: string): void => {
    if (!runner) return;
    for (const dir of ancestorsBelow(target, host.trustRoot)) {
      const facts = host.paths.get(dir);
      if (!facts || facts.type !== 'dir') continue; // missing or not a directory: refused by the trust checks
      const fix = chmodFix(dir, facts, runner.cred, EXECUTE);
      if (fix) once(`x ${runner.name} ${dir}`, `'${dir}' cannot be traversed by ${who(runner)} — ${fix}`);
    }
  };
  /** r+x on a pinned binary (and x above it). */
  const runs = (runner: Runner | null, field: string, path: string): void => {
    if (!runner) return;
    traverse(runner, path);
    const facts = host.paths.get(path);
    if (!facts || facts.type !== 'file') return; // refused by the pinned-code checks
    const fix = chmodFix(path, facts, runner.cred, READ | EXECUTE);
    if (fix) {
      const missing = missingAccess(facts, runner.cred, READ | EXECUTE);
      once(`rx ${runner.name} ${path}`, `${field} '${path}' is not ${fileVerb(missing)} by ${who(runner)} — ${fix}`);
    }
  };

  // The runtime the agent and v2 units run: root's copy (agent_runtime.ts, RCZ-057), created by this
  // plan root 0755 inside and 0644/0755 files, so only the way down to it is judged — agent_dir and
  // bun_bin are SOURCES root reads, never reached by the agent or v2 (a root 0700 agent_dir is fine).
  traverse(agent, layout.agentRuntimeDir);
  traverse(v2, layout.agentRuntimeDir);
  if (layout.v1 !== null) runs(agent, 'php_bin', layout.v1.phpBin);
  // The way down to the state root (its own tree is MODES').
  for (const runner of [agent, v2, v1]) traverse(runner, layout.state.root);
  return refusals;
}

/**
 * RULE: on a unix listener the socket is 0660 <agent>:<engine_group> (render/unit_agent.ts
 * Group=), so engine_group must be the group of the account that runs Dédalo on this machine.
 * A group one of OUR accounts already owns as its primary group (or the v2 group) is
 * certainly wrong: pairing would only ever say "unreachable". So is one they are MEMBERS of: the
 * public API's processes hold their account's groups, and could open the agent's socket (init blocks
 * the same state, compare.ts engineGroupItem; RDA-1606). What this cannot prove is that the work
 * system's account IS in the group — that account is unknown to the declaration; the install
 * guide's step-7 request through the socket is that proof.
 */
export function engineGroupRefusal(layout: AgentLayout, host: HostState): string | null {
  const { agentUser, v2User, v2Group, engineGroup } = layout.identity;
  const v1User = layout.v1?.user ?? null;
  if (layout.listen.kind !== 'unix' || engineGroup === null) return null;
  const gid = host.groups.get(engineGroup);
  if (gid === undefined) return null; // refused where groups are checked
  const primaryOf = (user: string): number | undefined => host.accountGroups.get(user)?.primary;
  let is: string | null = null;
  if (primaryOf(agentUser) === gid) is = "the agent's own group";
  else if (v1User !== null && primaryOf(v1User) === gid) is = "the v1 user's group";
  // By NAME: the declaration names both; the account primaries can only be compared by gid.
  else if (engineGroup === v2Group) is = 'the v2 group';
  else if (primaryOf(v2User) === gid) is = "the v2 user's group";
  if (is === null) return engineGroupMembers(layout, host, engineGroup, gid);
  return `engine_group '${engineGroup}' is ${is} — it must be a group that holds the account that runs Dédalo and nobody else (provision init creates ${ENGINE_ACCOUNT_PLACEHOLDER}${ENGINE_GROUP_SUFFIX})`;
}

/** The accounts of this instance that hold `engine_group` as a supplementary group, or null. */
function engineGroupMembers(layout: AgentLayout, host: HostState, engineGroup: string, gid: number): string | null {
  const { agentUser, v2User } = layout.identity;
  const ours = [...new Set([agentUser, ...(layout.v1 === null ? [] : [layout.v1.user]), v2User])];
  const members = ours.filter(user => host.accountGroups.get(user)?.all.includes(gid) === true);
  if (members.length === 0) return null;
  return (
    `engine_group '${engineGroup}' has ${members.map(user => `'${user}'`).join(', ')} as a member — every member can open the agent's socket, so ` +
    `it must hold the account that runs Dédalo and nobody else. Run: ${members.map(user => `gpasswd -d ${user} ${engineGroup}`).join(' && ')}, ` +
    `then restart what runs as ${members.length === 1 ? 'it' : 'them'} (a running program keeps its groups)`
  );
}

/* ── actions ──────────────────────────────────────────────────────────────────────── */

export type WriteLabel = ArtifactKind | 'marker' | 'credential' | 'audit_log' | 'host_identities' | 'host_contribution_reserve' | 'host_lock' | 'fapolicyd_rules' | 'selinux_module' | 'rules_applier_config' | 'media_rules';

export type WriteContent =
  | { readonly source: 'literal'; readonly body: string }
  | { readonly source: 'random'; readonly bytes: number };

interface Ownership {
  readonly owner: string;
  readonly group: string;
  readonly uid: number;
  readonly gid: number;
}

/**
 * A file installed with a POST-RENAME validator (web/fpm) keeps its rollback beside it until the
 * reload that loads it succeeded: the previous bytes at `<path>.dedalo-provision.bak` (a rewrite),
 * or an empty `<path>.dedalo-provision.created` marker (a create, rolled back by removal). Their
 * presence on a later run means "reload pending" — the plan reloads (spec §5.9), so a run that died
 * between the write and the reload never leaves a configuration on disk the server did not load.
 * Neither suffix ends in `.conf`: no include glob ever matches them.
 *
 * While one stands, the file on disk is NOT the one the server runs, so a further write replaces that
 * file alone and leaves the rollback as it is: the last LOADED state, the only one worth going back to
 * (RDA-817; rules/txn.ts keeps the same rule for the media rules).
 */
export const VALIDATED_BACKUP_SUFFIX = '.dedalo-provision.bak';
export const VALIDATED_CREATED_SUFFIX = '.dedalo-provision.created';

/** The rollback standing beside a web/fpm file, or null: what the server runs is the file itself. */
function pendingRollback(host: HostState, art: Artifact): 'rewrite' | 'create' | null {
  if (art.validate !== 'web' && art.validate !== 'fpm') return null;
  if (host.paths.has(`${art.path}${VALIDATED_BACKUP_SUFFIX}`)) return 'rewrite';
  return host.paths.has(`${art.path}${VALIDATED_CREATED_SUFFIX}`) ? 'create' : null;
}

/**
 * What a reload restores when the server is not active after it. `retire`: a retired FPM pool
 * (retire.ts) waits at `<path>.dedalo-provision.bak` until the reload succeeded — restored by
 * renaming it back, dropped after a good reload.
 */
export interface RestoreEntry {
  readonly path: string;
  readonly disposition: 'create' | 'rewrite' | 'retire';
}

/** The host web lock a validator or a configtest+reload pair is taken under (spec S12 3). */
export interface HostLockRef {
  readonly dir: string;
  readonly uid: number;
  readonly gid: number;
}

/**
 * WHAT THE PINNED PARENT MUST BE (security review S3-1). "A root directory closed to others" is not
 * enough: any such directory an attacker could substitute (the agent's own `publication_api/<api>/`
 * may hold one root left behind, a package's spare root:root 0755 directory) would pass. The caller
 * states the parent it EXPECTS — exact owner, group and mode (the MODES row for the state tree's
 * `shared/`; the observed facts for `/var/log/<server>`) and, when the plan observed it, the
 * directory's identity (observeHost's dev + ino, carried in the action) — and anything else is refused.
 */
export interface PinExpectation {
  /** The directory pinned: the entry's parent. A door refuses a pin whose parent is another. */
  readonly parent: string;
  readonly uid: number;
  readonly gid: number;
  /** Permission bits (`& 0o7777`). */
  readonly mode: number;
  /** The identity observed (observeHost lstat), when the plan observed the directory. */
  readonly dev?: number;
  readonly ino?: number;
}

export interface MkdirAction extends Ownership {
  readonly op: 'mkdir';
  readonly path: string;
  readonly mode: number;
  /**
   * HOST-WIDE (spec §5.9): created as this temporary sibling, fchown/fchmod'ed through its
   * descriptor, then renamed into place — no other process ever sees it with the wrong metadata.
   */
  readonly via?: string;
  /** The parent pinned (rule 1's one exception, apply.ts pinnedParentOf) and what it must be. */
  readonly pin?: PinExpectation;
}
export interface WriteAction extends Ownership {
  readonly op: 'write';
  readonly path: string;
  readonly label: WriteLabel;
  readonly content: WriteContent;
  readonly disposition: 'create' | 'rewrite';
  readonly mode: number;
  readonly validate: ArtifactValidator | null;
  /** The rollback of an earlier write whose reload never came: `path` holds what the server never loaded (pendingRollback). */
  readonly unloaded?: RestoreEntry['disposition'];
  /** What `validate` runs (null for none); web/fpm also name the host web lock they are taken under. */
  readonly validator?: WriteValidator | null;
  readonly lock?: HostLockRef;
}
export interface ChownAction extends Ownership {
  readonly op: 'chown';
  readonly path: string;
  readonly pin?: PinExpectation;
}
export interface ChmodAction {
  readonly op: 'chmod';
  readonly path: string;
  readonly mode: number;
  readonly pin?: PinExpectation;
}
export interface DaemonReloadAction {
  readonly op: 'daemon-reload';
}
export interface WebConfigtestAction {
  readonly op: 'web-configtest';
  readonly server: WebServer;
  readonly bin: string;
  /** Held from this configtest through the reload that follows it. */
  readonly lock?: HostLockRef;
}
export interface WebReloadAction {
  readonly op: 'web-reload';
  readonly unit: string;
  /**
   * The files this run wrote with the `web` validator: restored from their backups when the
   * server is not active after the reload (an AVC or a bad module kills the master at reload).
   */
  readonly restore?: readonly RestoreEntry[];
  readonly server?: WebServer;
  readonly bin?: string;
}
export interface FpmConfigtestAction {
  readonly op: 'fpm-configtest';
  readonly bin: string;
  readonly lock?: HostLockRef;
}
export interface FpmReloadAction {
  readonly op: 'fpm-reload';
  readonly unit: string;
  readonly bin: string;
  /** The pool files this run wrote: restored when the FPM master is not active after the reload. */
  readonly restore: readonly RestoreEntry[];
}
export interface UnitAction {
  readonly op: 'enable' | 'start' | 'restart';
  readonly unit: string;
}
/**
 * RCY-104 × RCY-373 (RCZ-049): a v2 scratch instance listed that is NO SLOT — a legacy port instance
 * (an agent from before the socket ruling, or an ephemeral-port one before that). The polkit rule
 * grants the agent start/stop of the slots only, so the agent can never stop it. Root stops it and
 * resets its failed state, so after apply every listed scratch instance is one the agent may stop.
 */
export interface ScratchClearAction {
  readonly op: 'scratch-clear';
  readonly unit: string;
}
/**
 * THE v2 SOCKET GROUP (owner ruling 2026-12-17, Q5/RCZ-049): created when missing (`groupadd
 * --system`), and the web server's account put in it (`usermod -aG`) when it is not — FIRST in the
 * tail, before any unit (re)starts with it as Group= and before the web server's reload, whose new
 * workers take the group (initgroups at their start). Only these two doors (exec.ts
 * v2SocketGroupProblem / v2SocketMemberProblem): the derived group, a web server's account. Each
 * action carries the declaration's instance, so the door accepts exactly v2SocketGroup(instance)
 * and no other instance's group (owner ruling 2026-12-17, Q11).
 */
export interface GroupCreateAction {
  readonly op: 'group-create';
  readonly instance: string;
  readonly group: string;
}
export interface GroupJoinAction {
  readonly op: 'group-join';
  readonly instance: string;
  readonly group: string;
  readonly user: string;
}
/** `chattr +a` on the audit trail (the audit contract, instance/roots.ts). */
export interface AppendOnlyAction {
  readonly op: 'append-only';
  readonly path: string;
}
/**
 * The contribution sweep (spec §5.9) and a RETIRED artifact (retire.ts): renamed to the
 * provisioner temp name, then removed — never followed. With `validator` (a retired FPM pool):
 * under the host web lock, renamed to `<path>.dedalo-provision.bak`, then the FPM configtest —
 * restored when it fails; the backup stays for the reload (`keepRollback`) or goes at once.
 */
export interface RemoveAction {
  readonly op: 'remove';
  readonly path: string;
  readonly why: string;
  readonly validator?: { readonly kind: 'fpm'; readonly bin: string; readonly unit: string };
  readonly lock?: HostLockRef;
  readonly keepRollback?: boolean;
}
/**
 * `bindings.json` without the envelopes of `instances` (host_map.ts withoutBindings), read and
 * written UNDER the host web lock: root's map renderer adds bindings there at any push, and a body
 * computed when the host was observed would drop the one it added since (RDA-472).
 */
export interface MapUnbindAction extends Ownership {
  readonly op: 'map-unbind';
  readonly path: string;
  readonly instances: readonly string[];
  readonly mode: number;
  readonly why: string;
  readonly lock: HostLockRef;
}
/**
 * A RETIRED TREE (retire.ts), in the tail after the agent restarted: renamed to
 * `<path>.dedalo-provision.retired` (`resume`: that temp is left over, the rename is done),
 * chowned root:root and chmodded 0700 through the entry door, then `rm -rf --one-file-system`.
 */
export interface RemoveTreeAction {
  readonly op: 'remove-tree';
  readonly path: string;
  readonly temp: string;
  readonly resume: boolean;
  readonly uid: number;
  readonly gid: number;
}
/**
 * A non-directory a root copy's real directory holds beyond what it serves and keeps (the flat files
 * of the in-place copy every host held before versions, a stray name): removed IN THE TAIL, after
 * daemon-reload — the loaded unit may still name it until the reload (coordinator review of the
 * versioned copies, finding 0) — and after the restarts, like a retired version.
 */
export interface RemoveLeftoverAction {
  readonly op: 'remove-leftover';
  readonly path: string;
  readonly why: string;
}
/** The provision record (retire.ts), LAST: a run that failed earlier keeps the previous one. */
export interface ProvisionRecordAction {
  readonly op: 'provision-record';
  readonly path: string;
  readonly body: string;
  readonly uid: number;
  readonly gid: number;
}
/**
 * One version of one of root's code copies — the agent runtime's, the audit rotator's, the host map
 * renderer's (agent_runtime.ts ROOT COPIES SWITCHED WHOLE, review finding 7): the files, the Bun, the
 * empty bunfig and VERSION (last, fsynced) into the FRESH directory `dir` (`<root>/<digest>`, made root
 * `mode` here — a leftover of an install that stopped half-way, never named, retired first: `clear`),
 * THEN `link` (`<root>/current`) pointed at it by rename. Killed before the rename, `link` still names
 * the previous version, whole. The clear renames onto `<dir>.dedalo-provision.retired`: a retirement
 * of that name cut short earlier is finished first (`resumeRetired`, final review #8/#9).
 */
export interface RuntimeInstallAction {
  readonly op: 'runtime-install';
  /** Whose copy, for describe() and apply's refusals ("root's audit rotator copy"). */
  readonly label: string;
  /** The copy's real directory (`<host_base>/runtime/<instance>` and its twins): must exist (the plan's directories make it). */
  readonly root: string;
  readonly dir: string;
  readonly link: string;
  /** The version directory's and its subdirectories' mode (MODES: root 0755 for every copy). */
  readonly mode: number;
  readonly clear: boolean;
  /**
   * `<dir>.dedalo-provision.retired` is a directory (a retirement of this name cut short): removed
   * before anything else here — the clear's rename could not land on it, and the tail runs too late.
   */
  readonly resumeRetired: boolean;
  readonly sourceDir: string;
  readonly files: readonly string[];
  /** Every subdirectory the files need (relative, parents first): all made, the directory is fresh. */
  readonly subdirs: readonly string[];
  readonly bun: string;
  /**
   * The copied bytes must make `dir`'s digest before VERSION and the switch (review round 3 #4) — the
   * Bun counted when the copy's identity counts it (the agent runtime, the rotator; not the renderer).
   */
  readonly bunInDigest: boolean;
  readonly versionBody: string;
  readonly why: string;
  readonly uid: number;
  readonly gid: number;
}
/** One `semanage import` transaction, then `selinux.state` (spec S9, §5.9). */
export interface SelinuxImportAction {
  readonly op: 'selinux-import';
  /** `<configBase>/<instance>/selinux.import` — written as its provisioner temp (root 0600), removed after. */
  readonly file: string;
  /** Empty when only the registration history moved (rules registered by an earlier run). */
  readonly lines: readonly string[];
  readonly statePath: string;
  readonly stateBody: string;
  /** root's uid/gid (the import temp and the state file are root's). */
  readonly uid: number;
  readonly gid: number;
}
/**
 * `fagenrules --load` whenever a running fapolicyd has not loaded the instance's rule file AS
 * RENDERED (fapolicyd_instance.ts) — this run wrote it, or an earlier run did and its load never
 * happened or failed (review febefad040 F1): rules.d compiled, the daemon told to read it. In the
 * tail BEFORE every start and restart: the agent and v2 run code only the new file lets them open.
 * `record` is written by apply AFTER the command exited 0 (layout.ts FAPOLICYD_LOADED_NAME) — the
 * only proof the next plan takes that the load happened.
 */
export interface FapolicydRulesLoadAction {
  readonly op: 'fapolicyd-rules-load';
  readonly path: string;
  readonly record: { readonly path: string; readonly body: string; readonly uid: number; readonly gid: number };
}
/**
 * `fapolicyd-cli --update` after this run REMOVED the instance's retired trust file (retire.ts
 * TRUST_KIND): the daemon rereads its trust sources and forgets the lines. AFTER the rules load —
 * the rule file lets the code run before the entries that used to are gone.
 */
export interface FapolicydUpdateAction {
  readonly op: 'fapolicyd-update';
  readonly path: string;
}
/**
 * `semodule -X 400 -i <file>` (selinux_module.ts): BEFORE the import that names its type; then the
 * installed module is extracted again and must be `body`, byte for byte.
 */
export interface SelinuxModuleInstallAction {
  readonly op: 'selinux-module-install';
  readonly file: string;
  readonly body: string;
  readonly why: 'absent' | 'outdated';
}
/**
 * `semodule -X 400 -r dedalo_publication_host`, AFTER the import that removed the last rule naming its
 * type (semodule refuses a removal while one does, measured); then its source file (`file`, null = none).
 */
export interface SelinuxModuleRemoveAction {
  readonly op: 'selinux-module-remove';
  readonly file: string | null;
}
/** restorecon over the instance's targets, then the same as a dry run that must find nothing (spec §5.9). */
export interface SelinuxRestoreconAction {
  readonly op: 'selinux-restorecon';
  readonly targets: readonly RestoreconTarget[];
}

export type Action =
  | MkdirAction
  | WriteAction
  | ChownAction
  | ChmodAction
  | AppendOnlyAction
  | RemoveAction
  | MapUnbindAction
  | RuntimeInstallAction
  | DaemonReloadAction
  | SelinuxModuleInstallAction
  | SelinuxImportAction
  | SelinuxModuleRemoveAction
  | SelinuxRestoreconAction
  | FapolicydRulesLoadAction
  | FapolicydUpdateAction
  | FpmConfigtestAction
  | FpmReloadAction
  | WebConfigtestAction
  | WebReloadAction
  | UnitAction
  | ScratchClearAction
  | GroupCreateAction
  | GroupJoinAction
  | RemoveTreeAction
  | RemoveLeftoverAction
  | V2MoveAction
  | ProvisionRecordAction;

const FS_OPS = new Set<Action['op']>(['mkdir', 'write', 'chown', 'chmod', 'append-only', 'remove', 'map-unbind', 'runtime-install', 'v2-env-move', 'v2-release-move', 'v2-current-move']);

/**
 * Is this action of the plan's filesystem phase? The ONE classification: cli.ts run() executes the
 * plan in two steps by it, and a second list there wrote the unit files before the API v2 tree and
 * the runtime copy they name existed (RDA-619).
 */
export function isFilesystemAction(action: Action): boolean {
  return FS_OPS.has(action.op);
}

const TAIL_ORDER: readonly Action['op'][] = [
  'group-create',
  'group-join',
  'selinux-module-install',
  'selinux-import',
  'selinux-module-remove',
  'selinux-restorecon',
  'fapolicyd-rules-load',
  'fapolicyd-update',
  // After the labels and the fapolicyd rules: from here on systemd's own restart of a crashed unit uses
  // the new unit files, and the paths they name are then ones it may read (the API v2 move, v2_move.ts).
  'daemon-reload',
  'scratch-clear',
  'fpm-configtest',
  'fpm-reload',
  'web-configtest',
  'web-reload',
  'enable',
  'start',
  'restart',
  'remove-leftover',
  'remove-tree',
  'v2-tree-retire',
  'provision-record',
];

/** The configtest+reload pairs of the tail: ordered by plan(), which knows whose pool serves whom. */
const SERVER_RELOAD_OPS = new Set<Action['op']>(['fpm-configtest', 'fpm-reload', 'web-configtest', 'web-reload']);

export class PlanRefused extends Error {
  readonly reasons: readonly string[];
  constructor(instance: string, reasons: readonly string[]) {
    super(`plan refused for instance '${instance}':\n${reasons.map(reason => `  - ${reason}`).join('\n')}`);
    this.name = 'PlanRefused';
    this.reasons = reasons;
  }
}

/* ── the host-wide and site directories (spec S5, S11, §5.9) ──────────────────────── */

export interface ExtraDir {
  readonly path: string;
  readonly modeKey: ModeKey;
  /** Shared by several instances: created under a temp name and renamed; other metadata is refused, never fixed. */
  readonly hostWide: boolean;
}

/** The temporary sibling a host-wide directory is created as (`.<name>.dedalo-provision.tmp`). */
export function hostDirTemp(path: string): string {
  const parent = dirname(path);
  const name = path.slice(parent === '/' ? 1 : parent.length + 1);
  return join(parent, `.${name}.dedalo-provision.tmp`);
}

/** The directories the plan ensures beyond layout.directories: host-wide state and the v1 pool's own. */
export function extraDirectories(layout: AgentLayout): ExtraDir[] {
  const dirs: ExtraDir[] = [
    { path: layout.host.base, modeKey: 'hostBase', hostWide: true },
    { path: layout.host.locksDir, modeKey: 'hostLocks', hostWide: true },
    // Root's audit-rotator copies (RCY-100): every instance has one, its own directory below — holding
    // `current` and the version directories it switches between (made by the install).
    { path: layout.host.auditRotatorBase, modeKey: 'auditRotator', hostWide: true },
    { path: layout.auditRotatorRoot, modeKey: 'auditRotator', hostWide: false },
    // Root's rules-applier copies (SEC7-008/042/044): same layout as auditRotator.
    { path: layout.host.rulesApplierBase, modeKey: 'rulesApplier', hostWide: true },
    { path: layout.rulesApplierRoot, modeKey: 'rulesApplier', hostWide: false },
    // Root's agent runtime copies (RCZ-057): every instance has one, its own directory below — holding
    // the `current` link and the version directories it switches between (finding 7: made by the install).
    { path: layout.host.agentRuntimeBase, modeKey: 'agentRuntime', hostWide: true },
    { path: layout.agentRuntimeRoot, modeKey: 'agentRuntime', hostWide: false },
    // Where every instance's API v2 tree is (layout.ts apiV2Root); the instance's own is in layout.directories.
    { path: layout.host.apiV2Base, modeKey: 'apiV2Base', hostWide: true },
  ];
  if (layout.web.server === 'nginx' && layout.web.nginxMap === 'conf_d') {
    dirs.push(
      { path: layout.host.nginxMapDir, modeKey: 'hostNginxMap', hostWide: true },
      { path: layout.host.nginxContribDir, modeKey: 'hostNginxContrib', hostWide: true },
      // identities.json, `current` and the renderer's version directories (made by the install).
      { path: layout.host.mapRendererRoot, modeKey: 'hostMapRenderer', hostWide: true },
    );
  }
  if (layout.site !== null) {
    // The v1 pool's own directories: none on a v2-only instance.
    if (layout.site.v1 !== null) {
      const v1 = layout.site.v1.var;
      dirs.push(
        { path: dirname(v1.root), modeKey: 'hostBase', hostWide: false },
        { path: v1.root, modeKey: 'v1Var', hostWide: false },
        { path: v1.tmp, modeKey: 'v1VarWork', hostWide: false },
        { path: v1.log, modeKey: 'v1VarWork', hostWide: false },
      );
    }
    // The site's web server logs, outside the home (layout.ts webLogBase): its parent is the web server package's.
    // Not when the vhost's logs are rotated elsewhere (site.web_logs): nothing would ever be written into it.
    if (siteLogsProvisioned(layout)) dirs.push({ path: layout.site.webLogsDir, modeKey: 'webLogs', hostWide: false });
  }
  return dirs;
}

/** The two host lock files (spec S12): both root's alone, 0600 (SEC7-063). */
export function hostLockFiles(layout: AgentLayout): { name: HostLockName; path: string; modeKey: ModeKey }[] {
  return [
    { name: 'provision', path: join(layout.host.locksDir, HOST_LOCK_FILES.provision), modeKey: 'hostProvisionLock' },
    { name: 'web', path: join(layout.host.locksDir, HOST_LOCK_FILES.web), modeKey: 'hostWebLock' },
  ];
}


/**
 * What a host of v7.0.0-beta.10 or older needs by hand, said where that host is refused (RDA-414): no
 * publication host was in the field, so nothing migrates one (delegated ruling 2026-12-17, Z7b).
 */
export function formerLocks(layout: AgentLayout): string {
  const [dir, web] = [layout.host.locksDir, join(layout.host.locksDir, HOST_LOCK_FILES.web)];
  return (
    `. A host last provisioned by v7.0.0-beta.10 or older still has that release's: chown root:root ${dir} ${web} && ` +
    `chmod 0700 ${dir} && chmod 0600 ${web}, run apply again${layout.v1 === null ? '' : ', push the Publication API v1 again (its release link moved; v2 is carried over by apply)'}, ` +
    `and rm ${layout.sudoersPath} (a sudo grant nothing uses any more)`
  );
}

function mapManaged(layout: AgentLayout): boolean {
  return layout.web.server === 'nginx' && layout.web.nginxMap === 'conf_d';
}

/**
 * A unit file this run writes or removes — or one systemd has not loaded yet (NeedDaemonReload: an
 * apply killed between its unit writes and its reload; review of the versioned copies, finding 0).
 */
function needsDaemonReload(layout: AgentLayout, host: HostState, effects: ReadonlySet<ArtifactEffect>): boolean {
  return effects.has('daemon_reload') || managedUnitNames(layout).some(unit => host.units.get(unit)?.needsReload === true);
}

/**
 * The units whose files this plan renders (the v2 scratch template aside: a template is never
 * loaded by name) — the ones a NeedDaemonReload of plans `daemon-reload`. Never the web server's or
 * PHP-FPM's: their files are the operator's, a pending reload of theirs not ours to do.
 */
export function managedUnitNames(layout: AgentLayout): readonly string[] {
  const rotate = auditRotateUnitName(layout);
  return [layout.agentUnitName, layout.v2.unit, layout.rulesUnitName, rotate, `${rotate}.timer`, ...(mapManaged(layout) ? [HOST_MAP_UNIT] : [])];
}


/** Where the instance's SELinux import temp and registration history live. */
export function selinuxPaths(layout: AgentLayout): { importFile: string; stateFile: string } {
  return { importFile: join(layout.instanceDir, SELINUX_IMPORT_NAME), stateFile: join(layout.instanceDir, SELINUX_STATE_NAME) };
}

const mediaConsent = (layout: AgentLayout): boolean => layout.media.mode === 'shared' && layout.media.selinuxLabel;

/** A sibling's rules by ITS OWN declaration and media root (RDA-506); only the home boolean and the policy are the host's. */
function siblingRuleFacts(sibling: SiblingFacts, host: SelinuxRuleFacts): SelinuxRuleFacts {
  return { ...host, sharedMediaAccepted: mediaConsent(sibling.layout), mediaLabelable: sibling.mediaLabelable ?? true };
}

/** The S9 rule facts: media eligibility (host), the shared-media consent (declaration), home by boolean (host). */
export function ruleFacts(layout: AgentLayout, selinux: SelinuxObserved): SelinuxRuleFacts {
  const state = parseSelinuxState(selinux.state);
  const recorded = new Set((state?.fcontext ?? []).map(entry => entry.spec));
  const home = selinuxRules(layout, { mediaLabelable: false, sharedMediaAccepted: false, homeTraverseByBoolean: false, equivalences: selinux.equivalences }).find(r => r.row === 'H');
  return {
    mediaLabelable: selinux.mediaLabelable,
    // Shared media is an operator path: labelled only with the declaration's consent
    // (`media.selinux_label`, written by init's `selinux.media_access=act`). Withdrawn, the rule
    // leaves the table and the recorded registration is removed like any other stale one.
    sharedMediaAccepted: mediaConsent(layout),
    // The home is made traversable by httpd_enable_homedirs instead, unless our exact rule is already registered.
    homeTraverseByBoolean: selinux.booleans.httpd_enable_homedirs === true && !(home !== undefined && recorded.has(home.spec)),
    equivalences: selinux.equivalences,
  };
}

/* ── plan ─────────────────────────────────────────────────────────────────────────── */

/**
 * Why a `contrib/` entry is swept, or null when it is kept: a contribution or init's root seed
 * (§5.10) under its owner's name, or a dot-name regular file its writer may still be renaming —
 * root's, or a DECLARED agent's temp for its OWN contribution (`.<instance>.json.<random>.tmp`,
 * rules/map.ts). Any other dot-name goes: kept for ever, a flood of them filled every listing (RDA-492).
 */
export function contributionJunk(entry: ContributionFacts, owners: ReadonlyMap<string, number>, rootUid: number): string | null {
  if (entry.type === 'dir') return 'a directory, not a contribution file';
  if (entry.name.startsWith('.') && entry.type === 'file') {
    return entry.uid === rootUid || inFlight(entry, owners) ? null : "a temporary name that is no declared agent's";
  }
  if (!entry.name.endsWith('.json')) return 'not a contribution name (<instance>.json)';
  const name = entry.name.slice(0, -'.json'.length);
  if (name === '_seed' && entry.type === 'file' && entry.uid === rootUid) return null;
  return foreignContribution(entry, name, owners.get(name));
}

function inFlight(entry: ContributionFacts, owners: ReadonlyMap<string, number>): boolean {
  return entry.name.endsWith('.tmp') && [...owners].some(([name, uid]) => uid === entry.uid && entry.name.startsWith(`.${name}.json.`));
}

function foreignContribution(entry: ContributionFacts, name: string, owner: number | undefined): string | null {
  if (entry.type !== 'file') return `a ${entry.type}, not a contribution file`;
  if (owner === undefined) return `no nginx conf_d declaration names instance '${name}'`;
  return entry.uid === owner ? null : `owned by uid ${entry.uid}, not instance '${name}''s agent (uid ${owner})`;
}

/** The bindings this run clears (RDA-472): those of names no declaration on this host carries any more. */
function mapUnbind(layout: AgentLayout, host: HostState, webLock: HostLockRef, own: Ownership): MapUnbindAction | null {
  const declared = new Set([layout, ...(host.siblings ?? []).map(sibling => sibling.layout)].map(each => each.instance));
  const instances = Object.keys(mapBindings(host)).filter(name => !declared.has(name)).sort();
  if (instances.length === 0) return null;
  const path = join(layout.host.nginxMapDir, HOST_MAP_BINDINGS_FILE);
  return { op: 'map-unbind', path, instances, mode: MODES.nginxMapInclude.mode, why: 'no declaration on this host names them', lock: webLock, ...own };
}

function mapBindings(host: HostState): Readonly<Record<string, string>> {
  return parseBindings(host.hostMap?.bindings ?? null);
}

/** The ONE image envelope the declaration gives this instance in the host map (media.url_dir, media.image_folder). */
function declaredEnvelope(layout: AgentLayout): string {
  return envelopePcre(layout.media.urlDir, layout.media.imageFolder);
}

/**
 * Owner decision 17 (SEC7-202): the host map is bound to other media folders than the declaration of
 * `layout` names. Null = no binding, or the same. Else the key(s) the two differ in, and the text that
 * declares what is served now. A binding that is no envelope at all differs in both.
 */
function bindingMismatch(layout: AgentLayout, host: HostState): { readonly keys: string; readonly served: string; readonly declare: string } | null {
  const bindings = mapBindings(host);
  const bound = Object.hasOwn(bindings, layout.instance) ? (bindings[layout.instance] as string) : null;
  if (bound === null || bound === declaredEnvelope(layout)) return null;
  const folders = envelopeFolders(bound);
  if (folders === null) return { keys: 'media.url_dir, media.image_folder', served: `'${bound}', which is no image envelope`, declare: '' };
  const { urlDir, imageFolder } = layout.media;
  const rows = [
    { key: 'url_dir', bound: folders.mediaDir, declared: urlDir },
    { key: 'image_folder', bound: folders.imageFolder, declared: imageFolder },
  ].filter(row => row.bound !== row.declared);
  return {
    keys: rows.map(row => `media.${row.key}`).join(', '),
    served: `/dedalo/${folders.mediaDir}/${folders.imageFolder}/ and the declaration names /dedalo/${urlDir}/${imageFolder}/`,
    declare: rows.map(row => `"${row.key}": "${row.bound}"`).join(', '),
  };
}

/** Why this apply stops before it writes anything: this instance's binding against its declaration. */
function bindingRefusals(layout: AgentLayout, host: HostState): string[] {
  const differs = mapManaged(layout) ? bindingMismatch(layout, host) : null;
  if (differs === null) return [];
  const bindings = join(layout.host.nginxMapDir, HOST_MAP_BINDINGS_FILE);
  const keep = differs.declare === '' ? '' : ` To keep what is served, add ${differs.declare} to the declaration's "media".`;
  return [
    `${differs.keys}: this host's media map is bound for '${layout.instance}' to ${differs.served}.${keep} Only if the work system ` +
      `really moved to the declared folder, remove the entry "${layout.instance}" from ${bindings} and run apply again`,
  ];
}

/**
 * What identities.json declares (host_map.ts HostMapIdentity): every nginx conf_d instance's agent uid
 * and envelope. A SIBLING whose binding differs from its own declaration is written with its uid alone:
 * its bound folder goes on being served, and its own apply is the one that stops and says so.
 */
function declaredIdentities(layout: AgentLayout, host: HostState, owners: ReadonlyMap<string, number>): Record<string, HostMapIdentity> {
  const layouts = [layout, ...(host.siblings ?? []).map(sibling => sibling.layout)].filter(each => owners.has(each.instance));
  return Object.fromEntries(
    layouts.map(each => {
      const envelope = bindingMismatch(each, host) === null ? declaredEnvelope(each) : null;
      return [each.instance, { uid: owners.get(each.instance) as number, envelope }];
    }),
  );
}

/** Root's last render refused an instance's envelope: once a declaration changes, the contributions are read again. */
function envelopeRefused(host: HostState): boolean {
  return (parseHostMapResult(host.hostMap?.result ?? null)?.refused ?? []).some(
    entry => entry.reason === 'map_envelope_rebind' || entry.reason === 'map_envelope_undeclared',
  );
}

/**
 * The v2 service's environment: the OPERATOR's file (never created or written by apply), whose owner and
 * mode are MODES.v2Env's. It holds the site's database credentials, and an earlier manual had it installed
 * readable by the v2 group (RDA-474).
 */
export function v2EnvPath(layout: AgentLayout): string {
  return join(layout.state.apis.v2.shared, 'v2.env');
}

/**
 * RDA-455: the media include and its companions an agent wrote ITSELF, before root's applier did (its
 * directories were the agent's). They are still the agent's own files, which the web server parses as
 * root at every reload. Root takes the live include over — atomically, from the bytes it validated with
 * the applier's own allowlist (refuseDirectives) — so media keeps being served; one that fails it, one
 * whose reload was still pending, and every companion go, and the panel's next push writes them again.
 */
export function mediaRulesPaths(layout: AgentLayout): { readonly live: string; readonly pending: string; readonly companions: readonly string[] }[] {
  const { rulesDir } = layout.media.backend ?? { rulesDir: null };
  return [layout.state.rules, ...(rulesDir === null ? [] : [rulesDir])].map(dir => {
    const paths = txnPaths(dir, join(dir, `${MEDIA_RULES_FILE_PREFIX}.${layout.web.server}.conf`));
    return { live: paths.live, pending: paths.pending, companions: [paths.next, paths.prev, paths.restore, paths.pending] };
  });
}

function takeOverMediaRules(layout: AgentLayout, host: HostState, rootUid: number, own: Ownership): Action[] {
  const foreign = (path: string): boolean => {
    const facts = host.paths.get(path);
    return facts !== undefined && (facts.type !== 'file' || facts.uid !== rootUid);
  };
  const actions: Action[] = [];
  const why = "written by the agent, not by root's rules applier: the next push from the panel writes it again";
  for (const { live, pending, companions } of mediaRulesPaths(layout)) {
    for (const path of companions) if (foreign(path)) actions.push({ op: 'remove', path, why });
    if (!foreign(live)) continue;
    const body = host.paths.get(live)?.type === 'file' ? host.contents.get(live) : null;
    if (typeof body !== 'string' || host.paths.has(pending) || refuseDirectives(layout.web.server, body, layout.media.root) !== null) {
      actions.push({ op: 'remove', path: live, why });
      continue;
    }
    const mode = layout.media.backend === null ? 0o644 : 0o640;
    actions.push({ op: 'write', path: live, label: 'media_rules', content: { source: 'literal', body }, disposition: 'rewrite', mode, validate: null, ...own });
  }
  return actions;
}

/**
 * RCZ-200: root PRE-CREATES this instance's `contrib/<instance>.json` (empty, the agent's, 0640) when
 * the agent does not already own a regular file under that name. A squatter's file (another uid, or
 * not a file) is REPLACED by root's atomic rename — root wins the race the one-shot sweep alone
 * could not: a sibling re-creating the name between the sweep and the first push wedged the
 * instance's map for good. Once the agent owns the name, the sticky bit keeps every sibling off
 * it. The renderer skips an empty owner-valid file (rules/host_map.ts ownerProblem).
 */
function reserveOwnContribution(
  layout: AgentLayout,
  host: HostState,
  ownUid: number | undefined,
  fsActions: Action[],
  ownership: (owner: string, group: string) => Ownership,
): void {
  if (ownUid === undefined) return; // the agent account is created by this apply: reserved on the next
  const name = `${layout.instance}.json`;
  // A listing that failed is no proof the name is free (RDA-492): an empty file over the agent's own
  // contribution takes this instance out of the host map. Nothing is reserved on a guess.
  if (host.contributions === undefined) return;
  const mine = host.contributions.find(entry => entry.name === name);
  if (mine !== undefined && mine.type === 'file' && mine.uid === ownUid) return;
  const row = MODES.hostNginxContribution;
  fsActions.push({
    op: 'write',
    path: join(layout.host.nginxContribDir, name),
    label: 'host_contribution_reserve',
    content: { source: 'literal', body: '' },
    disposition: mine === undefined ? 'create' : 'rewrite',
    mode: row.mode,
    validate: null,
    ...ownership(ownerName(layout, row.owner), groupName(layout, row.group)),
  });
}

export function plan(
  layout: AgentLayout,
  host: HostState,
  facts: RenderFacts = PENDING_FACTS,
  renderers: readonly Renderer[] = RENDERERS,
): Action[] {
  const refusals: string[] = [];
  const artifacts = renderAll(layout, facts, renderers);

  // 1. What the provisioner never creates: accounts. Each refusal names the declaration field
  //    and the exact command, in the order they must run (a group before the user joining it).
  const nologin = 'useradd --system --no-create-home --shell /usr/sbin/nologin';
  const { agentUser, v2User, v2Group, engineGroup } = layout.identity;
  const v1User = layout.v1?.user ?? null;
  if (!host.groups.has('root')) refusals.push(`group 'root' does not exist — this is not a usable host`);
  if (!host.users.has('root')) refusals.push(`user 'root' does not exist — this is not a usable host`);
  if (!host.groups.has(PUBHOST_GROUP)) {
    // Spec S11: created only by init (D2); a hand-provisioned host runs the guide's step.
    refusals.push(
      `group '${PUBHOST_GROUP}' (host-wide: every agent unit's SupplementaryGroups=) does not exist — create it: ` +
        `groupadd --system ${PUBHOST_GROUP}`,
    );
  }
  if (!host.groups.has(v2Group)) {
    refusals.push(`group '${v2Group}' (v2.group) does not exist — create it: groupadd --system ${v2Group}`);
  }
  if (engineGroup !== null && !host.groups.has(engineGroup)) {
    refusals.push(
      `group '${engineGroup}' (engine_group) does not exist — it must hold the account that runs Dédalo on this ` +
        `machine and nobody else: provision init creates it (${ENGINE_ACCOUNT_PLACEHOLDER}${ENGINE_GROUP_SUFFIX}); by hand: ` +
        `groupadd --system ${engineGroup} && usermod -aG ${engineGroup} ${ENGINE_ACCOUNT_PLACEHOLDER}, then restart Dédalo`,
    );
  }
  if (!host.users.has(agentUser)) {
    refusals.push(`user '${agentUser}' (agent_user) does not exist — create it: ${nologin} --user-group ${agentUser}`);
  }
  // No v1 account on a v2-only instance (the declaration has no v1 block).
  if (v1User !== null && !host.users.has(v1User)) {
    // Decision A: v1 runs in its OWN dedicated pool under its own account, never the site's pool.
    refusals.push(
      `user '${v1User}' (v1.user) does not exist — create it: ${nologin} --user-group ${v1User}; ` +
        'it runs only the dedicated v1 pool',
    );
  }
  if (!host.users.has(v2User)) {
    refusals.push(`user '${v2User}' (v2.user) does not exist — create it: ${nologin} -g ${v2Group} ${v2User}`);
  }
  // The media backend is the WORK installer's (owner pick (a), 2026-12-13): its account and its
  // instance group exist before the agent is provisioned against it, never created here.
  const backend = layout.media.backend;
  if (backend !== null && !host.groups.has(backend.group)) {
    refusals.push(
      `group '${backend.group}' (media.backend.group) does not exist — the work instance's backend is not installed on this host`,
    );
  }
  if (backend !== null && !host.users.has(backend.user)) {
    refusals.push(
      `user '${backend.user}' (media.backend.user) does not exist — the work instance's backend is not installed on this host`,
    );
  }
  // The systemd profile (spec S10): below SYSTEMD_FLOOR the host cannot load the units' hardening.
  if (host.systemdVersion !== undefined && host.systemdVersion !== null && host.systemdVersion < SYSTEMD_FLOOR) {
    refusals.push(
      `systemd ${host.systemdVersion} is older than ${SYSTEMD_FLOOR}, the oldest systemd the units are rendered for — this host is not supported`,
    );
  }
  // 2. What the provisioner never creates either, and what root runs or grants: the pinned
  //    code. Real, root-owned, not group/world-writable — leaf and every ancestor.
  const rootUid = host.users.get('root') ?? 0;
  const judged = new Set<string>();
  const lstat = (path: string): PathFacts | undefined => host.paths.get(path);
  const PINNED: (readonly [string, string, 'file' | 'dir', boolean])[] = [
    ['web.configtest_bin', layout.web.configtestBin, 'file', true],
    ...(layout.v1 === null ? [] : [['php_bin', layout.v1.phpBin, 'file', true] as const]),
    ['bun_bin', layout.bunBin, 'file', true],
    ['agent_dir', layout.agentDir, 'dir', false],
    ['agent entry', layout.agentEntry, 'file', false],
  ];
  // The FPM master root runs as `<bin> -t` (the fpm validator): pinned code like the configtest binary.
  if (layout.site?.v1 != null) PINNED.push(['site.fpm.bin', layout.site.v1.fpm.bin, 'file', true]);
  // The media backend's httpd runs as root under sudo with its configuration (`<httpd> -t -f <config>`):
  // both pinned — a configuration a non-root account could write is root's code too.
  if (backend !== null) PINNED.push(['media.backend.httpd', backend.httpd, 'file', true], ['media.backend.config', backend.config, 'file', false]);
  for (const [field, path, kind, executable] of PINNED) {
    const facts = host.paths.get(path);
    if (!facts && path === layout.web.configtestBin) {
      refusals.push(
        `${field}: none of ${WEB_CONFIGTEST_CANDIDATES[layout.web.server].join(', ')} is a real executable ` +
          `file on this host — install ${layout.web.server} first`,
      );
      continue;
    }
    if (!facts && field.startsWith('media.backend.')) {
      refusals.push(`${field} '${path}' does not exist — the work instance's backend is not installed on this host`);
      continue;
    }
    if (!facts) {
      refusals.push(
        path === layout.agentEntry
          ? `agent_dir has no '${path}' — check out publication/host_agent there first`
          : kind === 'dir'
            ? `${field} '${path}' does not exist — check out publication/host_agent there first`
            : `${field} '${path}' is not an executable file on this host`,
      );
      continue;
    }
    if (facts.type === 'symlink' && path === layout.web.configtestBin) {
      // Not a declared field: the operator cannot "declare the real path".
      refusals.push(
        `${field}: none of ${WEB_CONFIGTEST_CANDIDATES[layout.web.server].join(', ')} is a real executable ` +
          `file on this host ('${path}' is a symlink) — install ${layout.web.server} from the distribution's package`,
      );
      continue;
    }
    if (facts.type === 'symlink') {
      refusals.push(
        `${field} '${path}' is a symlink — declare the real path` +
          (facts.target ? ` ('${facts.target}')` : ' (it does not resolve)') +
          ' (a link can be repointed after this check)',
      );
      continue;
    }
    if (facts.type !== kind || (executable && (facts.mode & 0o111) === 0)) {
      refusals.push(
        kind === 'dir'
          ? `${field} '${path}' is a ${facts.type}, not a directory`
          : executable
            ? `${field} '${path}' is not an executable file on this host`
            : path === layout.agentEntry
              ? `agent_dir has no '${path}' — check out publication/host_agent there first`
              : `${field} '${path}' is a ${facts.type}, not a file`,
      );
      continue;
    }
    const problem = trustProblem(facts, rootUid);
    if (problem) {
      refusals.push(
        `${field} '${path}' is ${problem} — a non-root principal could replace what ${kind === 'dir' ? 'runs from it' : 'it runs'}; ` +
          'make it root-owned and not group- or world-writable',
      );
    }
    refusals.push(...judgeAncestors(`${field} '${path}'`, path, host.trustRoot, lstat, rootUid, judged));
    if (kind === 'dir') judged.add(path);
  }
  if (host.paths.has(agentScratchPath(layout))) {
    refusals.push(
      `agent_dir holds a test scratch tree '${agentScratchPath(layout)}' — the suite ran in this checkout; ` +
        'remove it (it is what lets a hand start fall back to the committed .env.test test mode)',
    );
  }
  const devInstalled = agentDevDependencyPaths(layout).filter(path => host.paths.has(path));
  if (devInstalled.length > 0) {
    refusals.push(
      `agent_dir holds development dependencies (${devInstalled.map(path => `'${path}'`).join(', ')}) — ` +
        'it was prepared with hostagent:install:dev or the suite ran in it; delete its node_modules/ ' +
        "(a production install over it keeps the development packages), run 'bun run hostagent:install' " +
        '(frozen, production-only) and copy that tree',
    );
  }
  // 2a. …all of it, every file root copies code from (RCY-259).
  refusals.push(...agentTreeTrustRefusals(layout, host, rootUid));
  // 2b. …and the accounts that RUN it can reach it; the socket's group is the work system's.
  refusals.push(...accessRefusals(layout, host));
  const engineGroupProblem = engineGroupRefusal(layout, host);
  if (engineGroupProblem) refusals.push(engineGroupProblem);
  if (refusals.length > 0) throw new PlanRefused(layout.instance, refusals);

  // 3. What lies ABOVE the managed trees: a non-root principal there could redirect root's writes.
  const extra = extraDirectories(layout);
  const lockFiles = hostLockFiles(layout);
  const managedDirs = new Set([...layout.directories.map(dir => dir.path), ...extra.map(dir => dir.path)]);
  const identitiesPath = join(layout.host.mapRendererRoot, IDENTITIES_FILE);
  // Rule 1's one exception (apply.ts pinnedParentOf): a managed DIRECTORY (not host-wide: those
  // rename into place) whose parent is a root directory closed to others may have an untrusted
  // grandparent — the directory doors pin the parent. Ubuntu's rsyslog makes /var/log root:syslog
  // 0775, the grandparent of the site's web log directory.
  // The pinned parent must be the directory OBSERVED (apply.ts withPinnedDir, review S3-1): its
  // owner, group, mode, device and inode ride the actions (pinOf), and it must sit on its parent's
  // device — a mount over the name is not the directory the plan judged.
  const pinnable = new Map<string, string>();
  for (const dir of extra) {
    if (dir.hostWide) continue;
    const chain = ancestorsBelow(dir.path, host.trustRoot);
    if (chain.length < 2) continue;
    const parentPath = chain[chain.length - 1] as string;
    const grandparentPath = chain[chain.length - 2] as string;
    const parent = host.paths.get(parentPath);
    if (parent?.type !== 'dir' || trustProblem(parent, rootUid) !== null) continue;
    const grandparent = host.paths.get(grandparentPath);
    if (grandparent?.type !== 'dir' || trustProblem(grandparent, rootUid) === null) continue; // rule 1 holds: nothing to pin
    if (parent.dev !== undefined && grandparent.dev !== undefined && parent.dev !== grandparent.dev) {
      refusals.push(
        `'${parentPath}' is a mount point (device ${parent.dev}, its parent '${grandparentPath}' on ${grandparent.dev}) under an untrusted ` +
          `directory — the pinned write into it (for '${dir.path}') needs it on its parent's device`,
      );
      continue;
    }
    pinnable.set(dir.path, grandparentPath);
  }
  const pinOf = (path: string): { pin: PinExpectation } | Record<string, never> => {
    if (!pinnable.has(path)) return {};
    const parent = dirname(path);
    const facts = host.paths.get(parent) as PathFacts;
    return {
      pin: {
        parent,
        uid: facts.uid,
        gid: facts.gid,
        mode: facts.mode & 0o7777,
        ...(facts.dev !== undefined ? { dev: facts.dev } : {}),
        ...(facts.ino !== undefined ? { ino: facts.ino } : {}),
      },
    };
  };
  for (const target of [
    ...layout.directories.map(dir => dir.path),
    ...extra.map(dir => dir.path),
    ...lockFiles.map(file => file.path),
    layout.state.marker,
    layout.serviceTokenPath,
    layout.state.auditFile,
    ...artifacts.map(art => art.path),
    ...(layout.fapolicyd === null ? [] : [layout.fapolicyd.rules]),
  ]) {
    for (const dir of ancestorsBelow(target, host.trustRoot)) {
      if (managedDirs.has(dir) || judged.has(dir)) continue;
      // Not marked judged: another target under the same directory is judged by rule 1 as usual.
      if (target === layout.polkitPath && dir === dirname(target) && polkitDirTrusted(host.paths.get(dir), host.users.get(POLKIT_DAEMON_USER))) continue;
      if (pinnable.get(target) === dir && host.paths.get(dir)?.type === 'dir') continue; // judged per target: another may not pin it
      judged.add(dir);
      const facts = host.paths.get(dir);
      if (!facts) continue; // missing parents are refused where they are needed (below)
      if (facts.type !== 'dir') {
        refusals.push(`'${dir}' (above the managed '${target}') is a ${facts.type}, not a real directory`);
        continue;
      }
      const problem = trustProblem(facts, rootUid);
      if (problem) {
        refusals.push(`'${dir}' (above the managed '${target}') is ${problem} — a non-root principal could redirect the provisioner's root writes`);
      }
    }
  }

  const uidOf = (name: string): number => host.users.get(name) as number;
  const gidOf = (name: string): number => host.groups.get(name) as number;
  const ownership = (owner: string, group: string): Ownership => ({ owner, group, uid: uidOf(owner), gid: gidOf(group) });
  const webLock: HostLockRef = { dir: layout.host.locksDir, uid: rootUid, gid: host.groups.get('root') ?? 0 };

  const fsActions: Action[] = [];
  const metaActions: Action[] = [];
  const sealActions: Action[] = [];
  const created = new Set<string>();
  const effects = new Set<ArtifactEffect>();
  // An earlier apply that stopped before its last service actions still owes them (restart_owed.ts): the files already match.
  const owed = owedEffects(layout, host.contents.get(restartOwedPath(layout)));
  for (const effect of ARTIFACT_EFFECTS) if (owed.has(effect)) effects.add(effect);
  const services: ArtifactService[] = [];
  const validated = { web: [] as RestoreEntry[], fpm: [] as RestoreEntry[] };

  const parentReady = (path: string): boolean => {
    const parent = dirname(path);
    return created.has(parent) || host.paths.get(parent)?.type === 'dir';
  };
  const metadata = (into: Action[], path: string, facts: PathFacts, own: Ownership, mode: number): void => {
    if (facts.uid !== own.uid || facts.gid !== own.gid) into.push({ op: 'chown', path, ...own, ...pinOf(path) });
    if ((facts.mode & 0o7777) !== mode) into.push({ op: 'chmod', path, mode, ...pinOf(path) });
  };

  // 4. Directories, parents first; a drifted directory is fixed in place, BEFORE any child of it is
  //    created (apply's parent check needs it trusted). Host-wide ones are never fixed (refused).
  //    Missing ancestors of the host base, of the system layout's own state base
  //    (SYSTEM_LAYOUT.stateBase, /srv/dedalo_publication_host, shared by its instances — measured: the EL
  //    drill's first system-layout install was refused for it; any OTHER state root's missing parent
  //    stays a refusal, a typo is never created) and of the v1 pool's directory are created root 0755.
  const wanted = new Map<string, ExtraDir>();
  for (const dir of layout.directories) wanted.set(dir.path, { path: dir.path, modeKey: dir.modeKey, hostWide: false });
  for (const dir of extra) {
    if (!wanted.has(dir.path)) wanted.set(dir.path, dir);
  }
  const systemState = dirname(layout.state.root) === SYSTEM_LAYOUT.stateBase ? [layout.state.root] : [];
  for (const root of [layout.host.base, ...systemState, ...(layout.site?.v1 == null ? [] : [dirname(layout.site.v1.var.root)])]) {
    for (const dir of ancestorsBelow(root, host.trustRoot)) {
      if (!host.paths.has(dir) && !wanted.has(dir)) wanted.set(dir, { path: dir, modeKey: 'hostBase', hostWide: true });
    }
  }
  const ordered = [...wanted.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const dir of ordered) {
    const row = MODES[dir.modeKey];
    const own = ownership(ownerName(layout, row.owner), groupName(layout, row.group));
    const facts = host.paths.get(dir.path);
    if (dir.hostWide && host.paths.has(hostDirTemp(dir.path))) {
      refusals.push(`'${hostDirTemp(dir.path)}' is left over from an interrupted apply — remove it (rmdir) and re-run`);
      continue;
    }
    if (!facts) {
      if (!parentReady(dir.path)) {
        refusals.push(
          dir.modeKey === 'webLogs'
            ? `the web server's log directory '${dirname(dir.path)}' does not exist — is ${layout.web.unit} installed? The site logs into '${dir.path}' (paths.web_log_base)`
            : `parent directory '${dirname(dir.path)}' of '${dir.path}' does not exist`,
        );
        continue;
      }
      fsActions.push({ op: 'mkdir', path: dir.path, mode: row.mode, ...own, ...(dir.hostWide ? { via: hostDirTemp(dir.path) } : {}), ...pinOf(dir.path) });
      created.add(dir.path);
      continue;
    }
    if (facts.type !== 'dir') {
      refusals.push(`'${dir.path}' must be a directory (${dir.modeKey}) but is a ${facts.type}`);
      continue;
    }
    if (dir.hostWide) {
      if (facts.uid !== own.uid || facts.gid !== own.gid || (facts.mode & 0o7777) !== row.mode) {
        refusals.push(
          `'${dir.path}' (host-wide, shared by every instance on this host) is uid ${facts.uid} gid ${facts.gid} ` +
            `mode ${octal(facts.mode & 0o7777)}, not ${own.owner}:${own.group} ${octal(row.mode)} — a host-wide anomaly: ` +
            `find out who changed it before fixing it by hand (it is never chowned)${dir.path === layout.host.locksDir ? formerLocks(layout) : ''}`,
        );
      }
      continue;
    }
    if (dir.modeKey === 'audit' && auditDirInRotation(facts, own)) continue; // root's rotator's window, not drift
    metadata(fsActions, dir.path, facts, own, row.mode);
  }

  // 4b. The host lock files, created empty once (spec S12) — never rewritten; other metadata refused.
  //     Created only while absent, by root under the host provision lock (agents never create one).
  for (const file of lockFiles) {
    const row = MODES[file.modeKey];
    const own = ownership(ownerName(layout, row.owner), groupName(layout, row.group));
    const facts = host.paths.get(file.path);
    if (!facts) {
      if (parentReady(file.path)) {
        fsActions.push({
          op: 'write',
          path: file.path,
          label: 'host_lock',
          content: { source: 'literal', body: '' },
          disposition: 'create',
          mode: row.mode,
          validate: null,
          ...own,
        });
      } else refusals.push(`parent directory '${dirname(file.path)}' of '${file.path}' does not exist`);
      continue;
    }
    if (facts.type !== 'file' || facts.uid !== own.uid || facts.gid !== own.gid || (facts.mode & 0o7777) !== row.mode) {
      refusals.push(
        `'${file.path}' (the host ${file.name} lock) is not a ${own.owner}:${own.group} ${octal(row.mode)} regular file — ` +
          `a host-wide anomaly: remove it when no provisioner or agent runs, and re-run${formerLocks(layout)}`,
      );
    }
  }

  // 5. The state-root marker: ours to create, never to retarget.
  {
    const row = MODES.marker;
    const own = ownership(ownerName(layout, row.owner), groupName(layout, row.group));
    const path = layout.state.marker;
    const facts = host.paths.get(path);
    if (!facts) {
      if (parentReady(path)) {
        fsActions.push({
          op: 'write',
          path,
          label: 'marker',
          content: { source: 'literal', body: markerContent(layout.instance) },
          disposition: 'create',
          mode: row.mode,
          validate: null,
          ...own,
        });
      } else {
        refusals.push(`parent directory '${dirname(path)}' of '${path}' does not exist`);
      }
    } else if (facts.type !== 'file') {
      refusals.push(`'${path}' (state-root marker) is a ${facts.type}, not a file`);
    } else if (host.contents.get(path) !== markerContent(layout.instance)) {
      refusals.push(`'${path}' does not mark instance '${layout.instance}' — this state root belongs to another instance`);
    } else {
      metadata(metaActions, path, facts, own, row.mode);
    }
  }

  // 6. Create-once files whose content is never ours to read or rewrite: the service token
  //    (minted) and the audit log (created empty; the agent appends).
  for (const [label, path, modeKey, content] of [
    ['credential', layout.serviceTokenPath, 'credential', { source: 'random', bytes: SERVICE_TOKEN_BYTES }],
    ['audit_log', layout.state.auditFile, 'auditFile', { source: 'literal', body: '' }],
  ] as const) {
    const row = MODES[modeKey];
    const own = ownership(ownerName(layout, row.owner), groupName(layout, row.group));
    const facts = host.paths.get(path);
    const seal = label === 'audit_log';
    if (!facts) {
      if (parentReady(path)) {
        fsActions.push({ op: 'write', path, label, content, disposition: 'create', mode: row.mode, validate: null, ...own });
        if (seal) sealActions.push({ op: 'append-only', path });
        // A minted token is read by the agent once, at start (LoadCredential=): a RUNNING agent keeps
        // the old one and publishes the old fingerprint, so the rotation restarts it (the tail restarts
        // only an active unit it did not just start). Measured, Ubuntu 24.04.5 two-machine drill,
        // 2026-10-09: without it a guided re-install after SERVICE_TOKEN was removed failed verify.agent.
        if (label === 'credential') effects.add('restart_agent');
      } else {
        refusals.push(`parent directory '${dirname(path)}' of '${path}' does not exist`);
      }
    } else if (facts.type !== 'file') {
      refusals.push(`'${path}' (${label}) is a ${facts.type}, not a file`);
    } else if (seal && host.appendOnly.has(path)) {
      if (facts.uid !== own.uid || facts.gid !== own.gid || (facts.mode & 0o7777) !== row.mode) {
        refusals.push(
          `'${path}' (audit_log) is append-only, so its owner/mode cannot be corrected in place — ` +
            `chattr -a it, set ${own.owner}:${own.group} ${octal(row.mode)}, and re-run (the attribute is restored)`,
        );
      }
    } else {
      metadata(metaActions, path, facts, own, row.mode);
      if (seal) sealActions.push({ op: 'append-only', path });
    }
  }

  const formerUnit = formerV2UnitRefusal(layout, host);
  if (formerUnit !== null) refusals.push(formerUnit);

  // 6b. API v2 leaves the state root (v2_move.ts): its environment, releases and `current` are in the new
  //     place BEFORE a unit file names it (7); the old tree goes in the tail, once v2 serves from there.
  const v2Move = planV2Move(layout, host.v2Move, host.units.get(layout.v2.unit)?.active === true, {
    rootUid,
    rootGid: gidOf('root'),
    agentUid: uidOf(agentUser),
    agentGid: gidOf('root'),
    envMode: MODES.v2Env.mode,
  });
  refusals.push(...v2Move.refusals);
  fsActions.push(...v2Move.fs);
  // `current` alone may have moved (a switch the old agent made after the units were rewritten): the running v2 must follow it.
  if (v2Move.fs.some(action => action.op === 'v2-current-move')) effects.add('restart_v2');

  // The v2 environment, once the operator created it: its owner and mode only. What is no regular file is theirs to explain.
  const v2Env = host.paths.get(v2EnvPath(layout));
  if (v2Env?.type === 'file') metadata(metaActions, v2EnvPath(layout), v2Env, ownership(MODES.v2Env.owner, MODES.v2Env.group), MODES.v2Env.mode);

  // 6c. Root's code copies (ROOT COPIES SWITCHED WHOLE: agent_runtime.ts) — each a fresh version
  //     directory switched in through `current`, what a switch leaves removed in the tail. BEFORE the
  //     files that name or feed them (7): the units run the Bun of the agent runtime's copy (RCZ-057),
  //     and a host map renderer older than the envelope declaration refuses the new identities.json (7b)
  //     while the new one reads both. The renderer (nginx `conf_d`) is never downgraded, never flipped
  //     between two copies of one revision — rendererInstallDecision, RCY-267: a 'mismatch' is
  //     planReport drift; the audit rotator (RCY-100), the rules applier and the agent runtime are each
  //     replaced on their own digest change.
  const runtimeTail: Action[] = [];
  const copySink: RuntimeSink = { fsActions, refusals, effects, created, tail: runtimeTail };
  const copyIds = { rootUid, rootGid: host.groups.get('root') ?? 0 };
  if (mapManaged(layout)) planHostMapRenderer(layout, host, copyIds, copySink);
  planAuditRotator(layout, host, copyIds, copySink);
  planRulesApplier(layout, host, copyIds, copySink);
  planAgentRuntime(layout, host, copyIds, copySink);

  // 7. Rendered artifacts: write only on drift; refuse what is not ours or was hand-edited.
  for (const art of artifacts) {
    if (art.service) services.push(art.service);
    const own = ownership(art.owner, art.group);
    const facts = host.paths.get(art.path);
    const pending = pendingRollback(host, art);
    const write = (disposition: 'create' | 'rewrite'): void => {
      const validator = validatorFor(layout, art.validate);
      fsActions.push({
        op: 'write',
        path: art.path,
        label: art.kind,
        content: { source: 'literal', body: art.body },
        disposition,
        mode: art.mode,
        validate: art.validate,
        validator,
        ...(art.validate === 'web' || art.validate === 'fpm' ? { lock: webLock } : {}),
        ...(pending === null ? {} : { unloaded: pending }),
        ...own,
      });
      if (art.validate === 'web' || art.validate === 'fpm') validated[art.validate].push({ path: art.path, disposition: pending ?? disposition });
      for (const effect of art.effects) effects.add(effect);
    };
    if (!facts) {
      if (parentReady(art.path)) write('create');
      else refusals.push(missingParent(layout, art));
      continue;
    }
    if (facts.type !== 'file') {
      refusals.push(`'${art.path}' (${art.kind}) is a ${facts.type}, not a file`);
      continue;
    }
    const text = host.contents.get(art.path);
    if (text === null || text === undefined) {
      refusals.push(`'${art.path}' (${art.kind}) exists but could not be read`);
      continue;
    }
    const parsed = parseStamp(text);
    if (!parsed) {
      refusals.push(`'${art.path}' exists and was not written by this provisioner (no stamp) — move it aside`);
      continue;
    }
    // A host-wide artifact is stamped `_host` (hash.ts), never with an instance (spec §2.2).
    const stampedFor = art.hostWide ? HOST_STAMP_INSTANCE : layout.instance;
    if (parsed.instance !== stampedFor || parsed.kind !== art.kind) {
      refusals.push(`'${art.path}' is stamped for '${parsed.instance} ${parsed.kind}', not '${stampedFor} ${art.kind}'`);
      continue;
    }
    if (hasDrifted(text)) {
      refusals.push(`'${art.path}' (${art.kind}) was edited by hand since the provisioner wrote it — move it aside or restore it`);
      continue;
    }
    if (text !== art.body) {
      write('rewrite');
      continue;
    }
    metadata(metaActions, art.path, facts, own, art.mode);
    // Written and validated by an earlier run that never reached its reload: reload it now.
    if (pending !== null && (art.validate === 'web' || art.validate === 'fpm')) {
      validated[art.validate].push({ path: art.path, disposition: pending });
      for (const effect of art.effects) effects.add(effect);
    }
  }

  // 7b. nginx `conf_d` (spec §13.5): the root renderer's identities.json, and the contribution sweep.
  const removed: string[] = [];
  let renderMap = owed.has('start_host_map');
  refusals.push(...bindingRefusals(layout, host));
  if (mapManaged(layout) && host.siblings !== undefined) {
    const owners = new Map<string, number>();
    const ownUid = host.users.get(agentUser);
    if (ownUid !== undefined) owners.set(layout.instance, ownUid);
    for (const sibling of host.siblings) {
      if (mapManaged(sibling.layout) && sibling.agentUid !== null) owners.set(sibling.layout.instance, sibling.agentUid);
    }
    const row = MODES.nginxMapInclude; // root:root 0644, a host-wide root file (spec §13.2)
    const own = ownership(ownerName(layout, row.owner), groupName(layout, row.group));
    const body = renderIdentities(declaredIdentities(layout, host, owners));
    const facts = host.paths.get(identitiesPath);
    const content: WriteContent = { source: 'literal', body };
    if (!facts || (facts.type === 'file' && host.contents.get(identitiesPath) !== body)) {
      if (!facts && !parentReady(identitiesPath)) {
        refusals.push(`parent directory '${dirname(identitiesPath)}' of '${identitiesPath}' does not exist`);
      } else {
        // An envelope root refused is judged again once its declaration changed: this instance's or a sibling's (the file is theirs too).
        renderMap ||= envelopeRefused(host);
        fsActions.push({
          op: 'write',
          path: identitiesPath,
          label: 'host_identities',
          content,
          disposition: facts ? 'rewrite' : 'create',
          mode: row.mode,
          validate: null,
          ...own,
        });
      }
    } else if (facts.type !== 'file') {
      refusals.push(`'${identitiesPath}' (the host map renderer's identities) is a ${facts.type}, not a file`);
    } else {
      metadata(metaActions, identitiesPath, facts, own, row.mode);
    }
    for (const entry of host.contributions ?? []) {
      const why = contributionJunk(entry, owners, rootUid);
      if (why === null) continue;
      const path = join(layout.host.nginxContribDir, entry.name);
      fsActions.push({ op: 'remove', path, why });
      removed.push(path);
    }
    reserveOwnContribution(layout, host, ownUid, fsActions, ownership);
    const unbind = mapUnbind(layout, host, webLock, own);
    if (unbind !== null) fsActions.push(unbind);
    renderMap ||= removed.length > 0;
  }

  // 7b'. An include the agent wrote before root's applier did becomes root's, or goes (RDA-455).
  fsActions.push(...takeOverMediaRules(layout, host, rootUid, ownership('root', layout.media.backend?.group ?? 'root')));

  // 7f. fapolicyd (C7 campaign 2026-11-30): the instance's RULE FILE (fapolicyd_instance.ts — by
  //     directory, nothing in the trust database), written on drift, never over a file that is
  //     not ours (its first line). Loaded in the tail, before anything starts.
  const fapolicyd = planFapolicyd(layout, host, { rootUid, own: ownership('root', 'root'), parentReady });
  refusals.push(...fapolicyd.refusals);
  fsActions.push(...fapolicyd.fs);
  metaActions.push(...fapolicyd.meta);
  const rulesLoad = fapolicyd.load;

  // 7e. What an earlier apply provisioned and the declaration no longer needs (retire.ts).
  const retirement = planRetirement(layout, host, artifacts, { rootUid, rootGid: host.groups.get('root') ?? 0, webLock });
  refusals.push(...retirement.refusals);
  fsActions.push(...retirement.fs);
  if (retirement.unitRemoved) effects.add('daemon_reload');
  const ownFpmUnit = layout.site?.v1?.fpm.unit ?? null;
  for (const pending of retirement.fpm) {
    if (pending.unit !== ownFpmUnit) continue;
    validated.fpm.push(...pending.restore);
    effects.add('reload_fpm');
  }

  // 7g. The v2 socket group (Q5): created, the web server's account joined — its reload follows.
  const socketGroup = socketGroupActions(layout, host, refusals);
  if (socketGroup.some(action => action.op === 'group-join')) effects.add('reload_web');

  // 7d. A reload needs a running server: reloading a stopped unit fails after the files moved.
  for (const [effect, unit, what] of [
    ['reload_web', layout.web.unit, 'the web server'],
    ['reload_fpm', layout.site?.v1?.fpm.unit ?? '', 'PHP-FPM'],
  ] as const) {
    if (effects.has(effect) && host.units.get(unit)?.active === false) {
      refusals.push(`${what} unit '${unit}' is not running — its reload would fail: systemctl enable --now ${unit}.service, then re-run`);
    }
  }

  // 8. SELinux (spec S9): the provisioner's policy module where the labels need its type (written,
  //    then installed before the import), the instance's rules and port label, then the relabel.
  const selinuxTail: Action[] = [];
  if (host.selinux !== undefined) {
    const module = selinuxModulePlan(layout, host, host.selinux, refusals);
    if (module.write !== null) {
      const path = selinuxModulePath(layout);
      const own = ownership('root', 'root');
      if (!parentReady(path)) refusals.push(`'${dirname(path)}' (the host-wide state directory) does not exist for the SELinux policy module source`);
      else fsActions.push({ op: 'write', path, label: 'selinux_module', content: { source: 'literal', body: module.body }, disposition: module.write, mode: SELINUX_MODULE_FILE_MODE, validate: null, ...own });
    } else if (module.keep !== null) {
      metadata(metaActions, selinuxModulePath(layout), module.keep, ownership('root', 'root'), SELINUX_MODULE_FILE_MODE);
    }
    if (module.removeSource != null) fsActions.push({ op: 'remove', path: module.removeSource, why: 'the SELinux policy module source no declaration on this host needs' });
    selinuxTail.push(...module.tail);
    selinuxTail.push(...selinuxActions(layout, host, host.selinux, created, refusals));
  }

  if (refusals.length > 0) throw new PlanRefused(layout.instance, refusals);

  // 9. The tail.
  const tail: Action[] = [...selinuxTail, ...(rulesLoad === null ? [] : [rulesLoad])];
  // The retired trust file went (7e): a running daemon forgets its lines at the next update.
  if (retirement.trustFile !== null && host.fapolicyd?.daemonActive === true) {
    tail.push({ op: 'fapolicyd-update', path: retirement.trustFile });
  }
  // fapolicyd: polkitd (re)loads a rules file the moment it is written — here BEFORE fapolicyd read
  // the rule that lets polkitd open it, so with allow_filesystem_mark = 1 its load was denied and the
  // agent's grant missing until polkit happened to reload again (measured, RHEL 10.2 two-machine
  // drill, 2026-10-09: every reload the agent asked for answered "Interactive authentication
  // required"). polkit.service has no reload: it is restarted after every load of our rule file (it
  // keeps no state but its rules); a load that failed earlier is planned again by the next run (the
  // loaded record, planRulesFile), and polkit is restarted after that one too; a run that stopped
  // between the load and this restart owes it (restart_owed.ts).
  if (rulesLoad !== null || owed.has('restart_polkit')) {
    tail.push({ op: 'restart', unit: POLKIT_UNIT });
  }
  if (needsDaemonReload(layout, host, effects)) tail.push({ op: 'daemon-reload' });
  tail.push(...strayScratchClears(layout, host));
  tail.push(...socketGroup);
  if (effects.has('reload_fpm') && layout.site?.v1 != null) {
    const { bin, unit } = layout.site.v1.fpm;
    tail.push({ op: 'fpm-configtest', bin, lock: webLock });
    tail.push({ op: 'fpm-reload', unit, bin, restore: [...validated.fpm] });
  }
  if (effects.has('reload_web')) {
    tail.push({ op: 'web-configtest', server: layout.web.server, bin: layout.web.configtestBin, lock: webLock });
    tail.push({
      op: 'web-reload',
      unit: layout.web.unit,
      restore: [...validated.web],
      server: layout.web.server,
      bin: layout.web.configtestBin,
    });
  }
  // A retired pool's FPM install that is not this declaration's own (a v2-only one has none): once the
  // web server has left its socket — a web reload rolled back still names it, and it still answers.
  for (const pending of retirement.fpm) {
    if (pending.unit === ownFpmUnit) continue;
    tail.push({ op: 'fpm-configtest', bin: pending.bin, lock: webLock });
    tail.push({ op: 'fpm-reload', unit: pending.unit, bin: pending.bin, restore: [...pending.restore] });
  }
  const started = new Set<string>();
  for (const service of services) {
    const facts = host.units.get(service.unit) ?? { enabled: false, active: false };
    if (!facts.enabled) tail.push({ op: 'enable', unit: service.unit });
    if (service.start && !facts.active) {
      tail.push({ op: 'start', unit: service.unit });
      started.add(service.unit);
    }
  }
  // The root map renderer drops swept contributions from the live map, and binds a released instance's
  // waiting contribution afresh (it needs its unit: P8's artifact).
  if (renderMap && artifacts.some(art => art.kind === 'host_map_unit') && !started.has(HOST_MAP_UNIT)) {
    tail.push({ op: 'start', unit: HOST_MAP_UNIT });
    started.add(HOST_MAP_UNIT);
  }
  for (const [effect, unit] of restartEffects(layout)) {
    if (effects.has(effect) && host.units.get(unit)?.active === true && !started.has(unit)) {
      tail.push({ op: 'restart', unit });
    }
  }
  // LAST: the retired trees (the agent restarted on its new env file above) — the agent runtime's
  // previous version among them, once nothing runs it (finding 7) — then the record.
  tail.push(...runtimeTail, ...retirement.tail, ...v2MoveTail(layout, v2Move, { uid: rootUid, gid: gidOf('root') }));
  // The configtest+reload pairs rank as one, and the sort is stable: each pair stays a pair, in the order above.
  const rank = (op: Action['op']): number => TAIL_ORDER.indexOf(SERVER_RELOAD_OPS.has(op) ? 'fpm-configtest' : op);
  tail.sort((a, b) => rank(a.op) - rank(b.op));

  const actions = [...fsActions, ...metaActions, ...sealActions, ...tail];
  assertPlanIsCoherent(actions, host);
  return actions;
}

/** An instance whose `v2.unit` was renamed while the former service is still there (retire.ts formerV2Unit). */
function formerV2UnitRefusal(layout: AgentLayout, host: HostState): string | null {
  const env = host.contents.get(layout.envFile);
  const former = formerV2Unit(layout, env);
  return former === null ? null : formerV2UnitProblem(layout, env, host.contents.get(former.path));
}

/** What the API v2 move leaves for the end: copies cut short, a removal to finish, then the old tree. */
function v2MoveTail(layout: AgentLayout, move: V2MovePlan, root: { readonly uid: number; readonly gid: number }): Action[] {
  const { oldRoot } = v2MovePaths(layout);
  return [
    ...move.leftovers.map(path => ({ op: 'remove-leftover' as const, path, why: 'a copy of an API v2 release an earlier apply did not finish' })),
    ...(move.resume ? [{ op: 'remove-tree' as const, path: oldRoot, temp: `${oldRoot}${RETIRED_SUFFIX}`, resume: true, ...root }] : []),
    ...(move.retire === null ? [] : [move.retire]),
  ];
}

/**
 * Is audit/ in root's rotation window (RCZ-047): owned as it should be, at exactly the rotation's
 * CLOSED mode (instance/roots.ts AUDIT_DIR_CLOSED_MODE)? A swap in progress, or one killed inside
 * it (the trail possibly without +a). Not drift: a chmod back to 0755 would run in the fs phase,
 * BEFORE the trail's +a (sealActions) — an open directory over a writable trail, or a reopen
 * mid-swap. Root's rotator reopens it after its own +a (render/audit_rotate.ts Restart=on-abnormal;
 * the agent unit runs it before every start). Any other mode or owner is drift as usual.
 */
function auditDirInRotation(facts: PathFacts, own: Ownership): boolean {
  return facts.uid === own.uid && facts.gid === own.gid && (facts.mode & 0o7777) === AUDIT_DIR_CLOSED_MODE;
}

/**
 * The v2 socket group's actions (GroupCreateAction): `group-create` when the group does not resolve,
 * `group-join` when the web server's account (layout.v2.webAccount) does not hold it — judged by
 * its database groups (`id -G`), so a membership an operator added by hand is right, never redone.
 * A web account that does not exist is refused: the web server that proxies v2 runs as it.
 * No site: no account to join (planReport names the operator's step).
 */
export function socketGroupActions(layout: AgentLayout, host: HostState, refusals: string[]): (GroupCreateAction | GroupJoinAction)[] {
  const { socketGroup: group, webAccount } = layout.v2;
  const gid = host.groups.get(group);
  const create: GroupCreateAction[] = gid === undefined ? [{ op: 'group-create', instance: layout.instance, group }] : [];
  return webAccount === null ? create : [...create, ...webAccountJoin(layout, host, webAccount, gid, refusals)];
}

/** The web account's join of the socket group: none when it holds the gid already; a refusal when it does not exist. */
function webAccountJoin(layout: AgentLayout, host: HostState, webAccount: string, gid: number | undefined, refusals: string[]): GroupJoinAction[] {
  const group = layout.v2.socketGroup;
  if (!host.users.has(webAccount)) {
    refusals.push(`the web server's account '${webAccount}' (${layout.web.server}) does not exist — install the web server first: it proxies v2 and joins the group ${group}`);
    return [];
  }
  const held = gid !== undefined && host.accountGroups.get(webAccount)?.all.includes(gid) === true;
  return held ? [] : [{ op: 'group-join', instance: layout.instance, group, user: webAccount }];
}

/**
 * Every listed scratch instance of this v2 that is NO SLOT (ScratchClearAction): a legacy port
 * instance an agent from before the socket ruling (RCZ-049) started — the agent may not stop it
 * (polkit grants the slots only), root does. The slots are the agent's, under its per-API lock —
 * never root's (one may be a live install's scratch). Not observed = none planned.
 */
export function strayScratchClears(_layout: AgentLayout, host: HostState): ScratchClearAction[] {
  return (host.scratchInstances ?? []).filter(({ slot }) => slot === null).map(({ unit }) => ({ op: 'scratch-clear', unit }));
}

/* ── fapolicyd ────────────────────────────────────────────────────────────────────── */

/** root 0644, as fapolicyd's package ships its own files in rules.d. */
export const FAPOLICYD_RULES_MODE = 0o644;

/** `path` is the scratch trust root or a directory above it (never in production, where the root is '/'). */
function atOrAboveScratchRoot(trustRoot: string, path: string): boolean {
  if (trustRoot === '/') return false;
  return path === trustRoot || trustRoot.startsWith(path === '/' ? '/' : `${path}/`);
}

/** A uid as the judge reads it: the plan's root is 0; real root under a scratch root is NOT the plan's root. */
function asJudgedUid(uid: number, rootUid: number): number {
  if (uid === rootUid) return 0;
  return uid === 0 ? -1 : uid;
}

/**
 * The host as fapolicyd_rules.ts judgeRuntimeDir reads it, from the plan's observed facts. A
 * directory at or above a scratch trust root is not judged (the plan's own seam: `trustRoot` is '/'
 * in production, where '/' itself IS judged); root is `rootUid` (0 in production).
 */
export function runtimeLstat(host: Pick<HostState, 'paths' | 'trustRoot'>, rootUid: number): RuntimeLstat {
  return path => {
    if (atOrAboveScratchRoot(host.trustRoot, path)) return { type: 'dir', uid: 0, mode: 0o755 };
    const facts = host.paths.get(path);
    return facts === undefined ? null : { type: facts.type, uid: asJudgedUid(facts.uid, rootUid), mode: facts.mode };
  };
}

/**
 * The rule file's owner and mode, judged (C7 campaign, S4: init chowned a file under /etc/fapolicyd
 * back from `root:fapolicyd` at every run after the service that owns that directory regrouped it,
 * and asked "Apply these 2 changes?" on a host where nothing had drifted). RIGHT is: owned by root,
 * group root OR fapolicyd's own group (the group its package gives every file there; either lets
 * the daemon read a 0644 file), mode 0644. Anything else is fixed.
 */
export function fapolicydMetadata(into: Action[], path: string, facts: PathFacts, own: Ownership, fapolicydGid: number | null): void {
  const groupRight = facts.gid === own.gid || (fapolicydGid !== null && facts.gid === fapolicydGid);
  if (facts.uid !== own.uid || !groupRight) into.push({ op: 'chown', path, ...own });
  if ((facts.mode & 0o7777) !== FAPOLICYD_RULES_MODE) into.push({ op: 'chmod', path, mode: FAPOLICYD_RULES_MODE });
}

interface FapolicydPlan {
  readonly refusals: string[];
  readonly fs: Action[];
  readonly meta: Action[];
  load: FapolicydRulesLoadAction | null;
}
interface FapolicydPlanContext {
  readonly rootUid: number;
  readonly own: Ownership;
  readonly parentReady: (path: string) => boolean;
}

/** Why the file at the rule file's path may not be rewritten by us, or null (a regular file that starts with our marker). */
function rulesFileProblem(layout: AgentLayout, fapolicyd: FapolicydLayout, facts: PathFacts, text: string | null): string | null {
  if (facts.type !== 'file') return `'${fapolicyd.rules}' (the fapolicyd rules of '${layout.instance}') is a ${facts.type}, not a file`;
  if (text === null || !isOurFapolicydRules(text, fapolicyd.rulesName)) {
    return `'${fapolicyd.rules}' does not start with Dédalo's marker for '${fapolicyd.rulesName}' — it is not ours to rewrite: rename yours, then re-run`;
  }
  return null;
}

/** Where an instance's loaded record is, fapolicyd installed or not (a host it left: removed when found). */
export function fapolicydLoadedPath(layout: AgentLayout): string {
  return join(layout.instanceDir, FAPOLICYD_LOADED_NAME);
}

/** The loaded record's whole text for a rule file of these bytes (layout.ts FAPOLICYD_LOADED_NAME). */
export function fapolicydLoadedRecord(body: string): string {
  return `${bodyHash(body)}\n`;
}

/**
 * The rule file itself: created, rewritten on drift, or only its owner and mode judged — and LOADED
 * whenever a running daemon is not known to hold these bytes (the loaded record is not their
 * digest): after a write, and on the run after a write whose load never happened or failed.
 */
function planRulesFile(out: FapolicydPlan, layout: AgentLayout, fapolicyd: FapolicydLayout, host: HostState, body: string, ctx: FapolicydPlanContext): void {
  const observed = host.fapolicyd as NonNullable<HostState['fapolicyd']>;
  const path = fapolicyd.rules;
  const facts = host.paths.get(path);
  const record = { path: fapolicyd.loaded, body: fapolicydLoadedRecord(body), ...ctx.own };
  const load = (): void => {
    if (observed.daemonActive) out.load = { op: 'fapolicyd-rules-load', path, record };
  };
  const write = (disposition: 'create' | 'rewrite'): void => {
    out.fs.push({ op: 'write', path, label: 'fapolicyd_rules', content: { source: 'literal', body }, disposition, mode: FAPOLICYD_RULES_MODE, validate: null, ...ctx.own });
    load();
  };
  if (!facts) {
    if (ctx.parentReady(path)) write('create');
    else out.refusals.push(`fapolicyd's rules directory '${dirname(path)}' does not exist — is fapolicyd installed whole?`);
    return;
  }
  const text = host.contents.get(path) ?? null;
  const problem = rulesFileProblem(layout, fapolicyd, facts, text);
  if (problem !== null) out.refusals.push(problem);
  else if (text !== body) write('rewrite');
  else {
    fapolicydMetadata(out.meta, path, facts, ctx.own, observed.gid);
    loadUnlessRecorded(host, record, load);
  }
}

/** The file is right: the load is still owed unless the loaded record is of these bytes. */
function loadUnlessRecorded(host: HostState, record: FapolicydRulesLoadAction['record'], load: () => void): void {
  if (host.contents.get(record.path) !== record.body) load();
}

/**
 * 7f. fapolicyd (C7 campaign 2026-11-30): the instance's RULE FILE (fapolicyd_instance.ts — by
 * directory, nothing in the trust database), written on drift, never over a file that is not ours
 * (its first line); loaded in the tail, before anything starts. And the retired trust oneshot's
 * record (layout.ts LEGACY_TRUST_RESULT_NAME), removed when found: ours, in our own directory.
 */
function planFapolicyd(layout: AgentLayout, host: HostState, ctx: FapolicydPlanContext): FapolicydPlan {
  const out: FapolicydPlan = { refusals: [], fs: [], meta: [], load: null };
  const fapolicyd = layout.fapolicyd;
  if (fapolicyd === null) {
    // fapolicyd went (the rule file is retired by the record, retire.ts): what it had loaded is no fact any more.
    const loaded = fapolicydLoadedPath(layout);
    if (host.paths.get(loaded)?.type === 'file') out.fs.push({ op: 'remove', path: loaded, why: 'retired: the record of what fapolicyd loaded — fapolicyd is not installed' });
    return out;
  }
  const derived = instanceFapolicydRules(layout, runtimeLstat(host, ctx.rootUid), () => host.fapolicyd?.bunDirEntries ?? null);
  if (host.fapolicyd === undefined) {
    out.refusals.push(`fapolicyd is installed but its state on this host was not observed — the rule file of '${layout.instance}' cannot be judged`);
  } else if (!derived.ok) {
    out.refusals.push(...derived.reasons);
  } else {
    planRulesFile(out, layout, fapolicyd, host, renderFapolicydRules(derived.rules), ctx);
  }
  if (host.paths.get(fapolicyd.legacyResult)?.type === 'file') {
    out.fs.push({ op: 'remove', path: fapolicyd.legacyResult, why: 'retired: the record of the fapolicyd trust service, which the rule file replaced' });
  }
  return out;
}

/* ── retired artifacts (retire.ts) ───────────────────────────────────────────────── */

interface RetirementContext {
  readonly rootUid: number;
  readonly rootGid: number;
  readonly webLock: HostLockRef;
}
/** A retired pool's FPM install: reloaded after the removal (only while it runs). */
interface RetiredFpm {
  readonly unit: string;
  readonly bin: string;
  readonly restore: RestoreEntry[];
}
interface Retirement {
  readonly refusals: string[];
  readonly fs: Action[];
  readonly fpm: RetiredFpm[];
  readonly tail: Action[];
  /** A retired unit file is removed by this plan: systemd must forget it (daemon-reload). */
  unitRemoved: boolean;
  /** The retired fapolicyd trust file this plan removes (TRUST_KIND), or null. */
  trustFile: string | null;
}

/** The record as observeHost read it: undefined = absent, null = present but unreadable. */
function recordText(host: HostState, path: string): string | null | undefined {
  if (!host.paths.has(path)) return undefined;
  return host.contents.get(path) ?? null;
}

/**
 * What the record names and the render no longer produces, removed under retire.ts's guards; and
 * the record rewritten LAST when it moved. An absent record and an empty one are the same: an
 * instance that provisions nothing retirable never gets the file.
 */
export function planRetirement(layout: AgentLayout, host: HostState, artifacts: readonly Artifact[], ctx: RetirementContext): Retirement {
  const out: Retirement = { refusals: [], fs: [], fpm: [], tail: [], unitRemoved: false, trustFile: null };
  const path = recordPath(layout);
  const text = recordText(host, path);
  const previous = parseRecord(text);
  if (previous === null) {
    out.refusals.push(`'${path}' (the provision record) is not one provision apply wrote — it lists what may be retired: restore it, or move it aside and re-run (nothing earlier is then retired)`);
    return out;
  }
  const current = currentRecord(layout, artifacts);
  const retired = retiredOf(previous, current);
  for (const entry of retired.artifacts) retireFile(layout, host, entry, ctx, out);
  for (const tree of retired.trees) retireTree(layout, host, tree, ctx, out);
  const body = encodeRecord(current);
  const empty = current.artifacts.length === 0 && current.trees.length === 0;
  if (text !== body && !(text === undefined && empty)) {
    out.tail.push({ op: 'provision-record', path, body, uid: ctx.rootUid, gid: ctx.rootGid });
  }
  return out;
}

function addRetiredFpm(out: Retirement, fpm: { readonly unit: string; readonly bin: string }, entry: RestoreEntry): void {
  const found = out.fpm.find(pending => pending.unit === fpm.unit);
  if (found) found.restore.push(entry);
  else out.fpm.push({ unit: fpm.unit, bin: fpm.bin, restore: [entry] });
}

/** The FPM master root runs as `<bin> -t`: pinned code, judged like site.fpm.bin. */
function retiredFpmBinProblem(host: HostState, bin: string, rootUid: number): string | null {
  const facts = host.paths.get(bin);
  const label = `the retired pool's FPM binary '${bin}'`;
  if (facts?.type !== 'file' || (facts.mode & 0o111) === 0) return `${label} is not an executable file on this host — its pool cannot be retired with a configtest`;
  const problem = trustProblem(facts, rootUid);
  if (problem) return `${label} is ${problem} — make it root-owned and not group- or world-writable`;
  const above = judgeAncestors(label, bin, host.trustRoot, p => host.paths.get(p), rootUid, new Set());
  return above.length > 0 ? above.join('; ') : null;
}

/** What the tail owes a retired piece of the fapolicyd trust design: systemd forgets the unit, fapolicyd the file's lines. */
function noteRetiredTrust(out: Retirement, entry: RecordedArtifact): void {
  if (entry.kind === TRUST_UNIT_KIND) out.unitRemoved = true;
  if (entry.kind === TRUST_KIND) out.trustFile = entry.path;
}

function retireFile(layout: AgentLayout, host: HostState, entry: RecordedArtifact, ctx: RetirementContext, out: Retirement): void {
  const fpm = RETIRABLE_KINDS[entry.kind] === 'fpm' ? entry.fpm : undefined;
  const backup = `${entry.path}${VALIDATED_BACKUP_SUFFIX}`;
  const facts = host.paths.get(entry.path);
  const backupFacts = host.paths.get(backup);
  if (facts === undefined) {
    if (fpm !== undefined && backupFacts !== undefined) retirePending(layout, host, entry, fpm, backupFacts, out);
    return;
  }
  const problem = retiredFileProblem(layout.instance, entry, facts, host.contents.get(entry.path));
  if (problem !== null) {
    out.refusals.push(problem);
    return;
  }
  const why = `retired: the declaration no longer provisions this ${entry.kind}`;
  if (fpm === undefined) {
    out.fs.push({ op: 'remove', path: entry.path, why });
    noteRetiredTrust(out, entry);
    return;
  }
  const binProblem = backupFacts !== undefined ? `'${backup}' is left over beside the retired pool — remove it by hand and re-run` : retiredFpmBinProblem(host, fpm.bin, ctx.rootUid);
  if (binProblem !== null) {
    out.refusals.push(binProblem);
    return;
  }
  const active = host.units.get(fpm.unit)?.active === true;
  out.fs.push({ op: 'remove', path: entry.path, why, validator: { kind: 'fpm', bin: fpm.bin, unit: fpm.unit }, lock: ctx.webLock, keepRollback: active });
  if (active) addRetiredFpm(out, fpm, { path: entry.path, disposition: 'retire' });
}

/** An earlier run retired the pool and never reached its reload: reload now (running) or drop the rollback. */
function retirePending(
  layout: AgentLayout,
  host: HostState,
  entry: RecordedArtifact,
  fpm: { readonly unit: string; readonly bin: string },
  backupFacts: PathFacts,
  out: Retirement,
): void {
  const backup = `${entry.path}${VALIDATED_BACKUP_SUFFIX}`;
  const problem = retiredFileProblem(layout.instance, { ...entry, path: backup }, backupFacts, host.contents.get(backup));
  if (problem !== null) out.refusals.push(problem);
  else if (host.units.get(fpm.unit)?.active === true) addRetiredFpm(out, fpm, { path: entry.path, disposition: 'retire' });
  else out.fs.push({ op: 'remove', path: backup, why: `the rollback of a retired ${entry.kind} (its FPM install is not running)` });
}

function retireTree(layout: AgentLayout, host: HostState, tree: RecordedTree, ctx: RetirementContext, out: Retirement): void {
  const temp = `${tree.path}${RETIRED_SUFFIX}`;
  const parent = host.paths.get(dirname(tree.path));
  const parentTrusted = parent?.type === 'dir' && trustProblem(parent, ctx.rootUid) === null;
  const tempFacts = host.paths.get(temp);
  const facts = host.paths.get(tree.path);
  const removal = { op: 'remove-tree' as const, path: tree.path, temp, uid: ctx.rootUid, gid: ctx.rootGid };
  if (tempFacts !== undefined) {
    if (facts !== undefined) out.refusals.push(`'${temp}' is left over beside the retired '${tree.path}' — inspect both and remove the temp by hand`);
    else if (tempFacts.type !== 'dir' || !parentTrusted) out.refusals.push(`'${temp}' (an interrupted tree removal) is not a directory under a trusted parent — remove it by hand`);
    else out.tail.push({ ...removal, resume: true });
    return;
  }
  if (facts === undefined) return;
  // SEC7-003/008: MODES.apiRoot is root:root 0755, so both retired trees (v1_api and v1_var) are root-owned.
  const owner = { uid: ctx.rootUid, gid: ctx.rootGid };
  const problem = retiredTreeProblem(layout, tree, facts, owner, parentTrusted);
  if (problem !== null) out.refusals.push(problem);
  else out.tail.push({ ...removal, resume: false });
}

/** Where the root copies' planners put what they plan. */
interface RuntimeSink {
  readonly fsActions: Action[];
  readonly refusals: string[];
  readonly effects: Set<ArtifactEffect>;
  /** Paths this run (re)fills: on SELinux their labels are restored (selinuxActions `fresh`). */
  readonly created: Set<string>;
  /** After the restarts: what a switch leaves behind — the previous version, a half-made one (finding 7). */
  readonly tail: Action[];
}

/** root's uid and gid: the owner of every root copy. */
interface RootIds {
  readonly rootUid: number;
  readonly rootGid: number;
}

/** A version to install: where its bytes come from, the digest naming it, its VERSION record. */
interface RootCopyInstall {
  readonly sourceDir: string;
  readonly files: readonly string[];
  readonly bun: string;
  /** Whether the digest counts the Bun (the agent runtime's and the rotator's do; the host-wide renderer's does not). */
  readonly bunInDigest: boolean;
  readonly digest: string;
  readonly versionBody: string;
  readonly why: string;
}

/**
 * ONE OF ROOT'S CODE COPIES, as planRootCopy plans it (ROOT COPIES SWITCHED WHOLE: agent_runtime.ts;
 * coordinator ruling 2026-12-17): its real directory `root`, the `link` every unit names, what was
 * observed there, and the version to install now (null: none). Each copy's own rule decides `install`.
 */
interface RootCopy {
  /** For the words: "root's agent runtime copy", "root's audit rotator copy", "root's host map renderer copy". */
  readonly label: string;
  readonly root: string;
  readonly link: string;
  readonly mode: number;
  readonly observed: RootCopyObserved;
  /** Names in `root` that are not the copy's and are never removed (the renderer's identities.json and its write temp). */
  readonly keep: readonly string[];
  readonly install: RootCopyInstall | null;
  /** What a new version switched in needs (the agent runtime: its units restart; the oneshots: nothing). */
  readonly onInstall: readonly ArtifactEffect[];
  /** What a version left by an earlier switch needs (its restarts may not have run either). */
  readonly onLeftover: readonly ArtifactEffect[];
}

/**
 * Root's host-map renderer copy (spec §13.5; host_map_renderer.ts): MAP_RENDERER_FILES and the
 * verified Bun, ordered across the host's instances by (grammar, revision) — never downgraded, never
 * flipped between two copies of one revision (rendererInstallDecision, RCY-267: a 'mismatch' is
 * planReport drift). Its digest leaves the Bun out (host-wide, ordered by revision); identities.json
 * lives beside `current` and is never a leftover.
 */
function planHostMapRenderer(layout: AgentLayout, host: HostState, ids: RootIds, sink: RuntimeSink): void {
  const renderer = host.renderer;
  if (renderer === undefined) return;
  const own = renderer.ownDigest;
  if (own === null) {
    // A `current` that is not root's switch is said before the source's refusal (as the runtime's).
    sink.refusals.push(renderer.linkProblem ?? `the host map renderer's files could not be read whole from agent_dir '${layout.agentDir}' (${MAP_RENDERER_FILES.join(', ')}) — reinstall the agent checkout`);
    return;
  }
  const decision = rendererInstallDecision(parseRendererVersion(renderer.installed), { grammar: MAP_GRAMMAR, revision: MAP_RENDERER_REVISION, digest: own });
  const versionBody = renderRendererVersion({ grammar: MAP_GRAMMAR, revision: MAP_RENDERER_REVISION, digest: own, from: layout.instance });
  planRootCopy(
    {
      label: "root's host map renderer copy",
      root: layout.host.mapRendererRoot,
      link: layout.host.mapRendererDir,
      mode: MODES.hostMapRenderer.mode,
      observed: renderer,
      keep: [IDENTITIES_FILE, `${IDENTITIES_FILE}${PROVISION_TEMP_SUFFIX}`],
      install: decision.install ? { sourceDir: layout.agentDir, files: MAP_RENDERER_FILES, bun: layout.bunBin, bunInDigest: false, digest: own, versionBody, why: decision.why } : null,
      onInstall: [],
      onLeftover: [],
    },
    ids,
    sink,
  );
}

/**
 * Root's audit-rotator copy (audit_rotator.ts, RCY-100): the closure copied from agent_dir (judged
 * whole: agentTreeTrustRefusals) and the verified Bun — its digest counts the Bun — replaced on any
 * digest change, into the instance's own directory.
 */
function planAuditRotator(layout: AgentLayout, host: HostState, ids: RootIds, sink: RuntimeSink): void {
  const rotator = host.auditRotator;
  if (rotator === undefined) return;
  const own = rotator.ownDigest;
  if (own === null) {
    // A `current` that is not root's switch is said before the source's refusal (as the runtime's).
    sink.refusals.push(
      rotator.linkProblem ??
        `the audit rotator's files could not be read whole from agent_dir '${layout.agentDir}' ` +
          `(${AUDIT_ROTATOR_FILES.join(', ')}) or bun_bin '${layout.bunBin}' — reinstall the agent checkout or its Bun`,
    );
    return;
  }
  const decision = auditRotatorDecision(rotator.installed, own);
  const versionBody = renderAuditRotatorVersion(own, layout.instance);
  planRootCopy(
    {
      label: "root's audit rotator copy",
      root: layout.auditRotatorRoot,
      link: layout.auditRotatorDir,
      mode: MODES.auditRotator.mode,
      observed: rotator,
      keep: [],
      install: decision.install ? { sourceDir: layout.agentDir, files: AUDIT_ROTATOR_FILES, bun: layout.bunBin, bunInDigest: true, digest: own, versionBody, why: decision.why } : null,
      onInstall: [],
      onLeftover: [],
    },
    ids,
    sink,
  );
}

/** Root's rules-applier copy (SEC7-008/042/044): closure + Bun + root-owned config.json. */
function planRulesApplier(layout: AgentLayout, host: HostState, ids: RootIds, sink: RuntimeSink): void {
  const applier = host.rulesApplier;
  if (applier === undefined) return;
  const own = applier.ownDigest;
  if (own === null) {
    sink.refusals.push(
      applier.linkProblem ??
        `the rules applier's files could not be read whole from agent_dir '${layout.agentDir}' ` +
          `(${RULES_APPLIER_FILES.join(', ')}) or bun_bin '${layout.bunBin}' — reinstall the agent checkout or its Bun`,
    );
    return;
  }
  const decision = rulesApplierDecision(applier.installed, own);
  const versionBody = renderRulesApplierVersion(own, layout.instance);
  planRootCopy(
    {
      label: "root's rules applier copy",
      root: layout.rulesApplierRoot,
      link: layout.rulesApplierDir,
      mode: MODES.rulesApplier.mode,
      observed: applier,
      keep: [RULES_APPLIER_CONFIG_FILE],
      install: decision.install ? { sourceDir: layout.agentDir, files: RULES_APPLIER_FILES, bun: layout.bunBin, bunInDigest: true, digest: own, versionBody, why: decision.why } : null,
      onInstall: [],
      onLeftover: [],
    },
    ids,
    sink,
  );
  const backend = layout.media.backend;
  const agentUid = host.users.get(layout.identity.agentUser);
  const backendUid = backend === null ? null : (host.users.get(backend.user) ?? null);
  const backendGid = backend === null ? null : (host.groups.get(backend.group) ?? null);
  if (agentUid !== undefined && (backend === null || (backendUid !== null && backendGid !== null))) {
    const configPath = join(layout.rulesApplierRoot, RULES_APPLIER_CONFIG_FILE);
    const configBody = `${JSON.stringify(
      {
        v: 1,
        instance: layout.instance,
        server: layout.web.server,
        webUnit: layout.agentWeb.unit,
        configtestBin: layout.agentWeb.configtestBin,
        mediaRoot: layout.media.root,
        agentUid,
        liveDir: backend === null ? layout.state.rules : backend.rulesDir,
        resultDir: layout.state.rules,
        stagingDir: layout.state.rulesStaging,
        locksDir: layout.host.locksDir,
        backendConfig: layout.agentWeb.configtestConfig,
        backendUid,
        backendGid,
        backendGroupGid: backendGid,
        fileMode: backend === null ? 0o644 : 0o640,
      },
      null,
      2,
    )}\n`;
    const existingFacts = host.paths.get(configPath);
    const existingBody = host.contents.get(configPath);
    const configMode = 0o644;
    if (existingFacts === undefined) {
      sink.fsActions.push({
        op: 'write',
        path: configPath,
        label: 'rules_applier_config',
        content: { source: 'literal', body: configBody },
        disposition: 'create',
        mode: configMode,
        owner: 'root',
        group: 'root',
        uid: ids.rootUid,
        gid: ids.rootGid,
        validate: null,
      });
    } else if (existingFacts.type !== 'file') {
      sink.refusals.push(`'${configPath}' (the rules applier config) is a ${existingFacts.type}, not a file`);
    } else if (existingBody !== configBody) {
      sink.fsActions.push({
        op: 'write',
        path: configPath,
        label: 'rules_applier_config',
        content: { source: 'literal', body: configBody },
        disposition: 'rewrite',
        mode: configMode,
        owner: 'root',
        group: 'root',
        uid: ids.rootUid,
        gid: ids.rootGid,
        validate: null,
      });
    } else {
      if (existingFacts.uid !== ids.rootUid || existingFacts.gid !== ids.rootGid) {
        sink.fsActions.push({ op: 'chown', path: configPath, owner: 'root', group: 'root', uid: ids.rootUid, gid: ids.rootGid });
      }
      if ((existingFacts.mode & 0o7777) !== configMode) {
        sink.fsActions.push({ op: 'chmod', path: configPath, mode: configMode });
      }
    }
  }
}

/** What a copy is planned from: its file set and digest, both known. */
interface RuntimeSource {
  readonly files: readonly string[];
  readonly ownDigest: string;
}

/** The source a copy can be planned from, or the refusal line saying why none can. */
function agentRuntimeSource(layout: AgentLayout, runtime: NonNullable<HostState['agentRuntime']>): RuntimeSource | string {
  if (runtime.problems.length > 0 || runtime.files === null) {
    return (
      `root's agent runtime copy cannot be built from agent_dir '${layout.agentDir}': ${runtime.problems.join('; ')} — ` +
      "reinstall the agent checkout ('bun run hostagent:install', then copy the tree as in the install guide)"
    );
  }
  if (runtime.ownDigest === null) {
    return (
      `root's agent runtime copy could not be read whole from agent_dir '${layout.agentDir}' (${runtime.files.length} files) ` +
      `or bun_bin '${layout.bunBin}' — reinstall the agent checkout or its Bun`
    );
  }
  return { files: runtime.files, ownDigest: runtime.ownDigest };
}

/**
 * Root's agent runtime copy (agent_runtime.ts, RCZ-057): the derived file set copied from agent_dir
 * (judged whole first: agentTreeTrustRefusals) and the verified Bun — its digest counts the Bun. A
 * reinstall restarts the agent (it runs the code it loaded at start) and, when the copied Bun is not
 * bun_bin's bytes yet, v2 (both units exec `<dir>/bun`); a version left by an earlier switch restarts
 * both (that switch's restarts may not have run). A `current` that is not root's switch is refused
 * (runtimeLinkVerdict), never replaced — its refusal said before the source's.
 */
function planAgentRuntime(layout: AgentLayout, host: HostState, ids: RootIds, sink: RuntimeSink): void {
  const runtime = host.agentRuntime;
  if (runtime === undefined) return;
  const source = runtime.linkProblem ?? agentRuntimeSource(layout, runtime);
  if (typeof source === 'string') {
    sink.refusals.push(source);
    return;
  }
  const decision = agentRuntimeDecision(runtime.installed, source.ownDigest);
  const versionBody = renderAgentRuntimeVersion(source.ownDigest, layout.instance);
  planRootCopy(
    {
      label: "root's agent runtime copy",
      root: layout.agentRuntimeRoot,
      link: layout.agentRuntimeDir,
      mode: MODES.agentRuntime.mode,
      observed: runtime,
      keep: [],
      install: decision.install ? { sourceDir: layout.agentDir, files: source.files, bun: layout.bunBin, bunInDigest: true, digest: source.ownDigest, versionBody, why: decision.why } : null,
      onInstall: runtime.bunCurrent === true ? ['restart_agent'] : ['restart_agent', 'restart_v2'],
      onLeftover: ['restart_agent', 'restart_v2'],
    },
    ids,
    sink,
  );
}

/**
 * ONE OF ROOT'S CODE COPIES (ROOT COPIES SWITCHED WHOLE: agent_runtime.ts): a `current` that is not
 * root's switch refused; the version to install, if any, copied into a FRESH directory and switched
 * in (`runtime-install`); what the switch leaves removed (planCopyRemovals).
 */
function planRootCopy(copy: RootCopy, ids: RootIds, sink: RuntimeSink): void {
  if (copy.observed.linkProblem !== null) {
    sink.refusals.push(copy.observed.linkProblem);
    return;
  }
  if (copy.install !== null) planCopyInstall(copy, copy.install, ids, sink);
  planCopyRemovals(copy, ids, sink);
}

/** The `runtime-install` of one version (or the refusal when that digest serves already, its VERSION not its own). */
function planCopyInstall(copy: RootCopy, install: RootCopyInstall, ids: RootIds, sink: RuntimeSink): void {
  const dir = join(copy.root, install.digest);
  // The serving directory is never written again: one whose VERSION is not its name was altered by hand.
  if (copy.observed.active === install.digest) {
    sink.refusals.push(`${copy.label} '${dir}' serves now, and its VERSION does not name it — remove ${copy.root} as root (the next provision apply rebuilds it)`);
    return;
  }
  const inTheWay = runtimeNamesInTheWay(dir, copy.observed.entries, install.digest, sink);
  sink.fsActions.push({
    op: 'runtime-install',
    label: copy.label,
    root: copy.root,
    dir,
    link: copy.link,
    mode: copy.mode,
    ...inTheWay,
    sourceDir: install.sourceDir,
    files: [...install.files],
    subdirs: [...new Set(install.files.flatMap(file => subdirsOf(file)))].sort(),
    bun: install.bun,
    bunInDigest: install.bunInDigest,
    versionBody: install.versionBody,
    why: install.why,
    uid: ids.rootUid,
    gid: ids.rootGid,
  });
  for (const effect of copy.onInstall) sink.effects.add(effect);
  // The copy's SELinux row is recursive over its real directory: relabelled after a version is added.
  sink.created.add(copy.root);
}

/**
 * Everything of a copy's real directory but `current`, the version serving after this run and the
 * names the copy keeps — ALL in the tail, after daemon-reload and the restarts (a loaded unit may name
 * a flat file of the in-place copy until the reload: coordinator review, finding 0): a non-directory
 * removed (`remove-leftover`), a directory retired; among those, an interrupted retirement (`<name>.dedalo-provision.retired`) resumed first,
 * so a name it held is free again for the tail's own renames. The retire temp of the version
 * installed NOW is not here: the install clears it before its own rename (final review #8/#9 — the
 * tail runs too late). A version left there while nothing is installed now: an earlier switch ran and
 * its clean-up did not — nor, maybe, its follow-through (`onLeftover`).
 */
function planCopyRemovals(copy: RootCopy, ids: RootIds, sink: RuntimeSink): void {
  const gone = copyLeftovers(copy);
  for (const entry of [...gone].sort((a, b) => retiredRank(a) - retiredRank(b))) {
    sink.tail.push(runtimeRemoval(copy.root, entry, ids));
  }
  if (copy.install !== null || !gone.some(entry => AGENT_RUNTIME_VERSION_NAME.test(entry.name))) return;
  for (const effect of copy.onLeftover) sink.effects.add(effect);
}

/** A copy's entries beyond `current`, the version serving after this run and the names it keeps. */
function copyLeftovers(copy: RootCopy): readonly RuntimeRootEntry[] {
  const installing = copy.install !== null;
  const serving = installing ? (copy.install?.digest ?? null) : copy.observed.active;
  return runtimeRemovals(copy.observed.entries, new Set([...runtimeKept({ serving, installing }), ...copy.keep]));
}

/** An interrupted retirement sorts first: resumed before the tail's own renames, whose names it may hold. */
function retiredRank(entry: RuntimeRootEntry): number {
  return entry.name.endsWith(RETIRED_SUFFIX) ? 0 : 1;
}

/** describe()'s note of what the install clears before it copies. */
function runtimeInstallClears(action: RuntimeInstallAction): string {
  const retired = action.resumeRetired ? `; the rest of ${action.dir}${RETIRED_SUFFIX} removed first` : '';
  return `${retired}${action.clear ? '; a half-made one there retired first' : ''}`;
}

/**
 * The names a removal leaves: the version serving after this run — and, when it is installed now, its
 * retire temp, which the install itself clears before its own rename (runtimeNamesInTheWay), and the
 * switch's temp link, which the switch clears (review round 3 #0: a removal after it finds it gone).
 */
function runtimeKept(after: { readonly serving: string | null; readonly installing: boolean }): ReadonlySet<string> {
  if (after.serving === null) return new Set();
  return new Set(after.installing ? [after.serving, `${after.serving}${RETIRED_SUFFIX}`, AGENT_RUNTIME_SWITCH_TEMP] : [after.serving]);
}

/** One leftover's removal: a non-directory through the removal door; a directory as a retired tree (resumed when already renamed). */
function runtimeRemoval(root: string, entry: RuntimeRootEntry, ids: RootIds): RemoveLeftoverAction | RemoveTreeAction {
  const path = join(root, entry.name);
  if (entry.type !== 'dir') return { op: 'remove-leftover', path, why: `left in ${root} by an earlier copy` };
  const resume = entry.name.endsWith(RETIRED_SUFFIX);
  return {
    op: 'remove-tree',
    path: resume ? path.slice(0, -RETIRED_SUFFIX.length) : path,
    temp: resume ? path : `${path}${RETIRED_SUFFIX}`,
    resume,
    uid: ids.rootUid,
    gid: ids.rootGid,
  };
}

/**
 * The two names the install needs free: `<digest>` (a half-made version: `clear`) and its retire temp
 * (a retirement cut short: `resumeRetired`) — a non-directory at either removed now, before the install.
 */
function runtimeNamesInTheWay(
  dir: string,
  entries: readonly RuntimeRootEntry[],
  digest: string,
  sink: RuntimeSink,
): { readonly clear: boolean; readonly resumeRetired: boolean } {
  const kinds = [digest, `${digest}${RETIRED_SUFFIX}`].map(name => entries.find(entry => entry.name === name)?.type);
  kinds.forEach((type, index) => {
    if (type === undefined || type === 'dir') return;
    sink.fsActions.push({ op: 'remove', path: index === 0 ? dir : `${dir}${RETIRED_SUFFIX}`, why: 'not a version directory: in the way of the one installed now' });
  });
  return { clear: kinds[0] === 'dir', resumeRetired: kinds[1] === 'dir' };
}

/** `src/rules/x.ts` → ['src', 'src/rules']: the directories a relative file needs, parents first. */
function subdirsOf(file: string): string[] {
  const parts = file.split('/').slice(0, -1);
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
}

/** What a write's validator runs, resolved from the layout (spec §5.9 validator plumbing). */
function validatorFor(layout: AgentLayout, validate: ArtifactValidator | null): WriteValidator | null {
  switch (validate) {
    case null:
      return null;
    case 'sudoers':
      return { kind: 'sudoers' };
    case 'web':
      return { kind: 'web', server: layout.web.server, bin: layout.web.configtestBin, unit: layout.web.unit };
    case 'fpm': {
      if (layout.site?.v1 == null) throw new Error('plan: an fpm validator without a v1 site');
      return { kind: 'fpm', bin: layout.site.v1.fpm.bin, unit: layout.site.v1.fpm.unit };
    }
    default: {
      const unreachable: never = validate;
      throw new Error(`plan: unknown validator ${String(unreachable)}`);
    }
  }
}

/** A missing parent, said in the operator's terms where the parent is a package's directory. */
function missingParent(layout: AgentLayout, art: Artifact): string {
  const parent = dirname(art.path);
  if (art.kind === 'fpm_pool' && layout.site?.v1 != null) {
    const { flavor, version } = layout.site.v1.fpm;
    return `the PHP-FPM pool directory '${parent}' does not exist — is PHP-FPM ${version} (${flavor}) installed? (site.fpm)`;
  }
  if (art.kind === 'nginx_map_include') return `nginx's conf.d '${parent}' does not exist — is nginx installed? (paths.nginx_conf_d)`;
  if (art.kind === 'logrotate') return `'${parent}' does not exist — is logrotate installed? The site's web logs (${layout.site?.webLogsDir ?? 'the site log directory'}) are rotated from there (paths.logrotate_dir)`;
  if (art.kind === 'logrotate_v1') return `'${parent}' does not exist — is logrotate installed? The v1 API's own log (${layout.site?.v1?.var.log ?? 'the v1 log directory'}) is rotated from there (paths.logrotate_dir)`;
  return `parent directory '${parent}' of '${art.path}' does not exist`;
}

/** What the plan does with the provisioner's SELinux policy module (selinux_module.ts). */
export interface SelinuxModulePlan {
  /** Write the stamped source: create, rewrite (our older or other renderer's bytes), or nothing. */
  readonly write: 'create' | 'rewrite' | null;
  /** The source is ours and current: only its metadata is held. */
  readonly keep: PathFacts | null;
  readonly body: string;
  /** semodule -i before the import, semodule -r after it. */
  readonly tail: Action[];
  /** Our source file, left with no module installed and no declaration needing it: removed. */
  readonly removeSource?: string | null;
}

/**
 * The provisioner's policy module (spec §9.8, selinux_module.ts). NEEDED (this layout's labels name
 * its type): the stamped source is written when it differs, and installed when the installed module
 * is absent or an older one of ours; a module of that name that is not ours (another priority or
 * language, disabled, unstamped, edited), or a source file that is not ours, is REFUSED. NOT NEEDED by
 * this layout nor by any sibling on the host: ours is removed after the import (with its source file,
 * under the same guard); unobserved siblings decide nothing (planReport says so).
 *
 * `needed` is moduleNeeded(layout), which every layout's S9 table now satisfies (the v2 tree is
 * V2_TREE_TYPE everywhere): from plan() the module is never retired while a declaration exists.
 * The retirement half stays the law for a host none of whose declarations needs it (exported with
 * `needed` so its guards are held by tests/provision_selinux_module.test.ts).
 */
export function selinuxModulePlan(
  layout: AgentLayout,
  host: HostState,
  selinux: SelinuxObserved,
  refusals: string[],
  needed: boolean = moduleNeeded(layout),
): SelinuxModulePlan {
  const body = renderSelinuxModule();
  const none: SelinuxModulePlan = { write: null, keep: null, body, tail: [] };
  if (!labelScope(selinux.mode, selinux.storePresent).register) return none;
  const path = selinuxModulePath(layout);
  const facts = host.paths.get(path);
  const text = host.contents.get(path) ?? null;
  const what = `'${path}' (the SELinux policy module source)`;
  const installed = installedModule(selinux.module);
  if (needed) {
    if (installed.kind === 'foreign') {
      refusals.push(`${installed.reason} — the labels of '${layout.instance}' need its type ${V2_TREE_TYPE}, and a module that is not ours is never replaced: ${FOREIGN_MODULE_HINT}`);
    }
    let write: SelinuxModulePlan['write'] = null;
    let keep: PathFacts | null = null;
    if (facts === undefined) write = 'create';
    else if (facts.type !== 'file') refusals.push(`${what} is a ${facts.type}, not a file — move it aside and re-run`);
    else {
      const problem = moduleSourceProblem(what, text);
      if (problem !== null) refusals.push(`${problem} — it is never overwritten: move it aside and re-run`);
      else if (text !== body) write = 'rewrite';
      else keep = facts;
    }
    const tail: Action[] = [];
    if (installed.kind === 'absent' || (installed.kind === 'ours' && !installed.current)) {
      tail.push({ op: 'selinux-module-install', file: path, body, why: installed.kind === 'absent' ? 'absent' : 'outdated' });
    }
    return { write, keep, body, tail };
  }
  // Not needed here: removed only when no declaration on the host needs it (siblings observed).
  if (host.siblings === undefined || host.siblings.some(sibling => moduleNeeded(sibling.layout))) return none;
  let file: string | null = null;
  if (facts !== undefined) {
    const problem = facts.type === 'file' ? moduleSourceProblem(what, text) : `${what} is a ${facts.type}, not a file`;
    if (problem !== null) refusals.push(`${problem} — it is not removed: move it aside or remove it by hand`);
    else file = path;
  }
  if (installed.kind === 'ours') return { ...none, tail: [{ op: 'selinux-module-remove', file }] };
  // Not installed (or not ours, left alone): only our leftover source goes.
  return { ...none, removeSource: file };
}

/** The `-d` lines of the v2 port labels an earlier apply recorded that are still local http_port_t ones (RCZ-049). */
function retiredPortEntries(recorded: readonly number[], selinux: SelinuxObserved): ImportEntry[] {
  const local = new Set(selinux.localPorts.filter(p => p.proto === 'tcp' && p.type === V2_PORT_TYPE).map(p => p.port));
  return recorded.filter(port => local.has(port)).map(port => portEntry(port));
}

/**
 * The SELinux ops (spec S9, §5.9): desired rules vs the local registry. A local rule on one of our
 * specs with another type, or the v2 port typed otherwise by the policy, is refused — unless that
 * type is the one this instance's own `selinux.state` recorded for the spec (ours, from an earlier
 * table: re-typed with a `-d`/`-a` pair in the same import, then relabelled); missing ones
 * are imported (one transaction) with the `-d` lines of rules this instance registered before and
 * no longer needs (a relocation, a port change) — unless a sibling still needs them; then the
 * registration history is rewritten and the targets relabelled.
 */
function selinuxActions(
  layout: AgentLayout,
  host: HostState,
  selinux: SelinuxObserved,
  created: ReadonlySet<string>,
  refusals: string[],
): Action[] {
  const scope = labelScope(selinux.mode, selinux.storePresent);
  if (!scope.register) return [];
  const rfacts = ruleFacts(layout, selinux);
  const rules = selinuxRules(layout, rfacts);
  const local = new Map<string, string>();
  for (const entry of selinux.localFcontext) local.set(entry.spec, entry.type);
  // What this instance registered before (spec S9 lifecycle): a local rule on one of our specs whose
  // type is the one OUR last apply recorded there is ours — re-typed in place when the table now
  // gives that spec another type (the home layout's v2 tree: data_home_t → V2_TREE_TYPE, 2026-10-09).
  const previous = parseSelinuxState(selinux.state);
  const recorded = new Map<string, string>();
  for (const entry of previous?.fcontext ?? []) recorded.set(entry.spec, entry.type);
  const add = [];
  const retype = [];
  for (const r of rules) {
    const theirs = local.get(r.spec);
    if (theirs === undefined) add.push(fcontextEntry(r));
    else if (theirs !== r.type && recorded.get(r.spec) === theirs) {
      // `-d` of the old rule, then `-a` of the new, in the ONE import transaction (measured RHEL 9.8).
      retype.push(fcontextEntry({ fileType: r.fileType, type: theirs, spec: r.spec }));
      add.push(fcontextEntry(r));
    } else if (theirs !== r.type) {
      refusals.push(
        `the local SELinux rule '${r.spec}' types it '${theirs}', not '${r.type}' (S9 row ${r.row}) — an operator rule ` +
          'on one of our specs is never overridden: semanage fcontext -l -C, then remove or correct it',
      );
    }
  }
  // What this instance registered before and no longer needs (spec S9 lifecycle).
  const siblingSpecs = new Set<string>();
  for (const sibling of host.siblings ?? []) {
    for (const r of selinuxRules(sibling.layout, siblingRuleFacts(sibling, rfacts))) siblingSpecs.add(r.spec);
  }
  const desiredSpecs = new Set(rules.map(r => r.spec));
  const del = [...retype];
  for (const entry of previous?.fcontext ?? []) {
    if (desiredSpecs.has(entry.spec) || siblingSpecs.has(entry.spec)) continue;
    if (local.get(entry.spec) !== entry.type) continue; // gone already, or now the operator's
    del.push(fcontextEntry(entry));
  }
  // RCZ-049 (owner ruling 2026-12-16): v2 has no port any more, so none is registered; a v2 port
  // label an earlier apply registered (selinux.state `ports`) is unregistered while still ours.
  del.push(...retiredPortEntries(previous?.ports ?? [], selinux));

  const actions: Action[] = [];
  const { importFile, stateFile } = selinuxPaths(layout);
  const registeredPorts: number[] = [];
  const stateBody = encodeSelinuxState({
    v: 1,
    fcontext: rules.map(r => ({ spec: r.spec, fileType: r.fileType, type: r.type })),
    ports: registeredPorts,
  });
  const lines = refusals.length === 0 ? importLines(add, del) : [];
  if (lines.length > 0 || selinux.state !== stateBody) {
    actions.push({ op: 'selinux-import', file: importFile, lines, statePath: stateFile, stateBody, uid: host.users.get('root') ?? 0, gid: host.groups.get('root') ?? 0 });
  }
  if (!scope.relabel) return actions;
  // Relabel what exists (or this run creates); the H directory and the exact rows never recursively.
  const targets = restoreconTargets(layout, rfacts).filter(t => created.has(t.path) || host.paths.has(t.path));
  const pending = selinux.pending.length > 0;
  const fresh = targets.some(t => created.has(t.path));
  if (targets.length > 0 && (lines.length > 0 || pending || fresh)) actions.push({ op: 'selinux-restorecon', targets });
  return actions;
}

/* ── facts and drift for check (spec §5.9) ────────────────────────────────────────── */

export interface PlanReport {
  /** Informational lines: printed by check and apply, never drift. */
  readonly facts: readonly string[];
  /** What check reports as drift although no action can fix it (the operator must). */
  readonly drift: readonly string[];
}

/** The scratch overrides of `paths` (spec §2.2): production never sets them; check prints any that is set. */
function overrides(layout: AgentLayout): string[] {
  const set: string[] = [];
  const pairs: [string, string, string][] = [
    ['paths.host_base', layout.host.base, DEFAULT_PATHS.hostBase],
    ['paths.nginx_conf_d', layout.host.nginxConfD, DEFAULT_PATHS.nginxConfD],
  ];
  pairs.push(['paths.logrotate_dir', dirname(layout.logrotatePath), DEFAULT_PATHS.logrotateDir]);
  if (layout.site !== null) {
    if (layout.site.v1 !== null) {
      pairs.push(['paths.v1_var_base', dirname(dirname(layout.site.v1.var.root)), DEFAULT_PATHS.v1VarBase]);
    }
    pairs.push(['paths.web_log_base', dirname(layout.site.webLogsDir), webLogBase(layout.web.server, layout.site.family)]);
  }
  for (const [field, value, normal] of pairs) if (value !== normal) set.push(`${field} = ${value}`);
  return set;
}

/**
 * The vhost reference to the web include. "Removed" only when it can have been there: the include
 * existed before this apply. A first apply writes the include, and provision init adds the
 * reference after it (web.vhost) — that is not drift (C8 S2 F4: "the vhost reference was
 * removed" on the very first apply).
 */
function webReferenceReport(layout: AgentLayout, host: HostState, facts: string[], drift: string[]): void {
  const include = join(layout.instanceDir, `web.${layout.web.server}.conf`);
  if (host.webReference === null || host.webReference === undefined) {
    facts.push('the vhost reference to the web include was not checked (the web server dump was not available)');
  } else if (host.webReference === false && host.paths.has(include)) {
    drift.push(`the web server's configuration no longer includes ${include} — the vhost reference was removed (provision init restores it)`);
  } else if (host.webReference === false) {
    facts.push(`the web server's configuration does not include ${include} yet: this apply writes it, and provision init adds the vhost reference after it`);
  }
}

/** Who reaches the v2 socket (Q5): the site's web account and the agent — or, no site, the operator's step. */
function socketGroupFact(layout: AgentLayout): string {
  const { socketGroup: group, webAccount, sockets } = layout.v2;
  if (webAccount !== null) return `v2 socket ${sockets.live}: group ${group} = the web server's account ${webAccount} and the agent`;
  return (
    `v2 socket ${sockets.live}: group ${group} holds the agent only — no site, so the web server that proxies v2 is yours: ` +
    `usermod -aG ${group} <your web server's account>, then reload it`
  );
}

/** Every SIBLING whose map is bound to other folders than it declares: this apply goes on, its own will stop. */
function siblingBindingFacts(host: HostState): string[] {
  return (host.siblings ?? []).flatMap(({ layout }) => {
    const differs = mapManaged(layout) ? bindingMismatch(layout, host) : null;
    if (differs === null) return [];
    return [
      `the host map is bound for '${layout.instance}' to ${differs.served}: its bound folder goes on being served, and its own ` +
        `'provision apply' stops until its declaration names it (${differs.declare === '' ? differs.keys : differs.declare} in "media")`,
    ];
  });
}

/** One refusal of root's last render: what an operator can put right is drift, the rest a fact. */
function mapRefusalReport(refusal: HostMapRefusal, facts: string[], drift: string[]): void {
  const line = `the host map renderer refused '${refusal.instance}': ${refusal.reason}`;
  if (refusal.reason === 'map_contribution_newer') {
    // RCY-258: it holds THAT instance only (its previous entry is kept, every sibling renders).
    drift.push(`${line} — run 'provision apply' for instance '${refusal.instance}' (it upgrades the renderer); its previous map entry is kept`);
  } else if (refusal.reason === 'map_envelope_undeclared') {
    drift.push(
      `${line} — its work system serves media under other folders than its declaration names: set media.url_dir and media.image_folder ` +
        `there and run 'provision apply' for '${refusal.instance}'; its previous map entry is kept`,
    );
  } else facts.push(line);
}

export function planReport(layout: AgentLayout, host: HostState): PlanReport {
  const facts: string[] = [];
  const drift: string[] = [];
  facts.push(`ProtectHome=${layout.protectHome} on the agent unit (host-wide: ${layout.protectHome === 'read-only' ? 'a declaration on this host lives under a home tree' : 'no declaration lives under a home tree'})`);
  for (const line of overrides(layout)) facts.push(`scratch override set: ${line} (production declarations never set it)`);
  facts.push(socketGroupFact(layout));
  const moved = v2MoveFact(layout, host.v2Move, host.units.get(layout.v2.unit)?.active === true);
  if (moved !== null) facts.push(moved);
  if (mapManaged(layout) && host.hostMap !== undefined) {
    const result = parseHostMapResult(host.hostMap.result);
    facts.push(
      `host map: ${host.hostMap.live ? 'the live map exists' : 'no live map yet (nothing pushed: the variables are undefined)'}` +
        (result === null ? '; the renderer has not run' : `; last render ${result.outcome}, ${result.contributions.length} contribution(s), ${result.invalid} invalid`),
    );
    const installed = parseRendererVersion(host.renderer?.installed ?? null);
    if (installed !== null) {
      facts.push(
        `host map renderer: grammar ${installed.grammar}, revision ${installed.revision ?? 0}, digest ${installed.digest.slice(0, 12)}, installed by '${installed.from}'`,
      );
      const own = host.renderer?.ownDigest ?? null;
      const decision = own === null ? null : rendererInstallDecision(installed, { grammar: MAP_GRAMMAR, revision: MAP_RENDERER_REVISION, digest: own });
      if (decision?.why === 'mismatch') {
        drift.push(
          `root's host map renderer copy (${layout.host.mapRendererDir}, revision ${MAP_RENDERER_REVISION}, installed by ` +
            `'${installed.from}') holds other bytes than this agent's revision ${MAP_RENDERER_REVISION} (digest ` +
            `${installed.digest.slice(0, 12)}, this agent ${own?.slice(0, 12)}): one of the two trees was modified, so apply ` +
            `does not replace it — reinstall the modified agent, or remove ${layout.host.mapRendererDir} (the link; the version it names goes with the next apply) to let the next apply install this agent's copy`,
        );
      }
    }
    for (const refusal of result?.refused ?? []) mapRefusalReport(refusal, facts, drift);
    facts.push(...siblingBindingFacts(host));
  }
  if (mapManaged(layout) && host.renderer === undefined) {
    facts.push('the host map renderer copy was not checked: its install state was not observed');
  }
  if (mapManaged(layout) && host.siblings === undefined) {
    facts.push('identities.json and the contribution sweep were not planned: the sibling declarations were not observed');
  }
  // fapolicyd: what lets the instance's code run, named (a rule file by directory: no trust entry).
  if (layout.fapolicyd !== null) {
    facts.push(`fapolicyd: ${layout.fapolicyd.rules} lets the Bun under ${dirname(layout.bunBin)} run and open the agent's code and the releases, by directory (nothing is added to the trust database)`);
  }
  if (layout.site !== null) webReferenceReport(layout, host, facts, drift);
  const selinux = host.selinux;
  if (selinux !== undefined) {
    const scope = labelScope(selinux.mode, selinux.storePresent);
    if (selinux.mode === 'disabled' && scope.register) facts.push('SELinux disabled: rules registered for a later enable; nothing relabelled');
    else if (!scope.register) facts.push(`SELinux ${selinux.mode}: no labels managed`);
    else {
      facts.push(`SELinux ${selinux.mode}: labels managed (S9)`);
      if (selinux.pending.length > 0) {
        drift.push(`${selinux.pending.length} path(s) carry another label than their rule: ${selinux.pending.slice(0, 3).map(p => `${p.path} (${p.from} → ${p.to})`).join(', ')}`);
      }
      const connect = selinux.booleans.httpd_can_network_connect === true;
      facts.push(
        `SELinux booleans: httpd_graceful_shutdown=${String(selinux.booleans.httpd_graceful_shutdown ?? false)} ` +
          `httpd_can_network_relay=${String(selinux.booleans.httpd_can_network_relay ?? false)} ` +
          `httpd_can_network_connect=${String(connect)}`,
      );
      // No drift on these booleans any more (RCZ-049): httpd reaches v2 on its unix socket, which the
      // network booleans do not govern. What httpd needs there is the module's socket-dir file context
      // and its connectto rule (owner ruling Q6 2026-12-17, selinux_module.ts).
      if (isHomeLayout(layout)) {
        const rfacts = ruleFacts(layout, selinux);
        if (rfacts.homeTraverseByBoolean) facts.push('the site home is traversable through httpd_enable_homedirs (no exact rule)');
      }
      const module = installedModule(selinux.module);
      if (moduleNeeded(layout)) {
        facts.push(
          `SELinux policy module ${SELINUX_MODULE_NAME} (type ${V2_TREE_TYPE}, the v2 tree): ` +
            (module.kind === 'absent' ? 'not installed yet' : module.kind === 'foreign' ? `NOT OURS — ${module.reason}` : module.current ? 'installed, current' : 'installed, an older version'),
        );
      } else if (module.kind !== 'absent' && host.siblings === undefined) {
        facts.push(`SELinux policy module ${SELINUX_MODULE_NAME} left installed: the sibling declarations were not observed (one may need it)`);
      }
      if (layout.media.root !== null && layout.media.mode === 'shared' && !ruleFacts(layout, selinux).sharedMediaAccepted) {
        facts.push(`the shared media root ${layout.media.root} is not labelled by the provisioner: the declaration has no media.selinux_label (provision init's selinux.media_access=act writes it)`);
      }
    }
  }
  return { facts, drift };
}

/* ── coherence (a programming-error backstop, not a refusal) ──────────────────────── */

export function assertPlanIsCoherent(actions: readonly Action[], host: HostState): void {
  const madeDirs = new Set<string>();
  const touched = new Set<string>();
  const sealed = new Set<string>();
  let tailStarted = false;
  let reloaded = false;
  for (let index = 0; index < actions.length; index += 1) {
    const action = actions[index] as Action;
    if (FS_OPS.has(action.op)) {
      if (tailStarted) throw new Error(`plan: '${describe(action)}' comes after a service action`);
    } else {
      tailStarted = true;
    }
    switch (action.op) {
      case 'mkdir':
      case 'write': {
        const parent = dirname(action.path);
        if (!madeDirs.has(parent) && host.paths.get(parent)?.type !== 'dir') {
          throw new Error(`plan: '${describe(action)}' has no parent directory`);
        }
        if (touched.has(action.path)) throw new Error(`plan: '${action.path}' is created or written twice`);
        touched.add(action.path);
        if (sealed.has(action.path)) throw new Error(`plan: '${action.path}' is written after it was made append-only`);
        if (action.op === 'mkdir') madeDirs.add(action.path);
        if (action.op === 'write' && action.label === 'credential') {
          if (action.disposition !== 'create' || action.content.source !== 'random') {
            throw new Error('plan: a credential is only ever minted, never rewritten');
          }
        }
        if (action.op === 'write' && action.label === 'audit_log') {
          if (action.disposition !== 'create' || action.content.source !== 'literal' || action.content.body !== '') {
            throw new Error('plan: the audit log is only ever created empty, never rewritten');
          }
        }
        if (action.op === 'write' && action.label === 'host_lock') {
          if (action.disposition !== 'create' || action.content.source !== 'literal' || action.content.body !== '') {
            throw new Error('plan: a host lock file is only ever created empty, never rewritten');
          }
        }
        if (action.op === 'write' && (action.validate === 'web' || action.validate === 'fpm') && action.lock === undefined) {
          throw new Error(`plan: '${describe(action)}' is validated by its server's configtest outside the host web lock`);
        }
        break;
      }
      case 'runtime-install':
        if (!madeDirs.has(action.root) && host.paths.get(action.root)?.type !== 'dir') {
          throw new Error(`plan: '${describe(action)}' has no directory to install beside`);
        }
        break;
      case 'chown':
      case 'chmod':
        if (sealed.has(action.path)) throw new Error(`plan: '${describe(action)}' comes after the file was made append-only`);
        break;
      case 'append-only':
        if (!touched.has(action.path) && host.paths.get(action.path)?.type !== 'file') {
          throw new Error(`plan: '${describe(action)}' names no file`);
        }
        sealed.add(action.path);
        break;
      case 'web-reload': {
        const previous = actions[index - 1];
        if (!previous || previous.op !== 'web-configtest') {
          throw new Error('plan: a web-reload must immediately follow a web-configtest');
        }
        break;
      }
      case 'fpm-reload': {
        const previous = actions[index - 1];
        if (!previous || previous.op !== 'fpm-configtest') {
          throw new Error('plan: an fpm-reload must immediately follow an fpm-configtest');
        }
        break;
      }
      case 'v2-env-move':
        // Two hands on one file would lose one of them: init writes the environment only where none is.
        if (touched.has(action.path)) throw new Error(`plan: '${action.path}' is created or written twice`);
        touched.add(action.path);
        break;
      case 'daemon-reload':
        if (reloaded) throw new Error('plan: daemon-reload twice');
        reloaded = true;
        break;
      default:
        break;
    }
  }
  const daemonReload = actions.findIndex(action => action.op === 'daemon-reload');
  if (daemonReload !== -1) {
    const early = actions.findIndex(
      action => action.op === 'enable' || action.op === 'start' || action.op === 'restart',
    );
    if (early !== -1 && early < daemonReload) throw new Error('plan: a unit action precedes daemon-reload');
  }
  // SELinux (spec §5.9): the relabel follows the import, and both precede every configtest.
  const importAt = actions.findIndex(action => action.op === 'selinux-import');
  const relabelAt = actions.findIndex(action => action.op === 'selinux-restorecon');
  const firstConfigtest = actions.findIndex(action => action.op === 'web-configtest' || action.op === 'fpm-configtest');
  if (importAt !== -1 && relabelAt !== -1 && relabelAt < importAt) throw new Error('plan: restorecon precedes the SELinux import');
  // The policy module (selinux_module.ts): installed before the import and the relabel that name its
  // type and before any unit starts on those labels; removed only after the import unregistered its rules.
  const moduleInstallAt = actions.findIndex(action => action.op === 'selinux-module-install');
  const moduleRemoveAt = actions.findIndex(action => action.op === 'selinux-module-remove');
  if (moduleInstallAt !== -1 && moduleRemoveAt !== -1) throw new Error('plan: the SELinux policy module is both installed and removed');
  if (moduleInstallAt !== -1) {
    const later = actions.findIndex(
      action => action.op === 'selinux-import' || action.op === 'selinux-restorecon' || action.op === 'enable' || action.op === 'start' || action.op === 'restart',
    );
    if (later !== -1 && later < moduleInstallAt) throw new Error('plan: the SELinux policy module is installed after an op that needs its type');
  }
  if (moduleRemoveAt !== -1 && importAt !== -1 && moduleRemoveAt < importAt) throw new Error('plan: the SELinux policy module is removed before the import that unregisters its rules');
  if (firstConfigtest !== -1) {
    for (const at of [importAt, relabelAt, moduleInstallAt, moduleRemoveAt]) {
      if (at !== -1 && at > firstConfigtest) throw new Error('plan: an SELinux op comes after a configtest');
    }
  }
}

/* ── the one voice ────────────────────────────────────────────────────────────────── */

function octal(mode: number): string {
  return `0${mode.toString(8)}`;
}

/** One line per action. Never a byte of content: a credential shows as "random bytes". */
export function describe(action: Action): string {
  switch (action.op) {
    case 'mkdir':
      return `mkdir ${action.path} (${action.owner}:${action.group} ${octal(action.mode)})${action.via ? ' via a temporary name' : ''}`;
    case 'write': {
      const random = action.content.source === 'random' ? ` — ${action.content.bytes} random bytes, never shown` : '';
      return `write ${action.path} [${action.label}] ${action.disposition}${random} (${action.owner}:${action.group} ${octal(action.mode)})`;
    }
    case 'chown':
      return `chown ${action.owner}:${action.group} ${action.path}`;
    case 'chmod':
      return `chmod ${octal(action.mode)} ${action.path}`;
    case 'append-only':
      return `chattr +a ${action.path} (append-only audit trail)`;
    case 'remove':
      return `remove ${action.path} (${action.why})${action.validator ? ` — then ${action.validator.bin} -t; restored if it fails` : ''}`;
    case 'map-unbind':
      return `clear the bound map envelope of ${action.instances.join(', ')} in ${action.path} (${action.why})`;
    case 'remove-leftover':
      return `remove ${action.path} (${action.why})`;
    case 'remove-tree':
      return `remove ${action.resume ? `the rest of ${action.temp}` : `${action.path} (retired; via ${action.temp}, root 0700, rm -rf --one-file-system)`}`;
    case 'v2-env-move':
    case 'v2-release-move':
    case 'v2-current-move':
    case 'v2-tree-retire':
      return describeV2Move(action);
    case 'provision-record':
      return `record what is provisioned in ${action.path}`;
    case 'runtime-install':
      return `install ${action.label} into ${action.dir} (${action.why}: ${action.files.length} files + bun from ${action.sourceDir}${runtimeInstallClears(action)}), then point ${action.link} at it`;
    case 'daemon-reload':
      return 'systemctl daemon-reload';
    case 'selinux-import':
      return action.lines.length > 0
        ? `semanage import (${action.lines.length} rule line(s)): ${action.lines.join(' ; ')}`
        : `record the registered SELinux rules in ${action.statePath}`;
    case 'selinux-module-install':
      return `semodule -X 400 -i ${action.file} (the SELinux policy module ${SELINUX_MODULE_NAME}: ${action.why === 'absent' ? 'not installed' : 'an older version is installed'})`;
    case 'selinux-module-remove':
      return `semodule -X 400 -r ${SELINUX_MODULE_NAME} (no declaration on this host needs it)${action.file === null ? '' : `, then remove ${action.file}`}`;
    case 'selinux-restorecon':
      return `restorecon -v ${action.targets.map(t => `${t.recursive ? '-R ' : ''}${t.path}`).join(' ')}`;
    case 'fapolicyd-rules-load':
      return `fagenrules --load (fapolicyd reads ${action.path})`;
    case 'fapolicyd-update':
      return `fapolicyd-cli --update (fapolicyd forgets the retired ${action.path})`;
    case 'fpm-configtest':
      return `${action.bin} -t (php-fpm configtest)`;
    case 'fpm-reload':
      return `systemctl reload ${action.unit}`;
    case 'web-configtest':
      return `${action.bin} -t (${action.server} configtest)`;
    case 'web-reload':
      return `systemctl reload ${action.unit}`;
    case 'enable':
    case 'start':
    case 'restart':
      return `systemctl ${action.op} ${action.unit}`;
    case 'scratch-clear':
      return `systemctl stop ${action.unit}, then reset-failed (a legacy v2 scratch port instance, no slot: the agent may not stop it)`;
    case 'group-create':
      return `groupadd --system ${action.group} (the v2 socket's group: the web server's account and the agent connect through it)`;
    case 'group-join':
      return `usermod -aG ${action.group} ${action.user} (the web server's account reaches the v2 socket; its reload follows)`;
    default: {
      const unreachable: never = action;
      throw new Error(`plan: unknown action ${JSON.stringify(unreachable)}`);
    }
  }
}
