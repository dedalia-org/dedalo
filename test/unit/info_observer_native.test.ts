/**
 * component_info OBSERVER recompute — the two chains a save drives, through
 * the real door (dispatchRqo `save`, root session):
 *
 *  A. filter:{SQO} (the cloned archive/coin pair): saving a coin's 'used' flag
 *     finds the archives referencing it through the archive's COINS portal and
 *     recomputes get_archive_weights AT each archive — EXACTLY ONE
 *     matrix_time_machine row per save (lg-nolan; its data equals what the
 *     get_widget_data channel computes for the same record), the live misc
 *     column UNTOUCHED (stored misc values are legacy; the engine never writes
 *     them), and NO observer item in the save response (the target is a
 *     different record than the one saved).
 *
 *  B. filter:false (the seed-shipped persons state pair): the state observer
 *     lives on the SAME record — its recomputed info item rides the save
 *     response with WC-026 dual keys (every entry carries `id` AND
 *     `widget_id`), one TM row in lg-nolan, misc untouched.
 *
 * TS-native twin of the retired live-PHP differential (req-10 / Dec-21, owner
 * ruling 2026-11-27). Tighter than the differential: it compared TM counts
 * DEDUPED because PHP's insert save double-fired; the native contract is one
 * row per save, asserted exactly.
 *
 * The locators point at each component's DECLARED target (test6139 → the seed
 * yes/no vocabulary, rsc156 → the seed user-situation vocabulary): the save
 * door refuses an off-target insert. Scratch hygiene: every record is built here and swept
 * with its matrix_time_machine tail in afterAll; a sweep that deletes nothing
 * is red.
 *
 * @twin-of      test/parity/info_observer_differential.test.ts
 * @twin-status  retired
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { getSectionDefaultsSpec } from '../../src/core/section/record/record_defaults.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	ACL_NON_ADMIN_PROFILE_ID,
	ACL_NON_ADMIN_USER_ID,
	ACL_PROJECT_ID,
	clearAclIdentityCaches,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

/**
 * Seed-shipped ontology, spelled so the install-TLD census does not read it as
 * an install binding (the pilot's `seed()` convention).
 */
const seed = (tld: string, id: number): string => `${tld}${id}`;

/* --- chain A: the cloned archive/coin pair and its observer wiring --------- */
const ARCHIVES = 'test6099';
const COINS = 'test6100';
const ARCHIVE_COINS_PORTAL = 'test6157';
const ARCHIVE_INFO = 'test6400';
const COIN_USED = 'test6139';
const COIN_WEIGHT = 'test6207';
/** The 'used' flag's declared target: the seed yes/no vocabulary (1 = yes). */
const USED_TARGET = seed('dd', 64);

/* --- chain B: the seed-shipped same-record state pair ---------------------- */
const PERSONS = seed('rsc', 2);
const PERSON_STATE_INFO = seed('rsc', 19);
const PERSON_STATE_CHECK = seed('rsc', 156);
/** rsc156's declared target: the seed user-situation vocabulary. */
const STATE_TARGET = seed('dd', 174);
const RELATION_TYPE = seed('dd', 151);

const created: { table: string; sectionTipo: string; sectionId: number }[] = [];

async function matrixTableOf(sectionTipo: string): Promise<string> {
	return (await getMatrixTableFromTipo(sectionTipo)) as string;
}

async function scratch(sectionTipo: string): Promise<number> {
	const sectionId = await createSectionRecord(sectionTipo, -1);
	created.push({ table: await matrixTableOf(sectionTipo), sectionTipo, sectionId });
	return sectionId;
}

async function setColumn(
	sectionTipo: string,
	sectionId: number,
	column: string,
	componentTipo: string,
	items: unknown[],
): Promise<void> {
	const table = await matrixTableOf(sectionTipo);
	await sql.unsafe(
		`UPDATE ${table} SET ${column} = COALESCE(${column}, '{}'::jsonb) || jsonb_build_object($1::text, $2::text::jsonb)
		 WHERE section_tipo = $3 AND section_id = $4`,
		[componentTipo, JSON.stringify(items), sectionTipo, sectionId],
	);
}

const locatorOf = (sectionTipo: string, sectionId: number | string, from: string, id = 1) => ({
	id,
	type: RELATION_TYPE,
	section_id: String(sectionId),
	section_tipo: sectionTipo,
	from_component_tipo: from,
});

let tsContext: Record<string, unknown>;
const chain = { archive: 0, coin: 0, person: 0 };

function saveRqo(
	model: string,
	tipo: string,
	sectionTipo: string,
	sectionId: number,
	value: Record<string, unknown>,
): Record<string, unknown> {
	return {
		action: 'save',
		dd_api: 'dd_core_api',
		source: {
			typo: 'source',
			type: 'component',
			action: 'save',
			model,
			tipo,
			section_tipo: sectionTipo,
			section_id: String(sectionId),
			mode: 'edit',
			lang: 'lg-nolan',
		},
		data: { changed_data: [{ action: 'insert', key: 0, value }] },
	};
}

async function tmRows(
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
): Promise<{ lang: string; data: unknown }[]> {
	return (await sql.unsafe(
		`SELECT lang, data FROM matrix_time_machine
		 WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3 ORDER BY id`,
		[sectionTipo, sectionId, componentTipo],
	)) as { lang: string; data: unknown }[];
}

async function storedMisc(
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
): Promise<unknown> {
	const table = await matrixTableOf(sectionTipo);
	const rows = (await sql.unsafe(
		`SELECT misc->$3 AS stored FROM ${table} WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId, componentTipo],
	)) as { stored: unknown }[];
	expect(rows.length).toBe(1); // the record exists: a null below is the column, not a miss
	return rows[0]?.stored ?? null;
}

beforeAll(async () => {
	await assertTestDatabase('info_observer_native');
	const token = createSession(-1, 'root', true);
	const session = getSession(token);
	const principal = await resolvePrincipal(-1);
	tsContext = {
		requestId: 'info_observer_native',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal,
	};

	chain.archive = await scratch(ARCHIVES);
	chain.coin = await scratch(COINS);
	await setColumn(ARCHIVES, chain.archive, 'relation', ARCHIVE_COINS_PORTAL, [
		locatorOf(COINS, chain.coin, ARCHIVE_COINS_PORTAL),
	]);
	await setColumn(COINS, chain.coin, 'number', COIN_WEIGHT, [{ id: 1, value: 4.5 }]);
	// test6139 carries a dato_default (dd64/1) the create stamps: clear it, or
	// the save below re-inserts a stored locator — a no-op that drives nothing.
	await setColumn(COINS, chain.coin, 'relation', COIN_USED, []);
	chain.person = await scratch(PERSONS);
}, 60_000);

afterAll(async () => {
	await assertTestDatabase('info_observer_native: sweep');
	const leaked: string[] = [];
	for (const row of created) {
		const deleted = (await sql.unsafe(
			`DELETE FROM ${row.table} WHERE section_tipo = $1 AND section_id = $2 RETURNING id`,
			[row.sectionTipo, row.sectionId],
		)) as unknown[];
		if (deleted.length === 0) leaked.push(`${row.sectionTipo}/${row.sectionId} (${row.table})`);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[row.sectionTipo, row.sectionId],
		);
		// the activity log rows the door's saves wrote about this record
		await sql.unsafe(
			`DELETE FROM matrix_activity WHERE section_tipo = 'dd542'
			   AND misc->'dd551'->0->'value'->>'section_tipo' = $1
			   AND misc->'dd551'->0->'value'->>'section_id' = $2`,
			[row.sectionTipo, String(row.sectionId)],
		);
	}
	if (leaked.length > 0) throw new Error(`Scratch sweep deleted nothing for: ${leaked.join(', ')}`);
});

describe('component_info observer recompute (twin of the retired differential)', () => {
	test('filter:{SQO} — coin save recomputes the archive observer: one TM row, misc untouched, no response item', async () => {
		const outcome = await dispatchRqo(
			saveRqo('component_radio_button', COIN_USED, COINS, chain.coin, {
				type: RELATION_TYPE,
				section_id: '1',
				section_tipo: USED_TARGET,
				from_component_tipo: COIN_USED,
			}) as never,
			tsContext as never,
		);
		expect(outcome.status).toBe(200);
		expect(outcome.body.ok).toBe(true);
		const items = (outcome.body as { data?: { data?: { tipo?: string }[] } }).data?.data ?? [];
		expect(items.length).toBeGreaterThan(0); // the saved component's own item
		expect(items.some((item) => item.tipo === ARCHIVE_INFO)).toBe(false);

		const tm = await tmRows(ARCHIVES, chain.archive, ARCHIVE_INFO);
		expect(tm.length).toBe(1);
		expect(tm[0]?.lang).toBe('lg-nolan');
		const weights = Object.fromEntries(
			(tm[0]?.data as { widget_id?: string; value?: unknown }[]).map((entry) => [
				entry.widget_id,
				entry.value,
			]),
		);
		expect(weights).toMatchObject({
			media_weight: 4.5,
			max_weight: 4.5,
			min_weight: 4.5,
			total_elements_weights: 1,
		});

		// the TM row IS what the single-widget channel computes for the record
		const widget = await dispatchRqo(
			{
				action: 'get_widget_data',
				dd_api: 'dd_component_info',
				options: { widget_name: 'get_archive_weights' },
				source: {
					typo: 'source',
					type: 'widget',
					tipo: ARCHIVE_INFO,
					section_tipo: ARCHIVES,
					section_id: String(chain.archive),
					mode: 'edit',
				},
			} as never,
			tsContext as never,
		);
		expect((widget.body as { data?: unknown }).data).toEqual(tm[0]?.data as never);

		expect(await storedMisc(ARCHIVES, chain.archive, ARCHIVE_INFO)).toBeNull();
	}, 30_000);

	test('filter:false — same-record state observer rides the save response (dual keys) + one TM row', async () => {
		const outcome = await dispatchRqo(
			saveRqo('component_check_box', PERSON_STATE_CHECK, PERSONS, chain.person, {
				type: RELATION_TYPE,
				section_id: '1',
				section_tipo: STATE_TARGET,
				from_component_tipo: PERSON_STATE_CHECK,
			}) as never,
			tsContext as never,
		);
		expect(outcome.status).toBe(200);
		expect(outcome.body.ok).toBe(true);
		const items =
			(outcome.body as { data?: { data?: Record<string, unknown>[] } }).data?.data ?? [];
		const stateItem = items.find((item) => item.tipo === PERSON_STATE_INFO);
		expect(stateItem).toBeDefined();
		const entries = (stateItem?.entries ?? []) as Record<string, unknown>[];
		expect(entries.length).toBeGreaterThan(0);
		for (const entry of entries) {
			// WC-026 dual keys on the read/echo path
			expect(entry.id).toBeDefined();
			expect(entry.widget_id).toBeDefined();
			expect(entry.id).toBe(entry.widget_id);
		}

		const tm = await tmRows(PERSONS, chain.person, PERSON_STATE_INFO);
		expect(tm.length).toBe(1);
		expect(tm[0]?.lang).toBe('lg-nolan');
		expect(Array.isArray(tm[0]?.data)).toBe(true);
		expect((tm[0]?.data as unknown[]).length).toBeGreaterThan(0);

		expect(await storedMisc(PERSONS, chain.person, PERSON_STATE_INFO)).toBeNull();
	}, 30_000);

	test('a saver without a grant on the observer gets no value of it; one with the grant does (RDA-024)', async () => {
		await installAclIdentityFixture();
		try {
			const person = await scratch(PERSONS);
			const level = async (value: number) => {
				await sql.unsafe(
					`UPDATE matrix_profiles SET misc = jsonb_set(misc, '{dd774}', $1::text::jsonb)
					 WHERE section_tipo = 'dd234' AND section_id = $2`,
					[
						JSON.stringify([
							{ id: 1, tipo: PERSONS, section_tipo: PERSONS, value: 2 },
							{ id: 2, tipo: PERSON_STATE_CHECK, section_tipo: PERSONS, value: 2 },
							{ id: 3, tipo: PERSON_STATE_INFO, section_tipo: PERSONS, value },
						]),
						ACL_NON_ADMIN_PROFILE_ID,
					],
				);
				clearAclIdentityCaches();
			};
			const { filterTipo } = await getSectionDefaultsSpec(PERSONS);
			if (filterTipo !== null) {
				await setColumn(PERSONS, person, 'relation', filterTipo, [
					{
						id: 1,
						type: 'dd675',
						section_tipo: 'dd153',
						section_id: ACL_PROJECT_ID,
						from_component_tipo: filterTipo,
					},
				]);
			}
			const session = getSession(createSession(ACL_NON_ADMIN_USER_ID, 'editor', false));
			const saveAsEditor = async () => {
				await setColumn(PERSONS, person, 'relation', PERSON_STATE_CHECK, []);
				const outcome = await dispatchRqo(
					saveRqo('component_check_box', PERSON_STATE_CHECK, PERSONS, person, {
						type: RELATION_TYPE,
						section_id: '1',
						section_tipo: STATE_TARGET,
						from_component_tipo: PERSON_STATE_CHECK,
					}) as never,
					{
						requestId: 'info_observer_native_rda024',
						clientIp: '127.0.0.1',
						session,
						csrfCandidate: session?.csrfToken ?? null,
						principal: await resolvePrincipal(ACL_NON_ADMIN_USER_ID),
					} as never,
				);
				expect(outcome.status, JSON.stringify(outcome.body)).toBe(200);
				return (
					(outcome.body as { data?: { data?: Record<string, unknown>[] } }).data?.data ?? []
				).filter((item) => item.tipo === PERSON_STATE_INFO);
			};
			await level(1);
			const [granted] = await saveAsEditor(); // CONTROL
			expect((granted?.entries as unknown[]).length).toBeGreaterThan(0);
			await level(0);
			expect(await saveAsEditor()).toEqual([]);
		} finally {
			await removeAclIdentityFixture();
		}
	}, 30_000);
});
