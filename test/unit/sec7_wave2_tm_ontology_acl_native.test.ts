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
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DedaloError } from '../../src/core/errors/index.ts';
import { findInverseReferenceWindowBounded } from '../../src/core/search/search_related.ts';
import {
	type Principal,
	resolveOwnUserRecordPermission,
} from '../../src/core/security/permissions.ts';
import { toolHierarchyGenerateVirtualSection } from '../../tools/tool_hierarchy/server/tool_hierarchy.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const REPO_ROOT = join(import.meta.dir, '../..');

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

	test('SEC7-002/007/011: persistRecordColumns enforces ChangedKeysDoor on writeBirth fallback and restoreSectionRow re-judges target on insert', () => {
		const rw = readFileSync(join(REPO_ROOT, 'src/core/section_record/record_write.ts'), 'utf8');
		const lockIdx = rw.indexOf('if ((await lockRecordRow(target)) === null)');
		const doorIdx = rw.indexOf(
			'await door?.(await bornComponentKeys(target.sectionTipo, columns));',
			lockIdx,
		);
		const birthIdx = rw.indexOf('writeBirth(target, columns, audit, derived', lockIdx);
		expect(lockIdx).toBeGreaterThan(0);
		expect(doorIdx).toBeGreaterThan(lockIdx);
		expect(birthIdx).toBeGreaterThan(doorIdx);

		const tm = readFileSync(
			join(REPO_ROOT, 'tools/tool_time_machine/server/tool_time_machine.ts'),
			'utf8',
		);
		expect(tm).toContain('const writeMode = await persistRecordColumns(');
		expect(tm).toContain("if (writeMode === 'inserted' && principal !== undefined)");

		const br = readFileSync(
			join(REPO_ROOT, 'tools/tool_time_machine/server/bulk_revert_records.ts'),
			'utf8',
		);
		expect(br).toContain("door: 'tool_time_machine.bulk_revert_process'");
		expect(br).toContain('bornComponentKeys(');
	});

	test('SEC7-016/023: delete_door refuses delete_data on ONTOLOGY_MAIN_SECTIONS', () => {
		const dd = readFileSync(join(REPO_ROOT, 'src/core/section/record/delete_door.ts'), 'utf8');
		expect(dd).toContain("operation: 'delete_data_ontology_main'");
		expect(dd).toContain('if (!ONTOLOGY_MAIN_SECTIONS.has(request.sectionTipo)) return false;');
	});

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
