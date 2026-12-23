/**
 * Permanent regression gate for Dédalo v7.0.0 Security Audit Wave 2:
 *   - SEC7-002 / SEC7-007 / SEC7-011: Time Machine delete-race into writeBirth
 *     and bulk_revert_records undelete enforce ChangedKeysDoor + scope check.
 *   - SEC7-016 / SEC7-023: delete_data on ONTOLOGY_MAIN_SECTIONS refused.
 *   - SEC7-020: dd478 and dd692..dd695 unconditionally read-only on own record
 *     (including restricted global admins).
 *   - SEC7-022: non-admin hierarchy1 editors refused force_to_create and
 *     unowned ontology-only TLD claims.
 *   - SEC7-024: findInverseReferenceWindowBounded rejects negative, non-finite,
 *     fractional and unsafe offsets. A deep offset is answered (every indexation
 *     is reachable) and carries one page: relation_index_hub_bounded_native leg D.
 */

import { describe, expect, test } from 'bun:test';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import { getColumnNameByModel, getModelByTipo } from '../../src/core/ontology/resolver.ts';
import { findInverseReferenceWindowBounded } from '../../src/core/search/search_related.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteRecordsThroughDoor } from '../../src/core/section/record/delete_door.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import type { ChangedKeysDoor } from '../../src/core/section_record/index.ts';
import {
	type Principal,
	resolveOwnUserRecordPermission,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { toolHierarchyGenerateVirtualSection } from '../../tools/tool_hierarchy/server/tool_hierarchy.ts';
import { restoreSection } from '../../tools/tool_time_machine/server/tool_time_machine.ts';
import { sweepActivityRows } from '../helpers/activity_rows.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

function makePrincipal(userId: number, isGlobalAdmin: boolean): Principal {
	return {
		userId,
		isGlobalAdmin,
		isDeveloper: false,
	};
}

describe('SEC7 Wave 2 — Time Machine, self-record, ontology delete, and hub offset ACLs', () => {
	test('SEC7-020: dd478 and dd692..dd695 are unconditionally read-only on own record even for global admins', () => {
		const admin = makePrincipal(42, true);
		const editor = makePrincipal(42, false);
		for (const tipo of ['dd244', 'dd478', 'dd692', 'dd693', 'dd694', 'dd695']) {
			expect(resolveOwnUserRecordPermission(admin, 'dd128', tipo, 42)).toBe(1);
			expect(resolveOwnUserRecordPermission(editor, 'dd128', tipo, 42)).toBe(1);
		}
		// Control: another user's record is untouched by own-record rule.
		expect(resolveOwnUserRecordPermission(admin, 'dd128', 'dd478', 43)).toBeNull();
	});

	// SEC7-011 (the bulk undelete's component door): bulk_revert_cascade_target_scope_native.
	test.if(DB_READY)(
		'SEC7-002/007: a restore whose record was deleted under it asks the component door for what it writes, and its scope',
		async () => {
			await assertTestDatabase('sec7_wave2 SEC7-002');
			const id = await createSectionRecord('test3', -1);
			const table = 'matrix_test';
			try {
				const image = structuredClone((await readMatrixRecord(table, 'test3', id))?.columns);
				const column = getColumnNameByModel((await getModelByTipo('test17')) ?? '') as string;
				const columns = {
					...image,
					[column]: { test17: [{ id: 1, lang: 'lg-eng', value: '<p>zz</p>' }] },
				};
				expect((await deleteSectionRecord('test3', id, -1)).removed).toBe(true);
				// The caller judged the record while it lived; it is gone now: the write is a birth.
				const restore = (door: ChangedKeysDoor, principal: Principal) =>
					restoreSection(columns, 1, 'test3', id, -1, { judgedBy: 'caller' }, door, principal);
				const asked: string[] = [];
				const refusing: ChangedKeysDoor = async (keys) => {
					asked.push(...keys);
					throw new DedaloError('perm.denied', { message: 'zz read-only field' });
				};
				const codeOf = (work: Promise<unknown>) =>
					work.then(
						() => 'restored',
						(error: unknown) => (error as DedaloError).code,
					);
				const root = await resolvePrincipal(-1);
				expect(await codeOf(restore(refusing, root))).toBe('perm.denied');
				expect(asked).toContain('test17');
				expect(await readMatrixRecord(table, 'test3', id)).toBeNull();
				const outsider = makePrincipal(999_999_944, false);
				expect(await codeOf(restore(async () => {}, outsider))).toBe('perm.out_of_scope');
				expect(await readMatrixRecord(table, 'test3', id)).toBeNull();
				// CONTROL: a door that allows and a caller in scope.
				expect(await codeOf(restore(async () => {}, root))).toBe('restored');
			} finally {
				await sweepActivityRows('test3', [id]);
				await cleanScratchRecord('test3', id);
			}
		},
	);

	test.if(DB_READY)(
		'SEC7-016/023: delete_data on a registry section is refused to everyone',
		async () => {
			await assertTestDatabase('sec7_wave2 SEC7-016');
			for (const sectionTipo of ['hierarchy1', 'ontology35']) {
				for (const [principal, code] of [
					[makePrincipal(999_999_945, false), 'perm.denied'],
					[makePrincipal(-1, true), 'request.invalid_options'],
				] as const) {
					const refused = await deleteRecordsThroughDoor({
						principal,
						sectionTipo,
						targets: [999_999_945],
						mode: 'delete_data',
						deleteWithChildren: false,
						clientIp: null,
						revocationReason: 'sec7_wave2 gate',
					}).catch((error: unknown) => error);
					expect({ sectionTipo, code: (refused as DedaloError).code }).toEqual({
						sectionTipo,
						code,
					});
				}
			}
		},
	);

	test.if(DB_READY)(
		'SEC7-022: tool_hierarchy refuses non-admin force_to_create or unowned TLD claim',
		async () => {
			const editor = makePrincipal(999_999_942, false);
			const refused = await toolHierarchyGenerateVirtualSection({
				principal: editor,
				userId: editor.userId,
				options: {
					section_tipo: 'hierarchy1',
					section_id: 999_999_942,
					force_to_create: true,
				},
				background: false,
			} as never).catch((error: unknown) => error);
			expect(refused).toBeInstanceOf(DedaloError);
			expect((refused as DedaloError).code).toBe('perm.denied');

			const refusedUnowned = await toolHierarchyGenerateVirtualSection({
				principal: editor,
				userId: editor.userId,
				options: {
					section_tipo: 'hierarchy1',
					section_id: 999_999_942,
					force_to_create: false,
				},
				background: false,
			} as never).catch((error: unknown) => error);
			expect(refusedUnowned).toBeInstanceOf(DedaloError);
			expect((refusedUnowned as DedaloError).code).toBe('perm.denied');
		},
	);

	test('SEC7-024: findInverseReferenceWindowBounded rejects offsets that are no position', async () => {
		const filter = { section_tipo: 'zzinva', section_id: 1, type: 'dd151' };
		for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, 1e21]) {
			await expect(
				findInverseReferenceWindowBounded(filter, { limit: 10, offset: bad, ownerCap: 100 }),
			).rejects.toThrow();
		}
	});
});
