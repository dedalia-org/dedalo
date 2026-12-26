/**
 * THE ASR TRANSCRIPT SAVE DECIDES "EMPTY" ON THE LOCKED ROW (RCD-40 twin, the
 * sibling of pdf_transcription decideUnderLock and
 * import_files_fill_when_empty_locked_native).
 *
 * The finding (audit 2026-11-27 completeness critic): saveTranscriptionResult
 * read the target record UNLOCKED, outside any transaction, to decide
 * "component already has data — skipped", then saved an `update` of item id 1.
 * Under READ COMMITTED an uncommitted curator transcript read as EMPTY; the
 * machine save then waited on the curator's row lock and, once the curator
 * committed, REPLACED item 1 — the curator's transcript — with the machine one.
 *
 * THE INTERLEAVE (two connections, identity-proven, never a sleep): the
 * curator T2 holds an uncommitted save of the slice; the ASR save T1 runs and
 * must provably WAIT on T2's lock (`pg_blocking_pids` names T2 — true before
 * and after the fix: the old code waited in the save, the fixed one in the
 * locked read); T2 commits; T1 finishes. Judged on the committed row and the
 * outcome.
 *
 * LEGS
 *   A1 same lang: the curator's transcript stands; the outcome is the skip.
 *   A2 other lang: a concurrent curator save in ANOTHER lang does not block
 *      the transcript (the locked decision is per lang slice) — both stand.
 *   A3 control: an empty record receives the transcript as item id 1.
 *   A4 control: an already-filled slice is left alone (the plain skip).
 *   A5 non-translatable target: the check reads the slice the save WRITES
 *      (effectiveSaveLang → lg-nolan), not the request lang — an lg-nolan
 *      curator transcript stands against an lg-eng ASR job (A5c: the empty
 *      lg-nolan target still receives it).
 *   A6 a REFUSED save leaves no trace: the save joins the door's transaction,
 *      so the door itself must roll back on ok:false (what runSaveAtomically
 *      did when the save owned its transaction). A forced refusal that wrote
 *      first must leave nothing committed.
 *
 * SITUATION: test3 records created at runtime (test17 component_text_area,
 * translatable), swept with their TM and activity rows.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import {
	effectiveSaveLang,
	getMatrixTableFromTipo,
	getModelByTipo,
} from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import * as saveModule from '../../src/core/section/record/save_component.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	saveTranscriptionResult,
	type TranscriptionSaveOutcome,
} from '../../src/core/tools/transcription_asr.ts';
import { countActivityRows, sweepActivityRows } from '../helpers/activity_rows.ts';
import { withScratchAlias } from '../helpers/scratch_component_alias.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const TEXT = 'test17'; // component_text_area, translatable
const NOLAN_TEXT = 'test98'; // component_text_area, NOT translatable, no lang versions → lg-nolan
const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const ASR_LANG = 'lg-eng';
const CURATOR_TEXT = 'curator transcript';
const MACHINE_TEXT = 'Machine words.';

const records = new Set<number>();

interface StoredItem {
	id?: unknown;
	lang?: string;
	value?: string;
}

async function newRecord(): Promise<number> {
	const id = await createSectionRecord(SECTION, ROOT.userId);
	records.add(id);
	return id;
}

async function storedItems(sectionId: number, tipo: string = TEXT): Promise<StoredItem[]> {
	const rows = (await sql.unsafe(
		`SELECT "string"->$3 AS items FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, tipo],
	)) as { items: StoredItem[] | null }[];
	if (rows.length === 0) throw new Error(`record ${sectionId} vanished`);
	return rows[0]?.items ?? [];
}

async function curatorSave(sectionId: number, lang: string, tipo: string = TEXT): Promise<void> {
	const saved = await saveComponentData({
		componentTipo: tipo,
		sectionTipo: SECTION,
		sectionId,
		lang,
		changedData: [{ action: 'set_data', id: null, value: [{ value: CURATOR_TEXT, lang }] }],
		userId: ROOT.userId,
	});
	if (!saved.ok) throw new Error(`curator save refused: ${saved.message}`);
}

async function asrSave(sectionId: number, tipo: string = TEXT): Promise<TranscriptionSaveOutcome> {
	return await saveTranscriptionResult({
		lang: ASR_LANG,
		transcriptionDdo: { component_tipo: tipo, section_tipo: SECTION, section_id: sectionId },
		segments: [{ start: 0, end: 2, text: ` ${MACHINE_TEXT}` }],
		principal: ROOT,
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

/** T2 holds the curator save uncommitted; T1 runs the ASR save and must wait on T2; T2 commits. */
async function interleave(
	sectionId: number,
	curatorLang: string,
): Promise<{ blocked: boolean; outcome: TranscriptionSaveOutcome }> {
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
		await curatorSave(sectionId, curatorLang);
		wrote();
		await hold;
	});
	await written;
	expect(curatorPid).toBeGreaterThan(0);
	const run = asrSave(sectionId);
	const blocked = await waitUntilBlockedBy(curatorPid, 20_000);
	release();
	await curator;
	return { blocked, outcome: await run };
}

const valuesIn = (items: StoredItem[], lang: string): (string | undefined)[] =>
	items.filter((item) => item.lang === lang).map((item) => item.value);

beforeAll(async () => {
	await assertTestDatabase('transcription_asr_fill_when_empty_locked_native');
	expect<unknown>(await getMatrixTableFromTipo(SECTION)).toBe(TABLE);
	expect(await getModelByTipo(TEXT)).toBe('component_text_area');
	expect(await getModelByTipo(NOLAN_TEXT)).toBe('component_text_area');
	expect(await effectiveSaveLang(NOLAN_TEXT, 'component_text_area', ASR_LANG)).toBe('lg-nolan');
}, 60_000);

afterAll(async () => {
	await assertTestDatabase('transcription_asr_fill_when_empty_locked_native');
	for (const id of records) await cleanScratchRecord(SECTION, id, TABLE);
	const ours = [...records];
	await sweepActivityRows(SECTION, ours);
	expect(await countActivityRows(SECTION, ours), 'test3 activity residue').toBe(0);
});

describe('RCD-40 twin — the ASR transcript fill-when-empty is decided on the locked row', () => {
	test('A1 same lang: a concurrent curator transcript stands', async () => {
		const id = await newRecord();
		const { blocked, outcome } = await interleave(id, ASR_LANG);
		expect(blocked, 'the ASR save never waited on the curator (vacuous interleave)').toBe(true);
		expect(valuesIn(await storedItems(id), ASR_LANG)).toEqual([CURATOR_TEXT]);
		expect(outcome.saved).toBe(false);
		expect(outcome.msg).toContain('already has data');
	}, 30_000);

	test('A2 other lang: a concurrent curator save elsewhere does not stop the transcript', async () => {
		const id = await newRecord();
		const { blocked, outcome } = await interleave(id, 'lg-spa');
		expect(blocked, 'the ASR save never waited on the curator (vacuous interleave)').toBe(true);
		expect(outcome.saved).toBe(true);
		const items = await storedItems(id);
		expect(valuesIn(items, 'lg-spa')).toEqual([CURATOR_TEXT]);
		const machine = valuesIn(items, ASR_LANG);
		expect(machine).toHaveLength(1);
		expect(machine[0]).toContain(MACHINE_TEXT);
	}, 30_000);

	test('A3 control: an empty record receives the transcript as item id 1', async () => {
		const id = await newRecord();
		const outcome = await asrSave(id);
		expect(outcome.saved).toBe(true);
		const items = (await storedItems(id)).filter((item) => item.lang === ASR_LANG);
		expect(items).toHaveLength(1);
		expect(Number(items[0]?.id)).toBe(1);
		expect(items[0]?.value).toContain(MACHINE_TEXT);
	}, 30_000);

	test('A4 control: an already-filled slice is left alone', async () => {
		const id = await newRecord();
		await curatorSave(id, ASR_LANG);
		const outcome = await asrSave(id);
		expect(outcome.saved).toBe(false);
		expect(outcome.msg).toContain('already has data');
		expect(valuesIn(await storedItems(id), ASR_LANG)).toEqual([CURATOR_TEXT]);
	}, 30_000);

	test('A8 a language whose text was deleted beside a filled one is empty: item 1 is filled (RDA-949)', async () => {
		const id = await newRecord();
		await curatorSave(id, 'lg-spa');
		// the editor's own two saves: a text, then the same item emptied
		for (const value of ['draft', null]) {
			const saved = await saveComponentData({
				componentTipo: TEXT,
				sectionTipo: SECTION,
				sectionId: id,
				lang: ASR_LANG,
				changedData: [{ action: 'update', id: 1, key: 0, value: { id: 1, lang: ASR_LANG, value } }],
				userId: ROOT.userId,
			});
			expect(saved.ok).toBe(true);
		}
		const left = (await storedItems(id)).filter((item) => item.lang === ASR_LANG);
		expect(left, 'the emptied item stays beside the other language').toHaveLength(1);

		expect((await asrSave(id)).saved).toBe(true);
		const items = await storedItems(id);
		const filled = items.filter((item) => item.lang === ASR_LANG);
		expect(filled).toHaveLength(1);
		expect(Number(filled[0]?.id)).toBe(1);
		expect(filled[0]?.value).toContain(MACHINE_TEXT);
		expect(valuesIn(items, 'lg-spa')).toEqual([CURATOR_TEXT]);
	}, 30_000);

	test('A7 a component_alias target: the curator transcript it stands for is kept (RDA-353)', async () => {
		await withScratchAlias(TEXT, async (alias) => {
			const id = await newRecord();
			await curatorSave(id, ASR_LANG);
			const outcome = await asrSave(id, alias);
			expect(outcome.saved).toBe(false);
			expect(outcome.msg).toContain('already has data');
			expect(valuesIn(await storedItems(id), ASR_LANG)).toEqual([CURATOR_TEXT]);
			// control: an empty one receives the transcript, under the target's key
			const empty = await newRecord();
			expect((await asrSave(empty, alias)).saved).toBe(true);
			expect(valuesIn(await storedItems(empty), ASR_LANG)).toHaveLength(1);
			expect(await storedItems(empty, alias)).toEqual([]);
		});
	}, 30_000);

	test('A5 non-translatable target: an lg-nolan curator transcript stands against an lg-eng job', async () => {
		const id = await newRecord();
		await curatorSave(id, 'lg-nolan', NOLAN_TEXT);
		const outcome = await asrSave(id, NOLAN_TEXT);
		expect(valuesIn(await storedItems(id, NOLAN_TEXT), 'lg-nolan')).toEqual([CURATOR_TEXT]);
		expect(outcome.saved).toBe(false);
		expect(outcome.msg).toContain('already has data');
	}, 30_000);

	test('A5c control: an empty non-translatable target receives the transcript in lg-nolan', async () => {
		const id = await newRecord();
		const outcome = await asrSave(id, NOLAN_TEXT);
		expect(outcome.saved).toBe(true);
		const items = await storedItems(id, NOLAN_TEXT);
		expect(items).toHaveLength(1);
		expect(items[0]?.lang).toBe('lg-nolan');
		expect(items[0]?.value).toContain(MACHINE_TEXT);
	}, 30_000);

	test('A6 a refused save leaves no trace: what it wrote before refusing is rolled back', async () => {
		const id = await newRecord();
		const original = saveModule.saveComponentData;
		let forced = 0;
		// The forced refusal WRITES FIRST (the real save, joining the door's
		// transaction), then answers ok:false — the shape of any post-write
		// refusal the save engine may grow.
		const spy = spyOn(saveModule, 'saveComponentData').mockImplementation(async (input) => {
			if (input.componentTipo !== TEXT || input.sectionId !== id) return original(input);
			forced++;
			const wrote = await original(input);
			if (!wrote.ok) throw new Error(`forced refusal could not write first: ${wrote.message}`);
			return { ok: false, message: 'zz forced post-write refusal' } as never;
		});
		let outcome: TranscriptionSaveOutcome;
		try {
			outcome = await asrSave(id);
		} finally {
			spy.mockRestore();
		}
		expect(forced, 'the forced refusal was never met (vacuous leg)').toBe(1);
		expect(outcome.saved).toBe(false);
		expect(outcome.msg).toBe('zz forced post-write refusal');
		expect(valuesIn(await storedItems(id), ASR_LANG)).toHaveLength(0);
	}, 30_000);
});
