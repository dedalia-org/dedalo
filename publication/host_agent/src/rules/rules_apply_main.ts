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
 *   - Atomically writes `result.json` (0644) into root-owned `liveDir` (never into `stagingDir`).
 *
 * ZERO-DEPENDENCY CLOSURE: `src/provision/rules_applier.ts` `RULES_APPLIER_FILES`.
 */
import {
  closeSync,
  constants as FS,
  fchownSync,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { rulesApplierExec } from '../exec';
import { flockIo } from '../provision/flock';
import { acquireHostLockAsync, LockBusy, type LockHandle, type LockIo } from '../provision/lock';
import { refuseDirectives, stampedHash } from './directives';
import { configtestLine, runTxn, type TxnExec, txnOutput, txnPaths } from './txn';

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
  | 'reload_failed';

export interface RulesApplyResult {
  readonly v: 1;
  readonly at: string;
  readonly nonce?: string;
  readonly outcome: RulesApplyOutcome;
  readonly hash: string | null;
  readonly reason: string | null;
  readonly detail: string | null;
  readonly replaced?: boolean;
  readonly restored?: string;
  readonly configtest?: { readonly code: number; readonly line: number | null };
  readonly configtest_after_restore?: { readonly code: number };
  readonly reload?: { readonly code: number };
  readonly active?: boolean | null;
}

export interface RulesApplierDeps {
  readonly config: RulesApplierConfig;
  readonly lockIo: LockIo;
  readonly exec: TxnExec;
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
    const data = Buffer.from(text, 'utf8');
    let written = 0;
    while (written < data.length) {
      written += writeSync(fd, data, written, data.length - written);
    }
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
  cfg: RulesApplierConfig,
  now: () => Date,
  result: Omit<RulesApplyResult, 'v' | 'at' | 'nonce'>,
  nonce?: string,
): RulesApplyResult {
  const full: RulesApplyResult = {
    v: 1,
    at: now().toISOString(),
    ...(nonce === undefined ? {} : { nonce }),
    ...result,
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

/** Execute one validated rules apply run as root. */
export async function runRulesApply(deps: RulesApplierDeps): Promise<RulesApplyResult> {
  const cfg = deps.config;
  const nonce = readRequestNonce(cfg);
  const candidate = readRegularFile(candidatePath(cfg.stagingDir, cfg.server), MAX_RULES_BYTES, cfg.agentUid);
  if (!candidate.ok) {
    return writeResult(cfg, deps.now, {
      outcome: 'refused',
      hash: null,
      reason: 'candidate_invalid',
      detail: candidate.why,
    }, nonce);
  }
  const text = candidate.text;
  if (text.includes('\0')) {
    return writeResult(cfg, deps.now, {
      outcome: 'refused',
      hash: null,
      reason: 'rules_nul_byte',
      detail: 'the include contains a NUL byte',
    }, nonce);
  }
  const hash = stampedHash(text);
  if (hash === null || !HASH_PATTERN.test(hash)) {
    return writeResult(cfg, deps.now, {
      outcome: 'refused',
      hash: null,
      reason: 'stamp_missing',
      detail: 'the include must carry exactly one `# config-hash: <64 hex>` line in its leading comment block',
    }, nonce);
  }
  const refused = refuseDirectives(cfg.server, text, cfg.mediaRoot);
  if (refused !== null) {
    return writeResult(cfg, deps.now, {
      outcome: 'refused',
      hash,
      reason: 'directive_refused',
      detail: `line ${refused.line}: '${refused.directive}' — ${refused.why}`,
    }, nonce);
  }

  let lock: LockHandle;
  try {
    lock = await acquireHostLockAsync('web', { dir: cfg.locksDir, io: deps.lockIo, uid: 0, gid: null, create: false });
  } catch (error) {
    const busy = error instanceof LockBusy;
    deps.log(`[rules-apply] ${error instanceof Error ? error.message : String(error)}`);
    return writeResult(cfg, deps.now, {
      outcome: busy ? 'host_busy' : 'lock_missing',
      hash,
      reason: busy ? 'host_busy' : 'host_lock_missing',
      detail: error instanceof Error ? error.message : String(error),
    }, nonce);
  }

  try {
    const paths = txnPaths(cfg.liveDir, liveRulesPath(cfg.liveDir, cfg.server));
    const outcome = await runTxn(paths, Buffer.from(text, 'utf8'), deps.exec, {
      fileMode: cfg.fileMode,
      dirMode: cfg.backendGroupGid !== null ? 0o2750 : 0o755,
      marker: hash,
    });
    if (outcome.result === 'unchanged') {
      return writeResult(cfg, deps.now, { outcome: 'unchanged', hash, reason: null, detail: null }, nonce);
    }
    if (outcome.result === 'configtest_failed') {
      const line = configtestLine(outcome.configtest, paths.live);
      deps.log(
        `[rules-apply] ${cfg.server} configtest refused (exit ${outcome.configtest.code}); ${outcome.restored}:\n` +
          `${txnOutput(outcome.configtest)}\n[rules-apply] after restore (exit ${outcome.after.code}):\n${txnOutput(outcome.after)}`,
      );
      return writeResult(cfg, deps.now, {
        outcome: 'configtest_failed',
        hash,
        reason: 'configtest_failed',
        detail: `${cfg.server} configtest refused the include${line === null ? '' : ` at line ${line}`}`,
        restored: outcome.restored,
        configtest: { code: outcome.configtest.code, line },
        configtest_after_restore: { code: outcome.after.code },
      }, nonce);
    }
    if (outcome.result === 'reload_failed') {
      deps.log(`[rules-apply] reload ${cfg.webUnit} failed (exit ${outcome.reload.code}, active ${String(outcome.active)}):\n${txnOutput(outcome.reload)}`);
      return writeResult(cfg, deps.now, {
        outcome: 'reload_failed',
        hash,
        reason: 'reload_failed',
        detail: `reloading ${cfg.webUnit} failed`,
        configtest: { code: outcome.configtest.code, line: null },
        reload: { code: outcome.reload.code },
        active: outcome.active,
      }, nonce);
    }
    return writeResult(cfg, deps.now, {
      outcome: 'applied',
      hash,
      reason: null,
      detail: null,
      replaced: outcome.replaced,
    }, nonce);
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

if (import.meta.main) {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--config');
  const configPath = idx === -1 ? undefined : args[idx + 1];
  if (!configPath) {
    console.error('[rules-apply] usage: rules_apply_main.ts --config <path>');
    process.exit(2);
  }
  const raw = readRegularFile(configPath, CONFIG_MAX_BYTES, 0);
  if (!raw.ok) {
    console.error(`[rules-apply] invalid config: ${raw.why}`);
    process.exit(2);
  }
  let parsedCfg: unknown;
  try {
    parsedCfg = JSON.parse(raw.text);
  } catch {
    console.error('[rules-apply] invalid config: malformed JSON');
    process.exit(2);
  }
  if (!isValidConfig(parsedCfg)) {
    console.error('[rules-apply] invalid config: schema check failed');
    process.exit(2);
  }
  const cfg = parsedCfg;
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
