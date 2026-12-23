/**
 * THE FRAME BATCH — one dataframe slot save for several items of one main
 * (SaveRequest.frameBatch; owner ruling 2026-12-14 "collapse per field per run").
 *
 * THE CLASS. An importer wrote a field's frames ONE ITEM AT A TIME inside one unit
 * of work: the CSV executor one slot save per (slot, main item) and one dd560 save
 * per labelled iri item, the mapped executor (MARC21 / Zotero) one dd560 save per
 * labelled item. Every slot save records the MAIN's composed history pair (the
 * whole main + every frame of the record), so N labelled items cost N whole-main
 * pairs — O(N²) bytes for one field.
 *
 * THE CONTRACT. A batch save applies each item exactly as its single save would
 * (the caller subset, the append merge or the replace with that pairing, the
 * insert law per item, the merge back over the siblings) and writes the slot
 * ONCE, ONE history pair:
 *   E1 append: the batch leaves the slot the sequence of single saves leaves,
 *      with the same per-item verdicts (a duplicate frame included);
 *   E2 replace: the same, replacing each item's frames only (a sibling item's
 *      frame kept);
 *   E3 a refusal of one item (the slot's data_limit) refuses the whole batch,
 *      nothing written;
 *   E4 (P3-29) a frame id the batch NAMES is absorbed before an id-less frame of
 *      the same batch is minted one — never re-minted (red before: the id-less
 *      frame took counter+1 and leg B refused the batch);
 *   S1 CSV, one row with N vs 4N labelled iri items: the record's history rows do
 *      not grow with N, its bytes grow linearly;
 *   S2 CSV, one row with a dataframe SLOT column of N vs 4N frames: the same;
 *   S3 the mapped executor, one field with N vs 4N labelled values: the same;
 *   C  census: only the two importers build a frame batch.
 *
 * Mutants (each red): the CSV label writer back to one save per item (S1), the
 * slot-column writer back to one save per item (S2), the mapped writer back to
 * one save per item (S3), the batch applying only its first item (E1, E2), the
 * batch writing nothing (E1), one item's refusal swallowed (E3).
 *
 * Scratch surface (suite DB, generic `test` TLD): test3 records created at
 * runtime; test140 (component_iri), the dd560 label slot and dd1706 labels
 * (values prefixed per run, swept); test52 (input_text) + test60 (its dataframe
 * slot). No ontology node is created.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { config } from '../../src/config/config.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { runWithQueryTap } from '../../src/core/db/query_tap.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import {
	type AppendItemVerdict,
	type SaveRequest,
	saveComponentData,
} from '../../src/core/section/record/save_component.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { importMappedRecords } from '../../src/core/tools/import_execute.ts';
import type { ImportFileReport } from '../../src/core/tools/import_wire.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import { sweepBulkRuns } from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const IRI = 'test140'; // component_iri on test3
const SLOT = 'dd560'; // the iri label frame slot (data_limit 1)
const LABEL_SECTION = 'dd1706';
const LABEL_VALUE = 'dd1715';
const LABEL_TABLE = 'matrix_list';
const TEXT = 'test52'; // component_input_text (translatable) — the main of test60
const DATAFRAME = 'test60'; // component_dataframe of test3
const USER = 987691; // this gate's own import dir
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const LABEL_PREFIX = `zzfbt${RUN}`;
const N = 8;

const dir = resolve(config.media.rootPath ?? '', 'import/files', String(USER));
const created: number[] = [];
const bulkProcessIds: number[] = [];
let labelA = 0;
let labelB = 0;

type Item = Record<string, unknown>;

async function newRecord(): Promise<number> {
	const id = await createSectionRecord(SECTION, -1);
	created.push(id);
	return id;
}

async function newLabel(value: string): Promise<number> {
	const id = await createSectionRecord(LABEL_SECTION, -1);
	const outcome = await saveComponentData({
		componentTipo: LABEL_VALUE,
		sectionTipo: LABEL_SECTION,
		sectionId: id,
		lang: 'lg-nolan',
		changedData: [{ action: 'set_data', id: null, value: [{ value }] }],
		userId: -1,
	});
	if (outcome.ok === false) throw new Error(`label seed refused: ${outcome.message}`);
	return id;
}

async function stored(sectionId: number, column: string, tipo: string): Promise<Item[]> {
	const rows = (await sql.unsafe(
		`SELECT ${column}->$3 AS value FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, tipo],
	)) as { value: Item[] | null }[];
	return rows[0]?.value ?? [];
}

/** The record's history: rows and bytes (every row of the address). */
async function history(sectionId: number): Promise<{ rows: number; bytes: number }> {
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n, COALESCE(sum(octet_length(t::text)), 0)::bigint AS b
		 FROM matrix_time_machine t WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId],
	)) as { n: number; b: number | string }[];
	return { rows: Number(rows[0]?.n ?? 0), bytes: Number(rows[0]?.b ?? 0) };
}

/** A record holding `count` iri items (ids allocated by the engine). */
async function iriHost(count: number): Promise<{ id: number; itemIds: number[] }> {
	const id = await newRecord();
	const outcome = await saveComponentData({
		componentTipo: IRI,
		sectionTipo: SECTION,
		sectionId: id,
		lang: 'lg-nolan',
		changedData: [
			{
				action: 'set_data',
				id: null,
				value: Array.from({ length: count }, (_, i) => ({ iri: `https://a.test/fb/${i}` })),
			},
		],
		userId: -1,
	});
	if (outcome.ok === false) throw new Error(outcome.message);
	const items = await stored(id, 'iri', IRI);
	return { id, itemIds: items.map((item) => Number(item.id)) };
}

const labelFrame = (labelId: number) => ({ section_tipo: LABEL_SECTION, section_id: labelId });

/** One slot save for ONE item (the single-pairing door). */
function singleRequest(
	sectionId: number,
	idKey: number,
	labelId: number,
	append: boolean,
): SaveRequest {
	return {
		componentTipo: SLOT,
		sectionTipo: SECTION,
		sectionId,
		lang: 'lg-nolan',
		changedData: [{ action: 'set_data', id: null, value: [labelFrame(labelId)] }],
		callerDataframe: { main_component_tipo: IRI, id_key: idKey },
		userId: -1,
		...(append ? { appendImport: true as const } : {}),
	};
}

/** ONE slot save for every item (the batch). */
function batchRequest(
	sectionId: number,
	items: readonly (readonly [number, number])[],
	append: boolean,
): SaveRequest {
	return {
		componentTipo: SLOT,
		sectionTipo: SECTION,
		sectionId,
		lang: 'lg-nolan',
		changedData: items.map(([, labelId]) => ({
			action: 'set_data' as const,
			id: null,
			value: [labelFrame(labelId)],
		})),
		callerDataframe: { main_component_tipo: IRI, id_key: items[0]?.[0] },
		frameBatch: items.map(([idKey]) => idKey),
		userId: -1,
		...(append ? { appendImport: true as const } : {}),
	};
}

/** The slot without its bookkeeping ids (two records allocate from their own counters). */
const comparable = (slot: Item[]) => slot.map(({ id: _id, ...rest }) => rest);

async function refusalOf(run: () => Promise<unknown>): Promise<string> {
	try {
		const result = (await run()) as { ok?: boolean; message?: string };
		return result.ok === false ? `ok:false ${result.message}` : 'resolved';
	} catch (error) {
		return isDedaloError(error) ? error.code : String(error);
	}
}

let fileCounter = 0;
async function importCsv(
	csv: string,
	columnsMap: Record<string, unknown>[],
): Promise<ImportFileReport> {
	fileCounter += 1;
	const file = `fb_${fileCounter}.csv`;
	writeFileSync(resolve(dir, file), csv);
	const loaded = await getLoadedTool('tool_import_dedalo_csv');
	const res = await mustGet(loaded?.module.apiActions.import_files, 'import_files').handler({
		principal: await resolvePrincipal(-1),
		userId: USER,
		background: false,
		options: {
			files: [
				{ file, section_tipo: SECTION, bulk_process_label: file, ar_columns_map: columnsMap },
			],
		},
	});
	const report = (res.data as { files: ImportFileReport[] }).files[0] as ImportFileReport;
	if (report.bulk_process_id !== null) bulkProcessIds.push(report.bulk_process_id);
	return report;
}

const q = (value: string): string => `"${value.replace(/"/g, '""')}"`;
const KEY = { tipo: 'section_id', model: 'section_id' };
const col = (tipo: string, model: string, mode?: string): Record<string, unknown> => ({
	tipo,
	model,
	checked: true,
	map_to: tipo,
	...(mode === undefined ? {} : { import_mode: mode }),
});

beforeAll(async () => {
	await assertTestDatabase('save_frame_batch_native');
	mkdirSync(dir, { recursive: true });
	labelA = await newLabel(`${LABEL_PREFIX}-a`);
	labelB = await newLabel(`${LABEL_PREFIX}-b`);
}, 60_000);

afterAll(async () => {
	rmSync(dir, { recursive: true, force: true });
	for (const id of created) await cleanScratchRecord(SECTION, id, TABLE);
	for (const label of [labelA, labelB]) {
		if (label > 0) await cleanScratchRecord(LABEL_SECTION, label, LABEL_TABLE);
	}
	await sweepBulkRuns(bulkProcessIds);
	const left = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM ${LABEL_TABLE} WHERE section_tipo = $1 AND string::text LIKE $2`,
		[LABEL_SECTION, `%${LABEL_PREFIX}%`],
	)) as { n: number }[];
	expect(left[0]?.n).toBe(0);
}, 120_000);

describe('the batch is the sequence of its single saves', () => {
	test('E1 append: same slot, same verdicts (a duplicate included), one write', async () => {
		const single = await iriHost(5);
		const batch = await iriHost(5);
		// item 0 already framed with label A on both: its append is a duplicate
		for (const host of [single, batch]) {
			const seed = await saveComponentData(
				singleRequest(host.id, host.itemIds[0] as number, labelA, true),
			);
			expect(seed.ok, seed.message).toBe(true);
		}
		const labels = [labelA, labelA, labelB, labelA, labelB];
		const verdicts: AppendItemVerdict[] = [];
		for (const [index, idKey] of single.itemIds.entries()) {
			const outcome = await saveComponentData(
				singleRequest(single.id, idKey, labels[index] as number, true),
			);
			expect(outcome.ok, outcome.message).toBe(true);
			verdicts.push(...(outcome.appendVerdicts ?? []));
		}
		const before = await history(batch.id);
		const outcome = await saveComponentData(
			batchRequest(
				batch.id,
				batch.itemIds.map((idKey, index) => [idKey, labels[index] as number] as const),
				true,
			),
		);
		expect(outcome.ok, outcome.message).toBe(true);
		expect(verdicts).toEqual(['duplicate', 'added', 'added', 'added', 'added']);
		expect(outcome.appendVerdicts).toEqual(verdicts);
		expect(outcome.appendSkipped).toBe(1);
		const singleSlot = await stored(single.id, 'relation', SLOT);
		const batchSlot = await stored(batch.id, 'relation', SLOT);
		expect(singleSlot).toHaveLength(5);
		// the pairing follows each record's own item ids
		const relative = (slot: Item[], ids: number[]) =>
			comparable(slot).map((frame) => ({ ...frame, id_key: ids.indexOf(Number(frame.id_key)) }));
		expect(relative(batchSlot, batch.itemIds)).toEqual(relative(singleSlot, single.itemIds));
		// ONE save, outside a bulk run: one visible row
		expect((await history(batch.id)).rows - before.rows).toBe(1);
	}, 60_000);

	test('E2 replace: each item replaced, a sibling item kept', async () => {
		const single = await iriHost(4);
		const batch = await iriHost(4);
		for (const host of [single, batch]) {
			for (const idKey of host.itemIds) {
				const seed = await saveComponentData(singleRequest(host.id, idKey, labelA, false));
				expect(seed.ok, seed.message).toBe(true);
			}
		}
		// items 1 and 2 replaced by label B; items 0 and 3 untouched
		for (const idKey of single.itemIds.slice(1, 3)) {
			const outcome = await saveComponentData(singleRequest(single.id, idKey, labelB, false));
			expect(outcome.ok, outcome.message).toBe(true);
		}
		const outcome = await saveComponentData(
			batchRequest(
				batch.id,
				batch.itemIds.slice(1, 3).map((idKey) => [idKey, labelB] as const),
				false,
			),
		);
		expect(outcome.ok, outcome.message).toBe(true);
		const byItem = (slot: Item[], ids: number[]) =>
			ids.map((idKey) => slot.filter((f) => Number(f.id_key) === idKey).map((f) => f.section_id));
		const expected = [[labelA], [labelB], [labelB], [labelA]];
		expect(byItem(await stored(single.id, 'relation', SLOT), single.itemIds)).toEqual(expected);
		expect(byItem(await stored(batch.id, 'relation', SLOT), batch.itemIds)).toEqual(expected);
	}, 60_000);

	test('E3 one item over the slot data_limit refuses the whole batch — nothing written', async () => {
		const host = await iriHost(3);
		const seed = await saveComponentData(
			singleRequest(host.id, host.itemIds[2] as number, labelA, true),
		);
		expect(seed.ok, seed.message).toBe(true);
		const before = await stored(host.id, 'relation', SLOT);
		// items 0, 1 new; item 2 gets a DIFFERENT label: its data_limit (1) refuses
		const refusal = await refusalOf(() =>
			withTransaction(() =>
				saveComponentData(
					batchRequest(
						host.id,
						host.itemIds.map((idKey, index) => [idKey, index === 2 ? labelB : labelA] as const),
						true,
					),
				),
			),
		);
		expect(refusal).not.toBe('resolved');
		expect(await stored(host.id, 'relation', SLOT)).toEqual(before);
	}, 60_000);

	test('E4 a frame id the batch names is absorbed before an id-less frame is minted (P3-29)', async () => {
		const host = await iriHost(2);
		const [first, second] = host.itemIds as [number, number];
		const before = await stored(host.id, 'relation', SLOT);
		const named = Math.max(0, ...before.map((frame) => Number(frame.id) || 0)) + 1;
		const outcome = await saveComponentData({
			...batchRequest(host.id, [], false),
			changedData: [
				{ action: 'set_data', id: null, value: [labelFrame(labelA)] },
				{ action: 'set_data', id: null, value: [{ ...labelFrame(labelB), id: named }] },
			],
			callerDataframe: { main_component_tipo: IRI, id_key: first },
			frameBatch: [first, second],
		});
		expect(outcome.ok, outcome.message).toBe(true);
		const slot = await stored(host.id, 'relation', SLOT);
		const idOf = (labelId: number) =>
			Number(slot.find((frame) => Number(frame.section_id) === labelId)?.id);
		expect(idOf(labelB)).toBe(named);
		expect(idOf(labelA)).toBeGreaterThan(named);
	}, 60_000);

	test('E5 the batch takes the ids of all its frames in ONE statement, and judges their cap on ONE reading (RDA-039)', async () => {
		const everything: number[] = [];
		const statements = async (count: number) => {
			const host = await iriHost(count);
			const { result, report } = await runWithQueryTap(`rda039 frames ${count}`, () =>
				saveComponentData(
					batchRequest(
						host.id,
						host.itemIds.map((idKey) => [idKey, labelA] as const),
						false,
					),
				),
			);
			expect(result.ok, result.message).toBe(true);
			// FLOOR: every item got its frame, each with its own id.
			const ids = (await stored(host.id, 'relation', SLOT)).map((frame) => Number(frame.id));
			expect(ids).toHaveLength(count);
			expect(new Set(ids).size).toBe(count);
			everything.push(report.count);
			// The record writer's statements.
			return report.callers
				.filter((caller) => caller.frames.split(' <- ')[0]?.includes('/db/matrix_write.ts'))
				.reduce((sum, caller) => sum + caller.count, 0);
		};
		const few = await statements(N);
		expect(few).toBeGreaterThan(0); // FLOOR: the filter finds the writer
		expect(await statements(4 * N)).toBe(few);
		// The WHOLE save, its judges' reads included (they were some 25 per framed item).
		expect(everything[1] as number).toBeLessThanOrEqual(everything[0] as number);
	}, 60_000);
});

/** History of one fresh record after `write(record, n)`, for n = N and 4N. */
async function growth(write: (record: number, n: number) => Promise<void>): Promise<{
	small: { rows: number; bytes: number };
	large: { rows: number; bytes: number };
}> {
	const small = await newRecord();
	await write(small, N);
	const large = await newRecord();
	await write(large, 4 * N);
	return { small: await history(small), large: await history(large) };
}

function expectLinear(result: Awaited<ReturnType<typeof growth>>): void {
	// one main pair + one slot pair, whatever N — per-item saves added a pair per item
	expect(result.large.rows).toBe(result.small.rows);
	// 4× the items → about 4× the bytes; per-item saves grew it ~16×
	expect(result.large.bytes / result.small.bytes).toBeLessThan(6);
}

describe('the importers write a field’s frames once', () => {
	test('S1 CSV: one row of N vs 4N labelled iri items', async () => {
		const result = await growth(async (record, n) => {
			const cell = Array.from({ length: n }, (_, i) => `${labelA}, https://a.test/s1/${i}`).join(
				' | ',
			);
			const report = await importCsv(`section_id;${IRI}\n${record};${q(cell)}\n`, [
				KEY,
				col(IRI, 'component_iri'),
			]);
			expect(report.failed).toEqual([]);
			expect(await stored(record, 'relation', SLOT)).toHaveLength(n);
		});
		expectLinear(result);
	}, 120_000);

	test('S2 CSV: one row of a dataframe slot column with N vs 4N frames', async () => {
		const target = await newRecord();
		const result = await growth(async (record, n) => {
			const main = Array.from({ length: n }, (_, i) => ({ id: i + 1, value: `fb main ${i}` }));
			const frames = main.map((item) => ({
				section_tipo: SECTION,
				section_id: target,
				main_component_tipo: TEXT,
				id_key: item.id,
			}));
			const report = await importCsv(
				`section_id;${DATAFRAME};${TEXT}\n${record};${q(JSON.stringify(frames))};${q(JSON.stringify(main))}\n`,
				[
					KEY,
					col(DATAFRAME, 'component_dataframe', 'append'),
					col(TEXT, 'component_input_text', 'append'),
				],
			);
			expect(report.failed).toEqual([]);
			expect(await stored(record, 'relation', DATAFRAME)).toHaveLength(n);
		});
		expectLinear(result);
	}, 120_000);

	test('S3 mapped executor: one field of N vs 4N labelled values', async () => {
		const result = await growth(async (record, n) => {
			const report = await importMappedRecords(
				[
					{
						sectionId: record,
						fields: [
							{
								component_tipo: IRI,
								values: Array.from({ length: n }, (_, i) => `${labelA}, https://a.test/s3/${i}`),
							},
						],
					},
				],
				SECTION,
				await resolvePrincipal(-1),
			);
			if (report.bulkProcessId !== null) bulkProcessIds.push(report.bulkProcessId);
			expect(report.failed).toEqual([]);
			expect(await stored(record, 'relation', SLOT)).toHaveLength(n);
		});
		expectLinear(result);
	}, 120_000);
});

describe('census', () => {
	test('C only the CSV and mapped importers build a frame batch', () => {
		const root = resolve(import.meta.dir, '../..');
		const out = Bun.spawnSync(['git', 'grep', '-l', 'frameBatch:', '--', 'src', 'tools'], {
			cwd: root,
		});
		const files = new TextDecoder()
			.decode(out.stdout)
			.split('\n')
			.filter((line) => line !== '')
			.sort();
		expect(files).toEqual([
			'src/core/tools/import_csv_execute.ts',
			'src/core/tools/import_execute.ts',
		]);
		// anti-vacuity: the census reads the files it names
		for (const file of files)
			expect(readFileSync(join(root, file), 'utf8')).toContain('frameBatch:');
	});
});
