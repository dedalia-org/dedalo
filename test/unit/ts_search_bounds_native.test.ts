/**
 * THE TREE'S READ BOUNDS — TS-native gates for RC deep audit RCX-107 (mode B
 * cap), RCX-109 (search tree per-level + whole-answer cut, `truncated`) and RC
 * delta re-audit RCY-224 (a cut level is DESCRIBED: `level_pagination`, never
 * under an ancestor withheld as out of scope).
 * Wire: engineering/wire_contract/WC-2026-12-06-tree-node-record-scope.md.
 *
 * THE SITUATION IS OWNED (review DE10/DE11). The levels must be larger than
 * the bounds — 305 children under one parent; 17 × 300 so the answer crosses
 * TREE_SEARCH_MAX_NODES (5000) — so they live in `zztsb*` scratch sections this
 * file declares (situation → ensureSituation / dropSituation): ids, rows and
 * the sweep belong to sections nothing else writes. No id band of a shared
 * section is reserved or swept. The levels' rows are bulk-inserted into the
 * owned sections (one statement each); dropSituation sweeps those sections
 * whole, their TM and counters, and the TLD's nodes.
 *
 *   TREE (zztsb1, matrix_hierarchy): term zztsb2, parent zztsb3, children zztsb4.
 *   HIDDEN (zztsb10, matrix_hierarchy): term zztsb11, parent zztsb12, children
 *     zztsb13 — a section the scoped reader holds NO grant on.
 *
 * The scoped reader is a throwaway user + profile (counter-allocated dd128 /
 * dd234 records) granted TREE and its term only, MARKED 'zztsb_reader'; both
 * beforeAll (a crashed run's) and afterAll sweep every marked reader, its TM
 * and its activity rows, and afterAll asserts none is left.
 *
 * WHAT IS PINNED
 *   B1. mode B: more than CLIENT_MAX_LIMIT DISTINCT children → refused
 *       (request.invalid_options naming the max), never cut; the same length
 *       made of repeats is accepted (the cap counts distinct addresses).
 *   S1. a level of 305 under a hit's ancestor: the answer shows the first
 *       TREE_SEARCH_SIBLINGS_PER_LEVEL siblings plus the hit, says
 *       `truncated`, and describes the level as {total: 305, limit: 300,
 *       offset: 0} under the ancestor's ts_id.
 *   S2. a level shown whole carries NO level_pagination entry.
 *   S3. seventeen 300-levels: the answer stops at the node budget (every hit
 *       still placed), says `truncated`, and every level the budget cut is
 *       described with limit < total (the positions it really covers).
 *   S4. a 305-child ancestor in a section the reader cannot read: withheld,
 *       and NO level_pagination entry — its stored child count is not the
 *       reader's (DE8). Control: the superuser gets the entry.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { CLIENT_MAX_LIMIT } from '../../src/core/concepts/sqo.ts';
import { deleteMatrixRecord, updateMatrixKeyData } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	searchThesaurus,
	TREE_SEARCH_MAX_NODES,
	TREE_SEARCH_SIBLINGS_PER_LEVEL,
} from '../../src/core/ts_object/search.ts';
import { getChildrenData } from '../../src/core/ts_object/ts_api.ts';
import { sweepActivityRows } from '../helpers/activity_rows.ts';

const MATRIX_HIERARCHY_TABLE = 'dd425';
const TREE = 'zztsb1';
const TERM = 'zztsb2';
const PARENT = 'zztsb3';
const CHILDREN = 'zztsb4';
const HIDDEN = 'zztsb10';
const HIDDEN_TERM = 'zztsb11';
const HIDDEN_PARENT = 'zztsb12';
const HIDDEN_CHILDREN = 'zztsb13';

const S = situation({
	tld: 'zztsb',
	name: 'ts_search_bounds_native',
	nodes: [
		{
			tipo: TREE,
			parent: 'test1',
			model: 'section',
			relations: [{ tipo: MATRIX_HIERARCHY_TABLE }],
		},
		{ tipo: TERM, parent: TREE, model: 'component_input_text', order_number: 1 },
		{ tipo: PARENT, parent: TREE, model: 'component_relation_parent', order_number: 2 },
		{
			tipo: CHILDREN,
			parent: TREE,
			model: 'component_relation_children',
			relations: [{ tipo: PARENT }],
			order_number: 3,
		},
		{
			tipo: HIDDEN,
			parent: 'test1',
			model: 'section',
			relations: [{ tipo: MATRIX_HIERARCHY_TABLE }],
		},
		{ tipo: HIDDEN_TERM, parent: HIDDEN, model: 'component_input_text', order_number: 1 },
		{ tipo: HIDDEN_PARENT, parent: HIDDEN, model: 'component_relation_parent', order_number: 2 },
		{
			tipo: HIDDEN_CHILDREN,
			parent: HIDDEN,
			model: 'component_relation_children',
			relations: [{ tipo: HIDDEN_PARENT }],
			order_number: 3,
		},
	],
});

/** S1: TREE/1 with 305 children (2..306); the hit is the LAST, past the first 300. */
const WIDE_PARENT = 1;
const WIDE_COUNT = 305;
/** S2: TREE/400 with 3 children (401..403). */
const NARROW_PARENT = 400;
/** S3: TREE/500..516, 300 children each from 1000. */
const BUDGET_PARENTS = 17;
const BUDGET_PARENT_MIN = 500;
const BUDGET_CHILD_MIN = 1000;
/** S4: HIDDEN/1 with 304 hidden children (2..305) + one TREE child, the hit (TREE/9000). */
const HIDDEN_PARENT_ID = 1;
const HIDDEN_HIT = 9000;

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

/** The parent link a child stores (dd47), under the CHILD section's parent component. */
const link = (fromTipo: string, parentSection: string, parentId: number) => ({
	id: 1,
	type: 'dd47',
	section_id: parentId,
	section_tipo: parentSection,
	from_component_tipo: fromTipo,
});

/**
 * Bulk-insert rows of an OWNED section: `ids`, each with `termOf(id)` and, when
 * `parent` is given, a parent link stored under `parent.key` naming
 * `parent.from` (the PARENT section's parent tipo — the inverse index the
 * children door asks; for a same-section child they are the same tipo).
 */
async function seedRows(
	sectionTipo: string,
	termTipo: string,
	ids: readonly number[],
	termOf: (id: number) => string,
	parent: { key: string; from: string; section: string; id: number } | null,
): Promise<void> {
	await assertTestDatabase('ts_search_bounds_native seed');
	// The link is stored under the child section's parent key (getParents reads
	// it) AND, for a cross-section child, under the parent section's own parent
	// key too (the children door's inverse index reads that one).
	const relation =
		parent === null
			? {}
			: {
					[parent.key]: [link(parent.from, parent.section, parent.id)],
					[parent.from]: [link(parent.from, parent.section, parent.id)],
				};
	await sql.unsafe(
		`INSERT INTO matrix_hierarchy (section_tipo, section_id, relation, "string", data)
		 SELECT $1, t.id, $2::text::jsonb,
		        jsonb_build_object($3::text, jsonb_build_array(
		          jsonb_build_object('id', 1, 'lang', 'lg-nolan', 'value', t.term))),
		        jsonb_build_object('section_tipo', $6::text, 'section_id', t.id)
		 FROM unnest($4::int[], $5::text[]) AS t(id, term)`,
		[sectionTipo, JSON.stringify(relation), termTipo, ids, ids.map(termOf), sectionTipo],
	);
}

const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
const inTree = (parentId: number) => ({ key: PARENT, from: PARENT, section: TREE, id: parentId });

/** The thesaurus SQO the client sends: one contains-filter on the term component. */
function termSqo(term: string): Record<string, unknown> {
	return {
		id: 'thesaurus',
		section_tipo: [TREE],
		limit: 100,
		offset: 0,
		filter: { $and: [{ q: term, path: [{ section_tipo: TREE, component_tipo: TERM }] }] },
		select: [],
	};
}

const tsId = (section: string, id: number) => `${section}_${id}`;

/**
 * The throwaway scoped reader: grants on TREE and its term ONLY. FINDABLE
 * (review R2-7): the user's username (dd132) and the profile's name (dd237)
 * carry READER_MARK, and the profile's grants name the owned zztsb sections, so
 * a crashed run's reader is found and swept by the NEXT run's beforeAll — never
 * left behind with grants on a dropped section.
 */
const READER_MARK = 'zztsb_reader';
let reader: Principal;

async function buildReader(): Promise<Principal> {
	const profileId = await createSectionRecord('dd234', -1);
	const userId = await createSectionRecord('dd128', -1);
	const mark = [{ id: 1, lang: 'lg-nolan', value: READER_MARK }];
	await updateMatrixKeyData('matrix_profiles', 'dd234', profileId, 'string', 'dd237', mark);
	await updateMatrixKeyData('matrix_users', 'dd128', userId, 'string', 'dd132', mark);
	await updateMatrixKeyData('matrix_users', 'dd128', userId, 'relation', 'dd1725', [
		{
			id: 1,
			type: 'dd151',
			section_tipo: 'dd234',
			section_id: String(profileId),
			from_component_tipo: 'dd1725',
		},
	]);
	await updateMatrixKeyData('matrix_profiles', 'dd234', profileId, 'misc', 'dd774', [
		{ id: 1, tipo: TREE, section_tipo: TREE, value: 1 },
		{ id: 2, tipo: TERM, section_tipo: TREE, value: 1 },
	]);
	clearPrincipalCache();
	clearPermissionsCache();
	return resolvePrincipal(userId);
}

/** Every reader record this gate ever made: by its mark, or (profile) by grants on an owned section. */
async function readerRecords(): Promise<[string, string, number][]> {
	const users = (await sql.unsafe(
		`SELECT section_id FROM matrix_users WHERE section_tipo = 'dd128'
		   AND string->'dd132' @> $1::text::jsonb`,
		[JSON.stringify([{ value: READER_MARK }])],
	)) as { section_id: number }[];
	const profiles = (await sql.unsafe(
		`SELECT section_id FROM matrix_profiles WHERE section_tipo = 'dd234'
		   AND (string->'dd237' @> $1::text::jsonb
		        OR misc->'dd774' @> $2::text::jsonb OR misc->'dd774' @> $3::text::jsonb)`,
		[
			JSON.stringify([{ value: READER_MARK }]),
			JSON.stringify([{ section_tipo: TREE }]),
			JSON.stringify([{ section_tipo: HIDDEN }]),
		],
	)) as { section_id: number }[];
	return [
		...users.map((row): [string, string, number] => [
			'matrix_users',
			'dd128',
			Number(row.section_id),
		]),
		...profiles.map((row): [string, string, number] => [
			'matrix_profiles',
			'dd234',
			Number(row.section_id),
		]),
	];
}

/** Sweep every reader record (a crashed run's too) + its TM and activity rows. Returns what is left. */
async function dropReaders(): Promise<number> {
	await assertTestDatabase('ts_search_bounds_native reader sweep');
	for (const [table, tipo, id] of await readerRecords()) {
		await deleteMatrixRecord(table, tipo, id);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[tipo, id],
		);
		await sweepActivityRows(tipo, [id]);
	}
	clearPrincipalCache();
	clearPermissionsCache();
	return (await readerRecords()).length;
}

beforeAll(async () => {
	await dropReaders(); // a crashed run's reader goes first
	await ensureSituation(S);
	// the levels (owned sections only; a crashed run's rows go first)
	await sql.unsafe('DELETE FROM matrix_hierarchy WHERE section_tipo IN ($1, $2)', [TREE, HIDDEN]);
	await seedRows(TREE, TERM, [WIDE_PARENT], () => 'zzbound wide parent', null);
	await seedRows(
		TREE,
		TERM,
		range(WIDE_PARENT + 1, WIDE_COUNT),
		(id) => (id === WIDE_PARENT + WIDE_COUNT ? 'zzboundwidehit' : `zzbound wide child ${id}`),
		inTree(WIDE_PARENT),
	);
	await seedRows(TREE, TERM, [NARROW_PARENT], () => 'zzbound narrow parent', null);
	await seedRows(
		TREE,
		TERM,
		range(NARROW_PARENT + 1, 3),
		(id) => (id === NARROW_PARENT + 1 ? 'zzboundnarrowhit' : `zzbound narrow child ${id}`),
		inTree(NARROW_PARENT),
	);
	for (let p = 0; p < BUDGET_PARENTS; p++) {
		const parent = BUDGET_PARENT_MIN + p;
		const first = BUDGET_CHILD_MIN + p * TREE_SEARCH_SIBLINGS_PER_LEVEL;
		await seedRows(TREE, TERM, [parent], () => `zzbound budget parent ${parent}`, null);
		await seedRows(
			TREE,
			TERM,
			range(first, TREE_SEARCH_SIBLINGS_PER_LEVEL),
			(id) => (id === first ? 'zzboundbudgethit' : `zzbound budget child ${id}`),
			inTree(parent),
		);
	}
	// S4: the hidden ancestor and its 305 children (304 hidden + the TREE hit)
	const hiddenLevel = {
		key: HIDDEN_PARENT,
		from: HIDDEN_PARENT,
		section: HIDDEN,
		id: HIDDEN_PARENT_ID,
	};
	await seedRows(HIDDEN, HIDDEN_TERM, [HIDDEN_PARENT_ID], () => 'zzbound hidden parent', null);
	await seedRows(
		HIDDEN,
		HIDDEN_TERM,
		range(HIDDEN_PARENT_ID + 1, 304),
		(id) => `zzbound hidden child ${id}`,
		hiddenLevel,
	);
	// the hit's link: under ITS section's parent key (getParents), naming the
	// HIDDEN parent tipo (the children door's inverse index)
	await seedRows(TREE, TERM, [HIDDEN_HIT], () => 'zzboundhiddenhit', {
		key: PARENT,
		from: HIDDEN_PARENT,
		section: HIDDEN,
		id: HIDDEN_PARENT_ID,
	});
	await clearOntologyDerivedCaches();
	reader = await buildReader();
}, 180000);

afterAll(async () => {
	const readers = await dropReaders();
	const residue = await dropSituation(S);
	if (residue !== 0 || readers !== 0) {
		throw new Error(`ts_search_bounds_native: residue situation=${residue} readers=${readers}`);
	}
}, 180000); // ~5,700 owned rows + their TM: the default 5 s hook budget cuts the sweep

describe('get_children_data mode B is capped (RCX-107)', () => {
	const request = (children: unknown[]) =>
		({
			dd_api: 'dd_ts_api',
			action: 'get_children_data',
			source: { section_tipo: TREE, section_id: WIDE_PARENT, children },
		}) as never;

	test('more than CLIENT_MAX_LIMIT distinct children → request.invalid_options, nothing cut', async () => {
		const distinct = range(1, CLIENT_MAX_LIMIT + 1).map((id) => ({
			section_tipo: TREE,
			section_id: id,
		}));
		let code: unknown = null;
		let coordinates: unknown = null;
		try {
			await getChildrenData(request(distinct), SUPERUSER);
		} catch (error) {
			code = (error as { code?: unknown }).code;
			coordinates = (error as { coordinates?: unknown }).coordinates;
		}
		expect(code).toBe('request.invalid_options');
		expect(coordinates).toMatchObject({ field: 'source.children', max: CLIENT_MAX_LIMIT });
	}, 60000);

	test('the same length made of REPEATS is accepted (the cap counts distinct addresses)', async () => {
		const repeats = range(0, CLIENT_MAX_LIMIT + 1).map(() => ({
			section_tipo: TREE,
			section_id: WIDE_PARENT + 1,
		}));
		const response = (await getChildrenData(request(repeats), SUPERUSER)) as {
			data?: { ar_children_data?: unknown[] };
		};
		expect(response.data?.ar_children_data).toHaveLength(1);
	}, 60000);
});

describe('tree search is bounded and the cut is described (RCX-109, RCY-224)', () => {
	test('S1: a 305-level shows 300 + the hit, says truncated, and carries its page', async () => {
		const answer = await searchThesaurus(termSqo('zzboundwidehit'), SUPERUSER);
		const level = answer.result.filter((node) => node.ts_parent === tsId(TREE, WIDE_PARENT));
		expect(answer.found.map((hit) => hit.section_id)).toEqual([WIDE_PARENT + WIDE_COUNT]);
		expect(level.length).toBe(TREE_SEARCH_SIBLINGS_PER_LEVEL + 1);
		expect(level.map((node) => node.ts_id)).toContain(tsId(TREE, WIDE_PARENT + WIDE_COUNT));
		expect(answer.truncated).toBe(true);
		expect(answer.level_pagination).toEqual({
			[tsId(TREE, WIDE_PARENT)]: {
				total: WIDE_COUNT,
				limit: TREE_SEARCH_SIBLINGS_PER_LEVEL,
				offset: 0,
			},
		});
	}, 120000);

	test('S2: a level shown whole carries no page and no truncation', async () => {
		const answer = await searchThesaurus(termSqo('zzboundnarrowhit'), SUPERUSER);
		expect(
			answer.result.filter((node) => node.ts_parent === tsId(TREE, NARROW_PARENT)),
		).toHaveLength(3);
		expect(answer.truncated).toBe(false);
		expect(answer.level_pagination).toEqual({});
	}, 60000);

	test('S3: seventeen 300-levels stop at the node budget; every cut level is described truly', async () => {
		const answer = await searchThesaurus(termSqo('zzboundbudgethit'), SUPERUSER);
		const hits = answer.found.map((hit) => tsId(TREE, hit.section_id));
		expect(hits).toHaveLength(BUDGET_PARENTS);
		const ids = new Set(answer.result.map((node) => node.ts_id));
		for (const hit of hits) expect(ids.has(hit)).toBe(true); // every hit still placed
		// budget + the path nodes placed past it (each later hit and its root)
		expect(answer.result.length).toBeLessThanOrEqual(TREE_SEARCH_MAX_NODES + 2 * BUDGET_PARENTS);
		expect(answer.result.length).toBeLessThan(
			BUDGET_PARENTS * (TREE_SEARCH_SIBLINGS_PER_LEVEL + 1),
		);
		expect(answer.truncated).toBe(true);
		const cut = Object.entries(answer.level_pagination);
		expect(cut.length).toBeGreaterThan(0);
		for (const [parentTsId, page] of cut) {
			expect(page.total).toBe(TREE_SEARCH_SIBLINGS_PER_LEVEL);
			expect(page.offset).toBe(0);
			expect(page.limit).toBeLessThan(page.total);
			// the page's leading positions are really there (the superuser prunes nothing)
			const shown = answer.result.filter((node) => node.ts_parent === parentTsId);
			expect(shown.length).toBeGreaterThanOrEqual(page.limit);
		}
		// a level the budget never reached is whole: no entry
		const first = answer.found[0] as { section_id: number };
		const firstParent =
			BUDGET_PARENT_MIN +
			Math.floor((first.section_id - BUDGET_CHILD_MIN) / TREE_SEARCH_SIBLINGS_PER_LEVEL);
		expect(answer.level_pagination[tsId(TREE, firstParent)]).toBeUndefined();
	}, 300000);

	test('S4: a cut level under an ancestor the reader cannot see is withheld AND undescribed (DE8)', async () => {
		const hiddenTsId = tsId(HIDDEN, HIDDEN_PARENT_ID);
		// control: the superuser sees the ancestor, so its cut level is described
		const control = await searchThesaurus(termSqo('zzboundhiddenhit'), SUPERUSER);
		expect(control.found.map((hit) => hit.section_id)).toEqual([HIDDEN_HIT]);
		expect(control.level_pagination[hiddenTsId]).toEqual({
			total: 305,
			limit: TREE_SEARCH_SIBLINGS_PER_LEVEL,
			offset: 0,
		});
		const scoped = await searchThesaurus(termSqo('zzboundhiddenhit'), reader);
		expect(scoped.found.map((hit) => hit.section_id)).toEqual([HIDDEN_HIT]);
		const ancestor = scoped.result.find((node) => node.ts_id === hiddenTsId);
		expect(ancestor?.ar_elements).toEqual([]); // withheld (RCX-110)
		expect(scoped.result.map((node) => node.ts_id)).toContain(tsId(TREE, HIDDEN_HIT));
		expect(scoped.level_pagination).toEqual({});
		expect(scoped.truncated).toBe(true); // the tree is still said partial
	}, 120000);
});
