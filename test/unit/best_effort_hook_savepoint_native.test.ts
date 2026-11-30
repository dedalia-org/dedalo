/**
 * GATE — A BEST-EFFORT HOOK'S FAILED STATEMENT CANNOT ABORT THE WRITE'S
 * TRANSACTION (RCX-310; section_record/save_event.ts fireRagRecordEvent,
 * media/ingest/ingest_event.ts fireMediaIngestEvent).
 *
 * The RAG enqueue swallows its own error, but a failed statement inside a
 * Postgres transaction leaves it ABORTED: with RAG on and `rag_index_queue`
 * missing, every later statement of the save (TM rows, cascades) failed 25P02.
 * The two fire doors now run the hook under a SAVEPOINT when a transaction is
 * ambient, so a failure rolls back only the hook's own work.
 *
 *   A. a hook whose statement fails (swallowed) inside withTransaction: the
 *      transaction goes on and COMMITS (both doors).
 *   B. CONTROL: a hook's successful write stays part of the transaction and
 *      commits with it; outside a transaction the hook runs bare.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import {
	fireMediaIngestEvent,
	registerMediaIngestHook,
} from '../../src/core/media/ingest/ingest_event.ts';
import {
	fireRagRecordEvent,
	registerRagRecordHook,
} from '../../src/core/section_record/save_event.ts';

/** A statement that fails at the server (the missing-queue-table shape), swallowed like enqueue does. */
async function failingSwallowedStatement(): Promise<void> {
	try {
		await sql.unsafe('INSERT INTO zz_rcx310_missing_queue (x) VALUES (1)');
	} catch {
		// best-effort: never propagate (RagQueue.enqueue posture)
	}
}

const DOORS: {
	name: string;
	arm: (hook: (() => Promise<void>) | null) => void;
	fire: () => Promise<void>;
}[] = [
	{
		name: 'fireRagRecordEvent',
		arm: (hook) => registerRagRecordHook(hook === null ? null : async () => hook()),
		fire: () => fireRagRecordEvent({ kind: 'index', sectionTipo: 'test3', sectionId: 1 }),
	},
	{
		name: 'fireMediaIngestEvent',
		arm: (hook) => registerMediaIngestHook(hook === null ? null : async () => hook()),
		fire: () =>
			fireMediaIngestEvent({
				componentTipo: 'test99',
				sectionTipo: 'test3',
				sectionId: 1,
				model: 'component_image',
			}),
	},
];

describe('best-effort hooks run under a savepoint (RCX-310)', () => {
	afterAll(() => {
		for (const door of DOORS) door.arm(null);
	});

	for (const door of DOORS) {
		test(`A. ${door.name}: a failing hook statement does not abort the transaction`, async () => {
			door.arm(failingSwallowedStatement);
			const answer = await withTransaction(async () => {
				await door.fire();
				const rows = (await sql.unsafe('SELECT 41 + 1 AS v')) as { v: number }[];
				return Number(rows[0]?.v);
			});
			expect(answer).toBe(42);
		});

		test(`B. CONTROL ${door.name}: a succeeding hook's write stays in the transaction; bare outside`, async () => {
			let outside = 0;
			door.arm(async () => {
				if (
					(await sql.unsafe("SELECT to_regclass('pg_temp.zz_rcx310_probe') IS NOT NULL AS t"))[0]?.t
				) {
					await sql.unsafe('INSERT INTO zz_rcx310_probe VALUES (1)');
				} else {
					outside += 1;
				}
			});
			const kept = await withTransaction(async () => {
				await sql.unsafe('CREATE TEMP TABLE zz_rcx310_probe (x int) ON COMMIT DROP');
				await door.fire();
				const rows = (await sql.unsafe('SELECT count(*)::int AS n FROM zz_rcx310_probe')) as {
					n: number;
				}[];
				return rows[0]?.n;
			});
			expect(kept).toBe(1);
			await door.fire();
			expect(outside).toBe(1);
		});
	}
});
