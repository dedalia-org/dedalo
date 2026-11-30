/**
 * GATE — THE CHILDREN REFUSAL HOLDS AT THE DELETE, NOT BEFORE IT (RCX-307;
 * delete_door.ts step 2).
 *
 * The door used to ask `getChildren` as a plain read BEFORE the engine took its
 * `FOR UPDATE` on the parent. A save linking a child takes `FOR KEY SHARE` on the
 * parent (the link-target pre-lock): committing in that window, the delete saw
 * no child, then — once its lock was granted — swept the new child's parent link
 * away with every other inverse reference. The child dropped out of the tree and
 * the delete answered `deleted`.
 *
 * FORCED INTERLEAVE, deterministic: a second connection links the child and
 * holds `FOR KEY SHARE` on the parent, uncommitted; the delete is started and is
 * observed WAITING for that lock (pg_stat_activity), then the link commits. The
 * refusal must see it: parent kept (`notDeleted`), child's link intact.
 * A control without the concurrent link deletes.
 *
 * Fixture: test3 (matrix_test) — test201 component_relation_children, paired to
 * test71 component_relation_parent. Every record made here is removed.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteRecordsThroughDoor } from '../../src/core/section/record/delete_door.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { sweepRecordActivityRows } from '../helpers/activity_rows.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const PARENT_COMPONENT = 'test71';
const made: number[] = [];

async function record(): Promise<number> {
	const id = await createSectionRecord(SECTION, -1);
	made.push(id);
	return id;
}

const parentLink = (parentId: number) =>
	JSON.stringify([
		{
			id: 1,
			type: 'dd47',
			section_id: parentId,
			section_tipo: SECTION,
			from_component_tipo: PARENT_COMPONENT,
		},
	]);

async function deleteParent(parentId: number) {
	return deleteRecordsThroughDoor({
		principal: await resolvePrincipal(-1),
		sectionTipo: SECTION,
		targets: [parentId],
		mode: 'delete_record',
		deleteWithChildren: false,
		clientIp: null,
		revocationReason: 'delete_children_locked_native',
	});
}

/**
 * Wait until a backend is blocked BY THE LINKER (pg_blocking_pids of the
 * linker's pid): the delete's FOR UPDATE on the parent. A database-wide
 * `wait_event_type = 'Lock'` probe was satisfied by any other lane's lock wait.
 */
async function waitForLockWaiter(holderPid: number): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		const rows = (await sql`
			SELECT count(*)::int AS n FROM pg_stat_activity
			WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))
		`) as { n: number }[];
		if ((rows[0]?.n ?? 0) > 0) return;
		await Bun.sleep(50);
	}
	throw new Error('the delete never waited on the parent lock');
}

describe('the children refusal is decided under the delete’s lock', () => {
	afterAll(async () => {
		for (const id of made) await cleanScratchRecord(SECTION, id, TABLE);
		await sweepRecordActivityRows(SECTION, made);
	});

	test('control: a parent with no child is deleted', async () => {
		const parentId = await record();
		const outcome = await deleteParent(parentId);
		expect(outcome.deleted).toEqual([parentId]);
		expect(outcome.notDeleted).toEqual([]);
		// the outcome partitions what was asked: one id in, one verdict out
		expect(outcome.deleted.length + outcome.notDeleted.length).toBe(1);
	});

	test('a child linked while the delete waits is SEEN: the parent is kept, the link survives', async () => {
		const parentId = await record();
		const childId = await record();
		const linker = await sql.reserve();
		let pending: ReturnType<typeof deleteParent> | null = null;
		let committed = false;
		try {
			await linker`BEGIN`;
			const [holder] = (await linker`SELECT pg_backend_pid() AS pid`) as { pid: number }[];
			await linker`SELECT 1 FROM matrix_test WHERE section_tipo = ${SECTION} AND section_id = ${parentId} FOR KEY SHARE`;
			await linker.unsafe(
				`UPDATE ${TABLE}
				 SET relation = COALESCE(relation, '{}'::jsonb) || jsonb_build_object($1::text, $2::text::jsonb)
				 WHERE section_tipo = $3 AND section_id = $4`,
				[PARENT_COMPONENT, parentLink(parentId), SECTION, childId],
			);
			pending = deleteParent(parentId);
			await waitForLockWaiter(Number(holder?.pid));
			await linker`COMMIT`;
			committed = true;
			const outcome = await pending;
			expect(outcome.deleted).toEqual([]);
			expect(outcome.notDeleted).toEqual([parentId]);
			expect(outcome.deleted.length + outcome.notDeleted.length).toBe(1);
		} finally {
			// a failure before COMMIT must not return the connection mid-transaction,
			// nor leave the delete running past the test
			if (!committed) await linker`ROLLBACK`.catch(() => undefined);
			linker.release();
			await pending?.catch(() => undefined);
		}
		expect(await readMatrixRecord(TABLE, SECTION, parentId)).not.toBeNull();
		const child = await readMatrixRecord(TABLE, SECTION, childId);
		const links = (child?.columns.relation as Record<string, { section_id: unknown }[]> | null)?.[
			PARENT_COMPONENT
		];
		expect(links?.map((link) => Number(link.section_id))).toEqual([parentId]);
	});
});
