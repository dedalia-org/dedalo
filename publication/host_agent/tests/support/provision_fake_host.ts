/**
 * An in-memory host for the provisioner gates: a virtual filesystem + accounts + units that
 * is BOTH the ProvisionIo apply writes through AND the source of the HostState plan reads,
 * so "a second plan after apply is empty" is proved by the same bytes, and "apply wrote
 * nothing" by counting calls. Never touches the real filesystem or spawns anything. Every
 * seeded directory and binary is root-owned 0755 (a trusted host); a gate edits an entry to
 * make it untrusted. Every account has its own primary group and no other (`accountGroups`,
 * what `id -g` / `id -G` would answer); a gate adds memberships to test group access.
 *
 * `FakeInitHost` (spec §9 FakeHost, `provision init`) extends it into the whole world init
 * acts on: InitIo (every door, on the same virtual tree), the closed InitExec set beside the
 * 29-command ProvisionExec, a Debian or an EL OS row, SELinux (mode, booleans, local fcontext
 * and port rules, port types, labels — `restorecon -n` is COMPUTED from the rules and labels),
 * mount rows (noexec, seclabel, context=), unit sandbox values (`systemctl show`), the kernel
 * release, fapolicyd, configtest results keyed by FILE CONTENT (a breaker string anywhere in
 * the tree fails it), reload outcomes (a web or FPM master that dies on reload), sibling
 * declarations (home and system), `failOn` per command, and a fake LockIo with scripted
 * holders on a fake clock. Shared by the init gates (P4 act, P1 run integration).
 */
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import type { ExecProbe, SyncSpawner } from '../../src/exec';
import { accessAsArgv, adminProvisionStatements, initExec, listedScratchInstances, provisionExec, SELINUX_IMPORT_TEMP_NAME, uninstallExec, v2SocketGroupProblem, v2SocketMemberProblem } from '../../src/exec';
import type { AccountGroups } from '../../src/provision/access';
import type { ProvisionIo, V2MoveDoors } from '../../src/provision/apply';
import { returnDirOf, TEMP_SUFFIX } from '../../src/provision/apply';
import type { AccessRequest, AdminProvisionRequest, ExecResult, FapolicydExec, GrantsRequest, InitExec, PairInvocation, ProvisionExec, PublicProbeRequest, RestoreconTarget, SemanageKind, UninstallExec } from '../../src/provision/exec_contract';
import { MARIADB_CLIENT_CANDIDATES, SELINUX_BOOLEANS } from '../../src/provision/exec_contract';
import { STAGE_DIR_NAME } from '../../src/provision/init/constants';
import { INIT_HANDOVER_NAME, INIT_RULE_KEPT_NAME } from '../../src/provision/init/handover';
import { INIT_TEMP_SUFFIX, procPathAllowed, READ_CAP_BYTES, readLinesBackwardOver } from '../../src/provision/init/host_io';
import type { BackwardRead, FoundFile, InitIo, MountRow, OperatorFile, SelinuxMode } from '../../src/provision/init/types';
import type { AgentLayout, HostDeclaration } from '../../src/provision/layout';
import { canonicalDeclaration } from '../../src/provision/layout';
import type { DirFacts, LockFileSpec, LockIo, LockMode } from '../../src/provision/lock';
import type { HostState, PathFacts, PinExpectation, UnitFacts } from '../../src/provision/plan';
import { AGENT_TREE_WALK_CAP } from '../../src/provision/plan';
import type { SelinuxEquivalences } from '../../src/provision/selinux';
import { NO_EQUIVALENCES } from '../../src/provision/selinux';
import type { SelinuxModuleObserved } from '../../src/provision/selinux_module';
import { SELINUX_MODULE_NAME, V2_TREE_TYPE } from '../../src/provision/selinux_module';
import type { V2MovePaths, V2MoveReader } from '../../src/provision/v2_move';
import { observeV2Move, v2MovePaths } from '../../src/provision/v2_move';

interface Entry {
  type: 'dir' | 'file' | 'symlink';
  uid: number;
  gid: number;
  mode: number;
  body: string;
  /** Device and inode, when a gate sets them (observeHost reports both; the pinned door's expectation carries them). */
  dev?: number;
  ino?: number;
  /** The API v2 move's clock (V2MoveReader.mtime); absent = 0. */
  mtime?: number;
  /** A symlink's resolved path (observeHost's realpath); absent = dangling. */
  target?: string;
  /** A symlink's stored (relative) target text. */
  link?: string;
  /** Binary bytes (writeBytesAtomic); `body` is their utf8 reading. */
  bytes?: Uint8Array;
}

export const FAKE_TOKEN = 'T'.repeat(43);

const OK: ExecResult = Object.freeze({ code: 0, stdout: '', stderr: '' });

function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** One installed policy module as the fake store holds it (`semodule --list-modules=full`, `-E`). */
export interface FakeModule {
  name: string;
  priority: number;
  lang: string;
  disabled: boolean;
  source: string;
}

/** One local fcontext rule as the fake SELinux store holds it. */
export interface FakeFcontext {
  spec: string;
  ftype: 'a' | 'f' | 'd';
  type: string;
}

/** The seeded v2 socket group's gid, and the web accounts' ids (Debian's www-data, EL's apache/nginx). */
export const FAKE_SOCKET_GID = 985;
const FAKE_WEB_IDS: Record<string, number> = { 'www-data': 33, apache: 48, nginx: 986 };

/**
 * What `semanage import` says of an `-a` line whose spec lies on the alias side of an equivalence
 * (seobject.py fcontextRecords.validate; measured with policycoreutils 3.11 on almalinux:10, whose
 * subs_dist was also given RHEL 9's `/run /var/run` direction): the import is refused whole, exit 1.
 */
function aliasSideSpec(body: string, { local, dist }: SelinuxEquivalences): string | null {
  for (const [, spec = ''] of body.matchAll(/^fcontext -a .*'([^']+)'$/gm)) {
    const hit = [...local, ...dist].find(({ alias }) => spec.startsWith(`${alias}/`));
    if (hit !== undefined) return `ValueError: File spec ${spec} conflicts with equivalency rule '${hit.alias} ${hit.target}'; Try adding '${spec.replace(hit.alias, hit.target)}' instead`;
  }
  return null;
}

const NOTHING_RUNS: SyncSpawner = { run: () => ({ code: 0, stdout: '', stderr: '' }) };

export class FakeHost implements ProvisionIo {
  readonly entries = new Map<string, Entry>();
  readonly calls: string[] = [];
  /** The pinned-parent expectation each door call carried (`<door> <path>` → pin). */
  readonly pins = new Map<string, PinExpectation>();
  readonly users = new Map<string, number>([
    ['root', 0],
    ['dedalo-pubhost', 990],
    ['dedalo-api-v1', 992],
    ['dedalo-api-v2', 991],
  ]);
  readonly groups = new Map<string, number>([
    ['root', 0],
    ['www-data', 33],
    ['dedalo-api-v2', 991],
    ['dedalo', 1000],
    ['dedalo-pubhost', 990],
    // The host-wide group every agent unit joins (spec S11); plan refuses a host without it.
    ['dedalo_pubhost', 989],
  ]);
  /** Database groups per account: agent → its own group, v1 → www-data (a pool user), v2 → the v2 group. */
  readonly accountGroups = new Map<string, AccountGroups>([
    ['dedalo-pubhost', { primary: 990, all: [990] }],
    ['dedalo-api-v1', { primary: 33, all: [33] }],
    ['dedalo-api-v2', { primary: 991, all: [991] }],
  ]);
  /** observeHost's walk cap over agent_dir; a gate lowers it. */
  agentTreeCap = AGENT_TREE_WALK_CAP;
  /** Directories readdir cannot list (observeHost's walk stops there: `could not be listed (EACCES)`). */
  readonly unlistable = new Set<string>();
  protected readonly agentDir: string;
  readonly units = new Map<string, UnitFacts>();
  /** v2 scratch template instances systemd lists (`list-units --all`), by full unit name. */
  readonly scratchListed = new Set<string>();
  protected readonly v2Unit: string;
  private readonly movePaths: V2MovePaths;
  /** Files carrying the append-only attribute (chown/chmod on them fail, like the kernel). */
  readonly appendOnlyPaths = new Set<string>();
  /** A call name (as pushed to `calls`) that answers exit 1. */
  failOn: string | null = null;
  /** Configtest (web and FPM) fails while any file in the tree contains one of these strings. */
  readonly configtestBreakers: string[] = [];
  /** `apachectl -t -D DUMP_INCLUDES` / `nginx -T` output. */
  webDump = '';
  /** `systemctl --version`'s number. */
  systemd = 252;
  // ── SELinux ──
  selinuxMode: SelinuxMode = 'absent';
  /** The policy's path equivalences: `semanage import` refuses an `-a` spec on an alias side, as the real one does. */
  equivalences: SelinuxEquivalences = NO_EQUIVALENCES;
  readonly booleans = new Map<string, boolean>(SELINUX_BOOLEANS.map(name => [name, name === 'httpd_graceful_shutdown']));
  readonly fcontext: FakeFcontext[] = [];
  readonly localPorts = new Map<number, string>();
  /** The policy's port types (`semanage port -l`). */
  readonly portTypes = new Map<number, string>([
    [80, 'http_port_t'],
    [443, 'http_port_t'],
    [3306, 'mysqld_port_t'],
    [8080, 'http_cache_port_t'],
  ]);
  /**
   * The policy store's modules. Like libsemanage: a rule naming the module's type is refused by
   * `semanage import` while the module is absent, and `semodule -r` is refused while a rule names it.
   */
  readonly modules: FakeModule[] = [];
  /** path → SELinux type (`stat -c %C`). An unlabelled path is '?'. */
  readonly labels = new Map<string, string>();
  readonly exec: ProvisionExec;
  /**
   * The flock door (ProvisionIo.lockIo): `provision apply` takes the host provision lock on every
   * run (spec S12 2). Its directory facts fall back to this host's own tree, so a lock directory
   * apply created through mkdir/rename is the one the lock judges.
   */
  readonly lockIo: FakeLockIo;

  constructor(layout: AgentLayout) {
    this.agentDir = layout.agentDir;
    this.v2Unit = layout.v2.unit;
    this.movePaths = v2MovePaths(layout);
    for (const path of [
      dirname(layout.configBase),
      dirname(layout.state.root),
      dirname(layout.agentUnitPath),
      dirname(layout.sudoersPath),
      dirname(layout.polkitPath),
      dirname(layout.agentEntry),
      dirname(layout.web.configtestBin),
      ...(layout.v1 === null ? [] : [dirname(layout.v1.phpBin)]),
      dirname(layout.bunBin),
      // the packages' own directories: logrotate's, and the web server's log directory (layout.ts webLogBase)
      dirname(layout.logrotatePath),
      ...(layout.site === null ? [] : [dirname(layout.site.webLogsDir)]),
    ]) {
      this.seedDir(path);
    }
    for (const bin of [layout.web.configtestBin, ...(layout.v1 === null ? [] : [layout.v1.phpBin]), layout.bunBin]) {
      this.entries.set(bin, { type: 'file', uid: 0, gid: 0, mode: 0o755, body: '' });
    }
    this.entries.set(layout.agentEntry, { type: 'file', uid: 0, gid: 0, mode: 0o644, body: '' });
    // A media backend (layout.media.backend): the work installer's — its httpd, configuration
    // directory and file, account and instance group are there before the agent is provisioned.
    const backend = layout.media.backend;
    if (backend !== null) {
      this.seedDir(dirname(backend.httpd));
      this.seedDir(dirname(backend.config));
      this.entries.set(backend.httpd, { type: 'file', uid: 0, gid: 0, mode: 0o755, body: '' });
      this.entries.set(backend.config, { type: 'file', uid: 0, gid: 0, mode: 0o644, body: '' });
      this.groups.set(backend.group, 4800);
      this.users.set(backend.user, 4800);
    }
    // Q5 (owner ruling 2026-12-17): a provisioned host — the v2 socket group exists and the site's web
    // account holds it. A gate deletes the group / the membership to see apply create them.
    this.groups.set(layout.v2.socketGroup, FAKE_SOCKET_GID);
    const web = layout.v2.webAccount;
    if (web !== null) {
      const id = FAKE_WEB_IDS[web] ?? 33;
      this.users.set(web, id);
      if (!this.groups.has(web)) this.groups.set(web, id);
      this.accountGroups.set(web, { primary: id, all: [id, FAKE_SOCKET_GID] });
    }
    this.exec = this.watchedForCwd(this.refusingWhatTheDoorRefuses(this.buildExec(), this.realDoors()));
    this.lockIo = new FakeLockIo(path => {
      const entry = this.entries.get(path);
      return entry === undefined ? null : { type: entry.type, uid: entry.uid, mode: entry.mode };
    });
  }

  /** ProvisionIo.sleepSync: the reload polls advance the lock door's fake clock, never the wall clock. */
  sleepSync(ms: number): void {
    this.lockIo.sleepSync(ms);
  }

  /**
   * THE PROCESS'S WORKING DIRECTORY (C10 S2/S3 F1), modelled as Bun has it: null = not modelled
   * (a gate that never sets it); a path = where the process is. Once that directory is gone from
   * `entries`, processCwd() throws ENOENT exactly as Bun's process.cwd() does, and every child the
   * exec door starts then is recorded in `spawnedInGoneCwd` (it inherits a removed directory).
   */
  cwd: string | null = null;
  readonly spawnedInGoneCwd: string[] = [];

  cwdGone(): boolean {
    return this.cwd !== null && this.cwd !== '/' && this.entries.get(this.cwd)?.type !== 'dir';
  }

  processCwd(): string {
    if (this.cwd === null) return '/';
    if (this.cwdGone()) throw new Error('ENOENT: process.cwd failed with error no such file or directory, the current working directory was likely removed without changing the working directory, uv_cwd');
    return this.cwd;
  }

  /** This host as the real doors' validators look at it. The MariaDB client is not there: a door that would write an option file stops before it. */
  protected readonly doorProbe: ExecProbe = {
    lstat: path => {
      const entry = (MARIADB_CLIENT_CANDIDATES as readonly string[]).includes(path) ? undefined : this.entries.get(path);
      return entry === undefined ? null : { type: entry.type, uid: entry.uid, mode: entry.mode };
    },
    realpath: path => {
      const entry = this.entries.get(path);
      return entry === undefined ? null : entry.type === 'symlink' ? (entry.target ?? null) : path;
    },
  };

  /** The real closed sets (src/exec.ts), spawning nothing. */
  protected realDoors(): object {
    return provisionExec(NOTHING_RUNS, this.doorProbe);
  }

  /**
   * THE FAKE REFUSES WHAT THE REAL DOOR REFUSES. Every call goes through the real command's own
   * argument checks first, so a caller that passes a value the door throws on (`apachectl` to
   * apacheIncludes, a unit name outside the grammar) fails here as it does on a host. A fake that took
   * anything kept `provision uninstall` green while it failed on every RHEL host with Apache.
   * A command without arguments has nothing to refuse.
   */
  protected refusingWhatTheDoorRefuses<T extends object>(fake: T, real: object): T {
    const judged = Object.entries(fake).map(([name, command]) => {
      const door: unknown = Reflect.get(real, name);
      if (typeof door !== 'function') throw new Error(`fake host: '${name}' is no command of src/exec.ts`);
      return [
        name,
        (...args: unknown[]) => {
          if (args.length > 0) door(...args);
          return command(...args);
        },
      ];
    });
    return Object.fromEntries(judged) as T;
  }

  /** Every exec door call, recorded when made from a removed working directory. */
  private watchedForCwd<T extends object>(exec: T): T {
    return new Proxy(exec, {
      get: (target, name, receiver) => {
        const value = Reflect.get(target, name, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          if (this.cwdGone()) this.spawnedInGoneCwd.push(String(name));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  }

  /**
   * A pinned door, as the real one (apply.ts withPinnedDir): the directory to return to is taken
   * through THE SAME guard (returnDirOf) from the modelled working directory, then the process ends
   * there (the real door chdirs back). An unguarded process.cwd() throws here as it does in Bun.
   */
  protected throughPin<T>(fn: () => T): T {
    const before = returnDirOf(() => this.processCwd());
    try {
      return fn();
    } finally {
      if (this.cwd !== null) this.cwd = before;
    }
  }

  /** One recorded command: exit 1 when `failOn` names it, else 0. */
  protected command(name: string, stdout = ''): ExecResult {
    this.calls.push(name);
    return this.failOn === name ? { code: 1, stdout: '', stderr: `${name}: simulated failure` } : { code: 0, stdout, stderr: '' };
  }

  protected unit(unitName: string): UnitFacts {
    return this.units.get(unitName) ?? { enabled: false, active: false };
  }

  /** A configtest: the recorded command, failing on `failOn` or on a breaker in any file. */
  protected configtest(name: string): ExecResult {
    const result = this.command(name);
    if (result.code !== 0) return result;
    const broken = [...this.entries.values()].some(entry => entry.type === 'file' && this.configtestBreakers.some(b => entry.body.includes(b)));
    return broken ? { code: 1, stdout: '', stderr: `${name}: syntax error (a breaker is in the tree)` } : result;
  }

  /** The sockets each Debian PHP-FPM master listens on, by unit, since its last reload. */
  private readonly fpmSockets = new Map<string, readonly string[]>();

  /**
   * Can this unit's FPM (Debian: one master per version) bind what its pools say? As the real one at a
   * reload: a unix socket another running master answers on makes it refuse to start (RDA-622).
   */
  protected fpmBinds(unitName: string): boolean {
    const version = /^php(\d+\.\d+)-fpm$/.exec(unitName)?.[1];
    if (version === undefined) return true;
    const pools = [...this.entries].filter(([path]) => path.startsWith(`/etc/php/${version}/fpm/pool.d/`) && path.endsWith('.conf'));
    const wanted = pools.flatMap(([, entry]) => [...entry.body.matchAll(/^listen = (\/\S+)$/gm)].map(match => match[1] as string));
    const held = [...this.fpmSockets].flatMap(([unit, sockets]) => (unit !== unitName && this.unit(unit).active ? sockets : []));
    if (wanted.some(socket => held.includes(socket))) return false;
    this.fpmSockets.set(unitName, wanted);
    return true;
  }

  protected buildExec(): ProvisionExec {
    return {
      userId: name => this.users.get(name) ?? null,
      groupId: name => this.groups.get(name) ?? null,
      userGroups: name => {
        const found = this.accountGroups.get(name);
        return found ? { primary: found.primary, all: [...found.all] } : null;
      },
      unitState: unitName => this.unit(unitName),
      daemonReload: () => this.command('daemon-reload'),
      enableUnit: unitName => {
        const result = this.command(`enable ${unitName}`);
        if (result.code === 0) this.units.set(unitName, { ...this.unit(unitName), enabled: true });
        return result;
      },
      startUnit: unitName => {
        const result = this.command(`start ${unitName}`);
        if (result.code === 0) this.units.set(unitName, { ...this.unit(unitName), active: true });
        return result;
      },
      restartUnit: unitName => this.command(`restart ${unitName}`),
      reloadUnit: unitName => {
        const result = this.command(`reload ${unitName}`);
        if (result.code === 0 && !this.fpmBinds(unitName)) this.units.set(unitName, { ...this.unit(unitName), active: false });
        return result;
      },
      webConfigtest: (_bin, server) => this.configtest(`configtest ${server}`),
      visudoCheck: file => this.command(`visudo ${file}`),
      visudoCheckPolicy: () => this.command('visudo -c'),
      appendOnly: file => this.command(`chattr ${file}`),
      fpmConfigtest: bin => this.configtest(`fpm-configtest ${bin}`),
      apacheIncludes: bin => this.command(`apache-includes ${bin}`, this.webDump),
      nginxDump: bin => this.command(`nginx-dump ${bin}`, this.webDump),
      selinuxMode: () => {
        if (this.selinuxMode === 'absent') {
          this.calls.push('getenforce');
          return { code: 127, stdout: '', stderr: 'getenforce: not found' };
        }
        return this.command('getenforce', `${this.selinuxMode[0]?.toUpperCase()}${this.selinuxMode.slice(1)}\n`);
      },
      semanageLocal: (kind: SemanageKind) =>
        this.command(
          `semanage ${kind} -l -C`,
          kind === 'fcontext'
            ? this.fcontext.map(rule => `${rule.spec}    ${rule.ftype === 'a' ? 'all files' : rule.ftype === 'd' ? 'directory' : 'regular file'}    system_u:object_r:${rule.type}:s0\n`).join('')
            : [...this.localPorts].map(([port, type]) => `${type}    tcp    ${port}\n`).join(''),
        ),
      semanageImport: file => {
        // The exec door's own law on the name (src/exec.ts), and semanage's on the spelling.
        if (basename(file) !== SELINUX_IMPORT_TEMP_NAME) throw new Error(`exec: the semanage import file must be named ${SELINUX_IMPORT_TEMP_NAME}, not '${basename(file)}'`);
        const result = this.command(`semanage import ${file}`);
        if (result.code !== 0) return result;
        const body = this.entries.get(file)?.body ?? '';
        const refused = aliasSideSpec(body, this.equivalences);
        if (refused !== null) return { code: 1, stdout: '', stderr: refused };
        if (body.includes(`-t ${V2_TREE_TYPE} `) && !this.moduleInstalled()) {
          return { code: 1, stdout: '', stderr: `libsepol.context_from_record: type ${V2_TREE_TYPE} is not defined` };
        }
        this.importRules(body);
        return result;
      },
      semoduleList: () =>
        this.command('semodule --list-modules=full', this.modules.map(m => `${m.priority} ${m.name.padEnd(17)} ${m.lang.padEnd(11)}${m.disabled ? ' disabled' : ''}\n`).join('')),
      semoduleExtract: () => {
        const result = this.command(`semodule -E ${SELINUX_MODULE_NAME}`);
        const found = this.modules.find(m => m.name === SELINUX_MODULE_NAME && m.priority === 400);
        return { result, text: result.code === 0 && found !== undefined ? found.source : null };
      },
      semoduleInstall: file => {
        const result = this.command(`semodule -i ${file}`);
        if (result.code !== 0) return result;
        const index = this.modules.findIndex(m => m.name === SELINUX_MODULE_NAME && m.priority === 400);
        const row = { name: SELINUX_MODULE_NAME, priority: 400, lang: 'cil', disabled: false, source: this.entries.get(file)?.body ?? '' };
        if (index >= 0) this.modules[index] = row;
        else this.modules.push(row);
        return result;
      },
      semoduleRemove: () => {
        const result = this.command(`semodule -r ${SELINUX_MODULE_NAME}`);
        if (result.code !== 0) return result;
        if (this.fcontext.some(rule => rule.type === V2_TREE_TYPE)) {
          return { code: 1, stdout: '', stderr: `libsemanage.validate_handler: invalid context system_u:object_r:${V2_TREE_TYPE}:s0` };
        }
        const index = this.modules.findIndex(m => m.name === SELINUX_MODULE_NAME && m.priority === 400);
        if (index >= 0) this.modules.splice(index, 1);
        return result;
      },
      // 30-31: the v2 scratch template's instances. The listing is a read (not recorded, like unitState).
      scratchInstances: v2Unit => ({
        code: 0,
        stdout: [...this.scratchListed].filter(unit => unit.startsWith(`${v2Unit}-scratch@`)).map(unit => `${unit} loaded failed failed scratch\n`).join(''),
        stderr: '',
      }),
      clearScratchInstance: unit => {
        const result = this.command(`clear-scratch ${unit}`);
        if (result.code === 0) this.scratchListed.delete(unit);
        return result;
      },
      // 32-33: the v2 socket group (Q5) — the real doors' validators, the database changed like shadow-utils.
      v2SocketGroupCreate: (instance, group) => {
        const problem = v2SocketGroupProblem(instance, group);
        if (problem !== null) throw new Error(`exec: ${problem}`);
        if (this.groups.has(group)) return { code: 9, stdout: '', stderr: `groupadd: group '${group}' already exists` };
        const result = this.command(`groupadd ${group}`);
        if (result.code === 0) this.groups.set(group, Math.max(...this.groups.values()) + 1);
        return result;
      },
      v2SocketGroupJoin: (instance, group, user) => {
        for (const problem of [v2SocketGroupProblem(instance, group), v2SocketMemberProblem(user)]) if (problem !== null) throw new Error(`exec: ${problem}`);
        const gid = this.groups.get(group);
        const held = this.accountGroups.get(user);
        if (gid === undefined || held === undefined) return { code: 6, stdout: '', stderr: `usermod: group '${group}' or user '${user}' does not exist` };
        const result = this.command(`usermod -aG ${group} ${user}`);
        if (result.code === 0) this.accountGroups.set(user, { primary: held.primary, all: [...new Set([...held.all, gid])] });
        return result;
      },
      restorecon: (targets, dryRun) => this.restorecon(targets, dryRun),
      getsebool: name => {
        const value = this.booleans.get(name);
        if (value === undefined) return { code: 1, stdout: '', stderr: `getsebool: ${name}: unknown boolean` };
        return this.command(`getsebool ${name}`, `${name} --> ${value ? 'on' : 'off'}\n`);
      },
      systemdVersion: () => this.command('systemctl --version', `systemd ${this.systemd} (${this.systemd})\n+PAM\n`),
      semanagePortList: () => {
        const byType = new Map<string, number[]>();
        for (const [port, type] of [...this.portTypes, ...this.localPorts]) byType.set(type, [...(byType.get(type) ?? []), port]);
        return this.command('semanage port -l', [...byType].map(([type, ports]) => `${type}    tcp    ${ports.join(', ')}\n`).join(''));
      },
      removeTree: path => {
        const result = this.command(`removeTree ${path}`);
        if (result.code !== 0) return result;
        const entry = this.entries.get(path);
        if (entry?.type !== 'dir' || entry.uid !== 0 || entry.mode !== 0o700) {
          return { code: 1, stdout: '', stderr: `rm: '${path}' is not a root 0700 directory (the exec door refuses it)` };
        }
        for (const key of [...this.entries.keys()]) if (key === path || key.startsWith(`${path}/`)) this.entries.delete(key);
        return result;
      },
      selinuxLabel: paths =>
        this.command(`stat %C ${paths.join(' ')}`, paths.map(path => `${this.labels.has(path) ? `system_u:object_r:${this.labels.get(path)}:s0` : '?'} ${path}\n`).join('')),
    };
  }

  /** Applies `semanage import` lines (the closed grammar of spec §5.9) to the fake store. */
  importRules(text: string): void {
    for (const line of text.split('\n')) {
      const f = /^fcontext -([ad]) -f ([adf]) -t ([a-z0-9_]+) '([^']+)'$/.exec(line);
      if (f) {
        const [, op, ftype, type, spec] = f as unknown as [string, 'a' | 'd', 'a' | 'f' | 'd', string, string];
        const index = this.fcontext.findIndex(rule => rule.spec === spec && rule.ftype === ftype);
        if (op === 'd') {
          if (index >= 0) this.fcontext.splice(index, 1);
        } else if (index < 0) this.fcontext.push({ spec, ftype, type });
        // semanage: "File context for <spec> already defined, modifying instead" (measured RHEL 9.8).
        else {
          const rule = this.fcontext[index];
          if (rule !== undefined) rule.type = type;
        }
        continue;
      }
      const p = /^port -([ad]) -t ([a-z0-9_]+) -p tcp (\d+)$/.exec(line);
      if (p) {
        if (p[1] === 'd') this.localPorts.delete(Number(p[3]));
        else this.localPorts.set(Number(p[3]), p[2] as string);
      }
    }
  }

  /** What apply.ts observeSelinux reports of the store (observeModule). */
  moduleObserved(): SelinuxModuleObserved {
    const rows = this.modules.filter(m => m.name === SELINUX_MODULE_NAME);
    return {
      listed: rows.map(m => ({ priority: m.priority, lang: m.lang, disabled: m.disabled })),
      source: rows.find(m => m.priority === 400)?.source ?? null,
    };
  }

  /** Our module is in the store at priority 400 (its type is defined). */
  moduleInstalled(): boolean {
    return this.modules.some(m => m.name === SELINUX_MODULE_NAME && m.priority === 400 && !m.disabled);
  }

  /** The type the local rules give `path` (the last matching rule wins), or null. */
  expectedLabel(path: string): string | null {
    let found: string | null = null;
    for (const rule of this.fcontext) if (new RegExp(`^${rule.spec}$`).test(path)) found = rule.type;
    return found;
  }

  private restorecon(targets: readonly RestoreconTarget[], dryRun: boolean): ExecResult {
    const result = this.command(`restorecon${dryRun ? ' -n' : ''} ${targets.map(t => `${t.recursive ? '-R ' : ''}${t.path}`).join(' ')}`);
    if (result.code !== 0) return result;
    const lines: string[] = [];
    for (const target of targets) {
      const paths = [...this.entries.keys()].filter(path => path === target.path || (target.recursive && path.startsWith(`${target.path}/`)));
      for (const path of paths.sort()) {
        const want = this.expectedLabel(path);
        const have = this.labels.get(path) ?? '?';
        if (want === null || want === have) continue;
        // restorecon prints an unlabelled file's context as a bare '?'.
        lines.push(`${dryRun ? 'Would relabel' : 'Relabeled'} ${path} from ${have === '?' ? '?' : `system_u:object_r:${have}:s0`} to system_u:object_r:${want}:s0`);
        if (!dryRun) this.labels.set(path, want);
      }
    }
    return { code: 0, stdout: lines.map(line => `${line}\n`).join(''), stderr: '' };
  }

  seedDir(path: string): void {
    if (this.entries.has(path)) return;
    if (path !== '/') this.seedDir(dirname(path));
    this.entries.set(path, { type: 'dir', uid: 0, gid: 0, mode: 0o755, body: '' });
  }

  /** A root-owned file (its parents seeded). */
  seedFile(path: string, body: string, mode = 0o644, uid = 0, gid = 0): void {
    this.seedDir(dirname(path));
    this.entries.set(path, { type: 'file', uid, gid, mode, body });
  }

  /** The number of io calls that change bytes or metadata. */
  get mutations(): number {
    return this.calls.filter(call =>
      /^(mkdir|writeTemp|chown|chmod|rename|appendOnly|writeBytesAtomic|writeTempNamed|removeInitTemp|removeTree|removeOperatorFile|renameDir|appendSync|symlink|v2MoveEnv|v2MoveRelease|v2MoveCurrent) /.test(call),
    ).length;
  }

  protected parentIsDir(path: string): boolean {
    return this.entries.get(dirname(path))?.type === 'dir';
  }

  /** A new entry takes its directory's SELinux type, as the kernel labels a new inode (no type transition). */
  protected inheritLabel(path: string): void {
    const parent = this.labels.get(dirname(path));
    if (parent !== undefined && !this.labels.has(path)) this.labels.set(path, parent);
  }

  mkdir(path: string, mode: number, pin?: PinExpectation): void {
    if (pin !== undefined) this.pins.set(`mkdir ${path}`, pin);
    this.calls.push(`mkdir ${path}`);
    if (!this.parentIsDir(path)) throw new Error(`ENOENT: no parent for ${path}`);
    if (this.entries.has(path)) throw new Error(`EEXIST: ${path}`);
    this.entries.set(path, { type: 'dir', uid: 0, gid: 0, mode, body: '' });
    this.inheritLabel(path);
  }

  writeTemp(path: string, body: string, mode: number): string {
    const temp = `${path}${TEMP_SUFFIX}`;
    this.calls.push(`writeTemp ${temp}`);
    if (!this.parentIsDir(path)) throw new Error(`ENOENT: no parent for ${path}`);
    this.entries.set(temp, { type: 'file', uid: 0, gid: 0, mode, body });
    this.inheritLabel(temp);
    return temp;
  }

  /** The real door's shape (a private directory beside `path`, the file under its fixed name), a deterministic directory name. */
  writeTempNamedAs(path: string, name: string, body: string, mode: number): string {
    const dir = `${path}${TEMP_SUFFIX}`;
    this.mkdir(dir, 0o700);
    const file = join(dir, name);
    this.calls.push(`writeTemp ${file}`);
    this.entries.set(file, { type: 'file', uid: 0, gid: 0, mode, body });
    this.inheritLabel(file);
    return file;
  }

  chown(path: string, uid: number, gid: number, pin?: PinExpectation): void {
    if (pin !== undefined) this.pins.set(`chown ${path}`, pin);
    this.calls.push(`chown ${path}`);
    const entry = this.entries.get(path);
    if (!entry) throw new Error(`ENOENT: ${path}`);
    if (entry.type === 'symlink') throw new Error(`ELOOP: ${path} is a symbolic link`);
    if (this.appendOnlyPaths.has(path)) throw new Error(`EPERM: ${path} is append-only`);
    entry.uid = uid;
    entry.gid = gid;
  }

  chmod(path: string, mode: number, pin?: PinExpectation): void {
    if (pin !== undefined) this.pins.set(`chmod ${path}`, pin);
    this.calls.push(`chmod ${path}`);
    const entry = this.entries.get(path);
    if (!entry) throw new Error(`ENOENT: ${path}`);
    if (entry.type === 'symlink') throw new Error(`ELOOP: ${path} is a symbolic link`);
    if (this.appendOnlyPaths.has(path)) throw new Error(`EPERM: ${path} is append-only`);
    entry.mode = mode;
  }

  rename(from: string, to: string): void {
    this.calls.push(`rename ${to}`);
    const entry = this.entries.get(from);
    if (!entry) throw new Error(`ENOENT: ${from}`);
    this.entries.delete(from);
    this.entries.set(to, entry);
    // A directory's rename moves its whole subtree (one inode, its children unchanged).
    if (entry.type === 'dir') {
      for (const [key, child] of [...this.entries]) {
        if (!key.startsWith(`${from}/`)) continue;
        this.entries.delete(key);
        this.entries.set(`${to}${key.slice(from.length)}`, child);
      }
    }
    // A rename keeps the inode, and so its label.
    const label = this.labels.get(from);
    this.labels.delete(from);
    if (label !== undefined) this.labels.set(to, label);
  }

  removeTemp(path: string): void {
    this.calls.push(`removeTemp ${path}`);
    this.entries.delete(path);
    for (const key of [...this.entries.keys()]) if (key.startsWith(`${path}/`)) this.entries.delete(key);
  }

  /* ── the API v2 move (v2_move.ts): the real observation over this tree, and copies in it ── */

  private readonly moveReader: V2MoveReader = {
    lstat: path => this.entries.get(path)?.type ?? null,
    readlink: path => this.entries.get(path)?.link ?? null,
    list: dir => (this.entries.get(dir)?.type === 'dir' ? [...this.entries.keys()].filter(path => path !== dir && dirname(path) === dir).map(path => basename(path)) : null),
    bytes: path => {
      const entry = this.entries.get(path);
      return entry?.type === 'file' ? (entry.bytes ?? new TextEncoder().encode(entry.body)) : null;
    },
    mtime: path => (this.entries.has(path) ? (this.entries.get(path)?.mtime ?? 0) : null),
  };

  /** The owner a real read of that tree admits (v2_move_io.ts): the agent's or root's, nothing else's. */
  private copyFrom(from: string, to: string, uid: number, gid: number): void {
    for (const [path, entry] of [...this.entries]) {
      if (path !== from && !path.startsWith(`${from}/`)) continue;
      if (entry.uid !== uid && entry.uid !== 0) throw new Error(`apply: refusing '${path}': it is owned by uid ${entry.uid}, neither the agent nor root`);
      const made = `${to}${path.slice(from.length)}`;
      this.entries.set(made, { ...entry, uid, gid });
      this.inheritLabel(made);
    }
  }

  readonly v2Move: V2MoveDoors = {
    moveEnv: action => {
      this.calls.push(`v2MoveEnv ${action.path}`);
      const entry = this.entries.get(action.from);
      if (entry?.type !== 'file' || !this.parentIsDir(action.path) || this.entries.has(action.path)) throw new Error(`apply: refusing '${action.path}'`);
      this.entries.set(action.path, { ...entry, uid: action.uid, gid: action.gid, mode: action.mode });
      this.inheritLabel(action.path);
    },
    moveRelease: action => {
      this.calls.push(`v2MoveRelease ${action.path}`);
      if (!this.parentIsDir(action.path) || this.entries.has(action.path)) throw new Error(`apply: refusing '${action.path}'`);
      this.copyFrom(action.from, action.path, action.uid, action.gid);
    },
    moveCurrent: action => {
      this.calls.push(`v2MoveCurrent ${action.path}`);
      if (!this.parentIsDir(action.path) || this.entries.has(action.path) !== action.replaces) throw new Error(`apply: refusing '${action.path}'`);
      const link = `../releases/${action.id}`;
      this.entries.set(action.path, { type: 'symlink', uid: action.uid, gid: action.gid, mode: 0o777, body: '', link, target: join(dirname(action.path), link), mtime: action.switchedAt });
      this.inheritLabel(action.path);
    },
    observe: paths => observeV2Move(paths, this.moveReader),
  };

  readRecord(path: string): string | null {
    const entry = this.entries.get(path);
    if (entry === undefined) return null;
    if (entry.type !== 'file' || entry.uid !== 0) throw new Error(`apply: refusing '${path}': it is not a regular file of root's`);
    return entry.body;
  }

  appendOnly(path: string): void {
    this.calls.push(`appendOnly ${path}`);
    if (this.entries.get(path)?.type !== 'file') throw new Error(`ENOENT: no file at ${path}`);
    if (this.failOn === `appendOnly ${path}`) throw new Error(`chattr +a ${path} exited 1: simulated failure`);
    this.appendOnlyPaths.add(path);
  }

  randomToken(_bytes: number): string {
    return FAKE_TOKEN;
  }

  /* ── fapolicyd (C7 campaign 2026-11-30: one rule file, by directory) ── */

  /** The daemon fapolicydExec talks to: running or not, the rule files it read at its last load, and its group's gid (null = no such group). */
  readonly fapolicydDaemon: { active: boolean; loaded: Map<string, string>; gid: number | null } = { active: true, loaded: new Map(), gid: 973 };

  /**
   * fapolicyd's 90-deny-execute, modelled for the Bun (C8 S4 F1, RHEL 10.2 defaults): when set and
   * the daemon runs, `bun --version <bin>` is denied (exit 127, the loader's own words) unless a
   * rule file the daemon has READ (a load or a restart, never a file merely written) has an
   * `allow perm=execute all : dir=<d>/` line over <bin>. Opt-in: the other cases model no denial.
   */
  fapolicydDeniesUnadmitted = false;

  protected fapolicydAdmits(bin: string): boolean {
    return [...this.fapolicydDaemon.loaded.values()].some(body =>
      body.split('\n').some(line => {
        const dir = /^allow perm=execute all : dir=(\/.*\/)$/.exec(line)?.[1];
        return dir !== undefined && bin.startsWith(dir);
      }),
    );
  }

  /**
   * The real daemon's way with a LOAD (C11 S4b F4): `fagenrules --load` answers 0 once the daemon is
   * signalled, and the daemon applies the rules LATER ('Daemon rules updated' up to 0.36 s after).
   * Opt-in: a load then leaves `loaded` as it was until fapolicydApplyPending(), which reads rules.d
   * as it is THEN (the daemon reads the files when it acts, not when it was signalled). A restart
   * stays synchronous (Type=notify) and supersedes a pending load (review of 37ec020fc4 #2).
   */
  fapolicydReadsLater = false;
  private fapolicydLoadPending = false;

  /** rules.d as the daemon reads it now. */
  private fapolicydRulesNow(): Map<string, string> {
    return new Map(
      [...this.entries].filter(([path, entry]) => entry.type === 'file' && dirname(path) === '/etc/fapolicyd/rules.d').map(([path, entry]) => [path, entry.body]),
    );
  }

  /** The daemon applies the load it was signalled for (fapolicydReadsLater): rules.d read now. */
  fapolicydApplyPending(): void {
    if (this.fapolicydLoadPending) this.fapolicydDaemon.loaded = this.fapolicydRulesNow();
    this.fapolicydLoadPending = false;
  }

  /** The daemon reads every rules.d file of this tree (a load, or a restart of a running daemon). */
  private fapolicydRead(call: string): ExecResult {
    const result = this.command(call);
    if (result.code === 0) {
      if (this.fapolicydReadsLater && call === 'fagenrules --load') this.fapolicydLoadPending = true;
      else {
        this.fapolicydDaemon.loaded = this.fapolicydRulesNow();
        this.fapolicydLoadPending = false; // a restart read everything: nothing left to apply
      }
    }
    return result;
  }

  /** ProvisionIo.fapolicydExec: `fagenrules --load` reads every rules.d file of this tree. */
  get fapolicydExec(): FapolicydExec {
    return {
      fapolicydActive: () => this.fapolicydDaemon.active,
      fapolicydRulesLoad: () => this.fapolicydRead('fagenrules --load'),
      // the same command, bounded (a fake daemon answers at once): logged as the same call
      fapolicydRulesLoadBounded: () => this.fapolicydRead('fagenrules --load'),
      fapolicydUpdate: () => this.command('fapolicyd-cli --update'),
      // try-restart: a stopped daemon stays stopped (and reads the rules when it starts).
      fapolicydRestart: () => (this.fapolicydDaemon.active ? this.fapolicydRead('systemctl try-restart fapolicyd') : this.command('systemctl try-restart fapolicyd')),
    };
  }

  /** state() as observeHost reports it for `layout` — with the fapolicyd observation on a fapolicyd layout. */
  stateFor(layout: AgentLayout): HostState {
    const base = { ...this.state(), v2Move: observeV2Move(v2MovePaths(layout), this.moveReader) };
    if (layout.fapolicyd === null) return base;
    const bunDir = dirname(layout.bunBin);
    const bunDirEntries =
      this.entries.get(bunDir)?.type === 'dir' ? [...this.entries.keys()].filter(path => path !== bunDir && dirname(path) === bunDir).map(path => path.slice(bunDir.length + 1)) : null;
    return { ...base, fapolicyd: { daemonActive: this.fapolicydDaemon.active, gid: this.fapolicydDaemon.gid, bunDirEntries } };
  }

  /** The HostState observeHost would report for this virtual host (trust walk from '/'). */
  state(): HostState {
    const paths = new Map<string, PathFacts>();
    const contents = new Map<string, string | null>();
    for (const [path, entry] of this.entries) {
      paths.set(path, {
        type: entry.type,
        uid: entry.uid,
        gid: entry.gid,
        mode: entry.mode,
        ...(entry.dev === undefined ? {} : { dev: entry.dev }),
        ...(entry.ino === undefined ? {} : { ino: entry.ino }),
        ...(entry.target === undefined ? {} : { target: entry.target }),
      });
      if (entry.type === 'file') contents.set(path, entry.body);
    }
    // agent_dir's tree as observeHost walks it: agent_dir first, links not entered, capped,
    // stopped at an unlistable directory. tests/provision_host_io.test.ts holds this walk EQUAL
    // to apply.ts walkAgentTree on the same real tree, so the copy cannot drift.
    const tree: string[] = [];
    let incomplete: string | null = null;
    const pending = this.entries.get(this.agentDir)?.type === 'dir' ? [this.agentDir] : [];
    if (pending.length > 0) tree.push(this.agentDir);
    while (pending.length > 0 && incomplete === null) {
      const dir = pending.shift() as string;
      if (this.unlistable.has(dir)) {
        incomplete = `'${dir}' could not be listed (EACCES)`;
        break;
      }
      const children = [...this.entries.keys()].filter(path => path !== dir && dirname(path) === dir).sort();
      for (const child of children) {
        if (tree.length >= this.agentTreeCap) {
          incomplete = `it holds more than ${this.agentTreeCap} entries`;
          break;
        }
        tree.push(child);
        if (this.entries.get(child)?.type === 'dir') pending.push(child);
      }
    }
    return {
      trustRoot: '/',
      appendOnly: new Set(this.appendOnlyPaths),
      paths,
      contents,
      users: new Map(this.users),
      groups: new Map(this.groups),
      units: new Map(this.units),
      accountGroups: new Map(this.accountGroups),
      agentTree: { paths: tree, incomplete },
      scratchInstances: listedScratchInstances(this.exec.scratchInstances(this.v2Unit).stdout, this.v2Unit),
      v2Move: observeV2Move(this.movePaths, this.moveReader),
    };
  }

  body(path: string): string | undefined {
    return this.entries.get(path)?.body;
  }
}

/* ── provision init ───────────────────────────────────────────────────────────────── */

export type FakeOs = 'debian' | 'el';

export interface FakeInitOptions {
  readonly os?: FakeOs;
  readonly selinux?: SelinuxMode;
}

/** A scripted lock holder (another process): holds `mode` on `path` until the fake clock reaches `untilMs`. */
export interface ScriptedHolder {
  readonly path: string;
  readonly mode: LockMode;
  readonly pid: number;
  /** Released when now() ≥ untilMs; Infinity = never. */
  readonly untilMs: number;
}

/**
 * A fake LockIo on a fake clock (sleepSync advances it): lock files and directories live in
 * its own little tree, other processes are scripted holders, this process's own descriptors
 * conflict with each other like flock(2) descriptors do.
 */
export class FakeLockIo implements LockIo {
  clock = 1_760_000_000_000;
  readonly pid = 4242;
  readonly files = new Map<string, DirFacts & { gid: number }>();
  readonly holders: ScriptedHolder[] = [];
  readonly records = new Map<string, string>();
  readonly calls: string[] = [];
  private readonly fds = new Map<number, { path: string; held: LockMode | null }>();
  private nextFd = 10;

  /** `tree`: the host's own lstat, consulted for paths this door did not create itself. */
  constructor(private readonly tree: (path: string) => DirFacts | null = () => null) {}

  private live(): ScriptedHolder[] {
    return this.holders.filter(holder => this.clock < holder.untilMs);
  }

  openLockFile(path: string, spec: LockFileSpec): number {
    this.calls.push(`open ${path}`);
    const found = this.files.get(path);
    if (found === undefined) {
      if (!spec.create) throw new Error(`ENOENT: ${path}`);
      this.files.set(path, { type: 'file', uid: spec.uid, gid: spec.gid ?? 0, mode: spec.mode });
    } else if (found.type !== 'file') {
      throw new Error(`ELOOP: '${path}' is a ${found.type}`);
    }
    const fd = this.nextFd++;
    this.fds.set(fd, { path, held: null });
    return fd;
  }

  tryFlock(fd: number, mode: LockMode): boolean {
    const own = this.fds.get(fd);
    if (own === undefined) throw new Error(`EBADF: ${fd}`);
    const conflicts = (other: LockMode) => mode === 'ex' || other === 'ex';
    if (this.live().some(holder => holder.path === own.path && conflicts(holder.mode))) return false;
    for (const [otherFd, other] of this.fds) {
      if (otherFd !== fd && other.path === own.path && other.held !== null && conflicts(other.held)) return false;
    }
    own.held = mode;
    return true;
  }

  unlock(fd: number): void {
    this.calls.push(`unlock ${this.fds.get(fd)?.path ?? fd}`);
    this.fds.delete(fd);
  }

  readOwner(path: string): string | null {
    return this.records.get(path) ?? null;
  }

  writeOwner(path: string, record: string): void {
    this.records.set(path, record);
  }

  holderFromProcLocks(path: string): number[] | null {
    const pids = new Set(this.live().filter(holder => holder.path === path).map(holder => holder.pid));
    for (const own of this.fds.values()) if (own.path === path && own.held !== null) pids.add(this.pid);
    return [...pids].sort((a, b) => a - b);
  }

  /** A held lock of this process on `path` (what a test asserts after run). */
  heldBySelf(path: string): LockMode | null {
    for (const own of this.fds.values()) if (own.path === path && own.held !== null) return own.held;
    return null;
  }

  lstat(path: string): DirFacts | null {
    return this.files.get(path) ?? this.tree(path);
  }

  mkdir(path: string, mode: number, uid: number, gid: number): void {
    this.calls.push(`mkdir ${path}`);
    this.files.set(path, { type: 'dir', uid, gid, mode });
  }

  now(): number {
    return this.clock;
  }

  sleepSync(ms: number): void {
    this.clock += ms;
  }

  async sleep(ms: number): Promise<void> {
    this.clock += ms;
  }
}

/** A site declaration with the home layout (decision B) — the init gates' default world. */
export function siteHomeDeclaration(overrides: Partial<HostDeclaration> = {}): HostDeclaration {
  return {
    instance: 'test',
    listen: { kind: 'unix' },
    agent_user: 'test_agent',
    engine_group: 'dedalo',
    agent_dir: '/home/example.org/host_agent',
    web: { server: 'apache', unit: 'apache2' },
    site: { domain: 'example.org', fpm: { flavor: 'debian', version: '8.4' } },
    v1: { user: 'test_v1' },
    state_root: '/home/example.org/dedalo',
    media: { mode: 'shared', root: '/mnt/dedalo_media' },
    php_bin: '/usr/bin/php8.4',
    bun_bin: '/home/example.org/.bun/bin/bun',
    v2: {
      unit: 'dedalo-publication-api-v2-test',
      user: 'test_v2',
      group: 'test_v2',
      health_url: 'http://localhost/health',
    },
    ...overrides,
  };
}

/** The same instance on the `system` layout (the alternative of decision B). */
export function siteSystemDeclaration(overrides: Partial<HostDeclaration> = {}): HostDeclaration {
  return siteHomeDeclaration({
    agent_dir: '/opt/dedalo_publication_host/host_agent',
    state_root: '/srv/dedalo_publication_host/test',
    bun_bin: '/opt/dedalo_publication_host/bun/bin/bun',
    ...overrides,
  });
}

export class FakeInitHost extends FakeHost implements InitIo {
  declare readonly exec: ProvisionExec & InitExec;
  readonly os: FakeOs;
  readonly layout: AgentLayout;
  arch = 'x86_64';
  kernelRelease = '6.1.0-25-amd64';
  fapolicydActive = false;
  polkit: number | null = 126;
  /** accessAs: `<user>:<path>` pairs an ACL grants (what the permission bits do not show). */
  aclGrants = new Set<string>();
  accessCalls: AccessRequest[] = [];
  /** Every request HANDED to the door, recorded before its argv check (a refused one included). */
  accessAttempts: AccessRequest[] = [];
  readonly mounts: MountRow[] = [
    { mountPoint: '/', fsType: 'ext4', readOnly: false, noexec: false, seclabel: false, context: null },
  ];
  /** `systemctl show <unit>` properties per bare unit name. */
  /**
   * `mariadb`: a server that runs, on a socket file discovery does not look at (no file of
   * MARIADB_SOCKET_CANDIDATES is planted) — so the MariaDB questions are asked, as these hosts always
   * were. A gate of the missing-MariaDB prerequisite (compare host.mariadb) deletes this entry.
   */
  /** Every `SHOW GRANTS` answers this (e.g. ERROR 2002: MariaDB stopped) whatever the model holds; null = the model / grantsResult. */
  grantsOverride: { code: number; stdout: string; stderr: string } | null = null;
  readonly unitProps = new Map<string, Record<string, string>>([['mariadb', { LoadState: 'loaded', ActiveState: 'active' }]]);
  readonly candidateUnits: string[] = [];
  /** Candidate units listed `loaded inactive dead` (a stopped unit systemd keeps loaded); every other one is listed running. */
  readonly listedInactive = new Set<string>();
  readonly shells = new Map<string, string>();
  /** Debian: enabled Apache modules (a2enmod/a2dismod mutate it). */
  readonly apacheMods = new Set<string>(['ssl', 'alias', 'proxy', 'proxy_http', 'headers']);
  /** `bun --version` per binary path (absent = the binary prints nothing and exits 1). */
  readonly bunVersions = new Map<string, string>();
  /** Units whose master dies on reload (systemctl reload exits 0, then the unit is inactive). */
  readonly reloadKills = new Set<string>();
  /** Units whose restart does not bring them up. */
  readonly restartFails = new Set<string>();
  /** Scripted outputs of the discovery commands, keyed by command name. */
  readonly outputs = new Map<string, ExecResult>();
  /** /proc files readProcFile may serve (the allowlist still applies). */
  readonly procFiles = new Map<string, string>();
  readonly pairCalls: PairInvocation[] = [];
  /**
   * The web server as the public probe sees it: URL path → curl's write-out line
   * (`<status>\t<content type>\t<redirect>`), or a whole result (an exit code). A path not listed
   * answers `probeDefault`.
   */
  readonly probeAnswers = new Map<string, string | ExecResult>();
  /** Leftover MariaDB option directories a killed earlier run left (sweepMariadbOptionDirs removes them all); and how often it ran. */
  staleOptionDirs: string[] = [];
  optionSweeps = 0;
  probeDefault: string | ExecResult = { code: 7, stdout: '000\t\t', stderr: 'curl: (7) Failed to connect' };
  readonly probeCalls: PublicProbeRequest[] = [];
  /** What `SHOW GRANTS` answers for the account the door connects as. */
  grantsResult: ExecResult = { code: 1, stdout: '', stderr: "ERROR 1045 (28000): Access denied for user 'x'@'localhost' (using password: YES)" };
  readonly grantsCalls: GrantsRequest[] = [];
  /**
   * What `SHOW DATABASES` answers for that account (default: the database the init gates name,
   * `web_db`, is there), and for the administrator through the socket (default: refused, as on a
   * MariaDB whose root has a password).
   */
  databasesResult: ExecResult = { code: 0, stdout: 'information_schema\nweb_db\n', stderr: '' };
  adminDatabasesResult: ExecResult = { code: 1, stdout: '', stderr: "ERROR 1698 (28000): Access denied for user 'root'@'localhost'" };
  readonly adminDatabasesCalls: string[] = [];
  /**
   * A MARIADB WHOSE ADMINISTRATOR INIT IS (root through the socket file, no password): its
   * databases and its accounts at 'localhost'. null (the default) = init is not let in:
   * `adminDatabasesResult` answers, and the account doors answer `grantsResult` / `databasesResult`.
   * With a model, EVERY MariaDB door answers from it, and mariadbAdminProvision changes it by
   * reading the statements the real door would send (src/exec.ts adminProvisionStatements).
   */
  mariadbModel: { readonly databases: Set<string>; readonly accounts: Map<string, { password: string; readonly grants: Set<string>; readonly host?: string }> } | null = null;
  /** With a model: root is its administrator through the socket file. false = the accounts answer as the model says, but root is not let in. */
  rootLetIn = true;
  /** A password rule this MariaDB enforces (simple_password_check): a password it refuses is ERROR 1819. */
  passwordRule: RegExp | null = null;
  /** Every request the provisioning door was given, and every statement it would have sent on stdin. */
  readonly adminProvisionCalls: AdminProvisionRequest[] = [];
  readonly adminStatements: string[] = [];
  /** A refusal MariaDB answers the provisioning door with (null: it applies the statements). */
  adminProvisionRefusal: ExecResult | null = null;
  /** Supplementary members per group (`getent group`'s 4th field); usermod -aG adds to it. */
  readonly groupMembers = new Map<string, string[]>();
  /** The pid the next (re)start of a work unit gets; its /proc/<pid>/status is written from the account's groups then. */
  private nextPid = 4000;
  pairResult: ExecResult = OK;
  /** `--system` accounts get ids below 1000 (the fake hands them out from 900, like useradd -r). */
  private nextId = 900;

  constructor(layout: AgentLayout, options: FakeInitOptions = {}) {
    super(layout);
    this.layout = layout;
    this.os = options.os ?? 'debian';
    this.selinuxMode = options.selinux ?? (this.os === 'el' ? 'enforcing' : 'absent');
    if (this.os === 'debian') this.seedFile('/etc/debian_version', '13.1\n');
    else this.seedFile('/etc/redhat-release', 'Rocky Linux release 9.4 (Blue Onyx)\n');
    this.seedFile(this.os === 'debian' ? '/usr/sbin/nologin' : '/sbin/nologin', '', 0o755);
    this.seedDir('/home');
    for (const unit of [layout.web.unit]) this.units.set(unit, { enabled: true, active: true });
  }

  /**
   * A work unit's main process starts NOW: a new pid whose /proc/<pid>/status carries the groups
   * its account has in the databases at this moment (as initgroups would) — so a process started
   * before a `usermod -aG` does not have the new group until the unit is restarted.
   */
  startWorkProcess(unitName: string): void {
    const props = this.unitProps.get(unitName) ?? {};
    const held = this.accountGroups.get(props.User ?? '') ?? { primary: 0, all: [] };
    const pid = this.nextPid++;
    this.unitProps.set(unitName, { ...props, MainPID: String(pid) });
    this.procFiles.set(`/proc/${pid}/status`, `Name:\tbun\nUid:\t1500\t1500\t1500\t1500\nGid:\t${held.primary}\t${held.primary}\t${held.primary}\t${held.primary}\nGroups:\t${held.all.join(' ')} \n`);
  }

  /**
   * A work system NO unit runs, started NOW by `user` (uid) from `checkout`: a new pid in /proc,
   * its status naming the account and `bun`, its cwd the checkout, and the groups the account has
   * in the databases at this moment (as a new login's initgroups would). Returns the pid.
   */
  startDraftProcess(user: string, uid: number, checkout: string, name = 'bun'): number {
    const held = this.accountGroups.get(user) ?? { primary: 0, all: [] };
    const pid = this.nextPid++;
    if (!this.entries.has('/proc')) this.seedDir('/proc');
    this.seedDir(`/proc/${pid}`);
    this.seedLink(`/proc/${pid}/cwd`, checkout, checkout);
    this.procFiles.set(`/proc/${pid}/status`, `Name:\t${name}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nGid:\t${held.primary}\t${held.primary}\t${held.primary}\t${held.primary}\nGroups:\t${held.all.join(' ')} \n`);
    return pid;
  }

  /** The process `pid` ends (its /proc entries go). */
  stopProcess(pid: number): void {
    for (const path of [...this.entries.keys()]) if (path === `/proc/${pid}` || path.startsWith(`/proc/${pid}/`)) this.entries.delete(path);
    this.procFiles.delete(`/proc/${pid}/status`);
  }

  /** `<bin> --version`: denied (127) while a running fapolicyd has not read a rule admitting it. */
  private bunVersionRun(bin: string): ExecResult {
    this.calls.push(`bun --version ${bin}`);
    if (this.fapolicydDeniesUnadmitted && this.fapolicydDaemon.active && !this.fapolicydAdmits(bin)) {
      return { code: 127, stdout: '', stderr: `${bin}: error while loading shared libraries: libc.so.6: cannot open shared object file: Operation not permitted` };
    }
    const version = this.entries.get(bin)?.type === 'file' ? this.bunVersions.get(bin) : undefined;
    return version === undefined ? { code: 1, stdout: '', stderr: 'no bun' } : { code: 0, stdout: `${version}\n`, stderr: '' };
  }

  protected override realDoors(): object {
    // accessAs asks the real door's judgement itself, after it recorded the attempt.
    return { ...super.realDoors(), ...initExec(NOTHING_RUNS, this.doorProbe), accessAs: () => {} };
  }

  protected override buildExec(): ProvisionExec & InitExec {
    const base = super.buildExec();
    const scripted = (name: string): ExecResult => {
      this.calls.push(name);
      if (this.failOn === name) return { code: 1, stdout: '', stderr: `${name}: simulated failure` };
      return this.outputs.get(name) ?? OK;
    };
    const passwdLine = (name: string, uid: number) =>
      `${name}:x:${uid}:${this.accountGroups.get(name)?.primary ?? uid}::/nonexistent:${this.shells.get(name) ?? '/usr/sbin/nologin'}`;
    const groupLine = (name: string, gid: number) => `${name}:x:${gid}:${(this.groupMembers.get(name) ?? []).join(',')}`;
    const debianOnly = (what: string) => {
      if (this.entries.get('/etc/debian_version')?.type !== 'file') throw new Error(`exec: ${what} exists only on the Debian family`);
    };
    const created = (kind: 'group' | 'user', name: string): ExecResult => {
      const result = this.command(`${kind === 'group' ? 'groupadd' : 'useradd'} ${name}`);
      if (result.code !== 0) return result;
      if ((kind === 'group' ? this.groups : this.users).has(name)) return { code: 9, stdout: '', stderr: `${name} already exists` };
      return result;
    };
    return {
      ...base,
      restartUnit: unitName => {
        const result = this.command(`restart ${unitName}`);
        if (result.code === 0) this.units.set(unitName, { ...this.unit(unitName), active: !this.restartFails.has(unitName) });
        return result;
      },
      reloadUnit: unitName => {
        const result = this.command(`reload ${unitName}`);
        if (result.code === 0 && (this.reloadKills.has(unitName) || !this.fpmBinds(unitName))) this.units.set(unitName, { ...this.unit(unitName), active: false });
        return result;
      },
      unameMachine: () => this.command('uname -m', `${this.arch}\n`),
      passwdDb: () => this.command('getent passwd', [...this.users].map(([n, id]) => `${passwdLine(n, id)}\n`).join('')),
      groupDb: () => this.command('getent group', [...this.groups].map(([n, id]) => `${groupLine(n, id)}\n`).join('')),
      passwdLookup: name => {
        this.calls.push(`getent passwd ${name}`);
        const id = this.users.get(name);
        return id === undefined ? { code: 2, stdout: '', stderr: '' } : { code: 0, stdout: `${passwdLine(name, id)}\n`, stderr: '' };
      },
      groupLookup: name => {
        this.calls.push(`getent group ${name}`);
        const id = this.groups.get(name);
        return id === undefined ? { code: 2, stdout: '', stderr: '' } : { code: 0, stdout: `${groupLine(name, id)}\n`, stderr: '' };
      },
      unitShow: unitName => {
        if (unitName === 'fapolicyd') return this.command('systemctl show fapolicyd', `ActiveState=${this.fapolicydActive ? 'active' : 'inactive'}\n`);
        const props = this.unitProps.get(unitName) ?? { LoadState: 'not-found' };
        return this.command(`systemctl show ${unitName}`, Object.entries(props).map(([k, v]) => `${k}=${v}\n`).join(''));
      },
      listCandidateUnits: () => this.command('systemctl list-units', this.candidateUnits.map(unit => `${unit} loaded ${this.listedInactive.has(unit) ? 'inactive dead' : 'active running'} ${unit}\n`).join('')),
      polkitVersion: () => {
        if (this.polkit === null) {
          this.calls.push('pkaction --version');
          return { code: 127, stdout: '', stderr: '' };
        }
        return this.command('pkaction --version', `pkaction version ${this.polkit < 121 ? `0.${this.polkit}` : this.polkit}\n`);
      },
      apacheVhosts: bin => scripted(`apache -S ${bin}`),
      apacheModules: bin => {
        const result = scripted(`apache -M ${bin}`);
        if (result !== OK) return result;
        return { code: 0, stdout: `Loaded Modules:\n${[...this.apacheMods].map(m => ` ${m}_module (shared)\n`).join('')}`, stderr: '' };
      },
      fpmDump: bin => scripted(`fpm -tt ${bin}`),
      phpVersion: bin => scripted(`php version ${bin}`),
      groupAdd: name => {
        const result = created('group', name);
        if (result.code === 0) this.groups.set(name, this.nextId++);
        return result;
      },
      userAddOwnGroup: (name, shell) => {
        const result = created('user', name);
        if (result.code !== 0) return result;
        // as useradd --user-group: the account's own group must be free
        if (this.groups.has(name)) return { code: 9, stdout: '', stderr: `useradd: group ${name} exists - if you want to add this user to that group, use -g.` };
        const id = this.nextId++;
        this.users.set(name, id);
        this.groups.set(name, id);
        this.accountGroups.set(name, { primary: id, all: [id] });
        this.shells.set(name, shell);
        return result;
      },
      userAddInGroup: (name, group, shell) => {
        const gid = this.groups.get(group);
        if (gid === undefined) return { code: 6, stdout: '', stderr: `useradd: group '${group}' does not exist` };
        const result = created('user', name);
        if (result.code !== 0) return result;
        this.users.set(name, this.nextId++);
        this.accountGroups.set(name, { primary: gid, all: [gid] });
        this.shells.set(name, shell);
        return result;
      },
      enableApacheModules: mods => {
        debianOnly('a2enmod');
        const result = this.command(`a2enmod ${mods.join(' ')}`);
        if (result.code === 0) for (const mod of mods) this.apacheMods.add(mod);
        return result;
      },
      disableApacheModules: mods => {
        debianOnly('a2dismod');
        const result = this.command(`a2dismod ${mods.join(' ')}`);
        if (result.code !== 0) return result;
        // Debian's script: one by one, each refused while an enabled module still needs it.
        const needed = (mod: string) => mod === 'proxy' && [...this.apacheMods].some(other => other.startsWith('proxy_'));
        const refused = mods.filter(mod => {
          if (needed(mod)) return true;
          this.apacheMods.delete(mod);
          return false;
        });
        return refused.length === 0 ? result : { code: 1, stdout: '', stderr: `ERROR: The following modules depend on ${refused[0]} and need to be disabled first` };
      },
      unzipBun: (zip, asset, dest) => this.command(`unzip ${zip} ${asset} ${dest}`),
      bunVersion: bin => this.bunVersionRun(bin),
      // the same run, bounded (a fake Bun answers at once): logged as the same call
      bunVersionProbe: bin => this.bunVersionRun(bin),
      pairAsEngine: invocation => {
        this.calls.push(`pair ${invocation.verb} ${invocation.name}${invocation.dryRun ? ' --dry-run' : ''}`);
        this.pairCalls.push(invocation);
        return this.pairResult;
      },
      setsebool: (name, value) => {
        if (name === 'httpd_graceful_shutdown') throw new Error('exec: httpd_graceful_shutdown is read, never written');
        const result = this.command(`setsebool -P ${name} ${value ? 'on' : 'off'}`);
        if (result.code === 0) this.booleans.set(name, value);
        return result;
      },
      webVersion: bin => scripted(`web -v ${bin}`),
      engineGroupCreate: name => {
        const result = created('group', name);
        if (result.code === 0) this.groups.set(name, this.nextId++);
        return result;
      },
      engineGroupJoin: (group, user) => {
        const result = this.command(`usermod -aG ${group} ${user}`);
        if (result.code !== 0) return result;
        const gid = this.groups.get(group);
        if (gid === undefined || !this.users.has(user)) return { code: 6, stdout: '', stderr: `usermod: group '${group}' or user '${user}' does not exist` };
        this.groupMembers.set(group, [...new Set([...(this.groupMembers.get(group) ?? []), user])]);
        const held = this.accountGroups.get(user) ?? { primary: this.users.get(user) as number, all: [this.users.get(user) as number] };
        this.accountGroups.set(user, { primary: held.primary, all: [...new Set([...held.all, gid])] });
        return result;
      },
      restartWorkUnit: unitName => {
        const result = this.command(`restart ${unitName}`);
        if (result.code !== 0) return result;
        this.units.set(unitName, { ...this.unit(unitName), active: !this.restartFails.has(unitName) });
        this.startWorkProcess(unitName);
        return result;
      },
      publicProbe: request => {
        // Never the request's `insecure` flag alone in `calls`: the argv gate reads probeCalls.
        this.calls.push(`probe ${request.path}`);
        this.probeCalls.push(request);
        const answer = this.probeAnswers.get(request.path) ?? this.probeDefault;
        return typeof answer === 'string' ? { code: 0, stdout: answer, stderr: '' } : answer;
      },
      sweepMariadbOptionDirs: () => {
        this.optionSweeps += 1;
        return this.staleOptionDirs.splice(0);
      },
      mariadbShowGrants: request => {
        // The password is in grantsCalls only (a gate asserts it is nowhere else).
        this.calls.push(`show grants ${request.user}`);
        this.grantsCalls.push(request);
        if (this.grantsOverride !== null) return this.grantsOverride;
        if (this.mariadbModel === null) return this.grantsResult;
        const account = this.modelAccount(request);
        if (account === null) return { code: 1, stdout: '', stderr: "ERROR 1045 (28000): Access denied for user 'x'@'localhost' (using password: YES)" };
        const at = `\`${request.user}\`@\`${account.host ?? 'localhost'}\``;
        const lines = [`GRANT USAGE ON *.* TO ${at} IDENTIFIED BY PASSWORD '*0000'`, ...[...account.grants].map(name => `GRANT SELECT ON \`${name.replace(/_/g, '\\\\_')}\`.* TO ${at}`)];
        return { code: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
      },
      mariadbShowDatabases: request => {
        this.calls.push(`show databases ${request.user}`);
        if (this.mariadbModel === null) return this.databasesResult;
        const account = this.modelAccount(request);
        if (account === null) return { code: 1, stdout: '', stderr: 'ERROR 1045 (28000): Access denied' };
        const seen = [...account.grants].filter(name => this.mariadbModel?.databases.has(name));
        return { code: 0, stdout: `${['information_schema', ...seen].join('\n')}\n`, stderr: '' };
      },
      mariadbAdminGrants: socket => {
        this.calls.push(`admin grants ${socket}`);
        if (this.mariadbModel === null || !this.rootLetIn) return this.adminDatabasesResult;
        return { code: 0, stdout: "GRANT ALL PRIVILEGES ON *.* TO `root`@`localhost` IDENTIFIED VIA mysql_native_password USING 'invalid' OR unix_socket WITH GRANT OPTION\nGRANT PROXY ON ''@'%' TO 'root'@'localhost' WITH GRANT OPTION\n", stderr: '' };
      },
      mariadbAdminAccounts: socket => {
        this.calls.push(`admin accounts ${socket}`);
        if (this.mariadbModel === null || !this.rootLetIn) return this.adminDatabasesResult;
        // `SELECT User, Host`, as the client's batch mode prints it: one row a line, tab-separated — every host part.
        const rows = [...this.mariadbModel.accounts].map(([user, account]) => `${user}\t${account.host ?? 'localhost'}`);
        return { code: 0, stdout: `${['mariadb.sys\tlocalhost', 'root\tlocalhost', ...rows].join('\n')}\n`, stderr: '' };
      },
      mariadbAdminProvision: request => {
        // The real door's own judgement and its own statements (it throws on a value outside its grammar).
        const statements = adminProvisionStatements(request);
        // Never the request's password in `calls`: the gates read adminProvisionCalls / adminStatements.
        this.calls.push(`admin provision ${request.account} ${request.user} ${request.databases.join(',')}`);
        this.adminProvisionCalls.push(request);
        this.adminStatements.push(...statements);
        if (this.adminProvisionRefusal !== null) return this.adminProvisionRefusal;
        if (this.mariadbModel === null || !this.rootLetIn) return { code: 1, stdout: '', stderr: 'ERROR 1698' };
        // As the client does: it stops at the first statement MariaDB refuses, and says its number and line.
        for (const [index, statement] of statements.entries()) {
          const refused = this.applyStatement(statement);
          if (refused !== null) return { code: 1, stdout: '', stderr: `ERROR ${refused} at line ${index + 1}` };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
      accessAs: request => {
        this.accessAttempts.push(request);
        // The real door judges every value before it spawns, and THROWS (exec.ts accessAsArgv): so does this one.
        accessAsArgv(request);
        this.calls.push(`access as ${request.user} ${request.need} ${request.path}`);
        this.accessCalls.push(request);
        // The kernel's answer: the permission bits for that identity (owner, else group, else
        // others), or an access list naming it (what the bits do not show).
        return { code: this.aclGrants.has(`${request.user}:${request.path}`) || this.bitsAllow(request) ? 0 : 1, stdout: '', stderr: '' };
      },
      mariadbAdminDatabases: socket => {
        this.calls.push(`admin databases ${socket}`);
        this.adminDatabasesCalls.push(socket);
        if (this.mariadbModel === null || !this.rootLetIn) return this.adminDatabasesResult;
        return { code: 0, stdout: `${['information_schema', 'mysql', ...this.mariadbModel.databases].join('\n')}\n`, stderr: '' };
      },
    };
  }

  /** `provision uninstall`'s doors: systemd's and shadow-utils' effects, userdel taking the account's own group with it. */
  readonly uninstallExec: UninstallExec = this.refusingWhatTheDoorRefuses<UninstallExec>({
    stopAndDisable: unitName => {
      const result = this.command(`stop+disable ${unitName}`);
      if (result.code === 0) this.units.set(unitName, { ...this.unit(unitName), active: false, enabled: false });
      return result;
    },
    userRemove: name => {
      const result = this.command(`userdel ${name}`);
      if (result.code !== 0) return result;
      this.users.delete(name);
      this.accountGroups.delete(name);
      this.groups.delete(name);
      return result;
    },
    groupRemove: name => {
      const result = this.command(`groupdel ${name}`);
      if (result.code !== 0) return result;
      // As groupdel: a group that is not there (userdel took it) is an error.
      return this.groups.delete(name) ? result : { code: 6, stdout: '', stderr: `groupdel: group '${name}' does not exist` };
    },
  }, uninstallExec(NOTHING_RUNS));

  /** What the permission bits give an accessAs identity on its directory (POSIX: the first class that matches decides). */
  private bitsAllow(request: AccessRequest): boolean {
    const entry = this.entries.get(request.path);
    if (entry === undefined) return false;
    const uid = this.users.get(request.user);
    const gids = [request.group, ...request.groups].flatMap(name => this.groups.get(name) ?? []);
    const shift = uid !== undefined && entry.uid === uid ? 6 : gids.includes(entry.gid) ? 3 : 0;
    const wanted = request.need === 'list' ? 0o5 : 0o1;
    return ((entry.mode >> shift) & wanted) === wanted;
  }

  /** The model's account a request connects as, when its password is the account's; else null (MariaDB's 1045). */
  private modelAccount(request: GrantsRequest): { password: string; readonly grants: Set<string>; readonly host?: string } | null {
    const account = this.mariadbModel?.accounts.get(request.user);
    return account === undefined || account.password !== request.password ? null : account;
  }

  /** The model's row for `user`@`host`, or undefined (MariaDB keeps the same name at two host parts apart). */
  private modelRow(user: string, host: string): { password: string; readonly grants: Set<string>; readonly host?: string } | undefined {
    const account = this.mariadbModel?.accounts.get(user);
    return account !== undefined && (account.host ?? 'localhost') === host ? account : undefined;
  }

  /**
   * One statement of the provisioning door, applied to the model as MariaDB would: the four shapes
   * the door sends and no other (a statement of another shape is a gate failure, thrown). Returns
   * MariaDB's error number when it refuses the statement, else null.
   */
  private applyStatement(statement: string): number | null {
    const model = this.mariadbModel;
    if (model === null) return null;
    const create = /^CREATE DATABASE IF NOT EXISTS `([^`]+)` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;$/.exec(statement);
    if (create !== null) {
      model.databases.add(create[1] as string);
      return null;
    }
    const user = /^CREATE USER IF NOT EXISTS '([^']+)'@'([^']+)' IDENTIFIED BY '([^']+)';$/.exec(statement);
    if (user !== null) {
      // IF NOT EXISTS: an account that exists keeps its password. A new row beside the same name at another host part is a gate failure.
      if (this.modelRow(user[1] as string, user[2] as string) !== undefined) return null;
      if (model.accounts.has(user[1] as string)) throw new Error('fake MariaDB: a second row for an account that exists at another host part (it would shadow it)');
      if (this.passwordRule !== null && !this.passwordRule.test(user[3] as string)) return 1819;
      model.accounts.set(user[1] as string, { password: user[3] as string, grants: new Set(), host: user[2] as string });
      return null;
    }
    const alter = /^ALTER USER '([^']+)'@'([^']+)' IDENTIFIED BY '([^']+)';$/.exec(statement);
    if (alter !== null) {
      const account = this.modelRow(alter[1] as string, alter[2] as string);
      if (account === undefined) return 1396;
      if (this.passwordRule !== null && !this.passwordRule.test(alter[3] as string)) return 1819;
      account.password = alter[3] as string;
      return null;
    }
    const grant = /^GRANT SELECT ON `([^`]+)`\.\* TO '([^']+)'@'([^']+)';$/.exec(statement);
    if (grant !== null) {
      const account = this.modelRow(grant[2] as string, grant[3] as string);
      if (account === undefined) return 1133;
      account.grants.add((grant[1] as string).replace(/\\_/g, '_'));
      return null;
    }
    throw new Error(`fake MariaDB: a statement of a shape the door must never send (${statement.split(' ').slice(0, 2).join(' ')} …)`);
  }

  /* ── facts the act/observe passes read ── */

  lstat(path: string): PathFacts | null {
    const entry = this.entries.get(path);
    return entry === undefined ? null : { type: entry.type, uid: entry.uid, gid: entry.gid, mode: entry.mode };
  }

  realpath(path: string): string | null {
    const entry = this.entries.get(path);
    if (entry === undefined) return null;
    if (entry.type === 'symlink') return entry.target ?? null;
    return path;
  }

  /** Longest-prefix mount: the filesystem type holding `path`. */
  fsTypeOf(path: string): string | null {
    const rows = [...this.mounts].filter(m => path === m.mountPoint || path.startsWith(m.mountPoint === '/' ? '/' : `${m.mountPoint}/`));
    rows.sort((a, b) => b.mountPoint.length - a.mountPoint.length);
    return rows[0]?.fsType ?? null;
  }

  /** A sibling declaration in configBase (home or system layout). */
  addSibling(declaration: HostDeclaration): string {
    const path = join(this.layout.configBase, `${declaration.instance}.json`);
    this.seedFile(path, canonicalDeclaration(declaration));
    return path;
  }

  /** A symlink entry (its stored text and, when it resolves, its resolved path). */
  seedLink(path: string, link: string, target?: string): void {
    this.seedDir(dirname(path));
    this.entries.set(path, { type: 'symlink', uid: 0, gid: 0, mode: 0o777, body: '', link, ...(target ? { target } : {}) });
  }

  /* ── InitIo ── */

  private children(path: string): string[] {
    return [...this.entries.keys()].filter(p => p === path || p.startsWith(`${path}/`));
  }

  writeBytesAtomic(path: string, bytes: Uint8Array, mode: number, uid: number, gid: number, pin?: PinExpectation): void {
    if (pin !== undefined && this.pinnedRead(path)) {
      this.throughPin(() => this.writeBytesAtomicHere(path, bytes, mode, uid, gid, pin));
      return;
    }
    this.writeBytesAtomicHere(path, bytes, mode, uid, gid, pin);
  }

  private writeBytesAtomicHere(path: string, bytes: Uint8Array, mode: number, uid: number, gid: number, pin?: PinExpectation): void {
    if (pin !== undefined) this.pins.set(`writeBytesAtomic ${path}`, pin);
    this.calls.push(`writeBytesAtomic ${path}`);
    if (this.failOn === `writeBytesAtomic ${path}`) throw new Error(`EIO: simulated failure writing ${path}`);
    if (!this.parentIsDir(path)) throw new Error(`ENOENT: no parent for ${path}`);
    if (this.entries.get(path)?.type === 'dir') throw new Error(`EISDIR: ${path}`);
    const fresh = !this.entries.has(path);
    this.entries.set(path, { type: 'file', uid, gid, mode, body: Buffer.from(bytes).toString('utf8'), bytes: new Uint8Array(bytes) });
    if (fresh) this.inheritLabel(path);
  }

  writeTempNamed(dir: string, name: string, bytes: Uint8Array, mode: number): string {
    const path = join(dir, name);
    this.calls.push(`writeTempNamed ${path}`);
    if (name.includes('/')) throw new Error(`init io: refusing temp name '${name}'`);
    if (this.entries.get(dir)?.type !== 'dir') throw new Error(`ENOENT: ${dir}`);
    if (this.entries.has(path)) throw new Error(`EEXIST: ${path}`);
    this.entries.set(path, { type: 'file', uid: 0, gid: 0, mode, body: Buffer.from(bytes).toString('utf8'), bytes: new Uint8Array(bytes) });
    return path;
  }

  removeInitTemp(path: string): void {
    this.calls.push(`removeInitTemp ${path}`);
    if (!path.endsWith(INIT_TEMP_SUFFIX)) throw new Error(`init io: refusing to remove '${path}' — not an init temp file`);
    this.entries.delete(path);
  }

  /**
   * The real door's RCY-102 judgement (host_io.ts refuseStranger): an entry of the tree that is not
   * root's, or a directory (the parent included) another account can write — refused WHOLE, first.
   * `leaf` (a non-directory removeTree unlinks): a root-owned STICKY parent is not judged — the
   * real door's one exemption (host_io.ts parentProblem; contrib/ at MODES.hostNginxContrib).
   */
  private strangerIn(verb: string, path: string, tree = true, leaf = false): void {
    const parent = this.entries.get(dirname(path));
    const exempt = leaf && parent !== undefined && parent.uid === 0 && (parent.mode & 0o1000) !== 0;
    const judged = [...(parent === undefined || exempt ? [] : [[dirname(path), parent] as const]), ...(tree ? this.children(path).map(child => [child, this.entries.get(child) as Entry] as const) : [])];
    const bad = judged.find(([, entry]) => entry.uid !== 0 || (entry.type === 'dir' && (entry.mode & 0o022) !== 0));
    if (bad !== undefined) throw new Error(`init io: refusing to ${verb} '${path}': '${bad[0]}' is not root's alone (uid ${bad[1].uid}, mode ${bad[1].mode.toString(8)})`);
  }

  removeTree(path: string, mustBeUnder: string): void {
    this.calls.push(`removeTree ${path}`);
    if (!path.startsWith(`${mustBeUnder}/`)) throw new Error(`init io: refusing to remove '${path}': it is not under '${mustBeUnder}'`);
    const entry = this.entries.get(path);
    if (entry === undefined) return;
    this.strangerIn('remove', path, true, entry.type !== 'dir');
    for (const child of this.children(path)) this.entries.delete(child);
  }

  renameDir(from: string, to: string): void {
    this.calls.push(`renameDir ${from} ${to}`);
    if (this.failOn === `renameDir ${from} ${to}`) throw new Error(`EIO: simulated rename failure`);
    if (this.entries.get(from)?.type !== 'dir') throw new Error(`init io: refusing to rename '${from}': not a real directory`);
    if (this.entries.has(to)) throw new Error(`init io: refusing to rename onto '${to}': it exists`);
    this.strangerIn('rename', from);
    this.strangerIn('rename onto', to, false);
    for (const child of this.children(from)) {
      const entry = this.entries.get(child) as Entry;
      this.entries.delete(child);
      this.entries.set(`${to}${child.slice(from.length)}`, entry);
    }
  }

  appendSync(path: string, text: string): void {
    this.calls.push(`appendSync ${path}`);
    if (!this.parentIsDir(path)) throw new Error(`ENOENT: no parent for ${path}`);
    const entry = this.entries.get(path);
    if (entry !== undefined && entry.type !== 'file') throw new Error(`ELOOP: ${path}`);
    if (entry === undefined) this.entries.set(path, { type: 'file', uid: 0, gid: 0, mode: 0o600, body: text });
    else entry.body += text;
  }

  /**
   * Every path whose CONTENT a read door was asked for (readOperatorFile, readRootFile, the tree
   * reader's readFile), found or not — what init's own runtime opens: the census of
   * tests/init_runtime_opens.test.ts (review febefad040 F2).
   */
  readonly opened = new Set<string>();

  readOperatorFile(path: string): OperatorFile {
    this.opened.add(path);
    const entry = this.entries.get(path);
    if (entry?.type !== 'file') throw new Error(`init io: refusing '${path}': not a regular file`);
    const bytes = entry.bytes ?? new TextEncoder().encode(entry.body);
    return { bytes: new Uint8Array(bytes), uid: entry.uid, gid: entry.gid, mode: entry.mode, sha: sha256(bytes) };
  }

  /** As the real door: the same file, its ancestry unjudged. */
  readFoundFile(path: string): FoundFile {
    return { ...this.readOperatorFile(path), links: 1 };
  }

  /**
   * As the real door (host_io.ts): every ancestor but the parent root's and closed to others; ONE
   * exception, an untrusted grandparent, read only through the pin the caller states for the parent.
   */
  readRootFile(path: string, pin?: PinExpectation): string | null {
    const read = this.readRootFileOrWhy(path, pin);
    return 'text' in read ? read.text : null;
  }

  /** As the real door: the text, `absent`, or WHY it was refused (the door's own words). */
  readRootFileOrWhy(path: string, pin?: PinExpectation): { readonly text: string } | { readonly absent: true } | { readonly why: string } {
    this.opened.add(path);
    try {
      if (this.untrustedRead(path, pin)) throw new Error(`init io: refusing '${path}': its grandparent is not root's, and no pinned parent was stated`);
      if (this.readFails.has(path)) throw new Error(`init io: refusing '${path}': cannot read it (EIO)`);
      const read = () => {
        const entry = this.entries.get(path);
        if (entry === undefined) return null;
        if (entry.type !== 'file') throw new Error(`init io: refusing '${path}': not a regular file`);
        // As the real door: a file over READ_CAP_BYTES is refused (host_io.ts readAll).
        if (Buffer.byteLength(entry.body) > READ_CAP_BYTES) throw new Error(`init io: refusing '${path}': larger than ${READ_CAP_BYTES} bytes`);
        return entry.body;
      };
      const text = pin !== undefined && this.pinnedRead(path) ? this.throughPin(read) : read();
      return text === null ? { absent: true } : { text };
    } catch (error) {
      if (!this.entries.has(path)) return { absent: true };
      return { why: (error as Error).message };
    }
  }

  /** The uid init runs as, beside root (host_io readStageFileAt's owner set: root or this). */
  selfUid = 0;

  /** host_io readStageFileAt, as the real door: the stage 0700 and the file 0600, each owned by root or selfUid; regular, bounded. */
  readStageFile(dir: string, name: string, capBytes: number): { readonly text: string } | { readonly absent: true } | { readonly why: string } {
    const owners = new Set([0, this.selfUid]);
    const path = `${dir}/${name}`;
    this.opened.add(path);
    const stage = this.entries.get(dir);
    if (stage?.type !== 'dir') return { why: `'${dir}' is not a real directory` };
    if (!owners.has(stage.uid) || stage.mode !== 0o700) return { why: `'${dir}' is not root's own 0700 stage (uid ${stage.uid}, mode ${stage.mode.toString(8)})` };
    const entry = this.entries.get(path);
    if (entry === undefined) return { absent: true };
    if (entry.type === 'symlink') return { why: `refusing '${path}': it is a symbolic link — root never follows a link it did not create` };
    if (entry.type !== 'file') return { why: `refusing '${path}': not a regular file` };
    if (!owners.has(entry.uid) || entry.mode !== 0o600) return { why: `'${path}' is not root's own 0600 file (uid ${entry.uid}, mode ${entry.mode.toString(8)})` };
    if (Buffer.byteLength(entry.body) > capBytes) return { why: `refusing '${path}': ${Buffer.byteLength(entry.body)} bytes is over the ${capBytes}-byte cap` };
    return { text: entry.body };
  }

  /** Does the real door read `path` through withPinnedDir (its grandparent untrusted)? */
  private pinnedRead(path: string): boolean {
    const grandparent = dirname(dirname(path));
    const entry = this.entries.get(grandparent);
    return entry !== undefined && (entry.type !== 'dir' || entry.uid !== 0 || (entry.mode & 0o022) !== 0);
  }

  /** InitIo.takeHandover: the mark removed from a stage cwd (handover.ts), as the real door does. */
  takeHandover(_say: (line: string) => void): string | null {
    this.calls.push('takeHandover');
    if (this.cwd === null || this.cwd.split('/').at(-1) !== STAGE_DIR_NAME) return null;
    return this.entries.delete(`${this.cwd}/${INIT_HANDOVER_NAME}`) ? this.cwd : null;
  }

  /** InitIo.markRuleKept: the verdict file in the stage (handover.ts writeRuleKept). */
  markRuleKept(dir: string, why: string, _say: (line: string) => void): void {
    this.calls.push(`markRuleKept ${dir}`);
    this.seedFile(`${dir}/${INIT_RULE_KEPT_NAME}`, `${why.replace(/\n/g, ' ')}\n`, 0o600);
  }

  /** process.chdir('/') (InitIo.leaveWorkingDirectory). */
  leaveWorkingDirectory(): void {
    if (this.cwd !== null) this.cwd = '/';
  }

  /** Paths whose read fails with an I/O error (EIO): the real read doors catch it and answer null. */
  readonly readFails = new Set<string>();

  /** Backward reads asked, with what each spent (bytes): a gate proves the budget held. */
  readonly backwardReads: Array<{ path: string; spent: number; ended: BackwardRead }> = [];

  /** As the real door (host_io.ts readLinesBackward, its own gate): newest line first, the budget in bytes, no whole-file cap. */
  readRootFileBackward(path: string, visit: (line: string) => boolean, budgetBytes: number, pin?: PinExpectation): BackwardRead | null {
    this.opened.add(path);
    if (this.untrustedRead(path, pin) || this.readFails.has(path)) return null;
    const entry = this.entries.get(path);
    if (entry?.type !== 'file') return null;
    const bytes = Buffer.from(entry.body);
    const fd = { bytes };
    let spent = 0;
    const ended = readLinesBackwardOver(fd.bytes, visit, budgetBytes, n => { spent = n; });
    this.backwardReads.push({ path, spent, ended });
    return ended;
  }

  /** The read the real door refuses (null): an ancestor above the parent untrusted, past the pinned exception. */
  private untrustedRead(path: string, pin: PinExpectation | undefined): boolean {
    const untrusted = (dir: string) => {
      const entry = this.entries.get(dir);
      return entry !== undefined && (entry.type !== 'dir' || entry.uid !== 0 || (entry.mode & 0o022) !== 0);
    };
    const parent = dirname(path);
    const above: string[] = [];
    for (let at = dirname(parent); at !== '/' && at !== '.'; at = dirname(at)) above.push(at);
    const [grandparent, ...higher] = above;
    if (higher.some(untrusted)) return true;
    if (grandparent === undefined || !untrusted(grandparent)) return false;
    return pin?.parent !== parent;
  }

  removeOperatorFile(path: string, expected: string): void {
    this.calls.push(`removeOperatorFile ${path}`);
    const entry = this.entries.get(path);
    if (entry?.type === 'symlink') throw new Error(`init io: refusing '${path}': it is a symbolic link — root never follows a link it did not create`);
    if (entry?.type !== 'file') throw new Error(`init io: refusing '${path}': cannot open it (ENOENT)`);
    const got = sha256(entry.bytes ?? entry.body);
    if (got !== expected) throw new Error(`init io: refusing to remove '${path}': its sha256 is ${got}, not the ${expected} confirmed — it is not the file you gave`);
    this.entries.delete(path);
  }

  readProcFile(path: string): string | null {
    if (!procPathAllowed(path)) throw new Error(`init io: refusing to read '${path}': not on the /proc allowlist`);
    if (path === '/proc/sys/kernel/osrelease') return `${this.kernelRelease}\n`;
    return this.procFiles.get(path) ?? null;
  }

  /* ── the tree doors (tree_copy.ts TreeReader/TreeWriter on the same virtual tree) ── */

  readonly treeReader = {
    lstat: (path: string) => this.lstat(path),
    readdir: (path: string) => {
      if (this.entries.get(path)?.type !== 'dir') throw new Error(`ENOTDIR: ${path}`);
      return [...this.entries.keys()].filter(p => p !== path && dirname(p) === path).map(p => p.slice(path.length + 1)).sort();
    },
    readlink: (path: string) => {
      const entry = this.entries.get(path);
      if (entry?.type !== 'symlink') throw new Error(`EINVAL: ${path}`);
      return entry.link ?? '';
    },
    realpath: (path: string) => this.realpath(path),
    readFile: (path: string) => {
      this.opened.add(path);
      const entry = this.entries.get(path);
      if (entry?.type !== 'file') throw new Error(`not a regular file: ${path}`);
      return new Uint8Array(entry.bytes ?? new TextEncoder().encode(entry.body));
    },
  };

  get treeWriter() {
    return {
      io: this as InitIo,
      symlink: (target: string, path: string) => {
        this.calls.push(`symlink ${path}`);
        const resolved = join(dirname(path), target);
        this.entries.set(path, { type: 'symlink', uid: 0, gid: 0, mode: 0o777, body: '', link: target, ...(this.entries.has(resolved) ? { target: resolved } : {}) });
      },
    };
  }
}
