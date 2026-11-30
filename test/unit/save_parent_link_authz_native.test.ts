/**
 * THE SAVE DOOR JUDGES THE PARENT LINK IT ADDS — RCD-21 sibling (TS-native gate).
 *
 * The defect: RCD-21 taught dd_ts_api update_parent_data to judge the node a
 * term is hung under (level 2 on its section; a node whose tree renders the
 * term). The SAME link written from the term's edit form — a save of its
 * component_relation_parent through saveComponentData — asked neither: the
 * dispatch grant covers the CHILD's component only, and the insert door's
 * target gate resolves `self` through the real section, so every virtual
 * sharing it (a thesaurus the editor only reads) and every section the
 * request_config lists (one no tree renders the term under) was accepted.
 * The one rule now lives in relations/parent_link_rule.ts; the save door runs
 * it on every link the save ADDS (a kept link is never re-judged).
 *
 * THE SITUATION (`zzspl`, built, torn down): REAL thesaurus section `zzspl1`
 * (term/parent/children/order/section_map), two VIRTUALS — `zzspl10` (the
 * editor's) and `zzspl20` (a foreign one the editor only reads) — and two
 * more sections. The parent component's request_config lists `self`, the
 * foreign virtual and both of those, so the insert door admits every one of
 * them (a sibling virtual is admitted only when listed: isTargetAllowed never
 * resolves both sides): `zzspl30` (no children component: no tree) and
 * `zzspl40` (a children component related to the parent component, but
 * another matrix table: getChildren never searches the child's table).
 *
 * PERSONAS (band 947800-947899): EDITOR zzspl10 = 2, zzspl20 = 1; BOTH 2 / 2.
 *
 * LEGS
 *   A  EDITOR inserts a zzspl20 parent → perm.denied on zzspl20; the same
 *      link through set_data → perm.denied. Nothing written, no TM row.
 *                                                           (red before: served)
 *   B  controls: BOTH is served A; EDITOR is served an in-section parent.
 *   C  a listed target no tree renders the term under → relation.insert_refused
 *      off_target: zzspl30 (no children component) and zzspl40 (other table),
 *      even for the superuser.                              (red before: served)
 *   D  a link closing a cycle → tree.cycle (the chokepoint's ONT-5 check).
 *   E  a STORED foreign link is replayed by EDITOR's set_data → served (kept
 *      links are not re-judged: an unrelated save never deletes heritage data).
 *   F  no principal threaded, none ambient → the user the save is attributed
 *      to is judged (EDITOR) → perm.denied.               (red before: served)
 *   G  a children write-through on the FOREIGN node (relations/children_write
 *      nests the child's parent save) → perm.denied for EDITOR.
 *                                                           (red before: served)
 *   H  control: a PORTAL link to the no-tree section is served — the rule is
 *      the parent model's alone.
 *   I  the children write-through AUTHORIZES every named child BEFORE it probes
 *      existence or ancestry (RCX-311): EDITOR naming a FOREIGN child that is
 *      missing, existing, or an ANCESTOR of the host gets the SAME perm.denied
 *      (was: silent no-op / perm.denied / tree.cycle — an oracle).
 *                                                           (red before: served / tree.cycle)
 *      control: the superuser still gets the silent no-op and tree.cycle.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { addParent } from '../../src/core/relations/parent.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	getPermissions,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const TLD = 'zzspl';
const REAL = 'zzspl1';
const TERM = 'zzspl2';
const PARENT = 'zzspl3';
const CHILDREN = 'zzspl4';
const ORDER = 'zzspl5';
const MAP = 'zzspl6';
const PORTAL = 'zzspl7';
const OWN = 'zzspl10';
const FOREIGN = 'zzspl20';
const NO_TREE = 'zzspl30';
const NO_TREE_TERM = 'zzspl31';
const OTHER_TABLE = 'zzspl40';
const OTHER_CHILDREN = 'zzspl41';
/** dd623's matrix_table node: any table that is not matrix_test. */
const OTHER_TABLE_NODE = 'dd22';

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

const EDITOR_USER = 947801;
const BOTH_USER = 947802;
const EDITOR_PROFILE = 947811;
const BOTH_PROFILE = 947812;
const PROJECT = 947821;
const IDENTITY_FLOOR = 947800;
const IDENTITY_CEIL = 947899;

const P_OLD = 1; // zzspl10
const P_NEW = 2; // zzspl10
const CHILD = 3; // zzspl10, under P_OLD
const GRAND = 4; // zzspl10, under CHILD (leg D)
const P_FOREIGN = 5; // zzspl20
const P_NO_TREE = 6; // zzspl30
const P_OTHER_TABLE = 7; // zzspl40 — never written (another table); existence is not judged

function requestConfig(extraTargets: string[]): Record<string, unknown> {
	const sectionTipo: unknown[] = [{ source: 'self' }];
	if (extraTargets.length > 0) sectionTipo.push({ source: 'section', value: extraTargets });
	return {
		source: {
			records_mode: 'list',
			request_config: [
				{
					sqo: { section_tipo: sectionTipo },
					show: { ddo_map: [{ tipo: TERM, parent: 'self', section_tipo: 'self' }] },
				},
			],
		},
	};
}

const SITUATION = situation({
	tld: TLD,
	name: 'save door parent-link authorization (RCD-21 sibling)',
	nodes: [
		{ tipo: REAL, parent: 'test1', model: 'section', term: { 'lg-eng': 'zzspl real' } },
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
			properties: requestConfig([FOREIGN, NO_TREE, OTHER_TABLE]),
			order_number: 2,
		},
		{
			tipo: CHILDREN,
			parent: REAL,
			model: 'component_relation_children',
			relations: [{ tipo: PARENT }],
			properties: requestConfig([]),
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
		{
			tipo: PORTAL,
			parent: REAL,
			model: 'component_portal',
			properties: requestConfig([NO_TREE]),
			order_number: 6,
		},
		{ tipo: OWN, parent: 'test1', model: 'section', relations: [{ tipo: REAL }] },
		{ tipo: FOREIGN, parent: 'test1', model: 'section', relations: [{ tipo: REAL }] },
		{ tipo: NO_TREE, parent: 'test1', model: 'section' },
		{ tipo: NO_TREE_TERM, parent: NO_TREE, model: 'component_input_text', order_number: 1 },
		{
			tipo: OTHER_TABLE,
			parent: 'test1',
			model: 'section',
			relations: [{ tipo: OTHER_TABLE_NODE }],
		},
		{
			tipo: OTHER_CHILDREN,
			parent: OTHER_TABLE,
			model: 'component_relation_children',
			relations: [{ tipo: PARENT }],
			order_number: 1,
		},
	] as never,
	records: [
		{ section_tipo: OWN, section_id: P_OLD },
		{ section_tipo: OWN, section_id: P_NEW },
		{ section_tipo: OWN, section_id: CHILD },
		{ section_tipo: OWN, section_id: GRAND },
		{ section_tipo: FOREIGN, section_id: P_FOREIGN },
		{ section_tipo: NO_TREE, section_id: P_NO_TREE },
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
		grants: [
			grant(1, OWN, 2),
			grant(2, FOREIGN, 1),
			grant(3, NO_TREE, 2),
			grant(4, OTHER_TABLE, 2),
			// the children write-through authorizes the child's parent component (leg G)
			{ id: 5, tipo: PARENT, section_tipo: OWN, value: 2 },
		],
	},
	{
		user: BOTH_USER,
		profile: BOTH_PROFILE,
		grants: [grant(1, OWN, 2), grant(2, FOREIGN, 2)],
	},
] as { user: number; profile: number; grants: unknown[] }[];

async function insertIdentityRow(
	table: string,
	sectionTipo: string,
	sectionId: number,
	columns: Record<string, unknown>,
): Promise<void> {
	if (sectionId < IDENTITY_FLOOR || sectionId > IDENTITY_CEIL) {
		throw new Error(`identity id ${sectionId} outside this file's band`);
	}
	const names = Object.keys(columns);
	await sql.unsafe(
		`INSERT INTO "${table}" (section_tipo, section_id, ${names.map((n) => `"${n}"`).join(', ')})
		 VALUES ($1, $2, ${names.map((_, i) => `$${i + 3}::text::jsonb`).join(', ')})`,
		[sectionTipo, sectionId, ...names.map((n) => encodeForJsonb(columns[n]))],
	);
}

function clearIdentityCaches(): void {
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
}

async function purgeIdentities(): Promise<void> {
	const rows: [string, string, number][] = [['matrix_projects', 'dd153', PROJECT]];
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
	await assertTestDatabase('save_parent_link_authz identities');
	await purgeIdentities();
	await insertIdentityRow('matrix_projects', 'dd153', PROJECT, {
		string: { dd156: [{ id: 1, lang: 'lg-eng', value: `zzspl project ${PROJECT}` }] },
	});
	for (const identity of IDENTITIES) {
		await insertIdentityRow('matrix_profiles', 'dd234', identity.profile, {
			string: { dd237: [{ id: 1, lang: 'lg-eng', value: `zzspl profile ${identity.profile}` }] },
			misc: { dd774: identity.grants },
		});
		await insertIdentityRow('matrix_users', 'dd128', identity.user, {
			string: { dd132: [{ id: 1, lang: 'lg-nolan', value: `zzspl_${identity.user}` }] },
			relation: {
				dd131: [locator('dd131', 'dd64', 1)],
				dd244: [locator('dd244', 'dd64', 2)],
				dd515: [locator('dd515', 'dd64', 2)],
				dd1725: [locator('dd1725', 'dd234', identity.profile)],
				dd170: [locator('dd170', 'dd153', PROJECT)],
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

/** The stored parent items of a record, verbatim (the set_data replay of leg E). */
async function storedParentItems(sectionId: number): Promise<unknown[]> {
	const record = await readMatrixRecord(await tableOf(OWN), OWN, sectionId);
	const relation = (record?.columns.relation ?? null) as Record<string, unknown[]> | null;
	return relation?.[PARENT] ?? [];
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

async function link(childId: number, parentSection: string, parentId: number): Promise<void> {
	const added = await withTransaction(() =>
		addParent(
			OWN,
			childId,
			PARENT,
			{
				section_tipo: parentSection,
				section_id: parentId,
				from_component_tipo: PARENT,
				type: 'dd47',
			},
			SUPERUSER.userId,
		),
	);
	if (!added) throw new Error(`fixture link ${OWN}/${childId} → ${parentSection}/${parentId}`);
}

/** CHILD under P_OLD, GRAND under CHILD, P_OLD a root; no portal links. */
async function resetLinks(): Promise<void> {
	for (const id of [P_OLD, CHILD, GRAND]) {
		await sql.unsafe(
			`UPDATE "${await tableOf(OWN)}"
			    SET relation = COALESCE(relation, '{}'::jsonb) - $3::text - $5::text,
			        number = COALESCE(number, '{}'::jsonb) - $4
			  WHERE section_tipo = $1 AND section_id = $2`,
			[OWN, id, PARENT, ORDER, PORTAL],
		);
	}
	await link(CHILD, OWN, P_OLD);
	await link(GRAND, OWN, CHILD);
}

function parentLocator(sectionTipo: string, sectionId: number) {
	return { section_tipo: sectionTipo, section_id: sectionId, type: 'dd47' };
}

/** The edit-form save of CHILD's parent component (dispatch's shape: principal threaded). */
function saveParent(
	childId: number,
	change: { action: string; value: unknown },
	principal: Principal | undefined,
	userId = principal?.userId ?? -1,
) {
	return saveComponentData({
		componentTipo: PARENT,
		sectionTipo: OWN,
		sectionId: childId,
		lang: 'lg-nolan',
		changedData: [{ id: null, ...change } as never],
		userId,
		...(principal === undefined ? {} : { principal }),
	});
}

function insertParent(childId: number, sectionTipo: string, sectionId: number, who: Principal) {
	return saveParent(
		childId,
		{ action: 'insert', value: parentLocator(sectionTipo, sectionId) },
		who,
	);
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

async function expectUnlinked(since: number): Promise<void> {
	expect(await parentsOf(CHILD)).toEqual([`${OWN}/${P_OLD}`]);
	expect(await tmRowsAbove(since)).toBe(0);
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
		[OWN, FOREIGN, NO_TREE],
	]);
	const residue = await dropSituation(SITUATION);
	if (residue !== 0) throw new Error(`zzspl teardown left ${residue} rows`);
});

beforeEach(async () => {
	await resetLinks();
});

describe('the save door judges the parent link it adds (RCD-21 sibling)', () => {
	test('precondition: grants, tables and links the legs depend on', async () => {
		expect(editor.isGlobalAdmin).toBe(false);
		expect(await getPermissions(editor, OWN, OWN)).toBe(2);
		expect(await getPermissions(editor, FOREIGN, FOREIGN)).toBe(1);
		expect(await getPermissions(both, FOREIGN, FOREIGN)).toBe(2);
		const childTable = await tableOf(OWN);
		expect(await tableOf(FOREIGN)).toBe(childTable);
		expect(await tableOf(NO_TREE)).toBe(childTable);
		expect(await tableOf(OTHER_TABLE)).not.toBe(childTable);
		expect(await parentsOf(CHILD)).toEqual([`${OWN}/${P_OLD}`]);
		expect(await parentsOf(GRAND)).toEqual([`${OWN}/${CHILD}`]);
	});

	test('A: a reader of the foreign thesaurus cannot hang a term under its node', async () => {
		const since = await tmWatermark();
		const inserted = await refusal(insertParent(CHILD, FOREIGN, P_FOREIGN, editor));
		expect(inserted.code).toBe('perm.denied');
		expect(inserted.coordinates).toMatchObject({ section_tipo: FOREIGN, required_level: 2 });
		const replaced = await refusal(
			saveParent(
				CHILD,
				{
					action: 'set_data',
					value: [...(await storedParentItems(CHILD)), parentLocator(FOREIGN, P_FOREIGN)],
				},
				editor,
			),
		);
		expect(replaced.code).toBe('perm.denied');
		expect(replaced.coordinates).toMatchObject({ section_tipo: FOREIGN, required_level: 2 });
		await expectUnlinked(since);
	});

	test('B: controls — a writer of both is served A; the editor is served its own node', async () => {
		const served = await insertParent(CHILD, FOREIGN, P_FOREIGN, both);
		expect(served.ok).toBe(true);
		expect(await parentsOf(CHILD)).toEqual([`${OWN}/${P_OLD}`, `${FOREIGN}/${P_FOREIGN}`]);
		await resetLinks();
		const own = await insertParent(CHILD, OWN, P_NEW, editor);
		expect(own.ok).toBe(true);
		expect(await parentsOf(CHILD)).toEqual([`${OWN}/${P_OLD}`, `${OWN}/${P_NEW}`]);
	});

	test('C: a listed target no tree renders the term under is refused off_target', async () => {
		const since = await tmWatermark();
		for (const [sectionTipo, sectionId] of [
			[NO_TREE, P_NO_TREE],
			[OTHER_TABLE, P_OTHER_TABLE],
		] as [string, number][]) {
			for (const who of [editor, SUPERUSER]) {
				const error = await refusal(insertParent(CHILD, sectionTipo, sectionId, who));
				expect(error.code).toBe('relation.insert_refused');
				expect(error.details).toMatchObject({
					constraint: 'off_target',
					section_tipo: sectionTipo,
				});
			}
		}
		await expectUnlinked(since);
	});

	test('D: a link that closes a loop is refused tree.cycle', async () => {
		const since = await tmWatermark();
		const error = await refusal(insertParent(P_OLD, OWN, GRAND, SUPERUSER));
		expect(error.code).toBe('tree.cycle');
		expect(await parentsOf(P_OLD)).toEqual([]);
		expect(await tmRowsAbove(since)).toBe(0);
	});

	test('E: a STORED foreign link replayed by set_data is not re-judged', async () => {
		await link(CHILD, FOREIGN, P_FOREIGN);
		const stored = await storedParentItems(CHILD);
		expect(stored.length).toBe(2);
		const served = await saveParent(CHILD, { action: 'set_data', value: stored }, editor);
		expect(served.ok).toBe(true);
		expect(await parentsOf(CHILD)).toEqual([`${OWN}/${P_OLD}`, `${FOREIGN}/${P_FOREIGN}`]);
	});

	test('F: with no principal at all, the attributed user is judged', async () => {
		const since = await tmWatermark();
		const error = await refusal(
			saveParent(
				CHILD,
				{ action: 'insert', value: parentLocator(FOREIGN, P_FOREIGN) },
				undefined,
				EDITOR_USER,
			),
		);
		expect(error.code).toBe('perm.denied');
		expect(error.coordinates).toMatchObject({ section_tipo: FOREIGN, required_level: 2 });
		await expectUnlinked(since);
	});

	test("G: the children write-through on a foreign node judges the child's new link", async () => {
		const since = await tmWatermark();
		const error = await refusal(
			saveComponentData({
				componentTipo: CHILDREN,
				sectionTipo: FOREIGN,
				sectionId: P_FOREIGN,
				lang: 'lg-nolan',
				changedData: [
					{ action: 'insert', id: null, value: { section_tipo: OWN, section_id: CHILD } } as never,
				],
				userId: EDITOR_USER,
				principal: editor,
			}),
		);
		expect(error.code).toBe('perm.denied');
		expect(error.coordinates).toMatchObject({ section_tipo: FOREIGN, required_level: 2 });
		await expectUnlinked(since);
	});

	test('I: the children write-through judges a named child before probing it (RCX-311)', async () => {
		const MISSING = 947_899_123;
		const writeChild = (sectionId: number, principal: Principal) =>
			saveComponentData({
				componentTipo: CHILDREN,
				sectionTipo: OWN,
				sectionId: CHILD,
				lang: 'lg-nolan',
				changedData: [
					{
						action: 'insert',
						id: null,
						value: { section_tipo: FOREIGN, section_id: sectionId },
					} as never,
				],
				userId: principal.userId,
				principal,
			});
		const answers: unknown[] = [];
		// missing, existing non-ancestor, then existing ANCESTOR of the host
		for (const [id, ancestor] of [
			[MISSING, false],
			[P_FOREIGN, false],
			[P_FOREIGN, true],
		] as [number, boolean][]) {
			await resetLinks();
			if (ancestor) await link(CHILD, FOREIGN, P_FOREIGN);
			const since = await tmWatermark();
			const error = await refusal(writeChild(id, editor));
			answers.push({ code: error.code, section_tipo: error.coordinates?.section_tipo });
			expect(await tmRowsAbove(since)).toBe(0);
		}
		const denied = { code: 'perm.denied', section_tipo: FOREIGN };
		expect(answers).toEqual([denied, denied, denied]);
		// control: an authorized caller still gets the existence skip and the cycle refusal
		await resetLinks();
		expect((await writeChild(MISSING, SUPERUSER)).ok).toBe(true);
		await link(CHILD, FOREIGN, P_FOREIGN);
		expect((await refusal(writeChild(P_FOREIGN, SUPERUSER))).code).toBe('tree.cycle');
	});

	test('H: control — a portal link to the no-tree section is served (parent model only)', async () => {
		const served = await saveComponentData({
			componentTipo: PORTAL,
			sectionTipo: OWN,
			sectionId: CHILD,
			lang: 'lg-nolan',
			changedData: [
				{
					action: 'insert',
					id: null,
					value: { section_tipo: NO_TREE, section_id: P_NO_TREE },
				} as never,
			],
			userId: EDITOR_USER,
			principal: editor,
		});
		expect(served.ok).toBe(true);
		const record = await readMatrixRecord(await tableOf(OWN), OWN, CHILD);
		const relation = (record?.columns.relation ?? null) as Record<string, ParentItem[]> | null;
		expect(
			(relation?.[PORTAL] ?? []).map((p) => `${p.section_tipo}/${Number(p.section_id)}`),
		).toEqual([`${NO_TREE}/${P_NO_TREE}`]);
	});
});
