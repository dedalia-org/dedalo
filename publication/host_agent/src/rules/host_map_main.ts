/**
 * ROOT'S HOST-MAP RENDERER — the entry of the oneshot `dedalo-pubhost-map.service` (spec §13.5).
 *
 * ONE CODE VERSION RENDERS THE HOST MAP: root's copy under HOST_MAP_RENDERER_DIR, installed by
 * `provision apply` and never downgraded (src/provision/host_map_renderer.ts). Agents never write
 * the live file; they write `contrib/<instance>.json` and `systemctl start` this unit (their one
 * polkit pair), then answer from `result.json`.
 *
 * ONE RUN (no argument, no environment, `User=root`):
 *   1. take the HOST WEB LOCK (30 s; then outcome `host_busy`; a missing lock file `lock_missing`);
 *   2. read `identities.json` (root-written by `provision apply`: instance → agent uid and the
 *      envelope its declaration names);
 *   3. list `contrib/`: lstat every entry (never followed); an entry whose name and owner passed
 *      (host_map.ts ownerProblem) is opened through THE ONE DOOR (HostMapIo.readEntry: O_NOFOLLOW |
 *      O_NONBLOCK, facts from fstat of the opened file) and judged AGAIN on what was opened — an
 *      entry swapped between lstat and open (a FIFO, a link, another owner's file) is refused as
 *      what it is, never waited on (RCY-106); then decide (planHostMap): a newer grammar holds only
 *      that instance's previous entry; the bindings pin envelopes;
 *   4. render (renderHostMap), re-parse the result with root's own grammar, and install it
 *      through the shared transaction (./txn.ts): equal bytes and no marker = `unchanged`, no
 *      configtest; otherwise configtest, reload, active poll (nginx down → restore the loaded
 *      map, configtest, restart, confirm: outcome reload_failed, previous contributions kept);
 *   5. write `result.json` (and `bindings.json` when a binding was added; the seed is removed
 *      once a real contribution was rendered), release the lock. Exit 0 = applied / unchanged
 *      / empty; anything else exits 1 (the agent still reads the fresh result).
 *
 * NO CONFIG, NO ZOD, NO PASSWD LOOKUP: everything it trusts is root-written (identities.json,
 * its own records) or re-validated (every contribution). Its only spawns are rendererExec's
 * (src/exec.ts): `nginx -t`, `systemctl reload nginx.service`, `systemctl is-active`, and
 * `systemctl restart nginx.service` only to bring nginx back on the restored map when the active
 * poll found it down after a reload that returned 0 (txn.ts, spec §5.9). Every
 * path is a parameter of runHostMap (production: the layout.ts constants), so the gate
 * (tests/rules_host_map.test.ts) runs it on scratch directories with an injected lstat.
 *
 * ZERO-DEPENDENCY CLOSURE: src/provision/host_map_renderer.ts MAP_RENDERER_FILES lists every
 * file this entry reaches; tests/provision_host_map_renderer.test.ts holds the list equal to it.
 */

import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { rendererExec } from '../exec';
import { flockIo } from '../provision/flock';
import { HOST_LOCKS_DIR, HOST_MAP_RENDERER_DIR, HOST_NGINX_MAP_DIR } from '../provision/layout';
import { acquireHostLockAsync, LockBusy, type LockHandle, type LockIo } from '../provision/lock';
import { writeAllSync } from '../write_all';
import { isMapRefusal, parseNginxMap, SEED_CONTRIBUTION, stampedHash } from './directives';
import {
  type ContribEntry,
  canonicalRecord,
  HOST_MAP_BINDINGS_FILE,
  HOST_MAP_CONTRIB_DIR,
  HOST_MAP_FILE,
  HOST_MAP_RESULT_FILE,
  type HostMapEntry,
  type HostMapIdentities,
  type HostMapOutcome,
  type HostMapRefusal,
  type HostMapResult,
  IDENTITIES_FILE,
  MAX_CONTRIBUTION_BYTES,
  ownerProblem,
  parseBindings,
  parseHostMapResult,
  parseIdentities,
  planHostMap,
  renderEntries,
} from './host_map';
import { runTxn, type TxnExec, txnOutput, txnPaths } from './txn';

/** The root records and the live map are 0644 (nginx's master reads the map; agents read result.json). */
export const HOST_MAP_FILE_MODE = 0o644;
export const ROOT_RECORD_MAX = 1024 * 1024;

/** What THE ONE DOOR found: the OPENED file's facts (fstat), and its text when it is a regular file within the bound. */
export interface OpenedEntry {
  readonly facts: NonNullable<ContribEntry['facts']>;
  readonly text: string | null;
}

/** What one run touches outside itself. */
export interface HostMapIo {
  /** The names in a directory, or null when it cannot be listed. */
  readDir(dir: string): string[] | null;
  /** lstat (never followed), or null when absent. The gates model foreign uids here. */
  lstat(path: string): ContribEntry['facts'];
  /**
   * THE ONE DOOR for every file root reads (RCY-106): opened O_RDONLY|O_NOFOLLOW|O_NONBLOCK — a
   * FIFO never blocks the run that holds the host web lock, a link is never followed (type
   * `symlink`) — then fstat of the OPENED file gives the facts; text only for a regular file of at
   * most `max` bytes. null when absent. The gates model foreign uids here too.
   */
  readEntry(path: string, max: number): OpenedEntry | null;
  /** tmp (`.<name>.tmp`, O_EXCL|O_NOFOLLOW, fsynced) → rename, at exactly `mode`. */
  writeAtomic(path: string, text: string, mode: number): void;
  remove(path: string): void;
}

export interface HostMapDeps {
  /** HOST_NGINX_MAP_DIR: the live map, result.json, bindings.json, contrib/. */
  readonly mapDir: string;
  /** HOST_LOCKS_DIR. */
  readonly locksDir: string;
  /** `<HOST_MAP_RENDERER_DIR>/identities.json`. */
  readonly identitiesPath: string;
  readonly lockIo: LockIo;
  readonly exec: TxnExec;
  readonly io: HostMapIo;
  now(): Date;
  log(line: string): void;
}

/** A root record's text through the one door (null: absent, not a regular file, or larger than `max`). */
function readText(io: HostMapIo, path: string, max: number): string | null {
  return io.readEntry(path, max)?.text ?? null;
}

function parseJson(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The `# config-hash:` of the LOADED live map (null: absent, or a reload pending). */
function loadedHash(deps: HostMapDeps): string | null {
  const paths = txnPaths(deps.mapDir, join(deps.mapDir, HOST_MAP_FILE));
  if (deps.io.lstat(paths.pending) !== null) return null;
  const text = readText(deps.io, paths.live, ROOT_RECORD_MAX);
  return text === null ? null : stampedHash(text);
}

function writeResult(
  deps: HostMapDeps,
  outcome: HostMapOutcome,
  fields: { host_hash: string | null; contributions?: readonly HostMapEntry[]; refused?: readonly HostMapRefusal[]; invalid?: number; rolled_back?: HostMapResult['rolled_back'] },
): HostMapResult {
  const resultPath = join(deps.mapDir, HOST_MAP_RESULT_FILE);
  const previous = parseHostMapResult(readText(deps.io, resultPath, ROOT_RECORD_MAX));
  const result: HostMapResult = {
    v: 1,
    seq: (previous?.seq ?? 0) + 1,
    at: deps.now().toISOString(),
    outcome,
    host_hash: fields.host_hash,
    contributions: fields.contributions ?? previous?.contributions ?? [],
    refused: fields.refused ?? [],
    invalid: fields.invalid ?? 0,
    ...(fields.rolled_back === undefined ? {} : { rolled_back: fields.rolled_back }),
  };
  deps.io.writeAtomic(resultPath, canonicalRecord(result as unknown as Record<string, unknown>), HOST_MAP_FILE_MODE);
  deps.log(`[host-map] seq ${result.seq}: ${outcome} (host ${result.host_hash ?? 'none'}; ${result.contributions.length} kept, ${result.invalid} invalid)`);
  return result;
}

/**
 * One entry that passed the name/owner judgement on its lstat, read through the one door and
 * judged AGAIN on the opened file's facts (RCY-106): swapped after the lstat, it is what was opened.
 */
function readJudged(io: HostMapIo, name: string, path: string, identities: HostMapIdentities): ContribEntry {
  const opened = io.readEntry(path, MAX_CONTRIBUTION_BYTES);
  const entry: ContribEntry = { name, facts: opened?.facts ?? null };
  if (opened === null || ownerProblem(entry, identities) !== null) return entry;
  return { ...entry, json: parseJson(opened.text) };
}

const MAX_UNDECLARED_ENTRIES = 4096;

function listContributions(deps: HostMapDeps, identities: HostMapIdentities): ContribEntry[] {
  const dir = join(deps.mapDir, HOST_MAP_CONTRIB_DIR);
  const entries: ContribEntry[] = [];
  const rawNames = deps.io.readDir(dir) ?? [];
  // SEC7-063: scan declared instances first so undeclared floods cannot starve them,
  // then cap remaining undeclared entries under web.lock to bound lstat work.
  const declaredSet = new Set(Object.keys(identities).map(name => `${name}.json`));
  const declared: string[] = [];
  const undeclared: string[] = [];
  for (const name of rawNames) {
    if (declaredSet.has(name)) declared.push(name);
    else if (undeclared.length < MAX_UNDECLARED_ENTRIES) undeclared.push(name);
  }
  for (const name of [...declared, ...undeclared]) {
    const path = join(dir, name);
    const entry: ContribEntry = { name, facts: deps.io.lstat(path) };
    // Opened only when the name/owner passed: a foreign entry is never opened, its bytes never parsed.
    entries.push(ownerProblem(entry, identities) === null ? readJudged(deps.io, name, path, identities) : entry);
  }
  return entries;
}

function stripLeadingComments(text: string): string {
  const lines = text.split('\n');
  let i = 0;
  while (i < lines.length && (lines[i] as string).trimStart().startsWith('#')) i++;
  return lines.slice(i).join('\n');
}

/** Steps 2–5, under the lock. */
async function renderLocked(deps: HostMapDeps): Promise<HostMapResult> {
  const previous = parseHostMapResult(readText(deps.io, join(deps.mapDir, HOST_MAP_RESULT_FILE), ROOT_RECORD_MAX));
  const identities = parseIdentities(readText(deps.io, deps.identitiesPath, ROOT_RECORD_MAX));
  if (identities === null) return writeResult(deps, 'identities_invalid', { host_hash: loadedHash(deps) });
  const bindingsPath = join(deps.mapDir, HOST_MAP_BINDINGS_FILE);
  const plan = planHostMap({
    entries: listContributions(deps, identities),
    identities,
    bindings: parseBindings(readText(deps.io, bindingsPath, ROOT_RECORD_MAX)),
    previous,
  });
  const common = { contributions: plan.kept, refused: plan.refused, invalid: plan.invalid };
  if (plan.kept.length === 0) return writeResult(deps, 'empty', { ...common, host_hash: loadedHash(deps) });

  const { text, hash } = renderEntries(plan.kept);
  // Root's own grammar over root's own output: what nginx loads is never unvalidated text.
  const parsed = parseNginxMap(text);
  if (isMapRefusal(parsed) || parsed.hash !== hash) {
    throw new Error(`host map: the rendered map fails its own grammar (${isMapRefusal(parsed) ? parsed.why : 'hash'})`);
  }
  const mapPath = join(deps.mapDir, HOST_MAP_FILE);
  const paths = txnPaths(deps.mapDir, mapPath);
  // SEC7-043: if no reload is pending and the effective map{} body on disk matches the newly
  // rendered body (ignoring leading `#` comment/hash lines), skip nginx -t and reload so forged
  // hash rotation cannot DoS reloads.
  const existingMap = deps.io.lstat(paths.pending) === null ? readText(deps.io, mapPath, ROOT_RECORD_MAX) : null;
  if (existingMap !== null && stripLeadingComments(existingMap) === stripLeadingComments(text)) {
    if (plan.bindingsChanged) deps.io.writeAtomic(bindingsPath, canonicalRecord(plan.bindings), HOST_MAP_FILE_MODE);
    if (plan.dropSeed) deps.io.remove(join(deps.mapDir, HOST_MAP_CONTRIB_DIR, `${SEED_CONTRIBUTION}.json`));
    return writeResult(deps, 'unchanged', { ...common, host_hash: loadedHash(deps) });
  }
  const outcome = await runTxn(paths, Buffer.from(text, 'utf8'), deps.exec, {
    fileMode: HOST_MAP_FILE_MODE,
    dirMode: 0o755,
    marker: hash,
  });
  if (outcome.result === 'configtest_failed') {
    deps.log(`[host-map] nginx configtest refused the map (exit ${outcome.configtest.code}); ${outcome.restored}:\n${txnOutput(outcome.configtest)}`);
    // RCZ-051: the RESTORED file is what nginx serves, so `contributions` must describe IT — the
    // previous result's loaded set (writeResult's default), never plan.kept, which nginx never
    // loaded. Recording plan.kept here made hostMapStatus report this instance's NEW hash as loaded
    // and the engine skip every later push as 'current'.
    return writeResult(deps, 'configtest_failed', { refused: plan.refused, invalid: plan.invalid, host_hash: loadedHash(deps) });
  }
  if (outcome.result === 'reload_failed' && outcome.rollback !== undefined) {
    // nginx died at the reload and the map was ROLLED BACK (txn.ts): the rendered file is not on
    // disk, so neither its bindings nor the seed's sweep hold; the loaded contributions are the previous ones.
    const back = outcome.rollback;
    deps.log(
      `[host-map] nginx was down after a reload that returned 0; ${back.restored}, configtest exit ${back.configtest.code}, ` +
        `restart ${back.restart === null ? 'not attempted' : `exit ${back.restart.code}`}, active ${String(back.active)}:\n${txnOutput(back.restart ?? back.configtest)}`,
    );
    return writeResult(deps, 'reload_failed', {
      refused: plan.refused,
      invalid: plan.invalid,
      host_hash: back.active ? loadedHash(deps) : null,
      rolled_back: { restored: back.restored, active: back.active },
    });
  }
  // From here the rendered file is on disk: its bindings hold, and the seed has done its job.
  if (plan.bindingsChanged) deps.io.writeAtomic(bindingsPath, canonicalRecord(plan.bindings), HOST_MAP_FILE_MODE);
  if (plan.dropSeed) deps.io.remove(join(deps.mapDir, HOST_MAP_CONTRIB_DIR, `${SEED_CONTRIBUTION}.json`));
  if (outcome.result === 'reload_failed') {
    deps.log(`[host-map] reloading nginx failed (exit ${outcome.reload.code}, active ${String(outcome.active)}):\n${txnOutput(outcome.reload)}`);
    return writeResult(deps, 'reload_failed', { ...common, host_hash: null });
  }
  return writeResult(deps, outcome.result, { ...common, host_hash: hash });
}

/** One render (see the header). Returns the result it recorded. */
export async function runHostMap(deps: HostMapDeps): Promise<HostMapResult> {
  let lock: LockHandle;
  try {
    lock = await acquireHostLockAsync('web', { dir: deps.locksDir, io: deps.lockIo, uid: 0, gid: null, create: false });
  } catch (error) {
    deps.log(`[host-map] ${error instanceof Error ? error.message : String(error)}`);
    return writeResult(deps, error instanceof LockBusy ? 'host_busy' : 'lock_missing', { host_hash: loadedHash(deps) });
  }
  try {
    return await renderLocked(deps);
  } finally {
    lock.release();
  }
}

/** A run's exit code: 0 when the host serves the rendered map (or there was nothing to render). */
export function exitCodeOf(result: HostMapResult): number {
  return result.outcome === 'applied' || result.outcome === 'unchanged' || result.outcome === 'empty' ? 0 : 1;
}

/* ── the real filesystem ──────────────────────────────────────────────────────────── */

type FileFacts = OpenedEntry['facts'];

function typeOf(st: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): FileFacts['type'] {
  if (st.isSymbolicLink()) return 'symlink';
  if (st.isFile()) return 'file';
  return st.isDirectory() ? 'dir' : 'other';
}

/** An open that failed: absent (null), a link O_NOFOLLOW refused (ELOOP; EMLINK on the BSDs), or something else not readable. */
function unopened(error: unknown): OpenedEntry | null {
  const code = (error as { code?: unknown }).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return null;
  const type: FileFacts['type'] = code === 'ELOOP' || code === 'EMLINK' ? 'symlink' : 'other';
  return { facts: { type, uid: -1, size: 0 }, text: null };
}

function readAll(fd: number, size: number): string {
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const read = readSync(fd, buffer, offset, size - offset, offset);
    if (read === 0) break;
    offset += read;
  }
  return buffer.subarray(0, offset).toString('utf8');
}

/** HostMapIo.readEntry on the real filesystem (see the interface). */
function openEntry(path: string, max: number): OpenedEntry | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return unopened(error);
  }
  try {
    const st = fstatSync(fd);
    const facts: FileFacts = { type: typeOf(st), uid: st.uid, size: st.size };
    return { facts, text: facts.type === 'file' && st.size <= max ? readAll(fd, st.size) : null };
  } finally {
    closeSync(fd);
  }
}

function writeAtomicNoFollow(path: string, text: string, mode: number): void {
  const temp = join(dirname(path), `.${basename(path)}.tmp`);
  rmSync(temp, { force: true });
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    writeAllSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}

/** The real filesystem (root's run). */
export function hostMapIo(): HostMapIo {
  return Object.freeze({
    readDir(dir: string): string[] | null {
      try {
        return readdirSync(dir);
      } catch {
        return null;
      }
    },
    lstat(path: string): ContribEntry['facts'] {
      try {
        const st = lstatSync(path);
        return { type: typeOf(st), uid: st.uid, size: st.size };
      } catch {
        return null;
      }
    },
    readEntry: openEntry,
    writeAtomic: writeAtomicNoFollow,
    remove(path: string): void {
      rmSync(path, { force: true });
    },
  });
}

/** The production wiring: layout.ts's constants, root's flock, rendererExec. */
export function productionHostMapDeps(): HostMapDeps {
  return {
    mapDir: HOST_NGINX_MAP_DIR,
    locksDir: HOST_LOCKS_DIR,
    identitiesPath: join(HOST_MAP_RENDERER_DIR, IDENTITIES_FILE),
    lockIo: flockIo(),
    exec: rendererExec(),
    io: hostMapIo(),
    now: () => new Date(),
    log: line => console.error(line),
  };
}

if (import.meta.main) {
  const result = await runHostMap(productionHostMapDeps());
  process.exit(exitCodeOf(result));
}
