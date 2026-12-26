/**
 * ENDING AN ACCOUNT ENDS ITS ACCESS (P1-4 — closes SEC-07, SEC-08, SEC-09, SEC-14,
 * SEC-15).
 *
 * Before this gate the engine had no concept of revocation. Three stores held a live
 * credential for one account and none of them was reached by the transitions that were
 * supposed to end it:
 *
 *   - the SESSIONS table. `endUserSessions` had exactly two production callers — the
 *     `DEDALO_SINGLE_SESSION` path (default OFF) and self-service password recovery. So
 *     deleting a user, or changing their password from the admin form, terminated
 *     nothing: "this account is compromised, change its password" is the standard
 *     operator reflex and it revoked NOTHING.
 *   - the MEDIA MARKER set. The credential is a zero-byte file the WEB SERVER stat()s;
 *     no engine process is in the media byte path, so unlinking it is the ONLY thing
 *     that can revoke the cookie. `getSession` expired sessions with the bare destroy
 *     its own docblock warns about, twice, with no automatic collector — an expired
 *     session kept read access to the entire digitised archive, permanently.
 *   - the PENDING RECOVERY CODES. Nothing deleted them on a deletion, a deactivation or
 *     a competing password change.
 *
 * And the flag an operator actually reaches for did nothing at all: an account
 * deactivated with dd131 'Active account' = No STILL LOGGED IN. `ACTIVE_ACCOUNT_COMPONENT`
 * appeared in exactly one non-test file — the password RECOVERY path — so recovery
 * honoured the flag and login did not.
 *
 * THE MATRIX below is transitions × survivals. It is TOTAL over the transition set by
 * DERIVATION, not by hand: the component-keyed rows are checked against
 * `ACCOUNT_TRANSITION_COMPONENTS` (the set `invalidatePermissionsForWrite` fires the
 * seam for) so a new trigger cannot be added to the engine without a row here, and a row
 * cannot name a component the engine does not treat as a transition.
 *
 * "A SUBSEQUENT LOGIN IS REFUSED" is stated per row rather than assumed, because it is
 * not true of every transition and pretending otherwise would be the vacuity this
 * programme exists to remove: a demotion does not revoke the password (it revokes the
 * SESSION — the belt for the one request already in flight), and a password change lets
 * the account back in with the NEW password. Each row declares the outcome it means and
 * the matrix asserts THAT.
 *
 * SEC-14's residue is a separate block ("the principal, not the snapshot, decides"):
 * the two raw routes that used to read the session row's login-time `is_global_admin`
 * stamp — the hierarchy dump download and /api/v1/counters — now resolve the Principal
 * per request (security/session_gate.ts). The legs apply the dd244 flip with the seam
 * SUPPRESSED so the session SURVIVES (the exact stale-snapshot state), and assert the
 * routes follow the record on the next request, in BOTH directions.
 */
// Generic `test` TLD only (AGENTS.md): the situation is BUILT here — scratch dd128
// records inserted through the counter-allocating writer and deleted in afterAll. The
// dd128/dd131/dd133/dd244/dd64 tipos are seed-shipped (every installation has them) and
// have no `test` twin.

import { Database } from 'bun:sqlite';
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	spyOn,
	test,
} from 'bun:test';
import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vendoredHierarchyTlds } from '../../scripts/lib/hierarchy_allowlist.ts';
import { currentServicePrincipal } from '../../src/ai/mcp/server.ts';
import { handleCountersRequest } from '../../src/core/api/counters.ts';
import { coreApiActions } from '../../src/core/api/handlers/dd_core_api.ts';
import { HIERARCHY_EXPORT_URL_PREFIX } from '../../src/core/area_maintenance/widgets/export_hierarchy.ts';
import {
	deleteMatrixRecord,
	insertMatrixRecordWithCounter,
} from '../../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { toStructuredErr } from '../../src/core/errors/convert.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import {
	countRegularFilesBounded,
	layAuthMarker,
	MARKER_COUNT_CAP,
	MARKER_REAP_GRACE_MS,
	overrideMediaProtectionPathsForTests,
} from '../../src/core/media/protection.ts';
import { setServerState } from '../../src/core/resolve/server_state.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { persistRecordKeys } from '../../src/core/section_record/index.ts';
import { ARGON2_OPTIONS } from '../../src/core/security/argon2_params.ts';
import { login } from '../../src/core/security/auth.ts';
import { setMaintenanceMode } from '../../src/core/security/maintenance_mode.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { ACCOUNT_TRANSITION_COMPONENTS } from '../../src/core/security/revocation.ts';
import { runWithoutAccountRevocation } from '../../src/core/security/revocation_scope.ts';
import {
	startExpiredSessionSweeper,
	stopExpiredSessionSweeper,
	sweepExpiredSessions,
} from '../../src/core/security/session_media.ts';
import * as sessionStore from '../../src/core/security/session_store.ts';
import {
	__test,
	ageSessionForTests,
	createSession,
	destroySession,
	destroyUserSessionsDetail,
	foreignMarkerMinAgeMs,
	getSession,
	pruneExpiredSessionsDetail,
	resetSessionStoreForTests,
	SESSION_COOKIE,
	storePasswordReset,
} from '../../src/core/security/session_store.ts';
import { handleRequest } from '../../src/server.ts';
import { activityMark, sweepAccountActivityRows } from '../helpers/activity_rows.ts';
import { markMediaRoot } from '../helpers/media_scratch_root.ts';

const USERS_TABLE = 'matrix_users';
const USERS = 'dd128';
const ACTIVE_ACCOUNT = 'dd131';
const USERNAME = 'dd132';
const PASSWORD = 'dd133';
const RECOVERY_EMAIL = 'dd134';
const GLOBAL_ADMIN = 'dd244';
/** dd64 yes/no list: entry 1 = Yes, entry 2 = No (read out of matrix_dd.string.dd62). */
const YES = 1;
const NO = 2;

const RUN_TAG = `revocation_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const PASSPHRASE = 'scratch_revocation_password_42';

let scratch = '';
let authDir = '';
let superuser: Principal;
/** Every scratch dd128 id this file created, for the afterAll sweep. */
const created: number[] = [];

/** A dd64 yes/no radio locator for one of the flag components. */
function flagLocator(componentTipo: string, entry: number) {
	return {
		id: 1,
		type: 'dd151',
		section_id: String(entry),
		section_tipo: 'dd64',
		from_component_tipo: componentTipo,
	};
}

/** A scratch user with a REAL Argon2id credential, active by default. */
async function insertUser(options: {
	username: string;
	/** Below-target cost, to exercise the login-time rehash. */
	weakHash?: boolean;
	active?: number;
	globalAdmin?: boolean;
}): Promise<number> {
	const hash = await Bun.password.hash(
		PASSPHRASE,
		options.weakHash === true
			? { algorithm: 'argon2id', memoryCost: ARGON2_OPTIONS.memoryCost, timeCost: 2 }
			: ARGON2_OPTIONS,
	);
	const relation: Record<string, unknown[]> = {
		[ACTIVE_ACCOUNT]: [flagLocator(ACTIVE_ACCOUNT, options.active ?? YES)],
	};
	if (options.globalAdmin === true) relation[GLOBAL_ADMIN] = [flagLocator(GLOBAL_ADMIN, YES)];
	const id = await insertMatrixRecordWithCounter(USERS_TABLE, USERS, {
		relation,
		string: {
			[USERNAME]: [{ id: 1, lang: 'lg-nolan', value: options.username }],
			[PASSWORD]: [{ id: 1, lang: 'lg-nolan', value: hash }],
		},
		data: { label: RUN_TAG, section_tipo: USERS, created_by_user_id: -1 },
	});
	created.push(id);
	clearPrincipalCache();
	clearPermissionsCache();
	clearUserProjectsCache();
	return id;
}

/** A unique username per call — the login throttle is keyed by username. */
let usernameCounter = 0;
function nextUsername(): string {
	usernameCounter += 1;
	return `${RUN_TAG}_u${String(usernameCounter)}`;
}

interface LiveSession {
	token: string;
	mediaKey: string;
}

/** Log in for real and return the two credentials the login issued. */
async function loginAs(username: string, password = PASSPHRASE): Promise<LiveSession> {
	const result = await login(username, password, '127.0.0.1');
	expect(result.ok, `login(${username}) should have succeeded: ${result.message}`).toBe(true);
	expect(result.sessionToken).toBeDefined();
	// Media protection is ON in this file's scratch root, so a login that issued no
	// media key would silently make every "the marker is gone" assertion vacuous.
	expect(result.mediaAuthCookieValue, 'login issued no media credential').toMatch(
		/^[a-f0-9]{128}$/,
	);
	return {
		token: result.sessionToken as string,
		mediaKey: result.mediaAuthCookieValue as string,
	};
}

/** The stored Argon2 hash for a username — the positive control for a rollback. */
async function storedPasswordHash(username: string): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT string->$3->0->>'value' AS hash FROM matrix_users
		 WHERE section_tipo = $1 AND string->$4 @> $2::text::jsonb`,
		[USERS, JSON.stringify([{ value: username }]), PASSWORD, USERNAME],
	)) as { hash: string | null }[];
	return rows[0]?.hash ?? null;
}

/** Everything that still authenticates for this account, after a transition. */
function liveCredentials(session: LiveSession): { session: boolean; marker: boolean } {
	return {
		session: getSession(session.token) !== null,
		marker: existsSync(join(authDir, session.mediaKey)),
	};
}

/** Drive the REAL save door as the superuser (what an admin form does). */
async function saveAsAdmin(
	sectionId: number,
	componentTipo: string,
	value: unknown[],
): Promise<void> {
	const handler = coreApiActions.save;
	if (!handler) throw new Error("dd_core_api has no 'save' action registered");
	const response = await handler(
		{
			source: {
				tipo: componentTipo,
				section_tipo: USERS,
				section_id: sectionId,
				lang: 'lg-nolan',
			},
			data: { changed_data: [{ action: 'set_data', value }] },
		} as unknown as Parameters<typeof handler>[0],
		{
			principal: superuser,
			session: { userId: -1 },
			clientIp: '127.0.0.1',
			requestId: RUN_TAG,
		} as unknown as Parameters<typeof handler>[1],
	);
	expect(response.status).toBe(200);
}

/** Drive the REAL delete door as the superuser. */
async function deleteRecordAsAdmin(sectionId: number): Promise<void> {
	const handler = coreApiActions.delete;
	if (!handler) throw new Error("dd_core_api has no 'delete' action registered");
	const response = await handler(
		{
			source: { section_tipo: USERS, section_id: sectionId, delete_mode: 'delete_record' },
		} as unknown as Parameters<typeof handler>[0],
		{
			principal: superuser,
			session: { userId: -1 },
			clientIp: '127.0.0.1',
			requestId: RUN_TAG,
		} as unknown as Parameters<typeof handler>[1],
	);
	expect(response.status).toBe(200);
}

/** The last activity row before this gate's own. */
let mark = 0;

beforeAll(async () => {
	mark = await activityMark();
	superuser = await resolvePrincipal(-1);
});

beforeEach(() => {
	scratch = mkdtempSync(join(tmpdir(), 'dedalo_revocation_'));
	markMediaRoot(join(scratch, 'media'));
	overrideMediaProtectionPathsForTests({
		mediaRoot: join(scratch, 'media'),
		authStorePath: join(scratch, 'private', 'media_auth.json'),
	});
	setServerState({ media_access_mode: 'private' });
	authDir = join(scratch, 'media', '.publication', 'auth');
	resetSessionStoreForTests();
});

afterEach(() => {
	setServerState({ media_access_mode: null });
	overrideMediaProtectionPathsForTests(null);
	rmSync(scratch, { recursive: true, force: true });
});

afterAll(async () => {
	for (const id of created) {
		await deleteMatrixRecord(USERS_TABLE, USERS, id);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[USERS, id],
		);
	}
	await sql.unsafe(
		"DELETE FROM matrix_activity WHERE section_tipo = 'dd542' AND misc->'dd551'->0->'value'->>'username' LIKE $1",
		[`${RUN_TAG}%`],
	);
	// A refused reset names no account: found by its cause, after this gate began.
	await sql.unsafe(
		"DELETE FROM matrix_activity WHERE section_tipo = 'dd542' AND section_id > $1 AND misc->'dd551'->0->'value'->>'cause' LIKE 'password_reset.%'",
		[mark],
	);
	expect(await sweepAccountActivityRows(created)).toBeGreaterThan(0);
	// One process per suite database (the run lock): whatever is newer is this gate's.
	expect(await activityMark(), 'this gate left activity rows behind').toBeLessThanOrEqual(mark);
});

// ---------------------------------------------------------------------------
// THE MATRIX
// ---------------------------------------------------------------------------

/** What a pre-transition PASSWORD is expected to do afterwards. */
type LoginAfter =
	/** The credential no longer authenticates at all. */
	| 'refused'
	/** It still authenticates — the transition revoked the SESSION, not the password. */
	| 'allowed';

interface TransitionRow {
	id: string;
	/** The dd128 component whose write IS the transition; null for a record-level one. */
	component: string | null;
	/** Apply it through a real door. */
	apply: (userId: number) => Promise<void>;
	loginAfter: LoginAfter;
	why: string;
}

const TRANSITIONS: TransitionRow[] = [
	{
		id: 'deactivate (dd131 = No)',
		component: ACTIVE_ACCOUNT,
		apply: async (userId) => {
			await saveAsAdmin(userId, ACTIVE_ACCOUNT, [flagLocator(ACTIVE_ACCOUNT, NO)]);
		},
		loginAfter: 'refused',
		why: "the operator's only NON-DESTRUCTIVE revocation; it used to be a total no-op",
	},
	{
		id: 'rename (dd132 username)',
		component: USERNAME,
		apply: async (userId) => {
			await saveAsAdmin(userId, USERNAME, [
				{ id: 1, lang: 'lg-nolan', value: `${RUN_TAG}_renamed_${String(userId)}` },
			]);
		},
		loginAfter: 'refused',
		why: 'the session row carries the username; a rename is a new identity',
	},
	{
		id: 'admin password change (dd133, by someone else)',
		component: PASSWORD,
		apply: async (userId) => {
			await saveAsAdmin(userId, PASSWORD, [
				{ id: 1, lang: 'lg-nolan', value: 'A_new_scratch_Secret_77' },
			]);
		},
		loginAfter: 'refused',
		why: '"this account is compromised, change its password" — the reflex that revoked nothing',
	},
	{
		id: 'admin recovery-email change (dd134, by someone else)',
		component: RECOVERY_EMAIL,
		apply: async (userId) => {
			await saveAsAdmin(userId, RECOVERY_EMAIL, [
				{ id: 1, lang: 'lg-nolan', value: `${RUN_TAG}_${String(userId)}@example.test` },
			]);
		},
		loginAfter: 'allowed',
		why: 'the recovery address holds the password (RCY-160, owner ruling E8): its change ends the other sessions and the pending codes like a password change; the password itself is unchanged',
	},
	{
		id: 'demote (dd244 = No)',
		component: GLOBAL_ADMIN,
		apply: async (userId) => {
			await saveAsAdmin(userId, GLOBAL_ADMIN, [flagLocator(GLOBAL_ADMIN, NO)]);
		},
		loginAfter: 'allowed',
		why: 'losing global administration is the authority transition; the session ends as the belt for the request already in flight (no route reads the login-time stamp any more — see the SEC-14 block)',
	},
	{
		id: 'delete the user record',
		component: null,
		apply: async (userId) => {
			await deleteRecordAsAdmin(userId);
		},
		loginAfter: 'refused',
		why: 'the session still resolved and the re-resolved Principal was not zero-access',
	},
];

describe('the transition census is TOTAL, by derivation', () => {
	test('every component the engine treats as a transition has a row (and no row invents one)', () => {
		const covered = new Set(
			TRANSITIONS.map((row) => row.component).filter((tipo): tipo is string => tipo !== null),
		);
		expect([...covered].sort()).toEqual([...ACCOUNT_TRANSITION_COMPONENTS].sort());
	});

	test('the record-level transition (delete) is present too', () => {
		expect(TRANSITIONS.some((row) => row.component === null)).toBe(true);
	});

	test('the store — not a caller, not a hook — owns the marker unlink', () => {
		// The unlink used to be a REGISTERED hook that session_media wired at module
		// load, which is vacuous in exactly the process that matters: one that expires a
		// session without having imported the registering module revokes nothing and
		// only logs about it. `session_store.ts` now imports `dropAuthMarker` directly,
		// so the unlink is unconditionally present wherever a session can be read.
		const source = readFileSync(
			join(import.meta.dir, '../../src/core/security/session_store.ts'),
			'utf8',
		);
		expect(source).toMatch(
			/import \{[^}]*\bdropAuthMarker\b[^}]*\} from '\.\.\/media\/protection\.ts';/,
		);
		// And the fail-OPEN idiom is gone: nothing here frees a credential by deleting
		// the row that names it. (A RATCHET, secondary to the behavioural legs below —
		// the order itself is proved there with the row delete made to fail.)
		expect(source).not.toMatch(/DELETE FROM sessions[^']*RETURNING media_key/);
	});
});

describe('transitions × survivals', () => {
	for (const row of TRANSITIONS) {
		test(`${row.id}: session gone, marker gone, reset row gone, login ${row.loginAfter} — ${row.why}`, async () => {
			const username = nextUsername();
			const userId = await insertUser({ username, globalAdmin: true });
			const session = await loginAs(username);
			// A pending recovery code, in flight at the moment of the transition.
			const resetId = `${'a'.repeat(24)}${String(userId).padStart(8, '0')}`.slice(0, 32);
			storePasswordReset(resetId, userId, await Bun.password.hash('12345678', ARGON2_OPTIONS), 600);
			// Positive control: everything is live BEFORE the transition, or the
			// assertions below would prove nothing.
			expect(liveCredentials(session)).toEqual({ session: true, marker: true });
			expect(__test.loadPasswordReset(resetId)).not.toBeNull();

			await row.apply(userId);

			expect(liveCredentials(session)).toEqual({ session: false, marker: false });
			expect(__test.loadPasswordReset(resetId)).toBeNull();

			const after = await login(username, PASSPHRASE, '127.0.0.1');
			expect(after.ok).toBe(row.loginAfter === 'allowed');
		});
	}
});

// ---------------------------------------------------------------------------
// SEC-14 — THE PRINCIPAL, NOT THE SNAPSHOT, DECIDES ON THE TWO RAW ROUTES
// ---------------------------------------------------------------------------

/**
 * A vendored seed dump under install/import/hierarchy — repo-owned and generic, so the
 * hierarchy route has a real file to serve as its positive control. Read-only: the test
 * NEVER writes into that directory.
 */
const VENDORED_HIERARCHY_TLDS: readonly string[] = vendoredHierarchyTlds();

function vendoredHierarchyDumpName(): string {
	// Listed through the registered shared lister (scripts/lib/hierarchy_allowlist.ts),
	// never a walk of this test's own; the corpus floor is asserted in the SEC-14 block.
	return `${VENDORED_HIERARCHY_TLDS[0]}1.copy.gz`;
}

/** Both snapshot-free routes, driven through the real server entry points. */
async function adminRouteStatuses(token: string): Promise<{ hierarchy: number; counters: number }> {
	const headers = { cookie: `${SESSION_COOKIE}=${token}` };
	const hierarchy = await handleRequest(
		new Request(`http://localhost${HIERARCHY_EXPORT_URL_PREFIX}${vendoredHierarchyDumpName()}`, {
			headers,
		}),
		{ requestId: RUN_TAG, startedAt: 0 },
	);
	// Drain the body so a served gzip does not hold the file open across tests.
	await hierarchy.arrayBuffer();
	const counters = await handleCountersRequest(
		new Request('http://localhost/api/v1/counters', { headers }),
		RUN_TAG,
	);
	await counters.arrayBuffer();
	return { hierarchy: hierarchy.status, counters: counters.status };
}

describe('the principal, not the snapshot, decides on the two raw admin routes (SEC-14)', () => {
	test('corpus floor: a vendored seed dump exists (an empty seed dir would make every 200 unreachable and the 404s vacuous)', () => {
		expect(VENDORED_HIERARCHY_TLDS.length).toBeGreaterThan(0);
	});

	test('a demotion the seam never saw closes both routes on the next request', async () => {
		const username = nextUsername();
		const userId = await insertUser({ username, globalAdmin: true });
		const session = await loginAs(username);
		// Positive control: the admin is served by both (or the 404s below prove nothing).
		expect(await adminRouteStatuses(session.token)).toEqual({ hierarchy: 200, counters: 200 });
		// The session row carries the login-time stamp — the value the routes used to trust.
		expect(getSession(session.token)?.isGlobalAdmin).toBe(true);

		// Demote with the revocation seam SUPPRESSED: the session SURVIVES, which is
		// exactly the SEC-14 state (a dd244 write in another process, or one whose
		// best-effort revocation failed). The permission caches still drop — they ride
		// the other lane.
		await runWithoutAccountRevocation('SEC-14 gate: keep the stale session alive', () =>
			saveAsAdmin(userId, GLOBAL_ADMIN, [flagLocator(GLOBAL_ADMIN, NO)]),
		);
		expect(liveCredentials(session)).toEqual({ session: true, marker: true });
		expect(getSession(session.token)?.isGlobalAdmin, 'the stamp itself never moves').toBe(true);

		// The stamp still says admin; the record says not. The record wins.
		expect(await adminRouteStatuses(session.token)).toEqual({ hierarchy: 404, counters: 404 });
	});

	test('the counterpart: a promotion the seam never saw opens both routes, stamp notwithstanding', async () => {
		// Proves the routes read the Principal in BOTH directions — a route that simply
		// 404ed everyone would pass the leg above.
		const username = nextUsername();
		const userId = await insertUser({ username });
		const session = await loginAs(username);
		expect(getSession(session.token)?.isGlobalAdmin).toBe(false);
		expect(await adminRouteStatuses(session.token)).toEqual({ hierarchy: 404, counters: 404 });

		await runWithoutAccountRevocation('SEC-14 gate: keep the stale session alive', () =>
			saveAsAdmin(userId, GLOBAL_ADMIN, [flagLocator(GLOBAL_ADMIN, YES)]),
		);
		expect(liveCredentials(session)).toEqual({ session: true, marker: true });
		expect(getSession(session.token)?.isGlobalAdmin).toBe(false);

		expect(await adminRouteStatuses(session.token)).toEqual({ hierarchy: 200, counters: 200 });
	});

	test('no session at all is still 404 on both (the gate did not become a bypass)', async () => {
		expect(await adminRouteStatuses('not_a_session_token')).toEqual({
			hierarchy: 404,
			counters: 404,
		});
	});
});

describe('the self password change keeps the acting session and kills every other', () => {
	test('a curator changing their own password is not logged out of the tab they are in', async () => {
		// Killing the session someone is using to change their own password is hostile
		// and teaches people not to change passwords. Leaving every OTHER session alive
		// is precisely the compromise case, because "someone else is logged in as me" is
		// why the password is being changed.
		const username = nextUsername();
		const userId = await insertUser({ username });
		const acting = await loginAs(username);
		const otherDevice = await loginAs(username);

		const actingSession = getSession(acting.token);
		expect(actingSession).not.toBeNull();
		const principal = await resolvePrincipal(userId);
		await runWithRequestContext(
			{ principal, session: actingSession, requestId: RUN_TAG, clientIp: '127.0.0.1' },
			async () => {
				const outcome = await saveComponentData({
					componentTipo: PASSWORD,
					sectionTipo: USERS,
					sectionId: userId,
					lang: 'lg-nolan',
					changedData: [{ action: 'set_data', value: [{ id: 1, value: 'My_own_new_Secret_88' }] }],
					userId,
				});
				expect(outcome.ok).toBe(true);
			},
		);

		expect(liveCredentials(acting)).toEqual({ session: true, marker: true });
		expect(liveCredentials(otherDevice)).toEqual({ session: false, marker: false });
	});

	test('an ADMIN changing someone ELSE’s password keeps nothing of theirs', async () => {
		// The acting session is kept only when it belongs to the account being revoked.
		const username = nextUsername();
		const userId = await insertUser({ username });
		const victim = await loginAs(username);

		const adminName = nextUsername();
		const adminId = await insertUser({ username: adminName, globalAdmin: true });
		const adminSession = await loginAs(adminName);
		const adminLive = getSession(adminSession.token);
		expect(adminLive).not.toBeNull();

		await runWithRequestContext(
			{
				principal: await resolvePrincipal(adminId),
				session: adminLive,
				requestId: RUN_TAG,
				clientIp: '127.0.0.1',
			},
			async () => {
				await saveAsAdmin(userId, PASSWORD, [
					{ id: 1, lang: 'lg-nolan', value: 'Admin_set_this_Secret_99' },
				]);
			},
		);

		expect(liveCredentials(victim)).toEqual({ session: false, marker: false });
		// The admin's own session is untouched — a revocation must not spill.
		expect(liveCredentials(adminSession)).toEqual({ session: true, marker: true });
	});
});

describe('a pending recovery code does not survive a deactivation (SEC-15)', () => {
	test('the code issued before the deactivation is gone, and confirm refuses it', async () => {
		const username = nextUsername();
		const userId = await insertUser({ username });
		const resetId = 'b'.repeat(32);
		storePasswordReset(resetId, userId, await Bun.password.hash('87654321', ARGON2_OPTIONS), 600);
		expect(__test.loadPasswordReset(resetId)).not.toBeNull();

		await saveAsAdmin(userId, ACTIVE_ACCOUNT, [flagLocator(ACTIVE_ACCOUNT, NO)]);

		expect(__test.loadPasswordReset(resetId)).toBeNull();
		const { confirmPasswordReset } = await import('../../src/core/security/password_reset.ts');
		await expect(
			confirmPasswordReset(resetId, '87654321', 'A_brand_new_Secret_11', '127.0.0.1'),
		).rejects.toThrow();
	});

	test('CONFIRM re-validates the account even for a row the seam never saw', async () => {
		// The belt for the window between issue and confirm, and for a row an
		// out-of-process transition could not reach: the code is stored AFTER the
		// deactivation, so nothing deleted it, and confirm must still refuse.
		const username = nextUsername();
		const userId = await insertUser({ username, active: NO });
		const resetId = 'c'.repeat(32);
		const code = '13572468';
		storePasswordReset(resetId, userId, await Bun.password.hash(code, ARGON2_OPTIONS), 600);

		const { confirmPasswordReset } = await import('../../src/core/security/password_reset.ts');
		await expect(
			confirmPasswordReset(resetId, code, 'A_brand_new_Secret_12', '127.0.0.1'),
		).rejects.toThrow();
		// And the row is burned, so a retry cannot grind it.
		expect(__test.loadPasswordReset(resetId)).toBeNull();
	});
});

describe('SESSION EXPIRY takes the media marker with it (SEC-09)', () => {
	test('an idle-expired session leaves NO marker behind', async () => {
		// The measured shape of the bug: session destroyed, "MARKER STILL ON DISK: true",
		// listActiveMediaKeys() []. The web server never consults the session store, so
		// the cookie kept reading the whole protected media tree — forever, since there
		// is no automatic collector.
		const username = nextUsername();
		await insertUser({ username });
		const session = await loginAs(username);
		expect(existsSync(join(authDir, session.mediaKey))).toBe(true);

		ageSessionForTests(session.token, { lastSeenSecondsAgo: 60 * 60 * 24 * 400 });

		expect(getSession(session.token)).toBeNull();
		expect(existsSync(join(authDir, session.mediaKey))).toBe(false);
	});

	test('an absolute-cap-expired session leaves NO marker behind', async () => {
		const username = nextUsername();
		await insertUser({ username });
		const session = await loginAs(username);
		// Old enough for the absolute cap, fresh enough for the idle window — so this
		// exercises the SECOND bare destroy, not the first.
		ageSessionForTests(session.token, { createdSecondsAgo: 60 * 60 * 24 * 400 });

		expect(getSession(session.token)).toBeNull();
		expect(existsSync(join(authDir, session.mediaKey))).toBe(false);
	});

	test('expiring one session never touches another', async () => {
		const first = nextUsername();
		const second = nextUsername();
		await insertUser({ username: first });
		await insertUser({ username: second });
		const expiring = await loginAs(first);
		const staying = await loginAs(second);

		ageSessionForTests(expiring.token, { lastSeenSecondsAgo: 60 * 60 * 24 * 400 });
		expect(getSession(expiring.token)).toBeNull();

		expect(existsSync(join(authDir, staying.mediaKey))).toBe(true);
		expect(getSession(staying.token)).not.toBeNull();
	});
});

describe('login consults dd131 (SEC-07)', () => {
	test('a deactivated account is refused, with the SAME ambiguous message', async () => {
		const username = nextUsername();
		await insertUser({ username, active: NO });
		const result = await login(username, PASSPHRASE, '127.0.0.1');
		expect(result.ok).toBe(false);
		expect(result.sessionToken).toBeUndefined();
		// Ambiguity is the point: a deactivated account must not be distinguishable
		// from a wrong password by an unauthenticated prober.
		const wrongPassword = await login(nextUsername(), 'not_the_password', '127.0.0.1');
		expect(result.message).toBe(wrongPassword.message);
	});

	test('an ACTIVE account still logs in — the refusal is not a blanket outage', async () => {
		const username = nextUsername();
		await insertUser({ username, active: YES });
		expect((await login(username, PASSPHRASE, '127.0.0.1')).ok).toBe(true);
	});

	test('a MISSING dd131 datum LOGS IN, loudly — the measured decision', async () => {
		// Every user this engine creates is born with dd131 absent: the shipped node has
		// no `properties.dato_default`, record_defaults.ts seeds only dato_default, the
		// client radio has no preselect, dd131 is not mandatory, and nothing in src/
		// writes it. "Missing = inactive" would therefore lock out zero EXISTING records
		// (measured: 0 absent in 99 records across two real installs) and every FUTURE
		// one. This assertion is the guard against someone "completing" the PHP parity
		// without shipping the default + the migration first.
		const username = nextUsername();
		const userId = await insertUser({ username });
		await sql.unsafe(
			'UPDATE matrix_users SET relation = relation - $3 WHERE section_tipo = $1 AND section_id = $2',
			[USERS, userId, ACTIVE_ACCOUNT],
		);
		expect((await login(username, PASSPHRASE, '127.0.0.1')).ok).toBe(true);
	});

	test('an EMPTY dd131 array is treated as missing, not as inactive', async () => {
		const username = nextUsername();
		const userId = await insertUser({ username });
		await sql.unsafe(
			`UPDATE matrix_users SET relation = jsonb_set(relation, ARRAY[$3], '[]'::jsonb)
			 WHERE section_tipo = $1 AND section_id = $2`,
			[USERS, userId, ACTIVE_ACCOUNT],
		);
		expect((await login(username, PASSPHRASE, '127.0.0.1')).ok).toBe(true);
	});
});

describe('the login-time password COST UPGRADE is not a revocation', () => {
	test('a login on a below-target hash keeps the session it just issued', async () => {
		// rehashStoredPassword writes dd133 — the seam's own trigger — with the SAME
		// plaintext, on the login path, racing createSession. Without the ALS
		// suppression this login would intermittently destroy its own session: a correct
		// password that sometimes does not log you in.
		const username = nextUsername();
		await insertUser({ username, weakHash: true });
		const session = await loginAs(username);
		// The rehash is fire-and-forget; give it room to land, then assert the session
		// (and its media marker) is still exactly where the login left it.
		for (let attempt = 0; attempt < 40; attempt++) {
			const stored = (await sql.unsafe(
				`SELECT string->$3->0->>'value' AS hash FROM matrix_users
				 WHERE section_tipo = $1 AND string->$4 @> $2::text::jsonb`,
				[USERS, JSON.stringify([{ value: username }]), PASSWORD, USERNAME],
			)) as { hash: string }[];
			if (/t=3/.test(stored[0]?.hash ?? '')) break;
			await Bun.sleep(50);
		}
		expect(liveCredentials(session)).toEqual({ session: true, marker: true });
	});

	test('INSIDE the scope a dd133 write really does not revoke — the mechanism does something', async () => {
		// The counterfactual, stated directly: without this the previous test could pass
		// because the rehash never ran, rather than because the suppression works.
		const username = nextUsername();
		const userId = await insertUser({ username });
		const session = await loginAs(username);
		await runWithoutAccountRevocation('gate: suppressed dd133 write', async () => {
			const outcome = await saveComponentData({
				componentTipo: PASSWORD,
				sectionTipo: USERS,
				sectionId: userId,
				lang: 'lg-nolan',
				changedData: [{ action: 'set_data', value: [{ id: 1, value: 'Suppressed_write_66' }] }],
				userId,
			});
			expect(outcome.ok).toBe(true);
		});
		expect(liveCredentials(session)).toEqual({ session: true, marker: true });
	});

	test('the suppression is request-local: a CONCURRENT genuine change still revokes', async () => {
		// A module-level flag would leak — a real password change running while a cost
		// upgrade is in flight would silently skip its revocation. ALS cannot.
		const suppressedName = nextUsername();
		const suppressedId = await insertUser({ username: suppressedName });
		const suppressedSession = await loginAs(suppressedName);

		const genuineName = nextUsername();
		const genuineId = await insertUser({ username: genuineName });
		const genuineSession = await loginAs(genuineName);

		await Promise.all([
			runWithoutAccountRevocation('gate: concurrent suppressed write', async () => {
				await Bun.sleep(20);
				await saveComponentData({
					componentTipo: PASSWORD,
					sectionTipo: USERS,
					sectionId: suppressedId,
					lang: 'lg-nolan',
					changedData: [{ action: 'set_data', value: [{ id: 1, value: 'Suppressed_race_77' }] }],
					userId: suppressedId,
				});
			}),
			saveAsAdmin(genuineId, PASSWORD, [
				{ id: 1, lang: 'lg-nolan', value: 'Concurrency_probe_Secret_55' },
			]),
		]);

		expect(liveCredentials(suppressedSession)).toEqual({ session: true, marker: true });
		expect(liveCredentials(genuineSession)).toEqual({ session: false, marker: false });
	});
});

// ---------------------------------------------------------------------------
// THE LANE (reviewer must-fix 1) — a ROLLED-BACK transition revokes NOTHING
// ---------------------------------------------------------------------------

describe('the revocation rides the COMMIT-ONLY lane', () => {
	test('a dd133 write that ROLLS BACK leaves the session, the marker and the code alive', async () => {
		// The first shape of this seam hung off `invalidatePermissionsForWrite`, which
		// the save door queues on `deferPostTransaction` — the lane whose documented
		// contract is idempotent cache invalidation and which REPLAYS ON ROLLBACK. So an
		// admin whose password edit failed had destroyed the target's sessions anyway,
		// and the audit trail recorded an edit that never happened. The revocation is
		// destructive and non-idempotent; it belongs on `registerCommitAction`.
		const username = nextUsername();
		const userId = await insertUser({ username });
		const session = await loginAs(username);
		const resetId = 'd'.repeat(32);
		storePasswordReset(resetId, userId, await Bun.password.hash('55555555', ARGON2_OPTIONS), 600);

		const before = await storedPasswordHash(username);
		expect(before).not.toBeNull();

		await expect(
			withTransaction(async () => {
				const outcome = await saveComponentData({
					componentTipo: PASSWORD,
					sectionTipo: USERS,
					sectionId: userId,
					lang: 'lg-nolan',
					changedData: [{ action: 'set_data', value: [{ id: 1, value: 'Rolled_back_pw_44' }] }],
					userId,
				});
				expect(outcome.ok).toBe(true);
				throw new Error('gate: deliberate rollback');
			}),
		).rejects.toThrow('gate: deliberate rollback');

		// The write really did roll back — without this the assertions below could pass
		// because nothing was written rather than because the lane is right.
		expect(await storedPasswordHash(username)).toBe(before);
		expect(liveCredentials(session)).toEqual({ session: true, marker: true });
		expect(__test.loadPasswordReset(resetId)).not.toBeNull();
		// And the old password still works, which is what "revoked nothing" has to mean.
		expect((await login(username, PASSPHRASE, '127.0.0.1')).ok).toBe(true);
	});

	test('the SAME write COMMITTED does revoke — the counterfactual', async () => {
		const username = nextUsername();
		const userId = await insertUser({ username });
		const session = await loginAs(username);
		await withTransaction(async () => {
			const outcome = await saveComponentData({
				componentTipo: PASSWORD,
				sectionTipo: USERS,
				sectionId: userId,
				lang: 'lg-nolan',
				changedData: [{ action: 'set_data', value: [{ id: 1, value: 'Committed_pw_45' }] }],
				userId,
			});
			expect(outcome.ok).toBe(true);
		});
		expect(liveCredentials(session)).toEqual({ session: false, marker: false });
	});
});

// ---------------------------------------------------------------------------
// THE ORDER (reviewer must-fix 2) — marker first, row second
// ---------------------------------------------------------------------------

describe('no store path frees a media credential before it can be revoked', () => {
	// Every path used to be DELETE … RETURNING media_key, with the caller looping
	// dropAuthMarker afterwards. A crash in between left NO session row and a LIVE
	// marker — and the web server never consults the session store, so that cookie kept
	// read access to the entire digitised archive, permanently, with nothing left to
	// name it. The order is now inside the store, so these tests drive the BARE store
	// functions (never session_media) and assert the marker is already gone when they
	// return. The state BETWEEN the two steps is made observable by a row delete that
	// fails (RDA-1612): the marker must be gone already while the row still stands.

	/** Run `end` while no session row can be deleted: a trigger on the store refuses it. */
	function withRowDeleteRefused(end: () => unknown): void {
		const store = new Database(sessionStore.SESSION_DB_PATH);
		store.exec(
			"CREATE TRIGGER refuse_session_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'injected: no session row can be deleted'); END",
		);
		try {
			expect(end).toThrow('injected: no session row can be deleted');
		} finally {
			store.exec('DROP TRIGGER refuse_session_delete');
			store.close();
		}
	}

	test.each([
		['logout', (session: { token: string }) => destroySession(session.token)],
		['per user', (_session: unknown, userId: number) => destroyUserSessionsDetail(userId)],
		['prune', () => pruneExpiredSessionsDetail()],
	] as [string, (session: { token: string }, userId: number) => unknown][])(
		'%s: the marker is gone BEFORE the row is (RDA-1612)',
		async (path, end) => {
			const username = nextUsername();
			const userId = await insertUser({ username });
			const session = await loginAs(username);
			if (path === 'prune') {
				ageSessionForTests(session.token, { lastSeenSecondsAgo: 60 * 60 * 24 * 400 });
			}
			const rowCount = (): number => {
				const store = new Database(sessionStore.SESSION_DB_PATH, { readonly: true });
				try {
					return store.query('SELECT 1 FROM sessions WHERE media_key = ?').all(session.mediaKey)
						.length;
				} finally {
					store.close();
				}
			};
			withRowDeleteRefused(() => end(session, userId));
			expect(rowCount(), 'FLOOR: the row was not deleted').toBe(1);
			expect(existsSync(join(authDir, session.mediaKey))).toBe(false);
			// the next sweep, logout or revocation still ends it
			destroySession(session.token);
			expect(rowCount()).toBe(0);
		},
	);

	test('destroySession (the bare store call) revokes the marker itself', async () => {
		const username = nextUsername();
		await insertUser({ username });
		const session = await loginAs(username);
		expect(existsSync(join(authDir, session.mediaKey))).toBe(true);

		destroySession(session.token);

		expect(getSession(session.token)).toBeNull();
		expect(existsSync(join(authDir, session.mediaKey))).toBe(false);
	});

	test('destroyUserSessionsDetail (the bare store call) revokes every marker itself', async () => {
		const username = nextUsername();
		const userId = await insertUser({ username });
		const first = await loginAs(username);
		const second = await loginAs(username);

		const detail = destroyUserSessionsDetail(userId);

		expect(detail.removed).toBe(2);
		for (const key of detail.mediaKeys) expect(existsSync(join(authDir, key))).toBe(false);
		expect(existsSync(join(authDir, first.mediaKey))).toBe(false);
		expect(existsSync(join(authDir, second.mediaKey))).toBe(false);
	});

	test('the KEPT session keeps its marker (the revocation must not spill)', async () => {
		const username = nextUsername();
		const userId = await insertUser({ username });
		const kept = await loginAs(username);
		const other = await loginAs(username);
		const keptSession = getSession(kept.token);
		expect(keptSession?.tokenHash).toBeDefined();

		destroyUserSessionsDetail(userId, undefined, keptSession?.tokenHash);

		expect(existsSync(join(authDir, kept.mediaKey))).toBe(true);
		expect(getSession(kept.token)).not.toBeNull();
		expect(existsSync(join(authDir, other.mediaKey))).toBe(false);
	});

	test('pruneExpiredSessionsDetail (the bare store call) revokes every marker itself', async () => {
		const username = nextUsername();
		await insertUser({ username });
		const session = await loginAs(username);
		ageSessionForTests(session.token, { lastSeenSecondsAgo: 60 * 60 * 24 * 400 });

		const detail = pruneExpiredSessionsDetail();

		expect(detail.pruned).toBeGreaterThanOrEqual(1);
		expect(existsSync(join(authDir, session.mediaKey))).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// THE REACH (reviewer must-fix 3) — the WRITE CHOKEPOINT, not one door
// ---------------------------------------------------------------------------

describe('the seam is reached from the record-write chokepoint', () => {
	test('persistRecordKeys — the primitive every non-API door writes through — revokes', async () => {
		// This is the door class the audit missed: tool_propagate_component_data, both
		// time-machine restore doors, tool_translation and the observer mirror all write
		// through `persistRecordKeys` and NEVER through `saveComponentData`, so they
		// reached no invalidation at all. A password rewritten by a batch propagate used
		// to leave every session of that account live.
		const username = nextUsername();
		const userId = await insertUser({ username });
		const session = await loginAs(username);
		const resetId = 'e'.repeat(32);
		storePasswordReset(resetId, userId, await Bun.password.hash('66666666', ARGON2_OPTIONS), 600);

		await persistRecordKeys(
			{ table: USERS_TABLE, sectionTipo: USERS, sectionId: userId },
			[
				{
					column: 'string',
					key: PASSWORD,
					value: [
						{
							id: 1,
							lang: 'lg-nolan',
							value: await Bun.password.hash('chokepoint_written_pw_31', ARGON2_OPTIONS),
						},
					],
				},
			],
			false,
			{ actor: -1 },
		);

		expect(liveCredentials(session)).toEqual({ session: false, marker: false });
		expect(__test.loadPasswordReset(resetId)).toBeNull();
	});

	test('persistRecordKeys on a NON-transition dd128 component revokes nothing', async () => {
		// The seam is component-scoped, not section-scoped: a profile assignment
		// (dd1725) re-resolves per request through the caches this same reaction drops,
		// so ending sessions there would be a mass logout bought for no revocation.
		const username = nextUsername();
		const userId = await insertUser({ username });
		const session = await loginAs(username);

		await persistRecordKeys(
			{ table: USERS_TABLE, sectionTipo: USERS, sectionId: userId },
			[{ column: 'relation', key: 'dd1725', value: [] }],
			false,
			{ actor: -1 },
		);

		expect(liveCredentials(session)).toEqual({ session: true, marker: true });
	});
});

// ---------------------------------------------------------------------------
// AUTOMATIC COLLECTION (reviewer must-fix 4)
// ---------------------------------------------------------------------------

describe('the MCP service account re-asks its standing on every call (SEC-09b)', () => {
	// THE ONE SURFACE A REVOCATION CANNOT REACH BY ENDING SESSIONS. The stdio MCP server
	// is long-lived and holds none: it took DEDALO_MCP_USER_ID at startup, resolved the
	// principal once, and ran every tool under it for the life of the process. So the
	// operator's deactivation ended the account's web sessions, revoked its media
	// markers, refused its next login — and the agent kept reading and writing under the
	// old grants until somebody happened to restart the server.
	//
	// Behavioural, not structural (GATE-24): each case builds a real dd128 record,
	// applies the transition through a real door, and asks the function the tool-call
	// lambda asks.
	test('a DEACTIVATED service account is refused', async () => {
		const username = nextUsername();
		const userId = await insertUser({ username });
		const before = await currentServicePrincipal(
			{ userId, isGlobalAdmin: false, isDeveloper: false },
			{},
		);
		expect(before instanceof DedaloError, 'a live account was refused before the write').toBe(
			false,
		);

		await saveAsAdmin(userId, ACTIVE_ACCOUNT, [flagLocator(ACTIVE_ACCOUNT, NO)]);

		const after = await currentServicePrincipal(
			{ userId, isGlobalAdmin: false, isDeveloper: false },
			{},
		);
		expect(after instanceof DedaloError).toBe(true);
		expect((after as DedaloError).code).toBe('mcp.service_account_refused');
		expect(toStructuredErr(after).error.message).toContain('DEDALO_MCP_USER_ID');
	});

	test('a DELETED service account is refused', async () => {
		const username = nextUsername();
		const userId = await insertUser({ username });
		await sql.unsafe(`DELETE FROM ${USERS_TABLE} WHERE section_id = $1`, [userId]);

		const after = await currentServicePrincipal(
			{ userId, isGlobalAdmin: false, isDeveloper: false },
			{},
		);
		expect(after instanceof DedaloError).toBe(true);
		expect((after as DedaloError).code).toBe('mcp.service_account_refused');
		expect(toStructuredErr(after).error.message).toContain('DEDALO_MCP_USER_ID');
	});

	test('an account PROMOTED to global admin mid-process loses write mode', async () => {
		// The confused-deputy refusal is enforced when the server is BUILT. A dd244
		// granted after startup is the one direction it exists to stop, so it is
		// re-asked here — and only in write mode, which is what the gates carry.
		const username = nextUsername();
		const userId = await insertUser({ username, globalAdmin: true });

		const readOnly = await currentServicePrincipal(
			{ userId, isGlobalAdmin: false, isDeveloper: false },
			{},
		);
		expect(readOnly instanceof DedaloError, 'READ-ONLY must still allow a global admin').toBe(
			false,
		);

		const writable = await currentServicePrincipal(
			{ userId, isGlobalAdmin: false, isDeveloper: false },
			{ allowWrite: true },
		);
		expect(writable instanceof DedaloError).toBe(true);
		expect(toStructuredErr(writable).error.message).toContain('least-privilege user');
	});
});

describe('orphan markers are collected automatically, backlog included', () => {
	test('the sweep collects a marker with no session behind it', async () => {
		// The BACKLOG: one orphan per session that expired under the old
		// delete-then-unlink order since the per-session credential shipped
		// (2026-08-24). Nothing automatic collected them — `sweepExpiredSessions` had
		// exactly one caller, the runtime_info maintenance widget, i.e. a human clicking
		// a button. The reconcile inside the sweep unlinks every marker that is not a
		// live session's key, so the first scheduled sweep after an upgrade clears the
		// whole backlog in one pass. There is no migration to run.
		const username = nextUsername();
		await insertUser({ username });
		const live = await loginAs(username);
		mkdirSync(authDir, { recursive: true });
		const orphan = 'f'.repeat(128);
		writeFileSync(join(authDir, orphan), '');
		// Age it past ANY session's life: a backlog orphan predates this store's
		// media_key_ledger, so the reconcile cannot tell it from another instance's live
		// marker on a shared media tree (RCY-114) — it collects it only once no session
		// anywhere can still stand behind it. A BACKLOG orphan is by definition old.
		const minAge = foreignMarkerMinAgeMs(MARKER_REAP_GRACE_MS);
		if (minAge === null) throw new Error('the suite runs with the absolute session cap on');
		const aged = (Date.now() - minAge - 60_000) / 1000;
		utimesSync(join(authDir, orphan), aged, aged);
		expect(existsSync(join(authDir, orphan))).toBe(true);

		sweepExpiredSessions();

		expect(existsSync(join(authDir, orphan))).toBe(false);
		// …and the live editor's marker is untouched, which is the whole reason the
		// reconcile may not run at boot (an empty throwaway store would unlink it).
		expect(existsSync(join(authDir, live.mediaKey))).toBe(true);
	});

	test('the sweeper starts once and can be stopped (no stacked timers)', () => {
		// The scheduler is what makes collection automatic; it is idempotent so a
		// re-entered boot cannot stack timers, and its handle is unref'd so it never
		// holds the process open against a SIGTERM drain.
		try {
			startExpiredSessionSweeper();
			startExpiredSessionSweeper();
		} finally {
			stopExpiredSessionSweeper();
		}
		// Starting again after a stop must work — otherwise a stop would be permanent.
		startExpiredSessionSweeper();
		stopExpiredSessionSweeper();
	});

	test('the serving process actually starts it (and never in a smoke boot)', () => {
		const server = readFileSync(join(import.meta.dir, '../../src/server.ts'), 'utf8');
		const phase = readFileSync(
			join(import.meta.dir, '../../src/core/boot/phases/security_and_hooks.ts'),
			'utf8',
		);
		expect(server).toContain('startSessionMediaSweeper()');
		expect(phase).toContain('startExpiredSessionSweeper');
		// The reconcile inside the sweep unlinks every marker not backed by a live
		// session; a smoke boot holds an EMPTY throwaway session store and the
		// production MEDIA_PATH, so starting it there would log every editor out of the
		// media tree. The guard is the same `!smokeBoot` the migrations and the
		// schedulers already sit behind (a box that is not installed never gets this
		// far — it refuses to start: install_state_boot / no_install_surface_tripwire).
		// The guarded block's own bounds — its opening and its end marker — not a
		// character window (a window broke silently when the block grew past it).
		const open = server.indexOf('if (!smokeBoot) {');
		const close = server.indexOf('} // end if (!smokeBoot)', open);
		const phaseCalls = [...server.matchAll(/startSessionMediaSweeper\(\)/g)].map((m) => m.index);
		expect(open, 'the smoke-boot block').toBeGreaterThan(-1);
		expect(close, 'its end marker').toBeGreaterThan(open);
		expect(phaseCalls.length, 'one start call in server.ts').toBe(1);
		const at = phaseCalls[0] ?? -1;
		expect(
			at > open && at < close,
			'startSessionMediaSweeper is not behind the smoke-boot guard',
		).toBe(true);
		const innerCalls = [...phase.matchAll(/startExpiredSessionSweeper\(\)/g)].map((m) => m.index);
		expect(innerCalls.length, 'one startExpiredSessionSweeper call in phase').toBe(1);
	});
});

describe('a LARGE eviction is not one oversized statement', () => {
	test('more sessions than the delete chunk are all ended, markers included', async () => {
		// The delete is CHUNKED because bun:sqlite refuses a bound-parameter list above
		// 32766 (measured), and the markers are unlinked BEFORE the delete — so one
		// oversized statement would throw with every credential in the batch already
		// revoked and every row still present. This gate does NOT reproduce that ceiling
		// (450 sessions is a test, not a load test): what it proves is the LOOP —
		// DELETE_CHUNK is 400, so 450 crosses the boundary and every row in BOTH chunks
		// must be gone, with no marker left behind.
		// THROUGH THE STORE, NOT THROUGH login(). Written first as 450 real logins, which
		// is 450 Argon2id verifies — a hash that is EXPENSIVE ON PURPOSE, so the gate
		// took ~150 s alone and blew a 120 s budget under any load (measured
		// 2026-08-29). Authentication is not what this gate is about: the property is
		// the eviction LOOP's chunking, and it needs 450 session ROWS carrying media
		// keys, not 450 password checks. `createSession` + `layAuthMarker` are the two
		// doors `login()` itself calls for exactly this, one line further down.
		//
		// Nothing is weakened by the change: the rows are real rows in the real store,
		// the markers are real files in the real marker directory, and the assertions
		// are the same two. The dd128 record is still created through the counter-
		// allocating writer so the user id is a real one.
		const username = nextUsername();
		const userId = await insertUser({ username });
		const markers: string[] = [];
		for (let index = 0; index < 450; index++) {
			const mediaKey = createHash('sha512')
				.update(`${username}:${String(index)}`)
				.digest('hex');
			createSession(userId, username, false, mediaKey);
			layAuthMarker(mediaKey);
			markers.push(mediaKey);
		}
		// The situation is real before it is destroyed, or the assertions below are
		// vacuous against a directory that never had the files.
		expect(markers.filter((key) => existsSync(join(authDir, key)))).toHaveLength(450);

		const removed = destroyUserSessionsDetail(userId).removed;

		expect(removed).toBe(450);
		expect(markers.filter((key) => existsSync(join(authDir, key)))).toEqual([]);
	}, 120000);
});

// ---------------------------------------------------------------------------
// THE DELETED ACCOUNT IS REVOKED ON ITS OWN RECORD'S COMMIT (RCY-044 / RCX-143)
// ---------------------------------------------------------------------------
//
// The revocation used to run in the delete DOOR, once, after its whole target loop.
// The engine commits each target in its own transaction, so a throw at target K left
// 1..K-1 deleted and committed with sessions, media markers and recovery codes alive —
// and an engine caller outside the door revoked nothing. It now rides each record's
// own transaction (delete_record.ts → revocation.ts reactToRecordDelete).

describe('a deleted account is revoked on ITS record commit, whatever happens after (RCY-044)', () => {
	async function liveUser(): Promise<{ id: number; session: LiveSession; resetId: string }> {
		const username = nextUsername();
		const id = await insertUser({ username });
		const session = await loginAs(username);
		const resetId = `${'b'.repeat(24)}${String(id).padStart(8, '0')}`.slice(0, 32);
		storePasswordReset(resetId, id, await Bun.password.hash('12345678', ARGON2_OPTIONS), 600);
		expect(liveCredentials(session)).toEqual({ session: true, marker: true });
		expect(__test.loadPasswordReset(resetId)).not.toBeNull();
		return { id, session, resetId };
	}

	async function userRowExists(id: number): Promise<boolean> {
		const rows = (await sql.unsafe(
			'SELECT 1 FROM matrix_users WHERE section_tipo = $1 AND section_id = $2',
			[USERS, id],
		)) as unknown[];
		return rows.length > 0;
	}

	test('a multi-target delete that throws at target 2 leaves target 1 revoked (and 2, 3 alive)', async () => {
		const { deleteRecordsThroughDoor } = await import(
			'../../src/core/section/record/delete_door.ts'
		);
		const [first, second, third] = [await liveUser(), await liveUser(), await liveUser()];
		const FAILURE = new DedaloError('internal.invariant', { message: 'zz: target 2 fails' });
		let calls = 0;
		const thrown = await deleteRecordsThroughDoor({
			principal: superuser,
			sectionTipo: USERS,
			targets: [first.id, second.id, third.id],
			mode: 'delete_record',
			deleteWithChildren: false,
			clientIp: '127.0.0.1',
			revocationReason: 'zz multi-target delete',
			engine: {
				// Asked once per target, in order, inside that target's transaction:
				// the second call is target 2, after target 1 COMMITTED.
				precondition: async () => {
					calls += 1;
					if (calls === 2) throw FAILURE;
					return null;
				},
			},
		}).then(
			() => null,
			(error: unknown) => error,
		);
		expect(thrown, 'FLOOR: the batch failed at target 2').toBe(FAILURE);
		// target 1: committed-deleted AND revoked
		expect(await userRowExists(first.id)).toBe(false);
		expect(liveCredentials(first.session)).toEqual({ session: false, marker: false });
		expect(__test.loadPasswordReset(first.resetId)).toBeNull();
		// targets 2 and 3: not deleted, nothing revoked (positive control)
		expect(await userRowExists(second.id)).toBe(true);
		expect(await userRowExists(third.id)).toBe(true);
		expect(liveCredentials(second.session)).toEqual({ session: true, marker: true });
		expect(liveCredentials(third.session)).toEqual({ session: true, marker: true });
	});

	test('the ENGINE called outside the door revokes too (both delete modes)', async () => {
		const { deleteSectionRecord, deleteSectionData } = await import(
			'../../src/core/section/record/delete_record.ts'
		);
		const deleted = await liveUser();
		await deleteSectionRecord(USERS, deleted.id, -1);
		expect(liveCredentials(deleted.session)).toEqual({ session: false, marker: false });
		expect(__test.loadPasswordReset(deleted.resetId)).toBeNull();
		const wiped = await liveUser();
		await deleteSectionData(USERS, wiped.id, -1);
		expect(liveCredentials(wiped.session)).toEqual({ session: false, marker: false });
		expect(__test.loadPasswordReset(wiped.resetId)).toBeNull();
	});

	test('a delete that ROLLS BACK revokes nothing (the commit lane, not the replay lane)', async () => {
		const { deleteSectionRecord } = await import('../../src/core/section/record/delete_record.ts');
		const user = await liveUser();
		const ROLLBACK = new Error('zz: outer rollback');
		const thrown = await withTransaction(async () => {
			await deleteSectionRecord(USERS, user.id, -1);
			throw ROLLBACK;
		}).then(
			() => null,
			(error: unknown) => error,
		);
		expect(thrown).toBe(ROLLBACK);
		expect(await userRowExists(user.id)).toBe(true);
		expect(liveCredentials(user.session)).toEqual({ session: true, marker: true });
		expect(__test.loadPasswordReset(user.resetId)).not.toBeNull();
	});
});

// ---------------------------------------------------------------------------
// Review fold of RCY-339 (owner ruling E7): Gate 2b was read ONCE, before the verify.
// Maintenance turned on while a login was in flight could not withhold a marker laid
// after the flip's reconcile — the login answered a live media cookie.
// ---------------------------------------------------------------------------

describe('maintenance turned on DURING a login: the new session is withheld, no media cookie', () => {
	test('flip between the gate read and the session insert → ok, no cookie, no marker; lifting re-lays it', async () => {
		const username = nextUsername();
		await insertUser({ username, active: YES });
		// the engine's own bounded marker count (no private walk of the directory)
		// (an absent directory holds none: the flip's reconcile may create it empty)
		const markers = () => {
			const counted = countRegularFilesBounded(authDir, MARKER_COUNT_CAP);
			if (counted === 'unreadable') throw new Error('the scratch marker directory is unreadable');
			return counted === 'absent' ? 0 : counted.count;
		};
		const before = markers();
		const insert = sessionStore.createSessionAtEpoch;
		const flip = spyOn(sessionStore, 'createSessionAtEpoch').mockImplementation((...args) => {
			const token = insert(...args);
			setMaintenanceMode(true); // another request's flip, after the login's gate read
			return token;
		});
		try {
			const result = await login(username, PASSPHRASE, '127.0.0.1');
			expect(result.ok).toBe(true);
			expect(result.mediaAuthCookieValue).toBeUndefined();
			const key = sessionStore.sessionMediaKeyOf(result.sessionToken as string);
			expect(key, 'the session keeps its key (withheld, not lost)').toMatch(/^[a-f0-9]{128}$/);
			expect(existsSync(join(authDir, key as string))).toBe(false);
			expect(markers(), 'no marker laid under any name').toEqual(before);
			setMaintenanceMode(false);
			expect(existsSync(join(authDir, key as string))).toBe(true);
		} finally {
			flip.mockRestore();
			setMaintenanceMode(false);
		}
	});
});
