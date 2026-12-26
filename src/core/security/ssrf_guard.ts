/**
 * Shared SSRF guard for OUTBOUND-to-internet fetches (SSRF-01/SSRF-02,
 * 2026-07-28 audit; PHP `is_safe_remote_url`).
 *
 * The previous per-tool guards were STRING BLOCKLISTS ("host !== '127.0.0.1'
 * && !/^10\./…"), trivially bypassed by `[::1]`, `127.0.0.2`, `0.0.0.0`,
 * decimal/octal IP literals, IPv4-mapped IPv6, or ANY DNS name pointing at an
 * internal address. This guard instead:
 *   1. requires http/https;
 *   2. RESOLVES the hostname (so a public name pointing at 169.254.169.254 or
 *      127.0.0.1 is caught);
 *   3. vets EVERY resolved address — and an IP literal host — against the full
 *      private / loopback / link-local / reserved range set (v4 and v6), on the
 *      PACKED bytes (ip_address.ts), so no spelling of an address differs from
 *      another.
 *
 * DNS REBINDING (a hostile resolver answering "public" to the check and
 * "127.0.0.1" to the socket) is closed by PINNING the socket to the vetted
 * address: `pinToVettedAddress`, used by `fetchPinnedHop` here — and so by
 * `fetchGuardedText`, which is that hop used once (SURF-2, 2026-09-30) — and by the
 * external-services door (src/external/transport.ts). Every public-destination
 * door connects to the address it vetted; none resolves the name a second time.
 * REDIRECTS are never followed by this module: `fetchGuardedText` refuses them,
 * and `fetchPinnedHop` hands the `Location` back to its caller, which must vet
 * the next hop as a NEW target (core/harvest/ does exactly that, hop by hop).
 *
 * "WHICH IPv4 DOES THIS ADDRESS REACH" has ONE owner, this module: the verdict
 * reads the authoritative carriers, and `claimedIpv4s` answers for every carrier
 * (tighten-only) so a caller with its own policy needs no carrier table of its own.
 * The on-premise transcriber (core/tools/transcription_local_asr.ts) reads it for
 * every form of its host; PENDING: it still unions a redundant copy of the
 * deprecated/local-use tables into its metadata check, and that copy is to be deleted.
 */

import { lookup as systemDnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { readList } from '../../config/readers.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { currentJobSignal } from '../media/job_scope.ts';
import {
	authoritativeIpv4,
	carriedIpv4s,
	embeddedIpv4In,
	GLOBAL_UNICAST_IPV6_CIDR,
	isLoopbackHostIn,
	isPrivateIpIn,
	type Nat64Context,
	NON_PUBLIC_GLOBAL_IPV6_CIDRS,
	NON_PUBLIC_IPV4_CIDRS,
	packBlocks,
	TUNNEL_IPV6_CIDRS,
	WELL_KNOWN_IPV4_CARRIER_CIDRS,
} from './address_verdict.ts';
import {
	extractRfc6052Ipv4,
	formatIpv4,
	type PackedCidr,
	packAddress,
	packCidr,
	packedInBlock,
	packIpv6,
	RFC6052_PREFIX_LENGTHS,
	sameBytes,
} from './ip_address.ts';

/**
 * The guard's refusals, as ONE registered code. `security.ssrf_blocked` is
 * OPERATOR disclosure on purpose: the wire sentence is the registry's fixed
 * English, and the URL, the protocol, the host and the resolved address ride
 * only as LOG-ONLY `coordinates` — echoing them back would turn a blocked
 * fetch into an internal-network oracle. `Error.message` names the address too,
 * for the LOG only: a caller reports a refusal as `toErrorBody(toDedaloError(error))`,
 * never as `error.message` (a tool that holds a door and reads `.message` is refused
 * by ssrf_one_guard_tripwire).
 */
function ssrfRefusal(message: string, coordinates: SsrfRefusalCoordinates): DedaloError {
	return new DedaloError('security.ssrf_blocked', { message, coordinates });
}

/** A refusal's log-only coordinates: its `reason` is one of `SSRF_REFUSAL_KINDS`' keys. */
interface SsrfRefusalCoordinates {
	reason: SsrfRefusalReason;
	[key: string]: string | number;
}

/**
 * True when an error came from THIS guard's refusal, so a caller can answer with
 * its own stable, non-disclosing message.
 *
 * The guard's own text names the address it refused (`… refused private/reserved
 * address 127.0.0.1`). That is right for the log and wrong for the wire: it hands
 * an unauthenticated caller a probe oracle, and it silently rewrote the `msg` two
 * doors had published for years. Callers catch, ask this, and answer in their own
 * words — the detail stays in the DedaloError for the operator.
 */
export function isSsrfRefusal(error: unknown): boolean {
	return error instanceof DedaloError && error.code === 'security.ssrf_blocked';
}

/**
 * EVERY reason this guard refuses with, and what it is about: WHERE THE ADDRESS
 * LEADS (`address`), or the SHAPE of the URL (`shape` — a public policy fact the
 * caller may state in its own words). A caller that must tell the two apart (the
 * harvesting door answers a URL-shape refusal publicly and keeps an address
 * refusal operator-only) asks `isAddressRefusal` instead of copying these strings.
 *
 * The partition is COMPILER-checked, not hand-kept: `ssrfRefusal` accepts only a
 * `SsrfRefusalReason`, which is this table's key set — so a reason thrown and not
 * classified here does not compile, and cannot drift into "URL shape" unseen.
 */
export const SSRF_REFUSAL_KINDS = Object.freeze({
	unparseable: 'shape',
	protocol: 'shape',
	private_literal: 'address',
	private_resolved: 'address',
	dns_failed: 'address',
	no_addresses: 'address',
	pin_failed: 'address',
	zone_id: 'address',
	nat64_config_invalid: 'address',
	// The pinned-download hop loop's per-hop URL rules (vetDownloadHop, followVettedDownload).
	credentials: 'shape',
	url_too_long: 'shape',
	bad_location: 'shape',
	too_many_redirects: 'shape',
} as const satisfies Record<string, 'address' | 'shape'>);

export type SsrfRefusalReason = keyof typeof SSRF_REFUSAL_KINDS;

const ADDRESS_REFUSAL_REASONS: ReadonlySet<string> = new Set(
	Object.entries(SSRF_REFUSAL_KINDS)
		.filter(([, kind]) => kind === 'address')
		.map(([reason]) => reason),
);

/** The transport's own `security.outbound_failed` reasons, beside the refusal table's keys. */
type TransportFailureReason =
	| 'body_cap'
	| 'idle'
	| 'redirect'
	| 'timeout'
	| 'aborted'
	| 'transport';

const OUTBOUND_FAILURE_REASONS: ReadonlySet<string> = new Set<string>([
	...Object.keys(SSRF_REFUSAL_KINDS),
	...([
		'body_cap',
		'idle',
		'redirect',
		'timeout',
		'aborted',
		'transport',
	] satisfies TransportFailureReason[]),
]);

/**
 * A door failure's REASON token, checked against this guard's closed set (the refusal
 * table and the transport's own): what a reader may name on an operator sentence. The
 * coordinates it rides in are log text (P2-23) — a reason outside the set is not named.
 */
export function outboundFailureReason(coordinates: unknown): string | undefined {
	const reason = (coordinates as { reason?: unknown } | null | undefined)?.reason;
	return typeof reason === 'string' && OUTBOUND_FAILURE_REASONS.has(reason) ? reason : undefined;
}

/** True when an error is this guard refusing an ADDRESS (see SSRF_REFUSAL_KINDS). */
export function isAddressRefusal(error: unknown): boolean {
	if (!isSsrfRefusal(error)) return false;
	const reason = (error as DedaloError).coordinates?.reason;
	return typeof reason === 'string' && ADDRESS_REFUSAL_REASONS.has(reason);
}

/**
 * The address refusals that say the NAME did not resolve (the resolver failed or answered
 * nothing), as opposed to an address that WAS judged non-public. Both are tagged `address`
 * above — the harvesting door must keep them operator-only — but they are not a policy
 * verdict: a resolver outage or a provider's DNS blip passes, and a caller that tells a
 * transient lookup failure from a block (the geo services, which answer one as a
 * retryable `external.transport` and the other as `external.blocked_host`) asks here
 * instead of copying the reason strings. Typed on `SsrfRefusalReason`, so a reason that
 * is renamed or dropped does not compile.
 */
const UNRESOLVED_REFUSAL_REASONS: ReadonlySet<string> = new Set<SsrfRefusalReason>([
	'dns_failed',
	'no_addresses',
]);

// The address verdict (tables, isPrivateIp, isLoopbackHost) lives in the CONFIG-FREE
// address_verdict.ts so a reader that must not touch the configuration (the terminal
// installer, via resolve/public_reach_rule.ts) judges with the SAME rule. This module
// stays its owner and door: the wrappers below hand it the live NAT64 prefixes.
export { isTunnelIpv6, packBlocks } from './address_verdict.ts';

/** True when an error is this guard reporting that a host name did not resolve. */
export function isUnresolvedRefusal(error: unknown): boolean {
	if (!isSsrfRefusal(error)) return false;
	const reason = (error as DedaloError).coordinates?.reason;
	return typeof reason === 'string' && UNRESOLVED_REFUSAL_REASONS.has(reason);
}

// ---------------------------------------------------------------------------
// NAT64 network-specific prefixes (RFC 6052 §2.2) — declared and discovered
// ---------------------------------------------------------------------------

/**
 * An IPv6-only host behind a NAT64 translator that uses a NETWORK-SPECIFIC prefix
 * (a provider /32…/96 inside the operator's own global space, not `64:ff9b::/96`)
 * reaches the IPv4 internet — and the IPv4 metadata endpoint — through addresses
 * like `2001:db8:64::a9fe:a9fe`, which sit in global unicast and look public on their
 * v6 face. The guard can only see through them if it knows the prefix, so it learns
 * it two ways:
 *
 *   DECLARED (DEDALO_NAT64_PREFIXES): the operator's word, AUTHORITATIVE — an address
 *   inside is judged wholly as its embedded IPv4, exactly like the well-known prefix.
 *
 *   DISCOVERED (RFC 7050: the AAAA of `ipv4only.arpa`, whose only IPv4s are
 *   192.0.0.170/171): the resolver's word, TIGHTEN-ONLY — an address inside whose
 *   embedded IPv4 is non-public is refused, but a public embedded IPv4 does not
 *   rescue an address the ordinary IPv6 rules refuse. A resolver is not the
 *   operator: one that lied "your NAT64 prefix is fd00::/96" must not be able to
 *   turn every unique-local address into an accepted one.
 */
/** A declared prefix: IPv6, and one of the six lengths RFC 6052 gives a layout. */
function nat64PrefixFrom(entry: string): PackedCidr | null {
	const block = packCidr(entry);
	if (block === null || block.network.length !== 16) return null;
	return RFC6052_PREFIX_LENGTHS.has(block.prefixBits) ? block : null;
}

interface Nat64Declaration {
	readonly prefixes: readonly PackedCidr[];
	/** Entries that do not parse as a usable prefix — any of them fails IPv6 closed. */
	readonly invalid: readonly string[];
}

/**
 * The operator's declared prefixes, read per call through the config readers (the
 * list is tiny and usually empty, and a per-call read keeps this module free of a
 * config snapshot a test or a reload could leave stale).
 */
function declaredNat64(): Nat64Declaration {
	const prefixes: PackedCidr[] = [];
	const invalid: string[] = [];
	for (const entry of readList('DEDALO_NAT64_PREFIXES')) {
		const block = nat64PrefixFrom(entry);
		if (block === null) invalid.push(entry);
		else prefixes.push(block);
	}
	return { prefixes, invalid };
}

/**
 * The live NAT64 context of a verdict: the declared prefixes (read per call), and
 * `discovered` — the cached ones by default, or an explicit set (assertPublicUrl's seam;
 * [] for the authoritative fold).
 */
function liveNat64(discovered: readonly PackedCidr[] = nat64Discovered.prefixes): Nat64Context {
	const declaration = declaredNat64();
	return {
		declared: declaration.prefixes,
		declaredInvalid: declaration.invalid.length > 0,
		discovered,
	};
}

/**
 * The NAT64 context `isPrivateIp` judges with right now (declared + cached discovered) —
 * for a caller of the config-free verdict that must agree with this guard
 * (resolve/public_reach.ts hands it to public_reach_rule.ts).
 */
export function currentNat64Context(): Nat64Context {
	return liveNat64();
}

/** The verdict with an explicit set of discovered prefixes (assertPublicUrl's seam). */
function isPrivateIpWith(ip: string, discovered: readonly PackedCidr[]): boolean {
	return isPrivateIpIn(ip, liveNat64(discovered));
}

/**
 * The IPv4 an IPv4-carrying IPv6 address reaches through an AUTHORITATIVE carrier
 * (mapped, NAT64 64:ff9b::/96, every DECLARED prefix), dotted; null otherwise — never
 * through a discovered prefix (address_verdict.ts embeddedIpv4In says why).
 */
export function embeddedIpv4(bytes: Uint8Array): string | null {
	return embeddedIpv4In(bytes, liveNat64([]));
}

/**
 * True when a URL HOSTNAME names this machine's own loopback — NOT the isPrivateIp
 * question (a LAN address is private yet reachable). address_verdict.ts isLoopbackHostIn.
 */
export function isLoopbackHost(hostname: string): boolean {
	return isLoopbackHostIn(hostname, liveNat64([]));
}

/** RFC 7050's well-known name, and the two IPv4s its A records hold (RFC 7050 §2.2). */
const IPV4ONLY_ARPA = 'ipv4only.arpa';
const IPV4ONLY_ADDRESSES: readonly Uint8Array[] = Object.freeze([
	Uint8Array.of(192, 0, 0, 170),
	Uint8Array.of(192, 0, 0, 171),
]);

/** How long a discovery answer is trusted, and how long a lookup may take. */
const NAT64_DISCOVERY_TTL_MS = 10 * 60_000;
const NAT64_DISCOVERY_EMPTY_TTL_MS = 60_000;
const NAT64_DISCOVERY_TIMEOUT_MS = 2_000;

/**
 * THE DISCOVERY CACHE. LIFECYCLE: process-wide, request-INDEPENDENT (it holds the
 * NAT64 prefixes of the network this process sits on — no user, session, language
 * or record), refreshed lazily by `assertPublicUrl` once `expiresAt` passes, and
 * never written by a call that injected its own `lookup` (a test seam must not
 * leave its answer behind) — only by a refresh (`cacheRefreshLookup` chooses the
 * resolver it asks) or by `setNat64DiscoveryForTests`. An empty refresh KEEPS the previous prefixes: they are
 * tighten-only, so a stale one can only refuse more, while dropping it on one
 * resolver hiccup would silently reopen the addresses it covered.
 */
let nat64Discovered: Nat64DiscoveryState = {
	prefixes: [],
	expiresAt: 0,
};

/**
 * The refresh in flight, so concurrent first calls share ONE lookup. LIFECYCLE:
 * set when a refresh starts, cleared in that refresh's own `finally`.
 */
let nat64DiscoveryInFlight: Promise<readonly PackedCidr[]> | null = null;

/** Every RFC 6052 prefix under which a synthesized `ipv4only.arpa` AAAA holds a WKA. */
function nat64PrefixesOf(address: string): PackedCidr[] {
	const bytes = isIP(address) === 6 ? packIpv6(address) : null;
	if (bytes === null) return [];
	return [...RFC6052_PREFIX_LENGTHS]
		.filter((prefixBits) => {
			const ipv4 = extractRfc6052Ipv4(bytes, prefixBits);
			return ipv4 !== null && IPV4ONLY_ADDRESSES.some((known) => sameBytes(known, ipv4));
		})
		.map((prefixBits) => ({ network: bytes, prefixBits }));
}

/**
 * RFC 7050 discovery through `lookup`. Best effort by nature: a network with no DNS64
 * answers with no AAAA at all, which is the common case and not an error, and a
 * resolver that fails — or does not answer within `NAT64_DISCOVERY_TIMEOUT_MS` — is
 * treated the same: the declared key is the authoritative path, discovery only
 * tightens.
 */
async function discoverNat64Prefixes(lookup: AddressLookup): Promise<readonly PackedCidr[]> {
	return (await probeNat64Prefixes(lookup)) ?? [];
}

async function probeNat64Prefixes(lookup: AddressLookup): Promise<readonly PackedCidr[] | null> {
	try {
		const deadline = AbortSignal.timeout(NAT64_DISCOVERY_TIMEOUT_MS);
		const records = await untilAborted(lookup(IPV4ONLY_ARPA), deadline);
		return records.flatMap((record) => nat64PrefixesOf(record.address));
	} catch {
		// swallow:probe dns64 discovery failure maps to null
		return null;
	}
}

/** One state of the discovery cache. */
export interface Nat64DiscoveryState {
	readonly prefixes: readonly PackedCidr[];
	readonly expiresAt: number;
}

/**
 * The cache's next state after a refresh found `found` — PURE, and exported for its
 * gate, because the policy is the security-relevant part: an answer replaces the
 * prefixes and is trusted for the long TTL; an EMPTY answer keeps the previous
 * prefixes (tighten-only: a stale one can only refuse more, while dropping it on
 * one resolver hiccup would silently reopen every address it covered) and asks
 * again sooner.
 */
export function nextNat64Discovery(
	previous: Nat64DiscoveryState,
	found: readonly PackedCidr[],
	now: number,
): Nat64DiscoveryState {
	if (found.length > 0) return { prefixes: found, expiresAt: now + NAT64_DISCOVERY_TTL_MS };
	return { prefixes: previous.prefixes, expiresAt: now + NAT64_DISCOVERY_EMPTY_TTL_MS };
}

/** Refresh the process cache through `resolver` (one flight at a time). */
async function refreshNat64Discovery(resolver: AddressLookup): Promise<readonly PackedCidr[]> {
	try {
		const found = await discoverNat64Prefixes(resolver);
		nat64Discovered = nextNat64Discovery(nat64Discovered, found, Date.now());
		return nat64Discovered.prefixes;
	} finally {
		nat64DiscoveryInFlight = null;
	}
}

/**
 * The discovered prefixes to vet with. An injected `lookup` discovers through
 * itself and bypasses the cache in both directions; production reads the cache and
 * refreshes it (through `cacheRefreshLookup`, the system resolver by default) when
 * it has expired.
 */
async function discoveredNat64(deps: GuardDeps): Promise<readonly PackedCidr[]> {
	if (deps.lookup !== undefined) return discoverNat64Prefixes(deps.lookup);
	if (Date.now() < nat64Discovered.expiresAt) return nat64Discovered.prefixes;
	nat64DiscoveryInFlight ??= refreshNat64Discovery(deps.cacheRefreshLookup ?? systemLookup);
	return nat64DiscoveryInFlight;
}

/** The discovery cache as it stands — observability for the gates. */
export function nat64DiscoveryState(): Nat64DiscoveryState {
	return nat64Discovered;
}

/**
 * Replace the discovery cache — TEST ISOLATION ONLY: a gate seeds the prefixes a
 * resolver would have reported (or an expired state, to force a refresh) and
 * restores the previous state afterwards.
 */
export function setNat64DiscoveryForTests(state: Nat64DiscoveryState): void {
	nat64Discovered = state;
}

/**
 * The DEPRECATED IPv6 forms that embed an IPv4 in bytes 12-15: IPv4-compatible `::/96`
 * (RFC 4291 §2.5.5.1) and the SIIT "IPv4-translated" `::ffff:0:0:0/96` (RFC 2765). The
 * verdict refuses both (outside global unicast) and the fold never reads them — but an
 * old or odd stack that still honours one puts `[::ffff:0:a9fe:a9fe]` straight onto the
 * metadata endpoint, so a caller that ALLOWS some private space (the on-premise
 * transcriber's exemption) must still see the IPv4 they claim. CLAIMS only.
 */
const DEPRECATED_IPV4_EMBEDDING_CIDRS: readonly string[] = Object.freeze([
	'::/96',
	'::ffff:0:0:0/96',
]);
const DEPRECATED_IPV4_EMBEDDINGS: readonly PackedCidr[] = packBlocks(
	DEPRECATED_IPV4_EMBEDDING_CIDRS,
);

/**
 * RFC 8215's LOCAL-USE NAT64 block, `64:ff9b:1::/48`. A translator's prefix is carved
 * from it at any RFC 6052 length from /48 to /96, so an address inside may carry its
 * IPv4 in ANY of those layouts — which one only the network knows. The verdict refuses
 * the whole block (not global unicast) unless the operator declares a prefix in it;
 * for CLAIMS every layout is read, since each can only add a refusal.
 */
const LOCAL_USE_NAT64_CIDRS: readonly string[] = Object.freeze(['64:ff9b:1::/48']);
const LOCAL_USE_NAT64: readonly PackedCidr[] = packBlocks(LOCAL_USE_NAT64_CIDRS);
const LOCAL_USE_LAYOUTS: readonly number[] = Object.freeze([48, 56, 64, 96]);

/**
 * The guard's CIDR tables AS TEXT, read-only (every array frozen). Exported for ONE
 * reader: a second classifier that cannot import this module — the site-builder
 * daemon's `isPublicAddress` — is pinned to THESE tables by
 * test/unit/site_builder_public_address_differential.test.ts, which probes every block's
 * edges on both sides, so a block added here is compared without anyone copying it.
 * Never a verdict input outside this module: `isPrivateIp` / `assertPublicUrl` judge.
 */
export const SSRF_ADDRESS_TABLES = Object.freeze({
	nonPublicIpv4: NON_PUBLIC_IPV4_CIDRS,
	wellKnownIpv4Carriers: WELL_KNOWN_IPV4_CARRIER_CIDRS,
	tunnelIpv6: TUNNEL_IPV6_CIDRS,
	globalUnicastIpv6: GLOBAL_UNICAST_IPV6_CIDR,
	nonPublicGlobalIpv6: NON_PUBLIC_GLOBAL_IPV6_CIDRS,
	deprecatedIpv4Embeddings: DEPRECATED_IPV4_EMBEDDING_CIDRS,
	localUseNat64: LOCAL_USE_NAT64_CIDRS,
});

function inAnyBlock(bytes: Uint8Array, blocks: readonly PackedCidr[]): boolean {
	return blocks.some((block) => packedInBlock(bytes, block));
}

/**
 * The IPv4s an address MAY reach on a stack that honours a carrier the guard does not
 * trust: the deprecated embeddings' bytes 12-15, and a local-use address read in every
 * layout. Never a verdict input — only `claimedIpv4s`, tighten-only.
 *
 * NONE for an address an AUTHORITATIVE carrier already reads (well-known or DECLARED):
 * the operator's `64:ff9b:1::/48` declaration IS the network's layout, so reading the
 * same bytes at /56, /64 and /96 invents addresses no packet can reach — the zero
 * suffix of a /48 embedding reads as 0.0.0.0 at /96, and a caller that refuses any
 * claimed non-public IPv4 (the transcriber, exemption OFF) would then refuse a
 * declared public address the guard accepts (measured 2026-09-30).
 */
function possibleIpv4s(bytes: Uint8Array): Uint8Array[] {
	if (authoritativeIpv4(bytes, liveNat64([])) !== null) return [];
	const deprecated = inAnyBlock(bytes, DEPRECATED_IPV4_EMBEDDINGS) ? [bytes.slice(12, 16)] : [];
	const layouts = inAnyBlock(bytes, LOCAL_USE_NAT64) ? LOCAL_USE_LAYOUTS : [];
	return [...deprecated, ...layouts.flatMap((bits) => extractRfc6052Ipv4(bytes, bits) ?? [])];
}

/**
 * EVERY IPv4 any carrier says this address reaches, dotted — standardized (mapped,
 * NAT64 /96), DECLARED, DISCOVERED, and — only where no authoritative carrier reads
 * the address — DEPRECATED (IPv4-compatible, SIIT) and LOCAL-USE in any RFC 6052
 * layout. This module is the ONE owner of "which IPv4 does this
 * address reach": a caller with a policy of its own asks here instead of keeping a
 * second carrier table (two copies drift). The transcriber judges every form this
 * returns — metadata refusal and, exemption OFF, the private-host rule — and still
 * unions a REDUNDANT copy of the deprecated/local-use tables into its metadata check:
 * PENDING deletion.
 *
 * TIGHTEN-ONLY by contract: a caller may refuse an address because one of these is
 * forbidden, never accept it because one is not — only the authoritative fold
 * (`embeddedIpv4`) says where an address GOES; the rest are an untrusted resolver's
 * word (RFC 7050 §7) or a stack's possible reading, exactly as strong as a reason to
 * say no and no stronger. Tunnels (6to4, Teredo) claim nothing: they are refused whole.
 */
export function claimedIpv4s(bytes: Uint8Array): string[] {
	if (bytes.length !== 16) return [];
	const carried = carriedIpv4s(bytes, liveNat64()).map((claim) => claim.ipv4);
	return [...new Set([...carried, ...possibleIpv4s(bytes)].map(formatIpv4))];
}

/**
 * True when an already-resolved IP literal is not a public address.
 *
 * SYNCHRONOUS by contract, so it judges with the declared NAT64 prefixes and the
 * ones discovery has ALREADY cached; `assertPublicUrl` is the path that waits for
 * discovery before it vets.
 */
export function isPrivateIp(ip: string): boolean {
	return isPrivateIpWith(ip, nat64Discovered.prefixes);
}

// ---------------------------------------------------------------------------
// assertPublicUrl — resolve + vet
// ---------------------------------------------------------------------------

/** One resolver answer: what `dns.lookup(host, { all: true })` returns. */
export type AddressLookup = (
	host: string,
) => Promise<readonly { address: string; family: number }[]>;

/** Injectable seams. Production supplies none. */
export interface GuardDeps {
	/**
	 * The resolver — for the target AND for RFC 7050 discovery. A call carrying it
	 * bypasses the process-wide discovery cache in both directions.
	 */
	readonly lookup?: AddressLookup;
	/**
	 * The resolver the discovery CACHE refreshes through (default: the system
	 * resolver). Unlike `lookup` it goes THROUGH the cache — TTL, single flight and
	 * all — so a gate can drive the production path without the machine's DNS.
	 */
	readonly cacheRefreshLookup?: AddressLookup;
}

/** The system resolver, every record (A and AAAA). */
const systemLookup: AddressLookup = (host) => systemDnsLookup(host, { all: true });

/** A `URL.hostname` without the brackets an IPv6 literal arrives in. */
function unbracket(hostname: string): string {
	return hostname.replace(/^\[|\]$/g, '');
}

export interface SafeUrlResult {
	url: URL;
	/** The vetted resolved addresses, in resolver order (for socket pinning). */
	addresses: string[];
}

/** Parse and scheme-check, or throw the two URL-SHAPE refusals. */
function parseOutboundUrl(uri: string): URL {
	let url: URL;
	try {
		url = new URL(uri);
	} catch {
		throw ssrfRefusal('ssrf: unparseable URL', { reason: 'unparseable' });
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw ssrfRefusal(`ssrf: refused non-http(s) URL (${url.protocol})`, {
			reason: 'protocol',
			protocol: url.protocol,
		});
	}
	return url;
}

/** Resolve ALL records of a name, or throw `dns_failed` / `no_addresses`. */
async function resolveAll(host: string, lookup: AddressLookup): Promise<string[]> {
	let records: readonly { address: string }[];
	try {
		records = await lookup(host);
	} catch {
		throw ssrfRefusal(`ssrf: DNS resolution failed for ${host}`, { reason: 'dns_failed', host });
	}
	if (records.length === 0) {
		throw ssrfRefusal(`ssrf: no addresses for ${host}`, { reason: 'no_addresses', host });
	}
	return records.map((record) => record.address);
}

/** The two reasons a non-public address is refused with. */
type PrivateReason = 'private_literal' | 'private_resolved';

/** The refusal for one non-public address, worded for a literal or a resolved one. */
function privateRefusal(reason: PrivateReason, host: string, address: string): DedaloError {
	if (reason === 'private_literal') {
		return ssrfRefusal(`ssrf: refused private/reserved address ${host}`, { reason, host });
	}
	return ssrfRefusal(`ssrf: ${host} resolves to a private/reserved address (${address})`, {
		reason,
		host,
		address,
	});
}

/** Vet ONE address, throwing the reason that names what is wrong with it. */
function vetAddress(
	host: string,
	address: string,
	reason: PrivateReason,
	discovered: readonly PackedCidr[],
): void {
	if (address.includes('%')) {
		throw ssrfRefusal(`ssrf: refused zoned address ${address}`, { reason: 'zone_id', host });
	}
	const invalid = isIP(address) === 6 ? declaredNat64().invalid : [];
	if (invalid.length > 0) {
		throw ssrfRefusal('ssrf: DEDALO_NAT64_PREFIXES holds an unusable prefix; IPv6 refused', {
			reason: 'nat64_config_invalid',
			host,
			entries: invalid.join(','),
		});
	}
	if (isPrivateIpWith(address, discovered)) throw privateRefusal(reason, host, address);
}

/**
 * Discovery can only TIGHTEN, so it matters only for an IPv6 address that passes
 * WITHOUT it — an IPv4, or an IPv6 already refused, is judged the same either way.
 * Skipping the lookup otherwise keeps `ipv4only.arpa` traffic to the one case that
 * needs it.
 */
async function discoveredFor(
	addresses: readonly string[],
	deps: GuardDeps,
): Promise<readonly PackedCidr[]> {
	const undecided = addresses.some(
		(address) => isIP(address) === 6 && !isPrivateIpWith(address, nat64Discovered.prefixes),
	);
	// Not undecided: keep vetting with what is cached — returning none here would
	// let an address refused only by a cached prefix through.
	return undecided ? discoveredNat64(deps) : nat64Discovered.prefixes;
}

/**
 * Resolve + vet an outbound URL. Throws (fail closed) unless it is http/https
 * AND every resolved address is public. Returns the parsed URL + vetted IPs.
 */
export async function assertPublicUrl(uri: string, deps: GuardDeps = {}): Promise<SafeUrlResult> {
	const url = parseOutboundUrl(uri);
	const host = unbracket(url.hostname);
	const literal = isIP(host) !== 0;
	// DNS name: resolve ALL records and vet every one.
	const addresses = literal ? [host] : await resolveAll(host, deps.lookup ?? systemLookup);
	const discovered = await discoveredFor(addresses, deps);
	const reason = literal ? 'private_literal' : 'private_resolved';
	for (const address of addresses) vetAddress(host, address, reason, discovered);
	return { url, addresses };
}

/** Convenience boolean form for call sites that only branch. */
export async function isPublicUrl(uri: string): Promise<boolean> {
	return (await vetPublicUrlOrNull(uri)) !== null;
}

async function vetPublicUrlOrNull(uri: string): Promise<true | null> {
	try {
		await assertPublicUrl(uri);
		return true;
	} catch {
		// swallow:probe outbound url vetting failure maps to null and fails closed
		return null;
	}
}

// ---------------------------------------------------------------------------
// Retry-After — the ONE reader of a remote's "come back later"
// ---------------------------------------------------------------------------

/**
 * A `Retry-After` value (RFC 9110 §10.2.3) in ms from `now`: `delta-seconds` (digits
 * only — `1.5`, `0x10`, `-1` and `''` are not seconds) or an HTTP-date (a past one is
 * 0). Null when absent or not either form. UNCLAMPED: how long a door is willing to
 * wait is the door's policy (the external door retries within seconds, the harvest
 * pace allows a minute), so each caller applies its own ceiling to the result.
 *
 * An HTTP-date is read by its GRAMMAR (`httpDateMs`), never by `Date.parse`: that is
 * lenient enough to read `Mon 5` or `1.5` as a date, and reads a zone-less date in
 * the HOST's time zone — while every HTTP-date is UTC. A bogus value stays null.
 */
export function parseRetryAfterMs(value: string | null, now: number): number | null {
	const text = value?.trim() ?? '';
	if (/^\d+$/.test(text)) return Number(text) * 1000;
	const at = httpDateMs(text, now);
	return at === null ? null : Math.max(0, at - now);
}

const HTTP_MONTHS = [
	'Jan',
	'Feb',
	'Mar',
	'Apr',
	'May',
	'Jun',
	'Jul',
	'Aug',
	'Sep',
	'Oct',
	'Nov',
	'Dec',
];
const SHORT_DAY = '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)';
const LONG_DAY = '(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)';
const CLOCK = '(\\d{2}):(\\d{2}):(\\d{2})';
/** `Sun, 06 Nov 1994 08:49:37 GMT` — groups: day, month, year, h, m, s. */
const IMF_FIXDATE = new RegExp(`^${SHORT_DAY}, (\\d{2}) ([A-Z][a-z]{2}) (\\d{4}) ${CLOCK} GMT$`);
/** `Sunday, 06-Nov-94 08:49:37 GMT` (obsolete) — groups: day, month, yy, h, m, s. */
const RFC850_DATE = new RegExp(`^${LONG_DAY}, (\\d{2})-([A-Z][a-z]{2})-(\\d{2}) ${CLOCK} GMT$`);
/** `Sun Nov  6 08:49:37 1994` (obsolete, zone-less but UTC) — groups: month, day, h, m, s, year. */
const ASCTIME_DATE = new RegExp(`^${SHORT_DAY} ([A-Z][a-z]{2}) ([ \\d]\\d) ${CLOCK} (\\d{4})$`);

/** An HTTP-date's fields, as numbers, the month as its three-letter name. */
interface HttpDateParts {
	year: number;
	month: string;
	day: number;
	clock: [number, number, number];
}

/**
 * The instant an HTTP-date names (RFC 9110 §5.6.7), in ms — all three forms a
 * recipient MUST accept, each read as UTC. Null for anything else.
 */
export function httpDateMs(text: string, now: number): number | null {
	const parts = imfFixdateParts(text) ?? rfc850Parts(text, now) ?? asctimeParts(text);
	return parts === null ? null : utcInstant(parts);
}

function imfFixdateParts(text: string): HttpDateParts | null {
	const match = IMF_FIXDATE.exec(text);
	if (match === null) return null;
	const [, day, month, year, ...clock] = match.map(String);
	return { year: Number(year), month: String(month), day: Number(day), clock: clockOf(clock) };
}

/**
 * RFC 850's two-digit year: the year in this century — unless that is more than 50
 * years ahead of `now`, which RFC 9110 says MUST be read as the century before.
 */
function rfc850Parts(text: string, now: number): HttpDateParts | null {
	const match = RFC850_DATE.exec(text);
	if (match === null) return null;
	const [, day, month, yy, ...clock] = match.map(String);
	const thisYear = new Date(now).getUTCFullYear();
	const year = thisYear - (thisYear % 100) + Number(yy);
	return {
		year: year > thisYear + 50 ? year - 100 : year,
		month: String(month),
		day: Number(day),
		clock: clockOf(clock),
	};
}

function asctimeParts(text: string): HttpDateParts | null {
	const match = ASCTIME_DATE.exec(text);
	if (match === null) return null;
	const [, month, day, hour, minute, second, year] = match.map(String);
	return {
		year: Number(year),
		month: String(month),
		day: Number(day),
		clock: clockOf([hour, minute, second]),
	};
}

function clockOf(fields: readonly (string | undefined)[]): [number, number, number] {
	return [Number(fields[0]), Number(fields[1]), Number(fields[2])];
}

/**
 * The UTC instant of `parts`, or null when a field is out of range — `Date.UTC`
 * would silently roll `31 Feb` into March and `25:00` into tomorrow. The date is
 * read back (a rolled day no longer matches); the clock is checked by range (`60`
 * seconds is a leap second, which the IMF grammar allows).
 */
function utcInstant(parts: HttpDateParts): number | null {
	const month = HTTP_MONTHS.indexOf(parts.month);
	const midnight = Date.UTC(parts.year, month, parts.day);
	const [hour, minute, second] = parts.clock;
	const valid = month !== -1 && new Date(midnight).getUTCDate() === parts.day;
	return valid && clockInRange(hour, minute, second)
		? midnight + ((hour * 60 + minute) * 60 + second) * 1000
		: null;
}

function clockInRange(hour: number, minute: number, second: number): boolean {
	return hour < 24 && minute < 60 && second <= 60;
}

// ---------------------------------------------------------------------------
// The capped reader — the ONE streamed byte ceiling
// ---------------------------------------------------------------------------

export interface CappedReadOptions {
	/**
	 * What a body longer than `maxBytes` means. `'error'` (default): the read fails
	 * and the body is cancelled. `'truncate'`: exactly the first `maxBytes` bytes are
	 * kept, the rest is cancelled unread, and `truncated` says so.
	 */
	overflow?: 'error' | 'truncate';
	/** Fail (reason `idle`) when no chunk arrives for this long. Unset: no idle limit. */
	idleTimeoutMs?: number;
	/**
	 * Stop reading the moment this aborts, whether or not the fetch implementation
	 * wired it into the body stream — so a caller's TOTAL deadline covers the body
	 * by construction, not by a transport's courtesy. Rejects with `signal.reason`.
	 */
	signal?: AbortSignal;
	/** The error to throw on breach under `'error'` (a caller's own typed error). */
	onBreach?: (maxBytes: number) => Error;
}

export interface CappedRead {
	bytes: Uint8Array;
	truncated: boolean;
}

/** A cleanup whose failure is not interesting (the stream is being abandoned). */
function ignore(): void {
	// swallow:cleanup cancel abandoned response body stream on stop or skip
}

/** The primitive's body-cap failure (callers with their own type pass `onBreach`). */
function bodyCapFailure(maxBytes: number): DedaloError {
	return new DedaloError('security.outbound_failed', {
		message: `response exceeds ${maxBytes} bytes`,
		coordinates: { reason: 'body_cap', max_bytes: maxBytes },
	});
}

/** No body byte for `idleMs`: the peer is holding the socket, not sending. */
function idleFailure(idleMs: number): DedaloError {
	return new DedaloError('security.outbound_failed', {
		message: `no response bytes for ${idleMs}ms`,
		coordinates: { reason: 'idle', stage: 'body', idle_ms: idleMs },
	});
}

type BodyReader = ReadableStreamDefaultReader<Uint8Array>;
/** One `read()` outcome: a chunk, or done. */
type BodyChunk = Awaited<ReturnType<BodyReader['read']>>;

/** A promise that rejects (after `onStop`) when `idleMs` pass; its release clears the timer. */
function idleStop(idleMs: number, releases: (() => void)[], onStop: () => void): Promise<never> {
	return new Promise<never>((_, reject) => {
		// Reject BEFORE stopping: cancelling a stream settles its pending read as
		// `done` on the spot, and a race that saw that first would report a
		// truncated body as a complete one.
		const timer = setTimeout(() => {
			reject(idleFailure(idleMs));
			onStop();
		}, idleMs);
		releases.push(() => clearTimeout(timer));
	});
}

/** A promise that rejects with `reason()` (after `onStop`) when `signal` aborts. */
function abortStop(
	signal: AbortSignal,
	releases: (() => void)[],
	onStop: () => void,
	reason: () => unknown = () => signal.reason,
): Promise<never> {
	return new Promise<never>((_, reject) => {
		const stop = (): void => {
			reject(reason()); // before onStop, for the reason idleStop gives
			onStop();
		};
		if (signal.aborted) return stop();
		signal.addEventListener('abort', stop, { once: true });
		releases.push(() => signal.removeEventListener('abort', stop));
	});
}

/**
 * `work`, unless `signal` aborts first — then it rejects with `reason()` (the
 * signal's own reason by default) whether or not whatever produced `work` honours
 * the signal itself. A deadline a misbehaving fetch implementation can ignore is not
 * a deadline. `work` itself is never cancelled (others may be waiting on it too),
 * and the abort listener never outlives the call. No signal: `work` as it is.
 *
 * THE one "race a promise against a stop" primitive — the harvesting door's waits
 * (core/harvest/abort.ts) are this with a typed "the job was stopped" reason.
 */
export async function untilAborted<T>(
	work: Promise<T>,
	signal: AbortSignal | undefined,
	reason?: () => unknown,
): Promise<T> {
	if (signal === undefined) return work;
	const releases: (() => void)[] = [];
	try {
		// The stop FIRST: an already-aborted signal must win over work that happens
		// to be settled too (Promise.race takes the first settled in array order).
		return await Promise.race([abortStop(signal, releases, ignore, reason), work]);
	} finally {
		for (const release of releases) release();
	}
}

/** The next chunk, raced against the idle limit and the abort signal. */
async function readChunk(reader: BodyReader, options: CappedReadOptions): Promise<BodyChunk> {
	const releases: (() => void)[] = [];
	const stops: Promise<never>[] = [];
	// Either stop abandons the stream: cancel it so the socket is released, not leaked.
	const cancel = (): void => {
		reader.cancel().catch(ignore);
	};
	if (options.idleTimeoutMs !== undefined) {
		stops.push(idleStop(options.idleTimeoutMs, releases, cancel));
	}
	if (options.signal !== undefined) stops.push(abortStop(options.signal, releases, cancel));
	try {
		return await Promise.race([...stops, reader.read()]); // stops first, as in untilAborted
	} finally {
		for (const release of releases) release();
	}
}

/** One buffer out of the chunks read so far. */
function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return merged;
}

/** The breach: cancel the rest, then either fail or keep exactly what still fits. */
async function overflowTail(
	reader: BodyReader,
	chunk: Uint8Array,
	room: number,
	maxBytes: number,
	options: CappedReadOptions,
): Promise<Uint8Array> {
	await reader.cancel().catch(ignore);
	if (options.overflow !== 'truncate') {
		throw options.onBreach?.(maxBytes) ?? bodyCapFailure(maxBytes);
	}
	return chunk.subarray(0, room);
}

/**
 * Read a body under a hard, STREAMED ceiling — THE one capped reader, shared by
 * `fetchBoundedText`, `fetchPinnedHop` and the external-services door. The body is
 * cancelled on breach (a hostile peer cannot feed the process past `maxBytes`), and
 * exactly `maxBytes` bytes is still a whole body. See CappedReadOptions for the
 * truncate mode, the idle limit and the abort signal.
 */
export async function readBytesCapped(
	response: Response,
	maxBytes: number,
	options: CappedReadOptions = {},
): Promise<CappedRead> {
	const reader = response.body?.getReader();
	if (reader === undefined) return { bytes: new Uint8Array(0), truncated: false };
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await readChunk(reader, options);
		if (done) return { bytes: concatChunks(chunks, total), truncated: false };
		if (total + value.byteLength > maxBytes) {
			chunks.push(await overflowTail(reader, value, maxBytes - total, maxBytes, options));
			return { bytes: concatChunks(chunks, maxBytes), truncated: true };
		}
		chunks.push(value);
		total += value.byteLength;
	}
}

// ---------------------------------------------------------------------------
// The job's signal and the text doors' options
// ---------------------------------------------------------------------------

/**
 * THE RUNNING JOB'S SIGNAL (media/job_scope.ts), composed with a call's own
 * deadline. Without it a background job that was stopped — or that blew its lane
 * deadline — went on holding the socket to its own timeout, because the abort could
 * not reach past the worker's first await (PERF-11). Composed, never substituted:
 * the transport's byte/time guarantees are the caller's, and the job's cancellation
 * is additional to them.
 */
function withJobSignal(own: AbortSignal, job: AbortSignal | undefined): AbortSignal {
	return job === undefined ? own : AbortSignal.any([own, job]);
}

export interface GuardedFetchOptions {
	/** Max response bytes read before abort (default 25 MiB). */
	maxBytes?: number;
	/** The TOTAL deadline, in ms — resolve, connect, headers and body (default 15s). */
	timeoutMs?: number;
	/**
	 * Extra fetch init (method/headers/body). Redirects are always refused. Through
	 * `fetchGuardedText` ONLY those three keys, the method GET or POST and the body a
	 * string or `URLSearchParams` — what the pinned hop can carry and re-send; anything
	 * else is refused (`request.invalid_data`), never silently dropped.
	 */
	init?: RequestInit;
	/**
	 * Fail over to the next vetted address only when the failure PROVES nothing was sent —
	 * the rule a POST always gets (`mayResend`) — for a GET too. For a caller whose provider
	 * counts requests (the geo services' one-a-second terms): a GET reset after it left would
	 * otherwise reach the provider a second time inside the caller's single slot.
	 */
	resendOnlyUnsent?: boolean;
}

const TEXT_MAX_BYTES = 25 * 1024 * 1024;
const TEXT_TIMEOUT_MS = 15_000;

// ---------------------------------------------------------------------------
// The socket pin
// ---------------------------------------------------------------------------

/** Fetch init with the Bun-only TLS field the socket pin needs. */
export interface PinnedFetchInit extends RequestInit {
	/** SNI + certificate identity, kept at the REAL host while the URL holds an IP. */
	tls?: { serverName?: string };
}

/** Throw `pin_failed` unless `target` now addresses exactly `address`. */
function assertPinned(target: URL, address: string, realHost: string): void {
	const landed = packAddress(unbracket(target.hostname));
	const expected = address.includes('%') ? null : packAddress(address);
	if (landed !== null && expected !== null && sameBytes(landed, expected)) return;
	throw ssrfRefusal(`ssrf: socket pin to ${address} did not take`, {
		reason: 'pin_failed',
		host: realHost,
		address,
	});
}

/**
 * THE socket pin — the one implementation, shared by `fetchPinnedHop` and the
 * external-services door. Points `target` at the VETTED address when its host is a
 * name, keeping the real host for SNI, certificate identity and the Host header;
 * an IP-literal host has nothing to rebind and is left as it is.
 *
 * It then CHECKS ITSELF: `target` must now address exactly `address` (compared as
 * packed bytes), or it throws `security.ssrf_blocked` reason `pin_failed`. The check
 * exists because the URL `hostname` setter fails SILENTLY — handed a value it will
 * not take (a zoned `[fe80::1%25eth0]`) it keeps the old name, and the request would
 * have gone out to the unvetted name, re-resolved, with nothing to say so.
 *
 * The TLS server name drops a trailing root dot (`example.org.` → `example.org`):
 * RFC 6066 §3 sends the HostName "without a trailing dot", and a server that picks
 * its certificate or vhost by SNI would otherwise answer for another name. The Host
 * header keeps the name as the URL wrote it (RFC 9110 allows the dot there).
 */
export function pinToVettedAddress(
	target: URL,
	address: string,
	headers: Headers,
	init: PinnedFetchInit,
): void {
	const realHost = target.hostname;
	if (isIP(unbracket(realHost)) === 0) {
		headers.set('Host', target.host);
		init.tls = { ...init.tls, serverName: realHost.replace(/\.$/, '') };
		target.hostname = isIP(address) === 6 ? `[${address}]` : address;
	}
	assertPinned(target, address, realHost);
}

// ---------------------------------------------------------------------------
// vetDownloadHop + followVettedDownload — the pinned-download hop loop
// ---------------------------------------------------------------------------

/**
 * One hop of a pinned download: the URL, and the VETTED addresses its socket may reach
 * (every one the name resolved to, in resolver order — never empty). The transport
 * tries them in order on a connect failure, as `fetchPinnedHop` does, and never
 * resolves the name itself.
 */
export interface DownloadHop {
	readonly url: URL;
	readonly addresses: readonly string[];
}

/** The longest URL a download hop may name (a presigned CDN URL is long; 8 KiB is ample). */
export const DOWNLOAD_HOP_MAX_URL = 8192;

/**
 * Vet ONE hop of a pinned download (OUTBOUND_SPEC §1, the pinned-download hop loop): the
 * `location` resolved against the hop that answered it (`base`; null for the first),
 * then its URL rules — https only on EVERY hop (the first included: the callers' origins
 * are fixed https, so a redirect can neither downgrade nor leave https), no credentials,
 * bounded length — then `assertPublicUrl`: the name resolved ONCE and EVERY address
 * vetted public. The answer carries the addresses the hop's socket may be pinned to,
 * so the transport never resolves the name again.
 */
export async function vetDownloadHop(
	location: string,
	base: URL | null,
	deps: GuardDeps = {},
): Promise<DownloadHop> {
	const url = URL.parse(location, base ?? undefined);
	const host = base?.host ?? 'unparseable';
	if (url === null) {
		throw ssrfRefusal('ssrf: download hop names no URL', { reason: 'bad_location', host });
	}
	downloadHopShape(url);
	const { addresses } = await assertPublicUrl(url.href, deps);
	return { url, addresses };
}

/** The URL rules of a download hop, or the shape refusal that names the broken one. */
function downloadHopShape(url: URL): void {
	const host = url.host;
	if (url.protocol !== 'https:') {
		throw ssrfRefusal(`ssrf: download hop is not https (${url.protocol})`, {
			reason: 'protocol',
			protocol: url.protocol,
			host,
		});
	}
	if (url.username !== '' || url.password !== '') {
		throw ssrfRefusal('ssrf: download hop carries credentials', { reason: 'credentials', host });
	}
	if (url.href.length > DOWNLOAD_HOP_MAX_URL) {
		throw ssrfRefusal('ssrf: download hop URL too long', { reason: 'url_too_long', host });
	}
}

/** The refusal of a download whose redirect chain did not end within `max` redirects. */
export function tooManyDownloadRedirects(url: URL, max: number): DedaloError {
	return ssrfRefusal(`ssrf: download still redirecting after ${max} redirects`, {
		reason: 'too_many_redirects',
		host: url.host,
	});
}

/**
 * Vets one hop of a pinned download. Production passes `vetDownloadHop`; a gate whose
 * hub is a LOOPBACK fixture passes one that admits exactly that origin and hands every
 * other location to `vetDownloadHop` — the redirect-to-forbidden-target legs rely on it.
 */
export type DownloadHopVetter = (location: string, base: URL | null) => Promise<DownloadHop>;

/** What one hop of a pinned download answered: the redirect to vet next, or the end of the chain. */
export type DownloadHopAnswer<T> = { readonly redirect: string } | { readonly done: T };

/** The most redirects a pinned download follows (hub → CDN and GitHub → asset host are one each). */
export const DOWNLOAD_MAX_REDIRECTS = 5;

/**
 * THE PINNED-DOWNLOAD HOP LOOP (OUTBOUND_SPEC §1; its two users are §5 sites): the start
 * URL and EVERY redirect it leads to is vetted (`vet`: https, no credentials, bounded,
 * then resolve-and-vet every address) BEFORE `sendHop` opens a socket for it, and the
 * hop handed to `sendHop` names the one address that socket must be pinned to. The
 * transport is the caller's (a GB file is streamed to disk, which no buffered door of
 * this guard does): `sendHop` sends ONE request, follows nothing, and answers the
 * `Location` unread — or the end of the chain. A chain longer than
 * `DOWNLOAD_MAX_REDIRECTS` is refused. Refusals throw `security.ssrf_blocked`.
 */
export async function followVettedDownload<T>(
	start: string,
	sendHop: (hop: DownloadHop) => Promise<DownloadHopAnswer<T>>,
	vet: DownloadHopVetter = vetDownloadHop,
): Promise<T> {
	let hop = await vet(start, null);
	for (let redirects = 0; ; redirects++) {
		const answer = await sendHop(hop);
		if ('done' in answer) return answer.done;
		if (redirects === DOWNLOAD_MAX_REDIRECTS) {
			throw tooManyDownloadRedirects(hop.url, DOWNLOAD_MAX_REDIRECTS);
		}
		hop = await vet(answer.redirect, hop.url);
	}
}

/**
 * The `Location` of a response that is a redirect to follow (301/302/303/307/308 with
 * one), else null — the same statuses `fetchPinnedHop` follows.
 */
export function downloadRedirectOf(status: number, headers: Headers): string | null {
	return REDIRECT_STATUSES.has(status) ? headers.get('location') : null;
}

/**
 * curl's report of one hop, on stdout: the status and, when the hop redirected, the
 * ABSOLUTE location curl would have followed.
 */
export const CURL_HOP_REPORT = '%{http_code} %{redirect_url}';

/**
 * curl's exit code when `-L --max-redirs 0` met a redirect. Measured (curl 8.x): the
 * redirect's BODY is not written — a resumed partial (`-C -`) is left untouched, and no
 * file is created — and `CURL_HOP_REPORT` still names the location.
 */
export const CURL_HOP_REDIRECTED = 47;

/**
 * curl's flags for ONE hop of a pinned download: the socket pinned to the vetted addresses
 * (`--resolve name:port:a1,a2…`, tried in order; an IP-literal host has nothing to
 * rebind), URL globbing OFF (`-g`: WHATWG keeps `[]` in a path and `{}` in a query, and
 * curl would otherwise expand a redirect to `/x[1-99999999]` into that many requests,
 * their bodies on stdout — review of 3c50e6c5ea, F1), no proxy
 * (a proxy would resolve the name itself, and the pin would be a fiction), and NO
 * redirect followed — so the only URL curl dials is the one the vetter passed (https
 * is the vetter's rule, on every hop) — `-L --max-redirs 0` makes a redirect exit
 * `CURL_HOP_REDIRECTED` with nothing written, where a bare request would write the
 * redirect's body into the file.
 */
export function curlDownloadHopArgs(hop: DownloadHop): string[] {
	const args = ['-g', '--noproxy', '*', '-L', '--max-redirs', '0', '-w', CURL_HOP_REPORT];
	const host = unbracket(hop.url.hostname);
	if (isIP(host) === 0) {
		const port = hop.url.port === '' ? '443' : hop.url.port;
		const addresses = hop.addresses.map((address) =>
			isIP(address) === 6 ? `[${address}]` : address,
		);
		args.push('--resolve', `${host}:${port}:${addresses.join(',')}`);
	}
	return args;
}

/**
 * What a curl hop (`curlDownloadHopArgs`) answered: the redirect to vet next (exit
 * `CURL_HOP_REDIRECTED`), else the end of the chain — `true` only for exit 0.
 */
export function curlDownloadHopAnswer(
	exitCode: number,
	report: string,
): DownloadHopAnswer<boolean> {
	if (exitCode !== CURL_HOP_REDIRECTED) return { done: exitCode === 0 };
	const location = report.trim().split(' ').slice(1).join(' ');
	if (location === '') {
		throw ssrfRefusal('ssrf: download hop redirected without a location', {
			reason: 'bad_location',
			host: 'unknown',
		});
	}
	return { redirect: location };
}

// ---------------------------------------------------------------------------
// fetchPinnedHop — one vetted, pinned request; the redirect handed back
// ---------------------------------------------------------------------------

/** One request of a hop-by-hop fetch. See `fetchPinnedHop`. */
export interface PinnedHopRequest {
	url: URL;
	method: 'GET' | 'POST';
	headers: Headers;
	/**
	 * Passed to the socket UNCHANGED: a `URLSearchParams` body is re-sendable on the
	 * next vetted address, and Bun sets the form content type from it.
	 */
	body?: string | URLSearchParams;
	/** Max response bytes read (see `overflow`). */
	maxBytes: number;
	/** The TOTAL deadline, in ms: resolve, connect, headers AND body. */
	timeoutMs: number;
	/** Fail (reason `idle`) when no body bytes flow for this long. Default: `timeoutMs`. */
	idleTimeoutMs?: number;
	/**
	 * Ignore the running job's stop signal. For a fetch SHARED by every job that
	 * asks at once (a coalesced robots.txt read): one stopped job must not fail it
	 * for the others. Its own deadline still bounds it.
	 */
	detachedFromJob?: boolean;
	/** A body over `maxBytes`: fail with `body_cap` (default) or keep the first `maxBytes`. */
	overflow?: 'error' | 'truncate';
	/**
	 * Asked once the status and headers are in: false cancels the body UNREAD
	 * (`bodySkipped`). Lets a caller refuse a wrong content type or an error page
	 * without paying for its bytes.
	 */
	acceptBody?: (status: number, headers: Headers) => boolean;
	/**
	 * Move on to the next vetted address only when the failure proves nothing was sent, for a
	 * GET as for a POST (see `GuardedFetchOptions.resendOnlyUnsent`). Default: a GET moves on
	 * after any connect-level failure.
	 */
	resendOnlyUnsent?: boolean;
}

/**
 * What the budget and the reader need of a request — shared by the pinned hop and
 * the unpinned transport (`fetchBoundedText`), so the two cannot drift apart.
 */
type HopLimits = Pick<
	PinnedHopRequest,
	'maxBytes' | 'timeoutMs' | 'idleTimeoutMs' | 'detachedFromJob' | 'overflow' | 'acceptBody'
>;

/** What one hop answered. */
export interface PinnedHopResponse {
	status: number;
	headers: Headers;
	/**
	 * The raw, unresolved `Location` of a 301/302/303/307/308 that carries one; null
	 * for every other answer — including 300, 304 and 305, which are not redirects to
	 * follow, and whose body is read like any other.
	 */
	location: string | null;
	bytes: Uint8Array;
	/** True when `overflow: 'truncate'` cut the body at `maxBytes`. */
	truncated: boolean;
	/** True when the body was cancelled unread (a redirect, or `acceptBody` said no). */
	bodySkipped: boolean;
}

/** Injectable seams for `fetchPinnedHop`. Production supplies none. */
export interface PinnedHopDeps extends GuardDeps {
	readonly fetch?: (url: string, init: PinnedFetchInit) => Promise<Response>;
}

/** The statuses whose `Location` is a redirect to follow (RFC 9110 §15.4). */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** The hop's clock and cancellation: the total deadline, composed with the job's signal. */
interface HopBudget {
	readonly signal: AbortSignal;
	/** A typed failure for `stage`, its reason read off which signal fired. */
	failure(stage: 'resolve' | 'connect' | 'body', cause: unknown): DedaloError;
	close(): void;
}

/** Why a hop gave up: our deadline, the job being stopped, or the network. */
function hopFailureReason(
	deadline: AbortSignal,
	job: AbortSignal | undefined,
): TransportFailureReason {
	if (deadline.aborted) return 'timeout';
	return job?.aborted === true ? 'aborted' : 'transport';
}

function openHopBudget(request: HopLimits): HopBudget {
	const deadline = new AbortController();
	const timer = setTimeout(() => deadline.abort(), request.timeoutMs);
	const job = request.detachedFromJob === true ? undefined : currentJobSignal();
	return {
		signal: withJobSignal(deadline.signal, job),
		failure: (stage, cause) => {
			const reason = hopFailureReason(deadline.signal, job);
			return new DedaloError('security.outbound_failed', {
				message: `hop ${stage} failed (${reason})`,
				coordinates: { reason, stage },
				cause,
			});
		},
		close: () => clearTimeout(timer),
	};
}

/** The request for ONE vetted address: a fresh URL and headers, pinned. */
function pinnedAttempt(
	request: PinnedHopRequest,
	vettedUrl: URL,
	address: string,
	signal: AbortSignal,
): { url: string; init: PinnedFetchInit } {
	const target = new URL(vettedUrl.toString());
	const headers = new Headers(request.headers);
	const init: PinnedFetchInit = { method: request.method, headers, redirect: 'manual', signal };
	if (request.body !== undefined) init.body = request.body;
	pinToVettedAddress(target, address, headers, init);
	return { url: target.toString(), init };
}

/**
 * The socket-open failures: the connection was never established, so not one byte of
 * the request left. Bun reports a refused connection as `ConnectionRefused` (measured,
 * Bun 1.4); the errno spellings cover the unreachable routes. A reset or a close
 * (`ECONNRESET`) is NOT here: it may come after the request was sent.
 */
const NOTHING_SENT_CODES: ReadonlySet<string> = new Set([
	'ConnectionRefused',
	'FailedToOpenSocket',
	'ECONNREFUSED',
	'EHOSTUNREACH',
	'ENETUNREACH',
	'EADDRNOTAVAIL',
]);

/**
 * May a failed attempt be sent AGAIN to the next vetted address? A GET always may
 * (idempotent) — unless the caller asked for `resendOnlyUnsent`, because its provider
 * counts requests and a second one is not free. A POST only when the failure proves
 * nothing was sent — RFC 9110 §9.2.2: a client must not automatically retry a
 * non-idempotent request, and a re-sent `transcribe` POST starts a second (billed) job.
 */
function mayResend(
	request: Pick<PinnedHopRequest, 'method' | 'resendOnlyUnsent'>,
	error: unknown,
): boolean {
	if (request.method === 'GET' && request.resendOnlyUnsent !== true) return true;
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === 'string' && NOTHING_SENT_CODES.has(code);
}

/**
 * Connect to the first vetted address that answers. A CONNECT-level failure (the
 * fetch rejected before any response) moves on to the next vetted address — a
 * dual-stack name whose AAAA is unreachable from this host must not fail when its A
 * works — but a POST (or a GET that asked for `resendOnlyUnsent`) only when nothing was
 * sent (`mayResend`). Never after an HTTP
 * answer: a 500 is the server speaking, not a dead route. Never after our own signal
 * fired: a deadline or a stopped job ends the hop.
 */
async function connectPinned(
	request: PinnedHopRequest,
	vetted: SafeUrlResult,
	budget: HopBudget,
	fetchImpl: NonNullable<PinnedHopDeps['fetch']>,
): Promise<Response> {
	let lastError: unknown;
	for (const address of vetted.addresses) {
		const attempt = pinnedAttempt(request, vetted.url, address, budget.signal);
		try {
			return await untilAborted(fetchImpl(attempt.url, attempt.init), budget.signal);
		} catch (error) {
			if (budget.signal.aborted || !mayResend(request, error)) {
				throw budget.failure('connect', error);
			}
			lastError = error;
		}
	}
	throw budget.failure('connect', lastError);
}

/** A 301/302/303/307/308 `Location`, or null. */
function redirectLocation(response: Response): string | null {
	return REDIRECT_STATUSES.has(response.status) ? response.headers.get('location') : null;
}

/** Read the body under the cap and the idle limit; a non-typed failure is `body`. */
async function readHopBody(
	request: HopLimits,
	response: Response,
	budget: HopBudget,
): Promise<CappedRead> {
	try {
		return await readBytesCapped(response, request.maxBytes, {
			overflow: request.overflow ?? 'error',
			idleTimeoutMs: request.idleTimeoutMs ?? request.timeoutMs,
			signal: budget.signal,
		});
	} catch (error) {
		if (error instanceof DedaloError) throw error; // body_cap / idle, already typed
		throw budget.failure('body', error);
	}
}

/**
 * The address check, INSIDE the hop's budget. The system resolver has no timeout of
 * its own, and a hop waiting on it may be holding its origin's pacing turn — so a
 * resolver that never answers, or a job that is stopped meanwhile, ends the hop like
 * any other stall (`resolve` stage). The lookup itself cannot be cancelled and is
 * left to finish; nothing waits on it. A refusal is the guard's, passed through.
 */
async function vetWithinBudget(
	request: PinnedHopRequest,
	budget: HopBudget,
	deps: PinnedHopDeps,
): Promise<SafeUrlResult> {
	try {
		return await untilAborted(assertPublicUrl(request.url.toString(), deps), budget.signal);
	} catch (error) {
		if (budget.signal.aborted) throw budget.failure('resolve', error);
		throw error;
	}
}

/** Turn the answer into a hop result: redirect / refused body handed back unread. */
async function readHopResponse(
	request: HopLimits,
	response: Response,
	budget: HopBudget,
): Promise<PinnedHopResponse> {
	const { status, headers } = response;
	const location = redirectLocation(response);
	const accepted = location === null && (request.acceptBody?.(status, headers) ?? true);
	if (!accepted) {
		await response.body?.cancel().catch(ignore);
		return {
			status,
			headers,
			location,
			bytes: new Uint8Array(0),
			truncated: false,
			bodySkipped: true,
		};
	}
	const { bytes, truncated } = await readHopBody(request, response, budget);
	return { status, headers, location: null, bytes, truncated, bodySkipped: false };
}

/**
 * ONE vetted request, the socket PINNED to the address that was vetted, and the
 * redirect handed back instead of followed. The primitive under a caller that
 * must follow redirects itself (the harvesting door, core/harvest/) — because a
 * redirect is a NEW target, and only the caller holds the policy (host allowlist,
 * robots, scheme) that each new target must pass again.
 *
 * The public-address check runs HERE, not in the caller, so this can never be
 * called on an unvetted target. And the connection goes to the vetted IP, not the
 * name (`pinToVettedAddress`, self-checked): re-resolving at connect time is exactly
 * the DNS-rebinding window. `fetchGuardedText` is this hop used ONCE, its redirect
 * refused.
 *
 * Bounded: a TOTAL deadline (`timeoutMs`, from the address check's DNS resolution
 * through the last body byte) composed with the running job's signal unless
 * `detachedFromJob`, an idle limit on the body, and a STREAMED byte ceiling. Every
 * failure is typed: `security.ssrf_blocked` for an address refusal,
 * `security.outbound_failed` with `reason` timeout | idle | aborted | transport (and
 * `stage` resolve | connect | body) for the wire, and `reason` body_cap for the
 * ceiling. A non-2xx status is RETURNED, not
 * thrown — for a harvester a 404 or a 403 is an answer the caller reports.
 */
export async function fetchPinnedHop(
	request: PinnedHopRequest,
	deps: PinnedHopDeps = {},
): Promise<PinnedHopResponse> {
	const budget = openHopBudget(request);
	try {
		const vetted = await vetWithinBudget(request, budget, deps);
		const response = await connectPinned(request, vetted, budget, deps.fetch ?? fetch);
		return await readHopResponse(request, response, budget);
	} finally {
		budget.close();
	}
}

// ---------------------------------------------------------------------------
// fetchGuardedText / fetchBoundedText — the single-call text doors
// ---------------------------------------------------------------------------

/**
 * The longest raw `Location` a redirect refusal carries. A Location is the PEER's text:
 * bounded so a hostile header cannot bloat the error. A caller that compares it (the
 * publication-host probe's one http→https upgrade) reads a cut value as a mismatch, so
 * the cap can only refuse more.
 */
const REDIRECT_LOCATION_MAX = 2048;

/**
 * A 3xx whose `Location` a single-call door will not follow, typed
 * (`security.outbound_failed`, coordinates `reason` redirect + `status`).
 *
 * The raw `Location` rides a field of its OWN (`location`), never the coordinates: the
 * coordinates are printed RAW into the operator's log line (`formatErrorLine`, ` k=v`
 * joined by spaces, no escaping), and a header value is the peer's text — it may carry
 * spaces, so `Location: /x reason=timeout status=200` would forge k=v pairs in the log, and
 * a legitimate presigned URL would write its signature there. Kept off the coordinates,
 * the Location reaches only a caller that ASKS for it (`refusedRedirectLocation`): one
 * that SAYS where it pointed (display-sanitised by that caller), or judges it under a
 * policy of its own and issues a NEW call through this same door (the publication-host
 * probe, OUTBOUND_SPEC §2) — the door itself never follows it.
 */
export class RedirectRefused extends DedaloError {
	/** The peer's raw `Location` (bounded) — NOT log-safe; never put it in coordinates. */
	readonly location: string;

	constructor(status: number, location: string) {
		super('security.outbound_failed', {
			message: `redirect refused (HTTP ${status})`,
			coordinates: { reason: 'redirect', status },
		});
		this.name = 'RedirectRefused';
		this.location = location.slice(0, REDIRECT_LOCATION_MAX);
	}
}

/** The raw `Location` a single-call door refused to follow, or null for any other failure. */
export function refusedRedirectLocation(error: unknown): string | null {
	return error instanceof RedirectRefused ? error.location : null;
}

/**
 * Only a 2xx body is worth reading: a text door throws on any other status, so an error
 * page is cancelled UNREAD (`bodySkipped`) — never paid for under the cap and the
 * deadline, and never able to turn `HTTP <n>` into a timeout or a body_cap.
 */
function successBodyOnly(status: number): boolean {
	return status >= 200 && status <= 299;
}

/** A non-2xx answer to a text fetch, typed. */
function httpStatusFailure(status: number): DedaloError {
	return new DedaloError('security.outbound_failed', {
		message: `HTTP ${status}`,
		coordinates: { status },
	});
}

/** The body of a 2xx answer as text; a redirect or any other status is a typed throw. */
function textOfAnswer(answer: PinnedHopResponse): string {
	if (answer.location !== null) throw new RedirectRefused(answer.status, answer.location);
	if (answer.status < 200 || answer.status > 299) throw httpStatusFailure(answer.status);
	return new TextDecoder().decode(answer.bytes);
}

/** A caller's init the pinned hop cannot carry — refused loudly, before any socket. */
function unsupportedInit(what: string): DedaloError {
	return new DedaloError('request.invalid_data', {
		message: `fetchGuardedText: ${what} is not supported (method GET/POST, headers, a string or URLSearchParams body)`,
	});
}

/** GET (the default) or POST; anything else throws. */
function textMethod(method: string | undefined): 'GET' | 'POST' {
	const normalized = (method ?? 'GET').toUpperCase();
	if (normalized === 'GET' || normalized === 'POST') return normalized;
	throw unsupportedInit(`method ${normalized}`);
}

/** No body, a string or `URLSearchParams` — passed through unchanged; anything else throws. */
function textBody(body: RequestInit['body']): string | URLSearchParams | undefined {
	if (body === undefined || body === null) return undefined;
	if (typeof body === 'string' || body instanceof URLSearchParams) return body;
	throw unsupportedInit(`body ${Object.prototype.toString.call(body)}`);
}

/** The init keys the pinned hop carries; any other (a signal, a redirect mode…) would be silently dropped. */
const CARRIED_INIT_KEYS: ReadonlySet<string> = new Set(['method', 'headers', 'body']);

/** Refuse, loudly, an init key the hop would otherwise drop without a word. */
function assertCarriedInit(init: RequestInit): void {
	const dropped = Object.keys(init).filter((key) => !CARRIED_INIT_KEYS.has(key));
	if (dropped.length > 0) throw unsupportedInit(`init ${dropped.join(', ')}`);
}

/** The pinned-hop request a `fetchGuardedText` call stands for. */
function guardedTextRequest(uri: string, options: GuardedFetchOptions): PinnedHopRequest {
	const init = options.init ?? {};
	assertCarriedInit(init);
	const request: PinnedHopRequest = {
		url: parseOutboundUrl(uri),
		method: textMethod(init.method),
		headers: new Headers(init.headers),
		maxBytes: options.maxBytes ?? TEXT_MAX_BYTES,
		timeoutMs: options.timeoutMs ?? TEXT_TIMEOUT_MS,
		acceptBody: successBodyOnly,
	};
	if (options.resendOnlyUnsent === true) request.resendOnlyUnsent = true;
	const body = textBody(init.body);
	if (body !== undefined) request.body = body;
	return request;
}

/**
 * THE PUBLIC-DESTINATION single-call text fetch: vetted, PINNED, bounded, no
 * redirect. It is `fetchPinnedHop` used once — the address check runs inside the hop,
 * the socket connects to the address that was vetted (a hostile resolver answering
 * "public" to the check and "127.0.0.1" to a second lookup gets no second lookup),
 * a TOTAL deadline covers resolve, connect and body, the job's signal is composed in,
 * and the body is read under the streamed ceiling (defaults 25 MiB, 15s).
 *
 * Every failure is typed: `security.ssrf_blocked` for an address refusal;
 * `security.outbound_failed` with `reason` redirect and its `status` (a 3xx with a
 * `Location`, thrown as `RedirectRefused`: the raw Location is read back with
 * `refusedRedirectLocation`, never from the log-printed coordinates). A redirect
 * re-chooses the target, so this door never follows one. A caller that must follow
 * redirects in general goes through the harvesting door (core/harvest/), which vets
 * every hop. The ONE narrower pattern (OUTBOUND_SPEC §2): a caller judges the refused
 * Location under a named policy of its own and makes a SECOND, fully re-vetted call
 * through this door to a URL it BUILT itself — the publication-host probe's one
 * http → https upgrade of the same URL, never a second hop. With `status` for any
 * other non-2xx (message
 * `HTTP <n>`, the error page cancelled unread), with `reason` timeout | aborted |
 * transport and its `stage`, or
 * body_cap. A method other than GET/POST, or a body other than a string or
 * `URLSearchParams`, is `request.invalid_data`, thrown before anything leaves.
 *
 * A caller whose destination is legitimately PRIVATE (an on-premise sidecar) must not
 * copy this to get the transport guarantees: it applies its own named address policy
 * and calls `fetchBoundedText` — the same transport core, without the address check
 * and without the pin (CARRY-14: the second copy is how six fetch sites ended up with
 * no timeout, no signal and no byte cap at all).
 */
export async function fetchGuardedText(
	uri: string,
	options: GuardedFetchOptions = {},
	deps: PinnedHopDeps = {},
): Promise<string> {
	return textOfAnswer(await fetchPinnedHop(guardedTextRequest(uri, options), deps));
}

/**
 * One place a caller that judged its own addresses may connect to: the URL (its host
 * already pinned, `pinToVettedAddress`) and the headers / TLS name of that pin.
 */
export interface JudgedTarget {
	readonly url: string;
	readonly init?: RequestInit;
}

/** The method the resend rule judges: a GET, or anything that may write. */
function resendMethodOf(init: RequestInit | undefined): 'GET' | 'POST' {
	return (init?.method ?? 'GET').toUpperCase() === 'GET' ? 'GET' : 'POST';
}

/**
 * Connect to a target the caller judged (no address policy here), inside the budget;
 * failures typed. Several targets are tried in order under `connectPinned`'s own rule:
 * the next one only on a connect failure, and for anything but a GET only when nothing
 * was sent.
 */
async function connectJudged(
	targets: readonly JudgedTarget[],
	init: RequestInit | undefined,
	budget: HopBudget,
): Promise<Response> {
	const method = resendMethodOf(init);
	let lastError: unknown;
	for (const target of targets) {
		try {
			// The real fetch honours `budget.signal` itself; there is no seam here for one
			// that would not, so no race is needed (or could be gated).
			return await fetch(target.url, {
				...init,
				...target.init,
				redirect: 'error',
				signal: budget.signal,
			});
		} catch (error) {
			if (budget.signal.aborted || !mayResend({ method }, error)) {
				throw budget.failure('connect', error);
			}
			lastError = error;
		}
	}
	throw budget.failure('connect', lastError);
}

/**
 * The transport half of `fetchGuardedText`, on a URL the CALLER has already judged —
 * the SAME core (`openHopBudget`, `readHopResponse`, the typed failures, the job's
 * signal, the streamed ceiling) minus the address check and minus the pin. It refuses
 * any 3xx: a redirect re-chooses the target, and the caller's policy was applied to
 * the target it chose (Bun's `redirect: 'error'` fails the connect; a 3xx that still
 * answers is a typed `status` failure).
 *
 * It applies NO address policy. Every caller must have applied one — see
 * `assertPublicUrl` for the public case and `isSafeLocalAsrUrl` for the
 * config-gated private-host exemption (outbound_fetch_tripwire censuses them). A caller
 * that resolved and judged a name itself passes EVERY judged address, in resolver order:
 * they are tried in turn (`connectJudged`), so a dual-stack name whose first address
 * nobody listens on still answers.
 */
export async function fetchBoundedText(
	target: string | readonly JudgedTarget[],
	options: GuardedFetchOptions = {},
): Promise<string> {
	const limits: HopLimits = {
		maxBytes: options.maxBytes ?? TEXT_MAX_BYTES,
		timeoutMs: options.timeoutMs ?? TEXT_TIMEOUT_MS,
		acceptBody: successBodyOnly,
	};
	const budget = openHopBudget(limits);
	try {
		const targets = typeof target === 'string' ? [{ url: target }] : target;
		const response = await connectJudged(targets, options.init, budget);
		return textOfAnswer(await readHopResponse(limits, response, budget));
	} finally {
		budget.close();
	}
}
