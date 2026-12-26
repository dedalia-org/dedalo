/**
 * THE APPLY GATE — what has to be true of the one module that changes a host.
 *
 * `plan()` decides and `apply()` executes, so the properties below are the executing half,
 * and each of them is a way a museum's site goes down when it is not held:
 *
 *   1. A FULL APPLY REALLY LANDS. Directories exist with the mode and owner §3's matrix
 *      names, every rendered artifact holds exactly the bytes its renderer produced, the
 *      served links point where a publish expects them, and the commands run in the ORDER
 *      the plan gave them — never a sorted one, because the order is where the law lives
 *      (the group before the `useradd --gid` that names it; the config test before the
 *      reload it guards).
 *   2. A SECOND APPLY DOES NOTHING, and it is gated BY COUNTING io CALLS rather than by
 *      reading the report the same code wrote. Zero writes, zero chowns, zero chmods, zero
 *      reloads. A provisioner that reloads a museum's web server on every scheduled run is
 *      one an operator learns to ignore.
 *   3. ONE CHANGED BYTE IS ONE REWRITTEN FILE, named. `check` reports it and writes
 *      nothing; `apply` rewrites exactly it, and SAYS the edit was reverted rather than
 *      reverting it quietly — an artifact that survives a re-render is a second source of
 *      truth, and one that is silently reverted is a second source of truth that wins on
 *      the day nobody is watching.
 *   4. A FAILED CONFIG TEST RELOADS NOTHING. One bad vhost does not take down one site; it
 *      takes down every site the web server serves, this museum's and every other museum's
 *      on the box.
 *   5. A CREDENTIAL IS NEVER INVENTED, NEVER REWRITTEN, AND NEVER PRINTED. A file only an
 *      operator can supply is reported as awaiting and the run writes nothing for it; a
 *      minted token and a hashed password appear in no report, no outcome and no error.
 *
 * HOW THE HOST IS FAKED. Every absolute path in the committed declaration is relocated
 * under a temporary prefix, so `/etc/dedalo_sites/…` becomes `<tmp>/etc/dedalo_sites/…` and
 * the run is a real filesystem exercise of the real code. Two things cannot be real without
 * root, and both are injected rather than skipped: OWNERSHIP (the io seam records what
 * `chown` was asked for and reports it back through `stat`, which is what makes "the second
 * run performs zero mutating calls" a fact about `apply` and not about the machine), and
 * COMMANDS (`exec` is stubbed over a small fake host, so `groupadd` and `systemctl enable`
 * change what the next observation sees, exactly as they would on a real box).
 *
 * The plan is the REAL `plan()`, from a HostState this file observes off the fake host. A
 * plan spelled by hand here would drift from the planner the day it changed, and the
 * idempotence property — the one that makes this tool safe to schedule — is a property of
 * the two modules together or of neither.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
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
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  apply,
  check,
  type ExecResult,
  listRealDirectory,
  observeHost,
  observeWebServer,
  type PathFacts,
  type ProvisionIo,
  readRegularFileNoFollow,
  turnHomeListings,
} from '../src/provision/apply';
import { orphanRemedyLines } from '../src/provision/cli';
import { ledgerOrdinals } from '../src/provision/identities';
import {
  derive,
  INSTANCE_MARKER,
  type InstanceLayout,
  type InstanceManifest,
  markerContent,
} from '../src/provision/layout';
import {
  type Action,
  agentPlan,
  changesTheHost,
  type EntryType,
  type HostState,
  observedPaths,
  orphanedVhosts,
  type PathObservation,
  plan,
  plannedTurnHomeProblems,
} from '../src/provision/plan';
import { type Artifact, renderAll } from '../src/provision/render';
import { parseManifest } from '../src/provision/schema';
import { type FakeAccount, fakeLedger, useraddAccount, usermodAccount } from './support/fake_accounts';

/** The one committed declaration. The gate provisions THAT, not a manifest of its own. */
const EXAMPLE = join(import.meta.dir, '..', 'deploy', 'examples', 'instance.example.json');

/** Values that must never reach a report, an outcome or an error. */
const PASSWORD_VALUE = 'zzz-provision-gate-password-zzz';
const CREDENTIAL_VALUE = 'zzz-provision-gate-credential-zzz';
const MINTED_TOKEN = 'zzz-provision-gate-minted-token-zzz';
/**
 * THE FAKE'S OWN PREFIX — and a warning that it proves nothing about bcrypt.
 *
 * Everything in this file runs through a fake `ProvisionIo`, deliberately: the subject is
 * the PLAN, and a plan gate that touched a real host could not run in a suite. The cost is
 * that the `$2y$` assertions below compare a value this file computed against a value this
 * file's own fake returned — an htpasswd full of `$2b$` hashes (what `Bun.password` emits,
 * and what not every crypt(3) a museum's distro ships will accept) would pass here.
 *
 * The REAL one is held by tests/provision_host_io.test.ts, which calls `hostIo()` itself
 * and verifies the hash with bcrypt. Do not strengthen this constant into a claim about
 * the real hash: the fake is the point of this file.
 */
const HASH_PREFIX = '$2y$fake$';

const temporaryPrefixes: string[] = [];

afterAll(() => {
  for (const prefix of temporaryPrefixes) rmSync(prefix, { recursive: true, force: true });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * A host, under a temporary prefix
 * ──────────────────────────────────────────────────────────────────────────────────── */

/** Every absolute path in the declaration, moved under the prefix. Nothing else changes. */
function relocate(value: unknown, prefix: string): unknown {
  if (typeof value === 'string') return value.startsWith('/') ? join(prefix, value) : value;
  if (Array.isArray(value)) return value.map(entry => relocate(entry, prefix));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        relocate(entry, prefix),
      ]),
    );
  }
  return value;
}

/** What the stubbed commands change. A `groupadd` that did not is a plan that repeats. */
interface FakeHost {
  readonly users: Set<string>;
  readonly groups: Set<string>;
  unitEnabled: boolean;
  unitActive: boolean;
  /** The identity ledger `getent` would report (LEAD-1b): what the stubbed commands did. */
  readonly accounts: Map<string, FakeAccount>;
  readonly ledgerGroups: Map<string, { name: string; gid: number; members: string[] }>;
  readonly enabledSockets: Set<string>;
  nextId: number;
}

interface Instance {
  readonly prefix: string;
  readonly layout: InstanceLayout;
  readonly manifest: InstanceManifest;
  readonly artifacts: readonly Artifact[];
  readonly host: FakeHost;
}

/**
 * A synthetic host: the committed declaration, relocated, plus the four `paths` the example
 * leaves at their defaults — they default to real system directories, and a gate that
 * provisioned into `/etc/systemd/system` would be a gate nobody could run twice.
 */
function makeInstance(): Instance {
  const prefix = mkdtempSync(join(tmpdir(), 'dedalo-provision-apply-'));
  temporaryPrefixes.push(prefix);

  const raw = relocate(JSON.parse(readFileSync(EXAMPLE, 'utf8')), prefix) as Record<string, unknown>;
  raw.paths = {
    config_base: join(prefix, 'etc/dedalo_sites/instances'),
    state_base: join(prefix, 'var/lib/dedalo_sites'),
    unit_dir: join(prefix, 'etc/systemd/system'),
    vhost_dir: join(prefix, 'etc/nginx/sites-available'),
    // The agent authorization is a host file like the unit: relocated with everything
    // else, so this gate writes inside its own scratch prefix and never into a real
    // /etc/polkit-1 on the machine running the suite.
    polkit_rules_dir: join(prefix, 'etc/polkit-1/rules.d'),
    tmpfiles_dir: join(prefix, 'etc/tmpfiles.d'),
  };

  const manifest = parseManifest(raw);
  const layout = derive(manifest);
  // The artifacts a FIRST apply renders: with the identities a fresh ledger allocates (one per
  // declared site, in declaration order) and the PID 1 this fake host reports (LEAD-1b).
  const { facts } = agentPlan(layout, { users: [], groups: [], entries: {}, unitEnabled: false, unitActive: false, pid1Version: PID1 });
  return {
    prefix,
    layout,
    manifest,
    artifacts: renderAll(layout, manifest, facts),
    host: {
      users: new Set(),
      groups: new Set(),
      unitEnabled: false,
      unitActive: false,
      accounts: new Map(),
      ledgerGroups: new Map(),
      enabledSockets: new Set(),
      nextId: 30_000,
    },
  };
}

/** The PID 1 release this fake host reports. */
const PID1 = 255;

/** Put a file on the synthetic host with a stated owner, group and mode. */
function plant(
  io: RecordingIo,
  path: string,
  body: string,
  owner: string,
  group: string,
  mode: number,
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, 'utf8');
  io.access.set(path, { owner, group, mode });
}

/**
 * Every credential the declaration names EXCEPT the shared bearer, which the provisioner
 * mints. A museum places these by hand; a gate that skipped them would only ever exercise
 * the `awaiting` path and would never reach the htpasswd recipe.
 */
function credentialPaths(layout: InstanceLayout): string[] {
  const paths = [
    ...Object.values(layout.secrets),
    ...(layout.serving.preprod.auth?.users ?? []).map(user => user.password_file),
  ];
  const apiKey = layout.envVars.PUBLICATION_API_KEY_FILE;
  if (apiKey) paths.push(apiKey);
  return [...new Set(paths)];
}

function placeCredentials(instance: Instance, io: RecordingIo): void {
  for (const path of credentialPaths(instance.layout)) {
    const isPassword = (instance.layout.serving.preprod.auth?.users ?? []).some(
      user => user.password_file === path,
    );
    plant(io, path, `${isPassword ? PASSWORD_VALUE : CREDENTIAL_VALUE}\n`, 'root', 'root', 0o600);
  }
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * The io seam, recording
 * ──────────────────────────────────────────────────────────────────────────────────── */

interface RecordingIo extends ProvisionIo {
  /** How many times each door was opened. The idempotence gate is a row of zeroes here. */
  readonly calls: Record<
    'stat' | 'readFile' | 'mkdir' | 'writeFile' | 'symlink' | 'chown' | 'chmod' | 'exec',
    number
  >;
  /** Every command, verbatim and in order. */
  readonly execLog: string[][];
  /** Every path whose bytes were read — a credential must not appear without a reason. */
  readonly reads: string[];
  /** Ownership and mode, which a suite running as a normal user cannot get from the disk. */
  readonly access: Map<string, { owner: string; group: string; mode: number }>;
}

function entryType(path: string): EntryType {
  const entry = lstatSync(path);
  return entry.isSymbolicLink()
    ? 'symlink'
    : entry.isDirectory()
      ? 'dir'
      : entry.isFile()
        ? 'file'
        : 'other';
}

/**
 * THE FAKE HOST IS ROOTED AT THE PREFIX. The declaration's paths were relocated when the
 * instance was built, but `/run` cannot be: `RuntimeDirectory=` is resolved by systemd under
 * /run and nowhere else, so `layout.ts` refuses to make it a knob (a field whose only legal
 * value is its default is a trap, not an option). The io therefore maps anything outside the
 * prefix INTO it — the runtime directory the plan creates is a real directory in the fake
 * host, and nothing this suite does can touch the real /run.
 */
function makeIo(
  instance: Instance,
  intercept?: (argv: readonly string[]) => ExecResult | null,
): RecordingIo {
  const host = instance.host;
  const on = (path: string): string => onHost(instance, path);
  const access = new Map<string, { owner: string; group: string; mode: number }>();
  const calls = {
    stat: 0,
    readFile: 0,
    mkdir: 0,
    writeFile: 0,
    symlink: 0,
    chown: 0,
    chmod: 0,
    exec: 0,
  };
  const execLog: string[][] = [];
  const reads: string[] = [];

  return {
    calls,
    execLog,
    reads,
    access,
    stat(path: string): PathFacts | null {
      calls.stat += 1;
      const real_path = on(path);
      if (!existsSync(real_path) && !isBrokenLink(real_path)) return null;
      const recorded = access.get(path);
      const real = lstatSync(real_path);
      return {
        type: entryType(real_path),
        // Unrecorded means nobody has chowned it here, which on a real host is root's.
        mode: recorded?.mode ?? real.mode & 0o7777,
        owner: recorded?.owner ?? 'root',
        group: recorded?.group ?? 'root',
        ino: real.ino,
        size: real.size,
        mtimeMs: real.mtimeMs,
      };
    },
    readFile(path: string): string | null {
      calls.readFile += 1;
      reads.push(path);
      try {
        return readFileSync(on(path), 'utf8');
      } catch {
        return null;
      }
    },
    mkdir(path: string): void {
      calls.mkdir += 1;
      mkdirSync(on(path), { recursive: true });
    },
    writeFile(path: string, body: string, mode: number): void {
      calls.writeFile += 1;
      mkdirSync(dirname(on(path)), { recursive: true });
      writeFileSync(on(path), body, 'utf8');
      const recorded = access.get(path);
      access.set(path, { owner: recorded?.owner ?? 'root', group: recorded?.group ?? 'root', mode });
    },
    symlink(path: string, target: string): void {
      calls.symlink += 1;
      symlinkSync(target, on(path));
    },
    chown(path: string, owner: string, group: string): void {
      calls.chown += 1;
      const recorded = access.get(path);
      access.set(path, { owner, group, mode: recorded?.mode ?? lstatSync(on(path)).mode & 0o7777 });
    },
    chmod(path: string, mode: number): void {
      calls.chmod += 1;
      const recorded = access.get(path);
      access.set(path, { owner: recorded?.owner ?? 'root', group: recorded?.group ?? 'root', mode });
    },
    rename(from: string, to: string): void {
      mkdirSync(dirname(on(to)), { recursive: true });
      renameSync(on(from), on(to));
    },
    unlink(path: string): void {
      rmSync(on(path), { force: true });
    },
    // The two non-deterministic operations, made deterministic. A gate that could predict a
    // real token would be a gate demanding the token be predictable; these stubs exist so
    // the SECRECY can be asserted — the value is written and never reported — without the
    // value ever being random here.
    mintToken(): string {
      return MINTED_TOKEN;
    },
    hashPassword(password: string): string {
      // Derived from the password on purpose: a leak of the plaintext through the hash would
      // then be visible to the secrecy assertions below rather than hidden behind a constant.
      return `${HASH_PREFIX}${password.length}`;
    },
    exec(argv: readonly string[]): ExecResult {
      calls.exec += 1;
      execLog.push([...argv]);
      const forced = intercept?.(argv);
      if (forced) return forced;
      // The fake host CHANGES: a `groupadd` that left the group missing would make every
      // second plan repeat itself, and the idempotence gate would be measuring nothing.
      const line = argv.join(' ');
      const name = argv[argv.length - 1]!;
      const flag = (key: string) => (argv.indexOf(key) >= 0 ? argv[argv.indexOf(key) + 1] : undefined);
      const group = (groupName: string) => {
        let entry = host.ledgerGroups.get(groupName);
        if (!entry) {
          entry = { name: groupName, gid: host.nextId++, members: [] };
          host.ledgerGroups.set(groupName, entry);
        }
        return entry;
      };
      if (argv[0] === 'groupadd') {
        host.groups.add(name);
        group(name);
      }
      if (argv[0] === 'useradd') {
        host.users.add(name);
        host.accounts.set(name, useraddAccount(name, host.nextId++, group(flag('--gid') ?? name).gid, flag('--comment') ?? ''));
        const supplementary = flag('--groups');
        if (supplementary) group(supplementary).members.push(name);
      }
      if (argv[0] === 'gpasswd' && argv[1] === '-a' && !group(argv[3]!).members.includes(argv[2]!)) group(argv[3]!).members.push(argv[2]!);
      if (argv[0] === 'usermod') {
        const account = host.accounts.get(name);
        if (account) host.accounts.set(name, usermodAccount(account, argv));
      }
      // Nothing of a retired identity is still running on this host.
      if (argv[0] === 'pgrep') return { code: 1, stdout: '', stderr: '' };
      // `systemd-tmpfiles --create <file>`: every `d` line of the file as written, made root's.
      if (argv[0] === 'systemd-tmpfiles' && argv[1] === '--create') {
        for (const entry of readFileSync(on(argv[2]!), 'utf8').split('\n')) {
          const [type, path, mode, owner, group] = entry.trim().split(/\s+/);
          if (type !== 'd' || !path || !mode || !owner || !group) continue;
          mkdirSync(on(path), { recursive: true });
          access.set(path, { owner, group, mode: Number.parseInt(mode, 8) });
        }
      }
      if (line.startsWith('systemctl enable --now ')) for (const socket of argv.slice(3)) host.enabledSockets.add(socket);
      if (line.startsWith('systemctl stop ') && argv[2] === instance.layout.unitName) host.unitActive = false;
      if (line.startsWith('systemctl enable') && !line.startsWith('systemctl enable --now ')) host.unitEnabled = true;
      if (line.startsWith('systemctl start') || line.startsWith('systemctl restart')) {
        host.unitActive = true;
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
}

/** Where a logical host path really lives in this suite: inside the instance's prefix. */
function onHost(instance: Instance, path: string): string {
  return path.startsWith(instance.prefix) ? path : join(instance.prefix, path);
}

/** A symlink whose target does not exist still EXISTS, and `existsSync` says otherwise. */
function isBrokenLink(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * Observing the synthetic host
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * The same shape `observeHost()` produces, read off the FAKE host: ownership from the io's
 * own record (a suite is not root), and users, groups and unit state from what the stubbed
 * commands did. Content is whitelisted exactly as the real observer whitelists it — the
 * artifacts and the markers, never a credential.
 */
function observe(instance: Instance, io: RecordingIo): HostState {
  const { layout, manifest } = instance;
  const contentful = new Set<string>([
    ...instance.artifacts.map(artifact => artifact.path),
    ...[
      layout.roots.workspaces,
      layout.roots.audit,
      ...layout.sites.map(site => site.webspace),
    ].map(root => join(root, INSTANCE_MARKER)),
    layout.loadReceiptPath,
  ]);
  const agentLedger = fakeLedger(layout, instance.host.accounts.values(), instance.host.ledgerGroups.values());

  const entries: Record<string, PathObservation> = {};
  for (const path of observedPaths(layout, manifest, ledgerOrdinals(layout, agentLedger))) {
    const facts = io.stat(path);
    if (!facts) continue;
    const real = onHost(instance, path);
    entries[path] = {
      type: facts.type,
      mode: facts.mode,
      owner: facts.owner,
      group: facts.group,
      ...(contentful.has(path) ? { content: readFileSync(real, 'utf8') } : {}),
      ...(facts.type === 'symlink' ? { target: readlinkSync(real) } : {}),
      ...(facts.type === 'dir' ? { empty: readdirSync(real).length === 0 } : {}),
      ino: facts.ino,
      size: facts.size,
      mtimeMs: facts.mtimeMs,
    };
  }

  return {
    users: [...instance.host.users],
    groups: [...instance.host.groups, layout.identity.webGroup, layout.identity.engineGroup],
    entries,
    unitEnabled: instance.host.unitEnabled,
    unitActive: instance.host.unitActive,
    htpasswdUsers: existsSync(onHost(instance, layout.htpasswd))
      ? readFileSync(onHost(instance, layout.htpasswd), 'utf8')
          .split('\n')
          .filter(line => line.trim() !== '')
          .map(line => line.slice(0, line.indexOf(':')))
      : undefined,
    nologinShell: '/usr/sbin/nologin',
    webServerUnit: 'nginx',
    // As the real observer lists them (`turnHomeListings`, the same function).
    turnHomeEntries: turnHomeListings(layout, ledgerOrdinals(layout, agentLedger).values(), path => onHost(instance, path)),
    agentLedger,
    pid1Version: PID1,
    enabledSockets: [...instance.host.enabledSockets],
  };
}

/** The io the gates run against: real bytes, recorded ownership, stubbed commands. */
function provision(
  instance: Instance,
  io: RecordingIo,
): { actions: Action[]; report: ReturnType<typeof apply> } {
  const actions = plan(instance.layout, instance.manifest, observe(instance, io));
  return { actions, report: apply(actions, io) };
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * 1. A full apply lands
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('a full apply against a synthetic host', () => {
  const instance = makeInstance();
  const io = makeIo(instance);
  placeCredentials(instance, io);
  const { actions, report } = provision(instance, io);

  test('every action succeeds', () => {
    // The failing detail, not a bare boolean: a red gate must say WHICH step and WHY, or
    // the next reader has to reproduce it by hand.
    expect(report.failure?.detail ?? null).toBeNull();
    expect(report.ok).toBe(true);
    expect(report.changed).toBe(true);
    expect(report.awaiting).toEqual([]);
  });

  test('every rendered artifact holds exactly the bytes the renderer produced', () => {
    for (const artifact of instance.artifacts) {
      expect(readFileSync(artifact.path, 'utf8')).toBe(artifact.body);
      expect(report.written).toContain(artifact.path);
      expect(io.access.get(artifact.path)).toEqual({
        owner: artifact.owner,
        group: artifact.group,
        mode: artifact.mode,
      });
    }
  });

  test('the webspaces are setgid 2750, owned by the service user and the web group', () => {
    // The one mode in §3 whose bits are load-bearing twice over: without setgid a published
    // release is unreadable by the web server, and with the world bits open every uid on the
    // host can read a museum's UNPUBLISHED preprod tree.
    for (const site of instance.layout.sites) {
      expect(io.access.get(site.webspace)).toEqual({
        owner: instance.layout.identity.user,
        group: instance.layout.identity.webGroup,
        mode: 0o2750,
      });
    }
  });

  test('every root declares itself with a marker naming this instance', () => {
    for (const root of [
      instance.layout.roots.workspaces,
      instance.layout.roots.audit,
      ...instance.layout.sites.map(site => site.webspace),
    ]) {
      expect(readFileSync(join(root, INSTANCE_MARKER), 'utf8')).toBe(
        markerContent(instance.layout.instance),
      );
    }
  });

  test('the served links exist before the web server is asked to serve them', () => {
    for (const site of instance.layout.sites) {
      for (const surface of ['preprod', 'prod'] as const) {
        const link = site.linkPath(surface);
        expect(lstatSync(link).isSymbolicLink()).toBe(true);
      }
    }
  });

  test('the commands run in the order the plan gave them, never a sorted one', () => {
    const planned = actions
      .filter(action => 'argv' in action)
      .map(action => (action as { argv: readonly string[] }).argv.join(' '));
    expect(io.execLog.map(argv => argv.join(' '))).toEqual(planned);

    // The two orderings that are the point: the group before the useradd that names it with
    // --gid, and the config test immediately before the reload it guards.
    const commands = io.execLog.map(argv => argv.join(' '));
    const groupAt = commands.findIndex(command => command.startsWith('groupadd'));
    const userAt = commands.findIndex(command => command.startsWith('useradd'));
    expect(groupAt).toBeGreaterThanOrEqual(0);
    expect(groupAt).toBeLessThan(userAt);
    expect(commands[userAt]).toContain(`--gid ${instance.layout.identity.group}`);

    const testAt = commands.findIndex(command => command === 'nginx -t');
    const reloadAt = commands.findIndex(command => command.startsWith('systemctl reload'));
    expect(testAt).toBeGreaterThanOrEqual(0);
    expect(reloadAt).toBe(testAt + 1);
  });

  test('the report accounts for every action, in order', () => {
    expect(report.outcomes.length).toBe(actions.length);
    expect(report.outcomes.map(outcome => outcome.action)).toEqual(actions);
  });

  test('no credential value, hash or minted token appears in the report', () => {
    // A report is printed to a terminal and pasted into a ticket. This is the assertion
    // that keeps it safe to do so.
    const printed = JSON.stringify(report);
    expect(printed).not.toContain(CREDENTIAL_VALUE);
    expect(printed).not.toContain(PASSWORD_VALUE);
    expect(printed).not.toContain(MINTED_TOKEN);
    expect(printed).not.toContain(HASH_PREFIX);
  });

  test('the minted bearer token is on disk, 0600 root:root, and nowhere else', () => {
    const tokenPath = instance.layout.secretPath('SERVICE_TOKEN');
    expect(readFileSync(tokenPath, 'utf8')).toBe(`${MINTED_TOKEN}\n`);
    expect(io.access.get(tokenPath)).toEqual({ owner: 'root', group: 'root', mode: 0o600 });
  });

  test('the htpasswd holds a hash and never the password', () => {
    const htpasswd = readFileSync(instance.layout.htpasswd, 'utf8');
    expect(htpasswd).toContain(`preview:${HASH_PREFIX}`);
    expect(htpasswd).not.toContain(PASSWORD_VALUE);
  });

  test('a credential the provisioner did not place is never read for its bytes', () => {
    // The password files ARE read — hashing them is the recipe. Nothing else is.
    const passwords = new Set(
      (instance.layout.serving.preprod.auth?.users ?? []).map(user => user.password_file),
    );
    for (const path of credentialPaths(instance.layout)) {
      if (passwords.has(path)) continue;
      expect(io.reads).not.toContain(path);
    }
  });
});

/**
 * RDA-499: `crypt(3)` reads 72 bytes of a password and ignores the rest, and the hash this package
 * makes of a longer one is of another kind: the login it was written for could never work.
 */
describe('a reviewer password a web server could not check, or need not', () => {
  const applyWith = (password: string) => {
    const instance = makeInstance();
    const io = makeIo(instance);
    placeCredentials(instance, io);
    const file = instance.layout.serving.preprod.auth!.users![0]!.password_file;
    plant(io, file, `${password}\n`, 'root', 'root', 0o600);
    return { file, layout: instance.layout, report: provision(instance, io).report };
  };

  test('73 bytes are refused, naming the file and the limit and never the password; 72 are taken', () => {
    // Bytes, not letters: 24 of these are 72 bytes.
    const exact = '€'.repeat(24);
    const { report: taken, layout } = applyWith(exact);
    expect(taken.outcomes.filter(outcome => outcome.status === 'failed')).toEqual([]);
    expect(readFileSync(layout.htpasswd, 'utf8')).toContain(HASH_PREFIX);

    const { report, file, layout: refused } = applyWith(`${exact}x`);
    const failed = report.outcomes.filter(outcome => outcome.status === 'failed');
    expect(failed.length).toBe(1);
    expect(failed[0]?.detail).toContain(file);
    expect(failed[0]?.detail).toContain('72 bytes');
    expect(failed[0]?.detail).not.toContain(exact);
    expect(existsSync(refused.htpasswd)).toBe(false);
  });

  // RDA-1780: one more line break, an inner one, a tab, a byte-order mark: hashed, the password as typed never matched.
  test.each(['pw\n', 'pw\r\n', 'a\nb', 'p\tw', '\ufeffpw'])('%j holds what nobody can type: refused, naming the file and never the password', (written) => {
    const { report, file, layout } = applyWith(written);
    const failed = report.outcomes.filter(outcome => outcome.status === 'failed');
    expect(failed.length).toBe(1);
    expect(failed[0]?.detail).toContain(`'${file}'`);
    expect(failed[0]?.detail).toContain('nobody can type');
    expect(failed[0]?.detail).not.toContain(JSON.stringify(written).slice(1, -1));
    expect(existsSync(layout.htpasswd)).toBe(false);
  });

  test('the hash written is the one of the password as typed: blanks around it are its own, the file’s one line break is not', () => {
    for (const typed of [' two words ', 'contraseña']) {
      const instance = makeInstance();
      const hashed: string[] = [];
      const io = makeIo(instance);
      placeCredentials(instance, io);
      plant(io, instance.layout.serving.preprod.auth!.users![0]!.password_file, `${typed}\r\n`, 'root', 'root', 0o600);
      provision(instance, { ...io, hashPassword: password => (hashed.push(password), io.hashPassword(password)) });
      expect(hashed).toContain(typed);
    }
  });

  test('an empty password file is refused, never hashed: no reviewer login without a password', () => {
    // As written (`applyWith` adds the newline): nothing, blanks, a second line break.
    for (const nothing of ['', '  ', '\n', '\r']) {
      const { report, file, layout } = applyWith(nothing);
      const failed = report.outcomes.filter(outcome => outcome.status === 'failed');
      expect({ nothing, failed: failed.length }).toEqual({ nothing, failed: 1 });
      expect(failed[0]?.detail).toContain(`'${file}'`);
      expect(failed[0]?.detail).toContain('holds no password');
      expect(existsSync(layout.htpasswd)).toBe(false);
    }
  });
});

/** RDF-3: the plaintext is needed once, to make the hash; what is judged is the password file itself. */
describe('a reviewer whose password file is not there', () => {
  const OWN = '$apr1$zz$made-by-the-operator';
  const file = (instance: Instance) => instance.layout.htpasswd;
  const passwordFile = (instance: Instance, name: string) => join(instance.layout.secretsDir, `zz_${name}`);
  /** The same host with these reviewers declared, their password files as they are. */
  const declare = (instance: Instance, names: readonly string[], htpasswd?: string): Instance => {
    const document: InstanceManifest = structuredClone(instance.manifest);
    Object.assign(document.serving.preprod.auth, {
      users: names.map(name => ({ name, password_file: passwordFile(instance, name) })),
      ...(htpasswd ? { htpasswd } : {}),
    });
    const manifest = parseManifest(document, { source: 'the reviewer gate' });
    return { ...instance, manifest, layout: derive(manifest) };
  };
  /** A host where these reviewers were applied with their password files present. */
  const applied = (...names: string[]) => {
    const instance = declare(makeInstance(), names);
    const io = makeIo(instance);
    placeCredentials(instance, io);
    provision(instance, io);
    expect(logins(instance)).toEqual([...names].sort());
    return { instance, io };
  };
  const text = (instance: Instance) => readFileSync(file(instance), 'utf8');
  const lineOf = (instance: Instance, name: string) => text(instance).split('\n').find(line => line.startsWith(`${name}:`));
  const logins = (instance: Instance) => text(instance).split('\n').filter(Boolean).map(line => line.slice(0, line.indexOf(':'))).sort();
  const failures = (report: ReturnType<typeof apply>) => report.outcomes.filter(outcome => outcome.status === 'failed').map(outcome => outcome.detail);

  test('keeps the login it has: with one password file gone, with all of them gone, and when another reviewer comes or goes', () => {
    const { instance, io } = applied('ana', 'berta');
    const before = text(instance);
    rmSync(passwordFile(instance, 'ana'));
    const waiting = provision(instance, io);
    expect(text(instance)).toBe(before);
    expect(waiting.report.awaiting).toEqual([passwordFile(instance, 'ana')]);
    expect(JSON.stringify(waiting.report)).toContain('login stays as it is');
    rmSync(passwordFile(instance, 'berta'));
    provision(instance, io);
    expect(text(instance)).toBe(before);

    // Another one is declared, with a password; then one is taken out. Nobody else's line moves.
    const grown = declare(instance, ['ana', 'berta', 'carla']);
    plant(io, passwordFile(instance, 'carla'), `${PASSWORD_VALUE}\n`, 'root', 'root', 0o600);
    expect(failures(provision(grown, io).report)).toEqual([]);
    expect(logins(grown)).toEqual(['ana', 'berta', 'carla']);
    for (const name of ['ana', 'berta']) expect(before).toContain(`${lineOf(grown, name)}\n`);
    const fewer = declare(instance, ['berta']);
    expect(failures(provision(fewer, io).report)).toEqual([]);
    expect(text(fewer)).toBe(`${before.split('\n').find(line => line.startsWith('berta:'))}\n`);
  });

  test('a file the operator pinned keeps their hash for a declared login, and is not emptied for reviewers only awaited', () => {
    const instance = makeInstance();
    const legacy = (of: Instance) => join(of.prefix, 'etc/legacy.htpasswd');
    const pinned = legacy(instance);
    const io = makeIo(instance);
    const own = `old_login:${OWN}\n`;
    const adopted = declare(instance, ['ana'], pinned);
    plant(io, pinned, own, 'root', instance.layout.identity.webGroup, 0o640);
    provision(adopted, io);
    expect(text(adopted)).toBe(own);
    // Placed, the declaration is what the file holds.
    plant(io, passwordFile(instance, 'ana'), `${PASSWORD_VALUE}\n`, 'root', 'root', 0o600);
    provision(adopted, io);
    expect(logins(adopted)).toEqual(['ana']);

    const fresh = makeInstance();
    const both = declare(fresh, ['old_login', 'ana'], legacy(fresh));
    const second = makeIo(both);
    plant(second, legacy(fresh), own, 'root', both.layout.identity.webGroup, 0o640);
    plant(second, passwordFile(both, 'ana'), `${PASSWORD_VALUE}\n`, 'root', 'root', 0o600);
    provision(both, second);
    expect(logins(both)).toEqual(['ana', 'old_login']);
    expect(lineOf(both, 'old_login')).toBe(`old_login:${OWN}`);
  });

  test('a pinned file apply has written stays under the declaration: a login kept there and then removed goes, whoever is awaited', () => {
    const instance = makeInstance();
    const pinned = join(instance.prefix, 'etc/legacy.htpasswd');
    const io = makeIo(instance);
    const both = declare(instance, ['ana', 'berta'], pinned);
    plant(io, pinned, `old_login:${OWN}\n`, 'root', instance.layout.identity.webGroup, 0o640);
    for (const name of ['ana', 'berta']) plant(io, passwordFile(instance, name), `${PASSWORD_VALUE}\n`, 'root', 'root', 0o600);
    provision(both, io);
    for (const name of ['ana', 'berta']) rmSync(passwordFile(instance, name));
    const one = declare(instance, ['ana'], pinned);
    provision(one, io);
    expect(logins(one)).toEqual(['ana']);
    // Nothing hashed in that run: the file is still the one apply made, not the operator's own.
    const replaced = declare(instance, ['carla'], pinned);
    provision(replaced, io);
    expect(logins(replaced)).toEqual([]);
  });

  test('a login that must stay and cannot be read refuses the write: the file is left as it was', () => {
    const { instance, io } = applied('ana', 'berta');
    const before = text(instance);
    rmSync(passwordFile(instance, 'ana'));
    const declared = declare(instance, ['ana']);
    const actions = plan(declared.layout, declared.manifest, observe(declared, io));
    const report = apply(actions, { ...io, readFile: path => (path === file(instance) ? null : io.readFile(path)) });
    expect(failures(report)[0]).toContain("the login of reviewer 'ana'");
    expect(text(instance)).toBe(before);
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 2. A second apply does nothing — counted, not reported
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('a second apply', () => {
  const instance = makeInstance();
  const io = makeIo(instance);
  placeCredentials(instance, io);
  provision(instance, io);

  const before = { ...io.calls };
  const { actions, report } = provision(instance, io);
  const performed = {
    mkdir: io.calls.mkdir - before.mkdir,
    writeFile: io.calls.writeFile - before.writeFile,
    symlink: io.calls.symlink - before.symlink,
    chown: io.calls.chown - before.chown,
    chmod: io.calls.chmod - before.chmod,
    exec: io.calls.exec - before.exec,
  };

  test('the settled host produces a plan that changes nothing', () => {
    expect(actions.filter(changesTheHost)).toEqual([]);
    expect(check(actions).willChange).toBe(false);
  });

  test('performs zero writes, zero chowns, zero chmods and zero commands', () => {
    // Counted, not reported. A report that says "nothing changed" is a claim by the same
    // code that would have done the changing; these six zeroes are a fact.
    expect(performed).toEqual({
      mkdir: 0,
      writeFile: 0,
      symlink: 0,
      chown: 0,
      chmod: 0,
      exec: 0,
    });
    expect(report.written).toEqual([]);
    expect(report.changed).toBe(false);
    expect(report.ok).toBe(true);
  });

  test('the audit trail written since the first run is untouched', () => {
    // The audit FILE is created once and handed over; the daemon appends to it. A
    // provisioner that compared its content would truncate a museum's record of itself.
    writeFileSync(instance.layout.auditFile, '{"event":"a real audit line"}\n', 'utf8');
    provision(instance, io);
    expect(readFileSync(instance.layout.auditFile, 'utf8')).toBe('{"event":"a real audit line"}\n');
  });

  test('the minted bearer token is not re-minted', () => {
    // Re-minting silently breaks the engine pairing the value already serves.
    expect(readFileSync(instance.layout.secretPath('SERVICE_TOKEN'), 'utf8')).toBe(
      `${MINTED_TOKEN}\n`,
    );
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 3. One changed byte is one rewritten file
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('a hand edit in exactly one artifact', () => {
  const instance = makeInstance();
  const io = makeIo(instance);
  placeCredentials(instance, io);
  provision(instance, io);

  const edited = instance.artifacts.find(artifact => artifact.kind === 'env')!;
  writeFileSync(edited.path, `${readFileSync(edited.path, 'utf8')}HAND_EDIT=1\n`, 'utf8');

  const actions = plan(instance.layout, instance.manifest, observe(instance, io));

  test('exactly one file is planned for rewriting, and it is that one', () => {
    // The load receipt is not a museum's file: it is rewritten around every change (`loaded.ts`).
    const writes = actions.filter(
      action => action.kind === 'file' && action.disposition === 'rewrite' && action.path !== instance.layout.loadReceiptPath,
    );
    expect(writes.length).toBe(1);
    expect((writes[0] as { path: string }).path).toBe(edited.path);
  });

  test('check names it and writes NOTHING', () => {
    const onDisk = readFileSync(edited.path, 'utf8');
    const report = check(actions);

    expect(report.writes.map(entry => entry.path)).toContain(edited.path);
    expect(report.willChange).toBe(true);
    expect(report.awaiting).toEqual([]);
    // The dry run takes no io at all — the signature says so, and the bytes agree.
    expect(readFileSync(edited.path, 'utf8')).toBe(onDisk);
  });

  test('apply rewrites exactly that file, and SAYS the edit was reverted', () => {
    const before = { ...io.calls };
    const report = apply(actions, io);

    // The file itself, between the receipt withdrawn before it and committed after the restart.
    const receipt = instance.layout.loadReceiptPath;
    expect(io.calls.writeFile - before.writeFile).toBe(3);
    expect(report.written).toEqual([receipt, edited.path, receipt]);
    expect(readFileSync(edited.path, 'utf8')).toBe(edited.body);

    const outcome = report.outcomes.find(
      entry => entry.action.kind === 'file' && entry.action.path === edited.path,
    )!;
    expect(outcome.status).toBe('done');
    // Reverting in silence is how a second source of truth survives to win later.
    expect(outcome.detail).toContain('hand_edited');
    expect(outcome.detail).toContain(edited.path);
  });

  test('the other artifacts are left byte for byte alone', () => {
    for (const artifact of instance.artifacts) {
      expect(readFileSync(artifact.path, 'utf8')).toBe(artifact.body);
    }
  });
});

describe('an artifact replaced wholesale', () => {
  test('a file with no stamp is reported as unstamped, by name, and re-rendered', () => {
    const instance = makeInstance();
    const io = makeIo(instance);
    placeCredentials(instance, io);
    provision(instance, io);

    const vhost = instance.artifacts.find(artifact => artifact.kind === 'nginx_vhost')!;
    writeFileSync(vhost.path, 'server {\n  # hand written in 2019, nobody remembers why\n}\n');

    const { report } = provision(instance, io);
    const outcome = report.outcomes.find(
      entry => entry.action.kind === 'file' && entry.action.path === vhost.path,
    )!;

    expect(outcome.status).toBe('done');
    expect(outcome.detail).toContain('unstamped');
    expect(readFileSync(vhost.path, 'utf8')).toBe(vhost.body);
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 4. A failed config test reloads nothing
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('a failing web-server configuration test', () => {
  const instance = makeInstance();
  const vhost = instance.artifacts.find(artifact => artifact.kind === 'nginx_vhost')!;
  const io = makeIo(instance, argv =>
    argv.join(' ') === 'nginx -t'
      ? { code: 1, stdout: '', stderr: `nginx: [emerg] unexpected "}" in ${vhost.path}:42\n` }
      : null,
  );
  placeCredentials(instance, io);
  const { report } = provision(instance, io);

  test('the run fails at the config test, and the failure names the file', () => {
    expect(report.ok).toBe(false);
    expect(report.failure?.action.kind).toBe('exec');
    expect(report.failure?.detail).toContain('web_configtest');
    expect(report.failure?.detail).toContain(vhost.path);
    expect(report.failure?.detail).toContain('NOTHING was reloaded');
  });

  test('the web server is NOT reloaded', () => {
    expect(io.execLog.map(argv => argv.join(' ')).filter(line => line.includes('reload'))).toEqual([
      'systemctl daemon-reload',
    ]);
  });

  test('everything after the failure is reported as not attempted', () => {
    const after = report.outcomes.slice(
      report.outcomes.findIndex(outcome => outcome === report.failure) + 1,
    );
    expect(after.length).toBeGreaterThan(0);
    for (const outcome of after) {
      expect(outcome.status).toBe('skipped');
      expect(outcome.detail).toContain('not attempted');
    }
  });

  test('what was already written stays written — a failure does not roll back', () => {
    // §4's words: a failure leaves the previous state intact and NAMES the step. Undoing
    // would mean deleting files on a museum's host to recover from a command that failed.
    expect(readFileSync(vhost.path, 'utf8')).toBe(vhost.body);
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 5. A credential only an operator can supply
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('a declared credential with no file', () => {
  const instance = makeInstance();
  const io = makeIo(instance);
  // Deliberately NOT placed: this is the museum that has not pasted its provider key yet.
  const { actions, report } = provision(instance, io);

  test('the plan says the file is awaited and apply writes nothing for it', () => {
    const missing = Object.values(instance.layout.secrets);
    expect(missing.length).toBeGreaterThan(0);
    for (const path of missing) {
      expect(report.awaiting).toContain(path);
      expect(existsSync(path)).toBe(false);
    }
  });

  test('it is a skip with a reason, never a silent pass', () => {
    for (const outcome of report.outcomes) {
      if (outcome.action.kind !== 'file' || outcome.action.disposition !== 'awaiting') continue;
      expect(outcome.status).toBe('skipped');
      expect(outcome.detail).toContain('AWAITING AN OPERATOR');
    }
    // `check` says the same thing before anything runs, which is the point of a dry run.
    expect(check(actions).awaiting).toEqual([...report.awaiting]);
  });

  test('the provisioner never invents one', () => {
    for (const path of Object.values(instance.layout.secrets)) {
      expect(io.reads).not.toContain(path);
    }
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * 6. The observer
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('observeHost', () => {
  const instance = makeInstance();
  const io = makeIo(instance);
  placeCredentials(instance, io);
  provision(instance, io);

  test('reads the host, and never the bytes of a credential', () => {
    const state = observeHost(instance.layout, instance.manifest);

    // It sees what is there, with the shape `plan()` consumes…
    expect(state.entries[instance.layout.unitPath]?.type).toBe('file');
    expect(state.entries[instance.layout.roots.workspaces]?.type).toBe('dir');
    expect(state.entries[instance.layout.unitPath]?.content).toBe(
      instance.artifacts.find(artifact => artifact.kind === 'unit')!.body,
    );
    expect(state.entries[instance.layout.sites[0]!.linkPath('prod')]?.type).toBe('symlink');

    // …and it declines to look inside a credential file, in any mode, ever.
    const printed = JSON.stringify(state);
    expect(printed).not.toContain(CREDENTIAL_VALUE);
    expect(printed).not.toContain(PASSWORD_VALUE);
    expect(printed).not.toContain(MINTED_TOKEN);
    for (const path of credentialPaths(instance.layout)) {
      expect(state.entries[path]?.content).toBeUndefined();
    }
  });

  test('the daemon code is read from the checkout: a changed module or Bun is other code, a test or a new date is not (RDA-624)', () => {
    const host = makeInstance();
    const root = host.layout.daemon.workingDirectory;
    const put = (name: string, body: string) => {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), body);
    };
    const code = () => observeHost(host.layout, host.manifest).daemonCode;
    rmSync(join(root, 'src'), { recursive: true, force: true });
    expect(code()).toBeUndefined();
    put('src/index.ts', 'one');
    put('src/util/deep.ts', 'two');
    const first = code();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    put('src/util/deep.ts', 'two');
    put('tests/any.test.ts', 'x');
    expect(code()).toBe(first as string);
    put('src/util/deep.ts', 'fixed');
    const fixed = code();
    expect(fixed).not.toBe(first);
    put('bun.lock', 'another zod');
    const locked = code();
    expect(locked).not.toBe(fixed);
    mkdirSync(dirname(host.layout.daemon.bun), { recursive: true });
    writeFileSync(host.layout.daemon.bun, 'another bun');
    expect(code()).not.toBe(locked);
  });

  test('a site tree of accounts this host does not have is observed (RDA-623)', () => {
    const host = makeInstance();
    const workspace = join(host.layout.roots.workspaces, host.layout.sites[0]!.slug);
    expect(observeHost(host.layout, host.manifest).restoredTrees?.[workspace]).toBeUndefined();
    mkdirSync(workspace, { recursive: true });
    expect(observeHost(host.layout, host.manifest).restoredTrees?.[workspace]).toMatchObject({ uid: lstatSync(workspace).uid, moved: true });
  });

  test('an artifact path that is a LINK is observed as a link with NO content — never read through (S3-HOME)', () => {
    // Since S3-HOME an artifact (a pre-S3 turn HOME's `.gitconfig`) can sit in a directory an
    // identity wrote: a planted link there must not have root read whatever it names into state.
    const linked = makeInstance();
    const linkedIo = makeIo(linked);
    placeCredentials(linked, linkedIo);
    provision(linked, linkedIo);
    const secretDir = mkdtempSync(join(tmpdir(), 'observe-secret-'));
    temporaryPrefixes.push(secretDir);
    const secret = join(secretDir, 'root-only');
    writeFileSync(secret, 'ROOT_ONLY_BYTES_5e1');
    const unit = linked.layout.unitPath;
    rmSync(unit);
    symlinkSync(secret, unit);
    const state = observeHost(linked.layout, linked.manifest);
    expect({ type: state.entries[unit]?.type, content: state.entries[unit]?.content ?? '(none)' }).toEqual({ type: 'symlink', content: '(none)' });
    expect(JSON.stringify(state).includes('ROOT_ONLY_BYTES_5e1')).toBe(false);
  });

  test('an artifact path that is a FIFO or a SECOND NAME of a root-only file reads as NO content — never blocks, never reads the other inode (S3-HOME)', () => {
    // The observer's lstat cannot be trusted for a name an identity can swap after it (a pre-S3
    // turn HOME's `.gitconfig`): the READ itself must refuse a FIFO (a path-based read blocks,
    // hanging `provision apply`) and a hard link (the same inode as a file root can read). Each
    // is planted at a contentful path and the REAL observer is run on it.
    for (const kind of ['fifo', 'hardlink'] as const) {
      const planted = makeInstance();
      const plantedIo = makeIo(planted);
      placeCredentials(planted, plantedIo);
      provision(planted, plantedIo);
      const unit = planted.layout.unitPath;
      rmSync(unit);
      const secretDir = mkdtempSync(join(tmpdir(), 'observe-plant-'));
      temporaryPrefixes.push(secretDir);
      if (kind === 'fifo') {
        expect(spawnSync('mkfifo', [unit]).status).toBe(0);
      } else {
        writeFileSync(join(secretDir, 'root-only'), 'ROOT_ONLY_BYTES_hl9');
        linkSync(join(secretDir, 'root-only'), unit);
      }
      const began = Date.now();
      const state = observeHost(planted.layout, planted.manifest);
      expect({
        kind,
        content: state.entries[unit]?.content ?? '(none)',
        leaked: JSON.stringify(state).includes('ROOT_ONLY_BYTES_hl9'),
        prompt: Date.now() - began < 5_000,
      }).toEqual({ kind, content: '(none)', leaked: false, prompt: true });
    }
  }, 20_000);

  test('the observer’s two readers, on every kind of name: only a one-name regular file / a real directory is read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'observe-readers-'));
    temporaryPrefixes.push(dir);
    writeFileSync(join(dir, 'file'), 'BYTES');
    writeFileSync(join(dir, 'other'), 'OTHER');
    linkSync(join(dir, 'other'), join(dir, 'second-name'));
    symlinkSync(join(dir, 'file'), join(dir, 'file-link'));
    expect(spawnSync('mkfifo', [join(dir, 'fifo')]).status).toBe(0);
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'inside'), '');
    symlinkSync(join(dir, 'sub'), join(dir, 'sub-link'));
    const read = (name: string) => readRegularFileNoFollow(join(dir, name)) ?? '(none)';
    const list = (name: string) => listRealDirectory(join(dir, name)) ?? '(none)';
    expect({
      file: read('file'),
      secondName: read('second-name'),
      fileLink: read('file-link'),
      fifo: read('fifo'),
      dirAsFile: read('sub'),
      missing: read('missing'),
      sub: list('sub'),
      subLink: list('sub-link'),
      fileAsDir: list('file'),
      fifoAsDir: list('fifo'),
    }).toEqual({
      file: 'BYTES',
      secondName: '(none)',
      fileLink: '(none)',
      fifo: '(none)',
      dirAsFile: '(none)',
      missing: '(none)',
      sub: ['inside'],
      subLink: '(none)',
      fileAsDir: '(none)',
      fifoAsDir: '(none)',
    });
  });

  test('THE REAL OBSERVER lists each turn HOME and its .config: a stray entry is seen, a LINKED .config is never listed through (S3-HOME)', () => {
    // The closed world the daemon holds a turn HOME to reaches the plan only through this
    // listing: an observer that stopped listing would leave a refused site refused forever.
    const host = makeInstance();
    const hostIo = makeIo(host);
    placeCredentials(host, hostIo);
    provision(host, hostIo);
    const home = join(host.layout.agentStateRoot, 's1', 'turn');
    const homeTwo = join(host.layout.agentStateRoot, 's2', 'turn');
    mkdirSync(join(home, 'state'), { recursive: true });
    writeFileSync(join(home, '.gitconfig'), '');
    writeFileSync(join(home, '.bunfig.toml'), '[install]\n');
    // `.config` is a link to a directory holding names: none of them may reach the state.
    const elsewhere = mkdtempSync(join(tmpdir(), 'observe-linked-config-'));
    temporaryPrefixes.push(elsewhere);
    mkdirSync(join(elsewhere, 'ZZ_LINKED_NAME_git'));
    rmSync(join(home, '.config'), { recursive: true, force: true });
    symlinkSync(elsewhere, join(home, '.config'));
    // A second HOME, the skeleton's names, with a planted .config/git.
    mkdirSync(join(homeTwo, '.config', 'git'), { recursive: true });
    mkdirSync(join(homeTwo, 'state'), { recursive: true });
    writeFileSync(join(homeTwo, '.gitconfig'), '');

    const state = observeHost(host.layout, host.manifest);
    expect({
      home: state.turnHomeEntries?.[home] ?? '(not listed)',
      linkedConfig: state.turnHomeEntries?.[join(home, '.config')] ?? '(not listed)',
      homeTwo: state.turnHomeEntries?.[homeTwo] ?? '(not listed)',
      homeTwoConfig: state.turnHomeEntries?.[join(homeTwo, '.config')] ?? '(not listed)',
      leaked: JSON.stringify(state).includes('ZZ_LINKED_NAME'),
    }).toEqual({
      home: ['.bunfig.toml', '.config', '.gitconfig', 'state'],
      linkedConfig: '(not listed)',
      homeTwo: ['.config', '.gitconfig', 'state'],
      homeTwoConfig: ['git'],
      leaked: false,
    });
    // The same function the test observers list with — so they cannot list differently.
    expect(turnHomeListings(host.layout, [])).toEqual(state.turnHomeEntries ?? {});
    // And what the plan's predicate makes of it: the stray and the planted name, each named.
    const problems = [
      ...plannedTurnHomeProblems(host.layout, state, 1, home),
      ...plannedTurnHomeProblems(host.layout, state, 2, homeTwo),
    ].join('\n');
    expect({
      stray: problems.includes(`'${join(home, '.bunfig.toml')}' is not part of the turn HOME`),
      planted: problems.includes(`'${join(homeTwo, '.config', 'git')}' is not part of the turn HOME`),
    }).toEqual({ stray: true, planted: true });
  });

  test('a path it cannot stat is OMITTED, never reported blank', () => {
    // `PathObservation` says why: a blank observation reads as drift, and "I did not look"
    // must never read as "it was correct".
    const state = observeHost(instance.layout, instance.manifest);
    for (const [path, observation] of Object.entries(state.entries)) {
      expect(existsSync(path) || isBrokenLink(path)).toBe(true);
      expect(observation.mode).toBeGreaterThanOrEqual(0);
      expect(typeof observation.owner).toBe('string');
    }
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * THE ORPHAN PATH, END TO END (RCY-286 wiring — second review of C7b, S2). orphanedVhosts
 * trusts `host.vhostStamps`, and observeHost is its only producer: a dropped or mis-prefixed
 * `vhostStamps:` line would make every orphan read as 'unstamped' and vanish (RCY-287's
 * outcome: 'converged', exit 0, an undeclared vhost still served) with every hand-built
 * HostState green. Here the REAL observer reads a REAL scratch tree.
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('observeHost → orphanedVhosts on a real tree (RCY-286 wiring)', () => {
  test("this instance's stamped vhost of an undeclared site is named; a sibling's and an unstamped one are not", () => {
    const instance = makeInstance();
    const io = makeIo(instance);
    placeCredentials(instance, io);
    provision(instance, io);
    const layout = instance.layout;
    const rendered = renderAll(layout, instance.manifest).find(a => a.path.startsWith(`${layout.vhostDir}/`));
    expect(rendered).toBeDefined();
    const body = rendered!.body;
    const prefix = `dedalo-site-${layout.instance}-`;
    const own = join(layout.vhostDir, `${prefix}gone-public.conf`);
    const sibling = join(layout.vhostDir, `${prefix}x-site-public.conf`); // instance '<i>-x' shares the prefix
    const unstamped = join(layout.vhostDir, `${prefix}junk.conf`);
    writeFileSync(own, body);
    const stampOf = (instanceName: string): string => `# dedalo-provision: ${instanceName} `;
    writeFileSync(sibling, body.replace(stampOf(layout.instance), stampOf(`${layout.instance}-x`)));
    writeFileSync(unstamped, 'server {}\n');
    expect(body.startsWith(stampOf(layout.instance))).toBe(true); // the stamp the observer reads, not a guess

    const state = observeHost(layout, instance.manifest);
    expect(state.vhostStamps?.[own]).toBe(layout.instance);
    expect(orphanedVhosts(layout, state).map(o => o.path)).toEqual([own]);
  });
});

/* RCZ-174: THE PRINTED REMEDY, CARRIED OUT ON A REAL TREE, LEAVES NO ORPHAN. The census is
 * `observeWebServer` — the one observer `apply`, `check` and `remove` share (RCZ-055) — read
 * after each step. Removing only the enabled link (the remedy as it was) left the stamped
 * `sites-available` file a candidate, so every later run stayed REFUSED. */
describe('RCZ-174: the by-hand retirement of a dropped site converges on a real tree', () => {
  test('link removed → still an orphan; the FILE moved out of the vhost dir → none, by the shared observer and by observeHost', () => {
    const instance = makeInstance();
    // Both vhost directories inside the scratch prefix (the fixture relocates only `vhost_dir`).
    const layout: InstanceLayout = { ...instance.layout, vhostEnabledDir: join(instance.prefix, 'etc/nginx/sites-enabled') };
    const rendered = renderAll(layout, instance.manifest).find(a => a.path.startsWith(`${layout.vhostDir}/`));
    expect(rendered).toBeDefined();
    mkdirSync(layout.vhostDir, { recursive: true });
    const name = `dedalo-site-${layout.instance}-gone-public.conf`;
    const file = join(layout.vhostDir, name);
    const link = join(layout.vhostEnabledDir, name);
    writeFileSync(file, rendered!.body);
    mkdirSync(layout.vhostEnabledDir, { recursive: true });
    symlinkSync(file, link);
    const census = (): string[] => orphanedVhosts(layout, observeWebServer(layout)).map(o => o.path);
    expect(census()).toEqual([file, link].sort());
    // The printed remedy, step by step (`orphanRemedyLines`): 1. the enabled link …
    const remedy = orphanRemedyLines(layout, undefined, []).join('\n');
    expect([remedy.includes(`remove its enabled link from ${layout.vhostEnabledDir}`), remedy.includes(`move the vhost FILE out of ${layout.vhostDir}`)]).toEqual([true, true]);
    unlinkSync(link);
    expect(census()).toEqual([file]); // where the old remedy stopped: an orphan forever
    // … 3. the FILE out of the vhost directory.
    const aside = join(instance.prefix, 'root', 'retired-vhosts');
    mkdirSync(aside, { recursive: true });
    renameSync(file, join(aside, name));
    expect(census()).toEqual([]);
    expect(orphanedVhosts(layout, observeHost(layout, instance.manifest))).toEqual([]);
  });
});

describe('RCZ-174: docs/administration/site_builder.md teaches the printed remedy, step for step', () => {
  // The docs' numbered list (the one after "prints the same steps") against orphanRemedyLines'
  // steps 1-4 on a split-directory layout: each printed step's ACT (its verbs and objects) must
  // stand in the docs' step of the same number — a reorder or a dropped step on either side reds.
  const ACT_WORDS = ['enabled', 'link', 'test', 'reload', 'move', 'file', 'out', 'webspace', 'aside'];
  const actOf = (line: string): string[] => {
    const words = line.toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/);
    return ACT_WORDS.filter(act => words.some(word => word === act || word === `${act}s`));
  };
  test('the four steps, in order, carry the same acts', () => {
    const instance = makeInstance();
    const layout: InstanceLayout = { ...instance.layout, vhostEnabledDir: join(instance.prefix, 'etc/nginx/sites-enabled') };
    const printed = orphanRemedyLines(layout, undefined, [{ path: '/x', enabled: true }]).filter(line => /^ {2}[1-4]\. /.test(line));
    const docs = readFileSync(join(import.meta.dir, '../../../docs/administration/site_builder.md'), 'utf8');
    const list = docs.slice(docs.indexOf('prints the same steps'));
    const steps = [...list.matchAll(/^([1-4])\. ([\s\S]*?)(?=^\d\. |^\s*$)/gm)].slice(0, 4).map(m => m[2]!);
    expect(printed.length).toBe(4);
    expect(steps.length).toBe(4);
    printed.forEach((line, index) => {
      const acts = actOf(line);
      expect(acts.length).toBeGreaterThan(1); // the vocabulary still reads the printed step
      expect({ step: index + 1, missing: acts.filter(act => !actOf(steps[index]!).includes(act)) }).toEqual({ step: index + 1, missing: [] });
    });
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * THE OBSERVER READS EVERY ARTIFACT, BECAUSE ITS LIST IS DERIVED FROM THE RENDERERS.
 *
 * `contentfulPaths()` was a second hand-maintained census of the rendered artifacts,
 * sitting beside RENDERERS — the same two-independent-derivations defect this subsystem
 * exists to delete. It had already drifted: the site table arrived as a sixth artifact and
 * was never added, so `sites.json` — the file that tells the daemon where every museum's
 * webspace is — was written once and then never drift-checked again.
 * ──────────────────────────────────────────────────────────────────────────────────── */

describe('the drift census covers every rendered artifact', () => {
  test('every artifact the renderers produce has its bytes observed', () => {
    const instance = makeInstance();
    const io = makeIo(instance);
    placeCredentials(instance, io);
    provision(instance, io);

    const state = observeHost(instance.layout, instance.manifest);
    for (const artifact of renderAll(instance.layout, instance.manifest)) {
      const observed = state.entries[artifact.path];
      expect({ path: artifact.path, seen: observed?.content !== undefined }).toEqual({
        path: artifact.path,
        seen: true,
      });
    }
  });

  test('the site table specifically is drift-checked like any other artifact', () => {
    // The one that had already slipped through. Named on its own so a future artifact
    // cannot quietly take its place in the general assertion above.
    const instance = makeInstance();
    const io = makeIo(instance);
    placeCredentials(instance, io);
    provision(instance, io);

    const table = renderAll(instance.layout, instance.manifest).find(a => a.path.endsWith('sites.json'));
    expect(table).toBeDefined();
    const state = observeHost(instance.layout, instance.manifest);
    expect(state.entries[table!.path]?.content).toBe(table!.body);
  });
});
