/**
 * THE POSTGRES FACADE (plan Q3.8, 2026-12-20).
 *
 * `src/core/db/postgres.ts` was one 2,837-line module (pool, statement policy,
 * transaction runtime, locks, backend cancel). It is split into six modules
 * under `src/core/db/` and stays the ONE door every other module imports:
 *
 *  1. FACADE ONLY — postgres.ts holds re-export statements and comments, nothing
 *     else: no declaration, no import, no side effect; every re-export names one
 *     of the six modules, and each module is re-exported (a dead module = red).
 *  2. NO DIRECT IMPORT — no file but the six modules themselves (the other
 *     src/core/db/ modules included) reaches a sub-module by an import, a
 *     re-export, a dynamic `import()`, an `import('…')` type, a `require()` or a
 *     `mock.module()`. The importers that may are a SHRINK-ONLY list, empty
 *     today; a stale entry is red.
 *  2b. NAMED ONLY AS DECLARED DATA — a file that spells a sub-module path at all
 *     (any string expression — e.g. a child-driver script built from
 *     `repoModule('src/core/db/pool.ts')`) is red unless it is a declared DATA
 *     reader (NAMES_AS_DATA: a gate that reads that source or keys a census on
 *     it), each with its reason, stale rows red. A declared reader still gets
 *     rule 2's load check.
 *  3. LAYERED — each module loads only those BEFORE it in SUB_MODULES (pool →
 *     statement_policy → backend_cancel → tx_runtime → cache_channel → locks), never the facade.
 *
 * HOW A PATH IS READ (canon: the engineering/TRIPWIRES.md row): strings are
 * CONSTANT-FOLDED into a SET of readings — literals, templates, `+`, a path
 * `join`/`resolve`/`normalize`, `new URL(…)`/`.href`, `import.meta.dir` /
 * `__dirname` as the file's own directory; a NAME reads the union of ALL its
 * bindings (declarations, `=`/`??=`/`||=`/`&&=`/`+=`, defaults), solved as a
 * fixpoint first (order-independent; a `P += x` run once reads P's OTHER
 * bindings + x, one in a loop or function feeds itself; a name past 64 distinct
 * readings, or still growing 16 rounds past the name count, is OVERFLOW). A LOAD — `import`, re-export, `import()`, type
 * import, `require`, `import x = require`, `import.meta.require`,
 * `module.require`, `mock.module` — is judged FAIL-CLOSED on every reading of
 * its argument and of every expression and binding inside it; OVERFLOW is a
 * finding. A 2b spelling that overflows is re-read twice — every accumulator run
 * once, AND each multi-reading name as `*` — and judged on both readings. Inside src/core/db/ a join with an
 * unknown base ending in a split module's file is judged a sibling (over-red by
 * design). HONEST LIMIT: a value that arrives only through a parameter, a
 * destructure or a function's return value (an array `.join`, a helper) reads
 * `*` — such a module NAME is outside this census.
 *
 * Why: 221 importers, the mock.module seams of the suite and the module-state /
 * sql_confinement / query_tap homes all name the facade; a direct import would
 * fork the seam (a mock of postgres.ts no longer replaces what that importer
 * sees) and pin a layout the split is free to change inside core/db/.
 *
 * Corpus: every tracked file plus the walked engine tree (registered listers —
 * an untracked engine file is judged too), `.ts` only, minus the facade and the
 * six modules (a scope control proves the db peers are IN it). One parse per
 * file; only the findings are kept. Planted controls for each shape.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { parse } from '@babel/parser';
import { type AstNode, literalSpecifier, walkAst } from '../helpers/ast_walk.ts';
import { trackedRepoFiles } from '../helpers/deploy_artifact_corpus.ts';
import { engineSourceFiles } from '../helpers/engine_source_corpus.ts';

const ROOT = resolve(import.meta.dir, '../..');
const DB_DIR = 'src/core/db';
const FACADE = `${DB_DIR}/postgres.ts`;

/** The modules behind the facade (repo-relative), in LAYER ORDER: each loads only those before it. */
const SUB_MODULES: readonly string[] = [
	`${DB_DIR}/pool.ts`,
	`${DB_DIR}/statement_policy.ts`,
	`${DB_DIR}/backend_cancel.ts`,
	`${DB_DIR}/tx_runtime.ts`,
	`${DB_DIR}/cache_channel.ts`,
	`${DB_DIR}/locks.ts`,
];

const SELF = 'test/unit/postgres_facade_tripwire.test.ts';

/**
 * Files that NAME a sub-module path as DATA (rule 2b) — each reads that source
 * or keys a census on it. Naming is free only here; rule 2 still applies.
 */
const NAMES_AS_DATA: Readonly<Record<string, string>> = {
	[SELF]: 'this gate: the module list and its planted controls.',
	'test/unit/catch_disposition_census.test.ts':
		"a dirty-tree fixture: 'src/core/db/pool.ts' is a path string in the refusal's planted dirty list, never loaded.",
	'test/unit/catalog_behaviour_tripwire.test.ts':
		'the catalog key DB_STATEMENT_TIMEOUT_MS is read where it is defined (tx_runtime.ts) — a source census.',
	'test/unit/census_derivation_tripwire.test.ts':
		"a planted module-state key ('core/db/pool.ts:pool') in the walker rule's control.",
	'test/unit/error_taxonomy_tripwire.test.ts':
		'RAISERS: statement_policy.ts raises db.statement_timeout — a source census.',
	'test/unit/mcp_stdio_write_hooks_native.test.ts':
		'the derived slot key of cache_channel.ts startCacheChannel in its WRITE_SIDE list, never loaded.',
	'test/unit/module_state_tripwire.test.ts':
		"the module-state keys of the pool lanes (pool.ts) and the liveness lease (locks.ts), and runDetachedFromTransaction's home (tx_runtime.ts).",
	'test/unit/ops_runtime_pin.test.ts': 'reads pool.ts SOURCE for the TLS / runtime pin.',
	'test/unit/query_tap_tripwire.test.ts':
		'reads the tap call sites in tx_runtime.ts + statement_policy.ts SOURCE.',
	'test/unit/sql_confinement_tripwire.test.ts':
		'T1: pool.ts is the one Bun SQL client construction home (NEW_SQL_ALLOWLIST).',
	'test/unit/ssrf_one_guard_tripwire.test.ts':
		"TRANSPORT_EXEMPT: pool.ts's Bun.SQL sites (a source count).",
	'test/unit/test_db_marker_tripwire.test.ts':
		'POOL_VERDICTS: pool.ts is THE matrix pool (a source census of test-data writers).',
};

/**
 * Files outside the split allowed to import a sub-module directly, each with
 * its reason. SHRINK-ONLY: empty since the split, and it should stay so.
 */
const DIRECT_IMPORTERS: Readonly<Record<string, string>> = {};
const DIRECT_IMPORTERS_CEILING = 0;

/** A census over fewer files than this read a broken lister, not a clean tree. */
const CORPUS_FLOOR = 1500;

const SUB_MODULE_STEMS = SUB_MODULES.map((path) => path.slice(DB_DIR.length + 1, -3)).join('|');

/** An extension Bun resolves to the `.ts` module (`./pool.js` loads pool.ts). */
const EXT = '(?:\\.(?:ts|js|mjs))?';

/** A folded string that spells a sub-module path anywhere inside it (`…core/db/pool`, `.ts`/`.js` or none). */
const SUB_MODULE_SPELLED = new RegExp(`(?:^|[^\\w])core/db/(?:${SUB_MODULE_STEMS})${EXT}(?![\\w])`);

/** Inside src/core/db/: a join whose base is unknown (`*`) ending in a split module's file — judged a SIBLING. */
const UNKNOWN_BASE_SIBLING = /(?:^|\/)\*\/(\w+)(?:\.(?:ts|js|mjs))?$/;

type Reach = { file: string; line: number; specifier: string };
type Bindings = Map<string, AstNode[]>;

function parseProgram(source: string, file: string): AstNode {
	try {
		return parse(source, {
			sourceType: 'module',
			plugins: [['typescript', { dts: file.endsWith('.d.ts') }]],
		}).program as unknown as AstNode;
	} catch (error) {
		// Fail closed: a file the census cannot read could hold the import it looks for.
		throw new Error(`postgres_facade: cannot parse ${file}: ${(error as Error).message}`);
	}
}

function lineOf(node: AstNode): number {
	return (node.loc as { start: { line: number } } | undefined)?.start.line ?? 0;
}

/**
 * The readings a file's names can hold: every `const`/`let`/`var` initializer,
 * every `name = …` / `??=` / `||=` / `&&=` / `+=` assignment, and every default
 * (`name = …` in a parameter or destructuring pattern), any scope — a name is
 * followed to ALL. A value that arrives only through a parameter, a destructure
 * or a function's return reads `*` (the HONEST LIMIT in the header).
 */
/** The `P += x` synthetic binding an `AccumulatorSelf` belongs to (kept off the node: walkers stay finite). */
const ACCUMULATOR_OWNER = new WeakMap<AstNode, AstNode>();

/** A self-feeding `+=` binding → its run-once form (rule 2b's fallback table). */
const ONCE_FORM = new WeakMap<AstNode, AstNode>();

/** Nodes whose body may run more than once: an accumulator inside one feeds itself. */
const REPEATS = new Set([
	'ForStatement',
	'ForInStatement',
	'ForOfStatement',
	'WhileStatement',
	'DoWhileStatement',
	'FunctionDeclaration',
	'FunctionExpression',
	'ArrowFunctionExpression',
	'ObjectMethod',
	'ClassMethod',
	'ClassPrivateMethod',
]);

function fileBindings(program: AstNode): Bindings {
	const bindings: Bindings = new Map();
	const add = (name: string, value: AstNode): void => {
		bindings.set(name, [...(bindings.get(name) ?? []), value]);
	};
	walkAst(program, [], (node, ancestors) => {
		const id = (node.type === 'VariableDeclarator' ? node.id : node.left) as AstNode | undefined;
		if (id?.type !== 'Identifier') return;
		const name = String(id.name);
		if (node.type === 'VariableDeclarator' && node.init) add(name, node.init as AstNode);
		if (node.type === 'AssignmentPattern') add(name, node.right as AstNode);
		if (
			node.type === 'AssignmentExpression' &&
			['=', '??=', '||=', '&&='].includes(String(node.operator))
		) {
			add(name, node.right as AstNode);
		}
		if (node.type === 'AssignmentExpression' && node.operator === '+=') {
			// `P += x` holds P + x. Run ONCE (no loop or function around it), P reads
			// every OTHER binding of P — its own result is not fed back, so a lone
			// accumulator converges. One that may run repeatedly feeds itself: it grows
			// until OVERFLOW (fail closed — what a loop can build is unknown).
			const once = { type: 'BinaryExpression', operator: '+', right: node.right } as AstNode;
			const self = { type: 'AccumulatorSelf', name } as AstNode;
			ACCUMULATOR_OWNER.set(self, once); // off-tree: the synthetic node stays acyclic
			once.left = self;
			if (ancestors.some((ancestor) => REPEATS.has(ancestor.type))) {
				const repeated = { type: 'BinaryExpression', operator: '+', left: id, right: node.right };
				ONCE_FORM.set(repeated as AstNode, once); // rule 2b's fallback reads it once
				add(name, repeated as AstNode);
			} else {
				add(name, once);
			}
		}
	});
	return bindings;
}

/** A path-building call: `join(…)`, `resolve(…)`, `normalize(…)`, `path.join(…)`, `posix.resolve(…)`. */
function isPathCall(node: AstNode): boolean {
	if (node.type !== 'CallExpression') return false;
	const callee = node.callee as AstNode;
	const name =
		callee.type === 'Identifier'
			? String(callee.name)
			: callee.type === 'MemberExpression' && (callee.property as AstNode).type === 'Identifier'
				? String((callee.property as AstNode).name)
				: '';
	if (!['join', 'resolve', 'normalize'].includes(name)) return false;
	// `parts.join('/')` on an array is not a path call; `path.join` / `posix.join` are.
	return (
		callee.type === 'Identifier' ||
		((callee.object as AstNode | undefined)?.type ?? '') === 'Identifier'
	);
}

/** `import.meta.dir` / `import.meta.dirname`. */
function isImportMetaDir(node: AstNode): boolean {
	const property = node.property as AstNode | undefined;
	return (
		node.type === 'MemberExpression' &&
		(node.object as AstNode).type === 'MetaProperty' &&
		property?.type === 'Identifier' &&
		['dir', 'dirname'].includes(String(property.name))
	);
}

/** More readings than this for one expression or name = unjudgeable: OVERFLOW (a load that overflows is a finding). */
const MAX_READINGS = 64;
const OVERFLOW = '<overflow>';
/** Fixpoint rounds past the number of names before a still-growing name is declared OVERFLOW. */
const MAX_ROUNDS = 16;

/** How a name reads while folding — every binding but `exclude` (an accumulator's own). */
type Lookup = (name: string, exclude?: AstNode) => string[];

/**
 * Per-file folding state. The readings of every NAME (per binding) are solved
 * FIRST, as a monotone fixpoint (so the answer cannot depend on walk order or on
 * a cycle cut); expressions are then folded against that table, memoized.
 */
type FoldState = {
	bindings: Bindings;
	names: SolvedNames;
	memo: Map<AstNode, string[]>;
	/** Rule 2b's fallback: the same names with every accumulator read ONCE (solved on demand). */
	once?: SolvedNames;
};

/** Per name: the readings of each binding, or OVERFLOW for the whole name. */
type SolvedNames = Map<string, Map<AstNode, string[]> | typeof OVERFLOW>;

function foldState(bindings: Bindings): FoldState {
	return { bindings, names: solveNames(bindings), memo: new Map() };
}

/** A name with no binding: `__dirname` is the file's own directory, anything else unknown. */
function unboundName(name: string): string[] {
	return [name === '__dirname' ? '.' : '*'];
}

/** A name's readings in a solved table: the union of its bindings but `exclude`; `*` when none. */
function readSolved(names: SolvedNames, name: string, exclude?: AstNode): string[] {
	const solved = names.get(name);
	if (solved === undefined) return unboundName(name);
	if (solved === OVERFLOW) return [OVERFLOW];
	const union = new Set<string>();
	for (const [init, readings] of solved) {
		if (init !== exclude) for (const reading of readings) union.add(reading);
	}
	return union.size === 0 ? ['*'] : [...union];
}

/**
 * The fixpoint: each binding's readings grow until stable. Termination: a name
 * past MAX_READINGS is OVERFLOW (sets only grow), and a name still growing after
 * (names + MAX_ROUNDS) rounds — an acyclic chain of any order has converged by
 * then — is OVERFLOW too (fail closed).
 */
function solveNames(bindings: Bindings): SolvedNames {
	const sets = new Map<string, Map<AstNode, Set<string>> | typeof OVERFLOW>(
		[...bindings].map(([name, inits]) => [name, new Map(inits.map((init) => [init, new Set()]))]),
	);
	const lookup: Lookup = (name, exclude) => {
		const solved = sets.get(name);
		if (solved === undefined) return unboundName(name);
		if (solved === OVERFLOW) return [OVERFLOW];
		const union = new Set<string>();
		for (const [init, readings] of solved) {
			if (init !== exclude) for (const reading of readings) union.add(reading);
		}
		return [...union]; // `[]` = not yet known (a product with it stays empty)
	};
	const round = (): Set<string> => {
		const changed = new Set<string>();
		for (const [name, inits] of bindings) {
			const solved = sets.get(name);
			if (solved === undefined || solved === OVERFLOW) continue;
			for (const init of inits) {
				const set = solved.get(init) as Set<string>;
				for (const reading of foldWith(init, lookup, null)) {
					if (set.has(reading)) continue;
					set.add(reading);
					changed.add(name);
				}
			}
			// DISTINCT readings across the name's bindings (a repeated value counts once).
			const union = new Set([...solved.values()].flatMap((set) => [...set]));
			if (union.size > MAX_READINGS || union.has(OVERFLOW)) sets.set(name, OVERFLOW);
		}
		return changed;
	};
	const cap = bindings.size + MAX_ROUNDS;
	let changed = round();
	for (let rounds = 1; changed.size > 0 && rounds < cap; rounds++) changed = round();
	if (changed.size > 0) {
		for (const name of changed) sets.set(name, OVERFLOW);
		for (let rounds = 0; round().size > 0 && rounds < cap; rounds++);
	}
	return new Map(
		[...sets].map(([name, solved]) => [
			name,
			solved === OVERFLOW
				? OVERFLOW
				: new Map([...solved].map(([init, set]) => [init, set.size === 0 ? ['*'] : [...set]])),
		]),
	);
}

/** Every concatenation of one reading from each part, deduplicated, bounded (OVERFLOW past the bound). */
function product(parts: string[][], separator = ''): string[] {
	let out = [''];
	for (const [index, part] of parts.entries()) {
		const next = new Set<string>();
		for (const prefix of out) {
			for (const reading of part) next.add(index === 0 ? reading : prefix + separator + reading);
			if (next.size > MAX_READINGS) return [OVERFLOW];
		}
		out = [...next];
	}
	return out.some((reading) => reading.includes(OVERFLOW)) ? [OVERFLOW] : out;
}

/** Every string an expression may spell, against the solved name table (memoized). */
function foldAll(node: unknown, state: FoldState): string[] {
	const lookup: Lookup = (name, exclude) => readSolved(state.names, name, exclude);
	return foldWith(node, lookup, state.memo);
}

/**
 * Rule 2b's reading: as foldAll; when that overflows, the UNION of the same fold
 * with every accumulator read ONCE (a loop-built spelling is still seen) and the
 * fold where a name with several readings (or OVERFLOW) reads `*` (an unknown
 * base stays unknown) — a spelling is judged on what it certainly holds, never
 * refused for an accumulator elsewhere in the file.
 */
function spellingReadings(node: AstNode, state: FoldState): string[] {
	const full = foldAll(node, state);
	if (!full.includes(OVERFLOW)) return full;
	// A loop accumulator overflows the full fold: read every accumulator ONCE
	// (what one pass spells is certainly among what the loop spells).
	state.once ??= solveNames(
		new Map(
			[...state.bindings].map(([name, inits]) => [
				name,
				inits.map((init) => ONCE_FORM.get(init) ?? init),
			]),
		),
	);
	const once = state.once;
	const onceReadings = foldWith(node, (name, exclude) => readSolved(once, name, exclude), null);
	const single: Lookup = (name, exclude) => {
		if (!state.names.has(name)) return unboundName(name);
		const readings = readSolved(state.names, name, exclude);
		return readings.length === 1 && readings[0] !== OVERFLOW ? readings : ['*'];
	};
	// BOTH: the run-once readings under-read a loop (0–1 passes), so the `*`
	// reading stays too — an unknown base is still judged (the db sibling over-red).
	const starred = foldWith(node, single, null);
	return [...new Set([...onceReadings.filter((reading) => reading !== OVERFLOW), ...starred])];
}

/**
 * The fold: literals, templates, `+`, path calls (parts joined by `/`),
 * `new URL(x, …)` and its `.href` / `.pathname`, `import.meta.dir` /
 * `__dirname` as `.` (the file's own directory), an identifier as its readings
 * (templates and joins take every combination, bounded); anything else is `*`.
 */
function foldWith(node: unknown, lookup: Lookup, memo: Map<AstNode, string[]> | null): string[] {
	const expression = node as AstNode | undefined;
	if (expression === undefined || expression === null) return ['*'];
	const cached = memo?.get(expression);
	if (cached !== undefined) return cached;
	const readings = foldNode(expression, (child) => foldWith(child, lookup, memo), lookup);
	memo?.set(expression, readings);
	return readings;
}

function foldNode(
	expression: AstNode,
	fold: (child: unknown) => string[],
	lookup: Lookup,
): string[] {
	const literal = literalSpecifier(expression);
	if (literal !== null) return [literal];
	switch (expression.type) {
		case 'TemplateLiteral': {
			const quasis = (expression.quasis as AstNode[]) ?? [];
			const expressions = (expression.expressions as AstNode[]) ?? [];
			const parts = quasis.flatMap((quasi, index) => {
				const cooked = [String((quasi.value as { cooked?: unknown } | undefined)?.cooked ?? '')];
				return index < expressions.length ? [cooked, fold(expressions[index])] : [cooked];
			});
			return product(parts);
		}
		case 'BinaryExpression':
			return expression.operator === '+'
				? product([fold(expression.left), fold(expression.right)])
				: ['*'];
		case 'Identifier':
			return lookup(String(expression.name));
		case 'AccumulatorSelf': // the `P` of a synthetic `P += x` — every OTHER binding of P
			return lookup(String(expression.name), ACCUMULATOR_OWNER.get(expression));
		case 'TSAsExpression':
		case 'TSNonNullExpression':
		case 'TSSatisfiesExpression':
		case 'ParenthesizedExpression':
			return fold(expression.expression);
		case 'MemberExpression': {
			if (isImportMetaDir(expression)) return ['.'];
			// `new URL(x, import.meta.url).href` / `.pathname` spell x.
			const property = expression.property as AstNode;
			const object = expression.object as AstNode;
			return object.type === 'NewExpression' &&
				property.type === 'Identifier' &&
				['href', 'pathname'].includes(String(property.name))
				? fold(object)
				: ['*'];
		}
		case 'NewExpression':
			return (expression.callee as AstNode).type === 'Identifier' &&
				(expression.callee as AstNode).name === 'URL'
				? fold((expression.arguments as AstNode[])[0])
				: ['*'];
		case 'CallExpression':
			return isPathCall(expression)
				? product(
						(expression.arguments as AstNode[]).map((argument) => fold(argument)),
						'/',
					)
				: ['*'];
		default:
			return ['*'];
	}
}

/**
 * Every reading of a LOAD argument — FAIL CLOSED: the readings of the whole, of
 * every expression inside it, and (recursively, each initializer once) of every
 * expression inside every binding of every identifier in it. So
 * `pathToFileURL(join(…)).href`, `import.meta.resolve('…')`, `repoModule('…')`,
 * `c ? a : b`, `String('…')`, a reassigned `let` and a name declared twice each
 * yield the path they hold. OVERFLOW stays in the result: the load is unjudgeable
 * (a finding — fail closed).
 */
function loadCandidates(argument: unknown, state: FoldState): string[] {
	const out = new Set<string>();
	const visited = new Set<AstNode>();
	const collect = (root: unknown): void => {
		walkAst(root, [], (node) => {
			for (const reading of foldAll(node, state)) out.add(reading);
			if (node.type !== 'Identifier') return;
			for (const init of state.bindings.get(String(node.name)) ?? []) {
				if (visited.has(init)) continue;
				visited.add(init);
				collect(init);
			}
		});
	};
	collect(argument);
	out.delete('*');
	return [...out];
}

/** Collapse `//` and resolve `.`/`..` where the prefix allows — `*` stays an unknown segment. */
function tidy(path: string): string {
	return path.startsWith('.') ? path : normalize(path).replace(/\\/g, '/');
}

const stemOf = (path: string): string => path.replace(/\.(?:ts|js|mjs)$/, '');

/** The split module (facade or one of the six) a reading names, as written in `file`, or null. */
function splitTargetOf(file: string, reading: string): string | null {
	const split = [FACADE, ...SUB_MODULES];
	const match = (candidate: string): string | null =>
		split.find((module) => stemOf(module) === stemOf(candidate)) ?? null;
	if (reading.startsWith('.')) {
		const resolved = match(relative(ROOT, resolve(ROOT, dirname(file), reading)));
		if (resolved !== null) return resolved;
	}
	const named = /(?:^|[^\w])core\/db\/(\w+)(?:\.(?:ts|js|mjs))?(?![\w])/.exec(tidy(reading));
	if (named !== null) return match(`${DB_DIR}/${named[1]}.ts`);
	// Inside core/db/, `join(<unknown>, 'tx_runtime.ts')` is judged a sibling —
	// deliberately over-red: spell a sibling as a literal relative path.
	const sibling = file.startsWith(`${DB_DIR}/`) ? UNKNOWN_BASE_SIBLING.exec(reading) : null;
	return sibling !== null ? match(`${DB_DIR}/${sibling[1]}.ts`) : null;
}

/** Does a LOAD reading name one of the six (not the facade)? */
function namesSubModule(file: string, reading: string): boolean {
	const target = splitTargetOf(file, reading);
	return target !== null && target !== FACADE;
}

/** Does a folded string, written in `file`, SPELL a sub-module path (rule 2b)? */
function spellsSubModule(file: string, text: string): boolean {
	return (
		SUB_MODULE_SPELLED.test(tidy(text)) || (text.startsWith('.') && namesSubModule(file, text))
	);
}

/** The specifier expression of an import-shaped node, or null when the node loads nothing. */
function loadArgument(node: AstNode): unknown {
	if (
		node.type === 'ImportDeclaration' ||
		node.type === 'ExportNamedDeclaration' ||
		node.type === 'ExportAllDeclaration'
	) {
		return node.source ?? null;
	}
	if (node.type === 'ImportExpression') return node.source;
	if (node.type === 'TSImportType') return node.source ?? node.argument ?? null;
	// `import x = require('…')`
	if (node.type === 'TSImportEqualsDeclaration') {
		const reference = node.moduleReference as AstNode;
		return reference.type === 'TSExternalModuleReference' ? reference.expression : null;
	}
	if (node.type !== 'CallExpression') return null;
	const callee = node.callee as AstNode;
	const argument = (node.arguments as AstNode[])[0];
	if (callee.type === 'Import') return argument;
	if (callee.type === 'Identifier' && callee.name === 'require') return argument;
	// `import.meta.require(…)` / `module.require(…)` (a `.resolve` only names a path: its load is judged).
	const member = callee.property as AstNode | undefined;
	const owner = callee.object as AstNode | undefined;
	if (
		callee.type === 'MemberExpression' &&
		member?.type === 'Identifier' &&
		['require'].includes(String(member.name)) &&
		(owner?.type === 'MetaProperty' || (owner?.type === 'Identifier' && owner.name === 'module'))
	) {
		return argument;
	}
	// mock.module(path, …) — Bun's module seam.
	if (
		callee.type === 'MemberExpression' &&
		(callee.property as AstNode).type === 'Identifier' &&
		(callee.property as AstNode).name === 'module' &&
		(callee.object as AstNode).type === 'Identifier' &&
		(callee.object as AstNode).name === 'mock'
	) {
		return argument;
	}
	return null;
}

/** A string-building expression rule 2b folds as a whole (its parts are visited too). */
function isStringExpression(node: AstNode): boolean {
	return (
		literalSpecifier(node) !== null ||
		node.type === 'TemplateLiteral' ||
		(node.type === 'BinaryExpression' && node.operator === '+') ||
		isPathCall(node)
	);
}

type FileFindings = { loads: { line: number; readings: string[] }[]; spellings: Reach[] };

/** ONE parse of a file: every load (all its readings) and every rule-2b spelling. */
function scanFile(file: string, source: string): FileFindings {
	const program = parseProgram(source, file);
	const state = foldState(fileBindings(program));
	const findings: FileFindings = { loads: [], spellings: [] };
	walkAst(program, [], (node) => {
		const argument = loadArgument(node);
		if (argument !== null && argument !== undefined) {
			findings.loads.push({ line: lineOf(node), readings: loadCandidates(argument, state) });
		}
		if (isStringExpression(node)) {
			const text = spellingReadings(node, state).find((reading) => spellsSubModule(file, reading));
			if (text !== undefined) {
				findings.spellings.push({ file, line: lineOf(node), specifier: text.slice(0, 120) });
			}
		}
	});
	return findings;
}

/** Every place `file` loads a sub-module (any reading of the argument names one). */
function subModuleReaches(file: string, source: string): Reach[] {
	return scanFile(file, source).loads.flatMap(({ line, readings }) => {
		const hit = readings.find((reading) => reading === OVERFLOW || namesSubModule(file, reading));
		return hit === undefined ? [] : [{ file, line, specifier: hit }];
	});
}

/** Rule 2b: every string expression in `file` that spells a sub-module path. */
function subModuleSpellings(file: string, source: string): Reach[] {
	// A spelling nested in a larger spelling (a literal inside its template) is one finding.
	const seen = new Set<number>();
	return scanFile(file, source).spellings.filter((spelling) => {
		if (seen.has(spelling.line)) return false;
		seen.add(spelling.line);
		return true;
	});
}

/** Rule 3: the split modules / facade a sub-module loads (any reading) that are not BEFORE it. */
function layerViolations(file: string, source: string): string[] {
	const rank = SUB_MODULES.indexOf(file);
	return scanFile(file, source).loads.flatMap(({ line, readings }) => {
		const targets = new Set(
			readings
				.map((reading) => (reading === OVERFLOW ? OVERFLOW : splitTargetOf(file, reading)))
				.filter((target) => target !== null),
		);
		return [...targets]
			.filter(
				(target) => target === FACADE || target === OVERFLOW || SUB_MODULES.indexOf(target) >= rank,
			)
			.map((target) => `${file}:${line} → ${target}`);
	});
}

/** The corpus: tracked files and the walked engine tree, `.ts`, minus the facade and the six modules. */
function corpus(): string[] {
	const files = new Set<string>([
		...trackedRepoFiles(),
		...engineSourceFiles().map((path) => relative(ROOT, path)),
	]);
	files.add(SELF); // judged before its first commit too
	const split = new Set([FACADE, ...SUB_MODULES]);
	return [...files]
		.filter((file) => file.endsWith('.ts') && !split.has(file))
		.filter((file) => !file.startsWith('node_modules/'))
		.sort();
}

/** One pass over the corpus, keeping only findings (no source, no AST). */
let census: { files: string[]; reaches: Reach[]; spellings: Reach[] } | null = null;
function corpusCensus(): { files: string[]; reaches: Reach[]; spellings: Reach[] } {
	if (census !== null) return census;
	const files = corpus();
	const reaches: Reach[] = [];
	const spellings: Reach[] = [];
	for (const file of files) {
		const source = readFileSync(join(ROOT, file), 'utf8');
		reaches.push(...subModuleReaches(file, source));
		spellings.push(...subModuleSpellings(file, source));
	}
	census = { files, reaches, spellings };
	return census;
}

/**
 * `mock.module` as planted SOURCE TEXT: spelled indirectly so mock_isolation's
 * scanner (it reads `mock.module(` in code) does not take a planted string for a call.
 */
const MOCK_MODULE = ['mock', 'module'].join('.');

describe('postgres.ts is a facade over src/core/db/{pool,statement_policy,backend_cancel,tx_runtime,cache_channel,locks}.ts', () => {
	test('1. the facade holds re-exports of the six modules only, and re-exports each', () => {
		const program = parseProgram(readFileSync(join(ROOT, FACADE), 'utf8'), FACADE);
		const statements = program.body as AstNode[];
		const offenders = statements
			.filter(
				(statement) =>
					statement.type !== 'ExportNamedDeclaration' ||
					statement.declaration != null ||
					statement.source == null,
			)
			.map((statement) => `${statement.type} at line ${lineOf(statement)}`);
		expect(offenders).toEqual([]);
		const targets = statements.map((statement) =>
			relative(ROOT, resolve(ROOT, DB_DIR, literalSpecifier(statement.source) ?? '')),
		);
		expect(targets.filter((target) => !SUB_MODULES.includes(target))).toEqual([]);
		expect([...new Set(targets)].sort()).toEqual([...SUB_MODULES].sort());
	});

	test('scope: the db peers are IN the corpus; only the split itself is out', () => {
		const { files } = corpusCensus();
		expect(files.length).toBeGreaterThan(CORPUS_FLOOR);
		const peers = files.filter((file) => file.startsWith(`${DB_DIR}/`));
		expect(peers).toContain(`${DB_DIR}/matrix_write.ts`);
		expect(peers).toContain(`${DB_DIR}/query_tap.ts`);
		const dbTree = engineSourceFiles()
			.map((path) => relative(ROOT, path))
			.filter((file) => file.startsWith(`${DB_DIR}/`) && file.endsWith('.ts'));
		const excluded = dbTree.filter((file) => !files.includes(file)).sort();
		expect(excluded).toEqual([FACADE, ...SUB_MODULES].sort());
	}, 120_000);

	test('2. nothing but the six modules imports a sub-module (shrink-only list, empty)', () => {
		const { files, reaches } = corpusCensus();
		expect(files.length).toBeGreaterThan(CORPUS_FLOOR);
		const unexpected = reaches.filter((reach) => DIRECT_IMPORTERS[reach.file] === undefined);
		expect(
			unexpected.map((reach) => `${reach.file}:${reach.line} → ${reach.specifier}`),
			`import the facade (${FACADE}), never a module behind it`,
		).toEqual([]);
		// The list stays honest: no stale row, and it never grows.
		const reaching = new Set(reaches.map((reach) => reach.file));
		expect(Object.keys(DIRECT_IMPORTERS).filter((file) => !reaching.has(file))).toEqual([]);
		expect(Object.keys(DIRECT_IMPORTERS).length).toBeLessThanOrEqual(DIRECT_IMPORTERS_CEILING);
	}, 120_000);

	test('2b. a sub-module path is spelled only by a declared data reader', () => {
		const { files, spellings } = corpusCensus();
		expect(files.length).toBeGreaterThan(CORPUS_FLOOR);
		expect(
			spellings
				.filter((spelling) => NAMES_AS_DATA[spelling.file] === undefined)
				.map((spelling) => `${spelling.file}:${spelling.line} → ${spelling.specifier}`),
			'a file that names a module behind the facade must be a declared data reader (NAMES_AS_DATA)',
		).toEqual([]);
		const spelling = new Set(spellings.map((entry) => entry.file));
		expect(spelling.size).toBeGreaterThan(0);
		expect(Object.keys(NAMES_AS_DATA).filter((file) => !spelling.has(file))).toEqual([]);
	}, 120_000);

	test('3. each module loads only the modules before it, never the facade', () => {
		const violations = SUB_MODULES.flatMap((file) =>
			layerViolations(file, readFileSync(join(ROOT, file), 'utf8')),
		);
		expect(SUB_MODULES.length).toBe(6);
		expect(violations).toEqual([]);
	});
});

describe('positive controls: each import shape is seen', () => {
	const reachesIn = (file: string, source: string): number => subModuleReaches(file, source).length;
	const spell = (file: string, source: string): number => subModuleSpellings(file, source).length;

	test('static, re-export, dynamic, require and mock.module forms are red; the facade is green', () => {
		const file = 'src/core/section/zz_planted.ts';
		expect(reachesIn(file, `import { sql } from '../db/tx_runtime.ts';`)).toBe(1);
		expect(reachesIn(file, `import type { PoolLane } from '../db/pool';`)).toBe(1);
		expect(reachesIn(file, `export { withTransaction } from '../db/tx_runtime.ts';`)).toBe(1);
		expect(reachesIn(file, `export * from '../db/locks.ts';`)).toBe(1);
		expect(reachesIn(file, `const m = await import('../db/backend_cancel.ts');`)).toBe(1);
		expect(reachesIn(file, `const m = require('../db/statement_policy.ts');`)).toBe(1);
		expect(reachesIn(file, `import tx = require('../db/tx_runtime.ts');`)).toBe(1);
		expect(reachesIn(file, `const m = import.meta.require('../db/locks.ts');`)).toBe(1);
		expect(reachesIn(file, `const m = module.require('../db/pool');`)).toBe(1);
		expect(reachesIn(file, `type L = import('../db/locks.ts').LockKey;`)).toBe(1);
		expect(reachesIn(file, `import { sql, withTransaction } from '../db/postgres.ts';`)).toBe(0);
		expect(reachesIn(file, `import { pool } from './pool.ts';`)).toBe(0); // a different pool.ts
		expect(reachesIn('src/core/db/zz_peer.ts', `import { sql } from './tx_runtime.ts';`)).toBe(1);
		expect(
			reachesIn('src/core/db/zz_peer.ts', `await import(join(import.meta.dir, 'tx_runtime.ts'));`),
		).toBe(1);
		expect(
			reachesIn('src/core/db/zz_peer.ts', 'await import(`${import.meta.dir}/locks.ts`);'),
		).toBe(1);
		expect(reachesIn('src/core/db/zz_peer.ts', `require(join(__dirname, 'pool'));`)).toBe(1);
	});

	test('a seam on a sub-module is red however its path is built', () => {
		const file = 'test/unit/zz_planted.test.ts';
		expect(reachesIn(file, `${MOCK_MODULE}('../../src/core/db/pool.ts', () => ({}));`)).toBe(1);
		expect(
			reachesIn(file, `${MOCK_MODULE}(join(ROOT, 'src/core/db/tx_runtime.ts'), () => ({}));`),
		).toBe(1);
		expect(
			reachesIn(file, `${MOCK_MODULE}(join(ROOT, 'src', 'core', 'db', 'pool.ts'), () => ({}));`),
		).toBe(1);
		expect(reachesIn(file, `await import(join(ROOT, 'src/core/db', 'locks.ts'));`)).toBe(1);
		expect(
			reachesIn(
				file,
				`await import(join(import.meta.dir, '..', '..', 'src', 'core', 'db', 'pool.ts'));`,
			),
		).toBe(1);
		expect(
			reachesIn(
				file,
				`const DB = '../../src/core/db';\n${MOCK_MODULE}(\`\${DB}/pool.ts\`, () => ({}));`,
			),
		).toBe(1);
		expect(reachesIn(file, `await import('../../src/core/db/' + 'locks.ts');`)).toBe(1);
		expect(
			reachesIn(
				file,
				`const POOL = '../../src/core/db/pool.ts';\nconst real = await import(POOL);\n${MOCK_MODULE}(POOL, () => ({}));`,
			),
		).toBe(2);
		expect(reachesIn(file, 'await import(`${SRC}/core/db/tx_runtime.ts`);')).toBe(1);
		expect(
			reachesIn(file, `await import(new URL('../../src/core/db/locks.ts', import.meta.url).href);`),
		).toBe(1);
		expect(
			reachesIn(file, `await import(new URL('../../src/core/db/locks.ts', import.meta.url));`),
		).toBe(1);
		// Reading the source is not an import; the facade is the door.
		expect(
			reachesIn(file, `const source = readFileSync(join(ROOT, 'src/core/db/pool.ts'), 'utf8');`),
		).toBe(0);
		expect(reachesIn(file, `${MOCK_MODULE}('../../src/core/db/postgres.ts', () => ({}));`)).toBe(0);
		expect(reachesIn(file, `import { sql } from '../../src/core/db/tx_runtime.js';`)).toBe(1);
		expect(reachesIn(file, `${MOCK_MODULE}('../../src/core/db/pool.js', () => ({}));`)).toBe(1);
		expect(reachesIn(file, `await import(c ? '../../src/core/db/tx_runtime.ts' : './x.ts');`)).toBe(
			1,
		);
		expect(reachesIn(file, `await import(String('../../src/core/db/locks.ts'));`)).toBe(1);
		expect(
			reachesIn(
				file,
				`let P = './x.ts';\nP = '../../src/core/db/pool.ts';\n${MOCK_MODULE}(P, () => ({}));`,
			),
		).toBe(1);
		expect(reachesIn(file, `let P;\nP = '../../src/core/db/pool.ts';\nawait import(P);`)).toBe(1);
		expect(
			reachesIn(file, `function g(P = '../../src/core/db/pool.ts') { return import(P); }`),
		).toBe(1);
		expect(
			reachesIn(file, `let P = '../../src/core/db/';\nP += 'locks.ts';\nawait import(P);`),
		).toBe(1);
		expect(reachesIn(file, `await import(join(import.meta.dir, X, 'src/core/db/pool.ts'));`)).toBe(
			1,
		);
	});

	test('a DECLARED data reader still gets the load check, through any wrapper', () => {
		const reader = 'test/unit/module_state_tripwire.test.ts';
		expect(NAMES_AS_DATA[reader]).toBeDefined();
		for (const shape of [
			`${MOCK_MODULE}(pathToFileURL(join(ROOT, 'src/core/db/pool.ts')).href, () => ({}));`,
			`await import(import.meta.resolve('../../src/core/db/pool.ts'));`,
			`${MOCK_MODULE}(repoModule('src/core/db/pool.ts'), () => ({}));`,
			`await import(fileURLToPath(new URL('../../src/core/db/locks.ts', import.meta.url)));`,
			`let P = join(ROOT, 'src/core/db/pool.ts');\nawait import(P);`,
			`const P = pathToFileURL(join(ROOT, 'src', 'core', 'db', 'tx_runtime.ts')).href;\n${MOCK_MODULE}(P, () => ({}));`,
		]) {
			expect({ shape, reaches: reachesIn(reader, shape) }).toEqual({ shape, reaches: 1 });
		}
		expect(
			reachesIn(reader, `const s = readFileSync(join(ROOT, 'src/core/db/pool.ts'), 'utf8');`),
		).toBe(0);
	});

	test('a name declared more than once: every binding is a reading, in either order', () => {
		const file = 'test/unit/zz_planted.test.ts';
		for (const [first, second] of [
			["'x'", "'../../src/core/db'"],
			["'../../src/core/db'", "'x'"],
		]) {
			const scopes = `function b() { const DB = ${first}; }\nfunction a() { const DB = ${second}; `;
			expect(reachesIn(file, `${scopes}return import(\`\${DB}/pool.ts\`); }`)).toBe(1);
			expect(
				reachesIn(file, `${scopes}return ${MOCK_MODULE}(join(DB, 'locks.ts'), () => ({})); }`),
			).toBe(1);
			expect(spell(file, `${scopes}return \`import { pool } from '\${DB}/pool.ts'\`; }`)).toBe(1);
		}
		const pool = `${DB_DIR}/pool.ts`;
		expect(
			layerViolations(pool, `let p = './x.ts';\np = './tx_runtime.ts';\nawait import(p);`),
		).toHaveLength(1);
	});

	test('the fold is bounded: cross-referencing names stay fast, an explosion is a finding', () => {
		const file = 'test/unit/zz_planted.test.ts';
		const scopes = Array.from(
			{ length: 12 },
			(_, index) =>
				`function f${index}() { const dir = name + '/' + path; const name = dir + path; const path = name + dir; return import(path); }`,
		).join('\n');
		const started = performance.now();
		expect(reachesIn(file, scopes)).toBe(0); // pure cycles hold no literal: `*`
		expect(performance.now() - started).toBeLessThan(5_000);
		// 2^7 readings of one load: unjudgeable — refused, not passed.
		const exploding = Array.from(
			{ length: 7 },
			(_, index) => `const p${index} = c ? 'a' : 'b';\nlet q${index} = 'a';\nq${index} = 'b';`,
		).join('\n');
		const path = Array.from({ length: 7 }, (_, index) => `\${q${index}}`).join('/');
		expect(reachesIn(file, `${exploding}\nawait import(\`${path}\`);`)).toBe(1);
		expect(
			layerViolations(`${DB_DIR}/pool.ts`, `${exploding}\nawait import(\`./${path}\`);`),
		).toHaveLength(1);
		// …while a 2b spelling that overflows is re-read on what it certainly holds.
		expect(spell(file, `${exploding}\nconst s = \`${path}/core/db/pool.ts\`;`)).toBe(1);
		expect(spell(file, `${exploding}\nconst s = \`${path}/elsewhere.ts\`;`)).toBe(0);
	});

	test('names are solved order-independently: a self-feeding binding is never cut short', () => {
		const file = 'test/unit/zz_planted.test.ts';
		// An earlier expression warms the fold before the load: still caught.
		expect(
			reachesIn(
				file,
				`let D = '../../src/core/';\nlet E = D + 'db/';\nD = E;\nawait import(D + 'pool.ts');`,
			),
		).toBe(1);
		expect(reachesIn(file, `let P;\nP ??= '../../src/core/db/pool.ts';\nawait import(P);`)).toBe(1);
		expect(
			reachesIn(file, `let P = '';\nP ||= '../../src/core/db/locks.ts';\nawait import(P);`),
		).toBe(1);
		expect(
			reachesIn(file, `let P = 'x';\nP &&= '../../src/core/db/pool.ts';\nawait import(P);`),
		).toBe(1);
		// An accumulator reads base + addition — caught when it spells a module, quiet when not.
		const specifiers = (source: string): string[] =>
			subModuleReaches(file, source).map((reach) => reach.specifier);
		// (Pinned by specifier, not count: a converged fold, never an OVERFLOW.)
		expect(specifiers(`let P = '../../src/core/db/';\nP += 'pool.ts';\nawait import(P);`)).toEqual([
			'../../src/core/db/pool.ts',
		]);
		// A `+=` that may run repeatedly (a loop, a function) feeds itself: OVERFLOW, a
		// finding — one planted shape per REPEATS kind, and the table covers REPEATS exactly.
		const repeated: Record<string, string> = {
			ForStatement: 'for (let i = 0; i < 2; i++) { STEP }',
			ForInStatement: 'for (const k in o) { STEP }',
			ForOfStatement: 'for (const k of xs) { STEP }',
			WhileStatement: 'while (go()) { STEP }',
			DoWhileStatement: 'do { STEP } while (go());',
			FunctionDeclaration: 'function f() { STEP }\nf(); f();',
			FunctionExpression: 'const f = function () { STEP };\nf(); f();',
			ArrowFunctionExpression: '[1, 2].forEach(() => { STEP });',
			ObjectMethod: 'const o = { m() { STEP } };\no.m(); o.m();',
			ClassMethod: 'class C { m() { STEP } }\nnew C().m(); new C().m();',
			ClassPrivateMethod:
				'class C { #m() { STEP } run() { this.#m(); this.#m(); } }\nnew C().run();',
		};
		expect(Object.keys(repeated).sort()).toEqual([...REPEATS].sort());
		for (const [kind, shape] of Object.entries(repeated)) {
			const body = shape.replace('STEP', `P += s; s = 'pool.ts';`);
			expect({
				kind,
				found: specifiers(`let P = '../../src/core/';\nlet s = 'db/';\n${body}\nawait import(P);`),
			}).toEqual({ kind, found: [OVERFLOW] });
		}
		// A db peer's loop-built base is still unknown to 2b (the sibling over-red holds).
		expect(
			spell(
				'src/core/db/zz_peer.ts',
				"let X = 'x';\nlet s = '/y';\nfor (const _ of [0, 1]) { X += s; s = '/../..'; }\nconst t = `./${X}/pool.ts`;",
			),
		).toBe(1);
		// …while rule 2b still reads a loop-built spelling, once.
		expect(
			spell(
				file,
				`let P = 'src/core/db/';\nfor (const _ of [0]) P += 'pool.ts';\nconst s = join(ROOT, P);`,
			),
		).toBe(1);
		expect(reachesIn(file, `let P = '../helpers/x';\nP += '.ts';\nawait import(P);`)).toBe(0);
		// A name past 64 readings is OVERFLOW: a load through it is a finding.
		const many = Array.from({ length: 65 }, (_, index) => `P = 'a${index}';`).join('\n');
		expect(reachesIn(file, `let P;\n${many}\nawait import(P);`)).toBe(1);
		// …counted as DISTINCT readings: 65 identical bindings are one reading.
		const same = Array.from({ length: 65 }, () => `P = '../helpers/x.ts';`).join('\n');
		expect(reachesIn(file, `let P;\n${same}\nawait import(P);`)).toBe(0);
		// A long acyclic chain declared in reverse converges (no round cap cuts it short).
		const chain = Array.from(
			{ length: 40 },
			(_, index) => `a${index + 1} = a${index + 2} + '';`,
		).join('\n');
		const names = Array.from({ length: 41 }, (_, index) => `a${index + 1}`).join(', ');
		const reverse = `let ${names};\n${chain}\na41 = '../../src/core/db/';`;
		expect(specifiers(`${reverse}\nawait import(a1 + 'pool.ts');`)).toEqual([
			'../../src/core/db/pool.ts',
		]);
		expect(spell(file, `${reverse}\nconst s = a1 + 'pool.ts';`)).toBe(1);
		expect(
			reachesIn(
				file,
				`const DB = '../../src/core/db';\nawait import(\`\${DB satisfies string}/pool.ts\`);`,
			),
		).toBe(1);
		// An accumulator elsewhere in the file does not make an unrelated load a finding.
		expect(
			reachesIn(
				file,
				`let out = '';\nfor (const x of xs) out += x;\nawait import('../helpers/x.ts');`,
			),
		).toBe(0);
	});

	test('a db peer: the ESM sibling idiom is a load (unknown base, over-red by design)', () => {
		const peer = 'src/core/db/zz_peer.ts';
		expect(
			reachesIn(
				peer,
				`const HERE = dirname(fileURLToPath(import.meta.url));\nawait import(join(HERE, 'tx_runtime.ts'));`,
			),
		).toBe(1);
		expect(
			reachesIn(peer, `await import(fileURLToPath(new URL('./locks.ts', import.meta.url)));`),
		).toBe(1);
		expect(reachesIn(peer, `await import(join(HERE, 'query_tap.ts'));`)).toBe(0);
		// Outside core/db/ an unknown base is not a sibling of the split.
		expect(reachesIn('src/core/section/zz.ts', `await import(join(HERE, 'tx_runtime.ts'));`)).toBe(
			0,
		);
	});

	test('2b: any spelling outside a declared reader is seen; the facade is not a sub-module', () => {
		const file = 'test/unit/zz_planted.test.ts';
		expect(
			spell(file, "const driver = `import { pool } from ${repoModule('src/core/db/pool.ts')};`;"),
		).toBe(1);
		expect(spell(file, "const key = 'core/db/locks.ts:livenessLease';")).toBe(1);
		expect(spell('src/core/section/zz.ts', "const p = '../db/backend_cancel.ts';")).toBe(1);
		expect(spell(file, "const p = join(ROOT, 'src', 'core', 'db', 'tx_runtime.ts');")).toBe(1);
		expect(spell(file, "const DB = 'src/core/db';\nconst p = `${DB}/statement_policy.ts`;")).toBe(
			1,
		);
		expect(spell(file, "const p = 'src/core/db/postgres.ts';")).toBe(0);
		expect(spell(file, "const p = 'src/core/db/pool_stats.ts';")).toBe(0);
		expect(spell(file, "const parts = ['src', 'core', 'db', 'pool.ts'].join('/');")).toBe(0); // the honest limit
	});

	test('3: a load below or beside the layer, or of the facade, is red however spelled', () => {
		const at = (module: string): string => `${DB_DIR}/${module}.ts`;
		expect(layerViolations(at('pool'), `import { sql } from './tx_runtime.ts';`)).toHaveLength(1);
		expect(layerViolations(at('pool'), `import { sql } from './tx_runtime';`)).toHaveLength(1);
		expect(
			layerViolations(at('statement_policy'), `const m = await import('./backend_cancel.ts');`),
		).toHaveLength(1);
		expect(layerViolations(at('locks'), `import { sql } from './postgres.ts';`)).toHaveLength(1);
		expect(layerViolations(at('locks'), `import { sql } from './postgres';`)).toHaveLength(1);
		expect(
			layerViolations(at('pool'), `await import(join(import.meta.dir, 'tx_runtime.ts'));`),
		).toHaveLength(1);
		expect(
			layerViolations(at('pool'), 'await import(`${import.meta.dir}/locks.ts`);'),
		).toHaveLength(1);
		expect(layerViolations(at('pool'), `import { sql } from './tx_runtime.js';`)).toHaveLength(1);
		expect(
			layerViolations(at('pool'), `let p = './tx_runtime.ts';\nawait import(p);`),
		).toHaveLength(1);
		expect(
			layerViolations(at('pool'), `await import(c ? './tx_runtime.ts' : './x.ts');`),
		).toHaveLength(1);
		expect(layerViolations(at('pool'), `await import(String('./locks.ts'));`)).toHaveLength(1);
		// An unknown base beside a split module's file is judged a sibling (over-red by design).
		expect(layerViolations(at('pool'), `await import(join(DIR, 'tx_runtime.ts'));`)).toHaveLength(
			1,
		);
		expect(layerViolations(at('pool'), `await import(join(tmpdir(), 'locks.ts'));`)).toHaveLength(
			1,
		);
		expect(layerViolations(at('locks'), `import { sql } from './tx_runtime.ts';`)).toEqual([]);
		expect(layerViolations(at('tx_runtime'), `import { x } from './query_tap.ts';`)).toEqual([]);
	});
});
