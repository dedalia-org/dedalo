/**
 * EVERY LOGIN DECISION IS BOUND TO THE STATE IT ACTS ON (RC deep audit
 * RCX-050, RCX-286, RCX-289; maintenance ordering).
 *
 *  - RCX-050: a login read the account once, spent the Argon2 verify, then
 *    INSERTed a session. A revocation (deactivation, password change) that
 *    COMMITted inside that window ended only the sessions that existed, so the
 *    login's NEW session outlived it for the whole TTL. Now the session is
 *    minted only at the revocation epoch read before the account read
 *    (session_store createSessionAtEpoch), re-reading the account on a moved
 *    epoch.
 *  - RCX-286: the cost-upgrade rehash rewrote dd133 with the verified OLD
 *    plaintext unconditionally — reverting a password change that committed
 *    during the verify. Now it writes only while dd133 still holds the hash
 *    this login verified (row locked).
 *  - RCX-289: a correct password on a deactivated account cleared the throttle
 *    buckets before the refusal; maintenance answered a correct password with
 *    a different sentence. Now the deactivation refusal is COUNTED like a wrong
 *    password, and maintenance is decided before the verify for every non-root
 *    caller (no oracle, no write).
 *  - RCZ-102: a held refusal consumed the real-attempt `login|<source>` bucket, so
 *    staff retrying through a maintenance window locked root's own login (the one
 *    that lifts it) out of a shared address, and everybody after the lift. Now it
 *    is counted on its own `login_held|<source>` bucket (LOGIN_HELD_SOURCE_MAX_ATTEMPTS)
 *    and touches no real-attempt bucket.
 *
 * The interleaves are DETERMINISTIC, not timed: Bun.password.verify is spied,
 * and the revoking write runs INSIDE the login's verify of the stored hash —
 * after its account read by construction — before the real verify proceeds.
 * Each case asserts the spy saw that call (the interleave happened). The
 * fire-and-forget rehash is awaited through the transaction it opens (a spy on
 * withTransaction), never through a sleep.
 *
 * Situation: the ACL identity fixture's non-admin account on the suite DB.
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { SECURITY_KEYS } from '../../src/config/catalog/security.ts';
import * as postgres from '../../src/core/db/postgres.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { setServerState } from '../../src/core/resolve/server_state.ts';
import {
	ARGON2_OPTIONS,
	ARGON2_VERIFY_CEILING,
	isPolicyArgon2Hash,
} from '../../src/core/security/argon2_params.ts';
import { LOGIN_FAILED_MESSAGE, login } from '../../src/core/security/auth.ts';
import { passwordPolicyFailure } from '../../src/core/security/password_policy.ts';
import { revokeAccountAccess } from '../../src/core/security/revocation.ts';
import {
	buildAccountThrottleKey,
	buildSourceThrottleKey,
	buildThrottleKey,
	clearAttempts,
	createSessionAtEpoch,
	currentRevocationEpoch,
	destroyUserSessions,
	isThrottled,
	LOGIN_HELD_SOURCE_MAX_ATTEMPTS,
	LOGIN_SOURCE_MAX_ATTEMPTS,
	recordFailedAttempt,
} from '../../src/core/security/session_store.ts';
import {
	ensureSuiteLoginPassword,
	SUITE_LOGIN_PASSWORD,
} from '../../src/core/test_data/suite_login.ts';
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
const IP = '198.51.100.77';
/** dd131 'Active account' → dd64/1 yes, dd64/2 no. */
const ACTIVE = (yes: boolean) => [
	{
		type: 'dd151',
		section_id: yes ? '1' : '2',
		section_tipo: 'dd64',
		from_component_tipo: 'dd131',
	},
];

let slowHash = '';

async function setColumnKey(
	column: 'string' | 'relation',
	key: string,
	value: unknown,
): Promise<void> {
	const rows = (await sql.unsafe(
		`UPDATE matrix_users SET ${column} = COALESCE(${column}, '{}'::jsonb) || jsonb_build_object($2::text, $3::text::jsonb)
		  WHERE section_tipo = 'dd128' AND section_id = $1 RETURNING section_id`,
		[ACL_NON_ADMIN_USER_ID, key, JSON.stringify(value)],
	)) as unknown[];
	expect(rows).toHaveLength(1);
}
const setPassword = (hash: string) =>
	setColumnKey('string', 'dd133', [{ id: 1, lang: 'lg-nolan', value: hash }]);
const setActive = (yes: boolean) => setColumnKey('relation', 'dd131', ACTIVE(yes));

async function storedHash(): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT string->'dd133'->0->>'value' AS hash FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`,
		[ACL_NON_ADMIN_USER_ID],
	)) as { hash: string | null }[];
	return rows[0]?.hash ?? null;
}

async function sessionCount(): Promise<number> {
	const { SESSION_DB_PATH } = await import('../../src/core/security/session_store.ts');
	const { Database } = await import('bun:sqlite');
	const db = new Database(SESSION_DB_PATH, { readonly: true });
	try {
		const row = db
			.query('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?')
			.get(ACL_NON_ADMIN_USER_ID) as { n: number };
		return row.n;
	} finally {
		db.close();
	}
}

function clearThrottle(): void {
	clearAttempts(buildThrottleKey('login', USERNAME, IP));
	clearAttempts(buildAccountThrottleKey('login', USERNAME));
	clearAttempts(buildSourceThrottleKey('login', IP));
	clearAttempts(buildSourceThrottleKey('login_held', IP));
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

/**
 * Run a login whose verify of the STORED hash runs `during` first: the login
 * has read the account (the hash it verifies came from that read), and its
 * verify has not settled. Asserts the interleave happened exactly once.
 */
async function loginWhile(during: () => Promise<void>): Promise<Awaited<ReturnType<typeof login>>> {
	const realVerify = Bun.password.verify.bind(Bun.password);
	let interleaved = 0;
	const verify = spyOn(Bun.password, 'verify').mockImplementation(
		async (plain, hash, algorithm) => {
			if (hash === slowHash && interleaved === 0) {
				interleaved++;
				await during();
			}
			return await realVerify(plain, hash, algorithm);
		},
	);
	try {
		const result = await quietly(() => login(USERNAME, PASSWORD, IP));
		expect(interleaved).toBe(1);
		return result;
	} finally {
		verify.mockRestore();
	}
}

/**
 * Run `run` and await every transaction opened while it ran or within its
 * fire-and-forget tail (the cost-upgrade rehash opens one), returning how many
 * there were. The settle point is the rehash's own transaction, not a sleep.
 */
async function settleTransactions(run: () => Promise<void>): Promise<number> {
	const realWithTransaction = postgres.withTransaction;
	const opened: Promise<unknown>[] = [];
	const spy = spyOn(postgres, 'withTransaction').mockImplementation(((...args: unknown[]) => {
		const promise = (realWithTransaction as (...a: unknown[]) => Promise<unknown>)(...args);
		opened.push(promise.catch(() => undefined));
		return promise;
	}) as typeof postgres.withTransaction);
	try {
		await run();
		// The rehash is scheduled after the login resolves: let it reach its tx.
		for (let turn = 0; turn < 200 && opened.length === 0; turn++) await Bun.sleep(5);
		await Promise.all(opened);
		return opened.length;
	} finally {
		spy.mockRestore();
	}
}

beforeAll(async () => {
	await assertTestDatabase('login_decision_binding_native');
	await installAclIdentityFixture();
	slowHash = await Bun.password.hash(PASSWORD, {
		...ARGON2_OPTIONS,
		timeCost: ARGON2_VERIFY_CEILING.timeCost,
	});
});

afterEach(async () => {
	setServerState({ maintenance_mode: false });
	destroyUserSessions(ACL_NON_ADMIN_USER_ID);
	await setActive(true);
	clearThrottle();
});

afterAll(async () => {
	await removeAclIdentityFixture();
});

describe('the revocation epoch (one statement)', () => {
	test('a session is inserted only at the epoch the login read', () => {
		const read = currentRevocationEpoch();
		revokeAccountAccess(-987_654, 'epoch gate'); // any revocation moves it
		expect(currentRevocationEpoch()).toBe(read + 1);
		const session = {
			userId: ACL_NON_ADMIN_USER_ID,
			username: USERNAME,
			isGlobalAdmin: false,
			mediaKey: null,
		};
		expect(createSessionAtEpoch(read, session)).toBe(null);
		expect(typeof createSessionAtEpoch(currentRevocationEpoch(), session)).toBe('string');
	});
});

describe('RCX-050 — a login in flight across a revocation mints nothing', () => {
	test('deactivation committed during the verify → refused, no session', async () => {
		await setPassword(slowHash);
		const result = await loginWhile(async () => {
			await setActive(false);
			revokeAccountAccess(ACL_NON_ADMIN_USER_ID, 'deactivated (test)');
		});
		expect(result).toEqual({ ok: false, message: LOGIN_FAILED_MESSAGE });
		expect(await sessionCount()).toBe(0);
	}, 15_000);

	test('password change committed during the verify → refused, no session', async () => {
		await setPassword(slowHash);
		const replacement = await Bun.password.hash('Replaced-Passw0rd-2031!', ARGON2_OPTIONS);
		const result = await loginWhile(async () => {
			await setPassword(replacement);
			revokeAccountAccess(ACL_NON_ADMIN_USER_ID, 'password changed (test)');
		});
		expect(result).toEqual({ ok: false, message: LOGIN_FAILED_MESSAGE });
		expect(await sessionCount()).toBe(0);
	}, 15_000);

	test("control: ANOTHER account's revocation during the verify does not refuse this login", async () => {
		await setPassword(slowHash);
		const result = await loginWhile(async () => {
			revokeAccountAccess(-987_655, 'someone else (test)');
		});
		expect(result.ok).toBe(true);
		expect(await sessionCount()).toBe(1);
	}, 15_000);
});

describe('RCX-286 — the cost-upgrade rehash never reverts a concurrent change', () => {
	test('a hash changed during the verify (no revocation) stays changed', async () => {
		await setPassword(slowHash); // t=8: not the policy → the login would rehash it
		const replacement = await Bun.password.hash('Replaced-Passw0rd-2031!', ARGON2_OPTIONS);
		let result: Awaited<ReturnType<typeof login>> | null = null;
		const transactions = await settleTransactions(async () => {
			result = await loginWhile(async () => {
				await setPassword(replacement);
			});
		});
		expect((result as { ok: boolean } | null)?.ok).toBe(true);
		expect(transactions).toBeGreaterThan(0); // the rehash ran (and settled) …
		expect(await storedHash()).toBe(replacement); // … and reverted nothing
	}, 15_000);

	test('control: unchanged, the rehash lands', async () => {
		await setPassword(slowHash);
		let ok = false;
		const transactions = await settleTransactions(async () => {
			ok = (await quietly(() => login(USERNAME, PASSWORD, IP))).ok;
		});
		expect(ok).toBe(true);
		expect(transactions).toBeGreaterThan(0);
		expect(await storedHash()).not.toBe(slowHash);
	}, 15_000);
});

describe('RDA-203 — the cost upgrade never judges the password the account already has', () => {
	test('a password today’s policy refuses, over a foreign-cost hash: the login brings it to the policy cost', async () => {
		const old = 'museo'; // short, no upper case, no digit
		expect(passwordPolicyFailure(old)).not.toBeNull();
		const phpEra = await Bun.password.hash(old, { ...ARGON2_OPTIONS, timeCost: 4 });
		await setPassword(phpEra);
		let ok = false;
		await settleTransactions(async () => {
			ok = (await quietly(() => login(USERNAME, old, IP))).ok;
		});
		expect(ok).toBe(true);
		const stored = (await storedHash()) ?? '';
		expect(stored).not.toBe(phpEra);
		expect(isPolicyArgon2Hash(stored)).toBe(true);
		expect(await Bun.password.verify(old, stored)).toBe(true);
	}, 15_000);
});

describe('RCX-289 — a correct password on a deactivated account is a counted wrong password', () => {
	test('refused, and every throttle bucket holds the failure', async () => {
		await setPassword(await Bun.password.hash(PASSWORD, ARGON2_OPTIONS));
		await setActive(false);
		clearThrottle();
		const result = await quietly(() => login(USERNAME, PASSWORD, IP));
		expect(result).toEqual({ ok: false, message: LOGIN_FAILED_MESSAGE });
		expect(isThrottled(buildThrottleKey('login', USERNAME, IP), 1)).toBe(true);
		expect(isThrottled(buildAccountThrottleKey('login', USERNAME), 1)).toBe(true);
		expect(isThrottled(buildSourceThrottleKey('login', IP), 1)).toBe(true);
	});
});

describe('maintenance is decided before the verify, for every non-root caller', () => {
	test('right password, wrong password, unknown user: one answer, no write', async () => {
		const phpEra = await Bun.password.hash(PASSWORD, { ...ARGON2_OPTIONS, timeCost: 4 });
		await setPassword(phpEra);
		setServerState({ maintenance_mode: true });
		const answers = await quietly(async () => [
			await login(USERNAME, PASSWORD, IP),
			await login(USERNAME, 'wrong-Passw0rd-xx', IP),
			await login('zz-no-such-user-8812', PASSWORD, IP),
		]);
		for (const answer of answers) expect(answer.ok).toBe(false);
		const messages = new Set(answers.map((answer) => answer.message));
		expect(messages.size).toBe(1);
		await Bun.sleep(200);
		expect(await storedHash()).toBe(phpEra); // no cost-upgrade write under maintenance
		expect(await sessionCount()).toBe(0);
	}, 15_000);
});

describe('a maintenance refusal touches NO real-attempt bucket (RCX-286 review; RCY-042; RCZ-102)', () => {
	test('N failures, one login under maintenance, maintenance lifted: still N on every login bucket, 1 on login_held', async () => {
		const accountKeys = [
			buildThrottleKey('login', USERNAME, IP),
			buildAccountThrottleKey('login', USERNAME),
		];
		const sourceKey = buildSourceThrottleKey('login', IP);
		const heldKey = buildSourceThrottleKey('login_held', IP);
		const FAILURES = 3;
		for (const key of [...accountKeys, sourceKey])
			for (let i = 0; i < FAILURES; i++) recordFailedAttempt(key);
		setServerState({ maintenance_mode: true });
		const answer = await quietly(() => login(USERNAME, 'wrong-Passw0rd-xx', IP));
		expect(answer.ok).toBe(false);
		setServerState({ maintenance_mode: false });
		// RCX-286: the failures before the refusal are not erased; RCZ-102: none added
		for (const key of [...accountKeys, sourceKey]) {
			expect(isThrottled(key, FAILURES)).toBe(true);
			expect(isThrottled(key, FAILURES + 1)).toBe(false);
		}
		// RCY-042: the refusal paid a verify — counted, on its OWN bucket
		expect(isThrottled(heldKey, 1)).toBe(true);
		expect(isThrottled(heldKey, 2)).toBe(false);
		clearAttempts(heldKey);
	});

	test('RCY-042: a maintenance flood from one source locks its login_held bucket — past it, no verify is spent', async () => {
		const FLOOD_IP = '203.0.113.42';
		const heldKey = buildSourceThrottleKey('login_held', FLOOD_IP);
		const sourceKey = buildSourceThrottleKey('login', FLOOD_IP);
		for (let i = 0; i < LOGIN_HELD_SOURCE_MAX_ATTEMPTS - 2; i++) recordFailedAttempt(heldKey);
		setServerState({ maintenance_mode: true });
		const verify = spyOn(Bun.password, 'verify');
		try {
			const answers = await quietly(async () => {
				const out = [];
				for (let i = 0; i < 6; i++)
					out.push(await login(`zz-flood-${i}-${crypto.randomUUID()}`, 'x', FLOOD_IP));
				return out;
			});
			for (const answer of answers) expect(answer.ok).toBe(false);
			// two slots were left: two decoy verifies, then the bucket refuses before any
			expect(verify.mock.calls.length).toBe(2);
			expect(isThrottled(heldKey, LOGIN_HELD_SOURCE_MAX_ATTEMPTS)).toBe(true);
			// RCZ-102: the real-attempt source bucket never saw the flood
			expect(isThrottled(sourceKey, 1)).toBe(false);
		} finally {
			verify.mockRestore();
			setServerState({ maintenance_mode: false });
			clearAttempts(heldKey);
			clearAttempts(sourceKey);
		}
	}, 30_000);
});

describe('RCZ-102: held logins never lock root (or staff after the lift) out of their source', () => {
	test('LOGIN_SOURCE_MAX_ATTEMPTS held correct logins from A; root logs in from A; lifted, staff logs in from A', async () => {
		const A = '203.0.113.102';
		const sourceKey = buildSourceThrottleKey('login', A);
		const heldKey = buildSourceThrottleKey('login_held', A);
		const rows = (await sql.unsafe(
			`SELECT string->'dd132'->0->>'value' AS name FROM matrix_users
			  WHERE section_tipo = 'dd128' AND section_id = -1`,
		)) as { name: string | null }[];
		const rootName = rows[0]?.name;
		if (typeof rootName !== 'string') throw new Error('suite root has no username');
		await ensureSuiteLoginPassword(rootName, SUITE_LOGIN_PASSWORD);
		await setPassword(await Bun.password.hash(PASSWORD, ARGON2_OPTIONS));
		const keys = [
			sourceKey,
			heldKey,
			buildThrottleKey('login', USERNAME, A),
			buildAccountThrottleKey('login', USERNAME),
			buildThrottleKey('login', rootName, A),
			buildAccountThrottleKey('login', rootName),
		];
		for (const key of keys) clearAttempts(key);
		setServerState({ maintenance_mode: true });
		try {
			// staff's CORRECT password — a login that would verify — held every time
			const decoy = spyOn(Bun.password, 'verify').mockResolvedValue(false);
			let held: Awaited<ReturnType<typeof login>>[] = [];
			try {
				held = await quietly(async () => {
					const out = [];
					for (let i = 0; i < LOGIN_SOURCE_MAX_ATTEMPTS; i++)
						out.push(await login(USERNAME, PASSWORD, A));
					return out;
				});
			} finally {
				decoy.mockRestore();
			}
			expect(held).toHaveLength(LOGIN_SOURCE_MAX_ATTEMPTS);
			for (const answer of held) expect(answer.ok).toBe(false);
			expect(new Set(held.map((answer) => answer.message)).size).toBe(1);
			// counted up to the held ceiling (an operator may set it below the source one)
			expect(
				isThrottled(heldKey, Math.min(LOGIN_HELD_SOURCE_MAX_ATTEMPTS, LOGIN_SOURCE_MAX_ATTEMPTS)),
			).toBe(true);
			expect(isThrottled(sourceKey, 1)).toBe(false);

			const rootLogin = await quietly(() => login(rootName, SUITE_LOGIN_PASSWORD, A));
			expect(rootLogin.ok).toBe(true);
			expect(rootLogin.userId).toBe(-1);

			setServerState({ maintenance_mode: false });
			const staff = await quietly(() => login(USERNAME, PASSWORD, A));
			expect(staff.ok).toBe(true);
			expect(staff.userId).toBe(ACL_NON_ADMIN_USER_ID);
		} finally {
			setServerState({ maintenance_mode: false });
			destroyUserSessions(-1);
			for (const key of keys) clearAttempts(key);
		}
	}, 60_000);
});

describe('RCZ-102: a root-named login under maintenance is a REAL attempt, counted', () => {
	const B = '203.0.113.103';
	async function rootName(): Promise<string> {
		const rows = (await sql.unsafe(
			`SELECT string->'dd132'->0->>'value' AS name FROM matrix_users
			  WHERE section_tipo = 'dd128' AND section_id = -1`,
		)) as { name: string | null }[];
		const name = rows[0]?.name;
		if (typeof name !== 'string') throw new Error('suite root has no username');
		return name;
	}
	const keysFor = (name: string) => [
		buildThrottleKey('login', name, B),
		buildAccountThrottleKey('login', name),
		buildSourceThrottleKey('login', B),
	];

	test("root's WRONG password: one slot on each of the three real buckets, none on login_held", async () => {
		const name = await rootName();
		await ensureSuiteLoginPassword(name, SUITE_LOGIN_PASSWORD);
		const keys = keysFor(name);
		const heldKey = buildSourceThrottleKey('login_held', B);
		for (const key of [...keys, heldKey]) clearAttempts(key);
		setServerState({ maintenance_mode: true });
		try {
			const answer = await quietly(() => login(name, 'wrong-Passw0rd-xx', B));
			expect(answer).toEqual({ ok: false, message: LOGIN_FAILED_MESSAGE });
			for (const key of keys) {
				expect(isThrottled(key, 1)).toBe(true);
				expect(isThrottled(key, 2)).toBe(false);
			}
			expect(isThrottled(heldKey, 1)).toBe(false);
		} finally {
			setServerState({ maintenance_mode: false });
			for (const key of [...keys, heldKey]) clearAttempts(key);
		}
	}, 15_000);

	test('root named but with no Argon2 hash: each attempt keeps its slots (the decoy stays bounded)', async () => {
		const name = await rootName();
		const keys = keysFor(name);
		for (const key of keys) clearAttempts(key);
		const pinned = (await sql.unsafe(
			`UPDATE matrix_users
			    SET string = jsonb_set(string, '{dd133}', '[{"id":1,"lang":"lg-nolan","value":"5f4dcc3b5aa765d61d8327deb882cf99"}]'::jsonb)
			  WHERE section_tipo = 'dd128' AND section_id = -1 RETURNING 1`,
		)) as unknown[];
		expect(pinned).toHaveLength(1);
		setServerState({ maintenance_mode: true });
		try {
			const ATTEMPTS = 3;
			const answers = await quietly(async () => {
				const out = [];
				for (let i = 0; i < ATTEMPTS; i++) out.push(await login(name, 'x', B));
				return out;
			});
			// a refusal of root's NAME is a real attempt, answered as one (not the held sentence)
			for (const answer of answers)
				expect(answer).toEqual({ ok: false, message: LOGIN_FAILED_MESSAGE });
			for (const key of keys) expect(isThrottled(key, ATTEMPTS)).toBe(true);
		} finally {
			setServerState({ maintenance_mode: false });
			for (const key of keys) clearAttempts(key);
			await ensureSuiteLoginPassword(name, SUITE_LOGIN_PASSWORD);
		}
	}, 30_000);
});

describe('RCZ-102: the held ceiling defaults to LOGIN_SOURCE_MAX_ATTEMPTS, read — not a copied literal', () => {
	test('the catalog default is computed from the resolved LOGIN_SOURCE_MAX_ATTEMPTS', () => {
		const entry = SECURITY_KEYS.LOGIN_HELD_SOURCE_MAX_ATTEMPTS;
		expect(typeof entry.default).toBe('function');
		const read: string[] = [];
		const value = (entry.default as (get: (key: string) => string) => unknown)((key) => {
			read.push(key);
			return key === 'LOGIN_SOURCE_MAX_ATTEMPTS' ? '7' : '';
		});
		expect(read).toEqual(['LOGIN_SOURCE_MAX_ATTEMPTS']);
		expect(Number(value)).toBe(7);
	});
});
