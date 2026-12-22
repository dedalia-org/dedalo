/**
 * RCD-45 — EVERY build-then-set resolver cache honours the ontology generation
 * guard: an answer whose read overlapped an ontology write (the hub cleared the
 * caches while it was in flight) is served but NEVER memoized. Before the fix
 * only getNode / getChildTipoModels carried the guard; the derived caches
 * (virtual→real, containing / ancestor section, census, related-by-model,
 * matrix table, descendant-by-model, component_filter) re-seeded a just-cleared
 * cache with the pre-write answer, which then held until the NEXT ontology
 * write — e.g. the write door's containment check judging on the old tree.
 *
 * Observation (outcome, not spelling): per accessor,
 *   race  — start the read, clear the hub while it is in flight, await it;
 *           then change the row it read with a RAW UPDATE (no hub fire). A
 *           re-read must see the NEW answer: nothing was memoized.
 *   control — same without the mid-flight clear: the re-read after the raw
 *           UPDATE serves the OLD answer (memoized) — proves the probe can see
 *           memoization at all (anti-vacuity).
 *
 * Scratch: tld `zzrcg` (this file alone): zzrcg1 virtual section → zzrcg2 real
 * section; zzrcg3 component_input_text under zzrcg2 relating zzrcg5
 * (component_av); zzrcg4 component_filter under zzrcg2; zzrcg6 a matrix_table
 * node no section relates until a probe links it. Swept before/after,
 * zero residue asserted.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import {
	findFirstDescendantTipoByModel,
	getAncestorSectionTipo,
	getComponentFilterTipo,
	getContainingSectionTipo,
	getMatrixTableFromTipo,
	getSectionRealTipo,
	listSectionNodes,
	relatedTipoByExactModel,
	relatedTipoByModel,
} from '../../src/core/ontology/resolver.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const TLD = 'zzrcg';
const VIRTUAL = 'zzrcg1';
const REAL = 'zzrcg2';
const INPUT = 'zzrcg3';
const FILTER = 'zzrcg4';
const AV = 'zzrcg5';
const TABLE = 'zzrcg6';
/** A real record table: another name is refused at the resolver (P2-11). */
const TABLE_NAME = 'matrix_test';

async function sweep(): Promise<void> {
	await sql.unsafe('DELETE FROM dd_ontology WHERE tld = $1', [TLD]);
	await clearOntologyDerivedCaches();
}

async function plant(): Promise<void> {
	const base = { tld: TLD, is_model: false, is_translatable: false };
	await upsertDdOntologyNode({
		...base,
		tipo: VIRTUAL,
		parent: null,
		model: 'section',
		relations: [{ tipo: REAL }],
		term: { 'lg-eng': 'zzrcg virtual' },
	});
	await upsertDdOntologyNode({
		...base,
		tipo: REAL,
		parent: null,
		model: 'section',
		term: { 'lg-eng': 'zzrcg real' },
	});
	await upsertDdOntologyNode({
		...base,
		tipo: INPUT,
		parent: REAL,
		order_number: 1,
		model: 'component_input_text',
		relations: [{ tipo: AV }],
		term: { 'lg-eng': 'zzrcg input' },
	});
	await upsertDdOntologyNode({
		...base,
		tipo: FILTER,
		parent: REAL,
		order_number: 2,
		model: 'component_filter',
		term: { 'lg-eng': 'zzrcg filter' },
	});
	await upsertDdOntologyNode({
		...base,
		tipo: AV,
		parent: null,
		model: 'component_av',
		term: { 'lg-eng': 'zzrcg av' },
	});
	await upsertDdOntologyNode({
		...base,
		tipo: TABLE,
		parent: null,
		model: 'matrix_table',
		term: { 'lg-eng': TABLE_NAME },
	});
	await clearOntologyDerivedCaches();
}

const JSONB_COLUMNS = new Set(['relations', 'term']);

/** A raw column change the hub never hears about (the probe's eye). */
async function rawSet(tipo: string, column: string, value: string): Promise<void> {
	// each change must be read by the probed accessor's FIRST select or by an
	// uncached one: a nested cache legitimately filled AFTER the mid-flight
	// clear would hide it and blame the wrong cache
	const bind = JSONB_COLUMNS.has(column) ? '$1::text::jsonb' : '$1';
	await sql.unsafe(`UPDATE dd_ontology SET ${column} = ${bind} WHERE tipo = $2`, [value, tipo]);
}

interface Probe {
	name: string;
	read: () => Promise<unknown>;
	/** The raw change applied after the first read (restored by re-planting). */
	change: () => Promise<void>;
	before: unknown;
	after: unknown;
}

const censusTermOf = async (): Promise<unknown> =>
	(await listSectionNodes()).find((entry) => entry.tipo === REAL)?.term?.['lg-eng'] ?? null;

const PROBES: Probe[] = [
	{
		name: 'getSectionRealTipo',
		read: () => getSectionRealTipo(VIRTUAL),
		change: () => rawSet(VIRTUAL, 'relations', '[]'),
		before: REAL,
		after: VIRTUAL,
	},
	{
		name: 'getAncestorSectionTipo',
		read: () => getAncestorSectionTipo(INPUT),
		change: () => rawSet(INPUT, 'parent', VIRTUAL),
		before: REAL,
		after: VIRTUAL,
	},
	{
		name: 'getContainingSectionTipo',
		read: () => getContainingSectionTipo(INPUT),
		change: () => rawSet(INPUT, 'parent', VIRTUAL),
		before: REAL,
		after: VIRTUAL,
	},
	{
		name: 'listSectionNodes',
		read: censusTermOf,
		change: () => rawSet(REAL, 'term', '{"lg-eng":"zzrcg renamed"}'),
		before: 'zzrcg real',
		after: 'zzrcg renamed',
	},
	{
		name: 'relatedTipoByModel',
		read: () => relatedTipoByModel(INPUT, 'component_av'),
		change: () => rawSet(INPUT, 'relations', '[]'),
		before: AV,
		after: null,
	},
	{
		name: 'relatedTipoByExactModel',
		read: () => relatedTipoByExactModel(INPUT, 'component_av'),
		change: () => rawSet(INPUT, 'relations', '[]'),
		before: AV,
		after: null,
	},
	{
		name: 'getMatrixTableFromTipo',
		read: () => getMatrixTableFromTipo(REAL),
		// read by relatedMatrixTable's own (uncached) SELECT: only the
		// matrix-table cache can hide it
		change: () => rawSet(REAL, 'relations', `[{"tipo":"${TABLE}"}]`),
		before: 'matrix',
		after: TABLE_NAME,
	},
	{
		name: 'findFirstDescendantTipoByModel',
		read: () =>
			findFirstDescendantTipoByModel(REAL, 'component_input_text', { virtualFallback: false }),
		change: () => rawSet(INPUT, 'parent', VIRTUAL),
		before: INPUT,
		after: null,
	},
	{
		name: 'getComponentFilterTipo',
		read: () => getComponentFilterTipo(REAL),
		change: () => rawSet(FILTER, 'parent', VIRTUAL),
		before: FILTER,
		after: null,
	},
];

beforeAll(async () => {
	await assertTestDatabase('resolver_generation_guard_native');
	await sweep();
});

beforeEach(async () => {
	await plant(); // re-plant: undoes the previous probe's raw change
});

afterAll(async () => {
	await sweep();
	const residue = (await sql.unsafe('SELECT count(*)::int AS n FROM dd_ontology WHERE tld = $1', [
		TLD,
	])) as { n: number }[];
	expect(residue[0]?.n).toBe(0);
});

describe('RCD-45 resolver caches: a read overlapping an ontology write is not memoized', () => {
	for (const probe of PROBES) {
		test(`${probe.name}: raced read served, not memoized`, async () => {
			const inflight = probe.read(); // the read's first SELECT is in flight…
			await clearOntologyDerivedCaches(); // …an ontology write clears the caches
			expect(await inflight).toEqual(probe.before);
			await probe.change();
			expect(await probe.read()).toEqual(probe.after);
		});

		test(`${probe.name}: control — an undisturbed read IS memoized`, async () => {
			expect(await probe.read()).toEqual(probe.before);
			await probe.change();
			expect(await probe.read()).toEqual(probe.before);
		});
	}
});
