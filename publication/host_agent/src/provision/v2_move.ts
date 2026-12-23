/**
 * THE API v2 TREE MOVES OUT OF THE STATE ROOT (owner decision 2026-12-23, item 15). A host provisioned
 * by v7.0.0-beta.10 or earlier keeps v2's releases and its `v2.env` under
 * `<state_root>/publication_api/v2`, which the home layout puts in the site's home. `provision apply`
 * carries them to layout.ts `apis.v2` (code: `<host_base>/api_v2/<instance>`; environment:
 * `<config_base>/<instance>/v2.env`). This module is the PLAN of that move: pure and zero-dep; the
 * doors that touch the disk are v2_move_io.ts.
 *
 * COPY FIRST, SWITCH, REMOVE LAST. The order is the safety:
 *   1. `v2-env-move`      the environment, byte for byte (never decoded, never shown);
 *   2. `v2-release-move`  every whole release, made complete under a temporary name, then renamed;
 *   3. `v2-current-move`  the link, once what it names is there;
 *   — then the unit files that name the new places, daemon-reload, the restarts —
 *   4. `v2-tree-retire`   the old tree, only after v2 is seen running from the new one.
 * Stopped at any point, the loaded units still name the old tree, which is whole until step 4, or the
 * new one, which is whole since step 3. Run again, what is already carried is not planned again.
 *
 * NOTHING IS REMOVED THAT IS NOT IN THE NEW PLACE. Step 4 observes again, at its own moment, and
 * refuses when a release, the environment or a file it does not know would be lost.
 *
 * THE LATEST SWITCH WINS (RDA-784, RDA-799). The old agent accepts pushes and rollbacks into the old tree
 * until its restart, and that may be a later apply. Every switch makes a new `current` link, so the link's
 * own time is the time of the switch; step 3 gives the new link the time of the one it carries. While the
 * new link is older than the old one, the old tree is the truth: its release is carried, `current` follows
 * and v2 is restarted. Once the new agent runs, nothing moves the old link again: a later push or rollback
 * is never undone by a tree left over, and a release that agent pruned is not carried back.
 */
import { basename, dirname, join } from 'node:path';
import { PROVISION_TEMP_SUFFIX } from './agent_runtime';
import { RETIRED_SUFFIX } from './exec_contract';
import type { AgentLayout } from './layout';
import { V2_ENV_FILE_NAME } from './layout';

type EntryKind = 'file' | 'dir' | 'symlink' | 'other';

/** releases/store.ts RELEASE_ID (tests/provision_apply.test.ts holds the two equal). */
export const MOVED_RELEASE_ID = /^\d+(\.\d+){1,3}_[0-9a-f]{7}(-unreleased)?$/;
/** releases/store.ts BUNDLE_SHA_FILE: written last, so a release that has it is whole. */
export const RELEASE_RECORD = '.bundle_sha256';
/** releases/promotion.ts: present while the agent is switching releases. */
export const PROMOTION_RECORD = '.promoting.json';
/** What an agent itself puts in the old tree's root (`current` and `scratch` sat there in beta.10). */
const OWN_ROOT_NAMES = new Set(['releases', 'shared', 'staging', 'links', 'current', 'scratch', 'scratch.next']);
const OWN_TEMP_LINK = /^\.(current|scratch)\..+\.tmp$/;

export interface V2MovePaths {
  /** `<state_root>/publication_api/v2`. */
  readonly oldRoot: string;
  readonly newRoot: string;
  readonly newReleases: string;
  readonly newCurrent: string;
  readonly newEnv: string;
}

export function v2MovePaths(layout: AgentLayout): V2MovePaths {
  const { root, releases, current, shared } = layout.state.apis.v2;
  return { oldRoot: join(layout.state.publicationApi, 'v2'), newRoot: root, newReleases: releases, newCurrent: current, newEnv: join(shared, V2_ENV_FILE_NAME) };
}

/** The disk as the observation reads it: never through a link. */
export interface V2MoveReader {
  lstat(path: string): EntryKind | null;
  readlink(path: string): string | null;
  /** Null: it cannot be listed. */
  list(dir: string): readonly string[] | null;
  /** Null: absent, not a regular file, unreadable. */
  bytes(path: string): Uint8Array | null;
  /** The entry's own time (a link's, never what it names), whole milliseconds; null: absent. */
  mtime(path: string): number | null;
}

export interface V2MoveObserved {
  readonly oldRoot: EntryKind | null;
  /** The old tree under its retired name: a removal cut short. */
  readonly retired: boolean;
  /** Whole releases of the old tree (and the one `current` names) still to carry: the new tree lacks them, and not because its agent pruned them. */
  readonly missing: readonly string[];
  readonly oldCurrent: string | null;
  /** When the old tree's agent switched to `oldCurrent`. */
  readonly oldSwitchedAt: number;
  readonly newCurrent: boolean;
  /** The old agent switched after its `current` was carried: the new one names a release that is no longer the one served. */
  readonly behind: boolean;
  readonly env: 'none' | 'to_carry' | 'same' | 'differs' | 'unreadable';
  /** The agent was switching releases at that moment. */
  readonly promoting: boolean;
  /** Entries of the old tree nothing of ours put there, or that cannot be read: it is then kept. */
  readonly strangers: readonly string[];
  /** Copies cut short in the new tree. */
  readonly leftovers: readonly string[];
}

/** Where a release is made before it has its name: in the new root, which only root writes. */
export function moveTemp(paths: V2MovePaths, id: string): string {
  return join(paths.newRoot, `.${id}${PROVISION_TEMP_SUFFIX}`);
}

function observeEnv(paths: V2MovePaths, reader: V2MoveReader): V2MoveObserved['env'] {
  const old = join(paths.oldRoot, 'shared', V2_ENV_FILE_NAME);
  if (reader.lstat(old) === null) return 'none';
  const from = reader.bytes(old);
  if (from === null) return 'unreadable';
  if (reader.lstat(paths.newEnv) === null) return 'to_carry';
  const to = reader.bytes(paths.newEnv);
  return to !== null && Buffer.from(from).equals(Buffer.from(to)) ? 'same' : 'differs';
}

/** The release the old tree serves: `links/current`, or beta.10's `current`. `problem`: a link that names none. */
function observeOldCurrent(paths: V2MovePaths, reader: V2MoveReader): { readonly id: string | null; readonly at: number; readonly problem: string | null } {
  const link = [join(paths.oldRoot, 'links', 'current'), join(paths.oldRoot, 'current')].find(path => reader.lstat(path) !== null);
  if (link === undefined) return { id: null, at: 0, problem: null };
  const at = reader.mtime(link) ?? 0; // before the name: a switch in between leaves the older time, and is seen again
  const id = /^(?:\.\.\/)?releases\/([^/]+)$/.exec(reader.readlink(link) ?? '')?.[1] ?? '';
  const named = MOVED_RELEASE_ID.test(id) && reader.lstat(join(paths.oldRoot, 'releases', id)) === 'dir';
  return named ? { id, at, problem: null } : { id: null, at, problem: `${link} (it names no release)` };
}

function strangersOf(paths: V2MovePaths, reader: V2MoveReader): string[] {
  const root = reader.list(paths.oldRoot);
  const shared = join(paths.oldRoot, 'shared');
  const inShared = reader.lstat(shared) === null ? [] : reader.list(shared);
  if (root === null || inShared === null) return [`${root === null ? paths.oldRoot : shared} (it cannot be listed)`];
  return [
    ...root.filter(name => !OWN_ROOT_NAMES.has(name) && !OWN_TEMP_LINK.test(name)).map(name => join(paths.oldRoot, name)),
    ...inShared.filter(name => name !== V2_ENV_FILE_NAME).map(name => join(shared, name)),
  ];
}

const NOTHING_OLD = { missing: [], oldCurrent: null, oldSwitchedAt: 0, behind: false, env: 'none', promoting: false, strangers: [] } as const;

function observeOldTree(paths: V2MovePaths, reader: V2MoveReader): Omit<V2MoveObserved, 'oldRoot' | 'retired' | 'newCurrent' | 'leftovers'> {
  const releases = join(paths.oldRoot, 'releases');
  const names = reader.lstat(releases) === null ? [] : reader.list(releases);
  const current = observeOldCurrent(paths, reader);
  const whole = (names ?? []).filter(
    id => MOVED_RELEASE_ID.test(id) && reader.lstat(join(releases, id)) === 'dir' && (id === current.id || reader.lstat(join(releases, id, RELEASE_RECORD)) === 'file'),
  );
  const carriedAt = reader.mtime(paths.newCurrent);
  const behind = carriedAt !== null && current.id !== null && current.at > carriedAt;
  // Older than the switch the new place knows = carried before it: absent there, its agent pruned it.
  const owed = (id: string): boolean => carriedAt === null || (behind && id === current.id) || (reader.mtime(join(releases, id)) ?? 0) > carriedAt;
  return {
    missing: whole.filter(id => reader.lstat(join(paths.newReleases, id)) === null && owed(id)).sort(),
    oldCurrent: current.id,
    oldSwitchedAt: current.at,
    behind,
    env: observeEnv(paths, reader),
    promoting: reader.lstat(join(paths.oldRoot, 'links', PROMOTION_RECORD)) !== null,
    strangers: [...strangersOf(paths, reader), ...(current.problem === null ? [] : [current.problem]), ...(names === null ? [`${releases} (it cannot be listed)`] : [])],
  };
}

export function observeV2Move(paths: V2MovePaths, reader: V2MoveReader): V2MoveObserved {
  const oldRoot = reader.lstat(paths.oldRoot);
  const leftovers = (reader.list(paths.newRoot) ?? []).filter(name => name.endsWith(PROVISION_TEMP_SUFFIX)).map(name => join(paths.newRoot, name));
  return {
    oldRoot,
    retired: reader.lstat(`${paths.oldRoot}${RETIRED_SUFFIX}`) === 'dir',
    newCurrent: reader.lstat(paths.newCurrent) !== null,
    leftovers,
    ...(oldRoot === 'dir' ? observeOldTree(paths, reader) : NOTHING_OLD),
  };
}

/** Why the old tree may not be removed now, or null. One rule for the plan and for the removal itself. */
export function keepReason(observed: V2MoveObserved): string | null {
  if (observed.strangers.length > 0) return `it holds what the agent did not put there: ${observed.strangers.join(', ')} — move that away`;
  if (observed.promoting) return 'the agent is switching releases in it';
  if (observed.missing.length > 0) return `release ${observed.missing.join(', ')} is not in the new place yet`;
  if (observed.behind) return `the agent switched API v2 to release ${observed.oldCurrent} in it after this move read which one was served`;
  if (observed.env !== 'none' && observed.env !== 'same') return 'its v2.env is not the one in the new place';
  return null;
}

/* ── the actions ──────────────────────────────────────────────────────────────────── */

interface Ids {
  readonly uid: number;
  readonly gid: number;
}
export interface V2EnvMoveAction extends Ids {
  readonly op: 'v2-env-move';
  readonly from: string;
  readonly path: string;
  readonly mode: number;
}
/** `uid`/`gid`: the agent's — the releases are its to install and prune, as before. */
export interface V2ReleaseMoveAction extends Ids {
  readonly op: 'v2-release-move';
  readonly id: string;
  readonly from: string;
  readonly path: string;
  readonly temp: string;
}
export interface V2CurrentMoveAction extends Ids {
  readonly op: 'v2-current-move';
  readonly id: string;
  readonly path: string;
  readonly temp: string;
  /** The new link gets this time: the switch it carries (THE LATEST SWITCH WINS). */
  readonly switchedAt: number;
  /** A link carried before stands there and is older. */
  readonly replaces: boolean;
  readonly paths: V2MovePaths;
}
export interface V2TreeRetireAction extends Ids {
  readonly op: 'v2-tree-retire';
  readonly path: string;
  readonly temp: string;
  readonly paths: V2MovePaths;
  /** The v2 unit that must be seen running first, or null: nothing was ever served. */
  readonly unit: string | null;
}
export type V2MoveAction = V2EnvMoveAction | V2ReleaseMoveAction | V2CurrentMoveAction | V2TreeRetireAction;

export function describeV2Move(action: V2MoveAction): string {
  switch (action.op) {
    case 'v2-env-move':
      return `copy ${action.from} to ${action.path}, byte for byte, never shown (root 0${action.mode.toString(8)})`;
    case 'v2-release-move':
      return `copy the API v2 release ${action.id} to ${action.path}`;
    case 'v2-current-move':
      return `point ${action.path} at release ${action.id}, the one served now`;
    case 'v2-tree-retire':
      return `remove ${action.path} (API v2 moved out of the state root)${action.unit === null ? '' : ` once ${action.unit} is seen running from the new place`}`;
  }
}

export interface V2MoveIds {
  readonly rootUid: number;
  readonly rootGid: number;
  readonly agentUid: number;
  readonly agentGid: number;
  readonly envMode: number;
}
export interface V2MovePlan {
  readonly refusals: readonly string[];
  readonly fs: readonly (V2EnvMoveAction | V2ReleaseMoveAction | V2CurrentMoveAction)[];
  readonly retire: V2TreeRetireAction | null;
  /** A removal cut short, to finish. */
  readonly resume: boolean;
  /** Copies cut short that no copy of this run replaces. */
  readonly leftovers: readonly string[];
}

const NOTHING: V2MovePlan = { refusals: [], fs: [], retire: null, resume: false, leftovers: [] };

function moveRefusals(paths: V2MovePaths, observed: V2MoveObserved, agentUnit: string): string[] {
  const oldEnv = join(paths.oldRoot, 'shared', V2_ENV_FILE_NAME);
  if (observed.promoting) {
    return [`the agent is switching API v2 releases (${join(paths.oldRoot, 'links', PROMOTION_RECORD)}) — wait for the push to end, then re-run; if the agent is stopped, start it (systemctl start ${agentUnit}): it finishes the switch`];
  }
  if (observed.env === 'unreadable') return [`'${oldEnv}' is not a regular file root can read — API v2's environment cannot be carried to '${paths.newEnv}'`];
  if (observed.env === 'differs') {
    return [
      `API v2 has two different environment files: '${oldEnv}' (the old place) and '${paths.newEnv}' (the one its unit reads from now on) — ` +
        `neither is overwritten: compare them as root, keep the right content in '${paths.newEnv}', remove '${oldEnv}', then re-run`,
    ];
  }
  return [];
}

/** Whether v2 must be seen running before the old tree goes, and whether it is. */
function serving(observed: V2MoveObserved, active: boolean): 'never' | 'running' | 'stopped' {
  if (observed.oldCurrent === null && !observed.newCurrent) return 'never';
  return active ? 'running' : 'stopped';
}

function carries(paths: V2MovePaths, observed: V2MoveObserved, ids: V2MoveIds): V2MovePlan['fs'] {
  const agent = { uid: ids.agentUid, gid: ids.agentGid };
  const fs: (V2EnvMoveAction | V2ReleaseMoveAction | V2CurrentMoveAction)[] = [];
  if (observed.env === 'to_carry') {
    fs.push({ op: 'v2-env-move', from: join(paths.oldRoot, 'shared', V2_ENV_FILE_NAME), path: paths.newEnv, mode: ids.envMode, uid: ids.rootUid, gid: ids.rootGid });
  }
  for (const id of observed.missing) {
    fs.push({ op: 'v2-release-move', id, from: join(paths.oldRoot, 'releases', id), path: join(paths.newReleases, id), temp: moveTemp(paths, id), ...agent });
  }
  if (observed.oldCurrent !== null && (!observed.newCurrent || observed.behind)) {
    const temp = join(paths.newRoot, `.${basename(paths.newCurrent)}${PROVISION_TEMP_SUFFIX}`);
    fs.push({ op: 'v2-current-move', id: observed.oldCurrent, path: paths.newCurrent, temp, switchedAt: observed.oldSwitchedAt, replaces: observed.newCurrent, paths, ...agent });
  }
  return fs;
}

/** The old tree's removal, or null: it holds something of somebody's, or v2 cannot be seen running. */
function retireOf(layout: AgentLayout, paths: V2MovePaths, observed: V2MoveObserved, state: ReturnType<typeof serving>, ids: V2MoveIds): V2TreeRetireAction | null {
  if (observed.strangers.length > 0 || state === 'stopped') return null;
  const unit = state === 'running' ? layout.v2.unit : null;
  return { op: 'v2-tree-retire', path: paths.oldRoot, temp: `${paths.oldRoot}${RETIRED_SUFFIX}`, paths, unit, uid: ids.rootUid, gid: ids.rootGid };
}

/** What this apply does about an old tree; nothing on a host that never had one, or has none left. */
export function planV2Move(layout: AgentLayout, observed: V2MoveObserved | undefined, active: boolean, ids: V2MoveIds): V2MovePlan {
  if (observed === undefined) return NOTHING;
  const paths = v2MovePaths(layout);
  const resume = observed.retired;
  if (observed.oldRoot === null) return { ...NOTHING, resume, leftovers: observed.leftovers };
  if (observed.oldRoot !== 'dir') return { ...NOTHING, refusals: [`'${paths.oldRoot}' (API v2's old place) is a ${observed.oldRoot}, not a directory — move it aside and re-run`] };
  const refusals = moveRefusals(paths, observed, layout.agentUnitName);
  if (refusals.length > 0) return { ...NOTHING, refusals };
  const fs = carries(paths, observed, ids);
  const replaced = new Set(fs.flatMap(action => ('temp' in action ? [action.temp] : [])));
  return {
    refusals,
    fs,
    retire: retireOf(layout, paths, observed, serving(observed, active), ids),
    resume,
    leftovers: observed.leftovers.filter(path => !replaced.has(path)),
  };
}

/** Why an old tree stays after this apply, in the operator's words; null when none does. */
export function v2MoveFact(layout: AgentLayout, observed: V2MoveObserved | undefined, active: boolean): string | null {
  if (observed?.oldRoot !== 'dir') return null;
  const { oldRoot, newRoot, newEnv } = v2MovePaths(layout);
  const places = `API v2 runs from ${newRoot} with ${newEnv}`;
  if (observed.strangers.length > 0) return `${places}; the old ${oldRoot} is kept — it holds what the agent did not put there: ${observed.strangers.join(', ')}. Move that away and apply again`;
  if (serving(observed, active) === 'stopped') return `${places}; the old ${oldRoot} is kept while ${layout.v2.unit} is not running. Start it and apply again`;
  return `${places}; the old ${oldRoot} (${dirname(oldRoot)}) is removed by apply once the new place serves`;
}
