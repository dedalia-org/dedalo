/**
 * THE UPLOAD WRITE-BACK IS A USER EDIT (owner ruling 2026-12-06).
 *
 * `persistUploadedMedia` records what a person uploaded (the name keys, the
 * item it may create), so it writes the save path's Time Machine row — the
 * run's undo-log pair inside a run (gated in tool_import_files_bounds_native /
 * tool_numisdata_acquisition_commit_native / tool_import_zotero_native), a plain
 * visible row with `bulk_process_id` null outside one — AND carries every other
 * save obligation, through the record chokepoint (files_info_persist.ts
 * writeAuditedItems → persistRecordKeys). This gate is the OUTSIDE-a-run half:
 *
 *   1. every upload writes ONE visible row, author = the uploader, bulk null;
 *   2. the panel's list (readTimeMachineData, per-component locator) lists them,
 *      its count twin agrees, and the preview (readComponentData data_source
 *      'tm') serves EACH ROW'S OWN upload, never the live one;
 *   3. apply_value of the FIRST upload's row restores that item — a well-formed
 *      stored media item (files_info array + the v1 name keys), audited by its
 *      own row — and touches no file (every file of the record: same names,
 *      sizes, mtimes and bytes): a restore puts back the record's account of the
 *      upload, never bytes;
 *   4. the save obligations: the record's dd197 (modified by) / dd201 (modified
 *      date) stamped by the upload, the save event fanned out for its section and
 *      the RAG index request for its record (on a record no observer writes),
 *      and the observer obligation declared — a server observer of the media
 *      component is dispatched after COMMIT (zzmup: a refresh_data observer on the
 *      same record, observer_refresh_data_native's perform, empties its value);
 *   5. a TRANSLATABLE media component (test3205 on test3202) has one lane PER
 *      LANGUAGE (WC-2026-12-06-translatable-media-lanes, closing the Open line
 *      of WC-2026-12-06-import-files-bulk-run): each upload's row is filed in
 *      its language and holds only that language's items, and restoring an
 *      English row puts back English only — the later Spanish item and its
 *      file are untouched. (Until that fix this leg pinned the KNOWN GAP: one
 *      lg-nolan whole-key lane, the Spanish item dropped by an English restore.)
 *      The full lane contract: media_translatable_lanes_native.
 *
 * Scratch: test3 / test3202 records and the zzmup situation, torn down with
 * their TM rows; planted files live in the marked suite media root.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../../src/config/config.ts';
import { AUDIT_TIPOS } from '../../src/core/concepts/section.ts';
import { deleteTldNodes, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { readStoredMediaItems } from '../../src/core/media/tool_support.ts';
import { persistUploadedMedia } from '../../src/core/media/tools/files_info_persist.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { countTimeMachineData, readTimeMachineData } from '../../src/core/resolve/read_tm.ts';
import { readComponentData } from '../../src/core/section/read.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { awaitObligationDrains } from '../../src/core/section_record/obligation_ledger.ts';
import {
	type RagRecordEvent,
	registeredRagRecordHook,
	registerRagRecordHook,
	registerSectionDataListener,
	unregisterSectionDataListener,
} from '../../src/core/section_record/save_event.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { toolTimeMachineApplyValue } from '../../tools/tool_time_machine/server/tool_time_machine.ts';
import {
	countActivityRows,
	countRecordActivityRows,
	countScratchSectionActivityRows,
	sweepActivityRows,
	sweepRecordActivityRows,
	sweepScratchSectionActivityRows,
} from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import { cleanScratchTipo } from '../helpers/test_data.ts';

const SECTION = 'test3';
/** test99 — the playground's image component (non-translatable: item id 1). */
const IMAGE = 'test99';
/** test3205 — the suite's ONE translatable media component (component_pdf), on test3202. */
const TRANSLATABLE = 'test3205';
const TRANSLATABLE_SECTION = 'test3202';
const USER_ID = -1;
/**
 * The UPLOADER — deliberately NOT -1 (RCY-423): -1 is root's id AND the system
 * actor's, so a writer that stamped the system actor instead of the uploader
 * passed every leg while the uploads were made as root. A distinct positive id
 * (no user record is needed: an audit locator may dangle) makes "author = the
 * uploader" a claim that can go red.
 */
const UPLOADER_ID = 942_301;
const TABLE = 'matrix_test';
const scratch: { sectionTipo: string; id: number }[] = [];
const planted: string[] = [];

// The observer situation (write_obligations_native's DATA-29 shape, on a media key).
const TLD = 'zzmup';
const OBS_SECTION = `${TLD}1`;
const OBS_IMAGE = `${TLD}2`; // component_image, observed by CLEARED
/** component_input_text on the same section: a refresh_data observer of OBS_IMAGE (empty_data on_empty — PHP's effective 'always'). */
const CLEARED = `${TLD}3`;

interface TmRow {
	id: number;
	user_id: number | null;
	bulk_process_id: number | null;
	lang: string | null;
	data: unknown;
}

async function visibleRows(sectionTipo: string, sectionId: number, tipo: string): Promise<TmRow[]> {
	return (await sql.unsafe(
		`SELECT id, user_id, bulk_process_id, lang, data FROM matrix_time_machine
		  WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3 AND tm_role IS NULL
		  ORDER BY id`,
		[sectionTipo, sectionId, tipo],
	)) as TmRow[];
}

async function upload(
	at: { sectionTipo: string; sectionId: number; componentTipo: string; lang?: string },
	name: string,
): Promise<void> {
	await persistUploadedMedia({
		sectionTipo: at.sectionTipo,
		sectionId: at.sectionId,
		componentTipo: at.componentTipo,
		lang: at.lang ?? null,
		audit: { userId: UPLOADER_ID, bulkProcessId: null },
		filesInfo: [],
		originalFileName: name,
		originalNormalizedName: `${at.componentTipo}_${at.sectionTipo}_${at.sectionId}.jpg`,
	});
}

async function mint(sectionTipo: string): Promise<number> {
	const id = await createSectionRecord(sectionTipo, USER_ID);
	scratch.push({ sectionTipo, id });
	return id;
}

async function applyValue(
	sectionTipo: string,
	sectionId: number,
	tipo: string,
	lang: string,
	matrixId: number,
): Promise<void> {
	await toolTimeMachineApplyValue({
		principal: await resolvePrincipal(USER_ID),
		userId: USER_ID,
		options: { section_tipo: sectionTipo, section_id: sectionId, tipo, lang, matrix_id: matrixId },
		background: false,
	} as never);
}

/** Every file of `<tipo>_<section>_<id>.*` under the suite media root: path → size, mtime, sha256. */
function fileSnapshot(stem: string): Record<string, string> {
	const root = config.media.rootPath as string;
	const out: Record<string, string> = {};
	for (const file of new Bun.Glob(`**/${stem}.*`).scanSync({ cwd: root })) {
		const path = join(root, file);
		const stat = statSync(path);
		const sha = createHash('sha256').update(readFileSync(path)).digest('hex');
		out[file] = `${stat.size}:${stat.mtimeMs}:${sha}`;
	}
	return out;
}

/** Plant a file at `<root>/image/<quality>/<bucket>/<stem>.<ext>` (the media path grammar). */
function plant(quality: string, stem: string, sectionId: number, extension: string): void {
	const bucket = String(Math.floor(sectionId / 1000) * 1000);
	const path = join(
		config.media.rootPath as string,
		'image',
		quality,
		bucket,
		`${stem}.${extension}`,
	);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `planted ${quality} bytes of ${stem}`);
	planted.push(path);
}

async function sweepSituation(): Promise<void> {
	await cleanScratchTipo(OBS_SECTION, TABLE);
	await sql.unsafe(`DELETE FROM matrix_time_machine WHERE section_tipo = $1`, [OBS_SECTION]);
	// every activity row of the scratch section: NEW/DELETE by WHERE, SAVE by dd551 payload
	await sweepScratchSectionActivityRows(OBS_SECTION);
	await deleteTldNodes(TLD);
	await clearOntologyDerivedCaches();
}

/** What the situation leaves behind: records, TM rows, activity rows, ontology nodes. */
async function situationResidue(): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT (SELECT count(*) FROM "${TABLE}" WHERE section_tipo = $1)
		      + (SELECT count(*) FROM matrix_time_machine WHERE section_tipo = $1)
		      + (SELECT count(*) FROM dd_ontology WHERE tld = $2) AS n`,
		[OBS_SECTION, TLD],
	)) as { n: number | string }[];
	return Number(rows[0]?.n ?? 0) + (await countScratchSectionActivityRows(OBS_SECTION));
}

beforeAll(async () => {
	await sweepSituation();
	await upsertDdOntologyNode({
		tipo: OBS_SECTION,
		model: 'section',
		tld: TLD,
		term: { 'lg-eng': 'media upload obligations section' },
		relations: [{ tipo: 'test24' }],
	});
	await upsertDdOntologyNode({
		tipo: OBS_IMAGE,
		model: 'component_image',
		parent: OBS_SECTION,
		tld: TLD,
		is_translatable: false,
		term: { 'lg-eng': 'observed image' },
		properties: { observers: [{ section_tipo: OBS_SECTION, component_tipo: CLEARED }] },
	});
	await upsertDdOntologyNode({
		tipo: CLEARED,
		model: 'component_input_text',
		parent: OBS_SECTION,
		tld: TLD,
		is_translatable: false,
		term: { 'lg-eng': 'cleared by an upload' },
		properties: {
			observe: [
				{
					component_tipo: OBS_IMAGE,
					server: {
						config: { use_self_section: true, use_observable_dato: true },
						perform: {
							function: 'refresh_data',
							params: { actions: [{ action: 'empty_data', condition: 'on_empty' }] },
						},
					},
				},
			],
		},
	});
	await clearOntologyDerivedCaches();
});

afterAll(async () => {
	for (const path of planted) rmSync(path, { force: true });
	for (const { sectionTipo, id } of scratch) {
		await deleteSectionRecord(sectionTipo, id, USER_ID);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[sectionTipo, id],
		);
	}
	// the NEW / SAVE / DELETE activity rows of the test3 / test3202 records
	for (const sectionTipo of new Set(scratch.map((entry) => entry.sectionTipo))) {
		if (sectionTipo === OBS_SECTION) continue;
		const ids = scratch
			.filter((entry) => entry.sectionTipo === sectionTipo)
			.map((entry) => entry.id);
		await sweepActivityRows(sectionTipo, ids);
		await sweepRecordActivityRows(sectionTipo, ids);
		expect(await countActivityRows(sectionTipo, ids)).toBe(0);
		expect(await countRecordActivityRows(sectionTipo, ids)).toBe(0);
	}
	await sweepSituation();
	expect(await situationResidue()).toBe(0);
});

describe('the upload write-back outside a run — a Time Machine row the panel can list, preview and restore', () => {
	test('one visible row per upload (bulk null, author = uploader); listed, previewed by content, restorable without touching a file', async () => {
		const sectionId = await mint(SECTION);
		const stem = `${IMAGE}_${SECTION}_${sectionId}`;
		plant('original', stem, sectionId, 'jpg');
		plant('svg', stem, sectionId, 'svg');

		await upload({ sectionTipo: SECTION, sectionId, componentTipo: IMAGE }, 'first.jpg');
		await upload({ sectionTipo: SECTION, sectionId, componentTipo: IMAGE }, 'second.jpg');

		// 1. One visible row per upload, attributed, no run.
		const rows = await visibleRows(SECTION, sectionId, IMAGE);
		expect(rows).toHaveLength(2);
		for (const row of rows) {
			expect(row.bulk_process_id).toBeNull();
			expect(Number(row.user_id)).toBe(UPLOADER_ID);
		}
		expect(JSON.stringify(rows[0]?.data)).toContain('first.jpg');
		expect(JSON.stringify(rows[1]?.data)).toContain('second.jpg');

		// 2. The panel's per-component list serves both, and its count agrees.
		const sqo = {
			filter_by_locators: [{ section_tipo: SECTION, section_id: sectionId, tipo: IMAGE }],
			limit: 50,
			offset: 0,
		};
		const { data } = await readTimeMachineData({ sqo, source: { lang: 'lg-nolan' } } as never);
		const listed = ((data[0] as { entries?: { section_id: number }[] }).entries ?? []).map(
			(entry) => Number(entry.section_id),
		);
		expect(listed.sort()).toEqual(rows.map((row) => Number(row.id)).sort());
		expect(await countTimeMachineData({ sqo } as never)).toBe(2);
		// The preview pane serves EACH row's own upload — never the live value (the
		// live record holds 'second.jpg': a fallback to it is red on row 0).
		const names = ['first.jpg', 'second.jpg'];
		for (const [index, row] of rows.entries()) {
			const preview = JSON.stringify(
				await readComponentData({
					source: {
						tipo: IMAGE,
						section_tipo: SECTION,
						section_id: sectionId,
						lang: 'lg-nolan',
						data_source: 'tm',
						matrix_id: row.id,
					},
				} as never),
			);
			expect(preview, `preview of TM row ${row.id}`).toContain(names[index] as string);
			expect(preview, `preview of TM row ${row.id}`).not.toContain(names[1 - index] as string);
		}

		// 3. Restore the FIRST upload's row — the record's account only, no file touched.
		const filesBefore = fileSnapshot(stem);
		expect(Object.keys(filesBefore)).toHaveLength(2);
		await applyValue(SECTION, sectionId, IMAGE, 'lg-nolan', Number(rows[0]?.id));
		const items = await readStoredMediaItems(SECTION, sectionId, IMAGE);
		expect(items).toHaveLength(1);
		expect(items[0]?.id).toBe(1);
		expect(Array.isArray(items[0]?.files_info)).toBe(true);
		expect(JSON.stringify(items[0])).toContain('first.jpg');
		expect(JSON.stringify(items[0])).not.toContain('second.jpg');
		expect(fileSnapshot(stem)).toEqual(filesBefore);
		// The restore is history too: a third visible row, holding the restored item.
		const after = await visibleRows(SECTION, sectionId, IMAGE);
		expect(after).toHaveLength(3);
		expect(JSON.stringify(after[2]?.data)).toContain('first.jpg');
	}, 60000);
});

/** The record's dd197 (modified by) locators' section ids and its dd201 (modified date) items. */
async function auditStamps(
	sectionTipo: string,
	sectionId: number,
): Promise<{ by: number[] | undefined; at: unknown[] | null | undefined }> {
	const row = (
		(await sql.unsafe(
			`SELECT relation->$3::text AS by, date->$4::text AS at FROM "${TABLE}"
			  WHERE section_tipo = $1 AND section_id = $2`,
			[sectionTipo, sectionId, AUDIT_TIPOS.modifiedByUser, AUDIT_TIPOS.modifiedDate],
		)) as { by: { section_id: string | number }[] | null; at: unknown[] | null }[]
	)[0];
	return { by: row?.by?.map((locator) => Number(locator.section_id)), at: row?.at };
}

/** Clear a record's modified-audit pair, so only the next write can put it back. */
async function stripAuditStamps(sectionTipo: string, sectionId: number): Promise<void> {
	await sql.unsafe(
		`UPDATE "${TABLE}" SET relation = COALESCE(relation, '{}'::jsonb) - $3::text,
		                       date = COALESCE(date, '{}'::jsonb) - $4::text
		  WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId, AUDIT_TIPOS.modifiedByUser, AUDIT_TIPOS.modifiedDate],
	);
}

describe('the upload carries every save obligation (review fold 679979e65a S2 #1)', () => {
	test('dd197/dd201 stamped by the uploader and the save + RAG events fired by the upload itself (no observer writes this record)', async () => {
		// test3/test99 has no observer: nothing after the upload writes this record, so
		// the stamp and the events read here are the upload's own (on zzmup the
		// observer's own save re-stamps and re-fires — review fold ab146cd5f8 S3 #3)
		const sectionId = await mint(SECTION);
		await stripAuditStamps(SECTION, sectionId);
		expect(await auditStamps(SECTION, sectionId)).toEqual({ by: undefined, at: null }); // FLOOR
		const fanned: string[] = [];
		const listener = (sectionTipo: string): void => {
			fanned.push(sectionTipo);
		};
		const rag: RagRecordEvent[] = [];
		const previousRag = registeredRagRecordHook();
		registerSectionDataListener(listener);
		registerRagRecordHook(async (event) => {
			rag.push(event);
		});
		const before = Date.now();
		try {
			await upload({ sectionTipo: SECTION, sectionId, componentTipo: IMAGE }, 'stamp_only.jpg');
			expect(await awaitObligationDrains(Date.now() + 20_000)).toBe(0);
		} finally {
			unregisterSectionDataListener(listener);
			registerRagRecordHook(previousRag);
		}
		// the save event for the section, and the RAG index request for THIS record
		expect(fanned).toContain(SECTION);
		expect(rag).toContainEqual({ kind: 'index', sectionTipo: SECTION, sectionId });
		const { by, at } = await auditStamps(SECTION, sectionId);
		expect(by, 'dd197 — the uploader, not root / the system actor').toEqual([UPLOADER_ID]);
		expect(at).toHaveLength(1);
		// dd201 — the upload's own moment: its calendar day is today's (local or UTC, so a
		// run across midnight cannot flake), never the epoch or the creation's
		const stamp = (at?.[0] as { start?: Record<string, number> } | undefined)?.start;
		const day = `${stamp?.year}-${stamp?.month}-${stamp?.day}`;
		const today = new Set(
			[new Date(before), new Date()].flatMap((when) => [
				`${when.getFullYear()}-${when.getMonth() + 1}-${when.getDate()}`,
				`${when.getUTCFullYear()}-${when.getUTCMonth() + 1}-${when.getUTCDate()}`,
			]),
		);
		expect(today.has(day), `${day} — ${JSON.stringify(at)}`).toBe(true);
	}, 60000);

	test('the observer of the media key is dispatched after COMMIT', async () => {
		const sectionId = await mint(OBS_SECTION);
		// The observer's value, set through the save door before the upload.
		const seeded = await saveComponentData({
			componentTipo: CLEARED,
			sectionTipo: OBS_SECTION,
			sectionId,
			lang: 'lg-nolan',
			changedData: [
				{
					action: 'set_data',
					key: null,
					value: [{ id: 1, lang: 'lg-nolan', value: 'before the upload' }],
				},
			],
			userId: USER_ID,
		});
		expect(seeded.ok, seeded.message).toBe(true);
		await upload({ sectionTipo: OBS_SECTION, sectionId, componentTipo: OBS_IMAGE }, 'stamped.jpg');
		expect(await awaitObligationDrains(Date.now() + 20_000)).toBe(0);
		// the observer obligation: declared, queued, drained after COMMIT — the
		// refresh_data observer of the media key emptied its value (an undeclared
		// change dispatches nothing: the value would stay)
		const cleared = (await sql.unsafe(
			`SELECT string->$3::text AS v FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
			[OBS_SECTION, sectionId, CLEARED],
		)) as { v: unknown }[];
		expect(JSON.stringify(cleared[0]?.v ?? null)).not.toContain('before the upload');
		// …and the stored value is the upload's
		expect(JSON.stringify(await readStoredMediaItems(OBS_SECTION, sectionId, OBS_IMAGE))).toContain(
			'stamped.jpg',
		);
	}, 60000);
});

describe('translatable media: one TM lane per language (review fold 679979e65a #10, fixed)', () => {
	test('a new language item is numbered from the component counter, never from max(stored) + 1 (RCX-309)', async () => {
		const sectionId = await mint(TRANSLATABLE_SECTION);
		// The counter stands above every stored id — items 1..7 were minted and retired.
		await sql.unsafe(
			`UPDATE "${TABLE}" SET meta = jsonb_set(COALESCE(meta, '{}'::jsonb), '{${TRANSLATABLE}}', '[{"count": 7}]'::jsonb)
			  WHERE section_tipo = $1 AND section_id = $2`,
			[TRANSLATABLE_SECTION, sectionId],
		);
		const at = { sectionTipo: TRANSLATABLE_SECTION, sectionId, componentTipo: TRANSLATABLE };
		await upload({ ...at, lang: 'lg-eng' }, 'counted-eng.pdf');
		await upload({ ...at, lang: 'lg-spa' }, 'counted-spa.pdf');
		const rows = (await sql.unsafe(
			`SELECT media->'${TRANSLATABLE}' AS items, meta->'${TRANSLATABLE}'->0->>'count' AS count
			   FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
			[TRANSLATABLE_SECTION, sectionId],
		)) as { items: { id: number; lang: string }[]; count: string }[];
		const items = mustGet(rows[0], 'record').items;
		expect(items.map((item) => [item.lang, item.id])).toEqual([
			['lg-eng', 8],
			['lg-spa', 9],
		]);
		expect(Number(rows[0]?.count)).toBe(9);
	});

	test('a LAGGING counter is raised past the stored ids first: the minted id IS the counter (review: no id above it to hand out again)', async () => {
		const sectionId = await mint(TRANSLATABLE_SECTION);
		const at = { sectionTipo: TRANSLATABLE_SECTION, sectionId, componentTipo: TRANSLATABLE };
		await upload({ ...at, lang: 'lg-eng' }, 'lag-eng.pdf');
		// The counter falls behind the data (a pre-RCX-309 upload; a TM restore that
		// absorbs only its after-image): stored id 1, counter 0.
		await sql.unsafe(
			`UPDATE "${TABLE}" SET meta = jsonb_set(COALESCE(meta, '{}'::jsonb), '{${TRANSLATABLE}}', '[{"count": 0}]'::jsonb)
			  WHERE section_tipo = $1 AND section_id = $2`,
			[TRANSLATABLE_SECTION, sectionId],
		);
		await upload({ ...at, lang: 'lg-spa' }, 'lag-spa.pdf');
		const rows = (await sql.unsafe(
			`SELECT media->'${TRANSLATABLE}' AS items, meta->'${TRANSLATABLE}'->0->>'count' AS count
			   FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
			[TRANSLATABLE_SECTION, sectionId],
		)) as { items: { id: number; lang: string }[]; count: string }[];
		const items = mustGet(rows[0], 'record').items;
		const eng = mustGet(
			items.find((item) => item.lang === 'lg-eng'),
			'eng item',
		).id;
		const spa = mustGet(
			items.find((item) => item.lang === 'lg-spa'),
			'spa item',
		).id;
		expect(spa).toBe(eng + 1);
		// …and the counter stands AT it, so the next allocation cannot re-issue it.
		expect(Number(rows[0]?.count)).toBe(spa);
	});

	test('an English restore keeps the Spanish item and its file', async () => {
		const sectionId = await mint(TRANSLATABLE_SECTION);
		const at = { sectionTipo: TRANSLATABLE_SECTION, sectionId, componentTipo: TRANSLATABLE };
		await upload({ ...at, lang: 'lg-eng' }, 'english-1.pdf');
		await upload({ ...at, lang: 'lg-spa' }, 'spanish-1.pdf');
		await upload({ ...at, lang: 'lg-eng' }, 'english-2.pdf');

		const rows = await visibleRows(TRANSLATABLE_SECTION, sectionId, TRANSLATABLE);
		expect(rows.map((row) => row.lang)).toEqual(['lg-eng', 'lg-spa', 'lg-eng']);
		expect(JSON.stringify(rows[0]?.data)).toContain('english-1.pdf');
		expect(JSON.stringify(rows[0]?.data)).not.toContain('spanish-1.pdf');
		// each row holds ITS language only — never the other language of its moment
		expect(JSON.stringify(rows[1]?.data)).toContain('spanish-1.pdf');
		expect(JSON.stringify(rows[1]?.data)).not.toContain('english-1.pdf');
		expect(JSON.stringify(rows[2]?.data)).toContain('english-2.pdf');
		expect(JSON.stringify(rows[2]?.data)).not.toContain('spanish-1.pdf');

		// the Spanish upload's file on disk (the translatable identifier carries `_lg-spa`)
		const spanishStem = `${TRANSLATABLE}_${TRANSLATABLE_SECTION}_${sectionId}_lg-spa`;
		const spanishFile = join(
			config.media.rootPath as string,
			'pdf',
			'original',
			String(Math.floor(sectionId / 1000) * 1000),
			`${spanishStem}.pdf`,
		);
		mkdirSync(dirname(spanishFile), { recursive: true });
		writeFileSync(spanishFile, '%PDF-1.4 spanish-1\n');
		try {
			const onDisk = fileSnapshot(spanishStem);
			expect(Object.keys(onDisk)).toHaveLength(1); // FLOOR

			// restore the FIRST English upload: English of that moment comes back, only English
			await applyValue(
				TRANSLATABLE_SECTION,
				sectionId,
				TRANSLATABLE,
				'lg-eng',
				Number(rows[0]?.id),
			);
			const items = JSON.stringify(
				await readStoredMediaItems(TRANSLATABLE_SECTION, sectionId, TRANSLATABLE),
			);
			expect(items).toContain('english-1.pdf');
			expect(items).not.toContain('english-2.pdf');
			// the Spanish item stays in the record…
			expect(items, 'an English restore keeps the Spanish item').toContain('spanish-1.pdf');
			// …and its file stays on disk, untouched
			expect(fileSnapshot(spanishStem)).toEqual(onDisk);
		} finally {
			rmSync(spanishFile, { force: true });
		}
	}, 60000);
});
