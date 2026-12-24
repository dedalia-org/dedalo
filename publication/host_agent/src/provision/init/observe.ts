/**
 * THE TWO DISCOVERY PASSES of `provision init` (spec §3, B1). run.ts runs
 *   observeHostWide(draft) → completeDraft → parseDeclaration → observeDeclared(layout, facts) → compare.
 *
 *   - observeHostWide fills HostFacts: what the host IS, before any declaration exists — OS,
 *     kernel, panel, SELinux, mounts, systemd/polkit/sudo, CPU, NSS and accounts, the web
 *     server (vhosts for the draft's domain), the FPM installs, the listening ports, the work
 *     engine's units, fapolicyd.
 *   - observeDeclared fills DeclaredFacts: what the host says about ONE derived layout — its
 *     paths and their ancestry, the agent tree's digest, the pinned Bun, the siblings, the
 *     state root, the site home, pending relabels, the host-wide shared state, the API config
 *     metadata, the provisioner's own plan.
 *
 * THE LAWS:
 *   - RAW DUMPS NEVER LEAVE THIS FILE. `nginx -T`, `-S`, `-tt`, vhost files, pool files and
 *     php.conf are parsed here (parse/*) and only the derived fields go into the facts.
 *   - NO CREDENTIAL IN FACTS. The token, v2.env, the v1 config and sssd.conf are reduced to
 *     stat data or one boolean (sssdHasDomains); a work unit's Environment keeps only its
 *     `DEDALO_*` entries whose names are not secret-shaped (SECRET_LOOKING_KEY). A pool file's
 *     content is reduced to its section names.
 *   - LOUD, NEVER NARROWED. A command that must answer and does not, or a text a parser cannot
 *     read, throws naming it: half-observed facts would let compare call something "right".
 *   - Every command goes through the closed exec sets (ports.exec = provisionExec ∪ initExec);
 *     every read through the injected io/fs doors, so the FakeHost drives both passes.
 *
 * I/O: imports anything but src/config.ts (init/* never does).
 */
import { readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  contributionOf,
  isMapRefusal,
  MAP_BLOCKS,
  parseNginxMap,
  SEED_CONTRIBUTION,
} from '../../rules/directives';
import type { InitExec, ProvisionExec, RestoreconTarget } from '../exec_contract';
import { SELINUX_BOOLEANS } from '../exec_contract';
import { FAPOLICYD_RULES_DIR, FAPOLICYD_RULES_MARKER, FAPOLICYD_RULES_PREFIX } from '../fapolicyd_rules';
import { MAP_RENDERER_VERSION_FILE, parseRendererVersion } from '../host_map_renderer';
import type { AgentLayout, WebServer } from '../layout';
import {
  APACHE_DUMP_CANDIDATES,
  DEFAULT_PATHS,
  FAPOLICYD_CLI,
  FAPOLICYD_CONF,
  HOST_BASE,
  MODES,
  markerContent,
  NGINX_MAP_INCLUDE_NAME,
  PUBHOST_GROUP,
  pickConfigtestBinary,
  SECRET_LOOKING_KEY,
  V2_ENV_FILE_NAME,
} from '../layout';
import type { HostState, PathFacts } from '../plan';
import { ancestorsBelow, PlanRefused, plan, trustProblem } from '../plan';
import { FINGERPRINT_PENDING, renderFacts } from '../render/engine_fragment';
import { agentUnitGroups } from '../render/unit_agent';
import { parseDeclaration } from '../schema';
import type { SelinuxRuleFacts } from '../selinux';
import {
  DEFAULT_RULE_FACTS,
  HOME_TRAVERSE_TYPE,
  isHomeLayout,
  NO_EQUIVALENCES,
  restoreconTargets,
} from '../selinux';
import type { Sibling } from '../siblings';
import { anySiblingHomeBound } from '../siblings';
import { v2MovePaths } from '../v2_move';
import { webIncludePath, webReferenceInclude } from '../web_reference';
import type { ForeignMapFacts } from './compare';
import { MARIADB_INSTANCE_UNIT, MARIADB_SOCKET_CANDIDATES, MARIADB_TCP_PORT, MARIADB_UNIT_NAMES } from './constants';
import type { DraftApis } from './draft';
import { draftServesV1 } from './draft';
import { judgeAdmin } from './grants';
import { lstatFacts } from './host_io';
import { stripControls } from './item_rules';
import type { MediaAccess } from './media_access';
import { judgeMediaAccess } from './media_access';
import {
  nssFilesOnly,
  parseGroup,
  parseNsswitch,
  parsePasswd,
  parseStatusGroups,
  parseStatusIdentity,
  sssdHasDomains,
} from './parse/accounts';
import {
  expandApacheVariables,
  hasPhpModule,
  ifModuleActive,
  matchVhost,
  parseApacheEnvvars,
  parseApacheS,
  parseModules,
  parseModulesD,
  parsePhpConf,
  parseWebVersion,
  readVhostBlock,
} from './parse/apache';
import { parseCpu } from './parse/cpu';

/** Debian's Apache environment file, sourced by apache2ctl (parse/apache.ts parseApacheEnvvars). */
export const APACHE_ENVVARS = '/etc/apache2/envvars';

import { HOST_MAP_LIVE_NAME } from '../render/nginx_map_include';
import { parseFapolicydConf } from './parse/fapolicyd';
import type { FpmDumpPool } from './parse/fpm';
import {
  fpmFlavors,
  isPhpCliPath,
  minorOf,
  POOL_PATH_KEYS,
  parseFpmTT,
  parsePhpVersion,
  parsePoolSections,
} from './parse/fpm';
import { parseLogrotatePatterns } from './parse/logrotate';
import { isNetworkFs, mountOf, parseMountinfo } from './parse/mounts';
import { parseProcNetTcp } from './parse/net';
import type { DumpedFile, IncludeSite } from './parse/nginx';
import {
  confDIncludedInHttp,
  expandIncludes,
  findMapDefinitions,
  findServers,
  includeSites,
  mapConfigHash,
  matchServerNames,
  nginxRunUser,
  splitNginxT,
} from './parse/nginx';
import { detectPanel, kernelFacts, osFamily, osSupportFor, parseOsRelease } from './parse/os';
import { POLKIT_DBUS_SERVICE, parsePolkitVersion, polkitState } from './parse/polkit';
import {
  parseGetenforce,
  parseGetsebool,
  parseRestoreconDryRun,
  parseSelinuxConfig,
  parseSelinuxContext,
  parseSemanageFcontextLocal,
  parseSemanagePorts,
  parseStatContext,
  readEquivalences,
  singlePorts,
  tcpPortTypes,
} from './parse/selinux';
import { policyIncludesDir, SUDO_BIN, sudoFlavor, sudoPolicyFile } from './parse/sudoers';
import type { ListedUnit } from './parse/systemd';
import {
  parseEnvironmentProp,
  parseExecStart,
  parseSystemdVersion,
  parseUnitList,
  parseUnitShow,
  unitSandbox,
} from './parse/systemd';
import type { TreeReader } from './tree_copy';
import { newPathOf, prevPathOf, treeDigest } from './tree_copy';
import type {
  AncestorProblem,
  DeclaredFacts,
  ExecResult,
  FpmInstall,
  GroupRow,
  HostFacts,
  InitIo,
  InstallerMap,
  MapDef,
  MariadbAdmin,OsFamily,
  OtherSite,
  PasswdRow,
  SecretFileMeta,
  UnitSandbox,
  Vhost,WorkBackend, 
  WorkProcess,
  WorkUnit
} from './types';
import { DRAFT_WORK_UNIT } from './types';
import { operatorFileText } from './web_edit';
import { configtestLines, handMapLines, hostMapSeedFiles } from './web_txn';

/* ── the doors ───────────────────────────────────────────────────────────────────── */

/**
 * The directory reads discovery needs beyond InitIo (which has no lstat/readdir/realpath):
 * production hostObserveFs(), the FakeHost its own.
 */
export interface ObserveFs {
  /** lstat facts, never following a link; null when absent. */
  lstat(path: string): PathFacts | null;
  /** The entry names of a directory, sorted; null when absent or unreadable. */
  readDir(path: string): string[] | null;
  /** realpath, or null when it does not resolve. */
  realpath(path: string): string | null;
}

export interface ObservePorts {
  readonly io: Pick<InitIo, 'readRootFile' | 'readProcFile' | 'readOperatorFile' | 'readFoundFile'>;
  readonly exec: ProvisionExec & InitExec;
  readonly fs: ObserveFs;
}

/** Pass 2 adds the provisioner's own host reader and the tree reader treeDigest walks with. */
export interface DeclaredPorts extends ObservePorts {
  /**
   * apply.ts observeHost(layout, exec, {siblings}) in production. RCZ-197: WITH the sibling
   * declarations, as cli.ts plans — without them plan() skips identities.json, the contribution
   * sweep and the SELinux module retirement, and init would call a host converged that apply is not.
   */
  observeHost(layout: AgentLayout, siblings: readonly Sibling[]): HostState;
  /** The `*.json` files directly in a directory (the sibling declarations), sorted. */
  listDeclarations(dir: string): string[];
  readonly treeReader: TreeReader;
}

/** Production ObserveFs (lstat never follows; readdir sorted). */
export function hostObserveFs(): ObserveFs {
  return {
    lstat: lstatFacts,
    readDir: path => {
      try {
        return readdirSync(path).sort();
      } catch {
        return null;
      }
    },
    realpath: path => {
      try {
        return realpathSync(path);
      } catch {
        return null;
      }
    },
  };
}

/**
 * What pass 1 reads from the draft — a structural subset of init/draft.ts DraftDeclaration
 * (every field optional but the instance), so a bare or partial draft is observable.
 */
export interface ObserveDraft {
  readonly instance: string;
  /**
   * Whether PHP is looked for at all (draft.ts draftServesV1): a v2-only draft (`apis: 'v2_only'`,
   * or no `v1` block) runs no PHP discovery — no FPM install, no PHP binary, no php.conf handler.
   */
  readonly apis?: DraftApis;
  readonly v1?: object;
  readonly site?: { readonly domain?: string; readonly home?: string };
  readonly web?: { readonly server?: WebServer };
  readonly media?: { readonly root?: string };
  /** The draft's `work` block (draft.ts DraftWork): the work system when no unit runs here. */
  readonly work?: { readonly checkout: string; readonly user: string; readonly bun: string; readonly private_dir?: string };
  readonly paths?: {
    readonly config_base?: string;
    readonly sudoers_dir?: string;
    readonly nginx_conf_d?: string;
    readonly host_base?: string;
  };
}

/* ── helpers ─────────────────────────────────────────────────────────────────────── */

function both(result: ExecResult): string {
  return `${result.stdout}\n${result.stderr}`;
}

/**
 * A reading command that must succeed. Its failure carries the command's OWN words, every line of
 * them (C10 S4 F5a: `httpd -S` cut at "Syntax error on line 1 of …conf:", the cause on the next
 * line lost) — one per message line, as the web server's configtest is shown (configtestLines).
 */
function must(result: ExecResult, what: string): ExecResult {
  if (result.code !== 0) {
    const said = configtestLines(result);
    throw new Error([`init observe: ${what} exited ${result.code}${said.length > 0 ? ' — it said:' : ''}`, ...said.map(line => `    ${line}`)].join('\n'));
  }
  return result;
}

/** As the edit will read it (RDA-797), without the BOM: what is judged here is the text. */
function decode(bytes: Uint8Array): string {
  return operatorFileText(bytes).text.replace(/^\uFEFF/, '');
}

/** The owner uid of what `path` resolves to (its target when a link), or null when nothing resolves. */
function ownerOf(fs: ObserveFs, path: string): number | null {
  const target = fs.realpath(path);
  return target === null ? null : (fs.lstat(target)?.uid ?? null);
}

function isFile(fs: ObserveFs, path: string): boolean {
  return fs.lstat(path)?.type === 'file';
}

/**
 * A tool the exec contract runs BY NAME (PROVISION_PATH): present when its path is a regular file OR
 * a link resolving to one — EL's policycoreutils ships /usr/sbin/restorecon as a link to setfiles
 * (measured, RHEL 9.8). Presence only: no trust is judged (nothing is pinned to this path).
 */
function isTool(fs: ObserveFs, path: string): boolean {
  const found = fs.lstat(path);
  if (found?.type === 'file') return true;
  if (found?.type !== 'symlink') return false;
  const target = fs.realpath(path);
  return target !== null && fs.lstat(target)?.type === 'file';
}

/** A pool's effective values when pass 1 kept them (FpmDumpPool, stored as FpmPool in the facts); else none. */
function poolValues(pool: unknown): Readonly<Record<string, string>> {
  return typeof pool === 'object' && pool !== null && 'values' in pool ? (pool as FpmDumpPool).values : {};
}

/** The variables the host-wide nginx map defines (rules/directives.ts MAP_BLOCKS, §13). */
export const OUR_MAP_VARIABLES: readonly string[] = Object.freeze(MAP_BLOCKS.map(block => block[1]));

/** The engine fragment's name in the instance's config dir (layout.ts derive engineFragmentPath; tests hold them equal). */
export const ENGINE_FRAGMENT_NAME = 'engine.env.fragment';

/** The web include our vhost reference points at, from the draft (pass 1 has no layout). */
function draftConfigBase(draft: ObserveDraft): string {
  return draft.paths?.config_base ?? DEFAULT_PATHS.configBase;
}

/** Where e2fsprogs puts chattr (usrmerge: both resolve to /usr/bin; EL: /usr/bin). PROVISION_PATH searches every one. */
const CHATTR_PATHS = Object.freeze(['/usr/bin/chattr', '/bin/chattr', '/usr/sbin/chattr', '/sbin/chattr']);

/** Where the package acl puts setfacl (usrmerge: both resolve to /usr/bin). */
const SETFACL_PATHS = Object.freeze(['/usr/bin/setfacl', '/bin/setfacl']);

/* ── pass 1 ──────────────────────────────────────────────────────────────────────── */

/** HostFacts for this host (spec §3.2). */
export function observeHostWide(draft: ObserveDraft, ports: ObservePorts): HostFacts {
  const { io, exec, fs } = ports;

  // OS, panel, kernel.
  const osText = io.readRootFile('/etc/os-release') ?? io.readRootFile('/usr/lib/os-release') ?? '';
  const release = parseOsRelease(osText);
  const support = osSupportFor(release);
  const os = Object.freeze({ id: release.id, versionId: release.versionId, family: osFamily(release), supported: support !== null, support });
  const panel = detectPanel(path => fs.lstat(path) !== null);
  const kernelText = io.readProcFile('/proc/sys/kernel/osrelease');
  if (kernelText === null) throw new Error('init observe: /proc/sys/kernel/osrelease is unreadable');
  const kernel = kernelFacts(kernelText, support);

  // Units first: web, FPM, polkit and the work engine are judged from the same listing.
  const units = parseUnitList(must(exec.listCandidateUnits(), 'systemctl list-units').stdout);
  const mounts = parseMountinfo(io.readProcFile('/proc/self/mountinfo') ?? '');
  const accounts = observeAccounts(ports);

  const servesV1 = draftServesV1(draft);
  const web = observeWeb(draft, ports, units, os.family, servesV1);
  // No PHP discovery for a v2-only draft: no PHP binary runs (php -v, php-fpm -tt).
  const fpm = servesV1 ? observeFpm(ports, units) : [];
  const selinux = observeSelinux(draft, ports, fpm);
  const fpmLabelled = fpm.map(install =>
    Object.freeze({ ...install, socketDirLabel: selinux.labels.get(install.socketDir) ?? null }),
  );

  // sudo: the policy file the INSTALLED sudo reads (sudo-rs: /etc/sudoers-rs when it exists) and its includes.
  const sudoersDir = draft.paths?.sudoers_dir ?? DEFAULT_PATHS.sudoersDir;
  const flavor = sudoFlavor(fs.realpath(SUDO_BIN));
  const policyFile = sudoPolicyFile(flavor, path => fs.lstat(path)?.type === 'file');
  // Each file read through one O_NOFOLLOW descriptor with its owner and mode (sudo's own file rule: parse/sudoers.ts).
  const policy = policyIncludesDir(
    policyFile,
    path => {
      try {
        const file = io.readOperatorFile(path);
        return { text: new TextDecoder().decode(file.bytes), uid: file.uid, gid: file.gid, mode: file.mode };
      } catch {
        return null;
      }
    },
    sudoersDir,
  );
  // polkit: D-Bus-activated, so "not running" is an idle host's normal state (parse/polkit.ts).
  const polkitVersion = exec.polkitVersion();
  const polkitListed = units.some(unit => unit.unit === 'polkit.service' && unit.active === 'active');
  const polkit =
    polkitVersion.code !== 0
      ? 'not_activatable'
      : polkitState(polkitListed, polkitListed ? new Map<string, string>() : parseUnitShow(exec.unitShow('polkit').stdout), polkitListed ? null : io.readRootFile(POLKIT_DBUS_SERVICE));

  const listening = parseProcNetTcp(`${io.readProcFile('/proc/net/tcp') ?? ''}\n${io.readProcFile('/proc/net/tcp6') ?? ''}`);

  return Object.freeze({
    os,
    panel,
    kernel,
    fapolicyd: observeFapolicyd(ports),
    selinux,
    mounts: Object.freeze(mounts),
    systemd: parseSystemdVersion(exec.systemdVersion().stdout),
    polkit: Object.freeze({
      version: polkitVersion.code === 0 ? parsePolkitVersion(polkitVersion.stdout) : null,
      state: polkit,
    }),
    sudo: Object.freeze({
      present: policy.present,
      includedir: policy.includes && fs.lstat(sudoersDir)?.type === 'dir',
      flavor,
      policyFile,
      skipped: Object.freeze(policy.skipped.map(skip => `${skip.path}: ${skip.reason}`)),
    }),
    cpu: parseCpu(
      must(exec.unameMachine(), 'uname -m').stdout,
      io.readRootFile('/proc/cpuinfo') ?? '',
      (fs.readDir('/lib') ?? []).some(name => name.startsWith('ld-musl-')),
    ),
    tools: Object.freeze({ unzip: isFile(fs, '/usr/bin/unzip'), chattr: CHATTR_PATHS.some(path => isFile(fs, path)), setfacl: SETFACL_PATHS.some(path => isFile(fs, path)) }),
    nss: observeNss(ports),
    accounts,
    shells: Object.freeze((io.readRootFile('/etc/shells') ?? '').split('\n').map(line => line.trim()).filter(line => line.startsWith('/'))),
    web,
    fpm: Object.freeze(fpmLabelled),
    ports: Object.freeze(listening),
    mariadb: observeMariadb(ports, listening, units),
    work: Object.freeze(observeWork(draft, ports, units, accounts.users, accounts.groups)),
    workBackends: Object.freeze(observeWorkBackends(ports, os.family)),
  });
}

/** The work installer's registry of the instances it set up on this host (src/core/install/host/registry.ts). */
export const WORK_INSTALLER_REGISTRY = '/var/lib/dedalo-install/instances';

/**
 * The work installer's per-family backend facts (src/core/install/host/os_support.ts rows: the
 * rules directory and the httpd), and its backend names (web/apache_backend.ts backendUser,
 * backendUnit, backendFiles) — a gate of the engine's suite holds these spellings to the installer's.
 */
export const WORK_BACKEND_ROWS = Object.freeze({
  debian: Object.freeze({ rulesDir: '/etc/apache2/dedalo', httpd: '/usr/sbin/apache2' }),
  el: Object.freeze({ rulesDir: '/etc/httpd/dedalo', httpd: '/usr/sbin/httpd' }),
});

/**
 * The work instances on this machine that run their own Apache backend (owner ruling E4 of the work
 * installer): every registry entry with a recorded `web_backend_port`. Read as root (the registry
 * is root:root 0644); an entry that does not parse, or names no instance/media/group, is skipped —
 * it then serves nothing here, and init proposes the host web server as before.
 */
export function observeWorkBackends(ports: Pick<ObservePorts, 'io' | 'fs'>, family: OsFamily): WorkBackend[] {
  if (family === 'other') return [];
  const row = WORK_BACKEND_ROWS[family === 'el' ? 'el' : 'debian'];
  return (ports.fs.readDir(WORK_INSTALLER_REGISTRY) ?? [])
    .filter(name => name.endsWith('.json'))
    .map(name => workBackendOf(registryEntry(ports, join(WORK_INSTALLER_REGISTRY, name)), row))
    .filter((found): found is WorkBackend => found !== null);
}

/** One registry file as JSON, or null (unreadable, not JSON). */
function registryEntry(ports: Pick<ObservePorts, 'io'>, path: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(ports.io.readRootFile(path) ?? 'null');
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A registry entry's backend, or null when it records none (or names no instance, media or group). */
function workBackendOf(entry: Record<string, unknown> | null, row: (typeof WORK_BACKEND_ROWS)['debian' | 'el']): WorkBackend | null {
  const { instance, web_backend_port: port, media, group } = entry ?? {};
  if (typeof instance !== 'string' || !/^[a-z][a-z0-9_]{1,31}$/.test(instance)) return null;
  if (!Number.isInteger(port) || typeof media !== 'string' || typeof group !== 'string') return null;
  return Object.freeze({
    instance,
    media,
    backend: Object.freeze({
      unit: `dedalo-web@${instance}`,
      user: `dw_${instance}`,
      group,
      port: port as number,
      config: `${row.rulesDir}/${instance}/backend.conf`,
      httpd: row.httpd,
      path: `/dedalo/${media.slice(media.lastIndexOf('/') + 1)}`,
    }),
  });
}

/**
 * A local MariaDB: its socket file, whether TCP 3306 listens, and whether init — root, through
 * that socket, no password — is its administrator (three read-only questions; none is asked
 * without a socket file). A door that throws is "no answer", never a failed observation.
 */
function observeMariadb(ports: ObservePorts, listening: readonly number[], units: readonly ListedUnit[]): HostFacts['mariadb'] {
  const { exec, fs } = ports;
  // A socket is what lstat reports as none of file, directory or link (PathFacts 'other').
  const socket = MARIADB_SOCKET_CANDIDATES.find(path => fs.lstat(path)?.type === 'other') ?? null;
  let admin: MariadbAdmin = { reachable: false, reason: 'no_socket' };
  if (socket !== null) {
    try {
      admin = judgeAdmin({
        databases: () => exec.mariadbAdminDatabases(socket),
        grants: () => exec.mariadbAdminGrants(socket),
        accounts: () => exec.mariadbAdminAccounts(socket),
      });
    } catch {
      admin = { reachable: false, reason: 'no_answer' };
    }
  }
  const tcp3306 = listening.includes(MARIADB_TCP_PORT);
  // No trace of a running MariaDB: is one installed at all? (compare host.mariadb: a prerequisite.)
  const server = socket === null && !tcp3306 ? mariadbServerState(exec, units) : undefined;
  return Object.freeze({ socket, tcp3306, admin: Object.freeze(admin), ...(server ?? {}) });
}

type MariadbServer = Pick<HostFacts['mariadb'], 'server' | 'serverUnit'>;

/** What systemd says of one unit name: it runs, it is there and does not, it is not there — or null: no answer. */
function unitServerState(exec: ObservePorts['exec'], name: string): 'running' | 'stopped' | 'none' | null {
  let show: ReadonlyMap<string, string>;
  try {
    show = parseUnitShow(exec.unitShow(name).stdout);
  } catch {
    return null;
  }
  const load = show.get('LoadState');
  if (load === undefined) return null;
  if (load === 'not-found') return 'none';
  return show.get('ActiveState') === 'active' ? 'running' : 'stopped';
}

/**
 * What systemd knows of a MariaDB server on this machine, under EVERY name its unit goes by
 * (constants.ts MARIADB_UNIT_NAMES, and the instances of a multi-instance one from the unit list —
 * review febefad040 F8): `absent` (none of them: no package is installed), `stopped` (one that is
 * not active, named), or undefined — one of them RUNS (on a socket file or a port discovery does
 * not look at: the run then asks where, it is not stopped), or systemd did not answer. A door that
 * throws is "no answer". NOT seen here, and so `absent`: a MariaDB in a container, which has no
 * unit of these names — the operator says so (`--decide host.mariadb=elsewhere`, remembered).
 */
function mariadbServerState(exec: ObservePorts['exec'], units: readonly ListedUnit[]): MariadbServer | undefined {
  const instances = units.filter(unit => MARIADB_INSTANCE_UNIT.test(unit.unit) && unit.load === 'loaded');
  if (instances.some(unit => unit.active === 'active')) return undefined;
  const named = stoppedNamedUnit(exec);
  if (named === undefined) return undefined;
  const stopped = named ?? instances[0]?.unit.replace(/\.service$/, '');
  return stopped === undefined ? { server: 'absent' } : { server: 'stopped', serverUnit: stopped };
}

/** Of the plain unit names: the first that is there and stopped, null when none is there — undefined when one RUNS or systemd did not answer for one. */
function stoppedNamedUnit(exec: ObservePorts['exec']): string | null | undefined {
  let stopped: string | null = null;
  for (const name of MARIADB_UNIT_NAMES) {
    const state = unitServerState(exec, name);
    if (state === null || state === 'running') return undefined;
    if (state === 'stopped') stopped ??= name;
  }
  return stopped;
}

function observeAccounts(ports: ObservePorts): HostFacts['accounts'] {
  const users = parsePasswd(must(ports.exec.passwdDb(), 'getent passwd').stdout);
  const groups = parseGroup(must(ports.exec.groupDb(), 'getent group').stdout);
  return Object.freeze({ users: Object.freeze(users), groups: Object.freeze(groups) });
}

function observeNss(ports: ObservePorts): HostFacts['nss'] {
  const { io, fs } = ports;
  const sources = parseNsswitch(io.readRootFile('/etc/nsswitch.conf') ?? '');
  // sssd.conf holds credentials: only the one boolean leaves this function.
  const sssdTexts = [io.readRootFile('/etc/sssd/sssd.conf') ?? ''];
  for (const name of fs.readDir('/etc/sssd/conf.d') ?? []) {
    if (name.endsWith('.conf')) sssdTexts.push(io.readRootFile(join('/etc/sssd/conf.d', name)) ?? '');
  }
  const sssDomains = sssdTexts.some(sssdHasDomains);
  return Object.freeze({
    passwdFilesOnly: nssFilesOnly(sources.passwd, sssDomains),
    groupFilesOnly: nssFilesOnly(sources.group, sssDomains),
    sssDomains,
  });
}

/* ── SELinux ─────────────────────────────────────────────────────────────────────── */

const SELINUX_TOOLS = Object.freeze({ semanage: '/usr/sbin/semanage', restorecon: '/usr/sbin/restorecon', getsebool: '/usr/sbin/getsebool' });

function enabled(mode: HostFacts['selinux']['mode']): boolean {
  return mode === 'enforcing' || mode === 'permissive';
}

function observeSelinux(draft: ObserveDraft, ports: ObservePorts, fpm: readonly FpmInstall[]): HostFacts['selinux'] {
  const { io, exec, fs } = ports;
  const mode = parseGetenforce(exec.selinuxMode());
  const config = parseSelinuxConfig(io.readRootFile('/etc/selinux/config') ?? '');
  const policy = config.type;
  const storePresent = policy !== null && fs.lstat(join('/etc/selinux', policy))?.type === 'dir';
  const tools = Object.freeze({
    semanage: isTool(fs, SELINUX_TOOLS.semanage),
    restorecon: isTool(fs, SELINUX_TOOLS.restorecon),
    getsebool: isTool(fs, SELINUX_TOOLS.getsebool),
  });
  const contextText = mode === 'absent' ? null : io.readProcFile('/proc/self/attr/current');
  const rootContext = contextText === null ? null : (parseSelinuxContext(contextText) === null ? null : contextText.replace(/[\0\n\r]+$/g, '').trim());

  const booleans: Record<string, boolean> = {};
  if (enabled(mode) && tools.getsebool) {
    for (const name of SELINUX_BOOLEANS) {
      const value = parseGetsebool(name, exec.getsebool(name));
      if (value !== null) booleans[name] = value;
    }
  }
  // Local rules are readable (and registrable) whenever the policy store exists, enabled or not (S9).
  let localFcontext: HostFacts['selinux']['localFcontext'] = [];
  let localPorts: HostFacts['selinux']['localPorts'] = [];
  let portTypes = new Map<number, string>();
  if (tools.semanage && (enabled(mode) || storePresent)) {
    localFcontext = parseSemanageFcontextLocal(must(exec.semanageLocal('fcontext'), 'semanage fcontext -l -C').stdout).rules;
    localPorts = singlePorts(parseSemanagePorts(must(exec.semanageLocal('port'), 'semanage port -l -C').stdout));
    portTypes = tcpPortTypes(parseSemanagePorts(must(exec.semanagePortList(), 'semanage port -l').stdout));
  }
  // Labels of the paths compare judges: the home, /home, the FPM socket dirs, the media root.
  let labels = new Map<string, string>();
  if (enabled(mode)) {
    const home = draft.site?.home ?? (draft.site?.domain ? join('/home', draft.site.domain) : null);
    const wanted = [home, '/home', ...fpm.map(install => install.socketDir), draft.media?.root ?? null].filter(
      (path): path is string => path !== null && fs.lstat(path) !== null,
    );
    const unique = [...new Set(wanted)].slice(0, 32);
    if (unique.length > 0) labels = parseStatContext(must(exec.selinuxLabel(unique), 'stat -c %C').stdout);
  }
  const equivalences = policy === null ? NO_EQUIVALENCES : readEquivalences(join('/etc/selinux', policy), path => io.readRootFile(path));
  return Object.freeze({
    mode,
    policy,
    storePresent,
    tools,
    rootContext,
    booleans: Object.freeze(booleans),
    localFcontext: Object.freeze(localFcontext),
    equivalences,
    localPorts: Object.freeze(localPorts),
    portTypes,
    labels,
  });
}

/* ── the web server ──────────────────────────────────────────────────────────────── */

const WEB_UNITS: readonly { readonly unit: string; readonly server: WebServer; readonly flavor: 'debian' | 'el' | null }[] = Object.freeze([
  { unit: 'apache2', server: 'apache', flavor: 'debian' },
  { unit: 'httpd', server: 'apache', flavor: 'el' },
  { unit: 'nginx', server: 'nginx', flavor: null },
]);

function loaded(units: readonly ListedUnit[], unit: string): ListedUnit | undefined {
  return units.find(entry => entry.unit === `${unit}.service` && entry.load === 'loaded');
}

/** Debian's Apache environment (parse/apache.ts parseApacheEnvvars) under the Defines `-S` lists: a Define wins, as in Apache. */
function apacheVariables(ports: ObservePorts, flavor: string | null, defines: ReadonlyMap<string, string>): Map<string, string> {
  const envvars = flavor === 'debian' && isFile(ports.fs, APACHE_ENVVARS) ? parseApacheEnvvars(decode(ports.io.readOperatorFile(APACHE_ENVVARS).bytes)) : new Map<string, string>();
  return new Map([...envvars, ...defines]);
}

/** A block's log destinations as Apache expands them. */
function expandedLogs(block: { readonly errorLog: string | null; readonly accessLogs: readonly string[] }, variables: ReadonlyMap<string, string>): Pick<Vhost, 'errorLog' | 'accessLogs'> {
  return {
    errorLog: block.errorLog === null ? null : expandApacheVariables(block.errorLog, variables),
    accessLogs: Object.freeze(block.accessLogs.map(file => expandApacheVariables(file, variables))),
  };
}

/** The rotation the web server's package installs (`/etc/logrotate.d/<unit>`), as its stanzas' patterns; null without the file. */
function distributionLogRotation(ports: ObservePorts, unit: string): NonNullable<HostFacts['web']['logRotation']> | null {
  const file = join(DEFAULT_PATHS.logrotateDir, unit);
  const text = ports.io.readRootFile(file);
  return text === null ? null : Object.freeze({ file, patterns: Object.freeze(parseLogrotatePatterns(text)) });
}

function sandboxOf(ports: ObservePorts, unit: string): UnitSandbox {
  return unitSandbox(parseUnitShow(ports.exec.unitShow(unit).stdout));
}

/** The trust problems of a file and of every ancestor up to '/' (lstat, never followed). */
function fileTrustProblems(fs: ObserveFs, path: string, rootUid: number): string[] {
  const problems: string[] = [];
  const facts = fs.lstat(path);
  if (facts === null) return [`'${path}' does not exist`];
  if (facts.type !== 'file') problems.push(`'${path}' is a ${facts.type}, not a regular file`);
  const own = trustProblem(facts, rootUid);
  if (own) problems.push(`'${path}' is ${own}`);
  problems.push(...judgeAncestorsLocal(path, '/', p => fs.lstat(p), rootUid, new Set()).map(problem => problem.text));
  return problems;
}

/**
 * plan.ts's ancestor judgement (its `judgeAncestors` closure), restated with the signature P6's
 * day-0 export will have: `(label, path, trustRoot, lstat, rootUid, judged) → refusals`. Replace
 * with the export once it lands (open issue); the wording is plan.ts's.
 */
function judgeAncestorsLocal(
  path: string,
  trustRoot: string,
  lstat: (path: string) => PathFacts | null,
  rootUid: number,
  judged: Set<string>,
  label = `'${path}'`,
): AncestorProblem[] {
  const refusals: AncestorProblem[] = [];
  for (const dir of ancestorsBelow(path, trustRoot)) {
    if (judged.has(dir)) continue;
    judged.add(dir);
    const facts = lstat(dir);
    if (!facts) continue;
    if (facts.type !== 'dir') {
      refusals.push({ dir, text: `'${dir}' (above ${label}) is a ${facts.type}, not a real directory — declare the canonical path` });
      continue;
    }
    const problem = trustProblem(facts, rootUid);
    if (problem) refusals.push({ dir, text: `'${dir}' (above ${label}) is ${problem}` });
  }
  return refusals;
}

interface SiteFile {
  readonly realpath: string;
  readonly text: string;
  readonly sha: string;
  readonly trust: readonly string[];
}

function siteFile(ports: ObservePorts, path: string): SiteFile {
  const realpath = ports.fs.realpath(path) ?? path;
  const found = ports.io.readFoundFile(realpath);
  const links = found.links === 1 ? [] : [`'${realpath}' has ${found.links} hard links`];
  return { realpath, text: decode(found.bytes), sha: found.sha, trust: [...fileTrustProblems(ports.fs, realpath, 0), ...links] };
}

/**
 * The site files the web server loads, each read once. Who could swap one is a fact of the file
 * (`trust`: compare reports it, never edits it), and one that cannot be read at all stops the run only
 * when it may be `ours`: another site's file never does (null) — RDA-819.
 */
function siteFileReader(ports: ObservePorts): (path: string, ours: boolean) => SiteFile | null {
  const read = new Map<string, SiteFile>();
  return (path, ours) => {
    try {
      const file = read.get(path) ?? siteFile(ports, path);
      read.set(path, file);
      return file;
    } catch (error) {
      if (ours) throw error;
      return null;
    }
  };
}

/** Another site of the server (one that answers the draft's domain only by an alias or a wildcard is one too), once per file and directory: one block may answer on several ports. */
function noteOtherSite(sites: OtherSite[], serverName: string | null, file: string, documentRoot: string | null): void {
  if (documentRoot === null || sites.some(site => site.file === file && site.documentRoot === documentRoot)) return;
  sites.push(Object.freeze({ serverName: serverName ?? '(no server name)', file, documentRoot }));
}

function observeWeb(
  draft: ObserveDraft,
  ports: ObservePorts,
  units: readonly ListedUnit[],
  family: HostFacts['os']['family'],
  servesV1: boolean,
): HostFacts['web'] {
  const { exec, fs } = ports;
  const present = WEB_UNITS.filter(entry => loaded(units, entry.unit) !== undefined);
  const candidates = [...new Set(present.map(entry => entry.server))];
  const wanted = draft.web?.server;
  // Both installed and the draft silent: the one that RUNS is the site's (host.web still asks, with it
  // as the default). A stopped, disabled unit can stay loaded on a real host (measured: Ubuntu 24.04's
  // apache2 after `systemctl disable --now`), so "loaded" alone never decides.
  const running = [...new Set(present.filter(entry => loaded(units, entry.unit)?.active === 'active').map(entry => entry.server))];
  const server: WebServer | null =
    wanted !== undefined && candidates.includes(wanted)
      ? wanted
      : candidates.length === 1
        ? (candidates[0] as WebServer)
        : running.length === 1
          ? (running[0] as WebServer)
          : null;
  const empty = {
    candidates: Object.freeze(candidates),
    server,
    unit: null,
    flavor: null,
    configtestBin: null,
    dumpBin: null,
    version: null,
    unitSandbox: null,
    runUser: null,
    runGroup: null,
    modules: Object.freeze([]),
    modulesD: Object.freeze([]),
    phpModule: false,
    phpModuleOnly: false,
    globalPhpHandler: null,
    confDInHttp: null,
    foreignMaps: Object.freeze([]),
    installerMaps: Object.freeze([]),
    vhosts: Object.freeze([]),
    otherSites: Object.freeze([]),
  } satisfies HostFacts['web'];
  if (server === null) return Object.freeze(empty);

  const entry = present.find(candidate => candidate.server === server) as (typeof WEB_UNITS)[number];
  const flavor = entry.flavor ?? (family === 'el' ? 'el' : family === 'debian' || family === 'ubuntu' ? 'debian' : null);
  // pickConfigtestBinary falls back to the first candidate; a fact is only a REAL file (plan
  // refuses the missing one by name: "install <server> first").
  const picked = pickConfigtestBinary(server, path => isFile(fs, path));
  const configtestBin = isFile(fs, picked) ? picked : null;
  const dumpBin = server === 'apache' ? (APACHE_DUMP_CANDIDATES.find(path => isFile(fs, path)) ?? null) : configtestBin;
  const version = dumpBin === null ? null : parseWebVersion(server, both(exec.webVersion(dumpBin)));
  const base = { ...empty, unit: entry.unit, flavor, configtestBin, dumpBin, version, unitSandbox: sandboxOf(ports, entry.unit), logRotation: distributionLogRotation(ports, entry.unit) };
  if (dumpBin === null) return Object.freeze(base);

  const domain = draft.site?.domain ?? null;
  const configBase = draftConfigBase(draft);
  if (server === 'apache') {
    const vhostsS = parseApacheS(both(must(exec.apacheVhosts(dumpBin), `${dumpBin} -S`)));
    const modules = parseModules(must(exec.apacheModules(dumpBin), `${dumpBin} -M`).stdout);
    const phpModule = hasPhpModule(modules);
    let modulesD: HostFacts['web']['modulesD'] = [];
    let globalPhpHandler: HostFacts['web']['globalPhpHandler'] = null;
    if (flavor === 'el') {
      const dir = '/etc/httpd/conf.modules.d';
      const files = (fs.readDir(dir) ?? [])
        .filter(name => name.endsWith('.conf'))
        .map(name => join(dir, name))
        .filter(path => isFile(fs, path))
        .map(path => ({ file: path, text: decode(ports.io.readOperatorFile(path).bytes) }));
      modulesD = parseModulesD(files);
      const phpConf = '/etc/httpd/conf.d/php.conf';
      // The server-wide PHP handler matters only to the v1 tree's own handler: v2-only reads no php.conf.
      if (servesV1 && isFile(fs, phpConf)) {
        const handler = parsePhpConf(decode(ports.io.readOperatorFile(phpConf).bytes), phpConf);
        if (handler !== null && handler.ifModules.every(condition => ifModuleActive(condition, modules))) {
          globalPhpHandler = Object.freeze({ file: handler.file, pattern: handler.pattern, insideIf: handler.insideIf });
        }
      }
    }
    const vhosts: Vhost[] = [];
    const otherSites: OtherSite[] = [];
    // What a `${NAME}` in a log path expands to: a Define (`-S` lists them), else — Debian — the
    // environment apache2ctl gives the server (parse/apache.ts parseApacheEnvvars).
    const variables = apacheVariables(ports, flavor, vhostsS.defines);
    if (domain !== null) {
      const referencePath = webIncludePath(configBase, draft.instance, 'apache');
      const read = siteFileReader(ports);
      for (const sEntry of vhostsS.entries) {
        const file = read(sEntry.file, matchVhost(sEntry.serverName, sEntry.aliases, domain) !== null);
        if (file === null) continue;
        const block = readVhostBlock(file.text, sEntry.line, { referencePath });
        const aliases = [...new Set([...block.aliases, ...sEntry.aliases.map(alias => alias.toLowerCase())])];
        const matchedBy = matchVhost(block.serverName, aliases, domain);
        if (matchedBy !== 'servername') noteOtherSite(otherSites, block.serverName ?? sEntry.serverName, file.realpath, block.documentRoot);
        if (matchedBy === null) continue;
        vhosts.push(
          Object.freeze({
            file: sEntry.file,
            realpath: file.realpath,
            line: block.line,
            endLine: block.endLine,
            addresses: sEntry.addresses,
            port: sEntry.port,
            ssl: block.ssl,
            redirectOnly: block.redirectOnly,
            serverName: block.serverName ?? sEntry.serverName,
            matchedBy,
            documentRoot: block.documentRoot,
            ...expandedLogs(block, variables),
            fpmHandler: block.fpmHandler,
            ourReference: block.ourReference,
            manualLines: block.manualLines,
            fileSha: file.sha,
            fileTrust: Object.freeze(file.trust),
          }),
        );
      }
    }
    return Object.freeze({
      ...base,
      runUser: vhostsS.user,
      runGroup: vhostsS.group,
      modules: Object.freeze(modules),
      modulesD: Object.freeze(modulesD),
      phpModule,
      // v2-only: no php.conf was read, so "mod_php with no FPM handler" is not claimed.
      phpModuleOnly: servesV1 && flavor === 'el' && phpModule && globalPhpHandler === null,
      globalPhpHandler,
      vhosts: Object.freeze(vhosts),
      otherSites: Object.freeze(otherSites),
    });
  }

  // nginx: the dump stays in this function.
  const files = splitNginxT(must(exec.nginxDump(dumpBin), `${dumpBin} -T`).stdout);
  const tree = expandIncludes(files);
  const runAs = nginxRunUser(tree);
  const confD = draft.paths?.nginx_conf_d ?? DEFAULT_PATHS.nginxConfD;
  const hostBase = draft.paths?.host_base ?? HOST_BASE;
  const ownMapFiles = (file: string): boolean => file === join(confD, NGINX_MAP_INCLUDE_NAME) || file.startsWith(`${hostBase}/`);
  const loadedBy = includeSites(tree);
  const maps = findMapDefinitions(tree, OUR_MAP_VARIABLES).filter(map => !ownMapFiles(map.file));
  const installerMaps = installerMapFacts(files, loadedBy, maps, join(hostBase, 'nginx_map', HOST_MAP_LIVE_NAME));
  const theirs = new Set(installerMaps.map(map => map.file));
  const foreignMaps: MapDef[] = foreignMapFacts(ports, maps.filter(map => !theirs.has(map.file)), loadedBy);
  const vhosts: Vhost[] = [];
  const otherSites: OtherSite[] = [];
  if (domain !== null) {
    const servers = findServers(tree, files, { referenceInclude: webReferenceInclude(configBase, draft.instance) });
    const read = siteFileReader(ports);
    for (const server of servers) {
      const matchedBy = matchServerNames(server.names, domain);
      if (matchedBy !== 'servername') noteOtherSite(otherSites, server.names[0] ?? null, server.file, server.root);
      if (matchedBy === null) continue;
      const file = read(server.file, true);
      if (file === null) continue;
      // ONE row per port and TLS-ness, never per `listen`: `listen 443 ssl; listen [::]:443 ssl;`
      // is one site on two address families (types.ts Vhost). A port listened on both with and
      // without ssl is two rows — two different services, never merged.
      const rows = new Map<string, { port: number; ssl: boolean; addresses: string[] }>();
      for (const listen of server.listens) {
        const key = `${listen.port}\0${listen.ssl}`;
        const row = rows.get(key) ?? { port: listen.port, ssl: listen.ssl, addresses: [] };
        if (!row.addresses.includes(listen.address)) row.addresses.push(listen.address);
        rows.set(key, row);
      }
      for (const listen of rows.values()) {
        vhosts.push(
          Object.freeze({
            file: server.file,
            realpath: file.realpath,
            line: server.line,
            endLine: server.endLine,
            addresses: Object.freeze(listen.addresses),
            port: listen.port,
            ssl: listen.ssl,
            redirectOnly: server.redirectOnly,
            serverName: server.names.find(name => name === domain.toLowerCase()) ?? server.names[0] ?? '',
            matchedBy,
            documentRoot: server.root,
            errorLog: server.errorLog,
            accessLogs: server.accessLogs,
            fpmHandler: server.fpmHandler,
            ourReference: server.ourReference,
            manualLines: server.manualLines,
            fileSha: file.sha,
            fileTrust: Object.freeze(file.trust),
          }),
        );
      }
    }
  }
  return Object.freeze({
    ...base,
    runUser: runAs?.user ?? null,
    runGroup: runAs?.group ?? runAs?.user ?? null,
    confDInHttp: confDIncludedInHttp(tree, confD, NGINX_MAP_INCLUDE_NAME),
    foreignMaps: Object.freeze(foreignMaps),
    installerMaps: Object.freeze(installerMaps),
    vhosts: Object.freeze(vhosts),
    otherSites: Object.freeze(otherSites),
  });
}

/**
 * The first line of the include file Dédalo's Production installer writes for the work system's
 * media map (src/core/install/host/web/nginx.ts mapInclude; the same text the manual install page
 * prints). test/unit/publication_host_init_installer_map.test.ts holds the two equal.
 */
export const INSTALLER_MAP_MARKER = '# dedalo-install media map';

/**
 * The work system's own maps among `maps`: the files an include of an installer-marked file loads.
 * Read from the dump alone (nothing else is opened): which map files, whether the host map is
 * loaded too and says the same (`# config-hash:`), and — when they differ — which nginx loads last
 * (`nginx -T` prints the files in the order it first loads them; the later map of a variable is
 * the one in effect: measured, test/unit/publication_host_nginx_map_syntax.test.ts).
 */
export function installerMapFacts(files: readonly DumpedFile[], loadedBy: ReadonlyMap<string, readonly IncludeSite[]>, maps: readonly MapDef[], hostMapFile: string): InstallerMap[] {
  const text = new Map(files.map(file => [file.file, file.text]));
  const order = new Map(files.map((file, index) => [file.file, index]));
  const hostHash = text.has(hostMapFile) ? mapConfigHash(text.get(hostMapFile) as string) : null;
  const out: InstallerMap[] = [];
  for (const file of new Set(maps.map(map => map.file))) {
    const include = (loadedBy.get(file) ?? []).find(site => (text.get(site.file) ?? '').startsWith(INSTALLER_MAP_MARKER));
    if (include === undefined) continue;
    if (!text.has(hostMapFile)) out.push(Object.freeze({ file, include: include.file, hostMap: 'none' as const }));
    else if (hostHash !== null && hostHash === mapConfigHash(text.get(file) ?? '')) out.push(Object.freeze({ file, include: include.file, hostMap: 'same' as const }));
    else out.push(Object.freeze({ file, include: include.file, hostMap: 'differs' as const, inEffect: (order.get(file) ?? 0) > (order.get(hostMapFile) ?? 0) ? file : hostMapFile }));
  }
  return out;
}

/**
 * What the hand-map migration (compare `web.nginx_manual_map`, act `nginx_map_seed`) needs of each
 * file a foreign map lives in: its sha (act proves it unchanged), whether the whole file can go
 * (`standalone`: it holds only the maps AND no include names it without a wildcard — else only the
 * blocks are removed and the file stays, `namedBy` saying which include), and why its blocks would not pass the
 * map grammar as one contribution (null: they do). The same reading web_txn.seedNginxMap performs.
 */
function foreignMapFacts(ports: ObservePorts, maps: readonly MapDef[], loadedBy: ReadonlyMap<string, readonly IncludeSite[]>): ForeignMapFacts[] {
  const byFile = new Map<string, { fileSha: string; fileTrust: readonly string[]; standalone: boolean; parseProblem: string | null; namedBy?: string }>();
  for (const map of maps) {
    if (byFile.has(map.file)) continue;
    const file = siteFile(ports, map.file);
    const text = file.text;
    const found = handMapLines(text);
    if ('why' in found) {
      byFile.set(map.file, { fileSha: file.sha, fileTrust: file.trust, standalone: false, parseProblem: found.why });
      continue;
    }
    const all = text.split('\n');
    const own = new Set(found.lines);
    // An include that names the file without a wildcard: nginx refuses its whole configuration
    // when that file is gone, so the file is never removed — only its map blocks are.
    const named = (loadedBy.get(map.file) ?? []).find(site => site.literal);
    const namedBy = named === undefined ? undefined : `${named.file}:${named.line}`;
    const standalone = named === undefined && all.every((line, index) => own.has(index) || line.trim() === '' || line.trim().startsWith('#'));
    const parsed = parseNginxMap(standalone ? text : `${found.lines.map(index => all[index]).join('\n')}\n`);
    let parseProblem: string | null = null;
    if (isMapRefusal(parsed)) parseProblem = `line ${parsed.line}: ${parsed.why}`;
    else {
      const contribution = contributionOf(parsed, SEED_CONTRIBUTION);
      if (typeof contribution === 'string') parseProblem = contribution;
    }
    byFile.set(map.file, { fileSha: file.sha, fileTrust: file.trust, standalone, parseProblem, ...(namedBy === undefined ? {} : { namedBy }) });
  }
  return maps.map(map => Object.freeze({ ...map, ...(byFile.get(map.file) as object) }) as ForeignMapFacts);
}

/* ── fapolicyd ────────────────────────────────────────────────────────────────────── */

/** Its unit's state, the provisioner's "installed" fact (the CLI is a real file) and its two config keys. */
function observeFapolicyd(ports: ObservePorts): HostFacts['fapolicyd'] {
  const { io, exec, fs } = ports;
  const installed = isFile(fs, FAPOLICYD_CLI);
  const text = installed ? io.readRootFile(FAPOLICYD_CONF) : null;
  return Object.freeze({
    active: parseUnitShow(exec.unitShow('fapolicyd').stdout).get('ActiveState') === 'active',
    installed,
    conf: text === null ? null : parseFapolicydConf(text),
    rules: installed ? dedaloRules(ports) : [],
  });
}

/** The texts of Dédalo's rule files (`40-dedalo-*.rules` carrying the marker); others are not read. */
function dedaloRules(ports: ObservePorts): string[] {
  const names = (ports.fs.readDir(FAPOLICYD_RULES_DIR) ?? []).filter(name => name.startsWith(FAPOLICYD_RULES_PREFIX) && name.endsWith('.rules'));
  return names.flatMap(name => {
    const text = ports.io.readRootFile(`${FAPOLICYD_RULES_DIR}/${name}`);
    return text !== null && text.startsWith(`${FAPOLICYD_RULES_MARKER} `) ? [text] : [];
  });
}

/* ── PHP-FPM ─────────────────────────────────────────────────────────────────────── */

function observeFpm(ports: ObservePorts, units: readonly ListedUnit[]): FpmInstall[] {
  const { io, exec, fs } = ports;
  const candidates = fpmFlavors({
    debianVersions: fs.readDir('/etc/php') ?? [],
    remiNames: fs.readDir('/etc/opt/remi') ?? [],
    isRealFile: path => isFile(fs, path),
  });
  return candidates.map(found => {
    // The CLI: present when its realpath is a PHP_CLI_PATTERN binary (phpVersion's own rule).
    const cliReal = fs.lstat(found.cli) === null ? null : fs.realpath(found.cli);
    const cli = cliReal !== null && isPhpCliPath(cliReal) ? found.cli : null;
    const cliVersion = cli === null ? null : (() => {
      const result = exec.phpVersion(cli);
      return result.code === 0 ? parsePhpVersion(result.stdout) : null;
    })();
    const version = found.flavor === 'el' ? (cliVersion === null ? '' : minorOf(cliVersion)) : found.version;
    const sections = new Map<string, string>();
    for (const name of fs.readDir(found.poolDir) ?? []) {
      if (!name.endsWith('.conf')) continue;
      const path = join(found.poolDir, name);
      for (const section of parsePoolSections(io.readRootFile(path) ?? '')) if (!sections.has(section)) sections.set(section, path);
    }
    // A refused configuration is a FACT, never an abort (measured 2026-11-28: an earlier run's v1
    // pool whose chdir directory was missing stopped init before it could say anything useful).
    const dump = exec.fpmDump(found.bin);
    const failure = dump.code === 0 ? null : fpmConfigFailure(dump);
    const pools = failure === null ? parseFpmTT(both(dump), sections) : [];
    return Object.freeze({
      flavor: found.flavor,
      version,
      bin: found.bin,
      unit: found.unit,
      unitActive: units.some(unit => unit.unit === `${found.unit}.service` && unit.active === 'active'),
      unitSandbox: sandboxOf(ports, found.unit),
      poolDir: found.poolDir,
      socketDir: found.socketDir,
      socketDirLabel: null,
      cli,
      cliVersion,
      pools: Object.freeze(pools),
      ...(failure === null ? {} : { configTestFailure: failure }),
    });
  });
}

const FPM_CHDIR_MISSING = /\[pool ([^\]\s]{1,64})\] the chdir path '(\/[^'\0\n]{1,4096})' does not exist/;

/** `php-fpm -tt` refused: its ERROR lines (timestamps dropped, 200 chars each, 10 at most) and missing chdirs. */
function fpmConfigFailure(result: ExecResult): NonNullable<FpmInstall['configTestFailure']> {
  const errors: string[] = [];
  const missingChdirs: { pool: string; path: string }[] = [];
  for (const line of both(result).split('\n')) {
    const at = line.indexOf('ERROR:');
    if (at < 0) continue;
    // The lines are another program's output, shown to the operator as facts: no control
    // character (C0, DEL, C1 — an escape sequence starts with one) survives into them.
    const text = stripControls(line.slice(at)).trim().slice(0, 200);
    if (errors.length < 10 && !errors.includes(text)) errors.push(text);
    const chdir = FPM_CHDIR_MISSING.exec(line);
    if (chdir !== null && !missingChdirs.some(row => row.path === chdir[2])) missingChdirs.push({ pool: chdir[1] as string, path: chdir[2] as string });
  }
  if (errors.length === 0) {
    errors.push(
      `exit ${result.code}: ${stripControls((result.stderr.trim() || result.stdout.trim()).split('\n')[0] ?? '').slice(0, 200)}`,
    );
  }
  return Object.freeze({ exit: result.code, errors: Object.freeze(errors), missingChdirs: Object.freeze(missingChdirs) });
}

/* ── the work engine (B5) ────────────────────────────────────────────────────────── */

const WORK_UNIT = /^(dedalo-ts(?:@[^.]+)?)\.service$/;

/** The gids the process `mainPid` holds (systemctl show's MainPID; `0` = none runs), or null. */
export function processGroupsOf(io: Pick<InitIo, 'readProcFile'>, mainPid: string | undefined): readonly number[] | null {
  if (mainPid === undefined || !/^[1-9][0-9]{0,9}$/.test(mainPid)) return null;
  const text = io.readProcFile(`/proc/${mainPid}/status`);
  return text === null ? null : parseStatusGroups(text);
}

/** lstat of the directory holding `bun` and of each directory above it (WorkUnit.bunLevels). */
export function bunLevelsOf(fs: Pick<ObserveFs, 'lstat'>, bun: string): ReadonlyMap<string, PathFacts | null> {
  const levels = new Map<string, PathFacts | null>();
  if (!bun.startsWith('/')) return levels;
  for (let at = dirname(bun); ; at = dirname(at)) {
    levels.set(at, fs.lstat(at));
    if (at === '/') return levels;
  }
}

/** The names in the directory holding `bun` (WorkUnit.bunDirNames); null when it cannot be listed. */
export function bunDirNamesOf(fs: Pick<ObserveFs, 'readDir'>, bun: string): readonly string[] | null {
  if (!bun.startsWith('/')) return null;
  const names = fs.readDir(dirname(bun));
  return names === null ? null : Object.freeze([...names]);
}

function observeWork(
  draft: ObserveDraft,
  ports: ObservePorts,
  units: readonly ListedUnit[],
  users: readonly PasswdRow[],
  groups: readonly GroupRow[],
): WorkUnit[] {
  const { io, exec, fs } = ports;
  const fragment = join(draftConfigBase(draft), draft.instance, ENGINE_FRAGMENT_NAME);
  const fragmentText = io.readRootFile(fragment);
  const fragmentPending = fragmentText === null ? null : fragmentText.includes(FINGERPRINT_PENDING);
  const out: WorkUnit[] = [];
  let anyActive = false;
  for (const listed of units) {
    const match = WORK_UNIT.exec(listed.unit);
    if (!match || listed.load !== 'loaded') continue;
    if (listed.active === 'active') anyActive = true;
    const show = parseUnitShow(exec.unitShow(match[1] as string).stdout);
    const user = show.get('User') ?? '';
    const primary = users.find(row => row.name === user);
    const group = show.get('Group') || (groups.find(row => row.gid === primary?.gid)?.name ?? '');
    const checkout = show.get('WorkingDirectory') ?? '';
    const command = parseExecStart(show.get('ExecStart') ?? '')[0];
    const environment = parseEnvironmentProp(show.get('Environment') ?? '');
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(environment)) {
      if (key.startsWith('DEDALO_') && !SECRET_LOOKING_KEY.test(key)) env[key] = value;
    }
    const privateDir = environment.DEDALO_PRIVATE_DIR ?? (checkout === '' ? '' : join(checkout, '..', 'private'));
    // `privateUid` below is the owner of what the path RESOLVES to (a symlinked private dir is
    // judged by its target, never by the link).
    out.push(
      Object.freeze({
        unit: match[1] as string,
        user,
        group,
        checkout,
        bun: command?.argv[0] ?? command?.path ?? '',
        bunLevels: bunLevelsOf(fs, command?.argv[0] ?? command?.path ?? ''),
        bunDirNames: bunDirNamesOf(fs, command?.argv[0] ?? command?.path ?? ''),
        env: Object.freeze(env),
        privateDir,
        privateUid: privateDir === '' ? null : ownerOf(fs, privateDir),
        fragmentPending,
        processGroups: processGroupsOf(io, show.get('MainPID')),
      }),
    );
  }
  // No unit RUNS here: the draft's `work` block, written by the work system's own panel, names it.
  // An active unit always wins (it is what actually serves); a loaded but stopped or failed one
  // (a leftover, the work system now started another way) yields to the block, never beside it.
  const work = draft.work;
  if (!anyActive && work !== undefined) {
    out.length = 0;
    const primary = users.find(row => row.name === work.user);
    const privateDir = work.private_dir ?? join(work.checkout, '..', 'private');
    out.push(
      Object.freeze({
        unit: DRAFT_WORK_UNIT,
        origin: 'draft' as const,
        user: work.user,
        group: groups.find(row => row.gid === primary?.gid)?.name ?? '',
        checkout: work.checkout,
        bun: work.bun,
        bunLevels: bunLevelsOf(fs, work.bun),
        bunDirNames: bunDirNamesOf(fs, work.bun),
        // The private directory reaches the child the way a unit's Environment= would.
        env: Object.freeze<Record<string, string>>(work.private_dir === undefined ? {} : { DEDALO_PRIVATE_DIR: work.private_dir }),
        privateDir,
        privateUid: ownerOf(fs, privateDir),
        fragmentPending,
        processes: draftWorkProcesses(ports, primary?.uid ?? null, work.bun, work.checkout),
      }),
    );
  }
  return out;
}

/** The comm a process gets from an executable: its basename, truncated by the kernel to 15 bytes. */
const COMM_MAX = 15;

/**
 * The running processes of a work system no unit runs (WorkUnit.processes): /proc listed, each
 * pid's status read through the allowlisted door — the account (effective uid) and the draft's bun
 * (Name) — and its working directory resolved: the checkout. A shell of the account sitting in the
 * checkout is not Dédalo (its Name is not bun). null when /proc cannot be listed or the account
 * has no uid here.
 */
export function draftWorkProcesses(ports: Pick<ObservePorts, 'io' | 'fs'>, uid: number | null, bun: string, checkout: string): WorkProcess[] | null {
  if (uid === null) return null;
  const pids = ports.fs.readDir('/proc');
  if (pids === null) return null;
  const comm = basename(bun).slice(0, COMM_MAX);
  const home = ports.fs.realpath(checkout) ?? checkout;
  const found: WorkProcess[] = [];
  for (const entry of pids) {
    if (!/^[1-9][0-9]{0,9}$/.test(entry)) continue;
    const status = ports.io.readProcFile(`/proc/${entry}/status`);
    const identity = status === null ? null : parseStatusIdentity(status);
    if (identity === null || identity.uid !== uid || identity.name !== comm) continue;
    if (ports.fs.realpath(`/proc/${entry}/cwd`) !== home) continue;
    found.push(Object.freeze({ pid: Number(entry), groups: Object.freeze(parseStatusGroups(status as string) ?? []) }));
  }
  return found;
}

/* ── pass 2 ──────────────────────────────────────────────────────────────────────── */

export interface DeclaredOptions {
  /** selinux.ts SelinuxRuleFacts for the restorecon dry run. Default: DEFAULT_RULE_FACTS with mediaLabelable from the mount table. */
  readonly ruleFacts?: SelinuxRuleFacts;
  /** Types httpd_t can search (selinux.home_traverse); default [HOME_TRAVERSE_TYPE] until the EL drill measures more. */
  readonly homeTraverseTypes?: readonly string[];
  /** Ancestors at or above this are not judged. Production '/'. */
  readonly trustRoot?: string;
  /** home.root's widening fact: the most world-readable names listed. */
  readonly worldReadableCap?: number;
}

const WORLD_READABLE_CAP = 20;

/** The declared root write paths pass 2 lstats and judges (spec §3.2 row Declared). */
export function declaredWritePaths(layout: AgentLayout): string[] {
  const paths = [
    layout.state.root,
    layout.agentDir,
    layout.bunBin,
    dirname(layout.bunBin),
    layout.configBase,
    layout.instanceDir,
    dirname(layout.agentUnitPath),
    dirname(layout.sudoersPath),
    dirname(layout.polkitPath),
    layout.host.base,
  ];
  if (layout.web.server === 'nginx') paths.push(dirname(layout.host.nginxMapInclude));
  if (layout.site !== null) {
    paths.push(layout.site.home);
    // …and the v1 pool's own paths and log rotation, every site with v1 (render/logrotate.ts v1LogrotateRenderer).
    if (layout.site.v1 !== null && layout.v1 !== null) {
      paths.push(dirname(layout.site.v1.fpm.poolFile), dirname(layout.site.v1.var.root), dirname(layout.v1.logrotatePath));
    }
    // The home layout's web logs and their rotation (layout.ts webLogBase, render/logrotate.ts).
    if (isHomeLayout(layout)) paths.push(layout.site.webLogsDir, dirname(layout.logrotatePath));
  }
  return [...new Set(paths)];
}

/** Where API v2's `v2.env` is NOW: where its unit reads it, else the old place `provision apply` carries it from (v2_move.ts). ONE answer for what init reports and what it reads (RDA-839). */
export function v2EnvNow(fs: Pick<ObserveFs, 'lstat'>, layout: AgentLayout): string {
  const { newEnv, oldRoot } = v2MovePaths(layout);
  const old = join(oldRoot, 'shared', V2_ENV_FILE_NAME);
  return fs.lstat(newEnv) === null && fs.lstat(old)?.type === 'file' ? old : newEnv;
}

/**
 * v2.env where v2 reads it; or, on a host whose API v2 is still in its old place, what provision.apply —
 * which every api_config item runs after — makes of the old one (v2_move.ts: carried byte for byte, root
 * 0600). Without it init asked for the database account and wrote a second file over a working one.
 */
function v2EnvMeta(fs: ObserveFs, layout: AgentLayout, rootUid: number): SecretFileMeta | null {
  const { newEnv } = v2MovePaths(layout);
  if (v2EnvNow(fs, layout) === newEnv) return secretMeta(fs, newEnv);
  return Object.freeze({ exists: true, uid: rootUid, gid: 0, mode: MODES.v2Env.mode });
}

function secretMeta(fs: ObserveFs, path: string): SecretFileMeta | null {
  const facts = fs.lstat(path);
  if (facts === null) return null;
  // Something that is not a regular file there (a symlink, a directory) is reported as not existing-as-a-file.
  return Object.freeze({ exists: facts.type === 'file', uid: facts.uid, gid: facts.gid, mode: facts.mode });
}

/**
 * The VERSION of the renderer version `current` names, read in that version's REAL directory: the
 * copy is switched whole through the `current` link (coordinator ruling 2026-12-17), and the root
 * read refuses a link on its path. No version serving (none, or a dangling link): null.
 */
function installedRendererVersion(fs: ObserveFs, io: ObservePorts['io'], layout: AgentLayout): string | null {
  const version = fs.realpath(layout.host.mapRendererDir);
  return version === null ? null : io.readRootFile(join(version, MAP_RENDERER_VERSION_FILE));
}

/** The live host map and `_seed.json` that are there (any type: a link there is there too). */
function hostMapFilesOf(fs: ObserveFs, layout: AgentLayout): readonly string[] {
  const { live, seed } = hostMapSeedFiles(layout.host);
  return Object.freeze([live, seed].filter(path => fs.lstat(path) !== null));
}

function stateRootKind(fs: ObserveFs, io: ObservePorts['io'], layout: AgentLayout, rootUid: number): DeclaredFacts['stateRoot'] {
  const facts = fs.lstat(layout.state.root);
  if (facts === null) return 'absent';
  if (facts.type !== 'dir') return 'foreign';
  // RCY-102: the state root is root's (STATE_TREE_OWNERSHIP): one another account owns — the
  // account that held the home, planting `dedalo` or `dedalo_publication` before init — is never
  // taken over, empty or not.
  if (facts.uid !== 0 && facts.uid !== rootUid) return 'foreign';
  const entries = fs.readDir(layout.state.root) ?? [];
  if (entries.length === 0) return 'ours';
  return io.readRootFile(layout.state.marker) === markerContent(layout.instance) ? 'ours' : 'foreign';
}

/**
 * RCY-102: the code tree's names root removes or renames (agent_dir, its `.dedalo-init.new` and
 * `.dedalo-init.prev`) that exist and are not root's. The account that held the home before init
 * could have planted any of them (or the relocated `dedalo_host_agent`); compare blocks on them.
 */
export function agentTreeStrangersOf(fs: ObserveFs, agentDir: string, rootUid: number): DeclaredFacts['agentTreeStrangers'] {
  return Object.freeze(
    [agentDir, newPathOf(agentDir), prevPathOf(agentDir)].flatMap(path => {
      const facts = fs.lstat(path);
      return facts !== null && facts.uid !== 0 && facts.uid !== rootUid ? [Object.freeze({ path, uid: facts.uid })] : [];
    }),
  );
}

/** World-readable regular files at depth ≤ 2 under `home`, relative names, sorted; never following links. */
function worldReadableFiles(fs: ObserveFs, home: string): string[] {
  const out: string[] = [];
  const visit = (dir: string, prefix: string, depth: number) => {
    for (const name of fs.readDir(dir) ?? []) {
      const path = join(dir, name);
      const facts = fs.lstat(path);
      if (facts === null) continue;
      const relative = prefix === '' ? name : `${prefix}/${name}`;
      if (facts.type === 'file' && (facts.mode & 0o004) !== 0) out.push(relative);
      else if (facts.type === 'dir' && depth < 2) visit(path, relative, depth + 1);
    }
  };
  visit(home, '', 1);
  return out.sort();
}

function observeHome(layout: AgentLayout, facts: HostFacts, ports: DeclaredPorts, options: DeclaredOptions): DeclaredFacts['home'] {
  const { fs, exec } = ports;
  const site = layout.site;
  if (site === null) {
    return Object.freeze({
      facts: null,
      fsType: null,
      topEntries: Object.freeze([]),
      homeOf: Object.freeze([]),
      poolRefs: Object.freeze([]),
      layoutDirs: Object.freeze({ '.bun': null, host_agent: null, dedalo: null, logs: null }),
      traversable: null,
      worldReadable: Object.freeze([]),
      worldReadableCount: 0,
    });
  }
  const home = site.home;
  const homeFacts = fs.lstat(home);
  const isDir = homeFacts?.type === 'dir';
  const topEntries = isDir
    ? (fs.readDir(home) ?? []).flatMap(name => {
        const entry = fs.lstat(join(home, name));
        return entry === null ? [] : [Object.freeze({ name, uid: entry.uid })];
      })
    : [];
  const inside = (value: string) => value === home || value.startsWith(`${home}/`);
  const poolRefs: string[] = [];
  for (const install of facts.fpm) {
    for (const pool of install.pools) {
      for (const key of POOL_PATH_KEYS) {
        const value = poolValues(pool)[key];
        if (value !== undefined && inside(value)) poolRefs.push(`${pool.file || install.poolDir}: [${pool.name}] ${key} = ${value}`);
      }
    }
  }
  let traversable: boolean | null = null;
  if (enabled(facts.selinux.mode)) {
    let label = facts.selinux.labels.get(home) ?? null;
    if (label === null && homeFacts !== null) label = parseStatContext(must(exec.selinuxLabel([home]), 'stat -c %C').stdout).get(home) ?? null;
    const searchable = options.homeTraverseTypes ?? [HOME_TRAVERSE_TYPE];
    traversable = (label !== null && searchable.includes(label)) || facts.selinux.booleans.httpd_enable_homedirs === true;
  }
  const world = isDir ? worldReadableFiles(fs, home) : [];
  const cap = options.worldReadableCap ?? WORLD_READABLE_CAP;
  return Object.freeze({
    facts: homeFacts,
    fsType: mountOf(home, facts.mounts)?.fsType ?? null,
    topEntries: Object.freeze(topEntries),
    homeOf: Object.freeze(facts.accounts.users.filter(user => user.home === home).map(user => user.name)),
    poolRefs: Object.freeze(poolRefs),
    layoutDirs: Object.freeze({
      '.bun': fs.lstat(join(home, '.bun')),
      host_agent: fs.lstat(join(home, 'host_agent')),
      dedalo: fs.lstat(join(home, 'dedalo')),
    }),
    traversable,
    worldReadable: Object.freeze(world.slice(0, cap)),
    worldReadableCount: world.length,
  });
}

function observeSiblings(layout: AgentLayout, ports: DeclaredPorts): Sibling[] {
  const own = join(layout.configBase, `${layout.instance}.json`);
  const siblings: Sibling[] = [];
  for (const path of ports.listDeclarations(layout.configBase)) {
    if (path === own || path === layout.declarationPath) continue;
    const text = ports.io.readRootFile(path);
    if (text === null) continue;
    try {
      // Facts only: an untrusted or unparseable sibling is REFUSED by cli.ts siblingProblems (run.ts), not here.
      siblings.push(Object.freeze({ source: path, layout: parseDeclaration(JSON.parse(text), path).layout }));
    } catch {
      // see above
    }
  }
  return siblings;
}

/** DeclaredFacts for one derived layout (spec §3.1). */
/**
 * The agent's access to a SHARED media root (media_access.ts): its identity is the unit's — the
 * account, Group= (the engine group on a unix listener, else the account's own group) and the
 * supplementary groups, plus what the group database gives the account. The kernel is asked (the
 * accessAs door) only when the account and every group it runs under already exist; before that
 * the permission bits are exact.
 */
function observeMediaAccess(layout: AgentLayout, facts: HostFacts, ports: DeclaredPorts): MediaAccess | null {
  if (layout.media.mode !== 'shared' || layout.media.root === null) return null;
  const root = ports.fs.realpath(layout.media.root);
  if (root === null) return null;
  const { users, groups } = facts.accounts;
  const user = layout.identity.agentUser;
  const account = users.find(row => row.name === user) ?? null;
  const unit = agentUnitGroups(layout);
  const primary = unit.group ?? groups.find(row => row.gid === account?.gid)?.name ?? null;
  const held = groups.filter(row => row.members.includes(user)).map(row => row.name);
  const named = [...new Set([...unit.supplementary, ...held])].filter(name => name !== primary);
  const gidOf = (name: string | null) => groups.find(row => row.name === name)?.gid ?? null;
  const gids = [primary, ...named].map(gidOf).filter((gid): gid is number => gid !== null);
  const askable = account !== null && primary !== null && [primary, ...named].every(name => gidOf(name) !== null);
  return Object.freeze(
    judgeMediaAccess(root, { uid: account?.uid ?? null, gids }, {
      lstat: path => ports.fs.lstat(path),
      asAgent: askable
        ? (level) => {
            // The door judges every value before it spawns and THROWS on a path it does not take
            // (a space, an accent: realpath of a linked media root gave one, and every init run
            // died here). This item never blocks: the level is reported as not judged.
            try {
              return ports.exec.accessAs({ user, group: primary, groups: named, path: level.path, need: level.need }).code === 0;
            } catch (error) {
              return { unaskable: stripControls(error instanceof Error ? error.message : String(error)).replace(/^exec: /, '') };
            }
          }
        : null,
    }),
  );
}

/**
 * The WEB SERVER's reach of a shared media root (media_access.ts header): its account as the web
 * server itself names it (`-S` User:, nginx `user`), its primary group and every group the group
 * database gives it; `search` at every level; the kernel asked as that identity where the bits
 * say no (an access list counts). Null when the account is not known or not in the account
 * database (nothing can be asked as it, and nothing is guessed).
 */
function observeMediaWebAccess(layout: AgentLayout, facts: HostFacts, ports: DeclaredPorts): DeclaredFacts['mediaWebAccess'] {
  const root = sharedMediaRoot(layout, ports);
  const who = webIdentity(facts, mediaWebUser(layout, facts));
  if (root === null || who === null) return null;
  const access = judgeMediaAccess(root, { uid: who.uid, gids: who.gids }, { lstat: path => ports.fs.lstat(path), asAgent: who.primary === null ? null : askedAs(ports, who.user, who.primary, who.named) }, 'search');
  return Object.freeze({ ...access, user: who.user });
}

/**
 * The account that serves the shared media: a media backend's (layout.ts media.backend — the work
 * instance's own backend reads them), else the web server's. Never the host web server's on a
 * backend host: it is, by design, in no instance group (E4), and init must not propose an ACL
 * that would hand it the instance's tree.
 */
export function mediaWebUser(layout: AgentLayout, facts: HostFacts): string | null {
  return layout.media.backend?.user ?? facts.web.runUser;
}

/** A shared media root as it resolves, or null (another mode, no root, or the mount itself is missing). */
function sharedMediaRoot(layout: AgentLayout, ports: DeclaredPorts): string | null {
  if (layout.media.mode !== 'shared' || layout.media.root === null) return null;
  return ports.fs.realpath(layout.media.root);
}

/** The web server's account as the account database has it: its uid, primary group and every group that lists it. */
function webIdentity(facts: HostFacts, user: string | null): { user: string; uid: number; primary: string | null; named: string[]; gids: number[] } | null {
  const { users, groups } = facts.accounts;
  const account = users.find(row => row.name === user);
  if (user === null || account === undefined) return null;
  const member = groups.filter(row => row.members.includes(user) && row.gid !== account.gid);
  return { user, uid: account.uid, primary: groups.find(row => row.gid === account.gid)?.name ?? null, named: member.map(row => row.name), gids: [account.gid, ...member.map(row => row.gid)] };
}

/**
 * The kernel asked as one identity (exec door accessAs). The door judges every value before it
 * spawns and THROWS on a path it does not take (a space, an accent): reported as not askable,
 * never an abort.
 */
function askedAs(ports: DeclaredPorts, user: string, group: string, groups: readonly string[]): NonNullable<Parameters<typeof judgeMediaAccess>[2]['asAgent']> {
  return level => {
    try {
      return ports.exec.accessAs({ user, group, groups: [...groups], path: level.path, need: level.need }).code === 0;
    } catch (error) {
      return { unaskable: stripControls(error instanceof Error ? error.message : String(error)).replace(/^exec: /, '') };
    }
  };
}

export function observeDeclared(layout: AgentLayout, facts: HostFacts, ports: DeclaredPorts, options: DeclaredOptions = {}): DeclaredFacts {
  const { fs, io, exec } = ports;
  const trustRoot = options.trustRoot ?? '/';
  const rootUid = facts.accounts.users.find(user => user.name === 'root')?.uid ?? 0;

  const paths = new Map<string, PathFacts>();
  const ancestorProblems = new Map<string, readonly AncestorProblem[]>();
  for (const path of declaredWritePaths(layout)) {
    const found = fs.lstat(path);
    if (found) paths.set(path, found);
    // Judged per path (a fresh set): compare names every path a bad ancestor puts at risk.
    const problems = path === trustRoot ? [] : judgeAncestorsLocal(path, trustRoot, p => fs.lstat(p), rootUid, new Set());
    if (problems.length > 0) ancestorProblems.set(path, Object.freeze(problems));
  }
  // SEC7-174: also judge site.home's ancestors even if site.home is not yet created.
  if (layout.site?.home !== undefined && !ancestorProblems.has(layout.site.home)) {
    const home = layout.site.home;
    const problems = home === trustRoot ? [] : judgeAncestorsLocal(home, trustRoot, p => fs.lstat(p), rootUid, new Set());
    if (problems.length > 0) ancestorProblems.set(home, Object.freeze(problems));
  }

  const agentFacts = fs.lstat(layout.agentDir);
  const agentTreeStrangers = agentTreeStrangersOf(fs, layout.agentDir, rootUid);
  const previousTree = fs.lstat(prevPathOf(layout.agentDir));
  const agentTreeUnconfirmed = previousTree?.type === 'dir' && previousTree.uid === rootUid;
  const agentTreeDigest = agentFacts?.type === 'dir' ? treeDigest(layout.agentDir, ports.treeReader) : null;

  // The pinned Bun runs only when it passes the trust law (root runs it).
  const bunFacts = fs.lstat(layout.bunBin);
  const bunTrusted =
    bunFacts !== null &&
    bunFacts.type === 'file' &&
    trustProblem(bunFacts, rootUid) === null &&
    judgeAncestorsLocal(layout.bunBin, trustRoot, p => fs.lstat(p), rootUid, new Set()).length === 0;
  const bunResult = bunTrusted ? exec.bunVersion(layout.bunBin) : null;
  const bunVersion = bunResult !== null && bunResult.code === 0 ? bunResult.stdout.trim() || null : null;

  const siblings = observeSiblings(layout, ports);

  // SELinux: what restorecon would change on our targets (existing ones only).
  let selinuxPending: DeclaredFacts['selinuxPending'] = [];
  if (enabled(facts.selinux.mode) && facts.selinux.tools.restorecon) {
    const mediaMount = layout.media.root === null ? null : mountOf(layout.media.root, facts.mounts);
    const ruleFacts = options.ruleFacts ?? {
      ...DEFAULT_RULE_FACTS,
      mediaLabelable: mediaMount === null || !isNetworkFs(mediaMount.fsType) || mediaMount.seclabel,
      equivalences: facts.selinux.equivalences,
    };
    const targets: RestoreconTarget[] = restoreconTargets(layout, ruleFacts).filter(target => fs.lstat(target.path) !== null);
    if (targets.length > 0) selinuxPending = Object.freeze(parseRestoreconDryRun(must(exec.restorecon(targets, true), 'restorecon -n').stdout));
  }

  const renderer = parseRendererVersion(installedRendererVersion(fs, io, layout));

  let hostState: HostState | null = null;
  let planned: DeclaredFacts['plan'] = null;
  hostState = ports.observeHost(layout, siblings);
  try {
    // The token's fingerprint as cli.ts's apply renders it: a converged host plans nothing.
    planned = Object.freeze(plan(layout, hostState, renderFacts(layout, path => io.readRootFile(path))));
  } catch (error) {
    if (!(error instanceof PlanRefused)) throw error;
    planned = error;
  }

  return Object.freeze({
    paths,
    ancestorProblems,
    agentTreeDigest,
    agentTreeStrangers,
    agentTreeUnconfirmed,
    bunVersion,
    siblings: Object.freeze(siblings),
    stateRoot: stateRootKind(fs, io, layout, rootUid),
    home: observeHome(layout, facts, ports, options),
    mediaAccess: observeMediaAccess(layout, facts, ports),
    mediaWebAccess: observeMediaWebAccess(layout, facts, ports),
    selinuxPending,
    hostShared: Object.freeze({
      group: facts.accounts.groups.some(group => group.name === PUBHOST_GROUP),
      locks: fs.lstat(layout.host.locksDir),
      nginxMap: fs.lstat(layout.host.nginxMapDir),
      mapInclude: fs.lstat(layout.host.nginxMapInclude),
      hostMap: hostMapFilesOf(fs, layout),
      renderer: renderer === null ? null : Object.freeze({ grammar: renderer.grammar, digest: renderer.digest }),
      anyHomeBound: layout.homeBound || anySiblingHomeBound(siblings),
    }),
    apiConfig: Object.freeze({
      v2: v2EnvMeta(fs, layout, rootUid),
      // No v1 tree on a v2-only instance: nothing to look at.
      v1: layout.v1 === null ? null : secretMeta(fs, join(layout.v1.dirs.shared, 'server_config_api.php')),
    }),
    hostState,
    plan: planned,
    agentUnit: exec.unitState(layout.agentUnitName),
    v2Unit: exec.unitState(layout.v2.unit),
  });
}
