/**
 * A TRANSLATABLE MEDIA KEY HAS ONE HISTORY LANE PER LANGUAGE (owner ruling
 * 2026-12-06, review fold 679979e65a #10 — closes the WC Open line "translatable
 * media lose other languages' items").
 *
 * A translatable media component (test3205, component_pdf, on test3202) stores
 * one item per language, each tagged with its `lang`. Its history, its restore
 * and its component save are cut by that tag, like any language-sliced value —
 * an English restore or save never touches the Spanish item:
 *
 *   1. UPLOAD DOOR: eng-1, spa-1, eng-2 write three rows in their own lanes
 *      (lg-eng, lg-spa, lg-eng), each holding only its language's item; the
 *      lg-eng restore of eng-1 leaves the key holding eng-1 + spa-1, and the
 *      Spanish file on disk is untouched;
 *   2. THE PANEL: each language's timeline lists its own rows (and not the
 *      other language's); the preview serves the row's own language item;
 *   3. COMPONENT SAVE DOOR: a set_data in lg-spa replaces the Spanish item only,
 *      filed under lg-spa; the English item survives;
 *   4. HISTORICAL ROWS: a row recorded before the lanes (tagged lg-nolan,
 *      holding EVERY language's item — the shape every earlier upload wrote)
 *      still restores: in lg-eng it puts back its English item and leaves the
 *      live Spanish item as it is; it is listed in each language's timeline;
 *      In the real order (pre-lane rows OLDER than every lane row): the list's
 *      value cell of a pre-lane row shows its own language's item, the key's
 *      value AS OF it (componentValueAsOf — a frame target's child) is the
 *      whole key it recorded, a later lane row wins only for its language, and
 *      an EMPTIED pre-lane row restores "empty" in the asking language only;
 *   5. a NON-translatable media key (test99 on test3) keeps ONE lane, lg-nolan,
 *      listed in every language's timeline;
 *   6. a lang-less upload of a translatable key lands in the request's data
 *      language (never lg-nolan);
 *   7. BULK REVERT: a run that uploaded English only reverts English only — a
 *      Spanish upload made after the run stays; a run recorded BEFORE the lanes
 *      (lg-nolan whole-key pair) is replayed whole, as it was written.
 *
 * Scratch: test3202 / test3 records torn down with their TM rows, the dd800 run
 * and revert records swept; the planted Spanish file lives in the marked suite
 * media root and is removed after.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../../src/config/config.ts';
import { keyLaneLaw } from '../../src/core/components/registry.ts';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { readStoredMediaItems } from '../../src/core/media/tool_support.ts';
import { persistUploadedMedia } from '../../src/core/media/tools/files_info_persist.ts';
import { readTimeMachineData, tmReadSource } from '../../src/core/resolve/read_tm.ts';
import { currentDataLang, runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import { readComponentData } from '../../src/core/section/read.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { componentValueAsOf } from '../../src/core/tm_record/lane_state.ts';
import { toolTimeMachineBulkRevert } from '../../tools/tool_time_machine/server/bulk_revert.ts';
import { toolTimeMachineApplyValue } from '../../tools/tool_time_machine/server/tool_time_machine.ts';
import {
	countActivityRows,
	countRecordActivityRows,
	sweepActivityRows,
	sweepRecordActivityRows,
} from '../helpers/activity_rows.ts';
import { insertLegacyBulkRow } from '../helpers/legacy_bulk_run.ts';

/** test3205 — the suite's translatable media component (component_pdf), on test3202. */
const TRANSLATABLE = 'test3205';
const TRANSLATABLE_SECTION = 'test3202';
/** test99 — the playground's NON-translatable image component, on test3. */
const IMAGE = 'test99';
const SECTION = 'test3';
const USER_ID = -1;
const scratch: { sectionTipo: string; id: number }[] = [];
const planted: string[] = [];
/** dd800 run + revert records (swept with their TM rows). */
const runs: number[] = [];

interface TmRow {
	id: number;
	lang: string | null;
	data: unknown;
}

interface MediaItem {
	id?: number;
	lang?: string;
	original_file_name?: string;
}

async function mint(sectionTipo: string): Promise<number> {
	const id = await createSectionRecord(sectionTipo, USER_ID);
	scratch.push({ sectionTipo, id });
	return id;
}

async function upload(
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
	lang: string | null,
	name: string,
	bulkProcessId: number | null = null,
): Promise<void> {
	await persistUploadedMedia({
		sectionTipo,
		sectionId,
		componentTipo,
		lang,
		audit: { userId: USER_ID, bulkProcessId },
		filesInfo: [],
		originalFileName: name,
		originalNormalizedName: `${componentTipo}_${sectionTipo}_${sectionId}.pdf`,
	});
}

async function visibleRows(sectionTipo: string, sectionId: number, tipo: string): Promise<TmRow[]> {
	return (await sql.unsafe(
		`SELECT id, lang, data FROM matrix_time_machine
		  WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3 AND tm_role IS NULL
		  ORDER BY id`,
		[sectionTipo, sectionId, tipo],
	)) as TmRow[];
}

/** The stored items' file names by language: `{ 'lg-eng': ['english-1.pdf'], … }`. */
async function namesByLang(
	sectionTipo: string,
	sectionId: number,
	tipo: string,
): Promise<Record<string, string[]>> {
	const out: Record<string, string[]> = {};
	for (const item of (await readStoredMediaItems(sectionTipo, sectionId, tipo)) as MediaItem[]) {
		const lang = item.lang ?? 'none';
		out[lang] = [...(out[lang] ?? []), item.original_file_name ?? '?'];
	}
	return out;
}

/** The file names a TM row's data holds. */
function rowNames(row: TmRow | undefined): string[] {
	const data = Array.isArray(row?.data) ? (row?.data as MediaItem[]) : [];
	return data.map((item) => item.original_file_name ?? '?');
}

async function applyValue(
	sectionTipo: string,
	sectionId: number,
	tipo: string,
	lang: string,
	matrixId: number,
): Promise<void> {
	const response = (await toolTimeMachineApplyValue({
		principal: await resolvePrincipal(USER_ID),
		userId: USER_ID,
		options: { section_tipo: sectionTipo, section_id: sectionId, tipo, lang, matrix_id: matrixId },
		background: false,
	} as never)) as { ok?: boolean };
	expect(response.ok, JSON.stringify(response)).toBe(true);
}

/** The TM row ids the panel lists for one component in one language's timeline. */
async function listed(
	sectionTipo: string,
	sectionId: number,
	tipo: string,
	lang: string,
): Promise<number[]> {
	const sqo = {
		// the component's own lang on the locator — the client's per-component timeline
		filter_by_locators: [{ section_tipo: sectionTipo, section_id: sectionId, tipo, lang }],
		limit: 50,
		offset: 0,
	};
	const { data } = await readTimeMachineData({ sqo, source: { lang } } as never);
	return ((data[0] as { entries?: { section_id: number }[] }).entries ?? [])
		.map((entry) => Number(entry.section_id))
		.sort((a, b) => a - b);
}

/** The dd15 context's `tm_main` of the tool's history read of `tipo`, asked in lg-spa. */
async function tmMain(sectionTipo: string, sectionId: number, tipo: string): Promise<unknown> {
	const buildContext = tmReadSource.buildContext;
	expect(buildContext).toBeDefined();
	const context = await runWithRequestLangs(
		{ applicationLang: 'lg-spa', dataLang: 'lg-spa' },
		async () =>
			(buildContext as NonNullable<typeof buildContext>)(
				{
					action: 'read',
					source: { tipo: 'dd15', section_tipo: 'dd15', lang: 'lg-spa', mode: 'list' },
					sqo: {
						section_tipo: ['dd15'],
						filter_by_locators: [
							{ section_tipo: sectionTipo, section_id: sectionId, tipo, lang: 'lg-spa' },
						],
					},
				} as never,
				await resolvePrincipal(USER_ID),
			),
	);
	return (context as { tipo?: string; tm_main?: unknown }[]).find((entry) => entry.tipo === 'dd15')
		?.tm_main;
}

/** The preview pane's answer for one TM row in one language. */
async function preview(
	sectionTipo: string,
	sectionId: number,
	tipo: string,
	lang: string,
	matrixId: number,
): Promise<string> {
	return JSON.stringify(
		await readComponentData({
			source: {
				tipo,
				section_tipo: sectionTipo,
				section_id: sectionId,
				lang,
				data_source: 'tm',
				matrix_id: matrixId,
			},
		} as never),
	);
}

/** The list's value cell of row `rowId` (the component column), read in `lang`. */
async function listCell(
	sectionTipo: string,
	sectionId: number,
	tipo: string,
	lang: string,
	rowId: number,
): Promise<string> {
	const { data } = await readTimeMachineData({
		sqo: {
			filter_by_locators: [{ section_tipo: sectionTipo, section_id: sectionId, tipo, lang }],
			limit: 50,
			offset: 0,
		},
		source: { lang },
		show: { ddo_map: [{ tipo, section_tipo: 'dd15' }] },
	} as never);
	const cells = (data as { tipo?: string; section_id?: number }[]).filter(
		(item) => item.tipo === tipo && Number(item.section_id) === rowId,
	);
	return JSON.stringify(cells);
}

/** files_info entries the media LIST cell projects (one per list quality), named `stem`. */
function listedFiles(stem: string): Record<string, unknown>[] {
	return (mediaTypeOf('component_pdf')?.listQualities ?? []).map((quality) => ({
		quality,
		file_exist: true,
		file_name: `${stem}.pdf`,
		extension: 'pdf',
	}));
}

/** A pre-lane row: lg-nolan, the WHOLE key (every language's item). */
async function insertPreLaneRow(sectionId: number, items: unknown[]): Promise<number> {
	return insertLegacyBulkRow({
		sectionTipo: TRANSLATABLE_SECTION,
		sectionId,
		tipo: TRANSLATABLE,
		lang: 'lg-nolan',
		bulkId: null,
		timestamp: '2026-07-01 10:00:00',
		data: items,
	});
}

/** The file names of a value, by language. */
function valueNames(value: unknown): Record<string, string[]> {
	const out: Record<string, string[]> = {};
	for (const entry of (Array.isArray(value) ? value : []) as MediaItem[]) {
		const lang = entry.lang ?? 'none';
		out[lang] = [...(out[lang] ?? []), entry.original_file_name ?? '?'];
	}
	return out;
}

/** size:mtime:sha256 of one file. */
function fingerprint(path: string): string {
	const stat = statSync(path);
	return `${stat.size}:${stat.mtimeMs}:${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
}

/** A dd800 run record (a bulk run's id). */
async function mintRun(): Promise<number> {
	const id = await createSectionRecord('dd800', USER_ID);
	runs.push(id);
	return id;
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

/** A media item of the shape the upload stores. */
function item(id: number, lang: string, name: string): MediaItem & Record<string, unknown> {
	return { id, lang, lib_data: null, files_info: [], original_file_name: name };
}

afterAll(async () => {
	for (const path of planted) rmSync(path, { force: true });
	for (const id of runs) {
		await deleteSectionRecord('dd800', id, USER_ID);
		await sql.unsafe(
			"DELETE FROM matrix_time_machine WHERE section_tipo = 'dd800' AND section_id = $1",
			[id],
		);
	}
	for (const { sectionTipo, id } of scratch) {
		await deleteSectionRecord(sectionTipo, id, USER_ID);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[sectionTipo, id],
		);
	}
	// the NEW / SAVE / DELETE activity rows of every scratch record, and zero residue
	const bySection = new Map<string, number[]>([['dd800', runs]]);
	for (const { sectionTipo, id } of scratch)
		bySection.set(sectionTipo, [...(bySection.get(sectionTipo) ?? []), id]);
	for (const [sectionTipo, ids] of bySection) {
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
	for (const path of planted) expect(existsSync(path)).toBe(false);
});

describe('a translatable media key has one history lane per language', () => {
	test('upload door: each upload its own language lane; an English restore leaves the Spanish item and file untouched', async () => {
		const id = await mint(TRANSLATABLE_SECTION);
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', 'english-1.pdf');
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-spa', 'spanish-1.pdf');
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', 'english-2.pdf');

		const rows = await visibleRows(TRANSLATABLE_SECTION, id, TRANSLATABLE);
		expect(rows.map((row) => row.lang)).toEqual(['lg-eng', 'lg-spa', 'lg-eng']);
		expect(rowNames(rows[0])).toEqual(['english-1.pdf']);
		expect(rowNames(rows[1])).toEqual(['spanish-1.pdf']);
		expect(rowNames(rows[2])).toEqual(['english-2.pdf']);

		// the Spanish upload's file (the translatable identifier carries `_lg-spa`)
		const spanishFile = join(
			config.media.rootPath as string,
			'pdf',
			'original',
			String(Math.floor(id / 1000) * 1000),
			`${TRANSLATABLE}_${TRANSLATABLE_SECTION}_${id}_lg-spa.pdf`,
		);
		mkdirSync(dirname(spanishFile), { recursive: true });
		writeFileSync(spanishFile, '%PDF-1.4 spanish-1\n');
		planted.push(spanishFile);
		const before = fingerprint(spanishFile);

		await applyValue(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', Number(rows[0]?.id));
		expect(await namesByLang(TRANSLATABLE_SECTION, id, TRANSLATABLE)).toEqual({
			'lg-eng': ['english-1.pdf'],
			'lg-spa': ['spanish-1.pdf'],
		});
		expect(fingerprint(spanishFile)).toBe(before);
		// the restore is history in the English lane
		const after = await visibleRows(TRANSLATABLE_SECTION, id, TRANSLATABLE);
		expect(after).toHaveLength(4);
		expect(after[3]?.lang).toBe('lg-eng');
		expect(rowNames(after[3])).toEqual(['english-1.pdf']);
	}, 60000);

	test("the panel: each language's timeline lists its own rows; the preview serves the row's own item", async () => {
		const id = await mint(TRANSLATABLE_SECTION);
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', 'english-1.pdf');
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-spa', 'spanish-1.pdf');
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', 'english-2.pdf');
		const ids = (await visibleRows(TRANSLATABLE_SECTION, id, TRANSLATABLE)).map((row) =>
			Number(row.id),
		);
		expect(ids).toHaveLength(3); // FLOOR

		expect(await listed(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng')).toEqual([
			ids[0] as number,
			ids[2] as number,
		]);
		expect(await listed(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-spa')).toEqual([
			ids[1] as number,
		]);
		// the dd15 context states the lane law the client follows (language selector,
		// restore confirm): sliced for the translatable media key, one lane otherwise
		expect(await tmMain(TRANSLATABLE_SECTION, id, TRANSLATABLE)).toEqual({
			tipo: TRANSLATABLE,
			lang_sliced: true,
		});
		expect(await tmMain(SECTION, id, IMAGE)).toEqual({ tipo: IMAGE, lang_sliced: false });

		const first = await preview(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', ids[0] as number);
		expect(first).toContain('english-1.pdf');
		expect(first).not.toContain('english-2.pdf');
		const spanish = await preview(
			TRANSLATABLE_SECTION,
			id,
			TRANSLATABLE,
			'lg-spa',
			ids[1] as number,
		);
		expect(spanish).toContain('spanish-1.pdf');
	}, 60000);

	test('component save door: a Spanish set_data replaces the Spanish item only, filed under lg-spa', async () => {
		const id = await mint(TRANSLATABLE_SECTION);
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', 'english-1.pdf');
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-spa', 'spanish-1.pdf');
		const spanishItem = (
			(await readStoredMediaItems(TRANSLATABLE_SECTION, id, TRANSLATABLE)) as MediaItem[]
		).find((item) => item.lang === 'lg-spa');
		expect(spanishItem?.original_file_name).toBe('spanish-1.pdf'); // FLOOR

		const saved = await saveComponentData({
			componentTipo: TRANSLATABLE,
			sectionTipo: TRANSLATABLE_SECTION,
			sectionId: id,
			lang: 'lg-spa',
			changedData: [
				{
					action: 'set_data',
					key: null,
					value: [{ ...spanishItem, original_file_name: 'spanish-renamed.pdf' }],
				},
			],
			userId: USER_ID,
		});
		expect(saved.ok, saved.message).toBe(true);
		expect(await namesByLang(TRANSLATABLE_SECTION, id, TRANSLATABLE)).toEqual({
			'lg-eng': ['english-1.pdf'],
			'lg-spa': ['spanish-renamed.pdf'],
		});
		const rows = await visibleRows(TRANSLATABLE_SECTION, id, TRANSLATABLE);
		const last = rows[rows.length - 1];
		expect(last?.lang).toBe('lg-spa');
		expect(rowNames(last)).toEqual(['spanish-renamed.pdf']);
	}, 60000);

	test('historical rows: an lg-nolan whole-key row restores its own language only, and is listed in every language', async () => {
		const id = await mint(TRANSLATABLE_SECTION);
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', 'english-new.pdf');
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-spa', 'spanish-new.pdf');
		// The shape every earlier media row has: tagged lg-nolan, EVERY language's item.
		const legacy = [
			{
				id: 1,
				lang: 'lg-eng',
				lib_data: null,
				files_info: [],
				original_file_name: 'english-old.pdf',
			},
			{
				id: 2,
				lang: 'lg-spa',
				lib_data: null,
				files_info: [],
				original_file_name: 'spanish-old.pdf',
			},
		];
		const inserted = (await sql.unsafe(
			`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
			 VALUES ($1, $2, $3, 'lg-nolan', '2026-07-01 10:00:00', -1, $4::text::jsonb)
			 RETURNING id`,
			[id, TRANSLATABLE_SECTION, TRANSLATABLE, JSON.stringify(legacy)],
		)) as { id: number }[];
		const legacyId = Number(inserted[0]?.id);

		expect(await listed(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng')).toContain(legacyId);
		expect(await listed(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-spa')).toContain(legacyId);
		const shown = await preview(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', legacyId);
		expect(shown).toContain('english-old.pdf');

		await applyValue(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', legacyId);
		expect(await namesByLang(TRANSLATABLE_SECTION, id, TRANSLATABLE)).toEqual({
			'lg-eng': ['english-old.pdf'],
			'lg-spa': ['spanish-new.pdf'],
		});
		await applyValue(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-spa', legacyId);
		expect(await namesByLang(TRANSLATABLE_SECTION, id, TRANSLATABLE)).toEqual({
			'lg-eng': ['english-old.pdf'],
			'lg-spa': ['spanish-old.pdf'],
		});
	}, 60000);

	test('historical rows in the real order: list cell, value as of, emptied row', async () => {
		const id = await mint(TRANSLATABLE_SECTION);
		const preLane = await insertPreLaneRow(id, [
			{ ...item(1, 'lg-eng', 'english-old.pdf'), files_info: listedFiles('english-old-file') },
			{ ...item(2, 'lg-spa', 'spanish-old.pdf'), files_info: listedFiles('spanish-old-file') },
		]);
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', 'english-new.pdf');
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-spa', 'spanish-new.pdf');
		const laneRows = (await visibleRows(TRANSLATABLE_SECTION, id, TRANSLATABLE)).filter(
			(row) => row.lang !== 'lg-nolan',
		);
		expect(laneRows.map((row) => row.lang)).toEqual(['lg-eng', 'lg-spa']); // FLOOR

		// the list's value cell of the pre-lane row (the media list projects files_info):
		// its English item only
		const cell = await listCell(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', preLane);
		expect(cell).toContain('english-old-file');
		expect(cell).not.toContain('spanish-old-file');

		// the key AS OF a bound (a frame target's child): the pre-lane row is the whole key…
		const coords = {
			sectionTipo: TRANSLATABLE_SECTION,
			sectionId: id,
			componentTipo: TRANSLATABLE,
		};
		const law = keyLaneLaw('component_pdf', true);
		const live = await readStoredMediaItems(TRANSLATABLE_SECTION, id, TRANSLATABLE);
		const atPreLane = await componentValueAsOf(coords, live, preLane, law);
		expect(valueNames(atPreLane.value)).toEqual({
			'lg-eng': ['english-old.pdf'],
			'lg-spa': ['spanish-old.pdf'],
		});
		// a live language history never recorded (an import with the time machine
		// off) that the whole-key row does not carry was EMPTY as of it
		const unrecorded = [...(live as unknown[]), item(9, 'lg-fra', 'french-unrecorded.pdf')];
		const withFrench = await componentValueAsOf(coords, unrecorded, preLane, law);
		expect(valueNames(withFrench.value)).toEqual({
			'lg-eng': ['english-old.pdf'],
			'lg-spa': ['spanish-old.pdf'],
		});
		// …and a later lane row wins for its language only
		const atEnglish = await componentValueAsOf(coords, live, Number(laneRows[0]?.id), law);
		expect(valueNames(atEnglish.value)).toEqual({
			'lg-eng': ['english-new.pdf'],
			'lg-spa': ['spanish-old.pdf'],
		});

		// restoring the pre-lane row in lg-eng: English old, Spanish live
		await applyValue(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', preLane);
		expect(await namesByLang(TRANSLATABLE_SECTION, id, TRANSLATABLE)).toEqual({
			'lg-eng': ['english-old.pdf'],
			'lg-spa': ['spanish-new.pdf'],
		});

		// an EMPTIED pre-lane row (every file deleted) restores "empty" in the asking language only
		const emptied = await insertPreLaneRow(id, []);
		await applyValue(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-spa', emptied);
		expect(await namesByLang(TRANSLATABLE_SECTION, id, TRANSLATABLE)).toEqual({
			'lg-eng': ['english-old.pdf'],
		});
	}, 60000);

	test("a pre-lane row without the asking language's item is that language EMPTY, never frames-only (RCZ-077)", async () => {
		const id = await mint(TRANSLATABLE_SECTION);
		// The normal pre-lane shape of a key only one language had then: Spanish only.
		const preLane = await insertPreLaneRow(id, [item(1, 'lg-spa', 'spanish-old.pdf')]);
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', 'english-new.pdf');
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-spa', 'spanish-new.pdf');
		expect(await namesByLang(TRANSLATABLE_SECTION, id, TRANSLATABLE)).toEqual({
			'lg-eng': ['english-new.pdf'],
			'lg-spa': ['spanish-new.pdf'],
		}); // FLOOR

		// previewed in English: English was empty then — never the live English item
		const shown = await preview(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', preLane);
		expect(shown).not.toContain('english-new.pdf');
		// restored in English: English emptied, Spanish live untouched (it was a silent no-op)
		await applyValue(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', preLane);
		expect(await namesByLang(TRANSLATABLE_SECTION, id, TRANSLATABLE)).toEqual({
			'lg-spa': ['spanish-new.pdf'],
		});
	}, 60000);

	test('a NON-translatable media key keeps ONE lane, lg-nolan, listed in every language', async () => {
		const id = await mint(SECTION);
		await upload(SECTION, id, IMAGE, null, 'first.jpg');
		await upload(SECTION, id, IMAGE, null, 'second.jpg');
		const rows = await visibleRows(SECTION, id, IMAGE);
		expect(rows.map((row) => row.lang)).toEqual(['lg-nolan', 'lg-nolan']);
		const ids = rows.map((row) => Number(row.id));
		expect(await listed(SECTION, id, IMAGE, 'lg-eng')).toEqual(ids);
		expect(await listed(SECTION, id, IMAGE, 'lg-spa')).toEqual(ids);
		await applyValue(SECTION, id, IMAGE, 'lg-eng', ids[0] as number);
		expect(await namesByLang(SECTION, id, IMAGE)).toEqual({ none: ['first.jpg'] });
	}, 60000);

	test("a lang-less upload of a translatable key is filed in the request's data language", async () => {
		const id = await mint(TRANSLATABLE_SECTION);
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, null, 'langless.pdf');
		const lang = currentDataLang();
		expect(lang).not.toBe('lg-nolan'); // FLOOR
		const rows = await visibleRows(TRANSLATABLE_SECTION, id, TRANSLATABLE);
		expect(rows.map((row) => row.lang)).toEqual([lang]);
		expect(await namesByLang(TRANSLATABLE_SECTION, id, TRANSLATABLE)).toEqual({
			[lang]: ['langless.pdf'],
		});
	}, 60000);

	test('bulk revert: an English-only run reverts English only; a later Spanish upload stays', async () => {
		const id = await mint(TRANSLATABLE_SECTION);
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', 'english-1.pdf');
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-spa', 'spanish-1.pdf');
		const run = await mintRun();
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-eng', 'english-run.pdf', run);
		await upload(TRANSLATABLE_SECTION, id, TRANSLATABLE, 'lg-spa', 'spanish-later.pdf');
		expect(await namesByLang(TRANSLATABLE_SECTION, id, TRANSLATABLE)).toEqual({
			'lg-eng': ['english-run.pdf'],
			'lg-spa': ['spanish-later.pdf'],
		}); // FLOOR

		await bulkRevert(run);
		expect(await namesByLang(TRANSLATABLE_SECTION, id, TRANSLATABLE)).toEqual({
			'lg-eng': ['english-1.pdf'],
			'lg-spa': ['spanish-later.pdf'],
		});
	}, 60000);

	test('bulk revert: a run recorded before the lanes (lg-nolan whole-key pair) is replayed whole', async () => {
		const id = await mint(TRANSLATABLE_SECTION);
		const run = await mintRun();
		// the live key the pre-lane run left: BOTH languages replaced — so a replay of one
		// language only (or of the asking one) leaves a -run item behind
		for (const live of [
			item(1, 'lg-eng', 'english-run.pdf'),
			item(2, 'lg-spa', 'spanish-run.pdf'),
		]) {
			const saved = await saveComponentData({
				componentTipo: TRANSLATABLE,
				sectionTipo: TRANSLATABLE_SECTION,
				sectionId: id,
				lang: live.lang as string,
				changedData: [{ action: 'set_data', key: null, value: [live] }],
				userId: USER_ID,
				saveTm: false,
			});
			expect(saved.ok, saved.message).toBe(true);
		}
		const at = {
			sectionTipo: TRANSLATABLE_SECTION,
			sectionId: id,
			tipo: TRANSLATABLE,
			lang: 'lg-nolan',
		};
		await insertLegacyBulkRow({
			...at,
			bulkId: null,
			timestamp: '2026-07-01 10:00:00',
			data: [item(1, 'lg-eng', 'english-old.pdf'), item(2, 'lg-spa', 'spanish-old.pdf')],
		});
		await insertLegacyBulkRow({
			...at,
			bulkId: run,
			timestamp: '2026-07-01 11:00:00',
			data: [item(1, 'lg-eng', 'english-run.pdf'), item(2, 'lg-spa', 'spanish-run.pdf')],
		});

		await bulkRevert(run);
		expect(await namesByLang(TRANSLATABLE_SECTION, id, TRANSLATABLE)).toEqual({
			'lg-eng': ['english-old.pdf'],
			'lg-spa': ['spanish-old.pdf'],
		});
	}, 60000);
});
