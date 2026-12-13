/**
 * RCY-163 — a GLOBAL ADMIN's own dd478 allow-list binds every per-record door,
 * not only the list (WC-2026-08-12-filter-records-enforced: "applies to global
 * admins too").
 *
 * CLASS: the assembler applies the dd478 clause to every principal
 * (sql_assembler.ts buildUserRecordsFilter has no admin arm), while each
 * per-record scope door answered `true` for a global admin BEFORE any leg — so
 * the same admin's list showed record 1 only and get_data / related panels /
 * locator resolution / host gates / the frontier / the dataframe delete door
 * served record 2. Every door's admin arm now asks ONE predicate
 * (security/filter_records.ts globalAdminAllowList: the same list, the same
 * membership), so the per-record answer equals the list answer.
 *
 * Situation: the ACL identity fixture's global admin (level 3 on test3) with a
 * dd478 datum naming test3 → [IN_LIST]; two scratch test3 records built here;
 * CONTROL: an admin with no datum reaches both. Swept in afterAll.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { applyDataframeDeletePolicy } from '../../src/core/relations/dataframe.ts';
import { currentRecordWithholding } from '../../src/core/relations/relation_core.ts';
import { clearUserFilterRecordsCache } from '../../src/core/security/filter_records.ts';
import { frontierRecordAllowed } from '../../src/core/security/frontier_scope.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	assertHostRecordsInScope,
	filterLocatorsInScope,
	principalCanAccessRecord,
	scopeRecords,
} from '../../src/core/security/record_scope.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	ACL_ADMIN_USER_ID,
	ACL_GRANTED_SECTION,
	clearAclIdentityCaches,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';

const SECTION = ACL_GRANTED_SECTION;
const IN_LIST = 9301801;
const OUT_OF_LIST = 9301802;
/** An admin with NO dd478 datum (no user row at all): unrestricted. */
const CONTROL: Principal = { userId: 9301899, isGlobalAdmin: true, isDeveloper: false };

let table = 'matrix_test';
let restricted: Principal;

const at = (sectionId: number) => ({ section_tipo: SECTION, section_id: sectionId });

async function sweepRecords(): Promise<void> {
	await assertTestDatabase('admin_allow_list_doors sweep');
	await sql.unsafe(
		`DELETE FROM "${table}" WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
		[SECTION, [IN_LIST, OUT_OF_LIST]],
	);
}

describe.if(DB_READY)('RCY-163 — a global admin’s dd478 binds every per-record door', () => {
	beforeAll(async () => {
		await assertTestDatabase('admin_allow_list_doors');
		await installAclIdentityFixture();
		table = (await getMatrixTableFromTipo(SECTION)) ?? table;
		await sweepRecords();
		for (const id of [IN_LIST, OUT_OF_LIST]) {
			await sql.unsafe(
				`INSERT INTO "${table}" (section_tipo, section_id, string) VALUES ($1, $2, $3::text::jsonb)`,
				[SECTION, id, encodeForJsonb({})],
			);
		}
		await sql.unsafe(
			`UPDATE matrix_users SET misc = COALESCE(misc, '{}'::jsonb) || $2::text::jsonb
			 WHERE section_tipo = 'dd128' AND section_id = $1`,
			[ACL_ADMIN_USER_ID, encodeForJsonb({ dd478: [{ id: 1, tipo: SECTION, value: [IN_LIST] }] })],
		);
		clearUserFilterRecordsCache();
		clearAclIdentityCaches();
		restricted = await resolvePrincipal(ACL_ADMIN_USER_ID);
	});

	afterAll(async () => {
		await sweepRecords();
		await removeAclIdentityFixture();
		clearUserFilterRecordsCache();
	});

	test('the situation: a global admin whose LIST shows only the allowed record', async () => {
		expect(restricted.isGlobalAdmin).toBe(true);
		const listed = async (principal: Principal) => {
			const query = await buildSearchSql(
				{
					section_tipo: [SECTION],
					filter_by_locators: [at(IN_LIST), at(OUT_OF_LIST)],
					limit: 10,
				},
				{ principal },
			);
			const rows = (await sql.unsafe(query.sql, query.params as never)) as {
				section_id: number;
			}[];
			return rows.map((row) => Number(row.section_id)).sort((a, b) => a - b);
		};
		expect(await listed(restricted)).toEqual([IN_LIST]);
		expect(await listed(CONTROL)).toEqual([IN_LIST, OUT_OF_LIST]);
	});

	test('principalCanAccessRecord + filterLocatorsInScope answer what the list answers', async () => {
		expect(await principalCanAccessRecord(SECTION, IN_LIST, restricted)).toBe(true);
		expect(await principalCanAccessRecord(SECTION, OUT_OF_LIST, restricted)).toBe(false);
		expect(await principalCanAccessRecord(SECTION, OUT_OF_LIST, CONTROL)).toBe(true);
		const locators = [at(IN_LIST), at(OUT_OF_LIST)];
		expect(await filterLocatorsInScope(locators, restricted, 'dd128')).toEqual([at(IN_LIST)]);
		expect(await filterLocatorsInScope(locators, CONTROL, 'dd128')).toEqual(locators);
	});

	test('scopeRecords — the list, the one-section and the row-set shapes', async () => {
		const hits = [at(IN_LIST), at(OUT_OF_LIST)];
		expect(await scopeRecords(restricted, hits)).toEqual([at(IN_LIST)]);
		expect(await scopeRecords(CONTROL, hits)).toEqual(hits);
		expect(await scopeRecords(restricted, SECTION, [IN_LIST, OUT_OF_LIST])).toEqual([IN_LIST]);
		const rows = {
			sql: `SELECT v.section_tipo, v.section_id FROM (VALUES ($1::text, $2::int), ($1::text, $3::int)) AS v(section_tipo, section_id)`,
			params: [SECTION, IN_LIST, OUT_OF_LIST],
		};
		const idsOf = async (principal: Principal) => {
			const scoped = await scopeRecords(principal, rows);
			const out = (await sql.unsafe(scoped.sql, scoped.params as never)) as {
				section_id: number;
			}[];
			return out.map((row) => Number(row.section_id)).sort((a, b) => a - b);
		};
		expect(await idsOf(restricted)).toEqual([IN_LIST]);
		expect(await idsOf(CONTROL)).toEqual([IN_LIST, OUT_OF_LIST]);
	});

	test('the host gate and the frontier refuse the record outside the list', async () => {
		const refused = await assertHostRecordsInScope(restricted, [at(OUT_OF_LIST)], 'rcy163').then(
			() => 'admitted',
			(error: { code?: string }) => error.code,
		);
		expect(refused).toBe('perm.denied');
		await assertHostRecordsInScope(restricted, [at(IN_LIST)], 'rcy163');
		await assertHostRecordsInScope(CONTROL, [at(OUT_OF_LIST)], 'rcy163');
		const scope = (principal: Principal) => ({ principal, surface: 'test', door: 'rcy163' });
		expect(await frontierRecordAllowed(scope(restricted) as never, SECTION, OUT_OF_LIST)).toBe(
			false,
		);
		expect(await frontierRecordAllowed(scope(restricted) as never, SECTION, IN_LIST)).toBe(true);
		expect(await frontierRecordAllowed(scope(CONTROL) as never, SECTION, OUT_OF_LIST)).toBe(true);
	});

	test('inverse withholding: the record outside the list is withheld', async () => {
		const withheldFor = (principal: Principal) =>
			runWithRequestContext(
				{ principal, session: null, requestId: 'rcy163', clientIp: '127.0.0.1' },
				async () => {
					const withholding = await currentRecordWithholding();
					if (withholding === undefined) return 'unscoped';
					return [...(await withholding([at(IN_LIST), at(OUT_OF_LIST)] as never))].length;
				},
			);
		expect(await withheldFor(restricted)).toBe(1);
		expect(await withheldFor(CONTROL)).toBe('unscoped');
	});

	test('the dataframe delete_target door refuses a target outside the list (nothing runs)', async () => {
		const ROLLBACK = new Error('rollback');
		const attempt = (id: number) =>
			withTransaction(async () => {
				await applyDataframeDeletePolicy('delete_target', [at(id)], ACL_ADMIN_USER_ID);
				throw ROLLBACK; // the wipe is a commit action: rolled back, never runs
			}).then(
				() => 'committed',
				(error: { code?: string }) => (error === ROLLBACK ? 'admitted' : error.code),
			);
		expect(await attempt(OUT_OF_LIST)).toBe('perm.denied');
		expect(await attempt(IN_LIST)).toBe('admitted');
		const kept = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${table}" WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
			[SECTION, [IN_LIST, OUT_OF_LIST]],
		)) as { n: number }[];
		expect(kept[0]?.n).toBe(2);
	});
});
