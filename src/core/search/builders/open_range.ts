/**
 * THE open-range bound parser — the one C41 rule for every 'a...b' leaf.
 *
 * Owner C41 (T1-35 D1, ruled 2026-11-13 for section_id; extended to
 * component_number by the owner rulings sheet 2026-11-27, T1-35 nbr): an
 * open range is an OPEN HALF-RANGE. A side with NO DIGIT is ABSENT (null) —
 * the builder adds no predicate for it — and a '...' whose two sides are both
 * absent is an EMPTY INPUT (the classifier answers 'none'). A side that has a
 * digit goes through the builder's own normalizer (digits-only for
 * section_id, the SEARCH-02 numeric coercion for number).
 * WC-2026-11-12-section-id-open-between (+ addenda).
 */

/** The two bounds of an 'a...b' effective q; null = that side is absent. */
export interface OpenRangeBounds {
	low: string | null;
	high: string | null;
}

/**
 * Split on '...' (the first two sides); a side without a digit is absent. The panel's
 * operator box holds a '...' of its own: glued before a whole range it is that range
 * (`...` + `5...9` was read as "up to 5").
 */
export function splitOpenRange(
	effective: string,
	normalizeBound: (side: string) => string,
): OpenRangeBounds {
	const range =
		effective.startsWith('...') && effective.includes('...', 3) ? effective.slice(3) : effective;
	const [lowRaw, highRaw] = range.split('...');
	const bound = (side: string | undefined): string | null =>
		side !== undefined && /\d/.test(side) ? normalizeBound(side) : null;
	return { low: bound(lowRaw), high: bound(highRaw) };
}

/** True when neither side carries a bound — the range is an empty input. */
export function isEmptyOpenRange(bounds: OpenRangeBounds): boolean {
	return bounds.low === null && bounds.high === null;
}
