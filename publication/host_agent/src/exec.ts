/**
 * THE ONLY SPAWNER. Every child process the agent starts is one of the nine named
 * commands below; no exported function takes a free argv. tests/exec.test.ts fails when
 * any other file under src/ spawns. Four more closed sets follow, none reached by a route:
 * rendererExec() (the root host-map oneshot, spec §13.5), fapolicydExec() (provision apply's
 * fapolicyd rule load), and the root-run provisioner's provisionExec() and initExec() (src/provision/;
 * contracts in src/provision/exec_contract.ts): same law, their own fixed root PATH.
 *
 * - ABSOLUTE BINARIES, NEVER A PATH LOOKUP: sudo, systemctl, id and the configtest binary are
 *   the constants below; PHP_BIN is absolute by config law. The configtest
 *   binary is the provisioner's pick from the closed WEB_CONFIGTEST_CANDIDATES[server], rechecked here.
 *   A drill that wants stand-ins puts them AT these paths (the live drill: inside the CI-image
 *   container or a private mount namespace), never earlier on PATH: PATH is not consulted.
 * - A FIXED child environment: nothing of the agent's own environment (its token
 *   included) reaches a child.
 * - PUSHED RELEASE CODE NEVER RUNS AS THE AGENT. The v2 scratch boot repoints
 *   `links/scratch` of the API v2 tree (config.V2_ROOT) at the release under test and `systemctl start`s the
 *   rendered template instance `<V2_UNIT>-scratch@<slot>.service` (polkit: start/stop only,
 *   render/unit_v2.ts): the release runs as the v2 user in v2's sandbox, with v2.env read
 *   by systemd. Never a child of this process — the agent uid owns rules/ (root parses it
 *   at configtest), holds the TLS key and the bearer and starts root's oneshots; a release
 *   running as it would hold them too (spec §2.5). The agent config carries no Bun path at all
 *   (tests/exec.test.ts pins it).
 * - Every path argument is confined by realpath to the agent's own trees; the v2
 *   scratch boot accepts ONLY a directory directly under the API v2 tree's releases/ —
 *   the committed, not-yet-recorded, not-yet-promoted release src/releases/install.ts health-checks before
 *   the swap. Never staging/: it is agent-only (layout.ts MODES), so the v2 user the scratch
 *   unit runs as could not read it.
 * - Short commands are killed after COMMAND_TIMEOUT_MS; their output is capped.
 * - IMPORTING THIS MODULE DOES NOT RESOLVE THE AGENT'S CONFIGURATION: `createExec` takes
 *   it as an argument, and only `realExec()`/`setExecForTests()` load src/config.ts, lazily.
 *   A root-run tool on a host with no agent env file can import the names below.
 */

import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import type { AgentConfig } from './config';
import { ConflictError, HostActionFailedError, ValidationError } from './errors';
import { mediaChain } from './media/web_access';
import type {
  AccessRequest,
  AdminProvisionRequest,
  ExecResult,
  FapolicydExec,
  GrantsRequest,
  InitExec,
  PairInvocation,
  ProvisionExec,
  PublicProbeRequest,
  RestoreconTarget,
  SemanageKind,
  UninstallExec,
} from './provision/exec_contract';
import {
  APACHE_MODULES,
  BUN_ASSETS,
  CANDIDATE_UNIT_PATTERNS,
  DATABASE_CREATE_OPTIONS,
  DATABASE_NAME,
  FAPOLICYD_PROBE_TIMEOUT_MS,
  MARIADB_ACCOUNTS_STATEMENT,
  MARIADB_CLIENT_CANDIDATES,
  MARIADB_CONNECT_SECONDS,
  MARIADB_DATABASES_STATEMENT,
  MARIADB_DOOR_GRAMMARS,
  MARIADB_GRANTS_STATEMENT,
  MARIADB_GRANTS_TIMEOUT_MS,
  MARIADB_HOST_PART,
  MARIADB_LOCAL_HOST,
  MARIADB_OPTION_FILE,
  MARIADB_OPTION_STALE_MS,
  NOLOGIN_SHELLS,
  PAIR_NAME_PATTERN,
  PAIR_TIMEOUT_MS,
  PUBLIC_PROBE_ADDRESS_PATTERN,
  PUBLIC_PROBE_CONNECT_SECONDS,
  PUBLIC_PROBE_CURL,
  PUBLIC_PROBE_MAX_SECONDS,
  PUBLIC_PROBE_PATH_PATTERN,
  PUBLIC_PROBE_TIMEOUT_MS,
  PUBLIC_PROBE_WRITE_OUT,
  RETIRED_SUFFIX,
  SCRATCH_INSTANCE_PATTERN,
  SELINUX_BOOLEANS,
  SELINUX_MODULE_FILE,
  SELINUX_MODULE_NAME,
  SELINUX_MODULE_PRIORITY,
  SELINUX_READ_ONLY_BOOLEANS,
  UNIT_SHOW_PROPERTIES,
  WORK_UNIT_PATTERN,
} from './provision/exec_contract';
import {
  ABSOLUTE_PATH_PATTERN,
  APACHE_DUMP_CANDIDATES,
  DOMAIN_PATTERN,
  dedicatedEngineGroup,
  ENGINE_GROUP_SUFFIX,
  FAGENRULES,
  FAPOLICYD_CLI,
  FAPOLICYD_UNIT,
  FORBIDDEN_V1_USERS,
  FPM_BIN_PATTERN,
  HOST_MAP_UNIT,
  INSTANCE_PATTERN,
  isBackendHttpd,
  isConfigtestBinary,
  PHP_CLI_PATTERN,
  PUBHOST_GROUP,
  RULES_UNIT_PREFIX,
  UNIT_NAME_PATTERN,
  UNIX_NAME_PATTERN,
  V2_SCRATCH_SLOT_PATTERN,
  V2_SCRATCH_SLOTS,
  V2_SCRATCH_TEMPLATE_SUFFIX,
  v2ScratchSocket,
  v2SocketGroup,
  WEB_CONFIGTEST_CANDIDATES,
  WEB_SERVER_ACCOUNTS,
} from './provision/layout';
import { rootProgramProblem } from './provision/root_program';
// TYPE-ONLY (erased): exec.ts is in the ROOT-run closures (host_map_main.ts, audit_rotate_main.ts;
// MAP_RENDERER_FILES / AUDIT_ROTATOR_FILES pin them), so it value-imports no new module.
import type { PathEntry, SocketOwnership } from './releases/listeners';

/** The contracts are src/provision/exec_contract.ts's (zero-dependency); re-exported for the existing importers. */
export type { ExecResult, FapolicydExec, InitExec, PairInvocation, ProvisionExec, RestoreconTarget, SemanageKind };

/**
 * What the orphan sweep did: the slot units it stopped, and the listed units that are no slot — an
 * instance an agent from before the socket ruling (RCZ-049) started on a port — which the polkit
 * grant does not let it touch (`outOfBand`: root's, `provision apply` plan.ts `scratch-clear`).
 */
export interface ScratchSweep {
  readonly stopped: readonly string[];
  readonly outOfBand: readonly string[];
}

/** One `<v2 unit>-scratch@<instance>.service` systemd lists: a slot (0-3), or a legacy port instance (slot null). */
export interface ScratchInstance {
  readonly unit: string;
  readonly slot: number | null;
}

/**
 * The scratch instances of `v2Unit` in a `systemctl list-units --plain --no-legend` listing (the
 * first column), unique, sorted by name: a SLOT (V2_SCRATCH_SLOT_PATTERN, the polkit grant's) or a
 * LEGACY port instance (1-5 digits without a leading zero — SCRATCH_INSTANCE_PATTERN, what root
 * clears); anything else is not ours and is not listed. Shared by the agent's sweep and `provision
 * apply`'s observation, so the two read one listing the same way.
 */
export function listedScratchInstances(listing: string, v2Unit: string): ScratchInstance[] {
  const prefix = `${v2Unit}${V2_SCRATCH_TEMPLATE_SUFFIX}`;
  const shape = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([0-9]{1,5})\\.service$`);
  const units = [...new Set(listing.split('\n').map(line => line.trim().split(/\s+/)[0] ?? ''))].sort();
  return units.flatMap((unit): ScratchInstance[] => {
    const name = shape.exec(unit)?.[1];
    if (name === undefined) return [];
    if (V2_SCRATCH_SLOT_PATTERN.test(name)) return [{ unit, slot: Number(name) }];
    return SCRATCH_INSTANCE_PATTERN.test(unit) ? [{ unit, slot: null }] : [];
  });
}

/** A started scratch unit. stop() is idempotent; a failed stop throws (a release must not keep serving unseen). */
export interface ScratchProcess {
  readonly unit: string;
  stop(): Promise<void>;
}

export interface Exec {
  webConfigtest(): Promise<ExecResult>;
  webReload(): Promise<ExecResult>;
  /**
   * RCZ-198: after a reload that returned 0, is WEB_UNIT still up? `systemctl is-active --quiet
   * <WEB_UNIT>` — unprivileged, no grant. The transaction's active poll (rules/txn.ts) runs it, so a
   * server the reload killed (with the media backend: the WORK instance's own httpd) is reported
   * `reload_failed` with `active: false` and the reload marker stays. Bounded per call by
   * ACTIVE_CHECK_TIMEOUT_MS.
   */
  webActive(): Promise<boolean>;
  /** The active poll's wait (no spawn). */
  sleep(ms: number): Promise<void>;
  v2Restart(): Promise<ExecResult>;
  /**
   * `systemctl stop <V2_UNIT>` — polkit grants `stop` of the agent's OWN v2 unit only (owner ruling
   * 2026-12-16, RCZ-199): a first release that fails its health check is stopped BEFORE `current` is
   * unlinked, so no refused release keeps serving from a removed tree.
   */
  v2Stop(): Promise<ExecResult>;
  phpLint(file: string): Promise<ExecResult>;
  /** Boot the committed release `releaseDir` as `<V2_UNIT>-scratch@<slot>.service` (slot 0-3: polkit's grant). */
  v2ScratchBoot(releaseDir: string, slot: number): Promise<ScratchProcess>;
  /**
   * RCX-267: stop every `<V2_UNIT>-scratch@<slot>.service` systemd still lists (an agent killed
   * between a scratch start and its stop leaves one running from releases/<id>). Read with an
   * unprivileged `systemctl list-units --all`, stopped through the polkit start/stop pair — which
   * grants the slots ONLY (render/polkit.ts), so the sweep asks for nothing else: a listed legacy
   * port instance (an agent from before RCZ-049) is answered in `outOfBand`, untouched — root's to
   * clear (`provision apply` does: plan.ts `scratch-clear`), never a refusal of the install. A
   * failed stop of a slot unit throws `scratch_stop_failed`. Called before a release dir is swept,
   * so no orphan of ours runs from a removed tree.
   */
  v2ScratchStopOrphans(): Promise<ScratchSweep>;
  /**
   * RCY-104 (RCZ-049): who answered on `unit`'s socket — the uid `unit` (V2_UNIT or one of its slot
   * instances) runs as (`systemctl show --property=User --value`, then `id -u`) and the lstat of its
   * socket and of every directory up to `/` (socketChain). The socket path is DERIVED from the unit
   * (V2_SOCKET, layout.ts v2ScratchSocket), never passed. Read-only and unprivileged;
   * releases/listeners.ts judges it.
   */
  v2SocketOwnership(unit: string): Promise<SocketOwnership>;
  /**
   * `systemctl start dedalo-pubhost-map.service` — no argument (spec §13.5): the root oneshot
   * renders the host-wide nginx map from every contribution; polkit grants exactly this pair.
   */
  startHostMap(): Promise<ExecResult>;
  /**
   * `systemctl start dedalo-pubhost-rules-<instance>.service` — no argument (SEC7-008/042/044):
   * root's rules-apply oneshot re-validates the staged include and reloads the web server.
   */
  startRulesApply(): Promise<ExecResult>;
  /**
   * C10 (all VMs): `getfacl --absolute-names --numeric -- <path>…` — the access lists the media
   * probe needs to compute what the kernel answers the web server's account (media/web_access.ts).
   * Only paths of the configured media root's chain (web_access.ts mediaChain of its real path):
   * no route passes a path. null: getfacl is not installed (the `acl` package, which setfacl is
   * part of, is absent — so no access list was set with it).
   */
  mediaAccessLists(paths: readonly string[]): Promise<ExecResult | null>;
}

/** The access-list reader (the `acl` package, the same path on Debian, Ubuntu and EL). */
export const GETFACL = '/usr/bin/getfacl';

export const SUDO = '/usr/bin/sudo';
export const SYSTEMCTL = '/usr/bin/systemctl';
/** THE one definition lives in src/provision/layout.ts (the provisioner's trust check and sudoers rule name it). */
export { isConfigtestBinary, V2_SCRATCH_TEMPLATE_SUFFIX, WEB_CONFIGTEST_CANDIDATES };

export const CHILD_PATH = '/usr/local/bin:/usr/bin:/bin';
export const COMMAND_TIMEOUT_MS = 60_000;
/**
 * RCZ-294: one `systemctl is-active` of the active poll is bounded by THIS, not COMMAND_TIMEOUT_MS:
 * a poll runs RELOAD_ACTIVE_POLL.count + 1 of them (plus one after a roll back's restart), so a
 * 60 s bound each put the root renderer's worst case (~1,600 s) far past its TimeoutStartSec.
 */
export const ACTIVE_CHECK_TIMEOUT_MS = 5_000;
/**
 * The agent's own wait on `systemctl start` of one of root's oneshots (the rules applier, the host
 * map renderer): above the unit's TimeoutStartSec= (600 s, render/host_map_unit.ts) plus the 90 s
 * systemd then gives it to stop. Cut at COMMAND_TIMEOUT_MS, the agent answered `reload_failed` for a
 * run root was still finishing. The whole chain — engine > agent > unit > worst case — is held by
 * test/unit/publication_host_timeout_nesting.test.ts.
 */
export const ROOT_UNIT_START_WAIT_MS = 700_000;
/** rules/map.ts starts the renderer at most this many times for one rules.map. */
export const HOST_MAP_STARTS = 2;
const OUTPUT_CAP = 64 * 1024;

export interface SpawnOptions {
  readonly cwd?: string;
  readonly env: Record<string, string>;
  /** The spawn's kill bound; default COMMAND_TIMEOUT_MS. */
  readonly timeoutMs?: number;
  /** Optional privilege drop (uid/gid) for root-run configtest over media-backend configs. */
  readonly uid?: number;
  readonly gid?: number;
}

/** HOW a named command is started — the seam a gate replaces to observe argv. */
export interface Spawner {
  run(argv: readonly string[], options: SpawnOptions): Promise<ExecResult>;
}

function cap(text: string): string {
  return text.length > OUTPUT_CAP ? `${text.slice(0, OUTPUT_CAP)}\n[truncated]` : text;
}

const bunSpawner: Spawner = {
  async run(argv, options) {
    let child: ReturnType<typeof Bun.spawn>;
    try {
      child = Bun.spawn([...argv], {
        cwd: options.cwd,
        env: options.env,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: options.timeoutMs ?? COMMAND_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        ...(options.uid === undefined ? {} : { uid: options.uid }),
        ...(options.gid === undefined ? {} : { gid: options.gid }),
      });
    } catch (error) {
      // ENOENT/EACCES on the binary itself: the shell's "command not found" code.
      return { code: 127, stdout: '', stderr: `${argv[0]}: ${(error as NodeJS.ErrnoException).code ?? String(error)}` };
    }
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout as ReadableStream).text(),
      new Response(child.stderr as ReadableStream).text(),
      child.exited,
    ]);
    return { code, stdout: cap(stdout), stderr: cap(stderr) };
  },
};

/** The symlink in the API v2 tree's links/ the scratch template unit runs from (layout.ts ApiDirs.scratch). */
export const SCRATCH_LINK = 'scratch';

/** `<V2_UNIT>-scratch@<slot>.service` — the one instance name the polkit rule grants start/stop of. */
export function v2ScratchUnit(v2Unit: string, slot: number): string {
  return `${v2Unit}${V2_SCRATCH_TEMPLATE_SUFFIX}${slot}.service`;
}

/** Every slot, ascending (layout.ts V2_SCRATCH_SLOTS). */
export const SCRATCH_SLOTS: readonly number[] = Object.freeze(Array.from({ length: V2_SCRATCH_SLOTS }, (_, slot) => slot));

/** One lstat, never following a symlink; a missing path is `absent`. */
function lstatEntry(path: string): PathEntry {
  try {
    const stat = lstatSync(path);
    const kind = stat.isSocket() ? 'socket' : stat.isDirectory() ? 'dir' : 'other';
    return { path, kind, uid: stat.uid, mode: stat.mode };
  } catch {
    return { path, kind: 'absent', uid: -1, mode: 0 };
  }
}

/** The socket's lstat and every directory's from its own up to `/`, nearest first (releases/listeners.ts). */
export function socketChain(socket: string): Pick<SocketOwnership, 'socket' | 'chain'> {
  const chain: PathEntry[] = [];
  for (let dir = dirname(socket); ; dir = dirname(dir)) {
    chain.push(lstatEntry(dir));
    if (dir === dirname(dir)) break;
  }
  return { socket: lstatEntry(socket), chain };
}

/** The account lookup v2SocketOwnership resolves a unit's User= with. */
export const ID_BIN = '/usr/bin/id';

function realOrRefuse(path: string, what: string): string {
  try {
    return realpathSync(path);
  } catch {
    throw new ValidationError(`${what} '${path}' does not exist.`);
  }
}

/** The nine named commands, bound to one configuration and one spawner. */
/**
 * `programExists`: whether an optional program (getfacl, the `acl` package) is installed — the
 * host's own answer in production; tests hand both answers to prove each branch hermetically.
 */
export function createExec(
  cfg: AgentConfig,
  spawner: Spawner = bunSpawner,
  programExists: (path: string) => boolean = existsSync,
  readChain: (socket: string) => Pick<SocketOwnership, 'socket' | 'chain'> = socketChain,
): Exec {
  const env = (): Record<string, string> => ({ PATH: CHILD_PATH, LANG: 'C' });
  /** The socket of V2_UNIT or of one of its slot instances — the units v2SocketOwnership may name; null for any other. */
  const ownSocketOf = (unit: string): string | null => {
    if (unit === cfg.V2_UNIT || unit === `${cfg.V2_UNIT}.service`) return cfg.V2_SOCKET;
    const slot = SCRATCH_SLOTS.find(candidate => v2ScratchUnit(cfg.V2_UNIT, candidate) === unit);
    return slot === undefined ? null : v2ScratchSocket(cfg.V2_SOCKET, slot);
  };
  const unitUid = async (unit: string): Promise<number | null> => {
    const shown = await spawner.run([SYSTEMCTL, 'show', '--property=User', '--value', unit], { env: env() });
    const user = shown.code === 0 ? shown.stdout.trim() : '';
    if (!UNIX_NAME_PATTERN.test(user)) return null;
    const id = await spawner.run([ID_BIN, '-u', user], { env: env() });
    const out = id.stdout.trim();
    return id.code === 0 && /^\d{1,10}$/.test(out) ? Number(out) : null;
  };
  return {
    webConfigtest: () => {
      // config.ts already refuses a binary outside the list; rechecked at the one spawn site.
      // A media backend (MEDIA_WEB_CONFIG — layout.ts BACKEND_HTTPD_CANDIDATES): the backend's
      // httpd on its own configuration, `<httpd> -t -f <backend.conf>` — the sudoers rule names
      // exactly that line (render/sudoers.ts).
      if (cfg.MEDIA_WEB_CONFIG !== undefined) {
        if (!isBackendHttpd(cfg.WEB_CONFIGTEST_BIN)) {
          throw new Error(`exec: '${cfg.WEB_CONFIGTEST_BIN}' is not a backend httpd`);
        }
        return spawner.run([SUDO, '-n', cfg.WEB_CONFIGTEST_BIN, '-t', '-f', cfg.MEDIA_WEB_CONFIG], { env: env() });
      }
      if (!isConfigtestBinary(cfg.WEB_SERVER, cfg.WEB_CONFIGTEST_BIN)) {
        throw new Error(`exec: '${cfg.WEB_CONFIGTEST_BIN}' is not a ${cfg.WEB_SERVER} configtest binary`);
      }
      return spawner.run([SUDO, '-n', cfg.WEB_CONFIGTEST_BIN, '-t'], { env: env() });
    },
    webReload: () => spawner.run([SYSTEMCTL, 'reload', cfg.WEB_UNIT], { env: env() }),
    webActive: async () =>
      (await spawner.run([SYSTEMCTL, 'is-active', '--quiet', cfg.WEB_UNIT], { env: env(), timeoutMs: ACTIVE_CHECK_TIMEOUT_MS })).code === 0,
    sleep: (ms: number) => Bun.sleep(ms),
    startHostMap: () => spawner.run([SYSTEMCTL, 'start', `${HOST_MAP_UNIT}.service`], { env: env(), timeoutMs: ROOT_UNIT_START_WAIT_MS }),
    startRulesApply: () => spawner.run([SYSTEMCTL, 'start', `${RULES_UNIT_PREFIX}${cfg.INSTANCE}.service`], { env: env(), timeoutMs: ROOT_UNIT_START_WAIT_MS }),
    v2Restart: () => spawner.run([SYSTEMCTL, 'restart', cfg.V2_UNIT], { env: env() }),
    v2Stop: () => spawner.run([SYSTEMCTL, 'stop', cfg.V2_UNIT], { env: env() }),
    phpLint: async file => {
      const stateRoot = realOrRefuse(cfg.STATE_ROOT, 'STATE_ROOT');
      const real = realOrRefuse(file, 'phpLint file');
      if (!real.startsWith(stateRoot + sep)) {
        throw new ValidationError(`phpLint refuses '${file}': it is not under STATE_ROOT.`);
      }
      // A v2-only host has no PHP: install.ts refuses a v1 release before any lint (api_not_served).
      if (cfg.PHP_BIN === undefined) throw new Error('exec: phpLint on a host without PHP_BIN (it serves v2 only)');
      return spawner.run([cfg.PHP_BIN, '-l', real], { env: env() });
    },
    v2ScratchBoot: async (releaseDir, slot) => {
      // Only the instance's own slots: polkit grants nothing else (RCY-104).
      if (!SCRATCH_SLOTS.includes(slot)) {
        throw new ValidationError(`v2ScratchBoot refuses slot ${slot}: expected one of this instance's scratch slots ${SCRATCH_SLOTS.join(', ')}.`);
      }
      const v2Root = cfg.V2_ROOT;
      const releases = realOrRefuse(join(v2Root, 'releases'), 'v2 releases directory');
      const real = realOrRefuse(releaseDir, 'v2 release directory');
      if (dirname(real) !== releases || !statSync(real).isDirectory()) {
        throw new ValidationError(
          `v2ScratchBoot refuses '${releaseDir}': it is not a directory directly under ${releases}. ` +
            `Only a committed release (releases/<id>) is booted in a scratch slot.`,
        );
      }
      const envFile = cfg.V2_ENV_FILE;
      if (!existsSync(envFile)) {
        throw new ConflictError(`The v2 environment file '${envFile}' does not exist: provision init writes it, or create it by hand (root, 0600).`, 'v2_env_missing');
      }
      // The template unit runs WorkingDirectory=<v2>/links/scratch: repoint it atomically.
      const linksDir = join(v2Root, 'links');
      const link = join(linksDir, SCRATCH_LINK);
      const next = `${link}.next`;
      rmSync(next, { force: true });
      symlinkSync(`../releases/${basename(real)}`, next);
      renameSync(next, link);
      const unit = v2ScratchUnit(cfg.V2_UNIT, slot);
      const started = await spawner.run([SYSTEMCTL, 'start', unit], { env: env() });
      if (started.code !== 0) {
        await spawner.run([SYSTEMCTL, 'stop', unit], { env: env() });
        throw new HostActionFailedError(
          `systemctl start ${unit} exited ${started.code}: ${started.stderr.split('\n')[0] ?? ''}`,
          'scratch_start_failed',
        );
      }
      let stopped = false;
      return {
        unit,
        async stop() {
          if (stopped) return;
          const result = await spawner.run([SYSTEMCTL, 'stop', unit], { env: env() });
          if (result.code !== 0) {
            throw new HostActionFailedError(
              `systemctl stop ${unit} exited ${result.code}: ${result.stderr.split('\n')[0] ?? ''}`,
              'scratch_stop_failed',
            );
          }
          stopped = true;
        },
      };
    },
    mediaAccessLists: async paths => {
      if (cfg.MEDIA_MODE === 'none' || cfg.MEDIA_ROOT === undefined) {
        throw new ValidationError('mediaAccessLists refuses: this host has no media root.');
      }
      const allowed = new Set(mediaChain(realOrRefuse(cfg.MEDIA_ROOT, 'MEDIA_ROOT')));
      for (const path of paths) {
        if (!allowed.has(path)) throw new ValidationError(`mediaAccessLists refuses '${path}': it is not a directory of the media root's chain.`);
      }
      if (paths.length === 0) throw new ValidationError('mediaAccessLists refuses: no path.');
      if (!programExists(GETFACL)) return null;
      return spawner.run([GETFACL, '--absolute-names', '--numeric', '--', ...paths], { env: env() });
    },
    v2ScratchStopOrphans: async () => {
      const pattern = `${cfg.V2_UNIT}${V2_SCRATCH_TEMPLATE_SUFFIX}*.service`;
      const listed = await spawner.run([SYSTEMCTL, 'list-units', '--all', '--plain', '--no-legend', pattern], { env: env() });
      if (listed.code !== 0) {
        throw new HostActionFailedError(
          `systemctl list-units ${pattern} exited ${listed.code}: ${listed.stderr.split('\n')[0] ?? ''}`,
          'scratch_stop_failed',
        );
      }
      const instances = listedScratchInstances(listed.stdout, cfg.V2_UNIT);
      const stopped = instances.filter(({ slot }) => slot !== null).map(({ unit }) => unit);
      const outOfBand = instances.filter(({ slot }) => slot === null).map(({ unit }) => unit);
      for (const unit of stopped) {
        const result = await spawner.run([SYSTEMCTL, 'stop', unit], { env: env() });
        if (result.code !== 0) {
          throw new HostActionFailedError(
            `systemctl stop ${unit} (an interrupted install's scratch) exited ${result.code}: ${result.stderr.split('\n')[0] ?? ''}`,
            'scratch_stop_failed',
          );
        }
      }
      return { stopped, outOfBand };
    },
    v2SocketOwnership: async unit => {
      const socket = ownSocketOf(unit);
      if (socket === null) {
        throw new ValidationError(`v2SocketOwnership refuses '${unit}': not this instance's v2 unit or one of its scratch slots.`);
      }
      return { unitUid: await unitUid(unit), ...readChain(socket) };
    },
  };
}

/** The agent's resolved configuration, loaded on first use (see the header). */
function agentConfig(): AgentConfig {
  return (require('./config') as typeof import('./config')).config;
}

export function realExec(): Exec {
  return createExec(agentConfig());
}

let current: Exec | null = null;

/** Whether a test override may be installed under this NODE_ENV. Only 'test'. */
export function execOverrideAllowed(nodeEnv: string): boolean {
  return nodeEnv === 'test';
}

/** Install a stand-in for the suite; returns the restore. Refuses outside NODE_ENV=test. */
export function setExecForTests(standIn: Exec): () => void {
  const nodeEnv = agentConfig().NODE_ENV;
  if (!execOverrideAllowed(nodeEnv)) {
    throw new Error(`setExecForTests refused: NODE_ENV is '${nodeEnv}', not 'test'.`);
  }
  const previous = current;
  current = standIn;
  return () => {
    current = previous;
  };
}

/** The Exec every route uses: the test stand-in when one is installed, else the real one. */
export function exec(): Exec {
  if (current === null) current = realExec();
  return current;
}

// ─────────────────────────────────────────────────────────────────────────────────────
// THE ROOT MAP RENDERER'S CLOSED SET (src/rules/host_map_main.ts, spec §13.5). The oneshot
// `dedalo-pubhost-map.service` runs as root with no argument and no environment: its only
// spawns are nginx's own configtest, its reload, the active poll after it and — only when that
// poll finds nginx down after a reload that returned 0 — the restart after the roll back
// (src/rules/txn.ts). No sudo (it is root).
// ─────────────────────────────────────────────────────────────────────────────────────

/** nginx's configtest binary (WEB_CONFIGTEST_CANDIDATES.nginx, the one entry) and its unit on Debian and EL alike. */
export const RENDERER_NGINX_BIN = WEB_CONFIGTEST_CANDIDATES.nginx[0] as string;
export const RENDERER_NGINX_UNIT = 'nginx.service';

export interface RendererExec {
  webConfigtest(): Promise<ExecResult>; // [RENDERER_NGINX_BIN,'-t']
  webReload(): Promise<ExecResult>; //     [SYSTEMCTL,'reload','nginx.service']
  webActive(): Promise<boolean>; //        [SYSTEMCTL,'is-active','--quiet','nginx.service']
  webRestart(): Promise<ExecResult>; //    [SYSTEMCTL,'restart','nginx.service']
  /** The active poll's wait (no spawn). */
  sleep(ms: number): Promise<void>;
}

export function rendererExec(spawner: Spawner = bunSpawner): RendererExec {
  const env = (): Record<string, string> => ({ PATH: CHILD_PATH, LC_ALL: 'C' });
  return Object.freeze({
    webConfigtest: () => spawner.run([RENDERER_NGINX_BIN, '-t'], { env: env() }),
    webReload: () => spawner.run([SYSTEMCTL, 'reload', RENDERER_NGINX_UNIT], { env: env() }),
    webActive: async () =>
      (await spawner.run([SYSTEMCTL, 'is-active', '--quiet', RENDERER_NGINX_UNIT], { env: env(), timeoutMs: ACTIVE_CHECK_TIMEOUT_MS })).code === 0,
    webRestart: () => spawner.run([SYSTEMCTL, 'restart', RENDERER_NGINX_UNIT], { env: env() }),
    sleep: (ms: number) => Bun.sleep(ms),
  });
}

export interface RulesApplierExecInput {
  readonly server: 'apache' | 'nginx';
  readonly webUnit: string;
  readonly configtestBin: string;
  readonly backendConfig: string | null;
  readonly backendUid: number | null;
  readonly backendGid: number | null;
}

/** Whether this process can drop through setpriv(1): it is root, and the binary is there. A gate states both answers. */
const canUseSetpriv = (): boolean => process.getuid?.() === 0 && existsSync('/usr/bin/setpriv');

/**
 * Closed executor for `dedalo-pubhost-rules-<instance>.service` (SEC7-008/042/044).
 * In media-backend mode, `configtest` drops privileges to `backendUid`/`backendGid` — never uid 0.
 */
export function rulesApplierExec(input: RulesApplierExecInput, spawner: Spawner = bunSpawner, setpriv: () => boolean = canUseSetpriv): RendererExec {
  const env = (): Record<string, string> => ({ PATH: CHILD_PATH, LC_ALL: 'C' });
  if (
    input.backendConfig !== null &&
    (input.backendUid === null || input.backendUid <= 0 || input.backendGid === null || input.backendGid <= 0)
  ) {
    throw new Error('exec: backendConfig requires positive non-root backendUid and backendGid');
  }
  const baseTestArgv =
    input.backendConfig === null
      ? [input.configtestBin, '-t']
      : [input.configtestBin, '-t', '-f', input.backendConfig];
  const useSetpriv = input.backendConfig !== null && setpriv();
  const testArgv = useSetpriv
    ? ['/usr/bin/setpriv', `--reuid=${input.backendUid}`, `--regid=${input.backendGid}`, '--clear-groups', '--', ...baseTestArgv]
    : baseTestArgv;
  const dropOpts =
    input.backendConfig !== null && !useSetpriv
      ? { uid: input.backendUid as number, gid: input.backendGid as number }
      : {};
  return Object.freeze({
    webConfigtest: () => {
      if (input.backendConfig === null) {
        if (!isConfigtestBinary(input.server, input.configtestBin)) {
          throw new Error(`exec: '${input.configtestBin}' is not a ${input.server} configtest binary`);
        }
      } else if (!isBackendHttpd(input.configtestBin)) {
        throw new Error(`exec: '${input.configtestBin}' is not a backend httpd binary`);
      }
      return spawner.run(testArgv, { env: env(), ...dropOpts });
    },
    webReload: () => spawner.run([SYSTEMCTL, 'reload', input.webUnit], { env: env() }),
    webActive: async () =>
      (await spawner.run([SYSTEMCTL, 'is-active', '--quiet', input.webUnit], { env: env(), timeoutMs: ACTIVE_CHECK_TIMEOUT_MS })).code === 0,
    webRestart: () => spawner.run([SYSTEMCTL, 'restart', input.webUnit], { env: env() }),
    sleep: (ms: number) => Bun.sleep(ms),
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────
// FAPOLICYD'S CLOSED SET (`provision apply`, root only — C7 campaign 2026-11-30): its state, its
// rule compiler (the instance's rule file, fapolicyd_instance.ts) and its trust-source update (after
// the RETIRED trust file went). Three fixed argv, no argument from anyone.
// ─────────────────────────────────────────────────────────────────────────────────────

/** fapolicyd's own CLI, rule compiler and unit (layout.ts: the CLI's presence is the provisioner's "installed" fact). */
export { FAGENRULES, FAPOLICYD_CLI, FAPOLICYD_UNIT };
/** One fapolicyd command's bound (each answers in well under a second; a wedged daemon must not hang root). */
export const FAPOLICYD_COMMAND_TIMEOUT_MS = 60_000;

export function fapolicydExec(spawner: SyncSpawner = provisionSpawner): FapolicydExec {
  const env = { PATH: PROVISION_PATH, LC_ALL: 'C' };
  const options = { env, timeoutMs: FAPOLICYD_COMMAND_TIMEOUT_MS };
  return Object.freeze({
    fapolicydActive: () => spawner.run([SYSTEMCTL, 'is-active', '--quiet', FAPOLICYD_UNIT], options).code === 0,
    fapolicydRulesLoad: () => spawner.run([FAGENRULES, '--load'], options),
    fapolicydRulesLoadBounded: () => spawner.run([FAGENRULES, '--load'], { env, timeoutMs: FAPOLICYD_PROBE_TIMEOUT_MS }),
    fapolicydUpdate: () => spawner.run([FAPOLICYD_CLI, '--update'], options),
    fapolicydRestart: () => spawner.run([SYSTEMCTL, 'try-restart', FAPOLICYD_UNIT], options),
  });
}

/**
 * ROOT'S AUDIT ROTATION SET (audit_rotate_main.ts, owner ruling 2026-12-06 #5): the four attribute
 * flips the rotation needs and nothing else — `chattr -a|+a|-i|+i -- <absolute path>`, the fixed
 * root PATH, bounded. A failure THROWS: a rotation must never go on with the live trail left
 * without +a, or a segment it cannot seal.
 */
export function auditAttrExec(spawner: SyncSpawner = provisionSpawner): { appendOnly(path: string, on: boolean): void; immutable(path: string, on: boolean): void } {
  const options = { env: { PATH: PROVISION_PATH, LC_ALL: 'C' }, timeoutMs: FAPOLICYD_COMMAND_TIMEOUT_MS };
  const flip = (flag: '+a' | '-a' | '+i' | '-i', path: string): void => {
    const result = spawner.run(['chattr', flag, '--', provisionAbsolute('audit attribute target', path)], options);
    if (result.code !== 0) throw new Error(`exec: chattr ${flag} ${path}: ${result.stderr.trim() || `exit ${result.code}`}`);
  };
  return Object.freeze({
    appendOnly: (path: string, on: boolean) => flip(on ? '+a' : '-a', path),
    immutable: (path: string, on: boolean) => flip(on ? '+i' : '-i', path),
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────
// THE PROVISIONER'S CLOSED COMMAND SETS (src/provision/). Used only by the root-run CLI; no
// route reaches them. Same law as the agent's set above: named commands, every argument
// validated before anything spawns (a failure throws `exec: …` and spawns nothing), no free
// argv. They never read the agent's config (tests/provision_exec.test.ts imports this module
// with an empty env). The contracts are src/provision/exec_contract.ts's:
//   - provisionExec(): `provision check|apply`;
//   - initExec():      `provision init` only — the account creators, the socket-group doors, a2enmod,
//                      setsebool and the pairing child exist ONLY there.
// How many commands each holds is exec_contract.ts's to say (tests/init_exec.test.ts holds its
// counts to the sets; this header states none).
// ─────────────────────────────────────────────────────────────────────────────────────

/** A fixed PATH: the provisioner runs as root and never inherits one. */
export const PROVISION_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

export interface SyncSpawnOptions {
  readonly cwd?: string;
  readonly env: Readonly<Record<string, string>>;
  /** Bytes for the child's stdin (only pairAsEngine and mariadbAdminProvision pass any); otherwise stdin is 'ignore'. */
  readonly input?: Uint8Array;
  /**
   * Killed (SIGKILL) after this many ms; the result is then code 124. Both closed sets always
   * pass one (tests/provision_exec.test.ts holds every provisionExec command to it): a command
   * that hangs while init holds the host web lock would otherwise block every agent's map render.
   */
  readonly timeoutMs?: number;
}

/** HOW a provisioner command is started — the seam a gate replaces to observe argv (and stdin). */
export interface SyncSpawner {
  run(argv: readonly string[], options: SyncSpawnOptions): ExecResult;
}

export const provisionSpawner: SyncSpawner = Object.freeze({
  run(argv: readonly string[], options: SyncSpawnOptions): ExecResult {
    try {
      const proc = Bun.spawnSync({
        cmd: [...argv],
        cwd: options.cwd,
        env: { ...options.env },
        stdin: options.input ?? 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs, killSignal: 'SIGKILL' as const }),
      });
      if (proc.exitedDueToTimeout) {
        return { code: 124, stdout: cap(proc.stdout.toString()), stderr: `${argv[0]}: timed out after ${options.timeoutMs} ms` };
      }
      return { code: proc.exitCode ?? -1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
    } catch (error) {
      return { code: 127, stdout: '', stderr: error instanceof Error ? error.message : String(error) };
    }
  },
});

/** What a validator may learn about a path before the spawn — the second seam (lstat, never followed). */
export interface ExecProbe {
  lstat(path: string): { readonly type: 'file' | 'dir' | 'symlink' | 'other'; readonly uid: number; readonly mode: number } | null;
  realpath(path: string): string | null;
}

export const hostProbe: ExecProbe = Object.freeze({
  lstat(path: string) {
    try {
      const stats = lstatSync(path);
      const type = stats.isSymbolicLink() ? 'symlink' : stats.isFile() ? 'file' : stats.isDirectory() ? 'dir' : 'other';
      return { type, uid: stats.uid, mode: stats.mode & 0o7777 } as const;
    } catch {
      return null;
    }
  },
  realpath(path: string): string | null {
    try {
      return realpathSync(path);
    } catch {
      return null;
    }
  },
});

/**
 * The systemctl argument for a planned unit: a BARE name is its service (`<unit>.service`); a name
 * ending `.timer` is that timer itself (the audit rotation's `<agent unit>-audit-rotate.timer`,
 * becc9cc4c6). Suffixing the timer too made systemd look for `<…>.timer.service` and refuse the
 * enable on every real host (EL drill 2026-12-07) — the unit gates fake this door.
 *
 * Longer than UNIT_NAME_PATTERN, which is the grammar of a DECLARED unit: the names this package
 * composes put a prefix and a suffix around the instance, and an instance name of 22 characters
 * already passes 64 in the audit timer's. systemd itself takes 255.
 */
const PLANNED_UNIT = /^[A-Za-z0-9][A-Za-z0-9@._-]{0,127}$/;
function provisionUnit(unit: string): string {
  if (!PLANNED_UNIT.test(unit) || unit.endsWith('.service')) {
    throw new Error(`exec: '${unit}' is not a bare unit name (${PLANNED_UNIT.source})`);
  }
  return unit.endsWith('.timer') ? unit : `${unit}.service`;
}

/** A bare unit name that is not a timer and carries no `.service`: a template's stem. */
function provisionBareUnit(unit: string): string {
  if (!UNIT_NAME_PATTERN.test(unit) || unit.endsWith('.service') || unit.endsWith('.timer')) {
    throw new Error(`exec: '${unit}' is not a bare service unit name (${UNIT_NAME_PATTERN.source})`);
  }
  return unit;
}

function provisionAbsolute(label: string, path: string): string {
  if (!ABSOLUTE_PATH_PATTERN.test(path) || path.split('/').includes('..')) {
    throw new Error(`exec: ${label} '${path}' is not a clean absolute path`);
  }
  return path;
}

function provisionName(name: string): string {
  if (!UNIX_NAME_PATTERN.test(name)) throw new Error(`exec: '${name}' is not a unix account name`);
  return name;
}

function realFile(probe: ExecProbe, label: string, path: string): string {
  if (probe.lstat(path)?.type !== 'file') throw new Error(`exec: ${label} '${path}' is not a real file (lstat, never followed)`);
  return path;
}

/**
 * THE ONE PROGRAM THIS SET RUNS FROM A DECLARED PATH (RCX-112): spawned only when it is root's
 * alone — a regular file, root-owned, closed to group/other writes, under directories that are
 * the same all the way up, no link anywhere (provision/root_program.ts). Every other argv[0] in
 * the provisioner's sets is a bare name resolved on PROVISION_PATH or a path matched against the
 * distribution's own directories; a caller cannot widen this one by passing another path.
 */
function rootOnlyProgram(probe: ExecProbe, label: string, path: string): string {
  provisionAbsolute(label, path);
  const problem = rootProgramProblem(path, at => probe.lstat(at));
  if (problem !== null) throw new Error(`exec: ${label} '${path}' is not run as root: ${problem}`);
  return path;
}

function fpmBinary(probe: ExecProbe, bin: string): string {
  if (!FPM_BIN_PATTERN.test(bin)) throw new Error(`exec: '${bin}' is not a PHP-FPM binary (${FPM_BIN_PATTERN.source})`);
  return realFile(probe, 'PHP-FPM binary', bin);
}

function apacheDumpBinary(bin: string): string {
  if (!APACHE_DUMP_CANDIDATES.includes(bin)) {
    throw new Error(`exec: '${bin}' is not an apache dump binary (${APACHE_DUMP_CANDIDATES.join(', ')})`);
  }
  return bin;
}

function nginxBinary(bin: string): string {
  if (!isConfigtestBinary('nginx', bin)) {
    throw new Error(`exec: '${bin}' is not an nginx binary (${WEB_CONFIGTEST_CANDIDATES.nginx.join(', ')})`);
  }
  return bin;
}

function selinuxBoolean(name: string, writable: boolean): string {
  if (!(SELINUX_BOOLEANS as readonly string[]).includes(name)) {
    throw new Error(`exec: '${name}' is not one of the SELinux booleans init reads (${SELINUX_BOOLEANS.join(', ')})`);
  }
  if (writable && (SELINUX_READ_ONLY_BOOLEANS as readonly string[]).includes(name)) {
    throw new Error(`exec: '${name}' is read, never written`);
  }
  return name;
}

/** The SELinux import temp apply writes (spec §5.9): a root-owned regular 0600 file of this one name. */
export const SELINUX_IMPORT_TEMP_NAME = 'selinux.import.dedalo-provision.tmp';

/** Paths for a label command: `min`–`max` clean absolute paths, never '/' itself. */
function labelPaths(label: string, paths: readonly string[], max: number): string[] {
  if (paths.length < 1 || paths.length > max) throw new Error(`exec: ${label} takes 1-${max} paths, got ${paths.length}`);
  return paths.map(path => {
    provisionAbsolute(label, path);
    if (path === '/') throw new Error(`exec: ${label} never names '/'`);
    return path;
  });
}

function joinResults(results: readonly ExecResult[]): ExecResult {
  const failed = results.find(result => result.code !== 0);
  return {
    code: failed?.code ?? 0,
    stdout: results.map(result => result.stdout).join(''),
    stderr: results.map(result => result.stderr).join(''),
  };
}

/**
 * A systemd job (start, restart, reload, daemon-reload). systemd bounds each unit's start and
 * stop by its own TimeoutStartSec/TimeoutStopSec (90 s by default) and a restart is both, so
 * the client gets more than their sum before it is killed: a wedged dbus/polkit, not a slow
 * unit, is what this bound ends.
 */
export const UNIT_JOB_TIMEOUT_MS = 200_000;
/**
 * The SELinux relabel commands (`semanage import`, `restorecon [-R]`): a recursive relabel walks
 * a whole tree (a media root may hold millions of files) and `semanage import` rebuilds the
 * policy, so their bound is long but finite.
 */
export const RELABEL_TIMEOUT_MS = 30 * 60_000;

/**
 * Where `semoduleExtract` makes its one-use directory (`semodule -E` writes into its working
 * directory only): root's tmpfs, 0755 root, never another account's. A gate passes its own.
 */
export const SEMODULE_EXTRACT_BASE = '/run';
/** The extraction directory's prefix (mkdtemp adds six random characters; created 0700). */
export const SEMODULE_EXTRACT_PREFIX = 'dedalo_semodule_extract.';

export function provisionExec(
  spawner: SyncSpawner = provisionSpawner,
  probe: ExecProbe = hostProbe,
  extractBase: string = SEMODULE_EXTRACT_BASE,
): ProvisionExec {
  const run = (argv: readonly string[], timeoutMs: number = COMMAND_TIMEOUT_MS, cwd?: string): ExecResult =>
    spawner.run(argv, { env: { PATH: PROVISION_PATH, LC_ALL: 'C' }, timeoutMs, ...(cwd === undefined ? {} : { cwd }) });
  const priority = String(SELINUX_MODULE_PRIORITY);
  return Object.freeze({
    userId(name: string): number | null {
      const result = run(['id', '-u', provisionName(name)]);
      const out = result.stdout.trim();
      return result.code === 0 && /^\d+$/.test(out) ? Number(out) : null;
    },
    groupId(name: string): number | null {
      const result = run(['getent', 'group', provisionName(name)]);
      const gid = result.stdout.split('\n')[0]?.split(':')[2] ?? '';
      return result.code === 0 && /^\d+$/.test(gid) ? Number(gid) : null;
    },
    userGroups(name: string): { primary: number; all: number[] } | null {
      const account = provisionName(name);
      const primary = run(['id', '-g', account]);
      const all = run(['id', '-G', account]);
      const primaryOut = primary.stdout.trim();
      const allOut = all.stdout.trim().split(/\s+/);
      if (primary.code !== 0 || all.code !== 0 || !/^\d+$/.test(primaryOut) || !allOut.every(gid => /^\d+$/.test(gid))) {
        return null;
      }
      return { primary: Number(primaryOut), all: allOut.map(Number) };
    },
    unitState(unit: string): { enabled: boolean; active: boolean; needsReload: boolean } {
      const name = provisionUnit(unit);
      return {
        enabled: run(['systemctl', 'is-enabled', '--quiet', name]).code === 0,
        active: run(['systemctl', 'is-active', '--quiet', name]).code === 0,
        // Its file changed since systemd loaded it: plan reloads (an interrupted apply's reload, finished).
        needsReload: run(['systemctl', 'show', '--property=NeedDaemonReload', '--value', name]).stdout.trim() === 'yes',
      };
    },
    daemonReload: () => run(['systemctl', 'daemon-reload'], UNIT_JOB_TIMEOUT_MS),
    enableUnit: (unit: string) => run(['systemctl', 'enable', provisionUnit(unit)]),
    // start/restart clear a FAILED unit's start-limit first: a unit that crash-looped into
    // "start-limit-hit" refuses every start until reset-failed ("Start request repeated too quickly"),
    // so the run that FIXED the cause could not bring it back (measured, RHEL 10.2 two-machine drill,
    // 2026-10-09: the agent's EPERM loop, then apply's start exited 1). reset-failed on a healthy unit
    // changes nothing; its own result is not the step's.
    startUnit: (unit: string) => {
      const name = provisionUnit(unit);
      run(['systemctl', 'reset-failed', name]);
      return run(['systemctl', 'start', name], UNIT_JOB_TIMEOUT_MS);
    },
    restartUnit: (unit: string) => {
      const name = provisionUnit(unit);
      run(['systemctl', 'reset-failed', name]);
      return run(['systemctl', 'restart', name], UNIT_JOB_TIMEOUT_MS);
    },
    reloadUnit: (unit: string) => run(['systemctl', 'reload', provisionUnit(unit)], UNIT_JOB_TIMEOUT_MS),
    webConfigtest(bin: string, server: 'apache' | 'nginx'): ExecResult {
      if (!isConfigtestBinary(server, bin)) {
        throw new Error(
          `exec: '${bin}' is not a ${server} configtest binary (${WEB_CONFIGTEST_CANDIDATES[server].join(', ')})`,
        );
      }
      return run([bin, '-t']);
    },
    visudoCheck: (file: string) => run(['visudo', '-cf', provisionAbsolute('sudoers candidate', file)]),
    visudoCheckPolicy: () => run(['visudo', '-c']),
    appendOnly: (file: string) => run(['chattr', '+a', provisionAbsolute('append-only target', file)]),
    // ── 14-24 (spec §2.4) ──
    fpmConfigtest: (bin: string) => run([fpmBinary(probe, bin), '-t']),
    apacheIncludes: (bin: string) => run([apacheDumpBinary(bin), '-t', '-D', 'DUMP_INCLUDES']),
    nginxDump: (bin: string) => run([nginxBinary(bin), '-T']),
    selinuxMode: () => run(['getenforce']),
    semanageLocal(kind: SemanageKind): ExecResult {
      if (kind !== 'fcontext' && kind !== 'port') throw new Error(`exec: semanage kind '${String(kind)}' is not fcontext or port`);
      return run(['semanage', kind, '-l', '-C', '-n']);
    },
    semanageImport(file: string): ExecResult {
      provisionAbsolute('semanage import file', file);
      if (basename(file) !== SELINUX_IMPORT_TEMP_NAME) {
        throw new Error(`exec: the semanage import file must be named ${SELINUX_IMPORT_TEMP_NAME}, not '${basename(file)}'`);
      }
      const facts = probe.lstat(file);
      if (facts?.type !== 'file' || facts.uid !== 0 || facts.mode !== 0o600) {
        throw new Error(`exec: the semanage import file '${file}' must be a root-owned regular 0600 file`);
      }
      return run(['semanage', 'import', '-f', file], RELABEL_TIMEOUT_MS);
    },
    restorecon(targets: readonly RestoreconTarget[], dryRun: boolean): ExecResult {
      labelPaths('restorecon', targets.map(target => target.path), 16);
      const flat = targets.filter(target => !target.recursive).map(target => target.path);
      const deep = targets.filter(target => target.recursive).map(target => target.path);
      const calls: string[][] = [];
      if (flat.length > 0) calls.push(['restorecon', ...(dryRun ? ['-n'] : []), '-v', '--', ...flat]);
      if (deep.length > 0) calls.push(['restorecon', '-R', ...(dryRun ? ['-n'] : []), '-v', '--', ...deep]);
      return joinResults(calls.map(argv => run(argv, RELABEL_TIMEOUT_MS)));
    },
    getsebool: (name: string) => run(['getsebool', selinuxBoolean(name, false)]),
    systemdVersion: () => run(['systemctl', '--version']),
    semanagePortList: () => run(['semanage', 'port', '-l', '-n']),
    selinuxLabel: (paths: readonly string[]) => run(['stat', '-c', '%C %n', '--', ...labelPaths('selinuxLabel', paths, 32)]),
    removeTree(path: string): ExecResult {
      provisionAbsolute('retired tree', path);
      if (!basename(path).endsWith(RETIRED_SUFFIX) || basename(path) === RETIRED_SUFFIX || dirname(path) === '/') {
        throw new Error(`exec: removeTree removes only a '<name>${RETIRED_SUFFIX}' directory, not '${path}'`);
      }
      const facts = probe.lstat(path);
      if (facts?.type !== 'dir' || facts.uid !== 0 || facts.mode !== 0o700) {
        throw new Error(`exec: the retired tree '${path}' must be a root-owned 0700 directory (it is made one first)`);
      }
      // GNU rm walks descriptor-relative and never follows a link; --one-file-system stops at a mount.
      return run(['rm', '-rf', '--one-file-system', '--', path], RELABEL_TIMEOUT_MS);
    },
    semoduleList: () => run(['semodule', '--list-modules=full']),
    semoduleExtract(): { result: ExecResult; text: string | null } {
      provisionAbsolute('semodule extract base', extractBase);
      const dir = mkdtempSync(join(extractBase, SEMODULE_EXTRACT_PREFIX));
      try {
        const result = run(['semodule', '-X', priority, '-E', SELINUX_MODULE_NAME], RELABEL_TIMEOUT_MS, dir);
        let text: string | null = null;
        if (result.code === 0) {
          // What semodule wrote, never followed: a regular file of the one name in our own 0700 directory.
          const file = join(dir, SELINUX_MODULE_FILE);
          const facts = probe.lstat(file);
          if (facts?.type === 'file') text = readFileSync(file, 'utf8');
        }
        return { result, text };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    semoduleInstall(file: string): ExecResult {
      provisionAbsolute('semodule module file', file);
      if (basename(file) !== SELINUX_MODULE_FILE) {
        throw new Error(`exec: the SELinux module file must be named ${SELINUX_MODULE_FILE}, not '${basename(file)}'`);
      }
      const facts = probe.lstat(file);
      if (facts?.type !== 'file' || facts.uid !== 0 || (facts.mode & 0o022) !== 0) {
        throw new Error(`exec: the SELinux module file '${file}' must be a root-owned regular file, not group/other-writable`);
      }
      return run(['semodule', '-X', priority, '-i', file], RELABEL_TIMEOUT_MS);
    },
    semoduleRemove: () => run(['semodule', '-X', priority, '-r', SELINUX_MODULE_NAME], RELABEL_TIMEOUT_MS),
    scratchInstances: (v2Unit: string) =>
      run(['systemctl', 'list-units', '--all', '--plain', '--no-legend', `${provisionBareUnit(v2Unit)}${V2_SCRATCH_TEMPLATE_SUFFIX}*.service`]),
    clearScratchInstance(unit: string): ExecResult {
      if (!SCRATCH_INSTANCE_PATTERN.test(unit)) throw new Error(`exec: '${unit}' is not a v2 scratch instance (${SCRATCH_INSTANCE_PATTERN.source})`);
      const stopped = run(['systemctl', 'stop', unit], UNIT_JOB_TIMEOUT_MS);
      if (stopped.code !== 0) return stopped;
      run(['systemctl', 'reset-failed', unit]);
      return stopped;
    },
    v2SocketGroupCreate: (instance: string, group: string) => run([ENGINE_GROUPADD, '--system', refusedIf(v2SocketGroupProblem(instance, group), group)]),
    v2SocketGroupJoin: (instance: string, group: string, user: string) =>
      run([ENGINE_USERMOD, '-aG', refusedIf(v2SocketGroupProblem(instance, group), group), refusedIf(v2SocketMemberProblem(user), user)]),
  });
}

/**
 * THE v2 SOCKET GROUP DOORS (owner rulings 2026-12-17, Q5/Q11, RCZ-049; provision apply's
 * `group-create` / `group-join`, plan.ts): root creates, or adds to, exactly the group of the
 * instance being applied — `v2SocketGroup(instance)`, the name derive() gives its units — and adds
 * to it only a web server's account (WEB_SERVER_ACCOUNTS): never root, never an instance's own
 * account, never another group, never ANOTHER instance's `_v2sock` (a plan bug, or a declaration
 * aimed at a sibling, cannot put the web server into a group it was not judged for). These doors
 * cannot widen anything but who reaches THIS instance's v2 socket.
 */
export function v2SocketGroupProblem(instance: string, group: string): string | null {
  if (!INSTANCE_PATTERN.test(instance)) return `'${instance}' is not an instance name`;
  const own = v2SocketGroup(instance);
  return group === own ? null : `'${group}' is not instance ${instance}'s v2 socket group (${own})`;
}

export function v2SocketMemberProblem(user: string): string | null {
  return WEB_SERVER_ACCOUNTS.includes(user) ? null : `'${user}' is not a web server account (${WEB_SERVER_ACCOUNTS.join(', ')})`;
}

function refusedIf(problem: string | null, value: string): string {
  if (problem !== null) throw new Error(`exec: ${problem}`);
  return value;
}

/* ── uninstallExec ────────────────────────────────────────────────────────────────── */

/** Accounts and groups no uninstall removes, whatever plan names them. */
const NEVER_REMOVED: readonly string[] = ['root', PUBHOST_GROUP, ...FORBIDDEN_V1_USERS, ...WEB_SERVER_ACCOUNTS];

function removableName(name: string): string {
  if (NEVER_REMOVED.includes(name)) throw new Error(`exec: '${name}' is never removed`);
  return provisionName(name);
}

/** `provision uninstall`'s closed set (exec_contract.ts UninstallExec). */
export function uninstallExec(spawner: SyncSpawner = provisionSpawner): UninstallExec {
  const run = (argv: readonly string[], timeoutMs: number = COMMAND_TIMEOUT_MS): ExecResult =>
    spawner.run(argv, { env: { PATH: PROVISION_PATH, LC_ALL: 'C' }, timeoutMs });
  return Object.freeze({
    stopAndDisable(unit: string): ExecResult {
      const name = provisionUnit(unit);
      const stopped = run(['systemctl', 'stop', name], UNIT_JOB_TIMEOUT_MS);
      if (stopped.code !== 0) return stopped;
      const disabled = run(['systemctl', 'disable', name]);
      run(['systemctl', 'reset-failed', name]);
      return disabled;
    },
    userRemove: (name: string) => run(['/usr/sbin/userdel', removableName(name)]),
    groupRemove: (name: string) => run(['/usr/sbin/groupdel', removableName(name)]),
  });
}

/* ── initExec ─────────────────────────────────────────────────────────────────────── */

/** The pairing child's environment (spec §2.4 row 20): nothing else reaches it (NODE_ENV never). */
const PAIR_ENV_KEY = /^(PATH|HOME|LC_ALL|DEDALO_[A-Z0-9_]+)$/;
/** The service token's shape (base64url, layout.ts SERVICE_TOKEN_BYTES → 43 chars). Never echoed. */
const PAIR_TOKEN = /^[A-Za-z0-9_-]{32,256}$/;
/** The pairing script, relative to the work checkout. */
export const PAIR_SCRIPT = 'scripts/publication_host_pair.ts';
/** Debian-family marker: a2enmod/a2dismod exist only there (spec §2.4 rows 16-17). */
const DEBIAN_MARKER = '/etc/debian_version';

function nologinShell(shell: string): string {
  if (!(NOLOGIN_SHELLS as readonly string[]).includes(shell)) {
    throw new Error(`exec: shell '${shell}' is not a nologin shell (${NOLOGIN_SHELLS.join(', ')})`);
  }
  return shell;
}

function apacheModules(probe: ExecProbe, mods: readonly string[]): string[] {
  if (mods.length === 0) throw new Error('exec: no Apache module named');
  if (new Set(mods).size !== mods.length) throw new Error(`exec: an Apache module is named twice (${mods.join(' ')})`);
  for (const mod of mods) {
    if (!(APACHE_MODULES as readonly string[]).includes(mod)) {
      throw new Error(`exec: '${mod}' is not one of the modules init manages (${APACHE_MODULES.join(', ')})`);
    }
  }
  if (probe.lstat(DEBIAN_MARKER)?.type !== 'file') {
    throw new Error('exec: a2enmod/a2dismod exist on the Debian family only; on EL init never edits conf.modules.d');
  }
  return [...mods];
}

function pairArgv(p: PairInvocation): { argv: string[]; env: Record<string, string>; cwd: string } {
  const user = provisionName(p.user);
  if (user === 'root') throw new Error('exec: the pairing child never runs as root');
  const bun = provisionAbsolute('engine bun', p.bun);
  const checkout = provisionAbsolute('engine checkout', p.checkout);
  const fragment = provisionAbsolute('engine fragment', p.fragment);
  if (p.verb !== 'add' && p.verb !== 'replace') throw new Error(`exec: pairing verb '${String(p.verb)}' is not add or replace`);
  if (!PAIR_NAME_PATTERN.test(p.name)) throw new Error(`exec: pair name '${p.name}' must match ${PAIR_NAME_PATTERN.source}`);
  if (!PAIR_TOKEN.test(p.token)) throw new Error('exec: the token is not a service token (its value is never printed)');
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(p.env)) {
    if (!PAIR_ENV_KEY.test(key)) throw new Error(`exec: '${key}' may not reach the pairing child (PATH, HOME, LC_ALL, DEDALO_* only)`);
    if (/[\0\r\n]/.test(value)) throw new Error(`exec: the value of '${key}' holds a NUL or a newline`);
    env[key] = value;
  }
  // ABSOLUTE programs: setsid execs runuser through the CHILD's PATH (PAIR_CHILD_PATH,
  // /usr/local/bin:/usr/bin:/bin — no sbin), and runuser lives in /usr/sbin (util-linux, every
  // supported OS, merged /usr). By name it was `setsid: failed to execute runuser: No such file
  // or directory`, exit 127, on every pairing (measured: Ubuntu 24.04, C5 2026-11-28).
  const argv = [
    PAIR_SETSID,
    '--wait',
    PAIR_RUNUSER,
    '-u',
    user,
    '--',
    bun,
    '--no-install',
    join(checkout, PAIR_SCRIPT),
    p.verb,
    p.name,
    '--fragment',
    fragment,
    '--token-stdin',
    ...(p.publicUrl === null ? [] : ['--public-url', publicOrigin(p.publicUrl)]),
    ...(p.dryRun ? ['--dry-run'] : []),
  ];
  return { argv, env, cwd: checkout };
}

/** `--public-url`'s value: an http(s) origin exactly as URL spells it (no credentials, path, query). */
function publicOrigin(value: unknown): string {
  let origin: string | null = null;
  try {
    const url = new URL(String(value));
    origin = (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value ? url.origin : null;
  } catch {
    origin = null;
  }
  if (origin === null) throw new Error('exec: the public URL of the pairing is not an http(s) origin');
  return origin;
}

/** util-linux's setsid and runuser, by absolute path (see pairAsEngine). */
export const PAIR_SETSID = '/usr/bin/setsid';
export const PAIR_RUNUSER = '/usr/sbin/runuser';

/**
 * shadow-utils' groupadd and usermod, by absolute path (merged /usr on every supported OS): the
 * socket-group doors never depend on a PATH lookup finding sbin.
 */
export const ENGINE_GROUPADD = '/usr/sbin/groupadd';
export const ENGINE_USERMOD = '/usr/sbin/usermod';

/** A dedicated socket group's name (layout.ts dedicatedEngineGroup's shape), nothing else. */
function engineGroupName(group: string): string {
  const name = provisionName(group);
  if (!name.endsWith(ENGINE_GROUP_SUFFIX) || name === ENGINE_GROUP_SUFFIX) {
    throw new Error(`exec: '${name}' is not a dedicated socket group (<account>${ENGINE_GROUP_SUFFIX})`);
  }
  return name;
}

/**
 * `usermod -aG <group> <user>`: only an account into ITS OWN dedicated group, never root, never
 * one of this install's own accounts (the agent's, v1's, v2's: `installAccounts`).
 */
function engineJoinArgv(group: string, user: string, installAccounts: readonly string[]): string[] {
  const account = provisionName(user);
  if (account === 'root') throw new Error('exec: root is never added to a socket group');
  if (!Array.isArray(installAccounts) || installAccounts.length === 0) throw new Error("exec: the install's own accounts are not named");
  if (installAccounts.map(name => provisionName(name)).includes(account)) {
    throw new Error(`exec: '${account}' is one of this install's own accounts; it is never added to a socket group`);
  }
  const name = engineGroupName(group);
  if (dedicatedEngineGroup(account) !== name) {
    throw new Error(`exec: '${account}' joins only its own dedicated group (${dedicatedEngineGroup(account)}), not '${name}'`);
  }
  return [ENGINE_USERMOD, '-aG', name, account];
}

/**
 * The two programs accessAs runs AS the identity, by absolute path (the child runs with no PATH
 * lookup of ours). Neither is asked a permission question: each does the operation, and the
 * KERNEL answers it (C8 campaign 2026-11-30, S3 F1). `test -x`/`test -r` were — and on Ubuntu
 * 26.04, whose coreutils is uutils, test judges -r/-w/-x from the permission bits and the real
 * uid/gid alone: an access list (the setfacl lines init prints) never counted, so a granted agent
 * stayed "needs your action" on every re-run.
 *   search: `test -e <dir>/.` — the lookup of `.` INSIDE <dir> is path resolution through it,
 *           which the kernel allows only with search permission on <dir> (ACL included);
 *   list:   `find <dir>/. -mindepth 1 -maxdepth 1 -print -quit` — the same lookup, then <dir> opened
 *           and read (the kernel's read permission, ACL included), stopping at the FIRST entry: a
 *           readable empty directory answers 0, an unreadable one non-zero. BOUNDED on purpose
 *           (pubhost review2 #3): `.publication/pub` holds one marker per published record, and
 *           `ls -A` read, sorted and piped every one of them, per identity, per observe, to learn
 *           one bit. `-mindepth 1` is load-bearing: without it find prints the start point and
 *           quits before ever reading the directory.
 */
export const ACCESS_TEST = '/usr/bin/test';
export const ACCESS_LIST = '/usr/bin/find';

/**
 * The working directory accessAs starts its child in: `/`, which every account may enter. NEVER
 * inherited (C9 campaign 2026-11-30, S2 F1 / S1 F1 / S3 F2 / S4 F1, every OS): init runs from its
 * stage (`<INIT_BASE>/<i>/stage`, root's, 0700), and GNU find, run as the agent, opens the
 * directory it starts in to come back to it — on an account that cannot enter it, find printed
 * the entry it was asked for, then `Failed to restore initial working directory: … Permission
 * denied` and exit 1. The kernel had ALLOWED the list (an access list counted); the exit code
 * said no, and every re-run asked for the setfacl lines already run. The answer must be the
 * kernel's on the directory judged, never a property of where init happens to run from.
 */
export const ACCESS_CWD = '/';

/**
 * accessAs's argv (exec_contract.ts AccessRequest): every name and the path judged first. The
 * identity is given WHOLE (`-g`, each `-G`), so the group database adds nothing behind init's back.
 */
export function accessAsArgv(request: AccessRequest): string[] {
  const { user, group, groups, path, need } = request;
  if (need !== 'search' && need !== 'list') throw new Error(`exec: '${String(need)}' is not an access init asks about`);
  if (!Array.isArray(groups)) throw new Error("exec: the identity's supplementary groups are not a list");
  const target = provisionAbsolute('the directory', path);
  return [
    PAIR_RUNUSER,
    '-u',
    provisionName(user),
    '-g',
    provisionName(group),
    ...groups.flatMap(name => ['-G', provisionName(name)]),
    '--',
    ...(need === 'list' ? [ACCESS_LIST, `${target}/.`, '-mindepth', '1', '-maxdepth', '1', '-print', '-quit'] : [ACCESS_TEST, '-e', `${target}/.`]),
  ];
}

function workUnit(unit: string): string {
  if (!WORK_UNIT_PATTERN.test(unit)) throw new Error(`exec: '${unit}' is not a Dédalo work-system unit (${WORK_UNIT_PATTERN.source})`);
  return provisionUnit(unit);
}

/**
 * The public probe's argv (spec §9.3): every value judged first. `-q` first, so no curlrc is
 * read; `--max-redirs 0` and no `--location`: a redirect is reported, never followed, so the
 * request cannot leave this host (the name resolves to `address` and nowhere else; no proxy).
 */
function publicProbeArgv(request: PublicProbeRequest): string[] {
  const { scheme, domain, port, address, path, insecure } = request;
  if (scheme !== 'https' && scheme !== 'http') throw new Error(`exec: the probe's scheme '${String(scheme)}' is not https or http`);
  if (typeof domain !== 'string' || !DOMAIN_PATTERN.test(domain)) throw new Error(`exec: '${String(domain)}' is not a site domain (${DOMAIN_PATTERN.source})`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`exec: the probe's port ${String(port)} is not 1-65535`);
  if (typeof address !== 'string' || !PUBLIC_PROBE_ADDRESS_PATTERN.test(address) || address.split('.').some(part => Number(part) > 255)) {
    throw new Error(`exec: '${String(address)}' is not an IPv4 address of this host`);
  }
  if (typeof path !== 'string' || !PUBLIC_PROBE_PATH_PATTERN.test(path) || path.split('/').includes('..')) {
    throw new Error(`exec: '${String(path)}' is not a path the probe may ask for (${PUBLIC_PROBE_PATH_PATTERN.source}, no ..)`);
  }
  if (typeof insecure !== 'boolean') throw new Error('exec: the probe checks the certificate or it does not');
  const standard = (scheme === 'https' && port === 443) || (scheme === 'http' && port === 80);
  return [
    PUBLIC_PROBE_CURL,
    '-q',
    '--silent',
    '--show-error',
    '--output',
    '/dev/null',
    '--write-out',
    PUBLIC_PROBE_WRITE_OUT,
    '--connect-timeout',
    String(PUBLIC_PROBE_CONNECT_SECONDS),
    '--max-time',
    String(PUBLIC_PROBE_MAX_SECONDS),
    '--max-redirs',
    '0',
    '--proto',
    `=${scheme}`,
    '--noproxy',
    '*',
    '--resolve',
    `${domain}:${port}:${address}`,
    ...(insecure ? ['--insecure'] : []),
    '--',
    `${scheme}://${domain}${standard ? '' : `:${port}`}${path}`,
  ];
}

/** The signals a stop arrives by (Ctrl-C, systemctl stop, kill): the option directory goes first. */
const STOP_SIGNALS = ['SIGINT', 'SIGTERM'] as const;
type StopSignal = (typeof STOP_SIGNALS)[number];

/** Signal registration, and the re-raise (process's shape); a gate passes a fake. */
export interface SignalPort {
  on(signal: StopSignal, listener: (signal: StopSignal) => void): unknown;
  removeListener(signal: StopSignal, listener: (signal: StopSignal) => void): unknown;
  listenerCount(signal: StopSignal): number;
  /** The signal sent again, to this process, once nothing else listens: the stop it was meant to be. */
  raise(signal: StopSignal): void;
  /** After the current turn (setImmediate): a signal caught while a child ran is delivered first. */
  later(task: () => void): void;
}

const processSignals: SignalPort = Object.freeze({
  on: (signal: StopSignal, listener: (signal: StopSignal) => void) => process.on(signal, listener),
  removeListener: (signal: StopSignal, listener: (signal: StopSignal) => void) => process.removeListener(signal, listener),
  listenerCount: (signal: StopSignal) => process.listenerCount(signal),
  raise: (signal: StopSignal) => void process.kill(process.pid, signal),
  later: (task: () => void) => void setImmediate(task),
});

/**
 * While `dir` exists, a stop signal removes it first, then stops the process as the signal would
 * have (re-raised once no other listener owns it — a terminal question's own SIGINT handler keeps
 * its say). Without a listener, Ctrl-C during the client's run would end init before `finally`
 * and leave the password file behind. The listeners come off AFTER the current turn: a signal
 * caught while the child ran is delivered then, and removing them at once would swallow it (the
 * process would go on as if never stopped).
 */
function guardDirAgainstStop(signals: SignalPort, dir: string): () => void {
  const stop = (): void => {
    for (const signal of STOP_SIGNALS) signals.removeListener(signal, onSignal);
  };
  function onSignal(signal: StopSignal): void {
    rmSync(dir, { recursive: true, force: true });
    stop();
    if (signals.listenerCount(signal) === 0) signals.raise(signal);
  }
  for (const signal of STOP_SIGNALS) signals.on(signal, onSignal);
  return () => signals.later(stop);
}

/** A one-use option directory's own name (mkdtemp: the prefix and six characters). */
const MARIADB_OPTION_DIR_PATTERN = /^dedalo_mariadb_grants\.[A-Za-z0-9]{6}$/;

/** The leftovers of a killed earlier run (MARIADB_OPTION_STALE_MS): removed, never followed. */
function sweepOptionDirs(base: string, owner: number, now: number): string[] {
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return [];
  }
  const stale = names.map(name => join(base, name)).filter(path => isStaleOptionDir(path, owner, now));
  for (const path of stale) rmSync(path, { recursive: true, force: true });
  return stale;
}

/** One of init's own option directories (its name, a real directory, its owner), old enough to be a leftover. */
function isStaleOptionDir(path: string, owner: number, now: number): boolean {
  if (!MARIADB_OPTION_DIR_PATTERN.test(basename(path))) return false;
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isDirectory() || stat.uid !== owner) return false;
  return now - stat.mtimeMs >= MARIADB_OPTION_STALE_MS;
}

/** The parts of the grants door a gate replaces: the signals, the account it runs as, the clock. */
export interface GrantsDoorSeams {
  readonly signals?: SignalPort;
  /** The uid that owns init's option directories (default: this process's: root). */
  readonly owner?: number;
  readonly now?: () => number;
}

/** Where `mariadbShowGrants` makes its one-use directory: root's tmpfs (0755 root). A gate passes its own. */
export const MARIADB_OPTION_BASE = '/run';
/** The directory's prefix (mkdtemp adds six random characters; created 0700). */
export const MARIADB_OPTION_PREFIX = 'dedalo_mariadb_grants.';

function grantsValue(field: keyof typeof MARIADB_DOOR_GRAMMARS, value: unknown): string {
  // The value is never quoted in the refusal: one of them is a password.
  if (typeof value !== 'string' || !MARIADB_DOOR_GRAMMARS[field].test(value)) throw new Error(`exec: the MariaDB ${field} is outside its grammar (its value is never printed)`);
  return value;
}

/**
 * The option file's text: a `[client]` section and nothing else. Every value passed its grammar:
 * the password holds no quote, no backslash and no whitespace, so `'…'` reads back as typed (a
 * `#` inside quotes is not a comment).
 */
function grantsOptionFile(request: GrantsRequest): string {
  const user = grantsValue('user', request.user);
  const password = grantsValue('secret', request.password);
  const where =
    request.socket === null
      ? [`host=${grantsValue('host', request.host)}`, `port=${grantsValue('port', request.port)}`, 'protocol=tcp']
      : [`socket=${grantsValue('socket', request.socket)}`, 'protocol=socket'];
  if (request.socket !== null && request.socket.split('/').includes('..')) throw new Error("exec: the MariaDB socket must not contain '..'");
  return ['[client]', `user=${user}`, `password='${password}'`, ...where, ''].join('\n');
}

/** The administrator's option file: the local socket and nothing else (no account, no password). */
function adminOptionFile(socket: string): string {
  const path = grantsValue('socket', socket);
  if (path.split('/').includes('..')) throw new Error("exec: the MariaDB socket must not contain '..'");
  return ['[client]', `socket=${path}`, 'protocol=socket', ''].join('\n');
}

/**
 * THE STATEMENTS mariadbAdminProvision SENDS, from the request's values alone — the whole text of
 * what init changes in MariaDB:
 *   - `CREATE DATABASE IF NOT EXISTS` for each named database (one that exists is left as it is);
 *   - the account, at each of `hosts`, as `account` says: created if it is missing (`create`: at
 *     'localhost' only), created and then given `password` (`reset`), or not named in any
 *     password statement (`keep`);
 *   - `GRANT SELECT` on each named database — SELECT and nothing else, on those and nothing else.
 *     A `_` in a name is written `\_`: in a database-level GRANT a bare `_` matches any character.
 * Every value passed its grammar first: a database name or an account holds no backtick, quote or
 * backslash, the password no quote and no backslash, so each literal reads back as given.
 */
export function adminProvisionStatements(request: AdminProvisionRequest): string[] {
  const user = grantsValue('user', request.user);
  const databases = provisionDatabases(request.databases);
  const accounts = provisionHosts(request).map(host => `'${user}'@'${host}'`);
  return [
    ...databases.map(name => `CREATE DATABASE IF NOT EXISTS \`${name}\` ${DATABASE_CREATE_OPTIONS};`),
    ...accounts.flatMap(account => accountStatements(request, account)),
    ...accounts.flatMap(account => databases.map(name => `GRANT SELECT ON \`${name.replace(/_/g, '\\_')}\`.* TO ${account};`)),
  ];
}

/**
 * The host parts the statements name, each under MARIADB_HOST_PART: at least one, none twice —
 * and for `create` 'localhost' alone (init creates an account nowhere else).
 */
function provisionHosts(request: AdminProvisionRequest): readonly string[] {
  const hosts = hostParts(request.hosts);
  const onlyLocal = hosts.length === 1 && hosts[0] === MARIADB_LOCAL_HOST;
  if (request.account === 'create' && !onlyLocal) throw new Error(`exec: an account is created at '${MARIADB_LOCAL_HOST}' and nowhere else`);
  return hosts;
}

/** Host parts as a statement may name them: a list of at least one, each under MARIADB_HOST_PART, none twice. */
function hostParts(hosts: unknown): readonly string[] {
  if (!Array.isArray(hosts) || hosts.length === 0) throw new Error('exec: the MariaDB door needs the host part of the account');
  if (hosts.some(host => typeof host !== 'string' || !MARIADB_HOST_PART.test(host))) throw new Error('exec: a MariaDB host part is outside its grammar');
  if (new Set(hosts).size !== hosts.length) throw new Error('exec: a MariaDB host part is named twice');
  return hosts as readonly string[];
}

/** The request's database names, each under DATABASE_NAME: at least one, none twice. */
function provisionDatabases(databases: unknown): readonly string[] {
  if (!Array.isArray(databases) || databases.length === 0) throw new Error('exec: the MariaDB door needs at least one database');
  if (databases.some(name => typeof name !== 'string' || !DATABASE_NAME.test(name))) throw new Error('exec: a MariaDB database name is outside its grammar');
  if (new Set(databases).size !== databases.length) throw new Error('exec: a MariaDB database is named twice');
  return databases as readonly string[];
}

/** The statements that name a password: none for `keep`; CREATE USER for `create`; ALTER USER after it for `reset`. */
function accountStatements(request: AdminProvisionRequest, account: string): string[] {
  if (request.account === 'keep') {
    if (request.password !== null) throw new Error('exec: an account that keeps its password is given none');
    return [];
  }
  if (request.account !== 'create' && request.account !== 'reset') throw new Error("exec: the MariaDB account is 'create', 'reset' or 'keep'");
  const password = grantsValue('secret', request.password);
  const create = `CREATE USER IF NOT EXISTS ${account} IDENTIFIED BY '${password}';`;
  return request.account === 'reset' ? [create, `ALTER USER ${account} IDENTIFIED BY '${password}';`] : [create];
}

/**
 * What survives of the client's stderr after mariadbAdminProvision: its error number and the
 * statement's line (`ERROR 1396 at line 2`), or nothing. On an error the client prints the
 * statement it was running — a CREATE USER or ALTER USER holds the password.
 */
function adminErrorOnly(stderr: string): string {
  const match = /\bERROR (\d{4})\b(?: \([0-9A-Z]{5}\))?(?: at line (\d{1,4}))?/.exec(stderr);
  if (match === null) return '';
  return `ERROR ${match[1]}${match[2] === undefined ? '' : ` at line ${match[2]}`}`;
}

export function initExec(spawner: SyncSpawner = provisionSpawner, probe: ExecProbe = hostProbe, optionBase: string = MARIADB_OPTION_BASE, seams: GrantsDoorSeams = {}): InitExec {
  const signals = seams.signals ?? processSignals;
  const owner = seams.owner ?? process.getuid?.() ?? 0;
  const now = seams.now ?? Date.now;
  const run = (argv: readonly string[], timeoutMs: number = COMMAND_TIMEOUT_MS): ExecResult =>
    spawner.run(argv, { env: { PATH: PROVISION_PATH, LC_ALL: 'C' }, timeoutMs });
  /** The runner with stdin: reachable only from pairAsEngine (mariadbAdminProvision has its own, below). */
  const runWithInput = (argv: readonly string[], input: Uint8Array, cwd: string, env: Record<string, string>, timeoutMs: number) =>
    spawner.run(argv, { cwd, env, input, timeoutMs });
  /**
   * ONE fixed statement through the MariaDB client, its connection in a one-use option file.
   * `text` is already judged (every value passed its grammar) BEFORE anything is written or spawned.
   */
  const withOptionFile = (text: string, send: (clientArgv: readonly string[]) => ExecResult): ExecResult => {
    provisionAbsolute('MariaDB option directory base', optionBase);
    const client = MARIADB_CLIENT_CANDIDATES.find(candidate => probe.lstat(candidate) !== null);
    if (client === undefined) return { code: 127, stdout: '', stderr: 'no MariaDB client' };
    const dir = mkdtempSync(join(optionBase, MARIADB_OPTION_PREFIX));
    const release = guardDirAgainstStop(signals, dir);
    try {
      const file = join(dir, MARIADB_OPTION_FILE);
      // `wx`: a new file or nothing (the directory is ours alone, 0700); 0600 from its first byte.
      writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
      // --defaults-file FIRST, and it replaces every other option file: neither /etc/mysql nor
      // root's own ~/.my.cnf decides which account answers.
      return send([client, `--defaults-file=${file}`, '--batch', '--skip-column-names', `--connect-timeout=${MARIADB_CONNECT_SECONDS}`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      release();
    }
  };
  const askMariadb = (text: string, statement: string): ExecResult =>
    withOptionFile(text, clientArgv => run([...clientArgv, `--execute=${statement}`], MARIADB_GRANTS_TIMEOUT_MS));
  /**
   * The statements on the client's STDIN, never in argv (one of them may hold a password): the
   * client stops at the first that fails. Its stderr is reduced before anyone sees it.
   */
  const provisionMariadb = (request: AdminProvisionRequest): ExecResult => {
    // Judged whole BEFORE the option file is written or anything is spawned.
    const statements = adminProvisionStatements(request);
    const option = adminOptionFile(request.socket);
    const result = withOptionFile(option, clientArgv =>
      spawner.run(clientArgv, { env: { PATH: PROVISION_PATH, LC_ALL: 'C' }, input: new TextEncoder().encode(`${statements.join('\n')}\n`), timeoutMs: MARIADB_GRANTS_TIMEOUT_MS }),
    );
    if (result.code === 127 || result.code === 124) return { code: result.code, stdout: '', stderr: '' };
    return { code: result.code, stdout: '', stderr: adminErrorOnly(result.stderr) };
  };
  return Object.freeze({
    unameMachine: () => run(['uname', '-m']),
    passwdDb: () => run(['getent', 'passwd']),
    groupDb: () => run(['getent', 'group']),
    passwdLookup: (name: string) => run(['getent', 'passwd', provisionName(name)]),
    groupLookup: (name: string) => run(['getent', 'group', provisionName(name)]),
    unitShow: (unit: string) =>
      run(['systemctl', 'show', provisionUnit(unit), ...UNIT_SHOW_PROPERTIES.flatMap(property => ['-p', property])]),
    listCandidateUnits: () =>
      run(['systemctl', 'list-units', '--all', '--plain', '--no-legend', '--no-pager', ...CANDIDATE_UNIT_PATTERNS]),
    polkitVersion: () => run(['pkaction', '--version']),
    apacheVhosts: (bin: string) => run([apacheDumpBinary(bin), '-S']),
    apacheModules: (bin: string) => run([apacheDumpBinary(bin), '-M']),
    fpmDump: (bin: string) => run([fpmBinary(probe, bin), '-tt']),
    phpVersion(bin: string): ExecResult {
      provisionAbsolute('php cli', bin);
      const real = probe.realpath(bin);
      if (real === null || !PHP_CLI_PATTERN.test(real)) {
        throw new Error(`exec: '${bin}' does not resolve to a PHP CLI (${PHP_CLI_PATTERN.source})`);
      }
      return run([real, '-n', '-r', 'echo PHP_VERSION;']);
    },
    groupAdd: (name: string) => run(['groupadd', '--system', provisionName(name)]),
    userAddOwnGroup: (name: string, shell: string) =>
      run(['useradd', '--system', '--no-create-home', '--shell', nologinShell(shell), '--user-group', provisionName(name)]),
    userAddInGroup: (name: string, group: string, shell: string) =>
      run([
        'useradd',
        '--system',
        '--no-create-home',
        '--shell',
        nologinShell(shell),
        '-g',
        provisionName(group),
        provisionName(name),
      ]),
    enableApacheModules: (mods: readonly string[]) => run(['a2enmod', '-q', ...apacheModules(probe, mods)]),
    disableApacheModules: (mods: readonly string[]) => run(['a2dismod', '-q', ...apacheModules(probe, mods)]),
    unzipBun(zip: string, asset: string, dest: string): ExecResult {
      provisionAbsolute('bun archive', zip);
      provisionAbsolute('bun extract directory', dest);
      if (!(BUN_ASSETS as readonly string[]).includes(asset)) {
        throw new Error(`exec: '${asset}' is not a Bun asset (${BUN_ASSETS.join(', ')})`);
      }
      return run(['unzip', '-q', '-o', '-j', zip, `${asset}/bun`, '-d', dest]);
    },
    bunVersion: (bin: string) => run([rootOnlyProgram(probe, 'bun binary', bin), '--version']),
    bunVersionProbe: (bin: string) => run([rootOnlyProgram(probe, 'bun binary', bin), '--version'], FAPOLICYD_PROBE_TIMEOUT_MS),
    pairAsEngine(invocation: PairInvocation): ExecResult {
      const { argv, env, cwd } = pairArgv(invocation);
      return runWithInput(argv, new TextEncoder().encode(invocation.token), cwd, env, PAIR_TIMEOUT_MS);
    },
    setsebool: (name: string, value: boolean) => {
      if (typeof value !== 'boolean') throw new Error('exec: a boolean value is on or off');
      return run(['setsebool', '-P', selinuxBoolean(name, true), value ? 'on' : 'off']);
    },
    webVersion(bin: string): ExecResult {
      if (!APACHE_DUMP_CANDIDATES.includes(bin) && !isConfigtestBinary('nginx', bin)) {
        throw new Error(
          `exec: '${bin}' is not a web server binary (${[...APACHE_DUMP_CANDIDATES, ...WEB_CONFIGTEST_CANDIDATES.nginx].join(', ')})`,
        );
      }
      return run([bin, '-v']);
    },
    engineGroupCreate: (group: string) => run([ENGINE_GROUPADD, '--system', engineGroupName(group)]),
    engineGroupJoin: (group: string, user: string, installAccounts: readonly string[]) => run(engineJoinArgv(group, user, installAccounts)),
    // As provisionExec's restartUnit: a unit that crash-looped into start-limit-hit is reset first.
    restartWorkUnit(unit: string): ExecResult {
      const name = workUnit(unit);
      run(['systemctl', 'reset-failed', name]);
      return run(['systemctl', 'restart', name], UNIT_JOB_TIMEOUT_MS);
    },
    publicProbe: (request: PublicProbeRequest) => run(publicProbeArgv(request), PUBLIC_PROBE_TIMEOUT_MS),
    mariadbShowGrants: (request: GrantsRequest) => askMariadb(grantsOptionFile(request), MARIADB_GRANTS_STATEMENT),
    mariadbShowDatabases: (request: GrantsRequest) => askMariadb(grantsOptionFile(request), MARIADB_DATABASES_STATEMENT),
    mariadbAdminDatabases: (socket: string) => askMariadb(adminOptionFile(socket), MARIADB_DATABASES_STATEMENT),
    mariadbAdminGrants: (socket: string) => askMariadb(adminOptionFile(socket), MARIADB_GRANTS_STATEMENT),
    mariadbAdminAccounts: (socket: string) => askMariadb(adminOptionFile(socket), MARIADB_ACCOUNTS_STATEMENT),
    mariadbAdminProvision: provisionMariadb,
    accessAs: (request: AccessRequest) => spawner.run(accessAsArgv(request), { cwd: ACCESS_CWD, env: { PATH: PROVISION_PATH, LC_ALL: 'C' }, timeoutMs: COMMAND_TIMEOUT_MS }),
    sweepMariadbOptionDirs(): readonly string[] {
      provisionAbsolute('MariaDB option directory base', optionBase);
      return sweepOptionDirs(optionBase, owner, now());
    },
  });
}
