/**
 * WHO MAY SPEAK `X-Forwarded-For` — the transport half of the client address
 * (register P2-1, 2026-12-20).
 *
 * The client address feeds the login throttle and the audit rows, and it is read from
 * a request HEADER that anything able to open a connection can write. So the header is
 * believed only from a peer the operator DECLARED to be the reverse proxy — and that
 * declaration has to be something the engine can check, not a hope:
 *
 *  - THE UNIX SOCKET. A socket peer has no address; the declaration is WHO CAN OPEN THE
 *    FILE. The socket used to be chmod-ed 0666 (default path `/tmp/dedalo_ts.sock`), so
 *    every local account could connect, write its own `X-Forwarded-For`, rotate the
 *    per-address login bucket at will and plant any address in an audit row — while the
 *    socket listener believed the header from every peer. Now the socket is 0660: its
 *    owner (the engine) and its GROUP — the group the file is created with (systemd's
 *    `Group=`, the container user's group the proxy is added to), or the operator's
 *    `SERVER_UNIX_SOCKET_GROUP`. After binding, the engine MEASURES the result
 *    (`socketReachableByOthers`): a socket any other account can still open — a refused
 *    chmod, or a directory chain that lets "others" through to a world-writable file —
 *    is not a proxy's socket, and its header is not believed (and the boot says so).
 *  - THE TCP LISTENER under `TRUSTED_PROXY_TRANSPORT=tcp`. The declaration is
 *    `TRUSTED_PROXY_ADDRESSES`: the header is believed only when the CONNECTION's peer
 *    address is one of them (an address or a CIDR block). `tcp` with no address listed
 *    refuses the boot — "trust whoever connects" is the forgery this module exists to stop.
 *
 * Gate: test/unit/proxy_trust_peer_native.test.ts (a forged header ignored on a
 * reachable socket and from an undeclared TCP peer; the socket's mode and group; the
 * address list's forms). The hop arithmetic stays in server.ts `clientIpFromRequest`
 * (proxy_trust_tripwire).
 */

import { chmodSync, chownSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { readList, readString } from '../../config/readers.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { type PackedCidr, packAddress, packCidr, packedInBlock } from '../security/ip_address.ts';

/** The socket's mode: owner and group read/write, nobody else. */
export const UNIX_SOCKET_MODE = 0o660;

/** The outcome of restricting the socket: whether its header may be believed, and why not. */
export interface UnixSocketAccess {
	/** No account outside the owner and the socket's group can open it (measured). */
	readonly private: boolean;
	/** What went wrong on the way, for the boot log; empty when nothing did. */
	readonly problems: readonly string[];
}

/**
 * A group name or numeric gid → the gid, or null when it names no group. A name is
 * looked up in `groupFile`, then through the host's name service (`getent group`, which
 * reaches LDAP/sssd groups the file does not hold) when the host has it. `nss` is the
 * name-service lookup (a test plants one).
 */
export async function resolveGroupId(
	group: string,
	groupFile = '/etc/group',
	nss: (name: string) => number | null | Promise<number | null> = nssGroupId,
): Promise<number | null> {
	const trimmed = group.trim();
	if (/^\d+$/.test(trimmed)) return Number(trimmed);
	return (await fileGroupId(trimmed, groupFile)) ?? (await nss(trimmed));
}

/** `getent group <name>` → its gid; null without getent, without the group, or past 2 s. */
async function nssGroupId(name: string): Promise<number | null> {
	const getent = Bun.which('getent');
	if (getent === null) return null;
	try {
		const child = Bun.spawn([getent, 'group', name], {
			stdout: 'pipe',
			stderr: 'ignore',
			timeout: 2000,
		});
		const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
		return exitCode === 0 ? gidOfGroupLine(stdout.trim()) : null;
	} catch {
		// swallow:probe getent could not be started or read — the caller gets null and refuses the name
		return null;
	}
}

function gidOfGroupLine(line: string | undefined): number | null {
	const gid = line?.split(':')[2];
	return gid !== undefined && /^\d+$/.test(gid) ? Number(gid) : null;
}

async function fileGroupId(trimmed: string, groupFile: string): Promise<number | null> {
	let text: string;
	try {
		text = await readFile(groupFile, 'utf8');
	} catch {
		// swallow:probe an unreadable group database — the caller gets null and refuses the name
		return null;
	}
	return gidOfGroupLine(text.split('\n').find((entry) => entry.split(':')[0] === trimmed));
}

/**
 * Why `SERVER_UNIX_SOCKET_GROUP` cannot be applied, or null (empty = unset = fine). The
 * group must exist and — unless the engine runs as root — hold the engine's account,
 * which is the only group a non-root process may hand its file to. Checked BEFORE the
 * bind: an unappliable group leaves the proxy outside the socket — every request a 502
 * while the engine's own probes stay green — so it refuses the boot instead.
 */
export async function socketGroupProblem(
	group: string,
	account: { readonly uid: number; readonly groups: readonly number[] },
	resolve: (group: string) => number | null | Promise<number | null> = (name) =>
		resolveGroupId(name),
): Promise<string | null> {
	if (group.trim() === '') return null;
	const gid = await resolve(group);
	if (gid === null) {
		return `SERVER_UNIX_SOCKET_GROUP '${group}' names no group on this host (looked up in /etc/group and the name service; a numeric gid is taken as given)`;
	}
	if (account.uid === 0 || account.groups.includes(gid)) return null;
	return `SERVER_UNIX_SOCKET_GROUP '${group}' (gid ${gid}) does not hold the engine's account, so the socket cannot be handed to it — add the account to the group, or name the group the proxy and the engine share`;
}

/** THROWS ProxyDeclarationRefusal when the configured socket group cannot be applied. */
export async function assertSocketGroupUsable(
	group: string = configuredSocketGroup(),
): Promise<void> {
	const problem = await socketGroupProblem(group, {
		uid: process.getuid?.() ?? -1,
		groups: process.getgroups?.() ?? [],
	});
	if (problem !== null) throw new ProxyDeclarationRefusal(problem);
}

/** Hand the socket to the configured group (the owner stays the engine's account). */
async function applySocketGroup(socketPath: string, group: string): Promise<string | null> {
	const gid = await resolveGroupId(group);
	if (gid === null) return `SERVER_UNIX_SOCKET_GROUP '${group}' names no group on this host`;
	// A non-root engine may only hand a file to a group it is a member of.
	const done = fsChange('socket_group_refused', () =>
		chownSync(socketPath, statSync(socketPath).uid, gid),
	);
	return done
		? null
		: `could not give ${socketPath} to group '${group}' (the engine's account must be a member; the cause is in the degraded log line)`;
}

/**
 * Run one filesystem change on the socket. `undefined` when the OS refused it: DEGRADED,
 * never fatal — the socket still serves (its header is then not believed), the error
 * goes to the log (reportDegraded), and the caller words the boot line.
 */
function fsChange(event: string, change: () => void): true | undefined {
	try {
		change();
		return true;
	} catch (error) {
		reportDegraded('proxy_trust', event, error);
		return undefined;
	}
}

/**
 * Can an account that is neither the socket's owner nor in its group open it? Connecting
 * needs WRITE on the file and SEARCH (x) on every directory above it, so "others" reach it
 * only through a world-writable file under a fully world-searchable chain. `modeOf` is
 * the stat reader (a test drives the chain rule on planted modes).
 */
export function socketReachableByOthers(
	socketPath: string,
	modeOf: (path: string) => number = (path) => statSync(path).mode,
): boolean {
	if ((modeOf(socketPath) & 0o002) === 0) return false;
	for (let dir = dirname(socketPath); ; dir = dirname(dir)) {
		if ((modeOf(dir) & 0o001) === 0) return false;
		if (dirname(dir) === dir) return true;
	}
}

/**
 * Restrict a freshly bound socket to its owner and group (0660, the configured group
 * when one is set), then MEASURE who can reach it. Never throws: a socket that could not
 * be restricted still serves — its header is simply not believed, and `problems` names why.
 */
export async function restrictUnixSocket(
	socketPath: string,
	group: string,
): Promise<UnixSocketAccess> {
	const problems: string[] = [];
	if (group.trim() !== '') {
		const refused = await applySocketGroup(socketPath, group);
		if (refused !== null) problems.push(refused);
	}
	if (
		fsChange('socket_mode_refused', () => chmodSync(socketPath, UNIX_SOCKET_MODE)) === undefined
	) {
		// Fail closed: a socket whose mode is unknown is not private, and is not probed further.
		problems.push(
			`could not set mode 0660 on ${socketPath} (the cause is in the degraded log line)`,
		);
		return { private: false, problems };
	}
	const reachable = socketReachableByOthers(socketPath);
	if (reachable) {
		problems.push(
			`${socketPath} can be opened by any local account, so its X-Forwarded-For is NOT believed (every request is attributed to the socket)`,
		);
	}
	return { private: !reachable, problems };
}

/** The configured socket group (`SERVER_UNIX_SOCKET_GROUP`; empty = the group the file is created with). */
export function configuredSocketGroup(): string {
	return readString('SERVER_UNIX_SOCKET_GROUP');
}

/** `TRUSTED_PROXY_ADDRESSES`, packed: an address is its own /32 (/128) block. Null for a malformed entry. */
export function packProxyAddresses(entries: readonly string[]): (PackedCidr | null)[] {
	return entries.map((entry) => {
		const text = entry.trim();
		if (text.includes('/')) return packCidr(text);
		const packed = packAddress(text);
		if (packed === null) return null;
		// An entry spelled as the peer is reported (`::ffff:10.0.0.5`) is its IPv4 — the
		// peer is unmapped before the match, so the entry must be too.
		const network = unmapped(packed);
		return { network, prefixBits: network.length * 8 };
	});
}

/** The entries of `TRUSTED_PROXY_ADDRESSES` that are neither an address nor a CIDR block. */
export function malformedProxyAddresses(entries: readonly string[]): string[] {
	const packed = packProxyAddresses(entries);
	return entries.filter((_, index) => packed[index] === null);
}

/** An IPv4-mapped IPv6 peer (`::ffff:a.b.c.d`, how a dual-stack listener reports IPv4) as its IPv4. */
function unmapped(bytes: Uint8Array): Uint8Array {
	if (bytes.length !== 16) return bytes;
	const mapped =
		bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
	return mapped ? bytes.slice(12) : bytes;
}

/**
 * Is this TCP peer one of the declared proxies? A peer with no address, or an
 * address that does not parse, never is.
 */
export function isDeclaredProxyPeer(peerIp: string | null, entries: readonly string[]): boolean {
	if (peerIp === null) return false;
	const packed = packAddress(peerIp);
	if (packed === null) return false;
	const peer = unmapped(packed);
	return packProxyAddresses(entries).some((block) => block !== null && packedInBlock(peer, block));
}

/** The declared TCP proxies (`TRUSTED_PROXY_ADDRESSES`). */
export function configuredProxyAddresses(): readonly string[] {
	return readList('TRUSTED_PROXY_ADDRESSES');
}

/**
 * Why the TCP listener's proxy declaration refuses the boot, or null. `tcp` trusts
 * the header from the declared addresses only, so it needs at least one, and every
 * entry must parse (a typo would silently trust nobody — or, worse, be read as someone).
 */
export function tcpProxyDeclarationProblem(
	transport: string,
	entries: readonly string[],
): string | null {
	if (transport !== 'tcp') return null;
	if (entries.length === 0) {
		return 'TRUSTED_PROXY_TRANSPORT=tcp needs TRUSTED_PROXY_ADDRESSES: the address(es) of the reverse proxy in front of SERVER_TCP_PORT. Without them every client could write its own X-Forwarded-For.';
	}
	const malformed = malformedProxyAddresses(entries);
	return malformed.length === 0
		? null
		: `TRUSTED_PROXY_ADDRESSES holds entries that are neither an address nor a CIDR block: ${malformed.join(', ')}`;
}

/** A TCP proxy declaration that refuses the boot (a typed class, so the boot's refusal path can name it). */
export class ProxyDeclarationRefusal extends Error {}

/** THROWS ProxyDeclarationRefusal when a TCP listener is bound under an unusable `tcp` declaration. */
export function assertTcpProxyDeclared(tcpListenerBound: boolean, transport: string): void {
	if (!tcpListenerBound) return;
	const problem = tcpProxyDeclarationProblem(transport, configuredProxyAddresses());
	if (problem !== null) throw new ProxyDeclarationRefusal(problem);
}
