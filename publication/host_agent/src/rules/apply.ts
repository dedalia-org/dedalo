/**
 * rules.apply — install the generated publication-host media include (spec §6, §5.1).
 *
 * ONE TRANSACTION ON THE FILESYSTEM, and the order is the property:
 *
 *   check the request (shape, stamp, DIRECTIVE ALLOWLIST) → write `<live>.new` (0640,
 *   fsynced) → keep the last LOADED include as `<live>.prev` → mark `<live>.reload-pending`
 *   → atomic rename `.new` → live → configtest → reload → active poll → clear the marker.
 *
 * THE ALLOWLIST IS WHAT KEEPS THIS A NON-ROOT DOOR. Root parses the include (its
 * oneshot's configtest and reload), and the stamp check below proves nothing about content
 * (any caller can compute a matching stamp). So every directive is checked against
 * ./directives.ts BEFORE a byte is written or a command runs: no LoadModule, no Include, no
 * log directive, no piped value, no path outside MEDIA_ROOT.
 *
 * A failed configtest puts the `.prev` bytes back (or removes the file when there was none),
 * clears the marker, re-runs configtest and reports BOTH exit codes. It NEVER reloads: the
 * web server keeps serving the configuration it already has in memory, and the disk is back
 * to it.
 *
 * `.prev` IS THE LAST INCLUDE THE WEB SERVER LOADED, not the last file on disk. The
 * reload-pending marker is what makes that true: it is written BEFORE the swap, removed only
 * after a successful reload or a restore, and while it exists `.prev` is not rotated. A
 * failed reload followed by another apply therefore restores the include that is actually
 * loaded, never the one that never was.
 *
 * RELOAD FAILURE KEEPS THE NEW FILE: it passed configtest, so the disk holds the desired
 * state. The marker stays and the error reports it. A reload that returned 0 but left WEB_UNIT
 * DOWN (the active poll, rules/txn.ts — with the media backend that unit is the WORK instance's
 * own httpd) is a reload failure too (RCZ-198), never answered `reloaded: true` — and root UNDOES it: its
 * oneshot puts the last loaded include back and restarts the unit (rules/txn.ts rollBack). The answer and
 * the audit line then say what was restored and whether the server is up (RDA-411); they claim no applied
 * hash and no pending reload, which would send the operator to re-apply the include that killed it. `appliedRulesHash()` answers null while
 * the marker exists ("applied" means LOADED), so the panel sees a mismatch and re-pushes.
 *
 * IDEMPOTENT RE-APPLY: live bytes identical to the request AND no marker → no write, no
 * configtest, no reload, and still `{ hash, reloaded: true }`. `reloaded: true` is an
 * invariant, not an event: the web server has been reloaded successfully with exactly this
 * include, by this call or by the apply that wrote it. Same stamp with different bytes is
 * NOT idempotent: a hand-edited include carrying a copied stamp is repaired, not trusted.
 *
 * WHAT GOES OVER THE WIRE: machine fields only (exit codes, the include line a configtest
 * names, hashes, booleans). Configtest/reload OUTPUT carries absolute config paths and
 * included file contents, so it goes to the journal (console.error) and the audit line,
 * never into a problem body — a 422 detail is not scrubbed, and a 5xx scrub covers only
 * `detail`, never extensions.
 *
 * Every outcome is audited: action `rules.apply`, outcome ok | refused | failed, and the
 * finer result (applied, unchanged, refused, host_busy, configtest_failed, reload_failed) in detail.
 *
 * THE TRANSACTION IS src/rules/txn.ts (shared with root's host-map renderer), run under the
 * HOST WEB LOCK (spec S12, src/provision/lock.ts): every configtest+reload on this host is
 * serialized, so two instances never reload the same web server over each other's half-written
 * file. On a provisioned host ROOT's oneshot runs it and takes the lock (SEC7-063: root:root, the
 * agent cannot open it): a missing file is `host_lock_missing` (run `provision apply`), a holder
 * past 30 s is `host_busy` (503).
 */

import { randomBytes } from 'node:crypto';
import { existsSync, constants as FS, lstatSync, readFileSync } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { type AuditOutcome, audit } from '../audit';
import { config } from '../config';
import { HostActionFailedError, type ReasonCode, RefusedError } from '../errors';
import { exec } from '../exec';
import { RULES_STAGING_DIR } from '../instance/roots';
import { flockIo } from '../provision/flock';
import { HOST_BASE } from '../provision/layout';
import { acquireHostLockAsync, LockBusy, type LockHandle, type LockIo } from '../provision/lock';
import { refuseDirectives, stampedHash } from './directives';
import {
  loadedRulesHash,
  RULES_CANDIDATE_PREFIX,
  RULES_REQUEST_FILE,
  RULES_RESULT_FILE,
  type RulesApplyResult,
} from './rules_apply_main';
import { configtestLine, runTxn, type TxnPaths, txnOutput, txnPaths } from './txn';

export { configtestLine, stampedHash };

export interface RulesApplyRequest {
  server: 'apache' | 'nginx';
  text: string;
  hash: string;
  actor: string;
}

/** The largest include accepted, in UTF-8 bytes. A real one is a few KiB. */
export const MAX_RULES_BYTES = 256 * 1024;

/** `<STATE_ROOT>/rules/<RULES_FILE_PREFIX>.<server>.conf` is the include the vhost Includes. */
export const RULES_FILE_PREFIX = 'dedalo_media_publication';

const HASH_PATTERN = /^[0-9a-f]{64}$/;

export type RulesPaths = TxnPaths;

export function rulesPaths(
  server: 'apache' | 'nginx' = config.WEB_SERVER,
  cfg: Pick<typeof config, 'STATE_ROOT' | 'RULES_DIR'> = config,
): RulesPaths {
  // A media backend loads the include from its own rules directory (config.ts MEDIA_WEB_CONFIG).
  const dir = cfg.RULES_DIR ?? join(cfg.STATE_ROOT, 'rules');
  return txnPaths(dir, join(dir, `${RULES_FILE_PREFIX}.${server}.conf`));
}

/* ── the host seams (spec §13.2: every path a parameter; production = layout.ts constants) ── */

/** What the rules commands touch outside the agent's own state root. */
export interface RulesDeps {
  /** config.INSTANCE / WEB_SERVER / NGINX_MAP_MODE — facts, so a gate can model an nginx conf_d host. */
  readonly instance: string;
  readonly webServer: 'apache' | 'nginx';
  readonly nginxMapMode: 'conf_d' | 'none';
  /** flock(2) through bun:ffi (src/provision/flock.ts); a fake in the tests. */
  readonly lockIo: LockIo;
  /** `<host base>/locks` (HOST_LOCKS_DIR). */
  readonly locksDir: string;
  /**
   * The uid the lock file must belong to: root (0) — root creates it, an agent never does.
   * The ONE exception is a scratch host base under NODE_ENV=test (a drill running as a plain
   * user, see productionDeps); a production agent always requires root's file.
   */
  readonly lockUid: number;
  /**
   * The uid whose live include counts as applied rules: root (0), who writes it. Under NODE_ENV=test (the
   * suite and the drills, never root) this process, whose direct transaction wrote it.
   */
  readonly rootUid: number;
  /** `<host base>/nginx_map` (HOST_NGINX_MAP_DIR). */
  readonly nginxMapDir: string;
  /** This process's uid (the owner its own contribution must carry). */
  readonly uid: number;
  /** lstat facts of a path, never followed; null when absent. The tests model foreign uids here. */
  lstat(path: string): { readonly type: 'file' | 'dir' | 'symlink' | 'other'; readonly uid: number } | null;
  readonly useOneshot?: boolean;
}

function lstatFacts(path: string): ReturnType<RulesDeps['lstat']> {
  try {
    const st = lstatSync(path);
    const type = st.isSymbolicLink() ? 'symlink' : st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other';
    return { type, uid: st.uid };
  } catch {
    return null;
  }
}

function productionDeps(): RulesDeps {
  const base = config.HOST_BASE ?? HOST_BASE;
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  // A drill (NODE_ENV=test, a scratch HOST_BASE, no root) plants its own lock file; nothing else
  // relaxes the owner check — production never runs NODE_ENV=test (src/config.ts).
  const scratchLocks = config.NODE_ENV === 'test' && config.HOST_BASE !== undefined;
  return Object.freeze({
    instance: config.INSTANCE,
    webServer: config.WEB_SERVER,
    nginxMapMode: config.NGINX_MAP_MODE,
    lockIo: flockIo(),
    locksDir: join(base, 'locks'),
    lockUid: scratchLocks ? uid : 0,
    rootUid: config.NODE_ENV === 'test' ? uid : 0,
    nginxMapDir: join(base, 'nginx_map'),
    uid,
    lstat: lstatFacts,
  });
}

let currentDeps: RulesDeps | null = null;

/** The deps every rules command uses: the test stand-in when installed, else the host's. */
export function rulesDeps(): RulesDeps {
  if (currentDeps === null) currentDeps = productionDeps();
  return currentDeps;
}

/** Install stand-ins for the suite; returns the restore. Refuses outside NODE_ENV=test. */
export function setRulesDepsForTests(standIn: RulesDeps): () => void {
  if (config.NODE_ENV !== 'test') throw new Error(`setRulesDepsForTests refused: NODE_ENV is '${config.NODE_ENV}', not 'test'.`);
  const previous = currentDeps;
  currentDeps = standIn;
  return () => {
    currentDeps = previous;
  };
}

/**
 * The host web lock, async (the wait never blocks a request), for a transaction run in THIS process
 * (no root oneshot); opened read-only, never created. A missing lock file or a holder past the wait is a typed 503.
 */
export async function withHostWebLock<T>(deps: RulesDeps, run: () => Promise<T>): Promise<T> {
  let handle: LockHandle;
  try {
    handle = await acquireHostLockAsync('web', { dir: deps.locksDir, io: deps.lockIo, uid: deps.lockUid, gid: null, create: false });
  } catch (error) {
    if (error instanceof LockBusy) {
      throw new HostActionFailedError(
        `the host web lock is held (${error.message}); every configtest and reload on this host waits for it — retry`,
        'host_busy',
        { holder_pids: error.holder.pids ?? [] },
      );
    }
    throw new HostActionFailedError(
      `the host web lock cannot be opened (${error instanceof Error ? error.message : String(error)}); run 'provision apply' for this instance on the host`,
      'host_lock_missing',
    );
  }
  try {
    return await run();
  } finally {
    handle.release();
  }
}

/**
 * The `# config-hash:` of the include the web server has LOADED, or null (none, or reload pending).
 * With a media backend the include lies in a directory only root and the backend's group enter, and
 * this process is neither: root's record of its last run says it (`loaded` in result.json), when that run
 * was about this very directory: one before the backend was declared, or about another backend, says nothing here.
 */
export function appliedRulesHash(cfg: Pick<typeof config, 'STATE_ROOT' | 'RULES_DIR' | 'WEB_SERVER'> = config): string | null {
  if (cfg.RULES_DIR === undefined) return loadedRulesHash(rulesPaths(cfg.WEB_SERVER, cfg), isRoots);
  const last = readApplyResult([join(cfg.STATE_ROOT, 'rules')]);
  const recorded = last?.live_dir === cfg.RULES_DIR ? last?.loaded : null;
  return typeof recorded === 'string' && HASH_PATTERN.test(recorded) ? recorded : null;
}

/** Root's own file (RDA-455): an include this account owns is no applied rule, whatever stamp it carries — the panel pushes again. */
const isRoots = (uid: number): boolean => uid === rulesDeps().rootUid;

/** One apply at a time: this process is the only writer of `<STATE_ROOT>/rules` (D10). */
let tail: Promise<unknown> = Promise.resolve();

export function applyRules(req: RulesApplyRequest): Promise<{ hash: string; reloaded: true }> {
  const run = tail.then(
    () => applyRulesNow(req),
    () => applyRulesNow(req),
  );
  tail = run.catch(() => undefined);
  return run;
}

interface Refusal {
  reason: ReasonCode;
  detail: string;
  extensions?: Record<string, unknown>;
}

function refusal(req: RulesApplyRequest): Refusal | null {
  if (req.server !== config.WEB_SERVER) {
    return { reason: 'server_mismatch', detail: `this host runs ${config.WEB_SERVER}, not ${req.server}` };
  }
  if (!HASH_PATTERN.test(req.hash)) return { reason: 'hash_invalid', detail: 'hash must be 64 lowercase hex characters' };
  if (Buffer.byteLength(req.text, 'utf8') > MAX_RULES_BYTES) {
    return { reason: 'rules_too_large', detail: `the include exceeds ${MAX_RULES_BYTES} bytes` };
  }
  if (req.text.includes('\0')) return { reason: 'rules_nul_byte', detail: 'the include contains a NUL byte' };
  const stamped = stampedHash(req.text);
  if (stamped === null) {
    return {
      reason: 'stamp_missing',
      detail: 'the include must carry exactly one `# config-hash: <64 hex>` line in its leading comment block',
    };
  }
  if (stamped !== req.hash) {
    return { reason: 'hash_mismatch', detail: `the include is stamped ${stamped}, the request names ${req.hash}` };
  }
  const refused = refuseDirectives(req.server, req.text, config.MEDIA_ROOT ?? null);
  if (refused !== null) {
    return {
      reason: 'directive_refused',
      detail: `line ${refused.line}: '${refused.directive}' — ${refused.why}`,
      extensions: { line: refused.line, directive: refused.directive },
    };
  }
  return null;
}

type RulesResult = 'refused' | 'unchanged' | 'applied' | 'host_busy' | 'configtest_failed' | 'reload_failed';

async function record(
  req: RulesApplyRequest,
  outcome: AuditOutcome,
  result: RulesResult,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await audit({
    actor: req.actor,
    action: 'rules.apply',
    outcome,
    detail: { result, server: req.server, hash: req.hash.slice(0, 64), ...detail },
  });
}

/** The file mode of the include and its companions (the web server's group reads it). */
const INCLUDE_MODE = 0o640;

async function stageCandidate(stagingDir: string, server: 'apache' | 'nginx', text: string): Promise<string> {
  await mkdir(stagingDir, { recursive: true, mode: 0o700 });
  const target = join(stagingDir, `${RULES_CANDIDATE_PREFIX}.${server}.conf`);
  const tmp = `${target}.tmp`;
  await rm(tmp, { force: true });
  const handle = await open(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(tmp, { force: true });
    throw error;
  }
  await handle.close();
  await rename(tmp, target);
  return target;
}

async function writeRequestNonce(stagingDir: string): Promise<string> {
  const nonce = randomBytes(16).toString('hex');
  await mkdir(stagingDir, { recursive: true, mode: 0o750 });
  const target = join(stagingDir, RULES_REQUEST_FILE);
  const tmp = `${target}.tmp`;
  await rm(tmp, { force: true });
  const handle = await open(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o640);
  try {
    await handle.writeFile(JSON.stringify({ v: 1, nonce }), 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(tmp, { force: true });
    throw error;
  }
  await handle.close();
  await rename(tmp, target);
  return nonce;
}

/** Root's result, from the first of `dirs` that holds a readable one. */
function readApplyResult(dirs: readonly string[]): RulesApplyResult | null {
  for (const dir of dirs) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, RULES_RESULT_FILE), 'utf8')) as RulesApplyResult;
      if (parsed && parsed.v === 1) return parsed;
    } catch {
      // absent or unreadable: try fallback
    }
  }
  return null;
}

/** Root's applier could not finish: the include never written, or written and not loaded. */
async function failedOneshot(req: RulesApplyRequest, res: RulesApplyResult): Promise<never> {
  if (res.outcome === 'write_failed') {
    await record(req, 'failed', 'reload_failed', { reason: res.outcome, detail: res.detail });
    throw new HostActionFailedError(res.detail ?? 'the include could not be written', 'reload_failed');
  }
  if (res.rollback !== undefined) {
    await record(req, 'failed', 'reload_failed', { reload: res.reload, restored: res.restored, rollback: res.rollback });
    throw new HostActionFailedError(res.detail ?? `${config.WEB_UNIT} went down at the reload; the include was rolled back`, 'reload_failed', {
      reload: res.reload,
      restored: res.restored,
      active: res.rollback.active,
    });
  }
  await record(req, 'failed', 'reload_failed', { reload: res.reload, active: res.active });
  throw new HostActionFailedError(
    res.detail ?? `reloading ${config.WEB_UNIT} failed`,
    'reload_failed',
    { applied_hash: req.hash, reload_pending: true, reload: res.reload },
  );
}

/** The idempotent fast path: ROOT's live include is exactly `text` and no reload is pending (no root spawn needed). */
function isLoaded(paths: RulesPaths, text: string): boolean {
  const live = lstatFacts(paths.live);
  if (existsSync(paths.pending) || live?.type !== 'file' || !isRoots(live.uid)) return false;
  try {
    return readFileSync(paths.live, 'utf8') === text;
  } catch {
    return false; // unreadable: root's oneshot decides
  }
}

async function applyRulesNow(req: RulesApplyRequest): Promise<{ hash: string; reloaded: true }> {
  const refused = refusal(req);
  if (refused) {
    await record(req, 'refused', 'refused', { reason: refused.reason, ...refused.extensions });
    throw new RefusedError(refused.detail, refused.reason, refused.extensions);
  }

  const paths = rulesPaths(req.server);
  const stagingDir = join(config.STATE_ROOT, RULES_STAGING_DIR);
  const liveDir = config.RULES_DIR ?? join(config.STATE_ROOT, 'rules');
  const resultDir = join(config.STATE_ROOT, 'rules');

  if (isLoaded(paths, req.text)) {
    await record(req, 'ok', 'unchanged');
    return { hash: req.hash, reloaded: true };
  }

  // Production path: stage in agent-owned rules_staging/ and delegate validation + configtest +
  // reload to root's dedalo-pubhost-rules-<instance>.service oneshot (SEC7-008/042/044).
  // Under NODE_ENV=test with an injected fake Exec (no systemd), keep exercising runTxn directly.
  const deps = rulesDeps();
  if (deps.useOneshot ?? config.NODE_ENV !== 'test') {
    const nonce = await writeRequestNonce(stagingDir);
    await stageCandidate(stagingDir, req.server, req.text);
    const start = await exec().startRulesApply();
    const res = readApplyResult([resultDir, liveDir]);
    if (res === null || res.nonce !== nonce) {
      await record(req, 'failed', 'reload_failed', { exit: start.code, stale: res !== null });
      throw new HostActionFailedError(
        res === null
          ? `root rules applier did not write a result (exit ${start.code})`
          : `root rules applier returned a stale result (exit ${start.code})`,
        'reload_failed',
      );
    }
    if (res.outcome === 'applied' || res.outcome === 'unchanged') {
      if (start.code !== 0 || res.hash !== req.hash) {
        await record(req, 'failed', 'reload_failed', { exit: start.code, hash_mismatch: res.hash !== req.hash });
        throw new HostActionFailedError(
          `root rules applier reported ${res.outcome} inconsistently (exit ${start.code})`,
          'reload_failed',
        );
      }
      await record(req, 'ok', res.outcome, res.replaced === undefined ? {} : { replaced: res.replaced });
      return { hash: req.hash, reloaded: true };
    }
    if (res.outcome === 'host_busy' || res.outcome === 'lock_missing') {
      await record(req, 'failed', 'host_busy', { reason: res.reason });
      throw new HostActionFailedError(res.detail ?? res.outcome, res.reason === 'host_busy' ? 'host_busy' : 'host_lock_missing');
    }
    if (res.outcome === 'refused') {
      await record(req, 'refused', 'refused', { reason: res.reason });
      throw new RefusedError(res.detail ?? 'refused by root rules applier', (res.reason ?? 'directive_refused') as ReasonCode);
    }
    if (res.outcome === 'configtest_failed') {
      await record(req, 'failed', 'configtest_failed', { restored: res.restored, configtest: res.configtest });
      throw new RefusedError(
        res.detail ?? `${config.WEB_SERVER} configtest refused the include`,
        'configtest_failed',
        { restored: res.restored, configtest: res.configtest, configtest_after_restore: res.configtest_after_restore },
      );
    }
    return failedOneshot(req, res);
  }

  let outcome: Awaited<ReturnType<typeof runTxn>>;
  try {
    outcome = await withHostWebLock(deps, () =>
      runTxn(paths, Buffer.from(req.text, 'utf8'), exec(), { fileMode: INCLUDE_MODE, dirMode: 0o750, marker: req.hash }),
    );
  } catch (error) {
    if (error instanceof HostActionFailedError) {
      await record(req, 'failed', 'host_busy', { reason: error.extensions?.reason ?? null });
    }
    throw error;
  }

  if (outcome.result === 'unchanged') {
    await record(req, 'ok', 'unchanged');
    return { hash: req.hash, reloaded: true };
  }
  if (outcome.result === 'configtest_failed') {
    const { configtest, after, restored } = outcome;
    const line = configtestLine(configtest, paths.live);
    console.error(
      `[rules.apply] ${config.WEB_SERVER} configtest refused the include (exit ${configtest.code}); ${restored}:\n` +
        `${txnOutput(configtest)}\n[rules.apply] configtest after restore (exit ${after.code}):\n${txnOutput(after)}`,
    );
    await record(req, 'failed', 'configtest_failed', {
      restored,
      configtest: { code: configtest.code, line, output: txnOutput(configtest) },
      configtest_after_restore: { code: after.code, output: txnOutput(after) },
    });
    throw new RefusedError(
      `${config.WEB_SERVER} configtest refused the include${line === null ? '' : ` at line ${line}`}; ${
        restored === 'previous' ? 'the previous include was restored' : 'the include was removed'
      }; nothing was reloaded. The full output is in the agent journal.`,
      'configtest_failed',
      {
        restored,
        configtest: { code: configtest.code, line },
        configtest_after_restore: { code: after.code },
      },
    );
  }
  if (outcome.result === 'reload_failed') {
    const { configtest, reload, active } = outcome;
    const down = reload.code === 0 && active === false; // RCZ-198: the reload returned 0 and the server died
    console.error(
      `[rules.apply] reloading ${config.WEB_UNIT} failed (exit ${reload.code}${down ? `, then ${config.WEB_UNIT} was found DOWN` : ''}):\n${txnOutput(reload)}`,
    );
    await record(req, 'failed', 'reload_failed', {
      configtest: { code: configtest.code },
      reload: { code: reload.code, output: txnOutput(reload) },
      active,
    });
    throw new HostActionFailedError(
      down
        ? `the include passed configtest and is in place, and the reload returned 0, but ${config.WEB_UNIT} is DOWN after it — an operator must restart it (the agent holds no restart grant)`
        : `the include passed configtest and is in place, but reloading ${config.WEB_UNIT} failed; re-apply to complete`,
      'reload_failed',
      { applied_hash: req.hash, reload_pending: true, reload: { code: reload.code } },
    );
  }
  await record(req, 'ok', 'applied', { replaced: outcome.replaced });
  return { hash: req.hash, reloaded: true };
}
