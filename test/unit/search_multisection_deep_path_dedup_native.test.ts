/**
 * Multi-section search + a multi-hop (deep) filter path: ONE row per record
 * identity (section_tipo, section_id), and a full_count that counts identities
 * (WC-2026-09-24-multi-section-search-identity-dedup).
 *
 * A filter join chain unnests a relation's locators (`LEFT JOIN LATERAL
 * jsonb_array_elements`) so the leaf can match ANY of them — a record with N
 * matching locators becomes N joined rows. The single-section shape folds that
 * back with DISTINCT ON; the multi-section shape used to drop DISTINCT entirely
 * (PHP forced remove_distinct, fearing a cross-section collapse on section_id
 * alone), so the record came back N times, and its count(DISTINCT section_id)
 * merged two sections' records that merely share an id.
 *
 * The situation (`zzsd`, torn down with an asserted residue of 0):
 *   - zzsd1 target section (matrix_test), zzsd2 its term;
 *   - zzsd3 real source section (matrix_test), zzsd4 its portal → zzsd1;
 *   - zzsd5 VIRTUAL of zzsd3 on the SAME table (borrows zzsd4);
 *   - zzsd6 VIRTUAL of zzsd3 on `matrix` (dd643) — a second table, so the
 *     search is a UNION ALL.
 * Record 900950 exists in all three sources; in zzsd3 and zzsd6 it holds TWO
 * locators that both match the leaf (the fan-out), in zzsd5 one.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sanitizeClientSqo } from '../../src/core/concepts/sqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';

const TARGET = 'zzsd1';
const TERM = 'zzsd2';
const SOURCE = 'zzsd3';
const PORTAL = 'zzsd4';
const TWIN_SAME_TABLE = 'zzsd5';
const TWIN_OTHER_TABLE = 'zzsd6';
/** The id every source section holds — the cross-section identity case. */
const SHARED_ID = 900950;
/** zzsd6 records whose locator id is zero-padded / opaque (T1-36). */
const PADDED_ID = 900952;
const OPAQUE_ID = 900953;

const target = (sectionId: number | string) => ({
	section_tipo: TARGET,
	section_id: sectionId,
	type: 'dd151',
});

const S = situation({
	name: 'zzsd multi-section deep-path dedup',
	tld: 'zzsd',
	nodes: [
		{
			tipo: TARGET,
			parent: 'test1',
			model: 'section',
			term: { 'lg-spa': 'Destino', 'lg-eng': 'Target' },
			relations: [{ tipo: 'test24' }],
		},
		{
			tipo: TERM,
			parent: TARGET,
			model: 'component_input_text',
			is_translatable: true,
			term: { 'lg-spa': 'Término', 'lg-eng': 'Term' },
		},
		{
			tipo: SOURCE,
			parent: 'test1',
			model: 'section',
			term: { 'lg-spa': 'Origen', 'lg-eng': 'Source' },
			relations: [{ tipo: 'test24' }],
		},
		{
			tipo: PORTAL,
			parent: SOURCE,
			model: 'component_portal',
			term: { 'lg-spa': 'Portal al destino', 'lg-eng': 'Target portal' },
			relations: [{ tipo: TARGET }],
		},
		{
			tipo: TWIN_SAME_TABLE,
			parent: 'test1',
			model: 'section',
			term: { 'lg-spa': 'Origen gemelo', 'lg-eng': 'Source twin' },
			relations: [{ tipo: SOURCE }],
		},
		{
			tipo: TWIN_OTHER_TABLE,
			parent: 'test1',
			model: 'section',
			term: { 'lg-spa': 'Origen en matrix', 'lg-eng': 'Source on matrix' },
			relations: [{ tipo: SOURCE }, { tipo: 'dd643' }],
		},
	],
	records: [
		{
			section_tipo: TARGET,
			section_id: 900901,
			columns: { string: { [TERM]: [{ lang: 'lg-spa', value: 'Needle one' }] } },
		},
		{
			section_tipo: TARGET,
			section_id: 900902,
			columns: { string: { [TERM]: [{ lang: 'lg-spa', value: 'Needle two' }] } },
		},
		{
			section_tipo: TARGET,
			section_id: 900903,
			columns: { string: { [TERM]: [{ lang: 'lg-spa', value: 'Haystack' }] } },
		},
		{
			section_tipo: SOURCE,
			section_id: SHARED_ID,
			columns: { relation: { [PORTAL]: [target(900901), target(900902)] } },
		},
		{
			section_tipo: SOURCE,
			section_id: 900951,
			columns: { relation: { [PORTAL]: [target(900903)] } },
		},
		{
			section_tipo: TWIN_SAME_TABLE,
			section_id: SHARED_ID,
			columns: { relation: { [PORTAL]: [target(900901)] } },
		},
		{
			section_tipo: TWIN_OTHER_TABLE,
			section_id: SHARED_ID,
			columns: { relation: { [PORTAL]: [target(900901), target(900902)] } },
		},
		// T1-36: stored locator ids that are NOT record addresses (external ids
		// kept verbatim, WC-2026-08-10) — they reach no record.
		{
			section_tipo: TWIN_OTHER_TABLE,
			section_id: PADDED_ID,
			columns: { relation: { [PORTAL]: [{ ...target(0), section_id: '000900901' }] } },
		},
		{
			section_tipo: TWIN_OTHER_TABLE,
			section_id: OPAQUE_ID,
			columns: { relation: { [PORTAL]: [{ ...target(0), section_id: 'Q42' }] } },
		},
	],
});

beforeAll(async () => {
	await ensureSituation(S);
});
afterAll(async () => {
	expect(await dropSituation(S)).toBe(0);
});

/** A multi-section SQO filtering through the portal onto the target's term. */
function deepPathSqo(sectionTipos: string[], extra: Record<string, unknown> = {}) {
	return sanitizeClientSqo(
		structuredClone({
			section_tipo: sectionTipos,
			limit: 50,
			offset: 0,
			filter: {
				$and: [
					{
						q: 'Needle',
						path: [
							{ section_tipo: SOURCE, component_tipo: PORTAL },
							{ section_tipo: TARGET, component_tipo: TERM },
						],
						q_split: true,
					},
				],
			},
			...extra,
		}),
	);
}

async function run(sqo: ReturnType<typeof sanitizeClientSqo>): Promise<Record<string, unknown>[]> {
	const { sql: builtSql, params } = await buildSearchSql(sqo, { idsOnly: true });
	return (await sql.unsafe(builtSql, params as (string | number | null)[])) as Record<
		string,
		unknown
	>[];
}

async function fullCount(sqo: ReturnType<typeof sanitizeClientSqo>): Promise<number> {
	sqo.full_count = true;
	const rows = (await run(sqo)) as { full_count: number | string }[];
	// Multi-table UNION yields one count row per branch (callers sum, count.ts).
	return rows.reduce((total, row) => total + Number(row.full_count), 0);
}

const identities = (rows: Record<string, unknown>[]) =>
	rows.map((row) => `${row.section_tipo}:${Number(row.section_id)}`);

describe('multi-section search over a deep path: one row per record identity', () => {
	test('control: single-section search already folds the fan-out', async () => {
		expect(identities(await run(deepPathSqo([SOURCE])))).toEqual([`${SOURCE}:${SHARED_ID}`]);
	});

	test('same table: each identity exactly once, shared section_id kept per section', async () => {
		const rows = identities(await run(deepPathSqo([SOURCE, TWIN_SAME_TABLE])));
		expect(rows.sort()).toEqual([`${SOURCE}:${SHARED_ID}`, `${TWIN_SAME_TABLE}:${SHARED_ID}`]);
	});

	test('two tables (UNION ALL): each identity exactly once', async () => {
		// Anti-vacuity: the twin really lives on another table, so this IS a UNION.
		const { sql: builtSql } = await buildSearchSql(deepPathSqo([SOURCE, TWIN_OTHER_TABLE]), {
			idsOnly: true,
		});
		expect([...builtSql.matchAll(/FROM (\w+) AS mix/g)].map((match) => match[1])).toEqual([
			'matrix_test',
			'matrix',
		]);
		const rows = identities(await run(deepPathSqo([SOURCE, TWIN_OTHER_TABLE])));
		expect(rows.sort()).toEqual([`${SOURCE}:${SHARED_ID}`, `${TWIN_OTHER_TABLE}:${SHARED_ID}`]);
	});

	test('explicit order (windowed shape): each identity exactly once', async () => {
		const order = [{ direction: 'DESC', path: [{ component_tipo: 'section_id' }] }];
		for (const twin of [TWIN_SAME_TABLE, TWIN_OTHER_TABLE]) {
			const { sql: builtSql } = await buildSearchSql(deepPathSqo([SOURCE, twin], { order }), {
				idsOnly: true,
			});
			expect(builtSql).toContain(') main_select');
			const rows = identities(await run(deepPathSqo([SOURCE, twin], { order })));
			expect(rows.sort()).toEqual([`${SOURCE}:${SHARED_ID}`, `${twin}:${SHARED_ID}`]);
		}
	});

	test('full_count counts identities — equals the rows served', async () => {
		expect(await fullCount(deepPathSqo([SOURCE, TWIN_SAME_TABLE]))).toBe(2);
		expect(await fullCount(deepPathSqo([SOURCE, TWIN_OTHER_TABLE]))).toBe(2);
	});

	test('multi-section with no filter: records sharing a section_id are all counted', async () => {
		const sqo = sanitizeClientSqo({ section_tipo: [SOURCE, TWIN_SAME_TABLE] });
		// SOURCE holds 900950 + 900951, the twin 900950: three identities.
		expect(await fullCount(sqo)).toBe(3);
	});
});

/** A single-leaf SQO over the deep path with the given q (no split). */
function leafSqo(sectionTipos: string[], q: string) {
	return sanitizeClientSqo(
		structuredClone({
			section_tipo: sectionTipos,
			limit: 50,
			offset: 0,
			filter: {
				$and: [
					{
						q,
						path: [
							{ section_tipo: SOURCE, component_tipo: PORTAL },
							{ section_tipo: TARGET, component_tipo: TERM },
						],
					},
				],
			},
		}),
	);
}

// TODO-011 — negations over a UNION (two tables). A negation always takes the
// FORWARD (correlated) shape, whose hop join reads the stored locator id: a
// zero-padded id must not reach the record of its numeric value, an opaque one
// must not fail the statement (T1-36, DATA-26).
describe('multi-section UNION, negated deep leaves (TODO-011, T1-36)', () => {
	const UNION = [SOURCE, TWIN_OTHER_TABLE];
	const cases: [string, string[]][] = [
		[
			'-Needle',
			[`${SOURCE}:900951`, `${TWIN_OTHER_TABLE}:${PADDED_ID}`, `${TWIN_OTHER_TABLE}:${OPAQUE_ID}`],
		],
		['!*', [`${TWIN_OTHER_TABLE}:${PADDED_ID}`, `${TWIN_OTHER_TABLE}:${OPAQUE_ID}`]],
		['!=Needle one', [`${SOURCE}:900951`]],
	];

	test('anti-vacuity: the negation is a UNION of two tables, each branch correlated', async () => {
		const { sql: builtSql } = await buildSearchSql(leafSqo(UNION, '-Needle'), { idsOnly: true });
		expect([...builtSql.matchAll(/FROM (\w+) AS mix/g)].map((match) => match[1])).toEqual([
			'matrix_test',
			'matrix',
		]);
		expect(builtSql).toContain('NOT EXISTS (SELECT 1 FROM');
	});

	for (const [q, expected] of cases) {
		test(`'${q}': each identity once, full_count = the identities`, async () => {
			const rows = identities(await run(leafSqo(UNION, q)));
			expect(rows.sort()).toEqual([...expected].sort());
			expect(await fullCount(leafSqo(UNION, q))).toBe(expected.length);
		});
	}

	test('positive stays the complement: no non-address locator reaches Needle', async () => {
		const rows = identities(await run(leafSqo(UNION, 'Needle')));
		expect(rows.sort()).toEqual([`${SOURCE}:${SHARED_ID}`, `${TWIN_OTHER_TABLE}:${SHARED_ID}`]);
	});
});

// RDA-159 — a filter leaf reads a table's own shape (the search store its triggers
// feed, the log's `timestamp` column), and the tree was rendered once, for the FIRST
// table: the other branches answered nothing, or only in one order of the sections.
describe('multi-section UNION: each table is read by its own shape (RDA-159)', () => {
	const LOG = 'dd542';
	const LOG_ID = 900960;
	const IP = 'multisection-host-77';
	const DAY = '2001-02-03';
	const sweepLog = () =>
		sql.unsafe(`DELETE FROM matrix_activity WHERE section_tipo = $1 AND section_id = $2`, [
			LOG,
			LOG_ID,
		]);

	beforeAll(async () => {
		await assertTestDatabase('search_multisection_deep_path_dedup_native');
		await sweepLog();
		await sql.unsafe(
			`INSERT INTO matrix_activity (section_tipo, section_id, "timestamp", string, relation)
			 VALUES ($1, $2, $3::text::timestamp, $4::text::jsonb, $5::text::jsonb)`,
			[
				LOG,
				LOG_ID,
				`${DAY} 10:00:00`,
				JSON.stringify({ dd544: [{ lang: 'lg-nolan', value: IP }] }),
				JSON.stringify({ dd543: [{ ...target(900901), from_component_tipo: 'dd543' }] }),
			],
		);
	});
	afterAll(async () => {
		await sweepLog();
	});

	const logSqo = (sections: string[], leaf: Record<string, unknown>, tipo: string) =>
		sanitizeClientSqo(
			structuredClone({
				section_tipo: sections,
				limit: 50,
				filter: { $and: [{ ...leaf, path: [{ section_tipo: LOG, component_tipo: tipo }] }] },
			}),
		);
	const found = [`${LOG}:${LOG_ID}`];

	for (const [name, leaf, tipo] of [
		[
			'a text (the search store covers the records, not the log)',
			{ q: 'multisection-host' },
			'dd544',
		],
		['a date (the log keeps it in `timestamp`)', { q: DAY }, 'dd547'],
		['the actor (the log has its own index expression)', { q: [target(900901)] }, 'dd543'],
	] as const) {
		test(`${name}: same rows alone and beside a record section, in either order`, async () => {
			expect(identities(await run(logSqo([LOG], leaf, tipo)))).toEqual(found);
			for (const sections of [
				[SOURCE, LOG],
				[LOG, SOURCE],
			]) {
				expect(identities(await run(logSqo(sections, leaf, tipo)))).toEqual(found);
				expect(await fullCount(logSqo(sections, leaf, tipo))).toBe(1);
			}
		});
	}

	test('the scoped row set of a referenced_by source reads each table by its own shape too', async () => {
		for (const sections of [[LOG], [SOURCE, LOG], [LOG, SOURCE]]) {
			const source = {
				section_tipo: sections,
				filter: { $and: [{ q: DAY, path: [{ section_tipo: LOG, component_tipo: 'dd547' }] }] },
			};
			const sqo = sanitizeClientSqo({
				section_tipo: [TARGET],
				filter: { $and: [{ referenced_by: source }] },
			} as never);
			expect(identities(await run(sqo))).toEqual([`${TARGET}:900901`]);
		}
	});

	test('a relation leaf asks EVERY table for the relation index, whichever comes first', async () => {
		const leaf = { format: 'relation', q: [{ section_tipo: TARGET, section_id: 900901 }] };
		for (const sections of [[LOG], [SOURCE, LOG], [LOG, SOURCE]]) {
			await expect(buildSearchSql(logSqo(sections, leaf, PORTAL))).rejects.toMatchObject({
				code: 'search.index_unavailable',
			});
		}
		// control: two record tables, both indexed
		await buildSearchSql(logSqo([SOURCE, TWIN_OTHER_TABLE], leaf, PORTAL));
	});
});
