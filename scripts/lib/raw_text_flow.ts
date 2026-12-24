/**
 * THE RAW-TEXT DATAFLOW CENSUS (Q1.4, P2-23) — where the text of a CAUGHT value reaches
 * a payload.
 *
 * "Raw exception text" is not a spelling: a catch parameter under ANY name, read as text
 * (`.message`, `.stack`, `String(e)`, `` `${e}` ``, `e + ''`, `e.toString()`, a helper
 * that returns its argument's message) is raw text, and so is every local that holds it.
 * The census follows that text — through templates, concatenation, conditionals, string
 * methods and an array's own methods (`map`, `filter`, `join`…) — to where it lands:
 *
 *  - `property` a value of an object literal (any key)   `{ msg: text }`, `{ text }`
 *  - `element`  an element of an array literal            `[text]`
 *  - `push`     an argument of `.push` / `.unshift`       `errors.push(text)`
 *  - `return`   a returned value / an arrow body          `.catch((e) => e.message)`
 *  - `assign`   a write to a member                        `report.msg = text`
 *  - `call`     an argument of a call that stores or sends it: `.set` / `.add` (a Map, a
 *               Set, Headers), `.enqueue` / `.write` / `.send` / `.end`, `postMessage`,
 *               `new Response(text)`
 *  - `field`    a positional argument of a repo class's constructor that COPIES it into a
 *               field (below) — under a `throw` too, whatever the class is called
 *
 * Not sinks — the text's two honest homes: the LOG (anything inside a call of a log door:
 * `console.*`, `process.stdout|stderr.write`, and the exported functions of the logger
 * modules that WRITE and answer nothing — derived from their source; a formatter that
 * returns text is data, not a door) and a TYPED THROW (a `throw`, and the log-only fields
 * of an Error constructor: positional arguments and the `message` / `cause` /
 * `coordinates` keys — `details` and `publicMessage` reach the wire, so they ARE sinks).
 *
 * The sources are a `catch (e)` binding (an identifier or a destructuring pattern), the
 * first parameter of a `.catch(fn)` / second of `.then(_, fn)` callback, and the first
 * parameter of an `'error'` listener (`.on('error', fn)`, `.once`, `addEventListener`…).
 * A caught VALUE is followed through aliases (`const err = e as Error`, `e instanceof Error
 * ? e : …`), its `cause` chain and member stores in the same function (`watch.error = e`);
 * its TEXT is `.message` / `.stack`, its members and destructured keys by the member rule
 * below, and every expression above. A helper is followed ACROSS files: a function whose return is raw text of a
 * parameter (`errorText(e)`) makes a call with a caught value raw text, and a function a
 * caught value — or raw text, or an object literal carrying either under a key — is PASSED
 * to is scanned with its parameter as the source, resolved through the importing file's
 * relative imports.
 *
 * A MEMBER of a caught value — read, or destructured (`const { detail } = e`, `catch
 * ({ detail })`) — is text by default: only its identity members (`code`, `name`, `status`,
 * `errno`, the registered body's keys…, NON_TEXT_MEMBERS) are not — unless the value is
 * NARROWED to a class the repo declares (a scanned file's at any depth, or a class file's —
 * `publication/`, `install/` — at module level): inside `x instanceof C`, a type guard
 * `isC(x)` (`x is C`), their `&&` / `||`, after an early exit `if (… || !(x instanceof C))
 * return|throw`, in the else of a denial, or through a parameter EVERY call passes a value
 * narrowed at that call (a parameter's declared type narrows nothing: a cast can feed it).
 * Then `x.reason`, `x.verdict`, `x.publicMessage` are the class's own fields — and so that
 * trust is earned, raw text handed POSITIONALLY to a constructor of such a class that COPIES
 * the parameter into a field (a parameter property, or a parameter read anywhere but in its
 * `super(…)`; inherited by a subclass without a constructor) is a `field` sink. A `.name ===
 * 'C'` check, a cast, or `instanceof` a class the repo does not declare (a driver's error)
 * narrows nothing: its `detail` / `hint` are text. A narrowing stops at the binding of its
 * name: a catch clause or function that rebinds `x` sees another value. `message`, `stack`
 * and the LOG-ONLY `coordinates` — and every member of `coordinates`, through a local or a
 * parameter that holds it — are text under ANY narrowing: a constructor admits raw text there.
 *
 * Text a path PROVES is not text is not: a `typeof v === 'number' | 'boolean' | 'bigint'`
 * test, or membership of a closed set the module declares or imports as a constant
 * (`REASONS.has(v)`, `LIST.includes(v)`, `Object.hasOwn(MAP, v)`, `v in MAP`) — by name or
 * member path (`typeof c.status === 'number' ? c.status : …`). That is how a reader names a
 * coordinate's token on the wire: it checks it against the owner's closed set.
 *
 * HONEST LIMITS — THE list (the TRIPWIRES row and ERRORS_SPEC §4.2 point here; a route it
 * does not follow is listed, never implied):
 *  - a callee that is not a top-level function of the corpus (a class method, `this.f(e)`,
 *    `ns.fn`, a dynamic import) is opaque: text passed to it lands only if the call is one
 *    of the sinks above (or a copying constructor); an argument of any OTHER call is not a
 *    landing;
 *  - `Promise.allSettled` `.reason` reads are not sources;
 *  - names, not types: a local SHADOWING a caught binding is followed as the binding;
 *    narrowing is matched by the class's NAME (two classes of one name are one);
 *  - a caught value stored into a Map / Set / array (`m.set('k', e)` then `m.get('k')`), a
 *    module-level variable, or a field written in one function and read in another is not
 *    followed;
 *  - a caught VALUE (not its text) handed to a constructor that copies it into a field is
 *    not followed into that field; an object argument's keys are judged as properties
 *    (`details` / `publicMessage` sinks, `message` / `cause` / `coordinates` the log);
 *  - a class's own fields are trusted under narrowing: a field it fills from anything but a
 *    positional constructor argument (a value it formats itself) is the class's word;
 *  - a CLASS FILE (`publication/`, `install/`) is read for its declarations only: its
 *    constructions and catches are not scanned, and a class declared inside one of its
 *    functions is not in view;
 *  - a closed set is trusted as declared: a module constant `Set` / array / object is not
 *    proven unchanged after its declaration;
 *  - an argument that is itself SPREAD into a repo function (`say(...parts)`) opens no
 *    parameter scope, and a rest parameter (`...parts`) is not one either; what a generator
 *    yields is judged where it is yielded, not where the generator is read;
 *  - an array method's CALLBACK parameter is not a source: the method's RESULT over raw text
 *    is text, an element reached inside the callback is not followed.
 */

import { dirname, join, normalize } from 'node:path';
import { parse } from '@babel/parser';
import { type AstNode, isNameOnly, nameOf, walkAst } from '../../test/helpers/ast_walk.ts';

export type RawSink =
	| 'property'
	| 'element'
	| 'push'
	| 'return'
	| 'yield'
	| 'assign'
	| 'call'
	| 'field';

export interface RawTextSite {
	line: number;
	sink: RawSink;
	/** For a sink reached through a parameter: the call that passed the raw text/value (`path:line`). */
	via?: string;
}

/** A file of the census: its repo-relative path and its source text. */
export interface CensusFile {
	path: string;
	source: string;
}

/** The modules whose exported functions are LOG DOORS (the text's legitimate home). */
export const LOG_DOOR_MODULES: readonly string[] = [
	'src/core/log/emit.ts',
	'src/core/log/sink.ts',
	'src/core/errors/log.ts',
	'src/core/errors/swallow.ts',
];

/** Error-constructor keys that are LOG-ONLY (dedalo_error.ts): never the wire. */
const ERROR_LOG_KEYS: ReadonlySet<string> = new Set(['message', 'cause', 'coordinates']);

/**
 * Members that are a caught value's text under ANY narrowing (an Error's own message and
 * stack: the log's, never the wire's). Every other member is text too unless it is an
 * identity member or the read is narrowed to a repo class (readsText).
 */
const TEXT_MEMBERS: ReadonlySet<string> = new Set(['message', 'stack', 'coordinates']);

/** Members that are a value's LOG-ONLY object: what they hold is text, member by member. */
const LOG_OBJECT_MEMBERS: ReadonlySet<string> = new Set(['coordinates']);

/**
 * Members of a caught value that never carry text: identity scalars, the registered body's
 * own keys, and the value chain (`cause`, followed as a value). Every OTHER member is text
 * unless the read is narrowed to a corpus class (readsText).
 */
const NON_TEXT_MEMBERS: ReadonlySet<string> = new Set([
	'code',
	'name',
	'status',
	'statusCode',
	'errno',
	'cause',
	'constructor',
	'retryable',
	'retryAfterMs',
	'category',
	'label_key',
	'request_id',
]);

/** Wrappers that carry a value through unchanged (`await` answers what it awaits). */
const TRANSPARENT =
	/^(AwaitExpression|TSAsExpression|TSNonNullExpression|TSSatisfiesExpression|TSTypeAssertion|ParenthesizedExpression)$/;

/** Expressions whose text is (part of) their operand's text (a `BinaryExpression` only for `+`). */
const TEXT_CARRIERS =
	/^(TemplateLiteral|BinaryExpression|ConditionalExpression|LogicalExpression)$/;

/** String methods whose result is (part of) the receiver's text. */
const TEXT_METHODS: ReadonlySet<string> = new Set([
	'slice',
	'substring',
	'substr',
	'trim',
	'trimStart',
	'trimEnd',
	'replace',
	'replaceAll',
	'toLowerCase',
	'toUpperCase',
	'padStart',
	'padEnd',
	'concat',
	'normalize',
	'split',
	'join',
	'at',
	// an ARRAY of raw text stays raw text through its own methods (`issues.map(…).join('\n')`)
	'map',
	'flatMap',
	'filter',
	'flat',
	'toSorted',
	'toReversed',
]);

function isTextCarrier(node: AstNode): boolean {
	return (
		TEXT_CARRIERS.test(node.type) && (node.type !== 'BinaryExpression' || node.operator === '+')
	);
}

export function parseSource(path: string, source: string): AstNode {
	try {
		const program = parse(source, {
			sourceType: 'module',
			plugins: ['typescript', 'decorators-legacy'],
			// a census plant may be a bare statement list; the corpus never relies on it
			allowReturnOutsideFunction: true,
		}).program as unknown as AstNode;
		return program;
	} catch (error) {
		throw new Error(`raw-text census: cannot parse ${path}`, { cause: error });
	}
}

function unwrap(node: unknown): AstNode | undefined {
	let current = (node ?? undefined) as AstNode | undefined;
	while (current !== undefined && TRANSPARENT.test(current.type)) {
		current = (current.expression ?? current.argument) as AstNode;
	}
	return current;
}

/** Raw-text helpers in reach: name → the parameter positions whose text the return carries. */
/**
 * A helper's raw-text positions: `i` — the parameter may be a caught VALUE or raw text, its
 * text is returned (`errorText(e)`); `-(i + 1)` — a TEXT parameter whose text is returned
 * transformed (`firstLine(text)`, `mask(text)`): a call carries raw text there only when
 * the argument already does.
 */
type HelperMap = ReadonlyMap<string, ReadonlySet<number>>;

/**
 * The built-in producers of a value's TEXT, by callee spelling: `String(x)`, and the
 * inspectors that print an Error whole — message, stack, cause chain (`Bun.inspect(x)`,
 * node:util's `inspect(x)`).
 */
/**
 * A helper position that returns its argument's text EVEN when the argument is narrowed to a
 * repo class (`String(e)` prints its message): `NARROWED + index`. A position without it
 * returns only fields a narrowing trusts (`wireMessage(e: DedaloError)` → `publicMessage`).
 */
const NARROWED = 1 << 16;

const BUILTIN_PRODUCERS: ReadonlyMap<string, ReadonlySet<number>> = new Map([
	['String', new Set([0, NARROWED])],
	['Bun.inspect', new Set([0, NARROWED])],
	['inspect', new Set([0, NARROWED])],
]);

/** What a scope knows: the caught VALUES, the locals holding TEXT, the raw-text helpers. */
interface Taint {
	values: Set<string>;
	texts: Set<string>;
	helpers: HelperMap;
	/** Objects that CARRY a caught value under a key (`report({ error })` → `input.error`). */
	carriers: Map<string, ReadonlySet<string>>;
	/** Objects that carry raw TEXT under a key (`refuse({ detail: e.message })` → `o.detail`). */
	textCarriers: Map<string, ReadonlySet<string>>;
	/** Values NARROWED for the whole region: a parameter every opening call narrowed (`f(e)` inside `e instanceof C`). */
	narrowed: ReadonlySet<string>;
}

/** A taint over the given values / texts, with nothing carried yet. */
function freshTaint(values: Iterable<string>, texts: Iterable<string>, helpers: HelperMap): Taint {
	return {
		values: new Set(values),
		texts: new Set(texts),
		helpers,
		carriers: new Map(),
		textCarriers: new Map(),
		narrowed: new Set(),
	};
}

/** `f(x)` or `f?.(x)` / `o?.f(x)`: the same call to the census. */
function isCall(node: AstNode): boolean {
	return node.type === 'CallExpression' || node.type === 'OptionalCallExpression';
}

/** A parameter without its default (`x = null` → `x`). */
function bareParam(param: AstNode | undefined): AstNode | undefined {
	return param?.type === 'AssignmentPattern' ? (param.left as AstNode) : param;
}

function isMemberNode(node: AstNode | undefined): node is AstNode {
	return node?.type === 'MemberExpression' || node?.type === 'OptionalMemberExpression';
}

/** The keys a carrier map holds for `object` (an identifier), or undefined. */
function keysOf(
	carriers: ReadonlyMap<string, ReadonlySet<string>>,
	object: unknown,
): ReadonlySet<string> | undefined {
	const bare = unwrap(object);
	return bare?.type === 'Identifier' ? carriers.get(bare.name as string) : undefined;
}

/** A caught value: a bound name, a carrier's key (`input.error`), or its `cause` chain (`e.cause`). */
function isValue(node: unknown, taint: Taint): boolean {
	const bare = unwrap(node);
	if (bare?.type === 'Identifier') return taint.values.has(bare.name as string);
	if (!isMemberNode(bare) || bare.computed === true) return false;
	const key = nameOf(bare.property);
	if (key === 'cause' && isValue(bare.object, taint)) return true;
	return keysOf(taint.carriers, bare.object)?.has(key) === true;
}

/** The value itself, or a `?:` / `??` / `||` that may yield it (`e instanceof Error ? e : …`). */
function isValueLike(node: unknown, taint: Taint): boolean {
	const bare = unwrap(node);
	const branches = valueBranches(bare);
	return branches === null
		? isValue(bare, taint)
		: branches.some((branch) => isValueLike(branch, taint));
}

/** The operands a `?:` / `??` / `||` may yield, or null for any other expression. */
function valueBranches(node: AstNode | undefined): unknown[] | null {
	if (node?.type === 'ConditionalExpression') return [node.consequent, node.alternate];
	return node?.type === 'LogicalExpression' ? [node.left, node.right] : null;
}

/** A scope's starting taint: its caught value, raw text, or the carrier that holds either. */
function scopeTaint(scope: CaughtScope, helpers: HelperMap): Taint {
	const taint = freshTaint([], scope.bound ?? [], helpers);
	if (scope.narrowed === true) taint.narrowed = new Set([scope.name]);
	seedBinding(taint, scope);
	return taint;
}

/** The scope's own binding in its taint: a carrier of keys, of text keys, or the value / text itself. */
function seedBinding(taint: Taint, scope: CaughtScope): void {
	if (scope.keys !== undefined) taint.carriers.set(scope.name, new Set(scope.keys));
	else if (scope.textKeys !== undefined)
		taint.textCarriers.set(scope.name, new Set(scope.textKeys));
	else if (scope.bound === undefined)
		(scope.text === true ? taint.texts : taint.values).add(scope.name);
}

/** The local names an object pattern binds for the given keys (`{ error: e }` → `e`). */
function patternValues(pattern: AstNode, keys: ReadonlySet<string>): string[] {
	if (pattern.type !== 'ObjectPattern') return [];
	return (pattern.properties as AstNode[])
		.filter((property) => property.type === 'ObjectProperty' && keys.has(nameOf(property.key)))
		.map((property) => unwrap(property.value))
		.filter((value) => value?.type === 'Identifier')
		.map((value) => (value as AstNode).name as string);
}

function isTextMember(node: AstNode, taint: Taint): boolean {
	if (!isMemberNode(node) || node.computed === true || !memberText(node, taint)) return false;
	// `typeof c.status === 'number' ? c.status : …` — the same narrowing as a name's, by path
	const path = pathOf(node);
	return path === '' || !isNarrowed(node, path, contextOf(node));
}

/** `a.b.c` for a chain of plain names and non-computed members (optional or not); else ''. */
function pathOf(node: unknown): string {
	const bare = unwrap(node);
	if (bare?.type === 'Identifier') return bare.name as string;
	if (!isMemberNode(bare) || bare.computed === true) return '';
	const object = pathOf(bare.object);
	return object === '' ? '' : `${object}.${nameOf(bare.property)}`;
}

function memberText(node: AstNode, taint: Taint): boolean {
	const key = nameOf(node.property);
	if (isValue(node.object, taint) && readsText(node, key, taint)) return true;
	if (isLogObjectMember(node, taint)) return true;
	return keysOf(taint.textCarriers, node.object)?.has(key) === true;
}

/**
 * A member of a value's LOG-ONLY object (`e.coordinates.why`): the constructor admits raw
 * text there (ERROR_LOG_KEYS), so what it holds is raw text under any narrowing.
 */
function isLogObjectMember(member: AstNode, taint: Taint): boolean {
	const bare = unwrap(member.object);
	if (bare?.type === 'Identifier') return isLogObjectName(member, bare, taint);
	if (!isMemberNode(bare) || bare.computed === true) return false;
	return LOG_OBJECT_MEMBERS.has(nameOf(bare.property)) && isValue(bare.object, taint);
}

/**
 * A text local that holds a log-only OBJECT (`const c = e.coordinates`, a parameter given
 * one): its members are text too. A member of a text STRING is `length` or a method
 * (isMethodOver), so a non-call member is read as text unless it is `length`.
 */
function isLogObjectName(member: AstNode, name: AstNode, taint: Taint): boolean {
	if (nameOf(member.property) === 'length') return false;
	if (PARENTS.get(member)?.callee === member) return false;
	return isTextName(name, taint);
}

/** A value is narrowed here: for the whole region (taint), or by a construct on the path. */
function isNarrowedValue(node: unknown, taint: Taint): boolean {
	const bare = unwrap(node);
	if (bare?.type !== 'Identifier') return false;
	const name = bare.name as string;
	return taint.narrowed.has(name) || isNarrowed(bare, name, contextOf(bare));
}

/**
 * A member of a caught value is TEXT unless it is one of the identity members, or the read
 * is NARROWED to a class the corpus declares (whose fields the engine authors — a
 * constructor that copies a parameter into a field makes `new X(text)` a sink, below).
 * `message` / `stack` are text under any narrowing.
 */
function readsText(member: AstNode, key: string, taint: Taint): boolean {
	if (TEXT_MEMBERS.has(key)) return true;
	if (NON_TEXT_MEMBERS.has(key)) return false;
	return !isTrustedRead(member) && !isNarrowedValue(member.object, taint);
}

// ---------------------------------------------------------------------------
// Narrowing: the corpus's own typed errors
// ---------------------------------------------------------------------------

/** Every node's parent and program, per parsed program (a census run's ASTs; nothing outlives them). */
const PARENTS = new WeakMap<AstNode, AstNode>();
const PROGRAMS = new WeakMap<AstNode, AstNode>();
/** A program's module-level constants and imports: the closed sets a membership test may name. */
const MODULE_CONSTANTS = new WeakMap<AstNode, ReadonlySet<string>>();
/** A scanned program's classes at ANY depth (a class declared inside a function included). */
const DECLARED_CLASSES = new WeakMap<AstNode, AstNode[]>();

function indexParents(program: AstNode): void {
	const classes: AstNode[] = [];
	walkAst(program, [], (node, ancestors) => {
		const parent = ancestors.at(-1);
		if (parent !== undefined) PARENTS.set(node, parent);
		PROGRAMS.set(node, program);
		if (declaredClassName(node) !== '') classes.push(node);
	});
	DECLARED_CLASSES.set(program, classes);
}

/** The corpus's own classes, its type guards (`isX(v): v is X`), and their constructors. */
interface ClassContext {
	classes: ReadonlyMap<string, AstNode>;
	guards: ReadonlyMap<string, { className: string; index: number }>;
	copied: Map<string, ReadonlySet<number>>;
}

/** The engine's typed error and its guard: trusted with or without the corpus in view. */
const BASE_CONTEXT: ClassContext = {
	classes: new Map(),
	guards: new Map([['isDedaloError', { className: 'DedaloError', index: 0 }]]),
	copied: new Map(),
};

const CONTEXTS = new WeakMap<AstNode, ClassContext>();
const TRUSTED_READS = new WeakMap<AstNode, boolean>();

function contextOf(node: AstNode): ClassContext {
	const program = PROGRAMS.get(node);
	return (program === undefined ? undefined : CONTEXTS.get(program)) ?? BASE_CONTEXT;
}

/**
 * The census's class context over its programs: every class (a scanned program's at any
 * depth, a class file's at module level) and every module-level type guard.
 */
function classContext(programs: ReadonlyMap<string, AstNode>): ClassContext {
	const context: ClassContext = {
		classes: new Map(),
		guards: new Map(BASE_CONTEXT.guards),
		copied: new Map(),
	};
	for (const program of programs.values()) learnDeclarations(program, context);
	return context;
}

function learnDeclarations(program: AstNode, context: ClassContext): void {
	const classes = context.classes as Map<string, AstNode>;
	const guards = context.guards as Map<string, { className: string; index: number }>;
	for (const node of DECLARED_CLASSES.get(program) ?? moduleDeclarations(program)) {
		const name = declaredClassName(node);
		if (name !== '') classes.set(name, node);
	}
	for (const { name, fn } of topLevelFunctions(program)) {
		const narrows = typeGuardOf(fn);
		if (narrows !== null) guards.set(name, narrows);
	}
}

/** A module's top-level declarations, through `export` / `export default`. */
function moduleDeclarations(program: AstNode): AstNode[] {
	return (program.body as AstNode[]).map((statement) =>
		/^Export(Named|Default)Declaration$/.test(statement.type)
			? ((statement.declaration as AstNode | null) ?? statement)
			: statement,
	);
}

function declaredClassName(node: AstNode): string {
	if (node.type !== 'ClassDeclaration' && node.type !== 'ClassExpression') return '';
	return nameOf(node.id as AstNode | undefined);
}

/** A function whose return type is `param is X`: what it narrows (class, parameter index). */
function typeGuardOf(fn: AstNode): { className: string; index: number } | null {
	const predicate = (fn.returnType as AstNode | undefined)?.typeAnnotation as AstNode | undefined;
	if (predicate?.type !== 'TSTypePredicate') return null;
	const reference = (predicate.typeAnnotation as AstNode | undefined)?.typeAnnotation as AstNode;
	const index = (fn.params as AstNode[]).findIndex(
		(param) => nameOf(param) === nameOf(predicate.parameterName as AstNode),
	);
	const className = nameOf(reference?.typeName as AstNode | undefined);
	return className === '' ? null : { className, index };
}

function isTrustedRead(member: AstNode): boolean {
	const cached = TRUSTED_READS.get(member);
	if (cached !== undefined) return cached;
	const object = unwrap(member.object);
	const name = object?.type === 'Identifier' ? (object.name as string) : '';
	const trusted = name !== '' && isNarrowed(member, name, contextOf(member));
	TRUSTED_READS.set(member, trusted);
	return trusted;
}

/** Does any enclosing construct narrow `name` to a corpus class on the path to `node`? */
function isNarrowed(node: AstNode, name: string, context: ClassContext): boolean {
	let child = node;
	for (let parent = PARENTS.get(child); parent !== undefined; parent = PARENTS.get(child)) {
		if (narrowsAt(parent, child, { name, context })) return true;
		// past the binding of `name` it is ANOTHER value: an outer narrowing does not reach in
		if (bindsName(parent, name.split('.')[0] as string)) return false;
		child = parent;
	}
	return false;
}

/** Does this node bind `name` — a catch clause's parameter, or a function's? */
function bindsName(node: AstNode, name: string): boolean {
	if (node.type === 'CatchClause')
		return bindingNames(node.param as AstNode | undefined).includes(name);
	if (!FUNCTION_TYPES.test(node.type)) return false;
	return (node.params as AstNode[]).some((param) => bindingNames(param).includes(name));
}

interface Narrowing {
	name: string;
	context: ClassContext;
}

/** The constructs that narrow on the path: a branch of a test, or an early-exit guard before it. */
function narrowsAt(parent: AstNode, child: AstNode, on: Narrowing): boolean {
	const narrows = NARROWING_PARENTS[parent.type];
	return narrows === undefined ? false : narrows(parent, child, on);
}

/** Per parent type: does the path through `child` see `name` narrowed? */
const NARROWING_PARENTS: Readonly<
	Record<string, (parent: AstNode, child: AstNode, on: Narrowing) => boolean>
> = {
	IfStatement: (parent, child, on) => branchNarrows(parent, child, on),
	ConditionalExpression: (parent, child, on) => branchNarrows(parent, child, on),
	LogicalExpression: (parent, child, on) =>
		parent.operator === '&&' && parent.right === child && asserts(parent.left, on),
	BlockStatement: (parent, child, on) => guardedBefore(parent.body as AstNode[], child, on),
};

function guardedBefore(statements: AstNode[], child: AstNode, on: Narrowing): boolean {
	return statements
		.slice(0, statements.indexOf(child))
		.some((statement) => exitsUnless(statement, on));
}

function branchNarrows(test: AstNode, child: AstNode, on: Narrowing): boolean {
	if (test.consequent === child) return asserts(test.test, on);
	return test.alternate === child && denies(test.test, on);
}

/** `if (!(e instanceof X)) return …;` — everything after it sees `e` narrowed. */
function exitsUnless(statement: AstNode, on: Narrowing): boolean {
	if (statement.type !== 'IfStatement' || statement.alternate != null) return false;
	return denies(statement.test, on) && exits(statement.consequent as AstNode);
}

function exits(statement: AstNode | undefined): boolean {
	if (statement?.type === 'BlockStatement') return exits((statement.body as AstNode[]).at(-1));
	return statement !== undefined && /^(Return|Throw|Continue|Break)Statement$/.test(statement.type);
}

/** Is the test TRUE whenever `name` is NOT the class (`!(e instanceof X)`, `a || !isX(e)`)? */
function denies(test: unknown, on: Narrowing): boolean {
	const bare = unwrap(test);
	if (bare?.type === 'LogicalExpression' && bare.operator === '||') {
		return denies(bare.left, on) || denies(bare.right, on);
	}
	return bare?.type === 'UnaryExpression' && bare.operator === '!' && asserts(bare.argument, on);
}

/** Does the test hold only when `name` is a corpus class (`instanceof X`, `isX(name)`, their `&&` / `||`)? */
function asserts(test: unknown, on: Narrowing): boolean {
	const bare = unwrap(test);
	if (bare?.type === 'LogicalExpression') return logicalAsserts(bare, on);
	if (bare?.type === 'BinaryExpression') return BINARY_ASSERTS.some((test) => test(bare, on));
	return bare?.type === 'CallExpression' && CALL_ASSERTS.some((test) => test(bare, on));
}

/** `e instanceof X`, `typeof v === 'number'`, `v in MAP`. */
const BINARY_ASSERTS: readonly ((test: AstNode, on: Narrowing) => boolean)[] = [
	(test, on) => instanceAsserts(test, on),
	(test, on) => typeofAsserts(test, on),
	(test, on) => test.operator === 'in' && closedSetHolds(test.right, test.left, on),
];

/** `isX(e)` (a type guard), `SET.has(v)`, `Object.hasOwn(MAP, v)`. */
const CALL_ASSERTS: readonly ((call: AstNode, on: Narrowing) => boolean)[] = [
	(call, on) => guardAsserts(call, on),
	(call, on) => membershipAsserts(call, on),
];

/** The membership methods of a closed collection: `SET.has(v)`, `ARRAY.includes(v)`. */
const MEMBERSHIP_METHODS: ReadonlySet<string> = new Set(['has', 'includes']);

/** Types whose value is never text: a `typeof` test to one of them narrows a text local away. */
const NON_TEXT_TYPES: ReadonlySet<string> = new Set(['number', 'boolean', 'bigint']);

/** `typeof name === 'number'` (either side). */
function typeofAsserts(test: AstNode, on: Narrowing): boolean {
	if (test.operator !== '===' && test.operator !== '==') return false;
	const [left, right] = [unwrap(test.left), unwrap(test.right)];
	const typed = (side: AstNode | undefined, other: AstNode | undefined) =>
		side?.type === 'UnaryExpression' &&
		side.operator === 'typeof' &&
		pathOf(side.argument) === on.name &&
		NON_TEXT_TYPES.has(String(other?.value));
	return typed(left, right) || typed(right, left);
}

/** `SET.has(name)` / `ARRAY.includes(name)` / `Object.hasOwn(MAP, name)` over a module's own constant. */
function membershipAsserts(call: AstNode, on: Narrowing): boolean {
	const callee = unwrap(call.callee);
	const [first, second] = call.arguments as AstNode[];
	if (memberCalleeName(call) === 'Object.hasOwn') return closedSetHolds(first, second, on);
	if (!isMemberNode(callee) || !MEMBERSHIP_METHODS.has(nameOf(callee.property))) return false;
	return closedSetHolds(callee.object, first, on);
}

/** Is `set` a module-level constant (declared or imported) and `member` the narrowed name? */
function closedSetHolds(set: unknown, member: unknown, on: Narrowing): boolean {
	const bare = unwrap(set);
	if (bare?.type !== 'Identifier' || pathOf(member) !== on.name) return false;
	const program = PROGRAMS.get(bare);
	return program !== undefined && moduleConstants(program).has(bare.name as string);
}

/** A program's module-level `const` names and imported bindings (cached per program). */
function moduleConstants(program: AstNode): ReadonlySet<string> {
	const cached = MODULE_CONSTANTS.get(program);
	if (cached !== undefined) return cached;
	const names = new Set(moduleDeclarations(program).flatMap(constantNames));
	MODULE_CONSTANTS.set(program, names);
	return names;
}

function constantNames(statement: AstNode): string[] {
	if (statement.type === 'ImportDeclaration') {
		return (statement.specifiers as AstNode[]).map((specifier) => nameOf(specifier.local));
	}
	if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const') return [];
	return (statement.declarations as AstNode[]).flatMap((declarator) =>
		bindingNames(declarator.id as AstNode),
	);
}

function logicalAsserts(test: AstNode, on: Narrowing): boolean {
	if (test.operator === '&&') return asserts(test.left, on) || asserts(test.right, on);
	return test.operator === '||' && asserts(test.left, on) && asserts(test.right, on);
}

function instanceAsserts(test: AstNode, on: Narrowing): boolean {
	if (test.operator !== 'instanceof' || nameOf(unwrap(test.left)) !== on.name) return false;
	return isTrustedClass(nameOf(unwrap(test.right)), on.context);
}

function guardAsserts(call: AstNode, on: Narrowing): boolean {
	const guard = on.context.guards.get(nameOf(unwrap(call.callee)));
	if (guard === undefined || !isTrustedClass(guard.className, on.context)) return false;
	return nameOf(unwrap((call.arguments as AstNode[])[guard.index])) === on.name;
}

function isTrustedClass(name: string, context: ClassContext): boolean {
	return name === 'DedaloError' || context.classes.has(name);
}

/**
 * The positional constructor arguments a corpus class COPIES into its own fields (a
 * parameter property, or a parameter read anywhere but in its `super(…)` call): raw text
 * there is a field the narrowing above would trust — so it is a sink. A class without a
 * constructor inherits its corpus parent's.
 */
function copiedPositions(
	name: string,
	context: ClassContext,
	seen = new Set<string>(),
): ReadonlySet<number> {
	const known = context.copied.get(name);
	if (known !== undefined) return known;
	const declaration = context.classes.get(name);
	if (declaration === undefined || seen.has(name)) return new Set();
	seen.add(name);
	const ctor = constructorOf(declaration);
	const copied =
		ctor === undefined
			? copiedPositions(nameOf(declaration.superClass as AstNode | undefined), context, seen)
			: paramsCopied(ctor);
	context.copied.set(name, copied);
	return copied;
}

function constructorOf(declaration: AstNode): AstNode | undefined {
	const members = ((declaration.body as AstNode).body as AstNode[]) ?? [];
	return members.find((member) => member.type === 'ClassMethod' && member.kind === 'constructor');
}

function paramsCopied(ctor: AstNode): ReadonlySet<number> {
	const copied = new Set<number>();
	(ctor.params as AstNode[]).forEach((param, index) => {
		if (param.type === 'TSParameterProperty' || paramReadOutsideSuper(param, ctor))
			copied.add(index);
	});
	return copied;
}

function paramReadOutsideSuper(param: AstNode, ctor: AstNode): boolean {
	const names = new Set(bindingNames(param));
	let read = false;
	walkAst(ctor.body, [], (node, ancestors) => {
		if (node.type !== 'Identifier' || !names.has(node.name as string)) return;
		if (isNameOnly(node, ancestors.at(-1))) return;
		read ||= !ancestors.some((ancestor) => isSuperCall(ancestor));
	});
	return read;
}

function isSuperCall(node: AstNode): boolean {
	return node.type === 'CallExpression' && (node.callee as AstNode).type === 'Super';
}

/** The local names a parameter binds (`x`, `x = d`, `{ a, b: c }`, `...rest`). */
function bindingNames(param: AstNode | null | undefined): string[] {
	if (param == null) return [];
	if (param.type === 'Identifier') return [param.name as string];
	if (param.type === 'AssignmentPattern') return bindingNames(param.left as AstNode);
	if (param.type === 'RestElement') return bindingNames(param.argument as AstNode);
	return patternChildren(param).flatMap(bindingNames);
}

function patternChildren(pattern: AstNode): AstNode[] {
	if (pattern.type === 'ArrayPattern') return (pattern.elements as AstNode[]).filter(Boolean);
	if (pattern.type !== 'ObjectPattern') return [];
	return (pattern.properties as AstNode[]).map((property) =>
		property.type === 'RestElement' ? property : (property.value as AstNode),
	);
}

/** `new X(…)` whose argument at `child` is a position the corpus class X copies to a field. */
function isCopiedArgument(construction: AstNode, child: AstNode): boolean {
	const context = contextOf(construction);
	const position = (construction.arguments as AstNode[]).indexOf(child);
	return (
		position >= 0 && copiedPositions(nameOf(unwrap(construction.callee)), context).has(position)
	);
}

function calleeName(call: AstNode): string {
	const callee = unwrap(call.callee);
	if (callee?.type === 'Identifier') return callee.name as string;
	return '';
}

/** `Bun.inspect` — a namespace member call's dotted spelling ('' for anything else). */
function memberCalleeName(call: AstNode): string {
	const callee = unwrap(call.callee);
	const object = callee?.type === 'MemberExpression' ? unwrap(callee.object) : undefined;
	if (object?.type !== 'Identifier' || callee?.computed === true) return '';
	return `${object.name as string}.${nameOf(callee?.property)}`;
}

/** `String(v)`, `v.toString()`, `helper(v)` — a call that turns a caught value into text. */
function isTextCall(node: AstNode, taint: Taint): boolean {
	if (!isCall(node)) return false;
	const args = node.arguments as AstNode[];
	const name = calleeName(node);
	// A helper turns the parameters it returns the text of into text (`errorText(e)`,
	// `sentence('label', e)`) — a caught value at ANOTHER position is not its subject.
	const positions = producerPositions(node, name, taint);
	if (args.some((arg, index) => carriedBy(positions, arg, index, taint))) return true;
	return isMethodOver(node, taint);
}

const NO_POSITIONS: ReadonlySet<number> = new Set();

/** The text positions of the call's callee: a builtin producer, a learned helper, or none. */
function producerPositions(call: AstNode, name: string, taint: Taint): ReadonlySet<number> {
	const builtin = BUILTIN_PRODUCERS.get(name === '' ? memberCalleeName(call) : name);
	return builtin ?? taint.helpers.get(name) ?? NO_POSITIONS;
}

/** Does the helper return this argument's text — raw text, or a value (narrowed: only if it says so)? */
function carriedBy(
	positions: ReadonlySet<number>,
	arg: AstNode,
	index: number,
	taint: Taint,
): boolean {
	if (positions.has(-(index + 1)) && isRawText(arg, taint)) return true;
	if (!positions.has(index)) return false;
	return isRawText(arg, taint) || valueCarriedBy(positions, arg, index, taint);
}

/** A caught VALUE at a text position: its text, unless narrowed and the helper reads only trusted fields. */
function valueCarriedBy(
	positions: ReadonlySet<number>,
	arg: AstNode,
	index: number,
	taint: Taint,
): boolean {
	if (!isValue(arg, taint)) return false;
	return positions.has(NARROWED + index) || !isNarrowedValue(arg, taint);
}

/** `v.toString()`, or a string method over raw text (`text.slice(0, 80)`, `text.trim()`). */
function isMethodOver(call: AstNode, taint: Taint): boolean {
	const callee = unwrap(call.callee);
	if (callee?.type !== 'MemberExpression' && callee?.type !== 'OptionalMemberExpression') {
		return false;
	}
	const method = nameOf(callee.property);
	if (method === 'toString')
		return isValue(callee.object, taint) || isRawText(callee.object, taint);
	return TEXT_METHODS.has(method) && isRawText(callee.object, taint);
}

/** Does this expression's VALUE carry raw text? */
export function isRawText(node: unknown, taint: Taint): boolean {
	const bare = unwrap(node);
	if (bare === undefined || bare === null) return false;
	if (bare.type === 'Identifier') return isTextName(bare, taint);
	return TEXT_FORMS.some((form) => form(bare, taint));
}

/**
 * A text local is raw text unless the path PROVES it is not: a `typeof` test to a
 * non-string type, or membership of a module's own closed set (`REASONS.has(r)`).
 */
function isTextName(node: AstNode, taint: Taint): boolean {
	const name = node.name as string;
	return taint.texts.has(name) && !isNarrowed(node, name, contextOf(node));
}

/** The expression forms whose value carries raw text (beyond a text local). */
const TEXT_FORMS: readonly ((node: AstNode, taint: Taint) => boolean)[] = [
	(node, taint) => isTextMember(node, taint),
	(node, taint) => isTextCall(node, taint),
	(node, taint) => isTextElement(node, taint),
	(node, taint) => carriesText(node, taint),
];

/** An element of raw text: `text.split('\n')[0]`, `lines[i]` over a split of it. */
function isTextElement(node: AstNode, taint: Taint): boolean {
	const member = node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression';
	return member && node.computed === true && isRawText(node.object, taint);
}

/** A template / `+` / `?:` / `||` whose operand is raw text (a bare value in text position counts). */
function carriesText(node: AstNode, taint: Taint): boolean {
	if (!isTextCarrier(node)) return false;
	const operands = textOperands(node);
	const textual = node.type === 'TemplateLiteral' || node.operator === '+';
	return operands.some(
		(operand) => isRawText(operand, taint) || (textual && isValue(operand, taint)),
	);
}

function textOperands(node: AstNode): unknown[] {
	if (node.type === 'TemplateLiteral') return node.expressions as unknown[];
	if (node.type === 'ConditionalExpression') return [node.consequent, node.alternate];
	return [node.left, node.right];
}

// ---------------------------------------------------------------------------
// Sources and scopes
// ---------------------------------------------------------------------------

const FUNCTION_TYPES =
	/^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ObjectMethod|ClassMethod|ClassPrivateMethod)$/;

/** A `.catch(fn)` / `.then(ok, fn)` rejection handler's first parameter name, or null. */
/** Which argument of a promise method is its rejection handler. */
const REJECTION_ARGUMENT: ReadonlyMap<string, number> = new Map([
	['catch', 0],
	['then', 1],
]);

function rejectionHandler(call: AstNode): AstNode | undefined {
	const callee = unwrap(call.callee);
	const index = isMemberNode(callee) ? REJECTION_ARGUMENT.get(nameOf(callee.property)) : undefined;
	return index === undefined ? undefined : unwrap((call.arguments as AstNode[])[index]);
}

/** The methods that register an event listener. */
const LISTENER_METHODS: ReadonlySet<string> = new Set([
	'on',
	'once',
	'addListener',
	'prependListener',
	'prependOnceListener',
	'addEventListener',
]);

/** The handler of an `'error'` listener (`stream.on('error', fn)`), or undefined. */
function errorListener(call: AstNode): AstNode | undefined {
	const callee = unwrap(call.callee);
	if (!isMemberNode(callee) || !LISTENER_METHODS.has(nameOf(callee.property))) return undefined;
	const [event, handler] = call.arguments as AstNode[];
	return event?.type === 'StringLiteral' && event.value === 'error' ? unwrap(handler) : undefined;
}

/**
 * A region where a caught value is in scope under `name`: a catch clause / rejection
 * handler (`catch`), or a function whose parameter RECEIVES a caught value at some call
 * (`param` — its return goes back to the caller, where a helper call is text already).
 */
export interface CaughtScope {
	name: string;
	region: AstNode;
	kind: 'catch' | 'param';
	/** Set when `name` is an object CARRYING the caught value under these keys. */
	keys?: readonly string[];
	/** For a parameter scope: the call that opened it (`path:line`) — the red's real culprit. */
	via?: string;
	/** Set when `name` is a parameter that RECEIVED raw text (`refuse(\`x: ${e.message}\`)`). */
	text?: true;
	/** Set when `name` is an object CARRYING raw text under these keys (`refuse({ detail: text })`). */
	textKeys?: readonly string[];
	/** A destructured source (`catch ({ message })`): the local names that ARE its text. */
	bound?: readonly string[];
	/** A parameter scope every opening call passed a NARROWED value to (`f(e)` inside `e instanceof C`). */
	narrowed?: true;
}

/** Every catch clause, rejection handler and `'error'` listener of a module. */
function caughtScopes(program: AstNode): CaughtScope[] {
	const scopes: CaughtScope[] = [];
	walkAst(program, [], (node) => {
		const scope = sourceScope(node);
		if (scope !== null) scopes.push(scope);
	});
	return scopes;
}

function sourceScope(node: AstNode): CaughtScope | null {
	if (node.type === 'CatchClause') return sourceParam(node.param as AstNode | null, node);
	if (!isCall(node)) return null;
	const handler = rejectionHandler(node) ?? errorListener(node);
	if (handler === undefined || !FUNCTION_TYPES.test(handler.type)) return null;
	return sourceParam((handler.params as AstNode[])[0], handler);
}

/** The caught value's binding: a name, or a pattern whose `message` / `stack` locals are its text. */
function sourceParam(param: AstNode | null | undefined, region: AstNode): CaughtScope | null {
	if (param?.type === 'Identifier') return { name: param.name as string, region, kind: 'catch' };
	if (param?.type !== 'ObjectPattern') return null;
	return { name: '', region, kind: 'catch', bound: patternTexts(param, false) };
}

/**
 * What the region's locals hold, to a fixed point: raw text (`const a = e.message`), the
 * caught value under another name (`const err = e as Error`), its destructured text
 * (`const { message } = e`), a carrier's keys (`const { error } = input`), and a member the
 * value is stored in (`watch.error = e` → `watch` carries it under `error`).
 */
function textLocals(region: AstNode, taint: Taint): void {
	let size = -1;
	while (size !== taintSize(taint)) {
		size = taintSize(taint);
		walkAst(region, [], (node) => learnLocal(node, taint));
	}
}

function taintSize(taint: Taint): number {
	let size = taint.texts.size + taint.values.size;
	for (const keys of taint.carriers.values()) size += keys.size;
	return size;
}

function learnLocal(node: AstNode, taint: Taint): void {
	const target = assignedName(node);
	if (target !== null) learnNamed(target, assignedValue(node), taint);
	else if (node.type === 'VariableDeclarator') learnPattern(node.id as AstNode, node.init, taint);
	else if (node.type === 'AssignmentExpression') learnMemberStore(node, taint);
}

/** `const a = <raw text>` → a text local; `const err = <the value>` → the value under another name. */
function learnNamed(target: string, value: unknown, taint: Taint): void {
	if (isRawText(value, taint)) taint.texts.add(target);
	else if (isValueLike(value, taint)) taint.values.add(target);
}

/** `const { message } = e` (text), `const { error } = carrier` (value), `const { detail } = o` (text). */
function learnPattern(pattern: AstNode, init: unknown, taint: Taint): void {
	const bindings: [ReadonlySet<string> | undefined, Set<string>][] = [
		[keysOf(taint.carriers, init), taint.values],
		[keysOf(taint.textCarriers, init), taint.texts],
	];
	for (const [keys, into] of bindings) {
		for (const name of keys === undefined ? [] : patternValues(pattern, keys)) into.add(name);
	}
	// `const { detail } = e`: a destructured member follows the member rule (readsText)
	if (isValue(init, taint)) {
		for (const name of patternTexts(pattern, isNarrowedValue(init, taint))) taint.texts.add(name);
	}
}

/**
 * The names a destructuring of a caught value binds to its TEXT: `message` / `stack` always,
 * any other key unless it is an identity member or the value is narrowed (the member rule).
 */
function patternTexts(pattern: AstNode, narrowed: boolean): string[] {
	if (pattern.type !== 'ObjectPattern') return [];
	const texts = (key: string) => TEXT_MEMBERS.has(key) || (!narrowed && !NON_TEXT_MEMBERS.has(key));
	return (pattern.properties as AstNode[])
		.filter((property) => property.type === 'ObjectProperty' && texts(nameOf(property.key)))
		.flatMap((property) => bindingNames(property.value as AstNode));
}

/** `holder.key = e` — `holder` now carries the caught value under `key`. */
function learnMemberStore(assignment: AstNode, taint: Taint): void {
	const left = unwrap(assignment.left);
	const holder = isMemberNode(left) && left.computed !== true ? unwrap(left.object) : undefined;
	if (holder?.type !== 'Identifier' || !isValueLike(assignment.right, taint)) return;
	const name = holder.name as string;
	taint.carriers.set(name, new Set([...(taint.carriers.get(name) ?? []), nameOf(left?.property)]));
}

function assignedName(node: AstNode): string | null {
	const target =
		node.type === 'VariableDeclarator'
			? node.id
			: node.type === 'AssignmentExpression'
				? node.left
				: null;
	const bare = unwrap(target);
	return bare?.type === 'Identifier' ? (bare.name as string) : null;
}

function assignedValue(node: AstNode): unknown {
	if (node.type === 'VariableDeclarator') return node.init;
	return node.type === 'AssignmentExpression' ? node.right : undefined;
}

// ---------------------------------------------------------------------------
// Sinks
// ---------------------------------------------------------------------------

/** Climb from a raw-text node through the wrappers that keep it text; the first other parent decides. */
function landing(
	node: AstNode,
	ancestors: readonly AstNode[],
): { child: AstNode; parent: AstNode | undefined; depth: number } {
	let child = node;
	let depth = ancestors.length - 1;
	for (
		let step = carries(ancestors, depth, child);
		step > 0;
		step = carries(ancestors, depth, child)
	) {
		depth -= step;
		child = ancestors[depth + 1] as AstNode;
	}
	return { child, parent: ancestors[depth], depth };
}

/**
 * How many levels up the text travels from `child`: 1 through a wrapper, a spread of an array
 * of it (`push(...lines)`) or a text carrier (never as a `?:` test), 2 through a string method called on it (`text.slice(…)`), 0 = it
 * lands here.
 */
function carries(ancestors: readonly AstNode[], depth: number, child: AstNode): number {
	const parent = ancestors[depth];
	if (parent === undefined) return 0;
	if (TRANSPARENT.test(parent.type) || parent.type === 'SpreadElement') return 1;
	if (isTextCarrier(parent)) return parent.test === child ? 0 : 1;
	return isMethodOn(parent, child, ancestors[depth - 1]) ? 2 : 0;
}

function isMethodOn(member: AstNode, child: AstNode, call: AstNode | undefined): boolean {
	const isMember = member.type === 'MemberExpression' || member.type === 'OptionalMemberExpression';
	if (!isMember || member.object !== child) return false;
	const method = nameOf(member.property);
	return (TEXT_METHODS.has(method) || method === 'toString') && call?.callee === member;
}

/** The sink a parent makes of the text that lands in it (keyed by the parent's node type). */
const SINK_BY_PARENT: Readonly<
	Record<string, (parent: AstNode, child: AstNode) => RawSink | null>
> = {
	ObjectProperty: (parent, child) => (parent.value === child ? 'property' : null),
	ArrayExpression: () => 'element',
	ReturnStatement: () => 'return',
	YieldExpression: () => 'yield',
	ArrowFunctionExpression: (parent, child) => (parent.body === child ? 'return' : null),
	AssignmentExpression: (parent, child) => (parent.right === child ? memberTarget(parent) : null),
	CallExpression: (parent, child) => callSink(parent, child),
	OptionalCallExpression: (parent, child) => callSink(parent, child),
	NewExpression: (parent, child) => constructionSink(parent, child),
};

/** `new Response(text)` sends it; a repo class that copies that argument into a FIELD keeps it. */
function constructionSink(construction: AstNode, child: AstNode): RawSink | null {
	if (construction.callee === child) return null;
	if (isCopiedArgument(construction, child)) return 'field';
	return nameOf(unwrap(construction.callee)) === 'Response' ? 'call' : null;
}

function sinkOf(child: AstNode, parent: AstNode | undefined): RawSink | null {
	const sink = parent === undefined ? undefined : SINK_BY_PARENT[parent.type];
	return sink === undefined || parent === undefined ? null : sink(parent, child);
}

/** An Error's own log fields: writing raw text there (`copy.stack = e.stack`) is the log. */
const ERROR_OWN_FIELDS: ReadonlySet<string> = new Set(['message', 'stack', 'cause']);

function memberTarget(assignment: AstNode): RawSink | null {
	const left = unwrap(assignment.left);
	if (left?.type !== 'MemberExpression') return null;
	return ERROR_OWN_FIELDS.has(nameOf(left.property)) ? null : 'assign';
}

/** The sink a call's argument lands in, by method: a list, or a store / a send (a Map, Set, Headers, stream, socket, worker). */
const CALL_SINKS: ReadonlyMap<string, RawSink> = new Map([
	['push', 'push'],
	['unshift', 'push'],
	...['set', 'add', 'enqueue', 'write', 'send', 'end', 'postMessage'].map(
		(method): [string, RawSink] => [method, 'call'],
	),
]);

/** `.push(text)` / `.unshift(text)`, a storing/sending method, or a bare `postMessage(text)`. */
function callSink(call: AstNode, child: AstNode): RawSink | null {
	if (call.callee === child) return null;
	return CALL_SINKS.get(callSinkName(unwrap(call.callee))) ?? null;
}

/** A member call's method name; a bare call counts only as `postMessage` (a worker's send). */
function callSinkName(callee: AstNode | undefined): string {
	if (callee?.type === 'Identifier') return callee.name === 'postMessage' ? 'postMessage' : '';
	return isMemberNode(callee) ? nameOf(callee.property) : '';
}

// ---------------------------------------------------------------------------
// Excluded contexts: the log and the typed throw
// ---------------------------------------------------------------------------

function isLogCall(node: AstNode, logDoors: ReadonlySet<string>): boolean {
	if (!isCall(node)) return false;
	const callee = unwrap(node.callee);
	if (callee?.type === 'Identifier') return logDoors.has(callee.name as string);
	if (callee?.type !== 'MemberExpression') return false;
	return isConsoleOrStream(unwrap(callee.object));
}

/** `console.x(…)`, `process.stdout.write(…)`, `process.stderr.write(…)`. */
function isConsoleOrStream(object: AstNode | undefined): boolean {
	if (object?.type === 'Identifier') return object.name === 'console';
	if (object?.type !== 'MemberExpression') return false;
	const stream = nameOf(object.property);
	return (
		nameOf(unwrap(object.object)) === 'process' && (stream === 'stdout' || stream === 'stderr')
	);
}

function isErrorConstruction(node: AstNode): boolean {
	if (node.type === 'CallExpression') return (node.callee as AstNode).type === 'Super';
	return node.type === 'NewExpression' && /Error$/.test(nameOf(unwrap(node.callee)));
}

/**
 * Is the landing inside the log or a typed throw? Every ancestor up to the nearest function
 * is checked; inside an Error constructor only a positional argument or a log-only key is
 * excused (`details:` is the wire).
 */
function excused(
	ancestors: readonly AstNode[],
	depth: number,
	logDoors: ReadonlySet<string>,
): boolean {
	for (let index = depth; index >= 0; index--) {
		const node = ancestors[index] as AstNode;
		if (endsExcuse(node, ancestors[index + 1])) return false;
		if (node.type === 'ThrowStatement' || isLogCall(node, logDoors)) return true;
		if (isErrorConstruction(node)) return errorFieldIsLogOnly(ancestors, index);
	}
	return false;
}

/** The walk stops unexcused at a function, or at a construction that copies the argument into a field. */
function endsExcuse(node: AstNode, child: AstNode | undefined): boolean {
	return FUNCTION_TYPES.test(node.type) || copiesOnPath(node, child);
}

/**
 * A repo-class construction whose POSITIONAL argument on the path is one it copies into a
 * field (an object argument is judged key by key: ERROR_LOG_KEYS, or a property sink).
 */
function copiesOnPath(node: AstNode, child: AstNode | undefined): boolean {
	if (node.type !== 'NewExpression' || child === undefined) return false;
	return child.type !== 'ObjectExpression' && isCopiedArgument(node, child);
}

/** The constructor's argument on the path: positional, or an object whose path key is log-only. */
function errorFieldIsLogOnly(ancestors: readonly AstNode[], ctorIndex: number): boolean {
	const argument = ancestors[ctorIndex + 1];
	if (argument?.type !== 'ObjectExpression') return true;
	const property = topLevelProperty(ancestors, ctorIndex + 2);
	return property?.type === 'ObjectProperty' && ERROR_LOG_KEYS.has(nameOf(property.key));
}

/**
 * The argument object's own property on the path, through a spread of a conditional object
 * (`...(c ? {} : { coordinates: x })` is a `coordinates` key of the argument).
 */
function topLevelProperty(ancestors: readonly AstNode[], from: number): AstNode | undefined {
	let index = from;
	while (SPREAD_HOPS.has(ancestors[index]?.type ?? '')) index++;
	return ancestors[index];
}

/** The nodes between an object and a key it gains by spreading a (conditional) object literal. */
const SPREAD_HOPS: ReadonlySet<string> = new Set([
	'SpreadElement',
	'ConditionalExpression',
	'LogicalExpression',
	'ParenthesizedExpression',
	'ObjectExpression',
]);

// ---------------------------------------------------------------------------
// Per file
// ---------------------------------------------------------------------------

/** What a file's scan sees: the helper and log-door names in reach. */
interface Reach {
	helpers: HelperMap;
	logDoors: ReadonlySet<string>;
}

/** The raw-text sites of one parsed module, over its caught scopes. */
function rawTextSitesOf(
	program: AstNode,
	scopes: readonly CaughtScope[],
	reach: Reach,
): RawTextSite[] {
	const seen = new Map<AstNode, RawTextSite>();
	for (const scope of scopes) {
		const [inside, after] = scopeReads(program, scope, reach.helpers);
		const returns = scope.kind === 'catch';
		collectSites(inside.region, inside.taint, { ...reach, returns, via: scope.via }, seen);
		if (after !== undefined)
			collectSites(after.region, after.taint, { ...reach, returns: true }, seen);
	}
	return [...seen.values()].sort((a, b) => a.line - b.line);
}

/** A region of code and the taint its names carry there. */
interface TaintedRead {
	region: AstNode;
	taint: Taint;
}

/**
 * Where a scope's value or text is READ: its own region, and — a text local, a holder the
 * value was stored in, or an outer binding it was assigned to (`lastError = e` in a retry
 * loop) is read after the catch too — the enclosing function, where the NAME carries it.
 * The landing scan AND the argument flow (passedTo) read both (RDA-721).
 */
function scopeReads(
	program: AstNode,
	scope: CaughtScope,
	helpers: HelperMap,
): [TaintedRead, TaintedRead?] {
	const taint = scopeTaint(scope, helpers);
	textLocals(scope.region, taint);
	const inside = { region: scope.region, taint };
	const outer = outerAliases(scope, taint);
	if (scope.kind === 'param' || taint.texts.size + taint.carriers.size + outer.length === 0)
		return [inside];
	const after = freshTaint(outer, taint.texts, helpers);
	for (const [holder, keys] of taint.carriers) after.carriers.set(holder, keys);
	const body = enclosingBody(program, scope.region);
	textLocals(body, after);
	return [inside, { region: body, taint: after }];
}

/**
 * The bindings the caught value was ASSIGNED to inside the scope (`failure = e`,
 * `lastError = err as Error`) — declared outside it, so they hold the value after it. A
 * `const` declared inside the catch dies with it and is not carried.
 */
function outerAliases(scope: CaughtScope, taint: Taint): string[] {
	const names = new Set<string>();
	walkAst(scope.region, [], (node) => {
		if (node.type !== 'AssignmentExpression') return;
		const target = assignedName(node);
		if (target !== null && target !== scope.name && taint.values.has(target)) names.add(target);
	});
	return [...names];
}

/** A local assigned inside a catch is read after it: widen to the enclosing function. */
function enclosingBody(program: AstNode, region: AstNode): AstNode {
	for (let node = PARENTS.get(region); node !== undefined; node = PARENTS.get(node)) {
		if (FUNCTION_TYPES.test(node.type)) return node;
	}
	return program;
}

function collectSites(
	region: AstNode,
	taint: Taint,
	scan: Reach & { returns: boolean; via?: string },
	seen: Map<AstNode, RawTextSite>,
): void {
	walkAst(region, [], (node, ancestors) => {
		if (!isRawText(node, taint) || isRawText(ancestors.at(-1), taint)) return;
		const site = siteOf(node, ancestors, scan);
		if (site !== null && !seen.has(site.parent)) seen.set(site.parent, site.site);
	});
}

/** Where raw text at `node` lands, unless that is no sink, an excused one, or a param return. */
function siteOf(
	node: AstNode,
	ancestors: readonly AstNode[],
	scan: Reach & { returns: boolean; via?: string },
): { parent: AstNode; site: RawTextSite } | null {
	const { child, parent, depth } = landing(node, ancestors);
	const sink = parent === undefined ? null : landingSink(child, parent, ancestors[depth - 1], scan);
	// the path INCLUDING the raw node: an Error constructor's argument may be the node itself
	if (sink === null || excused([...ancestors, node], depth, scan.logDoors)) return null;
	const site: RawTextSite = { line: lineOf(child), sink };
	return {
		parent: parent as AstNode,
		site: scan.via === undefined ? site : { ...site, via: scan.via },
	};
}

/** The sink text lands in — none for a destructuring pattern, nor a parameter scope's return. */
function landingSink(
	child: AstNode,
	parent: AstNode,
	grandparent: AstNode | undefined,
	scan: { returns: boolean },
): RawSink | null {
	const sink = sinkOf(child, parent);
	if (sink === null || isBinding(parent, grandparent)) return null;
	return sink === 'return' && !scan.returns ? null : sink;
}

/** A property of a destructuring PATTERN (`const { message } = e`) binds, it does not land. */
function isBinding(parent: AstNode, grandparent: AstNode | undefined): boolean {
	return parent.type === 'ObjectProperty' && grandparent?.type === 'ObjectPattern';
}

function lineOf(node: AstNode): number {
	return ((node.loc as { start: { line: number } } | undefined)?.start.line ?? 0) as number;
}

// ---------------------------------------------------------------------------
// Across files: helpers and log doors
// ---------------------------------------------------------------------------

/** Top-level functions (declared or `const f = (…) =>`) with their first parameter and body. */
function topLevelFunctions(program: AstNode): { name: string; fn: AstNode }[] {
	const found: { name: string; fn: AstNode }[] = [];
	for (const statement of program.body as AstNode[]) {
		const declaration =
			statement.type === 'ExportNamedDeclaration'
				? (statement.declaration as AstNode | null)
				: statement;
		if (declaration?.type === 'FunctionDeclaration')
			found.push({ name: nameOf(declaration.id), fn: declaration });
		if (declaration?.type === 'VariableDeclaration') found.push(...arrowDeclarators(declaration));
	}
	return found;
}

function arrowDeclarators(declaration: AstNode): { name: string; fn: AstNode }[] {
	return (declaration.declarations as AstNode[])
		.filter((declarator) => FUNCTION_TYPES.test(unwrap(declarator.init)?.type ?? ''))
		.map((declarator) => ({ name: nameOf(declarator.id), fn: unwrap(declarator.init) as AstNode }));
}

/** The parameter positions of a function whose return carries their text (a caught value passed there). */
function helperParams(fn: AstNode, helpers: HelperMap): Set<number> {
	const positions = new Set<number>();
	(fn.params as AstNode[]).forEach((declared, index) => {
		const param = bareParam(declared);
		if (param?.type !== 'Identifier') return;
		const name = param.name as string;
		if (returnsTextOf(fn, freshTaint([name], [], helpers))) {
			positions.add(index);
			if (returnsTextOf(fn, narrowedTaint(name, helpers))) positions.add(NARROWED + index);
		} else if (returnsTextOf(fn, freshTaint([], [name], helpers))) positions.add(-(index + 1));
	});
	return positions;
}

/** A parameter as a value the caller NARROWED: its trusted fields are not its text. */
function narrowedTaint(name: string, helpers: HelperMap): Taint {
	const taint = freshTaint([name], [], helpers);
	taint.narrowed = new Set([name]);
	return taint;
}

function returnsTextOf(fn: AstNode, taint: Taint): boolean {
	textLocals(fn.body as AstNode, taint);
	if ((fn.body as AstNode).type !== 'BlockStatement') return isRawText(fn.body, taint);
	return returnsText(fn.body as AstNode, taint);
}

function returnsText(body: AstNode, taint: Taint): boolean {
	let found = false;
	walkAst(body, [], (node, ancestors) => {
		if (found || node.type !== 'ReturnStatement') return;
		// a return of a NESTED function is that function's, not this one's
		if (ancestors.some((ancestor) => FUNCTION_TYPES.test(ancestor.type))) return;
		found = isRawText(node.argument, taint);
	});
	return found;
}

/**
 * A log module's DOORS, by outcome: its exported functions that WRITE and answer nothing
 * (no `return <value>`, no expression body). A formatter that returns its input's text
 * (`renderLine`, `formatErrorLine`) is not a home for raw text — what it returns is data.
 */
export function logDoorNames(program: AstNode): Set<string> {
	const names = new Set<string>();
	for (const statement of program.body as AstNode[]) {
		if (statement.type !== 'ExportNamedDeclaration') continue;
		for (const { name, fn } of topLevelFunctions({ type: 'Program', body: [statement] }))
			if (!answersValue(fn)) names.add(name);
	}
	return names;
}

/** Does the function hand a value back (an expression body, or a `return <value>` of its own)? */
function answersValue(fn: AstNode): boolean {
	if ((fn.body as AstNode).type !== 'BlockStatement') return true;
	let answers = false;
	walkAst(fn.body as AstNode, [], (node, ancestors) => {
		const nested = ancestors.some((ancestor) => FUNCTION_TYPES.test(ancestor.type));
		if (node.type === 'ReturnStatement' && node.argument != null && !nested) answers = true;
	});
	return answers;
}

/** `import { a as b } from './x.ts'` → b ↦ { from: resolved path, name: a }. */
function relativeImports(
	path: string,
	program: AstNode,
): Map<string, { from: string; name: string }> {
	const imports = new Map<string, { from: string; name: string }>();
	for (const statement of program.body as AstNode[]) {
		const source = statement.type === 'ImportDeclaration' ? nameOf(statement.source) : '';
		if (!source.startsWith('.')) continue;
		const from = normalize(join(dirname(path), source));
		for (const specifier of statement.specifiers as AstNode[]) {
			if (specifier.type === 'ImportSpecifier') {
				imports.set(nameOf(specifier.local), { from, name: nameOf(specifier.imported) });
			}
		}
	}
	return imports;
}

/**
 * The census over a corpus: per file, its raw-text sites. Helpers and parameter scopes
 * resolve to a fixed point. `scopeCounts`, when given, receives per file the number of
 * caught scopes the census ANALYSED — the floor that proves it saw the sources.
 */
/**
 * What the census OPENED in a file — its anti-vacuity evidence: every scope, and the catch
 * clauses beside the scopes opened FOR them (a clause it cannot bind is a clause it skips).
 */
export interface ScopeCount {
	scopes: number;
	catchClauses: number;
	catchClauseScopes: number;
}

function scopeCountOf(program: AstNode, scopes: readonly CaughtScope[]): ScopeCount {
	let catchClauses = 0;
	walkAst(program, [], (node) => {
		if (node.type === 'CatchClause' && node.param != null) catchClauses++;
	});
	const catchClauseScopes = scopes.filter((scope) => scope.region.type === 'CatchClause').length;
	return { scopes: scopes.length, catchClauses, catchClauseScopes };
}

/** Parents + classes of the scanned programs, and the one class context they all read. */
function indexCorpus(programs: Map<string, AstNode>, classFiles: readonly CensusFile[]): void {
	for (const program of programs.values()) indexParents(program);
	const declared = new Map(programs);
	for (const file of classFiles) declared.set(file.path, parseSource(file.path, file.source));
	const context = classContext(declared);
	for (const program of programs.values()) CONTEXTS.set(program, context);
}

/**
 * The census over `files`. `classFiles` are read for their CLASS DECLARATIONS only (the
 * repo trees the corpus imports typed errors from — `publication/`, `install/`): a read
 * narrowed to one of those classes is trusted like a corpus class's; they are not scanned.
 */
export function rawTextCensus(
	files: readonly CensusFile[],
	scopeCounts?: Map<string, ScopeCount>,
	classFiles: readonly CensusFile[] = [],
): Map<string, RawTextSite[]> {
	const programs = new Map(files.map((file) => [file.path, parseSource(file.path, file.source)]));
	indexCorpus(programs, classFiles);
	const logExports = LOG_DOOR_MODULES.flatMap((module) => [
		...logDoorNames(programs.get(module) ?? emptyProgram()),
	]);
	const helperIndex = helperFixedPoint(programs);
	const scopes = scopeFixedPoint(programs, helperIndex);
	const census = new Map<string, RawTextSite[]>();
	for (const [path, program] of programs) {
		const imports = relativeImports(path, program);
		const logDoors = new Set(
			logExports.filter((name) => importsName(imports, name) || LOG_DOOR_MODULES.includes(path)),
		);
		const reach = { helpers: visibleNames(path, imports, helperIndex), logDoors };
		census.set(path, rawTextSitesOf(program, scopes.get(path) ?? [], reach));
		scopeCounts?.set(path, scopeCountOf(program, scopes.get(path) ?? []));
	}
	return census;
}

/** A top-level function by its file and name, or undefined. */
type FunctionIndex = Map<string, Map<string, AstNode>>;

/**
 * Every caught scope of the corpus: the catch clauses, then every parameter a caught value
 * is PASSED to (`report(…, error)` — the callee's parameter is the caught value under
 * another name; `report(…, errorText(e))` and a call after the catch pass its text), followed
 * across relative imports until no function learns a new one.
 */
export function scopeFixedPoint(
	programs: Map<string, AstNode>,
	helperIndex: Map<string, Map<string, Set<number>>>,
): Map<string, CaughtScope[]> {
	const functions: FunctionIndex = new Map(
		[...programs].map(([path, program]) => [
			path,
			new Map(topLevelFunctions(program).map((entry) => [entry.name, entry.fn])),
		]),
	);
	const units = new Map(
		[...programs].map(([path, program]) => {
			const imports = relativeImports(path, program);
			return [path, { path, program, imports, helpers: visibleNames(path, imports, helperIndex) }];
		}),
	);
	const scopes = new Map([...programs].map(([path, program]) => [path, caughtScopes(program)]));
	const known = new Map<AstNode, Set<string>>();
	let pending = [...scopes].flatMap(([path, list]) => list.map((scope) => ({ path, scope })));
	while (pending.length > 0) {
		const next: { path: string; scope: CaughtScope }[] = [];
		for (const { path, scope } of pending) {
			const fresh = passedTo(units.get(path) as FlowUnit, scope, functions).filter((reached) =>
				isNewScope(known, reached.scope),
			);
			for (const reached of fresh) scopes.get(reached.path)?.push(reached.scope);
			next.push(...fresh);
		}
		pending = next;
	}
	return scopes;
}

/** Has this (function, binding) scope not been opened yet? Records it. */
function isNewScope(known: Map<AstNode, Set<string>>, scope: CaughtScope): boolean {
	const names = known.get(scope.region) ?? new Set<string>();
	const key = scopeKey(scope);
	if (names.has(key)) return false;
	known.set(scope.region, names.add(key));
	return true;
}

/** A scope's identity within its region: binding, carried keys, and how the value arrives. */
function scopeKey(scope: CaughtScope): string {
	const keys = `${scope.keys?.join(',') ?? ''}:${scope.textKeys?.join(',') ?? ''}`;
	const arrives = `${scope.text === true ? 'text' : ''}:${scope.narrowed === true ? 'narrowed' : ''}`;
	return `${scope.name}:${keys}:${arrives}`;
}

/** One module as the argument flow reads it. */
interface FlowUnit {
	path: string;
	program: AstNode;
	imports: Map<string, { from: string; name: string }>;
	helpers: HelperMap;
}

/** The parameters this scope passes its caught value to, resolved to their functions. */
function passedTo(
	unit: FlowUnit,
	scope: CaughtScope,
	functions: FunctionIndex,
): { path: string; scope: CaughtScope }[] {
	return scopeReads(unit.program, scope, unit.helpers).flatMap((read) =>
		read === undefined ? [] : argumentScopes(unit, scope, read, functions),
	);
}

/** The parameter scopes the calls of one read region open. */
function argumentScopes(
	unit: FlowUnit,
	scope: CaughtScope,
	{ region, taint }: TaintedRead,
	functions: FunctionIndex,
): { path: string; scope: CaughtScope }[] {
	const { path, imports } = unit;
	const reached: { path: string; scope: CaughtScope }[] = [];
	walkAst(region, [], (node) => {
		if (!isCall(node)) return;
		const target = resolveCallee(path, calleeName(node), imports, functions);
		if (target === null) return;
		(node.arguments as AstNode[]).forEach((argument, index) => {
			const param = bareParam((target.fn.params as AstNode[])[index]);
			for (const reachedScope of paramScopes(argument, param, target.fn, taint)) {
				reached.push({
					path: target.path,
					scope: { ...reachedScope, via: scope.via ?? `${path}:${lineOf(node)}` },
				});
			}
		});
	});
	return reached;
}

/**
 * The scopes one argument opens in its callee: the caught value itself (→ the parameter),
 * raw TEXT (→ the parameter, bound as text), or an object literal carrying the value under
 * keys (→ a carrier parameter, or the names a destructuring parameter binds for those keys).
 */
function paramScopes(
	argument: AstNode,
	param: AstNode | undefined,
	fn: AstNode,
	taint: Taint,
): CaughtScope[] {
	const named = (name: string, keys?: string[]): CaughtScope => ({
		name,
		region: fn,
		kind: 'param',
		keys,
	});
	const direct = directParamScope(argument, param, fn, taint);
	if (direct !== undefined) return direct;
	const keys = carriedKeys(argument, (value) => isValueLike(value, taint));
	if (keys.length > 0)
		return carrierScopes(
			param,
			keys,
			(name) => named(name),
			(name) => named(name, keys),
		);
	const textKeys = carriedKeys(argument, (value) => isRawText(value, taint));
	return carrierScopes(
		param,
		textKeys,
		(name) => ({ ...named(name), text: true }),
		(name) => ({ ...named(name), textKeys }),
	);
}

/** A carrier argument's scopes: the parameter as the carrier, or the names its pattern binds for the keys. */
function carrierScopes(
	param: AstNode | undefined,
	keys: readonly string[],
	bound: (name: string) => CaughtScope,
	carrier: (name: string) => CaughtScope,
): CaughtScope[] {
	if (keys.length === 0 || param === undefined) return [];
	if (param.type === 'Identifier') return [carrier(param.name as string)];
	return patternValues(param, new Set(keys)).map(bound);
}

/** The caught value or raw text passed whole: its parameter's scope ([] for a pattern); else undefined. */
function directParamScope(
	argument: AstNode,
	param: AstNode | undefined,
	fn: AstNode,
	taint: Taint,
): CaughtScope[] | undefined {
	const value = isValue(argument, taint);
	if (!value && !isRawText(argument, taint)) return undefined;
	if (param?.type !== 'Identifier') return [];
	const scope: CaughtScope = { name: param.name as string, region: fn, kind: 'param' };
	if (!value) return [{ ...scope, text: true }];
	return [isNarrowedValue(argument, taint) ? { ...scope, narrowed: true } : scope];
}

/** The keys of an object literal whose value matches (`{ error }`, `{ cause: e }`, `{ detail: text }`). */
function carriedKeys(argument: AstNode, matches: (value: unknown) => boolean): string[] {
	if (argument.type !== 'ObjectExpression') return [];
	return (argument.properties as AstNode[])
		.filter((property) => property.type === 'ObjectProperty' && property.computed !== true)
		.filter((property) => matches(property.value))
		.map((property) => nameOf(property.key));
}

/** A callee name → the top-level function it names: this file's own, or a relative import's. */
function resolveCallee(
	path: string,
	name: string,
	imports: Map<string, { from: string; name: string }>,
	functions: FunctionIndex,
): { path: string; fn: AstNode } | null {
	const local = functions.get(path)?.get(name);
	if (local !== undefined) return { path, fn: local };
	const imported = imports.get(name);
	const fn = imported === undefined ? undefined : functions.get(imported.from)?.get(imported.name);
	return fn === undefined || imported === undefined ? null : { path: imported.from, fn };
}

function emptyProgram(): AstNode {
	return { type: 'Program', body: [] };
}

function importsName(imports: Map<string, { from: string; name: string }>, name: string): boolean {
	for (const [local, target] of imports) {
		if (local === name && LOG_DOOR_MODULES.includes(target.from)) return true;
	}
	return false;
}

/** Helpers a file can call: its own, plus the imported names that ARE helpers. */
function visibleNames(
	path: string,
	imports: Map<string, { from: string; name: string }>,
	index: Map<string, Map<string, Set<number>>>,
): Map<string, Set<number>> {
	const visible = new Map(index.get(path) ?? []);
	for (const [local, target] of imports) {
		const positions = index.get(target.from)?.get(target.name);
		if (positions !== undefined) visible.set(local, positions);
	}
	return visible;
}

/** One module's share of the helper fixed point: its imports and its candidate functions. */
interface HelperUnit {
	path: string;
	imports: Map<string, { from: string; name: string }>;
	/** Top-level functions WITH parameters (no parameter, no helper), and the names each calls. */
	functions: { name: string; fn: AstNode; calls: Set<string> }[];
}

/**
 * path → its top-level raw-text helpers (name → positions), grown until no file learns
 * more. INCREMENTAL: after the first round a function is learned again only when it CALLS
 * a name whose positions the previous round changed — nothing else can have moved.
 */
export function helperFixedPoint(
	programs: Map<string, AstNode>,
): Map<string, Map<string, Set<number>>> {
	const index = new Map([...programs.keys()].map((path) => [path, new Map<string, Set<number>>()]));
	const units = [...programs].map(([path, program]) => helperUnit(path, program));
	let changed: Set<string> | null = null;
	while (changed === null || changed.size > 0) {
		const learned = new Set<string>();
		for (const unit of units) learnUnit(unit, index, changed, learned);
		changed = learned;
	}
	return index;
}

function helperUnit(path: string, program: AstNode): HelperUnit {
	const functions = topLevelFunctions(program)
		.filter(({ fn }) => (fn.params as AstNode[]).length > 0)
		.map(({ name, fn }) => ({ name, fn, calls: calledNames(fn) }));
	return { path, imports: relativeImports(path, program), functions };
}

/** One round over a module; `changed` = the `path\0name` keys the last round learned (null: first). */
function learnUnit(
	unit: HelperUnit,
	index: Map<string, Map<string, Set<number>>>,
	changed: ReadonlySet<string> | null,
	learned: Set<string>,
): void {
	const visible = visibleNames(unit.path, unit.imports, index);
	const dirty = changed === null ? null : dirtyLocals(unit, changed);
	for (const { name, fn, calls } of unit.functions) {
		if (dirty !== null && ![...calls].some((call) => dirty.has(call))) continue;
		if (learnHelper(index, unit.path, name, helperParams(fn, visible)))
			learned.add(`${unit.path}\0${name}`);
	}
}

/** The local names of a module that resolve to a helper the last round changed. */
function dirtyLocals(unit: HelperUnit, changed: ReadonlySet<string>): Set<string> {
	const dirty = new Set<string>();
	for (const { name } of unit.functions) if (changed.has(`${unit.path}\0${name}`)) dirty.add(name);
	for (const [local, target] of unit.imports)
		if (changed.has(`${target.from}\0${target.name}`)) dirty.add(local);
	return dirty;
}

/** Every bare-identifier callee a function calls. */
function calledNames(fn: AstNode): Set<string> {
	const names = new Set<string>();
	walkAst(fn, [], (node) => {
		if (isCall(node)) names.add(calleeName(node));
	});
	return names;
}

/** Record a helper's positions; true when that is new. */
function learnHelper(
	index: Map<string, Map<string, Set<number>>>,
	path: string,
	name: string,
	positions: Set<number>,
): boolean {
	const known = index.get(path)?.get(name);
	if (positions.size === 0 || (known !== undefined && known.size >= positions.size)) return false;
	index.get(path)?.set(name, positions);
	return true;
}
