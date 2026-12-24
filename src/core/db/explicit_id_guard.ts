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
 *      the number in front of them, never a typo in one cell. A door that
 *      creates many records in one run hands its {@link ExplicitIdRun}: the gap
 *      then bounds what the whole run skips, not what each row does (RDA-1727).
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
 * The ids one import RUN has skipped, per section (RDA-1727). Judged one row at a time
 * against the counter the row before had just raised, a file whose keys step by the gap
 * walked a counter to the ceiling with no confirmation. A skipped id is one the counter
 * passes with no record at it, so a dense file of any length spends nothing, a record
 * created below the counter gives its id back, and a raise that did not land (its row
 * rolled back) is not counted.
 */
export class ExplicitIdRun {
	readonly #sections = new Map<string, { skipped: number; raisedTo: number; jump: number }>();

	/** The ids this run skipped in the section so far, given the live counter. */
	skipped(sectionTipo: string, current: number): number {
		const state = this.#sections.get(sectionTipo);
		if (state === undefined) return 0;
		return state.raisedTo > current ? state.skipped - state.jump : state.skipped;
	}

	/** An id the gap admitted, about to be created. */
	admit(sectionTipo: string, current: number, sectionId: number): void {
		const before = this.skipped(sectionTipo, current);
		const jump = Math.max(sectionId - current - 1, 0);
		const filled = sectionId <= current ? 1 : 0;
		this.#sections.set(sectionTipo, {
			skipped: Math.max(before + jump - filled, 0),
			raisedTo: Math.max(sectionId, current),
			jump,
		});
	}
}

/**
 * Refuse a USER-SUPPLIED explicit id that would raise the section's counter by
 * more than {@link EXPLICIT_ID_MAX_GAP} (`request.invalid`, public — the operator's
 * repair sentence reaches the import report, WC-2026-12-20-import-refusals-public; the
 * current counter and the gap are the LOG's: engine state, not the caller's input), unless `confirmedLargeRaise` — the caller's
 * statement that a person confirmed this raise. An id at or below the current
 * counter raises nothing and always passes. With a `run`, the ids it already skipped in
 * the section count against the same gap.
 */
export async function assertExplicitIdHeadroom(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
	options: {
		door: string;
		confirmedLargeRaise?: LargeRaiseConfirmation | undefined;
		run?: ExplicitIdRun;
	},
): Promise<void> {
	if (options.confirmedLargeRaise === true) return;
	const current = await currentCounterFloor(tableName, sectionTipo);
	const skipped = options.run?.skipped(sectionTipo, current) ?? 0;
	if (sectionId <= current || sectionId - current + skipped <= EXPLICIT_ID_MAX_GAP) {
		options.run?.admit(sectionTipo, current, sectionId);
		return;
	}
	const sentence = `section_id ${sectionId} would raise the record counter of '${sectionTipo}' from ${current} by ${sectionId - current}, after ${skipped} id(s) this run already skipped (more than ${EXPLICIT_ID_MAX_GAP}); a counter can never be lowered again — confirm the raise to proceed`;
	throw new DedaloError('request.invalid', {
		message: `${options.door}: ${sentence}`,
		// the operator's own sentence for an import report: the caller's id and the
		// bound only (the door, the counter and the gap are the log's)
		publicMessage: `section_id ${sectionId} would raise the record counter of '${sectionTipo}' by more than ${EXPLICIT_ID_MAX_GAP}; a counter can never be lowered again — confirm the raise to proceed`,
		coordinates: { section_tipo: sectionTipo, door: options.door },
	});
}
