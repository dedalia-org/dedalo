/**
 * WHICH `toEqual([])` VERDICTS HAVE A FLOOR ON THE CENSUS THAT FEEDS THEM (P3-14).
 *
 * `expect(offenders).toEqual([])` passes when the census behind `offenders` read
 * nothing. The defence is a FLOOR — an assertion that the census counted something.
 * The census this replaced accepted ANY floor ANYWHERE in the file, so one
 * `expect(files.length).toBeGreaterThan(0)` excused every other emptiness verdict in
 * the file, over whatever other census each one read. A floor now counts only for
 * the verdicts it actually reaches:
 *
 *   - a FLOOR is `expect(Y).toBeGreaterThan(b ≥ 0)` / `toBeGreaterThanOrEqual(b > 0)`
 *     (a non-literal bound taken on trust; `>= 0` holds for nothing and is no floor),
 *     `toContain(…)`, `expect(Y).toHaveLength(n > 0)`, `expect(Y.length).toBe(n > 0)`,
 *     an equality with a non-empty literal, or `expect(Y).not.toEqual([])`;
 *   - the floor's CENSUS is Y's spine: Y's receiver / callee chain, followed through
 *     every local that feeds it (`const`, `=`, a `for … of` source, `.push(…)`) —
 *     never through call ARGUMENTS, so `walk(REPO_ROOT)` floors `walk`, not every
 *     reader of REPO_ROOT; a call to an import or a global is keyed by its callee
 *     (a positive control over the same helper is a floor);
 *   - a VERDICT is every spelling of "holds nothing": `toEqual([])`, `toStrictEqual([])`,
 *     an empty Set / Map, `toHaveLength(0)`, `expect(X.length).toBe(0)` — rewriting one
 *     spelling into another is not a fix;
 *   - a verdict is floored when X's data — every name X reads, arguments included,
 *     followed through the same locals; a callback's own parameters, and the import /
 *     global calls it makes per element, excluded — reaches some floor's census.
 *
 * Honest limits: bindings are per FILE by name (shadowing is not modelled; a shadowed
 * name can bind a floor it should not), a floor asserted inside a helper function the
 * test calls is not seen (the verdict counts as unfloored — the conservative side),
 * and a namespace READ (`config.items`, not called) is one census per member.
 */

import {
	type AstNode,
	isNameOnly,
	nameOf,
	patternNames,
	walkAst,
} from '../../test/helpers/ast_walk.ts';
import { parseTestProgram } from './census_parse.ts';

/** One `expect(subject)….matcher(args)` call. */
interface MatcherCall {
	subject: AstNode | undefined;
	matcher: string;
	negated: boolean;
	args: AstNode[];
	line: number;
}

/** A `toEqual([])` verdict: where it is, and whether a floor reaches its census. */
export interface EmptinessVerdict {
	line: number;
	text: string;
	floored: boolean;
}

/** Calls whose result is their FIRST argument's data, not a census of their own. */
const PASS_THROUGH_GLOBALS: ReadonlySet<string> = new Set([
	'Object',
	'Array',
	'JSON',
	'Promise',
	'Set',
	'Map',
	'structuredClone',
]);

/** Methods that put their arguments INTO the receiver (a census filled in a loop). */
const FILLERS: ReadonlySet<string> = new Set(['push', 'unshift', 'add', 'set']);

/** Wrappers that change nothing about the value inside. */
const TRANSPARENT: ReadonlySet<string> = new Set([
	'AwaitExpression',
	'ParenthesizedExpression',
	'TSAsExpression',
	'TSSatisfiesExpression',
	'TSNonNullExpression',
	'TSTypeAssertion',
]);

/** Which locals feed which name — every source a name's value can come from. */
type Sources = Map<string, AstNode[]>;

/** What the binding reads besides the AST: who feeds each name, the world readers, the file's text. */
interface Binding {
	sources: Sources;
	world: ReadonlySet<string>;
	text: string;
}

/**
 * Modules whose calls READ THE WORLD — the filesystem, a child process, the network.
 * A call into them is a census of its own PER ARGUMENT: `readFileSync(A)` is not
 * `readFileSync(B)`, `readdirSync(dirA)` not `readdirSync(dirB)`. A call into CODE (a
 * helper, a pure function) stays keyed by its callee, so a positive control over the
 * same helper still floors its verdicts. Known limit, stated: a test helper that wraps
 * the filesystem (`walk(dirA)` / `walk(dirB)`) is code to this census.
 */
const WORLD_MODULES: ReadonlySet<string> = new Set([
	'fs',
	'node:fs',
	'fs/promises',
	'node:fs/promises',
	'child_process',
	'node:child_process',
	'bun',
]);

/** Globals that read the world (a member of `Bun`, `fetch`). */
const WORLD_GLOBALS: ReadonlySet<string> = new Set(['Bun', 'fetch']);

/** Every local name a WORLD_MODULES import binds, plus WORLD_GLOBALS. */
function worldNames(program: AstNode): Set<string> {
	const names = new Set(WORLD_GLOBALS);
	for (const statement of program.body as AstNode[]) {
		const isWorld =
			statement.type === 'ImportDeclaration' &&
			WORLD_MODULES.has((statement.source as AstNode).value as string);
		if (!isWorld) continue;
		for (const specifier of statement.specifiers as AstNode[])
			names.add((specifier.local as AstNode).name as string);
	}
	return names;
}

function addSource(sources: Sources, name: string, node: unknown): void {
	if (node === null || node === undefined) return;
	const list = sources.get(name) ?? [];
	list.push(node as AstNode);
	sources.set(name, list);
}

/** A declarator, an `=`, a `for … of` head, or a filler call: who each feeds. */
const SOURCE_RECORDERS: Readonly<Record<string, (node: AstNode, sources: Sources) => void>> = {
	VariableDeclarator: (node, sources) => {
		for (const name of patternNames(node.id)) addSource(sources, name, node.init);
	},
	AssignmentExpression: (node, sources) => {
		for (const name of patternNames(node.left)) addSource(sources, name, node.right);
	},
	ForOfStatement: (node, sources) => recordLoopHead(node, sources),
	ForInStatement: (node, sources) => recordLoopHead(node, sources),
	CallExpression: (node, sources) => recordFiller(node, sources),
};

function recordSource(node: AstNode, sources: Sources): void {
	SOURCE_RECORDERS[node.type]?.(node, sources);
}

function recordLoopHead(node: AstNode, sources: Sources): void {
	const left = node.left as AstNode;
	const declarations = (left.declarations as AstNode[] | undefined) ?? [];
	const targets = left.type === 'VariableDeclaration' ? declarations.map((d) => d.id) : [left];
	for (const target of targets) {
		for (const name of patternNames(target)) addSource(sources, name, node.right);
	}
}

function recordFiller(node: AstNode, sources: Sources): void {
	const callee = node.callee as AstNode;
	if (callee?.type !== 'MemberExpression' || callee.computed === true) return;
	const receiver = callee.object as AstNode;
	if (receiver?.type !== 'Identifier' || !FILLERS.has(nameOf(callee.property))) return;
	for (const argument of node.arguments as AstNode[])
		addSource(sources, receiver.name as string, argument);
}

function collectSources(program: AstNode): Sources {
	const sources: Sources = new Map();
	walkAst(program, [], (node) => recordSource(node, sources));
	return sources;
}

/** `expect(x)[.not].matcher(…)`, or null. */
function matcherCallOf(node: AstNode): MatcherCall | null {
	if (node.type !== 'CallExpression') return null;
	const callee = node.callee as AstNode;
	if (callee?.type !== 'MemberExpression' || callee.computed === true) return null;
	const { object, negated } = unwrapModifiers(callee.object as AstNode);
	if (object?.type !== 'CallExpression' || nameOf(object.callee) !== 'expect') return null;
	return {
		subject: (object.arguments as AstNode[])[0],
		matcher: nameOf(callee.property),
		negated,
		args: node.arguments as AstNode[],
		line: (node.loc as { start: { line: number } }).start.line,
	};
}

/** The chain between `expect(x)` and its matcher: `.not`, and the promise forms `.resolves` / `.rejects`. */
const MODIFIERS: ReadonlySet<string> = new Set(['not', 'resolves', 'rejects']);

function unwrapModifiers(node: AstNode): { object: AstNode; negated: boolean } {
	let object = node;
	let negated = false;
	while (
		object?.type === 'MemberExpression' &&
		object.computed !== true &&
		MODIFIERS.has(nameOf(object.property))
	) {
		negated ||= nameOf(object.property) === 'not';
		object = object.object as AstNode;
	}
	return { object, negated };
}

function isEmptyArray(node: AstNode | undefined): boolean {
	return node?.type === 'ArrayExpression' && (node.elements as unknown[]).length === 0;
}

function positiveNumber(node: AstNode | undefined): boolean {
	return node?.type === 'NumericLiteral' && (node.value as number) > 0;
}

/** The properties that count a collection: `.length` (arrays, strings), `.size` (Set, Map). */
const COUNTS: ReadonlySet<string> = new Set(['length', 'size']);

function readsLength(node: AstNode | undefined): boolean {
	return node?.type === 'MemberExpression' && COUNTS.has(nameOf(node.property));
}

/** An empty array, an empty object, or an empty Set / Map. */
function isEmptyValue(node: AstNode | undefined): boolean {
	const emptyObject =
		node?.type === 'ObjectExpression' && (node.properties as unknown[]).length === 0;
	return emptyObject || isEmptyArray(node) || isEmptyCollection(node);
}

/** `expect(x.length | x.size)` compared with 0. */
function countIsZero(call: MatcherCall): boolean {
	return readsLength(call.subject) && numberOf(call.args[0]) === 0;
}

/** The method a call expression calls (`join` of `x.join(', ')`), or ''. */
function calledMethod(node: AstNode | undefined): string {
	const callee = node?.type === 'CallExpression' ? (node.callee as AstNode) : undefined;
	const member = callee?.type === 'MemberExpression' || callee?.type === 'OptionalMemberExpression';
	return member && callee?.computed !== true ? nameOf(callee?.property) : '';
}

/** `''` or an empty template. */
function isEmptyString(node: AstNode | undefined): boolean {
	if (node?.type === 'StringLiteral') return node.value === '';
	return (
		node?.type === 'TemplateLiteral' &&
		(node.expressions as unknown[]).length === 0 &&
		((node.quasis as AstNode[])[0]?.value as { cooked?: string } | undefined)?.cooked === ''
	);
}

/** A boolean literal's value, or null. */
function booleanOf(node: AstNode | undefined): boolean | null {
	return node?.type === 'BooleanLiteral' ? (node.value as boolean) : null;
}

/** `expect(x.join(sep)).toBe('')`: the joined census is empty. */
function joinedIsEmpty(call: MatcherCall): boolean {
	return calledMethod(call.subject) === 'join' && isEmptyString(call.args[0]);
}

/** `expect(x.some(bad)).toBe(false)` / `expect(x.every(ok)).toBe(true)`: true of an empty census. */
function noneOffends(call: MatcherCall): boolean {
	const expected = { some: false, every: true }[calledMethod(call.subject)];
	return expected !== undefined && booleanOf(call.args[0]) === expected;
}

/** `expect(x.length === 0).toBe(true)` (either side, `==` too). */
function comparedEmpty(call: MatcherCall): boolean {
	const subject = call.subject;
	const equality =
		subject?.type === 'BinaryExpression' && ['===', '=='].includes(subject.operator as string);
	return equality && zeroCountSides(subject) && booleanOf(call.args[0]) === true;
}

/** One side counts a collection, the other is 0. */
function zeroCountSides(comparison: AstNode): boolean {
	const [left, right] = [comparison.left as AstNode, comparison.right as AstNode];
	return (
		(readsLength(left) && numberOf(right) === 0) || (readsLength(right) && numberOf(left) === 0)
	);
}

/** Every spelling of "nothing was found" that a scalar matcher can make. */
function scalarEmptiness(call: MatcherCall): boolean {
	return countIsZero(call) || joinedIsEmpty(call) || noneOffends(call) || comparedEmpty(call);
}

/** `new Set()` / `new Map()` with nothing in it. */
function isEmptyCollection(node: AstNode | undefined): boolean {
	return (
		node?.type === 'NewExpression' &&
		['Set', 'Map'].includes(nameOf(node.callee)) &&
		(node.arguments as unknown[]).length === 0
	);
}

/** A literal number (a negative one included), or null for anything else. */
function numberOf(node: AstNode | undefined): number | null {
	if (node?.type === 'NumericLiteral') return node.value as number;
	const negated = node?.type === 'UnaryExpression' && node.operator === '-';
	return negated && (node.argument as AstNode).type === 'NumericLiteral'
		? -((node.argument as AstNode).value as number)
		: null;
}

/** Every spelling of "this holds nothing" — a rewrite to another one is not a fix. */
const VERDICT_SPELLINGS: Readonly<Record<string, (call: MatcherCall) => boolean>> = {
	toEqual: (call) => isEmptyValue(call.args[0]) || scalarEmptiness(call),
	toStrictEqual: (call) => isEmptyValue(call.args[0]) || scalarEmptiness(call),
	toHaveLength: (call) => numberOf(call.args[0]) === 0,
	toBe: scalarEmptiness,
	toBeEmpty: () => true,
};

/**
 * Is this matcher call an emptiness VERDICT? `toEqual([])` and every equivalent spelling:
 * `toStrictEqual([])`, `{}`, an empty Set / Map, `toHaveLength(0)`, `toBeEmpty()`,
 * `expect(x.length | x.size)` `.toBe(0)` / `.toEqual(0)`, `expect(x.join(…)).toBe('')`,
 * `expect(x.some(…)).toBe(false)`, `expect(x.every(…)).toBe(true)`,
 * `expect(x.length === 0).toBe(true)` — through `.resolves` / `.rejects`.
 */
function isVerdict(call: MatcherCall): boolean {
	return !call.negated && (VERDICT_SPELLINGS[call.matcher]?.(call) ?? false);
}

/**
 * Matchers that pass only when the subject HOLDS something — for the two comparisons, only
 * with a bound that excludes empty (`>= 0` and `> -1` hold for an empty census too; a
 * non-literal bound is taken on trust).
 */
const HOLDS_SOMETHING: Readonly<Record<string, (bound: number | null) => boolean>> = {
	toBeGreaterThan: (bound) => bound === null || bound >= 0,
	toBeGreaterThanOrEqual: (bound) => bound === null || bound > 0,
	toContain: () => true,
	toContainEqual: () => true,
};

/** Matchers that compare the subject with an expected value. */
const EQUALITY: ReadonlySet<string> = new Set(['toEqual', 'toStrictEqual', 'toMatchObject']);

/** A non-empty array literal: comparing a census with it proves the census read something. */
function isNonEmptyArray(node: AstNode | undefined): boolean {
	return node?.type === 'ArrayExpression' && (node.elements as unknown[]).length > 0;
}

/** Is this matcher call a FLOOR (proof the census counted something)? */
function isFloor(call: MatcherCall): boolean {
	if (call.negated) return call.matcher === 'toEqual' && isEmptyArray(call.args[0]);
	const holds = HOLDS_SOMETHING[call.matcher];
	return holds !== undefined ? holds(numberOf(call.args[0])) : isCountedFloor(call);
}

/** A floor by its expected value: a non-empty literal, a positive length. */
function isCountedFloor(call: MatcherCall): boolean {
	const expected = call.args[0];
	if (EQUALITY.has(call.matcher)) return isNonEmptyArray(expected);
	if (call.matcher === 'toHaveLength') return positiveNumber(expected);
	return call.matcher === 'toBe' && readsLength(call.subject) && positiveNumber(expected);
}

type SpineStep = (node: AstNode, binding: Binding, out: Set<string>) => Set<string>;

/**
 * A member read: `x.items` follows `x` — unless `x` is an import / global, whose members are
 * each a census of their own (`fixtures.items` is not `fixtures.other`); `.length` / `.size`
 * count the root itself.
 */
const followMember: SpineStep = (node, binding, out) => {
	const dotted = namespaceRead(node, binding);
	return dotted === null ? spineOf(node.object, binding, out) : out.add(dotted);
};
const followParts =
	(...keys: string[]): SpineStep =>
	(node, binding, out) => {
		for (const key of keys) spineOf(node[key], binding, out);
		return out;
	};

/** How the spine continues through each node type; any other type ends it. */
const SPINE_STEPS: Readonly<Record<string, SpineStep>> = {
	Identifier: (node, binding, out) => spineOfName(node.name as string, binding, out),
	MemberExpression: followMember,
	OptionalMemberExpression: followMember,
	CallExpression: (node, binding, out) => spineOfCall(node, binding, out),
	NewExpression: (node, binding, out) => spineOfCall(node, binding, out),
	// `const hits = () => census.filter(…)`: an expression-bodied arrow's body is its value.
	ArrowFunctionExpression: (node, binding, out) =>
		(node.body as AstNode).type === 'BlockStatement' ? out : spineOf(node.body, binding, out),
	ArrayExpression: (node, binding, out) => {
		for (const element of node.elements as unknown[]) spineOf(element, binding, out);
		return out;
	},
	SpreadElement: followParts('argument'),
	ConditionalExpression: followParts('consequent', 'alternate'),
	LogicalExpression: followParts('left', 'right'),
};

/** A floor's census: the subject's receiver / callee chain through its feeding locals. */
function spineOf(node: unknown, binding: Binding, out: Set<string>): Set<string> {
	const current = node as AstNode | undefined;
	if (current === undefined || current === null) return out;
	if (TRANSPARENT.has(current.type))
		return spineOf(current.expression ?? current.argument, binding, out);
	return SPINE_STEPS[current.type]?.(current, binding, out) ?? out;
}

function spineOfName(name: string, binding: Binding, out: Set<string>): Set<string> {
	if (out.has(name)) return out;
	out.add(name);
	for (const source of binding.sources.get(name) ?? []) spineOf(source, binding, out);
	return out;
}

/** The root a call's callee hangs from: `f` in `f(…)`, `ns` in `ns.member(…)`. */
/** The root a call's callee hangs from: `f` in `f(…)`, `fs` in `fs.promises.readdir(…)`. */
function calleeRoot(call: AstNode): string {
	let root = call.callee as AstNode;
	while (root?.type === 'MemberExpression' || root?.type === 'OptionalMemberExpression')
		root = root.object as AstNode;
	return root?.type === 'Identifier' ? (root.name as string) : '';
}

/**
 * Methods whose result is derived from their RECEIVER, element by element — the census is
 * the receiver (`files.filter(…)` reads `files`), never the method.
 */
const COLLECTION_METHODS: ReadonlySet<string> = new Set([
	'filter',
	'map',
	'flatMap',
	'find',
	'findLast',
	'findIndex',
	'some',
	'every',
	'slice',
	'sort',
	'toSorted',
	'reverse',
	'toReversed',
	'concat',
	'flat',
	'keys',
	'values',
	'entries',
	'reduce',
	'includes',
	'at',
	'join',
	'split',
	'trim',
	'match',
	'matchAll',
]);

/** `<receiver>.filter(…)` and its kin: a call whose result is its receiver's data. */
function isCollectionCall(call: AstNode): boolean {
	const callee = call.callee as AstNode;
	const member = callee?.type === 'MemberExpression' || callee?.type === 'OptionalMemberExpression';
	return member && callee.computed !== true && COLLECTION_METHODS.has(nameOf(callee.property));
}

function spineOfCall(call: AstNode, binding: Binding, out: Set<string>): Set<string> {
	const rootName = calleeRoot(call);
	if (PASS_THROUGH_GLOBALS.has(rootName))
		return spineOf((call.arguments as AstNode[])[0], binding, out);
	if (isCollectionCall(call)) return spineOf((call.callee as AstNode).object, binding, out);
	if (readsWorld(call, binding))
		return innerWorldCalls(call.callee, binding, out.add(callKey(call, binding)));
	if (isKeyedCall(call, binding)) return out.add(callKey(call, binding));
	return spineOf(call.callee, binding, out);
}

/**
 * The world reads a chained world read is built on, each keyed as the floor side keys it:
 * `execSync(cmd).toString()` reads `execSync(cmd)` too, and a floor over `execSync(cmd)`
 * reaches it. Only the CALLS of the chain — never its root name, never a constructor.
 */
function innerWorldCalls(node: unknown, binding: Binding, out: Set<string>): Set<string> {
	let link = node as AstNode | undefined;
	while (link?.type === 'MemberExpression' || link?.type === 'OptionalMemberExpression')
		link = link.object as AstNode;
	// A constructed reader (`new Glob(pattern)`) reads nothing yet: the read is the call on it.
	return link?.type === 'CallExpression' ? spineOfCall(link, binding, out) : out;
}

/**
 * The name a call chain hangs from, through members, calls and `new`: `Glob` of
 * `new Glob('**').scanSync(dir)`, `fs` of `fs.promises.readdir(dir)`.
 */
function chainRoot(call: AstNode): string {
	let node = call.callee as AstNode | undefined;
	while (node !== undefined && node.type !== 'Identifier') {
		const next = CHAIN_LINKS[node.type];
		node = next === undefined ? undefined : (node[next] as AstNode);
	}
	return node === undefined ? '' : (node.name as string);
}

/** How chainRoot steps from a node to the one it hangs from. */
const CHAIN_LINKS: Readonly<Record<string, string>> = {
	MemberExpression: 'object',
	OptionalMemberExpression: 'object',
	CallExpression: 'callee',
	OptionalCallExpression: 'callee',
	NewExpression: 'callee',
};

/** A call that is a census of its own: into an import / global, or reading the world. */
function isKeyedCall(call: AstNode, binding: Binding): boolean {
	return isUnfed(calleeRoot(call), binding.sources) || readsWorld(call, binding);
}

/**
 * Does this call read the world? Its chain hangs from a WORLD_MODULES import or global, or
 * from a local fed ONLY by world reads (`const glob = new Glob('**'); glob.scanSync(dir)`).
 */
function readsWorld(call: AstNode, binding: Binding): boolean {
	const root = chainRoot(call);
	return binding.world.has(root) || isWorldLocal(root, binding);
}

/** A local whose every source is a world read itself (one step: no local-of-local chains). */
function isWorldLocal(name: string, binding: Binding): boolean {
	const sources = (binding.sources.get(name) ?? []) as AstNode[];
	return sources.length > 0 && sources.every((source) => isDirectWorldRead(source, binding));
}

function isDirectWorldRead(source: AstNode | undefined, binding: Binding): boolean {
	const call = source?.type === 'CallExpression' || source?.type === 'NewExpression';
	return call && binding.world.has(chainRoot(source as AstNode));
}

/** A name no local feeds — an import or a global. */
function isUnfed(name: string, sources: Sources): boolean {
	return name !== '' && !PASS_THROUGH_GLOBALS.has(name) && !sources.has(name);
}

/**
 * A call to an import or a global (`listTools()`, `fs.readdirSync(dir)`) is a census of its
 * own. A call into code is keyed by its CALLEE: a positive control over the same helper
 * (`recordsWithKey('A')` has one) floors its verdicts (`recordsWithKey('B')` has none). A
 * call that reads the world (WORLD_MODULES) is keyed by the WHOLE call: `readFileSync(A)` is
 * not `readFileSync(join(dir, rel))`.
 */
function callKey(call: AstNode, binding: Binding): string {
	const perArgument = readsWorld(call, binding);
	const { start, end } = (perArgument ? call : call.callee) as {
		start?: number;
		end?: number;
	};
	return `call:${binding.text.slice(start ?? 0, end ?? 0).replace(/\s+/g, '')}`;
}

/** Is `ancestors` inside a CALLBACK — a function passed as a call's argument? */
function insideCallback(ancestors: readonly AstNode[]): boolean {
	return ancestors.some(
		(node, at) =>
			FUNCTIONS.has(node.type) &&
			at > 0 &&
			((ancestors[at - 1] as AstNode).arguments as AstNode[] | undefined)?.includes(node) === true,
	);
}

/** `ns.member` read (not called) off a name no local feeds: the census it names. */
function namespaceRead(node: AstNode, binding: Binding): string | null {
	const root = unfedRootOf(node, binding);
	const member = root === null ? '' : nameOf(node.property);
	// `.length` / `.size` count the root itself; `.filter(…)` and its kin read the root.
	const ownCensus = member !== '' && !COUNTS.has(member) && !COLLECTION_METHODS.has(member);
	return ownCensus ? `${root}.${member}` : null;
}

/** The name `x` of a plain `x.member` read when no local feeds `x`, else null. */
function unfedRootOf(node: AstNode, binding: Binding): string | null {
	if (node.type !== 'MemberExpression' || node.computed === true) return null;
	const root = node.object as AstNode;
	const name = root?.type === 'Identifier' ? (root.name as string) : '';
	return isUnfed(name, binding.sources) ? name : null;
}

/** Function nodes whose parameters are local to a callback, never census data. */
const FUNCTIONS: ReadonlySet<string> = new Set([
	'ArrowFunctionExpression',
	'FunctionExpression',
	'FunctionDeclaration',
]);

/** What a verdict's walk has gathered: its census names, the callback-local names, the locals left to follow. */
interface FlowState {
	seen: Set<string>;
	bound: Set<string>;
	pending: unknown[];
}

/** A function's own parameters are local to it — a callback's `(f) =>` is never census data. */
function bindParams(node: AstNode, state: FlowState): void {
	if (!FUNCTIONS.has(node.type)) return;
	for (const param of node.params as AstNode[])
		for (const name of patternNames(param)) state.bound.add(name);
}

/** An import / global call is its callee's census — unless a callback makes it per element. */
function recordCall(
	node: AstNode,
	ancestors: readonly AstNode[],
	binding: Binding,
	state: FlowState,
): void {
	const isCall = node.type === 'CallExpression' || node.type === 'NewExpression';
	if (!isCall || isCollectionCall(node) || insideCallback(ancestors)) return;
	if (isKeyedCall(node, binding)) state.seen.add(callKey(node, binding));
}

/** An import's callee is its call's census (callKey); an import read as `ns.member`, the member's. */
function keyedElsewhere(node: AstNode, parent: AstNode | undefined, binding: Binding): boolean {
	if (parent?.callee === node) return true;
	return parent?.object === node && namespaceRead(parent, binding) !== null;
}

/** Is this identifier a name the walk skips: no reference, callback-local, seen, or an import's callee? */
function skippedName(
	node: AstNode,
	parent: AstNode | undefined,
	binding: Binding,
	state: FlowState,
): boolean {
	const name = node.name as string;
	if (isNameOnly(node, parent) || state.bound.has(name) || state.seen.has(name)) return true;
	return isUnfed(name, binding.sources) && keyedElsewhere(node, parent, binding);
}

/** A name the subject reads: added, and its feeding locals queued. */
function recordName(
	node: AstNode,
	parent: AstNode | undefined,
	binding: Binding,
	state: FlowState,
): void {
	if (node.type !== 'Identifier' || skippedName(node, parent, binding, state)) return;
	const name = node.name as string;
	state.seen.add(name);
	state.pending.push(...(binding.sources.get(name) ?? []));
}

/** One node of a verdict's subject: the census names it contributes. */
function flowStep(
	node: AstNode,
	ancestors: readonly AstNode[],
	binding: Binding,
	state: FlowState,
): void {
	const parent = ancestors.at(-1);
	bindParams(node, state);
	recordCall(node, ancestors, binding, state);
	const dotted = parent?.callee === node ? null : namespaceRead(node, binding);
	if (dotted !== null) state.seen.add(dotted);
	recordName(node, parent, binding, state);
}

/**
 * A verdict's data: every name its subject reads, through the feeding locals — never a
 * callback's own parameter (a `(f) => …` reads its element, not some other `f`), and an
 * import / global call as its callee (callKey) — never one made inside a callback.
 */
function flowOf(subject: AstNode | undefined, binding: Binding): Set<string> {
	const state = {
		seen: new Set<string>(),
		bound: new Set<string>(),
		pending: [subject] as unknown[],
	};
	while (state.pending.length > 0) {
		walkAst(state.pending.pop(), [], (node, ancestors) =>
			flowStep(node, ancestors, binding, state),
		);
	}
	return state.seen;
}

/** Every `toEqual([])` verdict in one test file, and whether a floor reaches its census. */
export function emptinessVerdicts(file: string, source: string): EmptinessVerdict[] {
	const program = parseTestProgram(file, source);
	const binding: Binding = {
		sources: collectSources(program),
		world: worldNames(program),
		text: source,
	};
	const calls: MatcherCall[] = [];
	walkAst(program, [], (node) => {
		const call = matcherCallOf(node);
		if (call !== null) calls.push(call);
	});
	const census = new Set<string>();
	for (const call of calls.filter(isFloor)) spineOf(call.subject, binding, census);
	const lines = source.split('\n');
	return calls.filter(isVerdict).map((call) => ({
		line: call.line,
		text: (lines[call.line - 1] ?? '').trim(),
		floored: [...flowOf(call.subject, binding)].some((name) => census.has(name)),
	}));
}
