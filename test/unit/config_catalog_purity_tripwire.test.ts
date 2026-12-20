/**
 * CONFIG CATALOG PURITY (plan Q3.10, 2026-12-20).
 *
 * The config catalog (`src/config/catalog/**`) is the census of every DEDALO_*
 * key: types, defaults, docs. It is read at import by the typed readers, the
 * renderer of `install/sample.env`, the docs generator and the runtime-path
 * census — and a refused install's preflight evaluates its defaults — so it
 * must be DATA plus read-only probes. It used to hold the sticky
 * `legacy_dir_fallback` writer (`writeFileSync` + `mkdirSync` into
 * ts_state.json) inside `catalog/media.ts`, and to export the boot-time record
 * call; both moved out (`src/config/legacy_dir_default.ts`,
 * `config.ts recordOntologyDataIoDefault`).
 *
 * Four legs. A–C read the AST (bindings, not spellings); D measures the outcome.
 *
 *  A. DIRECT — no catalog file binds a filesystem WRITE. An `fs` module
 *     (`node:fs`, `fs`, `node:fs/promises`, `fs/promises`) may be imported only
 *     by NAMED value specifiers from a read allowlist; a namespace or default
 *     import, a re-export, a `require`/`import()` of an fs module is refused,
 *     and so is a COMPUTED `import()`/`require()` (it can be neither proven nor
 *     followed), a `require` held or forwarded, `import.meta` beyond its
 *     where-am-I members (`import.meta.require` loads) and code built from a
 *     string (`eval`, `Function`, `constructor` as any name or string,
 *     `Reflect`). A member key computed at RUNTIME (`x[a + b]`) is outside
 *     any AST scan: leg D's outcome is the backstop there. `process` may be read only for `env` and `platform` (so
 *     `process.getBuiltinModule`, a load without an import, is refused, however
 *     reached), and the global object (`globalThis`, `global`, `self`,
 *     `window`) not at all — it reaches every global without naming it.
 *     Every OTHER bare module must be on a read-safe allowlist (today:
 *     `node:path`) — so `bun`, `bun:sqlite`, `node:child_process` or any package
 *     is refused by default. The global `Bun` may be read only for its
 *     read-safe members (`semver`, `version`, `revision`): `Bun.write`,
 *     `Bun.file` (a handle that can be written later), `Bun.spawn`, `Bun.$` and
 *     a destructured `Bun` are refused.
 *
 *  B. REACHABLE — the same rule over the catalog's static value-import closure
 *     (imports, re-exports, literal `import()`/`require()`; type-only excluded),
 *     followed through every repo module it reaches. A named WRITE DOOR is the
 *     only exception, and it is a BOUNDARY, not a hole: a closure module may
 *     import from a door only the door's listed non-writing exports (by
 *     binding — a namespace import of a door is refused), and the walk does not
 *     descend into the door. Every door must still be reached (stale = red).
 *
 *  C. THE DOOR'S OWN CONTRACT — a door writes DURABLY: it binds
 *     `writeFileDurably` (core/files/durable.ts: temp sibling, fsync, rename,
 *     directory fsync) and no fs write API other than `mkdirSync`; every use of
 *     those write bindings sits in the door's named recording function(s)
 *     — the first of its RECORDING CHAIN (`recordingChain`, innermost first):
 *     each chain member may be referenced only as a DIRECT CALL directly inside
 *     the next one's top-level declaration — no closure, method, class body or
 *     generator between (and the write
 *     bindings only as direct calls directly inside the first), the last is referenced nowhere in the door and is not
 *     importable by the catalog, so no pure export can reach a write without
 *     a reference out of place (an alias, a holder, a later assignment, a class
 *     field all are references — judged per value reference, no call graph); the door's own relative imports (but the
 *     durable writer) are walked like the catalog's closure — write-free.
 *
 *  D. OUTCOME — every catalog default thunk is EVALUATED (as the sample.env
 *     renderer and the installer's preflight do) with the state file pointed
 *     at a scratch path; the path must not exist afterwards. A positive control
 *     proves the probe sees a write: the recording door creates it.
 *
 * Positive controls plant each refusal shape, a write two hops away, and a
 * catalog import of the door's recording export.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parse } from '@babel/parser';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import { readEnv } from '../../src/config/env.ts';
import { recordLegacyAwareDefaultDir } from '../../src/config/legacy_dir_default.ts';
import {
	type AstNode,
	isNameOnly,
	literalSpecifier,
	nameOf,
	readsProperty,
	TYPE_POSITION,
	walkAst,
} from '../helpers/ast_walk.ts';
import { engineSourceFiles } from '../helpers/engine_source_corpus.ts';
import { removeScratchDir, scratchDir } from '../helpers/scratch_dir.ts';

const ROOT = resolve(import.meta.dir, '../..');
const CATALOG_DIR = join(ROOT, 'src/config/catalog');

/** A catalog that shrank below this is a broken lister, not a purer catalog. */
const CATALOG_FLOOR = 20;

/** Computed defaults evaluated by leg D: fewer means the probe ran on nothing. */
const THUNK_FLOOR = 3;

const FS_MODULES: ReadonlySet<string> = new Set([
	'node:fs',
	'fs',
	'node:fs/promises',
	'fs/promises',
]);

/** fs bindings that cannot change the filesystem. Anything else imported from an fs module is a write. */
const READ_ALLOWLIST: ReadonlySet<string> = new Set([
	'existsSync',
	'readdirSync',
	'readFileSync',
	'statSync',
	'lstatSync',
	'accessSync',
	'realpathSync',
	'readlinkSync',
	'constants',
]);

/** Bare (non-relative, non-fs) modules the catalog closure may import, each with why it writes nothing. */
const BARE_READ_SAFE: Readonly<Record<string, string>> = {
	'node:path': 'path arithmetic only — no I/O',
};

/** Members of the global `Bun` that read the runtime and touch no file. */
const BUN_READ_SAFE: ReadonlySet<string> = new Set(['semver', 'version', 'revision']);

interface WriteDoor {
	reason: string;
	/** The door's exports a closure module may import (values; type imports are free). */
	catalogMayImport: readonly string[];
	/**
	 * The door's RECORDING CHAIN, innermost first: chain[0] is the ONLY function that
	 * may use a write binding (mkdir, the durable writer); each chain[i] may be
	 * referenced ONLY inside chain[i+1]; the last is referenced nowhere in the door
	 * and is not importable by the catalog. Bound per value reference, so an alias, a
	 * holder object, a later assignment or a class field is a reference out of place.
	 */
	recordingChain: readonly string[];
}

/**
 * The fs-writing modules the catalog may REACH — as a boundary, through their
 * non-writing exports only. A config build that must record a decision does it
 * through a door's recording export, called from outside the catalog.
 */
const WRITE_DOORS: Readonly<Record<string, WriteDoor>> = {
	'src/config/legacy_dir_default.ts': {
		reason:
			'the sticky legacy-vs-modern directory decision: the catalog asks the pure question (legacyAwareDefaultDir) and the boot-time consumers in config.ts record it (recordLegacyAwareDefaultDir), so a later config build or the update-time census returns the same answer',
		catalogMayImport: ['legacyAwareDefaultDir'],
		recordingChain: ['recordStickyDecision', 'recordLegacyAwareDefaultDir'],
	},
};

/** What leg C requires of every door: the durable primitive, and no fs write but mkdir. */
const DOOR_DURABLE_WRITER = { module: 'src/core/files/durable.ts', name: 'writeFileDurably' };
const DOOR_FS_WRITES_ALLOWED: ReadonlySet<string> = new Set(['mkdirSync']);

type Finding = { file: string; line: number; what: string };
type Edge = { specifier: string; names: string[]; line: number };
type ParsedModule = { writes: Finding[]; fsWrites: string[]; edges: Edge[] };

function parseSource(source: string, file: string): AstNode {
	try {
		return parse(source, { sourceType: 'module', plugins: ['typescript'] })
			.program as unknown as AstNode;
	} catch (error) {
		throw new Error(`config_catalog_purity: cannot parse ${file}: ${(error as Error).message}`);
	}
}

function lineOf(node: AstNode): number {
	return (node.loc as { start: { line: number } } | undefined)?.start.line ?? 0;
}

function isTypeSpecifier(specifier: AstNode): boolean {
	return specifier.importKind === 'type' || specifier.exportKind === 'type';
}

function isTypeOnlyImport(node: AstNode): boolean {
	if (node.importKind === 'type' || node.exportKind === 'type') return true;
	const specifiers = (node.specifiers as AstNode[] | undefined) ?? [];
	return specifiers.length > 0 && specifiers.every(isTypeSpecifier);
}

/**
 * `require(x)` / `import(x)`: the literal specifier, NON_LITERAL when it is computed
 * (cannot be proven read-only, nor followed — a finding), or null when not a load.
 */
const NON_LITERAL = Symbol('non-literal load');
function loadedSpecifier(node: AstNode): string | typeof NON_LITERAL | null {
	let argument: unknown;
	if (node.type === 'ImportExpression') argument = node.source;
	else if (node.type !== 'CallExpression') return null;
	else {
		const callee = node.callee as AstNode;
		if (callee.type !== 'Import' && !(callee.type === 'Identifier' && callee.name === 'require')) {
			return null;
		}
		argument = (node.arguments as AstNode[])[0];
	}
	return literalSpecifier(argument) ?? NON_LITERAL;
}

/**
 * The global object, under every name: a reference to it reaches `Bun` and every
 * other global without spelling them (`globalThis.Bun`, `const { Bun: B } =
 * globalThis`, `const g = globalThis`). Never read-safe.
 */
const GLOBAL_OBJECTS: ReadonlySet<string> = new Set(['globalThis', 'global', 'self', 'window']);

/** Members of `import.meta` that read where the module is (Bun: dir, path, url…); `require`/`resolve` load. */
const IMPORT_META_READ_SAFE: ReadonlySet<string> = new Set([
	'dir',
	'dirname',
	'path',
	'file',
	'filename',
	'url',
]);

/** Code built from a string escapes every AST rule: refused outright. */
const CODE_FROM_STRING: ReadonlySet<string> = new Set(['eval', 'Function']);

/** Members of `process` the closure may read (measured: the env and the platform). */
const PROCESS_READ_SAFE: ReadonlySet<string> = new Set(['env', 'platform']);

/**
 * A reference to the global object, or to `process` other than a read of a
 * read-safe member — `process.getBuiltinModule('node:fs')` (a load without an
 * import), `const { getBuiltinModule } = process`, `f(process)`. Bound, like
 * `Bun`: destructuring and aliasing are references too.
 */
function unsafeGlobalReference(node: AstNode, ancestors: readonly AstNode[]): string | null {
	if (node.type === 'MetaProperty') {
		if (nameOf(node.meta) !== 'import') return null; // new.target reads nothing
		const parent = ancestors.at(-1);
		const readsSafe =
			(parent?.type === 'MemberExpression' || parent?.type === 'OptionalMemberExpression') &&
			parent.object === node &&
			[...IMPORT_META_READ_SAFE].some((member) => readsProperty(parent as AstNode, member));
		return readsSafe ? null : '`import.meta` beyond where-am-I reads (import.meta.require loads)';
	}
	// `constructor` reaches Function (code from a string) without naming it: refused as ANY
	// name or string — a member read, a destructuring key, `Reflect.get(x, 'constructor')`.
	// A class's own `constructor() {}` declares, it reads nothing.
	if (
		literalSpecifier(node) === 'constructor' &&
		!ancestors.some((ancestor) => TYPE_POSITION.test(ancestor.type))
	) {
		return "the string 'constructor' (reaches Function, code built from a string)";
	}
	if (node.type === 'Identifier' && node.name === 'constructor') {
		const parent = ancestors.at(-1);
		if (parent?.type === 'ClassMethod' && parent.kind === 'constructor' && parent.key === node) {
			return null;
		}
		if (ancestors.some((ancestor) => TYPE_POSITION.test(ancestor.type))) return null;
		return 'a `constructor` read (reaches Function, code built from a string)';
	}
	if (node.type === 'Identifier' && node.name === 'Reflect') {
		const parent = ancestors.at(-1);
		if (!isNameOnly(node, parent) && !ancestors.some((a) => TYPE_POSITION.test(a.type))) {
			return '`Reflect` (reads any member by a computed name)';
		}
	}
	if (node.type !== 'Identifier') return null;
	if (CODE_FROM_STRING.has(node.name as string) || node.name === 'require') {
		const parent = ancestors.at(-1);
		if (isNameOnly(node, parent)) return null;
		if (ancestors.some((ancestor) => TYPE_POSITION.test(ancestor.type))) return null;
		// A direct `require(x)` is judged as a load (loadedSpecifier); any other `require` is an alias.
		if (node.name === 'require' && parent?.type === 'CallExpression' && parent.callee === node) {
			return null;
		}
		return node.name === 'require'
			? '`require` held or forwarded (an aliased load cannot be followed)'
			: `code built from a string (${node.name as string})`;
	}
	const name = node.name as string;
	if (name !== 'process' && !GLOBAL_OBJECTS.has(name)) return null;
	const parent = ancestors.at(-1);
	if (isNameOnly(node, parent)) return null;
	if (ancestors.some((ancestor) => TYPE_POSITION.test(ancestor.type))) return null;
	if (GLOBAL_OBJECTS.has(name)) return `the global object (${name})`;
	const isObjectOf =
		(parent?.type === 'MemberExpression' || parent?.type === 'OptionalMemberExpression') &&
		parent.object === node;
	if (
		isObjectOf &&
		[...PROCESS_READ_SAFE].some((member) => readsProperty(parent as AstNode, member))
	) {
		return null;
	}
	return '`process` beyond its read-safe members (getBuiltinModule loads without an import)';
}

/** The value names a declaration binds from its module ('*' = the whole module). */
function boundNames(node: AstNode): string[] {
	if (node.type === 'ExportAllDeclaration') return ['*'];
	const names: string[] = [];
	for (const specifier of (node.specifiers as AstNode[] | undefined) ?? []) {
		if (isTypeSpecifier(specifier)) continue;
		if (specifier.type === 'ImportSpecifier') names.push(nameOf(specifier.imported));
		else if (specifier.type === 'ExportSpecifier') names.push(nameOf(specifier.local));
		else names.push('*'); // namespace or default: cannot be proven to stop at one binding
	}
	return names;
}

/**
 * A reference to the global `Bun` that is not a read of a read-safe member:
 * `Bun.write`, `Bun.file`, `Bun.spawn`, `Bun.$`, `const { write } = Bun`, `f(Bun)`.
 */
function unsafeBunReference(node: AstNode, ancestors: readonly AstNode[]): boolean {
	if (node.type !== 'Identifier' || node.name !== 'Bun') return false;
	const parent = ancestors.at(-1);
	if (isNameOnly(node, parent)) return false;
	if (ancestors.some((ancestor) => TYPE_POSITION.test(ancestor.type))) return false;
	if (parent?.type === 'ImportSpecifier' || parent?.type === 'ImportNamespaceSpecifier')
		return false;
	const isObjectOf =
		(parent?.type === 'MemberExpression' || parent?.type === 'OptionalMemberExpression') &&
		parent.object === node;
	if (!isObjectOf) return true;
	return ![...BUN_READ_SAFE].some((member) => readsProperty(parent as AstNode, member));
}

/** Judge one module import: its fs writes and the findings it earns. */
function judgeImport(node: AstNode, from: string, file: string, out: ParsedModule): void {
	const line = lineOf(node);
	if (!FS_MODULES.has(from)) {
		if (BARE_READ_SAFE[from] === undefined) {
			out.writes.push({ file, line, what: `bare module '${from}' is not on the read-safe list` });
		}
		return;
	}
	if (node.type === 'ExportAllDeclaration') {
		out.writes.push({ file, line, what: `export * from '${from}'` });
		return;
	}
	for (const specifier of (node.specifiers as AstNode[] | undefined) ?? []) {
		if (isTypeSpecifier(specifier)) continue;
		if (specifier.type !== 'ImportSpecifier') {
			out.writes.push({
				file,
				line,
				what: `${specifier.type} of '${from}' (cannot be proven read-only)`,
			});
			continue;
		}
		const imported = nameOf(specifier.imported);
		if (!READ_ALLOWLIST.has(imported)) {
			out.fsWrites.push(imported);
			out.writes.push({ file, line, what: `'${imported}' from '${from}'` });
		}
	}
}

/** Read one module: its write findings, its fs write bindings, and its value-import edges. */
function readModule(source: string, file: string): ParsedModule {
	const program = parseSource(source, file);
	const out: ParsedModule = { writes: [], fsWrites: [], edges: [] };
	walkAst(program, [], (node, ancestors) => {
		if (
			node.type === 'ImportDeclaration' ||
			node.type === 'ExportNamedDeclaration' ||
			node.type === 'ExportAllDeclaration'
		) {
			const from = literalSpecifier(node.source);
			if (from === null || isTypeOnlyImport(node)) return;
			if (from.startsWith('.'))
				out.edges.push({ specifier: from, names: boundNames(node), line: lineOf(node) });
			else judgeImport(node, from, file, out);
			return;
		}
		const loaded = loadedSpecifier(node);
		if (loaded === NON_LITERAL) {
			out.writes.push({
				file,
				line: lineOf(node),
				what: 'a computed import()/require() (cannot be proven read-only, nor followed)',
			});
			return;
		}
		const global = unsafeGlobalReference(node, ancestors);
		if (global !== null) {
			out.writes.push({ file, line: lineOf(node), what: global });
			return;
		}
		if (loaded !== null) {
			if (loaded.startsWith('.'))
				out.edges.push({ specifier: loaded, names: ['*'], line: lineOf(node) });
			else if (FS_MODULES.has(loaded) || BARE_READ_SAFE[loaded] === undefined) {
				out.writes.push({ file, line: lineOf(node), what: `dynamic load of '${loaded}'` });
			}
			return;
		}
		if (unsafeBunReference(node, ancestors)) {
			out.writes.push({ file, line: lineOf(node), what: 'a Bun API that is not read-safe' });
		}
	});
	return out;
}

const FUNCTION_NODE =
	/^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ObjectMethod|ClassMethod|ClassPrivateMethod)$/;
/**
 * A class body is a boundary like a closure: instance fields and methods run
 * LATER (at `new`, at a call). The walk does not tell those from static members
 * (run at class evaluation); the gate deliberately treats every class member as
 * out of place.
 */
const DEFERRED_BODY = /^ClassBody$/;

/**
 * The name of the TOP-LEVEL function declaration a node sits DIRECTLY in — no
 * function boundary between them — else null. A reference inside a closure (an
 * arrow, a function expression, a method) is not "in" the declaration: the
 * closure can be stored and called later, from anywhere. A class body (a field
 * initializer, a method) is the same kind of boundary, and a GENERATOR
 * declaration runs nothing until iterated, so it holds nothing either.
 */
function directTopLevelFunctionName(ancestors: readonly AstNode[]): string | null {
	for (let index = ancestors.length - 1; index >= 0; index--) {
		const ancestor = ancestors[index] as AstNode;
		if (DEFERRED_BODY.test(ancestor.type)) return null;
		if (!FUNCTION_NODE.test(ancestor.type)) continue;
		if (ancestor.type !== 'FunctionDeclaration' || ancestor.generator === true) return null;
		const parent = ancestors[index - 1];
		const atTop =
			parent?.type === 'Program' ||
			(parent?.type === 'ExportNamedDeclaration' && ancestors[index - 2]?.type === 'Program');
		return atTop ? nameOf(ancestor.id) : null;
	}
	return null; // module scope
}

/**
 * Every use of a WRITE binding in a door (the local names of its fs writes and of
 * the durable writer) outside the door's `writesOnlyIn` functions. A use is any
 * value reference — a call, an alias, a pass as argument — not only a call.
 */
function writeUsesOutside(
	source: string,
	file: string,
	writesOnlyIn: readonly string[],
): Finding[] {
	const program = parseSource(source, file);
	const writeNames = new Set<string>();
	walkAst(program, [], (node) => {
		if (node.type !== 'ImportDeclaration' || isTypeOnlyImport(node)) return;
		const from = literalSpecifier(node.source) ?? '';
		const durable = from.endsWith('/files/durable.ts');
		for (const specifier of (node.specifiers as AstNode[] | undefined) ?? []) {
			if (isTypeSpecifier(specifier) || specifier.type !== 'ImportSpecifier') continue;
			const imported = nameOf(specifier.imported);
			const writes = FS_MODULES.has(from)
				? !READ_ALLOWLIST.has(imported)
				: durable && imported === DOOR_DURABLE_WRITER.name;
			if (writes) writeNames.add(nameOf(specifier.local));
		}
	});
	const findings: Finding[] = [];
	walkAst(program, [], (node, ancestors) => {
		if (node.type !== 'Identifier' || !writeNames.has(node.name as string)) return;
		const parent = ancestors.at(-1);
		if (isNameOnly(node, parent)) return;
		if (parent?.type === 'ImportSpecifier') return;
		if (ancestors.some((ancestor) => TYPE_POSITION.test(ancestor.type))) return;
		const holder = directTopLevelFunctionName(ancestors);
		const directCall = parent?.type === 'CallExpression' && parent.callee === node;
		if (holder === null || !writesOnlyIn.includes(holder) || !directCall) {
			findings.push({
				file,
				line: lineOf(node),
				what: `'${node.name as string}' used${directCall ? '' : ' (not as a direct call)'} in ${holder ?? 'module scope / a closure'}, allowed only as a call directly in ${writesOnlyIn.join(', ')}`,
			});
		}
	});
	return findings;
}

/**
 * Every value reference to a recording-chain member out of its place: chain[i]
 * outside chain[i+1]'s top-level declaration, the last member anywhere (its own
 * declaration name is not a reference).
 */
function chainReferencesOutside(source: string, file: string, chain: readonly string[]): Finding[] {
	const findings: Finding[] = [];
	walkAst(parseSource(source, file), [], (node, ancestors) => {
		if (node.type !== 'Identifier') return;
		const index = chain.indexOf(node.name as string);
		if (index === -1) return;
		const parent = ancestors.at(-1);
		if (isNameOnly(node, parent)) return;
		if (parent?.type === 'FunctionDeclaration' && parent.id === node) return;
		if (ancestors.some((ancestor) => TYPE_POSITION.test(ancestor.type))) return;
		const allowedIn = chain[index + 1];
		const holder = directTopLevelFunctionName(ancestors);
		// In its place (DIRECTLY in the declaration, no closure between), ONLY as a direct call: an assignment, an argument, a return or a
		// property value would let the reference escape into a holder the pure path reads.
		const directCall = parent?.type === 'CallExpression' && parent.callee === node;
		if (allowedIn === undefined || holder !== allowedIn || !directCall) {
			findings.push({
				file,
				line: lineOf(node),
				what: `'${node.name as string}' referenced${directCall ? '' : ' (not as a direct call)'} in ${holder ?? 'module scope'}${allowedIn === undefined ? ' (the last chain member is referenced nowhere in the door)' : `, not in ${allowedIn}`}`,
			});
		}
	});
	return findings;
}

/** A relative specifier resolved to a repo file. */
function resolveEdge(from: string, specifier: string): string {
	const base = resolve(dirname(from), specifier);
	for (const candidate of [base, `${base}.ts`, join(base, 'index.ts')]) {
		if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
	}
	throw new Error(
		`config_catalog_purity: ${relative(ROOT, from)} imports '${specifier}', which resolves to no file`,
	);
}

interface ClosureVerdict {
	/** Every module walked (doors excluded), with its write findings. */
	reached: Map<string, Finding[]>;
	/** Doors the walk stopped at. */
	doorsReached: Set<string>;
	/** Closure imports from a door beyond its non-writing exports. */
	doorViolations: Finding[];
}

/** The catalog's closure, stopping at WRITE_DOORS (a boundary checked by binding). */
function closureOf(
	entries: readonly string[],
	read: (path: string) => string,
	resolveTo: (from: string, specifier: string) => string = resolveEdge,
	doors: Readonly<Record<string, WriteDoor>> = WRITE_DOORS,
): ClosureVerdict {
	const verdict: ClosureVerdict = {
		reached: new Map(),
		doorsReached: new Set(),
		doorViolations: [],
	};
	const queue = [...entries];
	while (queue.length > 0) {
		const path = queue.pop() as string;
		if (verdict.reached.has(path)) continue;
		const file = relative(ROOT, path);
		const module = readModule(read(path), file);
		verdict.reached.set(path, module.writes);
		for (const edge of module.edges) {
			const target = resolveTo(path, edge.specifier);
			const door = doors[relative(ROOT, target)];
			if (door !== undefined) {
				verdict.doorsReached.add(relative(ROOT, target));
				for (const name of edge.names.filter((bound) => !door.catalogMayImport.includes(bound))) {
					verdict.doorViolations.push({
						file,
						line: edge.line,
						what: `imports '${name}' from the write door ${relative(ROOT, target)}`,
					});
				}
				continue;
			}
			if (!verdict.reached.has(target)) queue.push(target);
		}
	}
	return verdict;
}

const fromDisk = (path: string): string => readFileSync(path, 'utf8');
/** The catalog: every engine source under src/config/catalog/ (the registered engine lister owns the walk). */
const CATALOG = engineSourceFiles().filter((path) => path.startsWith(`${CATALOG_DIR}/`));

describe('config catalog purity: no filesystem write in src/config/catalog/**', () => {
	test('the corpus is the catalog, not an empty glob', () => {
		expect(CATALOG.length).toBeGreaterThanOrEqual(CATALOG_FLOOR);
		expect(CATALOG.map((path) => relative(ROOT, path))).toContain('src/config/catalog/media.ts');
	});

	test('A. no catalog file binds an fs write, an unlisted bare module or a writing Bun API', () => {
		const findings = CATALOG.flatMap(
			(path) => readModule(fromDisk(path), relative(ROOT, path)).writes,
		);
		expect(findings).toEqual([]);
	});

	test('B. the closure writes nothing, crosses a WRITE DOOR only by its non-writing exports, and every door is live', () => {
		const verdict = closureOf(CATALOG, fromDisk);
		expect(verdict.reached.size).toBeGreaterThan(CATALOG.length);
		const writers = [...verdict.reached.entries()].flatMap(([, writes]) => writes);
		expect(writers).toEqual([]);
		expect(verdict.doorViolations).toEqual([]);
		expect(Object.keys(WRITE_DOORS).filter((door) => !verdict.doorsReached.has(door))).toEqual([]);
		for (const door of Object.values(WRITE_DOORS)) {
			expect(door.reason.split(/\s+/).length).toBeGreaterThanOrEqual(12);
			expect(door.catalogMayImport.length).toBeGreaterThan(0);
		}
	});

	test('C. every WRITE DOOR writes durably, only in its recording function, over a write-free closure', () => {
		for (const door of Object.keys(WRITE_DOORS)) {
			const path = join(ROOT, door);
			const module = readModule(fromDisk(path), door);
			// Every write finding is a NAMED fs import (no dynamic load, namespace, Bun API,
			// unlisted bare module), and the only one allowed is mkdir.
			expect(module.writes.length).toBe(module.fsWrites.length);
			expect(module.fsWrites.filter((name) => !DOOR_FS_WRITES_ALLOWED.has(name))).toEqual([]);
			const durable = module.edges.filter(
				(edge) =>
					relative(ROOT, resolveEdge(path, edge.specifier)) === DOOR_DURABLE_WRITER.module &&
					edge.names.includes(DOOR_DURABLE_WRITER.name),
			);
			expect(durable.length, `${door} must write through ${DOOR_DURABLE_WRITER.name}`).toBe(1);
			// The writes live in the recording function(s) only: the pure door the catalog
			// imports reaches no write binding (review of 0f91f462e6).
			const chain = WRITE_DOORS[door]?.recordingChain ?? [];
			expect(chain.length).toBeGreaterThan(0);
			expect(writeUsesOutside(fromDisk(path), door, chain.slice(0, 1))).toEqual([]);
			// …and the chain is reached only through itself, its last member by no one in
			// the door and never by the catalog (review of 98f66eada7: a reference rule, not
			// a call graph — an alias or holder is a reference out of place).
			expect(chainReferencesOutside(fromDisk(path), door, chain)).toEqual([]);
			expect(chain.filter((name) => WRITE_DOORS[door]?.catalogMayImport.includes(name))).toEqual(
				[],
			);
			// The door's OWN relative imports (but the durable writer) write nothing either.
			const others = module.edges
				.map((edge) => resolveEdge(path, edge.specifier))
				.filter((target) => relative(ROOT, target) !== DOOR_DURABLE_WRITER.module);
			expect(others.length).toBeGreaterThan(0);
			const closure = closureOf(others, fromDisk);
			expect([...closure.reached.values()].flat()).toEqual([]);
			expect(closure.doorViolations).toEqual([]);
		}
	});

	test('D. evaluating every catalog default writes no file (the state file stays absent)', () => {
		const scratch = scratchDir('config_catalog_purity');
		const statePath = join(scratch, 'ts_state.json');
		const previous = process.env.DEDALO_TS_STATE_PATH;
		let evaluated = 0;
		try {
			process.env.DEDALO_TS_STATE_PATH = statePath;
			const get = (key: string): string => readEnv(key) ?? '';
			for (const [key, entry] of Object.entries(CONFIG_CATALOG)) {
				if (typeof entry.default !== 'function') continue;
				evaluated++;
				try {
					(entry.default as (read: typeof get) => unknown)(get);
				} catch (error) {
					throw new Error(
						`config_catalog_purity: the ${key} default threw: ${(error as Error).message}`,
					);
				}
			}
			expect(evaluated).toBeGreaterThanOrEqual(THUNK_FLOOR);
			expect(existsSync(statePath), 'a catalog default wrote the state file').toBe(false);
			// POSITIVE CONTROL: the same probe sees the recording door's write.
			recordLegacyAwareDefaultDir(
				'ZZ_CATALOG_PURITY_PROBE',
				['zz_absent_legacy'],
				['zz_absent_modern'],
			);
			expect(existsSync(statePath)).toBe(true);
		} finally {
			if (previous === undefined) delete process.env.DEDALO_TS_STATE_PATH;
			else process.env.DEDALO_TS_STATE_PATH = previous;
			removeScratchDir(scratch);
		}
	});
});

describe('positive controls: each refusal shape goes red', () => {
	const writesOf = (source: string): Finding[] => readModule(source, 'planted.ts').writes;

	test('a named fs write import is red; a read import and a type import are green', () => {
		expect(writesOf(`import { writeFileSync } from 'node:fs';`)).toHaveLength(1);
		expect(writesOf(`import { mkdirSync as m } from 'fs';`)).toHaveLength(1);
		expect(writesOf(`import { writeFile } from 'node:fs/promises';`)).toHaveLength(1);
		expect(writesOf(`import { existsSync, readdirSync } from 'node:fs';`)).toEqual([]);
		expect(writesOf(`import type { Stats } from 'node:fs';`)).toEqual([]);
		expect(writesOf(`import { type Dirent, readFileSync } from 'node:fs';`)).toEqual([]);
		expect(writesOf(`import { join } from 'node:path';`)).toEqual([]);
	});

	test('namespace, default, re-export and dynamic loads of fs are red', () => {
		expect(writesOf(`import * as fs from 'node:fs';`)).toHaveLength(1);
		expect(writesOf(`import fs from 'fs';`)).toHaveLength(1);
		expect(writesOf(`export * from 'node:fs';`)).toHaveLength(1);
		expect(writesOf(`export { writeFileSync } from 'node:fs';`)).toHaveLength(1);
		expect(writesOf(`const fs = await import('node:fs');`)).toHaveLength(1);
		expect(writesOf(`const fs = require('fs');`)).toHaveLength(1);
	});

	test('loads that dodge a literal import are red: computed specifiers, aliases, process, the global object, import.meta, eval, .constructor', () => {
		expect(
			writesOf(`const m = 'node:fs'; (await import(m)).writeFileSync('/x', 'y');`),
		).toHaveLength(1);
		expect(writesOf(`const m = './zz.ts'; require(m);`)).toHaveLength(1);
		expect(writesOf(`process.getBuiltinModule('node:fs').writeFileSync('/x', 'y');`)).toHaveLength(
			1,
		);
		expect(writesOf(`process['getBuiltinModule']('fs');`)).toHaveLength(1);
		expect(writesOf(`const { getBuiltinModule } = process;`)).toHaveLength(1);
		expect(writesOf(`await globalThis.Bun.write('/x', 'y');`)).toHaveLength(1);
		expect(writesOf(`await global['Bun'].write('/x', 'y');`)).toHaveLength(1);
		expect(writesOf(`const { Bun: B } = globalThis; await B.write('/x', 'y');`)).toHaveLength(1);
		expect(writesOf(`const g = globalThis; await g.Bun.write('/x', 'y');`)).toHaveLength(1);
		expect(writesOf(`import.meta.require('node:fs').writeFileSync('/x', 'y');`)).toHaveLength(1);
		expect(writesOf(`const meta = import.meta;`)).toHaveLength(1);
		expect(writesOf(`const r = require; r('node:fs');`)).toHaveLength(1);
		expect(writesOf(`require.call(null, 'node:fs');`)).toHaveLength(1);
		expect(writesOf(`eval("process.getBuiltinModule('fs')");`)).toHaveLength(1);
		expect(writesOf(`new Function('return process')();`)).toHaveLength(1);
		expect(writesOf(`(() => 0).constructor('return process')();`)).toHaveLength(1);
		expect(writesOf(`[]['constructor']['constructor']('return 1')();`)).toHaveLength(2);
		expect(writesOf(`const { constructor: F } = () => 0; F('return 1')();`)).toHaveLength(1);
		expect(writesOf(`const F = Reflect.get(() => 0, 'constructor');`)).toHaveLength(2);
		expect(writesOf(`const F = Reflect.get(() => 0, key);`)).toHaveLength(1);
		expect(writesOf(`class E extends Error { constructor(m: string) { super(m); } }`)).toEqual([]);
		// Green side of the same refusals: a name-only or type position reads nothing.
		expect(writesOf(`type K = 'constructor'; interface I { constructor: string }`)).toEqual([]);
		expect(writesOf(`const o = { Reflect: 1 }; const v = o.Reflect;`)).toEqual([]);
		expect(writesOf(`type R = typeof Reflect;`)).toEqual([]);
		expect(writesOf(`const here = import.meta.dir; const at = import.meta.url;`)).toEqual([]);
		expect(writesOf(`function F() { return new.target; }`)).toEqual([]);
		expect(writesOf(`type Ctor = Function;`)).toEqual([]);
		expect(writesOf(`const v = process.env.X; const os = process.platform;`)).toEqual([]);
		expect(writesOf(`const x = { Bun: 1 }.Bun;`)).toEqual([]);
	});

	test("a door's write binding used outside its recording function is red (a mkdir on the pure path)", () => {
		const door = `import { mkdirSync, readFileSync } from 'node:fs';
import { writeFileDurably as durable } from '../core/files/durable.ts';
function recordIt(p: string) { mkdirSync(p, { recursive: true }); durable(p, ''); }
export const record = (p: string) => recordIt(p);
export function ask(p: string) { REPLACE; return readFileSync(p, 'utf8'); }`;
		const uses = (body: string) =>
			writeUsesOutside(door.replace('REPLACE', body), 'zz_door.ts', ['recordIt']);
		expect(uses('')).toEqual([]);
		expect(uses(`mkdirSync(p, { recursive: true });`)).toHaveLength(1);
		expect(uses(`durable(p, 'x');`)).toHaveLength(1);
		expect(uses(`const m = mkdirSync; m(p);`)).toHaveLength(1);
		expect(uses(`[p].forEach(() => mkdirSync(p));`)).toHaveLength(1);
		// Inside the recording function too, a write binding is only ever CALLED.
		const inRecorder = (body: string) =>
			writeUsesOutside(
				`import { mkdirSync } from 'node:fs';\nlet h: unknown;\nfunction recordIt(p: string) { BODY; }`.replace(
					'BODY',
					body,
				),
				'zz_door.ts',
				['recordIt'],
			);
		expect(inRecorder('mkdirSync(p)')).toEqual([]);
		expect(inRecorder('h = mkdirSync')).toHaveLength(1);
		expect(inRecorder('h = () => mkdirSync(p)')).toHaveLength(1);
		expect(inRecorder('h = function recordIt() { mkdirSync(p); }')).toHaveLength(1);
		expect(inRecorder('h = { go() { mkdirSync(p); } }')).toHaveLength(1);
		expect(inRecorder('h = class { m() { mkdirSync(p); } }')).toHaveLength(1);
		expect(inRecorder('h = class { f = mkdirSync(p) }')).toHaveLength(1);
		expect(inRecorder('function inner() { mkdirSync(p); } h = inner')).toHaveLength(1);
		expect(inRecorder('h = class { static { mkdirSync(p); } }')).toHaveLength(1); // a ClassBody case
		// A GENERATOR recorder writes nothing until iterated: not in place either.
		expect(
			writeUsesOutside(
				`import { mkdirSync } from 'node:fs';\nfunction* recordIt(p: string) { mkdirSync(p); }`,
				'zz_door.ts',
				['recordIt'],
			),
		).toHaveLength(1);
	});

	test('a recording-chain member referenced out of place is red: direct, alias, holder, later assignment, class', () => {
		const door = `function recordIt(p: string) { mkdirSync(p); }
export function record(p: string) { recordIt(p); return ask(p); }
EXTRA
export function ask(p: string) { BODY; return p; }`;
		const outside = (extra: string, body: string) =>
			chainReferencesOutside(door.replace('EXTRA', extra).replace('BODY', body), 'zz_door.ts', [
				'recordIt',
				'record',
			]).length;
		expect(outside('', '')).toBe(0);
		expect(outside('', 'recordIt(p)')).toBe(1);
		expect(outside('', 'record(p)')).toBe(1); // the chain's last member, referenced in the door
		expect(outside('const alias = recordIt;', 'alias(p)')).toBe(1);
		expect(outside('const table = { r: recordIt };', 'table.r(p)')).toBe(1);
		expect(outside('let h: (p: string) => void; h = recordIt;', 'h(p)')).toBe(1);
		expect(outside('const t: Record<string, unknown> = {}; t.r = recordIt;', '')).toBe(1);
		expect(outside('class Holder { static r = recordIt; }', '')).toBe(1);
		expect(outside('const wrapped = wrap(() => recordIt(p0));', '')).toBe(1);
		expect(outside('type R = typeof recordIt;', '')).toBe(0); // a type is not a reference
		// An escape from INSIDE the allowed function: only a direct call is in place.
		const escaping = (body: string) =>
			chainReferencesOutside(
				`let h: unknown;
function recordIt(p: string) { mkdirSync(p); }
export function record(p: string) { BODY; return p; }
export function ask(p: string) { return p; }`.replace('BODY', body),
				'zz_door.ts',
				['recordIt', 'record'],
			).length;
		expect(escaping('recordIt(p)')).toBe(0);
		expect(escaping('h = recordIt')).toBe(1);
		expect(escaping('register(recordIt)')).toBe(1);
		expect(escaping('return recordIt as unknown as string')).toBe(1);
		// A direct call inside a CLOSURE is not in place: the closure can be kept and called later.
		expect(escaping('h = () => recordIt(p)')).toBe(1);
		expect(escaping('h = function () { recordIt(p); }')).toBe(1);
		expect(escaping('queueMicrotask(() => recordIt(p))')).toBe(1);
		// …and inside a method, a class body or a nested declaration (each runs later).
		expect(escaping('h = { go() { recordIt(p); } }')).toBe(1);
		expect(escaping('h = class { m() { recordIt(p); } }')).toBe(1);
		expect(escaping('h = class { f = recordIt(p) }')).toBe(1);
		expect(escaping('h = class { static { recordIt(p); } }')).toBe(1); // a ClassBody case
		expect(escaping('function inner() { recordIt(p); } h = inner')).toBe(1);
		// A GENERATOR holder runs nothing until iterated: not in place.
		expect(
			chainReferencesOutside(
				`function recordIt(p: string) { mkdirSync(p); }\nexport function* record(p: string) { recordIt(p); }`,
				'zz_door.ts',
				['recordIt', 'record'],
			),
		).toHaveLength(1);
	});

	test('any bare module off the read-safe list is red (bun, bun:sqlite, child_process, a package)', () => {
		expect(writesOf(`import { write } from 'bun';`)).toHaveLength(1);
		expect(writesOf(`import { Database } from 'bun:sqlite';`)).toHaveLength(1);
		expect(writesOf(`import { spawnSync } from 'node:child_process';`)).toHaveLength(1);
		expect(writesOf(`import { execFileSync } from 'child_process';`)).toHaveLength(1);
		expect(writesOf(`import pino from 'pino';`)).toHaveLength(1);
		expect(writesOf(`const cp = await import('node:child_process');`)).toHaveLength(1);
	});

	test('writing Bun APIs are red, a held Bun.file handle included; Bun.semver is green', () => {
		expect(writesOf(`await Bun.write('/x', 'y');`)).toHaveLength(1);
		expect(writesOf(`await Bun.file('/x').write('y');`)).toHaveLength(1);
		expect(writesOf(`const f = Bun.file('/x'); await f.write('y');`)).toHaveLength(1);
		expect(writesOf(`Bun.spawnSync(['tee', '/x']);`)).toHaveLength(1);
		expect(writesOf('await Bun.$`touch /x`;')).toHaveLength(1);
		expect(writesOf(`const { write } = Bun;`)).toHaveLength(1);
		expect(writesOf(`const newer = Bun.semver.order('1.4.4', Bun.version) >= 0;`)).toEqual([]);
		expect(writesOf(`type Handle = ReturnType<typeof Bun.file>;`)).toEqual([]);
	});

	describe('the closure (planted module map)', () => {
		const plantedRead =
			(planted: Readonly<Record<string, string>>) =>
			(path: string): string => {
				const source = planted[path];
				if (source === undefined) throw new Error(`unplanted ${path}`);
				return source;
			};
		const resolveIn =
			(planted: Readonly<Record<string, string>>) =>
			(from: string, specifier: string): string => {
				const target = resolve(dirname(from), specifier);
				if (planted[target] === undefined) throw new Error(`unplanted edge ${target}`);
				return target;
			};

		test('a write two hops away is a finding of the module that holds it', () => {
			const planted: Record<string, string> = {
				[join(CATALOG_DIR, 'zz_planted.ts')]:
					`import { helper } from '../zz_middle.ts'; export const x = helper;`,
				[join(ROOT, 'src/config/zz_middle.ts')]: `export { helper } from './zz_leaf.ts';`,
				[join(ROOT, 'src/config/zz_leaf.ts')]:
					`import { writeFileSync } from 'node:fs'; export const helper = writeFileSync;`,
			};
			const verdict = closureOf(
				[join(CATALOG_DIR, 'zz_planted.ts')],
				plantedRead(planted),
				resolveIn(planted),
			);
			const writers = [...verdict.reached.entries()]
				.filter(([, writes]) => writes.length > 0)
				.map(([path]) => relative(ROOT, path));
			expect(writers).toEqual(['src/config/zz_leaf.ts']);
		});

		test("a catalog import of a door's recording export, or of the whole door, is a door violation", () => {
			const door = join(ROOT, 'src/config/zz_door.ts');
			const planted: Record<string, string> = {
				[join(CATALOG_DIR, 'zz_pure.ts')]:
					`import { ask } from '../zz_door.ts'; export const d = () => ask();`,
				[join(CATALOG_DIR, 'zz_recording.ts')]:
					`import { ask, record } from '../zz_door.ts'; export const d = () => record();`,
				[join(CATALOG_DIR, 'zz_namespace.ts')]:
					`import * as door from '../zz_door.ts'; export const d = () => door.record();`,
				[door]: `import { writeFileSync } from 'node:fs'; export const ask = () => ''; export const record = writeFileSync;`,
			};
			const doors = {
				'src/config/zz_door.ts': {
					reason: 'planted',
					catalogMayImport: ['ask'],
					recordingChain: [],
				},
			};
			const judge = (entry: string) =>
				closureOf([join(CATALOG_DIR, entry)], plantedRead(planted), resolveIn(planted), doors);
			const pure = judge('zz_pure.ts');
			expect(pure.doorViolations).toEqual([]);
			expect([...pure.doorsReached]).toEqual(['src/config/zz_door.ts']);
			expect(judge('zz_recording.ts').doorViolations.map((finding) => finding.what)).toEqual([
				"imports 'record' from the write door src/config/zz_door.ts",
			]);
			expect(judge('zz_namespace.ts').doorViolations).toHaveLength(1);
		});
	});
});
