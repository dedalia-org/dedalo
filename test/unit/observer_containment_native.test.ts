/**
 * RCZ-082 (RC deep audit, carried RCY-142) — one throwing recompute must not
 * cancel the rest of a save's observers.
 *
 * THE DEFECT. propagateToObservers wrapped its WHOLE subscription loop in one
 * try: the first recompute that threw (a 40P01, a pool error, a closure over
 * the wall) skipped every remaining target of its edge and every later edge of
 * the save. Those mirrors stayed stale and searchable. Now each edge and each
 * target is contained (observers.ts `isolated`), and the failure is noted on the
 * guard so the obligation's dd1604 row records it and stays replayable.
 *
 * THE SITUATION. Two law-(c) mirrors (M1, M2 — two edges) observe one portal O
 * through the observable resolver. The observed change names two targets: a
 * record that sorts FIRST and whose recompute throws (a corrupt stored mirror
 * bag), and a real record whose mirror must
 * list its referencer. Before the fix, nothing after the first throw ran: both
 * mirrors stayed empty.
 *
 * Environment: suite DB. Scratch band test9998x / ids 99998xxxx.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { getCounters } from '../../src/core/api/counter_store.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { MAX_CASCADE_DEPTH } from '../../src/core/section/record/observer_limits.ts';
import {
	type CascadeGuard,
	propagateToObservers,
} from '../../src/core/section/record/observers.ts';

const SRC_SECTION = 'test999810';
const TERM_SECTION = 'test999811';
const SCRATCH_TABLE = 'matrix_test';
const OBSERVED = 'test99981'; // the saved portal (into TERM_SECTION)
const MIRROR_ONE = 'test99982';
const MIRROR_TWO = 'test99983';

const SAVER = 999980001; // SRC record whose OBSERVED points at TERM_GOOD
const TERM_GOOD = 999980101;
/**
 * Sorts BEFORE TERM_GOOD; both its mirror slots hold a CORRUPT bag (a jsonb
 * number, not an array), so its recompute throws in the merge.
 */
const THROWER_ID = 999980100;

const mirrorNode = (tipo: string) => ({
	tipo,
	model: 'component_portal',
	parent: TERM_SECTION,
	properties: {
		observe: [
			{
				component_tipo: OBSERVED,
				server: {
					config: { use_self_section: false, use_observable_dato: true },
					perform: { function: 'set_dato_external', params: { references_limit: 0 } },
				},
			},
		],
		source: { section_to_search: [SRC_SECTION], component_to_search: [OBSERVED] },
	},
});

const SCRATCH_NODES = [
	{ tipo: OBSERVED, model: 'component_portal', parent: SRC_SECTION, properties: {} },
	mirrorNode(MIRROR_ONE),
	mirrorNode(MIRROR_TWO),
];

async function sweepScratch(): Promise<void> {
	await sql.unsafe(`DELETE FROM dd_ontology WHERE tipo = ANY($1::text[]) AND tld = 'test'`, [
		[SRC_SECTION, TERM_SECTION, OBSERVED, MIRROR_ONE, MIRROR_TWO],
	]);
	await sql.unsafe(
		`DELETE FROM ${SCRATCH_TABLE} WHERE section_tipo = ANY($1::text[]) AND section_id BETWEEN 999980000 AND 999980999`,
		[[SRC_SECTION, TERM_SECTION]],
	);
	await sql.unsafe(`DELETE FROM matrix_time_machine WHERE tipo = ANY($1::text[])`, [
		[MIRROR_ONE, MIRROR_TWO],
	]);
}

async function clearResolverCaches(): Promise<void> {
	const { clearOntologyDerivedCaches } = await import(
		'../../src/core/ontology/cache_invalidation.ts'
	);
	await clearOntologyDerivedCaches();
}

async function mirrorRefs(mirror: string): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT relation->$1 AS bag FROM ${SCRATCH_TABLE} WHERE section_tipo = $2 AND section_id = $3`,
		[mirror, TERM_SECTION, TERM_GOOD],
	)) as { bag: { section_id?: unknown }[] | null }[];
	return (rows[0]?.bag ?? []).map((entry) => Number(entry.section_id));
}

const locator = (sectionId: number | string) => ({
	type: 'dd151',
	section_tipo: TERM_SECTION,
	section_id: sectionId,
	from_component_tipo: OBSERVED,
});

beforeAll(async () => {
	await sweepScratch();
	for (const sectionTipo of [SRC_SECTION, TERM_SECTION]) {
		await sql.unsafe(
			`INSERT INTO dd_ontology (id, tipo, parent, model, tld, relations, term)
			 VALUES ((SELECT COALESCE(MAX(id), 0) + 1400 FROM dd_ontology), $1, 'test1', 'section', 'test', $2::text::jsonb, $3::text::jsonb)`,
			[
				sectionTipo,
				JSON.stringify([{ tipo: 'test24' }]),
				JSON.stringify({ 'lg-eng': `observer containment scratch ${sectionTipo}` }),
			],
		);
	}
	for (const node of SCRATCH_NODES) {
		await sql.unsafe(
			`INSERT INTO dd_ontology (id, tipo, parent, model, tld, properties)
			 VALUES ((SELECT COALESCE(MAX(id), 0) + 1400 FROM dd_ontology), $1, $2, $3, 'test', $4::text::jsonb)`,
			[node.tipo, node.parent, node.model, JSON.stringify(node.properties)],
		);
	}
	await clearResolverCaches();
	const { getMatrixTableFromTipo } = await import('../../src/core/ontology/resolver.ts');
	expect<unknown>(await getMatrixTableFromTipo(TERM_SECTION)).toBe(SCRATCH_TABLE);
	await sql.unsafe(
		`INSERT INTO ${SCRATCH_TABLE} (section_id, section_tipo, relation) VALUES ($1, '${TERM_SECTION}', '{}'::jsonb)`,
		[TERM_GOOD],
	);
	await sql.unsafe(
		`INSERT INTO ${SCRATCH_TABLE} (section_id, section_tipo, relation) VALUES ($1, '${TERM_SECTION}', $2::text::jsonb)`,
		[THROWER_ID, JSON.stringify({ [MIRROR_ONE]: 5, [MIRROR_TWO]: 5 })],
	);
	// The referencer the mirrors must list (raw insert: the relation index trigger indexes it).
	await sql.unsafe(
		`INSERT INTO ${SCRATCH_TABLE} (section_id, section_tipo, relation) VALUES ($1, '${SRC_SECTION}', $2::text::jsonb)`,
		[SAVER, JSON.stringify({ [OBSERVED]: [{ id: 1, ...locator(TERM_GOOD) }] })],
	);
});

afterAll(async () => {
	await sweepScratch();
	await clearResolverCaches();
});

describe('RCZ-082: a throwing recompute is contained to its own target', () => {
	test('the first target throws; the edge’s other target AND the second edge still recompute, and the failure is noted', async () => {
		const failedBefore = getCounters().observers_propagation_failed ?? 0;
		const failures: string[] = [];
		const guard: CascadeGuard = {
			depth: 0,
			maxDepth: MAX_CASCADE_DEPTH,
			visited: new Set(),
			recomputed: new Set(),
			resaved: new Set(),
			chain: [`${OBSERVED}@${SRC_SECTION}/${SAVER}`],
			failures,
		};
		await propagateToObservers(
			OBSERVED,
			SRC_SECTION,
			SAVER,
			{ saved: [locator(THROWER_ID), locator(TERM_GOOD)], removed: [], origin: 'keys' },
			-1,
			new Date(),
			guard,
		);
		// Both edges reached the readable target after the thrower.
		expect(await mirrorRefs(MIRROR_ONE)).toEqual([SAVER]);
		expect(await mirrorRefs(MIRROR_TWO)).toEqual([SAVER]);
		// One failure per edge, each counted and noted (the dd1604 row records it).
		expect(failures).toHaveLength(2);
		expect(failures.every((sentence) => sentence.includes(String(THROWER_ID)))).toBe(true);
		expect((getCounters().observers_propagation_failed ?? 0) - failedBefore).toBe(2);
	}, 30000);
});
