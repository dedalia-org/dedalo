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
 *
 * THE FRAME'S MAIN DECIDES (SEC7-095, RDA-133/135/226 — relations/dataframe.ts):
 * M is a second main of slot F on S; `noMain` holds the slot but not M. The slot as a
 * column of a section read and of the history list, and its direct get_data, serve P's
 * frames and not M's. PA/FA is a sibling-ANCHORED pair (frames on Z, main on S): its
 * paired and whole direct reads serve whoever holds PA on S and refuse who does not.
 * A frame's LEVEL is its own (owner decision 2026-12-26): `noMain` reads P and writes F, so F is
 * served at 2 under P; under a read-only portal of ANOTHER record (HOST_P) it is capped like P.
 * Mutants (each red): NodePermissionLevels judging the frame by its main → both level legs;
 * skipping the main's own caller too → the HOST_P leg; slotAsColumn returning the record → both column legs;
 * sectionOfFrameMain always the frame section → the anchored legs.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readRaw } from '../../src/core/api/handlers/read_raw.ts';
import { deletePortalLocator } from '../../src/core/relations/save.ts';
import { resolveCellValue } from '../../src/core/resolve/relation_list.ts';
import { routeSectionRead } from '../../src/core/section/read_facade.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { newRecordScopeLedger } from '../../src/core/security/scope_ledger.ts';
import { sourceComponentLevel } from '../../src/core/security/write_door.ts';
import { __test as writerChain } from '../../src/core/security/writer_chain_scope.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { type Grant, profileIdentities } from '../helpers/profile_identities.ts';

const TLD = 'zzfbs';
const S = `${TLD}1`;
const SF = `${TLD}2`;
const P = `${TLD}3`;
const F = `${TLD}4`;
const T = `${TLD}5`;
const TN = `${TLD}6`;
const Z = `${TLD}7`;
const ZF = `${TLD}8`;
const M = `${TLD}9`;
const PA = `${TLD}10`;
const FA = `${TLD}11`;
const HOST = `${TLD}12`;
const HOST_P = `${TLD}13`;
const PB = `${TLD}14`;
const FB = `${TLD}15`;
const L = `${TLD}16`;
const LF = `${TLD}17`;

const IN_PROJECT = 975_311;
const OUT_PROJECT = 975_312;
const USER_ID = 975_301;
const NO_MAIN_ID = 975_302;
const NO_FRAME_ID = 975_303;

const ROOT = { userId: -1, isGlobalAdmin: true, isDeveloper: true } as Principal;

const projectLink = (from: string, project: number) => [
	{ id: 1, type: 'dd151', section_tipo: 'dd153', section_id: project, from_component_tipo: from },
];
const frame = (marker: number, main = P, slot = F) => [
	{
		id: 1,
		type: 'dd490',
		id_key: 1,
		section_tipo: T,
		section_id: marker,
		from_component_tipo: slot,
		main_component_tipo: main,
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
		{ tipo: M, parent: S, model: 'component_input_text', properties: { has_dataframe: true } },
		{
			tipo: PA,
			parent: S,
			model: 'component_portal',
			properties: {
				has_dataframe: true,
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ value: [T], source: 'section' }] },
							show: {
								ddo_map: [
									{ tipo: TN, parent: 'self', section_tipo: T },
									{ tipo: FA, parent: 'self', section_tipo: Z },
								],
							},
						},
					],
				},
			},
		},
		{ tipo: FA, parent: PA, model: 'component_dataframe' },
		{
			tipo: PB,
			parent: S,
			model: 'component_portal',
			properties: {
				has_dataframe: true,
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ value: [T], source: 'section' }] },
							show: {
								ddo_map: [
									{ tipo: TN, parent: 'self', section_tipo: T },
									{ tipo: FB, parent: 'self', section_tipo: 'self' },
								],
							},
						},
					],
				},
			},
		},
		{
			tipo: FB,
			parent: PB,
			model: 'component_dataframe',
			properties: {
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
		{ tipo: L, parent: S, model: 'component_input_text', properties: { has_dataframe: true } },
		{ tipo: LF, parent: L, model: 'component_dataframe' },
		{ tipo: T, ...SECTION_NODE },
		{ tipo: TN, parent: T, model: 'component_input_text' },
		{ tipo: Z, ...SECTION_NODE },
		FILTER_NODE(ZF, Z),
		{ tipo: HOST, ...SECTION_NODE },
		{
			tipo: HOST_P,
			parent: HOST,
			model: 'component_portal',
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ value: [S], source: 'section' }] },
							show: { ddo_map: [{ tipo: P, parent: 'self', section_tipo: S }] },
						},
					],
				},
			},
		},
	],
	records: [
		...[1, 2].map((id) => ({
			section_tipo: S,
			section_id: id,
			columns: {
				relation: {
					[SF]: projectLink(SF, IN_PROJECT),
					[P]: [{ id: 1, type: 'dd151', section_tipo: T, section_id: 1, from_component_tipo: P }],
					[F]: [...frame(1), ...frame(2, M)],
				},
			},
		})),
		...[1, 2, 3].map((id) => ({
			section_tipo: T,
			section_id: id,
			columns: { string: { [TN]: [{ id: 1, lang: 'lg-nolan', value: `target ${id}` }] } },
		})),
		{
			section_tipo: S,
			section_id: 3,
			columns: {
				relation: {
					[SF]: projectLink(SF, IN_PROJECT),
					[PB]: [{ id: 1, type: 'dd151', section_tipo: T, section_id: 1, from_component_tipo: PB }],
					[FB]: frame(3, PB, FB),
					[LF]: frame(3, L, LF),
				},
				string: { [L]: [{ id: 1, lang: 'lg-nolan', value: 'literal' }] },
			},
		},
		{
			section_tipo: HOST,
			section_id: 1,
			columns: {
				relation: {
					[HOST_P]: [
						{ id: 1, type: 'dd151', section_tipo: S, section_id: 2, from_component_tipo: HOST_P },
					],
				},
			},
		},
		{
			section_tipo: Z,
			section_id: 1,
			columns: { relation: { [ZF]: projectLink(ZF, OUT_PROJECT), [F]: frame(2) } },
		},
		{
			section_tipo: Z,
			section_id: 2,
			columns: {
				relation: { [ZF]: projectLink(ZF, IN_PROJECT), [F]: frame(3), [FA]: frame(1, PA, FA) },
			},
		},
	],
});

const SHARED_GRANTS: Grant[] = [
	['test1', 'test1', 1],
	[S, S, 1],
	[S, P, 1],
	[S, F, 1],
	[T, T, 1],
	[T, TN, 1],
	[Z, Z, 1],
	[Z, F, 1],
	[Z, FA, 1],
	[HOST, HOST, 1],
	[HOST, HOST_P, 1],
];
const IDENTITIES = profileIdentities('zzfbs', {
	persona: {
		userId: USER_ID,
		project: IN_PROJECT,
		grants: [
			...SHARED_GRANTS,
			[S, M, 1],
			[S, PA, 1],
			[S, PB, 1],
			[S, FB, 1],
			[S, L, 1],
			[S, LF, 1],
		],
	},
	// reads the mains PB and L, holds nothing on their slots FB and LF
	noFrame: {
		userId: NO_FRAME_ID,
		project: IN_PROJECT,
		grants: [...SHARED_GRANTS, [S, PB, 1], [S, L, 1]],
	},
	noMain: {
		userId: NO_MAIN_ID,
		project: IN_PROJECT,
		// writes S and its slot, reads P, holds nothing on M (RDA-646)
		grants: SHARED_GRANTS.map(([section, tipo, level]) =>
			section === S && tipo !== P ? [section, tipo, 2] : [section, tipo, level],
		),
	},
});

let persona: Principal;
let noMain: Principal;
let noFrame: Principal;

beforeAll(async () => {
	await ensureSituation(SITUATION);
	({ persona, noMain, noFrame } = await IDENTITIES.install());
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

/** One facade read as `principal`, its body. */
async function facadeRead(principal: Principal, rqo: Record<string, unknown>) {
	const result = await runWithRequestContext(
		{
			requestId: 'zzfbs',
			clientIp: '127.0.0.1',
			principal,
			recordScope: newRecordScopeLedger(),
		} as never,
		() => routeSectionRead(rqo as never, principal),
	);
	return result.body as {
		data?: { data?: Item[]; context?: unknown[] };
		error?: { code?: string };
	};
}

/** The mains whose frames an answer carries. */
const framedMains = (items: Item[], slot: string) =>
	items
		.filter((item) => item.tipo === slot)
		.flatMap((item) => (item.entries ?? []) as { main_component_tipo: unknown }[])
		.map((entry) => entry.main_component_tipo)
		.sort();

describe('a frame is served to its main’s reader (SEC7-095)', () => {
	const slotColumn = (principal: Principal) =>
		facadeRead(principal, {
			action: 'read',
			source: { action: 'search', model: 'section', tipo: S, section_tipo: S, mode: 'list' },
			sqo: { section_tipo: [S], filter_by_locators: [{ section_tipo: S, section_id: 2 }] },
			show: { ddo_map: [{ tipo: F, parent: 'self', section_tipo: S, limit: 10 }] },
		}).then((body) => framedMains(body.data?.data ?? [], F));

	test('the slot as a section column (RDA-135)', async () => {
		expect(await slotColumn(ROOT)).toEqual([P, M]);
		expect(await slotColumn(persona)).toEqual([P, M]);
		expect(await slotColumn(noMain)).toEqual([P]);
	});

	const directRead = (principal: Principal, tipo: string, section: string, main?: string) =>
		facadeRead(principal, {
			action: 'read',
			source: {
				action: 'get_data',
				model: 'component_dataframe',
				tipo,
				section_tipo: section,
				section_id: 2,
				mode: 'edit',
				...(main === undefined
					? {}
					: { caller_dataframe: { main_component_tipo: main, id_key: 1 } }),
			},
		}).then(
			(body) => body.error?.code ?? framedMains(body.data?.data ?? [], tipo),
			(error: { code?: string }) => error.code,
		);

	test('the slot read directly, whole: own section and sibling-anchored (RDA-133)', async () => {
		expect(await directRead(persona, F, S)).toEqual([P, M]);
		expect(await directRead(noMain, F, S)).toEqual([P]);
		expect(await directRead(persona, FA, Z)).toEqual([PA]);
		expect(await directRead(noMain, FA, Z)).toEqual([]);
	});

	test('the stored bag from the raw doors: component, section and target_section reads (RDA-183)', async () => {
		type Bag = { main_component_tipo?: string }[];
		const raw = (principal: Principal, type: 'component' | 'section' | 'target_section') =>
			runWithRequestContext(
				{
					requestId: 'zzfbs',
					clientIp: '127.0.0.1',
					principal,
					recordScope: newRecordScopeLedger(),
				} as never,
				() =>
					readRaw(
						{
							type,
							sectionTipo: S,
							tipo: type === 'component' ? F : type === 'section' ? S : T,
							sqo: { section_tipo: [S], filter_by_locators: [{ section_tipo: S, section_id: 2 }] },
						} as never,
						principal,
					),
			);
		const mains = (bag: unknown) =>
			((bag ?? []) as Bag).map((frame) => frame.main_component_tipo).filter(Boolean);
		for (const [principal, expected] of [
			[ROOT, [P, M]],
			[persona, [P, M]],
			[noMain, [P]],
		] as const) {
			const component = await raw(principal, 'component');
			expect(mains(component.result[0])).toEqual([...expected]);
			const section = await raw(principal, 'section');
			const row = section.result[0] as { relation: Record<string, unknown> };
			expect(mains(row.relation[F])).toEqual([...expected]);
			expect(mains((await raw(principal, 'target_section')).result)).toEqual([...expected]);
		}
	});

	const paired = (principal: Principal, main: string, slot: string, section: string) =>
		sourceComponentLevel(
			principal,
			{
				section_tipo: section,
				tipo: slot,
				section_id: 2,
				caller_dataframe: { main_component_tipo: main, id_key: 1 },
			},
			'test',
		);

	test('the paired read’s gate judges the main where it lives (RDA-133)', async () => {
		expect(await paired(persona, PA, FA, Z)).toBe(1);
		expect(await paired(noMain, PA, FA, Z)).toBe(0);
		expect(await paired(persona, M, F, S)).toBe(1);
		expect(await paired(noMain, M, F, S)).toBe(0);
		// a main that neither lives on the section nor anchors the slot there
		expect(await paired(persona, PA, F, Z)).toBe(0);
		expect(await directRead(persona, FA, Z, PA)).toEqual([PA]);
	});

	/** One slot save as `principal`: its code, or 'saved'. */
	const saveSlot = (principal: Principal, changedData: unknown[], main?: string) =>
		saveComponentData({
			componentTipo: F,
			sectionTipo: S,
			sectionId: 2,
			lang: 'lg-nolan',
			changedData,
			userId: principal.userId,
			principal,
			...(main === undefined
				? {}
				: { callerDataframe: { main_component_tipo: main, id_key: 1 } as never }),
		} as never).then(
			(result) => (result.ok ? 'saved' : result.message),
			(error: { code?: string }) => error.code,
		);

	test('the WRITE half: frames of a main the actor may not read are not replaced, dropped or echoed (RDA-646)', async () => {
		const setData = (value: unknown[]) => [{ action: 'set_data', value }];
		const [pFrame] = frame(1);
		const [mFrame] = frame(2, M);
		const insertM = [{ action: 'insert', id: null, value: { ...mFrame, id: undefined } }];
		// paired with the withheld main: a replace, a remove, and a duplicate insert (no change, but an echo)
		expect(await saveSlot(noMain, setData([]), M)).toBe('perm.denied');
		expect(await saveSlot(noMain, [{ action: 'remove', id: 1, value: null }], M)).toBe(
			'perm.denied',
		);
		expect(await saveSlot(noMain, insertM, M)).toBe('perm.denied');
		// the whole slot written back as the read served it: M's frame would be dropped
		expect(await saveSlot(noMain, setData([pFrame]))).toBe('perm.denied');
		// the unlink door, addressed at the slot
		const unlinked = await deletePortalLocator(
			noMain,
			{ tipo: F, section_tipo: S, section_id: 2 },
			{ locator: mFrame },
		).catch((error) => error.code);
		expect(unlinked).toBe('perm.denied');
		expect(await directRead(ROOT, F, S)).toEqual([P, M]);
		// controls: their own main's frames, and a reader of both mains
		expect(await saveSlot(noMain, setData([pFrame]), P)).toBe('saved');
		expect(await saveSlot(noMain, setData([pFrame, mFrame]))).toBe('saved');
		expect(await saveSlot(persona, setData([mFrame]), M)).toBe('saved');
		expect(await directRead(ROOT, F, S)).toEqual([P, M]);
	});
});

describe('a frame has its own permissions, whatever its main allows (owner decision 2026-12-26)', () => {
	const levels = async (principal: Principal, rqo: Record<string, unknown>) => {
		const body = await facadeRead(principal, { action: 'read', ...rqo });
		const context = (body.data?.context ?? []) as { tipo: string; permissions: number }[];
		const of = (tipo: string) =>
			context.filter((entry) => entry.tipo === tipo).map((entry) => entry.permissions);
		return { main: of(P), frame: of(F) };
	};
	const sectionList = (section: string, id: number, ddo_map: unknown[]) => ({
		source: {
			action: 'search',
			model: 'section',
			tipo: section,
			section_tipo: section,
			mode: 'list',
		},
		sqo: {
			section_tipo: [section],
			filter_by_locators: [{ section_tipo: section, section_id: id }],
		},
		show: { ddo_map },
	});
	const frameOfP = { tipo: F, parent: P, section_tipo: S, model: 'component_dataframe' };
	const underMain = sectionList(S, 2, [{ tipo: P, parent: 'self', section_tipo: S }, frameOfP]);

	test('the section read: main 1 and frame 2 stay 1 and 2; frame 1 stays 1', async () => {
		expect(await levels(noMain, underMain)).toEqual({ main: [1], frame: [2] });
		expect(await levels(persona, underMain)).toEqual({ main: [1], frame: [1] });
	});

	test('the main read alone (get_data): the same levels', async () => {
		const mainRead = {
			source: {
				action: 'get_data',
				model: 'component_portal',
				tipo: P,
				section_tipo: S,
				section_id: 2,
				mode: 'edit',
			},
			show: { ddo_map: [{ ...frameOfP, parent: 'self' }] },
		};
		expect(await levels(noMain, mainRead)).toEqual({ main: [1], frame: [2] });
		expect(await levels(persona, mainRead)).toEqual({ main: [1], frame: [1] });
	});

	test('the picker chain: a frame writer under a read-only main writes; under HOST_P it does not', async () => {
		const own = [
			{ tipo: P, section_tipo: S },
			{ tipo: F, section_tipo: S },
		];
		expect(await writerChain.chainedLevel(noMain, own)).toBe(2);
		expect(await writerChain.chainedLevel(persona, own)).toBe(1);
		expect(
			await writerChain.chainedLevel(noMain, [{ tipo: HOST_P, section_tipo: HOST }, ...own]),
		).toBe(1);
	});

	const served = async (principal: Principal, rqo: Record<string, unknown>, frameTipo: string) => {
		const body = await facadeRead(principal, { action: 'read', ...rqo });
		expect(body.error).toBeUndefined();
		return {
			data: (body.data?.data ?? []).some((item) => item.tipo === frameTipo),
			// the frame's own entry AND the line in its main's config (a column with no cells);
			// `properties` is the raw ontology definition, the same for everyone
			context: JSON.stringify(body.data?.context ?? [], (key, value) =>
				key === 'properties' ? undefined : value,
			).includes(`"${frameTipo}"`),
		};
	};
	const readOf = (tipo: string, model: string, mode: string) => ({
		source: { action: 'get_data', model, tipo, section_tipo: S, section_id: 3, mode },
	});

	for (const [label, main, model, frameTipo] of [
		['a portal', PB, 'component_portal', FB],
		['a text', L, 'component_input_text', LF],
	] as const) {
		test(`no access to the frame of ${label}: neither the frame nor its column is served`, async () => {
			const shown = { data: true, context: true };
			const hidden = { data: false, context: false };
			const reads = [
				readOf(main, model, 'edit'),
				readOf(main, model, 'list'),
				sectionList(S, 3, [{ tipo: main, parent: 'self', section_tipo: S }]),
			];
			for (const read of reads) {
				expect(await served(persona, read, frameTipo)).toEqual(shown);
				expect(await served(noFrame, read, frameTipo)).toEqual(hidden);
			}
			// named by the client under its main: still hidden
			const named = sectionList(S, 3, [
				{ tipo: main, parent: 'self', section_tipo: S },
				{ tipo: frameTipo, parent: main, section_tipo: S },
			]);
			expect(await served(noFrame, named, frameTipo)).toEqual(hidden);
		});
	}

	test('no access to the frame: its text leaves the flat value of the main', async () => {
		const flat = (principal: Principal) =>
			runWithRequestContext(
				{
					requestId: 'zzfbs',
					clientIp: '127.0.0.1',
					principal,
					recordScope: newRecordScopeLedger(),
				} as never,
				() => resolveCellValue(S, 3, PB, 'lg-nolan', []),
			);
		expect(await flat(persona)).toContain('target 3');
		expect(await flat(noFrame)).toBe('target 1');
	});

	test('under a read-only portal of another record the frame is read-only', async () => {
		const nested = sectionList(HOST, 1, [
			{ tipo: HOST_P, parent: 'self', section_tipo: HOST },
			{ tipo: P, parent: HOST_P, section_tipo: S },
			frameOfP,
		]);
		expect(await levels(noMain, nested)).toEqual({ main: [1], frame: [1] });
	});
});

test('a GLOBAL ADMIN whose profile holds no main is judged like anyone (RDA-655)', async () => {
	const admin = { ...noMain, isGlobalAdmin: true } as Principal;
	const whole = await facadeRead(admin, {
		action: 'read',
		source: {
			action: 'get_data',
			model: 'component_dataframe',
			tipo: F,
			section_tipo: S,
			section_id: 2,
			mode: 'edit',
		},
	});
	expect(framedMains(whole.data?.data ?? [], F)).toEqual([P]);
	const column = await facadeRead(admin, {
		action: 'read',
		source: { action: 'search', model: 'section', tipo: S, section_tipo: S, mode: 'list' },
		sqo: { section_tipo: [S], filter_by_locators: [{ section_tipo: S, section_id: 2 }] },
		show: { ddo_map: [{ tipo: F, parent: 'self', section_tipo: S, limit: 10 }] },
	});
	expect(framedMains(column.data?.data ?? [], F)).toEqual([P]);
});
