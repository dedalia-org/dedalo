/**
 * A MALFORMED ARGON2 STORED VALUE AT LOGIN (owner ruling LP-Q8, 2026-11-27;
 * WC-2026-11-27-login-malformed-argon2-refused).
 *
 * `auth.ts` verifies only values that start with `$argon2` — but a value can
 * start so and still not be a hash Bun can read (a hand-edited row, a cut
 * restore, a broken import): `Bun.password.verify` then THROWS
 * (PASSWORD_INVALID_ENCODING / _UNSUPPORTED_ALGORITHM / _WEAK_PARAMETERS), and
 * the login used to answer an internal error. The ruling: refuse it as a wrong
 * password — the same ambiguous sentence, counted against the throttle, at the
 * same cost — and say on the SERVER which account it is (by id), never the
 * stored value.
 *
 * Situation: the ACL identity fixture's non-admin account (zzacl_reader) on the
 * marked suite database; its dd133 is set per case and removed after.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { ARGON2_OPTIONS } from '../../src/core/security/argon2_params.ts';
import { LOGIN_FAILED_MESSAGE, login } from '../../src/core/security/auth.ts';
import { COST_OUT_OF_BOUND, verifyStoredPassword } from '../../src/core/security/password_hash.ts';
import {
	buildAccountThrottleKey,
	buildSourceThrottleKey,
	buildThrottleKey,
	clearAttempts,
	isThrottled,
	LOGIN_ACCOUNT_MAX_ATTEMPTS,
} from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { createRequestContext, handleRequest } from '../../src/server.ts';
import {
	ACL_NON_ADMIN_USER_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const USERNAME = 'zzacl_reader';
const PASSWORD = 'Conforming-Passw0rd-2017!';
const TYPED = 'zz-typed-password-8812';
/** Three ways a `$argon2…` value is no hash Bun reads — one per Bun refusal code. */
const MALFORMED = [
	'$argon2id$garbage',
	'$argon2',
	'$argon2id$v=19$m=65536,t=2,p=1$AAAA$BBBB',
] as const;

/** Every throttle key an attempt from `ip` touches — cleared after each case. */
const usedIps = new Set<string>();
function clearThrottle(): void {
	clearAttempts(buildAccountThrottleKey('login', USERNAME));
	for (const ip of usedIps) {
		clearAttempts(buildThrottleKey('login', USERNAME, ip));
		clearAttempts(buildSourceThrottleKey('login', ip));
	}
	usedIps.clear();
}
let nextIp = 1;
function freshIp(): string {
	const ip = `198.51.100.${nextIp++ % 250}`;
	usedIps.add(ip);
	return ip;
}

async function setStoredPassword(value: string | null): Promise<void> {
	if (value === null) {
		await sql.unsafe(
			`UPDATE matrix_users SET string = string - 'dd133' WHERE section_tipo = 'dd128' AND section_id = $1`,
			[ACL_NON_ADMIN_USER_ID],
		);
		return;
	}
	const rows = (await sql.unsafe(
		`UPDATE matrix_users
		    SET string = COALESCE(string, '{}'::jsonb) || jsonb_build_object('dd133', $2::text::jsonb)
		  WHERE section_tipo = 'dd128' AND section_id = $1 RETURNING section_id`,
		[ACL_NON_ADMIN_USER_ID, JSON.stringify([{ id: 1, lang: 'lg-nolan', value }])],
	)) as unknown[];
	// FLOOR: the scratch account exists and took the value.
	expect(rows).toHaveLength(1);
}

/** What `run` printed to console.error / console.warn. */
async function captured(run: () => Promise<unknown>): Promise<string[]> {
	const lines: string[] = [];
	const [warn, error] = [console.warn, console.error];
	console.warn = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
	console.error = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
	try {
		await run();
	} finally {
		console.warn = warn;
		console.error = error;
	}
	return lines;
}

/** The login deny rows written above `base` for the fixture account. */
async function denyCauses(base: number): Promise<string[]> {
	const rows = (await sql.unsafe(
		`SELECT misc->'dd551'->0->'value'->>'cause' AS cause
		   FROM matrix_activity
		  WHERE section_tipo = 'dd542' AND section_id > $1
		    AND misc->'dd551'->0->'value'->>'username' = $2
		    AND misc->'dd551'->0->'value'->>'result' = 'deny'
		  ORDER BY section_id`,
		[base, USERNAME],
	)) as { cause: string }[];
	return rows.map((row) => row.cause);
}

async function activityHighWater(): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT COALESCE(MAX(section_id), 0) AS id FROM matrix_activity WHERE section_tipo = 'dd542'`,
	)) as { id: unknown }[];
	return Number(rows[0]?.id);
}

let activityBase = 0;

beforeAll(async () => {
	await assertTestDatabase('login_malformed_hash_native');
	await installAclIdentityFixture();
	activityBase = await activityHighWater();
}, 60_000);

afterEach(async () => {
	clearThrottle();
	await setStoredPassword(null);
});

afterAll(async () => {
	// the deny rows this file wrote
	await sql.unsafe(
		`DELETE FROM matrix_activity
		  WHERE section_tipo = 'dd542' AND section_id > $1
		    AND misc->'dd551'->0->'value'->>'username' = $2`,
		[activityBase, USERNAME],
	);
	await removeAclIdentityFixture();
});

describe('verifyStoredPassword — the one verify of a stored value', () => {
	test('match, mismatch, and malformed — it never throws', async () => {
		const hash = await Bun.password.hash(PASSWORD, ARGON2_OPTIONS);
		expect(await verifyStoredPassword(PASSWORD, hash)).toEqual({ outcome: 'match' });
		expect(await verifyStoredPassword('wrong', hash)).toEqual({ outcome: 'mismatch' });
		const codes: string[] = [];
		for (const value of MALFORMED) {
			const result = await verifyStoredPassword(PASSWORD, value);
			expect([value, result.outcome]).toEqual([value, 'malformed']);
			if (result.outcome === 'malformed') codes.push(result.code);
		}
		// A shape the cost parser cannot read whole never reaches Bun (D4,
		// RCX-025: unbounded by construction); one it reads keeps Bun's own
		// refusal code — never its message, never the value.
		expect(codes).toEqual([COST_OUT_OF_BOUND, COST_OUT_OF_BOUND, 'PASSWORD_WEAK_PARAMETERS']);
	});
});

describe('a malformed $argon2 stored value at login (owner ruling LP-Q8)', () => {
	test('refused exactly like a wrong password; the server log names the account id, never the value', async () => {
		// the reference refusal: a wrong password against a real hash, same account
		await setStoredPassword(await Bun.password.hash(PASSWORD, ARGON2_OPTIONS));
		const wrong = await login(USERNAME, TYPED, freshIp());
		expect(wrong).toEqual({ ok: false, message: LOGIN_FAILED_MESSAGE });

		for (const value of MALFORMED) {
			await setStoredPassword(value);
			const base = await activityHighWater();
			let outcome: unknown = null;
			const lines = await captured(async () => {
				outcome = await login(USERNAME, TYPED, freshIp());
			});
			// (a) resolves — no throw — to the wrong-password answer, byte for byte
			expect([value, outcome]).toEqual([value, wrong]);
			// (b) the server says which account, by id — not the value, not what was typed
			const line = lines.find((entry) => entry.includes(`dd128/${ACL_NON_ADMIN_USER_ID}`));
			expect([value, line !== undefined]).toEqual([value, true]);
			const log = lines.join('\n');
			expect(log).not.toContain(value);
			expect(log).not.toContain('$argon2');
			expect(log).not.toContain(TYPED);
			// (c) an audit row for the attempt, as for any denied login
			expect([value, await denyCauses(base)]).toEqual([value, ['Malformed stored password hash']]);
		}
	});

	test('it counts against the throttle: enough malformed attempts lock the account', async () => {
		await setStoredPassword(MALFORMED[0]);
		const accountKey = buildAccountThrottleKey('login', USERNAME);
		expect(isThrottled(accountKey, LOGIN_ACCOUNT_MAX_ATTEMPTS)).toBe(false);
		await captured(async () => {
			for (let i = 0; i < LOGIN_ACCOUNT_MAX_ATTEMPTS; i++) await login(USERNAME, TYPED, freshIp());
		});
		expect(isThrottled(accountKey, LOGIN_ACCOUNT_MAX_ATTEMPTS)).toBe(true);
		// …so even the right password on a repaired value is refused until the lockout ends
		await setStoredPassword(await Bun.password.hash(PASSWORD, ARGON2_OPTIONS));
		const probe = await login(USERNAME, PASSWORD, freshIp());
		expect(probe).toEqual({ ok: false, message: LOGIN_FAILED_MESSAGE });
	}, 120_000);

	test('it costs what a wrong password costs (no fast-path timing tell)', async () => {
		const median = (values: number[]) =>
			values.sort((a, b) => a - b)[Math.floor(values.length / 2)] as number;
		const timed = async (): Promise<number> => {
			const started = performance.now();
			await captured(() => login(USERNAME, TYPED, freshIp()));
			return performance.now() - started;
		};
		await setStoredPassword(await Bun.password.hash(PASSWORD, ARGON2_OPTIONS));
		const reference = median([await timed(), await timed(), await timed()]);
		await setStoredPassword(MALFORMED[0]);
		const malformed = median([await timed(), await timed(), await timed()]);
		// One Argon2id verify (~100 ms at the engine's cost) is the bulk of the
		// reference; without the decoy verify the malformed path is a few ms.
		expect(malformed).toBeGreaterThan(reference * 0.5);
	}, 60_000);

	test('over the wire: the envelope a wrong password gets — never internal.unexpected', async () => {
		const post = async (): Promise<{ status: number; body: Record<string, unknown> }> => {
			const response = await handleRequest(
				new Request('http://localhost/api/v1/json', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						dd_api: 'dd_utils_api',
						action: 'login',
						options: { username: USERNAME, auth: TYPED },
					}),
				}),
				createRequestContext(),
			);
			// request ids differ per request; everything else must not
			const { request_id: _requestId, ...body } = (await response.json()) as Record<
				string,
				unknown
			>;
			return { status: response.status, body };
		};
		await setStoredPassword(await Bun.password.hash(PASSWORD, ARGON2_OPTIONS));
		let wrong = { status: 0, body: {} as Record<string, unknown> };
		await captured(async () => {
			wrong = await post();
		});
		expect((wrong.body.error as { code: string }).code).toBe('auth.login_failed');
		clearThrottle();
		await setStoredPassword(MALFORMED[0]);
		let malformed: unknown = null;
		const lines = await captured(async () => {
			malformed = await post();
		});
		expect(malformed).toEqual(wrong);
		expect(JSON.stringify(malformed)).not.toContain('internal.unexpected');
		expect(lines.join('\n')).not.toContain('$argon2');
	});

	test('control: a well-formed hash with the right password still logs in', async () => {
		await setStoredPassword(await Bun.password.hash(PASSWORD, ARGON2_OPTIONS));
		const result = await login(USERNAME, PASSWORD, freshIp());
		expect(result.ok).toBe(true);
		expect(result.userId).toBe(ACL_NON_ADMIN_USER_ID);
	});
});
