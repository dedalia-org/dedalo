/**
 * dd_ts_api.get_children_data — the tree's paged children door (PHP :211).
 *
 * WHY THIS FILE EXISTS. `getChildrenData` was the single worst risk-complexity
 * item left in src/core/: cyclomatic 20 at 0% line coverage (`ts_api.ts:105`),
 * with its delegate (`ts_object.ts:941`, comp 12) also untouched. Its FILE read
 * 72.6% covered, which is exactly the blind spot line coverage creates — the
 * branchiest function in a well-covered file can be the one nobody drives.
 *
 * The two functions split the work: the API layer parses the request, gates on
 * permissions and picks the MODE; the ts_object layer resolves and pages. Both
 * are driven here, through the API door, because that is the only way a client
 * reaches them.
 *
 * WHAT IS PINNED
 *   API   1. no `source` → the invalid-request envelope, before anything else.
 *         2. section_tipo present + permission level < 1 → refusal naming the tipo.
 *         3. section_tipo ABSENT → the ACL is never consulted (see the note on
 *            that test: this is a real property of the door, pinned as-is).
 *         4. mode A (no children list + section_id + children_tipo) → delegates,
 *            and returns the delegate's envelope VERBATIM.
 *         5. mode B (children list supplied) → parseChildData, own envelope.
 *         6. the defaults: area_model 'area_thesaurus', limit 300, offset 0.
 *   DELEGATE
 *         7. children_tipo whose model is not component_relation_children →
 *            'Wrong model', with the CALCULATED model in the message.
 *         8. pagination absent → {limit: defaultLimit, offset: 0}; a pagination
 *            naming no limit is paged by the default and ECHOES it (RCY-224).
 *         9. total absent → counted; usePagination = limit > 0 (since audit
 *            P2-31 / CLI-30: a client total never switches paging off, and the
 *            door clamps limit 0 / >ceiling to CLIENT_MAX_LIMIT —
 *            engineering/wire_contract/WC-2026-09-04-client-limit-bound.md).
 *        10. the caller's pagination object is never mutated.
 *
 * KNOWN DEAD, deliberately not tested (stated rather than covered, per the
 * project's "invariants are tripwired or deleted" rule — these are reported,
 * not fixed, in this change): both functions end with
 *   `errors.length === 0 ? 'OK…' : 'Warning! …done with errors'`
 * and in BOTH the only pushes to `errors` are followed by an immediate
 * `return`. No path reaches the ternary with a non-empty `errors`, so the
 * 'Warning!' arm is unreachable in both. A test asserting it would have to
 * fabricate the state.
 *
 * FIXTURE TRAP (same one that cost an hour in children_of_type_order_native):
 * a child's parent link MUST carry `type: 'dd47'` and
 * `from_component_tipo: 'test71'`. The canonical test3 playground rows use
 * dd151 links; copy those and every children read returns zero.
 *
 * SCRATCH SURFACE (this file's namespace ONLY — other suites write the same
 * database concurrently, so no table-global count is taken anywhere here):
 *   matrix_test          section_tipo 'test3', section_id 929000-929999
 *   matrix_time_machine  same tipo, same id range
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { CLIENT_MAX_LIMIT } from '../../src/core/concepts/sqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { getChildrenData } from '../../src/core/ts_object/ts_api.ts';
import {
	ACL_NON_ADMIN_USER_ID,
	ACL_PROJECT_ID,
	clearAclIdentityCaches,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
/** A real user id with no project grants — getPermissions resolves it to 0. */
const NO_ACCESS: Principal = { userId: 999999, isGlobalAdmin: false, isDeveloper: false };

const TIPO = 'test3';
const PARENT_TIPO = 'test71';
const TERM_TIPO = 'test52'; // component_input_text — the WRONG-model witness
const CHILDREN_TIPO = 'test201'; // component_relation_children

const ID_MIN = 929000;
const ID_MAX = 929999;
const PARENT = 929000;
const CHILD_A = 929001;
const CHILD_B = 929002;
const CHILD_C = 929003;
const CHILDLESS = 929010;

async function seedNode(sectionId: number, parentId: number | null, term: string): Promise<void> {
	const relation =
		parentId === null
			? {}
			: {
					[PARENT_TIPO]: [
						{
							id: 1,
							type: 'dd47',
							section_id: String(parentId),
							section_tipo: TIPO,
							from_component_tipo: PARENT_TIPO,
						},
					],
				};
	await sql.unsafe(
		`INSERT INTO matrix_test (section_id, section_tipo, relation, "string")
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)`,
		[
			sectionId,
			TIPO,
			JSON.stringify(relation),
			JSON.stringify({ [TERM_TIPO]: [{ id: 1, lang: 'lg-eng', value: term }] }),
		] as (string | number)[],
	);
}

async function sweepScratch(): Promise<void> {
	for (const table of ['matrix_test', 'matrix_time_machine']) {
		await sql.unsafe(
			`DELETE FROM ${table} WHERE section_tipo = $1 AND section_id BETWEEN $2 AND $3`,
			[TIPO, ID_MIN, ID_MAX] as (string | number)[],
		);
	}
}

beforeAll(async () => {
	await sweepScratch(); // a crashed previous run must not change what these read
	await seedNode(PARENT, null, 'zz children-data parent');
	await seedNode(CHILD_A, PARENT, 'zz child a');
	await seedNode(CHILD_B, PARENT, 'zz child b');
	await seedNode(CHILD_C, PARENT, 'zz child c');
	await seedNode(CHILDLESS, null, 'zz childless');
});

afterAll(sweepScratch);

/** The payload both modes share (envelope v2: it rides in `data`). */
type ChildrenResult = {
	ar_children_data: unknown[];
	pagination: Record<string, unknown> | null;
};

const resultOf = (response: { data: unknown }): ChildrenResult => response.data as ChildrenResult;

/**
 * A refusal is a THROW now (ERRORS_SPEC §4), so it is asserted by CODE — the
 * one machine-readable identity — instead of by the old `{result:false,msg}`
 * prose. `coordinates` are log-only and deliberately unasserted.
 */
async function refusal(run: Promise<unknown>): Promise<DedaloError> {
	try {
		await run;
	} catch (error) {
		expect(error).toBeInstanceOf(DedaloError);
		return error as DedaloError;
	}
	throw new Error('expected a refusal, but the call resolved');
}

describe('get_children_data — the request envelope', () => {
	test('a request with NO source is refused before anything else runs', async () => {
		const error = await refusal(getChildrenData({ dd_api: 'dd_ts_api' } as never, SUPERUSER));
		expect(error.code).toBe('request.invalid_source');
		expect(error.spec.status).toBe(400);
	});

	test('a section the principal cannot read is refused as perm.denied', async () => {
		const error = await refusal(
			getChildrenData(
				{
					dd_api: 'dd_ts_api',
					action: 'get_children_data',
					source: { section_tipo: TIPO, section_id: PARENT, children_tipo: CHILDREN_TIPO },
				} as never,
				NO_ACCESS,
			),
		);
		expect(error.code).toBe('perm.denied');
		expect(error.spec.status).toBe(403);
		// The refused section is a COORDINATE (log-only): naming it on the wire
		// would tell a caller a section exists that they may not see.
		expect(error.coordinates?.section_tipo).toBe(TIPO);
	});

	test('a source with NO section_tipo never consults the ACL', async () => {
		// PINNED AS-IS, not endorsed. The permission gate is inside
		// `if (sectionTipo !== null && sectionTipo !== '')`, so a request that omits
		// section_tipo skips it entirely and lands in mode B. That is safe ONLY
		// because parseChildData re-checks each child against the principal; this
		// test exists so that if the gate is ever made unconditional, or the
		// per-child check is dropped, someone has to come here and decide which.
		const response = await getChildrenData(
			{ dd_api: 'dd_ts_api', action: 'get_children_data', source: {} } as never,
			NO_ACCESS,
		);
		expect(resultOf(response).ar_children_data).toEqual([]);
		expect(resultOf(response).pagination).toBeNull();
	});
});

describe('get_children_data — mode A (resolve the children ourselves)', () => {
	test('resolves every child and reports the authoritative total', async () => {
		const response = await getChildrenData(
			{
				dd_api: 'dd_ts_api',
				action: 'get_children_data',
				source: { section_tipo: TIPO, section_id: PARENT, children_tipo: CHILDREN_TIPO },
			} as never,
			SUPERUSER,
		);
		expect(resultOf(response).ar_children_data).toHaveLength(3);
		// The defaults, pinned: limit 300 / offset 0 come from the API layer, total
		// is counted by the delegate.
		expect(resultOf(response).pagination).toEqual({ limit: 300, offset: 0, total: 3 });
	});

	test('a childless parent is an authoritative empty page, not a failure', async () => {
		const response = await getChildrenData(
			{
				dd_api: 'dd_ts_api',
				action: 'get_children_data',
				source: { section_tipo: TIPO, section_id: CHILDLESS, children_tipo: CHILDREN_TIPO },
			} as never,
			SUPERUSER,
		);
		expect(resultOf(response).ar_children_data).toEqual([]);
		expect(resultOf(response).pagination).toEqual({ limit: 300, offset: 0, total: 0 });
	});

	test('a limit BELOW the total pages the read; the total still reports every child', async () => {
		const response = await getChildrenData(
			{
				dd_api: 'dd_ts_api',
				action: 'get_children_data',
				source: { section_tipo: TIPO, section_id: PARENT, children_tipo: CHILDREN_TIPO },
				options: { pagination: { limit: 2, offset: 0 } },
			} as never,
			SUPERUSER,
		);
		expect(resultOf(response).ar_children_data).toHaveLength(2);
		expect(resultOf(response).pagination).toEqual({ limit: 2, offset: 0, total: 3 });
	});

	test('offset walks the pages', async () => {
		const response = await getChildrenData(
			{
				dd_api: 'dd_ts_api',
				action: 'get_children_data',
				source: { section_tipo: TIPO, section_id: PARENT, children_tipo: CHILDREN_TIPO },
				options: { pagination: { limit: 2, offset: 2 } },
			} as never,
			SUPERUSER,
		);
		expect(resultOf(response).ar_children_data).toHaveLength(1); // the 3rd child
	});

	// RCY-224 review: a search-cut level's Show more (and its reload) names NO
	// page size — the door pages by its own default; the echo must SAY that page
	// size, or the client reads none and loses its pager after the first page.
	test('a pagination with NO limit is paged by the default AND echoes it', async () => {
		const response = await getChildrenData(
			{
				dd_api: 'dd_ts_api',
				action: 'get_children_data',
				source: { section_tipo: TIPO, section_id: PARENT, children_tipo: CHILDREN_TIPO },
				options: { pagination: { total: 3, offset: 1 } },
			} as never,
			SUPERUSER,
		);
		expect(resultOf(response).ar_children_data).toHaveLength(2); // from the 2nd child
		expect(resultOf(response).pagination).toEqual({ limit: 300, offset: 1, total: 3 });
	});

	test('a limit EQUAL to the total returns every child', async () => {
		// The paged read at limit=3 over three children returns all three; the
		// total is counted server-side. (Under the old `total > limit` rule this
		// was the unpaged branch; the result is the same either way.)
		const response = await getChildrenData(
			{
				dd_api: 'dd_ts_api',
				action: 'get_children_data',
				source: { section_tipo: TIPO, section_id: PARENT, children_tipo: CHILDREN_TIPO },
				options: { pagination: { limit: 3, offset: 0 } },
			} as never,
			SUPERUSER,
		);
		expect(resultOf(response).ar_children_data).toHaveLength(3);
		expect(resultOf(response).pagination).toEqual({ limit: 3, offset: 0, total: 3 });
	});

	test('a supplied total EQUAL to the limit still PAGES — never more rows than the limit', async () => {
		// The PHP twin paged only when `total > limit`, and `total` here is the
		// client's own cached count: total=2 with limit=2 over a parent that
		// really has 3 children made usePagination FALSE and THREE children came
		// back through a request that asked for two — a client that under-reported
		// its total defeated its own limit. Since P2-31 / CLI-30 the read pages
		// whenever the limit is positive (ts_object.getChildrenData) — the wire
		// divergence is recorded in WC-2026-09-04-client-limit-bound.md.
		const response = await getChildrenData(
			{
				dd_api: 'dd_ts_api',
				action: 'get_children_data',
				source: { section_tipo: TIPO, section_id: PARENT, children_tipo: CHILDREN_TIPO },
				options: { pagination: { limit: 2, offset: 0, total: 2 } },
			} as never,
			SUPERUSER,
		);
		expect(resultOf(response).ar_children_data).toHaveLength(2);
	});

	test('limit 0 from the client is NOT an unpaged read — it is the client ceiling (DEC-07)', async () => {
		// The two post-duplicate refresh paths sent `{limit: 0, offset: 0}` and the
		// door took it verbatim: usePagination false, the whole branch built. Now
		// the door clamps through the same clampClientLimit as an SQO limit: 0 →
		// CLIENT_MAX_LIMIT, echoed in the pagination so the client sees the bound
		// it got, and the read is the paged one at that bound. Three children fit
		// under any ceiling; what is asserted is the ECHOED limit — the only
		// observable that distinguishes "clamped and paged" from "taken verbatim".
		const response = await getChildrenData(
			{
				dd_api: 'dd_ts_api',
				action: 'get_children_data',
				source: { section_tipo: TIPO, section_id: PARENT, children_tipo: CHILDREN_TIPO },
				options: { pagination: { limit: 0, offset: 0 } },
			} as never,
			SUPERUSER,
		);
		expect(resultOf(response).pagination).toEqual({
			limit: CLIENT_MAX_LIMIT,
			offset: 0,
			total: 3,
		});
		expect(resultOf(response).ar_children_data).toHaveLength(3);
		// …and so is anything ABOVE the ceiling, or a negative offset.
		const above = await getChildrenData(
			{
				dd_api: 'dd_ts_api',
				action: 'get_children_data',
				source: { section_tipo: TIPO, section_id: PARENT, children_tipo: CHILDREN_TIPO },
				options: { pagination: { limit: CLIENT_MAX_LIMIT + 1, offset: -4 } },
			} as never,
			SUPERUSER,
		);
		expect(resultOf(above).pagination).toEqual({ limit: CLIENT_MAX_LIMIT, offset: 0, total: 3 });
	});

	test('a supplied total is TRUSTED — it is not recounted', async () => {
		// `if (currentPagination.total === undefined)` is the only counting gate, so
		// a client-sent total short-circuits the count AND drives usePagination.
		const response = await getChildrenData(
			{
				dd_api: 'dd_ts_api',
				action: 'get_children_data',
				source: { section_tipo: TIPO, section_id: PARENT, children_tipo: CHILDREN_TIPO },
				options: { pagination: { limit: 2, offset: 0, total: 99 } },
			} as never,
			SUPERUSER,
		);
		expect(resultOf(response).pagination?.total).toBe(99);
		expect(resultOf(response).ar_children_data).toHaveLength(2);
	});

	test('the caller pagination object is CLONED, never mutated', async () => {
		// The delegate spreads it (`{ ...pagination }`) and then stamps `total`.
		// Without the spread the caller's own object grows a `total` key it never
		// asked for — the "never mutate the caller's object" law.
		const callerPagination: Record<string, unknown> = { limit: 2, offset: 0 };
		await getChildrenData(
			{
				dd_api: 'dd_ts_api',
				action: 'get_children_data',
				source: { section_tipo: TIPO, section_id: PARENT, children_tipo: CHILDREN_TIPO },
				options: { pagination: callerPagination },
			} as never,
			SUPERUSER,
		);
		expect(callerPagination).toEqual({ limit: 2, offset: 0 });
	});

	test('a children_tipo of the wrong model is refused, and the model found is logged', async () => {
		const error = await refusal(
			getChildrenData(
				{
					dd_api: 'dd_ts_api',
					action: 'get_children_data',
					source: { section_tipo: TIPO, section_id: PARENT, children_tipo: TERM_TIPO },
				} as never,
				SUPERUSER,
			),
		);
		expect(error.code).toBe('request.invalid_model');
		expect(error.spec.status).toBe(400);
		// The CALCULATED model rides as a COORDINATE — that is what makes the
		// refusal diagnosable from a log line alone.
		expect(error.coordinates?.calculated_model).toBe('component_input_text');
		expect(error.coordinates?.children_tipo).toBe(TERM_TIPO);
	});
});

describe('get_children_data — mode B (children supplied by the caller)', () => {
	test('a supplied children list is parsed instead of resolved', async () => {
		const response = await getChildrenData(
			{
				dd_api: 'dd_ts_api',
				action: 'get_children_data',
				source: {
					section_tipo: TIPO,
					section_id: PARENT,
					children: [
						{ section_tipo: TIPO, section_id: CHILD_A },
						{ section_tipo: TIPO, section_id: CHILD_B },
					],
				},
			} as never,
			SUPERUSER,
		);
		expect(resultOf(response).ar_children_data).toHaveLength(2);
	});

	test('mode B wins even when section_id and children_tipo are also present', async () => {
		// The mode switch is `(children === null || children.length === 0) && …`, so
		// a NON-EMPTY children list takes mode B whatever else the source carries.
		// The parent has 3 children; supplying 1 must yield 1, not 3.
		const response = await getChildrenData(
			{
				dd_api: 'dd_ts_api',
				action: 'get_children_data',
				source: {
					section_tipo: TIPO,
					section_id: PARENT,
					children_tipo: CHILDREN_TIPO,
					children: [{ section_tipo: TIPO, section_id: CHILD_C }],
				},
			} as never,
			SUPERUSER,
		);
		expect(resultOf(response).ar_children_data).toHaveLength(1);
	});

	test('an EMPTY children list falls through to mode A, not to an empty answer', async () => {
		// `children.length === 0` is part of the mode-A condition precisely so an
		// empty array means "resolve them for me", not "there are none".
		const response = await getChildrenData(
			{
				dd_api: 'dd_ts_api',
				action: 'get_children_data',
				source: {
					section_tipo: TIPO,
					section_id: PARENT,
					children_tipo: CHILDREN_TIPO,
					children: [],
				},
			} as never,
			SUPERUSER,
		);
		expect(resultOf(response).ar_children_data).toHaveLength(3);
	});

	test('mode B echoes the pagination it was given, untouched', async () => {
		const response = await getChildrenData(
			{
				dd_api: 'dd_ts_api',
				action: 'get_children_data',
				source: {
					section_tipo: TIPO,
					section_id: PARENT,
					children: [{ section_tipo: TIPO, section_id: CHILD_A }],
				},
				options: { pagination: { limit: 10, offset: 0, total: 1 } },
			} as never,
			SUPERUSER,
		);
		expect(resultOf(response).pagination).toEqual({ limit: 10, offset: 0, total: 1 });
	});
});

/**
 * RCZ-125 — THE NAMED-NODE RULE on the read door: mode A judged only the parent's
 * SECTION, so a reader granted test3 but scoped to one project got the stored child
 * total of a parent OUTSIDE its projects (a sweep of ids counted every hidden
 * record's children). The parent itself is now record-scoped: one the caller may not
 * see answers exactly like one that does not exist. The reader is the ACL fixture's
 * non-admin (test3 read 1, project 930021).
 */
describe('get_children_data — an out-of-project parent answers as a missing one (RCZ-125)', () => {
	const IN_PROJECT_PARENT = 929020;
	const MISSING = 929999;
	const filter = [
		{
			id: 1,
			type: 'dd675',
			section_id: String(ACL_PROJECT_ID),
			section_tipo: 'dd153',
			from_component_tipo: 'test101',
		},
	];
	let reader: Principal;
	const read = (sectionId: number, principal: Principal) =>
		getChildrenData(
			{
				dd_api: 'dd_ts_api',
				action: 'get_children_data',
				source: { section_tipo: TIPO, section_id: sectionId, children_tipo: CHILDREN_TIPO },
			} as never,
			principal,
		).then(resultOf);

	beforeAll(async () => {
		await installAclIdentityFixture();
		clearAclIdentityCaches();
		reader = await resolvePrincipal(ACL_NON_ADMIN_USER_ID);
		// the control: a parent and two children IN the reader's project
		await seedNode(IN_PROJECT_PARENT, null, 'zz in-project parent');
		await seedNode(929021, IN_PROJECT_PARENT, 'zz in-project child a');
		await seedNode(929022, IN_PROJECT_PARENT, 'zz in-project child b');
		await sql.unsafe(
			`UPDATE matrix_test SET relation = COALESCE(relation, '{}'::jsonb) || jsonb_build_object('test101', $3::text::jsonb)
			  WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
			[TIPO, [IN_PROJECT_PARENT, 929021, 929022], JSON.stringify(filter)] as never,
		);
	});
	afterAll(async () => {
		await removeAclIdentityFixture();
		clearAclIdentityCaches();
	});

	test('the parent outside the reader’s projects: no child counted — byte-identical to a parent that does not exist', async () => {
		// FLOOR: the hidden parent really has children (the superuser counts them)
		expect((await read(PARENT, SUPERUSER)).pagination?.total).toBe(3);
		const hidden = await read(PARENT, reader);
		expect(hidden).toEqual({
			ar_children_data: [],
			pagination: { limit: 300, offset: 0, total: 0 },
		});
		expect(hidden).toEqual(await read(MISSING, reader));
	});

	test('CONTROL: a parent IN the reader’s project serves its children and their total', async () => {
		const page = await read(IN_PROJECT_PARENT, reader);
		expect(page.pagination?.total).toBe(2);
		expect(page.ar_children_data).toHaveLength(2);
	});
});
