/**
 * THE RECORD-SCOPE DOOR CENSUS — RC deep audit W2 (G1b).
 * WC-2026-12-06-record-scope-primitive.
 *
 * `security/record_scope_doors.ts` classifies every HTTP door by the records it
 * emits. This tripwire keeps that map honest, DERIVED from the live dispatch
 * registry (never a hand list):
 *
 *  1. TOTAL: every registered `<dd_api>:<action>` is classified; no stale key.
 *  2. WELL-FORMED: every posture names its mechanism (`via` / `reason` / `to`).
 *  3. MEASURED: every `scoped` door names a behavioural gate in
 *     SCOPED_DOOR_GATES below — a test file that exists, drives that action and
 *     does so as a NON-ADMIN principal (root hides scope bugs). A new scoped
 *     door without a gate is red here.
 *  4. The runtime half (the dispatch door check + the emitter check) is MEASURED
 *     by scope_records_native's probes, which this file requires to exist.
 *  5. The emitters that call the emitter check are EXACTLY
 *     scope_ledger.ts SCOPE_CHECKED_EMITTERS (RCY-429): the call sites in src/ + tools/
 *     are collected and must equal the set — a documented emitter without its
 *     call, or a call outside the set, is red.
 *  6. OPTION EMITTERS (Q5.9, P2-4): every RECORD-OPTION shape in src/ + tools/ — a
 *     declared type carrying a display member (label/term/title/name/full_name)
 *     beside a record address (an inline `{ section_tipo, section_id }`, any
 *     `*Locator`, a declared address type, arrays/unions of them, or the two
 *     keys as siblings), found by an AST census (never a name list) — is
 *     classified in record_scope_doors.ts OPTION_EMITTER_POSTURE; a `checked` one
 *     has its emitter call in its own file; the `open` set (known unjudged
 *     enumerations) is shrink-only. The projects picker offered dd478-excluded
 *     labels/ids because nothing asked an option list how it was scoped. HONEST
 *     LIMIT: an option built as an untyped object literal is not seen.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import { discoverFiles } from '../../scripts/lib/throw_census.ts';
import { listRegisteredActions } from '../../src/core/api/dispatch.ts';
import {
	OPTION_EMITTER_POSTURE,
	RECORD_SCOPE_POSTURE,
} from '../../src/core/security/record_scope_doors.ts';
import { SCOPE_CHECKED_EMITTERS } from '../../src/core/security/scope_ledger.ts';
import { type AstNode, nameOf, walkAst } from '../helpers/ast_walk.ts';
import { stripComments } from '../helpers/strip_comments.ts';

const REPO = join(import.meta.dir, '..', '..');

const RAG_DOORS_GATE = 'test/unit/rag_seed_visibility_native.test.ts';

/** Every `scoped` door → the gate(s) that measure it as a non-admin. */
const SCOPED_DOOR_GATES: Readonly<Record<string, readonly string[]>> = {
	'dd_core_api:read': ['test/unit/read_door_acl_native.test.ts'],
	'dd_core_api:start': ['test/unit/start_record_scope_native.test.ts'],
	'dd_core_api:read_raw': ['test/unit/referenced_by_filter_native.test.ts'],
	'dd_core_api:relation_targets': ['test/unit/relation_targets_native.test.ts'],
	'dd_core_api:count': ['test/unit/component_get_data_target_grant_native.test.ts'],
	'dd_core_api:get_section_terms': ['test/unit/section_terms_read_door_native.test.ts'],
	'dd_core_api:get_indexation_grid': ['test/unit/indexation_grid_read_door_native.test.ts'],
	'dd_component_input_text_api:check_hidden_duplicate': ['test/unit/read_door_acl_native.test.ts'],
	'dd_component_text_area_api:get_tags_info': ['test/unit/tags_info_read_door_native.test.ts'],
	'dd_component_av_api:get_media_streams': ['test/unit/read_door_acl_native.test.ts'],
	'dd_component_av_api:download_fragment': ['test/unit/read_door_acl_native.test.ts'],
	'dd_component_info:get_widget_data': ['test/unit/scope_records_native.test.ts'],
	'dd_ts_api:get_node_data': ['test/unit/subdatum_permission_native.test.ts'],
	'dd_ts_api:get_children_data': ['test/unit/subdatum_permission_native.test.ts'],
	'dd_utils_api:get_record_info': ['test/unit/record_info_native.test.ts'],
	'dd_utils_api:get_record_jobs': ['test/unit/scope_records_native.test.ts'],
	'dd_utils_api:get_lock_status': ['test/unit/scope_records_native.test.ts'],
	// rag_seed_visibility_native calls EVERY RAG door itself with an out-of-project
	// neighbour, as a scoped non-admin and as root (RDA-1539, RDA-1595).
	'dd_rag_api:semantic_search': [RAG_DOORS_GATE, 'test/unit/rag_api.test.ts'],
	'dd_rag_api:retrieve': [RAG_DOORS_GATE, 'test/unit/rag_api.test.ts'],
	'dd_rag_api:get_agent_context': [RAG_DOORS_GATE],
	'dd_rag_api:similar_to': [RAG_DOORS_GATE, 'test/unit/rag_api.test.ts'],
	'dd_rag_api:ask': [RAG_DOORS_GATE],
	'dd_rag_api:similar_objects': [RAG_DOORS_GATE],
	'dd_rag_api:search_by_text_image': [RAG_DOORS_GATE],
	'dd_rag_api:characterize_object': [RAG_DOORS_GATE],
	// identify_scope_native drives the PRODUCTION scope defaults with an
	// out-of-project candidate + a root control (RCY-428; resolve_type_link and the
	// get_proposals multi-hop target since RCZ-290). identify_api.test.ts only NAMED
	// these two in its registration list — it reaches neither (RCZ-290).
	'dd_identify_api:get_proposals': ['test/unit/identify_scope_native.test.ts'],
	'dd_identify_api:resolve_type_link': ['test/unit/identify_scope_native.test.ts'],
	'dd_identify_api:find_matches': [
		'test/unit/identify_api.test.ts',
		'test/unit/identify_scope_native.test.ts',
	],
	'dd_identify_api:identify_by_image': [
		'test/unit/identify_by_image.test.ts',
		'test/unit/identify_scope_native.test.ts',
	],
};

/**
 * A gate drives a non-admin principal — a CONSTRUCT in its CODE: comments AND
 * string/template/regex literal contents blanked first (review folds: the bare
 * word "persona" in a header, then a test NAME spelling the literal, both
 * passed): a principal literal built non-admin (`isGlobalAdmin: false`), the
 * persona fixture's identity builder (`profileIdentities(`), or a resolved
 * principal the gate ASSERTS is not a global admin
 * (`toMatchObject({ isGlobalAdmin: false })`, the same literal).
 *
 * LIMIT, named: this is a SPELLING FLOOR (defence in depth), not an outcome —
 * a gate that builds a non-admin principal for a helper and drives the door
 * only as root still passes it. The OUTCOME is each door's own behavioural
 * matrix (scope_records_native and the gates mapped in SCOPED_DOOR_GATES),
 * whose non-admin legs are reviewed per door; a runtime census recording
 * (door, isGlobalAdmin) per dispatched answer across the DB tier is the
 * stronger form, not built (a tripwire file cannot see the later files of
 * the run).
 */
const NON_ADMIN = /isGlobalAdmin:\s*false|profileIdentities\(/;

/** The census predicate over a gate's source (code only: comments and literal contents blanked). */
function drivesNonAdmin(source: string): boolean {
	return NON_ADMIN.test(stripComments(source, { blankStrings: true, blankRegexBodies: true }));
}

/**
 * Does a gate REACH the door's action in its CODE (comments stripped) — not merely name
 * it (RCZ-290: a registration list and a header comment counted as MEASURED)? One of:
 *   - a call of its handler or builder: an identifier ending in the action's PascalCase
 *     form, or its camelCase form (`buildResolveTypeLink(`, `readRaw(`), IMPORTED from a
 *     handler module — a method of the layer below (`engine.findSimilarObjects(`) is the
 *     engine, not the door, and says nothing of the principal the door hands it (RDA-1595);
 *   - the action table's member called (`ragApiActions.retrieve(`), never another object's
 *     method of the same name (`engine.retrieve(`);
 *   - an RQO naming it: `action: '<action>'`;
 *   - a door constant it dispatches: `= '<action>'`;
 *   - an action TABLE indexed by a variable (`componentAvApiActions[action]`) in a file
 *     whose code holds the action as a literal (the loop's list).
 * LIMIT, named: a regex over code, not a call graph — a gate that calls the builder and
 * asserts nothing still passes; the outcome is each gate's own legs.
 */
function reachesDoor(source: string, action: string): boolean {
	const code = stripComments(source);
	if (callsHandler(code, action)) return true;
	const quoted = `['"\`]${action}['"\`]`;
	return [
		new RegExp(`\\w(?:Actions|Handlers)\\.${action}\\s*\\(`),
		new RegExp(`\\baction\\s*:\\s*${quoted}`),
		new RegExp(`=\\s*${quoted}`),
	].some((pattern) => pattern.test(code))
		? true
		: new RegExp(quoted).test(code) && /\w(?:Actions|Handlers)\[[a-z_]\w*\]/.test(code);
}

/** The modules the doors live in: the handlers, and the RAG peer's action table. */
const HANDLER_MODULE = /\/core\/api\/handlers\/|\/ai\/rag\/api\.ts$/;

/** The names a source imports from the handler modules (as it calls them). */
function handlerImports(code: string): string[] {
	return [...code.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)]
		.filter(([, , from]) => HANDLER_MODULE.test(from as string))
		.flatMap(([, names]) => (names as string).split(','))
		.map((name) => name.trim().replace(/^type\s+/, ''))
		.map((name) => name.split(/\s+as\s+/).at(-1) as string)
		.filter((name) => name !== '');
}

/** Whether `code` calls the action's handler or builder, imported from a handler module. */
function callsHandler(code: string, action: string): boolean {
	const pascal = action
		.split('_')
		.map((word) => (word[0] ?? '').toUpperCase() + word.slice(1))
		.join('');
	const camel = (pascal[0] ?? '').toLowerCase() + pascal.slice(1);
	return handlerImports(code)
		.filter((name) => name === camel || name.endsWith(pascal))
		.some((name) => new RegExp(`(?<![\\w.])${name}\\s*\\(`).test(code));
}

const registered = listRegisteredActions().map(({ apiClass, action }) => `${apiClass}:${action}`);

describe('record_scope_doors — the census is total, well-formed and measured', () => {
	test('non-vacuous: the registry and the map are both populated', () => {
		expect(registered.length).toBeGreaterThan(50);
		expect(RECORD_SCOPE_POSTURE.size).toBeGreaterThan(50);
	});

	test('TOTAL: every registered action is classified', () => {
		const missing = registered.filter((door) => !RECORD_SCOPE_POSTURE.has(door));
		expect(missing).toEqual([]);
	});

	test('NO STALE KEY: every classified door is registered', () => {
		const live = new Set(registered);
		const stale = [...RECORD_SCOPE_POSTURE.keys()].filter((door) => !live.has(door));
		expect(stale).toEqual([]);
	});

	test('WELL-FORMED: every posture names its mechanism', () => {
		const blank: string[] = [];
		for (const [door, posture] of RECORD_SCOPE_POSTURE) {
			const text =
				'via' in posture ? posture.via : 'reason' in posture ? posture.reason : posture.to;
			if (typeof text !== 'string' || text.trim().length < 8) blank.push(door);
		}
		expect(blank).toEqual([]);
	});

	test('MEASURED: every scoped door names an existing non-admin gate that drives it', () => {
		const scoped = [...RECORD_SCOPE_POSTURE]
			.filter(([, posture]) => posture.records === 'scoped')
			.map(([door]) => door);
		expect(scoped.length).toBeGreaterThan(10);
		const problems: string[] = [];
		for (const door of scoped) {
			const gates = SCOPED_DOOR_GATES[door];
			if (gates === undefined || gates.length === 0) {
				problems.push(`${door}: no gate`);
				continue;
			}
			const action = door.slice(door.indexOf(':') + 1);
			for (const gate of gates) {
				const path = join(REPO, gate);
				if (!existsSync(path)) {
					problems.push(`${door}: ${gate} missing`);
					continue;
				}
				const source = readFileSync(path, 'utf8');
				if (!reachesDoor(source, action))
					problems.push(`${door}: ${gate} never reaches '${action}'`);
				if (!drivesNonAdmin(source)) problems.push(`${door}: ${gate} drives no non-admin`);
			}
		}
		expect(problems).toEqual([]);
	});

	test('the reach predicate reads a CALL, never a name in a list or a comment (planted controls, RCZ-290)', () => {
		const reach = (source: string) => reachesDoor(source, 'resolve_type_link');
		// a registration list, a comment, a test name: named, not reached
		expect(reach("expect(Object.keys(identifyApiActions)).toEqual(['resolve_type_link']);")).toBe(
			false,
		);
		expect(reach('// resolve_type_link is gated elsewhere\nconst x = 1;')).toBe(false);
		expect(reach("test('resolve_type_link refuses', () => {});")).toBe(false);
		// reached
		const handlers = "from '../../src/core/api/handlers/dd_identify_api.ts';\n";
		for (const name of ['buildResolveTypeLink', 'resolveTypeLink']) {
			expect(reach(`import { ${name} } ${handlers}await ${name}(input);`)).toBe(true);
			// imported and never called; called, but another module's; a method of the engine below
			expect(reach(`import { ${name} } ${handlers}`)).toBe(false);
			expect(reach(`import { ${name} } from '../../src/core/identify/x.ts';\n${name}(a);`)).toBe(
				false,
			);
			expect(reach(`import { ${name} } ${handlers}await engine.${name}(input);`)).toBe(false);
		}
		// the action table's member (below); the same name on any other object is not the door
		expect(reach('await engine.resolve_type_link(input);')).toBe(false);
		expect(
			reach("await dispatch({ dd_api: 'dd_identify_api', action: 'resolve_type_link' });"),
		).toBe(true);
		expect(reach("const DOOR = 'resolve_type_link';")).toBe(true);
		expect(reach('await identifyApiActions.resolve_type_link(rqo, ctx);')).toBe(true);
		expect(
			reach(
				"const READS = ['resolve_type_link'] as const;\nfor (const a of READS) identifyApiActions[a](rqo, ctx);",
			),
		).toBe(true);
	});

	test('the non-admin predicate reads CODE, never prose (planted controls)', () => {
		expect(
			drivesNonAdmin('// the persona is a non-admin\nconst p = await resolvePrincipal(5);'),
		).toBe(false);
		expect(drivesNonAdmin('/* isGlobalAdmin: false */ resolvePrincipal(5);')).toBe(false);
		expect(drivesNonAdmin("const s = 'persona';")).toBe(false);
		expect(drivesNonAdmin("const t = 'isGlobalAdmin: false';")).toBe(false);
		expect(drivesNonAdmin("test('as isGlobalAdmin: false', () => resolvePrincipal(-1));")).toBe(
			false,
		);
		expect(drivesNonAdmin('const t = `profileIdentities(${x})`;')).toBe(false);
		expect(
			drivesNonAdmin(
				'const p = await resolvePrincipal(5);\nexpect(p).toMatchObject({ isGlobalAdmin: false });',
			),
		).toBe(true);
		expect(drivesNonAdmin('const p = { userId: 5, isGlobalAdmin: false };')).toBe(true);
		expect(drivesNonAdmin('await profileIdentities(fixture);')).toBe(true);
	});

	test('NO STALE GATE: every gate entry names a door the map classifies scoped', () => {
		const stale = Object.keys(SCOPED_DOOR_GATES).filter(
			(door) => RECORD_SCOPE_POSTURE.get(door)?.records !== 'scoped',
		);
		expect(stale).toEqual([]);
	});

	test('the runtime checks have their probe gate', () => {
		const probe = readFileSync(join(REPO, 'test/unit/scope_records_native.test.ts'), 'utf8');
		expect(probe).toContain('assertEmissionScoped');
		expect(probe).toContain('the dispatch door refuses an unconsulted');
	});

	test('the emitter check is called by EXACTLY the documented emitters (RCY-429)', () => {
		// src/ AND tools/ (a tool's server is engine code too — review fold A6), and every
		// call counted: a door named by anything but a string literal is reported as such,
		// never skipped by the pattern.
		// the engine corpus is the registered lister's (scripts/lib/throw_census.ts:
		// src + tools, every .ts but tests and declarations), not a private walk
		const called: string[] = [];
		for (const file of discoverFiles()) {
			if (file === 'src/core/security/scope_ledger.ts') continue;
			const code = stripComments(readFileSync(join(REPO, file), 'utf8'));
			for (const call of code.matchAll(/\bassertEmissionScoped\(\s*([^,)]*)/g)) {
				const literal = /^'([^']+)'$/.exec((call[1] as string).trim());
				called.push(literal === null ? `<non-literal in ${file}>` : (literal[1] as string));
			}
		}
		expect(called.length, 'non-vacuous').toBeGreaterThan(0);
		expect([...new Set(called)].sort()).toEqual([...SCOPE_CHECKED_EMITTERS].sort());
		// one call per emitter: a second site under one name hides which point is checked
		expect(called.length).toBe(SCOPE_CHECKED_EMITTERS.length);
	});
});

// ---------------------------------------------------------------- 6. option emitters (Q5.9)

/** A member's declared name (`label`, `'label'`), or '' for a computed / index member. */
function memberName(member: AstNode): string {
	return member.type === 'TSPropertySignature' ? nameOf(member.key) : '';
}

/** The members an option DISPLAYS a record by. */
const DISPLAY_MEMBERS = new Set(['label', 'term', 'title', 'name', 'full_name']);

/** A type body's members, or null for a declaration that is no object shape. */
function shapeMembers(node: AstNode): AstNode[] | null {
	if (node.type === 'TSInterfaceDeclaration') {
		return (node.body as { body: AstNode[] }).body;
	}
	const literal = node.typeAnnotation as AstNode | undefined;
	if (node.type === 'TSTypeAliasDeclaration' && literal?.type === 'TSTypeLiteral') {
		return literal.members as AstNode[];
	}
	return null;
}

/** Members naming BOTH address keys (`section_tipo` + `section_id`) as siblings. */
function holdsAddressKeys(members: readonly AstNode[]): boolean {
	const names = new Set(members.map(memberName));
	return names.has('section_tipo') && names.has('section_id');
}

/** A parsed module of the corpus. */
interface ParsedSource {
	readonly file: string;
	readonly program: AstNode;
}

function parseSource(file: string, source: string): ParsedSource {
	const ast = parse(source, { sourceType: 'module', plugins: ['typescript'] });
	return { file, program: ast.program as unknown as AstNode };
}

/**
 * The declared ADDRESS types: every interface / type literal of the corpus that
 * holds both address keys. A reference to one of these names (or to any
 * `*Locator` type) types an address.
 */
function addressTypeNames(sources: readonly ParsedSource[]): Set<string> {
	const names = new Set<string>();
	for (const { program } of sources) {
		walkAst(program, [], (node) => {
			const members = shapeMembers(node);
			if (members !== null && holdsAddressKeys(members)) names.add(nameOf(node.id));
		});
	}
	return names;
}

/** The type params of a reference (`Array<T>`, `Readonly<T>`), or none. */
function typeParams(type: AstNode): AstNode[] {
	return ((type.typeParameters as AstNode | undefined)?.params as AstNode[] | undefined) ?? [];
}

/** Does `type` type a record ADDRESS (through arrays, unions, readonly and named types)? */
function typesAnAddress(type: AstNode | undefined, addressTypes: ReadonlySet<string>): boolean {
	if (type === undefined) return false;
	const inner = (child: AstNode | undefined) => typesAnAddress(child, addressTypes);
	switch (type.type) {
		case 'TSTypeLiteral':
			return holdsAddressKeys(type.members as AstNode[]);
		case 'TSArrayType':
			return inner(type.elementType as AstNode);
		case 'TSTypeOperator':
			return inner(type.typeAnnotation as AstNode);
		case 'TSUnionType':
			return (type.types as AstNode[]).some(inner);
		case 'TSTypeReference':
			return namesAnAddress(nameOf(type.typeName), addressTypes) || typeParams(type).some(inner);
		default:
			return false;
	}
}

/** A type NAME that is an address: any `*Locator`, or a declared address type. */
function namesAnAddress(name: string, addressTypes: ReadonlySet<string>): boolean {
	return /Locator$/.test(name) || addressTypes.has(name);
}

/** Does the shape carry an address — as a typed member or as sibling keys? */
function carriesAddress(members: readonly AstNode[], addressTypes: ReadonlySet<string>): boolean {
	if (holdsAddressKeys(members)) return true;
	return members.some((member) =>
		typesAnAddress(
			(member.typeAnnotation as AstNode | undefined)?.typeAnnotation as AstNode | undefined,
			addressTypes,
		),
	);
}

/**
 * THE CENSUS: every record-option shape declared in `parsed` — an interface or a
 * type literal with a DISPLAY member AND a record address (typed member or
 * sibling keys). Keys are `<file>#<type>`.
 */
function recordOptionShapes(parsed: ParsedSource, addressTypes: ReadonlySet<string>): string[] {
	const shapes: string[] = [];
	walkAst(parsed.program, [], (node) => {
		const members = shapeMembers(node);
		if (members === null) return;
		const displayed = members.some((member) => DISPLAY_MEMBERS.has(memberName(member)));
		if (displayed && carriesAddress(members, addressTypes)) {
			shapes.push(`${parsed.file}#${nameOf(node.id)}`);
		}
	});
	return shapes;
}

/** The census over the engine corpus (src/ + tools/, the registered lister's). */
function engineOptionShapes(): string[] {
	const sources = discoverFiles().map((file) =>
		parseSource(file, readFileSync(join(REPO, file), 'utf8')),
	);
	const addressTypes = addressTypeNames(sources);
	return sources.flatMap((parsed) => recordOptionShapes(parsed, addressTypes)).sort();
}

/**
 * The KNOWN unjudged enumerations (posture `open`) — SHRINK-ONLY: a shape leaves
 * when its emission is judged; none may join (a new shape is classified, not
 * parked).
 */
const OPEN_OPTION_SHAPES_CEILING: readonly string[] = [];

describe('record_scope_doors — OPTION EMITTERS are derived, classified and checked (Q5.9, P2-4)', () => {
	const shapes = engineOptionShapes();

	test('floor: the census finds the known option shapes', () => {
		expect(shapes.length).toBeGreaterThanOrEqual(15);
		expect(shapes).toContain('src/core/relations/filter_projects.ts#FilterDatalistItem');
		expect(shapes).toContain('src/core/relations/datalist.ts#DatalistItem');
		// a named address type (`data: TagLocator`) and sibling keys are both seen
		expect(shapes).toContain('src/core/components/component_text_area/tags_info.ts#TagTermElement');
		expect(shapes).toContain(
			'src/core/components/component_info/widgets/numisdata/get_coins_by_period.ts#HierarchyEntry',
		);
	});

	test('TOTAL + NO STALE: every record-option shape is classified, every entry is a live shape', () => {
		expect(shapes).toEqual([...OPTION_EMITTER_POSTURE.keys()].sort());
	});

	test('WELL-FORMED: every posture names its mechanism', () => {
		const blank = [...OPTION_EMITTER_POSTURE]
			.filter(([, posture]) => {
				const text =
					posture.kind === 'checked'
						? posture.emitter
						: posture.kind === 'assembler'
							? posture.via
							: posture.reason;
				return text.trim().length < 8;
			})
			.map(([shape]) => shape);
		expect(blank).toEqual([]);
	});

	test('OPEN is shrink-only: the open set IS the frozen ceiling — none joins, a judged one leaves it', () => {
		const open = [...OPTION_EMITTER_POSTURE]
			.filter(([, posture]) => posture.kind === 'open')
			.map(([shape]) => shape)
			.sort();
		// a NEW open shape is red (parked, not classified) …
		expect(open.filter((shape) => !OPEN_OPTION_SHAPES_CEILING.includes(shape))).toEqual([]);
		// … and a ceiling entry no longer open (judged) or gone is red until removed
		// from the ceiling in the same change — so it can never be re-parked
		const stale = OPEN_OPTION_SHAPES_CEILING.filter(
			(shape) => OPTION_EMITTER_POSTURE.get(shape)?.kind !== 'open' || !shapes.includes(shape),
		);
		expect(stale).toEqual([]);
	});

	test('CHECKED: a checked shape names a SCOPE_CHECKED_EMITTERS member whose call lives in its own file', () => {
		const problems: string[] = [];
		for (const [shape, posture] of OPTION_EMITTER_POSTURE) {
			if (posture.kind !== 'checked') continue;
			const file = shape.slice(0, shape.indexOf('#'));
			if (!(SCOPE_CHECKED_EMITTERS as readonly string[]).includes(posture.emitter)) {
				problems.push(`${shape}: '${posture.emitter}' is no checked emitter`);
			}
			const code = stripComments(readFileSync(join(REPO, file), 'utf8'));
			const call = new RegExp(`\\bassertEmissionScoped\\(\\s*'${posture.emitter}'`);
			if (!call.test(code)) problems.push(`${shape}: ${file} never calls '${posture.emitter}'`);
		}
		expect(problems).toEqual([]);
	});

	test('the census reads SHAPES, not names (planted controls)', () => {
		const planted = (body: string) => {
			const parsed = parseSource('planted.ts', body);
			return recordOptionShapes(parsed, addressTypeNames([parsed]));
		};
		const ADDRESS = '{ section_tipo: string; section_id: number }';
		// an unclassified option shape — under any name, interface or type literal
		expect(planted(`export interface Widget { label: string; value: ${ADDRESS} }`)).toEqual([
			'planted.ts#Widget',
		]);
		expect(planted(`type Pick = { 'label': string; target: ${ADDRESS} };`)).toEqual([
			'planted.ts#Pick',
		]);
		// a record option nested in a class-free function body is still a declaration
		expect(planted(`function f() { interface Row { label: string; at: ${ADDRESS} } }`)).toEqual([
			'planted.ts#Row',
		]);
		// the address as a NAMED type: any *Locator, a declared address, arrays/unions of them
		expect(planted('interface L { label: string; value: Locator }')).toEqual(['planted.ts#L']);
		expect(planted('interface T { label: string | null; data: TagLocator }')).toEqual([
			'planted.ts#T',
		]);
		expect(
			planted(`interface Addr ${ADDRESS}\ninterface N { label: string; at: Addr | null }`),
		).toEqual(['planted.ts#N']);
		expect(planted('interface M { label: string; picks: readonly Locator[] }')).toEqual([
			'planted.ts#M',
		]);
		// the address as SIBLING keys, and a display member other than `label`
		expect(
			planted('interface F { section_tipo: string; section_id: number; label: string }'),
		).toEqual(['planted.ts#F']);
		expect(planted('interface R { term: string; value: Locator }')).toEqual(['planted.ts#R']);
		// not an option: no display member, a non-address value, an incomplete address
		expect(planted(`interface A { value: ${ADDRESS} }`)).toEqual([]);
		expect(planted('interface B { label: string; value: string }')).toEqual([]);
		expect(planted('interface C { label: string; value: { section_tipo: string } }')).toEqual([]);
		expect(planted('interface D { label: string; value: Widget }')).toEqual([]);
		expect(planted('interface E { label: string; section_tipo: string }')).toEqual([]);
		// a planted shape is RED against the posture map (TOTAL)
		expect(OPTION_EMITTER_POSTURE.has('planted.ts#Widget')).toBe(false);
	});
});
