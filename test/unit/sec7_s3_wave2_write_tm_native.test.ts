/**
 * Wave S3-2 regression gate — SEC7-096..SEC7-111, SEC7-113 (B03_write_tm).
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareLocators } from '../../src/core/concepts/locator.ts';
import { sqoSchema } from '../../src/core/concepts/sqo.ts';
import { getColumnNameByModel, getModelByTipo, runtimeModelOfStored } from '../../src/core/ontology/resolver.ts';

const ROOT = join(import.meta.dir, '../..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('SEC7 S3 Wave 2 — B03_write_tm invariants', () => {
	test('SEC7-096: write_door & getRecordComponentPermission resolve component_alias via resolveDataTipo', () => {
		const perms = read('src/core/security/permissions.ts');
		const fn = perms.slice(perms.indexOf('export async function getRecordComponentPermission'));
		expect(fn).toContain('const effectiveTipo = await resolveDataTipo(componentTipo)');
		expect(fn).toContain('resolveOwnUserRecordPermission(\n\t\tprincipal,\n\t\tsectionTipo,\n\t\teffectiveTipo');

		const wd = read('src/core/security/write_door.ts');
		expect(wd.split('resolveDataTipo(').length - 1).toBeGreaterThanOrEqual(4);
	});

	test('SEC7-097: pruneMatrixIndexes filters pg_namespace/pg_stats to public and uses pgIdent', () => {
		const src = read('src/core/db/db_assets.ts');
		const fn = src.slice(src.indexOf('pruneMatrixIndexes('));
		expect(fn).toContain("JOIN pg_namespace n ON n.oid = t.relnamespace");
		expect(fn).toContain("n.nspname = 'public'");
		expect(fn).toContain("schemaname = 'public'");
		expect(fn).toContain('FROM "public".${pgIdent(table)}');
		expect(fn).toContain('DROP INDEX CONCURRENTLY IF EXISTS "public".${pgIdent(index.name)}');
	});

	test('SEC7-098: acquireNodeLock and acquireValueClaimLock use dedicated 2-int advisory lock classes', () => {
		const src = read('src/core/db/locks.ts');
		expect(src).toContain('NODE_LOCK_CLASS = 17580009');
		expect(src).toContain('VALUE_CLAIM_LOCK_CLASS = 17580010');
		expect(src).not.toContain('pg_advisory_xact_lock(hashtext($1))');
	});

	test('SEC7-099: compareLocators rejects non-decimal coercions and >2^53 float64 collisions', () => {
		expect(compareLocators({ section_tipo: 'rsc1', section_id: 5 }, { section_tipo: 'rsc1', section_id: '5' })).toBe(true);
		expect(compareLocators({ section_tipo: 'rsc1', section_id: 5 }, { section_tipo: 'rsc1', section_id: '0x5' })).toBe(false);
		expect(compareLocators({ section_tipo: 'rsc1', section_id: 5 }, { section_tipo: 'rsc1', section_id: '5.0' })).toBe(false);
		expect(compareLocators({ section_tipo: 'rsc1', section_id: 5 }, { section_tipo: 'rsc1', section_id: '0b101' })).toBe(false);
		expect(
			compareLocators(
				{ section_tipo: 'rsc1', section_id: 5 },
				{ section_tipo: 'rsc1', section_id: [5] as unknown as string },
			),
		).toBe(false);
		expect(
			compareLocators(
				{ section_tipo: 'rsc1', section_id: '9007199254740992' },
				{ section_tipo: 'rsc1', section_id: '9007199254740993' },
			),
		).toBe(false);
	});

	test('SEC7-100: buildPathScope.recordPredicate excludes dd128 section_id <= 0', () => {
		const src = read('src/core/search/sql_assembler.ts');
		const fn = src.slice(src.indexOf('function buildPathScope('), src.indexOf('async function scopedRowsSectionDisjunct'));
		expect(fn).toContain('if (hopSection === config.usersSectionTipo)');
		expect(fn).toContain('parts.push(`${hopAlias}.section_id > 0`)');
	});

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

	test('SEC7-105: duplicate_record drops non-array keys; readUserRelationTargetId checks Array.isArray', () => {
		const dup = read('src/core/section/record/duplicate_record.ts');
		expect(dup).toContain('if (!Array.isArray(stored))');
		const perms = read('src/core/security/permissions.ts');
		expect(perms).toContain('Array.isArray(rows[0]?.items)');
	});

	test('SEC7-106 / SEC7-107 / SEC7-108 / SEC7-109 / SEC7-110 / SEC7-111 / SEC7-113 source invariants', () => {
		const obs = read('src/core/section/record/observers.ts');
		expect(obs).toContain('lang: appConfig.lang.dataLangDefault');
		expect(obs).not.toContain('userId: principal?.userId ?? userId,');

		const observed = read('src/core/section/record/external_laws/observed_data.ts');
		expect(observed).toContain('STRICT_CANONICAL_INT_RE');
		expect(observed).toContain('strictRecordId(locator.section_id)');

		const subs = read('src/core/section/record/observer_subscriptions.ts');
		expect(subs).toContain('Object.hasOwn(DATA_SOURCE_SECTIONS, source)');

		const ledger = read('src/core/section_record/obligation_ledger.ts');
		expect(ledger).toContain('registerCommitAction(() => {\n\t\tmarkSlots(guard, entry);\n\t})');

		const temporal = read('src/core/section/record/temporal_store.ts');
		expect(temporal).toContain('TEMPORAL_SCRATCH_USER_LOCK_CLASS = 17580011');
		expect(temporal).toContain('pg_advisory_xact_lock($1, $2)');

		const wiped = read('src/core/section/record/wiped_filter_reconcile.ts');
		expect(wiped).toContain('Number.isSafeInteger(canonical) || canonical <= 0 || canonical > 2_147_483_647');

		const revert = read('tools/tool_time_machine/server/bulk_revert.ts');
		expect(revert).toContain('getRecordComponentPermission(principal, unit.sectionTipo, tipo, unit.sectionId)');
		expect(revert).toContain('getPermissions(principal, unit.sectionTipo, unit.sectionTipo)) < 1');
	});
});
