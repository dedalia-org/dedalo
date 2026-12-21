/**
 * OBJECT GUARDS — the ONE zero-import leaf for the engine's two object checks
 * (plan Q5.8; audit P3-27).
 *
 * Two named semantics — never conflate them:
 *   - `isJsonObject(v)` — a non-null, non-array object (JSON object / record).
 *   - `isObjectLike(v)` — a non-null object, arrays INCLUDED (can carry keys).
 *
 * `expectJsonObject(v, onFailure)` narrows to `Record<string, unknown>` or throws
 * the caller's own error (factory) or a `TypeError` naming `onFailure`.
 *
 * Strict leaf: zero imports (enforced by `import_scc_tripwire`). Duplicate
 * body-equivalent helpers across `src/` and `tools/*\/server/` are refused by
 * `dead_module_tripwire`.
 */

/** Non-null, non-array object (a JSON object / plain record). */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Non-null object, arrays included (a value that `typeof` reports as `'object'`). */
export function isObjectLike(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object';
}

/** Narrow `value` to a JSON object, or throw `onFailure()` / a `TypeError`. */
export function expectJsonObject(
	value: unknown,
	onFailure: string | (() => Error) = 'value',
): Record<string, unknown> {
	if (isJsonObject(value)) return value;
	throw typeof onFailure === 'function'
		? onFailure()
		: new TypeError(`${onFailure}: expected a JSON object`);
}
