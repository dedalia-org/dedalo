/**
 * THE INTEGER ID HEADROOM READOUT (src/core/db/id_headroom.ts — RC deep audit
 * E9, owner ruling 2026-12-13 "leave matrix_activity.section_id int4, ledger
 * it"): a ledgered limit announces itself before it bites.
 *
 * Legs:
 *   H1 the verdict (pure): the last value below the ratio → ok, the first one
 *      past it → low (no integer sits exactly AT 80% of either ceiling, so `>=`
 *      and `>` are one verdict), fullest first, named with its sequence; an
 *      unused sequence (null) and an unknown type are never low; an unreadable
 *      sequence is UNKNOWN, never ok, and low wins over it;
 *   H2 the CLASS comes from the catalog: matrix_activity.section_id (the owner's
 *      kept int4) is judged, and an IDENTITY column too (scratch); the widened
 *      log ids (bigint since 0019) are not;
 *   H3 a scratch table whose serial is set past the ratio reads LOW, through the
 *      live query, the eager card value and the panel value (database_info).
 *
 * Mutants (each red): the ratio comparison inverted (H1, H3); the catalog query
 * narrowed to a named list (H2); the identity feed dropped (H2); an unreadable
 * sequence read as unused (H1); the eager value without the readout (H3).
 *
 * Writes: scratch tables `zz_id_headroom_probe` / `zz_id_headroom_identity` in
 * the marked suite DB, dropped after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	widget as databaseInfo,
	databaseInfoGetValue,
} from '../../src/core/area_maintenance/widgets/database_info.ts';
import {
	ID_HEADROOM_WARN_RATIO,
	type IdHeadroomRow,
	readIdHeadroom,
	readIdHeadroomRows,
	summarizeIdHeadroom,
	TYPE_CEILING,
} from '../../src/core/db/id_headroom.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const PROBE = 'zz_id_headroom_probe';
const IDENTITY = 'zz_id_headroom_identity';
const INT4 = TYPE_CEILING.integer as number;

const row = (lastValue: number | null, type = 'integer', table = 't'): IdHeadroomRow => ({
	table,
	column: 'id',
	sequence: `${table}_id_seq`,
	type,
	lastValue,
	readable: true,
});

beforeAll(async () => {
	await assertTestDatabase('id_headroom_native');
	await sql.unsafe(`DROP TABLE IF EXISTS ${PROBE}`, []);
	await sql.unsafe(`CREATE TABLE ${PROBE} (id serial PRIMARY KEY, note text)`, []);
	await sql.unsafe(`DROP TABLE IF EXISTS ${IDENTITY}`, []);
	await sql.unsafe(
		`CREATE TABLE ${IDENTITY} (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, note text)`,
		[],
	);
});

afterAll(async () => {
	await sql.unsafe(`DROP TABLE IF EXISTS ${PROBE}`, []);
	await sql.unsafe(`DROP TABLE IF EXISTS ${IDENTITY}`, []);
});

describe('E9: sequence-fed integer ids announce their ceiling', () => {
	test('H1 the verdict: the ratio decides, fullest first; unused and unknown are never low', () => {
		const under = Math.floor(INT4 * ID_HEADROOM_WARN_RATIO);
		const at = Math.ceil(INT4 * ID_HEADROOM_WARN_RATIO);
		expect(summarizeIdHeadroom([row(under), row(null), row(10 ** 12, 'bigint')]).status).toBe('ok');
		const verdict = summarizeIdHeadroom([
			row(at, 'integer', 'a'),
			row(INT4, 'integer', 'b'),
			row(30_000, 'smallint', 'c'),
		]);
		expect(verdict.status).toBe('low');
		expect(verdict.columns).toBe(3);
		expect(verdict.low).toEqual([
			expect.stringMatching(
				/^b\.id \(integer, b_id_seq\): 2147483647 of 2147483647 — 100\.0% used$/,
			),
			expect.stringMatching(/^c\.id \(smallint, c_id_seq\): 30000 of 32767/),
			expect.stringMatching(/^a\.id \(integer, a_id_seq\)/),
		]);
		expect(verdict.detail).toContain('sequence-fed integer column(s) are past 80%');
		const hidden = { ...row(null, 'integer', 'h'), readable: false };
		const unknown = summarizeIdHeadroom([row(under), hidden]);
		expect(unknown.status).toBe('unknown');
		expect(unknown.unreadable).toEqual(['h.id (integer, h_id_seq): unreadable']);
		expect(summarizeIdHeadroom([row(at), hidden]).status).toBe('low');
	});

	test('H2 the class is the catalog: the kept int4 activity section_id is judged, the widened log ids are not', async () => {
		const judged = (await readIdHeadroomRows()).map((entry) => `${entry.table}.${entry.column}`);
		expect(judged).toContain('matrix_activity.section_id');
		expect(judged).toContain(`${IDENTITY}.id`);
		for (const widened of [
			'matrix_time_machine.id',
			'matrix_activity.id',
			'matrix_activity_diffusion.id',
		]) {
			expect(judged).not.toContain(widened);
		}
		// anti-vacuity: the class is wider than one column (every serial matrix id is in it)
		expect(judged.length).toBeGreaterThan(5);
	});

	test('H3 a column past the ratio reads LOW — the live read, the eager card value and the panel', async () => {
		await sql.unsafe(`SELECT setval('${PROBE}_id_seq', $1)`, [INT4 - 1000]);
		const live = await readIdHeadroom();
		expect(live.status).toBe('low');
		expect(live.low.some((line) => line.startsWith(`${PROBE}.id (integer, ${PROBE}_id_seq)`))).toBe(
			true,
		);
		const eager = (await databaseInfo.eagerValue?.()) as { id_headroom: { status: string } };
		expect(eager.id_headroom.status).toBe('low');
		const panel = (await databaseInfoGetValue()) as { data: { id_headroom: { status: string } } };
		expect(panel.data.id_headroom.status).toBe('low');
	}, 60_000);
});
