/**
 * S1-10 gate: the diffusion_map caches (section map + delete targets) are
 * registered with the ontology cache-invalidation hub — the exact function
 * every dd_ontology write path fires.
 *
 * BUILDS ITS SITUATION (RCD-28, 2026-11-28). The gate used to read the
 * AMBIENT domain and, when it published nothing (the suite DB, any fresh
 * install), took an early return: the targets leg asserted `map.size === 0`
 * and never observed a rebuild — a targets-cache regression passed green
 * everywhere but on one configured install. Now the situation is its own:
 * scratch tld `zzdmc`, its OWN diffusion domain (DEDALO_DIFFUSION_DOMAIN
 * pinned to it for this file, restored after), one sql element publishing
 * section `zzdmc5` (database `zzdmc_db`, table `zzdmc_primary`). No records.
 *
 *   M  mapCache: the map is EXACTLY {zzdmc5}; a hit returns the same
 *      reference, a hub fire rebuilds it (new identity, same content).
 *   T  targetsCache: zzdmc5's targets are EXACTLY the one sql target; a hit
 *      returns the same reference, a hub fire rebuilds it.
 *   W  the real write door: a second table (`zzdmc_second` → `zzdmc6`)
 *      upserted through the situation's dd_ontology write path — no manual
 *      hub call — is visible in BOTH caches on the next read; teardown
 *      likewise empties them. A cache the hub does not clear serves stale.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { DiffusionSqlTarget } from '../../src/core/diffusion_bridge/diffusion_map.ts';
import {
	clearDiffusionMapCache,
	clearDiffusionTargetsCache,
	getSectionDiffusionMap,
	getSectionDiffusionTargets,
} from '../../src/core/diffusion_bridge/diffusion_map.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import {
	dropSituation,
	ensureSituation,
	residueOf,
	type SituationDescriptor,
	situation,
} from '../../src/core/test_data/situations/situation.ts';

const DOMAIN = 'zzdmc cache domain';
const SECTION = 'zzdmc5';
const SECOND_SECTION = 'zzdmc6';
const ELEMENT = 'zzdmc1';

const BASE_NODES: SituationDescriptor['nodes'] = [
	{ tipo: 'zzdmc0', parent: 'dd1190', model: 'diffusion_domain', term: { 'lg-spa': DOMAIN } },
	{
		tipo: ELEMENT,
		parent: 'zzdmc0',
		model: 'diffusion_element',
		term: { 'lg-spa': 'zzdmc sql element' },
		properties: { diffusion: { type: 'sql' } },
	},
	{ tipo: 'zzdmc2', parent: ELEMENT, model: 'database', term: { 'lg-spa': 'zzdmc_db' } },
	{
		tipo: 'zzdmc3',
		parent: 'zzdmc2',
		model: 'table',
		term: { 'lg-spa': 'zzdmc_primary' },
		relations: [{ tipo: SECTION }],
	},
	{ tipo: SECTION, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzdmc section' } },
	{
		tipo: SECOND_SECTION,
		parent: 'test1',
		model: 'section',
		term: { 'lg-spa': 'zzdmc second section' },
	},
];

const BASE = situation({ name: 'RCD-28 diffusion map cache', tld: 'zzdmc', nodes: BASE_NODES });
const EXTENDED = situation({
	name: 'RCD-28 diffusion map cache (second table)',
	tld: 'zzdmc',
	nodes: [
		...BASE_NODES,
		{
			tipo: 'zzdmc4',
			parent: 'zzdmc2',
			model: 'table',
			term: { 'lg-spa': 'zzdmc_second' },
			relations: [{ tipo: SECOND_SECTION }],
		},
	],
});

const PRIMARY_TARGET: DiffusionSqlTarget = {
	element_tipo: ELEMENT,
	type: 'sql',
	database_name: 'zzdmc_db',
	table_name: 'zzdmc_primary',
};

const savedDomain = process.env.DEDALO_DIFFUSION_DOMAIN;

function stripOptional(targets: DiffusionSqlTarget[]): DiffusionSqlTarget[] {
	return targets.map(({ element_tipo, type, database_name, table_name }) => ({
		element_tipo,
		type,
		database_name,
		table_name,
	}));
}

beforeAll(async () => {
	await dropSituation(EXTENDED);
	expect(await residueOf(EXTENDED)).toBe(0);
	await ensureSituation(BASE);
	process.env.DEDALO_DIFFUSION_DOMAIN = DOMAIN;
	// The domain switch is an env change, not an ontology write: start cold.
	clearDiffusionMapCache();
	clearDiffusionTargetsCache();
}, 60_000);

afterAll(async () => {
	if (savedDomain === undefined) delete process.env.DEDALO_DIFFUSION_DOMAIN;
	else process.env.DEDALO_DIFFUSION_DOMAIN = savedDomain;
	expect(await dropSituation(EXTENDED)).toBe(0);
	clearDiffusionMapCache();
	clearDiffusionTargetsCache();
}, 60_000);

describe('diffusion_map caches invalidate through the ontology hub (S1-10, RCD-28)', () => {
	test('M mapCache: hub fire → rebuilt Set (new object identity, same content)', async () => {
		const first = await getSectionDiffusionMap();
		expect([...first]).toEqual([SECTION]);
		expect(await getSectionDiffusionMap()).toBe(first); // cache hit: same reference

		await clearOntologyDerivedCaches(); // what every dd_ontology write fires

		const rebuilt = await getSectionDiffusionMap();
		expect(rebuilt).not.toBe(first); // dropped and rebuilt
		expect([...rebuilt]).toEqual([SECTION]); // ontology unchanged
	});

	test('T targetsCache: hub fire → rebuilt target list (new object identity, same content)', async () => {
		const first = await getSectionDiffusionTargets(SECTION);
		expect(stripOptional(first)).toEqual([PRIMARY_TARGET]);
		expect(await getSectionDiffusionTargets(SECTION)).toBe(first); // cache hit

		await clearOntologyDerivedCaches();

		const rebuilt = await getSectionDiffusionTargets(SECTION);
		expect(rebuilt).not.toBe(first); // dropped and rebuilt
		expect(rebuilt).toEqual(first); // ontology unchanged
	});

	test('W a dd_ontology write through the real door reaches both caches, no manual hub call', async () => {
		// Warm both caches on the base ontology.
		expect([...(await getSectionDiffusionMap())]).toEqual([SECTION]);
		expect(await getSectionDiffusionTargets(SECOND_SECTION)).toEqual([]);

		await ensureSituation(EXTENDED); // upserts zzdmc4 through upsertDdOntologyNode

		expect([...(await getSectionDiffusionMap())].sort()).toEqual([SECTION, SECOND_SECTION]);
		expect(stripOptional(await getSectionDiffusionTargets(SECOND_SECTION))).toEqual([
			{ ...PRIMARY_TARGET, table_name: 'zzdmc_second' },
		]);
		expect(stripOptional(await getSectionDiffusionTargets(SECTION))).toEqual([PRIMARY_TARGET]);
		// Floor for the two `[]` verdicts around it: the SAME reader, same caches, answers
		// non-empty while the situation stands — an empty-everywhere reader is red here.
		expect((await getSectionDiffusionTargets(SECOND_SECTION)).length).toBeGreaterThan(0);

		// Teardown is a write too: the scratch domain vanishes from both caches.
		expect(await dropSituation(EXTENDED)).toBe(0);
		expect((await getSectionDiffusionMap()).size).toBe(0);
		expect(await getSectionDiffusionTargets(SECTION)).toEqual([]);
	});
});
