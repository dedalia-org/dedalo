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
 * Situation: raw rsc832 rows in the SUITE db at a high scratch id band
 * (assertTestDatabase first), swept afterAll. Root principal: no fixture users.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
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
/** Scratch band: far above any real note counter; rows swept afterAll. */
const BAND_LOW = 1_947_470_000;
const ABSENT_LOW = BAND_LOW + 500_000;
const PRESENT_COUNT = TM_NOTE_FACTS_MAX_ENTRIES + 1;

let table = '';

async function sweep(): Promise<void> {
	await sql.unsafe(
		`DELETE FROM "${table}" WHERE section_tipo = $1 AND section_id >= $2 AND section_id < $3`,
		[TM_NOTES_SECTION_TIPO, BAND_LOW, BAND_LOW + 1_000_000],
	);
}

async function insertNotes(low: number, count: number): Promise<void> {
	await sql.unsafe(
		`INSERT INTO "${table}" (section_id, section_tipo)
		 SELECT g, $1 FROM generate_series($2::bigint, $3::bigint) AS g`,
		[TM_NOTES_SECTION_TIPO, low, low + count - 1],
	);
}

function ask(noteId: number): Promise<number> {
	return getRecordComponentPermission(ROOT, TM_NOTES_SECTION_TIPO, TM_NOTES_TEXT, noteId);
}

beforeAll(async () => {
	await assertTestDatabase('tm_note_facts_cache_bound_native');
	const resolved = await getMatrixTableFromTipo(TM_NOTES_SECTION_TIPO);
	if (resolved === null) throw new Error('rsc832 has no matrix table in the suite db');
	table = resolved;
	await sweep();
});

afterAll(async () => {
	clearTmNoteFactsCache();
	if (table !== '') await sweep();
});

describe('RCD-47 tmNoteFactsCache bound', () => {
	test('C1 absent note ids are never kept; a later record is seen', async () => {
		clearTmNoteFactsCache();
		const levels = await Promise.all(
			Array.from({ length: 2_000 }, (_, index) => ask(ABSENT_LOW + index)),
		);
		const sequential: number[] = [];
		for (let index = 2_000; index < 2_100; index += 1)
			sequential.push(await ask(ABSENT_LOW + index));
		expect(new Set([...levels, ...sequential]).size).toBe(1);
		expect(tmNoteFactsCacheSize()).toBe(0);
		// The id becomes a record (raw insert: no save event) — the next ask reads it.
		await insertNotes(ABSENT_LOW, 1);
		await ask(ABSENT_LOW);
		expect(tmNoteFactsCacheSize()).toBe(1);
	});

	test('C2/C3 present notes are cached, capped at TM_NOTE_FACTS_MAX_ENTRIES', async () => {
		clearTmNoteFactsCache();
		await insertNotes(BAND_LOW, PRESENT_COUNT);
		await ask(BAND_LOW);
		expect(tmNoteFactsCacheSize()).toBe(1);
		let peak = 0;
		for (let index = 0; index < PRESENT_COUNT; index += 1) {
			await ask(BAND_LOW + index);
			peak = Math.max(peak, tmNoteFactsCacheSize());
		}
		expect(peak).toBeLessThanOrEqual(TM_NOTE_FACTS_MAX_ENTRIES);
		expect(peak).toBeGreaterThan(TM_NOTE_FACTS_MAX_ENTRIES / 2);
	}, 120_000);
});
