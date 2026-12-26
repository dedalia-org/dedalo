/**
 * ITEM COUNTERS NEVER DECREASE (record_write.ts §3n) — the ONE floor every
 * whole-record write asks before it lands an older image's `meta`.
 *
 * `meta` holds each component's item-id counter (`{<tipo>: [{count: N}]}`, the
 * allocator's monotonic source — matrix_write.ts allocateComponentItemId). An older
 * image's counter re-mints retired item ids, and a Time Machine frame of the retired
 * item then pairs to the new one. Asked by: the whole-record restore over a live row
 * and the undelete (record_write.ts), and the archive restore over a live row
 * (archive/restore.ts). Pure leaf.
 */

/**
 * `imageMeta` with every counter raised to `floorMeta`'s where that one is higher or
 * the image lacks it, or null when nothing has to be raised (the image stands).
 */
export function flooredItemCounters(
	imageMeta: unknown,
	floorMeta: unknown,
): Record<string, unknown> | null {
	const image = plainObjectOrNull(imageMeta) ?? {};
	const raised = Object.entries(plainObjectOrNull(floorMeta) ?? {}).filter(([key, entry]) =>
		floorCounterWins(entry, image[key]),
	);
	return raised.length === 0 ? null : { ...image, ...Object.fromEntries(raised) };
}

/** A plain object (not null, not an array), or null. */
function plainObjectOrNull(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/** Does a floor's counter entry beat the image's (one the image lacks or holds lower)? */
function floorCounterWins(floorEntry: unknown, imageEntry: unknown): boolean {
	const floorCount = itemCounterOf(floorEntry);
	if (floorCount === null) return false;
	const imageCount = itemCounterOf(imageEntry);
	return imageCount === null || imageCount < floorCount;
}

/** The `count` of one `meta` counter entry (`[{count: N}]`), or null when it is none. */
function itemCounterOf(entry: unknown): number | null {
	if (!Array.isArray(entry)) return null;
	const count = Number((entry[0] as { count?: unknown } | undefined)?.count);
	return Number.isFinite(count) ? count : null;
}
