/**
 * The constants `deploy/install.sh` and the TS side share (spec §1.1, S2). The trampoline's
 * gate (tests/init_install_sh.test.ts) parses the sh copies and holds them EQUAL to these; a
 * change here without the sh twin is red.
 *
 * PURE, ZERO-DEPENDENCY (tests/provision_zero_dep.test.ts).
 */

/** One entry of the source's closed layout (spec S2): a file, or a tree copied with `cp -RP`. */
export interface SourceEntry {
  /** Relative to the source root, no leading './', no '..'. */
  readonly path: string;
  readonly kind: 'file' | 'tree';
  /** Paths under a tree that are never copied (relative to the source root). */
  readonly exclude: readonly string[];
  /**
   * May be absent from a source (install.sh skips it; readStagedSource reports it null). Only the
   * v1 sample is: a kit built from a v2-only draft carries no PHP template (compare blocks a v1
   * instance whose source lacks it).
   */
  readonly optional: boolean;
}

/**
 * THE SOURCE (spec S2): exactly these entries, nothing else. On one machine it is the work
 * checkout; on two the operator copies them; the step-2 kit is this layout plus a manifest.
 * `publication/host_agent` carries its production node_modules and never `.test-tmp`.
 */
export const SOURCE_MANIFEST: readonly SourceEntry[] = Object.freeze([
  Object.freeze({ path: '.bun-version', kind: 'file', exclude: Object.freeze([]), optional: false }),
  Object.freeze({ path: '.bun-sha256', kind: 'file', exclude: Object.freeze([]), optional: false }),
  Object.freeze({
    path: 'publication/host_agent',
    kind: 'tree',
    exclude: Object.freeze(['publication/host_agent/.test-tmp']),
    optional: false,
  }),
  Object.freeze({ path: 'publication/server_api/v2/.env.example', kind: 'file', exclude: Object.freeze([]), optional: false }),
  Object.freeze({
    path: 'publication/server_api/v1/config_api/sample.server_config_api.php',
    kind: 'file',
    exclude: Object.freeze([]),
    optional: true,
  }),
] as const);

/**
 * The init flags the trampoline itself passes in the hand-over (spec §1.1 step 7), in the order
 * it writes them. Every one is also an INIT_FLAGS member (init/args.ts); the operator's own
 * flags follow them (`-- <init flags>`).
 */
export const INIT_FLAGS_HANDOVER: readonly string[] = Object.freeze([
  '--draft',
  '--source',
  '--source-digest-confirmed',
  '--bun-archive',
  '--bun-sums',
  '--kit-file',
  '--kit-digest-confirmed',
]);

/** The Bun runtime flags of the hand-over (`<bun> --no-env-file --no-install --config=<empty bunfig>`); run.ts re-checks them in /proc/self/cmdline. */
export const BUN_HANDOVER_FLAGS: readonly string[] = Object.freeze(['--no-env-file', '--no-install']);

/** The empty bunfig the trampoline writes into the stage and passes with `--config=`. */
export const EMPTY_BUNFIG_NAME = 'empty.bunfig.toml';
/**
 * How the empty bunfig is passed: `--config=<stage>/empty.bunfig.toml`, NEVER `-c`. Measured on
 * Bun 1.4.2 (P5): `-c <file> <entry>` takes <file> as the entry (nothing of ours runs), and
 * `-c=<file>` still loads `$cwd/bunfig.toml`. run.ts requires this exact argument in
 * /proc/self/cmdline (a footgun guard); deploy/install.sh writes it (tests/init_install_sh.test.ts).
 */
export const BUN_CONFIG_FLAG_PREFIX = '--config=';
/**
 * The stage directory under `<INIT_BASE>/<instance>/` (wiped and recreated 0700 by install.sh,
 * only while it holds INSTALL_LOCK_NAME).
 */
export const STAGE_DIR_NAME = 'stage';
/**
 * install.sh's own lock under `<INIT_BASE>/<instance>/`: an flock taken BEFORE the stage is
 * cleared and held across the exec into Bun (the open descriptor is inherited), so a second
 * install.sh for the same instance refuses instead of wiping a stage a running init reads. A
 * file of its own, never `init.lock`: init's instance lock opens that file anew, and an
 * inherited lock on the same file would refuse init itself.
 */
export const INSTALL_LOCK_NAME = 'install.lock';
/**
 * The operator's own install.sh command, as one line a root shell runs again from anywhere
 * (`cd <dir> && sh <script> <args…>`, each word shell-quoted; `--dry-run`/`--questions` after
 * `--` left out): written into the stage by install.sh (invocation_text) before the hand-over,
 * read by run.ts rerunCommand while no kept install.sh exists yet (C8 S2 F2: the re-run line named the
 * first command instead of quoting it). root:root 0600.
 */
export const INVOCATION_NAME = 'invocation';
/**
 * The run's own re-run command (C11 S4b F5 follow-up): RERUN_TEXT exactly as install.sh's rerun_text
 * builds it (`cd <dir> && sh <script> <args…>`, every word shell-quoted, nothing left out), one line,
 * written FRESH into the stage of every run — a temporary file in the stage renamed over the name,
 * root:root 0600 — so an earlier run's file never stands for this run. The words init quotes when
 * it prints the re-run line itself.
 */
export const RERUN_ARGS_NAME = 'rerun_args';
/** A `--questions` run's own stage under `<INIT_BASE>/<instance>/`: this prefix + install.sh's pid (install.sh QUESTIONS_STAGE_PREFIX). */
export const QUESTIONS_STAGE_PREFIX = 'questions.';
/** Root copies of the source's templates kept for re-runs without --source (spec §1.2). */
export const KEPT_DIR_NAME = 'kept';
/**
 * Root's own copy of deploy/install.sh in KEPT_DIR_NAME (owner ruling 2026-12-16, RCZ-053): the script
 * every re-run runs — never the one in the agent tree, which would judge the tree it lives in.
 */
export const KEPT_INSTALL_NAME = 'install.sh';
/**
 * The last line of deploy/install.sh (install.sh INSTALL_SH_TRAILER, gated equal): a copy whose last
 * line is anything else was cut short — empty or truncated — and is never kept, named or run (review
 * finding 6). install.sh's own first lines refuse such a copy of itself; init judges root's kept copy
 * (run.ts keptInstallOf) and the source's before keeping it (act.ts keepRef) by installScriptWhole.
 */
export const INSTALL_SH_TRAILER = '# dedalo-publication-host install.sh: end of file';

/** Whether `text` is a whole install.sh: its last line (a final newline aside) is INSTALL_SH_TRAILER. */
export function installScriptWhole(text: string): boolean {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  return body.slice(body.lastIndexOf('\n') + 1) === INSTALL_SH_TRAILER;
}

/** The verb root's kept install.sh takes for `provision apply` (owner ruling 2026-12-17, Q8). */
export const KEPT_APPLY_VERB = 'apply';
/** And for `provision check`: the same entry, the same walk before Bun (owner decision 2026-12-17). */
export const KEPT_CHECK_VERB = 'check';
/** And for `provision uninstall` (owner ruling 2026-12-24). */
export const KEPT_UNINSTALL_VERB = 'uninstall';

/**
 * THE root entry for `provision apply` on an installed host (owner ruling 2026-12-17, Q8): root's
 * kept install.sh, which walks the installed agent tree (agent_tree_trusted) before Bun runs any of
 * it. A bare `bun run … provision apply` from agent_dir is for development only.
 */
export function keptApplyCommand(initBase: string, instance: string): string {
  return keptVerbCommand(initBase, instance, KEPT_APPLY_VERB);
}

/** `sh <initBase>/<instance>/kept/install.sh <instance> <verb>`: root's entry for a provision verb. */
export function keptVerbCommand(initBase: string, instance: string, verb: typeof KEPT_APPLY_VERB | typeof KEPT_CHECK_VERB | typeof KEPT_UNINSTALL_VERB): string {
  return `sh ${initBase}/${instance}/${KEPT_DIR_NAME}/${KEPT_INSTALL_NAME} ${instance} ${verb}`;
}

/**
 * What to run while root keeps no install.sh for the instance yet (owner ruling 2026-12-17, Q9: no
 * fallback): one run with --source/--kit, which keeps it — never the agent tree's own install.sh.
 */
export function firstRunInstruction(instance: string): string {
  return `sh install.sh ${instance} --source <dir> (or --kit <file>), once: root keeps no whole copy of install.sh for this instance (none yet, or one cut short), and that run keeps it`;
}

/** Where the source holds the installer that KEPT_INSTALL_NAME copies (SOURCE_MANIFEST's publication/host_agent tree). */
export const SOURCE_INSTALL_REL = 'publication/host_agent/deploy/install.sh';

/* ── the step-2 kit (`bun run hostagent:pack` on the work host → `install.sh --kit`) ─────── */

/**
 * THE KIT: one deterministic gzip+ustar archive (src/core/publication_host/bundle_writer.ts)
 * holding `MANIFEST`, `draft.json`, `install.sh` (deploy/install.sh, byte for byte) and
 * `source/` (the SOURCE_MANIFEST layout). The MANIFEST's first line is KIT_FORMAT_LINE; every
 * other line is `<sha256>  <path>` (sha256sum's form), one per regular file of the kit except
 * the MANIFEST itself, in byte order of the path. install.sh's verify_kit holds the extracted
 * tree to it exactly (tests/init_install_sh.test.ts holds the sh twins of these constants equal).
 */
export const KIT_FORMAT_LINE = '# dedalo publication-host kit 1';
export const KIT_MANIFEST_NAME = 'MANIFEST';
export const KIT_DRAFT_NAME = 'draft.json';
export const KIT_INSTALL_NAME = 'install.sh';
export const KIT_SOURCE_DIR = 'source';
/** A kit member path: relative, `/`-separated segments of `[A-Za-z0-9._@+-]`… */
export const KIT_PATH_PATTERN = /^[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/;
/** …none of them `.` or `..`. */
export const KIT_DOT_SEGMENT_PATTERN = /(^|\/)\.\.?(\/|$)/;
/** install.sh refuses a kit listing more members than this before extracting it. */
export const KIT_MAX_ENTRIES = 20000;

/**
 * Where a local MariaDB listens on a unix socket (spec §5.8, the v1 transport), in the order
 * discovery looks: Debian/Ubuntu's mariadb-server (`/run/mysqld/mysqld.sock`; `/var/run` is a
 * link to `/run` there) and the EL family's (`/var/lib/mysql/mysql.sock`). The first that is a
 * socket is the default; none → TCP 127.0.0.1:3306 is the default, still a decision.
 */
export const MARIADB_SOCKET_CANDIDATES: readonly string[] = Object.freeze(['/run/mysqld/mysqld.sock', '/var/lib/mysql/mysql.sock']);
/** The TCP default when no local socket exists: the loopback address, never `localhost` (PHP's mysqli reads `localhost` as "use the socket"). */
/** The MariaDB server's unit and package, the same name on Debian, Ubuntu, RHEL, Rocky and Alma. */
export const MARIADB_UNIT = 'mariadb';
/**
 * The names a MariaDB (or MySQL) server's unit goes by, the packaged one first (review febefad040
 * F8: init asked systemd for `mariadb.service` alone, and a server under another name read as "not
 * installed"): Debian and the RHEL family ship `mariadb.service` with `mysql.service` and
 * `mysqld.service` as aliases; Oracle's MySQL packages ship `mysqld.service` (RHEL family) or
 * `mysql.service` (Debian, Ubuntu). A multi-instance server runs as `<name>@<instance>.service`
 * (MARIADB_INSTANCE_UNIT), which only the unit list shows.
 */
export const MARIADB_UNIT_NAMES: readonly string[] = Object.freeze(['mariadb', 'mysql', 'mysqld']);
export const MARIADB_INSTANCE_UNIT = /^(?:mariadb|mysql|mysqld)@.+\.service$/;
export const MARIADB_SERVER_PACKAGE = 'mariadb-server';
export const MARIADB_TCP_HOST = '127.0.0.1';
export const MARIADB_TCP_PORT = 3306;
