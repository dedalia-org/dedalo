/**
 * GATE — AN EXPLICIT ID CANNOT EXHAUST A SECTION'S COUNTER; A USER-SUPPLIED ONE
 * CANNOT JUMP IT UNASKED (RCX-079; concepts/section_id.ts EXPLICIT_ID_CEILING,
 * db/matrix_write.ts insertExplicitIdRow, db/explicit_id_guard.ts,
 * WC-2026-11-30-explicit-id-ceiling).
 *
 * A CSV row keyed 2147483647 raised the section's int4 counter to INT4_MAX; a
 * counter is never lowered, so every later create of that section failed with
 * integer-out-of-range.
 *
 *   C. CEILING — an explicit id above EXPLICIT_ID_CEILING is refused at the one
 *      insert (both entries: the explicit-id insert and createSectionRecord's
 *      explicit id), nothing raised; the next counter create still works.
 *   H. HEADROOM CONTROL — an explicit id AT the ceiling is accepted, and a
 *      counter create after it still allocates (the headroom is real).
 *   G. GAP — assertExplicitIdHeadroom refuses a user id more than
 *      EXPLICIT_ID_MAX_GAP above the counter, passes one at the gap, passes a
 *      confirmed large raise.
 *
 * Situation: the scratch `zzeic` section (records in matrix_test); its records,
 * history and counter row swept after.
 */

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { EXPLICIT_ID_CEILING, INT4_MAX } from '../../src/core/concepts/section_id.ts';
import {
	assertExplicitIdHeadroom,
	currentCounterFloor,
	EXPLICIT_ID_MAX_GAP,
} from '../../src/core/db/explicit_id_guard.ts';
import { insertMatrixRecordWithExplicitId } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { largeRaiseConfirmed } from '../../src/core/tools/large_raise_confirm.ts';

const SECTION = 'zzeic1';
const TABLE = 'matrix_test';
const S = situation({
	tld: 'zzeic',
	name: 'explicit id ceiling',
	// test24 = the matrix_test table
	nodes: [{ tipo: SECTION, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] }],
});

async function sweep(): Promise<void> {
	await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1`, [SECTION]);
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1', [SECTION]);
	await sql.unsafe('DELETE FROM matrix_counter WHERE tipo = $1', [SECTION]);
}

async function storedCounter(): Promise<number | null> {
	const rows = (await sql.unsafe('SELECT value FROM matrix_counter WHERE tipo = $1', [
		SECTION,
	])) as { value: number }[];
	return rows[0] === undefined ? null : Number(rows[0].value);
}

async function refusal(run: () => Promise<unknown>): Promise<string | null> {
	try {
		await run();
		return null;
	} catch (error) {
		return (error as { code?: string }).code ?? String(error);
	}
}

describe('explicit ids and the record counter (RCX-079)', () => {
	beforeEach(async () => {
		await sweep();
		await ensureSituation(S);
	});
	afterAll(async () => {
		await sweep();
		expect(await dropSituation(S)).toBe(0);
	});

	test('C. above the ceiling: refused at both entries, nothing raised, creates still work', async () => {
		const first = await createSectionRecord(SECTION, -1);
		const before = await storedCounter();
		expect(
			await refusal(() => insertMatrixRecordWithExplicitId(TABLE, SECTION, INT4_MAX, {})),
		).toBe('request.invalid_data');
		expect(
			await refusal(() =>
				createSectionRecord(SECTION, -1, new Date(), EXPLICIT_ID_CEILING + 1, {
					conflictTolerant: true,
				}),
			),
		).toBe('request.invalid_data');
		expect(await storedCounter()).toBe(before);
		expect(await createSectionRecord(SECTION, -1)).toBe(first + 1);
	}, 30_000);

	test('H. CONTROL: at the ceiling is accepted, and the headroom above it allocates', async () => {
		expect(await insertMatrixRecordWithExplicitId(TABLE, SECTION, EXPLICIT_ID_CEILING, {})).toBe(
			EXPLICIT_ID_CEILING,
		);
		expect(await createSectionRecord(SECTION, -1)).toBe(EXPLICIT_ID_CEILING + 1);
	}, 30_000);

	test('G. the user-input gap: refused past it, passes at it, passes when confirmed', async () => {
		await createSectionRecord(SECTION, -1);
		const current = await currentCounterFloor(TABLE, SECTION);
		expect(current).toBeGreaterThan(0);
		const door = 'gate.explicit_id';
		// a global admin's confirmation, through the judge (the brand's one producer)
		const confirmed = largeRaiseConfirmed(await resolvePrincipal(-1), true);
		expect(
			await refusal(() =>
				assertExplicitIdHeadroom(TABLE, SECTION, current + EXPLICIT_ID_MAX_GAP + 1, { door }),
			),
			// public since WC-2026-12-20-import-refusals-public (the operator's repair sentence)
		).toBe('request.invalid');
		expect(
			await refusal(() =>
				assertExplicitIdHeadroom(TABLE, SECTION, current + EXPLICIT_ID_MAX_GAP, { door }),
			),
		).toBeNull();
		expect(
			await refusal(() =>
				assertExplicitIdHeadroom(TABLE, SECTION, current + EXPLICIT_ID_MAX_GAP + 1, {
					door,
					confirmedLargeRaise: confirmed,
				}),
			),
		).toBeNull();
	}, 30_000);
});
