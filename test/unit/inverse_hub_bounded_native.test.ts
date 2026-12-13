/**
 * GATE — A HUB'S BACKLINKS COST A PAGE, NOT THE HUB (RC deep audit RCY-158;
 * search_related.ts findInverseReferenceLocatorsBounded / inverseLocatorsExceed,
 * component_inverse/emit.ts boundedInverseEntries / resolveInverseEntries,
 * relation_list.ts inverseCellItems; WC-2026-11-30-inverse-emit-ceiling
 * addendum 2026-12-13).
 *
 * CLASS: a reader of one record's backlinks whose DB work scales with the number
 * of records pointing at it. dd1596 (section-info Relations, on every section)
 * read CEILING + 1 breakdown rows AND counted them: above the owner cap both took
 * the fallback (every relation table, jsonb cross join over every owner row) —
 * 2 × 3.6 s per reload of a 10^6-owner hub. The flat relation_list cell and the
 * two export readers took the WHOLE backlink set.
 *
 * The production cap is 10,000 owners; the gate drives the SAME code through the
 * downward-only `ownerCap` seam (spied in at the module boundary) over a scratch
 * hub of 30 owners across two sections:
 *   H. HUB PAGE — the bounded read returns the first `limit` rows in the
 *      breakdown's (section_id, section_tipo) order, total = a LOWER bound
 *      flagged; under the query tap no statement carries more than `limit`
 *      rows into the process and none counts the breakdown.
 *   U. UNDER CAP (control) — exact total, exact page, flag false.
 *   E. EMISSION — the dd1596 item over the hub: `entries_total_capped: true`,
 *      entries = the page; the quiet control carries neither total nor flag.
 *   L. FLAT CELL — the relation_list cell over the hub lists the page's ids and
 *      then `… (N+)`; under the cap with a clamp: `… (N)`; quiet: just the ids.
 *   X. EXPORT — the whole-set reader REFUSES past its ceiling
 *      (export.inverse_too_large) before any breakdown row is read; the quiet
 *      control exports every backlink.
 *
 * Mutants (each red, 2026-12-13): hub branch removed (always the under-cap
 * read) → H; total not flagged a lower bound → H+E+L; `entries_total_capped`
 * not emitted → E; flat cell drops the `… (N)` part → L+L2; export exceed check
 * removed → X; read back to CEILING (no +1 / no re-check) → X2.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import {
	INVERSE_EXPORT_CEILING,
	resolveInverseEntries,
} from '../../src/core/components/component_inverse/emit.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { runWithQueryTap } from '../../src/core/db/query_tap.ts';
import { resolveCellItems } from '../../src/core/resolve/relation_list.ts';
import * as searchRelated from '../../src/core/search/search_related.ts';
import { readSectionRows } from '../../src/core/section/read.ts';
import {
	dropSituation,
	ensureSituation,
	type SituationRecord,
	situation,
} from '../../src/core/test_data/situations/situation.ts';

const TARGET = 'zzihb1';
const INVERSE = 'zzihb2';
const OWNER_A = 'zzihb3';
const PORTAL_A = 'zzihb4';
const OWNER_B = 'zzihb5';
const PORTAL_B = 'zzihb6';
const HUB = 1;
/** The labels a refusal names (owner 2026-12-13, "Abort, name the record"). */
const TARGET_LABEL = 'Hub target section';
const INVERSE_LABEL = 'Hub backlinks field';
const QUIET = 2;
const A_OWNERS = 20;
const B_OWNERS = 10;
const CAP = 10;
const PAGE = 5;

const owner = (
	sectionTipo: string,
	portal: string,
	id: number,
	target: number,
): SituationRecord => ({
	section_tipo: sectionTipo,
	section_id: id,
	columns: {
		relation: {
			[portal]: [
				{ section_tipo: TARGET, section_id: target, type: 'dd151', from_component_tipo: portal },
			],
		},
	},
});

const S = situation({
	name: 'component_inverse hub bounded',
	tld: 'zzihb',
	nodes: [
		{
			tipo: TARGET,
			parent: 'test1',
			model: 'section',
			relations: [{ tipo: 'test24' }],
			term: { 'lg-eng': TARGET_LABEL, 'lg-spa': TARGET_LABEL },
		},
		{
			tipo: INVERSE,
			parent: TARGET,
			model: 'component_inverse',
			term: { 'lg-eng': INVERSE_LABEL, 'lg-spa': INVERSE_LABEL },
		},
		{ tipo: OWNER_A, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: PORTAL_A, parent: OWNER_A, model: 'component_portal' },
		{ tipo: OWNER_B, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: PORTAL_B, parent: OWNER_B, model: 'component_portal' },
	],
	records: [
		{ section_tipo: TARGET, section_id: HUB, columns: {} },
		{ section_tipo: TARGET, section_id: QUIET, columns: {} },
		...Array.from({ length: A_OWNERS }, (_, i) => owner(OWNER_A, PORTAL_A, i + 1, HUB)),
		...Array.from({ length: B_OWNERS }, (_, i) => owner(OWNER_B, PORTAL_B, i + 1, HUB)),
		owner(OWNER_A, PORTAL_A, A_OWNERS + 1, QUIET),
		owner(OWNER_A, PORTAL_A, A_OWNERS + 2, QUIET),
	],
});

const HUB_LOCATOR = { section_tipo: TARGET, section_id: HUB };
const TOTAL = A_OWNERS + B_OWNERS;

/** The first `n` (section_id, section_tipo) of the hub's breakdown, computed from the situation. */
function expectedPage(n: number): string[] {
	const all = [
		...Array.from({ length: A_OWNERS }, (_, i) => ({ id: i + 1, tipo: OWNER_A })),
		...Array.from({ length: B_OWNERS }, (_, i) => ({ id: i + 1, tipo: OWNER_B })),
	].sort((a, b) => a.id - b.id || a.tipo.localeCompare(b.tipo));
	return all.slice(0, n).map((row) => `${row.tipo}/${row.id}`);
}

/** Run `work` with every bounded read pinned to the seam cap (module-boundary spy). */
async function withSeamCap<T>(cap: number, work: () => Promise<T>): Promise<T> {
	const original = searchRelated.findInverseReferenceLocatorsBounded;
	const spy = spyOn(searchRelated, 'findInverseReferenceLocatorsBounded').mockImplementation(
		(locator, limit) => original(locator, limit, { ownerCap: cap }),
	);
	try {
		return await work();
	} finally {
		spy.mockRestore();
	}
}

async function inverseItem(target: number): Promise<Record<string, unknown>> {
	const rqo = {
		action: 'read',
		dd_api: 'dd_core_api',
		prevent_lock: true,
		source: {
			model: 'section',
			tipo: TARGET,
			section_tipo: TARGET,
			mode: 'edit',
			lang: 'lg-eng',
			action: 'search',
		},
		sqo: {
			section_tipo: [TARGET],
			filter_by_locators: [{ section_tipo: TARGET, section_id: target }],
			limit: 1,
			offset: 0,
		},
		show: { ddo_map: [{ tipo: INVERSE, section_tipo: 'self', parent: 'self', mode: 'edit' }] },
	} as unknown as Rqo;
	const items = (await readSectionRows(rqo)) as unknown as Record<string, unknown>[];
	const item = items.find((candidate) => candidate.tipo === INVERSE);
	expect(item, 'the read emitted the inverse item').toBeDefined(); // FLOOR
	return item as Record<string, unknown>;
}

beforeAll(async () => {
	await dropSituation(S);
	await ensureSituation(S);
}, 120_000);

afterAll(async () => {
	expect(await dropSituation(S)).toBe(0);
}, 120_000);

describe('a hub record costs a page of backlinks, not the hub (RCY-158)', () => {
	test('H. hub page: first rows in order, lower-bound total, ≤ a page carried, no count', async () => {
		// warm the schema-sized metadata reads (relation table list, index check)
		await searchRelated.getRelationTables();
		await searchRelated.findInverseReferenceLocatorsBounded(HUB_LOCATOR, PAGE, { ownerCap: CAP });
		const { result, report } = await runWithQueryTap('rcy158-hub', () =>
			searchRelated.findInverseReferenceLocatorsBounded(HUB_LOCATOR, PAGE, { ownerCap: CAP }),
		);
		expect(result.hits.map((hit) => `${hit.section_tipo}/${hit.section_id}`)).toEqual(
			expectedPage(PAGE),
		);
		expect({ total: result.total, lower: result.totalIsLowerBound }).toEqual({
			total: CAP,
			lower: true,
		});
		expect(report.count).toBeGreaterThan(0); // FLOOR: the tap saw the statements
		// no statement carried more than a page into the process (the owner probe
		// of the plain breakdown carries cap + 1 rows; the hub's owners, the page)
		const widest = Math.max(...report.callers.map((caller) => caller.maxRows));
		expect(widest).toBeLessThanOrEqual(PAGE);
		// and nothing counted the breakdown (the fallback count over the whole hub)
		const counted = report.callers.filter((caller) =>
			caller.frames.includes('countInverseReferenceLocators'),
		);
		expect(counted).toEqual([]);
	}, 60_000);

	test('U. CONTROL — under the cap: exact total, exact page, not a lower bound', async () => {
		const page = await searchRelated.findInverseReferenceLocatorsBounded(HUB_LOCATOR, PAGE);
		expect(page.hits.map((hit) => `${hit.section_tipo}/${hit.section_id}`)).toEqual(
			expectedPage(PAGE),
		);
		expect({ total: page.total, lower: page.totalIsLowerBound }).toEqual({
			total: TOTAL,
			lower: false,
		});
	}, 60_000);

	test('E. the dd1596 emission over a hub flags its total a lower bound; quiet carries neither', async () => {
		const hub = await withSeamCap(CAP, () => inverseItem(HUB));
		expect((hub.entries as unknown[]).length).toBe(TOTAL); // page 500 > 30 owners
		expect({ total: hub.entries_total, capped: hub.entries_total_capped }).toEqual({
			total: TOTAL,
			capped: true,
		});
		const quiet = await withSeamCap(CAP, () => inverseItem(QUIET));
		expect((quiet.entries as unknown[]).length).toBe(2);
		expect('entries_total' in quiet || 'entries_total_capped' in quiet).toBe(false);
	}, 60_000);

	test('L. the flat relation_list cell says how many exist past its page', async () => {
		const hub = await withSeamCap(CAP, () => resolveCellItems(TARGET, HUB, INVERSE, 'lg-eng', []));
		expect(hub?.length).toBe(TOTAL + 1);
		expect(hub?.at(-1)).toBe(`… (${TOTAL}+)`);
		const quiet = await resolveCellItems(TARGET, QUIET, INVERSE, 'lg-eng', []);
		expect(quiet).toEqual([String(A_OWNERS + 1), String(A_OWNERS + 2)]);
	}, 60_000);

	test('L2. under the cap, a clamped flat cell ends with the EXACT total', async () => {
		const original = searchRelated.findInverseReferenceLocatorsBounded;
		const spy = spyOn(searchRelated, 'findInverseReferenceLocatorsBounded').mockImplementation(
			(locator) => original(locator, PAGE),
		);
		try {
			const cell = await resolveCellItems(TARGET, HUB, INVERSE, 'lg-eng', []);
			expect(cell?.length).toBe(PAGE + 1);
			expect(cell?.at(-1)).toBe(`\u2026 (${TOTAL})`);
		} finally {
			spy.mockRestore();
		}
	}, 60_000);

	test('X2. a locator landing between the probe and the read still refuses (CEILING + 1 read)', async () => {
		const probe = spyOn(searchRelated, 'inverseLocatorsExceed').mockImplementation(
			async () => false,
		);
		const hit = { section_tipo: OWNER_A, section_id: 1, table: 'matrix', locator_data: {} };
		const read = spyOn(searchRelated, 'findInverseReferenceLocators').mockImplementation(async () =>
			Array.from({ length: INVERSE_EXPORT_CEILING + 1 }, () => ({ ...hit })),
		);
		try {
			let refused: unknown = null;
			try {
				await resolveInverseEntries(TARGET, HUB, INVERSE);
			} catch (error) {
				refused = error;
			}
			expect(read).toHaveBeenCalled(); // FLOOR: the read ran
			expect((refused as { code?: string } | null)?.code).toBe('export.inverse_too_large');
			expect((refused as { details?: { field?: unknown } }).details?.field).toBe(INVERSE_LABEL);
		} finally {
			probe.mockRestore();
			read.mockRestore();
		}
	}, 60_000);

	test('X. the export reader refuses a hub before reading a row; quiet exports whole', async () => {
		const exceed = searchRelated.inverseLocatorsExceed;
		const pinned = spyOn(searchRelated, 'inverseLocatorsExceed').mockImplementation((locator) =>
			exceed(locator, CAP),
		);
		const reads = spyOn(searchRelated, 'findInverseReferenceLocators');
		try {
			let refused: unknown = null;
			try {
				await resolveInverseEntries(TARGET, HUB, INVERSE);
			} catch (error) {
				refused = error;
			}
			expect((refused as { code?: string } | null)?.code).toBe('export.inverse_too_large');
			// the refusal NAMES the record and the field: what the user leaves out
			expect((refused as { details?: unknown }).details).toEqual({
				limit: INVERSE_EXPORT_CEILING,
				section_id: HUB,
				section: TARGET_LABEL,
				field: INVERSE_LABEL,
			});
			expect(reads).not.toHaveBeenCalled();
			const quiet = await resolveInverseEntries(TARGET, QUIET, INVERSE);
			expect(quiet.map((entry) => entry.from_section_id)).toEqual([A_OWNERS + 1, A_OWNERS + 2]);
		} finally {
			pinned.mockRestore();
			reads.mockRestore();
		}
	}, 60_000);
});
