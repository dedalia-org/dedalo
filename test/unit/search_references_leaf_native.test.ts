/**
 * THE `references` FILTER LEAF — native gate
 * (WC-2026-12-05-search-references-leaf; core: concepts/sqo.ts
 * referencesBodySchema / parseReferencesLeaf, search/builders/builder_references.ts,
 * search/search_related.ts inverseReferencesOwnerSql; client:
 * client/dedalo/core/relation_list/js/related_records_filter.js).
 *
 *   { "references": { "locators": [ { "section_tipo": X.tipo, "section_id": X.id } ] } }
 *
 * inside T's filter = the T rows that HOLD a locator pointing at X — the
 * relation_list panel's own owner question. The panel's "open related records"
 * header used to fetch EVERY related id and pin the window with ONE csv `q`
 * (past the 64 KiB search-value bound for a heavily cited record → 400). The
 * window is now pinned by this leaf. Legs:
 *
 *   (a) BOUNDED, SAME ROWS. The client's filter for X (imported from the client
 *       module itself) is the SAME object, of the same small size, before and
 *       after K more owners are added at runtime — its size does not depend on
 *       the referencing set — and at BOTH sizes the window read over it (the
 *       assembler, through the client gate, every page + full_count) equals the
 *       panel's own related read for X narrowed to T (get_relation_list through
 *       dispatch, every page), row for row; an end-to-end dummy-build + plain
 *       read (the opened window's session inheritance) shows the same set.
 *       Several hundred owners, built here: a second section's owners, owners of
 *       a different target and an owner pointing twice are the distractors.
 *   (b) VALIDATION: a key beside `references`, an unknown body key, a narrowing
 *       key on a locator, a malformed id, no locator, 'AND', more than
 *       CLIENT_MAX_LOCATOR_PINS (refused at the client gate AND at conform for
 *       a server-built SQO — never truncated; exactly the cap is accepted
 *       whole); a Time Machine read refuses the leaf (engine.uncovered_scope).
 *   (c) PRINCIPAL SCOPE: a project-scoped editor's window equals her panel
 *       (an owner outside her projects is in neither; an owner storing the
 *       locator in a component hidden from her is in both — the panel has no
 *       component key, neither has the leaf); a global admin's equals his; no
 *       read on the target's section → perm.denied (the panel's host gate).
 *
 * Structure: the `zzrefs` situation (matrix_test via test24), torn down with
 * residue 0; the persona half mints test3 records through the allocator and
 * sweeps exactly those ids.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { build_related_records_filter } from '../../client/dedalo/core/relation_list/js/related_records_filter.js';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import * as requestBudget from '../../src/core/api/request_budget.ts';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import { SCALAR_BOUNDS } from '../../src/core/concepts/scalar_bounds.ts';
import {
	CLIENT_MAX_LIMIT,
	CLIENT_MAX_LOCATOR_PINS,
	type Sqo,
	sanitizeClientSqo,
} from '../../src/core/concepts/sqo.ts';
import {
	deleteMatrixRecord,
	insertMatrixRecordWithCounter,
	insertMatrixRecordWithExplicitId,
} from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { buildRelationList } from '../../src/core/resolve/relation_list.ts';
import { assertNoTmReferencedBy } from '../../src/core/resolve/tm_filter.ts';
import { runSearch } from '../../src/core/search/search_statement.ts';
import { buildSearchSql } from '../../src/core/search/sql_assembler.ts';
import {
	getPermissions,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import * as recordScope from '../../src/core/security/record_scope.ts';
import { principalCanAccessRecord } from '../../src/core/security/record_scope.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import {
	dropSituation,
	ensureSituation,
	type SituationRecord,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	CRAWL_ADMIN_USER_ID,
	CRAWL_DENIED_SECTION,
	CRAWL_EDITOR_USER_ID,
	CRAWL_FILTER_COMPONENT,
	CRAWL_HIDDEN_COMPONENT,
	CRAWL_PROJECT_A,
	CRAWL_PROJECT_B,
	installCrawlPersonaFixture,
	removeCrawlPersonaFixture,
} from '../helpers/crawl_persona_fixture.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const SLOW = 120_000;

// --- the zz situation --------------------------------------------------------

/** The host section: X (the cited record) and X2 (a distractor target). */
const HOST = 'zzrefs1';
const HOST_RL = 'zzrefs2'; // the host's relation_list node (the panel's source.tipo)
const X = 1;
const X2 = 2;
/**
 * X3 — the HEAVILY CITED record: BIG owners at 10-digit ids, so the id list the
 * client used to ship (`<id>,<id>,…`, 11 chars per owner) passes the 64 KiB
 * search-value bound (SCALAR_BOUNDS.searchQ) — the review's failing scenario.
 */
const X3 = 3;
const BIG = 6100;
const BIG_BASE = 1_000_000_000;
/** T — the referencing section the window opens. */
const T = 'zzrefs3';
const T_PORTAL = 'zzrefs4';
const T_PORTAL_2 = 'zzrefs5';
/** OTHER — a second referencing section (must never leak into T's window). */
const OTHER = 'zzrefs6';
const OTHER_PORTAL = 'zzrefs7';

/** Owners built with the situation; K more are added at runtime. */
const N = 420;
const K = 180;
const OTHER_COUNT = 12;

function loc(from: string, sectionTipo: string, sectionId: number, id = 1) {
	return {
		id,
		type: 'dd151',
		section_id: sectionId,
		section_tipo: sectionTipo,
		from_component_tipo: from,
	};
}

/**
 * Owner i of T: every 7th points at X2 only (not an owner of X); every 5th
 * points at X TWICE (two components — one owner, never two rows); the rest at X.
 */
function ownerRelation(i: number): Record<string, unknown[]> {
	if (i % 7 === 0) return { [T_PORTAL]: [loc(T_PORTAL, HOST, X2)] };
	const relation: Record<string, unknown[]> = { [T_PORTAL]: [loc(T_PORTAL, HOST, X)] };
	if (i % 5 === 0) relation[T_PORTAL_2] = [loc(T_PORTAL_2, HOST, X, 2)];
	return relation;
}

/** The T owners of X among ids 1..n, by construction. */
function expectedOwners(n: number): number[] {
	return range(1, n).filter((i) => i % 7 !== 0);
}

function range(from: number, to: number): number[] {
	return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

function buildRecords(): SituationRecord[] {
	const records: SituationRecord[] = [
		{ section_tipo: HOST, section_id: X, columns: { data: {} } },
		{ section_tipo: HOST, section_id: X2, columns: { data: {} } },
		{ section_tipo: HOST, section_id: X3, columns: { data: {} } },
	];
	for (const i of range(1, BIG)) {
		records.push({
			section_tipo: T,
			section_id: BIG_BASE + i,
			columns: { relation: { [T_PORTAL]: [loc(T_PORTAL, HOST, X3)] } },
		});
	}
	for (const i of range(1, N)) {
		records.push({ section_tipo: T, section_id: i, columns: { relation: ownerRelation(i) } });
	}
	// a T record pointing nowhere: T is never widened to the whole section
	records.push({ section_tipo: T, section_id: N + K + 50, columns: { data: {} } });
	for (const i of range(1, OTHER_COUNT)) {
		records.push({
			section_tipo: OTHER,
			section_id: i,
			columns: { relation: { [OTHER_PORTAL]: [loc(OTHER_PORTAL, HOST, X)] } },
		});
	}
	return records;
}

const SITUATION = situation({
	tld: 'zzrefs',
	name: 'search_references_leaf_native',
	nodes: [
		{ tipo: HOST, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: HOST_RL, parent: HOST, model: 'relation_list' },
		{ tipo: T, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: T_PORTAL, parent: T, model: 'component_portal', relations: [{ tipo: HOST }] },
		{
			tipo: T_PORTAL_2,
			parent: T,
			model: 'component_portal',
			order_number: 2,
			relations: [{ tipo: HOST }],
		},
		{ tipo: OTHER, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: OTHER_PORTAL, parent: OTHER, model: 'component_portal', relations: [{ tipo: HOST }] },
	],
	records: buildRecords(),
});

// --- helpers -----------------------------------------------------------------

/** One walk page: the client ceiling, capped so a large configured one cannot inflate a page. */
const PAGE = Math.min(CLIENT_MAX_LIMIT, 1000);

const sorted = (ids: readonly number[]) => [...ids].sort((a, b) => a - b);

/** The filter the client builds for host (sectionTipo, sectionId) — the client module itself. */
function clientFilter(sectionTipo: string, sectionId: number): Record<string, unknown> {
	return build_related_records_filter({
		section_tipo: sectionTipo,
		section_id: sectionId,
	}) as Record<string, unknown>;
}

/** The window SQO as the dummy build sends it, through the client gate. */
function windowSqo(section: string, filter: unknown, extra: Record<string, unknown> = {}): Sqo {
	return sanitizeClientSqo({ section_tipo: [section], filter, ...extra });
}

async function idsOf(sqo: Sqo, principal?: Principal): Promise<number[]> {
	const rows = await runSearch<{ section_id: unknown }>(
		await buildSearchSql(sqo, { idsOnly: true, ...(principal === undefined ? {} : { principal }) }),
	);
	return rows.map((row) => Number(row.section_id));
}

async function fullCount(sqo: Sqo, principal?: Principal): Promise<number> {
	const rows = await runSearch<{ full_count: unknown }>(
		await buildSearchSql(
			{ ...sqo, full_count: true } as Sqo,
			principal === undefined ? {} : { principal },
		),
	);
	return Number(rows[0]?.full_count);
}

/** The opened window: every page (PAGE) of T over the filter, plus its full_count. */
async function windowRows(
	section: string,
	filter: unknown,
	principal?: Principal,
): Promise<{ ids: number[]; count: number }> {
	const ids: number[] = [];
	for (let offset = 0; ; offset += PAGE) {
		const page = await idsOf(windowSqo(section, filter, { limit: PAGE, offset }), principal);
		ids.push(...page);
		if (page.length < PAGE) break;
		if (offset > 50 * PAGE) throw new Error('windowRows: runaway pagination');
	}
	return { ids, count: await fullCount(windowSqo(section, filter), principal) };
}

async function dispatchAsRoot(rqo: Record<string, unknown>, token?: string) {
	const sessionToken = token ?? createSession(-1, 'root', true);
	const session = getSession(sessionToken);
	const result = await dispatchRqo(
		structuredClone(rqo) as never,
		{
			requestId: 'search_references_leaf_native',
			clientIp: '127.0.0.1',
			session,
			csrfCandidate: session?.csrfToken ?? null,
			principal: await resolvePrincipal(-1),
		} as never,
	);
	expect(result.status).toBe(200);
	return result.body as { data?: { data?: Record<string, unknown>[] } };
}

/** The panel's own related read (get_relation_list) of host X narrowed to `section`, every page. */
async function panelIds(section: string, hostId: number): Promise<number[]> {
	const ids: number[] = [];
	for (let offset = 0; ; offset += PAGE) {
		const body = await dispatchAsRoot({
			action: 'read',
			dd_api: 'dd_core_api',
			prevent_lock: true,
			options: {},
			source: {
				typo: 'source',
				model: 'relation_list',
				tipo: HOST_RL,
				section_tipo: HOST,
				section_id: hostId,
				action: 'get_relation_list',
				mode: 'edit',
				lang: 'lg-spa',
			},
			sqo: {
				section_tipo: [section],
				mode: 'related',
				filter_by_locators: [{ section_tipo: HOST, section_id: hostId }],
				limit: PAGE,
				offset,
			},
		});
		const page = (body.data?.data ?? []).filter((row) => row.component_tipo === 'id');
		for (const row of page) expect(row.section_tipo).toBe(section);
		ids.push(...page.map((row) => Number(row.section_id)));
		if (page.length < PAGE) break;
		if (offset > 50 * PAGE) throw new Error('panelIds: runaway pagination');
	}
	return ids;
}

/** A section read (list) of `section` through dispatch — the window's own read door. */
function sectionReadRqo(section: string, sqo: Record<string, unknown>): Record<string, unknown> {
	return {
		action: 'read',
		dd_api: 'dd_core_api',
		prevent_lock: true,
		options: {},
		source: {
			typo: 'source',
			type: 'section',
			action: 'read',
			model: 'section',
			tipo: section,
			section_tipo: section,
			mode: 'list',
			lang: 'lg-spa',
		},
		show: { ddo_map: [], fields_separator: ' | ', columns: [] },
		sqo: { id: 'tmp', section_tipo: [section], ...sqo },
	};
}

function sectionEntryIds(body: { data?: { data?: Record<string, unknown>[] } }, section: string) {
	const item = (body.data?.data ?? []).find((el) => el.typo === 'sections' && el.tipo === section);
	expect(item, 'the read answered no sections item').toBeDefined();
	return ((item?.entries ?? []) as { section_id: unknown }[]).map((entry) =>
		Number(entry.section_id),
	);
}

async function codeOf(fn: () => unknown): Promise<string> {
	try {
		await fn();
	} catch (error) {
		return String((error as { code?: unknown }).code ?? `untyped: ${(error as Error).message}`);
	}
	return 'NO THROW';
}

function leafSqo(body: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return { section_tipo: [T], filter: { $and: [{ references: body, ...extra }] } };
}

const xLocator = { section_tipo: HOST, section_id: X };

// --- (a) bounded, same rows ----------------------------------------------------

describe.if(DB_READY)('references leaf — the opened window equals the panel, bounded', () => {
	beforeAll(async () => {
		await assertTestDatabase('search_references_leaf_native');
		await ensureSituation(SITUATION);
	}, SLOW);

	afterAll(async () => {
		expect(await dropSituation(SITUATION)).toBe(0);
		const residue = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM matrix_relation_index
			  WHERE section_tipo = ANY($1::text[]) OR target_section_tipo = ANY($1::text[])`,
			[`{${[HOST, T, OTHER].join(',')}}`],
		)) as { n: number }[];
		expect(residue[0]?.n).toBe(0);
	}, SLOW);

	test('the client filter is one references leaf on the host locator — no id list, constant size', () => {
		const filter = clientFilter(HOST, X);
		expect(filter).toEqual({ $and: [{ references: { locators: [xLocator] } }] });
		const text = JSON.stringify(filter);
		expect(text).not.toMatch(/"q"|"path"|component_section_id/);
		expect(text.length).toBeLessThan(256);
	});

	test(
		'window == panel (rows, count) at N owners and again after K more — same request, growing set',
		async () => {
			const before = clientFilter(HOST, X);
			const panelN = await panelIds(T, X);
			const windowN = await windowRows(T, before);
			expect(sorted(panelN)).toEqual(expectedOwners(N));
			expect(sorted(windowN.ids)).toEqual(sorted(panelN));
			expect(windowN.ids.length).toBe(new Set(windowN.ids).size); // the double edge is one row
			expect(windowN.count).toBe(panelN.length);
			expect(panelN.length).toBeGreaterThan(300);

			// K more owners, written now: the set grows, the request does not.
			for (const i of range(N + 1, N + K)) {
				await insertMatrixRecordWithExplicitId('matrix_test', T, i, {
					data: { section_id: i, section_tipo: T },
					relation: ownerRelation(i),
				});
			}
			const after = clientFilter(HOST, X);
			expect(after).toEqual(before);
			expect(JSON.stringify(after).length).toBe(JSON.stringify(before).length);

			const panelNK = await panelIds(T, X);
			const windowNK = await windowRows(T, after);
			expect(sorted(panelNK)).toEqual(expectedOwners(N + K));
			expect(panelNK.length).toBeGreaterThan(panelN.length);
			expect(sorted(windowNK.ids)).toEqual(sorted(panelNK));
			expect(windowNK.count).toBe(panelNK.length);
			// the id list the client USED to send grows with the set; the leaf did not
			expect(panelNK.join(',').length).toBeGreaterThan(panelN.join(',').length);
		},
		SLOW,
	);

	test('another referencing section is its own window (and equals its own panel)', async () => {
		const panel = await panelIds(OTHER, X);
		const window = await windowRows(OTHER, clientFilter(HOST, X));
		expect(sorted(panel)).toEqual(range(1, OTHER_COUNT));
		expect(sorted(window.ids)).toEqual(sorted(panel));
		expect(window.count).toBe(OTHER_COUNT);
	});

	test(
		'over the 64 KiB cap: the legacy id-list window is refused, the references window == panel',
		async () => {
			const panel = await panelIds(T, X3);
			expect(sorted(panel)).toEqual(range(BIG_BASE + 1, BIG_BASE + BIG));
			// the set IS over the cap: the id list the client used to ship is refused
			const csv = panel.join(',');
			expect(csv.length).toBeGreaterThan(SCALAR_BOUNDS.searchQ);
			const legacy = {
				$and: [
					{
						q: [csv],
						path: [
							{ section_tipo: T, component_tipo: 'section_id', model: 'component_section_id' },
						],
					},
				],
			};
			expect(await codeOf(() => windowSqo(T, legacy))).toBe('search.invalid_sqo');
			// the leaf: the same small request, every owner, row for row
			const filter = clientFilter(HOST, X3);
			expect(JSON.stringify(filter).length).toBe(JSON.stringify(clientFilter(HOST, X)).length);
			const window = await windowRows(T, filter);
			expect(sorted(window.ids)).toEqual(sorted(panel));
			expect(window.count).toBe(BIG);
		},
		SLOW,
	);

	test('the distractor target answers its own owners only', async () => {
		const window = await windowRows(T, clientFilter(HOST, X2));
		const panel = await panelIds(T, X2);
		expect(sorted(window.ids)).toEqual(sorted(panel));
		expect(window.ids.length).toBeGreaterThan(0);
		expect(window.ids.every((id) => id % 7 === 0)).toBe(true);
	});

	test('end to end: the dummy build pins the leaf in the session; the plain window read inherits it', async () => {
		const token = createSession(-1, 'root', true);
		// the dummy section's build (open_filtered_window): the filter, one page
		await dispatchAsRoot(
			sectionReadRqo(T, { limit: 10, offset: 0, filter: clientFilter(HOST, X) }),
			token,
		);
		// the opened window: a plain read, no filter of its own, a full page
		const body = await dispatchAsRoot(sectionReadRqo(T, { limit: PAGE, offset: 0 }), token);
		const ids = sectionEntryIds(body, T);
		const panel = await panelIds(T, X);
		expect(panel.length).toBeLessThanOrEqual(PAGE);
		expect(sorted(ids)).toEqual(sorted(panel));
	});

	test('a server-built SQO over the pin cap is refused at conform (never truncated)', async () => {
		const pins = range(1, CLIENT_MAX_LOCATOR_PINS + 1).map((id) => ({
			section_tipo: HOST,
			section_id: id,
		}));
		expect(
			await codeOf(() => buildSearchSql(leafSqo({ locators: pins }) as unknown as Sqo, {})),
		).toBe('request.invalid_options');
	});
});

// --- (b) validation (pure) ------------------------------------------------------

describe('references leaf — validation at the client gate', () => {
	const refused = (sqo: Record<string, unknown>) => codeOf(() => sanitizeClientSqo(sqo));

	test('the well-formed leaf passes, untouched', () => {
		const sqo = sanitizeClientSqo(leafSqo({ locators: [xLocator], op: 'OR' }));
		expect(sqo.filter).toEqual({ $and: [{ references: { locators: [xLocator], op: 'OR' } }] });
		// a decimal-string id is the same address
		expect(
			sanitizeClientSqo(leafSqo({ locators: [{ section_tipo: HOST, section_id: '12' }] })).filter,
		).toBeDefined();
	});

	test('a key beside references, an unknown body key → request.invalid_options', async () => {
		expect(await refused(leafSqo({ locators: [xLocator] }, { q: ['1'] }))).toBe(
			'request.invalid_options',
		);
		expect(await refused(leafSqo({ locators: [xLocator], limit: 5 }))).toBe(
			'request.invalid_options',
		);
		expect(await refused(leafSqo({ locators: [xLocator], op: 'AND' }))).toBe(
			'request.invalid_options',
		);
	});

	test('a malformed locator → request.invalid_options', async () => {
		for (const locator of [
			{ section_tipo: HOST },
			{ section_id: 1 },
			{ section_tipo: HOST, section_id: 'abc' },
			{ section_tipo: HOST, section_id: -1 },
			{ section_tipo: HOST, section_id: 1.5 },
			{ section_tipo: HOST, section_id: 1, from_component_tipo: T_PORTAL },
			{ section_tipo: HOST, section_id: 1, type: 'dd151' },
			'zzrefs1_1',
		]) {
			expect(await refused(leafSqo({ locators: [locator] })), JSON.stringify(locator)).toBe(
				'request.invalid_options',
			);
		}
		expect(await refused(leafSqo({ locators: [] }))).toBe('request.invalid_options');
		expect(await refused(leafSqo({}))).toBe('request.invalid_options');
		expect(await refused(leafSqo(null))).toBe('request.invalid_options');
	});

	test('the pin cap: exactly CLIENT_MAX_LOCATOR_PINS kept whole, one more refused (never truncated)', async () => {
		const pins = (n: number) => range(1, n).map((id) => ({ section_tipo: HOST, section_id: id }));
		const atCap = sanitizeClientSqo(leafSqo({ locators: pins(CLIENT_MAX_LOCATOR_PINS) }));
		const leaf = (atCap.filter as { $and: { references: { locators: unknown[] } }[] }).$and[0];
		expect(leaf?.references.locators.length).toBe(CLIENT_MAX_LOCATOR_PINS);
		expect(await refused(leafSqo({ locators: pins(CLIENT_MAX_LOCATOR_PINS + 1) }))).toBe(
			'request.invalid_options',
		);
	});

	test('a malformed leaf nested in a referenced_by source filter is refused too', async () => {
		const sqo = {
			section_tipo: [T],
			filter: {
				$and: [
					{
						referenced_by: {
							section_tipo: [OTHER],
							filter: { $and: [{ references: { locators: [{ section_tipo: HOST }] } }] },
						},
					},
				],
			},
		};
		expect(await refused(sqo)).toBe('request.invalid_options');
	});

	test('a Time Machine read refuses the leaf (engine.uncovered_scope — never widened)', async () => {
		expect(
			await codeOf(() =>
				assertNoTmReferencedBy({ $and: [{ $or: [{ references: { locators: [xLocator] } }] }] }),
			),
		).toBe('engine.uncovered_scope');
	});
});

// --- (c) principal scope ---------------------------------------------------------

const T3 = 'test3';
const T3_TABLE = 'matrix_test';
/** The test3 portal → test3 (granted to the editor). */
const T3_PORTAL = 'test80';
const MINTED: number[] = [];
const OWNED: number[] = [];

function projectRelation(project: number): Record<string, unknown[]> {
	return {
		[CRAWL_FILTER_COMPONENT]: [{ ...loc(CRAWL_FILTER_COMPONENT, 'dd153', project), type: 'dd675' }],
	};
}

async function mintT3(relation: Record<string, unknown[]>): Promise<number> {
	const sectionId = await insertMatrixRecordWithCounter(T3_TABLE, T3, { relation });
	MINTED.push(sectionId);
	OWNED.push(sectionId);
	return sectionId;
}

describe.if(DB_READY)('references leaf — a project-scoped persona sees exactly her panel', () => {
	let editor: Principal;
	let admin: Principal;
	let host: number;
	let ownerA1: number;
	let ownerA2: number;
	let ownerB: number;
	let ownerHidden: number;
	let hostB: number;

	beforeAll(async () => {
		await assertTestDatabase('search_references_leaf_native persona');
		await installCrawlPersonaFixture();
		host = await mintT3(projectRelation(CRAWL_PROJECT_A));
		const toHost = (from: string) => ({ [from]: [loc(from, T3, host)] });
		ownerA1 = await mintT3({ ...projectRelation(CRAWL_PROJECT_A), ...toHost(T3_PORTAL) });
		ownerA2 = await mintT3({ ...projectRelation(CRAWL_PROJECT_A), ...toHost(T3_PORTAL) });
		ownerB = await mintT3({ ...projectRelation(CRAWL_PROJECT_B), ...toHost(T3_PORTAL) });
		ownerHidden = await mintT3({
			...projectRelation(CRAWL_PROJECT_A),
			...toHost(CRAWL_HIDDEN_COMPONENT),
		});
		// a host OUTSIDE the editor's projects, cited by an owner she can read
		hostB = await mintT3(projectRelation(CRAWL_PROJECT_B));
		editor = await resolvePrincipal(CRAWL_EDITOR_USER_ID);
		admin = await resolvePrincipal(CRAWL_ADMIN_USER_ID);
	}, SLOW);

	afterAll(async () => {
		try {
			for (const id of OWNED.splice(0)) {
				expect(await deleteMatrixRecord(T3_TABLE, T3, id)).toBe(1);
				await sql.unsafe(
					'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
					[T3, id],
				);
			}
		} finally {
			await removeCrawlPersonaFixture();
		}
		expect(MINTED.length).toBe(6);
		const residue = (await sql.unsafe(
			`SELECT (SELECT count(*)::int FROM "${T3_TABLE}" WHERE section_tipo = $1 AND section_id = ANY($2::int[]))
			      + (SELECT count(*)::int FROM matrix_relation_index
			          WHERE (section_tipo = $1 AND section_id = ANY($2::int[]))
			             OR (target_section_tipo = $1 AND target_section_id = ANY($2::int[]))) AS n`,
			[T3, `{${MINTED.join(',')}}`],
		)) as { n: number }[];
		expect(residue[0]?.n).toBe(0);
	}, SLOW);

	/** The panel's read for host, owners narrowed to test3, as `principal` (buildRelationList = readRelationList's builder). */
	async function panelAs(principal: Principal): Promise<number[]> {
		const result = await runWithRequestContext(
			{ session: null, requestId: 'zzrefs-persona', clientIp: '', principal },
			() => buildRelationList(T3, host, { sectionTipos: [T3], limit: 10_000, principal }),
		);
		return sorted(
			result.data.filter((row) => row.component_tipo === 'id').map((row) => Number(row.section_id)),
		);
	}

	async function windowAs(principal: Principal): Promise<{ ids: number[]; count: number }> {
		return runWithRequestContext(
			{ session: null, requestId: 'zzrefs-persona', clientIp: '', principal },
			async () => {
				const rows = await windowRows(T3, clientFilter(T3, host), principal);
				return { ids: sorted(rows.ids), count: rows.count };
			},
		);
	}

	test('the personas are what the gate assumes', () => {
		expect(editor.isGlobalAdmin).toBe(false);
		expect(admin.isGlobalAdmin).toBe(true);
	});

	test('editor: window == panel — the out-of-project owner in neither, the hidden-component owner in both', async () => {
		const panel = await panelAs(editor);
		const window = await windowAs(editor);
		expect(panel).toEqual(sorted([ownerA1, ownerA2, ownerHidden]));
		expect(window.ids).toEqual(panel);
		expect(window.count).toBe(panel.length);
	});

	test('admin: window == panel (every owner)', async () => {
		const panel = await panelAs(admin);
		const window = await windowAs(admin);
		expect(panel).toEqual(sorted([ownerA1, ownerA2, ownerB, ownerHidden]));
		expect(window.ids).toEqual(panel);
		expect(window.count).toBe(panel.length);
	});

	test('RCY-385 editor: a target RECORD outside her scope → perm.denied, as the panel refuses its host', async () => {
		// the panel's host gate (read_facade assertRelatedHostReadable) asks the record
		// scope after the section grant: the editor reads test3 but not this record
		expect(await getPermissions(editor, T3, T3)).toBeGreaterThan(0);
		expect(await principalCanAccessRecord(T3, hostB, editor)).toBe(false);
		const asked = (principal: Principal) =>
			runWithRequestContext(
				{ session: null, requestId: 'zzrefs-persona', clientIp: '', principal },
				() => codeOf(() => buildSearchSql(windowSqo(T3, clientFilter(T3, hostB)), { principal })),
			);
		expect(await asked(editor)).toBe('perm.denied');
		// controls: her own-project host is answered; the admin reads the out-of-scope one
		expect(await asked(admin)).toBe('NO THROW');
		expect(
			await runWithRequestContext(
				{ session: null, requestId: 'zzrefs-persona', clientIp: '', principal: editor },
				() =>
					codeOf(() =>
						buildSearchSql(windowSqo(T3, clientFilter(T3, host)), { principal: editor }),
					),
			),
		).toBe('NO THROW');
	});

	test('RCY-385 review: a ZERO-PADDED id names the same record — judged, never skipped', async () => {
		const padded = {
			$and: [{ references: { locators: [{ section_tipo: T3, section_id: `0${hostB}` }] } }],
		};
		const asked = (principal: Principal) =>
			runWithRequestContext(
				{ session: null, requestId: 'zzrefs-persona', clientIp: '', principal },
				() => codeOf(() => buildSearchSql(windowSqo(T3, padded), { principal })),
			);
		expect(await asked(editor)).toBe('perm.denied');
		expect(await asked(admin)).toBe('NO THROW'); // control: the spelling is admitted
	});

	test('host-record door: the related_search panel judges a ZERO-PADDED host as its record (C1 hand-off)', async () => {
		// read_facade assertRelatedHostReadable → record_scope assertHostRecordReadable:
		// '0<id>' is the record the inverse query reads (Number) — before, the strict
		// canonicaliser returned a string and the record scope was never asked
		const { routeSectionRead } = await import('../../src/core/section/read_facade.ts');
		const related = (principal: Principal, sectionId: number | string) =>
			runWithRequestContext(
				{ session: null, requestId: 'zzrefs-persona', clientIp: '', principal },
				() =>
					codeOf(() =>
						routeSectionRead(
							{
								action: 'read',
								source: {
									action: 'related_search',
									model: 'section',
									tipo: T3,
									section_tipo: T3,
									mode: 'list',
								},
								sqo: {
									section_tipo: [T3],
									mode: 'related',
									limit: 10,
									offset: 0,
									filter_by_locators: [{ section_tipo: T3, section_id: sectionId }],
								},
							} as never,
							principal,
						),
					),
			);
		expect(await related(editor, `0${hostB}`)).toBe('perm.denied');
		expect(await related(editor, hostB)).toBe('perm.denied');
		// controls: her own-project host is answered; the admin reads the padded spelling
		expect(await related(editor, `0${host}`)).toBe('NO THROW');
		expect(await related(admin, `0${hostB}`)).toBe('NO THROW');
	});

	test('host-record door review fold: a NON-POSITIVE host is a record address — root dd128/-1 is refused', async () => {
		// hostRecordId returned null for < 1, so the section grant alone answered:
		// an editor holding [dd128, dd128] read root's inverse list
		const relatedOf = (principal: Principal, sectionTipo: string, sectionId: number | string) =>
			runWithRequestContext(
				{ session: null, requestId: 'zzrefs-persona', clientIp: '', principal },
				() =>
					codeOf(async () => {
						const { assertHostRecordReadable } = await import(
							'../../src/core/security/record_scope.ts'
						);
						await assertHostRecordReadable(principal, sectionTipo, sectionId, 'related_host');
					}),
			);
		// a GLOBAL admin holds the section grant on dd128: only the record door refuses
		const globalAdmin = {
			userId: -1,
			username: 'root',
			isAdmin: true,
			isGlobalAdmin: true,
		} as unknown as Principal;
		expect(await getPermissions(globalAdmin, 'dd128', 'dd128')).toBeGreaterThan(0);
		for (const id of [-1, '-1', 0, '0']) {
			expect(await relatedOf(globalAdmin, 'dd128', id)).toBe('perm.denied');
		}
		// control: a positive id of a readable section is answered
		expect(await relatedOf(admin, T3, host)).toBe('NO THROW');
	});

	test('RCY-385 / RCZ-090: the DISTINCT targets judged in ONE batched pass, charged BEFORE it runs', async () => {
		const ids = [host, hostB, host + 100_000, host + 100_001];
		const many = {
			$and: [
				{
					references: {
						locators: [...ids, host].map((id) => ({ section_tipo: T3, section_id: id })),
					},
				},
			],
		};
		// the batched host door (RCZ-090): never a per-target probe
		const single = spyOn(recordScope, 'principalCanAccessRecord');
		const probes = spyOn(recordScope, 'assertHostRecordsReadable');
		const charges = spyOn(requestBudget, 'chargeRequestBudget');
		const build = () =>
			runWithRequestContext(
				{ session: null, requestId: 'zzrefs-persona', clientIp: '', principal: admin },
				() =>
					runWithRequestBudget(new RequestBudget(), () =>
						codeOf(() => buildSearchSql(windowSqo(T3, many), { principal: admin })),
					),
			);
		try {
			expect(await build()).toBe('NO THROW');
			const charged = charges.mock.calls.filter(([, site]) => site === 'search.references_hosts');
			expect(charged.map(([units]) => units)).toEqual([ids.length]); // distinct, the repeat dedup'd
			expect(single.mock.calls.length).toBe(0);
			expect(probes.mock.calls.length).toBe(1);
			expect((probes.mock.calls[0]?.[1] as unknown[]).length).toBe(ids.length);
			// the charge refusing → NO probe ran (charged before, never after, the probes)
			probes.mockClear();
			charges.mockImplementation(((units: number, site: string) => {
				if (site === 'search.references_hosts') {
					throw new DedaloError('request.budget_exceeded', { message: `planted: ${units}` });
				}
			}) as never);
			expect(await build()).toBe('request.budget_exceeded');
			expect(probes.mock.calls.length).toBe(0);
		} finally {
			single.mockRestore();
			probes.mockRestore();
			charges.mockRestore();
		}
	});

	test('editor: no read on the target section → perm.denied (the panel host gate)', async () => {
		const denied = clientFilter(CRAWL_DENIED_SECTION, 1);
		const code = await runWithRequestContext(
			{ session: null, requestId: 'zzrefs-persona', clientIp: '', principal: editor },
			() => codeOf(() => buildSearchSql(windowSqo(T3, denied), { principal: editor })),
		);
		expect(code).toBe('perm.denied');
		// the gate IS the panel's host gate (getPermissions on the target section),
		// whoever asks: the leaf refuses exactly when the panel would
		for (const principal of [editor, admin, await resolvePrincipal(-1)]) {
			const level = await getPermissions(principal, CRAWL_DENIED_SECTION, CRAWL_DENIED_SECTION);
			const asked = await runWithRequestContext(
				{ session: null, requestId: 'zzrefs-persona', clientIp: '', principal },
				() => codeOf(() => buildSearchSql(windowSqo(T3, denied), { principal })),
			);
			expect(asked).toBe(level >= 1 ? 'NO THROW' : 'perm.denied');
		}
		// root reads every section: the refusal is the grant, never the section
		const root = await resolvePrincipal(-1);
		expect(await getPermissions(root, CRAWL_DENIED_SECTION, CRAWL_DENIED_SECTION)).toBeGreaterThan(
			0,
		);
	});
});
