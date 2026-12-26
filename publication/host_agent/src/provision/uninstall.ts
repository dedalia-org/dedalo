/**
 * `provision uninstall <instance>` — takes a publication agent off its host (owner ruling
 * 2026-12-24, I-undo-late): the services, the files `provision apply` stamped, the PHP pool, the
 * lines in the virtual host, then the accounts. For an operator who abandons a failed install, or
 * retires an instance. uninstall_plan.ts says WHAT goes, in which order, and what never does.
 *
 * IT LISTS, THEN ASKS. The whole list is printed first — what is removed, what stays and why — and
 * nothing changes before a `y` typed at the terminal. Without a terminal it prints the list and
 * ends with REFUSED: no flag answers for the operator.
 *
 * NO DATABASE AND NO MEDIUM IS EVER DROPPED HERE, asked or not: they are named, with what the
 * operator runs to remove them.
 *
 * IT CAN BE RUN AGAIN. Each step looks at the host as it is; a run stopped half way leaves the
 * declaration, so the next one plans what is left. The first failing step ends the run (FAILED).
 *
 * Root's entry on a host is its kept install.sh (`… kept/install.sh <instance> uninstall`), which
 * judges the agent code before Bun runs it. The locks are apply's: the instance lock before the
 * declaration is read, the host lock around the plan and the work, the web lock at each test.
 */
import { basename, dirname, join, resolve } from 'node:path';
import { parseEnvFile } from '../env_file';
import { listedScratchInstances, uninstallExec } from '../exec';
import type { ProvisionIo } from './apply';
import {
	BACKUP_SUFFIX,
	CREATED_SUFFIX,
	configtest,
	lockHostProvision,
	removeThroughTemp,
	said,
	staysActive,
	takeWebLock,
} from './apply';
import type { ExitCode, ProvisionDeps } from './cli';
import { accountNames, declarationTrustProblems, EXIT, guarded, trustedSiblings } from './cli';
import type { ExecResult, InitExec, ProvisionExec, UninstallExec } from './exec_contract';
import { isOurFapolicydRules } from './fapolicyd_rules';
import { BACKUP_DIR_NAME, sharedPin } from './init/act';
import { readV1Connection, readV2Connection } from './init/api_config';
import { MARIADB_TCP_PORT } from './init/constants';
import { parseGroup, parsePasswd } from './init/parse/accounts';
import { parseDumpIncludes } from './init/parse/apache';
import { splitNginxT } from './init/parse/nginx';
import { productionWorld } from './init/run';
import { Interrupted } from './init/tty';
import type { InitIo, Prompter } from './init/types';
import { operatorFileText, removeReference } from './init/web_edit';
import type { WebTxnPorts } from './init/web_txn';
import { editOperatorFile, sha256 } from './init/web_txn';
import type { AgentLayout } from './layout';
import {
	APACHE_DUMP_CANDIDATES,
	DEFAULT_PATHS,
	FAPOLICYD_CLI,
	INSTANCE_PATTERN,
	instanceFapolicydRulesPath,
	MODES,
	PUBHOST_GROUP,
	pickApacheDumpBinary,
} from './layout';
import type { LockHandle, LockIo } from './lock';
import { acquireHostLockSync, describeHolder, LockBusy, LockRefused } from './lock';
import { mediaRulesPaths, type PathFacts, PlanRefused, v2EnvPath } from './plan';
import { EMPTY_RECORD, parseRecord, recordPath } from './retire';
import { DeclarationError, parseDeclaration } from './schema';
import type { Sibling } from './siblings';
import type {
	FoundEntry,
	RemovalTest,
	UninstallFacts,
	UninstallPlan,
	UninstallStep,
} from './uninstall_plan';
import { accountDirs, describeStep, uninstallPlan } from './uninstall_plan';
import { webIncludePath } from './web_reference';

/** Everything a run touches: init's own doors, and the three commands that take away. */
export interface UninstallWorld {
	readonly io: InitIo;
	readonly exec: ProvisionExec &
		Pick<InitExec, 'passwdDb' | 'groupDb' | 'enableApacheModules' | 'disableApacheModules'>;
	readonly remove: UninstallExec;
	readonly lock: LockIo;
	readonly prompter: Pick<Prompter, 'interactive' | 'confirm'>;
	readonly fs: { lstat(path: string): PathFacts | null; realpath(path: string): string | null };
	readonly deps: ProvisionDeps;
	readonly initBase: string;
	readonly root: { readonly uid: number; readonly gid: number };
	readonly trustRoot: string;
	readonly sleepSync: (ms: number) => void;
}

export interface UninstallOptions {
	readonly world?: () => UninstallWorld;
	readonly out?: (line: string) => void;
	readonly err?: (line: string) => void;
}

/** Refused: nothing was changed. */
class UninstallRefused extends Error {}

function productionUninstallWorld(): UninstallWorld {
	const { io, exec, lock, prompter, fs, provisionDeps, initBase, root, trustRoot, sleepSync } =
		productionWorld();
	return {
		io,
		exec,
		lock,
		prompter,
		fs,
		deps: provisionDeps,
		initBase,
		root,
		trustRoot,
		sleepSync,
		remove: uninstallExec(),
	};
}

/* ── what is there ─────────────────────────────────────────────────────────────────── */

function entryAt(world: UninstallWorld, path: string): FoundEntry | null {
	const facts = world.fs.lstat(path);
	if (facts === null) return null;
	const { type, uid, mode } = facts;
	if (type !== 'file') return { type, uid, mode, text: null };
	try {
		return {
			type,
			uid,
			mode,
			text: Buffer.from(world.io.readFoundFile(path).bytes).toString('utf8'),
		};
	} catch {
		// swallow:probe the plan refuses a file of ours it could not read, by name
		return { type, uid, mode, text: null };
	}
}

/** The web server's own account of what it loads, and the binary that gave it. Null: the server is not installed. */
function webDump(
	layout: AgentLayout,
	world: UninstallWorld,
): { readonly bin: string; readonly dump: ExecResult } | null {
	const { server, configtestBin } = layout.web;
	const isFile = (path: string): boolean => world.fs.lstat(path)?.type === 'file';
	if (!isFile(configtestBin)) return null;
	if (server === 'nginx') return { bin: configtestBin, dump: world.exec.nginxDump(configtestBin) };
	const bin = pickApacheDumpBinary(isFile);
	if (bin === null)
		throw new UninstallRefused(
			`${configtestBin} is installed, but none of ${APACHE_DUMP_CANDIDATES.join(', ')}, which say what Apache loads: put that right first, or a virtual host that names this instance could be missed`,
		);
	return { bin, dump: world.exec.apacheIncludes(bin) };
}

/** The files the web server loads, by its own account. */
function loadedWebFiles(layout: AgentLayout, world: UninstallWorld): string[] {
	const asked = webDump(layout, world);
	if (asked === null) return [];
	const { bin, dump } = asked;
	if (dump.code !== 0)
		throw new UninstallRefused(
			`${bin} does not read its configuration (${said(dump)}): put that right first, or the virtual host could not be changed safely`,
		);
	const files =
		layout.web.server === 'apache'
			? parseDumpIncludes(dump.stdout)
			: splitNginxT(dump.stdout).map((entry) => entry.file);
	return [...new Set(files.map((file) => world.fs.realpath(file) ?? file))];
}

interface VhostFacts {
	readonly ours: readonly string[];
	readonly byHand: readonly string[];
}

/** The loaded files that hold our two lines; and every line that names our include without being ours. */
function vhostFacts(layout: AgentLayout, world: UninstallWorld): VhostFacts {
	const include = webIncludePath(layout.configBase, layout.instance, layout.web.server);
	const out = { ours: [] as string[], byHand: [] as string[] };
	if (layout.site === null) return out;
	for (const path of loadedWebFiles(layout, world)) {
		if (path === include) continue;
		const text = entryAt(world, path)?.text;
		if (typeof text !== 'string') continue;
		const found = removeReference(text, layout.instance, include);
		if (found.removed > 0) out.ours.push(path);
		for (const line of found.byHand)
			out.byHand.push(
				`${path}, line ${line}: it names this instance's web include and was not written by init: remove it by hand`,
			);
	}
	return out;
}

/** A directory made for this instance: root's, and where a marker says whose it is, this instance's. */
function isOwnDir(layout: AgentLayout, world: UninstallWorld, path: string): boolean {
	const facts = world.fs.lstat(path);
	if (facts?.type !== 'dir' || facts.uid !== world.root.uid) return false;
	return (
		path !== layout.state.root ||
		entryAt(world, layout.state.marker)?.text === `${layout.instance}\n`
	);
}

function must(result: ExecResult, what: string): string {
	if (result.code !== 0) throw new UninstallRefused(`${what} did not answer (${said(result)})`);
	return result.stdout;
}

/** The record of earlier applies. One that is not ours says nothing: the declaration alone is followed. */
function recordOf(layout: AgentLayout, world: UninstallWorld): UninstallFacts['record'] {
	const found = entryAt(world, recordPath(layout));
	return found === null ? EMPTY_RECORD : (parseRecord(found.text) ?? EMPTY_RECORD);
}

function reloadOwed(layout: AgentLayout, world: UninstallWorld): boolean {
	return [layout.agentUnitName, layout.v2.unit, layout.rulesUnitName].some(
		(unit) => world.exec.unitState(unit).needsReload === true,
	);
}

function observe(
	layout: AgentLayout,
	siblings: readonly Sibling[],
	vhosts: readonly string[],
	world: UninstallWorld,
): UninstallFacts {
	const rules = layout.fapolicyd?.rules ?? null;
	const rulesText = rules === null ? null : (entryAt(world, rules)?.text ?? null);
	return {
		entry: (path) => entryAt(world, path),
		vhosts,
		scratch: listedScratchInstances(
			must(world.exec.scratchInstances(layout.v2.unit), 'systemctl list-units'),
			layout.v2.unit,
		).map(({ unit }) => unit),
		reloadOwed: reloadOwed(layout, world),
		users: parsePasswd(must(world.exec.passwdDb(), 'getent passwd')),
		groups: parseGroup(must(world.exec.groupDb(), 'getent group')),
		record: recordOf(layout, world),
		siblings,
		ownDirs: accountDirs(layout).filter((path) => isOwnDir(layout, world, path)),
		fapolicydRules:
			rulesText !== null &&
			layout.fapolicyd !== null &&
			isOurFapolicydRules(rulesText, layout.fapolicyd.rulesName)
				? rules
				: null,
	};
}

/* ── what stays ────────────────────────────────────────────────────────────────────── */

/** The databases the instance's APIs read, by name, as their own configuration files say. */
function databasesOf(
	layout: AgentLayout,
	world: UninstallWorld,
): { readonly names: readonly string[]; readonly accounts: readonly string[] } {
	const port = String(MARIADB_TCP_PORT);
	const read = (path: string): string | null =>
		world.io.readRootFile(path, sharedPin({ layout, exec: world.exec, root: world.root }, path));
	const v2 = read(v2EnvPath(layout));
	const v1 = layout.v1 === null ? null : read(join(layout.v1.dirs.shared, 'server_config_api.php'));
	const held = [
		v2 === null ? null : readV2Connection(v2, parseEnvFile, port),
		v1 === null ? null : readV1Connection(v1, port),
	];
	const found = held.filter((connection) => connection !== null);
	return {
		names: [...new Set(found.flatMap(({ databases }) => databases))],
		accounts: [...new Set(found.map(({ user }) => user))],
	};
}

function databaseLines(layout: AgentLayout, world: UninstallWorld): string[] {
	const { names, accounts } = databasesOf(layout, world);
	if (names.length === 0)
		return [
			'the published databases: none is dropped. Their names could not be read from the configuration of the APIs',
		];
	return [
		`the published database${names.length === 1 ? '' : 's'} ${names.join(', ')}: none is dropped. To drop one, in MariaDB: DROP DATABASE \`<name>\`;`,
		...accounts.map(
			(user) => `the MariaDB account ${user} that reads ${names.length === 1 ? 'it' : 'them'}`,
		),
	];
}

function mediaLines(layout: AgentLayout, world: UninstallWorld): string[] {
	const { root, mode } = layout.media;
	if (root === null || world.fs.lstat(root) === null) return [];
	if (mode === 'shared') return [`the media ${root}: they are the work system's`];
	const uid = world.exec.userId(layout.identity.agentUser);
	return [
		`the published media ${root}: none is removed. To delete them: rm -rf ${root}`,
		...(uid === null
			? []
			: [
					`if you keep ${root}: chown -R root:root ${root}, because its files belong to the account number ${uid}, which the system may give to another account`,
				]),
	];
}

/** What this command leaves on the host on purpose: every place, and what to do about it. */
function leftBehind(
	layout: AgentLayout,
	world: UninstallWorld,
	vhosts: VhostFacts,
	removedRules: string | null,
): string[] {
	const there = (path: string): boolean => world.fs.lstat(path) !== null;
	const initDir = join(world.initBase, layout.instance);
	const trees = [
		layout.state.root,
		layout.state.apis.v2.root,
		...(layout.site?.v1 == null ? [] : [dirname(layout.site.v1.var.root)]),
	];
	const copies = [layout.agentRuntimeRoot, layout.auditRotatorRoot, layout.rulesApplierRoot];
	const backendRules =
		layout.media.backend === null
			? []
			: mediaRulesPaths(layout)
					.slice(1)
					.map(({ live }) => live);
	return [
		...vhosts.byHand,
		...databaseLines(layout, world),
		...mediaLines(layout, world),
		...[...new Set(trees)]
			.filter(there)
			.map((path) => `${path}: the releases, the settings and the audit trail of the agent`),
		...backendRules
			.filter(there)
			.map((path) => `${path}: the media rules the work system's own web server loads`),
		...(there(layout.instanceDir)
			? [`${layout.instanceDir}: the service token, the certificates and the database password`]
			: []),
		...copies.filter(there).map((path) => `${path}: root's copy of the agent's code`),
		...[layout.agentDir, layout.bunBin]
			.filter(there)
			.map((path) => `${path}: the agent's code and Bun as you installed them`),
		...(there(initDir)
			? [
					`${initDir}: init's journal, the copies of the files of yours it edited (${BACKUP_DIR_NAME}) and the install.sh this command runs from`,
				]
			: []),
		...(there(layout.host.base)
			? [
					`${layout.host.base}: the locks and the copies every publication host of this server shares`,
				]
			: []),
		...(world.exec.groupId(PUBHOST_GROUP) === null
			? []
			: [`the group ${PUBHOST_GROUP}, shared by every publication host of this server`]),
		// Not in the plan: fapolicyd was uninstalled since, or the file under our name is not ours.
		...[instanceFapolicydRulesPath(layout.instance)]
			.filter((path) => path !== removedRules && there(path))
			.map((path) => `${path}: a fapolicyd rule file. Remove it if nothing else uses it`),
		...(world.exec.selinuxMode().code === 0
			? [
					'the SELinux labels registered for its directories: list them with semanage fcontext -l -C',
				]
			: []),
		`${layout.declarationPath}: this command reads it, so remove it last. While it is there, provision apply installs the instance again`,
		'the pairing in the work system: remove this publication host in its maintenance panel',
	];
}

/* ── the work ──────────────────────────────────────────────────────────────────────── */

function done(result: ExecResult, what: string): void {
	if (result.code !== 0) throw new Error(`${what} ended ${result.code}: ${said(result)}`);
}

function webPorts(layout: AgentLayout, world: UninstallWorld): WebTxnPorts {
	const mode = world.exec.selinuxMode();
	return {
		io: world.io,
		exec: world.exec,
		lockIo: world.lock,
		webLock: { dir: layout.host.locksDir, uid: world.root.uid, gid: world.root.gid },
		web: { server: layout.web.server, bin: layout.web.configtestBin, unit: layout.web.unit },
		lstat: (path) => world.fs.lstat(path),
		trustRoot: world.trustRoot,
		rootUid: world.root.uid,
		rootGid: world.root.gid,
		selinux: mode.code === 0 && !/disabled/i.test(mode.stdout),
		debian: false, // no module is enabled or disabled here
		sleepSync: world.sleepSync,
		leaveStopped: true, // a host being retired: a server the operator stopped stays stopped
		layout,
	};
}

/** Our two lines out of one virtual host, through init's own transaction: backup, test, reload, put back. */
function detachVhost(path: string, layout: AgentLayout, world: UninstallWorld): void {
	const file = world.io.readOperatorFile(path);
	const { text, encode } = operatorFileText(file.bytes);
	const after = encode(
		removeReference(
			text,
			layout.instance,
			webIncludePath(layout.configBase, layout.instance, layout.web.server),
		).text,
	);
	const backups = join(world.initBase, layout.instance, BACKUP_DIR_NAME);
	if (world.fs.lstat(backups) === null) {
		world.io.mkdir(backups, MODES.initState.mode);
		world.io.chown(backups, world.root.uid, world.root.gid);
	}
	const backup = join(backups, `uninstall-${file.sha.slice(0, 12)}-${basename(path)}`);
	const result = editOperatorFile(
		{
			item: 'uninstall',
			target: path,
			beforeSha: file.sha,
			after,
			afterSha: sha256(after),
			server: layout.web.server,
			backup,
			mods: [],
		},
		webPorts(layout, world),
	);
	if (result.outcome !== 'done')
		throw new Error([result.reason ?? result.outcome, ...(result.configtestSaid ?? [])].join('\n'));
}

/** Configuration test, then a reload of a running service that must stay up; an error names what failed. */
function serverAccepts(test: RemovalTest, io: ProvisionIo): string | null {
	const tested = configtest(io, test);
	if (tested.code !== 0)
		return `${test.bin} refuses its configuration without it (${said(tested)})`;
	if (!io.exec.unitState(test.unit).active) return null; // a stopped service reads the files at its next start
	const reloaded = io.exec.reloadUnit(test.unit);
	if (reloaded.code !== 0) return `${test.unit} did not reload (${said(reloaded)})`;
	return staysActive(io, test.unit) ? null : `${test.unit} stopped at the reload`;
}

/** What is true of the server after a refusal: one that ran before must run again, one already stopped stays so. */
function serverAfterRefusal(unit: string, ran: boolean, io: ProvisionIo): string {
	if (io.exec.unitState(unit).active) return 'running';
	if (!ran) return 'stopped, as it was';
	return io.exec.restartUnit(unit).code === 0
		? 'running'
		: `NOT running: read why (journalctl -u ${unit})`;
}

/** The refused file back in its place and its server as it was; the error that says so. */
function putBack(
	path: string,
	aside: string,
	test: RemovalTest,
	refused: string,
	ran: boolean,
	world: UninstallWorld,
): Error {
	world.io.rename(aside, path);
	const server = serverAfterRefusal(test.unit, ran, world.io);
	const alone =
		test.kind === 'fpm'
			? ' PHP-FPM does not start without any pool: give it another one, or stop and disable it if nothing else uses it'
			: '';
	return new Error(`${refused}. ${path} was put back; ${test.unit} is ${server}.${alone}`);
}

/**
 * A file its server loads: set aside, tested, reloaded, and only then removed. Refused: put back, and the
 * server left as it was. A run that stopped in between left it set aside: this goes on from there.
 */
function removeTested(
	path: string,
	test: RemovalTest,
	layout: AgentLayout,
	world: UninstallWorld,
): void {
	const aside = `${path}${BACKUP_SUFFIX}`;
	const lock = takeWebLock(world.io, {
		dir: layout.host.locksDir,
		uid: world.root.uid,
		gid: world.root.gid,
	});
	try {
		if (world.fs.lstat(path) !== null) world.io.rename(path, aside);
		const ran = world.exec.unitState(test.unit).active;
		const refused = serverAccepts(test, world.io);
		if (refused !== null) throw putBack(path, aside, test, refused, ran, world);
		for (const left of [aside, `${path}${CREATED_SUFFIX}`])
			if (world.fs.lstat(left) !== null) removeThroughTemp(world.io, left);
	} finally {
		lock.release();
	}
}

/** A PHP-FPM that is stopped, or gone, is not asked: a configuration without a pool never passes its test. */
function testNow(test: RemovalTest | null, world: UninstallWorld): RemovalTest | null {
	if (test === null || world.fs.lstat(test.bin)?.type !== 'file') return null;
	return test.kind === 'fpm' && !world.exec.unitState(test.unit).active ? null : test;
}

function removeFile(
	step: Extract<UninstallStep, { op: 'file' }>,
	layout: AgentLayout,
	world: UninstallWorld,
): void {
	const test = testNow(step.test, world);
	if (test !== null) {
		removeTested(step.path, test, layout, world);
		return;
	}
	const names =
		step.test === null
			? [step.path]
			: [step.path, `${step.path}${BACKUP_SUFFIX}`, `${step.path}${CREATED_SUFFIX}`];
	for (const path of names) if (world.fs.lstat(path) !== null) removeThroughTemp(world.io, path);
}

function forgetFapolicydRules(path: string, world: UninstallWorld): void {
	const daemon = world.io.fapolicydExec;
	if (daemon === undefined) throw new Error('this host has no way to tell fapolicyd');
	removeThroughTemp(world.io, path);
	if (daemon.fapolicydActive())
		done(daemon.fapolicydRulesLoad(), `${path} is removed, but fagenrules --load`);
}

type Performers = {
	readonly [Op in UninstallStep['op']]: (
		step: Extract<UninstallStep, { op: Op }>,
		layout: AgentLayout,
		world: UninstallWorld,
	) => void;
};

const PERFORM: Performers = {
	vhost: (step, layout, world) => detachVhost(step.path, layout, world),
	service: (step, _layout, world) =>
		done(world.remove.stopAndDisable(step.unit), `stopping ${step.unit}`),
	scratch: (step, _layout, world) =>
		done(world.exec.clearScratchInstance(step.unit), `stopping ${step.unit}`),
	file: removeFile,
	'daemon-reload': (_step, _layout, world) =>
		done(world.exec.daemonReload(), 'systemctl daemon-reload'),
	close: (step, _layout, world) => world.io.chmod(step.path, 0o700),
	user: (step, _layout, world) => done(world.remove.userRemove(step.name), `userdel ${step.name}`),
	group: (step, _layout, world) => {
		// userdel takes an account's own group with it
		if (world.exec.groupId(step.name) !== null)
			done(world.remove.groupRemove(step.name), `groupdel ${step.name}`);
	},
	fapolicyd: (step, _layout, world) => forgetFapolicydRules(step.path, world),
};

function perform(step: UninstallStep, layout: AgentLayout, world: UninstallWorld): void {
	(PERFORM[step.op] as (of: UninstallStep, layout: AgentLayout, world: UninstallWorld) => void)(
		step,
		layout,
		world,
	);
}

/* ── the run ───────────────────────────────────────────────────────────────────────── */

type Say = (line: string) => void;

interface Sinks {
	readonly out: Say;
	readonly err: Say;
}

function listLines(heading: string, lines: readonly string[]): string[] {
	return lines.length === 0 ? [] : [heading, ...lines.map((line) => `  - ${line}`)];
}

function performAll(
	steps: readonly UninstallStep[],
	layout: AgentLayout,
	world: UninstallWorld,
	say: Sinks,
): ExitCode {
	for (const [index, step] of steps.entries()) {
		try {
			perform(step, layout, world);
		} catch (error) {
			const why = error instanceof Error ? error.message : String(error);
			for (const line of `[failed] ${describeStep(step)}: ${why}`.split('\n')) say.err(line);
			say.err(
				`provision uninstall: stopped there; ${steps.length - index - 1} step(s) not run. Put it right, then run the same command again: it goes on with what is left`,
			);
			return EXIT.FAILED;
		}
		say.out(`[done] ${describeStep(step)}`);
	}
	return EXIT.OK;
}

/** The one question (the EL drill answers it: scripts/publication_host_init_drill.ts PROMPTS). */
export function uninstallQuestion(instance: string): string {
	return `Remove the publication agent '${instance}' from this server as listed?`;
}

async function askAndRun(
	plan: UninstallPlan,
	left: readonly string[],
	layout: AgentLayout,
	world: UninstallWorld,
	say: Sinks,
): Promise<ExitCode> {
	if (plan.refusals.length > 0) throw new UninstallRefused(plan.refusals.join('\n'));
	for (const line of listLines(
		`provision uninstall ${layout.instance} removes, in this order:`,
		plan.steps.map(describeStep),
	))
		say.out(line);
	for (const line of listLines('it does not remove:', [...plan.kept, ...left])) say.out(line);
	if (plan.steps.length === 0) {
		say.out(
			`provision uninstall: nothing of '${layout.instance}' is left that this command removes`,
		);
		return EXIT.OK;
	}
	if (!world.prompter.interactive)
		throw new UninstallRefused(
			'this command asks before it removes anything, and there is no terminal to ask at',
		);
	if (!(await world.prompter.confirm(uninstallQuestion(layout.instance)))) {
		say.out('provision uninstall: nothing was changed');
		return EXIT.REFUSED;
	}
	const code = performAll(plan.steps, layout, world, say);
	if (code === EXIT.OK)
		say.out(
			`provision uninstall: '${layout.instance}' is removed. What it does not remove is listed above`,
		);
	return code;
}

/** The host lock of `provision apply`, where an apply made its directory; none ran here otherwise, unless a web step needs one. */
function hostLock(layout: AgentLayout, world: UninstallWorld): LockHandle | null {
	const { uid, gid } = world.root;
	const dir = layout.host.locksDir;
	if (world.fs.lstat(dir) !== null)
		return acquireHostLockSync('provision', { dir, io: world.lock, uid, gid, create: true });
	const pubhostGid = world.exec.groupId(PUBHOST_GROUP);
	return pubhostGid === null
		? null
		: lockHostProvision(layout, world.io, { rootUid: uid, rootGid: gid, pubhostGid });
}

/** The declaration, trusted and parsed, and the other instances of the host. */
function readHost(
	instance: string,
	world: UninstallWorld,
): { readonly layout: AgentLayout; readonly siblings: readonly Sibling[] } {
	const { deps } = world;
	const source = resolve(join(DEFAULT_PATHS.configBase, `${instance}.json`));
	const judged = new Set<string>();
	const untrusted = declarationTrustProblems(
		source,
		'the declaration',
		(path) => deps.lstat(path),
		judged,
	);
	if (untrusted.length > 0) throw new UninstallRefused(untrusted.join('\n'));
	const text = deps.readDeclaration(source);
	if (text === null) throw new UninstallRefused(`no readable declaration at '${source}'`);
	const isRealFile = (path: string): boolean => deps.isRealFile(path);
	const { layout } = parseDeclaration(JSON.parse(text), source, {
		isRealFile,
		fapolicyd: isRealFile(FAPOLICYD_CLI),
	});
	if (layout.instance !== instance)
		throw new UninstallRefused(
			`'${source}' declares instance '${layout.instance}', not '${instance}'`,
		);
	const { problems, siblings } = trustedSiblings(layout, source, deps, judged);
	if (problems.length > 0) throw new UninstallRefused(problems.join('\n'));
	return { layout, siblings };
}

async function uninstall(
	instance: string,
	world: UninstallWorld,
	names: Set<string>,
	say: Sinks,
): Promise<ExitCode> {
	const { layout, siblings } = readHost(instance, world);
	for (const name of accountNames(layout)) names.add(name);
	const lock = hostLock(layout, world);
	try {
		const vhosts = vhostFacts(layout, world);
		const facts = observe(layout, siblings, vhosts.ours, world);
		const stays = leftBehind(layout, world, vhosts, facts.fapolicydRules);
		return await askAndRun(uninstallPlan(layout, facts), stays, layout, world, say);
	} finally {
		lock?.release();
	}
}

function parseUninstallArgs(argv: readonly string[]): string | { readonly error: string } {
	const [instance, ...rest] = argv;
	if (instance === undefined) return { error: 'no instance' };
	if (!INSTANCE_PATTERN.test(instance))
		return { error: `instance '${instance}' must match ${INSTANCE_PATTERN.source}` };
	return rest.length === 0
		? instance
		: { error: `uninstall takes nothing after the instance ('${rest[0]}')` };
}

function isRefusal(error: unknown): boolean {
	return [UninstallRefused, DeclarationError, PlanRefused, LockRefused, SyntaxError].some(
		(kind) => error instanceof kind,
	);
}

/** The exit of a run that ended with an error, said. */
function endedBy(error: unknown, say: Sinks): ExitCode {
	if (error instanceof LockBusy) {
		say.err(
			`provision uninstall: the instance is held by ${describeHolder(error.holder)}; wait, or check that process`,
		);
		return EXIT.REFUSED;
	}
	if (error instanceof Interrupted) {
		say.err('provision uninstall: interrupted at the question; nothing was changed');
		return EXIT.INTERRUPTED;
	}
	const refused = isRefusal(error);
	const message = error instanceof Error ? error.message : String(error);
	for (const line of `provision uninstall: ${refused ? 'refused, nothing was changed' : 'FAILED'}: ${message}`.split(
		'\n',
	))
		say.err(line);
	return refused ? EXIT.REFUSED : EXIT.FAILED;
}

export async function runUninstall(
	argv: readonly string[],
	options: UninstallOptions = {},
): Promise<ExitCode> {
	const names = new Set<string>();
	const say: Sinks = {
		out: guarded(options.out ?? ((line) => console.log(line)), names),
		err: guarded(options.err ?? ((line) => console.error(line)), names),
	};
	const instance = parseUninstallArgs(argv);
	if (typeof instance !== 'string') {
		say.err(`provision: ${instance.error}`);
		return EXIT.USAGE;
	}
	names.add(instance);
	const world = (options.world ?? productionUninstallWorld)();
	if (!world.deps.isRoot()) {
		say.err("provision: 'uninstall' must run as root");
		return EXIT.REFUSED;
	}
	let lock: LockHandle | null = null;
	try {
		lock = world.deps.lock(instance, 'ex', 'uninstall');
		return await uninstall(instance, world, names, say);
	} catch (error) {
		return endedBy(error, say);
	} finally {
		lock?.release();
	}
}
