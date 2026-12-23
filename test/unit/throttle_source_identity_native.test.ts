/**
 * THE ENGINE THROTTLE'S SOURCE AXIS IS AN ADDRESS, NOT A SPELLING (RC delta audit
 * 2026-11-27, residual of RCD-25 in the engine's own login / password-reset throttle).
 *
 * `buildThrottleKey` (per-(identity, source)) and `buildSourceThrottleKey`
 * (source-global, SEC-21's volume bound) used to key the source by its raw lowercased
 * text. One IPv6 end site holds at least a /64, so a caller rotating the low 64 bits
 * got a FRESH per-source and source-global bucket on every attempt; one address had
 * many spellings, each its own bucket; and a dual-stack socket's `::ffff:a.b.c.d` was
 * a different bucket from the same client seen as `a.b.c.d`. Only the account-global
 * bucket still held.
 *
 * Measured by OUTCOME on the store: the attempts `login` / `password_reset` record are
 * replayed through the real builders and the real `isThrottled`, and the lockout must
 * trip whichever address of the /64 (or spelling, or socket family) each one came from.
 * Pure (session sqlite only, every key it touches cleared after).
 */

import { afterEach, describe, expect, test } from 'bun:test';
import {
	buildSourceThrottleKey,
	buildThrottleKey,
	clearAttempts,
	isThrottled,
	LOGIN_MAX_ATTEMPTS,
	LOGIN_SOURCE_MAX_ATTEMPTS,
	recordFailedAttempt,
} from '../../src/core/security/session_store.ts';

const touched = new Set<string>();
function fail(key: string): void {
	touched.add(key);
	recordFailedAttempt(key);
}
afterEach(() => {
	for (const key of touched) clearAttempts(key);
	touched.clear();
});

/**
 * The i-th address of one /64 (documentation prefix), low 64 bits rotated — ALL of
 * them, the 5th hextet (bits 64-79) included, so a prefix longer than /64 (/80, /96…)
 * leaves rotatable bits and splits the buckets.
 */
const inOne64 = (i: number): string =>
	`2001:db8:7a:b1:${[i * 0x9e37, i, i * 7, i * 13].map((n) => (n & 0xffff).toString(16)).join(':')}`;

describe('source-global bucket (SEC-21) survives IPv6 rotation inside a /64', () => {
	test('rotating usernames AND addresses of one /64 trips the source lockout', () => {
		expect(LOGIN_SOURCE_MAX_ATTEMPTS).toBeGreaterThan(1);
		for (let i = 1; i <= LOGIN_SOURCE_MAX_ATTEMPTS; i++) {
			// exactly what `login` records on an unknown account
			fail(buildThrottleKey('login', `zz-rotated-${i}`, inOne64(i)));
			fail(buildSourceThrottleKey('login', inOne64(i)));
		}
		// a never-used address of the same /64
		const next = buildSourceThrottleKey('login', inOne64(LOGIN_SOURCE_MAX_ATTEMPTS + 1));
		expect(isThrottled(next, LOGIN_SOURCE_MAX_ATTEMPTS)).toBe(true);
	});

	test('every one of the low 64 bits is rotatable; bit 63 is not (exactly /64)', () => {
		const base = buildSourceThrottleKey('login', '2001:db8:7a:b1::1');
		for (let bit = 0; bit < 64; bit++) {
			// flip bit `bit` of the interface id (bits 64..127 of the address)
			const hextet = 7 - (bit >> 4);
			const groups = [0x2001, 0xdb8, 0x7a, 0xb1, 0, 0, 0, 1];
			groups[hextet] = (groups[hextet] ?? 0) ^ (1 << (bit & 15));
			const ip = groups.map((n) => n.toString(16)).join(':');
			expect(buildSourceThrottleKey('login', ip)).toBe(base);
		}
		// bit 63 (the lowest network bit) moves the bucket
		expect(buildSourceThrottleKey('login', '2001:db8:7a:b0::1')).not.toBe(base);
	});

	test('a different /64 is a different source (no over-merge)', () => {
		for (let i = 1; i <= LOGIN_SOURCE_MAX_ATTEMPTS; i++)
			fail(buildSourceThrottleKey('login', inOne64(i)));
		expect(
			isThrottled(buildSourceThrottleKey('login', '2001:db8:7a:b2::1'), LOGIN_SOURCE_MAX_ATTEMPTS),
		).toBe(false);
		expect(
			isThrottled(buildSourceThrottleKey('login', '2001:db8:7b:b1::1'), LOGIN_SOURCE_MAX_ATTEMPTS),
		).toBe(false);
	});
});

describe('per-(identity, source) buckets survive IPv6 rotation inside a /64', () => {
	for (const namespace of ['login', 'pwreset_req', 'pwreset_verify'] as const) {
		test(`${namespace}: one identity, rotating addresses of one /64, trips`, () => {
			for (let i = 1; i <= LOGIN_MAX_ATTEMPTS; i++)
				fail(buildThrottleKey(namespace, 'zz-victim', inOne64(i)));
			expect(isThrottled(buildThrottleKey(namespace, 'zz-victim', inOne64(999)))).toBe(true);
			// another identity from the same /64 keeps its own bucket
			expect(isThrottled(buildThrottleKey(namespace, 'zz-other', inOne64(999)))).toBe(false);
		});
	}
});

describe('one address = one bucket, whatever its spelling or socket family', () => {
	test('IPv6 spellings collapse', () => {
		const spellings = [
			'2001:db8::1',
			'2001:DB8::1',
			'2001:0db8:0000:0000:0000:0000:0000:0001',
			'2001:db8:0:0:0:0:0:1',
			'[2001:db8::1]',
			'2001:db8::1%en0',
		];
		const keys = new Set(spellings.map((ip) => buildSourceThrottleKey('login', ip)));
		expect(keys.size).toBe(1);
	});

	test('IPv4-mapped (dotted and hex) collapses to the dotted quad', () => {
		for (const ip of ['::ffff:203.0.113.9', '::FFFF:cb00:7109', '0:0:0:0:0:ffff:203.0.113.9']) {
			expect(buildSourceThrottleKey('login', ip)).toBe('login|src|203.0.113.9');
			expect(buildThrottleKey('login', 'alice', ip)).toBe('login|pair|alice|203.0.113.9');
		}
		expect(buildSourceThrottleKey('login', '::ffff:203.0.113.10')).not.toBe(
			buildSourceThrottleKey('login', '203.0.113.9'),
		);
	});

	test('NAT64 well-known 64:ff9b::/96 unwraps to the IPv4 client (no shared bucket)', () => {
		for (const ip of ['64:ff9b::203.0.113.9', '64:FF9B::cb00:7109', '64:ff9b:0:0:0:0:cb00:7109'])
			expect(buildSourceThrottleKey('login', ip)).toBe('login|src|203.0.113.9');
		// a flood from one translated client must not lock out another
		for (let i = 1; i <= LOGIN_SOURCE_MAX_ATTEMPTS; i++)
			fail(buildSourceThrottleKey('login', '64:ff9b::198.51.100.7'));
		expect(
			isThrottled(
				buildSourceThrottleKey('login', '64:ff9b::198.51.100.7'),
				LOGIN_SOURCE_MAX_ATTEMPTS,
			),
		).toBe(true);
		expect(
			isThrottled(
				buildSourceThrottleKey('login', '64:ff9b::198.51.100.8'),
				LOGIN_SOURCE_MAX_ATTEMPTS,
			),
		).toBe(false);
		// only the /96 — a neighbour outside it is plain IPv6
		expect(buildSourceThrottleKey('login', '64:ff9b:0:1::1')).toBe('login|src|v6:64:ff9b:0:1::/64');
		expect(buildSourceThrottleKey('login', '64:ff9b::1:0:0:1')).toBe(
			'login|src|v6:64:ff9b:0:0::/64',
		);
	});

	test('a forwarded hop carrying the client port is the address', () => {
		expect(buildSourceThrottleKey('login', '203.0.113.9:5678')).toBe('login|src|203.0.113.9');
		expect(buildThrottleKey('login', 'alice', '203.0.113.9:1')).toBe(
			'login|pair|alice|203.0.113.9',
		);
		const v6 = buildSourceThrottleKey('login', '2001:db8::1');
		for (const ip of ['[2001:db8::1]:443', '[2001:db8::2]:50000', '[2001:db8::1%en0]:8'])
			expect(buildSourceThrottleKey('login', ip)).toBe(v6);
		expect(buildSourceThrottleKey('login', '[::ffff:203.0.113.9]:80')).toBe(
			'login|src|203.0.113.9',
		);
	});

	test('a mapped-address flood trips the same bucket as its IPv4 twin', () => {
		for (let i = 1; i <= LOGIN_SOURCE_MAX_ATTEMPTS; i++)
			fail(buildSourceThrottleKey('login', i % 2 ? '::ffff:198.51.100.4' : '198.51.100.4'));
		expect(
			isThrottled(buildSourceThrottleKey('login', '198.51.100.4'), LOGIN_SOURCE_MAX_ATTEMPTS),
		).toBe(true);
	});
});

describe('what stays verbatim', () => {
	// SEC7-067 gave the pair key its own tag, so username 'src' or 'acct' never reaches
	// the source-global or the account-global bucket.
	test('IPv4 keys keep their shape, one tag per dimension', () => {
		expect(buildSourceThrottleKey('login', '203.0.113.9')).toBe('login|src|203.0.113.9');
		expect(buildThrottleKey('pwreset_req', 'Bob@X.org', '203.0.113.9')).toBe(
			'pwreset_req|pair|bob@x.org|203.0.113.9',
		);
		expect(buildSourceThrottleKey('login', '203.0.113.9')).not.toBe(
			buildSourceThrottleKey('login', '203.0.113.10'),
		);
		expect(buildThrottleKey('login', 'src', '203.0.113.9')).not.toBe(
			buildSourceThrottleKey('login', '203.0.113.9'),
		);
	});

	test('non-address sources are the identity we were given (bounded as before)', () => {
		for (const text of [
			'local',
			'all',
			'install',
			'proxy-malformed',
			'127.0.0.01',
			'1.2.3.4::',
			'1.2.3.4:',
			'1.2.3.4:123456',
			'[local]:80',
		])
			expect(buildSourceThrottleKey('login', text)).toBe(`login|src|${text}`);
		const huge = `${'f'.repeat(300)}:1`;
		expect(buildSourceThrottleKey('login', huge).length).toBeLessThan(200);
	});
});
