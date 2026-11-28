/**
 * The export tabulator's column DISPLAY ORDER (grid.ts registerColumn,
 * RCD-51): a sorted list with logarithmic insert that also answers the new
 * item's PREDECESSOR (the col line's `after` hint).
 *
 * Contract — a drop-in for the PHP export_tabulator scan it replaces: an item
 * goes before the FIRST item it compares strictly less than (equals keep
 * arrival order), and the predecessor is the item right before that position.
 * The old scan was linear per new column + an array splice: a 'columns'
 * breakdown over a relation_index (limit:false, ~1e5 columns) cost O(n²)
 * comparator calls. Here: binary search over chunks by their last item, then
 * inside the chunk; a chunk that outgrows CHUNK_MAX splits in two, so a
 * splice moves at most CHUNK_MAX items. Gate: test/unit/export_column_order.test.ts.
 *
 * Per-run state only (created by createTabulator per request) — no module state.
 */

/** Split threshold: a splice inside a chunk moves at most this many items. */
const CHUNK_MAX = 256;

export interface OrderedInsertList<T> {
	/** Insert in order; answers the item now right before it (null = first). */
	insert(item: T): T | null;
	/** The whole order, as a fresh array. */
	values(): T[];
	readonly size: number;
}

type Compare<T> = (a: T, b: T) => number;

/** First index in `items` whose element `item` sorts strictly before. */
function upperBound<T>(items: readonly T[], item: T, compare: Compare<T>): number {
	let low = 0;
	let high = items.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (compare(item, items[mid] as T) < 0) high = mid;
		else low = mid + 1;
	}
	return low;
}

/** The chunk the item lands in: the first whose LAST item sorts after it,
 * else the last chunk (append). */
function chunkFor<T>(chunks: readonly T[][], item: T, compare: Compare<T>): number {
	let low = 0;
	let high = chunks.length - 1;
	while (low < high) {
		const mid = (low + high) >>> 1;
		const chunk = chunks[mid] as T[];
		if (compare(item, chunk[chunk.length - 1] as T) < 0) high = mid;
		else low = mid + 1;
	}
	return low;
}

/** The item right before position `position` of chunk `chunkIndex`. */
function predecessorAt<T>(chunks: readonly T[][], chunkIndex: number, position: number): T | null {
	if (position > 0) return (chunks[chunkIndex] as T[])[position - 1] as T;
	if (chunkIndex === 0) return null;
	const previous = chunks[chunkIndex - 1] as T[];
	return previous[previous.length - 1] as T;
}

export function createOrderedInsertList<T>(compare: Compare<T>): OrderedInsertList<T> {
	const chunks: T[][] = [];
	let size = 0;
	const insert = (item: T): T | null => {
		size++;
		if (chunks.length === 0) {
			chunks.push([item]);
			return null;
		}
		const chunkIndex = chunkFor(chunks, item, compare);
		const chunk = chunks[chunkIndex] as T[];
		const position = upperBound(chunk, item, compare);
		const predecessor = predecessorAt(chunks, chunkIndex, position);
		chunk.splice(position, 0, item);
		if (chunk.length > CHUNK_MAX) chunks.splice(chunkIndex + 1, 0, chunk.splice(CHUNK_MAX / 2));
		return predecessor;
	};
	return {
		insert,
		values: () => chunks.flat(),
		get size() {
			return size;
		},
	};
}
