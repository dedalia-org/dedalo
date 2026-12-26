/**
 * Permanent regression gate for Dédalo v7.0.0 Security Audit Wave 2:
 *   - SEC7-002 / SEC7-007 / SEC7-011: Time Machine delete-race into writeBirth
 *     and bulk_revert_records undelete enforce ChangedKeysDoor + scope check.
 *   - SEC7-016 / SEC7-023: delete_data on ONTOLOGY_MAIN_SECTIONS refused.
 *   - SEC7-020: dd478 and dd692..dd695 unconditionally read-only on own record
 *     (including restricted global admins).
 *   - SEC7-022: non-admin hierarchy1 editors refused force_to_create and
 *     any claim on a TLD that already has an ontology, or stored terms, they may
 *     not write (RDA-1767).
 *   - SEC7-024: findInverseReferenceWindowBounded rejects negative, non-finite,
 *     fractional and unsafe offsets. A deep offset is answered (every indexation
 *     is reachable) and carries one page: relation_index_hub_bounded_native leg D.
 */

import { describe, expect, test } from 'bun:test';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { runDetachedFromTransaction, sql, withTransaction } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { deleteOntologyByTld } from '../../src/core/ontology/ontology_delete.ts';
import { getColumnNameByModel, getModelByTipo } from '../../src/core/ontology/resolver.ts';
import { findInverseReferenceWindowBounded } from '../../src/core/search/search_related.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteRecordsThroughDoor } from '../../src/core/section/record/delete_door.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import type { ChangedKeysDoor } from '../../src/core/section_record/index.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	type Principal,
	resolveOwnUserRecordPermission,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	toolHierarchyGenerateVirtualSection,
	toolHierarchyInspect,
} from '../../tools/tool_hierarchy/server/tool_hierarchy.ts';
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

const REGISTRY = 'matrix_hierarchy_main';
// Eight digits: matrix_time_machine.user_id is varchar(8), and a refused audit row undoes the grant.
const EDITOR_ID = 99_999_942;

const registryRelation = () => ({
	hierarchy9: [
		{
			id: 1,
			type: 'dd151',
			section_id: 2,
			section_tipo: 'hierarchy13',
			from_component_tipo: 'hierarchy9',
		},
	],
});

async function setTld(sectionId: number, tld: string): Promise<void> {
	await sql.unsafe(
		`UPDATE "${REGISTRY}" SET string = jsonb_set(string, '{hierarchy6,0,value}', to_jsonb($2::text))
		 WHERE section_tipo = 'hierarchy1' AND section_id = $1`,
		[sectionId, tld],
	);
}

/** A hierarchy1 record as the form saves it: a tld, a name, a typology, the default source. */
async function seedHierarchy(sectionId: number, tld: string): Promise<void> {
	await sql.unsafe(
		`INSERT INTO "${REGISTRY}" (section_id, section_tipo, string, relation)
		 VALUES ($1, 'hierarchy1', $2::text::jsonb, $3::text::jsonb)`,
		[
			sectionId,
			JSON.stringify({
				hierarchy5: [{ id: 1, lang: 'lg-eng', value: 'zz candidate' }],
				hierarchy6: [{ id: 1, lang: 'lg-nolan', value: tld }],
				hierarchy109: [{ id: 1, lang: 'lg-nolan', value: 'hierarchy20' }],
			}),
			JSON.stringify(registryRelation()),
		],
	);
	await clearOntologyDerivedCaches();
}

/** Remove the registry rows; with a tld, its whole ontology and its terms too. */
async function sweepHierarchy(tld: string | null, rows: number[]): Promise<void> {
	for (const id of rows) {
		await sql.unsafe(
			`DELETE FROM "${REGISTRY}" WHERE section_tipo = 'hierarchy1' AND section_id = $1`,
			[id],
		);
		await sql.unsafe(
			"DELETE FROM matrix_time_machine WHERE section_tipo = 'hierarchy1' AND section_id = $1",
			[id],
		);
	}
	if (tld !== null) {
		await deleteOntologyByTld(tld, (st, sid) => deleteSectionRecord(st, sid, -1));
		for (const table of ['matrix_hierarchy', 'matrix_time_machine']) {
			await sql.unsafe(`DELETE FROM "${table}" WHERE section_tipo IN ($1, $2, $3)`, [
				`${tld}0`,
				`${tld}1`,
				`${tld}2`,
			]);
		}
	}
	await clearOntologyDerivedCaches();
}

async function insertRow(
	table: string,
	sectionTipo: string,
	sectionId: number,
	column: string,
	value: unknown,
): Promise<void> {
	await sql.unsafe(
		`INSERT INTO "${table}" (section_tipo, section_id, "${column}") VALUES ($1, $2, $3::text::jsonb)`,
		[sectionTipo, sectionId, JSON.stringify(value)],
	);
}

/** Give the editor a profile holding `level` on `sections` (null = remove user and profile). */
async function grantEditor(sections: string[] | null, level = 2): Promise<void> {
	await deleteMatrixRecord('matrix_users', 'dd128', EDITOR_ID);
	await deleteMatrixRecord('matrix_profiles', 'dd234', EDITOR_ID);
	if (sections !== null) {
		await insertRow('matrix_profiles', 'dd234', EDITOR_ID, 'misc', {
			dd774: sections.map((tipo, index) => ({
				id: index + 1,
				tipo,
				section_tipo: tipo,
				value: level,
			})),
		});
		await insertRow('matrix_users', 'dd128', EDITOR_ID, 'relation', {
			dd1725: [
				{
					id: 1,
					type: 'dd151',
					section_id: EDITOR_ID,
					section_tipo: 'dd234',
					from_component_tipo: 'dd1725',
				},
			],
		});
	}
	clearPrincipalCache();
	clearPermissionsCache();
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
		'SEC7-022 (RDA-244/248): a non-admin never claims an ontology that already exists; the panel and the door give one answer',
		async () => {
			await assertTestDatabase('sec7_wave2 SEC7-022');
			const tld = 'zzcand';
			const [owner, claimant] = [900_041, 900_042];
			const editor = makePrincipal(EDITOR_ID, false);
			const root = makePrincipal(-1, true);
			const call = (principal: Principal, id: number, force = false) =>
				({
					principal,
					userId: principal.userId,
					options: { section_tipo: 'hierarchy1', section_id: id, force_to_create: force },
					background: false,
				}) as never;
			const press = (principal: Principal, id: number, force = false) =>
				toolHierarchyGenerateVirtualSection(call(principal, id, force)).then(
					(response) => (response as unknown as { data: { applied: string[] } }).data.applied,
					(error: unknown) => (error as DedaloError).code,
				);
			const panel = async (principal: Principal, id: number) =>
				(
					(await toolHierarchyInspect(call(principal, id))) as unknown as {
						data: { repair: unknown; rebuild: unknown };
					}
				).data;
			const count = async (section: string) =>
				(
					(await sql.unsafe(
						'SELECT count(*)::int AS n FROM matrix_hierarchy WHERE section_tipo = $1',
						[section],
					)) as { n: number }[]
				)[0]?.n;
			const refused = { allowed: false, reason: 'requires_admin' };
			const admitted = { allowed: true, reason: null };
			await sweepHierarchy(tld, [owner, claimant]);
			try {
				// 1. a tld with no ontology: an editor provisions it, and the second press is harmless
				await seedHierarchy(owner, tld);
				expect(await panel(editor, owner)).toMatchObject({ repair: admitted, rebuild: refused });
				expect(await press(editor, owner)).toContain(
					`provisioned the ontology (${tld}0, ${tld}1, ${tld}2)`,
				);
				expect(await press(editor, owner)).toEqual([]);
				// 2. the registry row is gone, the ontology stays; another row declares its tld
				await sweepHierarchy(null, [owner]);
				await seedHierarchy(claimant, tld);
				const terms = await count(`${tld}1`);
				expect(terms).toBe(1);
				expect(await panel(editor, claimant)).toMatchObject({ repair: refused, rebuild: refused });
				expect(await press(editor, claimant)).toBe('perm.denied');
				expect(await press(editor, claimant, true)).toBe('perm.denied');
				expect(
					(await readMatrixRecord(REGISTRY, 'hierarchy1', claimant))?.columns.relation,
				).toEqual(registryRelation());
				expect(await count(`${tld}1`)).toBe(terms as number);
				// RDA-347: judged on the LOCKED row — a save in flight that names the tld decides
				await setTld(claimant, 'zzcanf');
				expect(await panel(editor, claimant)).toMatchObject({ repair: admitted });
				const pressed = await withTransaction(async () => {
					await setTld(claimant, tld);
					const pressing = runDetachedFromTransaction(() => press(editor, claimant));
					expect(await Promise.race([pressing, Bun.sleep(400)])).toBeUndefined();
					return { pressing };
				});
				expect(await pressed.pressing).toBe('perm.denied');
				// 3. the same caller, now holding the sections themselves
				await grantEditor([`${tld}1`, `${tld}2`]);
				expect(await panel(editor, claimant)).toMatchObject({ repair: admitted, rebuild: refused });
				expect(Array.isArray(await press(editor, claimant))).toBe(true);
				// CONTROL: a global admin may do both
				expect(await panel(root, claimant)).toMatchObject({ repair: admitted, rebuild: admitted });
			} finally {
				await grantEditor(null);
				await sweepHierarchy(tld, [owner, claimant]);
			}
		},
	);

	test.if(DB_READY)(
		'SEC7-022 (RDA-1767): terms that outlived their ontology are not claimed by a non-admin either',
		async () => {
			await assertTestDatabase('sec7_wave2 RDA-1767');
			const tld = 'zzcant';
			const [owner, claimant] = [900_043, 900_044];
			const sections = [`${tld}1`, `${tld}2`];
			const editor = makePrincipal(EDITOR_ID, false);
			const root = makePrincipal(-1, true);
			const call = (principal: Principal, id: number) =>
				({
					principal,
					userId: principal.userId,
					options: { section_tipo: 'hierarchy1', section_id: id },
					background: false,
				}) as never;
			const press = (principal: Principal, id: number) =>
				toolHierarchyGenerateVirtualSection(call(principal, id)).then(
					() => 'done',
					(error: unknown) => (error as DedaloError).code,
				);
			const repair = async (principal: Principal, id: number) =>
				(
					(await toolHierarchyInspect(call(principal, id))) as unknown as {
						data: { repair: { allowed: boolean } };
					}
				).data.repair.allowed;
			const text = async (query: string, params: unknown[]) =>
				JSON.stringify(await sql.unsafe(query, params as never[]));
			const stored = async () => ({
				terms: await text(
					'SELECT * FROM matrix_hierarchy WHERE section_tipo = $1 ORDER BY section_id',
					[`${tld}1`],
				),
				nodes: await text('SELECT tipo FROM dd_ontology WHERE tld = $1', [tld]),
				grants: await text(
					"SELECT misc->'dd774' AS v FROM matrix_profiles WHERE section_tipo = 'dd234' AND section_id = $1",
					[EDITOR_ID],
				),
			});
			await sweepHierarchy(tld, [owner, claimant]);
			try {
				await seedHierarchy(owner, tld);
				expect(await press(root, owner)).toBe('done');
				// the admin's delete door removes the ontology and keeps the term
				await deleteRecordsThroughDoor({
					principal: root,
					sectionTipo: 'hierarchy1',
					targets: [owner],
					mode: 'delete_record',
					deleteWithChildren: false,
					clientIp: null,
					revocationReason: 'sec7_wave2 gate',
				});
				await clearOntologyDerivedCaches();
				await grantEditor(sections, 0);
				await seedHierarchy(claimant, tld);
				const before = await stored();
				expect(before.nodes).toBe('[]');
				expect(JSON.parse(before.terms)).toHaveLength(1);
				expect(await repair(editor, claimant)).toBe(false);
				expect(await press(editor, claimant)).toBe('perm.denied');
				expect(await stored()).toEqual(before);
				// CONTROL: level 2 on both sections, or a global admin, may
				expect(await repair(root, claimant)).toBe(true);
				await grantEditor(sections, 2);
				expect(await repair(editor, claimant)).toBe(true);
				expect(await press(editor, claimant)).toBe('done');
			} finally {
				await grantEditor(null);
				await sweepHierarchy(tld, [owner, claimant]);
			}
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
