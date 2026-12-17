/**
 * THE RECORD OUTPUT BOUND (RCX-074 / RCX-075, RC deep audit 2026-11-29).
 *
 * An export builds one record's output in memory before it is written or
 * counted against any quota: grid_value with fill_the_gaps places every
 * record-level atom on EVERY row of the record (rows × record-level text), and
 * the value format's WC-049 parents mirror repeats the ancestor chain once per
 * piece of the term (pieces × chain). Both are products of stored data, so two
 * long values of one record multiplied into gigabytes before a byte reached
 * the spool. The bound is checked on the SIZE the output will have, computed
 * from the inputs, BEFORE it is built: `export.record_too_large` {limit,
 * section_id} — refused, never truncated (a cut cell would pass for the
 * record's real value). The mirror's bound is the whole CELL's (join_atoms.ts
 * MirrorTally), never one inner record's. The limit is the operator's
 * (DEDALO_EXPORT_RECORD_MAX_CHARS, 32 Mi characters by default).
 *
 * Gate: test/unit/export_record_bound_native.test.ts.
 *
 * ONE RUNNING TALLY PER RECORD (RCY-014 / RCY-047, delta re-audit 2026-12-13).
 * The two checks above sized two products; everything else a record builds —
 * the walk's path nodes (N^depth over shared target sets), its atoms, its raw
 * cells, a duplicated ddo's second copy — went uncounted. Now the export opens
 * a {@link RecordTally} per record and EVERY producer charges it before it
 * builds: the resolver walk per path node, the atom walk per atom, the raw
 * format per cell, the grid placement per extra row copy, the parents mirror
 * per piece. The record's whole output, whatever the format or the shape of
 * the data, is refused at DEDALO_EXPORT_RECORD_MAX_CHARS. A node or an atom is
 * charged its text plus a fixed overhead ({@link PATH_NODE_CHARS}) — the
 * segment it carries — so an output of empty values is bounded too.
 * RCZ-027/042/129 (Phase C re-audit): the RELATION FAN-OUT (fanOutRelation,
 * every depth), the declared hop's path weight (a node carrying P steps is
 * charged P × {@link PATH_NODE_CHARS}) and every captured media address charge
 * it too, through ONE door ({@link chargeWalkNode}); the walk yields and asks
 * the cursor's liveness inside the record.
 * Gate: test/unit/export_record_tally_native.test.ts.
 */

import { config } from '../../config/config.ts';
import { DedaloError } from '../../core/errors/index.ts';

/** Which part of a record's output a charge is for (the refusal names it). */
export type RecordOutputPart = 'record rows' | 'parents mirror' | 'record output';

/** The output a record would build: what it is, its size, and the record it belongs to. */
export interface RecordOutput {
	readonly what: RecordOutputPart;
	readonly chars: number;
	/** Always named: the refusal's label reads `${section_id}`. */
	readonly record: number | string;
}

/** Refuse an output past the record bound — before it is built. */
export function assertRecordOutputBound(
	output: RecordOutput,
	limit: number = config.ops.exportRecordMaxChars,
): void {
	if (output.chars <= limit) return;
	throw new DedaloError('export.record_too_large', {
		message: `export: the ${output.what} of record ${String(output.record)} would hold ${output.chars} characters, past DEDALO_EXPORT_RECORD_MAX_CHARS=${limit} — refused, nothing of it built`,
		details: { limit, section_id: output.record },
		coordinates: { value: output.chars, record: output.record },
	});
}

/**
 * The overhead charged per walk node and per atom: the segment each carries
 * into the output (a protocol segment object is several dozen characters), so
 * a fan-out of EMPTY values still counts toward the bound.
 */
export const PATH_NODE_CHARS = 64;

/** One record's running output tally: every producer of the record charges it. */
export interface RecordTally {
	chars: number;
	readonly record: number | string;
	/** The run's bound; DEDALO_EXPORT_RECORD_MAX_CHARS when absent. */
	readonly limit?: number;
	/** Walk nodes charged so far ({@link chargeWalkNode}) — the yield cadence. */
	nodes?: number;
	/**
	 * Asked every {@link WALK_CHECKPOINT_EVERY} walk nodes, INSIDE the record
	 * (RCZ-027): a cut cursor (its lifetime or idle window) stops the walk there,
	 * not at the next record boundary. Throws to stop.
	 */
	readonly checkpoint?: () => void;
}

/** A fresh tally for `record` under the run's bound. */
export function openRecordTally(
	record: number | string,
	limit?: number,
	checkpoint?: () => void,
): RecordTally {
	return {
		chars: 0,
		record,
		...(limit === undefined ? {} : { limit }),
		...(checkpoint === undefined ? {} : { checkpoint }),
	};
}

/**
 * How many walk nodes run between two event-loop yields + checkpoints. A walk
 * over cached records awaits only resolved promises (microtasks), so without a
 * macrotask yield a half-million-node record starves every other request for
 * its whole duration (RCZ-042 measured 13.7 s, a 100 ms timer fired 0 times).
 */
export const WALK_CHECKPOINT_EVERY = 1024;

/**
 * THE WALK NODE CHARGE (RCZ-027 / RCZ-042 / RCZ-129 — RCY-047 class: "charge
 * every producer, by weight"). Every node a record's export walk visits — a
 * declared hop, a fan-out (locator × child) visit at any depth (frames,
 * compact and references sub-walks included), a captured media address — is
 * charged `weight` BEFORE the work it stands for, so a walk whose leaves are
 * empty is bounded by its node count, and a node that carries a P-step path is
 * charged P steps. Every {@link WALK_CHECKPOINT_EVERY} nodes the walk yields
 * one macrotask and asks the tally's checkpoint.
 */
export async function chargeWalkNode(
	tally: RecordTally | undefined | null,
	weight: number = PATH_NODE_CHARS,
): Promise<void> {
	if (tally === undefined || tally === null) return;
	chargeRecordOutput(tally, weight, 'record output');
	tally.nodes = (tally.nodes ?? 0) + 1;
	if (tally.nodes % WALK_CHECKPOINT_EVERY !== 0) return;
	await new Promise<void>((resolve) => setImmediate(resolve));
	tally.checkpoint?.();
}

/**
 * Charge `chars` the record is about to build; refuse past the bound. A walk
 * with no tally (a caller outside the export run) charges nothing.
 */
export function chargeRecordOutput(
	tally: RecordTally | undefined | null,
	chars: number,
	what: RecordOutputPart,
): void {
	if (tally === undefined || tally === null) return;
	tally.chars += chars;
	assertRecordOutputBound({ what, chars: tally.chars, record: tally.record }, tally.limit);
}
