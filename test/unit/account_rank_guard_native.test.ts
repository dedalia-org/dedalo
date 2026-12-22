/**
 * THE RANK GUARD (RCZ-023 — permissions.ts targetOutranksWriter, the RCX-154 class;
 * WC-2026-12-17-account-rank-guard).
 *
 * A departmental user manager (NOT a global admin) holding a write grant on a dd128
 * credential component, sharing a project with a global admin, could rewrite that
 * admin's username / password / recovery address and so become a global admin with
 * no dd244 grant. The legs prove the OUTCOMES, on the authz door fixture's personas
 * (USER_MANAGER 944005: dd128.dd132 = 2, project P; DD128_ADMIN 944006: global admin,
 * project P; DEVELOPER 944043: developer, not admin, project P; CONTROL 944001: plain,
 * project P):
 *
 *   A. the LEVEL — the manager's matrix 2 on dd132 is 1 on an admin's and on a
 *      developer's record, 2 on a plain account's (the control); an admin writer keeps
 *      the matrix on any account;
 *   B. the WIRE — the real dispatch save of an admin's dd132 by the manager is
 *      perm.denied and nothing is written; the same save on the control's record lands;
 *   C. the CHOKEPOINT — the doors that ask no pair (the key write, the whole-record
 *      write) refuse a rank-guarded key of an outranking account for a non-admin
 *      principal, and admit the same write onto an equal-rank account;
 *   D. the SET — every account transition and every dd128 authorization input is in
 *      it (a census against the two sets it is built from).
 *
 *   F. the DELETE — the manager can neither delete nor empty the account of an admin or a
 *      developer (perm.denied, the record and its sessions intact); a plain account goes.
 *
 * Generic `test` TLD rule: the identities are the shared authz door fixture's
 * (installed and swept here); dd128/dd132/dd133 are seed-shipped, no `test` twin.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { persistRecordColumns, persistRecordKeys } from '../../src/core/section_record/index.ts';
import { ARGON2_OPTIONS } from '../../src/core/security/argon2_params.ts';
import {
	accountRank,
	clearPrincipalCache,
	getRecordComponentPermission,
	RANK_GUARDED_COMPONENTS,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { judgeAccountCredentialWrite } from '../../src/core/security/recovery_email_change.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { ACCOUNT_TRANSITION_COMPONENTS } from '../../src/core/security/revocation.ts';
import {
	createSession,
	getSession,
	resetSessionStoreForTests,
	type Session,
} from '../../src/core/security/session_store.ts';
import {
	AUTHZ_CONTROL_USER_ID,
	AUTHZ_DD128_ADMIN_USER_ID,
	AUTHZ_DEVELOPER_USER_ID,
	AUTHZ_USER_MANAGER_USER_ID,
	clearAuthzDoorCaches,
	installAuthzDoorFixture,
	removeAuthzDoorFixture,
} from '../helpers/authz_door_fixture.ts';

const USERS = 'dd128';
const USERS_TABLE = 'matrix_users';
const USERNAME = 'dd132';
const PASSWORD = 'dd133';
const RUN_TAG = `rcz023_${process.pid}`;

let managerSession: Session;

async function storedPasswordHash(userId: number): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT string->$3->0->>'value' AS v FROM matrix_users WHERE section_tipo = $1 AND section_id = $2`,
		[USERS, userId, PASSWORD],
	)) as { v: string | null }[];
	return rows[0]?.v ?? null;
}

async function storedUsername(userId: number): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT string->$3->0->>'value' AS v FROM matrix_users WHERE section_tipo = $1 AND section_id = $2`,
		[USERS, userId, USERNAME],
	)) as { v: string | null }[];
	return rows[0]?.v ?? null;
}

function usernameSaveRqo(userId: number, value: string): Record<string, unknown> {
	return {
		action: 'save',
		dd_api: 'dd_core_api',
		source: {
			model: 'component_input_text',
			tipo: USERNAME,
			section_tipo: USERS,
			section_id: userId,
			lang: 'lg-nolan',
		},
		data: { changed_data: [{ action: 'set_data', value: [{ id: 1, lang: 'lg-nolan', value }] }] },
	};
}

async function dispatchAs(session: Session, rqo: Record<string, unknown>): Promise<string | null> {
	const result = await dispatchRqo(
		rqo as never,
		{
			requestId: crypto.randomUUID(),
			clientIp: '127.0.0.1',
			session,
			csrfCandidate: session.csrfToken,
			bodyContentType: 'application/json',
		} as never,
	);
	const body = result.body as { ok?: boolean; error?: { code?: string } };
	return body.ok === false ? (body.error?.code ?? '?') : null;
}

/** Run `write` as the manager principal; answers the refusal code or null. */
async function asManager(write: () => Promise<unknown>): Promise<string | null> {
	const principal = await resolvePrincipal(AUTHZ_USER_MANAGER_USER_ID);
	return runWithRequestContext(
		{ principal, session: managerSession, requestId: `${RUN_TAG}_c`, clientIp: '127.0.0.1' },
		async () => {
			try {
				await write();
				return null;
			} catch (error) {
				return (error as { code?: string }).code ?? String(error);
			}
		},
	);
}

beforeAll(async () => {
	await installAuthzDoorFixture();
	resetSessionStoreForTests();
	const token = createSession(AUTHZ_USER_MANAGER_USER_ID, 'USER_MANAGER', false);
	const session = getSession(token);
	if (session === null) throw new Error('manager scratch session did not open');
	managerSession = session;
});

afterAll(async () => {
	// B's successful wire save of the control's username wrote a SAVE activity row about
	// dd128/<control> — swept here (the address lives in misc->dd551, not data). Floored:
	// the leg always saves, so a predicate that matches nothing is itself a failure.
	const swept = await sql.unsafe(
		`DELETE FROM matrix_activity
		 WHERE section_tipo = 'dd542'
		   AND misc->'dd551'->0->'value'->>'section_tipo' = $1
		   AND misc->'dd551'->0->'value'->>'section_id' = $2
		 RETURNING 1`,
		[USERS, String(AUTHZ_CONTROL_USER_ID)],
	);
	await removeAuthzDoorFixture();
	resetSessionStoreForTests();
	expect(swept.length).toBeGreaterThanOrEqual(1);
});

describe('A — the level: a credential of an account that outranks the writer is read-only', () => {
	test('the personas are what the legs need (verified, not trusted)', async () => {
		clearAuthzDoorCaches();
		expect(accountRank(await resolvePrincipal(AUTHZ_USER_MANAGER_USER_ID))).toBe(0);
		expect(accountRank(await resolvePrincipal(AUTHZ_DD128_ADMIN_USER_ID))).toBe(2);
		expect(accountRank(await resolvePrincipal(AUTHZ_DEVELOPER_USER_ID))).toBe(1);
		expect(accountRank(await resolvePrincipal(AUTHZ_CONTROL_USER_ID))).toBe(0);
	});

	test('manager: 1 on the admin and the developer, 2 on the plain account', async () => {
		const manager = await resolvePrincipal(AUTHZ_USER_MANAGER_USER_ID);
		const level = (target: number) =>
			getRecordComponentPermission(manager, USERS, USERNAME, target);
		expect(await level(AUTHZ_DD128_ADMIN_USER_ID)).toBe(1);
		expect(await level(AUTHZ_DEVELOPER_USER_ID)).toBe(1);
		expect(await level(-1)).toBe(1);
		expect(await level(AUTHZ_CONTROL_USER_ID)).toBe(2);
		// a non-credential component of the admin's record keeps the matrix
		expect(
			await getRecordComponentPermission(manager, USERS, 'dd452', AUTHZ_DD128_ADMIN_USER_ID),
		).toBe(await getRecordComponentPermission(manager, USERS, 'dd452', AUTHZ_CONTROL_USER_ID));
	});

	test('a global admin writer keeps its matrix level on an admin and a developer', async () => {
		const admin = await resolvePrincipal(AUTHZ_DD128_ADMIN_USER_ID);
		expect(
			await getRecordComponentPermission(admin, USERS, PASSWORD, AUTHZ_DEVELOPER_USER_ID),
		).toBe(2);
		expect(await getRecordComponentPermission(admin, USERS, PASSWORD, AUTHZ_CONTROL_USER_ID)).toBe(
			2,
		);
	});
});

describe('B — the wire: the manager cannot rename an admin', () => {
	test('admin target: perm.denied, nothing written; plain target: saved', async () => {
		const adminBefore = await storedUsername(AUTHZ_DD128_ADMIN_USER_ID);
		expect(adminBefore).not.toBeNull();
		const code = await dispatchAs(
			managerSession,
			usernameSaveRqo(AUTHZ_DD128_ADMIN_USER_ID, `${RUN_TAG}_taken`),
		);
		expect(code).toBe('perm.denied');
		expect(await storedUsername(AUTHZ_DD128_ADMIN_USER_ID)).toBe(adminBefore);

		const renamed = `${RUN_TAG}_control`;
		expect(
			await dispatchAs(managerSession, usernameSaveRqo(AUTHZ_CONTROL_USER_ID, renamed)),
		).toBeNull();
		expect(await storedUsername(AUTHZ_CONTROL_USER_ID)).toBe(renamed);
	});
});

describe('C — the chokepoint: the doors that ask no pair', () => {
	test('a key write of an admin password is refused; the same onto a plain account lands', async () => {
		const target = (id: number) => ({ table: USERS_TABLE, sectionTipo: USERS, sectionId: id });
		const hash = await Bun.password.hash(`${RUN_TAG}_Pw_77`, ARGON2_OPTIONS);
		const path = [
			{ column: 'string', key: PASSWORD, value: [{ id: 1, lang: 'lg-nolan', value: hash }] },
		];
		const write = (id: number) => () =>
			persistRecordKeys(target(id), path as never, false, { actor: AUTHZ_USER_MANAGER_USER_ID });
		expect(await asManager(write(AUTHZ_DD128_ADMIN_USER_ID))).toBe('perm.denied');
		expect(await storedPasswordHash(AUTHZ_DD128_ADMIN_USER_ID)).not.toBe(hash);
		expect(await asManager(write(AUTHZ_CONTROL_USER_ID))).toBeNull();
		expect(await storedPasswordHash(AUTHZ_CONTROL_USER_ID)).toBe(hash);
	});

	test('the whole-record write of a developer username is refused', async () => {
		const live = (await sql.unsafe(
			'SELECT string FROM matrix_users WHERE section_tipo = $1 AND section_id = $2',
			[USERS, AUTHZ_DEVELOPER_USER_ID],
		)) as { string: Record<string, unknown> }[];
		const image = {
			...(live[0]?.string ?? {}),
			[USERNAME]: [{ id: 1, lang: 'lg-nolan', value: `${RUN_TAG}_dev_taken` }],
		};
		const before = await storedUsername(AUTHZ_DEVELOPER_USER_ID);
		expect(
			await asManager(() =>
				persistRecordColumns(
					{ table: USERS_TABLE, sectionTipo: USERS, sectionId: AUTHZ_DEVELOPER_USER_ID },
					{ string: image } as never,
					false,
					{ actor: AUTHZ_USER_MANAGER_USER_ID },
				),
			),
		).toBe('perm.denied');
		expect(await storedUsername(AUTHZ_DEVELOPER_USER_ID)).toBe(before);
		clearPrincipalCache();
	});
});

describe('D — the set', () => {
	test('every account transition and every dd128 authorization input is guarded', () => {
		for (const tipo of ACCOUNT_TRANSITION_COMPONENTS)
			expect(RANK_GUARDED_COMPONENTS.has(tipo)).toBe(true);
		// the authorization inputs (permissions.ts SELF_ELEVATION_GUARDED)
		for (const tipo of [
			'dd1725',
			'dd515',
			'dd132',
			'dd330',
			'dd692',
			'dd693',
			'dd694',
			'dd695',
			'dd478',
		]) {
			expect(RANK_GUARDED_COMPONENTS.has(tipo)).toBe(true);
		}
		// exactly the union — a third source of authority must be named here deliberately
		const union = new Set([
			...ACCOUNT_TRANSITION_COMPONENTS,
			...['dd1725', 'dd515', 'dd132', 'dd330', 'dd692', 'dd693', 'dd694', 'dd695', 'dd478'],
		]);
		expect([...RANK_GUARDED_COMPONENTS].sort()).toEqual([...union].sort());
	});
});

describe('E — per component: every credential and authority component of an outranking account', () => {
	// OWNER RULING 2026-12-18 (RCZ-023): the guard covers the credential AND the
	// authority components — named LITERALLY here, so shrinking either source set
	// (revocation.ts ACCOUNT_TRANSITION_COMPONENTS, SELF_ELEVATION_GUARDED) reds this.
	const OWNER_NAMED = ['dd131', 'dd132', 'dd133', 'dd134', 'dd244'];
	test('the owner-named components are all account transitions and all guarded', () => {
		for (const tipo of OWNER_NAMED) {
			expect(ACCOUNT_TRANSITION_COMPONENTS.has(tipo)).toBe(true);
			expect(RANK_GUARDED_COMPONENTS.has(tipo)).toBe(true);
		}
	});
	test('the CHOKEPOINT, per component: the manager is refused on the admin and the developer, admitted on the plain account', async () => {
		// the door itself (recovery_email_change.ts judgeAccountCredentialWrite — what every
		// record_write asks before writing), measured one component at a time; it is asked
		// BEFORE the write, so nothing is written here
		clearAuthzDoorCaches();
		const legs = [...new Set([...OWNER_NAMED, ...RANK_GUARDED_COMPONENTS])].sort();
		expect(legs.length).toBeGreaterThanOrEqual(OWNER_NAMED.length);
		const judge = (tipo: string, id: number) => () =>
			judgeAccountCredentialWrite(
				{ table: USERS_TABLE, sectionTipo: USERS, sectionId: id },
				[tipo],
				'rcz023_gate',
			);
		for (const tipo of legs) {
			expect([tipo, await asManager(judge(tipo, AUTHZ_DD128_ADMIN_USER_ID))]).toEqual([
				tipo,
				'perm.denied',
			]);
			expect([tipo, await asManager(judge(tipo, AUTHZ_DEVELOPER_USER_ID))]).toEqual([
				tipo,
				'perm.denied',
			]);
			expect([tipo, await asManager(judge(tipo, AUTHZ_CONTROL_USER_ID))]).toEqual([tipo, null]);
		}
	});
});

describe('F — the whole account: an outranking account is neither deleted nor emptied', () => {
	const deleteRqo = (userId: number, mode: string) => ({
		action: 'delete',
		dd_api: 'dd_core_api',
		source: { section_tipo: USERS, section_id: userId, delete_mode: mode },
		options: { delete_mode: mode },
	});
	async function rowOf(userId: number): Promise<string | null> {
		const rows = (await sql.unsafe(
			'SELECT row_to_json(u)::text AS row FROM matrix_users u WHERE section_tipo = $1 AND section_id = $2',
			[USERS, userId],
		)) as { row: string }[];
		return rows[0]?.row ?? null;
	}

	for (const [persona, id] of [
		['global admin', AUTHZ_DD128_ADMIN_USER_ID],
		['developer', AUTHZ_DEVELOPER_USER_ID],
	] as const) {
		for (const mode of ['delete_record', 'delete_data']) {
			test(`${mode} of a ${persona} by the manager: perm.denied, record and session intact`, async () => {
				clearAuthzDoorCaches();
				const before = await rowOf(id);
				expect(before).not.toBeNull();
				const victim = createSession(id, `${RUN_TAG}_victim`, false);
				expect(await dispatchAs(managerSession, deleteRqo(id, mode))).toBe('perm.denied');
				expect(await rowOf(id)).toBe(before);
				expect(getSession(victim)).not.toBeNull();
			});
		}
	}

	test('one outranking target refuses the whole call before any target is touched', async () => {
		const principal = await resolvePrincipal(AUTHZ_USER_MANAGER_USER_ID);
		const plain = await rowOf(AUTHZ_CONTROL_USER_ID);
		const { deleteRecordsThroughDoor } = await import(
			'../../src/core/section/record/delete_door.ts'
		);
		const code = await asManager(() =>
			deleteRecordsThroughDoor({
				principal,
				sectionTipo: USERS,
				targets: [AUTHZ_CONTROL_USER_ID, AUTHZ_DD128_ADMIN_USER_ID],
				mode: 'delete_record',
				deleteWithChildren: false,
				clientIp: '127.0.0.1',
				revocationReason: 'rank guard gate',
			}),
		);
		expect(code).toBe('perm.denied');
		expect(await rowOf(AUTHZ_CONTROL_USER_ID)).toBe(plain);
	});

	test('control: the same manager deletes a plain account', async () => {
		const row = await rowOf(AUTHZ_CONTROL_USER_ID);
		expect(row).not.toBeNull();
		expect(
			await dispatchAs(managerSession, deleteRqo(AUTHZ_CONTROL_USER_ID, 'delete_record')),
		).toBeNull();
		expect(await rowOf(AUTHZ_CONTROL_USER_ID)).toBeNull();
		// the fixture's strict sweep owns this row: put it back as it was
		await sql.unsafe(
			'INSERT INTO matrix_users SELECT * FROM json_populate_record(NULL::matrix_users, $1::text::json)',
			[row],
		);
		clearPrincipalCache();
	});
});
