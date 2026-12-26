/**
 * init/public_probe.ts + init/final_screen.ts — THE END IS PROVED FROM OUTSIDE (clarity plan
 * §3.6): what one public address answered, in plain words with its fix, and the last screen built
 * from every one of them. The whole run is tests/init_run.test.ts; here every reading of an
 * answer, and the screen's own rules (an API not installed yet is not "wrong"; a certificate that
 * is not trusted is said once; silence is not asked eleven times).
 */
import { describe, expect, test } from 'bun:test';
import { secretShapedAssignment } from '../src/provision/cli';
import type { ExecResult, GrantsRequest, PublicProbeRequest } from '../src/provision/exec_contract';
import type { FinalScreenPorts } from '../src/provision/init/final_screen';
import {
	apisState,
	buildFinalScreen,
	finalScreenLines,
	finalScreenParts,
	probeAll,
	probeTarget,
} from '../src/provision/init/final_screen';
import type { ProbeContext } from '../src/provision/init/public_probe';
import { certificateRefused, judgeProbe, readProbe } from '../src/provision/init/public_probe';
import type { Vhost } from '../src/provision/init/types';
import { derive } from '../src/provision/layout';
import type { PublicUrl } from '../src/provision/public_urls';
import { publicApiUrls } from '../src/provision/public_urls';
import { jargonIn } from './fixtures/init_jargon';
import { unixDeclaration } from './fixtures/provision_declaration';

const WITH_SITE = {
	...unixDeclaration(),
	site: { domain: 'example.org', fpm: { flavor: 'debian' as const, version: '8.4' } },
};
const LAYOUT = derive(WITH_SITE);
const SITE = LAYOUT.site as NonNullable<typeof LAYOUT.site>;
const ORIGIN = `https://${SITE.domain}`;
const URLS = publicApiUrls(ORIGIN, { v2: SITE.v2ApiPath, v1: SITE.v1?.apiPath ?? null });
const byId = (id: string): PublicUrl => URLS.find((entry) => entry.id === id) as PublicUrl;
const CTX: ProbeContext = {
	webUnit: 'apache2',
	v2Unit: LAYOUT.v2.unit,
	v1Unit: 'php8.4-fpm',
	sentTo: '127.0.0.1:443',
	rerun: 'sh /x/install.sh demo',
};
const TYPES: Record<string, string> = {
	json: 'application/json',
	html: 'text/html; charset=utf-8',
	css: 'text/css',
	script: 'application/javascript',
	yaml: 'application/yaml',
};
const line = (status: number, type = '', redirect = ''): ExecResult => ({
	code: 0,
	stdout: `${status}\t${type}\t${redirect}`,
	stderr: '',
});
const good = (entry: PublicUrl): ExecResult => line(200, TYPES[entry.kind]);
const answered = (status: number, type = '', redirect = '') =>
	readProbe(line(status, type, redirect));

describe('readProbe', () => {
	test('status, content type (lower case) and redirect target; no status → how curl ended', () => {
		expect(readProbe(line(200, 'Text/HTML'))).toEqual({
			kind: 'answered',
			status: 200,
			contentType: 'text/html',
			redirect: '',
		});
		expect(readProbe({ code: 7, stdout: '000\t\t', stderr: '' })).toEqual({
			kind: 'no_answer',
			exit: 7,
		});
		expect(readProbe({ code: 0, stdout: '', stderr: '' })).toEqual({ kind: 'no_answer', exit: -1 });
		expect(certificateRefused(readProbe({ code: 60, stdout: '000\t\t', stderr: '' }))).toBe(true);
		expect(certificateRefused(readProbe({ code: 7, stdout: '000\t\t', stderr: '' }))).toBe(false);
		expect(certificateRefused(answered(200))).toBe(false);
	});
});

describe('judgeProbe: ok, or what is wrong AND what to do', () => {
	test('200 with the right kind of content is ok, for every kind', () => {
		for (const entry of URLS)
			expect(judgeProbe(entry, readProbe(good(entry)), CTX), entry.id).toEqual({
				ok: true,
				status: 'HTTP 200',
				problem: '',
				fix: '',
			});
	});

	test("200 with the website's page instead of the file: NOT ok (a status alone proves nothing)", () => {
		const verdict = judgeProbe(
			byId('v2.swagger.bundle'),
			answered(200, 'text/html; charset=utf-8'),
			CTX,
		);
		expect(verdict.ok).toBe(false);
		expect(verdict.problem).toBe(
			'the answer is text/html, not a script: the website, not API v2, answers this address',
		);
		expect(verdict.fix).toContain('sh /x/install.sh demo');
		expect(judgeProbe(byId('v2.health'), answered(200, ''), CTX).problem).toStartWith(
			'the answer is no content type, not JSON',
		);
	});

	test('404 on a file whose page answered: the page opens blank, push the API again', () => {
		const verdict = judgeProbe(
			byId('v2.swagger.css'),
			answered(404, 'application/json'),
			CTX,
			true,
		);
		expect(verdict).toMatchObject({
			ok: false,
			status: 'HTTP 404',
			problem: 'the page answers but this file it loads does not, so the page opens blank',
		});
		expect(verdict.fix).toContain(
			'push API v2 again from the work system (Maintenance, Publication hosts, Push API releases)',
		);
	});

	test('404 on a page (or on a file whose page did not answer either): the vhost does not route it; v1 says its own', () => {
		for (const verdict of [
			judgeProbe(byId('v2.health'), answered(404), CTX),
			judgeProbe(byId('v2.swagger.css'), answered(404), CTX, false),
		]) {
			expect(verdict.problem).toStartWith('the web server does not hand this address to API v2');
			expect(verdict.fix).toBe(
				"run init again so it restores the vhost's include line: sh /x/install.sh demo",
			);
		}
		expect(judgeProbe(byId('v1.docs'), answered(404), CTX).problem).toBe(
			'the web server finds no API v1 at this address',
		);
	});

	test('5xx: no running API (its own unit named), a database it cannot read, or an error of its own', () => {
		expect(judgeProbe(byId('v2.docs'), answered(502), CTX)).toMatchObject({
			problem: 'the web server reaches no running API v2',
			fix: `see why it is not running: systemctl status ${LAYOUT.v2.unit}`,
		});
		expect(judgeProbe(byId('v2.docs'), answered(503), CTX).fix).toContain(
			`systemctl status ${LAYOUT.v2.unit}`,
		);
		expect(judgeProbe(byId('v1.docs'), answered(504), CTX).fix).toBe(
			'see why it is not running: systemctl status php8.4-fpm',
		);
		expect(judgeProbe(byId('v1.docs'), answered(502), { ...CTX, v1Unit: null }).fix).toContain(
			'systemctl status apache2',
		);
		const health = judgeProbe(byId('v2.health'), answered(503, 'application/json'), CTX);
		expect(health.problem).toBe('API v2 runs but cannot read one of its databases');
		// C11 S3#1: never a typed password or printed statements init may not have made.
		expect(health.fix).toBe(
			`the line about the MariaDB account below says what MariaDB answered when init asked as that account; API v2's log names the database it cannot read: journalctl -u ${LAYOUT.v2.unit} -n 50`,
		);
		expect(health.fix).not.toContain('typed here');
		expect(health.fix).not.toContain('init printed');
		expect(judgeProbe(byId('v2.docs'), answered(500), CTX)).toMatchObject({
			status: 'HTTP 500',
			fix: `read its log: journalctl -u ${LAYOUT.v2.unit} -n 50`,
		});
	});

	test('a redirect is named with its target and never followed; a refusal; anything else', () => {
		const moved = judgeProbe(
			byId('v2.docs'),
			answered(301, 'text/html', 'https://www.example.org/x'),
			CTX,
		);
		expect(moved).toMatchObject({
			ok: false,
			status: 'HTTP 301',
			problem:
				'the web server redirects this address to https://www.example.org/x (the redirect was not followed)',
		});
		// A sign-in redirect's token never reaches the screen (the output guard would stop the run's output).
		const signIn = judgeProbe(
			byId('v2.docs'),
			answered(302, 'text/html', 'https://sso.example.org/login?token=abcdefghijklmnop#x'),
			CTX,
		);
		expect(signIn.problem).toBe(
			'the web server redirects this address to https://sso.example.org/login (its query left out) (the redirect was not followed)',
		);
		expect(secretShapedAssignment(signIn.problem)).toBeNull();
		expect(judgeProbe(byId('v2.docs'), answered(302, '', 'javascript:alert(1)'), CTX).problem).toBe(
			'the web server redirects this address (the redirect was not followed)',
		);
		expect(judgeProbe(byId('v2.docs'), answered(403), CTX).problem).toBe(
			'the web server refuses the request',
		);
		expect(judgeProbe(byId('v2.docs'), answered(401), CTX).fix).toContain(
			'an access rule of the vhost',
		);
		expect(judgeProbe(byId('v2.docs'), answered(418), CTX)).toMatchObject({
			ok: false,
			status: 'HTTP 418',
		});
	});

	test('no answer at all, by how the request ended', () => {
		const none = (exit: number) => judgeProbe(byId('v2.health'), { kind: 'no_answer', exit }, CTX);
		expect(none(127)).toMatchObject({
			status: 'not checked',
			problem: 'this server has no curl, so the address was not fetched',
		});
		expect(none(7)).toMatchObject({
			status: 'no answer',
			problem: "nothing answers at 127.0.0.1:443, where the site's vhost listens",
			fix: 'start the web server: systemctl start apache2',
		});
		expect(none(28).problem).toContain('did not answer in time');
		expect(none(124).problem).toContain('did not answer in time');
		expect(none(35).problem).toContain('did not complete a TLS connection');
		expect(none(56).problem).toBe('the request could not be sent (curl ended with exit 56)');
	});

	test('no verdict uses a word of the closed list', () => {
		const answers = [
			answered(200, 'text/plain'),
			answered(404),
			answered(502),
			answered(503),
			answered(500),
			answered(301, '', 'https://a.example/'),
			answered(403),
			answered(418),
		];
		for (const entry of URLS) {
			for (const answer of [
				...answers,
				...[127, 7, 28, 35, 56].map((exit) => ({ kind: 'no_answer' as const, exit })),
			]) {
				for (const pageOk of [true, false]) {
					const verdict = judgeProbe(entry, answer, CTX, pageOk);
					expect(
						jargonIn(`${verdict.problem} ${verdict.fix}`),
						`${entry.id} ${JSON.stringify(answer)}`,
					).toEqual([]);
					expect(verdict.problem.length > 0 && verdict.fix.length > 0, entry.id).toBe(true);
				}
			}
		}
	});
});

describe('probeTarget: where the site answers on this host', () => {
	const vhost = (over: Partial<Vhost>): Vhost =>
		({ addresses: ['*'], port: 443, ssl: true, ...over }) as Vhost;
	test('a wildcard (or IPv6-only, or missing) vhost answers on loopback; a vhost bound to an address answers there', () => {
		expect(probeTarget('example.org', vhost({}))).toEqual({
			scheme: 'https',
			domain: 'example.org',
			port: 443,
			address: '127.0.0.1',
			origin: 'https://example.org',
		});
		expect(probeTarget('example.org', null)).toMatchObject({
			scheme: 'https',
			port: 443,
			address: '127.0.0.1',
		});
		expect(probeTarget('example.org', vhost({ addresses: ['[::]', '0.0.0.0'] })).address).toBe(
			'127.0.0.1',
		);
		expect(
			probeTarget('example.org', vhost({ addresses: ['[2001:db8::1]', '192.0.2.7'] })).address,
		).toBe('192.0.2.7');
	});
	test('another port is in the origin; a vhost without TLS is http', () => {
		expect(probeTarget('example.org', vhost({ port: 8443 })).origin).toBe(
			'https://example.org:8443',
		);
		expect(probeTarget('example.org', vhost({ port: 80, ssl: false }))).toMatchObject({
			scheme: 'http',
			origin: 'http://example.org',
		});
		expect(probeTarget('example.org', vhost({ port: 8080, ssl: false })).origin).toBe(
			'http://example.org:8080',
		);
	});
});

describe('probeAll', () => {
	const TARGET = probeTarget(SITE.domain, null);

	test("every address is fetched once, at the site's name resolved to this host", () => {
		const requests: PublicProbeRequest[] = [];
		const outcome = probeAll(
			URLS,
			TARGET,
			(request) => {
				requests.push(request);
				return good(URLS.find((entry) => entry.path === request.path) as PublicUrl);
			},
			CTX,
		);
		expect(requests.map((request) => request.path)).toEqual(URLS.map((entry) => entry.path));
		expect(
			requests.every(
				(request) =>
					request.domain === SITE.domain &&
					request.address === '127.0.0.1' &&
					request.port === 443 &&
					request.scheme === 'https' &&
					!request.insecure,
			),
		).toBe(true);
		expect(outcome.rows.every((row) => row.verdict.ok)).toBe(true);
		expect(outcome.certificateUntrusted).toBe(false);
	});

	test('a certificate that is not trusted: asked once more without the check, said once, the routes still judged', () => {
		const requests: PublicProbeRequest[] = [];
		const outcome = probeAll(
			URLS,
			TARGET,
			(request) => {
				requests.push(request);
				return request.insecure
					? good(URLS.find((entry) => entry.path === request.path) as PublicUrl)
					: { code: 60, stdout: '000\t\t', stderr: 'curl: (60) SSL certificate problem' };
			},
			CTX,
		);
		expect(outcome.certificateUntrusted).toBe(true);
		expect(requests.length).toBe(URLS.length + 1); // the first address twice, every later one once
		expect(requests.slice(1).every((request) => request.insecure)).toBe(true);
		expect(outcome.rows.every((row) => row.verdict.ok)).toBe(true);
	});

	test('a connection nothing accepts (refused, no route, no curl) is asked ONCE: every later address takes that answer', () => {
		for (const exit of [7, 127]) {
			let sent = 0;
			const outcome = probeAll(
				URLS,
				TARGET,
				() => {
					sent += 1;
					return { code: exit, stdout: '000\t\t', stderr: '' };
				},
				CTX,
			);
			expect(sent, String(exit)).toBe(1);
			expect(outcome.rows).toHaveLength(URLS.length);
		}
	});

	test('MUTATION: a TIMEOUT is per address — one slow health answer never relabels the later addresses (review 2026-11-29)', () => {
		for (const exit of [28, 124]) {
			const requests: string[] = [];
			const outcome = probeAll(
				URLS,
				TARGET,
				(request) => {
					requests.push(request.path);
					return request.path === byId('v2.health').path
						? { code: exit, stdout: '000\t\t', stderr: '' }
						: good(URLS.find((entry) => entry.path === request.path) as PublicUrl);
				},
				CTX,
			);
			expect(requests, String(exit)).toEqual(URLS.map((entry) => entry.path));
			const wrong = outcome.rows.filter((row) => !row.verdict.ok).map((row) => row.entry.id);
			expect(wrong, String(exit)).toEqual(['v2.health']);
		}
	});

	test('a file is read as "its page opens blank" only when ITS page answered', () => {
		const outcome = probeAll(
			URLS,
			TARGET,
			(request) => {
				const entry = URLS.find((row) => row.path === request.path) as PublicUrl;
				if (entry.id === 'v2.scalar' || entry.loadedBy !== undefined)
					return line(404, 'application/json');
				return good(entry);
			},
			CTX,
		);
		const problem = (id: string) =>
			outcome.rows.find((row) => row.entry.id === id)?.verdict.problem ?? '';
		expect(problem('v2.swagger.css')).toContain('the page opens blank');
		expect(problem('v2.scalar.css')).toStartWith(
			'the web server does not hand this address to API v2',
		);
	});
});

describe('the last screen', () => {
	const ACCOUNT: GrantsRequest = {
		socket: '/run/mysqld/mysqld.sock',
		host: 'localhost',
		port: '3306',
		user: 'web_ro',
		password: 'correct-horse-battery',
	};
	const SELECT_ONLY: ExecResult = {
		code: 0,
		stdout:
			'GRANT USAGE ON *.* TO `web_ro`@`localhost`\nGRANT SELECT ON `web`.* TO `web_ro`@`localhost`\n',
		stderr: '',
	};
	/** `SHOW DATABASES` as that account: the database it reads is there. */
	const WEB_THERE: ExecResult = { code: 0, stdout: 'information_schema\nweb\n', stderr: '' };
	function ports(
		over: Partial<FinalScreenPorts> & { installed?: readonly string[] } = {},
	): FinalScreenPorts & { probed: string[] } {
		const probed: string[] = [];
		const installed = over.installed ?? [
			LAYOUT.state.apis.v2.current,
			LAYOUT.v1?.dirs.current ?? '',
		];
		return {
			probed,
			probe:
				over.probe ??
				((request) => (
					probed.push(request.path),
					good(URLS.find((entry) => entry.path === request.path) as PublicUrl)
				)),
			grants: over.grants ?? (() => SELECT_ONLY),
			databases: over.databases ?? (() => WEB_THERE),
			exists: over.exists ?? ((path) => installed.includes(path)),
		};
	}
	const input = {
		layout: LAYOUT,
		vhost: null,
		accounts: [{ request: ACCOUNT, databases: ['web'] }],
		pairing: 'paired' as const,
		pairName: 'demo',
		rerun: 'sh /x/install.sh demo',
	};

	// C6 (every OS): a run AFTER First use — releases installed, every address [ok] — still ended
	// "press First use". The next step is read from the host.
	test('everything answers: each address ok, the account read-only, paired — NOTHING is left on this host (never "press First use" again)', () => {
		const lines = finalScreenLines(buildFinalScreen(input, ports()));
		expect(lines[0]).toBe(
			`The public addresses of ${SITE.domain}, fetched through the web server of this host as a visitor's browser would (the site's name answered by 127.0.0.1, port 443; nothing left this machine):`,
		);
		for (const entry of URLS)
			expect(
				lines.some((row) => row.startsWith(`  [ok]      ${entry.url}  (${entry.what}: HTTP 200)`)),
				entry.id,
			).toBe(true);
		expect(lines).toContain(`  All ${URLS.length} fetched addresses answer as they should.`);
		expect(lines).toContain('the MariaDB account web_ro can only read (SELECT): as it should be');
		expect(lines.at(-2)).toBe("Pairing: this host is paired with the work system as 'demo'.");
		expect(lines.at(-1)).toBe(
			"Next step: none on this host. The work system has pushed the API releases (First use is done) and every address above answers. Publish from the work system; its panel (Maintenance, Publication hosts, 'demo') shows the state of this host from now on.",
		);
		expect(lines.some((row) => row.includes('[NOT OK]'))).toBe(false);
		// The parts (what run.ts prints) say the same.
		expect(finalScreenParts(input, ports()).at(-1)?.at(-1)).toStartWith('Next step: none on this host.');
	});

	// RDA-1687: with every address answering, the last line said "none on this host" under a WARNING.
	test('every address answers, and something above still wants the operator: the last line names it, never "none on this host"', () => {
		const excess: ExecResult = { code: 0, stdout: 'GRANT ALL PRIVILEGES ON *.* TO `web_ro`@`localhost`\n', stderr: '' };
		const cases: [string, Partial<Parameters<typeof finalScreenParts>[0]>, Parameters<typeof ports>[0], string][] = [
			['too many rights', {}, { grants: () => excess }, 'the rights of the MariaDB account web_ro'],
			['a database that is not there', {}, { databases: () => ({ code: 0, stdout: 'information_schema\n', stderr: '' }) }, 'the MariaDB database web'],
			['an account MariaDB refuses', {}, { grants: () => ({ code: 1, stdout: '', stderr: 'ERROR 1045 (28000): Access denied' }) }, 'the MariaDB account web_ro, which was not checked'],
			['a door that throws', {}, { grants: () => { throw new Error('exec: no such socket'); } }, 'the MariaDB account web_ro, which was not checked'],
			['a configuration file not read', { unchecked: [{ path: '/x/v2.env', why: 'it is not ours' }] }, {}, 'the MariaDB account in /x/v2.env, which was not checked'],
			['a restart still owed', { restartOwed: ['Dédalo runs without the group'] }, {}, 'the restart of Dédalo'],
			[
				'a certificate nobody trusts',
				{},
				{ probe: (request) => (request.insecure ? good(URLS.find((entry) => entry.path === request.path) as PublicUrl) : { code: 60, stdout: '000\t\t', stderr: '' }) },
				"the site's certificate",
			],
		];
		for (const [what, over, doors, named] of cases) {
			for (const pairing of ['paired', { recordedAt: '2026-10-08T12:00:00.000Z' }] as const) {
				const last = finalScreenParts({ ...input, ...over, pairing }, ports(doors)).at(-1)?.at(-1) ?? '';
				expect(last, what).toStartWith(`Next step: settle what this screen says above about ${named}, then run init again to see it settled: sh /x/install.sh demo`);
				expect(jargonIn(last), what).toEqual([]);
			}
			// Another step is next: what is open comes before it.
			const first = finalScreenParts({ ...input, ...over }, ports({ ...doors, installed: [] })).at(-1)?.at(-1) ?? '';
			if (what !== 'a certificate nobody trusts') expect(first, what).toEndWith(`Before that, settle what this screen says above about ${named}.`); // nothing is fetched yet
			expect(first, what).toContain('press First use');
		}
	});

	test('the next step follows what is on the host: nothing pushed, one API missing, an address that does not answer', () => {
		const next = (over: Parameters<typeof ports>[0]) =>
			finalScreenLines(buildFinalScreen(input, ports(over))).at(-1) as string;
		// No release pushed yet (a first install's end): First use.
		expect(next({ installed: [] })).toBe(
			"Next step: in the work system, open Maintenance, Publication hosts, find 'demo' and press First use. It pushes the API releases and the media rules to this host and checks it.",
		);
		// v2 pushed, v1 not: the push, naming what is missing.
		expect(next({ installed: [LAYOUT.state.apis.v2.current] })).toBe(
			"Next step: in the work system, open Maintenance, Publication hosts, find 'demo' and press Push API releases: API v1 has no release on this host yet.",
		);
		// Installed, one address wrong: fix it, then the literal re-run command.
		expect(next({ probe: () => ({ code: 0, stdout: '404\ttext/html\t', stderr: '' }) })).toBe(
			'Next step: fix what is marked NOT OK above (each line says what to do), then run init again to see it fetched: sh /x/install.sh demo',
		);
		expect(apisState({ target: null, installed: { v2: true, v1: null }, probed: { rows: [], certificateUntrusted: false } }).state).toBe('unknown');
	});

	test('the APIs are not installed yet (no release pushed): said exactly so, First use pushes them — NOT fetched, nothing "not ok"', () => {
		const p = ports({ installed: [] });
		const lines = finalScreenLines(buildFinalScreen(input, p));
		expect(p.probed).toEqual([]);
		expect(lines).toContain(
			'  API v2 is not installed on this host yet: the work system has pushed no release of it. That is how a first install ends, and nothing is wrong.',
		);
		expect(lines).toContain(
			"  First use, in the work system's panel, pushes it. These addresses answer after that (run init again then to see them fetched):",
		);
		expect(lines).toContain(`      ${byId('v2.health').url}  (API v2, its health answer)`);
		expect(lines.some((row) => row.includes('API v1 is not installed on this host yet'))).toBe(
			true,
		);
		expect(lines.some((row) => /NOT OK|fetched addresses/.test(row))).toBe(false);
	});

	test('v2 installed, v1 not yet: v2 fetched, v1 listed', () => {
		const p = ports({ installed: [LAYOUT.state.apis.v2.current] });
		const lines = finalScreenLines(buildFinalScreen(input, p));
		expect(p.probed).toEqual(URLS.filter((entry) => entry.api === 'v2').map((entry) => entry.path));
		expect(lines).toContain('  All 10 fetched addresses answer as they should.');
		expect(lines.some((row) => row.includes('API v1 is not installed on this host yet'))).toBe(
			true,
		);
	});

	test('a v2-only host lists and fetches no v1 address at all', () => {
		const { v1: _v1, php_bin: _php, ...rest } = unixDeclaration();
		const v2Only = derive({ ...rest, site: { domain: SITE.domain, os_family: 'debian' } });
		const requests: string[] = [];
		const lines = finalScreenLines(
			buildFinalScreen(
				{ ...input, layout: v2Only },
				{
					probe: (request) => (requests.push(request.path), line(200, 'text/html')),
					grants: () => SELECT_ONLY,
					databases: () => WEB_THERE,
					exists: () => true,
				},
			),
		);
		expect(requests.length).toBe(10);
		expect(lines.join('\n')).not.toContain('API v1');
	});

	test('a file that answers 404 is named with what is wrong and what to do; the count says how many', () => {
		const lines = finalScreenLines(
			buildFinalScreen(
				input,
				ports({
					probe: (request) =>
						request.path.endsWith('.js')
							? line(404, 'application/json')
							: good(URLS.find((entry) => entry.path === request.path) as PublicUrl),
				}),
			),
		);
		const at = lines.indexOf(
			`  [NOT OK]  ${byId('v2.swagger.bundle').url}  (Swagger UI, its script: HTTP 404)`,
		);
		expect(at).toBeGreaterThan(0);
		expect(lines[at + 1]).toBe(
			'            what is wrong: the page answers but this file it loads does not, so the page opens blank',
		);
		expect(lines[at + 2]).toStartWith(
			'            what to do: the API v2 release on this server lacks its documentation files',
		);
		expect(lines).toContain(
			`  3 of ${URLS.length} fetched addresses do not answer as they should: each says above what to do.`,
		);
	});

	test('an untrusted certificate is a NOTE above the addresses', () => {
		const lines = finalScreenLines(
			buildFinalScreen(
				input,
				ports({
					probe: (request) =>
						request.insecure
							? good(URLS.find((entry) => entry.path === request.path) as PublicUrl)
							: { code: 60, stdout: '000\t\t', stderr: '' },
				}),
			),
		);
		expect(lines[1]).toStartWith(
			'  NOTE: the certificate the web server presents for this site is not trusted',
		);
		expect(lines).toContain(`  All ${URLS.length} fetched addresses answer as they should.`);
	});

	test('not paired: the two ways it is said, each with the next step', () => {
		const last = (pairing: 'package' | 'not_paired') =>
			finalScreenLines(buildFinalScreen({ ...input, pairing, accounts: [] }, ports())).slice(-2);
		expect(last('not_paired')).toEqual([
			'Pairing: this host is not paired with a work system yet: the pairing command is above.',
			"Next step: pair it, then in the work system open Maintenance, Publication hosts, find 'demo' and press First use.",
		]);
		expect(last('package')[0]).toBe(
			'Pairing: this host is not paired with a work system yet: the work host pairs with the sealed package this run wrote (its steps are above).',
		);
	});

	test('an instance without a site has nothing public to fetch: the account and the pairing only', () => {
		const noSite = { ...LAYOUT, site: null } as typeof LAYOUT;
		const p = ports();
		const lines = finalScreenLines(buildFinalScreen({ ...input, layout: noSite }, p));
		expect(p.probed).toEqual([]);
		expect(lines[0]).toBe('the MariaDB account web_ro can only read (SELECT): as it should be');
		expect(lines).toHaveLength(3);
	});

	test('MUTATION: each part is built on its own — a probe door that throws loses only the addresses, never the grants WARNING or the next step', () => {
		const excess: ExecResult = {
			code: 0,
			stdout: 'GRANT SELECT, INSERT ON `web`.* TO `web_ro`@`localhost`\n',
			stderr: '',
		};
		const parts = finalScreenParts(
			input,
			ports({
				probe: () => {
					throw new Error('exec: a path outside the grammar\nat stack');
				},
				grants: () => excess,
			}),
		);
		expect(parts[0]).toEqual(['the public addresses were not fetched: exec: a path outside the grammar']);
		expect(parts[1]?.[0]).toStartWith('WARNING: the MariaDB account web_ro can do more than read.');
		expect(parts.at(-1)?.at(-1)).toStartWith('Next step: in the work system, open Maintenance, Publication hosts');
		// …and a grants door that throws loses only that account's verdict (a note), the addresses stay.
		const grantsThrow = finalScreenParts(
			input,
			ports({
				grants: () => {
					throw new Error('exec: no such socket');
				},
			}),
		);
		expect(grantsThrow[0]).toContain(`  All ${URLS.length} fetched addresses answer as they should.`);
		expect(grantsThrow[1]?.[0]).toStartWith('the MariaDB account web_ro was not checked: init could not ask MariaDB (exec: no such socket)');
		// The parts, joined, are exactly the one-piece screen when nothing throws.
		expect(finalScreenParts(input, ports()).flat()).toEqual(finalScreenLines(buildFinalScreen(input, ports())));
	});

	// C6 (Ubuntu 24.04 F1+F3, Debian 13 F1): the database named at init did not exist. The screen
	// warned about the account's one GRANT and printed a REVOKE of it; the missing database was never said.
	test('a named database that does not exist yet is said as that, with its CREATE DATABASE — never as a grant to revoke', () => {
		const asked: string[] = [];
		const screen = finalScreenParts(
			{ ...input, accounts: [{ request: ACCOUNT, databases: ['web_museo'] }] },
			ports({
				// as the batch client writes init's own grant: the backslash doubled
				grants: () => ({
					code: 0,
					stdout:
						'GRANT USAGE ON *.* TO `web_ro`@`localhost`\nGRANT SELECT ON `web\\\\_museo`.* TO `web_ro`@`localhost`\n',
					stderr: '',
				}),
				databases: (request) => {
					asked.push(request.user);
					return { code: 0, stdout: 'information_schema\n', stderr: '' };
				},
			}),
		)[1] as string[];
		expect(asked).toEqual(['web_ro']);
		expect(screen[0]).toBe('the MariaDB account web_ro can only read (SELECT): as it should be');
		expect(screen[1]).toStartWith('WARNING: the MariaDB database web_museo does not exist yet.');
		expect(screen).toContain('    CREATE DATABASE IF NOT EXISTS `web_museo` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;');
		expect(screen.join('\n')).not.toContain('REVOKE');
		for (const row of screen) expect(jargonIn(row), row).toEqual([]);
	});

	test('an account MariaDB refuses is asked ONCE: one note, no second question about its databases', () => {
		let asked = 0;
		const part = finalScreenParts(
			input,
			ports({
				grants: () => ({ code: 1, stdout: '', stderr: 'ERROR 1045 (28000): Access denied' }),
				databases: () => {
					asked += 1;
					return WEB_THERE;
				},
			}),
		)[1] as string[];
		expect(asked).toBe(0);
		expect(part[0]).toContain('was not checked');
		expect(part.some((row) => row.startsWith('WARNING'))).toBe(false);
	});

	test('a named database the account has no SELECT on: the CREATE DATABASE and the GRANT at its host part', () => {
		const part = finalScreenParts(
			{ ...input, accounts: [{ request: ACCOUNT, databases: ['web', 'web_shop'] }] },
			ports(),
		)[1] as string[];
		expect(part[1]).toStartWith('WARNING: the MariaDB account web_ro cannot read the database web_shop');
		expect(part).toContain("    GRANT SELECT ON `web\\_shop`.* TO 'web_ro'@'localhost';");
	});

	test('no line of any screen uses a word of the closed list', () => {
		const screens = [
			buildFinalScreen(input, ports()),
			buildFinalScreen(input, ports({ installed: [] })),
			buildFinalScreen(
				{ ...input, pairing: 'package' },
				ports({
					probe: () => line(404),
					grants: () => ({
						code: 0,
						stdout: 'GRANT ALL PRIVILEGES ON *.* TO `web_ro`@`%` WITH GRANT OPTION\n',
						stderr: '',
					}),
				}),
			),
			buildFinalScreen(
				{ ...input, pairing: 'not_paired' },
				ports({
					probe: () => ({ code: 60, stdout: '000\t\t', stderr: '' }),
					grants: () => ({ code: 127, stdout: '', stderr: '' }),
				}),
			),
		];
		for (const screen of screens)
			for (const row of finalScreenLines(screen)) expect(jargonIn(row), row).toEqual([]);
	});
});
