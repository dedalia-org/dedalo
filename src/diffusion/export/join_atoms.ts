/**
 * THE VALUE FOLD of the export (T0-9, owner decision D1): the flat cell string
 * of a value-format column — and of a WC-008 compact portal cell — is a FOLD
 * over the SAME grid atoms the grid_value format emits, never a second walker.
 * Byte port of PHP export_value::join / join_atoms
 * (core/dd_grid/class.export_value.php :193-364):
 *
 *   - RECORD dimension: atoms bucketed by the segment item_index at the current
 *     depth (null → the single virtual record -1), buckets in item_index order;
 *   - FIELD dimension: inside a record, atoms bucketed by the segment identity
 *     key ({section}_{component}[#sub_id]) in insertion order (= map order);
 *   - separators come from the PARENT segment (the relation around the level;
 *     defaults ' | ' records, ', ' fields at depth 0). The FIRST indexed level
 *     joins its records with records_separator, every DEEPER indexed level with
 *     the parent's fields_separator (the legacy sub-column rule);
 *   - a leaf joins its values with the LEAF segment's fields_separator;
 *   - PHP empty() is applied bug-for-bug: '' AND '0' are skipped at the leaf and
 *     as a field string (owner decision D3: as PHP);
 *   - a record KEEPS its slot when its fields join to '' (D3, PHP :356-358), so a
 *     value cell may read 'x |  | y'.
 *
 * The WC-049 parents MIRROR (value format, `joinExportAtomsMirrored`) is the
 * same fold run once: the term text is byte-identical to `joinExportAtoms` of
 * the term atoms (one code path), and at the mirror depth — the fan-out level of
 * the declared leaf relation — every record contributes its ancestor chain once
 * per piece its term text splits into on that level's record glue.
 *
 * Pure functions over atoms: no I/O, no state.
 */

import type { ExportSegment, GridAtom } from './atoms.ts';
import { chargeRecordOutput, openRecordTally, type RecordTally } from './record_bound.ts';

/** PHP export_value join_atoms defaults (depth 0, or a parent without separators). */
const DEFAULT_RECORDS_SEPARATOR = ' | ';
export const DEFAULT_FIELDS_SEPARATOR = ', ';

/** PHP empty() on an export atom value / joined string: '' and '0'. */
function phpEmpty(value: string): boolean {
	return value === '' || value === '0';
}

/** PHP export_path_segment::get_identity_key (sub_id joined with '#'). */
function identityKey(segment: ExportSegment): string {
	const base = `${segment.section_tipo}_${segment.component_tipo}`;
	return segment.sub_id !== undefined ? `${base}#${segment.sub_id}` : base;
}

/** The record bucket of an atom at `depth` (-1 = unindexed / absent segment). */
function recordKey(atom: GridAtom, depth: number): number {
	const segment = atom.segments[depth];
	return segment !== undefined && segment.item_index !== null ? segment.item_index : -1;
}

/** The field bucket of an atom at `depth` ('' = absent segment). */
function fieldKey(atom: GridAtom, depth: number): string {
	const segment = atom.segments[depth];
	return segment !== undefined ? identityKey(segment) : '';
}

function groupBy<K>(atoms: readonly GridAtom[], key: (atom: GridAtom) => K): Map<K, GridAtom[]> {
	const groups = new Map<K, GridAtom[]>();
	for (const atom of atoms) {
		const k = key(atom);
		const group = groups.get(k);
		if (group === undefined) groups.set(k, [atom]);
		else group.push(atom);
	}
	return groups;
}

/**
 * The running size of ONE cell's parents mirror (RCX-075): every piece set and
 * every separator the fold joins INTO THE RETURNED MIRROR is added BEFORE it is
 * built, and the bound is checked on the cell's total — never per inner record,
 * whose sum could be N × the limit. EXACT, not an upper bound: a fold that
 * builds no mirror (the plain join, every level below the mirror depth, whose
 * mirrors the mirror level discards) runs with no tally at all, so the total is
 * the returned mirror's length. `record` names the export record in a refusal;
 * `limit` is the run's bound (DEDALO_EXPORT_RECORD_MAX_CHARS when absent).
 * Inside an export run the tally IS the record's running tally (RCY-014,
 * record_bound.ts), so the mirror shares the bound with everything else the
 * record builds.
 */
export type MirrorTally = RecordTally;

/** Add `chars` the cell's mirror is about to grow by; refuse past the bound. */
function tallyMirror(tally: MirrorTally, chars: number): void {
	chargeRecordOutput(tally, chars, 'parents mirror');
}

/** `parts` joined on `glue` — its separators tallied (when a mirror is built) before the join. */
function joinTallied(parts: readonly string[], glue: string, tally: MirrorTally | null): string {
	if (tally !== null && parts.length > 1) tallyMirror(tally, (parts.length - 1) * glue.length);
	return parts.join(glue);
}

/** One fold level: the term text, its parents mirror, whether a chain showed. */
interface Folded {
	text: string;
	mirror: string;
	hasChain: boolean;
}

/**
 * join_atoms at `depth`. `chains` = the parents atoms riding along (same
 * prefix segments as the term atoms they mirror, a `sub_id:'parents'` segment
 * at `mirrorDepth`); with `mirrorDepth` -1 the fold is the plain join.
 */
function fold(
	atoms: readonly GridAtom[],
	chains: readonly GridAtom[],
	depth: number,
	parent: ExportSegment | null,
	recordsLevelDone: boolean,
	mirrorDepth: number,
	/** null: no mirror is built at or below this level (see MirrorTally). */
	tally: MirrorTally | null,
): Folded {
	const recordsSeparator = parent?.records_separator ?? DEFAULT_RECORDS_SEPARATOR;
	const fieldsSeparator = parent?.fields_separator ?? DEFAULT_FIELDS_SEPARATOR;

	// Record dimension (term atoms only decide it — the mirror never adds a slot).
	const recordGroups = groupBy(atoms, (atom) => recordKey(atom, depth));
	const hasIndex = [...recordGroups.keys()].some((key) => key !== -1);
	const groupSeparator = hasIndex && recordsLevelDone ? fieldsSeparator : recordsSeparator;
	const nextRecordsLevelDone = recordsLevelDone || hasIndex;
	const chainGroups =
		chains.length === 0 ? null : groupBy(chains, (atom) => recordKey(atom, depth));

	const records: string[] = [];
	const mirrors: string[] = [];
	let hasChain = false;
	for (const key of [...recordGroups.keys()].sort((a, b) => a - b)) {
		const recordAtoms = recordGroups.get(key) as GridAtom[];
		const recordChains = chainGroups?.get(key) ?? [];
		const fields: string[] = [];
		const fieldMirrors: string[] = [];
		const atMirror = depth === mirrorDepth;
		const fieldChains =
			atMirror || recordChains.length === 0
				? null
				: groupBy(recordChains, (atom) => fieldKey(atom, depth));

		for (const [field, fieldAtoms] of groupBy(recordAtoms, (atom) => fieldKey(atom, depth))) {
			const leafValues: string[] = [];
			const deeper: GridAtom[] = [];
			let leafSegment: ExportSegment | null = null;
			for (const atom of fieldAtoms) {
				if (atom.segments.length === depth + 1) {
					leafSegment = atom.segments[depth] as ExportSegment;
					leafValues.push(atom.value);
				} else {
					deeper.push(atom);
				}
			}
			if (leafValues.length > 0) {
				const leafSeparator = leafSegment?.fields_separator ?? DEFAULT_FIELDS_SEPARATOR;
				const leaf = leafValues.filter((value) => !phpEmpty(value)).join(leafSeparator);
				if (!phpEmpty(leaf)) {
					fields.push(leaf);
					fieldMirrors.push('');
				}
			}
			if (deeper.length > 0) {
				const below = fold(
					deeper,
					atMirror ? [] : (fieldChains?.get(field) ?? []),
					depth + 1,
					(deeper[0] as GridAtom).segments[depth] as ExportSegment,
					nextRecordsLevelDone,
					atMirror ? -1 : mirrorDepth,
					// below the mirror level the mirrors are discarded: not tallied
					atMirror ? null : tally,
				);
				if (!phpEmpty(below.text)) {
					fields.push(below.text);
					fieldMirrors.push(below.mirror);
					hasChain ||= below.hasChain;
				}
			}
		}

		// D3: the record keeps its slot even when its fields join to ''.
		const text = fields.join(fieldsSeparator);
		records.push(text);
		if (atMirror) {
			// One chain per piece a consumer splits out of this record's text.
			const chain =
				recordChains.find(
					(atom) =>
						atom.segments.length === depth + 1 && atom.segments[depth]?.sub_id !== undefined,
				)?.value ?? '';
			if (chain !== '') hasChain = true;
			mirrors.push(tally === null ? '' : mirrorPieces(text, groupSeparator, chain, tally));
		} else {
			mirrors.push(joinTallied(fieldMirrors, fieldsSeparator, tally));
		}
	}
	return {
		text: records.join(groupSeparator),
		mirror: joinTallied(mirrors, groupSeparator, tally),
		hasChain,
	};
}

/**
 * PHP export_value::join — the flat string of an atom subset ('' for none).
 */
export function joinExportAtoms(atoms: readonly GridAtom[]): string {
	if (atoms.length === 0) return '';
	// no mirror is built (mirrorDepth -1): nothing to tally
	return fold(atoms, [], 0, null, false, -1, null).text;
}

/** The column types a reader takes apart item by item (cells.ts, flat_table.js, preview.ts). */
const ITEM_CELL_TYPES: ReadonlySet<string> = new Set(['img', 'av', 'iri']);

/**
 * The text of one cell of a column of `cellType`. A media or link cell is taken apart
 * again on ' | ' by every reader, so its items join with that one glue at every level,
 * whatever the depth of the path or the separators declared on it (RDA-697); any other
 * cell is {@link joinExportAtoms}.
 */
export function joinColumnAtoms(atoms: readonly GridAtom[], cellType: string): string {
	return joinExportAtoms(ITEM_CELL_TYPES.has(cellType) ? atoms.map(itemGlued) : atoms);
}

/** `atom` with the records glue at every level of its path. */
function itemGlued(atom: GridAtom): GridAtom {
	return {
		...atom,
		segments: atom.segments.map((segment) => ({
			...segment,
			fields_separator: DEFAULT_RECORDS_SEPARATOR,
			records_separator: DEFAULT_RECORDS_SEPARATOR,
		})),
	};
}

/**
 * An upper bound on `joinExportAtoms(atoms).length`, read from the atoms
 * without joining (RCX-074: the grid sizes a record's rows before building
 * them). Every separator the fold emits sits at one level of one atom's
 * segment path, at most one per (atom, level) — a join of k parts adds k-1 —
 * and is one of that path's records/fields separators or a default. So each
 * atom costs its value plus, per level, the longest separator its path can
 * use. Never an undercount, whatever separator the ontology declares.
 */
export function joinedCharsBound(atoms: readonly GridAtom[]): number {
	let chars = 0;
	for (const atom of atoms) chars += atomCharsBound(atom);
	return chars;
}

/** One atom's share of {@link joinedCharsBound}: its value plus a separator per level. */
export function atomCharsBound(atom: GridAtom): number {
	return atom.value.length + (atom.segments.length + 1) * longestSeparator(atom);
}

/** The longest separator any level of `atom`'s path may join with. */
function longestSeparator(atom: GridAtom): number {
	let longest = Math.max(DEFAULT_RECORDS_SEPARATOR.length, DEFAULT_FIELDS_SEPARATOR.length);
	for (const segment of atom.segments) {
		longest = Math.max(
			longest,
			segment.records_separator?.length ?? 0,
			segment.fields_separator?.length ?? 0,
		);
	}
	return longest;
}

/**
 * {@link joinExportAtoms} of `termAtoms` plus its WC-049 parents mirror: the
 * `chainAtoms` (sub_id 'parents') sit at `mirrorDepth` — the segment index of
 * the declared leaf relation's fan-out level. The mirror has the term's exact
 * join structure; `hasChain` is false when no record carried a chain.
 */
export function joinExportAtomsMirrored(
	termAtoms: readonly GridAtom[],
	chainAtoms: readonly GridAtom[],
	mirrorDepth: number,
	record: number | string,
	/** The run's record bound (grid run option); DEDALO_EXPORT_RECORD_MAX_CHARS when absent. */
	limit?: number,
	/** The export record's running tally (record_bound.ts) — the mirror charges the
	 * RECORD's bound; absent (a caller outside an export run), a tally of its own. */
	recordTally?: RecordTally,
): { text: string; mirror: string; hasChain: boolean } {
	if (termAtoms.length === 0) return { text: '', mirror: '', hasChain: false };
	// ONE tally for the whole cell, across fold's records loop and its recursion
	const tally: MirrorTally = recordTally ?? openRecordTally(record, limit);
	return fold(termAtoms, chainAtoms, 0, null, false, mirrorDepth, tally);
}

/**
 * The WC-049 mirror of one record's text: one `chain` per piece a consumer
 * splits out of `text` on `glue`. An EMPTY glue splits nothing — a consumer
 * cannot split on '' — so the record is ONE piece (RCX-005: `''.split` would
 * have made one chain copy per CHARACTER, term length × chain length per
 * target from ordinary data).
 */
export function mirrorPieces(
	text: string,
	glue: string,
	chain: string,
	tally: MirrorTally,
): string {
	if (glue === '') {
		tallyMirror(tally, chain.length);
		return chain;
	}
	// RCX-075: the mirror is pieces × chain — its size is known before it is
	// built, and it is added to the CELL's tally (the bound is the cell's)
	const pieces = countPieces(text, glue);
	tallyMirror(tally, pieces * chain.length + (pieces - 1) * glue.length);
	return text
		.split(glue)
		.map(() => chain)
		.join(glue);
}

/** How many pieces `text.split(glue)` yields (glue non-empty), without splitting. */
function countPieces(text: string, glue: string): number {
	let pieces = 1;
	for (let at = text.indexOf(glue); at !== -1; at = text.indexOf(glue, at + glue.length)) {
		pieces += 1;
	}
	return pieces;
}
