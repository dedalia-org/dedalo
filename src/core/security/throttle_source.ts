/**
 * The SOURCE axis of a throttle key — the unit of identity a caller cannot cheaply
 * multiply (RC delta audit 2026-11-27, the engine twin of RCD-25).
 *
 * An IPv4 address is roughly that unit. A single IPv6 address is not: an end site is
 * handed at least a /64, so its owner rotates the low 64 bits freely, and a throttle
 * keyed on the exact address hands out a fresh per-source AND source-global bucket on
 * every attempt — which is exactly the volume bound SEC-21 added, undone. IPv6 is
 * therefore keyed by its /64 network (`THROTTLE_IPV6_PREFIX_BITS`, the smallest
 * allocation an end site gets; the publication API's limiter uses the same default).
 *
 * The key is also CANONICAL: one address has many spellings (zero padding, `::`
 * elision, case, brackets, a `%zone`) and the dual-stack socket reports an IPv4 peer
 * as `::ffff:a.b.c.d` (or its hex twin). The bytes decide (`ip_address.ts`), so every
 * spelling is one bucket, and an IPv4-mapped address collapses to its dotted quad — the
 * same bucket that client gets on an IPv4 socket, and the SAME TEXT an IPv4 key always
 * had (no stored bucket changes shape). The NAT64 well-known prefix `64:ff9b::/96`
 * (RFC 6052) unwraps the same way: every address in it IS an IPv4 client reached through
 * a translator (on an IPv6-only SIIT-DC/NAT64 front, every IPv4 user), so keying it by
 * its /64 would put ALL of them in one source-global bucket — 100 failures from anyone
 * would lock every IPv4 user out. A network-specific translator prefix (incl. RFC 8215's
 * `64:ff9b:1::/48`) has an operator-chosen length the engine cannot know; it stays /64.
 *
 * A forwarded hop may carry the proxy's view of the client PORT (`a.b.c.d:port`,
 * `[v6]:port`): the port is dropped, or a caller changing its source port would get a
 * fresh bucket per attempt.
 *
 * Text that is not an address (`local`, `install`, `all`, a malformed forwarded hop) is
 * returned verbatim: it is the identity we were given, and grouping it would merge
 * callers we cannot tell apart. The caller still bounds the result's length.
 */

import { DedaloError } from '../errors/dedalo_error.ts';
import {
	extractRfc6052Ipv4,
	formatIpv4,
	packAddress,
	packCidr,
	packedInBlock,
} from './ip_address.ts';

/** IPv6 sources are bucketed by this many leading bits (an end site's /64). */
export const THROTTLE_IPV6_PREFIX_BITS = 64;

/** `a.b.c.d:port` — an IPv4 hop with the proxy's port appended. */
const IPV4_WITH_PORT = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/;
/** `[v6]` or `[v6]:port` — the bracketed host, port optional. */
const BRACKETED = /^\[([^\]]*)\](?::\d{1,5})?$/;

/** Without a port, `[...]` brackets or a `%zone` suffix, lowercased. */
function stripDecorations(text: string): string {
	const unbracketed = BRACKETED.exec(text)?.[1] ?? IPV4_WITH_PORT.exec(text)?.[1] ?? text;
	const zone = unbracketed.indexOf('%');
	return (zone === -1 ? unbracketed : unbracketed.slice(0, zone)).toLowerCase();
}

/** The /96 prefixes whose low 32 bits ARE the client's IPv4 (mapped, NAT64 well-known). */
const IPV4_CARRYING_PREFIXES = ['::ffff:0:0/96', '64:ff9b::/96'].map((cidr) => {
	const block = packCidr(cidr);
	if (block === null) {
		throw new DedaloError('internal.invariant', {
			message: `throttle_source: constant prefix ${cidr} does not parse`,
		});
	}
	return block;
});

/** `::ffff:0:0/96` / `64:ff9b::/96` → the IPv4 it carries, else null. */
function embeddedIpv4(bytes: Uint8Array): Uint8Array | null {
	const carries = IPV4_CARRYING_PREFIXES.some((block) => packedInBlock(bytes, block));
	return carries ? extractRfc6052Ipv4(bytes, 96) : null;
}

/** The /64 network as `v6:h:h:h:h::/64`. */
function ipv6Network(bytes: Uint8Array): string {
	const hextets: string[] = [];
	for (let at = 0; at < THROTTLE_IPV6_PREFIX_BITS / 8; at += 2)
		hextets.push((((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0)).toString(16));
	return `v6:${hextets.join(':')}::/${THROTTLE_IPV6_PREFIX_BITS}`;
}

/**
 * Is `source` a caller ADDRESS (any spelling `throttleSource` canonicalizes), as opposed
 * to a fallback token (`local`, `proxy-malformed`) or a malformed forwarded hop? Only an
 * address may key a SOURCE-GLOBAL bucket (RCY-161): a token is one constant for every
 * caller it stands for, so a bucket on it is one bucket for everybody.
 */
export function isAddressSource(source: string): boolean {
	return packAddress(stripDecorations(source)) !== null;
}

/** The canonical throttle source for one caller address (see the module header). */
export function throttleSource(source: string): string {
	const bytes = packAddress(stripDecorations(source));
	if (bytes === null) return source;
	const ipv4 = bytes.length === 4 ? bytes : embeddedIpv4(bytes);
	return ipv4 === null ? ipv6Network(bytes) : formatIpv4(ipv4);
}
