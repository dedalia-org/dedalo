/**
 * ROOT'S HOST-MAP RENDERER COPY (spec §13.5) — what `provision apply` installs into
 * HOST_MAP_RENDERER_DIR (a version directory `<digest>/` switched in through `current`, beside
 * `identities.json` — agent_runtime.ts ROOT COPIES SWITCHED WHOLE), and the rule that decides whether
 * it installs.
 *
 * ONE CODE VERSION RENDERS THE HOST MAP, and it is root's: a copy of the zero-dependency closure
 * of src/rules/host_map_main.ts (MAP_RENDERER_FILES, package-relative), plus the instance's
 * verified Bun binary as `<dir>/bun`, an empty `<dir>/empty.bunfig.toml` and a `VERSION` record
 * (`<dir>` = `current/`), and `identities.json` beside `current` (rewritten on every apply). The unit `dedalo-pubhost-map.service`
 * (render/host_map_unit.ts) runs it with no argument and no environment. The copy is root-owned
 * (`u=rwX,go=rX`), so an agent can start it (its polkit pair) but never change what runs.
 *
 * NEVER DOWNGRADED (rendererInstallDecision, RCY-267): several instances on one host may run
 * different agent versions. A copy is ordered by (grammar, revision): MAP_GRAMMAR, then
 * MAP_RENDERER_REVISION — a monotonic number raised with EVERY change of the closure's bytes,
 * each revision's digest pinned in MAP_RENDERER_HISTORY (tests/provision_host_map_renderer.test.ts
 * holds the last entry equal to the computed digest — a closure edit without a new entry is red —
 * and every COMMITTED history (git log of this file) a prefix of today's — an entry rewritten in
 * place instead of appended is red).
 * An apply installs when nothing is installed or its (grammar, revision) is newer; an OLDER one
 * keeps the installed copy (an older instance's apply neither drops a newer instance's
 * contributions nor reverts a renderer fix); the SAME (grammar, revision) with other bytes is never
 * installed over — one of the two trees was modified, so no apply flips the host-wide renderer to
 * its own bytes: plan reports it as drift. A copy whose VERSION has no revision (written before
 * RCY-267) is revision 0. Residual: an agent older than RCY-267 decides by grammar and digest only,
 * so ITS apply still replaces a same-grammar copy — upgrade every instance on a host together. The
 * same holds for an agent older than revision 7 (the copy switched whole): it reads no flat
 * VERSION, judges the renderer absent and installs a flat copy back.
 *
 * PURE, ZERO-DEPENDENCY: node: builtins and the zero-dep src/rules/directives.ts (MAP_GRAMMAR) and
 * src/rules/host_map.ts (IDENTITIES_FILE).
 */
import { createHash } from 'node:crypto';
import { envelopeProblem, MAP_GRAMMAR } from '../rules/directives';
import type { HostMapIdentities, HostMapIdentity } from '../rules/host_map';

export { MAP_GRAMMAR };

/**
 * The renderer's closure, package-relative, sorted: every file src/rules/host_map_main.ts reaches
 * through value imports. tests/provision_host_map_renderer.test.ts computes the closure from the
 * sources and holds it EQUAL to this list (and src/config.ts and every package import outside it).
 */
export const MAP_RENDERER_FILES: readonly string[] = Object.freeze([
  'src/errors.ts',
  'src/exec.ts',
  'src/instance/roots.ts',
  'src/media/web_access.ts',
  'src/provision/exec_contract.ts',
  'src/provision/fapolicyd_rules.ts',
  'src/provision/flock.ts',
  'src/provision/layout.ts',
  'src/provision/lock.ts',
  'src/provision/root_program.ts',
  'src/rules/directives.ts',
  'src/rules/host_map.ts',
  'src/rules/host_map_main.ts',
  'src/rules/txn.ts',
  'src/write_all.ts',
]);

/**
 * Every revision of the closure's bytes, oldest first, append-only: `{revision, digest}` with
 * digest = rendererDigest over MAP_RENDERER_FILES at that revision. Changing a closure file means
 * APPENDING the next revision with the new digest (the gate prints it), never editing an entry.
 */
export const MAP_RENDERER_HISTORY: readonly { readonly revision: number; readonly digest: string }[] = Object.freeze([
  { revision: 1, digest: '46f9405b2eda0ba7c1ce2d4d9823e61556fb872d4b113995bb220d0b6cf15185' },
  { revision: 2, digest: 'e8d41b3b5ebac0c9718cc37aaded4a93fedf64289fca8681f1cd7ae10cb5563b' }, // RCY-104: layout.ts SYSTEMD_FLOOR 249
  { revision: 3, digest: '052b1ede47cff89df57e0b029ddd514b2615d7a0292b0f1ee55d646ff5e11c4c' }, // rules/directives.ts: Apache Alias slash law (RCY-374 twin)
  { revision: 4, digest: 'b4b531550ae85e0b1283b975b5dedc2496a01a2041a6ccd006c8d0ebade0143c' }, // exec.ts + exec_contract.ts: scratch sweep band-only, provision scratch-clear doors
  { revision: 5, digest: 'a47c8cd6ac5b009759244dea55efee9126325e789c6409c9b965478e726781e8' }, // layout.ts + config.ts + exec.ts: media.backend (one-machine shared media via the work instance's backend)
  { revision: 6, digest: '5bb3a885347c94192f8c5e9ba399412aaf3fefb13c46c8048cda5b24363a1243' }, // Z7b: directives.ts scope law (RCZ-048), host_map(_main).ts (RCZ-051/170/200), txn.ts + exec.ts active poll (RCZ-198/294), layout.ts (v2 unix socket RCZ-049, runtime copy RCZ-057, socket group Q5)
  { revision: 7, digest: '77b34de514a66d71c773efd2f03ddb41757a99a3e8af18e2570b72bdfac6f473' }, // layout.ts: the renderer and rotator copies switched whole (mapRendererRoot/auditRotatorRoot + `current`; coordinator ruling 2026-12-17); exec.ts unitState observes NeedDaemonReload (review finding 0)
  { revision: 8, digest: 'bf840f34f8d690915124cbbd14f59a96608be1bc0029789fb759227be74b88a3' }, // SEC7-003/008/042/043/044/052: root-owned apiRoot/rules, rulesApplierExec, directives unescapeNginxQuoted, host_map effective-body unchanged check
  { revision: 9, digest: '1913482373b2de3cfbffe79b68708842c011707a0ecf01c2bf7ab7ad50bddb3b' }, // SEC7-006/032: case-insensitive ~* MEDIA-03 nginx map regexes
  { revision: 10, digest: '1fb6f84e576041b696c9297eaffeaaf474c79454c7b5fd042130255580555242' }, // Wave 9 delta: rulesApplierExec fail-closed backendUid/Gid + setpriv --clear-groups; directives (*DUPNAMES)/(?P<...) rejection
  { revision: 11, digest: '3a562f0e21cee419a40c5df316784241f96759f2c87a13da2021a393dc84b026' }, // lint: rename escape -> escapeRegex in directives.ts; organizeImports in renderer closure
  { revision: 12, digest: 'e06018055fcbdc9bc7bb23ced5359c8bfff1dc9113c3ce48394a1fa9d7826eee' }, // SEC7 S3 merge: hostLocks/v2Shared root-only, contrib cap, directives ifProblem strict '$' parsing, v2.unit collision & cross-instance envelope checks
  { revision: 13, digest: 'f85dc52a278ef33172fdf9ac880dc353f915ac6f58446c1b5f4e2d6969359c46' }, // host_map.ts: two instances may share one envelope (G3-R1-publication#4-2); txn.ts dirMode optional (#1-1); exec/roots/directives comments
  { revision: 14, digest: '8c79d4ec8df0e8273d99c91f9ff45f99dea344df1c38b67d8ac4d99fc2747405' }, // exec.ts: the agent waits ROOT_UNIT_START_WAIT_MS on root's oneshots
  { revision: 15, digest: '067188e63df515c34550664d3f12d14ffd3b0fb50b7803a313eeda7e0d9e643e' }, // RDA-411/455/472: txn.ts serves and restores only root's own file, says what a rollback restored; host_map.ts clears a binding; RDA-416/493: directives.ts marker paths and comment groups; RDA-572: write_all.ts
  { revision: 16, digest: 'a31ae72d76f93785819bceead3a7d12902dba645296448f5cf6cd3082675ba76' }, // layout.ts, exec.ts, exec_contract.ts: API v2 leaves the state root (owner decision 2026-12-23, item 15); no rule of the map changes
  { revision: 17, digest: 'c1f80fea1637882dd5442452ec1280e47e9dc7d0125bb3e89b41af3efeb372e5' }, // owner decision 17 (SEC7-202): host_map.ts identities.json declares each instance's envelope; layout.ts media.url_dir, media.image_folder; directives.ts envelopeFolders
  { revision: 18, digest: 'db8c33add00501c7946d38a997d8a5afaf663587211543f016fc16823b475cc3' }, // RDA-622: layout.ts, the PHP version in the Debian v1 pool's socket name
  { revision: 19, digest: '18f49070b3a913f78c81bff6c5b1c6f0b66fd556e2667e281d8587698eccba11' }, // RDA-838: errors.ts current_changed; RDA-785: flock.ts, lock.ts comments; no rule of the map changes
  { revision: 20, digest: '5284f5fbb3a70d51a2af5914cb71f198594154f1fb9236c92ffaa63baf043112' }, // RDA-1592: exec.ts rulesApplierExec, the setpriv fact is a seam; no rule of the map changes
  { revision: 21, digest: 'a546b5de3e23138132dfd4979e33f35fa98d90f6462264de9e65f2bdbd887c9b' }, // RDA-1769: roots.ts, a boot refuses a root-owned entry the agent owns; no rule of the map changes
  { revision: 22, digest: 'a90f0d8e403436d0c1929f2f463bc7ce42c73e0b04f8b31185f0e77c7ffa7c9e' }, // RDA-1790: directives.ts, no `${NAME}` in an Apache directive line; no rule of the map changes
  { revision: 23, digest: '4279a65ff435232952133ce9b10daa54c3881f38d0b64de99c4fd350e3706d2e' }, // I-undo-late: exec.ts, exec_contract.ts, the commands of `provision uninstall`; no rule of the map changes
  { revision: 24, digest: '9c698dc2af6a0425220540098a494159c01e406e1b1db290f34b138542e92eed' }, // RDF-61: exec.ts, the unit names of a long instance; no rule of the map changes
  { revision: 25, digest: '2df0b56cdbec061b58d3756889f57a95203c06fcce58e320415b84e25455f9e5' }, // VM tests F6, F9: layout.ts, exec.ts, one pattern for composed unit names, one Apache dump binary; no rule of the map changes
]);
/** This tree's revision: the last of MAP_RENDERER_HISTORY. */
export const MAP_RENDERER_REVISION: number = (MAP_RENDERER_HISTORY.at(-1) as { revision: number }).revision;

/** The entry the unit runs, below HOST_MAP_RENDERER_DIR. */
export const MAP_RENDERER_ENTRY = 'src/rules/host_map_main.ts';
/** The Bun copy, the empty bunfig (no preload, no install), and the two records. */
export const MAP_RENDERER_BUN = 'bun';
export const MAP_RENDERER_BUNFIG = 'empty.bunfig.toml';
export const MAP_RENDERER_VERSION_FILE = 'VERSION';
export { IDENTITIES_FILE } from '../rules/host_map';

/** `VERSION`: what is installed, and which instance's apply installed it. */
export interface RendererVersion {
  readonly grammar: number;
  /** MAP_RENDERER_REVISION of the copy (RCY-267); absent in a VERSION written before it (= 0), and in the audit rotator's. */
  readonly revision?: number;
  /** rendererDigest over MAP_RENDERER_FILES' bytes (the Bun binary excluded: its own hash is pinned). */
  readonly digest: string;
  readonly from: string;
}

const HEX64 = /^[0-9a-f]{64}$/;
const INSTANCE = /^[a-z][a-z0-9_]{1,31}$/;

/** The digest of a renderer copy: sha256 over `<path>\0<sha256(bytes)>\n` for each file, in path order. */
export function rendererDigest(files: readonly { readonly path: string; readonly bytes: Uint8Array }[]): string {
  const hash = createHash('sha256');
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${file.path}\0${createHash('sha256').update(file.bytes).digest('hex')}\n`);
  }
  return hash.digest('hex');
}

/** The VERSION file body (canonical, trailing newline). */
export function renderRendererVersion(version: RendererVersion): string {
  if (!Number.isSafeInteger(version.grammar) || version.grammar < 1) throw new Error('renderer: grammar must be a positive integer');
  if (!HEX64.test(version.digest)) throw new Error('renderer: digest must be 64 lowercase hex');
  if (!INSTANCE.test(version.from)) throw new Error('renderer: from must be an instance name');
  if (version.revision !== undefined && (!Number.isSafeInteger(version.revision) || version.revision < 1)) {
    throw new Error('renderer: revision must be a positive integer');
  }
  const body: Record<string, unknown> = { digest: version.digest, from: version.from, grammar: version.grammar };
  if (version.revision !== undefined) body.revision = version.revision;
  return `${JSON.stringify(body)}\n`;
}

/** A VERSION file, or null when absent or unreadable (an unreadable one is replaced, like an absent one). */
export function parseRendererVersion(text: string | null): RendererVersion | null {
  if (text === null) return null;
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    if (typeof value !== 'object' || value === null) return null;
    const { grammar, digest, from, revision } = value;
    if (!Number.isSafeInteger(grammar) || (grammar as number) < 1) return null;
    if (typeof digest !== 'string' || !HEX64.test(digest)) return null;
    if (typeof from !== 'string' || !INSTANCE.test(from)) return null;
    if (revision === undefined) return { grammar: grammar as number, digest, from };
    if (!Number.isSafeInteger(revision) || (revision as number) < 1) return null;
    return { grammar: grammar as number, revision: revision as number, digest, from };
  } catch {
    return null;
  }
}

export type RendererDecision =
  | { readonly install: true; readonly why: 'absent' | 'newer' }
  | { readonly install: false; readonly why: 'same' | 'older' | 'mismatch' };

/** (grammar, revision) order: negative when `a` is older than `b`. A missing revision is 0. */
function compareRevision(a: Pick<RendererVersion, 'grammar' | 'revision'>, b: Pick<RendererVersion, 'grammar' | 'revision'>): number {
  return a.grammar !== b.grammar ? a.grammar - b.grammar : (a.revision ?? 0) - (b.revision ?? 0);
}

/**
 * Install, or keep what is there (see the header): never a downgrade, never a flip between two
 * different copies of one revision ('mismatch': kept, and plan says so as drift).
 */
export function rendererInstallDecision(
  installed: Pick<RendererVersion, 'grammar' | 'revision' | 'digest'> | null,
  own: Pick<RendererVersion, 'grammar' | 'revision' | 'digest'>,
): RendererDecision {
  if (installed === null) return { install: true, why: 'absent' };
  const order = compareRevision(own, installed);
  if (order > 0) return { install: true, why: 'newer' };
  if (order < 0) return { install: false, why: 'older' };
  return own.digest === installed.digest ? { install: false, why: 'same' } : { install: false, why: 'mismatch' };
}

/** One entry of identities.json: `{uid, envelope}`, or the uid alone where no envelope is declared. */
function identityValue(instance: string, { uid, envelope }: HostMapIdentity): number | HostMapIdentity {
  if (!Number.isSafeInteger(uid) || uid < 0) throw new Error(`renderer: uid of '${instance}' is not a uid`);
  if (envelope === null) return uid;
  const problem = envelopeProblem(envelope);
  if (problem !== null) throw new Error(`renderer: envelope of '${instance}': ${problem}`);
  return { uid, envelope };
}

/** `identities.json` of every nginx conf_d declaration, sorted, canonical (host_map.ts parseIdentities reads it). */
export function renderIdentities(identities: HostMapIdentities): string {
  const sorted: Record<string, number | HostMapIdentity> = {};
  for (const instance of Object.keys(identities).sort()) {
    if (!INSTANCE.test(instance)) throw new Error(`renderer: '${instance}' is not an instance name`);
    sorted[instance] = identityValue(instance, identities[instance] as HostMapIdentity);
  }
  return `${JSON.stringify(sorted, null, 2)}\n`;
}
