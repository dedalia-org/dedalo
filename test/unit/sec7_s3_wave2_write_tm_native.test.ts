/**
 * Wave S3-2 regression gate — SEC7-096, 097 and 099..105 (B03_write_tm).
 *
 * The rest of the wave is measured by behaviour, beside its subsystem (RDA-195: this
 * file searched the source text for the fix's own spelling):
 *   098 node_lock_coexistence, advisory_lock_class_tripwire (the two lock classes);
 *   105 duplicate_writable_only_native L (the clone's half);
 *   106 info_observer_native (the stored snapshot is nobody's);
 *   107 observer_observed_data_native 13;
 *   108 observer_subscriptions_native (ORDER DATA SOURCES);
 *   109 observer_refresh_data_native l;
 *   110 temporal_scratch_store (the row cap);
 *   111 wiped_filter_reconcile_native (an id no record can hold);
 *   113 bulk_revert_undo_native (a unit judged by the record's own-user rules).
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareLocators } from '../../src/core/concepts/locator.ts';
import { sqoSchema } from '../../src/core/concepts/sqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	getColumnNameByModel,
	getModelByTipo,
	runtimeModelOfStored,
} from '../../src/core/ontology/resolver.ts';
import {
	clearPrincipalCache,
	resolveOwnUserRecordPermission,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const ROOT = join(import.meta.dir, '../..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('SEC7 S3 Wave 2 — B03_write_tm invariants', () => {
	test('SEC7-096: write_door & getRecordComponentPermission resolve component_alias via resolveDataTipo', () => {
		const perms = read('src/core/security/permissions.ts');
		const fn = perms.slice(perms.indexOf('export async function getRecordComponentPermission'));
		expect(fn).toContain('const effectiveTipo = await resolveDataTipo(componentTipo)');

		const wd = read('src/core/security/write_door.ts');
		expect(wd.split('resolveDataTipo(').length - 1).toBeGreaterThanOrEqual(4);

		// Behavioral: own-record downgrade/upgrade on dd128.
		const nonAdmin = { userId: 999_999_942, isGlobalAdmin: false, isDeveloper: false };
		expect(resolveOwnUserRecordPermission(nonAdmin, 'dd128', 'dd1725', nonAdmin.userId)).toBe(1);
		expect(resolveOwnUserRecordPermission(nonAdmin, 'dd128', 'dd452', nonAdmin.userId)).toBe(2);
		expect(
			resolveOwnUserRecordPermission(nonAdmin, 'dd128', 'dd1725', nonAdmin.userId + 1),
		).toBeNull();
	});

	test('SEC7-097: pruneMatrixIndexes filters pg_namespace/pg_stats to public and uses pgIdent', () => {
		const src = read('src/core/db/db_assets.ts');
		const fn = src.slice(src.indexOf('pruneMatrixIndexes('));
		expect(fn).toContain('JOIN pg_namespace n ON n.oid = t.relnamespace');
		expect(fn).toContain("n.nspname = 'public'");
		expect(fn).toContain("schemaname = 'public'");
		expect(fn).toContain('FROM "public".${pgIdent(table)}');
		expect(fn).toContain('DROP INDEX CONCURRENTLY IF EXISTS "public".${pgIdent(index.name)}');
	});

	test('SEC7-099: compareLocators rejects non-decimal coercions and >2^53 float64 collisions', () => {
		expect(
			compareLocators(
				{ section_tipo: 'test3', section_id: 5 },
				{ section_tipo: 'test3', section_id: '5' },
			),
		).toBe(true);
		expect(
			compareLocators(
				{ section_tipo: 'test3', section_id: 5 },
				{ section_tipo: 'test3', section_id: '0x5' },
			),
		).toBe(false);
		expect(
			compareLocators(
				{ section_tipo: 'test3', section_id: 5 },
				{ section_tipo: 'test3', section_id: '5.0' },
			),
		).toBe(false);
		expect(
			compareLocators(
				{ section_tipo: 'test3', section_id: 5 },
				{ section_tipo: 'test3', section_id: '0b101' },
			),
		).toBe(false);
		expect(
			compareLocators(
				{ section_tipo: 'test3', section_id: 5 },
				{ section_tipo: 'test3', section_id: [5] as unknown as string },
			),
		).toBe(false);
		expect(
			compareLocators(
				{ section_tipo: 'test3', section_id: '9007199254740992' },
				{ section_tipo: 'test3', section_id: '9007199254740993' },
			),
		).toBe(false);
	});

	// SEC7-100 (root's record out of a hop's reach, but for its username) is measured on
	// the statement and the rows: root_user_hidden_tripwire (RDA-190).

	test('SEC7-101 / SEC7-102: conform guards prototype keys & strict int; builder_referenced_by uses canonical int4 regex', () => {
		const conform = read('src/core/search/conform.ts');
		expect(conform).toContain('Object.hasOwn(RELATION_LEAF_FIELDS, field)');
		expect(conform).toContain('Object.hasOwn(LEGACY_FLAT_VARIANTS, name)');
		expect(conform).toContain('/^-?[0-9]+$/.test(value) && fitsInt4Id(Number(value))');

		const refBy = read('src/core/search/builders/builder_referenced_by.ts');
		expect(refBy).toContain("'^(-?[1-9][0-9]*|0)$'");
		expect(refBy).toContain('BETWEEN -2147483648 AND 2147483647');
	});

	test('SEC7-103: ontology/resolver.ts guards plain-object maps against prototype keys', async () => {
		expect(getColumnNameByModel('constructor')).toBeNull();
		expect(getColumnNameByModel('toString')).toBeNull();
		expect(await runtimeModelOfStored('toString', 'constructor')).toBe('constructor');
		expect(await getModelByTipo('constructor')).toBeNull();
	});

	test('SEC7-104: sqoSchema declares fixed_children_filter and sanitizeClientSqo budgets/validates it', () => {
		expect(sqoSchema.shape.fixed_children_filter).toBeDefined();
		const src = read('src/core/concepts/sqo.ts');
		expect(src).toContain('assertReferencedByTree(stripped.fixed_children_filter)');
		expect(src).toContain('assertReferencesTree(stripped.fixed_children_filter)');
	});

	test.if(DB_READY)(
		'SEC7-105: a user relation stored as an object, not a list, grants nothing',
		async () => {
			await assertTestDatabase('sec7_s3_wave2 SEC7-105');
			const userId = 999_999_943;
			const yes = { section_tipo: 'dd64', section_id: 1 };
			const store = (relation: unknown) =>
				sql.unsafe(
					`INSERT INTO matrix_users (section_tipo, section_id, relation)
					 VALUES ('dd128', $1, $2::text::jsonb)
					 ON CONFLICT (section_tipo, section_id) DO UPDATE SET relation = EXCLUDED.relation`,
					[userId, JSON.stringify(relation)],
				);
			try {
				for (const [stored, admin] of [
					[{ dd244: [yes] }, true], // CONTROL: the list form grants
					[{ dd244: { 0: yes } }, false],
					[{ dd244: yes }, false],
				] as const) {
					await store(stored);
					clearPrincipalCache(userId);
					expect((await resolvePrincipal(userId)).isGlobalAdmin).toBe(admin);
				}
			} finally {
				await sql.unsafe(
					`DELETE FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`,
					[userId],
				);
				clearPrincipalCache(userId);
			}
		},
	);
});
