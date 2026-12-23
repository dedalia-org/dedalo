/**
 * A LINKED RECORD IS (section_tipo, section_id) — never the id alone
 * (WC-2026-11-28-diffusion-record-slot-key).
 *
 * A portal/autocomplete may target several sections (numisdata159 → rsc197
 * people + rsc106 entities). Two parsers grouped the values they receive per
 * linked record by `section_id` ONLY: parser_helper::merge (column-aware) and
 * parser_text::text_format with group_by_section_id. A person #3 and an
 * entity #3 behind one portal therefore collapsed into ONE record:
 * RED before — merge "Pérez Juan Museo" for "Pérez Juan | Museo", and
 * text_format zipped the entity into the person's row.
 *
 * Built end-to-end through the compiler and resolver on its OWN situation
 * (`zzdrk`, dropped with residue 0). CONTROL: host 2 links entity #7 — distinct
 * ids were always right, so the control pins that the fix changes only the
 * collision.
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
import type { PublicationPlan } from '../../src/diffusion/plan/types.ts';
import {
	buildVirtualDiffusionTree,
	type VirtualDiffusionTree,
} from '../../src/diffusion/plan/virtual_tree.ts';
import {
	type FieldResolutionError,
	resolvePublication,
} from '../../src/diffusion/resolve/resolver.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const DOMAIN_NAME = 'zzdrk record slot domain';
const HOST = 'zzdrk1';
const PORTAL = 'zzdrk2'; // HOST → PERSON | ENTITY (two target sections)
const PERSON = 'zzdrk10';
const PERSON_NAME = 'zzdrk11';
const PERSON_SURNAME = 'zzdrk12';
const ENTITY = 'zzdrk20';
const ENTITY_NAME = 'zzdrk21';
const ELEMENT = 'zzdrk42';

const locator = (sectionTipo: string, sectionId: number, id: number) => ({
	type: 'dd151',
	section_tipo: sectionTipo,
	section_id: sectionId,
	from_component_tipo: PORTAL,
	id,
});

const text = (value: string) => [{ id: 1, lang: 'lg-nolan', value }];

const fieldNode = (
	tipo: string,
	name: string,
	process: Record<string, unknown>,
	order: number,
) => ({
	tipo,
	parent: 'zzdrk44',
	model: 'field_text',
	term: { 'lg-spa': name },
	relations: [{ tipo: PORTAL }],
	properties: { process: { output_format: 'string', ...process } },
	order_number: order,
});

const SITUATION = situation({
	name: 'zzdrk diffusion record slot key',
	tld: 'zzdrk',
	nodes: [
		{ tipo: HOST, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzdrk host' } },
		{
			tipo: PORTAL,
			parent: HOST,
			model: 'component_portal',
			term: { 'lg-spa': 'zzdrk agents' },
			order_number: 1,
		},
		{ tipo: PERSON, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzdrk person' } },
		{
			tipo: PERSON_NAME,
			parent: PERSON,
			model: 'component_input_text',
			term: { 'lg-spa': 'zzdrk name' },
			order_number: 1,
		},
		{
			tipo: PERSON_SURNAME,
			parent: PERSON,
			model: 'component_input_text',
			term: { 'lg-spa': 'zzdrk surname' },
			order_number: 2,
		},
		{ tipo: ENTITY, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzdrk entity' } },
		{
			tipo: ENTITY_NAME,
			parent: ENTITY,
			model: 'component_input_text',
			term: { 'lg-spa': 'zzdrk entity name' },
			order_number: 1,
		},
		{
			tipo: 'zzdrk40',
			parent: 'dd1190',
			model: 'diffusion_domain',
			term: { 'lg-spa': DOMAIN_NAME },
		},
		{
			tipo: 'zzdrk41',
			parent: 'zzdrk40',
			model: 'diffusion_group',
			term: { 'lg-spa': 'zzdrk group' },
		},
		{
			tipo: ELEMENT,
			parent: 'zzdrk41',
			model: 'diffusion_element',
			term: { 'lg-spa': 'zzdrk sql element' },
			properties: { diffusion: { type: 'sql' } },
		},
		{ tipo: 'zzdrk43', parent: ELEMENT, model: 'database', term: { 'lg-spa': 'zzdrk_db' } },
		{
			tipo: 'zzdrk44',
			parent: 'zzdrk43',
			model: 'table',
			term: { 'lg-spa': 'zzdrk_host' },
			relations: [{ tipo: HOST }],
		},
		// numisdata1063's shape: merge:'string', space fields separator, no empty columns.
		fieldNode(
			'zzdrk45',
			'agents_merge',
			{
				parser: [
					{
						fn: 'parser_helper::merge',
						options: { merge: 'string', empty_columns: false, fields_separator: ' ' },
					},
				],
				ddo_map: [
					{ tipo: PORTAL, section_tipo: 'self' },
					{ tipo: PERSON_NAME, parent: PORTAL },
					{ tipo: PERSON_SURNAME, parent: PORTAL },
					{ tipo: ENTITY_NAME, parent: PORTAL },
				],
			},
			1,
		),
		// text_format grouped per linked record: ${b}, ${a} = surname, name; ${c} entity name.
		fieldNode(
			'zzdrk46',
			'agents_format',
			{
				parser: [
					{
						fn: 'parser_text::text_format',
						options: { pattern: '${b}, ${a}${c}', group_by_section_id: true },
					},
				],
				ddo_map: [
					{ tipo: PORTAL, section_tipo: 'self' },
					{ id: 'a', tipo: PERSON_NAME, parent: PORTAL, section_tipo: PERSON },
					{ id: 'b', tipo: PERSON_SURNAME, parent: PORTAL, section_tipo: PERSON },
					{ id: 'c', tipo: ENTITY_NAME, parent: PORTAL, section_tipo: ENTITY },
				],
			},
			2,
		),
		// one handle has a parser of its own: the records must still come out in stored order.
		fieldNode(
			'zzdrk47',
			'agents_own_parser',
			{
				parser: [
					{ fn: 'parser_text::v5_html', id: 'c' },
					{
						fn: 'parser_text::text_format',
						options: { pattern: '${b}, ${a}${c}', group_by_section_id: true },
					},
				],
				ddo_map: [
					{ tipo: PORTAL, section_tipo: 'self' },
					{ id: 'a', tipo: PERSON_NAME, parent: PORTAL, section_tipo: PERSON },
					{ id: 'b', tipo: PERSON_SURNAME, parent: PORTAL, section_tipo: PERSON },
					{ id: 'c', tipo: ENTITY_NAME, parent: PORTAL, section_tipo: ENTITY },
				],
			},
			3,
		),
	],
	records: [
		// COLLISION: person #3 and entity #3 behind one portal.
		{
			section_tipo: HOST,
			section_id: 1,
			columns: { relation: { [PORTAL]: [locator(PERSON, 3, 1), locator(ENTITY, 3, 2)] } },
		},
		// CONTROL: distinct ids.
		{
			section_tipo: HOST,
			section_id: 2,
			columns: { relation: { [PORTAL]: [locator(PERSON, 3, 1), locator(ENTITY, 7, 2)] } },
		},
		{
			section_tipo: PERSON,
			section_id: 3,
			columns: { string: { [PERSON_NAME]: text('Juan'), [PERSON_SURNAME]: text('Pérez') } },
		},
		{ section_tipo: ENTITY, section_id: 3, columns: { string: { [ENTITY_NAME]: text('Museo') } } },
		{
			section_tipo: ENTITY,
			section_id: 7,
			columns: { string: { [ENTITY_NAME]: text('Archivo') } },
		},
	],
});

let tree: VirtualDiffusionTree;
let plan: PublicationPlan;

async function run(hostId: number): Promise<{
	columns: Record<string, string | null>;
	errors: FieldResolutionError[];
}> {
	let columns: Record<string, string | null> | null = null;
	const errors: FieldResolutionError[] = [];
	for await (const batch of resolvePublication(plan, {
		sectionTipo: HOST,
		runStartedAt: 1_751_700_000,
		tree,
		maxLevels: 0,
		sqo: {
			section_tipo: HOST,
			filter_by_locators: [{ section_tipo: HOST, section_id: String(hostId) }],
		},
	})) {
		errors.push(...batch.errors);
		for (const row of batch.rows) if (columns === null) columns = row.columns;
	}
	if (columns === null) throw new Error(`host record ${hostId} produced no row`);
	return { columns, errors };
}

describe.if(DB_READY)('a linked record is (section_tipo, section_id) in diffusion parsers', () => {
	let collision: Awaited<ReturnType<typeof run>>;
	let control: Awaited<ReturnType<typeof run>>;

	beforeAll(async () => {
		await assertTestDatabase('diffusion_record_slot_native');
		await dropSituation(SITUATION);
		await ensureSituation(SITUATION);
		await clearOntologyDerivedCaches();
		const built = await buildVirtualDiffusionTree(DOMAIN_NAME);
		if (built === null) throw new Error(`no dd1190 domain node is named '${DOMAIN_NAME}'`);
		tree = built;
		plan = await compileElementPlan(ELEMENT, { tree });
		collision = await run(1);
		control = await run(2);
	}, 120_000);

	afterAll(async () => {
		await assertTestDatabase('diffusion_record_slot_native');
		expect(await dropSituation(SITUATION)).toBe(0);
		await clearOntologyDerivedCaches();
	}, 120_000);

	test('both runs resolve without errors', () => {
		// floor: both fields published on each row (an empty row would make the [] vacuous)
		expect(Object.keys(collision.columns)).toEqual(
			expect.arrayContaining(['agents_merge', 'agents_format']),
		);
		expect(Object.keys(control.columns).length).toBeGreaterThanOrEqual(2);
		expect(collision.errors).toEqual([]);
		expect(control.errors).toEqual([]);
	});

	test('merge: person #3 and entity #3 stay two records', () => {
		expect(collision.columns.agents_merge).toBe('Juan Pérez | Museo');
	});

	test('merge control: distinct ids (always right)', () => {
		expect(control.columns.agents_merge).toBe('Juan Pérez | Archivo');
	});

	test('text_format group_by_section_id: person #3 and entity #3 format as two units', () => {
		expect(collision.columns.agents_format).toBe('Pérez, Juan | Museo');
	});

	test('text_format control: distinct ids (always right)', () => {
		expect(control.columns.agents_format).toBe('Pérez, Juan | Archivo');
	});

	test('a parser on one handle does not move its record to the front', () => {
		expect(collision.columns.agents_own_parser).toBe('Pérez, Juan | Museo');
		expect(control.columns.agents_own_parser).toBe('Pérez, Juan | Archivo');
	});
});
