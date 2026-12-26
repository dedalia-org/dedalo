/**
 * THE SPAWN CONTRACTS of the root-run provisioner — types and closed value sets only. The
 * implementations live in src/exec.ts (the ONE spawning file); this module is what every pure
 * consumer (plan, compare, the init orchestrator, the FakeHost) imports instead, so naming a
 * command never pulls a spawner into a zero-dependency module.
 *
 * Two closed sets, disjoint by construction (tests/init_exec.test.ts holds the key sets apart):
 *   - ProvisionExec — `provision check|apply` (read-only probes, validation, the apply-owned
 *     SELinux label commands). Never creates an account, never sets a boolean.
 *   - InitExec — `provision init` only: discovery commands, the account creators, a2enmod,
 *     setsebool, the Bun unpack and the engine-side pairing child. `init/act.ts` is the only
 *     caller of the creators (tests/init_account_door.test.ts).
 *
 * ZERO-DEPENDENCY (tests/provision_zero_dep.test.ts): node: builtins and ./layout only.
 */

/** One finished child: exit code (127 = the binary is absent), captured text. */
export type ExecResult = { code: number; stdout: string; stderr: string };

/** The exit of a child the door's bound killed (SIGKILL): src/exec.ts provisionSpawner. */
export const TIMED_OUT_CODE = 124;

/**
 * One fapolicyd PROBE's bound — install.sh's PROBE_S (5 s; tests/init_install_sh.test.ts holds
 * them equal): the reload of rules.d (`fagenrules --load`) and the program run to see its outcome
 * answer in well under a second; a wedged daemon must stop the probing, never stall root's run
 * (beta9 review of 8baab869cf #1: 20 probes × the generic 60 s was 20 minutes).
 */
export const FAPOLICYD_PROBE_TIMEOUT_MS = 5_000;

/**
 * The assets the pinned Bun release ships for the CPUs a publication host may have, in the
 * order `.bun-sha256` lists them (spec §1.3). install.sh's asset table is held equal to it.
 */
export const BUN_ASSETS = Object.freeze(['bun-linux-aarch64', 'bun-linux-x64-baseline', 'bun-linux-x64'] as const);
export type BunAsset = (typeof BUN_ASSETS)[number];

/**
 * The SELinux booleans init may READ (getsebool) — the closed set of spec S9. setsebool admits
 * the set minus `httpd_graceful_shutdown` (read, never written). src/provision/selinux.ts
 * re-exports this definition; it lives here because the exec validators need it and this
 * module may not import selinux.ts's renderers.
 */
export const SELINUX_BOOLEANS = Object.freeze([
  'httpd_can_network_connect',
  'httpd_can_network_connect_db',
  'httpd_can_network_relay',
  'httpd_enable_homedirs',
  'httpd_graceful_shutdown',
  'httpd_use_cifs',
  'httpd_use_fusefs',
  'httpd_use_nfs',
] as const);
export type SelinuxBoolean = (typeof SELINUX_BOOLEANS)[number];
/** Read to decide, never written (spec S9). */
export const SELINUX_READ_ONLY_BOOLEANS: readonly SelinuxBoolean[] = Object.freeze(['httpd_graceful_shutdown']);

/**
 * The Apache modules the rendered web include and the engine's Apache media rules need
 * (spec §2.4). init enables only these (Debian a2enmod), never on EL; a root census
 * (test/unit/publication_host_apache_modules_census.test.ts) holds the set equal to the needs.
 */
// alias: the media rules' `Alias /dedalo/media`, the v1 `Alias` and the v2 `RedirectMatch` (C10 review3 #1)
export const APACHE_MODULES = Object.freeze(['ssl', 'alias', 'proxy', 'proxy_http', 'proxy_fcgi', 'headers', 'rewrite'] as const);
export type ApacheModule = (typeof APACHE_MODULES)[number];

/**
 * The SELinux policy module's name, file name and priority (selinux_module.ts re-exports them): here
 * because the exec door validates against them and must not import the renderer (the root map
 * renderer's closure includes src/exec.ts).
 */
export const SELINUX_MODULE_NAME = 'dedalo_publication_host';
export const SELINUX_MODULE_FILE = `${SELINUX_MODULE_NAME}.cil`;
export const SELINUX_MODULE_PRIORITY = 400;

/** `semanage <kind> -l -C -n`: the local customisations of one kind. */
export type SemanageKind = 'fcontext' | 'port';

/** One restorecon target (selinux.ts restoreconTargets): `-R` only when `recursive`. */
export interface RestoreconTarget {
  readonly path: string;
  readonly recursive: boolean;
}

/** The nologin shells useradd may be given (first real file wins, spec §5.1). */
export const NOLOGIN_SHELLS = Object.freeze(['/usr/sbin/nologin', '/sbin/nologin'] as const);

/**
 * The one engine-side pairing child (spec §6 B5): `setsid --wait runuser -u <user> -- <bun>
 * --no-install <checkout>/scripts/publication_host_pair.ts <verb> <name> --fragment <f>
 * --token-stdin [--dry-run]`. The token reaches the child's stdin ONLY — never argv, never env.
 */
export interface PairInvocation {
  readonly user: string;
  readonly bun: string;
  readonly checkout: string;
  readonly verb: 'add' | 'replace';
  readonly name: string;
  readonly fragment: string;
  readonly dryRun: boolean;
  /** Keys ⊆ PATH, HOME, LC_ALL, DEDALO_*; values without NUL or newline. */
  readonly env: Readonly<Record<string, string>>;
  readonly token: string;
  /** `--public-url`: the site's origin as init judged it from the vhost (null: no site, none passed). */
  readonly publicUrl: string | null;
}

/** `--pair-name` grammar (spec §1.2): the engine's registry name for this agent. */
export const PAIR_NAME_PATTERN = /^(?!pairing_)[a-z][a-z0-9_]{1,31}$/;

/** The name a RETIRED tree is renamed to before `removeTree` (retire.ts): the only argument that door admits. */
export const RETIRED_SUFFIX = '.dedalo-provision.retired';

/**
 * FAPOLICYD'S CLOSED SET (`provision apply`, root only): its state, its rule compiler and its
 * trust-source update, its restart — fixed argv (src/exec.ts fapolicydExec), no argument from anyone.
 */
export interface FapolicydExec {
  /** `systemctl is-active --quiet fapolicyd.service` = 0. */
  fapolicydActive(): boolean;
  /** `fagenrules --load`: rules.d compiled, a running daemon told to read it (the `fapolicyd-rules-load` op). */
  fapolicydRulesLoad(): ExecResult;
  /**
   * The same `fagenrules --load`, bounded by FAPOLICYD_PROBE_TIMEOUT_MS (exit 124 past it): init's
   * reload before `bun.install` runs the Bun it extracts (init/bun_admit.ts) — install.sh's
   * fapolicyd_load bounds it the same way.
   */
  fapolicydRulesLoadBounded(): ExecResult;
  /** `fapolicyd-cli --update`: the daemon rereads its trust sources (the `fapolicyd-update` op, after a retired trust file went). */
  fapolicydUpdate(): ExecResult;
  /**
   * `systemctl try-restart fapolicyd.service`: a running daemon restarted, so it has READ rules.d
   * when the command returns (its ExecStartPre runs fagenrules; Type=notify) — `fagenrules --load`
   * only signals it, and a program run right after may still meet the old rules. init's `bun.install`
   * (init/bun_admit.ts): the Bun it extracts runs the moment the rule that admits it is written.
   */
  fapolicydRestart(): ExecResult;
}

/**
 * The provisioner's closed set (33 commands, spec §2.4; the 25th is retire.ts's, 26-29 the SELinux
 * policy module's, selinux_module.ts; 30-31 the listed v2 scratch instances that are no slot, plan.ts
 * `scratch-clear`; 32-33 the v2 socket group's, plan.ts `group-create` / `group-join`). Synchronous:
 * `provision` is a sync CLI.
 */
export interface ProvisionExec {
  userId(name: string): number | null; //               ['id','-u',name]
  groupId(name: string): number | null; //              ['getent','group',name]
  /** The account's database groups: primary + all (primary included). null = unknown user. */
  userGroups(name: string): { primary: number; all: number[] } | null; // ['id','-g',name] + ['id','-G',name]
  /** A bare unit name means `<unit>.service`; a name ending `.timer` is that timer (the audit rotation's). */
  /** `needsReload`: `systemctl show --property=NeedDaemonReload --value` says yes (absent: not observed). */
  unitState(unit: string): { enabled: boolean; active: boolean; needsReload?: boolean }; // is-enabled / is-active --quiet / show
  daemonReload(): ExecResult; //                         ['systemctl','daemon-reload']
  enableUnit(unit: string): ExecResult; //               ['systemctl','enable',<unit>.service]
  startUnit(unit: string): ExecResult; //                ['systemctl','start',<unit>.service]
  restartUnit(unit: string): ExecResult; //              ['systemctl','restart',<unit>.service]
  reloadUnit(unit: string): ExecResult; //               ['systemctl','reload',<unit>.service]
  webConfigtest(bin: string, server: 'apache' | 'nginx'): ExecResult; // [<a WEB_CONFIGTEST_CANDIDATES[server] entry>,'-t']
  visudoCheck(file: string): ExecResult; //              ['visudo','-cf',file]
  visudoCheckPolicy(): ExecResult; //                    ['visudo','-c'] — the whole policy, includes and all
  /** The audit contract (src/instance/roots.ts): the trail is append-only by the kernel (FS_APPEND_FL). */
  appendOnly(file: string): ExecResult; //               ['chattr','+a',file]
  // ── 14-24: spec §2.4 (provision init, step 1) ──
  fpmConfigtest(bin: string): ExecResult; //             [bin,'-t'] — bin ∈ FPM_BIN_PATTERN, a real file
  apacheIncludes(bin: string): ExecResult; //            [bin,'-t','-D','DUMP_INCLUDES'] — bin ∈ APACHE_DUMP_CANDIDATES
  nginxDump(bin: string): ExecResult; //                 [bin,'-T'] — bin ∈ WEB_CONFIGTEST_CANDIDATES.nginx
  selinuxMode(): ExecResult; //                          ['getenforce'] — 127 = absent
  semanageLocal(kind: SemanageKind): ExecResult; //      ['semanage',kind,'-l','-C','-n']
  semanageImport(file: string): ExecResult; //           ['semanage','import','-f',file] — the root 0600 import temp
  /** One call per `recursive` value, recursive first; the results are joined (first failing code wins). */
  restorecon(targets: readonly RestoreconTarget[], dryRun: boolean): ExecResult; // ['restorecon',[-R],[-n],'-v','--',…]
  getsebool(name: string): ExecResult; //                ['getsebool',name] — name ∈ SELINUX_BOOLEANS
  systemdVersion(): ExecResult; //                       ['systemctl','--version']
  semanagePortList(): ExecResult; //                     ['semanage','port','-l','-n']
  selinuxLabel(paths: readonly string[]): ExecResult; // ['stat','-c','%C %n','--',…] — 1-32 clean absolute paths
  /** A RETIRED tree (retire.ts): only a root-owned 0700 directory named `*.dedalo-provision.retired`. */
  removeTree(path: string): ExecResult; //               ['rm','-rf','--one-file-system','--',path]
  // ── 26-29: the SELinux policy module (selinux_module.ts, spec §9.8) — no argument but the one file ──
  semoduleList(): ExecResult; //                         ['semodule','--list-modules=full']
  /**
   * `semodule -X 400 -E dedalo_publication_host`, run in a fresh root 0700 directory the door creates
   * (and removes): the extracted source's text, null when nothing was extracted.
   */
  semoduleExtract(): { readonly result: ExecResult; readonly text: string | null };
  /** The module source (selinux_module.ts selinuxModulePath): a root-owned regular file named `dedalo_publication_host.cil`, not group/other-writable. */
  semoduleInstall(file: string): ExecResult; //          ['semodule','-X','400','-i',file]
  semoduleRemove(): ExecResult; //                       ['semodule','-X','400','-r','dedalo_publication_host']
  // ── 30-31: the v2 scratch template's instances (plan.ts `scratch-clear`, RCY-104 × RCY-373) ──
  /** `v2Unit`: a bare unit name (UNIT_NAME_PATTERN). Read-only: what systemd lists of its scratch template, failed ones included. */
  scratchInstances(v2Unit: string): ExecResult; //       ['systemctl','list-units','--all','--plain','--no-legend','<v2Unit>-scratch@*.service']
  /**
   * Only `<unit>-scratch@<port>.service` (SCRATCH_INSTANCE_PATTERN): stop, then reset-failed (a
   * failed instance stays listed until then; reset-failed's own result is not the step's).
   */
  clearScratchInstance(unit: string): ExecResult; //     ['systemctl','stop',unit] + ['systemctl','reset-failed',unit]
  // ── 32-33: the v2 socket group (owner ruling 2026-12-17, Q5/RCZ-049; plan.ts group-create / group-join) ──
  /** Only `<instance>_v2sock` (exec.ts v2SocketGroupProblem). */
  v2SocketGroupCreate(instance: string, group: string): ExecResult; //     ['/usr/sbin/groupadd','--system',group]
  /** Only a web server's account (layout.ts WEB_SERVER_ACCOUNTS) into a `_v2sock` group. */
  v2SocketGroupJoin(instance: string, group: string, user: string): ExecResult; // ['/usr/sbin/usermod','-aG',group,user]
}

/**
 * `provision uninstall`'s closed set (3 commands; owner ruling 2026-12-24): what takes away again. Its only
 * caller is uninstall.ts, after the operator confirmed the list; no other command of root's reaches it.
 */
export interface UninstallExec {
  /** A bare unit name (`x` = x.service, `x.timer`): stopped, then disabled, then its failed state forgotten. */
  stopAndDisable(unit: string): ExecResult; //           ['systemctl','stop',u] + ['systemctl','disable',u] + ['systemctl','reset-failed',u]
  /** Never root, never a web server's or everybody's account. No home and no file is removed (never `-r`). */
  userRemove(name: string): ExecResult; //               ['/usr/sbin/userdel',name]
  /** Never root's group, a web server's, or the group every publication host shares. */
  groupRemove(name: string): ExecResult; //              ['/usr/sbin/groupdel',name]
}

/**
 * An instance of a v2 scratch TEMPLATE (`<v2 unit>-scratch@<port>.service`, layout.ts
 * V2_SCRATCH_TEMPLATE_SUFFIX): the only name `clearScratchInstance` admits. The port is the polkit
 * rule's shape (1-5 digits, no leading zero); the unit stem UNIT_NAME_PATTERN's alphabet.
 */
export const SCRATCH_INSTANCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9@._-]{0,63}-scratch@[1-9][0-9]{0,4}\.service$/;

/* ── the two doors of init's last screen (clarity plan P4) ─────────────────────────── */

/** curl, by absolute path (every supported OS: /usr/bin/curl; install.sh already requires it online). */
export const PUBLIC_PROBE_CURL = '/usr/bin/curl';
/** A URL path the probe may ask for: the API paths' own alphabet, never `..` (checked apart). */
export const PUBLIC_PROBE_PATH_PATTERN = /^\/[A-Za-z0-9._/-]{0,511}$/;
/** A dotted IPv4 address (each part judged ≤ 255 apart): where the site's name is resolved to. */
export const PUBLIC_PROBE_ADDRESS_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/;
/** curl's own bounds, in seconds, and the spawn's ceiling above them. */
export const PUBLIC_PROBE_CONNECT_SECONDS = 3;
export const PUBLIC_PROBE_MAX_SECONDS = 8;
export const PUBLIC_PROBE_TIMEOUT_MS = 12_000;
/** What curl prints (nothing of the body: it goes to /dev/null): status, Content-Type, the redirect's target. */
export const PUBLIC_PROBE_WRITE_OUT = '%{http_code}\\t%{content_type}\\t%{redirect_url}';

/**
 * ONE request THROUGH THE WEB SERVER of this host, as a visitor's browser would send it, without
 * leaving the machine: the site's own name (SNI and Host), resolved to an address of THIS host.
 * A redirect is reported, never followed.
 */
export interface PublicProbeRequest {
  /** The scheme of the site's vhost: `https`, or `http` for a vhost without TLS. */
  readonly scheme: 'https' | 'http';
  /** The site's domain (layout.ts DOMAIN_PATTERN). */
  readonly domain: string;
  /** The vhost's port. */
  readonly port: number;
  /** An IPv4 address of this host the vhost listens on (127.0.0.1 for a wildcard vhost). */
  readonly address: string;
  readonly path: string;
  /** Only after a first request showed the certificate is not trusted: the routes are still judged. */
  readonly insecure: boolean;
}

/** The MariaDB command-line client, first real file wins (mariadb-client on Debian/Ubuntu, mariadb on EL). */
export const MARIADB_CLIENT_CANDIDATES = Object.freeze(['/usr/bin/mariadb', '/usr/bin/mysql'] as const);
/** The client's own connect bound, in seconds, and the spawn's ceiling above it. */
export const MARIADB_CONNECT_SECONDS = 5;
export const MARIADB_GRANTS_TIMEOUT_MS = 15_000;
/** The one statement the door sends: the grants of the account it connected as. */
export const MARIADB_GRANTS_STATEMENT = 'SHOW GRANTS';
/** The other statement the door sends: the databases the connected account can see. */
export const MARIADB_DATABASES_STATEMENT = 'SHOW DATABASES';
/**
 * The third fixed statement, asked only as the administrator: EVERY account MariaDB holds, with
 * its host part (review d85c7665e6 F1: read at 'localhost' only, an existing `<entity>_ro`@'%' was
 * "absent", and the account init then created at 'localhost' shadowed it — the old password was
 * refused through the socket, measured). Names and host parts only: no password hash is selected.
 */
export const MARIADB_ACCOUNTS_STATEMENT = 'SELECT User, Host FROM mysql.user';
/**
 * A host part init may write between single quotes in a statement: a name, an address, or a
 * pattern of them (`%`, `_`). An account at any other host part (a netmask, a quote) exists, but
 * init cannot name it: by hand.
 */
export const MARIADB_HOST_PART = /^[A-Za-z0-9._%:-]{1,253}$/;
/** The host part of the account init creates: MariaDB sees a connection through its socket file as coming from localhost. */
export const MARIADB_LOCAL_HOST = 'localhost';
/**
 * How a database init creates is made (the by-hand statement init prints is the same one,
 * init/grants.ts createDatabaseStatement): the character set and collation the work system's
 * publication gives every table it writes (src/diffusion/targets/mariadb/sql_generator.ts).
 */
export const DATABASE_CREATE_OPTIONS = 'CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci';
/** The option file's name inside the door's own one-use 0700 directory. */
export const MARIADB_OPTION_FILE = 'client.cnf';
/**
 * A one-use option directory older than this is a leftover (its run was killed before it could
 * remove it: SIGKILL, a power cut): the next init removes it. Four times the door's own ceiling,
 * so the directory of another instance's init, in its grants check right now, is never one.
 */
export const MARIADB_OPTION_STALE_MS = 4 * MARIADB_GRANTS_TIMEOUT_MS;
/**
 * A MARIADB DATABASE NAME — THE ONE GRAMMAR (review 2c8d3d9bb9 F8). Three doors read a database
 * name and each had its own: the draft and the API configurations took `[A-Za-z0-9_.@-]{1,80}`
 * (init/api_config.ts), init's `SHOW DATABASES` reading the same (init/grants.ts), and the agent's
 * release install repeated a name from a v2 health answer only under `[A-Za-z0-9_$]{1,64}`
 * (releases/install.ts) — so a database init had accepted (`web-museo`) was never named when the
 * release could not read it, and a name of 65 to 80 characters was accepted that MariaDB refuses.
 *
 * What it is, measured on MariaDB 12.2 (CREATE DATABASE, GRANT … ON \`name\`.*, SHOW GRANTS):
 *   - letters, digits, `_`, and `.` `@` `-`: all valid inside the backticks every statement init
 *     prints puts around a name, and none of them means anything to a backtick-quoted identifier,
 *     to a GRANT pattern (only `_` and `%` do, and grants.ts escapes `_`), to the single quotes
 *     of the v1 and v2 configuration files, or to a JSON key of the v2 health answer;
 *   - no `$` (MariaDB allows it; the v2 env file is read by Bun, where `$NAME` is special even
 *     inside single quotes — api_config.ts), no backtick, quote, backslash or space;
 *   - at most 64 characters: MariaDB's own limit (`ERROR 1102 Incorrect database name` at 65);
 *   - never one of MariaDB's OWN schemas (MARIADB_SYSTEM_SCHEMAS, any case — RCY-261): the names
 *     this grammar takes are the databases the public, anonymous API account is granted SELECT
 *     on, and `mysql` holds every account's password hash, performance_schema and sys query text.
 *     The refusal is IN the grammar, so every door that reads a name (the draft, the panel's
 *     draft, the root admin door's GRANT, SHOW DATABASES, the release check) refuses it alike.
 *
 * It lives here because every reader may import this module (src/exec.ts and the agent's runtime
 * may not import init/api_config.ts). Gate: tests/database_name.test.ts.
 */
export const DATABASE_NAME = /^(?!(?:mysql|information_schema|performance_schema|sys)$)[A-Za-z0-9_.@-]{1,64}$/i;

/** MariaDB's own schemas — DATABASE_NAME's lookahead, spelled for a refusal's words. */
export const MARIADB_SYSTEM_SCHEMAS: readonly string[] = Object.freeze(['mysql', 'information_schema', 'performance_schema', 'sys']);

/** The system schema a name spells (lower-cased), or null — for the refusal's words only. */
export function mariadbSystemSchema(name: string): string | null {
  const lower = name.toLowerCase();
  return MARIADB_SYSTEM_SCHEMAS.includes(lower) ? lower : null;
}

/**
 * The grammars of the door's values — init/api_config.ts VALUE_GRAMMARS's, restated here because
 * src/exec.ts may not import that module (the root map renderer's closure holds exec.ts);
 * tests/init_exec.test.ts holds the two equal.
 */
export const MARIADB_DOOR_GRAMMARS = Object.freeze({
  host: /^[A-Za-z0-9.-]{1,253}$/,
  socket: /^\/[A-Za-z0-9._/-]{1,200}$/,
  port: /^[0-9]{1,5}$/,
  user: /^[A-Za-z0-9_.@-]{1,80}$/,
  secret: /^[^\s\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}\uFFFD'\\$]{8,256}$/u,
});

/**
 * `SHOW GRANTS` AS THE ACCOUNT THE PUBLIC APIs CONNECT AS. The password reaches the client in an
 * option file ONLY — a 0600 file in a 0700 directory the door creates under root's /run and
 * removes before it returns — never argv, never the environment, never a log.
 */
export interface GrantsRequest {
  /** The socket file, or null for the network transport (`host` and `port` then). */
  readonly socket: string | null;
  readonly host: string;
  readonly port: string;
  readonly user: string;
  readonly password: string;
}

/**
 * WHAT INIT CREATES IN MARIADB ITSELF (owner decision 2026-11-30: `provision init` creates the
 * databases the draft names and the APIs' read-only account, instead of printing the statements):
 * through the LOCAL socket, as the account init runs as (root: MariaDB's unix_socket
 * administrator). The statements are built by the door from these values alone (src/exec.ts
 * adminProvisionStatements) — each database created if it is missing, the account as `account`
 * says, `GRANT SELECT` on each named database and nothing else — and reach the client on its
 * STDIN: THIS door puts the password in no argv, no environment, no file and no log. (The proof
 * that follows it — init/act.ts connects AS the account through mariadbShowGrants — holds the
 * password as that door does: in its one-use 0600 option file under root's 0700 /run directory,
 * removed before it returns.)
 */
export interface AdminProvisionRequest {
  readonly socket: string;
  /** Each under DATABASE_NAME; at least one, none twice. */
  readonly databases: readonly string[];
  readonly user: string;
  /**
   * The host parts of the account the statements name (each under MARIADB_HOST_PART, at least
   * one, none twice). `create`: exactly MARIADB_LOCAL_HOST — init creates an account nowhere
   * else. `keep` / `reset`: every host part the account ALREADY has in MariaDB, so that no
   * second row is made beside an existing one.
   */
  readonly hosts: readonly string[];
  /**
   * `create`: CREATE USER IF NOT EXISTS with `password`. `reset`: the same, then ALTER USER — an
   * account that exists gets `password` (the operator typed yes to exactly that). `keep`: no
   * statement names a password; the account exists and keeps its own.
   */
  readonly account: 'create' | 'reset' | 'keep';
  /** Required for `create` and `reset` (the `secret` grammar); null for `keep`. */
  readonly password: string | null;
}

/**
 * `accessAs` (init/media_access.ts): may THIS identity search (`x`) or list (`r-x`) a directory?
 * The identity is the agent unit's: its account, its Group=, its supplementary groups.
 */
export interface AccessRequest {
  readonly user: string;
  /** The process's primary group (the unit's Group=, else the account's own). */
  readonly group: string;
  /** Its supplementary groups, each named. */
  readonly groups: readonly string[];
  readonly path: string;
  readonly need: 'search' | 'list';
}

/** `provision init`'s closed set (35 commands, spec §2.4). Synchronous, timeout COMMAND_TIMEOUT_MS. */
export interface InitExec {
  unameMachine(): ExecResult; //                         ['uname','-m']
  passwdDb(): ExecResult; //                             ['getent','passwd']
  groupDb(): ExecResult; //                              ['getent','group']
  passwdLookup(name: string): ExecResult; //             ['getent','passwd',name] — exit 2 = absent
  groupLookup(name: string): ExecResult; //              ['getent','group',name]
  unitShow(unit: string): ExecResult; //                 ['systemctl','show',<unit>.service,'-p',…] (UNIT_SHOW_PROPERTIES)
  listCandidateUnits(): ExecResult; //                   ['systemctl','list-units',…CANDIDATE_UNIT_PATTERNS]
  polkitVersion(): ExecResult; //                        ['pkaction','--version'] — 127 = absent
  apacheVhosts(bin: string): ExecResult; //              [bin,'-S']
  apacheModules(bin: string): ExecResult; //             [bin,'-M']
  fpmDump(bin: string): ExecResult; //                   [bin,'-tt']
  phpVersion(bin: string): ExecResult; //                [realpath(bin),'-n','-r','echo PHP_VERSION;']
  groupAdd(name: string): ExecResult; //                 ['groupadd','--system',name]
  userAddOwnGroup(name: string, shell: string): ExecResult; // useradd --system --no-create-home --shell <s> --user-group n
  userAddInGroup(name: string, group: string, shell: string): ExecResult; // … -g <group> n
  enableApacheModules(mods: readonly string[]): ExecResult; // ['a2enmod','-q',…] — Debian only
  disableApacheModules(mods: readonly string[]): ExecResult; // ['a2dismod','-q',…] — Debian only
  unzipBun(zip: string, asset: string, dest: string): ExecResult; // ['unzip','-q','-o','-j',zip,'<asset>/bun','-d',dest]
  bunVersion(bin: string): ExecResult; //                [bin,'--version']
  bunVersionProbe(bin: string): ExecResult; //           [bin,'--version'], FAPOLICYD_PROBE_TIMEOUT_MS: a reload's outcome (init/bun_admit.ts)
  pairAsEngine(invocation: PairInvocation): ExecResult; // setsid --wait runuser … (stdin = token, 120 s)
  setsebool(name: string, value: boolean): ExecResult; // ['setsebool','-P',name,'on'|'off']
  webVersion(bin: string): ExecResult; //                [bin,'-v']
  // ── the agent's socket group on one machine (owner decision 2026-11-29; init/act.ts is the only caller) ──
  /** `group` must be `dedicatedEngineGroup(<some account>)`'s shape: a name ending in ENGINE_GROUP_SUFFIX. */
  engineGroupCreate(group: string): ExecResult; //       ['/usr/sbin/groupadd','--system',group]
  /** `group` must equal dedicatedEngineGroup(user): an account joins its OWN dedicated group, nothing else; never root. */
  /** Refused (thrown) when `user` is one of `installAccounts` (this install's agent, v1, v2 accounts). */
  engineGroupJoin(group: string, user: string, installAccounts: readonly string[]): ExecResult; // ['/usr/sbin/usermod','-aG',group,user]
  /** Only a Dédalo work-system unit (WORK_UNIT_PATTERN): reset-failed, then restart. */
  restartWorkUnit(unit: string): ExecResult; //          ['systemctl','restart',<unit>.service]
  // ── the last screen (clarity plan P4): read-only, nothing leaves this host ──
  /** `curl -q --silent … --max-redirs 0 --resolve <domain>:<port>:<address> -- <scheme>://<domain>[:port]<path>`: status, type, redirect. */
  publicProbe(request: PublicProbeRequest): ExecResult;
  /** `<mariadb client> --defaults-file=<one-use 0600 file> --batch --skip-column-names --execute='SHOW GRANTS'`; 127 = no client. */
  mariadbShowGrants(request: GrantsRequest): ExecResult;
  /**
   * `SHOW DATABASES` as that same account, the same way (one-use 0600 option file): a database is
   * listed only when it exists AND the account may read it. 127 = no client.
   */
  mariadbShowDatabases(request: GrantsRequest): ExecResult;
  /**
   * `SHOW DATABASES` through the LOCAL socket as the account init runs as (root: MariaDB's own
   * unix_socket administrator), no password anywhere: which databases exist, asked BEFORE the
   * APIs' account does. The option file carries the socket only. An answer that is not exit 0
   * (root has a password, MariaDB is elsewhere) means "not known", never a failure. 127 = no client.
   */
  mariadbAdminDatabases(socket: string): ExecResult;
  /** `SHOW GRANTS` the same way: what the account init reaches MariaDB as may do (is it the administrator?). */
  mariadbAdminGrants(socket: string): ExecResult;
  /** MARIADB_ACCOUNTS_STATEMENT the same way: every account's name and host part. */
  mariadbAdminAccounts(socket: string): ExecResult;
  /**
   * THE ONE DOOR THAT CHANGES MARIADB (AdminProvisionRequest; init/act.ts is the only caller):
   * `<mariadb client> --defaults-file=<one-use 0600 file: the socket only> --batch
   * --skip-column-names`, the statements on STDIN. Every value is judged before anything is
   * written or spawned. stderr comes back as the client's error number and line ONLY: on an
   * error the client echoes the statement it was running, which may hold the password.
   */
  mariadbAdminProvision(request: AdminProvisionRequest): ExecResult;
  /**
   * READ-ONLY: `/usr/sbin/runuser -u <user> -g <group> [-G <g>]… -- /usr/bin/test -e <path>/.`
   * (`list`: `-- /usr/bin/find <path>/. -mindepth 1 -maxdepth 1 -print -quit`, bounded at the first entry): exit 0 = that identity may, non-zero = it may not.
   * The program DOES the lookup (and the read), so the kernel answers and an ACL counts — never a
   * permission question a `test` may answer from the bits (src/exec.ts ACCESS_TEST). Every name and
   * the path are judged first; nothing is written.
   */
  accessAs(request: AccessRequest): ExecResult;
  /**
   * Removes the one-use option directories a killed earlier run left behind (each held a
   * password): only `<base>/dedalo_mariadb_grants.XXXXXX`, a real directory (never a link), owned
   * by the account init runs as, older than MARIADB_OPTION_STALE_MS. Returns the paths removed.
   */
  sweepMariadbOptionDirs(): readonly string[];
}

/** A Dédalo work-system unit, bare (no `.service`): `dedalo-ts` or one instance of `dedalo-ts@`. */
export const WORK_UNIT_PATTERN = /^dedalo-ts(?:@[A-Za-z0-9_.-]{1,48})?$/;

/** The properties `unitShow` asks for (spec §2.4 row 6; DropInPaths names the file a sandbox value comes from, §4.3 host.unit_sandbox). */
export const UNIT_SHOW_PROPERTIES = Object.freeze([
  'LoadState',
  'ActiveState',
  'UnitFileState',
  'User',
  'Group',
  'WorkingDirectory',
  'ExecStart',
  'MainPID',
  'Environment',
  'EnvironmentFiles',
  'FragmentPath',
  'DropInPaths',
  'ProtectHome',
  'ProtectSystem',
  'InaccessiblePaths',
  'ReadOnlyPaths',
  'TemporaryFileSystem',
] as const);

/** The unit patterns `listCandidateUnits` lists (spec §2.4 row 7): the work engine, web servers, FPM, polkit, and the instances of a multi-instance MariaDB or MySQL (init/constants.ts MARIADB_INSTANCE_UNIT). */
export const CANDIDATE_UNIT_PATTERNS = Object.freeze([
  'dedalo-ts.service',
  'dedalo-ts@*.service',
  'apache2.service',
  'httpd.service',
  'nginx.service',
  'php*-fpm.service',
  'php-fpm.service',
  'php*-php-fpm.service',
  'polkit.service',
  'mariadb@*.service',
  'mysql@*.service',
  'mysqld@*.service',
] as const);

/** The pairing child's ceiling (spec §2.4 row 20). */
export const PAIR_TIMEOUT_MS = 120_000;
