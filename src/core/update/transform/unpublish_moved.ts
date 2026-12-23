/**
 * WHAT A MOVED ADDRESS OWES THE PUBLIC TIER (RDA-311). move_tld and move_locator end the
 * old address of every record they move, exactly as a delete does — but its published rows
 * and files, and the publication marker its media are served by, stayed where they were:
 * publishing the moved record then added a second public copy, and no later unpublish or
 * delete could reach the first.
 *
 * THE SAME DEBT, THE SAME WRITER as the delete door (delete_record.ts, LIFE-07) and a
 * thesaurus reset (install/hierarchy_reset_debt.ts): one dd1758 `unpublish_pending` row per
 * record and element, written INSIDE the file's transaction — a rolled-back file owes
 * nothing — and settled after its COMMIT. The rows name the OLD address: the reference walk
 * leaves an owed row alone (reference_walk.ts). The moved record is published again, at its
 * new address, by its next publication run.
 *
 * A section with no publication target owes nothing. So the diffusion map must still name
 * the OLD section: once the ontology forgets it, nobody knows where it was published.
 */

import { getTransactionMemo, registerCommitActionOnce } from '../../db/postgres.ts';
import {
	ledgerUnpublishIntent,
	settleUnpublishIntent,
	type UnpublishIntent,
} from '../../diffusion_bridge/diffusion_delete.ts';
import { getSectionDiffusionTargets } from '../../diffusion_bridge/diffusion_map.ts';
import { withUnansweredTargets } from '../../diffusion_bridge/unanswered_targets.ts';
import { emit } from '../../log/emit.ts';
import type { TransformRecorder } from './report.ts';

/** The transaction's owed records, and the once-key of the one action that settles them. */
const OWED = Symbol('unpublishes owed by moved records');
const SETTLE_OWED = Symbol('settle the unpublishes owed by moved records');

/**
 * A public tier that does not answer is not asked once per record: after this many
 * records in a row that did not settle, the rest wait for the pending-unpublish queue.
 */
const UNSETTLED_IN_A_ROW = 20;

/** Owe the unpublish of one record's old address; settled once the move commits. */
export async function oweUnpublish(
	sectionTipo: string,
	sectionId: number,
	actor: number,
): Promise<void> {
	const intent = await ledgerUnpublishIntent(sectionTipo, sectionId, actor);
	if (intent.rows.length === 0) return;
	const memo = getTransactionMemo();
	const owed = (memo?.get(OWED) as UnpublishIntent[] | undefined) ?? [];
	owed.push(intent);
	memo?.set(OWED, owed);
	if (!registerCommitActionOnce(SETTLE_OWED, () => withUnansweredTargets(() => settleOwed(owed))))
		await settleOwed([intent]);
}

/** Settle the rows in order; what the public tier does not confirm stays on the ledger. */
async function settleOwed(owed: readonly UnpublishIntent[]): Promise<void> {
	let unsettled = 0;
	for (const intent of owed) {
		const { pending } = await settleUnpublishIntent(intent);
		unsettled = pending === 0 ? 0 : unsettled + 1;
		if (unsettled < UNSETTLED_IN_A_ROW) continue;
		emit({
			severity: 'error',
			subsystem: 'transform',
			event: 'moved_records_not_unpublished',
			fields: {
				in_a_row: unsettled,
				effect: 'the rest stay pending (dd1758) for the pending-unpublish queue',
			},
		});
		return;
	}
}

/** Say how many records of a moved section owe an unpublish (dry run and execute alike). */
export async function reportOwedUnpublishes(
	sectionTipo: string,
	records: number,
	recorder: TransformRecorder,
): Promise<void> {
	if (records === 0) return;
	const targets = await getSectionDiffusionTargets(sectionTipo);
	const elements = new Set(targets.map((target) => target.element_tipo));
	if (elements.size === 0) return;
	recorder.record({
		op: 'unpublish_old_address',
		table: 'matrix_activity_diffusion',
		target: sectionTipo,
		detail: `${records} record(s), ${elements.size} publication element(s): withdrawn after the move, or left pending (dd1758); publish the moved records again`,
	});
}
