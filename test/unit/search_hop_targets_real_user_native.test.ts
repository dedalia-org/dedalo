/**
 * THE SEARCH-HOP RULE WITH A REAL RESTRICTED USER — no injected grant
 * (WC-2026-10-01-search-hop-configured-targets; search/hop_scope.ts).
 *
 * search_hop_targets_native proves the rule with the scope's `componentGrant`
 * seam. This file proves it end to end through the REAL permission system: a
 * non-admin user (scope-binding fixture user A, own profile, own project) whose
 * grants are rows in the profile's misc.dd774, resolved by resolvePrincipal /
 * getPermissions, searched through the real assembler (buildSearchSql), with the
 * real record predicate (A's project) on the main section.
 *
 * Situation (built, swept): zzhr1 REAL section + zzhr2 text field; zzhr3 its
 * VIRTUAL twin (borrows zzhr2); zzhr4 a portal ON test3 targeting [REAL, VIRT]
 * and displaying zzhr2. Two test3 host records of A (A's project stamped), one
 * linking to a REAL record ('zzreal visible'), one to a VIRT record ('zzreal
 * secret'). A is granted test3 + the portal + REAL's field — NOT VIRT's.
 *
 * SEARCH-ACL (owner rulings sheet 2026-11-27, "same as read path"): the per-twin
 * refusal is asked of a field the portal does NOT name (zzhr7, HIDDENTEXT) —
 * the field it names (zzhr2) is floored to read under the portal on BOTH twins
 * (the read path shows it in A's cell: inheritSubdatumPermission), so a search
 * through the portal reaches it there too (component_key.ts hop floor).
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import { sanitizeClientSqo } from '../../src/core/concepts/sqo.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { REQUEST_CONFIG_BUILD_UNITS } from '../../src/core/relations/request_config/from_rqo.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import * as readFloor from '../../src/core/security/read_floor.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { SB_GRANTED_SECTION, scopeBindingSlot } from '../helpers/scope_binding_fixture.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';

/** THIS file's slot for the scope-binding fixture (ids allocated at install). */
const sb = scopeBindingSlot();

const REAL = 'zzhr1';
const TEXT = 'zzhr2';
const VIRT = 'zzhr3';
const HOP = 'zzhr4';
const HOST = SB_GRANTED_SECTION; // test3 — carries a component_filter (test101)
/** T1-16: the relation leaf's step component on REAL (VIRT borrows it). */
const RELF = 'zzhr5';
/** T1-16: a relation component on REAL (VIRT borrows it), hidden from A on VIRT. */
const HIDDENREL = 'zzhr6';
/** SEARCH-ACL: a text field on REAL (VIRT borrows it) the portal does NOT name — never floored. */
const HIDDENTEXT = 'zzhr7';

const R1 = 900801; // REAL 'zzreal visible'
const V1 = 900802; // VIRT 'zzreal secret'

const shown = (value: string) => ({
	string: {
		[TEXT]: [{ id: 1, lang: 'lg-nolan', value }],
		[HIDDENTEXT]: [{ id: 1, lang: 'lg-nolan', value }],
	},
	// T1-16: both twins link (REAL, R1) through HIDDENREL
	relation: {
		[HIDDENREL]: [
			{ id: 1, type: 'dd151', section_id: R1, section_tipo: REAL, from_component_tipo: HIDDENREL },
		],
	},
});

const S = situation({
	name: 'search hop real user',
	tld: 'zzhr',
	nodes: [
		{ tipo: REAL, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: TEXT, parent: REAL, model: 'component_input_text' },
		{
			tipo: VIRT,
			parent: 'test1',
			model: 'section',
			relations: [{ tipo: REAL }, { tipo: 'test24' }],
		},
		{
			tipo: HOP,
			parent: HOST,
			model: 'component_portal',
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ source: 'section', value: [REAL, VIRT] }] },
							show: { ddo_map: [{ tipo: TEXT, parent: 'self', section_tipo: 'self' }] },
						},
					],
				},
			},
		},
		{ tipo: RELF, parent: REAL, model: 'component_portal' },
		{ tipo: HIDDENREL, parent: REAL, model: 'component_portal' },
		{ tipo: HIDDENTEXT, parent: REAL, model: 'component_input_text' },
	],
	records: [
		{ section_tipo: REAL, section_id: R1, columns: shown('zzreal visible') },
		{ section_tipo: VIRT, section_id: V1, columns: shown('zzreal secret') },
	],
});

let hostToReal = 0;
let hostToVirt = 0;

const grant = (id: number, sectionTipo: string, tipo: string, value: number) => ({
	id,
	tipo,
	section_tipo: sectionTipo,
	value,
});

/** A's profile grants — the fixture's test3 rows plus the hop and the twins asked for. */
async function setGrantsOfA(twins: string[]): Promise<void> {
	await setComponentGrantsOfA(Object.fromEntries(twins.map((twin) => [twin, [TEXT, HIDDENTEXT]])));
}

/** A's profile grants — test3's rows plus the hop, and per twin its section + `components`. */
async function setComponentGrantsOfA(perTwin: Record<string, string[]>): Promise<void> {
	let next = 10;
	const rows = [
		grant(1, HOST, HOST, 2),
		grant(2, HOST, 'test52', 2),
		grant(3, HOST, 'test101', 2),
		grant(4, HOST, HOP, 2),
		...Object.entries(perTwin).flatMap(([twin, components]) =>
			[twin, ...components].map((tipo) => grant(next++, twin, tipo, 2)),
		),
	];
	await sql.unsafe(
		`UPDATE matrix_profiles SET misc = $1::text::jsonb WHERE section_tipo = 'dd234' AND section_id = $2`,
		[encodeForJsonb({ dd774: rows }), sb.profileA],
	);
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
}

async function stampHost(hostId: number, targetSection: string, targetId: number): Promise<void> {
	await sql.unsafe(
		`UPDATE matrix_test SET relation = coalesce(relation, '{}'::jsonb) || $3::text::jsonb
		 WHERE section_tipo = $1 AND section_id = $2`,
		[
			HOST,
			hostId,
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
				[HOP]: [
					{
						id: 1,
						type: 'dd151',
						section_id: targetId,
						section_tipo: targetSection,
						from_component_tipo: HOP,
					},
				],
			}),
		],
	);
}

/** test3 host ids (of this file) whose HOP reaches a `field` value containing `q` (default: the hidden field). */
async function hostsFor(principal: Principal, q: string, field = HIDDENTEXT): Promise<number[]> {
	const sqo = sanitizeClientSqo({
		section_tipo: [HOST],
		limit: 50,
		offset: 0,
		filter: {
			$and: [
				{
					q,
					path: [
						{ section_tipo: HOST, component_tipo: HOP },
						// what the client writes: section_tipo[0] of the multi-target ddo
						{ section_tipo: REAL, component_tipo: field },
					],
				},
			],
		},
	} as never);
	const built = await buildSearchSql(sqo, { principal });
	const rows = (await sql.unsafe(built.sql, built.params as never[])) as { section_id: number }[];
	return rows
		.map((row) => Number(row.section_id))
		.filter((id) => id === hostToReal || id === hostToVirt)
		.sort();
}

/** test3 host ids (of this file) whose HOP reaches a record holding a HIDDENREL link to `targetId`. */
async function hostsByRelationLeaf(principal: Principal, targetId: number): Promise<number[]> {
	const sqo = sanitizeClientSqo({
		section_tipo: [HOST],
		limit: 50,
		offset: 0,
		filter: {
			$and: [
				{
					format: 'relation',
					q: { section_tipo: REAL, section_id: targetId, from_component_tipo: HIDDENREL },
					path: [
						{ section_tipo: HOST, component_tipo: HOP },
						{ section_tipo: REAL, component_tipo: RELF },
					],
				},
			],
		},
	} as never);
	const built = await buildSearchSql(sqo, { principal });
	const rows = (await sql.unsafe(built.sql, built.params as never[])) as { section_id: number }[];
	return rows
		.map((row) => Number(row.section_id))
		.filter((id) => id === hostToReal || id === hostToVirt)
		.sort();
}

/** Each host's own HIDDENTEXT sort key when the search sorts by the hop's id FIRST, then by HIDDENTEXT. */
async function hiddenSortKeys(principal: Principal): Promise<Map<number, unknown>> {
	const hopKey = (component: string) => ({
		direction: 'ASC',
		path: [
			{ section_tipo: HOST, component_tipo: HOP },
			{ section_tipo: REAL, component_tipo: component },
		],
	});
	const sqo = sanitizeClientSqo({
		section_tipo: [HOST],
		limit: 50,
		offset: 0,
		filter_by_locators: [hostToReal, hostToVirt].map((id) => ({
			section_tipo: HOST,
			section_id: id,
		})),
		order: [hopKey('section_id'), hopKey(HIDDENTEXT)],
	} as never);
	const built = await buildSearchSql(sqo, { principal });
	const rows = (await sql.unsafe(built.sql, built.params as never[])) as Record<string, unknown>[];
	return new Map(rows.map((row) => [Number(row.section_id), row[`${HIDDENTEXT}_order`]]));
}

describe.if(DB_READY)(
	'search hop rule — a REAL restricted user (profile grants, own project)',
	() => {
		let A: Principal;
		let root: Principal;

		beforeAll(async () => {
			await sb.install();
			await ensureSituation(S);
			hostToReal = await createSectionRecord(HOST, sb.userA);
			hostToVirt = await createSectionRecord(HOST, sb.userA);
			await stampHost(hostToReal, REAL, R1);
			await stampHost(hostToVirt, VIRT, V1);
			root = await resolvePrincipal(-1);
		});
		afterAll(async () => {
			try {
				if (hostToReal > 0) await deleteSectionRecord(HOST, hostToReal, -1);
				if (hostToVirt > 0) await deleteSectionRecord(HOST, hostToVirt, -1);
				await dropSituation(S);
			} finally {
				await sb.release();
			}
		});

		test('non-degeneracy: root reaches both twins through the hop', async () => {
			expect(await hostsFor(root, 'zzreal visible')).toEqual([hostToReal]);
			expect(await hostsFor(root, 'zzreal secret')).toEqual([hostToVirt]);
		});

		test('A granted on REAL only: reaches REAL, NOT the virtual twin (the leak, closed)', async () => {
			await setGrantsOfA([REAL]);
			A = await resolvePrincipal(sb.userA);
			expect(A.isGlobalAdmin).toBe(false);
			expect(await hostsFor(A, 'zzreal visible')).toEqual([hostToReal]);
			expect(await hostsFor(A, 'zzreal secret')).toEqual([]);
			// hit and miss on the hidden twin answer alike: a prefix probe learns nothing
			expect(await hostsFor(A, 'zzreal sec')).toEqual(await hostsFor(A, 'zzreal nomatch'));
		});

		test('two sort keys on one hop: the second obeys ITS OWN grant, not the first one’s', async () => {
			// G1-R1-search-1, the ORDER twin: `section_id` admits both twins; its
			// join must not carry HIDDENTEXT, which A holds on REAL only.
			await setGrantsOfA([REAL]);
			A = await resolvePrincipal(sb.userA);
			const seenByRoot = await hiddenSortKeys(root);
			expect(seenByRoot.get(hostToVirt)).not.toBeNull(); // control: the key exists
			const seenByA = await hiddenSortKeys(A);
			expect(seenByA.get(hostToReal)).toEqual(seenByRoot.get(hostToReal));
			expect(seenByA.get(hostToVirt)).toBeNull();
		});

		test('A granted on both twins: reaches both', async () => {
			await setGrantsOfA([REAL, VIRT]);
			A = await resolvePrincipal(sb.userA);
			expect(await hostsFor(A, 'zzreal visible')).toHaveLength(1);
			expect(await hostsFor(A, 'zzreal secret')).toEqual([hostToVirt]);
		});

		test('T1-16: a relation leaf keys from_component_tipo per ADMITTED twin, not the declared one', async () => {
			// RELF (the step component) on both twins → the hop admits both;
			// HIDDENREL only on REAL → VIRT's HIDDENREL links must not answer.
			await setComponentGrantsOfA({ [REAL]: [TEXT, RELF, HIDDENREL], [VIRT]: [TEXT, RELF] });
			A = await resolvePrincipal(sb.userA);
			// control: root reaches both twins' links
			expect(await hostsByRelationLeaf(root, R1)).toEqual([hostToReal, hostToVirt].sort());
			expect(await hostsByRelationLeaf(A, R1)).toEqual([hostToReal]);
			expect(await hostsByRelationLeaf(A, 900809)).toEqual([]); // miss: never inserted
		});

		test('A with no grant on either twin: the hop reaches nothing it does not show', async () => {
			await setGrantsOfA([]);
			A = await resolvePrincipal(sb.userA);
			expect(await hostsFor(A, 'zzreal visible')).toEqual([]);
			expect(await hostsFor(A, 'zzreal secret')).toEqual([]);
		});

		test('SEARCH-ACL: the field the portal NAMES is floored on both twins — the read path shows it', async () => {
			// zero twin grants: what admits the hop below is the portal's own
			// subdatum floor (PHP get_subdatum), not a grant and not a table.
			await setGrantsOfA([]);
			A = await resolvePrincipal(sb.userA);
			expect(await hostsFor(A, 'zzreal visible', TEXT)).toEqual([hostToReal]);
			expect(await hostsFor(A, 'zzreal secret', TEXT)).toEqual([hostToVirt]);
			expect(await hostsFor(A, 'zzreal nomatch', TEXT)).toEqual([]);
		});

		test('RDA-034: many leaves through one floored hop build its floor once, and pay for it', async () => {
			await setGrantsOfA([]);
			A = await resolvePrincipal(sb.userA);
			const floorBuilds = spyOn(readFloor, 'searchHopFloor');
			/** What `leaves` conditions through the hop cost: floor builds, and units charged. */
			const cost = async (leaves: number) => {
				floorBuilds.mockClear();
				const budget = new RequestBudget();
				const filter = {
					$or: Array.from({ length: leaves }, (_, index) => ({
						q: `zzreal ${index}`,
						path: [
							{ section_tipo: HOST, component_tipo: HOP },
							{ section_tipo: REAL, component_tipo: TEXT },
						],
					})),
				};
				await runWithRequestBudget(budget, () =>
					buildSearchSql(sanitizeClientSqo({ section_tipo: [HOST], limit: 5, filter } as never), {
						principal: A,
					}),
				);
				return { builds: floorBuilds.mock.calls.length, spent: budget.spent };
			};
			try {
				const one = await cost(1);
				const many = await cost(12);
				expect(one.builds).toBe(1);
				expect(many.builds).toBe(1);
				// the targets' build and the floor's build are both charged, once
				expect(one.spent).toBeGreaterThanOrEqual(2 * REQUEST_CONFIG_BUILD_UNITS);
				expect(many.spent - one.spent).toBeLessThan(REQUEST_CONFIG_BUILD_UNITS);
				// charged BEFORE it is built: a request that cannot pay builds nothing
				floorBuilds.mockClear();
				const refused = await runWithRequestBudget(
					new RequestBudget(REQUEST_CONFIG_BUILD_UNITS - 1),
					() => hostsFor(A, 'zzreal visible', TEXT),
				).catch((error: Error & { code?: string }) => `${error.code} ${error.message}`);
				expect(refused).toMatch(/^request\.budget_exceeded .*search\.hop_floor/);
				expect(floorBuilds).not.toHaveBeenCalled();
			} finally {
				floorBuilds.mockRestore();
			}
		});
	},
);
