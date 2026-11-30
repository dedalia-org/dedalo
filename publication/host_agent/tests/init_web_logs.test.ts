/**
 * WHERE THE SITE LOGS AND WHAT ROTATES IT (init/web_logs.ts) — the one judgement behind init's
 * `web.logs` item and the declaration's `site.web_logs`; and the variables a Debian Apache
 * expands in a log path (parse/apache.ts), without which a stock vhost's
 * `${APACHE_LOG_DIR}/<domain>_error.log` was read as "nothing rotates it" (C7 campaign
 * 2026-11-30, Ubuntu 24.04 and Debian 13).
 */
import { describe, expect, test } from 'bun:test';
import { apply } from '../src/provision/apply';
import {
	expandApacheVariables,
	parseApacheEnvvars,
	parseApacheS,
} from '../src/provision/init/parse/apache';
import type { Vhost } from '../src/provision/init/types';
import { isUnresolvedLog, judgeSiteLogs } from '../src/provision/init/web_logs';
import type { HostDeclaration } from '../src/provision/layout';
import { canonicalDeclaration, derive } from '../src/provision/layout';
import { plan } from '../src/provision/plan';
import { parseRecord, recordPath } from '../src/provision/retire';
import { DeclarationError, parseDeclaration } from '../src/provision/schema';
import { siteLogsProvisioned } from '../src/provision/selinux';
import { v2OnlySiteDeclaration } from './fixtures/provision_declaration';
import { FakeInitHost } from './support/provision_fake_host';

const DIR = '/var/log/apache2/example.org';
const APACHE2 = { file: '/etc/logrotate.d/apache2', patterns: ['/var/log/apache2/*.log'] };
const vhost = (errorLog: string | null, accessLogs: string[] = []): Vhost =>
	({
		errorLog,
		accessLogs,
		realpath: '/etc/apache2/sites-available/example.org.conf',
	}) as unknown as Vhost;

describe('judgeSiteLogs', () => {
	test('logs the distribution rotates: nothing unrotated, nothing in the site directory — elsewhere', () => {
		const judged = judgeSiteLogs(
			DIR,
			[
				vhost('/var/log/apache2/example.org_error.log', [
					'/var/log/apache2/example.org_access.log',
				]),
			],
			APACHE2,
		);
		expect([...judged.byDistribution]).toEqual([
			['/var/log/apache2/example.org_error.log', '/var/log/apache2/*.log'],
			['/var/log/apache2/example.org_access.log', '/var/log/apache2/*.log'],
		]);
		expect([judged.unrotated, judged.inSiteDir, judged.elsewhere]).toEqual([[], [], true]);
	});

	test('no log file of its own, or only pipes and syslog: elsewhere', () => {
		expect(judgeSiteLogs(DIR, [vhost(null)], APACHE2).elsewhere).toBe(true);
		const piped = judgeSiteLogs(
			DIR,
			[vhost('syslog:local1', ['|/usr/bin/rotatelogs /x/%Y.log 86400'])],
			null,
		);
		expect([piped.notFiles.length, piped.logs, piped.elsewhere]).toEqual([2, [], true]);
	});

	test('a log in the site directory — rotated there or not — needs the directory: NOT elsewhere', () => {
		expect(judgeSiteLogs(DIR, [vhost(`${DIR}/error.log`)], APACHE2)).toMatchObject({
			inSiteDir: [`${DIR}/error.log`],
			unrotated: [],
			elsewhere: false,
		});
		expect(judgeSiteLogs(DIR, [vhost(`${DIR}/error_log`)], APACHE2)).toMatchObject({
			inSiteDir: [],
			unrotated: [`${DIR}/error_log`],
			elsewhere: false,
		});
	});

	test('one covered log and one that nothing rotates: the move target must exist — NOT elsewhere', () => {
		const judged = judgeSiteLogs(
			DIR,
			[vhost('/var/log/apache2/example.org_error.log', ['/home/example.org/logs/access.log'])],
			APACHE2,
		);
		expect([judged.unrotated, judged.elsewhere]).toEqual([
			['/home/example.org/logs/access.log'],
			false,
		]);
	});

	test('no rotation file was read: nothing is assumed covered', () => {
		expect(
			judgeSiteLogs(DIR, [vhost('/var/log/apache2/example.org_error.log')], null),
		).toMatchObject({ unrotated: ['/var/log/apache2/example.org_error.log'], elsewhere: false });
	});

	test('a path that still holds a ${VARIABLE} is unresolved: never matched against a rotation, even by a pattern that would take it literally', () => {
		const file = '${APACHE_LOG_DIR}/example.org_error.log';
		const judged = judgeSiteLogs(DIR, [vhost(file)], {
			file: 'x',
			patterns: ['${APACHE_LOG_DIR}/*.log', '/var/log/apache2/*.log'],
		});
		expect(isUnresolvedLog(file)).toBe(true);
		expect([
			judged.unresolved,
			judged.unrotated,
			[...judged.byDistribution],
			judged.elsewhere,
		]).toEqual([[file], [file], [], false]);
	});

	test("the twins' logs are judged with the chosen vhost's; a destination named twice is one", () => {
		const judged = judgeSiteLogs(
			DIR,
			[vhost('/var/log/apache2/a.log'), vhost('/var/log/apache2/a.log', ['/srv/b.log'])],
			APACHE2,
		);
		expect([judged.logs, judged.unrotated]).toEqual([
			['/var/log/apache2/a.log', '/srv/b.log'],
			['/srv/b.log'],
		]);
	});
});

describe("Apache's variables in a log path", () => {
	const STOCK =
		'# envvars - default environment variables for apache2ctl\nunset HOME\nif [ "${APACHE_CONFDIR##/etc/apache2-}" != "${APACHE_CONFDIR}" ] ; then\n\tSUFFIX="-${APACHE_CONFDIR##/etc/apache2-}"\nelse\n\tSUFFIX=\nfi\n' +
		'export APACHE_RUN_USER=www-data\nexport APACHE_RUN_GROUP=www-data\nexport APACHE_PID_FILE=/var/run/apache2$SUFFIX/apache2.pid\nexport APACHE_RUN_DIR=/var/run/apache2$SUFFIX\n' +
		"export APACHE_LOCK_DIR=/var/lock/apache2$SUFFIX\nexport APACHE_LOG_DIR=/var/log/apache2$SUFFIX\nexport LANG=C\nexport LANG\n#export APACHE_ARGUMENTS=''\n";

	test('the stock envvars file: every export, the instance suffix empty', () => {
		expect(Object.fromEntries(parseApacheEnvvars(STOCK))).toEqual({
			APACHE_RUN_USER: 'www-data',
			APACHE_RUN_GROUP: 'www-data',
			APACHE_PID_FILE: '/var/run/apache2/apache2.pid',
			APACHE_RUN_DIR: '/var/run/apache2',
			APACHE_LOCK_DIR: '/var/lock/apache2',
			APACHE_LOG_DIR: '/var/log/apache2',
			LANG: 'C',
		});
	});

	test('quoted values, ${SUFFIX}, the last export wins; a commented line is not an export', () => {
		const vars = parseApacheEnvvars(
			'export A="/x/y"\nexport B=\'/z\'\nexport C=/var/log/apache2${SUFFIX}\nexport A=/last\n# export D=/no\n  export E=/indented\n',
		);
		expect(Object.fromEntries(vars)).toEqual({
			A: '/last',
			B: '/z',
			C: '/var/log/apache2',
			E: '/indented',
		});
	});

	test.each([
		['another variable', 'export X=$HOME/logs'],
		['a command substitution', 'export X=$(hostname)'],
		['backticks', 'export X=`hostname`'],
		['a value with a space', 'export X="/var/log/my site"'],
		['two words', 'export X=/a /b'],
		['a trailing comment', 'export X=/a #note'],
		['an escape', 'export X=/a\\ b'],
		['empty', 'export X='],
		['$SUFFIXED is not $SUFFIX', 'export X=/a$SUFFIXED'],
	])('only a shell can tell (%s): the variable is left out, never guessed', (_name, line) => {
		expect(parseApacheEnvvars(line).has('X')).toBe(false);
		// …and a value that was resolvable is dropped by a later one that is not
		expect(parseApacheEnvvars(`export X=/ok\n${line}`).has('X')).toBe(false);
	});

	test('expansion: a known ${NAME} is replaced, an unknown one is left as written', () => {
		const vars = new Map([['APACHE_LOG_DIR', '/var/log/apache2']]);
		expect(expandApacheVariables('${APACHE_LOG_DIR}/example.org_error.log', vars)).toBe(
			'/var/log/apache2/example.org_error.log',
		);
		expect(expandApacheVariables('${OTHER}/x.log', vars)).toBe('${OTHER}/x.log');
		expect(expandApacheVariables('/plain/x.log', vars)).toBe('/plain/x.log');
		expect(expandApacheVariables('${APACHE_LOG_DIR}/${APACHE_LOG_DIR}', vars)).toBe(
			'/var/log/apache2//var/log/apache2',
		);
	});

	test('`-S` lists the Defines that carry a value; a bare Define has none', () => {
		const parsed = parseApacheS(
			'ServerRoot: "/etc/apache2"\nDefine: DUMP_VHOSTS\nDefine: DUMP_RUN_CFG\nDefine: LOGDIR=/srv/logs\nDefine: EQ=a=b\nUser: name="www-data" id=33\n',
		);
		expect(Object.fromEntries(parsed.defines)).toEqual({ LOGDIR: '/srv/logs', EQ: 'a=b' });
		expect(parsed.user).toBe('www-data');
	});
});

describe("site.web_logs: 'elsewhere' — the site's own log directory and its rotation are not provisioned", () => {
	const home = (webLogs?: 'elsewhere'): HostDeclaration => {
		const base = v2OnlySiteDeclaration();
		return {
			...base,
			site: {
				...(base.site as NonNullable<HostDeclaration['site']>),
				...(webLogs === undefined ? {} : { web_logs: webLogs }),
			},
		};
	};
	const LOGS_DIR = (l = derive(home())) => l.site?.webLogsDir as string;

	test('the declaration: the one value, in the canonical text; any other value is refused by name', () => {
		expect(
			parseDeclaration(JSON.parse(canonicalDeclaration(home('elsewhere'))), '/etc/x.json')
				.declaration.site?.web_logs,
		).toBe('elsewhere');
		expect(canonicalDeclaration(home('elsewhere'))).toMatch(
			/"os_family": "debian",\n {4}"web_logs": "elsewhere"/,
		);
		expect(canonicalDeclaration(home())).not.toContain('web_logs');
		for (const bad of ['site_dir', 'none', true, '']) {
			const raw = JSON.parse(canonicalDeclaration(home()));
			raw.site.web_logs = bad;
			let paths: string[] = [];
			try {
				parseDeclaration(raw, '/etc/x.json');
			} catch (error) {
				if (!(error instanceof DeclarationError)) throw error;
				paths = error.issues.map((issue) => issue.path);
			}
			expect([bad, paths]).toEqual([bad, ['site.web_logs']]);
		}
	});

	test('the layout: absent = the site directory is provisioned (as every declaration written before says)', () => {
		expect([derive(home()).site?.webLogs, siteLogsProvisioned(derive(home()))]).toEqual([
			'site_dir',
			true,
		]);
		expect([
			derive(home('elsewhere')).site?.webLogs,
			siteLogsProvisioned(derive(home('elsewhere'))),
		]).toEqual(['elsewhere', false]);
	});

	/** A fresh Debian host, the declaration applied. */
	function applied(decl: HostDeclaration): FakeInitHost {
		const layout = derive(decl);
		const host = new FakeInitHost(layout, { os: 'debian', selinux: 'absent' });
		host.seedDir('/var/lib');
		const report = apply(plan(layout, host.state()), host);
		if (!report.ok) throw new Error(`apply failed: ${report.failure?.detail}`);
		return host;
	}

	test('absent: the directory and the rotation are made and recorded, as before', () => {
		const layout = derive(home());
		const host = applied(home());
		expect(host.lstat(LOGS_DIR())?.type).toBe('dir');
		expect(host.lstat(layout.logrotatePath)?.type).toBe('file');
		expect(
			parseRecord(host.body(recordPath(layout)))?.artifacts.map((entry) => entry.kind),
		).toContain('logrotate');
	});

	test("'elsewhere' on a fresh host: neither is made, nothing is recorded for it", () => {
		const layout = derive(home('elsewhere'));
		const host = applied(home('elsewhere'));
		expect(host.lstat(LOGS_DIR(layout))).toBeNull();
		expect(host.lstat(layout.logrotatePath)).toBeNull();
		expect(
			parseRecord(host.body(recordPath(layout)))?.artifacts.map((entry) => entry.kind) ?? [],
		).not.toContain('logrotate');
	});

	test("a host provisioned before, re-declared 'elsewhere': the rotation file of ours is RETIRED; a second apply changes nothing", () => {
		const before = derive(home());
		const host = applied(home());
		const after = derive(home('elsewhere'));
		const second = plan(after, host.state());
		const report = apply(second, host);
		expect(report.ok).toBe(true);
		expect(host.lstat(before.logrotatePath)).toBeNull();
		expect(
			parseRecord(host.body(recordPath(after)))?.artifacts.map((entry) => entry.kind) ?? [],
		).not.toContain('logrotate');
		expect(plan(after, host.state())).toEqual([]);
	});
});
