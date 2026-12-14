/**
 * RCY-167 — the children write-through's id-less unlink is a REPLACE built
 * under the child's row lock.
 *
 * A child X carrying a PHP-era id-less dd47 link to host A is unlinked by a
 * `set_data` of the links that stay (relations/children_write.ts unlinkChild).
 * That array used to be built from an UNLOCKED read; a parent-link edit on X
 * committed between the read and the nested save's own row lock — a tree move
 * B → C locks B and C, never A — was silently overwritten (X back under B, the
 * C link gone, both saves ok). saveRelationChildren now locks every child row
 * it rewrites (lockChildRows) BEFORE reading any of them.
 *
 * THE INTERLEAVE: a competing transaction takes X's row lock and moves X's
 * other parent B → C, and holds it open; the children save (clear on A) starts;
 * the competitor commits once the save provably WAITS on its lock
 * (pg_blocking_pids — Postgres is the clock, never a sleep). Locked-before-read, the save waits and
 * replaces from [A, C] → [C]. Read-before-lock, it read [A, B] and replaced
 * with [B].
 *
 * MUTANT (red here, recorded in the commit): lockChildRows call removed from
 * saveRelationChildren → X ends with the B link (lost update).
 *
 * SITUATION: fresh test3 records (test201 children ↔ test71 parent), links
 * seeded by direct SQL; every record swept in afterAll.
 */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { getChildren } from '../../src/core/relations/children.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import {
	type SaveResult,
	saveComponentData,
} from '../../src/core/section/record/save_component.ts';
import { resolvePrincipal, SUPERUSER_ID } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { sweepActivityRows } from '../helpers/activity_rows.ts';
import { waitUntilBlockedBy } from '../helpers/lock_wait.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const CHILDREN_TIPO = 'test201';
const PARENT_TIPO = 'test71';

const created: number[] = [];

async function newRecord(): Promise<number> {
	const id = await createSectionRecord(SECTION, SUPERUSER_ID);
	created.push(id);
	return id;
}

function link(parentId: number, id?: number): Record<string, unknown> {
	return {
		...(id === undefined ? {} : { id }),
		type: 'dd47',
		section_id: parentId,
		section_tipo: SECTION,
		from_component_tipo: PARENT_TIPO,
	};
}

const SET_PARENT_KEY = `UPDATE ${TABLE}
	SET relation = jsonb_set(COALESCE(relation, '{}'::jsonb), ARRAY['${PARENT_TIPO}'], $3::text::jsonb)
	WHERE section_tipo = $1 AND section_id = $2`;

async function linksOf(id: number): Promise<Record<string, unknown>[]> {
	const rows = (await sql.unsafe(
		`SELECT relation->'${PARENT_TIPO}' AS links FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, id],
	)) as { links: Record<string, unknown>[] | null }[];
	return rows[0]?.links ?? [];
}

beforeAll(async () => {
	await assertTestDatabase('children_unlink_lock_native');
});

afterAll(async () => {
	for (const id of created) await cleanScratchRecord(SECTION, id, TABLE);
	await sweepActivityRows(SECTION, created);
});

test('a parent-key move committed while the id-less unlink runs is NOT lost', async () => {
	const hostA = await newRecord();
	const parentB = await newRecord();
	const parentC = await newRecord();
	const child = await newRecord();
	await sql.unsafe(SET_PARENT_KEY, [
		SECTION,
		child,
		JSON.stringify([link(hostA), link(parentB, 3)]),
	]);
	// anti-vacuity: X IS a child of A before the clear (the floor the `[]` verdict reads against)
	const before = await getChildren(hostA, SECTION, CHILDREN_TIPO);
	expect(before).toHaveLength(1);
	expect(before.map((c) => Number(c.section_id))).toEqual([child]);

	// The competitor: X's row lock, X moved B → C, held open (raw SQL on its own
	// connection — the instrument must not depend on the engine under test).
	const competitor = await sql.reserve();
	let committed = false;
	let clearing: Promise<SaveResult> | null = null;
	let outcome: SaveResult;
	try {
		await competitor`BEGIN`;
		const [holder] = (await competitor`SELECT pg_backend_pid() AS pid`) as { pid: number }[];
		await competitor.unsafe(
			`SELECT section_id FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2 FOR NO KEY UPDATE`,
			[SECTION, child],
		);
		await competitor.unsafe(SET_PARENT_KEY, [
			SECTION,
			child,
			JSON.stringify([link(hostA), link(parentC, 4)]),
		]);

		const principal = await resolvePrincipal(SUPERUSER_ID);
		clearing = saveComponentData({
			componentTipo: CHILDREN_TIPO,
			sectionTipo: SECTION,
			sectionId: hostA,
			lang: 'lg-nolan',
			changedData: [{ action: 'clear', id: null, value: null }],
			userId: principal.userId,
			principal,
		});
		// The interleave HAPPENED: the save waits on the competitor's row lock
		// (fixed: before its first read of X; pre-fix: after it, at the nested save).
		expect(await waitUntilBlockedBy(Number(holder?.pid), 1, 20000)).toBe(true);
		await competitor`COMMIT`;
		committed = true;
		outcome = await clearing;
	} finally {
		if (!committed) await competitor`ROLLBACK`.catch(() => undefined);
		competitor.release();
		await clearing?.catch(() => undefined);
	}

	expect(outcome.ok).toBe(true);
	expect(await getChildren(hostA, SECTION, CHILDREN_TIPO)).toEqual([]);
	// The move survives: A is gone, C (the competitor's) stays — never the stale B.
	const links = await linksOf(child);
	expect(links.map((item) => Number(item.section_id))).toEqual([parentC]);
	expect(links[0]).toMatchObject({ id: 4, type: 'dd47' });
}, 60000);
