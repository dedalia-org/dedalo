/**
 * THE dd655 OWNER LOCATOR NAMES ITS WRITER (RC deep audit W1: RCX-120,
 * WC-2026-12-06-preset-owner-locator; relations/save.ts gate 2c →
 * security/added_relation_locators.ts refuseAddedRelationLocator).
 *
 * A dd655 row belongs to `dd654 = me OR created_by = me`
 * (search/sql_assembler.ts buildPresetOwnerFilter), and every principal holds
 * the dd655 rule level 2. dd654 was an ordinary writable component_select, so
 * user A could point a row A created at user B: the row entered B's scope, B's
 * client took it as B's own editing preset (applied A's filter, saved B's
 * searches into it) and A read it back through created_by.
 *
 * Situation: the scope-binding fixture (users A, B; a global admin is root),
 * plus fresh dd655 rows A creates here (swept after).
 *
 * Legs: A sets dd654 = B on a row A created → refused
 * (`relation.insert_refused`, constraint `preset_not_owner`), nothing stored,
 * B's list does not show the row; control: A sets dd654 = A → stored; the
 * global admin may set any owner. Mutant: gate 2c off → the refusal + outcome
 * legs red.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { sanitizeClientSqo } from '../../src/core/concepts/sqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import {
	PRESET_OWNER_COMPONENT,
	type Principal,
	resolvePrincipal,
	TEMP_PRESET_SECTION,
} from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { scopeBindingSlot } from '../helpers/scope_binding_fixture.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';

const sb = scopeBindingSlot();

let A: Principal;
let B: Principal;
let root: Principal;
const created: number[] = [];

const userLocator = (userId: number) => ({
	section_tipo: config.usersSectionTipo,
	section_id: userId,
});

/** A REAL dd_core_api save of dd654 on dd655/`sectionId`, as `principal`. */
async function setOwner(principal: Principal, sectionId: number, ownerUserId: number) {
	const token = createSession(
		principal.userId,
		`zzpol_${principal.userId}`,
		principal.isGlobalAdmin,
	);
	const session = getSession(token);
	return dispatchRqo(
		{
			action: 'save',
			dd_api: 'dd_core_api',
			source: {
				model: 'component_select',
				tipo: PRESET_OWNER_COMPONENT,
				section_tipo: TEMP_PRESET_SECTION,
				section_id: sectionId,
				lang: 'lg-nolan',
			},
			data: {
				changed_data: [{ action: 'set_data', id: null, value: [userLocator(ownerUserId)] }],
			},
		} as never,
		{
			requestId: 'preset-owner-locator',
			clientIp: '127.0.0.1',
			session,
			csrfCandidate: session?.csrfToken ?? null,
			principal,
		} as never,
	);
}

/** The dd654 owner ids stored on dd655/`sectionId`. */
async function storedOwners(sectionId: number): Promise<number[]> {
	const [row] = (await sql.unsafe(
		`SELECT relation->'${PRESET_OWNER_COMPONENT}' AS owners FROM matrix_list WHERE section_tipo = $1 AND section_id = $2`,
		[TEMP_PRESET_SECTION, sectionId],
	)) as { owners: { section_id: number }[] | null }[];
	return (row?.owners ?? []).map((locator) => Number(locator.section_id));
}

/** The dd655 ids a principal's LIST answers with. */
async function visiblePresetIds(principal: Principal): Promise<number[]> {
	const sqo = sanitizeClientSqo({ section_tipo: [TEMP_PRESET_SECTION], limit: 1000, offset: 0 });
	const built = await buildSearchSql(sqo, { principal });
	const rows = (await sql.unsafe(built.sql, built.params as (string | number | null)[])) as {
		section_id: number;
	}[];
	return rows.map((row) => Number(row.section_id));
}

/** A fresh dd655 row created by `principal` (no dd654 yet), swept after. */
async function newPresetOf(principal: Principal): Promise<number> {
	const id = await createSectionRecord(TEMP_PRESET_SECTION, principal.userId);
	created.push(id);
	return id;
}

describe.if(DB_READY)('the dd655 owner locator names its writer (RCX-120)', () => {
	beforeAll(async () => {
		await sb.install();
		A = await resolvePrincipal(sb.userA);
		B = await resolvePrincipal(sb.userB);
		root = await resolvePrincipal(-1);
	}, 60000);
	afterAll(async () => {
		try {
			for (const id of created) await deleteSectionRecord(TEMP_PRESET_SECTION, id, -1);
		} finally {
			await sb.release();
		}
	}, 60000);

	test('control: A sets dd654 = A on a row A created → stored, and B does not see it', async () => {
		const own = await newPresetOf(A);
		const response = await setOwner(A, own, A.userId);
		expect(response.status).toBe(200);
		expect(await storedOwners(own)).toEqual([A.userId]);
		expect(await visiblePresetIds(B)).not.toContain(own);
	});

	test("A sets dd654 = B on a row A created → refused, nothing stored, not in B's list", async () => {
		const planted = await newPresetOf(A);
		const response = await setOwner(A, planted, B.userId);
		expect(response.status).toBe(400);
		const error = (response.body as { error: { code: string; details?: Record<string, unknown> } })
			.error;
		expect(error.code).toBe('relation.insert_refused');
		expect(error.details?.constraint).toBe('preset_not_owner');
		expect(await storedOwners(planted)).not.toContain(B.userId);
		expect(await visiblePresetIds(B)).not.toContain(planted);
		// Still A's own row (the creator arm): the refusal took nothing from A.
		expect(await visiblePresetIds(A)).toContain(planted);
	});

	test('a global admin may name any owner', async () => {
		const managed = await newPresetOf(root);
		const response = await setOwner(root, managed, B.userId);
		expect(response.status).toBe(200);
		expect(await storedOwners(managed)).toEqual([B.userId]);
	});
});
