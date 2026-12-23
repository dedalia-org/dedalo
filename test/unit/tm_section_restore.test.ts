/**
 * Wave 2 gate: tool_time_machine.apply_value SECTION restore (newly ported).
 *
 * Scratch twin in matrix_test (section test3): seed a record, snapshot its full
 * columns into a matrix_time_machine SECTION row (tipo = section_tipo), mutate
 * the live record, then apply_value the snapshot back. The record's columns must
 * be restored to the snapshot AND the dd197/dd201 modified stamps refreshed
 * (PHP element->set_data + save()).
 *
 * Also gates the two guardrails: a matrix_id whose target does not match the
 * request is refused, and a caller_dataframe request is denied (ledgered scope).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { allocateComponentItemId } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { toolTimeMachineApplyValue } from '../../tools/tool_time_machine/server/tool_time_machine.ts';
import { refusalOf } from '../helpers/refusal.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const COMPONENT = 'test52'; // component_input_text
const ORIGINAL = [{ id: 1, lang: 'lg-nolan', value: 'ORIGINAL_VALUE' }];
const MUTATED = [{ id: 1, lang: 'lg-nolan', value: 'MUTATED_VALUE' }];

let recordId = 0;
let tmRowId = 0;

async function context(options: Record<string, unknown>) {
	return {
		principal: await resolvePrincipal(-1),
		userId: -1,
		options,
		background: false,
	};
}

beforeAll(async () => {
	recordId = await createSectionRecord(SECTION, -1);
	// Seed the ORIGINAL value directly (bypass save side-effects).
	await sql.unsafe(
		`UPDATE ${TABLE} SET string = jsonb_build_object($3::text, $4::text::jsonb)
		 WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, recordId, COMPONENT, JSON.stringify(ORIGINAL)],
	);
	// Snapshot the full columns into a SECTION-level TM row (tipo = section_tipo).
	const snapshotRows = (await sql.unsafe(
		`SELECT data, relation, string, date, iri, geo, number, media, misc, relation_search, meta
		 FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, recordId],
	)) as Record<string, unknown>[];
	const snapshot = snapshotRows[0] ?? {};
	const tmRows = (await sql.unsafe(
		`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
		 VALUES ($1, $2, $2, 'lg-nolan', '2026-07-01 10:00:00', -1, $3::text::jsonb)
		 RETURNING id`,
		[recordId, SECTION, JSON.stringify(snapshot)],
	)) as { id: number }[];
	tmRowId = tmRows[0]?.id ?? 0;
	// Mutate the live record so the restore has something to undo.
	await sql.unsafe(
		`UPDATE ${TABLE} SET string = jsonb_build_object($3::text, $4::text::jsonb)
		 WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, recordId, COMPONENT, JSON.stringify(MUTATED)],
	);
});

afterAll(async () => {
	// The seeded TM row carries (SECTION, recordId), so the shared sweep covers it.
	await cleanScratchRecord(SECTION, recordId);
});

describe('apply_value SECTION restore', () => {
	test('restores the snapshot columns and refreshes the modified stamps', async () => {
		const response = await toolTimeMachineApplyValue(
			await context({
				section_tipo: SECTION,
				section_id: recordId,
				tipo: SECTION, // model 'section'
				lang: 'lg-nolan',
				matrix_id: tmRowId,
			}),
		);
		expect(response.ok).toBe(true);

		const row = await readMatrixRecord(TABLE, SECTION, recordId);
		// The mutated value is gone; the ORIGINAL snapshot value is back.
		expect((row?.columns.string as Record<string, unknown>)[COMPONENT]).toEqual(ORIGINAL);
		// Modified stamps refreshed by the chokepoint (PHP save()).
		expect((row?.columns.relation as Record<string, unknown>)?.dd197).toBeDefined();
		expect((row?.columns.date as Record<string, unknown>)?.dd201).toBeDefined();
	});

	test('refuses a matrix_id that does not match the requested target', async () => {
		const refusal = await refusalOf(
			toolTimeMachineApplyValue(
				await context({
					section_tipo: SECTION,
					section_id: recordId + 999999, // wrong id
					tipo: SECTION,
					lang: 'lg-nolan',
					matrix_id: tmRowId,
				}),
			),
		);
		expect(refusal.code).toBe('request.invalid_options');
	});

	test('denies a caller_dataframe request (ledgered uncovered scope)', async () => {
		const refusal = await refusalOf(
			toolTimeMachineApplyValue(
				await context({
					section_tipo: SECTION,
					section_id: recordId,
					tipo: SECTION,
					lang: 'lg-nolan',
					matrix_id: tmRowId,
					caller_dataframe: { main_component_tipo: 'test52' },
				}),
			),
		);
		expect(refusal.code).toBe('engine.uncovered_scope');
	});
});

/**
 * RCZ-111 — ITEM COUNTERS NEVER DECREASE (record_write.ts §3n). The whole-record
 * restore of an OLDER image over a live record whose item counters advanced
 * since wrote the image's `meta` whole: the next add re-minted a retired item
 * id, and a TM frame of the retired item re-paired to the new one. Outcome: the
 * counters stay at the live high-water mark (and a live-only counter stays),
 * so the next minted id is above every id ever issued.
 */
describe('a whole-record restore never lowers an item counter (RCZ-111)', () => {
	/** A second component key whose counter only the LIVE row carries. */
	const LIVE_ONLY = 'test53';
	let twin = 0;
	let snapshotRowId = 0;

	beforeAll(async () => {
		twin = await createSectionRecord(SECTION, -1);
		await sql.unsafe(
			`UPDATE ${TABLE} SET string = jsonb_build_object($3::text, $4::text::jsonb),
			        meta = jsonb_build_object($3::text, '[{"count": 1}]'::jsonb)
			 WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, twin, COMPONENT, JSON.stringify(ORIGINAL)],
		);
		const image = (
			(await sql.unsafe(
				`SELECT data, relation, string, date, iri, geo, number, media, misc, relation_search, meta
				 FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
				[SECTION, twin],
			)) as Record<string, unknown>[]
		)[0];
		const rows = (await sql.unsafe(
			`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
			 VALUES ($1, $2, $2, 'lg-nolan', '2026-07-01 10:00:00', -1, $3::text::jsonb)
			 RETURNING id`,
			[twin, SECTION, JSON.stringify(image)],
		)) as { id: number }[];
		snapshotRowId = Number(rows[0]?.id);
		// Since the image: items 2..4 were minted (and retired) and another
		// component started counting.
		await sql.unsafe(
			`UPDATE ${TABLE} SET string = jsonb_build_object($3::text, $4::text::jsonb),
			        meta = jsonb_build_object($3::text, '[{"count": 4}]'::jsonb, $5::text, '[{"count": 7}]'::jsonb)
			 WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, twin, COMPONENT, JSON.stringify(MUTATED), LIVE_ONLY],
		);
	});

	afterAll(async () => {
		await cleanScratchRecord(SECTION, twin);
	});

	test('the restored record keeps the live counters; the next mint is above every retired id', async () => {
		const response = await toolTimeMachineApplyValue(
			await context({
				section_tipo: SECTION,
				section_id: twin,
				tipo: SECTION,
				lang: 'lg-nolan',
				matrix_id: snapshotRowId,
			}),
		);
		expect(response.ok).toBe(true);
		const row = await readMatrixRecord(TABLE, SECTION, twin);
		// The CONTROL: the image's value IS back.
		expect((row?.columns.string as Record<string, unknown>)[COMPONENT]).toEqual(ORIGINAL);
		const meta = row?.columns.meta as Record<string, { count: number }[]>;
		expect(meta[COMPONENT]?.[0]?.count).toBe(4);
		expect(meta[LIVE_ONLY]?.[0]?.count).toBe(7);
		expect(await allocateComponentItemId(TABLE, SECTION, twin, COMPONENT)).toBe(5);
	});

	test('an UNDELETE from an older image keeps the counters the record reached since (RDA-160)', async () => {
		// The record moves on (component counter 9), is deleted (its newest image) and is
		// recovered from the OLDEST row, whose image holds counter 1.
		await sql.unsafe(
			`UPDATE ${TABLE} SET meta = jsonb_build_object($3::text, '[{"count": 9}]'::jsonb)
			 WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, twin, COMPONENT],
		);
		expect((await deleteSectionRecord(SECTION, twin, -1)).removed).toBe(true);
		const response = await toolTimeMachineApplyValue(
			await context({
				section_tipo: SECTION,
				section_id: twin,
				tipo: SECTION,
				lang: 'lg-nolan',
				matrix_id: snapshotRowId,
			}),
		);
		expect(response.ok).toBe(true);
		const row = await readMatrixRecord(TABLE, SECTION, twin);
		// The CONTROL: it is the older image that came back.
		expect((row?.columns.string as Record<string, unknown>)[COMPONENT]).toEqual(ORIGINAL);
		expect(await allocateComponentItemId(TABLE, SECTION, twin, COMPONENT)).toBe(10);
	});
});
