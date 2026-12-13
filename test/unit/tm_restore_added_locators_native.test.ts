/**
 * RCY-073 — the Time Machine restore doors ask the ADDED-RELATION-LOCATORS RULE
 * (security/added_relation_locators.ts) through their one relation entry
 * (relations/restored_relation_rule.ts assertRestoredRelationKeysAllowed), so a
 * stale history row cannot re-add a project the actor could never tick
 * (WC-2026-12-13-tm-restore-added-locators; the save door's twin:
 * filter_project_pick_native; the rule itself: added_relation_locators_native;
 * the wiring census of every restore write: parent_link_rule_doors_native G).
 *
 * Situation: test3 (component_filter test101) records created at runtime; the
 * export-frontier identity — SCOPED (member of MY project only, level 2 on
 * test3 + test101) and ADMIN (global admin); history rows written as-is (a
 * stale row: before an admin removed the other project).
 *
 * Legs (each red before the fix: the restore stored the OTHER project):
 *   A  apply_value of a component row adding OTHER → SCOPED refused
 *      relation.insert_refused / project_not_member, live key byte-identical,
 *      no history row; ADMIN served, OTHER lands.
 *   B  apply_value of a whole-record (section) row adding OTHER → the same.
 *   C  the UNDELETE of an image carrying OTHER → SCOPED refused, no row; ADMIN
 *      served.
 *   D  a KEPT OTHER is never judged: live {MY, OTHER}, row {OTHER} → SCOPED
 *      served.
 *   E  SELF-ESCALATION: the scoped user (level 2 on dd128 + dd170) applies an
 *      older dd170 row of their OWN user record granting OTHER → refused, their
 *      projects unchanged.
 *   F  the record DUPLICATION (owner ruling 2026-12-13, "same rule"): a source
 *      carrying OTHER → SCOPED's duplicate refused, no clone row; ADMIN's
 *      served with both; a source carrying MY only → SCOPED's served (control).
 *
 * Mutants (each red): the entry's added-locators call removed (A, B, C, F); the
 * applies-predicate answering false (A, B, C, F); `before` read as [] on a live
 * record (D); the duplication back on the parent-link rule only (F).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { duplicateSectionRecord } from '../../src/core/section/record/duplicate_record.ts';
import { getPermissions, type Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	restoreAbsentSectionRow,
	toolTimeMachineApplyValue,
} from '../../tools/tool_time_machine/server/tool_time_machine.ts';
import { exportFrontierIdentity } from '../helpers/export_frontier_identity.ts';

const identity = exportFrontierIdentity('tm_restore_added_locators', 939100);

const HOST = 'test3';
const FILTER = 'test101';
const SUPERUSER = -1;
const USERS = 'dd128';
/** component_filter_master — a user's projects (the projects ACL itself). */
const PROJECTS_GRANT = 'dd170';

let table = '';
let record = 0;
let absent = 0;
const created: number[] = [];

const my = () => identity.filterLocator(FILTER, identity.myProject);
const other = (id = 2) => ({ ...identity.filterLocator(FILTER, identity.otherProject), id });

/** The project ids the record's filter key holds, as stored. */
async function projectsOf(sectionId: number): Promise<number[]> {
	const row = await readMatrixRecord(table, HOST, sectionId);
	const relation = (row?.columns.relation ?? null) as Record<
		string,
		{ section_id: number | string }[]
	> | null;
	return (relation?.[FILTER] ?? []).map((item) => Number(item.section_id)).sort((a, b) => a - b);
}

async function setFilter(items: unknown[]): Promise<void> {
	await sql.unsafe(
		`UPDATE "${table}" SET relation = jsonb_set(COALESCE(relation, '{}'::jsonb), $3::text[], $4::text::jsonb)
		  WHERE section_tipo = $1 AND section_id = $2`,
		[HOST, record, [FILTER], encodeForJsonb(items)],
	);
}

async function historyCount(sectionId: number): Promise<number> {
	const rows = (await sql.unsafe(
		'SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
		[HOST, sectionId],
	)) as { n: number }[];
	return Number(rows[0]?.n);
}

/** A history row written as-is — the save door would refuse it today. */
async function staleRow(tipo: string, data: unknown): Promise<number> {
	const rows = (await sql.unsafe(
		`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
		 VALUES ($1, $2, $3, 'lg-nolan', now()::timestamp(0), $4, $5::text::jsonb) RETURNING id`,
		[record, HOST, tipo, SUPERUSER, encodeForJsonb(data)],
	)) as { id: number }[];
	return Number(rows[0]?.id);
}

/** The record's whole image as it stands, its filter key replaced. */
async function imageWith(items: unknown[]): Promise<Record<string, unknown>> {
	const row = await readMatrixRecord(table, HOST, record);
	const columns = { ...(row?.columns ?? {}) } as Record<string, unknown>;
	return { ...columns, relation: { ...((columns.relation ?? {}) as object), [FILTER]: items } };
}

function applyValue(who: Principal, tipo: string, matrixId: number) {
	return toolTimeMachineApplyValue({
		principal: who,
		userId: who.userId,
		options: {
			section_tipo: HOST,
			section_id: record,
			tipo,
			lang: 'lg-nolan',
			matrix_id: matrixId,
		},
		background: false,
	} as never);
}

async function refusal(run: Promise<unknown>): Promise<DedaloError> {
	try {
		await run;
	} catch (error) {
		expect(error).toBeInstanceOf(DedaloError);
		return error as DedaloError;
	}
	throw new Error('expected a refusal, but the call resolved');
}

function expectNotMember(error: DedaloError): void {
	expect(error.code).toBe('relation.insert_refused');
	expect(error.details).toMatchObject({ constraint: 'project_not_member' });
}

beforeAll(async () => {
	await assertTestDatabase('tm_restore_added_locators_native');
	await identity.install(
		[
			{ sectionTipo: HOST, tipo: HOST, level: 2 },
			{ sectionTipo: HOST, tipo: FILTER, level: 2 },
			{ sectionTipo: USERS, tipo: USERS, level: 2 },
			{ sectionTipo: USERS, tipo: PROJECTS_GRANT, level: 2 },
		],
		[
			{ sectionTipo: HOST, tipo: HOST, level: 2 },
			{ sectionTipo: HOST, tipo: FILTER, level: 2 },
		],
	);
	table = (await getMatrixTableFromTipo(HOST)) as string;
	record = await createSectionRecord(HOST, SUPERUSER);
	absent = await createSectionRecord(HOST, SUPERUSER);
	created.push(record, absent);
	await deleteMatrixRecord(table, HOST, absent);
}, 60_000);

afterAll(async () => {
	for (const id of created) await deleteMatrixRecord(table, HOST, id);
	await sql.unsafe(
		'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = ANY($2::int[])',
		[HOST, created],
	);
	await sql.unsafe(
		`DELETE FROM matrix_activity WHERE data->>'section_tipo' = $1 AND (data->>'section_id') = ANY($2::text[])`,
		[HOST, created.map(String)],
	);
	await identity.remove(true);
});

beforeEach(async () => {
	await setFilter([my()]);
	await sql.unsafe(
		'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = ANY($2::int[])',
		[HOST, created],
	);
	await deleteMatrixRecord(table, HOST, absent);
});

describe('RCY-073: the Time Machine restores ask the added-relation-locators rule', () => {
	test('precondition: the scoped user writes the filter, is a member of MY only', async () => {
		expect(await getPermissions(identity.scoped, HOST, HOST)).toBe(2);
		expect(await getPermissions(identity.scoped, HOST, FILTER)).toBe(2);
		expect(await projectsOf(record)).toEqual([identity.myProject]);
		expect(await readMatrixRecord(table, HOST, absent)).toBeNull();
	});

	test('A: a component restore adding OTHER is refused for the non-member, served for the admin', async () => {
		const row = await staleRow(FILTER, [my(), other()]);
		const before = await historyCount(record);
		expectNotMember(await refusal(applyValue(identity.scoped, FILTER, row)));
		expect(await projectsOf(record)).toEqual([identity.myProject]);
		expect(await historyCount(record)).toBe(before);
		const served = (await applyValue(identity.admin, FILTER, row)) as { ok: boolean };
		expect(served.ok).toBe(true);
		expect(await projectsOf(record)).toEqual([identity.myProject, identity.otherProject]);
	}, 60_000);

	test('B: a whole-record restore adding OTHER is refused for the non-member, served for the admin', async () => {
		const row = await staleRow(HOST, await imageWith([my(), other()]));
		expectNotMember(await refusal(applyValue(identity.scoped, HOST, row)));
		expect(await projectsOf(record)).toEqual([identity.myProject]);
		const served = (await applyValue(identity.admin, HOST, row)) as { ok: boolean };
		expect(served.ok).toBe(true);
		expect(await projectsOf(record)).toEqual([identity.myProject, identity.otherProject]);
	}, 60_000);

	test('C: the UNDELETE adds every project it carries — refused for the non-member', async () => {
		const image = { relation: { [FILTER]: [my(), other()] } };
		const undelete = (who: Principal) =>
			restoreAbsentSectionRow(image, 0, HOST, absent, false, who.userId, undefined, who);
		expectNotMember(await refusal(undelete(identity.scoped)));
		expect(await readMatrixRecord(table, HOST, absent)).toBeNull();
		expect(await undelete(identity.admin)).not.toBeNull();
		expect(await projectsOf(absent)).toEqual([identity.myProject, identity.otherProject]);
	}, 60_000);

	test('D: a KEPT project is never judged (the restore only drops MY)', async () => {
		await setFilter([my(), other()]);
		const row = await staleRow(FILTER, [other()]);
		const served = (await applyValue(identity.scoped, FILTER, row)) as { ok: boolean };
		expect(served.ok).toBe(true);
		expect(await projectsOf(record)).toEqual([identity.otherProject]);
	}, 60_000);

	test('F: a DUPLICATE carrying a project its author is not a member of is refused; the admin is served', async () => {
		const rowsOfHost = async () =>
			Number(
				(
					(await sql.unsafe(`SELECT count(*)::int AS n FROM "${table}" WHERE section_tipo = $1`, [
						HOST,
					])) as { n: number }[]
				)[0]?.n,
			);
		await setFilter([my(), other()]);
		const rows = await rowsOfHost();
		expectNotMember(await refusal(duplicateSectionRecord(HOST, record, identity.scoped.userId)));
		expect(await rowsOfHost()).toBe(rows);
		const adminClone = await duplicateSectionRecord(HOST, record, identity.admin.userId);
		created.push(adminClone);
		expect(await projectsOf(adminClone)).toEqual([identity.myProject, identity.otherProject]);
		// control: a source carrying only the author's own project duplicates
		await setFilter([my()]);
		const ownClone = await duplicateSectionRecord(HOST, record, identity.scoped.userId);
		created.push(ownClone);
		expect(await projectsOf(ownClone)).toEqual([identity.myProject]);
	}, 60_000);

	test('E: a user cannot re-grant THEMSELVES a project through an old dd170 row', async () => {
		const self = identity.scoped.userId;
		const usersTable = (await getMatrixTableFromTipo(USERS)) as string;
		const grantOf = async () => {
			const row = await readMatrixRecord(usersTable, USERS, self);
			const relation = (row?.columns.relation ?? {}) as Record<string, { section_id: unknown }[]>;
			return (relation[PROJECTS_GRANT] ?? []).map((item) => Number(item.section_id));
		};
		expect(await grantOf()).toEqual([identity.myProject]);
		const rows = (await sql.unsafe(
			`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
			 VALUES ($1, $2, $3, 'lg-nolan', now()::timestamp(0), $4, $5::text::jsonb) RETURNING id`,
			[
				self,
				USERS,
				PROJECTS_GRANT,
				SUPERUSER,
				encodeForJsonb([
					{
						id: 1,
						type: 'dd151',
						section_tipo: 'dd153',
						section_id: identity.myProject,
						from_component_tipo: PROJECTS_GRANT,
					},
					{
						id: 2,
						type: 'dd151',
						section_tipo: 'dd153',
						section_id: identity.otherProject,
						from_component_tipo: PROJECTS_GRANT,
					},
				]),
			],
		)) as { id: number }[];
		const error = await refusal(
			toolTimeMachineApplyValue({
				principal: identity.scoped,
				userId: self,
				options: {
					section_tipo: USERS,
					section_id: self,
					tipo: PROJECTS_GRANT,
					lang: 'lg-nolan',
					matrix_id: Number(rows[0]?.id),
				},
				background: false,
			} as never),
		);
		expectNotMember(error);
		expect(await grantOf()).toEqual([identity.myProject]);
	}, 60_000);
});
