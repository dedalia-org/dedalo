/**
 * THE INDEXATIONS OF A WHOLE BRANCH, OF ANY SIZE
 * (WC-2026-12-26-indexation-grid-branch).
 *
 * The recursive badge of a tree term counts over the term and all its descendants, on
 * the server. Its CLICK sent every one of those terms as a `filter_by_locators` entry,
 * which a request holds 2,048 of: on a larger branch the click was refused. The client
 * now names the ROOT term and says `children_recursive: true`; the server expands it with
 * the badge's own expansion (relations/term_branch.ts termBranch), at both doors the
 * opened list uses — `get_indexation_grid` (every page) and `count` (its paginator).
 *
 *   (a) a branch of more than 2,048 terms: the list form of it does not fit a request;
 *       the branch form serves every row once, page by page, and its total is the badge's
 *   (b) the follow-ups of an open list: a section left out, a defaulted page's notice
 *   (c) the branch form answers exactly what the list form answers for the same terms
 *   (d) a caller's scope: the root is gated as a listed host; a pointer at a descendant the
 *       caller may not read is a WITHHELD row, counted and said, naming nothing of the term
 *   (e) the client value: one term, the source's own, and a real boolean — else refused
 *   (f) cost: the statements of a total do not grow with the branch, a pointer is looked
 *       up among the terms (never compared with each), and the branch is charged to the
 *       request budget at both doors
 *   (g) THE WALK: pages are cut by POINTERS, so the total counts pointers (`count` with
 *       `breakdown: true`): turning pages as paginator.js does reaches every row once —
 *       several pointers per record, unreadable rows first, a section filter, both forms
 *
 * SITUATION: test3 records under one root (parent component test71) plus one test6813
 * record in the branch, 520 indexing records, on terms_grid_door_fixture's personas; (g) has a branch of its own.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type ApiRequestContext, dispatchRqo } from '../../src/core/api/dispatch.ts';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import { type Rqo, rqoSchema } from '../../src/core/concepts/rqo.ts';
import { SCALAR_BOUNDS } from '../../src/core/concepts/scalar_bounds.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { runWithQueryTap } from '../../src/core/db/query_tap.ts';
import { termBranch } from '../../src/core/relations/term_branch.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import { findInverseReferenceLocators } from '../../src/core/search/search_related.ts';
import { indexationRowsPast } from '../../src/core/section/indexation_grid.ts';
import { clearSectionDataCaches } from '../../src/core/section_record/save_event.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { getCountDataGroupBy } from '../../src/core/ts_object/ts_object.ts';
import {
	installTermsGridDoorFixture,
	removeTermsGridDoorFixture,
	TG_CONTROL_USER_ID,
	TG_PROJECT_ID,
	TG_SECTION,
	TG_SECTION_DENIED_USER_ID,
	TG_TERM_COMPONENT,
	TG_TOP_SECTION,
	termsGridDoorResidue,
} from '../helpers/terms_grid_door_fixture.ts';

/** This file's id band in test3 / test6813, swept whole. */
const FIRST_ID = 9_410_000;
const LAST_ID = 9_449_999;

/** The root, its LIMBS (level 1) and their leaves (level 2): one branch. */
const ROOT = FIRST_ID;
const LIMBS = 40;
const LEAVES_PER_LIMB = 60;
const TERMS = LIMBS * LEAVES_PER_LIMB;
const FIRST_LIMB = FIRST_ID + 1;
const FIRST_LEAF = FIRST_ID + 1000;
/** A term nobody but a global admin may read (no project), under the root, and its child (readable). */
const HIDDEN_TERM = FIRST_ID + 500;
const BELOW_HIDDEN = FIRST_ID + 501;
/** A term of ANOTHER section in the branch. */
const CROSS_TERM = FIRST_ID + 502;
/** The root, limbs, leaves and the three above. */
const BRANCH_SIZE = 1 + LIMBS + TERMS + 3;

/** (g)'s own branch: three terms and one nobody but a global admin may read, all under WALK_ROOT. */
const WALK_ROOT = FIRST_ID + 600;
const WALK_TERMS = [601, 602, 603].map((n) => FIRST_ID + n);
const WALK_HIDDEN = FIRST_ID + 604;
const WALK_HIDDEN_NAME = 'zzHiddenTermName';
/** Its records, by number (their pointers in id order): */
const WALK_GROUP_HIDDEN = [1000, 1024]; // the section_top out of scope: one pointer
const WALK_ROW_HIDDEN = [1025, 1049]; // the indexing record out of scope: one pointer
const WALK_READABLE = [1050, 1079]; // three pointers each
const WALK_TO_HIDDEN = 1080; // readable, pointing only at the hidden term
const WALK_TO_BOTH = 1081; // readable, one pointer at a term and one at the hidden term
const WALK_POINTERS = 25 + 25 + 30 * 3 + 1 + 2;

/** The indexing records: one per n, pointing at the term `indexedTerm(n)`. */
const ROWS = 520;
const FIRST_INDEXING = FIRST_ID + 10_000;
const FIRST_TOP = FIRST_ID + 20_000;
const HIDDEN_ROW = 100;
const BELOW_HIDDEN_ROW = 101;
const CROSS_ROW = 102;

const PARENT_COMPONENT = 'test71';
/** test3's own index component (dd96, from any section). */
const INDEX_COMPONENT = 'test25';
const fragment = (n: number) => `tgbranch${String(n).padStart(4, '0')}x`;

type Address = { section_tipo: string; section_id: number };
const ROOT_TERM: Address = { section_tipo: TG_SECTION, section_id: ROOT };
const FIRST_LIMB_TERM: Address = { section_tipo: TG_SECTION, section_id: FIRST_LIMB };

function indexedTerm(n: number): Address {
	if (n === HIDDEN_ROW) return { section_tipo: TG_SECTION, section_id: HIDDEN_TERM };
	if (n === BELOW_HIDDEN_ROW) return { section_tipo: TG_SECTION, section_id: BELOW_HIDDEN };
	if (n === CROSS_ROW) return { section_tipo: TG_TOP_SECTION, section_id: CROSS_TERM };
	if (n === 0) return ROOT_TERM;
	return { section_tipo: TG_SECTION, section_id: FIRST_LEAF + ((n * 7) % TERMS) };
}

const inProject = (filter: string) => ({
	[filter]: [
		{
			id: 1,
			type: 'dd151',
			section_id: TG_PROJECT_ID,
			section_tipo: 'dd153',
			from_component_tipo: filter,
		},
	],
});
const under = (parentId: number) => ({
	[PARENT_COMPONENT]: [
		{
			id: 1,
			type: 'dd47',
			section_id: parentId,
			section_tipo: TG_SECTION,
			from_component_tipo: PARENT_COMPONENT,
		},
	],
});

type NewRecord = Address & { string: unknown; relation: unknown };
const term = (id: number, relation: object, section = TG_SECTION): NewRecord => ({
	section_tipo: section,
	section_id: id,
	string: {},
	relation,
});
const FILTER = 'test101';
const TOP_FILTER = 'test6834';
const TOP_PORTAL = 'test6837';
/** Seed-shipped tipos, spelled as terms_grid_door_fixture does. */
const TEXT_AREA = `${'rsc'}36`;
const TEXT_INDEX = `${'rsc'}860`;

function branchRecords(): NewRecord[] {
	const records = [
		term(ROOT, inProject(FILTER)),
		term(HIDDEN_TERM, under(ROOT)),
		term(BELOW_HIDDEN, { ...inProject(FILTER), ...under(HIDDEN_TERM) }),
		term(CROSS_TERM, { ...inProject(TOP_FILTER), ...under(ROOT) }, TG_TOP_SECTION),
	];
	for (let limb = 0; limb < LIMBS; limb++) {
		records.push(term(FIRST_LIMB + limb, { ...inProject(FILTER), ...under(ROOT) }));
	}
	for (let leaf = 0; leaf < TERMS; leaf++) {
		const limb = FIRST_LIMB + Math.floor(leaf / LEAVES_PER_LIMB);
		records.push(term(FIRST_LEAF + leaf, { ...inProject(FILTER), ...under(limb) }));
	}
	return records;
}

/** One indexing record and its section_top group, as terms_grid_door_fixture's groups. */
function indexingRecords(
	n: number,
	terms: Address[] = [indexedTerm(n)],
	inScope = { top: true, row: true },
): NewRecord[] {
	const label = fragment(n);
	const top = FIRST_TOP + n;
	const indexing = FIRST_INDEXING + n;
	return [
		term(
			top,
			{
				...(inScope.top ? inProject(TOP_FILTER) : {}),
				[TOP_PORTAL]: [
					{
						id: 1,
						type: 'dd151',
						section_id: indexing,
						section_tipo: TG_SECTION,
						from_component_tipo: TOP_PORTAL,
					},
				],
			},
			TG_TOP_SECTION,
		),
		{
			section_tipo: TG_SECTION,
			section_id: indexing,
			string: {
				[TEXT_AREA]: [
					{
						id: 1,
						lang: 'lg-spa',
						value: `<p>a [index-n-1-${label}-data::data]${label}[/index-n-1-${label}-data::data] b</p>`,
					},
				],
			},
			relation: {
				...(inScope.row ? inProject(FILTER) : {}),
				[TEXT_INDEX]: terms.map((at, index) => ({
					id: index + 1,
					type: 'dd96',
					tag_id: '1',
					section_tipo: at.section_tipo,
					section_id: String(at.section_id),
					section_top_id: String(top),
					section_top_tipo: TG_TOP_SECTION,
					tag_component_tipo: TEXT_AREA,
					from_component_tipo: TEXT_INDEX,
				})),
			},
		},
	];
}

const walkTerm = (id: number): Address => ({ section_tipo: TG_SECTION, section_id: id });
const between = ([first, last]: number[]) =>
	Array.from({ length: Number(last) - Number(first) + 1 }, (_, i) => Number(first) + i);

function walkRecords(): NewRecord[] {
	const terms = WALK_TERMS.map(walkTerm);
	const [one] = terms as [Address];
	const hidden = walkTerm(WALK_HIDDEN);
	return [
		term(WALK_ROOT, inProject(FILTER)),
		...WALK_TERMS.map((id) => term(id, { ...inProject(FILTER), ...under(WALK_ROOT) })),
		{
			...term(WALK_HIDDEN, under(WALK_ROOT)),
			string: { [TG_TERM_COMPONENT]: [{ id: 1, lang: 'lg-spa', value: WALK_HIDDEN_NAME }] },
		},
		...between(WALK_GROUP_HIDDEN).flatMap((n) =>
			indexingRecords(n, [one], { top: false, row: true }),
		),
		...between(WALK_ROW_HIDDEN).flatMap((n) =>
			indexingRecords(n, [one], { top: true, row: false }),
		),
		...between(WALK_READABLE).flatMap((n) => indexingRecords(n, terms)),
		...indexingRecords(WALK_TO_HIDDEN, [hidden]),
		...indexingRecords(WALK_TO_BOTH, [one, hidden]),
	];
}

async function insertAll(records: NewRecord[]): Promise<void> {
	await assertTestDatabase('indexation_branch_native');
	await sql.unsafe(
		`INSERT INTO matrix_test (section_tipo, section_id, string, relation)
		 SELECT r.section_tipo, r.section_id, r.string, r.relation
		 FROM jsonb_to_recordset($1::text::jsonb)
		   AS r(section_tipo text, section_id int, string jsonb, relation jsonb)`,
		[encodeForJsonb(records)],
	);
}

async function sweep(): Promise<void> {
	await assertTestDatabase('indexation_branch_native sweep');
	await sql.unsafe('DELETE FROM matrix_test WHERE section_id BETWEEN $1 AND $2', [
		FIRST_ID,
		LAST_ID,
	]);
}

let superuser: Principal;
let control: Principal;
let sectionDenied: Principal;

beforeAll(async () => {
	await installTermsGridDoorFixture();
	await sweep();
	await insertAll([
		...branchRecords(),
		...Array.from({ length: ROWS }, (_, n) => indexingRecords(n)).flat(),
		...walkRecords(),
	]);
	clearSectionDataCaches();
	superuser = await resolvePrincipal(-1);
	control = await resolvePrincipal(TG_CONTROL_USER_ID);
	sectionDenied = await resolvePrincipal(TG_SECTION_DENIED_USER_ID);
}, 120_000);

afterAll(async () => {
	await sweep();
	await removeTermsGridDoorFixture();
	clearSectionDataCaches();
	const [left] = (await sql.unsafe(
		'SELECT count(*)::int AS n FROM matrix_test WHERE section_id BETWEEN $1 AND $2',
		[FIRST_ID, LAST_ID],
	)) as { n: number }[];
	expect([...(await termsGridDoorResidue()), `own rows left: ${left?.n}`]).toEqual([
		'own rows left: 0',
	]);
}, 60_000);

function contextFor(principal: Principal): ApiRequestContext {
	return {
		requestId: 'indexation-branch',
		clientIp: '127.0.0.1',
		session: {
			userId: principal.userId,
			username: `user_${principal.userId}`,
			isGlobalAdmin: principal.isGlobalAdmin,
			csrfToken: 'tok',
			applicationLang: null,
			dataLang: null,
		},
		csrfCandidate: 'tok',
		principal,
	} as unknown as ApiRequestContext;
}

interface Answer {
	status: number;
	code: string | null;
	data: unknown;
	notices: string[];
	withheld: number | undefined;
	/** The whole body as sent. */
	raw: string;
}

/** What the client sends for an opened list: ts_object.js show_indexations, then dd_grid. */
function rqoOf(action: string, source: Address, sqo: object, tipo: string): Rqo {
	return {
		action,
		dd_api: 'dd_core_api',
		prevent_lock: true,
		source: { ...source, section_id: String(source.section_id), tipo, value: null },
		sqo: { mode: 'related', section_tipo: ['all'], ...sqo },
	} as unknown as Rqo;
}

async function ask(principal: Principal, rqo: Rqo): Promise<Answer> {
	const outcome = await runWithRequestLangs({ applicationLang: 'lg-spa', dataLang: 'lg-spa' }, () =>
		dispatchRqo(rqo, contextFor(principal)),
	);
	const body = outcome.body as unknown as {
		data?: unknown;
		error?: { code: string };
		notices?: { code: string }[];
		withheld_rows?: number;
	};
	return {
		status: outcome.status,
		code: body.error?.code ?? null,
		data: body.data,
		notices: (body.notices ?? []).map((notice) => notice.code),
		withheld: body.withheld_rows,
		raw: JSON.stringify(body),
	};
}

const branchOf = (root: Address) => ({ filter_by_locators: [root], children_recursive: true });

/** Personas hold the grant on test52 only: any non-index tipo asks dd96, as the index does. */
const grid = (principal: Principal, source: Address, sqo: object, tipo = TG_TERM_COMPONENT) =>
	ask(principal, rqoOf('get_indexation_grid', source, { limit: 200, offset: 0, ...sqo }, tipo));
const recordCount = (
	principal: Principal,
	source: Address,
	sqo: object,
	tipo = TG_TERM_COMPONENT,
) => ask(principal, rqoOf('count', source, sqo, tipo));
/** The grid's total, as dd_grid.get_total asks it. */
const count = (principal: Principal, source: Address, sqo: object, tipo = TG_TERM_COMPONENT) =>
	recordCount(principal, source, { ...sqo, breakdown: true }, tipo);

const totalOf = (answer: Answer) => (answer.data as { total: number }).total;

/** The rows a grid quotes, by their number, in order of appearance and NOT deduplicated. */
function rowsOf(answer: Answer): number[] {
	const quoted = JSON.stringify(answer.data).matchAll(/>?tgbranch(\d{4})x(?=[^-])/g);
	return [...quoted].map((match) => Number(match[1]));
}
const ascending = (rows: number[]) => [...rows].sort((a, b) => a - b);
const allRows = (except: number[] = []) =>
	Array.from({ length: ROWS }, (_, n) => n).filter((n) => !except.includes(n));

const badge = (root: Address) =>
	getCountDataGroupBy(root.section_tipo, root.section_id, INDEX_COMPONENT, {
		show_data: 'children',
	} as never);

describe('(a) a branch of more than 2,048 terms', () => {
	test('floor: the branch does not fit a request as a list, and it is indexed', async () => {
		const branch = await termBranch(ROOT_TERM);
		expect(branch).toHaveLength(BRANCH_SIZE);
		expect(branch[0]).toEqual(ROOT_TERM);
		expect(branch).toContainEqual({ section_tipo: TG_TOP_SECTION, section_id: CROSS_TERM });
		expect(SCALAR_BOUNDS.listEntries).toBe(2048);
		expect(BRANCH_SIZE).toBeGreaterThan(SCALAR_BOUNDS.listEntries);
		const listed = rqoOf(
			'get_indexation_grid',
			ROOT_TERM,
			{ filter_by_locators: branch },
			INDEX_COMPONENT,
		);
		expect(rqoSchema.safeParse(listed).success).toBe(false);
		const named = rqoOf('get_indexation_grid', ROOT_TERM, branchOf(ROOT_TERM), INDEX_COMPONENT);
		expect(rqoSchema.safeParse(named).success).toBe(true);
	});

	test('its pages serve every row once, and its total is the badge', async () => {
		const pages: number[][] = [];
		for (const offset of [0, 200, 400, 600]) {
			const page = await grid(
				superuser,
				ROOT_TERM,
				{ ...branchOf(ROOT_TERM), offset },
				INDEX_COMPONENT,
			);
			expect([page.status, page.withheld]).toEqual([200, 0]);
			pages.push(rowsOf(page));
		}
		expect(pages.map((rows) => rows.length)).toEqual([200, 200, 120, 0]);
		expect(ascending(pages.flat())).toEqual(allRows());

		const total = await count(superuser, ROOT_TERM, branchOf(ROOT_TERM), INDEX_COMPONENT);
		expect(total.status).toBe(200);
		expect(totalOf(total)).toBe(ROWS);
		expect((await badge(ROOT_TERM)).total).toBe(ROWS);
	});
});

describe('(b) the follow-ups of an open list', () => {
	test('the sections still checked narrow the page and the total alike', async () => {
		for (const [sections, expected] of [
			[[TG_SECTION], ROWS],
			[[TG_TOP_SECTION], 0],
		] as const) {
			const sqo = { ...branchOf(ROOT_TERM), section_tipo: sections };
			const page = await grid(superuser, ROOT_TERM, { ...sqo, limit: 1000 });
			expect(rowsOf(page)).toHaveLength(expected);
			expect(totalOf(await count(superuser, ROOT_TERM, sqo))).toBe(expected);
		}
	});

	test('a page without a limit owes the notice only when something lies past it', async () => {
		const page = async (offset: number) =>
			(await grid(superuser, ROOT_TERM, { ...branchOf(ROOT_TERM), limit: null, offset })).notices;
		// the door's default page is 500, and the branch has 520 rows
		expect(await page(0)).toEqual(['search.page_clamped']);
		expect(await page(20)).toEqual([]);
	});

	test('a term added below is in the next page and total', async () => {
		const added = FIRST_ID + 900;
		await insertAll([term(added, { ...inProject(FILTER), ...under(FIRST_LIMB) })]);
		clearSectionDataCaches(); // what every record write fires
		expect(await termBranch(ROOT_TERM)).toHaveLength(BRANCH_SIZE + 1);
		await sql.unsafe('DELETE FROM matrix_test WHERE section_tipo = $1 AND section_id = $2', [
			TG_SECTION,
			added,
		]);
		clearSectionDataCaches();
		expect(await termBranch(ROOT_TERM)).toHaveLength(BRANCH_SIZE);
	});
});

describe('(c) the branch form and the list form of the same terms', () => {
	test('same page, for the superuser and for a scoped reader', async () => {
		const listed = { filter_by_locators: await termBranch(FIRST_LIMB_TERM) };
		expect(listed.filter_by_locators).toHaveLength(LEAVES_PER_LIMB + 1);
		for (const principal of [superuser, control]) {
			const byList = await grid(principal, FIRST_LIMB_TERM, listed);
			const byBranch = await grid(principal, FIRST_LIMB_TERM, branchOf(FIRST_LIMB_TERM));
			expect(rowsOf(byList).length).toBeGreaterThan(3); // floor
			expect({ ...byBranch, raw: '' }).toEqual({ ...byList, raw: '' });
			expect(totalOf(await count(principal, FIRST_LIMB_TERM, branchOf(FIRST_LIMB_TERM)))).toBe(
				rowsOf(byList).length,
			);
		}
	});

	test('a term with no descendants answers as itself', async () => {
		const leaf = indexedTerm(1);
		const byBranch = await grid(superuser, leaf, branchOf(leaf));
		expect(rowsOf(byBranch)).toEqual([1]);
		const byList = await grid(superuser, leaf, { filter_by_locators: [leaf] });
		expect(byBranch.data).toEqual(byList.data);
	});
});

describe('(d) the caller’s scope', () => {
	test('a pointer at a descendant the caller may not read is a withheld row, counted and said', async () => {
		const served = await grid(control, ROOT_TERM, { ...branchOf(ROOT_TERM), limit: 1000 });
		expect([served.status, served.withheld]).toEqual([200, 1]);
		expect(served.notices).toEqual(['perm.out_of_scope']);
		// its readable child and the readable term of the other section stay
		expect(ascending(rowsOf(served))).toEqual(allRows([HIDDEN_ROW]));
		// the total is the badge's branch, whoever asks
		expect(totalOf(await count(control, ROOT_TERM, branchOf(ROOT_TERM)))).toBe(ROWS);
		// as the list form: the same term, listed, is refused
		const listed = [ROOT_TERM, indexedTerm(HIDDEN_ROW)];
		const refused = await grid(control, ROOT_TERM, { filter_by_locators: listed });
		expect([refused.status, refused.code]).toEqual([403, 'perm.denied']);
	});

	test('the root is gated as a listed host, at both doors', async () => {
		const hidden: Address = { section_tipo: TG_SECTION, section_id: HIDDEN_TERM };
		for (const door of [grid, count]) {
			const outOfScope = await door(control, hidden, branchOf(hidden));
			expect([outOfScope.status, outOfScope.code]).toEqual([403, 'perm.denied']);
			const noGrant = await door(sectionDenied, ROOT_TERM, branchOf(ROOT_TERM));
			expect([noGrant.status, noGrant.code]).toEqual([403, 'perm.denied']);
			expect((await door(superuser, hidden, branchOf(hidden))).status).toBe(200);
		}
	});
});

describe('(e) the client value is not trusted', () => {
	test('not one term, not the source’s term, or not a boolean: refused at both doors', async () => {
		const refusals: [string, object][] = [
			['no term', { filter_by_locators: [], children_recursive: true }],
			['no list', { children_recursive: true }],
			['two terms', { filter_by_locators: [ROOT_TERM, FIRST_LIMB_TERM], children_recursive: true }],
			['another term', branchOf(FIRST_LIMB_TERM)],
			[
				'no record',
				{ filter_by_locators: [{ section_tipo: TG_SECTION }], children_recursive: true },
			],
			['not a boolean', { filter_by_locators: [ROOT_TERM], children_recursive: 'yes' }],
		];
		for (const door of [grid, count]) {
			for (const [name, sqo] of refusals) {
				const refused = await door(superuser, ROOT_TERM, sqo);
				expect([name, refused.status, refused.code]).toEqual([name, 400, 'search.invalid_sqo']);
			}
		}
	});

	test('an empty list is nothing to show to a reader of the source, and a refusal to anyone else', async () => {
		for (const door of [grid, count]) {
			expect((await door(control, ROOT_TERM, { filter_by_locators: [] })).status).toBe(200);
			const refused = await door(sectionDenied, ROOT_TERM, { filter_by_locators: [] });
			expect([refused.status, refused.code]).toEqual([403, 'perm.denied']);
		}
		expect(totalOf(await count(control, ROOT_TERM, { filter_by_locators: [] }))).toBe(0);
	});

	test('the parse door refuses a non-boolean before any handler', () => {
		const sqo = { filter_by_locators: [ROOT_TERM], children_recursive: 'yes' };
		expect(rqoSchema.safeParse(rqoOf('count', ROOT_TERM, sqo, INDEX_COMPONENT)).success).toBe(
			false,
		);
	});

	test('false and null are the list form', async () => {
		for (const children_recursive of [false, null]) {
			const sqo = { filter_by_locators: [ROOT_TERM], children_recursive };
			expect(rowsOf(await grid(superuser, ROOT_TERM, sqo))).toEqual([0]);
			expect(totalOf(await count(superuser, ROOT_TERM, sqo))).toBe(1);
		}
	});

	test('a related count that does not ask for the rows still counts records, by any relation', async () => {
		const sqo = { filter_by_locators: [ROOT_TERM] };
		const plain = await recordCount(superuser, ROOT_TERM, sqo);
		expect(totalOf(plain)).toBe(1 + LIMBS + 2); // the row, and the parent links of its children
		const unasked = await recordCount(superuser, ROOT_TERM, { ...sqo, breakdown: false });
		expect(unasked.data).toEqual(plain.data);
	});

	test('a grid’s total without the term’s component is refused', async () => {
		const listed = { filter_by_locators: [ROOT_TERM], breakdown: true };
		for (const sqo of [branchOf(ROOT_TERM), listed]) {
			const rqo = rqoOf('count', ROOT_TERM, sqo, INDEX_COMPONENT);
			(rqo as { source: { tipo?: string } }).source.tipo = undefined;
			const refused = await ask(superuser, rqo);
			expect([refused.status, refused.code]).toEqual([400, 'request.invalid_source']);
		}
	});
});

describe('(f) cost', () => {
	test('the statements of a scoped total do not grow with the branch', async () => {
		const statements = async (root: Address) => {
			await count(control, root, branchOf(root)); // warm every cache but the branch's
			clearSectionDataCaches();
			await resolvePrincipal(TG_CONTROL_USER_ID);
			const tapped = await runWithQueryTap('branch total', () =>
				count(control, root, branchOf(root)),
			);
			expect(tapped.result.status).toBe(200);
			return tapped.report.count;
		};
		const small = await statements(FIRST_LIMB_TERM);
		const large = await statements(ROOT_TERM);
		expect(small).toBeGreaterThan(0);
		// the whole branch is 40 times the limb and crosses into one more section
		expect(large - small).toBeLessThan(10);
	});

	test('a country-sized branch: each pointer is looked up, not compared with every term', async () => {
		// 520 pointers × 72,000 terms: about 36 s when the entry filter was a join, one lookup each now
		const question = (terms: Address[]) => terms.map((at) => ({ ...at, type: 'dd96' }));
		const absent = Array.from({ length: 70_000 }, (_, n) => ({
			section_tipo: TG_SECTION,
			section_id: 20_000_000 + n,
		}));
		const branch = await termBranch(ROOT_TERM);
		const page = { limit: 200, offset: 0, order: 'section_id' as const };
		const started = performance.now();
		const hits = await findInverseReferenceLocators(question([...branch, ...absent]), page);
		expect(performance.now() - started).toBeLessThan(8_000);
		expect(hits).toHaveLength(200);
		expect(hits).toEqual(await findInverseReferenceLocators(question(branch), page));
	});

	test('the branch is charged at both doors, cached or not', async () => {
		class RecordingBudget extends RequestBudget {
			readonly charges: [string, number][] = [];
			override charge(units: number, site: string): void {
				this.charges.push([site, units]);
				super.charge(units, site);
			}
		}
		for (const door of [grid, count]) {
			await door(superuser, ROOT_TERM, branchOf(ROOT_TERM)); // the walk is cached now
			const budget = new RecordingBudget();
			await runWithRequestBudget(budget, () => door(superuser, ROOT_TERM, branchOf(ROOT_TERM)));
			const units = Math.ceil((BRANCH_SIZE - 1) / 64);
			expect(budget.charges.filter(([site]) => site === 'term_branch.terms')).toEqual([
				['term_branch.terms', units],
			]);
			const refused = await runWithRequestBudget(new RequestBudget(units - 1), () =>
				door(superuser, ROOT_TERM, branchOf(ROOT_TERM)),
			);
			expect([refused.status, refused.code]).toEqual([400, 'request.budget_exceeded']);
		}
	});
});

describe('(g) turning the pages reaches every row once', () => {
	const PAGE = 20;
	const WALK: Address = walkTerm(WALK_ROOT);
	const FIRST_TERM = walkTerm(Number(WALK_TERMS[0]));

	/** paginator.js: pages = ceil(total / limit); a next page while offset + limit < total. */
	async function turnPages(principal: Principal, source: Address, sqo: object) {
		const total = totalOf(await count(principal, source, sqo));
		const rows: number[] = [];
		const notices = new Set<string>();
		let withheld = 0;
		let pages = 0;
		let offset = 0;
		do {
			const page = await grid(principal, source, { ...sqo, limit: PAGE, offset });
			expect(page.status).toBe(200);
			rows.push(...rowsOf(page));
			withheld += page.withheld ?? 0;
			for (const notice of page.notices) notices.add(notice);
			pages++;
			offset += PAGE;
		} while (offset < total);
		expect(pages).toBe(Math.max(1, Math.ceil(total / PAGE)));
		return { total, rows: ascending(rows), withheld, notices: [...notices] };
	}
	const times = (rows: number[], n: number) => rows.flatMap((row) => Array(n).fill(row));
	const hiddenRows = [...between(WALK_GROUP_HIDDEN), ...between(WALK_ROW_HIDDEN)];

	test('the branch: several pointers per record', async () => {
		expect(await turnPages(superuser, WALK, branchOf(WALK))).toEqual({
			total: WALK_POINTERS,
			rows: [
				...hiddenRows,
				...times(between(WALK_READABLE), 3),
				WALK_TO_HIDDEN,
				WALK_TO_BOTH,
				WALK_TO_BOTH,
			],
			withheld: 0,
			notices: [],
		});
		// the badge counts the RECORDS those pointers belong to
		expect((await badge(WALK)).total).toBe(50 + 30 + 2);
	});

	test('the list form: the direct badge, and several listed terms', async () => {
		const direct = await turnPages(superuser, FIRST_TERM, { filter_by_locators: [FIRST_TERM] });
		expect(direct.total).toBe(50 + 30 + 1);
		expect(direct.rows).toEqual([...hiddenRows, ...between(WALK_READABLE), WALK_TO_BOTH]);
		const listed = { filter_by_locators: WALK_TERMS.map(walkTerm) };
		const several = await turnPages(superuser, FIRST_TERM, listed);
		expect(several.total).toBe(50 + 90 + 1);
		expect(several.rows).toEqual([
			...hiddenRows,
			...times(between(WALK_READABLE), 3),
			WALK_TO_BOTH,
		]);
	});

	test('unreadable rows first: whole pages of them are said, and every readable row is reached', async () => {
		const first = await grid(control, WALK, { ...branchOf(WALK), limit: PAGE });
		expect([rowsOf(first).length, first.withheld, first.notices]).toEqual([
			0,
			PAGE,
			['perm.out_of_scope'],
		]);
		expect(await turnPages(control, WALK, branchOf(WALK))).toEqual({
			total: WALK_POINTERS,
			rows: [...times(between(WALK_READABLE), 3), WALK_TO_BOTH],
			withheld: 50 + 2,
			notices: ['perm.out_of_scope'],
		});
		const direct = await turnPages(control, FIRST_TERM, { filter_by_locators: [FIRST_TERM] });
		expect([direct.total, direct.rows.length, direct.withheld]).toEqual([81, 31, 50]);
	});

	test('a record pointing only at a hidden term: a withheld row that names nothing of it', async () => {
		const last = { ...branchOf(WALK), limit: 3, offset: WALK_POINTERS - 3 };
		expect(rowsOf(await grid(superuser, WALK, last))).toEqual([
			WALK_TO_HIDDEN,
			WALK_TO_BOTH,
			WALK_TO_BOTH,
		]);
		const served = await grid(control, WALK, last);
		expect([rowsOf(served), served.withheld]).toEqual([[WALK_TO_BOTH], 2]);
		const total = await count(control, WALK, branchOf(WALK));
		for (const { raw } of [served, total]) {
			expect(raw).not.toContain(String(WALK_HIDDEN));
			expect(raw).not.toContain(WALK_HIDDEN_NAME);
			expect(raw).not.toContain(fragment(WALK_TO_HIDDEN));
			expect(raw).not.toContain(String(FIRST_INDEXING + WALK_TO_HIDDEN));
		}
	});

	test('the past probe owes no notice for a tail of hidden terms only', async () => {
		const page = (principal: Principal, offset: number) =>
			clampedPast(principal, { limit: 1, offset });
		// past the last-but-two row lie one readable pointer and one at the hidden term
		const ends = between([WALK_POINTERS - 3, WALK_POINTERS - 2]);
		const owed = async (principal: Principal) =>
			Promise.all(ends.map((offset) => page(principal, offset)));
		expect(await owed(superuser)).toEqual([true, true]);
		// the two pointers of WALK_TO_BOTH tie on the record: the term's own order decides, and
		// the hidden term's address is the greater, so it is the last row
		expect(await owed(control)).toEqual([true, false]);
	});

	async function clampedPast(principal: Principal, page: { limit: number; offset: number }) {
		const args = {
			sectionTipo: TG_SECTION,
			sectionId: WALK_ROOT,
			tipo: TG_TERM_COMPONENT,
			sqo: { section_tipo: ['all'], filter_by_locators: await termBranch(WALK) },
		};
		return indexationRowsPast(args, { ...page, bounded: 'defaulted' }, principal);
	}

	test('a section filter, then its pages', async () => {
		const elsewhere = FIRST_ID + 700;
		const own = 5;
		await insertAll(
			Array.from({ length: own }, (_, i) =>
				term(
					elsewhere + i,
					{
						...inProject(TOP_FILTER),
						[TEXT_INDEX]: [{ id: 1, type: 'dd96', ...FIRST_TERM, from_component_tipo: TEXT_INDEX }],
					},
					TG_TOP_SECTION,
				),
			),
		);
		clearSectionDataCaches();
		try {
			expect(totalOf(await count(superuser, WALK, branchOf(WALK)))).toBe(WALK_POINTERS + own);
			const kept = { ...branchOf(WALK), section_tipo: [TG_SECTION] };
			const walked = await turnPages(superuser, WALK, kept);
			expect([walked.total, walked.rows.length]).toEqual([WALK_POINTERS, WALK_POINTERS]);
			const listed = { filter_by_locators: [FIRST_TERM], section_tipo: [TG_SECTION] };
			const direct = await turnPages(superuser, FIRST_TERM, listed);
			expect([direct.total, direct.rows.length]).toEqual([81, 81]);
		} finally {
			await sql.unsafe('DELETE FROM matrix_test WHERE section_id BETWEEN $1 AND $2', [
				elsewhere,
				elsewhere + own - 1,
			]);
			clearSectionDataCaches();
		}
	});
});
