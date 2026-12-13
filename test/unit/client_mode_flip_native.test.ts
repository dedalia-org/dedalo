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
								],
							},
						},
					],
				},
			},
		},
	],
	records: [1, 2].map((id) => ({
		section_tipo: S,
		section_id: id,
		columns: { relation: { [CL]: [langLocator(CL)], [CE]: [langLocator(CE)] } },
	})),
});

const ROOT = { userId: -1, username: 'root', isAdmin: true, isGlobalAdmin: true } as unknown as Principal;

beforeAll(async () => {
	await ensureSituation(SITUATION);
}, 60000);

afterAll(async () => {
	expect(await dropSituation(SITUATION)).toBe(0);
}, 60000);

type Item = { tipo?: string; mode?: string; datalist?: unknown[] };

/** A section read of S in `mode` with the client's show map; the column items of `tipo`. */
async function columnItems(mode: string, ddoMode: string, tipo: string): Promise<Item[]> {
	const rqo = {
		action: 'read',
		source: { typo: 'source', action: 'search', model: 'section', tipo: S, section_tipo: S, mode },
		sqo: { section_tipo: [S], limit: 10, offset: 0 },
		show: { ddo_map: [{ tipo, parent: S, section_tipo: S, mode: ddoMode }] },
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
