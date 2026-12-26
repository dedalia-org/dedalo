/**
 * GATE — A HUB TERM'S INDEXATIONS COST A PAGE, NOT THE HUB (RC re-audit RCZ-110,
 * the RCY-158 class; search_related.ts findInverseReferenceWindowBounded,
 * relation_index.ts emitRelationIndexData / emitOwnConfigIndexData /
 * readRelationIndexData / contextSeedId / hostPointingSections).
 *
 * CLASS: a reader of one record's backlinks whose DB work scales with the number
 * of records pointing at it. RCY-158 bounded component_inverse; the
 * component_relation_index readers (a thesaurus term's indexations, painted on
 * every term read and every get_data page turn) still read the plain breakdown —
 * past the owner cap its above-cap statement cross-joins every owner row before
 * the LIMIT — and then COUNTED every owner, grouped by section.
 *
 * The production cap is 10,000 owners; the gate drives the SAME code through
 * the downward-only `ownerCap` seam over a scratch hub of 30 owners in two
 * sections (zzrih — built here, torn down after):
 *   W. HUB WINDOW — the door at an offset returns that page in the breakdown's
 *      (section_id, section_tipo) order, the total and the
 *      pointing sections exact; under the query tap no statement carries more
 *      than offset + page rows and none counts the owners.
 *   N. NARROWED — a hub page narrowed to one owner section holds only it, and
 *      the hub test itself is narrowed (a hub elsewhere is no hub here).
 *   U. UNDER CAP (control) — exact page, exact total, sections, no flag.
 *   R. THE READ — readRelationIndexData of the hub page (offset > 0: no context
 *      seed) through the door: the index item's entries are the page, and no
 *      statement of the whole read carries more than offset + page rows or
 *      counts the owners.
 *   P. PAST THE CAP — a paginator that stops at `pagination.total` (the vanilla
 *      client) walks EVERY owner of the hub (review-diff S2 2026-12-17: total =
 *      the cap stranded every owner past it).
 *   O. FEW OWNERS, MANY LOCATORS — the total is in LOCATORS, the unit the window
 *      pages, in both branches: a paginator that stops at it has seen every
 *      pointer (RDA-037: an owner total hid the pointers past the owner count).
 *
 * Mutants (each red, 2026-12-17): the readers back on the plain breakdown +
 * countInverseReferences (HEAD relation_index.ts) → R; hub branch removed
 * (always the under-cap read) → W, N; hub offset dropped → W; hub sections
 * narrowing dropped → N. 2026-12-23: the owner total (HEAD search_related.ts) → O.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import { INVERSE_SCAN_UNITS } from '../../src/core/components/component_inverse/emit.ts';
import { runWithQueryTap } from '../../src/core/db/query_tap.ts';
import { computedIndexLocators } from '../../src/core/relations/locator_source.ts';
import { readRelationIndexData } from '../../src/core/relations/models/relation_index.ts';
import * as searchRelated from '../../src/core/search/search_related.ts';
import { emitDdoData } from '../../src/core/section/read.ts';
import {
	dropSituation,
	ensureSituation,
	type SituationRecord,
	situation,
} from '../../src/core/test_data/situations/situation.ts';

const TARGET = 'zzrih1';
const INDEX = 'zzrih2';
const OWNER_A = 'zzrih3';
const PORTAL_A = 'zzrih4';
const OWNER_B = 'zzrih5';
const PORTAL_B = 'zzrih6';
const HUB = 1;
const A_OWNERS = 20;
const B_OWNERS = 10;
const TOTAL = A_OWNERS + B_OWNERS;
const CAP = 8;
const PAGE = 5;
const OFFSET = 5;
/** Leg O: a second target pointed at by few owners through many portals each. */
const HUB2 = 2;
const OWNER_C = 'zzrih7';
const PORTALS_C = ['zzrih8', 'zzrih9', 'zzrih10', 'zzrih11'];
const C_OWNERS = 3;
/** The index reads this relation type (config_relation.relation_type). */
const TYPE = 'dd151';

const owner = (sectionTipo: string, portal: string, id: number): SituationRecord => ({
	section_tipo: sectionTipo,
	section_id: id,
	columns: {
		relation: {
			[portal]: [
				{ section_tipo: TARGET, section_id: HUB, type: TYPE, from_component_tipo: portal },
			],
		},
	},
});

const S = situation({
	name: 'relation_index hub bounded',
	tld: 'zzrih',
	nodes: [
		{ tipo: TARGET, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{
			tipo: INDEX,
			parent: TARGET,
			model: 'component_relation_index',
			properties: { config_relation: { relation_type: TYPE } },
		},
		{ tipo: OWNER_A, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: PORTAL_A, parent: OWNER_A, model: 'component_portal' },
		{ tipo: OWNER_B, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: PORTAL_B, parent: OWNER_B, model: 'component_portal' },
		{ tipo: OWNER_C, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		...PORTALS_C.map((tipo) => ({ tipo, parent: OWNER_C, model: 'component_portal' })),
	],
	records: [
		{ section_tipo: TARGET, section_id: HUB, columns: {} },
		...Array.from({ length: A_OWNERS }, (_, i) => owner(OWNER_A, PORTAL_A, i + 1)),
		...Array.from({ length: B_OWNERS }, (_, i) => owner(OWNER_B, PORTAL_B, i + 1)),
		{ section_tipo: TARGET, section_id: HUB2, columns: {} },
		...Array.from({ length: C_OWNERS }, (_, i) => ({
			section_tipo: OWNER_C,
			section_id: i + 1,
			columns: {
				relation: Object.fromEntries(
					PORTALS_C.map((portal) => [
						portal,
						[{ section_tipo: TARGET, section_id: HUB2, type: TYPE, from_component_tipo: portal }],
					]),
				),
			},
		})),
	],
});

const HUB_LOCATOR = { type: TYPE, section_tipo: TARGET, section_id: HUB };

/** The hub's breakdown rows `from`..`from + n`, computed from the situation. */
function expectedPage(from: number, n: number, sections = [OWNER_A, OWNER_B]): string[] {
	const all = [
		...Array.from({ length: A_OWNERS }, (_, i) => ({ id: i + 1, tipo: OWNER_A })),
		...Array.from({ length: B_OWNERS }, (_, i) => ({ id: i + 1, tipo: OWNER_B })),
	]
		.filter((row) => sections.includes(row.tipo))
		.sort((a, b) => a.id - b.id || a.tipo.localeCompare(b.tipo));
	return all.slice(from, from + n).map((row) => `${row.tipo}/${row.id}`);
}

const keys = (hits: { section_tipo: string; section_id: number }[]): string[] =>
	hits.map((hit) => `${hit.section_tipo}/${hit.section_id}`);

/** No statement carried more than `rows` into the process, and none counted the owners. */
function expectBounded(
	report: { count: number; callers: { frames: string; maxRows: number }[] },
	rows: number,
): void {
	expect(report.count).toBeGreaterThan(0); // FLOOR: the tap saw the statements
	const widest = report.callers.filter((caller) => caller.maxRows > rows);
	expect(widest.map((caller) => `${caller.maxRows} ${caller.frames}`)).toEqual([]);
	const counted = report.callers.filter((caller) => /countInverseReference/.test(caller.frames));
	expect(counted.map((caller) => caller.frames)).toEqual([]);
}

beforeAll(async () => {
	await dropSituation(S);
	await ensureSituation(S);
}, 120_000);

afterAll(async () => {
	expect(await dropSituation(S)).toBe(0);
}, 120_000);

describe('a hub term costs a page of indexations, not the hub (RCZ-110)', () => {
	test('W. hub window at an offset: the page in order, exact total and sections, bounded', async () => {
		// warm the schema-sized metadata reads (relation table list, index check)
		await searchRelated.findInverseReferenceWindowBounded(HUB_LOCATOR, {
			limit: PAGE,
			offset: OFFSET,
			ownerCap: CAP,
		});
		const { result, report } = await runWithQueryTap('rcz110-hub', () =>
			searchRelated.findInverseReferenceWindowBounded(HUB_LOCATOR, {
				limit: PAGE,
				offset: OFFSET,
				ownerCap: CAP,
			}),
		);
		expect(keys(result.hits)).toEqual(expectedPage(OFFSET, PAGE));
		expect({ total: result.total, lower: result.totalIsLowerBound }).toEqual({
			total: TOTAL,
			lower: false,
		});
		expect(result.sections).toEqual([OWNER_A, OWNER_B]);
		expectBounded(report, PAGE); // the page, whatever its offset
	}, 60_000);

	test('D. a page past the cap costs the same page; past the end, nothing (SEC7-024)', async () => {
		const at = (offset: number) =>
			runWithQueryTap(`hub-deep-${offset}`, () =>
				searchRelated.findInverseReferenceWindowBounded(HUB_LOCATOR, {
					limit: PAGE,
					offset,
					ownerCap: CAP,
				}),
			);
		const deep = await at(TOTAL - PAGE);
		expect(keys(deep.result.hits)).toEqual(expectedPage(TOTAL - PAGE, PAGE));
		expectBounded(deep.report, PAGE);
		const past = await at(Number.MAX_SAFE_INTEGER);
		// the hub's own total: never the offset echoed as a count
		expect({ hits: past.result.hits.length, total: past.result.total }).toEqual({
			hits: 0,
			total: CAP,
		});
		expectBounded(past.report, PAGE);
	}, 60_000);

	test('M. a page boundary INSIDE an owner: no locator lost, none repeated', async () => {
		const locator = { type: TYPE, section_tipo: TARGET, section_id: HUB2 };
		const seen: string[] = [];
		const locators = C_OWNERS * PORTALS_C.length;
		const size = PORTALS_C.length - 1; // never aligned with an owner
		for (let offset = 0; offset < locators; offset += size) {
			const page = await searchRelated.findInverseReferenceWindowBounded(locator, {
				limit: size,
				offset,
				ownerCap: 1,
			});
			seen.push(
				...page.hits.map(
					(hit) => `${hit.section_id}/${String(hit.locator_data.from_component_tipo)}`,
				),
			);
		}
		expect(seen.length).toBe(locators);
		expect(new Set(seen).size).toBe(locators);
	}, 60_000);

	test('N. narrowed to one owner section: only its rows, judged a hub on its own count', async () => {
		const narrowed = await searchRelated.findInverseReferenceWindowBounded(HUB_LOCATOR, {
			limit: PAGE,
			offset: 0,
			sectionTipos: [OWNER_B],
			ownerCap: CAP,
		});
		expect(keys(narrowed.hits)).toEqual(expectedPage(0, PAGE, [OWNER_B]));
		expect(narrowed.sections).toEqual([OWNER_B]);
		expect(narrowed.total).toBe(B_OWNERS); // 10 > CAP: the hub branch, its own count
		// the same cap, a section with fewer owners than the hub: no hub HERE
		const wide = await searchRelated.findInverseReferenceWindowBounded(HUB_LOCATOR, {
			limit: PAGE,
			sectionTipos: [OWNER_B],
			ownerCap: B_OWNERS,
		});
		expect({ total: wide.total, lower: wide.totalIsLowerBound }).toEqual({
			total: B_OWNERS,
			lower: false,
		});
	}, 60_000);

	test('U. CONTROL — under the cap: exact page, exact total, sections, no flag', async () => {
		const page = await searchRelated.findInverseReferenceWindowBounded(HUB_LOCATOR, {
			limit: PAGE,
			offset: OFFSET,
		});
		expect(keys(page.hits)).toEqual(expectedPage(OFFSET, PAGE));
		expect({ total: page.total, lower: page.totalIsLowerBound }).toEqual({
			total: TOTAL,
			lower: false,
		});
		expect(page.sections).toEqual([OWNER_A, OWNER_B]);
	}, 60_000);

	test('P. a paginator that stops at the total walks EVERY owner past the cap', async () => {
		const seen: string[] = [];
		let offset = 0;
		let total = 1;
		for (let guard = 0; offset < total && guard < 20; guard++) {
			const page = await searchRelated.findInverseReferenceWindowBounded(HUB_LOCATOR, {
				limit: PAGE,
				offset,
				ownerCap: CAP,
			});
			expect(page.hits.length, `offset ${offset}: never a page past the end`).toBeGreaterThan(0);
			seen.push(...keys(page.hits));
			total = page.total;
			offset += PAGE; // the client: next_page_offset = offset + limit, offered while < total
		}
		expect(seen).toEqual(expectedPage(0, TOTAL));
		// the total settled EXACTLY on the last page (no lookahead row past it)
		expect(total).toBe(TOTAL);
	}, 60_000);

	test('O. owners pointing many times: a paginator that stops at the total sees EVERY pointer (RDA-037)', async () => {
		const locator = { type: TYPE, section_tipo: TARGET, section_id: HUB2 };
		const locators = C_OWNERS * PORTALS_C.length;
		// a hub by its locators, a hub by its owners too, and the plain branch
		for (const ownerCap of [locators - 1, 1, locators]) {
			for (const limit of [5, C_OWNERS, locators, locators + 1]) {
				const seen = new Set<string>();
				let total = 1;
				for (let offset = 0; offset < total; offset += limit) {
					const page = await searchRelated.findInverseReferenceWindowBounded(locator, {
						limit,
						offset,
						ownerCap,
					});
					total = page.total;
					expect(page.hits.length, `cap ${ownerCap}, offset ${offset}`).toBeGreaterThan(0);
					expect({ total, lower: page.totalIsLowerBound, sections: page.sections }).toEqual({
						total: locators,
						lower: false,
						sections: [OWNER_C],
					});
					for (const hit of page.hits) {
						seen.add(`${hit.section_id}/${String(hit.locator_data.from_component_tipo)}`);
					}
				}
				expect(seen.size, `cap ${ownerCap}, page ${limit}`).toBe(locators);
			}
		}
	}, 60_000);

	test('O2. the index item says the same: pagination.total counts the pointers', async () => {
		const items = (await readRelationIndexData(
			INDEX,
			TARGET,
			String(HUB2),
			PAGE,
			0,
			'lg-eng',
			emitDdoData,
			'list',
		)) as { entries?: unknown[]; pagination?: { total?: number } }[];
		expect(items[0]?.entries?.length).toBe(PAGE);
		expect(items[0]?.pagination?.total).toBe(C_OWNERS * PORTALS_C.length);
	}, 60_000);

	test('G. the get_data door serves the page past the cap (G1-R1-relations-resolvers-1)', async () => {
		const original = searchRelated.findInverseReferenceWindowBounded;
		const seam = spyOn(searchRelated, 'findInverseReferenceWindowBounded').mockImplementation(
			(locator, window) => original(locator, { ...window, ownerCap: CAP }),
		);
		try {
			const page = async (offset: number) =>
				(
					(await readRelationIndexData(
						INDEX,
						TARGET,
						String(HUB),
						PAGE,
						offset,
						'lg-eng',
						emitDdoData,
						'list',
					)) as { entries?: { section_tipo: string; section_id: number }[] }[]
				)[0]?.entries?.map((entry) => `${entry.section_tipo}/${Number(entry.section_id)}`);
			expect(await page(TOTAL - PAGE)).toEqual(expectedPage(TOTAL - PAGE, PAGE));
			// the fixed cap (10 000) is no reach either: past it, an EMPTY window, asked of the index
			expect(await page(10_001)).toBeUndefined();
			expect(seam.mock.calls.at(-1)?.[1].offset).toBe(10_001);
		} finally {
			seam.mockRestore();
		}
	}, 60_000);

	test('R. readRelationIndexData of a hub page reads a page, counts nothing', async () => {
		const original = searchRelated.findInverseReferenceWindowBounded;
		const seam = spyOn(searchRelated, 'findInverseReferenceWindowBounded').mockImplementation(
			(locator, window) => original(locator, { ...window, ownerCap: CAP }),
		);
		try {
			const read = () =>
				readRelationIndexData(
					INDEX,
					TARGET,
					String(HUB),
					PAGE,
					OFFSET,
					'lg-eng',
					emitDdoData,
					'list',
				);
			await read(); // warm
			const { result, report } = await runWithQueryTap('rcz110-read', read);
			const index = result[0] as {
				tipo?: string;
				entries?: { section_tipo: string; section_id: number }[];
				pagination?: { total?: number };
			};
			expect(index.tipo).toBe(INDEX);
			expect(
				(index.entries ?? []).map((entry) => `${entry.section_tipo}/${Number(entry.section_id)}`),
			).toEqual(expectedPage(OFFSET, PAGE));
			expect(index.pagination?.total).toBe(TOTAL);
			expectBounded(report, OFFSET + PAGE + 1); // + the lookahead row
		} finally {
			seam.mockRestore();
		}
	}, 60_000);

	test('C. its scans are charged before they run: the item page and the flat cell', async () => {
		const spent: [string, () => Promise<unknown>][] = [
			[
				'relation_index.scan',
				() =>
					readRelationIndexData(INDEX, TARGET, String(HUB), PAGE, 0, 'lg-eng', emitDdoData, 'list'),
			],
			[
				'relation_index.cell_scan',
				() => computedIndexLocators(TARGET, HUB, INDEX, undefined, PAGE + 1),
			],
		];
		for (const [site, read] of spent) {
			const page = spyOn(searchRelated, 'findInverseReferenceWindowBounded');
			const flat = spyOn(searchRelated, 'findInverseReferenceLocators');
			try {
				const refused = await runWithRequestBudget(new RequestBudget(INVERSE_SCAN_UNITS - 1), read)
					.then(() => null)
					.catch((error: { code?: string; message?: string }) => error);
				expect(refused?.code, site).toBe('request.budget_exceeded');
				expect(refused?.message).toContain(site);
				expect(page.mock.calls.length + flat.mock.calls.length, site).toBe(0);
				await runWithRequestBudget(new RequestBudget(10_000), read); // control
				expect(page.mock.calls.length + flat.mock.calls.length, site).toBeGreaterThan(0);
			} finally {
				page.mockRestore();
				flat.mockRestore();
			}
		}
		// an uncut reader (an export) is not charged here: its own door weighs the run
		const every = await runWithRequestBudget(new RequestBudget(1), () =>
			computedIndexLocators(TARGET, HUB, INDEX),
		);
		expect(every).toHaveLength(TOTAL);
	});
});

describe('the hub doors clamp the page they serve, whatever the caller asked (review-diff 2026-12-17 #1)', () => {
	test('hubWindowLimit answers an integer in [1, cap] for any input', () => {
		const cap = searchRelated.hubWindowLimit(Number.MAX_SAFE_INTEGER);
		expect(cap).toBeGreaterThan(1); // FLOOR: the cap is a page, not a single row
		const cases: [number, number][] = [
			[Number.NaN, cap],
			[Number.POSITIVE_INFINITY, cap],
			[Number.NEGATIVE_INFINITY, cap], // non-finite = no page asked: the cap
			[-5, 1],
			[0, 1],
			[2.7, 2],
			[cap * 10, cap],
			[7, 7],
		];
		for (const [input, clamped] of cases) {
			expect(searchRelated.hubWindowLimit(input), String(input)).toBe(clamped);
		}
	});

	test('both doors serve a raw limit as a clamped page, in both branches', async () => {
		for (const ownerCap of [CAP, TOTAL + 5]) {
			// the hub branch (cap 8 < 30 owners) and the under-cap branch
			const huge = await searchRelated.findInverseReferenceWindowBounded(HUB_LOCATOR, {
				limit: Number.POSITIVE_INFINITY,
				ownerCap,
			});
			expect(huge.hits.length, `window, cap ${ownerCap}`).toBe(TOTAL);
			const none = await searchRelated.findInverseReferenceWindowBounded(HUB_LOCATOR, {
				limit: -5,
				ownerCap,
			});
			expect(none.hits.length, `window, cap ${ownerCap}`).toBe(1);
			const breakdown = await searchRelated.findInverseReferenceLocatorsBounded(
				HUB_LOCATOR,
				Number.NaN,
				{ ownerCap },
			);
			expect(breakdown.hits.length, `breakdown, cap ${ownerCap}`).toBe(TOTAL);
		}
	}, 60_000);
});
