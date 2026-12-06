/**
 * dataframe_control's TEST SCOPE — the one way a gate narrows the orphan scan
 * and drives its budget clock, without touching a production constant.
 *
 * Why it exists (review 913a66a8e7..cfd31e67de #1/#6): the fix-mode gates
 * need the scan to walk ONLY their own twin rows (the suite table holds other
 * gates' frames, which a fix run would rewrite) and a budget that runs out at a
 * point the gate chooses, not at a wall-clock race. The earlier gate cloned the
 * table and pushed the clone into MATRIX_TABLE_ALLOWLIST at run time — a test
 * widening the production SQL-identifier check. This scope only NARROWS:
 *  - `rows`: the scan reads only these records of the table (bound parameters);
 *  - `now`: the budget clock (ms) the scan reads instead of Date.now().
 *
 * LIFECYCLE: request-scoped by construction — an AsyncLocalStorage scope opened
 * only by runDataframeScanUnderTestScope around one gate's call; outside it the
 * store is absent and the scan is the production one. REFUSED outside a test
 * process (internal.invariant). No production file names the opener
 * (census leg in test/unit/dataframe_orphan_fix_native.test.ts).
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { isTestProcess } from '../../../config/suite_database.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';

/** What a gate narrows: the records walked, and the clock the budgets read. */
export interface DataframeScanTestScope {
	readonly rows?: { readonly sectionTipo: string; readonly sectionIds: readonly number[] };
	readonly now?: () => number;
}

const scanTestScope = new AsyncLocalStorage<DataframeScanTestScope>();

/** The scope in force (a gate's, inside its call), else undefined — the production scan. */
export function dataframeScanTestScope(): DataframeScanTestScope | undefined {
	return scanTestScope.getStore();
}

/** Run `work` under a narrowing test scope — TEST PROCESS ONLY. */
export async function runDataframeScanUnderTestScope<R>(
	scope: DataframeScanTestScope,
	work: () => Promise<R>,
): Promise<R> {
	if (!isTestProcess()) {
		throw new DedaloError('internal.invariant', {
			message: 'dataframe_control: the scan test scope is refused outside a test process',
		});
	}
	return await scanTestScope.run(scope, work);
}
