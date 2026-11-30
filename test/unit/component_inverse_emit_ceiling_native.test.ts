/**
 * GATE — ONE READ EMITS A BOUNDED BACKLINK LIST (RCX-045; component_inverse/emit.ts
 * boundedInverseEntries + INVERSE_EMIT_CEILING, search_related.ts
 * countInverseReferenceLocators, WC-2026-11-30-inverse-emit-ceiling).
 *
 * dd1596 (the section-info Relations field) sits on every real section. Its
 * emission passed no limit to the breakdown read, so opening a record every
 * other record points at (a project, a thesaurus term, a mint) loaded the whole
 * install's locators into one response.
 *
 *   C. CLAMPED — a target with CEILING + 7 referencing locators: the list read
 *      emits exactly CEILING entries (section_id order: the first ones) and
 *      `entries_total` = CEILING + 7.
 *   R. READ — the emission's breakdown read itself returns at most CEILING + 1
 *      rows (a slice after an unbounded read would pay the whole cost first).
 *   U. CONTROL — a target with 2 backlinks: both emitted, no `entries_total`
 *      (an unclamped item keeps its pre-ceiling shape).
 *
 * Situation: the scratch `zzinc` TLD (target + owner sections, one portal),
 * CEILING + 9 owner records built at runtime by the situation; dropped after.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { INVERSE_EMIT_CEILING } from '../../src/core/components/component_inverse/emit.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import * as searchRelated from '../../src/core/search/search_related.ts';
import { readSectionRows } from '../../src/core/section/read.ts';
import {
	dropSituation,
	ensureSituation,
	type SituationRecord,
	situation,
} from '../../src/core/test_data/situations/situation.ts';

const TARGET = 'zzinc1';
const INVERSE = 'zzinc2';
const OWNER = 'zzinc3';
const PORTAL = 'zzinc4';
const CROWDED = 1;
const QUIET = 2;
const CROWD = INVERSE_EMIT_CEILING + 7;

const owner = (id: number, target: number): SituationRecord => ({
	section_tipo: OWNER,
	section_id: id,
	columns: {
		relation: {
			[PORTAL]: [
				{ section_tipo: TARGET, section_id: target, type: 'dd151', from_component_tipo: PORTAL },
			],
		},
	},
});

const S = situation({
	name: 'component_inverse emission ceiling',
	tld: 'zzinc',
	nodes: [
		{ tipo: TARGET, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: INVERSE, parent: TARGET, model: 'component_inverse' },
		{ tipo: OWNER, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: PORTAL, parent: OWNER, model: 'component_portal' },
	],
	records: [
		{ section_tipo: TARGET, section_id: CROWDED, columns: {} },
		{ section_tipo: TARGET, section_id: QUIET, columns: {} },
		...Array.from({ length: CROWD }, (_, i) => owner(i + 1, CROWDED)),
		owner(CROWD + 1, QUIET),
		owner(CROWD + 2, QUIET),
	],
});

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

describe('component_inverse emits at most its ceiling of backlinks (RCX-045)', () => {
	test('C. a crowded target: CEILING entries (the first ones) + the full total', async () => {
		const item = await inverseItem(CROWDED);
		const entries = item.entries as { from_section_id: number }[];
		expect(entries).toHaveLength(INVERSE_EMIT_CEILING);
		expect(entries[0]?.from_section_id).toBe(1);
		expect(entries.at(-1)?.from_section_id).toBe(INVERSE_EMIT_CEILING);
		expect(item.entries_total).toBe(CROWD);
	}, 60_000);

	test('R. the breakdown read behind the emission is itself bounded', async () => {
		const spy = spyOn(searchRelated, 'findInverseReferenceLocators');
		try {
			await inverseItem(CROWDED);
			const reads = await Promise.all(spy.mock.results.map((result) => result.value));
			expect(reads.length).toBeGreaterThan(0); // FLOOR: the emission read through it
			for (const rows of reads as unknown[][]) {
				expect(rows.length).toBeLessThanOrEqual(INVERSE_EMIT_CEILING + 1);
			}
		} finally {
			spy.mockRestore();
		}
	}, 60_000);

	test('U. CONTROL — a quiet target: every backlink, no entries_total', async () => {
		const item = await inverseItem(QUIET);
		expect((item.entries as unknown[]).length).toBe(2);
		expect('entries_total' in item).toBe(false);
	}, 60_000);
});
