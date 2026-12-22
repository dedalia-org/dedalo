/**
 * ID HEADROOM — how far every SEQUENCE-FED integer column has climbed toward its
 * type's ceiling (RC deep audit E9, owner ruling 2026-12-13 "leave int4, ledger it").
 *
 * WHY. E9 widened the append-only LOG row ids to bigint
 * (0019_log_ids_bigint_online.sql). The owner kept every other sequence-fed
 * integer as it is — above all `matrix_activity.section_id`, fed by
 * `matrix_activity_section_id_seq` at one value per audited action, the next
 * column of that class to meet 2^31-1: past it every activity INSERT fails
 * (22003) — and the activity writer swallows its failures (an audit write never
 * fails the user action), so the log would stop SILENTLY. A known limit is only
 * honest when it announces itself before it bites: this readout is that signal.
 *
 * THE CLASS, from the catalog — never a list: every `integer` / `smallint`
 * column of the public schema fed by a sequence — its DEFAULT draws from one
 * (pg_depend from the default to the sequence), or it is an IDENTITY column
 * (pg_depend from the sequence to the column, deptype 'i') — with that
 * sequence's last value. A column at or past {@link ID_HEADROOM_WARN_RATIO} of
 * its ceiling is LOW. A sequence this role cannot read (no USAGE/SELECT:
 * pg_sequences hides its value) is UNKNOWN, never counted as 0% used.
 *
 * WHERE IT SHOWS: the boot log (server.ts, one warning per low column) and the
 * Maintenance → Database info panel (`id_headroom`, tinted like the statistics
 * verdict). Read-only; one catalog query.
 *
 * Gate: test/unit/id_headroom_native.test.ts.
 */

import { reportDegraded } from '../errors/swallow.ts';
import { sql } from './postgres.ts';

/** A column at or past this share of its type's ceiling is LOW. */
export const ID_HEADROOM_WARN_RATIO = 0.8;

/** The largest value of each sequence-fed column type this readout judges. */
export const TYPE_CEILING: Readonly<Record<string, number>> = Object.freeze({
	integer: 2_147_483_647,
	smallint: 32_767,
});

/** One sequence-fed integer column and how far its sequence has climbed. */
export interface IdHeadroomRow {
	table: string;
	column: string;
	sequence: string;
	type: string;
	/** The sequence's last value; null when it was never used. */
	lastValue: number | null;
	/** False when this role may not read the sequence (its value is hidden). */
	readable: boolean;
}

export interface IdHeadroom {
	/** `low` wins over `unknown`; `ok` only when every column was read. */
	status: 'ok' | 'low' | 'unknown';
	/** Sequence-fed integer columns judged. */
	columns: number;
	/** The low columns, fullest first, as sentences. */
	low: string[];
	/** The columns whose sequence this role cannot read. */
	unreadable: string[];
	detail: string;
}

/** The share of its ceiling a column has used (0 when unused). */
function usedShare(row: IdHeadroomRow): number {
	const ceiling = TYPE_CEILING[row.type];
	if (ceiling === undefined || row.lastValue === null) return 0;
	return row.lastValue / ceiling;
}

const LOW_DETAIL = (count: number) =>
	`${count} sequence-fed integer column(s) are past ${String(ID_HEADROOM_WARN_RATIO * 100)}% of their type's ceiling. At the ceiling every INSERT into that table fails — the activity log stops silently. Widening one is a schema change: plan it with the Dédalo maintainers (engineering/PRODUCTION.md, "Integer id headroom").`;
const UNKNOWN_DETAIL = (count: number) =>
	`${count} sequence-fed integer column(s) could not be judged: the database role may not read their sequence (grant it USAGE or SELECT on the sequence).`;

/** The verdict — PURE, so the threshold is testable without a database. */
export function summarizeIdHeadroom(rows: readonly IdHeadroomRow[]): IdHeadroom {
	const unreadable = rows
		.filter((row) => !row.readable)
		.map((row) => `${row.table}.${row.column} (${row.type}, ${row.sequence}): unreadable`);
	const low = rows
		.filter((row) => row.readable && usedShare(row) >= ID_HEADROOM_WARN_RATIO)
		.sort((a, b) => usedShare(b) - usedShare(a))
		.map(
			(row) =>
				`${row.table}.${row.column} (${row.type}, ${row.sequence}): ${String(row.lastValue)} of ${String(TYPE_CEILING[row.type])} — ${(usedShare(row) * 100).toFixed(1)}% used`,
		);
	const status = low.length > 0 ? 'low' : unreadable.length > 0 ? 'unknown' : 'ok';
	const details = [
		low.length > 0 ? LOW_DETAIL(low.length) : null,
		unreadable.length > 0 ? UNKNOWN_DETAIL(unreadable.length) : null,
	].filter((line) => line !== null);
	return {
		status,
		columns: rows.length,
		low,
		unreadable,
		detail:
			details.join(' ') || 'Every sequence-fed integer column is below its warning threshold.',
	};
}

/**
 * The raw rows: every sequence-fed integer column of the public schema (one
 * catalog query). The two feeds: a DEFAULT drawing from a sequence (the
 * attrdef's dependency on it) and an IDENTITY column (the sequence's internal
 * dependency on the column).
 */
export async function readIdHeadroomRows(): Promise<IdHeadroomRow[]> {
	const rows = (await sql.unsafe(
		`WITH fed AS (
		   SELECT d.adrelid AS relid, d.adnum AS attnum, dep.refobjid AS seqid
		     FROM pg_attrdef d
		     JOIN pg_depend dep ON dep.classid = 'pg_attrdef'::regclass AND dep.objid = d.oid
		                       AND dep.refclassid = 'pg_class'::regclass
		   UNION
		   SELECT dep.refobjid, dep.refobjsubid, dep.objid
		     FROM pg_depend dep
		    WHERE dep.classid = 'pg_class'::regclass AND dep.refclassid = 'pg_class'::regclass
		      AND dep.deptype = 'i' AND dep.refobjsubid > 0
		 )
		 SELECT c.relname AS table_name, a.attname AS column_name, s.relname AS sequence_name,
		        format_type(a.atttypid, NULL) AS type, ps.last_value::text AS last_value,
		        (has_sequence_privilege(s.oid, 'USAGE') OR has_sequence_privilege(s.oid, 'SELECT')) AS readable
		   FROM fed
		   JOIN pg_attribute a ON a.attrelid = fed.relid AND a.attnum = fed.attnum AND NOT a.attisdropped
		   JOIN pg_class c ON c.oid = fed.relid AND c.relnamespace = 'public'::regnamespace
		   JOIN pg_class s ON s.oid = fed.seqid AND s.relkind = 'S'
		   JOIN pg_sequences ps ON ps.schemaname = s.relnamespace::regnamespace::text
		                       AND ps.sequencename = s.relname
		  WHERE a.atttypid IN ('integer'::regtype, 'smallint'::regtype)
		  ORDER BY 1, 2`,
		[],
	)) as Record<string, unknown>[];
	return rows.map((row) => ({
		table: String(row.table_name),
		column: String(row.column_name),
		sequence: String(row.sequence_name),
		type: String(row.type),
		lastValue: row.last_value === null ? null : Number(row.last_value),
		readable: row.readable === true,
	}));
}

/** Read and judge. */
export async function readIdHeadroom(): Promise<IdHeadroom> {
	return summarizeIdHeadroom(await readIdHeadroomRows());
}

/**
 * THE BOOT LINE: one warning per low column, said at start; never fatal — an
 * unreadable catalog is logged and the boot goes on.
 */
export async function warnLowIdHeadroom(): Promise<void> {
	try {
		const headroom = await readIdHeadroom();
		for (const line of headroom.low) console.warn(`[boot] ID HEADROOM LOW: ${line}`);
		for (const line of headroom.unreadable) console.warn(`[boot] ID HEADROOM UNKNOWN: ${line}`);
		if (headroom.status !== 'ok') console.warn(`[boot] ${headroom.detail}`);
	} catch (error) {
		reportDegraded('db', 'id_headroom_read_failed', error);
	}
}
