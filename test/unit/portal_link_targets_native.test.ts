/**
 * A PORTAL'S TARGETS ARE NOT PROJECT-SCOPED — the portal doors
 * (owner ruling 2026-12-30, WC-2026-12-30-link-targets-not-project-scoped).
 *
 * THE RULING. Whoever can read a portal sees what it links, whatever project the
 * linked record is in. Such a user can search for and set that record, but can
 * only OPEN it with access to the record itself. The user's own record list
 * (dd478) is a hard limit: a record it withholds is never shown, searched or
 * picked — in portals too, for a global admin too.
 *
 * WHAT THIS GATE PINS, door by door (each case was RED before the change):
 *
 *  1. PICKED VALUES (section/read.ts emitSearchData, getDataScratchEntries). A
 *     chip or an unsaved form's pick in one of the link's CONFIGURED target
 *     sections resolves outside the reader's projects; a locator into a section
 *     the link does not target keeps the full record rule; a dd478-withheld one
 *     is dropped; and a client `show` naming a field outside the link's own
 *     config lifts nothing.
 *  2. dd478 IN PORTALS (relations/relation_core.ts expandPortal). The withheld
 *     record's content is emitted at no depth — section edit read, get_data,
 *     list read, a nested portal — for a non-admin and for a global admin. Its
 *     locator STAYS in the entries, marked `existence_only`, and the count is
 *     the stored count.
 *  3. SAVE (relations/save.ts). A link to a record outside the user's projects is
 *     stored. A NET-NEW pick the user's list withholds is refused, the same way
 *     whether the record exists or not; a stored one is never refused nor
 *     removed. A user without a list may still link a record that does not exist.
 *  4. THE OPEN MARKER. An edit read stamps `target_openable: false` on the rows a
 *     non-admin may not open, and only on those; it is never stored, however the
 *     client returns the entries.
 *  5. A FIELD ONLY THE CLIENT NAMED (a `show` adding a column under the link) is
 *     served for a target inside the reader's record scope, never for one only
 *     the link reaches; a field the HOST's own list definition names resolves
 *     for any target, echoed by the client or not (relations/server_shown_child.ts).
 *  6. A COMPONENT THAT IS NOT OF THE SECTION it is named at lifts nothing, even
 *     with a grant row for the pair: its picks keep the full record rule.
 *
 * SITUATION: scratch TLD `zzplt` (→ matrix_test). HOST holds portal P → TARGET
 * (showing a text and TARGET's own portal NEST → DEEP); TARGET, DEEP and OTHER
 * are project-gated by a component_filter. Three users minted as ordinary dd128
 * records share one profile: a READER (one project, no list), a LISTED reader
 * (a dd478 list on TARGET and DEEP) and a LISTED global admin. Teardown:
 * identities swept, dropSituation residue 0, activity rows 0.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import {
	deleteMatrixRecord,
	insertMatrixRecordWithExplicitId,
} from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearTemporalScratch } from '../../src/core/section/record/temporal_store.ts';
import { clearUserFilterRecordsCache } from '../../src/core/security/filter_records.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	getPermissions,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { isRecordInScope, principalCanAccessRecord } from '../../src/core/security/record_scope.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { countActivityRows, sweepActivityRows } from '../helpers/activity_rows.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const TLD = 'zzplt';
const HOST = `${TLD}1`;
/** portal on HOST → TARGET, showing TARGET_TEXT and the nested portal NEST. */
const P = `${TLD}2`;
const HOST_FILTER = `${TLD}3`;
/** P's dataframe slot → TARGET (a frame is paired with one of P's items). */
const SLOT = `${TLD}5`;
/** A component_select on HOST → TARGET (its edit view offers a pen on the selected record). */
const SEL = `${TLD}6`;
/** HOST's list definition: P is a list column. */
const HOST_LIST = `${TLD}4`;
const TARGET = `${TLD}10`;
const TARGET_TEXT = `${TLD}11`;
/** A TARGET field the link does NOT show (the reader holds a grant on it). */
const TARGET_SECRET = `${TLD}12`;
const TARGET_FILTER = `${TLD}13`;
/** portal in TARGET → DEEP (the nested level). */
const NEST = `${TLD}14`;
/** A TARGET field ONLY HOST's list definition shows under P (not P's own config). */
const TARGET_LISTED = `${TLD}15`;
const DEEP = `${TLD}20`;
const DEEP_TEXT = `${TLD}21`;
const DEEP_FILTER = `${TLD}22`;
/** A section P does not target. */
const OTHER = `${TLD}30`;
const OTHER_TEXT = `${TLD}31`;
const OTHER_FILTER = `${TLD}32`;
/** OTHER's own portal → TARGET. Not a component of HOST (a HOST grant row for it is planted). */
const OTHER_PORTAL = `${TLD}33`;

const READER_ID = 957401;
const LISTED_ID = 957402;
const LISTED_ADMIN_ID = 957403;
const PROFILE_ID = 957411;
const PROJECT_IN = 957421;
const PROJECT_OUT = 957422;
const LANG = 'lg-nolan';
const SCOPE = 'portal_link_targets_test';

/** TARGET records: in the reader's project, outside it, and the one the lists withhold. */
const T_IN = 1;
const T_OUT = 2;
const T_WITHHELD = 3;
/** A TARGET address no record holds. */
const T_MISSING = 999;
/** HOST records: the full portal, one holding only the withheld target, an empty one, a save scratch, one holding only the out-of-project target. */
const H_FULL = 1;
const H_WITHHELD_ONLY = 2;
const H_EMPTY = 3;
const H_SAVE = 4;
const H_OUT_ONLY = 5;
/** P links the in-project target; its item 1 carries two frames (withheld, out of project). */
const H_FRAMES = 6;

const textValue = (value: string) => [{ id: 1, lang: LANG, value }];
const locator = (from: string, sectionTipo: string, sectionId: number, id = 1) => ({
	id,
	type: 'dd151',
	section_id: sectionId,
	section_tipo: sectionTipo,
	from_component_tipo: from,
});
/** A stored frame of SLOT → TARGET/`sectionId`, paired with P's item `idKey`. */
const frame = (id: number, sectionId: number, idKey: number) => ({
	id,
	type: 'dd490',
	section_id: sectionId,
	section_tipo: TARGET,
	from_component_tipo: SLOT,
	main_component_tipo: P,
	id_key: idKey,
});
const inProject = (filter: string, project: number) => [locator(filter, 'dd153', project)];

/** A request_config targeting `sections`, showing `ddoMap`. */
const configOf = (sections: string[], ddoMap: Record<string, unknown>[]) => ({
	source: {
		request_config: [
			{
				sqo: { section_tipo: [{ value: sections, source: 'section' }] },
				show: { ddo_map: ddoMap },
			},
		],
	},
});

const gatedSection = (tipo: string) => ({
	tipo,
	parent: 'test1',
	model: 'section',
	relations: [{ tipo: 'test24' }],
});

const S = situation({
	name: 'portal link targets not project scoped',
	tld: TLD,
	nodes: [
		gatedSection(HOST),
		{
			tipo: P,
			parent: HOST,
			model: 'component_portal',
			order_number: 1,
			properties: configOf(
				[TARGET],
				[
					{ tipo: TARGET_TEXT, parent: 'self', section_tipo: TARGET },
					// a nested cell pages ONE locator unless its line says otherwise
					{ tipo: NEST, parent: 'self', section_tipo: TARGET, limit: 5 },
					{ tipo: SLOT, parent: 'self', section_tipo: HOST, mode: 'edit', view: 'line' },
				],
			),
		},
		{
			tipo: SLOT,
			parent: P,
			model: 'component_dataframe',
			properties: configOf([TARGET], [{ tipo: TARGET_TEXT, parent: 'self', section_tipo: TARGET }]),
		},
		{
			tipo: SEL,
			parent: HOST,
			model: 'component_select',
			order_number: 4,
			properties: configOf([TARGET], [{ tipo: TARGET_TEXT, parent: 'self', section_tipo: TARGET }]),
		},
		{ tipo: HOST_FILTER, parent: HOST, model: 'component_filter', order_number: 2 },
		{
			tipo: HOST_LIST,
			parent: HOST,
			model: 'section_list',
			order_number: 3,
			properties: configOf(
				[HOST],
				[
					{ tipo: P, parent: 'self', section_tipo: 'self' },
					{ tipo: TARGET_TEXT, parent: P, section_tipo: TARGET },
					{ tipo: TARGET_LISTED, parent: P, section_tipo: TARGET },
				],
			),
		},
		gatedSection(TARGET),
		{ tipo: TARGET_TEXT, parent: TARGET, model: 'component_input_text', order_number: 1 },
		{ tipo: TARGET_SECRET, parent: TARGET, model: 'component_input_text', order_number: 2 },
		{ tipo: TARGET_FILTER, parent: TARGET, model: 'component_filter', order_number: 3 },
		{
			tipo: NEST,
			parent: TARGET,
			model: 'component_portal',
			order_number: 4,
			properties: configOf([DEEP], [{ tipo: DEEP_TEXT, parent: 'self', section_tipo: DEEP }]),
		},
		{ tipo: TARGET_LISTED, parent: TARGET, model: 'component_input_text', order_number: 5 },
		gatedSection(DEEP),
		{ tipo: DEEP_TEXT, parent: DEEP, model: 'component_input_text', order_number: 1 },
		{ tipo: DEEP_FILTER, parent: DEEP, model: 'component_filter', order_number: 2 },
		gatedSection(OTHER),
		{ tipo: OTHER_TEXT, parent: OTHER, model: 'component_input_text', order_number: 1 },
		{ tipo: OTHER_FILTER, parent: OTHER, model: 'component_filter', order_number: 2 },
		{
			tipo: OTHER_PORTAL,
			parent: OTHER,
			model: 'component_portal',
			order_number: 3,
			properties: configOf([TARGET], [{ tipo: TARGET_TEXT, parent: 'self', section_tipo: TARGET }]),
		},
	],
	records: [
		{
			section_tipo: TARGET,
			section_id: T_IN,
			columns: {
				string: {
					[TARGET_TEXT]: textValue('target in project'),
					[TARGET_SECRET]: textValue('secret in project'),
				},
				relation: {
					[TARGET_FILTER]: inProject(TARGET_FILTER, PROJECT_IN),
					[NEST]: [locator(NEST, DEEP, 1, 1), locator(NEST, DEEP, 2, 2)],
				},
			},
		},
		{
			section_tipo: TARGET,
			section_id: T_OUT,
			columns: {
				string: {
					[TARGET_TEXT]: textValue('target other project'),
					[TARGET_SECRET]: textValue('secret other project'),
					[TARGET_LISTED]: textValue('listed other project'),
				},
				relation: { [TARGET_FILTER]: inProject(TARGET_FILTER, PROJECT_OUT) },
			},
		},
		{
			section_tipo: TARGET,
			section_id: T_WITHHELD,
			columns: {
				string: { [TARGET_TEXT]: textValue('target withheld by list') },
				relation: { [TARGET_FILTER]: inProject(TARGET_FILTER, PROJECT_IN) },
			},
		},
		{
			section_tipo: DEEP,
			section_id: 1,
			columns: {
				string: { [DEEP_TEXT]: textValue('deep withheld by list') },
				relation: { [DEEP_FILTER]: inProject(DEEP_FILTER, PROJECT_IN) },
			},
		},
		{
			section_tipo: DEEP,
			section_id: 2,
			columns: {
				string: { [DEEP_TEXT]: textValue('deep other project') },
				relation: { [DEEP_FILTER]: inProject(DEEP_FILTER, PROJECT_OUT) },
			},
		},
		{
			section_tipo: OTHER,
			section_id: 1,
			columns: {
				string: { [OTHER_TEXT]: textValue('other section, other project') },
				relation: { [OTHER_FILTER]: inProject(OTHER_FILTER, PROJECT_OUT) },
			},
		},
		{
			section_tipo: HOST,
			section_id: H_FULL,
			columns: {
				relation: {
					[HOST_FILTER]: inProject(HOST_FILTER, PROJECT_IN),
					[P]: [
						locator(P, TARGET, T_IN, 1),
						locator(P, TARGET, T_OUT, 2),
						locator(P, TARGET, T_WITHHELD, 3),
					],
				},
			},
		},
		{
			section_tipo: HOST,
			section_id: H_WITHHELD_ONLY,
			columns: {
				relation: {
					[HOST_FILTER]: inProject(HOST_FILTER, PROJECT_IN),
					[P]: [locator(P, TARGET, T_WITHHELD, 1)],
				},
			},
		},
		{
			section_tipo: HOST,
			section_id: H_EMPTY,
			columns: { relation: { [HOST_FILTER]: inProject(HOST_FILTER, PROJECT_IN) } },
		},
		{
			section_tipo: HOST,
			section_id: H_SAVE,
			columns: { relation: { [HOST_FILTER]: inProject(HOST_FILTER, PROJECT_IN) } },
		},
		{
			section_tipo: HOST,
			section_id: H_OUT_ONLY,
			columns: {
				relation: {
					[HOST_FILTER]: inProject(HOST_FILTER, PROJECT_IN),
					[P]: [locator(P, TARGET, T_OUT, 1)],
					[SEL]: [locator(SEL, TARGET, T_OUT, 1)],
				},
			},
		},
		{
			section_tipo: HOST,
			section_id: H_FRAMES,
			columns: {
				relation: {
					[HOST_FILTER]: inProject(HOST_FILTER, PROJECT_IN),
					[P]: [locator(P, TARGET, T_IN, 1)],
					[SEL]: [locator(SEL, TARGET, T_IN, 1)],
					[SLOT]: [frame(1, T_WITHHELD, 1), frame(2, T_OUT, 1)],
				},
			},
		},
	],
});

/** One dd774 grant row. */
const grant = (id: number, sectionTipo: string, tipo: string, value: number) => ({
	id,
	tipo,
	section_tipo: sectionTipo,
	value,
});

const GRANTS = [
	grant(1, HOST, HOST, 2),
	grant(2, HOST, P, 2),
	grant(3, HOST, HOST_FILTER, 2),
	grant(4, TARGET, TARGET, 1),
	grant(5, TARGET, TARGET_TEXT, 1),
	grant(6, TARGET, TARGET_SECRET, 1),
	grant(7, TARGET, NEST, 1),
	grant(8, DEEP, DEEP, 1),
	grant(9, DEEP, DEEP_TEXT, 1),
	grant(10, OTHER, OTHER, 1),
	grant(11, OTHER, OTHER_TEXT, 1),
	grant(12, TARGET, TARGET_LISTED, 1),
	grant(13, OTHER, OTHER_PORTAL, 2),
	// PLANTED: a grant row for OTHER's portal named at HOST — no such component exists there
	grant(14, HOST, OTHER_PORTAL, 2),
	grant(15, HOST, SLOT, 2),
	grant(16, HOST, SEL, 2),
];

const yesNo = (from: string, id: number) => locator(from, 'dd64', id);

const IDENTITIES = [READER_ID, LISTED_ID, LISTED_ADMIN_ID];

function clearSecurityCaches() {
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
	clearUserFilterRecordsCache();
}

async function sweepIdentities() {
	await assertTestDatabase('portal_link_targets_native sweep');
	for (const userId of IDENTITIES) {
		await deleteMatrixRecord('matrix_users', 'dd128', userId);
		await clearTemporalScratch(userId, SCOPE);
	}
	await deleteMatrixRecord('matrix_profiles', 'dd234', PROFILE_ID);
	clearSecurityCaches();
}

/** The lists of the two LISTED identities: TARGET keeps 1 and 2, DEEP keeps 2. */
const RECORD_LIST = [
	{ id: 1, tipo: TARGET, value: [T_IN, T_OUT] },
	{ id: 2, tipo: DEEP, value: [2] },
];

async function mintUser(userId: number, admin: boolean, list: unknown[] | null) {
	await insertMatrixRecordWithExplicitId('matrix_users', 'dd128', userId, {
		string: { dd132: [{ id: 1, lang: LANG, value: `${TLD}_${userId}` }] },
		relation: {
			dd131: [yesNo('dd131', 1)],
			dd244: [yesNo('dd244', admin ? 1 : 2)],
			dd515: [yesNo('dd515', 2)],
			dd1725: [locator('dd1725', 'dd234', PROFILE_ID)],
			dd170: [locator('dd170', 'dd153', PROJECT_IN)],
		},
		...(list === null ? {} : { misc: { dd478: list } }),
	});
}

let reader: Principal;
let listed: Principal;
let listedAdmin: Principal;
let root: Principal;

beforeAll(async () => {
	await assertTestDatabase('portal_link_targets_native');
	await sweepIdentities();
	await ensureSituation(S);
	await insertMatrixRecordWithExplicitId('matrix_profiles', 'dd234', PROFILE_ID, {
		string: { dd237: [{ id: 1, lang: 'lg-eng', value: `${TLD} profile` }] },
		misc: { dd774: GRANTS },
	});
	await mintUser(READER_ID, false, null);
	await mintUser(LISTED_ID, false, RECORD_LIST);
	await mintUser(LISTED_ADMIN_ID, true, RECORD_LIST);
	clearSecurityCaches();
	reader = await resolvePrincipal(READER_ID);
	listed = await resolvePrincipal(LISTED_ID);
	listedAdmin = await resolvePrincipal(LISTED_ADMIN_ID);
	root = await resolvePrincipal(-1);
}, 60000);

afterAll(async () => {
	await sweepIdentities();
	expect(await dropSituation(S)).toBe(0);
	const tipos = S.nodes.map((node) => node.tipo);
	for (const tipo of tipos) await sweepActivityRows(tipo);
	let activityResidue = 0;
	for (const tipo of tipos) activityResidue += await countActivityRows(tipo);
	expect(activityResidue).toBe(0);
});

interface Item {
	typo?: unknown;
	tipo?: unknown;
	section_tipo?: unknown;
	section_id?: unknown;
	mode?: unknown;
	entries?: unknown;
	pagination?: { total?: unknown };
}

interface Answer {
	status: number;
	items: Item[];
	errorCode: string | null;
	constraint: unknown;
}

function contextFor(principal: Principal) {
	const token = createSession(
		principal.userId,
		`${TLD}_${principal.userId}`,
		principal.userId === -1,
	);
	const session = getSession(token);
	return {
		requestId: 'portal-link-targets',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal,
	};
}

async function send(rqo: Record<string, unknown>, principal: Principal): Promise<Answer> {
	clearSecurityCaches();
	const result = await dispatchRqo(structuredClone(rqo) as never, contextFor(principal) as never);
	const body = result.body as {
		data?: { data?: Item[] };
		error?: { code?: string; details?: { constraint?: unknown } };
	};
	return {
		status: result.status,
		items: (body.data?.data ?? []).filter((item) => item.typo !== 'sections'),
		errorCode: body.error?.code ?? null,
		constraint: body.error?.details?.constraint ?? null,
	};
}

const componentSource = (hostId: number | string, extra: Record<string, unknown> = {}) => ({
	typo: 'source',
	type: 'component',
	model: 'component_portal',
	tipo: P,
	section_tipo: HOST,
	section_id: hostId,
	mode: 'edit',
	view: 'line',
	lang: LANG,
	...extra,
});

/** The portal refresh as the client sends it. */
const getDataRqo = (hostId: number) => ({
	action: 'read',
	dd_api: 'dd_core_api',
	prevent_lock: true,
	source: componentSource(hostId, { action: 'get_data' }),
	sqo: {
		section_tipo: [TARGET],
		limit: 10,
		offset: 0,
		filter_by_locators: [{ section_tipo: HOST, section_id: hostId }],
	},
});

/** The section read of HOST/`hostId` in `mode`. */
const sectionReadRqo = (hostId: number, mode = 'edit', show?: Record<string, unknown>[]) => ({
	action: 'read',
	dd_api: 'dd_core_api',
	prevent_lock: true,
	options: {},
	...(show === undefined ? {} : { show: { ddo_map: show } }),
	source: {
		typo: 'source',
		model: 'section',
		tipo: HOST,
		section_tipo: HOST,
		action: 'search',
		mode,
		lang: LANG,
		session_save: false,
	},
	sqo: {
		section_tipo: [HOST],
		limit: 1,
		offset: 0,
		filter_by_locators: [{ section_tipo: HOST, section_id: String(hostId) }],
	},
});

/** The search-panel chip resolution of `picks`. */
const resolveDataRqo = (
	picks: unknown[],
	extra: Record<string, unknown> = {},
	sourceExtra: Record<string, unknown> = {},
) => ({
	action: 'read',
	dd_api: 'dd_core_api',
	prevent_lock: true,
	source: componentSource('search_1', {
		mode: 'search',
		action: 'resolve_data',
		value: picks,
		...sourceExtra,
	}),
	...extra,
});

const saveRqo = (hostId: number, changedData: Record<string, unknown>[]) => ({
	action: 'save',
	dd_api: 'dd_core_api',
	prevent_lock: true,
	source: componentSource(String(hostId), { action: null }),
	data: {
		section_id: String(hostId),
		section_tipo: HOST,
		tipo: P,
		lang: LANG,
		from_component_tipo: P,
		changed_data: changedData,
	},
});

const pick = (sectionTipo: string, sectionId: number) => ({
	type: 'dd151',
	section_tipo: sectionTipo,
	section_id: String(sectionId),
});

type Entry = Record<string, unknown>;

/** The portal's own item of an answer (the HOST-side one of `tipo`). */
function portalItem(answer: Answer, tipo = P): Item {
	const item = answer.items.find((entry) => entry.tipo === tipo && entry.section_tipo === HOST);
	if (item === undefined) throw new Error(`no ${tipo} item in the answer (${answer.errorCode})`);
	return item;
}

const entriesOf = (item: Item): Entry[] => (Array.isArray(item.entries) ? item.entries : []);
const entryOf = (item: Item, sectionId: number): Entry | undefined =>
	entriesOf(item).find((entry) => Number(entry.section_id) === sectionId);
const idsOf = (item: Item): number[] => entriesOf(item).map((entry) => Number(entry.section_id));

/** Every text value the answer carries for `tipo`. */
function textsOf(answer: Answer, tipo: string): string[] {
	return answer.items
		.filter((item) => item.tipo === tipo)
		.flatMap((item) => entriesOf(item).map((entry) => String(entry.value)))
		.sort();
}

/** The whole answer as text — what a withheld value must never appear in. */
const wire = (answer: Answer): string => JSON.stringify(answer.items);

/** The locators HOST/`hostId` stores under P. */
async function storedLocators(hostId: number): Promise<Entry[]> {
	const rows = (await sql.unsafe(
		'SELECT relation->$3 AS value FROM matrix_test WHERE section_tipo = $1 AND section_id = $2',
		[HOST, hostId, P],
	)) as { value: Entry[] | null }[];
	return rows[0]?.value ?? [];
}

describe('the fixture is non-degenerate', () => {
	test('grants, project scope and lists are what the cases rely on', async () => {
		clearSecurityCaches();
		expect(reader).toMatchObject({ isGlobalAdmin: false });
		expect(listed).toMatchObject({ isGlobalAdmin: false });
		expect(listedAdmin).toMatchObject({ isGlobalAdmin: true });
		expect(await getPermissions(reader, HOST, P)).toBe(2);
		expect(await getPermissions(reader, TARGET, TARGET_SECRET)).toBe(1);
		expect(await isRecordInScope(HOST, H_FULL, reader)).toBe(true);
		expect(await isRecordInScope(TARGET, T_IN, reader)).toBe(true);
		// the project boundary is real: the reader cannot OPEN these
		expect(await principalCanAccessRecord(TARGET, T_OUT, reader)).toBe(false);
		expect(await principalCanAccessRecord(DEEP, 2, reader)).toBe(false);
		expect(await principalCanAccessRecord(OTHER, 1, reader)).toBe(false);
		// the lists are real: withheld for the non-admin and for the admin
		expect(await principalCanAccessRecord(TARGET, T_WITHHELD, reader)).toBe(true);
		expect(await principalCanAccessRecord(TARGET, T_WITHHELD, listed)).toBe(false);
		expect(await principalCanAccessRecord(TARGET, T_WITHHELD, listedAdmin)).toBe(false);
		expect(await principalCanAccessRecord(TARGET, T_OUT, listedAdmin)).toBe(true);
	});
});

describe('2 — a portal shows its targets whatever their project; the dd478 list is a hard limit', () => {
	test('CONTROL: a reader with no list sees every target, the out-of-project ones included', async () => {
		for (const rqo of [sectionReadRqo(H_FULL), getDataRqo(H_FULL)]) {
			const answer = await send(rqo, reader);
			expect(answer.errorCode).toBeNull();
			const item = portalItem(answer);
			expect(idsOf(item)).toEqual([T_IN, T_OUT, T_WITHHELD]);
			expect(entriesOf(item).some((entry) => 'existence_only' in entry)).toBe(false);
			expect(textsOf(answer, TARGET_TEXT)).toEqual([
				'target in project',
				'target other project',
				'target withheld by list',
			]);
			// the nested portal resolves too, its out-of-project target included
			expect(textsOf(answer, DEEP_TEXT)).toEqual(['deep other project', 'deep withheld by list']);
		}
	});

	for (const [name, who] of [
		['a non-admin', () => listed],
		['a global admin', () => listedAdmin],
	] as const) {
		test(`${name} with a list: the withheld record's content is never emitted (section edit read + get_data)`, async () => {
			for (const rqo of [sectionReadRqo(H_FULL), getDataRqo(H_FULL)]) {
				const answer = await send(rqo, who());
				expect(answer.errorCode).toBeNull();
				const item = portalItem(answer);
				// the locator stays, marked; the count is the stored count
				expect(idsOf(item)).toEqual([T_IN, T_OUT, T_WITHHELD]);
				expect(item.pagination?.total).toBe(3);
				expect(entryOf(item, T_WITHHELD)?.existence_only).toBe(true);
				expect(entryOf(item, T_IN)?.existence_only).toBeUndefined();
				expect(entryOf(item, T_OUT)?.existence_only).toBeUndefined();
				// content: the two others, never the withheld one — at any depth
				expect(textsOf(answer, TARGET_TEXT)).toEqual(['target in project', 'target other project']);
				expect(wire(answer)).not.toContain('target withheld by list');
				expect(wire(answer)).not.toContain('deep withheld by list');
				expect(textsOf(answer, DEEP_TEXT)).toEqual(['deep other project']);
				expect(
					answer.items.some(
						(entry) => entry.section_tipo === TARGET && Number(entry.section_id) === T_WITHHELD,
					),
				).toBe(false);
			}
		});
	}

	test('the nested portal keeps the withheld locator as an existence-only entry', async () => {
		const answer = await send(sectionReadRqo(H_FULL), listed);
		const nested = answer.items.find((item) => item.tipo === NEST);
		expect(nested).toBeDefined();
		const entries = entriesOf(nested as Item);
		expect(entries.map((entry) => Number(entry.section_id))).toEqual([1, 2]);
		expect(entries[0]?.existence_only).toBe(true);
		expect(entries[1]?.existence_only).toBeUndefined();
		expect((nested as Item).pagination?.total).toBe(2);
	});

	test('LIST read: the withheld record of a list cell emits no content', async () => {
		const control = await send(sectionReadRqo(H_WITHHELD_ONLY, 'list'), reader);
		expect(textsOf(control, TARGET_TEXT)).toEqual(['target withheld by list']);
		for (const who of [listed, listedAdmin]) {
			const answer = await send(sectionReadRqo(H_WITHHELD_ONLY, 'list'), who);
			expect(answer.errorCode).toBeNull();
			const item = portalItem(answer);
			expect(idsOf(item)).toEqual([T_WITHHELD]);
			expect(entryOf(item, T_WITHHELD)?.existence_only).toBe(true);
			expect(wire(answer)).not.toContain('target withheld by list');
		}
	});
});

describe('4 — the open marker: which rows this user may not open', () => {
	test('a non-admin edit read stamps target_openable:false on the out-of-project row only', async () => {
		for (const rqo of [sectionReadRqo(H_FULL), getDataRqo(H_FULL)]) {
			const item = portalItem(await send(rqo, reader));
			expect(entryOf(item, T_OUT)?.target_openable).toBe(false);
			expect('target_openable' in (entryOf(item, T_IN) ?? {})).toBe(false);
			expect('target_openable' in (entryOf(item, T_WITHHELD) ?? {})).toBe(false);
		}
	});

	test('a withheld row is existence only, not doubly marked', async () => {
		const item = portalItem(await send(getDataRqo(H_FULL), listed));
		expect(entryOf(item, T_WITHHELD)).toMatchObject({ existence_only: true });
		expect('target_openable' in (entryOf(item, T_WITHHELD) ?? {})).toBe(false);
		expect(entryOf(item, T_OUT)?.target_openable).toBe(false);
	});

	test('CONTROL: an admin and a list-mode read carry no marker', async () => {
		for (const who of [root, listedAdmin]) {
			const item = portalItem(await send(getDataRqo(H_FULL), who));
			expect(entriesOf(item).some((entry) => 'target_openable' in entry)).toBe(false);
		}
		// a LIST cell offers no opener: the out-of-project row is shown, unmarked
		const answer = await send(sectionReadRqo(H_OUT_ONLY, 'list'), reader);
		expect(idsOf(portalItem(answer))).toEqual([T_OUT]);
		expect(textsOf(answer, TARGET_TEXT)).toEqual(['target other project']);
		expect(wire(answer)).not.toContain('target_openable');
		// and the same row's EDIT read is marked (the control is not vacuous)
		const edit = portalItem(await send(getDataRqo(H_OUT_ONLY), reader));
		expect(entryOf(edit, T_OUT)?.target_openable).toBe(false);
	});
});

describe('3 — the save door', () => {
	test('a link to a record OUTSIDE the user’s projects is stored', async () => {
		const answer = await send(
			saveRqo(H_SAVE, [{ action: 'insert', id: null, value: pick(TARGET, T_OUT) }]),
			reader,
		);
		expect(answer.errorCode).toBeNull();
		const stored = await storedLocators(H_SAVE);
		expect(stored.map((entry) => Number(entry.section_id))).toEqual([T_OUT]);
		// the echo is an edit read: the new row arrives already marked
		expect(entryOf(portalItem(answer), T_OUT)?.target_openable).toBe(false);
	});

	test('a NET-NEW pick the list withholds is refused — the same for a record that does not exist', async () => {
		for (const who of [listed, listedAdmin]) {
			const before = await storedLocators(H_EMPTY);
			const real = await send(
				saveRqo(H_EMPTY, [{ action: 'insert', id: null, value: pick(TARGET, T_WITHHELD) }]),
				who,
			);
			const missing = await send(
				saveRqo(H_EMPTY, [{ action: 'insert', id: null, value: pick(TARGET, T_MISSING) }]),
				who,
			);
			expect(real.errorCode).toBe('relation.insert_refused');
			expect(real.constraint).toBe('record_not_listed');
			// no existence oracle: the two refusals are indistinguishable
			expect([missing.status, missing.errorCode, missing.constraint]).toEqual([
				real.status,
				real.errorCode,
				real.constraint,
			]);
			expect(await storedLocators(H_EMPTY)).toEqual(before);
		}
	});

	test('CONTROL: a user with a list links a listed record; one without a list links a missing one', async () => {
		const listedPick = await send(
			saveRqo(H_EMPTY, [{ action: 'insert', id: null, value: pick(TARGET, T_OUT) }]),
			listed,
		);
		expect(listedPick.errorCode).toBeNull();
		const dangling = await send(
			saveRqo(H_EMPTY, [{ action: 'insert', id: null, value: pick(TARGET, T_MISSING) }]),
			reader,
		);
		expect(dangling.errorCode).toBeNull();
		const stored = (await storedLocators(H_EMPTY)).map((entry) => Number(entry.section_id));
		expect(stored).toEqual([T_OUT, T_MISSING]);
	});

	test('a STORED withheld locator is neither refused nor removed, and no marker is ever stored', async () => {
		// the listed user re-saves the whole portal exactly as it was served:
		// existence_only on the withheld row, target_openable on the other
		const served = entriesOf(portalItem(await send(getDataRqo(H_FULL), listed)));
		expect(served.some((entry) => entry.existence_only === true)).toBe(true);
		expect(served.some((entry) => entry.target_openable === false)).toBe(true);
		const answer = await send(
			saveRqo(H_FULL, [{ action: 'set_data', id: null, value: served }]),
			listed,
		);
		expect(answer.errorCode).toBeNull();
		const stored = await storedLocators(H_FULL);
		expect(stored.map((entry) => Number(entry.section_id))).toEqual([T_IN, T_OUT, T_WITHHELD]);
		for (const entry of stored) {
			expect(Object.keys(entry)).not.toContain('existence_only');
			expect(Object.keys(entry)).not.toContain('target_openable');
			expect(Object.keys(entry)).not.toContain('paginated_key');
		}
	});

	test('a marker sent on a NEW pick is not stored either', async () => {
		const answer = await send(
			saveRqo(H_SAVE, [
				{
					action: 'insert',
					id: null,
					value: { ...pick(TARGET, T_IN), target_openable: false, existence_only: true },
				},
			]),
			reader,
		);
		expect(answer.errorCode).toBeNull();
		const stored = await storedLocators(H_SAVE);
		expect(stored.map((entry) => Number(entry.section_id))).toContain(T_IN);
		expect(JSON.stringify(stored)).not.toContain('target_openable');
		expect(JSON.stringify(stored)).not.toContain('existence_only');
	});
});

describe('1 — picked values: search chips and an unsaved form', () => {
	test('a chip in the link’s target section resolves outside the reader’s projects', async () => {
		const answer = await send(resolveDataRqo([pick(TARGET, T_IN), pick(TARGET, T_OUT)]), reader);
		expect(answer.errorCode).toBeNull();
		expect(idsOf(portalItem(answer))).toEqual([T_IN, T_OUT]);
		expect(textsOf(answer, TARGET_TEXT)).toEqual(['target in project', 'target other project']);
		// a search chip is no opener: never marked
		expect(wire(answer)).not.toContain('target_openable');
	});

	test('a locator into a section the link does NOT target keeps the full record rule', async () => {
		const answer = await send(resolveDataRqo([pick(OTHER, 1), pick(TARGET, T_IN)]), reader);
		expect(answer.errorCode).toBeNull();
		expect(entriesOf(portalItem(answer)).map((entry) => entry.section_tipo)).toEqual([TARGET]);
		expect(wire(answer)).not.toContain('other section, other project');
	});

	test('a chip the list withholds is dropped — non-admin and global admin', async () => {
		for (const who of [listed, listedAdmin]) {
			const answer = await send(
				resolveDataRqo([pick(TARGET, T_WITHHELD), pick(TARGET, T_OUT)]),
				who,
			);
			expect(answer.errorCode).toBeNull();
			expect(idsOf(portalItem(answer))).toEqual([T_OUT]);
			expect(wire(answer)).not.toContain('target withheld by list');
		}
	});

	test('a client show naming a field outside the link’s config lifts nothing', async () => {
		const widened = {
			show: { ddo_map: [{ tipo: TARGET_SECRET, parent: P, section_tipo: TARGET }] },
		};
		const answer = await send(
			resolveDataRqo([pick(TARGET, T_IN), pick(TARGET, T_OUT)], widened),
			reader,
		);
		// the out-of-project record's field is never revealed, whatever the door answers
		expect(wire(answer)).not.toContain('secret other project');
		expect(idsOf(portalItem(answer))).toEqual([T_IN]);
	});

	test('CONTROL: a client show repeating the link’s own fields still lifts', async () => {
		const own = { show: { ddo_map: [{ tipo: TARGET_TEXT, parent: P, section_tipo: TARGET }] } };
		const answer = await send(
			resolveDataRqo([pick(TARGET, T_IN), pick(TARGET, T_OUT)], own),
			reader,
		);
		expect(answer.errorCode).toBeNull();
		expect(idsOf(portalItem(answer))).toEqual([T_IN, T_OUT]);
	});

	test('an unsaved form: the staged pick is echoed, marked, and read back from the scratch', async () => {
		await clearTemporalScratch(READER_ID, SCOPE);
		const temporal = { is_temporal: true, temporal_scope: SCOPE };
		const saved = await send(
			{
				action: 'save',
				dd_api: 'dd_core_api',
				source: componentSource(1, temporal),
				data: {
					changed_data: [{ action: 'insert', id: null, value: pick(TARGET, T_OUT) }],
					entries: [],
				},
			},
			reader,
		);
		expect(saved.errorCode).toBeNull();
		expect(idsOf(portalItem(saved))).toEqual([T_OUT]);
		expect(textsOf(saved, TARGET_TEXT)).toEqual(['target other project']);
		// what an unsaved row shows: its data, and no opener
		expect(entryOf(portalItem(saved), T_OUT)?.target_openable).toBe(false);

		const read = await send(
			{
				action: 'read',
				dd_api: 'dd_core_api',
				source: componentSource(1, { ...temporal, action: 'get_data' }),
			},
			reader,
		);
		expect(read.errorCode).toBeNull();
		expect(idsOf(portalItem(read))).toEqual([T_OUT]);
		expect(textsOf(read, TARGET_TEXT)).toEqual(['target other project']);
		expect(entryOf(portalItem(read), T_OUT)?.target_openable).toBe(false);
		await clearTemporalScratch(READER_ID, SCOPE);
	});
});

/** A client column line (what the client echoes back in `show`). */
const column = (tipo: string, sectionTipo: string, parent: string) => ({
	tipo,
	section_tipo: sectionTipo,
	parent,
	mode: 'list',
});

describe('5 — a field ONLY THE CLIENT named is not the link’s to show outside the projects', () => {
	/** HOST's own list map, as the client echoes it. */
	const SERVER_COLUMNS = [
		column(P, HOST, HOST),
		column(TARGET_TEXT, TARGET, P),
		column(TARGET_LISTED, TARGET, P),
	];
	const FORGED_COLUMNS = [...SERVER_COLUMNS, column(TARGET_SECRET, TARGET, P)];

	test('section list + edit read: the added field is served for the in-project target only', async () => {
		// (a client column line pages ONE locator: each target is asked on its own host)
		for (const mode of ['list', 'edit']) {
			const inside = await send(sectionReadRqo(H_FULL, mode, FORGED_COLUMNS), reader);
			expect(inside.errorCode).toBeNull();
			expect(textsOf(inside, TARGET_SECRET)).toEqual(['secret in project']);
			const outside = await send(sectionReadRqo(H_OUT_ONLY, mode, FORGED_COLUMNS), reader);
			expect(outside.errorCode).toBeNull();
			// NOT VACUOUS: the read was served, with the link's own field
			expect(textsOf(outside, TARGET_TEXT)).toEqual(['target other project']);
			expect(textsOf(outside, TARGET_SECRET)).toEqual([]);
			expect(wire(outside)).not.toContain('secret other project');
		}
	});

	test('the portal’s own get_data with an added field: the same', async () => {
		const forged = {
			...getDataRqo(H_FULL),
			show: { ddo_map: [column(TARGET_TEXT, TARGET, P), column(TARGET_SECRET, TARGET, P)] },
		};
		const answer = await send(forged, reader);
		expect(answer.errorCode).toBeNull();
		expect(textsOf(answer, TARGET_TEXT)).toContain('target other project');
		expect(textsOf(answer, TARGET_SECRET)).toEqual(['secret in project']);
		expect(wire(answer)).not.toContain('secret other project');
	});

	test('CONTROL: root is served the added field for every target', async () => {
		const answer = await send(sectionReadRqo(H_OUT_ONLY, 'edit', FORGED_COLUMNS), root);
		expect(textsOf(answer, TARGET_SECRET)).toEqual(['secret other project']);
	});

	test('a field the HOST’s own list definition shows resolves outside the projects — client echo or not', async () => {
		// TARGET_LISTED is in no config of P: only HOST's list definition names it.
		const derived = await send(sectionReadRqo(H_OUT_ONLY, 'list'), reader);
		expect(textsOf(derived, TARGET_LISTED)).toEqual(['listed other project']);
		// the client echoes the server's map back on every list read
		const echoed = await send(sectionReadRqo(H_OUT_ONLY, 'list', SERVER_COLUMNS), reader);
		expect(echoed.errorCode).toBeNull();
		expect(textsOf(echoed, TARGET_LISTED)).toEqual(['listed other project']);
		expect(textsOf(echoed, TARGET_TEXT)).toEqual(['target other project']);
	});
});

describe('6 — a component that is not of the section lifts nothing', () => {
	const asOtherPortal = { tipo: OTHER_PORTAL };
	const otherPick = (sectionId: number) => ({ ...pick(TARGET, sectionId) });

	test('the planted grant is real, and the component is not HOST’s', async () => {
		clearSecurityCaches();
		expect(await getPermissions(reader, HOST, OTHER_PORTAL)).toBe(2);
	});

	test('resolve_data chips named at HOST: the in-project pick only', async () => {
		const answer = await send(
			resolveDataRqo([otherPick(T_IN), otherPick(T_OUT)], {}, asOtherPortal),
			reader,
		);
		expect(wire(answer)).not.toContain('target other project');
		// CONTROL in the same answer: the full record rule still serves the in-project pick
		const item = answer.items.find((entry) => entry.tipo === OTHER_PORTAL);
		expect(item === undefined ? [] : idsOf(item)).toEqual([T_IN]);
	});

	test('an unsaved form named at HOST echoes nothing of the out-of-project pick', async () => {
		await clearTemporalScratch(READER_ID, SCOPE);
		const temporal = { is_temporal: true, temporal_scope: SCOPE, ...asOtherPortal };
		const saved = await send(
			{
				action: 'save',
				dd_api: 'dd_core_api',
				source: componentSource(1, temporal),
				data: {
					changed_data: [{ action: 'insert', id: null, value: otherPick(T_OUT) }],
					entries: [],
				},
			},
			reader,
		);
		const read = await send(
			{
				action: 'read',
				dd_api: 'dd_core_api',
				source: componentSource(1, { ...temporal, action: 'get_data' }),
			},
			reader,
		);
		expect(wire(saved)).not.toContain('target other project');
		expect(wire(read)).not.toContain('target other project');
		await clearTemporalScratch(READER_ID, SCOPE);
	});
});

describe('7 — dataframe frames: the dd478 list withholds a frame’s target, the frame stays', () => {
	const frameItem = (answer: Answer): Item => portalItem(answer, SLOT);

	test('CONTROL: a reader with no list sees both frames and their content', async () => {
		for (const rqo of [sectionReadRqo(H_FRAMES), getDataRqo(H_FRAMES)]) {
			const answer = await send(rqo, reader);
			expect(answer.errorCode).toBeNull();
			expect(idsOf(frameItem(answer))).toEqual([T_WITHHELD, T_OUT]);
			expect(entriesOf(frameItem(answer)).some((entry) => 'existence_only' in entry)).toBe(false);
			expect(textsOf(answer, TARGET_TEXT)).toEqual([
				'target in project',
				'target other project',
				'target withheld by list',
			]);
		}
	});

	for (const [name, who] of [
		['a non-admin', () => listed],
		['a global admin', () => listedAdmin],
	] as const) {
		test(`${name} with a list: the withheld frame is existence only, its content never emitted`, async () => {
			for (const rqo of [sectionReadRqo(H_FRAMES), getDataRqo(H_FRAMES)]) {
				const answer = await send(rqo, who());
				expect(answer.errorCode).toBeNull();
				const item = frameItem(answer);
				// the frame stays (a save must not drop it), marked; the count is the stored count
				expect(idsOf(item)).toEqual([T_WITHHELD, T_OUT]);
				expect(item.pagination?.total).toBe(2);
				expect(entryOf(item, T_WITHHELD)?.existence_only).toBe(true);
				expect(entryOf(item, T_OUT)?.existence_only).toBeUndefined();
				expect(textsOf(answer, TARGET_TEXT)).toEqual(['target in project', 'target other project']);
				expect(wire(answer)).not.toContain('target withheld by list');
			}
		});
	}

	test('a frame is a portal on the client: its out-of-project row carries the open marker', async () => {
		const item = frameItem(await send(getDataRqo(H_FRAMES), reader));
		expect(entryOf(item, T_OUT)?.target_openable).toBe(false);
		expect('target_openable' in (entryOf(item, T_WITHHELD) ?? {})).toBe(false);
		const asRoot = frameItem(await send(getDataRqo(H_FRAMES), root));
		expect(entriesOf(asRoot).some((entry) => 'target_openable' in entry)).toBe(false);
	});
});

describe('8 — component_select: the pen is offered only for a record the reader may open', () => {
	const selectRead = (hostId: number, mode = 'edit') => ({
		action: 'read',
		dd_api: 'dd_core_api',
		prevent_lock: true,
		source: componentSource(hostId, {
			tipo: SEL,
			model: 'component_select',
			action: 'get_data',
			mode,
			view: 'default',
		}),
	});
	const selectItem = (answer: Answer): Item => portalItem(answer, SEL);

	test('edit read: the stored out-of-project value is marked, the in-project one is not', async () => {
		for (const read of [selectRead, (id: number) => sectionReadRqo(id)]) {
			const outside = selectItem(await send(read(H_OUT_ONLY), reader));
			expect(idsOf(outside)).toEqual([T_OUT]);
			expect(entryOf(outside, T_OUT)?.target_openable).toBe(false);
			const inside = selectItem(await send(read(H_FRAMES), reader));
			expect(idsOf(inside)).toEqual([T_IN]);
			expect('target_openable' in (entryOf(inside, T_IN) ?? {})).toBe(false);
		}
	});

	test('the verdict is on the stored value, never on the (shared) option list', async () => {
		const answer = await send(selectRead(H_OUT_ONLY), reader);
		const datalist = (selectItem(answer) as { datalist?: unknown[] }).datalist ?? [];
		expect(datalist.length).toBeGreaterThan(0);
		expect(JSON.stringify(datalist)).not.toContain('target_openable');
		// and a reader who may open the record, asking right after, is not marked
		const asRoot = selectItem(await send(selectRead(H_OUT_ONLY), root));
		expect(idsOf(asRoot)).toEqual([T_OUT]);
		expect(JSON.stringify(asRoot)).not.toContain('target_openable');
	});

	test('the marker is never stored: the served value saved back is the bare locator', async () => {
		const served = entriesOf(selectItem(await send(selectRead(H_OUT_ONLY), reader)));
		expect(served[0]?.target_openable).toBe(false);
		const saved = await send(
			{
				action: 'save',
				dd_api: 'dd_core_api',
				prevent_lock: true,
				source: componentSource(String(H_OUT_ONLY), {
					tipo: SEL,
					model: 'component_select',
					action: null,
				}),
				data: {
					section_id: String(H_OUT_ONLY),
					section_tipo: HOST,
					tipo: SEL,
					lang: LANG,
					from_component_tipo: SEL,
					changed_data: [{ action: 'set_data', id: null, value: served }],
				},
			},
			reader,
		);
		expect(saved.errorCode).toBeNull();
		const rows = (await sql.unsafe(
			'SELECT relation->$3 AS value FROM matrix_test WHERE section_tipo = $1 AND section_id = $2',
			[HOST, H_OUT_ONLY, SEL],
		)) as { value: Entry[] | null }[];
		const stored = rows[0]?.value ?? [];
		expect(stored.map((entry) => Number(entry.section_id))).toEqual([T_OUT]);
		expect(JSON.stringify(stored)).not.toContain('target_openable');
	});
});
