/**
 * The ACTIVITY rows a gate's own writes leave behind — `matrix_activity`
 * (section dd542), one 'NEW' row per record a door creates (create_record.ts →
 * activity_log.ts logActivity): `string.dd546` = the WHERE tipo (the created
 * record's section), `misc.dd551[0].value.section_id` = its id.
 *
 * WHY A HELPER. The situation teardown (src/core/test_data/situations/
 * situation.ts dropSituation / residueOf) sweeps and counts matrix rows, TM and
 * counters — NOT activity rows — so a gate that creates records at runtime and
 * trusts `dropSituation() === 0` leaves its activity rows on the suite database
 * on every run, invisible to its own residue assertion. This helper sweeps them
 * AND counts them, so the gate can assert zero activity residue too.
 *
 * Scope: rows naming one section tipo — all of them for a scratch (`zz*`)
 * section the gate owns, or only the given record ids for a SHARED section
 * (the dd800 bulk-run records other gates mint too).
 */

import { sql } from '../../src/core/db/postgres.ts';
import { getTldFromTipo } from '../../src/core/ontology/tld.ts';
import { RESERVED_TLD } from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const WHERE = `section_tipo = 'dd542' AND string->'dd546'->0->>'value' = $1`;
const OF_IDS = `(misc->'dd551'->0->'value'->>'section_id')::text = ANY(string_to_array($2, ','))`;

/** The rows' filter: one section tipo, optionally narrowed to record ids. */
function filterOf(
	sectionTipo: string,
	ids?: readonly number[],
): { where: string; params: string[] } {
	if (ids === undefined) return { where: WHERE, params: [sectionTipo] };
	return { where: `${WHERE} AND ${OF_IDS}`, params: [sectionTipo, ids.map(String).join(',')] };
}

/** How many activity rows name `sectionTipo` (optionally only `ids`). */
export async function countActivityRows(
	sectionTipo: string,
	ids?: readonly number[],
): Promise<number> {
	if (ids !== undefined && ids.length === 0) return 0;
	const { where, params } = filterOf(sectionTipo, ids);
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM matrix_activity WHERE ${where}`,
		params,
	)) as { n: number }[];
	return rows[0]?.n ?? 0;
}

/** Delete the activity rows naming `sectionTipo` (optionally only `ids`) on the SUITE database. */
export async function sweepActivityRows(
	sectionTipo: string,
	ids?: readonly number[],
): Promise<void> {
	if (ids !== undefined && ids.length === 0) return;
	await assertTestDatabase('sweepActivityRows');
	const { where, params } = filterOf(sectionTipo, ids);
	await sql.unsafe(`DELETE FROM matrix_activity WHERE ${where}`, params);
}

/**
 * BY RECORD ADDRESS, whatever the action: every activity row whose dd551
 * payload names `sectionTipo`/one of `ids` — the NEW row create_record writes,
 * a SAVE's row (its WHERE is the COMPONENT tipo, so the dd546 filter above
 * misses it; its section rides in the payload) and a DELETE's. For a gate that
 * mints records in a SHARED section and must leave no trace of THEM.
 */
const OF_RECORD = `section_tipo = 'dd542'
	AND misc->'dd551'->0->'value'->>'section_tipo' = $1
	AND (misc->'dd551'->0->'value'->>'section_id') = ANY(string_to_array($2, ','))`;

/** How many activity rows name one of these records (by payload address). */
export async function countRecordActivityRows(
	sectionTipo: string,
	ids: readonly number[],
): Promise<number> {
	if (ids.length === 0) return 0;
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM matrix_activity WHERE ${OF_RECORD}`,
		[sectionTipo, ids.map(String).join(',')],
	)) as { n: number }[];
	return rows[0]?.n ?? 0;
}

/**
 * Delete the activity rows naming one of these records (by payload address) on
 * the SUITE database. Returns how many it deleted — a gate whose records are
 * KNOWN to log floors the predicate with it (a residue count by the same
 * predicate is 0 when the predicate matches nothing: W5 review 3 #11).
 */
export async function sweepRecordActivityRows(
	sectionTipo: string,
	ids: readonly number[],
): Promise<number> {
	if (ids.length === 0) return 0;
	await assertTestDatabase('sweepRecordActivityRows');
	const deleted = (await sql.unsafe(`DELETE FROM matrix_activity WHERE ${OF_RECORD} RETURNING id`, [
		sectionTipo,
		ids.map(String).join(','),
	])) as unknown[];
	return deleted.length;
}

/**
 * The rows about USER ACCOUNTS: the record's own saves and deletes (the payload names it), and
 * whatever the account itself did, a revocation included (dd543, who).
 */
const OF_ACCOUNT = `section_tipo = 'dd542' AND (
	(misc->'dd551'->0->'value'->>'section_tipo' = 'dd128'
	 AND misc->'dd551'->0->'value'->>'section_id' = ANY(string_to_array($1, ',')))
	OR relation->'dd543'->0->>'section_id' = ANY(string_to_array($1, ',')))`;

/**
 * Delete them on the SUITE database; returns how many. The revocation seam never awaits its
 * audit row, so it sweeps until a round finds none.
 */
export async function sweepAccountActivityRows(ids: readonly number[]): Promise<number> {
	if (ids.length === 0) return 0;
	await assertTestDatabase('sweepAccountActivityRows');
	let total = 0;
	for (let quiet = 0; quiet < 3; ) {
		const deleted = (await sql.unsafe(
			`DELETE FROM matrix_activity WHERE ${OF_ACCOUNT} RETURNING id`,
			[ids.map(String).join(',')],
		)) as unknown[];
		total += deleted.length;
		quiet = deleted.length === 0 ? quiet + 1 : 0;
		if (quiet < 3) await Bun.sleep(50);
	}
	return total;
}

/**
 * EVERY activity row of a SCRATCH (`zz*`) section the gate owns, whatever the
 * action and whatever the record id: the NEW rows (WHERE = the section) and
 * every row whose dd551 payload names the section (a SAVE's, a DELETE's). For a
 * gate whose records come and go at ids it does not track one by one.
 */
const OF_SECTION = `section_tipo = 'dd542'
	AND (string->'dd546'->0->>'value' = $1
	     OR misc->'dd551'->0->'value'->>'section_tipo' = $1)`;

function assertScratchSection(sectionTipo: string): void {
	if (!RESERVED_TLD.test(getTldFromTipo(sectionTipo) ?? '')) {
		throw new Error(`activity sweep by section is for zz scratch sections only ('${sectionTipo}')`);
	}
}

/** How many activity rows name the scratch section `sectionTipo`, by WHERE or by payload. */
export async function countScratchSectionActivityRows(sectionTipo: string): Promise<number> {
	assertScratchSection(sectionTipo);
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM matrix_activity WHERE ${OF_SECTION}`,
		[sectionTipo],
	)) as { n: number }[];
	return rows[0]?.n ?? 0;
}

/**
 * Delete every activity row naming the scratch section `sectionTipo` on the
 * SUITE database. Returns how many it deleted (the predicate's floor, as above).
 */
export async function sweepScratchSectionActivityRows(sectionTipo: string): Promise<number> {
	assertScratchSection(sectionTipo);
	await assertTestDatabase('sweepScratchSectionActivityRows');
	const deleted = (await sql.unsafe(
		`DELETE FROM matrix_activity WHERE ${OF_SECTION} RETURNING id`,
		[sectionTipo],
	)) as unknown[];
	return deleted.length;
}

/**
 * ROWS A GATE CAUSED, by WHAT code and actor. A gate takes a MARK (the highest row
 * id now), acts, then reads the rows above it; every row read is remembered and
 * swept by sweepSeenActivityRows. `atLeast` polls (≤3 s) for emitters that write
 * off the response path (password_reset request rows).
 */
const seenRowIds = new Set<number>();

export interface ActivityRowSeen {
	where: string;
	host: string;
	data: Record<string, unknown>;
}

/** The highest matrix_activity row id now (rows above it are this gate's). */
export async function activityMark(): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT COALESCE(max(section_id), 0)::bigint AS m FROM matrix_activity WHERE section_tipo = 'dd542'`,
	)) as { m: string | number }[];
	return Number(rows[0]?.m ?? 0);
}

/** The rows of dd42 `whatCode` that `userId` wrote above `mark`, oldest first. */
export async function activityRowsSince(
	mark: number,
	whatCode: number,
	userId: number,
	{ atLeast = 0 }: { atLeast?: number } = {},
): Promise<ActivityRowSeen[]> {
	const deadline = Date.now() + 3000;
	for (;;) {
		const rows = (await sql.unsafe(
			`SELECT section_id,
			        string->'dd546'->0->>'value' AS "where",
			        string->'dd544'->0->>'value' AS host,
			        misc->'dd551'->0->'value' AS data
			   FROM matrix_activity
			  WHERE section_tipo = 'dd542' AND section_id > $1
			    AND (relation->'dd545'->0->>'section_id') = $2
			    AND (relation->'dd543'->0->>'section_id') = $3
			  ORDER BY section_id`,
			[mark, String(whatCode), String(userId)],
		)) as { section_id: number; where: string; host: string; data: Record<string, unknown> }[];
		for (const row of rows) seenRowIds.add(Number(row.section_id));
		if (rows.length >= atLeast || Date.now() > deadline) {
			return rows.map(({ where, host, data }) => ({ where, host, data }));
		}
		await Bun.sleep(50);
	}
}

/** tool_export's dd42 DOWNLOAD (code 10) rows of `userId` above `mark`. */
export function exportActivityRowsSince(mark: number, userId: number): Promise<ActivityRowSeen[]> {
	return activityRowsSince(mark, 10, userId);
}

/** Delete every row activityRowsSince returned (SUITE database only). */
export async function sweepSeenActivityRows(): Promise<void> {
	await assertTestDatabase('sweepSeenActivityRows');
	if (seenRowIds.size === 0) return;
	await sql.unsafe(
		`DELETE FROM matrix_activity WHERE section_tipo = 'dd542' AND section_id = ANY($1::bigint[])`,
		[[...seenRowIds]],
	);
	seenRowIds.clear();
}
