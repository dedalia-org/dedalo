/**
 * RCD-17 sibling — the indexation grid's media cell names its FOLDER by the
 * writer's rule (normalizeAdditionalPath: slash normalisation + the character
 * law), never by its own unchecked read.
 *
 * Was: `mediaCellUrl` read `properties.additional_path`'s sibling through the
 * grid's own flat read and only forced/stripped slashes — a folder the path law
 * refuses (`R&D`, `box#2`, `q?x`, `50%`, `a\b`, a tab, `..`) was spelled RAW
 * into the thumb URL, and a lang-tagged sibling resolved to another folder than
 * the one the ingest wrote (the grid followed the data-lang chain, the writer
 * reads every item).
 *
 * Legs (all on `gridMediaBucket`, the grid's ONE folder door):
 * - F1 every refused folder → null (the cell's no-URL degrade), never a URL.
 * - F2 admitted folders → EXACTLY the writer's resolveAdditionalPathOverride.
 * - F3 a lang-tagged sibling → the writer's folder, not the data-lang slice.
 * - F4 empty sibling / undeclared property → the max_items_folder bucket.
 * - F5 the WHOLE grid (buildIndexationGrid): a refused folder empties that one
 *   image cell (no URL), the grid answers; an admitted folder is in the URL.
 *
 * - F6 a translatable picture is named by its stored item's language (RDA-1395).
 *
 * Scratch: TLD `zzigmf` (nodes + ONE situation record in matrix_test, swept by
 * dropSituation). F1-F4 hand in-memory snapshots to the door.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from '../../src/config/config.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	normalizeAdditionalPath,
	recordFromColumns,
	resolveAdditionalPathOverride,
} from '../../src/core/media/ontology_path.ts';
import {
	absoluteFromRelative,
	additionalPath as mediaBucketPath,
} from '../../src/core/media/path.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import { buildIndexationGrid, gridMediaBucket } from '../../src/core/section/indexation_grid.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';

const SECTION = 'zzigmf1';
const IMG = 'zzigmf3';
const FOLDER = 'zzigmf4';
const PLAIN_IMG = 'zzigmf5';
const MAX_ITEMS = 1000;
const SECTION_ID = 4321;
const INDEX = 'zzigmf6';
const LANG_IMG = 'zzigmf9';
/** The record the whole-grid leg reads (a situation record: explicit id, swept). */
const GRID_ID = 7;
/** A term the record indexes (a locator only — the grid never reads the term). */
const TERM = { section_tipo: 'zzigmf8', section_id: '1' };

const ONTOLOGY = situation({
	name: 'indexation grid media folder',
	tld: 'zzigmf',
	nodes: [
		{ tipo: SECTION, parent: 'test1', model: 'section', order_number: 191 },
		{ tipo: 'zzigmf2', parent: SECTION, model: 'section_group', order_number: 1 },
		{
			tipo: IMG,
			parent: 'zzigmf2',
			model: 'component_image',
			order_number: 1,
			properties: { max_items_folder: MAX_ITEMS, additional_path: FOLDER },
		},
		{ tipo: FOLDER, parent: 'zzigmf2', model: 'component_input_text', order_number: 2 },
		{
			tipo: PLAIN_IMG,
			parent: 'zzigmf2',
			model: 'component_image',
			order_number: 3,
			properties: { max_items_folder: `${MAX_ITEMS}` },
		},
		{
			tipo: LANG_IMG,
			parent: 'zzigmf2',
			model: 'component_image',
			order_number: 5,
			is_translatable: true,
		},
		{ tipo: INDEX, parent: 'zzigmf2', model: 'component_relation_index', order_number: 4 },
		{
			tipo: 'zzigmf7',
			parent: SECTION,
			model: 'indexation_list',
			order_number: 2,
			properties: {
				row: {
					show: {
						ddo_map: [IMG, LANG_IMG].map((tipo) => ({
							tipo,
							parent: 'self',
							section_tipo: 'self',
						})),
					},
				},
			},
		},
	],
	records: [
		{
			section_tipo: SECTION,
			section_id: GRID_ID,
			columns: {
				relation: {
					[INDEX]: [{ id: 1, type: 'dd96', ...TERM, from_component_tipo: INDEX }],
				},
				media: { [IMG]: [{ id: 1, files_info: [] }] },
			},
		},
	],
});

/** An in-memory record whose FOLDER sibling stores `items` (null = key absent). */
function recordWith(items: { lang: string; value: string }[] | null) {
	const string =
		items === null ? {} : { [FOLDER]: items.map((item, i) => ({ id: i + 1, ...item })) };
	return recordFromColumns(SECTION, SECTION_ID, { string });
}
const nolan = (value: string) => recordWith([{ lang: 'lg-nolan', value }]);

/** The grid door under a request lang (the old read followed the data-lang chain). */
function grid(tipo: string, record: ReturnType<typeof recordWith>) {
	return runWithRequestLangs({ applicationLang: 'lg-spa', dataLang: 'lg-spa' }, () =>
		gridMediaBucket(tipo, SECTION, String(SECTION_ID), record),
	);
}

beforeAll(async () => {
	await ensureSituation(ONTOLOGY);
});

afterAll(async () => {
	expect(await dropSituation(ONTOLOGY)).toBe(0);
});

const REFUSED = [
	'R&D',
	'box#2',
	'q?x',
	'50%',
	'a\\b',
	'tab\there',
	'line\nbreak',
	'x"y',
	'a<b',
	'a/../b',
	'..',
	'nul\0x',
];

describe('F1 a folder the path law refuses never reaches a URL', () => {
	test('every refused spelling → null (the cell degrades), the writer refuses it too', async () => {
		let refusedByWriter = 0;
		for (const value of REFUSED) {
			expect(await grid(IMG, nolan(value))).toBeNull();
			await resolveAdditionalPathOverride(IMG, SECTION, SECTION_ID, nolan(value)).catch(
				(error: { code?: string }) => {
					expect(error.code).toBe('media.invalid_identifier');
					refusedByWriter++;
				},
			);
		}
		expect(refusedByWriter).toBe(REFUSED.length); // the law under test is the writer's
	});
});

describe('F2 an admitted folder is EXACTLY the writer folder', () => {
	test('slash normalisation + interior segments, byte-equal to resolveAdditionalPathOverride', async () => {
		const cases: [string, string][] = [
			['photos', '/photos'],
			['/a/b/', '/a/b'],
			['  spaced  ', '/spaced'],
			['año_1987-x.y', '/año_1987-x.y'],
		];
		for (const [value, folder] of cases) {
			const record = nolan(value);
			const writer = await resolveAdditionalPathOverride(IMG, SECTION, SECTION_ID, record);
			expect(writer).toBe(folder);
			expect(normalizeAdditionalPath(value)).toBe(folder);
			expect(await grid(IMG, record)).toBe(folder);
		}
	});
});

describe('F3 a lang-tagged sibling resolves to the folder the ingest wrote', () => {
	test('no lg-nolan item: every item (the writer rule), not the data-lang slice', async () => {
		const record = recordWith([
			{ lang: 'lg-eng', value: 'english' },
			{ lang: 'lg-spa', value: 'spanish' },
		]);
		const writer = await resolveAdditionalPathOverride(IMG, SECTION, SECTION_ID, record);
		expect(writer).toBe('/english | spanish');
		expect(await grid(IMG, record)).toBe(writer);
	});
});

describe('F4 no named folder → the max_items_folder bucket', () => {
	test('declared but empty / absent sibling, and an undeclared property (numeric-string max)', async () => {
		const bucket = mediaBucketPath(SECTION_ID, MAX_ITEMS);
		expect(bucket).not.toBe(''); // the fallback is a real folder, not vacuous
		expect(await grid(IMG, nolan('   '))).toBe(bucket);
		expect(await grid(IMG, nolan('/'))).toBe(bucket);
		expect(await grid(IMG, recordWith(null))).toBe(bucket);
		expect(await grid(PLAIN_IMG, nolan('R&D'))).toBe(bucket); // undeclared: the sibling is never read
	});
});

describe('F5 the whole grid: a refused folder empties ONE cell, never the grid', () => {
	const setFolder = async (value: string): Promise<void> => {
		const bag = { [FOLDER]: [{ id: 1, lang: 'lg-nolan', value }] };
		await sql`
			UPDATE matrix_test SET string = ${JSON.stringify(bag)}::text::jsonb
			WHERE section_tipo = ${SECTION} AND section_id = ${GRID_ID}`;
	};
	/** The picture of the row's image column `column` (0 = IMG, 1 = LANG_IMG). */
	const imageCells = async (column = 0): Promise<unknown[]> => {
		const cells = await runWithRequestLangs({ applicationLang: 'lg-spa', dataLang: 'lg-spa' }, () =>
			buildIndexationGrid(
				{
					sectionTipo: TERM.section_tipo,
					sectionId: TERM.section_id,
					tipo: 'hierarchy40',
					sqo: {
						section_tipo: [SECTION],
						filter_by_locators: [{ ...TERM, tipo: 'hierarchy40' }],
						limit: 10,
						offset: 0,
					} as never,
				},
				{ userId: -1, isGlobalAdmin: true, isDeveloper: true } as never,
			),
		);
		const found: unknown[] = [];
		const walk = (node: unknown): void => {
			if (Array.isArray(node)) for (const n of node) walk(n);
			else if (node !== null && typeof node === 'object') {
				const record = node as Record<string, unknown>;
				if (record.cell_type === 'img') found.push(...(record.value as unknown[]));
				for (const v of Object.values(record)) walk(v);
			}
		};
		walk(cells);
		expect(found.length).toBe(2);
		return found.slice(column, column + 1);
	};

	test('refused → [""]; admitted → the writer folder in the thumb URL', async () => {
		for (const refused of ['R&D', 'box#2', 'a/../b']) {
			await setFolder(refused);
			expect(await imageCells()).toEqual(['']); // the row is served, its cell has no URL
		}
		await setFolder('/photos/1987/');
		const [url] = (await imageCells()) as [string];
		expect(url).toEndWith(`/thumb/photos/1987/${IMG}_${SECTION}_${GRID_ID}.jpg`); // no file: bare

		// With its file in place the cell carries the version token, so a replaced picture is
		// not served from the browser's cache (RDA-1600).
		const file = absoluteFromRelative(url.slice(config.media.webBase.length));
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, 'the thumb');
		try {
			const { mtimeMs, size } = statSync(file);
			expect(await imageCells()).toEqual([`${url}?dv=${Math.trunc(mtimeMs)}-${size}`]);
		} finally {
			rmSync(file, { force: true });
		}
	});

	test('F6 a translatable picture is named by the language its item is stored in', async () => {
		const base = `${LANG_IMG}_${SECTION}_${GRID_ID}`;
		// the reader works in lg-spa (imageCells)
		for (const [langs, name] of [
			[['lg-eng'], `${base}_lg-eng.jpg`],
			[['lg-eng', 'lg-spa'], `${base}_lg-spa.jpg`],
			[[undefined], `${base}.jpg`],
		] as const) {
			const items = langs.map((lang, index) => ({ id: index + 1, lang, files_info: [] }));
			await sql`
				UPDATE matrix_test
				SET media = media || ${JSON.stringify({ [LANG_IMG]: items })}::text::jsonb
				WHERE section_tipo = ${SECTION} AND section_id = ${GRID_ID}`;
			const [url] = (await imageCells(1)) as [string];
			expect(url.split('/').at(-1)).toBe(name);
		}
	});
});
