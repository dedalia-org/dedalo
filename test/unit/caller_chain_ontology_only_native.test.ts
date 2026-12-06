/**
 * A CALLER CHAIN VERIFIES AGAINST THE ONTOLOGY MAP ONLY (RC deep audit W1:
 * RCX-272, WC-2026-12-06-caller-chain-ontology-only; caller_chain.ts
 * sectionMapNode → deriveSectionDdoMap(…, ontologyOnly) → build.ts
 * withSectionPreset `withoutPreset`).
 *
 * The documented limitation (WC-2026-11-04-rqo-source-callers): a list whose
 * columns came from a dd1244 PRESET is not reproduced by the chain verifier —
 * fail-closed, the read falls back to the target's own config. Before, the
 * verifier's section map took the ambient principal's preset (own, else
 * public), so a preset's nested line made a chain VERIFY and its child was
 * served raised to read.
 *
 * Situation (zzccp, built and torn down here): section S whose own config
 * shows portal P; P → T shows L. The preset is PLANTED by a spy on
 * resolvePresetRequestConfig: for S it shows P with a nested M (a T literal P's
 * own config never names). Control: the section's ordinary map (no flag) DOES
 * take the preset — the plant is live. Then a chain [S, P] → M must be refused
 * (null) while [S, P] → L (ontology line) verifies.
 *
 * Mutant: sectionMapNode without the flag → the M leg AND the L control red
 * (the preset show REPLACES P's own children: L no longer verifies).
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { resolveCallerChain } from '../../src/core/relations/caller_chain.ts';
import * as presets from '../../src/core/relations/request_config/presets.ts';
import { deriveSectionDdoMap } from '../../src/core/section/read.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const TLD = 'zzccp';
const S = `${TLD}1`;
const P = `${TLD}2`;
const T = `${TLD}3`;
const L = `${TLD}4`;
const M = `${TLD}5`;
const LANG = 'lg-eng';

const SECTION_NODE = { model: 'section', parent: 'dd14', relations: [{ tipo: 'test24' }] };

const SITUATION = situation({
	name: 'caller chain ontology only',
	tld: TLD,
	nodes: [
		{
			tipo: S,
			...SECTION_NODE,
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ source: 'section', value: [S] }] },
							show: { ddo_map: [{ tipo: P, parent: 'self', section_tipo: 'self' }] },
						},
					],
				},
			},
		},
		{
			tipo: P,
			parent: S,
			model: 'component_portal',
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ source: 'section', value: [T] }] },
							show: { ddo_map: [{ tipo: L, parent: 'self', section_tipo: T }] },
						},
					],
				},
			},
		},
		{ tipo: T, ...SECTION_NODE },
		{ tipo: L, parent: T, model: 'component_input_text' },
		{ tipo: M, parent: T, model: 'component_input_text' },
	],
	records: [],
});

/** The planted preset: S's list shows P with a nested M. */
const PRESET = [
	{
		sqo: { section_tipo: [{ source: 'section', value: [S] }] },
		show: {
			ddo_map: [
				{ tipo: P, parent: 'self', section_tipo: 'self' },
				{ tipo: M, parent: P, section_tipo: T },
			],
		},
	},
];

let planted: ReturnType<typeof spyOn> | null = null;

beforeAll(async () => {
	await assertTestDatabase('caller_chain_ontology_only_native');
	await ensureSituation(SITUATION);
	planted = spyOn(presets, 'resolvePresetRequestConfig').mockImplementation(async (tipo: string) =>
		tipo === S ? PRESET : null,
	);
}, 60000);

afterAll(async () => {
	planted?.mockRestore();
	expect(await dropSituation(SITUATION)).toBe(0);
}, 60000);

const chainTo = (target: string) =>
	resolveCallerChain({
		callers: [
			{ tipo: S, section_tipo: S, mode: 'list' },
			{ tipo: P, section_tipo: S },
		],
		targetTipo: target,
		targetSectionTipo: T,
		lang: LANG,
		principal: undefined,
	});

describe('RCX-272: the chain verifier never takes a dd1244 preset', () => {
	test('control: the section ordinary map takes the planted preset (M under P)', async () => {
		const map = await deriveSectionDdoMap(S, S, 'list');
		expect(map.some((ddo) => ddo.tipo === M && ddo.parent === P)).toBe(true);
		const ontology = await deriveSectionDdoMap(S, S, 'list', undefined, undefined, true);
		expect(ontology.map((ddo) => ddo.tipo)).toEqual([P]);
	});

	test('control: an ontology line (L under P) verifies', async () => {
		expect(await chainTo(L)).not.toBeNull();
	});

	test('a preset-only nested line (M under P) does NOT verify — fail-closed', async () => {
		expect(await chainTo(M)).toBeNull();
	});
});
