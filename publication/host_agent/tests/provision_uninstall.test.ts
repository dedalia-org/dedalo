/**
 * `provision uninstall` (src/provision/uninstall.ts, owner ruling I-undo-late) as the operator runs it,
 * over a fake host an `apply` converged: what is left on the host is what is judged. What only a real
 * host proves (userdel under a running process, systemd, a real configtest) is not claimed here.
 */
import { describe, expect, test } from 'bun:test';
import { dirname, join } from 'node:path';
import type { SyncSpawner } from '../src/exec';
import { uninstallExec } from '../src/exec';
import { apply } from '../src/provision/apply';
import type { ProvisionDeps } from '../src/provision/cli';
import { EXIT } from '../src/provision/cli';
import { HOST_STAMP_INSTANCE, parseStamp, stamp } from '../src/provision/hash';
import { Interrupted } from '../src/provision/init/tty';
import { insertApacheReference, removeReference } from '../src/provision/init/web_edit';
import type { AgentLayout, HostDeclaration } from '../src/provision/layout';
import { derive } from '../src/provision/layout';
import { acquireInstanceLockSync } from '../src/provision/lock';
import { plan, v2EnvPath } from '../src/provision/plan';
import type { UninstallWorld } from '../src/provision/uninstall';
import { runUninstall } from '../src/provision/uninstall';
import { v2OnlySiteDeclaration } from './fixtures/provision_declaration';
import { FakeInitHost } from './support/provision_fake_host';

const INIT = '/var/lib/dedalo_publication_host_init';
const VHOST = '/etc/apache2/sites-available/site.conf';
const VHOST_TEXT = '<VirtualHost *:443>\n    ServerName example.org\n</VirtualHost>\n';

class Host extends FakeInitHost {
	sleepSync(ms: number): void {
		this.lockIo.sleepSync(ms);
	}
}

type WebServer = HostDeclaration['web']['server'];

function declaration(server: WebServer = 'apache'): HostDeclaration {
	const { os_family: _family, ...site } = v2OnlySiteDeclaration().site ?? { domain: 'example.org' };
	return {
		...v2OnlySiteDeclaration(),
		...(server === 'nginx' ? { web: { server, unit: 'nginx', nginx_map: 'conf_d' } } : {}),
		site: { ...site, fpm: { flavor: 'debian', version: '8.4' } },
		v1: { user: 'dedalo-api-v1' },
		php_bin: '/usr/bin/php8.4',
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
	uninstall(argv?: readonly string[]): Promise<Run>;
}

/** The site's virtual host, loaded by Apache, with the two lines init writes. */
function seedVhost(host: Host, layout: AgentLayout): void {
	const include = join(layout.instanceDir, 'web.apache.conf');
	host.seedFile(VHOST, insertApacheReference(VHOST_TEXT, layout.instance, include));
	host.webDump = `Included configuration files:\n  (*) /etc/apache2/apache2.conf\n    (10) ${VHOST}\n    (12) ${include}\n`;
	host.seedFile('/etc/apache2/apache2.conf', `IncludeOptional sites-enabled/*.conf\n`);
}

interface BenchOptions {
	/** On nginx the virtual host is left without our lines: these runs judge files and accounts. */
	readonly server?: WebServer;
	/** The host before `apply`. */
	readonly before?: (host: Host) => void;
}

function bench({ server = 'apache', before }: BenchOptions = {}): Bench {
	const decl = declaration(server);
	const layout = derive(decl);
	const host = new Host(layout, { os: 'debian', selinux: 'absent' });
	if (server === 'nginx') host.seedDir(dirname(layout.host.nginxMapInclude));
	before?.(host);
	const fpm = layout.site?.v1?.fpm;
	if (fpm === undefined) throw new Error('the fixture has a v1 pool');
	for (const bin of [fpm.bin, '/usr/bin/php8.4', layout.web.configtestBin])
		host.seedFile(bin, '', 0o755);
	host.seedDir(dirname(fpm.poolFile));
	host.units.set(fpm.unit, { enabled: true, active: true });
	host.units.set(layout.web.unit, { enabled: true, active: true });
	host.seedFile(layout.declarationPath, JSON.stringify(decl));
	host.seedDir(`${INIT}/${layout.instance}`);
	const report = apply(plan(layout, host.state()), host);
	if (!report.ok) throw new Error(`fixture apply failed: ${report.failure?.detail}`);
	if (server === 'apache') seedVhost(host, layout);
	const self: Bench = {
		host,
		layout,
		answer: true,
		terminal: true,
		asked: 0,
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
		isRoot: () => true,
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

const snapshot = ({ host }: Bench): string =>
	JSON.stringify([[...host.entries], [...host.users], [...host.groups], [...host.units]]);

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
		const before = hostWide.map((path) => b.host.body(path));
		const run = await b.uninstall();
		expect(run).toMatchObject({ code: EXIT.OK, err: '' });
		expect(stamped(b)).toEqual(hostWide);
		expect(hostWide.map((path) => b.host.body(path))).toEqual(before);
		for (const path of hostWide)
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
