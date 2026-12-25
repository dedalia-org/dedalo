/**
 * Gate: the agent egress gate — record content never reaches an EXTERNAL
 * model provider when policy restricts it. Asserts: the pre-execution gate
 * refuses gated tools BEFORE any handler runs (fail-closed, incl. an
 * unclassifiable call); structure tools pass; local conversations are never
 * gated; the env policy is default-deny
 * (DEDALO_AGENT_ALLOW_EXTERNAL_PROVIDER_DEFAULT unset ⇒ everything
 * restricted) and shares the RAG forbidden-sections list. The semantic-search tools have
 * their own judge: agent_loop.test.ts and agent_egress_tripwire.
 */
// Migrated to the generic `test` TLD 2026-08-20 (AGENTS.md hard rules): every tipo here is an OPAQUE STRING the egress gate classifies (the file already fabricates 'secret7'/'memory9' for the restricted side); the real ones are rewritten to their phase-2 `test` clones through src/core/test_data/test_tld_tipo_map.json, and the seed-shipped People section becomes a `test` clone too — no install records are read, and nothing here reaches the network.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	type AgentEgressOptions,
	buildAgentEgressPolicy,
	gateAgentToolCall,
	gateAgentToolResult,
} from '../../src/ai/agent/egress.ts';
import { __test as egressSections } from '../../src/ai/agent/egress_sections.ts';
import type {
	AgentAssistantTurn,
	AgentLlmProvider,
	AgentTranscriptEntry,
} from '../../src/ai/agent/llm_provider.ts';
import { runAgent } from '../../src/ai/agent/loop.ts';
import { getToolSpec, runTool } from '../../src/ai/mcp/registry.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { GENERIC_CALCULATION_FILE } from '../../src/tld/registry.ts';
import { TEST_METER } from '../helpers/agent_meter.ts';

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

const RESTRICT_ALL: AgentEgressOptions = {
	external: true,
	policy: async () => 'restricted' as const,
};
const ALLOW_ALL: AgentEgressOptions = {
	external: true,
	policy: async () => 'public' as const,
};
const LOCAL: AgentEgressOptions = {
	external: false,
	policy: async () => 'restricted' as const, // must never even be consulted
};

describe('gateAgentToolCall (pre-execution)', () => {
	test('a gated tool on a restricted section is refused with the coded envelope', async () => {
		const refusal = await gateAgentToolCall(RESTRICT_ALL, 'dedalo_read_record', {
			section_tipo: 'test6813',
			section_id: 42,
		});
		expect(refusal).not.toBeNull();
		expect(refusal?.error.code).toBe('mcp.egress_restricted');
		expect(refusal?.error.hint).toContain('local');
	});

	test('fail-closed: a gated tool with no classifiable section is refused', async () => {
		const refusal = await gateAgentToolCall(ALLOW_ALL, 'dedalo_search_records', {});
		expect(refusal?.error.code).toBe('mcp.egress_restricted');
	});

	test('structure tools pass regardless of policy', async () => {
		expect(await gateAgentToolCall(RESTRICT_ALL, 'dedalo_list_sections', {})).toBeNull();
		expect(
			await gateAgentToolCall(RESTRICT_ALL, 'dedalo_describe_section', {
				section_tipo: 'test6813',
			}),
		).toBeNull();
		expect(await gateAgentToolCall(RESTRICT_ALL, 'dedalo_resolve', { name: 'People' })).toBeNull();
	});

	test('local conversations are never gated (policy not consulted)', async () => {
		expect(
			await gateAgentToolCall(LOCAL, 'dedalo_read_record', {
				section_tipo: 'test6813',
				section_id: 1,
			}),
		).toBeNull();
	});

	test('a public section on an external conversation passes', async () => {
		expect(
			await gateAgentToolCall(ALLOW_ALL, 'dedalo_read_record', {
				section_tipo: 'test6813',
				section_id: 1,
			}),
		).toBeNull();
	});

	test('a filter PATH into a restricted section is refused (inference oracle)', async () => {
		// The rows would come from the PUBLIC section, but the filter tests values
		// in the restricted one — "does a record in secret7 match X?".
		const selective: AgentEgressOptions = {
			external: true,
			policy: async (sectionTipo) => (sectionTipo === 'secret7' ? 'restricted' : 'public'),
		};
		const refusal = await gateAgentToolCall(selective, 'dedalo_search_records', {
			section_tipo: 'test6813',
			filter: {
				and: [
					{
						q: 'Pujol',
						path: [
							{ section_tipo: 'test6813', component_tipo: 'test6836' },
							{ section_tipo: 'secret7', component_tipo: 's7name' },
						],
					},
				],
			},
		});
		expect(refusal?.error.code).toBe('mcp.egress_restricted');
		expect(refusal?.error.message).toContain('secret7');
	});

	test('a raw_sqo tree naming a restricted section is refused', async () => {
		const selective: AgentEgressOptions = {
			external: true,
			policy: async (sectionTipo) => (sectionTipo === 'memory9' ? 'restricted' : 'public'),
		};
		const refusal = await gateAgentToolCall(selective, 'dedalo_search_records', {
			section_tipo: 'test6813',
			raw_sqo: {
				section_tipo: 'test6813',
				filter: { q: 'x', path: [{ section_tipo: 'memory9' }] },
			},
		});
		expect(refusal?.error.code).toBe('mcp.egress_restricted');
	});

	test('a filter path within PUBLIC sections still passes', async () => {
		expect(
			await gateAgentToolCall(ALLOW_ALL, 'dedalo_search_records', {
				section_tipo: 'test6813',
				filter: { and: [{ q: 'x', path: [{ section_tipo: 'test6099' }] }] },
			}),
		).toBeNull();
	});

	describe('a hop reaches every target of its link field, named or not (RDA-104)', () => {
		const NAMED = 'zzegr1';
		const SIBLING = 'zzegr2'; // the portal's other target: the restricted one
		const HOST = 'zzegr3';
		const FIELD = 'zzegr4';
		const PORTAL = 'zzegr5';
		const FAR = 'zzegr6'; // reached only from SIBLING's own portal
		const NEXT = 'zzegr7';
		const portalTo = (sections: string[]) => ({
			source: {
				request_config: [
					{
						sqo: { section_tipo: [{ source: 'section', value: sections }] },
						show: { ddo_map: [{ tipo: FIELD, parent: 'self', section_tipo: 'self' }] },
					},
				],
			},
		});
		const SITUATION = situation({
			name: 'agent egress hop targets',
			tld: 'zzegr',
			nodes: [
				{ tipo: NAMED, parent: 'test1', model: 'section' },
				{ tipo: SIBLING, parent: 'test1', model: 'section' },
				{ tipo: HOST, parent: 'test1', model: 'section' },
				{ tipo: FAR, parent: 'test1', model: 'section' },
				{ tipo: FIELD, parent: NAMED, model: 'component_input_text' },
				{
					tipo: PORTAL,
					parent: HOST,
					model: 'component_portal',
					properties: portalTo([NAMED, SIBLING]),
				},
				{ tipo: NEXT, parent: SIBLING, model: 'component_portal', properties: portalTo([FAR]) },
			],
		});
		const restricting = (tipo: string): AgentEgressOptions => ({
			external: true,
			policy: async (sectionTipo) => (sectionTipo === tipo ? 'restricted' : 'public'),
		});
		const hop = [
			{ section_tipo: HOST, component_tipo: PORTAL },
			{ section_tipo: NAMED, component_tipo: FIELD },
		];
		const calls: Record<string, [string, Record<string, unknown>]> = {
			'typed filter': [
				'dedalo_search_records',
				{ section_tipo: HOST, filter: { and: [{ field: FIELD, value: 'x', path: hop }] } },
			],
			count: [
				'dedalo_count_records',
				{ section_tipo: HOST, filter: { field: FIELD, value: 'x', path: hop } },
			],
			'raw filter': [
				'dedalo_search_records',
				{ section_tipo: HOST, raw_sqo: { filter: { $and: [{ q: 'x', path: hop }] } } },
			],
			'raw order': [
				'dedalo_search_records',
				{ section_tipo: HOST, raw_sqo: { order: [{ direction: 'ASC', path: hop }] } },
			],
			'a path that leaves its first section out': [
				'dedalo_search_records',
				{
					section_tipo: HOST,
					raw_sqo: { filter: { $and: [{ q: 'x', path: [{ component_tipo: PORTAL }, hop[1]] }] } },
				},
			],
			'inside a referenced_by source': [
				'dedalo_search_records',
				{
					section_tipo: NAMED,
					raw_sqo: {
						filter: {
							$and: [
								{
									referenced_by: {
										section_tipo: [HOST],
										component_tipo: PORTAL,
										filter: { $and: [{ q: 'x', path: hop }] },
									},
								},
							],
						},
					},
				},
			],
		};

		beforeAll(() => ensureSituation(SITUATION));
		afterAll(async () => {
			expect(await dropSituation(SITUATION)).toBe(0);
		});

		for (const [what, [tool, input]] of Object.entries(calls)) {
			test(`${what}: refused for the restricted sibling, admitted when all are public`, async () => {
				const refusal = await gateAgentToolCall(restricting(SIBLING), tool, input);
				expect(refusal?.error.code).toBe('mcp.egress_restricted');
				expect(refusal?.error.message).toContain(SIBLING);
				expect(await gateAgentToolCall(ALLOW_ALL, tool, input)).toBeNull();
				// control: a section this search does not reach restricts nothing
				expect(await gateAgentToolCall(restricting(FAR), tool, input)).toBeNull();
			});
		}

		test('a later hop starts from every target of the one before', async () => {
			const chain = [...hop.slice(0, 1), { section_tipo: SIBLING, component_tipo: NEXT }];
			const input = {
				section_tipo: HOST,
				filter: {
					field: FIELD,
					value: 'x',
					path: [...chain, { section_tipo: FAR, component_tipo: FIELD }],
				},
			};
			const refusal = await gateAgentToolCall(restricting(NAMED), 'dedalo_search_records', input);
			expect(refusal?.error.message).toContain(NAMED);
			expect(await gateAgentToolCall(ALLOW_ALL, 'dedalo_search_records', input)).toBeNull();
		});
	});

	describe('a computed field is a question about the records that point (RDA-1073)', () => {
		const PUBLIC = 'zzegi1';
		const POINTING = 'zzegi2'; // its records point at PUBLIC's: the restricted one
		const FAR = 'zzegi3';
		const INDEX = 'zzegi4';
		const INDEX_ALL = 'zzegi5'; // no configured target: every section
		const CHILDREN = 'zzegi6';
		const LINK = 'zzegi7'; // FAR → PUBLIC
		const GRAFT = 'zzegi8'; // shares PUBLIC's fields: its records may hang under PUBLIC's
		const PARENT = 'zzegi9';
		const targeting = (section: string) => ({
			source: {
				request_config: [
					{
						sqo: { section_tipo: [{ source: 'section', value: [section] }] },
						show: { ddo_map: [{ tipo: INDEX, parent: 'self', section_tipo: 'self' }] },
					},
				],
			},
		});
		const node = (tipo: string, model: string, properties?: Record<string, unknown>) => ({
			tipo,
			parent: PUBLIC,
			model,
			term: { 'lg-eng': `Zzegi ${tipo}` },
			...(properties === undefined ? {} : { properties }),
		});
		const SITUATION = situation({
			name: 'agent egress computed fields',
			tld: 'zzegi',
			nodes: [
				{ tipo: PUBLIC, parent: 'test1', model: 'section' },
				{ tipo: POINTING, parent: 'test1', model: 'section' },
				{ tipo: FAR, parent: 'test1', model: 'section' },
				node(INDEX, 'component_relation_index', targeting(POINTING)),
				node(INDEX_ALL, 'component_relation_index'),
				// as shipped: it names its own section alone, whatever the children's is
				{
					...node(CHILDREN, 'component_relation_children', targeting(PUBLIC)),
					relations: [{ tipo: PARENT }],
				},
				node(PARENT, 'component_relation_parent', targeting(PUBLIC)),
				{ tipo: GRAFT, parent: 'test1', model: 'section', relations: [{ tipo: PUBLIC }] },
				{ tipo: LINK, parent: FAR, model: 'component_portal', properties: targeting(PUBLIC) },
			],
		});
		const restricting = (tipo: string): AgentEgressOptions => ({
			external: true,
			policy: async (sectionTipo) => (sectionTipo === tipo ? 'restricted' : 'public'),
		});
		const one = [{ section_tipo: PUBLIC, component_tipo: INDEX }];
		const calls: Record<string, [string, Record<string, unknown>]> = {
			'not_empty by tipo': ['dedalo_search_records', { filter: { field: INDEX, op: 'not_empty' } }],
			'empty by label': [
				'dedalo_search_records',
				{ filter: { and: [{ field: `zzegi ${INDEX}`, op: 'empty' }] } },
			],
			count: ['dedalo_count_records', { filter: { field: INDEX, op: 'not_empty' } }],
			'empty path beside the field': [
				'dedalo_count_records',
				{ filter: { field: INDEX, op: 'not_empty', path: [] } },
			],
			'one-step path': ['dedalo_count_records', { filter: { op: 'empty', path: one } }],
			'raw filter': [
				'dedalo_search_records',
				{ raw_sqo: { filter: { $and: [{ q: null, q_operator: '*', path: one }] } } },
			],
			'simple search': [
				'dedalo_search_section',
				{ filter: { component_tipo: INDEX, query: '!*' } },
			],
			'last step of a hop': [
				'dedalo_search_records',
				{
					section_tipo: FAR,
					filter: { op: 'not_empty', path: [{ section_tipo: FAR, component_tipo: LINK }, ...one] },
				},
			],
		};

		beforeAll(() => ensureSituation(SITUATION));
		afterAll(async () => {
			expect(await dropSituation(SITUATION)).toBe(0);
		});

		for (const [what, [tool, input]] of Object.entries(calls)) {
			test(`${what}: refused when the pointing section is restricted`, async () => {
				const call = { section_tipo: PUBLIC, ...input };
				const refusal = await gateAgentToolCall(restricting(POINTING), tool, call);
				expect(refusal?.error.code).toBe('mcp.egress_restricted');
				expect(await gateAgentToolCall(ALLOW_ALL, tool, call)).toBeNull();
				// control: a section the field does not ask about restricts nothing
				expect(await gateAgentToolCall(restricting('test2'), tool, call)).toBeNull();
			});
		}

		test('children: every section whose records can hang there is asked, configured or not', async () => {
			const call = { section_tipo: PUBLIC, filter: { field: CHILDREN, op: 'not_empty' } };
			const gate = (tipo: string) =>
				gateAgentToolCall(restricting(tipo), 'dedalo_count_records', call);
			expect((await gate(GRAFT))?.error.code).toBe('mcp.egress_restricted');
			expect(await gate(FAR)).toBeNull(); // control: it has no parent field of this tree
		});

		test('an index of every section is refused when any section is restricted', async () => {
			const call = { section_tipo: PUBLIC, filter: { field: INDEX_ALL, op: 'not_empty' } };
			const refusal = await gateAgentToolCall(restricting(FAR), 'dedalo_count_records', call);
			expect(refusal?.error.code).toBe('mcp.egress_restricted');
			expect(await gateAgentToolCall(ALLOW_ALL, 'dedalo_count_records', call)).toBeNull();
		});
	});

	test('a source set naming several sections classifies each of them', () => {
		const found = egressSections.collectSectionTipos({
			raw_sqo: { filter: { $and: [{ referenced_by: { section_tipo: ['test3', 'secret7'] } }] } },
		});
		expect([...found].sort()).toEqual(['secret7', 'test3']);
	});

	test('collectSectionTipos deep-walks arrays and nested objects', () => {
		const found = egressSections.collectSectionTipos({
			section_tipo: 'a1',
			filter: { or: [{ path: [{ section_tipo: 'b2' }] }, { and: [{ section_tipo: 'c3' }] }] },
			noise: [1, 'x', null, { section_tipo: '' }],
		});
		expect([...found].sort()).toEqual(['a1', 'b2', 'c3']);
	});
});

describe('gateAgentToolResult (post-execution — portal-resolved labels)', () => {
	test('a PUBLIC record whose result references a restricted section is refused', async () => {
		// readSectionRecord resolves portal components to the LABELS of linked
		// records; a public record linked to a restricted one would otherwise
		// carry that restricted label into the external model context.
		const selective: AgentEgressOptions = {
			external: true,
			policy: async (sectionTipo) => (sectionTipo === 'secret7' ? 'restricted' : 'public'),
		};
		const envelope = {
			ok: true,
			data: {
				section_tipo: 'test6813',
				section_id: 5,
				components: [
					{
						tipo: 'test6836',
						value: [{ section_tipo: 'secret7', section_id: 9, label: 'Informant' }],
					},
				],
			},
		};
		const refusal = await gateAgentToolResult(selective, 'dedalo_read_record', envelope);
		expect(refusal?.error.code).toBe('mcp.egress_restricted');
		expect(refusal?.error.message).toContain('secret7');
	});

	test('a result referencing only public sections passes', async () => {
		const envelope = {
			ok: true,
			data: { section_tipo: 'test6813', related: [{ section_tipo: 'test6099' }] },
		};
		expect(await gateAgentToolResult(ALLOW_ALL, 'dedalo_read_record', envelope)).toBeNull();
	});

	describe('what a real read carries without naming it (RDA-903, RDA-1716)', () => {
		const TERMS = 'zzegw1'; // the restricted section
		const TERM = 'zzegw2';
		const OTHER_TERMS = 'zzegw3'; // configured as a target like TERMS, linked by nobody
		const TAPE = 'zzegw4';
		const TAPE_INDEX = 'zzegw5';
		const TAPE_TITLE = 'zzegw6';
		const LINK_BACK = 'zzegw7'; // TERMS → a record: only the inverse shows it
		const TERM_NUMBER = 'zzegw8';
		const config = (targets: string[], show: Record<string, unknown>) => ({
			source: {
				request_config: [{ sqo: { section_tipo: [{ source: 'section', value: targets }] }, show }],
			},
		});
		const widget = (name: string, path: string, ipo: unknown[]) => ({
			widgets: [{ widget_name: name, path, show_in_modes: ['list', 'edit'], ipo }],
		});
		const field = (section: string, component: string) => ({
			section_tipo: section,
			section_id: 'current',
			component_tipo: component,
		});
		/** One public host section per way of carrying restricted content, with one field each. */
		const HOSTS = {
			descriptors: { section: 'zzegw11', field: 'zzegw12', link: 'zzegw13', mode: 'edit' },
			calculation: { section: 'zzegw21', field: 'zzegw22', link: 'zzegw23', mode: 'edit' },
			nested: { section: 'zzegw31', field: 'zzegw32', link: 'zzegw33', mode: 'edit' },
			select: { section: 'zzegw41', field: 'zzegw42', link: 'zzegw42', mode: 'list' },
			inverse: { section: 'zzegw51', field: 'zzegw52', link: 'zzegw52', mode: 'edit' },
			// its options are the project's languages: no configuration says where they live
			language: { section: 'zzegw71', field: 'zzegw72', link: 'zzegw72', mode: 'list' },
			// an alias prints its target's widgets, and holds none itself
			alias: { section: 'zzegw61', field: 'zzegw62', link: 'zzegw23', mode: 'edit' },
		} as const;
		const locatorTo = (from: string, section: string, id: number) => ({
			id: 1,
			type: 'dd151',
			section_tipo: section,
			section_id: id,
			from_component_tipo: from,
		});
		const linkOf = (link: string) => {
			if (link === language.link) return locatorTo(link, 'lg1', 946845);
			return locatorTo(link, link === descriptors.link ? TAPE : TERMS, 1);
		};
		const total = (input: Record<string, unknown>) =>
			widget('calculation', '/calculation', [
				{
					input: {
						section_tipo: 'current',
						section_id: 'current',
						filter: false,
						components: [{ var_name: 'n', ...input }],
					},
					process: {
						fn: 'summarize',
						file: GENERIC_CALCULATION_FILE,
						engine: 'ts',
						options: { type: 'int' },
					},
					output: [{ id: 'total' }],
				},
			]);
		const numbersOf = {
			ddo_map: [{ tipo: TERM_NUMBER, parent: 'self', section_tipo: TERMS }],
		};
		const { descriptors, calculation, nested, select, inverse, alias, language } = HOSTS;
		const section = (tipo: string) => ({
			tipo,
			parent: 'test1',
			model: 'section',
			relations: [{ tipo: 'test24' }],
		});
		const SITUATION = situation({
			name: 'agent egress of a read',
			tld: 'zzegw',
			nodes: [
				...[TERMS, OTHER_TERMS, TAPE, ...Object.values(HOSTS).map((host) => host.section)].map(
					section,
				),
				{ tipo: TERM, parent: TERMS, model: 'component_input_text' },
				{ tipo: TERM_NUMBER, parent: TERMS, model: 'component_number' },
				{ tipo: LINK_BACK, parent: TERMS, model: 'component_portal' },
				{
					tipo: 'zzegw9',
					parent: TERMS,
					model: 'section_map',
					properties: { thesaurus: { term: TERM } },
				},
				{ tipo: TAPE_TITLE, parent: TAPE, model: 'component_input_text' },
				{
					tipo: TAPE_INDEX,
					parent: TAPE,
					model: 'component_portal',
					properties: config([TERMS, OTHER_TERMS], {
						get_ddo_map: { model: 'section_map', columns: [['thesaurus', 'term']] },
					}),
				},
				{
					tipo: descriptors.link,
					parent: descriptors.section,
					model: 'component_portal',
					properties: config([TAPE], {
						ddo_map: [{ tipo: TAPE_TITLE, parent: 'self', section_tipo: TAPE }],
					}),
				},
				{
					tipo: descriptors.field,
					parent: descriptors.section,
					model: 'component_info',
					properties: {
						widgets: [
							// its neighbour's sources are the tape alone
							...widget('media_icons', '/oh/media_icons', [
								{
									input: { source: [field('current', descriptors.link)], paths: [] },
									output: [{ id: 'id' }],
								},
							]).widgets,
							...widget('descriptors', '/oh/descriptors', [
								{
									input: {
										source: [field('current', descriptors.link)],
										paths: [[{ component_tipo: TAPE_INDEX }]],
									},
									output: [{ id: 'indexation' }, { id: 'terms' }],
								},
							]).widgets,
						],
					},
				},
				...[calculation, nested].map((host) => ({
					tipo: host.link,
					parent: host.section,
					model: 'component_portal',
					properties: config([TERMS], numbersOf),
				})),
				{
					tipo: calculation.field,
					parent: calculation.section,
					model: 'component_info',
					properties: total({ tipo: calculation.link, options: numbersOf }),
				},
				{
					tipo: 'zzegw34',
					parent: nested.section,
					model: 'component_info',
					properties: total({ tipo: nested.link, options: numbersOf }),
				},
				{
					tipo: nested.field,
					parent: nested.section,
					model: 'component_info',
					properties: total({ tipo: 'zzegw34' }),
				},
				{
					tipo: select.field,
					parent: select.section,
					model: 'component_select',
					properties: config([TERMS], { ddo_map: [{ tipo: TERM, parent: 'self' }] }),
				},
				{
					tipo: 'zzegw43',
					parent: select.section,
					model: 'section_list',
					properties: config([select.section], {
						ddo_map: [{ tipo: select.field, parent: 'self', section_tipo: 'self' }],
					}),
				},
				{ tipo: inverse.field, parent: inverse.section, model: 'component_inverse' },
				{ tipo: language.field, parent: language.section, model: 'component_select_lang' },
				{
					tipo: 'zzegw73',
					parent: language.section,
					model: 'section_list',
					properties: config([language.section], {
						ddo_map: [{ tipo: language.field, parent: 'self', section_tipo: 'self' }],
					}),
				},
				{
					tipo: alias.field,
					parent: alias.section,
					model: 'component_alias',
					properties: { alias_of: calculation.field },
				},
			],
			records: [
				{
					section_tipo: TERMS,
					section_id: 1,
					columns: {
						string: { [TERM]: [{ id: 1, lang: 'lg-eng', value: 'Zzinformant' }] },
						number: { [TERM_NUMBER]: [{ id: 1, value: 4711 }] },
						relation: { [LINK_BACK]: [locatorTo(LINK_BACK, inverse.section, 1)] },
					},
				},
				{
					section_tipo: TAPE,
					section_id: 1,
					columns: { relation: { [TAPE_INDEX]: [locatorTo(TAPE_INDEX, TERMS, 1)] } },
				},
				...Object.values(HOSTS).map(({ section: host, link }) => ({
					section_tipo: host,
					section_id: 1,
					columns:
						host === inverse.section
							? {}
							: {
									relation: { [link]: [linkOf(link)] },
								},
				})),
			],
		});
		const restricting = (tipo: string): AgentEgressOptions => ({
			external: true,
			policy: async (sectionTipo) => (sectionTipo === tipo ? 'restricted' : 'public'),
		});

		beforeAll(() => ensureSituation(SITUATION));
		afterAll(async () => {
			expect(await dropSituation(SITUATION)).toBe(0);
		});

		/** The envelope of a real read, cut to the ONE item of the host's field. */
		async function readField(host: keyof typeof HOSTS): Promise<unknown> {
			const { section: section_tipo, field: tipo, mode } = HOSTS[host];
			const spec = getToolSpec('dedalo_read_record');
			if (spec === undefined) throw new Error('dedalo_read_record is not registered');
			const input = { section_tipo, section_id: 1, mode, lang: 'lg-eng' };
			const envelope = (await runTool(spec, SUPERUSER, input)) as unknown as {
				data: { data: { tipo: string }[] };
			};
			const items = envelope.data.data.filter((item) => item.tipo === tipo);
			expect(items).toHaveLength(1);
			return { ok: true, data: items };
		}
		const PROOF: Record<keyof typeof HOSTS, string> = {
			descriptors: 'Zzinformant',
			calculation: '4711',
			nested: '4711',
			select: 'Zzinformant',
			inverse: `"from_section_tipo":"${TERMS}"`,
			alias: '4711',
			language: '"lg1_946845 *"',
		};
		for (const host of Object.keys(HOSTS) as (keyof typeof HOSTS)[]) {
			test(`${host}: content of a restricted section is refused`, async () => {
				const envelope = await readField(host);
				expect(JSON.stringify(envelope)).toContain(PROOF[host]); // it is in there
				const refusal = await gateAgentToolResult(
					restricting(TERMS),
					'dedalo_read_record',
					envelope,
				);
				expect(refusal?.error.code).toBe('mcp.egress_restricted');
				expect(await gateAgentToolResult(ALLOW_ALL, 'dedalo_read_record', envelope)).toBeNull();
			});
		}

		test('descriptors: a section the record is not indexed with refuses nothing', async () => {
			const envelope = await readField('descriptors');
			const gate = (tipo: string) =>
				gateAgentToolResult(restricting(tipo), 'dedalo_read_record', envelope);
			expect(await gate(OTHER_TERMS)).toBeNull();
		});
	});

	test('structure-exempt tools and local conversations are not scrubbed', async () => {
		const envelope = { ok: true, data: { section_tipo: 'secret7' } };
		expect(await gateAgentToolResult(RESTRICT_ALL, 'dedalo_list_sections', envelope)).toBeNull();
		expect(await gateAgentToolResult(LOCAL, 'dedalo_read_record', envelope)).toBeNull();
	});
});

describe('buildAgentEgressPolicy (env, default-deny)', () => {
	test('unset opt-in ⇒ EVERYTHING is restricted (fail-closed default)', async () => {
		const policy = buildAgentEgressPolicy({});
		expect(await policy('test6813', 1)).toBe('restricted');
	});

	test('opt-in true ⇒ public unless on the SHARED RAG forbidden list', async () => {
		const policy = buildAgentEgressPolicy({
			DEDALO_AGENT_ALLOW_EXTERNAL_PROVIDER_DEFAULT: 'true',
			DEDALO_RAG_EXTERNAL_PROVIDER_FORBIDDEN_SECTIONS: 'secret7, memory9',
		});
		expect(await policy('test6813', 1)).toBe('public');
		expect(await policy('secret7', 1)).toBe('restricted');
		expect(await policy('memory9', 1)).toBe('restricted');
	});

	test('a throwing publishable hook fails closed', async () => {
		const policy = buildAgentEgressPolicy(
			{ DEDALO_AGENT_ALLOW_EXTERNAL_PROVIDER_DEFAULT: 'true' },
			() => {
				throw new Error('classifier down');
			},
		);
		expect(await policy('test6813', 1)).toBe('restricted');
	});
});

class ScriptedProvider implements AgentLlmProvider {
	readonly name = 'scripted';
	readonly seenTranscripts: AgentTranscriptEntry[][] = [];
	private turnIndex = 0;
	constructor(private readonly script: AgentAssistantTurn[]) {}
	async createTurn(request: { transcript: AgentTranscriptEntry[] }): Promise<AgentAssistantTurn> {
		this.seenTranscripts.push([...request.transcript]);
		const turn = this.script[Math.min(this.turnIndex, this.script.length - 1)];
		this.turnIndex++;
		return turn as AgentAssistantTurn;
	}
}

describe('loop integration — external conversations get NO restricted record content', () => {
	test('a read_record call under restrict-all comes back egress_restricted, handler unrun', async () => {
		const provider = new ScriptedProvider([
			{
				text: '',
				tool_uses: [
					{
						id: 't1',
						name: 'dedalo_read_record',
						input: { section_tipo: 'test3', section_id: 1 },
					},
				],
				stop_reason: 'tool_use',
			},
			{ text: 'done', tool_uses: [], stop_reason: 'end_turn' },
		]);
		const run = await runAgent(SUPERUSER, 'read it', provider, {
			meter: TEST_METER,
			egress: RESTRICT_ALL,
		});
		const second = provider.seenTranscripts[1] as AgentTranscriptEntry[];
		const resultsEntry = second.find((entry) => entry.role === 'tool_results') as {
			results: { content: string; is_error: boolean }[];
		};
		const result = resultsEntry.results[0] as { content: string; is_error: boolean };
		expect(result.is_error).toBe(true);
		const envelope = JSON.parse(result.content) as { error: { code: string } };
		// The refusal is the GATE's envelope — had the handler run, a superuser
		// read of a real record would have returned ok:true data instead.
		expect(envelope.error.code).toBe('mcp.egress_restricted');
		expect(run.stop).toBe('end_turn');
	});

	test('the SAME call on a local conversation reaches the handler and returns data', async () => {
		const provider = new ScriptedProvider([
			{
				text: '',
				tool_uses: [
					{
						id: 't1',
						name: 'dedalo_search_section',
						input: { section_tipo: 'test3', limit: 1 },
					},
				],
				stop_reason: 'tool_use',
			},
			{ text: 'done', tool_uses: [], stop_reason: 'end_turn' },
		]);
		await runAgent(SUPERUSER, 'search it', provider, { meter: TEST_METER, egress: LOCAL });
		const second = provider.seenTranscripts[1] as AgentTranscriptEntry[];
		const resultsEntry = second.find((entry) => entry.role === 'tool_results') as {
			results: { content: string; is_error: boolean }[];
		};
		const result = resultsEntry.results[0] as { content: string; is_error: boolean };
		expect(result.is_error).toBe(false);
		const envelope = JSON.parse(result.content) as { ok: boolean };
		expect(envelope.ok).toBe(true);
	});
});
