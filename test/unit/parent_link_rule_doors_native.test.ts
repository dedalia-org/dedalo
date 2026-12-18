/**
 * THE TIME MACHINE'S RESTORE DOORS ASK THE PARENT-LINK RULE — RCD-21 sibling
 * (TS-native gate; WC-2026-11-28-tm-restore-parent-link-rule).
 *
 * The defect: the parent-link rule (relations/parent_link_rule.ts — level 2 on
 * the new parent's section, and a tree that renders the child under it) was
 * asked by the save door and the tree move only. The Time Machine's restore
 * doors deliberately go around saveComponentData, and none asked it: a restore
 * of a STALE history row (written before a regraft or a grant change) re-added a
 * component_relation_parent link into a thesaurus the caller only reads, or
 * under a node no tree renders the term under (the term vanished from every
 * tree). And the tree move ran its OWN copy of both checks.
 *
 * THE SITUATION (`zzplr`, built, torn down): REAL thesaurus section `zzplr1`
 * (term/parent/children/order/section_map), two VIRTUALS — `zzplr10` (the
 * editor's) and `zzplr20` (a foreign one the editor only reads) — and
 * `zzplr30` (no children component: no tree renders anything under it). The
 * stale rows are history written straight into matrix_time_machine (a link the
 * save door would refuse today can only BE history).
 *
 * PERSONAS (band 948600-948699): EDITOR zzplr10 = 2, zzplr20 = 1; BOTH 2 / 2.
 *
 * LEGS (every refusal: nothing written)
 *   A  apply_value COMPONENT restore of a row naming a foreign parent → EDITOR
 *      perm.denied; BOTH served (control).                 (red before: served)
 *   B  the same of a row naming the no-tree parent → off_target, even for the
 *      superuser.                                            (red before: served)
 *   C  a KEPT foreign link (live and restored) is not re-judged → served.
 *   D  apply_value SECTION restore of a whole-record image adding the foreign
 *      parent → EDITOR perm.denied; the no-tree one → off_target for the
 *      superuser.                                            (red before: served)
 *   E  the UNDELETE (restoreAbsentSectionRow) of an image carrying the foreign
 *      link → EDITOR perm.denied, no row; under a verdict the verdict is asked
 *      FIRST, then the refusal; BOTH served.                 (red before: served)
 *   F  BULK REVERT of a run that removed a foreign link → EDITOR's unit `failed`
 *      perm.denied, link not back; BOTH's revert lands it.  (red before: served)
 *   G  wiring census: every Time Machine restore write (persistRestoredKeys /
 *      persistRecordColumns / persistRecordBirth) has its judgement, or is the
 *      dataframe slot write, fenced to component_dataframe keys (leg K); the tree
 *      move holds no copy of the rule (it calls the shared one).
 *   H  the record DUPLICATION (a birth copying the parent key) judges every
 *      copied link: a foreign parent → EDITOR perm.denied, no clone; BOTH served
 *      with the link; a no-tree parent → off_target for the superuser; an own
 *      parent only → EDITOR served.                          (red before: served)
 *   I  the COMPOSED unit's write (writeComposedUnit, called directly with the
 *      plan a composed revert hands it — the gate has no slotted parent main)
 *      judges the image it WRITES: a foreign link added → EDITOR perm.denied,
 *      nothing written; a no-tree one → off_target for the superuser; BOTH
 *      lands it; a link KEPT on this record's live key is not re-judged.
 *   J  the WIPED key's write (writeWipedKey, the soft-cascade restore's, called
 *      directly over a wiped key): the same answers.
 *   K  the DATAFRAME slot write (applyDataframeRestore) handed a plan naming the
 *      parent key, a foreign link as its frame → internal.invariant, no slot
 *      asked, nothing written.                               (red before: written)
 *   L  the save door's VERDICT door (judgeRelationAppend — an importer judging a
 *      staged parent-link append at its op, RCY-052 residue) asks the rule at the
 *      item: a foreign parent → EDITOR perm.denied; a no-tree one → off_target for
 *      the superuser; BOTH → `added`; nothing written. (red before: the judge
 *      left the rule to the final save, where a refusal fails the whole IRI)
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { addParent } from '../../src/core/relations/parent.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { duplicateSectionRecord } from '../../src/core/section/record/duplicate_record.ts';
import {
	judgeRelationAppend,
	saveComponentData,
} from '../../src/core/section/record/save_component.ts';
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
import { revertBatch } from '../../tools/tool_time_machine/server/bulk_revert.ts';
import { writeWipedKey } from '../../tools/tool_time_machine/server/bulk_revert_records.ts';
import { writeComposedUnit } from '../../tools/tool_time_machine/server/bulk_revert_undo.ts';
import { applyDataframeRestore } from '../../tools/tool_time_machine/server/dataframe_restore.ts';
import {
	restoreAbsentSectionRow,
	toolTimeMachineApplyValue,
} from '../../tools/tool_time_machine/server/tool_time_machine.ts';
import { sweepScratchSectionActivityRows } from '../helpers/activity_rows.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const TLD = 'zzplr';
const REAL = 'zzplr1';
const TERM = 'zzplr2';
const PARENT = 'zzplr3';
const CHILDREN = 'zzplr4';
const ORDER = 'zzplr5';
const MAP = 'zzplr6';
const OWN = 'zzplr10';
const FOREIGN = 'zzplr20';
const NO_TREE = 'zzplr30';
const NO_TREE_TERM = 'zzplr31';

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

const EDITOR_USER = 948601;
const BOTH_USER = 948602;
const EDITOR_PROFILE = 948611;
const BOTH_PROFILE = 948612;
const PROJECT = 948621;
const IDENTITY_FLOOR = 948600;
const IDENTITY_CEIL = 948699;

const P_OLD = 1; // zzplr10
const CHILD = 3; // zzplr10, under P_OLD
const ABSENT = 9; // zzplr10 — an address the undelete legs fill (never seeded)
const P_FOREIGN = 5; // zzplr20
const P_NO_TREE = 6; // zzplr30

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
	name: 'Time Machine restore doors ask the parent-link rule (RCD-21 sibling)',
	nodes: [
		{ tipo: REAL, parent: 'test1', model: 'section', term: { 'lg-eng': 'zzplr real' } },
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
			properties: requestConfig([FOREIGN, NO_TREE]),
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
		{ tipo: OWN, parent: 'test1', model: 'section', relations: [{ tipo: REAL }] },
		{ tipo: FOREIGN, parent: 'test1', model: 'section', relations: [{ tipo: REAL }] },
		{ tipo: NO_TREE, parent: 'test1', model: 'section' },
		{ tipo: NO_TREE_TERM, parent: NO_TREE, model: 'component_input_text', order_number: 1 },
	] as never,
	records: [
		{ section_tipo: OWN, section_id: P_OLD },
		{ section_tipo: OWN, section_id: CHILD },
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
			{ id: 4, tipo: PARENT, section_tipo: OWN, value: 2 },
		],
	},
	{
		user: BOTH_USER,
		profile: BOTH_PROFILE,
		grants: [
			grant(1, OWN, 2),
			grant(2, FOREIGN, 2),
			{ id: 3, tipo: PARENT, section_tipo: OWN, value: 2 },
		],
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
	await assertTestDatabase('parent_link_rule_doors identities');
	await purgeIdentities();
	await insertIdentityRow('matrix_projects', 'dd153', PROJECT, {
		string: { dd156: [{ id: 1, lang: 'lg-eng', value: `zzplr project ${PROJECT}` }] },
	});
	for (const identity of IDENTITIES) {
		await insertIdentityRow('matrix_profiles', 'dd234', identity.profile, {
			string: { dd237: [{ id: 1, lang: 'lg-eng', value: `zzplr profile ${identity.profile}` }] },
			misc: { dd774: identity.grants },
		});
		await insertIdentityRow('matrix_users', 'dd128', identity.user, {
			string: { dd132: [{ id: 1, lang: 'lg-nolan', value: `zzplr_${identity.user}` }] },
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

let childTable = '';
let bulkTable = '';
const runs: number[] = [];

/** The (section_tipo, section_id) pairs a record's parent key names. */
async function parentsOf(sectionId: number): Promise<string[]> {
	const record = await readMatrixRecord(childTable, OWN, sectionId);
	const relation = (record?.columns.relation ?? null) as Record<string, ParentItem[]> | null;
	return (relation?.[PARENT] ?? []).map((p) => `${p.section_tipo}/${Number(p.section_id)}`);
}

function parentLocator(sectionTipo: string, sectionId: number, id = 1) {
	return {
		id,
		type: 'dd47',
		section_tipo: sectionTipo,
		section_id: sectionId,
		from_component_tipo: PARENT,
	};
}

async function link(childId: number, parentSection: string, parentId: number): Promise<void> {
	const added = await withTransaction(() =>
		addParent(OWN, childId, PARENT, parentLocator(parentSection, parentId), SUPERUSER.userId),
	);
	if (!added) throw new Error(`fixture link ${OWN}/${childId} → ${parentSection}/${parentId}`);
}

/** CHILD under P_OLD only; CHILD's history and the ABSENT address swept. */
async function resetLinks(): Promise<void> {
	await sql.unsafe(
		`UPDATE "${childTable}"
		    SET relation = COALESCE(relation, '{}'::jsonb) - $3::text,
		        relation_search = COALESCE(relation_search, '{}'::jsonb) - $3::text
		  WHERE section_tipo = $1 AND section_id = $2`,
		[OWN, CHILD, PARENT],
	);
	await link(CHILD, OWN, P_OLD);
	await sql.unsafe(
		'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = ANY($2::int[])',
		[OWN, [CHILD, ABSENT]],
	);
	await deleteMatrixRecord(childTable, OWN, ABSENT);
}

/** A history row written as-is (a stale row: the save door would refuse it today). */
async function staleRow(tipo: string, data: unknown, sectionId = CHILD): Promise<number> {
	const rows = (await sql.unsafe(
		`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
		 VALUES ($1, $2, $3, 'lg-nolan', now()::timestamp(0), -1, $4::text::jsonb) RETURNING id`,
		[sectionId, OWN, tipo, encodeForJsonb(data)],
	)) as { id: number }[];
	return Number(rows[0]?.id);
}

/** A whole-record image of CHILD as it stands, its parent key replaced. */
async function childImageWith(parents: unknown[]): Promise<Record<string, unknown>> {
	const record = await readMatrixRecord(childTable, OWN, CHILD);
	const columns = { ...(record?.columns ?? {}) } as Record<string, unknown>;
	const relation = { ...((columns.relation ?? {}) as Record<string, unknown>), [PARENT]: parents };
	return { ...columns, relation };
}

function applyValue(who: Principal, tipo: string, matrixId: number) {
	return toolTimeMachineApplyValue({
		principal: who,
		userId: who.userId,
		options: { section_tipo: OWN, section_id: CHILD, tipo, lang: 'lg-nolan', matrix_id: matrixId },
		background: false,
	} as never);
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

function expectDenied(error: DedaloError): void {
	expect(error.code).toBe('perm.denied');
	expect(error.coordinates).toMatchObject({ section_tipo: FOREIGN, required_level: 2 });
}

function expectOffTarget(error: DedaloError): void {
	expect(error.code).toBe('relation.insert_refused');
	expect(error.details).toMatchObject({ constraint: 'off_target', section_tipo: NO_TREE });
}

const UNLINKED = [`${OWN}/${P_OLD}`];
const WITH_FOREIGN = [`${OWN}/${P_OLD}`, `${FOREIGN}/${P_FOREIGN}`];

let editor: Principal;
let both: Principal;

beforeAll(async () => {
	await ensureSituation(SITUATION);
	await installIdentities();
	editor = await resolvePrincipal(EDITOR_USER);
	both = await resolvePrincipal(BOTH_USER);
	childTable = (await getMatrixTableFromTipo(OWN)) as string;
	bulkTable = (await getMatrixTableFromTipo('dd800')) as string;
}, 60_000);

afterAll(async () => {
	await purgeIdentities();
	for (const id of runs) {
		await sql.unsafe(
			`DELETE FROM "${bulkTable}" WHERE section_tipo = 'dd800' AND section_id = $1`,
			[id],
		);
		await sql.unsafe(
			`DELETE FROM matrix_time_machine WHERE section_tipo = 'dd800' AND section_id = $1`,
			[id],
		);
	}
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = ANY($1::text[])', [
		[OWN, FOREIGN, NO_TREE],
	]);
	for (const section of [OWN, FOREIGN, NO_TREE]) await sweepScratchSectionActivityRows(section);
	await sql.unsafe('DELETE FROM dedalo_ts_record_generation WHERE section_tipo = ANY($1::text[])', [
		[OWN, FOREIGN, NO_TREE],
	]);
	const residue = await dropSituation(SITUATION);
	if (residue !== 0) throw new Error(`zzplr teardown left ${residue} rows`);
});

beforeEach(async () => {
	await resetLinks();
});

describe('the Time Machine restore doors ask the parent-link rule (RCD-21 sibling)', () => {
	test('precondition: grants, tables and links the legs depend on', async () => {
		expect(editor.isGlobalAdmin).toBe(false);
		expect(await getPermissions(editor, OWN, OWN)).toBe(2);
		expect(await getPermissions(editor, OWN, PARENT)).toBe(2);
		expect(await getPermissions(editor, FOREIGN, FOREIGN)).toBe(1);
		expect(await getPermissions(both, FOREIGN, FOREIGN)).toBe(2);
		expect(await getMatrixTableFromTipo(FOREIGN)).toBe(childTable);
		expect(await getMatrixTableFromTipo(NO_TREE)).toBe(childTable);
		expect(await parentsOf(CHILD)).toEqual(UNLINKED);
		expect(await readMatrixRecord(childTable, OWN, ABSENT)).toBeNull();
	});

	test('A: a component restore adding a foreign parent is refused for its reader, served for its writer', async () => {
		const row = await staleRow(PARENT, [
			parentLocator(OWN, P_OLD, 1),
			parentLocator(FOREIGN, P_FOREIGN, 2),
		]);
		expectDenied(await refusal(applyValue(editor, PARENT, row)));
		expect(await parentsOf(CHILD)).toEqual(UNLINKED);
		const served = (await applyValue(both, PARENT, row)) as { ok: boolean };
		expect(served.ok).toBe(true);
		expect(await parentsOf(CHILD)).toEqual(WITH_FOREIGN);
	}, 60_000);

	test('B: a component restore under a node no tree renders is off_target, even for the superuser', async () => {
		const row = await staleRow(PARENT, [parentLocator(NO_TREE, P_NO_TREE, 1)]);
		for (const who of [editor, SUPERUSER]) {
			expectOffTarget(await refusal(applyValue(who, PARENT, row)));
			expect(await parentsOf(CHILD)).toEqual(UNLINKED);
		}
	}, 60_000);

	test('C: a KEPT foreign link is never re-judged (the restore drops the own one)', async () => {
		await link(CHILD, FOREIGN, P_FOREIGN);
		expect(await parentsOf(CHILD)).toEqual(WITH_FOREIGN);
		const row = await staleRow(PARENT, [parentLocator(FOREIGN, P_FOREIGN, 2)]);
		const served = (await applyValue(editor, PARENT, row)) as { ok: boolean };
		expect(served.ok).toBe(true);
		expect(await parentsOf(CHILD)).toEqual([`${FOREIGN}/${P_FOREIGN}`]);
	}, 60_000);

	test('D: a SECTION restore adding a foreign / no-tree parent is refused', async () => {
		const foreignRow = await staleRow(
			OWN,
			await childImageWith([parentLocator(OWN, P_OLD, 1), parentLocator(FOREIGN, P_FOREIGN, 2)]),
		);
		expectDenied(await refusal(applyValue(editor, OWN, foreignRow)));
		expect(await parentsOf(CHILD)).toEqual(UNLINKED);
		const noTreeRow = await staleRow(
			OWN,
			await childImageWith([parentLocator(NO_TREE, P_NO_TREE, 1)]),
		);
		expectOffTarget(await refusal(applyValue(SUPERUSER, OWN, noTreeRow)));
		expect(await parentsOf(CHILD)).toEqual(UNLINKED);
		// Control: the writer of both is served the foreign image.
		const served = (await applyValue(both, OWN, foreignRow)) as { ok: boolean };
		expect(served.ok).toBe(true);
		expect(await parentsOf(CHILD)).toEqual(WITH_FOREIGN);
	}, 60_000);

	test('E: the UNDELETE adds every link it carries — judged, after a verdict when given one', async () => {
		const image = { relation: { [PARENT]: [parentLocator(FOREIGN, P_FOREIGN, 1)] } };
		const undelete = (who: Principal, verdict?: () => Promise<void>) =>
			restoreAbsentSectionRow(image, 0, OWN, ABSENT, false, who.userId, verdict, who);
		expectDenied(await refusal(undelete(editor)));
		expect(await readMatrixRecord(childTable, OWN, ABSENT)).toBeNull();
		// Under a verdict (the bulk revert's scope check): the verdict comes FIRST.
		const asked: string[] = [];
		const judged = await refusal(
			withTransaction(() =>
				undelete(editor, async () => {
					asked.push('verdict');
				}),
			),
		);
		expectDenied(judged);
		expect(asked).toEqual(['verdict']);
		expect(await readMatrixRecord(childTable, OWN, ABSENT)).toBeNull();
		// Control: the writer of both gets the record back with its link.
		expect(await undelete(both)).not.toBeNull();
		expect(await parentsOf(ABSENT)).toEqual([`${FOREIGN}/${P_FOREIGN}`]);
	}, 60_000);

	test('F: a BULK REVERT re-adding a foreign link fails the unit for its reader, lands for its writer', async () => {
		await link(CHILD, FOREIGN, P_FOREIGN);
		const run = await createSectionRecord('dd800', SUPERUSER.userId);
		runs.push(run);
		const saved = await saveComponentData({
			componentTipo: PARENT,
			sectionTipo: OWN,
			sectionId: CHILD,
			lang: 'lg-nolan',
			userId: SUPERUSER.userId,
			principal: SUPERUSER,
			bulkProcessId: run,
			changedData: [
				{ action: 'set_data', id: null, value: [parentLocator(OWN, P_OLD, 1)] },
			] as never,
		});
		expect(saved.ok).toBe(true);
		expect(await parentsOf(CHILD)).toEqual(UNLINKED);
		// Neither identity is an administrator: the unit's parent-link gate is
		// reached BELOW the administrator rule (owner ruling D5), in revertBatch.
		const revert = async (who: Principal) => {
			const response = await revertBatch({
				principal: who,
				userId: who.userId,
				options: { bulk_process_id: run },
				background: false,
			} as never);
			expect(response.ok).toBe(true);
			const data = response.data as {
				counter: number;
				bulk_process_id: number;
				skipped: { reason: string; code?: string; section_id?: number }[];
			};
			runs.push(data.bulk_process_id);
			return data;
		};
		const refused = await revert(editor);
		expect(refused.counter).toBe(0);
		expect(refused.skipped).toEqual([
			expect.objectContaining({ reason: 'failed', code: 'perm.denied', section_id: CHILD }),
		]);
		expect(await parentsOf(CHILD)).toEqual(UNLINKED);
		const landed = await revert(both);
		expect(landed.counter).toBe(1);
		expect(await parentsOf(CHILD)).toEqual(WITH_FOREIGN);
	}, 60_000);

	test('H: the DUPLICATION judges every parent link the clone copies', async () => {
		const ownRecords = async () =>
			Number(
				(
					(await sql.unsafe(
						`SELECT count(*)::int AS n FROM "${childTable}" WHERE section_tipo = $1`,
						[OWN],
					)) as { n: number }[]
				)[0]?.n,
			);
		const clones: number[] = [];
		const duplicate = async (userId: number) => {
			const id = await duplicateSectionRecord(OWN, CHILD, userId);
			clones.push(id);
			return id;
		};
		try {
			const floor = await ownRecords();
			expect(floor).toBeGreaterThanOrEqual(2);
			// Control: an own parent only — the editor's duplicate is served.
			expect(await parentsOf(await duplicate(EDITOR_USER))).toEqual(UNLINKED);
			// A foreign parent (kept legitimately on the source): not inherited by the reader's copy.
			await link(CHILD, FOREIGN, P_FOREIGN);
			expectDenied(await refusal(duplicate(EDITOR_USER)));
			expect(await ownRecords()).toBe(floor + 1);
			expect(await parentsOf(await duplicate(BOTH_USER))).toEqual(WITH_FOREIGN);
			// A no-tree parent (only SQL can store it today): off_target, even for the superuser.
			await sql.unsafe(
				`UPDATE "${childTable}" SET relation = jsonb_set(relation, ARRAY[$3::text], $4::text::jsonb)
				  WHERE section_tipo = $1 AND section_id = $2`,
				[OWN, CHILD, PARENT, encodeForJsonb([parentLocator(NO_TREE, P_NO_TREE, 1)])],
			);
			expectOffTarget(await refusal(duplicate(SUPERUSER.userId)));
			expect(await ownRecords()).toBe(floor + 2);
			expect(clones).toHaveLength(2);
		} finally {
			for (const id of clones) await deleteMatrixRecord(childTable, OWN, id);
		}
	}, 60_000);

	/** A revert run id for a direct write leg (swept in afterAll). */
	const directRun = async (): Promise<number> => {
		const run = await createSectionRecord('dd800', SUPERUSER.userId);
		runs.push(run);
		return run;
	};
	const childTarget = () => ({ table: childTable, sectionTipo: OWN, sectionId: CHILD });
	const FOREIGN_IMAGE = () => [parentLocator(OWN, P_OLD, 1), parentLocator(FOREIGN, P_FOREIGN, 2)];
	const NO_TREE_IMAGE = () => [parentLocator(OWN, P_OLD, 1), parentLocator(NO_TREE, P_NO_TREE, 2)];

	test('I: the COMPOSED unit judges the image it writes (not the one it replaces)', async () => {
		const run = await directRun();
		const composed = (who: Principal, after: unknown[]) =>
			withTransaction(() =>
				writeComposedUnit(
					[{ tipo: PARENT, column: 'relation', before: [parentLocator(OWN, P_OLD, 1)], after }],
					{
						live: [parentLocator(OWN, P_OLD, 1)],
						liveSlots: { slots: [], images: {} },
						lang: 'lg-nolan',
						valueLanes: ['lg-nolan'],
					},
					{
						key: {
							sectionTipo: OWN,
							sectionId: CHILD,
							tipo: PARENT,
							model: 'component_relation_parent',
							sliced: false,
							lang: 'lg-nolan',
							rows: [],
							exact: true,
							composed: true,
							framed: false,
						},
						target: childTarget(),
						column: 'relation',
					},
					{
						principal: who,
						userId: who.userId,
						newBulkId: run,
						runCreatedDate: null,
						bulkId: run,
						keyAddresses: new Set(),
						goneBorn: new Set(),
					},
				),
			);
		expectDenied(await refusal(composed(editor, FOREIGN_IMAGE())));
		expect(await parentsOf(CHILD)).toEqual(UNLINKED);
		expectOffTarget(await refusal(composed(SUPERUSER, NO_TREE_IMAGE())));
		expect(await parentsOf(CHILD)).toEqual(UNLINKED);
		await composed(both, FOREIGN_IMAGE());
		expect(await parentsOf(CHILD)).toEqual(WITH_FOREIGN);
		// KEPT, judged against THIS record's live key: the foreign link is live now,
		// so the editor's image keeping it (dropping the own one) is served.
		await composed(editor, [parentLocator(FOREIGN, P_FOREIGN, 2)]);
		expect(await parentsOf(CHILD)).toEqual([`${FOREIGN}/${P_FOREIGN}`]);
	}, 60_000);

	test('J: the WIPED key write judges every link it puts back over the wiped key', async () => {
		const run = await directRun();
		const wipe = () =>
			sql.unsafe(
				`UPDATE "${childTable}" SET relation = relation - $3::text, relation_search = COALESCE(relation_search, '{}'::jsonb) - $3::text
				  WHERE section_tipo = $1 AND section_id = $2`,
				[OWN, CHILD, PARENT],
			);
		const wiped = (who: Principal, value: unknown[]) =>
			withTransaction(() =>
				writeWipedKey(
					{ sectionTipo: OWN, sectionId: CHILD, row: { id: 0 } as never },
					childTable,
					{
						column: 'relation',
						tipo: PARENT,
						model: 'component_relation_parent',
						live: undefined,
						value,
					},
					{ principal: who, userId: who.userId, newBulkId: run },
				),
			);
		await wipe();
		expect(await parentsOf(CHILD)).toEqual([]);
		expectDenied(await refusal(wiped(editor, FOREIGN_IMAGE())));
		expect(await parentsOf(CHILD)).toEqual([]);
		expectOffTarget(await refusal(wiped(SUPERUSER, NO_TREE_IMAGE())));
		expect(await parentsOf(CHILD)).toEqual([]);
		// Control: the editor's own parent alone comes back; the writer of both gets the whole image.
		await wiped(editor, [parentLocator(OWN, P_OLD, 1)]);
		expect(await parentsOf(CHILD)).toEqual(UNLINKED);
		await wipe();
		await wiped(both, FOREIGN_IMAGE());
		expect(await parentsOf(CHILD)).toEqual(WITH_FOREIGN);
		// KEPT, judged against THIS record's live key (a partly wiped key): the
		// foreign link is live, so the editor putting it back with the own one is served.
		await sql.unsafe(
			`UPDATE "${childTable}" SET relation = jsonb_set(relation, ARRAY[$3::text], $4::text::jsonb)
			  WHERE section_tipo = $1 AND section_id = $2`,
			[OWN, CHILD, PARENT, encodeForJsonb([parentLocator(FOREIGN, P_FOREIGN, 2)])],
		);
		await wiped(editor, FOREIGN_IMAGE());
		expect(await parentsOf(CHILD)).toEqual(WITH_FOREIGN);
	}, 60_000);

	test('K: the DATAFRAME slot write never writes a parent key — a plan naming one is refused, nothing written', async () => {
		// The frame half of a component restore writes only component_dataframe keys
		// (assertWritesDataframeSlotsOnly): a slot set naming the parent key — the frames
		// a foreign link, the slot door asking nothing — would add that link with no
		// parent-link judgement. Refused before any slot is asked or written.
		const asked: string[] = [];
		const error = await refusal(
			withTransaction(() =>
				applyDataframeRestore(
					{ table: childTable, sectionTipo: OWN, sectionId: CHILD },
					TERM,
					[
						{
							slotTipo: PARENT,
							frames: [{ ...parentLocator(FOREIGN, P_FOREIGN, 2), main_component_tipo: TERM }],
						},
					],
					null,
					SUPERUSER.userId,
					async (slotTipo) => {
						asked.push(slotTipo);
					},
				),
			),
		);
		expect(error.code).toBe('internal.invariant');
		expect(error.coordinates).toMatchObject({
			slot_tipo: PARENT,
			model: 'component_relation_parent',
		});
		expect(asked).toEqual([]);
		expect(await parentsOf(CHILD)).toEqual(UNLINKED);
	}, 60_000);

	test('L: the VERDICT door asks the rule at the item it judges; nothing is written', async () => {
		const judge = (who: Principal, sectionTipo: string, sectionId: number) =>
			withTransaction(async () => {
				const row = await readMatrixRecord(childTable, OWN, CHILD);
				const bag = (row?.columns.relation ?? {}) as Record<string, unknown[]>;
				const { id: _id, ...item } = parentLocator(sectionTipo, sectionId);
				return judgeRelationAppend(
					{
						componentTipo: PARENT,
						sectionTipo: OWN,
						sectionId: CHILD,
						lang: 'lg-nolan',
						changedData: [{ action: 'set_data', id: null, value: [item] }],
						userId: who.userId,
						principal: who,
						appendImport: true,
					},
					bag[PARENT] ?? [],
					null,
				);
			});
		expectDenied(await refusal(judge(editor, FOREIGN, P_FOREIGN)));
		expectOffTarget(await refusal(judge(SUPERUSER, NO_TREE, P_NO_TREE)));
		expect(await judge(both, FOREIGN, P_FOREIGN)).toEqual(['added']);
		expect(await parentsOf(CHILD)).toEqual(UNLINKED);
	}, 60_000);

	test('G: wiring census — every restore write is judged or fenced off parent keys; the tree move holds no copy of the rule', () => {
		const dir = join(REPO_ROOT, 'tools/tool_time_machine/server');
		const files = readdirSync(dir).filter((name) => name.endsWith('.ts'));
		expect(files.length).toBeGreaterThan(5);
		/** Call sites of `name(` on code lines (comments and its own declaration stripped). */
		const calls = (source: string, name: string) =>
			source
				.split('\n')
				.filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
				.join('\n')
				.match(new RegExp(`(?<!function )\\b${name}\\(`, 'g'))?.length ?? 0;
		const census: Record<string, { writes: number; judged: number; fenced: number }> = {};
		for (const name of files) {
			const source = readFileSync(join(dir, name), 'utf-8');
			const writes = ['persistRestoredKeys', 'persistRecordColumns', 'persistRecordBirth']
				.map((entry) => calls(source, entry))
				.reduce((a, b) => a + b, 0);
			if (writes > 0) {
				census[name] = {
					writes,
					judged: calls(source, 'assertRestoredRelationKeysAllowed'),
					fenced: calls(source, 'assertWritesDataframeSlotsOnly'),
				};
			}
		}
		// Every write is EITHER judged by the parent-link rule OR fenced off every key the
		// rule judges (the dataframe slot write: component_dataframe keys only — leg K
		// measures the fence's outcome: a parent key refused, nothing written).
		for (const [name, entry] of Object.entries(census)) {
			expect(entry.judged + entry.fenced, name).toBe(entry.writes);
		}
		// FLOOR: the doors this gate names (apply_value component + section + undelete,
		// the bulk unit + composed unit, the wiped key, the dataframe slots) — each write
		// judged or fenced once; measured by legs I, J and K.
		expect(census).toEqual({
			'bulk_revert_records.ts': { writes: 1, judged: 1, fenced: 0 },
			'bulk_revert_undo.ts': { writes: 2, judged: 2, fenced: 0 },
			'dataframe_restore.ts': { writes: 1, judged: 0, fenced: 1 },
			'tool_time_machine.ts': { writes: 3, judged: 3, fenced: 0 },
		});
		const tree = readFileSync(join(REPO_ROOT, 'src/core/ts_object/ts_api.ts'), 'utf-8');
		expect(calls(tree, 'requireParentSectionWrite')).toBe(1);
		expect(calls(tree, 'assertParentRendersChild')).toBe(1);
		expect(calls(tree, 'getRelatedParentTipo')).toBe(0);
	});
});
