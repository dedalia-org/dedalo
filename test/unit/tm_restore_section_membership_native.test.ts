/**
 * THE TIME MACHINE'S KEY RESTORES ASK THE SECTION-MEMBERSHIP LAW (RCD-50 TM
 * twin, WC-2026-11-28-save-section-membership addendum).
 *
 * THE DEFECT. apply_value (component restore) and the bulk revert's key units
 * (writeRevertedKey, writeComposedUnit) write a history row's tipo through
 * `persistRestoredKeys`, not saveComponentData, so `assertSectionStoresTipo`
 * never ran on them: a history row of a component the record's section does
 * not store (a legacy foreign key) was written back — a new value of an
 * invisible key, and a fresh TM row for it.
 *
 * THE RULE (restore_common.ts assertRestoredKeysStored): a restore that WRITES a
 * value under a key its record's section does not store is refused
 * `request.invalid_data`, nothing written; a restore that REMOVES such a key
 * (value null — the absent image) is served: putting back absence writes no
 * data of nothing. Whole-record images (section restore, undelete, the wiped
 * record) are the record's own image and are not judged per key.
 *
 * ASSERTED — outcomes:
 *   T1 apply_value of a FOREIGN row on a test3 record carrying the legacy key →
 *      refused, row byte-unchanged, no new TM row;            (red before)
 *   T2 control: apply_value of a MEMBER (test52) row is served;
 *   T3 bulk revert of a run that wrote the foreign key OLD → NEW → its unit
 *      `failed` request.invalid_data, key still NEW;          (red before)
 *   T4 control: bulk revert of a run whose BEFORE was absent removes the
 *      foreign key (counter 1);
 *   T5 the COMPOSED unit writing a value under the foreign key → refused,
 *      nothing written; removing it → served;                 (red before)
 *   T6 wiring census: every key restore write of the module is judged;
 *   T7 an alias door: a key reached through a member alias is restored;
 *   T8 a SHRINK (a lane removed, every kept item as live) is served — the bulk
 *      revert of a run that ADDED a lane to a foreign key whose other lane
 *      predates it; a changed or duplicated kept item is refused;   (red before)
 *   T9 a MALFORMED member alias (a retired v5 key) does not turn the foreign
 *      refusal into its ontology error.                              (red before)
 *   T10 a DATAFRAME SLOT restore (applyDataframeRestore, the one slot writer of
 *      apply_value AND the legacy bulk path) writing frames under a slot the
 *      record's section does not store → refused, slot not written; removing
 *      such a slot is served (RCX-299).                             (red before)
 *
 * Situation: scratch zztmm section + one translatable component (FOREIGN to
 * test3), test3 records minted at runtime; all swept in afterAll.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	deleteDdOntologyNode,
	deleteTldNodes,
	upsertDdOntologyNode,
} from '../../src/core/db/dd_ontology.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import {
	deleteMatrixRecord,
	insertMatrixRecordWithCounter,
	updateMatrixRecord,
} from '../../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
} from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { isSectionStoredTipo } from '../../src/core/section/record/stored_members.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { toolTimeMachineBulkRevert } from '../../tools/tool_time_machine/server/bulk_revert.ts';
import { writeComposedUnit } from '../../tools/tool_time_machine/server/bulk_revert_undo.ts';
import { applyDataframeRestore } from '../../tools/tool_time_machine/server/dataframe_restore.ts';
import { toolTimeMachineApplyValue } from '../../tools/tool_time_machine/server/tool_time_machine.ts';
import { refusalOf } from '../helpers/refusal.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const SECTION = 'test3';
const MEMBER = 'test52'; // component_input_text of test3, translatable
const MODEL = 'component_input_text';
const TLD = 'zztmm';
const FOREIGN_SECTION = `${TLD}1`;
const FOREIGN = `${TLD}2`; // translatable component_input_text of FOREIGN_SECTION
const FOREIGN_SLOT = `${TLD}3`; // component_dataframe of FOREIGN_SECTION (RCX-299)
const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

const item = (value: string) => [{ id: 1, lang: 'lg-eng', value }];

let table = 'matrix_test';
let bulkTable = '';
const minted: number[] = [];
const runs: number[] = [];

beforeAll(async () => {
	await assertTestDatabase('tm_restore_section_membership_native');
	table = (await getMatrixTableFromTipo(SECTION)) ?? 'matrix_test';
	bulkTable = (await getMatrixTableFromTipo('dd800')) as string;
	await deleteTldNodes(TLD);
	await upsertDdOntologyNode({
		tipo: FOREIGN_SECTION,
		parent: `${TLD}999999`,
		model: 'section',
		tld: TLD,
		term: { 'lg-spa': 'scratch tm membership section' },
		is_model: false,
		is_translatable: false,
		is_main: false,
	});
	await upsertDdOntologyNode({
		tipo: FOREIGN,
		parent: FOREIGN_SECTION,
		model: MODEL,
		tld: TLD,
		term: { 'lg-spa': 'scratch tm membership text' },
		is_model: false,
		is_translatable: true,
		is_main: false,
	});
	await upsertDdOntologyNode({
		tipo: FOREIGN_SLOT,
		parent: FOREIGN_SECTION,
		model: 'component_dataframe',
		tld: TLD,
		term: { 'lg-spa': 'scratch tm membership dataframe slot' },
		is_model: false,
		is_translatable: false,
		is_main: false,
	});
	await clearOntologyDerivedCaches();
	// The situation stated: FOREIGN is no key of test3, MEMBER is.
	expect(await isSectionStoredTipo(SECTION, FOREIGN)).toBe(false);
	expect(await isSectionStoredTipo(SECTION, MEMBER)).toBe(true);
	expect(await isSectionStoredTipo(SECTION, FOREIGN_SLOT)).toBe(false);
}, 30000);

afterAll(async () => {
	await assertTestDatabase('tm_restore_section_membership_native');
	await deleteTldNodes(TLD);
	await clearOntologyDerivedCaches();
	for (const id of minted) {
		await deleteMatrixRecord(table, SECTION, id);
		await sql`DELETE FROM matrix_time_machine WHERE section_tipo = ${SECTION} AND section_id = ${id}`;
		await sql`
			DELETE FROM matrix_activity WHERE section_tipo = 'dd542'
			  AND misc->'dd551'->0->'value'->>'section_tipo' = ${SECTION}
			  AND misc->'dd551'->0->'value'->>'section_id' = ${String(id)}
		`;
	}
	for (const id of runs) {
		await sql.unsafe(
			`DELETE FROM "${bulkTable}" WHERE section_tipo = 'dd800' AND section_id = $1`,
			[id],
		);
		await sql`DELETE FROM matrix_time_machine WHERE section_tipo = 'dd800' AND section_id = ${id}`;
	}
});

/** A test3 record whose string column holds `keys` (a legacy foreign key when foreign). */
async function mint(keys: Record<string, unknown>): Promise<number> {
	const id = await insertMatrixRecordWithCounter(table, SECTION, {});
	minted.push(id);
	if (Object.keys(keys).length > 0) {
		expect(await updateMatrixRecord(table, SECTION, id, { string: keys })).toBe('updated');
	}
	return id;
}

async function rowText(id: number): Promise<string> {
	const rows = (await sql.unsafe(
		`SELECT row_to_json(t)::text AS j FROM ${table} t WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, id],
	)) as { j: string }[];
	return rows[0]?.j ?? '';
}

async function stringKey(id: number, tipo: string): Promise<unknown> {
	const rows = (await sql.unsafe(
		`SELECT string->$3 AS v FROM ${table} WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, id, tipo],
	)) as { v: unknown }[];
	return rows[0]?.v ?? null;
}

async function tmRowCount(id: number): Promise<number> {
	const rows = (await sql`
		SELECT count(*)::int AS n FROM matrix_time_machine
		 WHERE section_tipo = ${SECTION} AND section_id = ${id}
	`) as { n: number }[];
	return rows[0]?.n ?? 0;
}

/** A history row of `tipo` on record `id`, written as-is (legacy history). */
async function historyRow(id: number, tipo: string, value: unknown): Promise<number> {
	const rows = (await sql.unsafe(
		`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
		 VALUES ($1, $2, $3, 'lg-eng', now()::timestamp(0), -1, $4::text::jsonb) RETURNING id`,
		[id, SECTION, tipo, encodeForJsonb(value)],
	)) as { id: number }[];
	return Number(rows[0]?.id);
}

function applyValue(id: number, tipo: string, matrixId: number) {
	return toolTimeMachineApplyValue({
		principal: SUPERUSER,
		userId: SUPERUSER.userId,
		options: { section_tipo: SECTION, section_id: id, tipo, lang: 'lg-eng', matrix_id: matrixId },
		background: false,
	} as never);
}

/**
 * A LEGACY RUN that wrote the foreign key → `next`: the run's pairs are made by
 * a real save of the member, then re-keyed onto the foreign tipo (the save door
 * refuses the foreign write itself today — such a run can only BE history).
 */
async function legacyForeignRun(id: number, next: string): Promise<number> {
	const run = await createSectionRecord('dd800', SUPERUSER.userId);
	runs.push(run);
	const saved = await saveComponentData({
		componentTipo: MEMBER,
		sectionTipo: SECTION,
		sectionId: id,
		lang: 'lg-eng',
		userId: SUPERUSER.userId,
		principal: SUPERUSER,
		bulkProcessId: run,
		changedData: [{ action: 'set_data', value: item(next) }] as never,
	});
	expect(saved.ok).toBe(true);
	const moved = (await sql.unsafe(
		`UPDATE matrix_time_machine SET tipo = $2 WHERE bulk_process_id = $1 AND tipo = $3 RETURNING id`,
		[run, FOREIGN, MEMBER],
	)) as unknown[];
	expect(moved.length).toBeGreaterThan(0);
	await sql.unsafe(
		`UPDATE ${table} SET string = (string - $3::text) || jsonb_build_object($4::text, string->$3)
		  WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, id, MEMBER, FOREIGN],
	);
	return run;
}

async function revert(run: number) {
	const response = await toolTimeMachineBulkRevert({
		principal: SUPERUSER,
		userId: SUPERUSER.userId,
		options: { bulk_process_id: run },
		background: false,
	} as never);
	expect(response.ok).toBe(true);
	const data = response.data as {
		counter: number;
		bulk_process_id: number;
		skipped: { reason: string; code?: string; section_id?: number }[];
	};
	runs.push(data.bulk_process_id);
	return data;
}

function composed(id: number, run: number, after: unknown) {
	const key = {
		sectionTipo: SECTION,
		sectionId: id,
		tipo: FOREIGN,
		model: MODEL,
		sliced: true,
		lang: 'lg-eng',
		rows: [],
		exact: true,
		composed: true,
		framed: false,
	};
	return withTransaction(() =>
		writeComposedUnit(
			[{ tipo: FOREIGN, column: 'string', before: item('OLD'), after }],
			{
				live: item('OLD'),
				liveSlots: { slots: [], images: {} },
				lang: 'lg-eng',
				valueLanes: ['lg-eng'],
			},
			{ key, target: { table, sectionTipo: SECTION, sectionId: id }, column: 'string' },
			{
				principal: SUPERUSER,
				userId: SUPERUSER.userId,
				newBulkId: run,
				runCreatedDate: null,
				bulkId: run,
				keyAddresses: new Set(),
				goneBorn: new Set(),
			} as never,
		),
	);
}

describe('the Time Machine key restores refuse a component its section does not store', () => {
	test('T1 apply_value of a foreign row: refused, row unchanged, no TM row', async () => {
		const id = await mint({ [FOREIGN]: item('live legacy') });
		const row = await historyRow(id, FOREIGN, item('restored'));
		const before = await rowText(id);
		const tmBefore = await tmRowCount(id);
		const refusal = await refusalOf(applyValue(id, FOREIGN, row));
		expect(refusal.code).toBe('request.invalid_data');
		expect(refusal.coordinates).toMatchObject({ section_tipo: SECTION, tipo: FOREIGN });
		expect(await rowText(id)).toBe(before);
		expect(await tmRowCount(id)).toBe(tmBefore);
	}, 60_000);

	test('T2 control: apply_value of a member row is served', async () => {
		const id = await mint({ [MEMBER]: item('live') });
		const row = await historyRow(id, MEMBER, item('restored'));
		const tmBefore = await tmRowCount(id);
		const served = (await applyValue(id, MEMBER, row)) as { ok: boolean };
		expect(served.ok).toBe(true);
		expect(JSON.stringify(await stringKey(id, MEMBER))).toContain('restored');
		expect(await tmRowCount(id)).toBeGreaterThan(tmBefore);
	}, 60_000);

	test('T3 bulk revert writing a value under a foreign key: unit failed, key unchanged', async () => {
		const id = await mint({ [MEMBER]: item('OLD') });
		const run = await legacyForeignRun(id, 'NEW');
		expect(JSON.stringify(await stringKey(id, FOREIGN))).toContain('NEW');
		const before = await rowText(id);
		const data = await revert(run);
		expect(data.counter).toBe(0);
		expect(data.skipped).toEqual([
			expect.objectContaining({ reason: 'failed', code: 'request.invalid_data', section_id: id }),
		]);
		expect(await rowText(id)).toBe(before);
	}, 60_000);

	test('T4 control: bulk revert REMOVING a foreign key (absent before the run) is served', async () => {
		const id = await mint({});
		const run = await legacyForeignRun(id, 'NEW');
		expect(JSON.stringify(await stringKey(id, FOREIGN))).toContain('NEW');
		const data = await revert(run);
		expect(data.skipped.filter((entry) => entry.section_id === id)).toHaveLength(0);
		expect(data.counter).toBe(1);
		expect(await stringKey(id, FOREIGN)).toBeNull();
	}, 60_000);

	test('T5 the composed unit: a value under the foreign key refused, its removal served', async () => {
		const id = await mint({ [FOREIGN]: item('OLD') });
		const run = await createSectionRecord('dd800', SUPERUSER.userId);
		runs.push(run);
		const before = await rowText(id);
		const refusal = await refusalOf(composed(id, run, item('NEW')));
		expect(refusal.code).toBe('request.invalid_data');
		expect(await rowText(id)).toBe(before);
		await composed(id, run, null);
		expect(await stringKey(id, FOREIGN)).toBeNull();
	}, 60_000);

	test('T7 an alias door: a key reached only through a member alias is restored', async () => {
		const ALIAS = `${TLD}5`; // its own tipo: zztmm3 is FOREIGN_SLOT (T10's dataframe)
		await upsertDdOntologyNode({
			tipo: ALIAS,
			parent: 'test34', // box-parked under test3: the alias is a stored member of its records
			model: 'component_alias',
			tld: TLD,
			term: { 'lg-spa': 'scratch tm membership alias' },
			is_model: false,
			is_translatable: true,
			is_main: false,
			properties: { alias_of: FOREIGN },
		});
		await clearOntologyDerivedCaches();
		try {
			// The situation stated: the KEY itself is still no member — only its alias door is.
			expect(await isSectionStoredTipo(SECTION, FOREIGN)).toBe(false);
			expect(await isSectionStoredTipo(SECTION, ALIAS)).toBe(true);
			const id = await mint({ [FOREIGN]: item('live') });
			const row = await historyRow(id, FOREIGN, item('restored'));
			const served = (await applyValue(id, FOREIGN, row)) as { ok: boolean };
			expect(served.ok).toBe(true);
			expect(JSON.stringify(await stringKey(id, FOREIGN))).toContain('restored');
		} finally {
			await deleteDdOntologyNode(ALIAS);
			await clearOntologyDerivedCaches();
		}
	}, 60_000);

	test('T8 a SHRINK of a foreign key (one lane removed, the rest as live) is served; a changed item is not', async () => {
		const spa = { id: 1, lang: 'lg-spa', value: 'pre-run spa' };
		// The reviewer's scenario: lg-spa predates the run, the run wrote lg-eng.
		const id = await mint({ [MEMBER]: [spa] });
		const run = await legacyForeignRun(id, 'NEW');
		expect(JSON.stringify(await stringKey(id, FOREIGN))).toContain('NEW');
		const data = await revert(run);
		expect(data.skipped.filter((entry) => entry.section_id === id)).toHaveLength(0);
		expect(data.counter).toBe(1);
		expect(await stringKey(id, FOREIGN)).toEqual([spa]);
		// The composed unit: dropping a lane served; the kept lane CHANGED is new data → refused.
		const other = await mint({ [FOREIGN]: [spa, ...item('OLD')] });
		const composedRun = await createSectionRecord('dd800', SUPERUSER.userId);
		runs.push(composedRun);
		const before = await rowText(other);
		const refusal = await refusalOf(composed(other, composedRun, [{ ...spa, value: 'changed' }]));
		expect(refusal.code).toBe('request.invalid_data');
		// A duplicate of a live item is new data too (multiset, not set).
		const duplicate = await refusalOf(composed(other, composedRun, [spa, spa]));
		expect(duplicate.code).toBe('request.invalid_data');
		expect(await rowText(other)).toBe(before);
		await composed(other, composedRun, [spa]);
		expect(await stringKey(other, FOREIGN)).toEqual([spa]);
	}, 60_000);

	test('T9 a MALFORMED member alias does not change a foreign-key refusal', async () => {
		const BAD = `${TLD}4`;
		await upsertDdOntologyNode({
			tipo: BAD,
			parent: 'test34',
			model: 'component_alias',
			tld: TLD,
			term: { 'lg-spa': 'scratch tm membership malformed alias' },
			is_model: false,
			is_translatable: true,
			is_main: false,
			// a retired v5 key: resolveAliasTargetTipo throws ontology.invalid_node
			properties: { alias_of: MEMBER, max_records: 1 },
		});
		await clearOntologyDerivedCaches();
		try {
			expect(await isSectionStoredTipo(SECTION, BAD)).toBe(true);
			const id = await mint({ [FOREIGN]: item('live legacy') });
			const row = await historyRow(id, FOREIGN, item('restored'));
			const before = await rowText(id);
			const refusal = await refusalOf(applyValue(id, FOREIGN, row));
			expect(refusal.code).toBe('request.invalid_data');
			expect(refusal.coordinates).toMatchObject({ section_tipo: SECTION, tipo: FOREIGN });
			expect(await rowText(id)).toBe(before);
		} finally {
			await deleteDdOntologyNode(BAD);
			await clearOntologyDerivedCaches();
		}
	}, 60_000);

	test('T10 a dataframe slot the section does not store: frames refused, its removal served', async () => {
		// The situation stated: the slot IS a dataframe — a node of another model is refused
		// by the slot fence before membership is ever asked (an earlier leg once reused
		// zztmm3 and deleted it, so this leg tested a missing node).
		expect(await getModelByTipo(FOREIGN_SLOT)).toBe('component_dataframe');
		const column = getColumnNameByModel('component_dataframe') as string;
		const frame = {
			id: 1,
			type: 'dd490',
			section_tipo: SECTION,
			section_id: '1',
			from_component_tipo: FOREIGN_SLOT,
			main_component_tipo: MEMBER,
			id_key: 1,
		};
		const restore = (id: number, frames: Record<string, unknown>[]) =>
			withTransaction(() =>
				applyDataframeRestore(
					{ table, sectionTipo: SECTION, sectionId: id },
					MEMBER,
					[{ slotTipo: FOREIGN_SLOT, frames }],
					null,
					SUPERUSER.userId,
					async () => {},
				),
			);
		const slotOf = async (id: number) =>
			(
				(await sql.unsafe(
					`SELECT ${column}->$3 AS v FROM ${table} WHERE section_tipo = $1 AND section_id = $2`,
					[SECTION, id, FOREIGN_SLOT],
				)) as { v: unknown }[]
			)[0]?.v ?? null;
		const fresh = await mint({});
		const before = await rowText(fresh);
		expect((await refusalOf(restore(fresh, [frame]))).code).toBe('request.invalid_data');
		expect(await rowText(fresh)).toBe(before);
		// control: a record carrying the legacy slot gets it REMOVED (absence writes nothing)
		const legacy = await mint({});
		await sql.unsafe(
			`UPDATE ${table} SET ${column} = COALESCE(${column}, '{}'::jsonb) || jsonb_build_object($3::text, $4::text::jsonb)
			  WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, legacy, FOREIGN_SLOT, encodeForJsonb([frame])],
		);
		await restore(legacy, []);
		expect(await slotOf(legacy)).toBeNull();
	}, 60_000);

	test('T6 wiring census: every key restore write is judged', () => {
		const dir = join(REPO_ROOT, 'tools/tool_time_machine/server');
		const files = readdirSync(dir).filter((name) => name.endsWith('.ts'));
		expect(files.length).toBeGreaterThan(5);
		const calls = (source: string, name: string) =>
			source
				.split('\n')
				.filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
				.join('\n')
				.match(new RegExp(`\\b${name}\\(`, 'g'))?.length ?? 0;
		const census: Record<string, { writes: number; judged: number }> = {};
		for (const name of files) {
			const source = readFileSync(join(dir, name), 'utf-8');
			const writes = calls(source, 'persistRestoredKeys');
			if (writes > 0) census[name] = { writes, judged: calls(source, 'assertRestoredKeysStored') };
		}
		// bulk_revert_records.ts's one write is the WIPED record's image (exempt,
		// restore_common.ts header) — judged 0 by design.
		expect(census).toEqual({
			'bulk_revert_records.ts': { writes: 1, judged: 0 },
			'bulk_revert_undo.ts': { writes: 2, judged: 2 },
			// the frame slots (C8 review: the restore entry, not persistRecordKeys) — judged
			// before the loop by its one assertRestoredKeysStored over every planned slot
			'dataframe_restore.ts': { writes: 1, judged: 1 },
			'tool_time_machine.ts': { writes: 1, judged: 1 },
		});
	});
});
