/**
 * THE TREE'S READ BOUNDS — TS-native gates for RC deep audit RCX-107 (mode B
 * cap), RCX-109 (search tree per-level + whole-answer cut, `truncated`) and RC
 * delta re-audit RCY-224 (a cut level is DESCRIBED: `level_pagination`).
 * Wire: engineering/wire_contract/WC-2026-12-06-tree-node-record-scope.md.
 *
 * WHY A SEPARATE FILE. The bounds need levels larger than the bounds: 305
 * children under one parent, and 17 × 300 under seventeen parents so the
 * answer crosses TREE_SEARCH_MAX_NODES (5000). ts_search_native owns a
 * 1000-id surface for its shape contracts; these fixtures need their own.
 *
 * WHAT IS PINNED
 *   B1. mode B: more than CLIENT_MAX_LIMIT DISTINCT children → refused
 *       (request.invalid_options naming the max), never cut; the same length
 *       made of repeats is accepted (the cap counts distinct addresses).
 *   S1. a level of 305 under a hit's ancestor: the answer shows the first
 *       TREE_SEARCH_SIBLINGS_PER_LEVEL siblings plus the hit, says
 *       `truncated`, and describes the level as {total: 305, limit: 300,
 *       offset: 0} under the ancestor's ts_id — the client keeps that pager.
 *   S2. a level shown whole carries NO level_pagination entry.
 *   S3. seventeen 300-levels: the answer stops at the node budget (every hit
 *       still placed), says `truncated`, and every level the budget cut is
 *       described with limit < total (the positions it really covers).
 *
 * SCRATCH SURFACE (this file only): matrix_test, section_tipo 'test3',
 * section_id 971000-976999, plus matrix_time_machine on the same range. Direct
 * INSERT (no counter bump); swept before and after, fail-loud residue check.
 * A run refuses to start when the range holds a row it did not write.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { CLIENT_MAX_LIMIT } from '../../src/core/concepts/sqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	searchThesaurus,
	TREE_SEARCH_MAX_NODES,
	TREE_SEARCH_SIBLINGS_PER_LEVEL,
} from '../../src/core/ts_object/search.ts';
import { getChildrenData } from '../../src/core/ts_object/ts_api.ts';

const SECTION = 'test3';
const PARENT_TIPO = 'test71'; // component_relation_parent of test3
const TERM_TIPO = 'test52'; // component_input_text (the thesaurus term)

const ID_MIN = 971000;
const ID_MAX = 976999;
/** S1: one parent, 305 children (971001..971305). */
const WIDE_PARENT = 971000;
const WIDE_COUNT = 305;
/** S2: one parent, 3 children (971401..971403). */
const NARROW_PARENT = 971400;
/** S3: seventeen parents (971500..971516), 300 children each from 972000. */
const BUDGET_PARENTS = 17;
const BUDGET_PARENT_MIN = 971500;
const BUDGET_CHILD_MIN = 972000;

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

/** Rows `ids` under `parentId` (null = rootless), each with `termOf(id)` — one INSERT. */
async function seedRows(
	ids: readonly number[],
	parentId: number | null,
	termOf: (id: number) => string,
): Promise<void> {
	await assertTestDatabase('ts_search_bounds_native seed');
	const relationOf = () =>
		parentId === null
			? {}
			: {
					[PARENT_TIPO]: [
						{
							id: 1,
							type: 'dd47',
							section_id: String(parentId),
							section_tipo: SECTION,
							from_component_tipo: PARENT_TIPO,
						},
					],
				};
	await sql.unsafe(
		`INSERT INTO matrix_test (section_tipo, section_id, relation, "string")
		 SELECT $1, t.id, $2::text::jsonb, jsonb_build_object($3::text,
		        jsonb_build_array(jsonb_build_object('id', 1, 'lang', 'lg-eng', 'value', t.term)))
		 FROM unnest($4::int[], $5::text[]) AS t(id, term)`,
		[SECTION, JSON.stringify(relationOf()), TERM_TIPO, ids, ids.map(termOf)],
	);
}

const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

async function sweepScratch(): Promise<void> {
	await assertTestDatabase('ts_search_bounds_native sweep');
	for (const table of ['matrix_test', 'matrix_time_machine']) {
		await sql.unsafe(
			`DELETE FROM "${table}" WHERE section_tipo = $1 AND section_id BETWEEN $2 AND $3`,
			[SECTION, ID_MIN, ID_MAX],
		);
	}
}

async function residue(): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT (SELECT count(*) FROM matrix_test WHERE section_tipo = $1 AND section_id BETWEEN $2 AND $3)
		      + (SELECT count(*) FROM matrix_time_machine WHERE section_tipo = $1 AND section_id BETWEEN $2 AND $3) AS n`,
		[SECTION, ID_MIN, ID_MAX],
	)) as { n: number | string }[];
	return Number(rows[0]?.n ?? 0);
}

/** The thesaurus SQO the client sends: one contains-filter on the term component. */
function termSqo(term: string): Record<string, unknown> {
	return {
		id: 'thesaurus',
		section_tipo: [SECTION],
		limit: 100,
		offset: 0,
		filter: {
			$and: [{ q: term, path: [{ section_tipo: SECTION, component_tipo: TERM_TIPO }] }],
		},
		select: [],
	};
}

const tsId = (id: number) => `${SECTION}_${id}`;

beforeAll(async () => {
	if ((await residue()) !== 0) {
		throw new Error(
			`ts_search_bounds_native: ${SECTION} ${ID_MIN}-${ID_MAX} is occupied — refusing to write over rows this gate did not create (sweep a crashed run by hand).`,
		);
	}
	await seedRows([WIDE_PARENT], null, () => 'zzbound wide parent');
	// the hit is the LAST child: past the first 300 positions
	await seedRows(range(WIDE_PARENT + 1, WIDE_COUNT), WIDE_PARENT, (id) =>
		id === WIDE_PARENT + WIDE_COUNT ? 'zzboundwidehit' : `zzbound wide child ${id}`,
	);
	await seedRows([NARROW_PARENT], null, () => 'zzbound narrow parent');
	await seedRows(range(NARROW_PARENT + 1, 3), NARROW_PARENT, (id) =>
		id === NARROW_PARENT + 1 ? 'zzboundnarrowhit' : `zzbound narrow child ${id}`,
	);
	for (let p = 0; p < BUDGET_PARENTS; p++) {
		const parent = BUDGET_PARENT_MIN + p;
		const first = BUDGET_CHILD_MIN + p * TREE_SEARCH_SIBLINGS_PER_LEVEL;
		await seedRows([parent], null, () => `zzbound budget parent ${parent}`);
		await seedRows(range(first, TREE_SEARCH_SIBLINGS_PER_LEVEL), parent, (id) =>
			id === first ? 'zzboundbudgethit' : `zzbound budget child ${id}`,
		);
	}
	await clearOntologyDerivedCaches();
}, 120000);

afterAll(async () => {
	await sweepScratch();
	const left = await residue();
	if (left !== 0) throw new Error(`ts_search_bounds_native: scratch residue ${left} rows`);
});

describe('get_children_data mode B is capped (RCX-107)', () => {
	const request = (children: unknown[]) =>
		({
			dd_api: 'dd_ts_api',
			action: 'get_children_data',
			source: { section_tipo: SECTION, section_id: WIDE_PARENT, children },
		}) as never;

	test('more than CLIENT_MAX_LIMIT distinct children → request.invalid_options, nothing cut', async () => {
		const distinct = range(0, CLIENT_MAX_LIMIT + 1).map((i) => ({
			section_tipo: SECTION,
			section_id: ID_MIN + 9000 + i,
		}));
		let code: unknown = null;
		let coordinates: unknown = null;
		try {
			await getChildrenData(request(distinct), SUPERUSER);
		} catch (error) {
			code = (error as { code?: unknown }).code;
			coordinates = (error as { coordinates?: unknown }).coordinates;
		}
		expect(code).toBe('request.invalid_options');
		expect(coordinates).toMatchObject({ field: 'source.children', max: CLIENT_MAX_LIMIT });
	}, 60000);

	test('the same length made of REPEATS is accepted (the cap counts distinct addresses)', async () => {
		const repeats = range(0, CLIENT_MAX_LIMIT + 1).map(() => ({
			section_tipo: SECTION,
			section_id: WIDE_PARENT + 1,
		}));
		const response = (await getChildrenData(request(repeats), SUPERUSER)) as {
			data?: { ar_children_data?: unknown[] };
		};
		expect(response.data?.ar_children_data).toHaveLength(1);
	}, 60000);
});

describe('tree search is bounded and the cut is described (RCX-109, RCY-224)', () => {
	test('S1: a 305-level shows 300 + the hit, says truncated, and carries its page', async () => {
		const answer = await searchThesaurus(termSqo('zzboundwidehit'), SUPERUSER);
		const level = answer.result.filter((node) => node.ts_parent === tsId(WIDE_PARENT));
		expect(answer.found.map((hit) => hit.section_id)).toEqual([WIDE_PARENT + WIDE_COUNT]);
		expect(level.length).toBe(TREE_SEARCH_SIBLINGS_PER_LEVEL + 1);
		expect(level.map((node) => node.ts_id)).toContain(tsId(WIDE_PARENT + WIDE_COUNT));
		expect(answer.truncated).toBe(true);
		expect(answer.level_pagination).toEqual({
			[tsId(WIDE_PARENT)]: { total: WIDE_COUNT, limit: TREE_SEARCH_SIBLINGS_PER_LEVEL, offset: 0 },
		});
	}, 120000);

	test('S2: a level shown whole carries no page and no truncation', async () => {
		const answer = await searchThesaurus(termSqo('zzboundnarrowhit'), SUPERUSER);
		expect(answer.result.filter((node) => node.ts_parent === tsId(NARROW_PARENT))).toHaveLength(3);
		expect(answer.truncated).toBe(false);
		expect(answer.level_pagination).toEqual({});
	}, 60000);

	test('S3: seventeen 300-levels stop at the node budget; every cut level is described truly', async () => {
		const answer = await searchThesaurus(termSqo('zzboundbudgethit'), SUPERUSER);
		const hits = answer.found.map((hit) => tsId(hit.section_id));
		expect(hits).toHaveLength(BUDGET_PARENTS);
		const ids = new Set(answer.result.map((node) => node.ts_id));
		for (const hit of hits) expect(ids.has(hit)).toBe(true); // every hit still placed
		// budget + the path nodes placed past it (each later hit and its root)
		expect(answer.result.length).toBeLessThanOrEqual(TREE_SEARCH_MAX_NODES + 2 * BUDGET_PARENTS);
		expect(answer.result.length).toBeLessThan(
			BUDGET_PARENTS * (TREE_SEARCH_SIBLINGS_PER_LEVEL + 1),
		);
		expect(answer.truncated).toBe(true);
		const cut = Object.entries(answer.level_pagination);
		expect(cut.length).toBeGreaterThan(0);
		for (const [parentTsId, page] of cut) {
			expect(page.total).toBe(TREE_SEARCH_SIBLINGS_PER_LEVEL);
			expect(page.offset).toBe(0);
			expect(page.limit).toBeLessThan(page.total);
			// the page's leading positions are really there (scope prunes nothing for root)
			const shown = answer.result.filter((node) => node.ts_parent === parentTsId);
			expect(shown.length).toBeGreaterThanOrEqual(page.limit);
		}
		// a level the budget never reached is whole: no entry
		const first = answer.found[0] as { section_id: number };
		const firstParent =
			BUDGET_PARENT_MIN +
			Math.floor((first.section_id - BUDGET_CHILD_MIN) / TREE_SEARCH_SIBLINGS_PER_LEVEL);
		expect(answer.level_pagination[tsId(firstParent)]).toBeUndefined();
	}, 300000);
});
