/**
 * DIFFUSION OPTIONS THAT CANNOT BE HONOURED, refused at compile or withheld at publication:
 * - `groups_separator` of `parser_locator::parents` needs groups: a `"level": "group"` hop, or a
 *   first hop that makes them itself (WC-2026-12-24-diffusion-hop-levels). A map with a ddo of a
 *   package this installation does not have is not judged;
 * - `split_values` / `values_separator` of `parser_helper::merge` must be text
 *   (WC-2026-12-24-diffusion-merge-values);
 * - a published external image address is http(s), nothing else
 *   (WC-2026-12-24-diffusion-external-image-address).
 *
 * Built on its OWN situation (`zzdor`, dropped with residue 0).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { parserOptionProblem } from '../../src/diffusion/parsers/option_rules.ts';
import { compileElementPlan, validateElementPlan } from '../../src/diffusion/plan/compile.ts';
import {
	buildVirtualDiffusionTree,
	type VirtualDiffusionTree,
} from '../../src/diffusion/plan/virtual_tree.ts';
import { resolvePublication } from '../../src/diffusion/resolve/resolver.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const DOMAIN_NAME = 'zzdor option refusals domain';
const HOST = 'zzdor1';
const PORTAL = 'zzdor2'; // HOST → HOST
const TERMS = 'zzdor3'; // HOST → N
const IMAGE = 'zzdor4'; // its external_source is LINK
const LINK = 'zzdor5';
const SECTION_N = 'zzdor10';
const ELEMENT = 'zzdor22';
const BAD_ELEMENT = 'zzdor32';
/** No installation has this package. */
const ABSENT = 'zzzznotinstalled1';

/** record id → the address its link holds, and whether it is published. */
const ADDRESSES: readonly (readonly [address: string, published: boolean])[] = [
	['https://img.example/1.jpg', true],
	['HTTPS://IMG.EXAMPLE/2.JPG', true],
	['http://img.example/3.jpg', true],
	['javascript:alert(1)//https://img.example/4.jpg', false],
	['data:image/svg+xml,<svg onload="alert(1)"/>', false],
	['file:///etc/passwd', false],
	['img.example/7.jpg', false],
	['//img.example/8.jpg', false],
	['', false],
];

const IMAGE_SPEC = mediaTypeOf('component_image');
if (IMAGE_SPEC === null) throw new Error('component_image has no media spec');
const FILE_PATH = '/image/zzdor.jpg';
const STORED_FILE = {
	quality: IMAGE_SPEC.defaultQuality,
	extension: IMAGE_SPEC.defaultExtension,
	file_exist: true,
	file_path: FILE_PATH,
};

const terms = (options: Record<string, unknown> = {}) => [
	{ fn: 'parser_locator::parents', options: { value: 'section_id', merge: 'string', ...options } },
];
const GROUPED = terms({ groups_separator: ' / ' });
const MERGE_GROUPED = [
	{ fn: 'parser_helper::merge', options: { merge: 'string', groups_separator: ' / ' } },
];
const ROOT_TERMS = { tipo: TERMS, section_tipo: 'self', parent: 'self' };
const FIRST_HOP = { tipo: PORTAL, section_tipo: 'self', parent: 'self' };
const INNER_TERMS = { tipo: TERMS, section_tipo: HOST, parent: PORTAL };

const GOOD_FIELDS: Record<string, Record<string, unknown>> = {
	image: { ddo_map: [{ tipo: IMAGE, section_tipo: 'self', parent: 'self' }] },
	// no `level`: the first hop reads a child, so it makes the groups
	groups_first_hop: { ddo_map: [FIRST_HOP, INNER_TERMS], parser: GROUPED },
	groups_declared: { ddo_map: [{ ...ROOT_TERMS, level: 'group' }], parser: GROUPED },
	ungrouped: { ddo_map: [ROOT_TERMS], parser: terms() },
	// the ddo that would make the groups belongs to an absent package: the column stays, empty
	absent_parents: { ddo_map: [{ tipo: ABSENT, section_tipo: 'self' }], parser: GROUPED },
	absent_merge: {
		ddo_map: [{ tipo: ABSENT, section_tipo: 'self', level: 'group' }],
		parser: MERGE_GROUPED,
	},
};

const BAD_FIELDS: Record<string, Record<string, unknown>> = {
	parents_no_groups: { ddo_map: [ROOT_TERMS], parser: GROUPED },
	// a merge switches the first hop's own grouping off
	parents_after_merge: {
		ddo_map: [FIRST_HOP, INNER_TERMS],
		parser: [...GROUPED, { fn: 'parser_helper::merge', options: { merge: 'unique' } }],
	},
	merge_no_groups: { ddo_map: [FIRST_HOP, INNER_TERMS], parser: MERGE_GROUPED },
	split_flag: {
		ddo_map: [ROOT_TERMS],
		parser: [{ fn: 'parser_helper::merge', options: { split_values: true } }],
	},
};
const NEEDS_GROUPS = '\'groups_separator\' needs a ddo with "level": "group"';

const table = (
	element: string,
	database: string,
	tableTipo: string,
	fields: Record<string, Record<string, unknown>>,
	firstField: number,
) => [
	{
		tipo: element,
		parent: 'zzdor21',
		model: 'diffusion_element',
		term: { 'lg-spa': `${element} element` },
		properties: { diffusion: { type: 'sql' } },
	},
	{ tipo: database, parent: element, model: 'database', term: { 'lg-spa': `${element}_db` } },
	{
		tipo: tableTipo,
		parent: database,
		model: 'table',
		term: { 'lg-spa': `${element}_host` },
		relations: [{ tipo: HOST }],
	},
	...Object.entries(fields).map(([name, process], index) => ({
		tipo: `zzdor${firstField + index}`,
		parent: tableTipo,
		model: 'field_text',
		term: { 'lg-spa': name },
		relations: [{ tipo: TERMS }],
		properties: { process },
		order_number: index + 1,
	})),
];

const locator = (sectionTipo: string, sectionId: number, from: string) => ({
	id: sectionId,
	type: 'dd151',
	section_tipo: sectionTipo,
	section_id: sectionId,
	from_component_tipo: from,
});

const SITUATION = situation({
	name: 'zzdor diffusion option refusals',
	tld: 'zzdor',
	nodes: [
		{ tipo: HOST, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzdor host' } },
		{ tipo: PORTAL, parent: HOST, model: 'component_portal', order_number: 1 },
		{ tipo: TERMS, parent: HOST, model: 'component_portal', order_number: 2 },
		{
			tipo: IMAGE,
			parent: HOST,
			model: 'component_image',
			order_number: 3,
			properties: { external_source: LINK },
		},
		{ tipo: LINK, parent: HOST, model: 'component_iri', order_number: 4 },
		{ tipo: SECTION_N, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzdor terms' } },
		{
			tipo: 'zzdor20',
			parent: 'dd1190',
			model: 'diffusion_domain',
			term: { 'lg-spa': DOMAIN_NAME },
		},
		{ tipo: 'zzdor21', parent: 'zzdor20', model: 'diffusion_group', term: { 'lg-spa': 'group' } },
		...table(ELEMENT, 'zzdor23', 'zzdor24', GOOD_FIELDS, 50),
		...table(BAD_ELEMENT, 'zzdor33', 'zzdor34', BAD_FIELDS, 70),
	],
	records: [
		...ADDRESSES.map(([iri], index) => ({
			section_tipo: HOST,
			section_id: index + 1,
			columns: {
				iri: { [LINK]: [{ id: 1, iri, lang: 'lg-nolan', dataframe: [{ section_id: 1 }] }] },
				media: { [IMAGE]: [{ id: 1, files_info: [STORED_FILE] }] },
				relation: {
					[PORTAL]: index === 0 ? [2, 3].map((id) => locator(HOST, id, PORTAL)) : [],
					[TERMS]: [1, 2].map((id) => locator(SECTION_N, id, TERMS)),
				},
			},
		})),
		...[1, 2].map((id) => ({ section_tipo: SECTION_N, section_id: id, columns: {} })),
	],
});

describe('merge options are judged at compile', () => {
	const problem = (options: Record<string, unknown>) =>
		parserOptionProblem('parser_helper::merge', options);

	test('split_values is a non-empty text', () => {
		for (const value of [true, false, '', 1, null, [' | ']]) {
			expect(problem({ split_values: value })).toBe(
				`option 'split_values' of 'parser_helper::merge' must be a non-empty string (got ${JSON.stringify(value)})`,
			);
		}
		expect(problem({ split_values: ' | ' })).toBeNull();
	});

	test('values_separator is a text; empty joins the values with nothing between', () => {
		for (const value of [true, 1, null, ['/']]) {
			expect(problem({ values_separator: value })).toBe(
				`option 'values_separator' of 'parser_helper::merge' must be a string (got ${JSON.stringify(value)})`,
			);
		}
		expect(problem({ values_separator: '' })).toBeNull();
		expect(problem({})).toBeNull();
	});
});

describe.if(DB_READY)('diffusion options, compiled and published', () => {
	let tree: VirtualDiffusionTree;
	const rows = new Map<number, Record<string, string | null>>();

	beforeAll(async () => {
		await assertTestDatabase('diffusion_option_refusals_native');
		await dropSituation(SITUATION);
		await ensureSituation(SITUATION);
		await clearOntologyDerivedCaches();
		const built = await buildVirtualDiffusionTree(DOMAIN_NAME);
		if (built === null) throw new Error(`no dd1190 domain node is named '${DOMAIN_NAME}'`);
		tree = built;
		const plan = await compileElementPlan(ELEMENT, { tree });
		for await (const batch of resolvePublication(plan, {
			sectionTipo: HOST,
			runStartedAt: 1_751_700_000,
			tree,
			maxLevels: 0,
			sqo: { section_tipo: HOST, limit: 0 },
		})) {
			if (batch.errors.length > 0) throw new Error(JSON.stringify(batch.errors));
			for (const row of batch.rows) rows.set(Number(row.sectionId), row.columns);
		}
	}, 120_000);

	afterAll(async () => {
		await assertTestDatabase('diffusion_option_refusals_native');
		expect(await dropSituation(SITUATION)).toBe(0);
		await clearOntologyDerivedCaches();
	}, 120_000);

	test('groups_separator with no groups to join refuses the compile, in both parsers', async () => {
		const report = await validateElementPlan(BAD_ELEMENT, { tree });
		expect(report.result).toBeNull();
		for (const name of ['parents_no_groups', 'parents_after_merge', 'merge_no_groups']) {
			expect(report.errors.filter((error) => error.includes(`(${name})`))).toEqual([
				expect.stringContaining(NEEDS_GROUPS),
			]);
		}
		expect(report.errors.join('\n')).toContain("(split_flag): option 'split_values'");
		expect(report.errors.length).toBe(4);
	});

	test('the groups of a declared level or of the first hop are joined', () => {
		expect(rows.get(1)?.groups_first_hop).toBe('1 - 2 / 1 - 2');
		expect(rows.get(1)?.groups_declared).toBe('1 / 2');
		expect(rows.get(1)?.ungrouped).toBe('1 - 2');
	});

	test('a ddo of an absent package leaves its column empty, never a refused element', () => {
		expect(rows.get(1)?.absent_parents ?? null).toBeNull();
		expect(rows.get(1)?.absent_merge ?? null).toBeNull();
	});

	test('only an http(s) address is published; any other leaves the file path', () => {
		expect(rows.size).toBe(ADDRESSES.length);
		for (const [index, [address, published]] of ADDRESSES.entries()) {
			const id = index + 1;
			const image = rows.get(id)?.image;
			expect({ id, image }).toEqual({
				id,
				image: published ? address : expect.stringContaining(FILE_PATH),
			});
		}
	});
});
