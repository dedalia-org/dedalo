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
 *      (section_id, section_tipo) order, total = a LOWER bound flagged, the
 *      pointing sections exact; under the query tap no statement carries more
 *      than offset + page rows and none counts the owners.
 *   N. NARROWED — a hub page narrowed to one owner section holds only it, and
 *      the hub test itself is narrowed (a hub elsewhere is no hub here).
 *   U. UNDER CAP (control) — exact page, exact owner total, sections, no flag.
 *   R. THE READ — readRelationIndexData of the hub page (offset > 0: no context
 *      seed) through the door: the index item's entries are the page, and no
 *      statement of the whole read carries more than offset + page rows or
 *      counts the owners.
 *   P. PAST THE CAP — a paginator that stops at `pagination.total` (the vanilla
 *      client) walks EVERY owner of the hub: the lower bound always offers the
 *      page after a full one (review-diff S2 2026-12-17: total = the cap
 *      stranded every owner past it).
 *   O. FEW OWNERS, MANY LOCATORS — a hub by its index rows (locators) whose
 *      owners fit under the cap reports the EXACT owner total, unflagged.
 *
 * Mutants (each red, 2026-12-17): the readers back on the plain breakdown +
 * countInverseReferences (HEAD relation_index.ts) → R; hub branch removed
 * (always the under-cap read) → W, N; hub offset dropped → W; hub sections
 * narrowing dropped → N; the full-page lookahead dropped → P; the owner count
 * dropped (every hub a lower bound) → O.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { runWithQueryTap } from '../../src/core/db/query_tap.ts';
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
/** A hub window's lower-bound total at OFFSET: the cap, or what it has seen + 1 (a full page). */
const HUB_TOTAL_SEEN = Math.max(CAP, OFFSET + PAGE + 1);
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
	test('W. hub window at an offset: the page in order, lower-bound total, exact sections, bounded', async () => {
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
		// a lower bound: the cap, or what the window itself has seen past it
		expect({ total: result.total, lower: result.totalIsLowerBound }).toEqual({
			total: HUB_TOTAL_SEEN,
			lower: true,
		});
		expect(result.sections).toEqual([OWNER_A, OWNER_B]);
		expectBounded(report, OFFSET + PAGE);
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
		expect(narrowed.totalIsLowerBound).toBe(true); // 10 > CAP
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

	test('U. CONTROL — under the cap: exact page, exact owner total, sections, no flag', async () => {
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
			seen.push(...keys(page.hits));
			total = page.total;
			offset += PAGE; // the client: next_page_offset = offset + limit, offered while < total
		}
		expect(seen).toEqual(expectedPage(0, TOTAL));
	}, 60_000);

	test('O. a hub of few owners (many locators each) reports the exact owner total', async () => {
		const locator = { type: TYPE, section_tipo: TARGET, section_id: HUB2 };
		const page = await searchRelated.findInverseReferenceWindowBounded(locator, {
			limit: PAGE,
			ownerCap: C_OWNERS * PORTALS_C.length - 1, // a hub by its locators
		});
		expect(page.hits.length).toBeGreaterThan(0); // FLOOR
		expect({ total: page.total, lower: page.totalIsLowerBound }).toEqual({
			total: C_OWNERS,
			lower: false,
		});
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
			expect(index.pagination?.total).toBe(HUB_TOTAL_SEEN);
			expectBounded(report, OFFSET + PAGE);
		} finally {
			seam.mockRestore();
		}
	}, 60_000);
});
