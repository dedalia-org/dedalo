/**
 * set_move_identification_value — the provenance stamp of a move_locator
 * definition (src/core/update/transform/move_identification.ts, RCX-148).
 *
 * WHY THIS GATE. The hook used to RECORD a `link_portal` delta and write
 * nothing: the moved records ended indistinguishable from the destination's
 * native ones, on a move with no rollback, and the report said it was done.
 * This gate measures the OUTCOME in the database: one reference record holding
 * the value, the stamp locator on every moved record, through the engine's own
 * write doors (createSectionRecord + saveComponentData).
 *
 * SITUATION `zzmid` (repo-owned nodes, torn down after): an old and a new
 * section, a portal on the new one targeting the reference section, and a
 * translatable text component on the reference section. Records are created at
 * runtime; the move runs through executeChangesInLocators as the operator
 * (a root principal in the request context, as the maintenance job carries).
 */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { executeChangesInLocators } from '../../src/core/update/transform/locators.ts';
import { TransformRecorder } from '../../src/core/update/transform/report.ts';

const OLD = 'zzmid1';
const NEW = 'zzmid2';
const PORTAL = 'zzmid3';
const REF = 'zzmid4';
const TEXT = 'zzmid5';
const LANG = config.lang.dataLangDefault;
const Q = 'Moved from ZZMID';
const SLOW = 240_000;

const S = situation({
	name: 'move_locator identification stamp',
	tld: 'zzmid',
	nodes: [
		{ tipo: OLD, parent: 'test1', model: 'section', term: { 'lg-eng': 'Old' } },
		{ tipo: NEW, parent: 'test1', model: 'section', term: { 'lg-eng': 'New' } },
		{
			tipo: PORTAL,
			parent: NEW,
			model: 'component_portal',
			term: { 'lg-eng': 'Typology' },
			properties: {
				source: {
					request_config: [{ sqo: { section_tipo: [{ value: [REF], source: 'section' }] } }],
				},
			},
		},
		{ tipo: REF, parent: 'test1', model: 'section', term: { 'lg-eng': 'Typologies' } },
		{
			tipo: TEXT,
			parent: REF,
			model: 'component_input_text',
			is_translatable: true,
			term: { 'lg-eng': 'Name' },
		},
	],
});

/** The definition item a shipped move_locator file carries (people_rsc194_to_rsc197.json shape). */
function definition(hookOptions: Record<string, unknown> = {}): unknown[] {
	return [
		{
			old: OLD,
			new: NEW,
			type: 'section',
			perform: [],
			add_data_to_new_section: [
				{
					fn: 'transform_data::set_move_identification_value',
					options: {
						action: 'new_only_once',
						section_tipo: REF,
						from_component_tipo: PORTAL,
						type: 'dd151',
						component_tipo: TEXT,
						q: Q,
						model: 'component_input_text',
						name: 'Typology',
						value: { [LANG]: [Q], 'lg-zzz': ['not installed'] },
						...hookOptions,
					},
				},
			],
		},
	];
}

/** Run as the operator (root), as the maintenance job does. */
async function asOperator<T>(fn: () => Promise<T>): Promise<T> {
	const principal = await resolvePrincipal(-1);
	return runWithRequestContext(
		{ principal, session: null, requestId: 'move_identification_gate', clientIp: '127.0.0.1' },
		fn,
	);
}

async function idsOf(sectionTipo: string): Promise<number[]> {
	const rows = (await sql.unsafe(
		'SELECT section_id FROM matrix_test WHERE section_tipo = $1 ORDER BY section_id',
		[sectionTipo],
	)) as { section_id: number | string }[];
	return rows.map((row) => Number(row.section_id));
}

async function stampsOf(
	sectionId: number,
): Promise<{ section_tipo: string; section_id: unknown; type?: string }[]> {
	const rows = (await sql.unsafe(
		'SELECT relation -> $1 AS items FROM matrix_test WHERE section_tipo = $2 AND section_id = $3',
		[PORTAL, NEW, sectionId],
	)) as { items: { section_tipo: string; section_id: unknown; type?: string }[] | null }[];
	return rows[0]?.items ?? [];
}

async function referenceValues(sectionId: number): Promise<{ lang: string; value: unknown }[]> {
	const rows = (await sql.unsafe(
		'SELECT "string" -> $1 AS items FROM matrix_test WHERE section_tipo = $2 AND section_id = $3',
		[TEXT, REF, sectionId],
	)) as { items: { lang: string; value: unknown }[] | null }[];
	return (rows[0]?.items ?? []).map((item) => ({ lang: item.lang, value: item.value }));
}

async function reset(): Promise<void> {
	await dropSituation(S);
	await ensureSituation(S);
}

beforeAll(reset, SLOW);
afterAll(async () => {
	await dropSituation(S);
}, SLOW);

test(
	'execute: ONE reference record holds the value, and EVERY moved record carries its locator',
	async () => {
		await reset();
		for (let index = 0; index < 3; index++) await createSectionRecord(OLD, -1);
		expect(await idsOf(OLD)).toHaveLength(3);

		const recorder = new TransformRecorder(false);
		await asOperator(() => executeChangesInLocators(definition(), recorder));

		// The value's undeclared language is reported, never written.
		expect(recorder.errors).toEqual([
			`set_move_identification_value: '${Q}' lg-zzz not written — not an installed data language`,
		]);
		const refs = await idsOf(REF);
		expect(refs).toHaveLength(1);
		const refId = refs[0] as number;
		expect(await referenceValues(refId)).toEqual([{ lang: LANG, value: Q }]);
		const moved = await idsOf(NEW);
		expect(moved).toHaveLength(3);
		for (const id of moved) {
			const stamps = await stampsOf(id);
			expect(stamps).toHaveLength(1);
			expect(stamps[0]?.section_tipo).toBe(REF);
			expect(Number(stamps[0]?.section_id)).toBe(refId);
		}
		// TM-audited: the stamp is history, not a silent write.
		const tm = (await sql.unsafe(
			'SELECT count(DISTINCT section_id)::int AS c FROM matrix_time_machine WHERE section_tipo = $1 AND tipo = $2',
			[NEW, PORTAL],
		)) as { c: number }[];
		expect(tm[0]?.c).toBe(3);
	},
	SLOW,
);

test(
	'a re-run FINDS the reference (new_only_once): no second record, an already-stamped record is not stamped twice',
	async () => {
		await reset();
		await createSectionRecord(OLD, -1);
		await asOperator(() => executeChangesInLocators(definition(), new TransformRecorder(false)));
		// a second batch moved later by the same definition
		await createSectionRecord(OLD, -1);
		const recorder = new TransformRecorder(false);
		await asOperator(() => executeChangesInLocators(definition(), recorder));

		expect(await idsOf(REF)).toHaveLength(1);
		const refId = (await idsOf(REF))[0] as number;
		const moved = await idsOf(NEW);
		expect(moved).toHaveLength(2);
		for (const id of moved) {
			const stamps = await stampsOf(id);
			expect(stamps).toHaveLength(1);
			expect(Number(stamps[0]?.section_id)).toBe(refId);
		}
		expect(recorder.sample).toContainEqual(
			expect.objectContaining({
				op: 'link_portal',
				detail: `${PORTAL} stamped on 1 of 1 moved record(s)`,
			}),
		);
	},
	SLOW,
);

test(
	'dry run: predicts the stamp, writes NOTHING',
	async () => {
		await reset();
		await createSectionRecord(OLD, -1);
		const recorder = new TransformRecorder(true);
		await asOperator(() => executeChangesInLocators(definition(), recorder));
		expect(recorder.sample).toContainEqual({
			op: 'link_portal',
			table: REF,
			target: Q,
			detail: `reference to create → ${PORTAL} of 1 moved record(s)`,
		});
		expect(await idsOf(REF)).toEqual([]);
		expect(await idsOf(NEW)).toEqual([]);
		expect(await idsOf(OLD)).toHaveLength(1);
	},
	SLOW,
);

test(
	'execute REFUSES a malformed hook, and a run with no acting principal — the move is not run without its stamp',
	async () => {
		await reset();
		await createSectionRecord(OLD, -1);
		await expect(
			asOperator(() =>
				executeChangesInLocators(
					definition({ component_tipo: 'zzmid999' }),
					new TransformRecorder(false),
				),
			),
		).rejects.toMatchObject({ code: 'update.refused' });
		await expect(
			executeChangesInLocators(definition(), new TransformRecorder(false)),
		).rejects.toMatchObject({ code: 'update.refused' });
		// (the move's own UPDATEs ran outside a transaction here; the engine runs
		// a file in ONE maintenance transaction, so a refusal rolls it all back)
		expect(await idsOf(REF)).toEqual([]);
	},
	SLOW,
);

test(
	'the same hook twice in one definition: the cached reference, and a record already stamped is SKIPPED',
	async () => {
		await reset();
		await createSectionRecord(OLD, -1);
		const [item] = definition() as { add_data_to_new_section: unknown[] }[];
		if (item === undefined) throw new Error('definition() returned no item');
		item.add_data_to_new_section = [
			...item.add_data_to_new_section,
			...item.add_data_to_new_section,
		];
		const recorder = new TransformRecorder(false);
		await asOperator(() => executeChangesInLocators([item], recorder));

		expect(await idsOf(REF)).toHaveLength(1);
		const [moved] = await idsOf(NEW);
		expect(await stampsOf(moved as number)).toHaveLength(1);
		expect(recorder.sample).toContainEqual(
			expect.objectContaining({
				op: 'link_portal',
				detail: `${PORTAL} stamped on 0 of 1 moved record(s)`,
			}),
		);
	},
	SLOW,
);
