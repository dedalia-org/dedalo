/**
 * CONFIG CATALOG PURITY (plan Q3.10, 2026-12-20).
 *
 * The config catalog (`src/config/catalog/**`) is the census of every DEDALO_*
 * key: types, defaults, docs. It is read at import by the typed readers, the
 * renderer of `install/sample.env`, the docs generator and the runtime-path
 * census — so it must be DATA plus read-only probes. It used to hold the sticky
 * `legacy_dir_fallback` writer (`writeFileSync` + `mkdirSync` into
 * ts_state.json) inside `catalog/media.ts`; that moved to the config-layer leaf
 * `src/config/legacy_dir_default.ts`.
 *
 * Two legs, both over the AST (bindings, not spellings):
 *
 *  A. DIRECT — no catalog file may bind a filesystem WRITE. An `fs` module
 *     (`node:fs`, `fs`, `node:fs/promises`, `fs/promises`) may be imported only
 *     by NAMED value specifiers from the read allowlist; a namespace or default
 *     import, a `require`/`import()` of an fs module, `Bun.write` and any
 *     `.write`/`.writer` read off `Bun.file(...)` are refused — none of them can
 *     be proven read-only by binding.
 *
 *  B. REACHABLE — the static value-import closure of the catalog (imports,
 *     re-exports, literal `import()`/`require()`; `import type` excluded),
 *     followed through every repo module it reaches, may contain an fs-writing
 *     module ONLY if it is a named, reasoned WRITE DOOR. Each door must still
 *     be reached and still write (a stale door is red).
 *
 * Positive controls: planted sources prove each refusal shape goes red, and a
 * planted import chain proves leg B sees a write two hops away.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parse } from '@babel/parser';
import {
	type AstNode,
	literalSpecifier,
	nameOf,
	readsProperty,
	walkAst,
} from '../helpers/ast_walk.ts';
import { engineSourceFiles } from '../helpers/engine_source_corpus.ts';

const ROOT = resolve(import.meta.dir, '../..');
const CATALOG_DIR = join(ROOT, 'src/config/catalog');

/** A catalog that shrank below this is a broken lister, not a purer catalog. */
const CATALOG_FLOOR = 20;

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

/**
 * The fs-writing modules the catalog may REACH, each with why. A config build
 * that must record a decision does it through one of these, never inline.
 */
const WRITE_DOORS: Readonly<Record<string, string>> = {
	'src/config/legacy_dir_default.ts':
		'the sticky legacy-vs-modern directory decision is recorded once in ts_state.json by its one consumer call (buildMediaConfig / recordOntologyDataIoDefault), so a later config build or the update-time census returns the same answer',
};

type Finding = { file: string; line: number; what: string };
type ParsedModule = { writes: Finding[]; edges: string[] };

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

function isTypeOnlyImport(node: AstNode): boolean {
	if (node.importKind === 'type' || node.exportKind === 'type') return true;
	const specifiers = (node.specifiers as AstNode[] | undefined) ?? [];
	return (
		specifiers.length > 0 &&
		specifiers.every(
			(specifier) => specifier.importKind === 'type' || specifier.exportKind === 'type',
		)
	);
}

/** `require('x')` / `import('x')` — the literal specifier, or null. */
function loadedSpecifier(node: AstNode): string | null {
	if (node.type === 'ImportExpression') return literalSpecifier(node.source);
	if (node.type !== 'CallExpression') return null;
	const callee = node.callee as AstNode;
	if (callee.type === 'Import' || (callee.type === 'Identifier' && callee.name === 'require')) {
		return literalSpecifier((node.arguments as AstNode[])[0]);
	}
	return null;
}

/** `Bun.write(...)`, or `.write` / `.writer` read off `Bun.file(...)`. */
function bunWrite(node: AstNode): boolean {
	if (node.type !== 'MemberExpression' && node.type !== 'OptionalMemberExpression') return false;
	const object = node.object as AstNode;
	if (object.type === 'Identifier' && object.name === 'Bun') return readsProperty(node, 'write');
	if (!readsProperty(node, 'write') && !readsProperty(node, 'writer')) return false;
	if (object.type !== 'CallExpression') return false;
	const callee = object.callee as AstNode;
	return (
		(callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') &&
		(callee.object as AstNode).type === 'Identifier' &&
		(callee.object as AstNode).name === 'Bun' &&
		readsProperty(callee, 'file')
	);
}

/** Read one module: its fs writes and its value-import edges (raw specifiers). */
function readModule(source: string, file: string): ParsedModule {
	const program = parseSource(source, file);
	const writes: Finding[] = [];
	const edges: string[] = [];
	walkAst(program, [], (node) => {
		if (
			node.type === 'ImportDeclaration' ||
			node.type === 'ExportNamedDeclaration' ||
			node.type === 'ExportAllDeclaration'
		) {
			const from = literalSpecifier(node.source);
			if (from === null || isTypeOnlyImport(node)) return;
			if (!FS_MODULES.has(from)) {
				edges.push(from);
				return;
			}
			for (const specifier of (node.specifiers as AstNode[] | undefined) ?? []) {
				if (specifier.importKind === 'type' || specifier.exportKind === 'type') continue;
				if (specifier.type !== 'ImportSpecifier') {
					writes.push({
						file,
						line: lineOf(node),
						what: `${specifier.type} of '${from}' (cannot be proven read-only)`,
					});
					continue;
				}
				const imported = nameOf(specifier.imported);
				if (!READ_ALLOWLIST.has(imported)) {
					writes.push({ file, line: lineOf(node), what: `'${imported}' from '${from}'` });
				}
			}
			if (node.type === 'ExportAllDeclaration') {
				writes.push({ file, line: lineOf(node), what: `export * from '${from}'` });
			}
			return;
		}
		const loaded = loadedSpecifier(node);
		if (loaded !== null) {
			if (FS_MODULES.has(loaded))
				writes.push({ file, line: lineOf(node), what: `dynamic load of '${loaded}'` });
			else edges.push(loaded);
			return;
		}
		if (bunWrite(node)) writes.push({ file, line: lineOf(node), what: 'Bun write API' });
	});
	return { writes, edges };
}

/** A relative specifier resolved to a repo file; a package or `node:` builtin answers null. */
function resolveEdge(from: string, specifier: string): string | null {
	if (!specifier.startsWith('.')) return null;
	const base = resolve(dirname(from), specifier);
	for (const candidate of [base, `${base}.ts`, join(base, 'index.ts')]) {
		if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
	}
	throw new Error(
		`config_catalog_purity: ${relative(ROOT, from)} imports '${specifier}', which resolves to no file`,
	);
}

/** Every module reached from `entries` (entries included), with its fs writes. */
function closureWrites(
	entries: readonly string[],
	read: (path: string) => string,
	resolveTo: (from: string, specifier: string) => string | null = resolveEdge,
): Map<string, Finding[]> {
	const seen = new Map<string, Finding[]>();
	const queue = [...entries];
	while (queue.length > 0) {
		const path = queue.pop() as string;
		if (seen.has(path)) continue;
		const module = readModule(read(path), relative(ROOT, path));
		seen.set(path, module.writes);
		for (const specifier of module.edges) {
			const target = resolveTo(path, specifier);
			if (target !== null && !seen.has(target)) queue.push(target);
		}
	}
	return seen;
}

const fromDisk = (path: string): string => readFileSync(path, 'utf8');
/** The catalog: every engine source under src/config/catalog/ (the registered engine lister owns the walk). */
const CATALOG = engineSourceFiles().filter((path) => path.startsWith(`${CATALOG_DIR}/`));

describe('config catalog purity: no filesystem write in src/config/catalog/**', () => {
	test('the corpus is the catalog, not an empty glob', () => {
		expect(CATALOG.length).toBeGreaterThanOrEqual(CATALOG_FLOOR);
		expect(CATALOG.map((path) => relative(ROOT, path))).toContain('src/config/catalog/media.ts');
	});

	test('A. no catalog file binds an fs write', () => {
		const findings = CATALOG.flatMap(
			(path) => readModule(fromDisk(path), relative(ROOT, path)).writes,
		);
		expect(findings).toEqual([]);
	});

	test('B. the catalog reaches fs writes only through a named WRITE DOOR, and every door is live', () => {
		const reached = closureWrites(CATALOG, fromDisk);
		const writers = [...reached.entries()]
			.filter(([, writes]) => writes.length > 0)
			.map(([path]) => relative(ROOT, path))
			.sort();
		const undeclared = writers.filter((path) => WRITE_DOORS[path] === undefined);
		expect(undeclared).toEqual([]);
		const stale = Object.keys(WRITE_DOORS).filter((door) => !writers.includes(door));
		expect(stale).toEqual([]);
		for (const reason of Object.values(WRITE_DOORS))
			expect(reason.split(/\s+/).length).toBeGreaterThanOrEqual(12);
	});
});

describe('positive controls: each refusal shape goes red', () => {
	const writesOf = (source: string): Finding[] => readModule(source, 'planted.ts').writes;

	test('a named write import is red; a read import and a type import are green', () => {
		expect(writesOf(`import { writeFileSync } from 'node:fs';`)).toHaveLength(1);
		expect(writesOf(`import { mkdirSync as m } from 'fs';`)).toHaveLength(1);
		expect(writesOf(`import { writeFile } from 'node:fs/promises';`)).toHaveLength(1);
		expect(writesOf(`import { existsSync, readdirSync } from 'node:fs';`)).toEqual([]);
		expect(writesOf(`import type { Stats } from 'node:fs';`)).toEqual([]);
		expect(writesOf(`import { type Dirent, readFileSync } from 'node:fs';`)).toEqual([]);
	});

	test('namespace, default, re-export and dynamic loads of fs are red', () => {
		expect(writesOf(`import * as fs from 'node:fs';`)).toHaveLength(1);
		expect(writesOf(`import fs from 'fs';`)).toHaveLength(1);
		expect(writesOf(`export * from 'node:fs';`)).toHaveLength(1);
		expect(writesOf(`export { writeFileSync } from 'node:fs';`)).toHaveLength(1);
		expect(writesOf(`const fs = await import('node:fs');`)).toHaveLength(1);
		expect(writesOf(`const fs = require('fs');`)).toHaveLength(1);
	});

	test('Bun write APIs are red; a Bun.file read is green', () => {
		expect(writesOf(`await Bun.write('/x', 'y');`)).toHaveLength(1);
		expect(writesOf(`await Bun.file('/x').write('y');`)).toHaveLength(1);
		expect(writesOf(`const w = Bun.file('/x').writer();`)).toHaveLength(1);
		expect(writesOf(`const t = await Bun.file('/x').text();`)).toEqual([]);
	});

	test('leg B sees a write two hops away and lists it as an undeclared writer', () => {
		const planted: Record<string, string> = {
			[join(CATALOG_DIR, 'zz_planted.ts')]:
				`import { helper } from '../zz_middle.ts'; export const x = helper;`,
			[join(ROOT, 'src/config/zz_middle.ts')]: `export { helper } from './zz_leaf.ts';`,
			[join(ROOT, 'src/config/zz_leaf.ts')]:
				`import { writeFileSync } from 'node:fs'; export const helper = writeFileSync;`,
		};
		const read = (path: string): string => {
			const source = planted[path];
			if (source === undefined) throw new Error(`unplanted ${path}`);
			return source;
		};
		// The planted files are not on disk: resolve relative edges against the map.
		const resolveInMap = (from: string, specifier: string): string | null => {
			const target = resolve(dirname(from), specifier);
			return planted[target] === undefined ? null : target;
		};
		const reached = closureWrites([join(CATALOG_DIR, 'zz_planted.ts')], read, resolveInMap);
		const writers = [...reached.entries()]
			.filter(([, writes]) => writes.length > 0)
			.map(([path]) => relative(ROOT, path));
		expect(writers).toEqual(['src/config/zz_leaf.ts']);
	});
});
