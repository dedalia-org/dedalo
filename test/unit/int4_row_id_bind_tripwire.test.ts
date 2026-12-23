/**
 * EVERY ID BOUND AS `::int` / `::int[]` WENT THROUGH THE INT4 ROW-ID LAW.
 *
 * A matrix `section_id` is int4. An id past it — or not an integer — names no row, and
 * casting it aborts the WHOLE statement (22003 / 22P02): one bad stored locator used to turn
 * a tree level, a widget or a save into an untyped 500. The law is one function
 * (concepts/section_id.ts int4RowIds; int4_row_ids_native drives it at its sites). What it
 * lacked was the NEXT site: a new `= ANY($n::int[])` over raw ids passed every gate.
 *
 * The census (test/helpers/int4_bind_census.ts) derives every int4 cast of a bound or
 * interpolated value from the parsed source of the write-path corpus, and follows the value
 * back to a call of the law. A cast that is not proven so is enumerated below, per file, with
 * its exact count and what bounds it. Two-sided: an entry whose casts are gone, or whose
 * casts are now proven, is red.
 *
 * Mutants (each red): int4RowIds dropped at a site; a new raw `ANY($2::int[])`; the census
 * blind to string_to_array; an entry's count off by one; a value only partly the law's; a
 * guard that asked about another value.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { int4BindsOf } from '../helpers/int4_bind_census.ts';
import {
	REPO_ROOT,
	WRITE_PATH_CORPUS_FLOOR,
	writePathSourceFiles,
} from '../helpers/write_path_corpus.ts';

/** Casts the census does not follow to the law: how many, and what bounds the value. */
const BOUNDED_ANOTHER_WAY: Readonly<Record<string, { binds: number; reason: string }>> = {
	// --- row ids -----------------------------------------------------------
	'src/core/area_maintenance/widgets/dataframe_control.ts': {
		binds: 1,
		reason:
			'the batch scope returns the SQL and its params as two properties; the params apply int4RowIds on the next line (int4_row_ids_native leg 3).',
	},
	'src/core/components/component_info/widgets/numisdata/get_coins_by_period.ts': {
		binds: 1,
		reason: 'readSectionTermLabels: its one caller (loadTermLabels) filters through int4RowIds.',
	},
	'src/core/concepts/section_id.ts': {
		binds: 1,
		reason:
			'sectionIdAddressSqlValue: the hole is a SQL expression, cast inside the CASE arm its own int4 predicate admitted.',
	},
	'src/core/db/matrix.ts': {
		binds: 4,
		reason:
			'readOtherSectionIdsHoldingValue: exceptSectionId is the id of the record being saved and afterSectionId the last id of the previous page — both read from the int4 column.',
	},
	'src/core/db/record_generation.ts': {
		binds: 1,
		reason:
			'openEpochIfReborn: called right after the explicit-id insert of the same id, which refuses one above EXPLICIT_ID_CEILING.',
	},
	'src/core/search/builders/builder_referenced_by.ts': {
		binds: 1,
		reason:
			'the hole is a jsonb path, not a value: a stored locator id, cast inside a nested CASE that admits only digits up to 2147483647.',
	},
	'src/core/search/builders/builder_section_id.ts': {
		binds: 3,
		reason:
			'digit TEXT, compared as text against INT4_MAX (digitsFitInt4): int4Comparison answers a bound past it exactly, buildSequence drops it (RCD-38).',
	},
	'src/core/search/related_locator_clauses.ts': {
		binds: 2,
		reason:
			'carriedClause takes only the locators isAddressed let through (fitsInt4Id); locatorIndexClause asks fitsInt4Id on the line of the cast and answers FALSE past it.',
	},
	'src/core/search/search_related.ts': {
		binds: 2,
		reason: 'the owner pairs are rows of matrix_relation_index: ids read from int4 columns.',
	},
	'src/core/search/sql_assembler.ts': {
		binds: 3,
		reason:
			'the locator order list keeps an id only where fitsInt4Id says so (the loop above it); the expanded record set (composeRecordSetWhere) keeps an id by the same rule; the third cast is the cached full_count, a count.',
	},
	'src/core/test_data/test_corpus/ensure.ts': {
		binds: 5,
		reason: 'the ids of the repo-owned test corpus files (suite database only, marker-guarded).',
	},
	// --- one row lock / counter door, checked in the function that binds ---
	'src/core/db/matrix_write.ts': {
		binds: 8,
		reason:
			'the two row locks take groupRowsForLocking, which leaves out an id past int4; the item-id raise asks assertItemIdFitsCounter; the counter raise asks assertExplicitIdBelowCeiling; the other two are how many item ids one save allocates (a list length), its sum judged as bigint against INT4_MAX in the same statement.',
	},
	'src/core/db/time_machine.ts': {
		binds: 1,
		reason:
			'firstAddressWithTimeMachineHistory: the address list keeps an id only where fitsInt4Id says so (its first line).',
	},
	'src/ai/rag/vector_store.ts': {
		binds: 2,
		reason:
			'listDependentRecords: the page cursor is a row of rag_embeddings (an int4 column) and the target the address of a record just written.',
	},
	// --- not a row id ------------------------------------------------------
	'scripts/repair_tm_timestamps.ts': {
		binds: 4,
		reason: 'a number of minutes (make_interval), the operator script’s own option.',
	},
	'src/core/diffusion_bridge/diffusion_delete.ts': {
		binds: 1,
		reason: 'DIFFUSION_ACTION.unpublished, a constant of the action map.',
	},
	'src/core/relations/descendant_walk.ts': {
		binds: 1,
		reason: 'the LIMIT of the walk: the node budget, a constant of the caller.',
	},
	'src/diffusion/jobs/queue.ts': {
		binds: 17,
		reason:
			'the attempt epoch, the running cap, a pid and a retention window; owner_user_id is the authenticated principal’s user id, never request text.',
	},
	'src/diffusion/jobs/run_ledger.ts': {
		binds: 5,
		reason: 'the attempt epoch and the (batch, position) cursor of the run ledger.',
	},
	'src/diffusion/jobs/target_fence.ts': {
		binds: 1,
		reason: 'the attempt epoch of the job the runner holds.',
	},
};

const files = writePathSourceFiles();
const BINDS = new Map(
	files
		.map((file) => [file, int4BindsOf(readFileSync(join(REPO_ROOT, file), 'utf8'))] as const)
		.filter(([, binds]) => binds.length > 0),
);

describe('every id bound as int4 went through the int4 row-id law', () => {
	test('the census reads the corpus and finds both kinds of site', () => {
		expect(files.length).toBeGreaterThan(WRITE_PATH_CORPUS_FLOOR);
		const all = [...BINDS.values()].flat();
		expect(all.length).toBeGreaterThan(50);
		expect(all.filter((bind) => bind.checked).length).toBeGreaterThan(8);
	});

	test('an int4 cast is proven checked, or enumerated with its exact count', () => {
		const problems: string[] = [];
		for (const [file, binds] of BINDS) {
			const raw = binds.filter((bind) => !bind.checked);
			const entry = BOUNDED_ANOTHER_WAY[file];
			if (raw.length === (entry?.binds ?? 0)) continue;
			problems.push(
				`${file}: ${raw.length} unproven int4 bind(s), ${entry?.binds ?? 0} enumerated — ${raw.map((bind) => `${bind.line}: ${bind.cast}`).join(', ')}`,
			);
		}
		expect(
			problems,
			'pass the ids through int4RowIds (src/core/concepts/section_id.ts) before binding them, or say here what bounds them:',
		).toEqual([]);
	});

	test('every entry is still true of its file, and says what bounds the value', () => {
		for (const [file, entry] of Object.entries(BOUNDED_ANOTHER_WAY)) {
			expect(BINDS.has(file), `${file}: binds no int4 — delete the entry`).toBe(true);
			expect(entry.binds, file).toBeGreaterThan(0);
			expect(entry.reason.length, `${file}: a real reason`).toBeGreaterThan(40);
		}
	});

	test('positive controls: each spelling is a site, and only the law makes it checked', () => {
		const verdicts = (body: string) =>
			int4BindsOf(`async function read(ids, id) {\n${body}\n}`).map((bind) => bind.checked);
		const any = 'await sql.unsafe(`SELECT 1 FROM t WHERE section_id = ANY($2::int[])`';
		expect(verdicts(`${any}, [tipo, \`{\${ids.join(',')}}\`]);`)).toEqual([false]);
		expect(verdicts(`${any}, [tipo, \`{\${int4RowIds(ids).join(',')}}\`]);`)).toEqual([true]);
		// through a const, and a const of a const
		expect(
			verdicts(
				`const kept = int4RowIds(ids);\nconst list = kept.join(',');\n${any}, [tipo, list]);`,
			),
		).toEqual([true]);
		// the law called on ANOTHER value of the same statement proves nothing
		expect(verdicts(`const kept = int4RowIds(ids);\n${any}, [kept, \`{\${ids}}\`]);`)).toEqual([
			false,
		]);
		// … nor a call whose result nobody binds
		expect(verdicts(`int4RowIds(ids);\n${any}, [tipo, \`{\${ids}}\`]);`)).toEqual([false]);
		for (const sql of [
			"`WHERE section_id = ANY(string_to_array($1, ',')::int[])`",
			'`WHERE section_id = $1::integer`',
			'`WHERE section_id = $1 :: int4`',
			'`WHERE section_id = ANY(ARRAY[${ids}]::int[])`',
			'`WHERE section_id = ${id}::int`',
			"'WHERE section_id = $1::INT'",
			'`WHERE section_id = ANY(($1)::int[])`',
			'`WHERE section_id = $1::text::int`',
			'`WHERE section_id = CAST($1 AS int)`',
			'`WHERE section_id = ANY(CAST( ($1)::text AS int4[] ))`',
			"'WHERE section_id = ANY($' + n + '::int[])'",
			"'WHERE section_id = ' + id + '::int'",
		]) {
			expect(verdicts(`await sql.unsafe(${sql}, [ids]);`), sql).toEqual([false]);
		}
		expect(verdicts('return fitsInt4Id(id) ? `section_id = ${id}::int` : "FALSE";')).toEqual([
			true,
		]);
		expect(verdicts('return fitsInt4Id(id) ? "FALSE" : `section_id = ${id}::int`;')).toEqual([
			false,
		]);
		// … and only about the value it was asked about, through a call that binds it
		expect(verdicts('return fitsInt4Id(other) ? `section_id = ${id}::int` : "FALSE";')).toEqual([
			false,
		]);
		expect(
			verdicts('return fitsInt4Id(Number(id)) ? `section_id = ${push(id)}::int` : "FALSE";'),
		).toEqual([true]);
		for (const other of ['id * 4', 'id + 1', 'push(id * 4)', 'double(id)', 'row.id'])
			expect(
				verdicts(`return fitsInt4Id(id) ? \`section_id = \${${other}}::int\` : "FALSE";`),
				other,
			).toEqual([false]);
	});

	test('positive controls: a value is checked only when ALL of it is the law’s result', () => {
		const bound = (value: string, before = 'const kept = int4RowIds(ids);') =>
			int4BindsOf(
				`async function read(ids, id, row) {\n${before}\nawait sql.unsafe('WHERE section_id = ANY($1::int[])', [${value}]);\n}`,
			).map((bind) => bind.checked);
		for (const lawful of ['kept', '[...kept]', "`{${kept.slice(0, 9).join(',')}}`"])
			expect(bound(lawful), lawful).toEqual([true]);
		for (const raw of [
			'row.kept',
			'row[kept]',
			'[...kept, id]',
			'`{${kept},${id}}`',
			'kept.concat(ids)',
			'kept.map((one) => row[one])',
			'kept ?? ids',
			'[]',
		])
			expect(bound(raw), raw).toEqual([false]);
		expect(bound('kept', 'let kept = int4RowIds(ids);\nkept = ids;')).toEqual([false]);
		for (const change of ['kept.push(id)', 'kept[0] = id', 'kept.splice(0, 0, id)'])
			expect(bound('kept', `const kept = int4RowIds(ids);\n${change};`), change).toEqual([false]);
		// every operand of one cast, not its first
		const several = (sql: string, params: string) =>
			int4BindsOf(
				`async function read(ids, id) {\nconst kept = int4RowIds(ids);\nawait sql.unsafe(${sql}, [${params}]);\n}`,
			).map((bind) => bind.checked);
		expect(several('`x = ANY(ARRAY[${kept}, ${id}]::int[])`', '')).toEqual([false]);
		expect(several('`x = ANY(array_cat($1, $2)::int[])`', 'kept, id')).toEqual([false]);
		expect(several('`x = ANY(array_cat($1, $2)::int[])`', 'kept, kept')).toEqual([true]);
	});

	test('positive controls: a nearer name hides the law’s, and each name is read where it was declared', () => {
		const site = "await sql.unsafe('WHERE section_id = ANY($1::int[])', [kept]);";
		const outer = 'const kept = int4RowIds(ids);';
		const within = (body: string) =>
			int4BindsOf(`async function read(ids, raw, row) {\n${body}\n}`).map((bind) => bind.checked);
		for (const hidden of [
			`${outer} if (row) { const { kept } = row; ${site} }`,
			`${outer} if (row) { let kept = raw; ${site} }`,
			`${outer} for (const kept of raw) { ${site} }`,
			`${outer} raw.map(async (kept) => { ${site} });`,
			`${outer} try { row(); } catch (kept) { ${site} }`,
			// shadows a name of its own derivation: must end, and is raw
			`const kept = raw.ids; const sorted = kept.toSorted(); { const kept = sorted.slice(0, 5); ${site} }`,
		])
			expect(within(hidden), hidden).toEqual([false]);
		expect(
			within(
				`${outer} const sorted = kept.toSorted(); { const kept = sorted.slice(0, 5); ${site} }`,
			),
		).toEqual([true]);
	});

	test('negative controls: a stored value, a count, a bigint and a lock class are not sites', () => {
		for (const sql of [
			"`SELECT (data->>'n')::int, count(*)::int FROM t`",
			'`SELECT section_id::integer FROM "${table}"`',
			"`SELECT string_to_array(\"${column}\"::jsonb->>'v', '.')::int[]`",
			'`WHERE id = ANY($1::bigint[]) AND n = $2::int8`',
			'`SELECT pg_try_advisory_xact_lock($1::int, hashtext($2))`',
		]) {
			expect(int4BindsOf(`sql.unsafe(${sql}, [a, b]);`), sql).toEqual([]);
		}
	});
});
