/**
 * release.install / release.rollback — the §3 install of one Publication API release.
 *
 * ONE flow per API, under a per-API single-flight lock (a second operation is 409 `busy`):
 *
 *   validate (api, id, sha)
 *   → shared config preflight (refused before the body is read)
 *   → sweep releases an interrupted install left without their record
 *   → releases/<id> exists?  verify its recorded .bundle_sha256 = X-Bundle-Sha256, body unread,
 *                            then only promote (D9)
 *   → else, through the store: createStaging → extractBundle(bundleLimits(),
 *         reservedBundlePaths(api)) → sha compare → v1: link shared/ config (D8) | v2:
 *         node_modules present (D6) → commitStaging into releases/<id>
 *         → fapolicyd hosts: prove fapolicyd lets this Bun open it (releases/fapolicyd.ts
 *           requireFapolicydAdmits: the instance's rule file names `releases/`, by directory)
 *         → v1: php -l every .php OF releases/<id> (the directory the rule file names)
 *         → v2: scratch boot FROM releases/<id> (the only dir exec.ts accepts, and the only
 *           tree the v2 user can read) in a free slot (`<v2>-scratch@<slot>`, its own socket:
 *           layout.ts v2ScratchSocket), health within a bound, answered by the scratch unit's
 *           own uid
 *         → write .bundle_sha256 LAST (a release with its record passed every check);
 *           any failure removes releases/<id>
 *   → promote (atomic current swap)
 *   → v2: restart the unit, poll V2_HEALTH_URL's path over V2_SOCKET; on failure promote back, restart, report
 *         (audited as release.auto_rollback)
 *
 * A 200 PROVES NOTHING ALONE (RCY-104): every health verdict here — scratch, restart, the
 * already-current reuse — also proves the answer came from a process of the unit's own uid: the
 * socket is that uid's and nobody else can write any directory on its path (owner ruling
 * 2026-12-16, RCZ-049: v2 listens on its own unix socket, no loopback port; releases/listeners.ts,
 * exec().v2SocketOwnership). Otherwise it is unhealthy.
 *
 * EVERY v2 install and rollback first stops every scratch slot unit systemd still lists
 * (RCX-267, RCY-373): under the per-API lock none is legitimately live, and one can outlive its
 * release dir — an agent killed mid-health, or a failed `systemctl stop` after which the refused
 * release's dir was removed while its unit kept running. A listed legacy port instance (an agent
 * from before RCZ-049) is never asked for (the polkit grant names the slots only) and never
 * refuses: it is named in the journal and the audit line (`scratch_left`) for root, and
 * `provision apply` clears it.
 *   → prune → audit (release.install, outcome ok).
 *
 * A failure before the swap leaves the old release serving. v2 reads only its process environment: its
 * unit has EnvironmentFile=<config_base>/<instance>/v2.env, so does the scratch template unit exec().v2ScratchBoot
 * starts (as the v2 user, never the agent), and the bundle may not carry an env file. Every child process goes
 * through exec.ts.
 */

import { existsSync, lstatSync } from 'node:fs';
import { readdir, rm, symlink, unlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { type AuditOutcome, audit } from '../audit';
import { config, hostServedApis } from '../config';
import { ApiError, ConflictError, HostActionFailedError, ReleaseRefusedError, ValidationError } from '../errors';
import { exec, SCRATCH_SLOTS, v2ScratchUnit } from '../exec';
import { DATABASE_NAME } from '../provision/exec_contract';
import { v2ScratchSocket } from '../provision/layout';
import { bodyWithin } from '../util/body';
import { syncDir, writeDurable } from './durable';
import { requireFapolicydAdmits } from './fapolicyd';
import { socketOwnershipProblem } from './listeners';
import { clearPromotion, leftPromotion, type Promotion, underPromotion } from './promotion';
import {
  apiLayout,
  BUNDLE_SHA_FILE,
  bundleLimits,
  commitStaging,
  createStaging,
  currentRelease,
  listReleases,
  previousRelease,
  promote,
  pruneReleases,
  RELEASE_ID,
  ReleaseStoreError,
  recordedSha,
  releaseExists,
  releaseKind,
  reservedBundlePaths,
  restoreCurrent,
  SHA256_HEX,
  stampNewest,
  V1_CONFIG_DIR,
  V1_SHARED_CONFIG,
  V1_SHARED_HEADERS,
} from './store';
import { INSTALL_TIMING_MS, type InstallTiming } from './timing';
import { type ApiName, BundleRefused, extractBundle } from './ustar';

export { BUNDLE_SHA_FILE, V1_CONFIG_DIR, V1_SHARED_CONFIG, V1_SHARED_HEADERS } from './store';

export interface InstallRequest {
  api: ApiName;
  releaseId: string;
  sha256: string;
  actor: string;
  /**
   * The bundle, or null when the request carried none. A promote of a release this host
   * already holds (D9) is SENT WITHOUT a body — the engine streams nothing — and how an empty
   * body arrives is the client runtime's choice, not ours: Bun 1.4.2's fetch sent an empty
   * stream chunked (a non-null, empty `req.body`), Bun 1.4.3's sends `Content-Length: 0`,
   * which Bun.serve hands over as `req.body === null` (measured 2026-10-14). So "no body" is
   * decided HERE, after the reuse check, never at the route: only a release this host must
   * stage needs one (stageRelease refuses null as 400 body_invalid).
   */
  body: ReadableStream<Uint8Array> | null;
}
export interface InstallResult {
  api: ApiName;
  from: string | null;
  to: string;
  reused: boolean;
  health: 'ok';
}

const PHP_LINT_CONCURRENCY = 8;
/** Refusals that happen AFTER a swap: the host did not carry the release. */
const HOST_FAILURE_REASONS: ReadonlySet<string> = new Set(['health_failed', 'rollback_unhealthy']);

let timing: InstallTiming = INSTALL_TIMING_MS;
let v2SocketOverride: string | null = null;

/**
 * Test seam: shorter health bounds and a short live socket path for V2_SOCKET (sun_path: the
 * checkout's own path is too long on macOS). Refused outside NODE_ENV=test.
 */
export function setInstallSeamsForTests(seams: { timing?: Partial<InstallTiming>; v2Socket?: string }): () => void {
  if (config.NODE_ENV !== 'test') {
    throw new Error('setInstallSeamsForTests is refused outside NODE_ENV=test');
  }
  const previous = { timing, v2SocketOverride };
  timing = { ...timing, ...seams.timing };
  if (seams.v2Socket !== undefined) v2SocketOverride = seams.v2Socket;
  return () => {
    timing = previous.timing;
    v2SocketOverride = previous.v2SocketOverride;
  };
}

// ── single flight ────────────────────────────────────────────────────────────

const inFlight = new Set<ApiName>();

/** Claimed SYNCHRONOUSLY (before any await), so two calls in the same tick cannot both pass. */
function claim(api: ApiName, verb: 'install' | 'rollback'): () => void {
  if (inFlight.has(api)) {
    throw new ConflictError(`A release operation on ${api} is already running; this ${verb} was refused. Retry when it finishes.`, 'busy');
  }
  inFlight.add(api);
  return () => {
    inFlight.delete(api);
  };
}

// ── install ──────────────────────────────────────────────────────────────────

export async function installRelease(req: InstallRequest): Promise<InstallResult> {
  validateRequest(req);
  const release = claim(req.api, 'install');
  try {
    return await installLocked(req);
  } catch (raw) {
    const error = fromStore(raw);
    await auditFailure('release.install', req.actor, { api: req.api, release: req.releaseId, sha256: req.sha256 }, error);
    throw error;
  } finally {
    release();
  }
}

function validateRequest(req: InstallRequest): void {
  assertApi(req.api);
  if (!RELEASE_ID.test(req.releaseId)) {
    throw new ValidationError('X-Release-Id must be <version>_<digest7> (e.g. 7.0.3_a1b2c3d), or that with -unreleased for an unreleased build', 'release_id_invalid');
  }
  if (!SHA256_HEX.test(req.sha256)) {
    throw new ValidationError('X-Bundle-Sha256 must be 64 lowercase hex characters');
  }
}

function assertApi(api: string): asserts api is ApiName {
  if (api !== 'v1' && api !== 'v2') throw new ValidationError('api must be v1 or v2');
}

/**
 * A v2-only host (no PHP_BIN: the declaration has no v1 block) serves no v1 — no tree, no pool, no
 * PHP to lint with. Refused before the body is read and before anything is touched.
 */
function assertServed(api: ApiName, verb: 'install' | 'rollback'): void {
  if (hostServedApis().includes(api)) return;
  throw new ReleaseRefusedError(
    'api_not_served',
    `this host does not serve the Publication API ${api} (it is provisioned for ${hostServedApis().join(', ')} only), so the ${verb} was refused; nothing was changed`,
  );
}

async function installLocked(req: InstallRequest): Promise<InstallResult> {
  const { api, releaseId } = req;
  try {
    assertServed(api, 'install');
    sharedPreflight(api);
  } catch (error) {
    await discard(req.body);
    throw error;
  }
  const { swept, scratchLeft } = await sweepInterrupted(api);

  let fresh = false;
  if (releaseExists(api, releaseId)) {
    await discard(req.body);
    verifyRecordedSha(api, releaseId, req.sha256);
    if (currentRelease(api) === releaseId) {
      if (api === 'v2') await requireLiveHealthy(releaseId);
      await audit({
        actor: req.actor,
        action: 'release.install',
        outcome: 'ok',
        detail: { api, from: releaseId, to: releaseId, kind: releaseKind(releaseId), reused: true, sha256: req.sha256, pruned: [], swept, ...scratchLeftDetail(scratchLeft) },
      });
      return { api, from: releaseId, to: releaseId, reused: true, health: 'ok' };
    }
    // fapolicyd: proved again before the swap (the rule file may have gone since this release was installed).
    requireFapolicydAdmits(api, releaseId, join(apiLayout(api).releases, releaseId), `the re-promotion of ${api} release ${releaseId}`);
    await scratchProof(api, releaseId);
  } else {
    await stageRelease(req);
    fresh = true;
  }

  const promoted = underPromotion<InstallResult>(api, { verb: 'install', from: currentRelease(api), to: releaseId, fresh, actor: req.actor }, async () => {
    const swap = await (fresh ? recordAndPromote(api, releaseId, req.sha256) : promote(api, releaseId));
    await proveSwapped(api, swap.from, swap.to, fresh, req.actor);

    const pruned = await pruneQuietly(api);
    await audit({
      actor: req.actor,
      action: 'release.install',
      outcome: 'ok',
      detail: { api, from: swap.from, to: swap.to, kind: releaseKind(swap.to), reused: !fresh, sha256: req.sha256, pruned, swept, ...scratchLeftDetail(scratchLeft) },
    });
    return { api, from: swap.from, to: swap.to, reused: !fresh, health: 'ok' };
  });
  try {
    return await promoted;
  } catch (error) {
    if (fresh) await dropUnserved(api, releaseId); // the promotion record itself could not be written
    throw error;
  }
}

/**
 * A fresh release gets its record only UNDER the promotion record (RDA-1784): a recorded release that is not
 * current is what a rollback returns to, so an install that fails or dies before the swap must leave none. Before
 * the promotion record the release is unrecorded (swept); after it, the next boot removes it (confirmPromotion).
 */
async function recordAndPromote(api: ApiName, releaseId: string, sha256: string): Promise<{ from: string | null; to: string }> {
  try {
    await writeDurable(join(apiLayout(api).releases, releaseId, BUNDLE_SHA_FILE), `${sha256}\n`, 0o444);
    return await promote(api, releaseId);
  } catch (error) {
    await dropUnserved(api, releaseId);
    throw error;
  }
}

/** Removes a release this install extracted, unless `current` names it. */
async function dropUnserved(api: ApiName, releaseId: string): Promise<void> {
  if (currentRelease(api) !== releaseId) await rm(join(apiLayout(api).releases, releaseId), { recursive: true, force: true });
}

/**
 * The v1 configuration's one law: a regular file, private to an owner that is not root (lstat
 * facts — the file is never opened). Pure, so the root-owned case is testable without root.
 */
export function isPrivateV1Config(facts: { isFile(): boolean; readonly mode: number; readonly uid: number }): boolean {
  return facts.isFile() && (facts.mode & 0o077) === 0 && facts.uid !== 0;
}

/** The operator's config each API needs before anything is staged. Refused with the file to create. */
function sharedPreflight(api: ApiName): void {
  const layout = apiLayout(api);
  if (api === 'v1') {
    const configFile = join(layout.shared, V1_SHARED_CONFIG);
    if (!existsSync(configFile)) {
      throw new ReleaseRefusedError(
        'shared_config_missing',
        `v1 has no ${configFile}. Create it (the Publication API v1 configuration, kept outside every release; start from config_api/sample.server_config_api.php) and install again.`,
      );
    }
    // It holds the site's database credentials, and every site's pool shares the web server's
    // group: only its OWNER (the v1 pool user) may read it. Never read here — stat only. The
    // agent cannot know v1.user's uid, but the pool is never root (derive refuses it): a root-
    // owned file is the "created as root, forgot the chown" mistake — v1 has no post-swap
    // health probe, so it would install ok on a site that cannot read its configuration.
    if (!isPrivateV1Config(lstatSync(configFile))) {
      throw new ReleaseRefusedError(
        'shared_config_exposed',
        `v1's ${configFile} must be a regular file owned by the v1 user and readable by it only (it holds the site's database credentials). ` +
          `As root: chown <v1.user> ${configFile} && chmod 0400 ${configFile}, then install again.`,
      );
    }
    return;
  }
  const envFile = config.V2_ENV_FILE;
  if (!existsSync(envFile)) {
    throw new ReleaseRefusedError(
      'shared_config_missing',
      `v2 has no ${envFile}. Create it (the Publication API v2 environment its unit's EnvironmentFile= reads) and install again.`,
    );
  }
}

/** What the sweep before an install or rollback did: unrecorded release dirs removed, scratch units it may not stop. */
interface InterruptedSweep {
  readonly swept: string[];
  /** Listed v2 scratch units outside this instance's band (exec.ts v2ScratchStopOrphans `outOfBand`). */
  readonly scratchLeft: readonly string[];
}

/**
 * A release dir without its record that is not current can only be an install this agent
 * started and never finished: only commitStaging creates release dirs, the record is written
 * last, and this agent is the only writer (D10). Swept under the per-API lock, reported.
 */
async function sweepInterrupted(api: ApiName): Promise<InterruptedSweep> {
  const current = currentRelease(api);
  const swept: string[] = [];
  const unrecorded = listReleases(api).filter(id => id !== current && recordedSha(api, id) === null);
  // RCX-267, RCY-373: stop every scratch of this API first, ALWAYS — under the per-API lock none is
  // legitimately live. An agent killed mid scratch-health left one running from an unrecorded dir;
  // a failed scratch stop left one running whose dir is already gone (nothing unrecorded to key on).
  // Only the band's: the polkit grant names no other port; a unit listed outside it is reported.
  const scratchLeft = api === 'v2' ? (await exec().v2ScratchStopOrphans()).outOfBand : [];
  reportScratchLeft(scratchLeft);
  for (const id of unrecorded) {
    await rm(join(apiLayout(api).releases, id), { recursive: true, force: true });
    swept.push(id);
  }
  return { swept, scratchLeft };
}

/**
 * A listed scratch unit that is no slot is not ours to stop (the polkit grant is the slots only)
 * and blocks nothing here: our scratch boots in a slot, on its own socket, and every health verdict
 * proves the socket's owner. It is still a leftover (a port instance of an agent from before
 * RCZ-049): the journal names it and root's two ways to clear it; the audit line carries it.
 */
function reportScratchLeft(units: readonly string[]): void {
  if (units.length === 0) return;
  console.error(
    `[host_agent] v2 scratch unit(s) that are no scratch slot of this instance are still listed: ${units.join(', ')}. ` +
      'The agent may not stop them (its polkit grant is the slots only); the install goes on. ' +
      'As root: systemctl stop <unit> && systemctl reset-failed <unit> for each, or run provision apply, which clears them.',
  );
}

/** The audit detail key for scratchLeft: present only when a unit was left. */
function scratchLeftDetail(scratchLeft: readonly string[]): { scratch_left?: readonly string[] } {
  return scratchLeft.length > 0 ? { scratch_left: scratchLeft } : {};
}

function verifyRecordedSha(api: ApiName, releaseId: string, declared: string): void {
  const recorded = recordedSha(api, releaseId);
  if (recorded === null) {
    throw new ReleaseRefusedError(
      'release_unverified',
      `release ${releaseId} is current but carries no ${BUNDLE_SHA_FILE} record, so its bundle cannot be proved. Install under a new release id.`,
    );
  }
  if (recorded !== declared) {
    throw new ReleaseRefusedError(
      'sha_mismatch',
      `release ${releaseId} is already installed from bundle ${recorded}; a release id names exactly one bundle, so ${declared} is refused`,
    );
  }
}

async function stageRelease(req: InstallRequest): Promise<void> {
  const { api, releaseId } = req;
  const body = req.body;
  if (body === null) {
    throw new ValidationError(
      `the request body must carry the release bundle: release ${releaseId} is not on this host, so it cannot be promoted without one`,
      'body_invalid',
    );
  }
  // Read ONCE: the extraction refuses exactly the config_api/ files prepareV1 then links.
  const reserved = reservedBundlePaths(api);
  const staged = await createStaging(api);
  try {
    let received: { entries: number; bytes: number; sha256: string };
    try {
      received = await extractBundle(bodyWithin(body, { totalMs: timing.bodyMs, idleMs: timing.bodyIdleMs }), staged, bundleLimits(), reserved);
    } catch (error) {
      if (error instanceof BundleRefused) {
        throw new ReleaseRefusedError('bundle_refused', `the bundle was refused (${error.reason}): ${error.message}`, {
          bundle_reason: error.reason,
        });
      }
      throw error;
    }
    if (received.sha256 !== req.sha256) {
      throw new ReleaseRefusedError(
        'sha_mismatch',
        `the bundle received hashes to ${received.sha256}, not the declared X-Bundle-Sha256 ${req.sha256}; nothing was installed`,
      );
    }
    if (api === 'v1') await prepareV1(staged, reserved);
    else assertNodeModules(staged, releaseId);
    await commitStaging(api, staged, releaseId);
  } catch (error) {
    await rm(staged, { recursive: true, force: true });
    throw error;
  }

  const releaseDir = join(apiLayout(api).releases, releaseId);
  try {
    // fapolicyd: committed, the release is under `releases/`, the directory the instance's rule file
    // names — proved BEFORE it ever runs (a denial is named as fapolicyd, not as a failed lint or boot).
    requireFapolicydAdmits(api, releaseId, releaseDir, `${api} release ${releaseId}`);
    // v1: php -l reads the COMMITTED tree. On the staging copy fapolicyd denied php the .php files
    // (a language type, outside the directory the rule names) once allow_filesystem_mark = 1 checks
    // the agent's sandbox (measured, RHEL 10.2 two-machine drill, 2026-10-09: "Could not open input file").
    if (api === 'v1') await lintAll(releaseDir, await phpFiles(releaseDir));
    if (api === 'v2') await scratchHealth(releaseDir, releaseId);
  } catch (error) {
    await rm(releaseDir, { recursive: true, force: true });
    throw error;
  }
}

// ── v1: php -l + shared links ────────────────────────────────────────────────

/** The shared config links and the headers check, in staging. The lint runs after the commit (stageRelease). */
async function prepareV1(stageDir: string, reserved: readonly string[]): Promise<void> {
  const shared = apiLayout('v1').shared;
  // The links ARE the reserved config_api/ files: one rule (store.ts reservedBundlePaths).
  for (const path of reserved) {
    if (!path.startsWith(`${V1_CONFIG_DIR}/`)) continue;
    const name = path.slice(V1_CONFIG_DIR.length + 1);
    await symlink(join(shared, name), join(stageDir, path));
  }
  // json/index.php includes the headers file unconditionally: no file = a broken API.
  if (!existsSync(join(stageDir, V1_CONFIG_DIR, V1_SHARED_HEADERS))) {
    throw new ReleaseRefusedError(
      'shared_config_missing',
      `v1 has no headers file: neither ${join(shared, V1_SHARED_HEADERS)} nor the bundle's ${V1_CONFIG_DIR}/${V1_SHARED_HEADERS} exists. Create the shared one (start from config_api/sample.server_config_headers.php) and install again.`,
    );
  }
}

async function phpFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && /\.php$/i.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

async function lintAll(stageDir: string, files: readonly string[]): Promise<void> {
  const failures: { file: string; output: string }[] = [];
  let next = 0;
  async function worker(): Promise<void> {
    while (failures.length === 0 && next < files.length) {
      const file = files[next++];
      const result = await exec().phpLint(file);
      if (result.code !== 0) failures.push({ file, output: firstLine(result.stderr || result.stdout) });
    }
  }
  await Promise.all(Array.from({ length: Math.min(PHP_LINT_CONCURRENCY, files.length) }, () => worker()));
  if (failures.length > 0) {
    const { file, output } = failures[0];
    const shown = relative(stageDir, file);
    throw new ReleaseRefusedError(
      'php_lint_failed',
      `php -l rejected ${shown}: ${output.replaceAll(`${stageDir}/`, '')}`,
      { file: shown },
    );
  }
}

// ── v2: node_modules + scratch boot ──────────────────────────────────────────

function assertNodeModules(stageDir: string, releaseId: string): void {
  const nodeModules = join(stageDir, 'node_modules');
  if (!existsSync(nodeModules) || !lstatSync(nodeModules).isDirectory()) {
    throw new ReleaseRefusedError(
      'node_modules_missing',
      `v2 bundle ${releaseId} carries no node_modules/; the publication host never runs bun install, so the bundle must ship its production dependencies`,
    );
  }
}

/** Boot the COMMITTED release (releases/<id>) in a free scratch slot; health (its own) within a bound. */
async function scratchHealth(releaseDir: string, releaseId: string): Promise<void> {
  const slot = freeScratchSlot();
  const socket = v2ScratchSocket(liveSocket(), slot);
  const scratch = await exec().v2ScratchBoot(releaseDir, slot);
  try {
    const health = await waitHealthy(socket, timing.scratchHealthMs);
    if (!health.ok && health.databases.length > 0) {
      throw new ReleaseRefusedError(
        'scratch_database_unreachable',
        `v2 release ${releaseId} booted on ${socket} and answered, but it could not read ${health.databases.length === 1 ? 'the MariaDB database' : 'the MariaDB databases'} ${health.databases.join(', ')} (last: ${health.last}): each one does not exist yet, or the API's read-only account has no SELECT on it; the live release was not touched`,
        { databases: health.databases },
      );
    }
    if (!health.ok) {
      throw new ReleaseRefusedError(
        'scratch_health_failed',
        `v2 release ${releaseId} booted on ${socket} did not answer 200 within ${timing.scratchHealthMs} ms (last: ${health.last}); the live release was not touched`,
      );
    }
    const impostor = await foreignAnswer(scratch.unit);
    if (impostor !== null) {
      throw new ReleaseRefusedError(
        'scratch_health_failed',
        `v2 release ${releaseId} booted on ${socket} and the socket answered 200, but ${impostor}; the live release was not touched`,
      );
    }
  } finally {
    await scratch.stop();
  }
}

/**
 * A release ALREADY on the host, proved in a scratch slot before the swap, as a fresh one is (G3-R3-publication#4-1).
 * One that exits at boot would crash-loop the live unit into its start limit (unit_v2.ts StartLimitBurst=), and
 * systemd then refuses the restart that puts the previous release back until the limit's interval has passed. Refused here, nothing moves.
 */
async function scratchProof(api: ApiName, releaseId: string): Promise<void> {
  if (api === 'v2') await scratchHealth(join(apiLayout('v2').releases, releaseId), releaseId);
}

/** The live unit's socket: V2_SOCKET (layout.ts v2Sockets), or the test seam's. */
function liveSocket(): string {
  return v2SocketOverride ?? config.V2_SOCKET;
}

/** The request the health probe sends over a socket: V2_HEALTH_URL's path and query (its host is only the Host header). */
function healthRequestUrl(): string {
  const url = new URL(config.V2_HEALTH_URL);
  return `http://localhost${url.pathname}${url.search}`;
}

/**
 * The first slot whose runtime directory does not exist: systemd creates it at the slot unit's start
 * and removes it at its stop, so an existing one is a slot still running (a failed stop the sweep
 * could not end). Never a slot outside the grant (RCY-104).
 */
function freeScratchSlot(): number {
  const slot = SCRATCH_SLOTS.find(candidate => !existsSync(dirname(v2ScratchSocket(liveSocket(), candidate))));
  if (slot !== undefined) return slot;
  throw new HostActionFailedError(
    `every v2 scratch slot of this instance (${SCRATCH_SLOTS.map(n => v2ScratchUnit(config.V2_UNIT, n)).join(', ')}) still has its runtime directory, so one may still be running; the live release was not touched`,
    'scratch_start_failed',
  );
}

/** RCY-104: after a 200, null when a process of `unit`'s own uid answered on its socket; else why the answer is not its. */
async function foreignAnswer(unit: string): Promise<string | null> {
  return socketOwnershipProblem(unit, await exec().v2SocketOwnership(unit));
}

/** The live unit healthy and answering itself: null, or a one-line diagnosis. */
async function liveHealthProblem(boundMs: number = timing.restartHealthMs): Promise<string | null> {
  const socket = liveSocket();
  const health = await waitHealthy(socket, boundMs);
  const where = `${healthRequestUrl()} over ${socket}`;
  if (!health.ok) return `${where} answered ${health.last} for ${boundMs} ms`;
  const impostor = await foreignAnswer(config.V2_UNIT);
  return impostor === null ? null : `${where} answered 200, but ${impostor}`;
}

/**
 * The reuse of a release already current: its unit must answer, itself, or nothing is claimed. One that does
 * not is restarted once (the agent's own grant): a unit left stopped or failed is brought back by the push.
 */
async function requireLiveHealthy(releaseId: string): Promise<void> {
  const problem = await liveHealthProblem();
  if (problem === null) return;
  const restarted = await restartAndProbe();
  if (restarted === null) return;
  throw new ReleaseRefusedError(
    'health_failed',
    `v2 release ${releaseId} is already current but is not healthy (${problem}), nor after a restart (${restarted}); no release was changed`,
    { rolled_back_to: null },
  );
}

/** What an unhealthy poll ended with: the last answer that says something, and the databases it named. */
interface Unhealthy {
  ok: false;
  last: string;
  /** The databases the release's own health answer reported unreadable (v2 `/health`: `databases.<name> = "error"`). */
  databases: string[];
}

/** The v2 release's own rate limit: it says the poll was too fast, never why the release is unhealthy. */
const RATE_LIMITED = 429;
/** A health answer is a few hundred bytes; more is not read. */
const HEALTH_BODY_CAP = 16 * 1024;
// The only names a refusal repeats: DATABASE_NAME (provision/exec_contract.ts), the one grammar
// init and the API configurations accept a database name under.
const MAX_NAMED_DATABASES = 16;

/**
 * The databases a v2 health body reports as unreadable. The body is the RELEASE's text: it is
 * read up to a cap, as JSON, and only names in the one database-name grammar are taken (every
 * name init could have configured, and nothing else). Anything else is "it named none".
 */
export function unreadableDatabases(body: string): string[] {
  try {
    const parsed: unknown = JSON.parse(body);
    const databases = (parsed as { databases?: unknown } | null)?.databases;
    if (typeof databases !== 'object' || databases === null || Array.isArray(databases)) return [];
    return Object.entries(databases)
      .filter(([name, state]) => state === 'error' && DATABASE_NAME.test(name))
      .map(([name]) => name)
      .sort()
      .slice(0, MAX_NAMED_DATABASES);
  } catch {
    return [];
  }
}

async function cappedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < HEALTH_BODY_CAP) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, HEALTH_BODY_CAP).toString('utf8');
}

/**
 * Poll `url` until it answers 200 or `boundMs` passes. `last` is the last answer that SAYS
 * something: once the release has answered a status of its own (a 503 from its health route), a
 * later 429 — its rate limit, spent by this very poll (measured, C6 Debian 13: 60 x 503 then 429,
 * and the refusal named the 429) — is counted beside it and never replaces it.
 */
async function waitHealthy(socket: string, boundMs: number): Promise<{ ok: true } | Unhealthy> {
  const url = healthRequestUrl();
  const deadline = Date.now() + boundMs;
  let last = 'no answer';
  let databases: string[] = [];
  let answered = false;
  let limited = 0;
  while (Date.now() < deadline) {
    try {
      const remaining = Math.max(1, deadline - Date.now());
      const response = await fetch(url, {
        unix: socket,
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.min(timing.probeTimeoutMs, remaining)),
      });
      if (response.status === 200) {
        await response.body?.cancel();
        return { ok: true };
      }
      if (response.status === RATE_LIMITED && answered) {
        await response.body?.cancel();
        limited += 1;
      } else {
        last = `HTTP ${response.status}`;
        answered = true;
        databases = response.status === 503 ? unreadableDatabases(await cappedText(response)) : [];
        if (response.status !== 503) await response.body?.cancel();
      }
    } catch (error) {
      if (!answered) last = error instanceof Error ? error.name : String(error);
    }
    await Bun.sleep(timing.pollIntervalMs);
  }
  return { ok: false, last: limited === 0 ? last : `${last}; then its own rate limit, HTTP ${RATE_LIMITED}, ${limited} times`, databases };
}

/** systemctl's words for a start refused by the unit's own start limit (LC_ALL=C): "start of the service was attempted too often". */
const START_LIMIT_HIT = /attempted too often/;

/**
 * systemctl restart + health; null = healthy, else a one-line diagnosis. A restart the unit's start limit
 * refused is asked again: a crash loop may have spent the starts just before (an agent that boots on a swap
 * nobody confirmed, RDA-802), and the limit ends by itself within V2_START_LIMIT_INTERVAL_SEC, which is
 * below `restartHealthMs`. The wait comes out of the health bound, so the whole is no longer than before.
 */
async function restartProblem(): Promise<string | null> {
  const started = Date.now();
  let refusedMs = 0;
  let restart = await exec().v2Restart();
  while (restart.code !== 0 && START_LIMIT_HIT.test(restart.stderr) && refusedMs < timing.restartHealthMs) {
    await Bun.sleep(timing.pollIntervalMs);
    refusedMs = Date.now() - started;
    restart = await exec().v2Restart();
  }
  if (restart.code !== 0) return `systemctl restart exited ${restart.code}: ${firstLine(restart.stderr)}`;
  return liveHealthProblem(Math.max(timing.pollIntervalMs, timing.restartHealthMs - refusedMs));
}

/** restartProblem; a door that threw proved nothing either, so it is a diagnosis too, never a way out of the restore. */
function restartAndProbe(): Promise<string | null> {
  return restartProblem().catch((error: unknown) => `the restart could not be judged: ${messageOf(error)}`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** After a swap: v2 is restarted on it and proved live (or taken back, which throws); only then is it the newest. */
async function proveSwapped(api: ApiName, from: string | null, to: string, fresh: boolean, actor: string): Promise<void> {
  if (api === 'v2') await restartOrRestore(from, to, fresh, actor);
  await stampNewest(api, to);
}

/**
 * `current` already points at `to`. Restart onto it; if it is not healthy, put `from` back,
 * restart onto that, audit the automatic restore (release.auto_rollback), and refuse. A
 * release extracted by THIS install (`removeOnFailure`) is deleted after a failure so a retry
 * re-extracts instead of re-promoting a known-bad tree.
 */
async function restartOrRestore(from: string | null, to: string, removeOnFailure: boolean, actor: string): Promise<void> {
  const failure = await restartAndProbe();
  if (failure === null) return;

  const layout = apiLayout('v2');
  if (from === null) {
    // RCZ-199 (owner ruling 2026-12-16): STOP the unit first — polkit grants `stop` of this agent's own
    // v2 unit — THEN unlink `current`, so the refused release does not keep serving (Restart=always)
    // from a removed tree (RCY-373's law). A stop that fails is said, never hidden: `current` is still
    // removed (it must not name a refused release) and the operator is told the unit may still run it.
    const stop = await exec().v2Stop().catch((error: unknown) => ({ code: -1, stderr: messageOf(error) }));
    const stopped = stop.code === 0;
    await unlink(layout.current);
    await syncDir(layout.links);
    if (removeOnFailure) await rm(join(layout.releases, to), { recursive: true, force: true });
    const stopFailure = `systemctl stop exited ${stop.code}: ${firstLine(stop.stderr)}`;
    const note = stopped
      ? `no previous release: ${config.V2_UNIT} stopped, current removed`
      : `no previous release: current removed; ${config.V2_UNIT} may still be running the refused release (${stopFailure})`;
    await audit({ actor, action: 'release.auto_rollback', outcome: 'failed', detail: { api: 'v2', from: to, to: null, failure, note } });
    throw new ReleaseRefusedError(
      'health_failed',
      stopped
        ? `v2 release ${to} failed after the restart (${failure}). There was no previous release: ${config.V2_UNIT} was stopped and current removed; nothing serves v2 until a healthy release is installed.`
        : `v2 release ${to} failed after the restart (${failure}). There was no previous release: current was removed, but stopping ${config.V2_UNIT} failed (${stopFailure}), ` +
            `so it may still be running the refused release from the removed tree — stop it: systemctl stop ${config.V2_UNIT}.`,
      { rolled_back_to: null },
    );
  }
  const notDurable = await restoreCurrent('v2', from);
  const restored = await restartAndProbe();
  if (removeOnFailure) await rm(join(layout.releases, to), { recursive: true, force: true });
  await audit({
    actor,
    action: 'release.auto_rollback',
    outcome: restored === null ? 'ok' : 'failed',
    detail: { api: 'v2', from: to, to: from, failure, restored_health: restored, ...(notDurable === null ? {} : { not_durable: notDurable }) },
  });
  if (restored !== null) {
    throw new ReleaseRefusedError(
      'rollback_unhealthy',
      `v2 release ${to} failed after the restart (${failure}); current is back on ${from}, which ALSO failed its health check (${restored}). An operator must look at the v2 unit.`,
      { rolled_back_to: from },
    );
  }
  throw new ReleaseRefusedError(
    'health_failed',
    `v2 release ${to} failed after the restart (${failure}); current is back on ${from}, restarted and healthy`,
    { rolled_back_to: from },
  );
}

// ── rollback ─────────────────────────────────────────────────────────────────

/** `expected`: the release the caller saw serving; null = not named. A rollback is a toggle: one retried after it succeeded must not undo itself. */
export async function rollbackRelease(api: ApiName, actor: string, expected: string | null = null): Promise<{ from: string; to: string }> {
  assertApi(api);
  const release = claim(api, 'rollback');
  try {
    assertServed(api, 'rollback');
    const { scratchLeft } = await sweepInterrupted(api);
    const from = currentRelease(api);
    if (from === null) {
      throw new ReleaseRefusedError('no_current_release', `${api} has no current release; there is nothing to roll back from`);
    }
    if (expected !== null && expected !== from) {
      throw new ReleaseRefusedError('current_changed', `${api} now serves ${from}, not ${expected}: the rollback asked for was already done, or another release was installed meanwhile; nothing was changed`);
    }
    const to = previousRelease(api);
    if (to === null) {
      throw new ReleaseRefusedError('no_previous_release', `${api} retains no release other than ${from}; there is nothing to roll back to`);
    }
    // fapolicyd: that this Bun may open the target is proved BEFORE the swap.
    requireFapolicydAdmits(api, to, join(apiLayout(api).releases, to), `the rollback of ${api} to ${to}`);
    await scratchProof(api, to);
    return await underPromotion(api, { verb: 'rollback', from, to, fresh: false, actor }, async () => {
      await promote(api, to);
      await proveSwapped(api, from, to, false, actor);
      await audit({ actor, action: 'release.rollback', outcome: 'ok', detail: { api, from, to, ...scratchLeftDetail(scratchLeft) } });
      return { from, to };
    });
  } catch (raw) {
    const error = fromStore(raw);
    await auditFailure('release.rollback', actor, { api }, error);
    throw error;
  } finally {
    release();
  }
}

// ── a swap the previous process never confirmed ──────────────────────────────

/**
 * At boot: finishes what an agent that died between a swap and its verdict left (promotion.ts). Each API is
 * claimed at once, so an install or a rollback that arrives meanwhile is refused `busy`. Never rejects.
 */
export async function recoverPromotions(): Promise<void> {
  await Promise.all(hostServedApis().map(recoverPromotion));
}

async function recoverPromotion(api: ApiName): Promise<void> {
  const release = claim(api, 'install');
  try {
    const left = await leftPromotion(api);
    if (left === null) return;
    console.log(`[release.recover] ${api}: the agent stopped before the ${left.verb} of ${left.to} was confirmed; confirming it now`);
    await confirmPromotion(api, left);
    await clearPromotion(api);
  } catch (error) {
    // A refusal is the verdict (audited, the previous release is back): it is done. Anything else keeps the record for the next boot.
    if (error instanceof ReleaseRefusedError) await clearPromotion(api).catch(() => {});
    console.error(`[release.recover] ${api}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    release();
  }
}

async function confirmPromotion(api: ApiName, { verb, from, to, fresh, actor }: Promotion): Promise<void> {
  const current = currentRelease(api);
  if (current === to) {
    await proveSwapped(api, from, to, fresh, actor);
    await audit({ actor, action: verb === 'install' ? 'release.install' : 'release.rollback', outcome: 'ok', detail: { api, from, to, recovered: true } });
    return;
  }
  // `current` is on `from`: the swap never happened, or it was already taken back and the unit may still run
  // `to`. Which one cannot be told from here; a restart onto `from` is right for both. A release this very
  // operation extracted goes either way, as restartOrRestore removes it: kept, it would be the one a rollback
  // returns to although it never served, or was refused (RDA-851).
  if (current !== from) return;
  const served = api === 'v2' && current !== null;
  const restored = served ? await restartAndProbe() : null;
  if (fresh) await rm(join(apiLayout(api).releases, to), { recursive: true, force: true });
  if (served) await audit({ actor, action: 'release.auto_rollback', outcome: restored === null ? 'ok' : 'failed', detail: { api, from: to, to: from, recovered: true, failure: 'the agent stopped before the release was confirmed', restored_health: restored } });
}

// ── helpers ──────────────────────────────────────────────────────────────────

/** Retention never fails an install whose swap already happened: logged, audited as an empty prune. */
async function pruneQuietly(api: ApiName): Promise<string[]> {
  try {
    return await pruneReleases(api, config.RELEASES_RETAINED);
  } catch (error) {
    console.error(`[host_agent] release prune failed for ${api}:`, error);
    return [];
  }
}

async function discard(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (body === null) return;
  try {
    await body.cancel();
  } catch {
    // Already closed or errored: nothing to release.
  }
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0] ?? '';
}

/** A store refusal (store.ts) becomes an operator sentence, never an unscrubbed-or-scrubbed 500. */
function fromStore(error: unknown): unknown {
  return error instanceof ReleaseStoreError
    ? new ReleaseRefusedError('store_refused', error.message, { store_reason: error.reason })
    : error;
}

function outcomeOf(error: unknown): AuditOutcome {
  if (!(error instanceof ApiError)) return 'failed';
  const reason = String(error.extensions?.reason ?? '');
  return error.status >= 500 || HOST_FAILURE_REASONS.has(reason) ? 'failed' : 'refused';
}

async function auditFailure(
  action: 'release.install' | 'release.rollback',
  actor: string,
  detail: Record<string, unknown>,
  error: unknown,
): Promise<void> {
  const reason = error instanceof ApiError ? String(error.extensions?.reason ?? error.name) : 'internal';
  const message = error instanceof Error ? error.message : String(error);
  await audit({ actor, action, outcome: outcomeOf(error), detail: { ...detail, reason, message } });
}
