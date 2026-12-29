/**
 * THE UNITS A PRODUCTION INSTANCE RUNS UNDER (terminal installer phase 4,
 * 2026-10-12) — rendered, never hand-copied:
 *
 *  - the TEMPLATES (deploy/systemd/*@*): shared by every instance on the host,
 *    `%i` = the instance; only OS-row values are substituted (`@@PG_SERVICE@@`).
 *    Written when absent or byte-equal, REFUSED when a different file holds the
 *    name (another installer's, an operator's edit) — never overwritten;
 *  - the per-instance DROP-INS (`<unit>@<i>.service.d/10-dedalo-install.conf`),
 *    stamped `# dedalo-install <i> <answers digest>`: the SERVICE USER and
 *    GROUP, the INSTALL FOLDER (WorkingDirectory=, HOME, the backup's settings file,
 *    the rollback/watchdog app dir and code backup root — owner decisions
 *    2026-10-12: both are answers, so no template names them), the pinned
 *    root-owned runtime, the client publish dir, the backup store lines and
 *    their state. The templates whose command needs one of these are
 *    FAIL-CLOSED (`ExecStart=/bin/false`, no User=): without its drop-in a
 *    template runs nothing.
 *
 * EVERY Environment= VALUE IS QUOTED (quote.ts — campaign 2 L8) and the
 * expected store list is DERIVED from the store lines it is written beside, so
 * the two cannot disagree. Every ExecStart a root-run unit executes lives
 * outside the instance's tree (F2).
 *
 * NO UNIT READS THE INSTANCE'S .env THROUGH systemd, AND NO ROOT LINE STANDS BESIDE A
 * STORE THAT READS IT: `EnvironmentFile=` has a grammar of its own (a password with a
 * backslash was another password for the backup) and would hand the file the instance user
 * writes — its LD_PRELOAD, its PATH — to every line of the unit. The stores get
 * `--env-file` and read the keys they need by the engine's grammar
 * (test/unit/env_file_shell_reader_native.test.ts).
 * The one root store (site_builder) is its own unit
 * (dedalo-backup-site-builder@, pulled in by a Wants= in the set's drop-in).
 *
 * PURE: (paths, row, answers, source text) → file texts.
 */

import { dirname } from 'node:path';
import { trimEndChars } from '../../../../config/linear_text.ts';
import { unitsRefreshCommand as refreshUnitsVerb } from '../../../../config/units_refresh_command.ts';
import type { InstallAnswers } from '../../install_plan.ts';
import { backupDbDir, LOCAL_PG_SOCKET_DIR } from '../../install_plan.ts';
import type { PlannedKey } from '../../writable_roots.ts';
import { type InstancePaths, usesSrv } from '../layout.ts';
import type { OsRow } from '../os_support.ts';
import { systemdEnvironment, systemdQuoted } from '../quote.ts';
import { sourceText } from '../source.ts';
import {
	type EngineBodyCaps,
	formatProxyBodyLimits,
	PROXY_LIMITS_KEY,
	proxyBodyLimits,
} from '../web/body_limits.ts';

/** The template files, as deploy/systemd/ ships them and /etc/systemd/system/ receives them. */
export const UNIT_TEMPLATES = [
	'dedalo-ts@.service',
	'dedalo-ts-restart@.service',
	'dedalo-ts-rollback@.service',
	'dedalo-ts-watchdog@.service',
	'dedalo-ts-watchdog@.timer',
	'dedalo-backup@.service',
	'dedalo-backup@.timer',
	'dedalo-backup-alert@.service',
	'dedalo-backup-site-builder@.service',
	'dedalo-backup-site-builder-alert@.service',
	'dedalo-tls-renew@.service',
	'dedalo-tls-renew@.timer',
	// An Apache instance's own web backend (owner ruling E4 — web/apache_backend.ts):
	// written on every host (fail-closed without its drop-in), enabled on Apache only.
	'dedalo-web@.service',
] as const;

/** The root-run site-builder store's verdict and destination (root-owned, outside the instance's home). */
export function siteBuilderBackupPaths(instance: string): { stateDir: string; dest: string } {
	return {
		stateDir: `/var/lib/dedalo-install/backup/${instance}`,
		dest: `/var/backups/dedalo-site-builder/${instance}`,
	};
}

/** The unit of the root-run site-builder store. */
export function siteBuilderBackupUnit(instance: string): string {
	return `dedalo-backup-site-builder@${instance}.service`;
}

export type UnitTemplate = (typeof UNIT_TEMPLATES)[number];

export const SYSTEMD_DIR = '/etc/systemd/system';

/** The scripts root-run units execute — copied into the instance's root-owned bin dir. */
export const ROOT_RUN_SCRIPTS = [
	'dedalo-backup-step.sh',
	'dedalo-db-backup.sh',
	'dedalo-tree-backup.sh',
	'dedalo-site-builder-backup.sh',
	'dedalo-backup-alert.sh',
	'dedalo-ts-watchdog.sh',
	'dedalo-code-rollback.sh',
	'dedalo-media-rules.sh',
	// The ONE local-CA generator (issue, renew, rotate) — the renewal unit runs this copy.
	'dedalo-tls-rotate.sh',
] as const;

/** One template rendered for a row. */
export function renderTemplate(name: UnitTemplate, row: OsRow, source: string): string {
	return sourceText(`deploy/systemd/${name}`, source).replace(/@@PG_SERVICE@@/g, row.pgService);
}

/** The stamp every drop-in starts with (the clash scan tells ours from a stranger's). */
export function dropinStamp(instance: string, digest: string): string {
	return `# dedalo-install ${instance} ${digest.replace(/^sha256:/, '').slice(0, 16)}`;
}

/** A drop-in's path for `unit@<i>.<kind>`. */
export function dropinPath(unit: string, instance: string): string {
	const at = unit.indexOf('@');
	return `${SYSTEMD_DIR}/${unit.slice(0, at + 1)}${instance}${unit.slice(at + 1)}.d/10-dedalo-install.conf`;
}

/** The service account lines every instance-run unit's drop-in carries. */
function accountLines(paths: InstancePaths): string[] {
	return [`User=${paths.user}`, `Group=${paths.group}`];
}

/** Is `path` equal to `root` or below it? (`/` covers everything.) */
export function pathUnderRoot(path: string, root: string): boolean {
	if (root === '/') return true;
	return path === root || path.startsWith(`${root}/`);
}

/** The PostgreSQL socket's directory: the answered one, or the distribution's. */
function pgSocketDir(answers: InstallAnswers): string {
	const { db_socket } = answers;
	return typeof db_socket === 'string' && db_socket !== '' ? db_socket : LOCAL_PG_SOCKET_DIR;
}

/**
 * THE WRITABLE ROOTS of an instance (owner ruling C32, 2026-11-13 — the
 * template runs `ProtectSystem=strict`, so every other path is read-only to the
 * engine): the install folder (the tree, ../private — sessions, the state file,
 * export artifacts, the ontology IO dir —, backups/code), the backup units'
 * dir, the instance's /srv/dedalo/<i> (the published client) when it has one,
 * MEDIA_PATH, the socket dir (systemd's RuntimeDirectory is writable by its own
 * rule; listed so a socket answered elsewhere is covered), the PostgreSQL socket
 * dir (a unix connect works on a read-only mount; listed so a DB_SOCKET under a
 * protected path is covered — and visible), and the temp dirs (uploads staging,
 * PDF extraction, RAG scratch). Derived ONCE here: the drop-in's ReadWritePaths=
 * lines, the JSON manifest beside it and the engine's boot check all read this
 * list. A root under another listed root is dropped; order = this order.
 */
export function writableRoots(paths: InstancePaths, answers: InstallAnswers): string[] {
	const candidates = [
		paths.instanceDir,
		paths.backupDir,
		...(usesSrv(paths) ? [paths.srv] : []),
		paths.media,
		paths.socketDir,
		pgSocketDir(answers),
		'/tmp',
		'/var/tmp',
		// Trailing `/` run trimmed linearly (W3 ReDoS lint: `\/+$` was quadratic).
	].map((root) => (root.length > 1 ? trimEndChars(root, '/') : root));
	const roots: string[] = [];
	for (const root of candidates) {
		if (root === '' || roots.some((kept) => pathUnderRoot(root, kept))) continue;
		roots.push(root);
	}
	// a later, broader root swallows the earlier narrower ones (dedupe both ways)
	return roots.filter(
		(root, i) => !roots.some((other, j) => j !== i && other !== root && pathUnderRoot(root, other)),
	);
}

/** The manifest the installer writes beside the server drop-in (the engine's boot check reads it). */
export const WRITABLE_ROOTS_MANIFEST = 'dedalo-writable-roots.json';

/** The manifest's path for an instance (in the server unit's drop-in dir; systemd reads only `.conf` there). */
export function writableRootsManifestPath(instance: string): string {
	return `${dirname(dropinPath('dedalo-ts@.service', instance))}/${WRITABLE_ROOTS_MANIFEST}`;
}

/**
 * The ROOT command that re-renders this instance's units from its frozen plan:
 * THE INSTALLER'S VERB (`--refresh-units`, RCD-04) run from a sha-verified,
 * root-owned staged release — never a file of the instance's tree, which its
 * service user can write. One spelling: src/config/units_refresh_command.ts.
 * Named by the manifest, by the engine's boot refusal, by the update run's
 * post-verify offer and by the sibling law's remedies.
 */
export function unitsRefreshCommand(paths: Pick<InstancePaths, 'instance'>): string {
	return refreshUnitsVerb(paths.instance);
}

/** The manifest's JSON (format 1): the instance, the stamp, the roots, the re-render command, the planned places. */
export function writableRootsManifest(
	paths: InstancePaths,
	answers: InstallAnswers,
	stamp: string,
): string {
	return `${JSON.stringify(
		{
			format: 1,
			instance: paths.instance,
			stamp: stamp.replace(/^# dedalo-install \S+ /, ''),
			read_write_paths: writableRoots(paths, answers),
			refresh: unitsRefreshCommand(paths),
			// The plan's places by .env key (RCD-33): a re-render renders these, never .env.
			planned: {
				MEDIA_PATH: paths.media,
				// the .env line's own derivation (RCX-216): the units' backup dir + /db
				DEDALO_BACKUP_DIR: backupDbDir(answers),
				SERVER_UNIX_SOCKET: paths.socket,
			} satisfies Record<PlannedKey, string>,
			// The root the rollback and watchdog units are pinned to (RCX-070): the
			// code update refuses a swap that would put its backup anywhere else.
			code_backup_root: paths.codeBackupRoot,
		},
		null,
		'\t',
	)}\n`;
}

/**
 * The server's drop-in: the service account, the install folder, the pinned
 * runtime, the client publish dir, the WRITABLE ROOTS (one quoted
 * ReadWritePaths= line each — L8) and the manifest the engine checks them from,
 * and the web server's body limits rendered from `bodyCaps` — the SAME caps the
 * site is rendered from (body_limits.ts PROXY_LIMITS_KEY), so check_config can
 * tell when the engine's live caps outgrew them.
 */
export function serverDropin(
	paths: InstancePaths,
	answers: InstallAnswers,
	stamp: string,
	bodyCaps: EngineBodyCaps,
): string {
	return [
		stamp,
		'[Service]',
		...accountLines(paths),
		`WorkingDirectory=${paths.tree}`,
		systemdEnvironment({ key: 'HOME', value: paths.instanceDir }),
		'ExecStart=',
		`ExecStart=${paths.bun} run src/server.ts`,
		...(paths.clientPublish === null
			? []
			: [systemdEnvironment({ key: 'DEDALO_CLIENT_PUBLISH_DIR', value: paths.clientPublish })]),
		...writableRoots(paths, answers).map((root) => `ReadWritePaths=${systemdQuoted(root)}`),
		systemdEnvironment({
			key: 'DEDALO_WRITABLE_ROOTS_MANIFEST',
			value: writableRootsManifestPath(paths.instance),
		}),
		systemdEnvironment({
			key: PROXY_LIMITS_KEY,
			value: formatProxyBodyLimits(proxyBodyLimits(bodyCaps)),
		}),
		'',
	].join('\n');
}

/** One backup store line (`run` / `run --last`), every script from the root-owned bin dir. */
interface StoreLine {
	store: string;
	/** `-` = result ignored (every line but the last); all run as the instance user. */
	prefix: '-' | '';
	args: string[];
}

/** The store lines the INSTANCE's set runs (matrix_db, media, private) — as the instance user. */
export function backupStores(paths: InstancePaths, row: OsRow): StoreLine[] {
	const bin = paths.binDir;
	// Read by the scripts themselves, with the engine's grammar. Never `EnvironmentFile=`:
	// systemd's own drops a backslash outside quotes, so a password was two passwords.
	const settings = ['--env-file', `${paths.privateDir}/.env`];
	const stores: StoreLine[] = [
		{
			store: 'matrix_db',
			prefix: '-',
			args: [
				`${bin}/dedalo-db-backup.sh`,
				...settings,
				...['--label', 'timer', '--dir-key', 'DEDALO_BACKUP_DIR', '--dir', `${paths.backupDir}/db`],
				// RCX-086: the series is pruned — 14 nightly dumps + one per month for a year.
				...['--keep', '14', '--keep-monthly', '12'],
				...['--db-key', 'DB_NAME', '--host-key', 'DB_HOST', '--port-key', 'DB_PORT'],
				...['--user-key', 'DB_USER', '--password-key', 'DB_PASSWORD', '--socket-key', 'DB_SOCKET'],
				...['--pg-dump', `${row.pgBinDir}/pg_dump`, '--pg-restore', `${row.pgBinDir}/pg_restore`],
			],
		},
		{
			store: 'media',
			prefix: '-',
			args: [
				`${bin}/dedalo-tree-backup.sh`,
				...settings,
				...['--label', 'media', '--source-key', 'MEDIA_PATH', '--dest', `${paths.backupDir}/media`],
				...['--keep', '14'],
			],
		},
		{
			store: 'private',
			prefix: '-',
			args: [
				`${bin}/dedalo-tree-backup.sh`,
				...['--label', 'private', '--source', `${paths.privateDir}/`],
				...['--dest', `${paths.backupDir}/private`, '--keep', '14'],
				// anchored and by name: a bare `backups` drops that name at every depth (RDA-1629)
				...['--exclude', '/backups/db', '--exclude', '/backups/rag'],
				...['--exclude', '/export_artifacts'],
			],
		},
	];
	// answers.backup_site_builder adds the ROOT store in its own unit (siteBuilderBackupUnit).
	return stores;
}

/** The stores the unit EXPECTS — derived from the lines, never listed twice. */
export function expectedStores(stores: readonly StoreLine[]): string {
	return stores.map((line) => line.store).join(' ');
}

/** One store's ExecStart line (the LAST one runs `run --last`, the aggregate verdict). */
function storeExec(paths: InstancePaths, line: StoreLine, last: boolean): string {
	const prefix = last && line.prefix === '-' ? '' : line.prefix;
	const verb = last ? ['run', '--last'] : ['run'];
	return `ExecStart=${prefix}${[`${paths.binDir}/dedalo-backup-step.sh`, ...verb, line.store, ...line.args].join(' ')}`;
}

/** The backup unit's drop-in: the store lines, the state dir, the expected list. */
export function backupDropin(
	paths: InstancePaths,
	row: OsRow,
	answers: InstallAnswers,
	stamp: string,
): string {
	const stores = backupStores(paths, row);
	return [
		stamp,
		...(answers.backup_site_builder
			? ['[Unit]', `Wants=${siteBuilderBackupUnit(paths.instance)}`]
			: []),
		'[Service]',
		...accountLines(paths),
		systemdEnvironment({ key: 'DEDALO_BACKUP_STATE_DIR', value: paths.backupStateDir }),
		systemdEnvironment({ key: 'DEDALO_BACKUP_EXPECTED_STORES', value: expectedStores(stores) }),
		'ExecStart=',
		...stores.map((line, index) => storeExec(paths, line, index === stores.length - 1)),
		'',
	].join('\n');
}

/**
 * THE ONE MAIL SETTING every backup alarm unit names (RCY-200): the instance's
 * alarm (this drop-in), the site-builder alarm template and the hand-install
 * units all pass it as `--mail-conf`, so one root-owned file reaches them all — a
 * `systemctl edit` drop-in on one alarm unit never reached the others.
 * deploy/dedalo-backup-alert.sh reads it (never sources it) and trusts it only
 * when root's (or the alarm account's) and writable by no group or other.
 */
export const BACKUP_ALERT_MAIL_CONF = '/etc/dedalo/backup-alert.conf';

/** The alert unit's drop-in: the service account, its command, the same state dir the backup writes. */
export function alertDropin(paths: InstancePaths, stamp: string): string {
	return [
		stamp,
		'[Service]',
		...accountLines(paths),
		systemdEnvironment({ key: 'DEDALO_BACKUP_STATE_DIR', value: paths.backupStateDir }),
		'ExecStart=',
		`ExecStart=${paths.binDir}/dedalo-backup-alert.sh --mail-conf ${BACKUP_ALERT_MAIL_CONF} dedalo-backup@${paths.instance}.service`,
		'',
	].join('\n');
}

/** The pinned tree and code backup root a rollback acts on (never resolved from the .env). */
function rollbackPaths(paths: InstancePaths): string[] {
	return ['--app-dir', paths.tree, '--backup-root', paths.codeBackupRoot];
}

/** The rollback unit's drop-in: the service account and its pinned condition and command. */
export function rollbackDropin(paths: InstancePaths, stamp: string): string {
	const script = `${paths.binDir}/dedalo-code-rollback.sh`;
	return [
		stamp,
		'[Service]',
		...accountLines(paths),
		'ExecCondition=',
		`ExecCondition=${[script, '--check', ...rollbackPaths(paths)].join(' ')}`,
		'ExecStart=',
		`ExecStart=${[script, '--no-restart', ...rollbackPaths(paths), '--service', `dedalo-ts@${paths.instance}`, '--socket', systemdQuoted(paths.socket)].join(' ')}`,
		'',
	].join('\n');
}

/** The watchdog unit's drop-in (it runs as root): its pinned command. */
export function watchdogDropin(paths: InstancePaths, stamp: string): string {
	const i = paths.instance;
	return [
		stamp,
		'[Service]',
		'ExecStart=',
		`ExecStart=${[
			`${paths.binDir}/dedalo-ts-watchdog.sh`,
			...['--socket', systemdQuoted(paths.socket)],
			...rollbackPaths(paths),
			...['--service', `dedalo-ts@${i}.service`, '--grace', '900'],
			...['--restart-unit', `dedalo-ts-restart@${i}.service`],
			...['--rollback-unit', `dedalo-ts-rollback@${i}.service`],
		].join(' ')}`,
		'',
	].join('\n');
}

/** The local-CA renewal unit of an instance. */
export function tlsRenewUnit(instance: string, kind: 'service' | 'timer'): string {
	return `dedalo-tls-renew@${instance}.${kind}`;
}

/**
 * The local-CA renewal unit's drop-in (it runs as root): the root-owned
 * generator, the instance's certificate directory and the HOST web server's
 * unit to reload — all pinned here, none read from the instance (F2). Written
 * by host_tls, on local_ca only. `service` is the row's web unit (nginx,
 * apache2, httpd) — the generator's own allowlist; `keyGroup` the group
 * that reads the site key (null: root-only).
 */
export function tlsRenewDropin(
	paths: InstancePaths,
	service: string,
	stamp: string,
	keyGroup: string | null = null,
): string {
	return [
		stamp,
		'[Service]',
		'ExecStart=',
		`ExecStart=${[
			`${paths.binDir}/dedalo-tls-rotate.sh`,
			...['--mode', 'renew', '--dir', paths.tlsDir],
			...['--reload', 'systemd', '--unit', service],
			// A claimed IP address on nginx: the renewed key stays readable by the web
			// server's workers (production/address_claims.ts keyGroup).
			...(keyGroup === null ? [] : ['--key-group', keyGroup]),
		].join(' ')}`,
		'',
	].join('\n');
}

/** The files written BESIDE the drop-ins (not units: systemd reads only `.conf` there) — the writable-roots manifest. */
export function instanceManifests(
	paths: InstancePaths,
	answers: InstallAnswers,
	stamp: string,
): { path: string; content: string }[] {
	return [
		{
			path: writableRootsManifestPath(paths.instance),
			content: writableRootsManifest(paths, answers, stamp),
		},
	];
}

/** Every drop-in of the instance: path → text. */
export function instanceDropins(
	paths: InstancePaths,
	row: OsRow,
	answers: InstallAnswers,
	stamp: string,
	bodyCaps: EngineBodyCaps,
): { path: string; content: string }[] {
	return [
		{
			path: dropinPath('dedalo-ts@.service', paths.instance),
			content: serverDropin(paths, answers, stamp, bodyCaps),
		},
		{
			path: dropinPath('dedalo-backup@.service', paths.instance),
			content: backupDropin(paths, row, answers, stamp),
		},
		{
			path: dropinPath('dedalo-backup-alert@.service', paths.instance),
			content: alertDropin(paths, stamp),
		},
		{
			path: dropinPath('dedalo-ts-rollback@.service', paths.instance),
			content: rollbackDropin(paths, stamp),
		},
		{
			path: dropinPath('dedalo-ts-watchdog@.service', paths.instance),
			content: watchdogDropin(paths, stamp),
		},
	];
}
