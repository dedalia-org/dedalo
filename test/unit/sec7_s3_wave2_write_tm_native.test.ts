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
import { compareLocators } from '../../src/core/concepts/locator.ts';
import { SCALAR_BOUNDS } from '../../src/core/concepts/scalar_bounds.ts';
import { MAX_REFERENCED_BY_DEPTH, sanitizeClientSqo } from '../../src/core/concepts/sqo.ts';
import { pruneMatrixIndexes } from '../../src/core/db/db_assets.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import {
	getColumnNameByModel,
	getModelByTipo,
	runtimeModelOfStored,
} from '../../src/core/ontology/resolver.ts';
import { storedLocatorExpansionSql } from '../../src/core/search/builders/builder_referenced_by.ts';
import { buildSearchSql } from '../../src/core/search/sql_assembler.ts';
import {
	clearPrincipalCache,
	getRecordComponentPermission,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { authorizeRecordAccess } from '../../src/core/security/write_door.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const PROFILE_ALIAS = 'zzswtm1';
const NAME_ALIAS = 'zzswtm2';
/** Aliases of the account's own profile (dd1725) and name (dd452) components. */
const ALIASES = situation({
	name: 'aliases of guarded account components',
	tld: 'zzswtm',
	nodes: [
		{
			tipo: PROFILE_ALIAS,
			parent: 'test1',
			model: 'component_alias',
			properties: { alias_of: 'dd1725' },
		},
		{
			tipo: NAME_ALIAS,
			parent: 'test1',
			model: 'component_alias',
			properties: { alias_of: 'dd452' },
		},
	],
});

describe('SEC7 S3 Wave 2 — B03_write_tm invariants', () => {
	test.if(DB_READY)(
		'SEC7-096: an alias of a guarded account component is judged as that component',
		async () => {
			await assertTestDatabase('sec7_s3_wave2 SEC7-096');
			const owner = { userId: 999_999_942, isGlobalAdmin: false, isDeveloper: false };
			const own = { section_tipo: 'dd128', section_id: owner.userId };
			const write = (component_tipo: string, section_id: number) =>
				authorizeRecordAccess(
					owner,
					{ ...own, component_tipo, section_id },
					{ mode: 'write', level: 2, door: 'sec7_s3_wave2', sectionFloor: 2 },
				).then(
					() => 'served',
					(error: { code?: string }) => error.code,
				);
			await ensureSituation(ALIASES);
			await sql.unsafe(
				`INSERT INTO matrix_users (section_tipo, section_id, relation) VALUES ('dd128', $1, '{}'::jsonb)`,
				[owner.userId],
			);
			try {
				const level = (tipo: string, id: number) =>
					getRecordComponentPermission(owner, 'dd128', tipo, id);
				expect({
					// the own profile: read-only, by its tipo and by its alias
					profile: await level('dd1725', owner.userId),
					profileAlias: await level(PROFILE_ALIAS, owner.userId),
					// the own name: editable, by its tipo and by its alias
					nameAlias: await level(NAME_ALIAS, owner.userId),
					// someone else's record: nothing of the own-record rule
					otherProfile: await level(PROFILE_ALIAS, owner.userId + 1),
					otherName: await level(NAME_ALIAS, owner.userId + 1),
					writeProfileAlias: await write(PROFILE_ALIAS, owner.userId),
					writeName: await write('dd452', owner.userId),
					writeNameAlias: await write(NAME_ALIAS, owner.userId),
					writeOtherName: await write(NAME_ALIAS, owner.userId + 1),
				}).toEqual({
					profile: 1,
					profileAlias: 1,
					nameAlias: 2,
					otherProfile: 0,
					otherName: 0,
					writeProfileAlias: 'perm.denied',
					writeName: 'served',
					writeNameAlias: 'served',
					writeOtherName: 'perm.denied',
				});
			} finally {
				await sql.unsafe(
					`DELETE FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`,
					[owner.userId],
				);
				expect(await dropSituation(ALIASES)).toBe(0);
			}
		},
	);

	test.if(DB_READY)(
		'SEC7-097: a same-named table of another schema is not judged by the index prune',
		async () => {
			await assertTestDatabase('sec7_s3_wave2 SEC7-097');
			const schema = `zzswtm_${process.pid}`;
			const foreign = `${schema}_foreign_idx`;
			const names = async () => {
				const report = await pruneMatrixIndexes('matrix_activity', { dryRun: true });
				return JSON.stringify([report?.dropped, report?.review]);
			};
			const before = await names();
			await sql.unsafe(`CREATE SCHEMA "${schema}"`, []);
			try {
				await sql.unsafe(
					`CREATE TABLE "${schema}"."matrix_activity" (id int, section_tipo text)`,
					[],
				);
				await sql.unsafe(
					`CREATE INDEX "${foreign}" ON "${schema}"."matrix_activity" (section_tipo, id)`,
					[],
				);
				const after = await names();
				expect(after).not.toContain(foreign);
				expect(after).toBe(before);
			} finally {
				await sql.unsafe(`DROP TABLE IF EXISTS "${schema}"."matrix_activity"`, []);
				await sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}"`, []);
			}
		},
		30_000,
	);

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

	test.if(DB_READY)(
		'SEC7-101: a relation leaf refuses inherited names and a non-decimal id',
		async () => {
			const refusal = (leaf: Record<string, unknown>) =>
				buildSearchSql(
					sanitizeClientSqo({
						section_tipo: ['test3'],
						limit: 1,
						filter: {
							$and: [
								{
									path: [
										{
											section_tipo: 'test3',
											component_tipo: 'test80',
											model: 'component_portal',
											name: 'portal',
										},
									],
									...leaf,
								},
							],
						},
					}),
				).then(
					() => 'served',
					(error: { code?: string }) => error.code,
				);
			const relation = (q: Record<string, unknown>) =>
				refusal({ format: 'relation', q: { section_tipo: 'test3', ...q } });
			const legacy = (use_function: string, q: string) =>
				refusal({ format: 'function', use_function, q });
			expect({
				control: await relation({ section_id: 5 }),
				constructor: await relation({ constructor: 'x' }),
				toString: await relation({ toString: 'x' }),
				hexId: await relation({ section_id: '0x5' }),
				legacyControl: await legacy('relations_flat_st_si', 'test3_5'),
				legacyConstructor: await legacy('constructor', 'x'),
				legacyToString: await legacy('toString', 'test3_5'),
				legacyHexId: await legacy('relations_flat_st_si', 'test3_0x5'),
			}).toEqual({
				control: 'served',
				constructor: 'search.invalid_sqo',
				toString: 'search.invalid_sqo',
				hexId: 'search.invalid_sqo',
				legacyControl: 'served',
				legacyConstructor: 'search.invalid_sqo',
				legacyToString: 'search.invalid_sqo',
				legacyHexId: 'search.invalid_sqo',
			});
		},
	);

	test.if(DB_READY)(
		'SEC7-102: a stored id that is no canonical int4 addresses no record',
		async () => {
			const ids = ['5', 7, '-3', '0', '05', '-05', '99999999999', '5.0', '0x5', ' 5', 'Q42', null];
			const relation = {
				test80: ids.map((section_id) => ({ section_tipo: 'test3', section_id })),
			};
			const rows = (await sql.unsafe(
				`SELECT target_section_id FROM (${storedLocatorExpansionSql(
					`SELECT 'test3'::text AS section_tipo, 1 AS section_id, $1::text::jsonb AS relation`,
					0,
				)}) AS expanded`,
				[JSON.stringify(relation)],
			)) as { target_section_id: number | null }[];
			expect(rows.map((row) => row.target_section_id)).toEqual([
				5,
				7,
				-3,
				0,
				...ids.slice(4).map(() => null),
			]);
		},
	);

	test('SEC7-103: ontology/resolver.ts guards plain-object maps against prototype keys', async () => {
		expect(getColumnNameByModel('constructor')).toBeNull();
		expect(getColumnNameByModel('toString')).toBeNull();
		expect(await runtimeModelOfStored('toString', 'constructor')).toBe('constructor');
		expect(await getModelByTipo('constructor')).toBeNull();
	});

	test('SEC7-104: fixed_children_filter passes the same gate as filter, and shares its term budget', () => {
		const answer = (part: Record<string, unknown>) => {
			try {
				return sanitizeClientSqo({ section_tipo: ['test3'], ...part });
			} catch (error) {
				return error instanceof DedaloError ? error.code : error;
			}
		};
		const leaf = (q: string) => ({
			q,
			path: [{ section_tipo: 'test3', component_tipo: 'test52' }],
		});
		const pin = { section_tipo: 'test3', section_id: 1 };
		const nested = (depth: number): Record<string, unknown> => ({
			$and: [
				{
					referenced_by: {
						section_tipo: ['test3'],
						...(depth > 1 ? { filter: nested(depth - 1) } : {}),
					},
				},
			],
		});
		const refused: [Record<string, unknown>, string][] = [
			[{ $and: [{ referenced_by: {} }] }, 'request.invalid_options'],
			[nested(MAX_REFERENCED_BY_DEPTH + 1), 'request.invalid_options'],
			[{ $and: [{ references: { locators: [] } }] }, 'request.invalid_options'],
			[
				{ $and: [{ references: { locators: [{ ...pin, type: 'dd151' }] } }] },
				'request.invalid_options',
			],
			[{ $and: [leaf('a')], $or: [leaf('b')] }, 'search.invalid_sqo'],
		];
		for (const [filter, code] of refused) {
			expect(answer({ filter }), `filter ${JSON.stringify(filter)}`).toBe(code);
			expect(answer({ fixed_children_filter: filter }), JSON.stringify(filter)).toBe(code);
		}
		for (const filter of [
			{ $and: [leaf('a')] },
			nested(MAX_REFERENCED_BY_DEPTH),
			{ $and: [{ references: { locators: [pin] } }] },
		]) {
			expect(answer({ fixed_children_filter: filter })).toMatchObject({
				fixed_children_filter: filter,
			});
		}
		// The budget is one for the search, not one per tree.
		const terms = (count: number) => ({ $or: Array.from({ length: count }, () => leaf('a')) });
		const half = SCALAR_BOUNDS.searchTermsPerSqo / 2;
		expect(answer({ filter: terms(half), fixed_children_filter: terms(half) })).toHaveProperty(
			'fixed_children_filter',
		);
		expect(answer({ filter: terms(half), fixed_children_filter: terms(half + 1) })).toBe(
			'search.invalid_sqo',
		);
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
