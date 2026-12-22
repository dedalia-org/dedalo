/**
 * SECTION-TERMS LOCATOR NORMALIZATION — the pure input layer of
 * dd_core_api::get_section_terms (PHP :3482), the batch section_map term
 * resolver the graph view labels its nodes with.
 *
 * Extracted VERBATIM from the handler's inline loop (2026-08-08, CRAP tier 3.5)
 * so the validate + dedup + cap rules are testable without a DB, a principal or
 * an ontology: every entry that reaches the DB tier has already been proven to
 * carry a safe tipo and a usable section_id here.
 *
 * Order is load-bearing and matches PHP: the CAP is applied to the RAW batch
 * (malformed entries consume cap slots), then each surviving entry is validated,
 * then deduped by composite key with first-occurrence-wins.
 */

import { isJsonObject } from '../../concepts/guards.ts';
import { SCALAR_BOUNDS } from '../../concepts/scalar_bounds.ts';
import { termRecordAddress } from './section_terms_access.ts';

/** PHP safe_tipo grammar (shared/core_functions.php:2296). */
const SAFE_TIPO = /^[a-z]{2,}[0-9]+$/;

/** hard cap to prevent unbounded work from a hostile/huge batch (PHP :3491) */
export const MAX_TERM_LOCATORS = 1000;

/** A validated batch entry: the composite result key plus its locator parts. */
export interface NormalizedTermLocator {
	/** `${section_tipo}_${section_id}` — the key of the response term map. */
	key: string;
	section_tipo: string;
	/**
	 * Kept in its INCOMING form (string or number) — never coerced.
	 * KEPT UNION (WC-2026-08-10-section-id-int-canonical): the batch is a raw
	 * client locator list and a NON-address legitimately flows — an external
	 * remote id ('001338683') on an external-service node, or a graph node's
	 * synthetic token. The response is a MAP keyed `${tipo}_${id}` that the
	 * client looks up with the key built from its OWN locator, so any coercion
	 * here would silently un-match the caller's key.
	 */
	section_id: string | number;
}

/**
 * Validate, dedup and cap a raw `rqo.locators` batch.
 *
 * Dropped: non-objects, arrays, nulls, tipos failing the safe_tipo grammar,
 * absent/empty/non-scalar section_ids, and every repeat of an already-seen
 * composite key. Anything past the cap never gets looked at.
 */
export function normalizeTermLocators(rawLocators: unknown): NormalizedTermLocator[] {
	if (!Array.isArray(rawLocators)) return [];

	let locatorEntries = rawLocators as unknown[];
	if (locatorEntries.length > MAX_TERM_LOCATORS) {
		console.warn(
			`[dd_core_api] get_section_terms batch exceeds cap (${MAX_TERM_LOCATORS}); truncating from ${locatorEntries.length}`,
		);
		locatorEntries = locatorEntries.slice(0, MAX_TERM_LOCATORS);
	}

	const out: NormalizedTermLocator[] = [];
	const seen = new Set<string>();
	for (const entry of locatorEntries) {
		const parts = termEntryParts(entry);
		if (parts === null) continue;
		const key = `${parts.section_tipo}_${parts.section_id}`;
		if (seen.has(key)) continue; // dedup — first occurrence wins
		seen.add(key);
		out.push({ key, ...parts });
	}
	return out;
}

/** One raw batch entry's validated parts, or null (dropped). */
function termEntryParts(entry: unknown): Omit<NormalizedTermLocator, 'key'> | null {
	if (!isPlainEntry(entry)) return null;
	const { section_tipo: sectionTipo, section_id: sectionId } = entry;
	if (!isSafeTipo(sectionTipo) || !isUsableTermId(sectionId) || !withinTermIdBound(sectionId)) {
		return null;
	}
	return { section_tipo: sectionTipo, section_id: sectionId };
}

/** A non-null, non-array object (a locator candidate). */
function isPlainEntry(entry: unknown): entry is { section_tipo?: unknown; section_id?: unknown } {
	return isJsonObject(entry);
}

/** A string in the PHP safe_tipo grammar. */
function isSafeTipo(value: unknown): value is string {
	return typeof value === 'string' && SAFE_TIPO.test(value);
}

/** A non-empty string or a number. */
function isUsableTermId(sectionId: unknown): sectionId is string | number {
	return (typeof sectionId === 'string' && sectionId !== '') || typeof sectionId === 'number';
}

/**
 * RCZ-034 (the RCY-001 class through a sibling field): a NON-address section_id (an
 * external remote id, a graph token) reaches the term read as sent, so it is an
 * identifier — at most SCALAR_BOUNDS.identifier characters. An ADDRESS may arrive in any
 * spelling (the client keys its map by its own); its identity is the canonical int
 * ({@link termIdentity}), so its length binds nothing past this request.
 */
function withinTermIdBound(sectionId: string | number): boolean {
	if (typeof sectionId === 'number' || sectionId.length <= SCALAR_BOUNDS.identifier) return true;
	return termRecordAddress(sectionId) !== null;
}

/**
 * The identity a batch entry's term is READ and CACHED under: the canonical int of an
 * address, a bounded non-address as sent. Never an address's raw spelling — a padded
 * '000…7' once keyed the process-wide term cache with a 4 MB string per request (and
 * escaped invalidateNode's per-record eviction). The response map keeps the raw key.
 */
export function termIdentity(sectionId: string | number): string | number {
	return termRecordAddress(sectionId) ?? sectionId;
}
