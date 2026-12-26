/**
 * component_filter_records (dd478) — the TWO halves of the row-level record ACL.
 *
 * 1. THE EDITOR half: the emit hook's datalist rule
 *    (components/component_filter_records/emit.ts). PHP's json builder attaches
 *    `datalist` in edit/search and OMITS the key in list/tm
 *    (component_filter_records_json.php:117-152); both client renders that read
 *    it are UNGUARDED (`datalist.length`), so an edit item without the key
 *    renders zero rows — the component looked empty for every user.
 *
 * 2. THE ENFORCEMENT half: security/filter_records.ts + the assembler predicate
 *    (search/sql_assembler.ts buildUserRecordsFilter). A saved allow-list the
 *    engine ignores is a security ILLUSION, which is what v7 shipped until now
 *    (and what PHP shipped too — see WC-2026-08-12-filter-records-enforced).
 *
 * DB: one scratch dd128 row in the reserved ≥ 900000 band (the scratch-id law of
 * test/helpers/acl_identity_fixture.ts), swept in afterAll.
 */
// Generic-TLD migration 2026-08-20 (AGENTS.md hard rule). Install tipos were replaced
// by their twins (src/core/test_data/test_tld_tipo_map.json); the seed-shipped ones
// (rsc/dd/hierarchy/ontology/lg) ship with every installation and stay, spelled through
// `seed()` so the census can tell a reference from a binding.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { getFilterRecordsDatalist } from '../../src/core/api/handlers/filter_records_datalist.ts';
import { filterRecordsEmitHook } from '../../src/core/components/component_filter_records/emit.ts';
import type { EmitHookContext } from '../../src/core/components/emit_hooks.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getModelByTipo } from '../../src/core/ontology/resolver.ts';
import { getEchoDatalist } from '../../src/core/relations/datalist.ts';
import type { DataItem } from '../../src/core/resolve/component_data.ts';
import { searchStatementText } from '../../src/core/search/search_statement.ts';
import { buildSearchSql as buildSearchStatement } from '../../src/core/search/sql_assembler.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	clearUserFilterRecordsCache,
	getUserFilterRecords,
} from '../../src/core/security/filter_records.ts';
import {
	type Principal,
	resolvePrincipal,
	SUPERUSER_ID,
} from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { clearAclIdentityCaches } from '../helpers/acl_identity_fixture.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';

/** Seed-shipped tipo, spelled so the census sees a reference, not a binding. */
const seed = <T extends string, N extends number>(tld: T, id: N): `${T}${N}` => `${tld}${id}`;

const USERS_SECTION = 'dd128';
const FILTER_RECORDS = 'dd478';
/** Scratch user, reserved band — never an installed id (see the header). */
const SCRATCH_USER_ID = 930101;
/** A user with NO dd478 datum: the normal case must stay unfiltered. */
const UNFILTERED_USER_ID = 930102;
/** A user whose dd478 the save door edits. */
const EDITED_USER_ID = 930103;
/** Two users whose profiles grant opposite sections to write (RDA-1773). */
const GRANTED_USERS = [
	{ userId: 930104, profileId: 930114, writes: 'test3', reads: 'test6099', level: 2 },
	{ userId: 930105, profileId: 930115, writes: 'test6099', reads: 'test3', level: 3 },
] as const;
/** The maintenance area: granted at 2 to both, and not a section. */
const AREA = 'dd88';
const PROFILES_SECTION = 'dd234';
/** Two real sections of the suite DB — the allow-list names only the first. */
const GATED_SECTION = 'test3';
const OTHER_SECTION = 'dd128';

/** The stored datum, exactly as the editor writes it (id + tipo + int list). */
const STORED_ENTRIES = [
	{ id: 1, tipo: GATED_SECTION, value: [10, 27, 10] }, // the duplicate id is deduped
	{ id: 2, tipo: seed('rsc', 170), value: [] }, // empty ⇒ NOT a lockout, skipped
	{ id: 3, tipo: 'test6099', value: [3, 'x', 0, -2] }, // only the valid int survives
	// The LEGACY malformed shape that real data carries (observed on the client
	// playground record: a nested {tipo,value} under `value` and NO top-level
	// tipo). It names no section, so it can restrict none.
	{ id: 4, value: [{ tipo: seed('rsc', 167), value: [30, 26] }] },
];

function principalFor(userId: number): Principal {
	return { userId, isGlobalAdmin: false, isDeveloper: false };
}

async function deleteScratchUsers(): Promise<void> {
	await sql.unsafe(
		'DELETE FROM matrix_users WHERE section_tipo = $1 AND section_id IN ($2, $3, $4)',
		[USERS_SECTION, SCRATCH_USER_ID, UNFILTERED_USER_ID, EDITED_USER_ID],
	);
	for (const { userId, profileId } of GRANTED_USERS) {
		await deleteMatrixRecord('matrix_users', USERS_SECTION, userId);
		await deleteMatrixRecord('matrix_profiles', PROFILES_SECTION, profileId);
	}
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2', [
		USERS_SECTION,
		EDITED_USER_ID,
	]);
}

beforeAll(async () => {
	await deleteScratchUsers(); // idempotent: sweep a crashed run first
	await sql.unsafe(
		'INSERT INTO matrix_users ("section_tipo", "section_id", "misc") VALUES ($1, $2, $3::text::jsonb)',
		[USERS_SECTION, SCRATCH_USER_ID, encodeForJsonb({ [FILTER_RECORDS]: STORED_ENTRIES })],
	);
	await sql.unsafe(
		'INSERT INTO matrix_users ("section_tipo", "section_id") VALUES ($1, $2), ($1, $3)',
		[USERS_SECTION, UNFILTERED_USER_ID, EDITED_USER_ID],
	);
	for (const { userId, profileId, writes, reads, level } of GRANTED_USERS) {
		const grants = [
			{ id: 1, section_tipo: writes, tipo: writes, value: level },
			{ id: 2, section_tipo: reads, tipo: reads, value: 1 },
			{ id: 3, section_tipo: AREA, tipo: AREA, value: 2 },
		];
		await sql.unsafe(
			'INSERT INTO matrix_profiles (section_tipo, section_id, misc) VALUES ($1, $2, $3::text::jsonb)',
			[PROFILES_SECTION, profileId, encodeForJsonb({ dd774: grants })],
		);
		const profile = {
			id: 1,
			type: 'dd151',
			section_id: profileId,
			section_tipo: PROFILES_SECTION,
			from_component_tipo: 'dd1725',
		};
		await sql.unsafe(
			'INSERT INTO matrix_users (section_tipo, section_id, relation) VALUES ($1, $2, $3::text::jsonb)',
			[USERS_SECTION, userId, encodeForJsonb({ dd1725: [profile] })],
		);
	}
	clearAclIdentityCaches();
	clearUserFilterRecordsCache();
});

afterAll(async () => {
	await deleteScratchUsers();
	clearAclIdentityCaches();
	clearUserFilterRecordsCache();
});

describe('component_filter_records — the stored allow-list', () => {
	test('reads as section_tipo → validated ids; empty and invalid entries drop', async () => {
		const allowed = await getUserFilterRecords(SCRATCH_USER_ID);
		expect(allowed.get(GATED_SECTION)).toEqual([10, 27]);
		// An empty list is "no restriction", never "sees nothing" (the editor's
		// remove action is how a row is cleared) — the key must be ABSENT.
		expect(allowed.has(seed('rsc', 170))).toBe(false);
		// Every id reaches SQL as an integer literal: non-ints and non-positives
		// must never survive the reader.
		expect(allowed.get('test6099')).toEqual([3]);
		// The tipo-less legacy entry names no section: it must contribute nothing
		// (and must NOT be read through its nested {tipo,value} payload).
		expect(allowed.has(seed('rsc', 167))).toBe(false);
		expect(allowed.size).toBe(2);
	});

	test('an id-less update of a section that has an entry REPLACES it, whatever the batch (RDA-901)', async () => {
		const save = (values: { tipo: string; value: number[] }[]) =>
			saveComponentData({
				componentTipo: FILTER_RECORDS,
				sectionTipo: USERS_SECTION,
				sectionId: EDITED_USER_ID,
				lang: 'lg-nolan',
				changedData: values.map((value) => ({ action: 'update', id: null, value })),
				userId: SUPERUSER_ID,
			});
		const entries = async () =>
			(
				(await sql.unsafe(
					'SELECT misc->$3 AS entries FROM matrix_users WHERE section_tipo = $1 AND section_id = $2',
					[USERS_SECTION, EDITED_USER_ID, FILTER_RECORDS],
				)) as { entries: { id: number; tipo: string; value: number[] }[] }[]
			)[0]?.entries;
		// Two rows of the same section in ONE save, then a later save narrowing it.
		await save([
			{ tipo: GATED_SECTION, value: [10, 27, 30] },
			{ tipo: 'test6099', value: [3] },
			{ tipo: GATED_SECTION, value: [10, 27] },
		]);
		const first = await entries();
		expect(first?.map(({ tipo, value }) => [tipo, value])).toEqual([
			[GATED_SECTION, [10, 27]],
			['test6099', [3]],
		]);
		await save([{ tipo: GATED_SECTION, value: [10] }]);
		const second = await entries();
		expect(second?.map((entry) => entry.id)).toEqual(first?.map((entry) => entry.id));
		expect((await getUserFilterRecords(EDITED_USER_ID)).get(GATED_SECTION)).toEqual([10]);
	});

	test('two entries already stored for one section: editing the shown one drops the other, removing it takes both (RDA-901)', async () => {
		const change = (action: 'update' | 'remove', id: unknown, value: number[] | null) =>
			saveComponentData({
				componentTipo: FILTER_RECORDS,
				sectionTipo: USERS_SECTION,
				sectionId: EDITED_USER_ID,
				lang: 'lg-nolan',
				changedData: [{ action, id, value: value && { tipo: GATED_SECTION, value } }] as Parameters<
					typeof saveComponentData
				>[0]['changedData'],
				userId: SUPERUSER_ID,
			});
		const storeTwice = async () => {
			await sql.unsafe(
				'UPDATE matrix_users SET misc = $3::text::jsonb WHERE section_tipo = $1 AND section_id = $2',
				[
					USERS_SECTION,
					EDITED_USER_ID,
					encodeForJsonb({
						[FILTER_RECORDS]: [
							{ id: 1, tipo: GATED_SECTION, value: [10, 27] },
							{ id: 2, tipo: 'test6099', value: [3] },
							{ id: 3, tipo: GATED_SECTION, value: [10, 27, 30] },
						],
					}),
				],
			);
			clearUserFilterRecordsCache();
		};
		// The id the form sends (it shows the first entry), a stale one, and '' ("no id").
		for (const id of [1, 99, '']) {
			await storeTwice();
			const outcome = await change('update', id, [10]);
			expect(outcome.ok, String(id)).toBe(true);
			const allowed = await getUserFilterRecords(EDITED_USER_ID);
			expect(allowed.get(GATED_SECTION), String(id)).toEqual([10]);
			expect(allowed.get('test6099')).toEqual([3]);
		}
		await storeTwice();
		await change('remove', 1, null);
		const allowed = await getUserFilterRecords(EDITED_USER_ID);
		expect(allowed.has(GATED_SECTION)).toBe(false);
		expect(allowed.get('test6099')).toEqual([3]);
	});

	test('an entry that would restrict nothing is refused; only taking it out lifts a restriction (RDA-1379)', async () => {
		const save = (change: { action: string; id?: number; value: unknown }) =>
			saveComponentData({
				componentTipo: FILTER_RECORDS,
				sectionTipo: USERS_SECTION,
				sectionId: EDITED_USER_ID,
				lang: 'lg-nolan',
				changedData: [change],
				userId: SUPERUSER_ID,
			});
		const listed = async () => (await getUserFilterRecords(EDITED_USER_ID)).get(GATED_SECTION);
		await save({ action: 'set_data', value: [{ id: 1, tipo: GATED_SECTION, value: [10] }] });
		const useless: unknown[] = [
			...[[], undefined, null, 10, '10', ['abc12'], [10, 'x'], ['10'], [0], [-2], [1.5]].map(
				(value) => ({ id: 1, tipo: GATED_SECTION, value }),
			),
			{ id: 1, value: [10] },
			{ id: 1, value: { tipo: GATED_SECTION, value: [10] } },
		];
		for (const item of useless) {
			for (const change of [
				{ action: 'update', id: 1, value: item },
				{ action: 'insert', value: item },
				{ action: 'set_data', value: [{ id: 2, tipo: 'test6099', value: [3] }, item] },
			]) {
				const outcome = await save(change).then(
					() => 'stored',
					(error: { code?: string }) => error.code,
				);
				expect([change, outcome]).toEqual([change, 'request.invalid_data']);
				expect(await listed()).toEqual([10]);
			}
		}
		await save({ action: 'remove', id: 1, value: null });
		expect(await listed()).toBeUndefined();
	});

	test('a user with no datum has no restriction at all', async () => {
		expect((await getUserFilterRecords(UNFILTERED_USER_ID)).size).toBe(0);
	});
});

describe('component_filter_records — the search predicate', () => {
	test('restricts the named section to its allowed ids', async () => {
		const built = await buildSearchSql(
			{ section_tipo: [GATED_SECTION], limit: 10 },
			{ principal: principalFor(SCRATCH_USER_ID) },
		);
		expect(built.sql).toContain('.section_id IN (10,27)');
	});

	test('EXECUTED: the restricted search returns only the allowed records', async () => {
		// The predicate is only worth anything if the DATABASE agrees — string
		// matching the SQL proves the clause was built, not that it filters.
		// ADMIN principals: the projects filter would otherwise empty BOTH sides
		// (a projects-less user sees nothing in a gated section) and the contrast
		// would be 0 vs 0 — the green-suite trap. The record ACL applies to admins
		// too, which is exactly what this pair proves.
		const admin = (userId: number) => ({ ...principalFor(userId), isGlobalAdmin: true });
		const unfiltered = await buildSearchSql(
			{ section_tipo: [GATED_SECTION], limit: 100 },
			{ principal: admin(UNFILTERED_USER_ID) },
		);
		const gated = await buildSearchSql(
			{ section_tipo: [GATED_SECTION], limit: 100 },
			{ principal: admin(SCRATCH_USER_ID) },
		);
		const idsOf = async (query: { sql: string; params: unknown[] }) =>
			(
				(await sql.unsafe(query.sql, query.params as (string | number | null)[])) as {
					section_id: number;
				}[]
			).map((row) => Number(row.section_id));

		const all = await idsOf(unfiltered);
		const allowedIds = await idsOf(gated);
		// Non-vacuity: the section really holds records outside the allow-list,
		// so "returns only 10 and 27" is a restriction and not an empty section.
		expect(all.length).toBeGreaterThan(allowedIds.length);
		expect([...allowedIds].sort((a, b) => a - b)).toEqual([10, 27]);
	});

	test('a section the allow-list does not name is untouched', async () => {
		const built = await buildSearchSql(
			{ section_tipo: [OTHER_SECTION], limit: 10 },
			{ principal: principalFor(SCRATCH_USER_ID) },
		);
		expect(built.sql).not.toContain('.section_id IN (');
	});

	test('a user with no allow-list gets the unfiltered query', async () => {
		const built = await buildSearchSql(
			{ section_tipo: [GATED_SECTION], limit: 10 },
			{ principal: principalFor(UNFILTERED_USER_ID) },
		);
		expect(built.sql).not.toContain('.section_id IN (');
	});

	test('an INTERNAL search (no principal) is never gated', async () => {
		const built = await buildSearchSql({ section_tipo: [GATED_SECTION], limit: 10 }, {});
		expect(built.sql).not.toContain('.section_id IN (');
	});

	// RDA-1564: EXECUTED, against the unrestricted control. The text of the clause cannot
	// tell a list put on every arm (the sibling loses its records) or a predicate OR-ed to
	// its guard (the restriction is gone) from the right one.
	test('EXECUTED: several sections, one on the list → that one is gated, its sibling is whole (rows and full_count)', async () => {
		const run = async (userId: number, full_count: boolean) => {
			const built = searchStatementText(
				await buildSearchStatement(
					{ section_tipo: [GATED_SECTION, OTHER_SECTION], limit: 1000, full_count } as never,
					{ principal: { ...principalFor(userId), isGlobalAdmin: true }, idsOnly: true },
				),
			);
			return (await sql.unsafe(built.sql, [...built.params] as (
				| string
				| number
				| null
			)[])) as Record<string, unknown>[];
		};
		const idsIn = (rows: Record<string, unknown>[], sectionTipo: string) =>
			rows
				.filter((row) => row.section_tipo === sectionTipo)
				.map((row) => Number(row.section_id))
				.sort((a, b) => a - b);
		const gated = await run(SCRATCH_USER_ID, false);
		const control = await run(UNFILTERED_USER_ID, false);

		expect(idsIn(gated, GATED_SECTION)).toEqual([10, 27]);
		// FLOORS: the gated section holds more, and the sibling holds ids off the list.
		expect(idsIn(control, GATED_SECTION).length).toBeGreaterThan(2);
		const sibling = idsIn(control, OTHER_SECTION);
		expect(sibling.some((id) => id !== 10 && id !== 27)).toBe(true);
		expect(idsIn(gated, OTHER_SECTION)).toEqual(sibling);

		const total = async (userId: number) =>
			(await run(userId, true)).reduce((sum, row) => sum + Number(row.full_count), 0);
		expect(await total(SCRATCH_USER_ID)).toBe(2 + sibling.length);
		expect(await total(UNFILTERED_USER_ID)).toBe(control.length);
	});

	// RDA-585: the guards of a clause that is then dropped stayed bound, and
	// Postgres refused rows and count alike ("could not determine data type").
	for (const full_count of [false, true]) {
		test(`EXECUTED: several sections, none on the list, full_count ${full_count}`, async () => {
			const answers: unknown[] = [];
			for (const userId of [SCRATCH_USER_ID, UNFILTERED_USER_ID]) {
				const built = searchStatementText(
					await buildSearchStatement(
						{ section_tipo: ['testmint1', OTHER_SECTION], limit: 10, full_count } as never,
						{ principal: { ...principalFor(userId), isGlobalAdmin: true }, idsOnly: true },
					),
				);
				answers.push(await sql.unsafe(built.sql, [...built.params] as (string | number | null)[]));
			}
			expect((answers[1] as unknown[]).length).toBeGreaterThan(0);
			expect(answers[0]).toEqual(answers[1]);
		});
	}
});

describe('component_filter_records — the edit datalist', () => {
	/** A minimal hook context: only `ddoMode` drives the datalist rule. */
	function contextFor(mode: string): EmitHookContext {
		return { ddoMode: mode } as unknown as EmitHookContext;
	}

	test('list omits the key entirely (PHP get_list_value branch)', async () => {
		// 'tm' used to be asserted alongside 'list' here. The ddo/display mode is
		// retired (WC-2026-08-14-tm-ddo-mode-retired): a Time Machine cell IS a
		// list cell and reaches this hook as 'list', so the pair collapsed into
		// one case rather than one of them silently going unchecked.
		const item = { tipo: FILTER_RECORDS } as unknown as DataItem;
		await filterRecordsEmitHook.decorateItem?.(item, contextFor('list'));
		expect('datalist' in item).toBe(false);
	});

	test('root is offered the sections of the menu, whatever its profile holds', async () => {
		const offered = await getFilterRecordsDatalist(SUPERUSER_ID, 'lg-eng');
		const tipos = offered.map((item) => item.tipo);
		expect(tipos).toContain(USERS_SECTION);
		expect(tipos).toContain(seed('dd', 234));
		// a section nobody writes (Time Machine) is no row to fill in
		expect(tipos).not.toContain(seed('dd', 15));
		expect(offered.every((item) => item.permissions >= 2)).toBe(true);
	});

	// RDA-1773: the rule itself — a section at level >= 2, for THIS user. Every other caller
	// is root or nobody, so the cut and the identity could both be dropped unseen.
	test('each user is offered only the sections it may WRITE: not a read-only one, not an area', async () => {
		// FLOOR: the area both profiles grant at 2 is no section.
		expect(await getModelByTipo(AREA)).not.toBe('section');
		const offeredBy = async (userId: number) =>
			runWithRequestContext(
				{
					principal: await resolvePrincipal(userId),
					session: null,
					requestId: 'filter-records',
					clientIp: '127.0.0.1',
				},
				async () => {
					const lists: unknown[] = [];
					for (const mode of ['edit', 'search']) {
						const item = { tipo: FILTER_RECORDS } as unknown as DataItem;
						await filterRecordsEmitHook.decorateItem?.(item, contextFor(mode));
						lists.push(item.datalist);
					}
					lists.push(
						await getEchoDatalist(
							'component_filter_records',
							FILTER_RECORDS,
							null,
							{ sectionTipo: USERS_SECTION, sectionId: userId } as never,
							[],
						),
					);
					return lists.map((list) =>
						(list as { tipo: string; permissions: number }[]).map(({ tipo, permissions }) => [
							tipo,
							permissions,
						]),
					);
				},
			);
		for (const { userId, writes, level } of GRANTED_USERS) {
			expect(await offeredBy(userId), String(userId)).toEqual(
				['edit', 'search', 'echo'].map(() => [[writes, level]]),
			);
		}
	});

	test('edit / search ALWAYS carry the key — the client render is unguarded', async () => {
		for (const mode of ['edit', 'search']) {
			const item = { tipo: FILTER_RECORDS } as unknown as DataItem;
			// No request principal here (unit context) ⇒ the fail-closed empty
			// array, never another user's authorized sections.
			await filterRecordsEmitHook.decorateItem?.(item, contextFor(mode));
			expect(item.datalist).toEqual([]);
		}
	});
});
