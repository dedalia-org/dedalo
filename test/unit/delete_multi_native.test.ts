/**
 * SQO-driven multi-delete — TS-NATIVE half, the DEC-14b survival twin of
 * test/parity/delete_multi_differential.test.ts's TS-contract test (its PHP
 * half pins a live PHP DEFECT — the per-record loop crashes after the first
 * delete — and dies with the oracle; the TS contract it asserted survives
 * HERE).
 *
 * PHP sections::delete with an rqo.sqo runs the SQO search and deletes every
 * matched record (delete_mode 'delete_record'). The TS dispatch mirrors the
 * intended contract: global-admin only (fail closed), the SQO stays confined
 * to the gated section, and per deleted record — one record-level Time
 * Machine snapshot (tipo = section_tipo, the recovery audit point) before the
 * row removal. result = the deleted section_ids AS STRINGS, in match order.
 *
 * Fixture: three fresh testmint1 twins (matrix); a filter_by_locators SQO
 * selects exactly the first two. Asserted: those two rows gone, the third
 * intact, result lists exactly the two ids, ONE record-level TM snapshot per
 * deleted record and none for the survivor.
 *
 * Scratch hygiene: all three twins + their TM rows swept in afterAll, plus
 * the two dd542 activity rows the dispatch delete loop appends
 * (matrix_activity is consultation-only for the engine doors; direct SQL
 * cleanup of our own rows mirrors the differential), plus the dd1758
 * unpublish-log rows the diffusion bridge writes for testmint1 (a section
 * WITH sql diffusion targets — they land in the bun-test scratch table via
 * the DIFFUSION_ACTIVITY_TABLE seam; swept only when the seam is active,
 * never from the PHP-owned real table). Anatomy of the dd542 activity rows
 * is covered by activity_log_native.test.ts, not re-asserted here.
 *
 * @twin-of      test/parity/delete_multi_differential.test.ts
 * @twin-status  retired
 */
// Migrated to the generic `test` TLD 2026-08-20 (AGENTS.md hard rule). Install tipos
// were replaced by their twins from src/core/test_data/test_tld_tipo_map.json; the
// seed-shipped ones (rsc/dd/hierarchy/ontology/lg) have no twin and stay, because they
// ship with every installation.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { selectMultiDeleteTargets } from '../../src/core/api/handlers/dd_core_api/delete.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import {
	CLIENT_MAX_LIMIT,
	CLIENT_MAX_LOCATOR_PINS,
	wireSqoSchema,
} from '../../src/core/concepts/sqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { activityTable } from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { ensureDiffusionScratchTables } from '../helpers/diffusion_scratch_tables.ts';
import { profileIdentities } from '../helpers/profile_identities.ts';
import { refusalOf } from '../helpers/refusal.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const SECTION = 'testmint1';
// RESOLVED, not assumed: a cloned `test` section carries its own `matrix_table`
// relation (→ `matrix_test`), so a hard-coded `matrix` writes where the engine
// will never read.
const TABLE = 'matrix_test';
const USER_ID = -1;

/** Three twins; [0] and [1] get deleted, [2] survives. */
const ids: number[] = [];
let result: unknown;

async function existing(candidates: number[]): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM ${TABLE} WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
		[SECTION, `{${candidates.join(',')}}`],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id)).sort((a, b) => a - b);
}

/** Record-level TM snapshot count per section_id (tipo = section tipo). */
async function tmSnapshotCounts(candidates: number[]): Promise<Map<number, number>> {
	const rows = (await sql.unsafe(
		`SELECT section_id, count(*)::int AS n FROM matrix_time_machine
		 WHERE section_tipo = $1 AND tipo = $1 AND section_id = ANY($2::int[])
		 GROUP BY section_id`,
		[SECTION, `{${candidates.join(',')}}`],
	)) as { section_id: number; n: number }[];
	return new Map(rows.map((row) => [Number(row.section_id), row.n]));
}

beforeAll(async () => {
	// afterAll's dd1758 reclaim is raw SQL on the scratch table: build it here.
	await ensureDiffusionScratchTables();
	for (let i = 0; i < 3; i++) ids.push(await createSectionRecord(SECTION, USER_ID));

	const token = createSession(USER_ID, 'root', true);
	const session = getSession(token);
	const principal = await resolvePrincipal(USER_ID);
	const dispatched = await dispatchRqo(
		{
			action: 'delete',
			dd_api: 'dd_core_api',
			prevent_lock: true,
			source: {
				typo: 'source',
				model: 'section',
				tipo: SECTION,
				section_tipo: SECTION,
				action: 'delete',
				delete_mode: 'delete_record',
			},
			sqo: {
				section_tipo: [SECTION],
				limit: 0,
				offset: 0,
				filter_by_locators: ids
					.slice(0, 2)
					.map((id) => ({ section_tipo: SECTION, section_id: String(id) })),
			},
		} as unknown as Rqo,
		{
			requestId: 'delete_multi_native_test',
			clientIp: '127.0.0.1',
			session,
			csrfCandidate: session?.csrfToken ?? null,
			principal,
		} as never,
	);
	result = (dispatched.body as { data?: unknown }).data;
}, 60000);

afterAll(async () => {
	for (const id of ids) {
		await sql.unsafe(`DELETE FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`, [
			SECTION,
			id,
		]);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[SECTION, id],
		);
	}
	// The dd542 activity rows the delete loop appended for OUR record ids.
	if (ids.length > 0) {
		await sql.unsafe(
			`DELETE FROM matrix_activity
			 WHERE section_tipo = 'dd542'
			   AND string->'dd546'->0->>'value' = $1
			   AND misc->'dd551'->0->'value'->>'section_id' = ANY($2::text[])`,
			[SECTION, `{${ids.map(String).join(',')}}`],
		);
	}
	// The dd1758 unpublish-log rows for OUR record ids — scratch seam only
	// (the real matrix_activity_diffusion is PHP-owned; never touched).
	if (ids.length > 0 && activityTable().startsWith('dedalo_ts_test_')) {
		await sql.unsafe(
			`DELETE FROM "${activityTable()}"
			 WHERE section_tipo = 'dd1758'
			   AND string->'dd1765'->0->>'value' = $1
			   AND number->'dd1764'->0->>'value' = ANY($2::text[])`,
			[SECTION, `{${ids.map(String).join(',')}}`],
		);
	}
});

describe('sqo multi-delete (TS-native contract)', () => {
	test('result lists exactly the two SQO-matched ids, as ints', () => {
		// int-canonical delete result ids (WC-2026-08-10-section-id-int-canonical)
		expect(result).toEqual(ids.slice(0, 2));
	});

	test('exactly the two matched rows are gone; the third twin is intact', async () => {
		expect(await existing(ids)).toEqual([ids[2] as number]);
	});

	test('one record-level TM snapshot per deleted record, none for the survivor', async () => {
		const counts = await tmSnapshotCounts(ids);
		expect(counts.get(ids[0] as number)).toBe(1);
		expect(counts.get(ids[1] as number)).toBe(1);
		expect(counts.has(ids[2] as number)).toBe(false);
	});
});

/**
 * RDA-032: the selection was clamped like a page, so "all records found" deleted
 * the first CLIENT_MAX_LIMIT matches and answered a plain success.
 */
describe('a multi-delete selects every match, or refuses', () => {
	const FIRST = 940_000;
	const TOTAL = CLIENT_MAX_LIMIT + 5;
	const selection = (over: Record<string, unknown>) => ({
		section_tipo: [SECTION],
		filter_by_locators: undefined,
		offset: 0,
		...over,
	});
	/** As the HTTP body arrives: through the wire schema, which bounds a page. */
	const selected = async (over: Record<string, unknown>) => {
		const sqo = wireSqoSchema.parse(JSON.parse(JSON.stringify(selection(over))));
		const found = await selectMultiDeleteTargets(await resolvePrincipal(USER_ID), SECTION, sqo);
		return found.filter((id) => id >= FIRST && id < FIRST + TOTAL).length;
	};

	beforeAll(async () => {
		await assertTestDatabase('delete_multi_native RDA-032');
		await sql.unsafe(
			`INSERT INTO ${TABLE} (section_tipo, section_id)
			 SELECT $1, generate_series($2::int, $3::int)`,
			[SECTION, FIRST, FIRST + TOTAL - 1],
		);
	});
	afterAll(async () => {
		await sql.unsafe(
			`DELETE FROM ${TABLE} WHERE section_tipo = $1 AND section_id BETWEEN $2 AND $3`,
			[SECTION, FIRST, FIRST + TOTAL - 1],
		);
	});

	for (const limit of [null, 0, 'all', CLIENT_MAX_LIMIT * 5]) {
		test(`limit ${String(limit)}: every match past the page ceiling is a target`, async () => {
			expect(await selected({ limit })).toBe(TOTAL);
		});
	}

	test('a selection that states no limit is refused, nothing is deleted', async () => {
		const token = createSession(USER_ID, 'root', true);
		const session = getSession(token);
		const survivor = ids[2] as number;
		const sqo = wireSqoSchema.parse({
			section_tipo: [SECTION],
			offset: 0,
			filter_by_locators: [{ section_tipo: SECTION, section_id: survivor }],
		});
		const refusal = await refusalOf(
			dispatchRqo(
				{
					action: 'delete',
					dd_api: 'dd_core_api',
					prevent_lock: true,
					source: { model: 'section', section_tipo: SECTION, delete_mode: 'delete_record' },
					sqo,
				} as unknown as Rqo,
				{
					requestId: 'delete_multi_native_no_limit',
					clientIp: '127.0.0.1',
					session,
					csrfCandidate: session?.csrfToken ?? null,
					principal: await resolvePrincipal(USER_ID),
				} as never,
			).then((answer) => {
				const { error } = answer.body as { error?: { code: string } };
				throw new DedaloError((error?.code ?? 'internal.unexpected') as 'search.invalid_sqo');
			}),
		);
		expect(refusal.code).toBe('search.invalid_sqo');
		expect(await existing([survivor])).toEqual([survivor]);
	});

	/**
	 * RDA-976: a mode sent in `options` was ignored, so "remove these records" emptied
	 * them (the 'delete_data' default) and answered ok.
	 */
	test('a delete_mode sent in options is refused, the record keeps its row and its data', async () => {
		const token = createSession(USER_ID, 'root', true);
		const session = getSession(token);
		const survivor = ids[2] as number;
		const rowOf = async () =>
			(await sql.unsafe(
				`SELECT row_to_json(t)::text AS row FROM ${TABLE} t WHERE section_tipo = $1 AND section_id = $2`,
				[SECTION, survivor],
			)) as { row: string }[];
		const before = await rowOf();
		expect(before).toHaveLength(1);
		const answer = async (source: Record<string, unknown>) => {
			const { body } = await dispatchRqo(
				{
					action: 'delete',
					dd_api: 'dd_core_api',
					prevent_lock: true,
					source: { model: 'section', section_tipo: SECTION, section_id: survivor, ...source },
					options: { delete_mode: 'delete_record' },
				} as Rqo,
				{
					requestId: 'delete_multi_native_misplaced_mode',
					clientIp: '127.0.0.1',
					session,
					csrfCandidate: session?.csrfToken ?? null,
					principal: await resolvePrincipal(USER_ID),
				} as never,
			);
			return (body as { error?: { code: string; message: string } }).error;
		};
		for (const source of [{}, { delete_mode: 'delete_data' }]) {
			const error = await answer(source);
			expect(error?.code).toBe('request.invalid_options');
			expect(error?.message).toContain("belongs in 'source'");
		}
		expect(await rowOf()).toEqual(before);
	});

	test('a limit the client names is that many records', async () => {
		const sqo = wireSqoSchema.parse(selection({ limit: 7 }));
		const root = await resolvePrincipal(USER_ID);
		expect(await selectMultiDeleteTargets(root, SECTION, sqo)).toHaveLength(7);
	});

	test('a selection that could only be deleted in part is refused', async () => {
		const root = await resolvePrincipal(USER_ID);
		const pins = Array.from({ length: CLIENT_MAX_LOCATOR_PINS + 1 }, (_, index) => ({
			section_tipo: SECTION,
			section_id: FIRST + index,
		}));
		for (const over of [
			{ filter_by_locators: pins },
			{ section_tipo: [SECTION, 'test3'] },
			{ limit: -1 },
		]) {
			const refusal = await refusalOf(
				selectMultiDeleteTargets(root, SECTION, wireSqoSchema.parse(selection(over))),
			);
			expect(refusal.code).toBe('search.invalid_sqo');
		}
	});
});

/**
 * RDA-580: the client deletes a list row, and a saved preset, through an instance that
 * holds no id — `source.section_id: null` and an SQO with one pin. That is one record:
 * its writer deletes it, inside their record scope; every wider selection stays an
 * administrator's.
 */
describe('an sqo that pins one record is that record', () => {
	const HOST = 'zzdlm1';
	const FILTER = 'zzdlm2';
	const IN = 975_651;
	const OUT = 975_652;
	const [MINE, THEIRS, KEPT, LAST] = [1, 2, 3, 4] as const;
	const project = (id: number, of: number) => ({
		section_tipo: HOST,
		section_id: id,
		columns: {
			relation: {
				[FILTER]: [
					{
						id: 1,
						type: 'dd675',
						section_tipo: 'dd153',
						section_id: of,
						from_component_tipo: FILTER,
					},
				],
			},
		},
	});
	const SITUATION = situation({
		name: 'delete one pinned record',
		tld: 'zzdlm',
		nodes: [
			{ tipo: HOST, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
			{ tipo: FILTER, parent: HOST, model: 'component_filter' },
		],
		records: [project(MINE, IN), project(THEIRS, OUT), project(KEPT, IN), project(LAST, IN)],
	});
	const IDENTITIES = profileIdentities('zzdlm', {
		writer: {
			userId: 975_641,
			project: IN,
			grants: [
				[HOST, HOST, 2],
				[HOST, FILTER, 2],
			],
		},
		reader: { userId: 975_642, project: IN, grants: [[HOST, HOST, 1]] },
	});
	let who: Record<'writer' | 'reader', Principal>;
	const pin = (id: number, over: Record<string, unknown> = {}) => ({
		section_tipo: HOST,
		section_id: id,
		...over,
	});

	/** The request the client sends for a row's trash icon; the ids deleted, or the refusal's code. */
	const remove = async (principal: Principal, sqo: Record<string, unknown>): Promise<unknown> => {
		const session = getSession(createSession(principal.userId, 'zzdlm', false));
		const answer = await dispatchRqo(
			{
				action: 'delete',
				dd_api: 'dd_core_api',
				prevent_lock: true,
				source: {
					model: 'section',
					tipo: HOST,
					section_tipo: HOST,
					section_id: null,
					delete_mode: 'delete_record',
				},
				sqo: wireSqoSchema.parse({ section_tipo: [HOST], limit: 1, ...sqo }),
			} as unknown as Rqo,
			{
				requestId: 'delete_one_pin',
				clientIp: '127.0.0.1',
				session,
				csrfCandidate: session?.csrfToken ?? null,
				principal,
			} as never,
		);
		const body = answer.body as { data?: unknown; error?: { code: string } };
		return body.error?.code ?? body.data;
	};
	const left = async () => {
		const rows = (await sql.unsafe(
			`SELECT section_id FROM ${TABLE} WHERE section_tipo = $1 ORDER BY section_id`,
			[HOST],
		)) as { section_id: number }[];
		return rows.map((row) => Number(row.section_id));
	};

	beforeAll(async () => {
		await ensureSituation(SITUATION);
		who = await IDENTITIES.install();
	}, 60_000);
	afterAll(async () => {
		await sql.unsafe(
			`DELETE FROM matrix_activity WHERE section_tipo = 'dd542' AND string->'dd546'->0->>'value' = $1`,
			[HOST],
		);
		await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1', [HOST]);
		await IDENTITIES.sweep();
		await dropSituation(SITUATION);
	}, 60_000);

	test('anything but one pinned record is still an administrator’s', async () => {
		for (const selection of [
			{ filter_by_locators: [pin(MINE), pin(KEPT)] },
			{ filter_by_locators: [] },
			{ filter_by_locators: [pin(MINE)], offset: 1 },
			{ filter_by_locators: [pin(MINE)], section_tipo: [HOST, SECTION] },
			{ filter_by_locators: [{ section_tipo: SECTION, section_id: MINE }] },
			{
				filter_by_locators: [pin(MINE)],
				filter: { $and: [{ q: '1', path: [{ section_tipo: HOST, component_tipo: FILTER }] }] },
			},
		]) {
			expect(await remove(who.writer, selection)).toBe('perm.denied');
		}
		expect(await left()).toEqual([MINE, THEIRS, KEPT, LAST]);
	});

	test('its writer deletes it; out of scope, without the write grant, or as no address it is refused', async () => {
		expect(await remove(who.writer, { filter_by_locators: [pin(THEIRS)] })).toBe(
			'perm.out_of_scope',
		);
		expect(await remove(who.reader, { filter_by_locators: [pin(MINE)] })).toBe('perm.denied');
		expect(await remove(who.writer, { filter_by_locators: [pin(-1)] })).toBe('perm.out_of_scope');
		expect(await left()).toEqual([MINE, THEIRS, KEPT, LAST]);
		expect(await remove(who.writer, { filter_by_locators: [pin(MINE)] })).toEqual([MINE]);
		expect(await left()).toEqual([THEIRS, KEPT, LAST]);
	});

	test('an administrator’s one pin is deleted as before', async () => {
		const root = await resolvePrincipal(USER_ID);
		expect(await remove(root, { filter_by_locators: [pin(LAST)] })).toEqual([LAST]);
		expect(await left()).toEqual([THEIRS, KEPT]);
	});
});
