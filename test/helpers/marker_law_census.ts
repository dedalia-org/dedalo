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
 * A guard is read from the unit's AST (guardSitesOf): it counts only on the unit's
 * STRAIGHT LINE — a statement of the unit's own function body (or of the module body),
 * through bare blocks, `try` blocks whose catch rethrows (or that have none) and labels
 * — so a guard inside ANY conditional or loop (braced or not), a closure that is
 * defined but not called there, or a `try { guard() } catch {}` that swallows the
 * refusal guards nothing (2026-12-13: these three read as guards while the reader was
 * text). A unit that does not parse has NO guard (fail-closed).
 *
 * A guard covers the writes after it in ITS block — after the call has RETURNED (a
 * write in its own arguments runs first); a label that a `break` leaves is not
 * transparent; an UNAWAITED guard statement counts only for a callee that refuses
 * synchronously (`requireTestMediaRoot`, or a non-async unit with such a guard on its
 * body) — an async one has not refused when the next statement runs. A write inside a
 * LOCAL closure is covered when the closure never escapes (its name is only ever
 * called) and every call of it is (profile_identities.ts `purge`, called only behind
 * install/sweep's checks); a HOISTED local `function` is judged by its calls alone,
 * wherever its text sits (review of 8f1146fb1b).
 *
 * HONEST LIMITS. Order is textual within a block (an earlier conditional `return`
 * before a body guard still lets the guard vouch for the unit's callers), and names
 * are matched without scope (a shadowing binding reads as the closure's own
 * reference — stricter, never laxer). The rule-2 rollback probe, which calls EVERY literal guard site's
 * door with dummy arguments, proves by outcome that each one runs and runs first; a
 * unit guarded only through a guarded CALLEE is judged by its AST and text order alone.
 * An engine unit's own writes count through the closure only when they reach a matrix
 * primitive; an engine write to a non-matrix table is a seam only by the named doors
 * below.
 */

import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parse } from '@babel/parser';
import { Glob } from 'bun';
import { type AstNode, isNameOnly, walkAst } from './ast_walk.ts';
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
 * Every place `body` REFERS to `target` (its declaration name, `\bname\b`). Null when
 * the name is not spelled there (an alias, a namespace, a `default`): the caller
 * decides which way that fails closed.
 */
function referenceOffsets(body: string, target: string): number[] | null {
	const name = nameOf(target);
	if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null;
	// `.name` too (a namespace call `rec.door(`): a WRITE position, so over-matching is
	// stricter, never laxer (review of 8f1146fb1b: a namespaced write before the guard
	// was unseen while a spelling after it stood in for it)
	const pattern = new RegExp(`(?<![\\w$])${escapeName(name)}(?![\\w$])`, 'g');
	const offsets = [...body.matchAll(pattern)].map((match) => match.index);
	return offsets.length === 0 ? null : offsets;
}

/** `name(` as a global pattern (null when `target` has no spellable name). */
function callPattern(target: string): RegExp | null {
	const name = nameOf(target);
	if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null;
	return new RegExp(`(?<![\\w$.])${escapeName(name)}\\s*\\(`, 'g');
}

/** Function nodes whose body is the unit's own code when they ARE the declaration. */
const FUNCTION_NODES = new Set([
	'FunctionDeclaration',
	'FunctionExpression',
	'ArrowFunctionExpression',
]);

/**
 * The call a guard statement makes: `f()` when `plain`, always `await f()`; else null.
 * `awaited`: the statement waits for it — an UNAWAITED async guard has not refused yet
 * when the next statement runs, so it counts only for a SYNC callee (guardRegions).
 */
function statementCall(
	expression: AstNode | null | undefined,
	plain: boolean,
	awaited = false,
): { call: AstNode; awaited: boolean } | null {
	if (expression?.type === 'AwaitExpression')
		return statementCall(expression.argument as AstNode, true, true);
	return expression?.type === 'CallExpression' && plain ? { call: expression, awaited } : null;
}

/** Does `node` hold a `break <label>` (not inside a nested function)? */
function breaksOut(node: AstNode, label: string): boolean {
	let found = false;
	walkAst(node, [], (inner, ancestors) => {
		if (found || inner.type !== 'BreakStatement') return;
		if ((inner.label as AstNode | null)?.name !== label) return;
		if (
			ancestors.some(
				(a) => FUNCTION_NODES.has(a.type) || a.type === 'ObjectMethod' || a.type === 'ClassMethod',
			)
		)
			return;
		found = true;
	});
	return found;
}

/** Does a `catch` hand the refusal on — none at all, or its body's last statement a `throw`? */
function rethrows(handler: AstNode | null | undefined): boolean {
	if (handler === null || handler === undefined) return true;
	const statements = (handler.body as AstNode).body as AstNode[];
	return statements[statements.length - 1]?.type === 'ThrowStatement';
}

/** The offset of the callee's NAME (`guard(`, `mod.guard(`, `mod['guard'](`). */
function calleeNameOffset(call: AstNode): number | null {
	let callee = call.callee as AstNode;
	if (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') {
		callee = callee.property as AstNode;
	}
	return typeof callee.start === 'number' ? callee.start : null;
}

/**
 * A call that IS its statement, and what it guards: the rest of its BLOCK (`end`, the
 * offset the block closes at) — and `top` when that block is the unit's own body (the
 * module body, or the body of the function the unit declares), so a call of the unit
 * runs it.
 */
interface GuardSite {
	/** Where the call has RETURNED: its arguments run before the guard does. */
	readonly from: number;
	readonly end: number;
	readonly top: boolean;
	/** The statement waits for the call (`await f()`, `return f()`, an expression body). */
	readonly awaited: boolean;
}

/**
 * Every call in `body` that IS its statement — `f();`, `await f();`, `return f();`,
 * `const x = await f();` — with the region it guards: the statements after it in its
 * own block (and, through a bare block, a label or a `try` whose catch rethrows, the
 * enclosing one). So `if (x) { guard(); write(); }` guards that write and no other;
 * `if (x) { guard(); }`, a loop body, a closure defined and not called, and a
 * `try { guard() } catch {}` that swallows the refusal guard nothing after them; `x &&
 * guard()`, `c ? guard() : …`, `void guard()`, an unawaited `const p = guard()` and a
 * callback `xs.map((x) => guard(x))` are not statements and guard nothing. A unit whose
 * code does not parse has no guard site (fail-closed).
 */
function guardSitesOf(body: string): UnitShape {
	let shape = guardSiteMemo.get(body);
	if (shape !== undefined) return shape;
	const found = new Map<number, GuardSite>();
	const closures: LocalClosure[] = [];
	shape = { sites: found, closures };
	guardSiteMemo.set(body, shape);
	let program: AstNode;
	try {
		program = parse(body, {
			sourceType: 'module',
			plugins: ['typescript'],
			allowAwaitOutsideFunction: true,
			allowReturnOutsideFunction: true,
			// a unit is a SLICE of its file: `export { x }` of a name declared in another
			// unit, a type from an import it does not hold — scope errors, not syntax
			errorRecovery: true,
		}).program as unknown as AstNode;
	} catch {
		return shape; // a syntax error: no guard site (fail-closed)
	}
	const add = (
		site: { call: AstNode; awaited: boolean } | null,
		end: number,
		top: boolean,
	): void => {
		const at = site === null ? null : calleeNameOffset(site.call);
		if (site === null || at === null) return;
		const prior = found.get(at);
		found.set(at, {
			from: site.call.end as number,
			end: Math.max(end, prior?.end ?? end),
			top: top || prior?.top === true,
			awaited: site.awaited,
		});
	};
	// `return f()` hands f's outcome to the caller before anything else can run
	const returned = (expression: AstNode | null | undefined) => {
		const site = statementCall(expression, true);
		return site === null ? null : { call: site.call, awaited: true };
	};
	const statement = (node: AstNode, end: number, top: boolean): void => {
		switch (node.type) {
			case 'ExpressionStatement':
				add(statementCall(node.expression as AstNode, true), end, top);
				return;
			case 'ReturnStatement':
				// `return f()` calls f before anything else can run (nothing follows a return)
				add(returned(node.argument as AstNode | null), end, top);
				return;
			case 'VariableDeclaration':
				for (const declarator of node.declarations as AstNode[]) {
					add(statementCall(declarator.init as AstNode | null, false), end, top);
				}
				return;
			case 'BlockStatement':
				for (const inner of node.body as AstNode[]) statement(inner, end, top);
				return;
			case 'LabeledStatement':
				// a `break <label>` inside jumps PAST a guard below it: not transparent
				if (!breaksOut(node.body as AstNode, (node.label as AstNode).name as string)) {
					statement(node.body as AstNode, end, top);
				}
				return;
			case 'TryStatement':
				if (rethrows(node.handler as AstNode | null)) statement(node.block as AstNode, end, top);
				if (node.finalizer) statement(node.finalizer as AstNode, end, top);
				return;
			default:
				return;
		}
	};
	// the unit's OWN bodies: the module body and the function each top-level declaration is
	const ownBodies = new Set<AstNode>();
	for (const top of program.body as AstNode[]) {
		const declaration =
			top.type === 'ExportNamedDeclaration' || top.type === 'ExportDefaultDeclaration'
				? (top.declaration as AstNode | null)
				: top;
		const functions =
			declaration?.type === 'VariableDeclaration'
				? (declaration.declarations as AstNode[]).map((d) => d.init as AstNode | null)
				: [declaration];
		for (const fn of functions) {
			if (fn === null || fn === undefined || !FUNCTION_NODES.has(fn.type)) continue;
			const fnBody = fn.body as AstNode;
			if (fnBody.type === 'BlockStatement') ownBodies.add(fnBody);
			// an expression-bodied declaration: its body IS the one statement
			else add(returned(fnBody), fn.end as number, true);
		}
	}
	for (const node of program.body as AstNode[]) statement(node, program.end as number, true);
	// local closures (`const f = async () => {…}` / `function f() {…}` below the unit's own
	// level) and every reference to their names: only a closure whose every reference
	// CALLS it can lend its callers' guards to its body
	const named = new Map<string, LocalClosure>();
	const references: { name: string; at: number; called: boolean }[] = [];
	walkAst(program, [], (node, ancestors) => {
		const parent = ancestors[ancestors.length - 1];
		if (FUNCTION_NODES.has(node.type) && !ownBodies.has(node.body as AstNode)) {
			const id =
				node.type === 'FunctionDeclaration'
					? (node.id as AstNode | null)
					: parent?.type === 'VariableDeclarator' && parent.init === node
						? (parent.id as AstNode)
						: null;
			if (id?.type === 'Identifier') {
				const closure = {
					name: id.name as string,
					hoisted: node.type === 'FunctionDeclaration',
					start: node.start as number,
					end: node.end as number,
					calls: [] as number[],
					escapes: false,
				};
				// a name declared twice is ambiguous: neither lends (fail-closed)
				const first = named.get(closure.name);
				if (first === undefined) named.set(closure.name, closure);
				else {
					first.escapes = true;
					closure.escapes = true;
				}
				closures.push(closure);
			}
		}
		if (node.type === 'Identifier' && !isNameOnly(node, parent)) {
			const declares =
				(parent?.type === 'VariableDeclarator' && parent.id === node) ||
				(parent?.type === 'FunctionDeclaration' && parent.id === node);
			if (!declares) {
				const called = parent?.type === 'CallExpression' && parent.callee === node;
				references.push({ name: node.name as string, at: node.start as number, called });
			}
		}
	});
	for (const reference of references) {
		const closure = named.get(reference.name);
		if (closure === undefined) continue;
		if (reference.called) closure.calls.push(reference.at);
		else closure.escapes = true;
	}
	walkAst(program, [], (node) => {
		if (node.type === 'BlockStatement' || node.type === 'StaticBlock') {
			const top = ownBodies.has(node);
			for (const inner of node.body as AstNode[]) statement(inner, node.end as number, top);
		} else if (node.type === 'SwitchCase') {
			for (const inner of node.consequent as AstNode[]) statement(inner, node.end as number, false);
		}
	});
	return shape;
}
const guardSiteMemo = new Map<string, UnitShape>();

/**
 * A function defined INSIDE a unit, by name: its body runs only where it is called. One
 * whose name is ever used other than as a call's callee (returned, handed on, stored)
 * ESCAPES — its body may run anywhere, so it lends nothing.
 */
interface LocalClosure {
	readonly name: string;
	/** A `function` declaration: callable ABOVE its text (hoisted), so its place proves nothing. */
	readonly hoisted: boolean;
	readonly start: number;
	readonly end: number;
	readonly calls: number[];
	escapes: boolean;
}

/** What the census reads from a unit's AST. */
interface UnitShape {
	readonly sites: ReadonlyMap<number, GuardSite>;
	readonly closures: readonly LocalClosure[];
}

/**
 * Is the write at `at` behind a guard? In a guard's region (after the call RETURNED);
 * or, inside a local closure that never escapes and is called at least once, when EVERY
 * call of it is (the innermost closure decides; a closure that calls itself lends
 * nothing). A HOISTED local `function` runs where it is called, not where it is
 * written: a guard outside it covers its body only through its calls.
 */
function coveredWrite(
	at: number,
	regions: readonly GuardRegion[],
	closures: readonly LocalClosure[],
	visiting: ReadonlySet<LocalClosure> = new Set(),
): boolean {
	const behind = (region: GuardRegion): boolean =>
		region.from <= at &&
		at < region.end &&
		!closures.some(
			(c) =>
				c.hoisted && c.start <= at && at < c.end && !(c.start <= region.at && region.at < c.end),
		);
	if (regions.some(behind)) return true;
	let inner: LocalClosure | undefined;
	for (const closure of closures) {
		if (
			closure.start <= at &&
			at < closure.end &&
			(inner === undefined || closure.start > inner.start)
		) {
			inner = closure;
		}
	}
	if (inner === undefined || inner.escapes || inner.calls.length === 0 || visiting.has(inner)) {
		return false;
	}
	const next = new Set([...visiting, inner]);
	return inner.calls.every((call) => coveredWrite(call, regions, closures, next));
}

/** A guard call in a unit: where it is, how far it guards, whether it is on the unit's own body. */
interface GuardRegion extends GuardSite {
	readonly at: number;
	/** The callee refuses SYNCHRONOUSLY (requireTestMediaRoot, or a sync guarding unit). */
	readonly sync: boolean;
}

/**
 * The matches of `pattern` (global) in `body` that ARE their statement, with their
 * regions — an unawaited one only when the callee is `sync` (an async guard called
 * bare has not refused when the next statement runs).
 */
function guardRegions(body: string, pattern: RegExp | null, sync: boolean): GuardRegion[] {
	if (pattern === null) return [];
	const { sites } = guardSitesOf(body);
	const regions: GuardRegion[] = [];
	for (const match of body.matchAll(pattern)) {
		const site = sites.get(match.index);
		if (site !== undefined && (site.awaited || sync)) {
			regions.push({ at: match.index, ...site, sync });
		}
	}
	return regions;
}

/** Is a unit declared `async` (its call returns before its body has run to the end)? */
const ASYNC_UNIT =
	/^\s*(?:export\s+)?(?:default\s+)?(?:async\b|(?:const|let|var)\s+[\w$]+\s*(?::[^=]*)?=\s*async\b)/;

/** Every index any of `patterns` matches in `body`. */
function allIndices(body: string, patterns: readonly RegExp[]): number[] {
	const indices: number[] = [];
	for (const pattern of patterns) {
		const global = new RegExp(
			pattern.source,
			pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
		);
		for (const match of body.matchAll(global)) indices.push(match.index);
	}
	return indices;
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

	/** Every place the unit's OWN code writes (raw seam, or for `db` a derived engine door). */
	const ownWrite = new Map<string, number[]>();
	const ownWritesOf = (key: string, kind: SeamKind): number[] => {
		const memo = `${kind}:${key}`;
		let at = ownWrite.get(memo);
		if (at === undefined) {
			const body = codeOf(key);
			at = allIndices(body, kind === 'fs' ? FS_SEAMS : DB_SEAMS);
			if (kind === 'db') {
				for (const target of closure.edgesOf(key).keys()) {
					if (inWriterRoots(fileOf(target)) || !closure.members.has(target)) continue;
					at.push(...(referenceOffsets(body, target) ?? [0]));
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
	 * GUARDED, BY BLOCK. A unit is SAFE when every place it writes — its own seam, or a
	 * reference to a unit that can write unguarded — lies in the region of a guard: its
	 * own `assertTestDatabase(` (or, for `fs`, `requireTestMediaRoot(`), or a CALL to a
	 * GUARDING unit, made as its own statement, earlier in the same block (guardSitesOf).
	 * A safe unit is GUARDING when such a guard sits on its own body (`top`): calling it
	 * runs the guard. So a guard after the write, a write before the guarded callee, or a
	 * write outside the block a conditional guard sits in, guards nothing — and a unit
	 * whose guard is conditional may be safe, but its callers are not guarded by calling
	 * it. Monotone fixpoint (a unit joining either set only adds regions and removes writes).
	 */
	const guardedBy = (kind: SeamKind): { safe: Set<string>; guarding: Set<string> } => {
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
		// assertTestDatabase is async; requireTestMediaRoot refuses synchronously
		const guards: [RegExp, boolean][] =
			kind === 'fs'
				? [
						[DB_GUARD, false],
						[MEDIA_GUARD, true],
					]
				: [[DB_GUARD, false]];
		const safe = new Set<string>();
		const guarding = new Set<string>();
		// a GUARDING unit that refuses synchronously: not async, a sync guard on its body
		const syncGuarding = new Set<string>();
		for (let changed = true; changed; ) {
			changed = false;
			for (const key of units) {
				if (guarding.has(key)) continue;
				const body = codeOf(key);
				const regions = guards.flatMap(([pattern, sync]) => guardRegions(body, pattern, sync));
				const writes = [...ownWritesOf(key, kind)];
				for (const target of closure.edgesOf(key).keys()) {
					if (target === key) continue;
					if (guarding.has(target)) {
						regions.push(...guardRegions(body, callPattern(target), syncGuarding.has(target)));
					} else if (!safe.has(target) && judged(target, kind) && reachesSeam(target)) {
						writes.push(...(referenceOffsets(body, target) ?? [0]));
					}
				}
				const { closures } = guardSitesOf(body);
				const covered = writes.every((at) => coveredWrite(at, regions, closures));
				if (!covered) continue;
				if (!safe.has(key)) {
					safe.add(key);
					changed = true;
				}
				if (regions.some((region) => region.top)) {
					guarding.add(key);
					if (!ASYNC_UNIT.test(body) && regions.some((r) => r.top && r.sync)) {
						syncGuarding.add(key);
					}
					changed = true;
				}
			}
		}
		return { safe, guarding };
	};

	const unguarded: UnguardedWriter[] = [];
	const exemptStillWriting = new Set<string>();
	for (const kind of ['db', 'fs'] as const) {
		const judgedK = (key: string) => judged(key, kind);
		const { safe } = guardedBy(kind);
		// a safe unit and an exempt declaration are cuts: the walk never enters them
		const cut = new Set([...safe, ...exemptDeclarations]);
		for (const key of exemptDeclarations) {
			if (safe.has(key) || !judgedK(key)) continue;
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
