/**
 * GATE — delete_tag STRIPS FROM THE ROW AS IT STANDS UNDER THE LOCK (RCX-176;
 * component_text_area/tag_delete.ts deleteTagFromAllLangs, the RCD-40 sibling).
 *
 * The door read the record UNLOCKED, stripped the tag from each lang slice of
 * that snapshot and saved every slice WHOLE: a transcription autosave committed
 * between the read and the write was silently reverted (the save's own lock only
 * made the stale write WAIT).
 *
 * THE INTERLEAVE (two connections, identity-proven, never a sleep): the curator
 * T2 holds an uncommitted edit of the lg-spa item; the door T1 runs and must
 * WAIT on T2's lock (`pg_blocking_pids` names T2 — anti-vacuity); T2 commits;
 * T1 finishes. Judged on the committed row:
 *   E. the curator's edit SURVIVES, and the tag is gone from it;
 *   S. the sibling lang (lg-eng) is stripped too.
 *
 * SITUATION: the `zzdtl` scratch section (→ matrix_test), one translatable
 * component_text_area; records created at runtime; residue asserted 0.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { deleteTagFromAllLangs } from '../../src/core/components/component_text_area/tag_delete.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { countActivityRows, sweepActivityRows } from '../helpers/activity_rows.ts';

const SECTION = 'zzdtl1';
const TEXT = 'zzdtl2';
const TABLE = 'matrix_test';
const USER_ID = -1;

const SITUATION = situation({
	tld: 'zzdtl',
	name: 'delete_tag locked strip',
	nodes: [
		{ tipo: SECTION, model: 'section', parent: 'dd14' },
		{ tipo: TEXT, model: 'component_text_area', parent: SECTION, is_translatable: true },
	],
});

type Item = { id: number; lang: string; value: string };
const SEED: Item[] = [
	{ id: 1, lang: 'lg-eng', value: 'EN [index-n-7]x[/index-n-7]' },
	{ id: 2, lang: 'lg-spa', value: 'ES [index-n-7]A[/index-n-7]' },
];

async function writeItems(sectionId: number, items: Item[]): Promise<void> {
	await sql.unsafe(
		`UPDATE "${TABLE}" SET string = jsonb_build_object($3::text, $4::text::jsonb)
		  WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, TEXT, JSON.stringify(items)],
	);
}

async function storedItems(sectionId: number): Promise<Item[]> {
	const rows = (await sql.unsafe(
		`SELECT string->$3 AS items FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, TEXT],
	)) as { items: Item[] | null }[];
	return rows[0]?.items ?? [];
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

beforeAll(async () => {
	await assertTestDatabase('text_area_delete_tag_locked_native');
	await ensureSituation(SITUATION);
}, 60_000);

afterAll(async () => {
	await sweepActivityRows(SECTION);
	expect(await countActivityRows(SECTION)).toBe(0);
	expect(await dropSituation(SITUATION)).toBe(0);
});

describe('RCX-176 — delete_tag strips the row as it stands under the lock', () => {
	test('E/S. a concurrent edit survives the strip; every lang is stripped', async () => {
		const id = await createSectionRecord(SECTION, USER_ID);
		await writeItems(id, SEED);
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
			await writeItems(id, [
				SEED[0] as Item,
				{ id: 2, lang: 'lg-spa', value: 'ES EDITED [index-n-7]A[/index-n-7]' },
			]);
			wrote();
			await hold;
		});
		await written;
		const door = deleteTagFromAllLangs({
			componentTipo: TEXT,
			sectionTipo: SECTION,
			sectionId: id,
			tagId: '7',
			tagType: 'index',
			userId: USER_ID,
		});
		const blocked = await waitUntilBlockedBy(curatorPid, 20_000);
		release();
		await curator;
		const result = await door;
		expect(blocked, 'FLOOR: the door waited on the curator’s lock').toBe(true);
		expect(result.error).toBeUndefined();
		const items = await storedItems(id);
		expect(items.find((item) => item.lang === 'lg-spa')?.value).toBe('ES EDITED A');
		expect(items.find((item) => item.lang === 'lg-eng')?.value).toBe('EN x');
	}, 60_000);
});
