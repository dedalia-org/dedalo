/**
 * The rate limiter's bucket key — the unit of identity an attacker cannot cheaply multiply.
 *
 * An IPv4 address is roughly that unit. A single IPv6 address is not: an end site is handed
 * at least a /64 (often a /56 or /48), so the low 64 bits are free for its owner to rotate,
 * and a limiter keyed on the exact address hands out one fresh bucket — and one map entry —
 * per request (audit 2026-11-27, RCD-25). IPv6 is therefore keyed by its first
 * `RATE_LIMIT_IPV6_PREFIX` bits (default 64, the smallest allocation an end site gets).
 *
 * The key is also CANONICAL: one address has many spellings (zero-padding, `::`
 * compression, case, brackets, a `%zone`, an IPv4 peer reported as `::ffff:a.b.c.d` by a
 * dual-stack socket), and each spelling must not be its own bucket. IPv4-mapped addresses
 * collapse to the dotted quad, so a v4 client is one bucket whichever socket family saw it.
 *
 * Text that is not an address (the `anonymous` fallback, a malformed forwarded entry the
 * trusted proxy wrote) is kept verbatim: it is the identity we were given, and inventing a
 * grouping for it would merge callers we cannot tell apart from callers we can.
 */

const HEXTET = /^[0-9a-f]{1,4}$/;
const DOTTED_QUAD = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** `a.b.c.d` → its four octets, or null when any part is not 0..255. */
function parseIpv4(text: string): number[] | null {
	const match = DOTTED_QUAD.exec(text);
	if (!match) return null;
	const octets = match.slice(1).map(Number);
	return octets.every((octet) => octet <= 255) ? octets : null;
}

/** One `:`-separated run of groups → hextets; a dotted IPv4 tail counts as two. */
function parseGroups(run: string, allowIpv4Tail: boolean): number[] | null {
	if (run === '') return [];
	const groups = run.split(':');
	const tail = groups[groups.length - 1] ?? '';
	const tailOctets = allowIpv4Tail && tail.includes('.') ? parseIpv4(tail) : null;
	if (tailOctets) groups.pop();
	if (!groups.every((group) => HEXTET.test(group))) return null;
	const hextets = groups.map((group) => Number.parseInt(group, 16));
	if (tailOctets)
		hextets.push(tailOctets[0]! * 256 + tailOctets[1]!, tailOctets[2]! * 256 + tailOctets[3]!);
	return hextets;
}

/** Lowercase, without `[...]` brackets or a `%zone` suffix. */
function stripDecorations(text: string): string {
	const unbracketed = text.startsWith('[') && text.endsWith(']') ? text.slice(1, -1) : text;
	const zone = unbracketed.indexOf('%');
	return (zone === -1 ? unbracketed : unbracketed.slice(0, zone)).toLowerCase();
}

/** Any IPv6 spelling → its eight hextets, or null when it is not an IPv6 address. */
export function parseIpv6(text: string): number[] | null {
	const halves = stripDecorations(text).split('::');
	if (halves.length > 2) return null;

	const head = parseGroups(halves[0] ?? '', halves.length === 1);
	const tail = halves.length === 2 ? parseGroups(halves[1] ?? '', true) : [];
	if (!head || !tail) return null;

	const missing = 8 - head.length - tail.length;
	const compressed = halves.length === 2;
	if (compressed ? missing < 1 : missing !== 0) return null;
	return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

/** `::ffff:a.b.c.d` (either spelling) → the dotted quad it maps, else null. */
function mappedIpv4(hextets: number[]): string | null {
	const isMapped = hextets.slice(0, 5).every((hextet) => hextet === 0) && hextets[5] === 0xffff;
	if (!isMapped) return null;
	const [high = 0, low = 0] = hextets.slice(6);
	return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

/** Zero every bit after `prefix` and render the network as `v6:h:h:h:h:h:h:h:h/prefix`. */
function ipv6Network(hextets: number[], prefix: number): string {
	const masked = hextets.map((hextet, index) => {
		const keep = Math.min(16, Math.max(0, prefix - index * 16));
		return keep === 0 ? 0 : hextet & (0xffff << (16 - keep)) & 0xffff;
	});
	return `v6:${masked.map((hextet) => hextet.toString(16)).join(':')}/${prefix}`;
}

/** The canonical bucket key for one caller identity (see the module header). */
export function rateLimitKey(ip: string, ipv6Prefix: number): string {
	const zoneAt = ip.indexOf('%');
	const bare = zoneAt === -1 ? ip : ip.slice(0, zoneAt);
	const ipv4 = parseIpv4(bare);
	if (ipv4) return ipv4.join('.');

	const hextets = bare.includes(':') ? parseIpv6(bare) : null;
	if (!hextets) return ip;

	return mappedIpv4(hextets) ?? ipv6Network(hextets, ipv6Prefix);
}
