/**
 * A RECORD READ WITH ONLY SOME OF ITS JSONB COLUMNS (RDA-042 follow-up). A page is
 * charged the bytes it loads, so it loads the columns its cells show
 * (section/page_columns.ts). A column that was not loaded is never an EMPTY one:
 * reading it throws, whoever asks — a consumer that needs it asks the read-scoped
 * memo (db/record_memo.ts), which loads the missing columns, or is declared as a
 * need of the page.
 *
 * The guard is a non-enumerable accessor of `columns`: assigning the column (a graft
 * on a clone) replaces it. A copy must keep it — {@link cloneColumns}, never a spread.
 */

import { DedaloError } from '../errors/dedalo_error.ts';
import type { MatrixJsonbColumn, MatrixRecord } from './matrix.ts';

type Columns = MatrixRecord['columns'];

/** Mark these jsonb columns as not loaded. Returns the same object. */
export function guardUnloadedColumns(
	columns: Columns,
	unloaded: readonly MatrixJsonbColumn[],
): Columns {
	for (const column of unloaded) {
		Object.defineProperty(columns, column, {
			configurable: true,
			enumerable: false,
			get: () => refuseUnloaded(column),
			set: (value: unknown) => setLoaded(columns, column, value),
		});
	}
	return columns;
}

function refuseUnloaded(column: MatrixJsonbColumn): never {
	throw new DedaloError('internal.invariant', {
		message: `the column '${column}' of this record was not loaded (db/partial_record.ts): declare it in section/page_columns.ts or read the record through the memo`,
	});
}

/** Give a column its value, dropping its guard. */
function setLoaded(columns: Columns, column: MatrixJsonbColumn, value: unknown): void {
	Object.defineProperty(columns, column, {
		configurable: true,
		enumerable: true,
		writable: true,
		value,
	});
}

/** The columns of a record that were not loaded (none for a whole record). */
export function unloadedColumnsOf(record: MatrixRecord): MatrixJsonbColumn[] {
	return (Object.getOwnPropertyNames(record.columns) as MatrixJsonbColumn[]).filter(
		(column) => Object.getOwnPropertyDescriptor(record.columns, column)?.get !== undefined,
	);
}

/** Fill in columns loaded later, on the record its holders share. */
export function fillColumns(record: MatrixRecord, from: MatrixRecord): void {
	for (const column of unloadedColumnsOf(record)) {
		setLoaded(record.columns, column, from.columns[column]);
	}
}

/** A copy of a record's columns that still refuses what was not loaded. */
export function cloneColumns(
	record: MatrixRecord,
	copy: (columns: Columns) => Columns = structuredClone,
): Columns {
	return guardUnloadedColumns(copy(record.columns), unloadedColumnsOf(record));
}
