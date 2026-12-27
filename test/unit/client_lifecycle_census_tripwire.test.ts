/**
 * TRIPWIRE — CLIENT LIFECYCLE OWNERSHIP (Q7.1 + Q7.3, CODE_QUALITY_PLAN 2026-12-19).
 *
 * The browser page is long-lived; a listener on `document`, an interval, a
 * Worker or an observer outlives the instance that started it unless something
 * owns it. Two halves, both measured on the PARSED program (Babel), never on a
 * spelling:
 *
 *  1. THE OWNER EXISTS AND IS WIRED (Q7.1). client/dedalo/core/common/js/
 *     lifecycle.js is the scope; common.js gives every instance two lifetimes:
 *     `self.scope` (init → destroy) and `self.render_scope` (renewed by every
 *     render pass and every destroying refresh). Proved on common.js's AST: init creates
 *     the scope; `render` renews the render scope BEFORE it calls the view;
 *     `refresh_locked` renews it ONLY on its destroying path, before it tears
 *     the dependencies down (a refresh that keeps them leaves the pass to
 *     render, so a failed rebuild never strands destroyed parts on screen; both
 *     anchors floored: a refactor that hides the view call or the destroying
 *     branch is red, never a disabled order check); `destroy` ends both when it BEGINS,
 *     before its dependency teardown (a child a pending render creates during
 *     the teardown registers into an ended scope); `do_delete_self` disposes
 *     both as its FIRST statement — before the events_tokens drain.
 *     instances.js (get_instance) creates the scope right after init for every
 *     model whose init is its own. Each name must be IMPORTED from
 *     lifecycle.js (a local function of the same name is not the scope).
 *     Planted mutations of the real common.js (each call removed, dispose moved
 *     after the drain, the render renewal moved after the view, the refresh
 *     renewal moved after the destroy, a shadowing local) are each red. The
 *     primitive's BEHAVIOUR — and a render / refresh resuming after destroy
 *     getting a scope born disposed — is the browser suite test_lifecycle_scope.js.
 *
 *  2. EVERY LONG-LIVED REGISTRATION IS CLASSIFIED (Q7.3) — scripts/lib/
 *     client_lifecycle_census.ts over firstPartyClientFiles(): scoped / paired /
 *     page_lifetime (reasoned) / unowned. `unowned` per file, kind and detail is
 *     frozen shrink-only in engineering/client_lifecycle_baseline.json; the
 *     zero-tolerance rules (an anonymous global handler without a signal, a
 *     discarded setInterval / Worker, an unbound observer) have legacy counts
 *     per file, rule and detail that only fall and NO growth path. Planted
 *     fixtures prove every class and every rule on the SAME classifier —
 *     including the spellings that must NOT count as ownership (an unfollowable
 *     spread, `signal: null`, a same-named binding in another function, a
 *     non-scope `.worker(`, a removal on another target). Planted drift proves
 *     the verdict, and the WRITER's decision (`updateDecision`) is proved on its
 *     outcomes: an unparseable artifact is refused (also end to end, a real
 *     conflict-marker file through the CLI), an absent one compared against
 *     nothing, growth needs the flag AND a reason the shared validator accepts,
 *     which lands in the artifact's growth_log. The zero-tolerance half is ALSO
 *     judged against LEGACY_ZERO_TOLERANCE, pinned in the generator's code: no
 *     artifact (absent, hand-raised, regenerated) admits a new occurrence.
 *
 *  3. THE PROBE'S DISCLOSED REDS (Q7.2) — client/dedalo/test/client/js/
 *     lifecycle_probe_reds.js is frozen in the same baseline by ENTRY identity
 *     ({kinds, racy, open step, match}); every entry carries its reason, a
 *     tool entry names a tool of this checkout, an open entry names its step
 *     and failure, a P-row is a report row id; `cycle_verdict` is proved on
 *     planted cases (an open entry failing differently is red).
 *
 * HERMETIC: tracked-source reads only. No DB, no network, no browser.
 */

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import {
	type Baseline,
	BIRTH_SHA256,
	birthDigest,
	checkVerdict,
	ledgerDrift,
	type Measure,
	measure,
	PROBE_REDS_PATH,
	probeRedIdentities,
	REASON_MIN_WORDS,
	readBaseline,
	SCANNED_FILE_FLOOR,
	updateDecision,
} from '../../scripts/client_lifecycle_baseline.ts';
import {
	classify,
	PAGE_LIFETIME,
	REPO_ROOT,
	type Registration,
	stalePageLifetime,
	summarize,
} from '../../scripts/lib/client_lifecycle_census.ts';
import { thinReasonProblem } from '../../scripts/lib/reason_validator.ts';
import { type AstNode, walkAst } from '../helpers/ast_walk.ts';
import { toolDirectoryNames } from '../helpers/tool_directory_corpus.ts';

const COMMON_JS = 'client/dedalo/core/common/js/common.js';
const INSTANCES_JS = 'client/dedalo/core/common/js/instances.js';
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');

// ── 1. the owner is wired (Q7.1) ─────────────────────────────────────────────

const programOf = (source: string): AstNode =>
	parse(source, { sourceType: 'module' }).program as unknown as AstNode;

/** Local names imported from lifecycle.js, by imported name. */
function lifecycleImports(program: AstNode): Map<string, string> {
	const out = new Map<string, string>();
	for (const statement of program.body as AstNode[]) {
		if (statement.type !== 'ImportDeclaration') continue;
		const from = (statement.source as AstNode).value as string;
		if (!/(^|\/)lifecycle\.js$/.test(from)) continue;
		for (const specifier of statement.specifiers as AstNode[]) {
			if (specifier.type !== 'ImportSpecifier') continue;
			out.set(
				(specifier.imported as AstNode).name as string,
				(specifier.local as AstNode).name as string,
			);
		}
	}
	return out;
}

/** The function body bound to `const <name> = function…` or `<a>.prototype.<name> = function…`. */
function functionBody(program: AstNode, name: string): AstNode | null {
	let found: AstNode | null = null;
	walkAst(program, [], (node) => {
		if (found) return;
		let fn: AstNode | undefined;
		if (node.type === 'VariableDeclarator' && (node.id as AstNode).name === name) {
			fn = node.init as AstNode;
		} else if (node.type === 'AssignmentExpression') {
			const left = node.left as AstNode;
			if (
				left.type === 'MemberExpression' &&
				(left.property as AstNode).name === name &&
				(left.object as AstNode).type === 'MemberExpression' &&
				((left.object as AstNode).property as AstNode).name === 'prototype'
			) {
				fn = node.right as AstNode;
			}
		}
		if (fn && (fn.type === 'FunctionExpression' || fn.type === 'ArrowFunctionExpression')) {
			found = fn.body as AstNode;
		}
	});
	return found;
}

/** Every call of the bare identifier `local` under `node`, with its ancestors. */
function callsOf(
	node: AstNode,
	local: string,
): Array<{ call: AstNode; ancestors: readonly AstNode[] }> {
	const out: Array<{ call: AstNode; ancestors: readonly AstNode[] }> = [];
	walkAst(node, [], (n, ancestors) => {
		if (
			n.type === 'CallExpression' &&
			(n.callee as AstNode).type === 'Identifier' &&
			(n.callee as AstNode).name === local
		) {
			out.push({ call: n, ancestors });
		}
	});
	return out;
}

/** The start offset of the first node under `node` matching `test`, or Infinity. */
function firstStart(node: AstNode, test: (n: AstNode) => boolean): number {
	let best = Number.POSITIVE_INFINITY;
	walkAst(node, [], (n) => {
		if (test(n) && (n.start as number) < best) best = n.start as number;
	});
	return best;
}

const isMemberCall = (n: AstNode, object: string, property: string): boolean =>
	n.type === 'CallExpression' &&
	(n.callee as AstNode).type === 'MemberExpression' &&
	((n.callee as AstNode).object as AstNode).type === 'Identifier' &&
	((n.callee as AstNode).object as AstNode).name === object &&
	((n.callee as AstNode).property as AstNode).name === property;

/**
 * THE WIRING CHECK of common.js — the violations, empty when wired. Exported to
 * the planted legs below: the same function judges the real file and each mutation.
 */
function commonWiringViolations(source: string): string[] {
	const program = programOf(source);
	const imports = lifecycleImports(program);
	const problems: string[] = [];
	const local = (name: string): string | null => {
		const bound = imports.get(name) ?? null;
		if (bound === null) problems.push(`common.js does not import ${name} from lifecycle.js`);
		return bound;
	};
	const instanceScope = local('instance_scope');
	const renew = local('renew_render_scope');
	const dispose = local('dispose_instance_scopes');

	const init = functionBody(program, 'init');
	if (!init || instanceScope === null || callsOf(init, instanceScope).length === 0) {
		problems.push('common.prototype.init does not create self.scope (instance_scope(self, …))');
	}

	const render = functionBody(program, 'render');
	if (!render || renew === null) {
		problems.push('common.prototype.render not found / renew_render_scope not imported');
	} else {
		const renews = callsOf(render, renew);
		if (renews.length === 0) problems.push('render does not renew self.render_scope');
		const viewCall = firstStart(
			render,
			(n) =>
				n.type === 'CallExpression' &&
				(n.callee as AstNode).type === 'MemberExpression' &&
				(n.callee as AstNode).computed === true &&
				((n.callee as AstNode).object as AstNode).name === 'self' &&
				((n.callee as AstNode).property as AstNode).name === 'current_render_mode',
		);
		// the anchor is floored: a view call the check cannot find disables nothing, it is red
		if (viewCall === Number.POSITIVE_INFINITY) {
			problems.push('render: the view call (`self[current_render_mode](…)`) is not found');
		}
		for (const { call } of renews) {
			if ((call.start as number) > viewCall) {
				problems.push('render renews the render scope AFTER it calls the view');
			}
		}
	}

	// refresh renews ONLY on its destroying path, before it tears the dependencies
	// down; a refresh that keeps them leaves the pass to render's own renewal, so
	// a rebuild that fails never leaves the content on screen with its owned
	// parts destroyed (review of the Q7 lane, finding 11)
	const refresh = functionBody(program, 'refresh_locked');
	if (!refresh || renew === null) {
		problems.push('refresh_locked not found');
	} else {
		const renews = callsOf(refresh, renew);
		let destroyCall: AstNode | null = null;
		let destroyBranch: AstNode | null = null;
		walkAst(refresh, [], (n, ancestors) => {
			if (destroyCall || !isMemberCall(n, 'self', 'destroy')) return;
			destroyCall = n;
			destroyBranch =
				[...ancestors]
					.reverse()
					.find(
						(a) =>
							a.type === 'IfStatement' &&
							(a.test as AstNode).type === 'BinaryExpression' &&
							((a.test as AstNode).left as AstNode).name === 'destroy',
					) ?? null;
		});
		if (!destroyCall || !destroyBranch) {
			problems.push('refresh_locked: no self.destroy( under an `if (destroy…)` branch is found');
		} else {
			const consequent = (destroyBranch as AstNode).consequent as AstNode;
			const inBranch = renews.filter(({ ancestors }) => ancestors.includes(consequent));
			if (inBranch.length === 0) {
				problems.push('refresh_locked does not renew self.render_scope on its destroying path');
			}
			if (
				inBranch.some(
					({ call }) => (call.start as number) > ((destroyCall as AstNode).start as number),
				)
			) {
				problems.push('refresh_locked renews the render scope after it destroys the dependencies');
			}
			if (renews.length > inBranch.length) {
				problems.push(
					'refresh_locked renews the render scope outside its destroying path (a failed rebuild would leave destroyed parts on screen)',
				);
			}
		}
	}

	// destroy ends the scopes when it BEGINS: before the dependency teardown
	const destroy = functionBody(program, 'destroy');
	if (!destroy || dispose === null) {
		problems.push('common.prototype.destroy not found');
	} else {
		const disposeAt = firstStart(
			destroy,
			(n) =>
				n.type === 'CallExpression' &&
				(n.callee as AstNode).type === 'Identifier' &&
				(n.callee as AstNode).name === dispose,
		);
		const teardownAt = firstStart(
			destroy,
			(n) =>
				n.type === 'CallExpression' &&
				(n.callee as AstNode).type === 'Identifier' &&
				(n.callee as AstNode).name === 'do_delete_dependencies',
		);
		if (teardownAt === Number.POSITIVE_INFINITY) {
			problems.push('destroy: do_delete_dependencies( is not found');
		}
		if (!(disposeAt < teardownAt)) {
			problems.push('destroy does not end the lifecycle scopes BEFORE its dependency teardown');
		}
	}

	const deleteSelf = functionBody(program, 'do_delete_self');
	if (!deleteSelf || dispose === null) {
		problems.push('do_delete_self not found');
	} else {
		const first = (deleteSelf.body as AstNode[])[0];
		const expression = first?.type === 'ExpressionStatement' ? (first.expression as AstNode) : null;
		const isDispose =
			expression?.type === 'CallExpression' &&
			(expression.callee as AstNode).type === 'Identifier' &&
			(expression.callee as AstNode).name === dispose &&
			((expression.arguments as AstNode[])[0] as AstNode | undefined)?.name === 'self';
		if (!isDispose) {
			problems.push('do_delete_self does not dispose the lifecycle scopes as its FIRST statement');
		}
	}
	return problems;
}

describe('Q7.1 — common.js gives every instance its two lifetimes', () => {
	const source = read(COMMON_JS);

	test('the real common.js is wired: init creates, render/refresh renew, destroy disposes first', () => {
		expect(commonWiringViolations(source)).toEqual([]);
	});

	test('instances.js creates the scope right after init (models whose init is their own)', () => {
		const program = programOf(read(INSTANCES_JS));
		const local = lifecycleImports(program).get('instance_scope');
		expect(local).toBe('instance_scope');
		const calls = callsOf(program, local as string);
		expect(calls.length).toBe(1);
		const call = calls[0]?.call as AstNode;
		expect(((call.arguments as AstNode[])[0] as AstNode).name).toBe('instance_element');
		const initAt = firstStart(program, (n) => isMemberCall(n, 'instance_element', 'init'));
		expect(initAt).toBeLessThan(call.start as number);
	});

	// planted mutations of the REAL file: each must be red, each for its reason
	const mutate = (from: RegExp, to: string): string => {
		expect(from.test(source)).toBe(true);
		return source.replace(from, to);
	};
	const plants: Array<[string, () => string, RegExp]> = [
		[
			'dispose call removed',
			() => mutate(/\n\t\tdispose_instance_scopes\(self, event_manager\)\n/, '\n'),
			/FIRST statement/,
		],
		[
			'dispose moved after the events_tokens drain',
			() =>
				mutate(/\n\t\tdispose_instance_scopes\(self, event_manager\)\n/, '\n').replace(
					/\n\t\/\/ destroy paginator\n/,
					'\n\tdispose_instance_scopes(self, event_manager)\n\t// destroy paginator\n',
				),
			/FIRST statement/,
		],
		[
			'render renewal removed',
			() =>
				mutate(
					/\n\t\trenew_render_scope\(self, event_manager\)\n\n\t\/\/ self data verification/,
					'\n\n\t// self data verification',
				),
			/render does not renew/,
		],
		[
			'render renewal moved after the view call',
			() =>
				mutate(
					/\n\t\trenew_render_scope\(self, event_manager\)\n\n\t\/\/ self data verification/,
					'\n\n\t// self data verification',
				).replace(
					/(node = await self\[current_render_mode\]\(render_options\);)/,
					'$1\n\t\t\trenew_render_scope(self, event_manager)',
				),
			/AFTER it calls the view/,
		],
		[
			'the view call refactored out of sight',
			() =>
				mutate(/self\[current_render_mode\]\(render_options\)/, 'run_view(self, render_options)'),
			/view call .* is not found/,
		],
		[
			'refresh renewal moved after the destroy',
			() =>
				mutate(
					/\n\t\t\trenew_render_scope\(self, event_manager\)\n\t\t\tawait self\.destroy\(/,
					'\n\t\t\tawait self.destroy(',
				).replace(
					/(if \(destroy===true\) \{[\s\S]*?await self\.destroy\([^)]*\))/,
					'$1\n\t\t\trenew_render_scope(self, event_manager)',
				),
			/after it destroys the dependencies/,
		],
		[
			'refresh renewal removed',
			() =>
				mutate(
					/\n\t\t\trenew_render_scope\(self, event_manager\)\n\t\t\tawait self\.destroy\(/,
					'\n\t\t\tawait self.destroy(',
				),
			/does not renew self\.render_scope on its destroying path/,
		],
		[
			'refresh renewal hoisted before the branch (every refresh, even a failing rebuild)',
			() =>
				mutate(
					/\n\t\t\trenew_render_scope\(self, event_manager\)\n\t\t\tawait self\.destroy\(/,
					'\n\t\t\tawait self.destroy(',
				).replace(
					/(\n\t\tif \(destroy===true\) \{)/,
					'\n\t\trenew_render_scope(self, event_manager)$1',
				),
			/outside its destroying path/,
		],
		[
			'destroy no longer ends the scopes before the dependency teardown',
			() =>
				mutate(
					/\n\t\tif \(delete_self===true\) \{\n\t\t\tdispose_instance_scopes\(self, event_manager\)\n\t\t\}\n/,
					'\n',
				),
			/BEFORE its dependency teardown/,
		],
		[
			'init scope removed',
			() => mutate(/\n\t\tinstance_scope\(self, event_manager\)\n/, '\n'),
			/init does not create self\.scope/,
		],
		[
			'a local function shadows the import',
			() =>
				mutate(
					/\timport \{has_ended, instance_scope, renew_render_scope, dispose_instance_scopes\} from '\.\.\/\.\.\/common\/js\/lifecycle\.js'\n/,
					'\tconst has_ended = () => false\n\tconst instance_scope = () => {}\n\tconst renew_render_scope = () => {}\n\tconst dispose_instance_scopes = () => {}\n',
				),
			/does not import/,
		],
	];
	for (const [name, plant, expected] of plants) {
		test(`planted: ${name} → red`, () => {
			const violations = commonWiringViolations(plant());
			expect(violations.some((v) => expected.test(v))).toBe(true);
		});
	}
});

// ── 2. the census (Q7.3) ─────────────────────────────────────────────────────

describe('Q7.3 — every long-lived client registration is owned or reasoned', async () => {
	const measured = await measure();
	const frozen = readBaseline();

	test('the corpus is the first-party client, floored', () => {
		expect(measured.summary.scanned_files).toBeGreaterThan(SCANNED_FILE_FLOOR);
		// the census sees registrations of every kind (a blind parser reads zero)
		const totals = measured.summary.totals;
		for (const kind of ['global_listener', 'interval', 'worker', 'observer'] as const) {
			const seen = Object.values(totals[kind]).reduce((a, b) => a + b, 0);
			expect(seen).toBeGreaterThan(0);
		}
		expect(measured.registrations.length).toBeGreaterThan(60);
	});

	test('the committed baseline exists and the census has NO drift (unbanked improvements are red too)', () => {
		expect(frozen).not.toBeNull();
		const verdict = checkVerdict(frozen, measured);
		expect(verdict.regressions).toEqual([]);
		expect(verdict.improvements).toEqual([]);
	});

	test('every PAGE_LIFETIME entry is reasoned and matches a registration', () => {
		for (const entry of PAGE_LIFETIME) {
			expect(thinReasonProblem(entry.reason, REASON_MIN_WORDS), entry.reason).toBeNull();
		}
		expect(stalePageLifetime(measured.registrations)).toEqual([]);
		expect(measured.registrations.filter((r) => r.cls === 'page_lifetime').length).toBe(
			PAGE_LIFETIME.length,
		);
	});

	// P2-24 (CODE_HEALTH register): the sites migrated onto lifecycle.js stay owned. The
	// artifact is shrink-only, but its growth door (--allow-regression) is open to every
	// file; these are closed by name — a migrated site that goes back to a bare
	// registration is red here whatever the artifact admits.
	test('P2-24: the migrated sites hold no unowned or zero-tolerance registration; their observers are scoped', () => {
		const migrated = [
			'client/dedalo/core/common/js/events.js',
			'client/dedalo/core/common/js/ui.js',
			'client/dedalo/core/inspector/js/render_inspector.js',
			'client/dedalo/core/services/service_ckeditor/js/service_ckeditor.js',
			'tools/tool_assistant/js/chat_render.js',
			'tools/tool_assistant/js/tool_labels.js',
			'tools/tool_lang/js/browser_translation.js',
			'tools/tool_lang/js/tool_lang.js',
			'tools/tool_transcription/js/render_tool_transcription.js',
			'tools/tool_transcription/js/tool_transcription.js',
		];
		for (const file of migrated) {
			expect(read(file).length, `${file} is in the checkout`).toBeGreaterThan(0);
			expect(measured.summary.unowned[file], `${file} unowned`).toBeUndefined();
			expect(measured.summary.zero_tolerance[file], `${file} zero tolerance`).toBeUndefined();
		}
		const scoped = (file: string, detail: string) =>
			measured.registrations.filter(
				(r) =>
					r.file === file && r.kind === 'observer' && r.detail === detail && r.cls === 'scoped',
			).length;
		expect(
			scoped('client/dedalo/core/inspector/js/render_inspector.js', 'IntersectionObserver'),
		).toBe(1);
		expect(scoped('client/dedalo/core/inspector/js/render_inspector.js', 'ResizeObserver')).toBe(1);
		expect(
			scoped(
				'client/dedalo/core/services/service_ckeditor/js/service_ckeditor.js',
				'ResizeObserver',
			),
		).toBe(1);
		// the a11y control observer the probe warms is a REASONED page-lifetime registration
		expect(
			measured.registrations.filter(
				(r) => r.file === 'client/dedalo/core/common/js/a11y.js' && r.cls === 'page_lifetime',
			).length,
		).toBe(1);
	});

	// planted fixtures — the SAME classifier
	const one = (files: Record<string, string>): Registration[] =>
		classify(new Map(Object.entries(files)), []);
	const only = (source: string): Registration => {
		const found = one({ 'client/planted.js': source });
		expect(found.length).toBe(1);
		return found[0] as Registration;
	};

	test('planted: an anonymous global handler without a signal is unowned AND zero-tolerance', () => {
		for (const source of [
			"document.addEventListener('click', () => {})",
			"window.addEventListener('resize', function () {})",
			"document.body.addEventListener('mouseup', handler.bind(self))",
			"node.ownerDocument.addEventListener('keydown', (e) => {})",
			"top.document.addEventListener('x', () => {})",
		]) {
			const r = only(source);
			expect(r.kind).toBe('global_listener');
			expect(r.cls).toBe('unowned');
			expect(r.zero).toBe('anonymous_global_handler');
		}
	});

	test('planted: a signal something ENDS makes it scoped (literal, local binding, conditional, aborted controller)', () => {
		expect(
			only("document.addEventListener('click', () => {}, {signal: self.scope.signal})").cls,
		).toBe('scoped');
		expect(
			only(
				"const signal = self.render_scope.signal; const o = {signal}; window.addEventListener('scroll', () => {}, o)",
			).cls,
		).toBe('scoped');
		const r = only(
			"const signal = render_scope_of(self).signal; const o = signal ? {signal: signal} : {}; document.addEventListener('x', () => {}, o)",
		);
		expect(r.cls).toBe('scoped');
		expect(r.zero).toBeUndefined();
		// a controller THIS file aborts
		expect(
			only(
				"const c = new AbortController(); document.addEventListener('x', () => {}, {signal: c.signal}); later(() => c.abort())",
			).cls,
		).toBe('scoped');
	});

	test('planted: a signal nothing provably ends is NOT ownership (review of the Q7 lane, finding 9)', () => {
		// a controller made in place can never be aborted: no signal at all → zero tolerance
		const inPlace = only(
			"document.addEventListener('click', () => {}, {signal: new AbortController().signal})",
		);
		expect([inPlace.cls, inPlace.zero ?? null]).toEqual(['unowned', 'anonymous_global_handler']);
		// a controller this file never aborts, a signal handed in: removable, so unowned — not zero
		for (const source of [
			"const c = new AbortController(); document.addEventListener('click', () => {}, {signal: c.signal})",
			"function f(scope) { document.addEventListener('click', () => {}, {signal: scope.signal}) }",
			"document.addEventListener('click', () => {}, {signal: options.signal})",
		]) {
			const r = only(source);
			expect([r.cls, r.zero ?? null], source).toEqual(['unowned', null]);
		}
	});

	test('planted: spellings that are NOT ownership stay unowned (and zero-tolerance when anonymous)', () => {
		const unowned = (source: string, detail?: string) => {
			const r = one({ 'client/planted.js': source }).find(
				(x) => detail === undefined || x.detail === detail,
			) as Registration;
			expect(r, source).toBeDefined();
			expect([r.cls, r.zero ?? null], source).toEqual(['unowned', 'anonymous_global_handler']);
		};
		// a spread the census cannot follow carries no signal
		unowned("document.addEventListener('click', () => {}, {...opts})");
		unowned(
			"const opts = {passive: true}; document.addEventListener('click', () => {}, {...opts, capture: true})",
		);
		// a nullish signal is no signal
		unowned("document.addEventListener('click', () => {}, {signal: null})");
		unowned("document.addEventListener('click', () => {}, {signal: undefined})");
		// a same-named binding in ANOTHER function is not this one
		unowned(
			"function a() { const o = {signal: self.scope.signal}; return o } function b() { const o = {passive: true}; document.addEventListener('click', () => {}, o) }",
		);
		// …while the enclosing function's own binding, or a followable spread, is
		expect(
			one({
				'client/planted.js':
					"function b() { const o = {signal: self.scope.signal}; document.addEventListener('click', () => {}, o) }",
			})[0]?.cls,
		).toBe('scoped');
		expect(
			one({
				'client/planted.js':
					"const base = {signal: self.scope.signal}; document.addEventListener('click', () => {}, {...base, capture: true})",
			})[0]?.cls,
		).toBe('scoped');
		// a `.worker(` / `.observer(` that is not a lifecycle scope owns nothing
		expect(only("const w = lib.worker(new Worker('x.js'))").cls).toBe('unowned');
		// a name that merely ENDS in _scope is not a scope (finding 9)
		expect(
			only("const tile_scope = {worker: (w) => w}; const w = tile_scope.worker(new Worker('x.js'))")
				.cls,
		).toBe('unowned');
		expect(only("function f(scope) { const w = scope.worker(new Worker('x.js')) }").cls).toBe(
			'unowned',
		);
		expect(
			only("const s = render_scope_of(self); const w = s.worker(new Worker('x.js'))").cls,
		).toBe('scoped');
		expect(only("const w = render_scope_of(self).worker(new Worker('x.js'))").cls).toBe('scoped');
		expect(only("const w = self.render_scope.worker(new Worker('x.js'))").cls).toBe('scoped');
		// a stash removal on ANOTHER global target does not pair
		expect(
			one({
				'a.js': "document.addEventListener('keydown', self.handler)",
				'b.js': "window.removeEventListener('keydown', other.handler)",
			})[0]?.cls,
		).toBe('unowned');
	});

	test('planted: a named handler is paired only by a removal of the same target, type and handler', () => {
		expect(
			one({
				'a.js':
					"document.addEventListener('keydown', h); document.removeEventListener('keydown', h)",
			})[0]?.cls,
		).toBe('paired');
		expect(
			one({
				'a.js': "document.addEventListener('keydown', h); window.removeEventListener('keydown', h)",
			})[0]?.cls,
		).toBe('unowned');
		expect(
			one({
				'a.js': "document.addEventListener('keydown', h); document.removeEventListener('keyup', h)",
			})[0]?.cls,
		).toBe('unowned');
		expect(
			one({
				'a.js':
					"document.addEventListener('keydown', h); document.removeEventListener('keydown', g)",
			})[0]?.cls,
		).toBe('unowned');
	});

	test('planted: a stashed handler (self._fn_x) pairs with its removal in ANOTHER file', () => {
		const found = one({
			'view.js': "document.addEventListener('keydown', self._fn_keydown)",
			'service.js': "document.removeEventListener('keydown', self._fn_keydown, false)",
		});
		expect(found.length).toBe(1);
		expect(found[0]?.shape).toBe('stash');
		expect(found[0]?.cls).toBe('paired');
		expect(
			one({ 'view.js': "document.addEventListener('keydown', self._fn_keydown)" })[0]?.cls,
		).toBe('unowned');
	});

	test('planted: a stash is not paired by the remove-then-add of the adding function, nor by another module (RDA-1517)', () => {
		const replace =
			"function render(self) { if (self.h) document.removeEventListener('keydown', self.h); self.h = f; document.addEventListener('keydown', self.h) }";
		expect(one({ 'core/a/js/render_a.js': replace })[0]?.cls).toBe('unowned');
		const destroy = "function destroy(self) { document.removeEventListener('keydown', self.h) }";
		expect(one({ 'core/a/js/render_a.js': replace, 'core/b/js/b.js': destroy })[0]?.cls).toBe(
			'unowned',
		);
		expect(one({ 'core/a/js/render_a.js': replace, 'core/a/js/a.js': destroy })[0]?.cls).toBe(
			'paired',
		);
		expect(one({ 'core/a/js/render_a.js': `${replace}\n${destroy}` })[0]?.cls).toBe('paired');
	});

	test('planted: an element listener is not a long-lived registration', () => {
		expect(
			one({
				'a.js': "node.addEventListener('click', () => {}); self.node.addEventListener('x', f)",
			}),
		).toEqual([]);
	});

	test('planted: a discarded setInterval / Worker is zero-tolerance; bound + undone is paired', () => {
		expect(only('setInterval(() => {}, 1000)').zero).toBe('discarded_result');
		expect(only('window.setInterval(tick, 5)').zero).toBe('discarded_result');
		expect(only("new Worker('w.js')").zero).toBe('discarded_result');
		expect(only('const id = setInterval(f, 1); clearInterval(id)').cls).toBe('paired');
		expect(only('this.timer = setInterval(f, 1); clearInterval(self.timer)').cls).toBe('paired');
		const bound = only('const id = setInterval(f, 1)');
		expect(bound.cls).toBe('unowned');
		expect(bound.zero).toBeUndefined();
		expect(only("const w = new Worker('w.js'); w.terminate()").cls).toBe('paired');
		expect(only("const w = self.scope.worker(new Worker('w.js'))").cls).toBe('scoped');
	});

	test('planted: an observer never bound is zero-tolerance; bound + disconnected is paired', () => {
		expect(only('new MutationObserver(cb).observe(document.body, {childList: true})').zero).toBe(
			'unbound_observer',
		);
		expect(only('new ResizeObserver(cb)').zero).toBe('unbound_observer');
		expect(only('const o = new IntersectionObserver(cb); o.observe(x); o.disconnect()').cls).toBe(
			'paired',
		);
		const kept = only('const o = new ResizeObserver(cb); o.observe(x)');
		expect(kept.cls).toBe('unowned');
		expect(kept.zero).toBeUndefined();
		expect(only('self.scope.observer(new MutationObserver(cb)).observe(x)').cls).toBe('scoped');
	});

	test('planted: a PAGE_LIFETIME entry reasons a registration, and only the one it names', () => {
		const entry = [
			{ file: 'p.js', kind: 'global_listener' as const, detail: 'window:error', reason: 'r' },
		];
		const found = classify(
			new Map([
				[
					'p.js',
					"window.addEventListener('error', () => {}); window.addEventListener('load', () => {})",
				],
			]),
			entry,
		);
		expect(found.map((r) => [r.detail, r.cls, r.zero ?? null])).toEqual([
			['window:error', 'page_lifetime', null],
			['window:load', 'unowned', 'anonymous_global_handler'],
		]);
	});

	const planted = (
		extra: string,
		probeReds: Measure['probeReds'] = measured.probeReds,
		drop?: (r: Registration) => boolean,
	): Measure => {
		const registrations = [
			...measured.registrations.filter((r) => !drop?.(r)),
			...classify(new Map([['client/dedalo/planted_fixture.js', extra]]), []),
		];
		return {
			summary: summarize(registrations, measured.summary.scanned_files),
			registrations,
			probeReds,
		};
	};

	test('planted drift: growth of unowned, of a zero-tolerance rule and of probe_reds is red; a fall is an improvement', () => {
		expect(frozen).not.toBeNull();
		const base = frozen as Baseline;
		const growth = checkVerdict(base, planted('const o = new ResizeObserver(cb); o.observe(x)'));
		expect(
			growth.regressions.some((l) =>
				l.startsWith('GROWTH  unowned observer ResizeObserver client/dedalo/planted_fixture.js'),
			),
		).toBe(true);
		const zero = checkVerdict(base, planted("document.addEventListener('click', () => {})"));
		expect(
			zero.regressions.some((l) =>
				l.startsWith(
					'ZERO    zero anonymous_global_handler document:click client/dedalo/planted_fixture.js',
				),
			),
		).toBe(true);
		const blind = checkVerdict(base, {
			...measured,
			summary: { ...measured.summary, scanned_files: 3 },
		});
		expect(blind.regressions.some((l) => l.startsWith('vacuity'))).toBe(true);
	});

	test('planted drift: a SWAP of a legacy zero-tolerance occurrence for a new one is red (identity, not count)', () => {
		// The client's last legacy occurrence (chat_render.js) left with P2-24, so the
		// legacy is PLANTED: an artifact that froze one anonymous `document:click` handler
		// in a fixture file. The code-pinned set (LEGACY_ZERO_TOLERANCE, empty) refuses any
		// occurrence whatever the artifact says; the artifact's own half is what this
		// proves — it judges by identity: the same occurrence passes it, a swap does not.
		expect(frozen).not.toBeNull();
		const base = frozen as Baseline;
		const file = 'client/dedalo/planted_fixture.js';
		const withLegacy: Baseline = {
			...base,
			zero_tolerance: {
				...base.zero_tolerance,
				[file]: { 'anonymous_global_handler document:click': 1 },
			},
		};
		const artifactLines = (verdict: ReturnType<typeof checkVerdict>) =>
			verdict.regressions.filter((l) => l.includes(' zero anonymous_global_handler'));
		const kept = checkVerdict(withLegacy, planted("document.addEventListener('click', () => {})"));
		expect(artifactLines(kept), 'the frozen occurrence itself passes the artifact').toEqual([]);
		expect(
			kept.regressions.some((l) => l.includes(' legacy anonymous_global_handler document:click')),
		).toBe(true);
		const swapped = checkVerdict(
			withLegacy,
			planted("window.addEventListener('zz_planted_swap', () => {})"),
		);
		expect(
			artifactLines(swapped).some((l) => l.includes('window:zz_planted_swap')),
			JSON.stringify(swapped.regressions),
		).toBe(true);
		expect(
			swapped.improvements.some((l) => l.includes('zero anonymous_global_handler document:click')),
		).toBe(true);
	});

	test('planted drift: probe_reds is frozen by ENTRY — a new key, a widened entry, a kind turned racy, a changed open step, a wider match', () => {
		const reds = measured.probeReds;
		const leakKey = Object.keys(reds).find(
			(k) => reds[k]?.open === null && reds[k]?.racy.length === 0,
		) as string;
		const openKey = Object.keys(reds).find((k) => reds[k]?.open !== null) as string;
		expect(leakKey).toBeDefined();
		expect(openKey).toBeDefined();
		const leak = reds[leakKey] as NonNullable<(typeof reds)[string]>;
		const open = reds[openKey] as NonNullable<(typeof reds)[string]>;
		const regress = (next: Measure['probeReds'], needle: string) => {
			const verdict = checkVerdict(frozen, planted('', next));
			expect(
				verdict.regressions.some((l) => l.includes(needle)),
				JSON.stringify(verdict.regressions),
			).toBe(true);
		};
		regress(
			{
				...reds,
				'tool:tool_planted': { kinds: ['worker'], racy: [], open: null, match: null },
			},
			'tool:tool_planted is newly disclosed',
		);
		regress(
			{ ...reds, [leakKey]: { ...leak, kinds: [...leak.kinds, 'zz_kind'].sort() } },
			`${leakKey} widened by [zz_kind]`,
		);
		regress(
			{ ...reds, [leakKey]: { ...leak, racy: leak.kinds.slice(0, 1) } },
			`${leakKey} made [${leak.kinds[0]}] racy`,
		);
		regress({ ...reds, [openKey]: { ...open, open: 'zz_step' } }, `${openKey} open step`);
		regress({ ...reds, [leakKey]: { ...leak, open: 'build' } }, `${leakKey} open step null`);
		// the match is frozen too: a WIDER one (no longer containing the frozen text) is growth
		// (review of the Q7 lane, findings 5 / 7); a narrower one is an improvement
		regress(
			{ ...reds, [openKey]: { ...open, match: (open.match ?? '').slice(0, 3) } },
			`${openKey} match widened`,
		);
		const narrower = checkVerdict(
			frozen,
			planted('', { ...reds, [openKey]: { ...open, match: `${open.match} (narrower)` } }),
		);
		expect(narrower.regressions).toEqual([]);
		expect(narrower.improvements.some((l) => l.includes(`${openKey} match narrowed`))).toBe(true);
		// what narrows is an improvement, never a regression
		const { [leakKey]: _gone, ...fewer } = reds;
		const narrowed = checkVerdict(frozen, planted('', fewer));
		expect(narrowed.regressions).toEqual([]);
		expect(narrowed.improvements.some((l) => l.includes(`${leakKey} left the list`))).toBe(true);
	});

	test('the WRITER refuses its own laundering (updateDecision, on outcomes)', () => {
		const base = frozen as Baseline;
		const good =
			'the planted fixture adds one unowned observer that this leg uses to prove the growth path records its reason';
		expect(thinReasonProblem(good, REASON_MIN_WORDS)).toBeNull();
		const noFlags = { allowRegression: false, reason: null };

		// unparseable: refused, whatever the flags
		const conflict = updateDecision(
			{ kind: 'unparseable', error: 'Unexpected token <' },
			measured,
			{
				allowRegression: true,
				reason: good,
			},
		);
		expect(conflict.kind).toBe('refuse');
		// absent: compared against NOTHING — everything is growth: refused without the flag,
		// minted with it (the reason is the ledger's first line); the legacy zero set is code
		expect(updateDecision({ kind: 'absent' }, measured, noFlags).kind).toBe('refuse');
		const minted = updateDecision({ kind: 'absent' }, measured, {
			allowRegression: true,
			reason: good,
		});
		expect(minted.kind).toBe('write');
		if (minted.kind === 'write') {
			// the reason is the BIRTH's; the ledger starts empty; a birth other than the
			// pinned one stays red (a re-birth is a reviewed change of BIRTH_SHA256)
			expect(minted.baseline.birth.reason).toBe(good);
			expect(minted.baseline.growth_log).toEqual([]);
			const reborn = planted('const o = new ResizeObserver(cb); o.observe(x)');
			const rebirth = updateDecision({ kind: 'absent' }, reborn, {
				allowRegression: true,
				reason: good,
			});
			expect(rebirth.kind).toBe('write');
			if (rebirth.kind === 'write') {
				expect(
					checkVerdict(rebirth.baseline, reborn).regressions.some((l) =>
						l.includes('is not the pinned BIRTH_SHA256'),
					),
				).toBe(true);
			}
		}
		// …and an absent artifact admits no NEW zero-tolerance occurrence either
		const absentZero = updateDecision(
			{ kind: 'absent' },
			planted("document.addEventListener('click', () => {})"),
			{ allowRegression: true, reason: good },
		);
		expect(absentZero.kind).toBe('refuse');
		// a hand-edited artifact that raises its zero set admits nothing: the set is pinned in code
		const raised = {
			...base,
			zero_tolerance: {
				...base.zero_tolerance,
				'client/dedalo/planted_fixture.js': { 'anonymous_global_handler document:click': 1 },
			},
		};
		expect(
			updateDecision(
				{ kind: 'ok', baseline: raised },
				planted("document.addEventListener('click', () => {})"),
				{ allowRegression: true, reason: good },
			).kind,
		).toBe('refuse');
		// no drift: writes, the ledger unchanged
		const same = updateDecision({ kind: 'ok', baseline: base }, measured, noFlags);
		expect(same.kind).toBe('write');
		if (same.kind === 'write') expect(same.baseline.growth_log).toEqual(base.growth_log);
		// growth: refused without the flag, refused with a thin reason, written with a real one
		const grown = planted('const o = new ResizeObserver(cb); o.observe(x)');
		expect(updateDecision({ kind: 'ok', baseline: base }, grown, noFlags).kind).toBe('refuse');
		for (const thin of [
			null,
			'',
			'temporary, will refactor this later on when there is time for it ok',
		]) {
			expect(
				updateDecision({ kind: 'ok', baseline: base }, grown, {
					allowRegression: true,
					reason: thin,
				}).kind,
			).toBe('refuse');
		}
		const banked = updateDecision({ kind: 'ok', baseline: base }, grown, {
			allowRegression: true,
			reason: good,
		});
		expect(banked.kind).toBe('write');
		if (banked.kind === 'write') {
			expect(banked.baseline.growth_log.length).toBe(base.growth_log.length + 1);
			const line = banked.baseline.growth_log.at(-1);
			expect(line?.reason).toBe(good);
			// the line records the delta it RAISED, and the banked artifact sits within its ledger
			expect(line?.raised.unowned['client/dedalo/planted_fixture.js']).toEqual({
				'observer ResizeObserver': 1,
			});
			expect(ledgerDrift(banked.baseline)).toEqual([]);
			expect(checkVerdict(banked.baseline, grown).regressions).toEqual([]);
		}
		// zero-tolerance growth: no flag, no reason absorbs it
		const zero = updateDecision(
			{ kind: 'ok', baseline: base },
			planted("document.addEventListener('click', () => {})"),
			{ allowRegression: true, reason: good },
		);
		expect(zero.kind).toBe('refuse');
	});

	test('the committed artifact against its own LEDGER: pinned birth, reasoned deltas, nothing above them', () => {
		const base = frozen as Baseline;
		expect(birthDigest(base.birth)).toBe(BIRTH_SHA256);
		expect(thinReasonProblem(base.birth.reason, REASON_MIN_WORDS)).toBeNull();
		for (const line of base.growth_log) {
			if (line.lowered && line.growth.length === 0) continue; // a fall needs no reason
			expect(thinReasonProblem(line.reason ?? null, REASON_MIN_WORDS), line.reason).toBeNull();
			expect(line.growth.length).toBeGreaterThan(0);
		}
		expect(ledgerDrift(base)).toEqual([]);
	});

	test('planted LEDGER drift (review of the Q7 lane, finding 0): a hand edit or a merge resolution raising a map with no reasoned line is red, and the writer will not copy it forward', () => {
		const base = frozen as Baseline;
		const good =
			'the planted fixture adds one unowned observer that this leg uses to prove the ledger refuses a hand raise';
		// a hand-raised unowned entry: the artifact now MATCHES the measure (no GROWTH),
		// but sits above birth + deltas
		const grown = planted('const o = new ResizeObserver(cb); o.observe(x)');
		const handRaised: Baseline = {
			...base,
			unowned: grown.summary.unowned,
			totals: grown.summary.totals,
		};
		const verdict = checkVerdict(handRaised, grown);
		expect(
			verdict.regressions.some((l) => l.startsWith('LEDGER  artifact above its ledger')),
			JSON.stringify(verdict.regressions),
		).toBe(true);
		for (const flags of [
			{ allowRegression: false, reason: null },
			{ allowRegression: true, reason: good },
		]) {
			expect(updateDecision({ kind: 'ok', baseline: handRaised }, grown, flags).kind).toBe(
				'refuse',
			);
		}
		// a hand-added probe red identity (the JS entry added and the JSON edited to match)
		const reds = {
			...base.probe_reds,
			'tool:tool_planted': { kinds: ['worker'], racy: [], open: null, match: null },
		};
		const handProbe: Baseline = { ...base, probe_reds: reds };
		expect(
			checkVerdict(handProbe, planted('', reds)).regressions.some((l) =>
				l.includes('tool:tool_planted is newly disclosed'),
			),
		).toBe(true);
		// a rewritten birth
		const reborn: Baseline = {
			...base,
			birth: { ...base.birth, unowned: grown.summary.unowned },
		};
		expect(ledgerDrift(reborn).some((l) => l.includes('is not the pinned BIRTH_SHA256'))).toBe(
			true,
		);
		// a growth_log line that raised nothing, or carries a thin reason
		const empty: Baseline = {
			...base,
			growth_log: [
				...base.growth_log,
				{ reason: good, growth: ['GROWTH  x'], raised: { unowned: {}, probe_reds: {} } },
			],
		};
		expect(ledgerDrift(empty).some((l) => l.includes('records no raise'))).toBe(true);
		const thin: Baseline = {
			...base,
			growth_log: [
				...base.growth_log,
				{
					reason: 'temporary',
					growth: ['GROWTH  x'],
					raised: { unowned: { 'a.js': { 'observer ResizeObserver': 1 } }, probe_reds: {} },
				},
			],
		};
		expect(ledgerDrift(thin).some((l) => l.startsWith('REASON'))).toBe(true);
	});

	test('a paid debt cannot come back: restored to the birth, or past a logged fall, the artifact is red (RDA-222)', () => {
		const base = frozen as Baseline;
		const above = (artifact: Baseline) =>
			ledgerDrift(artifact).filter((l) => l.startsWith('LEDGER  artifact above its ledger'));
		// a merge resolved to the older side, before the falls were banked
		expect(Object.keys(base.birth.unowned).length).toBeGreaterThan(10); // FLOOR
		expect(above({ ...base, unowned: base.birth.unowned }).length).toBeGreaterThan(10);
		expect(above({ ...base, probe_reds: base.birth.probe_reds }).length).toBeGreaterThan(0);

		// a fall banked from here on is logged by the writer, and holds the same way
		const [paid = ''] = Object.keys(base.probe_reds);
		const { [paid]: _gone, ...left } = base.probe_reds;
		const decision = updateDecision({ kind: 'ok', baseline: base }, planted('', left), {
			allowRegression: false,
			reason: null,
		});
		if (decision.kind !== 'write') throw new Error(decision.message);
		expect(decision.baseline.growth_log.at(-1)?.lowered?.probe_reds).toEqual({ [paid]: null });
		expect(ledgerDrift(decision.baseline)).toEqual([]);
		expect(above({ ...decision.baseline, probe_reds: base.probe_reds })).toHaveLength(1);
		// and a fall no line records is red too: the ledger would keep the room for it
		expect(ledgerDrift({ ...base, probe_reds: left })).toHaveLength(1);
	});

	test('end to end: the CLI refuses a merge-conflicted artifact and leaves it untouched', () => {
		const dir = mkdtempSync(join(tmpdir(), 'client_lifecycle_baseline_'));
		try {
			const path = join(dir, 'baseline.json');
			const conflicted = '<<<<<<< ours\n{}\n=======\n{}\n>>>>>>> theirs\n';
			writeFileSync(path, conflicted, 'utf8');
			const run = Bun.spawnSync(
				['bun', 'run', 'scripts/client_lifecycle_baseline.ts', '--baseline', path],
				{ cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
			);
			expect(run.exitCode).toBe(1);
			expect(run.stderr.toString()).toContain('cannot be read');
			expect(readFileSync(path, 'utf8')).toBe(conflicted);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

// ── 3. the probe's disclosed reds (Q7.2) ─────────────────────────────────────

describe('Q7.2 — the lifecycle probe reds are disclosed, reasoned and frozen', async () => {
	const { PROBE_REDS, WARMED, cycle_verdict, probe_verdict, TIMING_KINDS } = (await import(
		join(REPO_ROOT, PROBE_REDS_PATH)
	)) as {
		PROBE_REDS: Record<string, ProbeRed>;
		cycle_verdict: (
			key: string,
			failure: string | null,
			kinds: string[],
			entries?: Record<string, ProbeRed>,
		) => { ok: boolean; message: string };
		probe_verdict: (
			key: string,
			kinds: string[],
			entries?: Record<string, ProbeRed>,
		) => { ok: boolean; message: string };
		TIMING_KINDS: readonly string[];
		WARMED: readonly { file: string; kind: string; detail: string }[];
	};
	const tools = new Set(toolDirectoryNames());
	/** The steps run_cycle names (test_tool_lifecycle_cycle.js). */
	const STEP = /^(open|build|render|refresh [1-9]|destroy)$/;

	// review of P2-24: warm() pre-installs registrations no suite is then charged for —
	// each is a REASONED page-lifetime one, or warm() would hide a leak from the probe
	test('every registration warm() pre-installs (WARMED) is a reasoned PAGE_LIFETIME registration', async () => {
		expect(WARMED.length).toBeGreaterThan(0);
		const measured = await measure();
		for (const warmed of WARMED) {
			const entry = PAGE_LIFETIME.find(
				(e) => e.file === warmed.file && e.kind === warmed.kind && e.detail === warmed.detail,
			);
			expect(
				entry,
				`${warmed.file} ${warmed.kind} ${warmed.detail} is in PAGE_LIFETIME`,
			).toBeDefined();
			expect(
				measured.registrations.some(
					(r) => r.file === warmed.file && r.kind === warmed.kind && r.cls === 'page_lifetime',
				),
				`${warmed.file} ${warmed.kind} is measured page_lifetime`,
			).toBe(true);
		}
		// warm() names its installs in the source the probe runs
		expect(read('client/dedalo/test/client/js/lifecycle_probe.js')).toContain('WARMED');
	});

	test('every entry is reasoned, well-keyed and names a tool of this checkout', () => {
		const keys = Object.keys(PROBE_REDS);
		expect(keys.length).toBeGreaterThan(0);
		for (const key of keys) {
			const entry = PROBE_REDS[key] as ProbeRed;
			expect(key).toMatch(
				/^(component:component_[a-z0-9_]+:[a-z]+\/[a-z_]+|tool:tool_[a-z0-9_]+)$/,
			);
			if (key.startsWith('tool:')) expect(tools.has(key.slice(5))).toBe(true);
			if (entry.open !== undefined) {
				expect(key.startsWith('tool:')).toBe(true);
				expect(thinReasonProblem(entry.open, REASON_MIN_WORDS), entry.open).toBeNull();
				expect(entry.step ?? '').toMatch(STEP);
				expect((entry.match ?? '').length).toBeGreaterThan(5);
				expect(entry.racy).toBeUndefined();
			} else {
				expect(entry.step).toBeUndefined();
				expect(entry.match).toBeUndefined();
				expect(Array.isArray(entry.kinds) && entry.kinds.length > 0).toBe(true);
				expect(thinReasonProblem(entry.reason ?? null, REASON_MIN_WORDS), key).toBeNull();
				// a race is a listed, NON-timing kind (a timing kind is already required per
				// run only), and an entry keeps one kind that is not racy, so it still earns
				// its place every run (review of the Q7 lane, finding 8)
				const kinds = entry.kinds as string[];
				const racy = entry.racy ?? [];
				for (const kind of racy) {
					expect(kinds, `${key} racy ${kind}`).toContain(kind);
					expect(TIMING_KINDS, `${key} racy ${kind}`).not.toContain(kind);
				}
				expect(kinds.filter((k) => !racy.includes(k)).length, key).toBeGreaterThan(0);
			}
			if (entry.p_row !== undefined) expect(entry.p_row).toMatch(/^P[123]-\d+$/);
		}
	});

	test('cycle_verdict: unlisted must be clean, a leak entry must still leak only its kinds, an open entry must fail at its step with its message', () => {
		// PLANTED entries: the live list only shrinks, so it cannot be asked to keep an example
		// of every shape (its last two-kind leak left it when the tools were fixed).
		const planted: Record<string, ProbeRed> = {
			leak: { kinds: ['event_manager', 'late_error', 'listener:document:drop'] },
			timing: { kinds: ['late_error'] },
			race: { kinds: ['event_manager', 'worker'], racy: ['worker'] },
			open: { open: 'planted', step: 'refresh 1', match: 'refused (false)' },
		};
		const cycle = (key: string, failure: string | null, kinds: string[]) =>
			cycle_verdict(key, failure, kinds, planted);
		const probe = (key: string, kinds: string[]) => probe_verdict(key, kinds, planted);
		const leakKinds = planted.leak?.kinds as string[];

		expect(probe('unlisted', []).ok).toBe(true);
		expect(probe('unlisted', ['worker']).ok).toBe(false);
		expect(cycle('unlisted', 'build: boom', []).ok).toBe(false);

		expect(probe('leak', leakKinds).ok).toBe(true);
		expect(probe('leak', []).message).toContain('is now CLEAN');
		// EVERY listed non-timing kind must still show: one fixed leak of two is red
		// until the entry narrows (review of the Q7 lane, finding 8)
		for (const fixed of leakKinds.filter((k) => !TIMING_KINDS.includes(k))) {
			const partly = probe(
				'leak',
				leakKinds.filter((k) => k !== fixed),
			);
			expect(partly.ok, fixed).toBe(false);
			expect(partly.message).toContain(`[${fixed}] no longer shows`);
		}
		expect(probe('leak', [...leakKinds, 'zz_unlisted_kind']).message).toContain('now also leaks');
		expect(cycle('leak', 'render: boom', leakKinds).ok).toBe(false);

		// a timing kind is allowed, never required
		expect(probe('leak', ['event_manager', 'listener:document:drop']).ok).toBe(true);
		expect(probe('timing', []).ok).toBe(true);
		expect(probe('timing', ['late_error']).ok).toBe(true);
		// a racy kind may be absent, the others may not; it never leaks an unlisted kind
		expect(probe('race', ['event_manager', 'worker']).ok).toBe(true);
		expect(probe('race', ['event_manager']).ok).toBe(true);
		expect(probe('race', ['worker']).ok).toBe(false);
		expect(probe('race', []).ok).toBe(false);
		expect(probe('race', ['event_manager', 'worker', 'zz_unlisted_kind']).ok).toBe(false);

		const failure = 'refresh 1: refused (false) (planted)';
		expect(cycle('open', failure, []).ok).toBe(true);
		expect(cycle('open', null, []).ok, 'an open entry that completes is red').toBe(false);
		expect(
			cycle('open', 'refresh 1: something else entirely', []).ok,
			'an open entry failing with another message is red',
		).toBe(false);
		expect(
			cycle('open', 'zz_step: refused (false)', []).ok,
			'an open entry failing at another step is red',
		).toBe(false);
		expect(
			cycle('open', failure, ['zz_unlisted_kind']).ok,
			'a partial cycle that leaks is judged like a leak',
		).toBe(false);
	});

	test('the default list of the verdicts is the disclosed one: every entry passes as disclosed', () => {
		for (const [key, entry] of Object.entries(PROBE_REDS)) {
			const kinds = (entry.kinds ?? []).slice().sort();
			const failure = entry.open === undefined ? null : `${entry.step}: ${entry.match}`;
			expect(cycle_verdict(key, failure, kinds).message, key).toBe('');
			expect(cycle_verdict(key, failure, [...kinds, 'zz_unlisted_kind']).ok, key).toBe(false);
		}
	});

	test('the frozen probe_reds equal each disclosed entry identity (growth is the generator flag, never a silent edit)', async () => {
		expect(readBaseline()?.probe_reds).toEqual(await probeRedIdentities());
		// the generator loads the list through a LITERAL specifier (the write-back census
		// must follow it): it is the very module PROBE_REDS_PATH names
		expect(Object.keys(await probeRedIdentities())).toEqual(Object.keys(PROBE_REDS).sort());
	});
});

interface ProbeRed {
	kinds?: string[];
	reason?: string;
	open?: string;
	step?: string;
	match?: string;
	racy?: string[];
	p_row?: string;
}
