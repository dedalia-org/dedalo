/**
 * TWO DDO KEYS OF A RELATION HOP, compiled and honoured (T2-DIF-2, T2-DIF-3).
 *
 * DIF-2 — ddo `empty_value` (WC-2026-11-22-diffusion-ddo-empty-value). The
 * frozen-v7 chain processor (dd_object::$empty_value, chain_processor
 * :370-405) emits, per parent locator whose child ddos resolved NOTHING, one
 * placeholder locator whose section_id is the declared value — v6's
 * resolve_value `empty_value` (a coin with no hoard publishes "0", so every
 * coin keeps its slot). The TS compiler never read the ddo key: the hop
 * published two ids for three locators. RED before: `1,3` instead of `1,0,3`.
 * A ddo key the engine cannot honour (empty_value on a terminal component,
 * a malformed value) REFUSES the compile.
 *
 * DIF-3 — the dataframe hop scoped to its main
 * (WC-2026-11-22-diffusion-dataframe-hop). A component_dataframe ddo whose
 * `parent` names its MAIN component publishes only that main's frames
 * (frozen-v7 component_dataframe::get_diffusion_data :621-650), read from the
 * HOST record (the record holding the main — not the main's linked records),
 * each frame carrying its pairing `id_key`. One slot here serves two mains;
 * the ddo is scoped to one. RED before: the step hung under the main's hop and
 * ran against the main's TARGET records — no frame published at all. A parent
 * that is not a ddo of the map, or does not declare the slot, REFUSES.
 *
 * RELATIVES, TERMS AND LINKS (2026-12-24) — the run-level wiring of three rules:
 * - `filter_unpublishable` drops an unpublished parent
 *   (WC-2026-12-24-diffusion-filter-unpublishable-relatives);
 * - a linked record that is not published names nobody, published or not
 *   (WC-2026-12-26-diffusion-unpublished-owner-names-nobody);
 * - a chain node whose term is a LINK publishes the linked record's term and
 *   answers `parent_section_tipo` for its section, each part in its own language
 *   (WC-2026-12-24-diffusion-term-parts; the pure rules: diffusion_term_record);
 * - an iri column with no iri parser publishes the label of a link that stores no
 *   title (WC-2026-12-24-diffusion-raw-iri-title).
 *
 * Built on its OWN situation (`zzdhp`, dropped with residue 0); the
 * publication gate is the ordinary one (no component_publication → publish).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { compileElementPlan, validateElementPlan } from '../../src/diffusion/plan/compile.ts';
import type { PublicationPlan, ResolveStep } from '../../src/diffusion/plan/types.ts';
import {
	buildVirtualDiffusionTree,
	type VirtualDiffusionTree,
} from '../../src/diffusion/plan/virtual_tree.ts';
import {
	__test,
	type FieldResolutionError,
	leafMergeColumns,
	resolvePublication,
} from '../../src/diffusion/resolve/resolver.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { cleanScratchRecord, createScratchRecord } from '../helpers/test_data.ts';

const DOMAIN_NAME = 'zzdhp ddo hop domain';
const HOST = 'zzdhp1';
const PORTAL_S = 'zzdhp2'; // HOST → S (carries empty_value)
const MAIN_1 = 'zzdhp3'; // HOST → T, main 1 of the slot
const MAIN_2 = 'zzdhp4'; // HOST → T, main 2 of the slot (declares it by request_config)
const FRAME_SLOT = 'zzdhp5'; // component_dataframe, ontology child of MAIN_1
const HOST_TEXT = 'zzdhp6'; // a terminal component of HOST
const SECTION_S = 'zzdhp10';
const PORTAL_U = 'zzdhp11'; // S → U (the child ddo of PORTAL_S)
const SECTION_U = 'zzdhp15';
const SECTION_T = 'zzdhp20';
const SECTION_R = 'zzdhp25'; // frame targets
const NUMBER_U = 'zzdhp16'; // a value component of U
const PORTAL_UV = 'zzdhp17'; // U → V
const SECTION_V = 'zzdhp30';
const NUMBER_V = 'zzdhp31';
const PORTAL_TU = 'zzdhp21'; // T → U (a NESTED hop carrying empty_value)
const ELEMENT = 'zzdhp42';
const BAD_ELEMENT = 'zzdhp62';
const LEAF_ELEMENT = 'zzdhp70'; // compile-only: the column topology of a root literal main
const LITERAL_FRAME_FIELD = 'zzdhp73';

const EMPTY_FIELD = 'zzdhp45';
const CONTROL_FIELD = 'zzdhp46';
const FRAME_FIELD = 'zzdhp47';
const NESTED_FIELD = 'zzdhp48';

// Relatives, terms and links.
const PARENTS = 'zzdhp7'; // HOST → N (component_relation_parent)
const IRI = 'zzdhp8';
const PORTAL_C = 'zzdhp9'; // HOST → C
const SECTION_N = 'zzdhp80'; // a published/unpublished place, term = code + name
const N_PUBLICATION = 'zzdhp81';
const N_CODE = 'zzdhp82'; // held without language
const N_NAME = 'zzdhp83'; // translated
const SECTION_C = 'zzdhp85'; // a catalogue entry whose TERM is a link to N
const C_TERM = 'zzdhp86';
const C_PARENT = 'zzdhp87';
// References and text levels (v6 parity options).
const RELATED = 'zzdhp89'; // HOST ↔ HOST, bidirectional: 1 stores 2, 3 stores 1
const HOST_AREA = 'zzdhp90';
const IMAGE = 'zzdhp91'; // its external_source is IRI_2
const IRI_2 = 'zzdhp92';
const HOST_CODE = 'zzdhp93'; // held without language
const PORTAL_G = 'zzdhp103'; // HOST → HOST, two groups of terms
const PORTAL_TWO = 'zzdhp104'; // HOST → a HOST record and an N record
const U_CODE = 'zzdhp106'; // held by U/22 and U/23, not by U/21
const SECTION_P = 'zzdhp209'; // a publication, published or not, that names N records
const P_PUBLICATION = 'zzdhp210';
const PORTAL_PN = 'zzdhp211'; // P → N
const PORTAL_P = 'zzdhp212'; // HOST → P
const SECTION_D = 'zzdhp215'; // a record whose term is a name, a date and a number
const D_NAME = 'zzdhp216';
const D_DATE = 'zzdhp217';
const D_NUMBER = 'zzdhp218';
const PORTAL_D = 'zzdhp220'; // HOST → D
const PORTAL_T3 = 'zzdhp221'; // HOST → T/3, whose four U hold two values
const RENAMED = 'zzdhp999'; // no field: the merge source an alias replaced
const RELATED_FIELDS = [
	{ tipo: HOST_CODE, section_tipo: HOST, parent: RELATED },
	{ tipo: HOST_TEXT, section_tipo: HOST, parent: RELATED },
];
const relatedMerge = (options: Record<string, unknown>) => [
	{
		fn: 'parser_helper::merge',
		options: { merge: 'string', fields_separator: ' | ', records_separator: '<br>', ...options },
	},
];
/** HOST → T/1 → its three U, with `level` on the inner hop. */
const levelPath = (level: Record<string, unknown>, tail: Record<string, unknown>[]) => [
	{ tipo: MAIN_1, section_tipo: 'self', parent: 'self' },
	{ tipo: PORTAL_TU, section_tipo: SECTION_T, parent: MAIN_1, ...level },
	...tail,
];
const U_NUMBER = [{ tipo: NUMBER_U, section_tipo: SECTION_U, parent: PORTAL_TU }];
const U_TO_V = [{ tipo: PORTAL_UV, section_tipo: SECTION_U, parent: PORTAL_TU }];
/** HOST → T/3 → its U, one record per target, `0` where one is empty. */
const recordSlots = (
	tipo: string,
	name: string,
	order: number,
	emptySection: string,
	links: Record<string, unknown>[],
) =>
	processField(tipo, name, order, PORTAL_T3, {
		ddo_map: [{ tipo: PORTAL_T3, section_tipo: 'self', parent: 'self' }, ...links],
		parser: [
			{
				id: 'a',
				fn: 'parser_text::map_value',
				options: {
					map: [{ a: { [JSON.stringify({ section_tipo: emptySection, section_id: '0' })]: '0' } }],
				},
			},
			...relatedMerge({}),
		],
		output_format: 'string',
	});
const LABEL_ID = 990_001; // a dd1706 label record of this gate

// The v6-compatible projection (string ids) — the shape the migrated v6
// columns carrying empty_value publish through.
const SECTION_ID = 'parser_locator::get_v6_section_id';

/** A per-source grouped cell (`["1"] | ["3"]`) → its ids, in order. */
const cellIds = (cell: string | null | undefined): string[] =>
	String(cell)
		.split(' | ')
		.flatMap((part) => JSON.parse(part) as string[]);

const locator = (
	sectionTipo: string,
	sectionId: number,
	from: string,
	extra: Record<string, unknown> = {},
) => ({
	type: 'dd151',
	section_tipo: sectionTipo,
	section_id: sectionId,
	from_component_tipo: from,
	...extra,
});

const frame = (targetId: number, main: string, idKey: number) => ({
	type: 'dd490',
	section_tipo: SECTION_R,
	section_id: targetId,
	from_component_tipo: FRAME_SLOT,
	main_component_tipo: main,
	id_key: idKey,
});

const fieldNode = (
	tipo: string,
	parent: string,
	name: string,
	ddoMap: Record<string, unknown>[],
	relation: string,
	order: number,
	parser = SECTION_ID,
) => ({
	tipo,
	parent,
	model: 'field_text',
	term: { 'lg-spa': name },
	relations: [{ tipo: relation }],
	properties: { process: { parser: [{ fn: parser }], ddo_map: ddoMap } },
	order_number: order,
});

/** One field reading HOST through `ddoMap`, any `process` keys. */
const processField = (
	tipo: string,
	name: string,
	order: number,
	relation: string,
	process: Record<string, unknown>,
	parent = 'zzdhp44',
) => ({
	tipo,
	parent,
	model: 'field_text',
	term: { 'lg-spa': name },
	relations: [{ tipo: relation }],
	properties: { process },
	order_number: order,
});

const RELATIVES = [
	{ tipo: PARENTS, section_tipo: 'self', parent: 'self' },
	{ tipo: N_NAME, section_tipo: SECTION_N, parent: PARENTS },
];
const JOIN = [{ fn: 'parser_text::default_join', options: { records_separator: ' | ' } }];
const TERM_PATH = [{ tipo: PORTAL_C, section_tipo: 'self', parent: 'self' }];
const parentsStep = (options: Record<string, unknown>) => [
	{ fn: 'parser_locator::parents', options: { value: 'term', merge: 'unique', ...options } },
];

/** HOST → T → U (`empty_value`) → `tail`, joined per record into one JSON list. */
const nestedField = (
	tipo: string,
	name: string,
	order: number,
	tail: Record<string, unknown>[],
) => ({
	tipo,
	parent: 'zzdhp44',
	model: 'field_text',
	term: { 'lg-spa': name },
	relations: [{ tipo: MAIN_2 }],
	properties: {
		process: {
			ddo_map: [
				{ tipo: MAIN_2, section_tipo: 'self', parent: 'self' },
				{ id: 'a', tipo: PORTAL_TU, parent: MAIN_2, empty_value: ['null'] },
				...tail,
			],
			parser: [
				{
					id: 'a',
					fn: 'parser_text::map_value',
					options: {
						map: [
							{ a: { [JSON.stringify({ section_tipo: SECTION_U, section_id: 'null' })]: 'null' } },
						],
					},
				},
				{
					id: 'a',
					fn: 'parser_text::text_format',
					options: {
						pattern: '${a}',
						group_by_section_id: true,
						fields_separator: ',',
						records_separator: ',',
					},
				},
				{ fn: 'parser_text::text_format', options: { pattern: '[${a}]' } },
			],
			output_format: 'string',
		},
	},
	order_number: order,
});

const HOST_LABEL = { 'lg-spa': 'zzdhp host', 'lg-eng': 'zzdhp host in English' };

const SITUATION = situation({
	name: 'zzdhp diffusion ddo hop keys',
	tld: 'zzdhp',
	nodes: [
		{ tipo: HOST, parent: 'test1', model: 'section', term: HOST_LABEL },
		{
			tipo: PORTAL_S,
			parent: HOST,
			model: 'component_portal',
			term: { 'lg-spa': 'zzdhp to S' },
			order_number: 1,
		},
		{
			tipo: MAIN_1,
			parent: HOST,
			model: 'component_portal',
			term: { 'lg-spa': 'zzdhp main 1' },
			order_number: 2,
		},
		{
			tipo: MAIN_2,
			parent: HOST,
			model: 'component_portal',
			term: { 'lg-spa': 'zzdhp main 2' },
			order_number: 3,
			properties: { source: { request_config: [{ show: { ddo_map: [{ tipo: FRAME_SLOT }] } }] } },
		},
		{
			tipo: FRAME_SLOT,
			parent: MAIN_1,
			model: 'component_dataframe',
			term: { 'lg-spa': 'zzdhp frame slot' },
			order_number: 1,
		},
		{
			tipo: HOST_TEXT,
			parent: HOST,
			model: 'component_input_text',
			term: { 'lg-spa': 'zzdhp text' },
			order_number: 4,
			// a LITERAL main: declares the slot by request_config
			properties: { source: { request_config: [{ show: { ddo_map: [{ tipo: FRAME_SLOT }] } }] } },
		},
		{ tipo: PARENTS, parent: HOST, model: 'component_relation_parent', order_number: 5 },
		{ tipo: IRI, parent: HOST, model: 'component_iri', order_number: 6 },
		{ tipo: PORTAL_C, parent: HOST, model: 'component_portal', order_number: 7 },
		{
			tipo: RELATED,
			parent: HOST,
			model: 'component_relation_related',
			order_number: 8,
			properties: { config_relation: { relation_type_rel: 'dd467' } },
		},
		{
			tipo: HOST_AREA,
			parent: HOST,
			model: 'component_text_area',
			is_translatable: true,
			order_number: 9,
		},
		{
			tipo: IMAGE,
			parent: HOST,
			model: 'component_image',
			order_number: 10,
			properties: { external_source: IRI_2 },
		},
		{ tipo: IRI_2, parent: HOST, model: 'component_iri', order_number: 11 },
		{ tipo: PORTAL_G, parent: HOST, model: 'component_portal', order_number: 13 },
		{ tipo: PORTAL_TWO, parent: HOST, model: 'component_portal', order_number: 14 },
		{
			tipo: HOST_CODE,
			parent: HOST,
			model: 'component_input_text',
			is_translatable: false,
			order_number: 12,
		},
		{
			tipo: 'zzdhp222',
			parent: HOST,
			model: 'section_map',
			properties: { thesaurus: { term: HOST_TEXT } },
		},
		{ tipo: PORTAL_D, parent: HOST, model: 'component_portal', order_number: 16 },
		{ tipo: PORTAL_T3, parent: HOST, model: 'component_portal', order_number: 17 },
		{ tipo: SECTION_D, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzdhp D' } },
		{ tipo: D_NAME, parent: SECTION_D, model: 'component_input_text', is_translatable: true },
		{ tipo: D_DATE, parent: SECTION_D, model: 'component_date' },
		{ tipo: D_NUMBER, parent: SECTION_D, model: 'component_number' },
		{
			tipo: 'zzdhp219',
			parent: SECTION_D,
			model: 'section_map',
			properties: { thesaurus: { term: [D_NAME, D_DATE, D_NUMBER] } },
		},
		{ tipo: SECTION_N, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzdhp N' } },
		{ tipo: N_PUBLICATION, parent: SECTION_N, model: 'component_publication' },
		{ tipo: N_CODE, parent: SECTION_N, model: 'component_input_text', is_translatable: false },
		{ tipo: N_NAME, parent: SECTION_N, model: 'component_input_text', is_translatable: true },
		{
			tipo: 'zzdhp84',
			parent: SECTION_N,
			model: 'section_map',
			properties: { thesaurus: { term: [N_CODE, N_NAME] } },
		},
		{ tipo: PORTAL_P, parent: HOST, model: 'component_portal', order_number: 15 },
		{ tipo: SECTION_P, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzdhp P' } },
		{ tipo: P_PUBLICATION, parent: SECTION_P, model: 'component_publication' },
		{ tipo: PORTAL_PN, parent: SECTION_P, model: 'component_portal' },
		{ tipo: SECTION_C, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzdhp C' } },
		{ tipo: C_TERM, parent: SECTION_C, model: 'component_autocomplete_hi' },
		{ tipo: C_PARENT, parent: SECTION_C, model: 'component_relation_parent' },
		{
			tipo: 'zzdhp88',
			parent: SECTION_C,
			model: 'section_map',
			properties: { thesaurus: { term: C_TERM, parent: C_PARENT } },
		},
		{ tipo: SECTION_S, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzdhp S' } },
		{
			tipo: PORTAL_U,
			parent: SECTION_S,
			model: 'component_portal',
			term: { 'lg-spa': 'zzdhp to U' },
			order_number: 1,
		},
		{ tipo: SECTION_U, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzdhp U' } },
		{
			tipo: NUMBER_U,
			parent: SECTION_U,
			model: 'component_number',
			term: { 'lg-spa': 'zzdhp number' },
			order_number: 1,
		},
		{
			tipo: PORTAL_UV,
			parent: SECTION_U,
			model: 'component_portal',
			term: { 'lg-spa': 'zzdhp U to V' },
			order_number: 2,
		},
		{ tipo: U_CODE, parent: SECTION_U, model: 'component_input_text', is_translatable: false },
		{ tipo: SECTION_V, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzdhp V' } },
		{
			tipo: NUMBER_V,
			parent: SECTION_V,
			model: 'component_number',
			term: { 'lg-spa': 'zzdhp V number' },
			order_number: 1,
		},
		{ tipo: SECTION_T, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzdhp T' } },
		{
			tipo: PORTAL_TU,
			parent: SECTION_T,
			model: 'component_portal',
			term: { 'lg-spa': 'zzdhp T to U' },
			order_number: 1,
		},
		{ tipo: SECTION_R, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzdhp R' } },
		{
			tipo: 'zzdhp40',
			parent: 'dd1190',
			model: 'diffusion_domain',
			term: { 'lg-spa': DOMAIN_NAME },
		},
		{
			tipo: 'zzdhp41',
			parent: 'zzdhp40',
			model: 'diffusion_group',
			term: { 'lg-spa': 'zzdhp group' },
		},
		{
			tipo: ELEMENT,
			parent: 'zzdhp41',
			model: 'diffusion_element',
			term: { 'lg-spa': 'zzdhp sql element' },
			properties: { diffusion: { type: 'sql' } },
		},
		{ tipo: 'zzdhp43', parent: ELEMENT, model: 'database', term: { 'lg-spa': 'zzdhp_db' } },
		{
			tipo: 'zzdhp44',
			parent: 'zzdhp43',
			model: 'table',
			term: { 'lg-spa': 'zzdhp_host' },
			relations: [{ tipo: HOST }],
		},
		fieldNode(
			EMPTY_FIELD,
			'zzdhp44',
			'hoards',
			[
				{ tipo: PORTAL_S, section_tipo: 'self', parent: 'self', empty_value: ['0'] },
				{ tipo: PORTAL_U, section_tipo: SECTION_S, parent: PORTAL_S },
			],
			PORTAL_S,
			1,
		),
		fieldNode(
			CONTROL_FIELD,
			'zzdhp44',
			'hoards_control',
			[
				{ tipo: PORTAL_S, section_tipo: 'self', parent: 'self' },
				{ tipo: PORTAL_U, section_tipo: SECTION_S, parent: PORTAL_S },
			],
			PORTAL_S,
			2,
		),
		fieldNode(
			FRAME_FIELD,
			'zzdhp44',
			'main_frames',
			[
				{ tipo: MAIN_1, section_tipo: 'self', parent: 'self' },
				{ tipo: FRAME_SLOT, section_tipo: 'self', parent: MAIN_1 },
			],
			MAIN_1,
			3,
			'parser_locator::get_locator',
		),
		// HOST → T → U → number: the values and the placeholder of the NESTED hop are
		// grouped by record identity (text_format group_by_section_id).
		nestedField(NESTED_FIELD, 'nested_numbers', 4, [
			{ id: 'a', tipo: NUMBER_U, parent: PORTAL_TU },
		]),
		// …one link deeper: the hop's child is a relation, the chain still ends in a value.
		nestedField('zzdhp49', 'nested_deep_numbers', 5, [
			{ tipo: PORTAL_UV, parent: PORTAL_TU },
			{ id: 'a', tipo: NUMBER_V, parent: PORTAL_UV },
		]),
		// …beside a relation child of ANOTHER section, which never applies to these records.
		nestedField('zzdhp50', 'nested_scoped_numbers', 6, [
			{ id: 'a', tipo: NUMBER_U, section_tipo: SECTION_U, parent: PORTAL_TU },
			{ id: 'a', tipo: PORTAL_U, section_tipo: SECTION_S, parent: PORTAL_TU },
		]),
		// The placeholder of a hop reaches a column-aware merge.
		processField('zzdhp51', 'hoards_merged', 7, PORTAL_S, {
			ddo_map: [
				{ tipo: PORTAL_S, section_tipo: 'self', parent: 'self', empty_value: ['0'] },
				{ tipo: PORTAL_U, section_tipo: SECTION_S, parent: PORTAL_S },
			],
			parser: [
				{ fn: SECTION_ID, options: { split: true } },
				{ fn: 'parser_helper::merge', options: {} },
			],
			output_format: 'json',
		}),
		processField('zzdhp52', 'relatives', 8, PARENTS, { ddo_map: RELATIVES, parser: JOIN }),
		processField('zzdhp53', 'relatives_published', 9, PARENTS, {
			ddo_map: RELATIVES,
			parser: JOIN,
			filter_unpublishable: true,
		}),
		processField('zzdhp54', 'term_path', 10, PORTAL_C, {
			ddo_map: TERM_PATH,
			parser: parentsStep({}),
			output_format: 'json',
		}),
		processField('zzdhp55', 'term_path_first', 11, PORTAL_C, {
			ddo_map: TERM_PATH,
			parser: parentsStep({ untranslated: 'first' }),
			output_format: 'json',
		}),
		processField('zzdhp56', 'term_path_of_n', 12, PORTAL_C, {
			ddo_map: TERM_PATH,
			parser: parentsStep({ parent_section_tipo: SECTION_N }),
			output_format: 'json',
		}),
		processField('zzdhp57', 'term_path_of_s', 13, PORTAL_C, {
			ddo_map: TERM_PATH,
			parser: parentsStep({ parent_section_tipo: SECTION_S }),
			output_format: 'json',
		}),
		processField('zzdhp58', 'links', 14, IRI, {
			ddo_map: [{ tipo: IRI, section_tipo: 'self', parent: 'self' }],
			output_format: 'json',
		}),
		...[
			['zzdhp59', 'related_stored', {}, {}],
			['zzdhp60', 'related_row', { calculated_references: 'row_language' }, {}],
			[
				'zzdhp61',
				'related_main',
				{ calculated_references: 'main_language' },
				{ mark_untranslated: true },
			],
		].map(([tipo, name, hop, options], index) =>
			processField(tipo as string, name as string, 15 + index, RELATED, {
				ddo_map: [
					{ tipo: RELATED, section_tipo: 'self', parent: 'self', ...(hop as object) },
					...RELATED_FIELDS,
				],
				parser: relatedMerge(options as Record<string, unknown>),
				output_format: 'string',
			}),
		),
		processField('zzdhp76', 'one_record', 18, MAIN_1, {
			ddo_map: levelPath({}, U_NUMBER),
			parser: relatedMerge({ values_separator: ',' }),
			output_format: 'string',
		}),
		processField('zzdhp77', 'inner_records', 19, MAIN_1, {
			ddo_map: levelPath({ level: 'record' }, U_NUMBER),
			parser: relatedMerge({ values_separator: ',' }),
			output_format: 'string',
		}),
		processField('zzdhp78', 'outer_groups', 20, MAIN_1, {
			ddo_map: levelPath({}, U_TO_V),
			parser: [{ fn: SECTION_ID }],
			output_format: 'json',
		}),
		processField('zzdhp79', 'inner_groups', 21, MAIN_1, {
			ddo_map: levelPath({ level: 'group' }, U_TO_V),
			parser: [{ fn: SECTION_ID }],
			output_format: 'json',
		}),
		processField('zzdhp94', 'inner_groups_text', 22, MAIN_1, {
			ddo_map: levelPath({ level: 'group' }, U_NUMBER),
			parser: relatedMerge({ groups_separator: ' / ' }),
			output_format: 'string',
		}),
		processField('zzdhp95', 'text_only', 23, HOST_AREA, {
			ddo_map: [{ tipo: HOST_AREA, section_tipo: 'self', parent: 'self', fn: 'get_plain_text' }],
			parser: JOIN,
		}),
		processField('zzdhp102', 'group_terms', 30, PORTAL_C, {
			ddo_map: [
				{ tipo: PORTAL_G, section_tipo: 'self', parent: 'self', level: 'group' },
				{ tipo: PARENTS, section_tipo: HOST, parent: PORTAL_G },
			],
			parser: parentsStep({ merge: 'string', groups_separator: ' / ' }),
			output_format: 'string',
		}),
		processField('zzdhp105', 'two_sources', 31, PORTAL_TWO, {
			ddo_map: [
				{ tipo: PORTAL_TWO, section_tipo: 'self', parent: 'self' },
				{ id: 'l', tipo: HOST_CODE, section_tipo: HOST, parent: PORTAL_TWO },
				{ id: 'l', tipo: HOST_TEXT, section_tipo: HOST, parent: PORTAL_TWO },
				{ id: 'z', tipo: N_CODE, section_tipo: SECTION_N, parent: PORTAL_TWO },
			],
			parser: [
				{ ...relatedMerge({ fields_separator: ', ' })[0], id: 'l' },
				...relatedMerge({ empty_columns: false, records_separator: ' # ' }),
			],
			output_format: 'string',
		}),
		processField('zzdhp107', 'paired_by_record', 32, MAIN_1, {
			ddo_map: levelPath({}, [
				{ id: 'n', tipo: NUMBER_U, parent: PORTAL_TU },
				{ id: 'c', tipo: U_CODE, parent: PORTAL_TU },
			]),
			parser: [{ fn: 'parser_map::custom', options: { map: [{ pair: '${n}, ${c}' }] } }],
			output_format: 'json',
		}),
		processField('zzdhp108', 'own_order', 33, PORTAL_TWO, {
			ddo_map: [{ tipo: PORTAL_TWO, section_tipo: 'self', parent: 'self' }],
			parser: [{ fn: 'parser_locator::get_locator' }],
			output_format: 'json',
		}),
		...[
			['zzdhp213', 'names', {}],
			['zzdhp214', 'names_unchecked', { is_publishable: true }],
		].map(([tipo, name, properties], index) => {
			const node = processField(tipo as string, name as string, 34 + index, PORTAL_P, {
				ddo_map: [
					{ tipo: PORTAL_P, section_tipo: 'self', parent: 'self' },
					{ tipo: PORTAL_PN, section_tipo: SECTION_P, parent: PORTAL_P },
					{ tipo: N_CODE, section_tipo: SECTION_N, parent: PORTAL_PN },
				],
				parser: JOIN,
			});
			return { ...node, properties: { ...node.properties, ...(properties as object) } };
		}),
		...['decoded', 'stored'].map((entities, index) =>
			processField(`zzdhp${96 + index}`, `entities_${entities}`, 24 + index, HOST_AREA, {
				ddo_map: [
					{
						tipo: HOST_AREA,
						section_tipo: 'self',
						parent: 'self',
						fn: 'parse_tag_to_html',
						options: { entities },
					},
				],
			}),
		),
		processField('zzdhp98', 'text_translated', 26, HOST_AREA, {
			ddo_map: [{ tipo: HOST_AREA, section_tipo: 'self', parent: 'self' }],
			untranslated: 'empty',
		}),
		processField('zzdhp99', 'image', 27, IMAGE, {
			ddo_map: [{ tipo: IMAGE, section_tipo: 'self', parent: 'self' }],
		}),
		...[
			['zzdhp100', 'search', {}],
			['zzdhp101', 'search_plain', { plain_text: true }],
		].map(([tipo, name, options], index) =>
			processField(tipo as string, name as string, 28 + index, HOST_AREA, {
				parser: [
					{
						fn: 'parser_global::merge_columns',
						options: { columns: ['zzdhp98', 'zzdhp60'], ...(options as object) },
					},
				],
			}),
		),
		processField('zzdhp223', 'dated_term', 36, PORTAL_D, {
			ddo_map: [{ tipo: PORTAL_D, section_tipo: 'self', parent: 'self' }],
			parser: parentsStep({}),
			output_format: 'json',
		}),
		recordSlots('zzdhp224', 'record_slots', 37, SECTION_U, [
			{
				id: 'a',
				tipo: PORTAL_TU,
				section_tipo: SECTION_T,
				parent: PORTAL_T3,
				level: 'record',
				empty_value: ['0'],
			},
			{ id: 'a', ...U_NUMBER[0] },
		]),
		recordSlots('zzdhp225', 'record_slots_below', 38, SECTION_V, [
			{ tipo: PORTAL_TU, section_tipo: SECTION_T, parent: PORTAL_T3, level: 'record' },
			{ id: 'a', ...U_TO_V[0], empty_value: ['0'] },
			{ id: 'a', tipo: NUMBER_V, section_tipo: SECTION_V, parent: PORTAL_UV },
		]),
		...[
			['zzdhp226', 'only_untranslated', 'zzdhp98'],
			['zzdhp227', 'only_replaced', RENAMED],
		].map(([tipo, name, source], index) =>
			processField(tipo as string, name as string, 39 + index, HOST_AREA, {
				parser: [{ fn: 'parser_global::merge_columns', options: { columns: [source] } }],
			}),
		),
		...['row_language', 'main_language'].map((mode, index) =>
			processField(`zzdhp${228 + index}`, `derived_terms_${mode}`, 41 + index, RELATED, {
				ddo_map: [
					{ tipo: RELATED, section_tipo: 'self', parent: 'self', calculated_references: mode },
				],
				parser: parentsStep({ merge: 'string', include_parents: false }),
				output_format: 'string',
			}),
		),
		processField('zzdhp230', 'derived_labels', 43, RELATED, {
			ddo_map: [
				{
					tipo: RELATED,
					section_tipo: 'self',
					parent: 'self',
					fn: 'map_locator_to_section_label',
					calculated_references: 'main_language',
				},
			],
			parser: JOIN,
		}),
		processField('zzdhp231', 'derived_without_main', 44, RELATED, {
			ddo_map: [
				{
					tipo: RELATED,
					section_tipo: 'self',
					parent: 'self',
					calculated_references: 'main_language',
				},
				{ tipo: HOST_AREA, section_tipo: HOST, parent: RELATED },
			],
			parser: relatedMerge({}),
			output_format: 'string',
		}),
		// The refusals: one element, every field carries one defect.
		{
			tipo: BAD_ELEMENT,
			parent: 'zzdhp41',
			model: 'diffusion_element',
			term: { 'lg-spa': 'zzdhp bad element' },
			properties: { diffusion: { type: 'sql' } },
		},
		{ tipo: 'zzdhp63', parent: BAD_ELEMENT, model: 'database', term: { 'lg-spa': 'zzdhp_bad_db' } },
		{
			tipo: 'zzdhp64',
			parent: 'zzdhp63',
			model: 'table',
			term: { 'lg-spa': 'zzdhp_bad' },
			relations: [{ tipo: HOST }],
		},
		fieldNode(
			'zzdhp65',
			'zzdhp64',
			'frame_parent_not_in_map',
			[{ tipo: FRAME_SLOT, section_tipo: 'self', parent: MAIN_2 }],
			FRAME_SLOT,
			1,
		),
		fieldNode(
			'zzdhp66',
			'zzdhp64',
			'frame_parent_without_slot',
			[
				{ tipo: PORTAL_S, section_tipo: 'self', parent: 'self' },
				{ tipo: FRAME_SLOT, section_tipo: 'self', parent: PORTAL_S },
			],
			PORTAL_S,
			2,
		),
		fieldNode(
			'zzdhp67',
			'zzdhp64',
			'empty_value_malformed',
			[{ tipo: PORTAL_S, section_tipo: 'self', parent: 'self', empty_value: '0' }],
			PORTAL_S,
			3,
		),
		fieldNode(
			'zzdhp68',
			'zzdhp64',
			'empty_value_on_terminal',
			[{ tipo: HOST_TEXT, section_tipo: 'self', parent: 'self', empty_value: ['0'] }],
			HOST_TEXT,
			4,
		),
		processField(
			'zzdhp69',
			'untranslated_misspelt',
			5,
			PORTAL_C,
			{ ddo_map: TERM_PATH, parser: parentsStep({ untranslated: 'frist' }) },
			'zzdhp64',
		),
		processField(
			'zzdhp74',
			'quotes_misspelt',
			6,
			HOST_TEXT,
			{
				ddo_map: [
					{
						tipo: HOST_TEXT,
						section_tipo: 'self',
						parent: 'self',
						fn: 'parse_tag_to_html',
						options: { attribute_quotes: 'rwa' },
					},
				],
			},
			'zzdhp64',
		),
		processField(
			'zzdhp75',
			'geometry_misspelt',
			7,
			HOST_TEXT,
			{
				ddo_map: [
					{
						tipo: HOST_TEXT,
						section_tipo: 'self',
						parent: 'self',
						fn: 'get_geolocation_data',
						options: { geometry: 'ring' },
					},
				],
			},
			'zzdhp64',
		),
		...(
			[
				['level_misspelt', { ddo_map: levelPath({ level: 'groups' }, U_NUMBER), parser: JOIN }],
				[
					'level_on_terminal',
					{ ddo_map: [{ tipo: HOST_TEXT, section_tipo: 'self', level: 'group' }] },
				],
				[
					'level_twice',
					{
						ddo_map: [
							{ tipo: MAIN_1, section_tipo: 'self', level: 'record' },
							{ tipo: PORTAL_TU, section_tipo: SECTION_T, parent: MAIN_1, level: 'record' },
							...U_NUMBER,
						],
						parser: JOIN,
					},
				],
				[
					'references_misspelt',
					{
						ddo_map: [
							{ tipo: RELATED, section_tipo: 'self', calculated_references: true },
							...RELATED_FIELDS,
						],
						parser: JOIN,
					},
				],
				[
					'references_on_portal',
					{
						ddo_map: levelPath({ calculated_references: 'row_language' }, U_NUMBER),
						parser: JOIN,
					},
				],
				[
					'groups_nobody_makes',
					{
						ddo_map: levelPath({}, U_NUMBER),
						parser: relatedMerge({ groups_separator: ' / ' }),
					},
				],
				[
					'untranslated_policy_misspelt',
					{ ddo_map: [{ tipo: HOST_TEXT, section_tipo: 'self' }], untranslated: 'blank' },
				],
				[
					'keep_misspelt',
					{
						ddo_map: [{ tipo: HOST_TEXT, section_tipo: 'self' }],
						parser: [{ fn: 'parser_text::strip_html', options: { keep: '<img>' } }],
					},
				],
				[
					'point_fallback_misspelt',
					{
						ddo_map: [
							{
								tipo: HOST_TEXT,
								section_tipo: 'self',
								fn: 'get_geojson_data',
								options: { point_fallback: 'none' },
							},
						],
					},
				],
			] as const
		).map(([name, process], index) =>
			processField(`zzdhp${110 + index}`, name, 8 + index, MAIN_1, process, 'zzdhp64'),
		),
		// Compile-only: a root LITERAL main + its scoped dataframe. The main is
		// not a leaf column (it is the frame's parent ddo) — the compiled hop
		// carries no `parent` (root level), only mainComponentTipo.
		{
			tipo: LEAF_ELEMENT,
			parent: 'zzdhp41',
			model: 'diffusion_element',
			term: { 'lg-spa': 'zzdhp leaf element' },
			properties: { diffusion: { type: 'sql' } },
		},
		{
			tipo: 'zzdhp71',
			parent: LEAF_ELEMENT,
			model: 'database',
			term: { 'lg-spa': 'zzdhp_leaf_db' },
		},
		{
			tipo: 'zzdhp72',
			parent: 'zzdhp71',
			model: 'table',
			term: { 'lg-spa': 'zzdhp_leaf' },
			relations: [{ tipo: HOST }],
		},
		fieldNode(
			LITERAL_FRAME_FIELD,
			'zzdhp72',
			'literal_frames',
			[
				{ tipo: HOST_TEXT, section_tipo: 'self', parent: 'self' },
				{ tipo: FRAME_SLOT, section_tipo: 'self', parent: HOST_TEXT },
			],
			HOST_TEXT,
			1,
			'parser_locator::get_locator',
		),
	],
	records: [
		{
			section_tipo: HOST,
			section_id: 1,
			columns: {
				iri: {
					[IRI]: [
						{ id: 1, iri: 'https://a.example/1', lang: 'lg-nolan' },
						{ id: 2, iri: 'https://a.example/2', title: 'stored', lang: 'lg-nolan' },
						{ id: 3, iri: 'https://a.example/3', lang: 'lg-nolan' },
					],
					[IRI_2]: [
						{
							id: 1,
							iri: 'https://img.example/1.jpg',
							lang: 'lg-nolan',
							dataframe: [{ section_id: 1 }],
						},
					],
				},
				string: {
					[HOST_AREA]: [
						{
							id: 1,
							lang: 'lg-spa',
							value: '<p>uno&nbsp;[index-n-1-label in one-data::data]dos</p>',
						},
					],
				},
				relation: {
					[PARENTS]: [1, 2].map((id) => locator(SECTION_N, id, PARENTS, { id, type: 'dd47' })),
					[PORTAL_C]: [locator(SECTION_C, 1, PORTAL_C, { id: 1 })],
					[PORTAL_P]: [1, 2].map((id) => locator(SECTION_P, id, PORTAL_P, { id })),
					[PORTAL_D]: [locator(SECTION_D, 1, PORTAL_D, { id: 1 })],
					[PORTAL_T3]: [locator(SECTION_T, 3, PORTAL_T3, { id: 1 })],
					[PORTAL_TWO]: [
						locator(SECTION_N, 1, PORTAL_TWO, { id: 2 }), // stored against the tipo order
						locator(HOST, 2, PORTAL_TWO, { id: 1 }),
					],
					[PORTAL_G]: [2, 3].map((id, index) => locator(HOST, id, PORTAL_G, { id: index + 1 })),
					[RELATED]: [locator(HOST, 2, RELATED, { id: 1, type: 'dd89', type_rel: 'dd467' })],
					dd560: [1, 2].map((idKey) => ({
						id: idKey,
						type: 'dd490',
						section_tipo: 'dd1706',
						section_id: LABEL_ID,
						from_component_tipo: 'dd560',
						main_component_tipo: IRI,
						id_key: idKey,
					})),
					[PORTAL_S]: [
						locator(SECTION_S, 1, PORTAL_S, { id: 1 }),
						locator(SECTION_S, 2, PORTAL_S, { id: 2 }),
						locator(SECTION_S, 3, PORTAL_S, { id: 3 }),
						// FOREIGN to the child ddo's section: no child applies (the whitelist branch).
						locator(SECTION_U, 9, PORTAL_S, { id: 4 }),
					],
					[MAIN_1]: [
						locator(SECTION_T, 1, MAIN_1, { id: 1 }),
						locator(SECTION_T, 2, MAIN_1, { id: 2 }),
					],
					[MAIN_2]: [locator(SECTION_T, 1, MAIN_2, { id: 1 })],
					// ONE slot, two mains: frames of MAIN_1 (id_key 1, 2) and of MAIN_2 (id_key 1).
					[FRAME_SLOT]: [frame(11, MAIN_1, 1), frame(12, MAIN_1, 2), frame(13, MAIN_2, 1)],
				},
			},
		},
		// 2 is stored by 1 and has no English name; 3 stores 1, so 1 only derives it.
		{
			section_tipo: HOST,
			section_id: 2,
			columns: {
				string: {
					[HOST_CODE]: [{ id: 1, lang: 'lg-nolan', value: '2/a' }],
					[HOST_TEXT]: [{ id: 1, lang: 'lg-spa', value: 'dos' }],
				},
				relation: { [PARENTS]: [locator(SECTION_N, 1, PARENTS, { id: 1, type: 'dd47' })] },
			},
		},
		{
			section_tipo: HOST,
			section_id: 3,
			columns: {
				string: {
					[HOST_CODE]: [{ id: 1, lang: 'lg-nolan', value: '3/a' }],
					[HOST_TEXT]: [
						{ id: 1, lang: 'lg-spa', value: 'tres' },
						{ id: 2, lang: 'lg-eng', value: 'three' },
					],
					// held in two languages, neither of them the main one
					[HOST_AREA]: [
						{ id: 1, lang: 'lg-cat', value: 'Cap' },
						{ id: 2, lang: 'lg-fra', value: 'Tête' },
					],
				},
				relation: {
					[PARENTS]: [locator(SECTION_N, 2, PARENTS, { id: 1, type: 'dd47' })],
					[RELATED]: [locator(HOST, 1, RELATED, { id: 1, type: 'dd89', type_rel: 'dd467' })],
				},
			},
		},
		{
			section_tipo: SECTION_S,
			section_id: 1,
			columns: { relation: { [PORTAL_U]: [locator(SECTION_U, 1, PORTAL_U)] } },
		},
		{
			section_tipo: SECTION_T,
			section_id: 1,
			columns: {
				relation: {
					[PORTAL_TU]: [21, 22, 23].map((id) => locator(SECTION_U, id, PORTAL_TU)),
				},
			},
		},
		{
			section_tipo: SECTION_T,
			section_id: 3,
			columns: {
				relation: {
					[PORTAL_TU]: [21, 25, 23, 26].map((id) => locator(SECTION_U, id, PORTAL_TU)),
				},
			},
		},
		// no number of their own, nor on the V record they name (V/9 does not exist)
		...[25, 26].map((id) => ({
			section_tipo: SECTION_U,
			section_id: id,
			columns: { relation: { [PORTAL_UV]: [locator(SECTION_V, 9, PORTAL_UV)] } },
		})),
		{
			section_tipo: SECTION_D,
			section_id: 1,
			columns: {
				string: {
					[D_NAME]: [
						{ id: 1, lang: 'lg-spa', value: 'Guerra' },
						{ id: 2, lang: 'lg-eng', value: 'War' },
					],
				},
				date: { [D_DATE]: [{ id: 1, start: { year: 1936 } }] },
				number: { [D_NUMBER]: [{ id: 1, value: 7 }] },
			},
		},
		{
			section_tipo: SECTION_U,
			section_id: 21,
			columns: {
				number: { [NUMBER_U]: [{ id: 1, value: 24.5 }] },
				relation: { [PORTAL_UV]: [locator(SECTION_V, 1, PORTAL_UV)] },
			},
		},
		{
			section_tipo: SECTION_V,
			section_id: 1,
			columns: { number: { [NUMBER_V]: [{ id: 1, value: 5 }] } },
		},
		{
			section_tipo: SECTION_V,
			section_id: 2,
			columns: { number: { [NUMBER_V]: [{ id: 1, value: 6 }] } },
		},
		// U/22 holds NO number: the MIDDLE slot of the nested list.
		{
			section_tipo: SECTION_U,
			section_id: 22,
			columns: {
				number: {},
				string: { [U_CODE]: [{ id: 1, lang: 'lg-nolan', value: 'b' }] },
			},
		},
		{
			section_tipo: SECTION_U,
			section_id: 23,
			columns: {
				string: { [U_CODE]: [{ id: 1, lang: 'lg-nolan', value: 'c' }] },
				number: { [NUMBER_U]: [{ id: 1, value: 8 }] },
				relation: { [PORTAL_UV]: [locator(SECTION_V, 2, PORTAL_UV)] },
			},
		},
		// N/1 is published, N/2 is not; both carry a term of two parts.
		...[1, 2].map((id) => ({
			section_tipo: SECTION_N,
			section_id: id,
			columns: {
				string: {
					[N_CODE]: [{ id: 1, lang: 'lg-nolan', value: `0${id}` }],
					[N_NAME]: [
						{ id: 1, lang: 'lg-spa', value: `Arse${id}` },
						{ id: 2, lang: 'lg-spa', value: `Saguntum${id}` },
					],
				},
				relation: {
					[N_PUBLICATION]: [
						{
							id: 1,
							type: 'dd151',
							section_tipo: 'dd64',
							section_id: id,
							from_component_tipo: N_PUBLICATION,
						},
					],
				},
			},
		})),
		// P/1 is published, P/2 is not; both name N/1 (published) and N/2 (not).
		...[1, 2].map((id) => ({
			section_tipo: SECTION_P,
			section_id: id,
			columns: {
				relation: {
					[P_PUBLICATION]: [locator('dd64', id, P_PUBLICATION, { id: 1 })],
					[PORTAL_PN]: [1, 2].map((target) =>
						locator(SECTION_N, target, PORTAL_PN, { id: target }),
					),
				},
			},
		})),
		// C/1 under C/2: their terms are links, to N/1 and to S/1 (which has no term).
		{
			section_tipo: SECTION_C,
			section_id: 1,
			columns: {
				relation: {
					[C_TERM]: [locator(SECTION_N, 1, C_TERM, { id: 1 })],
					[C_PARENT]: [locator(SECTION_C, 2, C_PARENT, { id: 1, type: 'dd47' })],
				},
			},
		},
		{
			section_tipo: SECTION_C,
			section_id: 2,
			columns: { relation: { [C_TERM]: [locator(SECTION_S, 1, C_TERM, { id: 1 })] } },
		},
		// S/2 holds NO child value: the locator its parent points to resolves empty.
		{ section_tipo: SECTION_S, section_id: 2, columns: { relation: {} } },
		{
			section_tipo: SECTION_S,
			section_id: 3,
			columns: { relation: { [PORTAL_U]: [locator(SECTION_U, 3, PORTAL_U)] } },
		},
	],
});

/** The table the core label section lives in (resolved, never hardcoded). */
async function labelTable(): Promise<string> {
	const table = await getMatrixTableFromTipo('dd1706');
	if (table === null) throw new Error('dd1706 resolves to no matrix table');
	return table;
}

let tree: VirtualDiffusionTree;
let plan: PublicationPlan;

/** The compiled plan with its section changed. */
const planWith = (change: Partial<PublicationPlan['sections'][number]>): PublicationPlan => ({
	...plan,
	sections: plan.sections.map((section) => ({ ...section, ...change })),
});

async function run(runPlan: PublicationPlan = plan): Promise<{
	columns: Record<string, string | null>;
	byLang: Record<string, Record<string, string | null>>;
	errors: FieldResolutionError[];
}> {
	let columns: Record<string, string | null> | null = null;
	const byLang: Record<string, Record<string, string | null>> = {};
	const errors: FieldResolutionError[] = [];
	for await (const batch of resolvePublication(runPlan, {
		sectionTipo: HOST,
		runStartedAt: 1_751_700_000,
		tree,
		maxLevels: 0,
		sqo: { section_tipo: HOST, filter_by_locators: [{ section_tipo: HOST, section_id: '1' }] },
	})) {
		errors.push(...batch.errors);
		for (const row of batch.rows) {
			if (columns === null) columns = row.columns;
			byLang[String(row.lang)] = row.columns;
		}
	}
	if (columns === null) throw new Error('the host record produced no row');
	return { columns, byLang, errors };
}

describe.if(DB_READY)('ddo hop keys: empty_value + main-scoped dataframe (T2-DIF-2/3)', () => {
	let outcome: Awaited<ReturnType<typeof run>>;

	beforeAll(async () => {
		await assertTestDatabase('diffusion_ddo_hop_native');
		await dropSituation(SITUATION);
		await ensureSituation(SITUATION);
		await createScratchRecord(
			'dd1706',
			LABEL_ID,
			{ string: { dd1715: [{ id: 1, lang: 'lg-spa', value: 'zzdhp label' }] } },
			{ table: await labelTable() },
		);
		await clearOntologyDerivedCaches();
		const built = await buildVirtualDiffusionTree(DOMAIN_NAME);
		if (built === null) throw new Error(`no dd1190 domain node is named '${DOMAIN_NAME}'`);
		tree = built;
		plan = await compileElementPlan(ELEMENT, { tree });
		outcome = await run();
	}, 120_000);

	afterAll(async () => {
		await assertTestDatabase('diffusion_ddo_hop_native');
		await cleanScratchRecord('dd1706', LABEL_ID, await labelTable());
		expect(await dropSituation(SITUATION)).toBe(0);
		await clearOntologyDerivedCaches();
	}, 120_000);

	test('the run resolves without errors', () => {
		expect(outcome.errors).toEqual([]);
	});

	test('DIF-2: empty_value compiles onto the hop', () => {
		const field = plan.sections[0]?.fields.find((candidate) => candidate.id === EMPTY_FIELD);
		const hop = field?.sourceChain.find(
			(step): step is Extract<ResolveStep, { kind: 'relation-hop' }> =>
				step.kind === 'relation-hop' && step.tipo === PORTAL_S,
		);
		expect(hop?.emptyValue).toBe('0');
	});

	test('DIF-2: an empty locator and a foreign one → one placeholder each, in its slot', () => {
		const value = outcome.columns.hoards ?? null;
		expect(value).not.toBeNull();
		expect(cellIds(value)).toEqual(['1', '0', '3', '0']);
	});

	test('DIF-2 control: without empty_value the empty locator leaves no slot', () => {
		const value = outcome.columns.hoards_control ?? null;
		expect(cellIds(value)).toEqual(['1', '3']);
	});

	test('DIF-2: a NESTED hop over a value component keeps the placeholder in its slot', () => {
		// RED before WC-2026-12-23-diffusion-nested-empty-value-order: `[24.5,8,null]`.
		expect(outcome.columns.nested_numbers).toBe('[24.5,null,8]');
	});

	test('DIF-2: …and when the value component is further down the chain', () => {
		expect(outcome.columns.nested_deep_numbers).toBe('[5,null,6]');
	});

	test('DIF-2: …and beside a relation child scoped to another section', () => {
		expect(outcome.columns.nested_scoped_numbers).toBe('[24.5,null,8]');
	});

	test('a merge keeps the placeholder in its slot (WC-2026-12-24-diffusion-merge-values)', () => {
		expect(JSON.parse(String(outcome.columns.hoards_merged))).toEqual(['1', '0', '3', '0']);
	});

	test('filter_unpublishable drops an unpublished parent; without it both publish', () => {
		expect(outcome.columns.relatives).toBe('Arse1 | Saguntum1 | Arse2 | Saguntum2');
		expect(outcome.columns.relatives_published).toBe('Arse1 | Saguntum1');
	});

	test('an unpublished record names nobody; a published one names its unpublished people', () => {
		// RED before WC-2026-12-26-diffusion-unpublished-owner-names-nobody: `01 | 02 | 02`.
		expect(outcome.columns.names).toBe('01 | 02');
		// `is_publishable: true` skips every check, on both steps.
		expect(outcome.columns.names_unchecked).toBe('01 | 02 | 01 | 02');
	});

	test('an index hop keeps its references whatever the column declares', () => {
		for (const model of ['component_relation_parent', 'component_relation_children']) {
			expect([
				__test.keepsUnpublishable(model, false),
				__test.keepsUnpublishable(model, true),
			]).toEqual([true, false]);
		}
		expect(__test.keepsUnpublishable('component_relation_index', true)).toBe(true);
		expect(__test.keepsUnpublishable('component_portal', false)).toBe(false);
	});

	test("a node named by a link publishes that record's term, part by part", () => {
		const path = (name: string, lang: string) =>
			JSON.parse(String(outcome.byLang[lang]?.[name] ?? 'null'));
		// C/2's link has no term: the ancestor publishes no node.
		expect(path('term_path', 'lg-spa')).toEqual(['01, Arse1 | Saguntum1']);
		expect(path('term_path', 'lg-eng')).toEqual(['01, Arse1 | Saguntum1']);
		expect(path('term_path_first', 'lg-spa')).toEqual(['01, Arse1 | Saguntum1']);
		expect(path('term_path_first', 'lg-eng')).toEqual(['01, Arse1']);
	});

	test('parent_section_tipo answers for the section the term links to', () => {
		expect(JSON.parse(String(outcome.columns.term_path_of_n))).toEqual(['01, Arse1 | Saguntum1']);
		expect(outcome.columns.term_path_of_s ?? null).toBeNull();
	});

	test('a raw iri column fills a missing title from the label and keeps a stored one', () => {
		const items = JSON.parse(String(outcome.columns.links)) as Record<string, unknown>[];
		expect(items.map((item) => [item.id, item.title])).toEqual([
			[1, 'zzdhp label'],
			[2, 'stored'],
			[3, undefined],
		]);
	});

	// WC-2026-12-24-diffusion-calculated-references
	test('calculated_references adds what the record derives, in the row or the main language', () => {
		const cells = (name: string) =>
			['lg-spa', 'lg-eng'].map((lang) => outcome.byLang[lang]?.[name]);
		expect(cells('related_stored')).toEqual(['2/a | dos', '2/a | dos']);
		expect(cells('related_row')).toEqual(['2/a | dos<br>3/a | tres', '2/a | dos<br>3/a | three']);
		expect(cells('related_main')).toEqual([
			'2/a | dos<br>3/a | tres',
			'2/a | <mark>dos</mark><br>3/a | tres',
		]);
	});

	test('main_language also decides the terms and the section labels of a derived reference', () => {
		// RED before: the hop reads no child, so 'dos - three' and the English label twice.
		const cells = (name: string) =>
			['lg-spa', 'lg-eng'].map((lang) => outcome.byLang[lang]?.[name]);
		expect(cells('derived_terms_row_language')).toEqual(['dos - tres', 'dos - three']);
		expect(cells('derived_terms_main_language')).toEqual(['dos - tres', 'dos - tres']);
		const { 'lg-spa': main, 'lg-eng': english } = HOST_LABEL;
		expect(cells('derived_labels')).toEqual([`${main} | ${main}`, `${english} | ${main}`]);
	});

	test('a derived text with no main language publishes one translation, never all joined', () => {
		// RED before: 'Cap | Tête' in every row.
		const held: Record<string, string> = { 'lg-cat': 'Cap', 'lg-fra': 'Tête' };
		const first = [...plan.langPolicy.langs, 'lg-cat'].find((lang) => lang in held) as string;
		for (const lang of ['lg-spa', 'lg-eng']) {
			expect(outcome.byLang[lang]?.derived_without_main).toBe(held[first] as string);
		}
	});

	test('a derived reference is named by the column, not queued for publication', async () => {
		const fields = (plan.sections[0]?.fields ?? []).filter(
			({ columnName }) => columnName === 'related_row',
		);
		expect(fields).toHaveLength(1);
		const published: number[] = [];
		for await (const batch of resolvePublication(planWith({ fields }), {
			sectionTipo: HOST,
			runStartedAt: 1_751_700_000,
			tree,
			maxLevels: 1,
			sqo: { section_tipo: HOST, filter_by_locators: [{ section_tipo: HOST, section_id: '1' }] },
		})) {
			published.push(...batch.records.map(({ sectionId }) => Number(sectionId)));
		}
		// 2 is stored by the record; 3 only points at it.
		expect(published.sort()).toEqual([1, 2]);
	});

	// WC-2026-12-25-diffusion-map-pairs-by-record
	test('a map pairs the handles of one record, and an empty one stays empty', () => {
		// RED before: paired by position, `24.5, b, 8, c` — U/21 took the code of U/22.
		const [row] = JSON.parse(String(outcome.columns.paired_by_record));
		expect(row.pair).toBe('24.5, , , b, 8, c');
	});

	// WC-2026-12-25-diffusion-locator-own-order
	test('stored references keep their stored order', () => {
		const items = JSON.parse(String(outcome.columns.own_order)) as Record<string, unknown>[];
		expect(items.map((item) => item.section_tipo)).toEqual([SECTION_N, HOST]);
	});

	// WC-2026-12-25-diffusion-id-merge-columns
	test('a merge with an id counts the columns of that source only', () => {
		// RED before: the N column added an empty slot, `2/a, dos,  # 01`.
		expect(outcome.columns.two_sources).toBe('01 # 2/a, dos'); // stored order: the N record first
	});

	// WC-2026-12-24-diffusion-hop-levels
	test('level names which hop makes the records and which makes the groups', () => {
		expect(outcome.columns.one_record).toBe('24.5,8');
		expect(outcome.columns.inner_records).toBe('24.5<br>8');
		expect(outcome.columns.outer_groups).toBe('["1","2"]');
		expect(outcome.columns.inner_groups).toBe('["1"] | ["2"]');
		expect(outcome.columns.inner_groups_text).toBe('24.5 / 8');
		expect(outcome.columns.group_terms).toBe('01, Arse1 | Saguntum1 / 02, Arse2 | Saguntum2');
	});

	test("the placeholders of a level: 'record' hop, or of a hop below it, keep their own slots", () => {
		// RED before: '24.5<br>0<br>0<br>8' — both placeholders carried the first hop's record.
		expect(outcome.columns.record_slots).toBe('24.5<br>0<br>8<br>0');
		expect(outcome.columns.record_slots_below).toBe('5<br>0<br>6<br>0');
	});

	test('a date and a number are parts of a term beside its name', () => {
		const term = (lang: string) => JSON.parse(String(outcome.byLang[lang]?.dated_term));
		expect(term('lg-spa')).toEqual(['Guerra, 1936, 7']);
		expect(term('lg-eng')).toEqual(['War, 1936, 7']);
	});

	// WC-2026-12-24-diffusion-plain-text-values
	test('get_plain_text drops marks and markup, and keeps the stored entities', () => {
		expect(outcome.columns.text_only).toBe('uno&nbsp;dos');
	});

	test("entities:'stored' publishes &nbsp; as written; the default publishes its character", () => {
		expect(outcome.columns.entities_stored).toContain('uno&nbsp;');
		expect(outcome.columns.entities_decoded).toContain('uno\u00a0');
	});

	test('plain_text strips the markup of a merged search column', () => {
		expect(outcome.columns.search).toContain('<br>');
		expect(outcome.columns.search_plain).toBe(
			'uno\u00a0[index-n-1-label in one-data::data]dos 2/a dos 3/a tres',
		);
		// text_translated is empty in English: the search text borrows nothing from it
		expect(outcome.byLang['lg-eng']?.search_plain).toBe('2/a dos 3/a three');
	});

	// WC-2026-12-24-diffusion-untranslated-empty
	test("untranslated:'empty' leaves an untranslated row empty; the default falls back", () => {
		expect(outcome.columns.text_translated).toContain('uno');
		expect(outcome.byLang['lg-eng']?.text_translated ?? null).toBeNull();
		expect(outcome.byLang['lg-eng']?.entities_stored).toContain('uno');
	});

	test("a merge of untranslated:'empty' columns only is empty in that language too", async () => {
		// RED before: the English row published the Spanish text.
		expect(outcome.columns.only_untranslated).toContain('uno');
		expect(outcome.byLang['lg-eng']?.only_untranslated ?? null).toBeNull();
		// …and when the source is the field that replaced the named one
		const { byLang } = await run(planWith({ replacedFields: { [RENAMED]: 'zzdhp98' } }));
		expect(byLang['lg-spa']?.only_replaced).toContain('uno');
		expect(byLang['lg-eng']?.only_replaced ?? null).toBeNull();
	});

	// WC-2026-12-24-diffusion-external-image-address
	test('an image that lives on another site publishes that address', () => {
		expect(outcome.columns.image).toBe('https://img.example/1.jpg');
	});

	test('DIF-3: the dataframe ddo compiles to a host-record hop scoped to its main', () => {
		const field = plan.sections[0]?.fields.find((candidate) => candidate.id === FRAME_FIELD);
		const hop = field?.sourceChain.find(
			(step): step is Extract<ResolveStep, { kind: 'relation-hop' }> =>
				step.kind === 'relation-hop' && step.tipo === FRAME_SLOT,
		);
		expect(hop?.mainComponentTipo).toBe(MAIN_1);
		// the main is a ROOT ddo, so its frames are read at the root: the host record
		expect(hop?.parent).toBeUndefined();
	});

	test('DIF-3: a root literal main is not a leaf column — only its scoped dataframe is', async () => {
		const leafPlan = await compileElementPlan(LEAF_ELEMENT, { tree });
		const field = leafPlan.sections[0]?.fields.find(
			(candidate) => candidate.id === LITERAL_FRAME_FIELD,
		);
		const chain = field?.sourceChain ?? [];
		// the shape under test: a component main, a parentless scoped hop
		expect(chain.map((step) => (step.kind === 'system' ? 'system' : step.kind))).toEqual([
			'component',
			'relation-hop',
		]);
		const hop = chain[1] as Extract<ResolveStep, { kind: 'relation-hop' }>;
		expect(hop.parent).toBeUndefined();
		expect(hop.mainComponentTipo).toBe(HOST_TEXT);
		expect(leafMergeColumns(chain).map((column) => column.tipo)).toEqual([FRAME_SLOT]);
	});

	test("DIF-3: only the scoped main's frames publish, each with its pairing id", () => {
		const raw = outcome.columns.main_frames ?? null;
		expect(raw).not.toBeNull();
		const locators = String(raw)
			.split(' | ')
			.flatMap((part) => JSON.parse(part) as Record<string, unknown>[]);
		const frames = locators.filter((entry) => entry.section_tipo === SECTION_R);
		expect(
			frames.map((entry) => [String(entry.section_id), entry.id_key, entry.main_component_tipo]),
		).toEqual([
			['11', 1, MAIN_1],
			['12', 2, MAIN_1],
		]);
		// the main's own items still publish (the frames sit beside them)
		expect(
			locators
				.filter((entry) => entry.section_tipo === SECTION_T)
				.map((entry) => String(entry.section_id)),
		).toEqual(['1', '2']);
	});

	test('refusals: an unhonourable ddo key or a wrong dataframe parent fails the compile, named', async () => {
		const report = await validateElementPlan(BAD_ELEMENT, { tree });
		expect(report.result).toBeNull();
		const errors = report.errors.join('\n');
		expect(errors).toContain("'zzdhp65'");
		expect(errors).toContain(`names parent '${MAIN_2}', which is not a ddo of this ddo_map`);
		expect(errors).toContain("'zzdhp66'");
		expect(errors).toContain(`does not declare '${FRAME_SLOT}' as a dataframe slot`);
		expect(errors).toContain("'zzdhp67'");
		expect(errors).toContain("'empty_value' must be a non-empty list");
		expect(errors).toContain("'zzdhp68'");
		expect(errors).toContain("declares 'empty_value', which is honoured on a relation hop only");
		expect(errors).toContain(
			"'zzdhp69' (untranslated_misspelt): option 'untranslated' of 'parser_locator::parents' must be 'all' or 'first'",
		);
		expect(errors).toContain(
			"option 'attribute_quotes' of 'parse_tag_to_html' must be one of 'encoded', 'raw'",
		);
		expect(errors).toContain(
			"option 'geometry' of 'get_geolocation_data' must be one of 'point', 'coordinates'",
		);
		expect(errors).toContain("option 'point_fallback' of 'get_geojson_data' must be one of ");
		for (const message of [
			'\'level\' must be one of group, record (got "groups")',
			"declares 'level', which is honoured on a relation hop only",
			"repeats 'level': 'record'",
			"'calculated_references' must be one of row_language, main_language (got true)",
			"(component_portal) declares 'calculated_references'",
			'\'groups_separator\' needs a ddo with "level": "group"',
			"process 'untranslated' must be 'empty' or 'fallback' (got \"blank\")",
			"option 'keep' of 'parser_text::strip_html' must be a list of lower-case tag names",
		]) {
			expect(errors).toContain(message);
		}
		expect(report.errors.length).toBe(16);
	});
});
