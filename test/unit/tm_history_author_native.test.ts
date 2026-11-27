/**
 * TIME MACHINE HISTORY AUTHOR — WC-2026-11-27-tm-history-author-visible
 * (owner ruling 2026-11-27, TODO-081).
 *
 * The inspector "Component history" / "Latest changes" blocks and the
 * tool_time_machine lists show WHO made each change (the dd578 'Who' column's
 * dd128 username subdatum, dd132) to ANY user who can read that history — the
 * §7.4 time_machine_list grant (or global admin). Before, the implicit builder's
 * STEP 5 filter dropped dd132 for a profile holding 0 on Users, so a non-admin
 * saw date + value only.
 *
 * The bound (one rule, one place — time_machine_list.ts timeMachineAuthorGrant,
 * injected by implicit.ts filterAuthorizedRelated for owner dd578 only):
 *   - owner dd578, target dd128, a child dd578 DECLARES in the ontology;
 *   - inside a TM read scope naming a caller section (never the bare dd15
 *     browse, never a dd15-self scope) whose history the reader may read;
 *   - level 1 (read-only), never above.
 * Everything else keeps the profile grant: a dd128 portal of the caller section
 * replayed in the same history, a forged ddo_map child, a live read.
 *
 * Personas: R (non-admin, §7.4 grant, 0 on Users), N (non-admin, no §7.4
 * grant), A (the author, in a project R does not share), B (a user only ever
 * POINTED AT by the caller section's dd128 portal), the superuser control.
 *
 * Situation `zztha` (scratch TLD, torn down): section zztha1 with a text
 * (zztha2), a dd128 portal (zztha3 → dd128, dd132), a time_machine_list
 * (zztha4) and a component R holds 0 on (zztha5). Users/profiles are minted at
 * explicit ids and swept; TM rows are minted through the engine's own save path
 * under A's id and root's, plus one directly inserted whole-record snapshot.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { coreApiActions } from '../../src/core/api/handlers/dd_core_api.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { filterAuthorizedRelated } from '../../src/core/relations/request_config/implicit.ts';
import { runWithTimeMachineScope } from '../../src/core/section/list_definitions/tm_scope_context.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const SECTION = 'zztha1';
const TEXT = 'zztha2';
const USER_PORTAL = 'zztha3';
const TM_LIST = 'zztha4';
const RESTRICTED = 'zztha5';
/** A section R holds NO §7.4 grant on (only section + component read). */
const OTHER_SECTION = 'zztha10';
const OTHER_TEXT = 'zztha11';
const OTHER_TM_LIST = 'zztha12';

/** The record A edits (and the user portal points at B). */
const RECORD_ID = 1;
/** The record root edits. */
const ROOT_RECORD_ID = 2;
/** A deleted address: only a whole-record snapshot authored by A. */
const SNAPSHOT_ONLY_ID = 3;

const READER_ID = 958801;
const NO_GRANT_ID = 958802;
const AUTHOR_ID = 958803;
const POINTED_ID = 958804;
const READER_PROFILE = 958811;
const NO_GRANT_PROFILE = 958812;
const AUTHOR_PROFILE = 958813;
const POINTED_PROFILE = 958814;
const READER_PROJECT = 958821;
const AUTHOR_PROJECT = 958822;

const AUTHOR_NAME = `zztha_${AUTHOR_ID}`;
const POINTED_NAME = `zztha_${POINTED_ID}`;
const ROOT_NAME = '"value":"root"';
/** TEST-NET-3: the LOAD activity rows this file's reads write are swept by it. */
const CLIENT_IP = '203.0.113.89';
const LANG = 'lg-eng';
const VALUE = 'zztha history';

const SITUATION = situation({
	name: 'time machine history author',
	tld: 'zztha',
	nodes: [
		{ tipo: SECTION, parent: 'test1', model: 'section', term: { 'lg-eng': 'zztha section' } },
		{ tipo: TEXT, parent: SECTION, model: 'component_input_text', order_number: 1 },
		{
			tipo: USER_PORTAL,
			parent: SECTION,
			model: 'component_portal',
			order_number: 2,
			term: { 'lg-eng': 'zztha user' },
			relations: [{ tipo: 'dd128' }, { tipo: 'dd132' }],
		},
		{ tipo: TM_LIST, parent: SECTION, model: 'time_machine_list', order_number: 3 },
		{ tipo: RESTRICTED, parent: SECTION, model: 'component_input_text', order_number: 4 },
		{ tipo: OTHER_SECTION, parent: 'test1', model: 'section', term: { 'lg-eng': 'zztha other' } },
		{ tipo: OTHER_TEXT, parent: OTHER_SECTION, model: 'component_input_text', order_number: 1 },
		{ tipo: OTHER_TM_LIST, parent: OTHER_SECTION, model: 'time_machine_list', order_number: 2 },
	],
	records: [
		{ section_tipo: SECTION, section_id: RECORD_ID },
		{ section_tipo: SECTION, section_id: ROOT_RECORD_ID },
		{ section_tipo: OTHER_SECTION, section_id: RECORD_ID },
	],
});

const grant = (id: number, sectionTipo: string, tipo: string, value = 1) => ({
	id,
	tipo,
	section_tipo: sectionTipo,
	value,
});

/** Read on the section and its two readable components — NOT the §7.4 grant, NOT Users. */
const BASE_GRANTS = [
	grant(1, SECTION, SECTION),
	grant(2, SECTION, TEXT),
	grant(3, SECTION, USER_PORTAL),
	grant(4, OTHER_SECTION, OTHER_SECTION),
	grant(5, OTHER_SECTION, OTHER_TEXT),
];
const READER_GRANTS = [...BASE_GRANTS, grant(6, SECTION, TM_LIST)];
/** The author edits: write on the section's components. */
const AUTHOR_GRANTS = [
	grant(1, SECTION, SECTION, 2),
	grant(2, SECTION, TEXT, 2),
	grant(3, SECTION, USER_PORTAL, 2),
];

const OWNED: { table: string; sectionTipo: string; sectionId: number }[] = [
	{ table: 'matrix_users', sectionTipo: 'dd128', sectionId: READER_ID },
	{ table: 'matrix_users', sectionTipo: 'dd128', sectionId: NO_GRANT_ID },
	{ table: 'matrix_users', sectionTipo: 'dd128', sectionId: AUTHOR_ID },
	{ table: 'matrix_users', sectionTipo: 'dd128', sectionId: POINTED_ID },
	{ table: 'matrix_profiles', sectionTipo: 'dd234', sectionId: READER_PROFILE },
	{ table: 'matrix_profiles', sectionTipo: 'dd234', sectionId: NO_GRANT_PROFILE },
	{ table: 'matrix_profiles', sectionTipo: 'dd234', sectionId: AUTHOR_PROFILE },
	{ table: 'matrix_profiles', sectionTipo: 'dd234', sectionId: POINTED_PROFILE },
];

async function insertRow(table: string, sectionTipo: string, sectionId: number, columns: object) {
	const entries = Object.entries(columns);
	const names = entries.map(([name]) => `"${name}"`).join(', ');
	const values = entries.map((_, index) => `$${index + 3}::text::jsonb`).join(', ');
	await sql.unsafe(
		`INSERT INTO "${table}" (section_tipo, section_id, ${names}) VALUES ($1, $2, ${values})`,
		[sectionTipo, sectionId, ...entries.map(([, value]) => encodeForJsonb(value))],
	);
}

const locator = (from: string, sectionTipo: string, sectionId: number) => ({
	id: 1,
	type: 'dd151',
	section_id: sectionId,
	section_tipo: sectionTipo,
	from_component_tipo: from,
});

async function mintUser(userId: number, profileId: number, grants: object[], projectId: number) {
	await insertRow('matrix_profiles', 'dd234', profileId, {
		string: { dd237: [{ id: 1, lang: LANG, value: `zztha profile ${profileId}` }] },
		misc: { dd774: grants },
	});
	await insertRow('matrix_users', 'dd128', userId, {
		string: { dd132: [{ id: 1, lang: 'lg-nolan', value: `zztha_${userId}` }] },
		relation: {
			dd131: [locator('dd131', 'dd64', 1)],
			dd244: [locator('dd244', 'dd64', 2)],
			dd515: [locator('dd515', 'dd64', 2)],
			dd1725: [locator('dd1725', 'dd234', profileId)],
			dd170: [locator('dd170', 'dd153', projectId)],
		},
	});
}

function clearSecurityCaches() {
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
}

async function sweep() {
	await assertTestDatabase('tm_history_author_native sweep');
	for (const row of OWNED) await deleteMatrixRecord(row.table, row.sectionTipo, row.sectionId);
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = ANY($1::text[])', [
		[SECTION, OTHER_SECTION],
	]);
	await sql.unsafe("DELETE FROM matrix_activity WHERE string->'dd544'->0->>'value' = $1", [
		CLIENT_IP,
	]);
	clearSecurityCaches();
}

let admin: Principal;
let reader: Principal;
let noGrant: Principal;

async function save(
	sectionTipo: string,
	componentTipo: string,
	sectionId: number,
	userId: number,
	changedData: unknown[],
	lang = LANG,
) {
	const saved = await saveComponentData({
		componentTipo,
		sectionTipo,
		sectionId,
		lang,
		changedData: changedData as never,
		userId,
	});
	expect(saved.ok).toBe(true);
}

beforeAll(async () => {
	await assertTestDatabase('tm_history_author_native');
	await sweep();
	await ensureSituation(SITUATION);
	await mintUser(READER_ID, READER_PROFILE, READER_GRANTS, READER_PROJECT);
	await mintUser(NO_GRANT_ID, NO_GRANT_PROFILE, BASE_GRANTS, READER_PROJECT);
	await mintUser(AUTHOR_ID, AUTHOR_PROFILE, AUTHOR_GRANTS, AUTHOR_PROJECT);
	await mintUser(POINTED_ID, POINTED_PROFILE, [], AUTHOR_PROJECT);
	clearSecurityCaches();
	admin = await resolvePrincipal(-1);
	reader = await resolvePrincipal(READER_ID);
	noGrant = await resolvePrincipal(NO_GRANT_ID);
	expect(reader.isGlobalAdmin).toBe(false);
	expect(noGrant.isGlobalAdmin).toBe(false);
	const textValue = [{ action: 'update', id: null, value: { lang: LANG, value: VALUE } }];
	// A edits the text and points the user portal at B (record 1).
	await save(SECTION, TEXT, RECORD_ID, AUTHOR_ID, textValue);
	await save(
		SECTION,
		USER_PORTAL,
		RECORD_ID,
		AUTHOR_ID,
		[{ action: 'set_data', value: [locator(USER_PORTAL, 'dd128', POINTED_ID)] }],
		'lg-nolan',
	);
	// Root edits record 2; A edits the other section (no §7.4 grant for R there).
	await save(SECTION, TEXT, ROOT_RECORD_ID, -1, textValue);
	await save(OTHER_SECTION, OTHER_TEXT, RECORD_ID, AUTHOR_ID, textValue);
	// A whole-record snapshot of a deleted address, authored by A (the snapshot list).
	await sql.unsafe(
		`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
		 VALUES ($1, $2, $2, 'lg-nolan', now(), $3, $4::text::jsonb)`,
		[
			SNAPSHOT_ONLY_ID,
			SECTION,
			AUTHOR_ID,
			encodeForJsonb({ string: { [TEXT]: [{ id: 1, lang: LANG, value: VALUE }] } }),
		],
	);
});

afterAll(async () => {
	await sweep();
	expect(await dropSituation(SITUATION)).toBe(0);
});

// ---------------------------------------------------------------------------
// Request helpers (the HANDLER, as the client sends it)
// ---------------------------------------------------------------------------

type Answer = { refused: string } | { body: Record<string, unknown> };

function contextFor(principal: Principal) {
	return {
		principal,
		session: { userId: principal.userId },
		clientIp: CLIENT_IP,
		requestId: 'tm_history_author',
	} as unknown as Parameters<NonNullable<(typeof coreApiActions)['read']>>[1];
}

async function send(action: 'read' | 'count', principal: Principal, rqo: object): Promise<Answer> {
	const handler = coreApiActions[action];
	if (handler === undefined) throw new Error(`dd_core_api has no '${action}' action`);
	const context = contextFor(principal);
	try {
		const result = await runWithRequestContext(context as never, () =>
			handler({ ...rqo, action } as never, context),
		);
		return { body: result.body as Record<string, unknown> };
	} catch (error) {
		return { refused: String((error as { code?: unknown }).code) };
	}
}

const tmSource = (surface?: string) => ({
	model: 'section',
	tipo: 'dd15',
	section_tipo: 'dd15',
	mode: 'list',
	lang: LANG,
	session_save: false,
	...(surface === undefined ? {} : { tm_surface: surface }),
});

/** One component's history (inspector component block, or the tool with no surface). */
const componentRqo = (
	componentTipo: string,
	surface?: string,
	sectionTipo = SECTION,
	show: object = {},
) => ({
	source: tmSource(surface),
	sqo: {
		id: 'component_history',
		mode: 'tm',
		section_tipo: [sectionTipo],
		limit: 50,
		offset: 0,
		order: [{ direction: 'DESC', path: [{ component_tipo: 'id' }] }],
		skip_projects_filter: true,
		filter_by_locators: [{ section_tipo: sectionTipo, section_id: RECORD_ID, tipo: componentTipo }],
	},
	show,
});

/** One record's history (the inspector record block). */
const recordRqo = (sectionId: number) => ({
	source: tmSource('inspector_record'),
	sqo: {
		id: 'section_history',
		mode: 'tm',
		section_tipo: [SECTION],
		limit: 50,
		offset: 0,
		order: [{ direction: 'DESC', path: [{ component_tipo: 'id' }] }],
		skip_projects_filter: true,
		filter_by_locators: [{ section_tipo: SECTION, section_id: sectionId }],
	},
	show: {},
});

/** The record-snapshot list (the tool opened on a section). */
const snapshotRqo = () => ({
	source: tmSource(),
	sqo: {
		id: 'time_machine_temporal',
		mode: 'tm',
		section_tipo: [SECTION],
		limit: 50,
		offset: 0,
		order: [{ direction: 'DESC', path: [{ component_tipo: 'id' }] }],
		skip_projects_filter: true,
		filter: { $and: [{ q: SECTION, column_name: 'tipo' }] },
	},
	show: {},
});

const served = (answer: Answer): string =>
	'refused' in answer ? `refused:${answer.refused}` : JSON.stringify(answer.body);

type Item = Record<string, unknown>;

function bodyData(answer: Answer): { context: Item[]; data: Item[] } {
	if ('refused' in answer) throw new Error(`refused: ${answer.refused}`);
	const data = answer.body.data as { context?: Item[]; data?: Item[] };
	return { context: data.context ?? [], data: data.data ?? [] };
}

function historyRows(answer: Answer): number {
	if ('refused' in answer) return -1;
	const envelope = bodyData(answer).data.find((item) => item.typo === 'sections');
	return ((envelope?.value ?? envelope?.entries) as unknown[] | undefined)?.length ?? 0;
}

/** The dd132 context entries (the Who column's username subdatum). */
const usernameContexts = (answer: Answer): Item[] =>
	bodyData(answer).context.filter((item) => item.tipo === 'dd132');

/** Assert the author subdatum is served at read-only level with `name` in the data. */
function expectAuthorServed(answer: Answer, name: string) {
	expect(historyRows(answer)).toBeGreaterThan(0);
	const contexts = usernameContexts(answer);
	expect(contexts.length).toBeGreaterThan(0);
	for (const context of contexts) {
		expect(context.parent).toBe('dd578');
		expect(context.permissions).toBe(1);
	}
	expect(served(answer)).toContain(name);
}

// ---------------------------------------------------------------------------

describe('a reader of the history sees who made each change (TODO-081)', () => {
	test('C1 inspector component block: the author username is served, read-only', async () => {
		const answer = await send('read', reader, componentRqo(TEXT, 'inspector_component'));
		expectAuthorServed(answer, AUTHOR_NAME);
		// Every row is A's: one served username datum per row.
		const names = bodyData(answer).data.filter((item) => item.tipo === 'dd132');
		expect(names.length).toBeGreaterThanOrEqual(historyRows(answer));
	});

	test('C2 inspector record block: the author username is served', async () => {
		expectAuthorServed(await send('read', reader, recordRqo(RECORD_ID)), AUTHOR_NAME);
	});

	test('C3 the tool: component list and snapshot list serve the author', async () => {
		expectAuthorServed(await send('read', reader, componentRqo(TEXT)), AUTHOR_NAME);
		expectAuthorServed(await send('read', reader, snapshotRqo()), AUTHOR_NAME);
	});

	test('C4 root and an author outside the reader projects are named', async () => {
		expectAuthorServed(await send('read', reader, recordRqo(ROOT_RECORD_ID)), ROOT_NAME);
		// A is in a project R does not share (asserted by construction above): named.
		expect(reader.userId).not.toBe(AUTHOR_ID);
	});

	test('C5 a reader WITHOUT the §7.4 grant is refused (read and count)', async () => {
		for (const action of ['read', 'count'] as const) {
			expect(await send(action, noGrant, componentRqo(TEXT, 'inspector_component'))).toEqual({
				refused: 'perm.denied',
			});
			expect(await send(action, noGrant, recordRqo(RECORD_ID))).toEqual({
				refused: 'perm.denied',
			});
		}
	});

	test('C6 a dd128 portal of the caller section replayed in the history keeps its profile filter', async () => {
		// The CONTROL: the superuser sees the pointed user through the portal.
		expect(served(await send('read', admin, componentRqo(USER_PORTAL)))).toContain(POINTED_NAME);
		const answer = await send('read', reader, componentRqo(USER_PORTAL));
		// The Who column still names the author …
		expectAuthorServed(answer, AUTHOR_NAME);
		// … but the replayed portal's own dd132 child is NOT admitted.
		expect(served(answer)).not.toContain(POINTED_NAME);
		expect(usernameContexts(answer).some((item) => item.parent === USER_PORTAL)).toBe(false);
	});

	test('C7 a client-forged ddo_map child under dd578 serves nothing beyond the declared username', async () => {
		const show = {
			ddo_map: [
				{ tipo: 'dd578', section_tipo: 'dd15', parent: 'self', view: 'mini' },
				{ tipo: 'dd133', section_tipo: 'dd128', parent: 'dd578', view: 'text' },
				{ tipo: 'dd134', section_tipo: 'dd128', parent: 'dd578', view: 'text' },
			],
		};
		const answer = await send('read', reader, componentRqo(TEXT, undefined, SECTION, show));
		expect(historyRows(answer)).toBeGreaterThan(0);
		expect(served(answer)).not.toContain('"tipo":"dd133"');
		expect(served(answer)).not.toContain('"tipo":"dd134"');
	});

	test('C8 outside a Time Machine read nothing changes: no dd132 for the reader', async () => {
		const live = await send('read', reader, {
			source: {
				model: 'section',
				tipo: SECTION,
				section_tipo: SECTION,
				mode: 'edit',
				lang: LANG,
				session_save: false,
			},
			sqo: {
				section_tipo: [SECTION],
				limit: 1,
				offset: 0,
				filter_by_locators: [{ section_tipo: SECTION, section_id: RECORD_ID }],
			},
			show: {},
		});
		expect(served(live)).toContain(`"tipo":"${USER_PORTAL}"`);
		expect(served(live)).not.toContain('"tipo":"dd132"');
		expect(served(live)).not.toContain(POINTED_NAME);
	});

	test('C9 the predicate: filterAuthorizedRelated(owner dd578) admits dd132 only in an admitted TM scope', async () => {
		const ask = (principal: Principal, scope: string | null | undefined, owner?: string) =>
			runWithRequestContext(contextFor(principal) as never, () => {
				const run = () => filterAuthorizedRelated(['dd132', 'dd134'], 'dd128', owner);
				return scope === undefined ? run() : runWithTimeMachineScope(scope, run);
			});
		// In the scope of a section R may read the history of: the DECLARED child only.
		expect([...(await ask(reader, SECTION, 'dd578'))]).toEqual(['dd132']);
		// Outside a TM read, in the bare browse, in a dd15-self scope, in a section
		// R holds no §7.4 grant on, and without the owner: the profile answer ({}).
		expect([...(await ask(reader, undefined, 'dd578'))]).toEqual([]);
		expect([...(await ask(reader, null, 'dd578'))]).toEqual([]);
		expect([...(await ask(reader, 'dd15', 'dd578'))]).toEqual([]);
		expect([...(await ask(reader, OTHER_SECTION, 'dd578'))]).toEqual([]);
		expect([...(await ask(reader, SECTION))]).toEqual([]);
		expect([...(await ask(reader, SECTION, USER_PORTAL))]).toEqual([]);
		// The rule is for the Users target only: the same child named against
		// another section is the profile answer.
		expect([
			...(await runWithRequestContext(contextFor(reader) as never, () =>
				runWithTimeMachineScope(SECTION, () =>
					filterAuthorizedRelated(['dd132'], SECTION, 'dd578'),
				),
			)),
		]).toEqual([]);
		// The superuser: every child, as before.
		expect([...(await ask(admin, SECTION, 'dd578'))]).toContain('dd132');
	});

	test('C9b a section R holds no §7.4 grant on is refused whole, author or not', async () => {
		expect(
			await send('read', reader, componentRqo(OTHER_TEXT, 'inspector_component', OTHER_SECTION)),
		).toEqual({ refused: 'perm.denied' });
	});

	test('C10 the username subdatum is never above read (admin and reader)', async () => {
		for (const principal of [admin, reader]) {
			const answer = await send('read', principal, recordRqo(RECORD_ID));
			const contexts = usernameContexts(answer);
			expect(contexts.length).toBeGreaterThan(0);
			for (const context of contexts) {
				expect(Number(context.permissions)).toBeLessThanOrEqual(1);
				expect(Number(context.permissions)).toBeGreaterThanOrEqual(1);
			}
		}
	});
});
