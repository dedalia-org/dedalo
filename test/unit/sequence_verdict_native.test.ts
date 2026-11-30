/**
 * sequenceVerdict — the PURE per-table decision extracted out of
 * checkSequences (plan §4.1.7), plus the SEQUENCE_SKIP_TABLES membership
 * contract.
 *
 * checkSequences() is never called over the WHOLE database from a gate: it
 * repairs sequences on what is a panel READ path (plan §4.4 D2, ledgered in
 * the function header). The RCX-293 legs drive the real door narrowed to this
 * gate's own scratch tables (`tables`, W9 review2 S2-2/6).
 *
 * The extraction is REWIRED, not copied — the last test asserts the inline
 * predicates are gone from checkSequences, because an extraction that leaves
 * the original live gates a copy of the decision and nothing else.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
	checkSequences,
	raiseSequenceToTableMax,
	SEQUENCE_SKIP_TABLES,
	sequenceVerdict,
} from '../../src/core/area_maintenance/widgets/sequences_status.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

describe('sequenceVerdict truth table', () => {
	test('a sequence BEHIND its table needs a setval — compared NUMERICALLY', () => {
		// The killer case: lexically '10' < '9', so a string compare would call
		// this healthy and the next INSERT would collide on the PK.
		const verdict = sequenceVerdict('10', '9', '1');
		expect(verdict.needsSetval).toBe(true);
		expect(verdict.advisoryMismatch).toBe(true);
		expect(verdict.warnStartValue).toBe(false);
		expect(verdict.resultFalse).toBe(false);
	});

	test('a sequence AHEAD of its table is advisory only, never a setval and never a failure', () => {
		// Normal after deletes: the sequence has burned ids the table no longer holds.
		const verdict = sequenceVerdict('9', '10', '1');
		expect(verdict.needsSetval).toBe(false);
		expect(verdict.advisoryMismatch).toBe(true);
		expect(verdict.resultFalse).toBe(false);
	});

	test('an in-sync sequence with start_value 1 is fully clean', () => {
		const verdict = sequenceVerdict('42', '42', '1');
		expect(verdict).toEqual({
			advisoryMismatch: false,
			needsSetval: false,
			warnStartValue: false,
			resultFalse: false,
		});
	});

	test('start_value != 1 is the ONLY arm that flips result to false', () => {
		const verdict = sequenceVerdict('42', '42', '8');
		expect(verdict.warnStartValue).toBe(true);
		expect(verdict.resultFalse).toBe(true);
		// ...and it is independent of the id/last_value comparison.
		expect(verdict.advisoryMismatch).toBe(false);
		expect(verdict.needsSetval).toBe(false);
	});

	test('the setval arm alone never flips result (PHP reports it, does not fail on it)', () => {
		const verdict = sequenceVerdict('10', '9', '1');
		expect(verdict.needsSetval).toBe(true);
		expect(verdict.resultFalse).toBe(false);
	});

	test('start_value 1 and a behind-sequence combine independently', () => {
		const behindAndBadStart = sequenceVerdict('100', '7', '3');
		expect(behindAndBadStart).toEqual({
			advisoryMismatch: true,
			needsSetval: true,
			warnStartValue: true,
			resultFalse: true,
		});
	});

	test('equal-but-differently-spelled values: the advisory is a STRING compare, the setval a numeric one', () => {
		// pg_sequences last_value NULL stringifies to 'null'; Number('null') is NaN,
		// so no setval is proposed, but the report line still flags the mismatch.
		const verdict = sequenceVerdict('7', 'null', '1');
		expect(verdict.advisoryMismatch).toBe(true);
		expect(verdict.needsSetval).toBe(false);
	});
});

describe('SEQUENCE_SKIP_TABLES membership', () => {
	test('matrix_counter and matrix_counter_dd are skipped — their value column is NOT an id sequence', () => {
		expect(SEQUENCE_SKIP_TABLES.has('matrix_counter')).toBe(true);
		expect(SEQUENCE_SKIP_TABLES.has('matrix_counter_dd')).toBe(true);
	});

	test('the remaining PHP-skipped tables are skipped', () => {
		for (const table of ['session_data', 'temp', 'relations', 'relations_DES']) {
			expect(SEQUENCE_SKIP_TABLES.has(table)).toBe(true);
		}
		expect(SEQUENCE_SKIP_TABLES.size).toBe(6);
	});

	test('the real id-bearing matrix tables are NOT skipped', () => {
		for (const table of ['matrix', 'matrix_dd', 'matrix_time_machine', 'matrix_users']) {
			expect(SEQUENCE_SKIP_TABLES.has(table)).toBe(false);
		}
	});

	test('membership is exact, not prefix-based', () => {
		// A `startsWith('matrix_counter')` skip rule would swallow this one too.
		expect(SEQUENCE_SKIP_TABLES.has('matrix_counter_history')).toBe(false);
		expect(SEQUENCE_SKIP_TABLES.has('relations_des')).toBe(false); // case-exact
	});
});

describe('the extraction is REWIRED, not duplicated', () => {
	test('checkSequences holds no inline copy of the verdict predicates', async () => {
		const source = await Bun.file(
			new URL('../../src/core/area_maintenance/widgets/sequences_status.ts', import.meta.url),
		).text();
		const body = source.slice(source.indexOf('export async function checkSequences'));
		expect(body).not.toBe('');
		// It calls the extraction...
		expect(body).toContain('sequenceVerdict(lastId, lastValue, startValue)');
		// ...and the inline decisions are gone (an extraction that leaves the
		// original live gates a copy and nothing that ships).
		expect(body).not.toContain('Number(lastId) > Number(lastValue)');
		expect(body).not.toContain("startValue !== '1'");
		expect(body).not.toContain('lastValue !== lastId');
		// RCX-293's forward-only repair is gated by OUTCOME below (the door legs,
		// the concurrent-advance leg through the beforeRepair seam) — never a
		// spelling census of the statement (W9 review3 #8).
	});
});

describe('RCX-293: the sequence repair only ever moves a sequence FORWARD', () => {
	// A scratch table of this gate (suite DB only), dropped after.
	const TABLE = 'zz_w9_sequence_gate';
	const currentValue = async (): Promise<number> => {
		const rows = (await sql.unsafe(`SELECT last_value FROM pg_sequences WHERE sequencename = $1`, [
			`${TABLE}_id_seq`,
		])) as { last_value: number | string | null }[];
		return Number(rows[0]?.last_value ?? 0);
	};
	beforeAll(async () => {
		await assertTestDatabase('sequence_verdict_native RCX-293');
		await sql.unsafe(`DROP TABLE IF EXISTS "${TABLE}"`, []);
		await sql.unsafe(`CREATE TABLE "${TABLE}" (id serial PRIMARY KEY, v text)`, []);
	});
	afterAll(async () => {
		await sql.unsafe(`DROP TABLE IF EXISTS "${TABLE}"`, []);
	});
	// every leg builds its own state (W9 review3 #18): an empty table and a USED
	// sequence at 1 — never what an earlier leg left behind
	beforeEach(async () => {
		await sql.unsafe(`TRUNCATE "${TABLE}" RESTART IDENTITY`, []);
		await sql.unsafe(`SELECT nextval('${TABLE}_id_seq')`, []);
	});

	test('a sequence AHEAD of MAX(id) (the state a concurrent insert leaves) is never rewound', async () => {
		await sql.unsafe(`INSERT INTO "${TABLE}" (id, v) VALUES (5, 'a')`, []);
		await sql.unsafe(`SELECT setval('${TABLE}_id_seq', 50, true)`, []);
		expect(await raiseSequenceToTableMax(TABLE)).toBe(50);
		expect(await currentValue()).toBe(50);
	});

	test('a sequence BEHIND MAX(id) is raised to it', async () => {
		await sql.unsafe(`INSERT INTO "${TABLE}" (id, v) VALUES (900, 'b')`, []);
		expect(await raiseSequenceToTableMax(TABLE)).toBe(900);
		expect(await currentValue()).toBe(900);
	});

	test('THE DOOR never rewinds a sequence that concurrent inserts moved PAST the id it read (W9 review3 #8)', async () => {
		// behind: rows up to 900, the sequence at 1 — the verdict reads lastId 900
		await sql.unsafe(`INSERT INTO "${TABLE}" (id, v) VALUES (900, 'b')`, []);
		// …and between that read and the repair, other sessions draw ids past it
		const advanced = async (table: string): Promise<void> => {
			expect(table).toBe(TABLE);
			await sql.unsafe(`SELECT setval('${TABLE}_id_seq', 1500, true)`, []);
			await sql.unsafe(`SELECT nextval('${TABLE}_id_seq')`, []);
		};
		const report = (await checkSequences({ tables: [TABLE], beforeRepair: advanced })) as {
			result: boolean;
		};
		// a setval of the READ id would leave 900: the next nextval collides
		expect(await currentValue()).toBe(1501);
		expect(report.result).toBe(true);
	});

	test('THE DOOR raises a sequence BEHIND MAX(id) through the forward-only statement', async () => {
		await sql.unsafe(`INSERT INTO "${TABLE}" (id, v) VALUES (7000, 'c')`, []);
		const report = (await checkSequences({ tables: [TABLE] })) as { result: boolean; msg: string };
		expect(await currentValue()).toBe(7000);
		expect(report.msg).toContain('FIX AUTOMATIC TO 7000');
		expect(report.result).toBe(true);
	});

	test('a table without an id sequence answers null; a non-plain name is refused', async () => {
		expect(await raiseSequenceToTableMax('matrix_counter')).toBeNull();
		await expect(raiseSequenceToTableMax('x"; DROP TABLE y; --')).rejects.toMatchObject({
			code: 'internal.invariant',
		});
	});
});

describe("W9 review2 S2-3: a sequence that is NOT owned by its column (the seed's bare DEFAULT nextval) is still repaired", () => {
	const TABLE = 'zz_w9_sequence_unowned';
	const currentValue = async (): Promise<number> => {
		const rows = (await sql.unsafe(`SELECT last_value FROM pg_sequences WHERE sequencename = $1`, [
			`${TABLE}_id_seq`,
		])) as { last_value: number | string | null }[];
		return Number(rows[0]?.last_value ?? 0);
	};
	beforeAll(async () => {
		await assertTestDatabase('sequence_verdict_native S2-3');
		await sql.unsafe(`DROP TABLE IF EXISTS "${TABLE}"`, []);
		await sql.unsafe(`DROP SEQUENCE IF EXISTS "${TABLE}_id_seq"`, []);
		// the install seed's shape (schema.sql: matrix_id_seq) — no OWNED BY
		await sql.unsafe(`CREATE SEQUENCE "${TABLE}_id_seq"`, []);
		await sql.unsafe(
			`CREATE TABLE "${TABLE}" (id integer DEFAULT nextval('"${TABLE}_id_seq"') PRIMARY KEY, v text)`,
			[],
		);
	});
	afterAll(async () => {
		await sql.unsafe(`DROP TABLE IF EXISTS "${TABLE}"`, []);
		await sql.unsafe(`DROP SEQUENCE IF EXISTS "${TABLE}_id_seq"`, []);
	});

	test('pg_get_serial_sequence cannot see it — the repair must not depend on it', async () => {
		const rows = (await sql.unsafe(`SELECT pg_get_serial_sequence($1, 'id') AS seq`, [
			`public.${TABLE}`,
		])) as { seq: string | null }[];
		expect(rows[0]?.seq).toBeNull();
	});

	test('a repair that FAILS is reported as failed — the hint, result false (never "FIX AUTOMATIC" alone)', async () => {
		// a sequence capped below the table's ids: setval past MAXVALUE errors
		await sql.unsafe(`ALTER SEQUENCE "${TABLE}_id_seq" MAXVALUE 100`, []);
		await sql.unsafe(`INSERT INTO "${TABLE}" (v) VALUES ('primed')`, []);
		await sql.unsafe(`INSERT INTO "${TABLE}" (id, v) VALUES (500, 'over')`, []);
		try {
			const report = (await checkSequences({ tables: [TABLE] })) as {
				result: boolean;
				msg: string;
			};
			expect(report.result).toBe(false);
			expect(report.msg).toContain(
				`Use: <b>SELECT setval('public.${TABLE}_id_seq', 500, true);</b>`,
			);
		} finally {
			await sql.unsafe(`DELETE FROM "${TABLE}"`, []);
			await sql.unsafe(`ALTER SEQUENCE "${TABLE}_id_seq" NO MAXVALUE`, []);
		}
	});

	test('the door raises it to MAX(id) and reports success', async () => {
		// a USED sequence (last_value non-NULL — primed HERE, never by an earlier
		// leg: W9 review3 #18), behind the rows a restore brought
		await sql.unsafe(`DELETE FROM "${TABLE}"`, []);
		await sql.unsafe(`SELECT setval('"${TABLE}_id_seq"', 1, true)`, []);
		await sql.unsafe(`INSERT INTO "${TABLE}" (id, v) VALUES (321, 'x')`, []);
		const report = (await checkSequences({ tables: [TABLE] })) as { result: boolean };
		expect(await currentValue()).toBe(321);
		expect(report.result).toBe(true);
	});
});
