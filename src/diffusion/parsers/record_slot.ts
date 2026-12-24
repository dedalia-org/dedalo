/**
 * record_slot — the key merge (column-aware) and text_format
 * (group_by_section_id) use to group items by the linked record they were
 * read from. (parser_misc's template grouping keys the same pair its own way.)
 *
 * A record's identity is the PAIR (section_tipo, section_id), never the id
 * alone: a portal/autocomplete may target several sections (numisdata159 →
 * rsc197 people + rsc106 entities), and rsc197#3 and rsc106#3 are two
 * different records. Keying by section_id alone collapsed them into one slot,
 * publishing "Pérez Juan Museo" for "Pérez Juan | Museo"
 * (WC-2026-11-28-diffusion-record-slot-key).
 *
 * Items with no section_id (non-relation provenance) share the
 * NO_RECORD_SLOT bucket, as before. Gate: diffusion_record_slot_native.
 */

import type { ParserItem } from './types.ts';

export const NO_RECORD_SLOT = '__no_section__';

/** Grouping key for the linked record an item came from. */
export function recordSlotKey(item: Pick<ParserItem, 'section_id' | 'section_tipo'>): string {
	if (item.section_id == null) return NO_RECORD_SLOT;
	// NUL cannot occur in a tipo, so the pair is unambiguous.
	return `${item.section_tipo ?? ''}\u0000${String(item.section_id)}`;
}

/** Is `item` a later stored date of the same component of the same record as `earlier`? */
export function isLaterDateOf(earlier: ParserItem, item: ParserItem): boolean {
	if (item.entryIndex === undefined || earlier.entryIndex === undefined) return false;
	return (
		item.entryIndex > earlier.entryIndex &&
		item.id === earlier.id &&
		item.tipo === earlier.tipo &&
		recordSlotKey(item) === recordSlotKey(earlier)
	);
}
