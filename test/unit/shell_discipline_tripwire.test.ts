/**
 * TRIPWIRE — the ops-script discipline, as two censuses over the DERIVED shell corpus
 * (code-quality plan Q9.3 + Q9.4, 2026-12-20). The ops scripts stay shell by decision; what
 * keeps them honest is a single commit point that is DRILLED, and an error mode that is
 * DECLARED.
 *
 * Q9.3 — EVERY SCRIPT THAT REPLACES LIVE STATE HAS A DRILL. The mutators are derived, not
 * listed: every tracked shell script (scripts/lib/shell_corpus.ts) with a `mv`, `rename` or
 * forced `ln` AT COMMAND POSITION (the lexer drops comments, strings and heredoc bodies, and
 * `systemd-run … mv` is an argument, not a rename). Each mutator must be the `subject` of a
 * drill — a test file that runs it through test/helpers/shell_drill.ts — with AT LEAST ONE
 * CREDITED test: its body (directly, or through the file's helpers, to a fixpoint) reaches
 * THAT subject's `new ShellDrill` (constructed, or a binding of one it names), arms an
 * injected failure (failNth / killAfter / signalAfter / enospc), asserts `expectOldOrNewSet`
 * (the old set or the new set, never mixed) AND asserts `expect(….fired(…))` — an injection
 * that never fired proves nothing. A test under `.skip` / `.if` / `.skipIf` / `.todo` (its own
 * or its describe's) is never credited. Read from the drill files' AST: imports resolved by
 * binding (an alias counts), a subject given through a const resolved. The ones without a
 * drill today are a reasoned list, `engineering/shell_drill_census.json`, pinned path by
 * path (UNDRILLED_PATHS; the mutators that touch no live state in NOT_LIVE_STATE_PATHS): an
 * entry that is drilled, no longer a mutator or untracked is STALE
 * (red), and a new entry means adding its path in the diff, where the owner decision shows.
 * Bindings resolve LEXICALLY (scope chain, references only — never a member or key name).
 * What the census cannot see (honest limits): that the injected case targets THIS rename
 * rather than another (a reviewer reads the drill), and that the drill passes (its own
 * tier runs it; the harness refuses to run any bytes but the tracked subject's).
 *
 * Q9.4 — EVERY SCRIPT DECLARES ITS ERROR MODE. An entry script (not a library) must
 * declare `set -euo pipefail` (POSIX sh: `set -eu`, it has no pipefail), or a weaker mode
 * whose REASON stands on the same line as a trailing comment (the shared reason validator:
 * at least 6 words, no "todo"/"later"). The FIRST `set` that touches errexit / nounset /
 * pipefail AT THE TOP LEVEL is the declaration (`set -C`, `set -x`, `set -- args` are not; a
 * `set` inside a function body, a block or a subshell may never run). A LIBRARY — no
 * shebang, or sourced by another corpus script — inherits its caller's mode and must NOT
 * set one (that would silently change the script that sources it). Budget: ZERO — every
 * entry script declares today, so there is no list to shrink.
 *
 * HERMETIC: git ls-files (the corpus's one walk, which also yields the drill files), file
 * reads, @babel/parser. No database, no child process.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import { thinReasonProblem } from '../../scripts/lib/reason_validator.ts';
import {
	declaredErrorMode,
	isFullErrorMode,
	libraryPaths,
	liveStateReplacements,
	resolveSources,
	type ShellScript,
	sourceResolution,
	trackedPaths,
	trackedShellScripts,
} from '../../scripts/lib/shell_corpus.ts';

const ROOT = join(import.meta.dir, '..', '..');
const CENSUS_REL = 'engineering/shell_drill_census.json';
const REASON_MIN_WORDS = 8;
const MODE_REASON_MIN_WORDS = 6;

const CORPUS: ShellScript[] = trackedShellScripts(ROOT);
const SOURCES = sourceResolution(ROOT, CORPUS);
const LIBRARIES = libraryPaths(CORPUS, SOURCES);
const source = (path: string) => readFileSync(join(ROOT, path), 'utf8');

// ── Q9.3: the drill census, read from the drill files' AST ───────────────────

const PRIMITIVES = ['failNth', 'killAfter', 'signalAfter', 'enospc'] as const;

type Node = { type: string; [key: string]: unknown };

function walk(node: unknown, visit: (node: Node) => void): void {
	if (node === null || typeof node !== 'object') return;
	if (Array.isArray(node)) {
		for (const child of node) walk(child, visit);
		return;
	}
	const typed = node as Node;
	if (typeof typed.type !== 'string') return;
	visit(typed);
	for (const [key, value] of Object.entries(typed)) {
		if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra') continue;
		walk(value, visit);
	}
}

function calleeName(node: Node): string | null {
	const callee = node.callee as Node | undefined;
	if (callee === undefined) return null;
	if (callee.type === 'Identifier') return callee.name as string;
	return null;
}

function callsAny(body: unknown, names: ReadonlySet<string>): boolean {
	let found = false;
	walk(body, (node) => {
		if (found) return;
		if (node.type === 'CallExpression' || node.type === 'NewExpression') {
			const name = calleeName(node);
			if (name !== null && names.has(name)) found = true;
		}
	});
	return found;
}

interface DrillFileVerdict {
	/** Every subject a ShellDrill in the file names. */
	subjects: string[];
	/** subject → how many CREDITED tests drill it. */
	drilled: Record<string, number>;
}

/** A function's name and body, wherever it is declared in the file. */
function functionBodies(program: unknown): Map<string, unknown> {
	const bodies = new Map<string, unknown>();
	walk(program, (node) => {
		if (node.type === 'FunctionDeclaration' && (node.id as Node | null)?.type === 'Identifier') {
			bodies.set((node.id as Node).name as string, node.body);
		} else if (node.type === 'VariableDeclarator' && (node.id as Node).type === 'Identifier') {
			const init = node.init as Node | null;
			if (init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression') {
				bodies.set((node.id as Node).name as string, init.body);
			}
		}
	});
	return bodies;
}

/** The names, to a fixpoint, of the functions whose body satisfies `holds` or calls one that does. */
function closure(
	bodies: Map<string, unknown>,
	seed: ReadonlySet<string>,
	holds: (body: unknown) => boolean,
): Set<string> {
	const names = new Set(seed);
	for (let changed = true; changed; ) {
		changed = false;
		for (const [name, body] of bodies) {
			if (names.has(name)) continue;
			if (holds(body) || callsAny(body, names)) {
				names.add(name);
				changed = true;
			}
		}
	}
	return names;
}

/** `expect(… x.fired(…) …)`: the test reads whether its injection fired. */
function assertsFired(body: unknown): boolean {
	let found = false;
	walk(body, (node) => {
		if (found || node.type !== 'CallExpression' || calleeName(node) !== 'expect') return;
		walk(node.arguments, (inner) => {
			if (inner.type !== 'CallExpression') return;
			const callee = inner.callee as Node;
			const property = callee.property as Node | undefined;
			if (
				callee.type === 'MemberExpression' &&
				property?.type === 'Identifier' &&
				property.name === 'fired'
			) {
				found = true;
			}
		});
	});
	return found;
}

/**
 * What one test file drills, from its AST. Null when it does not import the harness.
 * A test is CREDITED to a subject when its body (directly, or through the file's helpers it
 * calls, to a fixpoint) does all four: reaches that subject's `new ShellDrill` (constructed,
 * or a binding of one it references), arms an injection, asserts `expectOldOrNewSet`, and
 * asserts `expect(….fired(…))` — a drill whose injection never fired proves nothing. A test
 * under `.skip` / `.if` / `.skipIf` / `.todo` (its own or a describe's) is never credited.
 */
function drillFileVerdict(text: string): DrillFileVerdict | null {
	const ast = parse(text, { sourceType: 'module', plugins: ['typescript'] });
	const locals = new Map<string, string>(); // local name → imported name
	for (const statement of ast.program.body) {
		if (statement.type !== 'ImportDeclaration') continue;
		if (!/(^|\/)helpers\/shell_drill(\.ts)?$/.test(statement.source.value)) continue;
		for (const specifier of statement.specifiers) {
			if (specifier.type !== 'ImportSpecifier') continue;
			const imported =
				specifier.imported.type === 'Identifier'
					? specifier.imported.name
					: specifier.imported.value;
			locals.set(specifier.local.name, imported);
		}
	}
	if (locals.size === 0) return null;
	const localOf = (name: string) =>
		new Set([...locals].filter(([, imported]) => imported === name).map(([local]) => local));

	// Every binding, in its LEXICAL scope (review 2 of Q9.3, 2026-12-20: names were keyed
	// file-globally, so two helpers' same-named `drill` locals credited each other's subject,
	// and `stack.drill` — a member NAME, not a reference — resolved to an unrelated binding).
	const scopes = new Map<Node, Map<string, Binding>>();
	const declare = (scope: Node | undefined, name: string, binding: Binding) => {
		if (scope === undefined) return;
		const names = scopes.get(scope) ?? new Map<string, Binding>();
		scopes.set(scope, names);
		names.set(name, binding);
	};
	const lookup = (name: string, chain: readonly Node[]): Binding | undefined => {
		for (let index = chain.length - 1; index >= 0; index -= 1) {
			const binding = scopes.get(chain[index] as Node)?.get(name);
			if (binding !== undefined) return binding;
		}
		return undefined;
	};
	walkScoped(ast.program, [], (node, chain) => {
		const here = chain.at(-1);
		if (node.type === 'ImportDeclaration') {
			for (const specifier of node.specifiers as Node[])
				declare(here, (specifier.local as Node).name as string, { init: null, chain });
			return true;
		}
		if (node.type === 'VariableDeclarator') {
			const id = node.id as Node;
			if (id.type === 'Identifier')
				declare(here, id.name as string, { init: node.init as Node | null, chain });
			else for (const name of patternNames(id)) declare(here, name, { init: null, chain });
		}
		if (FUNCTIONS.has(node.type)) {
			const outer = chain.slice(0, -1);
			const id = node.id as Node | null | undefined;
			// a declaration names itself in the enclosing scope; an expression's name is its own
			if (node.type === 'FunctionDeclaration' && id?.type === 'Identifier')
				declare(outer.at(-1), id.name as string, { init: node, chain: outer });
			else if (id?.type === 'Identifier') declare(here, id.name as string, { init: null, chain });
			for (const param of node.params as Node[])
				for (const name of patternNames(param)) declare(here, name, { init: null, chain });
		}
		if (node.type === 'CatchClause' && node.param !== null && node.param !== undefined)
			for (const name of patternNames(node.param as Node))
				declare(here, name, { init: null, chain });
		return false;
	});

	const drillClass = localOf('ShellDrill');
	/** The subject a `new ShellDrill({ subject })` names, its value resolved in `chain`. */
	const subjectOf = (node: Node, chain: readonly Node[]): string | null => {
		if (node.type !== 'NewExpression' || !drillClass.has(calleeName(node) ?? '')) return null;
		const options = (node.arguments as Node[])[0];
		if (options?.type !== 'ObjectExpression') return null;
		for (const property of options.properties as Node[]) {
			const key = property.key as Node | undefined;
			if (
				property.type !== 'ObjectProperty' ||
				key?.type !== 'Identifier' ||
				key.name !== 'subject'
			)
				continue;
			const value = property.value as Node;
			if (value.type === 'StringLiteral') return value.value as string;
			if (value.type === 'Identifier') {
				const init = lookup(value.name as string, chain)?.init;
				if (init?.type === 'StringLiteral') return init.value as string;
			}
		}
		return null;
	};
	const subjects = new Set<string>();
	walkScoped(ast.program, [], (node, chain) => {
		const subject = subjectOf(node, chain);
		if (subject !== null) subjects.add(subject);
		return false;
	});

	/**
	 * The subjects code reaches, read in `chain`: a drill it constructs, or a REFERENCE that
	 * resolves (lexically) to a binding — followed into that binding's initialiser (a drill, a
	 * helper function, a call of one) in the initialiser's own scope, once.
	 */
	const reach = (node: unknown, chain: readonly Node[], seen: Set<Node>): Set<string> => {
		const out = new Set<string>();
		walkScoped(node, chain, (child, inner) => {
			const subject = subjectOf(child, inner);
			if (subject !== null) out.add(subject);
			if (child.type !== 'Identifier') return false;
			const binding = lookup(child.name as string, inner);
			const init = binding?.init;
			if (binding === undefined || init === null || init === undefined) return false;
			// what its initialiser reaches (a drill, a helper's body, a call of one), once
			if (!seen.has(init)) {
				seen.add(init);
				for (const reached of reach(init, binding.chain, seen)) out.add(reached);
			}
			return false;
		});
		return out;
	};
	// The injector / verdict / fired() helpers: the file's functions, to a fixpoint.
	const bodies = functionBodies(ast.program);
	const injectors = closure(
		bodies,
		new Set(PRIMITIVES.flatMap((name) => [...localOf(name)])),
		() => false,
	);
	const verdicts = closure(bodies, localOf('expectOldOrNewSet'), () => false);
	const firedReaders = closure(bodies, new Set(), assertsFired);

	const drilled: Record<string, number> = {};
	const visitTests = (node: unknown, chain: readonly Node[], skipped: boolean): void => {
		walkScoped(node, chain, (child, inner) => {
			if (child.type !== 'CallExpression') return false;
			const callee = child.callee as Node;
			const base = baseName(callee);
			if (base !== 'test' && base !== 'it' && base !== 'describe') return false;
			const callback = (child.arguments as Node[]).find((arg) => FUNCTIONS.has(arg.type));
			if (callback === undefined) return false;
			const conditional = skipped || isConditional(callee);
			if (base === 'describe') {
				visitTests(callback, inner, conditional);
				return true;
			}
			if (conditional) return true;
			const body = callback.body;
			const credited =
				callsAny(body, injectors) &&
				callsAny(body, verdicts) &&
				(assertsFired(body) || callsAny(body, firedReaders));
			if (credited) {
				for (const subject of reach(callback, inner, new Set()))
					drilled[subject] = (drilled[subject] ?? 0) + 1;
			}
			return true;
		});
	};
	visitTests(ast.program, [], false);
	return { subjects: [...subjects].sort(), drilled };
}

/** `test`, `test.skip`, `test.if(c)`, `describe.skipIf(c)` → the base name (`test` / `describe`). */
function baseName(callee: Node): string | null {
	if (callee.type === 'Identifier') return callee.name as string;
	if (callee.type === 'MemberExpression') return baseName(callee.object as Node);
	if (callee.type === 'CallExpression') return baseName(callee.callee as Node);
	return null;
}

const CONDITIONAL = new Set(['skip', 'if', 'skipIf', 'todo', 'todoIf', 'failing']);
/** A test or describe that may not run, or whose failure is expected. */
function isConditional(callee: Node): boolean {
	if (callee.type === 'MemberExpression') {
		const property = callee.property as Node;
		if (property.type === 'Identifier' && CONDITIONAL.has(property.name as string)) return true;
		return isConditional(callee.object as Node);
	}
	if (callee.type === 'CallExpression') return isConditional(callee.callee as Node);
	return false;
}

/** A binding: what its name was initialised with (null: a parameter, an import, a pattern), and where. */
interface Binding {
	init: Node | null;
	/** The scope chain its declaration sits in (an initialiser's names resolve there). */
	chain: readonly Node[];
}

const FUNCTIONS = new Set([
	'FunctionDeclaration',
	'FunctionExpression',
	'ArrowFunctionExpression',
	'ObjectMethod',
	'ClassMethod',
]);
const SCOPES = new Set([
	'Program',
	'BlockStatement',
	'StaticBlock',
	'CatchClause',
	'ForStatement',
	'ForInStatement',
	'ForOfStatement',
	'SwitchStatement',
	...FUNCTIONS,
]);

/** The child keys that can hold a REFERENCE (not a declared name, a member/key name, a label or a type). */
function referenceKeys(node: Node): string[] {
	return Object.keys(node).filter((key) => {
		if (
			[
				'loc',
				'start',
				'end',
				'extra',
				'comments',
				'leadingComments',
				'trailingComments',
				'innerComments',
			].includes(key)
		)
			return false;
		if (['typeAnnotation', 'returnType', 'typeParameters', 'typeArguments', 'label'].includes(key))
			return false;
		const computed = node.computed === true;
		if (/MemberExpression$/.test(node.type) && key === 'property' && !computed) return false;
		if (
			['ObjectProperty', 'ObjectMethod', 'ClassProperty', 'ClassMethod'].includes(node.type) &&
			key === 'key' &&
			!computed
		)
			return false;
		if (node.type === 'VariableDeclarator' && key === 'id') return false;
		if (FUNCTIONS.has(node.type) && (key === 'id' || key === 'params')) return false;
		if (node.type === 'CatchClause' && key === 'param') return false;
		return true;
	});
}

/**
 * {@link walk}, carrying the lexical scope chain (each scope node pushes itself) and visiting
 * identifiers only where they can be references. A visitor returning true stops the descent.
 */
function walkScoped(
	node: unknown,
	chain: readonly Node[],
	visit: (node: Node, chain: readonly Node[]) => boolean,
): void {
	if (node === null || typeof node !== 'object') return;
	if (Array.isArray(node)) {
		for (const child of node) walkScoped(child, chain, visit);
		return;
	}
	const typed = node as Node;
	if (typeof typed.type !== 'string') return;
	const inner = SCOPES.has(typed.type) ? [...chain, typed] : chain;
	if (visit(typed, inner)) return;
	for (const key of referenceKeys(typed)) walkScoped(typed[key], inner, visit);
}

/** The names a binding pattern declares (`x`, `{ a, b: c }`, `[d, ...e]`, `f = 1`). */
function patternNames(pattern: Node): string[] {
	switch (pattern.type) {
		case 'Identifier':
			return [pattern.name as string];
		case 'ObjectPattern':
			return (pattern.properties as Node[]).flatMap((property) =>
				patternNames(
					(property.type === 'RestElement' ? property.argument : property.value) as Node,
				),
			);
		case 'ArrayPattern':
			return (pattern.elements as (Node | null)[]).flatMap((element) =>
				element === null ? [] : patternNames(element),
			);
		case 'RestElement':
			return patternNames(pattern.argument as Node);
		case 'AssignmentPattern':
			return patternNames(pattern.left as Node);
		case 'TSParameterProperty':
			return patternNames(pattern.parameter as Node);
		default:
			return [];
	}
}

/**
 * Every tracked test file on disk — a drill lives in one (the corpus's own git walk, no
 * second root). A tracked file deleted in the working tree (a lane mid-change) is skipped,
 * as the shell corpus skips one.
 */
function testFiles(): string[] {
	return trackedPaths(ROOT).filter(
		(path) => path.endsWith('.test.ts') && existsSync(join(ROOT, path)),
	);
}

/** subject → the drill files with at least one qualifying test. */
function drillCoverage(): Map<string, string[]> {
	const coverage = new Map<string, string[]>();
	for (const file of testFiles()) {
		const text = source(file);
		if (!text.includes('shell_drill')) continue;
		const verdict = drillFileVerdict(text);
		if (verdict === null) continue;
		for (const subject of Object.keys(verdict.drilled))
			coverage.set(subject, [...(coverage.get(subject) ?? []), file]);
	}
	return coverage;
}

function mutators(): Map<string, string[]> {
	const out = new Map<string, string[]>();
	for (const script of CORPUS) {
		const found = liveStateReplacements(source(script.path));
		if (found.length > 0)
			out.set(
				script.path,
				found.map((hit) => `${hit.line}: ${hit.command}`),
			);
	}
	return out;
}

const census = JSON.parse(readFileSync(join(ROOT, CENSUS_REL), 'utf8')) as {
	undrilled: Record<string, string>;
	not_live_state: Record<string, string>;
};

/**
 * The census, pinned PATH BY PATH (review 2 of Q9.3, 2026-12-20: a pinned SIZE let a new
 * undrilled mutator replace one that gained its drill, with no visible edit). It only
 * SHRINKS: an entry leaves with the drill that covers it, and its path leaves here in the
 * same change; a NEW entry adds its path here, in the diff, where the owner decision the
 * census requires is visible to review.
 */
const UNDRILLED_PATHS = [
	'deploy/dedalo-code-rollback.sh',
	'deploy/dedalo-db-backup.sh',
	'deploy/dedalo-image-lib.sh',
	'deploy/dedalo-image-updater.sh',
	'deploy/dedalo-media-rules.sh',
	'deploy/dedalo-tls-rotate.sh',
	'deploy/dedalo-tree-backup.sh',
	'install.sh',
	'publication/host_agent/deploy/install.sh',
] as const;

/**
 * Mutators that owe NO drill: their renames touch no installation's live state (a runner's
 * workspace, the developer's own git directory). A permanent exemption, so it is not in the
 * debt list above (which can reach zero) — and pinned the same way.
 */
const NOT_LIVE_STATE_PATHS = ['scripts/ci/link_siblings.sh', 'scripts/hooks/pre-push'] as const;

describe('Q9.3 — every script that replaces live state names an executed drill', () => {
	const live = mutators();
	const coverage = drillCoverage();

	test('the census sees the real tree (anti-vacuity)', () => {
		expect(CORPUS.length).toBeGreaterThanOrEqual(30);
		expect(live.size).toBeGreaterThanOrEqual(10);
		expect([...live.keys()]).toContain('deploy/dedalo-image-update.sh');
		// the positive controls: the migrated image-update drill and the harness's own fixture
		expect(coverage.get('deploy/dedalo-image-update.sh')).toContain(
			'test/unit/image_update_script_native.test.ts',
		);
		expect(coverage.get('test/fixtures/shell_drill/swap_pair.sh')).toContain(
			'test/unit/shell_drill_native.test.ts',
		);
	});

	test('every mutator is drilled, or listed with a reason; every listed entry is still owed', () => {
		const uncovered = [...live.keys()].filter(
			(path) =>
				!coverage.has(path) && !(path in census.undrilled) && !(path in census.not_live_state),
		);
		expect(
			uncovered.map((path) => `${path} — ${live.get(path)?.join(' | ')}`),
			'these scripts replace live state with no drill: write one (test/helpers/shell_drill.ts — an injected failure + expectOldOrNewSet), not a census entry',
		).toEqual([]);
		const listed = [...Object.keys(census.undrilled), ...Object.keys(census.not_live_state)];
		const stale = listed.filter(
			(path) => coverage.has(path) || !live.has(path) || !existsSync(join(ROOT, path)),
		);
		expect(stale, `stale entries in ${CENSUS_REL} — remove them (the list only shrinks)`).toEqual(
			[],
		);
		expect(
			Object.keys(census.undrilled).sort(),
			`${CENSUS_REL} \`undrilled\` must equal UNDRILLED_PATHS — a drilled entry leaves both; a new one is added to both, in the diff (an owner decision)`,
		).toEqual([...UNDRILLED_PATHS]);
		expect(
			Object.keys(census.not_live_state).sort(),
			`${CENSUS_REL} \`not_live_state\` must equal NOT_LIVE_STATE_PATHS`,
		).toEqual([...NOT_LIVE_STATE_PATHS]);
		const thin = [...Object.entries(census.undrilled), ...Object.entries(census.not_live_state)]
			.map(([path, reason]) => [path, thinReasonProblem(reason, REASON_MIN_WORDS)] as const)
			.filter(([, problem]) => problem !== null);
		expect(thin).toEqual([]);
	});

	test('every drill subject is a tracked shell script (a typo drills nothing)', () => {
		const corpus = new Set(CORPUS.map((script) => script.path));
		expect([...coverage.keys()].filter((subject) => !corpus.has(subject))).toEqual([]);
	});

	test('the lexer: a rename is a COMMAND, never a comment, a string, a heredoc line or an argument', () => {
		const planted = [
			'#!/bin/sh',
			'# mv a b in a comment',
			'echo "mv a b in a string"',
			"cat <<'EOF'",
			'mv inside a heredoc body',
			'EOF',
			'systemd-run --wait mv /a /b',
			'ln -s target link',
			'if ! mv -f "$tmp" "$live"; then exit 1; fi',
			'x=$(mv a b)',
			'ln -sfn "$stamp" latest',
			'cmd && rename .new "" ./*.new',
		].join('\n');
		expect(liveStateReplacements(planted).map((hit) => hit.line)).toEqual([9, 10, 11, 12]);
	});

	test('the AST reader, on planted drill files', () => {
		const header = `import { ShellDrill, killAfter as kill, expectOldOrNewSet } from '../helpers/shell_drill.ts';\nconst SUBJECT = 'deploy/x.sh';\n`;
		const verdict = 'expectOldOrNewSet({}, { old: {}, new: {} });';
		const fired = "expect(d.fired('k')).toBe(true);";
		const good = `${header}test('a', () => { const d = new ShellDrill({ subject: SUBJECT }); d.inject(kill('mv', { id: 'k' })); ${verdict} ${fired} });`;
		expect(drillFileVerdict(good)).toEqual({
			subjects: ['deploy/x.sh'],
			drilled: { 'deploy/x.sh': 1 },
		});
		// each of the three is required: no verdict, no injection, no fired() read
		const noVerdict = `${header}test('a', () => { const d = new ShellDrill({ subject: SUBJECT }); d.inject(kill('mv')); ${fired} });`;
		const noInjection = `${header}test('a', () => { const d = new ShellDrill({ subject: SUBJECT }); ${verdict} ${fired} });`;
		const noFired = `${header}test('a', () => { const d = new ShellDrill({ subject: SUBJECT }); d.inject(kill('mv')); ${verdict} });`;
		for (const planted of [noVerdict, noInjection, noFired]) {
			expect(drillFileVerdict(planted)?.drilled).toEqual({});
		}
		// a skipped or conditional test (its own, or its describe's) is never credited
		for (const wrap of ['test.skip', "test.if(process.platform === 'linux')", 'test.todo']) {
			const planted = `${header}${wrap}('a', () => { const d = new ShellDrill({ subject: SUBJECT }); d.inject(kill('mv')); ${verdict} ${fired} });`;
			expect(drillFileVerdict(planted)?.drilled, wrap).toEqual({});
		}
		const skippedDescribe = `${header}describe.skipIf(true)('x', () => { test('a', () => { const d = new ShellDrill({ subject: SUBJECT }); d.inject(kill('mv')); ${verdict} ${fired} }); });`;
		expect(drillFileVerdict(skippedDescribe)?.drilled).toEqual({});
		// helpers count, to a fixpoint: a builder that calls a primitive, a stack helper that
		// constructs the drill, a module binding of a drill, a helper that reads fired()
		const helpers = `${header}const KILL = (p: string) => kill('mv', { match: { lastArg: p } });\nconst KILL2 = () => KILL('x');\nconst DRILL = new ShellDrill({ subject: 'deploy/bound.sh' });\nfunction stack() { return new ShellDrill({ subject: 'deploy/made.sh' }); }\nfunction reached(d: ShellDrill) { expect(d.fired('x')).toBe(true); }\ntest('a', () => { const d = stack(); d.inject(KILL2()); ${verdict} reached(d); });\ntest('b', () => { DRILL.inject(KILL2()); ${verdict} expect(DRILL.fired('x')).toBe(true); });`;
		expect(drillFileVerdict(helpers)).toEqual({
			subjects: ['deploy/bound.sh', 'deploy/made.sh'],
			drilled: { 'deploy/made.sh': 1, 'deploy/bound.sh': 1 },
		});
		// only the subject a credited test reaches is credited, not every drill in the file
		const twoSubjects = `${header}const OTHER = new ShellDrill({ subject: 'deploy/other.sh' });\ntest('a', () => { const d = new ShellDrill({ subject: SUBJECT }); d.inject(kill('mv')); ${verdict} ${fired} });\ntest('b', () => { OTHER.run([]); });`;
		expect(drillFileVerdict(twoSubjects)?.drilled).toEqual({ 'deploy/x.sh': 1 });
		// bindings resolve LEXICALLY: two helpers' same-named `drill` locals, and a member NAME
		// (`stack.drill`) that is no reference — only the subject the credited test reaches counts
		const sameNames = `${header}function sceneA() { const drill = new ShellDrill({ subject: 'deploy/a.sh' }); return { drill }; }\nfunction sceneB() { const drill = new ShellDrill({ subject: 'deploy/b.sh' }); return { drill }; }\ntest('a', () => { const stack = sceneA(); stack.drill.inject(kill('mv')); ${verdict} expect(stack.drill.fired('k')).toBe(true); });\ntest('b', () => { const stack = sceneB(); stack.drill.run([]); });`;
		expect(drillFileVerdict(sameNames)?.drilled).toEqual({ 'deploy/a.sh': 1 });
		// …and an inner binding shadows an outer one of the same name
		const shadowed = `${header}const d = new ShellDrill({ subject: 'deploy/outer.sh' });\ntest('a', () => { const d = new ShellDrill({ subject: SUBJECT }); d.inject(kill('mv')); ${verdict} ${fired} });`;
		expect(drillFileVerdict(shadowed)?.drilled).toEqual({ 'deploy/x.sh': 1 });
		// a same-named function NOT imported from the harness is not a primitive
		const impostor = `import { ShellDrill, expectOldOrNewSet } from '../helpers/shell_drill.ts';\nconst killAfter = () => 1;\ntest('a', () => { const d = new ShellDrill({ subject: 'deploy/x.sh' }); killAfter(); ${verdict} ${fired} });`;
		expect(drillFileVerdict(impostor)?.drilled).toEqual({});
		expect(drillFileVerdict(`import { x } from './other.ts';\n`)).toBeNull();
	});
});

// ── Q9.4: the declared error mode ─────────────────────────────────────────────

function modeProblem(
	path: string,
	text: string,
	dialect: ShellScript['dialect'],
	library: boolean,
): string | null {
	const mode = declaredErrorMode(text);
	if (library) {
		return mode === null
			? null
			: `${path}:${mode.line}: a sourced library sets the error mode of every script that sources it`;
	}
	if (mode === null)
		return `${path}: declares no error mode (set -euo pipefail, or a weaker mode with its reason)`;
	if (isFullErrorMode(mode, dialect)) return null;
	const problem = thinReasonProblem(mode.reason ?? '', MODE_REASON_MIN_WORDS);
	return problem === null
		? null
		: `${path}:${mode.line}: a weaker error mode needs its reason on the same line (${problem})`;
}

describe('Q9.4 — every script declares its error mode', () => {
	test('every entry script: full mode, or a weaker one with its reason; no library sets one', () => {
		const entries = CORPUS.filter((script) => !LIBRARIES.has(script.path));
		// anti-vacuity: the libraries are found by derivation (no shebang, or sourced)
		expect([...LIBRARIES].sort()).toEqual(
			expect.arrayContaining([
				'deploy/dedalo-image-lib.sh',
				'scripts/ci/hosted_env.sh',
				'scripts/ci/test_order.sh',
			]),
		);
		expect(entries.length).toBeGreaterThanOrEqual(25);
		// a library is the PATH a source command loads, resolved exactly — never a basename
		expect(
			SOURCES.unresolved,
			'source commands whose target is not named exactly (a library would be guessed)',
		).toEqual([]);
		expect(SOURCES.sourced.size).toBeGreaterThanOrEqual(4);
		const problems = CORPUS.map((script) =>
			modeProblem(script.path, source(script.path), script.dialect, LIBRARIES.has(script.path)),
		).filter((problem) => problem !== null);
		expect(problems).toEqual([]);
	});

	test('a source resolves to ONE path: same-named scripts elsewhere are not libraries', () => {
		const corpus = new Set(['install.sh', 'a/install.sh', 'b/install.sh', 'b/lib.sh', 'lib.sh']);
		const directive = resolveSources(
			'b/run.sh',
			'#!/bin/sh\n# shellcheck source=a/install.sh\n. "$(dirname "$0")/../a/install.sh" --lib\n',
			corpus,
		);
		expect(directive).toEqual({ sourced: ['a/install.sh'], unresolved: [] });
		// a literal beside the script, a literal from the root, an absolute path (no library)
		expect(
			resolveSources('a/run.sh', '#!/bin/sh\n. b/lib.sh\n. /etc/os-release\n', corpus),
		).toEqual({ sourced: ['b/lib.sh'], unresolved: [] });
		// ambiguous (beside AND from the root), computed without a directive, or naming nothing: red
		const red = resolveSources(
			'b/run.sh',
			'#!/bin/sh\n. lib.sh\n. "$dir/install.sh"\n. nowhere.sh\n# shellcheck source=c/gone.sh\n. "$x"\n',
			corpus,
		);
		expect(red.sourced).toEqual([]);
		expect(red.unresolved.map((line) => line.split(':')[1])).toEqual(['2', '3', '4', '6']);
	});

	test('the reader, on planted scripts', () => {
		const judge = (text: string, dialect: ShellScript['dialect'] = 'bash', library = false) =>
			modeProblem('x', text, dialect, library);
		expect(judge('#!/bin/bash\nset -euo pipefail\n')).toBeNull();
		expect(judge('#!/bin/bash\nset -e -u -o pipefail\n')).toBeNull();
		expect(judge('#!/bin/bash\nset -o errexit -o nounset -o pipefail\n')).toBeNull();
		expect(judge('#!/bin/sh\nset -eu\n', 'sh')).toBeNull();
		// bash without pipefail is weaker: it needs its reason
		expect(judge('#!/bin/bash\nset -eu\n')).toContain('needs its reason');
		expect(judge('#!/bin/sh\nset -u\n', 'sh')).toContain('needs its reason');
		expect(judge('#!/bin/sh\nset -u # no -e\n', 'sh')).toContain('needs its reason');
		expect(judge('#!/bin/sh\nset -u # todo add errexit to this script some day\n', 'sh')).toContain(
			'needs its reason',
		);
		expect(
			judge('#!/bin/sh\nset -u # no -e: it must outlive the child it runs\n', 'sh'),
		).toBeNull();
		// the reason is on the SAME line: a comment above does not count
		expect(
			judge('#!/bin/sh\n# no -e: it must outlive the child it runs\nset -u\n', 'sh'),
		).toContain('needs its reason');
		// not a mode: positional resets and other options; a mode later in the file still counts
		expect(judge('#!/bin/bash\nset -- a b\nset -C\nset -x\n')).toContain('declares no error mode');
		expect(judge('#!/bin/bash\nf() { :; }\nset -euo pipefail\n')).toBeNull();
		// only a TOP-LEVEL set declares: one in a function body, a block or a subshell may never run
		expect(judge('#!/bin/bash\nf() { set -euo pipefail; }\necho run\n')).toContain(
			'declares no error mode',
		);
		expect(judge('#!/bin/bash\nf()\n{\n\tset -euo pipefail\n}\n')).toContain(
			'declares no error mode',
		);
		expect(judge('#!/bin/bash\nif [ -n "$X" ]; then set -euo pipefail; fi\n')).toContain(
			'declares no error mode',
		);
		expect(judge('#!/bin/bash\n( set -euo pipefail )\n')).toContain('declares no error mode');
		expect(judge('#!/bin/bash\nx=$(set -e; echo)\nset -euo pipefail\n')).toBeNull();
		expect(judge('#!/bin/bash\ncase "$1" in a) set -e ;; esac\nset -euo pipefail\n')).toBeNull();
		expect(judge('#!/bin/bash\necho "set -u"\n')).toContain('declares no error mode');
		// a library inherits; setting one is the violation
		expect(judge('# shellcheck shell=bash\nf() { :; }\n', 'bash', true)).toBeNull();
		expect(judge('# shellcheck shell=bash\nset -e\n', 'bash', true)).toContain('sourced library');
	});
});
