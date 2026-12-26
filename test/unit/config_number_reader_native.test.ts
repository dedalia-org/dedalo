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
 *
 * And a TIMEOUT longer than a JS timer can wait (2147483647 ms) refuses the boot
 * (owner ruling T-4, 2026-12-24): the timer fired at once, so "no limit" meant "cancel now".
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import { seedProcessEnv, unsetProcessEnv } from '../../src/config/env.ts';
import { assertTimerConfigValues, readNumber, readString } from '../../src/config/readers.ts';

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

const MAX_TIMER_MS = 2_147_483_647;
type NumberEntry = { timerUnit?: 'ms' | 's'; clamp?: { max?: number }; doc?: string };
const NUMBER_ENTRIES = Object.entries(CONFIG_CATALOG)
	.filter(([, entry]) => entry.type === 'number')
	.map(([key, entry]): [string, NumberEntry] => [key, entry]);
const TIMER_KEYS = NUMBER_ENTRIES.filter(([, entry]) => entry.timerUnit !== undefined);
const timerLimit = (entry: NumberEntry): number =>
	entry.timerUnit === 's' ? Math.floor(MAX_TIMER_MS / 1000) : MAX_TIMER_MS;

/** A duration that arms no timer: it is compared with the clock, or its budget is capped. */
const NOT_A_TIMER: Readonly<Record<string, string>> = {
	DEDALO_BACKUP_VERIFY_SECONDS_PER_GB: 'a rate; backup.ts caps the budget it computes',
	DEDALO_EXTERNAL_BREAKER_COOLDOWN_MS: 'compared with the clock',
	DEDALO_EXTERNAL_SOFT_TTL_MS: 'compared with the clock',
	DEDALO_SLOW_QUERY_MS: 'a threshold over a measured duration',
	DEDALO_SLOW_REQUEST_MS: 'a threshold over a measured duration',
	DIFFUSION_RUNNER_STUB_DELAY_MS: 'a test seam',
	LOGIN_LOCKOUT_SECONDS: 'compared with the clock',
	MEDIA_TREE_BOOT_BUDGET_MS: 'compared with the clock',
	PERMISSIONS_CACHE_TTL_SECONDS: 'compared with the clock',
	SESSION_ABSOLUTE_TTL_SECONDS: 'compared with the clock',
	SESSION_TTL_SECONDS: 'compared with the clock',
	SESSION_WARNING_SECONDS: 'compared with the clock',
	TM_COUNT_CACHE_TTL_MS: 'compared with the clock',
};

describe('a timeout longer than a timer can wait refuses the boot (T-4)', () => {
	test('every key named or described as a wait declares its unit, or is a named exemption', () => {
		const looksLikeAWait = /_MS$|_S$|TIMEOUT|DEADLINE|SECONDS|LIMIT_TIME$/;
		const undeclared = NUMBER_ENTRIES.filter(
			([key, entry]) => looksLikeAWait.test(key) && entry.timerUnit === undefined,
		).map(([key]) => key);
		expect(undeclared.filter((key) => !(key in NOT_A_TIMER))).toEqual([]);
		// no stale exemption: each still names an undeclared key
		expect(Object.keys(NOT_A_TIMER).filter((key) => !undeclared.includes(key))).toEqual([]);
		expect(TIMER_KEYS.length).toBeGreaterThan(10);
	});

	test('one unit past the limit refuses, naming the key and the limit; the limit itself passes', () => {
		for (const [key, entry] of TIMER_KEYS) {
			const limit = timerLimit(entry);
			seed(key, String(limit));
			expect(() => assertTimerConfigValues()).not.toThrow();
			expect(readNumber(key)).toBeLessThanOrEqual(limit);
			seed(key, String(limit + 1));
			// A key whose clamp is under the limit can never pass it: it reads as its clamp.
			if ((entry.clamp?.max ?? Number.POSITIVE_INFINITY) <= limit) {
				expect(readNumber(key)).toBe(entry.clamp?.max ?? -1);
			} else {
				expect(() => assertTimerConfigValues()).toThrow(
					new RegExp(`'${key}' is longer than a timer can wait.* ${limit} `),
				);
			}
			unsetProcessEnv([key]);
		}
	});

	// A key config.ts itself never reads: only the boot check can refuse it.
	test('the real boot refuses, naming the key', () => {
		const boot = Bun.spawnSync(['bun', '-e', "await import('./src/config/config.ts')"], {
			cwd: new URL('../..', import.meta.url).pathname,
			env: { ...process.env, DEDALO_RAG_PROVIDER_TIMEOUT: String(MAX_TIMER_MS) },
			stdout: 'pipe',
			stderr: 'pipe',
		});
		expect(boot.exitCode).not.toBe(0);
		expect(boot.stderr.toString()).toContain("Config key 'DEDALO_RAG_PROVIDER_TIMEOUT'");
		expect(boot.stderr.toString()).toContain('is 2147483 seconds');
	}, 60_000);
});

describe('a value that is no number is said, once per process (OQ-1)', () => {
	test('two reads of the key print one line that names it and not the value', () => {
		const KEY = 'DEDALO_RAG_CONTEXT_TOKEN_BUDGET';
		const reader = Bun.spawnSync(
			[
				'bun',
				'-e',
				`const { readNumber } = await import('./src/config/readers.ts'); readNumber('${KEY}'); readNumber('${KEY}')`,
			],
			{
				cwd: join(import.meta.dir, '../..'),
				env: { ...process.env, [KEY]: '7 thousand' },
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);
		expect(reader.exitCode).toBe(0);
		const said = reader.stderr
			.toString()
			.split('\n')
			.filter((line) => line.includes(KEY));
		expect(said).toHaveLength(1);
		expect(said[0]).toContain('is not a number');
		expect(said[0]).not.toContain('7 thousand');
	}, 60_000);
});
