/**
 * A FRAME READ FROM A SIBLING SECTION IS ANOTHER RECORD'S CONTENT (RC deep audit
 * RCZ-026 — relation_core.ts frameBagRecord, nested_admission.ts admitFrameAtMain).
 *
 * A client frame ddo naming a sibling section_tipo Z makes the frame emitter
 * read Z/<row id>. The frame door judged the MAIN section and the column gate
 * the component grant at Z — neither asked whether the caller may read the
 * RECORD Z/<row id>, so a project-scoped reader of S/1 was served the frame bag
 * of an out-of-project Z/1 (and learned that it exists and holds frames).
 *
 * Situation (`zzfbs`, built and torn down here): S (project-gated by SF) with a
 * portal P → T and its dataframe F; sibling Z (project-gated by ZF) holding F's
 * frames for main P. S/1 and S/2 are in the persona's project; Z/1 is NOT,
 * Z/2 is. Every record of T is in project.
 *
 * Legs: the persona reading S/1 with the frame declared at Z gets an EMPTY
 * frame (no Z/1 entry); reading S/2 it gets Z/2's frame (non-vacuity: the
 * sibling read itself works); root gets Z/1's frame (the fixture holds it).
 *
 * Mutant (red, then reverted): frameBagRecord's siblingBagReadable check removed
 * → the out-of-project leg serves Z/1's entry (and the armed scope ledger
 * refuses 'relation_core.frameBagRecord' as internal.invariant).
 */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { routeSectionRead } from '../../src/core/section/read_facade.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { newRecordScopeLedger } from '../../src/core/security/scope_ledger.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { profileIdentities } from '../helpers/profile_identities.ts';

const TLD = 'zzfbs';
const S = `${TLD}1`;
const SF = `${TLD}2`;
const P = `${TLD}3`;
const F = `${TLD}4`;
const T = `${TLD}5`;
const TN = `${TLD}6`;
const Z = `${TLD}7`;
const ZF = `${TLD}8`;

const IN_PROJECT = 975_311;
const OUT_PROJECT = 975_312;
const USER_ID = 975_301;

const ROOT = { userId: -1, isGlobalAdmin: true, isDeveloper: true } as Principal;

const projectLink = (from: string, project: number) => [
	{ id: 1, type: 'dd151', section_tipo: 'dd153', section_id: project, from_component_tipo: from },
];
const frame = (marker: number) => [
	{
		id: 1,
		type: 'dd490',
		id_key: 1,
		section_tipo: T,
		section_id: marker,
		from_component_tipo: F,
		main_component_tipo: P,
	},
];

const SECTION_NODE = { model: 'section', parent: 'test1', relations: [{ tipo: 'test24' }] };
const FILTER_NODE = (tipo: string, parent: string) => ({
	tipo,
	parent,
	model: 'component_filter',
	relations: [{ tipo: 'dd153' }],
});

const SITUATION = situation({
	name: 'frame sibling scope',
	tld: TLD,
	nodes: [
		{ tipo: S, ...SECTION_NODE },
		FILTER_NODE(SF, S),
		{
			tipo: P,
			parent: S,
			model: 'component_portal',
			properties: {
				has_dataframe: true,
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ value: [T], source: 'section' }] },
							show: { ddo_map: [{ tipo: TN, parent: 'self', section_tipo: T }] },
						},
					],
				},
			},
		},
		{ tipo: F, parent: P, model: 'component_dataframe' },
		{ tipo: T, ...SECTION_NODE },
		{ tipo: TN, parent: T, model: 'component_input_text' },
		{ tipo: Z, ...SECTION_NODE },
		FILTER_NODE(ZF, Z),
	],
	records: [
		...[1, 2].map((id) => ({
			section_tipo: S,
			section_id: id,
			columns: {
				relation: {
					[SF]: projectLink(SF, IN_PROJECT),
					[P]: [{ id: 1, type: 'dd151', section_tipo: T, section_id: 1, from_component_tipo: P }],
				},
			},
		})),
		...[1, 2, 3].map((id) => ({
			section_tipo: T,
			section_id: id,
			columns: { string: { [TN]: [{ id: 1, lang: 'lg-nolan', value: `target ${id}` }] } },
		})),
		{
			section_tipo: Z,
			section_id: 1,
			columns: { relation: { [ZF]: projectLink(ZF, OUT_PROJECT), [F]: frame(2) } },
		},
		{
			section_tipo: Z,
			section_id: 2,
			columns: { relation: { [ZF]: projectLink(ZF, IN_PROJECT), [F]: frame(3) } },
		},
	],
});

const IDENTITIES = profileIdentities('zzfbs', {
	persona: {
		userId: USER_ID,
		project: IN_PROJECT,
		grants: [
			['test1', 'test1', 1],
			[S, S, 1],
			[S, P, 1],
			[S, F, 1],
			[T, T, 1],
			[T, TN, 1],
			[Z, Z, 1],
			[Z, F, 1],
		],
	},
});

let persona: Principal;

beforeAll(async () => {
	await ensureSituation(SITUATION);
	({ persona } = await IDENTITIES.install());
}, 60000);

afterAll(async () => {
	await IDENTITIES.sweep();
	expect(await dropSituation(SITUATION)).toBe(0);
}, 60000);

type Item = { tipo: string; section_tipo: string; section_id: unknown; entries?: unknown[] };

/** The frame items a list read of S/<id> emits with F declared at the sibling Z. */
async function frameItems(principal: Principal, sectionId: number): Promise<Item[]> {
	const rqo = {
		action: 'read',
		source: {
			typo: 'source',
			action: 'search',
			model: 'section',
			tipo: S,
			section_tipo: S,
			mode: 'list',
		},
		sqo: { section_tipo: [S], filter_by_locators: [{ section_tipo: S, section_id: sectionId }] },
		show: {
			ddo_map: [
				{ tipo: P, parent: 'self', section_tipo: S },
				{ tipo: F, parent: P, section_tipo: Z, model: 'component_dataframe' },
			],
		},
	};
	const result = await runWithRequestContext(
		{
			requestId: 'zzfbs',
			clientIp: '127.0.0.1',
			principal,
			recordScope: newRecordScopeLedger(),
		} as never,
		() => routeSectionRead(rqo as never, principal),
	);
	const body = result.body as { ok?: boolean; data?: { data?: Item[] }; error?: unknown };
	expect(body.error).toBeUndefined();
	return (body.data?.data ?? []).filter((item) => item.tipo === F);
}

const entryTargets = (items: Item[]) =>
	items
		.flatMap((item) => (item.entries ?? []) as { section_id: unknown }[])
		.map((e) => e.section_id);

test('control: root reads S/1 and gets the frame stored on the sibling Z/1', async () => {
	expect(entryTargets(await frameItems(ROOT, 1))).toEqual([2]);
});

test('control: the persona reads S/2 and gets the frame of the IN-project sibling Z/2', async () => {
	expect(entryTargets(await frameItems(persona, 2))).toEqual([3]);
});

test('the persona reads S/1: the OUT-of-project sibling Z/1 serves no frame entry (RCZ-026)', async () => {
	const items = await frameItems(persona, 1);
	expect(items.length).toBeGreaterThan(0);
	expect(entryTargets(items)).toEqual([]);
});
