/**
 * ONE MODULE PER dd_core_api ACTION (plan Q3.7, 2026-12-20).
 *
 * The dd_core_api handlers were one 2,626-line module, every body inline in one
 * object literal. Each action now
 * lives in `src/core/api/handlers/dd_core_api/<action>.ts`, exporting its
 * handler as `<camelCase action>Action`; `handlers/dd_core_api.ts` is the table
 * and nothing else. Read gates two actions share live in
 * `handlers/core_read_gates.ts`. This gate holds the layout to the REGISTRY:
 *
 *  1. BOTH WAYS — the dd_core_api actions dispatch.ts registers
 *     (`listRegisteredActions()`, the live registry) equal the action modules
 *     on disk (`engineSourceFilesRelative()`): an action without a module, or a
 *     module no action registers, is red.
 *  2. IDENTITY — the registered handler of each action IS its module's export
 *     (`===`), so no entry can be an inline body, a wrapper or another module's
 *     function under the right name.
 *  3. TABLE ONLY — `dd_core_api.ts` holds imports of the action modules (one
 *     `<camel>Action` from `./dd_core_api/<action>.ts` each), the ActionHandler
 *     type import and the one table whose every entry is `<action>: <camel>Action`
 *     — no declaration, no spread, no computed key, no inline function.
 *  4. SELF-CONTAINED — neither an action module nor core_read_gates.ts loads an
 *     action module or the table (static, re-export, `import()`, type position,
 *     `require` / `import x = require` / `import.meta.require`, `mock.module`;
 *     `.js`, extensionless, absolute and `file://` spellings resolved) — and ANY
 *     literal string in it that names one, whatever loader takes it: relative,
 *     absolute, repo-relative, a bare `<action>.ts` file name or a template's
 *     literal tail (`${dir}/save.ts`). FAIL CLOSED: a
 *     known loader whose argument is not a literal is refused — it cannot be
 *     judged. HONEST LIMIT: a name split across literals and handed to an
 *     unknown loader (`load('./sa' + 've.ts')`) is outside this census. Shared
 *     code goes to core_read_gates.ts, so the table stays the one place actions meet.
 *
 * Hermetic (no database): the registry is a static object; importing the
 * handlers connects nothing. Planted controls for every leg.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import { actionTableFor, listRegisteredActions } from '../../src/core/api/dispatch.ts';
import { type AstNode, literalSpecifier, walkAst } from '../helpers/ast_walk.ts';
import { engineSourceFilesRelative } from '../helpers/engine_source_corpus.ts';
import { asModuleFile, loadArgument } from '../helpers/module_loads.ts';

const ROOT = resolve(import.meta.dir, '../..');
const API_CLASS = 'dd_core_api';
const TABLE_FILE = 'src/core/api/handlers/dd_core_api.ts';
const ACTION_DIR = 'src/core/api/handlers/dd_core_api/';

/** Fewer registered dd_core_api actions than this = a broken derivation, not a small API. */
const ACTION_FLOOR = 10;

const camel = (action: string): string =>
	action.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
const exportNameOf = (action: string): string => `${camel(action)}Action`;

/** The action a module path names (its basename), or null when it is not an action module. */
function actionOfModule(path: string): string | null {
	if (!path.startsWith(ACTION_DIR) || !path.endsWith('.ts')) return null;
	const rest = path.slice(ACTION_DIR.length);
	return rest.includes('/') ? `<nested:${rest}>` : basename(rest, '.ts');
}

/** Leg 1: the two-way difference between the registered actions and the module set. */
function bothWays(
	registered: readonly string[],
	modules: readonly string[],
): { withoutModule: string[]; withoutAction: string[] } {
	const moduleSet = new Set(modules);
	const registeredSet = new Set(registered);
	return {
		withoutModule: registered.filter((action) => !moduleSet.has(action)).sort(),
		withoutAction: modules.filter((action) => !registeredSet.has(action)).sort(),
	};
}

function parseProgram(source: string, file: string): AstNode {
	try {
		return parse(source, { sourceType: 'module', plugins: ['typescript'] })
			.program as unknown as AstNode;
	} catch (error) {
		throw new Error(`${file}: cannot parse (${String(error)}) — the gate fails closed`);
	}
}

const nameOf = (node: unknown): string => {
	const named = node as { name?: unknown; value?: unknown } | undefined;
	return String(named?.name ?? named?.value ?? '');
};

/** Leg 3: every statement / entry of the table file that is not the bare table. */
function tableShapeFindings(source: string): string[] {
	const findings: string[] = [];
	const program = parseProgram(source, TABLE_FILE);
	/** local name → the action module it was imported from. */
	const importedFrom = new Map<string, string>();
	let tables = 0;
	for (const statement of (program.body as AstNode[]) ?? []) {
		if (statement.type === 'ImportDeclaration') {
			const from = literalSpecifier(statement.source) ?? '';
			const specifiers = (statement.specifiers as AstNode[]) ?? [];
			if (statement.importKind === 'type' && from === '../handler_context.ts') continue;
			const action = from.startsWith('./dd_core_api/') ? basename(from, '.ts') : null;
			const only = specifiers.length === 1 ? specifiers[0] : undefined;
			if (
				action === null ||
				from !== `./dd_core_api/${action}.ts` ||
				only?.type !== 'ImportSpecifier' ||
				nameOf(only.imported) !== exportNameOf(action) ||
				nameOf(only.local) !== exportNameOf(action)
			) {
				findings.push(
					`an import that is not one action module's handler: ${source.slice(statement.start as number, statement.end as number)}`,
				);
				continue;
			}
			importedFrom.set(exportNameOf(action), action);
			continue;
		}
		const declaration =
			statement.type === 'ExportNamedDeclaration'
				? (statement.declaration as AstNode | null)
				: null;
		const declarator = (declaration?.declarations as AstNode[] | undefined)?.[0];
		const init = declarator?.init as AstNode | undefined;
		if (
			declaration?.type !== 'VariableDeclaration' ||
			declaration.kind !== 'const' ||
			(declaration.declarations as AstNode[]).length !== 1 ||
			nameOf(declarator?.id) !== 'coreApiActions' ||
			init?.type !== 'ObjectExpression'
		) {
			findings.push(
				`a statement that is not the table: ${String(statement.type)} at line ${(statement.loc as { start: { line: number } }).start.line}`,
			);
			continue;
		}
		tables++;
		for (const property of (init.properties as AstNode[]) ?? []) {
			const key =
				property.type === 'ObjectProperty' && property.computed !== true
					? nameOf(property.key)
					: null;
			const value = property.value as AstNode | undefined;
			if (key === null || value?.type !== 'Identifier') {
				findings.push(
					`a table entry that is not \`<action>: <camel>Action\`: ${source.slice(property.start as number, property.end as number).slice(0, 80)}`,
				);
				continue;
			}
			if (nameOf(value) !== exportNameOf(key) || importedFrom.get(nameOf(value)) !== key) {
				findings.push(
					`table entry '${key}' is not the handler of ./dd_core_api/${key}.ts (${nameOf(value)})`,
				);
			}
		}
	}
	if (tables !== 1) findings.push(`expected exactly one coreApiActions table, found ${tables}`);
	return findings;
}

const SHARED_GATES_FILE = 'src/core/api/handlers/core_read_gates.ts';

/**
 * `mock.module` as planted SOURCE TEXT: spelled indirectly so mock_isolation's
 * scanner (it reads `mock.module(` in code) does not take a planted string for a call.
 */
const MOCK_MODULE = ['mock', 'module'].join('.');

/**
 * Leg 4 — FAIL CLOSED: every load in `file` whose target is another action
 * module, the table file, or the action directory itself, and every load whose
 * argument is not a literal (a computed path cannot be judged, so it is refused:
 * an action module or the shared gates file loads by literal only).
 */
function siblingImports(source: string, file: string): string[] {
	const reached: string[] = [];
	walkAst(parseProgram(source, file), [], (node) => {
		const argument = loadArgument(node);
		if (argument === undefined || argument === null) return;
		const specifier = literalSpecifier(argument);
		if (specifier === null) {
			const line = (node.loc as { start: { line: number } } | undefined)?.start.line ?? 0;
			reached.push(`<non-literal load at line ${line}>`);
			return;
		}
		const target = forbiddenTarget(file, specifier);
		if (target !== null) reached.push(target);
	});
	// Judge the TARGET, not the loader spelling: ANY literal in the module that
	// names an action module, the table or the action directory is a reach,
	// whatever loads it (a loader this census does not know included).
	walkAst(parseProgram(source, file), [], (node) => {
		if (loadArgument(node) !== undefined) return; // judged above
		// A template's literal parts are judged too: the whole part (`./`,
		// `./dd_core_api/`, `/src/core/api/handlers/dd_core_api.ts`) AND its last
		// segment (`${dir}/save.ts` → `save.ts`, `${here}/../dd_core_api.ts`).
		const texts: string[] = [];
		if (node.type === 'TemplateElement') {
			const cooked = String((node.value as { cooked?: unknown } | undefined)?.cooked ?? '');
			texts.push(cooked, cooked.replace(/^.*\//, ''));
		} else {
			const literal = literalSpecifier(node);
			if (literal !== null) texts.push(literal);
		}
		for (const text of texts) {
			if (text === '') continue;
			// Only a PATH-shaped literal is resolved (a bare `.`/`..` is judged when a loader takes it).
			const pathShaped = /^(?:\.{1,2}\/|\/|file:\/\/)/.test(text);
			const target = (pathShaped ? forbiddenTarget(file, text) : null) ?? namedTarget(text);
			if (target !== null) reached.push(target);
		}
	});
	return [...new Set(reached)].sort();
}

/**
 * A NON-relative literal that names an action module or the table anyway: a
 * repo-relative path (`src/core/api/handlers/dd_core_api/save.ts`, `.js` or none)
 * or a bare file name of a registered action module (`'save.ts'` — the last
 * segment of a `join(dir, 'save.ts')`).
 */
function namedTarget(text: string): string | null {
	// The action DIRECTORY, spelled repo-relative or absolute (`…/dd_core_api/`, a template part).
	if (/(?:^|\/)src\/core\/api\/handlers\/dd_core_api\/$/.test(text)) return ACTION_DIR.slice(0, -1);
	const repo =
		/(?:^|\/)(src\/core\/api\/handlers\/dd_core_api(?:\/\w+)?)(?:\.(?:ts|js|mjs))?$/.exec(text);
	if (repo !== null) {
		const path = asModuleFile(repo[1] as string);
		if (path === TABLE_FILE || actionOfModule(path) !== null) return path;
	}
	const bare = /^(\w+)\.(?:ts|js|mjs)$/.exec(text);
	if (bare !== null && bare[1] === 'dd_core_api') return TABLE_FILE;
	return bare !== null && registered.includes(bare[1] as string)
		? `${ACTION_DIR}${bare[1]}.ts`
		: null;
}

/** The action module / table / action directory a path written in `file` names, or null. */
function forbiddenTarget(file: string, specifier: string): string | null {
	let absolute: string;
	if (specifier.startsWith('file://')) absolute = fileURLToPath(specifier);
	else if (specifier.startsWith('/')) absolute = resolve(specifier);
	else if (/^\.{1,2}(?:\/|$)/.test(specifier)) absolute = resolve(ROOT, file, '..', specifier);
	else return null; // a package or a bare name — namedTarget judges the latter
	if (!absolute.startsWith(`${ROOT}/`)) return null;
	const resolved = absolute.slice(ROOT.length + 1);
	if (`${resolved}/` === ACTION_DIR) return resolved;
	const target = asModuleFile(resolved);
	if (target === file) return null;
	return target === TABLE_FILE || actionOfModule(target) !== null ? target : null;
}

const registered = listRegisteredActions()
	.filter((entry) => entry.apiClass === API_CLASS)
	.map((entry) => entry.action);
const moduleFiles = engineSourceFilesRelative().filter((path) => actionOfModule(path) !== null);
const moduleActions = moduleFiles.map((path) => actionOfModule(path) as string);

describe('dd_core_api: one module per action, the table nothing else (plan Q3.7)', () => {
	test('1. the registered actions equal the action modules, both ways', () => {
		expect(registered.length).toBeGreaterThanOrEqual(ACTION_FLOOR);
		expect(moduleActions.length).toBeGreaterThanOrEqual(ACTION_FLOOR);
		expect(bothWays(registered, moduleActions)).toEqual({ withoutModule: [], withoutAction: [] });
	});

	test('2. each registered handler IS its module export', async () => {
		const table = actionTableFor(API_CLASS) ?? {};
		const mismatched: string[] = [];
		for (const action of registered) {
			const module = (await import(join(ROOT, `${ACTION_DIR}${action}.ts`))) as Record<
				string,
				unknown
			>;
			const handler = module[exportNameOf(action)];
			if (typeof handler !== 'function' || table[action] !== handler) mismatched.push(action);
		}
		expect(registered.length).toBeGreaterThanOrEqual(ACTION_FLOOR);
		expect(mismatched).toEqual([]);
	});

	test('3. the table file holds the table and nothing else', () => {
		const source = readFileSync(join(ROOT, TABLE_FILE), 'utf8');
		expect(source).toContain('export const coreApiActions');
		expect(tableShapeFindings(source)).toEqual([]);
	});

	test('4. no action module (nor the shared gates file) loads an action module or the table', () => {
		const reached = [...moduleFiles, SHARED_GATES_FILE].flatMap((file) =>
			siblingImports(readFileSync(join(ROOT, file), 'utf8'), file).map(
				(target) => `${file} -> ${target}`,
			),
		);
		expect(moduleFiles.length).toBeGreaterThanOrEqual(ACTION_FLOOR);
		expect(reached).toEqual([]);
	});

	test('planted controls: each leg goes red on its violation', () => {
		// leg 1
		expect(bothWays(['read', 'save'], ['read'])).toEqual({
			withoutModule: ['save'],
			withoutAction: [],
		});
		expect(bothWays(['read'], ['read', 'stray'])).toEqual({
			withoutModule: [],
			withoutAction: ['stray'],
		});
		expect(actionOfModule(`${ACTION_DIR}x/y.ts`)).toBe('<nested:x/y.ts>');
		// leg 3
		const ok = `import type { ActionHandler } from '../handler_context.ts';
import { readAction } from './dd_core_api/read.ts';
export const coreApiActions: Record<string, ActionHandler> = { read: readAction };`;
		expect(tableShapeFindings(ok)).toEqual([]);
		expect(
			tableShapeFindings(ok.replace('{ read: readAction }', '{ read: async () => ({}) as never }')),
		).toHaveLength(1);
		expect(
			tableShapeFindings(ok.replace('{ read: readAction }', '{ save: readAction }')),
		).toHaveLength(1);
		expect(
			tableShapeFindings(ok.replace('{ read: readAction }', '{ read: readAction, ...extra }')),
		).toHaveLength(1);
		expect(
			tableShapeFindings(ok.replace('{ read: readAction }', "{ ['read']: readAction }")),
		).toHaveLength(1);
		expect(tableShapeFindings(`${ok}\nfunction helper() {}`)).toHaveLength(1);
		expect(
			tableShapeFindings(ok.replace("'./dd_core_api/read.ts'", "'./dd_core_api/save.ts'")),
		).toHaveLength(2);
		expect(tableShapeFindings(`import { x } from '../x.ts';\n${ok}`)).toHaveLength(1);
		expect(
			tableShapeFindings(ok.replace('export const coreApiActions', 'export let coreApiActions')),
		).toHaveLength(2);
		// leg 4
		const file = `${ACTION_DIR}read.ts`;
		expect(siblingImports(`import { x } from './save.ts';`, file)).toEqual([
			`${ACTION_DIR}save.ts`,
		]);
		expect(siblingImports(`export { x } from './save.ts';`, file)).toHaveLength(1);
		expect(siblingImports(`const m = await import('./save.ts');`, file)).toHaveLength(1);
		expect(siblingImports(`type T = import('./save.ts').X;`, file)).toHaveLength(1);
		expect(siblingImports(`import { g } from '../core_read_gates.ts';`, file)).toEqual([]);
		expect(siblingImports(`import { x } from './save';`, file)).toEqual([`${ACTION_DIR}save.ts`]);
		expect(siblingImports(`import { x } from './save.js';`, file)).toEqual([
			`${ACTION_DIR}save.ts`,
		]);
		expect(siblingImports(`const m = require('./save.ts');`, file)).toHaveLength(1);
		expect(siblingImports(`${MOCK_MODULE}('./save.ts', () => ({}));`, file)).toHaveLength(1);
		expect(siblingImports(`import { coreApiActions } from '../dd_core_api.ts';`, file)).toEqual([
			TABLE_FILE,
		]);
		expect(siblingImports(`await import(join(import.meta.dir, 'save.ts'));`, file)).toEqual([
			'<non-literal load at line 1>',
			`${ACTION_DIR}save.ts`,
		]);
		expect(siblingImports('await import(`./${name}.ts`);', file)).toEqual([
			'<non-literal load at line 1>',
			ACTION_DIR.slice(0, -1),
		]);
		expect(siblingImports(`import save = require('./save.ts');`, file)).toEqual([
			`${ACTION_DIR}save.ts`,
		]);
		expect(siblingImports(`const m = import.meta.require('./save.ts');`, file)).toHaveLength(1);
		expect(siblingImports(`const m = module.require('./save');`, file)).toHaveLength(1);
		expect(siblingImports(`await import('${ROOT}/${ACTION_DIR}save.ts');`, file)).toHaveLength(1);
		// An unknown loader still names its target.
		expect(siblingImports(`const m = loadLater('./save.ts');`, file)).toEqual([
			`${ACTION_DIR}save.ts`,
		]);
		expect(siblingImports(`import { sql } from '../../../db/postgres.ts';`, file)).toEqual([]);
		expect(siblingImports(`loadLater(join(import.meta.dir, 'save.ts'));`, file)).toEqual([
			`${ACTION_DIR}save.ts`,
		]);
		expect(siblingImports(`loadLater('src/core/api/handlers/dd_core_api/save.ts');`, file)).toEqual(
			[`${ACTION_DIR}save.ts`],
		);
		expect(siblingImports(`loadLater('file://${ROOT}/${ACTION_DIR}save.ts');`, file)).toEqual([
			`${ACTION_DIR}save.ts`,
		]);
		expect(
			siblingImports(
				`await import('${ROOT}/src/core/api/handlers/x/../dd_core_api//save.ts');`,
				file,
			),
		).toEqual([`${ACTION_DIR}save.ts`]);
		expect(siblingImports(`const label = 'notes.ts';`, file)).toEqual([]); // not an action
		expect(siblingImports(`const here = '.';\nconst up = '..';`, file)).toEqual([]); // not a load
		expect(siblingImports('loadLater(`${dir}/save.ts`);', file)).toEqual([`${ACTION_DIR}save.ts`]);
		// A template naming the action directory or the table is a reach too.
		expect(siblingImports('loadLater(`./${name}.ts`);', file)).toEqual([ACTION_DIR.slice(0, -1)]);
		expect(siblingImports('loadLater(`${here}/../dd_core_api.ts`);', file)).toEqual([TABLE_FILE]);
		expect(
			siblingImports('loadLater(`${root}/src/core/api/handlers/dd_core_api.ts`);', file),
		).toEqual([TABLE_FILE]);
		expect(siblingImports('loadLater(`./dd_core_api/${name}.ts`);', SHARED_GATES_FILE)).toEqual([
			ACTION_DIR.slice(0, -1),
		]);
		expect(
			siblingImports(
				'loadLater(`${root}/src/core/api/handlers/dd_core_api/${name}.ts`);',
				SHARED_GATES_FILE,
			),
		).toEqual([ACTION_DIR.slice(0, -1)]);
		// The loader branches fail closed on a non-literal argument.
		expect(siblingImports('const m = import.meta.require(name);', file)).toEqual([
			'<non-literal load at line 1>',
		]);
		expect(siblingImports('const m = module.require(name);', file)).toEqual([
			'<non-literal load at line 1>',
		]);
		// The shared gates file is judged too.
		expect(
			siblingImports(`export { saveAction } from './dd_core_api/save.ts';`, SHARED_GATES_FILE),
		).toEqual([`${ACTION_DIR}save.ts`]);
		expect(
			siblingImports(`import { readAction } from './dd_core_api/read';`, SHARED_GATES_FILE),
		).toHaveLength(1);
	});
});
