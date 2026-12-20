/**
 * THE CENSUS TOOLKIT — what every AST census over the engine shares (plan
 * audits/2026-12-19_inherited_audit/CODE_QUALITY_PLAN.md §3 F1).
 *
 * Extracted from `ssrf_one_guard_tripwire`, whose door census was the first gate
 * that had to follow BINDINGS through the import graph instead of spellings. A
 * census built on these parts measures STRUCTURE (memory:
 * gates-must-measure-outcomes-not-spellings); each part is the piece that does
 * not depend on what a gate looks for:
 *
 *  1. A FLOORED CORPUS, proved ⊇ the git index. `engineTreeFiles()` (src/ +
 *     tools/, the ssrf corpus), `engineServerFiles()` (src/ + tools/<tool>/server/,
 *     the code that runs in the engine process) and `scriptTreeFiles()` walk the
 *     disk; `trackedGap()` against `trackedEngineFiles()` / `trackedScriptFiles()`
 *     names every tracked file a walk missed, so a broken walk cannot pass as a
 *     small clean tree (each corpus has its floor: ENGINE_SERVER_FLOOR,
 *     SCRIPT_TREE_FLOOR). The roots are written here and
 *     nowhere else (census_derivation_tripwire SHARED_LISTERS).
 *  2. THE MODULE LINKS of one file (`parseLinks`): every runtime binding it
 *     imports, re-exports and aliases, and every module EDGE it has — static,
 *     re-export, `import()` and `require()` — with its line. Type-only imports
 *     reach nothing at runtime and are not edges.
 *  3. A RESOLVED MODULE GRAPH (`moduleGraph`) over a corpus, INCLUDING the
 *     `await import()` edges `import_scc_tripwire` deliberately leaves out, and
 *     its strongly connected components (`stronglyConnected`, iterative Tarjan).
 *  4. A TYPED EXEMPTION BUILDER (`exemption` / `exemptionTable`): every entry
 *     carries a reason the shared validator (scripts/lib/reason_validator.ts)
 *     accepts, validated when the table is BUILT — a thin reason fails the gate
 *     at load — and `staleExemptions` is the leg that reddens an entry whose
 *     key no longer matches anything.
 *  5. A PLANTED-VIOLATION RUNNER (`plantedMismatches`): synthetic trees with the
 *     verdict each must get, run through the SAME judge the real tree is run
 *     through, so a gate is proved to go red on what it claims to catch.
 *
 * A parse failure THROWS: a module the census cannot read is not a clean one.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { dirname, join as joinPosix, normalize as normalizePosix } from 'node:path/posix';
import { parse } from '@babel/parser';
import { thinReasonProblem } from '../../scripts/lib/reason_validator.ts';
import { type AstNode, literalSpecifier, NOT_CODE_KEYS, nameOf, walkAst } from './ast_walk.ts';

export type { AstNode } from './ast_walk.ts';

export const REPO_ROOT = join(import.meta.dir, '..', '..');

// ---------------------------------------------------------------------------
// 1. The corpus
// ---------------------------------------------------------------------------

/** One source file of a corpus: repo-relative POSIX path and its raw text. */
export interface SourceFile {
	file: string;
	source: string;
}

/**
 * The engine trees, the ONE place they are named: every `.ts` under them is engine
 * or tool code. `engineServerFiles` narrows `tools/` to the `server/` trees.
 */
export const ENGINE_TREE_ROOTS = ['src', 'tools'] as const;

/**
 * Anti-vacuity floor for `engineServerFiles()`: far BELOW the measured corpus
 * (over 1,400 files on 2026-12-20) so churn never trips it, far above what a
 * broken walk returns. Fix the walk, never the floor.
 */
export const ENGINE_SERVER_FLOOR = 1000;

/**
 * Anti-vacuity floor for `scriptTreeFiles()`: below the measured scripts/ tree (162 `.ts`
 * on 2026-12-20), far above what a broken walk returns. Fix the walk, never the floor.
 */
export const SCRIPT_TREE_FLOOR = 120;

/** Directories a walk never descends: installed dependencies and dot-directories. */
function skipsDirectory(name: string): boolean {
	return name === 'node_modules' || name.startsWith('.');
}

/** Every `.ts` under one repo-relative directory, repo-relative POSIX paths, into `out`. */
function walkTypeScript(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(join(REPO_ROOT, dir))) {
		const rel = `${dir}/${entry}`;
		if (statSync(join(REPO_ROOT, rel)).isDirectory()) {
			if (!skipsDirectory(entry)) walkTypeScript(rel, out);
		} else if (entry.endsWith('.ts')) out.push(rel);
	}
	return out;
}

/** Is this repo path a test file (never part of a production corpus)? */
export function isTestFile(file: string): boolean {
	return file.endsWith('.test.ts');
}

/** Is this repo path code that runs in the engine process: src/**, tools/<tool>/server/**? */
export function isEngineServerPath(file: string): boolean {
	if (!file.endsWith('.ts') || file.endsWith('.d.ts') || isTestFile(file)) return false;
	return file.startsWith('src/') || /^tools\/[^/]+\/server\//.test(file);
}

function readCorpus(files: readonly string[]): SourceFile[] {
	return [...files]
		.sort((a, b) => a.localeCompare(b))
		.map((file) => ({ file, source: readFileSync(join(REPO_ROOT, file), 'utf8') }));
}

let engineTreeCache: SourceFile[] | null = null;

/** Every non-test `.ts` under src/ and tools/ (declaration files included), sorted. Read once. */
export function engineTreeFiles(): readonly SourceFile[] {
	if (engineTreeCache === null) {
		const files = ENGINE_TREE_ROOTS.flatMap((root) => walkTypeScript(root));
		engineTreeCache = readCorpus(files.filter((file) => !isTestFile(file)));
	}
	return engineTreeCache;
}

/** The code that runs in the engine process: src/** and tools/<tool>/server/**, no `.d.ts`, no tests. */
export function engineServerFiles(): readonly SourceFile[] {
	return engineTreeFiles().filter((entry) => isEngineServerPath(entry.file));
}

let scriptTreeCache: SourceFile[] | null = null;

/** Every `.ts` under scripts/ (a script is production code too), sorted. Read once. */
export function scriptTreeFiles(): readonly SourceFile[] {
	if (scriptTreeCache === null) scriptTreeCache = readCorpus(walkTypeScript('scripts'));
	return scriptTreeCache;
}

/** `git ls-files -z [extra] -- roots`, repo-relative. THROWS when git cannot answer. */
function gitListed(roots: readonly string[], extra: readonly string[], root: string): string[] {
	const run = Bun.spawnSync(['git', 'ls-files', '-z', ...extra, '--', ...roots], { cwd: root });
	if (run.exitCode !== 0) {
		throw new Error(`door_census: git ls-files failed: ${run.stderr.toString()}`);
	}
	return run.stdout
		.toString()
		.split('\0')
		.filter((file) => file !== '');
}

/**
 * The git index under `roots` that is still ON DISK: a file deleted from the working tree
 * but not yet from the index (a split in progress) is not one a walk could have missed.
 */
function trackedPresent(roots: readonly string[]): string[] {
	return presentOf(gitListed(roots, [], REPO_ROOT), gitListed(roots, ['--deleted'], REPO_ROOT));
}

/** The index entries still on disk: `listed` minus the working-tree deletions `deleted`. */
export function presentOf(listed: readonly string[], deleted: readonly string[]): string[] {
	const gone = new Set(deleted);
	return listed.filter((file) => !gone.has(file));
}

/** The git index under the engine trees (on disk), repo-relative. */
export function trackedEngineFiles(): string[] {
	return trackedPresent(['src', 'tools']);
}

/** The git index under scripts/ (on disk), repo-relative. */
export function trackedScriptFiles(): string[] {
	return trackedPresent(['scripts']);
}

/**
 * The tracked files a walk MISSED: every path of `tracked` that `belongs` to the
 * corpus and is not in `listed`. Empty proves the walk ⊇ the git index.
 */
export function trackedGap(
	listed: readonly SourceFile[],
	tracked: readonly string[],
	belongs: (file: string) => boolean,
): string[] {
	const seen = new Set(listed.map((entry) => entry.file));
	return tracked.filter((file) => belongs(file) && !seen.has(file)).sort();
}

// ---------------------------------------------------------------------------
// 2. One module's links
// ---------------------------------------------------------------------------

/** One runtime binding a module takes from another. `imported` '*' = the whole namespace. */
export interface ImportLink {
	specifier: string;
	imported: string;
	local: string | null;
}

/** `export { a as b } from`, `export * as ns from` (imported '*'), `export * from` (exported '*'). */
export interface ReExportLink {
	specifier: string;
	imported: string;
	exported: string;
}

/** A local binding (or a namespace member of one) exported under a name. */
export interface LocalRef {
	local: string;
	member: string | null;
}

/** How a module reaches another. A type-only import reaches nothing and is no edge. */
export type EdgeKind = 'static' | 'reexport' | 'dynamic' | 'require';

/** One module edge as written: the literal specifier, how it loads, and its 1-based line. */
export interface ModuleEdge {
	specifier: string;
	kind: EdgeKind;
	line: number;
	/**
	 * An `import()` / `require()` evaluated when the MODULE is (not inside a function
	 * or an instance field): a top-level `await import()` loads its target at import
	 * time, exactly as a static import does. Absent on static and re-export edges.
	 */
	eager?: boolean;
}

export interface ModuleLinks {
	imports: ImportLink[];
	reexports: ReExportLink[];
	localExports: Array<LocalRef & { exported: string }>;
	/** Top-level `const x = y` / `const x = ns.y` — one module-internal rename. */
	aliases: Map<string, LocalRef>;
	/** Every module edge with a literal specifier, in source order. */
	edges: ModuleEdge[];
	/** A load whose specifier is not a literal: what it reaches cannot be read. */
	opaque: boolean;
	/** The lines of those non-literal loads. */
	opaqueLines: number[];
	/**
	 * The lines of those non-literal loads evaluated WITH the module (not inside a
	 * function): a boot-time load whose target cannot be read, so a closure judge
	 * must fail closed on it.
	 */
	opaqueEager: number[];
}

/** The 1-based line a node starts on (0 when Babel gave none). */
export function lineOf(node: AstNode): number {
	return (node.loc as { start?: { line?: number } } | undefined)?.start?.line ?? 0;
}

/**
 * `x`, `ns.x`, `ns['x']`, and any of them under a type assertion — else null.
 * `ns[key]` with a key the scanner cannot read is the WHOLE namespace: the
 * census cannot know which member it is, so it assumes every one.
 */
export function refOf(expression: unknown): LocalRef | null {
	let node = expression as AstNode | null | undefined;
	while (node && TRANSPARENT_LAYER.test(node.type)) node = node.expression as AstNode;
	if (!node) return null;
	if (node.type === 'Identifier') return { local: node.name as string, member: null };
	return memberRef(node);
}

/** Layers a reference reads through: a type assertion, `!`, parentheses. */
const TRANSPARENT_LAYER = /^TS(As|Satisfies|NonNull)Expression$|^ParenthesizedExpression$/;

/** `ns.x` / `ns['x']` (`member` null when the key is not literal), else null. */
function memberRef(node: AstNode): LocalRef | null {
	const object = node.object as AstNode | undefined;
	if (node.type !== 'MemberExpression' || object?.type !== 'Identifier') return null;
	const member = node.computed === true ? literalSpecifier(node.property) : nameOf(node.property);
	return { local: object.name as string, member };
}

/** Does an import declaration load anything at runtime (not `import type`, not all-`type` specifiers)? */
function importLoadsAtRuntime(statement: AstNode): boolean {
	if (statement.importKind === 'type') return false;
	const specifiers = statement.specifiers as AstNode[];
	return specifiers.length === 0 || specifiers.some((binding) => binding.importKind !== 'type');
}

function collectImport(statement: AstNode, links: ModuleLinks): void {
	if (!importLoadsAtRuntime(statement)) return; // erased at compile time: reaches nothing
	const specifier = (statement.source as AstNode).value as string;
	links.edges.push({ specifier, kind: 'static', line: lineOf(statement) });
	for (const binding of statement.specifiers as AstNode[]) {
		if (binding.importKind === 'type') continue;
		const imported =
			binding.type === 'ImportSpecifier'
				? nameOf(binding.imported)
				: binding.type === 'ImportDefaultSpecifier'
					? 'default'
					: '*';
		links.imports.push({ specifier, imported, local: nameOf(binding.local) });
	}
}

function collectDeclaredRefs(
	declaration: AstNode | null,
	links: ModuleLinks,
	exported: boolean,
): void {
	if (declaration?.type !== 'VariableDeclaration') return;
	for (const declarator of declaration.declarations as AstNode[]) {
		const id = declarator.id as AstNode;
		const ref = refOf(declarator.init);
		if (id.type !== 'Identifier' || ref === null) continue;
		links.aliases.set(id.name as string, ref);
		if (exported) links.localExports.push({ ...ref, exported: id.name as string });
	}
}

function collectExportNamed(statement: AstNode, links: ModuleLinks): void {
	if (statement.exportKind === 'type') return;
	const source = sourceOf(statement);
	const runtime = runtimeSpecifiers(statement);
	if (source !== null && runtime.length > 0) {
		links.edges.push({ specifier: source, kind: 'reexport', line: lineOf(statement) });
	}
	for (const binding of runtime) collectExportBinding(binding, source, links);
	collectDeclaredRefs(statement.declaration as AstNode | null, links, true);
}

/** An `export … from 'x'` statement's specifier, or null for a local export list. */
function sourceOf(statement: AstNode): string | null {
	const source = statement.source as AstNode | null | undefined;
	return source ? (source.value as string) : null;
}

/** The export specifiers that are not `type`-only. */
function runtimeSpecifiers(statement: AstNode): AstNode[] {
	const specifiers = (statement.specifiers as AstNode[] | undefined) ?? [];
	return specifiers.filter((binding) => binding.exportKind !== 'type');
}

/** One `export { a as b }` binding: a re-export when the statement has a source, else a local export. */
function collectExportBinding(binding: AstNode, source: string | null, links: ModuleLinks): void {
	const exported = nameOf(binding.exported);
	const imported = binding.type === 'ExportNamespaceSpecifier' ? '*' : nameOf(binding.local);
	if (source !== null) links.reexports.push({ specifier: source, imported, exported });
	else links.localExports.push({ local: imported, member: null, exported });
}

function collectExportAll(statement: AstNode, links: ModuleLinks): void {
	if (statement.exportKind === 'type') return;
	const specifier = (statement.source as AstNode).value as string;
	links.reexports.push({ specifier, imported: '*', exported: '*' });
	links.edges.push({ specifier, kind: 'reexport', line: lineOf(statement) });
}

function collectImportEquals(statement: AstNode, links: ModuleLinks): void {
	if (statement.importKind === 'type') return;
	const specifier = literalSpecifier((statement.moduleReference as AstNode).expression);
	if (specifier === null) return;
	links.imports.push({ specifier, imported: '*', local: nameOf(statement.id) });
	links.edges.push({ specifier, kind: 'static', line: lineOf(statement) });
}

function collectExportDefault(statement: AstNode, links: ModuleLinks): void {
	const ref = refOf(statement.declaration);
	if (ref !== null) links.localExports.push({ ...ref, exported: 'default' });
}

/** What each top-level statement kind contributes to the module's links. */
const STATEMENT_COLLECTORS: Readonly<
	Record<string, (statement: AstNode, links: ModuleLinks) => void>
> = {
	ImportDeclaration: collectImport,
	ExportNamedDeclaration: collectExportNamed,
	VariableDeclaration: (statement, links) => collectDeclaredRefs(statement, links, false),
	ExportAllDeclaration: collectExportAll,
	ExportDefaultDeclaration: collectExportDefault,
	TSImportEqualsDeclaration: collectImportEquals,
};

function collectStatement(statement: AstNode, links: ModuleLinks): void {
	STATEMENT_COLLECTORS[statement.type]?.(statement, links);
}

/** The specifier an `import()` / `require()` node loads: a string, null when not literal, undefined when not a load. */
export function loadedSpecifier(node: AstNode): string | null | undefined {
	if (node.type === 'ImportExpression') return literalSpecifier(node.source);
	if (node.type !== 'CallExpression') return undefined;
	const callee = node.callee as AstNode;
	const isLoad =
		callee.type === 'Import' || (callee.type === 'Identifier' && callee.name === 'require');
	return isLoad ? literalSpecifier((node.arguments as unknown[])[0]) : undefined;
}

/** `import()` (either AST shape) or `require()`. Only meaningful when `loadedSpecifier` is not undefined. */
function loadKind(node: AstNode): EdgeKind {
	const callee = node.callee as AstNode | undefined;
	return callee?.type === 'Identifier' ? 'require' : 'dynamic';
}

/** Nodes whose body runs when CALLED (or, an instance field, when constructed) — not at module load. */
const DEFERRED_BODY =
	/^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ObjectMethod|ClassMethod|ClassPrivateMethod|TSDeclareMethod)$/;

/** Does this node defer the evaluation of what it holds past the module's own evaluation? */
function defersEvaluation(node: AstNode): boolean {
	if (DEFERRED_BODY.test(node.type)) return true;
	// An instance field initializer runs per construction; a static one at class definition.
	return (
		(node.type === 'ClassProperty' || node.type === 'ClassPrivateProperty') && node.static !== true
	);
}

/** A function written in place (`function () {}`, `() => {}`), through parentheses and casts. */
function inlineFunction(node: unknown): AstNode | null {
	let at = node as AstNode | null;
	while (
		at !== null &&
		typeof at === 'object' &&
		/^(ParenthesizedExpression|TSAsExpression|TSSatisfiesExpression|TSNonNullExpression)$/.test(
			at.type,
		)
	) {
		at = at.expression as AstNode;
	}
	return at !== null &&
		typeof at === 'object' &&
		/^(FunctionExpression|ArrowFunctionExpression)$/.test(at.type)
		? at
		: null;
}

/** Callees that run a callback as soon as the current evaluation lets them. */
const SCHEDULING_CALLEE = /^(queueMicrotask|setTimeout|setInterval|setImmediate)$/;
/**
 * Methods that run a callback NOW or as soon as the evaluation lets them: promise
 * reactions, `process.nextTick`, and the synchronous iteration of arrays,
 * iterators and `Array.from(items, fn)`.
 */
const RUNNING_METHOD =
	/^(then|catch|finally|nextTick|forEach|map|filter|reduce|reduceRight|some|every|find|findIndex|findLast|findLastIndex|flatMap|sort|toSorted|from)$/;

/** A member access, plain or optional (`x.m`, `x?.m`). */
function isMember(node: AstNode): boolean {
	return node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression';
}

/** A call, plain or optional (`f()`, `f?.()`, `x?.m()`), or a `new`. */
function isCall(node: AstNode): boolean {
	return /^(CallExpression|OptionalCallExpression|NewExpression)$/.test(node.type);
}

/** The name a callee is called by: `f` for `f(…)`, `m` for `x.m(…)` / `x?.m(…)`, else null. */
function calleeName(callee: AstNode): string | null {
	if (callee.type === 'Identifier') return String(callee.name);
	if (isMember(callee) && (callee.property as AstNode).type === 'Identifier')
		return String((callee.property as AstNode).name);
	return null;
}

/**
 * The inline functions a call RUNS when the call itself runs: an immediately
 * invoked callee (`(async () => { … })()`), a Promise executor
 * (`new Promise((resolve) => …)`), a callback handed to a scheduler
 * (`queueMicrotask(cb)`, `setTimeout(cb)`, `.then(cb)`) and one handed to a
 * synchronous iteration (`.forEach(cb)`, `.map(cb)`, `Array.from(x, cb)`). At
 * module scope those bodies are evaluated with the module (at boot), so their
 * loads are EAGER — the call may be optional (`x?.then(cb)`), the callback cast
 * (`(cb) as never`), the invocation `.call` / `.apply` of an inline function.
 * KNOWN LIMIT: an inline callback handed to any OTHER function (a registration
 * such as `on('save', cb)`, which is the common case) and a module-scope call of
 * a NAMED local function are judged deferred — a gate whose verdict must not
 * depend on that measures the evaluation itself (peer_boot_closure_tripwire's
 * warm-plan leg evaluates the plan in a child process and reads what loaded).
 */
function runsNow(call: AstNode): Set<AstNode> {
	const ran = new Set<AstNode>();
	const callee = call.callee as AstNode;
	const immediate = inlineFunction(callee);
	if (immediate !== null) ran.add(immediate);
	const name = calleeName(callee);
	// `(function () { … }).call(this)` / `.apply(…)`: the object is invoked now.
	if (isMember(callee) && (name === 'call' || name === 'apply')) {
		const invoked = inlineFunction(callee.object);
		if (invoked !== null) ran.add(invoked);
	}
	const isExecutor =
		call.type === 'NewExpression' && callee.type === 'Identifier' && name === 'Promise';
	const isScheduler = callee.type === 'Identifier' && name !== null && SCHEDULING_CALLEE.test(name);
	const isRunningMethod = isMember(callee) && name !== null && RUNNING_METHOD.test(name);
	if (isExecutor || isScheduler || isRunningMethod) {
		for (const argument of (call.arguments as unknown[]) ?? []) {
			const fn = inlineFunction(argument);
			if (fn !== null) ran.add(fn);
		}
	}
	return ran;
}

/** Every `import()` / `require()` anywhere in the module, however deeply nested. */
function collectLoads(node: unknown, links: ModuleLinks, deferred = false): void {
	if (Array.isArray(node)) {
		for (const child of node) collectLoads(child, links, deferred);
		return;
	}
	if (node === null || typeof node !== 'object') return;
	recordLoad(node as AstNode, links, deferred);
	const inside = deferred || defersEvaluation(node as AstNode);
	const ranNow = !inside && isCall(node as AstNode) ? runsNow(node as AstNode) : new Set<AstNode>();
	// A function run by this very call (seen through a cast or parentheses, and
	// as the object of `.call` / `.apply`): its body evaluates now, not later.
	const ranBy = (item: unknown): AstNode | null => {
		const direct = inlineFunction(item);
		if (direct !== null && ranNow.has(direct)) return direct;
		const at = item as AstNode | null;
		if (at !== null && typeof at === 'object' && isMember(at)) {
			const object = inlineFunction(at.object);
			if (object !== null && ranNow.has(object)) return object;
		}
		return null;
	};
	const descend = (item: unknown): void => {
		const fn = ranBy(item);
		if (fn === null) {
			collectLoads(item, links, inside);
			return;
		}
		for (const part of codeChildren(fn)) collectLoads(part, links, inside);
		const at = item as AstNode;
		if (isMember(at)) collectLoads(at.property, links, inside);
	};
	for (const child of codeChildren(node)) {
		if (Array.isArray(child)) for (const item of child) descend(item);
		else descend(child);
	}
}

/** A node's children that are code (not locations, comments, or scalars). */
function codeChildren(node: object): unknown[] {
	return Object.entries(node)
		.filter(([key, child]) => !NOT_CODE_KEYS.has(key) && typeof child === 'object')
		.map(([, child]) => child);
}

/** This node, when it is an `import()` / `require()`: its edge, or (non-literal) an opaque line. */
function recordLoad(node: AstNode, links: ModuleLinks, deferred: boolean): void {
	const loaded = loadedSpecifier(node);
	if (loaded === undefined) return;
	if (loaded === null) {
		links.opaque = true;
		links.opaqueLines.push(lineOf(node));
		if (!deferred) links.opaqueEager.push(lineOf(node));
		return;
	}
	links.imports.push({ specifier: loaded, imported: '*', local: null });
	links.edges.push({
		specifier: loaded,
		kind: loadKind(node),
		line: lineOf(node),
		eager: !deferred,
	});
}

/** A module's whole parse: the program and every comment in it. */
export interface ParsedModule {
	program: AstNode;
	comments: AstNode[];
}

/** Parse one module. A parse failure THROWS: a module the census cannot read is not a clean one. */
export function parseModule(file: string, source: string): ParsedModule {
	try {
		const ast = parse(source, {
			sourceType: 'module',
			// A declaration file (`.d.ts`) is ambient: `const x: T;` without an initializer is legal there.
			plugins: [
				file.endsWith('.d.ts') ? ['typescript', { dts: true }] : 'typescript',
				'decorators-legacy',
			],
		});
		return {
			program: ast.program as unknown as AstNode,
			comments: (ast.comments ?? []) as unknown as AstNode[],
		};
	} catch (error) {
		throw new Error(`door census: cannot parse ${file}: ${String(error)}`);
	}
}

/** A module's program (see `parseModule`). */
export function parseProgram(file: string, source: string): AstNode {
	return parseModule(file, source).program;
}

/** The links of a program already parsed. */
export function linksOf(program: AstNode): ModuleLinks {
	const links: ModuleLinks = {
		imports: [],
		reexports: [],
		localExports: [],
		aliases: new Map(),
		edges: [],
		opaque: false,
		opaqueLines: [],
		opaqueEager: [],
	};
	for (const statement of program.body as AstNode[]) collectStatement(statement, links);
	collectLoads(program.body, links);
	return links;
}

export function parseLinks(file: string, source: string): ModuleLinks {
	return linksOf(parseProgram(file, source));
}

/** Anything that answers "is this repo path in the corpus?" (a Map or a Set). */
export interface KnownFiles {
	has(file: string): boolean;
}

/** The repo file a relative specifier names, or null (packages, `bun:` — outside the corpus). */
export function resolveSpecifier(
	from: string,
	specifier: string,
	known: KnownFiles,
): string | null {
	if (!specifier.startsWith('.')) return null;
	const base = normalizePosix(joinPosix(dirname(from), specifier));
	const candidates = [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, `${base}/index.ts`];
	return candidates.find((candidate) => known.has(candidate)) ?? null;
}

// ---------------------------------------------------------------------------
// 3. The resolved module graph and its strongly connected components
// ---------------------------------------------------------------------------

/** One edge resolved to a corpus file. */
export interface ResolvedEdge extends ModuleEdge {
	from: string;
	to: string;
}

/** file → its edges into the corpus, of the asked kinds. Every file of `sources` is a node. */
export type ModuleGraph = Map<string, ResolvedEdge[]>;

/** Build the graph over `sources` (path → text), keeping only edges of `kinds`. */
export function moduleGraph(
	sources: ReadonlyMap<string, string>,
	kinds: ReadonlySet<EdgeKind>,
): ModuleGraph {
	const graph: ModuleGraph = new Map();
	for (const [file, source] of sources) {
		const edges: ResolvedEdge[] = [];
		for (const edge of parseLinks(file, source).edges) {
			if (!kinds.has(edge.kind)) continue;
			const to = resolveSpecifier(file, edge.specifier, sources);
			if (to !== null) edges.push({ ...edge, from: file, to });
		}
		graph.set(file, edges);
	}
	return graph;
}

interface TarjanFrame {
	node: string;
	next: number;
}

/** Iterative Tarjan over a module graph: a deep chain cannot overflow the stack. */
class Tarjan {
	private readonly index = new Map<string, number>();
	private readonly low = new Map<string, number>();
	private readonly onStack = new Set<string>();
	private readonly stack: string[] = [];
	private readonly frames: TarjanFrame[] = [];
	private counter = 0;
	readonly found: string[][] = [];

	constructor(private readonly graph: ModuleGraph) {}

	run(): string[][] {
		for (const root of [...this.graph.keys()].sort()) {
			if (this.index.has(root)) continue;
			this.open(root);
			while (this.frames.length > 0) this.step(this.frames[this.frames.length - 1] as TarjanFrame);
		}
		return this.found.sort((a, b) => (a[0] as string).localeCompare(b[0] as string));
	}

	private targets(node: string): string[] {
		return (this.graph.get(node) ?? []).map((edge) => edge.to);
	}

	private lower(node: string, to: number | undefined): void {
		this.low.set(node, Math.min(this.low.get(node) ?? 0, to ?? 0));
	}

	private open(node: string): void {
		this.index.set(node, this.counter);
		this.low.set(node, this.counter);
		this.counter += 1;
		this.stack.push(node);
		this.onStack.add(node);
		this.frames.push({ node, next: 0 });
	}

	/** Visit the frame's next edge, or — none left — finish the frame. */
	private step(frame: TarjanFrame): void {
		const next = this.targets(frame.node)[frame.next];
		if (next === undefined) {
			this.finish(frame);
			return;
		}
		frame.next += 1;
		if (!this.index.has(next)) this.open(next);
		else if (this.onStack.has(next)) this.lower(frame.node, this.index.get(next));
	}

	private finish(frame: TarjanFrame): void {
		this.frames.pop();
		this.close(frame.node);
		const parent = this.frames[this.frames.length - 1];
		if (parent !== undefined) this.lower(parent.node, this.low.get(frame.node));
	}

	/** A root of a component: pop it; keep it when it is a cycle (several members, or a self-edge). */
	private close(node: string): void {
		if (this.low.get(node) !== this.index.get(node)) return;
		const component: string[] = [];
		let member: string;
		do {
			member = this.stack.pop() as string;
			this.onStack.delete(member);
			component.push(member);
		} while (member !== node);
		if (component.length > 1 || this.targets(node).includes(node))
			this.found.push(component.sort());
	}
}

/**
 * The strongly connected components of `graph` with more than one member or a
 * self-edge — every component that IS a cycle — each sorted, the list sorted.
 */
export function stronglyConnected(graph: ModuleGraph): string[][] {
	return new Tarjan(graph).run();
}

// ---------------------------------------------------------------------------
// 4. Exemptions
// ---------------------------------------------------------------------------

/** The fewest words a substantive exemption reason takes. */
export const EXEMPTION_REASON_MIN_WORDS = 6;

/** An audit finding id (`P3-24`, `S2-20`, `RCZ-300`, `Q1.5`). */
const FINDING_ID = /^[A-Z][A-Z0-9]*(?:-\d+[a-z]?|\.\d+)$/;

/** One reasoned exemption: the key it excuses, why, and (optionally) the finding it answers. */
export interface Exemption<Key extends string = string> {
	readonly key: Key;
	readonly reason: string;
	readonly finding?: string;
}

/**
 * Build one exemption. THROWS on a thin reason (scripts/lib/reason_validator.ts)
 * or a malformed finding id — a gate whose table holds one fails at load.
 */
export function exemption<Key extends string>(entry: Exemption<Key>): Exemption<Key> {
	const problem = thinReasonProblem(entry.reason, EXEMPTION_REASON_MIN_WORDS);
	if (problem !== null) throw new Error(`exemption ${entry.key}: ${problem}`);
	if (entry.finding !== undefined && !FINDING_ID.test(entry.finding)) {
		throw new Error(`exemption ${entry.key}: finding "${entry.finding}" is not a finding id`);
	}
	return Object.freeze({ ...entry });
}

/** A table of exemptions keyed by `key`. THROWS on a duplicate key. */
export function exemptionTable<Key extends string>(
	entries: readonly Exemption<Key>[],
): ReadonlyMap<Key, Exemption<Key>> {
	const table = new Map<Key, Exemption<Key>>();
	for (const entry of entries) {
		const built = exemption(entry);
		if (table.has(built.key)) throw new Error(`exemption ${built.key}: listed twice`);
		table.set(built.key, built);
	}
	return table;
}

/** The STALE-ENTRY leg: every key of `table` that `live` no longer holds, sorted. */
export function staleExemptions(
	table: ReadonlyMap<string, Exemption>,
	live: Iterable<string>,
): string[] {
	const present = new Set(live);
	return [...table.keys()].filter((key) => !present.has(key)).sort();
}

// ---------------------------------------------------------------------------
// 5. Planted violations
// ---------------------------------------------------------------------------

/** A synthetic tree and the verdict the judge must reach on it. */
export interface PlantedCase {
	name: string;
	/** Repo-relative path → source text. */
	files: Readonly<Record<string, string>>;
	expect: 'red' | 'clean';
}

/**
 * Run every planted case through `judge` (the gate's own violation finder over a
 * path → text map) and return the cases whose verdict was wrong, with what the
 * judge said. Empty = every red case went red and every clean case stayed clean.
 */
export function plantedMismatches(
	cases: readonly PlantedCase[],
	judge: (sources: ReadonlyMap<string, string>) => readonly unknown[],
): string[] {
	const wrong: string[] = [];
	for (const planted of cases) {
		const findings = judge(new Map(Object.entries(planted.files)));
		const red = findings.length > 0;
		if (red !== (planted.expect === 'red')) {
			wrong.push(
				`${planted.name}: expected ${planted.expect}, got ${red ? 'red' : 'clean'} ${JSON.stringify(findings)}`,
			);
		}
	}
	return wrong;
}

// ---------------------------------------------------------------------------
// 4. Liveness references: every module a file NAMES, whatever it does with it
// ---------------------------------------------------------------------------

/** `import.meta.dir` / `import.meta.dirname`: the directory a path is built from. */
function isImportMetaDir(node: AstNode | undefined): boolean {
	if (node?.type !== 'MemberExpression') return false;
	const object = node.object as AstNode;
	const property = node.property as AstNode;
	return (
		object.type === 'MetaProperty' &&
		property.type === 'Identifier' &&
		(property.name === 'dir' || property.name === 'dirname')
	);
}

/** `import.meta.url`. */
function isImportMetaUrl(node: AstNode | undefined): boolean {
	if (node?.type !== 'MemberExpression') return false;
	const property = node.property as AstNode;
	return (
		(node.object as AstNode).type === 'MetaProperty' &&
		property.type === 'Identifier' &&
		property.name === 'url'
	);
}

/** Every argument a string literal: their values, or null. */
function literalArguments(args: readonly unknown[]): string[] | null {
	const values = args.map((argument) => literalSpecifier(argument));
	return values.every((value): value is string => typeof value === 'string') ? values : null;
}

/**
 * The module paths a node NAMES as a file to run, relative to its own file:
 * `new URL('./x.ts', import.meta.url)` (a Worker or a child named by URL) and
 * `join|resolve(import.meta.dir, 'lib', 'x.ts')` (a child spawned by path).
 */
function namedRunPath(node: AstNode): string | null {
	if (node.type === 'NewExpression') {
		const callee = node.callee as AstNode;
		const args = node.arguments as AstNode[];
		if (callee.type !== 'Identifier' || callee.name !== 'URL' || !isImportMetaUrl(args[1]))
			return null;
		return literalSpecifier(args[0]);
	}
	if (node.type !== 'CallExpression') return null;
	const callee = node.callee as AstNode;
	const name = callee.type === 'Identifier' ? callee.name : null;
	if (name !== 'join' && name !== 'resolve') return null;
	const args = node.arguments as AstNode[];
	if (!isImportMetaDir(args[0])) {
		// `join('scripts', 'ops', 'x.ts')`: a child named from the REPOSITORY root (a spawn's cwd).
		const segments = literalArguments(args);
		return segments !== null && REPO_RUN_ROOT.test(segments[0] ?? '')
			? `${REPO_SPECIFIER}${segments.join('/')}`
			: null;
	}
	const rest = literalArguments(args.slice(1));
	if (rest === null || rest.length === 0) return null;
	return `./${rest.join('/')}`;
}

/** The top directories a repository-root run path starts with. */
const REPO_RUN_ROOT = /^(src|scripts|tools)$/;

/** The prefix of a specifier named from the repository root, not from the naming file. */
const REPO_SPECIFIER = 'repo:';

/**
 * An argv that RUNS a repository module: `[bun, 'run', 'scripts/x.ts', …]` — the
 * element after a literal `'run'`, when it is a literal `src|scripts|tools/….ts` path.
 */
function argvRunPaths(node: AstNode): string[] {
	if (node.type !== 'ArrayExpression') return [];
	const elements = node.elements as (AstNode | null)[];
	const named: string[] = [];
	elements.forEach((element, index) => {
		if (index === 0 || literalSpecifier(elements[index - 1] ?? undefined) !== 'run') return;
		const value = literalSpecifier(element ?? undefined)?.replace(/^\.\//, '');
		if (value !== undefined && value !== null && /^(src|scripts|tools)\/.+\.ts$/.test(value))
			named.push(`${REPO_SPECIFIER}${value}`);
	});
	return named;
}

/**
 * Every specifier a module NAMES — for LIVENESS, not evaluation order: its
 * runtime edges (static, re-export, `import()`, `require()`), its TYPE-only
 * imports and re-exports (a type module is alive while a type is read from it),
 * `import('x')` in a type position, and a file named to run (`new URL(lit,
 * import.meta.url)`, `join(import.meta.dir, …lits)`, a repository-root
 * `join('scripts', …lits)`, an argv `[…, 'run', 'scripts/x.ts']` — those two
 * as `repo:<path>`). Relative specifiers
 * resolve with `resolveSpecifier`; a non-literal name is opaque and named nowhere.
 */
export function referencedSpecifiers(file: string, source: string): string[] {
	const program = parseProgram(file, source);
	const named = parseLinks(file, source).edges.map((edge) => edge.specifier);
	for (const statement of program.body as AstNode[]) {
		const declares = /^(ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration)$/.test(
			statement.type,
		);
		const from = declares ? (statement.source as AstNode | null | undefined) : null;
		if (from?.type === 'StringLiteral') named.push(String(from.value));
	}
	walkAst(program, [], (node: AstNode) => {
		if (node.type === 'TSImportType') {
			// Babel 8 holds the specifier in `source`; older trees in `argument` (a TSLiteralType).
			const argument = (node.source ?? node.argument) as AstNode | undefined;
			const literal = argument?.type === 'TSLiteralType' ? (argument.literal as AstNode) : argument;
			const value = literal === undefined ? null : literalSpecifier(literal);
			if (value !== null) named.push(value);
			return;
		}
		const run = namedRunPath(node);
		if (run !== null) named.push(run);
		named.push(...argvRunPaths(node));
	});
	return [...new Set(named)];
}

/** file → the corpus files it names (`referencedSpecifiers`, resolved). Every file is a node. */
export function referenceGraph(sources: ReadonlyMap<string, string>): Map<string, string[]> {
	const graph = new Map<string, string[]>();
	for (const [file, source] of sources) {
		const targets = referencedSpecifiers(file, source)
			.map((specifier) =>
				specifier.startsWith(REPO_SPECIFIER)
					? sources.has(specifier.slice(REPO_SPECIFIER.length))
						? specifier.slice(REPO_SPECIFIER.length)
						: null
					: resolveSpecifier(file, specifier, sources),
			)
			.filter((target): target is string => target !== null);
		graph.set(file, [...new Set(targets)]);
	}
	return graph;
}
