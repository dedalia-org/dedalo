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
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { absentScratchPath } from '../../../test/helpers/scratch_dir';
import type { ExecProbe, ExecResult, SignalPort, SyncSpawner, SyncSpawnOptions } from '../src/exec';
import { initExec, MARIADB_OPTION_PREFIX, PROVISION_PATH } from '../src/exec';
import type { GrantsRequest, PublicProbeRequest } from '../src/provision/exec_contract';
import {
	MARIADB_CLIENT_CANDIDATES,
	MARIADB_DATABASES_STATEMENT,
	MARIADB_DOOR_GRAMMARS,
	MARIADB_GRANTS_STATEMENT,
	MARIADB_GRANTS_TIMEOUT_MS,
	MARIADB_OPTION_FILE,
	MARIADB_OPTION_STALE_MS,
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

/* ── a stop never leaves the password file (review 2026-11-29) ─────────────────────── */

type Stop = 'SIGINT' | 'SIGTERM';

/** A signal port a gate drives: the listeners, the re-raises, the deferred tasks. */
function fakeSignals(others: Partial<Record<Stop, number>> = {}) {
	const listeners: Record<Stop, ((signal: Stop) => void)[]> = { SIGINT: [], SIGTERM: [] };
	const raised: Stop[] = [];
	const later: (() => void)[] = [];
	const port: SignalPort = {
		on: (signal, listener) => listeners[signal].push(listener),
		removeListener: (signal, listener) => {
			listeners[signal] = listeners[signal].filter((row) => row !== listener);
		},
		listenerCount: (signal) => listeners[signal].length + (others[signal] ?? 0),
		raise: (signal) => void raised.push(signal),
		later: (task) => void later.push(task),
	};
	const deliver = (signal: Stop) => {
		for (const listener of [...listeners[signal]]) listener(signal);
	};
	return { port, listeners, raised, later, deliver };
}

describe('mariadbShowDatabases / mariadbAdminDatabases: which databases are there (C6 F1)', () => {
	test('as the account: the same door, the same option file, the one other statement', () => {
		const w = grantsWorld();
		try {
			w.exec.mariadbShowDatabases(GRANTS);
			const { argv, options } = w.calls[0] as (typeof w.calls)[number];
			expect(argv).toEqual([
				'/usr/bin/mariadb',
				`--defaults-file=${w.seen[0]?.file}`,
				'--batch',
				'--skip-column-names',
				'--connect-timeout=5',
				'--execute=SHOW DATABASES',
			]);
			expect(JSON.stringify([argv, options])).not.toContain(PASSWORD);
			expect(w.seen[0]?.text).toBe(
				`[client]\nuser=web_ro\npassword='${PASSWORD}'\nsocket=/run/mysqld/mysqld.sock\nprotocol=socket\n`,
			);
			expect(w.seen[0]?.fileMode).toBe(0o600);
			expect(readdirSync(w.base)).toEqual([]);
		} finally {
			w.done();
		}
	});

	test('as the administrator: the local socket and NOTHING else — no account, no password, the same fixed statement', () => {
		const w = grantsWorld();
		try {
			w.exec.mariadbAdminDatabases('/run/mysqld/mysqld.sock');
			expect(w.calls[0]?.argv.at(-1)).toBe('--execute=SHOW DATABASES');
			expect(w.calls[0]?.argv[1]).toBe(`--defaults-file=${w.seen[0]?.file}`);
			expect(w.seen[0]?.text).toBe('[client]\nsocket=/run/mysqld/mysqld.sock\nprotocol=socket\n');
			expect(w.seen[0]?.fileMode).toBe(0o600);
			expect(w.seen[0]?.dirMode).toBe(0o700);
			expect(readdirSync(w.base)).toEqual([]);
		} finally {
			w.done();
		}
	});

	test('a socket outside its grammar is refused before anything is written or spawned; no client → 127', () => {
		const w = grantsWorld();
		const none = grantsWorld([]);
		try {
			for (const socket of ['relative/sock', '/run/../etc/sock', '/run/my sock', "/run/x'\nuser=root"]) {
				expect(() => w.exec.mariadbAdminDatabases(socket), socket).toThrow();
			}
			expect(w.calls).toEqual([]);
			expect(readdirSync(w.base)).toEqual([]);
			expect(none.exec.mariadbAdminDatabases('/run/mysqld/mysqld.sock').code).toBe(127);
			expect(none.exec.mariadbShowDatabases(GRANTS).code).toBe(127);
			expect(none.calls).toEqual([]);
		} finally {
			w.done();
			none.done();
		}
	});

	test('the door sends exactly two statements, both fixed and read-only', () => {
		expect([MARIADB_GRANTS_STATEMENT, MARIADB_DATABASES_STATEMENT]).toEqual(['SHOW GRANTS', 'SHOW DATABASES']);
	});
});

describe('mariadbShowGrants: a stop (Ctrl-C, systemctl stop, kill) never leaves the password file', () => {
	function stopWorld(onSpawn: (file: string) => void, others: Partial<Record<Stop, number>> = {}) {
		const base = mkdtempSync(join(tmpdir(), 'dd_grants_stop.'));
		const signals = fakeSignals(others);
		const { spawner } = recording((argv) => {
			onSpawn((argv[1] ?? '').replace('--defaults-file=', ''));
			return OK;
		});
		return {
			base,
			signals,
			exec: initExec(spawner, probeOf(['/usr/bin/mariadb']), base, { signals: signals.port }),
			done: () => rmSync(base, { recursive: true, force: true }),
		};
	}

	test('MUTATION: while the client runs, SIGINT and SIGTERM are caught; a stop removes the file FIRST, then stops the process as the signal would', () => {
		for (const signal of ['SIGINT', 'SIGTERM'] as const) {
			let during = null as { listening: number[]; gone: boolean } | null;
			const w = stopWorld((file) => {
				const listening = [w.signals.listeners.SIGINT.length, w.signals.listeners.SIGTERM.length];
				w.signals.deliver(signal);
				during = { listening, gone: !existsSync(file) && !existsSync(dirname(file)) };
			});
			try {
				w.exec.mariadbShowGrants(GRANTS);
				expect(during, signal).toEqual({ listening: [1, 1], gone: true });
				expect(w.signals.raised, signal).toEqual([signal]);
				expect(w.signals.listeners, signal).toEqual({ SIGINT: [], SIGTERM: [] });
				expect(readdirSync(w.base)).toEqual([]);
			} finally {
				w.done();
			}
		}
	});

	test('MUTATION: the listeners come off only AFTER the current turn (a signal caught during the child is delivered, never swallowed)', () => {
		const w = stopWorld(() => {});
		try {
			w.exec.mariadbShowGrants(GRANTS);
			expect(readdirSync(w.base)).toEqual([]);
			expect([w.signals.listeners.SIGINT.length, w.signals.listeners.SIGTERM.length]).toEqual([1, 1]);
			// The signal libuv caught while the client ran is delivered now: it still stops the process.
			w.signals.deliver('SIGTERM');
			expect(w.signals.raised).toEqual(['SIGTERM']);
			for (const task of w.signals.later) task();
			expect(w.signals.listeners).toEqual({ SIGINT: [], SIGTERM: [] });
		} finally {
			w.done();
		}
	});

	test('a question that owns SIGINT (a terminal prompt) keeps its say: the file goes, nothing is re-raised over it', () => {
		const w = stopWorld(() => w.signals.deliver('SIGINT'), { SIGINT: 1 });
		try {
			w.exec.mariadbShowGrants(GRANTS);
			expect(w.signals.raised).toEqual([]);
			expect(readdirSync(w.base)).toEqual([]);
		} finally {
			w.done();
		}
	});
});

describe('…and a REAL process, stopped while the client runs (no seam: Bun\'s own signal delivery)', () => {
	const SCRIPT = `
import { initExec } from ${JSON.stringify(join(import.meta.dir, '..', 'src', 'exec.ts'))};
const [base, signal] = process.argv.slice(2);
const spawner = { run: () => { const p = Bun.spawnSync(['sh', '-c', 'kill -' + signal + ' ' + process.pid + '; sleep 0.3']); return { code: p.exitCode ?? -1, stdout: '', stderr: '' }; } };
const probe = { lstat: (path) => (path === '/usr/bin/mariadb' ? {} : null), realpath: (path) => path };
initExec(spawner, probe, base).mariadbShowGrants({ socket: '/run/mysqld/mysqld.sock', host: 'localhost', port: '3306', user: 'web_ro', password: 'correct-horse-battery' });
await new Promise((resolve) => setTimeout(resolve, 500));
console.log('still running');
`;

	test('MUTATION: SIGTERM and SIGINT still stop the process (143, 130) — and the option directory is gone', () => {
		const scratch = mkdtempSync(join(tmpdir(), 'dd_grants_real.'));
		try {
			const script = join(scratch, 'stop.ts');
			writeFileSync(script, SCRIPT);
			for (const [signal, code] of [
				['TERM', 143],
				['INT', 130],
			] as const) {
				const base = mkdtempSync(join(scratch, 'base.'));
				const run = Bun.spawnSync([process.execPath, script, base, signal], { stdout: 'pipe', stderr: 'pipe' });
				expect(run.stdout.toString(), signal).not.toContain('still running');
				expect(run.exitCode ?? 128 + (run.signalCode === 'SIGTERM' ? 15 : 2), signal).toBe(code);
				expect(readdirSync(base), signal).toEqual([]);
			}
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});
});

describe('sweepMariadbOptionDirs: what a killed run left (SIGKILL, a power cut) goes at the next init', () => {
	const OLD = (Date.now() - MARIADB_OPTION_STALE_MS - 60_000) / 1000;

	function leftovers() {
		const base = mkdtempSync(join(tmpdir(), 'dd_grants_sweep.'));
		const elsewhere = mkdtempSync(join(tmpdir(), 'dd_grants_elsewhere.'));
		const dir = (name: string, old: boolean) => {
			const path = join(base, name);
			mkdirSync(path, { mode: 0o700 });
			writeFileSync(join(path, MARIADB_OPTION_FILE), `[client]\npassword='${PASSWORD}'\n`, { mode: 0o600 });
			if (old) utimesSync(path, OLD, OLD);
			return path;
		};
		const stale = dir(`${MARIADB_OPTION_PREFIX}aB3dE9`, true);
		const fresh = dir(`${MARIADB_OPTION_PREFIX}Zz0000`, false); // another instance's check, right now
		const otherName = dir('dedalo_mariadb_grants.x', true);
		const linked = join(base, `${MARIADB_OPTION_PREFIX}Lnk000`);
		writeFileSync(join(elsewhere, 'keep'), 'x');
		symlinkSync(elsewhere, linked);
		const file = join(base, `${MARIADB_OPTION_PREFIX}File00`);
		writeFileSync(file, 'x');
		utimesSync(file, OLD, OLD);
		return {
			base,
			stale,
			fresh,
			otherName,
			linked,
			file,
			elsewhere,
			done: () => {
				rmSync(base, { recursive: true, force: true });
				rmSync(elsewhere, { recursive: true, force: true });
			},
		};
	}

	test('MUTATION: only an old, real directory of its own name and owner is removed — never a link (nor what it points at), a file, a fresh one, another name', () => {
		const l = leftovers();
		try {
			const exec = initExec(recording().spawner, probeOf([]), l.base);
			expect(exec.sweepMariadbOptionDirs()).toEqual([l.stale]);
			expect(existsSync(l.stale)).toBe(false);
			for (const kept of [l.fresh, l.otherName, l.linked, l.file]) expect(lstatSync(kept), kept).toBeDefined();
			expect(readFileSync(join(l.elsewhere, 'keep'), 'utf8')).toBe('x');
			// A directory of another account is never this init's.
			const other = leftovers();
			try {
				const foreign = initExec(recording().spawner, probeOf([]), other.base, { owner: (process.getuid?.() ?? 0) + 1 });
				expect(foreign.sweepMariadbOptionDirs()).toEqual([]);
				expect(existsSync(other.stale)).toBe(true);
			} finally {
				other.done();
			}
		} finally {
			l.done();
		}
	});

	test('a base that does not exist: nothing to sweep', () => {
		expect(initExec(recording().spawner, probeOf([]), absentScratchPath('dd_no_such_base')).sweepMariadbOptionDirs()).toEqual([]);
	});
});
