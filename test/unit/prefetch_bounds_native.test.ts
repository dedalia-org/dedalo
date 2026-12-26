/**
 * THE PAGE PREFETCH FETCHES ONLY WHAT THE GATED MAP DISPLAYS, BOUNDED (RC deep
 * audit W1: RCX-273, WC-2026-12-06-prefetch-bounds; section/record_loader.ts
 * pagePrefetchLocators + prefetchRecords/seedChunk, section/read.ts).
 *
 * Before, readSectionRowsEmission prefetched the first 30 locators of EVERY
 * relation key of every row whether or not a column displayed it, and the
 * 8000-record cache bound was checked once before a batch of any size.
 *
 * Situation (zzpft, built and torn down here): section S with literal K and two
 * portals P and Q → T (literal L). S/1..3: P → T/1..5, Q → T/6..10.
 *   - a [K] read prefetches nothing from T;
 *   - a [P → L] read prefetches T/1..5 only (never Q's 6..10);
 *   - the per-read budget lowered to 2: at most 2 ids prefetched, the output
 *     IDENTICAL to the unlowered read (the rest lazy-loads);
 *   - a prefetch of RECORD_CACHE_LIMIT + 5 targets reads in chunks of at most
 *     the limit and leaves the cache within it.
 *
 * THE PAGE'S OWN ROWS load only the jsonb columns its cells show (RDA-042 follow-up,
 * section/page_columns.ts + db/partial_record.ts): S/1..3 also hold a heavy `iri`
 * column (I).
 *   - a [K] read neither loads nor pays for it; an [I] read does both;
 *   - reading a column that was not loaded throws, on the record and on its clone;
 *   - the read memo loads the missing columns, once, charged once;
 *   - a cell that may read the whole record makes the page load it whole.
 *
 * Mutants: all relation keys again (directColumnTipos ignored) → the [K] and
 * [P] legs red; budget ignored → the budget leg red; no chunking → the chunk
 * leg red.
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import * as matrix from '../../src/core/db/matrix.ts';
import {
	memoizedReadMatrixRecord,
	runWithRecordMemo,
	seedRecordMemo,
} from '../../src/core/db/record_memo.ts';
import { EmissionContext } from '../../src/core/resolve/component_data.ts';
import { emissionBytesPerUnit } from '../../src/core/resolve/emission_budget.ts';
import { pageColumnsOf } from '../../src/core/section/page_columns.ts';
import { readSection } from '../../src/core/section/read.ts';
import { hydrateRecords } from '../../src/core/section/record_hydration.ts';
import * as loader from '../../src/core/section/record_loader.ts';
import { cloneRecord } from '../../src/core/section_record/virtual_record.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { asPrincipal, profileIdentities } from '../helpers/profile_identities.ts';

const TLD = 'zzpft';
const S = `${TLD}1`;
const K = `${TLD}2`;
const P = `${TLD}3`;
const Q = `${TLD}4`;
const T = `${TLD}5`;
const L = `${TLD}6`;
const A = `${TLD}7`; // component_alias of P: its locators live under P's slot
const I = `${TLD}8`; // heavy: ~100 KB per row of S
const INFO = `${TLD}9`;
const NOLAN = 'lg-nolan';
const HEAVY = `https://example.org/${'x'.repeat(100_000)}`;

const SECTION_NODE = { model: 'section', parent: 'dd14', relations: [{ tipo: 'test24' }] };
const portal = (tipo: string) => ({
	tipo,
	parent: S,
	model: 'component_portal',
	properties: {
		source: {
			request_config: [
				{
					sqo: { section_tipo: [{ source: 'section', value: [T] }] },
					show: { ddo_map: [{ tipo: L, parent: 'self', section_tipo: T }] },
				},
			],
		},
	},
});
const locators = (from: string, ids: number[]) =>
	ids.map((id, index) => ({
		id: index + 1,
		type: 'dd151',
		section_tipo: T,
		section_id: id,
		from_component_tipo: from,
	}));

const SITUATION = situation({
	name: 'prefetch bounds',
	tld: TLD,
	nodes: [
		{ tipo: S, ...SECTION_NODE },
		{ tipo: K, parent: S, model: 'component_input_text' },
		portal(P),
		portal(Q),
		{ tipo: T, ...SECTION_NODE },
		{ tipo: L, parent: T, model: 'component_input_text' },
		{ tipo: A, parent: S, model: 'component_alias', properties: { alias_of: P } },
		{ tipo: I, parent: S, model: 'component_iri' },
		{ tipo: INFO, parent: S, model: 'component_info' },
	],
	records: [
		...Array.from({ length: 10 }, (_, index) => ({
			section_tipo: T,
			section_id: index + 1,
			columns: { string: { [L]: [{ id: 1, lang: NOLAN, value: `zzpft target ${index + 1}` }] } },
		})),
		...[1, 2, 3].map((id) => ({
			section_tipo: S,
			section_id: id,
			columns: {
				string: { [K]: [{ id: 1, lang: NOLAN, value: `zzpft row ${id}` }] },
				iri: { [I]: [{ id: 1, lang: NOLAN, iri: HEAVY }] },
				relation: { [P]: locators(P, [1, 2, 3, 4, 5]), [Q]: locators(Q, [6, 7, 8, 9, 10]) },
			},
		})),
	],
});

const IDENTITIES = profileIdentities('prefetch_bounds_native', {
	full: {
		userId: 945501,
		project: 945521,
		grants: [
			[S, S, 1],
			[S, K, 1],
			[S, P, 1],
			[S, Q, 1],
			[S, A, 1],
			[S, I, 1],
			[S, INFO, 1],
			[T, T, 1],
			[T, L, 1],
		],
	},
});

let full: Principal;
// Nullable + try/finally (review S3 #4): a beforeAll that fails before the spy
// is installed must still sweep the identities and drop the situation.
let batches: ReturnType<typeof spyOn> | null = null;

beforeAll(async () => {
	await assertTestDatabase('prefetch_bounds_native');
	batches = spyOn(matrix, 'readMatrixRecordBatch');
	await ensureSituation(SITUATION);
	full = (await IDENTITIES.install()).full;
}, 60000);

afterEach(() => batches?.mockClear());

afterAll(async () => {
	try {
		batches?.mockRestore();
		await IDENTITIES.sweep();
	} finally {
		expect(await dropSituation(SITUATION)).toBe(0);
	}
}, 60000);

/** A list read of S/1..3 as FULL with a client show map. */
function readWith(ddoMap: object[]) {
	const rqo = {
		action: 'read',
		source: { action: 'search', model: 'section', tipo: S, section_tipo: S, mode: 'list' },
		sqo: { section_tipo: [S], limit: 3 },
		show: { ddo_map: ddoMap },
	};
	return asPrincipal(full, () => readSection(rqo as never, full));
}

/** Every T id the batch door was asked for (prefetch is the only batch reader of T). */
const prefetchedT = (): number[] =>
	(batches?.mock.calls ?? [])
		.filter((call: unknown[]) => call[1] === T)
		.flatMap((call: unknown[]) => call[2] as number[]);

const P_MAP = [
	{ tipo: P, parent: S, section_tipo: S, limit: 5 },
	{ tipo: L, parent: P, section_tipo: T },
];

describe('RCX-273: the page prefetch follows the gated map, bounded', () => {
	test('a [K] read prefetches nothing from T', async () => {
		const result = await readWith([{ tipo: K, parent: S, section_tipo: S }]);
		expect((result.data ?? []).length).toBeGreaterThan(0); // control: the read served
		expect(prefetchedT()).toEqual([]);
	});

	test("a [P] read prefetches P's targets only, never Q's", async () => {
		await readWith(P_MAP);
		expect([...new Set(prefetchedT())].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
	});

	test("a column's own page bounds what is prefetched for it (RDA-042)", async () => {
		await readWith([{ tipo: P, parent: S, section_tipo: S, limit: 2 }, P_MAP[1] as object]);
		expect([...new Set(prefetchedT())].sort((a, b) => a - b)).toEqual([1, 2]);
	});

	test("an ALIAS column of P prefetches P's targets (keyed by its data tipo)", async () => {
		await readWith([{ tipo: A, parent: S, section_tipo: S }]);
		expect([...new Set(prefetchedT())].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
	});

	test('the per-read budget bounds the prefetch, never the output', async () => {
		const unbounded = JSON.stringify((await readWith(P_MAP)).data);
		batches?.mockClear();
		const lowered = spyOn(loader, 'prefetchLocatorBudget').mockReturnValue(2);
		try {
			const bounded = await readWith(P_MAP);
			expect(prefetchedT().length).toBeLessThanOrEqual(2);
			expect(prefetchedT().length).toBeGreaterThan(0); // control: the prefetch ran
			expect(JSON.stringify(bounded.data)).toBe(unbounded);
			expect(unbounded).toContain('zzpft target 5'); // control: L resolved
		} finally {
			lowered.mockRestore();
		}
	});

	test('one prefetch past the cache limit reads in chunks and stays within it', async () => {
		const emission = new EmissionContext([]);
		const over = loader.RECORD_CACHE_LIMIT + 5;
		const targets = Array.from({ length: over }, (_, index) => ({
			section_tipo: T,
			section_id: index + 1,
		}));
		await loader.prefetchRecords(emission, targets);
		const sizes = (batches?.mock.calls ?? [])
			.filter((call: unknown[]) => call[1] === T)
			.map((call: unknown[]) => (call[2] as number[]).length);
		expect(sizes.reduce((sum: number, size: number) => sum + size, 0)).toBe(over);
		expect(Math.max(...sizes)).toBeLessThanOrEqual(loader.RECORD_CACHE_LIMIT);
		expect(loader.recordLoaderCacheSize(emission)).toBeLessThanOrEqual(loader.RECORD_CACHE_LIMIT);
	});
});

describe('RDA-042: a page loads, and pays for, the columns its cells show', () => {
	const cell = (tipo: string) => ({ tipo, parent: S, section_tipo: S });
	const HEAVY_UNITS = (3 * HEAVY.length) / emissionBytesPerUnit();
	const hydrated = async (tipos: string[], units = 1_000_000) => {
		const budget = new RequestBudget(units);
		const charged = spyOn(budget, 'charge');
		const result = await runWithRequestBudget(budget, () => readWith(tipos.map(cell)));
		const loaded = charged.mock.calls
			.filter((call) => call[1] === 'hydration.weight')
			.reduce((sum, call) => sum + call[0], 0);
		return { loaded, wire: JSON.stringify(result.data ?? []) };
	};

	test('a heavy column no cell shows is neither loaded nor charged', async () => {
		const light = await hydrated([K]);
		expect(light.wire).toContain('zzpft row 3'); // FLOOR: the page was served
		expect(light.loaded).toBeGreaterThan(0);
		expect(light.loaded).toBeLessThan(HEAVY_UNITS / 10);
		// a budget the heavy column alone would pass still serves it
		expect((await hydrated([K], Math.floor(HEAVY_UNITS / 2))).wire).toBe(light.wire);
	});

	test('a cell that shows it gets it whole, and pays', async () => {
		const shown = await hydrated([K, I]);
		expect(shown.wire).toContain(HEAVY);
		expect(shown.loaded).toBeGreaterThanOrEqual(HEAVY_UNITS);
	});

	test('a cell that may read any component of the row loads the row whole', async () => {
		expect(await pageColumnsOf([cell(K)], S)).toEqual(['data', 'relation', 'string']);
		expect(await pageColumnsOf([cell(K), cell(INFO)], S)).toBeUndefined();
		expect(await pageColumnsOf([{ ...cell(K), value_with_parents: true } as never], S)).toBe(
			undefined,
		);
		// a child of another element is no cell of the row
		expect(await pageColumnsOf([cell(P), { tipo: I, parent: P, section_tipo: T }], S)).toEqual([
			'data',
			'relation',
		]);
	});

	test('a column not loaded is refused, never read as empty; a graft replaces it', async () => {
		const record = (await hydrateRecords('matrix_test', S, [1], ['string'])).get(1);
		if (record === undefined) throw new Error('fixture row missing');
		const clone = cloneRecord(record);
		expect(JSON.stringify(clone.columns.string)).toContain('zzpft row 1');
		for (const held of [record, clone]) {
			expect(() => held.columns.iri).toThrow(/'iri' of this record was not loaded/);
		}
		clone.columns.iri = { [I]: [] };
		expect(clone.columns.iri).toEqual({ [I]: [] });
		expect(() => record.columns.iri).toThrow();
	});

	test('the read memo completes a row held in part: once, for every holder, charged once', async () => {
		const budget = new RequestBudget();
		const within = spyOn(matrix, 'readMatrixRecordBatchWithin');
		try {
			await runWithRequestBudget(budget, () =>
				runWithRecordMemo(async () => {
					const row = (await hydrateRecords('matrix_test', S, [1], ['string', 'relation'])).get(1);
					seedRecordMemo('matrix_test', S, 1, row ?? null);
					const light = await memoizedReadMatrixRecord('matrix_test', S, 1, ['relation']);
					expect(light).toBe(row as never);
					expect(within).toHaveBeenCalledTimes(1); // what it needs is held: no read
					const both = await Promise.all([
						memoizedReadMatrixRecord('matrix_test', S, 1),
						memoizedReadMatrixRecord('matrix_test', S, 1),
					]);
					for (const whole of both) expect(JSON.stringify(whole?.columns.iri)).toContain(HEAVY);
					expect(JSON.stringify(row?.columns.iri)).toContain(HEAVY);
					expect(within).toHaveBeenCalledTimes(2);
				}),
			);
			const one = HEAVY.length / emissionBytesPerUnit();
			expect(budget.spent).toBeGreaterThanOrEqual(one);
			expect(budget.spent).toBeLessThan(one * 1.5);
		} finally {
			within.mockRestore();
		}
	});
});
