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
 * had (no stored bucket changes shape).
 *
 * Text that is not an address (`local`, `install`, `all`, a malformed forwarded hop) is
 * returned verbatim: it is the identity we were given, and grouping it would merge
 * callers we cannot tell apart. The caller still bounds the result's length.
 */

import { formatIpv4, packAddress } from './ip_address.ts';

/** IPv6 sources are bucketed by this many leading bits (an end site's /64). */
export const THROTTLE_IPV6_PREFIX_BITS = 64;

/** Without `[...]` brackets or a `%zone` suffix, lowercased. */
function stripDecorations(text: string): string {
	const unbracketed = text.startsWith('[') && text.endsWith(']') ? text.slice(1, -1) : text;
	const zone = unbracketed.indexOf('%');
	return (zone === -1 ? unbracketed : unbracketed.slice(0, zone)).toLowerCase();
}

/** `::ffff:0:0/96` → the IPv4 it maps, else null. */
function mappedIpv4(bytes: Uint8Array): Uint8Array | null {
	const isMapped =
		bytes.subarray(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
	return isMapped ? bytes.subarray(12) : null;
}

/** The /64 network as `v6:h:h:h:h::/64`. */
function ipv6Network(bytes: Uint8Array): string {
	const hextets: string[] = [];
	for (let at = 0; at < THROTTLE_IPV6_PREFIX_BITS / 8; at += 2)
		hextets.push((((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0)).toString(16));
	return `v6:${hextets.join(':')}::/${THROTTLE_IPV6_PREFIX_BITS}`;
}

/** The canonical throttle source for one caller address (see the module header). */
export function throttleSource(source: string): string {
	const bytes = packAddress(stripDecorations(source));
	if (bytes === null) return source;
	const ipv4 = bytes.length === 4 ? bytes : mappedIpv4(bytes);
	return ipv4 === null ? ipv6Network(bytes) : formatIpv4(ipv4);
}
