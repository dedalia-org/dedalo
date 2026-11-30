/**
 * A NUMBER-TYPED CONFIG KEY NEVER READS AS NaN (RC deep audit RCX-053, S2).
 *
 * `Number(readString('SESSION_TTL_SECONDS'))` bypassed readNumber's
 * non-finite fallback: `SESSION_TTL_SECONDS=7200   # 2h`, `3600s`, `12h` gave
 * NaN, and `x > NaN` / `NaN > 0` are false — idle expiry, the absolute session
 * cap and every login throttle silently OFF.
 *
 * Fixed at the ONE door (src/config/readers.ts): a catalog key of type
 * `number` resolves through readNumber whichever reader asks — readString
 * answers the same finite, clamped value as text — so no call site can read
 * the raw configured text of a number key. Proven by RUNTIME behaviour over
 * EVERY number-typed catalog key (derived from the catalog, not a hand list):
 * a garbage configured value reads, through both readers, as a finite number
 * equal to what readNumber gives the default.
 *
 * The security keys also carry clamps: a lockout of 0 or a window of -5 is
 * no throttle either.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import { seedProcessEnv, unsetProcessEnv } from '../../src/config/env.ts';
import { readNumber, readString } from '../../src/config/readers.ts';

const seeded: string[] = [];
const saved = new Map<string, string | undefined>();

function seed(key: string, value: string): void {
	if (!saved.has(key)) saved.set(key, process.env[key]);
	seedProcessEnv({ [key]: value });
	seeded.push(key);
}

afterEach(() => {
	for (const key of seeded) {
		const before = saved.get(key);
		if (before === undefined) unsetProcessEnv([key]);
		else seedProcessEnv({ [key]: before });
	}
	seeded.length = 0;
	saved.clear();
});

/** Every number-typed catalog key whose default is a plain finite number. */
function numberKeys(): string[] {
	return Object.entries(CONFIG_CATALOG)
		.filter(([, entry]) => entry.type === 'number' && typeof entry.default === 'number')
		.map(([key]) => key);
}

/** The catalog default of `key` after its declared clamp — what any garbage must read as. */
function clampedDefault(key: string): number {
	const entry = CONFIG_CATALOG[key as keyof typeof CONFIG_CATALOG] as {
		default: number;
		clamp?: { min?: number; max?: number };
	};
	let value = entry.default;
	if (entry.clamp?.min !== undefined) value = Math.max(entry.clamp.min, value);
	if (entry.clamp?.max !== undefined) value = Math.min(entry.clamp.max, value);
	return value;
}

describe('a number key reads as a finite number through every reader', () => {
	test('the census is not empty (the security keys are in it)', () => {
		const keys = numberKeys();
		for (const key of [
			'SESSION_TTL_SECONDS',
			'SESSION_ABSOLUTE_TTL_SECONDS',
			'LOGIN_MAX_ATTEMPTS',
			'LOGIN_ATTEMPT_WINDOW',
			'LOGIN_LOCKOUT_SECONDS',
			'LOGIN_ACCOUNT_MAX_ATTEMPTS',
			'LOGIN_SOURCE_MAX_ATTEMPTS',
			'PERMISSIONS_CACHE_TTL_SECONDS',
		]) {
			expect(keys).toContain(key);
		}
	});

	test('garbage configured → readString answers the readNumber of the default, as text', () => {
		const quiet = console.error;
		console.error = () => {};
		try {
			// No skip for a key ../private/.env pins: the seeded process value wins over the
			// file, so every garbage read must land on the CLAMPED CATALOG DEFAULT — a value
			// from the file winning (or the garbage leaking through) is red here.
			const exercised: string[] = [];
			for (const key of numberKeys()) {
				const expected = clampedDefault(key);
				for (const garbage of ['7200   # 2h', '3600s', '12h', '1_000', 'abc']) {
					seed(key, garbage);
					expect([key, garbage, readNumber(key)]).toEqual([key, garbage, expected]);
					expect([key, garbage, readString(key) === garbage]).toEqual([key, garbage, false]);
					expect([key, garbage, Number(readString(key))]).toEqual([key, garbage, expected]);
				}
				exercised.push(key); // only after its garbage loop ran
			}
			for (const key of [
				'SESSION_TTL_SECONDS',
				'LOGIN_MAX_ATTEMPTS',
				'PERMISSIONS_CACHE_TTL_SECONDS',
			]) {
				expect(exercised).toContain(key);
			}
		} finally {
			console.error = quiet;
		}
	});

	test('a well-formed configured value is read as itself (within its clamp)', () => {
		seed('LOGIN_MAX_ATTEMPTS', '7');
		expect(readNumber('LOGIN_MAX_ATTEMPTS')).toBe(7);
		expect(readString('LOGIN_MAX_ATTEMPTS')).toBe('7');
	});

	test('the security keys are clamped: no zero/negative throttle, no zero idle TTL', () => {
		for (const key of [
			'SESSION_TTL_SECONDS',
			'LOGIN_MAX_ATTEMPTS',
			'LOGIN_ATTEMPT_WINDOW',
			'LOGIN_LOCKOUT_SECONDS',
			'LOGIN_ACCOUNT_MAX_ATTEMPTS',
			'LOGIN_SOURCE_MAX_ATTEMPTS',
		]) {
			for (const value of ['0', '-5']) {
				seed(key, value);
				expect([key, value, readNumber(key) >= 1]).toEqual([key, value, true]);
				expect([key, value, Number(readString(key)) >= 1]).toEqual([key, value, true]);
			}
		}
		// 0 is the documented "off" for the absolute cap and the permissions TTL; never negative
		for (const key of ['SESSION_ABSOLUTE_TTL_SECONDS', 'PERMISSIONS_CACHE_TTL_SECONDS']) {
			seed(key, '-5');
			expect([key, readNumber(key)]).toEqual([key, 0]);
		}
	});
});
