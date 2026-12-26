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
 *
 * Below the first hop the grouping record is still the FIRST-hop one, so two people of one linked
 * host shared it: a language only one of them holds took the other out of the row and put her
 * colleague's title beside her name (RDF-19). Host 4 → host 5 → people #4 and #5 pins it.
 *
 * And the names of several people were paired by position: one without a title took the next one's
 * (D-w8-1). Hosts 6, 7 → hosts 8, 9 → their people pin the pairing by the record each value was read from.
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
	sectionLabelAtoms,
} from '../../src/diffusion/resolve/resolver.ts';
import { fieldValuesToColumn } from '../../src/diffusion/resolve/transform.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const DOMAIN_NAME = 'zzdrk record slot domain';
const HOST = 'zzdrk1';
const PORTAL = 'zzdrk2'; // HOST → PERSON | ENTITY (two target sections)
const RELATED = 'zzdrk3'; // HOST → HOST: the first of two hops
const HOST_TITLE = 'zzdrk4';
const PERSON = 'zzdrk10';
const PERSON_NAME = 'zzdrk11';
const PERSON_SURNAME = 'zzdrk12';
const PERSON_TITLE = 'zzdrk13'; // translatable
const ENTITY = 'zzdrk20';
const ENTITY_NAME = 'zzdrk21';
const ELEMENT = 'zzdrk42';

const locator = (sectionTipo: string, sectionId: number, id: number, from = PORTAL) => ({
	type: 'dd151',
	section_tipo: sectionTipo,
	section_id: sectionId,
	from_component_tipo: from,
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

const farField = (
	tipo: string,
	name: string,
	parser: Record<string, unknown>,
	order: number,
	ownHandles: Record<string, unknown>[] = [],
	output_format = 'string',
) => ({
	...fieldNode(
		tipo,
		name,
		{
			output_format,
			parser: [parser],
			ddo_map: [
				{ tipo: RELATED, section_tipo: 'self' },
				...ownHandles,
				{ tipo: PORTAL, parent: RELATED },
				{ id: 'a', tipo: PERSON_TITLE, parent: PORTAL, section_tipo: PERSON },
				{ id: 'b', tipo: PERSON_SURNAME, parent: PORTAL, section_tipo: PERSON },
			],
		},
		order,
	),
	relations: [{ tipo: RELATED }],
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
		{
			tipo: RELATED,
			parent: HOST,
			model: 'component_portal',
			term: { 'lg-spa': 'zzdrk related hosts' },
			order_number: 2,
		},
		{
			tipo: HOST_TITLE,
			parent: HOST,
			model: 'component_input_text',
			term: { 'lg-spa': 'zzdrk host title' },
			order_number: 3,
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
		{
			tipo: PERSON_TITLE,
			parent: PERSON,
			model: 'component_input_text',
			term: { 'lg-spa': 'zzdrk title' },
			is_translatable: true,
			order_number: 3,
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
		// two hops: the people of the related hosts
		farField(
			'zzdrk48',
			'far_format',
			{ fn: 'parser_text::text_format', options: { pattern: '${b}, ${a}' } },
			4,
		),
		farField(
			'zzdrk49',
			'far_merge',
			{ fn: 'parser_helper::merge', options: { merge: 'string' } },
			5,
		),
		farField(
			'zzdrk50',
			'far_titled',
			{ fn: 'parser_text::text_format', options: { pattern: '${t}: ${b}, ${a}' } },
			6,
			[{ id: 't', tipo: HOST_TITLE, parent: RELATED, section_tipo: HOST }],
		),
		farField(
			'zzdrk51',
			'far_map',
			{ fn: 'parser_map::custom', options: { map: [{ title: '${t}', people: '${b}, ${a}' }] } },
			7,
			[{ id: 't', tipo: HOST_TITLE, parent: RELATED, section_tipo: HOST }],
			'json',
		),
		// one hop, no group_by_section_id: the people linked directly
		fieldNode(
			'zzdrk52',
			'near_format',
			{
				parser: [{ fn: 'parser_text::text_format', options: { pattern: '${b}, ${a}' } }],
				ddo_map: [
					{ tipo: PORTAL, section_tipo: 'self' },
					{ id: 'a', tipo: PERSON_TITLE, parent: PORTAL, section_tipo: PERSON },
					{ id: 'b', tipo: PERSON_SURNAME, parent: PORTAL, section_tipo: PERSON },
				],
			},
			8,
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
		// two hops: host 4 → host 5 → two people, one of them with an untranslated title
		{
			section_tipo: HOST,
			section_id: 4,
			columns: { relation: { [RELATED]: [locator(HOST, 5, 1, RELATED)] } },
		},
		{
			section_tipo: HOST,
			section_id: 5,
			columns: { relation: { [PORTAL]: [locator(PERSON, 4, 1), locator(PERSON, 5, 2)] } },
		},
		{
			section_tipo: PERSON,
			section_id: 4,
			columns: {
				string: {
					[PERSON_SURNAME]: text('Gil'),
					[PERSON_TITLE]: [
						{ id: 1, lang: 'lg-spa', value: 'Doctora' },
						{ id: 1, lang: 'lg-eng', value: 'Doctor' },
					],
				},
			},
		},
		{
			section_tipo: PERSON,
			section_id: 5,
			columns: {
				string: {
					[PERSON_SURNAME]: text('Ruiz'),
					[PERSON_TITLE]: [{ id: 1, lang: 'lg-spa', value: 'Maestra' }],
				},
			},
		},
		// host 6 → host 8, whose second person has no title and whose first one is linked twice
		{
			section_tipo: HOST,
			section_id: 6,
			columns: { relation: { [RELATED]: [locator(HOST, 8, 1, RELATED)] } },
		},
		// host 7 → hosts 8 and 9: each title beside the people of its own host
		{
			section_tipo: HOST,
			section_id: 7,
			columns: {
				relation: { [RELATED]: [locator(HOST, 8, 1, RELATED), locator(HOST, 9, 2, RELATED)] },
			},
		},
		{
			section_tipo: HOST,
			section_id: 8,
			columns: {
				string: { [HOST_TITLE]: text('Monedas') },
				relation: {
					[PORTAL]: [
						locator(PERSON, 4, 1),
						locator(PERSON, 6, 2),
						locator(PERSON, 5, 3),
						locator(PERSON, 4, 4),
					],
				},
			},
		},
		{
			section_tipo: HOST,
			section_id: 9,
			columns: {
				string: { [HOST_TITLE]: text('Mapas') },
				relation: { [PORTAL]: [locator(PERSON, 6, 1), locator(PERSON, 5, 2)] },
			},
		},
		{
			section_tipo: PERSON,
			section_id: 6,
			columns: { string: { [PERSON_SURNAME]: text('Gómez') } },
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
	/** Each published language's row. */
	byLang: Map<string | null, Record<string, string | null>>;
	errors: FieldResolutionError[];
}> {
	const byLang = new Map<string | null, Record<string, string | null>>();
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
		for (const row of batch.rows) {
			byLang.set(row.lang, row.columns);
			if (columns === null) columns = row.columns;
		}
	}
	if (columns === null) throw new Error(`host record ${hostId} produced no row`);
	return { columns, byLang, errors };
}

describe.if(DB_READY)('a linked record is (section_tipo, section_id) in diffusion parsers', () => {
	let collision: Awaited<ReturnType<typeof run>>;
	let control: Awaited<ReturnType<typeof run>>;
	let far: Awaited<ReturnType<typeof run>>;

	beforeAll(async () => {
		await assertTestDatabase('diffusion_record_slot_native');
		await dropSituation(SITUATION);
		await ensureSituation(SITUATION);
		await clearOntologyDerivedCaches();
		const built = await buildVirtualDiffusionTree(DOMAIN_NAME);
		if (built === null) throw new Error(`no dd1190 domain node is named '${DOMAIN_NAME}'`);
		tree = built;
		const compiled = await compileElementPlan(ELEMENT, { tree });
		// the languages this situation's texts are written in, whatever the installation publishes
		plan = { ...compiled, langPolicy: { langs: ['lg-spa', 'lg-eng'], mainLang: 'lg-spa' } };
		collision = await run(1);
		control = await run(2);
		far = await run(4);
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

	test('RDF-19: two people below the first hop fall back alone, each beside their own name', () => {
		expect(far.errors).toEqual([]);
		const cells = (lang: string) => {
			const { far_format, far_merge } = far.byLang.get(lang) ?? {};
			return [far_format, far_merge];
		};
		expect(cells('lg-spa')).toEqual([
			'Gil, Doctora | Ruiz, Maestra',
			'Doctora | Maestra, Gil | Ruiz',
		]);
		expect(cells('lg-eng')).toEqual([
			'Gil, Doctor | Ruiz, Maestra',
			'Doctor | Maestra, Gil | Ruiz',
		]);
	});

	test('D-w8-1: a person without a title takes nobody else’s; one linked twice is two rows, in stored order', async () => {
		const { columns } = await run(6);
		expect(columns.far_format).toBe('Gil, Doctora | Gómez | Ruiz, Maestra | Gil, Doctora');
		expect(columns.far_titled).toBe(
			'Monedas: Gil, Doctora | Monedas: Gómez | Monedas: Ruiz, Maestra | Monedas: Gil, Doctora',
		);
		expect(JSON.parse(columns.far_map as string)).toEqual([
			{
				section_tipo: HOST,
				section_id: '8',
				title: 'Monedas',
				people: 'Gil, Doctora, Gómez, , Ruiz, Maestra, Gil, Doctora',
			},
		]);
	});

	test('D-w8-1: people linked directly are paired by record too, without group_by_section_id', async () => {
		const { columns } = await run(8);
		expect(columns.near_format).toBe('Gil, Doctora | Gómez | Ruiz, Maestra | Gil, Doctora');
	});

	test('D-w8-1: the title of a linked host stands beside its own people only', async () => {
		const { columns } = await run(7);
		expect(columns.far_titled).toBe(
			[
				'Monedas: Gil, Doctora',
				'Monedas: Gómez',
				'Monedas: Ruiz, Maestra',
				'Monedas: Gil, Doctora',
				'Mapas: Gómez',
				'Mapas: Ruiz, Maestra',
			].join(' | '),
		);
	});
});

test('RDF-19: the labels of several sections are several sources — an untranslated one stays in every row', async () => {
	// both labels are in the run's cache: nothing is read
	const sectionLabelCache = new Map<string, Record<string, string> | null>([
		[PERSON, { 'lg-spa': 'Personas', 'lg-eng': 'People' }],
		[ENTITY, { 'lg-spa': 'Entidades' }],
	]);
	const links = [PERSON, ENTITY].map((sectionTipo) => ({
		sectionTipo,
		sectionId: 1,
		fromComponentTipo: PORTAL,
		model: 'component_portal',
	}));
	const atoms = await sectionLabelAtoms({ sectionLabelCache }, links, PORTAL, 'a');
	const column = fieldValuesToColumn(
		atoms,
		{ transform: [{ fn: 'parser_helper::merge', options: { merge: 'unique', implode: true } }] },
		{ langs: ['lg-spa', 'lg-eng'], mainLang: 'lg-spa' },
	);
	expect(Object.fromEntries(column)).toEqual({
		'lg-spa': 'Personas | Entidades',
		'lg-eng': 'People | Entidades',
	});
});
