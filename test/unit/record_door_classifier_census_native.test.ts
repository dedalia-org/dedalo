/**
 * THE RECORD DOOR'S REFUSAL CLASSIFIER IS ONE — census (W5 review 3 #2/#9/#10,
 * review 4 #3/#4, review 5 #1/#3/#4, review 6 #1/#2).
 *
 * write_door.ts `isRecordDoorRefusal` / `isMembershipRefusal` are THE classifiers
 * of a write-door refusal: a batch door (a sweep, an import, a revert, an
 * ingest) skips and reports such a row and goes on. A door that matched an exact
 * code instead (`error.code === 'request.invalid'`, or `perm.*` alone) let step
 * 4b's `request.invalid_data` — the section-membership law — abort a
 * multi-section run on its first foreign row (WC-2026-11-30-write-door-membership).
 *
 * THE LAW, derived from the source (Babel AST, not a spelling list): in every
 * src/ + tools/ + scripts/ module (the write-path corpus, test/helpers/write_path_corpus.ts)
 * that calls `authorizeRecordAccess` — by its name, an ALIASED
 * import or a NAMESPACE member, static or a `const … = await import(…)`
 * declarator — an INLINE test of a door code family must sit
 * in a scope (its nearest `catch` clause, else its function) that ALSO calls one
 * of the two classifiers (aliases resolved too); else it is a named exemption
 * below, with its reason, PINNED to its exact count of unclassified rows: one
 * more row in an exempt unit is an offender, one fewer a stale exemption
 * (shrink-only).
 *
 * An inline door-code test is any of (a "code read" is `<x>.code`, or a local
 * bound from one — `const { code } = error`, `const code = error.code` — seen
 * through TS wrappers `as` / `!` / `satisfies` / `<T>` and on the left of
 * `??` / `||`; the code LITERAL — comparison operand, `case` test, `startsWith`
 * argument — is seen through the same wrappers, `'perm.denied' as Code`):
 *   - `<code read> ===|!==|==|!= 'perm…' | 'request.invalid…'` (either side);
 *   - `<code read>.startsWith('perm…' | 'request…')`;
 *   - `switch (<code read>)` with a `case 'perm…' | 'request.invalid…'`;
 *   - `<anything>.includes(<code read>)` / `<anything>.has(<code read>)` (a list
 *     or Set lookup of codes — over-approximate on purpose: exempt with a reason);
 *   - a regex literal naming `perm` / `request` `.test(<code read>)`.
 * PLANTED CONTROLS: one in-memory offender per shape, each named by the detector
 * (and its classified twin not), so a blind detector cannot pass.
 *
 * A corpus file that does not PARSE is red (no error recovery: a partial walk
 * would silently skip what it could not read).
 *
 * FLOOR: the walk must see the door's known adopters — every batch door this
 * change rewired.
 *
 * HONEST LIMITS: the scope rule is per catch/function — a scope that calls a
 * classifier is "classified" even if an earlier inline test in it re-throws (the
 * outcome gates update_cache_foreign_row_native / propagate_foreign_row_native
 * drive two adopters end to end); a code test in a helper FUNCTION outside any
 * door-calling file is out of the corpus; a `.code` read through a computed or
 * dynamic property is not seen; a dynamic import bound any other way
 * (`.then(m => …)`, a namespace destructured on a later line) is not seen.
 *
 * Mutation-checked: reverting any adopter (bulk_revert_records mayWriteWipedKeys,
 * bulk_revert_undo authorizeKeyWrite, companion_writes companionGrant,
 * pdf_transcription transcriptionGrant, tool_transcription
 * isBackgroundSaveRefusal, update_cache, rdf import) to the exact-code match is red.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import { type AstNode, literalSpecifier, nameOf, walkAst } from '../helpers/ast_walk.ts';
import { WRITE_PATH_CORPUS_FLOOR, writePathSourceFiles } from '../helpers/write_path_corpus.ts';

const ROOT = join(import.meta.dir, '..', '..');
const DOOR_FILE = 'src/core/security/write_door.ts';
const DOOR = 'authorizeRecordAccess';
const CLASSIFIERS = new Set(['isRecordDoorRefusal', 'isMembershipRefusal']);

/**
 * Units (`file#function`) that test a door code inline WITHOUT the classifier —
 * and why that is right — PINNED to their exact count of unclassified rows, so a
 * NEW unclassified test inside an exempt unit is red (an exemption is per row
 * count, not a blanket over the function).
 */
const EXEMPT: Readonly<Record<string, { reason: string; rows: number }>> = {
	'src/core/tools/import_execute.ts#recordDoorRefusal': {
		rows: 1,
		reason:
			'a RECORD-level door (no component_tipo): step 4b is unreachable, and the address is one the importer itself matched or minted — only a perm.* verdict is a per-record refusal; anything else rolls the record back and the run reports it.',
	},
	'src/core/ontology/hierarchy_state.ts#principalRootNameWriter': {
		rows: 1,
		reason:
			'ONE target per call — the hierarchy’s own term component on its own root record (the ontology names both, never a payload). A membership refusal here is a misconfigured hierarchy, not a foreign row of a batch: it propagates loudly instead of being reported as a permission verdict.',
	},
	'src/core/ontology/hierarchy_state.ts#mintRootTerm': {
		rows: 1,
		reason:
			'classifies the CREATE rule’s refusal of a root term (mintDeclaredRootTerm — a section-level create, no component target): step 4b never answers it.',
	},
	'src/core/tools/security.ts#toCheck': {
		rows: 1,
		reason:
			'the DECLARATIVE tool gate of ONE request (a kind’s up-front check, before the handler), not a batch: it maps perm.denied / perm.out_of_scope / request.invalid to the kind’s wire sentence and lets every other code — step 4b’s request.invalid_data included — propagate as the refusal it is (no row to skip).',
	},
	'src/core/relations/save.ts#isConstraintRefusal': {
		rows: 1,
		reason:
			'a FALSE POSITIVE of the deliberately over-approximate `.has(<code read>)` shape: `PHP_ERA_DROPS.has(outcome.code)` reads a relation-insert constraint verdict’s code (RelationInsertRefusalCode), never a write-door refusal — the ONE predicate both insert doors (validateRelationInsertVerdict, validateRelationInsertsInOrder, RCZ-004) share, so the false positive has one home.',
	},
};

/** The batch doors that adopted the classifier (W5 review #7/#9, c09d905a7a) — the walk's floor. */
const ADOPTERS: readonly string[] = [
	'src/core/media/ingest/companion_writes.ts',
	'src/core/media/ingest/pdf_transcription.ts',
	'tools/tool_import_rdf/server/rdf_import_execute.ts',
	'tools/tool_propagate_component_data/server/index.ts',
	'tools/tool_time_machine/server/bulk_revert_records.ts',
	'tools/tool_time_machine/server/bulk_revert_undo.ts',
	'tools/tool_transcription/server/index.ts',
	'tools/tool_update_cache/server/index.ts',
];

const FUNCTION_TYPES = new Set([
	'FunctionDeclaration',
	'FunctionExpression',
	'ArrowFunctionExpression',
	'ObjectMethod',
	'ClassMethod',
	'ClassPrivateMethod',
]);

/** The registered write-path corpus (src/, tools/, scripts/), minus gates' own trees and the door. */
function corpus(files: readonly string[]): string[] {
	return files.filter(
		(path) => !path.includes('/tests/') && !path.includes('/test/') && path !== DOOR_FILE,
	);
}

/** How this module names the door and the classifiers: local names + namespace objects. */
interface Bindings {
	door: Set<string>;
	classifiers: Set<string>;
	namespaces: Set<string>;
	/** Locals bound from a `.code` read (`const { code } = e`, `const c = e.code`). */
	codeLocals: Set<string>;
}

function bindingsOf(program: AstNode): Bindings {
	const bindings: Bindings = {
		door: new Set([DOOR]),
		classifiers: new Set(CLASSIFIERS),
		namespaces: new Set(),
		codeLocals: new Set(),
	};
	walkAst(program, [], (node) => {
		if (node.type === 'ImportDeclaration') {
			const from = literalSpecifier(node.source) ?? '';
			if (!from.endsWith('security/write_door.ts') && !from.endsWith('security/write_door')) return;
			for (const specifier of node.specifiers as AstNode[]) {
				const local = nameOf(specifier.local);
				if (specifier.type === 'ImportNamespaceSpecifier') bindings.namespaces.add(local);
				if (specifier.type !== 'ImportSpecifier') continue;
				const imported = nameOf(specifier.imported);
				if (imported === DOOR) bindings.door.add(local);
				if (CLASSIFIERS.has(imported)) bindings.classifiers.add(local);
			}
		}
		if (node.type === 'VariableDeclarator') {
			const id = node.id as AstNode;
			if (isDoorModuleImport(node.init)) bindDynamicImport(id, bindings);
			if (id.type === 'ObjectPattern') {
				for (const property of id.properties as AstNode[]) {
					if (property.type === 'ObjectProperty' && nameOf(property.key) === 'code') {
						const value = property.value as AstNode;
						if (value.type === 'Identifier') bindings.codeLocals.add(nameOf(value));
						if (value.type === 'AssignmentPattern') bindings.codeLocals.add(nameOf(value.left));
					}
				}
			}
			if (id.type === 'Identifier' && isMemberCodeRead(unwrap(node.init))) {
				bindings.codeLocals.add(nameOf(id));
			}
		}
	});
	return bindings;
}

const isDoorModule = (from: string): boolean =>
	from.endsWith('security/write_door.ts') || from.endsWith('security/write_door');

/** Is `node` (through `await` and TS wrappers) a dynamic `import('…write_door…')`? */
function isDoorModuleImport(node: unknown): boolean {
	let call = unwrap(node) as AstNode | undefined | null;
	if (call?.type === 'AwaitExpression') call = unwrap(call.argument) as AstNode | undefined | null;
	if (call?.type === 'ImportExpression') return isDoorModule(literalSpecifier(call.source) ?? '');
	if (call?.type !== 'CallExpression' || (call.callee as AstNode).type !== 'Import') return false;
	return isDoorModule(literalSpecifier((call.arguments as AstNode[])[0]) ?? '');
}

/** `const { authorizeRecordAccess: door } = await import(…)` / `const wd = await import(…)`. */
function bindDynamicImport(id: AstNode, bindings: Bindings): void {
	if (id.type === 'Identifier') {
		bindings.namespaces.add(nameOf(id));
		return;
	}
	if (id.type !== 'ObjectPattern') return;
	for (const property of id.properties as AstNode[]) {
		if (property.type !== 'ObjectProperty') continue;
		const imported = nameOf(property.key);
		const value = property.value as AstNode;
		const local = nameOf(value.type === 'AssignmentPattern' ? value.left : value);
		if (imported === DOOR) bindings.door.add(local);
		if (CLASSIFIERS.has(imported)) bindings.classifiers.add(local);
	}
}

const TS_WRAPPERS = new Set([
	'TSAsExpression',
	'TSNonNullExpression',
	'TSSatisfiesExpression',
	'TSTypeAssertion',
	'ParenthesizedExpression',
]);

/** Strip TS wrappers (`as` / `!` / `satisfies` / `<T>`) and take the LEFT of `??` / `||`. */
function unwrap(node: unknown): unknown {
	let current = node as AstNode | undefined | null;
	for (;;) {
		if (current && TS_WRAPPERS.has(current.type)) current = current.expression as AstNode;
		else if (current?.type === 'LogicalExpression' && current.operator !== '&&') {
			current = current.left as AstNode;
		} else return current;
	}
}

/** A string literal operand, seen through the same wrappers (`'perm.denied' as Code`). */
const literalOf = (node: unknown): string | null => literalSpecifier(unwrap(node));

function isMemberCodeRead(node: unknown): boolean {
	const member = unwrap(node) as AstNode | undefined | null;
	if (member?.type !== 'MemberExpression' && member?.type !== 'OptionalMemberExpression') {
		return false;
	}
	const property = member.property as AstNode;
	return member.computed !== true && property.type === 'Identifier' && property.name === 'code';
}

function isCodeRead(node: unknown, bindings: Bindings): boolean {
	const identifier = unwrap(node) as AstNode | undefined | null;
	if (identifier?.type === 'Identifier' && bindings.codeLocals.has(nameOf(identifier))) return true;
	return isMemberCodeRead(node);
}

const DOOR_FAMILY = (literal: string | null): boolean =>
	literal !== null && (literal.startsWith('perm') || literal.startsWith('request.invalid'));
const DOOR_PREFIX = (literal: string | null): boolean =>
	literal !== null && (literal.startsWith('perm') || literal.startsWith('request'));

/** `<callee object>.<method>(…)`'s method name, or ''. */
function methodOf(node: AstNode): { method: string; object: AstNode | null } {
	if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') {
		return { method: '', object: null };
	}
	const callee = node.callee as AstNode;
	if (callee.type !== 'MemberExpression' && callee.type !== 'OptionalMemberExpression') {
		return { method: '', object: null };
	}
	const property = callee.property as AstNode;
	return {
		method: callee.computed !== true && property.type === 'Identifier' ? nameOf(property) : '',
		object: callee.object as AstNode,
	};
}

/** Is `node` an inline test of a door code family? */
function isInlineDoorCodeTest(node: AstNode, bindings: Bindings): boolean {
	if (
		node.type === 'BinaryExpression' &&
		['===', '!==', '==', '!='].includes(node.operator as string)
	) {
		return (
			(isCodeRead(node.left, bindings) && DOOR_FAMILY(literalOf(node.right))) ||
			(isCodeRead(node.right, bindings) && DOOR_FAMILY(literalOf(node.left)))
		);
	}
	if (node.type === 'SwitchStatement') {
		return (
			isCodeRead(node.discriminant, bindings) &&
			(node.cases as AstNode[]).some((switchCase) => DOOR_FAMILY(literalOf(switchCase.test)))
		);
	}
	const { method, object } = methodOf(node);
	const args = (node.arguments as unknown[] | undefined) ?? [];
	if (method === 'startsWith') {
		return isCodeRead(object, bindings) && DOOR_PREFIX(literalOf(args[0]));
	}
	if (method === 'includes' || method === 'has') return isCodeRead(args[0], bindings);
	if (method === 'test' && object?.type === 'RegExpLiteral') {
		const pattern = String(object.pattern ?? '');
		return isCodeRead(args[0], bindings) && /perm|request/.test(pattern);
	}
	return false;
}

/** Does `node` call `authorizeRecordAccess` (bare, aliased, or a namespace member)? */
function isDoorCall(node: AstNode, bindings: Bindings): boolean {
	if (node.type !== 'CallExpression') return false;
	const callee = node.callee as AstNode;
	if (callee.type === 'Identifier') return bindings.door.has(nameOf(callee));
	if (callee.type !== 'MemberExpression') return false;
	return (
		(callee.object as AstNode).type === 'Identifier' &&
		bindings.namespaces.has(nameOf(callee.object)) &&
		nameOf(callee.property) === DOOR
	);
}

function isClassifierCall(node: AstNode, bindings: Bindings): boolean {
	if (node.type !== 'CallExpression') return false;
	const callee = node.callee as AstNode;
	if (callee.type === 'Identifier') return bindings.classifiers.has(nameOf(callee));
	return (
		callee.type === 'MemberExpression' &&
		(callee.object as AstNode).type === 'Identifier' &&
		bindings.namespaces.has(nameOf(callee.object)) &&
		CLASSIFIERS.has(nameOf(callee.property))
	);
}

function callsClassifier(scope: AstNode, bindings: Bindings): boolean {
	let found = false;
	walkAst(scope, [], (node) => {
		if (isClassifierCall(node, bindings)) found = true;
	});
	return found;
}

function unitName(ancestors: readonly AstNode[]): string {
	for (let index = ancestors.length - 1; index >= 0; index -= 1) {
		const node = ancestors[index] as AstNode;
		if (node.type === 'FunctionDeclaration' && node.id) return nameOf(node.id);
		if (node.type === 'VariableDeclarator' && (node.id as AstNode).type === 'Identifier') {
			return nameOf(node.id);
		}
		if (['ObjectMethod', 'ClassMethod', 'ObjectProperty'].includes(node.type)) {
			const key = literalSpecifier(node.key) ?? nameOf(node.key);
			if (key) return key;
		}
	}
	return '<module>';
}

interface FileVerdict {
	callsDoor: boolean;
	adopts: boolean;
	/** `unit` → its inline door-code tests, classified or not. */
	inline: Map<string, { classified: boolean; line: number }[]>;
}

/** One module's verdict. THROWS when the source does not parse (no error recovery). */
function judgeSource(source: string): FileVerdict {
	const ast = parse(source, {
		sourceType: 'module',
		plugins: ['typescript'],
	}) as unknown as AstNode;
	const program = ast.program as AstNode;
	const bindings = bindingsOf(program);
	const verdict: FileVerdict = { callsDoor: false, adopts: false, inline: new Map() };
	walkAst(program, [], (node, ancestors) => {
		if (isDoorCall(node, bindings)) verdict.callsDoor = true;
		if (isClassifierCall(node, bindings)) verdict.adopts = true;
		if (!isInlineDoorCodeTest(node, bindings)) return;
		const scope =
			[...ancestors].reverse().find((a) => a.type === 'CatchClause') ??
			[...ancestors].reverse().find((a) => FUNCTION_TYPES.has(a.type)) ??
			program;
		const unit = unitName(ancestors);
		const loc = node.loc as { start: { line: number } } | undefined;
		const rows = verdict.inline.get(unit) ?? [];
		rows.push({ classified: callsClassifier(scope, bindings), line: loc?.start.line ?? 0 });
		verdict.inline.set(unit, rows);
	});
	return verdict;
}

interface Census {
	scanned: string[];
	adopters: Set<string>;
	unparsed: string[];
	inline: Map<string, { classified: boolean; line: number }[]>;
}

function takeCensus(files: readonly string[]): Census {
	const census: Census = { scanned: [], adopters: new Set(), unparsed: [], inline: new Map() };
	for (const path of corpus(files)) {
		const source = readFileSync(join(ROOT, path), 'utf8');
		// a cheap pre-filter; the door's NAME appears in every import form
		if (!source.includes(DOOR)) continue;
		let verdict: FileVerdict;
		try {
			verdict = judgeSource(source);
		} catch (error) {
			census.unparsed.push(`${path}: ${(error as Error).message}`);
			continue;
		}
		if (verdict.adopts) census.adopters.add(path);
		if (!verdict.callsDoor) continue;
		census.scanned.push(path);
		for (const [unit, rows] of verdict.inline) census.inline.set(`${path}#${unit}`, rows);
	}
	return census;
}

const unclassified = (verdict: FileVerdict): string[] =>
	[...verdict.inline]
		.filter(([, rows]) => rows.some((row) => !row.classified))
		.map(([unit]) => unit)
		.sort();

/** One planted offender per detected shape, each inside a door-calling catch. */
const IMPORT = `import { authorizeRecordAccess } from '../security/write_door.ts';`;
const plant = (unit: string, catchBody: string) => `${IMPORT}
async function ${unit}(e0: unknown) {
	try { await authorizeRecordAccess(); } catch (error) { ${catchBody} }
}`;
const PLANTS: Readonly<Record<string, string>> = {
	strictEqual: plant(
		'strictEqual',
		`if ((error as any).code === 'request.invalid') return 1; throw error;`,
	),
	reversedEqual: plant('reversedEqual', `if ('perm.denied' == (error as any).code) return 1;`),
	startsWith: plant('startsWith', `if ((error as any).code.startsWith('perm.')) return 1;`),
	switchCase: plant(
		'switchCase',
		`switch ((error as any).code) { case 'request.invalid': return 1; default: throw error; }`,
	),
	destructured: plant(
		'destructured',
		`const { code } = error as any; if (code === 'request.invalid') return 1;`,
	),
	codeLocal: plant(
		'codeLocal',
		`const c = (error as any).code; if (c.startsWith('request')) return 1;`,
	),
	arrayIncludes: plant(
		'arrayIncludes',
		`if (['perm.denied', 'request.invalid'].includes((error as any).code)) return 1;`,
	),
	setHas: plant('setHas', `if (CODES.has((error as any).code)) return 1;`),
	regexTest: plant('regexTest', `if (/^request\\.invalid/.test((error as any).code)) return 1;`),
	aliasedDoor: `import { authorizeRecordAccess as door } from '../security/write_door.ts';
async function aliasedDoor() {
	try { await door(); } catch (error) { if ((error as any).code === 'request.invalid') return 1; }
}`,
	aliasedDynamicDoor: `async function aliasedDynamicDoor() {
	const { authorizeRecordAccess: door } = await import('../security/write_door.ts');
	try { await door(); } catch (error) { if ((error as any).code === 'request.invalid') return 1; }
}`,
	namespaceDynamicDoor: `async function namespaceDynamicDoor() {
	const wd = (await import('../security/write_door.ts')) as any;
	try { await wd.authorizeRecordAccess(); } catch (error) { if ((error as any).code === 'request.invalid') return 1; }
}`,
	asWrapped: plant('asWrapped', `if (((error as any).code as string) === 'perm.denied') return 1;`),
	nonNullWrapped: plant(
		'nonNullWrapped',
		`if ((error as any).code!.startsWith('perm.')) return 1;`,
	),
	nullishLeft: plant(
		'nullishLeft',
		`if (((error as any).code ?? '') === 'request.invalid') return 1;`,
	),
	orLeft: plant('orLeft', `switch ((error as any).code || '') { case 'perm.denied': return 1; }`),
	satisfiesWrapped: plant(
		'satisfiesWrapped',
		`if (((error as any).code satisfies string) === 'perm.denied') return 1;`,
	),
	angleWrapped: plant(
		'angleWrapped',
		`if ((<string>(error as any).code) === 'request.invalid') return 1;`,
	),
	literalAs: plant(
		'literalAs',
		`if ((error as any).code === ('request.invalid' as string)) return 1;`,
	),
	caseAs: plant(
		'caseAs',
		`switch ((error as any).code) { case 'perm.denied' as string: return 1; default: throw error; }`,
	),
	startsWithAs: plant(
		'startsWithAs',
		`if ((error as any).code.startsWith('perm' as string)) return 1;`,
	),
	namespaceDoor: `import * as wd from '../security/write_door.ts';
async function namespaceDoor() {
	try { await wd.authorizeRecordAccess(); } catch (error) { if ((error as any).code === 'request.invalid') return 1; }
}`,
};

describe('the record door’s refusal classifier is one (W5 review 3 #2/#9/#10, review 4 #3/#4)', () => {
	const files = writePathSourceFiles();
	const census = takeCensus(files);

	test('PLANTED: every offender shape is named; its classified twin is not', () => {
		for (const [unit, source] of Object.entries(PLANTS)) {
			const verdict = judgeSource(source);
			expect(verdict.callsDoor, `${unit}: the door call is not seen`).toBe(true);
			expect(unclassified(verdict), `${unit}: the offender is not named`).toEqual([unit]);
		}
		const twin = `${IMPORT}
import { isRecordDoorRefusal as refused } from '../security/write_door.ts';
async function twin() {
	try { await authorizeRecordAccess(); } catch (error) {
		if (refused(error)) return 1;
		if ((error as any).code.startsWith('perm.')) return 2;
		throw error;
	}
}`;
		const verdict = judgeSource(twin);
		expect(verdict.inline.get('twin')?.length).toBe(1); // FLOOR: the inline test is seen
		expect(unclassified(verdict)).toEqual([]);
		expect(() => judgeSource('function broken( {')).toThrow();
	});

	test('FLOOR: the walk sees every known adopter among the door’s callers', () => {
		expect(files.length).toBeGreaterThanOrEqual(WRITE_PATH_CORPUS_FLOOR);
		expect(census.scanned.length).toBeGreaterThanOrEqual(8); // the 8 ADOPTERS at least
		for (const adopter of ADOPTERS) {
			expect(census.adopters.has(adopter), `${adopter} no longer calls the classifier`).toBe(true);
			expect(census.scanned, `${adopter} no longer calls authorizeRecordAccess`).toContain(adopter);
		}
	});

	test('every corpus file that names the door PARSES (no partial walk)', () => {
		expect(census.unparsed).toEqual([]);
	});

	test('no inline door-code test outside a classifier scope, beyond the named exemptions', () => {
		const offenders: string[] = [];
		for (const [key, rows] of census.inline) {
			const open = rows.filter((row) => !row.classified);
			// an exempt unit holds EXACTLY its pinned rows; one more is an offender
			if (open.length === EXEMPT[key]?.rows) continue;
			for (const row of open) offenders.push(`${key} (line ${row.line})`);
		}
		expect(
			offenders,
			'classify a write-door refusal with write_door.ts isRecordDoorRefusal / isMembershipRefusal — an exact-code match aborts a batch on its first foreign row',
		).toEqual([]);
	});

	test('every exemption is live (shrink-only) and carries a reason', () => {
		for (const [key, { reason, rows }] of Object.entries(EXEMPT)) {
			const open = (census.inline.get(key) ?? []).filter((row) => !row.classified);
			expect(rows, `${key}: an exemption pins at least one row`).toBeGreaterThan(0);
			expect(open.length, `exemption ${key}: pinned ${rows} unclassified row(s)`).toBe(rows);
			expect(reason.length).toBeGreaterThan(40);
		}
	});
});
