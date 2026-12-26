/**
 * DEEP-PATH CONTAINMENT SHAPE (src/core/search/deep_path.ts) — a POSITIVE
 * semi-join in a positive context whose source tables matrix_relation_index
 * does NOT cover (matrix_activity, the activity "who" filter) is walked back
 * through each source table's own GIN index on `relation`, and answers
 * exactly what the correlated (forward) shape answers.
 *
 * Situation (scratch TLD zzcontain, swept after): virtual siblings of test3 —
 * zzcontain1 stored in matrix_activity (the uncovered main table), zzcontain2
 * in matrix_list (an off-table middle record), zzcontain3 in matrix_test (the
 * step/leaf records). Hop test54 → leaf test52.
 *
 * Locator identity cases (the forward join's int-range-guarded section_id):
 * an int id and its text twin match; a zero-padded text id, a float-valued
 * id (7.0 — jsonb `@>` is numeric-equal, so only the re-check refuses it) and
 * the right id under another section_tipo do not; an out-of-int-range id (int
 * or text) and a non-numeric one match nothing, as forward.
 *
 * Hop ACL (SEC-02): under a scope whose record predicate hides the leaf or the
 * intermediate step record, the walked-back answer is the forward one (empty),
 * with a non-empty control. A source table without a GIN index on `relation`
 * keeps the forward shape.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sanitizeClientSqo } from '../../src/core/concepts/sqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { conformFilter } from '../../src/core/search/conform.ts';
import { planDeepFilters } from '../../src/core/search/deep_path.ts';
import { ParamsCollector } from '../../src/core/search/params.ts';
import { relationGinIndexCovers } from '../../src/core/search/search_store.ts';
import { renderConformedFilter } from '../../src/core/search/sql_assembler.ts';
import type { SqlFrontierScope } from '../../src/core/security/frontier_scope.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';

const MAIN = 'zzcontain1'; // matrix_activity
const OFF = 'zzcontain2'; // matrix_list
const STEP = 'zzcontain3'; // matrix_test
const HOP = 'test54';
const LEAF = 'test52';

const T1 = 1; // 'zzcont alpha'
const T2 = 2; // 'zzcont beta'
const END = 3; // 'zzcontend'
const MID = 4; // → END
const OFF_MID = 5; // zzcontain2 (matrix_list) → END

const A_INT = 11; // → T1
const A_BETA = 12; // → T2
const A_TEXT = 13; // → "1"
const A_PADDED = 14; // → "01"
const A_FLOAT = 15; // → 1.0 (written raw below)
const A_NONE = 16;
const A_OTHER_TIPO = 17; // → zzcontain2/1
const A_BIG_INT = 18; // → 2147483648 (past int4)
const A_BIG_TEXT = 19; // → "2147483648"
const A_ALPHA = 20; // → "x1"
const C_MID = 21; // → MID → END
const C_OFF = 22; // → zzcontain2/OFF_MID (off the step table) → END
const SINGLE = [
	A_INT,
	A_BETA,
	A_TEXT,
	A_PADDED,
	A_FLOAT,
	A_NONE,
	A_OTHER_TIPO,
	A_BIG_INT,
	A_BIG_TEXT,
	A_ALPHA,
];
const CHAIN = [C_MID, C_OFF];

const loc = (sectionId: number | string, sectionTipo: string = STEP) => ({
	type: 'dd151',
	section_id: sectionId,
	section_tipo: sectionTipo,
	from_component_tipo: HOP,
});
const links = (...locators: ReturnType<typeof loc>[]) => ({ relation: { [HOP]: locators } });
const text = (value: string) => ({ string: { [LEAF]: [{ id: 1, lang: 'lg-nolan', value }] } });

const SITUATION = situation({
	tld: 'zzcontain',
	name: 'search_deep_path_containment_native',
	nodes: [
		{ tipo: MAIN, model: 'section', relations: [{ tipo: 'test3' }, { tipo: 'dd628' }] },
		{ tipo: OFF, model: 'section', relations: [{ tipo: 'test3' }, { tipo: 'dd22' }] },
		{ tipo: STEP, model: 'section', relations: [{ tipo: 'test3' }, { tipo: 'test24' }] },
	],
	records: [
		{ section_tipo: STEP, section_id: T1, columns: text('zzcont alpha') },
		{ section_tipo: STEP, section_id: T2, columns: text('zzcont beta') },
		{ section_tipo: STEP, section_id: END, columns: text('zzcontend') },
		{ section_tipo: STEP, section_id: MID, columns: links(loc(END)) },
		{ section_tipo: OFF, section_id: OFF_MID, columns: links(loc(END)) },
		{ section_tipo: MAIN, section_id: A_INT, columns: links(loc(T1)) },
		{ section_tipo: MAIN, section_id: A_BETA, columns: links(loc(T2)) },
		{ section_tipo: MAIN, section_id: A_TEXT, columns: links(loc(String(T1))) },
		{ section_tipo: MAIN, section_id: A_PADDED, columns: links(loc(`0${T1}`)) },
		{ section_tipo: MAIN, section_id: A_FLOAT, columns: {} },
		{ section_tipo: MAIN, section_id: A_NONE, columns: {} },
		{ section_tipo: MAIN, section_id: A_OTHER_TIPO, columns: links(loc(T1, OFF)) },
		{ section_tipo: MAIN, section_id: A_BIG_INT, columns: links(loc(2147483648)) },
		{ section_tipo: MAIN, section_id: A_BIG_TEXT, columns: links(loc('2147483648')) },
		{ section_tipo: MAIN, section_id: A_ALPHA, columns: links(loc('x1')) },
		{ section_tipo: MAIN, section_id: C_MID, columns: links(loc(MID)) },
		{ section_tipo: MAIN, section_id: C_OFF, columns: links(loc(OFF_MID, OFF)) },
	],
});

const oneHop = (q: string) => ({
	q,
	path: [
		{ section_tipo: MAIN, component_tipo: HOP },
		{ section_tipo: STEP, component_tipo: LEAF },
	],
});
const twoHop = (q: string) => ({
	q,
	path: [
		{ section_tipo: MAIN, component_tipo: HOP },
		{ section_tipo: STEP, component_tipo: HOP },
		{ section_tipo: STEP, component_tipo: LEAF },
	],
});
/** The forward twin: under a negation a semi-join is never walked back. */
const correlated = (leaf: unknown) => ({ $and: [{ $not: [{ $not: [leaf] }] }] });

async function run(
	filter: unknown,
	universe: readonly number[],
	sections: string[] = [MAIN],
): Promise<{ ids: number[]; shape: 'containment' | 'reversed' | 'forward' }> {
	const built = await buildSearchSql(
		sanitizeClientSqo(structuredClone({ section_tipo: sections, limit: 'all', filter }) as never),
		{},
	);
	const rows = (await sql.unsafe(built.sql, built.params as never[])) as {
		section_tipo: string;
		section_id: number;
	}[];
	const shape = built.sql.includes(`relation @> jsonb_build_object('${HOP}'`)
		? 'containment'
		: built.sql.includes('FROM matrix_relation_index AS ri_')
			? 'reversed'
			: 'forward';
	return {
		ids: rows
			.filter((row) => row.section_tipo === MAIN)
			.map((row) => Number(row.section_id))
			.filter((id) => universe.includes(id))
			.sort((a, b) => a - b),
		shape,
	};
}

/**
 * Conformed, planned and rendered the way the assembler does, under an
 * INTERNAL scope (its record predicate is each hop's ACL) hiding `hidden`
 * step records; `mainTables` is what planDeepFilters judges the shape on.
 */
async function scoped(
	filter: Record<string, unknown>,
	universe: readonly number[],
	hidden: readonly number[],
	mainTables: readonly string[] = ['matrix_activity'],
): Promise<{ ids: number[]; shape: 'containment' | 'other' }> {
	const scope: SqlFrontierScope = {
		surface: 'search',
		door: 'search.path',
		mainSectionTipos: [],
		recordPredicate: async ({ alias }) =>
			hidden.length === 0 ? '' : `${alias}.section_id NOT IN (${hidden.join(', ')})`,
	};
	const conformed = await conformFilter(filter, 'm', 'matrix_activity', scope);
	const planned = await planDeepFilters(conformed, mainTables, {});
	const params = new ParamsCollector();
	const where = renderConformedFilter(planned, params);
	const rows = (await sql.unsafe(
		`SELECT m.section_id FROM matrix_activity AS m WHERE m.section_tipo = '${MAIN}' AND (${where})`,
		params.toArray() as never[],
	)) as { section_id: number }[];
	return {
		ids: rows
			.map((row) => Number(row.section_id))
			.filter((id) => universe.includes(id))
			.sort((a, b) => a - b),
		shape: where.includes(`relation @> jsonb_build_object('${HOP}'`) ? 'containment' : 'other',
	};
}

describe.if(DB_READY)('deep-path containment: uncovered source tables, exact answer', () => {
	beforeAll(async () => {
		await assertTestDatabase('search_deep_path_containment_native');
		await dropSituation(SITUATION);
		await ensureSituation(SITUATION);
		// 1.0: JSON.stringify cannot write a float-valued integer — raw jsonb.
		await sql.unsafe(
			`UPDATE matrix_activity SET relation = jsonb_build_object($1::text, jsonb_build_array(jsonb_build_object('type', 'dd151', 'section_tipo', $2::text, 'section_id', 1.0, 'from_component_tipo', $1::text))) WHERE section_tipo = $3 AND section_id = $4`,
			[HOP, STEP, MAIN, A_FLOAT],
		);
	});
	afterAll(async () => {
		expect(await dropSituation(SITUATION)).toBe(0);
	});

	test('the situation holds: matrix_activity is GIN-indexed, not relation-index covered', async () => {
		expect(await relationGinIndexCovers(['matrix_activity', 'matrix_test'])).toBe(true);
		// a relation column without a GIN index keeps the correlated shape
		expect(await relationGinIndexCovers(['matrix_pending_task'])).toBe(false);
		const raw = (await sql.unsafe(
			`SELECT relation->$1->0->>'section_id' AS id FROM matrix_activity WHERE section_tipo = $2 AND section_id = $3`,
			[HOP, MAIN, A_FLOAT],
		)) as { id: string }[];
		expect(raw[0]?.id).toBe('1.0');
	});

	test('one hop: containment, the forward answer (int + text ids only)', async () => {
		const walked = await run({ $and: [oneHop('zzcont alpha')] }, SINGLE);
		const forward = await run(correlated(oneHop('zzcont alpha')), SINGLE);
		expect(walked.shape).toBe('containment');
		expect(forward.shape).toBe('forward');
		expect(forward.ids).toEqual([A_INT, A_TEXT]);
		expect(walked.ids).toEqual(forward.ids);
	});

	test('two hops: the middle record is a row of the step table (off-table locator reaches nothing)', async () => {
		const walked = await run({ $and: [twoHop('zzcontend')] }, CHAIN);
		const forward = await run(correlated(twoHop('zzcontend')), CHAIN);
		expect(walked.shape).toBe('containment');
		expect(forward.ids).toEqual([C_MID]);
		expect(walked.ids).toEqual(forward.ids);
	});

	test("'!*' and $not stay correlated", async () => {
		const none = await run({ $and: [oneHop('!*')] }, SINGLE);
		expect(none.shape).toBe('forward');
		// no reached record holds a value: every main row but the three that do
		expect(none.ids).toEqual([
			A_PADDED,
			A_FLOAT,
			A_NONE,
			A_OTHER_TIPO,
			A_BIG_INT,
			A_BIG_TEXT,
			A_ALPHA,
		]);
		const negated = await run({ $and: [{ $not: [oneHop('zzcont alpha')] }] }, SINGLE);
		expect(negated.shape).toBe('forward');
		expect(negated.ids).toEqual([
			A_BETA,
			A_PADDED,
			A_FLOAT,
			A_NONE,
			A_OTHER_TIPO,
			A_BIG_INT,
			A_BIG_TEXT,
			A_ALPHA,
		]);
	});

	test('hop ACL: a hidden leaf or intermediate record is not walked back to (forward answer)', async () => {
		const cases: [unknown, readonly number[], number[], number[]][] = [
			[oneHop('zzcont alpha'), SINGLE, [T2], [A_INT, A_TEXT]], // control
			[oneHop('zzcont alpha'), SINGLE, [T1], []], // the leaf hidden
			[twoHop('zzcontend'), CHAIN, [T1], [C_MID]], // control
			[twoHop('zzcontend'), CHAIN, [MID], []], // the intermediate hidden
			[twoHop('zzcontend'), CHAIN, [END], []], // the leaf hidden
		];
		for (const [leaf, universe, hidden, expected] of cases) {
			const walked = await scoped({ $and: [leaf] }, universe, hidden);
			const forward = await scoped(correlated(leaf), universe, hidden);
			expect(walked.shape).toBe('containment');
			expect(forward.shape).toBe('other');
			expect(forward.ids).toEqual(expected);
			expect(walked.ids).toEqual(expected);
		}
	});

	test('a source table without a GIN index on relation keeps the forward shape', async () => {
		// matrix_pending_task: a relation column, no GIN index (asserted above).
		const kept = await scoped(
			{ $and: [oneHop('zzcont alpha')] },
			SINGLE,
			[],
			['matrix_pending_task'],
		);
		expect(kept.shape).toBe('other');
		expect(kept.ids).toEqual([A_INT, A_TEXT]);
	});

	test('several main tables (UNION): each branch takes its own table’s shape, same answer', async () => {
		// RDA-159: the filter is rendered per table, so the log's branch walks back alone
		for (const sections of [
			[MAIN, 'test3'],
			['test3', MAIN],
		]) {
			const result = await run({ $and: [oneHop('zzcont alpha')] }, SINGLE, sections);
			expect(result.shape).toBe('containment');
			expect(result.ids).toEqual([A_INT, A_TEXT]);
		}
	});

	test('several main tables read alike: one render, never walked back', async () => {
		const tables = ['matrix_activity', 'matrix_test'];
		const kept = await scoped({ $and: [oneHop('zzcont alpha')] }, SINGLE, [], tables);
		expect(kept.shape).toBe('other');
		expect(kept.ids).toEqual([A_INT, A_TEXT]);
	});
});
