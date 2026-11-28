/**
 * THE MCP / AGENT DELETE GOES THROUGH THE SAME RECORD-DELETE DOOR AS THE HUMAN
 * ONE (RCD-05, WC-2026-11-28-record-delete-one-door).
 *
 * WHAT WAS WRONG: `dedalo_delete_record` (records_write.ts deleteRecord — also
 * the change-plan apply path, which runs it through runTool) called the bare
 * `deleteSectionRecord` engine after the level-2 record door. The orchestration
 * the human `dd_core_api.delete` runs lived inline there, so the agent door:
 *   R1  let a NON-ADMIN holding hierarchy1 at level 2 delete a registry record
 *       — the TLD uninstall the human door reserves to global admins;
 *   R2  deleted a registry record WITHOUT its cascade: the TLD's dd_ontology
 *       nodes stayed behind, dangling;
 *   R3  skipped the protected / shared-TLD refusal: a superuser deleted a
 *       hierarchy1 record declaring the protected `test` TLD;
 *   R4  deleted a tree parent with children (subtree orphaned);
 *   R5  wrote no Activity DELETE row.
 *   R6  (the door itself) a multi-target registry delete must refuse WHOLE —
 *       the per-target primitive refuses a protected TLD too, so only the
 *       admit-all-first pass keeps an earlier target from being uninstalled.
 *
 * THE SITUATION, built here, never read from the ambient DB:
 *   - a non-admin user 949501 (profile 949511: hierarchy1 = 2, test3 = 2);
 *   - hierarchy1 scratch records in matrix_hierarchy_main at explicit ids:
 *     949521 declares the scratch TLD `zzrcdfive` (one dd_ontology node,
 *     `zzrcdfive1`, upserted here), 949522 its own scratch TLD `zzrcdfived`
 *     for the non-admin leg, 949523 the protected `test` TLD, 949524 the
 *     admissible `zzrcdfivw` (R6: listed before 949523 in one door call);
 *   - test3 parent + child (child's test71 parent locator) and a childless
 *     test3 record, created at runtime.
 * Swept after: users/profiles, registry rows, the scratch TLD's nodes, test3
 * records, their TM + activity rows.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { deleteRecord } from '../../src/ai/mcp/tools/records_write.ts';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import {
	deleteTldNodes,
	readDdOntologyRow,
	upsertDdOntologyNode,
} from '../../src/core/db/dd_ontology.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { deleteRecordsThroughDoor } from '../../src/core/section/record/delete_door.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { countRecordActivityRows, sweepRecordActivityRows } from '../helpers/activity_rows.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

registerSessionCleanup();

const EDITOR_ID = 949501;
const EDITOR_NAME = 'zzrcdfive_registry_editor';
const EDITOR_PROFILE = 949511;
const REGISTRY = 'hierarchy1';
const REGISTRY_TABLE = 'matrix_hierarchy_main';
const ADMIN_CASCADE_ID = 949521;
const EDITOR_TARGET_ID = 949522;
const PROTECTED_ID = 949523;
/** R6's first target: an admissible scratch TLD, listed BEFORE the protected one. */
const WHOLE_FIRST_ID = 949524;
const WHOLE_FIRST_TLD = 'zzrcdfivw';
const REGISTRY_IDS = [ADMIN_CASCADE_ID, EDITOR_TARGET_ID, PROTECTED_ID, WHOLE_FIRST_ID];
const SCRATCH_TLD = 'zzrcdfive';
const SCRATCH_NODE = 'zzrcdfive1';
/** The non-admin target's own TLD (a second declarer of SCRATCH_TLD would refuse R2's cascade). */
const EDITOR_TLD = 'zzrcdfived';
const TREE = 'test3';
const PARENT_COMPONENT = 'test71';

let editor: Principal;
let superuser: Principal;
let parentId = 0;
let childId = 0;
let loneId = 0;

/** Insert one row at an EXPLICIT section_id (no counter touch). */
async function insertRow(
	table: string,
	sectionTipo: string,
	sectionId: number,
	columns: Record<string, unknown>,
): Promise<void> {
	const names = ['"section_tipo"', '"section_id"'];
	const placeholders = ['$1', '$2'];
	const params: (string | number)[] = [sectionTipo, sectionId];
	for (const [column, value] of Object.entries(columns)) {
		names.push(`"${column}"`);
		placeholders.push(`$${params.length + 1}::text::jsonb`);
		params.push(encodeForJsonb(value));
	}
	await sql.unsafe(
		`INSERT INTO "${table}" (${names.join(', ')}) VALUES (${placeholders.join(', ')})`,
		params,
	);
}

const yesNo = (componentTipo: string, yes: boolean) => ({
	id: 1,
	type: 'dd151',
	section_id: yes ? 1 : 2,
	section_tipo: 'dd64',
	from_component_tipo: componentTipo,
});

async function mintRegistryRecord(sectionId: number, tld: string): Promise<void> {
	await insertRow(REGISTRY_TABLE, REGISTRY, sectionId, {
		string: { hierarchy6: [{ id: 1, lang: 'lg-nolan', value: tld }] },
	});
}

async function rowExists(table: string, sectionTipo: string, sectionId: number): Promise<boolean> {
	const rows = (await sql.unsafe(
		`SELECT 1 FROM "${table}" WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId],
	)) as unknown[];
	return rows.length > 0;
}

const registryExists = (sectionId: number) => rowExists(REGISTRY_TABLE, REGISTRY, sectionId);
const treeExists = (sectionId: number) => rowExists('matrix_test', TREE, sectionId);

const codeOf = (run: Promise<unknown>) =>
	run.then(
		() => 'served',
		(error: unknown) => (error as { code?: string }).code ?? String(error),
	);

function clearIdentityCaches(): void {
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
}

async function sweepFixture(): Promise<void> {
	await assertTestDatabase('mcp_delete_record_door_native: sweep');
	await deleteMatrixRecord('matrix_users', 'dd128', EDITOR_ID);
	await deleteMatrixRecord('matrix_profiles', 'dd234', EDITOR_PROFILE);
	for (const id of REGISTRY_IDS) {
		await deleteMatrixRecord(REGISTRY_TABLE, REGISTRY, id);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[REGISTRY, id],
		);
	}
	await sweepRecordActivityRows(REGISTRY, REGISTRY_IDS);
	await deleteTldNodes(SCRATCH_TLD);
	await deleteTldNodes(EDITOR_TLD);
	await deleteTldNodes(WHOLE_FIRST_TLD);
	await clearOntologyDerivedCaches();
	clearIdentityCaches();
}

/** dd_core_api.delete as `principal` (the human door, for the twin answer). */
async function humanDelete(principal: Principal, username: string, sectionId: number) {
	const token = createSession(principal.userId, username, principal.isGlobalAdmin);
	const session = getSession(token);
	const rqo = {
		action: 'delete',
		dd_api: 'dd_core_api',
		prevent_lock: true,
		options: {},
		source: {
			section_tipo: REGISTRY,
			tipo: REGISTRY,
			section_id: sectionId,
			delete_mode: 'delete_record',
		},
	} as unknown as Rqo;
	const dispatched = await dispatchRqo(rqo, {
		requestId: 'rcd05_human_delete',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal,
	} as never);
	return dispatched.body as { ok?: boolean; error?: { code?: string } };
}

describe.if(DB_READY)('MCP delete_record — the one record-delete door (RCD-05)', () => {
	beforeAll(async () => {
		await sweepFixture();
		await insertRow('matrix_profiles', 'dd234', EDITOR_PROFILE, {
			string: { dd237: [{ id: 1, lang: 'lg-eng', value: 'zzrcdfive registry editor' }] },
			misc: {
				dd774: [
					{ id: 1, tipo: REGISTRY, section_tipo: REGISTRY, value: 2 },
					{ id: 2, tipo: TREE, section_tipo: TREE, value: 2 },
				],
			},
		});
		await insertRow('matrix_users', 'dd128', EDITOR_ID, {
			string: { dd132: [{ id: 1, lang: 'lg-nolan', value: EDITOR_NAME }] },
			relation: {
				dd131: [yesNo('dd131', true)],
				dd244: [yesNo('dd244', false)],
				dd515: [yesNo('dd515', false)],
				dd1725: [
					{
						id: 1,
						type: 'dd151',
						section_id: EDITOR_PROFILE,
						section_tipo: 'dd234',
						from_component_tipo: 'dd1725',
					},
				],
			},
		});
		await mintRegistryRecord(ADMIN_CASCADE_ID, SCRATCH_TLD);
		await mintRegistryRecord(EDITOR_TARGET_ID, EDITOR_TLD);
		await mintRegistryRecord(PROTECTED_ID, 'test');
		await mintRegistryRecord(WHOLE_FIRST_ID, WHOLE_FIRST_TLD);
		await upsertDdOntologyNode({
			tipo: SCRATCH_NODE,
			model: 'component_input',
			tld: SCRATCH_TLD,
			term: { 'lg-eng': 'RCD-05 scratch node' },
		});
		await clearOntologyDerivedCaches();
		clearIdentityCaches();
		editor = await resolvePrincipal(EDITOR_ID);
		superuser = await resolvePrincipal(-1);

		const { createSectionRecord } = await import('../../src/core/section/record/create_record.ts');
		parentId = await createSectionRecord(TREE, -1);
		childId = await createSectionRecord(TREE, -1);
		loneId = await createSectionRecord(TREE, -1);
		const locator = {
			id: 1,
			type: 'dd47',
			section_id: String(parentId),
			section_tipo: TREE,
			from_component_tipo: PARENT_COMPONENT,
		};
		await sql.unsafe(
			`UPDATE matrix_test
			 SET relation = COALESCE(relation, '{}'::jsonb) || jsonb_build_object($1::text, $2::text::jsonb)
			 WHERE section_tipo = $3 AND section_id = $4`,
			[PARENT_COMPONENT, JSON.stringify([locator]), TREE, childId],
		);
	});

	afterAll(async () => {
		const treeIds = [childId, parentId, loneId].filter((id) => id > 0);
		for (const id of treeIds) await cleanScratchRecord(TREE, id);
		await sweepRecordActivityRows(TREE, treeIds);
		await sweepFixture();
	});

	test('the situation is live (guards every leg)', async () => {
		expect(editor.isGlobalAdmin).toBe(false);
		expect(superuser.isGlobalAdmin).toBe(true);
		for (const id of REGISTRY_IDS) expect(await registryExists(id)).toBe(true);
		expect(await readDdOntologyRow(SCRATCH_NODE)).not.toBeNull();
		expect([await treeExists(parentId), await treeExists(childId)]).toEqual([true, true]);
	});

	test('R1: a non-admin with hierarchy1 at level 2 is refused on BOTH doors — perm.denied, record kept', async () => {
		const human = await humanDelete(editor, EDITOR_NAME, EDITOR_TARGET_ID);
		const mcp = await codeOf(
			deleteRecord(editor, { section_tipo: REGISTRY, section_id: EDITOR_TARGET_ID }),
		);
		expect({
			human: human.error?.code,
			mcp,
			kept: await registryExists(EDITOR_TARGET_ID),
			node: (await readDdOntologyRow(SCRATCH_NODE)) !== null,
		}).toEqual({ human: 'perm.denied', mcp: 'perm.denied', kept: true, node: true });
	});

	test('R3: a registry record declaring the protected `test` TLD is refused even for the superuser', async () => {
		const mcp = await codeOf(
			deleteRecord(superuser, { section_tipo: REGISTRY, section_id: PROTECTED_ID }),
		);
		expect({ mcp, kept: await registryExists(PROTECTED_ID) }).toEqual({
			mcp: 'ontology.teardown_refused',
			kept: true,
		});
	});

	test('R4: a tree parent with children is refused — record.delete_children_refused, row kept', async () => {
		const run = deleteRecord(superuser, { section_tipo: TREE, section_id: parentId });
		const refusal = await run.then(
			() => null,
			(error: unknown) => error as { code?: string; details?: Record<string, unknown> },
		);
		expect({
			code: refusal?.code,
			notDeleted: refusal?.details?.not_deleted,
			kept: await treeExists(parentId),
		}).toEqual({
			code: 'record.delete_children_refused',
			notDeleted: String(parentId),
			kept: true,
		});
	});

	test('R5: a served delete writes its Activity DELETE row', async () => {
		const before = await countRecordActivityRows(TREE, [loneId]);
		const outcome = await deleteRecord(superuser, { section_tipo: TREE, section_id: loneId });
		expect({
			outcome,
			gone: !(await treeExists(loneId)),
			activityAdded: (await countRecordActivityRows(TREE, [loneId])) - before,
		}).toEqual({ outcome: { deleted: [loneId] }, gone: true, activityAdded: 1 });
	});

	test('R6: a multi-target registry delete refuses WHOLE — every cascade admitted before the first runs', async () => {
		const run = deleteRecordsThroughDoor({
			principal: superuser,
			sectionTipo: REGISTRY,
			targets: [WHOLE_FIRST_ID, PROTECTED_ID],
			mode: 'delete_record',
			deleteWithChildren: false,
			clientIp: null,
			revocationReason: 'rcd05 gate',
		});
		expect({
			code: await codeOf(run),
			firstKept: await registryExists(WHOLE_FIRST_ID),
			protectedKept: await registryExists(PROTECTED_ID),
		}).toEqual({ code: 'ontology.teardown_refused', firstKept: true, protectedKept: true });
	});

	// LAST: it tears the scratch TLD down (R1 needs its node alive).
	test('R2: the superuser delete of a registry record CASCADES — the TLD nodes go with the record', async () => {
		const outcome = await deleteRecord(superuser, {
			section_tipo: REGISTRY,
			section_id: ADMIN_CASCADE_ID,
		});
		expect({
			outcome,
			gone: !(await registryExists(ADMIN_CASCADE_ID)),
			node: await readDdOntologyRow(SCRATCH_NODE),
		}).toEqual({ outcome: { deleted: [ADMIN_CASCADE_ID] }, gone: true, node: null });
	});
});
