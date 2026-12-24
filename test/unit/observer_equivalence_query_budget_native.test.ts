/**
 * RCZ-012 (RC deep audit, carried RCY-026) — a save of a law-(c)
 * `data_from_field` peer is LINEAR in its equivalence class.
 *
 * THE DEFECT. The observer expansion walked the whole dd621 class once PER
 * SAVED LOCATOR, and every recomputed member walked it AGAIN for its seed
 * (collectExternalSeed) under its row lock: a save naming N members of one
 * class issued ~4·N² statements inside the saving request. The per-class memo
 * built for the read side (RCY-031) is now the observer path's too: one walk
 * per class for the expansion, the same class as every member's seed, and one
 * re-walk at the end as the convergence check.
 *
 * THE GATE MEASURES STATEMENTS, not spellings: the same star-shaped class is
 * built at N and at 4N members, the hub's save names every leaf, and the
 * statement count of the 4N save must stay within a linear factor of the N
 * save (quadratic growth is ×16). Each save also proves the memo-fed seed is
 * RIGHT: every member's mirror lists the one referencer of the class.
 *
 * Environment: suite DB. Scratch band test9997x / ids 99999 7xxxx (free band:
 * observer_equivalence test9994x, observer_reconcile_sweep test9995x).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { getCounters } from '../../src/core/api/counter_store.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { runWithQueryTap } from '../../src/core/db/query_tap.ts';
import { equivalenceClassOf, type RelatedClassMemo } from '../../src/core/relations/related.ts';
import { equivalenceClassesMoved } from '../../src/core/section/record/external_laws/inverse_search.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';

const TERM_SECTION = 'test999700';
const REF_SECTION = 'test999701';
const SCRATCH_TABLE = 'matrix_test';
const EQ_PEER = 'test99972'; // dd621 equivalents (numisdata36 shape)
const EQ_MIRROR = 'test99973'; // law (c) mirror (numisdata77 shape)
const EQ_REF = 'test99974'; // the referencing component (numisdata161 shape)

const SMALL = 6;
const LARGE = SMALL * 4;
/** Two disjoint stars: ids hub, hub+1 … hub+size-1. */
const SMALL_HUB = 999970000;
const LARGE_HUB = 999971000;
/** A third star saved first and not measured: it pays the caches' warm-up. */
const WARM_HUB = 999970500;
const WARM_REF = 999972002;
/** One referencer per star, pointing at its LAST leaf (reached only through the class). */
const SMALL_REF = 999972000;
const LARGE_REF = 999972001;

const SCRATCH_NODES: { tipo: string; model: string; properties: Record<string, unknown> }[] = [
	{
		tipo: EQ_PEER,
		model: 'component_relation_related',
		properties: {
			config_relation: { relation_type_rel: 'dd621' },
			observers: [{ section_tipo: TERM_SECTION, component_tipo: EQ_MIRROR }],
		},
	},
	{
		tipo: EQ_MIRROR,
		model: 'component_portal',
		properties: {
			observe: [
				{
					component_tipo: EQ_PEER,
					server: {
						config: { use_self_section: true, use_observable_dato: true },
						perform: {
							function: 'set_dato_external',
							params: { save: true, changed: false, current_dato: false, references_limit: 0 },
						},
					},
				},
			],
			source: {
				data_from_field: [EQ_PEER],
				section_to_search: [REF_SECTION],
				component_to_search: [EQ_REF],
			},
		},
	},
	{ tipo: EQ_REF, model: 'component_autocomplete', properties: {} },
];

const idsOf = (hub: number, size: number): number[] =>
	Array.from({ length: size }, (_, index) => hub + index);

const leafLocators = (hub: number, size: number) =>
	idsOf(hub, size)
		.slice(1)
		.map((id, index) => ({
			id: index + 1,
			type: 'dd47',
			type_rel: 'dd621',
			section_id: String(id),
			section_tipo: TERM_SECTION,
			from_component_tipo: EQ_PEER,
		}));

async function sweepScratch(): Promise<void> {
	await sql.unsafe(`DELETE FROM dd_ontology WHERE tipo LIKE 'test9997%' AND tld = 'test'`);
	await sql.unsafe(
		`DELETE FROM ${SCRATCH_TABLE} WHERE section_tipo = ANY($1::text[]) AND section_id BETWEEN 999970000 AND 999972999`,
		[[TERM_SECTION, REF_SECTION]],
	);
	await sql.unsafe(`DELETE FROM matrix_time_machine WHERE tipo LIKE 'test9997%'`, []);
	await sql.unsafe(
		`DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id BETWEEN 999970000 AND 999972999`,
		[TERM_SECTION],
	);
}

async function clearResolverCaches(): Promise<void> {
	const { clearOntologyDerivedCaches } = await import(
		'../../src/core/ontology/cache_invalidation.ts'
	);
	await clearOntologyDerivedCaches();
}

async function mirrorRefs(termId: number): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT relation->$1 AS bag FROM ${SCRATCH_TABLE} WHERE section_tipo = $2 AND section_id = $3`,
		[EQ_MIRROR, TERM_SECTION, termId],
	)) as { bag: { section_id?: unknown }[] | null }[];
	return (rows[0]?.bag ?? []).map((entry) => Number(entry.section_id));
}

async function setHubBag(hub: number, bag: unknown[]): Promise<void> {
	await sql.unsafe(
		`UPDATE ${SCRATCH_TABLE} SET relation = jsonb_set(COALESCE(relation, '{}'::jsonb), $1::text[], $2::text::jsonb)
		 WHERE section_tipo = '${TERM_SECTION}' AND section_id = $3`,
		[`{${EQ_PEER}}`, JSON.stringify(bag), hub],
	);
}

/** The hub's save naming every leaf, under the query tap; returns the statement count. */
async function saveStar(hub: number, size: number): Promise<number> {
	const { result, report } = await runWithQueryTap(`rcz012 star ${size}`, () =>
		saveComponentData({
			componentTipo: EQ_PEER,
			sectionTipo: TERM_SECTION,
			sectionId: hub,
			lang: 'lg-nolan',
			changedData: [{ action: 'set_data', key: 0, value: leafLocators(hub, size) }],
			userId: -1,
		}),
	);
	expect(result.ok).toBe(true);
	return report.count;
}

beforeAll(async () => {
	await sweepScratch();
	for (const sectionTipo of [TERM_SECTION, REF_SECTION]) {
		await sql.unsafe(
			`INSERT INTO dd_ontology (id, tipo, parent, model, tld, relations, term)
			 VALUES ((SELECT COALESCE(MAX(id), 0) + 1400 FROM dd_ontology), $1, 'test1', 'section', 'test', $2::text::jsonb, $3::text::jsonb)`,
			[
				sectionTipo,
				JSON.stringify([{ tipo: 'test24' }]),
				JSON.stringify({ 'lg-eng': `observer query budget scratch ${sectionTipo}` }),
			],
		);
	}
	for (const node of SCRATCH_NODES) {
		const parent = node.tipo === EQ_REF ? REF_SECTION : TERM_SECTION;
		await sql.unsafe(
			`INSERT INTO dd_ontology (id, tipo, parent, model, tld, properties)
			 VALUES ((SELECT COALESCE(MAX(id), 0) + 1400 FROM dd_ontology), $1, $2, $3, 'test', $4::text::jsonb)`,
			[node.tipo, parent, node.model, JSON.stringify(node.properties)],
		);
	}
	await clearResolverCaches();
	const { getMatrixTableFromTipo } = await import('../../src/core/ontology/resolver.ts');
	expect<unknown>(await getMatrixTableFromTipo(TERM_SECTION)).toBe(SCRATCH_TABLE);
	expect<unknown>(await getMatrixTableFromTipo(REF_SECTION)).toBe(SCRATCH_TABLE);
	for (const [hub, size, refId] of [
		[WARM_HUB, SMALL, WARM_REF],
		[SMALL_HUB, SMALL, SMALL_REF],
		[LARGE_HUB, LARGE, LARGE_REF],
	] as const) {
		for (const termId of idsOf(hub, size)) {
			await sql.unsafe(
				`INSERT INTO ${SCRATCH_TABLE} (section_id, section_tipo, relation) VALUES ($1, '${TERM_SECTION}', '{}'::jsonb)`,
				[termId],
			);
		}
		await sql.unsafe(
			`INSERT INTO ${SCRATCH_TABLE} (section_id, section_tipo, relation) VALUES ($1, '${REF_SECTION}', $2::text::jsonb)`,
			[
				refId,
				JSON.stringify({
					[EQ_REF]: [
						{
							id: 1,
							type: 'dd151',
							section_id: String(hub + size - 1),
							section_tipo: TERM_SECTION,
							from_component_tipo: EQ_REF,
						},
					],
				}),
			],
		);
	}
});

afterAll(async () => {
	await sweepScratch();
	await clearResolverCaches();
});

describe('RCZ-012: a class save is linear in the class', () => {
	test('statements grow LINEARLY from N to 4N members, and every member mirrors the class', async () => {
		await saveStar(WARM_HUB, SMALL);
		const small = await saveStar(SMALL_HUB, SMALL);
		const large = await saveStar(LARGE_HUB, LARGE);
		// Correct first: the memo-fed seed of EVERY member names the class's one
		// referencer (it points at the last leaf only — the hub and the other
		// leaves reach it through the class).
		for (const termId of idsOf(SMALL_HUB, SMALL))
			expect(await mirrorRefs(termId)).toEqual([SMALL_REF]);
		for (const termId of idsOf(LARGE_HUB, LARGE))
			expect(await mirrorRefs(termId)).toEqual([LARGE_REF]);
		// Linear: ×4 members ⇒ at most ×6 statements (the constant overhead keeps
		// a linear save below ×4; one walk per member was ×16).
		expect(small).toBeGreaterThan(0);
		expect(
			large,
			`statements N=${SMALL}: ${small}, 4N=${LARGE}: ${large} (×${(large / small).toFixed(1)})`,
		).toBeLessThanOrEqual(small * 6);
	}, 60000);

	test('a class that did not move reports no re-walk', async () => {
		const movedBefore = getCounters().observers_equivalence_class_moved ?? 0;
		await setHubBag(SMALL_HUB, []);
		await saveStar(SMALL_HUB, SMALL);
		expect((getCounters().observers_equivalence_class_moved ?? 0) - movedBefore).toBe(0);
	}, 60000);
});

/** Wait until `ready` answers true. */
async function until(ready: () => Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + 20_000;
	while (!(await ready())) {
		if (Date.now() > deadline) throw new Error(`observer budget gate: ${what} never happened`);
		await Bun.sleep(20);
	}
}

describe('RDA-1743: a class that moves DURING the save is recomputed again', () => {
	test('a member leaves the class while the loop runs: every stored mirror tells the NEW class', async () => {
		const members = idsOf(WARM_HUB, SMALL);
		const lastLeaf = WARM_HUB + SMALL - 1; // the one the class's referencer points at
		await setHubBag(WARM_HUB, []);
		await sql.unsafe(
			`UPDATE ${SCRATCH_TABLE} SET relation = relation - $1
			  WHERE section_tipo = '${TERM_SECTION}' AND section_id BETWEEN $2 AND $3`,
			[EQ_MIRROR, WARM_HUB, lastLeaf],
		);
		const movedBefore = getCounters().observers_equivalence_class_moved ?? 0;
		const held = Promise.withResolvers<void>();
		const edit = Promise.withResolvers<void>();
		// Another session holds the LAST target's row (targets run in id order) …
		const other = withTransaction(async () => {
			await sql.unsafe(
				`SELECT 1 FROM ${SCRATCH_TABLE} WHERE section_tipo = $1 AND section_id = $2 FOR NO KEY UPDATE`,
				[TERM_SECTION, lastLeaf],
			);
			held.resolve();
			await edit.promise;
			// … and commits a class without that leaf before the save's loop gets to it.
			await setHubBag(WARM_HUB, leafLocators(WARM_HUB, SMALL - 1));
		});
		await held.promise;
		const save = saveStar(WARM_HUB, SMALL);
		try {
			await until(
				async () => (await mirrorRefs(lastLeaf - 1)).length === 1,
				'the save writing the mirrors of the class it walked',
			);
			expect(await mirrorRefs(WARM_HUB), 'FLOOR: written from the OLD class').toEqual([WARM_REF]);
		} finally {
			edit.resolve();
			await other;
			await save;
		}
		expect((getCounters().observers_equivalence_class_moved ?? 0) - movedBefore).toBe(1);
		const stored = await Promise.all(members.map(mirrorRefs));
		expect(stored).toEqual(members.map((id) => (id === lastLeaf ? [WARM_REF] : [])));
	}, 60000);
});

describe('RCZ-012: the memo convergence check', () => {
	test('a class edited after its walk answers MOVED; an untouched one does not', async () => {
		await setHubBag(SMALL_HUB, leafLocators(SMALL_HUB, SMALL));
		const root = {
			section_tipo: TERM_SECTION,
			section_id: SMALL_HUB,
			from_component_tipo: EQ_PEER,
		};
		const classes: RelatedClassMemo = new Map();
		const walked = await equivalenceClassOf(EQ_PEER, root, 'lg-nolan', classes);
		expect(walked.keys.size).toBe(SMALL);
		// Remembered under EVERY member: a leaf's lookup is the same class, no walk.
		const leaf = { ...root, section_id: SMALL_HUB + 1 };
		expect(await equivalenceClassOf(EQ_PEER, leaf, 'lg-nolan', classes)).toBe(walked);
		expect(await equivalenceClassesMoved(classes)).toBe(false);
		// The class SPLITS behind the memo's back (the last leaf leaves).
		await setHubBag(SMALL_HUB, leafLocators(SMALL_HUB, SMALL - 1));
		expect(await equivalenceClassesMoved(classes)).toBe(true);
	}, 30000);
});
