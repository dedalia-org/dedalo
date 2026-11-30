/**
 * GATE — A REPLAYED OBLIGATION WRITES AT THE DRAIN, NOT AT THE STORED WRITE
 * (RCX-104; obligation_ledger.ts entryOfPayload,
 * WC-2026-11-30-replay-stamps-drain-time).
 *
 * A failed drain stays `pending` until the next boot — days or weeks. The
 * replay handed the stored instant to every derived write, so the target's
 * modified date (dd201) went BACKWARDS past a curator's later edit and the
 * mirror's TM rows sorted older than history they follow.
 *
 *   D. a recompute task planted at t0 = three days ago, the mirror drifted,
 *      the target modified at t1 = one day ago: the replay repairs the mirror
 *      (the control: it did write) and stamps dd201 and the new TM row at or
 *      after the replay's start; the actor stays the stored writer.
 *
 * Situation: the `zzot` observer term fixture (test/helpers/observer_term_seed.ts),
 * a runtime referencer; the planted row is drained (or deleted) and the fixture
 * dropped whole after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dbTimestamp } from '../../src/core/db/db_timestamp.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	createSectionRecord,
	virtualDateNow,
} from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	OBSERVER_OBLIGATION_KIND,
	replayPendingObligations,
} from '../../src/core/section_record/obligation_ledger.ts';
import {
	deletePendingTask,
	insertPendingTask,
} from '../../src/core/section_record/pending_task_store.ts';
import {
	countScratchSectionActivityRows,
	sweepScratchSectionActivityRows,
} from '../helpers/activity_rows.ts';
import {
	dropObserverTerm,
	ensureObserverTerm,
	INDEXER,
	MIRROR,
	REF_SECTION,
	TERM_SECTION,
} from '../helpers/observer_term_seed.ts';

const TABLE = 'matrix_test';
const USER_ID = -1;
const TERM = 58;
const DAY = 86_400_000;
const planted: number[] = [];

async function mirrorOf(): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT relation->$3 AS value FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[TERM_SECTION, TERM, MIRROR],
	)) as { value: unknown }[];
	const bag = rows[0]?.value;
	return (Array.isArray(bag) ? bag : []).map((entry) =>
		Number((entry as { section_id: unknown }).section_id),
	);
}

/** The term's dd201 virtual-date `time` (comparable seconds). */
async function modifiedTime(): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT (date->'dd201'->0->'start'->>'time')::bigint AS t FROM "${TABLE}"
		  WHERE section_tipo = $1 AND section_id = $2`,
		[TERM_SECTION, TERM],
	)) as { t: string | number | null }[];
	return Number(rows[0]?.t ?? 0);
}

/** Stamp the term's dd201 as if a curator edited it at `at` (raw, suite DB). */
async function setModified(at: Date): Promise<void> {
	await sql.unsafe(
		`UPDATE "${TABLE}" SET date = jsonb_set(COALESCE(date, '{}'::jsonb), '{dd201}', $3::text::jsonb)
		  WHERE section_tipo = $1 AND section_id = $2`,
		[TERM_SECTION, TERM, JSON.stringify([{ id: 1, start: virtualDateNow(at), lang: 'lg-nolan' }])],
	);
}

/** The newest TM row of the term's mirror: its timestamp (the engine's own text) and actor. */
async function newestMirrorRow(): Promise<{ at: string; user: number } | null> {
	const rows = (await sql.unsafe(
		`SELECT timestamp, user_id FROM matrix_time_machine
		  WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3
		  ORDER BY id DESC LIMIT 1`,
		[TERM_SECTION, TERM, MIRROR],
	)) as { timestamp: string; user_id: number }[];
	const row = rows[0];
	return row === undefined ? null : { at: String(row.timestamp), user: Number(row.user_id) };
}

describe('a replayed obligation is stamped at the drain (RCX-104)', () => {
	beforeAll(async () => {
		await ensureObserverTerm();
	});
	afterAll(async () => {
		for (const id of planted) await deletePendingTask(id).catch(() => undefined);
		// the referencers' NEW/SAVE activity rows (W5 review #14)
		// FLOOR (W5 review 3 #11): D minted a referencer (a NEW row at least)
		expect(await sweepScratchSectionActivityRows(REF_SECTION)).toBeGreaterThan(0);
		expect(await countScratchSectionActivityRows(REF_SECTION)).toBe(0);
		expect(await dropObserverTerm()).toBe(0);
	});

	test('D. planted at t0, target edited at t1: dd201 and the TM row are not backdated', async () => {
		const referencer = await createSectionRecord(REF_SECTION, USER_ID);
		const saved = await saveComponentData({
			componentTipo: INDEXER,
			sectionTipo: REF_SECTION,
			sectionId: referencer,
			lang: 'lg-nolan',
			userId: USER_ID,
			changedData: [
				{
					action: 'set_data',
					value: [
						{
							type: 'dd96',
							section_tipo: TERM_SECTION,
							section_id: TERM,
							from_component_tipo: INDEXER,
						},
					],
				},
			],
		} as never);
		expect(saved.ok, saved.message).toBe(true);
		// drift the mirror without propagating, so the replay must write
		await sql.unsafe(
			`UPDATE "${TABLE}" SET relation = jsonb_set(relation, ARRAY[$3::text],
			   COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(relation->$3) e
			              WHERE NOT (e->>'section_tipo' = $4 AND (e->>'section_id')::int = $5)), '[]'::jsonb))
			  WHERE section_tipo = $1 AND section_id = $2`,
			[TERM_SECTION, TERM, MIRROR, REF_SECTION, referencer],
		);
		expect(await mirrorOf()).not.toContain(referencer); // FLOOR
		const t0 = new Date(Date.now() - 3 * DAY);
		const t1 = new Date(Date.now() - DAY);
		await setModified(t1);
		const id = await insertPendingTask({
			kind: OBSERVER_OBLIGATION_KIND,
			target: { sectionTipo: TERM_SECTION, sectionId: TERM },
			payload: {
				v: 2,
				group: `gate:${crypto.randomUUID()}`,
				target: { table: TABLE, sectionTipo: TERM_SECTION, sectionId: TERM },
				changes: [],
				selfRecompute: [MIRROR],
				verbatim: false,
				origin: 'recompute',
				written: [],
				actor: USER_ID,
				now: t0.toISOString(),
				langs: { applicationLang: 'lg-eng', dataLang: 'lg-eng' },
			},
			actor: USER_ID,
			now: t0,
		});
		planted.push(id);
		// TM stamps and dd201 are second-grained: the floor is the start's second
		const start = new Date(Math.floor(Date.now() / 1000) * 1000);
		await replayPendingObligations(id);
		// CONTROL: the replay wrote the mirror
		expect(await mirrorOf()).toContain(referencer);
		expect(await modifiedTime()).toBeGreaterThanOrEqual(virtualDateNow(start).time);
		const row = await newestMirrorRow();
		expect(row).not.toBeNull();
		// one formatter, so the text order IS the time order (no timezone guess here)
		expect((row as { at: string }).at >= dbTimestamp(start)).toBe(true);
		expect((row as { user: number }).user).toBe(USER_ID);
	}, 60_000);
});
