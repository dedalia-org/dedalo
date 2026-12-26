/**
 * NAME GRAMMAR REGISTRY — one zero-import leaf holding the canonical anchored,
 * ReDoS-safe regular expressions for recurring identifier, digest, and segment
 * grammars across `src/core/`.
 *
 * Every pattern is anchored (`^...$`), flag-free, and single-pass linear so
 * callers share one exact definition instead of duplicating inline literals
 * that drift across subsystems.
 *
 * Gate: the Q5.5 AST census leg in `test/unit/path_confinement_census.test.ts`
 * counts inline anchored identifier regex literals outside this module and
 * holds the total at or below `NAME_GRAMMAR_INLINE_CEILING` (shrink-only).
 */

/** Canonical anchored, ReDoS-safe identifier and token grammars. */
export const NAME_GRAMMARS = Object.freeze({
	/** Lowercase 64-hex SHA-256 digest. */
	sha256Hex: /^[0-9a-f]{64}$/,
	/** Lowercase 32-hex digest or token (e.g. MD5 fingerprint, reset id). */
	hex32: /^[0-9a-f]{32}$/,
	/** Publication host / agent instance name (2–32 chars, lowercase + digits + `_`). */
	instanceName: /^[a-z][a-z0-9_]{1,31}$/,
	/** POSIX system account name (1–32 chars, lowercase/`_` start). */
	unixName: /^[a-z_][a-z0-9_-]{0,31}$/,
	/** Single safe filesystem or directory segment (callers still refuse `.` / `..`). */
	fsSegment: /^[A-Za-z0-9_.-]+$/,
	/** Safe run / journal stem (ASCII letters, digits, `_`, `-`). */
	runId: /^[A-Za-z0-9_-]+$/,
	/** ASCII identifier up to 64 chars (letter/`_` start). */
	asciiIdent64: /^[A-Za-z_][A-Za-z0-9_]{0,63}$/,
	/** Lowercase ASCII identifier (letter start, optional digits/`_`). */
	lowerIdent: /^[a-z][a-z0-9_]*$/,
	/** Lowercase ASCII alphanumeric token (e.g. file extension, release nonce). */
	lowerAlnum: /^[a-z0-9]+$/,
	/** MARC 21 field tag: three ASCII letters or digits (ISO 2709; library systems add 'CAT', 'LKR'…). */
	marcFieldTag: /^[0-9A-Za-z]{3}$/,
});

/** Name of a registered grammar in `NAME_GRAMMARS`. */
export type NameGrammarKind = keyof typeof NAME_GRAMMARS;

/** Return true when `value` matches the registered grammar `kind`. */
export function isValidName(kind: NameGrammarKind, value: string): boolean {
	return NAME_GRAMMARS[kind].test(value);
}
