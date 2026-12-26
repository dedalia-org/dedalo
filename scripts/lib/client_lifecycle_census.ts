/**
 * CLIENT LIFECYCLE CENSUS (Q7.3) — the ONE classifier behind
 * test/unit/client_lifecycle_census_tripwire.test.ts and its baseline generator
 * scripts/client_lifecycle_baseline.ts. Neither computes anything on its own:
 * the number the gate enforces is, by construction, the number the generator
 * wrote.
 *
 * ── WHAT IS COUNTED ─────────────────────────────────────────────────────────
 * Every LONG-LIVED registration in first-party browser code — the ones that do
 * NOT die with a DOM node:
 *   global_listener  `X.addEventListener(…)` where X is a GLOBAL target:
 *                    `window` / `globalThis` / `*.defaultView` (→ window),
 *                    `document` / `window.document` / `top.document` /
 *                    `*.ownerDocument` (→ document), `document.body` (→ body),
 *                    `document.documentElement` (→ html). A listener on an
 *                    element dies with the element and is not counted.
 *   interval         `setInterval(…)` (bare, `window.` or `globalThis.`).
 *   worker           `new Worker(…)` / `new SharedWorker(…)`.
 *   observer         `new MutationObserver | ResizeObserver |
 *                    IntersectionObserver(…)`.
 * A handler STASHED on an object (`self._fn_keydown = fn`, then
 * `document.addEventListener('keydown', self._fn_keydown)`) is a global
 * listener of shape `stash`.
 *
 * Registrations made THROUGH a lifecycle scope (core/common/js/lifecycle.js:
 * `scope.listen / interval / worker / observer`) are not raw registrations and
 * are owned by construction; a `new Worker(…)` / `new …Observer(…)` handed
 * straight to such a call is `scoped`.
 *
 * ── THE FOUR CLASSES ────────────────────────────────────────────────────────
 *   scoped         PROVABLY ended, never by spelling. listener: its options
 *                  carry a signal something ENDS — `<scope>.signal`, or
 *                  `<x>.signal` where this file calls `<x>.abort(` — in an
 *                  object literal, a spread of / a binding to one resolved
 *                  LEXICALLY (the innermost enclosing function's declaration;
 *                  the row_hover `signal ? {signal} : {}` shape included).
 *                  A `new AbortController().signal` nobody aborts, a signal
 *                  handed in from another file, a spread or name the census
 *                  cannot follow: NOT scoped. worker / observer: handed to
 *                  `.worker(` / `.observer(` on a lifecycle SCOPE — a scope
 *                  factory's result (create_scope / instance_scope /
 *                  render_scope_of / renew_render_scope), an instance's
 *                  `.scope` / `.render_scope` field, or a binding resolving to
 *                  one; a name that merely ends in `_scope` is not.
 *   paired         the SAME file undoes it through the SAME binding:
 *                  listener (named) → `removeEventListener` on the same global
 *                  target, same type, same handler text; listener (stash) →
 *                  a file of the same MODULE directory removes the same global
 *                  target and type with a handler member of the same property
 *                  name, in ANOTHER function than the one that adds it (a
 *                  remove-then-add only replaces the previous handler: the last
 *                  one stays, RDA-1517); interval → `clearInterval(<binding>)`;
 *                  worker → `<binding>.terminate()`; observer →
 *                  `<binding>.disconnect()`. The binding is the variable or
 *                  member the result is assigned to, compared as source text.
 *   page_lifetime  REASONED: an entry of PAGE_LIFETIME below (file, kind,
 *                  detail, reason) — a registration that is SUPPOSED to live as
 *                  long as the page. An entry that matches nothing is stale (red).
 *   unowned        everything else. Frozen per file and kind in
 *                  engineering/client_lifecycle_baseline.json, shrink-only.
 *
 * ── ZERO TOLERANCE (no growth path, not even --allow-regression) ────────────
 *   anonymous_global_handler  a global listener whose handler is a function
 *                             written in place (or a `.bind(…)` result), with
 *                             NO signal at all (nullish, absent, or the signal
 *                             of a controller made in place), neither scoped
 *                             nor page_lifetime: nothing can ever remove it.
 *                             A signal the census cannot prove ends (handed in
 *                             from another file) makes it unowned, not zero.
 *   discarded_result          `setInterval(…)` / `new Worker(…)` as a bare
 *                             statement: nothing can ever clear / terminate it.
 *   unbound_observer          `new …Observer(…)` never bound — a bare
 *                             statement or `new …Observer(cb).observe(…)`:
 *                             nothing can ever disconnect it.
 * Today's occurrences are frozen per file and per detail (rule + target:type /
 * constructor) as LEGACY; the counts only fall. A swap inside ONE file, rule
 * and detail (one anonymous `document:click` handler removed, another added)
 * is invisible to a count — the honest limit of a line-free identity.
 *
 * ── HONEST LIMITS ───────────────────────────────────────────────────────────
 *  - A global target reached through an alias (`const doc = document;
 *    doc.addEventListener(…)`) is not seen. `*.ownerDocument` /
 *    `*.defaultView` ARE seen, which covers the record_window idiom.
 *  - Pairing is textual WITHIN ONE FILE (stash: across files, by property
 *    name). A pairing that crosses files through a returned id is `unowned`
 *    until it moves into a scope — which is the point.
 *  - Name resolution is at FUNCTION granularity: a block-scoped `let` in a
 *    sibling block of the same function resolves as if it were visible.
 *  - It proves a disposal EXISTS, not that it runs. That is the runtime
 *    probe's job (Q7.2: test_components_lifecycle / test_tool_lifecycle_cycle,
 *    disclosed reds in lifecycle_probe_reds.js).
 *
 * CORPUS: `firstPartyClientFiles()` (test/helpers/browser_corpus.ts) — the app
 * client plus every tool client, vendored / test / server subtrees skipped.
 * This module chooses no root. HERMETIC: tracked-source reads only.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse } from '@babel/parser';
import { type AstNode, walkAst } from '../../test/helpers/ast_walk.ts';
import { firstPartyClientFiles } from '../../test/helpers/browser_corpus.ts';

export const REPO_ROOT = join(import.meta.dir, '..', '..');

export type RegistrationKind = 'global_listener' | 'interval' | 'worker' | 'observer';
export type RegistrationClass = 'scoped' | 'paired' | 'page_lifetime' | 'unowned';
export type ZeroToleranceRule =
	| 'anonymous_global_handler'
	| 'discarded_result'
	| 'unbound_observer';

export const KINDS: readonly RegistrationKind[] = [
	'global_listener',
	'interval',
	'worker',
	'observer',
];
export const CLASSES: readonly RegistrationClass[] = [
	'scoped',
	'paired',
	'page_lifetime',
	'unowned',
];
export const ZERO_TOLERANCE_RULES: readonly ZeroToleranceRule[] = [
	'anonymous_global_handler',
	'discarded_result',
	'unbound_observer',
];

export interface Registration {
	file: string;
	line: number;
	kind: RegistrationKind;
	/** listener: `<target>:<type>`; others: the constructor / call name. */
	detail: string;
	/** listener only: how the handler is written. */
	shape?: 'anonymous' | 'named' | 'stash';
	/** The variable / member the result is bound to ('' when none). */
	binding: string;
	cls: RegistrationClass;
	/** Set when the registration breaks a zero-tolerance rule. */
	zero?: ZeroToleranceRule;
	/** The page_lifetime reason, when that is the class. */
	reason?: string;
}

/**
 * REASONED PAGE-LIFETIME REGISTRATIONS. A registration listed here is SUPPOSED
 * to live as long as the page: there is no owner to dispose it, because the
 * page is the owner. Each entry names one file, kind and detail (a listener's
 * `<target>:<type>`, an interval / worker / observer's binding text, or
 * `<unbound>` for a result that is never bound) and says
 * why. Matching is exact; an entry that matches no registration is stale and
 * the gate reddens. Adding one is a reviewed edit with its sentence: it is
 * NOT a way to park a leak (that is `unowned`, which only shrinks).
 */
export const PAGE_LIFETIME: ReadonlyArray<{
	file: string;
	kind: RegistrationKind;
	detail: string;
	reason: string;
}> = [
	{
		file: 'client/dedalo/core/common/js/error_capture.js',
		kind: 'global_listener',
		detail: 'window:error',
		reason:
			'The page-wide uncaught-error capture behind the error report (window.dedalo_js_errors). Installed once per page behind `if (!window.dedalo_js_errors)`; it must outlive every instance, because what it records is what failed while they were alive.',
	},
	{
		file: 'client/dedalo/core/common/js/error_capture.js',
		kind: 'global_listener',
		detail: 'window:unhandledrejection',
		reason:
			'The same once-per-page error capture, installed at boot, for the rejected promises nobody awaited.',
	},
	{
		file: 'client/dedalo/core/common/js/a11y.js',
		kind: 'observer',
		detail: 'control_observer',
		reason:
			'ensure_control_observer: the ONE document-level observer (behind `if (control_observer) return`) that names the controls appended under a labelled group after its wrapper was built. Created by the first label_group of the page; every component render after that one relies on it, so it lives as long as the page.',
	},
	{
		file: 'client/dedalo/core/common/js/error_report_launcher.js',
		kind: 'global_listener',
		detail: 'window:<dynamic>',
		reason:
			"The error-report tab's ERROR_SIGNAL listener: installed once per page (install_error_report_launcher returns when the tab already exists) and lives as long as the tab it unfolds, which is the page's.",
	},
	{
		file: 'client/dedalo/core/common/js/events.js',
		kind: 'global_listener',
		detail: 'document:visibilitychange',
		reason:
			'events_init: called once at page boot (page/js/index.js); the page-wide unsaved-data guard, for every page view.',
	},
	{
		file: 'client/dedalo/core/common/js/events.js',
		kind: 'global_listener',
		detail: 'document:input',
		reason:
			'events_init (once per page): ONE capture-phase listener covers every edit field of every component, so typed-but-not-committed input is registered whatever instance owns it.',
	},
	{
		file: 'client/dedalo/core/common/js/events.js',
		kind: 'global_listener',
		detail: 'document:change',
		reason: 'events_init (once per page): the commit half of the same uncommitted-input guard.',
	},
	{
		file: 'client/dedalo/core/common/js/events.js',
		kind: 'global_listener',
		detail: 'document:focusout',
		reason:
			'events_init (once per page, at boot): the type-then-revert commit of the same page-wide unsaved-data guard.',
	},
	{
		file: 'client/dedalo/core/common/js/ui.js',
		kind: 'global_listener',
		detail: 'document:pointerdown',
		reason:
			'The frozen-tooltip safety net of the ONE page tooltip (ui.tooltip): installed inside `if (!ui.tooltip)`, so once per page, and it serves every tooltip target of every instance.',
	},
	{
		file: 'client/dedalo/core/common/js/ui.js',
		kind: 'global_listener',
		detail: 'document:mouseover',
		reason:
			'The second half of the same once-per-page tooltip safety net, installed once at boot for every view.',
	},
	{
		file: 'client/dedalo/core/common/js/utils/util.js',
		kind: 'global_listener',
		detail: 'window:pagehide',
		reason:
			"broadcast_record_save: hooked once per page (`unloading_hooked`) so a popup that dies tells its opener; its subject is the page's own unload.",
	},
	{
		file: 'client/dedalo/core/page/js/job_tray.js',
		kind: 'interval',
		detail: '<unbound>',
		reason:
			'The job tray tick. ONE tray per document (render_job_tray returns page_globals.job_tray when it exists), and the tray lives as long as the page.',
	},
	{
		file: 'client/dedalo/core/section/js/view_default_list_section.js',
		kind: 'global_listener',
		detail: 'window:resize',
		reason:
			'release_on_resize: ONE module-level function for every held list of the page (the browser never registers the same function twice). It keeps no instance: it looks up the held lists in the document each time, so a section that owned it would take it from the others on destroy.',
	},
	{
		file: 'client/dedalo/core/tools_common/js/tool_common.js',
		kind: 'global_listener',
		detail: 'window:load',
		reason:
			"Module-level preload of the tool window modules, registered once when the module is evaluated and removed by the browser when it fires (`once`); its subject is the page's own load, before any instance exists.",
	},
];

// ── parsing helpers ───────────────────────────────────────────────────────────

/** The source text of a node, whitespace removed (a binding's identity). */
function textOf(source: string, node: AstNode | undefined | null): string {
	if (!node || typeof node.start !== 'number' || typeof node.end !== 'number') return '';
	return source.slice(node.start as number, node.end as number).replace(/\s+/g, '');
}

function isIdentifier(node: unknown, name?: string): boolean {
	const n = node as AstNode | null | undefined;
	return n?.type === 'Identifier' && (name === undefined || n.name === name);
}

function memberName(node: AstNode): string | null {
	if (node.type !== 'MemberExpression' && node.type !== 'OptionalMemberExpression') return null;
	const property = node.property as AstNode;
	if (node.computed === true) {
		return property.type === 'StringLiteral' ? (property.value as string) : null;
	}
	return property.type === 'Identifier' ? (property.name as string) : null;
}

/**
 * The GLOBAL target label of an expression, or null when it is not one.
 * window | document | body | html.
 */
export function globalTargetLabel(node: AstNode | undefined | null): string | null {
	if (!node) return null;
	if (isIdentifier(node, 'window') || isIdentifier(node, 'globalThis')) return 'window';
	if (isIdentifier(node, 'document')) return 'document';
	const name = memberName(node);
	if (name === null) return null;
	const object = node.object as AstNode;
	if (name === 'defaultView') return 'window';
	if (name === 'ownerDocument') return 'document';
	if (
		name === 'document' &&
		(globalTargetLabel(object) === 'window' || isIdentifier(object, 'top'))
	) {
		return 'document';
	}
	if (name === 'body' && globalTargetLabel(object) === 'document') return 'body';
	if (name === 'documentElement' && globalTargetLabel(object) === 'document') return 'html';
	return null;
}

/** `setInterval` / `window.setInterval` / `globalThis.setInterval` (any timer name). */
function isGlobalCall(callee: AstNode, name: string): boolean {
	if (isIdentifier(callee, name)) return true;
	return memberName(callee) === name && globalTargetLabel(callee.object as AstNode) === 'window';
}

/** The constructor name of a `new X(…)` / `new window.X(…)`, or ''. */
function constructedName(node: AstNode): string {
	const callee = node.callee as AstNode;
	if (callee.type === 'Identifier') return callee.name as string;
	if (globalTargetLabel(callee.object as AstNode) === 'window') return memberName(callee) ?? '';
	return '';
}

const OBSERVERS = new Set(['MutationObserver', 'ResizeObserver', 'IntersectionObserver']);
const WORKERS = new Set(['Worker', 'SharedWorker']);

const FUNCTION_TYPES = new Set([
	'FunctionDeclaration',
	'FunctionExpression',
	'ArrowFunctionExpression',
	'ObjectMethod',
	'ClassMethod',
	'ClassPrivateMethod',
]);

/** A declarator's init, with the function (or Program) that declares it. */
interface Declared {
	init: AstNode;
	scope: AstNode;
}

/** Resolves a name as seen from a node: the nearest ENCLOSING declaration's init. */
type Resolver = (name: string) => AstNode | null;

/** Every `const/let/var <name> = <init>` of a file, by name, with its declaring function. */
function declaratorsByName(program: AstNode): Map<string, Declared[]> {
	const out = new Map<string, Declared[]>();
	walkAst(program, [], (node, ancestors) => {
		if (node.type === 'VariableDeclarator' && isIdentifier(node.id) && node.init) {
			const name = (node.id as AstNode).name as string;
			const scope = [...ancestors].reverse().find((a) => FUNCTION_TYPES.has(a.type)) ?? program;
			const list = out.get(name) ?? [];
			list.push({ init: node.init as AstNode, scope });
			out.set(name, list);
		}
	});
	return out;
}

/**
 * The LEXICAL resolver at a node: of the declarations of `name`, only one made
 * in a function that ENCLOSES the node counts, the innermost winning — a
 * same-named binding in an unrelated function is not this one (function
 * granularity: a block-scoped `let` in a sibling block is the honest limit).
 */
function resolverAt(
	decls: Map<string, Declared[]>,
	ancestors: readonly AstNode[],
	program: AstNode,
): Resolver {
	const chain = [program, ...ancestors.filter((a) => FUNCTION_TYPES.has(a.type))];
	return (name) => {
		let best: Declared | null = null;
		let bestDepth = -1;
		for (const declared of decls.get(name) ?? []) {
			const depth = chain.indexOf(declared.scope);
			if (depth > bestDepth) {
				best = declared;
				bestDepth = depth;
			}
		}
		return best?.init ?? null;
	};
}

/** `null`, `undefined`, `void x`: a `signal` key with one of these carries no signal. */
function isNullish(node: AstNode | undefined | null): boolean {
	if (!node) return true;
	return (
		node.type === 'NullLiteral' ||
		isIdentifier(node, 'undefined') ||
		(node.type === 'UnaryExpression' && node.operator === 'void')
	);
}

/** What resolving ownership needs at a node: names (lexically) and the file's text. */
interface OwnerContext {
	resolve: Resolver;
	source: string;
}

/** The scope helpers whose RESULT is a lifecycle scope. */
const SCOPE_FACTORIES = new Set([
	'create_scope',
	'instance_scope',
	'render_scope_of',
	'renew_render_scope',
]);

/** The instance fields common.js keeps its two lifetime scopes in. */
const SCOPE_FIELDS = new Set(['scope', 'render_scope']);

/**
 * Is an expression a lifecycle scope — PROVABLY, not by its name? A call of a
 * scope factory (`render_scope_of(self)`); an instance's lifetime field
 * (`self.scope`, `self.render_scope`, `<x>.scope`); an identifier whose
 * binding, resolved lexically, is one of those. A binding that merely ENDS in
 * `_scope` (`const tile_scope = {worker: (w) => w}`) is not; an identifier the
 * census cannot resolve (a parameter) is not — unknown is unowned.
 */
function isScopeExpression(
	node: AstNode | undefined | null,
	ctx: OwnerContext,
	depth = 0,
): boolean {
	if (!node || depth > 4) return false;
	if (node.type === 'CallExpression' && isIdentifier(node.callee)) {
		return SCOPE_FACTORIES.has((node.callee as AstNode).name as string);
	}
	const field = memberName(node);
	if (field !== null) return SCOPE_FIELDS.has(field);
	if (node.type === 'Identifier') {
		return isScopeExpression(ctx.resolve(node.name as string), ctx, depth + 1);
	}
	return false;
}

/**
 * Is a `signal` value one something provably ENDS? `<scope>.signal` (a
 * lifecycle scope, above), or `<x>.signal` where THIS FILE calls `<x>.abort(`
 * (an AbortController the file aborts); an identifier resolving lexically to
 * one of those. `new AbortController().signal` that nobody aborts removes
 * nothing, and a signal handed in from elsewhere cannot be proved here: both
 * stay unowned (the honest limit: an abort in another file is not seen).
 */
function isEndingSignal(node: AstNode | undefined | null, ctx: OwnerContext, depth = 0): boolean {
	if (!node || depth > 4 || isNullish(node)) return false;
	if (node.type === 'Identifier') {
		return isEndingSignal(ctx.resolve(node.name as string), ctx, depth + 1);
	}
	if (memberName(node) !== 'signal') return false;
	const owner = node.object as AstNode;
	if (isScopeExpression(owner, ctx)) return true;
	const ownerText = normalBinding(textOf(ctx.source, owner));
	if (ownerText === '') return false;
	return ctx.source
		.replace(/\s+/g, '')
		.replace(/\bthis\./g, 'self.')
		.includes(`${ownerText}.abort(`);
}

/**
 * Does an options expression carry a signal something ENDS? An object literal
 * whose `signal` key is an ending signal (above); a spread whose source,
 * resolved lexically, does; either branch of a conditional / logical; an
 * identifier resolving to one. Anything the census cannot follow carries NO
 * signal (unknown is unowned).
 */
function carriesSignal(
	node: AstNode | undefined | null,
	ctx: OwnerContext,
	accept: (value: AstNode, ctx: OwnerContext) => boolean = isEndingSignal,
	depth = 0,
): boolean {
	if (!node || depth > 4) return false;
	if (node.type === 'ObjectExpression') {
		return (node.properties as AstNode[]).some((p) =>
			p.type === 'ObjectProperty'
				? (isIdentifier(p.key, 'signal') || (p.key as AstNode)?.value === 'signal') &&
					accept(p.value as AstNode, ctx)
				: p.type === 'SpreadElement' &&
					carriesSignal(p.argument as AstNode, ctx, accept, depth + 1),
		);
	}
	if (node.type === 'ConditionalExpression') {
		return (
			carriesSignal(node.consequent as AstNode, ctx, accept, depth + 1) ||
			carriesSignal(node.alternate as AstNode, ctx, accept, depth + 1)
		);
	}
	if (node.type === 'LogicalExpression') {
		return (
			carriesSignal(node.left as AstNode, ctx, accept, depth + 1) ||
			carriesSignal(node.right as AstNode, ctx, accept, depth + 1)
		);
	}
	if (node.type === 'Identifier') {
		return carriesSignal(ctx.resolve(node.name as string), ctx, accept, depth + 1);
	}
	return false;
}

/**
 * A signal at all — one some code COULD abort, owned or not: not nullish, and
 * not the `.signal` of a controller made in place (`new AbortController().signal`,
 * which nothing can ever reach). It decides only the zero-tolerance rule: a
 * signalled handler is removable, so it is unowned (shrink-only), not zero.
 */
function anySignal(value: AstNode): boolean {
	if (isNullish(value)) return false;
	return !(memberName(value) === 'signal' && (value.object as AstNode).type === 'NewExpression');
}

/**
 * Where a call / new expression's VALUE goes: the binding text when it is
 * assigned, 'discarded' when it is a bare statement, 'scope' when it is handed
 * to a lifecycle scope call, 'escaped' otherwise (returned, passed, stored in a
 * structure the census does not follow).
 */
function valueFate(
	node: AstNode,
	ancestors: readonly AstNode[],
	source: string,
	ctx: OwnerContext,
): { fate: 'bound' | 'discarded' | 'scope' | 'observe_chain' | 'escaped'; binding: string } {
	const parent = ancestors[ancestors.length - 1];
	if (!parent) return { fate: 'escaped', binding: '' };
	if (parent.type === 'ExpressionStatement') return { fate: 'discarded', binding: '' };
	if (parent.type === 'VariableDeclarator' && parent.init === node) {
		return { fate: 'bound', binding: textOf(source, parent.id as AstNode) };
	}
	if (parent.type === 'AssignmentExpression' && parent.right === node) {
		return { fate: 'bound', binding: textOf(source, parent.left as AstNode) };
	}
	if (
		(parent.type === 'MemberExpression' || parent.type === 'OptionalMemberExpression') &&
		parent.object === node
	) {
		// `new MutationObserver(cb).observe(x)` — the observer is never bound
		return { fate: 'observe_chain', binding: '' };
	}
	if (
		(parent.type === 'CallExpression' || parent.type === 'OptionalCallExpression') &&
		(parent.arguments as AstNode[]).includes(node)
	) {
		const callee = parent.callee as AstNode;
		const name = memberName(callee);
		if (
			(name === 'worker' || name === 'observer') &&
			isScopeExpression(callee.object as AstNode, ctx)
		) {
			return { fate: 'scope', binding: '' };
		}
	}
	return { fate: 'escaped', binding: '' };
}

/** What a PAGE_LIFETIME entry's `detail` names: a listener's target:type, else the binding. */
function pageLifetimeDetail(r: Pick<Registration, 'kind' | 'detail' | 'binding'>): string {
	return r.kind === 'global_listener' ? r.detail : r.binding === '' ? '<unbound>' : r.binding;
}

/** A normalised binding: `this.x` and `self.x` are the same instance member. */
function normalBinding(text: string): string {
	return text.replace(/^this\./, 'self.');
}

// ── the per-file scan ─────────────────────────────────────────────────────────

interface FileFacts {
	registrations: (Omit<Registration, 'cls'> & { at?: string })[];
	/** `${target}|${type}|${handlerText}` of every removeEventListener on a global target. */
	removals: Set<string>;
	/** Every removal whose handler is a member (stash pairing): `${target}|${type}|${propertyName}`, and the function it is in. */
	stashRemovals: { key: string; at: string }[];
	/** Bindings passed to clearInterval. */
	clearedIntervals: Set<string>;
	/** Bindings `.terminate()`d. */
	terminated: Set<string>;
	/** Bindings `.disconnect()`ed. */
	disconnected: Set<string>;
}

/** The innermost function a node sits in, as an identity (`<file>:<start offset>`). */
function enclosingFunctionAt(file: string, ancestors: readonly AstNode[]): string {
	const fn = [...ancestors].reverse().find((node) => FUNCTION_TYPES.has(node.type));
	return `${file}:${fn === undefined ? 'top' : String(fn.start)}`;
}

/** The module a client file belongs to: its directory, `js/` and what is below it dropped. */
function moduleOf(file: string): string {
	return dirname(file).replace(/\/js(?:\/.*)?$/, '');
}

function scanSource(file: string, source: string): FileFacts {
	const program = parse(source, {
		sourceType: 'unambiguous',
		errorRecovery: false,
	}).program as unknown as AstNode;
	const decls = declaratorsByName(program);
	const facts: FileFacts = {
		registrations: [],
		removals: new Set(),
		stashRemovals: [],
		clearedIntervals: new Set(),
		terminated: new Set(),
		disconnected: new Set(),
	};
	const lineOf = (node: AstNode) =>
		(node.loc as { start: { line: number } } | undefined)?.start.line ?? 0;

	walkAst(program, [], (node, ancestors) => {
		if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
			const callee = node.callee as AstNode;
			const args = node.arguments as AstNode[];
			const method = memberName(callee);

			// listeners on a global target
			if (method === 'addEventListener' || method === 'removeEventListener') {
				const target = globalTargetLabel(callee.object as AstNode);
				if (target === null) return;
				const typeNode = args[0];
				const type = typeNode?.type === 'StringLiteral' ? (typeNode.value as string) : '<dynamic>';
				const handler = args[1];
				const handlerText = normalBinding(textOf(source, handler));
				const ownerContext: OwnerContext = {
					resolve: resolverAt(decls, ancestors, program),
					source,
				};
				if (method === 'removeEventListener') {
					facts.removals.add(`${target}|${type}|${handlerText}`);
					const property = handler ? memberName(handler) : null;
					if (property !== null)
						facts.stashRemovals.push({
							key: `${target}|${type}|${property}`,
							at: enclosingFunctionAt(file, ancestors),
						});
					return;
				}
				const shape: 'anonymous' | 'named' | 'stash' =
					handler?.type === 'FunctionExpression' ||
					handler?.type === 'ArrowFunctionExpression' ||
					handler?.type === 'CallExpression'
						? 'anonymous'
						: handler && memberName(handler) !== null
							? 'stash'
							: 'named';
				facts.registrations.push({
					file,
					line: lineOf(node),
					kind: 'global_listener',
					detail: `${target}:${type}`,
					shape,
					binding: handlerText,
					at: enclosingFunctionAt(file, ancestors),
					...(carriesSignal(args[2], ownerContext)
						? { scopedBySignal: true }
						: carriesSignal(args[2], ownerContext, anySignal)
							? { signalled: true }
							: {}),
				} as Omit<Registration, 'cls'> & { at: string });
				return;
			}

			// intervals
			if (isGlobalCall(callee, 'setInterval')) {
				const { fate, binding } = valueFate(node, ancestors, source, {
					resolve: resolverAt(decls, ancestors, program),
					source,
				});
				facts.registrations.push({
					file,
					line: lineOf(node),
					kind: 'interval',
					detail: 'setInterval',
					binding: normalBinding(binding),
					...(fate === 'discarded' ? { zero: 'discarded_result' as const } : {}),
				});
				return;
			}
			if (isGlobalCall(callee, 'clearInterval') && args[0]) {
				facts.clearedIntervals.add(normalBinding(textOf(source, args[0])));
				return;
			}
			if (method === 'terminate' && args.length === 0) {
				facts.terminated.add(normalBinding(textOf(source, callee.object as AstNode)));
				return;
			}
			if (method === 'disconnect' && args.length === 0) {
				facts.disconnected.add(normalBinding(textOf(source, callee.object as AstNode)));
				return;
			}
			return;
		}

		if (node.type === 'NewExpression') {
			const name = constructedName(node);
			const isWorker = WORKERS.has(name);
			const isObserver = OBSERVERS.has(name);
			if (!isWorker && !isObserver) return;
			const { fate, binding } = valueFate(node, ancestors, source, {
				resolve: resolverAt(decls, ancestors, program),
				source,
			});
			const registration: Omit<Registration, 'cls'> & { scopedByCall?: boolean } = {
				file,
				line: lineOf(node),
				kind: isWorker ? 'worker' : 'observer',
				detail: name,
				binding: normalBinding(binding),
			};
			if (fate === 'scope') registration.scopedByCall = true;
			if (isWorker && fate === 'discarded') registration.zero = 'discarded_result';
			if (isObserver && (fate === 'discarded' || fate === 'observe_chain')) {
				registration.zero = 'unbound_observer';
			}
			facts.registrations.push(registration);
		}
	});
	return facts;
}

/**
 * Classify every registration of a corpus. `sources` maps a repo-relative path
 * to its text — the real corpus (`corpusSources()`) or a planted one (the
 * gate's fixtures run the SAME function).
 */
export function classify(
	sources: ReadonlyMap<string, string>,
	pageLifetime: typeof PAGE_LIFETIME = PAGE_LIFETIME,
): Registration[] {
	const perFile = new Map<string, FileFacts>();
	for (const [file, source] of sources) perFile.set(file, scanSource(file, source));

	const stashRemovals = [...perFile].flatMap(([file, facts]) =>
		facts.stashRemovals.map((removal) => ({ ...removal, module: moduleOf(file) })),
	);

	const out: Registration[] = [];
	for (const [file, facts] of perFile) {
		for (const raw of facts.registrations) {
			const extra = raw as Omit<Registration, 'cls'> & {
				scopedBySignal?: boolean;
				scopedByCall?: boolean;
				signalled?: boolean;
				at?: string;
			};
			const { scopedBySignal, scopedByCall, signalled, at, ...base } = extra;
			let cls: RegistrationClass = 'unowned';
			if (scopedBySignal === true || scopedByCall === true) {
				cls = 'scoped';
			} else if (base.kind === 'global_listener') {
				const [target, type] = base.detail.split(/:(.*)/s) as [string, string];
				if (base.shape === 'named' && facts.removals.has(`${target}|${type}|${base.binding}`)) {
					cls = 'paired';
				} else if (base.shape === 'stash') {
					const property = base.binding.split('.').pop() ?? '';
					const key = `${target}|${type}|${property}`;
					const undone = stashRemovals.some(
						(removal) =>
							removal.key === key && removal.module === moduleOf(file) && removal.at !== at,
					);
					if (undone) cls = 'paired';
				}
			} else if (base.binding !== '') {
				const undone =
					base.kind === 'interval'
						? facts.clearedIntervals
						: base.kind === 'worker'
							? facts.terminated
							: facts.disconnected;
				if (undone.has(base.binding)) cls = 'paired';
			}
			let reason: string | undefined;
			if (cls === 'unowned') {
				const entry = pageLifetime.find(
					(e) => e.file === file && e.kind === base.kind && e.detail === pageLifetimeDetail(base),
				);
				if (entry) {
					cls = 'page_lifetime';
					reason = entry.reason;
				}
			}
			// the zero-tolerance rule: a page_lifetime / scoped registration is reasoned or
			// owned (no rule); otherwise the scan's own (discarded / unbound) stands, and an
			// anonymous global handler — which no removal can ever name — is one too
			const { zero: scannedZero, ...rest } = base;
			const zero: ZeroToleranceRule | undefined =
				cls === 'page_lifetime' || cls === 'scoped'
					? undefined
					: base.kind === 'global_listener' && base.shape === 'anonymous' && signalled !== true
						? 'anonymous_global_handler'
						: scannedZero;
			const registration: Registration = {
				...rest,
				cls,
				...(reason ? { reason } : {}),
				...(zero ? { zero } : {}),
			};
			out.push(registration);
		}
	}
	return out.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
}

/** The real corpus: every first-party client file, read. */
export function corpusSources(): Map<string, string> {
	const sources = new Map<string, string>();
	for (const file of firstPartyClientFiles()) {
		sources.set(file, readFileSync(join(REPO_ROOT, file), 'utf8'));
	}
	return sources;
}

/** The PAGE_LIFETIME entries that match no registration (stale: red). */
export function stalePageLifetime(registrations: readonly Registration[]): string[] {
	return PAGE_LIFETIME.filter(
		(e) =>
			!registrations.some(
				(r) =>
					r.cls === 'page_lifetime' &&
					r.file === e.file &&
					r.kind === e.kind &&
					pageLifetimeDetail(r) === e.detail,
			),
	).map((e) => `${e.file} ${e.kind} ${e.detail}`);
}

export interface CensusSummary {
	scanned_files: number;
	totals: Record<RegistrationKind, Record<RegistrationClass, number>>;
	/** file → `<kind> <detail>` → count of `unowned` registrations. */
	unowned: Record<string, Record<string, number>>;
	/** file → `<rule> <detail>` → count of zero-tolerance occurrences. */
	zero_tolerance: Record<string, Record<string, number>>;
}

export function summarize(
	registrations: readonly Registration[],
	scannedFiles: number,
): CensusSummary {
	const totals = Object.fromEntries(
		KINDS.map((kind) => [kind, Object.fromEntries(CLASSES.map((c) => [c, 0]))]),
	) as CensusSummary['totals'];
	const unowned: CensusSummary['unowned'] = {};
	const zero: CensusSummary['zero_tolerance'] = {};
	for (const r of registrations) {
		totals[r.kind][r.cls]++;
		if (r.cls === 'unowned') {
			const perDetail = unowned[r.file] ?? {};
			unowned[r.file] = perDetail;
			const key = `${r.kind} ${r.detail}`;
			perDetail[key] = (perDetail[key] ?? 0) + 1;
		}
		if (r.zero) {
			const perRule = zero[r.file] ?? {};
			zero[r.file] = perRule;
			const key = `${r.zero} ${r.detail}`;
			perRule[key] = (perRule[key] ?? 0) + 1;
		}
	}
	const sortKeys = <T>(o: Record<string, T>): Record<string, T> =>
		Object.fromEntries(
			Object.keys(o)
				.sort()
				.map((k) => [k, o[k] as T]),
		);
	return {
		scanned_files: scannedFiles,
		totals,
		unowned: sortKeys(
			Object.fromEntries(Object.entries(unowned).map(([f, m]) => [f, sortKeys(m)])),
		),
		zero_tolerance: sortKeys(
			Object.fromEntries(Object.entries(zero).map(([f, m]) => [f, sortKeys(m)])),
		),
	};
}
