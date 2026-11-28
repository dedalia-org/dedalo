/**
 * A locator id BEYOND int4 in the two search doors that inline or cast it —
 * RCD-38 sibling.
 *
 * THE BUG THIS PINS: RCD-38 answered a component_section_id bound past int4
 * exactly (builder_section_id int4Comparison), but two siblings still cast a
 * client-reachable locator id straight to int4:
 *  - the `{mode:'locator_position'}` order (sql_assembler) checked only
 *    Number.isSafeInteger, then inlined `ARRAY[…]::int[]` — a pin like
 *    3000000000 made Postgres abort the WHOLE search (22003) → internal 500;
 *  - the related search (search_related locatorIndexClause) bound
 *    `$n::int` for every locator id — 22003 past int4, 22P02 for a
 *    non-integer id ('abc', 1.5), the same 500 for find, breakdown and count.
 *
 * THE RULE (int4_id.ts, the RCD-38 law): no stored id lies outside int4, so
 * such an id MATCHES NO ROW — never a cast, never a dropped clause. In-range
 * pins keep their rank; an all-out-of-range pin list ranks nothing; a related
 * locator naming such an id finds no owner (OR keeps the other locators'
 * owners, AND finds none).
 *
 * Situation `zzlpi` (matrix_test via test24): host HOST_ID referenced by the
 * three REF_IDS records; dropped with a residue-0 assertion. Rows are the
 * executed engine's answer, never the spelling.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { INT4_MAX, INT4_MIN } from '../../src/core/concepts/section_id.ts';
import { sanitizeClientSqo } from '../../src/core/concepts/sqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	countInverseReferences,
	findInverseReferenceLocators,
	findInverseReferences,
	type RelatedLocatorFilter,
} from '../../src/core/search/search_related.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';

const HOST_SECTION = 'zzlpi1';
const REF_SECTION = 'zzlpi2';
const HOST_ID = 900790;
const REF_IDS = [900791, 900792, 900793];
const ABOVE = INT4_MAX + 1;
const BELOW = INT4_MIN - 1;
const HUGE = 3_000_000_000;

const S = situation({
	name: 'zzlpi locator id int4',
	tld: 'zzlpi',
	nodes: [
		{
			tipo: HOST_SECTION,
			parent: 'test1',
			model: 'section',
			term: { 'lg-spa': 'Anfitrión int4' },
			relations: [{ tipo: 'test24' }],
		},
		{
			tipo: REF_SECTION,
			parent: 'test1',
			model: 'section',
			term: { 'lg-spa': 'Referencias int4' },
			relations: [{ tipo: 'test24' }],
		},
		{
			tipo: 'zzlpi3',
			parent: REF_SECTION,
			model: 'component_portal',
			term: { 'lg-spa': 'Portal' },
			relations: [{ tipo: HOST_SECTION }],
		},
	],
	records: [
		{ section_tipo: HOST_SECTION, section_id: HOST_ID, columns: { data: {} } },
		...REF_IDS.map((id) => ({
			section_tipo: REF_SECTION,
			section_id: id,
			columns: {
				relation: {
					zzlpi3: [
						{
							id: 1,
							type: 'dd151',
							section_tipo: HOST_SECTION,
							section_id: HOST_ID,
							from_component_tipo: 'zzlpi3',
						},
					],
				},
			},
		})),
	],
});

/** The ranked rows of a locator_position search over REF_SECTION pins (executed). */
async function rankedIds(pins: unknown[], fullCount = false): Promise<number[]> {
	const sqo = sanitizeClientSqo({
		section_tipo: [REF_SECTION],
		filter_by_locators: pins.map((id) => ({ section_tipo: REF_SECTION, section_id: id })),
		order: [{ mode: 'locator_position' }],
		limit: 10,
		...(fullCount ? { full_count: true } : {}),
	});
	const query = await buildSearchSql(sqo);
	const rows = (await sql.unsafe(query.sql, query.params as (string | number | null)[])) as {
		section_id?: number;
		full_count?: number | string;
	}[];
	return fullCount ? [Number(rows[0]?.full_count)] : rows.map((row) => Number(row.section_id));
}

const host = (id: unknown): RelatedLocatorFilter =>
	({ section_tipo: HOST_SECTION, section_id: id }) as RelatedLocatorFilter;

const ownerIds = (rows: { section_id: number }[]): number[] =>
	[...new Set(rows.map((row) => Number(row.section_id)))].sort((a, b) => a - b);

describe.if(DB_READY)(
	'a locator id beyond int4 matches no row, never a cast (RCD-38 sibling)',
	() => {
		beforeAll(async () => {
			await ensureSituation(S);
		});

		afterAll(async () => {
			expect(await dropSituation(S)).toBe(0);
		});

		const [first, second, third] = REF_IDS as [number, number, number];

		test('locator_position: out-of-int4 pins are skipped, in-range rank kept', async () => {
			expect(await rankedIds([third, ABOVE, first, BELOW, second])).toEqual([third, first, second]);
			expect(await rankedIds([HUGE, second, first])).toEqual([second, first]);
			// the edge: INT4_MAX / INT4_MIN are in range (no row holds them) and never refused
			expect(await rankedIds([INT4_MAX, first, INT4_MIN, third])).toEqual([first, third]);
			// the paginator count over the same pinned+ordered sqo runs clean
			expect(await rankedIds([second, HUGE, first], true)).toEqual([2]);
		});

		test('locator_position: an all-out-of-int4 pin list ranks no row', async () => {
			expect(await rankedIds([ABOVE, BELOW, HUGE])).toEqual([]);
			// Floor for the `[]` above: the same reader with one in-range pin answers non-empty.
			const floor = await rankedIds([ABOVE, BELOW, HUGE, first]);
			expect(floor).toHaveLength(1);
			expect(floor).toEqual([first]);
		});

		test('related find: an out-of-int4 / non-integer locator id finds no owner', async () => {
			// Floor: the in-range locator finds its three owners (the sink is not blind)
			const inRange = ownerIds(await findInverseReferences([host(HOST_ID)], {}));
			expect(inRange).toHaveLength(3);
			expect(inRange).toEqual(REF_IDS);
			for (const id of [ABOVE, BELOW, HUGE, String(HUGE), 'abc', 1.5]) {
				expect(await findInverseReferences([host(id)], {})).toEqual([]);
				// Floor: OR keeps the in-range locator's owners in the same call
				expect(ownerIds(await findInverseReferences([host(id), host(HOST_ID)], {}))).toEqual(
					REF_IDS,
				);
				// AND: the out-of-int4 clause can hold for no owner
				expect(await findInverseReferences([host(HOST_ID), host(id)], { op: 'AND' })).toEqual([]);
			}
			// Floor for the AND `[]`: the same AND reader over two in-range clauses answers non-empty
			expect(
				ownerIds(await findInverseReferences([host(HOST_ID), host(HOST_ID)], { op: 'AND' })),
			).toEqual(REF_IDS);
		});

		test('related breakdown + count: an out-of-int4 locator id is answered, not a 22003', async () => {
			const inRange = ownerIds(await findInverseReferenceLocators([host(HOST_ID)], {}));
			expect(inRange).toHaveLength(3);
			expect(inRange).toEqual(REF_IDS);
			expect((await countInverseReferences([host(HOST_ID)])).total).toBe(REF_IDS.length);
			for (const id of [ABOVE, BELOW, String(HUGE), 'abc']) {
				expect(await findInverseReferenceLocators([host(id)], {})).toEqual([]);
				expect(ownerIds(await findInverseReferenceLocators([host(id), host(HOST_ID)], {}))).toEqual(
					REF_IDS,
				);
				expect((await countInverseReferences([host(id)])).total).toBe(0);
				expect((await countInverseReferences([host(id), host(HOST_ID)])).total).toBe(
					REF_IDS.length,
				);
			}
		});
	},
);
