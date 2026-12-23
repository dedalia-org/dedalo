/**
 * ARGON2 PARAMETERS ARE SERVER-OWNED (owner ruling D4, 2026-11-30 — RC deep
 * audit RCX-025, S1).
 *
 * `Bun.password.verify` pays whatever cost a stored PHC string declares. Before
 * this gate a self-service save could store `$argon2id$v=19$m=65536,t=4000000000,…`
 * as the caller's own dd133, and every ANONYMOUS login for that username then ran
 * a verify that never ended (or allocated GiBs), holding the shared work pool —
 * and no failure was ever counted, because recordFailure runs after the verify.
 *
 * The contract proven here, each leg by RUNTIME behaviour (never by spelling):
 *   1. VERIFY is bounded before it runs: a value above ARGON2_VERIFY_CEILING, or
 *      one the parser cannot read whole, is `malformed` / COST_OUT_OF_BOUND and
 *      returns in milliseconds — the hostile hashes below would take seconds to
 *      hours if handed to Bun.
 *   2. LOGIN against such a stored value is the wrong-password refusal, counted
 *      against the throttle.
 *   3. WRITE refuses any hash not at the policy's exact parameters — the
 *      save door (validation.password_policy rule hash_parameters) and the
 *      replay door (tool.snapshot_credential_unrestorable) — and stores nothing.
 *   4. A policy hash round-trips; a bounded non-policy hash (PHP-era t=4) is
 *      rehashed at the next login.
 *
 * Situation: the ACL identity fixture's non-admin account on the marked suite DB.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { type DedaloError, isDedaloError } from '../../src/core/errors/index.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { gateReplayedValue } from '../../src/core/section/record/write_value_gates.ts';
import {
	ARGON2_OPTIONS,
	ARGON2_VERIFY_CEILING,
	argon2VerifyCostBounded,
	isPolicyArgon2Hash,
	needsPasswordRehash,
	parseArgon2Params,
} from '../../src/core/security/argon2_params.ts';
import { LOGIN_FAILED_MESSAGE, login } from '../../src/core/security/auth.ts';
import {
	COST_OUT_OF_BOUND,
	HASH_PARAMETERS_RULE,
	verifyStoredPassword,
} from '../../src/core/security/password_hash.ts';
import {
	buildAccountThrottleKey,
	buildSourceThrottleKey,
	buildThrottleKey,
	clearAttempts,
	isThrottled,
} from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	ACL_NON_ADMIN_USER_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const USERNAME = 'zzacl_reader';
const PASSWORD = 'Conforming-Passw0rd-2017!';
const IP = '198.51.100.201';

/** A REAL hash of PASSWORD with its parameter segment replaced — Bun would run it. */
let policyHash = '';
function withParams(params: string): string {
	return policyHash.replace(/\$m=\d+,t=\d+,p=\d+\$/, `$${params}$`);
}

/** The hostile shapes, each one Bun would honour (seconds to hours, or GiBs). */
const HOSTILE = (): string[] => [
	withParams(`m=65536,t=${ARGON2_VERIFY_CEILING.timeCost * 50},p=1`),
	withParams(`m=${ARGON2_VERIFY_CEILING.memoryCost * 8},t=1,p=1`),
	withParams('m=65536,t=4000000000,p=1'),
	withParams(`m=65536,t=1,p=${ARGON2_VERIFY_CEILING.parallelism * 4}`),
	// a shape the parser does not read whole is unbounded by construction
	policyHash.replace('$m=', '$keyid=x,m='),
];

async function setStoredPassword(value: string): Promise<void> {
	const rows = (await sql.unsafe(
		`UPDATE matrix_users
		    SET string = COALESCE(string, '{}'::jsonb) || jsonb_build_object('dd133', $2::text::jsonb)
		  WHERE section_tipo = 'dd128' AND section_id = $1 RETURNING section_id`,
		[ACL_NON_ADMIN_USER_ID, JSON.stringify([{ id: 1, lang: 'lg-nolan', value }])],
	)) as unknown[];
	expect(rows).toHaveLength(1);
}

async function readStoredPassword(): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT string->'dd133'->0->>'value' AS value FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`,
		[ACL_NON_ADMIN_USER_ID],
	)) as { value: string | null }[];
	return rows[0]?.value ?? null;
}

function clearThrottle(): void {
	clearAttempts(buildThrottleKey('login', USERNAME, IP));
	clearAttempts(buildAccountThrottleKey('login', USERNAME));
	clearAttempts(buildSourceThrottleKey('login', IP));
}

async function quietly<T>(run: () => Promise<T>): Promise<T> {
	const [warn, error] = [console.warn, console.error];
	console.warn = () => {};
	console.error = () => {};
	try {
		return await run();
	} finally {
		console.warn = warn;
		console.error = error;
	}
}

const REPO_ROOT = new URL('../..', import.meta.url).pathname;

async function saveOwnPassword(
	value: string,
	door: { importsStoredCredential?: true } = {},
): Promise<unknown> {
	return await saveComponentData({
		componentTipo: 'dd133',
		sectionTipo: 'dd128',
		sectionId: ACL_NON_ADMIN_USER_ID,
		lang: 'lg-nolan',
		changedData: [{ action: 'set_data', value: [{ id: 1, value, lang: 'lg-nolan' }] }],
		userId: ACL_NON_ADMIN_USER_ID,
		...door,
	}).then(
		(result) => result,
		(error: unknown) => error,
	);
}

beforeAll(async () => {
	await assertTestDatabase('argon2_cost_bound_native');
	await installAclIdentityFixture();
	policyHash = await Bun.password.hash(PASSWORD, ARGON2_OPTIONS);
});

afterAll(async () => {
	clearThrottle();
	await removeAclIdentityFixture();
});

describe('the predicates agree with the producer', () => {
	test('what this system hashes is the policy, and is bounded', () => {
		expect(isPolicyArgon2Hash(policyHash)).toBe(true);
		expect(argon2VerifyCostBounded(policyHash)).toBe(true);
		expect(needsPasswordRehash(policyHash)).toBe(false);
		expect(parseArgon2Params(policyHash)).toEqual({
			variant: 'argon2id',
			version: 19,
			memoryCost: ARGON2_OPTIONS.memoryCost,
			timeCost: ARGON2_OPTIONS.timeCost,
			parallelism: 1,
		});
	});

	test('the hashes an install legitimately carries are bounded, and rehashed (D4: either direction)', () => {
		for (const legacy of [withParams('m=65536,t=4,p=1'), withParams('m=65536,t=2,p=1')]) {
			expect([legacy, argon2VerifyCostBounded(legacy)]).toEqual([legacy, true]);
			expect([legacy, isPolicyArgon2Hash(legacy)]).toEqual([legacy, false]);
			expect([legacy, needsPasswordRehash(legacy)]).toEqual([legacy, true]);
		}
	});

	test('every hostile shape is out of bound and never asks for a rehash', () => {
		for (const hostile of HOSTILE()) {
			expect([hostile, argon2VerifyCostBounded(hostile)]).toEqual([hostile, false]);
			expect([hostile, needsPasswordRehash(hostile)]).toEqual([hostile, false]);
		}
	});
});

describe('VERIFY is bounded before it runs', () => {
	test('a hostile stored hash is malformed/COST_OUT_OF_BOUND, in milliseconds', async () => {
		for (const hostile of HOSTILE()) {
			const started = performance.now();
			const check = await verifyStoredPassword(PASSWORD, hostile);
			const elapsed = performance.now() - started;
			expect([hostile, check]).toEqual([
				hostile,
				{ outcome: 'malformed', code: COST_OUT_OF_BOUND },
			]);
			// Handed to Bun the first two take seconds each and the third forever.
			expect([hostile, elapsed < 50]).toEqual([hostile, true]);
		}
	}, 10_000);

	test('control: a bounded PHP-era hash still verifies', async () => {
		const phpEra = await Bun.password.hash(PASSWORD, { ...ARGON2_OPTIONS, timeCost: 4 });
		expect(await verifyStoredPassword(PASSWORD, phpEra)).toEqual({ outcome: 'match' });
	});
});

describe('LOGIN against a hostile stored hash', () => {
	test('the wrong-password refusal, counted against every throttle bucket, without running the hostile cost', async () => {
		await setStoredPassword(withParams(`m=65536,t=${ARGON2_VERIFY_CEILING.timeCost * 50},p=1`));
		clearThrottle();
		expect(isThrottled(buildAccountThrottleKey('login', USERNAME), 1)).toBe(false);
		const started = performance.now();
		const result = await quietly(() => login(USERNAME, PASSWORD, IP));
		expect(result).toEqual({ ok: false, message: LOGIN_FAILED_MESSAGE });
		// one decoy verify, not the stored hash's years
		expect(performance.now() - started).toBeLessThan(3_000);
		// one failure recorded on each bucket (a threshold of 1 trips on it)
		expect(isThrottled(buildAccountThrottleKey('login', USERNAME), 1)).toBe(true);
		expect(isThrottled(buildSourceThrottleKey('login', IP), 1)).toBe(true);
		expect(isThrottled(buildThrottleKey('login', USERNAME, IP), 1)).toBe(true);
		clearThrottle();
	}, 10_000);
});

describe('WRITE refuses a hash not at the policy', () => {
	test('the save door: validation.password_policy rule hash_parameters, nothing stored', async () => {
		await setStoredPassword(policyHash);
		for (const foreign of [
			...HOSTILE(),
			withParams('m=65536,t=4,p=1'),
			policyHash.replace('$argon2id$', '$argon2i$'),
			policyHash.replace('$v=19$', '$v=16$'),
		]) {
			for (const door of [{}, { importsStoredCredential: true as const }]) {
				const outcome = await saveOwnPassword(foreign, door);
				expect([foreign, isDedaloError(outcome)]).toEqual([foreign, true]);
				expect([foreign, (outcome as DedaloError).code]).toEqual([
					foreign,
					'validation.password_policy',
				]);
				expect([foreign, (outcome as DedaloError).details]).toEqual([
					foreign,
					{ rule: HASH_PARAMETERS_RULE },
				]);
				expect(await readStoredPassword()).toBe(policyHash);
			}
		}
	});

	test('the replay door refuses it too (TM restore / bulk revert)', async () => {
		for (const foreign of [...HOSTILE(), withParams('m=65536,t=4,p=1')]) {
			const error = await gateReplayedValue('component_password', 'dd133', [
				{ id: 1, value: foreign, lang: 'lg-nolan' },
			]).then(
				() => null,
				(e: unknown) => e,
			);
			expect([foreign, (error as DedaloError | null)?.code]).toEqual([
				foreign,
				'tool.snapshot_credential_unrestorable',
			]);
		}
	});

	test('a policy hash on an INTERACTIVE save is refused, rule prehashed, nothing stored (SEC7-064)', async () => {
		await setStoredPassword(policyHash);
		// the hash of a one-letter password: what the policy could never see
		const weak = await Bun.password.hash('x', ARGON2_OPTIONS);
		const outcome = await saveOwnPassword(weak);
		expect(isDedaloError(outcome)).toBe(true);
		expect((outcome as DedaloError).code).toBe('validation.password_policy');
		expect((outcome as DedaloError).details).toEqual({ rule: 'prehashed' });
		expect(await readStoredPassword()).toBe(policyHash);
	});

	test('only the CSV import executor declares importsStoredCredential', async () => {
		const setters: string[] = [];
		let scanned = 0;
		for (const root of ['src', 'tools']) {
			for await (const file of new Bun.Glob(`${root}/**/*.ts`).scan({ cwd: REPO_ROOT })) {
				scanned++;
				const source = await Bun.file(`${REPO_ROOT}/${file}`).text();
				if (/importsStoredCredential\s*:/.test(source)) setters.push(file);
			}
		}
		expect(scanned).toBeGreaterThan(500);
		expect(setters).toEqual(['src/core/tools/import_csv_execute.ts']);
	});

	test('control: a policy hash round-trips through both stored-value doors (import, replay)', async () => {
		const fresh = await Bun.password.hash('Another-Passw0rd-2024!', ARGON2_OPTIONS);
		const saved = await saveOwnPassword(fresh, { importsStoredCredential: true });
		expect(isDedaloError(saved)).toBe(false);
		expect(await readStoredPassword()).toBe(fresh);
		const image = [{ id: 1, value: fresh, lang: 'lg-nolan' }];
		expect(await gateReplayedValue('component_password', 'dd133', image)).toBe(image);
	});
});

describe('a bounded non-policy hash is rewritten at the next login (D4)', () => {
	test('PHP-era t=4 → the policy, same password', async () => {
		const phpEra = await Bun.password.hash(PASSWORD, { ...ARGON2_OPTIONS, timeCost: 4 });
		await setStoredPassword(phpEra);
		clearThrottle();
		const result = await quietly(() => login(USERNAME, PASSWORD, IP));
		expect(result.ok).toBe(true);
		// the rehash is started inside the login and not awaited: wait for it
		let stored: string | null = phpEra;
		for (let i = 0; i < 100 && stored === phpEra; i++) {
			await Bun.sleep(20);
			stored = await readStoredPassword();
		}
		expect(isPolicyArgon2Hash(stored)).toBe(true);
		expect((await verifyStoredPassword(PASSWORD, stored as string)).outcome).toBe('match');
		clearThrottle();
	}, 10_000);
});
