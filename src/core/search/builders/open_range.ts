/**
 * THE open-range bound parser — the one C41 rule for every 'a...b' leaf.
 *
 * Owner C41 (T1-35 D1, ruled 2026-11-13 for section_id; extended to
 * component_number by the owner rulings sheet 2026-11-27, T1-35 nbr): an
 * open range is an OPEN HALF-RANGE. An ABSENT side (null) adds no predicate, and a
 * '...' whose two sides are both absent is an EMPTY INPUT (the classifier answers
 * 'none'). Absent = no digit (section_id, whose bound keeps its digits only) or
 * blank (number, which refuses a side of text: owner decision 2026-12-23).
 * WC-2026-11-12-section-id-open-between (+ addenda).
 */

/** The two bounds of an 'a...b' effective q; null = that side is absent. */
export interface OpenRangeBounds {
	low: string | null;
	high: string | null;
}

/**
 * Split on '...' (the first two sides); `isAbsent` says which side is none. The panel's
 * operator box holds a '...' of its own: glued before a whole range it is that range
 * (`...` + `5...9` was read as "up to 5").
 */
export function splitOpenRange(
	effective: string,
	normalizeBound: (side: string) => string,
	isAbsent: (side: string) => boolean = (side) => !/\d/.test(side),
): OpenRangeBounds {
	const range =
		effective.startsWith('...') && effective.includes('...', 3) ? effective.slice(3) : effective;
	const [lowRaw, highRaw] = range.split('...');
	const bound = (side: string | undefined): string | null =>
		side === undefined || isAbsent(side) ? null : normalizeBound(side);
	return { low: bound(lowRaw), high: bound(highRaw) };
}

/** True when neither side carries a bound — the range is an empty input. */
export function isEmptyOpenRange(bounds: OpenRangeBounds): boolean {
	return bounds.low === null && bounds.high === null;
}
