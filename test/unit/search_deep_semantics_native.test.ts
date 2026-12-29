/**
 * DEEP-PATH FILTER SEMANTICS — the record-level meaning of a filter leaf whose
 * path crosses a relation hop (WC-2026-09-29-search-deep-leaf-mixed-rule).
 *
 * R(m) = the related records main record m reaches through the path. A deep
 * leaf answers over R(m), never over one joined row:
 *
 *  - positive ('alpha', '=1939', '*')  → SOME r in R(m) matches;
 *  - negative ('-alpha', '!*', $not)   → NO r in R(m) matches the positive
 *    twin (records with no relation, or a dangling one, match);
 *  - '!=' (neq)                        → some r in R(m) has a value AND no
 *    r in R(m) equals it.
 *
 * THE MIXED RULE (owner decision 2026-09-29) for sibling leaves under an AND:
 *  - positive leaves on DIFFERENT fields of the same path describe ONE related
 *    record ('beta' AND 1939 = one related record holding both);
 *  - positive leaves on the SAME field are matched independently ('alpha' AND
 *    'beta' = one record with alpha, possibly another with beta) — and a
 *    repeated field makes every positive leaf of that path independent;
 *  - a negative leaf never shares a record: it always means "no related
 *    record matches".
 *
 * Situation: test3 records (matrix_test) at explicit ids, hop test54
 * (component_relation_related) → fields test52 (component_input_text) and
 * test22 (component_number). Records are created here and swept after; answers
 * are intersected with the ids this file owns, so the ambient corpus cannot
 * change them.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ddDateToSeconds } from '../../src/core/concepts/dd_date_time.ts';
import { sanitizeClientSqo } from '../../src/core/concepts/sqo.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { conformFilter } from '../../src/core/search/conform.ts';
import { sharedTextsOf } from '../../src/core/search/leaf_law.ts';
import { searchOperatorsInfo } from '../../src/core/search/search_operators.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const HOP = 'test54';
const TEXT = 'test52';
const NUMBER = 'test22';

// Related records: [text, number]
const T1 = 932201; // 'zzdeep alpha one', 1939
const T2 = 932202; // 'zzdeep beta two', 1940
const T3 = 932203; // 'zzdeep alpha beta', 1940
const T4 = 932204; // no text, 1939
const T5 = 932205; // 'zzdeep beta five', 1939
// Main records
const M1 = 932211; // → T1
const M2 = 932212; // → T2
const M3 = 932213; // → T1, T2
const M4 = 932214; // → T3
const M5 = 932215; // no locator
const M6 = 932216; // → a record that does not exist
const M7 = 932217; // → T2, T4 (beta on one record, 1939 on another)
const M8 = 932218; // → T5 (beta AND 1939 on the same record)
const MISSING = 932299;
const MAINS = [M1, M2, M3, M4, M5, M6, M7, M8];
// Second universe — relation-family leaves and a two-hop chain (hop test54
// twice): mains → middles → ends.
const E1 = 932231; // 'zzdeep two-hop end'
const E2 = 932232; // 'zzdeep other end'
const D1 = 932241; // → E1
const D2 = 932242; // → E2
const D3 = 932243; // no locator
const N1 = 932251; // → D1
const N2 = 932252; // → D2
const N3 = 932253; // → D3
const N4 = 932254; // → D1, D2
const N5 = 932255; // no locator
const CHAIN_MAINS = [N1, N2, N3, N4, N5];
// Third universe (T1-36) — locators whose id is NOT a record address
// (external ids stored verbatim, WC-2026-08-10). They reach no record.
const MP = 932261; // → '000932201' (zero-padded twin of T1's address)
const MR = 932262; // → '000932201', T2
const MQ = 932263; // → 'Q42' (opaque)
const OWNED = [T1, T2, T3, T4, T5, ...MAINS, E1, E2, D1, D2, D3, ...CHAIN_MAINS, MP, MR, MQ];

function locator(sectionId: number) {
	return {
		id: 1,
		type: 'dd151',
		section_id: sectionId,
		section_tipo: SECTION,
		from_component_tipo: HOP,
	};
}

async function insert(sectionId: number, columns: Record<string, unknown>): Promise<void> {
	const names = ['"section_tipo"', '"section_id"'];
	const values = ['$1', '$2'];
	const params: (string | number)[] = [SECTION, sectionId];
	for (const [column, value] of Object.entries(columns)) {
		names.push(`"${column}"`);
		params.push(encodeForJsonb(value));
		values.push(`$${params.length}::text::jsonb`);
	}
	await sql.unsafe(
		`INSERT INTO ${TABLE} (${names.join(', ')}) VALUES (${values.join(', ')})`,
		params,
	);
}

const related = (text: string | null, year: number) => ({
	...(text === null ? {} : { string: { [TEXT]: [{ id: 1, lang: 'lg-nolan', value: text }] } }),
	number: { [NUMBER]: [{ id: 1, lang: 'lg-nolan', value: year }] },
});
const links = (...ids: number[]) => ({ relation: { [HOP]: ids.map(locator) } });

async function purge(): Promise<void> {
	for (const id of OWNED) await deleteMatrixRecord(TABLE, SECTION, id);
}

const path = (field: string) => [
	{ section_tipo: SECTION, component_tipo: HOP },
	{ section_tipo: SECTION, component_tipo: field },
];
const text = (q: string, extra: Record<string, unknown> = {}) => ({
	q,
	path: path(TEXT),
	...extra,
});
const year = (q: string) => ({ q, path: path(NUMBER) });

/** The matched ids among `universe` (this file's main records), from the rows AND the count query. */
async function run(
	filter: unknown,
	universe: readonly number[] = MAINS,
): Promise<{ ids: number[]; countSql: string }> {
	const rows = await buildSearchSql(
		sanitizeClientSqo(structuredClone({ section_tipo: [SECTION], limit: 'all', filter }) as never),
		{},
	);
	const count = await buildSearchSql(
		sanitizeClientSqo(
			structuredClone({ section_tipo: [SECTION], full_count: true, filter }) as never,
		),
		{},
	);
	const found = (await sql.unsafe(rows.sql, rows.params as never[])) as { section_id: number }[];
	const ids = found.map((row) => Number(row.section_id)).filter((id) => universe.includes(id));
	// One row per record: a deep leaf never fans the main query out.
	expect(new Set(ids).size).toBe(ids.length);
	return { ids: ids.sort(), countSql: count.sql };
}

describe.if(DB_READY)('deep-path filter semantics (mixed rule)', () => {
	beforeAll(async () => {
		await assertTestDatabase('search_deep_semantics_native');
		await purge();
		await insert(T1, related('zzdeep alpha one', 1939));
		await insert(T2, related('zzdeep beta two', 1940));
		await insert(T3, related('zzdeep alpha beta', 1940));
		await insert(T4, related(null, 1939));
		await insert(T5, related('zzdeep beta five', 1939));
		await insert(M1, links(T1));
		await insert(M2, links(T2));
		await insert(M3, links(T1, T2));
		await insert(M4, links(T3));
		await insert(M5, {});
		await insert(M6, links(MISSING));
		await insert(M7, links(T2, T4));
		await insert(M8, links(T5));
	});
	afterAll(purge);

	test('positive: some related record matches; no fan-out in the count', async () => {
		const result = await run({ $and: [text('zzdeep alpha')] });
		expect(result.ids).toEqual([M1, M3, M4]);
		expect(result.countSql).not.toContain('count(DISTINCT');
	});

	describe('negation: no related record matches', () => {
		test("'-alpha'", async () => {
			const result = await run({ $and: [text('-alpha')] });
			expect(result.ids).toEqual([M2, M5, M6, M7, M8]);
			expect(result.countSql).not.toContain('count(DISTINCT');
		});

		test('$not over a positive leaf', async () => {
			const result = await run({ $and: [{ $not: [text('zzdeep alpha')] }] });
			expect(result.ids).toEqual([M2, M5, M6, M7, M8]);
		});

		test("'!*' (empty): no related record holds a value", async () => {
			const result = await run({ $and: [text('!*')] });
			expect(result.ids).toEqual([M5, M6]);
		});

		test("text '!=': some related value AND none equals", async () => {
			const result = await run({ $and: [text('!=zzdeep alpha one')] });
			expect(result.ids).toEqual([M2, M4, M7, M8]);
		});

		test("number '!=': some related value AND none equals", async () => {
			const result = await run({ $and: [year('!=1939')] });
			expect(result.ids).toEqual([M2, M4]);
		});
	});

	describe('mixed rule under $and', () => {
		test('same field twice: matched independently', async () => {
			const result = await run({ $and: [text('alpha'), text('beta')] });
			// M3: alpha on T1, beta on T2 — two different related records.
			expect(result.ids).toEqual([M3, M4]);
		});

		test('different fields: one related record holds both', async () => {
			const result = await run({ $and: [text('beta'), year('1939')] });
			// M3 (beta on T2, 1939 on T1) and M7 (beta on T2, 1939 on T4) are out.
			expect(result.ids).toEqual([M8]);
		});

		test('different fields under $not: NOT (one related record holds both)', async () => {
			const result = await run({ $and: [{ $not: [text('beta'), year('1939')] }] });
			expect(result.ids).toEqual([M1, M2, M3, M4, M5, M6, M7]);
		});

		test('a repeated field makes the whole path independent', async () => {
			const result = await run({ $and: [text('beta'), text('alpha'), year('1939')] });
			// M3: beta (T2), alpha (T1), 1939 (T1) — independent; M4 has no 1939.
			expect(result.ids).toEqual([M3]);
		});

		test('a negative sibling never shares the record', async () => {
			const result = await run({ $and: [text('beta'), text('-alpha')] });
			expect(result.ids).toEqual([M2, M7, M8]);
		});

		test('q_split: positive tokens share a record, a negative token is "none"', async () => {
			const result = await run({ $and: [text('beta -alpha', { q_split: true })] });
			expect(result.ids).toEqual([M2, M7, M8]);
		});
	});

	test('$nand: NOT (one related record holds both)', async () => {
		const result = await run({ $and: [{ $nand: [text('beta'), year('1939')] }] });
		expect(result.ids).toEqual([M1, M2, M3, M4, M5, M6, M7]);
	});

	test('$nor: NOT (either, each on its own record)', async () => {
		const result = await run({ $and: [{ $nor: [text('zzdeep beta five'), year('1939')] }] });
		expect(result.ids).toEqual([M2, M4, M5, M6]);
	});

	test('$or across fields: any related record satisfying either', async () => {
		const result = await run({ $or: [text('zzdeep beta five'), year('1939')] });
		expect(result.ids).toEqual([M1, M3, M7, M8]);
	});
});

/** hop test54 twice: main → middle → end record's field. */
const twoHop = (field: string) => [
	{ section_tipo: SECTION, component_tipo: HOP },
	{ section_tipo: SECTION, component_tipo: HOP },
	{ section_tipo: SECTION, component_tipo: field },
];
/** A relation leaf on the middle record's own hop component. */
const middleLinks = (qOperator: string, q: unknown = null) => ({
	q,
	q_operator: qOperator,
	path: path(HOP),
});
const endLocator = (sectionId: number) => ({ section_tipo: SECTION, section_id: sectionId });

describe.if(DB_READY)('deep-path semantics: relation leaves and two hops', () => {
	beforeAll(async () => {
		await assertTestDatabase('search_deep_semantics_native');
		await insert(E1, related('zzdeep two-hop end', 1939));
		await insert(E2, related('zzdeep other end', 1940));
		await insert(D1, links(E1));
		await insert(D2, links(E2));
		await insert(D3, {});
		await insert(N1, links(D1));
		await insert(N2, links(D2));
		await insert(N3, links(D3));
		await insert(N4, links(D1, D2));
		await insert(N5, {});
	});
	afterAll(purge);

	test('relation positive: some middle record links the end record', async () => {
		const result = await run({ $and: [middleLinks('', endLocator(E1))] }, CHAIN_MAINS);
		expect(result.ids).toEqual([N1, N4]);
	});

	test("relation '!==': no middle record links the end record", async () => {
		const result = await run({ $and: [middleLinks('!==', endLocator(E1))] }, CHAIN_MAINS);
		expect(result.ids).toEqual([N2, N3, N5]);
		expect(result.countSql).toContain('NOT EXISTS (SELECT 1 FROM');
	});

	test("relation '!=': some middle record has links AND none links the end record", async () => {
		const result = await run({ $and: [middleLinks('!=', endLocator(E1))] }, CHAIN_MAINS);
		// N3's only middle (D3) has no links; N5 has no middle at all.
		expect(result.ids).toEqual([N2]);
	});

	test("relation '!*': no middle record holds a link", async () => {
		const result = await run({ $and: [middleLinks('!*')] }, CHAIN_MAINS);
		expect(result.ids).toEqual([N3, N5]);
	});

	test('two hops, positive: reached through the middle record', async () => {
		const result = await run({ $and: [{ q: 'two-hop', path: twoHop(TEXT) }] }, CHAIN_MAINS);
		expect(result.ids).toEqual([N1, N4]);
	});

	test('two hops, negation: no end record reached through any middle matches', async () => {
		const result = await run({ $and: [{ q: '-two-hop', path: twoHop(TEXT) }] }, CHAIN_MAINS);
		expect(result.ids).toEqual([N2, N3, N5]);
		expect(result.countSql).toContain('CROSS JOIN LATERAL jsonb_array_elements(');
	});

	test('two hops, different fields share one end record', async () => {
		const shared = await run(
			{
				$and: [
					{ q: 'zzdeep', path: twoHop(TEXT) },
					{ q: '1940', path: twoHop(NUMBER) },
				],
			},
			CHAIN_MAINS,
		);
		// E2 holds both; E1 is 1939.
		expect(shared.ids).toEqual([N2, N4]);
	});
});

/** A raw stored locator whose id is text — never canonicalized by a writer. */
const textLocator = (sectionId: string) => ({ ...locator(0), section_id: sectionId });
const rawLinks = (...items: unknown[]) => ({ relation: { [HOP]: items } });

/** The ids among `universe` in the order a deep ORDER BY TEXT serves them. */
async function orderedIds(universe: readonly number[]): Promise<number[]> {
	const built = await buildSearchSql(
		sanitizeClientSqo(
			structuredClone({
				section_tipo: [SECTION],
				limit: 'all',
				order: [{ direction: 'ASC', path: path(TEXT) }],
			}) as never,
		),
		{},
	);
	const found = (await sql.unsafe(built.sql, built.params as never[])) as { section_id: number }[];
	return found.map((row) => Number(row.section_id)).filter((id) => universe.includes(id));
}

describe.if(DB_READY)('non-address locator ids reach no record (T1-36, DATA-26 hop join)', () => {
	beforeAll(async () => {
		await assertTestDatabase('search_deep_semantics_native');
		await purge();
		// lg-spa (the suite's data lang), so the ORDER expression reads the value
		await insert(T1, {
			string: { [TEXT]: [{ id: 1, lang: 'lg-spa', value: 'zzdeep alpha one' }] },
		});
		await insert(T2, { string: { [TEXT]: [{ id: 1, lang: 'lg-spa', value: 'zzdeep beta two' }] } });
		await insert(M1, links(T1));
		await insert(M2, links(T2));
		await insert(M5, {});
		await insert(MP, rawLinks(textLocator('000932201')));
		await insert(MR, rawLinks(textLocator('000932201'), locator(T2)));
	});
	afterAll(purge);

	const UNIVERSE = [M1, M2, M5, MP, MR];

	describe('zero-padded id: never the record of its numeric value', () => {
		test("'-alpha': the padded locator is not T1", async () => {
			const result = await run({ $and: [text('-alpha')] }, UNIVERSE);
			expect(result.ids).toEqual([M2, M5, MP, MR]);
			// the FORWARD (correlated) shape is the one under test
			expect(result.countSql).toContain('NOT EXISTS (SELECT 1 FROM');
		});

		test('$not over a positive leaf: same answer', async () => {
			const result = await run({ $and: [{ $not: [text('zzdeep alpha')] }] }, UNIVERSE);
			expect(result.ids).toEqual([M2, M5, MP, MR]);
		});

		test("'!*': a record whose only locator reaches nothing holds no value", async () => {
			const result = await run({ $and: [text('!*')] }, UNIVERSE);
			expect(result.ids).toEqual([M5, MP]);
		});

		test('complement law: positive ∪ negation = universe, disjoint (both shapes agree)', async () => {
			const positive = await run({ $and: [text('alpha')] }, UNIVERSE);
			const negative = await run({ $and: [text('-alpha')] }, UNIVERSE);
			expect(positive.ids).toEqual([M1]);
			expect(positive.ids.filter((id) => negative.ids.includes(id))).toEqual([]);
			expect([...positive.ids, ...negative.ids].sort()).toEqual([...UNIVERSE].sort());
		});

		test('order by the related text: the padded locator sorts with the empty values', async () => {
			expect(await orderedIds([M1, M2, MP])).toEqual([M1, M2, MP]);
		});
	});

	describe('opaque id: the search answers instead of failing', () => {
		beforeAll(async () => {
			await insert(MQ, rawLinks(textLocator('Q42')));
		});

		test("'-alpha' over a section holding an opaque locator id", async () => {
			const result = await run({ $and: [text('-alpha')] }, [...UNIVERSE, MQ]);
			expect(result.ids).toEqual([M2, M5, MP, MR, MQ]);
		});

		test("'!*' counts the opaque locator as reaching nothing", async () => {
			const result = await run({ $and: [text('!*')] }, [...UNIVERSE, MQ]);
			expect(result.ids).toEqual([M5, MP, MQ]);
		});

		test('order by the related text does not fail', async () => {
			expect(await orderedIds([M1, M2, MP, MQ])).toEqual([M1, M2, MP, MQ]);
		});
	});
});

// ---------------------------------------------------------------------------
// THE FILTER-LEAF LAW — a leaf is applied, or the search is refused; never widened
// (WC-2026-12-23-search-leaf-applied-or-refused, RDA-021/030/031/043)
// ---------------------------------------------------------------------------

const FULL = 932271; // one value in every family below
const BARE = 932272; // none
const CLEARED = 932273; // an emptied item per literal family: its id, and no value
const LAW_UNIVERSE = [FULL, BARE];

/** One field per builder family: [family, tipo, operators its panel offers, a value FULL holds]. */
const FAMILIES: readonly (readonly [string, string, string, string])[] = [
	['string', 'test52', 'component_input_text', 'Casa del Mar'],
	['iri', 'test140', 'component_iri', 'https://example.org/casa'],
	['json', 'test18', 'component_json', 'casa'],
	['number', 'test22', 'component_number', '1939'],
	['date', 'test145', 'component_date', '1936'],
	['relation', 'test54', 'component_relation_related', ''],
];

/** The operators that ask without a value. */
const VALUELESS: ReadonlySet<string> = new Set(['*', '!*', '!!']);

const shallow = (tipo: string, q: unknown, q_operator?: string) => ({
	q,
	...(q_operator === undefined ? {} : { q_operator }),
	q_split: true,
	path: [{ section_tipo: SECTION, component_tipo: tipo }],
});

const REFUSED = { code: expect.stringMatching(/^(search\.invalid_sqo|engine\.uncovered_scope)$/) };

describe.if(DB_READY)('the filter-leaf law, every builder family', () => {
	const purgeLaw = async () => {
		for (const id of [...LAW_UNIVERSE, CLEARED]) await deleteMatrixRecord(TABLE, SECTION, id);
	};
	const ask = async (filter: unknown) => (await run(filter, LAW_UNIVERSE)).ids;

	beforeAll(async () => {
		await assertTestDatabase('search_deep_semantics_native');
		await purgeLaw();
		await insert(FULL, {
			string: { test52: [{ id: 1, lang: 'lg-nolan', value: 'Casa del Mar' }] },
			iri: { test140: [{ id: 1, lang: 'lg-nolan', iri: 'https://example.org/casa' }] },
			misc: { test18: [{ id: 1, lang: 'lg-nolan', value: { name: 'casa' } }] },
			number: { test22: [{ id: 1, lang: 'lg-nolan', value: 1939 }] },
			date: { test145: [{ id: 1, start: { year: 1936, time: ddDateToSeconds({ year: 1936 }) } }] },
			relation: { test54: [locator(T1)] },
		});
		await insert(BARE, {});
		await insert(CLEARED, {
			string: { test52: [{ id: 1, lang: 'lg-nolan', value: null }] },
			iri: { test140: [{ id: 1, lang: 'lg-nolan', iri: null }] },
			misc: { test18: [{ id: 1, lang: 'lg-nolan', value: null }] },
			number: { test22: [{ id: 1, lang: 'lg-nolan', value: null }] },
			date: { test145: [{ id: 1, start: null }] },
		});
	});
	afterAll(purgeLaw);

	test('control: an unfiltered search lists both records', async () => {
		expect(await ask({ $and: [] })).toEqual([FULL, BARE]);
	});

	test.each(FAMILIES.filter(([family]) => ['string', 'iri', 'json', 'number'].includes(family)))(
		"%s: an emptied field is empty and nothing else — '!*' lists it, '*' does not (RDA-1609)",
		async (_family, tipo) => {
			const cleared = async (q: unknown, operator: string) =>
				(await run({ $and: [shallow(tipo, q, operator)] }, [FULL, CLEARED])).ids;
			expect({
				empty: await cleared(null, '!*'),
				any: await cleared(null, '*'),
			}).toEqual({ empty: [CLEARED], any: [FULL] });
			// '!=x' asks for a value in every family (owner ruling E-2)
			expect(await cleared('1066', '!=')).toEqual([FULL]);
		},
	);

	for (const [family, tipo] of FAMILIES) {
		test(`${family}: '*' and '!*' answer in every spelling the client sends`, async () => {
			for (const [operator, expected] of [
				['*', [FULL]],
				['!*', [BARE]],
			] as const) {
				// the panel: 'only_operator' is its "no value" sentinel, never a value
				expect(await ask({ $and: [shallow(tipo, 'only_operator', operator)] })).toEqual([
					...expected,
				]);
				expect(await ask({ $and: [shallow(tipo, null, operator)] })).toEqual([...expected]);
				if (family !== 'relation') {
					// typed in the value box
					expect(await ask({ $and: [shallow(tipo, operator)] })).toEqual([...expected]);
				}
			}
		});
	}

	test('every operator a panel offers: the sentinel reads as no value, in every family', async () => {
		for (const [, tipo, model] of FAMILIES) {
			for (const [operator] of searchOperatorsInfo(model)) {
				if (operator.includes('text')) continue; // a value pattern, not an operator
				const sentinel = await ask({ $and: [shallow(tipo, 'only_operator', operator)] });
				expect({ tipo, operator, ids: sentinel }).toEqual({
					tipo,
					operator,
					ids: await ask({ $and: [shallow(tipo, null, operator)] }),
				});
			}
		}
	});

	test("Activity 'Who': the sentinel reads as no value too (WC-056 expression index)", async () => {
		const sqlOf = async (q: unknown, operator: string) =>
			(
				await buildSearchSql(
					sanitizeClientSqo({
						section_tipo: ['dd542'],
						limit: 1,
						filter: {
							$and: [
								{
									q,
									q_operator: operator,
									path: [{ section_tipo: 'dd542', component_tipo: 'dd543' }],
								},
							],
						},
					} as never),
					{},
				)
			).sql;
		const unfiltered = await sqlOf(null, '');
		for (const [operator] of searchOperatorsInfo('component_portal')) {
			expect(await sqlOf('only_operator', operator)).toBe(await sqlOf(null, operator));
		}
		expect(await sqlOf('only_operator', '*')).not.toBe(unfiltered);
	});

	test('a value typed with any operator of its family narrows, or the search is refused', async () => {
		for (const [family, tipo, model, value] of FAMILIES) {
			if (family === 'relation') continue; // its value is a locator
			for (const [operator] of searchOperatorsInfo(model)) {
				// a value pattern, and the range: written around the value, never beside it
				if (operator.includes('text') || operator === '...') continue;
				if (VALUELESS.has(operator)) continue; // the test below
				const ids = await ask({ $and: [shallow(tipo, value, operator)] });
				expect({ family, operator, widened: ids.length === 2 }).toEqual({
					family,
					operator,
					widened: false,
				});
			}
		}
	});

	test('RDA-1668: a value beside an operator that takes none is refused, glued or not', async () => {
		let asked = 0;
		for (const [family, tipo, model, value] of FAMILIES) {
			const isText = ['string', 'iri', 'json'].includes(family);
			const given = family === 'relation' ? [locator(T1)] : value;
			for (const [operator] of searchOperatorsInfo(model)) {
				if (!VALUELESS.has(operator)) continue;
				// in a text field the star anchors its value: `*Mar`, "ends with"
				if (operator === '*' && isText) continue;
				const leaves = [shallow(tipo, given, operator)];
				// `*1936` with no operator on a date is the picker's text, dropped (RCZ-100)
				const pickerText = operator === '*' && family === 'date';
				if (family !== 'relation' && !pickerText) {
					leaves.push(shallow(tipo, `${operator}${value}`));
				}
				for (const leaf of leaves) {
					const refusal = await run({ $and: [leaf] }, LAW_UNIVERSE).then(
						() => null,
						(error: { code?: string }) => error.code,
					);
					expect({ family, leaf, refusal }).toEqual({
						family,
						leaf,
						refusal: 'search.invalid_sqo',
					});
					asked += 1;
				}
			}
		}
		expect(asked).toBeGreaterThan(12); // FLOOR
		expect(await ask({ $and: [shallow('test52', 'mar', '*')] })).toEqual([FULL]);
		// the same sign in both boxes is one operator, asked twice
		expect(await ask({ $and: [shallow('test52', '!*', '!*')] })).toEqual([BARE]);
	});

	test('what a family cannot express is refused, never dropped', async () => {
		const refused: Record<string, unknown> = {
			'a relation_index asked for a value': shallow('test25', [
				{ section_tipo: SECTION, section_id: '1' },
			]),
			'a relation_index with a comparison': shallow('test25', '1', '!='),
			'a date operator over text that is no date': shallow('test145', 'spring', '>='),
			'a condition that names no field': { q: 'casa', path: [] },
			'a condition with no path': { q: 'casa' },
		};
		for (const [what, leaf] of Object.entries(refused)) {
			const answer = await run({ $and: [leaf] }, LAW_UNIVERSE).then(
				(found) => ({ what, ids: found.ids }),
				(error: { code?: string }) => ({ what, code: error.code }),
			);
			expect(answer).toEqual({ what, ...REFUSED });
		}
	});

	test('kept rulings: an empty input and picker text on a date contribute nothing', async () => {
		expect(await ask({ $and: [shallow('test52', '')] })).toEqual([FULL, BARE]);
		expect(await ask({ $and: [shallow('test52', null, '=')] })).toEqual([FULL, BARE]);
		expect(await ask({ $and: [shallow('test145', 'spring')] })).toEqual([FULL, BARE]); // RCZ-100
	});

	test('an exact operator takes the whole term: a value of several words is found', async () => {
		const value = 'Casa del Mar';
		for (const leaf of [
			shallow('test52', `==${value}`),
			shallow('test52', `=${value}`),
			shallow('test52', value, '=='),
			shallow('test52', value, '='),
			shallow('test52', `'${value}'`),
			shallow('test52', `= ${value}`),
		]) {
			expect({ leaf, ids: await ask({ $and: [leaf] }) }).toEqual({ leaf, ids: [FULL] });
		}
		// one word of it is not the value, whichever side carries the operator
		expect(await ask({ $and: [shallow('test52', '=Casa')] })).toEqual([]);
		expect(await ask({ $and: [shallow('test52', '=Casa del Rio')] })).toEqual([]);
		// '!=' is the complement of '=' among the records holding a value
		expect(await ask({ $and: [shallow('test52', `!=${value}`)] })).toEqual([]);
		expect(await ask({ $and: [shallow('test52', '!=Casa del Rio')] })).toEqual([FULL]);
	});
});

// RDA-224/143 and the review of the leaf law: a term is searched as typed, and what a
// saved search may still carry is read or refused, never answered as something else.
describe.if(DB_READY)('a condition is read as it was typed', () => {
	const ONE = 932273;
	const TWO = 932274;
	const DAY = 932275;
	const PAIR = [ONE, TWO, DAY];
	const URL_VALUE = 'https://example.org/item?id=123&l=es';
	const CODE = 'zz A+12=B*3';
	const sweep = async () => {
		for (const id of PAIR) await deleteMatrixRecord(TABLE, SECTION, id);
	};
	const text = (value: string) => ({ test52: [{ id: 1, lang: 'lg-nolan', value }] });
	const iri = (value: string) => ({ test140: [{ id: 1, lang: 'lg-nolan', iri: value }] });
	const json = (value: unknown) => ({ test18: [{ id: 1, lang: 'lg-nolan', value }] });
	const start = (date: Record<string, number>) => ({
		test145: [{ id: 1, start: { ...date, time: ddDateToSeconds(date) } }],
	});
	const leaf = (tipo: string, q: unknown, rest: Record<string, unknown> = {}) => ({
		q,
		...rest,
		path: [{ section_tipo: SECTION, component_tipo: tipo }],
	});
	const ask = async (condition: unknown) => (await run({ $and: [condition] }, PAIR)).ids;

	beforeAll(async () => {
		await assertTestDatabase('search_deep_semantics_native');
		await sweep();
		await insert(ONE, {
			string: text(CODE),
			iri: iri(URL_VALUE),
			misc: json(CODE),
			date: start({ year: 1936 }),
			relation: { test54: [locator(T1)] },
		});
		await insert(TWO, {
			string: text('zz A12B3 Bélic'),
			iri: iri('https://example.org/item?id123'),
			misc: json('zz A12B3 Bélic'),
			date: start({ year: 1936, month: 5 }),
			relation: { test54: [locator(T2)] },
		});
		await insert(DAY, {
			string: text("zz d'or Belic"),
			iri: iri(URL_VALUE),
			misc: json("zz d'or Belic"),
			date: start({ year: 1936, month: 5, day: 3 }),
		});
	});
	afterAll(sweep);

	test('`=`, `+` and `*` inside a term are its text (RDA-224)', async () => {
		expect(await ask(leaf('test140', URL_VALUE))).toEqual([ONE, DAY]);
		expect(await ask(leaf('test140', 'item?id=123'))).toEqual([ONE, DAY]);
		expect(await ask(leaf('test140', '=item?id=123'))).toEqual([ONE, DAY]); // "similar to"
		expect(await ask(leaf('test140', '=https://example.org/item?id1*'))).toEqual([TWO]);
		expect(await ask(leaf('test140', '-id=123'))).toEqual([TWO]);
		for (const tipo of ['test52', 'test18']) {
			for (const q of ['A+12', '12=B', 'B*3', '+12=B', 'zz A+12*', '*=B*3']) {
				expect({ tipo, q, ids: await ask(leaf(tipo, q)) }).toEqual({ tipo, q, ids: [ONE] });
			}
			expect({ tipo, ids: await ask(leaf(tipo, "*d'or*")) }).toEqual({ tipo, ids: [DAY] });
		}
		expect(await ask(leaf('test52', '!=zz A+12=B*3'))).toEqual([TWO, DAY]);
	});

	test('`unaccent: false` compares accents as typed, in every text family (RDA-143)', async () => {
		for (const tipo of ['test52', 'test18']) {
			for (const [q, folded, exact] of [
				['bélic', [TWO, DAY], [TWO]],
				['*bélic', [TWO, DAY], [TWO]],
				['-bélic', [ONE], [ONE, DAY]],
			] as const) {
				expect({ tipo, q, ids: await ask(leaf(tipo, q)) }).toEqual({ tipo, q, ids: [...folded] });
				expect({ tipo, q, ids: await ask(leaf(tipo, q, { unaccent: false })) }).toEqual({
					tipo,
					q,
					ids: [...exact],
				});
			}
		}
		// the exact operators too
		const exactly = (rest = {}) => ask(leaf('test52', '==zz A12B3 Belic', rest));
		expect([await exactly(), await exactly({ unaccent: false })]).toEqual([[TWO], []]);
	});

	test("'!!' lists the records sharing a link, as the panel offers", async () => {
		expect(await ask(leaf('test140', null, { q_operator: '!!' }))).toEqual([ONE, DAY]);
	});

	test("a date's `==` is the same date at the same precision; `=` is the period", async () => {
		const at = (q: unknown, q_operator: string) => ask(leaf('test145', q, { q_operator }));
		expect(await at('1936', '=')).toEqual(PAIR); // control
		expect(await at('1936', '==')).toEqual([ONE]);
		expect(await at('1936-05', '==')).toEqual([TWO]);
		expect(await at('1936-05-03', '==')).toEqual([DAY]);
		expect(await at({ start: { year: 1936, month: 5 } }, '==')).toEqual([TWO]);
		expect(await at({ value: { start: { year: 1936, month: 5 } } }, '==')).toEqual([TWO]);
	});

	test('what an old search may carry: read, or refused — never another question', async () => {
		// an empty locator list as JSON text is an empty box
		expect(await ask(leaf('test54', '[]'))).toEqual(PAIR);
		expect(await ask(leaf('test54', '[]', { q_operator: '!=' }))).toEqual(PAIR);
		expect(await ask(leaf('test54', [locator(T1)], { q_operator: '=' }))).toEqual([ONE]);
		// a locator typed on the record id is that id
		const id = (q: unknown) => leaf('section_id', q);
		expect(await ask(id({ section_tipo: SECTION, section_id: String(TWO) }))).toEqual([TWO]);
		const refused: Record<string, unknown> = {
			"'-' on a relation listed what it asked to leave out": leaf('test54', [locator(T1)], {
				q_operator: '-',
			}),
			'a locator on a date': leaf('test145', locator(T1)),
			'a text in a date container': leaf('test145', { start: '1936' }),
		};
		for (const [what, condition] of Object.entries(refused)) {
			const code = await ask(condition).then(
				(ids) => ids,
				(error: { code?: string }) => error.code,
			);
			expect({ what, code }).toEqual({ what, code: 'search.invalid_sqo' });
		}
		// a date object that holds nothing is an empty box
		expect(await ask(leaf('test145', [{ id: 1, start: { op: '>', year: '' } }]))).toEqual(PAIR);
	});
});

// RDA-657/667/635: what stands inside a title is its text, a star under `!=` is a star,
// and a record address is no text.
describe.if(DB_READY)('a sign inside a text, a star under `!=`', () => {
	const TITLES = [
		'zzsign Museo Nacional - Sala 3',
		'zzsign Lote = 5',
		'zzsign Uno == Dos != Tres',
		'zzsign !! Ojo !* aqui',
		'zzsign Museo Local',
		"zzsign Moneda 'Roma' plata",
		"'Zzsign' rock 'n' roll",
		'zzsign Tesoro Dinar * RIC 25',
		"zzsign ceca 'Ro*ma' bronce",
		'zzsign Cota =*A*B* final',
	] as const;
	const FIRST = 932291;
	/** `offset` 0: the titled records; 10: the records whose related record they are. */
	const ids = (offset: number) => TITLES.map((_, index) => FIRST + offset + index);
	const sweep = async () => {
		for (const id of [...ids(0), ...ids(10)]) await deleteMatrixRecord(TABLE, SECTION, id);
	};
	const TEXT_FIELDS = ['test52', 'test140', 'test18'] as const;
	/** The titles (as indexes) a condition finds: on the record itself, then over a hop. */
	const ask = async (tipo: string, q: string, rest: Record<string, unknown> = {}) => {
		const step = { section_tipo: SECTION, component_tipo: tipo };
		const hop = { section_tipo: SECTION, component_tipo: HOP };
		const own = (await run({ $and: [{ q, ...rest, path: [step] }] }, ids(0))).ids;
		const far = (await run({ $and: [{ q, ...rest, path: [hop, step] }] }, ids(10))).ids;
		return {
			own: own.map((id) => id - FIRST),
			far: far.map((id) => id - FIRST - 10),
		};
	};
	const both = (...found: number[]) => ({ own: found, far: found });

	beforeAll(async () => {
		await assertTestDatabase('search_deep_semantics_native');
		await sweep();
		for (const [index, value] of TITLES.entries()) {
			const item = { id: 1, lang: 'lg-nolan' };
			await insert(FIRST + index, {
				string: { test52: [{ ...item, value }] },
				iri: { test140: [{ ...item, iri: value }] },
				misc: { test18: [{ ...item, value }] },
			});
			await insert(FIRST + 10 + index, links(FIRST + index));
		}
	});
	afterAll(sweep);

	test('RDA-657: a record is found by its own title, signs included', async () => {
		for (const tipo of TEXT_FIELDS) {
			for (const [index, title] of TITLES.entries()) {
				const found = await ask(tipo, title, { q_split: true });
				expect({ tipo, title, found }).toEqual({ tipo, title, found: both(index) });
			}
		}
	});

	test('RDA-1589: a term that is all quoted, or ends in a star, is still read whole', async () => {
		const split = { q_split: true };
		expect((await ask('test52', "'Roma'", split)).own).toEqual([]);
		expect((await ask('test52', "'zzsign Museo Local'", split)).own).toEqual([4]);
		expect((await ask('test52', 'zzsign museo*', split)).own).toEqual([0, 4]);
	});

	test('RDA-657: a sign glued to a word, or at the start of the text, is still the operator', async () => {
		const split = { q_split: true }; // the one family that reads a text as words
		expect(await ask('test52', 'zzsign museo -nacional', split)).toEqual(both(4));
		expect((await ask('test52', '- museo', split)).own).toEqual([1, 2, 3, 5, 6, 7, 8, 9]);
	});

	test('RDA-667: `!=` with stars excludes exactly what the same text with `=` finds', async () => {
		const everyone = ids(0).map((id) => id - FIRST);
		for (const tipo of TEXT_FIELDS) {
			for (const [term, found] of [
				['*museo*', [0, 4]],
				['*local', [4]],
				['zzsign museo*', [0, 4]],
				['museo*', []],
			] as const) {
				const rest = everyone.filter((index) => !(found as readonly number[]).includes(index));
				expect({ tipo, term, found: await ask(tipo, term) }).toEqual({
					tipo,
					term,
					found: both(...found),
				});
				// RDA-1590: with its `=`, glued or in the operator box, in every text field
				expect((await ask(tipo, `=${term}`)).own, `${tipo} =${term}`).toEqual([...found]);
				expect((await ask(tipo, term, { q_operator: '=' })).own).toEqual([...found]);
				for (const [q, more] of [
					[`!=${term}`, {}],
					[term, { q_operator: '!=' }],
				] as const) {
					expect({ tipo, q, more, found: await ask(tipo, q, more) }).toEqual({
						tipo,
						q,
						more,
						found: both(...rest),
					});
				}
			}
		}
	});

	test('RDA-635: a record address is refused on a text field, never searched as text', async () => {
		for (const tipo of TEXT_FIELDS) {
			const path = [{ section_tipo: SECTION, component_tipo: tipo }];
			for (const q of [[locator(T1)], locator(T1), [locator(T1), locator(T2)]]) {
				await expect(run({ $and: [{ q, path }] }, [])).rejects.toMatchObject({
					code: 'search.invalid_sqo',
				});
			}
		}
	});
});

// Owner rulings 2026-12-23: only the first value of a `q` list was read, and of two
// operators one was ignored — both without a word.
describe.if(DB_READY)('several values are alternatives; two operators are refused', () => {
	const ROMA = 932281;
	const OSCA = 932282;
	const BARE = 932283;
	const ALL = [ROMA, OSCA, BARE];
	const sweep = async () => {
		for (const id of ALL) await deleteMatrixRecord(TABLE, SECTION, id);
	};
	const leaf = (tipo: string, q: unknown, rest: Record<string, unknown> = {}) => ({
		q,
		...rest,
		path: [{ section_tipo: SECTION, component_tipo: tipo }],
	});
	/** The ids of the rows, proven to be as many as the count query counts. */
	const ask = async (condition: unknown, universe: readonly number[] = ALL) => {
		const pinned = {
			$and: [condition, leaf('section_id', universe.join(','))],
		};
		const found = await run(pinned, universe);
		const count = await buildSearchSql(
			sanitizeClientSqo({
				section_tipo: [SECTION],
				full_count: true,
				filter: structuredClone(pinned),
			} as never),
			{},
		);
		const [row] = (await sql.unsafe(count.sql, count.params as never[])) as {
			full_count: number;
		}[];
		expect(Number(row?.full_count)).toBe(found.ids.length);
		return found.ids;
	};
	const codeOf = (condition: unknown) =>
		ask(condition).then(
			(ids) => ids,
			(error: { code?: string }) => error.code,
		);

	/** [field, a value of ROMA, a value of OSCA, a value of neither] */
	const FIELDS: readonly (readonly [string, unknown, unknown, unknown])[] = [
		['test52', 'zzroma', 'zzosca', 'zznone'],
		['test140', 'zzroma', 'zzosca', 'zznone'],
		['test18', 'zzroma', 'zzosca', 'zznone'],
		['test22', '1939', '1940', '1941'],
		['test145', '1936', '1950', '1960'],
		['section_id', String(ROMA), String(OSCA), '932299'],
	];

	beforeAll(async () => {
		await assertTestDatabase('search_deep_semantics_native');
		await sweep();
		const record = (name: string, count: number, when: number) => ({
			string: { test52: [{ id: 1, lang: 'lg-nolan', value: name }] },
			iri: { test140: [{ id: 1, lang: 'lg-nolan', iri: `https://example.org/${name}` }] },
			misc: { test18: [{ id: 1, lang: 'lg-nolan', value: name }] },
			number: { test22: [{ id: 1, lang: 'lg-nolan', value: count }] },
			date: { test145: [{ id: 1, start: { year: when, time: ddDateToSeconds({ year: when }) } }] },
		});
		await insert(ROMA, record('zzroma', 1939, 1936));
		await insert(OSCA, record('zzosca', 1940, 1950));
		await insert(BARE, {});
	});
	afterAll(sweep);

	test('every family: any of the values, whichever comes first', async () => {
		for (const [tipo, roma, osca, none] of FIELDS) {
			for (const [q, ids] of [
				[
					[roma, osca],
					[ROMA, OSCA],
				],
				[[none, osca], [OSCA]],
				[
					[
						{ value: none, id: 1 },
						{ value: roma, id: 1 },
					],
					[ROMA],
				],
			] as const) {
				expect({ tipo, q, ids: await ask(leaf(tipo, q)) }).toEqual({ tipo, q, ids: [...ids] });
			}
		}
	});

	test('a negating operator: none of the values, in q_operator or typed', async () => {
		for (const tipo of ['test52', 'test140', 'test18']) {
			const value = `${tipo === 'test140' ? 'https://example.org/' : ''}zz`;
			// a json field without data never answers a '-', one value or several
			const bare = tipo === 'test18' ? [] : [BARE];
			expect(await ask(leaf(tipo, ['-none', '-roma']))).toEqual([OSCA, ...bare]);
			expect(await ask(leaf(tipo, ['roma', 'osca'], { q_operator: '-' }))).toEqual(bare);
			expect(await ask(leaf(tipo, ['-roma', '-osca']))).toEqual(bare);
			const different = { q_operator: '!=' };
			expect(await ask(leaf(tipo, [`${value}none`, `${value}roma`], different))).toEqual([OSCA]);
			// a negated value beside a positive one: any of the positive, none of the negated
			expect(await ask(leaf(tipo, ['z', '-osca']))).toEqual([ROMA]);
		}
		expect(await ask(leaf('test22', ['1941', '1939'], { q_operator: '!=' }))).toEqual([OSCA]);

		const ids = [String(OSCA), String(ROMA)];
		expect(await ask(leaf('section_id', ids, { q_operator: '!=' }))).toEqual([BARE]);
	});

	test('q_split: the words of one value together, the values apart', async () => {
		const split = { q_split: true };
		expect(await ask(leaf('test52', ['zz roma', 'zz none'], split))).toEqual([ROMA]);
		expect(await ask(leaf('test52', ['zz roma', 'osca'], split))).toEqual([ROMA, OSCA]);
	});

	test('what the client sends for one value, or none, reads as before', async () => {
		const everyone = ALL;
		for (const [q, ids] of [
			[['zzroma'], [ROMA]],
			[[{ value: 'zzroma', id: 1 }], [ROMA]],
			// a blanked box beside a filled one holds nothing
			[[null, 'zzosca'], [OSCA]],
			[
				[
					{ value: '', id: 1 },
					{ value: 'zzosca', id: 1 },
				],
				[OSCA],
			],
			[[null, ''], everyone],
			[['only_operator'], everyone],
			['only_operator', everyone],
			[[], everyone],
		] as const) {
			expect({ q, ids: await ask(leaf('test52', q)) }).toEqual({ q, ids: [...ids] });
		}
		for (const q of ['only_operator', ['only_operator'], [null, null], null]) {
			expect(await ask(leaf('test52', q, { q_operator: '*' }))).toEqual([ROMA, OSCA]);
			expect(await ask(leaf('test52', q, { q_operator: '!*' }))).toEqual([BARE]);
		}
	});

	test('over a hop: one related record matches any value; negated, no related record does', async () => {
		await sweepHop();
		try {
			await insert(T1, related('zzdeep alpha one', 1939));
			await insert(T2, related('zzdeep beta two', 1940));
			await insert(T4, related(null, 1939));
			await insert(M1, links(T1));
			await insert(M2, links(T2));
			await insert(M5, {});
			await insert(M7, links(T2, T4));
			const mains = [M1, M2, M5, M7];
			const words = (...q: string[]) => ({ q, path: path(TEXT) });
			expect(await ask(words('alpha', 'none'), mains)).toEqual([M1]);
			expect(await ask(words('none', 'beta'), mains)).toEqual([M2, M7]);
			expect(await ask(words('-alpha', '-beta'), mains)).toEqual([M5]);
			expect(await ask(words('!=none', '!=zzdeep alpha one'), mains)).toEqual([M2, M7]);
			// beside another field the SAME related record answers both conditions
			const both = { $and: [words('none', 'beta'), { q: '1939', path: path(NUMBER) }] };
			expect(await ask(both, mains)).toEqual([]);
			const same = { $and: [words('none', 'beta'), { q: '1940', path: path(NUMBER) }] };
			expect(await ask(same, mains)).toEqual([M2, M7]);
		} finally {
			await sweepHop();
		}
	});
	const sweepHop = purge;

	test('one condition holds at most 256 values, and each counts as a search term', async () => {
		const many = (count: number) =>
			leaf(
				'test52',
				Array.from({ length: count }, () => 'zzroma'),
			);
		expect(await ask(many(256))).toEqual([ROMA]);
		expect(await codeOf(many(257))).toBe('search.invalid_sqo');
		const sqo = (last: number) => ({
			section_tipo: [SECTION],
			filter: { $or: [many(256), many(256), many(256), many(last)] },
		});
		expect(() => sanitizeClientSqo(sqo(256) as never)).not.toThrow();
		expect(() => sanitizeClientSqo({ ...sqo(256 - 1), ...{} } as never)).not.toThrow();
		const over = { ...sqo(256), filter: { $or: [...sqo(256).filter.$or, many(1)] } };
		expect(() => sanitizeClientSqo(over as never)).toThrow(
			expect.objectContaining({ code: 'search.invalid_sqo' }),
		);
	});

	test('two different operators in one condition are refused; the same one twice is that one', async () => {
		const at = (tipo: string, q: unknown, q_operator: string) => leaf(tipo, q, { q_operator });
		for (const [tipo, q, operator] of [
			['test22', '>=5', '>'],
			['test22', '1...2000', '>'],
			['test22', '*', '='],
			['test22', '!=5', '!*'],
			['section_id', '>=5', '>'],
			['section_id', '1,2', '>'],
			['section_id', '1...2', '!='],
			['test145', '>=1936', '>'],
			['test145', '>=1936', '*'],
			['test145', '=1936', '=='],
			['test145', { start: { op: '<', year: 1936 } }, '>'],
			['test54', '!*', '*'],
			['test25', '!*', '*'],
		] as const) {
			for (const value of [q, [q]]) {
				const code = await codeOf(at(tipo, value, operator));
				expect({ tipo, value, operator, code }).toEqual({
					tipo,
					value,
					operator,
					code: 'search.invalid_sqo',
				});
			}
		}
		expect(await ask(at('test22', '>1939', '>'))).toEqual([OSCA]);
		expect(await ask(at('test22', '==1939', '='))).toEqual([ROMA]);
		expect(await ask(at('test22', '1939...1939', '...'))).toEqual([ROMA]);
		expect(await ask(at('test22', '!*', '!*'))).toEqual([BARE]);
		expect(await ask(at('section_id', `>=${OSCA}`, '>='))).toEqual([OSCA, BARE]);
		expect(await ask(at('section_id', `${ROMA},${BARE}`, ','))).toEqual([ROMA, BARE]);
		expect(await ask(at('test145', '>1936', '>'))).toEqual([OSCA]);
		expect(await ask(at('test145', '==1950', '=='))).toEqual([OSCA]);
		// a sign is no operator: a negative number, a year BCE
		expect(await ask(at('test22', '-5', '>'))).toEqual([ROMA, OSCA]);
		expect(await ask(at('test145', '-200', '>'))).toEqual([ROMA, OSCA]);
	});

	test('text on a number field: refused alone; in an $or beside another field it matches nothing', async () => {
		// the reason names the text (owner decision 2026-12-23; it searched '= 0')
		await expect(ask(leaf('test22', 'zzroma'))).rejects.toMatchObject({
			code: 'search.invalid_sqo',
			publicMessage: expect.stringContaining('"zzroma"'),
		});
		const both = [leaf('test52', 'zzroma'), leaf('test22', 'zzroma')];
		expect(await ask({ $or: both })).toEqual([ROMA]); // the picker: one text, every field
		for (const refused of [
			{ $and: both },
			{ $or: [leaf('test22', 'zzroma')] },
			{ $or: [leaf('test22', 'zzroma'), leaf('test22', 'zzroma')] },
			{ $or: [leaf('test52', 'zzosca'), leaf('test22', 'zzroma')] }, // its own text
			{ $or: [leaf('test52', 'zzroma'), leaf('test22', 'zzroma', { q_operator: '>' })] },
			leaf('test22', ['1939', 'zzroma']),
			{ q: 'zzroma', path: path(NUMBER) },
		]) {
			expect(await codeOf(refused)).toBe('search.invalid_sqo');
		}
		// a number, and "has a value", keep asking the number field in the same shape
		expect(await ask({ $or: [leaf('test52', '1940'), leaf('test22', '1940')] })).toEqual([OSCA]);
		expect(await ask({ $or: [leaf('test52', '*'), leaf('test22', '*')] })).toEqual([ROMA, OSCA]);
	});

	test('RDA-586: a wide $or is judged once: four times the conditions, four times the reads', async () => {
		/** How often conforming `width` number conditions beside a text field reads a `q`. */
		const readsOf = async (width: number): Promise<number> => {
			let reads = 0;
			const group = [...Array(width).fill('test22'), 'test52'].map((tipo) => {
				const { q, ...rest } = leaf(tipo, 'zzroma');
				return Object.defineProperty(rest, 'q', {
					enumerable: true,
					get: () => {
						reads++;
						return q;
					},
				});
			});
			const conformed = await conformFilter({ $or: group }, 'zz_m', TABLE);
			// every number condition was judged: refused, never compiled
			expect(conformed.kind === 'group' && conformed.items).toHaveLength(width + 1);
			return reads;
		};
		const narrow = await readsOf(40);
		expect(narrow).toBeGreaterThan(40);
		expect(await readsOf(160)).toBeLessThanOrEqual(4 * narrow);
	});

	test('RDA-586: each field of the group is asked its model once', async () => {
		const asked: string[] = [];
		const group = [...Array(1023).fill('test22'), 'test52'].map((tipo) => leaf(tipo, 'zzroma'));
		const shared = await sharedTextsOf(group, async (tipo) => {
			asked.push(tipo);
			return tipo === 'test22' ? 'component_number' : 'component_input_text';
		});
		expect(group.filter((node) => shared.isOnNumber(node))).toHaveLength(1023);
		expect(asked).toEqual(['test22', 'test52']);
	});

	test('a text beside q_operator is text, sign included', async () => {
		await sql.unsafe(
			`UPDATE ${TABLE} SET string = $1::text::jsonb, iri = $2::text::jsonb, misc = $3::text::jsonb WHERE section_tipo = $4 AND section_id = $5`,
			[
				encodeForJsonb({ test52: [{ id: 1, lang: 'lg-nolan', value: '=zzroma' }] }),
				encodeForJsonb({ test140: [{ id: 1, lang: 'lg-nolan', iri: 'https://e.org/a=zzroma' }] }),
				encodeForJsonb({ test18: [{ id: 1, lang: 'lg-nolan', value: '=zzroma' }] }),
				SECTION,
				BARE,
			],
		);
		for (const tipo of ['test52', 'test140', 'test18']) {
			expect({ tipo, ids: await ask(leaf(tipo, '=zzroma', { q_operator: '=' })) }).toEqual({
				tipo,
				ids: [BARE],
			});
		}
		expect(await ask(leaf('test52', '=zzroma', { q_operator: '==' }))).toEqual([BARE]);
		expect(await ask(leaf('test52', '==zzroma'))).toEqual([ROMA]); // typed alone: exactly
	});
});

describe.if(DB_READY)('an exact operator over a hop takes the whole term', () => {
	beforeAll(async () => {
		await assertTestDatabase('search_deep_semantics_native');
		await purge();
		await insert(T1, related('zzdeep alpha one', 1939));
		await insert(T2, related('zzdeep beta two', 1940));
		await insert(M1, links(T1));
		await insert(M2, links(T2));
	});
	afterAll(purge);

	test("'==', '=' and '!=' on a related value of several words", async () => {
		const split = { q_split: true };
		const pair = [M1, M2];
		expect((await run({ $and: [text('==zzdeep alpha one', split)] }, pair)).ids).toEqual([M1]);
		expect((await run({ $and: [text('=zzdeep alpha one', split)] }, pair)).ids).toEqual([M1]);
		expect((await run({ $and: [text('!=zzdeep alpha one', split)] }, pair)).ids).toEqual([M2]);
		expect((await run({ $and: [text('=zzdeep alpha', split)] }, pair)).ids).toEqual([]);
	});
});
