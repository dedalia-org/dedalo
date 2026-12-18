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
 *   1. NO NEW COPIES — a log-section tipo may not appear in a CONDITIONAL in the
 *      resolver layer, which is how a per-section rule gets re-derived by hand.
 *      Sites that legitimately name one for another reason are declared below
 *      WITH their reason, and each declaration is checked for staleness.
 *   2. THE POLICY STILL BINDS — the registry is not merely present but consumed:
 *      the sortability and section-info answers must come FROM it, asserted
 *      through the public helpers rather than by reading the map back.
 *   3. A TEST ADDRESSES AN ACTIVITY ROW BY THE COLUMNS IT HAS (RCZ-269) — the
 *      facts of an event live in `misc.dd551`, its WHERE in `string.dd546`;
 *      nothing writes `data`. 30 gates swept their rows by `data->>…`: a
 *      predicate that matches nothing, errors on nothing and left ~900 rows on
 *      the suite database per run. The doors are test/helpers/activity_rows.ts.
 *   4. A TEST REMOVES A BULK RUN WHOLE — every batch door mints a dd800 record,
 *      and minting logs an activity row. 60 gates deleted the record and its
 *      history by hand and left the row (9 to 27 per file and run): one door,
 *      `sweepBulkRuns`, removes the three. HONEST LIMIT: the rule sees a delete
 *      that names dd800 (or a constant holding it) in its own statement; a gate
 *      that never removes its run is not seen here.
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
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { createBulkProcessRecord } from '../../src/core/tools/import_execute.ts';
import {
	bulkRunMark,
	bulkRunsSince,
	countRecordActivityRows,
	sweepBulkRuns,
} from '../helpers/activity_rows.ts';
import { engineSourceFilesRelative } from '../helpers/engine_source_corpus.ts';
import { stripComments } from '../helpers/strip_comments.ts';
import { testTreeSourceFiles } from '../helpers/test_tree_corpus.ts';

const REPO = join(import.meta.dir, '..', '..');
/** Where a hand-rolled per-section rule would most plausibly reappear. */
const SCANNED = ['src/core/resolve', 'src/core/section'];
const LOG_TIPOS = [TIME_MACHINE_SECTION_TIPO, ACTIVITY_SECTION_TIPO];

/**
 * Sites that legitimately test a log-section tipo for a reason that is NOT the
 * policy — each with its reason, each staleness-checked below.
 */
const DECLARED: readonly { file: string; reason: string }[] = [
	{
		file: 'src/core/resolve/read_tm.ts',
		reason:
			'the dd15 READ SOURCE itself — it owns row acquisition for matrix_time_machine and must name the section it serves',
	},
	{
		file: 'src/core/section/list_definitions/time_machine_list.ts',
		reason:
			'the dd15 ACL gate + column authority: it resolves the §7.4 grant and derives each surface’s columns',
	},
	{
		file: 'src/core/section/read_facade.ts',
		reason:
			'the Time Machine ACL gate: an UNSCOPED browse is gated against dd15 itself, which is what makes it global-admin only',
	},
];

describe('log-section policy has ONE home', () => {
	test('no resolver re-derives a per-log-section rule by hand', () => {
		const offenders: string[] = [];
		const declaredFiles = new Set(DECLARED.map((entry) => entry.file));
		const scanned = engineSourceFilesRelative().filter((file) =>
			SCANNED.some((root) => file.startsWith(`${root}/`)),
		);
		expect(scanned.length).toBeGreaterThan(60);
		for (const file of scanned) {
			if (declaredFiles.has(file)) continue;
			const body = stripComments(readFileSync(join(REPO, file), 'utf8'));
			for (const [index, line] of body.split('\n').entries()) {
				// A tipo inside a CONDITIONAL is the shape that re-derives policy;
				// naming one as data (a map key, an import) is not.
				if (!LOG_TIPOS.some((tipo) => line.includes(`'${tipo}'`))) continue;
				if (!/\b(if|\?|&&|\|\||===|!==)\b|[?&|=!]==/.test(line)) continue;
				offenders.push(`${file}:${index + 1}: ${line.trim()}`);
			}
		}
		expect(
			offenders,
			'A per-log-section rule belongs in LOG_SECTION_POLICY (concepts/section.ts), not in a\n' +
				'conditional here — that is how SUPPRESS_SECTION_INFO came to list dd542 and silently\n' +
				'omit dd15 for months. If a site legitimately names one for another reason, add it to\n' +
				'DECLARED in this file WITH its reason.',
		).toEqual([]);
	});

	test('every declared exemption is real and reasoned (no stale free passes)', () => {
		const stale: string[] = [];
		for (const entry of DECLARED) {
			expect(entry.reason.length, `${entry.file} needs a real reason`).toBeGreaterThan(40);
			let body: string;
			try {
				body = readFileSync(join(REPO, entry.file), 'utf8');
			} catch {
				stale.push(`${entry.file}: file does not exist`);
				continue;
			}
			if (!LOG_TIPOS.some((tipo) => body.includes(`'${tipo}'`))) {
				stale.push(`${entry.file}: no longer names a log-section tipo`);
			}
		}
		expect(stale, 'A stale exemption silently widens this gate — delete it or repoint it.').toEqual(
			[],
		);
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
			.replace(/['"`]dd800['"`]/g, 'BULK_RUN_TIPO');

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
			sources.filter(({ source }) => BY_HAND.test(source)).map(({ file }) => file),
			`remove a bulk run with sweepBulkRuns (${HELPER}): a delete by hand leaves its activity row`,
		).toEqual([]);
	});

	test('the pattern sees each spelling, and not a read or another section (controls)', () => {
		for (const hand of [
			"await sql`DELETE FROM matrix_notes WHERE section_tipo = 'dd800' AND section_id = ${id}`;",
			'await sql.unsafe(`DELETE FROM "${table}" WHERE section_tipo = $1`, [\'dd800\', id]);',
			"const BULK = 'dd800';\nawait sql.unsafe('DELETE FROM matrix_notes WHERE section_tipo = $1', [BULK]);",
			"await deleteMatrixRecord('matrix_notes', 'dd800', id);",
			"await deleteSectionRecord('dd800', id, USER_ID);",
			"await cleanScratchRecord('dd800', id, bulkTable);",
		])
			expect(BY_HAND.test(named(hand)), hand).toBe(true);
		for (const other of [
			"await sql`SELECT 1 FROM matrix_notes WHERE section_tipo = 'dd800'`;",
			"await sql`DELETE FROM matrix_notes WHERE section_tipo = 'test3'`; const runs = 'dd800';",
		])
			expect(BY_HAND.test(named(other)), other).toBe(false);
	});

	test('the door removes the three, whether or not the record is still there', async () => {
		const mark = await bulkRunMark();
		const whole = await createBulkProcessRecord('test3', -1, {});
		const bare = await createBulkProcessRecord('test3', -1, {});
		const runs = [whole, bare];
		const history = async (): Promise<number> => {
			const rows = (await sql.unsafe(
				`SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = 'dd800' AND section_id > $1`,
				[mark],
			)) as { n: number }[];
			return rows[0]?.n ?? 0;
		};
		expect(await history()).toBeGreaterThan(0);
		expect(await countRecordActivityRows('dd800', runs)).toBeGreaterThanOrEqual(2);
		// one record alone deleted, as 60 teardowns did: its run still shows
		expect(await deleteMatrixRecord('matrix_notes', 'dd800', bare)).toBe(1);
		expect(await bulkRunsSince(mark)).toEqual(runs);
		expect(await sweepBulkRuns(runs)).toBeGreaterThanOrEqual(2);
		expect(await countRecordActivityRows('dd800', runs)).toBe(0);
		expect(await history()).toBe(0);
		expect(await deleteMatrixRecord('matrix_notes', 'dd800', whole)).toBe(0);
		expect(await bulkRunsSince(mark)).toEqual([]);
	});
});
