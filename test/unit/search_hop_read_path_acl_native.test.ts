/**
 * SEARCH-ACL — a search asks the SAME grants per step as the read path
 * (owner rulings sheet 2026-11-27: "same as read path — search must not be an
 * oracle the read path refuses"; WC-2026-08-28-search-path-acl-every-hop,
 * addendum 2026-11-27; THE key: src/core/search/component_key.ts).
 *
 * THE DEFECT THIS PINS: the search component key exempted every step whose
 * TABLE is one of FRONTIER_VISIBLE_TABLES (matrix_hierarchy, matrix_langs,
 * matrix_tools, matrix_notes, …). A thesaurus component the read path never
 * shows this user (not granted, not named by any portal she reads) was still
 * filterable through a hop — and at the root — so contains / begins-with
 * probes read it out character by character.
 *
 * THE RULE (read path, per step): the section grant at the ROOT only; per
 * step the component grant, OR the subdatum floor of the hop component (a
 * child its request_config names, the hop component itself read on a
 * PROFILE basis — never a rule grant), OR dd153 / an identity tipo. No table.
 *
 * Situation (built, swept): `zzsrp1` a section on matrix_hierarchy (dd425)
 * with `zzsrp2` NAMED (shown by the portal) and `zzsrp3` HIDDEN; `zzsrp4` a
 * test3 portal → zzsrp1 showing zzsrp2; `zzsrp6` the same portal under dd1324
 * (a section every principal reads by RULE). One zzsrp1 term, one test3 host
 * of user A (A's project) linking to it. A's grants are rewritten per case.
 * The read-path expectation is DERIVED (a real section read through the API),
 * not hard-coded.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { sanitizeClientSqo } from '../../src/core/concepts/sqo.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	getPermissions,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { SB_GRANTED_SECTION, scopeBindingSlot } from '../helpers/scope_binding_fixture.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const sb = scopeBindingSlot();

const HOST = SB_GRANTED_SECTION; // test3
const THES = 'zzsrp1';
const NAMED = 'zzsrp2';
const HIDDEN = 'zzsrp3';
const PORTAL = 'zzsrp4';
const RULE_SECTION = 'dd1324';
const RULE_PORTAL = 'zzsrp6';
/** test89 — test3's component_select_lang; its engine-minted sort is [self, hierarchy25@lg1]. */
const SELECT_LANG = 'test89';
const TERM_ID = 1;

const portalProperties = {
	source: {
		request_config: [
			{
				sqo: { section_tipo: [{ source: 'section', value: [THES] }] },
				show: { ddo_map: [{ tipo: NAMED, parent: 'self', section_tipo: 'self' }] },
			},
		],
	},
};

const S = situation({
	name: 'search hop read-path acl',
	tld: 'zzsrp',
	nodes: [
		{ tipo: THES, parent: 'test1', model: 'section', relations: [{ tipo: 'dd425' }] },
		{ tipo: NAMED, parent: THES, model: 'component_input_text', order_number: 1 },
		{ tipo: HIDDEN, parent: THES, model: 'component_input_text', order_number: 2 },
		{
			tipo: PORTAL,
			parent: HOST,
			model: 'component_portal',
			relations: [{ tipo: THES }],
			properties: portalProperties,
		},
		{
			tipo: RULE_PORTAL,
			parent: RULE_SECTION,
			model: 'component_portal',
			relations: [{ tipo: THES }],
			properties: portalProperties,
		},
	],
	records: [
		{
			section_tipo: THES,
			section_id: TERM_ID,
			columns: {
				string: {
					[NAMED]: [{ id: 1, lang: 'lg-nolan', value: 'zzsrp named alpha' }],
					[HIDDEN]: [{ id: 1, lang: 'lg-nolan', value: 'zzsrp hidden alpha' }],
				},
			},
		},
	],
});

let host = 0;
let A: Principal;
let root: Principal;

const row = (id: number, sectionTipo: string, tipo: string) => ({
	id,
	tipo,
	section_tipo: sectionTipo,
	value: 2,
});

/** A's profile: `pairs` = [section, tipo] grants (level 2), nothing else. */
async function grantA(pairs: readonly (readonly [string, string])[]): Promise<void> {
	await assertTestDatabase('search_hop_read_path_acl grants');
	await sql.unsafe(
		`UPDATE matrix_profiles SET misc = $1::text::jsonb WHERE section_tipo = 'dd234' AND section_id = $2`,
		[encodeForJsonb({ dd774: pairs.map(([s, t], index) => row(index + 1, s, t)) }), sb.profileA],
	);
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
	A = await resolvePrincipal(sb.userA);
}

/** test3 + its filter + the portal — what makes A's host listable and the portal readable. */
const HOST_GRANTS = [
	[HOST, HOST],
	[HOST, 'test101'],
	[HOST, PORTAL],
] as const;

function hopSqo(component: string, q: string, main = HOST, portal = PORTAL) {
	return sanitizeClientSqo({
		section_tipo: [main],
		limit: 50,
		offset: 0,
		filter: {
			$and: [
				{
					q,
					path: [
						{ section_tipo: main, component_tipo: portal },
						{ section_tipo: THES, component_tipo: component },
					],
				},
			],
		},
	} as never);
}

/** This file's host rows a two-hop filter on `component` = `q` returns for `principal`. */
async function hostsFor(principal: Principal, component: string, q: string): Promise<number[]> {
	const built = await buildSearchSql(hopSqo(component, q), { principal });
	const rows = (await sql.unsafe(built.sql, built.params as never[])) as { section_id: number }[];
	return rows.map((entry) => Number(entry.section_id)).filter((id) => id === host);
}

/** Whether the two-hop filter on `component` survives the key (no 1=0 refusal) for `principal`. */
async function searchAdmits(principal: Principal, component: string): Promise<boolean> {
	return !(await buildSearchSql(hopSqo(component, 'zzsrp'), { principal })).sql.includes('1=0');
}

/**
 * THE READ PATH'S ANSWER: the (section_tipo, tipo) pairs a section read of the
 * host serves `principal` at read level, under the portal — the union of the
 * read with the portal's OWN config (its children floored to read) and the
 * read whose client map ASKS for both thesaurus fields (a client-named child
 * is served only by its own grant — relations/request_config/from_rqo.ts).
 */
async function readPathShows(principal: Principal): Promise<Set<string>> {
	const shown = new Set<string>();
	const own = [{ tipo: PORTAL, parent: 'self', section_tipo: 'self' }];
	const asked = [
		...own,
		{ tipo: NAMED, parent: PORTAL, section_tipo: THES },
		{ tipo: HIDDEN, parent: PORTAL, section_tipo: THES },
	];
	for (const ddoMap of [own, asked]) {
		for (const pair of await readServes(principal, ddoMap)) shown.add(pair);
	}
	return shown;
}

/** One section read of the host with `ddoMap`: the pairs its context serves at read level. */
async function readServes(principal: Principal, ddoMap: object[]): Promise<string[]> {
	clearPermissionsCache();
	const token = createSession(principal.userId, `zzsrp_${principal.userId}`, false);
	const session = getSession(token);
	const response = await dispatchRqo(
		{
			action: 'read',
			dd_api: 'dd_core_api',
			prevent_lock: true,
			options: {},
			source: {
				typo: 'source',
				model: 'section',
				tipo: HOST,
				section_tipo: HOST,
				action: 'search',
				mode: 'edit',
				lang: 'lg-eng',
				session_save: false,
			},
			show: { ddo_map: ddoMap },
			sqo: {
				section_tipo: [HOST],
				limit: 1,
				offset: 0,
				filter_by_locators: [{ section_tipo: HOST, section_id: String(host) }],
			},
		} as never,
		{
			requestId: 'zzsrp-read',
			clientIp: '127.0.0.1',
			session,
			csrfCandidate: session?.csrfToken ?? null,
			principal,
		} as never,
	);
	const body = response.body as {
		data?: { context?: { tipo: string; section_tipo?: unknown; permissions?: unknown }[] };
	};
	return (body.data?.context ?? [])
		.filter((entry) => typeof entry.section_tipo === 'string' && Number(entry.permissions) >= 1)
		.map((entry) => `${entry.section_tipo}_${entry.tipo}`);
}

describe.if(DB_READY)('SEARCH-ACL — a search step asks what the read path asks', () => {
	beforeAll(async () => {
		await assertTestDatabase('search_hop_read_path_acl');
		await sb.install();
		await ensureSituation(S);
		host = await createSectionRecord(HOST, sb.userA);
		await sql.unsafe(
			`UPDATE matrix_test SET relation = coalesce(relation, '{}'::jsonb) || $3::text::jsonb
			 WHERE section_tipo = $1 AND section_id = $2`,
			[
				HOST,
				host,
				encodeForJsonb({
					test101: [
						{
							id: 1,
							type: 'dd675',
							section_id: sb.projectOfA,
							section_tipo: config.features.filterSectionTipo,
							from_component_tipo: 'test101',
						},
					],
					[PORTAL]: [
						{
							id: 1,
							type: 'dd151',
							section_id: TERM_ID,
							section_tipo: THES,
							from_component_tipo: PORTAL,
						},
					],
				}),
			],
		);
		root = await resolvePrincipal(-1);
	});
	afterAll(async () => {
		try {
			if (host > 0) await deleteSectionRecord(HOST, host, -1);
			await dropSituation(S);
		} finally {
			await sb.release();
		}
	});

	test('non-degeneracy: A holds NOTHING on the thesaurus section; root finds the host through both fields', async () => {
		await grantA(HOST_GRANTS);
		expect(A.isGlobalAdmin).toBe(false);
		expect(await getPermissions(A, THES, THES)).toBe(0);
		expect(await getPermissions(A, THES, NAMED)).toBe(0);
		expect(await getPermissions(A, THES, HIDDEN)).toBe(0);
		expect(await hostsFor(root, NAMED, 'zzsrp named')).toEqual([host]);
		expect(await hostsFor(root, HIDDEN, 'zzsrp hidden')).toEqual([host]);
		// The read path: the portal shows NAMED at read, never HIDDEN.
		const shown = await readPathShows(A);
		expect(shown.has(`${HOST}_${PORTAL}`)).toBe(true);
		expect(shown.has(`${THES}_${NAMED}`)).toBe(true);
		expect(shown.has(`${THES}_${HIDDEN}`)).toBe(false);
	});

	test('Case 1: a hop to the HIDDEN component (matrix_hierarchy) answers HIT == MISS, loudly', async () => {
		await grantA(HOST_GRANTS);
		const hit = await hostsFor(A, HIDDEN, 'zzsrp hidden');
		const miss = await hostsFor(A, HIDDEN, 'zzsrp hiddeX');
		expect(hit).toEqual([]);
		expect(hit).toEqual(miss);
		// control: root tells them apart
		expect(await hostsFor(root, HIDDEN, 'zzsrp hiddeX')).toEqual([]);
		const { currentFrontierRefusals, frontierRefusalNotice } = await import(
			'../../src/core/security/frontier_scope.ts'
		);
		await runWithRequestContext(
			{ session: null, requestId: 'zzsrp-loud', clientIp: '', principal: A },
			async () => {
				await buildSearchSql(hopSqo(HIDDEN, 'zzsrp'), { principal: A });
				expect(currentFrontierRefusals().some((refusal) => refusal.componentTipo === HIDDEN)).toBe(
					true,
				);
				expect(frontierRefusalNotice()?.code).toBe('perm.out_of_scope');
			},
		);
	});

	test('Case 2: a hop to the NAMED (floored) component finds exactly the host — no grant on it', async () => {
		await grantA(HOST_GRANTS);
		expect(await hostsFor(A, NAMED, 'zzsrp named')).toEqual([host]);
		expect(await hostsFor(A, NAMED, 'zzsrp nameX')).toEqual([]);
	});

	test('Case 3: a component grant WITHOUT the hop section grant still crosses (no section grant past the root)', async () => {
		await grantA([...HOST_GRANTS, [THES, HIDDEN]]);
		expect(await getPermissions(A, THES, THES)).toBe(0);
		expect(await hostsFor(A, HIDDEN, 'zzsrp hidden')).toEqual([host]);
		expect(await hostsFor(A, HIDDEN, 'zzsrp hiddeX')).toEqual([]);
	});

	test('Case 4: the ROOT twin — a search ON the thesaurus section keys HIDDEN by its grant, not its table', async () => {
		const rootSearch = async (q: string) => {
			const built = await buildSearchSql(
				sanitizeClientSqo({
					section_tipo: [THES],
					limit: 50,
					offset: 0,
					filter: { $and: [{ q, path: [{ section_tipo: THES, component_tipo: HIDDEN }] }] },
				} as never),
				{ principal: A },
			);
			const rows = (await sql.unsafe(built.sql, built.params as never[])) as {
				section_id: number;
			}[];
			return rows.map((entry) => Number(entry.section_id)).filter((id) => id === TERM_ID);
		};
		await grantA([...HOST_GRANTS, [THES, THES], [THES, NAMED]]);
		expect(await rootSearch('zzsrp hidden')).toEqual([]);
		expect(await rootSearch('zzsrp hidden')).toEqual(await rootSearch('zzsrp hiddeX'));
		await grantA([...HOST_GRANTS, [THES, THES], [THES, HIDDEN]]);
		expect(await rootSearch('zzsrp hidden')).toEqual([TERM_ID]);
		expect(await rootSearch('zzsrp hiddeX')).toEqual([]);
	});

	test('Case 5: a hop component read by a RULE grant (dd1324) floors nothing; the profile twin does', async () => {
		await grantA(HOST_GRANTS);
		expect(await getPermissions(A, RULE_SECTION, RULE_PORTAL)).toBeGreaterThanOrEqual(1);
		const ruled = await buildSearchSql(hopSqo(NAMED, 'zzsrp', RULE_SECTION, RULE_PORTAL), {
			principal: A,
		});
		expect(ruled.sql).toContain('1=0');
		const profiled = await buildSearchSql(hopSqo(NAMED, 'zzsrp'), { principal: A });
		expect(profiled.sql).not.toContain('1=0');
	});

	test('Case 6: what the search admits, the read path shows — and here, exactly', async () => {
		for (const grants of [HOST_GRANTS, [...HOST_GRANTS, [THES, HIDDEN]] as const]) {
			await grantA(grants);
			const shown = await readPathShows(A);
			for (const component of [NAMED, HIDDEN]) {
				expect(await searchAdmits(A, component), `${grants.length}:${component}`).toBe(
					shown.has(`${THES}_${component}`),
				);
			}
		}
	});

	test('non-regression: the select_lang ORDER path still sorts by the lg1 term (zero lg1 grant)', async () => {
		await grantA([...HOST_GRANTS, [HOST, SELECT_LANG]]);
		expect(await getPermissions(A, 'lg1', 'hierarchy25')).toBe(0);
		const built = await buildSearchSql(
			sanitizeClientSqo({
				section_tipo: [HOST],
				limit: 5,
				offset: 0,
				order: [
					{
						direction: 'ASC',
						path: [
							{ section_tipo: HOST, component_tipo: SELECT_LANG },
							{ section_tipo: 'lg1', component_tipo: 'hierarchy25' },
						],
					},
				],
			} as never),
			{ principal: A },
		);
		expect(built.sql).toContain('ORDER BY hierarchy25_order');
	});

	test('non-regression: an internal search (no principal) emits the bare join', async () => {
		const built = await buildSearchSql(hopSqo(HIDDEN, 'zzsrp hidden'), {});
		expect(built.sql).not.toContain('1=0');
		const rows = (await sql.unsafe(built.sql, built.params as never[])) as { section_id: number }[];
		expect(rows.map((entry) => Number(entry.section_id))).toContain(host);
	});
});
