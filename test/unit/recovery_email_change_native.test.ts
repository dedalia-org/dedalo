/**
 * THE RECOVERY EMAIL IS AN ACCOUNT CREDENTIAL (RCY-160, owner ruling E8 2026-12-11 —
 * WC-2026-12-13-recovery-email-current-password; security/recovery_email_change.ts).
 *
 * The hijack this closes: an attacker with ANY live session of user U saved
 * dd128/U dd134 = attacker@x through the ordinary save door — no proof, no session
 * ended, no mail — then ran the password recovery with U's username and got the code
 * mailed to themself. The legs prove the OUTCOMES of the ruling, through the REAL wire
 * door (api/dispatch.ts dispatchRqo — CSRF, the write door, the handler, the
 * record-write chokepoint) wherever a wire exists:
 *
 *   A. a self change WITHOUT the proof is refused (`auth.current_password_required`),
 *      nothing written, nothing ended, nothing mailed;
 *   B. a WRONG proof is refused the same, and is counted on the LOGIN's own account
 *      bucket (exactly one attempt per wrong proof);
 *   C. the throttle is SHARED with the login, both ways: wrong proofs lock the login,
 *      and a locked bucket refuses even the RIGHT proof before any verify
 *      (`auth.current_password_throttled`);
 *   D. the RIGHT proof saves; the account's OTHER session ends, the ACTING one is
 *      kept, the pending recovery code is dropped, and the PREVIOUS address is mailed
 *      a notice that names no address;
 *   E. a rolled-back change mails nothing and ends nothing;
 *   F. an ADMIN changing another account's dd134 needs no proof, yet the change is
 *      still the transition (every session of the target ends) and still noticed;
 *   G. the whole-record write (the Time Machine's restore door) and the atomic append
 *      meet the same proof;
 *      root on its OWN record too (no write lands: the refusal is before it);
 *   H. the secret is never persisted nor logged: it leaves the RQO at the dispatch
 *      door, and appears in no console line, no response, no Time Machine row and no
 *      activity row; the parse door bounds it;
 *   I. a mail failure does not fail the committed change (fail-soft, logged).
 *
 * Generic `test` TLD rule (AGENTS.md): the situation is BUILT here — scratch dd128
 * records with real Argon2id credentials, inserted through the counter-allocating
 * writer and deleted in afterAll with their TM rows. dd128/dd132/dd133/dd134 are
 * seed-shipped (every installation has them) and have no `test` twin. The mailer is
 * mocked (no network) and captures every send.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
	deleteMatrixRecord,
	insertMatrixRecordWithCounter,
} from '../../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import * as realMailerModule from '../../src/core/mailer/mailer.ts';
import { ARGON2_OPTIONS } from '../../src/core/security/argon2_params.ts';
import {
	__test,
	buildAccountThrottleKey,
	createSession,
	getSession,
	isThrottled,
	LOGIN_MAX_ATTEMPTS,
	resetSessionStoreForTests,
	type Session,
	storePasswordReset,
} from '../../src/core/security/session_store.ts';

// Capture the REAL module ONCE and re-install it in afterAll (mock.restore() does not
// revert mock.module — the password_reset_native pattern).
const REAL_MAILER = { ...realMailerModule };
const sentMails: { to: string; subject: string; bodyText: string }[] = [];
let mailerResult: { ok: boolean; code?: string; msg: string } = { ok: true, msg: 'OK. Mail sent' };
mock.module('../../src/core/mailer/mailer.ts', () => ({
	...REAL_MAILER,
	sendMail: async (options: { to: string; subject: string; bodyText: string }) => {
		sentMails.push({ to: options.to, subject: options.subject, bodyText: options.bodyText });
		return { ...mailerResult };
	},
}));

// Imported AFTER the mock: everything that can reach the mailer.
const { dispatchRqo } = await import('../../src/core/api/dispatch.ts');
const { rqoSchema } = await import('../../src/core/concepts/rqo.ts');
const { saveComponentData } = await import('../../src/core/section/record/save_component.ts');
const { persistAppendedKeyItems, persistRecordColumns, persistRecordKeys } = await import(
	'../../src/core/section_record/index.ts'
);
const { login } = await import('../../src/core/security/auth.ts');
const { CurrentPasswordProof } = await import('../../src/core/security/current_password_proof.ts');
const { clearPermissionsCache, clearPrincipalCache, clearUserProjectsCache, resolvePrincipal } =
	await import('../../src/core/security/permissions.ts');
const { runWithRequestContext } = await import('../../src/core/security/request_context.ts');

const USERS_TABLE = 'matrix_users';
const USERS = 'dd128';
const USERNAME = 'dd132';
const PASSWORD = 'dd133';
const EMAIL = 'dd134';
const RUN_TAG = `rcy160_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const PASSPHRASE = `scratch_${RUN_TAG}_Secret_91`;
const NOTICE_SUBJECT = 'Your Dédalo recovery email was changed';

const created: number[] = [];
let rootSession: Session;
let rootToken = '';

/** One scratch account: id, username, the address it starts with. */
interface Account {
	id: number;
	username: string;
	email: string;
}

let accountCounter = 0;
async function insertAccount(): Promise<Account> {
	accountCounter += 1;
	const username = `${RUN_TAG}_u${String(accountCounter)}`;
	const email = `${username}@old.example.test`;
	const hash = await Bun.password.hash(PASSPHRASE, ARGON2_OPTIONS);
	const id = await insertMatrixRecordWithCounter(USERS_TABLE, USERS, {
		relation: {
			dd131: [
				{
					id: 1,
					type: 'dd151',
					section_id: '1',
					section_tipo: 'dd64',
					from_component_tipo: 'dd131',
				},
			],
		},
		string: {
			[USERNAME]: [{ id: 1, lang: 'lg-nolan', value: username }],
			[PASSWORD]: [{ id: 1, lang: 'lg-nolan', value: hash }],
			[EMAIL]: [{ id: 1, lang: 'lg-nolan', value: email }],
		},
		data: { label: RUN_TAG, section_tipo: USERS, created_by_user_id: -1 },
	});
	created.push(id);
	clearPrincipalCache();
	clearPermissionsCache();
	clearUserProjectsCache();
	return { id, username, email };
}

/** A live session row of the account (the token, and the row as the door reads it). */
function openSession(account: Account): { token: string; session: Session } {
	const token = createSession(account.id, account.username, false);
	const session = getSession(token);
	if (session === null) throw new Error('scratch session did not open');
	return { token, session };
}

async function storedEmail(userId: number): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT string->$3->0->>'value' AS email FROM matrix_users WHERE section_tipo = $1 AND section_id = $2`,
		[USERS, userId, EMAIL],
	)) as { email: string | null }[];
	return rows[0]?.email ?? null;
}

/** The save RQO the client sends for the account's own dd134. */
function emailSaveRqo(
	userId: number,
	email: string,
	currentPassword?: string,
): Record<string, unknown> {
	return {
		action: 'save',
		dd_api: 'dd_core_api',
		source: {
			model: 'component_email',
			tipo: EMAIL,
			section_tipo: USERS,
			section_id: userId,
			lang: 'lg-nolan',
		},
		data: {
			changed_data: [{ action: 'set_data', value: [{ id: 1, lang: 'lg-nolan', value: email }] }],
		},
		...(currentPassword === undefined ? {} : { current_password: currentPassword }),
	};
}

/** Drive the REAL dispatch door as `session`, from `clientIp`. Answers {status, code}. */
async function dispatchAs(
	session: Session,
	rqo: Record<string, unknown>,
	clientIp = '127.0.0.1',
): Promise<{ status: number; code: string | null; body: unknown }> {
	const result = await dispatchRqo(
		rqo as never,
		{
			requestId: crypto.randomUUID(),
			clientIp,
			session,
			csrfCandidate: session.csrfToken,
			bodyContentType: 'application/json',
		} as never,
	);
	const body = result.body as { ok?: boolean; error?: { code?: string } };
	return {
		status: result.status,
		code: body.ok === false ? (body.error?.code ?? '?') : null,
		body,
	};
}

/** A pending recovery code of the account (its id). */
async function pendingReset(userId: number): Promise<string> {
	const resetId = crypto.randomUUID().replaceAll('-', '');
	storePasswordReset(resetId, userId, await Bun.password.hash('12345678', ARGON2_OPTIONS), 600);
	return resetId;
}

beforeAll(() => {
	resetSessionStoreForTests();
	rootToken = createSession(-1, 'root', true);
	const session = getSession(rootToken);
	if (session === null) throw new Error('root scratch session did not open');
	rootSession = session;
});

beforeEach(() => {
	sentMails.length = 0;
	mailerResult = { ok: true, msg: 'OK. Mail sent' };
});

afterAll(async () => {
	mock.module('../../src/core/mailer/mailer.ts', () => REAL_MAILER);
	mock.restore();
	for (const id of created) {
		await deleteMatrixRecord(USERS_TABLE, USERS, id);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[USERS, id],
		);
	}
	resetSessionStoreForTests();
});

describe('A/B — a self change of the recovery email proves the current password', () => {
	test('A: no proof → auth.current_password_required; nothing written, ended or mailed', async () => {
		const account = await insertAccount();
		const acting = openSession(account);
		const other = openSession(account);
		const resetId = await pendingReset(account.id);
		const answer = await dispatchAs(
			acting.session,
			emailSaveRqo(account.id, 'attacker@evil.example.test'),
		);
		expect(answer.code).toBe('auth.current_password_required');
		expect(answer.status).toBe(403);
		expect(await storedEmail(account.id)).toBe(account.email);
		expect(getSession(other.token)).not.toBeNull();
		expect(__test.loadPasswordReset(resetId)).not.toBeNull();
		expect(sentMails).toHaveLength(0);
	});

	test('B: a WRONG proof is refused the same and counted once on the login account bucket', async () => {
		const account = await insertAccount();
		const acting = openSession(account);
		const accountKey = buildAccountThrottleKey('login', account.username);
		const wrongProofs = 3;
		for (let attempt = 0; attempt < wrongProofs; attempt += 1) {
			const answer = await dispatchAs(
				acting.session,
				emailSaveRqo(account.id, 'attacker@evil.example.test', 'not-the-password'),
				'198.51.100.21',
			);
			expect(answer.code).toBe('auth.current_password_required');
		}
		expect(await storedEmail(account.id)).toBe(account.email);
		// EXACTLY one counted attempt per wrong proof on the login's own account bucket.
		expect(isThrottled(accountKey, wrongProofs)).toBe(true);
		expect(isThrottled(accountKey, wrongProofs + 1)).toBe(false);
		expect(sentMails).toHaveLength(0);
	});
});

describe('C — the throttle is the LOGIN throttle, both ways', () => {
	test('wrong proofs lock the login; a locked bucket refuses the RIGHT proof before any verify', async () => {
		const account = await insertAccount();
		const acting = openSession(account);
		const ip = '198.51.100.33';
		for (let attempt = 0; attempt < LOGIN_MAX_ATTEMPTS; attempt += 1) {
			const answer = await dispatchAs(
				acting.session,
				emailSaveRqo(account.id, 'attacker@evil.example.test', `wrong_${String(attempt)}`),
				ip,
			);
			expect(answer.code).toBe('auth.current_password_required');
		}
		// the login from that source, with the RIGHT password, is now refused
		const refusedLogin = await login(account.username, PASSPHRASE, ip);
		expect(refusedLogin.ok).toBe(false);
		// and the proof door refuses the RIGHT password without verifying it
		const throttled = await dispatchAs(
			acting.session,
			emailSaveRqo(account.id, 'new@example.test', PASSPHRASE),
			ip,
		);
		expect(throttled.code).toBe('auth.current_password_throttled');
		expect(throttled.status).toBe(429);
		expect(await storedEmail(account.id)).toBe(account.email);
	});

	test('failed LOGINS lock the proof door for that source', async () => {
		const account = await insertAccount();
		const acting = openSession(account);
		const ip = '198.51.100.34';
		for (let attempt = 0; attempt < LOGIN_MAX_ATTEMPTS; attempt += 1) {
			expect((await login(account.username, `wrong_${String(attempt)}`, ip)).ok).toBe(false);
		}
		const throttled = await dispatchAs(
			acting.session,
			emailSaveRqo(account.id, 'new@example.test', PASSPHRASE),
			ip,
		);
		expect(throttled.code).toBe('auth.current_password_throttled');
		expect(await storedEmail(account.id)).toBe(account.email);
	});
});

describe('D — the right proof: saved, a transition, the OLD address told after COMMIT', () => {
	test('other session ended, acting kept, recovery code dropped, notice to the previous address', async () => {
		const account = await insertAccount();
		const acting = openSession(account);
		const other = openSession(account);
		const resetId = await pendingReset(account.id);
		const fresh = `${account.username}@new.example.test`;
		const answer = await dispatchAs(acting.session, emailSaveRqo(account.id, fresh, PASSPHRASE));
		expect(answer.code).toBeNull();
		expect(await storedEmail(account.id)).toBe(fresh);
		expect(getSession(acting.token)).not.toBeNull();
		expect(getSession(other.token)).toBeNull();
		expect(__test.loadPasswordReset(resetId)).toBeNull();
		expect(sentMails).toHaveLength(1);
		expect(sentMails[0]?.to).toBe(account.email);
		expect(sentMails[0]?.subject).toBe(NOTICE_SUBJECT);
		// the body names no address — neither the new one nor the old one
		expect(sentMails[0]?.bodyText).not.toContain(fresh);
		expect(sentMails[0]?.bodyText).not.toContain('@');
	});

	test('a same-value write tells nobody', async () => {
		const account = await insertAccount();
		const acting = openSession(account);
		const answer = await dispatchAs(
			acting.session,
			emailSaveRqo(account.id, account.email, PASSPHRASE),
		);
		expect(answer.code).toBeNull();
		expect(sentMails).toHaveLength(0);
	});
});

describe('E — a rolled-back change mails nothing and ends nothing', () => {
	test('the notice and the revocation ride the COMMIT-only lane', async () => {
		const account = await insertAccount();
		const acting = openSession(account);
		const other = openSession(account);
		const principal = await resolvePrincipal(account.id);
		const rolledBack = new Error('rollback on purpose');
		let thrown: unknown = null;
		try {
			await runWithRequestContext(
				{
					principal,
					session: acting.session,
					requestId: `${RUN_TAG}_rollback`,
					clientIp: '127.0.0.1',
					currentPasswordProof: new CurrentPasswordProof(PASSPHRASE),
				},
				() =>
					withTransaction(async () => {
						const saved = await saveComponentData({
							componentTipo: EMAIL,
							sectionTipo: USERS,
							sectionId: account.id,
							lang: 'lg-nolan',
							changedData: [
								{
									action: 'set_data',
									value: [{ id: 1, lang: 'lg-nolan', value: 'rolled@back.example.test' }],
								},
							],
							userId: account.id,
						});
						expect(saved.ok).toBe(true);
						throw rolledBack;
					}),
			);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBe(rolledBack);
		expect(await storedEmail(account.id)).toBe(account.email);
		expect(getSession(other.token)).not.toBeNull();
		expect(sentMails).toHaveLength(0);
	});
});

describe('F — an administrator changing ANOTHER account', () => {
	test('needs no proof; every session of the target ends; the previous address is told', async () => {
		const account = await insertAccount();
		const first = openSession(account);
		const second = openSession(account);
		const fresh = `${account.username}@admin-set.example.test`;
		const answer = await dispatchAs(rootSession, emailSaveRqo(account.id, fresh));
		expect(answer.code).toBeNull();
		expect(await storedEmail(account.id)).toBe(fresh);
		expect(getSession(first.token)).toBeNull();
		expect(getSession(second.token)).toBeNull();
		// the administrator's own session is not the target's: untouched
		expect(getSession(rootToken)).not.toBeNull();
		expect(sentMails.map((mail) => mail.to)).toEqual([account.email]);
	});
});

describe('G — every entry of the chokepoint, root included', () => {
	test('the whole-record write (the Time Machine restore door) meets the same proof', async () => {
		const account = await insertAccount();
		const acting = openSession(account);
		const principal = await resolvePrincipal(account.id);
		const live = (await sql.unsafe(
			'SELECT string FROM matrix_users WHERE section_tipo = $1 AND section_id = $2',
			[USERS, account.id],
		)) as { string: Record<string, unknown> }[];
		const image = {
			...(live[0]?.string ?? {}),
			[EMAIL]: [{ id: 1, lang: 'lg-nolan', value: 'restored@evil.example.test' }],
		};
		const code = await runWithRequestContext(
			{ principal, session: acting.session, requestId: `${RUN_TAG}_cols`, clientIp: '127.0.0.1' },
			async () => {
				try {
					await persistRecordColumns(
						{ table: USERS_TABLE, sectionTipo: USERS, sectionId: account.id },
						{ string: image } as never,
						false,
						{ actor: account.id },
					);
					return null;
				} catch (error) {
					return (error as { code?: string }).code ?? String(error);
				}
			},
		);
		expect(code).toBe('auth.current_password_required');
		expect(await storedEmail(account.id)).toBe(account.email);
	});

	test('the atomic append meets the same proof', async () => {
		const account = await insertAccount();
		const acting = openSession(account);
		const principal = await resolvePrincipal(account.id);
		const code = await runWithRequestContext(
			{ principal, session: acting.session, requestId: `${RUN_TAG}_append`, clientIp: '127.0.0.1' },
			async () => {
				try {
					await persistAppendedKeyItems(
						{ table: USERS_TABLE, sectionTipo: USERS, sectionId: account.id },
						'string',
						EMAIL,
						[{ id: 2, lang: 'lg-nolan', value: 'appended@evil.example.test' }],
						false,
						{ actor: account.id },
					);
					return null;
				} catch (error) {
					return (error as { code?: string }).code ?? String(error);
				}
			},
		);
		expect(code).toBe('auth.current_password_required');
		const rows = (await sql.unsafe(
			'SELECT jsonb_array_length(string->$3) AS n FROM matrix_users WHERE section_tipo = $1 AND section_id = $2',
			[USERS, account.id, EMAIL],
		)) as { n: number }[];
		expect(rows[0]?.n).toBe(1);
	});

	test('root on its OWN record proves its password too (refused before the write)', async () => {
		const principal = await resolvePrincipal(-1);
		const before = await storedEmail(-1);
		const code = await runWithRequestContext(
			{ principal, session: rootSession, requestId: `${RUN_TAG}_root`, clientIp: '127.0.0.1' },
			async () => {
				try {
					await persistRecordKeys(
						{ table: USERS_TABLE, sectionTipo: USERS, sectionId: -1 },
						[
							{
								column: 'string',
								key: EMAIL,
								value: [{ id: 1, lang: 'lg-nolan', value: 'root@evil.example.test' }],
							},
						],
						false,
						{ actor: -1 },
					);
					return null;
				} catch (error) {
					return (error as { code?: string }).code ?? String(error);
				}
			},
		);
		expect(code).toBe('auth.current_password_required');
		expect(await storedEmail(-1)).toBe(before);
	});
});

describe('H — the secret is never persisted nor logged', () => {
	test('it leaves the RQO at the door and reaches no log line, response, TM or activity row', async () => {
		const account = await insertAccount();
		const acting = openSession(account);
		const maxTm = (await sql.unsafe(
			'SELECT coalesce(max(id), 0) AS id FROM matrix_time_machine',
		)) as { id: number }[];
		const maxActivity = (await sql.unsafe(
			'SELECT coalesce(max(id), 0) AS id FROM matrix_activity',
		)) as {
			id: number;
		}[];
		const rqo = {
			...emailSaveRqo(account.id, `${account.username}@h.example.test`, PASSPHRASE),
			idempotency_key: `${RUN_TAG}_h_key_0001`.replaceAll(/[^A-Za-z0-9_-]/g, '_'),
		};
		const lines: string[] = [];
		const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
		const saved = methods.map((name) => console[name]);
		for (const name of methods) {
			console[name] = (...args: unknown[]) => {
				lines.push(args.map((arg) => (typeof arg === 'string' ? arg : Bun.inspect(arg))).join(' '));
			};
		}
		let answer: Awaited<ReturnType<typeof dispatchAs>>;
		try {
			answer = await dispatchAs(acting.session, rqo);
			// a refused proof logs too — the refusal line must not carry the secret either
			await dispatchAs(
				acting.session,
				emailSaveRqo(account.id, 'x@h.example.test', `${PASSPHRASE}_wrong`),
			);
		} finally {
			methods.forEach((name, index) => {
				console[name] = saved[index] as never;
			});
		}
		expect(answer.code).toBeNull();
		expect(Object.hasOwn(rqo, 'current_password')).toBe(false);
		expect(lines.join('\n')).not.toContain(PASSPHRASE);
		expect(JSON.stringify(answer.body)).not.toContain(PASSPHRASE);
		const tm = (await sql.unsafe(
			'SELECT count(*)::int AS n FROM matrix_time_machine t WHERE id > $1 AND t::text LIKE $2',
			[maxTm[0]?.id ?? 0, `%${PASSPHRASE}%`],
		)) as { n: number }[];
		const activity = (await sql.unsafe(
			'SELECT count(*)::int AS n FROM matrix_activity t WHERE id > $1 AND t::text LIKE $2',
			[maxActivity[0]?.id ?? 0, `%${PASSPHRASE}%`],
		)) as { n: number }[];
		// positive control: the change itself DID land in the Time Machine
		const tmRows = (await sql.unsafe(
			'SELECT count(*)::int AS n FROM matrix_time_machine WHERE id > $1 AND section_tipo = $2 AND section_id = $3',
			[maxTm[0]?.id ?? 0, USERS, account.id],
		)) as { n: number }[];
		expect(tmRows[0]?.n ?? 0).toBeGreaterThan(0);
		expect(tm[0]?.n).toBe(0);
		expect(activity[0]?.n).toBe(0);
	});

	test('the parse door bounds the field and keeps it a string', () => {
		expect(
			rqoSchema.safeParse({ action: 'save', current_password: 'x'.repeat(1025) }).success,
		).toBe(false);
		expect(rqoSchema.safeParse({ action: 'save', current_password: 42 }).success).toBe(false);
		expect(rqoSchema.safeParse({ action: 'save', current_password: 'pw' }).success).toBe(true);
	});
});

describe('I — a mail failure does not fail the committed change', () => {
	test('the change stands, the failure is logged by user id', async () => {
		const account = await insertAccount();
		const acting = openSession(account);
		mailerResult = { ok: false, code: 'mailer.send_failed', msg: 'down' };
		const errors: string[] = [];
		const saved = console.error;
		console.error = (...args: unknown[]) => {
			errors.push(args.map(String).join(' '));
		};
		let answer: Awaited<ReturnType<typeof dispatchAs>>;
		try {
			answer = await dispatchAs(
				acting.session,
				emailSaveRqo(account.id, `${account.username}@i.example.test`, PASSPHRASE),
			);
		} finally {
			console.error = saved;
		}
		expect(answer.code).toBeNull();
		expect(sentMails).toHaveLength(1);
		expect(
			errors.some(
				(line) =>
					line.includes(`user_id=${String(account.id)}`) && line.includes('mailer.send_failed'),
			),
		).toBe(true);
		expect(errors.join('\n')).not.toContain(account.email);
	});
});
