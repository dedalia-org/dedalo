/**
 * THE ACCESS CARRIERS — a profile's grants (dd774) and a user's record list (dd478)
 * through an address move (RDA-083). Neither is a locator, so neither may meet the
 * generic walk:
 *
 *  - a GRANT is `{id, tipo, section_tipo, value}`. Rewritten as if it were a locator it
 *    lands beside the grant the profile ALREADY has for that address, and the reader takes
 *    the last one stored (security/permissions.ts readPermissionsTable): a move could raise
 *    or lower what the profile may do on records that never moved. THE RULE: what a profile
 *    already grants at the destination WINS. A section move into a section the profile
 *    already grants carries none of the old section's grants (one more element granted there
 *    would open it on every record of the destination); they stay, inert, at the vacated
 *    address, and the report names the profile. With no grant there, they are carried.
 *  - a RECORD LIST entry is `{id, tipo: <section>, value: [ids]}` — no `section_tipo`, so
 *    the locator walk never saw it and the moved records became UNRESTRICTED for a user
 *    limited to a few of them. It is re-keyed with the ids' offset; into a section the user
 *    already has a list for, the ids JOIN that list (the reader's own rule for two entries).
 *    A user who had no list there now has one: they see the records they were allowed, and
 *    no other record of the destination — restricted, never widened.
 */

import { isJsonObject } from '../../concepts/guards.ts';
import { movableSectionIdOf } from '../../concepts/section_id.ts';
import { FILTER_RECORDS_COMPONENT } from '../../security/filter_records.ts';
import { SECURITY_ACCESS_COMPONENT } from '../../security/permissions.ts';

/** One tipo move as the access stores see it (a component rename moves no record). */
export interface AccessMove {
	kind: 'section' | 'component';
	oldTipo: string;
	newTipo: string;
	/** Added to a moved record's id. */
	offset: number;
}

type Entry = Record<string, unknown>;

/** The entry at its address after the move, or null when the move does not name it. */
function movedGrant(entry: Entry, move: AccessMove): Entry | null {
	const tipo = entry.tipo === move.oldTipo ? move.newTipo : entry.tipo;
	const section =
		move.kind === 'section' && entry.section_tipo === move.oldTipo
			? move.newTipo
			: entry.section_tipo;
	if (tipo === entry.tipo && section === entry.section_tipo) return null;
	return { ...entry, tipo, section_tipo: section };
}

/** Does the profile already grant what `moved` would grant (see THE RULE)? */
function grantTaken(entries: readonly unknown[], entry: Entry, moved: Entry): boolean {
	const wholeSection = moved.section_tipo !== entry.section_tipo;
	return entries.some(
		(other) =>
			isJsonObject(other) &&
			other.section_tipo === moved.section_tipo &&
			(wholeSection || other.tipo === moved.tipo),
	);
}

/** A profile's grants after the move, and how many stayed at the vacated address. */
function moveGrants(
	entries: readonly unknown[],
	move: AccessMove,
): { entries: unknown[]; kept: number } {
	let kept = 0;
	const next = entries.map((entry) => {
		const moved = isJsonObject(entry) ? movedGrant(entry, move) : null;
		if (moved === null) return entry;
		if (!grantTaken(entries, entry as Entry, moved)) return moved;
		kept += 1;
		return entry;
	});
	return { entries: next, kept };
}

/** An entry's ids after the move (an id that is no address is kept as it is). */
function movedIds(value: unknown, offset: number): unknown {
	if (!Array.isArray(value)) return value;
	return value.map((id) => {
		const movable = movableSectionIdOf(id);
		return movable === null || offset === 0 ? id : movable + offset;
	});
}

/** A user's record lists after the move (see the header). */
function moveRecordFilters(entries: readonly unknown[], move: AccessMove): unknown[] {
	if (move.kind !== 'section') return [...entries];
	const out: unknown[] = [];
	for (const entry of entries) {
		if (!isJsonObject(entry) || entry.tipo !== move.oldTipo) out.push(entry);
		else out.push({ ...entry, tipo: move.newTipo, value: movedIds(entry.value, move.offset) });
	}
	return joinLists(out, move.newTipo);
}

/** The entries of one section folded into the first of them. */
function joinLists(entries: readonly unknown[], tipo: string): unknown[] {
	const same = entries.filter(
		(entry): entry is Entry => isJsonObject(entry) && entry.tipo === tipo,
	);
	const first = same[0];
	if (first === undefined || same.length < 2) return [...entries];
	const ids = new Set(same.flatMap((entry) => (Array.isArray(entry.value) ? entry.value : [])));
	const joined = { ...first, value: [...ids] };
	return entries
		.filter((entry) => entry === first || !same.includes(entry as Entry))
		.map((entry) => (entry === first ? joined : entry));
}

/** The two access components, and how a move carries each. */
const ACCESS_STORES: Readonly<
	Record<
		string,
		(entries: readonly unknown[], move: AccessMove) => { entries: unknown[]; kept: number }
	>
> = {
	[SECURITY_ACCESS_COMPONENT]: moveGrants,
	[FILTER_RECORDS_COMPONENT]: (entries, move) => ({
		entries: moveRecordFilters(entries, move),
		kept: 0,
	}),
};

/** Does this value's text hold an access store at all (the cheap question)? */
export function namesAccessStore(text: string, tmTipo: string | undefined): boolean {
	return Object.keys(ACCESS_STORES).some((tipo) => tmTipo === tipo || text.includes(`"${tipo}"`));
}

/**
 * Put the access stores of `after` (a value the generic rewrite already went over) back
 * to what THIS module makes of `before`. `tmTipo`: the component a Time Machine row is
 * about — its payload IS the store. Else a store sits in a column's own object, or in the
 * `misc` of a whole-record snapshot. Answers the value and the grants that stayed.
 */
export function carryAccessStores(
	before: unknown,
	after: unknown,
	move: AccessMove,
	tmTipo?: string,
): { value: unknown; kept: number } {
	const own = tmTipo === undefined ? undefined : ACCESS_STORES[tmTipo];
	if (own !== undefined && Array.isArray(before)) {
		const carried = own(before, move);
		return { value: carried.entries, kept: carried.kept };
	}
	let kept = carryKeyedStores(before, after, move);
	if (isJsonObject(before) && isJsonObject(after))
		kept += carryKeyedStores(before.misc, after.misc, move);
	return { value: after, kept };
}

/** {@link carryAccessStores} for one keyed object, in place on `after`. */
function carryKeyedStores(before: unknown, after: unknown, move: AccessMove): number {
	if (!isJsonObject(before) || !isJsonObject(after)) return 0;
	let kept = 0;
	for (const [tipo, carry] of Object.entries(ACCESS_STORES)) {
		const stored = before[tipo];
		if (!Array.isArray(stored)) continue;
		const carried = carry(stored, move);
		after[tipo] = carried.entries;
		kept += carried.kept;
	}
	return kept;
}
