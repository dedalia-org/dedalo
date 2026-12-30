/**
 * A SEARCH THROUGH A LINK IS NOT LIMITED BY THE CALLER'S PROJECTS — AND IS NO
 * WAY TO READ WHAT THE LINK DOES NOT SHOW (owner ruling 2026-12-30,
 * WC-2026-12-30-link-targets-not-project-scoped; security/link_search.ts,
 * search/hop_scope.ts linkShowsStep).
 *
 * WHAT THIS GATE IS FOR. Whoever may read a link (a portal / autocomplete) may
 * search and pick every record of its target sections, whatever project the
 * record is in; and a section search THROUGH a link matches the fields the link
 * shows of such records. Lifting the projects rule must not open anything else,
 * so every lift here has an adversarial twin that steps outside the link and
 * must get the ordinary project-limited answer.
 *
 * OUTCOMES pinned:
 *  1. LINK SEARCH: rows AND count hold the records of another project; the
 *     shown column's value is served; a record pin and a hop the link's own
 *     column shows are lifted too;
 *  2. NOT LIFTED (same rows as before the ruling, never a refusal): a forged
 *     source section, a component the caller does not read, a section source,
 *     an extra column, an extra filter path at any nesting, an order path,
 *     a breadcrumb the link does not declare, a
 *     `children_recursive` it does not declare, a `format` leaf, a
 *     `source.properties` override, an unknown sqo key, a section the link does
 *     not target, no `show` at all; a client `skip_projects_filter` changes
 *     nothing; a hop into a field the link's column does not show stays bound;
 *  3. count === rows in every one of those;
 *  4. dd478 is a hard removal for a non-admin and for a global admin, on the
 *     searched rows and on a hop; the Users section keeps its rule and a
 *     private preset stays its owner's;
 *  5. HOPS of a SECTION search: a hop through a link reaches a record of
 *     another project for a field the link shows, not for a field the caller
 *     only holds a grant on; "is empty" through such a hop answers the same for
 *     a hidden value and for no value;
 *  6. THE REQUEST THE CLIENT REALLY SENDS (built here from the request_config
 *     the server emits, the way common.js build_rqo_search and
 *     service_autocomplete.js rebuild_search_query_object do) is lifted: with a
 *     partly checked filter_by_list (`format: 'relation'` leaves), with a
 *     fixed_filter declared at another section, with no section on its path, or
 *     at the real section of a virtual target, and with presentation-only
 *     `source.properties`. A relation leaf that could read another component's
 *     links (forged / missing `from_component_tipo`, a second step, the legacy
 *     'function' form) and any other `source.properties` key are not.
 *
 * SITUATION: `zzlks` scratch sections (→ matrix_test, project-gated by their own
 * component_filter) and scratch users / one profile at explicit ids this file
 * owns and sweeps.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import {
	deleteMatrixRecord,
	insertMatrixRecordWithCounter,
} from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { findRecordTable, getComponentFilterTipo } from '../../src/core/ontology/resolver.ts';
import { clearUserFilterRecordsCache } from '../../src/core/security/filter_records.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	getPermissions,
	PRESET_OWNER_COMPONENT,
	type Principal,
	SEARCH_PRESET_SECTION,
} from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const TLD = 'zzlks';
const TARGET = `${TLD}1`; // the link's target section
const NAME = `${TLD}2`; // shown by the link
const SECRET = `${TLD}3`; // granted to the caller, NOT shown by the link
const TFILTER = `${TLD}4`; // component_filter: TARGET is project-gated
const TPORTAL = `${TLD}5`; // TARGET → HOP, shown by the link; itself shows HOP_NAME
const HOP = `${TLD}6`;
const HOP_NAME = `${TLD}7`; // shown by TPORTAL
const HOP_SECRET = `${TLD}8`; // granted to the caller, NOT shown by TPORTAL
const HOP_FILTER = `${TLD}9`;
const OTHER = `${TLD}10`; // a section the link does NOT target
const OTHER_NAME = `${TLD}11`;
const OTHER_FILTER = `${TLD}12`;
const HOST = `${TLD}13`; // the section the links live in
const LINK = `${TLD}14`; // portal → TARGET
const USERS_LINK = `${TLD}15`; // portal → the Users section
const PRESET_LINK = `${TLD}16`; // portal → the named presets
const UNREAD_LINK = `${TLD}17`; // portal → TARGET the caller holds nothing on
const HOST_FILTER = `${TLD}18`;
const CATEGORY = `${TLD}19`; // select TARGET → HOP: a filter_by_list field, shown by no link
const FLAG = `${TLD}20`; // text on TARGET: a fixed_filter field, shown by no link
const LIST_LINK = `${TLD}21`; // portal → TARGET, filter_by_list CATEGORY + fixed_filter at TARGET
const FIXED_LINK = `${TLD}22`; // portal → TARGET, fixed_filter DECLARED AT ANOTHER SECTION
const NOSECTION_LINK = `${TLD}23`; // portal → TARGET, fixed_filter path with NO section
const VTARGET = `${TLD}24`; // a VIRTUAL section of TARGET
const VLINK = `${TLD}25`; // portal → VTARGET, fixed_filter declared at the REAL section
const LANG = 'lg-eng';
const USERS = 'dd128';
const USERNAME = 'dd132';
const PRESET_NAME = 'dd624';

/** Explicit ids this file owns (users, profile); projects are only contained, never resolved. */
const USER_ID = 932001;
const LISTED_USER_ID = 932002; // same profile and project, plus a dd478 list
const FOREIGN_USER_ID = 932003; // a user of the other project
const PROFILE_ID = 932011;
const MY_PROJECT = 932021;
const FOREIGN_PROJECT = 932022;
const FOREIGN_USERNAME = 'zzlks_foreign_user';

const IN = 1; // TARGET / HOP / OTHER record of the caller's project
const OUT = 2; // … of another project
const OUT_B = 3; // TARGET of another project, no SECRET, no hop, no FLAG

const USER: Principal = { userId: USER_ID, isGlobalAdmin: false, isDeveloper: false };
const LISTED: Principal = { userId: LISTED_USER_ID, isGlobalAdmin: false, isDeveloper: false };
const LISTED_ADMIN: Principal = { ...LISTED, isGlobalAdmin: true };
const ADMIN: Principal = { userId: FOREIGN_USER_ID, isGlobalAdmin: true, isDeveloper: false };

const OWNED = [
	{ table: 'matrix_users', sectionTipo: USERS, sectionId: USER_ID },
	{ table: 'matrix_users', sectionTipo: USERS, sectionId: LISTED_USER_ID },
	{ table: 'matrix_users', sectionTipo: USERS, sectionId: FOREIGN_USER_ID },
	{ table: 'matrix_profiles', sectionTipo: 'dd234', sectionId: PROFILE_ID },
] as const;

const locator = (from: string, sectionTipo: string, sectionId: number) => ({
	id: 1,
	type: 'dd151',
	section_tipo: sectionTipo,
	section_id: sectionId,
	from_component_tipo: from,
});
const text = (value: string) => [{ id: 1, lang: 'lg-nolan', value }];
const selfDdo = (tipo: string) => ({ tipo, parent: 'self', section_tipo: 'self' });
const over = (section: string, show: string[], search: string[] = show) => ({
	source: {
		request_config: [
			{
				sqo: { section_tipo: [{ value: [section], source: 'section' }] },
				show: { ddo_map: show.map(selfDdo) },
				search: { ddo_map: search.map(selfDdo) },
			},
		],
	},
});

/** A link config as an install writes it: targets, one shown / searched field, its sqo clauses. */
const clientConfig = (section: string, sqo: object) => ({
	source: {
		request_config: [
			{
				sqo: { section_tipo: [{ value: [section], source: 'section' }], ...sqo },
				show: { ddo_map: [selfDdo(NAME)] },
				search: { ddo_map: [selfDdo(NAME)] },
			},
		],
	},
});
/** A fixed_filter "FLAG begins with zzflag", its path rooted at `root`. */
const flagFilter = (root: object) => ({
	fixed_filter: [
		{ source: 'fixed_dato', operator: '$and', value: [{ q: 'zzflag*', path: [root] }] },
	],
});

const component = (tipo: string, parent: string, model: string, properties?: object) => ({
	tipo,
	parent,
	model,
	term: { 'lg-eng': `${tipo} ${model}` },
	...(properties === undefined ? {} : { properties }),
});
const section = (tipo: string) => ({
	tipo,
	parent: 'test1',
	model: 'section',
	term: { 'lg-eng': `${tipo} section` },
});

const targetRecord = (id: number, project: number, name: string, extra: object = {}) => ({
	section_tipo: TARGET,
	section_id: id,
	columns: {
		string: { [NAME]: text(name), ...extra },
		relation: {
			[TFILTER]: [locator(TFILTER, 'dd153', project)],
			...(id === OUT_B ? {} : { [TPORTAL]: [locator(TPORTAL, HOP, id)] }),
			// IN is of category HOP/IN, both foreign records of category HOP/OUT
			[CATEGORY]: [locator(CATEGORY, HOP, id === IN ? IN : OUT)],
		},
	},
});
const flagged = { [FLAG]: text('zzflag yes') };
/** A record of the VIRTUAL target: same ids and projects as the real ones, OUT_B unflagged. */
const virtualRecord = (id: number, project: number) =>
	gatedRecord(VTARGET, id, TFILTER, project, {
		[NAME]: text(`zzlks virtual ${id}`),
		...(id === OUT_B ? {} : flagged),
	});
const gatedRecord = (
	sectionTipo: string,
	id: number,
	filter: string,
	project: number,
	string: Record<string, unknown>,
	relation: Record<string, unknown> = {},
) => ({
	section_tipo: sectionTipo,
	section_id: id,
	columns: { string, relation: { [filter]: [locator(filter, 'dd153', project)], ...relation } },
});

const SITUATION = situation({
	tld: TLD,
	name: 'link_search',
	nodes: [
		section(TARGET),
		component(NAME, TARGET, 'component_input_text'),
		component(SECRET, TARGET, 'component_input_text'),
		component(TFILTER, TARGET, 'component_filter'),
		component(TPORTAL, TARGET, 'component_portal', over(HOP, [HOP_NAME])),
		section(HOP),
		component(HOP_NAME, HOP, 'component_input_text'),
		component(HOP_SECRET, HOP, 'component_input_text'),
		component(HOP_FILTER, HOP, 'component_filter'),
		section(OTHER),
		component(OTHER_NAME, OTHER, 'component_input_text'),
		component(OTHER_FILTER, OTHER, 'component_filter'),
		section(HOST),
		component(LINK, HOST, 'component_portal', over(TARGET, [NAME, TPORTAL], [NAME])),
		component(USERS_LINK, HOST, 'component_portal', over(USERS, [USERNAME])),
		component(PRESET_LINK, HOST, 'component_portal', over(SEARCH_PRESET_SECTION, [PRESET_NAME])),
		component(UNREAD_LINK, HOST, 'component_portal', over(TARGET, [NAME])),
		component(HOST_FILTER, HOST, 'component_filter'),
		component(CATEGORY, TARGET, 'component_select', over(HOP, [HOP_NAME])),
		component(FLAG, TARGET, 'component_input_text'),
		component(
			LIST_LINK,
			HOST,
			'component_portal',
			clientConfig(TARGET, {
				filter_by_list: [{ section_tipo: TARGET, component_tipo: CATEGORY }],
				...flagFilter({ section_tipo: TARGET, component_tipo: FLAG }),
			}),
		),
		component(
			FIXED_LINK,
			HOST,
			'component_portal',
			clientConfig(TARGET, flagFilter({ section_tipo: OTHER, component_tipo: FLAG })),
		),
		component(
			NOSECTION_LINK,
			HOST,
			'component_portal',
			clientConfig(TARGET, flagFilter({ component_tipo: FLAG })),
		),
		{
			...section(VTARGET),
			// test24 = the matrix_test table; TARGET = the real section it is a virtual of
			relations: [{ tipo: 'test24' }, { tipo: TARGET }],
		},
		component(
			VLINK,
			HOST,
			'component_portal',
			clientConfig(VTARGET, flagFilter({ section_tipo: TARGET, component_tipo: FLAG })),
		),
	],
	records: [
		targetRecord(IN, MY_PROJECT, 'zzlks alpha in', { [SECRET]: text('zzsecret in'), ...flagged }),
		targetRecord(OUT, FOREIGN_PROJECT, 'zzlks alpha out', {
			[SECRET]: text('zzsecret out'),
			...flagged,
		}),
		targetRecord(OUT_B, FOREIGN_PROJECT, 'zzlks alpha outb'),
		virtualRecord(IN, MY_PROJECT),
		virtualRecord(OUT, FOREIGN_PROJECT),
		virtualRecord(OUT_B, FOREIGN_PROJECT),
		gatedRecord(HOP, IN, HOP_FILTER, MY_PROJECT, {
			[HOP_NAME]: text('zzhop in'),
			[HOP_SECRET]: text('zzhopsecret in'),
		}),
		gatedRecord(HOP, OUT, HOP_FILTER, FOREIGN_PROJECT, {
			[HOP_NAME]: text('zzhop out'),
			[HOP_SECRET]: text('zzhopsecret out'),
		}),
		gatedRecord(OTHER, IN, OTHER_FILTER, MY_PROJECT, {
			[OTHER_NAME]: text('zzlks alpha other in'),
		}),
		gatedRecord(OTHER, OUT, OTHER_FILTER, FOREIGN_PROJECT, {
			[OTHER_NAME]: text('zzlks alpha other out'),
		}),
		// HOST n links TARGET n; all three are the caller's own records.
		...[IN, OUT, OUT_B].map((id) =>
			gatedRecord(HOST, id, HOST_FILTER, MY_PROJECT, {}, { [LINK]: [locator(LINK, TARGET, id)] }),
		),
	],
});

const grant = (id: number, sectionTipo: string, tipo: string, value: number) => ({
	id,
	tipo,
	section_tipo: sectionTipo,
	value,
});
const GRANTS: [string, string, number][] = [
	[HOST, HOST, 2],
	[HOST, LINK, 1], // READ-ONLY: reading the link is enough
	[HOST, USERS_LINK, 1],
	[HOST, PRESET_LINK, 1],
	[HOST, HOST_FILTER, 1],
	[HOST, LIST_LINK, 1],
	[HOST, FIXED_LINK, 1],
	[HOST, NOSECTION_LINK, 1],
	[HOST, VLINK, 1],
	[TARGET, CATEGORY, 1],
	[TARGET, FLAG, 1],
	[VTARGET, VTARGET, 1],
	[VTARGET, NAME, 1],
	[VTARGET, FLAG, 1],
	[TARGET, TARGET, 1],
	[TARGET, NAME, 1],
	[TARGET, SECRET, 1],
	[TARGET, TPORTAL, 1],
	[TARGET, TFILTER, 1],
	[HOP, HOP, 1],
	[HOP, HOP_NAME, 1],
	[HOP, HOP_SECRET, 1],
	[OTHER, OTHER, 1],
	[OTHER, OTHER_NAME, 1],
	[USERS, USERS, 1],
	[USERS, USERNAME, 1],
];

async function insertScratch(
	table: string,
	sectionTipo: string,
	sectionId: number,
	columns: Record<string, unknown>,
): Promise<void> {
	const names = Object.keys(columns);
	await sql.unsafe(
		`INSERT INTO "${table}" ("section_tipo", "section_id"${names.map((name) => `, "${name}"`).join('')})
		 VALUES ($1, $2${names.map((_, index) => `, $${index + 3}::text::jsonb`).join('')})`,
		[sectionTipo, sectionId, ...names.map((name) => encodeForJsonb(columns[name]))],
	);
}

async function insertUser(
	userId: number,
	username: string,
	project: number,
	misc?: Record<string, unknown>,
): Promise<void> {
	await insertScratch('matrix_users', USERS, userId, {
		string: { [USERNAME]: text(username) },
		relation: {
			dd131: [locator('dd131', 'dd64', 1)],
			dd244: [locator('dd244', 'dd64', 2)],
			dd515: [locator('dd515', 'dd64', 2)],
			dd1725: [locator('dd1725', 'dd234', PROFILE_ID)],
			dd170: [locator('dd170', 'dd153', project)],
		},
		...(misc === undefined ? {} : { misc }),
	});
}

async function purgeOwned(): Promise<number> {
	let removed = 0;
	for (const record of OWNED) {
		removed += await deleteMatrixRecord(record.table, record.sectionTipo, record.sectionId);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[record.sectionTipo, record.sectionId],
		);
	}
	return removed;
}

function clearCaches(): void {
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
	clearUserFilterRecordsCache();
}

const presets: number[] = [];
let presetTable = '';

async function writePrivatePreset(ownerId: number, name: string): Promise<number> {
	const sectionId = await insertMatrixRecordWithCounter(presetTable, SEARCH_PRESET_SECTION, {
		string: { [PRESET_NAME]: text(name) },
		relation: { [PRESET_OWNER_COMPONENT]: [locator(PRESET_OWNER_COMPONENT, USERS, ownerId)] },
		data: {
			section_id: null,
			section_tipo: SEARCH_PRESET_SECTION,
			diffusion_info: null,
			created_by_user_id: ownerId,
		},
	});
	presets.push(sectionId);
	return sectionId;
}

let myPreset = 0;
let theirPreset = 0;

beforeAll(async () => {
	await assertTestDatabase('link_search_native');
	await purgeOwned(); // a crashed previous run
	await ensureSituation(SITUATION);
	await insertScratch('matrix_profiles', 'dd234', PROFILE_ID, {
		string: { dd237: text('zzlks profile') },
		misc: {
			dd774: GRANTS.map(([sectionTipo, tipo, value], index) =>
				grant(index + 1, sectionTipo, tipo, value),
			),
		},
	});
	await insertUser(USER_ID, 'zzlks_user', MY_PROJECT);
	await insertUser(LISTED_USER_ID, 'zzlks_listed', MY_PROJECT, {
		dd478: [
			{ id: 1, tipo: TARGET, value: [IN, OUT] },
			{ id: 2, tipo: HOP, value: [IN] },
		],
	});
	await insertUser(FOREIGN_USER_ID, FOREIGN_USERNAME, FOREIGN_PROJECT);
	presetTable = (await findRecordTable(SEARCH_PRESET_SECTION)) ?? '';
	expect(presetTable).not.toBe('');
	myPreset = await writePrivatePreset(USER_ID, 'zzlks preset mine');
	theirPreset = await writePrivatePreset(FOREIGN_USER_ID, 'zzlks preset theirs');
	clearCaches();
}, 60_000);

afterAll(async () => {
	for (const sectionId of presets) {
		await cleanScratchRecord(SEARCH_PRESET_SECTION, sectionId, presetTable);
	}
	expect(await purgeOwned()).toBe(OWNED.length);
	expect(await purgeOwned()).toBe(0);
	expect(await dropSituation(SITUATION)).toBe(0);
	clearCaches();
});

// --- the requests ----------------------------------------------------------

type Json = Record<string, unknown>;
const step = (sectionTipo: string, componentTipo: string) => ({
	section_tipo: sectionTipo,
	component_tipo: componentTipo,
});
const leaf = (q: string, ...path: Json[]) => ({ q, path });
const nameLeaf = (q = 'zzlks alpha*') => leaf(q, step(TARGET, NAME));
const column = (tipo: string, parent = LINK, sectionTipo = TARGET) => ({
	tipo,
	parent,
	section_tipo: sectionTipo,
	mode: 'list',
});

interface LinkRequest {
	source?: Json;
	columns?: Json[] | null;
	filter?: Json[];
	sqo?: Json;
}

/** The autocomplete's request, as the client builds it (common.js build_rqo_search). */
function linkRqo(request: LinkRequest = {}): Json {
	const columns = request.columns === undefined ? [column(NAME)] : request.columns;
	return {
		action: 'read',
		source: {
			tipo: LINK,
			section_tipo: HOST,
			action: 'search',
			model: 'component_portal',
			mode: 'list',
			lang: LANG,
			...request.source,
		},
		...(columns === null ? {} : { show: { ddo_map: columns } }),
		sqo: {
			section_tipo: [TARGET],
			limit: 50,
			offset: 0,
			filter: { $and: request.filter ?? [nameLeaf()] },
			...request.sqo,
		},
	};
}

interface Answer {
	/** `${section}/${id}` of every row, sorted. */
	rows: string[];
	items: Json[];
}

async function read(rqo: Json, principal: Principal): Promise<Answer> {
	const { readSectionRows } = await import('../../src/core/section/read.ts');
	const items = (await readSectionRows(structuredClone(rqo) as never, principal)) as Json[];
	const envelope = items.find((item) => item.typo === 'sections') as
		| { entries: { section_tipo: string; section_id: number }[] }
		| undefined;
	return {
		rows: (envelope?.entries ?? [])
			.map((entry) => `${entry.section_tipo}/${entry.section_id}`)
			.sort(),
		items: items.filter((item) => item.typo !== 'sections'),
	};
}

async function total(rqo: Json, principal: Principal): Promise<number> {
	const { coreApiActions } = await import('../../src/core/api/handlers/dd_core_api.ts');
	const count = coreApiActions.count;
	if (count === undefined) throw new Error('dd_core_api.count is not registered');
	const result = await count(
		{ ...structuredClone(rqo), action: 'count' } as never,
		{ requestId: 'link_search_native', principal } as never,
	);
	return Number((result.body as { data?: { total?: unknown } }).data?.total);
}

/** The rows of a request AND its count, which must be the same number. */
async function rowsOf(rqo: Json, principal: Principal = USER): Promise<string[]> {
	const { rows } = await read(rqo, principal);
	expect(await total(rqo, principal)).toBe(rows.length);
	return rows;
}

const targets = (...ids: number[]) => ids.map((id) => `${TARGET}/${id}`);
const ALL = targets(IN, OUT, OUT_B);
const MINE = targets(IN);

describe('precondition: the situation is what the gate says it is', () => {
	test('the sections are project-gated and the caller holds what the header says', async () => {
		expect(await getComponentFilterTipo(TARGET)).toBe(TFILTER);
		expect(await getComponentFilterTipo(HOP)).toBe(HOP_FILTER);
		expect(await getPermissions(USER, HOST, LINK)).toBe(1); // read-only
		expect(await getPermissions(USER, HOST, UNREAD_LINK)).toBe(0);
		expect(await getPermissions(USER, TARGET, SECRET)).toBe(1); // granted, not shown
		expect(
			await getPermissions(USER, SEARCH_PRESET_SECTION, SEARCH_PRESET_SECTION),
		).toBeGreaterThan(0);
	});

	test('a SECTION search of the target is project-limited (the rule the link lifts)', async () => {
		const sectionSearch = linkRqo({
			source: { tipo: TARGET, section_tipo: TARGET, model: 'section' },
		});
		expect(await rowsOf(sectionSearch)).toEqual(MINE);
		expect(await rowsOf(sectionSearch, ADMIN)).toEqual(ALL);
	});
});

describe('a search through a link reaches every target', () => {
	test('rows and count hold the records of another project; the shown column is served', async () => {
		const answer = await read(linkRqo(), USER);
		expect(answer.rows).toEqual(ALL);
		expect(await total(linkRqo(), USER)).toBe(ALL.length);
		const names = answer.items
			.filter((item) => item.tipo === NAME)
			.map((item) => JSON.stringify(item));
		expect(names.some((item) => item.includes('zzlks alpha out'))).toBe(true);
		expect(JSON.stringify(answer.items)).not.toContain('zzsecret');
	});

	test('a filter value narrows it like any search (hit and miss)', async () => {
		expect(await rowsOf(linkRqo({ filter: [nameLeaf('zzlks alpha out*')] }))).toEqual(
			targets(OUT, OUT_B),
		);
		expect(await rowsOf(linkRqo({ filter: [nameLeaf('zzlks nothing*')] }))).toEqual([]);
	});

	test('a record pin, the record id and a nested group stay inside the link', async () => {
		const pin = { filter_by_locators: [{ section_tipo: TARGET, section_id: OUT }] };
		expect(await rowsOf(linkRqo({ sqo: pin }))).toEqual(targets(OUT));
		const nested = [{ $or: [{ $not: [nameLeaf('zzlks alpha in*')] }] }, nameLeaf()];
		expect(await rowsOf(linkRqo({ filter: nested }))).toEqual(targets(OUT, OUT_B));
		const byId = { order: [{ direction: 'DESC', path: [step(TARGET, 'section_id')] }] };
		expect(await rowsOf(linkRqo({ sqo: byId }))).toEqual(ALL);
	});

	test('a hop the link column itself shows reaches the hop record of another project', async () => {
		const shownHop = [leaf('zzhop out*', step(TARGET, TPORTAL), step(HOP, HOP_NAME))];
		expect(await rowsOf(linkRqo({ filter: shownHop }))).toEqual(targets(OUT));
	});

	test('the columns the link shows, direct and both at once, keep the lift', async () => {
		const both = [column(NAME), column(TPORTAL)];
		expect(await rowsOf(linkRqo({ columns: both }))).toEqual(ALL);
	});
});

describe('outside the link nothing is lifted: the ordinary project-limited answer', () => {
	const secretLeaf = (q = 'zzsecret out*') => leaf(q, step(TARGET, SECRET));
	const notLifted: [string, LinkRequest][] = [
		[
			'a forged source section (the link is not a component of it)',
			{ source: { section_tipo: OTHER } },
		],
		['a link the caller holds no grant on', { source: { tipo: UNREAD_LINK } }],
		['a section source', { source: { tipo: TARGET, section_tipo: TARGET, model: 'section' } }],
		['an action that is not a search', { source: { action: 'get_data' } }],
		['a source.properties override', { source: { properties: { source: {} } } }],
		['an extra column', { columns: [column(NAME), column(SECRET)] }],
		[
			'an extra column declared on another section',
			{ columns: [column(NAME), column(SECRET, LINK, OTHER)] },
		],
		[
			'a nested column the link does not name',
			{ columns: [column(NAME), column(HOP_SECRET, TPORTAL, HOP)] },
		],
		[
			'a breadcrumb the link does not declare',
			{ columns: [{ ...column(NAME), value_with_parents: true }] },
		],
		['no show at all (the derived default map)', { columns: null }],
		['an extra filter path', { filter: [nameLeaf(), secretLeaf('zzsecret*')] }],
		[
			'an extra filter path under $or / $not',
			{ filter: [nameLeaf(), { $or: [{ $not: [secretLeaf('nothing*')] }] }] },
		],
		[
			'a relation-format leaf',
			{
				filter: [
					nameLeaf(),
					{ q: { section_tipo: HOP }, format: 'relation', path: [step(TARGET, TPORTAL)] },
				],
			},
		],
		[
			'an order path outside the link',
			{ sqo: { order: [{ direction: 'ASC', path: [step(TARGET, SECRET)] }] } },
		],
		['a children_recursive the link does not declare', { sqo: { children_recursive: true } }],
		['an sqo key the door does not know', { sqo: { remove_distinct: true } }],
	];
	for (const [label, request] of notLifted) {
		test(`${label}: only the caller's own project`, async () => {
			expect(await rowsOf(linkRqo(request))).toEqual(MINE);
		});
	}

	test('CONTROL: the same extra requests are served, unlifted, to the same caller', async () => {
		// The twins above are not refusals: the extra column and filter are the
		// caller's own grants, served for the records of their project.
		const answer = await read(linkRqo({ columns: [column(NAME), column(SECRET)] }), USER);
		expect(JSON.stringify(answer.items)).toContain('zzsecret in');
		expect(JSON.stringify(answer.items)).not.toContain('zzsecret out');
		expect(await rowsOf(linkRqo({ filter: [secretLeaf('zzsecret out*')] }))).toEqual([]);
		expect(await rowsOf(linkRqo({ filter: [secretLeaf('zzsecret out*')] }), ADMIN)).toEqual(
			targets(OUT),
		);
	});

	test('a client skip_projects_filter lifts nothing, anywhere in the sqo', async () => {
		const forged = { skip_projects_filter: true };
		const sectionSource = { tipo: TARGET, section_tipo: TARGET, model: 'section' };
		expect(await rowsOf(linkRqo({ source: sectionSource, sqo: forged }))).toEqual(MINE);
		expect(await rowsOf(linkRqo({ columns: [column(NAME), column(SECRET)], sqo: forged }))).toEqual(
			MINE,
		);
		const inLeaf = [{ ...secretLeaf('zzsecret*'), skip_projects_filter: true }];
		expect(await rowsOf(linkRqo({ filter: inLeaf, sqo: forged }))).toEqual(MINE);
	});

	test('a section the link does not target is not opened, alone or beside the target', async () => {
		const otherLeaf = leaf('zzlks alpha*', step(OTHER, OTHER_NAME));
		const otherOnly = linkRqo({
			columns: [column(OTHER_NAME, LINK, OTHER)],
			filter: [otherLeaf],
			sqo: { section_tipo: [OTHER] },
		});
		expect(await rowsOf(otherOnly)).toEqual([`${OTHER}/${IN}`]);
		const mixed = linkRqo({
			filter: [{ $or: [nameLeaf(), otherLeaf] }],
			sqo: { section_tipo: [TARGET, OTHER] },
		});
		expect(await rowsOf(mixed)).toEqual([`${OTHER}/${IN}`, `${TARGET}/${IN}`].sort());
	});

	test('a hop into a field the link column does NOT show stays project-bound', async () => {
		// HOP_SECRET is hers by grant, so the hop is readable; TPORTAL does not show
		// it, so the hop record of the other project is not reached.
		const hidden = (q: string) => [leaf(q, step(TARGET, TPORTAL), step(HOP, HOP_SECRET))];
		expect(await rowsOf(linkRqo({ filter: hidden('zzhopsecret out*') }))).toEqual([]);
		expect(await rowsOf(linkRqo({ filter: hidden('zzhopsecret in*') }))).toEqual(MINE);
		expect(await rowsOf(linkRqo({ filter: hidden('zzhopsecret out*') }), ADMIN)).toEqual(
			targets(OUT),
		);
	});
});

describe('dd478, the Users rule and a private preset bind a link search too', () => {
	test('a dd478 list removes a record for a non-admin and for a global admin', async () => {
		expect(await rowsOf(linkRqo(), LISTED)).toEqual(targets(IN, OUT));
		expect(await rowsOf(linkRqo(), LISTED_ADMIN)).toEqual(targets(IN, OUT));
		expect(await rowsOf(linkRqo(), ADMIN)).toEqual(ALL);
	});

	test('a dd478 list removes the hop record on a hop the link shows', async () => {
		const shownHop = [leaf('zzhop out*', step(TARGET, TPORTAL), step(HOP, HOP_NAME))];
		expect(await rowsOf(linkRqo({ filter: shownHop }), LISTED)).toEqual([]);
		expect(await rowsOf(linkRqo({ filter: shownHop }), LISTED_ADMIN)).toEqual([]);
	});

	const usersRqo = (q: string) =>
		linkRqo({
			source: { tipo: USERS_LINK },
			columns: [column(USERNAME, USERS_LINK, USERS)],
			filter: [leaf(q, step(USERS, USERNAME))],
			sqo: { section_tipo: [USERS] },
		});

	test('the Users section keeps its rule: no user of another project', async () => {
		expect(await rowsOf(usersRqo('zzlks_*'))).toEqual(
			[`${USERS}/${USER_ID}`, `${USERS}/${LISTED_USER_ID}`].sort(),
		);
		expect(await rowsOf(usersRqo('zzlks_*'), ADMIN)).toContain(`${USERS}/${FOREIGN_USER_ID}`);
		expect(await rowsOf(usersRqo('root*'))).toEqual([]);
	});

	test("a private preset stays its owner's", async () => {
		const presetRqo = linkRqo({
			source: { tipo: PRESET_LINK },
			columns: [column(PRESET_NAME, PRESET_LINK, SEARCH_PRESET_SECTION)],
			filter: [leaf('zzlks preset*', step(SEARCH_PRESET_SECTION, PRESET_NAME))],
			sqo: { section_tipo: [SEARCH_PRESET_SECTION] },
		});
		expect(await rowsOf(presetRqo)).toEqual([`${SEARCH_PRESET_SECTION}/${myPreset}`]);
		expect(theirPreset).not.toBe(myPreset);
	});
});

describe('a SECTION search through a link follows the link, for the fields it shows', () => {
	const hostRqo = (filter: Json[]): Json => ({
		action: 'read',
		source: { tipo: HOST, section_tipo: HOST, model: 'section', mode: 'list', lang: LANG },
		show: { ddo_map: [{ tipo: LINK, parent: HOST, section_tipo: HOST, mode: 'list' }] },
		sqo: { section_tipo: [HOST], limit: 50, offset: 0, filter: { $and: filter } },
	});
	const hosts = (...ids: number[]) => ids.map((id) => `${HOST}/${id}`);
	const through = (tipo: string, q: string) => leaf(q, step(HOST, LINK), step(TARGET, tipo));

	test('a shown field of a target of another project matches', async () => {
		expect(await rowsOf(hostRqo([through(NAME, 'zzlks alpha out*')]))).toEqual(hosts(OUT, OUT_B));
		expect(await rowsOf(hostRqo([through(NAME, 'zzlks alpha*')]))).toEqual(hosts(IN, OUT, OUT_B));
	});

	test('a field the link does NOT show stays project-bound: hit and miss answer alike', async () => {
		expect(await rowsOf(hostRqo([through(SECRET, 'zzsecret out*')]))).toEqual([]);
		expect(await rowsOf(hostRqo([through(SECRET, 'zzsecret oux*')]))).toEqual([]);
		// NOT OVER-EAGER: her own project's record still matches; the admin sees both.
		expect(await rowsOf(hostRqo([through(SECRET, 'zzsecret in*')]))).toEqual(hosts(IN));
		expect(await rowsOf(hostRqo([through(SECRET, 'zzsecret*')]), ADMIN)).toEqual(hosts(IN, OUT));
	});

	test('"is empty" through the hop answers the same for a hidden value and for no value', async () => {
		// OUT holds a SECRET she may not read through this link; OUT_B holds none.
		const empty = await rowsOf(hostRqo([through(SECRET, '!*')]));
		expect(empty.includes(`${HOST}/${OUT}`)).toBe(empty.includes(`${HOST}/${OUT_B}`));
		const notEmpty = await rowsOf(hostRqo([through(SECRET, '*')]));
		expect(notEmpty).toEqual(hosts(IN));
		// CONTROL: whoever reads every record tells the two apart.
		const adminEmpty = await rowsOf(hostRqo([through(SECRET, '!*')]), ADMIN);
		expect(adminEmpty.includes(`${HOST}/${OUT}`)).toBe(false);
		expect(adminEmpty.includes(`${HOST}/${OUT_B}`)).toBe(true);
	});

	test('a dd478 list removes the target from the hop, for a non-admin and a global admin', async () => {
		expect(await rowsOf(hostRqo([through(NAME, 'zzlks alpha out*')]), LISTED)).toEqual(hosts(OUT));
		expect(await rowsOf(hostRqo([through(NAME, 'zzlks alpha out*')]), LISTED_ADMIN)).toEqual(
			hosts(OUT),
		);
	});
});

// --- the request the client really sends -----------------------------------

interface EmittedConfig {
	sqo: { section_tipo: unknown[]; fixed_filter?: Json[]; filter_by_list?: FilterList[] };
	show?: { ddo_map?: Json[]; sqo_config?: Json; fields_separator?: string };
	search?: { ddo_map?: Json[]; sqo_config?: Json };
	choose?: { ddo_map?: Json[] };
}
interface FilterList {
	context: { tipo: string; section_tipo: string };
	datalist: { section_id: number; value: { section_tipo: string; section_id: number | string } }[];
}

/** The request_config the server emits for `link` to this caller (the client's only input). */
async function emittedConfig(link: string, principal: Principal = USER): Promise<EmittedConfig> {
	const { buildStructureContext } = await import('../../src/core/resolve/structure_context.ts');
	const { runWithRequestContext } = await import('../../src/core/security/request_context.ts');
	const context = (await runWithRequestContext(
		{ principal, session: null, requestId: 'zzlks-client', clientIp: '127.0.0.1' },
		() =>
			buildStructureContext({
				configFrom: { source: 'own', reason: 'unit-test' },
				tipo: link,
				sectionTipo: HOST,
				mode: 'edit',
				lang: LANG,
				permissions: 1,
			}),
	)) as { request_config?: (EmittedConfig & { api_engine?: string })[] } | null;
	const config = (context?.request_config ?? []).find((item) => item.api_engine === 'dedalo');
	if (config === undefined) throw new Error(`no dedalo request_config emitted for ${link}`);
	return structuredClone(config);
}

/** common.js get_ar_inverted_paths, then build_rqo_search's root → leaf path of FULL ddo clones. */
function clientPaths(ddoMap: Json[]): Json[][] {
	const leaves = ddoMap.filter((ddo) => !ddoMap.some((other) => other.parent === ddo.tipo));
	return leaves.map((leafDdo) => {
		const inverted = [leafDdo];
		for (let parent = ddoMap.find((ddo) => ddo.tipo === leafDdo.parent); parent !== undefined; ) {
			inverted.push(parent);
			const above = parent.parent;
			parent = ddoMap.find((ddo) => ddo.tipo === above);
		}
		return inverted.reverse().map((ddo) => ({
			...structuredClone(ddo),
			mode: 'list',
			section_tipo: Array.isArray(ddo.section_tipo) ? ddo.section_tipo[0] : ddo.section_tipo,
			component_tipo: ddo.tipo,
		}));
	});
}

/** view_default_autocomplete.js: the leaf one CHECKED filter_by_list box stands for. */
function checkedBox(list: FilterList, option: FilterList['datalist'][number]): Json {
	return {
		q: {
			from_component_tipo: list.context.tipo,
			section_tipo: option.value.section_tipo,
			section_id: option.value.section_id,
		},
		path: [{ section_tipo: list.context.section_tipo, component_tipo: list.context.tipo }],
		format: 'relation',
	};
}

interface ClientSearch {
	link: string;
	/** What the user typed. */
	q?: string;
	/** The checked filter_by_list boxes, as leaves; none = every box checked (the client omits them). */
	boxes?: Json[];
	/** `source.properties` the client echoes (a tool's caller). */
	properties?: Json;
}

/**
 * THE AUTOCOMPLETE'S REQUEST, built from the emitted config the way the client
 * does: common.js build_rqo_search (source, sqo, the free filter's full-ddo
 * paths, show) then service_autocomplete.js rebuild_search_query_object /
 * dedalo_engine (the `$and` wrap, `q_split`, the emitted fixed_filter groups,
 * the checked boxes under one `$or`, source.mode 'list', read_only).
 */
async function clientRqo(search: ClientSearch): Promise<Json> {
	const config = await emittedConfig(search.link);
	const searchMap = config.search?.ddo_map ?? config.show?.ddo_map ?? [];
	const sqoConfig = config.search?.sqo_config ?? config.show?.sqo_config ?? {};
	const operator = (sqoConfig.operator as string | undefined) ?? '$or';
	const free = clientPaths(searchMap).map((path) => ({
		q: search.q ?? 'zzlks*',
		q_split: true,
		path,
	}));
	const columns = (config.choose?.ddo_map ?? searchMap).map((ddo) =>
		ddo.mode === 'edit' ? { ...ddo, mode: 'list' } : ddo,
	);
	const boxes = search.boxes ?? [];
	return {
		id: 'zzlks_client_autocomplete',
		action: 'read',
		prevent_lock: true,
		source: {
			typo: 'source',
			type: 'component',
			action: 'search',
			model: 'component_portal',
			tipo: search.link,
			section_tipo: HOST,
			section_id: IN,
			mode: 'list',
			lang: LANG,
			config: { read_only: true },
			...(search.properties === undefined ? {} : { properties: search.properties }),
		},
		show: {
			ddo_map: columns,
			fields_separator: config.show?.fields_separator ?? ', ',
			columns: clientPaths(columns),
		},
		sqo: {
			mode: 'edit',
			section_tipo: config.sqo.section_tipo.map((el) => (el as { tipo?: string }).tipo ?? el),
			filter: {
				$and: [
					{ [operator]: free },
					...(config.sqo.fixed_filter ?? []),
					...(boxes.length === 0 ? [] : [{ $or: boxes }]),
				],
			},
			offset: 0,
			limit: 25,
			full_count: false,
			allow_sub_select_by_id: true,
		},
	};
}

/** Does the read door run this request with a link floor (projects lifted)? */
async function lifted(rqo: Json, principal: Principal = USER): Promise<boolean> {
	const { linkSearchReadFloor } = await import('../../src/core/security/link_search.ts');
	const { isLinkFloor } = await import('../../src/core/security/frontier_scope.ts');
	return isLinkFloor(await linkSearchReadFloor(principal, structuredClone(rqo) as never));
}

/** The one emitted filter_by_list of LIST_LINK and its box for the HOP record `hopId`. */
async function categoryBox(hopId: number): Promise<Json> {
	const list = (await emittedConfig(LIST_LINK)).sqo.filter_by_list?.[0];
	const option = list?.datalist.find((item) => Number(item.value.section_id) === hopId);
	if (list === undefined || option === undefined) {
		throw new Error(`the emitted filter_by_list offers no box for ${HOP}/${hopId}`);
	}
	return checkedBox(list, option);
}

const virtuals = (...ids: number[]) => ids.map((id) => `${VTARGET}/${id}`);

describe('the request the client really sends is lifted', () => {
	test('precondition: the emitted config carries the clauses the client copies', async () => {
		const config = await emittedConfig(LIST_LINK);
		expect(config.sqo.filter_by_list?.[0]?.context.tipo).toBe(CATEGORY);
		expect(JSON.stringify(config.sqo.fixed_filter)).toContain(FLAG);
		// neither field is a column of the link: only its sqo names them
		expect(JSON.stringify([config.show, config.search])).not.toContain(CATEGORY);
		expect(JSON.stringify([config.show, config.search])).not.toContain(FLAG);
	});

	test('every box checked (no list clause): the fixed_filter narrows every project', async () => {
		const rqo = await clientRqo({ link: LIST_LINK });
		expect(await lifted(rqo)).toBe(true);
		// OUT_B holds no FLAG: the fixed_filter drops it; OUT is of another project
		expect(await rowsOf(rqo)).toEqual(targets(IN, OUT));
	});

	test('ONE box unchecked (the reported case): the checked box is a relation leaf, still lifted', async () => {
		const rqo = await clientRqo({ link: LIST_LINK, boxes: [await categoryBox(OUT)] });
		expect(JSON.stringify(rqo)).toContain('"format":"relation"');
		expect(await lifted(rqo)).toBe(true);
		expect(await rowsOf(rqo)).toEqual(targets(OUT));
		// both boxes sent as two leaves under the one $or, and as one leaf with a q list
		const both = [await categoryBox(IN), await categoryBox(OUT)];
		expect(await rowsOf(await clientRqo({ link: LIST_LINK, boxes: both }))).toEqual(
			targets(IN, OUT),
		);
		const asList = { ...both[0], q: both.map((box) => box.q) };
		const listRqo = await clientRqo({ link: LIST_LINK, boxes: [asList] });
		expect(await lifted(listRqo)).toBe(true);
		expect(await rowsOf(listRqo)).toEqual(targets(IN, OUT));
	});

	test('a fixed_filter declared AT ANOTHER SECTION, or with no section, is a filter of the link', async () => {
		for (const link of [FIXED_LINK, NOSECTION_LINK]) {
			const rqo = await clientRqo({ link });
			expect(JSON.stringify(rqo.sqo)).toContain(FLAG);
			expect(await lifted(rqo)).toBe(true);
			expect(await rowsOf(rqo)).toEqual(targets(IN, OUT));
		}
	});

	test('a fixed_filter declared at the REAL section narrows a VIRTUAL target of every project', async () => {
		const rqo = await clientRqo({ link: VLINK });
		expect((rqo.sqo as Json).section_tipo).toEqual([VTARGET]);
		expect(await lifted(rqo)).toBe(true);
		expect(await rowsOf(rqo)).toEqual(virtuals(IN, OUT));
		// CONTROL: a section search of the virtual target stays project-limited
		const sectionSearch = structuredClone(rqo);
		Object.assign(sectionSearch.source as Json, { tipo: VTARGET, section_tipo: VTARGET });
		expect(await lifted(sectionSearch)).toBe(false);
	});

	test('presentation-only source.properties (the css a tool caller echoes) keep the lift', async () => {
		const properties = { css: { '.wrapper': { width: '50%' } }, view: 'line' };
		const rqo = await clientRqo({ link: LIST_LINK, properties });
		expect(await lifted(rqo)).toBe(true);
		expect(await rowsOf(rqo)).toEqual(targets(IN, OUT));
	});
});

describe('the client request, stepped outside the link, is not lifted', () => {
	/** LIST_LINK's request with its one checked box replaced by `box`. */
	const withBox = async (change: (box: Json) => Json): Promise<Json> =>
		clientRqo({ link: LIST_LINK, boxes: [change(await categoryBox(OUT))] });
	const qOf = (box: Json) => box.q as Json;

	const outside: [string, (box: Json) => Json][] = [
		[
			"a FORGED from_component_tipo (another component's links)",
			(box) => ({ ...box, q: { ...qOf(box), from_component_tipo: TPORTAL } }),
		],
		[
			'NO from_component_tipo (the links of every component of the row)',
			(box) => ({ ...box, q: { section_tipo: HOP, section_id: OUT } }),
		],
		[
			'a q list with ONE locator of another component',
			(box) => ({ ...box, q: [qOf(box), { ...qOf(box), from_component_tipo: TPORTAL }] }),
		],
		[
			'the path on another component than the locator names',
			(box) => ({ ...box, path: [step(TARGET, TPORTAL)] }),
		],
		[
			'a path on a component the link does not filter by',
			(box) => ({
				...box,
				q: { ...qOf(box), from_component_tipo: TPORTAL },
				path: [step(TARGET, TPORTAL)],
			}),
		],
	];
	for (const [label, change] of outside) {
		test(`${label}: only the caller's own project`, async () => {
			const rqo = await withBox(change);
			expect(await lifted(rqo)).toBe(false);
			// every record of category HOP/OUT is of another project: nothing is hers
			expect(await rowsOf(rqo)).toEqual([]);
		});
	}

	test('CONTROL: the same forged leaves are served to whoever reads every project', async () => {
		for (const [, change] of outside) {
			expect((await rowsOf(await withBox(change), ADMIN)).length).toBeGreaterThan(0);
		}
	});

	test('a TWO-STEP path under format relation is not lifted', async () => {
		// the first step and the locator are the link's own filter field: only the second step is wrong
		const rqo = await withBox((box) => ({
			...box,
			path: [step(TARGET, CATEGORY), step(HOP, HOP_NAME)],
		}));
		expect(await lifted(rqo)).toBe(false);
	});

	test("the legacy 'function' form and a q that is no locator are not lifted", async () => {
		const legacy = await withBox((box) => ({
			path: box.path,
			format: 'function',
			use_function: 'relations_flat_fct_st_si',
			q: `${CATEGORY}_${HOP}_${OUT}`,
		}));
		expect(await lifted(legacy)).toBe(false);
		const formatOnly = await withBox((box) => ({ ...box, format: 'function' }));
		expect(await lifted(formatOnly)).toBe(false);
		for (const q of ['text', [], [[qOf(await categoryBox(OUT))]], null]) {
			expect(await lifted(await withBox((box) => ({ ...box, q })))).toBe(false);
		}
	});

	test('a filter_by_list field takes a locator of a section the list offers: never a value q', async () => {
		// the same box as a plain value leaf (no format): a q the client authors
		const asValue = await withBox((box) => ({ q: box.q, path: box.path }));
		expect(await lifted(asValue)).toBe(false);
		expect(await lifted(await withBox((box) => ({ q: '*', path: box.path })))).toBe(false);
		const elsewhere = await withBox((box) => ({
			...box,
			q: { from_component_tipo: CATEGORY, section_tipo: OTHER, section_id: OUT },
		}));
		expect(await lifted(elsewhere)).toBe(false);
	});

	test('a filter_by_list box is one the caller is OFFERED: a record, and one their dd478 list admits', async () => {
		// CONTROL: the listed user's own box (HOP IN) lifts, as anyone's does
		const own = await clientRqo({ link: LIST_LINK, boxes: [await categoryBox(IN)] });
		expect(await lifted(own, LISTED)).toBe(true);
		expect(await rowsOf(own, LISTED)).toEqual(targets(IN));
		// HOP OUT is withheld from them: OUT links it, and is of another project
		const withheld = await clientRqo({ link: LIST_LINK, boxes: [await categoryBox(OUT)] });
		expect(await rowsOf(withheld)).toEqual(targets(OUT));
		expect(await lifted(withheld, LISTED)).toBe(false);
		expect(await rowsOf(withheld, LISTED)).not.toContain(`${TARGET}/${OUT}`);
		// no record named: "links any category" is not a box
		const anyOne = await withBox((box) => ({
			...box,
			q: { from_component_tipo: CATEGORY, section_tipo: HOP },
		}));
		expect(await lifted(anyOne)).toBe(false);
	});

	test('a fixed_filter field takes ONLY the leaf the server resolved: another q is not lifted', async () => {
		const withQ = async (q: string): Promise<Json> => {
			const rqo = await clientRqo({ link: FIXED_LINK });
			const groups = (rqo.sqo as { filter: { $and: Json[] } }).filter.$and;
			const fixed = groups.find((group) => JSON.stringify(group).includes(FLAG));
			const serverLeaf = (Object.values(fixed ?? {})[0] as Json[])[0] as Json;
			serverLeaf.q = q;
			return rqo;
		};
		expect(await lifted(await withQ('zzflag*'))).toBe(true); // CONTROL: the server's own q
		// OUT is flagged 'zzflag yes': a client value there must not tell hit from miss
		const hit = await withQ('zzflag y*');
		expect(await lifted(hit)).toBe(false);
		expect(await rowsOf(hit)).toEqual(MINE);
		expect(await rowsOf(await withQ('zzflag n*'))).toEqual([]);
	});

	test('a fixed_filter field is a FILTER root only: never an order, never a column', async () => {
		const ordered = await clientRqo({ link: FIXED_LINK });
		Object.assign(ordered.sqo as Json, {
			order: [{ direction: 'ASC', path: [step(TARGET, FLAG)] }],
		});
		expect(await lifted(ordered)).toBe(false);
		expect(await rowsOf(ordered)).toEqual(MINE);
		const shown = await clientRqo({ link: FIXED_LINK });
		const show = shown.show as { ddo_map: Json[] };
		show.ddo_map.push(column(FLAG, FIXED_LINK));
		expect(await lifted(shown)).toBe(false);
		expect(await rowsOf(shown)).toEqual(MINE);
	});

	test('source.properties with a key that is not presentation is not lifted', async () => {
		for (const properties of [
			{ css: {}, source: {} },
			{ css: {}, mode: 'list' },
			{ css: {}, zz_unknown_key: true },
			['css'],
		]) {
			const rqo = await clientRqo({ link: LIST_LINK, properties: properties as Json });
			expect(await lifted(rqo)).toBe(false);
		}
	});
});
