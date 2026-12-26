/**
 * record_rows — THE law of row pairing, for the steps that fill a `${handle}` template once per row:
 * parser_text::text_format and parser_map::custom (WC-2026-12-24-diffusion-composed-cells, rule 5).
 *
 * The values of several handles used to be paired by position: of three linked authors one without a
 * name, the third one's name moved beside the second one's surname. A row is one linked record now:
 *
 *  1. RECORD. A value stands in the rows of the record it was READ from, and of every record reached
 *     through that one: a publication's title beside each of its authors, never beside the authors
 *     of another publication. A record without a value for a handle leaves its place empty.
 *  2. REPEATING SET. The links of ONE relation component on ONE record, in their stored order,
 *     whatever section each points to. The same record linked twice is two links: two rows.
 *  3. NO KNOWN RELATION. What one record holds side by side — several values of one component, or
 *     the records of two different relations — is paired by position, a single one repeated.
 *  4. Values of the record itself, and atoms that name no link they were read through: rule 3 alone.
 *
 * Two handles of one name are one list: their rows follow one another, none hides the other.
 */

import { recordSlotKey } from './record_slot.ts';
import type { ParserItem, ReadLink } from './types.ts';

type ReadSource = Pick<ParserItem, 'readPath' | 'leafRecord' | 'section_id' | 'section_tipo'>;

/** One row: the value each handle shows in it. A handle without one is absent. */
export type RecordRow<Value> = ReadonlyMap<string, Value>;

/** A record on the way to the values, with what was read from it and the links followed below. */
interface RecordNode<Value> {
	own: Map<string, Value[]>;
	relations: Map<string, Map<string, LinkedNode<Value>>>;
}

interface LinkedNode<Value> {
	position: number;
	node: RecordNode<Value>;
}

/**
 * The links walked to a value. The resolver stamps them (`readPath`); an atom built without the
 * stamp still names its records, and links into one section are then read as one relation.
 */
function readPathOf(item: ReadSource): readonly ReadLink[] {
	if (item.readPath !== undefined) return item.readPath;
	const { leafRecord } = item;
	const path: ReadLink[] = [];
	if (item.section_id != null)
		path.push({ relation: '', position: 0, record: recordSlotKey(item) });
	if (leafRecord !== undefined) {
		const relation = leafRecord.slice(0, Math.max(0, leafRecord.lastIndexOf('_')));
		path.push({ relation, position: 0, record: leafRecord });
	}
	return path;
}

const linkKeyOf = ({ position, record }: ReadLink): string => `${position}\u0000${record}`;

const sameLink = (a: ReadLink, b: ReadLink | undefined): boolean =>
	b !== undefined && a.relation === b.relation && linkKeyOf(a) === linkKeyOf(b);

/**
 * The stamp of a value composed from `sources`: it belongs to the record they ALL were read through.
 * Names of three authors joined into one text are the publication's, not the first author's.
 */
export function sharedReadPath(sources: readonly ReadSource[]): Pick<ParserItem, 'readPath'> {
	if (!sources.some((item) => (item.readPath ?? item.leafRecord) !== undefined)) return {};
	const [first = [], ...others] = sources.map(readPathOf);
	const parting = first.findIndex(
		(link, depth) => !others.every((path) => sameLink(link, path[depth])),
	);
	return { readPath: parting === -1 ? first : first.slice(0, parting) };
}

/**
 * The leaf stamp of values composed anew from `sources`: ONE for all of them (lang_views.ts, rule 4),
 * so a later pattern still knows they were read below the first hop.
 */
export function sharedLeafRecord(sources: readonly ReadSource[]): Pick<ParserItem, 'leafRecord'> {
	const leafRecord = sources.find((item) => item.leafRecord !== undefined)?.leafRecord;
	return leafRecord === undefined ? {} : { leafRecord };
}

const emptyNode = <Value>(): RecordNode<Value> => ({ own: new Map(), relations: new Map() });

/** The node one link leads to, opened the first time. */
function linkedNode<Value>(from: RecordNode<Value>, link: ReadLink): RecordNode<Value> {
	const links = from.relations.get(link.relation) ?? new Map<string, LinkedNode<Value>>();
	from.relations.set(link.relation, links);
	const key = linkKeyOf(link);
	const linked = links.get(key) ?? { position: link.position, node: emptyNode<Value>() };
	links.set(key, linked);
	return linked.node;
}

/**
 * Each run of rows as one list; the runs that share a handle with a new one become one with it (`a`
 * here and below), after they are paired among themselves: a record's own surname and name stay one row.
 */
function withRun<Value>(runs: RecordRow<Value>[][], run: RecordRow<Value>[]): RecordRow<Value>[][] {
	const handles = new Set(run.flatMap((row) => [...row.keys()]));
	const shares = (other: RecordRow<Value>[]): boolean =>
		other.some((row) => [...row.keys()].some((handle) => handles.has(handle)));
	const joined = runs.filter(shares);
	return [...runs.filter((other) => !joined.includes(other)), [...sideBySide(joined), ...run]];
}

/** Rule 3: runs side by side, by position; a run of one row is repeated beside the others. */
function sideBySide<Value>(runs: readonly RecordRow<Value>[][]): RecordRow<Value>[] {
	const length = runs.reduce((longest, run) => Math.max(longest, run.length), 0);
	return Array.from({ length }, (_, index) => {
		const shown = runs.map((run) => (run.length === 1 ? run[0] : run[index]));
		return new Map(shown.flatMap((row) => (row === undefined ? [] : [...row])));
	});
}

function rowsOfNode<Value>({ own, relations }: RecordNode<Value>): RecordRow<Value>[] {
	let runs: RecordRow<Value>[][] = [...own].map(([handle, values]) =>
		values.map((value) => new Map([[handle, value]])),
	);
	for (const links of relations.values()) {
		const inStoredOrder = [...links.values()].sort((a, b) => a.position - b.position);
		runs = withRun(
			runs,
			inStoredOrder.flatMap(({ node }) => rowsOfNode(node)),
		);
	}
	return sideBySide(runs);
}

const readThroughLinks = ({ readPath, leafRecord }: ParserItem): boolean =>
	(readPath?.length ?? 0) > 0 || leafRecord !== undefined;
const hasHandle = ({ id }: ParserItem): boolean => id !== null && id !== undefined;

/**
 * The rows of one language's items, `valuesOf` giving the values an item holds. Always one at least:
 * a template without any value is still filled once.
 */
export function recordRowsOf<Value>(
	items: readonly ParserItem[],
	valuesOf: (item: ParserItem) => readonly Value[],
): RecordRow<Value>[] {
	const root = emptyNode<Value>();
	const pathOf = items.some(readThroughLinks) ? readPathOf : () => [];
	for (const item of items.filter(hasHandle)) {
		const { own } = pathOf(item).reduce<RecordNode<Value>>(linkedNode, root);
		const handle = String(item.id);
		const values = own.get(handle) ?? [];
		own.set(handle, values);
		for (const value of valuesOf(item)) values.push(value);
	}
	const rows = rowsOfNode(root);
	return rows.length > 0 ? rows : [new Map()];
}
