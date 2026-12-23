/**
 * THE running output tally of one published field (RCZ-179) — for every producer whose output can
 * grow MULTIPLICATIVELY over its input: a template that broadcasts one value into every row
 * (parser_map::custom, parser_text::text_format — RDA-403) and the reference inliner that writes
 * one stored locator at every mark naming it (get_diffusion_v5_references_html — RDA-504).
 *
 * `charge(part, extra)` adds the part's UTF-8 bytes (+ `extra`, its separator) and refuses past
 * `maxBytes` with `diffusion.value_rejected`, BEFORE the part is kept — what the field holds never
 * passes its ceiling by more than one part, itself the size of its inputs. The refusal is a field
 * failure: the record is held back (RCY-091), never published cut.
 */

import { DedaloError } from '../../core/errors/dedalo_error.ts';
import { MEDIUMTEXT_STORAGE_BYTES } from './types.ts';

export type FieldOutputCharge = (part: string, extra?: number) => void;

/** `producer` names the fn in the report; `cause` says in one clause why its output multiplies. */
export function fieldOutputCharge(
	producer: string,
	cause: string,
	maxBytes: number = MEDIUMTEXT_STORAGE_BYTES,
): FieldOutputCharge {
	let used = 0;
	return (part, extra = 0) => {
		used += Buffer.byteLength(part, 'utf8') + extra;
		if (used <= maxBytes) return;
		const message = `${producer}: the published value would pass ${maxBytes} bytes, its target column's storage limit — ${cause}, so the record's data multiplies it; the record is held back until its data or the definition changes`;
		throw new DedaloError('diffusion.value_rejected', {
			message,
			publicMessage: message,
			coordinates: { parser: producer, limit: maxBytes },
		});
	};
}
