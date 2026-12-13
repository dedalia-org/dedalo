/**
 * RCY-166 (RCX-178) — get_coins_by_period walks the period thesaurus over the
 * COMPUTED children, built here through the engine's own parent writes.
 *
 * The widget used to read each term's STORED `relation.hierarchy49`;
 * component_relation_children is derived in v7 (relations/children.ts, "who
 * declares me as parent"), so on v7 data no term below a root was expanded and
 * every coin filed under one was counted under '?'. Its old gate planted a
 * hierarchy49 bag — a shape v7 never writes — and passed.
 *
 * THE SITUATION, ENGINE-BUILT: fresh test3 records (test201 children ↔ test71
 * parent); the tree R → {A → C, B} is written through the children
 * write-through (saveComponentData on test201 — each child's test71 parent
 * link). No hierarchy49 exists anywhere. loadComputedChildren (the widget's
 * walk source, default reader = getChildren) + expandHierarchyChildren then
 * flatten it depth-first with direct-parent stamps.
 *
 * The index is the children engine's own subtree adjacency
 * (relations/children.ts getSubtreeAdjacency — one edge fetch, not one query
 * per term).
 *
 * MUTANTS (red here, recorded in the commits): the walk reading the row's
 * stored relation.hierarchy49 → only [R]; loadComputedChildren answering an
 * empty index → only [R]; childrenKey drifting from subtreeNodeKey → red.
 */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import {
	childrenKey,
	expandHierarchyChildren,
	loadComputedChildren,
	type ThesaurusRow,
} from '../../src/core/components/component_info/widgets/numisdata/get_coins_by_period.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { subtreeNodeKey } from '../../src/core/relations/children.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { resolvePrincipal, SUPERUSER_ID } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { sweepActivityRows } from '../helpers/activity_rows.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const CHILDREN_TIPO = 'test201';

const created: number[] = [];

async function newRecord(): Promise<number> {
	const id = await createSectionRecord(SECTION, SUPERUSER_ID);
	created.push(id);
	return id;
}

/** Make `children` the children of `parent` — the engine's own parent writes. */
async function setChildren(parent: number, children: number[]): Promise<void> {
	const principal = await resolvePrincipal(SUPERUSER_ID);
	const outcome = await saveComponentData({
		componentTipo: CHILDREN_TIPO,
		sectionTipo: SECTION,
		sectionId: parent,
		lang: 'lg-nolan',
		changedData: [
			{
				action: 'set_data',
				id: null,
				value: children.map((id) => ({
					section_tipo: SECTION,
					section_id: id,
					from_component_tipo: CHILDREN_TIPO,
					type: 'dd48',
				})),
			},
		],
		userId: principal.userId,
		principal,
	});
	expect(outcome.ok).toBe(true);
}

beforeAll(async () => {
	await assertTestDatabase('coins_by_period_computed_children_native');
});

afterAll(async () => {
	for (const id of created) await cleanScratchRecord(SECTION, id, TABLE);
	await sweepActivityRows(SECTION, created);
});

test('the period tree below a root is the COMPUTED children (engine-built, no hierarchy49)', async () => {
	const root = await newRecord();
	const a = await newRecord();
	const b = await newRecord();
	const c = await newRecord();
	await setChildren(root, [a, b]);
	await setChildren(a, [c]);

	const tsRows = (await sql.unsafe(
		`SELECT section_id, section_tipo, relation FROM ${TABLE}
		 WHERE section_tipo = $1 AND section_id = ANY($2::int[]) ORDER BY section_id`,
		[SECTION, `{${created.join(',')}}`],
	)) as ThesaurusRow[];
	// the premise: nothing stores the children list
	for (const row of tsRows) expect(row.relation?.hierarchy49).toBeUndefined();
	expect(tsRows.some((row) => (row.relation?.[CHILDREN_TIPO] ?? []).length > 0)).toBe(false);

	// the widget's index key IS the children engine's adjacency key
	expect(childrenKey({ section_tipo: SECTION, section_id: String(a) })).toBe(
		subtreeNodeKey(SECTION, a),
	);
	const rootLocator = { section_tipo: SECTION, section_id: root };
	const index = await loadComputedChildren(tsRows, [rootLocator]);
	const ordered: ThesaurusRow[] = [];
	expandHierarchyChildren(tsRows, rootLocator, null, ordered, index);

	const sorted = (ids: number[]) => [...ids].sort((x, y) => x - y);
	const flattened = ordered.map((row) => Number(row.section_id));
	expect(flattened[0]).toBe(root);
	expect(sorted(flattened)).toEqual(sorted([root, a, b, c]));
	// depth-first: C immediately follows its parent A
	expect(flattened.indexOf(c)).toBe(flattened.indexOf(a) + 1);
	const parentOf = (id: number) =>
		ordered.find((row) => Number(row.section_id) === id)?.parent?.section_id ?? null;
	expect(
		[parentOf(root), parentOf(a), parentOf(b), parentOf(c)].map((p) =>
			p === null ? null : Number(p),
		),
	).toEqual([null, root, root, a]);
}, 60000);
