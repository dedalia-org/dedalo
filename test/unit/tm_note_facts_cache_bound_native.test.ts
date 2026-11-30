/**
 * RCD-47 — the TM-note facts cache (`tmNoteFactsCache`, permissions.ts) is
 * BOUNDED. Every rsc832 component permission question asks it by the note id the
 * CALLER names; before the fix an absent id was remembered like a record and
 * nothing capped the map, so a client looping ids 1..N grew the heap linearly
 * until the next rsc832 write.
 *
 * Contract pinned here:
 *   C1 an id naming NO record is never kept (the answer is still "no facts" —
 *      level = the profile grant); a later record with that id is seen.
 *   C2 present notes are capped at TM_NOTE_FACTS_MAX_ENTRIES: asking cap+1
 *      distinct existing notes never leaves more than the cap in the map.
 *   C3 a present note IS still cached (the cache is not just disabled).
 *
 * Situation (SUITE db, assertTestDatabase first): every note id is minted by
 * the engine's own allocator (`insertMatrixRecordWithCounter`) — there is NO
 * reserved section_id band (AGENTS.md), so no hard-coded id is ever "free".
 * ABSENT ids are allocator-minted then deleted: P0-14 (an id is never
 * re-minted) is what guarantees they name no record while the gate asks them.
 * C1's "later record" is a recovery of one of those ids at its own address
 * (`insertMatrixRecordWithExplicitId`, the restore door). Teardown deletes
 * EXACTLY the ids this gate owns and asserts the count — never a range.
 * Root principal: no fixture users.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	insertMatrixRecordWithCounter,
	insertMatrixRecordWithExplicitId,
} from '../../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import {
	clearTmNoteFactsCache,
	getRecordComponentPermission,
	type Principal,
	TM_NOTE_FACTS_MAX_ENTRIES,
	tmNoteFactsCacheSize,
} from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { TM_NOTES_SECTION_TIPO, TM_NOTES_TEXT } from '../../src/core/tm_record/tm_record.ts';

const ROOT: Principal = Object.freeze({ userId: -1, isGlobalAdmin: true, isDeveloper: true });
const PRESENT_COUNT = TM_NOTE_FACTS_MAX_ENTRIES + 1;
const ABSENT_COUNT = 2_100;
/** Concurrent allocator calls per chunk (the counter UPSERT serialises them). */
const MINT_CHUNK = 50;

let table = '';
/** Every note id currently live in the table because THIS gate wrote it. */
const ownedLive = new Set<number>();
let absentIds: number[] = [];

/** Mint `count` empty rsc832 notes through the allocator; returns their ids. */
async function mintNotes(count: number): Promise<number[]> {
	const ids: number[] = [];
	for (let offset = 0; offset < count; offset += MINT_CHUNK) {
		const size = Math.min(MINT_CHUNK, count - offset);
		const chunk = await Promise.all(
			Array.from({ length: size }, () =>
				insertMatrixRecordWithCounter(table, TM_NOTES_SECTION_TIPO, {}),
			),
		);
		for (const id of chunk) {
			ownedLive.add(id);
			ids.push(id);
		}
	}
	return ids;
}

/** Delete exactly `ids` (all owned); throws unless every one was deleted. */
async function deleteOwned(ids: number[]): Promise<void> {
	const deleted = (await sql.unsafe(
		`DELETE FROM "${table}" WHERE section_tipo = $1 AND section_id = ANY($2::bigint[])
		 RETURNING section_id`,
		[TM_NOTES_SECTION_TIPO, ids],
	)) as unknown[];
	for (const id of ids) ownedLive.delete(id);
	if (deleted.length !== ids.length)
		throw new Error(`owned-note sweep deleted ${deleted.length} of ${ids.length} rows`);
}

function ask(noteId: number): Promise<number> {
	return getRecordComponentPermission(ROOT, TM_NOTES_SECTION_TIPO, TM_NOTES_TEXT, noteId);
}

beforeAll(async () => {
	await assertTestDatabase('tm_note_facts_cache_bound_native');
	const resolved = await getMatrixTableFromTipo(TM_NOTES_SECTION_TIPO);
	if (resolved === null)
		throw new Error(`${TM_NOTES_SECTION_TIPO} has no matrix table in the suite db`);
	table = resolved;
	// Absent ids: minted (so the allocator has issued them) then deleted — never
	// re-minted, so they name no record for the rest of the run.
	absentIds = await mintNotes(ABSENT_COUNT);
	await deleteOwned(absentIds);
}, 120_000);

afterAll(async () => {
	clearTmNoteFactsCache();
	if (table !== '') await deleteOwned([...ownedLive]);
});

describe('RCD-47 tmNoteFactsCache bound', () => {
	test('C1 absent note ids are never kept; a later record is seen', async () => {
		clearTmNoteFactsCache();
		const levels = await Promise.all(absentIds.slice(0, 2_000).map((noteId) => ask(noteId)));
		const sequential: number[] = [];
		for (const noteId of absentIds.slice(2_000)) sequential.push(await ask(noteId));
		expect(new Set([...levels, ...sequential]).size).toBe(1);
		expect(tmNoteFactsCacheSize()).toBe(0);
		// The id becomes a record again (recovery at its own address, no save
		// event reaching the cache) — the next ask reads it.
		const revived = absentIds[0] as number;
		await insertMatrixRecordWithExplicitId(table, TM_NOTES_SECTION_TIPO, revived, {});
		ownedLive.add(revived);
		await ask(revived);
		expect(tmNoteFactsCacheSize()).toBe(1);
	});

	test('C2/C3 present notes are cached, capped at TM_NOTE_FACTS_MAX_ENTRIES', async () => {
		clearTmNoteFactsCache();
		const presentIds = await mintNotes(PRESENT_COUNT);
		clearTmNoteFactsCache();
		await ask(presentIds[0] as number);
		expect(tmNoteFactsCacheSize()).toBe(1);
		let peak = 0;
		for (const noteId of presentIds) {
			await ask(noteId);
			peak = Math.max(peak, tmNoteFactsCacheSize());
		}
		expect(peak).toBeLessThanOrEqual(TM_NOTE_FACTS_MAX_ENTRIES);
		expect(peak).toBeGreaterThan(TM_NOTE_FACTS_MAX_ENTRIES / 2);
	}, 120_000);
});

describe('a read inside an open transaction is served, never remembered (W4 review #4)', () => {
	test('in a transaction the cache stays empty; the same ask outside it is kept', async () => {
		const [noteId] = await mintNotes(1);
		clearTmNoteFactsCache();
		const inside = await withTransaction(() => ask(noteId as number));
		expect(tmNoteFactsCacheSize()).toBe(0);
		const outside = await ask(noteId as number);
		expect(outside).toBe(inside);
		expect(tmNoteFactsCacheSize()).toBe(1); // control: the leg can see a store
	});
});
