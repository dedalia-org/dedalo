/**
 * RCY-143 — the copy laws obey the T1-19 lock law (section_record/locator_targets.ts):
 * a record the mirror ALREADY references is never locked after the owner row (that
 * inverted order deadlocked, 40P01, against a delete of the record: the delete holds
 * it FOR UPDATE and waits for the owner row to strip the locator); a record the
 * mirror is about to ADD is locked FOR KEY SHARE (a delete waits, or goes first and
 * the tag is gone — and a SAVE of it, FOR NO KEY UPDATE, never conflicts).
 *
 * The delete door's first lock is simulated by a second connection holding the
 * record `FOR UPDATE` (delete_record.ts lockRecordSnapshot); a save's by `FOR NO KEY
 * UPDATE`. The recompute runs through refreshExternalMirror with a short lock_timeout:
 * a recompute that WAITS on the held row times out (55P03).
 *
 * Legs:
 *   A1 law (a), a tag the mirror already holds, its record held FOR UPDATE → the
 *      recompute completes (red before: FOR SHARE on it timed out);
 *   A2 law (a), a tag the mirror does NOT hold, its record held FOR UPDATE → the
 *      recompute WAITS (times out) — the added tag stays protected;
 *   A3 law (a), that added tag's record held FOR NO KEY UPDATE (a save) → the
 *      recompute completes (red before: FOR SHARE conflicts with a save);
 *   B1 law (b), the pointed source held FOR UPDATE → the recompute completes (red
 *      before: FOR SHARE on the source timed out).
 *
 *   C1 (RCZ-088) ADDED tags in TWO sections of one table whose tipos × ids product
 *      names the KEPT tag, that kept record held FOR UPDATE → the recompute
 *      completes (red under the IN × IN probe: it locked the product);
 *   C2 (RCZ-097) an ADDED-to-the-mirror tag the owner ALREADY references in
 *      ANOTHER relation key, held FOR UPDATE → the recompute completes (red when
 *      'kept' is judged by the mirror key alone).
 *
 * Mutants (each red): FOR SHARE restored on kept tags (A1); no lock on added tags
 * (A2); FOR SHARE on added tags (A3); FOR SHARE on the source (B1); the IN × IN
 * product probe (C1); kept judged by the mirror key only (C2).
 *
 * Situation: repo-owned `test` nodes (the coin-legend and catalog-term twins of
 * observer_observed_data_native / external_refresh_native); records created at
 * runtime and swept.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { refreshExternalMirror } from '../../src/core/section/record/observers.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const USER_ID = -1;
const LEGEND_SECTION = 'test6124';
const LEGEND_TEXT = 'test6263';
const TAG_SLOT = 'test6380';
const COIN_SECTION = 'test6100';
const PAYLOAD_COMPONENT = 'test6232';
const TERM_SECTION = 'testcoincatalog1';
const POINTER = 'testcoincatalog1004';
const MIRROR = 'testcoincatalog1019';
const TYPE_SECTION = 'test6099';
/** A second section of the coin table (matrix_test) the tag slot accepts (no target narrowing). */
const OTHER_COIN_SECTION = 'test6101';
/** Another relation component of the legend section (a plain autocomplete). */
const LEGEND_OTHER_KEY = 'test6428';
const BOUND = { lockTimeout: '700ms' };

const created: { sectionTipo: string; sectionId: number }[] = [];

async function born(sectionTipo: string): Promise<number> {
	const sectionId = await createSectionRecord(sectionTipo, USER_ID);
	created.push({ sectionTipo, sectionId });
	return sectionId;
}

const svgTag = (tagId: number, sectionId: number, sectionTipo = COIN_SECTION) =>
	`[svg-n-${tagId}--data:{'section_tipo':'${sectionTipo}','section_id':'${sectionId}','component_tipo':'${PAYLOAD_COMPONENT}'}:data]`;

async function saveLegend(sectionId: number, html: string): Promise<void> {
	const lang = config.lang.dataLangDefault;
	const saved = await saveComponentData({
		componentTipo: LEGEND_TEXT,
		sectionTipo: LEGEND_SECTION,
		sectionId,
		lang,
		changedData: [{ action: 'set_data', value: [{ id: 1, lang, value: html }] }] as never,
		userId: USER_ID,
	});
	expect(saved.ok, saved.message).toBe(true);
}

/** The legend text stored RAW (no propagation): the mirror is left as it was. */
async function storeLegendRaw(sectionId: number, html: string): Promise<void> {
	await assertTestDatabase('copy_law_lock_order_native.storeLegendRaw');
	const lang = config.lang.dataLangDefault;
	await sql.unsafe(
		`UPDATE matrix_test SET "string" = jsonb_set(COALESCE("string", '{}'::jsonb), ARRAY[$3::text], $4::text::jsonb)
		 WHERE section_tipo = $1 AND section_id = $2`,
		[LEGEND_SECTION, sectionId, LEGEND_TEXT, JSON.stringify([{ id: 1, lang, value: html }])],
	);
}

/** One relation key of a legend stored RAW (the situation: a reference in another portal). */
async function storeRelationRaw(sectionId: number, tipo: string, value: unknown[]): Promise<void> {
	await assertTestDatabase('copy_law_lock_order_native.storeRelationRaw');
	await sql.unsafe(
		`UPDATE matrix_test SET relation = jsonb_set(COALESCE(relation, '{}'::jsonb), ARRAY[$3::text], $4::text::jsonb)
		 WHERE section_tipo = $1 AND section_id = $2`,
		[LEGEND_SECTION, sectionId, tipo, JSON.stringify(value)],
	);
}

async function slotIds(sectionTipo: string, sectionId: number, tipo: string): Promise<number[]> {
	const table = (await getMatrixTableFromTipo(sectionTipo)) as string;
	const rows = (await sql.unsafe(
		`SELECT relation->$3 AS value FROM "${table}" WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId, tipo],
	)) as { value: unknown }[];
	const value = rows[0]?.value;
	return (Array.isArray(value) ? value : []).map((item) => Number(item.section_id));
}

/** A second connection holding one record's row lock until released. */
function holdRow(sectionTipo: string, sectionId: number, mode: 'UPDATE' | 'NO KEY UPDATE') {
	let signal: () => void = () => {};
	let release: () => void = () => {};
	const ready = new Promise<void>((resolve) => {
		signal = resolve;
	});
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const done = withTransaction(async () => {
		const table = (await getMatrixTableFromTipo(sectionTipo)) as string;
		await sql.unsafe(
			`SELECT 1 FROM "${table}" WHERE section_tipo = $1 AND section_id = $2 FOR ${mode}`,
			[sectionTipo, sectionId],
		);
		signal();
		await held;
	});
	return { ready, release: () => release(), done };
}

/** Run `refresh` while `sectionTipo/sectionId` is held in `mode`: did it complete (or time out)? */
async function underLock(
	sectionTipo: string,
	sectionId: number,
	mode: 'UPDATE' | 'NO KEY UPDATE',
	refresh: () => Promise<unknown>,
): Promise<'completed' | 'waited'> {
	const holder = holdRow(sectionTipo, sectionId, mode);
	await holder.ready;
	try {
		await refresh();
		return 'completed';
	} catch (error) {
		const text = `${(error as { code?: string }).code ?? ''} ${String(error)}`;
		if (/55P03|lock_timeout|lock timeout/i.test(text)) return 'waited';
		throw error;
	} finally {
		holder.release();
		await holder.done;
	}
}

let legend = 0;
let kept = 0;
let added = 0;
let term = 0;
let type = 0;

beforeAll(async () => {
	await assertTestDatabase('copy_law_lock_order_native');
	kept = await born(COIN_SECTION);
	added = await born(COIN_SECTION);
	legend = await born(LEGEND_SECTION);
	await saveLegend(legend, `<p>${svgTag(1, kept)}</p>`);
	expect(await slotIds(LEGEND_SECTION, legend, TAG_SLOT)).toEqual([kept]);
	type = await born(TYPE_SECTION);
	term = await born(TERM_SECTION);
	const pointer = await saveComponentData({
		componentTipo: POINTER,
		sectionTipo: TERM_SECTION,
		sectionId: term,
		lang: 'lg-nolan',
		changedData: [
			{
				action: 'set_data',
				id: null,
				value: [
					{
						type: 'dd151',
						section_tipo: TYPE_SECTION,
						section_id: String(type),
						from_component_tipo: POINTER,
					},
				],
			},
		] as never,
		userId: USER_ID,
	});
	expect(pointer.ok, pointer.message).toBe(true);
}, 120_000);

afterAll(async () => {
	for (const { sectionTipo, sectionId } of created.reverse()) {
		await cleanScratchRecord(
			sectionTipo,
			sectionId,
			(await getMatrixTableFromTipo(sectionTipo)) as string,
		);
	}
}, 120_000);

const refreshLegend = () =>
	refreshExternalMirror(TAG_SLOT, LEGEND_SECTION, legend, USER_ID, new Date(), BOUND);

describe('RCY-143: the copy laws never lock a kept reference after the owner row', () => {
	test('A1 a KEPT tag held by a delete in progress does not stop the recompute', async () => {
		expect(await underLock(COIN_SECTION, kept, 'UPDATE', refreshLegend)).toBe('completed');
		expect(await slotIds(LEGEND_SECTION, legend, TAG_SLOT)).toEqual([kept]);
	}, 30_000);

	test('A2 an ADDED tag held by a delete in progress makes the recompute wait', async () => {
		await storeLegendRaw(legend, `<p>${svgTag(1, kept)}${svgTag(2, added)}</p>`);
		expect(await underLock(COIN_SECTION, added, 'UPDATE', refreshLegend)).toBe('waited');
		expect(await slotIds(LEGEND_SECTION, legend, TAG_SLOT)).toEqual([kept]);
	}, 30_000);

	test('A3 an ADDED tag whose record is being SAVED does not stop the recompute', async () => {
		expect(await underLock(COIN_SECTION, added, 'NO KEY UPDATE', refreshLegend)).toBe('completed');
		expect(await slotIds(LEGEND_SECTION, legend, TAG_SLOT)).toEqual([kept, added]);
	}, 30_000);

	test('B1 law (b): a pointed source held by a delete in progress does not stop the recompute', async () => {
		const refreshTerm = () =>
			refreshExternalMirror(MIRROR, TERM_SECTION, term, USER_ID, new Date(), BOUND);
		expect(await underLock(TYPE_SECTION, type, 'UPDATE', refreshTerm)).toBe('completed');
	}, 30_000);
});

describe('RCZ-088 / RCZ-097: only ADDED records are locked — exact pairs, judged across the whole owner row', () => {
	test('C1 added tags in two sections of one table never lock the KEPT tag their product names', async () => {
		const owner = await born(LEGEND_SECTION);
		const keptCoin = await born(COIN_SECTION);
		const addedCoin = await born(COIN_SECTION);
		await saveLegend(owner, `<p>${svgTag(1, keptCoin)}</p>`);
		expect(await slotIds(LEGEND_SECTION, owner, TAG_SLOT)).toEqual([keptCoin]);
		// ADDED: test6100/addedCoin and test6101/keptCoin (no such record: the pair is
		// probed and found gone). IN × IN = {6100,6101} × {addedCoin,keptCoin} ∋ the KEPT
		// test6100/keptCoin, which a delete in progress holds FOR UPDATE.
		await storeLegendRaw(
			owner,
			`<p>${svgTag(1, keptCoin)}${svgTag(2, addedCoin)}${svgTag(3, keptCoin, OTHER_COIN_SECTION)}</p>`,
		);
		const refresh = () =>
			refreshExternalMirror(TAG_SLOT, LEGEND_SECTION, owner, USER_ID, new Date(), BOUND);
		expect(await underLock(COIN_SECTION, keptCoin, 'UPDATE', refresh)).toBe('completed');
		expect(await slotIds(LEGEND_SECTION, owner, TAG_SLOT)).toEqual([keptCoin, addedCoin]);
	}, 30_000);

	test('C2 a tag the owner already references in ANOTHER relation key is kept: its delete does not stop the recompute', async () => {
		const owner = await born(LEGEND_SECTION);
		const keptCoin = await born(COIN_SECTION);
		const otherKeyCoin = await born(COIN_SECTION);
		await saveLegend(owner, `<p>${svgTag(1, keptCoin)}</p>`);
		await storeRelationRaw(owner, LEGEND_OTHER_KEY, [
			{
				type: 'dd151',
				section_tipo: COIN_SECTION,
				section_id: String(otherKeyCoin),
				from_component_tipo: LEGEND_OTHER_KEY,
			},
		]);
		// the text gains a tag the MIRROR does not hold but the RECORD references (test6428):
		// a delete of it waits on this owner row — a KEY SHARE taken after it would deadlock
		await storeLegendRaw(owner, `<p>${svgTag(1, keptCoin)}${svgTag(2, otherKeyCoin)}</p>`);
		const refresh = () =>
			refreshExternalMirror(TAG_SLOT, LEGEND_SECTION, owner, USER_ID, new Date(), BOUND);
		expect(await underLock(COIN_SECTION, otherKeyCoin, 'UPDATE', refresh)).toBe('completed');
		expect(await slotIds(LEGEND_SECTION, owner, TAG_SLOT)).toEqual([keptCoin, otherKeyCoin]);
	}, 30_000);
});
