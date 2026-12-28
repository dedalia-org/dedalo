/**
 * RCZ-049 gate (owner ruling 2026-12-16) — v2 may listen on a UNIX SOCKET (UNIX_SOCKET), the
 * publication host's per-instance socket the web server proxies to, so no loopback port exists.
 *
 * What must hold, each asserted below:
 *   - the key parses (absolute path, within sun_path), and the two contradictory deployments are
 *     refused at boot: `standalone` (a socket is reachable only through a local proxy) and
 *     TRUST_PROXY=false (a unix peer has no address, so every caller would share ONE bucket);
 *   - the bound socket is 0660 (with its directory, the access control) and answers over `unix`;
 *   - over the socket the peer address is null, so the caller's identity comes ONLY from the
 *     forwarded header the local proxy appends, counted from the right; with no header every caller
 *     is the one `anonymous` bucket — never a value the client chose (fail-closed);
 *   - a stale socket (its server died) is replaced; a live one, or anything that is not a socket,
 *     is refused and left untouched.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { environmentSchema, UNIX_SOCKET_PATH_MAX } from '../src/config';
import { clearStaleSocket, describeTarget, idleTimeoutSeconds, listenTarget, startServer } from '../src/listen';
import { isLocalHealthProbe } from '../src/security/auth';
import { captureSocketIp, clientIp } from '../src/security/client-ip';
import { drain, shutdownGraceMs } from '../src/shutdown';

const dirs: string[] = [];
function scratchDir(): string {
	// Short: a unix socket path must fit sun_path (104 bytes on macOS, 108 on Linux).
	const dir = mkdtempSync(join(tmpdir(), 'v2s-'));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const issues = (env: Record<string, string>) => {
	const parsed = environmentSchema.safeParse(env);
	return parsed.success
		? []
		: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
};

describe('UNIX_SOCKET configuration', () => {
	test('an absolute socket path parses and wins over HOST/PORT', () => {
		const parsed = environmentSchema.parse({
			UNIX_SOCKET: '/run/dedalo_publication_v2/x/live/v2.sock',
		});
		expect((parsed as { UNIX_SOCKET?: string }).UNIX_SOCKET).toBe(
			'/run/dedalo_publication_v2/x/live/v2.sock',
		);
		expect(listenTarget(parsed)).toEqual({
			kind: 'unix',
			path: '/run/dedalo_publication_v2/x/live/v2.sock',
		});
		expect(listenTarget(environmentSchema.parse({}))).toEqual({
			kind: 'tcp',
			hostname: '127.0.0.1',
			port: 3100,
		});
	});

	test('a relative or over-long path is refused', () => {
		expect(issues({ UNIX_SOCKET: 'run/v2.sock' }).join('\n')).toContain('UNIX_SOCKET');
		// The portable sun_path bound (macOS: 104 bytes with the NUL), pinned at its edge.
		expect(UNIX_SOCKET_PATH_MAX).toBe(103);
		expect(issues({ UNIX_SOCKET: `/${'a'.repeat(UNIX_SOCKET_PATH_MAX - 1)}` })).toEqual([]);
		expect(issues({ UNIX_SOCKET: `/${'a'.repeat(UNIX_SOCKET_PATH_MAX)}` }).join('\n')).toContain(
			'UNIX_SOCKET',
		);
	});

	test('standalone on a socket is refused: nothing but a local proxy can reach it', () => {
		expect(
			issues({ UNIX_SOCKET: '/run/v2.sock', DEPLOYMENT_MODE: 'standalone' }).join('\n'),
		).toContain('UNIX_SOCKET');
	});

	test('TRUST_PROXY=false on a socket is refused: the forwarded header is the only identity there', () => {
		expect(issues({ UNIX_SOCKET: '/run/v2.sock', TRUST_PROXY: 'false' }).join('\n')).toContain(
			'TRUST_PROXY',
		);
		expect(issues({ UNIX_SOCKET: '/run/v2.sock' })).toEqual([]);
	});
});

describe('the unix listener', () => {
	test('binds 0660, answers over the socket, and the identity is the proxy-appended hop', async () => {
		const path = join(scratchDir(), 'v2.sock');
		const seen: string[] = [];
		const peers: unknown[] = [];
		const server = await startServer(
			{ kind: 'unix', path },
			{
				idleTimeout: 10,
				// The production serve boundary (index.ts): capture the transport's peer address FIRST,
				// through the same function, then read the identity — so a unix peer that ever reported
				// an address (or a capture that fell back to one) would bucket on it and turn this red.
				fetch(req, srv) {
					peers.push(srv.requestIP(req));
					captureSocketIp(req, srv);
					seen.push(clientIp(req, true, 1));
					return new Response('ok');
				},
			},
		);
		try {
			expect(lstatSync(path).isSocket()).toBe(true);
			expect(lstatSync(path).mode & 0o777).toBe(0o660);
			const forwarded = await fetch('http://localhost/health', {
				unix: path,
				headers: { 'x-forwarded-for': 'forged-by-client, 203.0.113.7' },
			});
			expect(await forwarded.text()).toBe('ok');
			await fetch('http://localhost/health', { unix: path });
			// Over the socket the transport has NO peer address…
			expect(peers).toEqual([null, null]);
			// …so the rightmost (proxy-written) entry is the identity; no header → the one anonymous
			// bucket, never client text and never an address the capture made up.
			expect(seen).toEqual(['203.0.113.7', 'anonymous']);
		} finally {
			server.stop(true);
		}
	});

	test('a stale socket is replaced', async () => {
		const path = join(scratchDir(), 'v2.sock');
		// A socket file nobody listens on: what a killed server leaves behind.
		const dead = Bun.spawnSync([
			process.execPath,
			'-e',
			`Bun.serve({ unix: ${JSON.stringify(path)}, fetch: () => new Response('') }); process.kill(process.pid, 'SIGKILL');`,
		]);
		expect(dead.exitCode).not.toBe(0);
		expect(lstatSync(path).isSocket()).toBe(true);
		const server = await startServer(
			{ kind: 'unix', path },
			{ idleTimeout: 10, fetch: () => new Response('fresh') },
		);
		try {
			expect(await (await fetch('http://localhost/', { unix: path })).text()).toBe('fresh');
		} finally {
			server.stop(true);
		}
	});

	test('a live socket and a non-socket are refused and left in place', async () => {
		const dir = scratchDir();
		const live = join(dir, 'live.sock');
		const first = Bun.serve({ unix: live, fetch: () => new Response('first') });
		try {
			await expect(clearStaleSocket(live)).rejects.toThrow('another process listens');
			expect(await (await fetch('http://localhost/', { unix: live })).text()).toBe('first');
		} finally {
			first.stop(true);
		}
		const file = join(dir, 'file.sock');
		writeFileSync(file, 'not a socket');
		await expect(clearStaleSocket(file)).rejects.toThrow('not a socket');
		expect(lstatSync(file).isFile()).toBe(true);
		await clearStaleSocket(join(dir, 'absent.sock'));
	});

	// Root connects through any mode, so EACCES needs an unprivileged runner: skipped OUT LOUD as root.
	test.if(process.getuid?.() !== 0)(
		'a socket the probe cannot reach (EACCES; skipped as root, which connects through any mode) is refused naming the code, never unlinked: only ECONNREFUSED is stale',
		async () => {
			const live = join(scratchDir(), 'locked.sock');
			const first = Bun.serve({ unix: live, fetch: () => new Response('first') });
			try {
				chmodSync(live, 0o000);
				await expect(clearStaleSocket(live)).rejects.toThrow(/EACCES/);
				// Still there and still the live server's: the second start did not take its path.
				expect(lstatSync(live).isSocket()).toBe(true);
				chmodSync(live, 0o660);
				expect(await (await fetch('http://localhost/', { unix: live })).text()).toBe('first');
			} finally {
				first.stop(true);
			}
		},
	);
});

describe('the listen target in a log line, and the TCP path', () => {
	test('describeTarget names a socket as unix:<path> and TCP as its URL', () => {
		expect(describeTarget({ kind: 'unix', path: '/run/v2/live/v2.sock' })).toBe(
			'unix:/run/v2/live/v2.sock',
		);
		expect(describeTarget({ kind: 'tcp', hostname: '127.0.0.1', port: 3100 })).toBe(
			'http://127.0.0.1:3100',
		);
	});

	test('a TCP target binds HOST:PORT and touches no socket file', async () => {
		const server = await startServer(
			{ kind: 'tcp', hostname: '127.0.0.1', port: 0 },
			{ idleTimeout: 10, fetch: () => new Response('tcp') },
		);
		try {
			expect(await (await fetch(`http://127.0.0.1:${server.port}/`)).text()).toBe('tcp');
		} finally {
			server.stop(true);
		}
	});
});

describe('the unix listener refuses, never half-starts', () => {
	test('a path whose lstat fails other than ENOENT (a file as its directory) is refused with that error', async () => {
		const file = join(scratchDir(), 'plain');
		writeFileSync(file, 'x');
		await expect(clearStaleSocket(join(file, 'v2.sock'))).rejects.toThrow(/ENOTDIR/);
	});

	test('the mode cannot be set: the server is STOPPED (nothing serves the socket) and the error is rethrown', async () => {
		const path = join(scratchDir(), 'v2.sock');
		const failingMode = (): void => {
			throw new Error('chmod refused');
		};
		await expect(
			startServer({ kind: 'unix', path }, { idleTimeout: 10, fetch: () => new Response('half') }, failingMode),
		).rejects.toThrow('chmod refused');
		// Stopped: nothing answers on the path (Bun removes the socket on stop, or it is a dead one).
		await expect(fetch('http://localhost/', { unix: path })).rejects.toThrow();
	});
});

describe('the REAL process on UNIX_SOCKET (src/index.ts, review r4 #0): the wiring, not the parts', () => {
	// Booted as the unit boots it: env UNIX_SOCKET, DEPLOYMENT_MODE=apache, no HOST, and NO trust
	// settings — the config's own defaults decide who the caller is. PORT is set to a port just
	// found free (not the 3100 default, which a developer's own server may hold) so "nothing
	// listens on the configured TCP port" is measurable: UNIX_SOCKET must win over it.
	// HERMETIC (review r5 #3): Bun auto-loads `.env` from its cwd, which would let a developer's
	// v2/.env (HOST, PORT, TRUST_PROXY…) decide the outcome. The child runs with its cwd in the
	// scratch dir and `--env-file` naming an EMPTY file (which turns the auto-load off), the entry
	// point by absolute path. The second leg plants a hostile .env in that cwd and must stay green.
	const INDEX = new URL('../src/index.ts', import.meta.url).pathname;

	function freePort(): number {
		const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
		const port = probe.port as number;
		probe.stop(true);
		return port;
	}

	async function tcpAnswers(port: number): Promise<boolean> {
		try {
			const socket = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data() {} } });
			socket.end();
			return true;
		} catch {
			return false;
		}
	}

	const HOSTILE_ENV = 'HOST=0.0.0.0\nPORT=1\nTRUSTED_PROXY_HOPS=2\nUNIX_SOCKET=/nowhere/v2.sock\n';
	for (const planted of [false, true]) {
		test(`binds the socket 0660 and no TCP port; /health answers over unix; distinct forwarded callers are distinct buckets${planted ? ' — a hostile .env in its cwd changes nothing' : ''}`, async () => {
			const dir = scratchDir();
			const path = join(dir, 'v2.sock');
			const port = freePort();
			const empty = join(dir, 'empty.env');
			writeFileSync(empty, '');
			if (planted) writeFileSync(join(dir, '.env'), HOSTILE_ENV);
			const child = Bun.spawn([process.execPath, `--env-file=${empty}`, INDEX], {
				cwd: dir,
				env: {
					PATH: process.env.PATH ?? '/usr/bin:/bin',
					HOME: process.env.HOME ?? '/',
					NODE_ENV: 'test',
					UNIX_SOCKET: path,
					DEPLOYMENT_MODE: 'apache',
					PORT: String(port),
					RATE_LIMIT_RPM: '1',
					// No MariaDB in this hermetic suite: a socket that is not there fails the probe fast.
					DB_SOCKET: join(dir, 'no-mariadb.sock'),
				},
				stdout: 'ignore',
				stderr: 'pipe',
			});
			const base = 'http://localhost/publication/server_api/v2';
			const health = (forwarded?: string) =>
				fetch(`${base}/health`, {
					unix: path,
					headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
				});
			try {
				const deadline = Date.now() + 20_000;
				// existsSync, not Bun.file().exists(): the latter answers false for a socket.
				while (!existsSync(path) || !lstatSync(path).isSocket()) {
					if (child.exitCode !== null || Date.now() > deadline) {
						const stderr = await new Response(child.stderr as ReadableStream).text();
						throw new Error(
							`v2 did not bind ${path} (exit ${child.exitCode}): ${stderr.slice(0, 2000)}`,
						);
					}
					await Bun.sleep(50);
				}
				// bind() and chmod() are two steps of the child: the path can be seen between them.
				while ((lstatSync(path).mode & 0o777) !== 0o660 && Date.now() < deadline) {
					await Bun.sleep(10);
				}
				expect(lstatSync(path).mode & 0o777).toBe(0o660);
				expect(await tcpAnswers(port)).toBe(false);

				// v2's own health answer, over the socket (503 = no MariaDB here; still v2's diagnosis).
				const first = await health('203.0.113.1');
				expect([200, 503]).toContain(first.status);
				const body = (await first.json()) as {
					status: string;
					databases: Record<string, string>;
					version: string;
				};
				expect(Object.keys(body.databases)).toEqual(['dedalo_web']);
				expect(typeof body.version).toBe('string');

				// RATE_LIMIT_RPM=1: each forwarded caller has ONE request. Another rightmost entry is
				// another bucket; the same one again is limited. With the defaults (apache: TRUST_PROXY on,
				// one hop) the identity is the proxy-appended hop, the transport having none.
				expect((await health('203.0.113.2')).status).not.toBe(429);
				expect((await health('forged, 203.0.113.1')).status).toBe(429);
			} finally {
				child.kill();
				await child.exited;
			}
		}, 30_000);
	}

	// G3-R9-publication#4-1: the agent's probe carries no key, so API_KEYS refused every install and rollback.
	test('with API_KEYS set, the keyless probe on the socket gets the status alone; a proxied /health and every data route still need a key', async () => {
		const dir = scratchDir();
		const path = join(dir, 'v2.sock');
		const empty = join(dir, 'empty.env');
		writeFileSync(empty, '');
		const child = Bun.spawn([process.execPath, `--env-file=${empty}`, INDEX], {
			cwd: dir,
			env: {
				PATH: process.env.PATH ?? '/usr/bin:/bin',
				HOME: process.env.HOME ?? '/',
				NODE_ENV: 'test',
				UNIX_SOCKET: path,
				DEPLOYMENT_MODE: 'apache',
				API_KEYS: 'fixture-key',
				DB_SOCKET: join(dir, 'no-mariadb.sock'),
			},
			stdout: 'ignore',
			stderr: 'ignore',
		});
		const get = (route: string, headers: Record<string, string> = {}) =>
			fetch(`http://localhost/publication/server_api/v2${route}`, { unix: path, headers });
		try {
			const deadline = Date.now() + 20_000;
			while (!existsSync(path)) {
				if (child.exitCode !== null || Date.now() > deadline) throw new Error(`v2 did not bind ${path}`);
				await Bun.sleep(50);
			}
			// The agent's exact request (host_agent releases/install.ts waitHealthy): no header at all.
			const probe = await get('/health');
			expect(probe.status).toBe(503); // no MariaDB here: v2's own verdict, not the 401 of a missing key
			expect(await probe.json()).toEqual({ status: 'error' });
			// Through a proxy it is a public caller, and no other route is exempt.
			expect((await get('/health', { 'x-forwarded-for': '203.0.113.1' })).status).toBe(401);
			expect((await get('/databases')).status).toBe(401);
			expect((await get('/health', { 'x-api-key': 'wrong' })).status).toBe(401);
			const keyed = (await (await get('/health', { 'x-api-key': 'fixture-key' })).json()) as object;
			expect(Object.keys(keyed)).toContain('databases');
		} finally {
			child.kill();
			await child.exited;
		}
	}, 30_000);

	test('the exemption exists only on a unix socket with keys set', () => {
		const probe = new Request('http://localhost/health');
		expect(isLocalHealthProbe(probe, '/health', ['k'], '/run/x/v2.sock')).toBe(true);
		expect(isLocalHealthProbe(probe, '/health', ['k'], undefined)).toBe(false);
		expect(isLocalHealthProbe(probe, '/health', [], '/run/x/v2.sock')).toBe(false);
		expect(isLocalHealthProbe(probe, '/databases', ['k'], '/run/x/v2.sock')).toBe(false);
		for (const header of ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'via'])
			expect([header, isLocalHealthProbe(new Request('http://localhost/health', { headers: { [header]: 'x' } }), '/health', ['k'], '/run/x/v2.sock')]).toEqual([header, false]);
	});
});

// RDA-458: Bun closes a connection silent for 10 s by default — the default request deadline.
describe('idleTimeout outlasts the request deadline', () => {
	test('derived from REQUEST_TIMEOUT_MS; none without a deadline or past what Bun counts', () => {
		expect(idleTimeoutSeconds(10_000)).toBe(15);
		expect(idleTimeoutSeconds(30_500)).toBe(36);
		expect(idleTimeoutSeconds(250_000)).toBe(255);
		expect(idleTimeoutSeconds(251_000)).toBe(0);
		expect(idleTimeoutSeconds(0)).toBe(0);
	});
});

/** A database host that accepts the connection and never says a word: a firewall drop, a hung server. */
function silentDatabase(): { port: number; stop(): void } {
	const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
	return { port: server.port, stop: () => server.stop(true) };
}

// RDA-526: the process used to exit on SIGTERM without waiting, and the client got an empty reply.
describe('SIGTERM', () => {
	test('a request in flight is answered before the process exits 0', async () => {
		const database = silentDatabase();
		const path = join(scratchDir(), 'v2.sock');
		const child = Bun.spawn([process.execPath, 'run', 'src/index.ts'], {
			cwd: join(import.meta.dir, '..'),
			env: {
				PATH: process.env.PATH ?? '',
				UNIX_SOCKET: path,
				DB_NAMES: 'zz_silent',
				DB_USER: 'zz_reader',
				DB_PASSWORD: 'zz_test_only',
				DB_HOST: '127.0.0.1',
				DB_PORT: String(database.port),
				REQUEST_TIMEOUT_MS: '1500',
			},
			stdout: 'ignore',
			stderr: 'ignore',
		});
		try {
			for (let i = 0; i < 100 && !existsSync(path); i++) await Bun.sleep(50);
			const answer = fetch('http://localhost/zz_silent/tables', { unix: path });
			await Bun.sleep(300);
			child.kill('SIGTERM');
			expect((await answer).status).toBe(504);
			expect(await child.exited).toBe(0);
		} finally {
			child.kill('SIGKILL');
			database.stop();
		}
	}, 20_000);

	test('a request that never ends is cut at the grace period, not waited for', async () => {
		const stops: unknown[] = [];
		const server = {
			stop: (force?: boolean) => {
				stops.push(force);
				return force ? Promise.resolve() : new Promise<void>(() => {});
			},
		};
		expect(await drain(server, 20)).toBe(false);
		expect(stops).toEqual([undefined, true]);
		expect(shutdownGraceMs(10_000)).toBeGreaterThan(10_000);
		expect(shutdownGraceMs(0)).toBeGreaterThan(0);
	});
});
