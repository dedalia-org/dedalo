/**
 * THE INDEXATION GRID PREFETCH READS THE HIT PAIRS, NOT THEIR CROSS PRODUCT
 * (RC deep audit RCY-147).
 *
 * get_indexation_grid clamps its page of hits, then prefetched the top records
 * per matrix table with two INDEPENDENT IN lists (section_tipo IN tipos AND
 * section_id IN ids): every existing (tipo, id) combination of the page came
 * back as a whole row — T×I rows where at most I were hits — held in an
 * unbounded per-build map. Now the exact pairs travel as one recordset, and the
 * build's record map is bounded like the section read's (RECORD_CACHE_LIMIT).
 *
 * Situation `zzigp` (scratch TLD, torn down): two sections sharing one matrix
 * table, each with records 1 and 2 — the hits (T1,1), (T2,2) have a cross
 * product of 4 existing rows.
 *
 * Mutants (each red, then reverted):
 *  - fetchExactPairRows back to tipos IN × ids IN → 4 rows for 2 hits.
 *  - rememberGridRecord without the clear → the map outgrows the limit.
 *  - (review fold) misses derived from the map instead of the fetched rows →
 *    an overflow clear mid-prefetch pins EXISTING records null (empty cells).
 *  - (review fold) prefetchTable back to an inline IN × IN → the driven
 *    prefetch pins a non-hit row.
 */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { asSectionId } from '../../src/core/concepts/section_id.ts';
import type { MatrixRecord } from '../../src/core/db/matrix.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import {
	fetchExactPairRows,
	prefetchGridRecords,
	rememberGridRecord,
} from '../../src/core/section/indexation_grid.ts';
import { RECORD_CACHE_LIMIT } from '../../src/core/section/record_loader.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';

const TLD = 'zzigp';
const T1 = `${TLD}1`;
const T2 = `${TLD}2`;
const SECTION_NODE = { model: 'section', parent: 'dd14', relations: [{ tipo: 'test24' }] };

const SITUATION = situation({
	name: 'indexation grid prefetch pairs',
	tld: TLD,
	nodes: [
		{ tipo: T1, ...SECTION_NODE },
		{ tipo: T2, ...SECTION_NODE },
	],
	records: [T1, T2].flatMap((section_tipo) =>
		[1, 2].map((section_id) => ({ section_tipo, section_id })),
	),
});

beforeAll(async () => {
	await ensureSituation(SITUATION);
}, 60000);

afterAll(async () => {
	expect(await dropSituation(SITUATION)).toBe(0);
}, 60000);

test('two hits over two sections of one table fetch exactly two rows (cross product = 4)', async () => {
	const table = await getMatrixTableFromTipo(T1);
	expect(table).not.toBeNull();
	expect(await getMatrixTableFromTipo(T2)).toBe(table); // one table: the cross-product situation
	const rows = await fetchExactPairRows(table as string, [
		{ section_tipo: T1, section_id: asSectionId(1) },
		{ section_tipo: T2, section_id: asSectionId(2) },
	]);
	expect(rows.map((row) => `${row.section_tipo}_${row.section_id}`).sort()).toEqual([
		`${T1}_1`,
		`${T2}_2`,
	]);
	// Every hit pair, and nothing else, even when the pairs cover the product.
	const all = await fetchExactPairRows(table as string, [
		{ section_tipo: T1, section_id: asSectionId(1) },
		{ section_tipo: T1, section_id: asSectionId(2) },
		{ section_tipo: T2, section_id: asSectionId(1) },
		{ section_tipo: T2, section_id: asSectionId(2) },
	]);
	expect(all).toHaveLength(4);
});

test("a grid build's record map never outgrows RECORD_CACHE_LIMIT", () => {
	const records = new Map<string, MatrixRecord | null>();
	for (let i = 0; i < RECORD_CACHE_LIMIT + 50; i++) rememberGridRecord(records, `k${i}`, null);
	expect(records.size).toBeLessThanOrEqual(RECORD_CACHE_LIMIT);
	expect(records.size).toBeGreaterThan(0);
	// Re-pinning a present key never clears.
	const size = records.size;
	rememberGridRecord(records, `k${RECORD_CACHE_LIMIT + 49}`, null);
	expect(records.size).toBe(size);
});

test('the driven prefetch pins every existing hit as its record (an overflow clear never pins one null)', async () => {
	const records = new Map<string, MatrixRecord | null>();
	const hits = [
		{ section_tipo: T1, section_id: '1' },
		{ section_tipo: T1, section_id: '2' },
		{ section_tipo: T2, section_id: '1' },
		{ section_tipo: T2, section_id: '2' },
		{ section_tipo: T1, section_id: '999999' }, // a real miss → null
	];
	const LIMIT = 3; // the fetch returns 4 rows: the map clears mid-prefetch
	await prefetchGridRecords(records, hits, LIMIT);
	expect(records.size).toBeGreaterThan(0); // FLOOR
	expect(records.size).toBeLessThanOrEqual(LIMIT);
	for (const [key, record] of records) {
		const exists = !key.endsWith('_999999');
		expect({ key, pinned: record !== null }).toEqual({ key, pinned: exists });
	}
	// Exact pairs: a driven prefetch of two hits pins exactly those two.
	const pairs = new Map<string, MatrixRecord | null>();
	await prefetchGridRecords(pairs, [
		{ section_tipo: T1, section_id: '1' },
		{ section_tipo: T2, section_id: '2' },
	]);
	expect([...pairs.keys()].sort()).toEqual([`${T1}_1`, `${T2}_2`]);
	expect([...pairs.values()].every((record) => record !== null)).toBe(true);
});
