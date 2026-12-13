/**
 * THE NESTED-EMISSION DOOR judges a nested child at the section its value is
 * READ from (RC delta re-audit C1: RCY-005 / RCY-007 / RCY-009 —
 * src/core/relations/nested_admission.ts, its JudgedSections invariant in
 * src/core/section/read.ts emitDdoData).
 *
 * The behavioural matrix: {self-referencing portal, get_ddo_map directive,
 * resolve_data chip} × {own (control), foreign rule-granted section, foreign
 * sibling section} — a principal who may read the host and the portal but not
 * the linked field (or not the chip's section) gets NO value; the full
 * principal gets it (non-vacuity). The temporal-literal leg of the plan's matrix
 * lives with the record-address class (read_record_address_native).
 *
 * Situation (zzjsx, built and torn down here):
 *   R  (rows)  RN name (readable), RS secret (not granted), RP a SELF-referencing
 *              portal (sqo {source:'self'}) showing RN — R/1 → R/2;
 *   H  (host)  HP portal → [R] showing RN (H/1 → R/2), HF / HF2 fields, a
 *              section_map {main: {term: HF, model: HF2}};
 *   U  a VIRTUAL sibling of R (relations → R): holds RN, U/1.
 * RESTRICTED holds H, HP, HF, HF2, R, RN, RP — and the wrong-section traps
 * [H, RP] / [H, RS]; never (R, RS) nor anything on U. (A portal declared at the
 * rule-granted dd1324 is already refused by stage 1 — that leg is a guard.)
 *
 * Mutants (each red here, 2026-12-13):
 *  - the door call removed from relation_core emitPortalChild → the resolve_data
 *    leg (only the emitter holds it) + the invariant fires on every client nested
 *    emission (internal.invariant) → the self-portal and directive legs 500;
 *  - the invariant check removed from emitDdoData → the invariant probe leg;
 *  - read.ts parentConfiguredTargets back to the DECLARED section AND the door
 *    admitting every client child → the self-portal dd1324 leg;
 *  - explicit.ts resolveSectionMapGetDdoMap taking every column extra again →
 *    the directive leg.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Ddo } from '../../src/core/concepts/ddo.ts';
import { isErrorInDomain } from '../../src/core/errors/dedalo_error.ts';
import type { ElementNode } from '../../src/core/relations/element_registry.ts';
import { admitNestedChild } from '../../src/core/relations/nested_admission.ts';
import { EmissionContext } from '../../src/core/resolve/component_data.ts';
import { emitDdoData, readSection } from '../../src/core/section/read.ts';
import { routeSectionRead } from '../../src/core/section/read_facade.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { asPrincipal, type Grant, profileIdentities } from '../helpers/profile_identities.ts';

const TLD = 'zzjsx';
const R = `${TLD}1`;
const RN = `${TLD}2`;
const RS = `${TLD}3`;
const RP = `${TLD}4`;
const H = `${TLD}5`;
const HP = `${TLD}6`;
const U = `${TLD}7`;
const HF = `${TLD}8`;
const HF2 = `${TLD}9`;
const HMAP = `${TLD}10`;
const HS = `${TLD}11`; // component_select in H → R (its own config names RN only)
const HDF = `${TLD}12`; // component_dataframe slot of HS (frames → R)
const RULE_SECTION = 'dd1324'; // tools register: RULE_READ for every user

const LINKED_NAME = 'zzjsx linked name';
const LINKED_SECRET = 'zzjsx linked secret';
const FOREIGN_NAME = 'zzjsx foreign name';

const SECTION_NODE = { model: 'section', parent: 'dd14', relations: [{ tipo: 'test24' }] };
const text = (value: string) => [{ id: 1, lang: 'lg-nolan', value }];
const link = (from: string, section: string, id: number) => [
	{ id: 1, type: 'dd151', section_tipo: section, section_id: id, from_component_tipo: from },
];

const SITUATION = situation({
	name: 'nested emission judged at the section it is read from',
	tld: TLD,
	nodes: [
		{ tipo: R, ...SECTION_NODE },
		{ tipo: RN, parent: R, model: 'component_input_text' },
		{ tipo: RS, parent: R, model: 'component_input_text' },
		{
			tipo: RP,
			parent: R,
			model: 'component_portal',
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ source: 'self' }] },
							show: { ddo_map: [{ tipo: RN, parent: 'self', section_tipo: 'self' }] },
						},
					],
				},
			},
		},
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
							show: { ddo_map: [{ tipo: RN, parent: 'self', section_tipo: R }] },
						},
					],
				},
			},
		},
		{ tipo: HF, parent: H, model: 'component_input_text' },
		{ tipo: HF2, parent: H, model: 'component_input_text' },
		{ tipo: HMAP, parent: H, model: 'section_map', properties: { main: { term: HF, model: HF2 } } },
		{
			tipo: HS,
			parent: H,
			model: 'component_select',
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ source: 'section', value: [R] }] },
							show: { ddo_map: [{ tipo: RN, parent: 'self', section_tipo: R }] },
						},
					],
				},
			},
		},
		{
			tipo: HDF,
			parent: HS,
			model: 'component_dataframe',
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ source: 'section', value: [R] }] },
							show: { ddo_map: [{ tipo: RN, parent: 'self', section_tipo: 'self' }] },
						},
					],
				},
			},
		},
		{ tipo: U, model: 'section', parent: 'dd14', relations: [{ tipo: R }] },
	],
	records: [
		{ section_tipo: R, section_id: 1, columns: { relation: { [RP]: link(RP, R, 2) } } },
		{
			section_tipo: R,
			section_id: 2,
			columns: { string: { [RN]: text(LINKED_NAME), [RS]: text(LINKED_SECRET) } },
		},
		{
			section_tipo: H,
			section_id: 1,
			columns: {
				string: { [HF]: text('zzjsx hf') },
				relation: {
					[HP]: link(HP, R, 2),
					[HS]: [{ id: 1, type: 'dd151', section_tipo: R, section_id: 2, from_component_tipo: HS }],
					// H/1's frame on HS's item 1 — read from H/1, so judged at H
					[HDF]: [
						{
							id: 1,
							type: 'dd490',
							id_key: 1,
							section_tipo: R,
							section_id: 2,
							from_component_tipo: HDF,
							main_component_tipo: HS,
						},
					],
				},
			},
		},
		{ section_tipo: U, section_id: 1, columns: { string: { [RN]: text(FOREIGN_NAME) } } },
	],
});

const SHARED_GRANTS: Grant[] = [
	[H, H, 1],
	[H, HP, 1],
	[H, HF, 1],
	[H, HF2, 1],
	[H, HS, 1],
	[R, R, 1],
	[R, RN, 1],
	[R, RP, 1],
];
const PROJECT = 945321;
const IDENTITIES = profileIdentities('nested_emission_judged_native', {
	full: {
		userId: 945301,
		project: PROJECT,
		grants: [...SHARED_GRANTS, [R, RS, 1], [U, U, 1], [U, RN, 1], [H, HDF, 1], [R, HDF, 1]],
	},
	// [H, RP] / [H, RS]: grants keyed on the WRONG section — a portal declared at H
	// passes stage 1 there, and the old parent-target judgment (targets of the
	// self-referencing RP AT ITS DECLARED H = H) then honoured [H, RS]
	restricted: {
		userId: 945302,
		project: PROJECT,
		// [R, HDF]: the select's TARGET section — a frame is read from the MAIN (H)
		grants: [...SHARED_GRANTS, [H, RP, 1], [H, RS, 1], [R, HDF, 1]],
	},
});

type Who = 'full' | 'restricted';
let principals: Record<Who, Principal>;

beforeAll(async () => {
	await ensureSituation(SITUATION);
	principals = await IDENTITIES.install();
}, 60000);

afterAll(async () => {
	await IDENTITIES.sweep();
	expect(await dropSituation(SITUATION)).toBe(0);
}, 60000);

/** A list read of `section` with the client's `show` block; the data as text. */
async function sectionRead(who: Who, section: string, show: Record<string, unknown>) {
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
		show,
	};
	const principal = principals[who];
	const result = await asPrincipal(principal, () => readSection(rqo as never, principal));
	return JSON.stringify(result.data ?? []);
}

describe('self-referencing portal declared at a foreign section (RCY-007)', () => {
	const map = (declared: string) => ({
		ddo_map: [
			{ tipo: RP, parent: 'self', section_tipo: declared },
			{ tipo: RS, parent: RP },
		],
	});

	test('control: FULL reads RS of the linked R/2 (portal declared at R)', async () => {
		expect(await sectionRead('full', R, map(R))).toContain(LINKED_SECRET);
	});

	test('control: RESTRICTED reads the portal own-config column RN of R/2', async () => {
		expect(
			await sectionRead('restricted', R, {
				ddo_map: [{ tipo: RP, parent: 'self', section_tipo: R }],
			}),
		).toContain(LINKED_NAME);
	});

	test('RESTRICTED gets no RS through the portal declared at R', async () => {
		expect(await sectionRead('restricted', R, map(R))).not.toContain(LINKED_SECRET);
	});

	test('RESTRICTED gets no RS through the portal declared at the rule-granted dd1324', async () => {
		expect(await sectionRead('restricted', R, map(RULE_SECTION))).not.toContain(LINKED_SECRET);
	});

	test('RESTRICTED gets no RS through the portal declared at H (a wrong-section grant on RS)', async () => {
		expect(await sectionRead('restricted', R, map(H))).not.toContain(LINKED_SECRET);
	});
});

describe('a get_ddo_map directive is client input (RCY-005)', () => {
	const directive = (nested: Record<string, unknown>) => ({
		get_ddo_map: {
			model: 'section_map',
			columns: [
				{ path: ['main', 'term'], tipo: HP, section_tipo: H, parent: H },
				{ path: ['main', 'model'], tipo: RS, parent: HP, ...nested },
			],
		},
	});

	test('control: the directive serves its own resolved column (HF) to RESTRICTED', async () => {
		const data = await sectionRead('restricted', H, {
			get_ddo_map: { model: 'section_map', columns: [{ path: ['main', 'term'] }] },
		});
		expect(data).toContain('zzjsx hf');
	});

	test("RESTRICTED gets no RS through a column naming section_tipo ['dd1324', R]", async () => {
		expect(
			await sectionRead('restricted', H, directive({ section_tipo: [RULE_SECTION, R] })),
		).not.toContain(LINKED_SECRET);
	});

	test('RESTRICTED gets no RS through a column naming [H, R] (judged at its FIRST entry, a wrong-section grant)', async () => {
		expect(await sectionRead('restricted', H, directive({ section_tipo: [H, R] }))).not.toContain(
			LINKED_SECRET,
		);
	});

	test('RESTRICTED gets no RS through an undeclared nested column', async () => {
		expect(await sectionRead('restricted', H, directive({}))).not.toContain(LINKED_SECRET);
	});

	test('the column extras never become the identity: no HP / RS column is resolved at all', async () => {
		const data = await sectionRead('full', H, directive({ section_tipo: [RULE_SECTION, R] }));
		expect(data).not.toContain(LINKED_SECRET);
		expect(data).not.toContain(`"tipo":"${HP}"`);
	});
});

/** resolve_data of HP with injected chips and a client child RN; the data as text. */
async function resolveChips(who: Who, chips: { section_tipo: string; section_id: number }[]) {
	const rqo = {
		action: 'read',
		source: {
			action: 'resolve_data',
			model: 'component_portal',
			tipo: HP,
			section_tipo: H,
			mode: 'search',
			value: chips,
		},
		show: { ddo_map: [{ tipo: RN, parent: 'self' }] },
	};
	const principal = principals[who];
	const result = await asPrincipal(principal, () => routeSectionRead(rqo as never, principal));
	return JSON.stringify(result.body);
}

describe('resolve_data chips are judged at the chip section (RCY-009)', () => {
	test('control: RESTRICTED resolves RN of a chip inside the portal targets (R/2)', async () => {
		expect(await resolveChips('restricted', [{ section_tipo: R, section_id: 2 }])).toContain(
			LINKED_NAME,
		);
	});

	test('control: FULL (grant on U) resolves RN of the virtual-sibling chip U/1', async () => {
		expect(await resolveChips('full', [{ section_tipo: U, section_id: 1 }])).toContain(
			FOREIGN_NAME,
		);
	});

	test('RESTRICTED (no grant on U) gets no RN of the chip U/1', async () => {
		expect(await resolveChips('restricted', [{ section_tipo: U, section_id: 1 }])).not.toContain(
			FOREIGN_NAME,
		);
	});
});

/** A fabricated parent node whose children are the CLIENT's (nothing server-derived). */
function clientParent(): ElementNode {
	return {
		key: 'probe-client-parent',
		parentKey: null,
		tipo: HP,
		section_tipo: H,
		mode: 'list',
		view: null,
		lang: 'lg-nolan',
		limit: null,
		parent_grouper: null,
		properties: null,
		effectiveConfig: [],
		configSource: 'root',
		injected: false,
		injectedSlots: [],
		dataChildrenInjected: false,
		childOrigin: 'client',
		children: [],
		serverChildren: { byTipo: new Map(), targets: [] },
		oneLevel: false,
	};
}

/** An EDIT read of H/1 with the client's `show` block; the data items. */
async function hostEditRead(who: Who, show: Record<string, unknown>) {
	const rqo = {
		action: 'read',
		source: { action: 'search', model: 'section', tipo: H, section_tipo: H, mode: 'edit' },
		sqo: { section_tipo: [H], filter_by_locators: [{ section_tipo: H, section_id: 1 }], limit: 1 },
		show,
	};
	const principal = principals[who];
	const result = await asPrincipal(principal, () => readSection(rqo as never, principal));
	return ((result.data ?? []) as { tipo?: string }[]).filter((item) => item.tipo === HDF);
}

describe('a select-family frame is judged at the MAIN record section (review fold of RCY-005)', () => {
	// HDF undeclared under HS: stage 1 judges it at HS's TARGETS (R) — so both
	// personas hold [R, HDF] — but a frame is read from H/1, so the frame
	// emitter's door judges it at H
	const show = {
		ddo_map: [
			{ tipo: HS, parent: 'self', section_tipo: H, mode: 'edit' },
			{ tipo: HDF, parent: HS, mode: 'edit' },
		],
	};

	test('control: FULL (holds [H, HDF]) gets the frame of H/1', async () => {
		expect((await hostEditRead('full', show)).length).toBeGreaterThan(0);
	});

	test('RESTRICTED (holds [R, HDF] only — the wrong section) gets no frame', async () => {
		expect(await hostEditRead('restricted', show)).toEqual([]);
	});
});

describe('the JudgedSections invariant (by construction)', () => {
	const emitNested = (emission: EmissionContext, parentNode: ElementNode) =>
		emitDdoData(
			{ tipo: RN, section_tipo: R, parent: HP, mode: 'list' } as Ddo,
			[],
			{ section_tipo: R, section_id: 2, columns: {} } as never,
			{ section_tipo: R, section_id: 2 },
			'list',
			'lg-nolan',
			HP,
			emission,
			true,
			1,
			{ parentNode, path: [] },
		);

	test('a client-map child emitted with no door verdict is refused (internal.invariant)', async () => {
		const error = await emitNested(new EmissionContext(), clientParent()).catch((e: unknown) => e);
		expect(isErrorInDomain(error, 'internal')).toBe(true);
		expect(String((error as Error).message)).toContain('never admitted');
	});

	test('a door that ASKED, was refused and emitted anyway is refused (review fold)', async () => {
		const emission = new EmissionContext();
		const parent = clientParent();
		const verdict = await asPrincipal(principals.restricted, async () => {
			const admitted = await admitNestedChild(emission, parent, { tipo: RN } as Ddo, U);
			// U: RESTRICTED holds no grant there — the door says no …
			const error = await asPrincipal(principals.restricted, () =>
				emitDdoData(
					{ tipo: RN, section_tipo: U, parent: HP, mode: 'list' } as Ddo,
					[],
					{ section_tipo: U, section_id: 1, columns: {} } as never,
					{ section_tipo: U, section_id: 1 },
					'list',
					'lg-nolan',
					HP,
					emission,
					true,
					1,
					{ parentNode: parent, path: [] },
				).catch((e: unknown) => e),
			);
			return { admitted, error };
		});
		expect(verdict.admitted).toBe(false);
		// … and emitting it regardless trips the invariant
		expect(isErrorInDomain(verdict.error, 'internal')).toBe(true);
	});

	test('an admission under ONE parent does not cover another parent (review fold)', async () => {
		const emission = new EmissionContext();
		await admitNestedChild(
			emission,
			{ ...clientParent(), key: 'other-parent' },
			{ tipo: RN } as Ddo,
			R,
		);
		const error = await emitNested(emission, clientParent()).catch((e: unknown) => e);
		expect(isErrorInDomain(error, 'internal')).toBe(true);
	});

	test('control: the same emission after the door judged (R, RN) passes the invariant', async () => {
		const emission = new EmissionContext();
		const parent = clientParent();
		await admitNestedChild(emission, parent, { tipo: RN } as Ddo, R);
		await expect(emitNested(emission, parent)).resolves.toBeUndefined();
	});

	test('control: an ONTOLOGY-map child is never refused by the invariant (decision (d))', async () => {
		const parent = { ...clientParent(), childOrigin: 'ontology' as const };
		await expect(emitNested(new EmissionContext(), parent)).resolves.toBeUndefined();
	});
});
