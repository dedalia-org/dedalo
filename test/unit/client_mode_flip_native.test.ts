/**
 * RCY-032 — a client may not INVENT a column's mode (the D1 rule: `mode` is not
 * a presentation key; from_rqo.ts withDeclaredModes).
 *
 * A ddo's mode decides what each of its items carries: in any mode but 'list'
 * a select-family column ships its WHOLE option datalist. A section LIST read
 * whose show map flipped a column to 'edit' made every row carry every option
 * (rows × options), while the emission budget counted items only.
 *
 * Built here (zzcmf, torn down after): section S with two select_lang columns
 * (their option list: the installation's project languages) — CL (the section_list
 * declares nothing: the client's 'edit' is invented) and CE (the section_list
 * declares it `mode: 'edit'`: a curator's choice, honoured) — and two records.
 *
 *   - flip:     list read, show [CL mode 'edit'] → CL items in 'list', no datalist
 *   - declared: list read, show [CE mode 'edit'] → CE keeps 'edit' (datalist ships)
 *   - control:  the edit read of CL ships its datalist (the cost is real)
 *
 * EVERY LEVEL (owner ruling 2026-12-13): a portal P in S points at T (zzcmf5),
 * whose columns TL / TE are select_lang too; P's own config declares TE
 * `mode: 'edit'`, TL nothing. A list read whose client map nests [P → TL
 * 'edit'] gets TL in 'list' (judged against P), [P → TE 'edit'] keeps it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { routeSectionRead } from '../../src/core/section/read_facade.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { newRecordScopeLedger } from '../../src/core/security/scope_ledger.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';

const TLD = 'zzcmf';
const S = `${TLD}1`;
const CL = `${TLD}2`;
const CE = `${TLD}3`;
const LIST = `${TLD}4`;
const T = `${TLD}5`;
const TL = `${TLD}6`;
const TE = `${TLD}7`;
const P = `${TLD}8`;
const TX = `${TLD}9`; // declared 'edit' under P by S's OWN section_list (an ancestor's deep map)

const LANG_SPA = 17344; // lg1 'spa' (vendored lg thesaurus)
const langLocator = (from: string) => ({
	id: 1,
	type: 'dd151',
	section_tipo: 'lg1',
	section_id: LANG_SPA,
	from_component_tipo: from,
});

const SITUATION = situation({
	name: 'a client may not invent a column mode',
	tld: TLD,
	nodes: [
		{ tipo: S, model: 'section', parent: 'dd14', relations: [{ tipo: 'test24' }] },
		{ tipo: CL, parent: S, model: 'component_select_lang', order_number: 1 },
		{ tipo: CE, parent: S, model: 'component_select_lang', order_number: 2 },
		{
			tipo: LIST,
			parent: S,
			model: 'section_list',
			order_number: 3,
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ source: 'section', value: [S] }] },
							show: {
								ddo_map: [
									{ tipo: CL, parent: 'self', section_tipo: 'self' },
									{ tipo: CE, parent: 'self', section_tipo: 'self', mode: 'edit' },
									{ tipo: P, parent: 'self', section_tipo: 'self' },
									{ tipo: TX, parent: P, section_tipo: T, mode: 'edit' },
								],
							},
						},
					],
				},
			},
		},
		{ tipo: T, model: 'section', parent: 'dd14', relations: [{ tipo: 'test24' }] },
		{ tipo: TL, parent: T, model: 'component_select_lang', order_number: 1 },
		{ tipo: TE, parent: T, model: 'component_select_lang', order_number: 2 },
		{ tipo: TX, parent: T, model: 'component_select_lang', order_number: 3 },
		{
			tipo: P,
			parent: S,
			model: 'component_portal',
			order_number: 4,
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ source: 'section', value: [T] }] },
							show: {
								ddo_map: [
									{ tipo: TL, parent: 'self', section_tipo: 'self' },
									{ tipo: TE, parent: 'self', section_tipo: 'self', mode: 'edit' },
								],
							},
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
					[CL]: [langLocator(CL)],
					[CE]: [langLocator(CE)],
					[P]: [{ id: 1, type: 'dd151', section_tipo: T, section_id: 1, from_component_tipo: P }],
				},
			},
		})),
		{
			section_tipo: T,
			section_id: 1,
			columns: {
				relation: { [TL]: [langLocator(TL)], [TE]: [langLocator(TE)], [TX]: [langLocator(TX)] },
			},
		},
	],
});

const ROOT = {
	userId: -1,
	username: 'root',
	isAdmin: true,
	isGlobalAdmin: true,
} as unknown as Principal;

beforeAll(async () => {
	await ensureSituation(SITUATION);
}, 60000);

afterAll(async () => {
	expect(await dropSituation(SITUATION)).toBe(0);
}, 60000);

type Item = { tipo?: string; mode?: string; datalist?: unknown[] };

/** A section read of S in `mode` with the client's show map; the column items of `tipo`. */
async function columnItems(mode: string, ddoMode: string, tipo: string): Promise<Item[]> {
	return readItems(mode, [{ tipo, parent: S, section_tipo: S, mode: ddoMode }], tipo);
}

/** A read of S (`mode`, default list) whose client map nests [P (`mode`) → `tipo` in `ddoMode`]. */
async function nestedItems(ddoMode: string, tipo: string, mode = 'list'): Promise<Item[]> {
	const map = [
		{ tipo: P, parent: S, section_tipo: S, mode },
		{ tipo, parent: P, section_tipo: T, mode: ddoMode },
	];
	return readItems(mode, map, tipo);
}

async function readItems(
	mode: string,
	ddoMap: object[],
	tipo: string,
	sourceModel = 'section',
	limit: unknown = 10,
): Promise<Item[]> {
	const rqo = {
		action: 'read',
		source: {
			typo: 'source',
			action: 'search',
			model: sourceModel,
			tipo: S,
			section_tipo: S,
			mode,
		},
		sqo: { section_tipo: [S], limit, offset: 0 },
		show: { ddo_map: ddoMap },
	};
	const result = await runWithRequestContext(
		{
			requestId: 'zzcmf',
			clientIp: '127.0.0.1',
			principal: ROOT,
			recordScope: newRecordScopeLedger(),
		} as never,
		() => routeSectionRead(rqo as never, ROOT),
	);
	const data = ((result.body as { data?: { data?: Item[] } }).data?.data ?? []) as Item[];
	return data.filter((item) => item.tipo === tipo);
}

const datalistSize = (items: Item[]) =>
	items.reduce((sum, item) => sum + (Array.isArray(item.datalist) ? item.datalist.length : 0), 0);

describe('a section column keeps a mode only the element or its own config gives (RCY-032)', () => {
	test('control: the EDIT read ships the option datalist (the cost is real)', async () => {
		const items = await columnItems('edit', 'edit', CL);
		expect(items.length).toBeGreaterThan(0);
		expect(datalistSize(items)).toBeGreaterThan(5);
	});

	test("flip: a LIST read whose client map sets 'edit' on an undeclared column emits list cells", async () => {
		const items = await columnItems('list', 'edit', CL);
		expect(items.length).toBe(2);
		expect(items.map((item) => item.mode)).toEqual(['list', 'list']);
		expect(datalistSize(items)).toBe(0);
	});

	test("declared: a column the section_list declares 'edit' keeps it", async () => {
		const items = await columnItems('list', 'edit', CE);
		expect(items.length).toBe(2);
		expect(items.map((item) => item.mode)).toEqual(['edit', 'edit']);
	});

	test("an invented mode name is the element's", async () => {
		const items = await columnItems('list', 'zz_any_mode', CL);
		expect(items.map((item) => item.mode)).toEqual(['list', 'list']);
		expect(datalistSize(items)).toBe(0);
	});
});

describe('…and so does a portal child, judged against its parent (RCY-032, every level)', () => {
	test("nested flip: [P → TL 'edit'] (P declares nothing for TL) emits list cells", async () => {
		const items = await nestedItems('edit', TL);
		expect(items.length).toBeGreaterThan(0);
		expect(new Set(items.map((item) => item.mode))).toEqual(new Set(['list']));
		expect(datalistSize(items)).toBe(0);
	});

	test("nested declared: [P → TE 'edit'] (P's config declares it) keeps 'edit'", async () => {
		const items = await nestedItems('edit', TE);
		expect(items.length).toBeGreaterThan(0);
		expect(new Set(items.map((item) => item.mode))).toEqual(new Set(['edit']));
		expect(datalistSize(items)).toBeGreaterThan(5);
	});
});

describe('…never by echoing a client-chosen mode (RCY-032 review fold)', () => {
	test("a 'list_thesaurus' element read: its columns in 'list_thesaurus' or 'edit' are list cells", async () => {
		// the element's mode is source.mode — client input: matching it admitted
		// any mode a multi-row read chose (datalists per row)
		for (const ddoMode of ['list_thesaurus', 'edit']) {
			const items = await columnItems('list_thesaurus', ddoMode, CL);
			expect(items.length).toBe(2);
			expect(items.map((item) => item.mode)).toEqual(['list', 'list']);
			expect(datalistSize(items)).toBe(0);
		}
	});

	test("an EDIT parent: [P 'edit' → TL 'edit'] (undeclared) is list — a portal's children default to list", async () => {
		const items = await nestedItems('edit', TL, 'edit');
		expect(items.length).toBeGreaterThan(0);
		expect(new Set(items.map((item) => item.mode))).toEqual(new Set(['list']));
		expect(datalistSize(items)).toBe(0);
	});

	test("an EDIT parent: an invented mode under it is list, never the parent's 'edit'", async () => {
		const items = await nestedItems('zz_any_mode', TL, 'edit');
		expect(items.length).toBeGreaterThan(0);
		expect(new Set(items.map((item) => item.mode))).toEqual(new Set(['list']));
	});

	test("an EDIT parent: [P 'edit' → TE 'edit'] (P declares it) keeps 'edit'; the edit column P stays 'edit'", async () => {
		const items = await nestedItems('edit', TE, 'edit');
		expect(new Set(items.map((item) => item.mode))).toEqual(new Set(['edit']));
		expect(datalistSize(items)).toBeGreaterThan(5);
		const portal = await readItems(
			'edit',
			[
				{ tipo: P, parent: S, section_tipo: S, mode: 'edit' },
				{ tipo: TE, parent: P, section_tipo: T, mode: 'edit' },
			],
			P,
		);
		expect(new Set(portal.map((item) => item.mode))).toEqual(new Set(['edit']));
	});
});

describe('…declared by ANY config of the chain (RCY-032 review fold)', () => {
	test("[P → TX 'edit']: P declares nothing, S's own section_list declares TX 'edit' under P → kept", async () => {
		const items = await nestedItems('edit', TX);
		expect(items.length).toBeGreaterThan(0);
		expect(new Set(items.map((item) => item.mode))).toEqual(new Set(['edit']));
	});
});

describe('…and the one-row edit clamp reads the ONTOLOGY model (RCY-032 review fold)', () => {
	test("a section EDIT read naming source.model 'component_portal' is still one row", async () => {
		// before: the clamp asked source.model (client input) — a lie kept a
		// 10-row EDIT read, every 'edit' column's datalist per row
		const items = await readItems(
			'edit',
			[{ tipo: CL, parent: S, section_tipo: S, mode: 'edit' }],
			CL,
			'component_portal',
		);
		expect(items.length).toBe(1);
		const control = await readItems(
			'edit',
			[{ tipo: CL, parent: S, section_tipo: S, mode: 'edit' }],
			CL,
		);
		expect(control.length).toBe(1);
	});

	// RCZ-069: the clamp judged the RAW client value — 0, a negative and a
	// non-numeric limit fail `> 1`, while sanitizeClientSqo maps them to the
	// 1000-row ceiling: a multi-row EDIT read, every edit column's datalist per row.
	for (const limit of [0, -1, 'x', '0']) {
		test(`a section EDIT read with limit ${JSON.stringify(limit)} is one row (RCZ-069)`, async () => {
			const items = await readItems(
				'edit',
				[{ tipo: CL, parent: S, section_tipo: S, mode: 'edit' }],
				CL,
				'section',
				limit,
			);
			expect(items.length).toBe(1);
		});
	}
});
