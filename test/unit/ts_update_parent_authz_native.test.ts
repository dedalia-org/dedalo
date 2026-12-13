/**
 * update_parent_data AUTHORIZES THE MOVE IT MAKES — RCD-21 (TS-native gate).
 *
 * The defect: `updateParentData` gated level 2 on the moved term's section and
 * nothing else. The NEW parent (`new_parent_section_tipo/_id`) was client input
 * taken verbatim — no grant on its section, no existence check (a never-existed
 * address is exempt from the T1-19 target check by design) — and the moved
 * RECORD was never asked for the caller's record scope. So a project-scoped
 * editor could move a term outside their projects, graft a term under a
 * thesaurus they only read, or under an address that holds no record (the term
 * vanishes from every tree).
 *
 * THE SITUATION (`zzmov`, built, torn down): one REAL thesaurus section
 * `zzmov1` (term/parent/children/order/section_map + component_filter `zzmov7`)
 * and two VIRTUALS of it — `zzmov10` (the editor's thesaurus) and `zzmov20`
 * (a foreign one the editor only reads).
 *
 * PERSONAS (band 947600-947699, ordinary dd128/dd234 rows):
 *   EDITOR  zzmov10 = 2, zzmov20 = 1, projects IN
 *   BOTH    zzmov10 = 2, zzmov20 = 2, projects IN — the control
 *
 * LEGS
 *   A  EDITOR moves an in-scope term under a zzmov20 parent → perm.denied on
 *      zzmov20 (level 2), nothing moved, no TM row.          (red before: served)
 *   B  EDITOR / superuser move a term under a never-existed address (zzmov10/
 *      999999, dd128/999999) → resource.not_found, nothing moved.
 *                                                           (red before: served)
 *   C  EDITOR moves a term whose RECORD is in project OUT → perm.out_of_scope,
 *      nothing moved.                                       (red before: served)
 *   D  EDITOR moves an in-scope term under an in-section parent → served (the
 *      refusals above are the rules, not a broken door).
 *   E  BOTH, same request as A → served.
 *   F  the new parent is DELETED by a concurrent transaction while the move
 *      waits (raw delete, no Time Machine history — the T1-19 check would
 *      accept the absent target) → resource.not_found: the existence check is
 *      a LOCKED read inside the tree transaction, not a pre-check.
 *                                                           (red before: served)
 *
 * REVIEW LEGS (RCD-21 review)
 *   G  the move renumbers the OLD parent's remaining children, each a write on
 *      that sibling's record: EDITOR moving CHILD_IN (order 1) past CHILD_OUT
 *      (order 2, project OUT) → perm.out_of_scope naming CHILD_OUT, nothing
 *      moved, CHILD_OUT's order untouched; a FOREIGN sibling (editor reads
 *      zzmov20 only) → perm.denied on zzmov20. Control: superuser renumbers.
 *                                                (red before: served, CHILD_OUT 2→1)
 *   H  an EXISTING record no tree renders the term under (a user, a project)
 *      → relation.insert_refused off_target, nothing moved; the cross-virtual
 *      parent of E (same table, same parent machinery) stays served.
 *                                                           (red before: served)
 *   I  add_child under a never-existed node → resource.not_found, no record
 *      born; under a live node → served and linked.        (red before: served)
 *   J  RCX-311: a NAMED node (add_child's parent, the new parent, save_order's
 *      parent) is judged for the caller's record scope BEFORE any existence /
 *      ancestry / children probe: for EDITOR a missing node, a hidden one
 *      (project OUT) and a hidden DESCENDANT (a cycle) all answer
 *      perm.out_of_scope, nothing written. Control: the superuser still gets
 *      resource.not_found / tree.cycle.
 *                         (red before: not_found / tree.cycle / served / conflict)
 *
 * Default link order (beforeEach): CHILD_OUT (1), CHILD_IN (2) — moving
 * CHILD_IN renumbers nobody, so A–F judge only the move itself.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { addParent } from '../../src/core/relations/parent.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { addChild, saveOrder, updateParentData } from '../../src/core/ts_object/ts_api.ts';

const TLD = 'zzmov';
const REAL = 'zzmov1';
const TERM = 'zzmov2';
const PARENT = 'zzmov3';
const CHILDREN = 'zzmov4';
const ORDER = 'zzmov5';
const MAP = 'zzmov6';
const FILTER = 'zzmov7';
const BUTTON_NEW = 'zzmov8';
const OWN = 'zzmov10';
const FOREIGN = 'zzmov20';

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

const EDITOR_USER = 947601;
const BOTH_USER = 947602;
const EDITOR_PROFILE = 947611;
const BOTH_PROFILE = 947612;
const PROJECT_IN = 947621;
const PROJECT_OUT = 947622;
const IDENTITY_FLOOR = 947600;
const IDENTITY_CEIL = 947699;

/** Records (explicit ids inside the scratch sections — swept with the TLD). */
const P_OLD = 1; // zzmov10, IN
const P_NEW = 2; // zzmov10, IN
const CHILD_IN = 3; // zzmov10, IN
const CHILD_OUT = 4; // zzmov10, OUT
const P_FOREIGN = 5; // zzmov20, IN
const P_GONE = 6; // zzmov10 — inserted and deleted by leg F
const F_SIBLING = 7; // zzmov20, IN — linked under P_OLD by leg G only
const NEVER = 999999;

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

function inProject(project: number) {
	return {
		relation: {
			[FILTER]: [
				{
					id: 1,
					type: 'dd151',
					section_id: project,
					section_tipo: 'dd153',
					from_component_tipo: FILTER,
				},
			],
		},
	};
}

const SITUATION = situation({
	tld: TLD,
	name: 'update_parent_data authorization (RCD-21)',
	nodes: [
		{ tipo: REAL, parent: 'test1', model: 'section', term: { 'lg-eng': 'zzmov real' } },
		{
			tipo: TERM,
			parent: REAL,
			model: 'component_input_text',
			is_translatable: true,
			order_number: 1,
		},
		{
			tipo: PARENT,
			parent: REAL,
			model: 'component_relation_parent',
			relations: [{ tipo: CHILDREN }],
			properties: selfRequestConfig(),
			order_number: 2,
		},
		{
			tipo: CHILDREN,
			parent: REAL,
			model: 'component_relation_children',
			relations: [{ tipo: PARENT }],
			properties: selfRequestConfig(),
			order_number: 3,
		},
		{ tipo: ORDER, parent: REAL, model: 'component_number', order_number: 4 },
		{
			tipo: MAP,
			parent: REAL,
			model: 'section_map',
			order_number: 5,
			properties: {
				thesaurus: { term: TERM, parent: PARENT, children: CHILDREN, order: ORDER },
			},
		},
		{ tipo: FILTER, parent: REAL, model: 'component_filter', order_number: 6 },
		{ tipo: BUTTON_NEW, parent: REAL, model: 'button_new', order_number: 7 },
		{ tipo: OWN, parent: 'test1', model: 'section', relations: [{ tipo: REAL }] },
		{ tipo: FOREIGN, parent: 'test1', model: 'section', relations: [{ tipo: REAL }] },
	] as never,
	records: [
		{ section_tipo: OWN, section_id: P_OLD, columns: inProject(PROJECT_IN) },
		{ section_tipo: OWN, section_id: P_NEW, columns: inProject(PROJECT_IN) },
		{ section_tipo: OWN, section_id: CHILD_IN, columns: inProject(PROJECT_IN) },
		{ section_tipo: OWN, section_id: CHILD_OUT, columns: inProject(PROJECT_OUT) },
		{ section_tipo: FOREIGN, section_id: P_FOREIGN, columns: inProject(PROJECT_IN) },
		{ section_tipo: FOREIGN, section_id: F_SIBLING, columns: inProject(PROJECT_IN) },
	],
});

// --- identities -------------------------------------------------------------

function grant(id: number, tipo: string, value: number) {
	return { id, tipo, section_tipo: tipo, value };
}

function locator(componentTipo: string, sectionTipo: string, sectionId: number) {
	return {
		id: 1,
		type: 'dd151',
		section_id: sectionId,
		section_tipo: sectionTipo,
		from_component_tipo: componentTipo,
	};
}

const IDENTITIES = [
	{
		user: EDITOR_USER,
		profile: EDITOR_PROFILE,
		// the button_new grant lets leg J reach add_child's named-node rule
		grants: [
			grant(1, OWN, 2),
			grant(2, FOREIGN, 1),
			{ id: 3, tipo: BUTTON_NEW, section_tipo: OWN, value: 2 },
		],
		projects: [PROJECT_IN],
	},
	{
		user: BOTH_USER,
		profile: BOTH_PROFILE,
		grants: [grant(1, OWN, 2), grant(2, FOREIGN, 2)],
		projects: [PROJECT_IN],
	},
] as { user: number; profile: number; grants: unknown[]; projects: number[] }[];

async function insertRow(
	table: string,
	sectionTipo: string,
	sectionId: number,
	columns: Record<string, unknown>,
): Promise<void> {
	const names = Object.keys(columns);
	await sql.unsafe(
		`INSERT INTO "${table}" (section_tipo, section_id, ${names.map((n) => `"${n}"`).join(', ')})
		 VALUES ($1, $2, ${names.map((_, i) => `$${i + 3}::text::jsonb`).join(', ')})`,
		[sectionTipo, sectionId, ...names.map((n) => encodeForJsonb(columns[n]))],
	);
}

async function insertIdentityRow(
	table: string,
	sectionTipo: string,
	sectionId: number,
	columns: Record<string, unknown>,
): Promise<void> {
	if (sectionId < IDENTITY_FLOOR || sectionId > IDENTITY_CEIL) {
		throw new Error(`identity id ${sectionId} outside this file's band`);
	}
	await insertRow(table, sectionTipo, sectionId, columns);
}

function clearIdentityCaches(): void {
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
}

async function purgeIdentities(): Promise<void> {
	const rows: [string, string, number][] = [
		['matrix_projects', 'dd153', PROJECT_IN],
		['matrix_projects', 'dd153', PROJECT_OUT],
	];
	for (const identity of IDENTITIES) {
		rows.push(['matrix_users', 'dd128', identity.user]);
		rows.push(['matrix_profiles', 'dd234', identity.profile]);
	}
	for (const [table, tipo, id] of rows) {
		await deleteMatrixRecord(table, tipo, id);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[tipo, id],
		);
	}
	clearIdentityCaches();
}

async function installIdentities(): Promise<void> {
	await assertTestDatabase('ts_update_parent_authz identities');
	await purgeIdentities();
	for (const project of [PROJECT_IN, PROJECT_OUT]) {
		await insertIdentityRow('matrix_projects', 'dd153', project, {
			string: { dd156: [{ id: 1, lang: 'lg-eng', value: `zzmov project ${project}` }] },
		});
	}
	for (const identity of IDENTITIES) {
		await insertIdentityRow('matrix_profiles', 'dd234', identity.profile, {
			string: { dd237: [{ id: 1, lang: 'lg-eng', value: `zzmov profile ${identity.profile}` }] },
			misc: { dd774: identity.grants },
		});
		await insertIdentityRow('matrix_users', 'dd128', identity.user, {
			string: { dd132: [{ id: 1, lang: 'lg-nolan', value: `zzmov_${identity.user}` }] },
			relation: {
				dd131: [locator('dd131', 'dd64', 1)],
				dd244: [locator('dd244', 'dd64', 2)],
				dd515: [locator('dd515', 'dd64', 2)],
				dd1725: [locator('dd1725', 'dd234', identity.profile)],
				dd170: identity.projects.map((project, index) => ({
					...locator('dd170', 'dd153', project),
					id: index + 1,
				})),
			},
		});
	}
	clearIdentityCaches();
}

// --- record helpers ---------------------------------------------------------

type ParentItem = { section_tipo: string; section_id: number | string };

async function tableOf(sectionTipo: string): Promise<string> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) throw new Error(`no matrix table for ${sectionTipo}`);
	return table;
}

/** The (section_tipo, section_id) pairs a record's parent key names. */
async function parentsOf(sectionId: number): Promise<string[]> {
	const record = await readMatrixRecord(await tableOf(OWN), OWN, sectionId);
	const relation = (record?.columns.relation ?? null) as Record<string, ParentItem[]> | null;
	return (relation?.[PARENT] ?? []).map((p) => `${p.section_tipo}/${Number(p.section_id)}`);
}

async function tmWatermark(): Promise<number> {
	const rows = (await sql.unsafe(
		'SELECT COALESCE(MAX(id), 0)::int AS id FROM matrix_time_machine',
	)) as { id: number }[];
	return Number(rows[0]?.id ?? 0);
}

async function tmRowsAbove(since: number): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM matrix_time_machine
		  WHERE section_tipo = ANY($1::text[]) AND id > $2`,
		[[OWN, FOREIGN], since],
	)) as { n: number }[];
	return Number(rows[0]?.n ?? -1);
}

async function linkUnderOld(childId: number, childSection = OWN): Promise<void> {
	const added = await withTransaction(() =>
		addParent(
			childSection,
			childId,
			PARENT,
			{ section_tipo: OWN, section_id: P_OLD, from_component_tipo: PARENT, type: 'dd47' },
			SUPERUSER.userId,
		),
	);
	if (!added) throw new Error(`fixture link ${childSection}/${childId} → P_OLD failed`);
}

/** Unlink every scratch child, then hang `order` under P_OLD in that order (1..n). */
async function linkInOrder(order: [string, number][]): Promise<void> {
	for (const [section, id] of [
		[OWN, CHILD_IN],
		[OWN, CHILD_OUT],
		[FOREIGN, F_SIBLING],
	] as [string, number][]) {
		await sql.unsafe(
			`UPDATE "${await tableOf(section)}"
			    SET relation = COALESCE(relation, '{}'::jsonb) - $3,
			        number = COALESCE(number, '{}'::jsonb) - $4
			  WHERE section_tipo = $1 AND section_id = $2`,
			[section, id, PARENT, ORDER],
		);
	}
	for (const [section, id] of order) await linkUnderOld(id, section);
}

async function resetLinks(): Promise<void> {
	await linkInOrder([
		[OWN, CHILD_OUT],
		[OWN, CHILD_IN],
	]);
}

/** The order value a child's record holds (its per-parent dataframe item). */
async function orderOf(sectionTipo: string, sectionId: number): Promise<unknown[]> {
	const record = await readMatrixRecord(await tableOf(sectionTipo), sectionTipo, sectionId);
	const number = (record?.columns.number ?? null) as Record<string, { value: unknown }[]> | null;
	return (number?.[ORDER] ?? []).map((item) => item.value);
}

async function refusal(run: Promise<unknown>): Promise<DedaloError> {
	try {
		await run;
	} catch (error) {
		expect(error).toBeInstanceOf(DedaloError);
		return error as DedaloError;
	}
	throw new Error('expected a refusal, but the call resolved');
}

function moveRequest(childId: number, newParentTipo: string, newParentId: number) {
	return {
		source: {
			section_tipo: OWN,
			section_id: childId,
			old_parent_section_tipo: OWN,
			old_parent_section_id: P_OLD,
			new_parent_section_tipo: newParentTipo,
			new_parent_section_id: newParentId,
		},
	} as never;
}

/** A refused move left the term exactly where it was, and filed no history. */
async function expectUnmoved(childId: number, since: number): Promise<void> {
	expect(await parentsOf(childId)).toEqual([`${OWN}/${P_OLD}`]);
	expect(await tmRowsAbove(since)).toBe(0);
}

/** Poll until some backend waits on a lock HELD BY `pid` — identity, not a sleep. */
async function waitUntilBlockedBy(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const rows = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM pg_stat_activity
			 WHERE wait_event_type = 'Lock' AND $1::int = ANY(pg_blocking_pids(pid))`,
			[String(pid)],
		)) as { n: number }[];
		if ((rows[0]?.n ?? 0) > 0) return true;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return false;
}

let editor: Principal;
let both: Principal;

beforeAll(async () => {
	await ensureSituation(SITUATION);
	await installIdentities();
	editor = await resolvePrincipal(EDITOR_USER);
	both = await resolvePrincipal(BOTH_USER);
});

afterAll(async () => {
	await purgeIdentities();
	await sql.unsafe('DELETE FROM dedalo_ts_record_generation WHERE section_tipo = ANY($1::text[])', [
		[OWN, FOREIGN],
	]);
	const residue = await dropSituation(SITUATION);
	if (residue !== 0) throw new Error(`zzmov teardown left ${residue} rows`);
});

beforeEach(async () => {
	await resetLinks();
});

describe('update_parent_data authorizes the move (RCD-21)', () => {
	test('precondition: the personas hold the levels and scopes the legs depend on', async () => {
		const { getPermissions } = await import('../../src/core/security/permissions.ts');
		const { isRecordInScope } = await import('../../src/core/security/record_scope.ts');
		expect(editor.isGlobalAdmin).toBe(false);
		expect(await getPermissions(editor, OWN, OWN)).toBe(2);
		expect(await getPermissions(editor, FOREIGN, FOREIGN)).toBe(1);
		expect(await getPermissions(both, FOREIGN, FOREIGN)).toBe(2);
		expect(await isRecordInScope(OWN, CHILD_IN, editor)).toBe(true);
		expect(await isRecordInScope(OWN, CHILD_OUT, editor)).toBe(false);
		expect(await parentsOf(CHILD_IN)).toEqual([`${OWN}/${P_OLD}`]);
		// default order: moving CHILD_IN renumbers nobody (A–F judge the move alone).
		expect(await orderOf(OWN, CHILD_OUT)).toEqual([1]);
		expect(await orderOf(OWN, CHILD_IN)).toEqual([2]);
	});

	test('A: a reader of the foreign thesaurus cannot graft a term into it', async () => {
		const since = await tmWatermark();
		const error = await refusal(
			updateParentData(moveRequest(CHILD_IN, FOREIGN, P_FOREIGN), editor),
		);
		expect(error.code).toBe('perm.denied');
		expect(error.coordinates).toMatchObject({ section_tipo: FOREIGN, required_level: 2 });
		await expectUnmoved(CHILD_IN, since);
	});

	test('B: a never-existed new parent is refused, for an editor and a global admin alike', async () => {
		const since = await tmWatermark();
		// RCX-311: the editor is told only that the node is not one it may see
		// (the same answer as a hidden node, leg J); the global admin, who sees
		// every record, still gets resource.not_found.
		const own = await refusal(updateParentData(moveRequest(CHILD_IN, OWN, NEVER), editor));
		expect(own.code).toBe('perm.out_of_scope');
		expect(own.coordinates).toMatchObject({ section_tipo: OWN, section_id: NEVER });
		const admin = await refusal(updateParentData(moveRequest(CHILD_IN, OWN, NEVER), SUPERUSER));
		expect(admin.code).toBe('resource.not_found');
		await expectUnmoved(CHILD_IN, since);
	});

	test('C: a section writer cannot move a term whose record is outside their projects', async () => {
		const since = await tmWatermark();
		const error = await refusal(updateParentData(moveRequest(CHILD_OUT, OWN, P_NEW), editor));
		expect(error.code).toBe('perm.out_of_scope');
		expect(error.coordinates).toMatchObject({ section_tipo: OWN, section_id: CHILD_OUT });
		await expectUnmoved(CHILD_OUT, since);
	});

	test('D: the editor is served an in-scope move inside their own thesaurus', async () => {
		const response = await updateParentData(moveRequest(CHILD_IN, OWN, P_NEW), editor);
		expect(response.data).toBe(true);
		expect(await parentsOf(CHILD_IN)).toEqual([`${OWN}/${P_NEW}`]);
	});

	test('E: a writer of both thesauri is served the move A was refused', async () => {
		const response = await updateParentData(moveRequest(CHILD_IN, FOREIGN, P_FOREIGN), both);
		expect(response.data).toBe(true);
		expect(await parentsOf(CHILD_IN)).toEqual([`${FOREIGN}/${P_FOREIGN}`]);
	});

	test('F: a new parent deleted while the move waits is refused under the lock', async () => {
		const table = await tableOf(OWN);
		await deleteMatrixRecord(table, OWN, P_GONE);
		await insertRow(table, OWN, P_GONE, inProject(PROJECT_IN));

		let release: () => void = () => {};
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		let deleted: () => void = () => {};
		const deletedSignal = new Promise<void>((resolve) => {
			deleted = resolve;
		});
		let holderPid = 0;
		// a raw delete: no Time Machine row, so the T1-19 target check would accept
		// the absent address — only the move's own locked existence check refuses.
		const holder = withTransaction(async () => {
			const pidRows = (await sql.unsafe('SELECT pg_backend_pid() AS pid')) as { pid: number }[];
			holderPid = Number(pidRows[0]?.pid ?? 0);
			await sql.unsafe(`DELETE FROM "${table}" WHERE section_tipo = $1 AND section_id = $2`, [
				OWN,
				P_GONE,
			]);
			deleted();
			await hold;
		});
		await deletedSignal;
		const since = await tmWatermark();
		const run = updateParentData(moveRequest(CHILD_IN, OWN, P_GONE), SUPERUSER).then(
			(value) => ({ value }),
			(error: unknown) => ({ error }),
		);
		const blocked = await waitUntilBlockedBy(holderPid, 20_000);
		release();
		await holder;
		const outcome = await run;
		expect(blocked, 'the move never waited on the deleting transaction (vacuous)').toBe(true);
		expect('error' in outcome).toBe(true);
		const error = (outcome as { error: unknown }).error;
		expect(error).toBeInstanceOf(DedaloError);
		expect((error as DedaloError).code).toBe('resource.not_found');
		await expectUnmoved(CHILD_IN, since);
	});

	test("G: the renumbered siblings of the old parent are the caller's writes too", async () => {
		await linkInOrder([
			[OWN, CHILD_IN],
			[OWN, CHILD_OUT],
		]);
		const since = await tmWatermark();
		const scope = await refusal(updateParentData(moveRequest(CHILD_IN, OWN, P_NEW), editor));
		expect(scope.code).toBe('perm.out_of_scope');
		expect(scope.coordinates).toMatchObject({ section_tipo: OWN, section_id: CHILD_OUT });
		await expectUnmoved(CHILD_IN, since);
		expect(await orderOf(OWN, CHILD_OUT)).toEqual([2]);

		await linkInOrder([
			[OWN, CHILD_OUT],
			[OWN, CHILD_IN],
			[FOREIGN, F_SIBLING],
		]);
		const since2 = await tmWatermark();
		const level = await refusal(updateParentData(moveRequest(CHILD_IN, OWN, P_NEW), editor));
		expect(level.code).toBe('perm.denied');
		expect(level.coordinates).toMatchObject({ section_tipo: FOREIGN, required_level: 2 });
		await expectUnmoved(CHILD_IN, since2);
		expect(await orderOf(FOREIGN, F_SIBLING)).toEqual([3]);

		// control: a caller who may write every sibling is served, and they renumber.
		await linkInOrder([
			[OWN, CHILD_IN],
			[OWN, CHILD_OUT],
		]);
		expect((await updateParentData(moveRequest(CHILD_IN, OWN, P_NEW), SUPERUSER)).data).toBe(true);
		expect(await parentsOf(CHILD_IN)).toEqual([`${OWN}/${P_NEW}`]);
		expect(await orderOf(OWN, CHILD_OUT)).toEqual([1]);
	});

	test('H: an existing record no tree renders the term under is refused', async () => {
		const since = await tmWatermark();
		for (const [tipo, id] of [
			['dd128', EDITOR_USER],
			['dd153', PROJECT_IN],
		] as [string, number][]) {
			const error = await refusal(updateParentData(moveRequest(CHILD_IN, tipo, id), SUPERUSER));
			expect(error.code).toBe('relation.insert_refused');
			expect(error.details).toMatchObject({ constraint: 'off_target', section_tipo: tipo });
		}
		await expectUnmoved(CHILD_IN, since);
	});

	test('I: add_child under a never-existed node births nothing', async () => {
		const table = await tableOf(OWN);
		const countOwn = async () =>
			Number(
				(
					(await sql.unsafe(`SELECT count(*)::int AS n FROM "${table}" WHERE section_tipo = $1`, [
						OWN,
					])) as { n: number }[]
				)[0]?.n ?? -1,
			);
		const before = await countOwn();
		const error = await refusal(
			addChild({ source: { section_tipo: OWN, section_id: NEVER } } as never, SUPERUSER),
		);
		expect(error.code).toBe('resource.not_found');
		expect(error.coordinates).toMatchObject({ section_tipo: OWN, section_id: NEVER });
		expect(await countOwn()).toBe(before);

		// control: under a live node the term is born and linked.
		const served = await addChild(
			{ source: { section_tipo: OWN, section_id: P_NEW } } as never,
			SUPERUSER,
		);
		const newId = Number(served.data);
		try {
			expect(await countOwn()).toBe(before + 1);
			expect(await parentsOf(newId)).toEqual([`${OWN}/${P_NEW}`]);
		} finally {
			await deleteMatrixRecord(table, OWN, newId);
			await sql.unsafe(
				'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
				[OWN, newId],
			);
		}
	});

	test('J: a named node is judged before it is probed — missing, hidden, ancestor answer alike (RCX-311)', async () => {
		const outOfScope = { code: 'perm.out_of_scope' };
		const codeOf = async (run: Promise<unknown>) => ({ code: String((await refusal(run)).code) });
		// CHILD_OUT (project OUT, hidden from the editor) becomes a CHILD of
		// CHILD_IN, so moving CHILD_IN under it closes a loop (an ancestor probe).
		await linkInOrder([[OWN, CHILD_IN]]);
		await withTransaction(() =>
			addParent(
				OWN,
				CHILD_OUT,
				PARENT,
				{ section_tipo: OWN, section_id: CHILD_IN, from_component_tipo: PARENT, type: 'dd47' },
				SUPERUSER.userId,
			),
		);
		const since = await tmWatermark();
		// update_parent_data: missing / hidden descendant (was: not_found / tree.cycle)
		expect(await codeOf(updateParentData(moveRequest(CHILD_IN, OWN, NEVER), editor))).toEqual(
			outOfScope,
		);
		expect(await codeOf(updateParentData(moveRequest(CHILD_IN, OWN, CHILD_OUT), editor))).toEqual(
			outOfScope,
		);
		// add_child: missing / hidden (was: not_found / served — a term born under it)
		for (const node of [NEVER, CHILD_OUT]) {
			expect(
				await codeOf(
					addChild({ source: { section_tipo: OWN, section_id: node } } as never, editor),
				),
			).toEqual(outOfScope);
		}
		// save_order with an empty list: missing / hidden WITH a child (was: served /
		// resource.conflict — the complete-list read told whether it has children)
		for (const node of [NEVER, CHILD_OUT]) {
			expect(
				await codeOf(
					saveOrder(
						{
							source: {
								section_tipo: OWN,
								parent_section_tipo: OWN,
								parent_section_id: node,
								ar_locators: [],
							},
						} as never,
						editor,
					),
				),
			).toEqual(outOfScope);
		}
		expect(await tmRowsAbove(since)).toBe(0);
		expect(await parentsOf(CHILD_IN)).toEqual([`${OWN}/${P_OLD}`]);
		// controls: the superuser (sees every record) still gets the real answers.
		expect(await codeOf(updateParentData(moveRequest(CHILD_IN, OWN, NEVER), SUPERUSER))).toEqual({
			code: 'resource.not_found',
		});
		expect(
			await codeOf(updateParentData(moveRequest(CHILD_IN, OWN, CHILD_OUT), SUPERUSER)),
		).toEqual({ code: 'tree.cycle' });
	});
});
