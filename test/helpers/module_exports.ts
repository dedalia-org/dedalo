/**
 * A module's RUNTIME export names, read from its source text. Split from
 * matrix_writer_closure.ts (which walks the write-path corpus) so a gate that
 * only reads one module's exports does not reach a corpus walk it never floors
 * (census_derivation_tripwire); matrix_writer_closure.ts re-exports it.
 */

/**
 * Every RUNTIME export of a module, in source order: `export [async] function[*]`,
 * `export const|let|var|[abstract] class|[const] enum`, the names of `export { … }`
 * lists (with or without `from`; `type` entries dropped), and `default` for ANY
 * `export default …` (a named `export default function f` exports `default`, not
 * `f`). Type-only exports (`export type`, `export interface`, `export declare`) are
 * not runtime and are not listed. An `export * from` cannot be enumerated from this
 * module's text, so it THROWS — a primitive hidden behind one would otherwise be
 * unclassifiable; so does a DESTRUCTURED export (`export const { a } = …`).
 */
export function moduleRuntimeExports(source: string): string[] {
	const found: { name: string; at: number }[] = [];
	for (const match of source.matchAll(
		/^export\s+(?:async\s+)?(?:function\*?|(?:const\s+)?enum|const|let|var|(?:abstract\s+)?class)\s+([A-Za-z0-9_$]+)/gm,
	)) {
		found.push({ name: match[1] as string, at: match.index });
	}
	for (const match of source.matchAll(/^export\s+default\b/gm)) {
		found.push({ name: 'default', at: match.index });
	}
	for (const match of source.matchAll(/^export\s*\{([^}]*)\}/gm)) {
		for (const raw of (match[1] as string).split(',')) {
			const entry = raw.trim();
			if (entry === '' || entry.startsWith('type ')) continue;
			const exported = /(?:^|\s)as\s+([A-Za-z_$][\w$]*)$/.exec(entry)?.[1] ?? entry;
			if (/^[A-Za-z_$][\w$]*$/.test(exported)) found.push({ name: exported, at: match.index });
		}
	}
	if (/^export\s+\*/m.test(source)) {
		throw new Error(
			'module_exports: `export * …` cannot be enumerated — list the re-exported names explicitly',
		);
	}
	// `export const { a, b } = …` / `export let [c] = …` export names the patterns above
	// cannot read: refused, like `export *`, rather than silently unlisted
	if (/^export\s+(?:const|let|var)\s*[{[]/m.test(source)) {
		throw new Error(
			'module_exports: a DESTRUCTURED export (`export const { a } = …`) cannot be enumerated — export each name explicitly',
		);
	}
	return found.sort((a, b) => a.at - b.at).map((entry) => entry.name);
}
