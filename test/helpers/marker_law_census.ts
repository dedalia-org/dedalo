/**
 * THE MARKER LAW'S WRITER CENSUS — per DECLARATION, not per file (RCY-392).
 *
 * The law (test/unit/test_db_marker_tripwire.test.ts rule 1): every test-data
 * writer asks the database marker (`assertTestDatabase`) before it writes. The
 * first census asked it per FILE — "does the file mention the guard?" — so an
 * unguarded exported writer beside a guarded one passed (tree_lock_situation.ts
 * `newNode` called the engine's createSectionRecord with no guard), and its
 * engine-door seam named a function that does not exist (`saveComponent(`), so
 * a helper writing only through saveComponentData / createSectionRecord /
 * deleteSectionRecord… was invisible.
 *
 * THE UNIT is a top-level declaration of a file under the writer roots (plus the
 * file's `<module>` body), split and resolved by the write-path analyser
 * (./matrix_writer_closure.ts buildWriterClosure — static and dynamic imports,
 * aliases and namespaces resolved by BINDING, never by bare name).
 *
 * A unit WRITES when its own code carries a write SEAM:
 *  - `db`: raw DML/DDL text (an INTERPOLATED target included: `UPDATE "${t}" SET`),
 *    a named non-matrix write door (dd_ontology upsert, the diffusion runner and
 *    ledgers), OR a resolved reference to an ENGINE declaration that reaches a raw
 *    matrix primitive — DERIVED from the analyser's writer closure, so every record
 *    door (saveComponentData, createSectionRecord, deleteSectionRecord,
 *    deleteRecordsThroughDoor, duplicateSectionRecord…) is a seam by what it does,
 *    and a renamed door stays one;
 *  - `fs`: a filesystem write call.
 *
 * A unit is GUARDED, IN ORDER, when its first guard comes before its first write.
 * Its guard: its own `assertTestDatabase(` (for an `fs` seam also the media root's
 * unconditional door `requireTestMediaRoot(`), or a CALL to a writer-root unit that
 * is guarded (fixpoint: a helper composing `ensureSituation` is guarded by it). Its
 * write: its own seam, or a reference to a unit that can write unguarded. So a guard
 * after the write, or a write before the guarded callee, guards nothing — and a guard
 * counts only where it STARTS ITS STATEMENT: `if (x) await guard()`, `x && guard()`
 * may not run, so they guard nothing either.
 *
 * THE VERDICT, per ENTRY unit — exported, exported by list (`export { f }`), the
 * `<module>` body, or code that RUNS AT IMPORT (a non-function const, a wrapped
 * IIFE, a private declaration followed by module-level code): walking its resolved
 * references through UNGUARDED writer-root units, does it reach a unit with a seam?
 * Then it can write without the marker, and the census names it with the path that
 * does. A file exemption is per SEAM KIND (a file declared to write no data is exempt
 * from `fs`; a database write landing in it is still judged); a unit of an exempt kind
 * is neither walked nor judged for that kind.
 *
 * HONEST LIMITS. Order is TEXTUAL within a unit: a writer closure defined above the
 * guarded closures that call it reads as a write before the guard (fail-closed: define
 * it after them); a guard inside a BRACED conditional (`if (x) { await guard(); }`), a
 * block-bodied closure that is never called, or a `try { … } catch {}` that swallows
 * the refusal still reads as a guard — the rule-2 rollback probe, which calls EVERY
 * literal guard site's door with dummy arguments, proves by outcome that each one runs
 * and runs first; a unit guarded only through a guarded CALLEE is judged by text alone.
 * An engine unit's own writes count through the closure only when they reach a matrix
 * primitive; an engine write to a non-matrix table is a seam only by the named doors
 * below.
 */

import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Glob } from 'bun';
import { buildWriterClosure, type WriterClosure } from './matrix_writer_closure.ts';
import { stripComments } from './strip_comments.ts';
import { writePathSourceFiles } from './write_path_corpus.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');

/** The directories test data is written from (src/core/test_data is inside the write-path corpus). */
export const WRITER_ROOTS = ['src/core/test_data', 'test/helpers', 'test/preload'] as const;

/** A DATABASE write seam in a unit's own code. */
export const DB_SEAMS: readonly RegExp[] = [
	/\bINSERT\s+INTO\b/i,
	// a quoted, bare or INTERPOLATED target (`UPDATE "${s.table}" SET`, tree_lock_situation.ts)
	/\bUPDATE\s+\S+\s+SET\b/i,
	/\bDELETE\s+FROM\b/i,
	/\bTRUNCATE\b/i,
	/\b(?:CREATE|DROP|ALTER)\s+TABLE\b/i,
	/\bDROP\s+(?:DATABASE|SCHEMA)\b/i,
	/\b(?:insert|update|delete)MatrixRecord\w*\s*\(/,
	// ENGINE writers of NON-matrix state (the matrix doors are derived, see the header): the
	// dd_ontology layer, a spawned runner child (runJob writes job, dd1758 and run-ledger rows
	// and files), the ledgers' appenders
	/\bupsertDdOntologyNode\s*\(/,
	/\bdeleteTldNodes\s*\(/,
	/\b(?:runJob|appendRunLedger|logDiffusionActivity)\s*\(/,
];

/** A FILESYSTEM write seam in a unit's own code (sync and promise forms, Bun.write). */
export const FS_SEAMS: readonly RegExp[] = [
	/\b(?:writeFile|appendFile|copyFile|mkdir|rm|rename|unlink|symlink|cp)(?:Sync)?\s*\(/,
	/\bBun\.write\s*\(/,
];

const DB_GUARD = /\bassertTestDatabase\s*\(/g;
const MEDIA_GUARD = /\brequireTestMediaRoot\s*\(/g;

export type SeamKind = 'db' | 'fs';

/** One finding: an exported unit that can reach a write without the marker. */
export interface UnguardedWriter {
	/** `file#declaration` of the exported (or `<module>`) unit. */
	readonly key: string;
	readonly kind: SeamKind;
	/** [key, …, the unit whose own code writes]; its seam last. */
	readonly path: readonly string[];
	readonly seam: string;
}

export interface MarkerLawCensus {
	readonly closure: WriterClosure;
	/**
	 * The EXEMPT declarations (`exemptDeclarations`) that still reach a seam unguarded —
	 * what makes each exemption live. One absent from here is stale.
	 */
	readonly exemptStillWriting: string[];
	/** Writer-root files with at least one unit carrying a seam (of either kind). */
	readonly writerFiles: string[];
	/** The seam KINDS each writer file's own code carries. */
	readonly writerFileKinds: Readonly<Record<string, SeamKind[]>>;
	/** Exported writer-root units that reach a seam through no guard. */
	readonly unguarded: UnguardedWriter[];
}

/** Every `.ts` under the writer roots (tests excluded), repo-relative, sorted. */
export function writerRootFiles(): string[] {
	const files: string[] = [];
	for (const root of WRITER_ROOTS) {
		for (const match of new Glob('**/*.ts').scanSync({ cwd: join(REPO_ROOT, root) })) {
			if (match.endsWith('.test.ts')) continue;
			files.push(relative(REPO_ROOT, join(REPO_ROOT, root, match)));
		}
	}
	return files.sort();
}

/** Does `file` live under a writer root? */
export function inWriterRoots(file: string): boolean {
	return WRITER_ROOTS.some((root) => file.startsWith(`${root}/`));
}

const fileOf = (key: string): string => key.slice(0, key.indexOf('#'));
const nameOf = (key: string): string => key.slice(key.indexOf('#') + 1);

/**
 * The local names a file exports by LIST — `export { a, b as c }` (not a re-export
 * `… from`) and `export default a;`. The line splitter credits such a line to the
 * declaration ABOVE it, so the listed declaration itself would look private.
 */
function listExportedNames(code: string): Set<string> {
	const names = new Set<string>();
	for (const match of code.matchAll(/^export\s*\{([^}]*)\}(\s*from\b)?/gm)) {
		if (match[2] !== undefined) continue;
		for (const item of (match[1] ?? '').split(',')) {
			const local = item
				.trim()
				.replace(/^type\s+/, '')
				.split(/\s+as\s+/)[0]
				?.trim();
			if (local !== undefined && /^[A-Za-z_$][\w$]*$/.test(local)) names.add(local);
		}
	}
	for (const match of code.matchAll(/^export\s+default\s+([A-Za-z_$][\w$]*)\s*;?\s*$/gm)) {
		if (match[1] !== undefined) names.add(match[1]);
	}
	return names;
}

const FUNCTION_DECLARATION = /^(?:async\s+)?function\b|^(?:abstract\s+)?class\b/;
/**
 * `const f = function …` / `async function …` / `(params) =>` / `async (params) =>` /
 * `ident =>`. (A WRAPPED one — `(async () => {…})()` — matches too; its closing line's
 * call is what marks it as code that runs at import, see isEntry.)
 */
const FUNCTION_INITIALISER =
	/^(?:const|let|var)\s+[A-Za-z0-9_$]+(?:\s*:[^=]+)?\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z0-9_$]+\s*=>)/;

/** A local `export { … }` list (or `export default name;`) — a declaration, never code that runs. */
const EXPORT_LIST =
	/^export\s*(?:\{[^}]*\}(?!\s*from\b)|default\s+[A-Za-z_$][\w$]*\s*(?:;|$))[^\n]*$/gm;

/**
 * A column-0 CLOSING-only line — `}`, `};`, `})();`, `}('x');`, `];`, `);`, `}));` — never
 * a multi-line signature's `): Promise<void> {`.
 */
const DECLARATION_END = /^[}\])][)\]}]*(?:\([^()]*\))?[)\]}]*;?\s*$/;

/** Bracket balance of one line (strings not parsed: a heuristic for one-line declarations). */
function balanced(line: string): boolean {
	let depth = 0;
	for (const char of line) {
		if (char === '{' || char === '(' || char === '[') depth++;
		else if (char === '}' || char === ')' || char === ']') depth--;
	}
	return depth === 0;
}

/**
 * Does the unit's code RUN, or is it reachable, from outside the file? An ENTRY is:
 *  - an EXPORTED declaration, a declaration exported by LIST (`export { f }`,
 *    `export default f;`), and the `<module>` body (imports and statements: never a
 *    definition, so the rules below always make it one);
 *  - a non-exported `const`/`let`/`var` whose initialiser is not a plain function —
 *    a value, a call, a wrapped IIFE `(async () => {…})()` — or a function CALLED where
 *    it is defined (`= function () {…}()`): it runs at import;
 *  - a non-exported definition FOLLOWED by module-level code: the analyser's line-based
 *    splitter credits every column-0 statement to the declaration above it (a preload's
 *    `if (…) { … }` after a helper, a top-level `afterAll(…)`), so a body that goes on
 *    after the declaration's own end carries code that runs at import.
 * A private function with nothing after it runs only when an entry calls it, which the
 * walk follows.
 */
function isEntry(key: string, code: string, listed: ReadonlySet<string>): boolean {
	if (listed.has(key)) return true;
	const text = code.trimStart();
	if (/^export\b/.test(text)) return true;
	// an `export { … }` list credited to this unit by the splitter is not code that runs
	const lines = text.replace(EXPORT_LIST, '').split('\n');
	const first = lines[0] ?? '';
	// the declaration's own end: its first line when that line closes itself, else the
	// first column-0 closing line (`}` / `};` / `})();` / `];` / `);`)
	const end =
		balanced(first) && /[;}]\s*$/.test(first)
			? 0
			: lines.findIndex((line, index) => index > 0 && DECLARATION_END.test(line));
	if (end === -1) return true; // no recognisable end: judge it (fail-closed)
	if (lines.slice(end + 1).some((line) => line.trim() !== '')) return true;
	if (FUNCTION_DECLARATION.test(text)) return false;
	if (!FUNCTION_INITIALISER.test(text)) return true;
	// a function expression called where it is defined: its closing line (or, one-line,
	// the line itself) goes on with a call — `})();`, `}();`, `}('x');`
	return /[})]\s*\(/.test(lines[end] ?? '');
}

const escapeName = (name: string): string => name.replace(/\$/g, '\\$');

/**
 * Where `body` first REFERS to `target` (its declaration name, `\bname\b`) — or, with
 * `call`, first CALLS it (`name(`). Null when the name is not spelled there (an alias,
 * a namespace, a `default`): the caller decides which way that fails closed.
 */
function positionOf(body: string, target: string, call: boolean): number | null {
	if (call) return firstUnconditional(body, callPattern(target));
	const name = nameOf(target);
	if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null;
	const pattern = new RegExp(`(?<![\\w$.])${escapeName(name)}${call ? '\\s*\\(' : '(?![\\w$])'}`);
	const match = pattern.exec(body);
	return match === null ? null : match.index;
}

/** `name(` as a global pattern (null when `target` has no spellable name). */
function callPattern(target: string): RegExp | null {
	const name = nameOf(target);
	if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null;
	return new RegExp(`(?<![\\w$.])${escapeName(name)}\\s*\\(`, 'g');
}

/**
 * A guard call that STARTS ITS STATEMENT — after `;`, `{` or `}`, optionally behind
 * `await` / `return` / `const x = await` and a `module.` qualifier. `if (x) await
 * guard()`, `x && guard()`, `c ? guard() : …`, `void guard()`, an unawaited
 * `const p = guard()` and an expression-bodied callback `xs.map((x) => guard(x))` do
 * not count: a guard that may not run, or is not waited for, guards nothing. (Still
 * counted — the census's limits: a guard inside a BRACED conditional, a block-bodied
 * closure that is never called, a `try { guard() } catch {}` that swallows the refusal.
 * Rule 2's dummy-argument probe of every LITERAL guard site is the outcome proof for
 * the first; the others are judged by text alone.)
 */
const STATEMENT_START =
	/[;{}]\s*(?:(?:await|return)\s+|(?:const|let|var)\s+[\w$]+(?:\s*:[^=;]+)?\s*=\s*await\s+)?$/;

/** The first match of `pattern` (global) in `body` that starts its statement, or null. */
function firstUnconditional(body: string, pattern: RegExp | null): number | null {
	if (pattern === null) return null;
	for (const match of body.matchAll(pattern)) {
		const before = body
			.slice(Math.max(0, match.index - 240), match.index)
			.replace(/[\w$]+\.\s*$/, '');
		if (STATEMENT_START.test(before)) return match.index;
	}
	return null;
}

/** The first index any of `patterns` matches in `body`, or Infinity. */
function firstIndex(body: string, patterns: readonly RegExp[]): number {
	let first = Number.POSITIVE_INFINITY;
	for (const pattern of patterns) {
		const match = pattern.exec(body);
		if (match !== null && match.index < first) first = match.index;
	}
	return first;
}

/**
 * The census over the real tree, plus planted files (controls) whose text comes from
 * `overlay`. `exemptFiles` maps a file to the seam KINDS it is exempt from (a file
 * declared to write no data is exempt from `fs` only: a database write landing in it is
 * judged like any other); `exemptDeclarations` (`file#declaration`) are declared not to
 * be test-data writes: never reported, and a CUT for the walk — a caller writing only
 * through one is not reported either.
 */
export function markerLawCensus(
	exemptFiles: ReadonlyMap<string, ReadonlySet<SeamKind>>,
	exemptDeclarations: ReadonlySet<string> = new Set(),
	overlay: ReadonlyMap<string, string> = new Map(),
): MarkerLawCensus {
	const roots = writerRootFiles();
	const files = [...new Set([...writePathSourceFiles(), ...roots, ...overlay.keys()])].sort();
	const read = (rel: string): string =>
		overlay.get(rel) ?? readFileSync(join(REPO_ROOT, rel), 'utf8');
	const closure = buildWriterClosure({ files, read });
	/** A unit's code, comments stripped (prose ABOUT writing is not a write), memoised. */
	const codes = new Map<string, string>();
	const codeOf = (key: string): string => {
		let code = codes.get(key);
		if (code === undefined) {
			code = stripComments(closure.bodies.get(key) ?? '');
			codes.set(key, code);
		}
		return code;
	};
	const judged = (key: string, kind: SeamKind): boolean => {
		const file = fileOf(key);
		return inWriterRoots(file) && exemptFiles.get(file)?.has(kind) !== true;
	};
	/** Declarations exported by list, per writer-root file. */
	const listed = new Set<string>();
	for (const file of new Set([...roots, ...[...overlay.keys()].filter(inWriterRoots)])) {
		for (const name of listExportedNames(stripComments(read(file)))) listed.add(`${file}#${name}`);
	}

	/** Where the unit's OWN code first writes (raw seam, or for `db` a derived engine door). */
	const ownWrite = new Map<string, number>();
	const ownWriteOf = (key: string, kind: SeamKind): number => {
		const memo = `${kind}:${key}`;
		let at = ownWrite.get(memo);
		if (at === undefined) {
			const body = codeOf(key);
			at = firstIndex(body, kind === 'fs' ? FS_SEAMS : DB_SEAMS);
			if (kind === 'db') {
				for (const target of closure.edgesOf(key).keys()) {
					if (inWriterRoots(fileOf(target)) || !closure.members.has(target)) continue;
					at = Math.min(at, positionOf(body, target, false) ?? 0);
				}
			}
			ownWrite.set(memo, at);
		}
		return at;
	};
	/** The seam of a unit's OWN code, per kind, or null (memoised: the walks ask often). */
	const seams = new Map<string, string | null>();
	const seamOf = (key: string, kind: SeamKind): string | null => {
		const memo = `${kind}:${key}`;
		if (!seams.has(memo)) seams.set(memo, ownSeam(key, kind));
		return seams.get(memo) ?? null;
	};
	const ownSeam = (key: string, kind: SeamKind): string | null => {
		const body = codeOf(key);
		if (kind === 'fs') return FS_SEAMS.find((pattern) => pattern.test(body))?.source ?? null;
		const raw = DB_SEAMS.find((pattern) => pattern.test(body));
		if (raw !== undefined) return raw.source;
		for (const target of closure.edgesOf(key).keys()) {
			if (!inWriterRoots(fileOf(target)) && closure.members.has(target)) return `door ${target}`;
		}
		return null;
	};

	const allUnits = [...closure.bodies.keys()];
	/**
	 * GUARDED, in ORDER: the unit's first guard — its own `assertTestDatabase(` (or, for
	 * `fs`, `requireTestMediaRoot(`), or a CALL to a guarded unit — comes before its first
	 * write: its own seam, or a reference to a unit that can write unguarded. A guard after
	 * the write, or a write before a guarded callee, guards nothing. Monotone fixpoint (a
	 * unit joining the set only moves guards earlier and writes later).
	 */
	const guardedBy = (kind: SeamKind): Set<string> => {
		const units = allUnits.filter((key) => judged(key, kind));
		const reaches = new Map<string, boolean>();
		const reachesSeam = (key: string): boolean => {
			let answer = reaches.get(key);
			if (answer === undefined) {
				answer =
					unguardedPath(closure, key, kind, new Set(), (k) => judged(k, kind), seamOf) !== null;
				reaches.set(key, answer);
			}
			return answer;
		};
		const guards = kind === 'fs' ? [DB_GUARD, MEDIA_GUARD] : [DB_GUARD];
		const ownGuard = (body: string) =>
			Math.min(
				...guards.map((pattern) => firstUnconditional(body, pattern) ?? Number.POSITIVE_INFINITY),
			);
		const guarded = new Set<string>();
		for (let changed = true; changed; ) {
			changed = false;
			for (const key of units) {
				if (guarded.has(key)) continue;
				const body = codeOf(key);
				let guard = ownGuard(body);
				let write = ownWriteOf(key, kind);
				for (const target of closure.edgesOf(key).keys()) {
					if (target === key) continue;
					if (guarded.has(target)) {
						guard = Math.min(guard, positionOf(body, target, true) ?? Number.POSITIVE_INFINITY);
					} else if (judged(target, kind) && reachesSeam(target)) {
						write = Math.min(write, positionOf(body, target, false) ?? 0);
					}
				}
				if (guard < write) {
					guarded.add(key);
					changed = true;
				}
			}
		}
		return guarded;
	};

	const unguarded: UnguardedWriter[] = [];
	const exemptStillWriting = new Set<string>();
	for (const kind of ['db', 'fs'] as const) {
		const judgedK = (key: string) => judged(key, kind);
		const guarded = guardedBy(kind);
		// an exempt declaration is a cut: the walk never enters it
		const cut = new Set([...guarded, ...exemptDeclarations]);
		for (const key of exemptDeclarations) {
			if (guarded.has(key) || !judgedK(key)) continue;
			const blocked = new Set([...cut].filter((other) => other !== key));
			if (unguardedPath(closure, key, kind, blocked, judgedK, seamOf) !== null) {
				exemptStillWriting.add(key);
			}
		}
		for (const entry of allUnits) {
			if (!judgedK(entry) || cut.has(entry) || !isEntry(entry, codeOf(entry), listed)) continue;
			const path = unguardedPath(closure, entry, kind, cut, judgedK, seamOf);
			if (path !== null) {
				unguarded.push({ key: entry, kind, path: path.path, seam: path.seam });
			}
		}
	}
	// Every writer-root file with a writing unit, and the KINDS it writes — exempt files
	// included (each exemption's staleness is judged against this, per kind).
	const writerFileKinds: Record<string, SeamKind[]> = {};
	for (const key of allUnits) {
		const file = fileOf(key);
		if (!inWriterRoots(file)) continue;
		for (const kind of ['db', 'fs'] as const) {
			if (seamOf(key, kind) === null) continue;
			const kinds = writerFileKinds[file] ?? [];
			if (!kinds.includes(kind)) kinds.push(kind);
			writerFileKinds[file] = kinds;
		}
	}
	const writerFiles = Object.keys(writerFileKinds).sort();
	unguarded.sort((a, b) => (a.key + a.kind).localeCompare(b.key + b.kind));
	return {
		closure,
		writerFiles,
		writerFileKinds,
		unguarded,
		exemptStillWriting: [...exemptStillWriting].sort(),
	};
}

/** Breadth-first from `entry` through unguarded judged units: the first path to a unit with a seam. */
function unguardedPath(
	closure: WriterClosure,
	entry: string,
	kind: SeamKind,
	guarded: ReadonlySet<string>,
	judged: (key: string) => boolean,
	seamOf: (key: string, kind: SeamKind) => string | null,
): { path: string[]; seam: string } | null {
	const parentOf = new Map<string, string | null>([[entry, null]]);
	const queue = [entry];
	while (queue.length > 0) {
		const key = queue.shift() as string;
		const seam = seamOf(key, kind);
		if (seam !== null) {
			const path: string[] = [];
			for (let at: string | null = key; at !== null; at = parentOf.get(at) ?? null)
				path.unshift(at);
			return { path, seam };
		}
		for (const target of closure.edgesOf(key).keys()) {
			if (parentOf.has(target) || guarded.has(target) || !judged(target)) continue;
			parentOf.set(target, key);
			queue.push(target);
		}
	}
	return null;
}
