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
import { sql } from '../../src/core/db/postgres.ts';
import {
	ZZSCALE_LEVEL3_FIRST_ID,
	ZZSCALE_LEVEL3_LAST_ID,
	ZZSCALE_ORDER_COMPONENT,
	ZZSCALE_PARENT_COMPONENT,
	ZZSCALE_SECTION,
} from '../../src/core/test_data/situations/zzscale_constants.ts';
import {
	dropZzScaleCorpus,
	ensureZzScaleCorpus,
} from '../../src/core/test_data/situations/zzscale_corpus.ts';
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
const PARENT_HOP = { section_tipo: ZZSCALE_SECTION, component_tipo: ZZSCALE_PARENT_COMPONENT };

beforeAll(async () => {
	await ensureZzScaleCorpus();
}, 60000);

afterAll(async () => {
	await dropZzScaleCorpus();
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
		// the parent's matrix id orders as the parent's section_id does (inserted in order)
		const parents = found.map((row) => parentOf(row) as number);
		expect(parents).toEqual([...parents].sort((a, b) => b - a));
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

	test('the fixture really has ids shared by both sections (else nothing ties)', async () => {
		const all = await rows(multi({ limit: WINDOW }));
		const ids = all.map((row) => Number(row.section_id));
		expect(new Set(ids).size).toBeLessThan(ids.length);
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
			// zzscale5 (the sibling-order number) is held by NO record of either
			// section here: every row ties on the explicit key, only the identity breaks it
			'explicit order on a key every row ties on',
			{
				order: [
					{
						direction: 'DESC',
						path: [{ section_tipo: ZZSCALE_SECTION, component_tipo: ZZSCALE_ORDER_COMPONENT }],
					},
				],
			},
		],
	] as const) {
		test(`${label}: every page of ${PAGE} is disjoint and their union is the first ${WINDOW}`, async () => {
			const window = (await rows(multi({ ...extra, limit: WINDOW }))).map(identity);
			const paged: string[] = [];
			for (let offset = 0; offset < WINDOW; offset += PAGE) {
				paged.push(...(await rows(multi({ ...extra, limit: PAGE, offset }))).map(identity));
			}
			expect(new Set(paged).size).toBe(paged.length); // no record served twice
			expect(paged).toEqual(window); // none skipped, same order
		});
	}
});
