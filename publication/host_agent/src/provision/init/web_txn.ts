/**
 * THE OPERATOR-FILE TRANSACTION (spec §5.10) — the one way `provision init` changes a web-server
 * file it does not own: the vhost reference, the removal of the guide's hand-written lines, the
 * Debian module enable that rides along, and the hand-map migration (`nginx_map_seed`).
 *
 * init/act.ts has already re-read the file and computed the new bytes (web_edit.ts) and journaled
 * its `begin`; here, UNDER THE HOST WEB LOCK (spec S12 3, so no agent or other provisioner reloads
 * in between):
 *   1. the file and every ancestor are root-owned and not group/other-writable, else never written;
 *   2. re-read: its sha must still be the one shown (TOCTOU), else "changed since shown; re-run";
 *   3. the original bytes are kept in the backup act chose (root 0600, outside every include dir);
 *   4. Debian: the missing modules are enabled (a2enmod), recording exactly which;
 *   5. the new bytes replace the file atomically (`.<base>.dedalo-init.tmp` O_EXCL|O_NOFOLLOW,
 *      owner and mode preserved, rename); under SELinux `restorecon` the one file;
 *   6. configtest — FAIL: the original bytes back (and restorecon), the enabled modules disabled
 *      again, configtest again, `rolled_back{exit1, exit2}`, no reload;
 *   7. PASS: reload, then the unit must stay active for the poll (an AVC kills the master at
 *      reload after a passing configtest run as unconfined root) — inactive: restore, configtest,
 *      restart, confirm active, `rolled_back{reload}`.
 *
 * nginx_map_seed (the guide's hand-placed http{} map → the host map, §5.10): ONE transaction —
 * the hand map's three blocks must pass the agent's own grammar (src/rules/directives.ts
 * parseNginxMap); the live host map is seeded from them (re-rendered canonically by
 * src/rules/host_map.ts renderHostMap from one `_seed` contribution) with `contrib/_seed.json`, the
 * provisioned include is written when absent, the hand map is removed (a stand-alone file: the file;
 * mixed into another file: only the blocks), then ONE configtest and reload; any failure restores the
 * hand map and removes every seeded file. What the file holds afterwards is seedAfter's — ONE
 * spelling: act journals its sha (afterSha) before the transaction, which refuses to write other
 * bytes, so `--resume` settles a run killed after the rewrite by that sha (RCZ-184).
 *
 * Results use act's TxnResult vocabulary; every `reason` is one of OUR sentences, never file content.
 */
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { contributionOf, isMapRefusal, parseNginxMap, SEED_CONTRIBUTION } from '../../rules/directives';
import { canonicalRecord, HOST_MAP_FILE, renderHostMap } from '../../rules/host_map';
import type { ExecResult } from '../exec_contract';
import { APACHE_MODULES } from '../exec_contract';
import type { AgentLayout, WebServer } from '../layout';
import { MODES } from '../layout';
import type { LockHandle, LockIo } from '../lock';
import { acquireHostLockSync } from '../lock';
import type { HostLockRef, PathFacts } from '../plan';
import { judgeAncestors, trustProblem } from '../plan';
import { nginxMapIncludeRenderer } from '../render/nginx_map_include';
import { PENDING_FACTS } from '../render/types';
import { INIT_TEMP_SUFFIX } from './host_io';
import type { InitIo } from './types';
import { operatorFileText } from './web_edit';

/** act.ts OperatorEditRequest. */
export interface OperatorEditRequest {
  readonly item: string;
  readonly target: string;
  readonly beforeSha: string;
  readonly after: Uint8Array;
  readonly afterSha: string;
  readonly server: WebServer;
  readonly backup: string;
  readonly mods: readonly string[];
}

/** act.ts MapSeedRequest. */
export interface MapSeedRequest {
  readonly item: string;
  readonly target: string;
  readonly beforeSha: string;
  readonly standalone: boolean;
  readonly backup: string;
  readonly seeded: readonly string[];
  /**
   * The sha of the bytes the hand-map file holds once seeded (seedAfter: the kept lines, or the
   * include when the hand map sat at its path), null when the file goes. act computes and journals
   * it (resume settles a crashed run by it, RCZ-184); when given, the transaction refuses to write
   * bytes whose sha differs — what resume compares with is what was written.
   */
  readonly afterSha?: string | null;
}

/** act.ts TxnResult. */
export interface TxnResult {
  readonly outcome: 'done' | 'rolled_back' | 'failed';
  readonly reason?: string;
  /**
   * What the web server's configtest printed when it refused (C9 S4 F6: the rollback said only
   * "exit 1", never why): its own lines, for the operator's screen — never journaled.
   */
  readonly configtestSaid?: readonly string[];
  readonly exit1?: number;
  readonly exit2?: number;
  readonly modsEnabled?: readonly string[];
}

/** The commands the transaction runs (provisionExec ∪ initExec members). */
export interface WebTxnExec {
  webConfigtest(bin: string, server: WebServer): ExecResult;
  reloadUnit(unit: string): ExecResult;
  restartUnit(unit: string): ExecResult;
  unitState(unit: string): { enabled: boolean; active: boolean };
  restorecon(targets: readonly { path: string; recursive: boolean }[], dryRun: boolean): ExecResult;
  enableApacheModules(mods: readonly string[]): ExecResult;
  disableApacheModules(mods: readonly string[]): ExecResult;
}

export interface WebTxnPorts {
  readonly io: InitIo;
  readonly exec: WebTxnExec;
  readonly lockIo: LockIo;
  readonly webLock: HostLockRef;
  /** The web server the files belong to: its configtest binary and unit. */
  readonly web: { readonly server: WebServer; readonly bin: string; readonly unit: string };
  /** lstat facts, never followed (the trust walk). */
  readonly lstat: (path: string) => PathFacts | null;
  /** Ancestors at or above this are not judged (production '/'). */
  readonly trustRoot: string;
  readonly rootUid: number;
  readonly rootGid: number;
  /** SELinux permissive/enforcing: restorecon every file this transaction writes. */
  readonly selinux: boolean;
  /** Debian family: a2enmod/a2dismod exist (EL never enables a module, spec §4.3 web.modules). */
  readonly debian: boolean;
  /** The reload poll's wait (production Bun.sleepSync). */
  readonly sleepSync: (ms: number) => void;
  /** `provision uninstall`: a web server that is stopped is neither reloaded nor started; it reads the file at its next start. */
  readonly leaveStopped?: boolean;
  /** The instance's layout (nginx_map_seed: the host paths and the provisioned include's bytes). */
  readonly layout: AgentLayout;
}

/** How long a reloaded unit must stay active (same as apply.ts RELOAD_POLL). */
export const TXN_RELOAD_POLL = Object.freeze({ intervalMs: 250, count: 20 });

export function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Why `path` may not be written by root (a non-root principal could swap it), or null. */
export function operatorFileTrust(path: string, ports: Pick<WebTxnPorts, 'lstat' | 'trustRoot' | 'rootUid'>): string[] {
  const problems: string[] = [];
  const leaf = ports.lstat(path);
  if (leaf === null) return [`'${path}' does not exist`];
  if (leaf.type !== 'file') problems.push(`'${path}' is a ${leaf.type}, not a regular file`);
  else {
    const problem = trustProblem(leaf, ports.rootUid);
    if (problem) problems.push(`'${path}' is ${problem}`);
  }
  problems.push(...judgeAncestors(`'${path}'`, path, ports.trustRoot, p => ports.lstat(p), ports.rootUid, new Set()));
  return problems;
}

function takeLock(ports: WebTxnPorts): LockHandle {
  return acquireHostLockSync('web', { dir: ports.webLock.dir, io: ports.lockIo, uid: ports.webLock.uid, gid: ports.webLock.gid, create: true });
}

function relabel(ports: WebTxnPorts, paths: readonly string[]): void {
  if (!ports.selinux || paths.length === 0) return;
  const result = ports.exec.restorecon(paths.map(path => ({ path, recursive: false })), false);
  if (result.code !== 0) throw new Error(`restorecon exited ${result.code}`);
}

function staysActive(ports: WebTxnPorts): boolean {
  for (let attempt = 0; attempt < TXN_RELOAD_POLL.count; attempt += 1) {
    if (!ports.exec.unitState(ports.web.unit).active) return false;
    ports.sleepSync(TXN_RELOAD_POLL.intervalMs);
  }
  return ports.exec.unitState(ports.web.unit).active;
}

/**
 * The modules in the order a2dismod takes them: a module others need (proxy) goes after them, the
 * reverse of APACHE_MODULES' order. In a2enmod's order Debian refuses it and leaves it enabled.
 */
export function modulesToDisable(mods: readonly string[]): string[] {
  const rank = (mod: string) => (APACHE_MODULES as readonly string[]).indexOf(mod);
  return [...mods].sort((a, b) => rank(b) - rank(a));
}

/** Disables again the modules this run enabled (absent before it). Null, or what stayed as it was: a2dismod's exit is never assumed. */
export function disableModulesAgain(exec: Pick<WebTxnExec, 'disableApacheModules'>, mods: readonly string[]): string | null {
  if (mods.length === 0) return null;
  const order = modulesToDisable(mods);
  const { code } = exec.disableApacheModules(order);
  return code === 0 ? null : `a2dismod exited ${code}: some of ${order.join(', ')} may still be enabled`;
}

/** Removes a file this transaction created, through init's one removal door (rename to its init temp). */
function removeCreated(io: InitIo, path: string): void {
  const temp = join(dirname(path), `.${basename(path)}${INIT_TEMP_SUFFIX}`);
  io.rename(path, temp);
  io.removeInitTemp(temp);
}

/** How many of the configtest's own lines the screen shows, and how long each may be. */
const CONFIGTEST_LINES = 8;
const CONFIGTEST_LINE_CHARS = 300;

/** The configtest's own words (stderr, then stdout): non-empty lines, control characters removed, capped. */
export function configtestLines(result: { readonly stdout: string; readonly stderr: string }): string[] {
  return `${result.stderr}\n${result.stdout}`
    .split('\n')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
    .map(line => line.replace(/[\x00-\x1f\x7f]/g, ' ').trim())
    .filter(line => line !== '' && !/^Syntax OK$|test is successful$/.test(line))
    .slice(0, CONFIGTEST_LINES)
    .map(line => (line.length > CONFIGTEST_LINE_CHARS ? `${line.slice(0, CONFIGTEST_LINE_CHARS)}…` : line));
}

/**
 * Configtest, then reload with the active poll. `restore` puts every touched file back (and
 * relabels); it runs on a failing configtest (then configtest again) and on a unit that dies at the
 * reload (then configtest, restart, confirm). Never throws: the outcome says what happened.
 */
function testAndReload(ports: WebTxnPorts, restore: () => void, extra: Partial<TxnResult> = {}, onFail: () => string | null = () => null): TxnResult {
  const first = ports.exec.webConfigtest(ports.web.bin, ports.web.server);
  if (first.code !== 0) {
    restore();
    const left = onFail();
    const again = ports.exec.webConfigtest(ports.web.bin, ports.web.server);
    // Failing again with the previous file: the error is not in init's lines (another file, C9 S4 F6).
    const before = again.code === 0 ? '' : '. The configuration was already broken before this change: the configtest fails with the previous file too, so the error below is not in the lines Dédalo changed — fix it, then run the same command again';
    return {
      ...extra,
      outcome: 'rolled_back',
      reason: `the configtest failed with the new file (exit ${first.code}); the previous file was restored (configtest after the restore: exit ${again.code}); nothing was reloaded${before}${left === null ? '' : `. ${left}`}`,
      configtestSaid: configtestLines(first),
      exit1: first.code,
      exit2: again.code,
    };
  }
  if (ports.leaveStopped === true && !ports.exec.unitState(ports.web.unit).active) return { ...extra, outcome: 'done' };
  const reload = ports.exec.reloadUnit(ports.web.unit);
  if (reload.code === 0 && staysActive(ports)) return { ...extra, outcome: 'done' };
  restore();
  const left = onFail();
  const test = ports.exec.webConfigtest(ports.web.bin, ports.web.server);
  const restart = ports.exec.restartUnit(ports.web.unit);
  const back = restart.code === 0 && ports.exec.unitState(ports.web.unit).active;
  return {
    ...extra,
    outcome: 'rolled_back',
    reason:
      `rolled_back{reload}: ${ports.web.unit} ${reload.code === 0 ? 'was not active after the reload' : `reload exited ${reload.code}`}; ` +
      `the previous file was restored, configtest exited ${test.code}, restart exited ${restart.code}, ` +
      `${ports.web.unit} is ${back ? 'active again' : 'STILL NOT ACTIVE'}${left === null ? '' : `; ${left}`}`,
    exit1: reload.code,
    exit2: test.code,
  };
}

/** spec §5.10 1-8, for `web.vhost`, `web.manual_lines` and (Debian) `web.modules`. */
export function editOperatorFile(request: OperatorEditRequest, ports: WebTxnPorts): TxnResult {
  if (request.server !== ports.web.server) {
    return { outcome: 'failed', reason: `the request is for ${request.server}, this host's web server is ${ports.web.server}` };
  }
  if (request.mods.length > 0 && !ports.debian) {
    return { outcome: 'failed', reason: 'modules are enabled by a2enmod on Debian only; on EL the operator loads them (conf.modules.d)' };
  }
  const untrusted = operatorFileTrust(request.target, ports);
  if (untrusted.length > 0) {
    return { outcome: 'failed', reason: `not written — a non-root principal could swap it: ${untrusted.join('; ')}` };
  }
  if (sha256(request.after) !== request.afterSha) return { outcome: 'failed', reason: 'the new bytes do not match their sha' };
  let lock: LockHandle;
  try {
    lock = takeLock(ports);
  } catch (error) {
    return { outcome: 'failed', reason: `the host web lock: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}` };
  }
  try {
    const before = ports.io.readOperatorFile(request.target);
    if (before.sha !== request.beforeSha) return { outcome: 'failed', reason: 'changed since shown; re-run' };
    ports.io.writeBytesAtomic(request.backup, before.bytes, 0o600, ports.rootUid, ports.rootGid);
    let modsEnabled: readonly string[] = [];
    if (request.mods.length > 0) {
      const enabled = ports.exec.enableApacheModules(request.mods);
      if (enabled.code !== 0) {
        const left = disableModulesAgain(ports.exec, request.mods); // a2enmod takes them one by one: some may be on
        return { outcome: 'failed', reason: `a2enmod exited ${enabled.code}; nothing was written${left === null ? '' : `; ${left}`}` };
      }
      modsEnabled = [...request.mods];
    }
    const restore = (): void => {
      ports.io.writeBytesAtomic(request.target, before.bytes, before.mode, before.uid, before.gid);
      relabel(ports, [request.target]);
    };
    const dismod = (): string | null => disableModulesAgain(ports.exec, modsEnabled);
    try {
      ports.io.writeBytesAtomic(request.target, request.after, before.mode, before.uid, before.gid);
      relabel(ports, [request.target]);
    } catch (error) {
      restore();
      const left = dismod();
      return { outcome: 'failed', reason: `the write failed (${error instanceof Error ? error.message.split('\n')[0] : String(error)}); the previous file was restored${left === null ? '' : `; ${left}`}` };
    }
    const result = testAndReload(ports, restore, { modsEnabled }, dismod);
    return result.outcome === 'done' ? result : { ...result, modsEnabled: [] };
  } finally {
    lock.release();
  }
}

/* ── nginx_map_seed (spec §5.10) ──────────────────────────────────────────────────── */

const MAP_BLOCK_OPENER = /^\s*map\s+\$(?:cookie_dedalo_media_auth|uri)\s+\$dedalo_(?:auth_key|svg_disposition|svg_csp)\s*\{\s*$/;

/**
 * The hand map's own lines inside `text`: its three `map` blocks and the comment block right
 * above the first (it carries `# config-hash:`). Returns the 0-based line indexes, or why not.
 */
export function handMapLines(text: string): { lines: number[] } | { why: string } {
  const all = text.split('\n');
  const blocks: number[] = [];
  let first = -1;
  for (let index = 0; index < all.length; index += 1) {
    if (!MAP_BLOCK_OPENER.test(all[index] ?? '')) continue;
    if (first === -1) first = index;
    let end = index;
    while (end < all.length && !/^\s*\}\s*$/.test(all[end] ?? '')) end += 1;
    if (end >= all.length) return { why: `the map block at line ${index + 1} is never closed` };
    for (let line = index; line <= end; line += 1) blocks.push(line);
    index = end;
  }
  if (blocks.length === 0 || first === -1) return { why: 'no Dédalo map block was found' };
  const lead: number[] = [];
  for (let line = first - 1; line >= 0 && /^\s*#/.test(all[line] ?? ''); line -= 1) lead.unshift(line);
  return { lines: [...lead, ...blocks] };
}

/**
 * The host map's two files the hand-map seed would create: the live map and `_seed.json`. ONE
 * spelling for observe (are they there?), act (seededPaths: what a rollback or a resume may
 * remove) and the transaction (refused while either is there) — RCY-262.
 */
export function hostMapSeedFiles(host: { readonly nginxMapDir: string; readonly nginxContribDir: string }): { readonly live: string; readonly seed: string } {
  return { live: join(host.nginxMapDir, HOST_MAP_FILE), seed: join(host.nginxContribDir, `${SEED_CONTRIBUTION}.json`) };
}

/**
 * What the hand-map file (`target`, its `before` bytes) holds once seeded — ONE spelling for act
 * (journaled as afterSha, RCZ-184) and the transaction (written): a stand-alone file goes (null)
 * unless it sat at the provisioned include's path (then the include's body); a mixed file keeps
 * every line but the hand map's (handMapLines), byte for byte (operatorFileText).
 */
export function seedAfter(before: Uint8Array, target: string, standalone: boolean, layout: AgentLayout): { bytes: Uint8Array | null } | { why: string } {
  const include = layout.host.nginxMapInclude;
  if (standalone) {
    if (target !== include) return { bytes: null };
    const artifact = nginxMapIncludeRenderer.render(layout, PENDING_FACTS)[0];
    return artifact === undefined ? { why: 'the provisioned include could not be rendered' } : { bytes: new TextEncoder().encode(artifact.body) };
  }
  const { text, encode } = operatorFileText(before);
  const found = handMapLines(text);
  if ('why' in found) return { why: `the hand map was not recognised: ${found.why}` };
  const drop = new Set(found.lines);
  return { bytes: encode(text.split('\n').filter((_, index) => !drop.has(index)).join('\n')) };
}

/** seedAfter's sha (null: the file goes), or why the file cannot be seeded. */
export function seedAfterSha(before: Uint8Array, target: string, standalone: boolean, layout: AgentLayout): { sha: string | null } | { why: string } {
  const after = seedAfter(before, target, standalone, layout);
  if ('why' in after) return after;
  return { sha: after.bytes === null ? null : sha256(after.bytes) };
}

/**
 * One transaction under the host web lock: seed the host map from the hand map, then remove it.
 * ONLY onto a host with no host map yet (RCY-262): a live map — rendered by root from the
 * instances' contributions, or seeded by an earlier run — or a `_seed.json` already there is
 * never written over (the seed-only render would drop every contribution) and never removed by
 * a rollback (it was not this run's). Compare offers the item only then; this refusal holds it
 * at the moment of acting, under the lock.
 */
export function seedNginxMap(request: MapSeedRequest, ports: WebTxnPorts): TxnResult {
  if (ports.web.server !== 'nginx') return { outcome: 'failed', reason: 'the hand-map migration is nginx only' };
  const untrusted = operatorFileTrust(request.target, ports);
  if (untrusted.length > 0) {
    return { outcome: 'failed', reason: `not written — a non-root principal could swap it: ${untrusted.join('; ')}` };
  }
  const host = ports.layout.host;
  const { live, seed: seedFile } = hostMapSeedFiles(host);
  let lock: LockHandle;
  try {
    lock = takeLock(ports);
  } catch (error) {
    return { outcome: 'failed', reason: `the host web lock: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}` };
  }
  try {
    const present = [live, seedFile].filter(path => ports.lstat(path) !== null);
    if (present.length > 0) return { outcome: 'failed', reason: `the host map is already there (${present.join(', ')}): it is never seeded over; take the hand map out by hand, then re-run` };
    const before = ports.io.readOperatorFile(request.target);
    if (before.sha !== request.beforeSha) return { outcome: 'failed', reason: 'changed since shown; re-run' };
    const { text } = operatorFileText(before.bytes);
    const found = handMapLines(text);
    if ('why' in found) return { outcome: 'failed', reason: `the hand map was not recognised: ${found.why}` };
    const all = text.split('\n');
    const mapText = request.standalone ? text : `${found.lines.map(index => all[index]).join('\n')}\n`;
    const parsed = parseNginxMap(mapText);
    if (isMapRefusal(parsed)) return { outcome: 'failed', reason: `the hand map does not pass the map grammar (line ${parsed.line}: ${parsed.why})` };
    const contribution = contributionOf(parsed, SEED_CONTRIBUTION);
    if (typeof contribution === 'string') return { outcome: 'failed', reason: `the hand map is not one contribution: ${contribution}` };
    const rendered = renderHostMap([contribution]);
    const include = host.nginxMapInclude;
    const includeArtifact = nginxMapIncludeRenderer.render(ports.layout, PENDING_FACTS)[0];
    if (includeArtifact === undefined) return { outcome: 'failed', reason: 'the provisioned include could not be rendered' };
    const encoder = new TextEncoder();
    const after = seedAfter(before.bytes, request.target, request.standalone, ports.layout);
    if ('why' in after) return { outcome: 'failed', reason: after.why };
    if (request.afterSha !== undefined && (after.bytes === null ? null : sha256(after.bytes)) !== request.afterSha) {
      return { outcome: 'failed', reason: 'the bytes to write are not the ones journaled; nothing was written, re-run' };
    }

    ports.io.writeBytesAtomic(request.backup, before.bytes, 0o600, ports.rootUid, ports.rootGid);
    const created: string[] = [];
    const restore = (): void => {
      // The hand map back with its owner and mode (a removed stand-alone file is re-created).
      ports.io.writeBytesAtomic(request.target, before.bytes, before.mode, before.uid, before.gid);
      for (const path of [...created].reverse()) {
        if (path !== request.target && ports.lstat(path) !== null) removeCreated(ports.io, path);
      }
      relabel(ports, [request.target]);
    };
    try {
      for (const [path, bytes, mode] of [
        [live, encoder.encode(rendered.text), MODES.nginxMapInclude.mode],
        [seedFile, encoder.encode(canonicalRecord(contribution as unknown as Record<string, unknown>)), MODES.nginxMapInclude.mode],
      ] as const) {
        ports.io.writeBytesAtomic(path, bytes, mode, ports.rootUid, ports.rootGid);
        created.push(path);
      }
      // The hand map goes: a stand-alone file entirely, a mixed one only its blocks.
      if (request.standalone) {
        if (request.target !== include) removeCreated(ports.io, request.target);
      } else if (after.bytes !== null) {
        ports.io.writeBytesAtomic(request.target, after.bytes, before.mode, before.uid, before.gid);
      }
      // The provisioned include, when absent now (or when the hand map sat at its very path).
      if (request.seeded.includes(include) || request.target === include) {
        ports.io.writeBytesAtomic(include, encoder.encode(includeArtifact.body), includeArtifact.mode, ports.rootUid, ports.rootGid);
        if (request.target !== include) created.push(include);
      }
      relabel(ports, [live, seedFile, include, ...(request.standalone ? [] : [request.target])]);
    } catch (error) {
      restore();
      return { outcome: 'failed', reason: `the seed failed (${error instanceof Error ? error.message.split('\n')[0] : String(error)}); the hand map was restored` };
    }
    return testAndReload(ports, restore);
  } finally {
    lock.release();
  }
}
