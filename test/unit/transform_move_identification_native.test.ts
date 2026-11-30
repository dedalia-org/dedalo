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
import { sql, withMaintenanceTransaction } from '../../src/core/db/postgres.ts';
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
const IRI = 'zzmid6';
const LINK = 'zzmid7';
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
		// W9 review2 S2-1/S3-17: a reference whose value is NOT a `{value}` item
		{ tipo: IRI, parent: REF, model: 'component_iri', term: { 'lg-eng': 'URL' } },
		{
			tipo: LINK,
			parent: REF,
			model: 'component_portal',
			term: { 'lg-eng': 'Link' },
			properties: {
				source: {
					request_config: [{ sqo: { section_tipo: [{ value: [NEW], source: 'section' }] } }],
				},
			},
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
		// a record to move (the refused run above moved the first: no transaction here)
		await createSectionRecord(OLD, -1);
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

// ---------------------------------------------------------------------------
// W9 review2 (7503f78fbb^..ccb3ebb87b): the value in the MODEL's shape, found
// by the model's own fields; no empty reference; the real per-file transaction.
// ---------------------------------------------------------------------------

async function iriItems(sectionId: number): Promise<{ lang: string; iri: unknown }[]> {
	const rows = (await sql.unsafe(
		'SELECT iri -> $1 AS items FROM matrix_test WHERE section_tipo = $2 AND section_id = $3',
		[IRI, REF, sectionId],
	)) as { items: { lang: string; iri: unknown }[] | null }[];
	return (rows[0]?.items ?? []).map((item) => ({ lang: item.lang, iri: item.iri }));
}

/** One execute of `definition(options)` over one fresh OLD record. */
async function moveOne(options: Record<string, unknown>): Promise<TransformRecorder> {
	await createSectionRecord(OLD, -1);
	const recorder = new TransformRecorder(false);
	await asOperator(() => executeChangesInLocators(definition(options), recorder));
	return recorder;
}

const IRI_HOOK = {
	component_tipo: IRI,
	model: 'component_iri',
	q: '//example.test/zzmid"',
	value: { 'lg-nolan': [{ iri: 'https://example.test/zzmid' }] },
};

test(
	'S2-1: a component_iri reference is written as {iri} and FOUND by it — two runs, ONE reference',
	async () => {
		await reset();
		const first = await moveOne(IRI_HOOK);
		expect(first.errors).toEqual([]);
		await moveOne(IRI_HOOK);
		const refs = await idsOf(REF);
		expect(refs).toHaveLength(1);
		expect(await iriItems(refs[0] as number)).toEqual([
			{ lang: 'lg-nolan', iri: 'https://example.test/zzmid' },
		]);
		for (const id of await idsOf(NEW)) {
			expect((await stampsOf(id)).map((stamp) => Number(stamp.section_id))).toEqual([
				refs[0] as number,
			]);
		}
	},
	SLOW,
);

test(
	'S3-17: a relation reference is FOUND by its locator — two runs, ONE reference',
	async () => {
		await reset();
		// the linked record is NOT one the move touches
		const target = await createSectionRecord(NEW, -1);
		const hook = {
			component_tipo: LINK,
			model: 'component_portal',
			q: 'zzmid link',
			value: [{ type: 'dd151', section_tipo: NEW, section_id: String(target) }],
		};
		await moveOne(hook);
		await moveOne(hook);
		expect(await idsOf(REF)).toHaveLength(1);
	},
	SLOW,
);

test(
	'S3-7: no installed language — an iri takes the neutral base, a translatable text REFUSES (no empty reference)',
	async () => {
		await reset();
		const iri = await moveOne({
			...IRI_HOOK,
			value: { 'lg-zzz': [{ iri: 'https://example.test/zzmid' }] },
		});
		const [ref] = await idsOf(REF);
		expect(await iriItems(ref as number)).toEqual([
			{ lang: 'lg-nolan', iri: 'https://example.test/zzmid' },
		]);
		expect(iri.errors).toEqual([]);

		await reset();
		await expect(moveOne({ value: { 'lg-zzz': ['not installed'] } })).rejects.toMatchObject({
			code: 'update.refused',
		});
	},
	SLOW,
);

test(
	"S2-1: an item holding none of the model's value fields is a malformed hook (refused before any write)",
	async () => {
		await reset();
		await expect(moveOne({ value: { [LANG]: [{ section_tipo: OLD }] } })).rejects.toMatchObject({
			code: 'update.refused',
		});
		const dry = new TransformRecorder(true);
		await createSectionRecord(OLD, -1);
		await asOperator(() =>
			executeChangesInLocators(
				definition({ ...IRI_HOOK, value: { 'lg-nolan': [{ value: 'x' }] } }),
				dry,
			),
		);
		expect(dry.errors).toEqual([
			`set_move_identification_value: ${IRI} lg-nolan value holds no field component_iri stores its value in`,
		]);
	},
	SLOW,
);

test(
	'S3-16: a move that landed no record creates NO reference',
	async () => {
		await reset();
		const recorder = new TransformRecorder(false);
		await asOperator(() => executeChangesInLocators(definition(), recorder));
		expect(await idsOf(REF)).toEqual([]);
		expect(recorder.sample).toContainEqual(
			expect.objectContaining({
				op: 'link_portal',
				detail: 'no record moved — no reference created, nothing stamped',
			}),
		);
	},
	SLOW,
);

/** Run `options`' definition as the engine runs a file: ONE maintenance transaction. */
function inFileTransaction(options: Record<string, unknown>): Promise<void> {
	return asOperator(() =>
		withMaintenanceTransaction(
			() => executeChangesInLocators(definition(options), new TransformRecorder(false)),
			{ lockTimeout: '5s' },
		),
	);
}

test(
	"S2-5: inside the file's ONE maintenance transaction a failed stamp rolls the WHOLE move back",
	async () => {
		await reset();
		const old = await createSectionRecord(OLD, -1);
		const tmBefore = await tmRows();
		// the reference is CREATED, then the stamp onto a text component refuses
		await expect(inFileTransaction({ from_component_tipo: TEXT })).rejects.toBeDefined();
		expect(await idsOf(OLD)).toEqual([old]);
		expect(await idsOf(NEW)).toEqual([]);
		expect(await idsOf(REF)).toEqual([]);
		expect(await tmRows()).toBe(tmBefore);

		// control — the same unit committing: the move, the reference and the stamp land
		await inFileTransaction({});
		expect(await idsOf(OLD)).toEqual([]);
		expect(await idsOf(REF)).toHaveLength(1);
		expect(await idsOf(NEW)).toHaveLength(1);
		expect(await tmRows()).toBeGreaterThan(tmBefore);
	},
	SLOW,
);

async function tmRows(): Promise<number> {
	const rows = (await sql.unsafe(
		'SELECT count(*)::int AS c FROM matrix_time_machine WHERE section_tipo = ANY($1::text[])',
		[[REF, NEW]],
	)) as { c: number }[];
	return Number(rows[0]?.c ?? 0);
}
