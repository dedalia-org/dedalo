/**
 * A COVERED observer slot (a set_dato_external mirror) is DERIVED data: a hand
 * write of it through the record-write chokepoint is REFUSED
 * (`record.derived_slot`) whenever it changes the slot's item MULTISET — an
 * add, a remove, a swap. A pure PERMUTATION lands: the recompute's
 * order-preserving merge keeps a curator's order, so a reorder never vanishes
 * (drag-reorder, sort_data, the declared-order reconcile). The observer
 * machinery itself (the recompute's own door) keeps writing. An importer
 * REPORTS AND SKIPS a covered column (the rest of the row lands).
 *
 * Owner ruling 2026-11-27 (S7, the U11 unit), replacing the stated limit of
 * WC-2026-09-30-record-write-obligation-ledger ("an ordinary save of a covered
 * slot stands until the next recompute") — see that entry's dated addendum.
 *
 * WHAT WAS WRONG: a curator's add/remove on a mirror portal landed, then
 * silently vanished at the next recompute (any referencer save) — a hand edit
 * of derived data that the system threw away without saying so.
 *
 * SITUATION (the generic `test` TLD, built at runtime): a test6099 host whose
 * covered mirror test6157 lists the test6100 coins whose test6230 points at the
 * host (law inverse_search). Three coins are pointed at the host through
 * saveComponentData — the MACHINERY builds the mirror (leg g is its control) —
 * plus one coin that never points at it. Every record and its TM / activity rows
 * are swept in afterAll; suite DB only (assertTestDatabase).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../../src/config/config.ts';
import { getCounters } from '../../src/core/api/counters.ts';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { ERROR_REGISTRY } from '../../src/core/errors/registry.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { isCoveredObserverTipo } from '../../src/core/section/record/observers.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import type { ImportFileReport } from '../../src/core/tools/import_wire.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import { sweepActivityRows } from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

registerSessionCleanup();

const HOST_SECTION = 'test6099';
const MIRROR = 'test6157';
const COIN_SECTION = 'test6100';
const COIN_POINTER = 'test6230';
const TEXT = 'test6110';
const USER_ID = -1;
const IMPORT_USER = 987_673; // this gate's own import dir

let TABLE = '';
let tsContext: Record<string, unknown>;
const hosts: number[] = [];
const coins: number[] = [];
const bulkProcessIds: number[] = [];
const importDir = resolve(config.media.rootPath ?? '', 'import/files', String(IMPORT_USER));

const coinLocator = (coin: number, from = COIN_POINTER, section = HOST_SECTION) => ({
	type: 'dd151',
	section_tipo: section,
	section_id: coin,
	from_component_tipo: from,
});

async function newHost(): Promise<number> {
	const id = await createSectionRecord(HOST_SECTION, USER_ID);
	hosts.push(id);
	return id;
}

async function newCoin(): Promise<number> {
	const id = await createSectionRecord(COIN_SECTION, USER_ID);
	coins.push(id);
	return id;
}

/** Point a coin at a host — a normal save: the mirror recompute (the machinery) runs. */
async function pointCoin(coin: number, host: number): Promise<void> {
	const result = await saveComponentData({
		componentTipo: COIN_POINTER,
		sectionTipo: COIN_SECTION,
		sectionId: coin,
		lang: 'lg-nolan',
		userId: USER_ID,
		changedData: [{ action: 'set_data', id: null, value: [coinLocator(host)] }] as never,
	});
	expect(result.ok, result.message).toBe(true);
}

/** The stored mirror items, as stored (bytes and order). */
async function mirrorItems(host: number): Promise<Record<string, unknown>[]> {
	const rows = (await sql.unsafe(
		`SELECT relation->$1 AS v FROM "${TABLE}" WHERE section_tipo = $2 AND section_id = $3`,
		[MIRROR, HOST_SECTION, host],
	)) as { v: Record<string, unknown>[] | null }[];
	return rows[0]?.v ?? [];
}

const listed = async (host: number): Promise<number[]> =>
	(await mirrorItems(host)).map((item) => Number(item.section_id));

async function mirrorText(host: number): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT (relation->$1)::text AS v FROM "${TABLE}" WHERE section_tipo = $2 AND section_id = $3`,
		[MIRROR, HOST_SECTION, host],
	)) as { v: string | null }[];
	return rows[0]?.v ?? null;
}

async function tmCount(host: number): Promise<number> {
	const rows = (await sql.unsafe(
		'SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
		[HOST_SECTION, host],
	)) as { n: number }[];
	return rows[0]?.n ?? 0;
}

/** A host whose mirror the machinery filled with three coins, plus a coin it does not list. */
async function seededHost(): Promise<{ host: number; listedCoins: number[]; stranger: number }> {
	const host = await newHost();
	const listedCoins = [await newCoin(), await newCoin(), await newCoin()];
	for (const coin of listedCoins) await pointCoin(coin, host);
	expect(await listed(host), 'FLOOR: the machinery built the mirror').toEqual(listedCoins);
	return { host, listedCoins, stranger: await newCoin() };
}

/** A hand save of the mirror (set_data of a whole value). */
function saveMirror(host: number, value: unknown[]) {
	return saveComponentData({
		componentTipo: MIRROR,
		sectionTipo: HOST_SECTION,
		sectionId: host,
		lang: 'lg-nolan',
		userId: USER_ID,
		changedData: [{ action: 'set_data', id: null, value }] as never,
	});
}

async function refusalOf(run: () => Promise<unknown>): Promise<DedaloError | string> {
	try {
		const value = (await run()) as { ok?: boolean; message?: string } | undefined;
		return `served: ok=${String(value?.ok)} ${value?.message ?? ''}`;
	} catch (error) {
		if (error instanceof DedaloError) return error;
		return `threw non-DedaloError: ${String(error)}`;
	}
}

const codeOf = (outcome: DedaloError | string): string =>
	outcome instanceof DedaloError ? outcome.code : outcome;

/** A refusing leg: record.derived_slot naming the slot; bytes and TM count unchanged. */
async function expectDerivedSlotRefused(host: number, run: () => Promise<unknown>): Promise<void> {
	const bytes = await mirrorText(host);
	const tm = await tmCount(host);
	const before = getCounters().record_derived_slot_refused ?? 0;
	const outcome = await refusalOf(run);
	expect(codeOf(outcome)).toBe('record.derived_slot');
	if (outcome instanceof DedaloError) {
		expect(outcome.coordinates?.tipo).toBe(MIRROR);
		expect(outcome.coordinates?.section_tipo).toBe(HOST_SECTION);
		expect(Number(outcome.coordinates?.section_id)).toBe(host);
	}
	expect((getCounters().record_derived_slot_refused ?? 0) - before).toBe(1);
	expect(await mirrorText(host), 'the refused write changed the stored mirror').toBe(bytes);
	expect(await tmCount(host), 'the refused write left a Time Machine row').toBe(tm);
}

async function importCsv(
	csv: string,
	columnsMap: Record<string, unknown>[],
	file: string,
): Promise<ImportFileReport> {
	writeFileSync(resolve(importDir, file), csv);
	const loaded = await getLoadedTool('tool_import_dedalo_csv');
	const res = await mustGet(loaded?.module.apiActions.import_files, 'import_files').handler({
		principal: await resolvePrincipal(USER_ID),
		userId: IMPORT_USER,
		background: false,
		options: {
			files: [
				{
					file,
					section_tipo: HOST_SECTION,
					bulk_process_label: file,
					ar_columns_map: columnsMap,
				},
			],
		},
	});
	const report = (res.data as { files: ImportFileReport[] }).files[0] as ImportFileReport;
	if (report.bulk_process_id !== null) bulkProcessIds.push(report.bulk_process_id);
	return report;
}

const csvQuote = (value: string): string => `"${value.replace(/"/g, '""')}"`;

describe.if(DB_READY)('a covered observer slot refuses a hand write that changes its items', () => {
	beforeAll(async () => {
		await assertTestDatabase('covered_slot_write_refusal_native');
		// The situation, asserted through the engine — drift reddens here.
		expect(await isCoveredObserverTipo(MIRROR)).toBe(true);
		TABLE = (await getMatrixTableFromTipo(HOST_SECTION)) ?? '';
		expect(TABLE).toBe('matrix_test');
		mkdirSync(importDir, { recursive: true });
		const token = createSession(USER_ID, 'root', true);
		const session = getSession(token);
		tsContext = {
			requestId: 'covered_slot_write_refusal_native',
			clientIp: '127.0.0.1',
			session,
			csrfCandidate: session?.csrfToken ?? null,
			principal: await resolvePrincipal(USER_ID),
		};
	}, 60_000);

	afterAll(async () => {
		await assertTestDatabase('covered_slot_write_refusal_native: sweep');
		for (const id of hosts) await cleanScratchRecord(HOST_SECTION, id);
		for (const id of coins) await cleanScratchRecord(COIN_SECTION, id);
		await sweepActivityRows(HOST_SECTION, hosts);
		await sweepActivityRows(COIN_SECTION, coins);
		for (const run of bulkProcessIds) {
			await sql.unsafe(
				`DELETE FROM matrix_notes WHERE section_tipo = 'dd800' AND section_id = $1`,
				[run],
			);
			await sql.unsafe(
				`DELETE FROM matrix_time_machine WHERE section_tipo = 'dd800' AND section_id = $1`,
				[run],
			);
		}
		rmSync(importDir, { recursive: true, force: true });
	}, 60_000);

	test('a. adding a locator to the mirror → record.derived_slot, nothing written', async () => {
		const { host, listedCoins, stranger } = await seededHost();
		const items = await mirrorItems(host);
		await expectDerivedSlotRefused(host, () =>
			saveMirror(host, [...items, coinLocator(stranger, MIRROR, COIN_SECTION)]),
		);
		expect(await listed(host)).toEqual(listedCoins);
	}, 60_000);

	test('b. removing an item → refused', async () => {
		const { host } = await seededHost();
		const items = await mirrorItems(host);
		await expectDerivedSlotRefused(host, () => saveMirror(host, items.slice(1)));
	}, 60_000);

	test('c. same length, one item SWAPPED for another → refused (not a length check)', async () => {
		const { host, stranger } = await seededHost();
		const items = await mirrorItems(host);
		const swapped = [{ ...items[0], section_id: stranger }, items[1], items[2]];
		await expectDerivedSlotRefused(host, () => saveMirror(host, swapped));
	}, 60_000);

	test('d. a pure PERMUTATION lands — the order is stored and history written', async () => {
		const { host, listedCoins } = await seededHost();
		const items = await mirrorItems(host);
		const tm = await tmCount(host);
		const result = await saveMirror(host, [items[2], items[0], items[1]]);
		expect(result.ok, result.message).toBe(true);
		const [first, second, third] = listedCoins;
		expect(await listed(host)).toEqual([third, first, second] as number[]);
		expect(await tmCount(host)).toBeGreaterThan(tm);
	}, 60_000);

	test('e. the identical value is no refusal', async () => {
		const { host, listedCoins } = await seededHost();
		const items = await mirrorItems(host);
		const result = await saveMirror(host, items);
		expect(result.ok, result.message).toBe(true);
		expect(await listed(host)).toEqual(listedCoins);
	}, 60_000);

	test('f. an atomic INSERT (the append entry) on the mirror → refused', async () => {
		const { host, stranger } = await seededHost();
		await expectDerivedSlotRefused(host, () =>
			saveComponentData({
				componentTipo: MIRROR,
				sectionTipo: HOST_SECTION,
				sectionId: host,
				lang: 'lg-nolan',
				userId: USER_ID,
				changedData: [
					{
						action: 'insert',
						id: null,
						value: {
							section_tipo: COIN_SECTION,
							section_id: stranger,
							from_component_tipo: MIRROR,
						},
					},
				] as never,
			}),
		);
	}, 60_000);

	test('g. CONTROL — the machinery keeps writing: a referencer save recomputes the mirror', async () => {
		const host = await newHost();
		const coin = await newCoin();
		expect(await listed(host)).toEqual([]);
		await pointCoin(coin, host);
		expect(await listed(host)).toEqual([coin]);
		await saveComponentData({
			componentTipo: COIN_POINTER,
			sectionTipo: COIN_SECTION,
			sectionId: coin,
			lang: 'lg-nolan',
			userId: USER_ID,
			changedData: [{ action: 'set_data', id: null, value: [] }] as never,
		});
		expect(await listed(host), 'the recompute dropped the departed referencer').toEqual([]);
	}, 60_000);

	test('h. the dispatch wire: the envelope carries record.derived_slot with its registry status', async () => {
		const { host, stranger } = await seededHost();
		const bytes = await mirrorText(host);
		const result = await dispatchRqo(
			{
				action: 'save',
				dd_api: 'dd_core_api',
				prevent_lock: true,
				source: {
					typo: 'source',
					type: 'component',
					model: 'component_portal',
					tipo: MIRROR,
					section_tipo: HOST_SECTION,
					section_id: String(host),
					mode: 'edit',
					lang: 'lg-nolan',
					action: null,
				},
				data: {
					section_id: String(host),
					section_tipo: HOST_SECTION,
					tipo: MIRROR,
					lang: 'lg-nolan',
					from_component_tipo: MIRROR,
					changed_data: [
						{
							action: 'insert',
							id: null,
							value: {
								section_tipo: COIN_SECTION,
								section_id: stranger,
								from_component_tipo: MIRROR,
							},
						},
					],
				},
			} as unknown as Rqo,
			tsContext as never,
		);
		const body = result.body as { ok?: boolean; error?: { code?: string } };
		expect(body.ok).toBe(false);
		expect(body.error?.code).toBe('record.derived_slot');
		expect(result.status).toBe(ERROR_REGISTRY['record.derived_slot'].status);
		expect(await mirrorText(host)).toBe(bytes);
	}, 60_000);

	test('j. a CSV column on the mirror is REPORTED and SKIPPED — the rest of the row lands', async () => {
		const { host, listedCoins, stranger } = await seededHost();
		const bytes = await mirrorText(host);
		const mirrorCell = JSON.stringify([
			{ section_tipo: COIN_SECTION, section_id: stranger, from_component_tipo: MIRROR },
		]);
		const textCell = JSON.stringify({ 'lg-eng': ['zz covered slot csv'] });
		const csv = `section_id;${MIRROR};${TEXT}\n${host};${csvQuote(mirrorCell)};${csvQuote(textCell)}\n`;
		const report = await importCsv(
			csv,
			[
				{ tipo: 'section_id', model: 'section_id' },
				{ tipo: MIRROR, model: 'component_portal', checked: true, map_to: MIRROR },
				{ tipo: TEXT, model: 'component_input_text', checked: true, map_to: TEXT },
			],
			'covered_slot.csv',
		);
		const failed = (report.failed ?? []) as { component_tipo?: string; msg?: string }[];
		expect(
			failed.map((issue) => issue.component_tipo),
			JSON.stringify(report),
		).toEqual([MIRROR]);
		expect(failed[0]?.msg ?? '').toContain('derived');
		expect(await mirrorText(host), 'the mirror column was imported').toBe(bytes);
		expect(await listed(host)).toEqual(listedCoins);
		const text = (await sql.unsafe(
			`SELECT string->$1 AS v FROM "${TABLE}" WHERE section_tipo = $2 AND section_id = $3`,
			[TEXT, HOST_SECTION, host],
		)) as { v: { value?: unknown }[] | null }[];
		expect(
			JSON.stringify(text[0]?.v ?? null),
			'the rest of the row did not land (the covered column failed the whole row)',
		).toContain('zz covered slot csv');
	}, 60_000);
});
