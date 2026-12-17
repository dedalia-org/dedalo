/**
 * TLD identity — the pure rules that turn a top-level-domain namespace and a
 * section_id into an ontology/section tipo, and back.
 *
 * Every Dédalo tipo is `<tld><number>`: the TLD is a lowercase-letter namespace
 * (`dd`, `rsc`, `hierarchy`, `ontology`, or a user-defined thesaurus TLD like
 * `es`), the number is the section_id within it. Two anchoring rules the whole
 * ontology depends on:
 *   - a HIERARCHY record with TLD `es` and section_id 1/2 provisions sections
 *     `es1` (descriptors) and `es2` (models);
 *   - an ONTOLOGY main section is ALWAYS `<tld>0` (e.g. `dd0`, `rsc0`) — real
 *     nodes start at 1, so 0 is reserved for the section root.
 *
 * No SQL, one leaf import (the TLD shape): these are byte-for-byte ports of the PHP helpers
 * (shared/core_functions.php: safe_tld :2272, get_tld_from_tipo :2356,
 * get_section_id_from_tipo :2331; ontology::map_tld_to_target_section_tipo
 * :1449), unit-tested against the PHP edge cases. Shared by the parser, the
 * write drivers, provisioning and deletion so the derivation lives in ONE place.
 * The TLD shape itself (PHP safe_tld) is `concepts/ontology.ts TLD_PATTERN` —
 * one copy, shared with the dd_ontology identifier grammar (SURF-1).
 */

import { isValidTld, TLD_PATTERN } from '../concepts/ontology.ts';

/** PHP get_tld_from_tipo: the leading run of two-or-more lowercase letters. */
const TLD_PREFIX_RE = /^[a-z]{2,}/;
/** PHP get_section_id_from_tipo: the first run of digits anywhere in the tipo. */
const SECTION_ID_RE = /[0-9]+/;

/**
 * Validate a TLD (PHP safe_tld). Returns the TLD unchanged when it is a legal
 * namespace, else null. Note PHP is strict: digits or hyphens are rejected —
 * `safe_tld('es-x')` and `safe_tld('dd1')` are both false.
 */
export function safeTld(tld: string): string | null {
	return isValidTld(tld) ? tld : null;
}

/**
 * THE ONE NORMALISER of a hierarchy registry's TLD (hierarchy6, RCZ-157): the
 * stored text with its ASCII SPACES trimmed, then folded ASCII-only, then judged by
 * TLD_PATTERN (ASCII letters, 2+) — `'Es '` is `es`. Every reader of hierarchy6 that JUDGES or BUILDS
 * from it goes through here (the inspect checks, the provision blocker, the
 * Generate door, the census), so the door that is told a hierarchy is
 * provisionable is the door that provisions it. Null when it is empty or not a
 * legal namespace.
 *
 * The grammar is deliberately the one SQL can state EXACTLY (ontology_tipos.ts
 * HIERARCHY_TLD_SQL): JS `trim()` strips every Unicode space (a tab, a no-break
 * space) while Postgres `btrim` strips U+0020 only, and a Unicode case fold lets a
 * non-ASCII letter fold INTO ASCII (U+212A KELVIN SIGN → `k`). So: spaces only, an
 * ASCII-only fold — `'es\t'` is invalid on both sides, never `es` on one. Equivalence over every BMP code point:
 * hierarchy_generate_native.
 */
export function hierarchyTld(raw: unknown): string | null {
	const folded = asciiLowerCase(trimAsciiSpaces(String(raw ?? '')));
	return TLD_PATTERN.test(folded) ? safeTld(folded) : null;
}

/**
 * The padding hierarchyTld forgives: ASCII spaces at either end (Postgres btrim's set).
 * A loop, never `/ +$/` — that pattern backtracks polynomially on a long space run that
 * does not end the string (redos_lint_tripwire).
 */
function trimAsciiSpaces(text: string): string {
	let start = 0;
	let end = text.length;
	while (start < end && text.charCodeAt(start) === ASCII_SPACE) start++;
	while (end > start && text.charCodeAt(end - 1) === ASCII_SPACE) end--;
	return text.slice(start, end);
}
const ASCII_SPACE = 0x20;

/**
 * The fold, ASCII-only: `A`–`Z` become `a`–`z`, every other character stays itself — so a
 * non-ASCII letter that a Unicode fold would map INTO ASCII (U+212A KELVIN SIGN → `k`) is
 * still non-ASCII and TLD_PATTERN refuses it. Folding this way and then testing TLD_PATTERN
 * IS TLD_PATTERN with its letter class widened to both cases — the SQL side states that
 * widened pattern directly ({@link HIERARCHY_TLD_LETTERS_SOURCE}) and folds by translate().
 */
function asciiLowerCase(text: string): string {
	return text.replace(ASCII_UPPER, (letter) => String.fromCharCode(letter.charCodeAt(0) + 0x20));
}
const ASCII_UPPER = /[A-Z]/g;

/**
 * TLD_PATTERN with its letter class widened to both cases, as SOURCE TEXT for the SQL
 * reading (ontology_tipos.ts) — never compiled here. DERIVED, so a TLD_PATTERN change moves
 * both sides together; a pattern without `[a-z]` widens nothing and the mixed-case legs of
 * hierarchy_generate_native go red.
 */
export const HIERARCHY_TLD_LETTERS_SOURCE = TLD_PATTERN.source.replace('[a-z]', '[A-Za-z]');

/**
 * The TLD prefix of a tipo (PHP get_tld_from_tipo): `dd0` → `dd`,
 * `ontologytype14` → `ontologytype`. Null when the tipo has no leading letters.
 */
export function getTldFromTipo(tipo: string): string | null {
	const match = TLD_PREFIX_RE.exec(tipo);
	return match ? match[0] : null;
}

/**
 * The section_id part of a tipo (PHP get_section_id_from_tipo): the FIRST digit
 * run — NOT anchored to the end (PHP quirk: preserved for parity). Returned as a
 * string so `'0'` is distinguishable and never coerced away. Null when there is
 * no digit at all.
 */
export function getSectionIdFromTipo(tipo: string): string | null {
	const match = SECTION_ID_RE.exec(tipo);
	return match ? match[0] : null;
}

/**
 * The main ontology section tipo for a TLD (PHP map_tld_to_target_section_tipo):
 * `<safeTld>0`. Throws on an invalid TLD — the caller must never build a tipo
 * from an unvalidated namespace.
 */
export function mapTldToTargetSectionTipo(tld: string): string {
	const safe = safeTld(tld);
	if (safe === null) {
		throw new Error(`mapTldToTargetSectionTipo: invalid tld '${tld}'`);
	}
	return `${safe}0`;
}

/**
 * The ontology section whose records are not nodes: a localontology record
 * OVERRIDES a canonical node (e.g. `rsc12`) it links through ontology42. Its own
 * `ontology7` is never read — the overridden node's tld is canonical-only. See
 * the overwrite machinery in `parser.ts` (getOverwriteLocator + the `resolved`
 * accessor; WC-2026-10-01-ontology-overwrite-scoped). Exempt from ONT-TLD below.
 */
export const LOCAL_ONTOLOGY_SECTION = 'localontology0';

/**
 * THE ONT-TLD RULE, in one place.
 *
 * The tld a record of `sectionTipo` MUST declare in its `ontology7` component,
 * or null when the section is not governed by the invariant.
 *
 *   > ONT-TLD — a record of an ontology node section `<tld>0` (table
 *   > `matrix_ontology`) declares `ontology7 = <tld>`.
 *
 * The value is DERIVED, never typed: a record of section `actv0` parses into
 * node tipo `actv<section_id>` (parser.ts), so `actv` is the only tld it can
 * ever have. A record whose `ontology7` is missing parses to nothing and is
 * invisible in the ontology tree; one that names another tld parses into that
 * OTHER namespace (ontology_state's `foreign` drift). Both are always bugs.
 *
 * Governed: any `<tld>0` section — `dd0`, `rsc0`, `actv0`, and the grouper
 * sections `ontologytype0` / `hierarchytype0` / `hierarchymtype0` alike.
 * NOT governed, and both carve-outs are load-bearing:
 *   - `localontology0` (see above);
 *   - `matrix_ontology_main` (section `ontology35`), which holds the tld being
 *     DEFINED in `hierarchy6`, not `ontology7` — operator data, not derived.
 *     It is not `<tld>0`-shaped, so it falls out here for free.
 *
 * Pure string rule, no DB: `<tld>0` implies `matrix_ontology`, so no table
 * lookup is needed. The shape check is EXACT (`dd0x` is not `dd0`).
 */
export function requiredOntologyTld(sectionTipo: string): string | null {
	if (sectionTipo === LOCAL_ONTOLOGY_SECTION) {
		return null;
	}
	const tld = getTldFromTipo(sectionTipo);
	if (tld === null || sectionTipo !== `${tld}0`) {
		return null;
	}
	return safeTld(tld);
}

/** Build a tipo from a TLD and section_id (`es` + 1 → `es1`). */
export function buildTipo(tld: string, sectionId: number | string): string {
	return `${tld}${sectionId}`;
}

/** True when `tipo` is the main section (`<tld>0`) of `tld`. */
export function isMainTipo(tipo: string, tld: string): boolean {
	return tipo === `${tld}0`;
}
