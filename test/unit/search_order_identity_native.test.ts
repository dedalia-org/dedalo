/**
 * A SEARCH ORDER NAMES WHAT IT SAYS, AND PAGES ARE A PARTITION (RCY-154 / RCY-155).
 *
 * RCY-154 — a structural column at a HOP: an order path whose last step names
 * `section_id` / `id` (the `component_tipo` shortcut or the `column` form) past
 * a relation hop sorted by the MAIN row's column (a bare `section_id`), and a
 * hop `id` beside a main `id` emitted two `AS id` output columns — an ambiguous
 * ORDER BY (42702 → internal 500). Now the hop column rides its own sort alias.
 *
 * RCY-155 — a multi-section search over sections that SHARE A TABLE (and so
 * share ids: test3 and zzscale1 both live in matrix_test and both start at 1)
 * ordered by section_id alone: rows tied on the id had no defined order, so
 * LIMIT/OFFSET pages could repeat one record and skip another. Now the default
 * order is the full identity (section_id, section_tipo); an explicit order is
 * applied over that totally-ordered set (the all-ties leg pins its paging).
 *
 * OUTCOMES, not spellings: the rows Postgres returns for the assembler's own
 * statement. Fixture: the zzscale corpus (ensureZzScaleCorpus — a tree whose
 * zzscale3 parent locator gives every non-root record ONE parent).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	deleteMatrixRecord,
	insertMatrixRecordWithExplicitId,
} from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	ZZSCALE_LEVEL3_FIRST_ID,
	ZZSCALE_LEVEL3_LAST_ID,
	ZZSCALE_PARENT_COMPONENT,
	ZZSCALE_SECTION,
	ZZSCALE_TOTAL_RECORDS,
} from '../../src/core/test_data/situations/zzscale_constants.ts';
import {
	dropZzScaleCorpus,
	ensureZzScaleCorpus,
	zzScaleResidue,
} from '../../src/core/test_data/situations/zzscale_corpus.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';

interface Row {
	section_id: number;
	section_tipo: string;
	relation: Record<string, { section_id: string | number }[]> | null;
}

/** Execute exactly the statement the assembler emits for `sqo` (superuser scope). */
async function rows(sqo: Record<string, unknown>): Promise<Row[]> {
	const built = await buildSearchSql(sqo as never, {});
	return (await sql.unsafe(built.sql, built.params as never)) as Row[];
}

/** The record's (first) parent id, from its own stored zzscale3 locator. */
function parentOf(row: Row): number | null {
	const locator = row.relation?.[ZZSCALE_PARENT_COMPONENT]?.[0];
	return locator === undefined ? null : Number(locator.section_id);
}

/** Level-3 records only: spread round-robin over the 440 level-2 parents. */
const LEVEL3_FILTER = {
	$and: [
		{
			q: `${ZZSCALE_LEVEL3_FIRST_ID}...${ZZSCALE_LEVEL3_LAST_ID}`,
			path: [{ section_tipo: ZZSCALE_SECTION, component_tipo: 'section_id' }],
		},
	],
};
/** A sortable number component no record of the suite holds (asserted in its leg). */
const UNHELD_ORDER_COMPONENT = 'test1114';
const PARENT_HOP = { section_tipo: ZZSCALE_SECTION, component_tipo: ZZSCALE_PARENT_COMPONENT };

beforeAll(async () => {
	await ensureZzScaleCorpus();
}, 60000);

afterAll(async () => {
	await dropZzScaleCorpus();
	expect(await zzScaleResidue()).toBe(0);
});

describe('RCY-154: a structural column past a hop is the HOP row’s column', () => {
	/** parent id ASC, then the record's own id DESC — two distinguishable keys. */
	const parentThenOwnDesc = (hopStep: Record<string, unknown>) => ({
		section_tipo: [ZZSCALE_SECTION],
		limit: 1000,
		filter: LEVEL3_FILTER,
		order: [
			{ direction: 'ASC', path: [PARENT_HOP, { section_tipo: ZZSCALE_SECTION, ...hopStep }] },
			{ direction: 'DESC', path: [{ section_tipo: ZZSCALE_SECTION, column: 'section_id' }] },
		],
	});

	for (const [form, hopStep] of [
		['component_tipo shortcut', { component_tipo: 'section_id' }],
		['column form', { column: 'section_id' }],
	] as const) {
		test(`${form}: rows sort by the PARENT's id, ties by their own id DESC`, async () => {
			const found = await rows(parentThenOwnDesc(hopStep));
			// floor: the whole level, more than one parent group
			expect(found.length).toBe(ZZSCALE_LEVEL3_LAST_ID - ZZSCALE_LEVEL3_FIRST_ID + 1);
			const keys = found.map((row) => [parentOf(row) as number, Number(row.section_id)] as const);
			expect(new Set(keys.map(([parent]) => parent)).size).toBeGreaterThan(1);
			const expected = [...keys].sort((a, b) => a[0] - b[0] || b[1] - a[1]);
			expect(keys).toEqual(expected);
		});
	}

	test('a main `id` and a hop `id` in one order: no ambiguous column, both keys honoured', async () => {
		const found = await rows({
			section_tipo: [ZZSCALE_SECTION],
			limit: 1000,
			filter: LEVEL3_FILTER,
			order: [
				{ direction: 'DESC', path: [PARENT_HOP, { section_tipo: ZZSCALE_SECTION, column: 'id' }] },
				{ direction: 'ASC', path: [{ section_tipo: ZZSCALE_SECTION, column: 'id' }] },
			],
		});
		expect(found.length).toBe(ZZSCALE_LEVEL3_LAST_ID - ZZSCALE_LEVEL3_FIRST_ID + 1);
		// BOTH keys: the parent's matrix id DESC (it orders as the parent's section_id
		// does — inserted in order), then the row's own matrix id ASC (its section_id,
		// same reason). Floor: several rows per parent, so the second key is exercised.
		const keys = found.map((row) => [parentOf(row) as number, Number(row.section_id)] as const);
		const perParent = new Map<number, number>();
		for (const [parent] of keys) perParent.set(parent, (perParent.get(parent) ?? 0) + 1);
		expect(Math.max(...perParent.values())).toBeGreaterThan(1);
		expect(keys).toEqual([...keys].sort((a, b) => b[0] - a[0] || a[1] - b[1]));
	});

	test('a single HOP section_id order pages as a partition (its ties broken by the row identity)', async () => {
		const sqo = (extra: Record<string, unknown>) => ({
			section_tipo: [ZZSCALE_SECTION],
			filter: LEVEL3_FILTER,
			order: [
				{
					direction: 'ASC',
					path: [PARENT_HOP, { section_tipo: ZZSCALE_SECTION, column: 'section_id' }],
				},
			],
			...extra,
		});
		const WINDOW = 140;
		const PAGE = 7;
		const windowRows = await rows(sqo({ limit: WINDOW }));
		const window = windowRows.map((row) => Number(row.section_id));
		const paged: number[] = [];
		for (let offset = 0; offset < WINDOW; offset += PAGE) {
			paged.push(
				...(await rows(sqo({ limit: PAGE, offset }))).map((row) => Number(row.section_id)),
			);
		}
		expect(new Set(paged).size).toBe(paged.length);
		expect(paged).toEqual(window);
		// the parent key ASC, its ties by the row's own section_id ASC (the identity tail)
		const keys = windowRows.map(
			(row) => [parentOf(row) as number, Number(row.section_id)] as const,
		);
		expect(new Set(keys.map(([parent]) => parent)).size).toBeLessThan(keys.length); // ties exist
		expect(keys).toEqual([...keys].sort((a, b) => a[0] - b[0] || a[1] - b[1]));
	});
});

describe('RCY-155: multi-section pages over a shared table are a partition', () => {
	/** test3 + zzscale1 share matrix_test and ids; the first WINDOW positions hold the ties. */
	const WINDOW = 63; // a whole number of pages
	const PAGE = 7;
	const multi = (extra: Record<string, unknown>) => ({
		section_tipo: ['test3', ZZSCALE_SECTION],
		...extra,
	});
	const identity = (row: Row) => `${row.section_tipo}/${row.section_id}`;

	/** Adjacent rows of DIFFERENT sections sharing a section_id: the ties the leg is about. */
	const crossSectionTies = (window: Row[]): number => {
		let ties = 0;
		for (let index = 1; index < window.length; index += 1) {
			const [before, after] = [window[index - 1] as Row, window[index] as Row];
			if (
				Number(before.section_id) === Number(after.section_id) &&
				before.section_tipo !== after.section_tipo
			)
				ties += 1;
		}
		return ties;
	};

	test('a structural section_id DESC order: every cross-section tie is broken by section_tipo ASC (never the plan)', async () => {
		const window = await rows(
			multi({
				limit: WINDOW,
				order: [
					{ direction: 'DESC', path: [{ section_tipo: ZZSCALE_SECTION, column: 'section_id' }] },
				],
				filter: {
					$and: [
						{
							q: '1...27',
							path: [{ section_tipo: ZZSCALE_SECTION, component_tipo: 'section_id' }],
						},
					],
				},
			}),
		);
		expect(crossSectionTies(window)).toBeGreaterThan(0);
		for (let index = 1; index < window.length; index += 1) {
			const [before, after] = [window[index - 1] as Row, window[index] as Row];
			if (Number(before.section_id) === Number(after.section_id)) {
				expect(before.section_tipo < after.section_tipo).toBe(true); // 'test3' < 'zzscale1'
			}
		}
	});

	for (const [label, extra] of [
		['default order', {}],
		[
			'explicit section_id order',
			{
				order: [
					{ direction: 'ASC', path: [{ section_tipo: ZZSCALE_SECTION, column: 'section_id' }] },
				],
			},
		],
		[
			// test1114 (a component_number) is held by NO record of either section:
			// every row ties on the explicit key (NULL), only the identity breaks it.
			// The leg asserts the null itself (UNHELD_ORDER_COMPONENT check below).
			'explicit order on a key every row ties on',
			{
				order: [
					{
						direction: 'DESC',
						path: [{ section_tipo: 'test3', component_tipo: UNHELD_ORDER_COMPONENT }],
					},
				],
			},
		],
	] as const) {
		test(`${label}: every page of ${PAGE} is disjoint and their union is the first ${WINDOW}`, async () => {
			const windowRows = await rows(multi({ ...extra, limit: WINDOW }));
			// floor: the window really holds cross-section ties (else nothing is proven)
			expect(crossSectionTies(windowRows)).toBeGreaterThan(0);
			if ('order' in extra && JSON.stringify(extra).includes(UNHELD_ORDER_COMPONENT)) {
				const held =
					await sql`SELECT count(*)::int AS n FROM matrix_test WHERE number ? ${UNHELD_ORDER_COMPONENT}`;
				expect(held[0]?.n).toBe(0);
			}
			const window = windowRows.map(identity);
			const paged: string[] = [];
			for (let offset = 0; offset < WINDOW; offset += PAGE) {
				paged.push(...(await rows(multi({ ...extra, limit: PAGE, offset }))).map(identity));
			}
			expect(new Set(paged).size).toBe(paged.length); // no record served twice
			expect(paged).toEqual(window); // none skipped, same order
		});
	}
});

describe('RCY-038: a date sort survives any stored time', () => {
	// Scratch rows of the zz corpus section, past its tree, each carrying a date
	// (test145, test3's component_date) whose `start.time` no bigint holds — or no number.
	const DATE_COMPONENT = 'test145';
	// ids just past the corpus (derived, never magic): swept BEFORE (a killed run's
	// leftovers) and after, with a zero-residue check
	const FIRST = ZZSCALE_TOTAL_RECORDS + 1;
	const SCRATCH: readonly [number, unknown][] = [
		[FIRST, 100],
		[FIRST + 1, 1.5],
		[FIRST + 2, 1e30],
		[FIRST + 3, 'not a time'],
		[FIRST + 4, '42'],
	];
	/** The scratch rows as offsets of FIRST, sorted by one date field. */
	const sortedBy = async (component_tipo: string, direction: 'ASC' | 'DESC') => {
		const sorted = await rows({
			section_tipo: [ZZSCALE_SECTION],
			limit: 10,
			filter: scratchFilter,
			order: [{ direction, path: [{ section_tipo: ZZSCALE_SECTION, component_tipo }] }],
		});
		return sorted.map((row) => Number(row.section_id) - FIRST);
	};
	const sweepScratch = async () => {
		for (const [sectionId] of SCRATCH) {
			await deleteMatrixRecord('matrix_test', ZZSCALE_SECTION, sectionId);
		}
	};
	const scratchFilter = {
		$and: [
			{
				q: `${FIRST}...${FIRST + 4}`,
				path: [{ section_tipo: ZZSCALE_SECTION, component_tipo: 'section_id' }],
			},
		],
	};

	test('fractional, huge and non-numeric times sort (numeric, NULL last) — never a failed list', async () => {
		await assertTestDatabase('search_order_identity_native RCY-038 scratch');
		await sweepScratch();
		try {
			for (const [sectionId, time] of SCRATCH) {
				await insertMatrixRecordWithExplicitId('matrix_test', ZZSCALE_SECTION, sectionId, {
					date: { [DATE_COMPONENT]: [{ id: 1, start: { year: 2000, time } }] },
				});
			}
			expect(await sortedBy(DATE_COMPONENT, 'ASC')).toEqual([1, 4, 0, 2, 3]);
		} finally {
			await sweepScratch();
		}
		const residue = await sql`SELECT count(*)::int AS n FROM matrix_test
			WHERE section_tipo = ${ZZSCALE_SECTION} AND section_id BETWEEN ${FIRST} AND ${FIRST + 4}`;
		expect(residue[0]?.n).toBe(0);
	});

	test('RDA-680: a duration (date_mode period) sorts by its length', async () => {
		await assertTestDatabase('search_order_identity_native RDA-680 scratch');
		await sweepScratch();
		try {
			// test173 is test3's period field; the fourth record holds no duration
			for (const [offset, day] of [45, 3, 400, null, 10].entries()) {
				const item = { id: 1, period: { day, time: (day ?? 0) * 86400 } };
				await insertMatrixRecordWithExplicitId(
					'matrix_test',
					ZZSCALE_SECTION,
					FIRST + offset,
					day === null ? {} : { date: { test173: [item] } },
				);
			}
			expect(await sortedBy('test173', 'ASC')).toEqual([1, 4, 0, 2, 3]);
			expect(await sortedBy('test173', 'DESC')).toEqual([2, 0, 4, 1, 3]);
		} finally {
			await sweepScratch();
		}
	});
});
