/**
 * THE UNKNOWN-TIPO RULE of the ontology resolver (src/core/ontology/resolver.ts,
 * UNKNOWN_TIPO_MEMO_CAP — the C10 hand-over: a CSV import's ≤ 16,384 well-formed
 * but unknown header cells each left a resolver cache entry, so request input
 * grew a process-wide cache).
 *
 *   A  N = UNKNOWN_TIPO_MEMO_CAP unknown tipos through every resolver entry point
 *      request input reaches, then 4N more: every resolver cache holds the SAME
 *      number of entries after 4N as after N, exactly what the known warm-up left;
 *      the unknown memo (which churns) at most its cap at both points.
 *                                       (red before: node + derived caches grew)
 *   B  the answers are unchanged: an unknown tipo is null / false / itself, a
 *      `<x>0` tipo still routes to matrix_ontology, a KNOWN node still served
 *      from the cache the flood never pushed it out of.
 *   C  the memo IS read: a tipo remembered as unknown, then given a node by a raw
 *      write the hub never hears of, still answers null until the hub clears;
 *      after the clear, the node.                      (anti-vacuity of the memo)
 *
 * A and B read only; a known node is the suite's own `test3`. C writes one
 * scratch node (tld `zzqm`, swept after). Mutants: an unknown node memoized in
 * nodeCache, a derived answer memoized whatever its subject, the child-list guard
 * dropped, the memo unbounded → A red; the memo never read → C red.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { deleteTldNodes, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import {
	clearOntologyCaches,
	findFirstDescendantTipoByModel,
	getAncestorSectionTipo,
	getChildTipoModels,
	getComponentFilterTipo,
	getContainingSectionTipo,
	getMatrixTableFromTipo,
	getModelByTipo,
	getNode,
	getSectionRealTipo,
	getTranslatableByTipo,
	relatedTipoByExactModel,
	relatedTipoByModel,
	resolverCacheSizes,
	UNKNOWN_TIPO_MEMO_CAP,
	unknownTipoMemoKeyChars,
} from '../../src/core/ontology/resolver.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const KNOWN = 'test3';
const SCRATCH_TLD = 'zzqm';
const SCRATCH = 'zzqm1';
const HIDDEN = 'zzqm9'; // the scratch node's tipo while it is "absent" (same TLD: swept with it)

async function sweepScratch(): Promise<void> {
	await assertTestDatabase('resolver_unknown_tipo_bound scratch');
	await sql.unsafe('DELETE FROM dd_ontology WHERE tipo = $1', [HIDDEN]);
	await deleteTldNodes(SCRATCH_TLD);
	await clearOntologyDerivedCaches();
}
const N = UNKNOWN_TIPO_MEMO_CAP;
const BATCH = 32;

/** i → a letter string (0 → a, 25 → z, 26 → ba …): a tipo stem no install uses. */
function letters(i: number): string {
	let out = '';
	let n = i;
	do {
		out = String.fromCharCode(97 + (n % 26)) + out;
		n = Math.floor(n / 26);
	} while (n > 0);
	return out;
}

/** Two well-formed unknown tipos per index: a component-shaped one and an ontology-section-shaped `<x>0`. */
function unknownTipos(from: number, count: number): string[] {
	const out: string[] = [];
	for (let i = from; i < from + count; i++)
		out.push(`zzqu${letters(i)}${i + 1}`, `zzqv${letters(i)}0`);
	return out;
}

/** Every resolver entry point request input reaches with an arbitrary tipo. */
async function touch(tipo: string): Promise<void> {
	await getNode(tipo);
	await getModelByTipo(tipo);
	await getTranslatableByTipo(tipo);
	await getMatrixTableFromTipo(tipo);
	await getAncestorSectionTipo(tipo);
	await getContainingSectionTipo(tipo);
	await getSectionRealTipo(tipo);
	await getComponentFilterTipo(tipo);
	await relatedTipoByModel(tipo, 'section');
	await relatedTipoByExactModel(tipo, 'section');
	await findFirstDescendantTipoByModel(tipo, 'component_input_text');
	await getChildTipoModels(tipo);
}

async function flood(tipos: readonly string[]): Promise<void> {
	for (let at = 0; at < tipos.length; at += BATCH) {
		await Promise.all(tipos.slice(at, at + BATCH).map(touch));
	}
}

let warm: Record<string, number>;

beforeAll(async () => {
	clearOntologyCaches();
	expect(await getNode(KNOWN)).not.toBeNull();
	await touch(KNOWN);
	warm = resolverCacheSizes();
	expect(warm.node).toBeGreaterThan(0);
	expect(warm.unknownTipo).toBe(0);
}, 60_000);

describe('resolver: an unknown tipo never grows a cache (UNKNOWN_TIPO_MEMO_CAP)', () => {
	test('A: N vs 4N unknown tipos → every resolver cache the same size; derived caches as warmed', async () => {
		await flood(unknownTipos(0, N));
		const afterN = resolverCacheSizes();
		await flood(unknownTipos(N, 4 * N));
		const after4N = resolverCacheSizes();
		// every cache but the bounded memo: the SAME after 4N as after N, and as the known
		// warm-up left it (the memo churns — oldest tenth dropped — but never past its cap)
		expect({ ...after4N, unknownTipo: 0 }).toEqual({ ...afterN, unknownTipo: 0 });
		expect({ ...after4N, unknownTipo: 0 }).toEqual({ ...warm, unknownTipo: 0 });
		expect(afterN.unknownTipo).toBeLessThanOrEqual(UNKNOWN_TIPO_MEMO_CAP);
		expect(after4N.unknownTipo).toBeLessThanOrEqual(UNKNOWN_TIPO_MEMO_CAP);
		expect(after4N.unknownTipo).toBeGreaterThan(0); // the memo still serves a repeat
	}, 300_000);

	test('B: the answers are unchanged; the known node still served from its cache', async () => {
		const [component, ontologySection] = unknownTipos(5 * N + 1, 1) as [string, string];
		expect(await getNode(component)).toBeNull();
		expect(await getModelByTipo(component)).toBeNull();
		expect(await getTranslatableByTipo(component)).toBe(false);
		expect(await getMatrixTableFromTipo(component)).toBeNull();
		expect(await getSectionRealTipo(component)).toBe(component);
		expect(await getChildTipoModels(component)).toEqual([]);
		expect<unknown>(await getMatrixTableFromTipo(ontologySection)).toBe('matrix_ontology');
		const before = resolverCacheSizes();
		expect(await getModelByTipo(KNOWN)).toBe('section');
		expect(await getMatrixTableFromTipo(KNOWN)).not.toBeNull();
		expect(resolverCacheSizes().node).toBe(before.node); // a hit, not a re-read
	}, 60_000);

	test('C: the unknown memo is READ — a node the hub never heard of stays unknown until the clear', async () => {
		await sweepScratch();
		try {
			await upsertDdOntologyNode({
				tipo: SCRATCH,
				parent: null,
				model: 'component_input_text',
				tld: SCRATCH_TLD,
				term: { 'lg-eng': 'zzqm scratch' },
				is_model: false,
				is_translatable: false,
			});
			await clearOntologyDerivedCaches();
			// hide it with a raw write (no hub fire): the resolver remembers it as unknown
			await sql.unsafe('UPDATE dd_ontology SET tipo = $2 WHERE tipo = $1', [SCRATCH, HIDDEN]);
			expect(await getNode(SCRATCH)).toBeNull();
			// back, still unheard of: the memo answers, no re-read
			await sql.unsafe('UPDATE dd_ontology SET tipo = $2 WHERE tipo = $1', [HIDDEN, SCRATCH]);
			expect(await getNode(SCRATCH)).toBeNull();
			// the hub's clear (every ontology write fires it) forgets the memo
			clearOntologyCaches();
			expect((await getNode(SCRATCH))?.model).toBe('component_input_text');
		} finally {
			await sweepScratch();
		}
	}, 60_000);
});

/**
 * D — WEIGHT, NOT COUNT (RCZ-035): a megabyte "tipo" (SAFE_TIPO-shaped, as get_section_terms
 * admits it) through every entry point, and through the section map the term-readability
 * judge reaches, leaves the memo's retained KEY BYTES exactly where they were, every cache
 * the same size — and the answers stay those of an unknown tipo. A 64-char well-formed tipo
 * (the grammar's own bound) still lands in the memo: the bound is the grammar, not a guess.
 * (red before: one ~1 MB key per distinct long tipo — measured 945 MB RSS at 256 of them)
 */
describe('resolver: an over-long tipo is never retained (RCZ-035)', () => {
	test('D: 64 distinct 1 MiB tipos → memo key chars and every cache size unchanged; a 64-char tipo is still memoized', async () => {
		const { getSectionMap } = await import('../../src/core/ontology/section_map.ts');
		const { memoizeOntologyRead } = await import('../../src/core/ontology/cache_invalidation.ts');
		const sizes = resolverCacheSizes();
		const chars = unknownTipoMemoKeyChars();
		const body = '1'.repeat(1 << 20);
		for (let i = 0; i < 64; i++) {
			const huge = `zzrzw${letters(i)}${body}`;
			await touch(huge);
			expect(await getNode(huge)).toBeNull();
			expect(await getSectionRealTipo(huge)).toBe(huge);
			await getSectionMap(huge);
			// the hub's memo door asks the same probe (tipoExists): no memo for its subject
			const scratchMemo = new Map<string, number>();
			await memoizeOntologyRead(scratchMemo, huge, huge, async () => 0);
			expect(scratchMemo.size).toBe(0); // an answer about no node is served, never memoized
		}
		expect(unknownTipoMemoKeyChars()).toBe(chars);
		expect(resolverCacheSizes()).toEqual(sizes);
		// control: the grammar's own bound — a well-formed 64-char unknown tipo IS memoized
		const longest = `zzrzx${'9'.repeat(59)}`;
		expect(longest.length).toBe(64);
		expect(await getNode(longest)).toBeNull();
		expect(unknownTipoMemoKeyChars()).toBe(chars + 64);
	}, 120_000);
});

afterAll(async () => {
	await sweepScratch();
});
