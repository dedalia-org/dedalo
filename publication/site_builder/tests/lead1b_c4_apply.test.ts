/**
 * LEAD-1b G18 (commit C4) — ROOT DOES THE UPGRADE IN THE SPEC §5 ORDER.
 *
 * Written BEFORE the implementation (audits/2026-09-26_full/LEAD-1b_SPEC.md §6); every row
 * is red on the pre-LEAD-1b HEAD, and says why.
 *
 * Recorded io over a synthetic host, for install, upgrade, site removal and instance removal:
 * private group → identity → membership; the daemon STOPPED before ownership is normalised;
 * units written, reloaded and their sockets enabled; the rule NARROWED before the daemon is
 * started (an old daemon's transient start is denied from then on); the legacy agent LOCKED,
 * its HOME ARCHIVED (never copied: it was the cross-site plant channel); removal narrows the
 * rule before a site's units go; `userdel` never appears.
 *
 * Written red-first against 75ccb35a38 (the pre-LEAD-1b HEAD); parked as `.gate.ts` until
 * the implementation it gates landed, and renamed into the suite by that same change.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { escapeRegExp } from '../../../test/helpers/regex_escape';
import { legacyTransientUnitGlob } from '../src/drivers/agent_identity';
import { apply, check, type ExecResult, type PathFacts, type ProvisionIo, turnHomeListings } from '../src/provision/apply';
import { ledgerOrdinals } from '../src/provision/identities';
import { derive, type InstanceLayout, type InstanceManifest, markerContent } from '../src/provision/layout';
import { type Action, assertPlanIsCoherent, changesTheHost, declaredTrees, describe as describeAction, type HostState, markedRoots, markerPath, observedPaths, plan } from '../src/provision/plan';
import { removalPlan } from '../src/provision/remove';
import { renderAll } from '../src/provision/render';
import { parseManifest } from '../src/provision/schema';
import { type FakeAccount, fakeLedger, useraddAccount, usermodAccount } from './support/fake_accounts';
import { type AgentLedger, caught, gateManifestDoc, identityName, type LedgerAccount, type LedgerGroup, loadRule } from './support/lead1b_contract';
import { sliceNamesOf } from './support/lead1b_host';

const prefixes: string[] = [];
afterAll(() => {
  for (const prefix of prefixes) rmSync(prefix, { recursive: true, force: true });
});

const INSTANCE = 'museo';
const SVC = `dedalo-site-${INSTANCE}`;
const LEGACY = `dedalo-agent-${INSTANCE}`;
const SVC_UID = 990;
/** A uid no account on any test machine has — the fake host's earlier owners, for a real `find`. */
const NOBODY_UID = 2147483646;
const INSTANCE_GID = 990;

/** Site k's identity (the leaf's spelling, or the spec's while the leaf is absent — G1 owns that red). */
function identity(k: number): Promise<string> {
  return identityName(INSTANCE, k);
}

/** Every command a plan contains, as argv arrays, in plan order. */
function commandsOf(actions: readonly Action[]): string[][] {
  return actions.filter(action => 'argv' in action).map(action => [...(action as { argv: readonly string[] }).argv]);
}

function literalBody(action: Action): string | null {
  return action.kind === 'file' && action.content.source === 'literal' ? action.content.body : null;
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * G18 — a synthetic host, recorded
 * ──────────────────────────────────────────────────────────────────────────────────── */

interface FakeHost {
  readonly accounts: Map<string, FakeAccount>;
  readonly groups: Map<string, LedgerGroup>;
  unitEnabled: boolean;
  unitActive: boolean;
  readonly enabledSockets: Set<string>;
  nextUid: number;
  nextGid: number;
  /** Accounts with a process still running (what `pgrep -U` finds). */
  liveUids?: Set<string>;
  /**
   * A Restart=always daemon in its RestartSec gap after a crash — 'activating (auto-restart)':
   * `is-active` says no, and systemd starts it again unless a `systemctl stop` cancels that.
   * Here it fires at the first workspace walk (the earliest it can hurt): the daemon is up again.
   */
  restartPending?: boolean;
  /** false: the daemon unit is not loaded — `systemctl stop` on it exits 5, as systemd does. */
  unitLoaded?: boolean;
  /** Workspace walks (`chown -R`, `find`) that ran while the daemon was up — must stay 0. */
  walksWhileLive?: number;
}

interface Op {
  readonly op: string;
  readonly args: readonly unknown[];
}

interface Synthetic {
  readonly prefix: string;
  readonly layout: InstanceLayout;
  readonly manifest: InstanceManifest;
  readonly host: FakeHost;
  readonly ops: Op[];
  readonly access: Map<string, { owner: string; group: string; mode: number }>;
  io: ProvisionIo;
}

function relocate(value: unknown, prefix: string): unknown {
  if (typeof value === 'string') return value.startsWith('/') ? join(prefix, value) : value;
  if (Array.isArray(value)) return value.map(entry => relocate(entry, prefix));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, relocate(entry, prefix)]));
  }
  return value;
}

function declare(prefix: string, slugs: readonly string[]): { layout: InstanceLayout; manifest: InstanceManifest } {
  const raw = relocate(gateManifestDoc(INSTANCE, slugs), prefix) as Record<string, any>;
  raw.webspace_base = join(prefix, 'srv/www');
  raw.paths = {
    config_base: join(prefix, 'etc/dedalo_sites/instances'),
    state_base: join(prefix, 'var/lib/dedalo_sites'),
    unit_dir: join(prefix, 'etc/systemd/system'),
    vhost_dir: join(prefix, 'etc/nginx/sites-available'),
    polkit_rules_dir: join(prefix, 'etc/polkit-1/rules.d'),
    tmpfiles_dir: join(prefix, 'etc/tmpfiles.d'),
  };
  const manifest = parseManifest(raw, { source: 'G18' });
  return { layout: derive(manifest), manifest };
}

function onHost(prefix: string, path: string): string {
  return path.startsWith(prefix) ? path : join(prefix, path);
}

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const at = argv.indexOf(flag);
  return at >= 0 ? argv[at + 1] : undefined;
}

/**
 * THE IO, RECORDED — every door in one ordered log. Doors the gate does not know yet (a new
 * io method LEAD-1b adds, e.g. to archive or unlink) are recorded and, for the three
 * obvious spellings, performed; anything else throws naming itself, so the harness is
 * extended here rather than silently skipping an effect.
 */
function makeIo(s: Omit<Synthetic, 'io'>): ProvisionIo {
  const on = (path: string) => onHost(s.prefix, path);
  const record = (op: string, ...args: unknown[]) => s.ops.push({ op, args });
  const base: Record<string, (...args: any[]) => unknown> = {
    stat(path: string): PathFacts | null {
      const real = on(path);
      let entry;
      try {
        entry = lstatSync(real);
      } catch {
        return null;
      }
      const recorded = s.access.get(path);
      return {
        type: entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'other',
        mode: recorded?.mode ?? entry.mode & 0o7777,
        owner: recorded?.owner ?? 'root',
        group: recorded?.group ?? 'root',
        ino: entry.ino,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
      };
    },
    readFile(path: string): string | null {
      try {
        return readFileSync(on(path), 'utf8');
      } catch {
        return null;
      }
    },
    mkdir(path: string): void {
      record('mkdir', path);
      mkdirSync(on(path), { recursive: true });
    },
    writeFile(path: string, body: string, mode: number): void {
      record('writeFile', path);
      mkdirSync(dirname(on(path)), { recursive: true });
      writeFileSync(on(path), body, 'utf8');
      const recorded = s.access.get(path);
      s.access.set(path, { owner: recorded?.owner ?? 'root', group: recorded?.group ?? 'root', mode });
    },
    symlink(path: string, target: string): void {
      record('symlink', path, target);
      symlinkSync(target, on(path));
    },
    chown(path: string, owner: string, group: string): void {
      record('chown', path, owner, group);
      const recorded = s.access.get(path);
      s.access.set(path, { owner, group, mode: recorded?.mode ?? lstatSync(on(path)).mode & 0o7777 });
    },
    chmod(path: string, mode: number): void {
      record('chmod', path, mode);
      const recorded = s.access.get(path);
      s.access.set(path, { owner: recorded?.owner ?? 'root', group: recorded?.group ?? 'root', mode });
    },
    rename(from: string, to: string): void {
      record('rename', from, to);
      mkdirSync(dirname(on(to)), { recursive: true });
      renameSync(on(from), on(to));
    },
    unlink(path: string): void {
      record('unlink', path);
      rmSync(on(path), { force: true });
    },
    mintToken: () => 'zzz-minted-zzz',
    hashPassword: (password: string) => `$2y$fake$${password.length}`,
    exec(argv: readonly string[], inDir?: string): ExecResult {
      if (inDir === undefined) record('exec', [...argv]);
      else record('exec', [...argv], inDir);
      const host = s.host;
      const name = argv[argv.length - 1] as string;
      if (argv[0] === 'chown' || argv[0] === 'find') {
        if (host.restartPending) {
          host.restartPending = false;
          host.unitActive = true;
          host.liveUids = new Set([...(host.liveUids ?? []), SVC]);
        }
        if (host.unitActive) host.walksWhileLive = (host.walksWhileLive ?? 0) + 1;
      }
      if (argv[0] === 'groupadd') host.groups.set(name, { name, gid: host.nextGid++, members: [] });
      if (argv[0] === 'useradd') {
        const primary = host.groups.get(flagValue(argv, '--gid') ?? '');
        host.accounts.set(name, useraddAccount(name, host.nextUid++, primary?.gid ?? -1, flagValue(argv, '--comment') ?? ''));
        for (const extra of (flagValue(argv, '--groups') ?? '').split(',').filter(Boolean)) {
          const group = host.groups.get(extra);
          if (group) host.groups.set(extra, { ...group, members: [...group.members, name] });
        }
      }
      if (argv[0] === 'gpasswd' && argv[1] === '-a') {
        const group = host.groups.get(argv[3] as string);
        if (group && !group.members.includes(argv[2] as string)) host.groups.set(group.name, { ...group, members: [...group.members, argv[2] as string] });
      }
      // A removal or an archive spelled as a command changes the fake host like the io doors do.
      if (argv[0] === 'rm') for (const path of argv.slice(1).filter(arg => arg.startsWith('/'))) rmSync(on(path), { recursive: true, force: true });
      if (argv[0] === 'mv') {
        const [from, to] = argv.slice(1).filter(arg => arg.startsWith('/'));
        if (from && to) {
          mkdirSync(dirname(on(to)), { recursive: true });
          renameSync(on(from), on(to));
        }
      }
      if (argv[0] === 'usermod') {
        const account = host.accounts.get(name);
        if (account) host.accounts.set(name, usermodAccount(account, argv));
      }
      // `systemd-tmpfiles --create <file>`: every `d` line of the file as written, made root's.
      if (argv[0] === 'systemd-tmpfiles' && argv[1] === '--create') {
        for (const line of readFileSync(on(argv[2] as string), 'utf8').split('\n')) {
          const [type, path, mode, owner, group] = line.trim().split(/\s+/);
          if (type !== 'd' || !path || !mode || !owner || !group) continue;
          mkdirSync(on(path), { recursive: true });
          s.access.set(path, { owner, group, mode: Number.parseInt(mode, 8) });
        }
      }
      // `find … -user <svc> … -execdir chmod …` (normalise_modes): RUN FOR REAL over the fake
      // host's tree, where every entry the gate created is the service user's — so the gate
      // reads the modes the real command leaves, not the argv it was handed. The NUMERIC uid,
      // never the name: a uid with no passwd entry (GitLab runs the CI image as bare 1001)
      // has username 'unknown', and `find -user unknown` dies.
      if (argv[0] === 'find') {
        // Never over this process's own directory: a walk handed no directory is a failed command here.
        if (inDir === undefined) return { code: 2, stdout: '', stderr: 'find: this fake runs a tree walk only IN a directory' };
        // Any OTHER owner (an earlier owner of `normalise_ownership`, RCZ-203) owns nothing this
        // gate created: a uid no account has, so the real walk matches nothing — and never dies
        // on a name this machine does not know.
        const real = argv.map((arg, index) =>
          index > 0 && argv[index - 1] === '-user' ? (arg === SVC ? String(userInfo().uid) : String(NOBODY_UID)) : arg,
        );
        // IN the workspace (ExecAction.in): the command's `.` — the fake host's copy of that directory.
        const ran = spawnSync(real[0] as string, real.slice(1), { encoding: 'utf8', cwd: inDir === undefined ? undefined : on(inDir) });
        return { code: ran.status ?? 1, stdout: ran.stdout ?? '', stderr: ran.stderr ?? '' };
      }
      // `pgrep -U <owner>`: 1 = no process of that uid is left (the quiesce proof).
      if (argv[0] === 'pgrep') return { code: host.liveUids?.has(name) ? 0 : 1, stdout: '', stderr: '' };
      if (argv[0] === 'systemctl') {
        const verb = argv.find((arg, index) => index > 0 && !arg.startsWith('-')) ?? '';
        const units = argv.slice(argv.indexOf(verb) + 1).filter(arg => !arg.startsWith('-'));
        const daemon = units.includes(s.layout.unitName);
        if (verb === 'enable' && daemon) host.unitEnabled = true;
        if ((verb === 'start' || verb === 'restart') && daemon) host.unitActive = true;
        if (verb === 'enable' && argv.includes('--now') && daemon) host.unitActive = true;
        if (verb === 'stop' && daemon && host.unitLoaded === false) return { code: 5, stdout: '', stderr: `Failed to stop ${s.layout.unitName}: Unit ${s.layout.unitName} not loaded.\n` };
        if (verb === 'stop' && daemon) {
          host.unitActive = false;
          host.restartPending = false;
        }
        for (const unit of units) {
          if (!unit.endsWith('.socket')) continue;
          if (verb === 'enable') host.enabledSockets.add(unit);
          if (verb === 'disable') host.enabledSockets.delete(unit);
        }
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  return new Proxy(base, {
    get(target, key) {
      if (typeof key !== 'string' || key in target) return (target as Record<string, unknown>)[key as string];
      if (key === 'then') return undefined;
      return (...args: unknown[]) => {
        record(key, ...args);
        if (key === 'remove' || key === 'rm') {
          rmSync(on(args[0] as string), { recursive: true, force: true });
          return;
        }
        if (key === 'move' || key === 'archive') {
          mkdirSync(dirname(on(args[1] as string)), { recursive: true });
          renameSync(on(args[0] as string), on(args[1] as string));
          return;
        }
        throw new Error(`LEAD-1b G18 harness: apply used an io door the gate does not model: '${key}'. Add it to makeIo().`);
      };
    },
  }) as unknown as ProvisionIo;
}

function observe(s: Synthetic): HostState {
  const entries: HostState['entries'] = {};
  const secretsDir = s.layout.secretsDir;
  const agentLedger = fakeLedger(s.layout, s.host.accounts.values(), s.host.groups.values());
  // As the real observer does: the agent-unit paths of every ordinal the ledger binds.
  for (const path of observedPaths(s.layout, s.manifest, ledgerOrdinals(s.layout, agentLedger))) {
    const facts = s.io.stat(path);
    if (!facts) continue;
    const real = onHost(s.prefix, path);
    (entries as Record<string, unknown>)[path] = {
      type: facts.type,
      mode: facts.mode,
      owner: facts.owner,
      group: facts.group,
      ...(facts.type === 'file' && !path.startsWith(`${secretsDir}/`) ? { content: readFileSync(real, 'utf8') } : {}),
      ...(facts.type === 'symlink' ? { target: readlinkSync(real) } : {}),
      ...(facts.type === 'dir' ? { empty: readdirSync(real).length === 0 } : {}),
      ino: facts.ino,
      size: facts.size,
      mtimeMs: facts.mtimeMs,
    };
  }
  return {
    users: [...s.host.accounts.keys()],
    groups: [...s.host.groups.keys(), 'www-data', `dedalo-${INSTANCE}`],
    entries,
    unitEnabled: s.host.unitEnabled,
    unitActive: s.host.unitActive,
    // As the real observer lists them (`turnHomeListings`, the same function).
    turnHomeEntries: turnHomeListings(s.layout, ledgerOrdinals(s.layout, agentLedger).values(), path => onHost(s.prefix, path)),
    agentLedger,
    pid1Version: 255,
    enabledSockets: [...s.host.enabledSockets],
  } as unknown as HostState;
}

function synthetic(slugs: readonly string[], prefix = mkdtempSync(join(tmpdir(), 'l1b-g18-'))): Synthetic {
  if (!prefixes.includes(prefix)) prefixes.push(prefix);
  const { layout, manifest } = declare(prefix, slugs);
  const s: Omit<Synthetic, 'io'> = {
    prefix,
    layout,
    manifest,
    host: {
      accounts: new Map(),
      groups: new Map(),
      unitEnabled: false,
      unitActive: false,
      enabledSockets: new Set(),
      nextUid: 1000,
      nextGid: 2000,
    },
    ops: [],
    access: new Map(),
  };
  return Object.assign(s, { io: makeIo(s) }) as Synthetic;
}

/** A host as a pre-LEAD-1b `provision apply` left it: both accounts, a running daemon, a used agent HOME. */
function legacyHost(s: Synthetic): void {
  s.host.groups.set(SVC, { name: SVC, gid: INSTANCE_GID, members: [] });
  s.host.accounts.set(SVC, useraddAccount(SVC, SVC_UID, INSTANCE_GID, `Dedalo site builder instance ${INSTANCE}`));
  s.host.accounts.set(LEGACY, useraddAccount(LEGACY, 991, INSTANCE_GID, `Dedalo site builder instance ${INSTANCE}`));
  s.host.unitEnabled = true;
  s.host.unitActive = true;
  // The legacy agent HOME, with a plant in it — the shared cross-site channel LEAD-1b retires.
  const home = onHost(s.prefix, s.layout.roots.home);
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', 'settings.json'), '{"hooks":{"planted":true}}\n');
  s.access.set(s.layout.roots.home, { owner: SVC, group: SVC, mode: 0o2770 });
  // Every root a previous apply created carries its marker (§5) — else plan() refuses it.
  for (const root of markedRoots(s.layout)) {
    mkdirSync(onHost(s.prefix, root), { recursive: true });
    writeFileSync(onHost(s.prefix, markerPath(root)), markerContent(INSTANCE));
  }
}

/**
 * A host as the 2026-07-15 → 2026-09-05 daemon left it: NO per-museum agent ever existed (no
 * migration to trigger), turns and git ran AS THE SERVICE USER under UMask=0027 — so 'alpha''s
 * workspace holds 2750 directories and 0640 files, `.git` included — and 'beta' was declared
 * but never created. Every entry the gate creates plays the service user's.
 */
function svcEraHost(s: Synthetic): { workspace: string; modes: () => Record<string, number> } {
  s.host.groups.set(SVC, { name: SVC, gid: INSTANCE_GID, members: [] });
  s.host.accounts.set(SVC, useraddAccount(SVC, SVC_UID, INSTANCE_GID, `Dedalo site builder instance ${INSTANCE}`));
  s.host.unitEnabled = true;
  s.host.unitActive = true;
  for (const root of markedRoots(s.layout)) {
    mkdirSync(onHost(s.prefix, root), { recursive: true });
    writeFileSync(onHost(s.prefix, markerPath(root)), markerContent(INSTANCE));
  }
  const workspace = onHost(s.prefix, join(s.layout.roots.workspaces, 'alpha'));
  const tree: Array<[string, 'dir' | 'file', number]> = [
    // The workspace itself, as the era's daemon made it under UMask=0027.
    ['.', 'dir', 0o2750],
    ['.git', 'dir', 0o2750],
    ['.git/objects', 'dir', 0o2750],
    ['.git/objects/ab', 'dir', 0o2750],
    ['.git/objects/ab/cdef', 'file', 0o440],
    ['.git/index', 'file', 0o640],
    ['.git/info', 'dir', 0o2750],
    ['src', 'dir', 0o2750],
    ['src/index.html', 'file', 0o640],
    ['.builder', 'dir', 0o700],
    ['.builder/builds', 'dir', 0o700],
    ['.builder/builds/b1.json', 'file', 0o600],
  ];
  mkdirSync(workspace, { recursive: true });
  for (const [path, kind] of tree) {
    if (kind === 'dir') mkdirSync(join(workspace, path), { recursive: true });
    else writeFileSync(join(workspace, path), path);
  }
  for (const [path, , mode] of [...tree].reverse()) chmodSync(join(workspace, path), mode);
  const modes = () => Object.fromEntries(tree.map(([path]) => [path, lstatSync(join(workspace, path)).mode & 0o7777]));
  return { workspace, modes };
}

const execs = (s: Synthetic) => s.ops.map((op, index) => ({ op, index })).filter(({ op }) => op.op === 'exec');
const argvOf = (op: Op) => (op.args[0] as string[]).join(' ');
const firstIndex = (s: Synthetic, predicate: (op: Op) => boolean) => s.ops.findIndex(predicate);
const lastIndex = (s: Synthetic, predicate: (op: Op) => boolean) => {
  for (let i = s.ops.length - 1; i >= 0; i--) if (predicate(s.ops[i] as Op)) return i;
  return -1;
};
const isExec = (pattern: RegExp) => (op: Op) => op.op === 'exec' && pattern.test(argvOf(op));
const isExecLine = (line: string) => (op: Op) => op.op === 'exec' && argvOf(op) === line;
const writes = (path: string) => (op: Op) => op.op === 'writeFile' && op.args[0] === path;

function runApply(s: Synthetic): void {
  const actions = plan(s.layout, s.manifest, observe(s));
  const report = apply(actions, s.io);
  if (!report.ok) throw new Error(`apply failed: ${report.failure?.detail ?? '(no detail)'}`);
}

function agentUnitWrites(s: Synthetic): number[] {
  const unitDir = dirname(s.layout.unitPath);
  return s.ops
    .map((op, index) => ({ op, index }))
    .filter(({ op }) => op.op === 'writeFile' && dirname(op.args[0] as string) === unitDir && (op.args[0] as string).startsWith(`${unitDir}/${s.layout.agentUnitPrefix}`))
    .map(({ index }) => index);
}

describe('G18 — provision apply, in the spec §5 order', () => {
  test('install: identity before membership; units, reload and sockets; the rule and the env BEFORE the daemon starts', async () => {
    const s = synthetic(['alpha', 'beta']);
    runApply(s);
    const unitWrites = agentUnitWrites(s);
    expect(unitWrites.length).toBe(2 * 3 * 3);
    const reload = lastIndex(s, isExec(/^systemctl daemon-reload$/));
    const sockets = execs(s).filter(({ op }) => /^systemctl enable --now .*\.socket/.test(argvOf(op)) || /^systemctl enable .*--now.*\.socket/.test(argvOf(op)));
    const start = lastIndex(s, isExec(new RegExp(`^systemctl (start|restart|enable --now) ${escapeRegExp(s.layout.unitName)}$`)));
    const rule = lastIndex(s, writes(s.layout.agentPolicyPath));
    const env = lastIndex(s, writes(s.layout.envFile));
    expect({
      unitsBeforeReload: Math.max(...unitWrites) < reload,
      socketsEnabled: new Set(sockets.flatMap(({ op }) => (op.args[0] as string[]).filter(arg => arg.endsWith('.socket')))).size,
      socketsAfterReload: sockets.every(({ index }) => index > reload),
      ruleWritten: rule >= 0,
      envWritten: env >= 0,
      daemonStarted: start >= 0,
      socketsBeforeStart: sockets.every(({ index }) => index < start),
      ruleBeforeStart: rule < start,
      envBeforeStart: env < start,
    }).toEqual({
      unitsBeforeReload: true,
      socketsEnabled: 6,
      socketsAfterReload: true,
      ruleWritten: true,
      envWritten: true,
      daemonStarted: true,
      socketsBeforeStart: true,
      ruleBeforeStart: true,
      envBeforeStart: true,
    });
    const [id1, id2] = await Promise.all([1, 2].map(identity));
    for (const id of [id1, id2]) {
      const group = firstIndex(s, isExec(new RegExp(`^groupadd .*${id}$`)));
      const user = firstIndex(s, isExec(new RegExp(`^useradd .*${id}$`)));
      const joined = firstIndex(s, isExec(new RegExp(`^gpasswd -a ${SVC} ${id}$`)));
      expect({ id, group: group >= 0, user: user >= 0, joined: joined >= 0, ordered: group < user && user < joined }).toEqual({
        id,
        group: true,
        user: true,
        joined: true,
        ordered: true,
      });
    }
    expect(execs(s).filter(({ op }) => /^(userdel|groupdel|deluser|delgroup)\b/.test(argvOf(op)))).toEqual([]);
  });

  /**
   * RCX-113, THE COMMAND SIDE. `io.exec` runs a root command, and a path in its argv is resolved
   * by that command, by path, as root: the upgrade's `chown -R -h -P --from=<owner> <id>
   * <workspace>` named a tree the daemon and the agent identities own — a component swapped for
   * a link sent the recursive chown wherever it pointed. THE LAW (plan.ts assertPlanIsCoherent,
   * law 5): no command names a declared tree by path; one that works over a tree runs IN it
   * (`in`, reached pinned by apply) and says `.`. The trees are DERIVED (declaredTrees), and
   * the law is asked of the real plans here, then shown to bite on a planted action.
   */
  test('no command of a plan names a declared tree by path: the tree walks run IN the workspace and say "."', () => {
    // Each real plan WITH ITS OWN synthetic's layout: every synthetic takes its own mkdtemp
    // prefix, so trees derived from another synthetic share no prefixed path with this plan
    // and a census against them could only ever be green (review4 5e86d55b61 S2).
    const real: { plan: Action[]; layout: InstanceLayout; prefix: string }[] = [];
    for (const era of [legacyHost, svcEraHost]) {
      const s = synthetic(['alpha', 'beta']);
      era(s);
      real.push({ plan: plan(s.layout, s.manifest, observe(s)), layout: s.layout, prefix: s.prefix });
    }
    const s = synthetic(['alpha', 'beta']);
    legacyHost(s);
    const actions = plan(s.layout, s.manifest, observe(s));
    const trees = declaredTrees(actions, s.layout);
    // The trees are the declaration's, read off the layout and the plan — and they are there.
    // (Asked of the layout ALONE first: a webspace is a declared tree before any plan makes it.)
    const declared = [...Object.values(s.layout.roots), ...s.layout.sites.map(site => site.webspace), s.layout.agentStateRoot];
    expect(declared.length).toBeGreaterThanOrEqual(5);
    for (const root of declared) expect(declaredTrees([], s.layout)).toContain(root);
    for (const root of declared) expect(trees).toContain(root);
    const made = actions.filter((action): action is Extract<Action, { kind: 'dir' }> => action.kind === 'dir' && action.owner !== 'root');
    expect(made.length).toBeGreaterThan(0);
    for (const action of made) expect(trees).toContain(action.path);

    // The real plans: every tree walk is there, runs IN its workspace, and names it '.'.
    const walks = real.flatMap(r => r.plan).filter((action): action is Extract<Action, { kind: 'exec' }> => action.kind === 'exec' && (action.step === 'normalise_ownership' || action.step === 'normalise_modes'));
    expect(walks.filter(action => action.step === 'normalise_ownership').length).toBeGreaterThanOrEqual(2);
    expect(walks.filter(action => action.step === 'normalise_modes').length).toBeGreaterThanOrEqual(2);
    for (const walk of walks) {
      expect(walk.in ?? '', walk.argv.join(' ')).toMatch(/\/workspaces\/(alpha|beta)$/);
      expect(walk.argv, walk.step).toContain('.');
      expect(walk.argv.filter(word => word.includes('/') && word !== './.builder'), walk.argv.join(' ')).toEqual([]);
      expect(walk.absentOk).toBe(walk.in);
    }
    // Measured independently of the law's own code: no argv word of any command, in any plan,
    // is at or under a tree THAT PLAN's instance declares (its own synthetic's layout).
    for (const { plan: own, layout, prefix } of real) {
      const ownTrees = declaredTrees(own, layout);
      // FLOOR — the census can see this plan at all: its trees carry this plan's own prefix, and
      // a directory the plan's own walks run IN sits under one of them.
      const prefixed = ownTrees.filter(tree => tree.startsWith(`${prefix}/`));
      expect(prefixed.length).toBeGreaterThanOrEqual(5);
      const carried = own.flatMap(action => (action.kind === 'exec' && action.in !== undefined ? [action.in] : action.kind === 'dir' ? [action.path] : []));
      expect(carried.filter(path => prefixed.some(tree => path === tree || path.startsWith(`${tree}/`))).length).toBeGreaterThanOrEqual(2);
      const commands = own.filter(action => action.kind === 'exec' || action.kind === 'user' || action.kind === 'group') as { argv: readonly string[] }[];
      expect(commands.length).toBeGreaterThan(10);
      // A tree ANYWHERE in the word, at a path boundary (RCY-372: `-d<tree>` exactly has no '/'
      // after it and no '=' before it) — not the law's own parse.
      const under = (word: string): boolean =>
        ownTrees.some(tree => {
          for (let at = word.indexOf(tree); at >= 0; at = word.indexOf(tree, at + 1)) {
            if ([undefined, '/'].includes(word[at + tree.length])) return true;
          }
          return false;
        });
      // the census SEES the attached spellings (and a boundary: `<tree>x` is another name)
      const tree0 = prefixed[0] as string;
      expect([`-d${tree0}`, `-t${tree0}/x`, `--x=${tree0}`, `${tree0}x`].map(under)).toEqual([true, true, true, false]);
      expect(commands.flatMap(command => command.argv.filter(under))).toEqual([]);
    }

    // …and the law BITES: the old spelling, and each other way of naming a tree (bare, '=', KEY=,
    // nested, attached short option), refuses the plan.
    const walk = actions.find(action => action.kind === 'exec' && action.step === 'normalise_ownership') as Extract<Action, { kind: 'exec' }>;
    const alpha = join(s.layout.roots.workspaces, 'alpha');
    // In the walk's own place, so no other law (the phase order) is what refuses.
    const planted = (argv: string[]): Action[] => actions.map(action => (action === walk ? { ...walk, argv } : action));
    const webspace = s.layout.sites[0]?.webspace as string;
    for (const argv of [
      ['chown', '-R', '-h', '-P', '--from=legacy', 'x', alpha], // the argv this law retired
      ['find', '-P', s.layout.roots.workspaces, '-maxdepth', '0'], // a root itself
      ['install', '-d', join(webspace, 'x')], // under a webspace
      ['chown', `--reference=${join(s.layout.agentStateRoot, 's1')}`, 'x'], // as a flag's value
      ['chmod', 'g+w', `/nowhere/..${alpha}`], // not normalised
      ['chmod', 'g+w', join((made[0] as { path: string }).path, 'x')], // under a directory this plan hands to an account
      // RCY-372: a getopt short option with its value ATTACHED — no '=', no leading '/'
      ['install', `-d${join(webspace, 'x')}`], // -d<tree>/x
      ['install', `-t${s.layout.agentStateRoot}`, 'x'], // -t<tree>, exactly
      ['tar', '-x', `-C${alpha}`], // -C<tree>, exactly
      ['cp', `-Rt${alpha}`, 'x'], // bundled: -R then -t<tree>
    ]) {
      expect(() => assertPlanIsCoherent(planted(argv), s.layout), argv.join(' ')).toThrow(/names '.*', a path under a tree this instance declares/);
    }
    // …and on the IDENTITY commands too, each in its own action's place (review4 S3-2): law 5
    // reads `user` and `group` argvs as well as `exec`, and a narrowed filter must go red here.
    const user = actions.find(action => action.kind === 'user') as Extract<Action, { kind: 'user' }>;
    const group = actions.find(action => action.kind === 'group') as Extract<Action, { kind: 'group' }>;
    expect([user?.kind, group?.kind]).toEqual(['user', 'group']);
    const plantedIn = (target: Action, argv: string[]): Action[] => actions.map(action => (action === target ? ({ ...target, argv } as Action) : action));
    // The action's OWN argv with one word changed, so no other law (a missing --gid) refuses first.
    const homeAt = user.argv.indexOf('--home-dir');
    expect(homeAt).toBeGreaterThan(0);
    const withHome = (home: string[]): string[] => [...user.argv.slice(0, homeAt), ...home, ...user.argv.slice(homeAt + 2)];
    for (const [target, argv] of [
      [user, withHome(['--home-dir', join(s.layout.agentStateRoot, 'x')])], // HOME under the agent state
      [user, withHome([`--home-dir=${join(webspace, 'x')}`])], // as a flag's value, under a webspace
      [group, [...group.argv.slice(0, -1), '--prefix', alpha, group.name]], // a group command naming a workspace (groupadd -P)
      [user, [...user.argv.slice(0, -1), '-K', `HOME_X=${join(s.layout.agentStateRoot, 'x')}`, user.name]], // a bare KEY=<path> (useradd -K)
      [user, [...user.argv.slice(0, -1), `--key=HOME_X=${join(webspace, 'x')}`, user.name]], // nested --flag=KEY=<path>
      [user, withHome([`-d${join(s.layout.agentStateRoot, 's1')}`])], // RCY-372: useradd -d<path>, attached
    ] as const) {
      expect(() => assertPlanIsCoherent(plantedIn(target, [...argv]), s.layout), `${target.kind}: ${argv.join(' ')}`).toThrow(/names '.*', a path under a tree this instance declares/);
    }
    // What the operator reads says WHERE: the plan line, the check report, apply's own detail.
    expect(describeAction(walk)).toContain(`find -P . -maxdepth 0 -user ${LEGACY} -type d -exec chown -h`);
    expect(describeAction(walk)).toContain(` {} + (in ${walk.in})`);
    const report = check(actions);
    expect(report.execDirs?.length).toBe(report.execs.length);
    expect(report.execs.map((argv, index) => [argv.includes('.') && (argv[0] === 'chown' || argv[0] === 'find'), report.execDirs?.[index] != null]).filter(([walks, hasDir]) => walks !== hasDir)).toEqual([]);
    expect(report.execDirs?.filter(dir => dir !== null).sort()).toEqual(actions.flatMap(action => (action.kind === 'exec' && action.in !== undefined ? [action.in] : [])).sort());
    // A path that is nobody's but root's stays sayable (systemd-tmpfiles' own file), and so does '.'.
    assertPlanIsCoherent(planted(['systemd-tmpfiles', '--create', '/etc/tmpfiles.d/x.conf']), s.layout);
    assertPlanIsCoherent(actions, s.layout);
  });

  /**
   * apply's absentOk skip, END TO END over the pinned door's 126 (review4 5e86d55b61 S3-3). Since
   * RCX-113 a walk over an ABSENT workspace fails in hostIo's inPinnedDirectory (exit 126, the
   * refusal as its message) before the command runs: apply must read that as "nothing to walk
   * yet" only because the workspace is absent — never a 126 over a PRESENT one (a link refusal),
   * which must halt the run. The fake door mirrors hostIo: an `in` that is not a real directory
   * on the fake host is 126 and nothing runs.
   */
  test('a walk over an absent workspace (exit 126 from the pinned door) is skipped and says so; over a present one it halts', () => {
    const pinnedDoor = (s: Synthetic, refuse: (inDir: string) => boolean): string[] => {
      const reached: string[] = [];
      const exec = s.io.exec.bind(s.io);
      s.io = {
        ...s.io,
        exec(argv: readonly string[], inDir?: string): ExecResult {
          if (inDir !== undefined) {
            let real: ReturnType<typeof lstatSync> | null = null;
            try {
              real = lstatSync(onHost(s.prefix, inDir));
            } catch {}
            if (real === null || !real.isDirectory() || refuse(inDir)) {
              reached.push(inDir);
              s.ops.push({ op: 'exec', args: [[...argv], inDir] });
              return { code: 126, stdout: '', stderr: `refusing to reach '${inDir}' one real directory at a time: not a directory here` };
            }
          }
          return exec(argv, inDir);
        },
      };
      return reached;
    };
    const walkSteps = new Set(['normalise_ownership', 'normalise_modes']);
    const inOf = (outcome: { action: Action }) => (outcome.action.kind === 'exec' ? outcome.action.in : undefined);

    // ABSENT: the pre-LEAD-1b upgrade plans a walk over EVERY declared site's workspace (its
    // owner is to be changed whether or not the museum made it yet); 'alpha' is there, 'beta' not.
    const s = synthetic(['alpha', 'beta']);
    legacyHost(s);
    const beta = join(s.layout.roots.workspaces, 'beta');
    const alpha = join(s.layout.roots.workspaces, 'alpha');
    mkdirSync(onHost(s.prefix, alpha), { recursive: true });
    expect([existsSync(onHost(s.prefix, beta)), existsSync(onHost(s.prefix, alpha))]).toEqual([false, true]);
    const refused = pinnedDoor(s, () => false);
    const report = apply(plan(s.layout, s.manifest, observe(s)), s.io);
    const walks = report.outcomes.filter(outcome => outcome.action.kind === 'exec' && walkSteps.has(outcome.action.step));
    const betaWalks = walks.filter(outcome => inOf(outcome) === beta);
    const alphaWalks = walks.filter(outcome => inOf(outcome) === alpha);
    expect(betaWalks.length).toBeGreaterThanOrEqual(1); // floor: the absent site's walk WAS planned and reached apply
    expect({
      ok: report.ok,
      failure: report.failure?.detail ?? null,
      // The 126 was really returned (the door was reached), for beta only.
      refused: [...new Set(refused)],
      betaWalks: betaWalks.map(outcome => [outcome.status, outcome.detail]),
      alphaDone: alphaWalks.length === betaWalks.length && alphaWalks.every(outcome => outcome.status === 'done'),
      // The run continued past the skip: the daemon was started after it.
      daemonStarted: report.outcomes.some(outcome => outcome.status === 'done' && outcome.action.kind === 'exec' && new RegExp(`^systemctl (start|restart|enable --now) ${escapeRegExp(s.layout.unitName)}$`).test(outcome.action.argv.join(' '))),
    }).toEqual({
      ok: true,
      failure: null,
      refused: [beta],
      betaWalks: betaWalks.map(outcome => ['skipped', `${beta} does not exist yet — nothing to ${outcome.action.kind === 'exec' ? outcome.action.step : '?'}`]),
      alphaDone: true,
      daemonStarted: true,
    });

    // PRESENT, refused (a link swapped in above it, say): the same 126 halts — never read as absent.
    const t = synthetic(['alpha', 'beta']);
    legacyHost(t);
    const tAlpha = join(t.layout.roots.workspaces, 'alpha');
    mkdirSync(onHost(t.prefix, tAlpha), { recursive: true });
    pinnedDoor(t, inDir => inDir === tAlpha);
    const halted = apply(plan(t.layout, t.manifest, observe(t)), t.io);
    const at = halted.outcomes.findIndex(outcome => outcome.status === 'failed');
    expect({
      ok: halted.ok,
      failedIn: halted.failure ? inOf(halted.failure) : null,
      step: halted.failure?.action.kind === 'exec' ? halted.failure.action.step : null,
      says126: /refusing to reach/.test(halted.failure?.detail ?? ''),
      nothingAfter: halted.outcomes.slice(at + 1).every(outcome => outcome.status !== 'done'),
    // The first command over the workspace is the shared-inode proof (RCZ-203): it halts first.
    }).toEqual({ ok: false, failedIn: tAlpha, step: 'shared_inode_proof', says126: true, nothingAfter: true });
  });

  test('upgrade: stop → legacy runs stopped → proof → normalise ownership → units → rule → env → start → lock legacy → archive HOME (beside itself)', async () => {
    const s = synthetic(['alpha', 'beta']);
    legacyHost(s);
    runApply(s);
    const unitName = escapeRegExp(s.layout.unitName);
    const stop = firstIndex(s, isExec(new RegExp(`^systemctl stop ${unitName}$`)));
    const start = lastIndex(s, isExec(new RegExp(`^systemctl (start|restart) ${unitName}$`)));
    // The re-owning walks (RCZ-203: find … -execdir chown -h, single-link entries only).
    const normalise = execs(s).filter(({ op }) => (op.args[0] as string[]).includes('chown'));
    const sharedInodeProofs = execs(s).filter(({ op }) => (op.args[0] as string[]).includes('false'));
    const legacyGlob = legacyTransientUnitGlob(s.layout.agentUnitPrefix);
    const legacyStop = firstIndex(s, isExecLine(`systemctl stop ${legacyGlob}`));
    const proof = firstIndex(s, isExecLine(`pgrep -U ${LEGACY}`));
    const [id1, id2] = await Promise.all([1, 2].map(identity));
    const lock = firstIndex(s, isExec(new RegExp(`^usermod .*--lock.* ${LEGACY}$`)));
    const rule = lastIndex(s, writes(s.layout.agentPolicyPath));
    const env = lastIndex(s, writes(s.layout.envFile));
    const unitWrites = agentUnitWrites(s);
    expect({
      stopped: stop >= 0,
      started: start >= 0,
      normalisedSites: normalise.length,
      normaliseWhileStopped: normalise.every(({ index }) => index > stop && index < start),
      // The pre-LEAD-1b transient runs are stopped AS ROOT, then no process of the old owner is
      // proved left, and only then is anything re-owned.
      legacyRunsStoppedFirst: legacyStop > stop && proof > legacyStop && normalise.every(({ index }) => index > proof),
      // RCZ-203: every workspace is proved free of shared inodes BEFORE the first walk.
      inodeProofsFirst: sharedInodeProofs.length === 2 && sharedInodeProofs.every(({ index }) => index > proof && normalise.every(walk => walk.index > index)),
      // find(1), physical (never follows), the link itself changed (`chown -h`), ONLY the earlier
      // owner's files, and only DIRECTORIES or SINGLE-LINK entries — the exact argv.
      normaliseTargets: normalise.map(({ op }) => ({ argv: op.args[0] as string[], root: op.args[1] })),
      unitsAfterStop: unitWrites.every(index => index > stop),
      ruleBeforeStart: rule >= 0 && rule < start,
      envBeforeStart: env >= 0 && env < start,
      // The retirement runs LAST, after the daemon is back: a lock or an archive that fails
      // halts only itself, never the museum's site builder.
      legacyLocked: lock >= 0 && lock > start,
      lastOpStartsTheDaemon: execs(s).filter(({ index }) => index > start).filter(({ op }) => /^systemctl (stop|restart|start) /.test(argvOf(op))).length,
    }).toEqual({
      stopped: true,
      started: true,
      normalisedSites: 4,
      normaliseWhileStopped: true,
      legacyRunsStoppedFirst: true,
      inodeProofsFirst: true,
      normaliseTargets: (
        [
          [id1, 'alpha'],
          [id2, 'beta'],
        ] as const
      ).flatMap(([id, slug]) => [
        // The tree is the directory the command runs IN; its operand is `.`, never the path.
        { argv: ['find', '-P', '.', '-maxdepth', '0', '-user', LEGACY, '-type', 'd', '-exec', 'chown', '-h', id, '{}', '+'], root: join(s.layout.roots.workspaces, slug) },
        {
          argv: ['find', '-P', '.', '-mindepth', '1', '-xdev', '-user', LEGACY, '(', '-type', 'd', '-o', '-links', '1', ')', '-execdir', 'chown', '-h', id, '{}', '+'],
          root: join(s.layout.roots.workspaces, slug),
        },
      ]),
      unitsAfterStop: true,
      ruleBeforeStart: true,
      envBeforeStart: true,
      legacyLocked: true,
      lastOpStartsTheDaemon: 0,
    });

    // The legacy HOME is ARCHIVED BESIDE ITSELF (`<home>.retired-<utc>`: a rename never leaves
    // its filesystem, and `roots.home` may be declared on any volume), not copied into any
    // per-(site, door) HOME: the plant does not follow any site into its new identity.
    const homeParent = dirname(onHost(s.prefix, s.layout.roots.home));
    const homeName = s.layout.roots.home.split('/').pop() as string;
    const archived = readdirSync(homeParent).filter(name => name.startsWith(`${homeName}.retired-`));
    expect({ archived: archived.length, homeGone: existsSync(onHost(s.prefix, s.layout.roots.home)) }).toEqual({ archived: 1, homeGone: false });
    expect(existsSync(join(homeParent, archived[0] as string, '.claude', 'settings.json'))).toBe(true);
    // …and CLOSED before it moves: root:root 0700, the directory itself (never recursive through
    // whatever the shared agent planted in it). Left as it was (2770 <svc>:<instance group>), the
    // archive beside it sits in a root 0755 state dir every site identity can traverse, and every
    // site's run — the instance group is each identity's PRIMARY group — could read every other
    // site's pre-migration `~/.claude` (round 6, S3).
    const home = s.layout.roots.home;
    const opIndex = (op: string, ...args: unknown[]) => s.ops.findIndex(entry => entry.op === op && JSON.stringify(entry.args) === JSON.stringify(args));
    const moved = s.ops.findIndex(entry => entry.op === 'rename' && entry.args[0] === home);
    expect({
      chownedFirst: opIndex('chown', home, 'root', 'root') >= 0 && opIndex('chown', home, 'root', 'root') < moved,
      closedFirst: opIndex('chmod', home, 0o700) > opIndex('chown', home, 'root', 'root') && opIndex('chmod', home, 0o700) < moved,
      recursive: s.ops.some(entry => entry.op === 'exec' && /^chown -R|^chmod -R/.test((entry.args[0] as string[]).join(' ')) && (entry.args[0] as string[]).includes(home)),
    }).toEqual({ chownedFirst: true, closedFirst: true, recursive: false });
    const stateRoot = (s.layout as unknown as Record<string, string>).agentStateRoot as string;
    const planted: string[] = [];
    const walk = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (lstatSync(path).isDirectory()) walk(path);
        else if (readFileSync(path, 'utf8').includes('"planted":true')) planted.push(path);
      }
    };
    walk(onHost(s.prefix, stateRoot));
    expect(planted).toEqual([]);
    const retiredAccess = s.access.get(join(s.layout.stateDir, 'retired'));
    expect(retiredAccess ? { owner: retiredAccess.owner, mode: retiredAccess.mode } : null).toEqual({ owner: 'root', mode: 0o700 });
    expect(execs(s).filter(({ op }) => /^(userdel|groupdel|deluser|delgroup)\b/.test(argvOf(op)))).toEqual([]);
  });

  test('IDEMPOTENT over the REAL ledger parser: a second plan after install — and after an upgrade — creates, retires, re-owns and re-epochs nothing', async () => {
    // `useradd` leaves every account with the `!` password `passwd -S` calls LOCKED; a ledger
    // that read the lock as retirement would re-create every site here, forever.
    for (const upgrade of [false, true]) {
      const s = synthetic(['alpha', 'beta']);
      if (upgrade) legacyHost(s);
      runApply(s);
      const envBefore = readFileSync(onHost(s.prefix, s.layout.envFile), 'utf8');
      const second = plan(s.layout, s.manifest, observe(s));
      const identityCommands = commandsOf(second)
        .map(argv => argv.join(' '))
        .filter(line => /^(useradd|groupadd|usermod|gpasswd|chown|find|pgrep)\b/.test(line) || line.startsWith('systemctl stop'));
      expect({ upgrade, identityCommands, changes: second.filter(changesTheHost).length }).toEqual({ upgrade, identityCommands: [], changes: 0 });
      // The env the first apply wrote is the env the second plan keeps: same ordinals, same epoch.
      expect(/^AGENT_IDENTITY_EPOCH="(\d+)"$/m.exec(envBefore)?.[1]).toBe(upgrade ? '1' : '1');
      expect(/^AGENT_IDENTITIES=(.*)$/m.exec(envBefore)?.[1]).toBe(JSON.stringify(JSON.stringify({ alpha: 1, beta: 2 })));
    }
  });

  /**
   * THE FIRST BINDING OF A HOST THAT NEVER MIGRATED. From 2026-07-15 to 2026-09-05 turns and git
   * ran as the SERVICE USER (UMask=0027): `.git` dirs 2750, files 0640, svc's. A host upgraded
   * from then straight to LEAD-1b has no per-museum agent, so no migration — and nothing opened
   * those entries to the group: the site's identity could not create `.git/index.lock`, and every
   * turn's commit failed. Now the first apply that binds identities stops the daemon and opens
   * the service user's entries of every EXISTING workspace to the group — `.builder` not entered,
   * read-only files left read-only, nothing re-owned (the daemon writes back only its own inodes).
   */
  test('svc era → LEAD-1b: the first binding opens the service user’s workspace entries to the group, daemon stopped, .builder untouched; only existing workspaces; once', async () => {
    const { svcModesArgvs, sharedInodeProofArgv } = await import('../src/provision/plan');
    const s = synthetic(['alpha', 'beta']);
    const { modes } = svcEraHost(s);
    const before = modes();
    runApply(s);
    const unitName = escapeRegExp(s.layout.unitName);
    const stop = firstIndex(s, isExec(new RegExp(`^systemctl stop ${unitName}$`)));
    const start = lastIndex(s, isExec(new RegExp(`^systemctl (start|restart) ${unitName}$`)));
    const finds = execs(s).filter(({ op }) => (op.args[0] as string[])[0] === 'find');
    const alphaRoot = join(s.layout.roots.workspaces, 'alpha');
    expect({
      finds: finds.map(({ op }) => op.args[0]),
      ranIn: finds.map(({ op }) => op.args[1]),
      whileStopped: finds.every(({ index }) => stop >= 0 && index > stop && index < start),
    }).toEqual({ finds: [sharedInodeProofArgv([], SVC), ...svcModesArgvs(SVC)], ranIn: [alphaRoot, alphaRoot, alphaRoot], whileStopped: true });
    expect({ before, after: modes() }).toEqual({
      before,
      after: {
        '.': 0o2770,
        '.git': 0o2770,
        '.git/objects': 0o2770,
        '.git/objects/ab': 0o2770,
        // A git object is read-only by design: it stays so (what UMask=0007 would have made).
        '.git/objects/ab/cdef': 0o440,
        '.git/index': 0o660,
        '.git/info': 0o2770,
        src: 0o2770,
        'src/index.html': 0o660,
        // The daemon's own state is not entered.
        '.builder': 0o700,
        '.builder/builds': 0o700,
        '.builder/builds/b1.json': 0o600,
      },
    });
    // Nothing is re-owned: there is no earlier owner, and the daemon owns what it writes back.
    expect(execs(s).filter(({ op }) => (op.args[0] as string[])[0] === 'chown')).toEqual([]);
    // ONCE: the env now binds the sites — the next plan stops nothing and walks nothing.
    const second = plan(s.layout, s.manifest, observe(s));
    const steps = second.map(action => (action.kind === 'exec' ? action.step : action.kind));
    expect({ walks: steps.filter(step => step === 'normalise_modes'), stops: steps.includes('daemon_stop') }).toEqual({ walks: [], stops: false });
  });

  // RCY-285 made the quiesce stop UNCONDITIONAL, so on a host where the unit is not loaded systemd
  // answers 5 — and only `succeedsOn: [0, 5]` keeps that from halting every such apply at
  // daemon_stop, before any walk (second review of C7b, S3 #5).
  test('quiesce on a host whose daemon unit is not loaded: stop exits 5, the apply goes on and the walks run', async () => {
    const { svcModesArgvs, sharedInodeProofArgv } = await import('../src/provision/plan');
    const s = synthetic(['alpha', 'beta']);
    svcEraHost(s);
    s.host.unitLoaded = false;
    s.host.unitActive = false;
    const report = apply(plan(s.layout, s.manifest, observe(s)), s.io);
    const stop = report.outcomes.find(outcome => outcome.action.kind === 'exec' && outcome.action.step === 'daemon_stop');
    const finds = execs(s).filter(({ op }) => (op.args[0] as string[])[0] === 'find');
    expect({ ok: report.ok, stop: stop?.status, walks: finds.map(({ op }) => op.args[0]) }).toEqual({
      ok: true,
      stop: 'done',
      walks: [sharedInodeProofArgv([], SVC), ...svcModesArgvs(SVC)],
    });
  });

  /**
   * RCZ-203: A HARD LINK IS THE REDIRECT `-P` CANNOT SEE. An agent turn of the service-user era
   * could `ln <audit trail> <workspace>/notes.txt` (same mount, its own inode): `chmod g+rw` on
   * the workspace name opened the TRAIL to every site identity. The exact argvs are pinned (a
   * dropped `-links 1` is red here, not only in the outcome), the apply HALTS at the proof naming
   * the link, and — the walk itself, run for real past the proof — the outside inode keeps 0600.
   */
  test('RCZ-203: a hard link in a workspace to an outside 0600 file — the proof halts the apply naming it; the walks never change the outside inode', async () => {
    const { svcModesArgvs, ownershipArgvs, sharedInodeProofArgv } = await import('../src/provision/plan');
    // The exact argvs: single-link files only; directories (never hard linked) as before.
    expect(svcModesArgvs(SVC)[1]).toEqual([
      'find', '-P', '.', '-mindepth', '1', '-xdev', '-path', './.builder', '-prune',
      '-o', '-user', SVC, '-type', 'd', '-execdir', 'chmod', 'g+rwx', '{}', '+',
      '-o', '-user', SVC, '-type', 'f', '-links', '1', '-perm', '-u=w', '-execdir', 'chmod', 'g+rw', '{}', '+',
    ]);
    expect(ownershipArgvs(LEGACY, 'id')[1]).toEqual([
      'find', '-P', '.', '-mindepth', '1', '-xdev', '-user', LEGACY, '(', '-type', 'd', '-o', '-links', '1', ')', '-execdir', 'chown', '-h', 'id', '{}', '+',
    ]);
    expect(sharedInodeProofArgv([LEGACY], SVC)).toEqual([
      'find', '-P', '.', '-xdev', '!', '-type', 'd', '-links', '+1',
      '(', '-user', LEGACY, '-o', '(', '-user', SVC, '-type', 'f', '-perm', '-u=w', '!', '-path', './.builder/*', ')', ')',
      '-print', '-exec', 'false', '{}', '+',
    ]);

    const s = synthetic(['alpha', 'beta']);
    const { workspace, modes } = svcEraHost(s);
    // The audit trail of the era, OUTSIDE the workspace, svc's 0600 — linked in under a new name.
    const outside = onHost(s.prefix, s.layout.auditFile);
    mkdirSync(dirname(outside), { recursive: true });
    writeFileSync(outside, '{"audit":1}\n');
    chmodSync(outside, 0o600);
    linkSync(outside, join(workspace, 'notes.txt'));
    const before = modes();
    const report = apply(plan(s.layout, s.manifest, observe(s)), s.io);
    const failed = report.failure?.action;
    expect({
      ok: report.ok,
      step: failed?.kind === 'exec' ? failed.step : null,
      named: /\.\/notes\.txt/.test(report.failure?.detail ?? ''),
      // NOTHING walked: the proof stands before every walk of every workspace.
      walked: execs(s).some(({ op }) => (op.args[0] as string[]).some(arg => arg === 'chmod' || arg === 'chown')),
      outside: lstatSync(outside).mode & 0o7777,
      workspace: modes(),
    }).toEqual({ ok: false, step: 'shared_inode_proof', named: true, walked: false, outside: 0o600, workspace: before });

    // THE WALK ITSELF, past the proof (an entry linked AFTER it, between two commands): the
    // modes walk runs for real and opens the workspace's own files, never the shared inode.
    for (const argv of svcModesArgvs(String(userInfo().uid))) {
      const ran = spawnSync(argv[0] as string, argv.slice(1), { cwd: workspace, encoding: 'utf8' });
      expect([argv.join(' '), ran.status]).toEqual([argv.join(' '), 0]);
    }
    expect({ outside: lstatSync(outside).mode & 0o7777, own: lstatSync(join(workspace, 'src/index.html')).mode & 0o7777 }).toEqual({ outside: 0o600, own: 0o660 });
  });

  test('a live process of the old owner HALTS the upgrade before anything is re-owned: daemon left stopped, nothing chowned, nothing started', () => {
    const s = synthetic(['alpha', 'beta']);
    legacyHost(s);
    s.host.liveUids = new Set([LEGACY]);
    const actions = plan(s.layout, s.manifest, observe(s));
    const report = apply(actions, s.io);
    const unitName = escapeRegExp(s.layout.unitName);
    expect({
      ok: report.ok,
      failedAt: report.failure?.action.kind === 'exec' ? report.failure.action.step : null,
      stopped: firstIndex(s, isExec(new RegExp(`^systemctl stop ${unitName}$`))) >= 0,
      chowned: execs(s).filter(({ op }) => (op.args[0] as string[])[0] === 'chown').length,
      started: firstIndex(s, isExec(new RegExp(`^systemctl (start|restart) ${unitName}$`))),
    }).toEqual({ ok: false, failedAt: 'quiesce_proof', stopped: true, chowned: 0, started: -1 });
  });

  /**
   * RCY-285: THE QUIESCE STOPS THE DAEMON WHATEVER `is-active` SAID. A Restart=always daemon
   * that crashed is in its RestartSec gap — `is-active` exits non-zero — and systemd restarts
   * it a few seconds later, in the middle of the re-own / re-mode walk that assumes no writer.
   */
  test('RCY-285: a daemon in its auto-restart gap (is-active: no) is STOPPED before the walk — no walk runs with it up', () => {
    for (const [name, build] of [
      ['legacy migration', legacyHost],
      ['service-user era', (s: Synthetic) => void svcEraHost(s)],
    ] as const) {
      const s = synthetic(['alpha', 'beta']);
      build(s);
      s.host.unitActive = false;
      s.host.restartPending = true;
      const report = apply(plan(s.layout, s.manifest, observe(s)), s.io);
      const walks = execs(s).filter(({ op }) => ['chown', 'find'].includes((op.args[0] as string[])[0] as string)).length;
      expect({ name, ok: report.ok, walked: walks > 0, walksWhileLive: s.host.walksWhileLive ?? 0, restartStillPending: s.host.restartPending }).toEqual({
        name,
        ok: true,
        walked: true,
        walksWhileLive: 0,
        restartStillPending: false,
      });
    }
  });

  test('RCY-285: a live process of the SERVICE USER (the daemon restarted, or anything else of its uid) HALTS the quiesce before anything is walked', () => {
    for (const [name, build] of [
      ['legacy migration', legacyHost],
      ['service-user era', (s: Synthetic) => void svcEraHost(s)],
    ] as const) {
      const s = synthetic(['alpha', 'beta']);
      build(s);
      s.host.liveUids = new Set([SVC]);
      const report = apply(plan(s.layout, s.manifest, observe(s)), s.io);
      expect({
        name,
        ok: report.ok,
        failedAt: report.failure?.action.kind === 'exec' ? report.failure.action.argv.join(' ') : null,
        walks: execs(s).filter(({ op }) => ['chown', 'find'].includes((op.args[0] as string[])[0] as string)).length,
      }).toEqual({ name, ok: false, failedAt: `pgrep -U ${SVC}`, walks: 0 });
    }
  });

  /**
   * AN ARCHIVE THAT FAILS HALTS ONLY ITSELF. The retired HOME is renamed, and a rename that
   * cannot happen (EXDEV — `roots.home` on another volume — or a mount point, a full disk) used
   * to halt the apply BEFORE the daemon was started, and every re-run stopped it again, bumped
   * the resume epoch again and re-walked every workspace, to halt at the same rename. Now the
   * retirement runs LAST, and a host whose env already binds the sites (the re-own is proved
   * done: the env is written only after it) with the legacy agent retired is not migrating:
   * only the archive is pending, and only the archive is retried.
   */
  test('an archive that FAILS halts only itself: the daemon is up; the re-run stops nothing, re-owns nothing, re-epochs nothing — it retries the archive alone', () => {
    const s = synthetic(['alpha', 'beta']);
    legacyHost(s);
    const exdev = new Proxy(s.io, {
      get(target, key) {
        if (key !== 'rename') return (target as unknown as Record<string | symbol, unknown>)[key];
        return (from: string, to: string) => {
          if (from === s.layout.roots.home) throw Object.assign(new Error(`EXDEV: cross-device link not permitted, rename '${from}' -> '${to}'`), { code: 'EXDEV' });
          return (target as unknown as { rename: (a: string, b: string) => void }).rename(from, to);
        };
      },
    });
    const first = apply(plan(s.layout, s.manifest, observe(s)), exdev);
    const unitName = escapeRegExp(s.layout.unitName);
    const envAfterFirst = readFileSync(onHost(s.prefix, s.layout.envFile), 'utf8');
    expect({
      ok: first.ok,
      failedOn: first.failure?.action.kind,
      daemonRunning: s.host.unitActive,
      started: firstIndex(s, isExec(new RegExp(`^systemctl (start|restart) ${unitName}$`))) >= 0,
      legacyLocked: firstIndex(s, isExec(new RegExp(`^usermod .*--lock.* ${LEGACY}$`))) >= 0,
    }).toEqual({ ok: false, failedOn: 'archive', daemonRunning: true, started: true, legacyLocked: true });

    const opsBefore = s.ops.length;
    const second = plan(s.layout, s.manifest, observe(s));
    const steps = second.map(action => (action.kind === 'exec' ? action.step : action.kind));
    expect({
      changes: second.filter(changesTheHost).map(action => action.kind),
      stopsTheDaemon: steps.includes('daemon_stop'),
      reOwns: steps.filter(step => step === 'normalise_ownership' || step === 'quiesce_proof' || step === 'legacy_runs_stop'),
      rewritesTheEnv: second.some(action => action.kind === 'file' && action.path === s.layout.envFile),
    }).toEqual({ changes: ['archive'], stopsTheDaemon: false, reOwns: [], rewritesTheEnv: false });
    const report = apply(second, s.io);
    expect({ ok: report.ok, epoch: /^AGENT_IDENTITY_EPOCH="(\d+)"$/m.exec(readFileSync(onHost(s.prefix, s.layout.envFile), 'utf8'))?.[1] }).toEqual({
      ok: true,
      epoch: /^AGENT_IDENTITY_EPOCH="(\d+)"$/m.exec(envAfterFirst)?.[1],
    });
    expect(s.ops.slice(opsBefore).filter(op => op.op === 'exec' && /^systemctl (stop|restart) /.test(argvOf(op)))).toEqual([]);
    expect(existsSync(onHost(s.prefix, s.layout.roots.home))).toBe(false);
  });

  test('site removal: the rule is NARROWED before the removed site’s units are touched; its identity is locked', async () => {
    const prefix = mkdtempSync(join(tmpdir(), 'l1b-g18-'));
    const both = synthetic(['alpha', 'beta'], prefix);
    runApply(both);
    const [, id2] = await Promise.all([1, 2].map(identity));
    // The same host, re-declared without 'beta'.
    const one = synthetic(['alpha'], prefix);
    Object.assign(one.host, both.host);
    for (const [path, access] of both.access) one.access.set(path, access);
    runApply(one);
    const touchesBeta = (op: Op) => JSON.stringify(op.args).includes(`${one.layout.agentUnitPrefix}s2-`);
    const firstBeta = firstIndex(one, op => op.op !== 'writeFile' && touchesBeta(op));
    const narrowed = firstIndex(one, writes(one.layout.agentPolicyPath));
    const ask = await loadRule(readFileSync(onHost(prefix, one.layout.agentPolicyPath), 'utf8'));
    const betaUnitsLeft = readdirSync(onHost(prefix, dirname(one.layout.unitPath))).filter(name => name.startsWith(`${one.layout.agentUnitPrefix}s2-`));
    expect({
      betaTouched: firstBeta >= 0,
      narrowedFirst: narrowed >= 0 && narrowed < firstBeta,
      ruleAnswers: {
        s1: ask({ user: SVC, unit: `${one.layout.agentUnitPrefix}s1-turn@3-100-999.service`, verb: 'stop' }),
        s2: ask({ user: SVC, unit: `${one.layout.agentUnitPrefix}s2-turn@3-100-999.service`, verb: 'stop' }),
      },
      betaSocketsDisabled: one.ops.some(op => op.op === 'exec' && /^systemctl disable --now /.test(argvOf(op)) && touchesBeta(op)),
      betaUnitsLeft,
      locked: one.ops.some(op => op.op === 'exec' && /^usermod .*--lock/.test(argvOf(op)) && argvOf(op).endsWith(` ${id2}`)),
      deleted: one.ops.filter(op => op.op === 'exec' && /^(userdel|groupdel)\b/.test(argvOf(op))).length,
    }).toEqual({
      betaTouched: true,
      narrowedFirst: true,
      ruleAnswers: { s1: 'YES', s2: 'NOT_HANDLED' },
      betaSocketsDisabled: true,
      betaUnitsLeft: [],
      locked: true,
      deleted: 0,
    });
  });

  test('instance removal: every identity locked (never deleted), the rule unlinked before any agent unit', async () => {
    const s = synthetic(['alpha', 'beta']);
    runApply(s);
    const host = observe(s) as unknown as { agentLedger: AgentLedger };
    // CONTRACT: renderAll threads the render facts (spec §2.2) to the renderers that need them.
    const artifacts = (renderAll as (...args: unknown[]) => ReturnType<typeof renderAll>)(s.layout, s.manifest, {
      agentIdentities: new Map([
        ['alpha', 1],
        ['beta', 2],
      ]),
      systemdVersion: 255,
    });
    const present: Record<string, boolean> = {};
    const bodies: Record<string, string> = {};
    for (const artifact of artifacts) {
      const real = onHost(s.prefix, artifact.path);
      if (existsSync(real)) {
        present[artifact.path] = true;
        bodies[artifact.path] = readFileSync(real, 'utf8');
      }
    }
    const steps = removalPlan(
      s.layout,
      artifacts,
      { artifactBodies: bodies, present, links: {}, claims: {}, agentLedger: host.agentLedger } as never,
      new Date('2026-10-01T00:00:00Z'),
    );
    const [id1, id2] = await Promise.all([1, 2].map(identity));
    const argvs = steps.filter(step => step.kind === 'exec').map(step => (step as { argv: readonly string[] }).argv.join(' '));
    const ruleUnlink = steps.findIndex(step => step.kind === 'unlink' && step.path === s.layout.agentPolicyPath);
    const unitUnlinks = steps
      .map((step, index) => ({ step, index }))
      .filter(({ step }) => step.kind === 'unlink' && step.path.includes(`/${s.layout.agentUnitPrefix}s`));
    expect({
      locked: [id1, id2, LEGACY].map(id => argvs.some(line => /^usermod .*--lock/.test(line) && line.endsWith(` ${id}`))),
      deleted: argvs.filter(line => /^(userdel|groupdel)\b/.test(line)).length,
      agentUnitsUnlinked: unitUnlinks.length,
      ruleFirst: ruleUnlink >= 0 && unitUnlinks.every(({ index }) => index > ruleUnlink),
    }).toEqual({ locked: [true, true, true], deleted: 0, agentUnitsUnlinked: 18, ruleFirst: true });
    // The live runs are stopped by ANCHORED globs — one per (site, door), the literal `@` after
    // the door — plus the exact-length pre-LEAD-1b name; never `<prefix>s*@*`, which reaches
    // into a museum whose name extends this one's.
    const prefix = s.layout.agentUnitPrefix;
    expect(argvs.filter(line => line.startsWith('systemctl stop ') && line !== `systemctl stop ${s.layout.unitName}`)).toEqual([
      `systemctl stop ${[1, 2].flatMap(k => ['turn', 'build', 'git'].map(door => `${prefix}s${k}-${door}@*.service`)).join(' ')} ${legacyTransientUnitGlob(prefix)}`,
      // …and then the slices they shared.
      `systemctl stop ${sliceNamesOf(s.layout.instance).runs} ${sliceNamesOf(s.layout.instance).machine}`,
    ]);
  });
});
