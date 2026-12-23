/**
 * THE GET_DATA RECORD ADDRESS is the record the gate ADMITTED — never the
 * client's `section_id` read past the gate (RC delta re-audit C1: RCY-008 /
 * RCY-028 / RCY-029 / RCY-146, WC-2026-12-13-get-data-record-address).
 *
 * The rule (concepts/rqo.ts sourceAddressesRecord): a TEMPORAL source's id is a
 * sentinel and a resolve_data source builds a search instance — the record gate
 * exempts both, so no consumer may address their id: the emission row
 * (read.ts emissionRowId — component_info widgets / component_inverse compute
 * by row id), the node's owning record (fixed_filter component_data walks it)
 * and the context's per-record options (text_area related_component_lang) —
 * read.ts getDataContextRecord. A section read's column options come from the
 * record the column's item was EMITTED at, never (column section, first row id).
 *
 * The matrix: {temporal literal (calc widget), temporal inverse, temporal
 * text_area context, resolve_data + temporal fixed_filter context, nested
 * column options} × {RESTRICTED at an out-of-project record (no value),
 * OTHER — the record's own project — on the ordinary read (the value:
 * non-vacuity)}.
 *
 * Situation (zzrax, built and torn down here):
 *   S  SF project filter, SN number, SC calc widget (total of SN on the current
 *      record), SL select_lang, SX text_area → SL, SP portal → S, SFF portal
 *      whose fixed_filter walks SP of the OWNING record (search_section_id),
 *      SI component_inverse, SP2 portal → T;
 *   T  TF project filter, TL select_lang, TX text_area → TL.
 *   S/1 (P): SP → S/2, SP2 → T/5.   S/2 (Q): SN 41, SL spa, SP → S/7.
 *   S/7 (Q): SP → S/2.   T/1 (Q): TL eng.   T/5 (P): TL spa, TX text.
 * RESTRICTED is in P, OTHER in Q; both hold every grant above.
 *
 * Mutants (each red here, 2026-12-13):
 *  - read.ts emissionRowId answering the sentinel again → calc + inverse legs;
 *  - getDataContextRecord ignoring sourceAddressesRecord → text_area, fixed_filter
 *    (temporal + resolve_data) legs;
 *  - stampColumnContextOptions back to (column section, first row id) → nested leg;
 *  - the assertEmissionScoped call removed → the invariant probe.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import { isErrorInDomain } from '../../src/core/errors/dedalo_error.ts';
import { resolveElement } from '../../src/core/relations/element_node.ts';
import {
	type ElementNode,
	ElementNodeRegistry,
} from '../../src/core/relations/element_registry.ts';
import * as configBuild from '../../src/core/relations/request_config/build.ts';
import { __test as ownConfigTest } from '../../src/core/relations/request_config/own_config.ts';
import { buildGetDataContext, readSection } from '../../src/core/section/read.ts';
import { routeSectionRead } from '../../src/core/section/read_facade.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { newRecordScopeLedger } from '../../src/core/security/scope_ledger.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { GENERIC_CALCULATION_FILE } from '../../src/tld/registry.ts';
import { type Grant, profileIdentities } from '../helpers/profile_identities.ts';

const TLD = 'zzrax';
const S = `${TLD}1`;
const SF = `${TLD}2`;
const SN = `${TLD}3`;
const SC = `${TLD}4`;
const SL = `${TLD}5`;
const SX = `${TLD}6`;
const SP = `${TLD}7`;
const SFF = `${TLD}8`;
const SI = `${TLD}9`;
const SP2 = `${TLD}10`;
const T = `${TLD}11`;
const TF = `${TLD}12`;
const TL = `${TLD}13`;
const TX = `${TLD}14`;
const SFD = `${TLD}15`;

const PROJECT_P = 946321;
const PROJECT_Q = 946322;
const LANG_SPA = 17344; // lg1: the vendored lg thesaurus (hierarchy41 'spa')
const LANG_ENG = 5101; // lg1 'eng'
const SECRET_NUMBER = 41;
const FAR_ID = 7; // S/7: reached from S/2's SP — the fixed_filter walk's yield

const SECTION_NODE = { model: 'section', parent: 'dd14', relations: [{ tipo: 'test24' }] };
const link = (from: string, section: string, id: number, type = 'dd151') => ({
	id: 1,
	type,
	section_tipo: section,
	section_id: id,
	from_component_tipo: from,
});
const project = (filter: string, id: number) => link(filter, 'dd153', id, 'dd675');
const portal = (
	tipo: string,
	parent: string,
	target: string,
	extraSqo = {},
	extraShow: object[] = [],
) => ({
	tipo,
	parent,
	model: 'component_portal',
	properties: {
		source: {
			request_config: [
				{
					sqo: { section_tipo: [{ source: 'section', value: [target] }], ...extraSqo },
					show: { ddo_map: [{ tipo: SN, parent: 'self', section_tipo: target }, ...extraShow] },
				},
			],
		},
	},
});

const SITUATION = situation({
	name: 'get_data record address is the admitted record',
	tld: TLD,
	nodes: [
		{ tipo: S, ...SECTION_NODE },
		{ tipo: SF, parent: S, model: 'component_filter' },
		{ tipo: SN, parent: S, model: 'component_number' },
		{
			tipo: SC,
			parent: S,
			model: 'component_info',
			properties: {
				widgets: [
					{
						widget_name: 'calculation',
						path: '/calculation',
						ipo: [
							{
								output: [{ id: 'total' }],
								input: {
									section_tipo: 'current',
									section_id: 'current',
									filter: false,
									components: [{ tipo: SN, var_name: 'a' }],
								},
								process: {
									fn: 'summarize',
									file: GENERIC_CALCULATION_FILE,
									engine: 'ts',
									options: { type: 'int' },
								},
							},
						],
					},
				],
			},
		},
		{ tipo: SL, parent: S, model: 'component_select_lang' },
		{ tipo: SX, parent: S, model: 'component_text_area', relations: [{ tipo: SL }] },
		portal(SP, S, S),
		portal(SFF, S, S, {
			fixed_filter: [
				{
					source: 'component_data',
					value: [
						{
							q: SP,
							search_section_id: true,
							path: [{ section_tipo: S, component_tipo: 'section_id' }],
						},
					],
				},
			],
		}),
		// a fixed filter that reads NO record: one node serves every row (RDA-141)
		portal(SFD, S, S, {
			fixed_filter: [
				{
					source: 'fixed_dato',
					value: [{ q: '1', path: [{ section_tipo: S, component_tipo: SN }] }],
				},
			],
		}),
		{ tipo: SI, parent: S, model: 'component_inverse' },
		// SP2 DECLARES TX in 'edit' (a curator's choice): a client may nest it in
		// 'edit' (RCY-032 — an undeclared nested mode is list)
		portal(SP2, S, T, {}, [{ tipo: TX, parent: 'self', section_tipo: T, mode: 'edit' }]),
		{ tipo: T, ...SECTION_NODE },
		{ tipo: TF, parent: T, model: 'component_filter' },
		{ tipo: TL, parent: T, model: 'component_select_lang' },
		{ tipo: TX, parent: T, model: 'component_text_area', relations: [{ tipo: TL }] },
	],
	records: [
		{
			section_tipo: S,
			section_id: 1,
			columns: {
				relation: {
					[SF]: [project(SF, PROJECT_P)],
					[SP]: [link(SP, S, 2)],
					[SP2]: [link(SP2, T, 5)],
				},
			},
		},
		{
			section_tipo: S,
			section_id: 2,
			columns: {
				number: { [SN]: [{ id: 1, value: SECRET_NUMBER }] },
				relation: {
					[SF]: [project(SF, PROJECT_Q)],
					[SL]: [link(SL, 'lg1', LANG_SPA)],
					[SP]: [link(SP, S, FAR_ID)],
				},
			},
		},
		{
			section_tipo: S,
			section_id: FAR_ID,
			columns: { relation: { [SF]: [project(SF, PROJECT_Q)], [SP]: [link(SP, S, 2)] } },
		},
		{
			section_tipo: T,
			section_id: 1,
			columns: {
				relation: { [TF]: [project(TF, PROJECT_Q)], [TL]: [link(TL, 'lg1', LANG_ENG)] },
			},
		},
		{
			section_tipo: T,
			section_id: 5,
			columns: {
				string: { [TX]: [{ id: 1, lang: 'lg-spa', value: '<p>zzrax texto</p>' }] },
				relation: { [TF]: [project(TF, PROJECT_P)], [TL]: [link(TL, 'lg1', LANG_SPA)] },
			},
		},
	],
});

const GRANTS: Grant[] = [S, SF, SN, SC, SL, SX, SP, SFF, SI, SP2]
	.map((tipo): Grant => [S, tipo, 1])
	.concat([T, TF, TL, TX].map((tipo): Grant => [T, tipo, 1]));
const IDENTITIES = profileIdentities('read_record_address_native', {
	restricted: { userId: 946301, project: PROJECT_P, grants: GRANTS },
	other: { userId: 946302, project: PROJECT_Q, grants: GRANTS },
});

type Who = 'restricted' | 'other';
let principals: Record<Who, Principal>;

beforeAll(async () => {
	await ensureSituation(SITUATION);
	principals = await IDENTITIES.install();
}, 60000);

afterAll(async () => {
	await IDENTITIES.sweep();
	expect(await dropSituation(SITUATION)).toBe(0);
}, 60000);

/** `work` as `who`, inside a JUDGED request (a record-scope ledger: the dev/test invariants live). */
function judged<T>(who: Who, work: (principal: Principal) => Promise<T>): Promise<T> {
	const principal = principals[who];
	return runWithRequestContext(
		{
			requestId: `zzrax-${who}`,
			clientIp: '127.0.0.1',
			principal,
			recordScope: newRecordScopeLedger(),
		} as never,
		() => work(principal),
	);
}

/** A component read through the facade (record gate + emission + context); the body as text. */
async function componentRead(
	who: Who,
	tipo: string,
	model: string,
	sectionId: number,
	extra: Record<string, unknown> = {},
): Promise<string> {
	const rqo = {
		action: 'read',
		source: {
			typo: 'source',
			action: 'get_data',
			model,
			tipo,
			section_tipo: S,
			section_id: sectionId,
			mode: 'edit',
			...extra,
		},
	};
	const result = await judged(who, (principal) => routeSectionRead(rqo as never, principal));
	return JSON.stringify(result.body);
}

const TEMPORAL = { is_temporal: true };

describe('temporal literal emission addresses no record (RCY-008)', () => {
	test('control: OTHER (S/2 in its project) gets the calc total of S/2', async () => {
		expect(await componentRead('other', SC, 'component_info', 2)).toContain(
			`"value":${SECRET_NUMBER}`,
		);
	});

	test('control: RESTRICTED reading S/2 itself gets nothing (out of project)', async () => {
		expect(await componentRead('restricted', SC, 'component_info', 2)).not.toContain(
			`"value":${SECRET_NUMBER}`,
		);
	});

	test('RESTRICTED: a temporal calc read naming S/2 computes nothing over S/2', async () => {
		const body = await componentRead('restricted', SC, 'component_info', 2, TEMPORAL);
		expect(body).not.toContain(`"value":${SECRET_NUMBER}`);
		// the sentinel is still echoed: the client finds its item by section_id
		expect(body).toContain(`"section_id":2`);
	});

	test('control: OTHER sees S/7 among the backlinks of S/2', async () => {
		expect(await componentRead('other', SI, 'component_inverse', 2)).toContain(
			`"from_section_id":${FAR_ID}`,
		);
	});

	test('RESTRICTED: a temporal inverse read naming S/2 lists no backlink of S/2', async () => {
		const body = await componentRead('restricted', SI, 'component_inverse', 2, TEMPORAL);
		expect(body).not.toContain('"from_section_id":1');
		expect(body).not.toContain('from_section_tipo');
	});
});

describe('one own config per element, not per owning record (RDA-141)', () => {
	/** The nodes of `tipo` for S/1, S/2 and S/7, and the config builds they cost. */
	async function nodesOfThreeRecords(tipo: string) {
		const registry = new ElementNodeRegistry();
		const builds = spyOn(configBuild, 'buildRequestConfigForElement');
		const budget = new RequestBudget();
		try {
			const nodes = await runWithRequestBudget(budget, async () => {
				const out = [];
				for (const id of [1, 2, FAR_ID]) {
					out.push(
						await resolveElement({
							ddo: { tipo } as never,
							parentNode: null,
							ownerSectionTipo: S,
							ownerSectionId: id,
							mode: 'list',
							lang: 'lg-nolan',
							registry,
						}),
					);
				}
				return out;
			});
			const own = builds.mock.calls.filter((call) => call[1].ownerTipo === tipo).length;
			return { nodes, builds: own, spent: budget.spent };
		} finally {
			builds.mockRestore();
		}
	}
	const filterOf = (node: ElementNode) =>
		JSON.stringify(
			(node.effectiveConfig[0]?.sqo as { fixed_filter?: unknown } | undefined)?.fixed_filter,
		);

	test('a filter that reads no record: one node, one build', async () => {
		const { nodes, builds } = await nodesOfThreeRecords(SFD);
		expect(new Set(nodes).size).toBe(1);
		expect(builds).toBe(1);
		expect(filterOf(nodes[0] as ElementNode)).toContain('"q":"1"');
	});

	test('a component_data filter: a node per record from ONE build, each expansion charged', async () => {
		const { nodes, builds, spent } = await nodesOfThreeRecords(SFF);
		expect(new Set(nodes).size).toBe(3);
		expect(builds).toBe(1);
		expect(spent).toBe(3 * ownConfigTest.RECORD_FILTER_UNITS);
		// each record's own link, and the shared build carries nobody's
		expect(nodes.map((node) => filterOf(node).match(/"q":"(\d+)"/)?.[1])).toEqual([
			'2',
			String(FAR_ID),
			'2',
		]);
	});
});

describe('the get_data context reads only the admitted record (RCY-028 / RCY-029)', () => {
	test("control: OTHER's edit read of S/2 carries S/2's original language", async () => {
		expect(await componentRead('other', SX, 'component_text_area', 2)).toContain(
			'"related_component_lang":"lg-spa"',
		);
	});

	test('RESTRICTED: a temporal text_area read naming S/2 carries no language of S/2', async () => {
		expect(await componentRead('restricted', SX, 'component_text_area', 2, TEMPORAL)).not.toContain(
			'related_component_lang',
		);
	});

	const farFilter = `"q":"${FAR_ID}"`;

	test("control: OTHER's edit read of S/2 expands the fixed_filter over S/2's SP", async () => {
		expect(await componentRead('other', SFF, 'component_portal', 2)).toContain(farFilter);
	});

	test('RESTRICTED: a temporal portal read naming S/2 walks nothing of S/2', async () => {
		expect(await componentRead('restricted', SFF, 'component_portal', 2, TEMPORAL)).not.toContain(
			farFilter,
		);
	});

	test('RESTRICTED: resolve_data naming S/2 (no record gate) walks nothing of S/2', async () => {
		const body = await componentRead('restricted', SFF, 'component_portal', 2, {
			action: 'resolve_data',
			value: [],
		});
		expect(body).not.toContain(farFilter);
		// (a text_area resolve_data is refused outright: request.invalid_model)
	});

	test('invariant: a context built at a record the gate never admitted refuses (dev/test)', async () => {
		const rqo = {
			action: 'read',
			source: { action: 'get_data', model: 'component_text_area', tipo: SX, section_tipo: S },
		};
		const at = (sectionId: number) =>
			judged('restricted', (principal) =>
				buildGetDataContext(
					{ ...rqo, source: { ...rqo.source, section_id: sectionId, mode: 'edit' } } as never,
					{ items: [], nodes: new ElementNodeRegistry() },
					principal,
				),
			);
		const refused = await at(2).then(
			() => null,
			(error: unknown) => error,
		);
		expect(isErrorInDomain(refused, 'internal')).toBe(true);
		expect(String((refused as Error).message)).toContain('read.get_data.context_record');
	});
});

describe('section column options come from the record the column emitted at (RCY-146)', () => {
	test('RESTRICTED: TX@T nested under S/1 is stamped from T/5 (spa), never T/1 (eng)', async () => {
		const rqo = {
			action: 'read',
			source: { action: 'search', model: 'section', tipo: S, section_tipo: S, mode: 'edit' },
			sqo: {
				section_tipo: [S],
				limit: 1,
				filter_by_locators: [{ section_tipo: S, section_id: 1 }],
			},
			show: {
				ddo_map: [
					{ tipo: SP2, parent: 'self', section_tipo: S, mode: 'edit' },
					{ tipo: TX, parent: SP2, section_tipo: T, mode: 'edit' },
				],
			},
		};
		const result = await judged('restricted', (principal) => readSection(rqo as never, principal));
		const context = JSON.stringify(result.context ?? []);
		expect(context).not.toContain('"related_component_lang":"lg-eng"');
		// non-vacuity: the column WAS stamped — from its own emitted record
		expect(context).toContain('"related_component_lang":"lg-spa"');
	});
});
