/**
 * RCD-45 siblings — the ontology-derived caches OUTSIDE resolver.ts honour the
 * hub generation guard too: an answer whose read overlapped an ontology write
 * (the hub cleared the caches while it was in flight) is served but NEVER
 * memoized. Before the fix the section-button rows (the create grant
 * write_door authorizeRecordCreate reads), the relation_list tipo, the three
 * label caches and the two alias caches re-seeded a just-cleared cache with
 * the pre-write answer, which then held until the NEXT ontology write.
 *
 * Observation (outcome, not spelling), per accessor — same shape as
 * resolver_generation_guard_native:
 *   race    — start the read, clear the hub while it is in flight, await it;
 *             then change the row with a RAW UPDATE (no hub fire, generation
 *             untouched) and drop ONLY resolver.ts's own caches through its
 *             named clearer (no generation bump either) so the nested node
 *             caches cannot hide the change. A re-read must see the NEW
 *             answer: the cache under test memoized nothing.
 *   control — same without the mid-flight clear: the re-read serves the OLD
 *             answer (memoized) — proves the probe can see memoization at all.
 *
 * Scratch: tld `zzocg` (this file alone): zzocg1 section with a button_new
 * zzocg2 and a relation_list zzocg3; zzocg4 component_alias of zzocg5
 * (component_input_text). Swept before/after, zero residue asserted.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	getEffectivePropertiesByTipo,
	resolveAliasTargetTipo,
} from '../../src/core/ontology/alias.ts';
import {
	clearOntologyDerivedCaches,
	currentOntologyGeneration,
} from '../../src/core/ontology/cache_invalidation.ts';
import { getOntologyTermLabel, labelByTipo, termByTipo } from '../../src/core/ontology/labels.ts';
import { clearOntologyCaches } from '../../src/core/ontology/resolver.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import { sectionButtonRows, sectionRelationListTipo } from '../../src/core/section/buttons.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const TLD = 'zzocg';
const SECTION = 'zzocg1';
const BUTTON = 'zzocg2';
const RELATION_LIST = 'zzocg3';
const ALIAS = 'zzocg4';
const TARGET = 'zzocg5';
const TERM = 'zzocg term';
const RENAMED = 'zzocg renamed';
const LANGS = ['lg-eng', 'lg-spa', 'lg-cat', 'lg-fra', 'lg-deu', 'lg-ita'];

const termIn = (value: string): Record<string, string> =>
	Object.fromEntries(LANGS.map((lang) => [lang, value]));

async function sweep(): Promise<void> {
	await sql.unsafe('DELETE FROM dd_ontology WHERE tld = $1', [TLD]);
	await clearOntologyDerivedCaches();
}

async function plant(): Promise<void> {
	const base = { tld: TLD, is_model: false, is_translatable: false };
	await upsertDdOntologyNode({
		...base,
		tipo: SECTION,
		parent: null,
		model: 'section',
		term: termIn('zzocg section'),
	});
	await upsertDdOntologyNode({
		...base,
		tipo: BUTTON,
		parent: SECTION,
		order_number: 1,
		model: 'button_new',
		term: termIn('zzocg new'),
	});
	await upsertDdOntologyNode({
		...base,
		tipo: RELATION_LIST,
		parent: SECTION,
		order_number: 2,
		model: 'relation_list',
		term: termIn('zzocg relation list'),
	});
	await upsertDdOntologyNode({
		...base,
		tipo: TARGET,
		parent: SECTION,
		order_number: 3,
		model: 'component_input_text',
		properties: { probe: 1 },
		term: termIn(TERM),
	});
	await upsertDdOntologyNode({
		...base,
		tipo: ALIAS,
		parent: SECTION,
		order_number: 4,
		model: 'component_alias',
		properties: { alias_of: TARGET, own: 'kept' },
		term: termIn('zzocg alias'),
	});
	await clearOntologyDerivedCaches();
}

const JSONB_COLUMNS = new Set(['properties', 'term']);

/**
 * A raw column change the hub never hears about, then resolver.ts's own caches
 * dropped by their named clearer: neither moves the generation, so only the
 * cache under test can still hold the old answer.
 */
async function rawSet(tipo: string, column: string, value: string | null): Promise<void> {
	const bind = JSONB_COLUMNS.has(column) ? '$1::text::jsonb' : '$1';
	await sql.unsafe(`UPDATE dd_ontology SET ${column} = ${bind} WHERE tipo = $2`, [value, tipo]);
	const generation = currentOntologyGeneration();
	clearOntologyCaches();
	expect(currentOntologyGeneration()).toBe(generation);
}

interface Probe {
	name: string;
	read: () => Promise<unknown>;
	change: () => Promise<void>;
	before: unknown;
	after: unknown;
}

const renameTarget = () => rawSet(TARGET, 'term', JSON.stringify(termIn(RENAMED)));

const PROBES: Probe[] = [
	{
		name: 'sectionButtonRows',
		read: () => sectionButtonRows(SECTION),
		change: () => rawSet(BUTTON, 'parent', null),
		before: [{ tipo: BUTTON, model: 'button_new' }],
		after: [],
	},
	{
		name: 'sectionRelationListTipo',
		read: () => sectionRelationListTipo(SECTION),
		change: () => rawSet(RELATION_LIST, 'parent', null),
		before: RELATION_LIST,
		after: null,
	},
	{
		name: 'labelByTipo',
		read: () => labelByTipo(TARGET, 'lg-eng'),
		change: renameTarget,
		before: TERM,
		after: RENAMED,
	},
	{
		name: 'termByTipo',
		read: () => termByTipo(TARGET, 'lg-eng'),
		change: renameTarget,
		before: TERM,
		after: RENAMED,
	},
	{
		name: 'getOntologyTermLabel',
		read: () =>
			runWithRequestLangs({ applicationLang: 'lg-eng', dataLang: 'lg-eng' }, () =>
				getOntologyTermLabel(TARGET),
			),
		change: renameTarget,
		before: TERM,
		after: RENAMED,
	},
	{
		name: 'resolveAliasTargetTipo',
		read: () => resolveAliasTargetTipo(ALIAS),
		change: () => rawSet(ALIAS, 'model', 'component_input_text'),
		before: TARGET,
		after: null,
	},
	{
		name: 'getEffectivePropertiesByTipo',
		read: () => getEffectivePropertiesByTipo(ALIAS),
		change: () => rawSet(TARGET, 'properties', '{"probe":2}'),
		before: { probe: 1, own: 'kept' },
		after: { probe: 2, own: 'kept' },
	},
];

beforeAll(async () => {
	await assertTestDatabase('ontology_derived_cache_generation_guard_native');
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

describe('RCD-45 derived caches: a read overlapping an ontology write is not memoized', () => {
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
