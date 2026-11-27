/**
 * SEARCH-ACL, the TREE surface — a thesaurus-area search asks what the TREE
 * read path asks (owner rulings sheet 2026-11-27, SEARCH-ACL: "same as read
 * path — search must not be an oracle the read path refuses";
 * WC-2026-08-28-search-path-acl-every-hop, addendum 2026-11-27).
 *
 * THE DEFECT THIS PINS (U07 review): the search component key dropped its
 * FRONTIER_VISIBLE_TABLES arm (component_key.ts), so a thesaurus search on an
 * instance section (es1-shaped: virtual of hierarchy20) needs a profile grant
 * on `<instance>_hierarchy25`. The TREE shows that term on the SECTION grant
 * alone (ts_api treeAdmission / buildNodeData: no per-component check) — so a
 * user who sees every term in area_thesaurus got NOTHING (+ perm.out_of_scope)
 * when searching the same terms.
 *
 * THE RULE: a tree search floors, on each section it admits by the section
 * grant, the TERM tipos the tree node shows the value of
 * (ts_object.ts treeTermTipos). Nothing else: an icon element (notes,
 * indexations…) shows presence / a count, never the text, so a content search
 * on it stays keyed by its own grant (else it is the oracle the ruling bans).
 *
 * Situation (built, swept): `zztsr1` virtual of hierarchy20 (borrows its
 * section_list_thesaurus hierarchy44: term = hierarchy25, icon NA = hierarchy28),
 * stored in matrix_hierarchy (dd425, as es1 is); one term carrying a term AND a note. User A (the
 * scope-binding fixture) holds dd100 + the zztsr1 SECTION grant only.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	getPermissions,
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
import { buildNodeData } from '../../src/core/ts_object/ts_object.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { scopeBindingSlot } from '../helpers/scope_binding_fixture.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const sb = scopeBindingSlot();

const AREA = 'dd100';
const TERMS = 'zztsr1';
const TERM = 'hierarchy25';
const NOTE = 'hierarchy28';
const TERM_ID = 1;

const S = situation({
	name: 'tree search term read path',
	tld: 'zztsr',
	nodes: [
		{
			tipo: TERMS,
			parent: 'test1',
			model: 'section',
			// virtual of the thesaurus template, on matrix_hierarchy (dd425) like
			// every real instance — a table the RECORD key admits (no projects)
			relations: [{ tipo: 'hierarchy20' }, { tipo: 'dd425' }],
		},
	],
	records: [
		{
			section_tipo: TERMS,
			section_id: TERM_ID,
			columns: {
				string: {
					[TERM]: [
						{ id: 1, lang: 'lg-eng', value: 'zztsr alpha term' },
						{ id: 2, lang: 'lg-spa', value: 'zztsr alpha term' },
					],
					[NOTE]: [
						{ id: 1, lang: 'lg-eng', value: 'zztsr secret note' },
						{ id: 2, lang: 'lg-spa', value: 'zztsr secret note' },
					],
				},
			},
		},
	],
});

let A: Principal;

/** A's profile: exactly `pairs` at level 2. */
async function grantA(pairs: readonly (readonly [string, string])[]): Promise<void> {
	await assertTestDatabase('tree_search_term_read_path grants');
	await sql.unsafe(
		`UPDATE matrix_profiles SET misc = $1::text::jsonb WHERE section_tipo = 'dd234' AND section_id = $2`,
		[
			encodeForJsonb({
				dd774: pairs.map(([section, tipo], index) => ({
					id: index + 1,
					tipo,
					section_tipo: section,
					value: 2,
				})),
			}),
			sb.profileA,
		],
	);
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
	A = await resolvePrincipal(sb.userA);
}

/** The ids of TERMS a tree-area search on `component` = `q` finds for `principal`. */
async function treeSearchFinds(principal: Principal, component: string, q: string) {
	const token = createSession(principal.userId, `zztsr_${principal.userId}`, false);
	const session = getSession(token);
	const dispatched = await dispatchRqo(
		{
			id: 'zztsr',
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
				search_action: 'search',
			},
			sqo: {
				section_tipo: [TERMS],
				limit: 50,
				offset: 0,
				filter: { $and: [{ q, path: [{ section_tipo: TERMS, component_tipo: component }] }] },
			},
		} as never,
		{
			requestId: 'zztsr',
			clientIp: '127.0.0.1',
			session,
			csrfCandidate: session?.csrfToken ?? null,
			principal,
		} as never,
	);
	const body = dispatched.body as {
		data?: { data?: { ts_search?: { found?: { section_tipo: string; section_id: number }[] } }[] };
	};
	expect(dispatched.status).toBe(200);
	return (body.data?.data?.[0]?.ts_search?.found ?? [])
		.filter((hit) => hit.section_tipo === TERMS)
		.map((hit) => Number(hit.section_id));
}

describe.if(DB_READY)('SEARCH-ACL — a tree search floors the term the tree shows', () => {
	beforeAll(async () => {
		await assertTestDatabase('tree_search_term_read_path');
		await sb.install();
		await ensureSituation(S);
		await grantA([
			[AREA, AREA],
			[TERMS, TERMS],
		]);
	});
	afterAll(async () => {
		try {
			await dropSituation(S);
		} finally {
			await sb.release();
		}
	});

	test('non-degeneracy: A reads the section, holds NO term/note grant, and the TREE shows the term', async () => {
		expect(A.isGlobalAdmin).toBe(false);
		expect(await getPermissions(A, TERMS, TERMS)).toBeGreaterThanOrEqual(1);
		expect(await getPermissions(A, TERMS, TERM)).toBe(0);
		expect(await getPermissions(A, TERMS, NOTE)).toBe(0);
		const node = await buildNodeData(TERMS, TERM_ID, {}, 'root', A);
		const term = node.ar_elements.find((element) => element.type === 'term');
		expect(JSON.stringify(term?.value ?? null)).toContain('zztsr alpha term');
		// the note is an icon: presence, never its text
		expect(JSON.stringify(node.ar_elements)).not.toContain('secret');
	});

	test('the term the tree shows is searchable on the section grant (HIT != MISS)', async () => {
		expect(await treeSearchFinds(A, TERM, 'zztsr alpha')).toEqual([TERM_ID]);
		expect(await treeSearchFinds(A, TERM, 'zztsr alphX')).toEqual([]);
	});

	test('an icon component (notes) stays keyed by its own grant: HIT == MISS without it', async () => {
		expect(await treeSearchFinds(A, NOTE, 'zztsr secret')).toEqual([]);
		await grantA([
			[AREA, AREA],
			[TERMS, TERMS],
			[TERMS, NOTE],
		]);
		try {
			expect(await treeSearchFinds(A, NOTE, 'zztsr secret')).toEqual([TERM_ID]);
		} finally {
			await grantA([
				[AREA, AREA],
				[TERMS, TERMS],
			]);
		}
	});

	test('no section grant: the tree search is refused, the floor opens nothing', async () => {
		await grantA([[AREA, AREA]]);
		try {
			const token = createSession(A.userId, `zztsr_${A.userId}`, false);
			const session = getSession(token);
			const dispatched = await dispatchRqo(
				{
					id: 'zztsr',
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
						search_action: 'search',
					},
					sqo: {
						section_tipo: [TERMS],
						filter: {
							$and: [{ q: 'zztsr alpha', path: [{ section_tipo: TERMS, component_tipo: TERM }] }],
						},
					},
				} as never,
				{
					requestId: 'zztsr',
					clientIp: '127.0.0.1',
					session,
					csrfCandidate: session?.csrfToken ?? null,
					principal: A,
				} as never,
			);
			expect(dispatched.status).toBe(403);
		} finally {
			await grantA([
				[AREA, AREA],
				[TERMS, TERMS],
			]);
		}
	});
});
