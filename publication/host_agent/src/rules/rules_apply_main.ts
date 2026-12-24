/**
 * ROOT'S RULES APPLIER — entrypoint for `dedalo-pubhost-rules-<instance>.service`
 * (SEC7-008 / SEC7-042 / SEC7-044).
 *
 * Security boundary:
 *   - Reads ONLY root-written `config.json` (passed via `--config <path>`).
 *   - Reads candidate `<stagingDir>/candidate.<server>.conf` through `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`,
 *     requiring a regular file owned by `agentUid`, <= `MAX_RULES_BYTES`, with no NUL bytes.
 *   - Re-validates the candidate with root's own `stampedHash()` and `refuseDirectives(server, text, mediaRoot)`.
 *   - Acquires host `web.lock`, applies via `runTxn` into root-owned `liveDir`.
 *   - In media-backend mode (`backendConfig !== null`), executes configtest dropped to
 *     `backendUid`/`backendGid` — NEVER uid 0.
 *   - A live include or a `.prev` root did not write (the agent wrote its own before root's applier existed),
 *     or that fails root's own check, counts as absent: never `unchanged`, never restored (RDA-455).
 *   - Atomically writes `result.json` (0644) into root-owned `resultDir` (never into `stagingDir`).
 *
 * ZERO-DEPENDENCY CLOSURE: `src/provision/rules_applier.ts` `RULES_APPLIER_FILES`.
 */
import {
  closeSync,
  existsSync,
  constants as FS,
  fchownSync,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { rulesApplierExec } from '../exec';
import { flockIo } from '../provision/flock';
import { acquireHostLockAsync, LockBusy, type LockHandle, type LockIo } from '../provision/lock';
import { writeAllSync } from '../write_all';
import { refuseDirectives, stampedHash } from './directives';
import { configtestLine, runTxn, type TxnExec, type TxnOutcome, type TxnPaths, type TxnRollback, txnOutput, txnPaths } from './txn';

export const RULES_FILE_PREFIX = 'dedalo_media_publication';
export const RULES_RESULT_FILE = 'result.json';
export const RULES_REQUEST_FILE = 'request.json';
export const RULES_CANDIDATE_PREFIX = 'candidate';
export const MAX_RULES_BYTES = 256 * 1024;
const CONFIG_MAX_BYTES = 64 * 1024;
const REQUEST_MAX_BYTES = 1024;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const NONCE_PATTERN = /^[0-9a-f]{32}$/;

export interface RulesApplierConfig {
  readonly v: 1;
  readonly instance: string;
  readonly server: 'apache' | 'nginx';
  readonly webUnit: string;
  readonly configtestBin: string;
  readonly mediaRoot: string | null;
  readonly agentUid: number;
  readonly liveDir: string;
  /** Root-owned 0755 directory where `result.json` is written (agent-readable even in media-backend mode). */
  readonly resultDir?: string;
  readonly stagingDir: string;
  readonly locksDir: string;
  readonly backendConfig: string | null;
  readonly backendUid: number | null;
  readonly backendGid: number | null;
  readonly backendGroupGid: number | null;
  readonly fileMode: number;
}

export type RulesApplyOutcome =
  | 'applied'
  | 'unchanged'
  | 'refused'
  | 'host_busy'
  | 'lock_missing'
  | 'configtest_failed'
  | 'reload_failed'
  | 'write_failed';

export interface RulesApplyResult {
  readonly v: 1;
  readonly at: string;
  readonly nonce?: string;
  readonly outcome: RulesApplyOutcome;
  readonly hash: string | null;
  /**
   * The stamp of the include the web server holds LOADED once this run ended (null: none, or a reload
   * is pending). The media backend's directory is closed to the agent, so this is where it reads it.
   */
  readonly loaded?: string | null;
  /** The directory `loaded` is about: a later provision may give the instance another one (RDA-796). */
  readonly live_dir?: string;
  readonly reason: string | null;
  readonly detail: string | null;
  readonly replaced?: boolean;
  readonly restored?: string;
  readonly configtest?: { readonly code: number; readonly line: number | null };
  readonly configtest_after_restore?: { readonly code: number };
  readonly reload?: { readonly code: number };
  readonly active?: boolean | null;
  /**
   * The web server died at the reload and the include was ROLLED BACK (txn.ts): what stands now —
   * `active`, the server is up again on the restored state. `restored` says which state that is.
   */
  readonly rollback?: { readonly configtest: number; readonly restart: number | null; readonly active: boolean };
}

export interface RulesApplierDeps {
  readonly config: RulesApplierConfig;
  readonly lockIo: LockIo;
  readonly exec: TxnExec;
  /** Who writes the live include: root (0). The gates, which are not root, name their own uid. */
  readonly rootUid?: number;
  now(): Date;
  log(line: string): void;
}

/** Read a single regular file without following symlinks or blocking on FIFOs/devices. */
function readRegularFile(
  path: string,
  maxBytes: number,
  expectedUid?: number,
): { ok: true; text: string } | { ok: false; why: string } {
  let fd: number;
  try {
    fd = openSync(path, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'error';
    return { ok: false, why: `cannot open candidate (${code})` };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { ok: false, why: 'candidate is not a regular file' };
    if (expectedUid !== undefined && st.uid !== expectedUid) {
      return { ok: false, why: `candidate is owned by uid ${st.uid}, expected ${expectedUid}` };
    }
    if (st.size > maxBytes) return { ok: false, why: `candidate exceeds ${maxBytes} bytes` };
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { ok: false, why: `candidate exceeds ${maxBytes} bytes` };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { ok: true, text: Buffer.concat(chunks, total).toString('utf8') };
  } finally {
    closeSync(fd);
  }
}

function writeAtomic(path: string, text: string, mode: number, gid?: number | null): void {
  const tmp = `${path}.tmp`;
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, mode);
  try {
    writeAllSync(fd, text);
    if (gid !== undefined && gid !== null) fchownSync(fd, 0, gid);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw error;
  }
  closeSync(fd);
  renameSync(tmp, path);
  const dirFd = openSync(dirname(path), FS.O_RDONLY);
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

function readRequestNonce(cfg: RulesApplierConfig): string | undefined {
  const raw = readRegularFile(join(cfg.stagingDir, RULES_REQUEST_FILE), REQUEST_MAX_BYTES, cfg.agentUid);
  if (!raw.ok) return undefined;
  try {
    const parsed = JSON.parse(raw.text) as { v?: unknown; nonce?: unknown };
    return parsed.v === 1 && typeof parsed.nonce === 'string' && NONCE_PATTERN.test(parsed.nonce)
      ? parsed.nonce
      : undefined;
  } catch {
    return undefined;
  }
}

function writeResult(
  deps: RulesApplierDeps,
  result: Finding,
  nonce?: string,
): RulesApplyResult {
  const cfg = deps.config;
  const full: RulesApplyResult = {
    v: 1,
    at: deps.now().toISOString(),
    ...(nonce === undefined ? {} : { nonce }),
    ...result,
    loaded: loadedRulesHash(livePaths(cfg), trustsOf(deps)),
    live_dir: cfg.liveDir,
  };
  writeAtomic(join(cfg.resultDir ?? cfg.liveDir, RULES_RESULT_FILE), `${JSON.stringify(full, null, 2)}\n`, 0o644);
  return full;
}

export function candidatePath(stagingDir: string, server: 'apache' | 'nginx'): string {
  return join(stagingDir, `${RULES_CANDIDATE_PREFIX}.${server}.conf`);
}

export function liveRulesPath(liveDir: string, server: 'apache' | 'nginx'): string {
  return join(liveDir, `${RULES_FILE_PREFIX}.${server}.conf`);
}

/**
 * The `# config-hash:` of the include the web server has LOADED, or null (none, a reload is pending, or
 * the file there is not one `trusts` accepts: whatever it holds, root never loaded it as the rules).
 */
export function loadedRulesHash(paths: TxnPaths, trusts: (uid: number, bytes: Buffer) => boolean): string | null {
  if (existsSync(paths.pending)) return null;
  let fd: number;
  try {
    fd = openSync(paths.live, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    const bytes = st.isFile() ? readFileSync(fd) : null;
    return bytes !== null && trusts(st.uid, bytes) ? stampedHash(bytes.toString('utf8')) : null;
  } finally {
    closeSync(fd);
  }
}

/** Root's own file, passing root's own check: the only include this applier keeps, reports or puts back. */
function trustsOf(deps: RulesApplierDeps): (uid: number, bytes: Buffer) => boolean {
  const { server, mediaRoot } = deps.config;
  return (uid, bytes) => uid === (deps.rootUid ?? 0) && refuseDirectives(server, bytes.toString('utf8'), mediaRoot) === null;
}

type Finding = Omit<RulesApplyResult, 'v' | 'at' | 'nonce' | 'loaded' | 'live_dir'>;

function refused(reason: string, detail: string, hash: string | null = null): { readonly finding: Finding } {
  return { finding: { outcome: 'refused', hash, reason, detail } };
}

/** The staged candidate, judged by root's own checks: its text and stamp, or the refusal. */
function judgeCandidate(cfg: RulesApplierConfig): { readonly text: string; readonly hash: string } | { readonly finding: Finding } {
  const candidate = readRegularFile(candidatePath(cfg.stagingDir, cfg.server), MAX_RULES_BYTES, cfg.agentUid);
  if (!candidate.ok) return refused('candidate_invalid', candidate.why);
  const text = candidate.text;
  if (text.includes('\0')) return refused('rules_nul_byte', 'the include contains a NUL byte');
  const hash = stampedHash(text);
  if (hash === null || !HASH_PATTERN.test(hash)) {
    return refused('stamp_missing', 'the include must carry exactly one `# config-hash: <64 hex>` line in its leading comment block');
  }
  const directive = refuseDirectives(cfg.server, text, cfg.mediaRoot);
  if (directive !== null) return refused('directive_refused', `line ${directive.line}: '${directive.directive}' — ${directive.why}`, hash);
  return { text, hash };
}

type ReloadFailed = Extract<TxnOutcome, { result: 'reload_failed' }>;

/** RDA-411: the reload killed the web server and root undid the change — the answer and the journal say so. */
function rolledBackFinding(cfg: RulesApplierConfig, hash: string, outcome: ReloadFailed, back: TxnRollback, log: RulesApplierDeps['log']): Finding {
  const restart = back.restart === null ? null : back.restart.code;
  const state = back.restored === 'previous' ? 'the previous include was put back' : 'the include was removed';
  log(
    `[rules-apply] ${cfg.webUnit} was down after a reload that returned 0; ${state}, configtest exit ${back.configtest.code}, ` +
      `restart ${restart === null ? 'not attempted' : `exit ${restart}`}, active ${String(back.active)}:\n${txnOutput(back.restart ?? back.configtest)}`,
  );
  return {
    outcome: 'reload_failed',
    hash,
    reason: 'reload_failed',
    detail: `${cfg.webUnit} went down when it reloaded the include; ${state} and ${
      back.active ? `${cfg.webUnit} was restarted: it runs again, without the new include` : `${cfg.webUnit} is STILL DOWN: an operator must start it`
    }`,
    restored: back.restored,
    configtest: { code: outcome.configtest.code, line: null },
    reload: { code: outcome.reload.code },
    active: back.active,
    rollback: { configtest: back.configtest.code, restart, active: back.active },
  };
}

/** What a finished transaction says, as the result's fields; its output goes to the journal. */
function findingOf(cfg: RulesApplierConfig, live: string, hash: string, outcome: TxnOutcome, log: RulesApplierDeps['log']): Finding {
  if (outcome.result === 'unchanged') return { outcome: 'unchanged', hash, reason: null, detail: null };
  if (outcome.result === 'applied') return { outcome: 'applied', hash, reason: null, detail: null, replaced: outcome.replaced };
  if (outcome.result === 'configtest_failed') {
    const line = configtestLine(outcome.configtest, live);
    log(
      `[rules-apply] ${cfg.server} configtest refused (exit ${outcome.configtest.code}); ${outcome.restored}:\n` +
        `${txnOutput(outcome.configtest)}\n[rules-apply] after restore (exit ${outcome.after.code}):\n${txnOutput(outcome.after)}`,
    );
    return {
      outcome: 'configtest_failed',
      hash,
      reason: 'configtest_failed',
      detail: `${cfg.server} configtest refused the include${line === null ? '' : ` at line ${line}`}`,
      restored: outcome.restored,
      configtest: { code: outcome.configtest.code, line },
      configtest_after_restore: { code: outcome.after.code },
    };
  }
  if (outcome.rollback !== undefined) return rolledBackFinding(cfg, hash, outcome, outcome.rollback, log);
  log(`[rules-apply] reload ${cfg.webUnit} failed (exit ${outcome.reload.code}, active ${String(outcome.active)}):\n${txnOutput(outcome.reload)}`);
  return {
    outcome: 'reload_failed',
    hash,
    reason: 'reload_failed',
    detail: `reloading ${cfg.webUnit} failed`,
    configtest: { code: outcome.configtest.code, line: null },
    reload: { code: outcome.reload.code },
    active: outcome.active,
  };
}

/**
 * The transaction, in a directory `provision apply` made and owns (`<state>/rules`, or the media
 * backend's `publication/` root:<backend group> 02750): never created here. The unit runs with
 * RestrictSUIDSGID=yes, whose filter answers EPERM to any mkdir naming the setgid bit, even on a
 * directory that exists (measured, systemd 257). A filesystem fault is a typed result too: an agent
 * that finds none can only say that root answered nothing.
 */
async function transact(deps: RulesApplierDeps, text: string, hash: string): Promise<Finding> {
  const cfg = deps.config;
  const paths = livePaths(cfg);
  try {
    const outcome = await runTxn(paths, Buffer.from(text, 'utf8'), deps.exec, { fileMode: cfg.fileMode, marker: hash, trusts: trustsOf(deps) });
    return findingOf(cfg, paths.live, hash, outcome, deps.log);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    deps.log(`[rules-apply] the include could not be written: ${why}`);
    return { outcome: 'write_failed', hash, reason: 'reload_failed', detail: `the include could not be written: ${why}` };
  }
}

function livePaths(cfg: RulesApplierConfig): TxnPaths {
  return txnPaths(cfg.liveDir, liveRulesPath(cfg.liveDir, cfg.server));
}

/** Execute one validated rules apply run as root. */
export async function runRulesApply(deps: RulesApplierDeps): Promise<RulesApplyResult> {
  const cfg = deps.config;
  const nonce = readRequestNonce(cfg);
  const candidate = judgeCandidate(cfg);
  if ('finding' in candidate) return writeResult(deps, candidate.finding, nonce);

  let lock: LockHandle;
  try {
    lock = await acquireHostLockAsync('web', { dir: cfg.locksDir, io: deps.lockIo, uid: 0, gid: null, create: false });
  } catch (error) {
    const busy = error instanceof LockBusy;
    deps.log(`[rules-apply] ${error instanceof Error ? error.message : String(error)}`);
    return writeResult(deps, {
      outcome: busy ? 'host_busy' : 'lock_missing',
      hash: candidate.hash,
      reason: busy ? 'host_busy' : 'host_lock_missing',
      detail: error instanceof Error ? error.message : String(error),
    }, nonce);
  }
  try {
    return writeResult(deps, await transact(deps, candidate.text, candidate.hash), nonce);
  } finally {
    lock.release();
  }
}

export function exitCodeOf(result: RulesApplyResult): number {
  return result.outcome === 'applied' || result.outcome === 'unchanged' ? 0 : 1;
}

export function isValidConfig(value: unknown): value is RulesApplierConfig {
  if (typeof value !== 'object' || value === null) return false;
  const c = value as Record<string, unknown>;
  return (
    c.v === 1 &&
    typeof c.instance === 'string' &&
    (c.server === 'apache' || c.server === 'nginx') &&
    typeof c.webUnit === 'string' &&
    typeof c.configtestBin === 'string' &&
    (c.mediaRoot === null || typeof c.mediaRoot === 'string') &&
    Number.isInteger(c.agentUid) &&
    (c.agentUid as number) >= 0 &&
    typeof c.liveDir === 'string' &&
    (c.resultDir === undefined || typeof c.resultDir === 'string') &&
    typeof c.stagingDir === 'string' &&
    typeof c.locksDir === 'string' &&
    (c.backendConfig === null || typeof c.backendConfig === 'string') &&
    (c.backendUid === null || (Number.isInteger(c.backendUid) && (c.backendUid as number) >= 0)) &&
    (c.backendGid === null || (Number.isInteger(c.backendGid) && (c.backendGid as number) >= 0)) &&
    (c.backendConfig === null ||
      (typeof c.backendUid === 'number' && c.backendUid > 0 && typeof c.backendGid === 'number' && c.backendGid > 0)) &&
    (c.backendGroupGid === null || (Number.isInteger(c.backendGroupGid) && (c.backendGroupGid as number) >= 0)) &&
    Number.isInteger(c.fileMode)
  );
}

/** The entry's config: a regular file `trustedUid` wrote (root's, in production), whole JSON, every field known. */
export function readApplierConfig(path: string, trustedUid: number): { ok: true; config: RulesApplierConfig } | { ok: false; why: string } {
  const raw = readRegularFile(path, CONFIG_MAX_BYTES, trustedUid);
  if (!raw.ok) return raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.text);
  } catch {
    return { ok: false, why: 'malformed JSON' };
  }
  return isValidConfig(parsed) ? { ok: true, config: parsed } : { ok: false, why: 'schema check failed' };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--config');
  const configPath = idx === -1 ? undefined : args[idx + 1];
  if (!configPath) {
    console.error('[rules-apply] usage: rules_apply_main.ts --config <path>');
    process.exit(2);
  }
  const read = readApplierConfig(configPath, 0);
  if (!read.ok) {
    console.error(`[rules-apply] invalid config: ${read.why}`);
    process.exit(2);
  }
  const cfg = read.config;
  const exec = rulesApplierExec({
    server: cfg.server,
    webUnit: `${cfg.webUnit}.service`,
    configtestBin: cfg.configtestBin,
    backendConfig: cfg.backendConfig,
    backendUid: cfg.backendUid,
    backendGid: cfg.backendGid,
  });
  const result = await runRulesApply({
    config: cfg,
    lockIo: flockIo(),
    exec,
    now: () => new Date(),
    log: line => console.error(line),
  });
  process.exit(exitCodeOf(result));
}
