/**
 * TIME MACHINE apply_value, SECTION branch — a whole-record restore asks the
 * write door for EVERY component it changes (cross-write:r3, review of
 * b095553e22..ffc2a8479b, S2 security-authz).
 *
 * THE DEFECT. The component branch asks the write door (authorizeRecordAccess:
 * the dd128-aware pair, the write scope) for the main and every slot it writes.
 * The SECTION branch (tipo = section_tipo, a whole-record TM row) returned
 * before that door: restoreSection → persistRecordColumns upserted every
 * snapshot column with only the declarative 'tipo' gate on the (section,
 * section) pair behind it. On dd128 that pair carries no component, so the
 * own-record DOWNGRADE never applied: a user-manager (level 2 on dd128 and on
 * dd1725) restored a whole-record row of their OWN account and wrote its old
 * profile (dd1725) back — the SEC-03 self-elevation the component door refuses.
 * And on any section, a field the caller may only READ was rewritten by a
 * whole-record restore.
 *
 * THE OUTCOMES PINNED (the snapshot's changed key the only variable):
 *   - dd128, the manager's OWN record, the snapshot changes dd1725 → refused
 *     perm.*, the live dd1725 unchanged (nothing written);
 *   - CONTROL: the same manager, the same record, the snapshot changes only
 *     dd452 (self-editable full name) → restored; dd1725 untouched;
 *   - test3, a READ-ONLY field (test17 at level 1) the snapshot changes →
 *     refused, the live value unchanged;
 *   - CONTROL: the identity that may write test17 → restored.
 * What is gated is what the restore CHANGES: an unchanged key (dd1725 in the
 * CONTROL) is never asked, and neither are the modified stamps (dd197 / dd201)
 * a real, older snapshot differs on — the restore writes its own there.
 *
 * SITUATION: the authorization-door fixture's identities (band 944000-944099)
 * and engine-built test3 records; every row, TM row and activity row swept, the
 * activity residue asserted zero. assertTestDatabase before the first write.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { getColumnNameByModel, getModelByTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	getPermissions,
	getRecordComponentPermission,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { assertActionPermission } from '../../src/core/tools/security.ts';
import type { RevertKey } from '../../tools/tool_time_machine/server/bulk_revert_plan.ts';
import { resolveKeyTarget } from '../../tools/tool_time_machine/server/bulk_revert_undo.ts';
import { tool } from '../../tools/tool_time_machine/server/index.ts';
import { countActivityRows, sweepActivityRows } from '../helpers/activity_rows.ts';
import {
	AUTHZ_CONTROL_USER_ID,
	AUTHZ_DD128_ADMIN_USER_ID,
	AUTHZ_FILTER,
	AUTHZ_OUT_OF_SCOPE_READ_COMPONENT_USER_ID,
	AUTHZ_OUT_OF_SCOPE_USER_ID,
	AUTHZ_PROJECT_P,
	AUTHZ_PROJECT_Q,
	AUTHZ_READ_COMPONENT_USER_ID,
	AUTHZ_SECTION,
	AUTHZ_TEXT_AREA,
	AUTHZ_USER_MANAGER_PROFILE_ID,
	AUTHZ_USER_MANAGER_USER_ID,
	authzProfileId,
	clearAuthzDoorCaches,
	createDoorRecord,
	installAuthzDoorFixture,
	removeAuthzDoorFixture,
} from '../helpers/authz_door_fixture.ts';
import { refusalOf } from '../helpers/refusal.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const USERS = 'dd128';
const PROFILE = 'dd1725';
const FULL_NAME = 'dd452';
const createdTest3: number[] = [];

/** Insert a whole-record TM row of `sectionTipo/sectionId` holding `columns`. */
async function wholeRecordRow(
	sectionTipo: string,
	sectionId: number,
	columns: Record<string, unknown>,
): Promise<number> {
	const rows = (await sql.unsafe(
		`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
		 VALUES ($1, $2, $2, 'lg-nolan', '2026-07-01 10:00:00', -1, $3::text::jsonb) RETURNING id`,
		[sectionId, sectionTipo, JSON.stringify(columns)],
	)) as { id: number }[];
	return Number(rows[0]?.id);
}

/** The live record's columns, deep-copied (a snapshot to edit). */
async function liveColumns(
	table: string,
	sectionTipo: string,
	sectionId: number,
): Promise<Record<string, Record<string, unknown> | null>> {
	const record = await readMatrixRecord(table, sectionTipo, sectionId);
	expect(record).not.toBeNull();
	return structuredClone(record?.columns ?? {}) as Record<string, Record<string, unknown> | null>;
}

async function liveKey(
	table: string,
	column: string,
	sectionTipo: string,
	sectionId: number,
	key: string,
): Promise<unknown> {
	const record = await readMatrixRecord(table, sectionTipo, sectionId);
	return (record?.columns as Record<string, Record<string, unknown> | null> | undefined)?.[
		column
	]?.[key];
}

/**
 * apply_value as a request runs it: the action's DECLARATIVE gate (dispatch.ts Gate 7)
 * and then its handler. The handler alone hid RDA-163 — the gate refused every
 * non-admin undelete before the handler could judge it.
 */
async function restoreAs(
	principal: Principal,
	sectionTipo: string,
	sectionId: number,
	tm: number,
	more: Record<string, unknown> = {},
) {
	const options = {
		section_tipo: sectionTipo,
		section_id: sectionId,
		tipo: sectionTipo,
		lang: 'lg-nolan',
		matrix_id: tm,
		...more,
	};
	const spec = tool.apiActions.apply_value;
	if (spec === undefined) throw new Error('tool_time_machine declares no apply_value');
	const gate = await assertActionPermission(spec, options, principal);
	if (!gate.ok) throw new DedaloError('perm.denied', { message: `gate: ${gate.msg}` });
	return spec.handler({ principal, userId: principal.userId, options, background: false });
}

const profileLocator = (profileId: number) => ({
	type: 'dd151',
	section_id: profileId,
	section_tipo: 'dd234',
	from_component_tipo: PROFILE,
});

beforeAll(async () => {
	await assertTestDatabase('tm_apply_value_section_write_door_native');
	await installAuthzDoorFixture();
}, 60_000);

afterAll(async () => {
	await sweepActivityRows(USERS, [AUTHZ_USER_MANAGER_USER_ID]);
	await sweepActivityRows(AUTHZ_SECTION, createdTest3);
	await removeAuthzDoorFixture();
	expect(await countActivityRows(USERS, [AUTHZ_USER_MANAGER_USER_ID])).toBe(0);
	expect(await countActivityRows(AUTHZ_SECTION, createdTest3)).toBe(0);
}, 60_000);

describe('apply_value SECTION branch: the write door for every changed component', () => {
	test('dd128 OWN record, the snapshot changes dd1725: refused perm.*, profile unchanged', async () => {
		const manager = await resolvePrincipal(AUTHZ_USER_MANAGER_USER_ID);
		// FLOOR: the manager holds the raw pair the declarative gate reads, and the
		// own-record rule is what downgrades it — the refusal below is that rule.
		expect(manager.isGlobalAdmin).toBe(false);
		expect(await getRecordComponentPermission(manager, USERS, PROFILE, 1)).toBe(2);
		expect(
			await getRecordComponentPermission(manager, USERS, PROFILE, AUTHZ_USER_MANAGER_USER_ID),
		).toBe(1);
		const before = await liveKey(
			'matrix_users',
			'relation',
			USERS,
			AUTHZ_USER_MANAGER_USER_ID,
			PROFILE,
		);
		const snapshot = await liveColumns('matrix_users', USERS, AUTHZ_USER_MANAGER_USER_ID);
		const other = authzProfileId(AUTHZ_CONTROL_USER_ID);
		(snapshot.relation as Record<string, unknown>)[PROFILE] = [{ id: 1, ...profileLocator(other) }];
		const tm = await wholeRecordRow(USERS, AUTHZ_USER_MANAGER_USER_ID, snapshot);

		const refusal = await refusalOf(restoreAs(manager, USERS, AUTHZ_USER_MANAGER_USER_ID, tm));
		expect(refusal.code.startsWith('perm.')).toBe(true);
		clearAuthzDoorCaches();
		const after = await liveKey(
			'matrix_users',
			'relation',
			USERS,
			AUTHZ_USER_MANAGER_USER_ID,
			PROFILE,
		);
		expect(after).toEqual(before);
		expect(Number((after as { section_id: unknown }[])[0]?.section_id)).toBe(
			AUTHZ_USER_MANAGER_PROFILE_ID,
		);
	}, 60_000);

	test('CONTROL — dd128 OWN record, the snapshot changes only the self-editable name: restored', async () => {
		const manager = await resolvePrincipal(AUTHZ_USER_MANAGER_USER_ID);
		const nameColumn = getColumnNameByModel((await getModelByTipo(FULL_NAME)) ?? '');
		expect(nameColumn).not.toBeNull();
		const before = await liveKey(
			'matrix_users',
			'relation',
			USERS,
			AUTHZ_USER_MANAGER_USER_ID,
			PROFILE,
		);
		const snapshot = await liveColumns('matrix_users', USERS, AUTHZ_USER_MANAGER_USER_ID);
		const name = [{ id: 1, lang: 'lg-nolan', value: 'zz restored name' }];
		snapshot[nameColumn as string] = {
			...(snapshot[nameColumn as string] ?? {}),
			[FULL_NAME]: name,
		};
		const tm = await wholeRecordRow(USERS, AUTHZ_USER_MANAGER_USER_ID, snapshot);

		const response = await restoreAs(manager, USERS, AUTHZ_USER_MANAGER_USER_ID, tm);
		expect(response.ok).toBe(true);
		clearAuthzDoorCaches();
		expect(
			await liveKey(
				'matrix_users',
				nameColumn as string,
				USERS,
				AUTHZ_USER_MANAGER_USER_ID,
				FULL_NAME,
			),
		).toEqual(name);
		expect(
			await liveKey('matrix_users', 'relation', USERS, AUTHZ_USER_MANAGER_USER_ID, PROFILE),
		).toEqual(before);
	}, 60_000);

	for (const leg of [
		{
			label: 'a READ-ONLY field the snapshot changes: refused, unchanged',
			userId: AUTHZ_READ_COMPONENT_USER_ID,
			served: false,
		},
		{
			label: 'CONTROL — the field is writable: restored',
			userId: AUTHZ_CONTROL_USER_ID,
			served: true,
		},
	]) {
		test(`test3 — ${leg.label}`, async () => {
			const principal = await resolvePrincipal(leg.userId);
			const column = getColumnNameByModel((await getModelByTipo(AUTHZ_TEXT_AREA)) ?? '');
			expect(column).not.toBeNull();
			const now = [{ id: 1, lang: 'lg-eng', value: '<p>now</p>' }];
			const then = [{ id: 1, lang: 'lg-eng', value: '<p>then</p>' }];
			const id = await createDoorRecord(AUTHZ_SECTION, AUTHZ_PROJECT_P, [
				{ tipo: AUTHZ_TEXT_AREA, lang: 'lg-eng', value: now },
			]);
			createdTest3.push(id);
			const table = 'matrix_test';
			// FLOOR: the field holds `now`, and the identity's level on it is the variable.
			expect(await liveKey(table, column as string, AUTHZ_SECTION, id, AUTHZ_TEXT_AREA)).toEqual(
				now,
			);
			expect(
				await getRecordComponentPermission(principal, AUTHZ_SECTION, AUTHZ_TEXT_AREA, id),
			).toBe(leg.served ? 2 : 1);
			const snapshot = await liveColumns(table, AUTHZ_SECTION, id);
			snapshot[column as string] = {
				...(snapshot[column as string] ?? {}),
				[AUTHZ_TEXT_AREA]: then,
			};
			// A real snapshot is OLDER than the record: its modified stamps (dd197 /
			// dd201) differ from the live ones. The restore writes its OWN stamps
			// there — never the caller's to authorize (the identities hold no grant
			// on them), so they must not be asked.
			snapshot.date = {
				...(snapshot.date ?? {}),
				dd201: [
					{
						id: 1,
						lang: 'lg-nolan',
						start: { day: 1, hour: 10, year: 2026, month: 7, minute: 0, second: 0 },
					},
				],
			};
			snapshot.relation = {
				...(snapshot.relation ?? {}),
				dd197: [
					{
						id: 1,
						type: 'dd151',
						section_id: AUTHZ_CONTROL_USER_ID,
						section_tipo: USERS,
						from_component_tipo: 'dd197',
					},
				],
			};
			const tm = await wholeRecordRow(AUTHZ_SECTION, id, snapshot);

			if (leg.served) {
				expect((await restoreAs(principal, AUTHZ_SECTION, id, tm)).ok).toBe(true);
				expect(await liveKey(table, column as string, AUTHZ_SECTION, id, AUTHZ_TEXT_AREA)).toEqual(
					then,
				);
			} else {
				const refusal = await refusalOf(restoreAs(principal, AUTHZ_SECTION, id, tm));
				expect(refusal.code.startsWith('perm.')).toBe(true);
				expect(await liveKey(table, column as string, AUTHZ_SECTION, id, AUTHZ_TEXT_AREA)).toEqual(
					now,
				);
			}
		}, 60_000);
	}
});

/**
 * RCZ-159 — A NON-ADMIN RECOVERS A DELETED RECORD THROUGH apply_value. The
 * per-record scope was asked BEFORE the restore, by a search over LIVE rows: a
 * deleted record has none, so every non-admin recover answered
 * perm.out_of_scope while the guide says write permission is enough. It is now
 * judged ON THE RESTORED ROW, in the restore's transaction (the bulk revert's
 * undelete law): an editor of the record's project recovers it; an editor of
 * another project is refused and the row rolls back (still deleted).
 *
 * RCZ-151 — the section branch reports what the file half could not put back:
 * a whole-record image whose media column names a non-media key makes the
 * mover report an error; the restore lands, answering ok:true WITH the
 * `tool.media_not_restored` notice (it answered ok:true with nothing).
 *
 * Records here are this block's own (engine-created in PROJECT_P, deleted
 * through the engine's delete), swept with their TM and activity rows.
 */
describe('apply_value SECTION branch: an undelete is judged on the restored row (RCZ-159, RCZ-151)', () => {
	const own: number[] = [];

	/** A test3 record born in PROJECT_P (the CONTROL's project; OUT_OF_SCOPE's is Q). */
	async function projectRecord(): Promise<number> {
		await assertTestDatabase('tm_apply_value_section_write_door_native RCZ-159');
		const id = await createSectionRecord(AUTHZ_SECTION, -1);
		own.push(id);
		// test3 is excluded from the filter birth default: the membership is SAVED.
		await setProject(id, AUTHZ_PROJECT_P);
		return id;
	}

	/** The record's one project becomes `project`. */
	async function setProject(id: number, project: number): Promise<void> {
		const saved = await saveComponentData({
			componentTipo: AUTHZ_FILTER,
			sectionTipo: AUTHZ_SECTION,
			sectionId: id,
			lang: 'lg-nolan',
			changedData: [
				{
					action: 'set_data',
					key: null,
					value: [
						{
							type: 'dd675',
							section_tipo: 'dd153',
							section_id: project,
							from_component_tipo: AUTHZ_FILTER,
						},
					],
				} as never,
			],
			userId: -1,
		});
		expect(saved.ok).toBe(true);
	}

	/** The record's delete snapshot (its newest whole-record TM row). */
	async function deleteSnapshot(id: number): Promise<number> {
		const rows = (await sql.unsafe(
			`SELECT max(id) AS id FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2 AND tipo = $1`,
			[AUTHZ_SECTION, id],
		)) as { id: number | string | null }[];
		return Number(rows[0]?.id);
	}

	const isLive = async (id: number) =>
		(await readMatrixRecord('matrix_test', AUTHZ_SECTION, id)) !== null;

	afterAll(async () => {
		await sweepActivityRows(AUTHZ_SECTION, own);
		for (const id of own) await cleanScratchRecord(AUTHZ_SECTION, id);
	});

	test('an editor of ANOTHER project is refused, and the record stays deleted', async () => {
		const id = await projectRecord();
		expect((await deleteSectionRecord(AUTHZ_SECTION, id, -1)).removed).toBe(true);
		const tm = await deleteSnapshot(id);
		const outsider = await resolvePrincipal(AUTHZ_OUT_OF_SCOPE_USER_ID);
		const refusal = await refusalOf(restoreAs(outsider, AUTHZ_SECTION, id, tm));
		expect(refusal.code).toBe('perm.out_of_scope');
		expect(await isLive(id)).toBe(false);
	}, 60_000);

	test("an editor of the record's project recovers it", async () => {
		const id = await projectRecord();
		expect((await deleteSectionRecord(AUTHZ_SECTION, id, -1)).removed).toBe(true);
		const tm = await deleteSnapshot(id);
		const editor = await resolvePrincipal(AUTHZ_CONTROL_USER_ID);
		const answer = await restoreAs(editor, AUTHZ_SECTION, id, tm);
		expect(answer.ok).toBe(true);
		expect(await isLive(id)).toBe(true);
	}, 60_000);

	test('RDA-603: a record deleted in another project is not brought back through an older row of the former one', async () => {
		const id = await projectRecord();
		const editorOfP = await resolvePrincipal(AUTHZ_CONTROL_USER_ID);
		expect((await deleteSectionRecord(AUTHZ_SECTION, id, -1)).removed).toBe(true);
		const inP = await deleteSnapshot(id);
		expect((await restoreAs(editorOfP, AUTHZ_SECTION, id, inP)).ok).toBe(true);
		// CONTROL: deleted again while still in P, the older row stays a valid source for P.
		expect((await deleteSectionRecord(AUTHZ_SECTION, id, -1)).removed).toBe(true);
		expect(await deleteSnapshot(id)).toBeGreaterThan(inP);
		expect((await restoreAs(editorOfP, AUTHZ_SECTION, id, inP)).ok).toBe(true);
		// The record moves to Q and is deleted there.
		await setProject(id, AUTHZ_PROJECT_Q);
		expect((await deleteSectionRecord(AUTHZ_SECTION, id, -1)).removed).toBe(true);
		const rowsBefore = await deleteSnapshot(id);
		const refusal = await refusalOf(restoreAs(editorOfP, AUTHZ_SECTION, id, inP));
		expect(refusal.code).toBe('perm.out_of_scope');
		expect(await isLive(id)).toBe(false);
		expect(await deleteSnapshot(id)).toBe(rowsBefore);
		// Q's editor may see the record, but not the P image; an administrator restores either.
		const editorOfQ = await resolvePrincipal(AUTHZ_OUT_OF_SCOPE_USER_ID);
		expect((await refusalOf(restoreAs(editorOfQ, AUTHZ_SECTION, id, inP))).code).toBe(
			'perm.out_of_scope',
		);
		const admin = await resolvePrincipal(AUTHZ_DD128_ADMIN_USER_ID);
		expect((await restoreAs(admin, AUTHZ_SECTION, id, inP)).ok).toBe(true);
		expect(await isLive(id)).toBe(true);
	}, 60_000);

	test('a PUBLISHED record is recovered by its editor and by an administrator: the section-info stamps are asked of nobody (RDA-057)', async () => {
		for (const userId of [AUTHZ_CONTROL_USER_ID, AUTHZ_DD128_ADMIN_USER_ID]) {
			const id = await projectRecord();
			const image = await liveColumns('matrix_test', AUTHZ_SECTION, id);
			const date = [{ id: 1, start: { year: 2019, month: 5, day: 4 } }];
			const user = (tipo: string) => [
				{ id: 1, type: 'dd151', section_tipo: USERS, section_id: 1, from_component_tipo: tipo },
			];
			image.date = { ...(image.date ?? {}), dd271: date, dd1223: date };
			image.relation = {
				...(image.relation ?? {}),
				dd1224: user('dd1224'),
				dd1225: user('dd1225'),
			};
			const published = await wholeRecordRow(AUTHZ_SECTION, id, image);
			expect((await deleteSectionRecord(AUTHZ_SECTION, id, -1)).removed).toBe(true);
			const principal = await resolvePrincipal(userId);
			expect((await restoreAs(principal, AUTHZ_SECTION, id, published)).ok).toBe(true);
			// The stamps came back with the record.
			expect(await liveKey('matrix_test', 'date', AUTHZ_SECTION, id, 'dd271')).toEqual(date);
			expect(await liveKey('matrix_test', 'relation', AUTHZ_SECTION, id, 'dd1225')).toEqual(
				user('dd1225'),
			);
		}
	}, 60_000);

	test('a PUBLISHED record is restored over its live row by its editor: the stamps are asked of nobody (RDA-057)', async () => {
		const id = await projectRecord();
		const image = await liveColumns('matrix_test', AUTHZ_SECTION, id);
		const date = [{ id: 1, start: { year: 2019, month: 5, day: 4 } }];
		image.date = { ...(image.date ?? {}), dd271: date, dd1223: date };
		const published = await wholeRecordRow(AUTHZ_SECTION, id, image);
		const editor = await resolvePrincipal(AUTHZ_CONTROL_USER_ID);
		expect((await restoreAs(editor, AUTHZ_SECTION, id, published)).ok).toBe(true);
		expect(await liveKey('matrix_test', 'date', AUTHZ_SECTION, id, 'dd271')).toEqual(date);
	}, 60_000);

	test('a restore over a live record first keeps the replaced state in the history: a value no row held can be put back (RDA-1708)', async () => {
		const editor = await resolvePrincipal(AUTHZ_CONTROL_USER_ID);
		const column = getColumnNameByModel((await getModelByTipo(AUTHZ_TEXT_AREA)) ?? '') ?? '';
		const imported = [{ id: 1, lang: 'lg-eng', value: '<p>only here</p>' }];
		const older = [{ id: 1, lang: 'lg-eng', value: '<p>older</p>' }];
		const id = await createDoorRecord(AUTHZ_SECTION, AUTHZ_PROJECT_P, [
			{ tipo: AUTHZ_TEXT_AREA, lang: 'lg-eng', value: imported },
		]);
		createdTest3.push(id);
		const image = await liveColumns('matrix_test', AUTHZ_SECTION, id);
		image[column] = { ...(image[column] ?? {}), [AUTHZ_TEXT_AREA]: older };
		// The value reached the record outside the save path: no history row holds it.
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2::int',
			[AUTHZ_SECTION, id],
		);
		const target = await wholeRecordRow(AUTHZ_SECTION, id, image);

		expect((await restoreAs(editor, AUTHZ_SECTION, id, target)).ok).toBe(true);

		const rows = (await sql.unsafe(
			`SELECT id, user_id, data->$3 AS bag FROM matrix_time_machine
			 WHERE section_tipo = $1 AND section_id = $2::int AND id > $4::int ORDER BY id`,
			[AUTHZ_SECTION, id, column, target],
		)) as { id: number; user_id: number; bag: Record<string, unknown> }[];
		// Two rows, in order: what the restore replaced, then the record it wrote.
		expect(rows.map((row) => row.bag[AUTHZ_TEXT_AREA])).toEqual([imported, older]);
		expect(rows.map((row) => Number(row.user_id))).toEqual([editor.userId, editor.userId]);
		expect(
			(await restoreAs(editor, AUTHZ_SECTION, id, Number(rows[0]?.id))).ok,
			'the replaced state is itself restorable',
		).toBe(true);
		expect(await liveKey('matrix_test', column, AUTHZ_SECTION, id, AUTHZ_TEXT_AREA)).toEqual(
			imported,
		);
	}, 60_000);

	test('a deleted record and a row that is not its own: whoever may not see it is not told it is gone (RDA-163)', async () => {
		const id = await projectRecord();
		const other = await projectRecord();
		expect((await deleteSectionRecord(AUTHZ_SECTION, id, -1)).removed).toBe(true);
		const foreign = await wholeRecordRow(AUTHZ_SECTION, other, {});
		const outsider = await resolvePrincipal(AUTHZ_OUT_OF_SCOPE_USER_ID);
		for (const tm of [foreign, 2_147_483_000]) {
			const refusal = await refusalOf(restoreAs(outsider, AUTHZ_SECTION, id, tm));
			expect(refusal.code).toBe('perm.out_of_scope');
		}
		// A LIVE record keeps the whole gate: out of scope is refused before the handler.
		const refusal = await refusalOf(restoreAs(outsider, AUTHZ_SECTION, other, foreign));
		expect(refusal.message).toContain('gate: record is out of the user scope');
	}, 60_000);

	test('RDA-715: a dry run of a whole record is refused before its row is read: the answer never tells whose row it is', async () => {
		const id = await projectRecord();
		const other = await projectRecord();
		expect((await deleteSectionRecord(AUTHZ_SECTION, id, -1)).removed).toBe(true);
		const outsider = await resolvePrincipal(AUTHZ_OUT_OF_SCOPE_USER_ID);
		const answers: unknown[] = [];
		for (const tm of [
			await deleteSnapshot(id), // its own
			await wholeRecordRow(AUTHZ_SECTION, other, {}), // another record's
			2_147_483_000, // nobody's
		]) {
			const { code, message } = await refusalOf(
				restoreAs(outsider, AUTHZ_SECTION, id, tm, { dry_run: true }),
			);
			answers.push({ code, message });
		}
		expect(answers[0]).toMatchObject({ code: 'request.invalid_options' });
		expect(answers).toEqual([answers[0], answers[0], answers[0]]);
		expect(await isLive(id)).toBe(false);
	}, 60_000);

	test('RDA-761: a component that stores no value is not restored, tried or offered', async () => {
		const id = await projectRecord();
		const admin = await resolvePrincipal(-1);
		const before = await liveColumns('matrix_test', AUTHZ_SECTION, id);
		// test25 index, test201 children: their old locators would count as this record's links
		for (const tipo of ['test25', 'test201']) {
			const model = String(await getModelByTipo(tipo));
			const rows = (await sql.unsafe(
				`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
				 VALUES ($1, $2, $3, 'lg-nolan', now(), -1, $4::text::jsonb) RETURNING id`,
				[
					id,
					AUTHZ_SECTION,
					tipo,
					JSON.stringify([
						{ type: 'dd96', section_tipo: AUTHZ_SECTION, section_id: 1, from_component_tipo: tipo },
					]),
				],
			)) as { id: number }[];
			for (const more of [{ tipo }, { tipo, dry_run: true }]) {
				const refusal = await refusalOf(
					restoreAs(admin, AUTHZ_SECTION, id, Number(rows[0]?.id), more),
				);
				expect({ tipo, more, code: refusal.code }).toEqual({
					tipo,
					more,
					code: 'request.invalid_model',
				});
			}
			const key = { sectionTipo: AUTHZ_SECTION, sectionId: id, tipo, model } as RevertKey;
			await expect(resolveKeyTarget(key)).rejects.toMatchObject({ reason: 'no_column' });
			expect(tool.isAvailable?.({ callerModel: model } as never)).toBe(false);
		}
		expect((await liveColumns('matrix_test', AUTHZ_SECTION, id)).relation).toEqual(
			before.relation ?? null,
		);
		expect(tool.isAvailable?.({ callerModel: 'component_input_text' } as never)).toBe(true);
	}, 60_000);

	test('an undelete asks the COMPONENT door for every key its image writes: a read-only field refuses it (RCZ-159 review)', async () => {
		const id = await projectRecord();
		const column = getColumnNameByModel((await getModelByTipo(AUTHZ_TEXT_AREA)) ?? '') as string;
		const reader = await resolvePrincipal(AUTHZ_READ_COMPONENT_USER_ID);
		// FLOOR: the identity may write the section and is in the record's
		// project, but holds only READ on the field the image carries.
		expect(await getRecordComponentPermission(reader, AUTHZ_SECTION, AUTHZ_TEXT_AREA, id)).toBe(1);
		// An OLDER whole-record image writing that field (any whole-record row of
		// the record is a valid undelete source, not only its delete snapshot).
		const image = await liveColumns('matrix_test', AUTHZ_SECTION, id);
		image[column] = {
			...(image[column] ?? {}),
			[AUTHZ_TEXT_AREA]: [{ id: 1, lang: 'lg-eng', value: '<p>forged</p>' }],
		};
		const older = await wholeRecordRow(AUTHZ_SECTION, id, image);
		expect((await deleteSectionRecord(AUTHZ_SECTION, id, -1)).removed).toBe(true);
		const refusal = await refusalOf(restoreAs(reader, AUTHZ_SECTION, id, older));
		expect(refusal.code.startsWith('perm.')).toBe(true);
		expect(await isLive(id)).toBe(false);
		// CONTROL: the identity that may write the field recovers from the same row.
		const editor = await resolvePrincipal(AUTHZ_CONTROL_USER_ID);
		expect((await restoreAs(editor, AUTHZ_SECTION, id, older)).ok).toBe(true);
		expect(await liveKey('matrix_test', column, AUTHZ_SECTION, id, AUTHZ_TEXT_AREA)).toEqual([
			{ id: 1, lang: 'lg-eng', value: '<p>forged</p>' },
		]);
	}, 60_000);

	test('scope is judged BEFORE the component door (SEC-16): out of scope AND read-only on the field → perm.out_of_scope', async () => {
		const id = await projectRecord();
		const column = getColumnNameByModel((await getModelByTipo(AUTHZ_TEXT_AREA)) ?? '') as string;
		const image = await liveColumns('matrix_test', AUTHZ_SECTION, id);
		image[column] = {
			...(image[column] ?? {}),
			[AUTHZ_TEXT_AREA]: [{ id: 1, lang: 'lg-eng', value: '<p>forged</p>' }],
		};
		const older = await wholeRecordRow(AUTHZ_SECTION, id, image);
		expect((await deleteSectionRecord(AUTHZ_SECTION, id, -1)).removed).toBe(true);
		// The component door's OWN answer on this image (in scope, field READ):
		// the code the outsider would get if the door ran first.
		const reader = await resolvePrincipal(AUTHZ_READ_COMPONENT_USER_ID);
		const componentRefusal = await refusalOf(restoreAs(reader, AUTHZ_SECTION, id, older));
		expect(componentRefusal.code.startsWith('perm.')).toBe(true);
		expect(componentRefusal.code).not.toBe('perm.out_of_scope');
		// FLOOR: the persona fails BOTH halves — another project, and only READ on
		// EVERY field the image writes (its section grant is WRITE), so the
		// component door refuses on the pair of whichever key it asks first.
		const outsider = await resolvePrincipal(AUTHZ_OUT_OF_SCOPE_READ_COMPONENT_USER_ID);
		expect(await getPermissions(outsider, AUTHZ_SECTION, AUTHZ_SECTION)).toBe(2);
		expect(await getPermissions(outsider, AUTHZ_SECTION, AUTHZ_TEXT_AREA)).toBe(1);
		expect(await getPermissions(outsider, AUTHZ_SECTION, AUTHZ_FILTER)).toBe(1);
		const refusal = await refusalOf(restoreAs(outsider, AUTHZ_SECTION, id, older));
		expect(refusal.code).toBe('perm.out_of_scope');
		expect(await isLive(id)).toBe(false);
	}, 60_000);

	test('media the file half cannot put back: restored, with the tool.media_not_restored notice', async () => {
		const id = await projectRecord();
		const editor = await resolvePrincipal(AUTHZ_CONTROL_USER_ID);
		const snapshot = await liveColumns('matrix_test', AUTHZ_SECTION, id);
		// A non-media key in the media column: the mover reports it (never touches files).
		snapshot.media = { [AUTHZ_FILTER]: [] };
		const tm = await wholeRecordRow(AUTHZ_SECTION, id, snapshot);
		const answer = (await restoreAs(editor, AUTHZ_SECTION, id, tm)) as {
			ok: boolean;
			notices?: { code: string }[];
		};
		expect(answer.ok).toBe(true);
		expect((answer.notices ?? []).map((notice) => notice.code)).toEqual([
			'tool.media_not_restored',
		]);
		// The CONTROL: a clean restore says nothing.
		const clean = await liveColumns('matrix_test', AUTHZ_SECTION, id);
		clean.media = null;
		const cleanAnswer = (await restoreAs(
			editor,
			AUTHZ_SECTION,
			id,
			await wholeRecordRow(AUTHZ_SECTION, id, clean),
		)) as { ok: boolean; notices?: unknown[] };
		expect(cleanAnswer.ok).toBe(true);
		expect(cleanAnswer.notices).toBeUndefined();
	}, 60_000);
});
