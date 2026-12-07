/**
 * THE SEARCH PANEL'S FIELD GRANT — offer and build agree
 * (WC-2026-12-07-search-element-grant, security/search_element_grant.ts).
 *
 * THE BUG: a thesaurus search panel (use_real_sections) groups the readable
 * virtual sections under their REAL section and offers a field when any
 * readable member grants it, stamping the REAL tipo as section_tipo. The client
 * then builds that field in mode 'search' on the real section (search.js
 * get_component_instance, section_id 'search_<n>') and Gate A asked the strict
 * record-component check on the real section — where a profile granting only
 * the virtual's component holds 0 — so the field the panel offered answered
 * perm.denied.
 *
 * THE CONTENT RULE: the family grant admits the BUILD, never the real
 * section's records. A build admitted on it resolves `'self'` to the REAL
 * section, so the read door withholds the injected chips (resolve_data) and
 * the option datalist (get_data) addressed to it — the secret value of the
 * real record never reaches the scoped user, while the same build on the
 * virtual serves the virtual's own record (control: the expansion is live).
 *
 * SITUATION (tld `zzseg`, dropped in afterAll with residue asserted):
 *   zzseg1  REAL section (relations → test24)
 *     zzseg2  section_group
 *       zzseg3  component_input_text — granted ONLY through the virtual zzseg5
 *       zzseg4  component_input_text — granted only through the UNREADABLE zzseg6
 *       zzseg7  component_portal  → 'self', show [zzseg8 @ 'self']  (granted via zzseg5)
 *       zzseg8  component_input_text — the record VALUE the chips/datalist would show
 *       zzseg9  component_select  → 'self', show [zzseg8 @ 'self']  (granted via zzseg5)
 *       zzseg10 component_filter
 *   zzseg5  VIRTUAL section over zzseg1, readable by the scoped user
 *   zzseg6  VIRTUAL section over zzseg1, NOT readable (no section grant)
 * Records: zzseg1/1 (SECRET value), zzseg5/1 (virtual value), both in MY project.
 *
 * OWNER-DERIVED TARGETS (tlds `zzsgm` + `zzsgv`, a virtual in ANOTHER tld so
 * its model twin differs — the `section_model` source's `<tld>2` fallback):
 *   zzsgm1  REAL section; zzsgm4 component_relation_model, sqo [] (the
 *           model default: the owner's model twin), show [zzsgm3 @ 'self']
 *   zzsgm2  zzsgm1's model twin; zzsgm3 label, zzsgm5 filter
 *   zzsgv1  VIRTUAL of zzsgm1, readable; zzsgm4 granted on it
 *   zzsgv2  zzsgv1's model twin (virtual of zzsgm2)
 * Records: zzsgm2/1 (MODEL_SECRET — the real section's twin), zzsgv2/1.
 * Identity: exportFrontierIdentity at its own explicit ids (938600+), swept —
 * the scoped user, and a NON-ROOT global admin granted only on the virtual.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { ApiRequestContext } from '../../src/core/api/handler_context.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { getVirtualSectionsOf } from '../../src/core/ontology/virtual_sections.ts';
import { getElementTargetSectionTipos } from '../../src/core/relations/request_config/build.ts';
import { buildSectionElementsContext } from '../../src/core/resolve/section_elements_context.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import {
	directReadSourceLevel,
	searchElementGrant,
} from '../../src/core/security/search_element_grant.ts';
import { createSession, getSession, type Session } from '../../src/core/security/session_store.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	clearFrontierIdentityCaches,
	exportFrontierIdentity,
	type FrontierGrant,
} from '../helpers/export_frontier_identity.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const REAL = 'zzseg1';
const GROUP = 'zzseg2';
const VIA_VIRTUAL = 'zzseg3';
const VIA_UNREADABLE = 'zzseg4';
const VIRTUAL = 'zzseg5';
const UNREADABLE_VIRTUAL = 'zzseg6';
const PORTAL = 'zzseg7';
const VALUE = 'zzseg8';
const SELECT = 'zzseg9';
const FILTER = 'zzseg10';
const SECRET = 'zzseg_SECRET_REAL_VALUE';
const VIRTUAL_VALUE = 'zzseg_virtual_value';

const M_REAL = 'zzsgm1';
const M_TWIN = 'zzsgm2';
const M_LABEL = 'zzsgm3';
const M_MODEL = 'zzsgm4';
const M_FILTER = 'zzsgm5';
const M_VIRTUAL = 'zzsgv1';
const M_VIRTUAL_TWIN = 'zzsgv2';
const MODEL_SECRET = 'zzsgm_SECRET_TWIN_OF_REAL';
const VIRTUAL_TWIN_VALUE = 'zzsgv_virtual_twin_value';

const identity = exportFrontierIdentity('search_element_grant', 938600);

/** A request_config targeting the OWNER section ('self'), showing VALUE there. */
const selfConfig = {
	source: {
		request_config: [
			{
				sqo: { section_tipo: [{ source: 'self' }] },
				show: { ddo_map: [{ tipo: VALUE, parent: 'self', section_tipo: 'self' }] },
			},
		],
	},
};

const recordOf = (sectionTipo: string, value: string) => ({
	section_tipo: sectionTipo,
	section_id: 1,
	columns: {
		string: { [VALUE]: [{ id: 1, lang: 'lg-nolan', value }] },
		relation: { [FILTER]: [identity.filterLocator(FILTER, identity.myProject)] },
	},
});

const S = situation({
	name: 'search element grant',
	tld: 'zzseg',
	nodes: [
		{
			tipo: REAL,
			parent: 'test1',
			model: 'section',
			order_number: 97,
			term: { 'lg-eng': 'Search grant real' },
			relations: [{ tipo: 'test24' }],
		},
		{ tipo: GROUP, parent: REAL, model: 'section_group', order_number: 1 },
		{ tipo: VIA_VIRTUAL, parent: GROUP, model: 'component_input_text', order_number: 1 },
		{ tipo: VIA_UNREADABLE, parent: GROUP, model: 'component_input_text', order_number: 2 },
		{
			tipo: PORTAL,
			parent: GROUP,
			model: 'component_portal',
			order_number: 3,
			properties: selfConfig,
		},
		{ tipo: VALUE, parent: GROUP, model: 'component_input_text', order_number: 4 },
		{
			tipo: SELECT,
			parent: GROUP,
			model: 'component_select',
			order_number: 5,
			properties: selfConfig,
		},
		{ tipo: FILTER, parent: GROUP, model: 'component_filter', order_number: 6 },
		{
			tipo: VIRTUAL,
			parent: 'test1',
			model: 'section',
			order_number: 98,
			term: { 'lg-eng': 'Search grant virtual' },
			relations: [{ tipo: REAL }],
		},
		{
			tipo: UNREADABLE_VIRTUAL,
			parent: 'test1',
			model: 'section',
			order_number: 99,
			term: { 'lg-eng': 'Search grant unreadable virtual' },
			relations: [{ tipo: REAL }],
		},
	],
	records: [recordOf(REAL, SECRET), recordOf(VIRTUAL, VIRTUAL_VALUE)],
});

const twinRecordOf = (sectionTipo: string, value: string) => ({
	section_tipo: sectionTipo,
	section_id: 1,
	columns: {
		string: { [M_LABEL]: [{ id: 1, lang: 'lg-eng', value }] },
		relation: { [M_FILTER]: [identity.filterLocator(M_FILTER, identity.myProject)] },
	},
});

const M = situation({
	name: 'search element grant — model twin',
	tld: 'zzsgm',
	nodes: [
		{
			tipo: M_REAL,
			parent: 'test1',
			model: 'section',
			order_number: 94,
			term: { 'lg-eng': 'Search grant model real' },
			relations: [{ tipo: 'test24' }],
		},
		{
			tipo: M_MODEL,
			parent: M_REAL,
			model: 'component_relation_model',
			order_number: 1,
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [] },
							show: { ddo_map: [{ tipo: M_LABEL, parent: 'self', section_tipo: 'self' }] },
						},
					],
				},
			},
		},
		{
			tipo: M_TWIN,
			parent: 'test1',
			model: 'section',
			order_number: 95,
			term: { 'lg-eng': 'Search grant model twin' },
			relations: [{ tipo: 'test24' }],
		},
		{ tipo: M_LABEL, parent: M_TWIN, model: 'component_input_text', order_number: 1 },
		{ tipo: M_FILTER, parent: M_TWIN, model: 'component_filter', order_number: 2 },
	],
	records: [twinRecordOf(M_TWIN, MODEL_SECRET)],
});

const V = situation({
	name: 'search element grant — virtual in another tld',
	tld: 'zzsgv',
	nodes: [
		{
			tipo: M_VIRTUAL,
			parent: 'test1',
			model: 'section',
			order_number: 96,
			term: { 'lg-eng': 'Search grant model virtual' },
			relations: [{ tipo: M_REAL }],
		},
		{
			tipo: M_VIRTUAL_TWIN,
			parent: 'test1',
			model: 'section',
			order_number: 97,
			term: { 'lg-eng': 'Search grant model virtual twin' },
			relations: [{ tipo: M_TWIN }],
		},
	],
	records: [twinRecordOf(M_VIRTUAL_TWIN, VIRTUAL_TWIN_VALUE)],
});

const SCOPED_GRANTS: FrontierGrant[] = [
	// The model-twin leg: only the virtual (another tld) and the field on it.
	{ sectionTipo: M_VIRTUAL, tipo: M_VIRTUAL, level: 1 },
	{ sectionTipo: M_VIRTUAL, tipo: M_MODEL, level: 1 },
	{ sectionTipo: VIRTUAL, tipo: VIRTUAL, level: 1 },
	{ sectionTipo: VIRTUAL, tipo: GROUP, level: 1 },
	{ sectionTipo: VIRTUAL, tipo: VIA_VIRTUAL, level: 1 },
	{ sectionTipo: VIRTUAL, tipo: PORTAL, level: 1 },
	{ sectionTipo: VIRTUAL, tipo: SELECT, level: 1 },
	// zzseg6 grants the field but the section itself is unreadable.
	{ sectionTipo: UNREADABLE_VIRTUAL, tipo: VIA_UNREADABLE, level: 2 },
];
/** The non-root global admin: granted only on the virtual, like the scoped user. */
const ADMIN_GRANTS: FrontierGrant[] = [
	{ sectionTipo: VIRTUAL, tipo: VIRTUAL, level: 1 },
	{ sectionTipo: VIRTUAL, tipo: GROUP, level: 1 },
	{ sectionTipo: VIRTUAL, tipo: VIA_VIRTUAL, level: 1 },
];

const sessions = new Map<number, Session>();

function contextFor(principal: Principal): ApiRequestContext {
	const session = sessions.get(principal.userId) as Session;
	return {
		requestId: crypto.randomUUID(),
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session.csrfToken,
		principal,
	} as ApiRequestContext;
}

/** The client's search-panel build of one field (search.js get_component_instance). */
function fieldRqo(
	sectionTipo: string,
	tipo: string,
	mode: string,
	sectionId: number | string | null | undefined,
	extra: { action?: string; model?: string; value?: unknown[] } = {},
): Rqo {
	return {
		action: 'read',
		dd_api: 'dd_core_api',
		prevent_lock: true,
		source: {
			typo: 'source',
			type: 'component',
			action: extra.action ?? 'get_data',
			model: extra.model ?? 'component_input_text',
			tipo,
			section_tipo: sectionTipo,
			...(sectionId === undefined ? {} : { section_id: sectionId }),
			mode,
			lang: 'lg-eng',
			...(extra.value === undefined ? {} : { value: extra.value }),
		},
	} as unknown as Rqo;
}

/** The portal's search-mode build carrying one injected chip (component_portal.js resolve_data). */
function chipRqo(sectionTipo: string, chipSection: string): Rqo {
	return fieldRqo(sectionTipo, PORTAL, 'search', 'search_1', {
		action: 'resolve_data',
		model: 'component_portal',
		value: [
			{ type: 'dd151', section_tipo: chipSection, section_id: 1, from_component_tipo: PORTAL },
		],
	});
}

interface Answer {
	status: number;
	code: string | null;
	context: unknown[];
	text: string;
}

async function read(rqo: Rqo, principal: Principal = identity.scoped): Promise<Answer> {
	const result = await dispatchRqo(rqo, contextFor(principal));
	const body = result.body as {
		ok?: boolean;
		error?: { code?: string };
		data?: { context?: unknown[] };
	};
	return {
		status: result.status,
		code: body.error?.code ?? null,
		context: body.data?.context ?? [],
		text: JSON.stringify(result.body),
	};
}

interface ElementEntry {
	tipo?: string;
	model?: string;
	section_tipo?: string;
	permissions?: number;
}

async function offered(
	sections: string[],
	principal: Principal = identity.scoped,
): Promise<ElementEntry[]> {
	return (await buildSectionElementsContext(principal, {
		ar_section_tipo: sections,
		use_real_sections: true,
	})) as ElementEntry[];
}

beforeAll(async () => {
	await ensureSituation(S);
	await ensureSituation(M);
	await ensureSituation(V);
	await assertTestDatabase('search_element_grant_native');
	await identity.install(SCOPED_GRANTS, ADMIN_GRANTS);
	for (const [principal, name] of [
		[identity.scoped, 'search_element_grant_scoped'],
		[identity.admin, 'search_element_grant_admin'],
	] as const) {
		const token = createSession(principal.userId, name, principal.isGlobalAdmin);
		sessions.set(principal.userId, getSession(token) as Session);
	}
	clearFrontierIdentityCaches();
});

afterAll(async () => {
	await identity.remove(true);
	expect(await dropSituation(S)).toBe(0);
	expect(await dropSituation(V)).toBe(0);
	expect(await dropSituation(M)).toBe(0);
});

describe('the reverse lookup', () => {
	test('the virtual sections of the real section, confirmed by the forward walk', async () => {
		expect([...(await getVirtualSectionsOf(REAL))]).toEqual([VIRTUAL, UNREADABLE_VIRTUAL]);
		// A virtual names no virtual of its own; a component that relates to a
		// section (none here) or the real itself is never listed.
		expect(await getVirtualSectionsOf(VIRTUAL)).toHaveLength(0);
	});
});

describe('offer: the use_real_sections element list', () => {
	test('offers the virtual-granted field on the REAL tipo, never the unreadable-virtual one', async () => {
		const entries = await offered([VIRTUAL]);
		const field = entries.find((entry) => entry.tipo === VIA_VIRTUAL);
		expect(field?.section_tipo).toBe(REAL);
		expect(field?.permissions).toBe(1);
		expect(entries.map((entry) => entry.tipo)).not.toContain(VIA_UNREADABLE);
	});

	test('list grant ⊆ gate grant: every offered component is admitted at ≥ its offered level', async () => {
		let checked = 0;
		let infoChecked = 0;
		for (const principal of [identity.scoped, identity.admin]) {
			for (const sections of [[VIRTUAL], [REAL, VIRTUAL], [VIRTUAL, UNREADABLE_VIRTUAL]]) {
				for (const entry of await offered(sections, principal)) {
					if (!String(entry.model).startsWith('component_')) continue;
					const sectionTipo = String(entry.section_tipo);
					const tipo = String(entry.tipo);
					expect([tipo, await searchElementGrant(principal, sectionTipo, tipo)]).toEqual([
						tipo,
						expect.any(Number),
					]);
					expect(await searchElementGrant(principal, sectionTipo, tipo)).toBeGreaterThanOrEqual(
						Number(entry.permissions),
					);
					for (const action of ['get_data', 'resolve_data']) {
						const level = await directReadSourceLevel(
							principal,
							{ section_tipo: sectionTipo, tipo, mode: 'search', section_id: 'search_1', action },
							'test',
						);
						expect([tipo, action, level >= 1]).toEqual([tipo, action, true]);
					}
					checked++;
					if (!tipo.startsWith('zzseg')) infoChecked++;
				}
			}
		}
		expect(checked).toBeGreaterThanOrEqual(3);
		// The non-root global admin is offered the dd196 section-info fields.
		expect(infoChecked).toBeGreaterThanOrEqual(1);
	});
});

describe('build: the recordless search-mode read through the real dispatch', () => {
	test('the offered field, built on the REAL section in mode search, is admitted and served', async () => {
		// The client mints a synthetic id per build (search.js get_section_id).
		for (const sectionId of ['search_1', 'search_42']) {
			const answer = await read(fieldRqo(REAL, VIA_VIRTUAL, 'search', sectionId));
			expect([answer.status, answer.code]).toEqual([200, null]);
			// Not the read facade's empty shell: its self-gate admitted it too.
			expect(answer.context.length).toBeGreaterThan(0);
		}
	});

	test('the same field addressed to the virtual section is admitted (control)', async () => {
		const answer = await read(fieldRqo(VIRTUAL, VIA_VIRTUAL, 'search', 'search_1'));
		expect([answer.status, answer.code]).toEqual([200, null]);
	});

	test('a RECORD read on the real section keeps the strict check: perm.denied', async () => {
		for (const mode of ['edit', 'list', 'search']) {
			const answer = await read(fieldRqo(REAL, VIA_VIRTUAL, mode, 1));
			expect([mode, answer.code]).toEqual([mode, 'perm.denied']);
		}
	});

	test('a field no READABLE member grants stays denied in search mode', async () => {
		const answer = await read(fieldRqo(REAL, VIA_UNREADABLE, 'search', 'search_1'));
		expect(answer.code).toBe('perm.denied');
	});

	test('a non-search recordless build on the real section stays denied', async () => {
		for (const mode of ['edit', 'list']) {
			const answer = await read(fieldRqo(REAL, VIA_VIRTUAL, mode, 'search_1'));
			expect([mode, answer.code]).toEqual([mode, 'perm.denied']);
		}
	});

	test('a read action other than the field build stays strict (perm.denied)', async () => {
		const answer = await read(
			fieldRqo(REAL, VIA_VIRTUAL, 'search', 'search_1', { action: 'get_value' }),
		);
		expect(answer.code).toBe('perm.denied');
	});

	test('an ABSENT section_id is a recordless success, never a 500', async () => {
		for (const sectionId of [null, undefined, '']) {
			const answer = await read(fieldRqo(REAL, VIA_VIRTUAL, 'search', sectionId));
			expect([String(sectionId), answer.status, answer.code]).toEqual([
				String(sectionId),
				200,
				null,
			]);
		}
	});

	test('a section-info field offered to a non-root global admin is admitted', async () => {
		const answer = await read(
			fieldRqo(REAL, 'dd199', 'search', 'search_1', { model: 'component_date' }),
			identity.admin,
		);
		expect([answer.status, answer.code]).toEqual([200, null]);
		// …and never to the scoped user, whom the list does not offer it.
		const scoped = await read(
			fieldRqo(REAL, 'dd199', 'search', 'search_1', { model: 'component_date' }),
		);
		expect(scoped.code).toBe('perm.denied');
	});
});

describe('content: the family grant admits the build, never the real records', () => {
	test('resolve_data: a chip addressed to the REAL record is withheld', async () => {
		const answer = await read(chipRqo(REAL, REAL));
		expect([answer.status, answer.code]).toEqual([200, null]);
		expect(answer.context.length).toBeGreaterThan(0);
		expect(answer.text).not.toContain(SECRET);
	});

	test('resolve_data with no chip is a recordless success on both sections', async () => {
		for (const sectionTipo of [REAL, VIRTUAL]) {
			const answer = await read(
				fieldRqo(sectionTipo, PORTAL, 'search', 'search_1', {
					action: 'resolve_data',
					model: 'component_portal',
					value: [],
				}),
			);
			expect([sectionTipo, answer.status, answer.code]).toEqual([sectionTipo, 200, null]);
		}
	});

	test('resolve_data on the virtual serves its own record (control: the expansion is live)', async () => {
		const answer = await read(chipRqo(VIRTUAL, VIRTUAL));
		expect([answer.status, answer.code]).toEqual([200, null]);
		expect(answer.text).toContain(VIRTUAL_VALUE);
	});

	test('get_data: the self-targeted option datalist lists no REAL record', async () => {
		const answer = await read(
			fieldRqo(REAL, SELECT, 'search', 'search_1', { model: 'component_select' }),
		);
		expect([answer.status, answer.code]).toEqual([200, null]);
		expect(answer.text).not.toContain(SECRET);
	});

	test('get_data on the virtual lists its own record (control: the datalist is live)', async () => {
		const answer = await read(
			fieldRqo(VIRTUAL, SELECT, 'search', 'search_1', { model: 'component_select' }),
		);
		expect([answer.status, answer.code]).toEqual([200, null]);
		expect(answer.text).toContain(VIRTUAL_VALUE);
	});
});

describe('content: targets DERIVED from the real section are withheld (allowlist)', () => {
	const modelRqo = (sectionTipo: string, action = 'get_data', value?: unknown[]): Rqo =>
		fieldRqo(sectionTipo, M_MODEL, 'search', 'search_1', {
			action,
			model: 'component_relation_model',
			...(value === undefined ? {} : { value }),
		});

	test('the twins are what the section_model default resolves (situation sanity)', async () => {
		expect([...(await getVirtualSectionsOf(M_REAL))]).toEqual([M_VIRTUAL]);
		expect(await getElementTargetSectionTipos(M_MODEL, M_REAL)).toEqual([M_TWIN]);
		expect(await getElementTargetSectionTipos(M_MODEL, M_VIRTUAL)).toEqual([M_VIRTUAL_TWIN]);
	});

	test("get_data on the REAL section lists no option of the real section's model twin", async () => {
		const answer = await read(modelRqo(M_REAL));
		expect([answer.status, answer.code]).toEqual([200, null]);
		expect(answer.text).not.toContain(MODEL_SECRET);
		// The build enumerated the real twin only; none of it is a granting
		// member's target, so nothing survives (an allowlist only subtracts).
		const body = JSON.parse(answer.text) as {
			data: { data: { tipo?: string; datalist?: unknown[] }[] };
		};
		const item = body.data.data.find((entry) => entry.tipo === M_MODEL);
		expect(item?.datalist).toEqual([]);
	});

	test('get_data on the virtual lists its own twin (control: the datalist is live)', async () => {
		const answer = await read(modelRqo(M_VIRTUAL));
		expect([answer.status, answer.code]).toEqual([200, null]);
		expect(answer.text).toContain(VIRTUAL_TWIN_VALUE);
	});

	test("resolve_data on the REAL section withholds a chip to the real section's twin", async () => {
		const chip = {
			type: 'dd151',
			section_tipo: M_TWIN,
			section_id: 1,
			from_component_tipo: M_MODEL,
		};
		const answer = await read(modelRqo(M_REAL, 'resolve_data', [chip]));
		expect([answer.status, answer.code]).toEqual([200, null]);
		expect(answer.text).not.toContain(MODEL_SECRET);
	});
});

describe('pick: the search-mode relation save echoes on the family grant, confined', () => {
	/** link_record on the search panel's field (component_portal.js link_records → save). */
	const pickRqo = (
		sectionTipo: string,
		chipSection: string,
		mode = 'search',
		entries: unknown[] = [],
	): Rqo =>
		({
			action: 'save',
			dd_api: 'dd_core_api',
			prevent_lock: true,
			source: {
				typo: 'source',
				type: 'component',
				model: 'component_portal',
				tipo: PORTAL,
				section_tipo: sectionTipo,
				section_id: 'search_1',
				mode,
				lang: 'lg-eng',
				action: 'save',
			},
			data: {
				entries,
				changed_data: [
					{
						action: 'insert',
						id: null,
						value: {
							type: 'dd151',
							section_tipo: chipSection,
							section_id: 1,
							from_component_tipo: PORTAL,
						},
					},
				],
			},
		}) as unknown as Rqo;

	/** The echoed main item's locators (the chips the client shows). */
	const echoed = (answer: Answer): unknown[] => {
		const body = JSON.parse(answer.text) as {
			data?: { data?: { tipo?: string; entries?: unknown[]; pagination?: { total?: number } }[] };
		};
		const main = body.data?.data?.find((item) => item.tipo === PORTAL);
		return main?.entries ?? [];
	};

	test('a pick on the REAL build, addressed to a granting target, is echoed (was perm.denied)', async () => {
		const answer = await read(pickRqo(REAL, VIRTUAL));
		expect([answer.status, answer.code]).toEqual([200, null]);
		expect(echoed(answer)).toEqual([
			expect.objectContaining({ section_tipo: VIRTUAL, section_id: 1 }),
		]);
		expect(answer.text).not.toContain(SECRET);
	});

	test('a pick (or a carried chip) addressed to the REAL section is withheld from the echo', async () => {
		const carried = [
			{ type: 'dd151', section_tipo: REAL, section_id: 1, from_component_tipo: PORTAL },
		];
		for (const rqo of [pickRqo(REAL, REAL), pickRqo(REAL, VIRTUAL, 'search', carried)]) {
			const answer = await read(rqo);
			expect([answer.status, answer.code]).toEqual([200, null]);
			expect(answer.text).not.toContain(SECRET);
			const sections = echoed(answer).map(
				(chip) => (chip as { section_tipo?: string }).section_tipo,
			);
			expect(sections).not.toContain(REAL);
		}
	});

	test('the virtual build echoes its own pick (control: the echo is live)', async () => {
		const answer = await read(pickRqo(VIRTUAL, VIRTUAL));
		expect([answer.status, answer.code]).toEqual([200, null]);
		expect(echoed(answer)).toEqual([
			expect.objectContaining({ section_tipo: VIRTUAL, section_id: 1 }),
		]);
	});

	test('a non-search pick on the REAL section keeps the strict check: perm.denied', async () => {
		for (const mode of ['edit', 'list']) {
			const answer = await read(pickRqo(REAL, VIRTUAL, mode));
			expect([mode, answer.code]).toEqual([mode, 'perm.denied']);
		}
	});
});
