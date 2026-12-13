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
 * RCD-45 residual (2026-11-28): the probes now also cover the hub registrants
 * that still built-then-set unguarded — section_map, section_id_component,
 * related_list, section_list (dataframe children), relation_list (both
 * separator caches) and dd_ontology's two single-slot TLD caches.
 *
 * RCD-45 residual r2 (2026-11-28): the census pattern saw only an untyped
 * `createOntologyCache(` — every `createOntologyCache<K, V>()` registrant was
 * invisible to it (16 files, 12 of them build-then-set unguarded). It now
 * matches the typed call; the probes add findSectionListChild and
 * getExternalLaw (observer propagation's law). createDataCache is NOT a hub
 * registrant (record-write channel, no ontology generation) — out of scope.
 *
 * Census — the hub registrants that take NONE of the guard names, pinned
 * exactly with a reason each (own equivalent guard, or nothing
 * ontology-derived): a new unguarded registrant, or an entry that adopted the
 * guard, is red. Below it the per-site sweep: in every other registrant a
 * factory cache is never written by a bare `.set(` (named exceptions only), and
 * a single-slot `let` cache is only assigned on a `mayMemoizeAt(` line — so a
 * file that names the guard once cannot leave a second cache racing.
 *
 * Scratch: tld `zzocg` (this file alone): zzocg1 section with a button_new
 * zzocg2, a relation_list zzocg3 (→ zzocg5), a section_map zzocg6 and a
 * component_section_id zzocg7; zzocg4 component_alias of zzocg5
 * (component_input_text, dataframe child zzocg8); zzocg9 a component_portal
 * declaring separators; zzocg10 a section_list child of zzocg1. Swept
 * before/after, zero residue asserted.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
	getActiveTlds,
	getPopulatedTlds,
	upsertDdOntologyNode,
} from '../../src/core/db/dd_ontology.ts';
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
import { getSectionIdComponentTipo } from '../../src/core/ontology/section_id_component.ts';
import { getSectionMap } from '../../src/core/ontology/section_map.ts';
import { findSectionListChild } from '../../src/core/relations/request_config/build.ts';
import {
	componentFieldsSeparator,
	componentSeparators,
} from '../../src/core/resolve/relation_list.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import { sectionButtonRows, sectionRelationListTipo } from '../../src/core/section/buttons.ts';
import { getDataframeChildTipos } from '../../src/core/section/list_definitions/section_list.ts';
import { getExternalLaw } from '../../src/core/section/record/external_laws/classify.ts';
import { sectionRelationListTipos } from '../../src/core/section/related_list.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { stripComments } from '../helpers/strip_comments.ts';

const TLD = 'zzocg';
const SECTION = 'zzocg1';
const BUTTON = 'zzocg2';
const RELATION_LIST = 'zzocg3';
const ALIAS = 'zzocg4';
const TARGET = 'zzocg5';
const SECTION_MAP = 'zzocg6';
const ID_COMPONENT = 'zzocg7';
const FRAME = 'zzocg8';
const PORTAL = 'zzocg9';
const SECTION_LIST = 'zzocg10';
const SECTION_MAP_PROPERTIES = { thesaurus: { term: TARGET } };
const PORTAL_PROPERTIES = {
	fields_separator: ' ~ ',
	source: { request_config: [{ api_engine: 'dedalo', show: { fields_separator: ' | ' } }] },
};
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
		relations: [{ tipo: TARGET }],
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
	await upsertDdOntologyNode({
		...base,
		tipo: SECTION_MAP,
		parent: SECTION,
		order_number: 5,
		model: 'section_map',
		properties: SECTION_MAP_PROPERTIES,
		term: termIn('zzocg section map'),
	});
	await upsertDdOntologyNode({
		...base,
		tipo: ID_COMPONENT,
		parent: SECTION,
		order_number: 6,
		model: 'component_section_id',
		term: termIn('zzocg id'),
	});
	await upsertDdOntologyNode({
		...base,
		tipo: FRAME,
		parent: TARGET,
		order_number: 1,
		model: 'component_dataframe',
		term: termIn('zzocg frame'),
	});
	await upsertDdOntologyNode({
		...base,
		tipo: PORTAL,
		parent: SECTION,
		order_number: 7,
		model: 'component_portal',
		properties: PORTAL_PROPERTIES,
		term: termIn('zzocg portal'),
	});
	await upsertDdOntologyNode({
		...base,
		tipo: SECTION_LIST,
		parent: SECTION,
		order_number: 8,
		model: 'section_list',
		term: termIn('zzocg list'),
	});
	await clearOntologyDerivedCaches();
}

const JSONB_COLUMNS = new Set(['properties', 'relations', 'term']);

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

/** The whole scratch tld gone behind the hub's back (generation untouched). */
async function rawDropTld(): Promise<void> {
	await sql.unsafe('DELETE FROM dd_ontology WHERE tld = $1', [TLD]);
	const generation = currentOntologyGeneration();
	clearOntologyCaches();
	expect(currentOntologyGeneration()).toBe(generation);
}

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
	{
		name: 'getSectionMap',
		read: () => getSectionMap(SECTION),
		change: () => rawSet(SECTION_MAP, 'properties', '{"thesaurus":{"term":"zzocg7"}}'),
		before: SECTION_MAP_PROPERTIES,
		after: { thesaurus: { term: ID_COMPONENT } },
	},
	{
		name: 'getSectionIdComponentTipo',
		read: () => getSectionIdComponentTipo(SECTION),
		change: () => rawSet(ID_COMPONENT, 'parent', null),
		before: ID_COMPONENT,
		after: null,
	},
	{
		name: 'sectionRelationListTipos',
		read: () => sectionRelationListTipos(SECTION),
		change: () => rawSet(RELATION_LIST, 'relations', '[]'),
		before: [TARGET],
		after: [],
	},
	{
		name: 'getDataframeChildTipos',
		read: () => getDataframeChildTipos(TARGET),
		change: () => rawSet(FRAME, 'parent', null),
		before: [FRAME],
		after: [],
	},
	{
		name: 'componentFieldsSeparator',
		read: () => componentFieldsSeparator(PORTAL),
		change: () => rawSet(PORTAL, 'properties', '{}'),
		before: ' | ',
		after: ', ',
	},
	{
		name: 'componentSeparators',
		read: () => componentSeparators(PORTAL, false),
		change: () => rawSet(PORTAL, 'properties', '{}'),
		before: { fields: ' ~ ', records: null },
		after: { fields: null, records: null },
	},
	{
		name: 'findSectionListChild',
		read: () => findSectionListChild(SECTION),
		change: () => rawSet(SECTION_LIST, 'parent', null),
		before: SECTION_LIST,
		after: null,
	},
	{
		name: 'getExternalLaw',
		read: async () => {
			const law = await getExternalLaw(TARGET);
			return law.kind === 'refused' ? law.reason : law.kind;
		},
		change: () => rawSet(TARGET, 'properties', '{"source":{}}'),
		before: 'source_not_object',
		after: 'component_to_search_missing',
	},
	{
		name: 'getActiveTlds',
		read: async () => (await getActiveTlds()).includes(TLD),
		change: rawDropTld,
		before: true,
		after: false,
	},
	{
		name: 'getPopulatedTlds',
		read: async () => (await getPopulatedTlds()).includes(TLD),
		change: rawDropTld,
		before: true,
		after: false,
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
	'src/core/geo/direct_tile_hosts_loader.ts':
		'own load tickets + coalesced re-read: every hub fire leads to a read that STARTS after it (post COMMIT), and an older result never overwrites a newer one',
	'src/core/labels/catalog.ts':
		'reads deploy-immutable label files, never dd_ontology: a raced build is still current',
	'src/core/ontology/cache_factory.ts': 'the factory itself: constructs caches, reads nothing',
	'src/core/ontology/model_section.ts': 'own pairingEpoch guard (same shape)',
	'src/core/section/record/observer_subscriptions.ts':
		'own seed-race build token (planted before the reads, wiped by every clear) + in-tx memo',
	'src/diffusion/plan/cache.ts': 'revision counter bump, not a build-then-set cache',
	// The factory maps moved into the bounded row memory (RCX-076, dc7c8e7210); its
	// writers live in src/external/cache.ts, which keeps the guard below.
	'src/external/row_memory.ts':
		'own guard, at its writers in external/cache.ts: coalesced stores a fetched row only when the binding identity is unchanged after the fetch; a failed refresh only re-stamps the entry it re-read (same storedAt)',
	'src/core/ontology/label_node_guard.ts': 'log-once dedup set synchronously, no build',
	'src/core/relations/request_config/search_display_paths.ts':
		'warn-once dedup set synchronously, no build',
	'src/core/section/record/stored_members.ts':
		'promise memo set before the first await: the hub clear (post COMMIT/ROLLBACK) evicts an in-flight build',
	'src/core/test_data/test_database_marker.ts':
		'caches the test-marker DDL row, nothing ontology-derived (factory used only to own the Map)',
};

/**
 * Bare `.set(` on a factory cache in a GUARDED registrant — each a write that
 * is not a build answer, or one already behind the guard. `file#cache`.
 */
const BARE_SET_EXCEPTIONS: Record<string, string> = {
	'src/core/relations/datalist.ts#datalistKeysBySection':
		'eviction index, written only inside the mayMemoizeDerivedAt-guarded store block',
	'src/core/ontology/resolver.ts#nodeCache':
		"cacheSet: resolver's own door, in-tx + generation checked before the set",
	'src/core/ontology/resolver.ts#unknownTipoCache':
		'cacheSet: the same door — a tipo with no node lands here, never in nodeCache (UNKNOWN_TIPO_MEMO_CAP)',
};

const ROOT = `${import.meta.dir}/../..`;
// The typed call `createOntologyCache<K, V>()` is the common spelling: `[<(]`.
// createDataCache is not a hub registrant (record-write channel).
const REGISTRANT = /registerOntologyCacheClearer\s*\(|createOntologyCache\s*[<(]/;
// The two-channel helpers (section_record/save_event.ts: ontology AND record
// data generations, RCX-271 class) are this guard too — they call mayMemoizeAt.
const GUARD =
	/currentOntologyGeneration|memoizeAtGeneration|memoizeOntologyRead|mayMemoizeAt|currentDerivedGenerations|memoizeDerivedReadAt|mayMemoizeDerivedAt/;

/**
 * Every hub registrant's CODE (comments stripped — the shared scanner): the census
 * reads what a file does, never what its prose says. A comment that merely NAMES a
 * guard (cache_factory.ts's header naming memoizeDerivedReadAt, 99acec3416) must
 * not count as the guard, nor a commented-out registration as a registrant.
 */
async function registrantTexts(): Promise<Map<string, string>> {
	const texts = new Map<string, string>();
	for await (const path of new Bun.Glob('{src,tools}/**/*.ts').scan({ cwd: ROOT })) {
		const code = stripComments(await Bun.file(`${ROOT}/${path}`).text());
		if (REGISTRANT.test(code)) texts.set(path, code);
	}
	return texts;
}

/** `file#cache` for every bare `<cache>.set(` on a factory-created cache. */
function bareFactorySets(path: string, text: string): string[] {
	const caches = [...text.matchAll(/const (\w+) = createOntologyCache\b/g)].map(
		(match) => match[1] as string,
	);
	return caches
		.filter((cache) => new RegExp(`\\b${cache}\\.set\\(`).test(text))
		.map((cache) => `${path}#${cache}`);
}

/** `file#slot` for every single-slot cache assignment not on a mayMemoizeAt( line. */
function unguardedSlotWrites(path: string, text: string): string[] {
	const slots = [...text.matchAll(/^let (\w+)Cache(?::[^=\n]+)? = null;$/gm)].map(
		(match) => `${match[1]}Cache`,
	);
	const lines = text.split('\n');
	return slots
		.filter((slot) =>
			lines.some(
				(line) =>
					new RegExp(`\\b${slot} = (?!null;)`).test(line) &&
					!line.includes('mayMemoizeAt(') &&
					!line.trimStart().startsWith('let '),
			),
		)
		.map((slot) => `${path}#${slot}`);
}

describe('RCD-45 census: unguarded hub registrants are pinned', () => {
	test('the set of registrants without the generation guard equals the pinned list', async () => {
		const texts = await registrantTexts();
		const unguarded = [...texts].filter(([, text]) => !GUARD.test(text)).map(([path]) => path);
		// floor: the scan sees the adopters too (not a vacuous empty walk)
		for (const adopter of [
			'src/core/ontology/resolver.ts',
			'src/core/ontology/labels.ts',
			'src/core/ontology/section_map.ts',
			'src/core/relations/children.ts',
			'src/core/db/dd_ontology.ts',
			// typed-call registrants (createOntologyCache<K, V>()): the census sees them
			'src/core/relations/request_config/build.ts',
			'src/core/search/conform.ts',
			'src/external/config.ts',
		]) {
			expect([...texts.keys()]).toContain(adopter);
			expect(unguarded).not.toContain(adopter);
		}
		expect(unguarded.sort()).toEqual(Object.keys(UNGUARDED_REGISTRANTS).sort());
	});

	test('a guarded registrant writes no factory cache by a bare .set( and no slot unguarded', async () => {
		const texts = await registrantTexts();
		const bare: string[] = [];
		const slots: string[] = [];
		let slotCaches = 0;
		for (const [path, text] of texts) {
			if (Object.hasOwn(UNGUARDED_REGISTRANTS, path)) continue;
			bare.push(...bareFactorySets(path, text));
			slots.push(...unguardedSlotWrites(path, text));
			slotCaches += [...text.matchAll(/^let \w+Cache(?::[^=\n]+)? = null;$/gm)].length;
		}
		// floor: the slot sweep sees the five slot caches (dd_ontology ×2,
		// diffusion_map ×2, search_related) — not a vacuous pattern
		expect(slotCaches).toBeGreaterThanOrEqual(5);
		expect(bare.sort()).toEqual(Object.keys(BARE_SET_EXCEPTIONS).sort());
		expect(slots).toEqual([]);
	});
});
