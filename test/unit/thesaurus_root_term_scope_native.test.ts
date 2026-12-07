/**
 * THESAURUS ROOT TERMS ARE RECORD-SCOPED (WC-2026-12-07-thesaurus-root-terms-record-scoped).
 *
 * THE BUG. The area_thesaurus boot payload (src/core/area/tree.ts →
 * read.ts filterHierarchiesByGrant) listed every stored root term whose
 * SECTION the principal may read; the client then opens each root with
 * dd_ts_api::get_node_data, which builds a node only for a RECORD the
 * record-scope predicate admits (ts_object.ts parseChildData → scopeRecords:
 * section grant + projects filter + record ACL). A root record outside the
 * caller's projects was therefore listed and then answered `data: null` — the
 * client threw "API response did not contain a valid result" as an unhandled
 * rejection. The boot now asks the SAME predicate (read.ts
 * scopeRootTermRecords), so the two doors agree root by root.
 *
 * THE SITUATION (built here, torn down after):
 *  - scratch TLD `zzrts`: a thesaurus section zzrts1 (term, parent, children,
 *    order, section_map, component_filter, section_list_thesaurus);
 *    record 1 in project dd153/1, record 2 in project dd153/2;
 *  - two hierarchy1 rows (matrix_hierarchy_main, allocator-minted ids),
 *    target zzrts1: MIXED (roots 1 + 2) and OUTSIDE (root 2 only);
 *  - a non-admin (dd128, profile dd234: dd100 + zzrts1 read; both minted)
 *    whose ONLY project is dd153/1.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { filterHierarchiesByGrant } from '../../src/core/area/read.ts';
import {
	deleteMatrixRecord,
	insertMatrixRecordWithCounter,
} from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	getPermissions,
	type Principal,
	resolvePrincipal,
	SUPERUSER_ID,
} from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const SECTION = 'zzrts1';
const TERM = 'zzrts2';
const PARENT = 'zzrts3';
const CHILDREN = 'zzrts4';
const ORDER = 'zzrts5';
const MAP = 'zzrts6';
const FILTER = 'zzrts7';
const LIST_THESAURUS = 'zzrts8';

const AREA = 'dd100';
const IN_SCOPE_ROOT = 1;
const OUT_OF_SCOPE_ROOT = 2;
const PROJECT_OF_USER = 1;
const OTHER_PROJECT = 2;

/**
 * The scratch rows outside the situation get ENGINE-MINTED ids (the allocator,
 * insertMatrixRecordWithCounter) — never a "reserved" id band: no range is clear
 * of genuine records. They are owned by CONTENT (the zzrts tags below), so a
 * crashed run's residue is found and swept by tag, never by guessing an id.
 */
const USER_NAME = 'zzrts_reader';
const PROFILE_NAME = 'zzrts profile';
const MIXED_NAME = 'zzrts mixed';
const OUTSIDE_NAME = 'zzrts outside';

function locator(from: string, sectionTipo: string, sectionId: number, type = 'dd151') {
	return {
		id: 1,
		type,
		section_id: sectionId,
		section_tipo: sectionTipo,
		from_component_tipo: from,
	};
}

function selfRequestConfig(): Record<string, unknown> {
	return {
		source: {
			records_mode: 'list',
			request_config: [
				{
					sqo: { section_tipo: [{ source: 'self' }] },
					show: { ddo_map: [{ tipo: TERM, parent: 'self', section_tipo: 'self' }] },
				},
			],
		},
	};
}

function termRecord(sectionId: number, project: number) {
	return {
		section_tipo: SECTION,
		section_id: sectionId,
		columns: {
			string: { [TERM]: [{ id: 1, lang: 'lg-eng', value: `zzrts root ${sectionId}` }] },
			relation: { [FILTER]: [locator(FILTER, 'dd153', project)] },
		},
	};
}

const SITUATION = situation({
	tld: 'zzrts',
	name: 'thesaurus root terms are record-scoped',
	nodes: [
		{ tipo: SECTION, parent: 'test1', model: 'section', term: { 'lg-eng': 'zzrts thesaurus' } },
		{
			tipo: TERM,
			parent: SECTION,
			model: 'component_input_text',
			is_translatable: true,
			order_number: 1,
		},
		{
			tipo: PARENT,
			parent: SECTION,
			model: 'component_relation_parent',
			relations: [{ tipo: CHILDREN }],
			properties: selfRequestConfig(),
			order_number: 2,
		},
		{
			tipo: CHILDREN,
			parent: SECTION,
			model: 'component_relation_children',
			relations: [{ tipo: PARENT }],
			properties: selfRequestConfig(),
			order_number: 3,
		},
		{ tipo: ORDER, parent: SECTION, model: 'component_number', order_number: 4 },
		{
			tipo: MAP,
			parent: SECTION,
			model: 'section_map',
			order_number: 5,
			properties: { thesaurus: { term: TERM, parent: PARENT, children: CHILDREN, order: ORDER } },
		},
		{ tipo: FILTER, parent: SECTION, model: 'component_filter', order_number: 6 },
		{
			tipo: LIST_THESAURUS,
			parent: SECTION,
			model: 'section_list_thesaurus',
			order_number: 7,
			properties: {
				show: {
					ddo_map: [
						{ tipo: TERM, type: 'term' },
						{ tipo: CHILDREN, type: 'link_children' },
					],
				},
			},
		},
	] as never,
	records: [
		termRecord(IN_SCOPE_ROOT, PROJECT_OF_USER),
		termRecord(OUT_OF_SCOPE_ROOT, OTHER_PROJECT),
	],
});

/** A scratch row outside the situation: table, section_tipo, the tagging string component and tag. */
interface OwnedRow {
	readonly table: string;
	readonly sectionTipo: string;
	readonly tagTipo: string;
	readonly tag: string;
}

const USER_ROW: OwnedRow = {
	table: 'matrix_users',
	sectionTipo: 'dd128',
	tagTipo: 'dd132',
	tag: USER_NAME,
};
const PROFILE_ROW: OwnedRow = {
	table: 'matrix_profiles',
	sectionTipo: 'dd234',
	tagTipo: 'dd237',
	tag: PROFILE_NAME,
};
const MIXED_ROW: OwnedRow = {
	table: 'matrix_hierarchy_main',
	sectionTipo: 'hierarchy1',
	tagTipo: 'hierarchy5',
	tag: MIXED_NAME,
};
const OUTSIDE_ROW: OwnedRow = {
	table: 'matrix_hierarchy_main',
	sectionTipo: 'hierarchy1',
	tagTipo: 'hierarchy5',
	tag: OUTSIDE_NAME,
};
const OWNED_ROWS: readonly OwnedRow[] = [USER_ROW, PROFILE_ROW, MIXED_ROW, OUTSIDE_ROW];

/** The section_ids of every row carrying `row`'s tag (this gate's rows, whatever run minted them). */
async function taggedIds(row: OwnedRow): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${row.table}"
		 WHERE section_tipo = $1 AND string -> $2 @> $3::text::jsonb`,
		[row.sectionTipo, row.tagTipo, JSON.stringify([{ value: row.tag }])],
	)) as { section_id: unknown }[];
	return rows.map((r) => Number(r.section_id));
}

/** Mint `row` through the engine's allocator (the counter only rises); returns its section_id. */
async function mintRow(row: OwnedRow, columns: Record<string, unknown>): Promise<number> {
	return insertMatrixRecordWithCounter(row.table, row.sectionTipo, columns);
}

function hierarchyColumns(name: string, rootIds: readonly number[]): Record<string, unknown> {
	return {
		string: {
			hierarchy5: [{ id: 1, lang: 'lg-nolan', value: name }],
			hierarchy53: [{ id: 1, lang: 'lg-nolan', value: SECTION }],
		},
		relation: {
			hierarchy4: [locator('hierarchy4', 'dd64', 1)],
			hierarchy125: [locator('hierarchy125', 'dd64', 1)],
			hierarchy9: [locator('hierarchy9', 'hierarchy13', 2)],
			hierarchy45: rootIds.map((rootId, index) => ({
				...locator('hierarchy45', SECTION, rootId, 'dd48'),
				id: index + 1,
			})),
		},
		number: { hierarchy48: [{ id: 1, value: 0 }] },
	};
}

function clearIdentityCaches(): void {
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
}

async function sweepOwnedRows(): Promise<void> {
	for (const row of OWNED_ROWS) {
		for (const id of await taggedIds(row)) {
			await deleteMatrixRecord(row.table, row.sectionTipo, id);
			// A minted id is never re-minted, so TM rows at it are this gate's.
			await sql.unsafe(
				'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
				[row.sectionTipo, id],
			);
		}
	}
	clearIdentityCaches();
}

async function countOwnedRows(): Promise<number> {
	let residue = 0;
	for (const row of OWNED_ROWS) residue += (await taggedIds(row)).length;
	return residue;
}

let nonAdmin: Principal;
let userId: number;
let mixedHierarchy: number;
let outsideHierarchy: number;
let superuser: Principal;

beforeAll(async () => {
	await assertTestDatabase('thesaurus_root_term_scope_native');
	await sweepOwnedRows();
	await dropSituation(SITUATION);
	await ensureSituation(SITUATION);
	const profileId = await mintRow(PROFILE_ROW, {
		string: { dd237: [{ id: 1, lang: 'lg-eng', value: PROFILE_NAME }] },
		misc: {
			dd774: [
				{ id: 1, tipo: AREA, section_tipo: AREA, value: 1 },
				{ id: 2, tipo: SECTION, section_tipo: SECTION, value: 1 },
			],
		},
	});
	userId = await mintRow(USER_ROW, {
		string: { dd132: [{ id: 1, lang: 'lg-nolan', value: USER_NAME }] },
		relation: {
			dd131: [locator('dd131', 'dd64', 1)],
			dd244: [locator('dd244', 'dd64', 2)],
			dd515: [locator('dd515', 'dd64', 2)],
			dd1725: [locator('dd1725', 'dd234', profileId)],
			dd170: [locator('dd170', 'dd153', PROJECT_OF_USER)],
		},
	});
	mixedHierarchy = await mintRow(
		MIXED_ROW,
		hierarchyColumns(MIXED_NAME, [IN_SCOPE_ROOT, OUT_OF_SCOPE_ROOT]),
	);
	outsideHierarchy = await mintRow(
		OUTSIDE_ROW,
		hierarchyColumns(OUTSIDE_NAME, [OUT_OF_SCOPE_ROOT]),
	);
	// The tag sweep finds exactly what was minted (else the afterAll residue
	// count would be vacuous and a crashed run's rows would leak unswept).
	const minted = [profileId, userId, mixedHierarchy, outsideHierarchy];
	const found = [PROFILE_ROW, USER_ROW, MIXED_ROW, OUTSIDE_ROW];
	for (const [index, row] of found.entries()) {
		expect(await taggedIds(row)).toEqual([minted[index] as number]);
	}
	clearIdentityCaches();
	nonAdmin = await resolvePrincipal(userId);
	superuser = await resolvePrincipal(SUPERUSER_ID);
});

afterAll(async () => {
	await sweepOwnedRows();
	const residue = (await countOwnedRows()) + (await dropSituation(SITUATION));
	expect(residue).toBe(0);
});

function contextFor(principal: Principal) {
	const token = createSession(
		principal.userId,
		`zzrts_${principal.userId}`,
		principal.isGlobalAdmin,
	);
	const session = getSession(token);
	return {
		requestId: 'thesaurus_root_term_scope',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal,
	};
}

interface BootHierarchy {
	section_id: number;
	target_section_tipo: string;
	root_terms: { section_tipo: string; section_id: unknown }[];
}

/** The area_thesaurus boot's scratch hierarchies, keyed by hierarchy1 id. */
async function bootOf(principal: Principal): Promise<Map<number, BootHierarchy>> {
	clearIdentityCaches();
	const rqo = {
		id: 'thesaurus_root_term_scope',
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
		},
	};
	const body = (await dispatchRqo(rqo as never, contextFor(principal) as never)).body as {
		ok?: boolean;
		data?: { data?: { value?: BootHierarchy[] }[] };
		error?: { code?: string };
	};
	expect(body.ok, `boot refused: ${body.error?.code}`).not.toBe(false);
	const value = body.data?.data?.[0]?.value ?? [];
	return new Map(
		value
			.filter((entry) => entry.target_section_tipo === SECTION)
			.map((entry) => [Number(entry.section_id), entry]),
	);
}

/** What get_node_data answers for root `sectionId` (null = no node). */
async function nodeOf(principal: Principal, sectionId: unknown): Promise<unknown> {
	clearIdentityCaches();
	const rqo = {
		action: 'get_node_data',
		dd_api: 'dd_ts_api',
		prevent_lock: true,
		source: {
			section_tipo: SECTION,
			section_id: sectionId,
			children_tipo: CHILDREN,
			area_model: 'area_thesaurus',
		},
		options: { thesaurus_view_mode: 'default' },
	};
	const body = (await dispatchRqo(rqo as never, contextFor(principal) as never)).body as {
		ok?: boolean;
		data?: unknown;
		error?: { code?: string };
	};
	expect(body.ok, `get_node_data refused: ${body.error?.code}`).not.toBe(false);
	return body.data ?? null;
}

const rootIdsOf = (entry: BootHierarchy | undefined): number[] =>
	(entry?.root_terms ?? []).map((root) => Number(root.section_id)).sort((a, b) => a - b);

describe('thesaurus root terms: the boot lists exactly what get_node_data opens', () => {
	test('contrast: a non-admin with area + section read, ONE project; get_node_data splits the roots', async () => {
		expect(nonAdmin.isGlobalAdmin).toBe(false);
		expect(await getPermissions(nonAdmin, AREA, AREA)).toBeGreaterThanOrEqual(1);
		expect(await getPermissions(nonAdmin, SECTION, SECTION)).toBeGreaterThanOrEqual(1);
		// The record-scope split itself, through the real door: the in-project
		// root is a node, the other project's root is no node.
		const inScope = (await nodeOf(nonAdmin, IN_SCOPE_ROOT)) as { section_id?: unknown } | null;
		expect(inScope).not.toBeNull();
		expect(Number(inScope?.section_id)).toBe(IN_SCOPE_ROOT);
		expect(await nodeOf(nonAdmin, OUT_OF_SCOPE_ROOT)).toBeNull();
	});

	test('non-admin boot: the MIXED hierarchy lists only the in-scope root', async () => {
		const boot = await bootOf(nonAdmin);
		expect(rootIdsOf(boot.get(mixedHierarchy))).toEqual([IN_SCOPE_ROOT]);
	});

	test('non-admin boot: a hierarchy whose roots are ALL out of scope is served with NO root (search + picker keep it)', async () => {
		// Not refused: the caller reads its target section, and this entry is the
		// client's only source of the search panel's sections — dropping it cut
		// search (and turned a picker read into perm.denied).
		const boot = await bootOf(nonAdmin);
		expect(boot.has(outsideHierarchy)).toBe(true);
		expect(rootIdsOf(boot.get(outsideHierarchy))).toEqual([]);
	});

	test('the agreement law: every root the non-admin boot lists opens to a node', async () => {
		const boot = await bootOf(nonAdmin);
		const listed = [...boot.values()].flatMap((entry) => entry.root_terms);
		expect(listed.length).toBeGreaterThan(0);
		for (const root of listed) {
			expect(
				await nodeOf(nonAdmin, root.section_id),
				`boot listed ${root.section_tipo}/${String(root.section_id)} but get_node_data answers null`,
			).not.toBeNull();
		}
	});

	test('superuser: both hierarchies, both roots listed, both open (the split is scope, not config)', async () => {
		const boot = await bootOf(superuser);
		expect(rootIdsOf(boot.get(mixedHierarchy))).toEqual([IN_SCOPE_ROOT, OUT_OF_SCOPE_ROOT]);
		expect(rootIdsOf(boot.get(outsideHierarchy))).toEqual([OUT_OF_SCOPE_ROOT]);
		expect(await nodeOf(superuser, IN_SCOPE_ROOT)).not.toBeNull();
		expect(await nodeOf(superuser, OUT_OF_SCOPE_ROOT)).not.toBeNull();
	});
});

/** One in-memory thesaurus hierarchy candidate on the scratch section. */
const candidate = (rootTerms: { section_tipo?: unknown; section_id?: unknown }[]) => ({
	target_section_tipo: SECTION,
	children_tipo: CHILDREN,
	active_in_thesaurus: true,
	typology_section_id: '2',
	root_terms: rootTerms,
});

/** The prune's verdict for ONE candidate: kept root ids, and the two drop counters (AREA_SPEC §5). */
async function verdictOf(
	principal: Principal,
	rootTerms: { section_tipo?: unknown; section_id?: unknown }[],
) {
	clearIdentityCaches();
	const pruned = await filterHierarchiesByGrant([candidate(rootTerms)], principal, false);
	return {
		kept: pruned.kept.map((h) => h.root_terms.map((root) => root.section_id)),
		refusedByAcl: pruned.refusedByAcl,
		droppedByConfig: pruned.droppedByConfig,
	};
}

const UNADDRESSABLE = [null, '', 'abc', 1.5, undefined].map((sectionId) => ({
	section_tipo: SECTION,
	section_id: sectionId,
}));

describe('thesaurus root terms: the two empty cases stay separate facts (AREA_SPEC §5)', () => {
	test('all roots out of record scope → KEPT with no root, counted by neither side', async () => {
		expect(
			await verdictOf(nonAdmin, [{ section_tipo: SECTION, section_id: OUT_OF_SCOPE_ROOT }]),
		).toEqual({
			kept: [[]],
			refusedByAcl: 0,
			droppedByConfig: 0,
		});
	});

	for (const [who, principal] of [
		['superuser', () => superuser],
		['non-admin', () => nonAdmin],
	] as const) {
		test(`${who}: only non-address roots → droppedByConfig, never an ACL refusal`, async () => {
			expect(await verdictOf(principal(), UNADDRESSABLE)).toEqual({
				kept: [],
				refusedByAcl: 0,
				droppedByConfig: 1,
			});
		});
	}

	test('non-address roots beside an in-scope one are dropped; the in-scope one is kept', async () => {
		expect(
			await verdictOf(nonAdmin, [
				...UNADDRESSABLE,
				{ section_tipo: SECTION, section_id: IN_SCOPE_ROOT },
			]),
		).toEqual({ kept: [[IN_SCOPE_ROOT]], refusedByAcl: 0, droppedByConfig: 0 });
	});

	test('non-address roots beside a refused-SECTION root → still an ACL refusal (the refused root decides)', async () => {
		// dd128 (users) is a section this non-admin's profile does not grant.
		expect(await getPermissions(nonAdmin, 'dd128', 'dd128')).toBe(0);
		expect(
			await verdictOf(nonAdmin, [...UNADDRESSABLE, { section_tipo: 'dd128', section_id: 1 }]),
		).toEqual({ kept: [], refusedByAcl: 1, droppedByConfig: 0 });
	});
});
