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
 * from the inputs, BEFORE it is built: `export.format_limit` (format
 * `export_record`, the limit) — refused, never truncated (a cut cell would
 * pass for the record's real value). The limit is the operator's
 * (DEDALO_EXPORT_RECORD_MAX_CHARS, 32 Mi characters by default).
 *
 * Gate: test/unit/export_record_bound_native.test.ts.
 */

import { config } from '../../config/config.ts';
import { DedaloError } from '../../core/errors/index.ts';

/** The output a record would build: what it is, its size, and the record it belongs to. */
export interface RecordOutput {
	readonly what: 'record rows' | 'parents mirror';
	readonly chars: number;
	readonly record?: number | string;
}

/** Refuse an output past the record bound — before it is built. */
export function assertRecordOutputBound(
	output: RecordOutput,
	limit: number = config.ops.exportRecordMaxChars,
): void {
	if (output.chars <= limit) return;
	throw new DedaloError('export.format_limit', {
		message: `export: the ${output.what} of record ${String(output.record ?? '?')} would hold ${output.chars} characters, past DEDALO_EXPORT_RECORD_MAX_CHARS=${limit} — refused, nothing of it built`,
		details: { format: 'export_record', limit },
		coordinates: {
			value: output.chars,
			...(output.record === undefined ? {} : { record: output.record }),
		},
	});
}
