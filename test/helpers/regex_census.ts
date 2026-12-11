/**
 * REGEX CENSUS — every regular expression the server tree compiles, found by
 * AST (comments and strings are not code), for the ReDoS lint
 * (test/unit/redos_lint_tripwire.test.ts, RC deep audit W3 / the G2 class).
 *
 * What counts as a regex SITE (FAIL-CLOSED: every way the tree can compile a
 * pattern, RCY-375):
 *  - a regex literal `/…/flags`;
 *  - `new RegExp(pattern, flags)` / `RegExp(pattern, flags)`, bare or QUALIFIED
 *    (`new globalThis.RegExp(…)`, `window['RegExp'](…)`);
 *  - an IMPLICIT compile: `.match(x)` / `.search(x)` / `.matchAll(x)` whose
 *    argument is not PROVABLY a RegExp (a regex literal, a construction, a binding
 *    typed `: RegExp`, a const holding one, a call of a function declared
 *    `(): RegExp`) — String compiles any other argument into a RegExp
 *    (`matchAll` with `g`);
 *  - the constructor used as a VALUE (`const R = RegExp`, passed, stored): a later
 *    `new R(x)` compiles a pattern no site above can see, so the reference itself
 *    is a DYNAMIC site (the callee of a construction, `RegExp.x` member reads,
 *    `instanceof RegExp` and type positions are not value uses).
 *
 * A constructed pattern is CONSTANT-FOLDED when every part of it is known at
 * build time: string / template / `String.raw` literals, `+` concatenation,
 * `const` identifiers whose initialiser folds (recursively), `<regexLiteralConst>.source`,
 * `String.fromCharCode(<number>)` and `[<foldable>, …].join(<foldable>)`. A name
 * resolves to the binding VISIBLE AT THE SITE (lexical scopes: functions,
 * blocks, `for` heads, `catch`, `switch`; `var` hoisted): a parameter, `let`,
 * `var` or destructured name is a runtime value and never folds, even when a
 * same-named `const` exists in another function (the scope-blind folder read
 * such a parameter as that const's literal). A folded site is checked exactly
 * like a literal. A site that does not fold (its pattern depends on a runtime
 * value) is DYNAMIC: the static checker cannot see it, so the lint holds it to a
 * named exemption with a timing proof.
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
	readonly kind: 'literal' | 'folded' | 'implicit';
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

/** Where an imported name lives: the folder of its module and the exported name. */
type ImportTarget = () => { folder: Folder; name: string } | null;

/**
 * What a NAME is bound to in one scope (RCY-375: the folder resolves a name to
 * the binding VISIBLE at the site, never to a same-named `const` of another
 * function):
 *  - `const` — a `const NAME = init` (simple identifier): foldable through `init`,
 *    resolved in the scope that declares it;
 *  - `import` — a relative named import, folded in its own module;
 *  - `regexp` — a binding with no foldable value but TYPED `RegExp` (a parameter
 *    `re: RegExp`): the checker types it, so as a `.match` argument it compiles nothing;
 *  - `factory` — a function DECLARED to return `RegExp` (`function f(): RegExp`): its
 *    call is a RegExp, compiled (and counted) inside the function;
 *  - `opaque` — anything else (a parameter, `let`, `var`, a destructured name, a
 *    function, a class, a catch binding, a redeclared name): never folded.
 */
type Binding =
	| { readonly kind: 'const'; readonly init: Node; readonly scope: Scope; readonly typed: boolean }
	| { readonly kind: 'import'; readonly target: ImportTarget }
	| { readonly kind: 'regexp' }
	| { readonly kind: 'factory' }
	| { readonly kind: 'opaque' };

const OPAQUE: Binding = { kind: 'opaque' };
const TYPED_REGEXP: Binding = { kind: 'regexp' };
const REGEXP_FACTORY: Binding = { kind: 'factory' };

/** One lexical scope: its own bindings and the enclosing scope. */
class Scope {
	private readonly bindings = new Map<string, Binding>();
	constructor(readonly parent: Scope | null) {}

	/** Declare `name` here. A second declaration of one name in one scope is ambiguous → opaque. */
	declare(name: string, binding: Binding): void {
		this.bindings.set(name, this.bindings.has(name) ? OPAQUE : binding);
	}

	/** The binding a reference to `name` resolves to from this scope, or undefined (a global). */
	lookup(name: string): Binding | undefined {
		for (let scope: Scope | null = this; scope !== null; scope = scope.parent) {
			const found = scope.bindings.get(name);
			if (found !== undefined) return found;
		}
		return undefined;
	}
}

/** Is this TS annotation exactly `RegExp`? */
function annotatedRegExp(id: Node): boolean {
	const type = id?.typeAnnotation?.typeAnnotation;
	return type?.type === 'TSTypeReference' && type.typeName?.name === 'RegExp';
}

/** Is `node` a function DECLARED to return exactly `RegExp` (`(): RegExp => …`, `function f(): RegExp`)? */
function returnsRegExp(node: Node): boolean {
	const type = node?.returnType?.typeAnnotation;
	return (
		FUNCTION_TYPES.has(node?.type) &&
		type?.type === 'TSTypeReference' &&
		type.typeName?.name === 'RegExp'
	);
}

/** Every identifier a binding pattern declares (`a`, `{a, b: c}`, `[a, ...b]`, `a = 1`). */
function patternNames(pattern: Node, into: string[] = []): string[] {
	switch (pattern?.type) {
		case 'Identifier':
			into.push(pattern.name);
			break;
		case 'ObjectPattern':
			for (const property of pattern.properties) {
				patternNames(property.type === 'RestElement' ? property.argument : property.value, into);
			}
			break;
		case 'ArrayPattern':
			for (const element of pattern.elements) if (element !== null) patternNames(element, into);
			break;
		case 'RestElement':
			patternNames(pattern.argument, into);
			break;
		case 'AssignmentPattern':
			patternNames(pattern.left, into);
			break;
		case 'TSParameterProperty':
			patternNames(pattern.parameter, into);
			break;
	}
	return into;
}

/** Declare a parameter (or any non-const binding pattern): typed `RegExp` → regexp, else opaque. */
function declarePattern(pattern: Node, scope: Scope): void {
	const id = pattern?.type === 'TSParameterProperty' ? pattern.parameter : pattern;
	if (id?.type === 'Identifier') {
		scope.declare(id.name, annotatedRegExp(id) ? TYPED_REGEXP : OPAQUE);
		return;
	}
	for (const name of patternNames(pattern)) scope.declare(name, OPAQUE);
}

/** Declare one `VariableDeclaration` into `scope` (only a simple `const x = init` is foldable). */
function declareVariables(declaration: Node, scope: Scope): void {
	for (const declarator of declaration.declarations) {
		const id = declarator.id;
		if (declaration.kind === 'const' && id?.type === 'Identifier' && declarator.init != null) {
			scope.declare(id.name, {
				kind: 'const',
				init: declarator.init,
				scope,
				typed: annotatedRegExp(id),
			});
		} else declarePattern(id, scope);
	}
}

/**
 * Declare the block-level bindings of `statements` into `scope` (let/const/class/
 * function/enum/namespace, exported or not). `var` is hoisted separately to the
 * function scope ({@link hoistVars}); imports go through `importBinding` (Program only).
 */
function declareStatements(
	statements: readonly Node[],
	scope: Scope,
	importBinding?: (statement: Node) => void,
): void {
	for (const statement of statements) {
		if (statement.type === 'ImportDeclaration') {
			if (importBinding !== undefined) importBinding(statement);
			continue;
		}
		if (statement.type === 'TSImportEqualsDeclaration') {
			scope.declare(statement.id.name, OPAQUE);
			continue;
		}
		const declaration =
			statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration'
				? statement.declaration
				: statement;
		if (declaration == null) continue;
		if (declaration.type === 'VariableDeclaration') {
			if (declaration.kind !== 'var') declareVariables(declaration, scope);
		} else if (
			declaration.type === 'FunctionDeclaration' &&
			declaration.id?.type === 'Identifier'
		) {
			scope.declare(declaration.id.name, returnsRegExp(declaration) ? REGEXP_FACTORY : OPAQUE);
		} else if (
			(declaration.type === 'ClassDeclaration' ||
				declaration.type === 'TSEnumDeclaration' ||
				declaration.type === 'TSModuleDeclaration') &&
			declaration.id?.type === 'Identifier'
		) {
			scope.declare(declaration.id.name, OPAQUE);
		}
	}
}

const FUNCTION_TYPES = new Set([
	'FunctionDeclaration',
	'FunctionExpression',
	'ArrowFunctionExpression',
	'ObjectMethod',
	'ClassMethod',
	'ClassPrivateMethod',
]);

/** Every `var` under `node` that is not inside a nested function, hoisted into `scope` (opaque). */
function hoistVars(node: Node, scope: Scope): void {
	const stack: Node[] = [node];
	while (stack.length > 0) {
		const current = stack.pop();
		if (current === null || typeof current !== 'object') continue;
		if (Array.isArray(current)) {
			for (const child of current) stack.push(child);
			continue;
		}
		if (FUNCTION_TYPES.has(current.type)) continue;
		if (current.type === 'VariableDeclaration' && current.kind === 'var') {
			for (const declarator of current.declarations) declarePattern(declarator.id, scope);
		}
		for (const key of Object.keys(current)) {
			if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra') continue;
			const child = current[key];
			if (child !== null && typeof child === 'object') stack.push(child);
		}
	}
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

/** A visit callback of the scoped walk: the node, the scope it sits in, its parent and the key it hangs off. */
type ScopedVisit = (node: Node, scope: Scope, parent: Node | null, key: string) => void;

/** The children of `node` (each with the key it hangs off), skipping location bookkeeping. */
function childrenOf(node: Node): { child: Node; key: string }[] {
	const out: { child: Node; key: string }[] = [];
	for (const key of Object.keys(node)) {
		if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra') continue;
		const value = node[key];
		if (Array.isArray(value)) {
			for (const child of value)
				if (child !== null && typeof child === 'object') out.push({ child, key });
		} else if (value !== null && typeof value === 'object') out.push({ child: value, key });
	}
	return out;
}

/**
 * Walk `node` keeping the LEXICAL SCOPE of every visited node: a function opens a
 * scope holding its parameters (and its own name, for a named function expression)
 * and its hoisted `var`s; a block, a `for` head, a `catch` clause and a `switch`
 * body each open one holding their own declarations.
 */
function walkScoped(
	node: Node,
	scope: Scope,
	visit: ScopedVisit,
	parent: Node | null,
	key: string,
): void {
	if (node === null || typeof node !== 'object' || typeof node.type !== 'string') return;
	visit(node, scope, parent, key);
	if (FUNCTION_TYPES.has(node.type)) {
		const inner = new Scope(scope);
		if (node.type === 'FunctionExpression' && node.id?.type === 'Identifier') {
			inner.declare(node.id.name, OPAQUE);
		}
		for (const param of node.params ?? []) declarePattern(param, inner);
		const body = node.body;
		if (body?.type === 'BlockStatement') {
			declareStatements(body.body, inner);
			hoistVars(body.body, inner);
		}
		for (const { child, key: childKey } of childrenOf(node)) {
			if (child === body && body?.type === 'BlockStatement') {
				visit(body, inner, node, 'body');
				for (const statement of body.body) walkScoped(statement, inner, visit, body, 'body');
			} else {
				// the computed key / decorators of a method belong to the outer scope; params and an
				// expression body to the inner one
				const outer = childKey === 'key' || childKey === 'decorators';
				walkScoped(child, outer ? scope : inner, visit, node, childKey);
			}
		}
		return;
	}
	let inner = scope;
	switch (node.type) {
		case 'BlockStatement':
		case 'StaticBlock':
			inner = new Scope(scope);
			declareStatements(node.body, inner);
			break;
		case 'ForStatement':
		case 'ForInStatement':
		case 'ForOfStatement': {
			inner = new Scope(scope);
			const head = node.type === 'ForStatement' ? node.init : node.left;
			if (head?.type === 'VariableDeclaration' && head.kind !== 'var')
				declareVariables(head, inner);
			break;
		}
		case 'CatchClause':
			inner = new Scope(scope);
			if (node.param != null) declarePattern(node.param, inner);
			break;
		case 'SwitchStatement':
			inner = new Scope(scope);
			declareStatements(
				node.cases.flatMap((entry: Node) => entry.consequent),
				inner,
			);
			break;
	}
	for (const { child, key: childKey } of childrenOf(node)) {
		// a switch's discriminant is evaluated outside its case scope
		const own = node.type === 'SwitchStatement' && childKey === 'discriminant' ? scope : inner;
		walkScoped(child, own, visit, node, childKey);
	}
}

/** The folder of one MODULE: resolves a pattern/flags expression, AT A SCOPE, to its string or NOT_FOLDABLE. */
class Folder {
	private readonly resolving = new Set<Node>();
	constructor(readonly programScope: Scope) {}

	fold(node: Node, scope: Scope): Folded {
		switch (node?.type) {
			case 'StringLiteral':
				return node.value;
			case 'TemplateLiteral':
				return this.foldTemplate(node.quasis, node.expressions, 'cooked', scope);
			case 'TaggedTemplateExpression':
				return this.foldTagged(node, scope);
			case 'BinaryExpression':
				return node.operator === '+' ? this.concat([node.left, node.right], scope) : NOT_FOLDABLE;
			case 'Identifier':
				return this.foldBinding(scope.lookup(node.name));
			case 'MemberExpression':
				return this.foldMember(node, scope);
			case 'CallExpression':
				return this.foldCall(node, scope);
			case 'TSAsExpression':
			case 'TSSatisfiesExpression':
			case 'TSNonNullExpression':
				return this.fold(node.expression, scope);
			default:
				return NOT_FOLDABLE;
		}
	}

	/** An EXPORTED name of this module, folded at its top level (what an importer resolves to). */
	foldExport(name: string): Folded {
		return this.foldBinding(this.programScope.lookup(name));
	}

	/** Does this module's exported `name` PROVABLY hold a RegExp (a const regex literal or construction)? */
	exportIsRegExp(name: string): boolean {
		return this.bindingIsRegExp(this.programScope.lookup(name));
	}

	/** Does `node`, read at `scope`, PROVABLY evaluate to a RegExp? (fail-closed: unknown → false) */
	isRegExp(node: Node, scope: Scope): boolean {
		if (node?.type === 'RegExpLiteral' || isRegExpConstruction(node)) return true;
		if (node?.type === 'Identifier') return this.bindingIsRegExp(scope.lookup(node.name));
		if (node?.type === 'CallExpression' && node.callee?.type === 'Identifier') {
			return this.bindingIsFactory(scope.lookup(node.callee.name));
		}
		return false;
	}

	/** Does this module's exported `name` name a function declared to return `RegExp`? */
	exportIsFactory(name: string): boolean {
		return this.bindingIsFactory(this.programScope.lookup(name));
	}

	private bindingIsFactory(binding: Binding | undefined): boolean {
		if (binding?.kind === 'factory') return true;
		if (binding?.kind === 'const') return returnsRegExp(binding.init);
		if (binding?.kind === 'import') {
			const target = binding.target();
			return target?.folder.exportIsFactory(target.name) === true;
		}
		return false;
	}

	private bindingIsRegExp(binding: Binding | undefined): boolean {
		if (binding === undefined) return false;
		switch (binding.kind) {
			case 'regexp':
				return true;
			case 'const':
				return binding.typed || this.isRegExp(binding.init, binding.scope);
			case 'import': {
				const target = binding.target();
				return target?.folder.exportIsRegExp(target.name) === true;
			}
			default:
				return false;
		}
	}

	private foldBinding(binding: Binding | undefined): Folded {
		if (binding === undefined) return NOT_FOLDABLE; // a global (or an undeclared name)
		if (binding.kind === 'import') {
			const target = binding.target();
			return target === null ? NOT_FOLDABLE : target.folder.foldExport(target.name);
		}
		if (binding.kind !== 'const' || this.resolving.has(binding.init)) return NOT_FOLDABLE;
		this.resolving.add(binding.init);
		try {
			return this.fold(binding.init, binding.scope);
		} finally {
			this.resolving.delete(binding.init);
		}
	}

	private concat(parts: readonly Node[], scope: Scope): Folded {
		let out = '';
		for (const part of parts) {
			const value = this.fold(part, scope);
			if (value === NOT_FOLDABLE) return NOT_FOLDABLE;
			out += value;
		}
		return out;
	}

	private foldTemplate(
		quasis: Node[],
		expressions: Node[],
		form: 'cooked' | 'raw',
		scope: Scope,
	): Folded {
		let out = '';
		for (let index = 0; index < quasis.length; index += 1) {
			out += quasis[index].value[form];
			if (index >= expressions.length) continue;
			const value = this.fold(expressions[index], scope);
			if (value === NOT_FOLDABLE) return NOT_FOLDABLE;
			out += value;
		}
		return out;
	}

	private foldTagged(node: Node, scope: Scope): Folded {
		const tag = node.tag;
		const isRaw =
			tag?.type === 'MemberExpression' &&
			tag.object?.name === 'String' &&
			tag.property?.name === 'raw';
		return isRaw
			? this.foldTemplate(node.quasi.quasis, node.quasi.expressions, 'raw', scope)
			: NOT_FOLDABLE;
	}

	/** `<const regex literal>.source` (the binding visible at the site). */
	private foldMember(node: Node, scope: Scope): Folded {
		if (node.computed || node.property?.name !== 'source') return NOT_FOLDABLE;
		if (node.object?.type === 'RegExpLiteral') return node.object.pattern;
		if (node.object?.type !== 'Identifier') return NOT_FOLDABLE;
		const binding = scope.lookup(node.object.name);
		return binding?.kind === 'const' && binding.init?.type === 'RegExpLiteral'
			? binding.init.pattern
			: NOT_FOLDABLE;
		// (an imported regex's .source is not followed: rare, and stays dynamic)
	}

	/** `String.fromCharCode(n)` and `[…].join(sep)`. */
	private foldCall(node: Node, scope: Scope): Folded {
		const callee = node.callee;
		if (callee?.type !== 'MemberExpression' || callee.computed) return NOT_FOLDABLE;
		if (callee.object?.name === 'String' && callee.property?.name === 'fromCharCode') {
			if (scope.lookup('String') !== undefined) return NOT_FOLDABLE; // a shadowed `String`
			const codes = node.arguments.map((arg: Node) =>
				arg.type === 'NumericLiteral' ? arg.value : Number.NaN,
			);
			return codes.some(Number.isNaN) ? NOT_FOLDABLE : String.fromCharCode(...codes);
		}
		if (callee.property?.name === 'join' && callee.object?.type === 'ArrayExpression') {
			return this.foldJoin(callee.object.elements, node.arguments[0], scope);
		}
		return NOT_FOLDABLE;
	}

	private foldJoin(elements: Node[], separatorNode: Node | undefined, scope: Scope): Folded {
		const separator = separatorNode === undefined ? ',' : this.fold(separatorNode, scope);
		if (separator === NOT_FOLDABLE) return NOT_FOLDABLE;
		const parts: string[] = [];
		for (const element of elements) {
			const value = this.fold(element, scope);
			if (value === NOT_FOLDABLE) return NOT_FOLDABLE;
			parts.push(value);
		}
		return parts.join(separator);
	}
}

/** Is `callee` the RegExp constructor — bare `RegExp`, or qualified (`globalThis.RegExp`, `window['RegExp']`)? */
function isRegExpCallee(callee: Node): boolean {
	if (callee?.type === 'Identifier') return callee.name === 'RegExp';
	if (callee?.type !== 'MemberExpression') return false;
	return callee.computed
		? callee.property?.type === 'StringLiteral' && callee.property.value === 'RegExp'
		: callee.property?.name === 'RegExp';
}

/** `new RegExp(…)` / `RegExp(…)` / `new globalThis.RegExp(…)` — the constructor call shapes. */
function isRegExpConstruction(node: Node): boolean {
	return (
		(node?.type === 'NewExpression' || node?.type === 'CallExpression') &&
		isRegExpCallee(node.callee)
	);
}

/** The String methods that COMPILE a non-RegExp argument into a RegExp (`'g'` for matchAll). */
const IMPLICIT_COMPILERS: Readonly<Record<string, string>> = {
	match: '',
	matchAll: 'g',
	search: '',
};

/** `x.match(arg)` / `x.matchAll(arg)` / `x.search(arg)`: the method name, or null. */
function implicitCompiler(node: Node): string | null {
	if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return null;
	const callee = node.callee;
	if (
		(callee?.type !== 'MemberExpression' && callee?.type !== 'OptionalMemberExpression') ||
		callee.computed ||
		node.arguments.length === 0
	) {
		return null;
	}
	const name = callee.property?.name as string | undefined;
	return name !== undefined && Object.hasOwn(IMPLICIT_COMPILERS, name) ? name : null;
}

/**
 * A reference to the RegExp CONSTRUCTOR used as a VALUE — aliased (`const R = RegExp`),
 * passed, stored — through which a later `new R(x)` compiles a pattern the census
 * cannot follow. Fail-closed: such a reference IS a dynamic site. Not a value use:
 * the callee of a construction, the object of a member read (`RegExp.escape`),
 * the right side of `instanceof`, and every TypeScript type position.
 */
function isEscapingRegExpReference(node: Node, parent: Node | null, key: string): boolean {
	const named =
		(node.type === 'Identifier' && node.name === 'RegExp') ||
		((node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') &&
			isRegExpCallee(node));
	if (!named || parent === null) return false;
	if ((parent.type === 'NewExpression' || parent.type === 'CallExpression') && key === 'callee') {
		return false;
	}
	if (
		(parent.type === 'MemberExpression' || parent.type === 'OptionalMemberExpression') &&
		key === 'object'
	) {
		return false;
	}
	// the `.RegExp` property NAME of a member expression is not itself a reference
	if (
		(parent.type === 'MemberExpression' || parent.type === 'OptionalMemberExpression') &&
		key === 'property'
	) {
		return false;
	}
	if (parent.type === 'BinaryExpression' && parent.operator === 'instanceof' && key === 'right') {
		return false;
	}
	if (
		typeof parent.type === 'string' &&
		parent.type.startsWith('TS') &&
		parent.type !== 'TSAsExpression' &&
		parent.type !== 'TSSatisfiesExpression' &&
		parent.type !== 'TSNonNullExpression'
	) {
		return false; // a type position (TSTypeReference, TSQualifiedName, TSExpressionWithTypeArguments…)
	}
	// an object/class property KEY named RegExp, an import/export specifier
	if (
		(parent.type === 'ObjectProperty' ||
			parent.type === 'ClassProperty' ||
			parent.type === 'ObjectMethod') &&
		key === 'key' &&
		!parent.computed
	) {
		return false;
	}
	return !/Specifier$/.test(parent.type);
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

	/** The module's TOP-LEVEL scope: its own declarations, its hoisted vars, its relative imports. */
	buildFolder(file: string, program: Node): Folder {
		const scope = new Scope(null);
		declareStatements(program.body, scope, (statement) =>
			this.declareImport(file, statement, scope),
		);
		hoistVars(program.body, scope);
		return new Folder(scope);
	}

	private declareImport(file: string, statement: Node, scope: Scope): void {
		const from = String(statement.source.value);
		const target = from.startsWith('.')
			? relative(this.repo, join(this.repo, dirname(file), from))
			: null;
		for (const specifier of statement.specifiers) {
			if (target === null || specifier.type !== 'ImportSpecifier') {
				scope.declare(specifier.local.name, OPAQUE); // a package, a default or a namespace import
				continue;
			}
			const exported = specifier.imported.name ?? specifier.imported.value;
			scope.declare(specifier.local.name, {
				kind: 'import',
				target: () => {
					const folder = this.folderOf(target);
					return folder === null ? null : { folder, name: exported };
				},
			});
		}
	}
}

function parseModule(text: string): Node {
	return parse(text, { sourceType: 'module', plugins: ['typescript'], errorRecovery: true })
		.program;
}

/** The census of ONE file (names resolved in the scope of each site, relative imports followed through `table`). */
function censusOfFile(file: string, table: ModuleTable, text: string): RegexCensus {
	const program = parseModule(text);
	const folder = table.buildFolder(file, program);
	const statics: StaticRegexSite[] = [];
	const dynamics: DynamicRegexSite[] = [];
	const asWritten = (node: Node) => text.slice(node.start, node.end).replace(/\s+/g, ' ');
	const visit: ScopedVisit = (node, scope, parent, key) => {
		const line = node.loc?.start.line ?? 0;
		if (node.type === 'RegExpLiteral') {
			statics.push({ file, line, source: node.pattern, flags: node.flags, kind: 'literal' });
			return;
		}
		if (isRegExpConstruction(node)) {
			const [patternNode, flagsNode] = node.arguments;
			const source = patternNode === undefined ? '' : folder.fold(patternNode, scope);
			const flags = flagsNode === undefined ? '' : folder.fold(flagsNode, scope);
			if (source === NOT_FOLDABLE || flags === NOT_FOLDABLE) {
				dynamics.push({ file, line, expression: asWritten(node) });
			} else statics.push({ file, line, source, flags, kind: 'folded' });
			return;
		}
		const method = implicitCompiler(node);
		if (method !== null) {
			const argument = node.arguments[0];
			if (folder.isRegExp(argument, scope)) return; // compiled (and counted) where it was built
			const source =
				argument.type === 'SpreadElement' ? NOT_FOLDABLE : folder.fold(argument, scope);
			if (source === NOT_FOLDABLE) dynamics.push({ file, line, expression: asWritten(node) });
			else
				statics.push({
					file,
					line,
					source,
					flags: IMPLICIT_COMPILERS[method] ?? '',
					kind: 'implicit',
				});
			return;
		}
		if (isEscapingRegExpReference(node, parent, key)) {
			dynamics.push({ file, line, expression: asWritten(parent ?? node) });
		}
	};
	walkScoped(program, folder.programScope, visit, null, '');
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
