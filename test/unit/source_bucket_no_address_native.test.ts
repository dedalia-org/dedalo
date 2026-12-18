/**
 * RCY-161 — a SOURCE-GLOBAL bucket never keys on a fallback token.
 *
 * `clientIpFromRequest` answers a TOKEN when a request has no address: `local` (the unix
 * socket with no forwarded hop, or TRUSTED_PROXY_TRANSPORT=none there), `proxy-malformed`
 * (a header shorter than TRUSTED_PROXY_HOPS — every honest browser when the count is too
 * high), or a forwarded hop that is no address at all. A token is ONE value for every
 * caller it stands for: the source-global bucket keyed on it was one bucket for everybody,
 * so 100 bad logins locked every account install-wide, recovery with it.
 *
 * THE CLASS: every door that reserves a source-global bucket (login, the reset request,
 * the reset verify) asks `sourceThrottleKey`, which answers NONE for a token. Each leg
 * below pre-fills the token's would-be bucket to its lockout — the state the old key
 * reached — and shows the door does not consult it; each control shows the same
 * pre-fill on a real address still refuses (the bound is not simply gone).
 *
 * Plus the transport value itself: TRUSTED_PROXY_TRANSPORT is a closed set checked at
 * BOOT (assertChoiceConfigValues) — a typo used to serve, attributing every socket
 * caller to `local`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import { sql } from '../../src/core/db/postgres.ts';
import { setServerState } from '../../src/core/resolve/server_state.ts';
import { ARGON2_OPTIONS } from '../../src/core/security/argon2_params.ts';
import { login } from '../../src/core/security/auth.ts';
import {
	confirmPasswordReset,
	requestPasswordReset,
} from '../../src/core/security/password_reset.ts';
import {
	buildAccountThrottleKey,
	buildSourceThrottleKey,
	buildThrottleKey,
	clearAttempts,
	deletePasswordReset,
	destroyUserSessions,
	isThrottled,
	LOGIN_HELD_NO_ADDRESS_KEY,
	LOGIN_HELD_SOURCE_MAX_ATTEMPTS,
	LOGIN_SOURCE_MAX_ATTEMPTS,
	recordFailedAttempt,
	sourceThrottleKey,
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
const PASSWORD = 'Source-Bucket-Passw0rd-161!';
/** The tokens a request with no address is answered with, and a non-address hop. */
const TOKENS = ['local', 'proxy-malformed', 'not-an-address'] as const;
const REAL = '198.51.100.161';

/** Every key a leg may have touched — swept after each. */
const touched = new Set<string>();
function fill(key: string): void {
	touched.add(key);
	for (let i = 0; i < LOGIN_SOURCE_MAX_ATTEMPTS; i++) recordFailedAttempt(key);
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

beforeAll(async () => {
	await assertTestDatabase('source_bucket_no_address_native');
	await installAclIdentityFixture();
	const hash = await Bun.password.hash(PASSWORD, ARGON2_OPTIONS);
	const rows = (await sql.unsafe(
		`UPDATE matrix_users SET string = COALESCE(string, '{}'::jsonb) || jsonb_build_object('dd133', $2::text::jsonb)
		  WHERE section_tipo = 'dd128' AND section_id = $1 RETURNING section_id`,
		[ACL_NON_ADMIN_USER_ID, JSON.stringify([{ id: 1, lang: 'lg-nolan', value: hash }])],
	)) as unknown[];
	expect(rows).toHaveLength(1);
});

afterEach(() => {
	for (const key of touched) clearAttempts(key);
	touched.clear();
	destroyUserSessions(ACL_NON_ADMIN_USER_ID);
});

afterAll(async () => {
	await removeAclIdentityFixture();
});

describe('the source key: an address has one, a token has none', () => {
	test('tokens and a non-address hop → null; addresses (v4, v6, mapped, with port) → a key', () => {
		for (const token of TOKENS) expect(sourceThrottleKey('login', token)).toBeNull();
		for (const address of [REAL, '2001:db8::1', '::ffff:198.51.100.7', '198.51.100.7:5050'])
			expect(sourceThrottleKey('login', address)).toBe(buildSourceThrottleKey('login', address));
	});
});

describe('login: a token caller is bounded per account, never by one shared bucket', () => {
	for (const token of TOKENS) {
		test(`${token}: its would-be bucket locked → a correct login still opens`, async () => {
			fill(buildSourceThrottleKey('login', token));
			touched.add(buildThrottleKey('login', USERNAME, token));
			touched.add(buildAccountThrottleKey('login', USERNAME));
			const result = await quietly(() => login(USERNAME, PASSWORD, token));
			expect(result.ok).toBe(true);
		}, 20_000);
	}

	test('control: the same lock on a REAL address still refuses the correct password', async () => {
		fill(buildSourceThrottleKey('login', REAL));
		touched.add(buildThrottleKey('login', USERNAME, REAL));
		touched.add(buildAccountThrottleKey('login', USERNAME));
		const result = await quietly(() => login(USERNAME, PASSWORD, REAL));
		expect(result.ok).toBe(false);
	}, 20_000);

	test('a token caller’s failures write no shared bucket (two callers cannot lock a third)', async () => {
		const sourceKey = buildSourceThrottleKey('login', 'local');
		touched.add(sourceKey);
		for (const name of ['zz-nobody-161-a', 'zz-nobody-161-b']) {
			touched.add(buildThrottleKey('login', name, 'local'));
			touched.add(buildAccountThrottleKey('login', name));
			await quietly(() => login(name, 'wrong', 'local'));
		}
		expect(isThrottled(sourceKey, 1)).toBe(false);
	}, 20_000);
});

describe('password recovery: the request and the verify doors', () => {
	test('request: a token caller past its would-be bucket still reaches the account bucket', async () => {
		const identifier = `zz-reset-161-${crypto.randomUUID()}`;
		const accountKey = buildThrottleKey('pwreset_req_acct', identifier, 'all');
		touched.add(accountKey);
		touched.add(buildThrottleKey('pwreset_req', identifier, 'local'));
		fill(buildSourceThrottleKey('pwreset_req', 'local'));
		await quietly(() => requestPasswordReset(identifier, 'local'));
		expect(isThrottled(accountKey, 1)).toBe(true);
	}, 20_000);

	test('request control: a REAL address past its bucket is refused before the account bucket', async () => {
		const identifier = `zz-reset-161-${crypto.randomUUID()}`;
		const accountKey = buildThrottleKey('pwreset_req_acct', identifier, 'all');
		touched.add(accountKey);
		fill(buildSourceThrottleKey('pwreset_req', REAL));
		await quietly(() => requestPasswordReset(identifier, REAL));
		expect(isThrottled(accountKey, 1)).toBe(false);
	}, 20_000);

	const resetId = 'f'.repeat(32);
	async function verifyCode(clientIp: string): Promise<string> {
		touched.add(buildThrottleKey('pwreset_verify', resetId, clientIp));
		// a live pending code (scratch session-store row), so the throttle is what decides
		storePasswordReset(
			resetId,
			ACL_NON_ADMIN_USER_ID,
			await Bun.password.hash('123456', ARGON2_OPTIONS),
			600,
		);
		try {
			await quietly(() =>
				confirmPasswordReset(resetId, '000000', 'Another-Passw0rd-161!', clientIp),
			);
			return 'accepted';
		} catch (error) {
			return String((error as { code?: string }).code);
		} finally {
			deletePasswordReset(resetId);
		}
	}
	test('verify: a token caller past its would-be bucket is judged on the code, not throttled', async () => {
		fill(buildSourceThrottleKey('pwreset_verify', 'proxy-malformed'));
		// a wrong code under the per-code cap: judged, not throttled
		expect(await verifyCode('proxy-malformed')).toBe('password_reset.invalid_or_expired');
	});

	test('verify control: a REAL address past its bucket is throttled', async () => {
		fill(buildSourceThrottleKey('pwreset_verify', REAL));
		expect(await verifyCode(REAL)).toBe('password_reset.too_many_attempts');
	});
});

describe('maintenance: callers with no address share ONE login_held bucket (owner ruling 2026-12-18, RCZ-102)', () => {
	test('a held flood from token callers is bounded — past the ceiling, no decoy verify', async () => {
		touched.add(LOGIN_HELD_NO_ADDRESS_KEY);
		for (let i = 0; i < LOGIN_HELD_SOURCE_MAX_ATTEMPTS - 2; i++)
			recordFailedAttempt(LOGIN_HELD_NO_ADDRESS_KEY);
		setServerState({ maintenance_mode: true });
		const verify = spyOn(Bun.password, 'verify');
		try {
			const answers = await quietly(async () => {
				const out = [];
				for (let i = 0; i < 6; i++)
					out.push(
						await login(
							`zz-held-${i}-${crypto.randomUUID()}`,
							'x',
							TOKENS[i % TOKENS.length] ?? 'local',
						),
					);
				return out;
			});
			for (const answer of answers) expect(answer.ok).toBe(false);
			// two slots were left, shared by every token: two decoys, then none
			expect(verify.mock.calls.length).toBe(2);
			expect(isThrottled(LOGIN_HELD_NO_ADDRESS_KEY, LOGIN_HELD_SOURCE_MAX_ATTEMPTS)).toBe(true);
		} finally {
			verify.mockRestore();
			setServerState({ maintenance_mode: false });
		}
	}, 30_000);

	for (const token of TOKENS) {
		test(`${token}: the shared held bucket full → after the lift a correct login still opens`, async () => {
			fill(LOGIN_HELD_NO_ADDRESS_KEY);
			touched.add(buildThrottleKey('login', USERNAME, token));
			touched.add(buildAccountThrottleKey('login', USERNAME));
			const result = await quietly(() => login(USERNAME, PASSWORD, token));
			expect(result.ok).toBe(true);
		}, 20_000);
	}
});

describe('TRUSTED_PROXY_TRANSPORT is a closed set, refused at BOOT', () => {
	function bootConfig(value: string): { code: number; stderr: string } {
		const probe = Bun.spawnSync(
			[process.execPath, '-e', "await import('./src/config/config.ts'); console.log('BOOTED')"],
			{
				cwd: join(import.meta.dir, '../..'),
				env: { ...process.env, TRUSTED_PROXY_TRANSPORT: value },
				stdout: 'pipe',
				stderr: 'pipe',
				timeout: 60_000,
			},
		);
		const booted = probe.stdout.toString().includes('BOOTED');
		return { code: booted ? 0 : (probe.exitCode ?? 1), stderr: probe.stderr.toString() };
	}

	for (const value of ['unix', 'sockets', 'proxy']) {
		test(`'${value}' refuses, naming the key`, () => {
			const { code, stderr } = bootConfig(value);
			expect(code).not.toBe(0);
			expect(stderr).toContain('TRUSTED_PROXY_TRANSPORT');
		});
	}

	for (const value of ['socket', 'Socket', 'tcp', 'none', '']) {
		test(`'${value}' boots`, () => {
			expect(bootConfig(value).code).toBe(0);
		});
	}
});
