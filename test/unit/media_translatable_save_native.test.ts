/**
 * A TRANSLATABLE MEDIA KEY AT THE SAVE DOORS (WC-2026-12-06-translatable-media-lanes,
 * review fold 1d60f9897b). Its items are not translations of one item: each is its
 * own file set, with its own id and its language in its file names. So
 * (src/core/section/record/item_lanes.ts):
 *
 *   1. THE EDIT CLIENT gets the view language's item FIRST (the media emit) — the
 *      image / vector editor edits entries[0] — and an `update` naming ANOTHER
 *      language's item is REFUSED (request.invalid), the stored key untouched:
 *      never relabelled, never pushed as a duplicate id. An update of the lane's
 *      own item edits it in place; an id-less update REPLACES the lane's one item
 *      (the monovalue law, per lane);
 *   2. an UNTAGGED (lang-less) stored item belongs to no lane: a one-language
 *      save keeps it, and an update naming it is refused;
 *   3. a DOORLESS save (lang lg-nolan) is filed in the request's data language —
 *      never in lg-nolan, the lane a pre-lane whole-key row lives in;
 *   4. a lang-less SAVE REQUEST (dd_core_api / temporal store) resolves to the data
 *      language for a translatable media key, lg-nolan for a non-translatable one;
 *   5. THE PROPAGATE TOOL cuts the same lanes: an English replace leaves the
 *      Spanish item, its history row is lg-eng, and the run's bulk revert puts
 *      English back only ('add' on a mono-value media model stays refused).
 *
 * Scratch: test3202 / test3 records and the dd800 run/revert records, swept with
 * their TM and activity rows (zero residue asserted).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { allComponentModels, getImportAppendPolicy } from '../../src/core/components/registry.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { readStoredMediaItems } from '../../src/core/media/tool_support.ts';
import { persistUploadedMedia } from '../../src/core/media/tools/files_info_persist.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { currentDataLang } from '../../src/core/resolve/request_lang.ts';
import { readComponentData } from '../../src/core/section/read.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { introducedDuplicateIds } from '../../src/core/section/record/item_id_law.ts';
import { isItemLaneKey } from '../../src/core/section/record/item_lanes.ts';
import { applyUpdate, saveComponentData } from '../../src/core/section/record/save_component.ts';
import { saveRequestLang } from '../../src/core/section/record/save_request_lang.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import type { ToolActionContext, ToolResponse } from '../../src/core/tools/module.ts';
import { toolTimeMachineBulkRevert } from '../../tools/tool_time_machine/server/bulk_revert.ts';
import {
	countActivityRows,
	countRecordActivityRows,
	sweepActivityRows,
	sweepRecordActivityRows,
} from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';

/** test3205 — the suite's translatable media component (component_pdf), on test3202. */
const TRANSLATABLE = 'test3205';
const TRANSLATABLE_SECTION = 'test3202';
/** test99 — the playground's NON-translatable image component, on test3. */
const IMAGE = 'test99';
const USER_ID = -1;
const scratch: number[] = [];
const runs: number[] = [];

interface MediaItem {
	id?: number;
	lang?: string;
	original_file_name?: string;
	lib_data?: unknown;
}

async function mint(): Promise<number> {
	const id = await createSectionRecord(TRANSLATABLE_SECTION, USER_ID);
	scratch.push(id);
	return id;
}

async function upload(sectionId: number, lang: string, name: string): Promise<void> {
	await persistUploadedMedia({
		sectionTipo: TRANSLATABLE_SECTION,
		sectionId,
		componentTipo: TRANSLATABLE,
		lang,
		audit: { userId: USER_ID, bulkProcessId: null },
		filesInfo: [],
		originalFileName: name,
		originalNormalizedName: `${TRANSLATABLE}_${TRANSLATABLE_SECTION}_${sectionId}.pdf`,
	});
}

async function stored(sectionId: number): Promise<MediaItem[]> {
	return (await readStoredMediaItems(TRANSLATABLE_SECTION, sectionId, TRANSLATABLE)) as MediaItem[];
}

/** The stored file names by language (`none` for an untagged item). */
async function namesByLang(sectionId: number): Promise<Record<string, string[]>> {
	const out: Record<string, string[]> = {};
	for (const item of await stored(sectionId)) {
		const lang = item.lang ?? 'none';
		out[lang] = [...(out[lang] ?? []), item.original_file_name ?? '?'];
	}
	return out;
}

/** The item of `lang` (the test's own lookup). */
async function itemOf(sectionId: number, lang: string): Promise<MediaItem> {
	return mustGet(
		(await stored(sectionId)).find((item) => item.lang === lang),
		`the ${lang} item`,
	);
}

/** A TS-era lang-less upload's item (id 9) appended to the stored key — uploads name a language since 1d60f9897b. */
async function plantUntagged(sectionId: number): Promise<MediaItem & { files_info: [] }> {
	await assertTestDatabase('media_translatable_save_native: untagged item');
	const table = mustGet(await getMatrixTableFromTipo(TRANSLATABLE_SECTION), 'the matrix table');
	const untagged = {
		id: 9,
		lib_data: null,
		files_info: [] as [],
		original_file_name: 'untagged.pdf',
	};
	await sql.unsafe(
		`UPDATE ${table} SET media = jsonb_set(media, ARRAY[$1], (media->$1) || $2::text::jsonb)
		  WHERE section_tipo = $3 AND section_id = $4`,
		[TRANSLATABLE, JSON.stringify([untagged]), TRANSLATABLE_SECTION, sectionId],
	);
	expect((await namesByLang(sectionId)).none).toEqual(['untagged.pdf']); // FLOOR
	return untagged;
}

/** Store `items` as the key's raw value — a legacy shape no door writes now — on the marked suite DB. */
async function storeRaw(sectionId: number, items: unknown[]): Promise<void> {
	await assertTestDatabase('media_translatable_save_native: raw legacy shape');
	const table = mustGet(await getMatrixTableFromTipo(TRANSLATABLE_SECTION), 'the matrix table');
	await sql.unsafe(
		`UPDATE ${table} SET media = jsonb_set(coalesce(media, '{}'::jsonb), ARRAY[$1], $2::text::jsonb)
		  WHERE section_tipo = $3 AND section_id = $4`,
		[TRANSLATABLE, JSON.stringify(items), TRANSLATABLE_SECTION, sectionId],
	);
}

/** A save's outcome: 'ok', or the refusal's code. */
async function save(
	sectionId: number,
	lang: string,
	changedData: Record<string, unknown>[],
): Promise<string> {
	try {
		const result = await saveComponentData({
			componentTipo: TRANSLATABLE,
			sectionTipo: TRANSLATABLE_SECTION,
			sectionId,
			lang,
			changedData: changedData as never,
			userId: USER_ID,
		});
		return result.ok ? 'ok' : `failed: ${result.message}`;
	} catch (error) {
		return (error as { code?: string }).code ?? String(error);
	}
}

async function visibleRows(sectionId: number): Promise<{ lang: string; bulk: number | null }[]> {
	const rows = (await sql.unsafe(
		`SELECT lang, bulk_process_id FROM matrix_time_machine
		  WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3 AND tm_role IS NULL ORDER BY id`,
		[TRANSLATABLE_SECTION, sectionId, TRANSLATABLE],
	)) as { lang: string; bulk_process_id: number | null }[];
	return rows.map((row) => ({ lang: row.lang, bulk: row.bulk_process_id }));
}

/** The edit read's entries of the component, viewed in `lang`. */
async function editEntries(sectionId: number, lang: string): Promise<MediaItem[]> {
	const items = (await readComponentData({
		source: {
			tipo: TRANSLATABLE,
			section_tipo: TRANSLATABLE_SECTION,
			section_id: sectionId,
			lang,
			mode: 'edit',
		},
	} as never)) as unknown;
	const list = (Array.isArray(items) ? items : ((items as { data?: unknown[] }).data ?? [])) as {
		tipo?: string;
		entries?: MediaItem[];
	}[];
	return mustGet(
		list.find((entry) => entry.tipo === TRANSLATABLE),
		'the component data item',
	).entries as MediaItem[];
}

async function propagateHandler(): Promise<(ctx: ToolActionContext) => Promise<ToolResponse>> {
	const loaded = await getLoadedTool('tool_propagate_component_data');
	return mustGet(loaded?.module.apiActions.propagate_component_data, 'propagate_component_data')
		.handler;
}

async function propagate(sectionId: number, action: string, value: unknown[]): Promise<number> {
	const handler = await propagateHandler();
	const response = await handler({
		principal: await resolvePrincipal(USER_ID),
		userId: USER_ID,
		background: false,
		options: {
			section_tipo: TRANSLATABLE_SECTION,
			component_tipo: TRANSLATABLE,
			action,
			lang: 'lg-eng',
			total: 1,
			propagate_data_value: value,
			sqo: {
				section_tipo: [TRANSLATABLE_SECTION],
				filter_by_locators: [{ section_tipo: TRANSLATABLE_SECTION, section_id: String(sectionId) }],
			},
		},
	} as ToolActionContext);
	expect(response.ok, JSON.stringify(response)).toBe(true);
	const run = Number((response.data as { bulk_process_id?: number }).bulk_process_id);
	expect(run).toBeGreaterThan(0);
	runs.push(run);
	return run;
}

async function bulkRevert(run: number): Promise<void> {
	const response = await toolTimeMachineBulkRevert({
		principal: await resolvePrincipal(USER_ID),
		userId: USER_ID,
		options: { bulk_process_id: run },
		background: false,
	} as never);
	expect(response.ok, JSON.stringify(response)).toBe(true);
	runs.push((response.data as { bulk_process_id: number }).bulk_process_id);
}

afterAll(async () => {
	for (const id of scratch) {
		await deleteSectionRecord(TRANSLATABLE_SECTION, id, USER_ID);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[TRANSLATABLE_SECTION, id],
		);
	}
	for (const id of runs) {
		await deleteSectionRecord('dd800', id, USER_ID);
		await sql.unsafe(
			"DELETE FROM matrix_time_machine WHERE section_tipo = 'dd800' AND section_id = $1",
			[id],
		);
	}
	for (const [sectionTipo, ids] of [
		[TRANSLATABLE_SECTION, scratch],
		['dd800', runs],
	] as const) {
		await sweepActivityRows(sectionTipo, ids);
		await sweepRecordActivityRows(sectionTipo, ids);
		expect(await countActivityRows(sectionTipo, ids)).toBe(0);
		expect(await countRecordActivityRows(sectionTipo, ids)).toBe(0);
		const tm = (await sql.unsafe(
			'SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = ANY($2::int[])',
			[sectionTipo, ids],
		)) as { n: number }[];
		expect(tm[0]?.n).toBe(0);
	}
});

describe('a translatable media key at the save doors', () => {
	test("the edit client gets the view language's item first; an update of another language's item is refused", async () => {
		const id = await mint();
		await upload(id, 'lg-spa', 'spanish-1.pdf'); // stored FIRST
		await upload(id, 'lg-eng', 'english-1.pdf');
		const spa = await itemOf(id, 'lg-spa');
		const eng = await itemOf(id, 'lg-eng');
		expect((await stored(id))[0]?.lang).toBe('lg-spa'); // FLOOR: Spanish is stored first

		// the client shows and edits entries[0]: the item of the language being viewed
		expect((await editEntries(id, 'lg-eng'))[0]?.original_file_name).toBe('english-1.pdf');
		expect((await editEntries(id, 'lg-spa'))[0]?.original_file_name).toBe('spanish-1.pdf');

		// the vector editor's save of the Spanish item, from a record viewed in English
		const before = await stored(id);
		expect(
			await save(id, 'lg-eng', [
				{ action: 'update', id: spa.id, value: { ...spa, lib_data: { drawn: 'over spanish' } } },
			]),
		).toBe('request.invalid');
		expect(await stored(id)).toEqual(before);

		// its own item: edited in place, no duplicate id, one English item
		expect(
			await save(id, 'lg-eng', [
				{ action: 'update', id: eng.id, value: { ...eng, lib_data: { drawn: 'english' } } },
			]),
		).toBe('ok');
		const afterOwn = await stored(id);
		expect(new Set(afterOwn.map((item) => item.id)).size).toBe(afterOwn.length);
		expect(afterOwn.filter((item) => item.lang === 'lg-eng')).toHaveLength(1);
		expect((await itemOf(id, 'lg-eng')).lib_data).toEqual({ drawn: 'english' });
		expect((await itemOf(id, 'lg-spa')).lib_data ?? null).toBeNull();

		// an id-less update REPLACES the lane's one item (monovalue, per lane)
		expect(
			await save(id, 'lg-eng', [
				{
					action: 'update',
					id: null,
					value: { original_file_name: 'english-2.pdf', files_info: [] },
				},
			]),
		).toBe('ok');
		const afterIdless = await stored(id);
		expect(afterIdless).toHaveLength(2);
		expect(await itemOf(id, 'lg-eng')).toMatchObject({
			id: eng.id,
			original_file_name: 'english-2.pdf',
		});
		expect(await itemOf(id, 'lg-spa')).toMatchObject({
			id: spa.id,
			original_file_name: 'spanish-1.pdf',
		});
	}, 60000);

	test('an untagged stored item belongs to no lane: a one-language save keeps it, an update naming it is refused', async () => {
		const id = await mint();
		await upload(id, 'lg-eng', 'english-1.pdf');
		const untagged = await plantUntagged(id);

		expect(
			await save(id, 'lg-eng', [
				{
					action: 'set_data',
					key: null,
					value: [{ ...(await itemOf(id, 'lg-eng')), original_file_name: 'english-2.pdf' }],
				},
			]),
		).toBe('ok');
		expect(await namesByLang(id)).toEqual({ none: ['untagged.pdf'], 'lg-eng': ['english-2.pdf'] });

		expect(
			await save(id, 'lg-eng', [{ action: 'update', id: 9, value: { ...untagged, lib_data: {} } }]),
		).toBe('request.invalid');
		expect((await namesByLang(id)).none).toEqual(['untagged.pdf']);
	}, 60000);

	test("an item id names ONE item across every language: set_data/insert naming another language's id are refused; a keyed id-less update never takes a sibling's id", async () => {
		const id = await mint();
		await upload(id, 'lg-spa', 'spanish-1.pdf');
		const spa = await itemOf(id, 'lg-spa');
		const before = await stored(id);
		expect(before).toHaveLength(1); // FLOOR

		// S3 #5 — the viewed language has NO item: the emit withholds nothing, so
		// entries[0] is the Spanish item; its edit, saved from English, is refused
		// (below), and an English upload creates English's own item
		expect((await editEntries(id, 'lg-eng')).map((item) => item.lang)).toEqual(['lg-spa']);
		expect(
			await save(id, 'lg-eng', [
				{ action: 'update', id: spa.id, value: { ...spa, lib_data: { drawn: 'from english' } } },
			]),
		).toBe('request.invalid');
		expect(await stored(id)).toEqual(before);

		// set_data in lg-eng carrying the Spanish item's id (S2 #1): refused, key unchanged
		expect(
			await save(id, 'lg-eng', [
				{
					action: 'set_data',
					key: null,
					value: [{ id: spa.id, original_file_name: 'english-1.pdf', files_info: [] }],
				},
			]),
		).toBe('request.invalid');
		expect(await stored(id)).toEqual(before);
		// insert naming it (S3 #10): refused, key unchanged
		expect(
			await save(id, 'lg-eng', [
				{
					action: 'insert',
					value: { id: spa.id, original_file_name: 'english-1.pdf', files_info: [] },
				},
			]),
		).toBe('request.invalid');
		expect(await stored(id)).toEqual(before);

		// keyed id-less update over a Spanish-only key (S2 #2/#3): the translation
		// rule (sibling id at that position) is NOT applied — English gets its own id
		const keyed = (name: string) => [
			{ action: 'update', id: null, key: 0, value: { original_file_name: name, files_info: [] } },
		];
		expect(await save(id, 'lg-eng', keyed('english-1.pdf'))).toBe('ok');
		const eng = await itemOf(id, 'lg-eng');
		expect(eng.id).not.toBe(spa.id);
		const ids = (await stored(id)).map((item) => item.id);
		expect(new Set(ids).size).toBe(ids.length);

		// again, with the English item stored: exactly one English item, its own id kept
		expect(await save(id, 'lg-eng', keyed('english-2.pdf'))).toBe('ok');
		const english = (await stored(id)).filter((item) => item.lang === 'lg-eng');
		expect(english).toHaveLength(1);
		expect(english[0]).toMatchObject({ id: eng.id, original_file_name: 'english-2.pdf' });
		expect(await itemOf(id, 'lg-spa')).toMatchObject({
			id: spa.id,
			original_file_name: 'spanish-1.pdf',
		});
	}, 60000);

	test("a remove of another language's item is refused; an id already SHARED across languages stays its own lane's", async () => {
		const id = await mint();
		await upload(id, 'lg-spa', 'spanish-1.pdf');
		await upload(id, 'lg-eng', 'english-1.pdf');
		const spa = await itemOf(id, 'lg-spa');
		const before = await stored(id);
		expect(before).toHaveLength(2); // FLOOR
		// S2 #2 — the entries[0] case: an English view removing the Spanish item
		expect(await save(id, 'lg-eng', [{ action: 'remove', id: spa.id }])).toBe('request.invalid');
		expect(await stored(id)).toEqual(before);
		// positive control (64d3891fbc S3 #1/#3): English removes its OWN item
		const eng = await itemOf(id, 'lg-eng');
		expect(await save(id, 'lg-eng', [{ action: 'remove', id: eng.id }])).toBe('ok');
		expect(await namesByLang(id)).toEqual({ 'lg-spa': ['spanish-1.pdf'] });

		// S3 #2 — a legacy lg-nolan-tagged item belongs to no language lane: removable from any
		const nolan = await mint();
		await upload(nolan, 'lg-eng', 'seed.pdf');
		await storeRaw(nolan, [
			{ id: 3, lang: 'lg-nolan', lib_data: null, files_info: [], original_file_name: 'nolan.pdf' },
			{
				id: 4,
				lang: 'lg-spa',
				lib_data: null,
				files_info: [],
				original_file_name: 'spanish-4.pdf',
			},
		]);
		expect(await save(nolan, 'lg-eng', [{ action: 'remove', id: 3 }])).toBe('ok');
		expect(await namesByLang(nolan)).toEqual({ 'lg-spa': ['spanish-4.pdf'] });

		// S2 #3 — a legacy key where Spanish and English SHARE id 5 (Spanish first)
		const shared = await mint();
		await upload(shared, 'lg-eng', 'seed.pdf'); // the row's media column
		await storeRaw(shared, [
			{
				id: 5,
				lang: 'lg-spa',
				lib_data: null,
				files_info: [],
				original_file_name: 'spanish-5.pdf',
			},
			{
				id: 5,
				lang: 'lg-eng',
				lib_data: null,
				files_info: [],
				original_file_name: 'english-5.pdf',
			},
		]);
		expect(await namesByLang(shared)).toEqual({
			'lg-spa': ['spanish-5.pdf'],
			'lg-eng': ['english-5.pdf'],
		}); // FLOOR
		// English's own item is saveable (update + set_data), tolerated as stored, never re-minted
		const english = { id: 5, files_info: [], lib_data: null };
		expect(
			await save(shared, 'lg-eng', [
				{ action: 'update', id: 5, value: { ...english, original_file_name: 'english-5b.pdf' } },
			]),
		).toBe('ok');
		expect(
			await save(shared, 'lg-eng', [
				{
					action: 'set_data',
					key: null,
					value: [{ ...english, original_file_name: 'english-5c.pdf' }],
				},
			]),
		).toBe('ok');
		expect(await namesByLang(shared)).toEqual({
			'lg-spa': ['spanish-5.pdf'],
			'lg-eng': ['english-5c.pdf'],
		});
		expect((await stored(shared)).map((item) => item.id)).toEqual([5, 5]);
		// a third language holds no item with that id: refused
		const sharedBefore = await stored(shared);
		expect(
			await save(shared, 'lg-fra', [
				{ action: 'update', id: 5, value: { ...english, original_file_name: 'french.pdf' } },
			]),
		).toBe('request.invalid');
		// a remove would delete the Spanish item too: refused
		expect(await save(shared, 'lg-eng', [{ action: 'remove', id: 5 }])).toBe('request.invalid');
		expect(await stored(shared)).toEqual(sharedBefore);
	}, 60000);

	test("leg B at the door: an update re-addressing the lane's item onto another language's id is refused", async () => {
		const id = await mint();
		await upload(id, 'lg-spa', 'spanish-1.pdf');
		await upload(id, 'lg-eng', 'english-1.pdf');
		const spa = await itemOf(id, 'lg-spa');
		const eng = await itemOf(id, 'lg-eng');
		const before = await stored(id);
		// the change names English's own id (the lane guard passes); its VALUE carries
		// Spanish's id — two languages under one id, a (lang, id) pair key would allow it
		expect(
			await save(id, 'lg-eng', [{ action: 'update', id: eng.id, value: { ...eng, id: spa.id } }]),
		).toBe('request.invalid_data');
		expect(await stored(id)).toEqual(before);
	}, 60000);

	test('leg B id-alone has no append-import or dataframe case to reach: an item-lane model refuses append, a dataframe is never an item lane', async () => {
		// the models whose translatable key is an item lane — every one refuses append import
		const itemLaneModels = allComponentModels()
			.map((descriptor) => descriptor.model)
			.filter((model) => isItemLaneKey(model, true));
		expect(itemLaneModels.length).toBeGreaterThanOrEqual(5); // FLOOR: the five media models
		for (const model of itemLaneModels)
			expect({ model, refuses: typeof getImportAppendPolicy(model) === 'object' }).toEqual({
				model,
				refuses: true,
			});
		// the dataframe merge's leg B site: its model is never an item lane
		expect(isItemLaneKey('component_dataframe', true)).toBe(false);

		// at the door: an append import on the translatable media key is refused before
		// any merge — the append-import write never carries an item-lane value
		const id = await mint();
		await upload(id, 'lg-spa', 'spanish-1.pdf');
		const spa = await itemOf(id, 'lg-spa');
		const before = await stored(id);
		const refused = await saveComponentData({
			componentTipo: TRANSLATABLE,
			sectionTipo: TRANSLATABLE_SECTION,
			sectionId: id,
			lang: 'lg-eng',
			changedData: [
				{
					action: 'set_data',
					key: null,
					value: [{ id: spa.id, original_file_name: 'english.pdf', files_info: [] }],
				},
			] as never,
			userId: USER_ID,
			appendImport: true,
		}).then(
			(result) => (result.ok ? 'ok' : `failed: ${result.message}`),
			(error: unknown) => (error as { code?: string }).code ?? String(error),
		);
		expect(refused).toBe('request.invalid_data');
		expect(await stored(id)).toEqual(before);
	}, 60000);

	test('leg B on an item lane keys the id ALONE; a lang-sliced class keeps the (lang, id) pair and its append', () => {
		const shared = [
			{ id: 5, lang: 'lg-spa' },
			{ id: 5, lang: 'lg-eng' },
		];
		expect(introducedDuplicateIds([shared[0]], shared, true)).toEqual(['5']);
		expect(introducedDuplicateIds([shared[0]], shared, false)).toHaveLength(0);
		// S3 #9: a translatable literal (lang-sliced CLASS) keeps the PHP append on
		// an id-less update; the per-lane monovalue replace is the item lanes' alone
		const literal = [{ id: 1, lang: 'lg-eng', value: 'a' }];
		expect(
			applyUpdate(
				literal,
				{ action: 'update', value: { value: 'b' } } as never,
				'lg-eng',
				true,
				false,
			),
		).toHaveLength(2);
		expect(
			applyUpdate(
				literal,
				{ action: 'update', value: { value: 'b' } } as never,
				'lg-eng',
				true,
				true,
			),
		).toHaveLength(1);
	});

	test('the untagged set-aside is scoped to value actions: clear empties it, remove addresses it', async () => {
		const removed = await mint();
		await upload(removed, 'lg-eng', 'english-1.pdf');
		await plantUntagged(removed);
		expect(await save(removed, 'lg-eng', [{ action: 'remove', id: 9 }])).toBe('ok');
		expect(await namesByLang(removed)).toEqual({ 'lg-eng': ['english-1.pdf'] });

		const cleared = await mint();
		await upload(cleared, 'lg-eng', 'english-1.pdf');
		await plantUntagged(cleared);
		expect(await save(cleared, 'lg-eng', [{ action: 'clear' }])).toBe('ok');
		expect(await stored(cleared)).toHaveLength(0);
	}, 60000);

	test("a doorless (lg-nolan) save is filed in the request's data language, never lg-nolan", async () => {
		const id = await mint();
		const lang = currentDataLang();
		expect(lang).not.toBe('lg-nolan'); // FLOOR
		expect(
			await save(id, 'lg-nolan', [
				{
					action: 'set_data',
					key: null,
					value: [{ original_file_name: 'doorless.pdf', files_info: [] }],
				},
			]),
		).toBe('ok');
		expect((await visibleRows(id)).map((row) => row.lang)).toEqual([lang]);
		expect(await namesByLang(id)).toEqual({ [lang]: ['doorless.pdf'] });
	}, 60000);

	test('a lang-less save request resolves to the data language for a translatable media key, lg-nolan otherwise', async () => {
		expect(await saveRequestLang(TRANSLATABLE, undefined)).toBe(currentDataLang());
		expect(await saveRequestLang(IMAGE, undefined)).toBe('lg-nolan');
		expect(await saveRequestLang(TRANSLATABLE, 'lg-spa')).toBe('lg-spa');
	});

	test('propagate: an English replace leaves the Spanish item; the run reverts English only; add is refused', async () => {
		const id = await mint();
		await upload(id, 'lg-eng', 'english-1.pdf');
		await upload(id, 'lg-spa', 'spanish-1.pdf');

		const replaceRun = await propagate(id, 'replace', [
			{
				lang: 'lg-eng',
				original_file_name: 'english-propagated.pdf',
				files_info: [],
				lib_data: null,
			},
		]);
		expect(await namesByLang(id)).toEqual({
			'lg-eng': ['english-propagated.pdf'],
			'lg-spa': ['spanish-1.pdf'],
		});
		const runRows = (await visibleRows(id)).filter((row) => Number(row.bulk) === replaceRun);
		expect(runRows.map((row) => row.lang)).toEqual(['lg-eng']);

		await bulkRevert(replaceRun);
		expect(await namesByLang(id)).toEqual({
			'lg-eng': ['english-1.pdf'],
			'lg-spa': ['spanish-1.pdf'],
		});

		// the region is the LANE (isLangSlicedKey): a replace by the English item
		// itself changes nothing — no write, no run row. A whole-key region
		// ([eng, spa] ≠ [eng]) would write it (S2 #3).
		const before = (await visibleRows(id)).length;
		const noopRun = await propagate(id, 'replace', [await itemOf(id, 'lg-eng')]);
		expect((await visibleRows(id)).filter((row) => Number(row.bulk) === noopRun)).toEqual([]);
		expect((await visibleRows(id)).length).toBe(before);

		// add: a media model is mono-value — the tool refuses it (its own law), nothing written
		const handler = await propagateHandler();
		const refused = await handler({
			principal: await resolvePrincipal(USER_ID),
			userId: USER_ID,
			background: false,
			options: {
				section_tipo: TRANSLATABLE_SECTION,
				component_tipo: TRANSLATABLE,
				action: 'add',
				lang: 'lg-eng',
				total: 1,
				propagate_data_value: [{ lang: 'lg-eng', original_file_name: 'x.pdf', files_info: [] }],
				sqo: {
					section_tipo: [TRANSLATABLE_SECTION],
					filter_by_locators: [{ section_tipo: TRANSLATABLE_SECTION, section_id: String(id) }],
				},
			},
		} as ToolActionContext).then(
			() => 'ran',
			(error: unknown) => (error as { code?: string }).code ?? String(error),
		);
		expect(refused).toBe('request.invalid_options');
		expect(await namesByLang(id)).toEqual({
			'lg-eng': ['english-1.pdf'],
			'lg-spa': ['spanish-1.pdf'],
		});
	}, 60000);
});
