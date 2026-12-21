/**
 * WHO MAY SPEAK X-Forwarded-For — the transport's own declaration (register P2-1).
 *
 * The client address (login throttle, audit rows) is read from a header anything can
 * write, so it is believed only from a peer DECLARED to be the reverse proxy — and the
 * declaration must be one the engine checks (src/core/edge/proxy_trust.ts):
 *
 *  - TCP, `TRUSTED_PROXY_TRANSPORT=tcp`: only a connection whose PEER address is in
 *    `TRUSTED_PROXY_ADDRESSES`. A real dev listener (port 0, loopback) answers the address
 *    the engine resolved: a forged header from an undeclared peer is IGNORED (the peer's
 *    own address answers) — red on the pre-fix code, where `tcp` believed every peer —
 *    and believed from a declared one. `tcp` with no address, or a malformed one, refuses.
 *  - THE UNIX SOCKET: a real socket bound by the engine's own binder is mode 0660 (was
 *    0666: every local account could connect and forge); the configured group is
 *    applied; the reach measurement says "others" can open a world-writable socket only
 *    under a fully world-searchable directory chain; the owner's header is believed.
 *
 * Hermetic: scratch sockets under the OS temp dir, a loopback port the kernel picks; no DB.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	assertSocketGroupUsable,
	assertTcpProxyDeclared,
	isDeclaredProxyPeer,
	malformedProxyAddresses,
	ProxyDeclarationRefusal,
	resolveGroupId,
	restrictUnixSocket,
	socketGroupProblem,
	socketReachableByOthers,
	tcpProxyDeclarationProblem,
	UNIX_SOCKET_MODE,
} from '../../src/core/edge/proxy_trust.ts';
import {
	bindDevListener,
	bindSocketListener,
	clientIpFromRequest,
	type ListenerServe,
} from '../../src/server.ts';

const FORGED = '203.0.113.77';

/** A listener that answers the client address the engine resolved — nothing else. */
const echoClientIp: ListenerServe = (request, context) =>
	new Response(clientIpFromRequest(request, context));

/** Run `work` with env keys set, then put back exactly what was there. */
async function withEnv<R>(values: Record<string, string>, work: () => Promise<R>): Promise<R> {
	const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
	Object.assign(process.env, values);
	try {
		return await work();
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

let scratch = '';
beforeAll(() => {
	// short: a unix socket path is capped near 104 bytes on macOS
	scratch = mkdtempSync(join(tmpdir(), 'dpt_'));
});
afterAll(() => {
	if (scratch !== '') rmSync(scratch, { recursive: true, force: true });
});

describe('TCP: X-Forwarded-For only from a DECLARED proxy peer', () => {
	async function resolvedOverTcp(addresses: string): Promise<string> {
		return withEnv(
			{ TRUSTED_PROXY_TRANSPORT: 'tcp', TRUSTED_PROXY_ADDRESSES: addresses },
			async () => {
				const server = bindDevListener(
					{ hostname: '127.0.0.1', port: 0, url: '', networkReachable: false, tls: null },
					null,
					echoClientIp,
				);
				try {
					const response = await fetch(`http://127.0.0.1:${server.port}/`, {
						headers: { 'X-Forwarded-For': FORGED },
					});
					return await response.text();
				} finally {
					server.stop(true);
				}
			},
		);
	}

	test('a forged header from an UNDECLARED peer is ignored: the peer address answers', async () => {
		const resolved = await resolvedOverTcp('10.9.9.9');
		expect(resolved).not.toBe(FORGED);
		expect(['127.0.0.1', '::ffff:127.0.0.1']).toContain(resolved);
	});

	test('from a DECLARED peer the header is believed (address and CIDR forms)', async () => {
		expect(await resolvedOverTcp('127.0.0.1')).toBe(FORGED);
		expect(await resolvedOverTcp('10.0.0.0/8, 127.0.0.0/8')).toBe(FORGED);
	});

	test('the peer judge: mapped IPv6, CIDR, no address, garbage', () => {
		expect(isDeclaredProxyPeer('::ffff:127.0.0.1', ['127.0.0.1'])).toBe(true);
		expect(isDeclaredProxyPeer('10.1.2.3', ['10.0.0.0/8'])).toBe(true);
		expect(isDeclaredProxyPeer('11.1.2.3', ['10.0.0.0/8'])).toBe(false);
		expect(isDeclaredProxyPeer('::1', ['::1'])).toBe(true);
		expect(isDeclaredProxyPeer('::1', ['127.0.0.1'])).toBe(false);
		expect(isDeclaredProxyPeer(null, ['127.0.0.1'])).toBe(false);
		expect(isDeclaredProxyPeer('not-an-ip', ['127.0.0.1'])).toBe(false);
		expect(isDeclaredProxyPeer('127.0.0.1', [])).toBe(false);
		// an entry spelled the way a dual-stack listener reports the peer is its IPv4
		expect(isDeclaredProxyPeer('::ffff:127.0.0.1', ['::ffff:127.0.0.1'])).toBe(true);
		expect(isDeclaredProxyPeer('127.0.0.1', ['::ffff:127.0.0.1'])).toBe(true);
	});

	test('`tcp` with no declared proxy, or a malformed entry, refuses the boot', () => {
		expect(tcpProxyDeclarationProblem('tcp', [])).toContain('TRUSTED_PROXY_ADDRESSES');
		expect(tcpProxyDeclarationProblem('tcp', ['127.0.0.1', 'proxy.local'])).toContain(
			'proxy.local',
		);
		expect(tcpProxyDeclarationProblem('tcp', ['127.0.0.1', '10.0.0.0/8'])).toBeNull();
		expect(tcpProxyDeclarationProblem('socket', [])).toBeNull();
		expect(tcpProxyDeclarationProblem('none', [])).toBeNull();
		expect(malformedProxyAddresses(['10.0.0.0/33', '::1'])).toEqual(['10.0.0.0/33']);
		// the boot door: only when a TCP listener is actually bound
		expect(() => assertTcpProxyDeclared(false, 'tcp')).not.toThrow();
		expect(() =>
			withEnvSync({ TRUSTED_PROXY_ADDRESSES: '' }, () => assertTcpProxyDeclared(true, 'tcp')),
		).toThrow(ProxyDeclarationRefusal);
	});
});

function withEnvSync<R>(values: Record<string, string>, work: () => R): R {
	const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
	Object.assign(process.env, values);
	try {
		return work();
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

describe('the unix socket: owner + group, measured', () => {
	test("the engine's binder leaves the socket 0660 (was 0666) and believes its owner's header", async () => {
		const dir = join(scratch, 'run');
		mkdirSync(dir, { mode: 0o750 });
		const socketPath = join(dir, 's.sock');
		const server = await withEnv(
			{ TRUSTED_PROXY_TRANSPORT: 'socket', SERVER_UNIX_SOCKET_GROUP: '' },
			() => bindSocketListener(socketPath, echoClientIp),
		);
		try {
			expect(statSync(socketPath).mode & 0o777).toBe(UNIX_SOCKET_MODE);
			const resolved = await withEnv({ TRUSTED_PROXY_TRANSPORT: 'socket' }, async () => {
				const response = await fetch('http://localhost/', {
					unix: socketPath,
					headers: { 'X-Forwarded-For': FORGED },
				});
				return response.text();
			});
			expect(resolved).toBe(FORGED);
		} finally {
			server.stop(true);
		}
	});

	test('a socket MEASURED reachable by others: its header is not believed, and the boot says why', async () => {
		// The fail-closed half of the binder (was untested — reverting `socketHeaderTrusted`
		// to `true`, or dropping it from the trust expression, stayed green). The measurement
		// is planted: a real socket cannot be made reachable here without loosening the tree.
		const dir = join(scratch, 'reach');
		mkdirSync(dir, { mode: 0o750 });
		const socketPath = join(dir, 'r.sock');
		const warnings: string[] = [];
		const warn = console.warn;
		console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
		let server: Awaited<ReturnType<typeof bindSocketListener>> | undefined;
		try {
			server = await withEnv(
				{ TRUSTED_PROXY_TRANSPORT: 'socket', SERVER_UNIX_SOCKET_GROUP: '' },
				() =>
					bindSocketListener(socketPath, echoClientIp, () => ({
						private: false,
						problems: ['planted: reachable by any local account'],
					})),
			);
		} finally {
			console.warn = warn;
		}
		try {
			const resolved = await withEnv({ TRUSTED_PROXY_TRANSPORT: 'socket' }, async () => {
				const response = await fetch('http://localhost/', {
					unix: socketPath,
					headers: { 'X-Forwarded-For': FORGED },
				});
				return response.text();
			});
			expect(resolved).not.toBe(FORGED);
			expect(warnings.join('\n')).toContain('planted: reachable by any local account');
		} finally {
			server?.stop(true);
		}
	});

	test('the configured group is applied — a group of this account the socket was NOT created with', async () => {
		const dir = join(scratch, 'grp');
		mkdirSync(dir, { mode: 0o750 });
		const socketPath = join(dir, 'g.sock');
		const server = Bun.serve({ unix: socketPath, fetch: () => new Response('') });
		try {
			const created = statSync(socketPath).gid;
			// A gid the chown must MOVE the file to: the creation group already matches itself.
			const other = (process.getgroups?.() ?? []).find((gid) => gid !== created);
			if (other === undefined) {
				throw new Error(
					'this account belongs to one group only — the group grant cannot be proven here; run where the account has a second group (CI image and dev machines do)',
				);
			}
			const access = await restrictUnixSocket(socketPath, String(other));
			expect(access.problems).toEqual([]);
			expect(access.private).toBe(true);
			expect(statSync(socketPath).gid).toBe(other);
			expect(
				(await restrictUnixSocket(socketPath, 'zz_no_such_group_p21')).problems.join(' '),
			).toContain('names no group');
		} finally {
			server.stop(true);
		}
	});

	test('reach: a world-writable socket is reachable only through a world-searchable chain', () => {
		const modes: Record<string, number> = {
			'/': 0o755,
			'/run': 0o755,
			'/run/dedalo-x': 0o750,
			'/tmp': 0o1777,
			'/tmp/open.sock': 0o140666,
			'/run/dedalo-x/closed.sock': 0o140666,
			'/tmp/private.sock': 0o140660,
		};
		const modeOf = (path: string) => modes[path] ?? 0;
		expect(socketReachableByOthers('/tmp/open.sock', modeOf)).toBe(true);
		expect(socketReachableByOthers('/run/dedalo-x/closed.sock', modeOf)).toBe(false);
		expect(socketReachableByOthers('/tmp/private.sock', modeOf)).toBe(false);
	});

	test('reach, on disk: a 0666 socket under a 0750 directory is not reachable; 0660 never is', () => {
		const closed = join(scratch, 'closed');
		mkdirSync(closed, { mode: 0o750 });
		chmodSync(closed, 0o750);
		const socketPath = join(closed, 'b.sock');
		const server = Bun.serve({ unix: socketPath, fetch: () => new Response('') });
		try {
			chmodSync(socketPath, 0o666);
			expect(socketReachableByOthers(socketPath)).toBe(false);
			chmodSync(socketPath, 0o660);
			expect(socketReachableByOthers(socketPath)).toBe(false);
		} finally {
			server.stop(true);
		}
	});
});

describe('the group name resolves through the group database', () => {
	test('name → gid, numeric passes through, unknown is null', async () => {
		const groupFile = join(scratch, 'group');
		writeFileSync(groupFile, 'wheel:*:0:root\nzz_proxy:x:4711:www\n# a comment\n');
		const noNss = () => null;
		expect(await resolveGroupId('zz_proxy', groupFile, noNss)).toBe(4711);
		expect(await resolveGroupId('1234', groupFile, noNss)).toBe(1234);
		expect(await resolveGroupId('missing', groupFile, noNss)).toBeNull();
		expect(await resolveGroupId('zz_proxy', join(scratch, 'no_such_file'), noNss)).toBeNull();
		// a directory-service group (LDAP/sssd) the file does not hold: the name service answers
		const nss = (name: string) => (name === 'zz_ldap_proxy' ? 5150 : null);
		expect(await resolveGroupId('zz_ldap_proxy', groupFile, nss)).toBe(5150);
	});

	test('an unappliable SERVER_UNIX_SOCKET_GROUP refuses the boot — the proxy would be locked out', async () => {
		const known = (name: string) => (name === 'zz_proxy' ? 4711 : null);
		const member = { uid: 1001, groups: [1001, 4711] };
		const outsider = { uid: 1001, groups: [1001] };
		expect(await socketGroupProblem('', outsider, known)).toBeNull();
		expect(await socketGroupProblem('zz_proxy', member, known)).toBeNull();
		expect(await socketGroupProblem('zz_proxy', outsider, known)).toContain(
			"does not hold the engine's account",
		);
		expect(await socketGroupProblem('zz_proxy', { uid: 0, groups: [0] }, known)).toBeNull(); // root may
		expect(await socketGroupProblem('zz_nowhere', member, known)).toContain('names no group');
		await expect(
			withEnv({ SERVER_UNIX_SOCKET_GROUP: 'zz_no_such_group_p21' }, () =>
				assertSocketGroupUsable(),
			),
		).rejects.toThrow(ProxyDeclarationRefusal);
		await expect(
			withEnv({ SERVER_UNIX_SOCKET_GROUP: '' }, () => assertSocketGroupUsable()),
		).resolves.toBeUndefined();
	});
});
