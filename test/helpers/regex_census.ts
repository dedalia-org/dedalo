/**
 * REGEX CENSUS — every regular expression the server tree compiles, found by
 * AST (comments and strings are not code), for the ReDoS lint
 * (test/unit/redos_lint_tripwire.test.ts, RC deep audit W3 / the G2 class).
 *
 * What counts as a regex SITE:
 *  - a regex literal `/…/flags`;
 *  - `new RegExp(pattern, flags)` / `RegExp(pattern, flags)`.
 *
 * A constructed pattern is CONSTANT-FOLDED when every part of it is known at
 * build time: string / template / `String.raw` literals, `+` concatenation,
 * `const` identifiers of the same file whose initialiser folds (recursively),
 * `<regexLiteralConst>.source`, `String.fromCharCode(<number>)` and
 * `[<foldable>, …].join(<foldable>)`. A folded site is checked exactly like a
 * literal. A site that does not fold (its pattern depends on a runtime value or
 * an import) is DYNAMIC: the static checker cannot see it, so the lint holds it
 * to a named exemption with a timing proof.
 *
 * Pure: reads files, never imports them.
 */

import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { parse } from '@babel/parser';
import { Glob } from 'bun';

/** The server tree the lint covers (the remediation plan's scope). */
export const REGEX_SCAN_GLOBS = ['src/**/*.ts', 'tools/*/server/**/*.ts'] as const;

export interface StaticRegexSite {
	readonly file: string;
	readonly line: number;
	readonly source: string;
	readonly flags: string;
	readonly kind: 'literal' | 'folded';
}

export interface DynamicRegexSite {
	readonly file: string;
	readonly line: number;
	/** The construction as written (`new RegExp(…)`, whitespace collapsed): the site's identity. */
	readonly expression: string;
}

export interface RegexCensus {
	readonly statics: StaticRegexSite[];
	readonly dynamics: DynamicRegexSite[];
}

// biome-ignore lint/suspicious/noExplicitAny: a babel AST node, walked generically.
type Node = any;

const NOT_FOLDABLE = Symbol('not-foldable');
type Folded = string | typeof NOT_FOLDABLE;

/** Every `const NAME = init` of a file (name → init node; a reused name is ambiguous → null). */
function constInitialisers(program: Node): Map<string, Node | null> {
	const inits = new Map<string, Node | null>();
	walk(program, (node) => {
		if (node.type !== 'VariableDeclaration' || node.kind !== 'const') return;
		for (const declarator of node.declarations) {
			if (declarator.id?.type !== 'Identifier' || declarator.init == null) continue;
			const name = declarator.id.name as string;
			inits.set(name, inits.has(name) ? null : declarator.init);
		}
	});
	return inits;
}

/** Depth-first walk over every AST node (skipping location bookkeeping). */
function walk(node: Node, visit: (node: Node) => void): void {
	const stack: Node[] = [node];
	while (stack.length > 0) {
		const current = stack.pop();
		if (current === null || typeof current !== 'object') continue;
		if (Array.isArray(current)) {
			for (const child of current) stack.push(child);
			continue;
		}
		if (typeof current.type === 'string') visit(current);
		for (const key of Object.keys(current)) {
			if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra') continue;
			const child = current[key];
			if (child !== null && typeof child === 'object') stack.push(child);
		}
	}
}

/** The folder of one file: resolves a pattern/flags expression to its string, or NOT_FOLDABLE. */
class Folder {
	private readonly resolving = new Set<string>();
	constructor(
		private readonly inits: Map<string, Node | null>,
		/** local name → the folder of the module it is imported from + its exported name. */
		private readonly imports: Map<
			string,
			() => { folder: Folder; name: string } | null
		> = new Map(),
	) {}

	fold(node: Node): Folded {
		switch (node?.type) {
			case 'StringLiteral':
				return node.value;
			case 'TemplateLiteral':
				return this.foldTemplate(node.quasis, node.expressions, 'cooked');
			case 'TaggedTemplateExpression':
				return this.foldTagged(node);
			case 'BinaryExpression':
				return node.operator === '+' ? this.concat([node.left, node.right]) : NOT_FOLDABLE;
			case 'Identifier':
				return this.foldIdentifier(node.name);
			case 'MemberExpression':
				return this.foldMember(node);
			case 'CallExpression':
				return this.foldCall(node);
			case 'TSAsExpression':
			case 'TSSatisfiesExpression':
			case 'TSNonNullExpression':
				return this.fold(node.expression);
			default:
				return NOT_FOLDABLE;
		}
	}

	private concat(parts: readonly Node[]): Folded {
		let out = '';
		for (const part of parts) {
			const value = this.fold(part);
			if (value === NOT_FOLDABLE) return NOT_FOLDABLE;
			out += value;
		}
		return out;
	}

	private foldTemplate(quasis: Node[], expressions: Node[], form: 'cooked' | 'raw'): Folded {
		let out = '';
		for (let index = 0; index < quasis.length; index += 1) {
			out += quasis[index].value[form];
			if (index >= expressions.length) continue;
			const value = this.fold(expressions[index]);
			if (value === NOT_FOLDABLE) return NOT_FOLDABLE;
			out += value;
		}
		return out;
	}

	private foldTagged(node: Node): Folded {
		const tag = node.tag;
		const isRaw =
			tag?.type === 'MemberExpression' &&
			tag.object?.name === 'String' &&
			tag.property?.name === 'raw';
		return isRaw
			? this.foldTemplate(node.quasi.quasis, node.quasi.expressions, 'raw')
			: NOT_FOLDABLE;
	}

	foldIdentifier(name: string): Folded {
		const init = this.inits.get(name);
		if (init === undefined) return this.foldImported(name);
		if (init === null || this.resolving.has(name)) return NOT_FOLDABLE;
		this.resolving.add(name);
		try {
			return this.fold(init);
		} finally {
			this.resolving.delete(name);
		}
	}

	/** An identifier imported from a relative module: folded in THAT module. */
	private foldImported(name: string): Folded {
		const target = this.imports.get(name)?.();
		return target == null ? NOT_FOLDABLE : target.folder.foldIdentifier(target.name);
	}

	/** `<const regex literal>.source` */
	private foldMember(node: Node): Folded {
		if (node.computed || node.property?.name !== 'source') return NOT_FOLDABLE;
		if (node.object?.type === 'RegExpLiteral') return node.object.pattern;
		if (node.object?.type !== 'Identifier') return NOT_FOLDABLE;
		const init = this.inits.get(node.object.name);
		return init?.type === 'RegExpLiteral' ? init.pattern : NOT_FOLDABLE;
		// (an imported regex's .source is not followed: rare, and stays dynamic)
	}

	/** `String.fromCharCode(n)` and `[…].join(sep)`. */
	private foldCall(node: Node): Folded {
		const callee = node.callee;
		if (callee?.type !== 'MemberExpression' || callee.computed) return NOT_FOLDABLE;
		if (callee.object?.name === 'String' && callee.property?.name === 'fromCharCode') {
			const codes = node.arguments.map((arg: Node) =>
				arg.type === 'NumericLiteral' ? arg.value : NaN,
			);
			return codes.some(Number.isNaN) ? NOT_FOLDABLE : String.fromCharCode(...codes);
		}
		if (callee.property?.name === 'join' && callee.object?.type === 'ArrayExpression') {
			return this.foldJoin(callee.object.elements, node.arguments[0]);
		}
		return NOT_FOLDABLE;
	}

	private foldJoin(elements: Node[], separatorNode: Node | undefined): Folded {
		const separator = separatorNode === undefined ? ',' : this.fold(separatorNode);
		if (separator === NOT_FOLDABLE) return NOT_FOLDABLE;
		const parts: string[] = [];
		for (const element of elements) {
			const value = this.fold(element);
			if (value === NOT_FOLDABLE) return NOT_FOLDABLE;
			parts.push(value);
		}
		return parts.join(separator);
	}
}

/** `new RegExp(…)` / `RegExp(…)` — the constructor call shapes. */
function isRegExpConstruction(node: Node): boolean {
	return (
		(node.type === 'NewExpression' || node.type === 'CallExpression') &&
		node.callee?.type === 'Identifier' &&
		node.callee.name === 'RegExp'
	);
}

/** Parsed module + folder per repo-relative file, shared across one census run. */
class ModuleTable {
	private readonly folders = new Map<string, Folder | null>();
	constructor(private readonly repo: string) {}

	folderOf(file: string): Folder | null {
		if (this.folders.has(file)) return this.folders.get(file) ?? null;
		this.folders.set(file, null); // cycle guard while building
		let text: string;
		try {
			text = readFileSync(join(this.repo, file), 'utf8');
		} catch {
			return null;
		}
		const folder = this.buildFolder(file, parseModule(text));
		this.folders.set(file, folder);
		return folder;
	}

	buildFolder(file: string, program: Node): Folder {
		return new Folder(constInitialisers(program), this.importsOf(file, program));
	}

	private importsOf(
		file: string,
		program: Node,
	): Map<string, () => { folder: Folder; name: string } | null> {
		const imports = new Map<string, () => { folder: Folder; name: string } | null>();
		for (const statement of program.body) {
			if (statement.type !== 'ImportDeclaration') continue;
			const from = String(statement.source.value);
			if (!from.startsWith('.')) continue;
			const target = relative(this.repo, join(this.repo, dirname(file), from));
			for (const specifier of statement.specifiers) {
				if (specifier.type !== 'ImportSpecifier') continue;
				const exported = specifier.imported.name ?? specifier.imported.value;
				imports.set(specifier.local.name, () => {
					const folder = this.folderOf(target);
					return folder === null ? null : { folder, name: exported };
				});
			}
		}
		return imports;
	}
}

function parseModule(text: string): Node {
	return parse(text, { sourceType: 'module', plugins: ['typescript'], errorRecovery: true })
		.program;
}

/** The census of ONE file (its constants folded, relative imports followed through `table`). */
function censusOfFile(file: string, table: ModuleTable, text: string): RegexCensus {
	const program = parseModule(text);
	const folder = table.buildFolder(file, program);
	const statics: StaticRegexSite[] = [];
	const dynamics: DynamicRegexSite[] = [];
	walk(program, (node) => {
		const line = node.loc?.start.line ?? 0;
		if (node.type === 'RegExpLiteral') {
			statics.push({ file, line, source: node.pattern, flags: node.flags, kind: 'literal' });
			return;
		}
		if (!isRegExpConstruction(node)) return;
		const [patternNode, flagsNode] = node.arguments;
		const source = patternNode === undefined ? '' : folder.fold(patternNode);
		const flags = flagsNode === undefined ? '' : folder.fold(flagsNode);
		if (source === NOT_FOLDABLE || flags === NOT_FOLDABLE) {
			const expression = text.slice(node.start, node.end).replace(/\s+/g, ' ');
			dynamics.push({ file, line, expression });
		} else statics.push({ file, line, source, flags, kind: 'folded' });
	});
	// The walk is a stack (reverse order): report sites in source order.
	statics.sort((a, b) => a.line - b.line);
	dynamics.sort((a, b) => a.line - b.line);
	return { statics, dynamics };
}

/** The census of one source text (controls / unit legs; relative imports resolve under `repo`). */
export function censusOfSource(file: string, text: string, repo = process.cwd()): RegexCensus {
	return censusOfFile(file, new ModuleTable(repo), text);
}

/** The census of the whole server tree, files in a stable order. */
export function regexCensus(repo: string): RegexCensus {
	const table = new ModuleTable(repo);
	const statics: StaticRegexSite[] = [];
	const dynamics: DynamicRegexSite[] = [];
	const files = REGEX_SCAN_GLOBS.flatMap((glob) => [
		...new Glob(glob).scanSync({ cwd: repo }),
	]).sort();
	for (const file of files) {
		const one = censusOfFile(file, table, readFileSync(join(repo, file), 'utf8'));
		statics.push(...one.statics);
		dynamics.push(...one.dynamics);
	}
	return { statics, dynamics };
}

/** One `test(…)`/`it(…)` registration of a test file. */
export interface RegisteredTest {
	readonly title: string;
	/** Its callback calls `assertLinear(…)` (directly, at any depth inside it). */
	readonly assertsLinear: boolean;
	/** The plain-identifier callees its callback calls (`expect`, helpers…), at any depth. */
	readonly callees: readonly string[];
	/** Every identifier its callback names AS A CALL ARGUMENT (or an object value inside one). */
	readonly argumentNames: readonly string[];
}

/**
 * The tests a file REGISTERS, by AST, on a LIVE path only: a statement-level
 * call whose callee is exactly the identifier `test` or `it` with a
 * string-literal title, at module level or inside the callback of a plain
 * `describe(…)` — itself on a live path. Anything else is NOT a registration,
 * because it may never run: `test.skip` / `test.todo` / `test.if(…)` (member
 * callees), a test under `describe.skip` / `.todo` / `.if(…)` / `.skipIf(…)` /
 * `.only` or any other member-callee describe, under an `if`, inside a function
 * that is not a plain describe's callback (never called, or called
 * conditionally), a title in a comment or a string. A proof that does not run is
 * no proof. `dbReady` admits the one DB-tier guard `.if(DB_READY)` (see liveCalleeName).
 */
export function registeredTests(
	text: string,
	options: { dbReady?: boolean } = {},
): RegisteredTest[] {
	const found: RegisteredTest[] = [];
	const program = parseModule(text);
	liveRegistrations(program.body, found, options.dbReady === true && bindsDbReady(program));
	return found;
}

/** The ONE module DB_READY may come from (test/helpers/db_ready.ts, by its import path's tail). */
const DB_READY_MODULE = /(?:^|\/)helpers\/db_ready\.ts$/;

/**
 * Is `DB_READY` in this file THE suite probe? Imported by that name from
 * test/helpers/db_ready.ts, and never re-bound (no variable, function, class or
 * parameter of that name anywhere): a local `const DB_READY = false` would turn
 * every guarded leg into a permanent skip that still "registers".
 */
function bindsDbReady(program: Node): boolean {
	let imported = false;
	let rebound = false;
	walk(program, (node) => {
		if (node.type === 'ImportDeclaration' && DB_READY_MODULE.test(String(node.source?.value)))
			for (const spec of node.specifiers ?? [])
				if (spec.type === 'ImportSpecifier' && spec.imported?.name === 'DB_READY')
					imported = spec.local?.name === 'DB_READY';
		if (isDbReadyBinding(node)) rebound = true;
	});
	return imported && !rebound;
}

/**
 * A declaration (other than the import) that binds the name DB_READY — in ANY
 * scope and through ANY binding pattern: a plain or destructured variable
 * (`{DB_READY}`, `[DB_READY]`, `{x: DB_READY}`, defaults, rest), a function /
 * class name (declaration or expression), a parameter of any shape, a catch param.
 */
function isDbReadyBinding(node: Node): boolean {
	if (node.type === 'VariableDeclarator') return patternBindsDbReady(node.id);
	if (node.type === 'CatchClause') return patternBindsDbReady(node.param);
	if (
		/^(?:Function|Class)(?:Declaration|Expression)$/.test(node.type) &&
		patternBindsDbReady(node.id)
	)
		return true;
	return Array.isArray(node.params) && node.params.some(patternBindsDbReady);
}

/** Does this binding pattern introduce the name DB_READY (recursing through every pattern form)? */
function patternBindsDbReady(pattern: Node | null | undefined): boolean {
	if (pattern === null || pattern === undefined) return false;
	switch (pattern.type) {
		case 'Identifier':
			return pattern.name === 'DB_READY';
		case 'ObjectPattern':
			return (pattern.properties ?? []).some((property: Node) =>
				patternBindsDbReady(property.type === 'RestElement' ? property : property.value),
			);
		case 'ArrayPattern':
			return (pattern.elements ?? []).some(patternBindsDbReady);
		case 'AssignmentPattern':
			return patternBindsDbReady(pattern.left);
		case 'RestElement':
			return patternBindsDbReady(pattern.argument);
		case 'TSParameterProperty':
			return patternBindsDbReady(pattern.parameter);
		default:
			return false;
	}
}

/**
 * The callee name of a LIVE registration call: `test` / `it` / `describe` as a
 * plain identifier — or, with `dbReady`, exactly `<name>.if(DB_READY)(…)`, the
 * suite's DB-tier guard (test/helpers/db_ready.ts: an explicit SKIP when the
 * suite Postgres is unreachable, never a silent pass). Any other condition is dead.
 */
function liveCalleeName(call: Node, dbReady: boolean): string | null {
	const callee = call.callee;
	if (callee?.type === 'Identifier') return callee.name;
	if (!dbReady || callee?.type !== 'CallExpression') return null;
	const member = callee.callee;
	const [condition, ...rest] = callee.arguments;
	if (member?.type !== 'MemberExpression' || member.object?.type !== 'Identifier') return null;
	if (member.property?.type !== 'Identifier' || member.property.name !== 'if') return null;
	if (rest.length > 0 || condition?.type !== 'Identifier' || condition.name !== 'DB_READY')
		return null;
	return member.object.name;
}

/** Statement-level `test`/`it` registrations of `statements`, descending only through live `describe(…)`. */
function liveRegistrations(statements: Node[], found: RegisteredTest[], dbReady: boolean): void {
	for (const statement of statements) {
		const call = statement.type === 'ExpressionStatement' ? statement.expression : null;
		if (call?.type !== 'CallExpression') continue;
		const name = liveCalleeName(call, dbReady);
		if (name === 'test' || name === 'it') found.push(registration(call));
		else if (name === 'describe') liveRegistrations(callbackStatements(call), found, dbReady);
	}
}

/** One registration: its title (non-literal titles never match a proof) and whether its callback times the code. */
function registration(call: Node): RegisteredTest {
	const [titleNode, body] = call.arguments;
	const callees = new Set<string>();
	const argumentNames = new Set<string>();
	if (body !== undefined)
		walk(body, (inner) => {
			if (inner.type !== 'CallExpression') return;
			if (inner.callee?.type === 'Identifier') callees.add(inner.callee.name);
			for (const arg of inner.arguments) collectArgumentNames(arg, argumentNames);
		});
	return {
		title: titleNode?.type === 'StringLiteral' ? titleNode.value : '',
		assertsLinear: callees.has('assertLinear'),
		callees: [...callees],
		argumentNames: [...argumentNames],
	};
}

/** An argument's identifier, or the identifier values of an object literal argument (`{ principal }`). */
function collectArgumentNames(arg: Node, into: Set<string>): void {
	if (arg?.type === 'Identifier') into.add(arg.name);
	if (arg?.type !== 'ObjectExpression') return;
	for (const property of arg.properties ?? [])
		if (property.value?.type === 'Identifier') into.add(property.value.name);
}

/** The statements of a describe's callback (a block body; an expression body is one statement). */
function callbackStatements(call: Node): Node[] {
	const callback = call.arguments.find(
		(arg: Node) => arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression',
	);
	if (callback === undefined) return [];
	if (callback.body.type === 'BlockStatement') return callback.body.body;
	return [{ type: 'ExpressionStatement', expression: callback.body }];
}

/** Every `/regex/flags` a tool registration ships as an affected_tipos entry (dd1350 / affected_tipos). */
export function shippedTipoPatterns(repo: string): string[] {
	const found: string[] = [];
	const visit = (value: unknown, underTipos: boolean): void => {
		if (typeof value === 'string') {
			if (underTipos && /^\/.+\/[a-z]*$/s.test(value)) found.push(value);
			return;
		}
		if (Array.isArray(value)) {
			for (const item of value) visit(item, underTipos);
			return;
		}
		if (value === null || typeof value !== 'object') return;
		for (const [key, child] of Object.entries(value))
			visit(child, underTipos || key === 'affected_tipos' || key === 'dd1350');
	};
	for (const file of new Glob('tools/*/register.json').scanSync({ cwd: repo }))
		visit(JSON.parse(readFileSync(join(repo, file), 'utf8')), false);
	return found;
}

/** Where the ReDoS lint's exemption timing proofs live (one file per area, same name stem). */
export const REDOS_PROOF_GLOB = 'test/unit/redos_timing_proofs*_native.test.ts';

/** The text of every timing-proof file (the lint reads their registered tests by AST). */
export function redosProofTexts(repo: string): string[] {
	return [...new Glob(REDOS_PROOF_GLOB).scanSync({ cwd: repo })]
		.sort()
		.map((file) => readFileSync(join(repo, file), 'utf8'));
}
