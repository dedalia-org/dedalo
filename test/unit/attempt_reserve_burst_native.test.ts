/**
 * A BURST GETS NO MORE GUESSES THAN THE CAP (RC deep audit RCX-132).
 *
 * The recovery-code cap and the login throttle were check, await the Argon2
 * verify, then record. Every request that arrived before the first verify
 * settled passed the check — a burst of B concurrent guesses got B verifies per
 * issued code (or per throttle window), and a match still wrote after another
 * request had burnt the entry. Now every attempt is RESERVED in one synchronous
 * step before the verify, and a verified code is CONSUMED (one DELETE …
 * RETURNING) before anything is written.
 *
 * Each case fires the burst concurrently and puts the RIGHT secret LAST: under
 * the old flow it verified and won; under the cap it is refused and nothing is
 * written.
 *
 * Situation: the ACL identity fixture's non-admin account on the suite DB.
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { readNumber } from '../../src/config/readers.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { ARGON2_OPTIONS } from '../../src/core/security/argon2_params.ts';
import { login } from '../../src/core/security/auth.ts';
import {
	confirmPasswordReset,
	requestPasswordReset,
} from '../../src/core/security/password_reset.ts';
import {
	__test,
	buildAccountThrottleKey,
	buildSourceThrottleKey,
	buildThrottleKey,
	clearAttempts,
	destroyUserSessions,
	isThrottled,
	LOGIN_MAX_ATTEMPTS,
	LOGIN_SOURCE_MAX_ATTEMPTS,
	recordFailedAttempt,
	SESSION_DB_PATH,
	storePasswordReset,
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
const NEW_PASSWORD = 'Burst-Replaced-Passw0rd-77!';
const CODE = '24681357';
const LOGIN_IP = '198.51.100.120';

let storedBefore = '';

async function storedHash(): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT string->'dd133'->0->>'value' AS hash FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`,
		[ACL_NON_ADMIN_USER_ID],
	)) as { hash: string | null }[];
	return rows[0]?.hash ?? null;
}

async function setPassword(hash: string): Promise<void> {
	await sql.unsafe(
		`UPDATE matrix_users SET string = COALESCE(string, '{}'::jsonb) || jsonb_build_object('dd133', $2::text::jsonb)
		  WHERE section_tipo = 'dd128' AND section_id = $1`,
		[ACL_NON_ADMIN_USER_ID, JSON.stringify([{ id: 1, lang: 'lg-nolan', value: hash }])],
	);
}

function freshResetId(): string {
	return crypto.randomUUID().replaceAll('-', '');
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

async function settled(promises: Promise<unknown>[]): Promise<PromiseSettledResult<unknown>[]> {
	return await quietly(() => Promise.allSettled(promises));
}

beforeAll(async () => {
	await assertTestDatabase('attempt_reserve_burst_native');
	await installAclIdentityFixture();
	storedBefore = await Bun.password.hash(PASSWORD, ARGON2_OPTIONS);
});

afterEach(async () => {
	await setPassword(storedBefore);
	destroyUserSessions(ACL_NON_ADMIN_USER_ID);
	clearAttempts(buildThrottleKey('login', USERNAME, LOGIN_IP));
	clearAttempts(buildAccountThrottleKey('login', USERNAME));
	clearAttempts(buildSourceThrottleKey('login', LOGIN_IP));
});

afterAll(async () => {
	await removeAclIdentityFixture();
});

describe('a recovery code: at most DEDALO_PWRESET_MAX_ATTEMPTS verifies, however concurrent', () => {
	test('a burst from distinct sources, the right code last → refused, nothing written', async () => {
		await setPassword(storedBefore);
		const resetId = freshResetId();
		storePasswordReset(
			resetId,
			ACL_NON_ADMIN_USER_ID,
			await Bun.password.hash(CODE, ARGON2_OPTIONS),
			600,
		);
		const cap = readNumber('DEDALO_PWRESET_MAX_ATTEMPTS');
		// The guesses that reached the Argon2 verify of THIS code's hash.
		const codeHash = __test.loadPasswordReset(resetId)?.codeHash;
		const realVerify = Bun.password.verify.bind(Bun.password);
		const verify = spyOn(Bun.password, 'verify').mockImplementation((plain, hash, algorithm) =>
			realVerify(plain, hash, algorithm),
		);
		const burst = Array.from({ length: cap * 3 }, (_, index) =>
			confirmPasswordReset(
				resetId,
				index === cap * 3 - 1 ? CODE : String(10_000_000 + index),
				NEW_PASSWORD,
				`203.0.113.${index + 1}`, // a fresh source per guess: only the code cap bounds it
			),
		);
		const results = await settled(burst);
		const verifiesOfThisCode = verify.mock.calls.filter((call) => call[1] === codeHash).length;
		verify.mockRestore();
		expect(verifiesOfThisCode).toBe(cap);
		expect(results.every((result) => result.status === 'rejected')).toBe(true);
		expect(await storedHash()).toBe(storedBefore);
		expect(__test.loadPasswordReset(resetId)).toBeNull();
	}, 30_000);

	test('two concurrent RIGHT codes: exactly one consumes the entry and writes', async () => {
		await setPassword(storedBefore);
		const resetId = freshResetId();
		storePasswordReset(
			resetId,
			ACL_NON_ADMIN_USER_ID,
			await Bun.password.hash(CODE, ARGON2_OPTIONS),
			600,
		);
		const results = await settled([
			confirmPasswordReset(resetId, CODE, NEW_PASSWORD, '203.0.113.201'),
			confirmPasswordReset(resetId, CODE, NEW_PASSWORD, '203.0.113.202'),
		]);
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
		expect(await storedHash()).not.toBe(storedBefore);
	}, 30_000);
});

describe('a login: at most LOGIN_MAX_ATTEMPTS verifies per (username, source) window', () => {
	test('a burst of wrong passwords, the right one last → refused, no session', async () => {
		await setPassword(storedBefore);
		const burst = Array.from({ length: LOGIN_MAX_ATTEMPTS * 2 }, (_, index) =>
			login(
				USERNAME,
				index === LOGIN_MAX_ATTEMPTS * 2 - 1 ? PASSWORD : `Wrong-${index}-xx`,
				LOGIN_IP,
			),
		);
		const results = await settled(burst);
		const opened = results.filter(
			(result) => result.status === 'fulfilled' && (result.value as { ok: boolean }).ok,
		);
		expect(opened).toHaveLength(0);
	}, 30_000);

	test('control: alone, the right password logs in and gives its reservation back', async () => {
		await setPassword(storedBefore);
		const result = await quietly(() => login(USERNAME, PASSWORD, LOGIN_IP));
		expect(result.ok).toBe(true);
		const rows = (await import('../../src/core/security/session_store.ts')).isThrottled(
			buildSourceThrottleKey('login', LOGIN_IP),
			1,
		);
		expect(rows).toBe(false);
	});
});

describe('RCX-137 — the anonymous reset request is bounded per source, cheaply', () => {
	const FLOOD_IP = '203.0.113.250';
	const sourceKey = buildSourceThrottleKey('pwreset_req', FLOOD_IP);

	afterEach(() => clearAttempts(sourceKey));

	test('a source over its bucket gets the generic answer with NO Argon2 and no identifier bucket', async () => {
		for (let i = 0; i < LOGIN_SOURCE_MAX_ATTEMPTS; i++) recordFailedAttempt(sourceKey);
		const verify = spyOn(Bun.password, 'verify');
		const identifier = `zz-flood-${crypto.randomUUID()}`;
		const answer = await quietly(() => requestPasswordReset(identifier, FLOOD_IP));
		const verifies = verify.mock.calls.length;
		verify.mockRestore();
		expect(typeof answer.reset_id).toBe('string');
		expect(verifies).toBe(0);
		expect(isThrottled(buildThrottleKey('pwreset_req', identifier, FLOOD_IP), 1)).toBe(false);
	});

	test('control: under the bucket a request counts against the source (rotating identifiers cannot dodge it)', async () => {
		await quietly(() => requestPasswordReset(`zz-flood-${crypto.randomUUID()}`, FLOOD_IP));
		expect(isThrottled(sourceKey, 1)).toBe(true);
	});

	test('the residue GC on every recorded attempt is an index search, not a table scan', () => {
		const { Database } = require('bun:sqlite') as typeof import('bun:sqlite');
		const db = new Database(SESSION_DB_PATH, { readonly: true });
		try {
			const plan = db
				.query('EXPLAIN QUERY PLAN DELETE FROM login_attempts WHERE attempted_at < ?')
				.all(0) as { detail: string }[];
			const detail = plan.map((row) => row.detail).join(' | ');
			expect(detail).toContain('USING');
			expect(detail).not.toMatch(/^SCAN login_attempts$/);
		} finally {
			db.close();
		}
	});
});
