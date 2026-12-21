/**
 * AUTHORITATIVE-READER REGISTRY (plan CODE_QUALITY_PLAN.md Q1.3; rule: engineering/CONVENTIONS.md
 * §1; type: src/core/errors/outcome.ts).
 *
 * An AUTHORITATIVE reader — durable state feeding a write, a delete, a prune, a refusal or a
 * report — never answers an empty value its caller would take as "there is nothing": it throws
 * a DedaloError or returns `unavailable` carrying the error. WHICH readers are authoritative is
 * a reviewer's judgement (no census can tell); once judged, the reader is LISTED in
 * `engineering/authoritative_readers.json` with the `*_native` FAULT-INJECTION test that proves
 * it (the fs / DB call under it throws; the test asserts a throw or `unavailable`).
 *
 * WHAT IS MEASURED (registry completeness, structural):
 *   R1 every entry is well-formed: a repo path for the door and the test, an export name,
 *      `answer` ∈ {throw, unavailable}, a `reads` sentence; (door, export) is unique;
 *   R2 the door module exists and EXPORTS the name (its AST: own declarations + re-exports);
 *   R3 the test exists, is a `*_native.test.ts` under test/unit/, imports the export from the
 *      door module (Babel AST of the test, the specifier resolved to the door) AND USES it —
 *      the named binding is referenced past its import, or `<ns>.<export>` is read through a
 *      namespace import (a namespace binding alone certifies nothing);
 *   R4 the test ASSERTS THE ANSWER ON THE DOOR: an `expect(…)` whose subject calls the export
 *      (or is a name bound to its result) and, for `throw`, reaches `.rejects` / `.toThrow`, for
 *      `unavailable`, carries the literal 'unavailable' in its matcher — never through `.not`;
 *      and an `unavailable` door's exported function declares a return type naming the
 *      `Readout` it imports from src/core/errors (a local alias of the name does not count);
 *   R5 the registry is PINNED by identity (`PINNED_READERS`, (door#export) keys): an entry
 *      removed or swapped is red, and so is one added without banking its key here — the
 *      registry grows deliberately and never shrinks unnoticed.
 *
 * HONEST LIMIT: the gate proves the test is wired to the door and asserts the answer on it,
 * not that the failure it injects is the reader's own fs/DB call — that is the entry's
 * review. Planted fixtures prove each rule reds.
 *
 * HERMETIC: reads the registry, the engine corpus (door_census engineServerFiles, floored —
 * a door is read from it) and the test files it names. Imports nothing from src/.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AstNode, isNameOnly, readsProperty, walkAst } from '../helpers/ast_walk.ts';
import {
	ENGINE_SERVER_FLOOR,
	engineServerFiles,
	parseLinks,
	parseProgram,
	resolveSpecifier,
} from '../helpers/door_census.ts';

const ROOT = join(import.meta.dir, '..', '..');
const REGISTRY = 'engineering/authoritative_readers.json';

/**
 * The banked readers, by `<door>#<export>`. Adding a reader adds its key here in the same
 * change; removing one is a deliberate act with its reason in the commit (R5).
 */
const PINNED_READERS: ReadonlySet<string> = new Set([
	'src/diffusion/targets/mediastore/media_index.ts#diffMediaIndex',
	'src/diffusion/targets/mediastore/media_index.ts#hasPubMarker',
	'src/core/section/record/temporal_store.ts#readTemporalScratch',
	'src/ai/rag/indexer.ts#readVectorSectionIds',
	'src/core/update/status.ts#readRestorePointListing',
	'src/core/update/status.ts#readRestorePoints',
]);

interface ReaderEntry {
	door: string;
	export: string;
	test: string;
	answer: string;
	reads: string;
}

/** Where the gate reads files: the repo, or a planted map. */
interface Tree {
	exists(path: string): boolean;
	read(path: string): string;
}

/** The engine corpus (src/** + tools/<tool>/server/**, the shared lister): a door is read from it. */
const ENGINE = engineServerFiles();
const ENGINE_SOURCES = new Map(ENGINE.map((entry) => [entry.file, entry.source]));

const REPO_TREE: Tree = {
	exists: (path) => ENGINE_SOURCES.has(path) || existsSync(join(ROOT, path)),
	read: (path) => ENGINE_SOURCES.get(path) ?? readFileSync(join(ROOT, path), 'utf8'),
};

const REPO_PATH = /^(src|tools|test)\/[A-Za-z0-9_./-]+\.ts$/;
const NATIVE_TEST = /^test\/unit\/[A-Za-z0-9_]+_native\.test\.ts$/;
const ANSWERS = new Set(['throw', 'unavailable']);

/** R1: the entry's own shape. */
function shapeFindings(entry: ReaderEntry, index: number): string[] {
	const at = `entry ${index} (${entry.door}#${entry.export})`;
	const findings: string[] = [];
	if (typeof entry.door !== 'string' || !REPO_PATH.test(entry.door))
		findings.push(`${at}: door is not a repo .ts path`);
	if (typeof entry.export !== 'string' || !/^[A-Za-z_$][\w$]*$/.test(entry.export))
		findings.push(`${at}: export is not an identifier`);
	if (typeof entry.test !== 'string' || !NATIVE_TEST.test(entry.test))
		findings.push(`${at}: test is not a test/unit/*_native.test.ts path`);
	if (!ANSWERS.has(entry.answer)) findings.push(`${at}: answer must be 'throw' or 'unavailable'`);
	if (typeof entry.reads !== 'string' || entry.reads.trim().split(/\s+/).length < 3)
		findings.push(`${at}: reads must say what durable state the door reads`);
	return findings;
}

/** The names a module exports — its exported declarations and its export lists — from its AST. */
function exportsOf(file: string, source: string): string[] {
	const names: string[] = [];
	for (const statement of parseProgram(file, source).body as AstNode[]) {
		if (statement.type === 'ExportDefaultDeclaration') names.push('default');
		if (statement.type !== 'ExportNamedDeclaration') continue;
		const declaration = statement.declaration as AstNode | null | undefined;
		const id = declaration?.id as AstNode | undefined;
		if (id?.type === 'Identifier') names.push(String(id.name));
		for (const declarator of (declaration?.declarations ?? []) as AstNode[]) {
			const bound = declarator.id as AstNode;
			if (bound.type === 'Identifier') names.push(String(bound.name));
		}
		for (const specifier of (statement.specifiers ?? []) as AstNode[]) {
			const exported = specifier.exported as AstNode;
			names.push(String(exported.name ?? exported.value));
		}
	}
	return names;
}

/** R2: the door exists and exports the name. */
function doorFindings(entry: ReaderEntry, tree: Tree): string[] {
	if (!tree.exists(entry.door)) return [`${entry.door}: door module does not exist`];
	const exported = exportsOf(entry.door, tree.read(entry.door));
	return exported.includes(entry.export)
		? []
		: [`${entry.door}: does not export '${entry.export}'`];
}

/** Is `local` REFERENCED outside import declarations (a name in a reading position)? */
function bindingUsed(program: AstNode, local: string): boolean {
	let used = false;
	walkAst(program.body, [], (node, ancestors) => {
		if (used || node.type !== 'Identifier' || node.name !== local) return;
		if (ancestors.some((ancestor) => ancestor.type === 'ImportDeclaration')) return;
		if (!isNameOnly(node, ancestors[ancestors.length - 1])) used = true;
	});
	return used;
}

/** Is `<ns>.<member>` (or `<ns>['<member>']`) read anywhere? */
function memberRead(program: AstNode, ns: string, member: string): boolean {
	let read = false;
	walkAst(program.body, [], (node) => {
		if (read || node.type !== 'MemberExpression') return;
		const object = node.object as AstNode;
		if (object.type === 'Identifier' && object.name === ns && readsProperty(node, member))
			read = true;
	});
	return read;
}

/** How the test reaches the door's export: a named binding, or `<ns>.<export>`. */
type DoorRef = { kind: 'named'; local: string } | { kind: 'member'; ns: string; member: string };

/** The test's bindings of the door's export (R3 wiring), whether or not they are used. */
function doorRefs(entry: ReaderEntry, tree: Tree, source: string): DoorRef[] {
	const known = { has: (path: string) => path === entry.door || tree.exists(path) };
	const refs: DoorRef[] = [];
	for (const link of parseLinks(entry.test, source).imports) {
		if (resolveSpecifier(entry.test, link.specifier, known) !== entry.door) continue;
		if (link.local === null) continue; // a dynamic import binds nothing the gate can follow
		if (link.imported === entry.export) refs.push({ kind: 'named', local: link.local });
		else if (link.imported === '*')
			refs.push({ kind: 'member', ns: link.local, member: entry.export });
	}
	return refs;
}

/** Is `node` a CALL of the door (`local(…)` / `ns.export(…)`)? */
function callsDoor(node: AstNode, refs: readonly DoorRef[]): boolean {
	if (node.type !== 'CallExpression') return false;
	const callee = node.callee as AstNode;
	return refs.some((ref) =>
		ref.kind === 'named'
			? callee.type === 'Identifier' && callee.name === ref.local
			: callee.type === 'MemberExpression' &&
				(callee.object as AstNode).type === 'Identifier' &&
				(callee.object as AstNode).name === ref.ns &&
				readsProperty(callee, ref.member),
	);
}

/** Does a subtree hold a call of the door? */
function holdsDoorCall(node: unknown, refs: readonly DoorRef[]): boolean {
	let found = callsDoor(node as AstNode, refs);
	walkAst(node, [], (child) => {
		if (!found && callsDoor(child, refs)) found = true;
	});
	return found;
}

/** Names a `const x = [await] door(…)` binds: an `expect(x…)` on them is about the door. */
function doorResults(program: AstNode, refs: readonly DoorRef[]): Set<string> {
	const names = new Set<string>();
	walkAst(program.body, [], (node) => {
		if (node.type !== 'VariableDeclarator' || (node.id as AstNode).type !== 'Identifier') return;
		if (node.init && holdsDoorCall(node.init, refs)) names.add((node.id as AstNode).name as string);
	});
	return names;
}

/** The root name of `x`, `x.kind`, `x[0].y` — null for anything else. */
function rootName(node: AstNode): string | null {
	let current = node;
	while (current.type === 'MemberExpression') current = current.object as AstNode;
	return current.type === 'Identifier' ? (current.name as string) : null;
}

/** One `expect(subject)…` chain: the matcher names along it and every argument of its calls. */
interface ExpectChain {
	subject: AstNode;
	names: string[];
	args: AstNode[];
}

/** Every `expect(…)` chain of a program, read outward from the expect call. */
function expectChains(program: AstNode): ExpectChain[] {
	const chains: ExpectChain[] = [];
	walkAst(program.body, [], (node, ancestors) => {
		const callee = node.callee as AstNode | undefined;
		if (node.type !== 'CallExpression' || callee?.type !== 'Identifier' || callee.name !== 'expect')
			return;
		const chain: ExpectChain = {
			subject: (node.arguments as AstNode[])[0] ?? node,
			names: [],
			args: [],
		};
		let child: AstNode = node;
		for (let index = ancestors.length - 1; index >= 0; index--) {
			const parent = ancestors[index] as AstNode;
			if (parent.type === 'MemberExpression' && parent.object === child) {
				chain.names.push(nameOfProperty(parent));
			} else if (parent.type === 'CallExpression' && parent.callee === child) {
				chain.args.push(...(parent.arguments as AstNode[]));
			} else if (parent.type !== 'AwaitExpression') break;
			child = parent;
		}
		chains.push(chain);
	});
	return chains;
}

function nameOfProperty(member: AstNode): string {
	const property = member.property as AstNode;
	return member.computed === true ? '' : ((property.name as string | undefined) ?? '');
}

/** Is the chain's subject the door's answer: a call of it, or a name bound to one? */
function aboutDoor(chain: ExpectChain, refs: readonly DoorRef[], results: Set<string>): boolean {
	if (holdsDoorCall(chain.subject, refs)) return true;
	const root = rootName(chain.subject);
	return root !== null && results.has(root);
}

/** Does a subtree hold the string literal `text`? */
function holdsLiteral(node: unknown, text: string): boolean {
	let found = false;
	walkAst(node, [], (child) => {
		if (child.type === 'StringLiteral' && child.value === text) found = true;
	});
	return found;
}

/** R3: the test exists, imports the export from the door, and uses it. */
function testFindings(entry: ReaderEntry, tree: Tree): string[] {
	if (!tree.exists(entry.test)) return [`${entry.test}: test does not exist`];
	const source = tree.read(entry.test);
	const program = parseProgram(entry.test, source);
	const wired = doorRefs(entry, tree, source).some((ref) =>
		ref.kind === 'named'
			? bindingUsed(program, ref.local)
			: memberRead(program, ref.ns, ref.member),
	);
	return wired
		? []
		: [`${entry.test}: does not import and use '${entry.export}' from ${entry.door}`];
}

/** Does the door module import `Readout` from src/core/errors (outcome.ts or its index)? */
function importsReadout(entry: ReaderEntry, source: string, tree: Tree): boolean {
	const program = parseProgram(entry.door, source);
	const doors = new Set(['src/core/errors/outcome.ts', 'src/core/errors/index.ts']);
	const known = { has: (path: string) => doors.has(path) || tree.exists(path) };
	for (const statement of program.body as AstNode[]) {
		if (statement.type !== 'ImportDeclaration') continue;
		const target = resolveSpecifier(
			entry.door,
			(statement.source as AstNode).value as string,
			known,
		);
		if (target === null || !doors.has(target)) continue;
		for (const binding of statement.specifiers as AstNode[]) {
			const imported = binding.imported as AstNode | undefined;
			if (imported?.name === 'Readout' && (binding.local as AstNode).name === 'Readout')
				return true;
		}
	}
	return false;
}

/** The exported function declaration named `name` in a module, or null. */
function exportedFunction(program: AstNode, name: string): AstNode | null {
	for (const statement of program.body as AstNode[]) {
		const declaration = statement.declaration as AstNode | null | undefined;
		if (statement.type !== 'ExportNamedDeclaration' || !declaration) continue;
		if (declaration.type !== 'FunctionDeclaration') continue;
		if ((declaration.id as AstNode | null)?.name === name) return declaration;
	}
	return null;
}

/** `unavailable`: the door's declared return type names the outcome.ts `Readout`. */
function returnsReadout(entry: ReaderEntry, tree: Tree): boolean {
	const source = tree.read(entry.door);
	const fn = exportedFunction(parseProgram(entry.door, source), entry.export);
	const annotation = fn?.returnType as AstNode | null | undefined;
	if (annotation === null || annotation === undefined) return false;
	let names = false;
	walkAst(annotation, [], (node) => {
		if (node.type === 'Identifier' && node.name === 'Readout') names = true;
	});
	return names && importsReadout(entry, source, tree);
}

/**
 * R4: the test ASSERTS the answer on the door itself — an `expect(<door call or its result>)`
 * chain that, for `throw`, reaches `.rejects` / `.toThrow` with no `.not`, and for
 * `unavailable` carries the literal 'unavailable' in its matcher (and the door returns the
 * outcome.ts Readout). An assertion on another callee, or a negated one, proves nothing.
 */
function answerFindings(entry: ReaderEntry, tree: Tree): string[] {
	const source = tree.read(entry.test);
	const program = parseProgram(entry.test, source);
	const refs = doorRefs(entry, tree, source);
	const results = doorResults(program, refs);
	const onDoor = expectChains(program).filter(
		(chain) => !chain.names.includes('not') && aboutDoor(chain, refs, results),
	);
	if (entry.answer === 'unavailable') {
		const findings: string[] = [];
		if (!returnsReadout(entry, tree))
			findings.push(
				`${entry.door}#${entry.export}: answer 'unavailable' but its return type is not the outcome.ts Readout`,
			);
		if (!onDoor.some((chain) => chain.args.some((arg) => holdsLiteral(arg, 'unavailable'))))
			findings.push(
				`${entry.test}: answer 'unavailable' but no assertion of it on '${entry.export}'`,
			);
		return findings;
	}
	const asserts = onDoor.some(
		(chain) => chain.names.includes('rejects') || chain.names.includes('toThrow'),
	);
	return asserts
		? []
		: [
				`${entry.test}: answer 'throw' but no throw assertion on '${entry.export}' (.rejects / toThrow, never .not)`,
			];
}

/** Every finding of a registry over a tree, against the banked keys. */
function auditRegistry(
	entries: readonly ReaderEntry[],
	tree: Tree,
	pinned: ReadonlySet<string>,
): string[] {
	const findings: string[] = [];
	const seen = new Set<string>();
	entries.forEach((entry, index) => {
		const key = `${entry.door}#${entry.export}`;
		if (seen.has(key)) findings.push(`${key}: listed twice`);
		seen.add(key);
		if (!pinned.has(key)) findings.push(`${key}: not banked in PINNED_READERS`);
		const shape = shapeFindings(entry, index);
		findings.push(...shape);
		if (shape.length > 0) return;
		const door = doorFindings(entry, tree);
		const wiring = testFindings(entry, tree);
		findings.push(...door, ...wiring);
		if (door.length === 0 && wiring.length === 0) findings.push(...answerFindings(entry, tree));
	});
	for (const key of pinned)
		if (!seen.has(key)) findings.push(`${key}: banked but no longer listed`);
	return findings;
}

function loadRegistry(): ReaderEntry[] {
	const parsed = JSON.parse(REPO_TREE.read(REGISTRY)) as { readers?: unknown };
	if (!Array.isArray(parsed.readers)) throw new Error(`${REGISTRY}: 'readers' is not an array`);
	return parsed.readers as ReaderEntry[];
}

describe('authoritative-reader registry (Q1.3)', () => {
	test('every listed reader is a real export with a wired *_native fault test', () => {
		// the engine corpus the doors are read from was walked (a blind walk finds no door)
		expect(ENGINE.length).toBeGreaterThanOrEqual(ENGINE_SERVER_FLOOR);
		const entries = loadRegistry();
		// the floor: the corpus is the banked set, never empty
		expect(entries.length).toBe(PINNED_READERS.size);
		expect(PINNED_READERS.size).toBeGreaterThanOrEqual(2);
		expect(auditRegistry(entries, REPO_TREE, PINNED_READERS)).toEqual([]);
	});

	// ---- planted fixtures: each rule reds ----

	const DOOR = 'src/core/planted/reader.ts';
	const TEST = 'test/unit/planted_reader_native.test.ts';
	const good: ReaderEntry = {
		door: DOOR,
		export: 'readThing',
		test: TEST,
		answer: 'unavailable',
		reads: 'the planted durable store',
	};
	function planted(files: Record<string, string>): Tree {
		return {
			exists: (path) => path in files,
			read: (path) => {
				const text = files[path];
				if (text === undefined) throw new Error(`planted tree: no ${path}`);
				return text;
			},
		};
	}
	const KEY = `${DOOR}#readThing`;
	const PIN = new Set([KEY]);
	const doorText =
		"import type { Readout } from '../errors/outcome.ts';\nexport async function readThing(): Promise<Readout<number>> { return null as never; }\n";
	const wiredTest =
		"import { readThing } from '../../src/core/planted/reader.ts';\nexpect(await readThing()).toEqual({ kind: 'unavailable' });\n";

	test('a clean planted entry passes (named and namespace import)', () => {
		expect(auditRegistry([good], planted({ [DOOR]: doorText, [TEST]: wiredTest }), PIN)).toEqual(
			[],
		);
		const namespaced =
			"import * as door from '../../src/core/planted/reader.ts';\nexpect(await door.readThing()).toEqual({ kind: 'unavailable' });\n";
		expect(auditRegistry([good], planted({ [DOOR]: doorText, [TEST]: namespaced }), PIN)).toEqual(
			[],
		);
	});

	test('R1: a malformed entry reds', () => {
		const bad = { ...good, answer: 'empty', test: 'test/unit/planted_reader.test.ts' };
		const findings = auditRegistry([bad], planted({}), PIN);
		expect(findings.some((line) => line.includes('answer must be'))).toBe(true);
		expect(findings.some((line) => line.includes('_native.test.ts'))).toBe(true);
	});

	test('R1: a duplicate entry reds', () => {
		const tree = planted({ [DOOR]: doorText, [TEST]: wiredTest });
		expect(auditRegistry([good, good], tree, PIN)).toContain(`${KEY}: listed twice`);
	});

	test('R2: a door that does not export the name reds', () => {
		const tree = planted({ [DOOR]: 'export function other() {}\n', [TEST]: wiredTest });
		expect(auditRegistry([good], tree, PIN)).toContain(`${DOOR}: does not export 'readThing'`);
	});

	test('R3: a missing test, an unwired one, or a bare binding reds', () => {
		expect(auditRegistry([good], planted({ [DOOR]: doorText }), PIN)).toContain(
			`${TEST}: test does not exist`,
		);
		const unwired = "import { other } from '../../src/core/planted/reader.ts';\nother();\n";
		const unused = "import { readThing } from '../../src/core/planted/reader.ts';\n";
		const otherMember =
			"import * as door from '../../src/core/planted/reader.ts';\nawait door.other();\n";
		for (const text of [unwired, unused, otherMember]) {
			expect(auditRegistry([good], planted({ [DOOR]: doorText, [TEST]: text }), PIN)).toContain(
				`${TEST}: does not import and use 'readThing' from ${DOOR}`,
			);
		}
	});

	test("R4: 'unavailable' needs the outcome.ts Readout and an assertion of it on the door", () => {
		const bare = 'export async function readThing(): Promise<number[]> { return []; }\n';
		expect(auditRegistry([good], planted({ [DOOR]: bare, [TEST]: wiredTest }), PIN)).toContain(
			`${KEY}: answer 'unavailable' but its return type is not the outcome.ts Readout`,
		);
		const localAlias =
			'type Readout<T> = T;\nexport async function readThing(): Promise<Readout<number>> { return 1; }\n';
		expect(
			auditRegistry([good], planted({ [DOOR]: localAlias, [TEST]: wiredTest }), PIN),
		).toContain(`${KEY}: answer 'unavailable' but its return type is not the outcome.ts Readout`);
		const assertsOk =
			"import { readThing } from '../../src/core/planted/reader.ts';\nexpect(await readThing()).toEqual({ kind: 'ok' });\n";
		expect(auditRegistry([good], planted({ [DOOR]: doorText, [TEST]: assertsOk }), PIN)).toContain(
			`${TEST}: answer 'unavailable' but no assertion of it on 'readThing'`,
		);
		const viaResult =
			"import { readThing } from '../../src/core/planted/reader.ts';\nconst r = await readThing();\nexpect(r.kind).toBe('unavailable');\n";
		expect(auditRegistry([good], planted({ [DOOR]: doorText, [TEST]: viaResult }), PIN)).toEqual(
			[],
		);
	});

	test("R4: 'throw' needs a throw assertion ON the door, never negated", () => {
		const thrower = { ...good, answer: 'throw' };
		const run = (text: string) =>
			auditRegistry([thrower], planted({ [DOOR]: doorText, [TEST]: text }), PIN);
		const red = `${TEST}: answer 'throw' but no throw assertion on 'readThing' (.rejects / toThrow, never .not)`;
		const head = "import { readThing } from '../../src/core/planted/reader.ts';\n";
		expect(run(wiredTest)).toContain(red);
		expect(run(`${head}await readThing();\nawait expect(other()).rejects.toThrow();\n`)).toContain(
			red,
		);
		expect(run(`${head}expect(() => readThing()).not.toThrow();\n`)).toContain(red);
		expect(run(`${head}await expect(readThing()).rejects.toThrow();\n`)).toEqual([]);
		expect(run(`${head}expect(() => readThing()).toThrow('EIO');\n`)).toEqual([]);
	});

	test('R5: an unbanked addition, a removal and a swap red', () => {
		const tree = planted({ [DOOR]: doorText, [TEST]: wiredTest });
		expect(auditRegistry([good], tree, new Set())).toContain(
			`${KEY}: not banked in PINNED_READERS`,
		);
		expect(auditRegistry([], tree, PIN)).toContain(`${KEY}: banked but no longer listed`);
		const swapped = { ...good, export: 'readOther' };
		const findings = auditRegistry([swapped], tree, PIN);
		expect(findings).toContain(`${KEY}: banked but no longer listed`);
		expect(findings).toContain(`${DOOR}#readOther: not banked in PINNED_READERS`);
	});
});
