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
 * Mutation: unscopedColumnReadable → ddoIsAuthorized(declared) only (the old
 * gate) → the RCX-015 leg goes red.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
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

	test('FULL still reads RF when the ddo declares the rule-granted dd1324', async () => {
		expect(await readAs('full', R, declaring(RULE_SECTION))).toContain(SECRET);
	});

	test('NO_FIELD cannot open RF by declaring the rule-granted dd1324 (RCX-015)', async () => {
		expect(await readAs('noField', R, declaring(RULE_SECTION))).not.toContain(SECRET);
	});

	test('NO_FIELD cannot open RF by declaring H, where a grant on RF is keyed (RCX-124)', async () => {
		expect(await readAs('noField', R, declaring(H))).not.toContain(SECRET);
	});
});

describe('a NESTED client ddo is judged at its parent targets (RCX-016)', () => {
	const nested = (section?: string) => [
		{ tipo: HP, parent: 'self', section_tipo: H },
		{ tipo: RG, parent: HP, ...(section === undefined ? {} : { section_tipo: section }) },
	];

	test('control: FULL reads RG through HP', async () => {
		expect(await readAs('full', H, nested(R))).toContain(NESTED_SECRET);
	});

	for (const [label, section] of [
		['undeclared', undefined],
		['self', 'self'],
	] as const) {
		test(`NO_FIELD cannot read RG through HP with an ${label} section (grant keyed at H)`, async () => {
			expect(await readAs('noField', H, nested(section))).not.toContain(NESTED_SECRET);
		});
	}
});
