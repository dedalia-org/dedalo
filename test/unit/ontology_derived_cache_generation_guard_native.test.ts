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
 *   in-tx   — the read runs inside withTransaction (S1-14: it may see
 *             uncommitted rows): served, never memoized — the re-read after
 *             the raw change sees the NEW answer.
 *
 * Census — the hub registrants that do NOT take the guard yet, pinned exactly
 * (a new unguarded registrant, or an entry that adopted it, is red) so the
 * cache_invalidation.ts header cannot claim more than is true.
 *
 * Scratch: tld `zzocg` (this file alone): zzocg1 section with a button_new
 * zzocg2 and a relation_list zzocg3; zzocg4 component_alias of zzocg5
 * (component_input_text). Swept before/after, zero residue asserted.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { isInTransaction, sql, withTransaction } from '../../src/core/db/postgres.ts';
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

		test(`${probe.name}: read inside an open transaction is not memoized (S1-14)`, async () => {
			const inTx = await withTransaction(async () => {
				expect(isInTransaction()).toBe(true);
				return probe.read();
			});
			expect(inTx).toEqual(probe.before);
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

/**
 * Hub registrants (registerOntologyCacheClearer / createOntologyCache) that
 * reference none of the generation-guard names. Exact: adopt the guard → drop
 * the entry; a new unguarded registrant → guard it or list it with a reason.
 */
const UNGUARDED_REGISTRANTS: Record<string, string> = {
	'src/core/api/handlers/menu.ts': 'RCD-45 residue, unaudited',
	'src/core/area/tree.ts': 'RCD-45 residue, unaudited',
	'src/core/db/dd_ontology.ts': 'RCD-45 residue, unaudited',
	'src/core/diffusion_bridge/diffusion_map.ts': 'RCD-45 residue, unaudited',
	'src/core/identify/profile_source.ts': 'RCD-45 residue, unaudited',
	'src/core/labels/catalog.ts': 'RCD-45 residue, unaudited',
	'src/core/ontology/cache_factory.ts': 'the factory itself: constructs caches, reads nothing',
	'src/core/ontology/model_section.ts': 'own pairingEpoch guard (same shape)',
	'src/core/ontology/section_id_component.ts': 'RCD-45 residue: await then cache.set',
	'src/core/ontology/section_map.ts': 'RCD-45 residue: sectionMapCache.set',
	'src/core/relations/children.ts': 'RCD-45 residue: await then sectionComponentCache.set',
	'src/core/relations/config_children.ts': 'RCD-45 residue, unaudited',
	'src/core/relations/datalist.ts': 'RCD-45 residue, unaudited',
	'src/core/relations/filter_projects.ts': 'RCD-45 residue, unaudited',
	'src/core/relations/request_config/explicit.ts': 'RCD-45 residue, unaudited',
	'src/core/resolve/dd_info.ts': 'RCD-45 residue, unaudited',
	'src/core/resolve/relation_list.ts': 'RCD-45 residue, unaudited',
	'src/core/resolve/security_access_datalist.ts':
		'RCD-45 residue: childrenOfCache in-tx skip only, no generation (permissions datalist)',
	'src/core/search/search_related.ts': 'RCD-45 residue, unaudited',
	'src/core/section/list_definitions/section_list.ts': 'RCD-45 residue, unaudited',
	'src/core/section/record/observer_subscriptions.ts': 'RCD-45 residue, unaudited',
	'src/core/section/record/record_defaults.ts': 'RCD-45 residue, unaudited',
	'src/core/section/related_list.ts': 'RCD-45 residue, unaudited',
	'src/core/ts_object/term_resolver.ts': 'RCD-45 residue, unaudited',
	'src/diffusion/plan/cache.ts': 'revision counter bump, not a build-then-set cache',
};

describe('RCD-45 census: unguarded hub registrants are pinned', () => {
	test('the set of registrants without the generation guard equals the pinned list', async () => {
		const registrant = /registerOntologyCacheClearer\(|createOntologyCache\(/;
		const guard = /currentOntologyGeneration|memoizeAtGeneration|memoizeOntologyRead/;
		const root = `${import.meta.dir}/../..`;
		const registrants: string[] = [];
		const unguarded: string[] = [];
		for await (const path of new Bun.Glob('{src,tools}/**/*.ts').scan({ cwd: root })) {
			const text = await Bun.file(`${root}/${path}`).text();
			if (!registrant.test(text)) continue;
			registrants.push(path);
			if (!guard.test(text)) unguarded.push(path);
		}
		// floor: the scan sees the adopters too (not a vacuous empty walk)
		for (const adopter of [
			'src/core/ontology/resolver.ts',
			'src/core/ontology/labels.ts',
			'src/core/ontology/alias.ts',
			'src/core/section/buttons.ts',
		]) {
			expect(registrants).toContain(adopter);
			expect(unguarded).not.toContain(adopter);
		}
		expect(unguarded.sort()).toEqual(Object.keys(UNGUARDED_REGISTRANTS).sort());
	});
});
