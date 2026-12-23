/**
 * THE BATCH DOOR OF A READ'S RECORDS (RDA-042): every record a read loads ahead
 * and keeps — the page's own rows, the relation targets a page prefetches, the
 * hits of a relation-list grid — is weighed and charged on the request budget
 * BEFORE it is loaded (resolve/emission_budget.ts: the same budget and the same
 * bytes per unit as the response). Records read one at a time are charged by the
 * read-scoped memo that keeps them (db/record_memo.ts).
 *
 * Outside a request budget (diffusion, a background export, an embedding job)
 * nothing is weighed, as nothing is charged.
 */

import {
	type MatrixJsonbColumn,
	type MatrixRecord,
	readMatrixRecordBatch,
	readMatrixRecordBatchWithin,
} from '../db/matrix.ts';
import { chargeHydration, hydrationBytesLeft } from '../resolve/emission_budget.ts';

/**
 * The batch the read NEEDS: past the budget the read is refused, nothing loaded.
 * `columns` = the jsonb columns the read shows (section/page_columns.ts), the others
 * neither loaded nor charged; absent = whole records.
 */
export async function hydrateRecords(
	table: string,
	sectionTipo: string,
	ids: readonly number[],
	columns?: readonly MatrixJsonbColumn[],
): Promise<Map<number, MatrixRecord>> {
	const left = hydrationBytesLeft();
	if (left === undefined && columns === undefined) {
		return readMatrixRecordBatch(table, sectionTipo, ids);
	}
	const { records, bytes } = await readMatrixRecordBatchWithin(
		table,
		sectionTipo,
		ids,
		left ?? Number.MAX_SAFE_INTEGER, // outside a budget: the same columns, no bound
		columns,
	);
	chargeHydration(bytes); // throws when bytes > left
	return records;
}

/** A batch the read only GUESSES it needs: null (nothing loaded or charged) past the budget. */
export async function hydrateRecordsIfAffordable(
	table: string,
	sectionTipo: string,
	ids: readonly number[],
): Promise<Map<number, MatrixRecord> | null> {
	const left = hydrationBytesLeft();
	if (left === undefined) return readMatrixRecordBatch(table, sectionTipo, ids);
	const { records, bytes } = await readMatrixRecordBatchWithin(table, sectionTipo, ids, left);
	if (bytes > left) return null;
	chargeHydration(bytes);
	return records;
}
