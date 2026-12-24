/**
 * RCY-326 — a boolean config key holds exactly `true` or `false`; anything else
 * refuses the boot, naming the key.
 *
 * The engine reads its boolean keys at ~50 sites spelled three ways
 * (`=== 'true'`, `!== 'true'`, `!== 'false'`). For `TRUE`, `1`, `yes` or an empty
 * default-true key those spellings DISAGREE, so one value switched a feature on
 * at one site and off at another. The check sits at the VALUE, once, at config
 * build (src/config/config.ts → assertBooleanConfigValues).
 *
 * Legs: the census over every catalog boolean through an injected reader; the
 * real boot (a child process importing config.ts) refusing a non-canonical value
 * and booting on a canonical one. Mutation-checked: the boot leg goes red when
 * the call is removed from config.ts, the census legs when the '' allowance
 * stops looking at the default.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import {
	assertBooleanConfigValues,
	assertChoiceConfigValues,
	ConfigBooleanRefusal,
	ConfigValueRefusal,
	readString,
} from '../../src/config/readers.ts';

const REPO = join(import.meta.dir, '..', '..');
const BOOLEANS = Object.entries(CONFIG_CATALOG).filter(([, entry]) => entry.type === 'boolean');
const DEFAULT_TRUE = BOOLEANS.filter(([, entry]) => entry.default === true).map(([key]) => key);
const DEFAULT_FALSE = BOOLEANS.filter(([, entry]) => entry.default === false).map(([key]) => key);

/** A reader that sets only `key` to `value`. */
const only =
	(key: string, value: string) =>
	(asked: string): string | undefined =>
		asked === key ? value : undefined;

function refusalFor(key: string, value: string): ConfigBooleanRefusal | null {
	try {
		assertBooleanConfigValues(only(key, value));
		return null;
	} catch (error) {
		if (error instanceof ConfigBooleanRefusal) return error;
		throw error;
	}
}

describe('RCY-326 — boolean values are exactly true or false', () => {
	test('the catalog has booleans of both defaults (the legs below are not vacuous)', () => {
		expect(DEFAULT_TRUE.length).toBeGreaterThan(0);
		expect(DEFAULT_FALSE.length).toBeGreaterThan(0);
	});

	test('nothing set, and exact true/false, pass for every boolean key', () => {
		expect(() => assertBooleanConfigValues(() => undefined)).not.toThrow();
		for (const [key] of BOOLEANS) {
			expect(refusalFor(key, 'true')).toBeNull();
			expect(refusalFor(key, 'false')).toBeNull();
		}
	});

	test('TRUE, 1, yes, on, " true" refuse for every boolean key, naming it', () => {
		for (const [key] of BOOLEANS) {
			for (const value of ['TRUE', 'True', '1', '0', 'yes', 'on', ' true', 'false ']) {
				const refusal = refusalFor(key, value);
				expect(refusal?.key).toBe(key);
				expect(refusal?.message).toContain(key);
			}
		}
	});

	test("'' is the default for a default-false key, and refuses on a default-true key", () => {
		for (const key of DEFAULT_FALSE) expect(refusalFor(key, '')).toBeNull();
		for (const key of DEFAULT_TRUE) {
			const refusal = refusalFor(key, '');
			expect(refusal?.empty).toBe(true);
			expect(refusal?.message).toContain('EMPTY');
		}
	});

	test('the real boot: config.ts refuses DEDALO_DEV_MODE=TRUE and boots on =true', () => {
		const boot = (value: string) =>
			Bun.spawnSync(
				['bun', '-e', "await import('./src/config/config.ts'); console.log('BOOTED')"],
				{
					cwd: REPO,
					env: { ...process.env, DEDALO_DEV_MODE: value },
					stdout: 'pipe',
					stderr: 'pipe',
				},
			);
		const refused = boot('TRUE');
		expect(refused.exitCode).not.toBe(0);
		expect(refused.stderr.toString()).toContain(
			"Config key 'DEDALO_DEV_MODE' must be exactly true or false",
		);
		expect(refused.stdout.toString()).not.toContain('BOOTED');
		const booted = boot('true');
		expect(booted.stdout.toString()).toContain('BOOTED');
	}, 60_000);
});

describe('a closed-choice key: an empty line is its default, a value outside the set refuses the boot', () => {
	/** What the boot check says with `key` set to `value`, and what the key then reads as. */
	function bootWith(key: string, value: string): { refused: string | null; reads: string } {
		const previous = process.env[key];
		process.env[key] = value;
		try {
			assertChoiceConfigValues();
			return { refused: null, reads: readString(key) };
		} catch (error) {
			if (!(error instanceof ConfigValueRefusal)) throw error;
			return { refused: error.key, reads: '' };
		} finally {
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
		}
	}

	// RDA-946: the manual called every other value harmless. RDA-1057: another users section
	// moved the protections of the accounts and left the accounts in dd128, unprotected.
	for (const [key, byDefault] of [
		['DEDALO_RAG_EMBEDDING_EGRESS', 'address'],
		['DEDALO_RAG_LLM_EGRESS', 'address'],
		['DEDALO_SECTION_USERS_TIPO', 'dd128'],
	] as const) {
		test(key, () => {
			expect(bootWith(key, '')).toEqual({ refused: null, reads: byDefault });
			expect(bootWith(key, byDefault)).toEqual({ refused: null, reads: byDefault });
			expect(bootWith(key, 'test1').refused).toBe(key);
		});
	}
});
