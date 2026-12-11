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
 * A unit is GUARDED when its code calls `assertTestDatabase(` — or, for an `fs`
 * seam only, the media root's unconditional door `requireTestMediaRoot(` — or it
 * calls (by resolved reference) a writer-root unit that is guarded (fixpoint): a
 * helper composing `ensureSituation` is guarded by it.
 *
 * THE VERDICT, per EXPORTED unit (and every `<module>` body): walking its resolved
 * references through UNGUARDED writer-root units, does it reach a unit with a
 * seam? Then it can write without the marker, and the census names it with the
 * path that does. Units of files exempt BY FILE (declared not to be test-data
 * writers) are neither walked nor judged.
 *
 * HONEST LIMITS. ORDER is not checked: a guarded unit is one that asks the marker
 * somewhere in its code (the rule-2 rollback probe proves, door by door, that the
 * guard comes first). An engine unit's own writes count through the closure only
 * when they reach a matrix primitive; an engine write to a non-matrix table is a
 * seam only by the named doors below.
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

const DB_GUARD = /\bassertTestDatabase\s*\(/;
const MEDIA_GUARD = /\brequireTestMediaRoot\s*\(/;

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
 * Does the unit's code RUN, or is it reachable, from outside the file? An ENTRY is:
 *  - the `<module>` body, and an EXPORTED declaration;
 *  - a non-exported `const`/`let`/`var` whose initialiser is not a function (it runs
 *    at import);
 *  - a non-exported function or class FOLLOWED by module-level code: the analyser's
 *    line-based splitter credits every column-0 statement to the declaration above it
 *    (a preload's `if (…) { … }` after a helper function, a top-level `afterAll(…)`),
 *    so a body that goes on after the declaration's own closing `}` carries code that
 *    runs at import.
 * A private function with nothing after it runs only when an entry calls it, which
 * the walk follows.
 */
function isEntry(key: string, code: string): boolean {
	if (nameOf(key) === '<module>') return true;
	const text = code.trimStart();
	if (/^export\b/.test(text)) return true;
	const declaration = /^(?:async\s+)?function\b|^(?:abstract\s+)?class\b/.test(text);
	if (!declaration) {
		// `const f = (…) => …` / `const f = function …` / `const f = async (…) => …` defines, the rest runs
		return !/^(?:const|let|var)\s+[A-Za-z0-9_$]+(?:\s*:[^=]+)?\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z0-9_$]+\s*=>)/.test(
			text,
		);
	}
	// the declaration's own end: the first column-0 `}` line
	const lines = code.split('\n');
	const end = lines.findIndex((line, index) => index > 0 && /^};?\s*$/.test(line));
	return end !== -1 && lines.slice(end + 1).some((line) => line.trim() !== '');
}

/**
 * The census over the real tree, plus planted files (controls) whose text comes from
 * `overlay`. `exemptFiles` are exempt BY FILE (neither judged nor walked);
 * `exemptDeclarations` (`file#declaration`) are declared not to be test-data writes:
 * never reported, and a CUT for the walk — a caller writing only through one is not
 * reported either.
 */
export function markerLawCensus(
	exemptFiles: ReadonlySet<string>,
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
	const judged = (key: string): boolean => {
		const file = fileOf(key);
		return inWriterRoots(file) && !exemptFiles.has(file);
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

	const units = [...closure.bodies.keys()].filter(judged);
	const guardedBy = (kind: SeamKind): Set<string> => {
		const own = (body: string) => DB_GUARD.test(body) || (kind === 'fs' && MEDIA_GUARD.test(body));
		const guarded = new Set(units.filter((key) => own(codeOf(key))));
		for (let changed = true; changed; ) {
			changed = false;
			for (const key of units) {
				if (guarded.has(key)) continue;
				for (const target of closure.edgesOf(key).keys()) {
					if (guarded.has(target)) {
						guarded.add(key);
						changed = true;
						break;
					}
				}
			}
		}
		return guarded;
	};

	const unguarded: UnguardedWriter[] = [];
	const exemptStillWriting = new Set<string>();
	for (const kind of ['db', 'fs'] as const) {
		const guarded = guardedBy(kind);
		// an exempt declaration is a cut: the walk never enters it
		const cut = new Set([...guarded, ...exemptDeclarations]);
		for (const key of exemptDeclarations) {
			if (guarded.has(key) || !judged(key)) continue;
			const blocked = new Set([...cut].filter((other) => other !== key));
			if (unguardedPath(closure, key, kind, blocked, judged, seamOf) !== null) {
				exemptStillWriting.add(key);
			}
		}
		for (const entry of units) {
			if (cut.has(entry) || !isEntry(entry, codeOf(entry))) continue;
			const path = unguardedPath(closure, entry, kind, cut, judged, seamOf);
			if (path !== null) {
				unguarded.push({
					key: entry,
					kind,
					path: path.path,
					seam: path.seam,
				});
			}
		}
	}
	// Every writer-root file with a writing unit — exempt files included (their exemption's
	// staleness is judged against this list).
	const writerFiles = [
		...new Set(
			[...closure.bodies.keys()]
				.filter((key) => inWriterRoots(fileOf(key)))
				.filter((key) => seamOf(key, 'db') !== null || seamOf(key, 'fs') !== null)
				.map(fileOf),
		),
	].sort();
	unguarded.sort((a, b) => (a.key + a.kind).localeCompare(b.key + b.kind));
	return { closure, writerFiles, unguarded, exemptStillWriting: [...exemptStillWriting].sort() };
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
