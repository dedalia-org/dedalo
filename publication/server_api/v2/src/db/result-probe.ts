/**
 * THE RESULT-SIZE PROBE (W7 review #5, RCX-115/118 follow-up) — what a row read WOULD
 * return, measured by the database before the read is sent.
 *
 * The result budget (security/request-budget.ts) used to be charged only AFTER a result
 * set was in memory: `GET /records?limit=1000` on a table of 500 KB transcriptions read
 * ~500 MB into the process before the 413 — a handful of such requests OOM-kill the
 * publication host, every one of them "refused". A bound must hold BEFORE the read.
 *
 * So a row read (db/pool.ts dbExecute with a `{ columns }` declaration) is first sent as
 *
 *   SELECT COUNT(*) AS probe_rows, COALESCE(SUM(<per-row size>), 0) AS probe_chars
 *   FROM (<the statement, its own WHERE / ORDER BY / LIMIT intact>) AS __dedalo_result_probe
 *
 * The derived table keeps the statement's LIMIT, so the probe measures EXACTLY the rows the
 * read would return. The per-row size mirrors request-budget.ts estimateResultBytes: every
 * key by its length, a text value by its CHARACTER length (the estimate counts UTF-16 units,
 * not UTF-8 bytes), a NULL at the fixed scalar cost. A non-text scalar is measured by its
 * text form — never more than the estimate's fixed cost by much, and the post-read charge
 * still runs: the probe bounds what is READ, chargeResult still decides on what was.
 *
 * Pure: no config, no pool — the root suite runs it against its own MariaDB
 * (test/unit/publication_api_result_probe_native.test.ts).
 */

/** The derived-table alias of a probe (also how the test seam recognises one). */
export const PROBE_ALIAS = '__dedalo_result_probe';

/** The fixed cost the estimate gives a value that is not text (request-budget.ts SCALAR_BYTES). */
const NULL_CHARS = 8;

/** One projected column, quoted as an identifier (a backtick doubled, never trusted). */
function quoted(column: string): string {
	return `\`${column.replaceAll('`', '``')}\``;
}

/** The probe of `sql`, whose result columns are `columns` (the statement's own projection). */
export function resultProbeSql(sql: string, columns: readonly string[]): string {
	if (columns.length === 0) throw new Error('a result-size probe needs the projected columns');
	const keyChars = columns.reduce((sum, column) => sum + column.length, 0);
	const valueChars = columns.map(
		(column) => `COALESCE(CHAR_LENGTH(${PROBE_ALIAS}.${quoted(column)}), ${NULL_CHARS})`,
	);
	return `SELECT COUNT(*) AS probe_rows, COALESCE(SUM(${keyChars} + ${valueChars.join(' + ')}), 0) AS probe_chars FROM (${sql}) AS ${PROBE_ALIAS}`;
}

/** What a probe measured: rows, and their estimated size (request-budget.ts units). */
export interface ProbedResult {
	rows: number;
	bytes: number;
}

/**
 * The probe's answer. MariaDB always answers one row of two numbers (COUNT and a SUM
 * the COALESCE keeps non-null); anything else is not a measurement, and an unmeasured
 * read is never sent — it throws.
 */
export function probedResultOf(rows: readonly Record<string, unknown>[]): ProbedResult {
	const row = rows[0];
	const measured = { rows: Number(row?.probe_rows), bytes: Number(row?.probe_chars) };
	if (rows.length !== 1 || !Number.isFinite(measured.rows) || !Number.isFinite(measured.bytes)) {
		throw new Error('the result-size probe answered no measurement');
	}
	return measured;
}
