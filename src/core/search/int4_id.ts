/**
 * The int4 law for a locator id the search INLINES or CASTS (RCD-38 sibling).
 *
 * Every matrix `section_id` column (and matrix_relation_index
 * `target_section_id`) is int4 (INT4_MIN..INT4_MAX, concepts/section_id.ts). A
 * client-supplied locator id past that range, cast to `int`, aborts the WHOLE
 * statement with Postgres 22003 — an internal 500. The answer is exact instead,
 * the same rule builder_section_id's int4Comparison applies: no stored id lies
 * outside int4, so such an id MATCHES NO ROW — never a cast, never a refusal of
 * the whole search.
 */

import { INT4_MAX, INT4_MIN } from '../concepts/section_id.ts';

/** True when `value` is an integer an int4 id column can hold (no row holds any other). */
export function fitsInt4Id(value: number): boolean {
	return Number.isInteger(value) && value >= INT4_MIN && value <= INT4_MAX;
}
