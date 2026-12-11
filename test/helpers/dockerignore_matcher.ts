/**
 * A daemon-free re-implementation of the Docker build-context ignore matcher
 * (moby/patternmatcher `Matches` + `MatchesUsingParentResults`), shared by the
 * gates that must decide what enters a build context without running Docker:
 * test/unit/build_context_secret_tripwire.test.ts (its leg A pins this matcher
 * against the documented semantics) and test/unit/secret_shape_parity_native.test.ts.
 *
 * A pattern compiles to an anchored regexp where `*` and `?` never cross `/`,
 * `**` does, `[…]` is a character class (Go's filepath.Match, which moby passes
 * through), and the rest is literal; a path inherits its ancestors' per-pattern
 * results; the LAST matching pattern decides.
 */

import { dirname } from 'node:path';

export type CompiledPattern = { raw: string; exclusion: boolean; regex: RegExp };

/** Go's `filepath.Clean`, reduced to what a pattern needs: collapse `//`, drop
 * `./` segments and any trailing slash. */
function cleanPattern(pattern: string): string {
	const cleaned = pattern
		.split('/')
		.filter((segment, index) => segment !== '' || index === 0)
		.filter((segment) => segment !== '.')
		.join('/');
	return cleaned.length > 1 && cleaned.endsWith('/') ? cleaned.slice(0, -1) : cleaned;
}

/** moby/patternmatcher `Pattern.compile`: `**` spans separators, `*` and `?`
 * never do, `[` and `]` pass through (a character class, as in Go's
 * filepath.Match), the regexp metacharacters filepath.Match has no use for are
 * escaped, everything else is a literal. */
export function compilePattern(line: string): CompiledPattern | null {
	let raw = line.trim();
	if (raw.length === 0 || raw.startsWith('#')) return null;
	let exclusion = false;
	if (raw.startsWith('!')) {
		exclusion = true;
		raw = raw.slice(1).trim();
	}
	const pattern = cleanPattern(raw);
	if (pattern.length === 0) return null;
	let source = '^';
	for (let index = 0; index < pattern.length; index++) {
		const char = pattern[index] as string;
		if (char === '*') {
			if (pattern[index + 1] === '*') {
				index++;
				if (pattern[index + 1] === '/') index++;
				source += index >= pattern.length - 1 ? '.*' : '((.*/)|([^/]*))';
			} else {
				source += '[^/]*';
			}
		} else if (char === '?') {
			source += '[^/]';
		} else if ('.+()^$|{}\\'.includes(char)) {
			source += `\\${char}`;
		} else {
			source += char;
		}
	}
	return { raw, exclusion, regex: new RegExp(`${source}$`) };
}

/**
 * The build context's decision for a path, the way Docker takes it: each
 * pattern's match is inherited from the path's ancestors (a file under an
 * excluded directory stays excluded), and the LAST matching pattern decides.
 */
export class BuildContext {
	private readonly patterns: CompiledPattern[];
	private readonly cache = new Map<string, boolean[]>();

	constructor(dockerignore: string) {
		this.patterns = dockerignore
			.split('\n')
			.map((line) => compilePattern(line))
			.filter((pattern): pattern is CompiledPattern => pattern !== null);
	}

	get size(): number {
		return this.patterns.length;
	}

	private vector(path: string): boolean[] {
		const cached = this.cache.get(path);
		if (cached !== undefined) return cached;
		const parent = dirname(path);
		const inherited =
			parent === '.' || parent === path ? this.patterns.map(() => false) : this.vector(parent);
		const vector = this.patterns.map(
			(pattern, index) => (inherited[index] as boolean) || pattern.regex.test(path),
		);
		this.cache.set(path, vector);
		return vector;
	}

	/** true = the path does NOT enter the build context. */
	excludes(path: string): boolean {
		const vector = this.vector(path);
		let excluded = false;
		for (const [index, pattern] of this.patterns.entries()) {
			if (vector[index] === true) excluded = !pattern.exclusion;
		}
		return excluded;
	}
}
