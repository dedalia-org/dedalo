/**
 * THE ENGINE SOURCE CENSUSES — the AST measures behind five shrink-only ratchets
 * (code-quality plan Q1.2, Q1.5, Q3.2, Q3.4, Q5.7):
 *
 *   catch_disposition   swallowing catch handlers with no disposition (CONVENTIONS §1)
 *   console             `console` references outside the reasoned CLI/TTY entrypoints
 *   dynamic_import_tag  `import()` sites with no `lazy:<rationale>` tag (CONVENTIONS §2)
 *   json_parse_cast     `JSON.parse(...)` results cast to a type instead of decoded
 *   double_cast         type-erasing assertions: `x as unknown as T`, `x as never` (Q3.4)
 *   path_confinement    inline `startsWith(root + sep)` / `startsWith('..')` outside the judge (Q5.3)
 *
 * plus the strongly connected components of the module graph INCLUDING `import()`
 * edges (lazy_scc_tripwire). ONE implementation: the generator
 * (scripts/source_census_baseline.ts) writes what these functions measure, and the
 * gates enforce what the generator wrote. Every measure is a pure function of
 * (path, text), so each gate drives it on planted sources too.
 *
 * The corpus is the census toolkit's (test/helpers/door_census.ts):
 * `engineServerFiles()` — src/** and tools/<tool>/server/**, the code that runs in
 * the engine process; tests and declaration files are out.
 *
 * HERMETIC: working-tree reads of src/ + tools/; no DB, no network. Imports nothing from src/.
 */

import { createHash } from 'node:crypto';
import {
	type AstNode,
	isNameOnly,
	literalSpecifier,
	nameOf,
	patternNames,
	TYPE_POSITION,
	walkAst,
} from '../../test/helpers/ast_walk.ts';
import {
	type EdgeKind,
	engineServerFiles,
	exemption,
	exemptionTable,
	lineOf,
	loadedSpecifier,
	type ModuleGraph,
	moduleGraph,
	parseModule,
	REPO_ROOT,
	resolveSpecifier,
	type SourceFile,
	stronglyConnected,
} from '../../test/helpers/door_census.ts';
import { knipUnusedExportCensus } from './knip_census.ts';
import type { LazyKnot } from './lazy_scc_allowlist.ts';
import { thinReasonProblem } from './reason_validator.ts';
import { ZERO_TIER } from './throw_census.ts';

export { REPO_ROOT };

/** The prefixes where no NEW unannotated swallow is admitted (the error_throw_ratchet's). */
export const SWALLOW_ZERO_TIER: readonly string[] = ZERO_TIER;

/** The zero-tier prefix a file falls under, or null. */
export function swallowZeroTierOf(file: string): string | null {
	return SWALLOW_ZERO_TIER.find((prefix) => file === prefix || file.startsWith(prefix)) ?? null;
}

/** The module that owns the disposition doors (CONVENTIONS §1). */
export const SWALLOW_MODULE = 'src/core/errors/swallow.ts';

/** The fewest words a `swallow:` / `lazy:` tag's reason takes. */
export const TAG_REASON_MIN_WORDS = 3;

/** One site a census found: where, and (for a gate's message) what. */
export interface CensusSite {
	file: string;
	line: number;
	what: string;
	/**
	 * The site's IDENTITY across a move (`fingerprintOf`): a hash of the name of the
	 * innermost declaration enclosing it and of its own source text, comments removed, whitespace
	 * collapsed. Moving a function keeps both; a copy of a boilerplate handler into another
	 * function does not. The ratchet tells moved code from new code by it.
	 */
	fingerprint?: string;
}

/**
 * A site's identity across a move: the name of the innermost declaration enclosing it
 * (`function f`, method `m`, `const handler`) and its source text, comments removed,
 * whitespace collapsed — hashed. The text alone is not an identity: `catch { return null; }`
 * is the same text in hundreds of places, so a copy of it would pass as a move.
 */
export function fingerprintOf(
	source: string,
	node: AstNode,
	comments: readonly AstNode[],
	ancestors: readonly AstNode[],
	form = '',
): string {
	const text = withoutComments(source, node, comments).replace(/\s+/g, ' ').trim();
	const path = declarationPath(ancestors);
	const identity = form === '' ? `${path}\n${text}` : `${form}\n${path}\n${text}`;
	return createHash('sha1').update(identity).digest('hex').slice(0, 12);
}

/** A node's source text with the comments inside it cut out. */
function withoutComments(source: string, node: AstNode, comments: readonly AstNode[]): string {
	const to = endOf(node);
	let text = '';
	let at = startOf(node);
	for (const comment of comments) {
		if (startOf(comment) < at || endOf(comment) > to) continue;
		text += source.slice(at, startOf(comment));
		at = endOf(comment);
	}
	return text + source.slice(at, to);
}

/** The nodes that NAME a scope a site can live in (a function, a class, a member, a binding). */
const NAMING_NODE =
	/^(FunctionDeclaration|ClassDeclaration|TSModuleDeclaration|VariableDeclarator|ClassMethod|ClassPrivateMethod|ClassProperty|ClassPrivateProperty|ClassAccessorProperty|ObjectMethod|ObjectProperty|TSDeclareMethod)$/;

/** The name a naming node gives its scope (`#x` for a private member), or ''. */
function scopeName(node: AstNode): string {
	const named = (node.id ?? node.key) as AstNode | undefined;
	if (named?.type === 'PrivateName') return `#${nameOf(named.id)}`;
	return nameOf(named);
}

/**
 * The name of the innermost declaration enclosing a site (`function f`, method `m`, `const
 * handler`), or ''. Only the innermost: a function moved out of an object of handlers into
 * its own module keeps its identity; a copy into another function does not.
 */
function declarationPath(ancestors: readonly AstNode[]): string {
	for (let at = ancestors.length - 1; at >= 0; at--) {
		const ancestor = ancestors[at] as AstNode;
		const name = NAMING_NODE.test(ancestor.type) ? scopeName(ancestor) : '';
		if (name !== '') return name;
	}
	return '';
}

/** One census over one file: the counted sites and the zero-tolerance problems. */
export interface FileCensus {
	sites: CensusSite[];
	problems: CensusSite[];
}

/** The text lines of a comment, with a block comment's leading `*` removed. */
function commentLines(comment: AstNode): string[] {
	return String(comment.value)
		.split('\n')
		.map((line) => line.replace(/^\s*\*?\s?/, ''));
}

function startOf(node: AstNode): number {
	return node.start as number;
}

function endOf(node: AstNode): number {
	return node.end as number;
}

function endLineOf(node: AstNode): number {
	return (node.loc as { end?: { line?: number } } | undefined)?.end?.line ?? 0;
}

const FUNCTION_NODE =
	/^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ObjectMethod|ClassMethod|ClassPrivateMethod)$/;

/** Visit every node under `root` without entering a nested function. */
function walkOwnBody(root: unknown, visit: (node: AstNode, ancestors: readonly AstNode[]) => void) {
	walkAst(root, [], (node, ancestors) => {
		if (ancestors.some((ancestor) => FUNCTION_NODE.test(ancestor.type))) return;
		visit(node, ancestors);
	});
}

/** Does `expression` reference a name of `binding` (in a value position)? */
function references(expression: unknown, binding: ReadonlySet<string>): boolean {
	let found = false;
	walkOwnBody(expression, (node, ancestors) => {
		if (found || node.type !== 'Identifier' || !binding.has(node.name as string)) return;
		found = !isNameOnly(node, ancestors[ancestors.length - 1]);
	});
	return found;
}

/** Strip parentheses and type wrappers (`as`, `!`, `satisfies`, `<T>`) off an expression. */
function unwrap(node: AstNode | null | undefined): AstNode | null {
	let current = node ?? null;
	while (
		current !== null &&
		/^(ParenthesizedExpression|TSAsExpression|TSNonNullExpression|TSSatisfiesExpression|TSTypeAssertion)$/.test(
			current.type,
		)
	) {
		current = current.expression as AstNode;
	}
	return current;
}

// ---------------------------------------------------------------------------
// catch_disposition (Q1.2)
// ---------------------------------------------------------------------------

export type Disposition = 'probe' | 'cleanup' | 'degraded';

/** Is this a member access (`a.b`, `a?.b`)? */
function isMember(node: AstNode | null | undefined): boolean {
	return node?.type === 'MemberExpression' || node?.type === 'OptionalMemberExpression';
}

/** The property name a member access reads (`a.b`, `a['b']`), or null for a computed one. */
function propertyOf(member: AstNode): string | null {
	return member.computed === true ? literalSpecifier(member.property) : nameOf(member.property);
}

/** The key an object property or pattern property names (`parse`, `'parse'`), or null. */
function keyOf(property: AstNode): string | null {
	return property.computed === true ? literalSpecifier(property.key) : nameOf(property.key);
}

/** An identifier's name, or null. */
function identifierName(node: AstNode | null | undefined): string | null {
	return node?.type === 'Identifier' ? (node.name as string) : null;
}

/** One error handler: a `catch` clause or a promise rejection handler. */
export interface HandlerSite {
	file: string;
	line: number;
	form: 'catch' | '.catch' | '.catch(ref)';
	/** It can complete without throwing, and without returning a value that carries the error. */
	swallows: boolean;
	fingerprint: string;
	disposition: Disposition | null;
	problems: string[];
}

/** A `swallow:` tag written in a comment line, parsed. */
interface SwallowTag {
	kind: string;
	reason: string;
}

const SWALLOW_TAG = /^swallow:([a-z]*)\b\s*(.*)$/;

function swallowTags(comments: readonly AstNode[]): SwallowTag[] {
	const tags: SwallowTag[] = [];
	for (const comment of comments) {
		for (const line of commentLines(comment)) {
			const match = SWALLOW_TAG.exec(line.trim());
			if (match !== null) tags.push({ kind: match[1] ?? '', reason: (match[2] ?? '').trim() });
		}
	}
	return tags;
}

/**
 * A range that OWNS the comments in it: every function and every handler. A handler also
 * owns a comment trailing on its last line. A comment belongs to the INNERMOST owner whose
 * zone holds it — so an inner handler's `swallow:` tag (or one inside a nested callback)
 * never states the outer handler's disposition.
 */
interface CommentOwner {
	start: number;
	end: number;
	lastLine: number;
	handler: boolean;
}

function inZone(comment: AstNode, owner: CommentOwner): boolean {
	const at = startOf(comment);
	if (at >= owner.start && at <= owner.end) return true;
	return owner.handler && at > owner.end && lineOf(comment) === owner.lastLine;
}

function ownerOf(node: AstNode, handler: boolean): CommentOwner {
	return { start: startOf(node), end: endOf(node), lastLine: endLineOf(node), handler };
}

/** Every comment owner of a module: its functions and handlers. */
function commentOwners(program: AstNode): CommentOwner[] {
	const handlerFunctions = new Set<AstNode>();
	const functions: AstNode[] = [];
	const owners: CommentOwner[] = [];
	walkAst(program, [], (node) => {
		if (node.type === 'CatchClause') owners.push(ownerOf(node, true));
		if (FUNCTION_NODE.test(node.type)) functions.push(node);
		const fn = promiseCatchHandler(node);
		if (fn !== null) handlerFunctions.add(fn);
	});
	for (const fn of functions) owners.push(ownerOf(fn, handlerFunctions.has(fn)));
	return owners;
}

/** The comments the handler `range` owns: in its zone, and in no owner nested inside it. */
function handlerComments(
	comments: readonly AstNode[],
	range: AstNode,
	owners: readonly CommentOwner[],
): AstNode[] {
	const self = ownerOf(range, true);
	const nested = owners.filter(
		(owner) =>
			owner.start >= self.start &&
			owner.end <= self.end &&
			!(owner.start === self.start && owner.end === self.end),
	);
	return comments.filter(
		(comment) => inZone(comment, self) && !nested.some((owner) => inZone(comment, owner)),
	);
}

/** The local names (and `ns.` namespaces) bound to the disposition doors in one module. */
interface DoorBindings {
	direct: Set<string>;
	namespaces: Set<string>;
}

const DOORS = ['reportDegraded', 'ignoreRejection'] as const;

function doorBindings(file: string, program: AstNode): DoorBindings {
	if (file === SWALLOW_MODULE) return { direct: new Set(DOORS), namespaces: new Set() };
	const bound: DoorBindings = { direct: new Set(), namespaces: new Set() };
	for (const statement of swallowImports(file, program)) bindDoors(bound, statement);
	return bound;
}

/** The module's value imports of src/core/errors/swallow.ts. */
function swallowImports(file: string, program: AstNode): AstNode[] {
	const known = new Set([SWALLOW_MODULE]);
	return valueImports(program).filter(
		(statement) =>
			resolveSpecifier(file, (statement.source as AstNode).value as string, known) ===
			SWALLOW_MODULE,
	);
}

/** A module's `import` declarations that bind values (not `import type`). */
function valueImports(program: AstNode): AstNode[] {
	return (program.body as AstNode[]).filter(
		(statement) => statement.type === 'ImportDeclaration' && statement.importKind !== 'type',
	);
}

function bindDoors(bound: DoorBindings, statement: AstNode): void {
	for (const binding of statement.specifiers as AstNode[]) {
		if (binding.type === 'ImportNamespaceSpecifier') bound.namespaces.add(nameOf(binding.local));
		else if (nameOf(binding.imported) === 'reportDegraded') bound.direct.add(nameOf(binding.local));
	}
}

/** Is this call a call of `reportDegraded` through a binding the module really holds? */
function callsReportDegraded(call: AstNode, bound: DoorBindings): boolean {
	const callee = unwrap(call.callee as AstNode);
	const name = identifierName(callee);
	if (name !== null) return bound.direct.has(name) && name !== 'ignoreRejection';
	return callee?.type === 'MemberExpression' && namespacedDegraded(callee, bound);
}

/** `swallow.reportDegraded(...)` through an `import * as swallow`. */
function namespacedDegraded(callee: AstNode, bound: DoorBindings): boolean {
	const namespace = identifierName(callee.object as AstNode);
	return (
		namespace !== null && bound.namespaces.has(namespace) && propertyOf(callee) === 'reportDegraded'
	);
}

/** Positions where a reference to the error only DECIDES, and carries nothing onward. */
function decidesOnly(node: AstNode, parent: AstNode | undefined): boolean {
	if (parent === undefined) return false;
	if (parent.type === 'ConditionalExpression') return parent.test === node;
	if (parent.type === 'BinaryExpression') return true;
	if (parent.type === 'UnaryExpression') return true;
	return false;
}

/** Is this expression a `console.<x>(...)` call (a log line carries nothing to the caller)? */
function isConsoleCall(node: AstNode): boolean {
	if (node.type !== 'CallExpression') return false;
	const callee = node.callee as AstNode;
	return (
		(callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') &&
		(callee.object as AstNode).type === 'Identifier' &&
		(callee.object as AstNode).name === 'console'
	);
}

/** Module-local function name → the indexes of the parameters it DROPS (swallows). */
type Drops = ReadonlyMap<string, ReadonlySet<number>>;

/**
 * The caught error's names, plus the module-local functions that DROP a parameter
 * (`function emptyOn(e) { return []; }`): handing the error to such a parameter forwards
 * nothing (`return emptyOn(e)` is the swallow, not a forward).
 */
class ErrorBinding extends Set<string> {
	constructor(
		names: Iterable<string>,
		readonly drops: Drops,
	) {
		super(names);
	}
}

const NO_DROPS: Drops = new Map();

function dropsOf(binding: ReadonlySet<string>): Drops {
	return binding instanceof ErrorBinding ? binding.drops : NO_DROPS;
}

/** The indexes of a function's parameters it swallows — each judged as a handler's error is. */
function droppedParameters(fn: AstNode): Set<number> {
	const dropped = new Set<number>();
	(fn.params as AstNode[]).forEach((param, index) => {
		const binding = new Set(patternNames(param));
		const context = { binding, continuations: new Set<string>(), escapes: new Set<string>() };
		if (binding.size > 0 && handlerSwallows(fn.body as AstNode, context)) dropped.add(index);
	});
	return dropped;
}

/** The module-local functions that drop at least one parameter (`droppedParameters`). */
function droppingFunctions(functions: ReadonlyMap<string, AstNode>): Drops {
	const drops = new Map<string, ReadonlySet<number>>();
	for (const [name, fn] of functions) {
		const dropped = droppedParameters(fn);
		if (dropped.size > 0) drops.set(name, dropped);
	}
	return drops;
}

/** Every parameter: a logging door's arguments are written to the log, never handed on. */
const EVERY_PARAMETER: ReadonlySet<number> = new (class extends Set<number> {
	override has(): boolean {
		return true;
	}
})();

/**
 * The engine's logging doors: they WRITE what they are handed and answer `void`, so a call
 * hands the error on to no one (`return logError(e)` is a log-and-swallow, like `console`).
 * Pinned to `src/core/errors/log.ts`'s exported `: void` functions by the gate (derived there).
 */
export const LOG_DOORS: readonly string[] = ['logError'];
export const LOG_MODULE = 'src/core/errors/log.ts';
const LOG_REEXPORTS = new Set([LOG_MODULE, 'src/core/errors/index.ts']);

/** The names (`logError`, `errors.logError`) a module calls the logging doors by. */
function logDoorDrops(file: string, program: AstNode): Map<string, ReadonlySet<number>> {
	const drops = new Map<string, ReadonlySet<number>>();
	for (const statement of valueImports(program)) {
		const from = resolveSpecifier(
			file,
			(statement.source as AstNode).value as string,
			LOG_REEXPORTS,
		);
		if (!LOG_REEXPORTS.has(from ?? '')) continue;
		for (const binding of statement.specifiers as AstNode[])
			for (const name of logDoorNames(binding)) drops.set(name, EVERY_PARAMETER);
	}
	return drops;
}

/** The names one import specifier gives the logging doors. */
function logDoorNames(binding: AstNode): string[] {
	const local = nameOf(binding.local);
	if (binding.type === 'ImportNamespaceSpecifier')
		return LOG_DOORS.map((door) => `${local}.${door}`);
	return LOG_DOORS.includes(nameOf(binding.imported)) ? [local] : [];
}

/** A callee's name as the drop table keys it: `f`, or `ns.f` through a namespace. */
function calleeKey(callee: AstNode | null): string {
	const name = identifierName(callee);
	if (name !== null || !isMember(callee)) return name ?? '';
	const owner = identifierName(callee?.object as AstNode);
	return owner === null ? '' : `${owner}.${propertyOf(callee as AstNode)}`;
}

/** Does an argument carrying the error reach a parameter the callee does NOT drop? */
function argumentsCarry(
	node: AstNode,
	callee: AstNode | null,
	binding: ReadonlySet<string>,
): boolean {
	const dropped = dropsOf(binding).get(calleeKey(callee));
	return (node.arguments as AstNode[]).some(
		(argument, index) => dropped?.has(index) !== true && carriesError(argument, binding),
	);
}

type Carrier = (node: AstNode, binding: ReadonlySet<string>) => boolean;

const carriesAny = (nodes: unknown, binding: ReadonlySet<string>): boolean =>
	((nodes as (AstNode | null)[]) ?? []).some((node) => carriesError(node, binding));

/** A call carries the error through an argument or the receiver (`wrap(e)`, `e.toString()`) — a log line never does. */
const callCarries: Carrier = (node, binding) => {
	if (isConsoleCall(node)) return false;
	const callee = unwrap(node.callee as AstNode);
	return receiverCarries(callee, binding) || argumentsCarry(node, callee, binding);
};

/** `e.toString()`, `e?.message.trim()`: the receiver of a method call carries the error. */
function receiverCarries(callee: AstNode | null, binding: ReadonlySet<string>): boolean {
	return isMember(callee) && carriesError(callee?.object as AstNode, binding);
}

/** An object literal carries the error through a property VALUE or a spread. */
const objectCarries: Carrier = (node, binding) =>
	(node.properties as AstNode[]).some((property) =>
		property.type === 'ObjectProperty'
			? carriesError(property.value as AstNode, binding)
			: property.type === 'SpreadElement' && carriesError(property.argument as AstNode, binding),
	);

/**
 * How each expression form passes a value on. Only VALUE positions carry: a conditional's
 * branches (not its test), `&&`'s right side, `+` (string building), a member's object, a
 * call's arguments and receiver. A comparison, a negation, `typeof`, a test — DECIDE and
 * carry nothing (`e.code === 'ENOENT' ? [] : null` answers [] or null, never the error).
 */
const CARRIERS: Readonly<Record<string, Carrier>> = {
	Identifier: (node, binding) => binding.has(node.name as string),
	ConditionalExpression: (node, binding) =>
		carriesError(node.consequent as AstNode, binding) ||
		carriesError(node.alternate as AstNode, binding),
	LogicalExpression: (node, binding) =>
		(node.operator !== '&&' && carriesError(node.left as AstNode, binding)) ||
		carriesError(node.right as AstNode, binding),
	BinaryExpression: (node, binding) =>
		node.operator === '+' &&
		(carriesError(node.left as AstNode, binding) || carriesError(node.right as AstNode, binding)),
	UnaryExpression: () => false,
	UpdateExpression: () => false,
	ArrowFunctionExpression: () => false,
	FunctionExpression: () => false,
	MemberExpression: (node, binding) => carriesError(node.object as AstNode, binding),
	OptionalMemberExpression: (node, binding) => carriesError(node.object as AstNode, binding),
	CallExpression: callCarries,
	OptionalCallExpression: callCarries,
	NewExpression: (node, binding) => carriesAny(node.arguments, binding),
	AwaitExpression: (node, binding) => carriesError(node.argument as AstNode, binding),
	SpreadElement: (node, binding) => carriesError(node.argument as AstNode, binding),
	AssignmentExpression: (node, binding) => carriesError(node.right as AstNode, binding),
	SequenceExpression: (node, binding) =>
		carriesError((node.expressions as AstNode[]).at(-1), binding),
	ArrayExpression: (node, binding) => carriesAny(node.elements, binding),
	ObjectExpression: objectCarries,
	TemplateLiteral: (node, binding) => carriesAny(node.expressions, binding),
	TaggedTemplateExpression: (node, binding) =>
		carriesAny((node.quasi as AstNode).expressions, binding),
};

/** Any form the table does not name: a reference anywhere outside a deciding position carries. */
function looselyCarries(expression: AstNode, binding: ReadonlySet<string>): boolean {
	let carried = false;
	walkOwnBody(expression, (node, ancestors) => {
		if (carried || node.type !== 'Identifier' || !binding.has(node.name as string)) return;
		const parent = ancestors[ancestors.length - 1];
		if (isNameOnly(node, parent) || decidesOnly(node, parent)) return;
		carried = true;
	});
	return carried;
}

/** Does this value CARRY the caught error onward — reach it through a value position? */
function carriesError(value: AstNode | null | undefined, binding: ReadonlySet<string>): boolean {
	const expression = unwrap(value);
	if (expression === null || binding.size === 0) return false;
	const carrier = CARRIERS[expression.type];
	return carrier === undefined ? looselyCarries(expression, binding) : carrier(expression, binding);
}

/** A parameter called like this IS a failure continuation (`reject(e)`, `done(e)`, `next(e)`). */
const CONTINUATION_NAME =
	/^(reject|fail)[A-Za-z0-9_]*$|^(done|next|cb|callback|onError|on_error|onFailure)$/;
/** `controller.error(e)`, `deferred.reject(e)`, `stream.destroy(e)`: a failure method on a parameter. */
const CONTINUATION_METHOD: ReadonlySet<string> = new Set([
	'error',
	'reject',
	'fail',
	'abort',
	'destroy',
]);

/** Is this callee a failure continuation the enclosing function was handed? */
function isContinuation(callee: AstNode, continuations: ReadonlySet<string>): boolean {
	const name = identifierName(callee);
	if (name !== null) return continuations.has(name) && CONTINUATION_NAME.test(name);
	return isMember(callee) && continuationMethod(callee, continuations);
}

/** `controller.error` / `deferred.reject` on a parameter the enclosing function was handed. */
function continuationMethod(callee: AstNode, continuations: ReadonlySet<string>): boolean {
	const object = identifierName(callee.object as AstNode);
	const method = propertyOf(callee);
	return (
		object !== null &&
		continuations.has(object) &&
		method !== null &&
		CONTINUATION_METHOD.has(method)
	);
}

/** `reject(error)` / `controller.error(error)`: the error handed to a failure continuation the enclosing function was given. */
function forwardsToContinuation(
	statement: AstNode,
	binding: ReadonlySet<string>,
	continuations: ReadonlySet<string>,
): boolean {
	if (statement.type !== 'ExpressionStatement') return false;
	const call = unwrap(
		(statement.expression as AstNode).type === 'AwaitExpression'
			? ((statement.expression as AstNode).argument as AstNode)
			: (statement.expression as AstNode),
	);
	if (call?.type !== 'CallExpression') return false;
	if (!isContinuation(call.callee as AstNode, continuations)) return false;
	return (call.arguments as AstNode[]).some((argument) => {
		const bare = unwrap(argument);
		return bare?.type === 'Identifier' && binding.has(bare.name as string);
	});
}

/** Collection methods that RECORD a value into a structure the caller reads (a report, a failure list). */
const RECORDING_METHODS: ReadonlySet<string> = new Set(['push', 'unshift', 'set', 'add']);

/** The root of a member chain (`a` of `a.b.c`, `this` of `this.x`). */
function memberRoot(node: AstNode | null): AstNode | null {
	let current = node;
	while (current?.type === 'MemberExpression' || current?.type === 'OptionalMemberExpression')
		current = unwrap(current.object as AstNode);
	return current;
}

/** Does a structure rooted here OUTLIVE the handler — `this`, or a name read outside it? */
function rootEscapes(root: AstNode | null, escapes: ReadonlySet<string>): boolean {
	if (root?.type === 'ThisExpression') return true;
	return root?.type === 'Identifier' && escapes.has(root.name as string);
}

/**
 * `failures.push(error)`, `report.error = String(error)`, `item.errors = [...]`: the error
 * RECORDED into a structure outside the handler — the caller can tell the failure apart.
 * The structure must OUTLIVE the handler: its root is `this` or a name the module reads
 * outside the handler (`escapes`) — `last = error` before a final `throw last` records; a
 * handler-local `sink.e = error`, or a stash nothing reads again, is a swallow.
 */
function recordsError(
	statement: AstNode,
	binding: ReadonlySet<string>,
	escapes: ReadonlySet<string>,
): boolean {
	if (statement.type !== 'ExpressionStatement') return false;
	const expression = unwrap(statement.expression as AstNode);
	if (expression?.type === 'AssignmentExpression') return assignsKept(expression, binding, escapes);
	return expression?.type === 'CallExpression' && pushesKept(expression, binding, escapes);
}

/** `report.error = e` / `last = e`: assigned into a structure that outlives the handler. */
function assignsKept(
	assignment: AstNode,
	binding: ReadonlySet<string>,
	escapes: ReadonlySet<string>,
): boolean {
	const root = memberRoot(unwrap(assignment.left as AstNode));
	return rootEscapes(root, escapes) && carriesError(assignment.right as AstNode, binding);
}

/** `failures.push(e)`: added to a collection that outlives the handler. */
function pushesKept(call: AstNode, binding: ReadonlySet<string>, escapes: ReadonlySet<string>) {
	const callee = call.callee as AstNode;
	if (!isMember(callee) || !RECORDING_METHODS.has(propertyOf(callee) ?? '')) return false;
	return (
		rootEscapes(memberRoot(unwrap(callee.object as AstNode)), escapes) &&
		(call.arguments as AstNode[]).some((argument) => carriesError(argument, binding))
	);
}

/**
 * The handler's own locals that hold a value derived from the error (`const outcome =
 * judge(error)`), added to the binding until nothing changes — returning one carries it.
 */
function derivedBinding(body: AstNode, binding: ReadonlySet<string>): Set<string> {
	const derived = new ErrorBinding(binding, dropsOf(binding));
	for (let grew = true; grew; ) {
		grew = false;
		walkOwnBody(body, (node) => {
			for (const name of carryingTargets(node, derived)) {
				if (!derived.has(name)) {
					derived.add(name);
					grew = true;
				}
			}
		});
	}
	return derived;
}

/**
 * The names a node makes carry the error: `const m = e.message`, `msg = String(e)`, and a
 * structure it is stored into (`entry.detail = detail; return entry`).
 */
function carryingTargets(node: AstNode, binding: ReadonlySet<string>): string[] {
	if (node.type === 'VariableDeclarator')
		return carriesError(node.init as AstNode, binding) ? patternNames(node.id) : [];
	if (node.type !== 'AssignmentExpression' || !carriesError(node.right as AstNode, binding))
		return [];
	const root = memberRoot(unwrap(node.left as AstNode));
	return root?.type === 'Identifier' ? [root.name as string] : [];
}

/** How control leaves a statement list: can it fall through, and does some exit swallow? */
interface Exit {
	falls: boolean;
	swallowedExit: boolean;
}

interface FlowContext {
	binding: ReadonlySet<string>;
	continuations: ReadonlySet<string>;
	/** Names the module reads outside the handler. */
	escapes: ReadonlySet<string>;
	/** Inside a `switch`: an unlabelled `break` leaves the switch (it falls out), it does not swallow. */
	switchBreak?: { seen: boolean };
}

/** An optional statement's exit; an absent one neither falls nor swallows. */
function optionalExit(statement: unknown, context: FlowContext): Exit {
	return statement ? statementExit(statement as AstNode, context) : NO_EXIT;
}

const NO_EXIT: Exit = { falls: false, swallowedExit: false };

/** A `try` statement: a finalizer that cannot complete decides; else block or handler falling falls. */
function tryExit(statement: AstNode, context: FlowContext): Exit {
	const block = statementExit(statement.block as AstNode, context);
	const handler = optionalExit((statement.handler as AstNode | null)?.body, context);
	const finalizer = statement.finalizer
		? statementExit(statement.finalizer as AstNode, context)
		: null;
	const swallowedExit = [block, handler, finalizer ?? NO_EXIT].some((exit) => exit.swallowedExit);
	const finalizerDecides = finalizer !== null && !finalizer.falls;
	return { falls: !finalizerDecides && (block.falls || handler.falls), swallowedExit };
}

/** A `switch`: it falls when no `default`, when a case breaks out, or when the last case falls. */
function switchExit(statement: AstNode, context: FlowContext): Exit {
	const breaks = { seen: false };
	const inner = { ...context, switchBreak: breaks };
	const cases = statement.cases as AstNode[];
	let swallowedExit = false;
	let lastFalls = true;
	for (const branch of cases) {
		const exit = listExit(branch.consequent as AstNode[], inner);
		swallowedExit ||= exit.swallowedExit;
		lastFalls = exit.falls;
	}
	const exhaustive = cases.some((branch) => branch.test === null || branch.test === undefined);
	return { falls: !exhaustive || breaks.seen || lastFalls, swallowedExit };
}

/** One value an expression may answer, with the path from the expression down to it. */
interface AnswerLeaf {
	leaf: AstNode;
	path: AstNode[];
}

/** The parts an answer splits into: a branch of `?:`, a side of a logical, a sequence's last. */
const LEAF_SPLITS: Readonly<
	Record<string, (node: AstNode, binding: ReadonlySet<string>) => AstNode[] | null>
> = {
	ConditionalExpression: (node) => [node.consequent as AstNode, node.alternate as AstNode],
	// `e || x` / `e ?? x` answer the error itself (a thrown value is truthy, not nullish);
	// `c && e` answers `c` when it is falsy.
	LogicalExpression: (node, binding) =>
		node.operator !== '&&' && carriesError(node.left as AstNode, binding)
			? null
			: [node.left as AstNode, node.right as AstNode],
	SequenceExpression: (node) => [(node.expressions as AstNode[]).at(-1) as AstNode],
	ParenthesizedExpression: (node) => [node.expression as AstNode],
	TSAsExpression: (node) => [node.expression as AstNode],
	TSNonNullExpression: (node) => [node.expression as AstNode],
	TSSatisfiesExpression: (node) => [node.expression as AstNode],
	AwaitExpression: (node) => [node.argument as AstNode],
};

/** Every value an answer may be: `strict ? e : []` is `e` OR `[]`, each judged alone. */
function answerLeaves(
	value: AstNode,
	binding: ReadonlySet<string>,
	path: readonly AstNode[] = [],
): AnswerLeaf[] {
	const here = [...path, value];
	const parts = LEAF_SPLITS[value.type]?.(value, binding) ?? null;
	if (parts === null) return [{ leaf: value, path: here }];
	return parts.flatMap((part) => answerLeaves(part, binding, here));
}

/** Does an answer hand the error on in EVERY value it may be? (A bare `return` does not.) */
function forwards(value: AstNode | null | undefined, binding: ReadonlySet<string>): boolean {
	if (value === null || value === undefined) return false;
	return answerLeaves(value, binding).every(({ leaf }) => carriesError(leaf, binding));
}

/** Any non-carrying `return`, or a `break` / `continue` that LEAVES the statement (not one local to a loop inside it). */
function nestedSwallowingExit(statement: AstNode, context: FlowContext): boolean {
	let found = false;
	walkOwnBody(statement, (node, ancestors) => {
		if (found) return;
		if (node.type === 'ReturnStatement') {
			found = !forwards(node.argument as AstNode | null, context.binding);
		} else if (node.type === 'BreakStatement' || node.type === 'ContinueStatement') {
			found = !jumpsWithin(node, ancestors);
		}
	});
	return found;
}

const LOOP_NODE = /^(For|ForIn|ForOf|While|DoWhile)Statement$/;

/**
 * Does this `break` / `continue` land inside the walked statement: its label is declared
 * there, or (unlabelled) a loop there — or, for a `break`, a `switch` — encloses it?
 */
function jumpsWithin(jump: AstNode, ancestors: readonly AstNode[]): boolean {
	const label = (jump.label as AstNode | null | undefined) ?? null;
	if (label !== null)
		return ancestors.some(
			(ancestor) =>
				ancestor.type === 'LabeledStatement' && nameOf(ancestor.label) === nameOf(label),
		);
	const breaks = jump.type === 'BreakStatement';
	return ancestors.some(
		(ancestor) => LOOP_NODE.test(ancestor.type) || (breaks && ancestor.type === 'SwitchStatement'),
	);
}

type ExitRule = (statement: AstNode, context: FlowContext) => Exit;

/** `break`: out of the enclosing `switch` (it falls out of it), else out of a loop (a swallow). */
const breakExit: ExitRule = (statement, context) => {
	if (context.switchBreak === undefined || statement.label != null) return SWALLOWED_EXIT;
	context.switchBreak.seen = true;
	return NO_EXIT;
};

const SWALLOWED_EXIT: Exit = { falls: false, swallowedExit: true };

/** `if`: either branch may fall or swallow; a missing `else` falls. */
const ifExit: ExitRule = (statement, context) => {
	const consequent = statementExit(statement.consequent as AstNode, context);
	const alternate = statement.alternate
		? statementExit(statement.alternate as AstNode, context)
		: { falls: true, swallowedExit: false };
	return {
		falls: consequent.falls || alternate.falls,
		swallowedExit: consequent.swallowedExit || alternate.swallowedExit,
	};
};

/** Any other statement: it ends the path when it forwards or records the error, else it falls. */
const plainExit: ExitRule = (statement, context) => {
	const ends =
		forwardsToContinuation(statement, context.binding, context.continuations) ||
		recordsError(statement, context.binding, context.escapes);
	if (ends) return NO_EXIT;
	return { falls: true, swallowedExit: nestedSwallowingExit(statement, context) };
};

/** How each statement kind leaves the handler. */
const EXIT_RULES: Readonly<Record<string, ExitRule>> = {
	ThrowStatement: () => NO_EXIT,
	ReturnStatement: (statement, context) => ({
		falls: false,
		swallowedExit: !forwards(statement.argument as AstNode | null, context.binding),
	}),
	BreakStatement: breakExit,
	ContinueStatement: () => SWALLOWED_EXIT,
	BlockStatement: (statement, context) => listExit(statement.body as AstNode[], context),
	TryStatement: tryExit,
	SwitchStatement: switchExit,
	IfStatement: ifExit,
};

function statementExit(statement: AstNode, context: FlowContext): Exit {
	return (EXIT_RULES[statement.type] ?? plainExit)(statement, context);
}

function listExit(statements: readonly AstNode[], context: FlowContext): Exit {
	let swallowedExit = false;
	for (const statement of statements) {
		const exit = statementExit(statement, context);
		swallowedExit ||= exit.swallowedExit;
		if (!exit.falls) return { falls: false, swallowedExit };
	}
	return { falls: true, swallowedExit };
}

/** How control leaves a handler body (a block, or an arrow's expression body). */
function handlerExit(body: AstNode, context: FlowContext): Exit {
	if (body.type !== 'BlockStatement')
		return { falls: false, swallowedExit: !forwards(body, context.binding) };
	const derived = { ...context, binding: derivedBinding(body, context.binding) };
	return listExit(body.body as AstNode[], derived);
}

/** Does this handler body swallow the error? */
export function handlerSwallows(body: AstNode, context: FlowContext): boolean {
	const exit = handlerExit(body, context);
	return exit.falls || exit.swallowedExit;
}

/**
 * The ABSENCE of a value: `null`, `undefined`, `void x` (or nothing at all). The only answers
 * a probe or a degraded handler may give for an error it has not positively identified: they lie outside every
 * success domain, so the caller can tell "could not read" from "nothing there". Anything
 * else — `[]`, `{ rows: [], total: 0 }`, `empty()`, `Object.create(null)`, `false`, `-0` — is a
 * value the caller may act on as data. An ALLOWLIST: the spellings of an empty are endless.
 */
function isAbsence(value: AstNode | null | undefined): boolean {
	const node = unwrap(value);
	if (node === null || node.type === 'NullLiteral') return true;
	if (node.type === 'Identifier') return node.name === 'undefined';
	return node.type === 'UnaryExpression' && node.operator === 'void';
}

/** Names a node binds, each with whether the value it binds is an absence. */
type Bound = readonly (readonly [string, boolean])[];

const NEVER_ABSENT = (names: readonly string[]): Bound =>
	names.map((name) => [name, false] as const);

const PATTERN_NODE = /^(ObjectPattern|ArrayPattern|AssignmentPattern|RestElement)$/;

/** `const x = v` binds v; a loop head (`for (const x of xs)`) or a pattern binds values. */
function declaratorBinds(node: AstNode, ancestors: readonly AstNode[]): Bound {
	const id = node.id as AstNode;
	const loop = ancestors.at(-2);
	const head =
		loop !== undefined && /^For(Of|In)Statement$/.test(loop.type) && loop.left === ancestors.at(-1);
	if (id.type !== 'Identifier' || head) return NEVER_ABSENT(patternNames(id));
	return [[id.name as string, isAbsence(node.init as AstNode | null)]];
}

/** `x = v` binds v; `x += v` and a destructuring assignment bind values. */
function assignmentBinds(node: AstNode): Bound {
	const target = unwrap(node.left as AstNode);
	if (target?.type === 'Identifier')
		return [[target.name as string, node.operator === '=' && isAbsence(node.right as AstNode)]];
	return target !== null && PATTERN_NODE.test(target.type)
		? NEVER_ABSENT(patternNames(target))
		: [];
}

/** A bare identifier a loop head or an update writes (`for (x of xs)`, `x++`). */
function writtenIdentifier(target: AstNode | undefined): Bound {
	return target?.type === 'Identifier' ? NEVER_ABSENT([target.name as string]) : [];
}

/** How each binding form binds names (function parameters and catch params: always values). */
const NAME_BINDERS: Readonly<
	Record<string, (node: AstNode, ancestors: readonly AstNode[]) => Bound>
> = {
	VariableDeclarator: declaratorBinds,
	AssignmentExpression: (node) => assignmentBinds(node),
	UpdateExpression: (node) => writtenIdentifier(node.argument as AstNode),
	ForOfStatement: (node) => writtenIdentifier(node.left as AstNode),
	ForInStatement: (node) => writtenIdentifier(node.left as AstNode),
	CatchClause: (node) => (node.param ? NEVER_ABSENT(patternNames(node.param)) : []),
};

function bindsOf(node: AstNode, ancestors: readonly AstNode[]): Bound {
	if (FUNCTION_NODE.test(node.type))
		return NEVER_ABSENT((node.params as AstNode[]).flatMap((param) => patternNames(param)));
	return NAME_BINDERS[node.type]?.(node, ancestors) ?? [];
}

/**
 * Names that only ever hold an absence: every declaration and every assignment of the name,
 * anywhere in the module, is `null` / `undefined` / `void x` / no initialiser. An imported
 * name, a parameter, a loop variable, a destructured name, or one ever given a value is not.
 */
function absentNames(program: AstNode): Set<string> {
	const verdicts = new Map<string, boolean>();
	walkAst(program, [], (node, ancestors) => {
		for (const [name, absent] of bindsOf(node, ancestors))
			verdicts.set(name, (verdicts.get(name) ?? true) && absent);
	});
	for (const statement of valueImports(program)) {
		for (const imported of statement.specifiers as AstNode[])
			verdicts.set(nameOf(imported.local), false);
	}
	return new Set([...verdicts].filter(([, absent]) => absent).map(([name]) => name));
}

type AbsenceRule = (node: AstNode, absent: ReadonlySet<string>) => boolean;

/** The forms that answer an absence only when EVERY value they may yield is one. */
const ABSENT_ANSWERS: Readonly<Record<string, AbsenceRule>> = {
	ConditionalExpression: (node, absent) =>
		answersAbsence(node.consequent as AstNode, absent) &&
		answersAbsence(node.alternate as AstNode, absent),
	LogicalExpression: (node, absent) =>
		answersAbsence(node.left as AstNode, absent) && answersAbsence(node.right as AstNode, absent),
	SequenceExpression: (node, absent) =>
		answersAbsence((node.expressions as AstNode[]).at(-1) as AstNode, absent),
	AwaitExpression: (node, absent) => answersAbsence(node.argument as AstNode, absent),
	Identifier: (node, absent) => node.name === 'undefined' || absent.has(node.name as string),
};

/** Can this answer ONLY be an absence (every branch, every name it reads)? */
function answersAbsence(value: AstNode, absent: ReadonlySet<string>): boolean {
	const node = unwrap(value);
	const rule = node === null ? undefined : ABSENT_ANSWERS[node.type];
	return rule === undefined ? isAbsence(node) : rule(node as AstNode, absent);
}

/** A value a void handler may not produce: anything but `undefined`, `void x` or a side-effect call. */
function answersAValue(value: AstNode): boolean {
	const node = unwrap(value);
	if (node === null) return false;
	if (node.type === 'Identifier') return node.name !== 'undefined';
	if (node.type === 'UnaryExpression') return node.operator !== 'void';
	return !/^(CallExpression|OptionalCallExpression|AwaitExpression)$/.test(node.type);
}

/** What a swallowing handler leaves the caller holding. */
interface Answers {
	/** Non-carrying `return` arguments, or the expression body. */
	returned: AstNode[];
	/** Right sides of `x = …` in the handler's own body. */
	assigned: AstNode[];
	/** It can fall through after its `try` assigned a variable that ever holds a value. */
	fallThroughValue: boolean;
	/** The returned/assigned values reached only for a POSITIVELY identified error. */
	identified: Set<AstNode>;
}

/**
 * Record what one answer leaves: each of its leaves that does not carry the error, marked
 * identified when the branch that reaches it was selected by a positive test of the error.
 */
function addAnswer(
	answers: Answers,
	list: AstNode[],
	at: { value: AstNode; path: readonly AstNode[]; binding: ReadonlySet<string> },
): void {
	for (const { leaf, path } of answerLeaves(at.value, at.binding, at.path)) {
		if (carriesError(leaf, at.binding)) continue;
		list.push(leaf);
		if (identifiedExit(path, at.binding)) answers.identified.add(leaf);
	}
}

/** The handler's non-carrying `return` arguments, and the names its own body assigns. */
function returnedAndAssigned(raw: RawHandler, answers: Answers): Set<string> {
	const binding = derivedBinding(raw.body, raw.binding);
	const reassigned = new Set<string>();
	const answer = (list: AstNode[], value: AstNode, path: readonly AstNode[]) =>
		addAnswer(answers, list, { value, path, binding });
	walkOwnBody(raw.body, (node, ancestors) => {
		const argument = node.argument as AstNode | null | undefined;
		if (node.type === 'ReturnStatement' && argument)
			answer(answers.returned, argument, [...ancestors, node]);
	});
	walkOwnBody(raw.body, (node, ancestors) => {
		if (node.type !== 'AssignmentExpression' || node.operator !== '=') return;
		if (ancestors.some((ancestor) => ancestor.type === 'CatchClause')) return;
		const target = unwrap(node.left as AstNode);
		if (target?.type === 'Identifier') reassigned.add(target.name as string);
		answer(answers.assigned, node.right as AstNode, [...ancestors, node]);
	});
	return reassigned;
}

type Polarity = 'positive' | 'negative' | null;

const FLIPPED: Readonly<Record<'positive' | 'negative', Polarity>> = {
	positive: 'negative',
	negative: 'positive',
};

const EQUALITY_POLARITY: Readonly<Record<string, Polarity>> = {
	'===': 'positive',
	'==': 'positive',
	'!==': 'negative',
	'!=': 'negative',
	instanceof: 'positive',
};

/** `e instanceof Error` / `Object`: every thrown error is one — it identifies nothing. */
const VACUOUS_CLASSES = new Set(['Error', 'Object']);

/** `String(e)`, `Boolean(e)`: a coercion is truthy for any error — it identifies nothing. */
const COERCIONS = new Set(['String', 'Boolean', 'Number', 'Object']);

/** An operand that identifies nothing: an absence, `typeof x`, or a catch-all class. */
function vacuousOperand(node: AstNode, operator: string): boolean {
	const operand = unwrap(node);
	if (isAbsence(operand)) return true;
	if (operand?.type === 'UnaryExpression' && operand.operator === 'typeof') return true;
	return operator === 'instanceof' && VACUOUS_CLASSES.has(identifierName(operand) ?? '');
}

/**
 * What a test that READS the error says when TRUE: `positive` — it identified the error
 * (`e.code === 'ENOENT'`, `e instanceof NotFound`, `isMissing(e)`); `negative` — it is NOT
 * that error (`e.code !== 'ENOENT'`, `!(e instanceof NotFound)`); null — it identifies
 * nothing (`e === undefined`, `e.code`, a test that never reads the error).
 */
function testPolarity(test: AstNode | null | undefined, binding: ReadonlySet<string>): Polarity {
	const node = unwrap(test);
	if (node === null || !references(node, binding)) return null;
	const rule = POLARITY_RULES[node.type];
	if (rule !== undefined) return rule(node, binding);
	return predicatePolarity(node);
}

/** `isMissing(e)`: a named predicate identifies; a coercion (`String(e)`) does not. */
function predicatePolarity(node: AstNode): Polarity {
	if (!CALL_NODE.test(node.type)) return null;
	return COERCIONS.has(identifierName(unwrap(node.callee as AstNode)) ?? '') ? null : 'positive';
}

/** `!t` flips what `t` says; any other unary identifies nothing. */
function negatedPolarity(node: AstNode, binding: ReadonlySet<string>): Polarity {
	if (node.operator !== '!') return null;
	const inner = testPolarity(node.argument as AstNode, binding);
	return inner === null ? null : FLIPPED[inner];
}

const POLARITY_RULES: Readonly<
	Record<string, (node: AstNode, binding: ReadonlySet<string>) => Polarity>
> = {
	UnaryExpression: negatedPolarity,
	LogicalExpression: (node, binding) => logicalPolarity(node, binding),
	BinaryExpression: (node) => binaryPolarity(node),
};

/**
 * `e.code === 'X'` / `e instanceof NotFound`. An absence, a `typeof`, or a catch-all class
 * on either side identifies nothing (`e === undefined`, `typeof e === 'object'`, `e
 * instanceof Error`); so does `'code' in e` — a property every error may have.
 */
function binaryPolarity(node: AstNode): Polarity {
	const operator = node.operator as string;
	const operands = [node.left as AstNode, node.right as AstNode];
	if (operands.some((operand) => vacuousOperand(operand, operator))) return null;
	return EQUALITY_POLARITY[operator] ?? null;
}

/**
 * `a && b` / `a || b`: the operands that read the error must agree. One that does not
 * only NARROWS a positive test (`&&`) or WIDENS a negative one (`||`); otherwise it lets
 * an unidentified error through (`!force && e.code !== 'X'` throws nothing when forced).
 */
function logicalPolarity(node: AstNode, binding: ReadonlySet<string>): Polarity {
	const reading = [node.left as AstNode, node.right as AstNode].filter((operand) =>
		references(operand, binding),
	);
	const polarities = new Set(reading.map((operand) => testPolarity(operand, binding)));
	const [polarity = null] = polarities;
	if (polarities.size !== 1 || polarity === null || reading.length === 2) return polarity;
	return TOLERATED_BY[node.operator as string] === polarity ? polarity : null;
}

/** The polarity a test keeps when an operand that does not read the error joins it. */
const TOLERATED_BY: Readonly<Record<string, Polarity>> = { '&&': 'positive', '||': 'negative' };

/** Does a branch node select the IDENTIFIED side of a test or a `switch` on the error? */
function selectsIdentified(
	ancestor: AstNode,
	child: AstNode | undefined,
	binding: ReadonlySet<string>,
): boolean {
	if (child === undefined) return false;
	if (ancestor.type === 'SwitchStatement')
		return child.test != null && references(ancestor.discriminant, binding);
	return BRANCH_NODE.test(ancestor.type) && branchIdentifies(ancestor, child, binding);
}

const BRANCH_NODE = /^(IfStatement|ConditionalExpression)$/;

/** The consequent of a positive test, or the alternate of a negative one. */
function branchIdentifies(branch: AstNode, child: AstNode, binding: ReadonlySet<string>): boolean {
	const polarity = testPolarity(branch.test as AstNode, binding);
	const side =
		child === branch.consequent ? 'positive' : child === branch.alternate ? 'negative' : null;
	return side !== null && polarity === side;
}

/** `if (<negative test>) throw …` with no else: every error past it was identified. */
function isThrowGuard(statement: AstNode, binding: ReadonlySet<string>): boolean {
	if (statement.type !== 'IfStatement' || statement.alternate) return false;
	if (testPolarity(statement.test as AstNode, binding) !== 'negative') return false;
	const consequent = statement.consequent as AstNode;
	const last =
		consequent.type === 'BlockStatement' ? (consequent.body as AstNode[]).at(-1) : consequent;
	return last?.type === 'ThrowStatement';
}

/** Is `child` preceded, in its statement list, by a throw guard? */
function guardedBefore(
	ancestor: AstNode,
	child: AstNode | undefined,
	binding: ReadonlySet<string>,
): boolean {
	const list = (ancestor.type === 'SwitchCase' ? ancestor.consequent : ancestor.body) as unknown;
	if (child === undefined || !Array.isArray(list)) return false;
	const at = (list as AstNode[]).indexOf(child);
	return (list as AstNode[]).slice(0, Math.max(at, 0)).some((s) => isThrowGuard(s, binding));
}

/**
 * Is the exit at the end of `path` (the handler body down to it) reached only for a
 * POSITIVELY identified error: inside the branch a positive test selects (or the else of a
 * negative one, or a `case` of a switch on the error), or after `if (<negative>) throw`?
 * A throw for SOME errors is not enough — `if (e.code === 'EACCES') throw e; return []`
 * still answers [] for EIO.
 */
function identifiedExit(path: readonly AstNode[], binding: ReadonlySet<string>): boolean {
	return path.some(
		(ancestor, at) =>
			selectsIdentified(ancestor, path[at + 1], binding) ||
			guardedBefore(ancestor, path[at + 1], binding),
	);
}

function answersOf(raw: RawHandler, absent: ReadonlySet<string>): Answers {
	const answers: Answers = {
		returned: [],
		assigned: [],
		fallThroughValue: false,
		identified: new Set(),
	};
	if (raw.body.type !== 'BlockStatement') {
		addAnswer(answers, answers.returned, { value: raw.body, path: [], binding: raw.binding });
		return answers;
	}
	const reassigned = returnedAndAssigned(raw, answers);
	const falls = handlerExit(raw.body, contextOf(raw)).falls;
	const binding = derivedBinding(raw.body, raw.binding);
	const guarded = (raw.body.body as AstNode[]).some((statement) =>
		isThrowGuard(statement, binding),
	);
	answers.fallThroughValue =
		falls &&
		!guarded &&
		[...raw.assignedInTry].some((name) => !reassigned.has(name) && !absent.has(name));
	return answers;
}

const EMPTY_BAN =
	'answers with a VALUE (anything but null / undefined / void x — returned, assigned, or left behind by falling through to a variable the try assigned) for an error it has not positively identified — the caller cannot tell "nothing there" from "could not read": answer null/undefined, identify the error first (`if (e.code !== "ENOENT") throw e;`, or the branch `e.code === "ENOENT"` selects), or propagate';

const CLEANUP_BAN =
	'swallow:cleanup is a VOID side effect — it may not answer a value (only undefined or void x; a side-effect call only when the .catch result is discarded) nor leave a domain empty behind; a handler that decides what the caller holds is a probe or degraded';

/** Does the handler leave its caller a value (answered, assigned, or fallen through to)? */
function leavesValue(answers: Answers, absent: ReadonlySet<string>): boolean {
	const values = [...answers.returned, ...answers.assigned].filter(
		(value) => !answers.identified.has(value),
	);
	return answers.fallThroughValue || values.some((value) => !answersAbsence(value, absent));
}

/** The structural bans (CONVENTIONS §1) a handler's disposition puts on what it answers. */
function banProblems(
	raw: RawHandler,
	disposition: Disposition | null,
	absent: ReadonlySet<string>,
): string[] {
	if (disposition === null) return [];
	const answers = answersOf(raw, absent);
	if (disposition === 'cleanup') return cleanupProblems(answers, absent, raw.discarded);
	if (!leavesValue(answers, absent)) return [];
	return [`${DISPOSITION_SPELLING[disposition]} ${EMPTY_BAN}`];
}

/**
 * A cleanup answers nothing: no value left behind (assigned, or fallen through to), and
 * what it returns is an absence (`undefined`, `void unlink(tmp)`) — or, when the `.catch`
 * result is DISCARDED (`p.catch(() => unlink(tmp));`), a side-effect call. Handed back to
 * a caller, a returned call is a value like any other (`() => Object.freeze([])`).
 */
function cleanupProblems(
	answers: Answers,
	absent: ReadonlySet<string>,
	discarded: boolean,
): string[] {
	const left =
		answers.fallThroughValue || answers.assigned.some((value) => !answersAbsence(value, absent));
	const answered = discarded
		? answers.returned.some(answersAValue)
		: answers.returned.some((value) => !answersAbsence(value, absent));
	return left || answered ? [CLEANUP_BAN] : [];
}

const DISPOSITION_SPELLING: Readonly<Record<Disposition, string>> = {
	probe: 'swallow:probe',
	cleanup: 'swallow:cleanup',
	degraded: 'reportDegraded',
};

/** One tag's disposition, or the problem with it. */
function tagDisposition(tag: SwallowTag): { kind?: Disposition; problem?: string } {
	if (tag.kind !== 'probe' && tag.kind !== 'cleanup') {
		return {
			problem: `swallow:${tag.kind} is not a disposition — write swallow:probe or swallow:cleanup with a reason, or call reportDegraded`,
		};
	}
	const thin = thinReasonProblem(tag.reason, TAG_REASON_MIN_WORDS);
	return thin === null ? { kind: tag.kind } : { problem: `swallow:${tag.kind}: ${thin}` };
}

/** Does the handler's body call reportDegraded() unconditionally (on every path)? */
function callsDegraded(body: AstNode, bound: DoorBindings, context: FlowContext): boolean {
	if (body.type !== 'BlockStatement') return reportsUnconditionally(body, bound);
	const statements = body.body as AstNode[];
	const at = statements.findIndex((statement) => reportsUnconditionally(statement, bound));
	return at !== -1 && reachedEveryTime(statements.slice(0, at), body, context);
}

/**
 * Do the statements before the report always fall through to it? A `return`, or a
 * `break` / `continue` leaving the handler, skips it on that path (a narrowing `throw`
 * does not: that error is not swallowed at all).
 */
function reachedEveryTime(
	prefix: readonly AstNode[],
	body: AstNode,
	context: FlowContext,
): boolean {
	const exit = listExit(prefix, { ...context, binding: derivedBinding(body, context.binding) });
	return exit.falls && !exit.swallowedExit;
}

/**
 * A reportDegraded() call that runs on EVERY path through the handler: a top-level statement
 * of its body (`reportDegraded(…);`, `await reportDegraded(…)`, `return reportDegraded(…)`) or
 * an expression body. One under an `if`, a loop or a `&&` reports only sometimes — the rest
 * of the time the swallow is silent, which is what the door exists to prevent.
 */
function reportsUnconditionally(statement: AstNode, bound: DoorBindings): boolean {
	const expression =
		statement.type === 'ExpressionStatement' || statement.type === 'ReturnStatement'
			? (statement.expression ?? statement.argument)
			: statement;
	let call = unwrap(expression as AstNode | null);
	if (call?.type === 'AwaitExpression') call = unwrap(call.argument as AstNode);
	return call?.type === 'CallExpression' && callsReportDegraded(call, bound);
}

/** The disposition a handler states, and what is wrong with how it states it. */
function dispositionOf(
	body: AstNode,
	tags: readonly SwallowTag[],
	bound: DoorBindings,
	context: FlowContext,
): { disposition: Disposition | null; problems: string[] } {
	const judged = tags.map(tagDisposition);
	const problems = judged.flatMap((tag) => (tag.problem === undefined ? [] : [tag.problem]));
	const stated = judged.flatMap((tag) => (tag.kind === undefined ? [] : [tag.kind]));
	if (callsDegraded(body, bound, context)) stated.push('degraded');
	const distinct = [...new Set(stated)];
	if (distinct.length > 1) {
		problems.push(`two dispositions (${distinct.join(', ')}) — a swallow has exactly one`);
	}
	return { disposition: problems.length === 0 ? (stated[0] ?? null) : null, problems };
}

/** The names a function's parameters bind. */
function parameterNames(fn: AstNode): string[] {
	return (fn.params as AstNode[]).flatMap((param) =>
		patternNames(param.type === 'TSParameterProperty' ? param.parameter : param),
	);
}

/** Every parameter of every function enclosing a node: the continuations it may forward to. */
function enclosingParameters(ancestors: readonly AstNode[]): Set<string> {
	const names = new Set<string>();
	for (const ancestor of ancestors) {
		if (FUNCTION_NODE.test(ancestor.type))
			for (const name of parameterNames(ancestor)) names.add(name);
	}
	return names;
}

function isFunctionLiteral(node: AstNode | null | undefined): boolean {
	return node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';
}

/** Which argument of a promise method is its rejection handler. */
const REJECTION_ARGUMENT: ReadonlyMap<string, number> = new Map([
	['catch', 0],
	['then', 1],
]);

/** The rejection handler a promise call installs: `.catch(h)`, or `.then(ok, h)`. Any form. */
function rejectionArgument(node: AstNode): AstNode | null {
	const at = rejectionIndex(node);
	const handler = at === undefined ? undefined : (node.arguments as AstNode[])[at];
	return handler === undefined || installsNothing(handler) ? null : handler;
}

/** For a `.catch(…)` / `.then(…)` call: the index of its rejection-handler argument. */
function rejectionIndex(node: AstNode): number | undefined {
	if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return undefined;
	const callee = node.callee as AstNode;
	return isMember(callee) ? REJECTION_ARGUMENT.get(propertyOf(callee) ?? '') : undefined;
}

/** `.then(ok, undefined)` / `.then(ok, null)` install no rejection handler. */
function installsNothing(handler: AstNode): boolean {
	return handler.type === 'NullLiteral' || identifierName(handler) === 'undefined';
}

/** `x.catch(fn)` / `x.then(ok, fn)` with a function LITERAL — the handler is the function. */
function promiseCatchHandler(node: AstNode): AstNode | null {
	const handler = rejectionArgument(node);
	return isFunctionLiteral(handler) ? handler : null;
}

/** Module-level and nested named functions, by name (`function ignore() {}`, `const noop = () => {}`). */
function localFunctions(program: AstNode): Map<string, AstNode> {
	const functions = new Map<string, AstNode>();
	walkAst(program, [], (node) => {
		if (node.type === 'FunctionDeclaration' && node.id) functions.set(nameOf(node.id), node);
		const id = node.id as AstNode | undefined;
		if (
			node.type === 'VariableDeclarator' &&
			id?.type === 'Identifier' &&
			isFunctionLiteral(node.init as AstNode)
		)
			functions.set(id.name as string, node.init as AstNode);
	});
	return functions;
}

/** The empty body a handler the census cannot see into is judged as: it swallows. */
const UNSEEN_BODY: AstNode = { type: 'BlockStatement', body: [] } as unknown as AstNode;

/** A handler found in the tree, before it is judged. */
interface RawHandler {
	form: 'catch' | '.catch' | '.catch(ref)';
	range: AstNode;
	/** A handler passed BY REFERENCE: the function it resolves to also owns tag comments. */
	resolved?: AstNode;
	body: AstNode;
	binding: Set<string>;
	continuations: Set<string>;
	escapes: Set<string>;
	/** Variables the guarded `try` block assigns (a `catch` clause only). */
	assignedInTry: Set<string>;
	/** A `.catch(...)` whose result no one reads (`p.catch(h);`): what `h` returns goes nowhere. */
	discarded: boolean;
	line: number;
}

/** Layers a discarded promise may sit under: `await p.catch(h);`, `void p.catch(h);`. */
const DISCARDING_LAYER = /^(AwaitExpression|ParenthesizedExpression|UnaryExpression)$/;

/** Is the `.catch(...)` call's result thrown away — the expression of a statement? */
function resultDiscarded(ancestors: readonly AstNode[]): boolean {
	for (let at = ancestors.length - 1; at >= 0; at--) {
		const parent = ancestors[at] as AstNode;
		if (parent.type === 'ExpressionStatement') return true;
		if (!DISCARDING_LAYER.test(parent.type)) return false;
		if (parent.type === 'UnaryExpression' && parent.operator !== 'void') return false;
	}
	return false;
}

function contextOf(raw: RawHandler): FlowContext {
	return { binding: raw.binding, continuations: raw.continuations, escapes: raw.escapes };
}

/** Is this identifier only WRITTEN here (an assignment target, a declared name)? */
function writtenOnly(node: AstNode, parent: AstNode | undefined): boolean {
	if (parent?.type === 'AssignmentExpression' && parent.left === node) return true;
	return parent?.type === 'VariableDeclarator' && parent.id === node;
}

/** Every position where the module READS a name (not a write, not a property key). */
function readIndex(program: AstNode): Map<string, number[]> {
	const reads = new Map<string, number[]>();
	walkAst(program, [], (node, path) => {
		if (node.type !== 'Identifier') return;
		const parent = path[path.length - 1];
		if (isNameOnly(node, parent) || writtenOnly(node, parent)) return;
		const name = node.name as string;
		reads.set(name, [...(reads.get(name) ?? []), startOf(node)]);
	});
	return reads;
}

/**
 * The names the module reads OUTSIDE the handler — a variable the handler stores the error
 * in is read again (`throw last` after a retry loop, `if (!envelope.ok)`, a closure's
 * `tailFailure`), so storing it there carries the error; one nothing reads again is a stash.
 */
function escapingNames(reads: ReadonlyMap<string, number[]>, handler: AstNode): Set<string> {
	const from = startOf(handler);
	const to = endOf(handler);
	const names = new Set<string>();
	for (const [name, positions] of reads) {
		if (positions.some((at) => at < from || at > to)) names.add(name);
	}
	return names;
}

/** Methods that FILL a collection in place (an accumulator the caller reads after the try). */
const MUTATING_METHODS: ReadonlySet<string> = new Set([
	...RECORDING_METHODS,
	'splice',
	'fill',
	'assign',
]);

/**
 * The variable a node in the `try` writes: `rows = …`, `rows.x = …`, `rows.push(…)`,
 * `Object.assign(rows, …)` (the TARGET, not `Object`).
 */
function writtenVariable(node: AstNode): AstNode | null {
	if (node.type === 'AssignmentExpression') return memberRoot(unwrap(node.left as AstNode));
	if (node.type !== 'CallExpression') return null;
	const callee = node.callee as AstNode;
	if (callee.type !== 'MemberExpression' || !MUTATING_METHODS.has(nameOf(callee.property)))
		return null;
	const receiver = unwrap(callee.object as AstNode);
	const target =
		identifierName(receiver) === 'Object' ? (node.arguments as AstNode[])[0] : receiver;
	return memberRoot(unwrap(target));
}

/** The nodes that DECLARE names (a binding, a function's parameters, a catch parameter). */
const DECLARING_NODE =
	/^(VariableDeclarator|CatchClause|FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ObjectMethod|ClassMethod|ClassPrivateMethod)$/;

/**
 * Variables a `try` block assigns or fills (`rows = read()`, `rows.push(...read())`) —
 * through a callback too (`read().forEach((r) => rows.push(r))`): a name declared inside
 * the block (a callback's parameter or local) is the block's own, not one it fills.
 */
function assignedNames(tryStatement: AstNode | undefined): Set<string> {
	const names = new Set<string>();
	if (tryStatement?.type !== 'TryStatement') return names;
	const own = new Set<string>();
	walkAst(tryStatement.block, [], (node, ancestors) => {
		if (DECLARING_NODE.test(node.type))
			for (const [name] of bindsOf(node, ancestors)) own.add(name);
		const target = writtenVariable(node);
		if (target?.type === 'Identifier') names.add(target.name as string);
	});
	return new Set([...names].filter((name) => !own.has(name)));
}

/**
 * The variables a `try` fills that its enclosing FUNCTION owns (a parameter or a local):
 * falling through leaves the caller holding them. A module-level cache or queue the try
 * fills is state, not an answer — a warm-up that gives up leaves it as it was.
 */
function localFills(ancestors: readonly AstNode[]): Set<string> {
	const filled = assignedNames(ancestors.at(-1));
	const fn = [...ancestors].reverse().find((ancestor) => FUNCTION_NODE.test(ancestor.type));
	if (fn === undefined) return new Set();
	const owned = new Set(parameterNames(fn));
	walkOwnBody(fn.body, (node, path) => {
		if (node.type === 'VariableDeclarator')
			for (const [name] of bindsOf(node, path)) owned.add(name);
	});
	return new Set([...filled].filter((name) => owned.has(name)));
}

function rawHandler(
	node: AstNode,
	ancestors: readonly AstNode[],
	scope: HandlerScope,
): RawHandler | null {
	const reads = scope.reads;
	if (node.type === 'CatchClause') {
		return {
			form: 'catch',
			range: node,
			body: node.body as AstNode,
			binding: new ErrorBinding(patternNames(node.param), scope.drops),
			continuations: enclosingParameters(ancestors),
			escapes: escapingNames(reads, node),
			assignedInTry: localFills(ancestors),
			discarded: false,
			line: lineOf(node),
		};
	}
	const handler = rejectionArgument(node);
	if (handler === null) return null;
	const continuations = enclosingParameters(ancestors);
	const raw = isFunctionLiteral(handler)
		? functionHandler(node, handler, continuations, scope)
		: referenceHandler(node, handler, continuations, scope);
	return raw === null ? null : { ...raw, discarded: resultDiscarded(ancestors) };
}

/** `.catch((e) => …)`: the literal is the handler. */
function functionHandler(
	call: AstNode,
	fn: AstNode,
	continuations: Set<string>,
	scope: HandlerScope,
): RawHandler {
	return {
		form: '.catch',
		range: fn,
		body: fn.body as AstNode,
		binding: new ErrorBinding(firstParameterNames(fn), scope.drops),
		continuations,
		escapes: escapingNames(scope.reads, fn),
		assignedInTry: new Set(),
		discarded: false,
		line: lineOf(call),
	};
}

/** What a module offers to resolve a handler passed by reference. */
interface HandlerScope {
	functions: ReadonlyMap<string, AstNode>;
	reads: ReadonlyMap<string, number[]>;
	/** Local functions and the parameters they swallow (`droppingFunctions`). */
	drops: Drops;
}

/**
 * `.catch(ignore)`, `.catch(console.error)`, `.then(ok, onFail)`: a handler passed BY
 * REFERENCE. A failure continuation the enclosing function was handed (`.catch(reject)`)
 * forwards — no handler; a module-local function is judged by its body; anything the
 * census cannot see into (an import, a member, a factory call) is judged as swallowing.
 */
function referenceHandler(
	call: AstNode,
	handler: AstNode,
	continuations: Set<string>,
	scope: HandlerScope,
): RawHandler | null {
	if (isContinuation(handler, continuations)) return null;
	const resolved = scope.functions.get(identifierName(handler) ?? '');
	return {
		form: '.catch(ref)',
		range: handler,
		resolved,
		body: resolved === undefined ? UNSEEN_BODY : (resolved.body as AstNode),
		binding: new ErrorBinding(firstParameterNames(resolved), scope.drops),
		continuations,
		escapes: escapingNames(scope.reads, resolved ?? handler),
		assignedInTry: new Set(),
		discarded: false,
		line: lineOf(call),
	};
}

/** The names a function's FIRST parameter binds (the rejection reason), if any. */
function firstParameterNames(fn: AstNode | undefined): Set<string> {
	const first = (fn?.params as AstNode[] | undefined)?.[0];
	return new Set(first === undefined ? [] : patternNames(first));
}

/** Every error handler of one module, judged. Pure over (path, text). */
export function handlerSites(file: string, source: string): HandlerSite[] {
	const { program, comments } = parseModule(file, source);
	const bound = doorBindings(file, program);
	const owners = commentOwners(program);
	const absent = absentNames(program);
	const functions = localFunctions(program);
	const scope: HandlerScope = {
		functions,
		reads: readIndex(program),
		drops: new Map([...droppingFunctions(functions), ...logDoorDrops(file, program)]),
	};
	const sites: HandlerSite[] = [];
	walkAst(program, [], (node, ancestors) => {
		const raw = rawHandler(node, ancestors, scope);
		if (raw === null) return;
		const swallows = handlerSwallows(raw.body, contextOf(raw));
		const owned = handlerComments(comments, raw.range, owners);
		if (raw.resolved !== undefined) owned.push(...handlerComments(comments, raw.resolved, owners));
		const tags = swallowTags(owned);
		const { disposition, problems } = dispositionOf(raw.body, tags, bound, contextOf(raw));
		problems.push(...banProblems(raw, disposition, absent));
		// The HANDLER is the site (a catch clause, or the function a `.catch` is handed), not the
		// call chain it hangs on: editing the guarded receiver keeps the identity.
		const fingerprint = fingerprintOf(source, raw.range, comments, ancestors, raw.form);
		sites.push({
			file,
			line: raw.line,
			form: raw.form,
			swallows,
			disposition,
			problems,
			fingerprint,
		});
	});
	return sites;
}

/** The catch_disposition census of one file: counted = unannotated swallows. */
export function catchDispositionCensus(file: string, source: string): FileCensus {
	const census: FileCensus = { sites: [], problems: [] };
	for (const site of handlerSites(file, source)) {
		for (const problem of site.problems)
			census.problems.push({ file, line: site.line, what: problem });
		if (site.swallows && site.disposition === null) {
			census.sites.push({
				file,
				line: site.line,
				what: `${site.form} swallows with no disposition`,
				fingerprint: site.fingerprint,
			});
		}
	}
	return census;
}

// ---------------------------------------------------------------------------
// console (Q1.5)
// ---------------------------------------------------------------------------

/** The global object's names: `globalThis.console` is the console too. */
const GLOBAL_OBJECTS: ReadonlySet<string> = new Set(['globalThis', 'global', 'self', 'window']);

/** `globalThis` (through `as any`, `!` or parentheses: `(globalThis as any).console`). */
function isGlobalObject(node: AstNode | null | undefined): boolean {
	return GLOBAL_OBJECTS.has(identifierName(stripTypeLayers(node)) ?? '');
}

const TYPE_LAYER =
	/^(TSAsExpression|TSTypeAssertion|TSNonNullExpression|TSSatisfiesExpression|ParenthesizedExpression)$/;

/** A node without the casts, `!`, `satisfies` and parentheses around it. */
function stripTypeLayers(node: AstNode | null | undefined): AstNode | null {
	let bare = node ?? null;
	while (bare !== null && TYPE_LAYER.test(bare.type)) bare = bare.expression as AstNode;
	return bare;
}

/** `globalThis.console` / `const { console } = globalThis` — the console read off the global object. */
function readsConsoleOffGlobal(node: AstNode): boolean {
	if (isMember(node))
		return isGlobalObject(node.object as AstNode) && propertyOf(node) === 'console';
	return node.type === 'VariableDeclarator' && destructuresConsole(node);
}

/** `const { console } = globalThis`. */
function destructuresConsole(declarator: AstNode): boolean {
	const id = declarator.id as AstNode;
	return (
		isGlobalObject(declarator.init as AstNode | null) &&
		id.type === 'ObjectPattern' &&
		(id.properties as AstNode[]).some((property) => nameOf(property.key) === 'console')
	);
}

/** `import … from 'node:console'` (a module that IS the console). */
function importsConsoleModule(node: AstNode): boolean {
	if (node.type !== 'ImportDeclaration' || node.importKind === 'type') return false;
	const specifier = (node.source as AstNode).value;
	return specifier === 'console' || specifier === 'node:console';
}

/**
 * Every reference to the global `console` (`console.log(...)`, `const { warn } = console`),
 * the console read off the global object (`globalThis.console`), and an import of the
 * `console` module.
 */
export function consoleCensus(file: string, source: string): FileCensus {
	const census: FileCensus = { sites: [], problems: [] };
	const { program, comments } = parseModule(file, source);
	walkAst(program, [], (node, ancestors) => {
		const what = consoleSite(node, ancestors);
		if (what === null) return;
		const fingerprint = fingerprintOf(source, tagCarrier(ancestors) ?? node, comments, ancestors);
		census.sites.push({ file, line: lineOf(node), what, fingerprint });
	});
	return census;
}

/** What console use this node is (`console.warn`, `console`, the global/module form), or null. */
function consoleSite(node: AstNode, ancestors: readonly AstNode[]): string | null {
	if (readsConsoleOffGlobal(node) || importsConsoleModule(node)) {
		return 'console (global object / module)';
	}
	const parent = ancestors[ancestors.length - 1];
	if (!readsGlobalConsole(node, parent, ancestors)) return null;
	return consoleMember(node, parent);
}

/** `console.warn` when the reference is a member's object, else `console`. */
function consoleMember(node: AstNode, parent: AstNode | undefined): string {
	if (parent === undefined || !isMember(parent) || parent.object !== node) return 'console';
	return `console.${nameOf(parent.property) || '[…]'}`;
}

/** A VALUE reference to the global `console` (not a property name, not a type position). */
function readsGlobalConsole(
	node: AstNode,
	parent: AstNode | undefined,
	ancestors: readonly AstNode[],
): boolean {
	if (identifierName(node) !== 'console' || isNameOnly(node, parent)) return false;
	return !ancestors.some((ancestor) => TYPE_POSITION.test(ancestor.type));
}

/** A file that runs as a program on its own: a shebang, or an `import.meta.main` guard. */
export function isEntrypoint(source: string, file = 'entrypoint.ts'): boolean {
	if (source.startsWith('#!')) return true;
	let guarded = false;
	walkAst(parseModule(file, source).program, [], (node) => {
		guarded ||= isImportMetaMain(node);
	});
	return guarded;
}

/** `import.meta.main` as CODE (a comment or a string naming it is not a guard). */
function isImportMetaMain(node: AstNode): boolean {
	if (node.type !== 'MemberExpression' || propertyOf(node) !== 'main') return false;
	const meta = node.object as AstNode;
	return meta.type === 'MetaProperty' && nameOf(meta.meta) === 'import';
}

/**
 * THE ONE CONSOLE REDIRECT (Q1.5). Output is redirected through `setLogSink`
 * (src/core/log/sink.ts) — it replaced four private monkey-patches (the MCP stdio server,
 * the installer's redaction, the install probe, the installer UI's ring) that each
 * rewrote the process-global console in its own way and composed only by accident of call
 * order. This census finds a REDIRECT: an assignment to a console method
 * (`console.log = …`, `console[m] = …`, `globalThis.console.warn = …`) or to the console
 * itself (`globalThis.console = …`), or a reflective rewrite (`Object.assign` /
 * `defineProperty` / `setPrototypeOf`, `Reflect.set` / `defineProperty` / `deleteProperty`
 * / `setPrototypeOf` on the console). Only CONSOLE_SINK may hold one (console_ratchet).
 */
export function consoleRedirects(file: string, source: string): { file: string; line: number }[] {
	const found: { file: string; line: number }[] = [];
	walkAst(parseModule(file, source).program, [], (node, ancestors) => {
		if (isConsoleRedirect(node, ancestors)) found.push({ file, line: lineOf(node) });
	});
	return found;
}

/** The global console as an expression: `console`, or `globalThis.console` (casts stripped). */
function isConsoleObject(node: AstNode | null | undefined, ancestors: readonly AstNode[]): boolean {
	const bare = stripTypeLayers(node);
	if (bare === null) return false;
	if (isMember(bare))
		return isGlobalObject(bare.object as AstNode) && propertyOf(bare) === 'console';
	return identifierName(bare) === 'console' && readsGlobalConsole(bare, undefined, ancestors);
}

/** The reflective calls that rewrite an object's members or prototype, by receiver. */
const BULK_REWRITES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	['Object', new Set(['assign', 'defineProperty', 'defineProperties', 'setPrototypeOf'])],
	['Reflect', new Set(['set', 'defineProperty', 'deleteProperty', 'setPrototypeOf'])],
]);

function isConsoleRedirect(node: AstNode, ancestors: readonly AstNode[]): boolean {
	if (node.type === 'AssignmentExpression') return assignsConsole(node, ancestors);
	return node.type === 'CallExpression' && bulkRewritesConsole(node, ancestors);
}

/** `console.x = …`, or the console itself replaced (`globalThis.console = …`); casts stripped. */
function assignsConsole(node: AstNode, ancestors: readonly AstNode[]): boolean {
	const target = stripTypeLayers(node.left as AstNode);
	if (target === null) return false;
	if (isConsoleObject(target, ancestors)) return true;
	return isMember(target) && isConsoleObject(target.object as AstNode, ancestors);
}

/** `Object.assign(console, …)`, `Reflect.set(console, …)`, `Object.setPrototypeOf(console, …)` and kin. */
function bulkRewritesConsole(node: AstNode, ancestors: readonly AstNode[]): boolean {
	const callee = node.callee as AstNode;
	if (!isMember(callee)) return false;
	const methods = BULK_REWRITES.get(identifierName(callee.object as AstNode) ?? '');
	const bulk = methods?.has(propertyOf(callee) ?? '') ?? false;
	return bulk && isConsoleObject((node.arguments as AstNode[])[0], ancestors);
}

// ---------------------------------------------------------------------------
// dynamic_import_tag (Q3.2, CONVENTIONS §2)
// ---------------------------------------------------------------------------

/** CONVENTIONS §2: the four rationales, by tag. */
export const LAZY_RATIONALES = ['cycle', 'boundary', 'cold', 'warmup'] as const;
export type LazyRationale = (typeof LAZY_RATIONALES)[number];

const LAZY_TAG = /^lazy:([a-z]*)\b\s*(.*)$/;

/** One `import()` site and the tag that covers it. */
export interface DynamicImportSite {
	file: string;
	line: number;
	fingerprint: string;
	rationale: LazyRationale | null;
	problems: string[];
	/** The literal specifier it loads, or null (a computed one). */
	specifier: string | null;
}

/** The node a tag must sit on: the nearest statement, or object/class member, holding the import. */
function tagCarrier(ancestors: readonly AstNode[]): AstNode | undefined {
	for (let at = ancestors.length - 1; at >= 0; at--) {
		const ancestor = ancestors[at] as AstNode;
		if (
			/Statement$|Declaration$|^(ObjectProperty|ObjectMethod|ClassProperty|ClassMethod|ClassPrivateProperty|ClassPrivateMethod|ClassAccessorProperty)$/.test(
				ancestor.type,
			)
		) {
			if (ancestor.type !== 'BlockStatement') return ancestor;
		}
	}
	return undefined;
}

/** A carrier that holds a BODY (a block, a function, a class) — its own last line is far from the import. */
const COMPOUND_CARRIER =
	/^(If|For|ForIn|ForOf|While|DoWhile|Try|Switch|Labeled|With)Statement$|^(FunctionDeclaration|ClassDeclaration|ObjectMethod|ClassMethod|ClassPrivateMethod|ExportNamedDeclaration|ExportDefaultDeclaration)$/;

/** The last line a tag on the site's lines may sit on: the carrier's own, unless it holds a body. */
function tagLastLine(carrier: AstNode, site: AstNode): number {
	return COMPOUND_CARRIER.test(carrier.type)
		? endLineOf(site)
		: Math.max(endLineOf(carrier), endLineOf(site));
}

/** Comments indexed by their last line: all of them, and those alone on their line. */
interface CommentIndex {
	all: ReadonlyMap<number, AstNode[]>;
	/** No code before the comment on its first line: a tag that may sit ABOVE a statement. */
	ownLine: ReadonlyMap<number, AstNode[]>;
}

function pushAt(map: Map<number, AstNode[]>, line: number, comment: AstNode): void {
	map.set(line, [...(map.get(line) ?? []), comment]);
}

function commentIndex(comments: readonly AstNode[], source: string): CommentIndex {
	const all = new Map<number, AstNode[]>();
	const ownLine = new Map<number, AstNode[]>();
	for (const comment of comments) {
		const line = endLineOf(comment);
		pushAt(all, line, comment);
		const lineStart = source.lastIndexOf('\n', startOf(comment) - 1) + 1;
		if (source.slice(lineStart, startOf(comment)).trim() === '') pushAt(ownLine, line, comment);
	}
	return { all, ownLine };
}

/**
 * The comments a site may be tagged by: the run of own-line comments directly above its
 * carrier, and any on its lines. A comment trailing the PREVIOUS statement belongs to it.
 */
function tagComments(index: CommentIndex, carrierLine: number, lastLine: number): AstNode[] {
	const found: AstNode[] = [];
	for (let line = carrierLine; line <= lastLine; line++) found.push(...(index.all.get(line) ?? []));
	let above = carrierLine - 1;
	while (index.ownLine.has(above)) {
		const run = index.ownLine.get(above) as AstNode[];
		found.push(...run);
		above = Math.min(...run.map((comment) => lineOf(comment))) - 1;
	}
	return found;
}

interface LazyTag {
	rationale: LazyRationale | null;
	problems: string[];
}

/** One `lazy:` line's rationale, or its problem. */
function lazyLine(match: RegExpExecArray): { kind?: LazyRationale; problem?: string } {
	const kind = match[1] ?? '';
	if (!(LAZY_RATIONALES as readonly string[]).includes(kind)) {
		return { problem: `lazy:${kind} is not a rationale (${LAZY_RATIONALES.join(' | ')})` };
	}
	const thin = thinReasonProblem((match[2] ?? '').trim(), TAG_REASON_MIN_WORDS);
	return thin === null ? { kind: kind as LazyRationale } : { problem: `lazy:${kind}: ${thin}` };
}

function lazyTagOf(comments: readonly AstNode[]): LazyTag {
	const judged = comments
		.flatMap(commentLines)
		.map((line) => LAZY_TAG.exec(line.trim()))
		.filter((match): match is RegExpExecArray => match !== null)
		.map(lazyLine);
	const problems = judged.flatMap((line) => (line.problem === undefined ? [] : [line.problem]));
	const rationale = judged.find((line) => line.kind !== undefined)?.kind ?? null;
	return { rationale: problems.length === 0 ? rationale : null, problems };
}

/** A nested node that OWNS the comments in its range: a statement, a member or a function. */
const NESTED_OWNER =
	/Statement$|Declaration$|^(ObjectProperty|ObjectMethod|ClassProperty|ClassMethod|ClassPrivateProperty|ClassPrivateMethod|ClassAccessorProperty|ArrowFunctionExpression|FunctionExpression)$/;

/** Does `outer` hold `inner`'s whole range? */
function holds(outer: AstNode, inner: AstNode): boolean {
	return startOf(outer) <= startOf(inner) && endOf(inner) <= endOf(outer);
}

/**
 * The source ranges inside the carrier owned by a nested statement or function that does
 * NOT hold the site — with the comments leading it. A tag there is that owner's, not this
 * site's: `load().then(() => { // lazy:cold …\n return import('./b.ts'); })` tags only b.
 */
function foreignRanges(carrier: AstNode, site: AstNode): [number, number][] {
	const ranges: [number, number][] = [];
	walkAst(carrier, [], (node) => {
		if (node === carrier || node.type === 'BlockStatement' || !NESTED_OWNER.test(node.type)) return;
		if (holds(node, site)) return;
		const leading = (node.leadingComments as AstNode[] | undefined) ?? [];
		ranges.push([Math.min(startOf(node), ...leading.map(startOf)), endOf(node)]);
	});
	return ranges;
}

/** The tag comments of one site: its carrier's, minus those a nested owner holds. */
function siteTagComments(index: CommentIndex, carrier: AstNode, site: AstNode): AstNode[] {
	const foreign = foreignRanges(carrier, site);
	return tagComments(index, lineOf(carrier), tagLastLine(carrier, site)).filter(
		(comment) => !foreign.some(([from, to]) => from <= startOf(comment) && startOf(comment) < to),
	);
}

function isImportCall(node: AstNode): boolean {
	if (node.type === 'ImportExpression') return true;
	return node.type === 'CallExpression' && (node.callee as AstNode).type === 'Import';
}

/** Every `import()` of one module, with its tag. Pure over (path, text). */
export function dynamicImportSites(file: string, source: string): DynamicImportSite[] {
	const { program, comments } = parseModule(file, source);
	const index = commentIndex(comments, source);
	const sites: DynamicImportSite[] = [];
	walkAst(program, [], (node, ancestors) => {
		if (!isImportCall(node)) return;
		const carrier = tagCarrier(ancestors) ?? node;
		const tag = lazyTagOf(siteTagComments(index, carrier, node));
		sites.push({
			file,
			line: lineOf(node),
			rationale: tag.rationale,
			problems: tag.problems,
			fingerprint: fingerprintOf(source, carrier, comments, ancestors),
			specifier: loadedSpecifier(node) ?? null,
		});
	});
	return sites;
}

/** The dynamic_import_tag census of one file: counted = untagged `import()` sites. */
export function dynamicImportTagCensus(file: string, source: string): FileCensus {
	const census: FileCensus = { sites: [], problems: [] };
	for (const site of dynamicImportSites(file, source)) {
		for (const problem of site.problems)
			census.problems.push({ file, line: site.line, what: problem });
		if (site.rationale === null)
			census.sites.push({
				file,
				line: site.line,
				what: 'import() without a lazy:<rationale> tag',
				fingerprint: site.fingerprint,
			});
	}
	return census;
}

// ---------------------------------------------------------------------------
// json_parse_cast (Q5.7)
// ---------------------------------------------------------------------------

/** A type that asserts nothing: `unknown` (the honest result of a parse). */
function assertsNothing(annotation: AstNode | null | undefined): boolean {
	return annotation?.type === 'TSUnknownKeyword';
}

/**
 * Every `JSON.parse(...)` whose `any` is not made honest where it lands (`parseOutcome`):
 * asserted to a type, bound or used untyped, or `JSON.parse` handed on as a function.
 * `as unknown` / `: unknown`, a call argument and a discarded statement are honest.
 */
export function jsonParseCastCensus(file: string, source: string): FileCensus {
	const census: FileCensus = { sites: [], problems: [] };
	const { program, comments } = parseModule(file, source);
	walkAst(program, [], (node, ancestors) => {
		const what = jsonParseSite(node, ancestors);
		if (what === null) return;
		const fingerprint = fingerprintOf(source, node, comments, ancestors);
		census.sites.push({ file, line: lineOf(node), what, fingerprint });
	});
	return census;
}

/** The `JSON` object (`JSON`, `globalThis.JSON`, through casts). */
function isJsonObject(node: AstNode | null | undefined): boolean {
	const bare = stripTypeLayers(node);
	if (identifierName(bare) === 'JSON') return true;
	return (
		isMember(bare) &&
		propertyOf(bare as AstNode) === 'JSON' &&
		isGlobalObject(bare?.object as AstNode)
	);
}

/** `JSON.parse` itself (`JSON.parse`, `JSON['parse']`, `JSON?.parse`, `globalThis.JSON.parse`). */
function isJsonParseMember(node: AstNode | null | undefined): boolean {
	return (
		isMember(node) &&
		isJsonObject(node?.object as AstNode) &&
		propertyOf(node as AstNode) === 'parse'
	);
}

const CALL_NODE = /^(CallExpression|OptionalCallExpression)$/;

/** `const { parse } = JSON` (renamed or not): `JSON.parse` taken off as a function. */
function destructuresParse(node: AstNode): boolean {
	const pattern = node.id as AstNode | undefined;
	if (node.type !== 'VariableDeclarator' || pattern?.type !== 'ObjectPattern') return false;
	if (!isJsonObject(node.init as AstNode)) return false;
	return (pattern.properties as AstNode[]).some((property) => keyOf(property) === 'parse');
}

const HANDED_ON = 'JSON.parse handed on as a function (its result is any)';

/** What this node is as a JSON.parse site (a call, or the function handed on), or null. */
function jsonParseSite(node: AstNode, ancestors: readonly AstNode[]): string | null {
	if (CALL_NODE.test(node.type) && isJsonParseMember(node.callee as AstNode)) {
		return parseOutcome(node, ancestors);
	}
	return destructuresParse(node) || handsOnParse(node, ancestors) ? HANDED_ON : null;
}

/** `JSON.parse` read as a value, not called (`.map(JSON.parse)`, `const p = JSON.parse`). */
function handsOnParse(node: AstNode, ancestors: readonly AstNode[]): boolean {
	if (!isJsonParseMember(node)) return false;
	const parent = ancestors[ancestors.length - 1];
	return parent === undefined || !CALL_NODE.test(parent.type) || parent.callee !== node;
}

/** Layers that leave a value's type as it was: parentheses, `!`, `satisfies`. */
const TYPE_PRESERVING = /^(ParenthesizedExpression|TSNonNullExpression|TSSatisfiesExpression)$/;

/** Calls that hand back the `any` they are given: a pass-through, not a decoder. */
const ANY_PASS_THROUGH = new Set(['Object.freeze', 'structuredClone', 'Promise.resolve']);

/** `Object.freeze(JSON.parse(x))`: the parse is the call's FIRST argument and comes back as is. */
function passesThrough(parent: AstNode, child: AstNode): boolean {
	if (!CALL_NODE.test(parent.type) || (parent.arguments as AstNode[])[0] !== child) return false;
	const callee = unwrap(parent.callee as AstNode);
	const name = identifierName(callee);
	const key =
		name ??
		(isMember(callee)
			? `${identifierName(callee?.object as AstNode)}.${propertyOf(callee as AstNode)}`
			: '');
	return ANY_PASS_THROUGH.has(key);
}

function isCast(node: AstNode): boolean {
	return node.type === 'TSAsExpression' || node.type === 'TSTypeAssertion';
}

/** Where climbing a parse's type layers stopped. */
interface TypeClimb {
	/** The first node above the layers (null: the parse is the whole program's expression). */
	parent: AstNode | null;
	/** The node directly under `parent`: the parse, or its outermost layer. */
	child: AstNode;
	/** An `as unknown` / `<unknown>` was crossed. */
	honest: boolean;
	/** A cast to a type other than `unknown` was met. */
	asserted: boolean;
}

/** A cast that asserts a type (anything but `unknown`). */
function assertsType(node: AstNode): boolean {
	return isCast(node) && !assertsNothing(node.typeAnnotation as AstNode);
}

/** Climb from a parse through parentheses, `!`, `satisfies` and casts. */
function climbTypeLayers(call: AstNode, ancestors: readonly AstNode[]): TypeClimb {
	let child = call;
	let honest = false;
	for (let at = ancestors.length - 1; at >= 0; at--) {
		const parent = ancestors[at] as AstNode;
		const layer =
			isCast(parent) || TYPE_PRESERVING.test(parent.type) || passesThrough(parent, child);
		if (!layer || assertsType(parent)) return { parent, child, honest, asserted: layer };
		honest ||= isCast(parent);
		child = parent;
	}
	return { parent: null, child, honest, asserted: false };
}

const UNTYPED_USE = 'JSON.parse(...) result used untyped (any)';

/**
 * Where a parse's `any` goes. Climbing through parentheses, `!` and `satisfies`: a cast to
 * anything but `unknown` ASSERTS a type; a cast to `unknown` makes it honest (an outer
 * `as T` over it still asserts); otherwise the place it lands decides (`landing`).
 */
function parseOutcome(call: AstNode, ancestors: readonly AstNode[]): string | null {
	const climb = climbTypeLayers(call, ancestors);
	if (climb.asserted) return 'JSON.parse(...) asserted to a type';
	if (climb.honest) return null;
	return climb.parent === null ? UNTYPED_USE : landing(climb.parent, climb.child);
}

/** The places an un-cast parse result may land without leaking `any`. */
function landsHonestly(parent: AstNode, child: AstNode): boolean {
	if (parent.type === 'ExpressionStatement') return true; // discarded: a validity check
	const call = /^(CallExpression|OptionalCallExpression|NewExpression)$/.test(parent.type);
	return call && (parent.arguments as AstNode[]).includes(child); // handed to a decoder
}

/** An un-cast parse result, judged by where it lands. */
function landing(parent: AstNode, child: AstNode): string | null {
	if (landsHonestly(parent, child)) return null;
	const typed = bindingAnnotation(parent, child);
	if (typed === undefined) return UNTYPED_USE;
	if (assertsNothing(typed)) return null;
	return typed === null
		? 'JSON.parse(...) bound untyped (implicit any)'
		: 'JSON.parse(...) bound to an annotated type';
}

/** The binding a parse initialises (a declarator's pattern, a class field), or undefined. */
function initialisedHolder(parent: AstNode, child: AstNode): AstNode | undefined {
	if (parent.type === 'VariableDeclarator' && parent.init === child) return parent.id as AstNode;
	const field = /^Class(Private)?Property$/.test(parent.type) && parent.value === child;
	return field ? parent : undefined;
}

/**
 * When the parse initialises a binding (`const v = …`, a class field): its annotation's
 * type node, or null when unannotated. undefined when it is not a binding's initialiser.
 */
function bindingAnnotation(parent: AstNode, child: AstNode): AstNode | null | undefined {
	const holder = initialisedHolder(parent, child);
	if (holder === undefined) return undefined;
	const annotation = holder.typeAnnotation as AstNode | null | undefined;
	return (annotation?.typeAnnotation as AstNode | undefined) ?? null;
}

// ---------------------------------------------------------------------------
// double_cast (Q3.4)
// ---------------------------------------------------------------------------

/**
 * What an erasing type erases INTO: `unknown` (must be narrowed), `any` / `never` (assign
 * anywhere), or `object` — a top object type (`{}`, `object`, `Object`) every object type is
 * comparable with, so a cast through it re-types as freely as one through `unknown`.
 */
type Erasure = 'unknown' | 'any' | 'never' | 'object';

const ERASING_KEYWORD: Readonly<Record<string, Erasure>> = {
	TSUnknownKeyword: 'unknown',
	TSAnyKeyword: 'any',
	TSNeverKeyword: 'never',
	TSObjectKeyword: 'object',
};

/** Layers that keep a value's type: parentheses, `!`, `satisfies`. */
const TYPE_KEEPING = /^(ParenthesizedExpression|TSNonNullExpression|TSSatisfiesExpression)$/;

/** The nodes that hold `type X = …` declarations: a module, a block, a namespace body. */
const ALIAS_SCOPE = /^(Program|BlockStatement|TSModuleBlock|StaticBlock)$/;

/** A type alias as declared: its type, and where it sits (its own scope chain). */
interface DeclaredAlias {
	type: AstNode;
	ancestors: readonly AstNode[];
	/** Its type parameters (`type Box<T> = T` → ['T']). */
	params: readonly string[];
	/** Each parameter's default (`type Box<T = unknown>` → [unknown]), null where none. */
	defaults: readonly (AstNode | null)[];
}

/** A declaration as an alias: its type, its scope chain, its parameters and their defaults. */
function declaredAlias(node: AstNode, type: AstNode, ancestors: readonly AstNode[]): DeclaredAlias {
	const declaration = node.typeParameters as AstNode | null | undefined;
	const params = (declaration?.params as AstNode[] | undefined) ?? [];
	return {
		type,
		ancestors: [...ancestors, node],
		params: typeParameterNames(node),
		defaults: params.map((param) => (param.default as AstNode | null | undefined) ?? null),
	};
}

/**
 * Empty interfaces that MERGE with a declaration of their name, in the same scope, that ADDS
 * members (`interface Foo { a: number } interface Foo {}`, `interface C {} class C { a = 1 }`):
 * the merged type is not `{}`, so they are neither a top object type nor an erasure door. A
 * merge of empties (`interface R {} interface R {}`, an empty class) or with a namespace (it
 * adds values, never type members) is still `{}` and still counted.
 */
const MERGED_INTERFACES = new WeakSet<AstNode>();

/** The declarations an interface can merge with by name. */
const MERGING_DECLARATION = /^(TSInterfaceDeclaration|ClassDeclaration|TSModuleDeclaration)$/;

/** Does this declaration add members to the merged INSTANCE type of its name? */
function addsTypeMembers(node: AstNode): boolean {
	const members = ((node.body as AstNode | undefined)?.body as AstNode[] | undefined) ?? [];
	if (node.type === 'TSInterfaceDeclaration') {
		return members.length > 0 || ((node.extends as AstNode[] | null | undefined) ?? []).length > 0;
	}
	if (node.type !== 'ClassDeclaration') return false;
	return node.superClass != null || members.some(addsInstanceMember);
}

/**
 * A class member that is part of the INSTANCE type: a non-static field, method or accessor;
 * a constructor only through its parameter properties (`constructor(public a: number)`).
 */
function addsInstanceMember(member: AstNode): boolean {
	if (member.static === true || member.type === 'StaticBlock') return false;
	if (member.kind !== 'constructor') return true;
	const value = member.value as AstNode | undefined;
	const params = ((value?.params ?? member.params) as AstNode[] | undefined) ?? [];
	return params.some((param) => param.type === 'TSParameterProperty');
}

/** An empty interface (no members, no `extends`) IS `{}`: the declaration stands for that type. */
const EMPTY_OBJECT_TYPE: AstNode = { type: 'TSTypeLiteral', members: [] } as unknown as AstNode;

/** The type a declaration names: a `type X = …` alias's, or `{}` for an empty interface. */
function declaredType(node: AstNode): AstNode | null {
	if (node.type === 'TSTypeAliasDeclaration') return node.typeAnnotation as AstNode;
	if (node.type !== 'TSInterfaceDeclaration' || MERGED_INTERFACES.has(node)) return null;
	const members = ((node.body as AstNode | undefined)?.body as AstNode[] | undefined) ?? [];
	const heritage = (node.extends as AstNode[] | null | undefined) ?? [];
	return members.length === 0 && heritage.length === 0 ? EMPTY_OBJECT_TYPE : null;
}

/** scope node → the aliases declared directly in it, by name. */
type AliasScopes = Map<AstNode, Map<string, DeclaredAlias>>;

/** Every `type X = …` of the file, filed under the scope that declares it. */
function aliasScopes(program: AstNode): AliasScopes {
	markMergedInterfaces(program);
	const scopes: AliasScopes = new Map();
	walkAst(program, [], (node, ancestors) => {
		const name = identifierName(node.id as AstNode);
		const type = declaredType(node);
		if (type === null || name === null) return;
		const scope = declaringScope(ancestors);
		if (scope === undefined) return;
		const declared = scopes.get(scope) ?? new Map<string, DeclaredAlias>();
		declared.set(name, declaredAlias(node, type, ancestors));
		scopes.set(scope, declared);
	});
	return scopes;
}

/** The nearest scope node that holds a declaration made at this point. */
function declaringScope(ancestors: readonly AstNode[]): AstNode | undefined {
	return [...ancestors].reverse().find((ancestor) => ALIAS_SCOPE.test(ancestor.type));
}

/** File every interface that shares its name with another merging declaration of its scope. */
function markMergedInterfaces(program: AstNode): void {
	const declarations = new Map<AstNode, Map<string, AstNode[]>>();
	walkAst(program, [], (node, ancestors) => {
		const name = identifierName(node.id as AstNode);
		const scope = declaringScope(ancestors);
		if (!MERGING_DECLARATION.test(node.type) || name === null || scope === undefined) return;
		const named = declarations.get(scope) ?? new Map<string, AstNode[]>();
		named.set(name, [...(named.get(name) ?? []), node]);
		declarations.set(scope, named);
	});
	for (const named of declarations.values()) {
		for (const nodes of named.values()) {
			if (!nodes.some(addsTypeMembers)) continue;
			for (const node of nodes) {
				if (node.type === 'TSInterfaceDeclaration') MERGED_INTERFACES.add(node);
			}
		}
	}
}

/** The type parameter names a node declares (`function f<T>`, `class C<T>`, `type B<T>`). */
function typeParameterNames(node: AstNode): string[] {
	const declaration = node.typeParameters as AstNode | null | undefined;
	if (declaration?.type !== 'TSTypeParameterDeclaration') return [];
	return (declaration.params as AstNode[]).map((param) =>
		typeof param.name === 'string' ? param.name : (identifierName(param.name as AstNode) ?? ''),
	);
}

/** The alias a type name means at this point: the nearest scope's, unless a type parameter shadows it. */
function resolveAlias(
	name: string,
	ancestors: readonly AstNode[],
	scopes: AliasScopes,
): DeclaredAlias | null {
	for (let at = ancestors.length - 1; at >= 0; at--) {
		const node = ancestors[at] as AstNode;
		if (typeParameterNames(node).includes(name)) return null;
		const found = scopes.get(node)?.get(name);
		if (found !== undefined) return found;
	}
	return null;
}

/** Where a type is read, for alias resolution: the scopes around it. */
interface TypeSite {
	ancestors: readonly AstNode[];
	scopes: AliasScopes;
	/**
	 * Inside a generic alias's body, what each of its parameters was passed, as an erasure
	 * (`Nullable<unknown>` reads `T | null` with T = unknown).
	 */
	bindings?: ReadonlyMap<string, Erasure | null>;
}

/** The erasure of a union: `any` absorbs, then `unknown`, then a top object type; `never` is absorbed. */
function unionErasure(members: readonly (Erasure | null)[]): Erasure | null {
	for (const kind of ['any', 'unknown', 'object'] as const) {
		if (members.includes(kind)) return kind;
	}
	return null;
}

/**
 * The erasure of an intersection: `never` or `any` anywhere in it decides; one made ONLY of
 * erasing types reduces to `unknown` (all `unknown`) or a top object type (`unknown & {}`).
 */
function intersectionErasure(members: readonly (Erasure | null)[]): Erasure | null {
	if (members.includes('never')) return 'never';
	if (members.includes('any')) return 'any';
	if (members.length === 0 || members.includes(null)) return null;
	return members.every((member) => member === 'unknown') ? 'unknown' : 'object';
}

/** A type reference: `Object`, or the alias it resolves to here. */
function referenceErasure(type: AstNode, site: TypeSite, depth: number): Erasure | null {
	const name = identifierName(type.typeName as AstNode);
	if (name === null) return null;
	const args = typeArgumentsOf(type);
	const alias = resolveAlias(name, site.ancestors, site.scopes);
	if (alias === null) {
		if (site.bindings?.has(name)) return site.bindings.get(name) ?? null;
		return builtinErasure(name, args, site, depth);
	}
	// A generic alias is read with its arguments SUBSTITUTED: `type Nullable<T> = T | null`
	// passed unknown is unknown; a missing argument takes the parameter's default.
	// A default is read left to right, seeing the parameters before it (`<T, U = T>`).
	const bindings = new Map<string, Erasure | null>();
	alias.params.forEach((param, at) => {
		const argument = args[at];
		const fallback = alias.defaults[at] ?? null;
		const erasure =
			argument !== undefined
				? erasureOf(argument, site, depth + 1)
				: fallback === null
					? null
					: erasureOf(fallback, { ...aliasSite(alias, site), bindings }, depth + 1);
		bindings.set(param, erasure);
	});
	return settled(alias, `erasure:${[...bindings.values()].join(',')}`, null, () =>
		erasureOf(alias.type, { ...aliasSite(alias, site), bindings }),
	);
}

/** Where an alias's own type is read: its declaration's scopes. */
function aliasSite(alias: DeclaredAlias, site: TypeSite): TypeSite {
	return { ancestors: alias.ancestors, scopes: site.scopes };
}

/**
 * An alias's verdicts, computed ONCE per (declaration, arguments): its type is read in its own
 * scope, so the answer does not depend on where it is referenced. Without the memo a recursive
 * or much-shared alias (`type Json = string | Json[] | { [k: string]: Json }`) is re-walked at
 * every reference — exponential.
 *
 * A CYCLE (`type A = B | unknown; type B = A | string`) is solved to a fixpoint, so the verdict
 * does not depend on which alias is reached first: a reference back to an alias still being
 * computed reads its provisional value (starting at "not erasing"), the alias is recomputed
 * until that value is stable, and every verdict computed in between from a provisional value
 * is left unmemoized (recomputed when next asked).
 */
interface Evaluation {
	alias: DeclaredAlias;
	key: string;
	value: unknown;
	/** Something read this alias's provisional value during the current round. */
	cyclic: boolean;
	/** This verdict read ANOTHER alias's provisional value: not final, not memoized. */
	provisional: boolean;
}

const ALIAS_VERDICTS = new WeakMap<DeclaredAlias, Map<string, unknown>>();
const EVALUATING: Evaluation[] = [];
const FIXPOINT_ROUNDS = 8;

function settled<V>(alias: DeclaredAlias, key: string, bottom: V, compute: () => V): V {
	const memo = ALIAS_VERDICTS.get(alias) ?? new Map<string, unknown>();
	ALIAS_VERDICTS.set(alias, memo);
	if (memo.has(key)) return memo.get(key) as V;
	const open = EVALUATING.findIndex((frame) => frame.alias === alias && frame.key === key);
	if (open >= 0) {
		const frame = EVALUATING[open] as Evaluation;
		frame.cyclic = true;
		for (const above of EVALUATING.slice(open + 1)) above.provisional = true;
		return frame.value as V;
	}
	const frame: Evaluation = { alias, key, value: bottom, cyclic: false, provisional: false };
	for (let round = 0; round < FIXPOINT_ROUNDS; round++) {
		frame.cyclic = false;
		EVALUATING.push(frame);
		let next: V;
		try {
			next = compute();
		} finally {
			EVALUATING.pop();
		}
		const stable = !frame.cyclic || next === frame.value;
		frame.value = next;
		if (stable) break;
	}
	if (!frame.provisional) memo.set(key, frame.value);
	return frame.value as V;
}

/** A reference's type arguments (`Box<unknown>` → [unknown]); Babel 8 `typeArguments`, 7 `typeParameters`. */
function typeArgumentsOf(reference: AstNode): AstNode[] {
	const holder = (reference.typeArguments ?? reference.typeParameters) as
		| AstNode
		| null
		| undefined;
	return (holder?.params as AstNode[] | undefined) ?? [];
}

/** For an IDENTITY generic (`type Box<T> = T`), the index of the parameter it hands back; else -1. */
function identityParameter(alias: DeclaredAlias): number {
	const body = alias.type;
	if (body.type !== 'TSTypeReference' || typeArgumentsOf(body).length > 0) return -1;
	return alias.params.indexOf(identifierName(body.typeName as AstNode) ?? '');
}

/** The built-in wrappers that hand back (a reshaping of) their argument's erasure. */
const ERASURE_PRESERVING = new Set(['Partial', 'Required', 'Readonly', 'NonNullable', 'Awaited']);

/** A global type name: `Object`, `Partial<unknown>` and its kin, `Array<unknown>`. */
function builtinErasure(
	name: string,
	args: readonly AstNode[],
	site: TypeSite,
	depth: number,
): Erasure | null {
	if (name === 'Object') return 'object';
	if (args.length !== 1) return null;
	const inner = erasureOf(args[0], site, depth + 1);
	if (ERASURE_PRESERVING.has(name)) return inner;
	return name === 'Array' || name === 'ReadonlyArray' ? arrayErasure(inner) : null;
}

/**
 * An array of an erasing element is itself an erasing step (`x as unknown[] as T[]`): of `any`
 * it is `any`, of anything else erasing it is `unknown` (honest alone, a site when cast through).
 */
function arrayErasure(element: Erasure | null): Erasure | null {
	if (element === null) return null;
	return element === 'any' ? 'any' : 'unknown';
}

/**
 * The erasure a type node names, or null for a real type: an erasing keyword, an empty type
 * literal `{}`, `Object`, a union or intersection that reduces to one, or an alias of one —
 * resolved by SCOPE (the nearest declaring block outward; a type parameter of the same name
 * shadows it), chains followed.
 */
function erasureOf(type: AstNode | null | undefined, site: TypeSite, depth = 0): Erasure | null {
	if (type == null || depth > 32) return null;
	const keyword = ERASING_KEYWORD[type.type];
	if (keyword !== undefined) return keyword;
	const parts = (type.types as AstNode[] | undefined) ?? [];
	switch (type.type) {
		case 'TSParenthesizedType':
			return erasureOf(type.typeAnnotation as AstNode, site, depth);
		case 'TSTypeLiteral':
			return (type.members as AstNode[]).length === 0 ? 'object' : null;
		case 'TSUnionType':
			return unionErasure(parts.map((part) => erasureOf(part, site, depth)));
		case 'TSIntersectionType':
			return intersectionErasure(parts.map((part) => erasureOf(part, site, depth)));
		case 'TSTypeReference':
			return referenceErasure(type, site, depth);
		case 'TSArrayType':
			return arrayErasure(erasureOf(type.elementType as AstNode, site, depth + 1));
		case 'TSTypeOperator':
			return erasureOf(type.typeAnnotation as AstNode, site, depth);
		default:
			return null;
	}
}

/** Does `any` appear anywhere inside this type (`any[]`, `Record<string, any>`, a local alias of one)? */
function containsAny(type: AstNode, site: TypeSite): boolean {
	let found = false;
	walkAst(type, [], (node) => {
		found ||= node.type === 'TSAnyKeyword' || referencesAnyAlias(node, site);
	});
	return found;
}

/** A reference to a local alias whose own type holds `any` (`type Loose = Record<string, any>`). */
function referencesAnyAlias(node: AstNode, site: TypeSite): boolean {
	if (node.type !== 'TSTypeReference') return false;
	const name = identifierName(node.typeName as AstNode) ?? '';
	const alias = resolveAlias(name, site.ancestors, site.scopes);
	return alias !== null && aliasHoldsAny(alias, site.scopes);
}

function aliasHoldsAny(alias: DeclaredAlias, scopes: AliasScopes): boolean {
	return settled(alias, 'holds any', false, () =>
		containsAny(alias.type, { ancestors: alias.ancestors, scopes }),
	);
}

/** The operand of a cast below the parentheses, `!` and `satisfies` that keep its type. */
function castOperand(cast: AstNode): AstNode | null {
	let operand = (cast.expression as AstNode | undefined) ?? null;
	while (operand !== null && TYPE_KEEPING.test(operand.type)) {
		operand = operand.expression as AstNode;
	}
	return operand;
}

/** What one cast step does: the erasure it names, `holding any` (`any[]`), or null (a real type). */
type CastStep = Erasure | 'holding any' | null;

/** The steps that re-type anywhere on their own: a single cast to them is a site. */
const RETYPES_ANYWHERE: ReadonlySet<CastStep> = new Set<CastStep>(['any', 'never', 'holding any']);

/** What this cast step erases (or null), its type read in its own scope. */
function stepOf(cast: AstNode, ancestors: readonly AstNode[], scopes: AliasScopes): CastStep {
	const annotation = cast.typeAnnotation as AstNode;
	const site: TypeSite = { ancestors: [...ancestors, cast], scopes };
	return erasureOf(annotation, site) ?? (containsAny(annotation, site) ? 'holding any' : null);
}

/** How a step reads in a site message. */
function stepLabel(step: Exclude<CastStep, null>): string {
	return step === 'holding any' ? 'a type holding any' : step;
}

/** The cast this one is the FIRST step of (`(x as any) as T`), below type-keeping layers. */
function outerCastOf(
	ancestors: readonly AstNode[],
): { cast: AstNode; ancestors: readonly AstNode[] } | null {
	for (let at = ancestors.length - 1; at >= 0; at--) {
		const parent = ancestors[at] as AstNode;
		if (TYPE_KEEPING.test(parent.type)) continue;
		return isCast(parent) ? { cast: parent, ancestors: ancestors.slice(0, at) } : null;
	}
	return null;
}

/**
 * Is an erasing step already counted by the cast around it? The outer cast is a site of its
 * own unless it only erases to `unknown` / a top object type (honest alone) — then the inner
 * step must count, or wrapping it would hide it.
 */
function countedByOuter(ancestors: readonly AstNode[], scopes: AliasScopes): boolean {
	const outer = outerCastOf(ancestors);
	if (outer === null) return false;
	const step = stepOf(outer.cast, outer.ancestors, scopes);
	return step !== 'unknown' && step !== 'object';
}

/**
 * An ERASURE DOOR: a declared type that exists to be cast through — an alias of an erasing
 * type or of one holding `any` (`type Raw = unknown`, `type Loose = Record<string, any>`), an
 * identity generic (`type Box<T> = T`), an empty interface. The census reads one file; a door
 * declared in one module and cast through in another would be invisible at the cast, so the
 * declaration itself is the site.
 */
function erasureDoor(
	node: AstNode,
	ancestors: readonly AstNode[],
	scopes: AliasScopes,
): string | null {
	const type = declaredType(node);
	if (type === null) return null;
	const door = declaredAlias(node, type, ancestors);
	const site: TypeSite = { ancestors: door.ancestors, scopes };
	if (identityParameter(door) >= 0) return 'erasure door: an identity generic';
	const erasure = erasureOf(type, site);
	if (erasure !== null) return `erasure door: a type that is ${erasure}`;
	return containsAny(type, site) ? 'erasure door: a type holding any' : null;
}

/** What a cast is as a type-erasing site, or null when it re-types nothing unchecked. */
function erasingCastSite(
	node: AstNode,
	ancestors: readonly AstNode[],
	scopes: AliasScopes,
): string | null {
	if (!isCast(node)) return null;
	const step = stepOf(node, ancestors, scopes);
	if (RETYPES_ANYWHERE.has(step)) {
		if (countedByOuter(ancestors, scopes)) return null;
		return step === 'holding any'
			? 'cast to a type holding any'
			: `cast to ${step} (assignable anywhere)`;
	}
	if (step !== null) return null;
	const operand = castOperand(node);
	if (operand === null || !isCast(operand)) return null;
	const through = stepOf(operand, [...ancestors, node], scopes);
	return through === null ? null : `double cast through ${stepLabel(through)}`;
}

/**
 * Every TYPE-ERASING ASSERTION — a value re-typed with the type system switched off rather
 * than consulted. `x as T` is checked (the compiler refuses unrelated types); these are not:
 *   - a DOUBLE CAST: a cast to a real type whose operand (below parentheses, `!`,
 *     `satisfies`) is a cast to an erasing type — `x as unknown as T`, `<T>(<unknown>x)`,
 *     `(x as any) as T`, `x as {} as T`, `x as (unknown | null) as T`;
 *   - a SINGLE cast to `any` / `never` (both assign anywhere) or to a type holding `any`
 *     (`as any[]`, `as Record<string, any>`) — one step doing what the double cast does in two.
 * An erasing type: `unknown`, `any`, `never`, a top object type (`{}`, `object`, `Object`), a
 * union / intersection reducing to one, or the file's own alias of one, resolved by scope. A
 * chain counts once per re-typing step; `x as unknown` (or `as {}`) alone is honest, and so is
 * a double cast INTO an erasing type that is not `any` / `never` (`x as unknown as {}`).
 */
export function doubleCastCensus(file: string, source: string): FileCensus {
	const census: FileCensus = { sites: [], problems: [] };
	const { program, comments } = parseModule(file, source);
	const scopes = aliasScopes(program);
	walkAst(program, [], (node, ancestors) => {
		const what = erasingCastSite(node, ancestors, scopes) ?? erasureDoor(node, ancestors, scopes);
		if (what === null) return;
		const fingerprint = fingerprintOf(source, node, comments, ancestors);
		census.sites.push({ file, line: lineOf(node), what, fingerprint });
	});
	return census;
}

// ---------------------------------------------------------------------------
// path_confinement (Q5.3)
// ---------------------------------------------------------------------------

/** The ONE confinement judge (`resolveInside`): its own separator tests are the rule, not debt. */
export const PATH_CONFINEMENT_JUDGE = 'src/core/security/path_confinement.ts';

/** The modules whose `sep` is the platform path separator. */
const PATH_MODULES: ReadonlySet<string> = new Set([
	'node:path',
	'path',
	'node:path/posix',
	'path/posix',
	'node:path/win32',
	'path/win32',
]);

/** The local names a file binds the path separator to (`import { sep }`, `{ sep as S }`). */
function pathSepNames(program: AstNode): Set<string> {
	const names = new Set<string>();
	for (const statement of program.body as AstNode[]) {
		if (statement.type !== 'ImportDeclaration') continue;
		if (!PATH_MODULES.has(String((statement.source as AstNode).value))) continue;
		for (const specifier of statement.specifiers as AstNode[]) {
			if (specifier.type === 'ImportSpecifier' && nameOf(specifier.imported) === 'sep') {
				names.add(nameOf(specifier.local));
			}
		}
	}
	return names;
}

/** The path separator: an imported `sep` (any alias), or `<anything>.sep` (`path.sep`). */
function isPathSep(node: AstNode | null, sepNames: ReadonlySet<string>): boolean {
	if (node === null) return false;
	if (isMember(node)) return propertyOf(node) === 'sep';
	return sepNames.has(identifierName(node) ?? '');
}

/** `root + sep` or `` `${root}${sep}` `` — a prefix that ends in the separator. */
function endsWithPathSep(arg: AstNode, sepNames: ReadonlySet<string>): boolean {
	if (arg.type === 'BinaryExpression') {
		return arg.operator === '+' && isPathSep(unwrap(arg.right as AstNode), sepNames);
	}
	if (arg.type !== 'TemplateLiteral') return false;
	const quasis = arg.quasis as AstNode[];
	const expressions = arg.expressions as AstNode[];
	const tail = (quasis[quasis.length - 1]?.value as { cooked?: string } | undefined)?.cooked;
	return tail === '' && isPathSep(unwrap(expressions[expressions.length - 1]), sepNames);
}

/** `'..'` / `` `..${sep}` `` — the escaped-by-`relative()` test. */
function startsWithDotDot(arg: AstNode): boolean {
	if (arg.type === 'StringLiteral') return String(arg.value).startsWith('..');
	if (arg.type !== 'TemplateLiteral') return false;
	const head = ((arg.quasis as AstNode[])[0]?.value as { cooked?: string } | undefined)?.cooked;
	return head?.startsWith('..') === true;
}

/**
 * The names a file binds, with `const`, to a separator-ended prefix (`const prefix = root +
 * sep`) — the judge's own idiom, so a copy of it is seen. By NAME across the file, not by
 * scope: a shadowing binding of the same name elsewhere is read as the prefix too (over-red,
 * never blind).
 */
function boundSepPrefixes(program: AstNode, sepNames: ReadonlySet<string>): Set<string> {
	const names = new Set<string>();
	walkAst(program, [], (node, ancestors) => {
		if (node.type !== 'VariableDeclarator' || ancestors.at(-1)?.kind !== 'const') return;
		const init = unwrap(node.init as AstNode | null);
		const name = identifierName(node.id as AstNode);
		if (init !== null && name !== null && endsWithPathSep(init, sepNames)) names.add(name);
	});
	return names;
}

/** What inline confinement test a node is, or null. */
function confinementSite(
	node: AstNode,
	sepNames: ReadonlySet<string>,
	boundPrefixes: ReadonlySet<string>,
): string | null {
	if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return null;
	const callee = node.callee as AstNode;
	if (!isMember(callee) || propertyOf(callee) !== 'startsWith') return null;
	const arg = unwrap((node.arguments as AstNode[])[0]);
	if (arg === null) return null;
	if (endsWithPathSep(arg, sepNames) || boundPrefixes.has(identifierName(arg) ?? '')) {
		return 'startsWith(<root> + sep)';
	}
	return startsWithDotDot(arg) ? "startsWith('..')" : null;
}

/**
 * Every INLINE path-confinement test outside the judge: a `startsWith` whose argument is a
 * prefix ending in the path separator (`x.startsWith(root + sep)`, `` `${root}${sep}` ``,
 * `path.sep`, an aliased `sep` import, or a `const` bound to one of those), and a
 * `startsWith('..')` — the `relative()`-escape
 * test. Each is a private answer to "is this path inside that directory?", deciding for
 * itself whether symlinks count and when to ask; `resolveInside` is the one answer.
 */
export function pathConfinementCensus(file: string, source: string): FileCensus {
	const census: FileCensus = { sites: [], problems: [] };
	const { program, comments } = parseModule(file, source);
	const sepNames = pathSepNames(program);
	const boundPrefixes = boundSepPrefixes(program, sepNames);
	walkAst(program, [], (node, ancestors) => {
		const what = confinementSite(node, sepNames, boundPrefixes);
		if (what === null) return;
		const fingerprint = fingerprintOf(source, node, comments, ancestors);
		census.sites.push({ file, line: lineOf(node), what, fingerprint });
	});
	return census;
}

// ---------------------------------------------------------------------------
// The per-file ratchets
// ---------------------------------------------------------------------------

/** One per-file census ratchet: what it counts, where its baseline lives, how it reads a file. */
export interface PerFileCensus {
	/** Registry id (scripts/baselines_bank.ts REGISTRY). */
	id: string;
	/** The committed baseline, repo-relative. */
	baseline: string;
	/** The gate that enforces it. */
	gate: string;
	/** One line: what is counted. */
	counts: string;
	/** The census of one file. */
	measure: (file: string, source: string) => FileCensus;
	/** Files excluded from the count (reasoned exemptions held by the gate). */
	exempt?: ReadonlySet<string>;
	/**
	 * The total at the freeze, pinned IN CODE: the measured total and the artifact's own may
	 * never exceed it, so a hand-edited artifact cannot raise an entry and its summary
	 * together. Lower it when the census shrinks; raising it is a reviewed code change.
	 */
	totalCeiling: number;
	/** Prefixes whose total a regeneration may never raise, flag or not. */
	zeroTier?: readonly string[];
	/**
	 * The zero-tier totals at the freeze, pinned IN CODE: the measured total under each
	 * prefix may never exceed it — so deleting and re-bootstrapping the artifact (the one
	 * write that records zero-tier debt) cannot launder new debt there.
	 */
	zeroTierCeiling?: Readonly<Record<string, number>>;
}

/**
 * The CLI/TTY ENTRYPOINTS whose job is to write to a terminal — the ONLY files the console
 * ratchet does not count. Each must stay an entrypoint (a shebang or an `import.meta.main`
 * guard) and keep its console use; console_ratchet holds both (the stale leg).
 */
/**
 * The engine's long-running processes are NEVER console entrypoints, whatever guard they
 * carry: their output is a log, and a log goes through logError / the structured access
 * log. A row for one of them would launder its whole console count.
 */
export const NEVER_CONSOLE_ENTRYPOINTS: ReadonlySet<string> = new Set([
	'src/server.ts',
	'src/diffusion/runner.ts',
	'src/ai/mcp/server.ts',
]);

/** How many rows CONSOLE_ENTRYPOINTS holds — a new row is a reviewed code change here too. */
export const CONSOLE_ENTRYPOINTS_SIZE = 1;

export const CONSOLE_ENTRYPOINTS = exemptionTable([
	exemption({
		key: 'src/ai/rag/cli/rag_drain.ts',
		reason:
			'The operator command `bun run rag:drain` (shebang entrypoint): its stdout report of queued and drained records IS its interface, read by the operator at a terminal, not a log line.',
		finding: 'Q1.5',
	}),
]);

/**
 * THE LOG SINK — the engine's one console bridge (src/core/log/sink.ts, Q1.5). Its console
 * use IS the sink (it saves the console, redirects it into the installed sink, writes
 * records out through it and gives it back), so the per-file baseline does not hold it, and
 * it is the ONLY file that may redirect the console (`consoleRedirects`). It is not a
 * blank cheque: console_ratchet holds its console references and its redirects to the
 * EXACT budgets below (a new console write hidden in the sink is red), and holds it to
 * still define `setLogSink` (the stale leg).
 */
export const CONSOLE_SINK = 'src/core/log/sink.ts';

/** CONSOLE_SINK's console references and redirects, exactly (measured 2026-12-20). */
export const CONSOLE_SINK_BUDGET = { references: 5, redirects: 2 } as const;

export const PER_FILE_CENSUSES: readonly PerFileCensus[] = [
	{
		id: 'catch_disposition_baseline',
		// Measured at the Phase-B freeze, 2026-12-20; lowered P2-23 (1243 -> 1235), Wave 2A (1235 -> 1232), Wave 5 (1232 -> 1194), Wave 6 Q1.6 (1194 -> 950), S3 merge (950 -> 937).
		totalCeiling: 882,
		baseline: 'engineering/catch_disposition_baseline.json',
		gate: 'test/unit/catch_disposition_census.test.ts',
		counts:
			'swallowing error handlers (catch clauses and `.catch(h)` / `.then(ok, h)` rejection handlers) with no disposition — no `// swallow:probe|cleanup <reason>`, no reportDegraded() (CONVENTIONS §1)',
		measure: catchDispositionCensus,
		zeroTier: SWALLOW_ZERO_TIER,
		// All ZERO_TIER prefixes reached 0 in Wave 6 Q1.6 (2026-12-22).
		zeroTierCeiling: {
			'src/core/api/': 0,
			'src/core/security/': 0,
			'src/core/tools/': 0,
			'tools/': 0,
			'src/core/section/record/': 0,
			'src/core/db/': 0,
			'src/core/concepts/section_id.ts': 0,
		},
	},
	{
		id: 'console_baseline',
		// Measured at the Phase-B freeze, 2026-12-20 (890); P3-3 -> 869; P2-23 -> 861; Wave 5 -> 837; Wave 6 Q1.6 -> 779; S3 merge -> 771; linked tools -> 734; one door in legacy_dir_default -> 732.
		// Lower it when the census shrinks.
		totalCeiling: 732,
		baseline: 'engineering/console_baseline.json',
		gate: 'test/unit/console_ratchet.test.ts',
		counts:
			'references to the global `console` outside the reasoned CLI/TTY entrypoints and the log sink',
		measure: consoleCensus,
		exempt: new Set([...CONSOLE_ENTRYPOINTS.keys(), CONSOLE_SINK]),
	},
	{
		id: 'dynamic_import_tag_baseline',
		// Measured at the Phase-B freeze, 2026-12-20; lowered Q4.1 (1479 -> 1478), Wave 1 (1478 -> 1476), Wave 3 Q3.3 (1476 -> 1461), Step A (1420 -> 1419), Wave 6 (1419 -> 1412), S3 merge (1412 -> 1396), observers.ts unused dynamic imports (1396 -> 1394), frame permission checks imported statically (1302 -> 1296), indexation branch (1296 -> 1287), links any project (1283 -> 1269).
		totalCeiling: 1269,
		baseline: 'engineering/dynamic_import_tag_baseline.json',
		gate: 'test/unit/lazy_scc_tripwire.test.ts',
		counts:
			'`import()` sites with no `lazy:<cycle|boundary|cold|warmup> <reason>` tag (CONVENTIONS §2)',
		measure: dynamicImportTagCensus,
	},
	{
		id: 'json_parse_cast_baseline',
		// Measured at the Phase-B freeze, 2026-12-20; lowered P2-23 (149 -> 148), Wave 5 (148 -> 147), Wave 6 (147 -> 145), S3 merge (145 -> 144).
		totalCeiling: 132,
		baseline: 'engineering/json_parse_cast_baseline.json',
		gate: 'test/unit/json_parse_cast_census.test.ts',
		counts:
			'`JSON.parse(...)` results NOT decoded at the boundary — asserted to a type (`as T`, `<T>`, `as unknown as T`, `const v: T =`), bound or used untyped (implicit `any`), or `JSON.parse` handed on as a function; only `as unknown` / `: unknown`, a call argument (a decoder) or a discarded statement are honest',
		measure: jsonParseCastCensus,
	},
	{
		id: 'double_cast_baseline',
		// Measured at the Q3.4 freeze, 2026-12-20; lowered Wave 5 (173 -> 170), S3 merge (170 -> 167), typed count locators (152 -> 151), links any project (151 -> 149). Lower it when the census shrinks.
		totalCeiling: 149,
		baseline: 'engineering/double_cast_baseline.json',
		gate: 'test/unit/double_cast_census.test.ts',
		counts:
			'type-erasing assertions — a double cast (an assertion to a real type whose operand is a cast to an erasing type: `unknown` / `any` / `never` / `{}` / `object`, a union / intersection / built-in wrapper / array reducing to one, or a scoped local alias of one — `x as unknown as T`, `<T>(<unknown>x)`, `x as {} as T`), a single cast to `any` / `never` or a type holding `any` (assignable anywhere), and an erasure DOOR (a declared alias of an erasing or any-holding type, an identity generic, an empty interface); `x as unknown` alone is honest. The read path (src/core/section/read.ts) is zero-tier: its count may never rise, flag or not',
		measure: doubleCastCensus,
		zeroTier: ['src/core/section/read.ts'],
		// Measured at the Q3.4 freeze, 2026-12-20 (plan: read.ts <= 3). Lower it when it shrinks.
		zeroTierCeiling: { 'src/core/section/read.ts': 1 },
	},
	{
		id: 'path_confinement_baseline',
		// Measured at the Q5.3 freeze, 2026-12-20; lowered S3 merge (58 -> 57). Lower it when the census shrinks.
		totalCeiling: 56,
		baseline: 'engineering/path_confinement_baseline.json',
		gate: 'test/unit/path_confinement_census.test.ts',
		counts:
			"inline path-confinement tests outside the one judge (`resolveInside`, src/core/security/path_confinement.ts): a `startsWith` whose argument is a prefix ending in the path separator (`x.startsWith(root + sep)`, `` `${root}${sep}` ``, `path.sep`, an aliased `sep` import) and a `startsWith('..')` (the `relative()`-escape test)",
		measure: pathConfinementCensus,
		exempt: new Set([PATH_CONFINEMENT_JUDGE]),
	},
	{
		id: 'knip_unused_export_baseline',
		// Measured at the Q6.3 freeze, 2026-12-20 (knip 6.57.0, production mode); lowered
		// P2-23 (3943 -> 3933), Q2.4 (3933 -> 3932), Wave 5 (3932 -> 3927), Step A (3927 -> 3926), Wave 6 (3926 -> 3925), linked tools (3852 -> 3851), indexation branch (3851 -> 3850), tool stores (3850 -> 3840), media beside the code (3840 -> 3839), links any project (3833 -> 3829).
		totalCeiling: 3829,
		baseline: 'engineering/knip_unused_export_baseline.json',
		gate: 'test/unit/knip_unused_export_census.test.ts',
		counts:
			"production exports no production module reaches — knip's module graph in production mode (scripts/lib/knip_census.ts): unused exports, types, namespace members, enum members and duplicate exports; the one `__test` export is not counted (its own leg holds that a test reaches it)",
		measure: knipUnusedExportCensus,
	},
];

/** A census by id. THROWS on an unknown id. */
export function perFileCensus(id: string): PerFileCensus {
	const found = PER_FILE_CENSUSES.find((census) => census.id === id);
	if (found === undefined) {
		throw new Error(
			`source_census: no census "${id}" (known: ${PER_FILE_CENSUSES.map((c) => c.id).join(', ')})`,
		);
	}
	return found;
}

/** A census run over a corpus. */
export interface CensusRun {
	/** file → counted sites (files with none are absent). */
	counts: Map<string, number>;
	/** Zero-tolerance problems, every file. */
	problems: CensusSite[];
	/** Every counted site, for messages. */
	sites: CensusSite[];
	/** file → the fingerprints of its counted sites (the identity a relocation is proved by). */
	fingerprints: Map<string, string[]>;
	/** Files read. */
	scanned: number;
}

/** Run a census over a corpus (default: the engine server corpus). */
export function runCensus(
	census: PerFileCensus,
	corpus: readonly SourceFile[] = engineServerFiles(),
): CensusRun {
	const run: CensusRun = {
		counts: new Map(),
		problems: [],
		sites: [],
		fingerprints: new Map(),
		scanned: corpus.length,
	};
	for (const { file, source } of corpus) {
		const result = census.measure(file, source);
		run.problems.push(...result.problems);
		if (census.exempt?.has(file) === true) continue;
		run.sites.push(...result.sites);
		if (result.sites.length === 0) continue;
		run.counts.set(file, result.sites.length);
		run.fingerprints.set(
			file,
			result.sites.map((site) => site.fingerprint ?? `${site.what}@${site.line}`),
		);
	}
	return run;
}

// ---------------------------------------------------------------------------
// lazy_scc (Q3.2)
// ---------------------------------------------------------------------------

/** Every edge kind a module evaluation can follow — static AND lazy. */
export const LAZY_GRAPH_KINDS: ReadonlySet<EdgeKind> = new Set([
	'static',
	'reexport',
	'dynamic',
	'require',
]);

/** The edge kinds that are LAZY: evaluated when reached, not at module load. */
const LAZY_EDGE_KINDS: ReadonlySet<EdgeKind> = new Set(['dynamic', 'require']);

/** The edge kinds a module EVALUATION follows: what a static import of the target would join. */
const STATIC_KINDS: ReadonlySet<EdgeKind> = new Set(['static', 'reexport']);

/** Does `from` reach `to` through the graph? */
function reaches(graph: ModuleGraph, from: string, to: string): boolean {
	const seen = new Set<string>();
	const pending = [from];
	while (pending.length > 0) {
		const node = pending.pop() as string;
		if (node === to) return true;
		if (seen.has(node)) continue;
		seen.add(node);
		for (const edge of graph.get(node) ?? []) pending.push(edge.to);
	}
	return false;
}

/** The one file a `lazy:warmup` site may live in (CONVENTIONS §2 rationale 4). */
export const WARMUP_FILE = 'src/server.ts';

/** A subsystem: `src/<area>` or `tools/<tool>` — what a `lazy:boundary` import must cross. */
function subsystemOf(file: string): string {
	return file.split('/').slice(0, 2).join('/');
}

/** One tagged edge, resolved: the importer, its target (null = not judgeable) and the graph. */
interface TaggedEdge {
	file: string;
	to: string | null;
	graph: ModuleGraph;
}

/**
 * The rationales the census can VERIFY, each by its outcome. `cycle`: the target reaches
 * the importer through static imports (else no cycle would close). `boundary`: the target
 * lies in another subsystem (else no boundary is crossed). `warmup`: the site is in
 * `src/server.ts`. `cold` (a rarely-hit path) is a claim about traffic: not verifiable.
 */
const RATIONALE_CHECKS: Readonly<
	Partial<Record<LazyRationale, (edge: TaggedEdge) => string | null>>
> = {
	cycle: ({ file, to, graph }) =>
		to === null || reaches(graph, to, file)
			? null
			: `lazy:cycle, but ${to} never reaches ${file} through static imports — a static import would close no cycle`,
	boundary: ({ file, to }) =>
		to === null || subsystemOf(to) !== subsystemOf(file)
			? null
			: `lazy:boundary, but ${to} is in the importer's own subsystem (${subsystemOf(file)}) — no boundary is crossed`,
	warmup: ({ file }) =>
		file === WARMUP_FILE
			? null
			: `lazy:warmup outside ${WARMUP_FILE} — the boot warm-up is one site`,
};

/**
 * Tagged `import()` sites whose rationale is FALSE (CONVENTIONS §2 — dynamic out of habit is
 * a defect). Zero tolerance. A computed specifier, or one the corpus does not hold, cannot
 * be judged for `cycle` / `boundary` and is not reported.
 */
export function mistaggedRationales(corpus: readonly SourceFile[] = engineServerFiles()): string[] {
	const sources = new Map(corpus.map(({ file, source }) => [file, source]));
	const graph = moduleGraph(sources, STATIC_KINDS);
	const known = new Set(sources.keys());
	return corpus.flatMap(({ file, source }) =>
		dynamicImportSites(file, source).flatMap((site) => {
			const check = site.rationale === null ? undefined : RATIONALE_CHECKS[site.rationale];
			const to = site.specifier === null ? null : resolveSpecifier(file, site.specifier, known);
			const problem = check?.({ file, to, graph }) ?? null;
			return problem === null ? [] : [`${file}:${site.line}: ${problem}`];
		}),
	);
}

/**
 * The cycles of the module graph with `import()` edges included, each with its members
 * sorted and the lazy edges inside it (`from -> to`, both ends members).
 */
export function lazySccs(corpus: readonly SourceFile[] = engineServerFiles()): LazyKnot[] {
	const sources = new Map(corpus.map(({ file, source }) => [file, source]));
	const graph = moduleGraph(sources, LAZY_GRAPH_KINDS);
	return stronglyConnected(graph).map((members) => {
		const inside = new Set(members);
		const lazy = members.flatMap((from) =>
			(graph.get(from) ?? [])
				.filter((edge) => LAZY_EDGE_KINDS.has(edge.kind) && inside.has(edge.to))
				.map((edge) => `${from} -> ${edge.to}`),
		);
		return { members, lazy_edges: [...new Set(lazy)].sort() };
	});
}
