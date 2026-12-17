/**
 * THE UNSCOPED COLUMN GATE judges a column at the node's OWN section (RC deep
 * audit W1: RCX-015 / RCX-016 / RCX-124; src/core/section/read.ts
 * unscopedColumnReadable).
 *
 * A DIRECT column is emitted from each ROW's own record whatever section the
 * ddo declares, so declaring a rule-granted section (the tools register
 * dd1324, read by every user) must not open a component of the rows the
 * principal may not read: the column is judged at every row section too.
 * A NESTED client ddo with no section is judged at its parent's configured
 * targets, never at the read section.
 *
 * Situation (zzcgr, built and torn down here): R (rows) with field RF holding
 * a secret and RG (outside HP's config) holding another; H (host) with portal
 * HP → [R] showing RF, and field HF. RF through HP is the subdatum read floor
 * (HP's own config, by design) — so the nested legs read RG. Principals: FULL
 * (R + RF + RG), NO_FIELD (R's section grant, no RF / RG; grants keyed [H, RF], [H, RG] —
 * a grant on the WRONG section, which the old read-section judgment honoured).
 *
 * Since E1 (b39086af2c, a rule grant holds only its section's OWN elements) the
 * dd1324 shape is refused one layer earlier, for EVERY caller: (dd1324, RF) is
 * level 0, so the declared judgement drops the column before the row sections
 * are asked — FULL included. The row-section judgement is proven by the
 * RCX-124 leg (a PROFILE grant keyed on the wrong section, which E1 does not
 * touch).
 *
 * Mutations: unscopedColumnReadable → ddoIsAuthorized(declared) only (the old
 * gate) → the RCX-124 leg goes red; E1 containment off (containedRule) → the
 * FULL dd1324 leg goes red.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { namesNoPlainSection } from '../../src/core/relations/request_config/self_depth.ts';
import { readSection } from '../../src/core/section/read.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { asPrincipal, type Grant, profileIdentities } from '../helpers/profile_identities.ts';

const TLD = 'zzcgr';
const R = `${TLD}1`;
const RF = `${TLD}2`;
const H = `${TLD}3`;
const HP = `${TLD}4`;
const HF = `${TLD}5`;
const RG = `${TLD}6`; // a field of R that HP's config does NOT name
const RULE_SECTION = 'dd1324'; // tools register: RULE_READ for every user
const SECRET = 'zzcgr row secret';
const HOST_VALUE = 'zzcgr host value';
const NESTED_SECRET = 'zzcgr nested secret';

const SECTION_NODE = { model: 'section', parent: 'dd14', relations: [{ tipo: 'test24' }] };

const SITUATION = situation({
	name: 'unscoped column gate at the row section',
	tld: TLD,
	nodes: [
		{ tipo: R, ...SECTION_NODE },
		{ tipo: RF, parent: R, model: 'component_input_text' },
		{ tipo: RG, parent: R, model: 'component_input_text' },
		{ tipo: H, ...SECTION_NODE },
		{
			tipo: HP,
			parent: H,
			model: 'component_portal',
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ source: 'section', value: [R] }] },
							show: { ddo_map: [{ tipo: RF, parent: 'self', section_tipo: R }] },
						},
					],
				},
			},
		},
		{ tipo: HF, parent: H, model: 'component_input_text' },
	],
	records: [
		{
			section_tipo: R,
			section_id: 1,
			columns: {
				string: {
					[RF]: [{ id: 1, lang: 'lg-nolan', value: SECRET }],
					[RG]: [{ id: 1, lang: 'lg-nolan', value: NESTED_SECRET }],
				},
			},
		},
		{
			section_tipo: H,
			section_id: 1,
			columns: {
				string: { [HF]: [{ id: 1, lang: 'lg-nolan', value: HOST_VALUE }] },
				relation: {
					[HP]: [{ id: 1, type: 'dd151', section_tipo: R, section_id: 1, from_component_tipo: HP }],
				},
			},
		},
	],
});

const HOST_GRANTS: Grant[] = [
	[H, H, 1],
	[H, HP, 1],
	[H, HF, 1],
];
const PROJECT = 945221;
const IDENTITIES = profileIdentities('column_gate_row_section_native', {
	full: {
		userId: 945201,
		project: PROJECT,
		grants: [...HOST_GRANTS, [R, R, 1], [R, RF, 1], [R, RG, 1]],
	},
	noField: {
		userId: 945202,
		project: PROJECT,
		grants: [...HOST_GRANTS, [R, R, 1], [H, RF, 1], [H, RG, 1]],
	},
});

let principals: Record<'full' | 'noField', Principal>;

beforeAll(async () => {
	await ensureSituation(SITUATION);
	principals = await IDENTITIES.install();
}, 60000);

afterAll(async () => {
	await IDENTITIES.sweep();
	expect(await dropSituation(SITUATION)).toBe(0);
}, 60000);

type Who = 'full' | 'noField';

/** A list read of `section` with the client's literal show map; the data as text. */
async function readAs(
	who: Who,
	section: string,
	ddoMap: Record<string, unknown>[],
): Promise<string> {
	const rqo = {
		action: 'read',
		source: {
			action: 'search',
			model: 'section',
			tipo: section,
			section_tipo: section,
			mode: 'list',
		},
		sqo: { section_tipo: [section], limit: 10 },
		show: { ddo_map: ddoMap },
	};
	const principal = principals[who];
	const result = await asPrincipal(principal, () => readSection(rqo as never, principal));
	return JSON.stringify(result.data ?? []);
}

describe('a DIRECT column is judged at the row section (RCX-015 / RCX-124)', () => {
	const declaring = (section: string) => [{ tipo: RF, parent: 'self', section_tipo: section }];

	test('control: FULL reads RF over R rows (declared R)', async () => {
		expect(await readAs('full', R, declaring(R))).toContain(SECRET);
	});

	test('control: NO_FIELD does not read RF over R rows (declared R)', async () => {
		expect(await readAs('noField', R, declaring(R))).not.toContain(SECRET);
	});

	// E1: declaring a section RF is not OF opens nothing, even for a principal
	// who holds RF at its own section — the control above is the floor.
	test('FULL does not read RF by declaring the rule-granted dd1324 (E1: no rule grant on a foreign tipo)', async () => {
		expect(await readAs('full', R, declaring(RULE_SECTION))).not.toContain(SECRET);
	});

	test('NO_FIELD cannot open RF by declaring the rule-granted dd1324 (RCX-015)', async () => {
		expect(await readAs('noField', R, declaring(RULE_SECTION))).not.toContain(SECRET);
	});

	test('NO_FIELD cannot open RF by declaring H, where a grant on RF is keyed (RCX-124)', async () => {
		expect(await readAs('noField', R, declaring(H))).not.toContain(SECRET);
	});
});

describe("NO_FIELD's reads really reach the rows (positive controls)", () => {
	test("NO_FIELD reads H's own field HF (a direct column it holds)", async () => {
		expect(await readAs('noField', H, [{ tipo: HF, parent: 'self', section_tipo: H }])).toContain(
			HOST_VALUE,
		);
	});

	test("NO_FIELD's read of HP expands into R/1 (HP's own config: the subdatum read floor)", async () => {
		expect(await readAs('noField', H, [{ tipo: HP, parent: 'self', section_tipo: H }])).toContain(
			SECRET,
		);
	});
});

/** A nested RG under HP, declaring `section` (absent = undeclared). */
const nested = (section?: unknown) => [
	{ tipo: HP, parent: 'self', section_tipo: H },
	{ tipo: RG, parent: HP, ...(section === undefined ? {} : { section_tipo: section }) },
];

/** Every way a nested ddo leaves (part of) its section to its parent. */
const NESTED_SPELLINGS: [string, unknown][] = [
	['undeclared', undefined],
	["'self'", 'self'],
	["{source:'self'}", [{ source: 'self' }]],
	["mixed ['self', R]", ['self', R]],
];

describe('a NESTED client ddo is judged at its parent targets (RCX-016)', () => {
	test('control: FULL reads RG through HP', async () => {
		expect(await readAs('full', H, nested(R))).toContain(NESTED_SECRET);
	});

	for (const [label, section] of NESTED_SPELLINGS) {
		test(`NO_FIELD cannot read RG through HP — ${label} (grant keyed at H)`, async () => {
			expect(await readAs('noField', H, nested(section))).not.toContain(NESTED_SECRET);
		});
	}
});

/**
 * The SECOND layer alone: stage 1 replaced by the client's LITERAL map (no
 * consolidation, no grant drop), so only section/read.ts unscopedColumnReadable
 * can refuse. Mutant: its nested branch off → the undeclared leg reds.
 *
 * The bypass is PROVEN, not assumed (review S3 #2): the control asserts the
 * stage-1 spy was called, and the mixed leg's outcome exists ONLY when stage 1
 * is bypassed (stage 1 refuses a nested 'self' spelling structurally, without
 * a throw; the read side throws engine.uncovered_scope — read.ts
 * refuseMixedSelfDeclaration, review S3 #3). Mutant: the throw removed → the
 * mixed leg reds. The plain 'self' / {source:'self'} spellings are served to
 * nobody unconsolidated (FULL included, measured); they are pinned above (both
 * layers) and by the ONE predicate both layers share (the last describe).
 */
describe('the read-side column gate holds with stage 1 bypassed (the literal map)', () => {
	let restore: (() => void) | null = null;
	let calls = (): number => 0;
	beforeAll(async () => {
		const stageOne = await import('../../src/core/relations/request_config/from_rqo.ts');
		const spy = spyOn(stageOne, 'buildRequestConfigFromRqo').mockImplementation(
			async (rqo) =>
				[
					{
						show: {
							ddo_map: structuredClone((rqo as { show: { ddo_map: unknown } }).show.ddo_map),
						},
					},
				] as never,
		);
		restore = () => spy.mockRestore();
		calls = () => spy.mock.calls.length;
	});
	afterAll(() => restore?.());

	test('control: the bypass is real — stage 1 is the spy; FULL reads RG through HP, NO_FIELD reads HF', async () => {
		const before = calls();
		expect(await readAs('full', H, nested(R))).toContain(NESTED_SECRET);
		expect(calls()).toBeGreaterThan(before);
		expect(await readAs('noField', H, [{ tipo: HF, parent: 'self', section_tipo: H }])).toContain(
			HOST_VALUE,
		);
	});

	test("a mixed ['self', R] nested ddo is uncovered scope on the read side (loud), even for FULL", async () => {
		await expect(readAs('full', H, nested(['self', R]))).rejects.toMatchObject({
			code: 'engine.uncovered_scope',
		});
	});

	test('NO_FIELD cannot read RG through HP — undeclared', async () => {
		expect(await readAs('noField', H, nested(undefined))).not.toContain(NESTED_SECRET);
	});

	/**
	 * RCZ-002 (class K1): the gate builds a map parent's targets ONCE per (parent,
	 * row section) through from_rqo's parentTargetsAt door — memoized per request,
	 * charged REQUEST_CONFIG_BUILD_UNITS before it runs. It was an uncached,
	 * uncharged build per nested client ddo per row section. Mutant: read.ts back
	 * to a direct getElementTargetSectionTipos per call → the count leg reds.
	 */
	test('RCZ-002: 200 nested copies under HP build HP’s targets ONCE, charged', async () => {
		const build = await import('../../src/core/relations/request_config/build.ts');
		const { RequestBudget, runWithRequestBudget } = await import(
			'../../src/core/api/request_budget.ts'
		);
		const { REQUEST_CONFIG_BUILD_UNITS } = await import(
			'../../src/core/relations/request_config/from_rqo.ts'
		);
		const map = [
			{ tipo: HP, parent: 'self', section_tipo: H },
			...Array.from({ length: 200 }, (_, index) => ({ tipo: RG, parent: HP, view: `v${index}` })),
		];
		const spy = spyOn(build, 'getElementTargetSectionTipos');
		try {
			const budget = new RequestBudget();
			const text = await runWithRequestBudget(budget, () => readAs('full', H, map));
			expect(text).toContain(NESTED_SECRET); // control: the nested column really was judged and served
			expect(spy.mock.calls.filter((call) => call[0] === HP)).toHaveLength(1);
			expect(budget.spent).toBeGreaterThanOrEqual(REQUEST_CONFIG_BUILD_UNITS);
			spy.mockClear();
			await expect(
				runWithRequestBudget(new RequestBudget(REQUEST_CONFIG_BUILD_UNITS - 1), () =>
					readAs('full', H, map),
				),
			).rejects.toMatchObject({ code: 'request.budget_exceeded' });
			expect(spy.mock.calls.filter((call) => call[0] === HP)).toHaveLength(0);
		} finally {
			spy.mockRestore();
		}
	});
});

describe('ONE rule for "leaves its section to the parent" — stage 1 and read side share it (S3 #8/#13)', () => {
	const cases: [string, unknown, boolean][] = [
		['undeclared', undefined, true],
		['null', null, true],
		["''", '', true],
		["'self'", 'self', true],
		["[{source:'self'}]", [{ source: 'self' }], true],
		["mixed ['self', R]", ['self', R], true],
		['plain R', R, false],
		['plain [R, H]', [R, H], false],
	];
	for (const [label, declared, expected] of cases) {
		test(label, () => {
			expect(namesNoPlainSection(declared)).toBe(expected);
		});
	}
});
