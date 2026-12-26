/**
 * GATE — THE ANCESTOR INDEX HOLDS EVERY ANCESTOR (RCX-043; resolve/dd_info.ts
 * parentChainsOf → relations/save.ts deriveRelationSearch,
 * WC-2026-11-30-ancestor-index-every-parent).
 *
 * `relation_search[tipo]` makes a broader-term search match the records filed
 * under a narrower one. It was derived from a walk that followed only the FIRST
 * parent and stopped after 20 hops, silently. Here the index is compared with
 * the engine's own full walk (relations/parent.ts getParentsRecursive):
 *
 *   P. POLYHIERARCHY — term T under P1 and P2 (P1 under G1, P2 under G2): the
 *      index of a record filed under T is {P1, P2, G1, G2}.
 *   D. DEPTH — a chain of 25 broader terms: every one of the 25 is indexed.
 *   C. CYCLE — A under B under A: the walk ends; the index holds B (and A, the
 *      target, is not its own ancestor).
 *   N. CANONICAL INTS ONLY — a parent list holding 301, the PHP-era numeric
 *      string '302' and a NON-CONVERTIBLE 'abc': the index holds 301 and 302 as
 *      ints; 'abc' addresses no record (no row, no ancestors) and is not indexed
 *      (W5 checkpoint review #1: the chain's section_id is `number`, narrowed).
 *
 *   B. ONE BATCH — many targets are walked in the statements of the deepest one, and
 *      the index keeps the order of the single walks (RDA-233).
 *
 * Situation: the scratch `zzanc` TLD (a thesaurus-shaped section, its parent
 * component and section_map, an autocomplete_hi holder) with its term records;
 * dropped after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { runWithQueryTap } from '../../src/core/db/query_tap.ts';
import { getParentsRecursive } from '../../src/core/relations/parent.ts';
import { deriveRelationSearch } from '../../src/core/relations/save.ts';
import { parentChainsOf } from '../../src/core/resolve/dd_info.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	dropSituation,
	ensureSituation,
	type SituationRecord,
	situation,
} from '../../src/core/test_data/situations/situation.ts';

const SECTION = 'zzanc1';
const PARENT = 'zzanc2';
const MAP = 'zzanc3';
const HI = 'zzanc4';
const TABLE = 'matrix_test';
const HOLDER = 900;

const parentOf = (...ids: number[]) =>
	ids.map((id, index) => ({
		id: index + 1,
		type: 'dd47',
		section_tipo: SECTION,
		section_id: id,
		from_component_tipo: PARENT,
	}));
const term = (id: number, ...parents: number[]): SituationRecord => ({
	section_tipo: SECTION,
	section_id: id,
	columns: parents.length === 0 ? {} : { relation: { [PARENT]: parentOf(...parents) } },
});

// P: T=10 under P1=11 and P2=12; P1 under G1=13, P2 under G2=14
// D: 100 under 101 under … under 125 (25 ancestors)
// C: 200 under 201 under 200
const DEEP = Array.from({ length: 26 }, (_, i) => term(100 + i, ...(i < 25 ? [101 + i] : [])));
const S = situation({
	tld: 'zzanc',
	name: 'ancestor index every parent',
	nodes: [
		// test24 = the matrix_test table
		{ tipo: SECTION, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: PARENT, parent: SECTION, model: 'component_relation_parent' },
		{
			tipo: MAP,
			parent: SECTION,
			model: 'section_map',
			properties: { thesaurus: { parent: PARENT, term: PARENT } },
		},
		{ tipo: HI, parent: SECTION, model: 'component_autocomplete_hi' },
	],
	records: [
		term(10, 11, 12),
		term(11, 13),
		term(12, 14),
		term(13),
		term(14),
		...DEEP,
		term(200, 201),
		term(201, 200),
		{
			section_tipo: SECTION,
			section_id: 300,
			columns: {
				relation: {
					[PARENT]: [
						...parentOf(301),
						{
							id: 2,
							type: 'dd47',
							section_tipo: SECTION,
							section_id: '302',
							from_component_tipo: PARENT,
						},
						{
							id: 3,
							type: 'dd47',
							section_tipo: SECTION,
							section_id: 'abc',
							from_component_tipo: PARENT,
						},
					],
				},
			},
		},
		term(301),
		term(302),
		term(HOLDER),
	],
});

/** File the holder under `target` through the save door; return the index's ids. */
async function indexFor(target: number): Promise<number[]> {
	const result = await saveComponentData({
		componentTipo: HI,
		sectionTipo: SECTION,
		sectionId: HOLDER,
		lang: 'lg-nolan',
		userId: -1,
		changedData: [
			{
				action: 'set_data',
				value: [
					{ type: 'dd151', section_tipo: SECTION, section_id: target, from_component_tipo: HI },
				],
			},
		],
	} as never);
	expect(result.ok, result.message).toBe(true);
	const rows = (await sql.unsafe(
		`SELECT relation_search->$3 AS v FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, HOLDER, HI],
	)) as { v: { section_id: unknown }[] | null }[];
	return (rows[0]?.v ?? []).map((item) => Number(item.section_id)).sort((a, b) => a - b);
}

/** The index's raw section_id values (their JSON types), for leg N. */
async function rawIndexIds(): Promise<unknown[]> {
	const rows = (await sql.unsafe(
		`SELECT relation_search->$3 AS v FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, HOLDER, HI],
	)) as { v: { section_id: unknown }[] | null }[];
	return (rows[0]?.v ?? []).map((item) => item.section_id);
}

async function fullWalk(target: number): Promise<number[]> {
	const { ancestors } = await getParentsRecursive(target, SECTION, PARENT);
	return ancestors.map((a) => Number(a.section_id)).sort((a, b) => a - b);
}

describe('the ancestor index holds every ancestor (RCX-043)', () => {
	beforeAll(async () => {
		await dropSituation(S);
		await ensureSituation(S);
	});
	afterAll(async () => {
		expect(await dropSituation(S)).toBe(0);
	});

	test('P. a polyhierarchy term indexes both broader lines', async () => {
		expect(await fullWalk(10)).toEqual([11, 12, 13, 14]); // CONTROL: the fixture is a polyhierarchy
		expect(await indexFor(10)).toEqual([11, 12, 13, 14]);
	}, 30_000);

	test('D. a chain of 25 broader terms indexes all 25', async () => {
		const expected = Array.from({ length: 25 }, (_, i) => 101 + i);
		expect(await fullWalk(100)).toEqual(expected);
		expect(await indexFor(100)).toEqual(expected);
	}, 30_000);

	test('C. a cycle ends the walk; the target is not its own ancestor', async () => {
		expect(await indexFor(200)).toEqual([201]);
	}, 30_000);

	test('N. the index holds canonical int ids only; a non-convertible parent is not indexed', async () => {
		expect(await indexFor(300)).toEqual([301, 302]); // FLOOR: both convertible parents indexed
		const raw = await rawIndexIds();
		expect(raw.length).toBe(2);
		for (const id of raw) expect(typeof id).toBe('number');
	}, 30_000);

	test('B. the statements of one derivation do not grow with the targets, and each keeps its own walk (RDA-233)', async () => {
		const targets = [10, 100, 120, 200, 11, 300, 9_999, 10];
		const derive = (ids: number[]) =>
			runWithQueryTap(`rda233 ${ids.length}`, () =>
				deriveRelationSearch(
					HI,
					ids.map((id) => ({ ...parentOf(id)[0], type: 'dd151' })),
					'save',
				),
			);
		// each target's own walk, concatenated, first occurrence kept: the stored order
		const alone: number[] = [];
		for (const id of targets) {
			const [chain] = await parentChainsOf([{ section_tipo: SECTION, section_id: id }]);
			for (const parent of chain ?? []) {
				if (!alone.includes(parent.section_id)) alone.push(parent.section_id);
			}
		}
		const many = await derive(targets);
		expect((many.result ?? []).map((item) => item.section_id)).toEqual(alone);
		// 25 generations above 100, one statement each (+ the root's own)
		const one = await derive([100]);
		expect(one.report.count).toBeGreaterThan(20); // FLOOR
		// never more: a target inside another's chain only shortens the walk
		expect(many.report.count).toBeLessThanOrEqual(one.report.count);
	}, 30_000);
});
