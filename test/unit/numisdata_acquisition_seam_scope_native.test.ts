/**
 * tool_numisdata_acquisition — the test seam can rebind commit_lots' write
 * targets ONLY to the shipped tipos or to `zz` scratch tipos
 * (`withAcquisitionSeamForTests`; the twin of ai_spend's seamLedger/seamLimits).
 *
 * The dd128 write census records this tool as `not-dd128` because every write
 * target is a module constant, never the payload. The seam is the one other way
 * to name a target; unbounded, it could point commit_lots at ANY section
 * (dd128 users among them) and the census verdict would rest on a promise.
 * OUTCOMES:
 *  S1 a seam naming a non-scratch tipo that is not the shipped one (dd128 as the
 *     lot section) is REFUSED before the work runs (internal.invariant);
 *  S2 a seam of shipped tipos, or of `zz` scratch tipos, runs the work;
 *  S3 the shipped targets themselves name no `dd` tipo — the census's
 *     `not-dd128` verdict, measured.
 *
 *
 * THE TRANSPORT OVERRIDE IS TEST-ONLY (review fold ab146cd5f8 S3 #2). A seam
 * also carries the harvesting door's `HarvestDeps` — its `hop` replaces the
 * socket (and the SSRF-pinned connect) with a scripted site. Census over the
 * engine corpus (src/, tools/, scripts/, tests excluded), the three tool seams
 * (numisdata and bibliography acquisition, import_rdf), each in a file of its own:
 *  S4 every `with*SeamForTests` is named by NO other production file, not even in
 *     a comment, and by its own file only at its declaration (comments stripped)
 *     — only a gate opens a seam: no request, no tool option, no handler;
 *  S5 the seam's AsyncLocalStorage is used ONLY as `.run(` inside that function
 *     and `.getStore(` inside its accessors (read from the AST, below);
 *  S6 every deps argument of a door call in the tool — `harvestFetch` or
 *     `interactiveFetch` (its `InteractiveDeps` extends `HarvestDeps`), found by
 *     the local name each file binds the door to (an alias, a destructured
 *     dynamic import, a namespace import), never by the literal name alone — is
 *     a call of an accessor whose whole body reads that store
 *     (`return <seam>.getStore()?.harvest;`): never a value built from a request
 *     or an option. A local wrapper forwarding its own `deps` is a violation at
 *     the inner call;
 *  S7 a door call carrying a deps argument ANYWHERE in the corpus outside a
 *     seam-owning tool is refused, but for ONE exempt CALL SITE (capped at one
 *     row): map_tile's door call in `askProvider`, whose deps argument is traced
 *     through the AST — parameter by parameter, every caller, no export, no
 *     escape as a value — back to `relayDeps()`, which calls only
 *     `geoServiceSeams()` (the geo seams scope, §3.2);
 *  S8 the seam's file, read from its Babel AST (review of 150667ebd6 S2 #1 — the
 *     earlier lexical shape missed an exported store), holds NOTHING ELSE: its
 *     RUNTIME exports are exactly the seam, its store accessors (whole body
 *     `return <store>.getStore()?.<field>[ ?? CONST];`) and frozen string-literal
 *     targets — no export list, `export *` or default; ONE AsyncLocalStorage, a
 *     top-level const it does not export; no other top-level statement. So the
 *     store is unreachable from any other file, and the seam is the only door.
 * Planted controls: a production caller of the seam, a stray `.run`, an
 * options-built deps argument, an ALIASED door call, a NAMESPACE door call, an
 * `interactiveFetch` call, tool_import_rdf's old `deps` parameter put back, a
 * seamless tool handing the door a transport, EACH seam opened from its tool's
 * index and from inside its own file, the store exported and run by a handler,
 * `export { store }`, `export *`, `export default`, a second store, `.enterWith`
 * at module level and inside an accessor, a non-accessor function and a method
 * handler in a seam file, a deps door call in src/ and in scripts/, map_tile's
 * own text under another path, and in map_tile a second deps call, a built deps
 * object, a request-sourced `deps` and an exported intermediate function — each
 * found. Floors: all three
 * seams, ≥ 1 deps site PER SEAM (a walk that loses one tool's site is red even
 * when another gains one). Indexed: engineering/TRIPWIRES.md (own row), engineering/OUTBOUND_SPEC.md
 * §3 and §6.
 *
 * SITUATION: none — nothing is written; the work callbacks only report that
 * they ran.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import { getTldFromTipo } from '../../src/core/ontology/tld.ts';
import {
	NUMISDATA_ACQUISITION_TARGETS,
	withAcquisitionSeamForTests,
} from '../../tools/tool_numisdata_acquisition/server/lib/domain/targets.ts';
import { stripComments } from '../helpers/client_suite_census.ts';
import { REPO_ROOT, writePathSourceFiles } from '../helpers/write_path_corpus.ts';

async function outcomeOf(targets: Record<string, string>): Promise<string> {
	let ran = false;
	const result = await withAcquisitionSeamForTests(
		{ targets: targets as unknown as typeof NUMISDATA_ACQUISITION_TARGETS },
		async () => {
			ran = true;
			return 'ran';
		},
	).then(
		(value) => value,
		(error: unknown) => (error as { code?: string }).code ?? String(error),
	);
	if (result !== 'ran') expect(ran).toBe(false);
	return result;
}

describe('the acquisition seam is scratch-only', () => {
	test('S1 a seam naming dd128 (or any non-shipped, non-zz tipo) is refused before the work runs', async () => {
		expect(await outcomeOf({ ...NUMISDATA_ACQUISITION_TARGETS, object: 'dd128' })).toBe(
			'internal.invariant',
		);
		expect(await outcomeOf({ ...NUMISDATA_ACQUISITION_TARGETS, imageSection: 'test3' })).toBe(
			'internal.invariant',
		);
	});

	test('S2 shipped tipos, and zz scratch tipos, run the work', async () => {
		expect(await outcomeOf({ ...NUMISDATA_ACQUISITION_TARGETS })).toBe('ran');
		const scratch = Object.fromEntries(
			Object.keys(NUMISDATA_ACQUISITION_TARGETS).map((field, index) => [field, `zzsq${index + 1}`]),
		);
		expect(await outcomeOf(scratch)).toBe('ran');
	});

	test('S3 the shipped targets name no dd tipo (the census not-dd128 verdict)', () => {
		const tipos = Object.values(NUMISDATA_ACQUISITION_TARGETS);
		expect(tipos.length).toBeGreaterThan(0);
		expect(tipos.filter((tipo) => getTldFromTipo(tipo) === 'dd')).toEqual([]);
	});
});

// ── THE TRANSPORT OVERRIDE IS TEST-ONLY (S4–S8) ───────────────────────────────

/** The top-level arguments of the call whose `(` is at `open` (strings skipped). */
function callArguments(code: string, open: number): string[] {
	const args: string[] = [];
	let depth = 0;
	let start = open + 1;
	for (let i = open; i < code.length; i++) {
		const ch = code[i];
		if (ch === "'" || ch === '"' || ch === '`') {
			i = code.indexOf(ch, i + 1);
			if (i === -1) break;
			continue;
		}
		if (ch === '(' || ch === '[' || ch === '{') depth += 1;
		else if (ch === ')' || ch === ']' || ch === '}') {
			depth -= 1;
			if (depth === 0) {
				args.push(code.slice(start, i).trim());
				return args.filter((arg) => arg !== '');
			}
		} else if (ch === ',' && depth === 1) {
			args.push(code.slice(start, i).trim());
			start = i + 1;
		}
	}
	return args;
}

interface SeamCensus {
	seams: string[];
	/** Door-call deps sites per seam (its tool's files). */
	depsSites: Record<string, number>;
	/** Each seam file's RUNTIME exports, sorted. */
	seamFiles: Record<string, string[]>;
	violations: string[];
}

/** The harvesting door's deps-taking entries (src/core/harvest/harvest.ts). */
const DOOR_ENTRIES = ['harvestFetch', 'interactiveFetch'] as const;

/**
 * The callee spellings a file binds the door to: every named import or
 * destructured dynamic import of a door entry (alias included) and
 * `<ns>.<entry>` for every namespace import / whole-module dynamic import of a
 * harvest module.
 */
function doorCallees(code: string): string[] {
	const callees: string[] = [];
	const entry = DOOR_ENTRIES.join('|');
	// `import { harvestFetch as x, … } from …` / `const { harvestFetch: x } = await import(…)`
	for (const list of code.matchAll(
		/(?:import\s*(?:type\s*)?|const\s*)\{([^}]*)\}\s*(?:from|=\s*await\s+import\s*\()/g,
	)) {
		for (const spec of (list[1] as string).split(',')) {
			const found = new RegExp(`^\\s*(${entry})\\s*(?:(?:as|:)\\s*(\\w+))?\\s*$`).exec(spec);
			if (found !== null) callees.push(found[2] ?? (found[1] as string));
		}
	}
	// `import * as h from '…harvest…'` / `const h = await import('…harvest…')`
	for (const ns of code.matchAll(
		/(?:import\s*\*\s*as\s+(\w+)\s+from|const\s+(\w+)\s*=\s*await\s+import\s*\()\s*['"`][^'"`]*harvest[^'"`]*['"`]/g,
	)) {
		for (const name of DOOR_ENTRIES) callees.push(`${ns[1] ?? ns[2]}.${name}`);
	}
	return [...new Set(callees)];
}

/** The `(` offsets of every door call in `code`. */
function doorCalls(code: string): { callee: string; open: number }[] {
	const calls: { callee: string; open: number }[] = [];
	for (const callee of doorCallees(code)) {
		const spelled = callee.replace('.', '\\s*\\.\\s*');
		for (const call of code.matchAll(new RegExp(`(?<![\\w.])${spelled}\\s*\\(`, 'g'))) {
			calls.push({ callee, open: (call.index ?? 0) + call[0].length - 1 });
		}
	}
	return calls;
}

// ── The seam file and the exempt call site, read from the AST ─────────────────

type AstNode = { type: string; start: number; end: number; [key: string]: unknown };

/** A module's program. A parse failure THROWS: a file the census cannot read is not a clean one. */
function parseModule(file: string, code: string): AstNode {
	try {
		return parse(code, { sourceType: 'module', plugins: ['typescript'] })
			.program as unknown as AstNode;
	} catch (error) {
		throw new Error(`seam census: cannot parse ${file}: ${String(error)}`);
	}
}

const NOT_CODE = new Set(['loc', 'extra', 'leadingComments', 'trailingComments', 'innerComments']);

/** Every node under `node`, with its ancestors (outermost first). */
function* walk(
	node: unknown,
	ancestors: AstNode[] = [],
): Generator<{ node: AstNode; ancestors: AstNode[] }> {
	if (node === null || typeof node !== 'object') return;
	if (Array.isArray(node)) {
		for (const child of node) yield* walk(child, ancestors);
		return;
	}
	const current = node as AstNode;
	if (typeof current.type !== 'string') return;
	yield { node: current, ancestors };
	const inner = [...ancestors, current];
	for (const [key, child] of Object.entries(current)) {
		if (!NOT_CODE.has(key) && typeof child === 'object') yield* walk(child, inner);
	}
}

/** The innermost ancestor matching `test` (ancestors run outermost first). */
function lastOf(ancestors: AstNode[], test: (node: AstNode) => boolean): AstNode | undefined {
	for (let i = ancestors.length - 1; i >= 0; i--)
		if (test(ancestors[i] as AstNode)) return ancestors[i];
	return undefined;
}

const isNamed = (node: unknown, name?: string): boolean =>
	(node as AstNode | null)?.type === 'Identifier' &&
	(name === undefined || (node as { name: string }).name === name);
const nameOf = (node: unknown): string => (node as { name?: string }).name ?? '';
const isAlsConstruction = (node: AstNode): boolean =>
	node.type === 'NewExpression' && isNamed(node.callee, 'AsyncLocalStorage');

/** `Object.freeze({ key: 'literal', … })` — a frozen targets literal, nothing executable in it. */
function isFrozenLiteral(init: AstNode | null): boolean {
	if (init?.type !== 'CallExpression') return false;
	const callee = init.callee as AstNode;
	const args = init.arguments as AstNode[];
	return (
		callee.type === 'MemberExpression' &&
		isNamed(callee.object, 'Object') &&
		isNamed(callee.property, 'freeze') &&
		args.length === 1 &&
		args[0]?.type === 'ObjectExpression' &&
		(args[0].properties as AstNode[]).every(
			(property) =>
				property.type === 'ObjectProperty' && (property.value as AstNode).type === 'StringLiteral',
		)
	);
}

/** The field an accessor reads: its whole body is `return <store>.getStore()?.<field>[ ?? CONST];`. */
function accessorField(code: string, fn: AstNode, store: string): string | null {
	if ((fn.params as unknown[]).length !== 0) return null;
	const body = fn.body as AstNode;
	const text = code.slice(body.start, body.end).replace(/\s+/g, ' ');
	return (
		new RegExp(`^\\{ return ${store}\\.getStore\\(\\)\\?\\.(\\w+)(?: \\?\\? [A-Z_]+)?; \\}$`).exec(
			text,
		)?.[1] ?? null
	);
}

interface SeamFileLaw {
	store: string | undefined;
	/** Accessor name → the store field it reads. */
	accessors: Map<string, string>;
	/** The file's RUNTIME exports (types excluded), sorted. */
	exports: string[];
	violations: string[];
}

/** One top-level statement of a seam file: what it exports, or why it may not stand there. */
function seamStatement(
	file: string,
	code: string,
	statement: AstNode,
	name: string,
	law: SeamFileLaw,
): void {
	const kind = statement.type;
	if (kind === 'ImportDeclaration') {
		const from = (statement.source as { value: string }).value;
		const plain = (statement.specifiers as AstNode[]).every(
			(spec) =>
				spec.type === 'ImportSpecifier' &&
				nameOf(spec.imported) === nameOf(spec.local) &&
				nameOf(spec.local) === 'AsyncLocalStorage',
		);
		if (/^(node:)?async_hooks$/.test(from) && !plain)
			law.violations.push(`${file}: async_hooks imported other than as { AsyncLocalStorage }`);
		return;
	}
	if (kind === 'TSInterfaceDeclaration' || kind === 'TSTypeAliasDeclaration') return;
	if (kind === 'VariableDeclaration') {
		const [declarator, ...more] = statement.declarations as AstNode[];
		const init = (declarator?.init as AstNode | null) ?? null;
		const isStore =
			statement.kind === 'const' &&
			more.length === 0 &&
			init !== null &&
			isAlsConstruction(init) &&
			nameOf(declarator?.id) === law.store;
		if (isStore) return;
		law.violations.push(`${file}: a top-level ${kind} beside the seam`);
		return;
	}
	if (kind === 'ExportNamedDeclaration') {
		exportedDeclaration(file, code, statement, name, law);
		return;
	}
	law.violations.push(`${file}: a top-level ${kind} beside the seam`);
}

/** An `export …` of a seam file: the seam, an accessor or a frozen targets literal — nothing else. */
function exportedDeclaration(
	file: string,
	code: string,
	statement: AstNode,
	name: string,
	law: SeamFileLaw,
): void {
	const declaration = statement.declaration as AstNode | null;
	if (statement.exportKind === 'type' || declaration?.type.startsWith('TS') === true) return;
	if (declaration === null) {
		law.violations.push(`${file}: an export list — a seam file exports only its declarations`);
		return;
	}
	if (declaration.type === 'FunctionDeclaration') {
		const fn = nameOf(declaration.id);
		law.exports.push(fn);
		if (fn === name) return;
		const field = law.store === undefined ? null : accessorField(code, declaration, law.store);
		if (field === null) law.violations.push(`${file}: export ${fn} is not a store accessor`);
		else law.accessors.set(fn, field);
		return;
	}
	if (declaration.type === 'VariableDeclaration') {
		for (const declarator of declaration.declarations as AstNode[]) {
			const id = nameOf(declarator.id);
			law.exports.push(id);
			const init = (declarator.init as AstNode | null) ?? null;
			if (init !== null && isAlsConstruction(init))
				law.violations.push(`${file}: exports the store ${id}`);
			else if (!isFrozenLiteral(init))
				law.violations.push(`${file}: export ${id} is not a frozen targets literal`);
		}
		return;
	}
	law.violations.push(`${file}: export of a ${declaration.type}`);
}

/** The first top-level `const x = new AsyncLocalStorage…`: the seam's store. */
function storeBinding(body: AstNode[]): string | undefined {
	for (const statement of body) {
		if (statement.type !== 'VariableDeclaration') continue;
		const declarator = (statement.declarations as AstNode[])[0];
		const init = (declarator?.init as AstNode | null) ?? null;
		if (init !== null && isAlsConstruction(init)) return nameOf(declarator?.id);
	}
	return undefined;
}

/**
 * S5 + S8 — the seam's file, read from its AST: its RUNTIME exports are only the seam
 * function, store accessors and frozen targets literals (no export list, `export *` or
 * default); it constructs exactly ONE AsyncLocalStorage, a top-level const it does not
 * export; and every use of that binding is `.run(` inside the seam or `.getStore(` inside an
 * accessor — so no other file can reach the store, and no code in this one can open it.
 */
function seamFileLaw(file: string, code: string, name: string): SeamFileLaw {
	const program = parseModule(file, code);
	const law: SeamFileLaw = { store: undefined, accessors: new Map(), exports: [], violations: [] };
	const constructions = [...walk(program)].filter(({ node }) => isAlsConstruction(node)).length;
	if (constructions !== 1)
		law.violations.push(`${file}: ${constructions} AsyncLocalStorage constructions (exactly one)`);
	const body = program.body as AstNode[];
	// the store first (accessors are judged against it), then every statement in order
	law.store = storeBinding(body);
	for (const statement of body) seamStatement(file, code, statement, name, law);
	if (law.store === undefined) {
		law.violations.push(`${file}: ${name} has no AsyncLocalStorage store`);
		return law;
	}
	law.violations.push(...storeUses(file, program, name, law));
	law.exports.sort();
	return law;
}

/** Every use of the store binding: `.run(` inside the seam, `.getStore(` inside an accessor. */
function storeUses(file: string, program: AstNode, name: string, law: SeamFileLaw): string[] {
	const violations: string[] = [];
	let runs = 0;
	for (const { node, ancestors } of walk(program)) {
		if (!isNamed(node, law.store)) continue;
		const parent = ancestors.at(-1);
		if (parent?.type === 'VariableDeclarator' && parent.id === node) continue;
		const member = parent?.type === 'MemberExpression' && parent.object === node;
		const method = member ? nameOf(parent?.property) : '';
		const called = member && ancestors.at(-2)?.type === 'CallExpression';
		const inside = lastOf(ancestors, (up) => up.type === 'FunctionDeclaration');
		const owner = inside === undefined ? '' : nameOf(inside.id);
		if (called && method === 'run' && owner === name) runs += 1;
		else if (!(called && method === 'getStore' && law.accessors.has(owner)))
			violations.push(
				`${file}: ${law.store} used outside the seam and its accessors (${method === '' ? 'as a value' : `.${method}`} in ${owner === '' ? 'the module' : owner})`,
			);
	}
	if (runs === 0) violations.push(`${file}: ${name} never runs ${law.store}`);
	return [...new Set(violations)];
}

/**
 * The ONE door call carrying deps outside a seam-owning tool (capped by the engine test). Its
 * deps argument is traced through the file's AST back to `source()`: a parameter of `fn` whose
 * every caller passes either that call, its own such parameter, or a local const initialised by
 * it — so the exemption covers one call site and one provenance, not a file.
 */
interface DepsExemption {
	readonly file: string;
	readonly fn: string;
	readonly source: string;
	readonly reason: string;
}

const S7_EXEMPT: readonly DepsExemption[] = [
	{
		file: 'src/core/api/map_tile.ts',
		fn: 'askProvider',
		source: 'relayDeps',
		reason:
			'the interactive relay: its deps are relayDeps(), which reads ONLY geoServiceSeams() — the geo seams scope (OUTBOUND_SPEC §3.2), gated by ssrf_one_guard_tripwire',
	},
];

const FUNCTION_TYPES = new Set([
	'FunctionDeclaration',
	'FunctionExpression',
	'ArrowFunctionExpression',
]);

/** The function declarations of a module by name. */
function declaredFunctions(program: AstNode): Map<string, AstNode> {
	const functions = new Map<string, AstNode>();
	for (const { node } of walk(program))
		if (node.type === 'FunctionDeclaration') functions.set(nameOf(node.id), node);
	return functions;
}

const paramNames = (fn: AstNode): string[] =>
	(fn.params as AstNode[]).map((param) => nameOf(param));

/** Why `value` (an argument inside `ancestors`) is not `source()` by provenance, or null. */
function provenanceOf(
	value: AstNode,
	ancestors: AstNode[],
	row: DepsExemption,
	ctx: { program: AstNode; functions: Map<string, AstNode>; depth: number },
): string | null {
	if (value.type === 'CallExpression' && isNamed(value.callee, row.source))
		return (value.arguments as unknown[]).length === 0 ? null : `${row.source}() takes arguments`;
	if (value.type !== 'Identifier') return `a ${value.type}, not ${row.source}()`;
	const local = nameOf(value);
	const enclosing = lastOf(ancestors, (up) => FUNCTION_TYPES.has(up.type));
	if (enclosing === undefined) return `${local} at module level`;
	if (enclosing.type !== 'FunctionDeclaration') {
		if (paramNames(enclosing).includes(local)) return `${local} is a closure parameter`;
	}
	const owner = lastOf(ancestors, (up) => up.type === 'FunctionDeclaration');
	if (owner === undefined) return `${local} outside a function declaration`;
	if (paramNames(owner).includes(local)) return traceParameter(nameOf(owner.id), local, row, ctx);
	const bound = [...walk(owner.body)].filter(
		({ node }) => node.type === 'VariableDeclarator' && isNamed(node.id, local),
	);
	const init = (bound[0]?.node.init as AstNode | null) ?? null;
	if (bound.length !== 1 || init === null) return `${local} is not one local binding`;
	const kind = bound[0]?.ancestors.at(-1)?.kind;
	if (kind !== 'const') return `${local} is not a const`;
	return provenanceOf(init, bound[0]?.ancestors ?? [], row, ctx);
}

/** Every call of `fnName` passes `source()` by provenance at `param`'s position; `fnName` never escapes. */
function traceParameter(
	fnName: string,
	param: string,
	row: DepsExemption,
	ctx: { program: AstNode; functions: Map<string, AstNode>; depth: number },
): string | null {
	if (ctx.depth > 6) return `${fnName}: provenance deeper than 6 calls`;
	const fn = ctx.functions.get(fnName);
	if (fn === undefined) return `${fnName} is not declared here`;
	const index = paramNames(fn).indexOf(param);
	let calls = 0;
	for (const { node, ancestors } of walk(ctx.program)) {
		if (!isNamed(node, fnName) || node === fn.id) continue;
		const parent = ancestors.at(-1);
		if (parent?.type === 'ExportNamedDeclaration' || parent?.type === 'ExportSpecifier')
			return `${fnName} is exported`;
		if (parent?.type !== 'CallExpression' || parent.callee !== node)
			return `${fnName} escapes as a value`;
		calls += 1;
		const arg = (parent.arguments as AstNode[])[index];
		if (arg === undefined) return `${fnName} called without ${param}`;
		const why = provenanceOf(arg, [...ancestors, parent], row, { ...ctx, depth: ctx.depth + 1 });
		if (why !== null) return `${fnName}(…${param}): ${why}`;
	}
	if (ancestorsExport(ctx.program, fn)) return `${fnName} is exported`;
	return calls === 0 ? `${fnName} is never called` : null;
}

/** Whether a function declaration sits under an `export`. */
function ancestorsExport(program: AstNode, fn: AstNode): boolean {
	for (const { node, ancestors } of walk(program))
		if (node === fn) return ancestors.some((up) => up.type.startsWith('Export'));
	return false;
}

/** S7 on the exempt file: exactly ONE deps-carrying door call, inside `row.fn`, deps by provenance. */
function exemptCallSite(row: DepsExemption, code: string): string[] {
	const program = parseModule(row.file, code);
	const functions = declaredFunctions(program);
	const callees = new Set(doorCallees(code));
	const carrying = [...walk(program)].filter(
		({ node }) =>
			node.type === 'CallExpression' &&
			callees.has(code.slice((node.callee as AstNode).start, (node.callee as AstNode).end)) &&
			(node.arguments as unknown[]).length >= 2,
	);
	if (carrying.length !== 1)
		return [
			`${row.file}: ${carrying.length} deps-carrying door calls (the exemption is ONE call site)`,
		];
	const [{ node: call, ancestors }] = carrying as [{ node: AstNode; ancestors: AstNode[] }];
	const owner = lastOf(ancestors, (up) => up.type === 'FunctionDeclaration');
	if (owner === undefined || nameOf(owner.id) !== row.fn)
		return [`${row.file}: the deps-carrying door call is not in ${row.fn}`];
	const deps = (call.arguments as AstNode[])[1] as AstNode;
	const why = provenanceOf(deps, [...ancestors, call], row, { program, functions, depth: 0 });
	return why === null ? [] : [`${row.file}: ${row.fn}'s door deps are not ${row.source}(): ${why}`];
}

/** S4–S8 over `{path: source}`: the test seams, the deps sites, every violation. */
function seamCensus(sources: Record<string, string>): SeamCensus {
	const violations: string[] = [];
	const seams: string[] = [];
	const depsSites: Record<string, number> = {};
	const seamFiles: Record<string, string[]> = {};
	for (const [file, code] of Object.entries(sources)) {
		for (const seam of code.matchAll(/export async function (with\w*SeamForTests)\b/g)) {
			const name = seam[1] as string;
			seams.push(name);
			depsSites[name] = 0;
			// S4 — no other production file names it, not even in a comment; its own file only
			// at the declaration (comments stripped)
			const spelled = new RegExp(`\\b${name}\\b`, 'g');
			for (const [other, otherCode] of Object.entries(sources)) {
				if (other !== file && spelled.test(otherCode))
					violations.push(`${other}: names the test seam ${name}`);
				spelled.lastIndex = 0;
			}
			const own = [...stripComments(code).matchAll(spelled)].length;
			if (own !== 1)
				violations.push(
					`${file}: names the test seam ${name} outside its declaration (${own - 1})`,
				);
			// S5 + S8 — the seam file, from its AST
			const law = seamFileLaw(file, code, name);
			seamFiles[file] = law.exports;
			violations.push(...law.violations);
			// S6 — every door-call deps argument of the tool is that seam's `harvest` accessor
			const tool = file.split('/').slice(0, 2).join('/');
			for (const [site, siteCode] of Object.entries(sources)) {
				if (!site.startsWith(`${tool}/`)) continue;
				for (const { callee, open } of doorCalls(siteCode)) {
					const args = callArguments(siteCode, open);
					if (args.length < 2) continue;
					depsSites[name] = (depsSites[name] ?? 0) + 1;
					const accessor = /^(\w+)\(\)$/.exec(args[1] as string)?.[1] ?? '';
					if (law.accessors.get(accessor) !== 'harvest')
						violations.push(`${site}: ${callee} deps '${args[1]}' is not the seam store`);
				}
			}
		}
	}
	// S7 — a door call carrying a deps argument ANYWHERE in the engine corpus (src/, tools/,
	// scripts/) sits in a tool that OWNS a seam (whose S6 walk then judges it) or is the ONE
	// exempt call site, traced: nothing else has a lawful way to hand the door a transport
	const seamTools = new Set(
		Object.entries(sources)
			.filter(([, code]) => /export async function with\w*SeamForTests\b/.test(code))
			.map(([file]) => file.split('/').slice(0, 2).join('/')),
	);
	for (const [site, siteCode] of Object.entries(sources)) {
		if (site.startsWith('tools/') && seamTools.has(site.split('/').slice(0, 2).join('/'))) continue;
		const row = S7_EXEMPT.find((exempt) => exempt.file === site);
		if (row !== undefined) {
			violations.push(...exemptCallSite(row, siteCode));
			continue;
		}
		for (const { callee, open } of doorCalls(siteCode)) {
			if (callArguments(siteCode, open).length >= 2)
				violations.push(`${site}: ${callee} carries a deps argument outside a seam-owning tool`);
		}
	}
	return { seams: seams.sort(), depsSites, seamFiles, violations };
}

function productionSources(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const file of writePathSourceFiles())
		out[file] = readFileSync(join(REPO_ROOT, file), 'utf8');
	return out;
}

describe('the harvesting transport override reaches the engine only through a test seam', () => {
	test('S4–S8 the engine: every seam test-only and alone in its file, every deps argument the seam store, no deps outside a seam tool', () => {
		const census = seamCensus(productionSources());
		expect(census.seams).toEqual(
			expect.arrayContaining([
				'withAcquisitionSeamForTests',
				'withBibliographySeamForTests',
				'withImportRdfSeamForTests',
			]),
		);
		// FLOOR, per seam (shrink-only): each tool's door call is found by its own walk
		expect(census.depsSites.withAcquisitionSeamForTests).toBeGreaterThanOrEqual(1);
		expect(census.depsSites.withBibliographySeamForTests).toBeGreaterThanOrEqual(1);
		expect(census.depsSites.withImportRdfSeamForTests).toBeGreaterThanOrEqual(1);
		expect(census.violations).toEqual([]);
		// S8 measured: each seam file's RUNTIME exports, exactly
		expect(census.seamFiles).toEqual({
			'tools/tool_bibliography_acquisition/server/lib/domain/targets.ts': [
				'BIBLIOGRAPHY_ACQUISITION_TARGETS',
				'bibliographyHarvestDeps',
				'bibliographyTargets',
				'withBibliographySeamForTests',
			],
			'tools/tool_import_rdf/server/rdf_seam.ts': ['rdfHarvestDeps', 'withImportRdfSeamForTests'],
			'tools/tool_numisdata_acquisition/server/lib/domain/targets.ts': [
				'NUMISDATA_ACQUISITION_TARGETS',
				'acquisitionHarvestDeps',
				'acquisitionTargets',
				'withAcquisitionSeamForTests',
			],
		});
		// S7: ONE exempt call site (a second row is red until the spec and its trace are updated
		// with it), whose provenance source reads ONLY the geo seams scope
		expect(S7_EXEMPT.map((row) => `${row.file}#${row.fn}<-${row.source}()`)).toEqual([
			'src/core/api/map_tile.ts#askProvider<-relayDeps()',
		]);
		const relayFile = 'src/core/api/map_tile.ts';
		const relay = declaredFunctions(
			parseModule(relayFile, productionSources()[relayFile] ?? ''),
		).get('relayDeps');
		expect(relay).toBeDefined();
		const called = [...walk(relay?.body)]
			.filter(({ node }) => node.type === 'CallExpression')
			.map(({ node }) => {
				const callee = node.callee as AstNode;
				return nameOf(callee.type === 'MemberExpression' ? callee.property : callee);
			});
		expect(called.sort()).toEqual(['geoServiceSeams', 'keys']);
	});

	test('planted controls (S4, S8): each seam opened from its own tool index or from inside its own file, and a seam file holding more than the seam', () => {
		const sources = productionSources();
		const SEAMS = [
			[
				'withAcquisitionSeamForTests',
				'tools/tool_numisdata_acquisition/server/lib/domain/targets.ts',
				'tools/tool_numisdata_acquisition/server/index.ts',
			],
			[
				'withBibliographySeamForTests',
				'tools/tool_bibliography_acquisition/server/lib/domain/targets.ts',
				'tools/tool_bibliography_acquisition/server/index.ts',
			],
			[
				'withImportRdfSeamForTests',
				'tools/tool_import_rdf/server/rdf_seam.ts',
				'tools/tool_import_rdf/server/index.ts',
			],
		] as const;
		for (const [name, seamFile, index] of SEAMS) {
			expect(sources[seamFile]).toContain(`export async function ${name}`); // FLOOR
			const handler = `\nexport const run = (context) => ${name}({ harvest: context.options.harvest }, work);\n`;
			const fromIndex = seamCensus({ ...sources, [index]: `${sources[index]}${handler}` });
			expect(fromIndex.violations).toEqual([`${index}: names the test seam ${name}`]);
			const fromOwnFile = seamCensus({ ...sources, [seamFile]: `${sources[seamFile]}${handler}` });
			expect(fromOwnFile.violations).toEqual([
				`${seamFile}: names the test seam ${name} outside its declaration (1)`,
				`${seamFile}: export run is not a frozen targets literal`,
			]);
		}
		// the store reached from outside (review of 150667ebd6 S2 #1): exported, then run by a handler
		const numisSeam = 'tools/tool_numisdata_acquisition/server/lib/domain/targets.ts';
		const numisIndex = 'tools/tool_numisdata_acquisition/server/index.ts';
		const storeDecl = 'const acquisitionSeam = new AsyncLocalStorage<AcquisitionSeam>();';
		expect(sources[numisSeam]).toContain(storeDecl); // FLOOR
		const exported = seamCensus({
			...sources,
			[numisSeam]: (sources[numisSeam] as string).replace(storeDecl, `export ${storeDecl}`),
			[numisIndex]: `${sources[numisIndex]}\nimport { acquisitionSeam as s } from './lib/domain/targets.ts';\nexport const open = async (context, work) => await s.run({ targets: context.options.targets, harvest: context.options.harvest }, work);\n`,
		});
		expect(exported.violations).toEqual([
			`${numisSeam}: exports the store acquisitionSeam`,
			// an exported store is no seam store at all: the accessors and the door call fall with it
			`${numisSeam}: export acquisitionTargets is not a store accessor`,
			`${numisSeam}: export acquisitionHarvestDeps is not a store accessor`,
			`${numisSeam}: withAcquisitionSeamForTests has no AsyncLocalStorage store`,
			`${numisIndex}: harvestFetch deps 'acquisitionHarvestDeps()' is not the seam store`,
		]);
		const plant = (tail: string) =>
			seamCensus({ ...sources, [numisSeam]: `${sources[numisSeam]}\n${tail}\n` }).violations;
		expect(plant('export { acquisitionSeam };')).toEqual([
			`${numisSeam}: an export list — a seam file exports only its declarations`,
			`${numisSeam}: acquisitionSeam used outside the seam and its accessors (as a value in the module)`,
		]);
		expect(plant("export * from './lot.ts';")).toEqual([
			`${numisSeam}: a top-level ExportAllDeclaration beside the seam`,
		]);
		expect(plant('export default acquisitionSeam;')).toEqual([
			`${numisSeam}: a top-level ExportDefaultDeclaration beside the seam`,
			`${numisSeam}: acquisitionSeam used outside the seam and its accessors (as a value in the module)`,
		]);
		expect(plant('const second = new AsyncLocalStorage<AcquisitionSeam>();')).toEqual([
			`${numisSeam}: 2 AsyncLocalStorage constructions (exactly one)`,
			`${numisSeam}: a top-level VariableDeclaration beside the seam`,
		]);
		expect(plant('acquisitionSeam.enterWith({ targets: NUMISDATA_ACQUISITION_TARGETS });')).toEqual(
			[
				`${numisSeam}: a top-level ExpressionStatement beside the seam`,
				`${numisSeam}: acquisitionSeam used outside the seam and its accessors (.enterWith in the module)`,
			],
		);
		// .enterWith / a stray .run INSIDE an accessor or the seam's sibling function
		const rdfSeam = 'tools/tool_import_rdf/server/rdf_seam.ts';
		const accessorBody = 'return importRdfSeam.getStore()?.harvest;';
		expect(sources[rdfSeam]).toContain(accessorBody); // FLOOR
		const entered = seamCensus({
			...sources,
			[rdfSeam]: (sources[rdfSeam] as string).replace(
				accessorBody,
				`importRdfSeam.enterWith({}); ${accessorBody}`,
			),
		});
		expect(entered.violations).toEqual([
			`${rdfSeam}: export rdfHarvestDeps is not a store accessor`,
			`${rdfSeam}: importRdfSeam used outside the seam and its accessors (.enterWith in rdfHarvestDeps)`,
			`${rdfSeam}: importRdfSeam used outside the seam and its accessors (.getStore in rdfHarvestDeps)`,
			"tools/tool_import_rdf/server/index.ts: harvestFetch deps 'rdfHarvestDeps()' is not the seam store",
		]);
		// a function that is not an accessor, a method-shorthand handler
		const shaped = seamCensus({
			...sources,
			[rdfSeam]: `${sources[rdfSeam]}\nexport function pick(options) { return options.harvest; }\nexport const tool = { handle(context) { return context; } };\n`,
		});
		expect(shaped.violations).toEqual([
			`${rdfSeam}: export pick is not a store accessor`,
			`${rdfSeam}: export tool is not a frozen targets literal`,
		]);
		// comments naming the seam stay lawful in its own file
		const commented = seamCensus({
			...sources,
			[rdfSeam]: `${sources[rdfSeam]}\n// withImportRdfSeamForTests({ harvest }, work)\n`,
		});
		expect(commented.violations).toEqual([]);
	});

	test('planted controls (S7 over src/ and scripts/): a core handler and a script handing the door a transport', () => {
		const sources = productionSources();
		const core = 'src/core/api/planted.ts';
		const script = 'scripts/planted.ts';
		const plant = [
			"import { harvestFetch } from '../harvest/harvest.ts';",
			'await harvestFetch(request, depsFromOptions);',
			'await harvestFetch(request);',
		].join('\n');
		const census = seamCensus({ ...sources, [core]: plant, [script]: plant });
		expect(census.violations).toEqual([
			`${core}: harvestFetch carries a deps argument outside a seam-owning tool`,
			`${script}: harvestFetch carries a deps argument outside a seam-owning tool`,
		]);
		// the exemption is by FILE: map_tile's own text under another path is judged
		const copy = 'src/core/api/relay_copy.ts';
		const copied = seamCensus({ ...sources, [copy]: sources['src/core/api/map_tile.ts'] ?? '' });
		expect(copied.violations).toEqual([
			`${copy}: interactiveFetch carries a deps argument outside a seam-owning tool`,
		]);
		// …and within map_tile the exemption is ONE call site with ONE provenance
		const relay = 'src/core/api/map_tile.ts';
		const relaySource = sources[relay] as string;
		const doorDeps =
			'relayRequest(resolved, upstream, terms, context.userId, stale?.validators ?? null),\n\t\t\tdeps,';
		for (const spelled of [doorDeps, 'const deps = relayDeps();', 'async function fetchTile(']) {
			expect(relaySource).toContain(spelled); // FLOOR: the plants below edit real text
		}
		const planted = (text: string) => seamCensus({ ...sources, [relay]: text }).violations;
		expect(
			planted(
				`${relaySource}\nasync function more(request) { return await interactiveFetch(request, { hop }); }\n`,
			),
		).toEqual([`${relay}: 2 deps-carrying door calls (the exemption is ONE call site)`]);
		expect(
			planted(relaySource.replace(doorDeps, doorDeps.replace('deps,', '{ ...deps, hop },'))),
		).toEqual([
			`${relay}: askProvider's door deps are not relayDeps(): a ObjectExpression, not relayDeps()`,
		]);
		expect(
			planted(
				relaySource.replace('const deps = relayDeps();', 'const deps = context.options.deps;'),
			),
		).toEqual([
			`${relay}: askProvider's door deps are not relayDeps(): askProvider(…deps): fetchTile(…deps): a MemberExpression, not relayDeps()`,
		]);
		expect(
			planted(relaySource.replace('async function fetchTile(', 'export async function fetchTile(')),
		).toEqual([
			`${relay}: askProvider's door deps are not relayDeps(): askProvider(…deps): fetchTile is exported`,
		]);
	});

	test('planted controls: an aliased, a namespace and an interactiveFetch door call are found', () => {
		const sources = productionSources();
		const bib = 'tools/tool_bibliography_acquisition/server/index.ts';
		const numis = 'tools/tool_numisdata_acquisition/server/planted.ts';
		const aliased = (sources[bib] as string)
			.replace(
				"import { harvestFetch } from '../../../src/core/harvest/harvest.ts';",
				"import { harvestFetch as fetchVia } from '../../../src/core/harvest/harvest.ts';",
			)
			.replace('await harvestFetch(', 'await fetchVia(')
			.replace('bibliographyHarvestDeps(),', 'context.options.harvest,');
		expect(aliased).toContain('fetchVia(');
		const census = seamCensus({
			...sources,
			[bib]: aliased,
			[numis]: [
				"import * as door from '../../../src/core/harvest/harvest.ts';",
				"const { interactiveFetch: live } = await import('../../../src/core/harvest/harvest.ts');",
				'await door.harvestFetch(request, context.options.harvest);',
				'await live(request, context.options.harvest);',
			].join('\n'),
		});
		expect(census.violations).toEqual(
			expect.arrayContaining([
				`${bib}: fetchVia deps 'context.options.harvest' is not the seam store`,
				`${numis}: door.harvestFetch deps 'context.options.harvest' is not the seam store`,
				`${numis}: live deps 'context.options.harvest' is not the seam store`,
			]),
		);
	});

	test('planted controls (tool_import_rdf, S7): the old deps parameter back, a tool with no seam handing the door a transport', () => {
		const sources = productionSources();
		const rdf = 'tools/tool_import_rdf/server/index.ts';
		const upload = 'tools/tool_upload/server/planted.ts';
		expect(sources[rdf]).toContain('harvestFetch(rdfRequest(url, accepted), rdfHarvestDeps())'); // FLOOR
		const census = seamCensus({
			...sources,
			[rdf]: (sources[rdf] as string).replace(
				'harvestFetch(rdfRequest(url, accepted), rdfHarvestDeps())',
				'harvestFetch(rdfRequest(url, accepted), deps)',
			),
			[upload]: [
				"import { harvestFetch } from '../../../src/core/harvest/harvest.ts';",
				'await harvestFetch(request, { hop });',
				'await harvestFetch(request);',
			].join('\n'),
		});
		expect(census.violations).toEqual(
			expect.arrayContaining([
				`${rdf}: harvestFetch deps 'deps' is not the seam store`,
				`${upload}: harvestFetch carries a deps argument outside a seam-owning tool`,
			]),
		);
		// the one-argument call (no deps) is lawful anywhere
		expect(census.violations.filter((line) => line.startsWith(upload))).toHaveLength(1);
	});

	test('planted controls: a production caller, a stray run, an options-built deps argument', () => {
		const sources = productionSources();
		const seamFile = 'tools/tool_bibliography_acquisition/server/lib/domain/targets.ts';
		const indexFile = 'tools/tool_bibliography_acquisition/server/index.ts';
		const planted = {
			...sources,
			'tools/tool_bibliography_acquisition/server/planted.ts':
				"import { withBibliographySeamForTests } from './lib/domain/targets.ts';\nawait withBibliographySeamForTests(context.options.seam, run);",
			[seamFile]: `${sources[seamFile]}\nexport function leak(seam, work) { return bibliographySeam.run(seam, work); }`,
			[indexFile]: (sources[indexFile] as string).replace(
				'bibliographyHarvestDeps(),',
				'context.options.harvest,',
			),
		};
		const { violations } = seamCensus(planted);
		expect(violations).toEqual(
			expect.arrayContaining([
				'tools/tool_bibliography_acquisition/server/planted.ts: names the test seam withBibliographySeamForTests',
				`${seamFile}: export leak is not a store accessor`,
				`${seamFile}: bibliographySeam used outside the seam and its accessors (.run in leak)`,
				`${indexFile}: harvestFetch deps 'context.options.harvest' is not the seam store`,
			]),
		);
	});
});
