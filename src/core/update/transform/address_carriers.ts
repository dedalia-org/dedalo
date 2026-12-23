/**
 * THE ADDRESS CARRIERS — every place an ADDRESS lives (a section tipo, a component
 * tipo, a record's section_id), as ONE ordered list the three address movers cover:
 * move_tld (tipos.ts), move_locator (locators.ts), move_to_portal (portalize.ts).
 *
 * WHY A LIST (RC deep audit RDA-020/036/069/070/083/084). Each mover used to know its
 * own subset, so each forgot a different carrier: the media files, the Time Machine
 * `tipo` of a whole-record snapshot, the addresses inside text marks, the profile grants
 * and the per-user record lists. Here a mover declares ONE answer per carrier — the
 * step that carries it, the carrier whose walk also carries it, or why it does not move —
 * as a `Record` over the carrier ids: a carrier added below does not compile until every
 * mover has answered it. And a TABLE that stores an address and that no carrier moves, nor
 * the gate names with its reason, turns the gate red (transform_engine.test.ts, "address
 * carriers").
 *
 * STORES THAT ARE NOT MOVED (said to the operator in docs/core/areas/
 * area_maintenance.md): the publication databases and their .publication markers say what WAS
 * published, under the old address — the move owes its unpublish there (unpublish_moved.ts)
 * and a new publication writes the new one; the images
 * embedded in a rich text (image/<web folder>) are keyed to the record whose text embeds
 * them, and the rich_text_images reconcile re-keys them.
 *
 * Two scopes, run in list order by {@link carryAddresses}:
 *  - MOVE carriers: once per move (a move_tld entry, a move_locator section, a
 *    portalized record);
 *  - FILE carriers: once per definition file, after its last move — the media files take
 *    ONE rename from their first name to their last, never one per entry.
 */

/** Carried once per move, in this order. */
export const MOVE_CARRIERS = [
	/** dd1604 rows: FIRST — before the move enqueues obligations already at the right address. */
	'pending_tasks',
	/** `section_tipo` / `section_id` of every record table. */
	'record_rows',
	/** `section_tipo` / `section_id` / `tipo` of matrix_time_machine. */
	'time_machine_rows',
	/** dedalo_ts_record_generation — the epoch fence of the same address. */
	'record_generation',
	/** matrix_counter / matrix_counter_dd — the ids' high-water marks. */
	'counters',
	/** Component keys and locators in every jsonb column (the Activity log's payload included). */
	'record_values',
	/** The addresses inside text marks: `data:{'section_tipo':…}:data`. */
	'text_marks',
	/** dd774 — the grants of a profile, by section and element. */
	'profile_grants',
	/** dd478 — the records a user may see, by section. */
	'record_filters',
	/** matrix_time_machine.data — every carrier above, as it was. */
	'time_machine_values',
] as const;

/** Carried once per definition file, after its last move. */
export const FILE_CARRIERS = [
	/** The files on disk, live and in `deleted/`, named and foldered by their record's address. */
	'media_files',
	/** The file names a record (or its history) stores: files_info, the svg envelope's raster. */
	'media_values',
] as const;

export type MoveCarrier = (typeof MOVE_CARRIERS)[number];
export type FileCarrier = (typeof FILE_CARRIERS)[number];

/** One mover's answer for one carrier. */
export type CarrierStep<Context> =
	| ((context: Context) => Promise<void>)
	/** The step of that carrier carries this one too (one walk, one record write). */
	| { with: MoveCarrier | FileCarrier }
	/** It does not move here, and why. */
	| { not_moved: string };

/** A mover's complete answer over a carrier list. */
export type CarrierPlan<Id extends string, Context> = Readonly<Record<Id, CarrierStep<Context>>>;

/** Run a mover's steps in the list's order. */
export async function carryAddresses<Id extends MoveCarrier | FileCarrier, Context>(
	carriers: readonly Id[],
	plan: CarrierPlan<Id, Context>,
	context: Context,
): Promise<void> {
	for (const carrier of carriers) {
		const step = plan[carrier];
		if (typeof step === 'function') await step(context);
	}
}
