/**
 * THE TWO EXEC DOORS OF INIT'S LAST SCREEN (clarity plan P4; spec §9.3) — publicProbe and
 * mariadbShowGrants: exact argv through the injected spawner, every value judged before
 * anything spawns or is written, and the password in ONE place only: a 0600 file inside a 0700
 * directory the door makes and removes.
 *
 * Seams: SyncSpawner + ExecProbe (src/exec.ts), a scratch option-file base. The real `mariadb`
 * client is never started; the fake spawner reads the option file while it exists, exactly when
 * the client would.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ExecProbe, ExecResult, SyncSpawner, SyncSpawnOptions } from '../src/exec';
import { initExec, MARIADB_OPTION_PREFIX, PROVISION_PATH } from '../src/exec';
import type { GrantsRequest, PublicProbeRequest } from '../src/provision/exec_contract';
import {
	MARIADB_CLIENT_CANDIDATES,
	MARIADB_DOOR_GRAMMARS,
	MARIADB_GRANTS_TIMEOUT_MS,
	MARIADB_OPTION_FILE,
	PUBLIC_PROBE_TIMEOUT_MS,
} from '../src/provision/exec_contract';
import { VALUE_GRAMMARS } from '../src/provision/init/api_config';

const OK: ExecResult = { code: 0, stdout: '', stderr: '' };
const PASSWORD = 'correct-horse#battery"x';

function recording(answer: (argv: readonly string[]) => ExecResult = () => OK) {
	const calls: { argv: readonly string[]; options: SyncSpawnOptions }[] = [];
	const spawner: SyncSpawner = {
		run(argv, options) {
			calls.push({ argv, options });
			return answer(argv);
		},
	};
	return { spawner, calls };
}

const FILE = { type: 'file' as const, uid: 0, mode: 0o755 };
const probeOf = (present: readonly string[]): ExecProbe => ({
	lstat: (path) => (present.includes(path) ? FILE : null),
	realpath: () => null,
});

/* ── publicProbe ─────────────────────────────────────────────────────────────────── */

const REQUEST: PublicProbeRequest = {
	scheme: 'https',
	domain: 'example.org',
	port: 443,
	address: '127.0.0.1',
	path: '/dedalo/publication/server_api/v2/health',
	insecure: false,
};

describe('publicProbe: one request through the web server of this host', () => {
	test('the exact argv: no curlrc, no proxy, no redirect followed, the name resolved to this host, short timeouts', () => {
		const { spawner, calls } = recording();
		initExec(spawner).publicProbe(REQUEST);
		expect(calls.map((call) => call.argv)).toEqual([
			[
				'/usr/bin/curl',
				'-q',
				'--silent',
				'--show-error',
				'--output',
				'/dev/null',
				'--write-out',
				'%{http_code}\\t%{content_type}\\t%{redirect_url}',
				'--connect-timeout',
				'3',
				'--max-time',
				'8',
				'--max-redirs',
				'0',
				'--proto',
				'=https',
				'--noproxy',
				'*',
				'--resolve',
				'example.org:443:127.0.0.1',
				'--',
				'https://example.org/dedalo/publication/server_api/v2/health',
			],
		]);
		expect(calls[0]?.options).toEqual({
			env: { PATH: PROVISION_PATH, LC_ALL: 'C' },
			timeoutMs: PUBLIC_PROBE_TIMEOUT_MS,
		});
	});

	test('it can never follow a redirect: no --location in any shape of the request', () => {
		for (const request of [
			REQUEST,
			{ ...REQUEST, insecure: true },
			{ ...REQUEST, scheme: 'http' as const, port: 8080 },
		]) {
			const { spawner, calls } = recording();
			initExec(spawner).publicProbe(request);
			const argv = calls[0]?.argv ?? [];
			expect(argv.some((arg) => /^(-L|--location)/.test(arg))).toBe(false);
			expect(argv[argv.indexOf('--max-redirs') + 1]).toBe('0');
			expect(argv[1]).toBe('-q'); // -q is only honoured as the first argument
		}
	});

	test('a non-standard port is in the URL and in --resolve; --insecure only when asked; http keeps to http', () => {
		const { spawner, calls } = recording();
		const x = initExec(spawner);
		x.publicProbe({ ...REQUEST, port: 8443, address: '192.0.2.10', insecure: true });
		x.publicProbe({ ...REQUEST, scheme: 'http', port: 80 });
		const [first, second] = calls.map((call) => call.argv);
		expect(first).toContain('example.org:8443:192.0.2.10');
		expect(first).toContain('--insecure');
		expect(first?.at(-1)).toBe('https://example.org:8443/dedalo/publication/server_api/v2/health');
		expect(second).not.toContain('--insecure');
		expect(second?.at(-1)).toBe('http://example.org/dedalo/publication/server_api/v2/health');
		expect(second?.[second.indexOf('--proto') + 1]).toBe('=http');
	});

	test('every value is judged before anything spawns', () => {
		const { spawner, calls } = recording();
		const x = initExec(spawner);
		const refused: [Partial<Record<keyof PublicProbeRequest, unknown>>, RegExp][] = [
			[{ domain: 'example.org/evil' }, /not a site domain/],
			[{ domain: 'EXAMPLE.org' }, /not a site domain/],
			[{ domain: '127.0.0.1' }, /not a site domain/],
			[{ domain: 'example.org --location' }, /not a site domain/],
			[{ scheme: 'file' }, /not https or http/],
			[{ port: 0 }, /not 1-65535/],
			[{ port: 70000 }, /not 1-65535/],
			[{ port: 443.5 }, /not 1-65535/],
			[{ address: 'evil.example' }, /not an IPv4 address/],
			[{ address: '300.1.1.1' }, /not an IPv4 address/],
			[{ address: '::1' }, /not an IPv4 address/],
			[{ path: 'no-slash' }, /not a path the probe may ask for/],
			[{ path: '/a/../etc/passwd' }, /not a path the probe may ask for/],
			[{ path: '/a?b=c' }, /not a path the probe may ask for/],
			[{ path: '/a b' }, /not a path the probe may ask for/],
			[{ path: '/a@evil.example/' }, /not a path the probe may ask for/],
			[{ path: `/${'a'.repeat(600)}` }, /not a path the probe may ask for/],
			[{ insecure: 'yes' }, /checks the certificate or it does not/],
		];
		for (const [over, message] of refused) {
			expect(
				() => x.publicProbe({ ...REQUEST, ...over } as PublicProbeRequest),
				JSON.stringify(over),
			).toThrow(message);
		}
		expect(calls).toEqual([]);
	});
});

/* ── mariadbShowGrants ───────────────────────────────────────────────────────────── */

const GRANTS: GrantsRequest = {
	socket: '/run/mysqld/mysqld.sock',
	host: 'localhost',
	port: '3306',
	user: 'web_ro',
	password: PASSWORD,
};

/** A scratch base, the client "installed", and a spawner that reads the option file while the client would. */
function grantsWorld(present: readonly string[] = ['/usr/bin/mariadb']) {
	const base = mkdtempSync(join(tmpdir(), 'dd_grants_base.'));
	const seen: { file: string; text: string; fileMode: number; dirMode: number }[] = [];
	const { spawner, calls } = recording((argv) => {
		const file = (argv[1] ?? '').replace('--defaults-file=', '');
		seen.push({
			file,
			text: readFileSync(file, 'utf8'),
			fileMode: statSync(file).mode & 0o7777,
			dirMode: statSync(dirname(file)).mode & 0o7777,
		});
		return { code: 0, stdout: 'GRANT USAGE ON *.* TO `web_ro`@`localhost`\n', stderr: '' };
	});
	return {
		base,
		seen,
		calls,
		exec: initExec(spawner, probeOf(present), base),
		done: () => rmSync(base, { recursive: true, force: true }),
	};
}

describe('mariadbShowGrants: what the account may do, asked as that account', () => {
	test('the exact argv; the password is in the option file ONLY — never argv, never the environment', () => {
		const w = grantsWorld();
		try {
			const result = w.exec.mariadbShowGrants(GRANTS);
			expect(result.code).toBe(0);
			expect(w.calls).toHaveLength(1);
			const { argv, options } = w.calls[0] as (typeof w.calls)[number];
			expect(argv).toEqual([
				'/usr/bin/mariadb',
				`--defaults-file=${w.seen[0]?.file}`,
				'--batch',
				'--skip-column-names',
				'--connect-timeout=5',
				'--execute=SHOW GRANTS',
			]);
			expect(options).toEqual({
				env: { PATH: PROVISION_PATH, LC_ALL: 'C' },
				timeoutMs: MARIADB_GRANTS_TIMEOUT_MS,
			});
			expect(JSON.stringify([argv, options])).not.toContain(PASSWORD);
			expect(options.input).toBeUndefined();
			// The file: [client] only, the password single-quoted (a `#` or `"` in it reads back as typed).
			expect(w.seen[0]?.text).toBe(
				`[client]\nuser=web_ro\npassword='${PASSWORD}'\nsocket=/run/mysqld/mysqld.sock\nprotocol=socket\n`,
			);
		} finally {
			w.done();
		}
	});

	test("the option file is 0600 in a 0700 directory of the door's own, and BOTH are gone when it returns", () => {
		const w = grantsWorld();
		try {
			w.exec.mariadbShowGrants(GRANTS);
			expect(w.seen[0]?.fileMode).toBe(0o600);
			expect(w.seen[0]?.dirMode).toBe(0o700);
			expect(dirname(w.seen[0]?.file ?? '')).toStartWith(join(w.base, MARIADB_OPTION_PREFIX));
			expect(w.seen[0]?.file.endsWith(`/${MARIADB_OPTION_FILE}`)).toBe(true);
			expect(existsSync(w.seen[0]?.file ?? '')).toBe(false);
			expect(readdirSync(w.base)).toEqual([]);
		} finally {
			w.done();
		}
	});

	test('gone too when the client throws', () => {
		const base = mkdtempSync(join(tmpdir(), 'dd_grants_base.'));
		try {
			const spawner: SyncSpawner = {
				run() {
					throw new Error('spawn failed');
				},
			};
			expect(() =>
				initExec(spawner, probeOf(['/usr/bin/mariadb']), base).mariadbShowGrants(GRANTS),
			).toThrow('spawn failed');
			expect(readdirSync(base)).toEqual([]);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test('over the network: host, port and protocol=tcp; no socket line', () => {
		const w = grantsWorld();
		try {
			w.exec.mariadbShowGrants({ ...GRANTS, socket: null, host: '127.0.0.1', port: '3307' });
			expect(w.seen[0]?.text).toBe(
				`[client]\nuser=web_ro\npassword='${PASSWORD}'\nhost=127.0.0.1\nport=3307\nprotocol=tcp\n`,
			);
		} finally {
			w.done();
		}
	});

	test('the client is the first of the closed candidates that exists; none → 127, nothing written, nothing spawned', () => {
		expect([...MARIADB_CLIENT_CANDIDATES]).toEqual(['/usr/bin/mariadb', '/usr/bin/mysql']);
		const old = grantsWorld(['/usr/bin/mysql']);
		const none = grantsWorld([]);
		try {
			old.exec.mariadbShowGrants(GRANTS);
			expect(old.calls[0]?.argv[0]).toBe('/usr/bin/mysql');
			expect(none.exec.mariadbShowGrants(GRANTS)).toEqual({
				code: 127,
				stdout: '',
				stderr: 'no MariaDB client',
			});
			expect(none.calls).toEqual([]);
			expect(readdirSync(none.base)).toEqual([]);
		} finally {
			old.done();
			none.done();
		}
	});

	test('every value is judged before anything is written or spawned; a refusal never quotes the value', () => {
		const w = grantsWorld();
		try {
			const refused: Partial<GrantsRequest>[] = [
				{ user: "web'ro" },
				{ user: 'web ro' },
				{ user: 'web\nro' },
				{ password: "it's-a-secret" },
				{ password: 'back\\slash-secret' },
				{ password: 'new\nline-secret' },
				{ password: 'dollar$secret1' },
				{ password: 'short' },
				{ socket: 'relative/sock' },
				{ socket: '/run/../etc/sock' },
				{ socket: '/run/mysqld/my sock' },
				{ socket: null, host: 'bad host' },
				{ socket: null, host: 'h\n[client]' },
				{ socket: null, port: '33o6' },
			];
			for (const over of refused) {
				let message = '';
				try {
					w.exec.mariadbShowGrants({ ...GRANTS, ...over });
				} catch (error) {
					message = (error as Error).message;
				}
				expect(message, JSON.stringify(over)).toStartWith('exec: ');
				for (const value of Object.values(over))
					if (typeof value === 'string') expect(message).not.toContain(value);
			}
			expect(w.calls).toEqual([]);
			expect(readdirSync(w.base)).toEqual([]);
		} finally {
			w.done();
		}
	});

	test("the door's grammars ARE api_config.ts VALUE_GRAMMARS's (restated only because exec.ts may not import it)", () => {
		for (const key of Object.keys(
			MARIADB_DOOR_GRAMMARS,
		) as (keyof typeof MARIADB_DOOR_GRAMMARS)[]) {
			expect(MARIADB_DOOR_GRAMMARS[key].source, key).toBe(VALUE_GRAMMARS[key].source);
			expect(MARIADB_DOOR_GRAMMARS[key].flags, key).toBe(VALUE_GRAMMARS[key].flags);
		}
	});
});
