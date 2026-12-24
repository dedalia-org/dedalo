/**
 * THE OPERATOR CLI FOR ROOT'S PASSWORD AND SESSIONS (S07-Q6 + TODO-076 — owner
 * ruling 2026-11-27, WC-2026-11-27-root-account-operator).
 *
 * Root's password is not written by the application (the record-write chokepoint
 * refuses it, root_password_write_refusal_native). Shell access to the server is
 * the authority that changes it: `bun run root:password` (scripts/root_password.ts
 * → src/core/security/root_password_reset.ts). The door resets the password under
 * the row lock on a LIVE / sealed install (unlike the installer's first set, which
 * writes only over an empty one), ends every open root session with its media
 * marker, and records the reset in the activity log — never the credential.
 * `--end-sessions` only ends root's sessions.
 *
 * WHAT IS MEASURED — outcomes:
 *   1. a reset over an already-set password: the new one verifies, the old does not.
 *   2. a weak password is refused, typed, and nothing moves.
 *   3. root's sessions (and their media markers) end; another account's survives.
 *   4. exactly one activity row, naming the action / via / os_user / count — and
 *      neither the plaintext nor any hash.
 *   5. end-sessions-only: sessions end, the password does not move.
 *   6. the command line end to end (--stdin), and its refusal without a terminal.
 *
 * Root's stored password items are captured first and put back EXACTLY: the client
 * suite's login is the suite credential on root (test_data/suite_login.ts).
 */
// Generic `test` TLD law (AGENTS.md): dd128/dd133 are seed-shipped (every
// installation has them) and have no `test` twin. Sessions live in the suite's
// scratch session store (test/preload/session_db.ts); media markers in a marked
// scratch media root.

import { Database } from 'bun:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { MediaJobManager } from '../../src/core/media/jobs.ts';
import {
	layAuthMarker,
	overrideMediaProtectionPathsForTests,
} from '../../src/core/media/protection.ts';
import { setServerState } from '../../src/core/resolve/server_state.ts';
import {
	endRootSessions,
	ROOT_PASSWORD_RESET_ACTION,
	ROOT_SESSIONS_END_ACTION,
	resetRootPassword,
} from '../../src/core/security/root_password_reset.ts';
import { endUserSessionsDetail } from '../../src/core/security/session_media.ts';
import {
	createSession,
	getSession,
	SESSION_DB_PATH,
} from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	deleteJobsForTests,
	enqueueDiffusionJob,
	getJobById,
} from '../../src/diffusion/jobs/queue.ts';
import { markMediaRoot } from '../helpers/media_scratch_root.ts';

const ROOT = resolve(import.meta.dir, '../..');
const USERS = 'dd128';
const PASSWORD = 'dd133';
const ROOT_ID = -1;
const OTHER_ID = 987_654_321; // a session-store row only: no dd128 record is read for it
const RUN_TAG = `rootcli_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const ACTOR = { userId: -1, host: 'cli', via: 'cli', osUser: 'zz_operator' } as const;

let originalItems: unknown = null;
let hadPasswordKey = false;
let activityWatermark = 0;
let scratch = '';
let authDir = '';

async function rootPasswordItems(): Promise<unknown> {
	const rows = (await sql.unsafe(
		'SELECT string->$3 AS items FROM matrix_users WHERE section_tipo = $1 AND section_id = $2',
		[USERS, ROOT_ID, PASSWORD],
	)) as { items: unknown }[];
	return rows[0]?.items ?? null;
}

async function rootHash(): Promise<string> {
	const items = (await rootPasswordItems()) as { value?: string }[] | null;
	return items?.[0]?.value ?? '';
}

async function plantRootPassword(items: unknown): Promise<void> {
	await assertTestDatabase('root_password_cli_native');
	await sql.unsafe(
		`UPDATE matrix_users SET string = jsonb_set(COALESCE(string, '{}'::jsonb), '{dd133}', $3::text::jsonb, true)
		  WHERE section_tipo = $1 AND section_id = $2`,
		[USERS, ROOT_ID, JSON.stringify(items)],
	);
}

async function activityRows(): Promise<{ data: Record<string, unknown>; host: string }[]> {
	const rows = (await sql.unsafe(
		`SELECT misc->'dd551'->0->'value' AS data, string->'dd544'->0->>'value' AS host
		   FROM matrix_activity
		  WHERE section_tipo = 'dd542' AND section_id > $1
		    AND misc->'dd551'->0->'value'->>'action' = ANY($2)
		  ORDER BY section_id`,
		[activityWatermark, [ROOT_PASSWORD_RESET_ACTION, ROOT_SESSIONS_END_ACTION]],
	)) as { data: Record<string, unknown>; host: string }[];
	return rows;
}

/** Two root sessions with media markers, one other account's session. */
function mintSessions(): { root: string[]; rootKeys: string[]; other: string } {
	// Root's pre-existing sessions in the scratch store (other files of the run) are
	// ended first, so the count below is this gate's own.
	endUserSessionsDetail(ROOT_ID);
	const rootKeys = [0, 1].map((index) =>
		createHash('sha512')
			.update(`${RUN_TAG}:${String(index)}`)
			.digest('hex'),
	);
	const root = rootKeys.map((key) => {
		const token = createSession(ROOT_ID, 'root', true, key);
		layAuthMarker(key);
		return token;
	});
	const other = createSession(OTHER_ID, RUN_TAG, false);
	expect(rootKeys.every((key) => existsSync(join(authDir, key)))).toBe(true);
	return { root, rootKeys, other };
}

beforeAll(async () => {
	await assertTestDatabase('root_password_cli_native');
	const rows = (await sql.unsafe(
		'SELECT string ? $3 AS has, string->$3 AS items FROM matrix_users WHERE section_tipo = $1 AND section_id = $2',
		[USERS, ROOT_ID, PASSWORD],
	)) as { has: boolean; items: unknown }[];
	expect(rows.length, 'the suite database holds the root record').toBe(1);
	hadPasswordKey = rows[0]?.has === true;
	originalItems = structuredClone(rows[0]?.items ?? null);
	activityWatermark = Number(
		(
			(await sql.unsafe(
				"SELECT COALESCE(max(section_id), 0) AS id FROM matrix_activity WHERE section_tipo = 'dd542'",
			)) as { id: unknown }[]
		)[0]?.id,
	);
	// An ALREADY-SET password — the state the installer's first set refuses.
	await plantRootPassword([
		{ id: 1, lang: 'lg-nolan', value: await Bun.password.hash(`Old-Root-${RUN_TAG}-9`) },
	]);
}, 60000);

afterAll(async () => {
	await assertTestDatabase('root_password_cli_native');
	if (hadPasswordKey) await plantRootPassword(originalItems);
	else {
		await sql.unsafe(
			`UPDATE matrix_users SET string = string - 'dd133' WHERE section_tipo = $1 AND section_id = $2`,
			[USERS, ROOT_ID],
		);
	}
	await sql.unsafe(
		`DELETE FROM matrix_activity WHERE section_tipo = 'dd542' AND section_id > $1
		    AND misc->'dd551'->0->'value'->>'action' = ANY($2)`,
		[activityWatermark, [ROOT_PASSWORD_RESET_ACTION, ROOT_SESSIONS_END_ACTION]],
	);
	endUserSessionsDetail(OTHER_ID);
});

beforeEach(() => {
	scratch = mkdtempSync(join(tmpdir(), 'dedalo_rootcli_'));
	markMediaRoot(join(scratch, 'media'));
	overrideMediaProtectionPathsForTests({
		mediaRoot: join(scratch, 'media'),
		authStorePath: join(scratch, 'private', 'media_auth.json'),
	});
	setServerState({ media_access_mode: 'private' });
	authDir = join(scratch, 'media', '.publication', 'auth');
});

afterEach(() => {
	setServerState({ media_access_mode: null });
	overrideMediaProtectionPathsForTests(null);
	rmSync(scratch, { recursive: true, force: true });
});

describe('resetRootPassword — the operator door', () => {
	test('resets an ALREADY-SET password (a live / sealed install), ends root’s sessions and markers, logs once without the credential', async () => {
		const oldPlain = `Old-Root-${RUN_TAG}-9`;
		const newPlain = `New-Root-${RUN_TAG}-9`;
		const oldHash = await rootHash();
		expect(await Bun.password.verify(oldPlain, oldHash)).toBe(true);
		const sessions = mintSessions();

		const outcome = await resetRootPassword(newPlain, ACTOR);

		const stored = await rootHash();
		expect(stored).toStartWith('$argon2id');
		expect(await Bun.password.verify(newPlain, stored)).toBe(true);
		expect(await Bun.password.verify(oldPlain, stored)).toBe(false);
		// Root's sessions and their media markers are gone; the other account's stays.
		expect(outcome.sessionsEnded).toBe(2);
		expect(sessions.root.map((token) => getSession(token))).toEqual([null, null]);
		expect(sessions.rootKeys.filter((key) => existsSync(join(authDir, key)))).toEqual([]);
		expect(getSession(sessions.other)).not.toBeNull();
		// ONE activity row: the facts, never the credential.
		const rows = (await activityRows()).filter(
			(row) => row.data.action === ROOT_PASSWORD_RESET_ACTION,
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.host).toBe('cli');
		expect(rows[0]?.data).toMatchObject({
			action: ROOT_PASSWORD_RESET_ACTION,
			via: 'cli',
			os_user: 'zz_operator',
			sessions_ended: 2,
		});
		const json = JSON.stringify(rows);
		expect(json).not.toContain(newPlain);
		expect(json).not.toContain(stored);
		expect(json).not.toContain(oldHash);
		expect(json).not.toContain('$argon2');
	}, 60000);

	test('a password that breaks the policy is refused, typed, and nothing moves', async () => {
		const before = JSON.stringify(await rootPasswordItems());
		const sessions = mintSessions();
		let thrown: unknown = null;
		try {
			await resetRootPassword('short', ACTOR);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(DedaloError);
		expect((thrown as DedaloError).code).toBe('install.invalid_input');
		expect(JSON.stringify(await rootPasswordItems())).toBe(before);
		// A refused reset ends nothing.
		expect(getSession(sessions.root[0] ?? '')).not.toBeNull();
		endUserSessionsDetail(ROOT_ID);
	});

	test('endRootSessions ends root’s sessions only: the password does not move', async () => {
		const before = JSON.stringify(await rootPasswordItems());
		const sessions = mintSessions();
		const outcome = await endRootSessions(ACTOR);
		expect(outcome.sessionsEnded).toBe(2);
		expect(sessions.root.map((token) => getSession(token))).toEqual([null, null]);
		expect(sessions.rootKeys.filter((key) => existsSync(join(authDir, key)))).toEqual([]);
		expect(getSession(sessions.other)).not.toBeNull();
		expect(JSON.stringify(await rootPasswordItems())).toBe(before);
		const rows = (await activityRows()).filter(
			(row) => row.data.action === ROOT_SESSIONS_END_ACTION,
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.data).toMatchObject({ via: 'cli', sessions_ended: 2 });
	});
});

describe('a revocation that FAILS is loud, never a green tick', () => {
	/**
	 * The failure is REAL, not mocked: a second connection holds the session store's
	 * write lock (the live server mid-write), so the revocation's DELETE answers
	 * SQLITE_BUSY after the store's busy_timeout. revokeAccountAccess never throws
	 * (it is best-effort for the write doors) — the operator door must not read its
	 * zero as "no root session was open".
	 */
	async function withStoreLocked<T>(fn: () => Promise<T>): Promise<T> {
		const blocker = new Database(SESSION_DB_PATH);
		blocker.exec('BEGIN EXCLUSIVE');
		try {
			return await fn();
		} finally {
			blocker.exec('ROLLBACK');
			blocker.close();
		}
	}

	async function refusalOf(fn: () => Promise<unknown>): Promise<unknown> {
		try {
			await withStoreLocked(fn);
		} catch (error) {
			return error;
		}
		return null;
	}

	test('endRootSessions: throws install.step_failed, the sessions are still live, the activity row says it failed', async () => {
		const sessions = mintSessions();
		const thrown = await refusalOf(() => endRootSessions(ACTOR));
		expect(thrown).toBeInstanceOf(DedaloError);
		expect((thrown as DedaloError).code).toBe('install.step_failed');
		expect(getSession(sessions.root[0] ?? '')).not.toBeNull();
		const rows = (await activityRows()).filter(
			(row) => row.data.action === ROOT_SESSIONS_END_ACTION && row.data.revocation_failed === true,
		);
		expect(rows).toHaveLength(1);
		endUserSessionsDetail(ROOT_ID);
	}, 60000);

	test('resetRootPassword: the password IS replaced (durable), but the door throws install.step_failed and logs the failure', async () => {
		const newPlain = `Busy-Root-${RUN_TAG}-9`;
		const sessions = mintSessions();
		const thrown = await refusalOf(() => resetRootPassword(newPlain, ACTOR));
		expect(thrown).toBeInstanceOf(DedaloError);
		expect((thrown as DedaloError).code).toBe('install.step_failed');
		expect((thrown as DedaloError).message).toContain('--end-sessions');
		expect(await Bun.password.verify(newPlain, await rootHash())).toBe(true);
		expect(getSession(sessions.root[0] ?? '')).not.toBeNull();
		const rows = (await activityRows()).filter(
			(row) =>
				row.data.action === ROOT_PASSWORD_RESET_ACTION && row.data.revocation_failed === true,
		);
		expect(rows).toHaveLength(1);
		expect(JSON.stringify(rows)).not.toContain('$argon2');
		endUserSessionsDetail(ROOT_ID);
	}, 60000);
});

describe('bun run root:password — the command line', () => {
	async function cli(flags: string[], stdin: string | null) {
		const child = Bun.spawn([process.execPath, 'run', 'scripts/root_password.ts', ...flags], {
			cwd: ROOT,
			env: process.env as Record<string, string>,
			stdin: stdin === null ? 'ignore' : new TextEncoder().encode(stdin),
			stdout: 'pipe',
			stderr: 'pipe',
		});
		const [out, err, code] = await Promise.all([
			new Response(child.stdout as ReadableStream).text(),
			new Response(child.stderr as ReadableStream).text(),
			child.exited,
		]);
		return { out, err, code };
	}

	test('package.json names the script', async () => {
		const pkg = (await Bun.file(join(ROOT, 'package.json')).json()) as {
			scripts: Record<string, string>;
		};
		expect(pkg.scripts['root:password']).toBe('bun run scripts/root_password.ts');
	});

	test('--stdin resets the password; the plaintext is never printed', async () => {
		const plain = `Cli-Root-${RUN_TAG}-9`;
		const run = await cli(['--stdin'], `${plain}\n`);
		expect(run.code, `${run.out}\n${run.err}`).toBe(0);
		expect(run.out).toContain('Root password reset');
		expect(`${run.out}${run.err}`).not.toContain(plain);
		expect(await Bun.password.verify(plain, await rootHash())).toBe(true);
	}, 60000);

	test('without a terminal and without --stdin it is refused, and nothing moves', async () => {
		const before = JSON.stringify(await rootPasswordItems());
		const run = await cli([], null);
		expect(run.code).not.toBe(0);
		expect(run.err).toContain('--stdin');
		expect(JSON.stringify(await rootPasswordItems())).toBe(before);
	}, 60000);

	test('a password on argv is refused (never from argv or the environment)', async () => {
		const before = JSON.stringify(await rootPasswordItems());
		const run = await cli(['--password=Argv-Root-9-xyz'], null);
		expect(run.code).not.toBe(0);
		expect(JSON.stringify(await rootPasswordItems())).toBe(before);
	}, 60000);

	test('--end-sessions ends root’s sessions and jobs, and changes no password (RDA-915)', async () => {
		const before = JSON.stringify(await rootPasswordItems());
		// A publication run lives in the database; a job of the SERVER is told through the
		// processes dir, which the command shares with it.
		const section = 'zzrootcli1';
		const { job } = await enqueueDiffusionJob({
			ownerUserId: ROOT_ID,
			clientProcessId: `process_diffusion_${ROOT_ID}_zzrootcli_${section}`,
			spec: {
				diffusion_element_tipo: `zzrootcli${process.pid}`,
				section_tipo: section,
				type: 'sql',
				sqo: { section_tipo: [section], limit: 10, offset: 0 },
				estimated_total: 1,
				options: {},
			},
		});
		const server = new MediaJobManager({ pfileBeatMs: 0 });
		const stopped = Promise.withResolvers<string>();
		server.submit(
			'zzrootcli',
			({ signal }) =>
				new Promise<void>((resolve) => {
					signal.addEventListener('abort', () => resolve(), { once: true });
				}),
			{
				lane: 'maintenance',
				userId: ROOT_ID,
				onTerminal: (record) => stopped.resolve(record.status),
			},
		);
		try {
			const run = await cli(['--end-sessions'], null);
			expect(run.code, `${run.out}\n${run.err}`).toBe(0);
			expect(run.out).toContain('root session');
			expect(JSON.stringify(await rootPasswordItems())).toBe(before);
			expect((await getJobById(job.job_id))?.state).toBe('cancelled');
			server.beatPfilesNow();
			expect(await stopped.promise).toBe('stopped');
		} finally {
			server.interruptLive('gate over');
			await deleteJobsForTests([job.job_id]);
		}
	}, 60000);
});
