/**
 * GATE — EVERY DIRECT CALLER OF A RECORD-DELETE ENGINE IS CLASSIFIED (RCX-143;
 * WC-2026-11-28-record-delete-one-door).
 *
 * `delete_door.ts` is the ONE orchestration for deleting named records: the
 * registry-cascade rule, the children refusal under the engine's lock, the
 * Activity DELETE row, the security-cache drop and the revocation seam. The bulk
 * revert's D2 delete called the bare engine — a third door that skipped all of it.
 *
 * TOTAL BY DERIVATION: the callers (`file#declaration`) of the two engines are
 * derived on every run from the import-resolved call graph of the write-path
 * corpus (test/helpers/matrix_writer_closure.ts); a string mention is no edge.
 * A caller with no row is red; a row whose caller vanished is red. Outside the
 * door itself, every row says why that caller is not a door for named records.
 */

import { describe, expect, test } from 'bun:test';
import { buildWriterClosure } from '../helpers/matrix_writer_closure.ts';

const DELETE_RECORD = 'src/core/section/record/delete_record.ts#deleteSectionRecord';
const DELETE_DATA = 'src/core/section/record/delete_record.ts#deleteSectionData';
const DOOR = 'src/core/section/record/delete_door.ts';

/** Permitted direct callers per engine, each with its reason. */
const CENSUS: Record<string, Record<string, string>> = {
	[DELETE_RECORD]: {
		[`${DOOR}#cascadeRegistryRecords`]:
			'THE DOOR, step 1: the TLD-uninstall cascade, global admin only, all targets in one transaction.',
		[`${DOOR}#deleteOneAndAudit`]:
			'THE DOOR, step 3: the engine with the locked children refusal, then the Activity DELETE row.',
		'tools/tool_hierarchy/server/tool_hierarchy.ts#toolHierarchyGenerateVirtualSection':
			"Force rebuild (force_to_create) of an OWNED hierarchy: rebuildHierarchy's teardown callback, the ontology cascade itself (hierarchy-kinds rule: owned case 1 only), never a delete of records a user named.",
		'src/core/test_data/synthetic_hierarchy_fixture.ts#dropSyntheticHierarchies':
			'suite fixture teardown on the marked suite database (assertTestDatabase): no user, no Activity, no session to revoke.',
	},
	[DELETE_DATA]: {
		[`${DOOR}#deleteOneAndAudit`]:
			'THE DOOR, step 3 in delete_data mode: the engine, then the Activity DELETE row.',
		'src/core/relations/dataframe.ts#deleteDataframeTargets':
			"the dataframe cascade's soft wipe of a frame target (delete_target policy): a consequence of the owning save, inside its transaction, audited by its TM rows and role-4 twin — never a named-record delete.",
	},
};

const closure = buildWriterClosure();

function callersOf(primitive: string): string[] {
	const callers: string[] = [];
	for (const key of closure.bodies.keys()) {
		if (key !== primitive && closure.edgesOf(key).has(primitive)) callers.push(key);
	}
	return callers.sort();
}

describe('the record-delete engine census is TOTAL', () => {
	test('both engines are real declarations and the derivation is not silently empty', () => {
		for (const primitive of Object.keys(CENSUS)) {
			expect(closure.bodies.has(primitive), `${primitive} is not a declaration`).toBe(true);
		}
		expect(callersOf(DELETE_RECORD)).toContain(`${DOOR}#deleteOneAndAudit`);
	});

	test('every derived caller has a row, and every row still calls (no stale rows)', () => {
		for (const [primitive, rows] of Object.entries(CENSUS)) {
			expect(
				callersOf(primitive),
				`${primitive}: classify a new caller or route it through ${DOOR}`,
			).toEqual(Object.keys(rows).sort());
		}
	});

	test('no tool server calls an engine: tools delete through the door', () => {
		const offenders = Object.keys(CENSUS)
			.flatMap(callersOf)
			.filter((caller) => caller.startsWith('tools/') && !caller.includes('tool_hierarchy/'));
		expect(offenders).toEqual([]);
	});

	test('every row carries a real reason', () => {
		for (const rows of Object.values(CENSUS)) {
			for (const [caller, reason] of Object.entries(rows)) {
				expect(reason.length, `${caller}: the reason is too short`).toBeGreaterThan(60);
			}
		}
	});
});
