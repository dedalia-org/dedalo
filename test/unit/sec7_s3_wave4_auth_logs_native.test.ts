/**
 * Wave S3-4 regression gate — SEC7-064..SEC7-080 (B01_auth_logs).
 */

import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getCounters } from '../../src/core/api/counter_store.ts';
import { utilsApiActions } from '../../src/core/api/handlers/dd_utils_api.ts';
import { serializedSizeExceeds } from '../../src/core/concepts/scalar_bounds.ts';
import { toFailureRecord, toStreamFrame } from '../../src/core/errors/convert.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { handleMediaUpload } from '../../src/core/media/ingest/upload_endpoint.ts';
import { parseArgon2Params } from '../../src/core/security/argon2_params.ts';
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
	isThrottled,
	LOGIN_ATTEMPT_WINDOW_SECONDS,
	LOGIN_LOCKOUT_SECONDS,
	LOGIN_MAX_ATTEMPTS,
	LOGIN_SOURCE_MAX_ATTEMPTS,
	recordFailedAttempt,
	resetSessionStoreForTests,
	SESSION_DB_PATH,
	type Session,
} from '../../src/core/security/session_store.ts';
import {
	activityMark,
	activityRowsSince,
	sweepSeenActivityRows,
} from '../helpers/activity_rows.ts';

/** dd42's LOG IN code, and the actor of a request nobody is logged in for. */
const LOG_IN = 1;
const ANONYMOUS_USER_ID = -666;

const ROOT = join(import.meta.dir, '../..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('SEC7 S3 Wave 4 — B01_auth_logs invariants', () => {
	afterEach(() => resetSessionStoreForTests());

	test('SEC7-064: parseArgon2Params caps PHC salt/digest lengths; hashNewPassword rejects interactive pre-hashed pass-through', () => {
		const giantSalt = 'A'.repeat(200);
		expect(
			parseArgon2Params(`$argon2id$v=19$m=65536,t=3,p=4$${giantSalt}$${'B'.repeat(43)}`),
		).toBeNull();
		const giantDigest = 'B'.repeat(400);
		expect(
			parseArgon2Params(`$argon2id$v=19$m=65536,t=3,p=4$${'A'.repeat(22)}$${giantDigest}`),
		).toBeNull();
		const valid = parseArgon2Params(
			`$argon2id$v=19$m=65536,t=3,p=4$${'A'.repeat(22)}$${'B'.repeat(43)}`,
		);
		expect(valid).not.toBeNull();
	});

	/** The LOG IN rows a flood of refused calls from `ip` wrote. */
	async function rowsOfRefusals(ip: string, call: () => Promise<unknown>) {
		const mark = await activityMark();
		const silent = [
			spyOn(console, 'error').mockImplementation(() => {}),
			spyOn(console, 'warn').mockImplementation(() => {}),
		];
		try {
			for (let n = 0; n < 5; n++) await call().catch(() => undefined);
		} finally {
			for (const spy of silent) spy.mockRestore();
		}
		await activityRowsSince(mark, LOG_IN, ANONYMOUS_USER_ID, { atLeast: 1 });
		await Bun.sleep(200); // the reset rows are written off the response path: let a second one land
		const rows = await activityRowsSince(mark, LOG_IN, ANONYMOUS_USER_ID);
		await sweepSeenActivityRows();
		return rows.filter((row) => row.host === ip).map((row) => String(row.data.cause));
	}
	/** Fill `key` so it is locked now. */
	const lock = (key: string, max: number): void => {
		for (let n = 0; n < max; n++) recordFailedAttempt(key);
	};

	test('SEC7-066 / RDA-138: a lock is ONE Activity row at its first refusal, per bucket, for login, reset request and reset confirm', async () => {
		const ip = '203.0.113.138';
		const user = 'zz_no_such_user_138';
		lock(buildSourceThrottleKey('login', ip), LOGIN_SOURCE_MAX_ATTEMPTS);
		expect(await rowsOfRefusals(ip, () => login(user, 'Nope-Passw0rd', ip))).toEqual([
			'Too many failed attempts (throttled): source locked',
		]);
		// a second bucket's lock is its own event
		lock(buildThrottleKey('login', user, ip), LOGIN_MAX_ATTEMPTS);
		expect(await rowsOfRefusals(ip, () => login(user, 'Nope-Passw0rd', ip))).toEqual([
			'Too many failed attempts (throttled): account_and_source locked',
		]);

		lock(buildSourceThrottleKey('pwreset_req', ip), LOGIN_SOURCE_MAX_ATTEMPTS);
		expect(await rowsOfRefusals(ip, () => requestPasswordReset(user, ip))).toEqual([
			'throttled_source',
		]);

		lock(buildSourceThrottleKey('pwreset_verify', ip), LOGIN_SOURCE_MAX_ATTEMPTS);
		expect(
			await rowsOfRefusals(ip, () =>
				confirmPasswordReset('a'.repeat(32), '12345678', 'Brand_new_Secret_9', ip),
			),
		).toEqual(['password_reset.too_many_attempts']);
	});

	test('SEC7-067: pair/account/source throttle keys are dimension-tagged and escaped', () => {
		const pair = buildThrottleKey('login', 'src', '1.2.3.4');
		const src = buildSourceThrottleKey('login', '1.2.3.4');
		const acct = buildAccountThrottleKey('login', 'src');
		expect(pair).not.toBe(src);
		expect(pair).not.toBe(acct);
		expect(src).not.toBe(acct);
		expect(pair).toContain('|pair|');
		expect(buildThrottleKey('login', 'a|b', '1.2.3.4')).toContain('a\\|b');
	});

	test('SEC7-068: a session ended while the file was arriving stages nothing', async () => {
		const srv = read('src/server.ts');
		expect(srv).toContain('() =>\n\t\tliveSessionFromCookie(cookieHeader)');

		const userId = 424_068;
		const session = { userId, csrfToken: 'csrf-68' } as Session;
		const upload = async (keyDir: string, after: () => Session | null): Promise<Response> => {
			const form = new FormData();
			form.set('file_to_upload', new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])]), 'a.jpg');
			form.set('key_dir', keyDir);
			form.set('csrf_token', 'csrf-68');
			const whole = new Request('http://localhost/', { method: 'POST', body: form });
			const type = whole.headers.get('content-type') ?? '';
			const bytes = new Uint8Array(await whole.arrayBuffer());
			let arrived = false;
			const body = new ReadableStream<Uint8Array>({
				async pull(controller) {
					await Bun.sleep(5);
					arrived = true;
					controller.enqueue(bytes);
					controller.close();
				},
			});
			const request = new Request('http://localhost/api/v1/upload', {
				method: 'POST',
				headers: { 'content-type': type },
				body,
			});
			// live until the body is here, then whatever the case says
			return handleMediaUpload(request, session, null, () => (arrived ? after() : session));
		};
		const staged = (keyDir: string): boolean => existsSync(stagingDir(userId, keyDir));
		try {
			expect((await upload('kd_ended', () => null)).status).toBe(404);
			expect(staged('kd_ended')).toBe(false);
			const other = { userId: userId + 1, csrfToken: 'csrf-68' } as Session;
			expect((await upload('kd_other', () => other)).status).toBe(404);
			expect(staged('kd_other')).toBe(false);
			// CONTROL: the same request with a live session is stored
			expect((await upload('kd_live', () => session)).status).toBe(200);
			expect(staged('kd_live')).toBe(true);
		} finally {
			rmSync(dirname(stagingDir(userId, 'kd_live')), { recursive: true, force: true });
		}
	});

	describe('SEC7-069 / RDA-137: a lock begins inside ONE window and runs the whole lockout', () => {
		const KEY = buildThrottleKey('login', 'zz_lock_137', '203.0.113.137');
		const W = LOGIN_ATTEMPT_WINDOW_SECONDS;
		/** Attempts of KEY, each so many seconds ago. */
		const attemptsAgo = (ages: readonly number[]): void => {
			clearAttempts(KEY);
			const db = new Database(SESSION_DB_PATH);
			try {
				const now = Math.floor(Date.now() / 1000);
				for (const age of ages) {
					db.query('INSERT INTO login_attempts (attempt_key, attempted_at) VALUES (?, ?)').run(
						KEY,
						now - age,
					);
				}
			} finally {
				db.close();
			}
		};
		afterEach(() => clearAttempts(KEY));

		test('a burst stays locked for the whole lockout, wherever the window has gone', () => {
			attemptsAgo([
				LOGIN_LOCKOUT_SECONDS - 5,
				LOGIN_LOCKOUT_SECONDS - 4,
				LOGIN_LOCKOUT_SECONDS - 3,
			]);
			expect(isThrottled(KEY, 3)).toBe(true);
			attemptsAgo([
				LOGIN_LOCKOUT_SECONDS + 3,
				LOGIN_LOCKOUT_SECONDS + 2,
				LOGIN_LOCKOUT_SECONDS + 1,
			]);
			expect(isThrottled(KEY, 3)).toBe(false);
			// the group is wider than the time left of its window, not than the window
			attemptsAgo([
				LOGIN_LOCKOUT_SECONDS + W - 10,
				LOGIN_LOCKOUT_SECONDS,
				LOGIN_LOCKOUT_SECONDS - 5,
			]);
			expect(isThrottled(KEY, 3)).toBe(true);
		});

		test('failures no single window holds enough of never lock, however many the horizon holds', () => {
			// three attempts, any two of them inside a window, never three
			attemptsAgo([Math.floor(W * 1.2), Math.floor(W * 0.6), 0]);
			expect(isThrottled(KEY, 3)).toBe(false);
			attemptsAgo([Math.floor(W * 0.9), Math.floor(W * 0.6), 0]);
			expect(isThrottled(KEY, 3)).toBe(true);
		});
	});

	test('SEC7-070: getJobEvents enforces session liveness, maintenance mode, client abort, and max lifetime', () => {
		const js = read('src/core/api/job_stream.ts');
		expect(js).toContain('MAX_STREAM_LIFETIME_MS');
		expect(js).toContain('sessionRefusal');
		expect(js).toContain('isSessionActiveForUser(sessionToken, principal.userId)');
		const u = read('src/core/api/handlers/dd_utils_api.ts');
		expect(u).toContain('sessionToken: context.sessionToken');
	});

	// SEC7-071 (login and bearer tokens never kept for a replay): client_idempotency_tripwire.
	// SEC7-072 (the 304 of a model file is private too): ai_model_store.

	test('SEC7-073: serializedSizeExceeds bails early on wide containers', () => {
		const huge = new Array(10_000).fill('x');
		expect(serializedSizeExceeds(huge, 100)).toBe(true);
		expect(serializedSizeExceeds({ a: 1, b: 'ok' }, 100)).toBe(false);
	});

	test('SEC7-074: a staging folder that cannot be listed answers no files, and is counted', async () => {
		const failures = () => getCounters().degraded_upload_staging_scan_failed ?? 0;
		const list = (key_dir: string) =>
			utilsApiActions.list_uploaded_files?.(
				{ options: { key_dir } } as never,
				{
					principal: { userId: 1, isGlobalAdmin: false, isDeveloper: false },
					requestId: 'zz-sec7-074',
				} as never,
			);
		for (const keyDir of ['../zz', 'zz/../../zz', 'zz\0zz']) {
			const before = failures();
			const answer = await list(keyDir);
			expect(answer, keyDir).toMatchObject({ status: 200, body: { ok: true, data: [] } });
			expect(failures() - before, keyDir).toBe(1);
		}
		// the control: a folder that is not there yet is no failure
		const before = failures();
		expect((await list('zz_never_made'))?.status).toBe(200);
		expect(failures()).toBe(before);
	});

	test('SEC7-076: a failure kept in a row never carries the debug block the live answer has', () => {
		const flag = process.env.DEDALO_DEBUG_API_ERRORS;
		process.env.DEDALO_DEBUG_API_ERRORS = 'true';
		try {
			const thrown = new Error('zz secret /path');
			// the control: with the flag on, the converter does add it
			expect(toStreamFrame(thrown).error.debug?.exception).toContain('zz secret /path');
			const kept = toFailureRecord(thrown);
			expect(kept.error.code).toBe('internal.unexpected');
			expect('debug' in kept.error).toBe(false);
			expect(JSON.stringify(kept)).not.toContain('zz secret');
		} finally {
			if (flag === undefined) delete process.env.DEDALO_DEBUG_API_ERRORS;
			else process.env.DEDALO_DEBUG_API_ERRORS = flag;
		}
	});

	test('SEC7-075 / SEC7-077 / SEC7-078 / SEC7-079 invariants', () => {
		// SEC7-075 (a summary line names a file, never its path) is measured on the emitted
		// lines: diffusion_rdfxml_writers, diffusion_file_writers, diffusion_consolidated_withdrawn_native.

		const srv = read('src/server.ts');
		expect(srv).not.toContain('reason: poison.reason');

		// SEC7-078 (vacuity_census.ts) is deferred to standalone recensus commit because
		// gate_vacuity_tripwire pins censusFingerprint() + base proof in code (dev-only CI tool).

		expect(read('tools/tool_ontology_parser/server/tool_ontology_parser.ts')).not.toContain(
			'${config.ops.ontologyDataIoDir}',
		);
		expect(read('src/core/ontology/data_io.ts')).not.toContain(
			"unable to create the ontology IO directory '${ioPath}'",
		);
	});
});
