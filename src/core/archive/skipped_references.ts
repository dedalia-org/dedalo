/**
 * REFERENCES INTO A SKIPPED SECTION (owner ruling 2026-12-13 "never restore
 * them", review fold).
 *
 * An archive restore skips every section stored in `matrix_tools` (restore.ts
 * SKIPPED_TABLES): the tools registry (dd1324) and the tool configuration
 * (dd996) of the installation that made the archive. A RESTORED record may still
 * point into them — a profile's tool grants (dd234 `dd1067`) are locators into
 * dd1324 — and those locators carry the ARCHIVE installation's record ids. Each
 * installation numbers its registry from its own counter, so bound verbatim such
 * a locator resolves to whatever tool THIS installation holds at that id: a
 * profile granted different tools, silently.
 *
 * The class rule: a locator into a skipped section is never written by id. It is
 * RE-POINTED by the record's identity when the section declares one
 * ({@link SKIPPED_SECTION_IDENTITY}: a registry record IS its tool name, dd1326,
 * on every installation), else DROPPED; both counted on the restore's outcome.
 * A tool the destination does not have installed is dropped, never guessed.
 *
 * NEVER SILENTLY (owner ruling 2026-12-14 "keep: map by name, drop + report"):
 * every dropped TARGET is listed on the restore's outcome — once per target,
 * with its archived identity name (the tool's name) and how many locators named
 * it — and logged by restore.ts. The list is bounded by WEIGHT, not trust: at
 * most {@link DROPPED_TARGETS_LISTED} distinct targets; a locator to a target
 * past that bound still counts in `dropped` and in `dropped_unlisted`, so the
 * report always says that more was dropped than it names.
 *
 * Pure: the archived and destination names are read by restore.ts.
 */

import {
	isConvertibleSectionIdString,
	isSectionId,
	type SectionId,
} from '../concepts/section_id.ts';
import type { ArchiveRecordLine } from './manifest.ts';

/** Skipped section → the `string` component naming a record's identity there. */
export const SKIPPED_SECTION_IDENTITY: Readonly<Record<string, string>> = Object.freeze({
	dd1324: 'dd1326',
});

/** The most distinct dropped targets one restore lists by name (the rest are counted). */
export const DROPPED_TARGETS_LISTED = 1000;

/** What the rewrite needs: the skipped sections, and the id map of those with an identity. */
export interface SkippedReferences {
	sections: ReadonlySet<string>;
	/** Section → archived record id → this installation's record id (absent = drop). */
	remap: ReadonlyMap<string, ReadonlyMap<number, number>>;
	/** Section → archived record id → its archived identity name (the report names a drop by it). */
	archivedNames: ReadonlyMap<string, ReadonlyMap<number, string>>;
}

/** One target a restore dropped every locator to, named for the report. */
export interface DroppedReferenceTarget {
	section_tipo: string;
	/**
	 * The ARCHIVE installation's record id (never an id of this installation);
	 * null when the archived locator names no record address (the drop is still
	 * listed, keyed by its raw value).
	 */
	section_id: SectionId | null;
	/** Its archived identity name (a tool's name) — null when the section has none or the archive omits it. */
	name: string | null;
	/** How many restored locators named it. */
	locators: number;
	/** The first restored record that held one, `<section tipo>/<id>`. */
	first_holder: string;
}

/** The restore's account of what it did with such locators. */
export interface SkippedReferenceTally {
	remapped: number;
	dropped: number;
	/** Every dropped target, once, in first-seen order — at most {@link DROPPED_TARGETS_LISTED}. */
	dropped_targets: DroppedReferenceTarget[];
	/** Dropped locators whose target is past the listed bound (counted in `dropped`, not named). */
	dropped_unlisted: number;
}

/** A tally with nothing counted yet. */
export function emptySkippedReferenceTally(): SkippedReferenceTally {
	return { remapped: 0, dropped: 0, dropped_targets: [], dropped_unlisted: 0 };
}

/**
 * One run's tally plus its lookup of the targets already listed (a drop is
 * counted in O(1), whatever the number of locators an archive carries).
 */
export interface SkippedReferenceLedger {
	tally: SkippedReferenceTally;
	listed: Map<string, DroppedReferenceTarget>;
}

/**
 * The ledger writing into `tally` (the restore outcome's own object). A tally
 * carried over from a stopped run (RCZ-260) already lists targets: they are
 * indexed, so a later drop of one counts on its entry, never as a second one.
 */
export function skippedReferenceLedger(tally: SkippedReferenceTally): SkippedReferenceLedger {
	const listed = new Map<string, DroppedReferenceTarget>();
	for (const target of tally.dropped_targets) {
		listed.set(droppedTargetKey(target.section_tipo, target.section_id), target);
	}
	return { tally, listed };
}

/**
 * A tally as the resume marker CARRIES it (RCZ-260): the drops of the rows a
 * stopped run committed are reported by the run that resumes it. Each target is a
 * TUPLE `[section_tipo, archived id | null, name | null, locators, first_holder]`
 * — never a `{section_tipo, section_id}` node, which the pending-task store's
 * address law reads as a record of THIS installation (an address move would
 * rewrite it), while the id is the archive installation's.
 */
export interface CarriedTally {
	remapped: number;
	dropped: number;
	dropped_unlisted: number;
	targets: [string, SectionId | null, string | null, number, string][];
}

/** The tally in its carried form (see {@link CarriedTally}). */
export function carryTally(tally: SkippedReferenceTally): CarriedTally {
	return {
		remapped: tally.remapped,
		dropped: tally.dropped,
		dropped_unlisted: tally.dropped_unlisted,
		targets: tally.dropped_targets.map((target) => [
			target.section_tipo,
			target.section_id,
			target.name,
			target.locators,
			target.first_holder,
		]),
	};
}

/** A carried tally read back (a marker's payload is stored data): anything malformed reads as empty. */
export function tallyFromCarried(carried: unknown): SkippedReferenceTally {
	const tally = emptySkippedReferenceTally();
	const value = carried as Partial<CarriedTally> | null | undefined;
	if (value === null || typeof value !== 'object' || !Array.isArray(value.targets)) return tally;
	tally.remapped = countOf(value.remapped);
	tally.dropped = countOf(value.dropped);
	tally.dropped_unlisted = countOf(value.dropped_unlisted);
	for (const entry of value.targets) {
		const target = carriedTarget(entry);
		if (target !== null) tally.dropped_targets.push(target);
	}
	return tally;
}

function countOf(value: unknown): number {
	return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 0;
}

/** One carried target tuple, or null when it is not one. */
function carriedTarget(entry: unknown): DroppedReferenceTarget | null {
	if (!isCarriedTuple(entry)) return null;
	const [sectionTipo, id, name, locators, holder] = entry;
	return {
		section_tipo: sectionTipo,
		section_id: isSectionId(id) ? id : null,
		name: typeof name === 'string' ? name : null,
		locators: countOf(locators),
		first_holder: holder,
	};
}

/** A five-slot tuple whose section tipo and holder are strings (the other slots are read leniently). */
function isCarriedTuple(entry: unknown): entry is [string, unknown, unknown, unknown, string] {
	return (
		Array.isArray(entry) &&
		entry.length === 5 &&
		typeof entry[0] === 'string' &&
		typeof entry[4] === 'string'
	);
}

const RELATION_COLUMNS = ['relation', 'relation_search'] as const;

/** The identity value of one record's `string` column (the first item's value), or null. */
export function identityNameOf(stringColumn: unknown, tipo: string): string | null {
	if (stringColumn === null || typeof stringColumn !== 'object') return null;
	const items = (stringColumn as Record<string, unknown>)[tipo];
	if (!Array.isArray(items)) return null;
	const value = (items[0] as { value?: unknown } | undefined)?.value;
	return typeof value === 'string' && value !== '' ? value : null;
}

/** Archived id → destination id, joined by identity name (unmatched names drop). */
export function remapByIdentity(
	archived: ReadonlyMap<number, string>,
	destination: ReadonlyMap<string, number>,
): Map<number, number> {
	const remap = new Map<number, number>();
	for (const [archivedId, name] of archived) {
		const destinationId = destination.get(name);
		if (destinationId !== undefined) remap.set(archivedId, destinationId);
	}
	return remap;
}

interface LocatorItem {
	section_tipo?: unknown;
	section_id?: unknown;
}

/**
 * Count one dropped locator on its target's report entry — a new target is
 * listed while the list is under its bound, else counted as unlisted.
 */
export function noteDropped(
	ledger: SkippedReferenceLedger,
	refs: SkippedReferences,
	target: { section_tipo: string; section_id: unknown },
	holder: string,
): void {
	const { tally } = ledger;
	tally.dropped += 1;
	const address = archivedAddressOf(target.section_id);
	const key = droppedTargetKey(target.section_tipo, address);
	const listed = ledger.listed.get(key);
	if (listed !== undefined) {
		listed.locators += 1;
		return;
	}
	if (tally.dropped_targets.length >= DROPPED_TARGETS_LISTED) {
		tally.dropped_unlisted += 1;
		return;
	}
	const entry: DroppedReferenceTarget = {
		section_tipo: target.section_tipo,
		section_id: address,
		name:
			address === null ? null : (refs.archivedNames.get(target.section_tipo)?.get(address) ?? null),
		locators: 1,
		first_holder: holder,
	};
	tally.dropped_targets.push(entry);
	ledger.listed.set(key, entry);
}

/**
 * THE one key of a dropped target, from its NORMALIZED address — the live drop
 * and an entry a resumed run carries (whose section_id is already the address)
 * collide by construction. A raw id that is no address ('abc', missing) keys as
 * `<tipo>/` with every other unaddressable id of that section: it is listed with
 * `section_id: null` either way (review of 6ca23069c0: keyed on the RAW value, a
 * carried 'tipo/null' never matched a live 'tipo/abc' — one target listed twice).
 */
function droppedTargetKey(sectionTipo: string, address: SectionId | null): string {
	return `${sectionTipo}/${address === null ? '' : String(address)}`;
}

/** An archived locator's section_id as a record address (an int, or a strict numeric string), else null. */
function archivedAddressOf(raw: unknown): SectionId | null {
	if (isSectionId(raw)) return raw;
	if (typeof raw === 'string' && isConvertibleSectionIdString(raw)) return Number(raw) as SectionId;
	return null;
}

/** One locator item: kept as is, re-pointed, or dropped (null). */
function rewriteItem(
	item: unknown,
	refs: SkippedReferences,
	holder: string,
	ledger: SkippedReferenceLedger,
): unknown {
	const locator = item as LocatorItem | null;
	const section = typeof locator?.section_tipo === 'string' ? locator.section_tipo : null;
	if (section === null || !refs.sections.has(section)) return item;
	const archivedId = Number(locator?.section_id);
	const mapped = refs.remap.get(section)?.get(archivedId);
	if (mapped === undefined) {
		noteDropped(ledger, refs, { section_tipo: section, section_id: locator?.section_id }, holder);
		return null;
	}
	ledger.tally.remapped += 1;
	const id = typeof locator?.section_id === 'string' ? String(mapped) : mapped;
	return { ...(item as Record<string, unknown>), section_id: id };
}

/** True when the column text names a skipped section (or contains JSON unicode escapes — SEC7-130). */
function mentionsSkipped(text: string, refs: SkippedReferences): boolean {
	if (refs.sections.size > 0 && text.includes('\\u')) return true;
	for (const section of refs.sections) if (text.includes(`"${section}"`)) return true;
	return false;
}

/** A relation bag parsed from column text, or null when it is not an object. */
function parseBag(text: string): Record<string, unknown> | null {
	const bag = JSON.parse(text) as unknown;
	return bag !== null && typeof bag === 'object' && !Array.isArray(bag)
		? (bag as Record<string, unknown>)
		: null;
}

/** The bag with every item rewritten; a key whose items were all dropped goes. */
function rewriteBag(
	bag: Record<string, unknown>,
	rewrite: (item: unknown) => unknown,
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [tipo, items] of Object.entries(bag)) {
		if (!Array.isArray(items)) {
			out[tipo] = items;
			continue;
		}
		const kept = items.map(rewrite).filter((item) => item !== null);
		if (kept.length > 0 || items.length === 0) out[tipo] = kept;
	}
	return out;
}

/** One relation-bearing column, rewritten; the same text when nothing in it changes. */
export function rewriteReferenceColumn(
	text: string | null,
	refs: SkippedReferences,
	holder: string,
	ledger: SkippedReferenceLedger,
): string | null {
	if (text === null || !mentionsSkipped(text, refs)) return text;
	const bag = parseBag(text);
	if (bag === null) return text;
	const { tally } = ledger;
	const before = tally.remapped + tally.dropped;
	const out = rewriteBag(bag, (item) => rewriteItem(item, refs, holder, ledger));
	return tally.remapped + tally.dropped !== before ? JSON.stringify(out) : text;
}

/** The archived line with its relation columns rewritten (the same line when untouched). */
export function rewriteSkippedReferences(
	line: ArchiveRecordLine,
	sectionTipo: string,
	refs: SkippedReferences,
	ledger: SkippedReferenceLedger,
): ArchiveRecordLine {
	if (refs.sections.size === 0) return line;
	const holder = `${sectionTipo}/${line.section_id}`;
	let columns = line.columns;
	for (const column of RELATION_COLUMNS) {
		const rewritten = rewriteReferenceColumn(columns[column], refs, holder, ledger);
		if (rewritten !== columns[column]) columns = { ...columns, [column]: rewritten };
	}
	return columns === line.columns ? line : { ...line, columns };
}
