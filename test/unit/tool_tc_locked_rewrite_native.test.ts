/**
 * tool_tc change_all_timecodes REWRITES FROM A LOCKED READ (RCD-40).
 *
 * The finding (audit 2026-11-27): the handler read the record UNLOCKED, offset
 * every TC mark of the lang slice, and wrote the WHOLE slice back with one
 * `set_data`. A transcription autosave that committed between the read and the
 * write was silently reverted — the save's own row lock only made the stale
 * write WAIT, it did not refresh what was written — and the Time Machine row
 * attributed the revert to the tool_tc user.
 *
 * THE INTERLEAVE (two connections, identity-proven, never a sleep): the
 * curator T2 holds an uncommitted edit of the row; the door T1 runs and must
 * provably WAIT on T2's lock (`pg_blocking_pids` names T2 — the anti-vacuity
 * check, true before and after the fix: the old code waited in the save); T2
 * commits; T1 finishes. The outcome is judged on the committed row.
 *
 * LEGS
 *   L1 the curator EDITS a slice item: the edit survives and is offset.
 *   L2 the curator ADDS a slice item: it survives, is offset, and the answer's
 *      change map is keyed over the slice the write was computed from (3 keys).
 *   L3 the curator's edit removes every mark: nothing to move → no write, the
 *      curator's text stands (the skip decision is taken on the locked row).
 *   L4 the row is DELETED mid-run: tool.target_not_found, nothing written, no
 *      TM row (never record.save_failed from a save computed on a ghost).
 *   L5 sibling languages survive the locked rewrite (the curator's lg-eng edit).
 *
 * SITUATION: a `zztclu` scratch section (→ matrix_test) with one translatable
 * component_text_area; records created at runtime. assertTestDatabase before
 * the first write; the situation drop asserts zero residue.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo, getModelByTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import type { ToolResponse } from '../../src/core/tools/module.ts';
import { countActivityRows, sweepActivityRows } from '../helpers/activity_rows.ts';

const SECTION = 'zztclu1';
const TEXT = 'zztclu2';
/** A component_alias of TEXT: its data is TEXT's. */
const ALIAS = 'zztclu3';
const TABLE = 'matrix_test';
const USER_ID = -1;

const SITUATION = situation({
	tld: 'zztclu',
	name: 'tool_tc locked rewrite',
	nodes: [
		{ tipo: SECTION, model: 'section', parent: 'dd14' },
		{ tipo: TEXT, model: 'component_text_area', parent: SECTION, is_translatable: true },
		{ tipo: ALIAS, model: 'component_alias', parent: SECTION, properties: { alias_of: TEXT } },
	],
});

type Item = { id: number; lang: string; value: string };
const SEED: Item[] = [
	{ id: 1, lang: 'lg-eng', value: 'EN [TC_00:00:10.000_TC]' },
	{ id: 2, lang: 'lg-spa', value: 'ES-A [TC_00:01:00.000_TC]' },
	{ id: 3, lang: 'lg-spa', value: 'ES-B [TC_00:02:00.000_TC]' },
];

async function seededRecord(): Promise<number> {
	const id = await createSectionRecord(SECTION, USER_ID);
	await writeItems(id, SEED);
	return id;
}

async function writeItems(sectionId: number, items: Item[]): Promise<void> {
	await sql.unsafe(
		`UPDATE "${TABLE}" SET string = jsonb_build_object($3::text, $4::text::jsonb)
		  WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, TEXT, JSON.stringify(items)],
	);
}

async function storedItems(sectionId: number): Promise<Item[] | null> {
	const rows = (await sql.unsafe(
		`SELECT string->$3 AS items FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, TEXT],
	)) as { items: Item[] | null }[];
	if (rows.length === 0) return null;
	return rows[0]?.items ?? [];
}

async function tmCount(sectionId: number): Promise<number> {
	const rows = (await sql`
		SELECT count(*)::int AS n FROM matrix_time_machine
		WHERE section_tipo = ${SECTION} AND section_id = ${sectionId}
	`) as { n: number }[];
	return rows[0]?.n ?? 0;
}

const itemValue = (items: Item[] | null, id: number): string | undefined =>
	items?.find((item) => item.id === id)?.value;

async function drive(sectionId: number, componentTipo = TEXT): Promise<ToolResponse> {
	const loaded = await getLoadedTool('tool_tc');
	const action = loaded?.module.apiActions.change_all_timecodes;
	if (action === undefined) throw new Error('tool_tc.change_all_timecodes is not registered');
	return action.handler({
		principal: await resolvePrincipal(USER_ID),
		userId: USER_ID,
		background: false,
		options: {
			component_tipo: componentTipo,
			section_tipo: SECTION,
			section_id: sectionId,
			lang: 'lg-spa',
			offset_seconds: 5,
			key: null,
		},
	});
}

/** Poll until some backend waits on a lock HELD BY `pid` — identity, not a sleep. */
async function waitUntilBlockedBy(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const rows = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM pg_stat_activity
			 WHERE wait_event_type = 'Lock' AND $1::int = ANY(pg_blocking_pids(pid))`,
			[String(pid)],
		)) as { n: number }[];
		if ((rows[0]?.n ?? 0) > 0) return true;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return false;
}

/** T2 holds `curatorWork` uncommitted; T1 runs the door and must wait on T2; T2 commits. */
async function interleave(
	sectionId: number,
	curatorWork: () => Promise<void>,
): Promise<{ blocked: boolean; door: { value: ToolResponse } | { error: unknown } }> {
	let release: () => void = () => {};
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	let wrote: () => void = () => {};
	const written = new Promise<void>((resolve) => {
		wrote = resolve;
	});
	let curatorPid = 0;
	const curator = withTransaction(async () => {
		const pidRows = (await sql.unsafe('SELECT pg_backend_pid() AS pid')) as { pid: number }[];
		curatorPid = Number(pidRows[0]?.pid ?? 0);
		await curatorWork();
		wrote();
		await hold;
	});
	await written;
	expect(curatorPid).toBeGreaterThan(0);
	const run = drive(sectionId).then(
		(value) => ({ value }),
		(error: unknown) => ({ error }),
	);
	const blocked = await waitUntilBlockedBy(curatorPid, 20_000);
	release();
	await curator;
	return { blocked, door: await run };
}

const doorValue = (door: { value: ToolResponse } | { error: unknown }): ToolResponse => {
	if ('error' in door) throw door.error;
	return door.value;
};

beforeAll(async () => {
	await assertTestDatabase('tool_tc_locked_rewrite_native');
	await ensureSituation(SITUATION);
	expect<unknown>(await getMatrixTableFromTipo(SECTION)).toBe(TABLE);
	expect(await getModelByTipo(TEXT)).toBe('component_text_area');
}, 60_000);

afterAll(async () => {
	await sweepActivityRows(SECTION);
	expect(await countActivityRows(SECTION), 'zztclu activity residue').toBe(0);
	expect(await dropSituation(SITUATION), 'zztclu residue after drop').toBe(0);
});

describe('RCD-40 — tool_tc rewrites the slice from the row as it stands under the lock', () => {
	test('L1 a concurrent edit of a slice item survives and is offset', async () => {
		const id = await seededRecord();
		const { blocked, door } = await interleave(id, () =>
			writeItems(id, [
				SEED[0] as Item,
				{ id: 2, lang: 'lg-spa', value: 'ES-A edited [TC_00:01:00.000_TC] [TC_00:03:00.000_TC]' },
				SEED[2] as Item,
			]),
		);
		expect(blocked, 'the door never waited on the curator (vacuous interleave)').toBe(true);
		const response = doorValue(door);
		expect(response.ok).toBe(true);
		const items = await storedItems(id);
		expect(itemValue(items, 2)).toBe('ES-A edited [TC_00:01:05.000_TC] [TC_00:03:05.000_TC]');
		expect(itemValue(items, 3)).toBe('ES-B [TC_00:02:05.000_TC]');
		expect((response.data as { changes: unknown }).changes).toEqual({
			'0': { '00:01:00.000': '00:01:05.000', '00:03:00.000': '00:03:05.000' },
			'1': { '00:02:00.000': '00:02:05.000' },
		});
	}, 30_000);

	test('L2 a concurrently ADDED slice item survives, is offset, and is keyed', async () => {
		const id = await seededRecord();
		const { blocked, door } = await interleave(id, () =>
			writeItems(id, [...SEED, { id: 4, lang: 'lg-spa', value: 'ES-C [TC_00:04:00.000_TC]' }]),
		);
		expect(blocked).toBe(true);
		const response = doorValue(door);
		const items = await storedItems(id);
		expect(itemValue(items, 4)).toBe('ES-C [TC_00:04:05.000_TC]');
		expect(itemValue(items, 2)).toBe('ES-A [TC_00:01:05.000_TC]');
		const data = response.data as { changes: Record<string, unknown>; changed: number };
		expect(Object.keys(data.changes)).toEqual(['0', '1', '2']);
		expect(data.changed).toBe(3);
	}, 30_000);

	test('L3 a concurrent edit that leaves no marks: no write, the curator text stands', async () => {
		const id = await seededRecord();
		const tmBefore = await tmCount(id);
		const plain: Item[] = [
			SEED[0] as Item,
			{ id: 2, lang: 'lg-spa', value: 'ES-A plain' },
			{ id: 3, lang: 'lg-spa', value: 'ES-B plain' },
		];
		const { blocked, door } = await interleave(id, () => writeItems(id, plain));
		expect(blocked).toBe(true);
		const response = doorValue(door);
		expect((response.data as { changed: number }).changed).toBe(0);
		expect(await storedItems(id)).toEqual(plain);
		expect(await tmCount(id)).toBe(tmBefore);
	}, 30_000);

	test('L4 the row DELETED mid-run: tool.target_not_found, nothing written', async () => {
		const id = await seededRecord();
		const { blocked, door } = await interleave(id, async () => {
			await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
				SECTION,
				id,
			]);
		});
		expect(blocked).toBe(true);
		expect('error' in door, 'the door answered ok on a deleted record').toBe(true);
		const error = (door as { error: { code?: string } }).error;
		expect(error.code).toBe('tool.target_not_found');
		expect(await storedItems(id)).toBeNull();
		expect(await tmCount(id)).toBe(0);
	}, 30_000);

	test('L5 a concurrent edit of a SIBLING language survives the rewrite', async () => {
		const id = await seededRecord();
		const { blocked, door } = await interleave(id, () =>
			writeItems(id, [
				{ id: 1, lang: 'lg-eng', value: 'EN edited' },
				SEED[1] as Item,
				SEED[2] as Item,
			]),
		);
		expect(blocked).toBe(true);
		expect(doorValue(door).ok).toBe(true);
		const items = await storedItems(id);
		expect(itemValue(items, 1)).toBe('EN edited');
		expect(itemValue(items, 2)).toBe('ES-A [TC_00:01:05.000_TC]');
	}, 30_000);

	test('L6 a component_alias offsets the text it stands for (RDA-085; was: ok, changed 0)', async () => {
		const id = await seededRecord();
		const response = await drive(id, ALIAS);
		expect((response as { data?: { changed?: number } }).data?.changed).toBe(2);
		const items = await storedItems(id);
		expect(itemValue(items, 2)).toBe('ES-A [TC_00:01:05.000_TC]');
		expect(itemValue(items, 1)).toBe('EN [TC_00:00:10.000_TC]');
	}, 30_000);
});
