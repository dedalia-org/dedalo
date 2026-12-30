/**
 * THE TREE PICKER OF A LINK SHOWS ITS TARGETS WHATEVER THEIR PROJECT — and
 * nothing else changes (owner ruling 2026-12-30,
 * WC-2026-12-30-link-targets-not-project-scoped: one rule for every link, the
 * one whose picker is the thesaurus tree included).
 *
 * WHAT THIS GATE IS FOR. A component whose picker is the tree must let its
 * writer browse, search and pick a term of another project when the thesaurus
 * section is project-gated. The lift lives inside the picker scope the server
 * verifies (area/read.ts resolvePickerCaller → pickerLinkSections), for that
 * link's target sections, for what a picker node shows.
 *
 * OUTCOMES pinned:
 *  1. UNDER THE VERIFIED PICKER: the boot lists the root of another project,
 *     get_node_data opens it with its term, a children page holds the children
 *     of another project (and pages through them: every position served once,
 *     total unchanged), an ancestor of another project is a node, not a
 *     withheld slot, and the term search finds them;
 *  2. NOT LIFTED: a plain tree (no caller), a caller without its chain, a
 *     forged pair, a read-only picker, a section the link does not target, a
 *     search that filters on a field the picker does not show;
 *  3. dd478 removes a record under the picker too, for a user and a global admin;
 *  4. a node the caller sees only through the link carries no add / delete
 *     affordance, the record itself stays unopenable (the full rule) and the
 *     tree WRITE door still refuses it as a parent.
 *
 * SITUATION: `zzpkl` — two project-gated thesaurus sections (THES the link's
 * target, OTHER not), a host section whose portal declares view:'tree' over
 * THES; hierarchy rows, one profile and three users minted by the allocator
 * and swept by tag.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import {
	deleteMatrixRecord,
	insertMatrixRecordWithCounter,
} from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearUserFilterRecordsCache } from '../../src/core/security/filter_records.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	getPermissions,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { principalCanAccessRecord } from '../../src/core/security/record_scope.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const TLD = 'zzpkl';
/** One thesaurus section's tipos, numbered from `base`. */
const thesaurus = (base: number) => ({
	section: `${TLD}${base}`,
	term: `${TLD}${base + 1}`,
	parent: `${TLD}${base + 2}`,
	children: `${TLD}${base + 3}`,
	order: `${TLD}${base + 4}`,
	map: `${TLD}${base + 5}`,
	filter: `${TLD}${base + 6}`,
	list: `${TLD}${base + 7}`,
	secret: `${TLD}${base + 8}`,
	buttonNew: `${TLD}${base + 9}`,
	buttonDelete: `${TLD}${base + 10}`,
});
const THES = thesaurus(1); // the picker link's target
const OTHER = thesaurus(20); // a thesaurus the link does NOT target
const HOST = `${TLD}40`;
const PICKER = `${TLD}41`; // portal, view:'tree', → THES, written by the user
const READ_PICKER = `${TLD}42`; // the same, held at READ only
const LIST_LINK = `${TLD}43`; // → THES, written, but no tree view (no picker)
const HOST_FILTER = `${TLD}44`;
const FOREIGN_HOST = `${TLD}45`; // a section PICKER is not a component of
const FILTER_PICKER = `${TLD}46`; // a picker whose config FILTERS by the secret it does not show

const AREA = 'dd100';
const MY_PROJECT = 1;
const FOREIGN_PROJECT = 2;

// THES records. `out` = of the other project.
const ROOT_IN = 1;
const ROOT_OUT = 2;
const UNDER_OUT = 3; // out, child of ROOT_OUT: its ancestor is out too
const CHILD_OUT_A = 4; // out, child of ROOT_IN
const CHILD_IN = 5; // mine, child of ROOT_IN
const CHILD_OUT_B = 6; // out, child of ROOT_IN — the one the dd478 list leaves out
const LISTED_IDS = [ROOT_IN, ROOT_OUT, UNDER_OUT, CHILD_OUT_A, CHILD_IN];

const locator = (from: string, sectionTipo: string, sectionId: number, type = 'dd151') => ({
	id: 1,
	type,
	section_id: sectionId,
	section_tipo: sectionTipo,
	from_component_tipo: from,
});

type Thesaurus = ReturnType<typeof thesaurus>;

const selfConfig = (term: string) => ({
	source: {
		records_mode: 'list',
		request_config: [
			{
				sqo: { section_tipo: [{ source: 'self' }] },
				show: { ddo_map: [{ tipo: term, parent: 'self', section_tipo: 'self' }] },
			},
		],
	},
});

function thesaurusNodes(t: Thesaurus, label: string) {
	return [
		{ tipo: t.section, parent: 'test1', model: 'section', term: { 'lg-eng': `zzpkl ${label}` } },
		{ tipo: t.term, parent: t.section, model: 'component_input_text', order_number: 1 },
		{
			tipo: t.parent,
			parent: t.section,
			model: 'component_relation_parent',
			relations: [{ tipo: t.children }],
			properties: selfConfig(t.term),
			order_number: 2,
		},
		{
			tipo: t.children,
			parent: t.section,
			model: 'component_relation_children',
			relations: [{ tipo: t.parent }],
			properties: selfConfig(t.term),
			order_number: 3,
		},
		{ tipo: t.order, parent: t.section, model: 'component_number', order_number: 4 },
		{
			tipo: t.map,
			parent: t.section,
			model: 'section_map',
			order_number: 5,
			properties: {
				thesaurus: { term: t.term, parent: t.parent, children: t.children, order: t.order },
			},
		},
		{ tipo: t.filter, parent: t.section, model: 'component_filter', order_number: 6 },
		{
			tipo: t.list,
			parent: t.section,
			model: 'section_list_thesaurus',
			order_number: 7,
			properties: {
				show: {
					ddo_map: [
						{ tipo: t.term, type: 'term' },
						{ tipo: t.children, type: 'link_children' },
						// a field of the record the picker link does NOT show
						{ tipo: t.secret, type: 'note' },
					],
				},
			},
		},
		{ tipo: t.secret, parent: t.section, model: 'component_input_text', order_number: 8 },
		{ tipo: t.buttonNew, parent: t.section, model: 'button_new', order_number: 9 },
		{ tipo: t.buttonDelete, parent: t.section, model: 'button_delete', order_number: 10 },
	];
}

function termRecord(t: Thesaurus, id: number, project: number, parentId?: number) {
	return {
		section_tipo: t.section,
		section_id: id,
		columns: {
			string: {
				[t.term]: [{ id: 1, lang: 'lg-nolan', value: `zzpkl term ${id}` }],
				[t.secret]: [{ id: 1, lang: 'lg-nolan', value: `zzpklsecret ${id}` }],
			},
			relation: {
				[t.filter]: [locator(t.filter, 'dd153', project)],
				...(parentId === undefined
					? {}
					: { [t.parent]: [locator(t.parent, t.section, parentId, 'dd47')] }),
			},
			number: { [t.order]: [{ id: 1, value: id }] },
		},
	};
}

const treeLink = (view?: string, sqo: object = {}) => ({
	...(view === undefined ? {} : { view }),
	source: {
		request_config: [
			{
				sqo: { section_tipo: [{ value: [THES.section], source: 'section' }], ...sqo },
				show: { ddo_map: [{ tipo: THES.term, parent: 'self', section_tipo: 'self' }] },
			},
		],
	},
});

const SITUATION = situation({
	tld: TLD,
	name: 'tree picker link reach',
	nodes: [
		...thesaurusNodes(THES, 'target thesaurus'),
		...thesaurusNodes(OTHER, 'other thesaurus'),
		{ tipo: HOST, parent: 'test1', model: 'section', term: { 'lg-eng': 'zzpkl host' } },
		{ tipo: PICKER, parent: HOST, model: 'component_portal', properties: treeLink('tree') },
		{ tipo: READ_PICKER, parent: HOST, model: 'component_portal', properties: treeLink('tree') },
		{ tipo: LIST_LINK, parent: HOST, model: 'component_portal', properties: treeLink() },
		{
			tipo: FILTER_PICKER,
			parent: HOST,
			model: 'component_portal',
			properties: treeLink('tree', {
				fixed_filter: [
					{
						source: 'fixed_dato',
						value: [
							{
								q: 'zzpklsecret*',
								path: [{ section_tipo: THES.section, component_tipo: THES.secret }],
							},
						],
					},
				],
			}),
		},
		{ tipo: HOST_FILTER, parent: HOST, model: 'component_filter' },
		{ tipo: FOREIGN_HOST, parent: 'test1', model: 'section', term: { 'lg-eng': 'zzpkl foreign' } },
	] as never,
	records: [
		termRecord(THES, ROOT_IN, MY_PROJECT),
		termRecord(THES, ROOT_OUT, FOREIGN_PROJECT),
		termRecord(THES, UNDER_OUT, FOREIGN_PROJECT, ROOT_OUT),
		termRecord(THES, CHILD_OUT_A, FOREIGN_PROJECT, ROOT_IN),
		termRecord(THES, CHILD_IN, MY_PROJECT, ROOT_IN),
		termRecord(THES, CHILD_OUT_B, FOREIGN_PROJECT, ROOT_IN),
		termRecord(OTHER, ROOT_IN, MY_PROJECT),
		termRecord(OTHER, ROOT_OUT, FOREIGN_PROJECT),
		{
			section_tipo: HOST,
			section_id: 1,
			columns: { relation: { [HOST_FILTER]: [locator(HOST_FILTER, 'dd153', MY_PROJECT)] } },
		},
	],
});

// --- rows outside the situation: allocator-minted, owned by tag ---------------

interface OwnedRow {
	readonly table: string;
	readonly sectionTipo: string;
	readonly tagTipo: string;
	readonly tag: string;
}
const owned = (table: string, sectionTipo: string, tagTipo: string, tag: string): OwnedRow => ({
	table,
	sectionTipo,
	tagTipo,
	tag,
});
const PROFILE_ROW = owned('matrix_profiles', 'dd234', 'dd237', 'zzpkl profile');
const USER_ROW = owned('matrix_users', 'dd128', 'dd132', 'zzpkl_user');
const LISTED_ROW = owned('matrix_users', 'dd128', 'dd132', 'zzpkl_listed');
const LISTED_ADMIN_ROW = owned('matrix_users', 'dd128', 'dd132', 'zzpkl_listed_admin');
const THES_HIERARCHY = owned('matrix_hierarchy_main', 'hierarchy1', 'hierarchy5', 'zzpkl target');
const OTHER_HIERARCHY = owned('matrix_hierarchy_main', 'hierarchy1', 'hierarchy5', 'zzpkl other');
const OWNED_ROWS = [
	PROFILE_ROW,
	USER_ROW,
	LISTED_ROW,
	LISTED_ADMIN_ROW,
	THES_HIERARCHY,
	OTHER_HIERARCHY,
];

async function taggedIds(row: OwnedRow): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${row.table}"
		 WHERE section_tipo = $1 AND string -> $2 @> $3::text::jsonb`,
		[row.sectionTipo, row.tagTipo, JSON.stringify([{ value: row.tag }])],
	)) as { section_id: unknown }[];
	return rows.map((found) => Number(found.section_id));
}

function clearCaches(): void {
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
	clearUserFilterRecordsCache();
}

async function sweepOwnedRows(): Promise<number> {
	let removed = 0;
	for (const row of OWNED_ROWS) {
		for (const id of await taggedIds(row)) {
			removed += await deleteMatrixRecord(row.table, row.sectionTipo, id);
			await sql.unsafe(
				'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
				[row.sectionTipo, id],
			);
		}
	}
	clearCaches();
	return removed;
}

const mint = (row: OwnedRow, columns: Record<string, unknown>) =>
	insertMatrixRecordWithCounter(row.table, row.sectionTipo, columns);

function hierarchyColumns(name: string, t: Thesaurus): Record<string, unknown> {
	return {
		string: {
			hierarchy5: [{ id: 1, lang: 'lg-nolan', value: name }],
			hierarchy53: [{ id: 1, lang: 'lg-nolan', value: t.section }],
		},
		relation: {
			hierarchy4: [locator('hierarchy4', 'dd64', 1)],
			hierarchy125: [locator('hierarchy125', 'dd64', 1)],
			hierarchy9: [locator('hierarchy9', 'hierarchy13', 2)],
			hierarchy45: [ROOT_IN, ROOT_OUT].map((rootId, index) => ({
				...locator('hierarchy45', t.section, rootId, 'dd48'),
				id: index + 1,
			})),
		},
		number: { hierarchy48: [{ id: 1, value: 0 }] },
	};
}

function userColumns(
	name: string,
	profileId: number,
	misc?: Record<string, unknown>,
	globalAdmin = false,
) {
	return {
		string: { dd132: [{ id: 1, lang: 'lg-nolan', value: name }] },
		relation: {
			dd131: [locator('dd131', 'dd64', 1)],
			dd244: [locator('dd244', 'dd64', globalAdmin ? 1 : 2)],
			dd515: [locator('dd515', 'dd64', 2)],
			dd1725: [locator('dd1725', 'dd234', profileId)],
			dd170: [locator('dd170', 'dd153', MY_PROJECT)],
		},
		...(misc === undefined ? {} : { misc }),
	};
}

/** [section, tipo, level]: the thesauri WRITABLE (so a refusal below is the record rule's). */
const GRANTS: [string, string, number][] = [
	[AREA, AREA, 1],
	...[THES, OTHER].flatMap((t): [string, string, number][] => [
		[t.section, t.section, 2],
		[t.section, t.term, 2],
		[t.section, t.secret, 1],
		[t.section, t.parent, 2],
		[t.section, t.children, 2],
		[t.section, t.buttonNew, 2],
		[t.section, t.buttonDelete, 2],
	]),
	[HOST, HOST, 2],
	[HOST, PICKER, 2],
	[HOST, READ_PICKER, 1],
	[HOST, LIST_LINK, 2],
	[HOST, FILTER_PICKER, 2],
	[FOREIGN_HOST, FOREIGN_HOST, 2],
	[FOREIGN_HOST, PICKER, 2], // planted: only the membership law stands in the way
];

let user: Principal;
let listed: Principal;
let listedAdmin: Principal;
let thesHierarchy = 0;
let otherHierarchy = 0;

beforeAll(async () => {
	await assertTestDatabase('tree_picker_link_reach_native');
	await sweepOwnedRows(); // a crashed previous run
	await dropSituation(SITUATION);
	await ensureSituation(SITUATION);
	const profileId = await mint(PROFILE_ROW, {
		string: { dd237: [{ id: 1, lang: 'lg-eng', value: PROFILE_ROW.tag }] },
		misc: {
			dd774: GRANTS.map(([sectionTipo, tipo, value], index) => ({
				id: index + 1,
				tipo,
				section_tipo: sectionTipo,
				value,
			})),
		},
	});
	const userId = await mint(USER_ROW, userColumns(USER_ROW.tag, profileId));
	const listedId = await mint(
		LISTED_ROW,
		userColumns(LISTED_ROW.tag, profileId, {
			dd478: [{ id: 1, tipo: THES.section, value: LISTED_IDS }],
		}),
	);
	const listedAdminId = await mint(
		LISTED_ADMIN_ROW,
		userColumns(
			LISTED_ADMIN_ROW.tag,
			profileId,
			{ dd478: [{ id: 1, tipo: THES.section, value: LISTED_IDS }] },
			true,
		),
	);
	thesHierarchy = await mint(THES_HIERARCHY, hierarchyColumns(THES_HIERARCHY.tag, THES));
	otherHierarchy = await mint(OTHER_HIERARCHY, hierarchyColumns(OTHER_HIERARCHY.tag, OTHER));
	clearCaches();
	user = await resolvePrincipal(userId);
	listed = await resolvePrincipal(listedId);
	// a REAL admin record: the dispatcher re-resolves the principal from the database
	listedAdmin = await resolvePrincipal(listedAdminId);
}, 60_000);

afterAll(async () => {
	expect(await sweepOwnedRows()).toBe(OWNED_ROWS.length);
	expect(await sweepOwnedRows()).toBe(0);
	expect(await dropSituation(SITUATION)).toBe(0);
});

// --- the doors ----------------------------------------------------------------

const HOST_ROOT = [{ tipo: HOST, section_tipo: HOST, mode: 'edit' }];
const callerOf = (tipo: string, sectionTipo = HOST, callers: unknown = HOST_ROOT) => ({
	tipo,
	section_tipo: sectionTipo,
	section_id: 1,
	...(callers === null ? {} : { callers }),
});
const PICKER_CALLER = callerOf(PICKER);

interface Answer {
	ok: boolean;
	errorCode: string | null;
	data: unknown;
}

async function send(rqo: Record<string, unknown>, principal: Principal): Promise<Answer> {
	clearCaches();
	const token = createSession(
		principal.userId,
		`zzpkl_${principal.userId}`,
		principal.isGlobalAdmin,
	);
	const session = getSession(token);
	const context = {
		requestId: 'tree_picker_link_reach',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal,
	};
	const body = (await dispatchRqo(structuredClone(rqo) as never, context as never)).body as {
		ok?: boolean;
		data?: unknown;
		error?: { code?: string };
	};
	return { ok: body.ok !== false, errorCode: body.error?.code ?? null, data: body.data ?? null };
}

interface Node {
	section_tipo: string;
	section_id: number;
	ar_elements: { type: string; value?: unknown }[];
	permissions_button_new: number;
	permissions_button_delete: number;
}

const withCaller = (caller: unknown) => (caller === undefined ? {} : { caller });

async function nodeOf(
	principal: Principal,
	id: number,
	caller?: unknown,
	t: Thesaurus = THES,
): Promise<Node | null> {
	const answer = await send(
		{
			action: 'get_node_data',
			dd_api: 'dd_ts_api',
			prevent_lock: true,
			source: {
				section_tipo: t.section,
				section_id: id,
				children_tipo: t.children,
				area_model: 'area_thesaurus',
				...withCaller(caller),
			},
			options: { thesaurus_view_mode: 'default' },
		},
		principal,
	);
	expect(answer.errorCode).toBeNull();
	return answer.data as Node | null;
}

interface ChildrenPage {
	ids: number[];
	total: number | undefined;
}

async function childrenOf(
	principal: Principal,
	parentId: number,
	caller?: unknown,
	pagination?: { limit: number; offset: number },
): Promise<ChildrenPage> {
	const answer = await send(
		{
			action: 'get_children_data',
			dd_api: 'dd_ts_api',
			prevent_lock: true,
			source: {
				section_tipo: THES.section,
				section_id: parentId,
				children_tipo: THES.children,
				model: 'area_thesaurus',
				...withCaller(caller),
			},
			options: pagination === undefined ? {} : { pagination },
		},
		principal,
	);
	expect(answer.errorCode).toBeNull();
	const data = answer.data as {
		ar_children_data?: Node[];
		pagination?: { total?: number };
	} | null;
	return {
		ids: (data?.ar_children_data ?? []).map((node) => node.section_id),
		total: data?.pagination?.total,
	};
}

interface Boot {
	roots: Map<number, number[]>;
	found: string[];
	nodes: Node[];
	errorCode: string | null;
}

async function areaRead(principal: Principal, caller?: unknown, sqo?: unknown): Promise<Boot> {
	const answer = await send(
		{
			id: 'tree_picker_link_reach',
			action: 'read',
			dd_api: 'dd_core_api',
			prevent_lock: true,
			options: {},
			source: {
				typo: 'source',
				model: 'area_thesaurus',
				tipo: AREA,
				section_tipo: AREA,
				action: 'get_data',
				mode: 'list',
				lang: 'lg-eng',
				...withCaller(caller),
				...(sqo === undefined ? {} : { search_action: 'search' }),
			},
			...(sqo === undefined ? {} : { sqo }),
		},
		principal,
	);
	const item = (
		answer.data as {
			data?: {
				value?: { section_id: number; root_terms: { section_id: unknown }[] }[];
				ts_search?: { found?: { section_tipo: string; section_id: number }[]; result?: Node[] };
			}[];
		} | null
	)?.data?.[0];
	return {
		roots: new Map(
			(item?.value ?? []).map((entry) => [
				Number(entry.section_id),
				entry.root_terms.map((root) => Number(root.section_id)).sort((a, b) => a - b),
			]),
		),
		found: (item?.ts_search?.found ?? [])
			.map((hit) => `${hit.section_tipo}/${hit.section_id}`)
			.sort(),
		nodes: item?.ts_search?.result ?? [],
		errorCode: answer.errorCode,
	};
}

const leafOn = (tipo: string, q: string) => ({
	q,
	path: [{ section_tipo: THES.section, component_tipo: tipo }],
});
const termSearch = (...leaves: unknown[]) => ({
	section_tipo: [THES.section],
	limit: 50,
	offset: 0,
	filter: { $and: leaves.length === 0 ? [leafOn(THES.term, 'zzpkl term*')] : leaves },
});
const thes = (...ids: number[]) => ids.map((id) => `${THES.section}/${id}`).sort();
const termOf = (node: Node | null) =>
	String(node?.ar_elements.find((element) => element.type === 'term')?.value ?? '');
const ALL_CHILDREN = [CHILD_OUT_A, CHILD_IN, CHILD_OUT_B];

describe('precondition: the plain tree keeps the full record rule', () => {
	test('the thesaurus is project-gated and the caller writes it and the picker', async () => {
		expect(user.isGlobalAdmin).toBe(false);
		expect(await getPermissions(user, THES.section, THES.section)).toBe(2);
		expect(await getPermissions(user, HOST, PICKER)).toBe(2);
		expect(await getPermissions(user, HOST, READ_PICKER)).toBe(1);
		expect(await principalCanAccessRecord(THES.section, ROOT_IN, user)).toBe(true);
		expect(await principalCanAccessRecord(THES.section, ROOT_OUT, user)).toBe(false);
	});

	test("no caller: only the records of the caller's project, at every door", async () => {
		const boot = await areaRead(user);
		expect(boot.roots.get(thesHierarchy)).toEqual([ROOT_IN]);
		expect(await nodeOf(user, ROOT_OUT)).toBeNull();
		expect(await childrenOf(user, ROOT_IN)).toEqual({ ids: [CHILD_IN], total: 3 });
		expect((await childrenOf(user, ROOT_OUT)).ids).toEqual([]);
		expect((await areaRead(user, undefined, termSearch())).found).toEqual(thes(ROOT_IN, CHILD_IN));
	});
});

describe("under the verified picker the link's targets are shown whatever their project", () => {
	test('the boot lists the root of another project, and it opens with its term', async () => {
		const boot = await areaRead(user, PICKER_CALLER);
		expect(boot.errorCode).toBeNull();
		expect(boot.roots.get(thesHierarchy)).toEqual([ROOT_IN, ROOT_OUT]);
		const node = await nodeOf(user, ROOT_OUT, PICKER_CALLER);
		expect(node?.section_id).toBe(ROOT_OUT);
		expect(termOf(node)).toContain(`zzpkl term ${ROOT_OUT}`);
	});

	test('a children page holds the children of another project, under a parent of either project', async () => {
		expect(await childrenOf(user, ROOT_IN, PICKER_CALLER)).toEqual({ ids: ALL_CHILDREN, total: 3 });
		expect(await childrenOf(user, ROOT_OUT, PICKER_CALLER)).toEqual({ ids: [UNDER_OUT], total: 1 });
	});

	test('paging the children serves every position once, with the same total', async () => {
		const first = await childrenOf(user, ROOT_IN, PICKER_CALLER, { limit: 2, offset: 0 });
		const second = await childrenOf(user, ROOT_IN, PICKER_CALLER, { limit: 2, offset: 2 });
		expect([first.total, second.total]).toEqual([3, 3]);
		expect(first.ids.length).toBe(2);
		expect([...first.ids, ...second.ids]).toEqual(ALL_CHILDREN);
	});

	test('the term search finds them, and an ancestor of another project is a node, not a withheld slot', async () => {
		const search = await areaRead(user, PICKER_CALLER, termSearch());
		expect(search.found).toEqual(
			thes(ROOT_IN, ROOT_OUT, UNDER_OUT, CHILD_OUT_A, CHILD_IN, CHILD_OUT_B),
		);
		const one = await areaRead(
			user,
			PICKER_CALLER,
			termSearch(leafOn(THES.term, `zzpkl term ${UNDER_OUT}*`)),
		);
		expect(one.found).toEqual(thes(UNDER_OUT));
		const ancestor = one.nodes.find((node) => node.section_id === ROOT_OUT);
		expect(termOf(ancestor ?? null)).toContain(`zzpkl term ${ROOT_OUT}`);
		expect(
			(await areaRead(user, PICKER_CALLER, termSearch(leafOn(THES.term, 'zzpkl nothing*')))).found,
		).toEqual([]);
	});
});

describe('outside the verified picker scope nothing is lifted', () => {
	const notPickers: [string, unknown][] = [
		['a caller without its chain', callerOf(PICKER, HOST, null)],
		[
			'a forged pair (the picker is no component of that section)',
			callerOf(PICKER, FOREIGN_HOST, [
				{ tipo: FOREIGN_HOST, section_tipo: FOREIGN_HOST, mode: 'edit' },
			]),
		],
		['a picker held at READ only', callerOf(READ_PICKER)],
		['a written link with no tree view', callerOf(LIST_LINK)],
	];
	for (const [label, caller] of notPickers) {
		test(`${label}: the caller's own project only`, async () => {
			expect(await nodeOf(user, ROOT_OUT, caller)).toBeNull();
			expect((await childrenOf(user, ROOT_IN, caller)).ids).toEqual([CHILD_IN]);
			expect((await childrenOf(user, ROOT_OUT, caller)).ids).toEqual([]);
		});
	}

	test('a section the link does not target keeps its rule under the picker', async () => {
		expect(await nodeOf(user, ROOT_IN, PICKER_CALLER, OTHER)).not.toBeNull();
		expect(await nodeOf(user, ROOT_OUT, PICKER_CALLER, OTHER)).toBeNull();
		const boot = await areaRead(user, PICKER_CALLER);
		expect(boot.roots.has(otherHierarchy) ? boot.roots.get(otherHierarchy) : [ROOT_IN]).toEqual([
			ROOT_IN,
		]);
	});

	test('a search on a field the picker does not show is the ordinary search: hit and miss alike', async () => {
		// SECRET is hers by grant; the picker node shows the term only.
		const bySecret = (q: string) =>
			areaRead(user, PICKER_CALLER, termSearch(leafOn(THES.secret, q)));
		expect((await bySecret(`zzpklsecret ${ROOT_OUT}*`)).found).toEqual([]);
		expect((await bySecret('zzpklsecret nothing*')).found).toEqual([]);
		expect((await bySecret(`zzpklsecret ${ROOT_IN}*`)).found).toEqual(thes(ROOT_IN));
		// …and no more under a picker whose config FILTERS by that field (a
		// fixed_filter names it, the picker node never shows it)
		const filterPicker = callerOf(FILTER_PICKER);
		const underFilter = (q: string) =>
			areaRead(user, filterPicker, termSearch(leafOn(THES.secret, q)));
		expect((await underFilter(`zzpklsecret ${ROOT_OUT}*`)).found).toEqual(
			(await underFilter('zzpklsecret nothing*')).found,
		);
		expect((await underFilter(`zzpklsecret ${ROOT_IN}*`)).found).toEqual(thes(ROOT_IN));
		// CONTROL: that picker is a verified one, its shown term reaches the other project
		const shown = await areaRead(user, filterPicker, termSearch(leafOn(THES.term, 'zzpkl term*')));
		expect(shown.found).toEqual(expect.arrayContaining(thes(ROOT_OUT)));
		// …also beside a shown field, at any nesting
		const mixed = termSearch(leafOn(THES.term, 'zzpkl term*'), {
			$or: [{ $not: [leafOn(THES.secret, 'nothing*')] }],
		});
		expect((await areaRead(user, PICKER_CALLER, mixed)).found).toEqual(thes(ROOT_IN, CHILD_IN));
	});
});

describe('dd478 removes a record under the picker too', () => {
	for (const [who, principal] of [
		['a user', () => listed],
		['a global admin', () => listedAdmin],
	] as const) {
		test(`${who} with a record list: the unlisted child is gone, the listed ones stay`, async () => {
			expect(principal().isGlobalAdmin).toBe(who === 'a global admin');
			const page = await childrenOf(principal(), ROOT_IN, PICKER_CALLER);
			expect(page.ids).toEqual([CHILD_OUT_A, CHILD_IN]);
			expect(await nodeOf(principal(), CHILD_OUT_B, PICKER_CALLER)).toBeNull();
			expect(await nodeOf(principal(), ROOT_OUT, PICKER_CALLER)).not.toBeNull();
			const search = await areaRead(principal(), PICKER_CALLER, termSearch());
			expect(search.found).toEqual(thes(...LISTED_IDS));
		});
	}
});

describe('a node shown only through the link is to see and pick, never to open or edit', () => {
	test("it carries no add / delete affordance; a node of the caller's own project keeps them", async () => {
		const own = await nodeOf(user, ROOT_IN, PICKER_CALLER);
		expect([own?.permissions_button_new, own?.permissions_button_delete]).toEqual([2, 2]);
		const shown = await nodeOf(user, ROOT_OUT, PICKER_CALLER);
		expect([shown?.permissions_button_new, shown?.permissions_button_delete]).toEqual([0, 0]);
		// …and only what the link shows: the term and the expand entry, not the note
		const types = (node: Node | null) => (node?.ar_elements ?? []).map((element) => element.type);
		expect(types(own)).toContain('note');
		expect(types(shown)).toContain('term');
		expect(types(shown)).not.toContain('note');
		expect(JSON.stringify(shown)).not.toContain('zzpklsecret');
	});

	test("the record itself stays outside the caller's scope, and no tree write takes it as a parent", async () => {
		expect(await principalCanAccessRecord(THES.section, ROOT_OUT, user)).toBe(false);
		const addChild = (parentId: number) =>
			send(
				{
					action: 'add_child',
					dd_api: 'dd_ts_api',
					source: { section_tipo: THES.section, section_id: parentId, caller: PICKER_CALLER },
					options: {},
				},
				user,
			);
		const refused = await addChild(ROOT_OUT);
		expect(refused.errorCode).toBe('perm.out_of_scope');
		const count = (await sql.unsafe(
			'SELECT count(*)::int AS n FROM matrix_test WHERE section_tipo = $1',
			[THES.section],
		)) as { n: number }[];
		expect(count[0]?.n).toBe(6);
	});
});
