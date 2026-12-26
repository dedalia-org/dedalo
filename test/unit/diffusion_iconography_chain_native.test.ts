/**
 * AN ICONOGRAPHY FIELD READS ITS TERMS FROM THE STEP BELOW THE PORTAL
 * (WC-2026-12-23-diffusion-iconography-chain, owner decision 2026-12-23).
 *
 * The component of the scene that holds the terms used to be an option of the fn
 * (`inner_relation`), beside a ddo_map that did not show it. It is a step of the
 * path, so it is a ddo of the chain: portal → component.
 *
 * Compiled and resolved end to end on its OWN situation (`zzicx`, dropped with
 * residue 0). The terms are chosen for what the fn does and a plain chain does
 * not: each TERM falls back to another language alone, a scene linked twice is
 * published twice, and a scene without terms leaves no separator.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { compileElementPlan } from '../../src/diffusion/plan/compile.ts';
import { buildVirtualDiffusionTree } from '../../src/diffusion/plan/virtual_tree.ts';
import { resolvePublication } from '../../src/diffusion/resolve/resolver.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const DOMAIN_NAME = 'zzicx iconography domain';
const HOST = 'zzicx1';
const PORTAL = 'zzicx2'; // HOST → SCENE
const SCENE = 'zzicx10';
const TERMS = 'zzicx11'; // SCENE → TERM
const TERM = 'zzicx30';
const TERM_NAME = 'zzicx31';
const ELEMENT = 'zzicx42';

const node = (
	tipo: string,
	parent: string,
	model: string,
	name: string,
	rest: Record<string, unknown> = {},
) => ({ tipo, parent, model, term: { 'lg-spa': name }, ...rest });

const PORTAL_DDO = {
	tipo: PORTAL,
	section_tipo: 'self',
	fn: 'get_diffusion_iconography',
	fn_terminal: true,
};

const fieldNode = (tipo: string, name: string, process: Record<string, unknown>, order: number) =>
	node(tipo, 'zzicx44', 'field_text', name, {
		relations: [{ tipo: PORTAL }],
		properties: { process: { output_format: 'string', ...process } },
		order_number: order,
	});

const links = (from: string, sectionTipo: string, ids: number[]) => ({
	relation: {
		[from]: ids.map((sectionId, index) => ({
			type: 'dd151',
			section_tipo: sectionTipo,
			section_id: sectionId,
			from_component_tipo: from,
			id: index + 1,
		})),
	},
});

const named = (sectionId: number, names: Record<string, string>) => ({
	section_tipo: TERM,
	section_id: sectionId,
	columns: {
		string: {
			[TERM_NAME]: Object.entries(names).map(([lang, value]) => ({ id: 1, lang, value })),
		},
	},
});

const SITUATION = situation({
	name: 'zzicx iconography chain',
	tld: 'zzicx',
	nodes: [
		node(HOST, 'test1', 'section', 'zzicx design'),
		node(PORTAL, HOST, 'component_portal', 'zzicx scenes', { order_number: 1 }),
		node(SCENE, 'test1', 'section', 'zzicx scene'),
		node(TERMS, SCENE, 'component_portal', 'zzicx terms', { order_number: 1 }),
		node(TERM, 'test1', 'section', 'zzicx term'),
		node(TERM_NAME, TERM, 'component_input_text', 'zzicx name', {
			order_number: 1,
			is_translatable: true,
		}),
		node('zzicx32', TERM, 'section_map', 'zzicx map', {
			properties: { thesaurus: { term: TERM_NAME } },
		}),
		node('zzicx40', 'dd1190', 'diffusion_domain', DOMAIN_NAME),
		node('zzicx41', 'zzicx40', 'diffusion_group', 'zzicx group'),
		node(ELEMENT, 'zzicx41', 'diffusion_element', 'zzicx sql element', {
			properties: { diffusion: { type: 'sql' } },
		}),
		node('zzicx43', ELEMENT, 'database', 'zzicx_db'),
		node('zzicx44', 'zzicx43', 'table', 'zzicx_design', { relations: [{ tipo: HOST }] }),
		fieldNode(
			'zzicx50',
			'iconography',
			{ ddo_map: [PORTAL_DDO, { tipo: TERMS, parent: PORTAL }] },
			1,
		),
		// The PHP option alone is not read: the field fails and says what to write.
		fieldNode('zzicx51', 'by_option', { ddo_map: [{ ...PORTAL_DDO, inner_relation: TERMS }] }, 2),
	],
	records: [
		// scenes 1, 2, 4 (no terms), 3 and 1 AGAIN
		{ section_tipo: HOST, section_id: 1, columns: links(PORTAL, SCENE, [1, 2, 4, 3, 1]) },
		{ section_tipo: SCENE, section_id: 1, columns: links(TERMS, TERM, [1, 2]) },
		{ section_tipo: SCENE, section_id: 2, columns: links(TERMS, TERM, [3]) },
		{ section_tipo: SCENE, section_id: 3, columns: links(TERMS, TERM, [1]) },
		{ section_tipo: SCENE, section_id: 4, columns: { relation: {} } },
		named(1, { 'lg-spa': 'Zeus', 'lg-eng': 'Zeus-en' }),
		named(2, { 'lg-spa': 'Aguila' }), // no English
		named(3, { 'lg-eng': 'Bull-en' }), // no Spanish
	],
});

describe.if(DB_READY)('get_diffusion_iconography reads the component below the portal', () => {
	const byLang = new Map<string, Record<string, string | null>>();
	const errors: string[] = [];

	beforeAll(async () => {
		await assertTestDatabase('diffusion_iconography_chain_native');
		await dropSituation(SITUATION);
		await ensureSituation(SITUATION);
		await clearOntologyDerivedCaches();
		const tree = await buildVirtualDiffusionTree(DOMAIN_NAME);
		if (tree === null) throw new Error(`no dd1190 domain node is named '${DOMAIN_NAME}'`);
		const plan = await compileElementPlan(ELEMENT, { tree });
		for await (const batch of resolvePublication(plan, {
			sectionTipo: HOST,
			runStartedAt: 1_751_700_000,
			tree,
			maxLevels: 0,
			sqo: {
				section_tipo: HOST,
				filter_by_locators: [{ section_tipo: HOST, section_id: '1' }],
			},
		})) {
			errors.push(...batch.errors.map((error) => error.message));
			for (const row of batch.rows) byLang.set(row.lang as string, row.columns);
		}
	}, 120_000);

	afterAll(async () => {
		await assertTestDatabase('diffusion_iconography_chain_native');
		expect(await dropSituation(SITUATION)).toBe(0);
		await clearOntologyDerivedCaches();
	}, 120_000);

	test('every term falls back alone; scenes keep their order, repeated and empty ones included', () => {
		expect(byLang.get('lg-spa')?.iconography).toBe('Zeus, Aguila | Bull-en | Zeus | Zeus, Aguila');
		expect(byLang.get('lg-eng')?.iconography).toBe(
			'Zeus-en, Aguila | Bull-en | Zeus-en | Zeus-en, Aguila',
		);
	});

	test('the PHP option is not a second way: the field fails, empty, and names the remedy', () => {
		expect(byLang.get('lg-spa')?.by_option ?? null).toBeNull();
		expect(errors.length).toBeGreaterThan(0);
		for (const message of errors) {
			expect(message).toContain('one component below the portal');
			expect(message).toContain(SCENE);
		}
	});
});
