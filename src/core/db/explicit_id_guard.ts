/**
 * THE GUARDED COUNTER RAISE (RCX-079, WC-2026-11-30-explicit-id-ceiling).
 *
 * A create at an EXPLICIT id raises the section's record counter to it, and the
 * raise is IRREVERSIBLE: no writer may lower a counter (matrix_counter_monotonic
 * tripwire), and the counters panel refuses to repair across a large gap. Two
 * bounds keep that raise a decision rather than a side effect:
 *
 *   1. THE CEILING — every explicit-id insert, every caller
 *      (matrix_write.ts insertExplicitIdRow, EXPLICIT_ID_CEILING): an id the
 *      counter could not be raised to and still allocate is refused.
 *   2. THE GAP — {@link assertExplicitIdHeadroom}, asked by every door whose
 *      explicit id comes from USER INPUT (a CSV key, a filename's digits, a
 *      call-number address): an id more than {@link EXPLICIT_ID_MAX_GAP} above
 *      the section's current counter (or its history floor) is refused unless
 *      the caller states a confirmed large raise — a person deciding it, with
 *      the number in front of them, never a typo in one cell.
 *
 * Engine doors that materialize KNOWN ids (provisioning, an undelete, an
 * archive restore, the save path's lost-create race) do not ask the gap: their
 * ids are not chosen by the person at the keyboard.
 */

import { DedaloError } from '../errors/dedalo_error.ts';
import { counterFloorExpression, counterTableFor } from './matrix_write.ts';
import { sql } from './postgres.ts';

/** The largest raise a user-supplied explicit id may cause without a confirmation (the counters panel's bulk-repair gap). */
export const EXPLICIT_ID_MAX_GAP = 10_000;

/** The section's counter as the allocator sees it: the stored value, or the history floor when that is higher. */
export async function currentCounterFloor(tableName: string, sectionTipo: string): Promise<number> {
	const counterTable = counterTableFor(tableName);
	const rows = (await sql.unsafe(
		`SELECT GREATEST(
		   COALESCE((SELECT value FROM ${counterTable} WHERE tipo = $1), 0),
		   ${counterFloorExpression(tableName)}
		 ) AS value`,
		[sectionTipo],
	)) as { value: number | string | null }[];
	return Number(rows[0]?.value ?? 0);
}

declare const LARGE_RAISE_CONFIRMATION: unique symbol;

/**
 * A large-raise confirmation JUDGED against the principal — a BRANDED boolean
 * (review fold 0d3bbc764a S2: provenance is a type, not a spelling). Its ONLY
 * producer is `largeRaiseConfirmed()` (src/core/tools/large_raise_confirm.ts, the
 * one cast — census: explicit_id_headroom_census_tripwire); a raw `true`, a request
 * option or `judge() || raw` (which widens to boolean) does not type-check where a
 * confirmation is carried. Declared HERE, the door's contract, so db/ never imports
 * tools/.
 */
export type LargeRaiseConfirmation = boolean & { readonly [LARGE_RAISE_CONFIRMATION]: true };

/**
 * Refuse a USER-SUPPLIED explicit id that would raise the section's counter by
 * more than {@link EXPLICIT_ID_MAX_GAP} (`request.invalid`, public — the operator's
 * repair sentence reaches the import report, WC-2026-12-20-import-refusals-public; the
 * current counter and the gap are the LOG's: engine state, not the caller's input), unless `confirmedLargeRaise` — the caller's
 * statement that a person confirmed this raise. An id at or below the current
 * counter raises nothing and always passes.
 */
export async function assertExplicitIdHeadroom(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
	options: { door: string; confirmedLargeRaise?: LargeRaiseConfirmation | undefined },
): Promise<void> {
	if (options.confirmedLargeRaise === true) return;
	const current = await currentCounterFloor(tableName, sectionTipo);
	if (sectionId - current <= EXPLICIT_ID_MAX_GAP) return;
	const sentence = `section_id ${sectionId} would raise the record counter of '${sectionTipo}' from ${current} by ${sectionId - current} (more than ${EXPLICIT_ID_MAX_GAP}); a counter can never be lowered again — confirm the raise to proceed`;
	throw new DedaloError('request.invalid', {
		message: `${options.door}: ${sentence}`,
		// the operator's own sentence for an import report: the caller's id and the
		// bound only (the door, the counter and the gap are the log's)
		publicMessage: `section_id ${sectionId} would raise the record counter of '${sectionTipo}' by more than ${EXPLICIT_ID_MAX_GAP}; a counter can never be lowered again — confirm the raise to proceed`,
		coordinates: { section_tipo: sectionTipo, door: options.door },
	});
}
