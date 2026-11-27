/**
 * Children-exist delete refusal (PHP sections::delete :535-593): a
 * delete_record on a record that still has children (computed inverse over
 * the paired component_relation_parent) is SKIPPED — never an orphaned
 * subtree — unless the caller passes options.delete_with_children.
 *
 * ENVELOPE v2 (engineering/ERRORS_SPEC.md §3): the skip is a NON-FATAL CODED
 * FACT on a SUCCESS — `notices:[{code:'record.delete_children_refused',
 * details:{not_deleted}}]` — because what WAS deleted really was deleted and
 * stays the payload. `record.delete_children_refused` is the code the parity
 * reconciler maps the frozen PHP body to (test/parity/normalize.ts).
 *
 * Fixture: the disposable test3 section (matrix_test) — test201 is its
 * component_relation_children, paired to test71 (component_relation_parent).
 * Scratch-write hygiene: every record created here is deleted, TM rows swept.
 *
 * TREE-DOOR leg (twin of the retired live-PHP differential, 2026-11-27): the
 * parent and child are built through the tree's own door (dd_ts_api add_child),
 * so the guard reads the parent locator the engine REALLY wrote, not a
 * hand-stamped one; the refusal, then the child-first unwind, is asserted.
 *
 * @twin-of      test/parity/delete_children_guard_differential.test.ts
 * @twin-status  retired
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getChildrenTipo } from '../../src/core/relations/children.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { countRecordActivityRows, sweepRecordActivityRows } from '../helpers/activity_rows.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

registerSessionCleanup();

const SECTION = 'test3';
const TABLE = 'matrix_test';
const PARENT_COMPONENT = 'test71'; // component_relation_parent of test3

const DB_READY = await sql`SELECT 1`.then(
	() => true,
	() => false,
);
let parentId = 0;
let childId = 0;

interface DeleteBody {
	ok?: boolean;
	data?: unknown;
	notices?: { code: string; details?: Record<string, unknown> }[];
}

async function dispatchDelete(
	sectionId: number,
	deleteMode: 'delete_record' | 'delete_data',
	deleteWithChildren = false,
): Promise<DeleteBody> {
	const token = createSession(-1, 'root', true);
	const session = getSession(token);
	const principal = await resolvePrincipal(-1);
	const context = {
		requestId: 'del_guard_test',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal,
	};
	const rqo = {
		action: 'delete',
		dd_api: 'dd_core_api',
		prevent_lock: true,
		options: deleteWithChildren ? { delete_with_children: true } : {},
		source: {
			section_tipo: SECTION,
			tipo: SECTION,
			section_id: sectionId,
			delete_mode: deleteMode,
		},
	} as unknown as Rqo;
	const dispatched = await dispatchRqo(rqo, context);
	return dispatched.body as DeleteBody;
}

async function rootSession() {
	const token = createSession(-1, 'root', true);
	const session = getSession(token);
	const principal = await resolvePrincipal(-1);
	return {
		requestId: 'del_guard_test',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal,
	};
}

/** dd_ts_api add_child under `parentId` — the tree door; answers the new id. */
async function treeAddChild(parentId: number): Promise<number> {
	const dispatched = await dispatchRqo(
		{
			action: 'add_child',
			dd_api: 'dd_ts_api',
			prevent_lock: true,
			source: { section_tipo: SECTION, section_id: parentId },
		} as unknown as Rqo,
		await rootSession(),
	);
	const body = dispatched.body as { ok?: boolean; data?: unknown };
	expect(body.ok).toBe(true);
	return Number(body.data);
}

async function rowExists(sectionId: number): Promise<boolean> {
	const rows = (await sql.unsafe(
		`SELECT 1 FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId],
	)) as unknown[];
	return rows.length > 0;
}

beforeAll(async () => {
	if (!DB_READY) return;
	const { createSectionRecord } = await import('../../src/core/section/record/create_record.ts');
	parentId = await createSectionRecord(SECTION, -1);
	childId = await createSectionRecord(SECTION, -1);
	// Stamp the child's dd47 parent locator exactly as the parent-save engine
	// stores it (verified against live matrix rows: STRING section_id).
	const locator = {
		id: 1,
		type: 'dd47',
		section_id: String(parentId),
		section_tipo: SECTION,
		from_component_tipo: PARENT_COMPONENT,
	};
	// ::text::jsonb — the Bun.sql jsonb string-param bind trap (write-path law).
	await sql.unsafe(
		`UPDATE ${TABLE}
		 SET relation = COALESCE(relation, '{}'::jsonb) || jsonb_build_object($1::text, $2::text::jsonb)
		 WHERE section_tipo = $3 AND section_id = $4`,
		[PARENT_COMPONENT, JSON.stringify([locator]), SECTION, childId],
	);
});

afterAll(async () => {
	if (!DB_READY) return;
	// Belt-and-braces cleanup: rows (if a phase failed) + TM audit rows.
	for (const id of [childId, parentId]) {
		if (id > 0) {
			await cleanScratchRecord(SECTION, id);
		}
	}
	await sweepRecordActivityRows(
		SECTION,
		[childId, parentId].filter((id) => id > 0),
	);
});

describe.if(DB_READY)('children-exist delete refusal (PHP sections::delete :535-593)', () => {
	test('fixture floor: test3 declares a component_relation_children; flat test2 does not', async () => {
		expect(await getChildrenTipo(SECTION)).toBe('test201');
		expect(await getChildrenTipo('test2')).toBeNull();
	});

	test('delete_record on a parent WITH children is refused: row stays, coded notice', async () => {
		const body = await dispatchDelete(parentId, 'delete_record');
		expect(body.ok).toBe(true); // what was deleted (nothing) is still the payload
		expect(body.data).toEqual([]);
		expect(body.notices?.length).toBe(1);
		expect(body.notices?.[0]?.code).toBe('record.delete_children_refused');
		// The refused id is the code's ONE declared detail (scalar, so ids are joined).
		expect(body.notices?.[0]?.details?.not_deleted).toBe(String(parentId));
		expect(await rowExists(parentId)).toBe(true);
	});

	test('delete_data mode is NOT gated (children present, data still emptied)', async () => {
		const body = await dispatchDelete(parentId, 'delete_data');
		expect(body.notices).toBeUndefined();
		expect((body.data as string[]).length).toBeGreaterThan(0);
		expect(await rowExists(parentId)).toBe(true); // delete_data keeps the row
	});

	test('delete_with_children bypasses the guard (caller accepts the orphaning)', async () => {
		const body = await dispatchDelete(parentId, 'delete_record', true);
		expect(body.notices).toBeUndefined();
		// int-canonical delete result ids (WC-2026-08-10-section-id-int-canonical)
		expect(body.data).toEqual([parentId]);
		expect(await rowExists(parentId)).toBe(false);
	});

	test('a childless record deletes normally through the same path', async () => {
		const body = await dispatchDelete(childId, 'delete_record');
		expect(body.notices).toBeUndefined();
		// int-canonical delete result ids (WC-2026-08-10-section-id-int-canonical)
		expect(body.data).toEqual([childId]);
		expect(await rowExists(childId)).toBe(false);
	});
});

/* --- tree-door subtree (twin of delete_children_guard_differential) -------- */

const tree = { root: 0, parent: 0, child: 0 };

describe.if(DB_READY)('tree-door subtree (twin of delete_children_guard_differential)', () => {
	beforeAll(async () => {
		const { createSectionRecord } = await import('../../src/core/section/record/create_record.ts');
		tree.root = await createSectionRecord(SECTION, -1);
		tree.parent = await treeAddChild(tree.root);
		tree.child = await treeAddChild(tree.parent);
	});

	afterAll(async () => {
		// Fail-loud sweep: rows (if a phase failed) + every TM row of the subtree.
		for (const id of [tree.child, tree.parent, tree.root]) {
			if (id > 0) await cleanScratchRecord(SECTION, id);
		}
		// …and the activity rows the creates, add_child saves and deletes wrote.
		await sweepRecordActivityRows(
			SECTION,
			[tree.child, tree.parent, tree.root].filter((id) => id > 0),
		);
		for (const id of [tree.child, tree.parent, tree.root]) {
			if (id > 0) expect(await rowExists(id)).toBe(false);
		}
		const ids = [tree.child, tree.parent, tree.root].filter((id) => id > 0);
		expect(
			await countRecordActivityRows(SECTION, ids),
			'activity rows of the subtree survive',
		).toBe(0);
	});

	test('floor: add_child minted both ids and the child names the parent through test71', async () => {
		expect(tree.parent).toBeGreaterThan(0);
		expect(tree.child).toBeGreaterThan(0);
		expect(tree.child).not.toBe(tree.parent);
		const rows = (await sql.unsafe(
			`SELECT relation->$1 AS parents FROM ${TABLE} WHERE section_tipo = $2 AND section_id = $3`,
			[PARENT_COMPONENT, SECTION, tree.child],
		)) as { parents: { section_tipo: string; section_id: string | number }[] | null }[];
		const parents = rows[0]?.parents ?? [];
		expect(
			parents.some(
				(locator) =>
					locator.section_tipo === SECTION && String(locator.section_id) === String(tree.parent),
			),
		).toBe(true);
	});

	test('delete_record on the tree parent is refused: row stays, one coded notice', async () => {
		const body = await dispatchDelete(tree.parent, 'delete_record');
		expect(body.ok).toBe(true);
		expect(body.data).toEqual([]);
		expect(body.notices?.length).toBe(1);
		expect(body.notices?.[0]?.code).toBe('record.delete_children_refused');
		expect(String(body.notices?.[0]?.details?.not_deleted).split(',')).toContain(
			String(tree.parent),
		);
		expect(await rowExists(tree.parent)).toBe(true);
	});

	test('child-first unwind: the child, then the now-childless parent, delete normally', async () => {
		const child = await dispatchDelete(tree.child, 'delete_record');
		expect(child.notices).toBeUndefined();
		expect(child.data).toEqual([tree.child]);
		const parent = await dispatchDelete(tree.parent, 'delete_record');
		expect(parent.notices).toBeUndefined();
		expect(parent.data).toEqual([tree.parent]);
		expect(await rowExists(tree.child)).toBe(false);
		expect(await rowExists(tree.parent)).toBe(false);
	});
});
