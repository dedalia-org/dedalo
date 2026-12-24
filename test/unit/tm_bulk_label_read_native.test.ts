/**
 * RCD-42 — the Time Machine bulk-process LABEL read, and the read door's
 * stale-lock release (2026-11-28).
 *
 * tool_time_machine's get_bulk_process_label used to send a component source
 * with `action: 'get_value'` and no model: no route, not a component get_data,
 * so it fell through to the GENERIC section read — which (a) answered a whole
 * read envelope the client wrote into innerHTML ("[object Object]") and (b)
 * ran forceUnlockAllComponents, releasing every edit lock the admin held in
 * other tabs.
 *
 * PINNED:
 *   1. the stale-lock release runs on PHP's ONE door for it — `case 'search'`,
 *      i.e. `source.action ?? 'search'` (dd_core_api.php :2050/:2322): a read
 *      with any other action (the old 'get_value', any unrouted one) leaves
 *      the reader's locks alone; `search` and an absent action release them,
 *      except on a Time Machine list (RDA-879);
 *   2. the client's NEW request shape (component get_data, model
 *      component_input_text, on dd800/dd796) answers the label string the
 *      client extracts — and releases no lock.
 *
 * SITUATION: one scratch dd800 record (the seed-shipped bulk-process section,
 * label dd796) minted through the engine's own door and swept after; one
 * scratch lock owner (user 424942, a synthetic global admin principal), its
 * locks on test2/999942 swept after. Never root: root holds live locks.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getLockStatus, updateLockComponentsState } from '../../src/core/section/locks.ts';
import { routeSectionRead } from '../../src/core/section/read_facade.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { createBulkProcessRecord } from '../../src/core/tools/import_execute.ts';
import { sweepBulkRuns } from '../helpers/activity_rows.ts';

const OWNER_ID = 424942;
const OTHER = { user_id: 424943, full_username: 'Other tab probe' };
const OWNER: Principal = { userId: OWNER_ID, isGlobalAdmin: true, isDeveloper: false };
const TRIPLE = { section_id: '999942', section_tipo: 'test2', component_tipo: 'testmint1002' };
const LABEL = 'RCD-42 scratch bulk label';

let bulkId = 0;

async function holdLock(): Promise<void> {
	await sql`DELETE FROM dedalo_ts_component_locks WHERE section_tipo = ${TRIPLE.section_tipo} AND section_id = ${TRIPLE.section_id}`;
	const held = await updateLockComponentsState({
		...TRIPLE,
		action: 'focus',
		user_id: OWNER_ID,
		full_username: 'Owner probe',
	});
	expect(held.applied).toBe(true);
}

async function lockStillHeld(): Promise<boolean> {
	return (await getLockStatus({ ...TRIPLE, user_id: OTHER.user_id })).in_use;
}

/** The client's NEW label request (tool_time_machine.js get_bulk_process_label). */
function labelRqo(): Rqo {
	return {
		action: 'read',
		source: {
			typo: 'source',
			type: 'component',
			action: 'get_data',
			model: 'component_input_text',
			tipo: 'dd796',
			section_tipo: 'dd800',
			section_id: bulkId,
			mode: 'list',
			lang: 'lg-nolan',
		},
	} as unknown as Rqo;
}

/** Mirror of the client's extractor (bulk_process_label_from_response): the dd796 item's entries. */
function extractLabel(body: unknown): string | null {
	const items = (body as { data?: { data?: unknown[] } }).data?.data ?? [];
	const item = items.find((el) => (el as { tipo?: string }).tipo === 'dd796') as
		| { entries?: { value?: unknown }[] }
		| undefined;
	const found = (item?.entries ?? []).find(
		(entry) => typeof entry.value === 'string' && entry.value.trim() !== '',
	);
	return found ? (found.value as string) : null;
}

beforeAll(async () => {
	await assertTestDatabase('tm_bulk_label_read_native');
	bulkId = await createBulkProcessRecord('test2', OWNER_ID, { bulkLabel: LABEL });
});

afterAll(async () => {
	await sql`DELETE FROM dedalo_ts_component_locks WHERE section_tipo = ${TRIPLE.section_tipo} AND section_id = ${TRIPLE.section_id}`;
	if (bulkId > 0) await sweepBulkRuns([bulkId]);
});

describe('RCD-42 TM bulk label read + read-door lock release', () => {
	test('the OLD get_value source (no route, no model) releases no lock', async () => {
		await holdLock();
		await routeSectionRead(
			{
				action: 'read',
				source: {
					typo: 'source',
					type: 'component',
					action: 'get_value',
					tipo: 'dd796',
					section_tipo: 'dd800',
					section_id: bulkId,
				},
			} as unknown as Rqo,
			OWNER,
		).catch(() => undefined);
		expect(await lockStillHeld()).toBe(true);
	});

	test('ANY other unrouted action reaching the generic read releases no lock', async () => {
		// get_data never reaches the generic read (component door or empty shell),
		// so what falls through besides search is an unrouted action: a list read
		// with a section sqo, served 200 — only the action differs from the
		// search control below. PHP releases ONLY in `case 'search'`.
		await holdLock();
		const result = await routeSectionRead(
			{
				action: 'read',
				source: {
					typo: 'source',
					action: 'zz_unrouted_probe',
					model: 'section',
					tipo: 'test2',
					section_tipo: 'test2',
					mode: 'list',
				},
				sqo: { section_tipo: ['test2'], limit: 1, offset: 0 },
			} as unknown as Rqo,
			OWNER,
		);
		expect(result.status).toBe(200);
		expect(await lockStillHeld()).toBe(true);
	});

	test('the NEW label request answers the label string and releases no lock', async () => {
		await holdLock();
		const result = await routeSectionRead(labelRqo(), OWNER);
		expect(result.status).toBe(200);
		// The wire shape the client reads (WC-2026-11-28-tm-bulk-label-read).
		const items = (result.body as { data: { data: Record<string, unknown>[] } }).data.data;
		expect(items[0]).toMatchObject({ tipo: 'dd796', section_tipo: 'dd800', section_id: bulkId });
		expect(extractLabel(result.body)).toBe(LABEL);
		expect(await lockStillHeld()).toBe(true);
	});

	test('a Time Machine list (the inspector, beside the open form) releases no lock (RDA-879)', async () => {
		await holdLock();
		const result = await routeSectionRead(
			{
				action: 'read',
				source: {
					typo: 'source',
					action: 'search',
					model: 'section',
					tipo: 'dd15',
					section_tipo: 'dd15',
					mode: 'tm',
				},
				sqo: {
					mode: 'tm',
					section_tipo: ['dd15'],
					filter_by_locators: [{ section_tipo: 'test2', section_id: TRIPLE.section_id }],
					limit: 1,
					offset: 0,
				},
			} as unknown as Rqo,
			OWNER,
		);
		expect(result.status).toBe(200);
		expect(await lockStillHeld()).toBe(true);
	});

	test('CONTROL: a search read releases the reader’s locks', async () => {
		await holdLock();
		await routeSectionRead(
			{
				action: 'read',
				source: {
					typo: 'source',
					action: 'search',
					model: 'section',
					tipo: 'test2',
					section_tipo: 'test2',
					mode: 'list',
				},
				sqo: { section_tipo: ['test2'], limit: 1, offset: 0 },
			} as unknown as Rqo,
			OWNER,
		);
		expect(await lockStillHeld()).toBe(false);
	});

	test('CONTROL: an absent action (PHP default search) releases the reader’s locks', async () => {
		await holdLock();
		await routeSectionRead(
			{
				action: 'read',
				source: {
					typo: 'source',
					model: 'section',
					tipo: 'test2',
					section_tipo: 'test2',
					mode: 'list',
				},
				sqo: { section_tipo: ['test2'], limit: 1, offset: 0 },
			} as unknown as Rqo,
			OWNER,
		);
		expect(await lockStillHeld()).toBe(false);
	});
});
