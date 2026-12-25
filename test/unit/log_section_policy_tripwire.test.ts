/**
 * TRIPWIRE — an append-only LOG SECTION's policy is declared in ONE place.
 *
 * WHY THIS EXISTS. dd15 (Time Machine) and dd542 (Activity) are not a family in
 * the ontology — nothing in `dd_ontology` says they are the same kind of thing —
 * but the ENGINE has always treated them as one, and it did so through several
 * separate literal sets in different modules. Each had to be remembered
 * independently whenever either section changed, and one of them HAD ALREADY
 * DRIFTED: `SUPPRESS_SECTION_INFO` listed dd542 as a deliberate divergence while
 * dd15's identical need went unnoticed for months (WC-045). That is the failure
 * this gate exists to prevent recurring.
 *
 * The registry is `LOG_SECTION_POLICY` in `concepts/section.ts`. This gate holds
 * three things:
 *
 *   1. NO NEW COPIES — the resolver layer, search, security and tools may not DECIDE on
 *      a log-section tipo, which is how a per-section rule gets re-derived by hand. The
 *      gate reads the code, not its text: the literal, the engine's constant and a local
 *      name for either are one spelling, a comment is none (RDA-1507). Files that
 *      legitimately decide on one for another reason are declared below WITH it and the
 *      exact number of their sites. HONEST LIMIT: a `Set` or a table keyed by tipo is
 *      data here.
 *   2. THE POLICY STILL BINDS — the registry is not merely present but consumed:
 *      the sortability and section-info answers must come FROM it, asserted
 *      through the public helpers rather than by reading the map back.
 *   3. A TEST ADDRESSES AN ACTIVITY ROW BY THE COLUMNS IT HAS (RCZ-269) — the
 *      facts of an event live in `misc.dd551`, its WHERE in `string.dd546`;
 *      nothing writes `data`. 30 gates swept their rows by `data->>…`: a
 *      predicate that matches nothing, errors on nothing and left ~900 rows on
 *      the suite database per run. The doors are test/helpers/activity_rows.ts.
 *      The same nothing comes from the right column with the wrong JSON type:
 *      `relation @>` an actor's id as a STRING, where the log stores an int
 *      (RDA-1701).
 *   4. A TEST REMOVES A BULK RUN WHOLE — every batch door mints a dd800 record,
 *      and minting logs an activity row. 60 gates deleted the record and its
 *      history by hand and left the row (9 to 27 per file and run): one door,
 *      `sweepBulkRuns`, removes the three. HONEST LIMIT: the rule sees a delete
 *      that names dd800 (or a constant holding it) in its own statement; a delete
 *      whose section is a loop variable, and a gate that never removes its run,
 *      are not seen here. The door itself is run in bulk_process_id_tripwire (this
 *      file is in the tier without a database).
 *
 * POLICY, NOT MECHANISM. The two sections deliberately do NOT share a read path:
 * `matrix_activity` is in MATRIX_TABLE_ALLOWLIST and dd542 reads through the
 * ordinary matrixReadSource + buildSearchSql, while `matrix_time_machine` is
 * deliberately outside it and dd15 has its own read source over physical
 * columns. Two tables, two read paths, one policy — so this gate never asserts
 * they read alike.
 */
// Migrated to the generic `test` TLD 2026-08-20 (AGENTS.md hard rules): the ordinary-section control is the phase-2 `test` clone (src/core/test_data/test_tld_tipo_map.json); the log registry it must not leak into is seed-shipped dd.

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	ACTIVITY_SECTION_TIPO,
	ACTIVITY_WHEN_TIPO,
	LOG_SECTION_POLICY,
	logSectionColumnIsSortable,
	logSectionSuppressesSectionInfo,
	TIME_MACHINE_SECTION_TIPO,
	TIME_MACHINE_SORTABLE_TIPOS,
} from '../../src/core/concepts/section.ts';
import { type AstNode, literalSpecifier, nameOf, walkAst } from '../helpers/ast_walk.ts';
import { parseProgram } from '../helpers/door_census.ts';
import { engineSourceFilesRelative } from '../helpers/engine_source_corpus.ts';
import { stripComments } from '../helpers/strip_comments.ts';
import { testTreeSourceFiles } from '../helpers/test_tree_corpus.ts';

const REPO = join(import.meta.dir, '..', '..');
/** Where a hand-rolled per-section rule would most plausibly reappear. */
const SCANNED = [
	'src/core/relations',
	'src/core/resolve',
	'src/core/search',
	'src/core/section',
	'src/core/security',
	'src/core/tools',
];
const LOG_TIPOS = [TIME_MACHINE_SECTION_TIPO, ACTIVITY_SECTION_TIPO];
/** The names the engine itself writes a log tipo with. */
const LOG_TIPO_NAMES = ['TIME_MACHINE_SECTION_TIPO', 'ACTIVITY_SECTION_TIPO'];

/**
 * Files that legitimately decide on a log-section tipo for a reason that is NOT the policy:
 * how many decisions each takes, and why. The number is exact both ways: a new decision in a
 * declared file is an offender, and one that goes away leaves its row stale.
 */
const DECLARED: Readonly<Record<string, { sites: number; reason: string }>> = {
	'src/core/section/read.ts': {
		sites: 3,
		reason:
			'the dd15 READ PATH: which column source, which context builder and which floor a history read takes — dd542 reads like any section',
	},
	'src/core/section/read_facade.ts': {
		sites: 1,
		reason:
			'the Time Machine ACL gate: an UNSCOPED browse is gated against dd15 itself, which is what makes it global-admin only',
	},
	'src/core/section/list_definitions/time_machine_list.ts': {
		sites: 2,
		reason:
			'the dd15 ACL gate + column authority: it resolves the §7.4 grant and derives each surface’s columns',
	},
	'src/core/relations/models/relation_related.ts': {
		sites: 1,
		reason:
			'a history row is no node of the graph (RDA-581): its cell shows what was stored then, never live back-references',
	},
	'src/core/search/order_path.ts': {
		sites: 1,
		reason:
			'the dd542 When order is served by section_id (WC-044): HOW a sortable column is ordered; WHICH ones are is the policy',
	},
	'src/core/security/permissions.ts': {
		sites: 2,
		reason: 'the dd15 read floor (WC-2026-08-14): history has no profile grant of its own',
	},
	'src/core/security/search_element_grant.ts': {
		sites: 1,
		reason: 'the dd15 floor again, for a search leaf: only dd15’s own elements take the rule grant',
	},
	'src/core/tools/registry.ts': {
		sites: 1,
		reason: 'a history list is offered tool_export only: no other tool can work on a history row',
	},
};

const COMPARISONS = new Set(['===', '!==', '==', '!=']);

/** The nodes `node` chooses by: the operands of a comparison or a default, a case, a membership list. */
function decidingOperands(node: AstNode): unknown[] {
	if (node.type === 'BinaryExpression') {
		return COMPARISONS.has(node.operator as string) ? [node.left, node.right] : [];
	}
	if (node.type === 'LogicalExpression') return [node.left, node.right];
	if (node.type === 'SwitchCase') return [node.test];
	if (node.type !== 'CallExpression') return [];
	const callee = node.callee as AstNode;
	if (callee.type !== 'MemberExpression' || nameOf(callee.property) !== 'includes') return [];
	const list = callee.object as AstNode;
	return list.type === 'ArrayExpression' ? (list.elements as unknown[]) : [];
}

/** Every decision `source` takes on a log-section tipo: spelled out, by the engine's constant, or by a local name for either. */
function logTipoDecisions(source: string): number[] {
	const program = parseProgram('source.ts', source);
	const names = new Set(LOG_TIPO_NAMES);
	const isLogTipo = (node: unknown): boolean =>
		LOG_TIPOS.includes(literalSpecifier(node) ?? '') ||
		((node as AstNode | null)?.type === 'Identifier' && names.has(nameOf(node)));
	walkAst(program, [], (node) => {
		if (node.type === 'ImportSpecifier' && names.has(nameOf(node.imported))) {
			names.add(nameOf(node.local));
		}
		if (node.type === 'VariableDeclarator' && isLogTipo(node.init)) names.add(nameOf(node.id));
	});
	const lines: number[] = [];
	walkAst(program, [], (node) => {
		if (!decidingOperands(node).some(isLogTipo)) return;
		lines.push((node.loc as { start: { line: number } }).start.line);
	});
	return lines;
}

describe('log-section policy has ONE home', () => {
	test('every decision on a log-section tipo is the policy’s, or declared with its reason', () => {
		const scanned = engineSourceFilesRelative().filter((file) =>
			SCANNED.some((root) => file.startsWith(`${root}/`)),
		);
		expect(scanned.length).toBeGreaterThan(250);
		const found: Record<string, number[]> = {};
		for (const file of scanned) {
			const lines = logTipoDecisions(readFileSync(join(REPO, file), 'utf8'));
			if (lines.length > 0) found[file] = lines;
		}
		expect(
			Object.fromEntries(Object.entries(found).map(([file, lines]) => [file, lines.length])),
			'A per-log-section rule belongs in LOG_SECTION_POLICY (concepts/section.ts), not in a\n' +
				'conditional here — that is how SUPPRESS_SECTION_INFO came to list dd542 and silently\n' +
				'omit dd15 for months. If a site legitimately names one for another reason, add it to\n' +
				'DECLARED in this file WITH its reason; a row no site answers is deleted.\n' +
				JSON.stringify(found),
		).toEqual(
			Object.fromEntries(Object.entries(DECLARED).map(([file, { sites }]) => [file, sites])),
		);
		for (const [file, { reason }] of Object.entries(DECLARED)) {
			expect(reason.length, `${file} needs a real reason`).toBeGreaterThan(40);
		}
	});

	test('the reader sees each spelling, and not a name used as data (controls)', () => {
		for (const decision of [
			"if (tipo === 'dd15') run();",
			'const info = tipo !== ACTIVITY_SECTION_TIPO ? 1 : 0;',
			"import { TIME_MACHINE_SECTION_TIPO as TM } from './x.ts';\nif (\n\ttipo ===\n\tTM\n) run();",
			"const TM_TIPO = 'dd15';\nconst own = (tipo) => tipo === TM_TIPO;",
			"switch (tipo) {\n\tcase 'dd542':\n\t\trun();\n}",
			"if (['dd15', 'dd1521'].includes(tipo)) run();",
			"const gate = scope ?? 'dd15';",
		]) {
			expect(logTipoDecisions(decision), decision).toHaveLength(1);
		}
		for (const data of [
			"// if (tipo === 'dd15') run();",
			"const row = { section_tipo: 'dd542' };",
			'await read(TIME_MACHINE_SECTION_TIPO);',
			"if (tipo === 'dd150') run();",
			'if (tipo === USER_ACTIVITY_SECTION_TIPO) run();',
		]) {
			expect(logTipoDecisions(data), data).toEqual([]);
		}
	});
});

describe('the registry actually BINDS', () => {
	test('it holds exactly the two log sections', () => {
		expect([...LOG_SECTION_POLICY.keys()].sort()).toEqual(
			[TIME_MACHINE_SECTION_TIPO, ACTIVITY_SECTION_TIPO].sort(),
		);
	});

	test('sortability is answered FROM the registry, per section', () => {
		// dd15: only the three index-served columns (WC-053).
		expect(logSectionColumnIsSortable(TIME_MACHINE_SECTION_TIPO, 'dd1573')).toBe(true);
		expect(logSectionColumnIsSortable(TIME_MACHINE_SECTION_TIPO, 'dd559')).toBe(true);
		expect(logSectionColumnIsSortable(TIME_MACHINE_SECTION_TIPO, 'dd577')).toBe(false);
		// dd542: only When (WC-044) — a DIFFERENT cause, same shape.
		expect(logSectionColumnIsSortable(ACTIVITY_SECTION_TIPO, ACTIVITY_WHEN_TIPO)).toBe(true);
		expect(logSectionColumnIsSortable(ACTIVITY_SECTION_TIPO, 'dd546')).toBe(false);
		// An ordinary section is unrestricted — the registry must not leak outward.
		expect(logSectionColumnIsSortable('test6813', 'test6837')).toBe(true);
	});

	test('section-info suppression is answered FROM the registry', () => {
		expect(logSectionSuppressesSectionInfo(TIME_MACHINE_SECTION_TIPO)).toBe(true);
		expect(logSectionSuppressesSectionInfo(ACTIVITY_SECTION_TIPO)).toBe(true);
		expect(logSectionSuppressesSectionInfo('test6813')).toBe(false);
	});

	test('the named dd15 export is DERIVED from the registry, not a second copy', () => {
		// tm_sort_policy.test.ts and the WC ledger both name this set; it must stay
		// the same object the registry holds, or the two can drift apart again.
		expect(TIME_MACHINE_SORTABLE_TIPOS).toBe(
			LOG_SECTION_POLICY.get(TIME_MACHINE_SECTION_TIPO)?.sortableColumns as ReadonlySet<string>,
		);
	});
});

describe('a test addresses an activity row by the columns it has (RCZ-269)', () => {
	/** One statement that names the activity table and reads a `data` key of it. */
	const DEAD_PREDICATE =
		/\bmatrix_activity\b[^;]{0,200}?\bdata\b"?\s*\)?(?:\s*::\s*\w+)?\s*(?:->|@>|\?)/;
	/** The source with each `${NAME}` of a local `NAME = 'matrix_activity'` spelled out. */
	const spelled = (source: string): string =>
		[...source.matchAll(/\b(\w+)(?:\s*:\s*string)?\s*=\s*['"`]matrix_activity['"`]/g)].reduce(
			(text, match) => text.replaceAll(`\${${match[1]}}`, 'matrix_activity'),
			source,
		);

	test('no SQL in test/ filters matrix_activity by `data`', () => {
		// less this file: its controls below are the dead predicate
		const files = testTreeSourceFiles().filter((file) => !import.meta.path.endsWith(file));
		expect(files.length).toBeGreaterThan(1_500);
		const sources = files.map((file) => ({
			file,
			source: spelled(stripComments(readFileSync(join(REPO, file), 'utf8'))),
		}));
		// anti-vacuity: the table IS named in the corpus as stripped
		expect(
			sources.filter(({ source }) => /\bmatrix_activity\b/.test(source)).length,
		).toBeGreaterThan(40);
		expect(
			sources.filter(({ source }) => DEAD_PREDICATE.test(source)).map(({ file }) => file),
			'no activity row carries a `data` key: sweep with test/helpers/activity_rows.ts',
		).toEqual([]);
	});

	/** A containment probe for the actor by a STRING id. Containment is type-strict and the log stores an int. */
	const STRING_ACTOR_PROBE =
		/\bdd543\b['"]?\s*:\s*\[\s*\{(?![^}]*from_component_tipo)[^}]*?\bsection_id\b['"]?\s*:\s*(?:String\(|['"`])/;
	/** A whole actor locator with a string id: the rows such a file inserts itself. */
	const STRING_ACTOR_ROW =
		/\bdd543\b['"]?\s*:\s*\[\s*\{(?=[^}]*from_component_tipo)[^}]*?\bsection_id\b['"]?\s*:\s*(?:String\(|['"`])/;
	/** Does the source probe the log for an actor nothing it holds could match? */
	const probesDeadActor = (source: string): boolean =>
		/\bmatrix_activity\b/.test(source) &&
		STRING_ACTOR_PROBE.test(source) &&
		!STRING_ACTOR_ROW.test(source);

	test('no test looks for an actor by a string id it did not write itself (RDA-1701)', () => {
		const sources = testTreeSourceFiles()
			.filter((file) => !import.meta.path.endsWith(file))
			.map((file) => ({
				file,
				source: stripComments(readFileSync(join(REPO, file), 'utf8')),
			}));
		// anti-vacuity: some gates do insert string rows and probe for them
		expect(sources.filter(({ source }) => STRING_ACTOR_PROBE.test(source)).length).toBeGreaterThan(
			2,
		);
		expect(
			sources.filter(({ source }) => probesDeadActor(source)).map(({ file }) => file),
			'the log stores the actor as an int and `@>` is type-strict: a string id matches nothing.\n' +
				'Sweep with sweepAccountActivityRows / sweepRecordActivityRows (test/helpers/activity_rows.ts)',
		).toEqual([]);

		const sweep = (id: string) =>
			`sql.unsafe('DELETE FROM matrix_activity WHERE relation @> $1::text::jsonb', [JSON.stringify({ dd543: [{ section_id: ${id} }] })]);`;
		const row =
			"const row = { dd543: [{ section_tipo: 'dd128', section_id: String(UID), from_component_tipo: 'dd543' }] };";
		expect(probesDeadActor(sweep('String(UID)'))).toBe(true);
		expect(probesDeadActor(sweep("'958001'"))).toBe(true);
		expect(probesDeadActor(sweep('UID'))).toBe(false);
		expect(probesDeadActor(`${row}\n${sweep('String(UID)')}`)).toBe(false);
	});

	test('the pattern sees each spelling, and not the real columns (controls)', () => {
		const table = 'matrix_activity';
		for (const dead of [
			`DELETE FROM ${table} WHERE data->>'section_tipo' = $1`,
			`DELETE FROM ${table}\n\t\tWHERE data ->> 'section_tipo' = $1`,
			`SELECT count(*) FROM ${table} WHERE section_tipo = 'dd542' AND data @> $1`,
			`DELETE FROM ${table} WHERE "data"->>'x' = $1`,
			`DELETE FROM ${table} WHERE (data)->>'x' = $1`,
			`DELETE FROM ${table} WHERE data::jsonb->>'x' = $1`,
			"const T = 'matrix_activity', q = `DELETE FROM ${T} WHERE data->>'x' = $1`",
		]) {
			expect(DEAD_PREDICATE.test(spelled(dead)), dead).toBe(true);
		}
		for (const live of [
			`DELETE FROM ${table} WHERE misc->'dd551'->0->'value'->>'section_tipo' = $1`,
			`SELECT misc->'dd551'->0->'value' AS data FROM ${table} WHERE id = 1`,
			`DELETE FROM matrix_activity_diffusion WHERE data->>'x' = $1`,
		]) {
			expect(DEAD_PREDICATE.test(live), live).toBe(false);
		}
	});
});

describe('a test removes a bulk run whole: record, history and activity rows', () => {
	const HELPER = 'test/helpers/activity_rows.ts';
	/** Deletes ONE run's record by hand, on purpose: the half-done teardown the door must repair. */
	const DOOR_GATE = 'test/unit/bulk_process_id_tripwire.test.ts';
	/** A statement that deletes by hand from the bulk-run section. */
	const BY_HAND =
		/(?:\bDELETE\s+FROM\b|\b(?:deleteMatrixRecord|deleteSectionRecord|cleanScratchRecord)\s*\()[^;]{0,300}?BULK_RUN_TIPO/;
	/** The source with 'dd800' and each local constant that holds it under one name. */
	const named = (source: string): string =>
		[...source.matchAll(/\bconst (\w+)(?:\s*:\s*string)?\s*=\s*['"`]dd800['"`]/g)]
			.reduce(
				(text, match) => text.replaceAll(new RegExp(`\\b${match[1]}\\b`, 'g'), 'BULK_RUN_TIPO'),
				source,
			)
			.replace(/['"`]dd800['"`]|\bBULK_PROCESS_TIPOS\s*\.\s*section\b/g, 'BULK_RUN_TIPO');

	test('no test deletes a dd800 record by hand', () => {
		const files = testTreeSourceFiles().filter(
			(file) => file !== HELPER && !import.meta.path.endsWith(file),
		);
		expect(files.length).toBeGreaterThan(1_500);
		const sources = files.map((file) => ({
			file,
			source: named(stripComments(readFileSync(join(REPO, file), 'utf8'))),
		}));
		// anti-vacuity: the corpus as read names the section and uses the door
		expect(sources.filter(({ source }) => /BULK_RUN_TIPO/.test(source)).length).toBeGreaterThan(40);
		expect(sources.filter(({ source }) => /\bsweepBulkRuns\(/.test(source)).length).toBeGreaterThan(
			60,
		);
		expect(
			sources.flatMap(({ file, source }) =>
				[...source.matchAll(new RegExp(BY_HAND, 'g'))].map(() => file),
			),
			`remove a bulk run with sweepBulkRuns (${HELPER}): a delete by hand leaves its activity row`,
		).toEqual([DOOR_GATE]);
	});

	test('the pattern sees each spelling, and not a read or another section (controls)', () => {
		for (const hand of [
			"await sql`DELETE FROM matrix_notes WHERE section_tipo = 'dd800' AND section_id = ${id}`;",
			'await sql.unsafe(`DELETE FROM "${table}" WHERE section_tipo = $1`, [\'dd800\', id]);',
			"const BULK = 'dd800';\nawait sql.unsafe('DELETE FROM matrix_notes WHERE section_tipo = $1', [BULK]);",
			"await deleteMatrixRecord('matrix_notes', 'dd800', id);",
			"await deleteSectionRecord('dd800', id, USER_ID);",
			'await deleteSectionRecord(BULK_PROCESS_TIPOS.section, id, -1).catch(() => undefined);',
			"await cleanScratchRecord('dd800', id, bulkTable);",
		])
			expect(BY_HAND.test(named(hand)), hand).toBe(true);
		for (const other of [
			"await sql`SELECT 1 FROM matrix_notes WHERE section_tipo = 'dd800'`;",
			"await sql`DELETE FROM matrix_notes WHERE section_tipo = 'test3'`; const runs = 'dd800';",
		])
			expect(BY_HAND.test(named(other)), other).toBe(false);
	});
});
