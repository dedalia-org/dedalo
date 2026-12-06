/**
 * dd_component_info `get_widget_data` — the single-widget compute channel (the
 * client widget_common.js autoload path and the async widgets' ONLY delivery),
 * driven through the real door (`dispatchRqo`) with a root session.
 *
 * TS-native twin of the retired live-PHP differential (req-10 / Dec-21, owner
 * ruling 2026-11-27: a green native may declare @twin-of when it asserts the
 * same contract on the test TLD). Each leg of the differential, re-expressed as
 * a pinned expectation over a situation this file BUILDS:
 *
 *  1. state widget (seed-shipped persons section, scratch record → REAL seed
 *     vocabulary rows): success envelope, non-empty items, and every `total`
 *     item carries the source-locator count `items` (integer > 0) whose value is
 *     the published divisor of its own details
 *     (WC-2026-08-03-state-widget-total-source-count);
 *  2. get_archive_weights (the cloned `test` archive): a scratch archive whose
 *     COINS portal names three SCRATCH coins (never the corpus archive, so this
 *     file owns no shared corpus scope) — every output id pinned literally;
 *  3. unknown widget_name ⇒ `widget.not_defined` at its registry status;
 *  4. a widget-less tipo ⇒ `widget.empty`;
 *  5. user_activity (async — this channel is its only delivery): the three-tier
 *     totals over a scratch dd1521 stats day (a PHP-era `dd700` what item, read
 *     through the legacy map — WC-2026-10-12-user-activity-what-labels) plus a
 *     today matrix_activity row (WC-2026-08-12-user-activity-full-history).
 *
 * Scratch hygiene: every row is tracked with its RESOLVED table and swept in
 * afterAll with its matrix_time_machine tail AND the matrix_activity rows that
 * name it (create_record's NEW); a sweep that deletes nothing, or leaves an
 * activity row naming a minted record, is red. The hand-written activity row's
 * id comes from the table's sequence — no reserved id band.
 *
 * @twin-of      test/parity/get_widget_data_differential.test.ts
 * @twin-status  retired
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { dbTimestamp } from '../../src/core/db/db_timestamp.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { CATEGORY_STATUS, type ErrorCode, specOf } from '../../src/core/errors/registry.ts';
import { getLabels } from '../../src/core/labels/catalog.ts';
import { termByTipo } from '../../src/core/ontology/labels.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { currentDataLang } from '../../src/core/resolve/request_lang.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { countRecordActivityRows, sweepRecordActivityRows } from '../helpers/activity_rows.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

/**
 * Seed-shipped ontology, spelled so the install-TLD census does not read it as
 * an install binding (the pilot's `seed()` convention).
 */
const seed = (tld: string, id: number): string => `${tld}${id}`;

/* --- the cloned archive situation ----------------------------------------- */
const ARCHIVES = 'test6099';
const COINS = 'test6100';
const ARCHIVE_COINS_PORTAL = 'test6157';
const ARCHIVE_INFO = 'test6400';
const COIN_USED = 'test6139';
const COIN_WEIGHT = 'test6207';
/** The 'used' flag's declared target, the seed yes/no vocabulary: 1 = yes (2 = no, skipped). */
const USED_TARGET = seed('dd', 64);

/* --- the seed-shipped state situation ------------------------------------- */
const PERSONS = seed('rsc', 2);
const PERSON_STATE_INFO = seed('rsc', 19);
const PERSON_STATE_CHECK = seed('rsc', 156);
const PERSON_ACCESS = seed('rsc', 80);
/** A component of the persons section that defines NO widgets at all. */
const WIDGETLESS = seed('rsc', 21);
/** rsc156's declared target (the 'situation' column) and rsc80's (the 'state' column). */
const SITUATION_TARGET = seed('dd', 174);
const STATE_TARGET = seed('dd', 501);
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

const locatorOf = (sectionTipo: string, sectionId: number | string, from: string, id = 1) => ({
	id,
	type: RELATION_TYPE,
	section_id: String(sectionId),
	section_tipo: sectionTipo,
	from_component_tipo: from,
});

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

let tsContext: Record<string, unknown>;

const fixtures = { stateRecord: 0, archive: 0, user: 0 };

function widgetRqo(
	tipo: string,
	sectionTipo: string,
	sectionId: number | string,
	widgetName: string,
	mode = 'edit',
): Record<string, unknown> {
	return {
		action: 'get_widget_data',
		dd_api: 'dd_component_info',
		options: { widget_name: widgetName },
		source: {
			typo: 'source',
			type: 'widget',
			tipo,
			section_tipo: sectionTipo,
			section_id: String(sectionId),
			mode,
		},
	};
}

async function call(rqo: Record<string, unknown>) {
	return dispatchRqo(structuredClone(rqo) as never, tsContext as never);
}

async function expectRefusal(rqo: Record<string, unknown>, code: ErrorCode): Promise<void> {
	const outcome = await call(rqo);
	expect(outcome.status).toBe(CATEGORY_STATUS[specOf(code).category]);
	expect(outcome.body.ok).toBe(false);
	expect((outcome.body as { error?: { code?: string } }).error?.code).toBe(code);
}

/** The PHP round (half away from zero) the widgets use, to 2 decimals. */
const round2 = (value: number): number =>
	(Math.sign(value) * Math.round(Math.abs(value) * 100)) / 100;

beforeAll(async () => {
	await assertTestDatabase('get_widget_data_native');
	const token = createSession(-1, 'root', true);
	const session = getSession(token);
	const principal = await resolvePrincipal(-1);
	tsContext = {
		requestId: 'get_widget_data_native',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal,
	};

	// state widget host: a scratch persons record pointing at REAL seed vocab rows
	fixtures.stateRecord = await scratch(PERSONS);
	await setColumn(PERSONS, fixtures.stateRecord, 'relation', PERSON_STATE_CHECK, [
		locatorOf(SITUATION_TARGET, 1, PERSON_STATE_CHECK),
	]);
	await setColumn(PERSONS, fixtures.stateRecord, 'relation', PERSON_ACCESS, [
		locatorOf(STATE_TARGET, 2, PERSON_ACCESS),
	]);

	// get_archive_weights host: a scratch archive over three SCRATCH coins, all
	// 'used' (dd64/1), weights [4.5], [3, 5] and [2.25] — per-coin means
	// 4.5 / 4 / 2.25, so mean 3.58, max 4.5, min 2.25, count 3.
	fixtures.archive = await scratch(ARCHIVES);
	const weights = [[4.5], [3, 5], [2.25]];
	const coins: number[] = [];
	for (const coinWeights of weights) {
		const coin = await scratch(COINS);
		coins.push(coin);
		await setColumn(COINS, coin, 'relation', COIN_USED, [locatorOf(USED_TARGET, 1, COIN_USED)]);
		await setColumn(
			COINS,
			coin,
			'number',
			COIN_WEIGHT,
			coinWeights.map((value, index) => ({ id: index + 1, value })),
		);
	}
	await setColumn(
		ARCHIVES,
		fixtures.archive,
		'relation',
		ARCHIVE_COINS_PORTAL,
		coins.map((coin, index) => locatorOf(COINS, coin, ARCHIVE_COINS_PORTAL, index + 1)),
	);

	// user_activity: scratch dd128 user + one saved dd1521 stats day (2 days
	// ago — tier 1) + one matrix_activity row TODAY (tier 2).
	fixtures.user = await scratch('dd128');
	const usersTable = await matrixTableOf('dd128');
	await sql.unsafe(
		`UPDATE ${usersTable} SET string = COALESCE(string, '{}'::jsonb) || jsonb_build_object('dd132'::text, $1::text::jsonb)
		 WHERE section_tipo = 'dd128' AND section_id = $2`,
		[JSON.stringify([{ id: 1, lang: 'lg-nolan', value: 'Widget Probe' }]), fixtures.user],
	);
	const userLocator = (from: string) => [
		{
			id: 1,
			type: 'dd151',
			section_id: String(fixtures.user),
			section_tipo: 'dd128',
			from_component_tipo: from,
		},
	];
	const statsId = await scratch('dd1521');
	const statsTable = await matrixTableOf('dd1521');
	const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3600 * 1000);
	await sql.unsafe(
		`UPDATE ${statsTable} SET
		   relation = COALESCE(relation, '{}'::jsonb) || jsonb_build_object('dd1522'::text, $1::text::jsonb),
		   string = COALESCE(string, '{}'::jsonb) || jsonb_build_object('dd1531'::text, $2::text::jsonb),
		   date = COALESCE(date, '{}'::jsonb) || jsonb_build_object('dd1530'::text, $3::text::jsonb),
		   misc = COALESCE(misc, '{}'::jsonb) || jsonb_build_object('dd1523'::text, $4::text::jsonb)
		 WHERE section_tipo = 'dd1521' AND section_id = $5`,
		[
			JSON.stringify(userLocator('dd1522')),
			JSON.stringify([{ id: 1, lang: 'lg-nolan', value: 'day' }]),
			JSON.stringify([
				{
					id: 1,
					start: {
						year: twoDaysAgo.getFullYear(),
						month: twoDaysAgo.getMonth() + 1,
						day: twoDaysAgo.getDate(),
						time:
							(twoDaysAgo.getFullYear() * 372 +
								twoDaysAgo.getMonth() * 31 +
								(twoDaysAgo.getDate() - 1)) *
							86400,
					},
				},
			]),
			JSON.stringify([
				{
					id: 1,
					lang: 'lg-nolan',
					value: [
						// a PHP-era item keyed by the retired label TIPO with a baked
						// label — read through the legacy map (dd700 → 'save'), never
						// resolved (WC-2026-10-12-user-activity-what-labels)
						{ type: 'what', tipo: 'dd700', value: 3, label: 'Guardar' },
						{ type: 'where', tipo: ARCHIVES, value: 2 },
						{ type: 'when', hour: 10, value: 5 },
					],
				},
			]),
			statsId,
		],
	);
	// today's live activity row — TODAY computed at run time and the timestamp
	// in DEDALO_TIMEZONE wall-clock (dbTimestamp, never now(): the S1-03 lesson).
	const today = new Date();
	// The id comes from the table's own sequence (RETURNING), never a picked
	// constant: there is NO reserved section_id band (AGENTS.md) — a literal id
	// could collide with, and its sweep delete, a genuine row.
	const inserted = (await sql.unsafe(
		`INSERT INTO matrix_activity (section_tipo, timestamp, relation, string, date)
		 VALUES ('dd542', $4, $1::text::jsonb, $2::text::jsonb, $3::text::jsonb)
		 RETURNING section_id`,
		[
			JSON.stringify({
				dd543: userLocator('dd543'),
				dd545: [
					{ type: 'dd151', section_id: '6', section_tipo: 'dd42', from_component_tipo: 'dd545' },
				],
			}),
			JSON.stringify({ dd546: [{ lang: 'lg-nolan', value: ARCHIVES }] }),
			JSON.stringify({
				dd547: [
					{
						start: {
							year: today.getFullYear(),
							month: today.getMonth() + 1,
							day: today.getDate(),
							hour: 14,
						},
					},
				],
			}),
			dbTimestamp(),
		],
	)) as { section_id: number }[];
	const activityId = Number(inserted[0]?.section_id);
	expect(activityId).toBeGreaterThan(0);
	created.push({ table: 'matrix_activity', sectionTipo: 'dd542', sectionId: activityId });
}, 60_000);

afterAll(async () => {
	await assertTestDatabase('get_widget_data_native: sweep');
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
	}
	if (leaked.length > 0) throw new Error(`Scratch sweep deleted nothing for: ${leaked.join(', ')}`);
	// Activity residue is residue too: sweep the rows naming each minted record
	// (create_record's NEW, every save's row), then prove none survives.
	const minted = created.filter((row) => row.table !== 'matrix_activity');
	for (const row of minted) await sweepRecordActivityRows(row.sectionTipo, [row.sectionId]);
	const residue: string[] = [];
	for (const row of minted) {
		const n = await countRecordActivityRows(row.sectionTipo, [row.sectionId]);
		if (n > 0) residue.push(`${row.sectionTipo}/${row.sectionId} ×${n}`);
	}
	if (residue.length > 0) throw new Error(`Activity rows survive the sweep: ${residue.join(', ')}`);
});

interface StateItem {
	widget?: string;
	key?: number;
	widget_id?: string;
	lang?: string | null;
	value?: unknown;
	column?: string;
	type?: string;
	items?: unknown;
}

describe('dd_component_info get_widget_data (twin of the retired differential)', () => {
	test('state widget: success, and every total publishes its divisor `items` (WC-2026-08-03)', async () => {
		const outcome = await call(
			widgetRqo(PERSON_STATE_INFO, PERSONS, fixtures.stateRecord, 'state'),
		);
		expect(outcome.status).toBe(200);
		expect(outcome.body.ok).toBe(true);
		const data = (outcome.body as { data?: StateItem[] }).data ?? [];
		expect(data.length).toBeGreaterThan(0);
		const totals = data.filter((item) => item.type === 'total');
		expect(totals.length).toBeGreaterThan(0);
		let reconciled = 0;
		for (const total of totals) {
			expect(total.widget).toBe('state');
			expect(Number.isInteger(total.items)).toBe(true);
			expect(total.items as number).toBeGreaterThan(0);
			const details = data.filter(
				(item) =>
					item.type === 'detail' &&
					item.key === total.key &&
					item.widget_id === total.widget_id &&
					item.column === total.column,
			);
			// A non-translatable leaf (detail lang lg-nolan) divides by 1 lang, so
			// the total IS round(sum(details) / items, 2) — the client's reconcile.
			if (details.length > 0 && details.every((item) => item.lang === 'lg-nolan')) {
				const sum = details.reduce((acc, item) => acc + Math.trunc(Number(item.value) || 0), 0);
				expect(total.value).toBe(round2(sum / (total.items as number)));
				reconciled++;
			}
		}
		// non-vacuity: the reconcile ran on at least one total
		expect(reconciled).toBeGreaterThan(0);
	});

	test('get_archive_weights: mean / max / min / count over three scratch coins', async () => {
		const outcome = await call(
			widgetRqo(ARCHIVE_INFO, ARCHIVES, fixtures.archive, 'get_archive_weights'),
		);
		expect(outcome.status).toBe(200);
		expect(outcome.body.ok).toBe(true);
		const data = (outcome.body as { data?: { widget_id?: string; value?: unknown }[] }).data ?? [];
		const byId = Object.fromEntries(data.map((item) => [item.widget_id, item.value]));
		expect(byId).toMatchObject({
			media_weight: 3.58,
			max_weight: 4.5,
			min_weight: 2.25,
			total_elements_weights: 3,
		});
		// no diameters were saved: those outputs are present and null
		expect(byId.media_diameter).toBeNull();
		for (const item of data)
			expect((item as { widget?: string }).widget).toBe('get_archive_weights');
	});

	test('unknown widget_name ⇒ widget.not_defined', async () => {
		await expectRefusal(
			widgetRqo(ARCHIVE_INFO, ARCHIVES, fixtures.archive, 'no_such_widget'),
			'widget.not_defined',
		);
	});

	test('a widget-less tipo ⇒ widget.empty', async () => {
		await expectRefusal(
			widgetRqo(WIDGETLESS, PERSONS, fixtures.stateRecord, 'state'),
			'widget.empty',
		);
	});

	test('user_activity (async): saved stats day + today merged, catalog what labels', async () => {
		const outcome = await call(widgetRqo('dd1537', 'dd128', fixtures.user, 'user_activity'));
		expect(outcome.status).toBe(200);
		expect(outcome.body.ok).toBe(true);
		const value = (outcome.body as { data?: { value?: Record<string, unknown> }[] }).data?.[0]
			?.value as Record<string, unknown>;
		expect(value).toBeDefined();
		// The labels resolve in the session's data lang (a fresh session carries
		// none, so the door falls back to the same default this probe reads).
		const sessionLang = (tsContext.session as { dataLang?: string | null } | undefined)?.dataLang;
		const dataLang = sessionLang ?? currentDataLang();
		const labels = await getLabels(dataLang);
		expect(typeof labels.save).toBe('string');
		expect(typeof labels.edit).toBe('string');
		const whereLabel = await termByTipo(ARCHIVES, dataLang);
		expect(typeof whereLabel).toBe('string');
		expect(value.what).toEqual([
			{ key: 'save', label: labels.save, value: 3 },
			{ key: 'edit', label: labels.edit, value: 1 },
		] as never);
		expect(value.where).toEqual([{ key: ARCHIVES, label: whereLabel, value: 3 }] as never);
		expect(value.who).toEqual([] as never);
		const zeroWhen = Array.from({ length: 24 }, (_, hour) => ({
			key: hour,
			label: String(hour).padStart(2, '0'),
			value: 0,
		}));
		expect(value.when).toEqual(
			zeroWhen.map((entry) =>
				entry.key === 10
					? { ...entry, value: 5 }
					: entry.key === 14
						? { ...entry, value: 1 }
						: entry,
			) as never,
		);
		expect(value.publish).toEqual([] as never);
	});
});
