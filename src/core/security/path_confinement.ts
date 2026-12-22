/**
 * THE PATH-CONFINEMENT JUDGE (plan CODE_QUALITY_PLAN.md Q5.3; register P2-3).
 *
 * "Is this path inside that directory?" was answered inline, over and over, as
 * `full.startsWith(root + sep)` (the remaining count: engineering/path_confinement_baseline.json)
 * — and each copy decided for itself whether to
 * follow symlinks, whether the root itself counts, and WHEN to ask. The static
 * file server asked before it appended `index.html`, so the file it finally
 * opened was never judged; the lib server canonicalised the root and not the
 * file. A lexical check cannot see a symlink: `resolve()` does not follow links,
 * so `<root>/x -> /etc` normalises to a path that is legitimately under the root.
 *
 * ONE judge, one rule: `resolveInside(root, target, { realpath })` answers the
 * absolute path of `target` under `root`, or null when it is not provably
 * inside. `target` may be relative (resolved against the root) or absolute.
 *
 *  - LEXICAL (always): `resolve` normalises `..`; the answer must be under the
 *    root, separator-bounded (`/srv/a` never admits `/srv/ab`).
 *  - CANONICAL (`realpath: true`): the root is realpath'd (a legitimately
 *    symlinked root keeps working), then the target's deepest EXISTING ancestor
 *    is realpath'd and the not-yet-existing tail appended — so a writer can ask
 *    about a file it is about to create, and a reader about the exact file it is
 *    about to open — and the canonical answer is re-checked. A DANGLING symlink
 *    anywhere on the way is refused: its name would otherwise pass as a plain
 *    inside name while a write follows it out. The answer is the CANONICAL path,
 *    so the caller opens what was judged.
 *  - THE ROOT ITSELF is an answer only with `allowRoot: true` (a directory
 *    listing, an index lookup); a file door never wants the directory.
 *
 * The judge does NOT decode: URL decoding is the caller's single step, and a
 * still-encoded `%2e%2e` is a literal name (inside). A NUL byte is refused.
 * Any filesystem error during canonicalisation is a refusal — the judge answers
 * "provably inside" or nothing.
 *
 * Callers judge the FINAL path: after every append (`index.html`, a thumbnail
 * dir), never a prefix of it — and pass it RELATIVE to the root (or spelled under
 * the root as given). An answer is canonical: fed back in as a target, it is judged
 * against the LEXICAL root and refused whenever the root is reached through a link.
 *
 * Gates: test/unit/path_confinement_native.test.ts (the behavioural truth table,
 * real symlinks on disk) and the AST census of inline `startsWith(x + sep)` /
 * `startsWith('..')` confinement outside this module (path_confinement_census,
 * engineering/path_confinement_baseline.json — shrink-only).
 */

import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DedaloError } from '../errors/dedalo_error.ts';

export interface ResolveInsideOptions {
	/** Canonicalise (follow symlinks) the root and the target, and judge the canonical pair. */
	readonly realpath?: boolean;
	/** Admit the root itself as an answer. Default: refused. */
	readonly allowRoot?: boolean;
}

/** Is `path` the root itself or strictly under it (separator-bounded)? Both absolute, normalised. */
function isWithin(root: string, path: string, allowRoot: boolean): boolean {
	if (path === root) return allowRoot;
	// The filesystem root's own spelling already ends in the separator.
	const prefix = root.endsWith(sep) ? root : root + sep;
	return path.startsWith(prefix);
}

/** What an lstat of one path says: it exists, it does not — or null: the walk must stop. */
type LstatVerdict = 'present' | 'missing';

function lstatVerdict(path: string): LstatVerdict | null {
	try {
		return lstatSync(path, { throwIfNoEntry: false }) === undefined ? 'missing' : 'present';
	} catch {
		// swallow:probe ENOTDIR/EACCES/ELOOP on the way — the caller gets null, a refusal, never a path
		return null;
	}
}

function realpathOrNull(path: string): string | null {
	try {
		return realpathSync(path);
	} catch {
		// swallow:probe a dangling link, a loop or EACCES — the caller gets a refusal, never a path
		return null;
	}
}

/**
 * The canonical spelling of `path`: its deepest existing ancestor realpath'd, the
 * missing tail appended verbatim. Null when an existing component cannot be
 * canonicalised (a dangling symlink, a loop, a permission wall, a file used as a dir).
 */
function canonicalise(path: string): string | null {
	const tail: string[] = [];
	let at = path;
	for (;;) {
		const verdict = lstatVerdict(at);
		if (verdict === null) return null;
		if (verdict === 'present') {
			const canonical = realpathOrNull(at);
			return canonical === null ? null : join(canonical, ...tail.reverse());
		}
		const parent = dirname(at);
		if (parent === at) return null; // nothing on the way exists — not even `/`
		tail.push(at.slice(parent.length).replace(/^[/\\]+/, ''));
		at = parent;
	}
}

/** A relative root is a programming error, refused loudly (never resolved against the cwd). */
function assertAbsoluteRoot(root: string): void {
	if (isAbsolute(root)) return;
	throw new DedaloError('internal.invariant', {
		message: `resolveInside: the root must be absolute, got '${root}'`,
	});
}

/** The canonical pair judged: the realpath'd root, the canonicalised target under it. */
function canonicalInside(lexicalRoot: string, lexical: string, allowRoot: boolean): string | null {
	const canonicalRoot = realpathOrNull(lexicalRoot);
	if (canonicalRoot === null) return null;
	const canonical = canonicalise(join(canonicalRoot, relative(lexicalRoot, lexical)));
	return canonical !== null && isWithin(canonicalRoot, canonical, allowRoot) ? canonical : null;
}

/**
 * The absolute path of `target` under `root`, or null when it is not provably
 * inside (see the module header). `root` must be absolute.
 */
export function resolveInside(
	root: string,
	target: string,
	options: ResolveInsideOptions = {},
): string | null {
	assertAbsoluteRoot(root);
	if (`${root}${target}`.includes('\0')) return null;
	const allowRoot = options.allowRoot === true;
	const lexicalRoot = resolve(root);
	const lexical = resolve(lexicalRoot, target);
	if (!isWithin(lexicalRoot, lexical, allowRoot)) return null;
	return options.realpath === true ? canonicalInside(lexicalRoot, lexical, allowRoot) : lexical;
}
