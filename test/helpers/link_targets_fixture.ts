/**
 * THE LINK-TARGETS SITUATION — the user story of
 * WC-2026-12-30-link-targets-not-project-scoped, built once for the acceptance gates
 * (test/unit/link_targets_acceptance_native.test.ts, link_targets_limits_native.test.ts).
 *
 * THE RULING (owner, 2026-12-30). A link always resolves its data: who may read the
 * link sees what it shows of the target, whatever PROJECT the target is in, and may
 * search for it and set it. Opening or editing the target record itself still needs
 * access to that record. The per-user record list (dd478) is a hard removal: a record
 * outside it is never shown, searched, picked or labelled, for an admin too.
 *
 * THE SITUATION mirrors the real case (a host section > portal Type > select
 * Catalogue, where a regular user read "(restricted)" and could not find a type of
 * another project). Scratch TLD `zzlnk` (→ matrix_test):
 *
 *   CATALOGUE  project-gated.   1 inside · 2 outside · 3 inside, off the dd478 lists
 *   TYPE       project-gated.   name, select → CATALOGUE, a SECRET no link shows
 *                               1 inside → cat 1 · 2 outside → cat 2
 *                               3 inside, off the dd478 lists → cat 1 · 4 outside → cat 3
 *   HOST       project-gated.   title, portal → TYPE (shows name + catalogue),
 *                               select / check_box / radio_button → CATALOGUE,
 *                               portal → Users, portal → search presets,
 *                               a portal nobody is granted that shows the SECRET
 *                               1 → type 2 · 2 → type 1 · 3 → type 3 · 4 empty (the pick
 *                               target) · 5 in the OTHER project · 6 → type 4
 *   OTHER      a section nobody is granted, with a portal → TYPE showing the SECRET
 *
 * THE IDENTITIES (ordinary dd128 / dd234 / dd153 records at explicit ids this file owns):
 *
 *   USER          non-admin, project IN, writer profile
 *   USER_LISTED   the same, plus a dd478 list on TYPE [1,2,4] and CATALOGUE [1,2]
 *   ADMIN_LISTED  global admin, writer profile, the same dd478 list
 *   ADMIN         global admin, writer profile, no list
 *   READER        non-admin, project IN, reader profile (level 1 everywhere it has one)
 *   FOREIGN       non-admin, project OUT — a user USER may not see in the Users section
 *
 * The writer profile holds TYPE and CATALOGUE at 2, the SECRET included: what keeps
 * an outside record closed to USER is the PROJECT, never a missing grant.
 */

import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import {
	deleteMatrixRecord,
	insertMatrixRecordWithExplicitId,
} from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearDatalistCache } from '../../src/core/relations/datalist.ts';
import { clearUserFilterRecordsCache } from '../../src/core/security/filter_records.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { countActivityRows, sweepActivityRows } from './activity_rows.ts';

// --- structure ---------------------------------------------------------------

const TLD = 'zzlnk';
export const HOST = `${TLD}1`;
export const H_TITLE = `${TLD}2`;
export const H_FILTER = `${TLD}3`;
/** component_portal → TYPE, showing the type's name and its catalogue. */
export const H_PORTAL = `${TLD}4`;
export const H_SELECT = `${TLD}5`;
export const H_CHECK = `${TLD}6`;
export const H_RADIO = `${TLD}7`;
/** component_portal → the Users section (dd128), showing the user name. */
export const H_USERS = `${TLD}8`;
/** component_portal → the search presets (dd623), showing the preset name. */
export const H_PRESETS = `${TLD}9`;
/** component_portal → TYPE showing the SECRET. NO identity is granted it. */
export const H_DENIED = `${TLD}10`;

export const TYPE = `${TLD}20`;
export const T_NAME = `${TLD}21`;
export const T_FILTER = `${TLD}22`;
/** component_select → CATALOGUE. */
export const T_CAT = `${TLD}23`;
/** component_input_text no granted link shows. */
export const T_SECRET = `${TLD}24`;

export const CAT = `${TLD}30`;
export const C_NAME = `${TLD}31`;
export const C_FILTER = `${TLD}32`;

/** A section nobody is granted; its portal → TYPE shows the SECRET. */
export const OTHER = `${TLD}40`;
export const O_PORTAL = `${TLD}41`;

export const USERS = 'dd128';
export const USER_NAME = 'dd132';
export const PRESETS = 'dd623';
export const PRESET_NAME = 'dd624';
const PRESET_OWNER = 'dd654';

// --- ids -----------------------------------------------------------------------

export const USER_ID = 962001;
export const USER_LISTED_ID = 962002;
export const ADMIN_LISTED_ID = 962003;
export const ADMIN_ID = 962004;
export const READER_ID = 962005;
export const FOREIGN_ID = 962006;
const WRITER_PROFILE_ID = 962011;
const READER_PROFILE_ID = 962012;
export const PROJECT_IN = 962021;
export const PROJECT_OUT = 962022;
export const PRESET_MINE = 962031;
export const PRESET_THEIRS = 962032;

export const TYPE_IN = 1;
export const TYPE_OUT = 2;
/** Inside the project, but off the dd478 lists. */
export const TYPE_WITHHELD = 3;
/** Outside the project, never linked at install: the record the story picks. */
export const TYPE_OUT_FREE = 4;

export const CAT_IN = 1;
export const CAT_OUT = 2;
export const CAT_WITHHELD = 3;

export const HOST_TO_OUT = 1;
export const HOST_TO_IN = 2;
export const HOST_TO_WITHHELD = 3;
export const HOST_EMPTY = 4;
export const HOST_OTHER_PROJECT = 5;
export const HOST_TO_OUT_FREE = 6;

// --- values --------------------------------------------------------------------

export const TYPE_NAMES: Record<number, string> = {
	[TYPE_IN]: 'Alpha inside',
	[TYPE_OUT]: 'Beta outside',
	[TYPE_WITHHELD]: 'Gamma withheld',
	[TYPE_OUT_FREE]: 'Delta outside',
};
/** `agate` (type 4) sorts before `basalt` (type 2): an order by SECRET flips ids 2 and 4. */
export const TYPE_SECRETS: Record<number, string> = {
	[TYPE_IN]: 'zzlnk vault amber',
	[TYPE_OUT]: 'zzlnk vault basalt',
	[TYPE_WITHHELD]: 'zzlnk vault cobalt',
	[TYPE_OUT_FREE]: 'zzlnk vault agate',
};
export const CAT_NAMES: Record<number, string> = {
	[CAT_IN]: 'Catalogue inside',
	[CAT_OUT]: 'Catalogue outside',
	[CAT_WITHHELD]: 'Catalogue withheld',
};
export const HOST_TITLES: Record<number, string> = {
	[HOST_TO_OUT]: 'Host one',
	[HOST_TO_IN]: 'Host two',
	[HOST_TO_WITHHELD]: 'Host three',
	[HOST_EMPTY]: 'Host four',
	[HOST_OTHER_PROJECT]: 'Host five',
	[HOST_TO_OUT_FREE]: 'Host six',
};
export const USER_NAMES: Record<number, string> = {
	[USER_ID]: 'zzlnk_user',
	[USER_LISTED_ID]: 'zzlnk_user_listed',
	[ADMIN_LISTED_ID]: 'zzlnk_admin_listed',
	[ADMIN_ID]: 'zzlnk_admin',
	[READER_ID]: 'zzlnk_reader',
	[FOREIGN_ID]: 'zzlnk_foreign',
};
export const PRESET_NAMES: Record<number, string> = {
	[PRESET_MINE]: 'zzlnk preset mine',
	[PRESET_THEIRS]: 'zzlnk preset theirs',
};

/** The dd478 lists of the two LISTED identities: what they are ALLOWED. */
export const LISTED_TYPES = [TYPE_IN, TYPE_OUT, TYPE_OUT_FREE];
export const LISTED_CATS = [CAT_IN, CAT_OUT];

export const DATA_LANG = 'lg-nolan';
export const LANG = 'lg-eng';

const text = (value: string) => [{ id: 1, lang: DATA_LANG, value }];

export const locator = (from: string, sectionTipo: string, sectionId: number, id = 1) => ({
	id,
	type: 'dd151',
	section_id: sectionId,
	section_tipo: sectionTipo,
	from_component_tipo: from,
});

/** A request_config targeting `sections` and showing `ddoMap`. */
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

const shows = (tipo: string, sectionTipo: string) => ({
	tipo,
	parent: 'self',
	section_tipo: sectionTipo,
});

const CATALOGUE_LINK = configOf([CAT], [{ tipo: C_NAME, parent: 'self', section_tipo: 'self' }]);
const SECRET_LINK = configOf([TYPE], [shows(T_NAME, TYPE), shows(T_SECRET, TYPE)]);

const typeRecord = (id: number, project: number, catalogue: number) => ({
	section_tipo: TYPE,
	section_id: id,
	columns: {
		string: { [T_NAME]: text(TYPE_NAMES[id] ?? ''), [T_SECRET]: text(TYPE_SECRETS[id] ?? '') },
		relation: {
			[T_FILTER]: [locator(T_FILTER, 'dd153', project)],
			[T_CAT]: [locator(T_CAT, CAT, catalogue)],
		},
	},
});

const catRecord = (id: number, project: number) => ({
	section_tipo: CAT,
	section_id: id,
	columns: {
		string: { [C_NAME]: text(CAT_NAMES[id] ?? '') },
		relation: { [C_FILTER]: [locator(C_FILTER, 'dd153', project)] },
	},
});

const hostRecord = (id: number, project: number, relation: Record<string, unknown[]>) => ({
	section_tipo: HOST,
	section_id: id,
	columns: {
		string: { [H_TITLE]: text(HOST_TITLES[id] ?? '') },
		relation: { [H_FILTER]: [locator(H_FILTER, 'dd153', project)], ...relation },
	},
});

const component = (
	tipo: string,
	parent: string,
	model: string,
	order: number,
	properties?: Record<string, unknown>,
) => ({
	tipo,
	parent,
	model,
	order_number: order,
	term: { 'lg-eng': tipo },
	...(properties === undefined ? {} : { properties }),
});

const section = (tipo: string, label: string) => ({
	tipo,
	parent: 'test1',
	model: 'section',
	term: { 'lg-eng': label },
	relations: [{ tipo: 'test24' }],
});

export const LINK_SITUATION = situation({
	name: 'link targets are not project-scoped',
	tld: TLD,
	nodes: [
		section(HOST, 'Hosts'),
		component(H_TITLE, HOST, 'component_input_text', 1),
		component(H_FILTER, HOST, 'component_filter', 2),
		component(
			H_PORTAL,
			HOST,
			'component_portal',
			3,
			configOf([TYPE], [shows(T_NAME, TYPE), shows(T_CAT, TYPE)]),
		),
		component(H_SELECT, HOST, 'component_select', 4, CATALOGUE_LINK),
		component(H_CHECK, HOST, 'component_check_box', 5, CATALOGUE_LINK),
		component(H_RADIO, HOST, 'component_radio_button', 6, CATALOGUE_LINK),
		component(H_USERS, HOST, 'component_portal', 7, configOf([USERS], [shows(USER_NAME, USERS)])),
		component(
			H_PRESETS,
			HOST,
			'component_portal',
			8,
			configOf([PRESETS], [shows(PRESET_NAME, PRESETS)]),
		),
		component(H_DENIED, HOST, 'component_portal', 9, SECRET_LINK),
		section(TYPE, 'Types'),
		component(T_NAME, TYPE, 'component_input_text', 1),
		component(T_FILTER, TYPE, 'component_filter', 2),
		component(T_CAT, TYPE, 'component_select', 3, CATALOGUE_LINK),
		component(T_SECRET, TYPE, 'component_input_text', 4),
		section(CAT, 'Catalogues'),
		component(C_NAME, CAT, 'component_input_text', 1),
		component(C_FILTER, CAT, 'component_filter', 2),
		section(OTHER, 'Other'),
		component(O_PORTAL, OTHER, 'component_portal', 1, SECRET_LINK),
	],
	records: [
		catRecord(CAT_IN, PROJECT_IN),
		catRecord(CAT_OUT, PROJECT_OUT),
		catRecord(CAT_WITHHELD, PROJECT_IN),
		typeRecord(TYPE_IN, PROJECT_IN, CAT_IN),
		typeRecord(TYPE_OUT, PROJECT_OUT, CAT_OUT),
		typeRecord(TYPE_WITHHELD, PROJECT_IN, CAT_IN),
		typeRecord(TYPE_OUT_FREE, PROJECT_OUT, CAT_WITHHELD),
		hostRecord(HOST_TO_OUT, PROJECT_IN, {
			[H_PORTAL]: [locator(H_PORTAL, TYPE, TYPE_OUT)],
			[H_DENIED]: [locator(H_DENIED, TYPE, TYPE_OUT)],
			[H_SELECT]: [locator(H_SELECT, CAT, CAT_OUT)],
			[H_CHECK]: [locator(H_CHECK, CAT, CAT_IN, 1), locator(H_CHECK, CAT, CAT_OUT, 2)],
			[H_RADIO]: [locator(H_RADIO, CAT, CAT_OUT)],
			[H_USERS]: [locator(H_USERS, USERS, FOREIGN_ID)],
			[H_PRESETS]: [locator(H_PRESETS, PRESETS, PRESET_THEIRS)],
		}),
		hostRecord(HOST_TO_IN, PROJECT_IN, {
			[H_PORTAL]: [locator(H_PORTAL, TYPE, TYPE_IN)],
			[H_USERS]: [locator(H_USERS, USERS, USER_ID)],
			[H_PRESETS]: [locator(H_PRESETS, PRESETS, PRESET_MINE)],
		}),
		hostRecord(HOST_TO_WITHHELD, PROJECT_IN, {
			[H_PORTAL]: [locator(H_PORTAL, TYPE, TYPE_WITHHELD)],
			[H_SELECT]: [locator(H_SELECT, CAT, CAT_WITHHELD)],
			[H_CHECK]: [locator(H_CHECK, CAT, CAT_WITHHELD)],
		}),
		hostRecord(HOST_EMPTY, PROJECT_IN, {}),
		hostRecord(HOST_OTHER_PROJECT, PROJECT_OUT, {
			[H_PORTAL]: [locator(H_PORTAL, TYPE, TYPE_IN)],
		}),
		hostRecord(HOST_TO_OUT_FREE, PROJECT_IN, {
			[H_PORTAL]: [locator(H_PORTAL, TYPE, TYPE_OUT_FREE)],
		}),
	],
});

// --- identities ----------------------------------------------------------------

const grant = (id: number, sectionTipo: string, tipo: string, value: number) => ({
	id,
	tipo,
	section_tipo: sectionTipo,
	value,
});

/** Every (section, component) pair the two profiles hold, at `level`. */
function grantsAt(level: number, pairs: readonly (readonly [string, string])[]) {
	return pairs.map(([sectionTipo, tipo], index) => grant(index + 1, sectionTipo, tipo, level));
}

const HOST_PAIRS = [HOST, H_TITLE, H_FILTER, H_PORTAL, H_SELECT, H_CHECK, H_RADIO, H_USERS].map(
	(tipo) => [HOST, tipo] as const,
);
const TARGET_PAIRS = [
	[TYPE, TYPE],
	[TYPE, T_NAME],
	[TYPE, T_FILTER],
	[TYPE, T_CAT],
	[TYPE, T_SECRET],
	[CAT, CAT],
	[CAT, C_NAME],
	[CAT, C_FILTER],
] as const;

/**
 * The writer profile. H_DENIED and OTHER are deliberately absent; the (HOST,
 * O_PORTAL) row is a PLANTED grant for a component that is not HOST's — only the
 * membership law refuses a request naming it.
 */
const WRITER_GRANTS = grantsAt(2, [
	...HOST_PAIRS,
	[HOST, H_PRESETS],
	...TARGET_PAIRS,
	[PRESETS, PRESETS],
	[PRESETS, PRESET_NAME],
	[HOST, O_PORTAL],
]);
const READER_GRANTS = grantsAt(1, [...HOST_PAIRS, [HOST, H_PRESETS], ...TARGET_PAIRS]);

const LISTED = [
	{ id: 1, tipo: TYPE, value: LISTED_TYPES },
	{ id: 2, tipo: CAT, value: LISTED_CATS },
];

interface Identity {
	id: number;
	admin: boolean;
	profile: number;
	project: number | null;
	listed: boolean;
}

const IDENTITIES: readonly Identity[] = [
	{ id: USER_ID, admin: false, profile: WRITER_PROFILE_ID, project: PROJECT_IN, listed: false },
	{
		id: USER_LISTED_ID,
		admin: false,
		profile: WRITER_PROFILE_ID,
		project: PROJECT_IN,
		listed: true,
	},
	{ id: ADMIN_LISTED_ID, admin: true, profile: WRITER_PROFILE_ID, project: null, listed: true },
	{ id: ADMIN_ID, admin: true, profile: WRITER_PROFILE_ID, project: null, listed: false },
	{ id: READER_ID, admin: false, profile: READER_PROFILE_ID, project: PROJECT_IN, listed: false },
	{ id: FOREIGN_ID, admin: false, profile: READER_PROFILE_ID, project: PROJECT_OUT, listed: false },
];

/** Every identity-table record this fixture owns: [table, section, id]. */
const OWNED: readonly (readonly [string, string, number])[] = [
	...IDENTITIES.map((identity) => ['matrix_users', USERS, identity.id] as const),
	['matrix_profiles', 'dd234', WRITER_PROFILE_ID],
	['matrix_profiles', 'dd234', READER_PROFILE_ID],
	['matrix_projects', 'dd153', PROJECT_IN],
	['matrix_projects', 'dd153', PROJECT_OUT],
	['matrix_list', PRESETS, PRESET_MINE],
	['matrix_list', PRESETS, PRESET_THEIRS],
];

/** The ids are explicit and far above any installed record: refuse anything else. */
const OWNED_FLOOR = 962000;

export function clearLinkTargetCaches(): void {
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
	clearUserFilterRecordsCache();
	clearDatalistCache();
}

const yesNo = (from: string, yes: boolean) => locator(from, 'dd64', yes ? 1 : 2);

function userColumns(identity: Identity) {
	const relation: Record<string, unknown[]> = {
		dd131: [yesNo('dd131', true)],
		dd244: [yesNo('dd244', identity.admin)],
		dd515: [yesNo('dd515', false)],
		dd1725: [locator('dd1725', 'dd234', identity.profile)],
	};
	if (identity.project !== null) relation.dd170 = [locator('dd170', 'dd153', identity.project)];
	return {
		string: { [USER_NAME]: text(USER_NAMES[identity.id] ?? '') },
		relation,
		...(identity.listed ? { misc: { dd478: LISTED } } : {}),
	};
}

const presetColumns = (id: number, owner: number) => ({
	string: { [PRESET_NAME]: text(PRESET_NAMES[id] ?? '') },
	relation: { [PRESET_OWNER]: [locator(PRESET_OWNER, USERS, owner)] },
});

async function sweepOwned(): Promise<number> {
	let removed = 0;
	for (const [table, sectionTipo, id] of OWNED) {
		if (id < OWNED_FLOOR) throw new Error(`link_targets_fixture: id ${id} is not a scratch id`);
		removed += await deleteMatrixRecord(table, sectionTipo, id);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[sectionTipo, id],
		);
	}
	clearLinkTargetCaches();
	return removed;
}

async function ownedResidue(): Promise<number> {
	let residue = 0;
	for (const [table, sectionTipo, id] of OWNED) {
		const rows = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${table}" WHERE section_tipo = $1 AND section_id = $2`,
			[sectionTipo, id],
		)) as { n: number }[];
		residue += rows[0]?.n ?? 0;
	}
	return residue;
}

/** Build the situation and mint the identities. Idempotent: a crashed run is swept first. */
export async function installLinkTargetsFixture(): Promise<void> {
	await assertTestDatabase('installLinkTargetsFixture');
	await sweepOwned();
	await ensureSituation(LINK_SITUATION);
	const insert = (table: string, sectionTipo: string, id: number, columns: object) =>
		insertMatrixRecordWithExplicitId(table, sectionTipo, id, columns);
	await insert('matrix_projects', 'dd153', PROJECT_IN, {
		string: { dd156: [{ id: 1, lang: LANG, value: 'zzlnk project in' }] },
	});
	await insert('matrix_projects', 'dd153', PROJECT_OUT, {
		string: { dd156: [{ id: 1, lang: LANG, value: 'zzlnk project out' }] },
	});
	await insert('matrix_profiles', 'dd234', WRITER_PROFILE_ID, {
		string: { dd237: [{ id: 1, lang: LANG, value: 'zzlnk writer profile' }] },
		misc: { dd774: WRITER_GRANTS },
	});
	await insert('matrix_profiles', 'dd234', READER_PROFILE_ID, {
		string: { dd237: [{ id: 1, lang: LANG, value: 'zzlnk reader profile' }] },
		misc: { dd774: READER_GRANTS },
	});
	for (const identity of IDENTITIES) {
		await insert('matrix_users', USERS, identity.id, userColumns(identity));
	}
	await insert('matrix_list', PRESETS, PRESET_MINE, presetColumns(PRESET_MINE, USER_ID));
	await insert('matrix_list', PRESETS, PRESET_THEIRS, presetColumns(PRESET_THEIRS, FOREIGN_ID));
	clearLinkTargetCaches();
}

/**
 * Tear everything down and COUNT what is left: situation rows (matrix, Time Machine,
 * counters, nodes), identity records and activity rows. The gate asserts 0.
 */
export async function removeLinkTargetsFixture(): Promise<{
	identitiesRemoved: number;
	residue: number;
}> {
	await assertTestDatabase('removeLinkTargetsFixture');
	const identitiesRemoved = await sweepOwned();
	let residue = await dropSituation(LINK_SITUATION);
	residue += await ownedResidue();
	const tipos = LINK_SITUATION.nodes.map((node) => node.tipo);
	for (const tipo of tipos) await sweepActivityRows(tipo);
	for (const tipo of tipos) residue += await countActivityRows(tipo);
	return { identitiesRemoved, residue };
}

/** How many identity-table records {@link installLinkTargetsFixture} mints. */
export const OWNED_RECORD_COUNT = OWNED.length;

// --- principals ------------------------------------------------------------------

export interface Cast {
	user: Principal;
	userListed: Principal;
	adminListed: Principal;
	admin: Principal;
	reader: Principal;
}

export async function resolveCast(): Promise<Cast> {
	clearLinkTargetCaches();
	return {
		user: await resolvePrincipal(USER_ID),
		userListed: await resolvePrincipal(USER_LISTED_ID),
		adminListed: await resolvePrincipal(ADMIN_LISTED_ID),
		admin: await resolvePrincipal(ADMIN_ID),
		reader: await resolvePrincipal(READER_ID),
	};
}

// --- the API door ------------------------------------------------------------------

export interface Item {
	typo?: unknown;
	tipo?: string;
	section_tipo?: string;
	section_id?: unknown;
	entries?: Record<string, unknown>[];
	datalist?: { section_id?: unknown; label?: unknown; value?: Record<string, unknown> }[];
	pagination?: { total?: unknown };
	[key: string]: unknown;
}

export interface Answer {
	status: number;
	errorCode: string | null;
	/** Every data item except the `sections` envelope. */
	items: Item[];
	context: Record<string, unknown>[];
	/** The section_ids of the `sections` envelope, in the order served. */
	rows: number[];
	total: unknown;
	/** The whole body, serialized: what the browser received. */
	text: string;
}

function contextFor(principal: Principal) {
	const token = createSession(principal.userId, `zzlnk_${principal.userId}`, false);
	const session = getSession(token);
	return {
		requestId: 'link-targets',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal,
	};
}

/**
 * Send one request through the public API door as `principal`, as the browser does.
 * The door saves too, so it asks the marker first like every test-data writer.
 */
export async function send(rqo: Record<string, unknown>, principal: Principal): Promise<Answer> {
	await assertTestDatabase('sendLinkTargetsRequest');
	clearLinkTargetCaches();
	const result = await dispatchRqo(structuredClone(rqo) as never, contextFor(principal) as never);
	const body = result.body as {
		data?: { data?: Item[]; context?: Record<string, unknown>[]; total?: unknown };
		error?: { code?: string };
	};
	const data = Array.isArray(body.data?.data) ? body.data.data : [];
	const envelope = data.find((item) => item.typo === 'sections');
	return {
		status: result.status,
		errorCode: body.error?.code ?? null,
		items: data.filter((item) => item.typo !== 'sections'),
		context: body.data?.context ?? [],
		rows: (envelope?.entries ?? []).map((entry) => Number(entry.section_id)),
		total: body.data?.total ?? null,
		text: JSON.stringify(result.body),
	};
}

// --- requests, as the client builds them -------------------------------------------

const BASE = { dd_api: 'dd_core_api', prevent_lock: true };

/** A section read (common.js build_rqo_show): one record in edit, or the list. */
export function sectionRead(
	sectionTipo: string,
	options: {
		mode?: 'edit' | 'list';
		sectionId?: number;
		filter?: Record<string, unknown>;
		sqoExtra?: Record<string, unknown>;
		show?: Record<string, unknown>[];
	} = {},
): Record<string, unknown> {
	const mode = options.mode ?? 'edit';
	const pins =
		options.sectionId === undefined
			? {}
			: {
					filter_by_locators: [
						{ section_tipo: sectionTipo, section_id: String(options.sectionId) },
					],
				};
	return {
		...BASE,
		action: 'read',
		options: {},
		source: {
			typo: 'source',
			model: 'section',
			tipo: sectionTipo,
			section_tipo: sectionTipo,
			action: 'search',
			mode,
			lang: LANG,
			session_save: false,
		},
		sqo: {
			section_tipo: [sectionTipo],
			limit: mode === 'edit' ? 1 : 50,
			offset: 0,
			...pins,
			...(options.filter === undefined ? {} : { filter: options.filter }),
			...options.sqoExtra,
		},
		...(options.show === undefined ? {} : { show: { ddo_map: options.show } }),
	};
}

/** A result column of a link, as the client names it: the link's own ddo, in list mode. */
export const column = (tipo: string, sectionTipo: string, parent: string) => ({
	tipo,
	section_tipo: sectionTipo,
	parent,
	mode: 'list',
});

/** The columns each link's own config shows (what the client echoes back as `show`). */
const LINK_COLUMNS: Record<string, Record<string, unknown>[]> = {
	[H_PORTAL]: [column(T_NAME, TYPE, H_PORTAL), column(T_CAT, TYPE, H_PORTAL)],
	[H_USERS]: [column(USER_NAME, USERS, H_USERS)],
	[H_PRESETS]: [column(PRESET_NAME, PRESETS, H_PRESETS)],
	[H_SELECT]: [column(C_NAME, CAT, H_SELECT)],
};

/** The HOST list's columns: title, the type link with its two columns, the three option links. */
export const HOST_LIST_COLUMNS = [
	column(H_TITLE, HOST, HOST),
	column(H_PORTAL, HOST, HOST),
	...(LINK_COLUMNS[H_PORTAL] ?? []),
	column(H_SELECT, HOST, HOST),
	column(H_CHECK, HOST, HOST),
	column(H_RADIO, HOST, HOST),
];

/** One filter leaf: `q` on a path of [section, component] steps. */
export const leaf = (q: string, ...steps: (readonly [string, string])[]) => ({
	q,
	path: steps.map(([sectionTipo, componentTipo]) => ({
		section_tipo: sectionTipo,
		component_tipo: componentTipo,
	})),
});

/** A leaf whose q is a locator: the value a search-panel pick puts in the filter. */
export const locatorLeaf = (
	componentTipo: string,
	sectionTipo: string,
	target: { section_tipo: string; section_id: number },
) => ({
	q: [{ ...target, section_id: String(target.section_id), from_component_tipo: componentTipo }],
	path: [{ section_tipo: sectionTipo, component_tipo: componentTipo }],
});

export interface LinkSearchShape {
	/** The link the search is made through (default H_PORTAL). */
	tipo?: string;
	model?: string;
	/** The section the link is claimed to be of (default HOST). */
	sourceSection?: string;
	/** The mode of the link: `edit` (the form) or `search` (the search panel). */
	mode?: 'edit' | 'search';
	sections?: string[];
	/** The filter leaves (default: `q` on the type name). */
	leaves?: Record<string, unknown>[];
	show?: Record<string, unknown>[];
	sqoExtra?: Record<string, unknown>;
	sourceExtra?: Record<string, unknown>;
}

/**
 * The autocomplete search of a link (common.js build_rqo_search +
 * service_autocomplete): source = the component, callers = its section root.
 */
export function linkSearch(q: string, shape: LinkSearchShape = {}): Record<string, unknown> {
	const sourceSection = shape.sourceSection ?? HOST;
	const sections = shape.sections ?? [TYPE];
	const mode = shape.mode ?? 'edit';
	const rqo: Record<string, unknown> = {
		...BASE,
		action: 'read',
		source: {
			typo: 'source',
			type: 'component',
			tipo: shape.tipo ?? H_PORTAL,
			section_tipo: sourceSection,
			action: 'search',
			model: shape.model ?? 'component_portal',
			mode,
			lang: LANG,
			callers: [{ tipo: sourceSection, section_tipo: sourceSection, mode: 'edit' }],
			...shape.sourceExtra,
		},
		sqo: {
			mode,
			section_tipo: sections,
			limit: 25,
			offset: 0,
			full_count: false,
			allow_sub_select_by_id: true,
			filter: { $or: shape.leaves ?? [leaf(q, [TYPE, T_NAME])] },
			...shape.sqoExtra,
		},
	};
	rqo.show = { ddo_map: shape.show ?? LINK_COLUMNS[shape.tipo ?? H_PORTAL] ?? [] };
	return rqo;
}

/** The same request at the count door. */
export const asCount = (rqo: Record<string, unknown>) => ({ ...rqo, action: 'count' });

/** A component's own read of one host record (the refresh after a change). */
export function componentRead(
	tipo: string,
	model: string,
	sectionTipo: string,
	sectionId: number | string,
	sourceExtra: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		...BASE,
		action: 'read',
		source: {
			typo: 'source',
			type: 'component',
			action: 'get_data',
			model,
			tipo,
			section_tipo: sectionTipo,
			section_id: sectionId,
			mode: 'edit',
			lang: LANG,
			...sourceExtra,
		},
	};
}

/** A component save (component_common.js change_value → save). */
export function componentSave(
	tipo: string,
	model: string,
	sectionTipo: string,
	sectionId: number | string,
	changedData: Record<string, unknown>[],
	sourceExtra: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		...BASE,
		action: 'save',
		source: {
			typo: 'source',
			type: 'component',
			model,
			tipo,
			section_tipo: sectionTipo,
			section_id: String(sectionId),
			mode: 'edit',
			lang: LANG,
			action: null,
			...sourceExtra,
		},
		data: {
			section_id: String(sectionId),
			section_tipo: sectionTipo,
			tipo,
			lang: DATA_LANG,
			from_component_tipo: tipo,
			changed_data: changedData,
		},
	};
}

/** The locator a pick sends (component_portal.js link_record): raw, as the row gave it. */
export const picked = (from: string, sectionTipo: string, sectionId: number) => ({
	section_tipo: sectionTipo,
	section_id: String(sectionId),
	from_component_tipo: from,
});

/** The search-panel chip: resolve_data of locators the client holds in its filter. */
export function resolveChips(
	tipo: string,
	model: string,
	value: Record<string, unknown>[],
	extra: { show?: Record<string, unknown>[] } = {},
): Record<string, unknown> {
	const rqo: Record<string, unknown> = {
		...BASE,
		action: 'read',
		source: {
			typo: 'source',
			type: 'component',
			model,
			tipo,
			section_tipo: HOST,
			section_id: 'search_1',
			mode: 'search',
			lang: LANG,
			action: 'resolve_data',
			value,
		},
	};
	if (extra.show !== undefined) rqo.show = { ddo_map: extra.show };
	return rqo;
}

// --- reading an answer -----------------------------------------------------------------

/** The data items of `tipo` (optionally of one record). */
export function itemsOf(answer: Answer, tipo: string, sectionId?: number): Item[] {
	return answer.items.filter(
		(item) =>
			item.tipo === tipo && (sectionId === undefined || Number(item.section_id) === sectionId),
	);
}

/** [section_tipo, section_id] of every locator the item of `tipo` on `sectionId` carries. */
export function targetsOf(answer: Answer, tipo: string, sectionId?: number): [string, number][] {
	return itemsOf(answer, tipo, sectionId).flatMap((item) =>
		(item.entries ?? []).map(
			(entry) => [String(entry.section_tipo), Number(entry.section_id)] as [string, number],
		),
	);
}

/** One entry as text: a literal's `value`, or the label a list cell carries as a plain string. */
const entryText = (entry: unknown): string =>
	typeof entry === 'string' ? entry : String((entry as { value?: unknown }).value);

/**
 * The texts the items of `tipo` carry, keyed by the record they belong to (the
 * record the item is OF: a type's name is keyed by the type's id).
 */
export function valuesOf(answer: Answer, tipo: string): Record<number, string[]> {
	const out: Record<number, string[]> = {};
	for (const item of itemsOf(answer, tipo)) {
		const values = ((item.entries ?? []) as unknown[]).map(entryText);
		const key = Number(item.section_id);
		out[key] = [...new Set([...(out[key] ?? []), ...values])];
	}
	return out;
}

/** The option list of the item of `tipo` on `sectionId`: [id, label], by id. */
export function optionsOf(answer: Answer, tipo: string, sectionId?: number): [number, string][] {
	const item = itemsOf(answer, tipo, sectionId).find((candidate) =>
		Array.isArray(candidate.datalist),
	);
	return (item?.datalist ?? [])
		.map((option) => [Number(option.section_id), String(option.label)] as [number, string])
		.sort((a, b) => a[0] - b[0]);
}

/** Everything that would tell a reader about a record OUTSIDE the project. */
export const OUTSIDE_STRINGS = [
	TYPE_NAMES[TYPE_OUT],
	TYPE_NAMES[TYPE_OUT_FREE],
	TYPE_SECRETS[TYPE_OUT],
	TYPE_SECRETS[TYPE_OUT_FREE],
	CAT_NAMES[CAT_OUT],
] as string[];

/** Everything that would tell a LISTED identity about a record off its dd478 list. */
export const WITHHELD_STRINGS = [
	TYPE_NAMES[TYPE_WITHHELD],
	TYPE_SECRETS[TYPE_WITHHELD],
	CAT_NAMES[CAT_WITHHELD],
] as string[];

/** Which of `strings` the answer carries anywhere in its body. */
export const leaked = (answer: Answer, strings: readonly string[]) =>
	strings.filter((value) => answer.text.includes(value));
