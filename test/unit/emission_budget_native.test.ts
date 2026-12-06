/**
 * ONE RESPONSE, ONE BUDGET (RC deep audit W1: RCX-021,
 * WC-2026-12-06-emission-budget; resolve/emission_budget.ts +
 * resolve/component_data.ts EmissionContext).
 *
 * The ddo_map is bounded (2048 entries) and the page is bounded, but rows ×
 * locators × children multiplied in ONE in-memory array: a client map naming
 * the same child hundreds of times under one portal turned one read into
 * millions of items. Every response array is now armed with
 * EMISSION_ITEM_BUDGET at birth; the item past it refuses the read with
 * `request.read_too_large` — never a truncated page.
 *
 * Situation (zzemb, built and torn down here): S with portal P → T, T with
 * literal L; T/1..LOCATORS, S/1..ROWS each pointing at every T record. The
 * budget is lowered (spy on emissionItemBudget) so the situation stays small;
 * the default budget is held separately on a bare EmissionContext.
 *
 * Measured: a client map naming the same child 50× under one parent emits
 * what naming it once does (duplicates collapse before emission), so the
 * multiplier the budget bounds is rows × locators × DISTINCT children.
 *
 * Mutant: armEmissionBudget a no-op → the three refusal legs red.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { EmissionContext } from '../../src/core/resolve/component_data.ts';
import * as budget from '../../src/core/resolve/emission_budget.ts';
import { readSection } from '../../src/core/section/read.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { asPrincipal, profileIdentities } from '../helpers/profile_identities.ts';

const TLD = 'zzemb';
const S = `${TLD}1`;
const P = `${TLD}2`;
const T = `${TLD}3`;
const L = `${TLD}4`;
const LOCATORS = 20;
const ROWS = 30;
const SMALL_BUDGET = 500;
const NOLAN = 'lg-nolan';

const SECTION_NODE = { model: 'section', parent: 'dd14', relations: [{ tipo: 'test24' }] };

const SITUATION = situation({
	name: 'emission budget',
	tld: TLD,
	nodes: [
		{ tipo: S, ...SECTION_NODE },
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
	],
	records: [
		...Array.from({ length: LOCATORS }, (_, index) => ({
			section_tipo: T,
			section_id: index + 1,
			columns: { string: { [L]: [{ id: 1, lang: NOLAN, value: `zzemb target ${index + 1}` }] } },
		})),
		...Array.from({ length: ROWS }, (_, row) => ({
			section_tipo: S,
			section_id: row + 1,
			columns: {
				relation: {
					[P]: Array.from({ length: LOCATORS }, (_, index) => ({
						id: index + 1,
						type: 'dd151',
						section_tipo: T,
						section_id: index + 1,
						from_component_tipo: P,
					})),
				},
			},
		})),
	],
});

const IDENTITIES = profileIdentities('emission_budget_native', {
	full: {
		userId: 945401,
		project: 945421,
		grants: [
			[S, S, 1],
			[S, P, 1],
			[T, T, 1],
			[T, L, 1],
		],
	},
});

let full: Principal;
let lowered: ReturnType<typeof spyOn> | null = null;

beforeAll(async () => {
	await assertTestDatabase('emission_budget_native');
	await ensureSituation(SITUATION);
	full = (await IDENTITIES.install()).full;
}, 60000);

afterAll(async () => {
	lowered?.mockRestore();
	await IDENTITIES.sweep();
	expect(await dropSituation(SITUATION)).toBe(0);
}, 60000);

/** A list read of S as FULL with a client map: P plus `copies` copies of L under it. */
async function readWith(rows: number, copies: number) {
	const ddoMap = [
		{ tipo: P, parent: S, section_tipo: S, limit: LOCATORS },
		...Array.from({ length: copies }, () => ({ tipo: L, parent: P, section_tipo: T })),
	];
	const rqo = {
		action: 'read',
		source: { action: 'search', model: 'section', tipo: S, section_tipo: S, mode: 'list' },
		sqo: { section_tipo: [S], limit: rows },
		show: { ddo_map: ddoMap },
	};
	return asPrincipal(full, () => readSection(rqo as never, full));
}

const itemsOf = (result: { data?: unknown[] }) => (result.data ?? []).length;

describe('the default budget arms every response array (EMISSION_ITEM_BUDGET)', () => {
	test('a bare EmissionContext holds the budget and refuses the next item', () => {
		const emission = new EmissionContext();
		const cap = budget.EMISSION_ITEM_BUDGET;
		for (let index = 0; index < cap; index += 1) emission.items.push({} as never);
		expect(emission.items.length).toBe(cap);
		expect(() => emission.items.push({} as never)).toThrow(
			expect.objectContaining({ code: 'request.read_too_large' }),
		);
		expect(emission.items.length).toBe(cap);
	});

	test('a TM fork shares the armed array (same budget, same count)', () => {
		const emission = new EmissionContext();
		const fork = emission.fork(null);
		expect(fork.items).toBe(emission.items);
		for (let index = 0; index < budget.EMISSION_ITEM_BUDGET; index += 1)
			fork.items.push({} as never);
		expect(() => emission.items.push({} as never)).toThrow(
			expect.objectContaining({ code: 'request.read_too_large' }),
		);
	});

	test('the armed push is invisible to JSON and structuredClone', () => {
		const emission = new EmissionContext();
		emission.items.push({ a: 1 } as never);
		expect(JSON.stringify(emission.items)).toBe('[{"a":1}]');
		expect(structuredClone(emission.items)).toEqual([{ a: 1 }] as never);
	});
});

describe('a section read past the budget is refused, never cut (budget lowered to 500)', () => {
	beforeAll(() => {
		lowered = spyOn(budget, 'emissionItemBudget').mockReturnValue(SMALL_BUDGET);
	});
	afterAll(() => {
		lowered?.mockRestore();
		lowered = null;
	});

	test('control: one row, one child per locator, is served whole', async () => {
		const result = await readWith(1, 1);
		const count = itemsOf(result);
		expect(count).toBeGreaterThan(LOCATORS);
		expect(count).toBeLessThan(SMALL_BUDGET);
		expect(JSON.stringify(result.data)).toContain(`zzemb target ${LOCATORS}`);
	});

	test('the same child 50× under P adds no items (duplicates under one parent collapse)', async () => {
		const once = await readWith(1, 1);
		const fifty = await readWith(1, 50);
		expect(itemsOf(fifty)).toBe(itemsOf(once));
	});

	test('30 rows × 20 locators × one child (600+ items) → request.read_too_large (the TOTAL is budgeted)', async () => {
		await expect(readWith(ROWS, 1)).rejects.toMatchObject({ code: 'request.read_too_large' });
	});

	test('control: the same map on 10 rows (~200+ items) is served', async () => {
		const result = await readWith(10, 1);
		expect(itemsOf(result)).toBeLessThan(SMALL_BUDGET);
		expect(itemsOf(result)).toBeGreaterThan(10 * LOCATORS);
	});
});
