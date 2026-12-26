/**
 * GATE — A TREE NODE'S CHILDREN AFFORDANCE IS ONE BOUNDED, CHARGED PASS (RCZ-141).
 *
 * Every node build painted its has-children / descriptor / ND icons by loading ALL of
 * its stored children through getChildren — every child hit, then a sibling-ORDER read
 * per child — and then scanning every child's descriptor flag TWICE (once per kind). A
 * get_children_data page of 300 nodes, or a tree search of up to 5000, did work in the
 * sum of every built node's full child count, outside the E2 request budget.
 *
 * Now (ts_object.ts childKinds + relations/children.ts childAddresses): the children are
 * read as UNORDERED addresses (no order read), their flags in ONE pass that stops once
 * both kinds are seen, charged to the request's work budget before it reads
 * (`ts_object.link_children`, ceil(children / CHILD_FLAGS_PER_UNIT) units).
 *
 * SITUATION (scratch TLD `zztkn`, built through the engine's own ontology write path,
 * torn down after): a thesaurus-shaped section whose tree row map paints a
 * `link_children` arrow, with is_descriptor declared (dd64 yes/no). Records G → P → 130
 * children of P, the first a descriptor (dd64/1), the second an ND (dd64/2).
 * get_children_data of G builds node P — the node whose affordance is measured.
 *
 * Mutants (checked red): getComponentDataLang back on getChildren (the ordered load);
 * two flag passes; the budget charge dropped.
 *
 * SCOPED READER (RDA-158): the children are charged before the caller's scope hides any,
 * and scoped a chunk at a time, so the early exit bounds the scope statements too.
 * Mutants: charge the visible children only → the hidden leg; scope them all first → the
 * early-exit leg.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as budget from '../../src/core/api/request_budget.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import * as children from '../../src/core/relations/children.ts';
import { __test as childrenTest } from '../../src/core/relations/children.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import * as recordScope from '../../src/core/security/record_scope.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import * as repository from '../../src/core/ts_object/node_repository.ts';
import { getChildrenData } from '../../src/core/ts_object/ts_api.ts';
import { buildNodeData, CHILD_FLAGS_PER_UNIT } from '../../src/core/ts_object/ts_object.ts';

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const TIPO = 'zztkn1';
const TERM_TIPO = 'zztkn2';
const PARENT_TIPO = 'zztkn3';
const CHILDREN_TIPO = 'zztkn4';
const DESCRIPTOR_TIPO = 'zztkn5';
const G = 1;
const P = 2;
const FIRST_CHILD = 10;
const CHILD_COUNT = 130;

function selfRequestConfig(): Record<string, unknown> {
	return {
		source: {
			records_mode: 'list',
			request_config: [
				{
					sqo: { section_tipo: [{ source: 'self' }] },
					show: { ddo_map: [{ tipo: TERM_TIPO, parent: 'self', section_tipo: 'self' }] },
				},
			],
		},
	};
}

const AFFORDANCE_SITUATION = situation({
	tld: 'zztkn',
	name: 'tree node children affordance (RCZ-141)',
	nodes: [
		{ tipo: TIPO, parent: 'test1', model: 'section', term: { 'lg-eng': 'zztkn affordance' } },
		{
			tipo: TERM_TIPO,
			parent: TIPO,
			model: 'component_input_text',
			is_translatable: true,
			order_number: 1,
		},
		{
			tipo: PARENT_TIPO,
			parent: TIPO,
			model: 'component_relation_parent',
			relations: [{ tipo: CHILDREN_TIPO }],
			properties: selfRequestConfig(),
			order_number: 2,
		},
		{
			tipo: CHILDREN_TIPO,
			parent: TIPO,
			model: 'component_relation_children',
			relations: [{ tipo: PARENT_TIPO }],
			properties: selfRequestConfig(),
			order_number: 3,
		},
		{
			tipo: DESCRIPTOR_TIPO,
			parent: TIPO,
			model: 'component_radio_button',
			order_number: 4,
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ source: 'section', value: ['dd64'] }] },
							show: { ddo_map: [{ tipo: 'dd62', parent: 'self', section_tipo: 'dd64' }] },
						},
					],
				},
			},
		},
		{
			tipo: 'zztkn6',
			parent: TIPO,
			model: 'section_map',
			order_number: 5,
			properties: {
				thesaurus: {
					term: TERM_TIPO,
					parent: PARENT_TIPO,
					children: CHILDREN_TIPO,
					is_descriptor: DESCRIPTOR_TIPO,
				},
			},
		},
		{
			tipo: 'zztkn7',
			parent: TIPO,
			model: 'section_list_thesaurus',
			order_number: 6,
			properties: {
				show: {
					ddo_map: [
						{ tipo: TERM_TIPO, type: 'term' },
						{ tipo: CHILDREN_TIPO, type: 'link_children' },
					],
				},
			},
		},
	] as never,
});

function parentLink(parentId: number) {
	return [
		{
			id: 1,
			type: 'dd47',
			section_id: String(parentId),
			section_tipo: TIPO,
			from_component_tipo: PARENT_TIPO,
		},
	];
}

function descriptorFlag(yesNo: 1 | 2) {
	return [
		{
			type: 'dd151',
			section_id: String(yesNo),
			section_tipo: 'dd64',
			from_component_tipo: DESCRIPTOR_TIPO,
		},
	];
}

let table = 'matrix_test';
async function seed(sectionId: number, relation: Record<string, unknown>): Promise<void> {
	await sql.unsafe(
		`INSERT INTO "${table}" (section_id, section_tipo, relation, "string")
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)`,
		[
			sectionId,
			TIPO,
			JSON.stringify(relation),
			JSON.stringify({
				[TERM_TIPO]: [{ id: 1, lang: 'lg-eng', value: `zz affordance ${sectionId}` }],
			}),
		] as (string | number)[],
	);
}

interface Measured {
	node: { has_descriptor_children?: boolean; ar_elements: { type: string; value?: unknown }[] };
	orderedLoads: number;
	flagReads: number;
	charges: { units: number; site: string }[];
}
let measured: Measured | null = null;
function requireMeasured(): Measured {
	if (measured === null) throw new Error('the measured build did not run — see the first test');
	return measured;
}

beforeAll(async () => {
	await dropSituation(AFFORDANCE_SITUATION);
	await ensureSituation(AFFORDANCE_SITUATION);
	table = (await getMatrixTableFromTipo(TIPO)) ?? 'matrix_test';
	await seed(G, {});
	await seed(P, { [PARENT_TIPO]: parentLink(G) });
	for (let index = 0; index < CHILD_COUNT; index++) {
		const flag =
			index === 0
				? { [DESCRIPTOR_TIPO]: descriptorFlag(1) }
				: index === 1
					? { [DESCRIPTOR_TIPO]: descriptorFlag(2) }
					: {};
		await seed(FIRST_CHILD + index, { [PARENT_TIPO]: parentLink(P), ...flag });
	}
});
afterAll(async () => {
	expect(await dropSituation(AFFORDANCE_SITUATION)).toBe(0);
});

describe('RCZ-141 — the link_children affordance', () => {
	test('get_children_data of G builds node P: its affordance is measured through the real doors', async () => {
		const realGetChildren = children.getChildren;
		const realFlags = repository.batchDescriptorFlags;
		const realCharge = budget.chargeRequestBudget;
		let orderedLoads = 0;
		let flagReads = 0;
		const charges: { units: number; site: string }[] = [];
		const spies = [
			spyOn(children, 'getChildren').mockImplementation(async (...args) => {
				if (Number(args[0]) === P) orderedLoads++;
				return realGetChildren(...args);
			}),
			spyOn(repository, 'batchDescriptorFlags').mockImplementation(async (locators) => {
				if (locators.some((locator) => Number(locator.section_id) >= FIRST_CHILD)) flagReads++;
				return realFlags(locators);
			}),
			spyOn(budget, 'chargeRequestBudget').mockImplementation((units, site) => {
				charges.push({ units, site });
				return realCharge(units, site);
			}),
		];
		let response: { data: unknown };
		try {
			// inside a request budget, as the parse door opens one around dispatch
			response = await budget.runWithRequestBudget(new budget.RequestBudget(1_000_000), () =>
				getChildrenData(
					{
						dd_api: 'dd_ts_api',
						action: 'get_children_data',
						source: { section_tipo: TIPO, section_id: G, children_tipo: CHILDREN_TIPO },
					} as never,
					SUPERUSER,
				),
			);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
		const page = response.data as { ar_children_data: Measured['node'][] };
		// FLOOR: G has exactly the one child P, built
		expect(page.ar_children_data.length).toBe(1);
		measured = {
			node: page.ar_children_data[0] as Measured['node'],
			orderedLoads,
			flagReads,
			charges,
		};
	});

	test('the affordance is still right: a descriptor child (active button) and an ND child (the ND link)', () => {
		const { node } = requireMeasured();
		expect(node.has_descriptor_children).toBe(true);
		expect(node.ar_elements.find((element) => element.type === 'link_children')?.value).toBe(
			'button show children',
		);
		expect(node.ar_elements.some((element) => element.type === 'link_children_nd')).toBe(true);
	});

	test('no ORDERED load of P’s children (no sibling-order read per child just to paint an icon)', () => {
		expect(requireMeasured().orderedLoads).toBe(0);
	});

	test('ONE flag pass for both kinds (it was one per kind)', () => {
		expect(requireMeasured().flagReads).toBe(1);
	});

	test('the probe is CHARGED to the request budget: ceil(children / CHILD_FLAGS_PER_UNIT) units, before it reads', () => {
		const charged = requireMeasured().charges.filter(
			(charge) => charge.site === 'ts_object.link_children',
		);
		expect(charged.map((charge) => charge.units)).toContain(
			Math.ceil(CHILD_COUNT / CHILD_FLAGS_PER_UNIT),
		);
	});

	test('a budget too small for the probe REFUSES the request (request.budget_exceeded), never a cut answer', async () => {
		const refusal = await budget
			.runWithRequestBudget(new budget.RequestBudget(0), () =>
				getChildrenData(
					{
						dd_api: 'dd_ts_api',
						action: 'get_children_data',
						source: { section_tipo: TIPO, section_id: G, children_tipo: CHILDREN_TIPO },
					} as never,
					SUPERUSER,
				),
			)
			.catch((error: unknown) => error);
		expect((refusal as { code?: string }).code).toBe('request.budget_exceeded');
	});

	const MANY = 1_200;
	const WIDE = 3; // a node of MANY children, the first two a descriptor and an ND

	/** Node `sectionId` built for `principal`: the units its affordance cost, the scoped batches. */
	async function affordanceFor(principal: Principal, sectionId: number) {
		const scoped = spyOn(recordScope, 'scopeRecords');
		const charged = spyOn(budget, 'chargeRequestBudget');
		try {
			const node = await runWithRequestContext(
				{ requestId: 'zztkn', clientIp: '127.0.0.1', principal } as never,
				() => buildNodeData(TIPO, sectionId, {}, null, principal),
			);
			return {
				descendable: node.has_descriptor_children === true,
				units: charged.mock.calls
					.filter((call) => call[1] === 'ts_object.link_children')
					.reduce((sum, call) => sum + call[0], 0),
				batches: scoped.mock.calls.map((call) => (call[1] as unknown as unknown[]).length),
			};
		} finally {
			scoped.mockRestore();
			charged.mockRestore();
		}
	}

	test('RDA-158: a caller who may see none of the children pays for the probe all the same', async () => {
		const outsider: Principal = { userId: 999_999_943, isGlobalAdmin: false, isDeveloper: false };
		const seen = await affordanceFor(outsider, P);
		expect(seen.descendable).toBe(false);
		expect(seen.units).toBe(Math.ceil(CHILD_COUNT / CHILD_FLAGS_PER_UNIT));
	});

	test('RDA-158: the scope is asked a chunk at a time, and no further than both kinds', async () => {
		await seed(WIDE, {});
		await sql.unsafe(
			`INSERT INTO "${table}" (section_id, section_tipo, relation)
			 SELECT 2000 + n, $1, CASE n
				WHEN 1 THEN $3::text::jsonb WHEN 2 THEN $4::text::jsonb ELSE $2::text::jsonb END
			 FROM generate_series(1, ${MANY}) AS n`,
			[
				TIPO,
				JSON.stringify({ [PARENT_TIPO]: parentLink(WIDE) }),
				JSON.stringify({ [PARENT_TIPO]: parentLink(WIDE), [DESCRIPTOR_TIPO]: descriptorFlag(1) }),
				JSON.stringify({ [PARENT_TIPO]: parentLink(WIDE), [DESCRIPTOR_TIPO]: descriptorFlag(2) }),
			],
		);
		const seen = await affordanceFor(SUPERUSER, WIDE);
		expect(seen.descendable).toBe(true);
		expect(seen.units).toBe(Math.ceil(MANY / CHILD_FLAGS_PER_UNIT));
		expect(seen.batches).toEqual([500]);
	});

	test('RDA-168: a children PAGE is charged the whole sibling set, and stays the same page', async () => {
		const childrenUnits = async (sectionId: number) => {
			const charged = spyOn(budget, 'chargeRequestBudget');
			try {
				const page = await children.getChildren(sectionId, TIPO, CHILDREN_TIPO, 5);
				return {
					page: page.map((child) => child.section_id),
					units: charged.mock.calls
						.filter((call) => call[1] === 'children.sibling_set')
						.map((call) => call[0]),
				};
			} finally {
				charged.mockRestore();
			}
		};
		expect(await childrenUnits(P)).toEqual({
			page: [0, 1, 2, 3, 4].map((offset) => FIRST_CHILD + offset),
			units: [Math.ceil(CHILD_COUNT / childrenTest.CHILDREN_PER_UNIT)],
		});
		const wide = await childrenUnits(WIDE);
		expect(wide.page).toHaveLength(5);
		expect(wide.units[0]).toBeGreaterThanOrEqual(Math.ceil(MANY / childrenTest.CHILDREN_PER_UNIT));
	});
});
