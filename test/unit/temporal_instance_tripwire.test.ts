/**
 * TEMPORAL INSTANCE TRIPWIRE (WC-059) — a temporal instance addresses no record.
 *
 * WHY THIS EXISTS. `source.is_temporal` marks a tool's throwaway editable clone
 * (the propagate tool's value widget, service_tmp_section's staging form, the
 * component_text_area draw/reference pickers). The client stamps a SENTINEL
 * `section_id: 1` on it — not an address. PHP routed the flag to a scratch store
 * (matrix_temp_manager → the unlogged `temp` table); the TS rewrite carried the
 * five client call sites over and did not port the store, `rqoSourceSchema` was
 * `.passthrough()`, and the save door handed `Number(source.section_id)` — the
 * sentinel — straight to `saveComponentData`. Every open of
 * tool_propagate_component_data therefore overwrote the REAL record 1 of the
 * target section, appended a Time Machine row, falsified the modified stamp,
 * and (for relations) created orphan target records. Un-ledgered for a whole
 * engine generation, because nothing greps for a wire field the schema swallows.
 *
 * The assertions below are the door, the flag, the producers and the totality
 * (of dd_core_api's write doors AND of temporal.ts's own reach into the write
 * engines) — behaviour first, because that is the one that would have caught it.
 *
 * Scratch hygiene: the behavioural half asserts against the CANONICAL test3
 * fixture record 1 (which carries a real value — `test52` = 'input text content
 * of one', exactly the shape that was being clobbered) and writes NOTHING to it.
 * The canary's deliberate write goes to a fresh twin, swept in afterAll.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import { dispatchRqo, listRegisteredActions } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { type AstNode, literalSpecifier, walkAst } from '../helpers/ast_walk.ts';
import { asModuleFile, loadArgument } from '../helpers/module_loads.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const ROOT = join(import.meta.dir, '../..');
const SECTION = 'test3';
const TABLE = 'matrix_test';
/** The sentinel the client stamps on every temporal instance. */
const SENTINEL_ID = 1;
/** component_input_text, translatable — record 1 holds a real value. */
const LITERAL = 'test52';
/** That value, in the canonical test3 fixture — exactly what was being clobbered. */
const CANONICAL_LITERAL_VALUE = 'input text content of one';
/** component_portal — record 1 holds a real chip. */
const PORTAL = 'test80';

let tsContext: Record<string, unknown>;
let twin = 0;

/** Everything the corruption would have disturbed, in one snapshot. */
async function worldState(sectionId: number): Promise<{
	row: string | null;
	maxTm: number;
	activity: number;
}> {
	const rows = (await sql.unsafe(
		`SELECT to_jsonb(t)::text AS row_text FROM "${TABLE}" t
		 WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId],
	)) as { row_text: string | null }[];
	const tm = (await sql.unsafe(
		'SELECT COALESCE(MAX(id), 0)::int AS max_id FROM matrix_time_machine',
		[],
	)) as { max_id: number }[];
	const activity = (await sql.unsafe('SELECT COUNT(*)::int AS n FROM matrix_activity', [])) as {
		n: number;
	}[];
	return {
		row: rows[0]?.row_text ?? null,
		maxTm: tm[0]?.max_id ?? 0,
		activity: activity[0]?.n ?? 0,
	};
}

function saveRqo(options: {
	tipo: string;
	sectionId: number | string;
	temporal: boolean;
	changedData: Record<string, unknown>[];
	entries?: unknown[];
	lang?: string;
}): Record<string, unknown> {
	const source: Record<string, unknown> = {
		typo: 'source',
		type: 'component',
		tipo: options.tipo,
		section_tipo: SECTION,
		section_id: options.sectionId,
		mode: 'edit',
		lang: options.lang ?? 'lg-eng',
		action: null,
	};
	if (options.temporal) source.is_temporal = true;
	return {
		action: 'save',
		dd_api: 'dd_core_api',
		prevent_lock: true,
		source,
		data: {
			section_id: options.sectionId,
			section_tipo: SECTION,
			tipo: options.tipo,
			lang: options.lang ?? 'lg-eng',
			entries: options.entries ?? [],
			changed_data: options.changedData,
		},
	};
}

const dispatch = (rqo: Record<string, unknown>) =>
	dispatchRqo(rqo as unknown as Rqo, tsContext as never);

beforeAll(async () => {
	const token = createSession(-1, 'root', true);
	const session = getSession(token);
	const principal = await resolvePrincipal(-1);
	tsContext = {
		requestId: 'temporal_instance_tripwire',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal,
	};
	twin = await createSectionRecord(SECTION, -1);
});

afterAll(async () => {
	if (twin === 0) return;
	await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
		SECTION,
		twin,
	]);
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2', [
		SECTION,
		twin,
	]);
	await sql.unsafe(
		`DELETE FROM matrix_activity
		 WHERE section_tipo = 'dd542'
		   AND misc->'dd551'->0->'value'->>'section_id' = $1`,
		[String(twin)],
	);
});

describe('WC-059 — the temporal door never persists', () => {
	test('opening a temporal instance never touches record 1 (matrix row, Time Machine and activity all unchanged)', async () => {
		const before = await worldState(SENTINEL_ID);
		// Presence first: a vacuous pass ("nothing changed" because the record was
		// never there) would prove nothing. Record 1 must be a REAL record.
		expect(before.row).not.toBeNull();
		expect(before.row).toContain(CANONICAL_LITERAL_VALUE);

		const response = await dispatch(
			saveRqo({
				tipo: LITERAL,
				sectionId: SENTINEL_ID,
				temporal: true,
				// The client's real shape: change_value applies the delta to
				// self.data.entries FIRST and then saves clone(self.data), so
				// `entries` is already POST-delta (component_common.js:1272-1278).
				entries: [{ id: 1, lang: 'lg-eng', value: 'TEMPORAL_ONLY' }],
				changedData: [
					{ action: 'set_data', value: [{ id: 1, lang: 'lg-eng', value: 'TEMPORAL_ONLY' }] },
				],
			}),
		);

		// The door answered, and answered with the applied value.
		expect(response.status).toBe(200);
		const body = response.body as { data: { data: Record<string, unknown>[] } };
		const item = body.data.data.find((entry) => entry.tipo === LITERAL);
		expect(item).toBeDefined();
		// The client resolves its item by the stringified record id — the sentinel
		// must come back verbatim or the widget silently keeps its old value.
		expect(String(item?.section_id)).toBe(String(SENTINEL_ID));
		expect(item?.entries).toEqual([{ id: 1, lang: 'lg-eng', value: 'TEMPORAL_ONLY' }]);

		// And NOTHING happened to the world.
		const after = await worldState(SENTINEL_ID);
		expect(after.row).toBe(before.row);
		expect(after.maxTm).toBe(before.maxTm);
		expect(after.activity).toBe(before.activity);
	});

	test('CANARY — the probe can see a real write (otherwise the test above passes vacuously)', async () => {
		const before = await worldState(twin);
		const response = await dispatch(
			saveRqo({
				tipo: LITERAL,
				sectionId: twin,
				temporal: false,
				changedData: [
					{ action: 'set_data', value: [{ id: 1, lang: 'lg-eng', value: 'CANARY_WROTE' }] },
				],
			}),
		);
		expect(response.status).toBe(200);
		const after = await worldState(twin);
		// The SAME three probes that reported "unchanged" above must move here, or
		// they are not measuring anything.
		expect(after.row).not.toBe(before.row);
		expect(after.row).toContain('CANARY_WROTE');
		expect(after.maxTm).toBeGreaterThan(before.maxTm);
	});

	test('a temporal RELATION save echoes resolved chips and leaves the host untouched', async () => {
		const before = await worldState(SENTINEL_ID);
		const response = await dispatch(
			saveRqo({
				tipo: PORTAL,
				sectionId: SENTINEL_ID,
				temporal: true,
				lang: 'lg-nolan',
				entries: [
					{
						id: 1,
						type: 'dd151',
						section_id: '27',
						section_tipo: 'test3',
						from_component_tipo: PORTAL,
					},
				],
				changedData: [
					{
						action: 'insert',
						id: null,
						// a TARGET pick (test80 targets test3): an off-target one is refused (RCZ-019)
						value: { type: 'dd151', section_id: '40', section_tipo: 'test3' },
					},
				],
			}),
		);
		expect(response.status).toBe(200);
		const body = response.body as {
			data: { context: unknown[]; data: Record<string, unknown>[] };
		};
		const item = body.data.data.find((entry) => entry.tipo === PORTAL);
		expect(item).toBeDefined();
		// The client's link_record reads pagination.total and requires it to have
		// grown; the chip list must carry BOTH the prior chip and the new one.
		expect((item?.pagination as { total?: number } | undefined)?.total).toBe(2);
		expect((item?.entries as unknown[]).length).toBe(2);
		// Relation echoes carry context too (the client reuses the save response as
		// a build response — component_portal.js:632 reads result.context.length).
		expect(body.data.context.length).toBeGreaterThan(0);

		const after = await worldState(SENTINEL_ID);
		expect(after.row).toBe(before.row);
		expect(after.maxTm).toBe(before.maxTm);
		expect(after.activity).toBe(before.activity);
	});

	test('an action outside the temporal allowlist is refused loudly, never silently applied', async () => {
		const before = await worldState(SENTINEL_ID);
		const response = await dispatch(
			saveRqo({
				tipo: LITERAL,
				sectionId: SENTINEL_ID,
				temporal: true,
				changedData: [{ action: 'sort_by_column', value: null }],
			}),
		);
		expect(response.status).toBe(400);
		expect(JSON.stringify(response.body)).toContain('temporal');
		const after = await worldState(SENTINEL_ID);
		expect(after.row).toBe(before.row);
	});

	test('the record-lifecycle doors refuse a temporal instance', async () => {
		const before = await worldState(SENTINEL_ID);
		for (const action of ['create', 'duplicate', 'delete']) {
			const response = await dispatchRqo(
				{
					action,
					dd_api: 'dd_core_api',
					source: {
						tipo: LITERAL,
						section_tipo: SECTION,
						section_id: SENTINEL_ID,
						is_temporal: true,
					},
				} as unknown as Rqo,
				tsContext as never,
			);
			expect(response.status, `${action} must refuse a temporal source`).toBe(400);
			expect(JSON.stringify(response.body)).toContain('temporal');
		}
		const after = await worldState(SENTINEL_ID);
		expect(after.row).toBe(before.row);
	});
});

// ---------------------------------------------------------------------------
// Static halves — the flag, the producers, the totality.
// ---------------------------------------------------------------------------

/** Strip comments so PROSE about the flag never satisfies (or trips) a scan. */
function stripComments(source: string): string {
	return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function walk(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir)) {
		if (entry === 'node_modules' || entry.startsWith('.')) continue;
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) walk(full, out);
		else out.push(full);
	}
	return out;
}

/**
 * The dd_core_api temporal door census (plan Q3.7 layout). `modules`: action →
 * module source. A WRITE DOOR is a module that NAMES a write engine anywhere —
 * by AST: an Identifier (an alias, a destructure, a by-reference use) or a
 * LITERAL string equal to it (`import { 'x' as y }`, `rec['x']`); comments,
 * strings and regexes cannot hide it — in the module or in a handlers/ helper it loads
 * (transitively — handlerHelperClosure), or that makes a load the census cannot
 * judge or reaches a helper that does not exist (fail closed). It is MISSING the
 * refusal when its exported handler `<camelCase action>Action` — any declaration
 * form, located by AST — holds no `isTemporalSource` CALL (by AST: a string
 * cannot forge it). A module without that export THROWS (fail closed).
 * HONEST LIMIT: a name BUILT at runtime (`rec['save' + 'ComponentData']`, `rec[key]`,
 * `Object.values(rec)[0]`) is not seen. A module OUTSIDE handlers/ is not followed — a write wrapper there
 * (e.g. section/record/delete_door.ts) is seen only by its exported name in the
 * hand-kept WRITE_ENGINES list (RCD-05 added deleteRecordsThroughDoor by hand).
 */
function temporalDoorFindings(
	modules: ReadonlyMap<string, string>,
	engines: readonly string[],
	readHelper: (name: string) => string = (name) =>
		readFileSync(join(ROOT, 'src/core/api/handlers', name), 'utf8'),
): { writeDoors: string[]; missing: string[] } {
	const writeDoors: string[] = [];
	const missing: string[] = [];
	for (const [action, source] of [...modules].sort(([a], [b]) => a.localeCompare(b))) {
		const exportName = `${action.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())}Action`;
		const program = parse(source, { sourceType: 'module', plugins: ['typescript'] }).program;
		let span: { start: number; end: number } | null = null;
		for (const statement of program.body) {
			if (statement.type !== 'ExportNamedDeclaration' || !statement.declaration) continue;
			const declaration = statement.declaration;
			if (declaration.type === 'FunctionDeclaration' && declaration.id?.name === exportName) {
				span = { start: declaration.start ?? 0, end: declaration.end ?? 0 };
			}
			if (declaration.type === 'VariableDeclaration') {
				for (const declarator of declaration.declarations) {
					if (declarator.id.type === 'Identifier' && declarator.id.name === exportName) {
						span = { start: declarator.start ?? 0, end: declarator.end ?? 0 };
					}
				}
			}
		}
		if (span === null) throw new Error(`dd_core_api/${action}.ts exports no ${exportName}`);
		// The handlers/ helpers the module loads — TRANSITIVELY, resolved by AST (any
		// literal load: `.js`/extensionless resolved) — are part of its write surface:
		// an engine named in a helper a thin action forwards to makes it a door. (A
		// non-literal load in an action module is refused by core_api_action_modules
		// leg 4.)
		const { helpers, unjudged } = handlerHelperClosure(
			`dd_core_api/${action}.ts`,
			source,
			readHelper,
		);
		// A load the census cannot judge may reach a write engine: such a module is
		// treated as a door (FAIL CLOSED — it must carry the refusal).
		const unknowable = unjudged.length > 0;
		// A NAME, by AST (comments, strings and regexes cannot hide it), not a call: an
		// aliased import, a destructure, a by-reference use or a LITERAL string-named
		// binding (`import { 'saveComponentData' as persist }`) still names it.
		const namesEngine = [
			program as unknown as AstNode,
			...helpers.map((name) => parseModule(readHelper(name))),
		].some((unit) => identifierNames(unit).some((name) => engines.includes(name)));
		if (!unknowable && !namesEngine) continue;
		writeDoors.push(action);
		const handlerSpan = span;
		let refuses = false;
		walkAst(program, [], (node) => {
			if (node.type !== 'CallExpression') return;
			if ((node.start as number) < handlerSpan.start || (node.end as number) > handlerSpan.end)
				return;
			const callee = node.callee as AstNode;
			const name =
				callee.type === 'Identifier'
					? callee.name
					: callee.type === 'MemberExpression'
						? (callee.property as AstNode).name
						: undefined;
			if (name === 'isTemporalSource') refuses = true;
		});
		if (!refuses) missing.push(action);
	}
	return { writeDoors, missing };
}

const HANDLERS_DIR = join(ROOT, 'src/core/api/handlers');

function parseModule(text: string): AstNode {
	return parse(text, { sourceType: 'module', plugins: ['typescript'] })
		.program as unknown as AstNode;
}

/**
 * Every NAME a program spells: each Identifier, and each string (a literal or a
 * no-expression template) — a string-named import, key or computed member names
 * its target as surely as an identifier. Over-inclusion only makes a door (loud).
 */
function identifierNames(program: AstNode): string[] {
	const names: string[] = [];
	walkAst(program, [], (node) => {
		if (node.type === 'Identifier') names.push(String(node.name));
		else {
			const literal = literalSpecifier(node);
			if (literal !== null) names.push(literal);
		}
	});
	return names;
}

/**
 * Every src/core/api/handlers/ module (outside dd_core_api/) reachable from a
 * handlers-relative module, TRANSITIVELY, through the SAME load census as
 * core_api_action_modules leg 4 (test/helpers/module_loads.ts: import, re-export,
 * `import()`, type import, `import x = require`, `require`, `import.meta.require`,
 * `module.require`, `mock.module`; a no-expression template is a literal).
 * Relative, absolute and `file://` specifiers resolve (`.js`/`.mjs` → `.ts`, no
 * extension → `.ts`). FAIL CLOSED: a non-literal load anywhere in the closure is
 * returned in `unjudged` (what it loads is unknown). Paths are handlers-relative.
 */
function handlerHelperClosure(
	start: string,
	source: string,
	read: (name: string) => string,
): { helpers: string[]; unjudged: string[] } {
	const seen = new Set<string>();
	const unjudged: string[] = [];
	const found = new Set<string>(); // the helpers actually read
	const visit = (from: string, text: string): void => {
		const program = parseModule(text);
		const targets: string[] = [];
		walkAst(program, [], (node) => {
			const argument = loadArgument(node);
			if (argument === undefined || argument === null) return;
			const specifier = literalSpecifier(argument);
			if (specifier === null) {
				const line = (node.loc as { start: { line: number } } | undefined)?.start.line ?? 0;
				unjudged.push(`${from}:${line}`);
				return;
			}
			let absolute: string | null = null;
			if (specifier.startsWith('file://')) absolute = fileURLToPath(specifier);
			else if (specifier.startsWith('/')) absolute = normalize(specifier);
			else if (specifier.startsWith('.')) absolute = join(HANDLERS_DIR, dirname(from), specifier);
			if (absolute === null || !absolute.startsWith(`${HANDLERS_DIR}/`)) return; // a package / outside handlers/
			const raw = absolute.slice(HANDLERS_DIR.length + 1);
			const mapped = asModuleFile(raw);
			// `save.helpers` is a module name, not an extension: Bun loads save.helpers.ts.
			const target = mapped.endsWith('.ts') ? mapped : `${raw}.ts`;
			// An action module loading another is refused by leg 4; a HELPER loading
			// one is followed (that action module's engines reach the caller).
			if (from.startsWith('dd_core_api/') && target.startsWith('dd_core_api/')) return;
			targets.push(target);
		});
		for (const target of targets) {
			if (seen.has(target)) continue;
			seen.add(target);
			let text: string;
			try {
				text = read(target);
			} catch {
				unjudged.push(`${from}: ${target} (no such module)`); // fail closed
				continue;
			}
			found.add(target);
			visit(target, text);
		}
	};
	visit(start, source);
	return { helpers: [...found].sort(), unjudged };
}

describe('WC-059 — the flag has one reader and a frozen producer set', () => {
	test('src/ reads source.is_temporal in exactly ONE place (the predicate)', () => {
		const readers = walk(join(ROOT, 'src'))
			.filter((file) => file.endsWith('.ts'))
			.filter((file) => stripComments(readFileSync(file, 'utf8')).includes('is_temporal'))
			.map((file) => file.slice(ROOT.length + 1))
			.sort();
		// The wire field is touched only where it is DECLARED; every door goes
		// through isTemporalSource. A second reader is how a concept acquires a
		// second, subtly different definition — which is the failure mode that
		// produced this bug in the first place (the client's notion of "temporal"
		// and the server's silently diverged).
		expect(readers).toEqual(['src/core/concepts/rqo.ts']);
	});

	test('the CLIENT producers of is_temporal are a frozen, reason-stamped allowlist', () => {
		// An allowlist you may append to is not an allowlist. A sixth temporal
		// producer must fail HERE — in CI — not in a user's data, because a
		// producer the door does not cover is a 400 in the user's face at best
		// and (before this door existed) a silent overwrite at worst.
		const PRODUCERS: Record<string, string> = {
			'tools/tool_propagate_component_data/js/tool_propagate_component_data.js':
				'the propagation value widget — a clone of the clicked component, built on every tool open',
			'client/dedalo/core/services/service_tmp_section/js/service_tmp_section.js':
				'the staging form behind tool_import_marc21 / zotero / files',
			'client/dedalo/core/component_text_area/js/render_draw.js': 'the F2 draw-tag modal',
			'client/dedalo/core/component_text_area/js/render_reference.js':
				'the reference/thesaurus tag picker',
			'client/dedalo/core/section/js/view_graph_solved_section.js':
				'graph-view fallback instance (never built, never saved)',
			'client/dedalo/core/common/js/common.js':
				'create_source — the SENDER: forwards self.is_temporal onto the RQO source',
			'client/dedalo/core/component_common/js/component_common.js':
				'the instance option itself (self.is_temporal = options.is_temporal ?? false)',
			'client/dedalo/core/component_input_text/js/component_input_text.js':
				'a READER, not a producer: a temporal instance never asks for hidden duplicates',
		};
		const found = [...walk(join(ROOT, 'client')), ...walk(join(ROOT, 'tools'))]
			.filter((file) => file.endsWith('.js'))
			.filter((file) => stripComments(readFileSync(file, 'utf8')).includes('is_temporal'))
			.map((file) => file.slice(ROOT.length + 1))
			.sort();
		expect(found).toEqual(Object.keys(PRODUCERS).sort());
		for (const [file, reason] of Object.entries(PRODUCERS)) {
			expect(reason.length, `${file} needs a substantive reason`).toBeGreaterThan(20);
		}
	});

	// WC-079 applies the SAME discipline to the persistence opt-in. Without it the
	// safety argument for the store is unenforced prose: the whole reason the other
	// four temporal producers are safe is that they never send a scope, and nothing
	// would have stopped a fifth from starting to.
	test('src/ reads source.temporal_scope in exactly ONE place (the address builder)', () => {
		const readers = walk(join(ROOT, 'src'))
			.filter((file) => file.endsWith('.ts'))
			.filter((file) => stripComments(readFileSync(file, 'utf8')).includes('temporal_scope'))
			.map((file) => file.slice(ROOT.length + 1))
			.sort();
		// Declared in rqo.ts, read only by temporal_store.temporalScratchAddress.
		expect(readers).toEqual([
			'src/core/concepts/rqo.ts',
			'src/core/section/record/temporal_store.ts',
		]);
	});

	test('the CLIENT producers of temporal_scope are a frozen, reason-stamped allowlist', () => {
		// A fifth producer opting itself in is the WC-079 nightmare: the propagate
		// tool would start restoring a stale value into a bulk write across every
		// SQO match. That must fail in CI, not in a user's records.
		const SCOPE_PRODUCERS: Record<string, string> = {
			'client/dedalo/core/services/service_tmp_section/js/service_tmp_section.js':
				'the ONLY producer that opts in — the staging form, whose children autoload and so need the value back',
			'client/dedalo/core/common/js/common.js':
				'create_source — the SENDER: forwards self.temporal_scope onto the RQO source',
			'client/dedalo/core/component_common/js/component_common.js':
				'the instance option itself (self.temporal_scope = options.temporal_scope ?? null)',
		};
		const found = [...walk(join(ROOT, 'client')), ...walk(join(ROOT, 'tools'))]
			.filter((file) => file.endsWith('.js'))
			.filter((file) => stripComments(readFileSync(file, 'utf8')).includes('temporal_scope'))
			.map((file) => file.slice(ROOT.length + 1))
			.sort();
		expect(found).toEqual(Object.keys(SCOPE_PRODUCERS).sort());
		for (const [file, reason] of Object.entries(SCOPE_PRODUCERS)) {
			expect(reason.length, `${file} needs a substantive reason`).toBeGreaterThan(20);
		}
	});

	// WC-059 addendum 2026-12-22: the ORIGIN exempts stored links from the insert
	// law, so who reads it and who sends it are frozen like the two flags above.
	test('src/ reads source.temporal_origin in exactly ONE place (the origin reader)', () => {
		const readers = walk(join(ROOT, 'src'))
			.filter((file) => file.endsWith('.ts'))
			.filter((file) => stripComments(readFileSync(file, 'utf8')).includes('temporal_origin'))
			.map((file) => file.slice(ROOT.length + 1))
			.sort();
		// Declared in rqo.ts, read by temporal_origin.ts; temporal.ts names the
		// module in its import, never the wire field.
		expect(readers).toEqual([
			'src/core/concepts/rqo.ts',
			'src/core/section/record/temporal.ts',
			'src/core/section/record/temporal_origin.ts',
		]);
		const door = stripComments(
			readFileSync(join(ROOT, 'src/core/section/record/temporal.ts'), 'utf8'),
		);
		expect(door.match(/temporal_origin/g)).toHaveLength(1);
		expect(door).toContain("from './temporal_origin.ts'");
	});

	test('the CLIENT producers of temporal_origin are a frozen, reason-stamped allowlist', () => {
		// Only an instance that RE-SENDS the stored value of its own (section_tipo,
		// tipo) has an origin. The text_area pickers do not: they seed a search
		// component from ANOTHER component's value (the tags field).
		const ORIGIN_PRODUCERS: Record<string, string> = {
			'tools/tool_propagate_component_data/js/tool_propagate_component_data.js':
				'the ONLY producer — its clone is seeded with the open record value of the same component',
			'client/dedalo/core/common/js/common.js':
				'create_source — the SENDER: forwards self.temporal_origin onto the RQO source',
			'client/dedalo/core/component_common/js/component_common.js':
				'the instance option itself (self.temporal_origin = options.temporal_origin ?? null)',
		};
		const found = [...walk(join(ROOT, 'client')), ...walk(join(ROOT, 'tools'))]
			.filter((file) => file.endsWith('.js'))
			.filter((file) => stripComments(readFileSync(file, 'utf8')).includes('temporal_origin'))
			.map((file) => file.slice(ROOT.length + 1))
			.sort();
		expect(found).toEqual(Object.keys(ORIGIN_PRODUCERS).sort());
		for (const [file, reason] of Object.entries(ORIGIN_PRODUCERS)) {
			expect(reason.length, `${file} needs a substantive reason`).toBeGreaterThan(20);
		}
	});

	test('every RECORD-WRITING dd_core_api door consults isTemporalSource', () => {
		// One module per action (plan Q3.7): the action set is the LIVE registry
		// (never a walk that could drop a module), each action's module is
		// handlers/dd_core_api/<action>.ts — a missing one is red, not skipped.
		const actions = listRegisteredActions()
			.filter(({ apiClass }) => apiClass === 'dd_core_api')
			.map(({ action }) => action);
		expect(actions.length).toBeGreaterThan(10);
		const modules = new Map<string, string>();
		for (const action of actions) {
			const file = join(ROOT, 'src/core/api/handlers/dd_core_api', `${action}.ts`);
			modules.set(action, readFileSync(file, 'utf8')); // throws when the module is missing
		}
		expect(modules.size).toBe(actions.length);

		// The write ENGINES a door must funnel through to touch a matrix record.
		// Deriving the door set from these — instead of allowlisting read doors —
		// means a NEW write door is covered the day it is written, and no stale
		// exemption can quietly go wrong.
		const WRITE_ENGINES = [
			'saveComponentData',
			'createSectionRecord',
			'duplicateSectionRecord',
			'deleteSectionRecord',
			'deleteSectionData',
			// RCD-05: the delete door now reaches the engines through the record-delete
			// door (delete_door.ts, shared with MCP). That door takes no RQO source, so
			// the temporal refusal can only live at the RQO door that calls it.
			'deleteRecordsThroughDoor',
		];
		// A module that calls a write engine ANYWHERE (its handler or a helper of
		// it) is a write door; the refusal must sit in the HANDLER itself, before
		// any helper runs — a helper consulting the flag does not make the door.
		const { writeDoors, missing } = temporalDoorFindings(modules, WRITE_ENGINES);
		// Self-test: if the engine names are ever renamed, this scan would silently
		// find nothing and pass. The four known write doors must be present.
		expect(writeDoors).toEqual(['create', 'delete', 'duplicate', 'save']);
		// The one non-action module the doors share (core_read_gates.ts) names no write
		// engine — a write hidden in it would reach a door this census cannot see.
		const shared = stripComments(
			readFileSync(join(ROOT, 'src/core/api/handlers/core_read_gates.ts'), 'utf8'),
		);
		expect(WRITE_ENGINES.filter((engine) => new RegExp(`\\b${engine}\\b`).test(shared))).toEqual(
			[],
		);
		expect(
			missing,
			`dd_core_api doors that WRITE a record without consulting isTemporalSource: ${missing.join(', ')}`,
		).toEqual([]);
	});

	test('the door census is fail-closed (planted modules)', () => {
		const engines = ['saveComponentData'];
		const planted = (handler: string): Map<string, string> =>
			new Map([
				[
					'planted',
					`import { saveComponentData } from 'x';\nasync function helper() { await saveComponentData(); }\n${handler}`,
				],
			]);
		// A function-declared handler is found; a helper-only write still makes a write door.
		expect(
			temporalDoorFindings(
				planted('export async function plantedAction(rqo) { return helper(); }'),
				engines,
			),
		).toEqual({ writeDoors: ['planted'], missing: ['planted'] });
		expect(
			temporalDoorFindings(
				planted(
					'export const plantedAction = async (rqo) => { if (isTemporalSource(rqo.source)) throw 1; return helper(); };',
				),
				engines,
			),
		).toEqual({ writeDoors: ['planted'], missing: [] });
		// The flag consulted only inside a helper does not count for the door.
		expect(
			temporalDoorFindings(
				planted(
					'function check(s) { return isTemporalSource(s); }\nexport const plantedAction = async (rqo) => helper();',
				),
				engines,
			).missing,
		).toEqual(['planted']);
		// An aliased or by-reference engine still makes a write door.
		const aliased = new Map([
			[
				'planted',
				`import { saveComponentData as persist } from 'x';\nexport const plantedAction = async (rqo) => persist(rqo);`,
			],
		]);
		expect(temporalDoorFindings(aliased, engines)).toEqual({
			writeDoors: ['planted'],
			missing: ['planted'],
		});
		const byReference = new Map([
			['planted', `export const plantedAction = async (rqo) => rqo.items.map(saveComponentData);`],
		]);
		expect(temporalDoorFindings(byReference, engines).writeDoors).toEqual(['planted']);
		// A thin action forwarding to a handlers/ helper that writes is a write door.
		const forwarding = new Map([
			[
				'planted',
				`import { plantedDoor } from '../planted_door.ts';\nexport const plantedAction = plantedDoor;`,
			],
		]);
		const helper = (name: string): string =>
			name === 'planted_door.ts'
				? 'export const plantedDoor = async (rqo) => saveComponentData(rqo);'
				: name === 'planted_hop.ts'
					? "export { plantedDoor } from './planted_door';"
					: '';
		expect(temporalDoorFindings(forwarding, engines, helper)).toEqual({
			writeDoors: ['planted'],
			missing: ['planted'],
		});
		// Extensionless, `.js` and two-hop forwarding are followed too.
		// Every load shape and spelling of leg 4's census is followed: extensionless,
		// `.js`, two hops, a template, `import x = require`, `import.meta.require`.
		for (const load of [
			`import { plantedDoor } from '../planted_door';`,
			`import { plantedDoor } from '../planted_door.js';`,
			`import { plantedDoor } from '../planted_hop.ts';`,
			'const { plantedDoor } = await import(`../planted_door.ts`);',
			`import planted = require('../planted_door.ts');\nconst plantedDoor = planted.plantedDoor;`,
			`const { plantedDoor } = import.meta.require('../planted_door.ts');`,
			`const { plantedDoor } = module.require('file://${ROOT}/src/core/api/handlers/planted_door.ts');`,
			`import { plantedDoor } from '${ROOT}/src/core/api/handlers/x/../planted_door.ts';`,
		]) {
			const forwarded = new Map([
				['planted', `${load}\nexport const plantedAction = plantedDoor;`],
			]);
			expect({ load, ...temporalDoorFindings(forwarded, engines, helper) }).toEqual({
				load,
				writeDoors: ['planted'],
				missing: ['planted'],
			});
		}
		// A load the census cannot judge — in the module or in a followed helper — is a door.
		const unjudgeable = new Map([
			['planted', 'const m = await import(where);\nexport const plantedAction = m.run;'],
		]);
		expect(temporalDoorFindings(unjudgeable, engines, helper)).toEqual({
			writeDoors: ['planted'],
			missing: ['planted'],
		});
		const viaHelper = (name: string): string =>
			name === 'planted_dyn.ts' ? 'export const run = (await import(where)).run;' : '';
		const dynamic = new Map([
			['planted', `import { run } from '../planted_dyn.ts';\nexport const plantedAction = run;`],
		]);
		expect(temporalDoorFindings(dynamic, engines, viaHelper)).toEqual({
			writeDoors: ['planted'],
			missing: ['planted'],
		});
		// A string-named engine is still named.
		for (const spelling of [
			"import { 'saveComponentData' as persist } from '../../section/record/save_component.ts';\nexport const plantedAction = persist;",
			"import * as rec from '../../section/record/save_component.ts';\nexport const plantedAction = (rqo) => rec['saveComponentData'](rqo);",
			"export const plantedAction = async (rqo) => { const { 'saveComponentData': persist } = await import('../../section/record/save_component.ts'); return persist(rqo); };",
		]) {
			expect({
				spelling,
				...temporalDoorFindings(new Map([['planted', spelling]]), engines, () => ''),
			}).toEqual({
				spelling,
				writeDoors: ['planted'],
				missing: ['planted'],
			});
		}
		// A regex cannot hide an engine either.
		const regexHole = new Map([
			[
				'planted',
				'const RE = /a\\/*b/;\nexport const plantedAction = async (rqo) => saveComponentData(rqo);\n/** doc */',
			],
		]);
		expect(temporalDoorFindings(regexHole, engines, () => '')).toEqual({
			writeDoors: ['planted'],
			missing: ['planted'],
		});
		// A string cannot hide an engine (`'image/*'` before the call), nor forge the refusal.
		const tricky = new Map([
			[
				'planted',
				"const ACCEPT = 'image/*';\nexport const plantedAction = async (rqo) => { const label = 'isTemporalSource('; return saveComponentData(rqo); };\n/** doc */",
			],
		]);
		expect(temporalDoorFindings(tricky, engines, () => '')).toEqual({
			writeDoors: ['planted'],
			missing: ['planted'],
		});
		// A dotted extensionless helper (`../save.helpers` → save.helpers.ts) is followed;
		// one that does not exist is unjudged (a door, fail closed).
		const dotted = (name: string): string => {
			if (name === 'planted.helpers.ts') return 'export const plantedDoor = saveComponentData;';
			throw new Error(`no ${name}`);
		};
		for (const load of [`'../planted.helpers'`, `'../planted_missing.ts'`]) {
			const forwarded = new Map([
				[
					'planted',
					`import { plantedDoor } from ${load};\nexport const plantedAction = plantedDoor;`,
				],
			]);
			expect({ load, ...temporalDoorFindings(forwarded, engines, dotted) }).toEqual({
				load,
				writeDoors: ['planted'],
				missing: ['planted'],
			});
		}
		// A HELPER that loads an action module is followed into it.
		const viaAction = (name: string): string =>
			name === 'planted_bridge.ts'
				? "export { persist } from './dd_core_api/planted_writer.ts';"
				: name === 'dd_core_api/planted_writer.ts'
					? 'export const persist = saveComponentData;'
					: '';
		const bridged = new Map([
			[
				'planted',
				`import { persist } from '../planted_bridge.ts';\nexport const plantedAction = persist;`,
			],
		]);
		expect(temporalDoorFindings(bridged, engines, viaAction)).toEqual({
			writeDoors: ['planted'],
			missing: ['planted'],
		});
		// Another action module loaded BY an action module is not followed: core_api_action_modules
		// leg 4 refuses that load outright. (Outside handlers/: see the HONEST LIMIT on the census.)
		const writing = (): string => 'export const plantedDoor = saveComponentData;';
		for (const load of [`import { plantedDoor } from './planted_other.ts';`]) {
			const forwarded = new Map([
				['planted', `${load}\nexport const plantedAction = plantedDoor;`],
			]);
			expect({ load, ...temporalDoorFindings(forwarded, engines, writing) }).toEqual({
				load,
				writeDoors: [],
				missing: [],
			});
		}
		// …and a pure read action (no engine, literal loads only) is not.
		const reader = new Map([
			[
				'planted',
				`import { readThing } from '../planted_read.ts';\nexport const plantedAction = readThing;`,
			],
		]);
		expect(temporalDoorFindings(reader, engines, () => 'export const readThing = 1;')).toEqual({
			writeDoors: [],
			missing: [],
		});
		// A module whose handler export cannot be found is red, never skipped.
		expect(() => temporalDoorFindings(planted('export const other = 1;'), engines)).toThrow();
	});

	test('the record-delete door is reached only from doors that cannot carry a temporal source unchecked', () => {
		// RCD-05 lifted the delete orchestration out of dd_core_api. The door takes no
		// RQO source, so it cannot refuse a temporal instance itself: every caller must
		// be either an RQO door that consults isTemporalSource (dd_core_api, gated
		// above) or a door with no RQO source at all (the MCP tool — its input is
		// {section_tipo, section_id}; there is no temporal instance on that wire).
		const callers = walk(join(ROOT, 'src'))
			.filter((file) => file.endsWith('.ts'))
			.filter((file) =>
				stripComments(readFileSync(file, 'utf8')).includes('deleteRecordsThroughDoor('),
			)
			.map((file) => file.slice(ROOT.length + 1))
			.filter((file) => file !== 'src/core/section/record/delete_door.ts')
			.sort();
		expect(callers).toEqual([
			'src/ai/mcp/tools/records_write.ts',
			'src/core/api/handlers/dd_core_api/delete.ts',
		]);
		const door = stripComments(
			readFileSync(join(ROOT, 'src/core/section/record/delete_door.ts'), 'utf8'),
		);
		expect(door).not.toMatch(/RqoSource|is_temporal|\bsource\b/);
		const mcp = stripComments(
			readFileSync(join(ROOT, 'src/ai/mcp/tools/records_write.ts'), 'utf8'),
		);
		expect(mcp).not.toMatch(/RqoSource|is_temporal/);
	});

	test('the temporal door itself reaches exactly ONE write engine, and it is add_new_element', () => {
		// The scan above only sees dd_core_api. A write reached THROUGH temporal.ts
		// is invisible to it — and there is exactly one: applyAddNewElement, which
		// creates the TARGET record. Pin that to one call site so a second write
		// cannot be added to this door without deliberately editing this list, and
		// so the "never persists" claim in the module header and in WC-059 stays
		// true-with-a-named-exception rather than quietly false.
		const source = stripComments(
			readFileSync(join(ROOT, 'src/core/section/record/temporal.ts'), 'utf8'),
		);
		const WRITE_ENGINES = [
			'saveComponentData',
			'createSectionRecord',
			'duplicateSectionRecord',
			'deleteSectionRecord',
			'deleteSectionData',
			'persistRecordKeys',
			'updateMatrixRecord',
			'insertMatrixRecordWithCounter',
			'recordTimeMachine',
		];
		const reached = WRITE_ENGINES.filter((engine) => source.includes(engine));
		expect(
			reached,
			`temporal.ts must reach no write engine directly: ${reached.join(', ')}`,
		).toEqual([]);
		// The one indirect write, and its guards, must be present together.
		const addNewCalls = source.match(/applyAddNewElement\(/g) ?? [];
		expect(addNewCalls.length).toBe(1);
		expect(source).toContain('isConsultationOnlySection');
		expect(source).toContain('skipHostFilterRead');
	});
});
