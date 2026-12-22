/**
 * CLIENT OUTCOME CENSUS (Q8.2) — the ONE classifier behind rules 6 and 7 of
 * test/unit/client_error_contract_tripwire.test.ts and their baseline generator
 * scripts/client_outcome_baseline.ts. Neither computes anything on its own: the
 * number the gate enforces is, by construction, the number the generator wrote.
 *
 * ── THE CONTRACT IT MEASURES (Q8.1, engineering/ERRORS_SPEC.md §4.1) ──────────
 * A client REQUEST DOOR — the transport and the doors built on it; the ONE list
 * is {@link DOOR_METHODS} / {@link DOOR_RECEIVER_METHODS} / {@link DOOR_FUNCTIONS}
 * below — ALWAYS resolves to an envelope: a failure is `{ok:false, error: ApiError}`
 * (a local refusal too: `client.refused`), a success is `{ok:true, data}`, and a
 * success that sent nothing carries the skip marker. The envelope is judged
 * through THREE readers and nothing else: `request_failed`, `request_skipped`,
 * `handle_api_error` (plus the payload/extension accessors `response_data` /
 * `response_extension`, which read a success and say nothing about one). The
 * defects this contract closed (P1-3, P2-25, P2-27) were all one shape: a
 * caller that judged a door's answer by itself — `=== false`, `if (x)`,
 * `.result` — while the door had moved to answering with an envelope, so a
 * refusal read as a success.
 *
 * ── RULE 6 — binding-aware door judgement ───────────────────────────────────
 * A binding initialised (or assigned) from an AWAITED door call —
 * `const x = await self.save(…)`, `x = await data_manager.request(…)` — is
 * followed to every reference in its scope. Each reference is classed:
 *   judged    an argument of a JUDGE (request_failed / request_skipped /
 *             handle_api_error / response_data / response_extension)
 *   passed    handed on whole (returned, an argument, stored, spread): the
 *             receiver is judged where IT reads it; and `x.error` HANDED ON
 *             (to handle_api_error, a renderer, a log, a return) — the one
 *             failure channel, read after request_failed said it failed
 *   FLAGGED   judged by itself — `!x`, `x === …` / `x !== …` / `==` / `!=`,
 *             `x` as the test of an if / ternary / loop / `&&` / `||` / `??`;
 *             a direct read of `.ok` / `.result` / `.data`; and `x.error`
 *             itself tested, compared, negated or dereferenced
 *             (`if (x.error)`, `x.error || {}`, `x.error.code`)
 * The count is the FLAGGED references, per file, frozen shrink-only.
 *
 * ── RULE 7 — no bespoke outcome shapes ──────────────────────────────────────
 * An object literal in client code with an `ok:` or `result:` key is a second
 * producer of the outcome shape (a `{result:false}` the retired v1 mirror
 * spelled, an `{ok:false}` a local door invented). The ONE client producer is
 * `api_error.js` (`client_refusal` / `client_skipped` / `client_failure`), the
 * mirror of the server's one converter; it is the only file excused, by name.
 * The count is those keys, per file, frozen shrink-only.
 *
 * ── HONEST LIMITS ───────────────────────────────────────────────────────────
 *  - A DOOR is recognised by its callee NAME (the three door lists below). A
 *    widget's own `save` that is no
 *    request door is counted with them: its answer must still be judged, or it
 *    must stop being called `save`.
 *  - Only an AWAITED call is followed: a binding whose init IS one, or holds one
 *    as an operand of `||` / `&&` / `??` / `?:` (`x = cached || await door()`);
 *    a destructured answer (`const {ok, data} = await door()`: each FLAGGED key is
 *    a hand read); and an un-bound `await door()` its parent judges
 *    (`if (!(await door()))`, `(await door()).ok`). A `.then(x => …)` chain and an
 *    un-awaited promise held in a binding are not followed.
 *  - Scope is lexical by NAME: a reference is any same-named identifier inside
 *    the declaring block (`const`/`let`) or function (`var`, assignment), minus
 *    nested functions and blocks that redeclare the name. A HAND judgement is
 *    `!x`, `x ===`/`!==`/`==`/`!=` …, `x` as a test (if / loop / ternary /
 *    `&&`/`||`/`??` / switch / `Boolean(x)`), `'k' in x`, `x instanceof …`,
 *    `x.ok`/`.result`/`.data`, `x.error` tested or dereferenced, and
 *    `const {ok} = x`. An alias (`const y = x`) is `passed`, not followed;
 *    so is an argument to any other function.
 *  - `client/dedalo/test/**` and vendored `lib/` trees are not client code
 *    (test/helpers/browser_corpus.ts firstPartyClientFiles).
 *
 * HERMETIC: reads tracked source only.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import { type AstNode, NOT_CODE_KEYS } from '../../test/helpers/ast_walk.ts';
import { firstPartyClientFiles } from '../../test/helpers/browser_corpus.ts';

export const REPO_ROOT = join(import.meta.dir, '..', '..');

/** The committed baseline (both rules), repo-relative. */
export const BASELINE_PATH = 'engineering/client_outcome_baseline.json';

/** Door methods: `<anything>.<name>(…)`. */
export const DOOR_METHODS: ReadonlySet<string> = new Set([
	'save',
	'change_value',
	'create_new_section',
	'autocomplete_search',
]);

/** Door calls on a named receiver: `<receiver>.<method>(…)`. */
export const DOOR_RECEIVER_METHODS: ReadonlyArray<readonly [string, string]> = [
	['data_manager', 'request'],
];

/** Bare door functions: `<name>(…)`. */
export const DOOR_FUNCTIONS: ReadonlySet<string> = new Set(['request_once', 'assemble_record']);

/** The readers an envelope is judged through. */
export const JUDGES: ReadonlySet<string> = new Set([
	'request_failed',
	'request_skipped',
	'handle_api_error',
	'response_data',
	'response_extension',
]);

/** Direct envelope reads that judge it by hand. */
export const FLAGGED_MEMBERS: ReadonlySet<string> = new Set(['ok', 'error', 'result', 'data']);

/** Rule 7's keys. */
export const OUTCOME_KEYS: ReadonlySet<string> = new Set(['ok', 'result']);

/** The ONE client producer of the outcome shape (rule 7's only exemption). */
export const OUTCOME_PRODUCER = 'client/dedalo/core/common/js/api_error.js';

export interface FlaggedSite {
	file: string;
	line: number;
	/** The binding judged by hand, or the key written. */
	name: string;
	/** How: 'not' | 'compare' | 'test' | '.ok' | '.error' | … | 'key:ok' | 'key:result'. */
	how: string;
}

export interface FileOutcome {
	file: string;
	/** Rule 6: hand-judged door bindings. */
	judged_by_hand: FlaggedSite[];
	/** Rule 7: bespoke outcome keys. */
	outcome_keys: FlaggedSite[];
	/** Door bindings followed (anti-vacuity: the corpus must hold some). */
	bindings: number;
}

const lineOf = (node: AstNode): number =>
	(node.loc as { start: { line: number } } | undefined)?.start.line ?? 0;

const identName = (node: unknown): string | null => {
	const n = node as AstNode | null | undefined;
	return n?.type === 'Identifier' ? (n.name as string) : null;
};

const memberName = (member: AstNode): string | null => {
	const property = member.property as AstNode;
	if (member.computed === true) {
		return property?.type === 'StringLiteral' ? (property.value as string) : null;
	}
	return identName(property);
};

const keyName = (property: AstNode): string | null => {
	if (property.computed === true) return null;
	const key = property.key as AstNode;
	if (key?.type === 'Identifier') return key.name as string;
	if (key?.type === 'StringLiteral') return key.value as string;
	return null;
};

/** Is this call a request door? */
export function isDoorCall(call: AstNode): boolean {
	if (call.type !== 'CallExpression' && call.type !== 'OptionalCallExpression') return false;
	const callee = call.callee as AstNode;
	if (callee?.type === 'Identifier') return DOOR_FUNCTIONS.has(callee.name as string);
	if (callee?.type !== 'MemberExpression' && callee?.type !== 'OptionalMemberExpression') {
		return false;
	}
	const method = memberName(callee);
	if (method === null) return false;
	if (DOOR_METHODS.has(method)) return true;
	const receiver = identName(callee.object);
	return DOOR_RECEIVER_METHODS.some(([r, m]) => r === receiver && m === method);
}

/** The name a door call is reported under: its function or method name. */
function doorName(call: AstNode): string {
	const callee = call.callee as AstNode;
	if (callee?.type === 'Identifier') return callee.name as string;
	return memberName(callee) ?? '(door)';
}

/** `await <door>(…)` (parentheses are not nodes in Babel's default output). */
function isAwaitedDoor(node: unknown): boolean {
	const n = node as AstNode | null | undefined;
	return n?.type === 'AwaitExpression' && isDoorCall(n.argument as AstNode);
}

/**
 * Does a binding's init deliver an awaited door's answer — the await itself, or
 * one VALUE operand of a fallback chain (`a || await door()`, `c ? x : await
 * door()`)? The test of a ternary is no value the binding holds.
 */
function holdsAwaitedDoor(node: unknown): boolean {
	const n = node as AstNode | null | undefined;
	if (n === null || n === undefined) return false;
	if (isAwaitedDoor(n)) return true;
	if (n.type === 'LogicalExpression') return holdsAwaitedDoor(n.left) || holdsAwaitedDoor(n.right);
	if (n.type === 'ConditionalExpression') {
		return holdsAwaitedDoor(n.consequent) || holdsAwaitedDoor(n.alternate);
	}
	return false;
}

/**
 * Rule 6's verdict on an UN-BOUND awaited door, by its parent: the same law as a
 * binding's reference, except that the value operand of a fallback chain
 * (`x || await door()`) is delivered, not tested — its binding is followed.
 */
function classifyInlineAwait(
	node: AstNode,
	parent: AstNode | undefined,
	grand: AstNode | undefined,
): string | null {
	if (parent === undefined) return null;
	if (parent.type === 'LogicalExpression' && parent.left !== node) return null;
	// a declarator's init is a BINDING (or a destructured answer): the
	// VariableDeclaration branch of measureFile follows it, once
	if (parent.type === 'VariableDeclarator') return null;
	return classifyReference(node, parent, grand);
}

const FUNCTION_TYPES = new Set([
	'FunctionDeclaration',
	'FunctionExpression',
	'ArrowFunctionExpression',
	'ObjectMethod',
	'ClassMethod',
	'ClassPrivateMethod',
]);

/** Does `scope` (a function or block) declare `name` itself (param or declaration)? */
function declaresName(scope: AstNode, name: string): boolean {
	if (FUNCTION_TYPES.has(scope.type)) {
		for (const param of (scope.params as AstNode[]) ?? []) {
			if (patternHas(param, name)) return true;
		}
		const body = scope.body as AstNode;
		return body?.type === 'BlockStatement' && blockDeclares(body, name, true);
	}
	if (scope.type === 'BlockStatement' || scope.type === 'Program') {
		return blockDeclares(scope, name, false);
	}
	if (scope.type === 'CatchClause') return patternHas(scope.param as AstNode, name);
	if (
		scope.type === 'ForStatement' ||
		scope.type === 'ForOfStatement' ||
		scope.type === 'ForInStatement'
	) {
		const init = (scope.init ?? scope.left) as AstNode | null;
		return init?.type === 'VariableDeclaration' && declarationHas(init, name);
	}
	return false;
}

function patternHas(pattern: AstNode | null | undefined, name: string): boolean {
	if (!pattern) return false;
	switch (pattern.type) {
		case 'Identifier':
			return pattern.name === name;
		case 'AssignmentPattern':
			return patternHas(pattern.left as AstNode, name);
		case 'RestElement':
			return patternHas(pattern.argument as AstNode, name);
		case 'ArrayPattern':
			return ((pattern.elements as AstNode[]) ?? []).some((e) => patternHas(e, name));
		case 'ObjectPattern':
			return ((pattern.properties as AstNode[]) ?? []).some((p) =>
				p.type === 'RestElement' ? patternHas(p, name) : patternHas(p.value as AstNode, name),
			);
		default:
			return false;
	}
}

function declarationHas(declaration: AstNode, name: string): boolean {
	return ((declaration.declarations as AstNode[]) ?? []).some((d) =>
		patternHas(d.id as AstNode, name),
	);
}

function blockDeclares(block: AstNode, name: string, functionBody: boolean): boolean {
	for (const statement of (block.body as AstNode[]) ?? []) {
		if (statement.type === 'VariableDeclaration') {
			// a `var` belongs to the function, wherever the block
			if ((statement.kind !== 'var' || functionBody) && declarationHas(statement, name))
				return true;
		} else if (
			(statement.type === 'FunctionDeclaration' || statement.type === 'ClassDeclaration') &&
			identName(statement.id) === name
		) {
			return true;
		}
	}
	return false;
}

/**
 * Every reference to `name` under `root`, excluding the binding's own declarator id and
 * any nested scope that redeclares it. Each comes with its parent and grandparent.
 */
function references(
	root: AstNode,
	name: string,
	skip: AstNode,
): Array<{ node: AstNode; parent: AstNode; grand: AstNode | undefined }> {
	const out: Array<{ node: AstNode; parent: AstNode; grand: AstNode | undefined }> = [];
	const visit = (node: unknown, parent: AstNode | undefined, grand: AstNode | undefined) => {
		if (Array.isArray(node)) {
			for (const child of node) visit(child, parent, grand);
			return;
		}
		if (node === null || typeof node !== 'object' || typeof (node as AstNode).type !== 'string')
			return;
		const n = node as AstNode;
		if (n === skip) return;
		if (n !== root && declaresName(n, name)) return; // shadowed below here
		if (n.type === 'Identifier' && n.name === name && parent !== undefined) {
			const nameOnly =
				((parent.type === 'MemberExpression' || parent.type === 'OptionalMemberExpression') &&
					parent.property === n &&
					parent.computed !== true) ||
				((parent.type === 'ObjectProperty' || parent.type === 'ObjectMethod') &&
					parent.key === n &&
					parent.computed !== true &&
					parent.shorthand !== true);
			if (!nameOnly) out.push({ node: n, parent, grand });
			return;
		}
		for (const [key, child] of Object.entries(n)) {
			if (!NOT_CODE_KEYS.has(key) && typeof child === 'object') visit(child, n, parent);
		}
	};
	visit(root, undefined, undefined);
	return out;
}

const COMPARE = new Set(['===', '!==', '==', '!=']);

/** How a value is judged by its own parent: null when it is only handed on. */
function judgesByItself(value: AstNode, parent: AstNode): string | null {
	switch (parent.type) {
		case 'UnaryExpression':
			return parent.operator === '!' ? 'not' : null;
		case 'BinaryExpression':
			if (COMPARE.has(parent.operator as string)) return 'compare';
			// `'error' in x` / `x instanceof …` ask what the answer IS by hand
			if (parent.operator === 'in') return parent.right === value ? 'compare' : null;
			if (parent.operator === 'instanceof') return parent.left === value ? 'compare' : null;
			return null;
		case 'LogicalExpression':
			return 'test';
		case 'SwitchStatement':
			return parent.discriminant === value ? 'test' : null;
		case 'CallExpression': {
			// `Boolean(x)` is `!!x` spelled as a call
			const callee = parent.callee as AstNode;
			const args = (parent.arguments as AstNode[]) ?? [];
			return callee?.type === 'Identifier' && callee.name === 'Boolean' && args[0] === value
				? 'test'
				: null;
		}
		case 'IfStatement':
		case 'WhileStatement':
		case 'DoWhileStatement':
		case 'ConditionalExpression':
		case 'ForStatement':
			return parent.test === value ? 'test' : null;
		case 'MemberExpression':
		case 'OptionalMemberExpression':
			return parent.object === value ? 'deref' : null;
		default:
			return null;
	}
}

/** The FLAGGED keys an object pattern reads (`{ok, data: payload}` → ok, data). */
function flaggedPatternKeys(pattern: AstNode): string[] {
	const keys: string[] = [];
	for (const property of (pattern.properties as AstNode[]) ?? []) {
		const key = property.type === 'ObjectProperty' ? keyName(property) : null;
		if (key !== null && FLAGGED_MEMBERS.has(key)) keys.push(key);
	}
	return keys;
}

/** Rule 6's verdict on one reference: null = judged or passed. */
export function classifyReference(
	node: AstNode,
	parent: AstNode,
	grand: AstNode | undefined,
): string | null {
	switch (parent.type) {
		case 'UnaryExpression':
		case 'BinaryExpression':
		case 'LogicalExpression':
		case 'IfStatement':
		case 'WhileStatement':
		case 'DoWhileStatement':
		case 'ConditionalExpression':
		case 'ForStatement':
		case 'SwitchStatement':
		case 'CallExpression':
			return judgesByItself(node, parent);
		case 'VariableDeclarator': {
			// `const {ok} = answer` — a `.ok` read spelled as a destructuring
			if (parent.init !== node || (parent.id as AstNode)?.type !== 'ObjectPattern') return null;
			const keys = flaggedPatternKeys(parent.id as AstNode);
			return keys.length > 0 ? `{${keys.join(',')}}` : null;
		}
		case 'MemberExpression':
		case 'OptionalMemberExpression': {
			if (parent.object !== node) return null;
			const member = memberName(parent);
			if (member === null || !FLAGGED_MEMBERS.has(member)) return null;
			// `x.error` HANDED ON — to handle_api_error, a renderer, a log, a return,
			// a store — is the documented failure channel (read after request_failed).
			// It is judged by hand only when the ApiError ITSELF is tested, compared,
			// negated or dereferenced (`x.error.code`, `if (x.error)`, `x.error || {}`).
			if (member === 'error' && (grand === undefined || judgesByItself(parent, grand) === null)) {
				return null;
			}
			return `.${member}`;
		}
		default:
			return null;
	}
}

/** Measure one file. THROWS on a parse error (an unparsed file is unmeasured, never 0). */
export function measureFile(file: string, source: string): FileOutcome {
	const program = parse(source, { sourceType: 'unambiguous', errorRecovery: false })
		.program as unknown as AstNode;
	const result: FileOutcome = { file, judged_by_hand: [], outcome_keys: [], bindings: 0 };

	const follow = (scope: AstNode, name: string, skip: AstNode) => {
		result.bindings++;
		for (const { node, parent, grand } of references(scope, name, skip)) {
			const how = classifyReference(node, parent, grand);
			if (how !== null) result.judged_by_hand.push({ file, line: lineOf(node), name, how });
		}
	};

	// walk with the chain of scopes (functions + blocks) so a binding knows its home,
	// and the parent chain so an un-bound awaited door is judged where it stands
	const walk = (node: unknown, scopes: AstNode[], parent?: AstNode, grand?: AstNode) => {
		if (Array.isArray(node)) {
			for (const child of node) walk(child, scopes, parent, grand);
			return;
		}
		if (node === null || typeof node !== 'object' || typeof (node as AstNode).type !== 'string')
			return;
		const n = node as AstNode;
		const isScope =
			FUNCTION_TYPES.has(n.type) ||
			n.type === 'BlockStatement' ||
			n.type === 'Program' ||
			n.type === 'CatchClause';
		const here = isScope ? [...scopes, n] : scopes;

		if (isAwaitedDoor(n)) {
			const how = classifyInlineAwait(n, parent, grand);
			if (how !== null) {
				const name = doorName(n.argument as AstNode);
				result.judged_by_hand.push({ file, line: lineOf(n), name, how });
			}
		}

		if (n.type === 'VariableDeclaration') {
			for (const declarator of (n.declarations as AstNode[]) ?? []) {
				const pattern = declarator.id as AstNode;
				if (pattern?.type === 'ObjectPattern' && holdsAwaitedDoor(declarator.init)) {
					// a destructured answer: each FLAGGED key read off it is a hand read
					result.bindings++;
					for (const property of (pattern.properties as AstNode[]) ?? []) {
						const key = property.type === 'ObjectProperty' ? keyName(property) : null;
						if (key !== null && FLAGGED_MEMBERS.has(key)) {
							result.judged_by_hand.push({
								file,
								line: lineOf(property),
								name: key,
								how: `{${key}}`,
							});
						}
					}
					continue;
				}
				const name = identName(pattern);
				if (name === null || !holdsAwaitedDoor(declarator.init)) continue;
				// const/let: the innermost block; var: the innermost function
				const home =
					n.kind === 'var'
						? [...here].reverse().find((s) => FUNCTION_TYPES.has(s.type) || s.type === 'Program')
						: here[here.length - 1];
				if (home) follow(home, name, declarator.id as AstNode);
			}
		}
		if (n.type === 'AssignmentExpression' && n.operator === '=' && holdsAwaitedDoor(n.right)) {
			const name = identName(n.left);
			if (name !== null) {
				// the binding's own declaring scope, else the innermost function
				const home =
					[...here].reverse().find((s) => declaresName(s, name)) ??
					[...here].reverse().find((s) => FUNCTION_TYPES.has(s.type) || s.type === 'Program');
				if (home) follow(home, name, n.left as AstNode);
			}
		}
		if (n.type === 'ObjectExpression' && file !== OUTCOME_PRODUCER) {
			for (const property of (n.properties as AstNode[]) ?? []) {
				if (property.type !== 'ObjectProperty' && property.type !== 'ObjectMethod') continue;
				const key = keyName(property);
				if (key !== null && OUTCOME_KEYS.has(key)) {
					result.outcome_keys.push({ file, line: lineOf(property), name: key, how: `key:${key}` });
				}
			}
		}
		for (const [key, child] of Object.entries(n)) {
			if (!NOT_CODE_KEYS.has(key) && typeof child === 'object') walk(child, here, n, parent);
		}
	};
	walk(program, []);

	// an assignment re-visited through several references to the same binding is still one
	// site: de-duplicate by line + name + how
	const seen = new Set<string>();
	result.judged_by_hand = result.judged_by_hand.filter((site) => {
		const id = `${site.line}|${site.name}|${site.how}`;
		if (seen.has(id)) return false;
		seen.add(id);
		return true;
	});
	return result;
}

/** The corpus: every first-party client file. */
export function corpus(): string[] {
	return firstPartyClientFiles();
}

/** Measure the whole corpus. */
export function census(files: readonly string[] = corpus()): FileOutcome[] {
	return files.map((file) => measureFile(file, readFileSync(join(REPO_ROOT, file), 'utf8')));
}

export interface OutcomeCounts {
	/** file → count (only counts > 0, keys sorted). */
	rule6: Record<string, number>;
	rule7: Record<string, number>;
}

/** Per-file counts of both rules, keys sorted, zeros dropped. */
export function countsOf(measured: readonly FileOutcome[]): OutcomeCounts {
	const rule6: Record<string, number> = {};
	const rule7: Record<string, number> = {};
	for (const entry of [...measured].sort((a, b) =>
		a.file < b.file ? -1 : a.file > b.file ? 1 : 0,
	)) {
		if (entry.judged_by_hand.length > 0) rule6[entry.file] = entry.judged_by_hand.length;
		if (entry.outcome_keys.length > 0) rule7[entry.file] = entry.outcome_keys.length;
	}
	return { rule6, rule7 };
}

export const total = (counts: Record<string, number>): number =>
	Object.values(counts).reduce((sum, n) => sum + n, 0);
