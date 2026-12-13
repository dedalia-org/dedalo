/**
 * E3 — A dd623 SEARCH PRESET: READ = owner/creator OR public (dd640 = yes);
 * WRITE = owner only (or a global admin). Owner ruling 2026-12-11, RCY-040.
 *
 * THE BUG: the owner predicate (sql_assembler.ts buildPresetOwnerFilter) bound
 * only dd655, the editing preset. dd623 — its REAL section, the saved search
 * presets — lives in matrix_list (projects-exempt, a public-list table), so any
 * principal holding the section at all listed, read, rewrote and deleted every
 * other user's presets by id; the client's own `dd640` "public" filter was the
 * only thing keeping a private preset out of a stranger's list.
 *
 * THE RULE: ONE predicate, two intents. `read` = the owner arms (the dd654
 * locator, created_by_user_id) OR the dd640 = yes arm; `write` = the owner
 * arms alone. The list, isRecordInScope and every save/delete door
 * (record_scope.ts assertRecordWriteTarget → principalCanAccessRecord
 * 'write') inherit it. dd655 never gains the public arm.
 *
 * SITUATION: the scope-binding fixture's users A and B (A granted dd623 and its
 * dd624 name at 2, so the write door judges SCOPE, not level); three dd623 rows
 * and one dd655 row written here and swept in afterAll:
 *   privateOfA  dd623, owner A, not public
 *   privateOfB  dd623, owner B, not public
 *   publicOfB   dd623, owner B, dd640 = yes
 *   publicDd655 dd655, owner B, dd640 = yes (the public arm must NOT apply)
 *
 * LOCK leg (C2 review): acquiring a lock (`focus`) is a WRITE-intent question
 * (dd_utils_api lockRecordInScope) — a stranger polls a public row, never locks it.
 *
 * Mutants (each red): dd623 dropped from PRESET_SECTIONS; the public arm on the
 * write intent; the public arm dropped; the public arm on every preset section;
 * the lock door asks read intent for focus.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { sanitizeClientSqo } from '../../src/core/concepts/sqo.ts';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { SI_NO_YES, YES_NO_SECTION } from '../../src/core/ontology/ontology_tipos.ts';
import {
	PRESET_OWNER_COMPONENT,
	PRESET_PUBLIC_COMPONENT,
	type Principal,
	resolvePrincipal,
	SEARCH_PRESET_SECTION,
	TEMP_PRESET_SECTION,
} from '../../src/core/security/permissions.ts';
import { isRecordInScope, principalCanAccessRecord } from '../../src/core/security/record_scope.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { scopeBindingSlot } from '../helpers/scope_binding_fixture.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const sb = scopeBindingSlot();
const TABLE = 'matrix_list';
/** dd624 — the preset's name (component_input_text). */
const NAME = 'dd624';
const USERS_SECTION = 'dd128';

const written: { sectionTipo: string; sectionId: number }[] = [];
let A: Principal;
let B: Principal;
let privateOfA = 0;
let privateOfB = 0;
let publicOfB = 0;
let publicDd655 = 0;

const locator = (from: string, sectionTipo: string, sectionId: number) => ({
	id: 1,
	type: 'dd151',
	section_id: sectionId,
	section_tipo: sectionTipo,
	from_component_tipo: from,
});

async function insertPreset(
	sectionTipo: string,
	ownerId: number,
	isPublic: boolean,
	label: string,
): Promise<number> {
	const relation: Record<string, unknown> = {
		[PRESET_OWNER_COMPONENT]: [locator(PRESET_OWNER_COMPONENT, USERS_SECTION, ownerId)],
	};
	if (isPublic) {
		relation[PRESET_PUBLIC_COMPONENT] = [
			locator(PRESET_PUBLIC_COMPONENT, YES_NO_SECTION, SI_NO_YES),
		];
	}
	const sectionId = await insertMatrixRecordWithCounter(TABLE, sectionTipo, {
		string: { [NAME]: [{ id: 1, lang: 'lg-nolan', value: label }] },
		relation,
		data: {
			label,
			section_id: null,
			section_tipo: sectionTipo,
			diffusion_info: null,
			created_by_user_id: ownerId,
		},
	});
	written.push({ sectionTipo, sectionId });
	return sectionId;
}

async function visibleIds(principal: Principal, sectionTipo: string): Promise<number[]> {
	const sqo = sanitizeClientSqo({ section_tipo: [sectionTipo], limit: 5000, offset: 0 });
	const built = await buildSearchSql(sqo, { principal });
	const rows = (await sql.unsafe(built.sql, built.params as (string | number | null)[])) as {
		section_id: number;
	}[];
	return rows.map((row) => Number(row.section_id));
}

function contextOf(principal: Principal) {
	const token = createSession(
		principal.userId,
		`zzspo_${principal.userId}`,
		principal.isGlobalAdmin,
	);
	const session = getSession(token);
	return {
		requestId: 'search-preset-ownership',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal,
	} as never;
}

async function saveName(principal: Principal, sectionId: number, value: string) {
	const result = await dispatchRqo(
		{
			action: 'save',
			dd_api: 'dd_core_api',
			source: {
				model: 'component_input_text',
				tipo: NAME,
				section_tipo: SEARCH_PRESET_SECTION,
				section_id: sectionId,
				lang: 'lg-nolan',
			},
			data: {
				changed_data: [{ action: 'set_data', id: null, value: [{ value, lang: 'lg-nolan' }] }],
			},
		} as never,
		contextOf(principal),
	);
	return {
		status: result.status,
		code: (result.body as { error?: { code?: string } }).error?.code,
	};
}

async function deletePreset(principal: Principal, sectionId: number) {
	const result = await dispatchRqo(
		{
			action: 'delete',
			dd_api: 'dd_core_api',
			prevent_lock: true,
			source: {
				section_tipo: SEARCH_PRESET_SECTION,
				tipo: SEARCH_PRESET_SECTION,
				section_id: sectionId,
				delete_mode: 'delete_record',
			},
		} as never,
		contextOf(principal),
	);
	return {
		status: result.status,
		code: (result.body as { error?: { code?: string } }).error?.code,
	};
}

/** The lock door (dd_utils_api update_lock_components_state / get_lock_status) on NAME. */
async function lockCall(
	principal: Principal,
	sectionId: number,
	action: 'focus' | 'status',
): Promise<string | null> {
	const options = {
		section_tipo: SEARCH_PRESET_SECTION,
		section_id: sectionId,
		component_tipo: NAME,
	};
	const result = await dispatchRqo(
		(action === 'focus'
			? {
					action: 'update_lock_components_state',
					dd_api: 'dd_utils_api',
					options: { ...options, action: 'focus' },
				}
			: { action: 'get_lock_status', dd_api: 'dd_utils_api', options }) as never,
		contextOf(principal),
	);
	return (result.body as { error?: { code?: string } }).error?.code ?? null;
}

/** Release every lock a persona took (focus rows are keyed by user). */
async function releaseLocks(principal: Principal): Promise<void> {
	await sql.unsafe('DELETE FROM dedalo_ts_component_locks WHERE user_id = $1', [principal.userId]);
}

async function nameOf(sectionId: number): Promise<string | undefined> {
	const [row] = (await sql.unsafe(
		`SELECT string->'${NAME}'->0->>'value' AS name FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
		[SEARCH_PRESET_SECTION, sectionId],
	)) as { name: string }[];
	return row?.name;
}

describe.if(DB_READY)('search presets (dd623): read = owner OR public, write = owner', () => {
	beforeAll(async () => {
		await assertTestDatabase('search_preset_ownership_native');
		await sb.install([
			[SEARCH_PRESET_SECTION, SEARCH_PRESET_SECTION],
			[SEARCH_PRESET_SECTION, NAME],
		]);
		A = await resolvePrincipal(sb.userA);
		B = await resolvePrincipal(sb.userB);
		privateOfA = await insertPreset(SEARCH_PRESET_SECTION, sb.userA, false, 'zzspo private A');
		privateOfB = await insertPreset(SEARCH_PRESET_SECTION, sb.userB, false, 'zzspo private B');
		publicOfB = await insertPreset(SEARCH_PRESET_SECTION, sb.userB, true, 'zzspo public B');
		publicDd655 = await insertPreset(TEMP_PRESET_SECTION, sb.userB, true, 'zzspo public dd655');
	});
	afterAll(async () => {
		try {
			for (const row of written) {
				await sql.unsafe(`DELETE FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`, [
					row.sectionTipo,
					row.sectionId,
				]);
				await sql.unsafe(
					'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
					[row.sectionTipo, row.sectionId],
				);
			}
		} finally {
			await sb.release();
		}
	});

	test('LIST: own and public rows are listed, a stranger’s private row is not', async () => {
		const seenByA = await visibleIds(A, SEARCH_PRESET_SECTION);
		expect({
			own: seenByA.includes(privateOfA),
			public: seenByA.includes(publicOfB),
			strangerPrivate: seenByA.includes(privateOfB),
		}).toEqual({ own: true, public: true, strangerPrivate: false });
		const seenByB = await visibleIds(B, SEARCH_PRESET_SECTION);
		expect({
			own: seenByB.includes(privateOfB) && seenByB.includes(publicOfB),
			strangerPrivate: seenByB.includes(privateOfA),
		}).toEqual({ own: true, strangerPrivate: false });
	});

	test('READ scope: a public row is in a stranger’s read scope, a private one is not', async () => {
		expect(await isRecordInScope(SEARCH_PRESET_SECTION, publicOfB, A)).toBe(true);
		expect(await isRecordInScope(SEARCH_PRESET_SECTION, privateOfB, A)).toBe(false);
		expect(await isRecordInScope(SEARCH_PRESET_SECTION, privateOfA, A)).toBe(true);
	});

	test('WRITE scope: a public row is NOT a stranger’s write target; the owner’s is', async () => {
		expect(await principalCanAccessRecord(SEARCH_PRESET_SECTION, publicOfB, A, 'write')).toBe(
			false,
		);
		expect(await principalCanAccessRecord(SEARCH_PRESET_SECTION, privateOfB, A, 'write')).toBe(
			false,
		);
		expect(await principalCanAccessRecord(SEARCH_PRESET_SECTION, publicOfB, B, 'write')).toBe(true);
		expect(await principalCanAccessRecord(SEARCH_PRESET_SECTION, privateOfA, A, 'write')).toBe(
			true,
		);
	});

	test('SAVE through the real door: a stranger’s public and private rows are refused, the owner’s lands', async () => {
		expect(await saveName(A, publicOfB, 'hijacked')).toEqual({
			status: 403,
			code: 'perm.out_of_scope',
		});
		expect(await saveName(A, privateOfB, 'hijacked')).toEqual({
			status: 403,
			code: 'perm.out_of_scope',
		});
		expect(await nameOf(publicOfB)).toBe('zzspo public B');
		expect(await nameOf(privateOfB)).toBe('zzspo private B');
		expect((await saveName(A, privateOfA, 'renamed by owner')).status).toBe(200);
		expect(await nameOf(privateOfA)).toBe('renamed by owner');
	});

	test('DELETE through the real door: a stranger’s public row is refused and survives', async () => {
		const refused = await deletePreset(A, publicOfB);
		expect(refused.status).toBe(403);
		expect(refused.code).toBe('perm.out_of_scope');
		expect(await nameOf(publicOfB)).toBe('zzspo public B');
	});

	test('LOCK through the real door: a stranger may poll a public row but never lock it (write intent)', async () => {
		try {
			// reading the lock state is a read question: the public row is in A's read scope
			expect(await lockCall(A, publicOfB, 'status')).toBeNull();
			// acquiring a lock blocks the row's writers: write intent, refused
			expect(await lockCall(A, publicOfB, 'focus')).toBe('perm.denied');
			// a private row of another: refused either way; the owner locks their own
			expect(await lockCall(A, privateOfB, 'status')).toBe('perm.denied');
			// the owner locks their own row (A holds the grants; B holds none)
			expect(await lockCall(A, privateOfA, 'focus')).toBeNull();
		} finally {
			await releaseLocks(A);
		}
	});

	test('dd655 never gains the public arm: a stranger’s "public" editing preset stays private', async () => {
		expect(await visibleIds(A, TEMP_PRESET_SECTION)).not.toContain(publicDd655);
		expect(await isRecordInScope(TEMP_PRESET_SECTION, publicDd655, A)).toBe(false);
		expect(await visibleIds(B, TEMP_PRESET_SECTION)).toContain(publicDd655);
	});

	test('a global admin is unchanged: every row is readable and writable', async () => {
		const root = await resolvePrincipal(-1);
		for (const sectionId of [privateOfA, privateOfB, publicOfB]) {
			expect(await principalCanAccessRecord(SEARCH_PRESET_SECTION, sectionId, root, 'write')).toBe(
				true,
			);
		}
		const seen = await visibleIds(root, SEARCH_PRESET_SECTION);
		expect([privateOfA, privateOfB, publicOfB].every((id) => seen.includes(id))).toBe(true);
	});
});
