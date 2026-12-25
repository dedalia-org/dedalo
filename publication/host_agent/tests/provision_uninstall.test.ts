/**
 * `provision uninstall` (src/provision/uninstall.ts, owner ruling I-undo-late) as the operator runs it,
 * over a fake host an `apply` converged: what is left on the host is what is judged. What only a real
 * host proves (userdel under a running process, systemd, a real configtest) is not claimed here.
 */
import { describe, expect, test } from 'bun:test';
import { basename, dirname, join } from 'node:path';
import { escapeRegExp } from '../../../test/helpers/regex_escape';
import type { SyncSpawner } from '../src/exec';
import { uninstallExec } from '../src/exec';
import { apply } from '../src/provision/apply';
import type { ProvisionDeps } from '../src/provision/cli';
import { EXIT } from '../src/provision/cli';
import { FAPOLICYD_RULES_MARKER } from '../src/provision/fapolicyd_rules';
import { HOST_STAMP_INSTANCE, parseStamp, stamp } from '../src/provision/hash';
import { Interrupted } from '../src/provision/init/tty';
import type { FoundFile } from '../src/provision/init/types';
import { insertApacheReference, removeReference } from '../src/provision/init/web_edit';
import type { AgentLayout, HostDeclaration } from '../src/provision/layout';
import {
	derive,
	FAPOLICYD_CLI,
	INSTANCE_PATTERN,
	PUBHOST_GROUP,
	v2SocketGroup,
} from '../src/provision/layout';
import { acquireInstanceLockSync } from '../src/provision/lock';
import { plan, v2EnvPath } from '../src/provision/plan';
import {
	encodeRecord,
	parseRecord,
	type RecordedArtifact,
	recordPath,
} from '../src/provision/retire';
import type { UninstallWorld } from '../src/provision/uninstall';
import { runUninstall } from '../src/provision/uninstall';
import { uninstallPlan } from '../src/provision/uninstall_plan';
import { v2OnlySiteDeclaration } from './fixtures/provision_declaration';
import { FakeInitHost } from './support/provision_fake_host';

const INIT = '/var/lib/dedalo_publication_host_init';
type Family = 'debian' | 'el';
/** The site's virtual host file, and the binary Apache's own dumps run on (EL: never its `apachectl`). */
const APACHE: Readonly<Record<Family, { vhost: string; main: string; dumpBin: string }>> = {
	debian: {
		vhost: '/etc/apache2/sites-available/site.conf',
		main: '/etc/apache2/apache2.conf',
		dumpBin: '/usr/sbin/apache2ctl',
	},
	el: {
		vhost: '/etc/httpd/conf.d/site.conf',
		main: '/etc/httpd/conf/httpd.conf',
		dumpBin: '/usr/sbin/httpd',
	},
};
const VHOST = APACHE.debian.vhost;
const VHOST_TEXT = '<VirtualHost *:443>\n    ServerName example.org\n</VirtualHost>\n';

class Host extends FakeInitHost {
	/** Files that are there and that no read door can read (an I/O error). */
	readonly unreadable = new Set<string>();

	override readFoundFile(path: string): FoundFile {
		if (this.unreadable.has(path)) throw new Error(`EIO: ${path}`);
		return super.readFoundFile(path);
	}

	sleepSync(ms: number): void {
		this.lockIo.sleepSync(ms);
	}
}

type WebServer = HostDeclaration['web']['server'];

function declaration(
	server: WebServer = 'apache',
	family: Family = 'debian',
): HostDeclaration {
	const { os_family: _family, ...site } = v2OnlySiteDeclaration().site ?? { domain: 'example.org' };
	return {
		...v2OnlySiteDeclaration(),
		...(server === 'nginx' ? { web: { server, unit: 'nginx', nginx_map: 'conf_d' } } : {}),
		...(family === 'el' && server === 'apache' ? { web: { server, unit: 'httpd' } } : {}),
		site:
			family === 'el'
				? { ...site, os_family: 'el', fpm: { flavor: 'el', version: '8.3' } }
				: { ...site, fpm: { flavor: 'debian', version: '8.4' } },
		v1: { user: 'dedalo-api-v1' },
		php_bin: family === 'el' ? '/usr/bin/php' : '/usr/bin/php8.4',
	};
}

interface Run {
	readonly code: number;
	readonly out: string;
	readonly err: string;
}

interface Bench {
	readonly host: Host;
	readonly layout: AgentLayout;
	answer: boolean | 'ctrl-c';
	terminal: boolean;
	asked: number;
	/** Is the run root's? */
	root: boolean;
	uninstall(argv?: readonly string[]): Promise<Run>;
	/** The declaration as somebody changed it after the last apply. */
	redeclare(change: Partial<HostDeclaration>): void;
}

/** The site's virtual host, loaded by Apache, with the two lines init writes. */
function seedVhost(host: Host, layout: AgentLayout, family: Family): void {
	const { vhost, main } = APACHE[family];
	const include = join(layout.instanceDir, 'web.apache.conf');
	host.seedFile(vhost, insertApacheReference(VHOST_TEXT, layout.instance, include));
	host.webDump = `Included configuration files:\n  (*) ${main}\n    (10) ${vhost}\n    (12) ${include}\n`;
	host.seedFile(main, `IncludeOptional sites-enabled/*.conf\n`);
}

interface BenchOptions {
	/** On nginx the virtual host is left without our lines: these runs judge files and accounts. */
	readonly server?: WebServer;
	readonly family?: Family;
	readonly instance?: string;
	/** The host before `apply`. */
	readonly before?: (host: Host) => void;
}

function bench({
	server = 'apache',
	family = 'debian',
	instance = 'test',
	before,
}: BenchOptions = {}): Bench {
	const decl = { ...declaration(server, family), instance };
	// The configuration test's binary as the host has it: EL ships apachectl, and no apache2ctl.
	const configtestBin =
		server === 'apache' && family === 'el' ? '/usr/sbin/apachectl' : undefined;
	const layout = derive(
		decl,
		configtestBin === undefined ? {} : { isRealFile: (path) => path === configtestBin },
	);
	const host = new Host(layout, { os: family, selinux: 'absent' });
	if (server === 'apache') host.seedFile(APACHE[family].dumpBin, '', 0o755);
	if (server === 'nginx') host.seedDir(dirname(layout.host.nginxMapInclude));
	before?.(host);
	const fpm = layout.site?.v1?.fpm;
	if (fpm === undefined) throw new Error('the fixture has a v1 pool');
	for (const bin of [fpm.bin, layout.v1?.phpBin as string, layout.web.configtestBin])
		host.seedFile(bin, '', 0o755);
	host.seedDir(dirname(fpm.poolFile));
	host.units.set(fpm.unit, { enabled: true, active: true });
	host.units.set(layout.web.unit, { enabled: true, active: true });
	host.seedFile(layout.declarationPath, JSON.stringify(decl));
	host.seedDir(`${INIT}/${layout.instance}`);
	const report = apply(plan(layout, host.state()), host);
	if (!report.ok) throw new Error(`fixture apply failed: ${report.failure?.detail}`);
	if (server === 'apache') seedVhost(host, layout, family);
	const self: Bench = {
		host,
		layout,
		answer: true,
		terminal: true,
		asked: 0,
		root: true,
		redeclare: (change) =>
			host.seedFile(layout.declarationPath, JSON.stringify({ ...decl, ...change })),
		uninstall: async (argv = [layout.instance]) => {
			const out: string[] = [];
			const err: string[] = [];
			const code = await runUninstall(argv, {
				world: () => worldOf(self),
				out: (line) => out.push(line),
				err: (line) => err.push(line),
			});
			return { code, out: out.join('\n'), err: err.join('\n') };
		},
	};
	return self;
}

function worldOf(self: Bench): UninstallWorld {
	const { host } = self;
	const list = (dir: string): string[] =>
		[...host.entries.keys()].filter((path) => dirname(path) === dir && path.endsWith('.json'));
	const deps: ProvisionDeps = {
		hostIds: () => null,
		readDeclaration: (path) => host.readRootFile(path),
		listDeclarations: list,
		canonical: (path) => path,
		lstat: (path) => host.lstat(path),
		isRealFile: (path) => host.lstat(path)?.type === 'file',
		isRoot: () => self.root,
		observeHost: (layout) => host.stateFor(layout),
		io: () => host,
		readRootFile: (path) => host.readRootFile(path),
		now: () => new Date('2026-12-24T12:00:00Z'),
		lock: (instance, mode, verb) =>
			acquireInstanceLockSync(instance, mode, { base: INIT, io: host.lockIo, verb, pid: 5151 }),
	};
	const confirm = async (): Promise<boolean> => {
		self.asked++;
		if (self.answer === 'ctrl-c') throw new Interrupted();
		return self.answer;
	};
	return {
		io: host,
		exec: host.exec,
		remove: host.uninstallExec,
		lock: host.lockIo,
		deps,
		initBase: INIT,
		trustRoot: '/',
		prompter: { interactive: self.terminal, confirm },
		fs: { lstat: (path) => host.lstat(path), realpath: (path) => host.realpath(path) },
		root: { uid: 0, gid: 0 },
		sleepSync: (ms) => host.sleepSync(ms),
	};
}

/** The files on the host that carry our stamp: any, or the one of `owner`. */
function stamped({ host }: Bench, owner?: string): string[] {
	return [...host.entries]
		.filter(
			([path, entry]) =>
				entry.type === 'file' && !path.includes('/backup/') && parseStamp(entry.body) !== null,
		)
		.filter(([, entry]) => owner === undefined || parseStamp(entry.body)?.instance === owner)
		.map(([path]) => path)
		.sort();
}

/** An account of the system (nologin), with its main group. */
function seedAccount(host: Host, name: string, uid: number, gid = uid): void {
	host.users.set(name, uid);
	host.accountGroups.set(name, { primary: gid, all: [gid] });
}

/** Another instance of the host. By default it shares nothing with ours but the host. */
function sibling(change: Partial<HostDeclaration> = {}): HostDeclaration {
	const { site: _site, ...rest } = declaration();
	return {
		...rest,
		instance: 'other',
		agent_user: 'other-agent',
		engine_group: 'other-engine',
		v1: { user: 'other-v1' },
		state_root: '/srv/other',
		v2: { ...rest.v2, unit: 'other-v2', user: 'other-api', group: 'other-api' },
		...change,
	};
}

const v2As = (user: string, group = user): Pick<HostDeclaration, 'v2'> => ({
	v2: { ...declaration().v2, user, group },
});

const snapshot = ({ host }: Bench): string =>
	JSON.stringify([[...host.entries], [...host.users], [...host.groups], [...host.units]]);

/** Entries an earlier apply recorded and no declaration names now. */
function addToRecord({ host, layout }: Bench, artifacts: readonly RecordedArtifact[]): void {
	const record = parseRecord(host.body(recordPath(layout)));
	if (record === null) throw new Error('the fixture apply wrote no record');
	host.seedFile(
		recordPath(layout),
		encodeRecord({ ...record, artifacts: [...record.artifacts, ...artifacts] }),
	);
}

/** The environment file as the apply before a rename of `v2.unit` left it. */
function sayFormerV2Unit({ host, layout }: Bench, unit: string): void {
	const env = parseStamp(host.body(layout.envFile) as string);
	const body = env?.body.replace(/^V2_UNIT=.*$/m, `V2_UNIT=${unit}`) as string;
	expect(body).not.toBe(env?.body as string);
	host.seedFile(layout.envFile, stamp(env?.kind as string, layout.instance, body));
}

describe('provision uninstall', () => {
	test('confirmed: services, stamped files, pool, vhost lines and accounts are gone; declaration, state and media stay', async () => {
		const b = bench();
		expect(stamped(b).length).toBeGreaterThan(5);
		const run = await b.uninstall();
		expect(run).toMatchObject({ code: EXIT.OK, err: '' });
		expect(stamped(b)).toEqual([]);
		expect(b.host.body(VHOST)).toBe(VHOST_TEXT);
		for (const unit of [b.layout.agentUnitName, b.layout.v2.unit])
			expect(b.host.units.get(unit)).toMatchObject({ active: false, enabled: false });
		for (const name of [b.layout.identity.agentUser, b.layout.identity.v2User, 'dedalo-api-v1'])
			expect(b.host.users.has(name)).toBe(false);
		expect(b.host.groups.has(b.layout.v2.socketGroup)).toBe(false);
		expect(b.host.body(b.layout.declarationPath)).toBeDefined();
		expect(b.host.entries.get(b.layout.state.root)).toMatchObject({ type: 'dir', mode: 0o700 });
		expect(b.host.units.get(b.layout.web.unit)?.active).toBe(true);
	});

	test('EL with Apache: the dump runs on httpd, never on the apachectl the configuration test uses', async () => {
		const b = bench({ family: 'el' });
		const { vhost, dumpBin } = APACHE.el;
		expect(b.layout.web.configtestBin).toBe('/usr/sbin/apachectl');
		expect(b.host.body(vhost)).not.toBe(VHOST_TEXT);
		expect(await b.uninstall()).toMatchObject({ code: EXIT.OK, err: '' });
		expect(b.host.calls).toContain(`apache-includes ${dumpBin}`);
		expect([b.host.body(vhost), stamped(b)]).toEqual([VHOST_TEXT, []]);
	});

	test('Apache that can be tested but not asked what it loads refuses the run; no Apache at all does not', async () => {
		const b = bench({ family: 'el' });
		b.host.entries.delete(APACHE.el.dumpBin);
		const before = snapshot(b);
		const run = await b.uninstall();
		expect([run.code, b.asked, snapshot(b) === before]).toEqual([EXIT.REFUSED, 0, true]);
		expect(run.err).toContain(APACHE.el.dumpBin);

		const gone = bench({ family: 'el' });
		for (const bin of [APACHE.el.dumpBin, gone.layout.web.configtestBin])
			gone.host.entries.delete(bin);
		expect(await gone.uninstall()).toMatchObject({ code: EXIT.OK, err: '' });
		expect(stamped(gone)).toEqual([]);
	});

	test('the list is complete before the question, and names what stays', async () => {
		const b = bench();
		b.answer = false;
		const before = snapshot(b);
		const run = await b.uninstall();
		expect(run.code).toBe(EXIT.REFUSED);
		expect(b.asked).toBe(1);
		expect(snapshot(b)).toBe(before);
		for (const path of stamped(b)) expect(run.out).toContain(path);
		for (const said of [
			VHOST,
			b.layout.identity.agentUser,
			'none is dropped',
			b.layout.declarationPath,
			b.layout.state.root,
			`${INIT}/${b.layout.instance}`,
			b.layout.host.base,
		])
			expect(run.out).toContain(said);
	});

	test('the databases stay and are named, read as init reads those files: its directory the agent’s, and no password said', async () => {
		const b = bench();
		b.answer = false;
		const v1 = join(b.layout.v1?.dirs.shared as string, 'server_config_api.php');
		b.host.seedFile(
			v2EnvPath(b.layout),
			"DB_USER='zz_ro'\nDB_PASSWORD='zz-secret-word'\nDB_NAMES='zz_web,zz_web_two'\n",
			0o600,
		);
		b.host.seedFile(
			v1,
			"<?php\ndefine('MYSQL_DEDALO_USERNAME_CONN', 'zz_old');\ndefine('MYSQL_DEDALO_PASSWORD_CONN', 'zz-secret-word');\n$DEFAULT_DDBB = 'zz_v1';\n",
			0o400,
		);
		// As an older version left it: the directory above `shared/` is the agent's.
		Object.assign(b.host.entries.get(dirname(dirname(v1))) as object, { uid: 1001 });
		const { out } = await b.uninstall();
		expect(out).toContain('zz_web, zz_web_two, zz_v1: none is dropped');
		expect(out).toContain('the MariaDB account zz_ro');
		expect(out).not.toContain('zz-secret-word');
	});

	test('without a terminal it lists, asks nothing and changes nothing; Ctrl-C at the question changes nothing', async () => {
		const b = bench();
		const before = snapshot(b);
		b.terminal = false;
		const listed = await b.uninstall();
		expect([listed.code, b.asked, snapshot(b) === before]).toEqual([EXIT.REFUSED, 0, true]);
		expect(listed.out).toContain(VHOST);
		b.terminal = true;
		b.answer = 'ctrl-c';
		expect((await b.uninstall()).code).toBe(EXIT.INTERRUPTED);
		expect(snapshot(b)).toBe(before);
	});

	test('a file at our path without our stamp is left and named; a hand-edited one of ours refuses the run', async () => {
		const b = bench();
		const theirs = b.layout.logrotatePath;
		b.host.seedFile(theirs, '# the administrator wrote this\n');
		const run = await b.uninstall();
		expect(run.code).toBe(EXIT.OK);
		expect(b.host.body(theirs)).toBe('# the administrator wrote this\n');
		expect(run.out).toContain(`${theirs}: it does not carry the stamp`);

		const edited = bench();
		const unit = edited.layout.agentUnitPath;
		edited.host.seedFile(unit, `${edited.host.body(unit)}# by hand\n`);
		const before = snapshot(edited);
		const refused = await edited.uninstall();
		expect(refused.code).toBe(EXIT.REFUSED);
		expect(refused.err).toContain(`${unit} was edited by hand`);
		expect([edited.asked, snapshot(edited) === before]).toEqual([0, true]);
	});

	test('a run that failed at any step is finished by the next one', async () => {
		const whole = bench();
		const first = whole.host.calls.length;
		await whole.uninstall();
		const doors = [...new Set(whole.host.calls.slice(first))].filter((call) =>
			/^(stop\+disable|userdel|groupdel|daemon-reload|reload|configtest|fpm-configtest)/.test(call),
		);
		expect(doors.length).toBeGreaterThan(8);
		for (const door of doors) {
			const b = bench();
			b.host.failOn = door;
			const failed = await b.uninstall();
			expect([door, failed.code]).toEqual([door, EXIT.FAILED]);
			expect(failed.err).toContain('run the same command again');
			b.host.failOn = null;
			b.host.units.set(b.layout.web.unit, { enabled: true, active: true });
			expect([
				door,
				(await b.uninstall()).code,
				stamped(b),
				b.host.users.has(b.layout.identity.agentUser),
			]).toEqual([door, EXIT.OK, [], false]);
			const again = await b.uninstall();
			expect([door, again.code]).toEqual([door, EXIT.OK]);
			expect(again.out).toContain('nothing of');
		}
	});

	test('a web server the operator stopped is neither started nor reloaded: the run ends, or a refused step says it is stopped', async () => {
		const b = bench();
		b.host.units.set(b.layout.web.unit, { enabled: true, active: false });
		b.host.failOn = `reload ${b.layout.web.unit}`; // systemd refuses to reload a stopped unit
		expect(await b.uninstall()).toMatchObject({ code: EXIT.OK, err: '' });
		expect(b.host.body(VHOST)).toBe(VHOST_TEXT);
		expect(stamped(b)).toEqual([]);
		expect(b.host.units.get(b.layout.web.unit)?.active).toBe(false);

		// The include's own step, refused by the configuration test: put back, still not started.
		const refused = bench();
		refused.host.seedFile(VHOST, VHOST_TEXT);
		refused.host.units.set(refused.layout.web.unit, { enabled: true, active: false });
		refused.host.failOn = `configtest ${refused.layout.web.server}`;
		const include = join(refused.layout.instanceDir, 'web.apache.conf');
		const run = await refused.uninstall();
		expect(run.code).toBe(EXIT.FAILED);
		expect(run.err).toContain(
			`${include} was put back; ${refused.layout.web.unit} is stopped, as it was`,
		);
		expect(refused.host.body(include)).toBeDefined();
		expect(refused.host.units.get(refused.layout.web.unit)?.active).toBe(false);
	});

	test('a pool PHP-FPM cannot do without is put back, byte for byte', async () => {
		const b = bench();
		const pool = b.layout.site?.v1?.fpm.poolFile as string;
		const before = b.host.body(pool);
		b.host.failOn = `fpm-configtest ${b.layout.site?.v1?.fpm.bin}`;
		const run = await b.uninstall();
		expect(run.code).toBe(EXIT.FAILED);
		expect(b.host.body(pool)).toBe(before as string);
		expect(run.err).toContain('PHP-FPM does not start without any pool');
		expect(b.host.users.has('dedalo-api-v1')).toBe(true);
	});

	test('a pool a killed run left set aside is finished by the next run', async () => {
		const b = bench();
		const pool = b.layout.site?.v1?.fpm.poolFile as string;
		b.host.rename(pool, `${pool}.dedalo-provision.bak`);
		expect((await b.uninstall()).code).toBe(EXIT.OK);
		expect([b.host.body(pool), b.host.body(`${pool}.dedalo-provision.bak`)]).toEqual([
			undefined,
			undefined,
		]);
	});

	test('an account that is a person’s, or can log in, is kept and named', async () => {
		const b = bench();
		b.host.shells.set(b.layout.identity.agentUser, '/bin/bash');
		const run = await b.uninstall();
		expect(run.code).toBe(EXIT.OK);
		expect(b.host.users.has(b.layout.identity.agentUser)).toBe(true);
		expect(run.out).toContain(`${b.layout.identity.agentUser}: it can log in (/bin/bash)`);

		// A person's number is enough, whatever the shell; the last system number is still ours to remove.
		for (const [uid, kept] of [
			[1000, true],
			[999, false],
		] as const) {
			const numbered = bench();
			const { agentUser } = numbered.layout.identity;
			numbered.host.users.set(agentUser, uid);
			const { code, out } = await numbered.uninstall();
			expect([uid, code, numbered.host.users.has(agentUser)]).toEqual([uid, EXIT.OK, kept]);
			expect(out.includes(`${agentUser}: its number is ${uid}, not a system account's`)).toBe(kept);
		}
	});

	test('a file stamped for another instance, or as another kind, is kept byte for byte and named', async () => {
		for (const [owner, kindOf] of [
			['other', (kind: string) => kind],
			['test', () => 'sudoers'],
		] as const) {
			const b = bench();
			const path = b.layout.logrotatePath;
			const own = parseStamp(b.host.body(path) as string);
			const kind = kindOf(own?.kind as string);
			const theirs = stamp(kind, owner, '# whole, and not the file of this instance\n');
			b.host.seedFile(path, theirs);
			const run = await b.uninstall();
			expect(run).toMatchObject({ code: EXIT.OK, err: '' });
			expect(b.host.body(path)).toBe(theirs);
			expect(run.out).toContain(`${path}: it is stamped for ${owner} (${kind})`);
		}
	});

	test('with another instance declared, the files of the whole host and the names it uses stay and are named', async () => {
		const ENGINE = 'dedalo';
		// The engine's group as a system group of its own: nothing but the other instance keeps it.
		const nginx = () => bench({ server: 'nginx', before: (host) => host.groups.set(ENGINE, 970) });
		const v2User = nginx().layout.identity.v2User;

		const alone = nginx();
		const hostWide = stamped(alone, HOST_STAMP_INSTANCE);
		expect(hostWide.length).toBeGreaterThan(1);
		expect((await alone.uninstall()).code).toBe(EXIT.OK);
		expect(stamped(alone)).toEqual([]);
		expect([alone.host.groups.has(ENGINE), alone.host.users.has(v2User)]).toEqual([false, false]);

		const b = nginx();
		const { site: _site, ...rest } = declaration('nginx');
		b.host.addSibling({
			...rest,
			instance: 'other',
			agent_user: 'other-agent',
			v1: { user: 'other-v1' },
			state_root: '/srv/other',
			v2: { ...declaration().v2, unit: 'other-v2' },
		});
		const [absent, ...left] = hostWide as [string, ...string[]];
		b.host.entries.delete(absent);
		const before = left.map((path) => b.host.body(path));
		const run = await b.uninstall();
		expect(run).toMatchObject({ code: EXIT.OK, err: '' });
		expect(stamped(b)).toEqual(left);
		expect(left.map((path) => b.host.body(path))).toEqual(before);
		expect(run.out).not.toContain(`${absent}: every publication host`);
		for (const path of left)
			expect(run.out).toContain(`${path}: every publication host of this server uses it`);
		for (const [what, name, there] of [
			['group', ENGINE, b.host.groups],
			['account', v2User, b.host.users],
		] as const) {
			expect([name, there.has(name)]).toEqual([name, true]);
			expect(run.out).toContain(
				`the ${what} ${name}: another publication host of this server uses it`,
			);
		}
		// What only this instance uses is gone all the same.
		expect(b.host.users.has(b.layout.identity.agentUser)).toBe(false);
	});

	test('a group somebody else is in, or that is the system’s, is kept and named; our own accounts in it do not keep it', async () => {
		const NAME = 'zz_grp';
		const none = (): void => {};
		const cases: [string, number, (host: Host) => void, string | null][] = [
			[
				'foreign member',
				970,
				(h) => h.groupMembers.set(NAME, ['zz_ana']),
				'other members (zz_ana)',
			],
			[
				'a foreign member beside ours',
				970,
				(h) => h.groupMembers.set(NAME, ['dedalo-pubhost', 'zz_ana']),
				'other members (zz_ana)',
			],
			['main group', 970, (h) => seedAccount(h, 'zz_ana', 971, 970), 'the main group of zz_ana'],
			['a person’s number', 1000, none, '(1000): it is not a group of its own'],
			['the last system number', 999, none, null],
			['root’s number', 0, none, '(0): it is not a group of its own'],
			['only our account in it', 970, (h) => h.groupMembers.set(NAME, ['dedalo-pubhost']), null],
			['main group of ours', 970, (h) => seedAccount(h, 'dedalo-api-v2', 991, 970), null],
		];
		for (const field of ['engine_group', 'v2.group'])
			for (const [what, gid, before, said] of cases) {
				const b = bench();
				b.host.groups.set(NAME, gid);
				before(b.host);
				b.redeclare(
					field === 'engine_group' ? { engine_group: NAME } : v2As('dedalo-api-v2', NAME),
				);
				const { code, out } = await b.uninstall();
				expect([field, what, code, b.host.groups.has(NAME)]).toEqual([
					field,
					what,
					EXIT.OK,
					said !== null,
				]);
				if (said === null) expect(out).not.toContain(`the group ${NAME}:`);
				else expect(out).toMatch(new RegExp(`the group ${NAME}.*${escapeRegExp(said)}`));
			}
	});

	test('the socket group and the engine’s own group go with the accounts they were made for; no other group may', async () => {
		const ENGINE = 'dedalo_pubagent';
		const b = bench();
		b.host.groups.set(ENGINE, 970);
		b.host.groupMembers.set(ENGINE, ['dedalo']);
		b.host.groupMembers.set(b.layout.v2.socketGroup, ['www-data']);
		b.redeclare({ engine_group: ENGINE });
		expect((await b.uninstall()).code).toBe(EXIT.OK);
		expect([b.host.groups.has(ENGINE), b.host.groups.has(b.layout.v2.socketGroup)]).toEqual([
			false,
			false,
		]);

		// The name alone gives no right: this one is v2's group, and somebody is in it.
		const named = bench();
		named.host.groups.set(ENGINE, 970);
		named.host.groupMembers.set(ENGINE, ['zz_ana']);
		named.redeclare(v2As('dedalo-api-v2', ENGINE));
		await named.uninstall();
		expect(named.host.groups.has(ENGINE)).toBe(true);
	});

	test('root’s number and the web servers’ names are never this instance’s, nor is the group every agent holds', async () => {
		const zero = bench();
		const { agentUser } = zero.layout.identity;
		zero.host.users.set(agentUser, 0);
		const kept = await zero.uninstall();
		expect([kept.code, zero.host.users.has(agentUser)]).toEqual([EXIT.OK, true]);
		expect(kept.out).toContain(`${agentUser}: its number is 0, not a system account's`);

		const web = bench();
		web.host.groups.set('nginx', 970);
		seedAccount(web.host, 'apache', 48);
		web.redeclare(v2As('apache', 'nginx'));
		const run = await web.uninstall();
		expect(run).toMatchObject({ code: EXIT.OK, err: '' });
		expect([web.host.users.has('apache'), web.host.groups.has('nginx')]).toEqual([true, true]);
		expect(run.out).toContain("the account apache: it is the web server's, or everybody's");
		expect(run.out).toContain('the group nginx (970): it is not a group of its own');

		const shared = bench();
		shared.redeclare({ agent_user: PUBHOST_GROUP });
		expect(await shared.uninstall()).toMatchObject({ code: EXIT.OK, err: '' });
		expect(shared.host.groups.has(PUBHOST_GROUP)).toBe(true);
	});

	test('every name another instance declares is kept, whatever it uses it for', async () => {
		const NAME = 'zz_shared';
		const uses: [string, Partial<HostDeclaration>, string][] = [
			['agent_user', { agent_user: NAME }, NAME],
			['v1.user', { v1: { user: NAME } }, NAME],
			['v2.user', v2As(NAME, 'other-api'), NAME],
			['v2.group', v2As('other-api', NAME), NAME],
			['engine_group', { engine_group: NAME }, NAME],
			['its socket group', {}, v2SocketGroup('other')],
		];
		for (const [use, change, name] of uses) {
			const b = bench();
			seedAccount(b.host, name, 970);
			b.host.groups.set(name, 970);
			b.redeclare(v2As(name));
			b.host.addSibling(sibling(change));
			const run = await b.uninstall();
			expect([use, run.code, b.host.users.has(name), b.host.groups.has(name)]).toEqual([
				use,
				EXIT.OK,
				true,
				true,
			]);
			for (const what of ['account', 'group'])
				expect(run.out).toContain(
					`the ${what} ${name}: another publication host of this server uses it`,
				);
		}
	});

	test('groups whose accounts are already gone go too: a run that stopped between the two is finished', async () => {
		const b = bench();
		const { agentUser, v2User } = b.layout.identity;
		for (const name of [agentUser, v2User, 'dedalo-api-v1']) {
			b.host.users.delete(name);
			b.host.groups.set(name, 960 + b.host.groups.size);
		}
		expect((await b.uninstall()).code).toBe(EXIT.OK);
		expect([agentUser, v2User, 'dedalo-api-v1'].filter((name) => b.host.groups.has(name))).toEqual(
			[],
		);
	});

	test('a declaration, ours or another instance’s, that somebody but root can change refuses the run', async () => {
		const untrusted: [string, (host: Host, path: string) => void][] = [
			['another owner', (h, path) => Object.assign(h.entries.get(path) as object, { uid: 1001 })],
			['writable', (h, path) => Object.assign(h.entries.get(path) as object, { mode: 0o666 })],
			[
				'its directory',
				(h, path) => Object.assign(h.entries.get(dirname(path)) as object, { uid: 1001 }),
			],
		];
		for (const whose of ['ours', 'theirs'])
			for (const [what, spoil] of untrusted) {
				const b = bench();
				const other = b.host.addSibling(sibling());
				const path = whose === 'ours' ? b.layout.declarationPath : other;
				spoil(b.host, path);
				const before = snapshot(b);
				const run = await b.uninstall();
				expect([whose, what, run.code, b.asked, snapshot(b) === before]).toEqual([
					whose,
					what,
					EXIT.REFUSED,
					0,
					true,
				]);
				expect(run.err).toContain('refused, nothing was changed');
				expect(run.err).toContain(what === 'its directory' ? dirname(path) : path);
			}
	});

	test('what cannot be known refuses the run: a declaration, the accounts, the web server’s files, a file of ours', async () => {
		const silent = () => ({ code: 2, stdout: '', stderr: '' });
		const cases: [string, (b: Bench) => void, string][] = [
			['not root', (b) => Object.assign(b, { root: false }), 'must run as root'],
			['another name', (b) => b.redeclare({ instance: 'zz_two' }), "declares instance 'zz_two'"],
			[
				'a broken sibling',
				(b) => b.host.seedFile(join(b.layout.configBase, 'other.json'), '{'),
				'not JSON',
			],
			['accounts', (b) => Object.assign(b.host.exec, { passwdDb: silent }), 'getent passwd'],
			['groups', (b) => Object.assign(b.host.exec, { groupDb: silent }), 'getent group'],
			[
				'the web server',
				(b) => Object.assign(b.host, { failOn: `apache-includes ${b.layout.web.configtestBin}` }),
				'does not read its configuration',
			],
			[
				'an unreadable file',
				(b) => b.host.unreadable.add(b.layout.logrotatePath),
				'could not be read, so whose it is is not known',
			],
		];
		for (const [what, spoil, said] of cases) {
			const b = bench();
			spoil(b);
			const before = snapshot(b);
			const run = await b.uninstall();
			expect([what, run.code, b.asked, snapshot(b) === before]).toEqual([
				what,
				EXIT.REFUSED,
				0,
				true,
			]);
			expect(run.err).toContain(said);
		}
	});

	test('what an earlier apply left under a former name goes too: the record’s pool and log rules, the sudoers rule, a former v2 service', async () => {
		const b = bench();
		const pool = '/etc/php/8.3/fpm/pool.d/zz_test.conf';
		const fpm = { unit: 'php8.3-fpm', bin: '/usr/sbin/php-fpm8.3' };
		const rotate = '/etc/logrotate.d/zz_former';
		addToRecord(b, [
			{ kind: 'fpm_pool', path: pool, fpm },
			{ kind: 'logrotate', path: rotate },
		]);
		b.host.seedFile(fpm.bin, '', 0o755);
		b.host.units.set(fpm.unit, { enabled: true, active: true });
		b.host.seedFile(pool, stamp('fpm_pool', 'test', '[zz]\n', ';'));
		b.host.seedFile(rotate, stamp('logrotate', 'test', '/zz {}\n'));
		b.host.seedFile(b.layout.sudoersPath, stamp('sudoers', 'test', '# rule\n'));
		const units = dirname(b.layout.v2UnitPath);
		const former = join(units, 'zz-former.service');
		const scratch = join(units, 'zz-former-scratch@.service');
		sayFormerV2Unit(b, 'zz-former');
		b.host.seedFile(former, stamp('unit_v2', 'test', '[Service]\n'));
		b.host.seedFile(scratch, stamp('v2_scratch_unit', 'test', '[Service]\n'));
		b.host.units.set('zz-former', { enabled: true, active: true });
		const from = b.host.calls.length;

		expect(await b.uninstall()).toMatchObject({ code: EXIT.OK, err: '' });
		expect(
			[pool, rotate, b.layout.sudoersPath, former, scratch].filter((path) => b.host.body(path)),
		).toEqual([]);
		expect(b.host.units.get('zz-former')).toMatchObject({ active: false, enabled: false });
		const ran = b.host.calls.slice(from);
		// The former pool goes through its own PHP-FPM; a template is no service to stop.
		expect(ran).toContain(`fpm-configtest ${fpm.bin}`);
		expect(ran).toContain(`reload ${fpm.unit}`);
		expect(ran.filter((call) => /^stop\+disable .*@/.test(call))).toEqual([]);
	});

	test('a file the record names is judged like any other, a record that is not ours is not followed, and nothing is listed twice', async () => {
		const b = bench();
		const theirs = '/etc/logrotate.d/zz_former';
		addToRecord(b, [{ kind: 'logrotate', path: theirs }]);
		b.host.seedFile(theirs, '# the administrator wrote this\n');
		sayFormerV2Unit(b, b.layout.agentUnitName);
		const { code, out } = await b.uninstall();
		expect([code, b.host.body(theirs)]).toEqual([EXIT.OK, '# the administrator wrote this\n']);
		expect(out).toContain(`${theirs}: it does not carry the stamp`);
		const listed = out.split('\n').filter((line) => line.startsWith('  - '));
		expect(listed).toEqual([...new Set(listed)]);
		expect(out).not.toContain(`${b.layout.agentUnitPath}: `);

		const broken = bench();
		broken.host.seedFile(recordPath(broken.layout), '{"v":1}');
		expect(await broken.uninstall()).toMatchObject({ code: EXIT.OK, err: '' });
		expect(stamped(broken)).toEqual([]);
	});

	test('something that is not a file at our path is left and named', async () => {
		const b = bench();
		const path = b.layout.logrotatePath;
		b.host.entries.delete(path);
		b.host.seedLink(path, '/etc/zz_elsewhere');
		const run = await b.uninstall();
		expect([run.code, b.host.entries.get(path)?.type]).toEqual([EXIT.OK, 'symlink']);
		expect(run.out).toContain(`${path}: a symlink, not a file provision apply wrote`);
	});

	test('somebody’s file under the second name of our pool keeps both: neither is overwritten', async () => {
		const b = bench();
		const pool = b.layout.site?.v1?.fpm.poolFile as string;
		const aside = `${pool}.dedalo-provision.bak`;
		const ours = b.host.body(pool);
		b.host.seedFile(aside, '; the administrator keeps this\n');
		const run = await b.uninstall();
		expect([run.code, b.host.body(pool), b.host.body(aside)]).toEqual([
			EXIT.OK,
			ours,
			'; the administrator keeps this\n',
		]);
		expect(run.out).toContain(`${aside}: it does not carry the stamp`);
	});

	test('a service whose unit file is not ours is not stopped', async () => {
		const b = bench();
		const slot = `${b.layout.v2.unit}-scratch@1.service`;
		b.host.scratchListed.add(slot);
		b.host.units.set(b.layout.agentUnitName, { enabled: true, active: true });
		for (const path of [b.layout.agentUnitPath, b.layout.v2ScratchUnitPath])
			b.host.seedFile(path, '[Service]\n# the administrator wrote this\n');
		expect((await b.uninstall()).code).toBe(EXIT.OK);
		expect(b.host.units.get(b.layout.agentUnitName)).toEqual({ enabled: true, active: true });
		expect(b.host.scratchListed.has(slot)).toBe(true);

		const own = bench();
		own.host.scratchListed.add(slot);
		await own.uninstall();
		expect(own.host.scratchListed.has(slot)).toBe(false);
	});

	test('the longest instance name: every unit apply installed is stopped and disabled, the audit timer too', async () => {
		const instance = `zz_${'a'.repeat(29)}`;
		expect([INSTANCE_PATTERN.test(instance), INSTANCE_PATTERN.test(`${instance}a`)]).toEqual([
			true,
			false,
		]);
		const b = bench({ instance });
		const timer = `${b.layout.agentUnitName}-audit-rotate.timer`;
		expect(b.host.units.get(timer)).toMatchObject({ active: true, enabled: true });
		// Templates have no state of their own.
		const files = stamped(b).filter((path) => /[^@]\.(service|timer)$/.test(path));
		const units = files.map((path) => basename(path).replace(/\.service$/, ''));
		expect(units).toContain(timer);
		const from = b.host.calls.length;
		expect((await b.uninstall()).code).toBe(EXIT.OK);
		const stopped = b.host.calls
			.slice(from)
			.flatMap((call) => /^stop\+disable (.*)$/.exec(call)?.[1] ?? []);
		expect(stopped.sort()).toEqual(units.sort());
		expect(b.host.units.get(timer)).toMatchObject({ active: false, enabled: false });
		expect(stamped(b)).toEqual([]);
	});

	test('a unit file of ours whose name systemctl is not given refuses the run, by name', async () => {
		const { layout, host } = bench();
		const path = `/etc/systemd/system/zz_${'a'.repeat(130)}.service`;
		const found = host.lstat(layout.agentUnitPath);
		const body = host.body(layout.agentUnitPath) as string;
		const planned = uninstallPlan(
			{ ...layout, agentUnitPath: path },
			{
				entry: (at) => (at === path && found ? { ...found, text: body } : null),
				vhosts: [],
				scratch: [],
				reloadOwed: false,
				users: [],
				groups: [],
				record: { v: 1, artifacts: [], trees: [] },
				siblings: [],
				ownDirs: [],
				fapolicydRules: null,
			},
		);
		expect(planned.refusals.join()).toContain(path);
	});

	test('a directory inside another one it closes is not closed on its own', async () => {
		const b = bench();
		const inner = b.layout.v1?.dirs.root as string;
		expect(inner).toStartWith(`${b.layout.state.root}/`);
		Object.assign(b.host.entries.get(inner) as object, { uid: 0 });
		const { code, out } = await b.uninstall();
		const closed = [...out.matchAll(/^\[done\] close (\S+) /gm)].map((match) => match[1] as string);
		expect([code, closed.includes(b.layout.state.root)]).toEqual([EXIT.OK, true]);
		expect(closed.filter((dir) => dir.startsWith(`${b.layout.state.root}/`))).toEqual([]);
	});

	test('a directory that is not this instance’s is not closed', async () => {
		const cases: [string, (host: Host, layout: AgentLayout) => void][] = [
			['another’s marker', (h, l) => h.seedFile(l.state.marker, 'other\n')],
			['no marker', (h, l) => h.entries.delete(l.state.marker)],
			[
				'a link',
				(h, l) => {
					h.entries.delete(l.state.root);
					h.seedLink(l.state.root, '/srv/zz_elsewhere');
				},
			],
			[
				'another owner',
				(h, l) => Object.assign(h.entries.get(l.state.root) as object, { uid: 1001 }),
			],
		];
		for (const [what, spoil] of cases) {
			const b = bench();
			const { root } = b.layout.state;
			spoil(b.host, b.layout);
			const mode = b.host.entries.get(root)?.mode as number;
			expect(mode & 0o077).not.toBe(0);
			const { code, out } = await b.uninstall();
			expect([what, code, b.host.entries.get(root)?.mode]).toEqual([what, EXIT.OK, mode]);
			expect(out).not.toContain(`close ${root} `);
		}
	});

	test('the fapolicyd rule file goes last, and only when it is this instance’s', async () => {
		for (const [name, gone] of [
			['pubhost-test', true],
			['pubhost-other', false],
		] as const) {
			const b = bench();
			const rules = '/etc/fapolicyd/rules.d/40-dedalo-pubhost-test.rules';
			b.host.seedFile(FAPOLICYD_CLI, '', 0o755);
			b.host.seedFile(rules, `${FAPOLICYD_RULES_MARKER} ${name}\n`);
			addToRecord(b, [{ kind: 'fapolicyd_rules', path: rules }]);
			const { code, out } = await b.uninstall();
			expect([name, code, b.host.body(rules) === undefined]).toEqual([name, EXIT.OK, gone]);
			expect(out).not.toContain(`${rules}: it does not carry the stamp`);
			const done = out.split('\n').filter((line) => line.startsWith('[done]'));
			expect(done.at(-1)?.includes(rules)).toBe(gone);
			expect([name, out.includes(`${rules}: a fapolicyd rule file.`)]).toEqual([name, !gone]);
		}
	});

	test('the rule file of a fapolicyd that is no longer installed stays, named', async () => {
		const b = bench();
		const rules = '/etc/fapolicyd/rules.d/40-dedalo-pubhost-test.rules';
		b.host.seedFile(rules, `${FAPOLICYD_RULES_MARKER} pubhost-test\n`);
		const { code, out } = await b.uninstall();
		expect([code, b.host.body(rules) !== undefined]).toEqual([EXIT.OK, true]);
		expect(out).toContain(`${rules}: a fapolicyd rule file.`);
	});

	test('the order: vhost, services, web files, other files, reload, closed directories, accounts, groups', async () => {
		const phases = [
			/^take the two/,
			/^stop and disable the service .*\.timer$/,
			/^stop and disable the service dedalo-publication-host-test$/,
			/^stop and disable the service (?!dedalo-publication-api-v2$)/,
			/^stop and disable the service dedalo-publication-api-v2$/,
			/^remove \S+\/web\.(apache|nginx)\.conf \(tested/,
			/^remove \S+\/pool\.d\/\S+ \(tested/,
			/^remove \S+\/dedalo_media_map\.conf \(tested/,
			/^remove \/\S+$/,
			/^have systemd read/,
			/^close /,
			/^remove the account /,
			/^remove the group /,
		];
		for (const [server, absent] of [
			['apache', [7]],
			['nginx', [0]],
		] as const) {
			const b = bench({ server });
			const { out } = await b.uninstall();
			const done = out.split('\n').flatMap((line) => /^\[done\] (.*)$/.exec(line)?.[1] ?? []);
			const ranks = done.map((step) => phases.findIndex((phase) => phase.test(step)));
			expect([server, ranks]).toEqual([server, [...ranks].sort((x, y) => x - y)]);
			expect([server, [...new Set(ranks)]]).toEqual([
				server,
				[...phases.keys()].filter((phase) => !(absent as readonly number[]).includes(phase)),
			]);
		}
	});

	test('every directory with files of the accounts is closed before their numbers are free', async () => {
		const b = bench();
		const { state, instanceDir, site } = b.layout;
		const dirs = [
			state.root,
			instanceDir,
			state.apis.v2.root,
			dirname(site?.v1?.var.root as string),
		];
		expect(new Set(dirs).size).toBe(4);
		const modes = () => dirs.map((dir) => (b.host.entries.get(dir)?.mode as number) & 0o077);
		expect(modes()).not.toContain(0);
		expect((await b.uninstall()).code).toBe(EXIT.OK);
		expect(modes()).toEqual([0, 0, 0, 0]);
	});

	test('a reload an earlier run still owed systemd is done, with no unit file left to remove', async () => {
		const b = bench();
		const unit = b.layout.agentUnitName;
		await b.uninstall();
		b.host.units.set(unit, { enabled: false, active: false, needsReload: true });
		const from = b.host.calls.length;
		expect((await b.uninstall()).code).toBe(EXIT.OK);
		expect(b.host.calls.slice(from)).toContain('daemon-reload');
	});

	test('a virtual host loaded through a link is edited at its file; a hand-written line naming our include is left and named', async () => {
		const b = bench();
		const link = '/etc/apache2/sites-enabled/site.conf';
		const own = '/etc/apache2/conf-available/zz_own.conf';
		const line = `Include ${join(b.layout.instanceDir, 'web.apache.conf')}\n`;
		b.host.seedLink(link, VHOST, VHOST);
		b.host.seedFile(own, `# mine\n${line}`);
		b.host.webDump = `Included configuration files:\n    (10) ${link}\n    (11) ${own}\n`;
		const { code, out } = await b.uninstall();
		expect([code, b.host.body(VHOST), b.host.body(own)]).toEqual([
			EXIT.OK,
			VHOST_TEXT,
			`# mine\n${line}`,
		]);
		expect(b.host.entries.get(link)?.type).toBe('symlink');
		expect(out).toContain(`${own}, line 2: it names this instance's web include`);
	});

	test('arguments: an instance and nothing else', async () => {
		const b = bench();
		for (const argv of [[], ['Bad Name'], [b.layout.instance, '--yes']])
			expect((await b.uninstall(argv)).code).toBe(EXIT.USAGE);
		expect((await b.uninstall(['absent'])).code).toBe(EXIT.REFUSED);
	});
});

test('removeReference takes the pair wherever it stands and nothing else; other lines naming the include are listed', () => {
	const include = '/etc/dedalo_publication_host/test/web.apache.conf';
	const inserted = insertApacheReference(VHOST_TEXT, 'test', include);
	expect(removeReference(inserted, 'test', include)).toEqual({
		text: VHOST_TEXT,
		removed: 1,
		byHand: [],
	});
	expect(removeReference(inserted.replaceAll('\n', '\r\n'), 'test', include).text).toBe(
		VHOST_TEXT.replaceAll('\n', '\r\n'),
	);
	const own = VHOST_TEXT.replace('</V', `  Include ${include}\n</V`);
	expect(removeReference(own, 'test', include)).toEqual({ text: own, removed: 0, byHand: [3] });
	expect(removeReference(inserted, 'test2', include).removed).toBe(0);
});

test('the uninstall commands: absolute userdel and groupdel without -r, never root, a web server’s account or the shared group', () => {
	const ran: string[] = [];
	const spawner = {
		run: (argv: readonly string[]) => {
			ran.push(argv.join(' '));
			return { code: 0, stdout: '', stderr: '' };
		},
	} as SyncSpawner;
	const exec = uninstallExec(spawner);
	exec.stopAndDisable('dedalo-publication-host-test');
	exec.userRemove('dedalo-pubhost');
	exec.groupRemove('test_v2sock');
	expect(ran).toEqual([
		'systemctl stop dedalo-publication-host-test.service',
		'systemctl disable dedalo-publication-host-test.service',
		'systemctl reset-failed dedalo-publication-host-test.service',
		'/usr/sbin/userdel dedalo-pubhost',
		'/usr/sbin/groupdel test_v2sock',
	]);
	for (const name of ['root', 'www-data', 'apache', 'nginx', 'nobody', 'dedalo_pubhost', '-r']) {
		expect(() => exec.userRemove(name)).toThrow();
		expect(() => exec.groupRemove(name)).toThrow();
	}
	expect(ran).toHaveLength(5);
});
