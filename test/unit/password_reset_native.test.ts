/**
 * Password recovery — TS-native write-path contract (DEC-14b twin of the frozen
 * PHP core/password_reset/class.password_reset.php). Step 1 answers a payload;
 * every step-2 refusal is a THROWN registered `password_reset.*` code
 * (ERRORS_SPEC §4) — asserted here by code, which is what the client keys on.
 *
 * Needs the DB: a SCRATCH user record is inserted into matrix_users (unique
 * username/email, deleted in afterAll together with its TM audit rows). The
 * mailer module is mocked (no network) and captures every send so the test can
 * extract the emailed code. Runs under the bunfig [test] preload (scratch
 * DEDALO_SESSION_DB_PATH), so the session-store wipe is safe.
 */

import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';
import {
	deleteMatrixRecord,
	insertMatrixRecordWithCounter,
} from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import * as realMailerModule from '../../src/core/mailer/mailer.ts';
import { revokeAccountAccess } from '../../src/core/security/revocation.ts';
import {
	__test,
	createSession,
	getSession,
	LOGIN_MAX_ATTEMPTS,
	resetSessionStoreForTests,
	storePasswordReset,
} from '../../src/core/security/session_store.ts';
import {
	activityMark,
	activityRowsSince,
	sweepSeenActivityRows,
} from '../helpers/activity_rows.ts';

// Capture the REAL module ONCE; mock.restore() does NOT revert mock.module, so
// afterAll re-installs it (the code_update.test.ts pattern — without this the
// mocked mailer leaks into other suites).
const REAL_MAILER = { ...realMailerModule };

/** Every sendMail call the flow makes, captured for code extraction. */
const sentMails: { to: string; subject: string; bodyText: string }[] = [];
let mailerResult: { ok: boolean; code?: string; msg: string } = { ok: true, msg: 'OK. Mail sent' };
/** P2-20: the "your password was changed" notice THROWS (the mailer, or the account read). */
let noticeThrows = false;
const NOTICE_SUBJECT = 'Your Dédalo password was changed';

mock.module('../../src/core/mailer/mailer.ts', () => ({
	...REAL_MAILER,
	sendMail: async (options: { to: string; subject: string; bodyText: string }) => {
		sentMails.push({ to: options.to, subject: options.subject, bodyText: options.bodyText });
		if (noticeThrows && options.subject === NOTICE_SUBJECT)
			throw new Error('planted notice failure');
		return { ...mailerResult };
	},
}));

// Imported AFTER the mock is installed so the flow sees the captured mailer.
const { confirmPasswordReset, requestPasswordReset } = await import(
	'../../src/core/security/password_reset.ts'
);

/** The registered code a confirm refusal threw (fails loudly if it did NOT throw). */
async function confirmCode(resetId: string, code: string, newPassword: string): Promise<string> {
	try {
		await confirmPasswordReset(resetId, code, newPassword, IP);
	} catch (error) {
		return (error as { code?: string }).code ?? String(error);
	}
	throw new Error('confirmPasswordReset resolved where a refusal was expected');
}

const USERS_TABLE = 'matrix_users';
const USERS_SECTION_TIPO = 'dd128';
const IP = '203.0.113.9';

// Unique per run so a crashed previous run can never collide.
const RUN_TAG = `pwreset_scratch_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const USERNAME = RUN_TAG;
const EMAIL = `${RUN_TAG}@example.test`;
const OLD_PASSWORD = 'old_password_123';
const NEW_PASSWORD = 'Brand_new_Secret_9';

/** The dd131 'active account' locator as real user records carry it. */
const ACTIVE_LOCATOR = {
	id: 1,
	type: 'dd151',
	section_id: '1',
	section_tipo: 'dd64',
	from_component_tipo: 'dd131',
};

function userColumns(username: string, email: string, activeSectionId: string) {
	return {
		string: {
			dd132: [{ id: 1, lang: 'lg-nolan', value: username }],
			dd133: [{ id: 1, lang: 'lg-nolan', value: '' }], // hashed in beforeAll
			dd134: [{ id: 1, lang: 'lg-nolan', value: email }],
		},
		relation: {
			dd131: [{ ...ACTIVE_LOCATOR, section_id: activeSectionId }],
		},
	};
}

let scratchUserId = 0;
let inactiveUserId = 0;

async function storedPasswordHash(sectionId: number): Promise<string> {
	const rows = (await sql.unsafe(
		`SELECT string->'dd133'->0->>'value' AS hash FROM matrix_users
		 WHERE section_tipo = $1 AND section_id = $2`,
		[USERS_SECTION_TIPO, sectionId],
	)) as { hash: string | null }[];
	return rows[0]?.hash ?? '';
}

async function cleanupScratchUser(sectionId: number): Promise<void> {
	if (sectionId <= 0) return;
	await deleteMatrixRecord(USERS_TABLE, USERS_SECTION_TIPO, sectionId);
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2', [
		USERS_SECTION_TIPO,
		sectionId,
	]);
}

/** dd131 of one of this file's users: list entry '1' (Yes) or '2' (No). */
async function setActive(sectionId: number, entry: '1' | '2'): Promise<void> {
	await sql.unsafe(
		`UPDATE matrix_users SET relation = jsonb_set(relation, '{dd131,0,section_id}', to_jsonb($3::text))
		 WHERE section_tipo = $1 AND section_id = $2`,
		[USERS_SECTION_TIPO, sectionId, entry],
	);
}

/** Request a code for the scratch user and return {resetId, code} from the capture. */
async function requestCode(clientIp = IP): Promise<{ resetId: string; code: string }> {
	sentMails.length = 0;
	const response = await requestPasswordReset(USERNAME, clientIp);
	expect(sentMails).toHaveLength(1);
	const code = /Your recovery code is: (\d{8})/.exec(sentMails[0]?.bodyText ?? '')?.[1];
	if (code === undefined) throw new Error('no code in captured email');
	return { resetId: response.reset_id, code };
}

/**
 * LEDGER — coverage plan §4.4 D11, KNOWN-OPEN AND UNGATED (a suite-hygiene
 * defect, not a product one). The two users below are minted through
 * `insertMatrixRecordWithCounter`, so they land wherever the `dd128` counter
 * points — measured 2026-08-10: `matrix_users` section_id 0, INSIDE the
 * installed-user band, not the reserved >= 9xxxxx scratch band the scratch law
 * requires. The write-path helper itself is the violator, so every gate that
 * mints a user this way inherits it; the leaked `matrix_users` id 0 in the suite
 * DB is this. Repairing it means minting at an explicit reserved id (as
 * test/helpers/acl_identity_fixture.ts does at 930001/930002) rather than
 * through the counter. Left as-is here so the defect is visible and one repair
 * covers every inheritor at once.
 */
beforeAll(async () => {
	const oldHash = await Bun.password.hash(OLD_PASSWORD, { algorithm: 'argon2id' });
	const active = userColumns(USERNAME, EMAIL, '1');
	(active.string.dd133[0] as { value: string }).value = oldHash;
	scratchUserId = await insertMatrixRecordWithCounter(USERS_TABLE, USERS_SECTION_TIPO, active);

	// A second, INACTIVE user (dd131 → 'No') for the anti-enumeration cases.
	const inactive = userColumns(`${RUN_TAG}_inactive`, `${RUN_TAG}_inactive@example.test`, '2');
	(inactive.string.dd133[0] as { value: string }).value = oldHash;
	inactiveUserId = await insertMatrixRecordWithCounter(USERS_TABLE, USERS_SECTION_TIPO, inactive);
});

afterAll(async () => {
	mock.module('../../src/core/mailer/mailer.ts', () => REAL_MAILER);
	mock.restore();
	await cleanupScratchUser(scratchUserId);
	await cleanupScratchUser(inactiveUserId);
	await sweepSeenActivityRows();
});

afterEach(() => {
	sentMails.length = 0;
	mailerResult = { ok: true, msg: 'OK. Mail sent' };
	noticeThrows = false;
	resetSessionStoreForTests();
});

describe('requestPasswordReset — anti-enumeration', () => {
	test('nonexistent identifier: generic OK shape, fresh reset_id, zero mails', async () => {
		const response = await requestPasswordReset(`${RUN_TAG}_nobody`, IP);
		expect(response.reset_id).toMatch(/^[0-9a-f]{32}$/);
		expect(response.msg).toBe(
			'If an account matches, a recovery code has been sent to its email address.',
		);
		expect(sentMails).toHaveLength(0);
		// Nothing was stored — the confirm step must treat the id as unknown.
		expect(await confirmCode(response.reset_id, '12345678', NEW_PASSWORD)).toBe(
			'password_reset.invalid_or_expired',
		);
	});

	test('inactive account: byte-identical generic shape, zero mails', async () => {
		const response = await requestPasswordReset(`${RUN_TAG}_inactive`, IP);
		expect(response.reset_id).toMatch(/^[0-9a-f]{32}$/);
		expect(sentMails).toHaveLength(0);
	});

	test('too-short identifier: generic shape, zero mails', async () => {
		const response = await requestPasswordReset('x', IP);
		expect(response.reset_id).toMatch(/^[0-9a-f]{32}$/);
		expect(sentMails).toHaveLength(0);
	});
});

describe('happy path', () => {
	test('request emails a code; confirm rewrites dd133 and evicts sessions', async () => {
		// A live session that MUST die with the reset (the hardening divergence).
		const stolenToken = createSession(scratchUserId, USERNAME, false);
		expect(getSession(stolenToken)).not.toBeNull();

		const { resetId, code } = await requestCode();
		expect(sentMails[0]?.to).toBe(EMAIL);
		expect(sentMails[0]?.subject).toBe('Your Dédalo password recovery code');

		sentMails.length = 0;
		const confirm = await confirmPasswordReset(resetId, code, NEW_PASSWORD, IP);
		expect(confirm).toEqual({ msg: 'Your password has been updated. You can now log in.' });

		// The stored value is a FRESH Argon2id hash of the new password.
		const hash = await storedPasswordHash(scratchUserId);
		expect(hash.startsWith('$argon2')).toBe(true);
		expect(await Bun.password.verify(NEW_PASSWORD, hash)).toBe(true);
		expect(await Bun.password.verify(OLD_PASSWORD, hash)).toBe(false);

		// The entry is burned: the same code can never be replayed.
		expect(__test.loadPasswordReset(resetId)).toBeNull();
		expect(await confirmCode(resetId, code, NEW_PASSWORD)).toBe(
			'password_reset.invalid_or_expired',
		);

		// Session eviction (wire-invisible hardening — WIRE_CONTRACT entry).
		expect(getSession(stolenToken)).toBeNull();

		// The owner was notified that the password changed.
		expect(sentMails).toHaveLength(1);
		expect(sentMails[0]?.subject).toBe('Your Dédalo password was changed');
	});

	test('the identifier may be the EMAIL as well as the username', async () => {
		sentMails.length = 0;
		await requestPasswordReset(EMAIL, IP);
		expect(sentMails).toHaveLength(1);
		expect(sentMails[0]?.to).toBe(EMAIL);
	});
});

describe('OPS-06 — the per-account inbox cap holds across source addresses (RDA-1636)', () => {
	test('one address requested from rotating sources: exactly the cap in mails, then throttled_account; another account still gets its mail', async () => {
		const mark = await activityMark();
		for (let n = 0; n < LOGIN_MAX_ATTEMPTS + 3; n++)
			await requestPasswordReset(EMAIL, `198.51.100.${n + 20}`);
		expect(sentMails.map((mail) => mail.to)).toEqual(Array(LOGIN_MAX_ATTEMPTS).fill(EMAIL));
		const causes: unknown[] = [];
		for (const deadline = Date.now() + 3000; Date.now() < deadline; await Bun.sleep(50)) {
			// By THIS test's source addresses: a request row is written off the response
			// path, so the previous test's row for the same EMAIL can land after `mark`.
			const rows = (await activityRowsSince(mark, 1, -666)).filter(
				(row) => row.data.username === EMAIL && row.host.startsWith('198.51.100.'),
			);
			causes.splice(0, causes.length, ...rows.map((row) => row.data.cause));
			if (causes.length >= LOGIN_MAX_ATTEMPTS + 3) break;
		}
		expect(causes.filter((cause) => cause === 'throttled_account')).toHaveLength(3);
		// control: the cap is the account's, not the mailer's
		await setActive(inactiveUserId, '1');
		try {
			sentMails.length = 0;
			await requestPasswordReset(`${RUN_TAG}_inactive`, '198.51.100.19');
			expect(sentMails).toHaveLength(1);
		} finally {
			await setActive(inactiveUserId, '2');
		}
	}, 60_000);
});

describe('RCY-162 — one address, many spellings: no spelling of it reaches the lookup', () => {
	test('LOGIN_MAX_ATTEMPTS + 3 spellings of the email, from rotating sources: no mail', async () => {
		const spellings = [
			...Array.from({ length: LOGIN_MAX_ATTEMPTS + 1 }, (_, n) => `n${n} <${EMAIL}>`),
			EMAIL.replace('@', '\u0000@'),
			`${EMAIL.slice(0, 3)}\r\n${EMAIL.slice(3)}`,
		];
		for (const [n, spelling] of spellings.entries())
			await requestPasswordReset(spelling, `198.51.100.${(n % 200) + 20}`);
		expect(sentMails).toHaveLength(0);
	}, 60_000);

	test('control: the address itself, after them, still sends (the spellings spent no account slot)', async () => {
		for (let n = 0; n < LOGIN_MAX_ATTEMPTS + 1; n++)
			await requestPasswordReset(`n${n} <${EMAIL}>`, `198.51.100.${n + 20}`);
		await requestPasswordReset(EMAIL, IP);
		expect(sentMails).toHaveLength(1);
		expect(sentMails[0]?.to).toBe(EMAIL);
	}, 60_000);
});

describe('RCX-291 — another account claiming the same email cannot disable recovery', () => {
	test('a username that is an address still resolves its owner; the bare email (two holders) sends nothing', async () => {
		const ownerName = `${RUN_TAG}_owner@example.test`;
		const hash = await Bun.password.hash(OLD_PASSWORD, { algorithm: 'argon2id' });
		const owner = userColumns(ownerName, ownerName, '1');
		(owner.string.dd133[0] as { value: string }).value = hash;
		// A colleague sets THEIR dd134 to the owner's address (self-editable, no uniqueness).
		const claimant = userColumns(`${RUN_TAG}_claimant`, ownerName, '1');
		(claimant.string.dd133[0] as { value: string }).value = hash;
		const ownerId = await insertMatrixRecordWithCounter(USERS_TABLE, USERS_SECTION_TIPO, owner);
		const claimantId = await insertMatrixRecordWithCounter(
			USERS_TABLE,
			USERS_SECTION_TIPO,
			claimant,
		);
		try {
			sentMails.length = 0;
			const byUsername = await requestPasswordReset(ownerName, IP);
			expect(sentMails).toHaveLength(1);
			expect(__test.loadPasswordReset(byUsername.reset_id)?.userId).toBe(ownerId);
		} finally {
			await cleanupScratchUser(ownerId);
			await cleanupScratchUser(claimantId);
		}
	});

	// RCY-424: the ambiguity leg used to send an UPPERCASED address, which matches no
	// row at all — the two-holders branch never ran. Here the owner's username is NOT
	// the address, so the exact address reaches the email lookup and finds two holders.
	test('the bare address held by two accounts sends nothing and names both; one holder sends', async () => {
		const shared = `${RUN_TAG}_shared@example.test`;
		const hash = await Bun.password.hash(OLD_PASSWORD, { algorithm: 'argon2id' });
		const owner = userColumns(`${RUN_TAG}_owner2`, shared, '1');
		(owner.string.dd133[0] as { value: string }).value = hash;
		const claimant = userColumns(`${RUN_TAG}_claimant2`, shared, '1');
		(claimant.string.dd133[0] as { value: string }).value = hash;
		const ownerId = await insertMatrixRecordWithCounter(USERS_TABLE, USERS_SECTION_TIPO, owner);
		const claimantId = await insertMatrixRecordWithCounter(
			USERS_TABLE,
			USERS_SECTION_TIPO,
			claimant,
		);
		const warned: string[] = [];
		const realWarn = console.warn;
		console.warn = (...args: unknown[]) => {
			warned.push(args.map(String).join(' '));
		};
		try {
			sentMails.length = 0;
			await requestPasswordReset(shared, '203.0.113.10');
			expect(sentMails).toHaveLength(0);
			const line = warned.find((text) => text.includes('matches 2 accounts'));
			expect(line).toContain(`dd128/${ownerId}`);
			expect(line).toContain(`dd128/${claimantId}`);

			// control: the claimant gives the address back → the one holder gets the code
			await sql.unsafe(
				`UPDATE matrix_users SET string = jsonb_set(string, '{dd134,0,value}', to_jsonb($2::text))
				  WHERE section_tipo = $1 AND section_id = $3`,
				[USERS_SECTION_TIPO, `${RUN_TAG}_other@example.test`, claimantId],
			);
			resetSessionStoreForTests();
			sentMails.length = 0;
			const answer = await requestPasswordReset(shared, '203.0.113.11');
			expect(sentMails).toHaveLength(1);
			expect(sentMails[0]?.to).toBe(shared);
			expect(__test.loadPasswordReset(answer.reset_id)?.userId).toBe(ownerId);
		} finally {
			console.warn = realWarn;
			await cleanupScratchUser(ownerId);
			await cleanupScratchUser(claimantId);
		}
	});
});

describe('ACTIVITY (2026-12-10) — every request, every refusal, the reset and its revocation', () => {
	const ANONYMOUS = -666;
	const [LOG_IN, LOG_OUT, SAVE] = [1, 2, 5];
	/**
	 * The anonymous reset rows of ONE source address, polled. Other gates write -666
	 * LOG IN rows too, and an earlier test's request row can land after `mark`.
	 */
	async function resetRows(mark: number, host: string, result: string, atLeast: number) {
		const deadline = Date.now() + 3000;
		for (;;) {
			const rows = (await activityRowsSince(mark, LOG_IN, ANONYMOUS)).filter(
				(row) =>
					row.host === host &&
					row.data.result === result &&
					String(row.data.username ?? '').includes(RUN_TAG),
			);
			if (rows.length >= atLeast || Date.now() > deadline) return rows;
			await Bun.sleep(50);
		}
	}

	test('a request writes a row on EVERY path — hit and miss alike, the identifier and cause', async () => {
		const source = '203.0.113.44';
		const mark = await activityMark();
		await requestPasswordReset(`${RUN_TAG}_nobody`, source);
		await requestCode(source);
		const rows = await resetRows(mark, source, 'reset_requested', 2);
		expect(
			rows.map((row) => [row.where, row.host, row.data.username, row.data.cause, row.data.user_id]),
		).toEqual([
			['dd229', source, `${RUN_TAG}_nobody`, 'no_single_active_account', undefined],
			['dd229', source, USERNAME, 'code_issued', scratchUserId],
		]);
		expect(JSON.stringify(rows)).not.toMatch(/\b\d{8}\b/); // never the code
	});

	test('a refused confirm writes reset_denied with the refusal code', async () => {
		const { resetId, code } = await requestCode();
		const mark = await activityMark();
		const wrong = code === '00000000' ? '00000001' : '00000000';
		expect(await confirmCode(resetId, wrong, NEW_PASSWORD)).toBe(
			'password_reset.invalid_or_expired',
		);
		const rows = (await activityRowsSince(mark, LOG_IN, ANONYMOUS)).filter(
			(row) => row.data.result === 'reset_denied',
		);
		expect(rows.map((row) => [row.where, row.host, row.data.cause])).toEqual([
			['dd229', IP, 'password_reset.invalid_or_expired'],
		]);
	});

	test('a reset writes SAVE on dd133 by the owner, and its revocation writes LOG OUT', async () => {
		createSession(scratchUserId, USERNAME, false);
		const { resetId, code } = await requestCode();
		const mark = await activityMark();
		await confirmPasswordReset(resetId, code, NEW_PASSWORD, IP);
		const saves = await activityRowsSince(mark, SAVE, scratchUserId, { atLeast: 1 });
		expect(saves.map((row) => [row.where, row.host, row.data.action, row.data.section_id])).toEqual(
			[['dd133', IP, 'password_reset', scratchUserId]],
		);
		const logouts = await activityRowsSince(mark, LOG_OUT, scratchUserId, { atLeast: 1 });
		expect(logouts).toHaveLength(1);
		expect(logouts[0]?.data).toMatchObject({
			cause: 'revocation',
			user_id: scratchUserId,
			sessions_ended: 1,
		});
		expect(JSON.stringify([...saves, ...logouts])).not.toContain(NEW_PASSWORD);
	});
});

describe('RDA-169 — a request in flight across a revocation', () => {
	/** Run `during` inside the hash of the emailed code: after the account read, before the store. */
	async function requestWhile(during: () => Promise<void>, times = 1): Promise<string> {
		const realHash = Bun.password.hash.bind(Bun.password);
		let interleaved = 0;
		const hash = spyOn(Bun.password, 'hash').mockImplementation((async (
			value: string,
			options?: Parameters<typeof realHash>[1],
		) => {
			if (/^\d{8}$/.test(value) && interleaved < times) {
				interleaved++;
				await during();
			}
			return await realHash(value, options);
		}) as typeof Bun.password.hash);
		sentMails.length = 0;
		try {
			const response = await requestPasswordReset(USERNAME, IP);
			expect(interleaved).toBe(times);
			return response.reset_id;
		} finally {
			hash.mockRestore();
		}
	}
	const setEmail = (email: string) =>
		sql.unsafe(
			`UPDATE matrix_users SET string = jsonb_set(string, '{dd134,0,value}', to_jsonb($3::text))
			 WHERE section_tipo = $1 AND section_id = $2`,
			[USERS_SECTION_TIPO, scratchUserId, email],
		);

	test('the recovery address changes during the hash: the code goes to the NEW address, never the old', async () => {
		const moved = `moved_${EMAIL}`;
		try {
			const resetId = await requestWhile(async () => {
				await setEmail(moved);
				revokeAccountAccess(scratchUserId, 'recovery email changed (test)');
			});
			expect(sentMails.map((mail) => mail.to)).toEqual([moved]);
			expect(__test.loadPasswordReset(resetId)?.userId).toBe(scratchUserId);
		} finally {
			await setEmail(EMAIL);
		}
	});

	test('a revocation during every try: the generic answer, no code stored, no mail', async () => {
		const resetId = await requestWhile(async () => {
			revokeAccountAccess(scratchUserId, 'revoked again (test)');
		}, 2);
		expect(sentMails).toEqual([]);
		expect(__test.loadPasswordReset(resetId)).toBeNull();
	});
});

describe('P2-20 — the changed-password notice is isolated from the reset', () => {
	const ANONYMOUS = -666;
	const [LOG_IN, SAVE] = [1, 5];

	test('N1 a notice that throws: the reset stands, answers success, and the audit says failed', async () => {
		const { resetId, code } = await requestCode();
		const mark = await activityMark();
		noticeThrows = true;
		sentMails.length = 0;
		const confirm = await confirmPasswordReset(resetId, code, NEW_PASSWORD, IP);
		expect(confirm).toEqual({ msg: 'Your password has been updated. You can now log in.' });
		// The floor: the notice WAS attempted (and threw).
		expect(sentMails.map((mail) => mail.subject)).toEqual([NOTICE_SUBJECT]);
		expect(await Bun.password.verify(NEW_PASSWORD, await storedPasswordHash(scratchUserId))).toBe(
			true,
		);
		const saves = await activityRowsSince(mark, SAVE, scratchUserId, { atLeast: 1 });
		expect(saves.map((row) => [row.data.action, row.data.notice])).toEqual([
			['password_reset', 'failed'],
		]);
		const denied = (await activityRowsSince(mark, LOG_IN, ANONYMOUS)).filter(
			(row) => row.data.result === 'reset_denied',
		);
		expect(denied).toEqual([]);
	});

	test('N2 a notice that was sent: the audit says sent', async () => {
		const { resetId, code } = await requestCode();
		const mark = await activityMark();
		await confirmPasswordReset(resetId, code, NEW_PASSWORD, IP);
		const saves = await activityRowsSince(mark, SAVE, scratchUserId, { atLeast: 1 });
		expect(saves.map((row) => row.data.notice)).toEqual(['sent']);
	});

	test('N3 a mailer that refuses the notice: the reset stands, the audit says failed', async () => {
		const { resetId, code } = await requestCode();
		const mark = await activityMark();
		mailerResult = { ok: false, code: 'mail.refused', msg: 'planted refusal' };
		sentMails.length = 0;
		const confirm = await confirmPasswordReset(resetId, code, NEW_PASSWORD, IP);
		expect(confirm).toEqual({ msg: 'Your password has been updated. You can now log in.' });
		expect(sentMails.map((mail) => mail.subject)).toEqual([NOTICE_SUBJECT]);
		const saves = await activityRowsSince(mark, SAVE, scratchUserId, { atLeast: 1 });
		expect(saves.map((row) => row.data.notice)).toEqual(['failed']);
	});

	test('N4 an account left with no address: the reset stands, the audit says no_address', async () => {
		const { resetId, code } = await requestCode();
		// the address goes AFTER the code was sent to it (the account edited in between)
		await sql.unsafe(
			`UPDATE matrix_users SET string = string - 'dd134' WHERE section_tipo = $1 AND section_id = $2`,
			[USERS_SECTION_TIPO, scratchUserId],
		);
		try {
			const mark = await activityMark();
			sentMails.length = 0;
			const confirm = await confirmPasswordReset(resetId, code, NEW_PASSWORD, IP);
			expect(confirm).toEqual({ msg: 'Your password has been updated. You can now log in.' });
			expect(sentMails).toEqual([]);
			const saves = await activityRowsSince(mark, SAVE, scratchUserId, { atLeast: 1 });
			expect(saves.map((row) => row.data.notice)).toEqual(['no_address']);
		} finally {
			await sql.unsafe(
				`UPDATE matrix_users SET string = jsonb_set(string, '{dd134}', $3::text::jsonb)
				  WHERE section_tipo = $1 AND section_id = $2`,
				[
					USERS_SECTION_TIPO,
					scratchUserId,
					JSON.stringify([{ id: 1, lang: 'lg-nolan', value: EMAIL }]),
				],
			);
		}
	});
});

describe('confirm guards', () => {
	test('malformed reset_id shapes are rejected without touching the store', async () => {
		for (const bad of ['', 'short', 'A'.repeat(32), 'g'.repeat(32), 'a'.repeat(31)]) {
			expect(await confirmCode(bad, '12345678', NEW_PASSWORD)).toBe(
				'password_reset.invalid_or_expired',
			);
		}
	});

	test('weak password refuses WITHOUT consuming the code, which still works after', async () => {
		const { resetId, code } = await requestCode();
		expect(await confirmCode(resetId, code, 'short')).toBe('password_reset.weak_password');
		expect(__test.loadPasswordReset(resetId)?.attempts).toBe(0);

		const ok = await confirmPasswordReset(resetId, code, NEW_PASSWORD, IP);
		expect(ok.msg).toBe('Your password has been updated. You can now log in.');
	});

	test('wrong codes hit the attempt cap; then even the correct code fails', async () => {
		const before = await storedPasswordHash(scratchUserId);
		const { resetId, code } = await requestCode();
		const wrongCode = code === '00000000' ? '00000001' : '00000000';

		// Attempts 1..4 → generic invalid_or_expired; the 5th (the cap) burns it.
		for (let attempt = 1; attempt <= 4; attempt++) {
			expect(await confirmCode(resetId, wrongCode, NEW_PASSWORD)).toBe(
				'password_reset.invalid_or_expired',
			);
		}
		expect(await confirmCode(resetId, wrongCode, NEW_PASSWORD)).toBe(
			'password_reset.too_many_attempts',
		);
		expect(__test.loadPasswordReset(resetId)).toBeNull();

		// …and the id stays spent: even the right code verifies nothing.
		expect(await confirmCode(resetId, code, NEW_PASSWORD)).toBe('password_reset.too_many_attempts');
		expect(await storedPasswordHash(scratchUserId)).toBe(before);
	});

	// RDA-927: step 1 hands EVERY caller a reset id. A confirm that answers, counts or
	// costs differently for the id of a real account tells an anonymous caller it exists.
	test('an id issued for no account answers and costs exactly like a live one, throttle included', async () => {
		const live = await requestCode();
		const dead = await requestPasswordReset(`${RUN_TAG}_nobody`, IP);
		expect(__test.loadPasswordReset(live.resetId)).not.toBeNull(); // FLOOR: one names a stored code…
		expect(__test.loadPasswordReset(dead.reset_id)).toBeNull(); // …and the other does not
		const wrongCode = live.code === '00000000' ? '00000001' : '00000000';
		const verify = spyOn(Bun.password, 'verify');
		/** Weak password first, then wrong codes past the code's cap and the bucket's. */
		const run = async (resetId: string): Promise<[string, number][]> => {
			const answers: [string, number][] = [];
			for (const password of ['short', ...Array(LOGIN_MAX_ATTEMPTS + 1).fill(NEW_PASSWORD)]) {
				const before = verify.mock.calls.length;
				const answer = await confirmCode(resetId, wrongCode, password);
				answers.push([answer, verify.mock.calls.length - before]);
			}
			return answers;
		};
		try {
			const answered = await run(live.resetId);
			expect(await run(dead.reset_id)).toEqual(answered);
			expect(answered.slice(0, 6)).toEqual([
				['password_reset.weak_password', 0],
				...Array(4).fill(['password_reset.invalid_or_expired', 1]),
				['password_reset.too_many_attempts', 1],
			]);
		} finally {
			verify.mockRestore();
		}
	}, 60_000);

	test('a weak-password probe spends the throttle too (SEC7-018)', async () => {
		const { resetId } = await requestCode();
		for (let n = 0; n < LOGIN_MAX_ATTEMPTS; n++)
			expect(await confirmCode(resetId, '12345678', 'short')).toBe('password_reset.weak_password');
		expect(await confirmCode(resetId, '12345678', 'short')).toBe(
			'password_reset.too_many_attempts',
		);
	});

	test('an expired entry is refused and cleaned up', async () => {
		const resetId = 'ab'.repeat(16);
		const codeHash = await Bun.password.hash('12345678', { algorithm: 'argon2id' });
		storePasswordReset(resetId, scratchUserId, codeHash, 0); // expires this second
		await Bun.sleep(1100);
		expect(await confirmCode(resetId, '12345678', NEW_PASSWORD)).toBe(
			'password_reset.invalid_or_expired',
		);
		expect(__test.loadPasswordReset(resetId)).toBeNull();
	});
});

describe('mailer (real module, no network)', () => {
	test('unconfigured SMTP host refuses without sending', async () => {
		// The suite env carries no DEDALO_SMTP_HOST, so the real sendMail must
		// refuse up-front — this is the hermetic no-config guard.
		const response = await REAL_MAILER.sendMail({
			to: 'someone@example.test',
			subject: 'x',
			bodyText: 'y',
		});
		expect(response.ok).toBe(false);
		expect(response.code).toBe('mailer.not_configured');
	});

	test('email helpers strip header-injection payloads', () => {
		expect(REAL_MAILER.cleanEmail('a@b.co\r\nBcc: evil@x.y')).toBe('a@b.coBcc: evil@x.y');
		expect(REAL_MAILER.isValidEmail('a@b.co')).toBe(true);
		expect(REAL_MAILER.isValidEmail('not-an-email')).toBe(false);
		expect(REAL_MAILER.cleanEmail('Name <a@b.co>')).toBe('a@b.co');
	});
});
