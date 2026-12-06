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
import { sql } from '../../src/core/db/postgres.ts';
import { readStoredMediaItems } from '../../src/core/media/tool_support.ts';
import { persistUploadedMedia } from '../../src/core/media/tools/files_info_persist.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { currentDataLang } from '../../src/core/resolve/request_lang.ts';
import { readComponentData } from '../../src/core/section/read.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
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
		// a TS-era lang-less upload's item (uploads name a language since this change)
		await assertTestDatabase('media_translatable_save_native: untagged item');
		const table = mustGet(await getMatrixTableFromTipo(TRANSLATABLE_SECTION), 'the matrix table');
		const untagged = { id: 9, lib_data: null, files_info: [], original_file_name: 'untagged.pdf' };
		await sql.unsafe(
			`UPDATE ${table} SET media = jsonb_set(media, ARRAY[$1], (media->$1) || $2::text::jsonb)
			  WHERE section_tipo = $3 AND section_id = $4`,
			[TRANSLATABLE, JSON.stringify([untagged]), TRANSLATABLE_SECTION, id],
		);
		expect((await namesByLang(id)).none).toEqual(['untagged.pdf']); // FLOOR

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
