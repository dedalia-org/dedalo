/**
 * THE CROSS-PACKAGE CONTRACT of `provision init` (spec §3.1, §4.1, §4.2, §2.2) — every type the
 * discovery parsers (parse/*), the two observe passes, draft, compare, act, the journal, the TTY
 * and the orchestrator exchange. Frozen in the day-0 commit: a package that needs a change here
 * asks its owner (P1). Code spells `flavor` (spec §0.2).
 *
 * Every row type HostFacts and DeclaredFacts name is defined HERE (or re-exported from the one
 * module that already defines it), so this file imports nothing that does not exist yet.
 *
 * PURE, types only. ZERO-DEPENDENCY (tests/provision_zero_dep.test.ts) with ONE named exemption:
 * the type-only import of ../apply (InitIo extends ProvisionIo, spec §2.2) — erased at runtime.
 */
import type { ProvisionIo } from '../apply';
import type { ExecResult, InitExec, PairInvocation, ProvisionExec } from '../exec_contract';
import type { FpmFlavor, LayoutKind, WebServer } from '../layout';
import type { LockIo, LockState } from '../lock';
import type { Action, HostState, PathFacts, PinExpectation, PlanRefused, UnitFacts } from '../plan';
import type { SelinuxEquivalences } from '../selinux';
import type { Sibling } from '../siblings';
import type { MediaAccess } from './media_access';
import type { PolkitState } from './parse/polkit';
import type { SudoFlavor } from './parse/sudoers';

export type { Action, ExecResult, HostState, LockState, PairInvocation, PathFacts, PlanRefused, Sibling, UnitFacts };

/* ── HostFacts (pass 1: host-wide, spec §3.1/§3.2) ───────────────────────────────────── */

export type OsFamily = 'debian' | 'ubuntu' | 'el' | 'other';
export type PackageTool = 'apt' | 'dnf';

/** One row of OS_SUPPORT (parse/os.ts, spec S8). */
export interface OsSupport {
  /** `os-release` ID values this row covers (e.g. ['rhel','rocky','almalinux']). */
  readonly ids: readonly string[];
  /** The major VERSION_ID this row covers (e.g. '12', '24.04', '26.04', '9', '10'). */
  readonly version: string;
  readonly family: Exclude<OsFamily, 'other'>;
  readonly packageTool: PackageTool;
  /** The distribution's web-server account for Apache (www-data / apache). */
  readonly webUser: string;
  readonly apacheFlavor: 'debian' | 'el';
  readonly fpmFlavors: readonly FpmFlavor[];
  readonly nologinShells: readonly string[];
  /**
   * EL only: AppStream ships PHP and nginx as `dnf module` streams (EL 9). EL 10 has no modules —
   * one non-modular version each — so a stream command would fail there.
   */
  readonly dnfModules: boolean;
  /**
   * EL without modules (EL 10): the ONE PHP version AppStream ships (measured: 8.3), so an `el`
   * FPM of any other version cannot come from `dnf install php-fpm`. null where the version is
   * chosen otherwise (Debian/Ubuntu: apt names it; EL 9: module streams).
   */
  readonly appStreamPhp: string | null;
  /** BUN_KERNEL_FLOOR (every supported row's distribution kernel is above it). */
  readonly kernelFloor: string;
}

export interface MountRow {
  readonly mountPoint: string;
  readonly fsType: string;
  readonly readOnly: boolean;
  readonly noexec: boolean;
  readonly seclabel: boolean;
  /** The `context=` mount option, or null. */
  readonly context: string | null;
}

export interface PasswdRow {
  readonly name: string;
  readonly uid: number;
  readonly gid: number;
  readonly home: string;
  readonly shell: string;
}

export interface GroupRow {
  readonly name: string;
  readonly gid: number;
  /** Supplementary members (the 4th field); the primary members are PasswdRow.gid. */
  readonly members: readonly string[];
}

/** An EL `LoadModule` line from /etc/httpd/conf.modules.d/*.conf (parseModulesD). */
export interface ModuleLine {
  readonly file: string;
  readonly line: number;
  /** The module identifier (`proxy_fcgi_module`). */
  readonly module: string;
  readonly commented: boolean;
}

/** A unit's sandbox values (systemctl show), spec §3.2 hardened hosts. */
export interface UnitSandbox {
  readonly protectHome: string;
  readonly protectSystem: string;
  readonly inaccessible: readonly string[];
  readonly readOnly: readonly string[];
  readonly tmpfs: readonly string[];
}

export interface FpmPool {
  readonly name: string;
  readonly file: string;
  readonly user: string;
  readonly group: string;
  readonly listen: string;
}

export interface FpmInstall {
  readonly flavor: FpmFlavor;
  readonly version: string;
  readonly bin: string;
  readonly unit: string;
  readonly unitActive: boolean;
  readonly unitSandbox: UnitSandbox | null;
  readonly poolDir: string;
  readonly socketDir: string;
  /** The socket directory's SELinux type (stat %C), or null (no SELinux / unprobed). */
  readonly socketDirLabel: string | null;
  readonly cli: string | null;
  readonly cliVersion: string | null;
  readonly pools: readonly FpmPool[];
  /**
   * `<bin> -tt` refused the configuration (its pools are then unknown: `pools` is empty). Only the
   * ERROR lines are kept (no configuration value), and the `chdir` paths it names as missing — a
   * pool init itself rendered whose directories are gone is repaired by creating them. Absent = passed.
   */
  readonly configTestFailure?: { readonly exit: number; readonly errors: readonly string[]; readonly missingChdirs: readonly { readonly pool: string; readonly path: string }[] };
}

/** An nginx `map` that defines one of our variables outside our files (web.nginx_manual_map). */
export interface MapDef {
  readonly file: string;
  readonly line: number;
  readonly variable: string;
}

/**
 * The work system's own media map on this host: a map file loaded by the include file DÉDALO'S
 * INSTALLER writes (its first line is the installer's marker). It is the work system's, refreshed
 * by its own rules script and named literally by its include: init never moves or edits it.
 */
export interface InstallerMap {
  /** The map file (the installer's root-owned copy) and the installer's include that loads it. */
  readonly file: string;
  readonly include: string;
  /**
   * Against the host map init manages: `none` — no host map is loaded yet (before the first push);
   * `same` — both carry one `# config-hash:`; `differs` — they do not, and nginx uses the one it
   * loads last.
   */
  readonly hostMap: 'none' | 'same' | 'differs';
  /** `differs`: the file nginx loads last of the two (the one in effect). */
  readonly inEffect?: string;
}

/** A vhost whose ServerName is not the draft's domain: only what tells whose directory it serves from. */
export interface OtherSite {
  readonly serverName: string;
  readonly file: string;
  readonly documentRoot: string;
}

/**
 * ONE ROW PER VHOST AND PORT, never per listen address: a block on several addresses of one port
 * (Apache `<VirtualHost 192.0.2.1:443 [2001:db8::1]:443>`, nginx `listen 443; listen [::]:443;`)
 * is one row whose `addresses` lists them all. Two SEPARATE blocks of one site, one per address
 * family, stay two rows: draft.ts chooseVhost pairs them (the site's `vhostTwins`).
 */
export interface Vhost {
  readonly file: string;
  readonly realpath: string;
  readonly line: number;
  readonly endLine: number;
  /** Every address this block listens on at `port`, as the server prints it (`*`, `_default_`, `192.0.2.1`, `[::]`), in its order. */
  readonly addresses: readonly string[];
  readonly port: number;
  readonly ssl: boolean;
  /** Every request is redirected to an absolute URL (the :80 → https:// block): never a candidate for the include. */
  readonly redirectOnly: boolean;
  readonly serverName: string;
  readonly matchedBy: 'servername' | 'alias' | 'wildcard' | 'regex';
  readonly documentRoot: string | null;
  readonly errorLog: string | null;
  readonly accessLogs: readonly string[];
  /** The FPM socket the vhost's existing handler names, or null. */
  readonly fpmHandler: string | null;
  /** Our stamped reference is present. */
  readonly ourReference: boolean;
  /** Guide-style hand-written Dédalo lines (web.manual_lines). */
  readonly manualLines: readonly { readonly line: number; readonly text: string }[];
  readonly fileSha: string;
  /** Trust problems of the file and its ancestry (non-empty: reported, never edited). */
  readonly fileTrust: readonly string[];
}

/** A running Dédalo work engine on this machine (pair.engine, spec §6 B5). */
/** WorkUnit.unit of the draft's `work` block: no systemd unit stands behind it (never `.service`). */
export const DRAFT_WORK_UNIT = 'draft.work';

export interface WorkUnit {
  /** The systemd unit's name; DRAFT_WORK_UNIT for the draft's `work` block (pair.ts). */
  readonly unit: string;
  /**
   * Where the facts came from: absent = a running `dedalo-ts` unit (User=, WorkingDirectory=,
   * ExecStart=); 'draft' = the draft's `work` block, which the work system's own panel wrote
   * (used only when no unit runs here). Messages name the source they can be fixed in.
   */
  readonly origin?: 'draft';
  readonly user: string;
  readonly group: string;
  readonly checkout: string;
  readonly bun: string;
  /**
   * lstat (never following a link) of the directory holding `bun` and of every directory above it
   * up to `/`; null = nothing there. What fapolicyd_rules.ts judgeRuntimeDir reads before an
   * execute rule may name that directory. Absent = not read: no rule is printed for it.
   */
  readonly bunLevels?: ReadonlyMap<string, PathFacts | null>;
  /**
   * The names in the directory holding `bun` (observe.ts bunDirNamesOf); null = it could not be
   * listed. An execute rule names that directory WHOLE, so it may hold the Bun alone
   * (fapolicyd_instance.ts executeRuleRuntime, RCY-123). Absent or null: no rule is printed for it.
   */
  readonly bunDirNames?: readonly string[] | null;
  readonly env: Readonly<Record<string, string>>;
  readonly privateDir: string;
  readonly privateUid: number | null;
  /** The engine fragment exists and is not PENDING; null = no fragment yet. */
  readonly fragmentPending: boolean | null;
  /**
   * The group ids the unit's RUNNING main process holds (/proc/<MainPID>/status: its effective gid
   * and its Groups), or null when no process of it runs or its status cannot be read. Absent on the
   * draft's work block (no unit, so no process init can name).
   */
  readonly processGroups?: readonly number[] | null;
  /**
   * The draft's work system only (no unit, so no MainPID): its RUNNING processes, found in /proc —
   * every pid whose status names the account (effective uid) and the draft's bun (Name), and whose
   * working directory resolves to the checkout — with the gids each holds (C11 S1#2/S2#1: init
   * said "no process of Dédalo it can name" beside a Dédalo restarted with the group). null = /proc
   * could not be listed; absent = not looked at (a unit's work system).
   */
  readonly processes?: readonly WorkProcess[] | null;
}

/** One running process of a work system no unit runs (WorkUnit.processes). */
export interface WorkProcess {
  readonly pid: number;
  readonly groups: readonly number[];
}

export type SelinuxMode = 'absent' | 'disabled' | 'permissive' | 'enforcing';

export interface HostFacts {
  readonly os: {
    readonly id: string;
    readonly versionId: string;
    readonly family: OsFamily;
    readonly supported: boolean;
    /** The OS_SUPPORT row, or null for an unsupported OS. */
    readonly support: OsSupport | null;
  };
  /** A hosting panel's name (PANEL_MARKERS), or null. */
  readonly panel: string | null;
  /** /proc/sys/kernel/osrelease vs BUN_KERNEL_FLOOR (spec S8). */
  readonly kernel: { readonly release: string; readonly meetsFloor: boolean };
  /**
   * fapolicyd: `installed` = its CLI is a real file (layout.ts FAPOLICYD_CLI — the provisioner's
   * fact, so the rule file is written exactly where init judged); `conf` = fapolicyd.conf's `trust`
   * backends and `integrity` mode (parse/fapolicyd.ts), null when it could not be read.
   */
  readonly fapolicyd: {
    readonly active: boolean;
    readonly installed: boolean;
    readonly conf: { readonly trust: readonly string[]; readonly integrity: string; readonly filesystemMark: boolean } | null;
    /** The texts of Dédalo's own rule files in /etc/fapolicyd/rules.d (fapolicyd_rules.ts); absent = not read. */
    readonly rules?: readonly string[];
  };
  readonly selinux: {
    readonly mode: SelinuxMode;
    /** SELINUXTYPE. */
    readonly policy: string | null;
    /** /etc/selinux/<type>/ exists (S9 disabled branch). */
    readonly storePresent: boolean;
    readonly tools: { readonly semanage: boolean; readonly restorecon: boolean; readonly getsebool: boolean };
    /** /proc/self/attr/current. */
    readonly rootContext: string | null;
    /** SELINUX_BOOLEANS as read. */
    readonly booleans: Readonly<Record<string, boolean>>;
    readonly localFcontext: readonly { readonly spec: string; readonly type: string }[];
    /** The policy's path equivalences (selinux.ts canonicalPath): the spelling a spec must use here. */
    readonly equivalences: SelinuxEquivalences;
    readonly localPorts: readonly { readonly type: string; readonly proto: string; readonly port: number }[];
    /** `semanage port -l` (tcp): port → type. */
    readonly portTypes: ReadonlyMap<number, string>;
    /** `stat -c %C` of the probed paths: path → type. */
    readonly labels: ReadonlyMap<string, string>;
  };
  /** /proc/self/mountinfo. */
  readonly mounts: readonly MountRow[];
  /** `systemctl --version`, or null. */
  readonly systemd: number | null;
  /** `pkaction --version`, and whether polkit answers (parse/polkit.ts polkitState: D-Bus starts it on demand). */
  readonly polkit: { readonly version: number | null; readonly state: PolkitState };
  /**
   * `flavor` from realpath(/usr/bin/sudo); `policyFile` the file that sudo reads (sudo-rs:
   * /etc/sudoers-rs when it exists); `includedir`: it, or a file it includes, includes the sudoers dir.
   */
  readonly sudo: {
    readonly present: boolean;
    readonly includedir: boolean;
    readonly flavor: SudoFlavor;
    readonly policyFile: string;
    /** Included files the walk did not follow (`<path>: <why>`): not root's / writable by others, or naming `%h` (parse/sudoers.ts). */
    readonly skipped: readonly string[];
  };
  readonly cpu: { readonly arch: 'x64' | 'aarch64' | 'other'; readonly avx2: boolean; readonly musl: boolean };
  /** `unzip` (bun.install extracts with it); `chattr` (e2fsprogs: provision apply makes the audit trail append-only with it). */
  readonly tools: {
    readonly unzip: boolean;
    readonly chattr: boolean;
    /** `setfacl` (the package acl: absent on Debian 13 and on a minimal Ubuntu): the lines init prints for a media directory need it. */
    readonly setfacl: boolean;
  };
  readonly nss: { readonly passwdFilesOnly: boolean; readonly groupFilesOnly: boolean; readonly sssDomains: boolean };
  readonly accounts: { readonly users: readonly PasswdRow[]; readonly groups: readonly GroupRow[] };
  /** /etc/shells entries. */
  readonly shells: readonly string[];
  readonly web: {
    readonly candidates: readonly WebServer[];
    readonly server: WebServer | null;
    readonly unit: string | null;
    readonly flavor: 'debian' | 'el' | null;
    readonly configtestBin: string | null;
    readonly dumpBin: string | null;
    readonly version: string | null;
    /** The web unit's ProtectHome/…/TemporaryFileSystem. */
    readonly unitSandbox: UnitSandbox | null;
    readonly runUser: string | null;
    readonly runGroup: string | null;
    readonly modules: readonly string[];
    readonly modulesD: readonly ModuleLine[];
    readonly phpModule: boolean;
    /** mod_php with no active FPM handler (EL: Remi's php<NN>-php under prefork — EL 9/10 AppStream ships no mod_php). */
    readonly phpModuleOnly: boolean;
    /** EL php.conf's server-wide FilesMatch handler. */
    readonly globalPhpHandler: { readonly file: string; readonly pattern: string; readonly insideIf: boolean } | null;
    /** nginx: conf.d is included inside http{}; null on apache. */
    readonly confDInHttp: boolean | null;
    /** nginx maps that define our variables, outside our files and outside the work system's own (installerMaps). */
    readonly foreignMaps: readonly MapDef[];
    /** nginx: the work system's own media maps, placed by Dédalo's installer (never moved); empty on apache. */
    readonly installerMaps: readonly InstallerMap[];
    /** The vhosts that claim the draft's domain, by ServerName, alias, wildcard or regex (Vhost.matchedBy). */
    readonly vhosts: readonly Vhost[];
    /** Where every OTHER site of the server is served from (RDA-1748: a home that holds one is not this site's alone). */
    readonly otherSites: readonly OtherSite[];
    /**
     * The web server package's own log rotation (parse/logrotate.ts): the file read and the path
     * patterns of its stanzas. Null/absent: no such file — nothing but this install's own stanza
     * rotates a web log here.
     */
    readonly logRotation?: { readonly file: string; readonly patterns: readonly string[] } | null;
  };
  readonly fpm: readonly FpmInstall[];
  /** Listening TCP ports (/proc/net/tcp{,6}). */
  readonly ports: readonly number[];
  /**
   * A LOCAL MariaDB (spec §5.8, the v1 transport): the first MARIADB_SOCKET_CANDIDATES path that is
   * a socket (lstat: not a file, directory or link), or null; and whether anything listens on TCP 3306.
   */
  readonly mariadb: {
    readonly socket: string | null;
    readonly tcp3306: boolean;
    readonly admin: MariadbAdmin;
    /**
     * Looked at ONLY with no socket file and nothing on TCP 3306: `absent` — this server has no
     * MariaDB server (systemd knows none of its unit names: constants.ts MARIADB_UNIT_NAMES, nor an
     * instance of one); `stopped` — it has one that is not running, `serverUnit` names it.
     * Not set when a MariaDB was found — a unit of any of those names that RUNS is one, on a socket
     * file or a port discovery does not look at — or when systemd does not tell (never guessed).
     */
    readonly server?: 'absent' | 'stopped';
    /** With `server: 'stopped'`: the unit systemd has and does not run (no `.service`), to start. */
    readonly serverUnit?: string;
    /**
     * Set ONLY on the facts as a MariaDB still to be installed or started will leave them
     * (mariadb_prerequisite.ts asIfMariadbInstalled): `socket` is where the distribution's package
     * puts its socket file once MariaDB runs — NOT a file found on this server (C10 S2 F4). Every
     * sentence about the socket says which of the two it is.
     */
    readonly socketExpected?: true;
  };
  readonly work: readonly WorkUnit[];
  /**
   * The work installer's instances on THIS machine that run their own Apache backend (its
   * registry, `/var/lib/dedalo-install/instances/<i>.json` with a `web_backend_port`): the one whose
   * media root is the draft's shared root serves that media (layout.ts BACKEND_HTTPD_CANDIDATES).
   */
  readonly workBackends?: readonly WorkBackend[];
}

/** One work instance's own backend, as its installer recorded it (observe.ts observeWorkBackends). */
export interface WorkBackend {
  readonly instance: string;
  /** Its MEDIA_PATH, as recorded. */
  readonly media: string;
  /** The declaration's `media.backend` for it (layout.ts MediaBackendDeclaration). */
  readonly backend: {
    readonly unit: string;
    readonly user: string;
    readonly group: string;
    readonly port: number;
    readonly config: string;
    readonly httpd: string;
    readonly path: string;
  };
}

/**
 * CAN INIT CREATE THE DATABASES AND THE APIs' ACCOUNT ITSELF? (owner decision 2026-11-30.) What the
 * account init runs as (root) sees of this server's MariaDB through its socket file, with no
 * password anywhere — read-only questions (exec doors mariadbAdminDatabases / Grants / Accounts,
 * judged by grants.ts judgeAdmin):
 *   - `reachable`: it answered AND that account is its administrator (every privilege on every
 *     database, with the right to grant — or the privileges it needs, one by one): the databases
 *     that exist, and EVERY account with its host part (MariadbAccountRow);
 *   - else why not — init then keeps the by-hand path and says this reason.
 */
export type MariadbAdmin =
  | { readonly reachable: true; readonly databases: readonly string[]; readonly accounts: readonly MariadbAccountRow[] }
  | { readonly reachable: false; readonly reason: MariadbAdminRefusal };
/**
 * One account MariaDB holds. `host`: its host part, or null when it is one init cannot write in
 * a statement (exec_contract.ts MARIADB_HOST_PART): the account exists all the same.
 */
export interface MariadbAccountRow {
  readonly user: string;
  readonly host: string | null;
}
/** `no_socket`: no local socket file. `refused`: root is not let in without a password. */
export type MariadbAdminRefusal = 'no_socket' | 'no_client' | 'refused' | 'not_administrator' | 'no_answer';

/* ── DeclaredFacts (pass 2: about the declared layout) ───────────────────────────────── */

/** A secret-bearing file reduced to metadata (its content is never read into facts). */
export interface SecretFileMeta {
  readonly exists: boolean;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
}

/**
 * One refusal of the ancestor judge: WHICH directory (`dir`, the structure a consumer keys on) and
 * the sentence the operator reads (`text`). A consumer never parses `text` — its wording is the
 * judge's to change.
 */
export interface AncestorProblem {
  readonly dir: string;
  readonly text: string;
}

export interface DeclaredFacts {
  /** lstat facts of every declared root write path. */
  readonly paths: ReadonlyMap<string, PathFacts>;
  /** judgeAncestors' refusals per declared path. */
  readonly ancestorProblems: ReadonlyMap<string, readonly AncestorProblem[]>;
  readonly agentTreeDigest: string | null;
  /**
   * RCY-102: agent_dir, `<agent_dir>.dedalo-init.new` and `.prev` where they exist and another
   * account owns them — root never removes, renames or runs such a tree (compare: code.install).
   */
  readonly agentTreeStrangers: readonly { readonly path: string; readonly uid: number }[];
  /**
   * `<agent_dir>.dedalo-init.prev` stands, and is root's: an earlier run swapped the code in and stopped
   * before a restart confirmed it (RDA-508). The restart is still owed, and settles it.
   */
  readonly agentTreeUnconfirmed: boolean;
  readonly bunVersion: string | null;
  readonly siblings: readonly Sibling[];
  readonly stateRoot: 'absent' | 'ours' | 'foreign';
  readonly home: {
    readonly facts: PathFacts | null;
    readonly fsType: string | null;
    readonly topEntries: readonly { readonly name: string; readonly uid: number }[];
    /** Accounts whose passwd home is the site home. */
    readonly homeOf: readonly string[];
    /** Pool `chdir`/`error_log`/`session.save_path`/`upload_tmp_dir` lines pointing into it. */
    readonly poolRefs: readonly string[];
    readonly layoutDirs: Readonly<Record<'.bun' | 'host_agent' | 'dedalo', PathFacts | null>>;
    /** SELinux: httpd_t can search it (§4.3 selinux.home_traverse); null without SELinux. */
    readonly traversable: boolean | null;
    /** World-readable regular files at depth ≤ 2 (names only, capped; home.root's widening fact). */
    readonly worldReadable: readonly string[];
    readonly worldReadableCount: number;
  };
  /**
   * Shared media only (media_access.ts): can the agent's identity reach and list the media root?
   * Absent/null: no shared root, or the root does not resolve (the mount itself is missing).
   */
  readonly mediaAccess?: MediaAccess | null;
  /**
   * Shared media only: can the WEB SERVER's account (facts.web.runUser) pass every directory down
   * to the media root and its markers? `search` at every level (media_access.ts). Absent/null: no
   * shared root that resolves, or the web server's account is not known.
   */
  readonly mediaWebAccess?: (MediaAccess & { readonly user: string }) | null;
  /** `restorecon -n -v` on our targets. */
  readonly selinuxPending: readonly { readonly path: string; readonly from: string; readonly to: string }[];
  readonly hostShared: {
    /** dedalo_pubhost exists. */
    readonly group: boolean;
    readonly locks: PathFacts | null;
    readonly nginxMap: PathFacts | null;
    readonly mapInclude: PathFacts | null;
    /** The live host map and `_seed.json` that are there (web_txn.ts hostMapSeedFiles): the hand-map seed is offered only onto none. */
    readonly hostMap: readonly string[];
    readonly renderer: { readonly grammar: number; readonly digest: string } | null;
    /** S10: any declaration in configBase is home-bound. */
    readonly anyHomeBound: boolean;
  };
  readonly apiConfig: { readonly v2: SecretFileMeta | null; readonly v1: SecretFileMeta | null };
  readonly hostState: HostState | null;
  readonly plan: readonly Action[] | PlanRefused | null;
  readonly agentUnit: UnitFacts;
  readonly v2Unit: UnitFacts;
}

/* ── the source, kept templates, the compare context ─────────────────────────────────── */

/** The staged source (`<INIT_BASE>/<instance>/stage/source`, init/source.ts readStagedSource). */
export interface StagedSource {
  readonly dir: string;
  /** sourceDigest of the whole manifest (the operator's confirmation). */
  readonly digest: string;
  /** `.bun-version`. */
  readonly pin: string;
  /** `.bun-sha256` text. */
  readonly shaTable: string;
  /** `<dir>/publication/host_agent`. */
  readonly agentDir: string;
  /** treeDigest(agentDir), compared with treeDigest(agent_dir) by code.install. */
  readonly agentDigest: string;
  readonly v2EnvExample: string;
  /** null: the source carries no v1 sample (a kit built from a v2-only draft; SOURCE_MANIFEST `optional`). */
  readonly v1Sample: string | null;
  /** package.json `dependencies` names missing under node_modules; dev dependencies present. */
  readonly missingDependencies: readonly string[];
  readonly devDependenciesPresent: readonly string[];
  readonly testScratchPresent: boolean;
}

/** `<INIT_BASE>/<instance>/kept/`: root copies written on success (spec §1.2 --source). */
export interface KeptRef {
  readonly dir: string;
  /** File name → sha256 of the kept copy. */
  readonly files: Readonly<Record<string, string>>;
}

export interface InitArgs {
  readonly instance: string;
  readonly draft: string | null;
  readonly source: string | null;
  readonly sourceDigestConfirmed: string | null;
  readonly bunArchive: string | null;
  readonly bunSums: string | null;
  /** `--kit-file` / `--kit-digest-confirmed` (install.sh's hand-over): the kit file the operator gave it, and its verified sha256. */
  readonly kitFile: string | null;
  readonly kitDigestConfirmed: string | null;
  readonly yes: boolean;
  /** `--decide <item-id>=<option>`, in command-line order (an id at most once). */
  readonly decide: ReadonlyMap<string, string>;
  readonly resume: boolean;
  readonly dryRun: boolean;
  /** `--questions`: list what would be asked (questions.ts); always a dry run. */
  readonly questions: boolean;
  readonly pairName: string;
  /** `--pair-name` was typed: without it, a host already paired keeps the name it was paired under (run.ts pairedArgs). */
  readonly pairNameGiven: boolean;
  readonly noPair: boolean;
  /** `--abort`: forget the answers a run that did not converge kept (answers_pending.ts); nothing else is done. */
  readonly abort: boolean;
}

/** One journal line (spec §7): detail holds no secret, ever. */
export type JournalPhase = 'begin' | 'done' | 'noop' | 'failed' | 'rolled_back' | 'skipped';
export interface JournalRecord {
  readonly v: 1;
  readonly seq: number;
  readonly at: string;
  /** 16 hex: one run. */
  readonly run: string;
  readonly item: string;
  readonly phase: JournalPhase;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface CompareCtx {
  readonly source: StagedSource | null;
  readonly kept: KeptRef | null;
  readonly pin: string | null;
  readonly bunArchive: string | null;
  readonly args: InitArgs;
  /** Journal records of an unfinished run (`begin` without a terminal record). */
  readonly journalOpen: readonly JournalRecord[];
  /** An earlier run replaced the Bun and stopped before a restart (journal_format.ts bunUnconfirmed); absent: no. */
  readonly bunUnconfirmed?: boolean;
  readonly lock: LockState;
  /**
   * Root's kept install.sh when it exists BEFORE this run (run.ts keptInstallOf), else
   * null/absent: a printed apply command names it only then (owner ruling 2026-12-17).
   */
  readonly keptInstall?: string | null;
  /** What run.ts learned about the APIs' MariaDB account before comparing (absent: nothing). */
  readonly account?: AccountKnown;
}

/**
 * WHAT IS KNOWN OF THE APIs' MARIADB ACCOUNT BESIDE THE HOST FACTS (run.ts accountKnown):
 *   - `refused`: an earlier run sent MariaDB the statements and MariaDB refused them — the
 *     sentence that run journaled (its error number, never its text), or null;
 *   - `held`: for an API whose configuration file is already on this server while the other's is
 *     missing, the account that file names and whether MariaDB lets it in with the password the
 *     file holds. Never the password.
 */
export interface AccountKnown {
  readonly refused: string | null;
  readonly held: { readonly v2?: HeldAccount; readonly v1?: HeldAccount };
  /**
   * An API configuration file ALREADY on this server, read by root, connects to a MariaDB of THIS
   * machine (a socket file, or localhost / 127.0.0.1 / ::1): the APIs read from it on every
   * request, written by this run or not (C11 S3#1). False when no such file was read — never
   * guessed from a file init could not read.
   */
  readonly configuredHere?: 'socket' | 'tcp' | null;
}
export interface HeldAccount {
  readonly user: string;
  readonly accepted: boolean;
}

/* ── items (spec §4.1) ───────────────────────────────────────────────────────────────── */

export type ItemList = 'right' | 'change' | 'decision';
export type ItemArea =
  | 'host'
  | 'selinux'
  | 'account'
  | 'home'
  | 'bun'
  | 'code'
  | 'declaration'
  | 'provision'
  | 'api_config'
  | 'web'
  | 'verify'
  | 'pair'
  | 'init';

export interface ItemOption {
  readonly id: string;
  readonly label: string;
  readonly resolves: 'act' | 'skip' | 'manual' | 'relocate' | 'replace';
  /**
   * WHAT CHOOSING IT DOES, in the operator's words (item_rules.ts assertExplained: never blank,
   * never the label again). The terminal prints it under the numbered option.
   */
  readonly effect: string;
  /**
   * 'typed' ⇒ this option edits a file of the operator's, removes a secret or replaces a pairing
   * (owner decision 2026-11-28: nothing else): choosing it — by number, by id or by Enter on the
   * recommended one — asks for a typed `yes` before it counts, and it is never resolved as "the
   * only option" (decision_class.ts). Set by the PRODUCER (compare.ts, pair.ts), never inferred
   * from a label; the agreement with the action kinds is gated BOTH ways (decision_class.ts
   * typedMarkProblems).
   */
  readonly confirm?: 'typed';
}

/** The item id grammar (stable across runs; `--decide` takes it). */
export const ITEM_ID_PATTERN = /^[a-z0-9_.-]+$/;

export interface Item {
  readonly id: string;
  readonly list: ItemList;
  readonly area: ItemArea;
  readonly title: string;
  readonly facts: readonly string[];
  readonly commands: readonly string[];
  readonly diff?: { readonly path: string; readonly unified: string };
  /**
   * WHY IT MATTERS, in the operator's words. Required on every decision (item_rules.ts
   * assertExplained, checked where the item is built); absent on `right` and `change` items.
   */
  readonly why?: string;
  readonly options?: readonly ItemOption[];
  /** The RECOMMENDED option: marked in the report and the prompt, and what Enter takes. */
  readonly defaultOption?: string;
  /**
   * Why init recommends none (it cannot tell which is right from the host alone). A decision
   * carries EXACTLY ONE of `defaultOption` and this; the terminal prints it and Enter takes nothing.
   */
  readonly noRecommendation?: string;
  /** Ids of the items this one runs after. */
  readonly after: readonly string[];
  readonly action?: InitAction;
  readonly secret?: 'v2_env' | 'v1_config';
  readonly blocking: boolean;
  readonly optional: boolean;
  /** true ⇒ only a typed answer or --decide resolves it, never --yes. */
  readonly operatorFile: boolean;
  /** true ⇒ the change affects every site on the host; never --yes. */
  readonly hostWide: boolean;
}

/* ── actions (spec §4.2) ─────────────────────────────────────────────────────────────── */

export type InitAction =
  | { readonly kind: 'group_add'; readonly name: string }
  | { readonly kind: 'user_add_own'; readonly name: string }
  | { readonly kind: 'user_add_in'; readonly name: string; readonly group: string }
  | { readonly kind: 'path_meta'; readonly path: string; readonly uid: number; readonly gid: number; readonly mode: number }
  | { readonly kind: 'mkdir'; readonly path: string; readonly uid: number; readonly gid: number; readonly mode: number }
  | { readonly kind: 'sebool'; readonly name: string; readonly value: boolean; readonly previous: boolean | null }
  | { readonly kind: 'fcontext_relocate'; readonly remove: readonly { readonly spec: string; readonly type: string }[] }
  | {
      readonly kind: 'bun_install';
      readonly archive: string;
      readonly sums: string | null;
      readonly asset: string;
      readonly pin: string;
      readonly table: string;
      readonly target: string;
    }
  | {
      readonly kind: 'code_install';
      readonly src: string;
      readonly dst: string;
      readonly digest: string;
      /**
       * The OTHER instances whose agent_dir is `dst` (owner ruling 2026-12-17, Q7): a restore of the
       * tree re-runs their apply too, so each root runtime copy matches the restored code. Absent = none.
       */
      readonly sharedBy?: readonly string[];
    }
  /** `body` = canonicalDeclaration(decl) (layout.ts / schema.ts). */
  | { readonly kind: 'write_declaration'; readonly body: string }
  | { readonly kind: 'provision_apply'; readonly instance: string }
  | {
      readonly kind: 'unit_restart';
      readonly units: readonly string[];
      /**
       * Sibling instances sharing this instance's agent_dir or bun_bin (declaration.shared_code=act):
       * each one's provision apply runs before the restart — its runtime copy rebuilt from the new
       * source, its units restarted by that apply (owner ruling 2026-12-17). Absent = none.
       */
      readonly applyFirst?: readonly string[];
      /** The agent_dir whose previous tree an earlier run left (DeclaredFacts.agentTreeUnconfirmed): removed once the units are up. */
      readonly settles?: string;
    }
  /**
   * The agent's socket group on one machine (owner decision 2026-11-29): create `group` when it is
   * absent, add `user` — and no other account — to it, then restart `unit` so that the running
   * Dédalo has the group (null: no unit runs it; the operator restarts it). Never removes a member.
   */
  | {
      readonly kind: 'engine_group';
      readonly group: string;
      readonly user: string;
      readonly unit: string | null;
      /** This install's own accounts (agent, v1, v2): `user` is never one of them (the exec door holds the same rule). */
      readonly installAccounts: readonly string[];
    }
  /** `socket`: the local MariaDB socket discovery found (facts.mariadb), the typed prompt's default; null = TCP by default. Never a secret. */
  | {
      readonly kind: 'v2_env';
      readonly sample: string;
      readonly path: string;
      readonly deploymentMode: WebServer | 'standalone';
      readonly socket: string | null;
      readonly account: ApiAccountSource;
    }
  | {
      readonly kind: 'v1_config';
      readonly sample: string;
      readonly path: string;
      readonly owner: string;
      readonly transport: 'socket' | 'tcp';
      readonly socket: string | null;
      readonly account: ApiAccountSource;
    }
  /**
   * What init creates in MariaDB itself (owner decision 2026-11-30), through the local `socket` as
   * its administrator: each database the APIs read that is missing, the APIs' read-only account,
   * SELECT on those databases and nothing else. `account`: `create` (it does not exist: a password
   * init generates), `reset` (it exists: a new generated password — typed yes only), `keep` (it
   * exists and keeps its password, which the operator types or another API's file holds). `user`
   * and `hosts`: the account and the host parts the statements name ('localhost' alone for
   * `create`; every host part the account already has otherwise). The database names and the
   * password are the run's (ActContext.secrets.provision), never the action's.
   */
  | { readonly kind: 'mariadb_account'; readonly socket: string; readonly account: 'create' | 'reset' | 'keep'; readonly user: string; readonly hosts: readonly string[] }
  | { readonly kind: 'apache_modules'; readonly mods: readonly string[] }
  /** act computes `after` with web_edit.ts, re-read under the TOCTOU check (beforeSha). */
  /**
   * `line`: the 1-based opener line (Vhost.line) — a file may hold several vhosts (a :80 redirect and the TLS one).
   * `alsoLines`: the openers of the same site's address-family twins IN THE SAME FILE (draft.ts
   * vhostTwins): one edit of the file, one transaction, so the second insertion never meets a
   * beforeSha the first one already changed. Absent = `line` only.
   * `removeLines`: the guide's hand-written lines this file also holds, removed in the SAME edit
   * (their discovery line numbers; the openers are shifted by what fell above them). Two items on
   * one file would carry the same beforeSha, and the second would always meet "changed since
   * shown" — the rule compare.ts states for the twins.
   */
  | {
      readonly kind: 'vhost_reference';
      readonly path: string;
      readonly beforeSha: string;
      readonly server: WebServer;
      readonly edit: 'reference';
      readonly line: number;
      readonly alsoLines?: readonly number[];
      readonly removeLines?: readonly number[];
    }
  | {
      readonly kind: 'vhost_manual_removal';
      readonly path: string;
      readonly beforeSha: string;
      readonly server: WebServer;
      readonly edit: 'remove_manual';
      readonly lines: readonly number[];
    }
  | { readonly kind: 'nginx_map_seed'; readonly path: string; readonly beforeSha: string; readonly standalone: boolean }
  | { readonly kind: 'keep_ref'; readonly files: readonly string[] }
  | { readonly kind: 'verify_agent' }
  | { readonly kind: 'pair'; readonly invocation: Omit<PairInvocation, 'token'> }
  /** B5 on two machines: seal the fragment, the token and the engine bundle into `path` (root 0600). */
  | { readonly kind: 'pair_package'; readonly name: string; readonly path: string }
  /** The sealed package, no longer needed once the work host paired: removed only when it is still init's (root 0600, the format's magic). */
  | { readonly kind: 'pair_package_remove'; readonly path: string };

export type InitActionKind = InitAction['kind'];

/**
 * WHERE THE MARIADB ACCOUNT WRITTEN INTO AN API CONFIGURATION FILE COMES FROM (compare.ts
 * accountSettling decides; run.ts apiAccountPlan turns it into the conversation's plan):
 *   - `init` — init settles it itself (the `mariadb_account` action of the same run says how);
 *   - `sibling` — the other API's configuration file, already on this server, holds it (and the
 *     `mariadb_account` action of the same run, when there is one, gives it what it lacks);
 *   - `by_hand` — asked on the terminal, with the statements; `reason`: why init does not create it here.
 * Never a name, never a password.
 */
export type ApiAccountSource =
  | { readonly how: 'init' }
  | { readonly how: 'sibling'; readonly from: 'v2' | 'v1' }
  | { readonly how: 'by_hand'; readonly reason: string };

/* ── the operator (init/tty.ts) ──────────────────────────────────────────────────────── */

export interface Prompter {
  /** stdin and stdout are both TTYs. */
  readonly interactive: boolean;
  /** `<question> [y/N]`; false on anything but y/yes. */
  confirm(question: string): Promise<boolean>;
  /**
   * One decision: the option id chosen; null = aborted. Enter answers the shown default unless the
   * decision is `typed` (decision_class.ts classifyDecision — the one rule both prompters follow).
   */
  choose(item: Item): Promise<string | null>;
  /** A visible value with a default; null = aborted. */
  visible(label: string, defaultValue: string | null): Promise<string | null>;
  /** Hidden input, asked twice and compared; null = aborted (Ctrl-C/Ctrl-D). Never echoed. */
  secret(label: string): Promise<string | null>;
  /**
   * Lines shown ONCE on the terminal and nowhere else (the pairing package's passphrase): never
   * through the report sinks, the journal or a log. Interactive only; a non-interactive prompter
   * shows nothing.
   */
  showOnce(lines: readonly string[]): void;
  /**
   * True when `visible(label, defaultValue)` will be answered WITHOUT asking (a kept answer:
   * answers_pending.ts keptPrompter) — then the question's "Why this is asked" is not said (C10 S3
   * #5: the paragraph stood above a question that was not asked). Absent: every question is asked.
   */
  keeps?(label: string, defaultValue: string | null): boolean;
  /** A question is open on the terminal now: its Ctrl-C is the question's (stop_signals.ts). Absent: never. */
  asking?(): boolean;
  /**
   * SYNCHRONOUSLY leaves an open question as its Ctrl-C does — the terminal back in cooked mode and
   * the prompt's line ended — for a stop that ends the process before the question's own `finally`
   * runs (a TERM/HUP re-raised: stop_signals.ts; C11 S4b F2 review #5). No question open: nothing.
   */
  abandon?(): void;
}

/* ── the I/O doors (init/host_io.ts, spec §2.2) ──────────────────────────────────────── */

/**
 * The cap a caller may raise InitIo.readOperatorFile to for a BINARY it must hash in process: the
 * Bun archive (~37 MB) and the extracted `bun` (~95 MB on x64) are read whole by bun_install.ts —
 * the 8 MiB text cap (host_io.ts READ_CAP_BYTES) refused the real archive (measured: the Debian
 * drill's bun-linux-aarch64.zip is 36 602 920 bytes). A larger requested cap is clamped to this.
 */
export const BINARY_READ_CAP_BYTES = 256 * 1024 * 1024;

export interface OperatorFile {
  readonly bytes: Uint8Array;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
  readonly sha: string;
}

/** A file discovery read and may only report: its hard links are a fact, not a refusal (InitIo.readFoundFile). */
export interface FoundFile extends OperatorFile {
  readonly links: number;
}

/** The provisioner's doors plus init's own, on the same O_NOFOLLOW + assertSafeParent rules. */
/** How far back init reads the agent's audit trail for a work host's contact: the newest this many bytes (pair.ts trailContact). */
export const AUDIT_SCAN_BUDGET_BYTES = 8 * 1024 * 1024;

/** "the newest 8 MiB" — that bound in words. */
export const scanBoundWords = (budgetBytes: number): string => `the newest ${Math.round(budgetBytes / (1024 * 1024))} MiB`;

/** A stage file read as data (host_io.ts readStageFileAt): the text, nothing there, or why it was refused. */
export type StageRead = { readonly text: string } | { readonly absent: true } | { readonly why: string };

/** install.sh's stage as init found it at its start (rerun_args.ts): its working directory, and the read of a file in it. */
export interface StageDoor {
  readonly cwd: string;
  read(dir: string, name: string, capBytes: number): StageRead;
}

/** How a backward read ended (InitIo.readRootFileBackward). */
export type BackwardRead = 'stopped' | 'start' | 'budget';

export interface InitIo extends ProvisionIo {
  /**
   * Temp `<dir>/.<base>.dedalo-init.tmp` (O_EXCL|O_NOFOLLOW), fsync, chown/chmod, rename. `pin`: what
   * the parent must be when only the grandparent is untrusted (the state tree's `shared/`; apply.ts
   * withPinnedDir) — such a path is refused without it.
   */
  writeBytesAtomic(path: string, bytes: Uint8Array, mode: number, uid: number, gid: number, pin?: PinExpectation): void;
  /** `<dir>/<name>` created O_EXCL|O_NOFOLLOW with `mode`; returns its path. */
  writeTempNamed(dir: string, name: string, bytes: Uint8Array, mode: number): string;
  /** Removes a `*.dedalo-init.tmp` file only (`pin`: as writeBytesAtomic's, for a temp beside a pinned write). */
  removeInitTemp(path: string, pin?: PinExpectation): void;
  /** Removes a tree that lies under `mustBeUnder`, never following a link; a non-directory is one unlink (host_io.ts refuseStranger: RCY-102 + the sticky-directory leaf exemption). */
  removeTree(path: string, mustBeUnder: string): void;
  renameDir(from: string, to: string): void;
  /** O_APPEND + fsync (the journal). */
  appendSync(path: string, text: string): void;
  /** Bytes + owner + mode + sha, one descriptor; capped at READ_CAP_BYTES unless `capBytes` raises it (≤ BINARY_READ_CAP_BYTES: the Bun archive and binary). */
  readOperatorFile(path: string, capBytes?: number): OperatorFile;
  /**
   * DISCOVERY ONLY (RDA-819): a file the web server loads, wherever its site keeps it. O_NOFOLLOW, a
   * regular file and the text cap as above; who could swap it (ancestors, hard links) is the caller's
   * to report, never a refusal here. Nothing is ever written from these bytes: the edit re-reads the
   * file through readOperatorFile, under the lock.
   */
  readFoundFile(path: string): FoundFile;
  /**
   * A root-only file's text, or null (absent or unreadable). A file whose GRANDPARENT is untrusted
   * (the API files in the agent's `publication_api/<api>/shared/`) is read only through its pinned
   * parent, as writeBytesAtomic writes it: `pin` states what that parent must be (act.ts sharedPin);
   * without one, or naming another directory, it is null.
   */
  readRootFile(path: string, pin?: PinExpectation): string | null;
  /**
   * readRootFile with the REASON when there is no text: `absent` when nothing is at `path`, else
   * `why` names what refused or failed (the door's own message) — for a caller that must say what it
   * could not read instead of saying nothing (C10 S2/S3 F1: the re-run's account line was lost silently).
   */
  readRootFileOrWhy(path: string, pin?: PinExpectation): { readonly text: string } | { readonly absent: true } | { readonly why: string };
  /**
   * Moves the process OUT of the directory it was started in, to `/` (C10 audit): init runs in
   * install.sh's stage and removes it on success, and a process — or a child it spawns — whose
   * working directory is gone fails any getcwd. Called once the footgun guards have judged it.
   */
  leaveWorkingDirectory(): void;
  /**
   * Takes install.sh's hand-over mark (handover.ts) from the working directory, when it is an
   * install stage: init now owns the staged fapolicyd rule. Returns that stage when a mark was
   * taken, else null. Called ONCE, by run.ts, right after the
   * guards and INIT_BASE's ancestry passed (worldOfRun), before leaveWorkingDirectory. `say`: a
   * mark that could not be removed.
   */
  takeHandover(say: (line: string) => void): string | null;
  /** handover.ts writeRuleKept: init deliberately leaves the installer's rule, said in the stage `dir`. */
  markRuleKept(dir: string, why: string, say: (line: string) => void): void;
  /**
   * A root-only file read FROM ITS END, newest line first, through the same door as readRootFile
   * (trusted ancestry or the pinned parent, O_NOFOLLOW, a regular file): each complete line is
   * handed to `visit` until it answers true (stop), the start of the file is reached, or
   * `budgetBytes` have been read. Never the whole file in memory — for the agent's audit trail,
   * append-only and never rotated (it passes any whole-file cap on a long-lived host).
   * null: absent or unreadable — the only case a reader may call "could not read".
   */
  readRootFileBackward(path: string, visit: (line: string) => boolean, budgetBytes: number, pin?: PinExpectation): BackwardRead | null;
  /**
   * Removes the operator's file at `path` only when it is still the one confirmed: a regular file
   * (never a link) whose bytes hash to `sha256`, unlinked by name after the descriptor read proved
   * it the same inode. Throws, naming why, and removes nothing otherwise.
   */
  removeOperatorFile(path: string, sha256: string): void;
  /** /proc/self/*, /proc/net/*, /proc/sys/kernel/{random/boot_id,osrelease}, /proc/locks, /proc/<pid>/status only. */
  readProcFile(path: string): string | null;
}

/** What runInit's world is made of (production: init/run.ts initHostDeps()). */
export interface InitPorts {
  readonly io: InitIo;
  /** provisionExec() ∪ initExec(): a command lives in exactly one of the two sets. */
  readonly exec: ProvisionExec & InitExec;
  readonly lock: LockIo;
  readonly prompter: Prompter;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly now: () => Date;
  /** process.geteuid(). */
  readonly euid: () => number | null;
  /** process.execPath, import.meta.dir, process.cwd() — the footgun guards' inputs. */
  readonly execPath: string;
  readonly codeDir: string;
  readonly cwd: string;
}

/** The draft-only layout choice (spec S6), named here for the draft/compare contract. */
export type DraftLayout = LayoutKind;
