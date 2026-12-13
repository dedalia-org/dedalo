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
}

/** A fresh tally for `record` under the run's bound. */
export function openRecordTally(record: number | string, limit?: number): RecordTally {
	return limit === undefined ? { chars: 0, record } : { chars: 0, record, limit };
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
