/**
 * WEIGH, THEN LOAD (RDA-042): a set of rows whose jsonb columns leave the
 * database only when their TOTAL weight fits the caller's bound.
 *
 * A page is bounded in rows and a prefetch in records, but a row is not bounded
 * in bytes (one transcription is megabytes), so a count says nothing about the
 * memory a batch takes. The rows are weighed and loaded in ONE statement: the
 * weight is each column's JSON text length, summed over the whole set by a
 * window; past the bound every jsonb column comes back NULL, so nothing heavy
 * is transferred and the caller learns the weight it was refused for.
 */

import { sql } from './postgres.ts';

export interface WeighedRows {
	/** The rows — EMPTY when `bytes` passes the bound. */
	readonly rows: Record<string, unknown>[];
	/** The JSON bytes of every jsonb column of every row of the set. */
	readonly bytes: number;
}

/**
 * Run `innerSql` (a SELECT of `plain` + `jsonb` columns — identifiers from fixed
 * allowlists, never input; values bound in `params`) under `maxBytes`. No order
 * is promised: the callers key the rows by record.
 */
export async function readWeighedRows(
	inner: { sql: string; params: readonly (string | number | null)[] },
	columns: { plain: readonly string[]; jsonb: readonly string[] },
	maxBytes: number,
): Promise<WeighedRows> {
	const weight = columns.jsonb
		.map((column) => `COALESCE(octet_length(page."${column}"::text), 0)::bigint`)
		.join(' + ');
	const bound = `$${inner.params.length + 1}::bigint`;
	const plain = columns.plain.map((column) => `weighed."${column}"`).join(', ');
	const loaded = columns.jsonb
		.map(
			(column) =>
				`CASE WHEN weighed.total_bytes <= ${bound} THEN weighed."${column}" END AS "${column}"`,
		)
		.join(', ');
	const rows = (await sql.unsafe(
		`SELECT ${plain}, ${loaded}, weighed.total_bytes::text AS total_bytes
		 FROM (SELECT page.*, sum(${weight}) OVER () AS total_bytes
		       FROM (${inner.sql}) AS page) AS weighed`,
		[...inner.params, Math.max(0, Math.floor(maxBytes))],
	)) as Record<string, unknown>[];
	const bytes = Number(rows[0]?.total_bytes ?? 0);
	return { rows: bytes > maxBytes ? [] : rows, bytes };
}
