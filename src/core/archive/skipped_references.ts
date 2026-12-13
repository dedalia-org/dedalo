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
 * Pure: the archived and destination names are read by restore.ts.
 */

import type { ArchiveRecordLine } from './manifest.ts';

/** Skipped section → the `string` component naming a record's identity there. */
export const SKIPPED_SECTION_IDENTITY: Readonly<Record<string, string>> = Object.freeze({
	dd1324: 'dd1326',
});

/** What the rewrite needs: the skipped sections, and the id map of those with an identity. */
export interface SkippedReferences {
	sections: ReadonlySet<string>;
	/** Section → archived record id → this installation's record id (absent = drop). */
	remap: ReadonlyMap<string, ReadonlyMap<number, number>>;
}

/** The restore's count of what it did with such locators. */
export interface SkippedReferenceTally {
	remapped: number;
	dropped: number;
	/** The first dropped locator, `<holder tipo>/<id> → <section>/<id>` — null when none. */
	first_dropped: string | null;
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

/** One locator item: kept as is, re-pointed, or dropped (null). */
function rewriteItem(
	item: unknown,
	refs: SkippedReferences,
	note: (target: string) => void,
	tally: SkippedReferenceTally,
): unknown {
	const locator = item as LocatorItem | null;
	const section = typeof locator?.section_tipo === 'string' ? locator.section_tipo : null;
	if (section === null || !refs.sections.has(section)) return item;
	const archivedId = Number(locator?.section_id);
	const mapped = refs.remap.get(section)?.get(archivedId);
	if (mapped === undefined) {
		tally.dropped += 1;
		note(`${section}/${String(locator?.section_id)}`);
		return null;
	}
	tally.remapped += 1;
	const id = typeof locator?.section_id === 'string' ? String(mapped) : mapped;
	return { ...(item as Record<string, unknown>), section_id: id };
}

/** True when the column text names a skipped section at all (the cheap pre-check). */
function mentionsSkipped(text: string, refs: SkippedReferences): boolean {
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
	tally: SkippedReferenceTally,
): string | null {
	if (text === null || !mentionsSkipped(text, refs)) return text;
	const bag = parseBag(text);
	if (bag === null) return text;
	const before = tally.remapped + tally.dropped;
	const note = (target: string) => {
		tally.first_dropped ??= `${holder} → ${target}`;
	};
	const out = rewriteBag(bag, (item) => rewriteItem(item, refs, note, tally));
	return tally.remapped + tally.dropped !== before ? JSON.stringify(out) : text;
}

/** The archived line with its relation columns rewritten (the same line when untouched). */
export function rewriteSkippedReferences(
	line: ArchiveRecordLine,
	sectionTipo: string,
	refs: SkippedReferences,
	tally: SkippedReferenceTally,
): ArchiveRecordLine {
	if (refs.sections.size === 0) return line;
	const holder = `${sectionTipo}/${line.section_id}`;
	let columns = line.columns;
	for (const column of RELATION_COLUMNS) {
		const rewritten = rewriteReferenceColumn(columns[column], refs, holder, tally);
		if (rewritten !== columns[column]) columns = { ...columns, [column]: rewritten };
	}
	return columns === line.columns ? line : { ...line, columns };
}
