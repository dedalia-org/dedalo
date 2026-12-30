/**
 * TM HISTORY VISIBILITY TRIPWIRE (WC-2026-09-27-bulk-revert-undo-log §2.4) —
 * the census sibling of tm_epoch_tripwire, for the OTHER narrowing every
 * history reader owes since migration 0010: `tm_role IS NULL`.
 *
 * THE INVARIANT. A bulk run's undo log lives in `matrix_time_machine` beside
 * ordinary history: hidden BEFORE images (tm_role 1), birth markers (3), cascade
 * snapshots (4). Only the bulk revert may read them. Every other statement that
 * reads the table must be narrowed with `withTmHistory(…)` (epoch AND visible)
 * or `tmVisiblePredicate(…)`, or be EXEMPT here with the reason it must see
 * every row. tm_history_visibility_native MEASURES the outcome on the real
 * doors (list, count, filters, deep page, preview, apply_value, a probe); this
 * census is what makes a NEW reader — which nothing about writing one makes its
 * author think of — red the day it lands.
 *
 * WHY A CENSUS AND NOT A SPELLING PIN. The per-file pins count STATEMENTS, as a
 * pair (reads, narrowings) — a new statement moves `reads` without moving the
 * narrowing count. And the helpers themselves are measured by their OUTPUT
 * (the SQL fragment they return), not by their name: a `withTmHistory` that
 * stopped emitting `tm_role IS NULL` is red here, whatever it is called.
 *
 * SHRINK-ONLY: the exemption set may only shrink (its size is frozen below);
 * each exemption covers a COUNTED set of reads, so a second read added to an
 * exempt file does not inherit the first one's reason. Corpus: the write-path
 * corpus (test/helpers/write_path_corpus.ts — src/, tools/, scripts/), the
 * shared lister census_derivation_tripwire registers; scripts included
 * because an operator script (detect_csv_import_damage) reports history to a
 * human.
 *
 * THE INTERPOLATED READER (RCZ-280). The literal spelling is not the only one:
 * the codebase's ordinary form is `sql.unsafe(\`SELECT … FROM "${table}" …\`)`,
 * and a reader written that way with `table = 'matrix_time_machine'` was invisible
 * to every count above. A file is TM-REACHABLE when it holds the table's name as a
 * VALUE (a quoted literal: a constant, a table-list entry, an argument) AND reads
 * through an interpolated table identifier; every such file is classified with its
 * EXACT interpolated-read count and why those reads are not history served bare
 * (INTERPOLATED_READERS). A new reachable file, or a new interpolated read in a
 * classified one, is red until classified; no module may EXPORT the name as a scalar
 * constant (an importer would reach the table with no literal), and every AGGREGATE
 * export holding it (a list/catalog, followed through same-file consts) is classified
 * with what its importers do with it (AGGREGATE_EXPORTS). HONEST LIMIT: a file that receives the
 * name from ANOTHER module (no literal of its own — the search engine's main-table
 * plumbing) is outside this census; those doors are measured by OUTCOME in
 * tm_history_visibility_native.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	tmEpochPredicate,
	tmVisiblePredicate,
	withTmEpoch,
	withTmHistory,
} from '../../src/core/db/record_generation.ts';
import { stripComments } from '../helpers/strip_comments.ts';
import {
	interpolatedStatements,
	spelledReads,
	tableStatements,
} from '../helpers/table_statements.ts';
import {
	REPO_ROOT,
	WRITE_PATH_CORPUS_FLOOR,
	writePathSourceFiles,
} from '../helpers/write_path_corpus.ts';

/**
 * A statement that READS the table: `FROM`/`JOIN matrix_time_machine`, except
 * the `FROM` of a `DELETE FROM` (a write — sweeps are not history readers).
 * An `UPDATE … FROM matrix_time_machine` would still count as a read.
 */
const READ_CLAUSE = String.raw`(?<!DELETE\s+)\b(?:FROM|JOIN)`;
const TM_READ = tableStatements(READ_CLAUSE, 'matrix_time_machine');

/** Any statement on the table: its quoted name there is an identifier, never a value. */
const TM_STATEMENT = tableStatements(
	String.raw`\b(?:FROM|JOIN|UPDATE|INTO)`,
	'matrix_time_machine',
);

/** The table's name as a VALUE (a constant, a table-list entry, an argument) — RCZ-280. */
const TM_VALUE = /(['"`])matrix_time_machine\1/g;

/** A read through an INTERPOLATED table identifier (`FROM "${t}"`, `JOIN ${t}`), sweeps excluded. */
const INTERPOLATED_READ = interpolatedStatements(READ_CLAUSE);

/** The two ways a statement declares itself visibility-narrowed. */
const TM_VISIBLE = /\bwithTmHistory\(|\btmVisiblePredicate\(/g;

interface TmReader {
	file: string;
	reads: number;
	/** Visibility narrowings in the file (definitions excluded: `function withTmHistory(` is not a call). */
	visible: number;
	/** Quoted `'matrix_time_machine'` values (RCZ-280). */
	tmValues: number;
	/** Reads through an interpolated table identifier (RCZ-280). */
	interpolatedReads: number;
}

function measure(file: string, source: string): TmReader {
	// Comments stripped by the shared SCANNER (literal content kept): prose that
	// names the table is not a statement, and a `//` inside a literal hides nothing.
	const body = stripComments(source).replace(
		/function\s+(withTmHistory|tmVisiblePredicate)\(/g,
		'',
	);
	return {
		file,
		reads: (body.match(TM_READ) ?? []).length,
		visible: (body.match(TM_VISIBLE) ?? []).length,
		tmValues: (body.replace(TM_STATEMENT, 'FROM it').match(TM_VALUE) ?? []).length,
		interpolatedReads: (body.match(INTERPOLATED_READ) ?? []).length,
	};
}

/** Every corpus file, measured once. */
function measuredCorpus(): TmReader[] {
	return writePathSourceFiles().map((file) =>
		measure(file, readFileSync(join(REPO_ROOT, file), 'utf8')),
	);
}

function tmReaders(): TmReader[] {
	return measuredCorpus().filter((reader) => reader.reads > 0);
}

/** A file that names the table as a value AND reads through an interpolated identifier. */
const isTmReachable = (reader: TmReader): boolean =>
	reader.tmValues > 0 && reader.interpolatedReads > 0;

/**
 * THE TM-REACHABLE FILES (RCZ-280), each with its EXACT interpolated-read count and why
 * those reads are not history served bare. A count that moves is red: a new
 * interpolated read in one of these files must be judged, not inherited.
 */
const INTERPOLATED_READERS: Readonly<Record<string, { interpolated: number; reason: string }>> = {
	'src/core/db/matrix.ts': {
		interpolated: 8,
		reason:
			'the record-table read home: it holds the name only in SECTION_LOG_TABLES (the closed set the table brand admits for dd15, P2-11); every interpolated read takes a MatrixTableName (assertMatrixTable — the record allowlist, which EXCLUDES the time machine), so none can reach it.',
	},
	'src/core/update/transform/locators.ts': {
		interpolated: 7,
		reason:
			'v6→v7 UPDATE_PROCESS address move over a table list that INCLUDES the time machine (re-key of the moved section’s TM tail; the embedded addresses are reference_walk.ts’s): it rewrites every row — a hidden BEFORE carries the same addresses — and serves no history.',
	},
	'src/core/update/transform/reference_walk.ts': {
		interpolated: 1,
		reason:
			'THE reference walk of the three address movers, over the record tables and the time machine: it rewrites every row that names a moved address — a hidden BEFORE carries the same ones, and the undo log would point at the old address without it; serves no history.',
	},
	'src/core/update/transform/collisions.ts': {
		interpolated: 4,
		reason:
			'move_tld’s preflight over the record tables and the time machine: which addresses would hold two values after the rename. A hidden or dead-generation row collides like a visible one (the rename rewrites it too), so it asks every row; it serves an address and a count, never a payload.',
	},
	'src/core/update/transform/media_carry.ts': {
		interpolated: 3,
		reason:
			'the media half of an address move: its three interpolated reads are over the RECORD tables (assertMatrixTable, which excludes the time machine); the name is in the table list of its write-back walk, which is reference_walk.ts’s.',
	},
	'src/core/update/transform/tipos.ts': {
		interpolated: 5,
		reason:
			'move_tld rename (renameColumn; the embedded tipos are reference_walk.ts’s) over every table, the time machine included: every row rewritten so the undo log keeps naming the tipo its history pairs with; serves no history.',
	},
	'src/core/update/transform/lang.ts': {
		interpolated: 5,
		reason:
			'move_lang rewrite over every row of every table incl. the time machine (EXEMPT_READERS lang.ts for the literal reads): the undo log’s lang tags move with their history; serves no history.',
	},
	'src/core/update/transform/portalize.ts': {
		interpolated: 3,
		reason:
			'move_to_portal: its interpolated reads are over the SOURCE record table (max id, the rows to portalize); the time machine is named only as a report label of its UPDATE pass — no read serves history.',
	},
	'src/core/search/builders/types.ts': {
		interpolated: 1,
		reason:
			'the shared `!!` duplicate aggregate over the leaf’s own table; the literal is TIME_MACHINE_TABLES, the set the date builder and the store check route the logs by — a dd15 list filters through tm_filter.ts, which refuses `!!`, so the aggregate never reads the time machine.',
	},
	'src/core/search/builders/builder_relation_children.ts': {
		interpolated: 1,
		reason:
			'relation_children search over the caller table; the literal is the REFUSAL that keeps the builder off the time machine (no relation column there), so its one interpolated read never reaches it.',
	},
	'src/core/test_data/test_corpus/ensure.ts': {
		interpolated: 3,
		reason:
			'suite fixture builder (marker-guarded): min-id probes and residue counts over the corpus tables, the time machine counted by id for teardown — not a history view, never on an installation.',
	},
	'scripts/census_section_id.ts': {
		interpolated: 1,
		reason:
			'read-only operator census of section_id shapes over a surface list that includes the TM data column: it COUNTS every row, hidden ones included — a census of storage shape, not a history view.',
	},
	'scripts/migrate_section_id_locators.ts': {
		interpolated: 3,
		reason:
			'one-off operator migration of locator section_id shapes over every surface incl. the TM data column (--skip-tm to leave it): it rewrites every row so a revert restores the canonical shape; serves no history.',
	},
	'scripts/detect_csv_import_damage.ts': {
		interpolated: 3,
		reason:
			'its interpolated reads scan the allowlisted RECORD tables; the time machine is read only by its literal quotesDeletedQuery, narrowed by tmHistoryNarrowing (NARROWED_READERS) — the literal here is the run label and the information_schema probe.',
	},
};

/**
 * Readers that must see EVERY row, hidden ones included — each with WHY.
 * SHRINK-ONLY (size frozen by EXEMPT_CEILING).
 */
const EXEMPT_READERS: Readonly<Record<string, { reads: number; reason: string }>> = {
	'src/core/db/matrix_write.ts': {
		reads: 2,
		reason:
			'The COUNTER FLOOR and the EPOCH MINT (tm_epoch_tripwire): the floor witnesses every section_id the table has ever named so the allocator cannot re-mint one — a birth marker names a record the run created, which is exactly such an id; the mint places the generation boundary over ALL of an address’s rows. Neither serves history.',
	},
	'src/core/db/record_generation.ts': {
		reads: 2,
		reason:
			'The epoch mint itself (it places the boundary over every row of the address), in the module that DEFINES the visibility predicates. Not a history reader. The second (recordItemCounterHighWater, RDA-160) is an aggregate of item counters over every whole-record row, undo-log rows included: a counter the record reached is a floor whoever wrote it. It serves no row.',
	},
	'src/core/install/hierarchy_import.ts': {
		reads: 1,
		reason: 'The same counter floor, as psql text for a post-COPY seed: must see every id.',
	},
	'src/core/ontology/data_io_import.ts': {
		reads: 1,
		reason: 'The same counter floor, as psql text for a post-COPY seed: must see every id.',
	},
	'src/core/update/transform/locators.ts': {
		reads: 1,
		reason:
			'v6→v7 UPDATE_PROCESS address rebase: it REWRITES every row of the table — a hidden BEFORE carries the same addresses and locators, and skipping it would leave the undo log pointing at the old addresses.',
	},
	'src/core/update/transform/lang.ts': {
		reads: 3,
		reason:
			'v6→v7 UPDATE_PROCESS lang rewrite over every row (the UPDATE + its relabel subselect; the dry run predicts that count over the same rows): the undo log’s lang tags must be rewritten with the history they pair with, or a revert would group a key under a language that no longer exists. The third is the W9 lane guard (laneOccupied): a hidden target-lang row is still a lane the relabel would interleave with.',
	},
	'tools/tool_time_machine/server/bulk_revert.ts': {
		reads: 1,
		reason:
			'THE ONE READER OF THE UNDO LOG: the bulk revert loads every row of the run, every role (BEFOREs, after-rows, birth markers, cascade snapshots) — that is its input. Epoch-narrowed (tm_epoch_tripwire), deliberately NOT visibility-narrowed.',
	},
	'scripts/repair_tm_timestamps.ts': {
		reads: 4,
		reason:
			'One-off operator repair of UTC-skewed timestamps over an explicit id range, dry-run by default: it corrects every row in the range, hidden ones included — a BEFORE and its after-row share one timestamp by construction and must stay equal.',
	},
};

/** The exemption set's size, FROZEN: a new exemption is a deliberate edit here. */
const EXEMPT_CEILING = 8;

/**
 * Narrowed readers, pinned as (reads, visible narrowings). narrowSites < reads
 * is correct in read_tm.ts: the deep-page and barrier shapes name the table
 * twice (an outer `FROM matrix_time_machine tm` joined to the inner scoped
 * subquery) and the narrowing belongs on the inner one that selects the ids;
 * three narrowings cover the three row-serving WHERE clauses (barrier inner,
 * late-lookup inner, plain page). The COUNT (tmHistoryCountSql) names the table
 * twice and carries NO visibility narrowing, deliberately: it counts TOTAL −
 * HIDDEN (`tm_role IS NOT NULL`, tmHiddenPredicate) so both halves stay
 * index-only — a `tm_role IS NULL` count reads the heap (15.0 s vs 3.1 s on
 * 29.45M rows). Its visibility is measured by OUTCOME in
 * tm_history_visibility_native ('the BARE dd15 count ignores rows that are
 * hidden') and its plan by tm_count_index_only_plan_native.
 */
const NARROWED_READERS: Readonly<Record<string, { reads: number; visible: number }>> = {
	// +1 read / +1 visible (T2 O16-02): the deleted-records list's per-record
	// latest-id subquery (deletedListPredicate) — the latest VISIBLE whole row.
	// +1 / +1 (RDA-603): newestWholeRecordRowId, the same row for one address.
	'src/core/resolve/read_tm.ts': { reads: 9, visible: 5 },
	// readTimeMachineRow, readTimeMachineHistory, readOtherLangItemIds, the
	// two-lane as-of reader (newestRowAt: readFrameStateRowAt / readLaneRowAt),
	// the TM preview bound + lifecycle probes (nextVisibleRow) and the per-lane as-of reader
	// of frame targets (readKeyLanesAt) and THE backfill probe of every door
	// (hasVisibleLaneHistory — the write-gate the delete/observer doors used to
	// spell inline, T1-21) are all visibility-narrowed. The 8th read,
	// addressHasTimeMachineHistory, is an existence probe over EVERY row (hidden and
	// dead generations included) — "did a record ever live here", the save door's
	// absent-row refusal sentence (WC-2026-11-10-save-never-creates); it serves no row.
	// The 9th, slotHasTimeMachineRowSince (RCD-24), is the replay's "was this slot
	// written since the save" EXISTS over EVERY row: a hidden or dead-generation row
	// only makes the replay SKIP a refresh_data clear — the conservative side; it
	// serves no row. The 10th, timeMachineHighWater (RCZ-078), is max(id) over EVERY
	// row — the id that probe compares against; it serves no row.
	'src/core/db/time_machine.ts': { reads: 10, visible: 7 },
	'tools/tool_time_machine/server/bulk_revert_legacy.ts': { reads: 3, visible: 3 },
	'scripts/detect_csv_import_damage.ts': { reads: 1, visible: 1 },
};

describe('TM history visibility tripwire', () => {
	const readers = tmReaders();

	test('the census finds the readers it is meant to see (anti-vacuity)', () => {
		expect(writePathSourceFiles().length).toBeGreaterThanOrEqual(WRITE_PATH_CORPUS_FLOOR);
		expect(readers.length).toBeGreaterThanOrEqual(12);
		const files = new Set(readers.map((r) => r.file));
		for (const door of [
			'src/core/resolve/read_tm.ts',
			'src/core/db/time_machine.ts',
			'tools/tool_time_machine/server/bulk_revert.ts',
			'src/core/db/matrix_write.ts',
		]) {
			expect(files.has(door), door).toBe(true);
		}
	});

	test('the classifier is honest: a planted bare reader leaks, a narrowed one and a sweep do not', () => {
		const leak = measure('x.ts', 'await sql`SELECT data FROM matrix_time_machine WHERE id = 1`;');
		expect([leak.reads, leak.visible]).toEqual([1, 0]);
		const narrowed = measure(
			'x.ts',
			'await sql.unsafe(`SELECT 1 FROM matrix_time_machine WHERE ${withTmHistory("id = 1")}`);',
		);
		expect([narrowed.reads, narrowed.visible]).toEqual([1, 1]);
		const sweep = measure(
			'x.ts',
			"await sql.unsafe('DELETE FROM matrix_time_machine WHERE id = 1');",
		);
		expect(sweep.reads).toBe(0);
		const prose = measure('x.ts', '// reads FROM matrix_time_machine in prose\nconst a = 1;');
		expect(prose.reads).toBe(0);
		const joined = measure('x.ts', 'q(`SELECT 1 FROM x JOIN matrix_time_machine tm ON true`);');
		expect(joined.reads).toBe(1);
		// A comment STRIPPER that does not know string literals hides a real
		// reader: a non-URL `//` inside a literal ate the rest of the line, and a
		// '/*' … '*/' pair of literals ate everything between them.
		const slashes = measure(
			'x.ts',
			"sql.unsafe(`SELECT data->>'uri' LIKE 'https://x//y' AS u FROM matrix_time_machine WHERE id = $1`);",
		);
		expect([slashes.reads, slashes.visible]).toEqual([1, 0]);
		const blockPair = measure(
			'x.ts',
			"const p='/*'; await sql`SELECT data FROM matrix_time_machine`; const q='*/';",
		);
		expect([blockPair.reads, blockPair.visible]).toEqual([1, 0]);
	});

	test('RDA-1544: a reader is seen however it spells the name — quoted, with a schema, ONLY', () => {
		for (const source of spelledReads('matrix_time_machine')) {
			const reader = measure('x.ts', source);
			expect([reader.reads, reader.visible], source).toEqual([1, 0]);
			// the quoted identifier is not also counted as the name held as a value
			expect(reader.tmValues, source).toBe(0);
		}
		expect(measure('x.ts', 'q(`DELETE FROM "matrix_time_machine"`)').reads).toBe(0);
		expect(measure('x.ts', 'q(`SELECT 1 FROM matrix_time_machine_epoch`)').reads).toBe(0);
	});

	test('every TM reader is visibility-narrowed, or exempt with a reason', () => {
		// A reader that serves history without `tm_role IS NULL` shows a bulk
		// run's hidden rows as history: a BEFORE listed as a version, a birth
		// marker as a deleted record, a run's writes counted twice. Narrow it
		// with withTmHistory()/tmVisiblePredicate(), or exempt it with WHY it
		// must see every row.
		const leaking = readers
			.filter((r) => r.visible === 0 && EXEMPT_READERS[r.file] === undefined)
			.map((r) => r.file);
		expect(leaking).toEqual([]);
	});

	test('each narrowed file narrows EVERY statement it holds, not merely one', () => {
		const drifted = Object.entries(NARROWED_READERS)
			.map(([file, pin]) => {
				const actual = readers.find((r) => r.file === file);
				return {
					file,
					want: `${pin.reads} reads / ${pin.visible} narrowings`,
					got: `${actual?.reads ?? 0} reads / ${actual?.visible ?? 0} narrowings`,
				};
			})
			.filter((row) => row.want !== row.got)
			.map((row) => `${row.file}: pinned ${row.want}, found ${row.got}`);
		expect(drifted).toEqual([]);
	});

	test('every reader is classified exactly once (narrowed XOR exempt)', () => {
		const unclassified = readers
			.filter((r) => NARROWED_READERS[r.file] === undefined && EXEMPT_READERS[r.file] === undefined)
			.map((r) => r.file);
		expect(unclassified).toEqual([]);
		const both = Object.keys(NARROWED_READERS).filter((f) => EXEMPT_READERS[f] !== undefined);
		expect(both).toEqual([]);
	});

	test('no exemption is stale, and each covers a COUNTED set of reads', () => {
		const drifted = Object.entries(EXEMPT_READERS)
			.map(([file, entry]) => ({
				file,
				allowed: entry.reads,
				actual: readers.find((r) => r.file === file)?.reads ?? 0,
			}))
			.filter((row) => row.actual !== row.allowed)
			.map((row) => `${row.file}: exempts ${row.allowed}, found ${row.actual}`);
		expect(drifted).toEqual([]);
	});

	test('the exemption set is shrink-only', () => {
		expect(Object.keys(EXEMPT_READERS).length).toBe(EXEMPT_CEILING);
		for (const [file, entry] of Object.entries(EXEMPT_READERS)) {
			expect(entry.reason.length, `${file} carries no real reason`).toBeGreaterThan(60);
		}
	});

	test('RCZ-280: an INTERPOLATED reader is seen — a planted `FROM "${table}"` with the name as a value is reachable and unclassified', () => {
		const planted = measure(
			'zz_planted.ts',
			"const t = 'matrix_time_machine'; await sql.unsafe(`SELECT data FROM \"${t}\" WHERE section_tipo = $1`, ['x']);",
		);
		expect([planted.reads, planted.tmValues, planted.interpolatedReads]).toEqual([0, 1, 1]);
		expect(isTmReachable(planted)).toBe(true);
		expect(INTERPOLATED_READERS[planted.file]).toBeUndefined();
		// a sweep through the same identifier is not a read
		const sweep = measure(
			'x.ts',
			'const t = \'matrix_time_machine\'; q(`DELETE FROM "${t}" WHERE id = 1`);',
		);
		expect(isTmReachable(sweep)).toBe(false);
	});

	test('RCZ-280: every TM-reachable file is classified, at its EXACT interpolated-read count', () => {
		const reachable = measuredCorpus().filter(isTmReachable);
		// anti-vacuity: the census sees the transforms it exists for
		expect(reachable.length).toBeGreaterThanOrEqual(8);
		const drift = reachable
			.filter((r) => INTERPOLATED_READERS[r.file]?.interpolated !== r.interpolatedReads)
			.map(
				(r) =>
					`${r.file}: ${r.interpolatedReads} interpolated read(s), classified ${INTERPOLATED_READERS[r.file]?.interpolated ?? 'NOT AT ALL'}`,
			);
		expect(drift).toEqual([]);
		const reachableFiles = new Set(reachable.map((r) => r.file));
		const stale = Object.keys(INTERPOLATED_READERS).filter((file) => !reachableFiles.has(file));
		expect(stale).toEqual([]);
		for (const [file, entry] of Object.entries(INTERPOLATED_READERS)) {
			expect(entry.reason.length, `${file} carries no real reason`).toBeGreaterThan(60);
		}
	});

	test('RCZ-280: no module EXPORTS the table name as a SCALAR value (an importer would read it with no literal of its own)', () => {
		const EXPORTED = /\bexport\s+const\s+\w+\s*(?::[^=]+)?=\s*(['"`])matrix_time_machine\1/;
		expect(EXPORTED.test("export const TM_TABLE = 'matrix_time_machine';")).toBe(true);
		expect(EXPORTED.test("const TM_TABLE = 'matrix_time_machine';")).toBe(false);
		const corpus = writePathSourceFiles();
		expect(corpus.length).toBeGreaterThanOrEqual(WRITE_PATH_CORPUS_FLOOR);
		const exporters = corpus.filter((file) =>
			EXPORTED.test(stripComments(readFileSync(join(REPO_ROOT, file), 'utf8'))),
		);
		expect(exporters).toEqual([]);
	});

	/**
	 * Review of RCZ-280 (#15): an AGGREGATE export (an array/object/Set whose initializer
	 * holds the name, directly or through a same-file const it references) hands the name
	 * to an importer too. Each one is classified with what its importers do with it; a new
	 * one is red. Honest limit: one file deep — a re-export of a re-export is not followed.
	 */
	const AGGREGATE_EXPORTS: Readonly<
		Record<string, { bindings: readonly string[]; reason: string }>
	> = {
		'src/core/install/existing_target.ts': {
			bindings: ['V7_TABLES'],
			reason:
				'the tables a complete v7 project has: its importers ask the catalog (or a backup’s list) whether each EXISTS, never read a row',
		},
		'src/core/db/matrix_index_policy.ts': {
			bindings: ['MATRIX_INDEX_POLICIES'],
			reason:
				'the index-policy catalog: its importers create/drop/verify INDEXES on the table (schema), never read its rows',
		},
		'src/core/retention/registry.ts': {
			bindings: ['REGISTERED_NAMES'],
			reason:
				'the retention store census: a NAME list its importers match against registered definitions (prune + reconcile plans), never a table they select from',
		},
		'src/core/search/builders/types.ts': {
			bindings: ['TIME_MACHINE_TABLES'],
			reason:
				'the append-only logs as a SET its importers (conform, the date builder, the store check) test a table against; none selects from it',
		},
		'src/core/update/transform/locators.ts': {
			bindings: ['__test'],
			reason:
				'LOCATOR_CARRIERS, for its gate: a mover’s carrier plan: a map of STEP FUNCTIONS (address_carriers.ts) whose bodies name the table; an importer gets no table name to select from, and its one importer is the completeness gate',
		},
		'src/core/update/transform/portalize.ts': {
			bindings: ['__test'],
			reason:
				'PORTAL_CARRIERS, for its gate: a mover’s carrier plan: a map of STEP FUNCTIONS (address_carriers.ts) whose bodies name the table; an importer gets no table name to select from, and its one importer is the completeness gate',
		},
		'src/core/update/transform/tipos.ts': {
			bindings: ['__test'],
			reason:
				'TIPO_CARRIERS, for its gate: a mover’s carrier plan: a map of STEP FUNCTIONS (address_carriers.ts) whose bodies name the table; an importer gets no table name to select from, and its one importer is the completeness gate',
		},
	};

	function aggregateExports(source: string): string[] {
		const NAME = /(['"`])matrix_time_machine\1/;
		const chunks = stripComments(source).split(/\n(?=\S)/);
		const declarations = new Map<string, string>();
		for (const chunk of chunks) {
			const declared = /^(?:export\s+)?(?:const|let|var)\s+(\w+)/.exec(chunk)?.[1];
			if (declared !== undefined) declarations.set(declared, chunk);
		}
		const carries = (id: string, seen: Set<string>): boolean => {
			const body = declarations.get(id);
			if (body === undefined || seen.has(id)) return false;
			seen.add(id);
			if (NAME.test(body)) return true;
			return [...body.matchAll(/\b[A-Za-z_]\w*\b/g)].some(
				(ref) => ref[0] !== id && declarations.has(ref[0]) && carries(ref[0], seen),
			);
		};
		return chunks.flatMap((chunk) => {
			const exported = /^export\s+(?:const|let|var)\s+(\w+)/.exec(chunk)?.[1];
			return exported !== undefined && carries(exported, new Set()) ? [exported] : [];
		});
	}

	test('review of RCZ-280: every AGGREGATE export of the table name is classified', () => {
		// planted: direct, through a same-file const, and the scalar/unexported controls
		expect(aggregateExports("export const A = ['x', 'matrix_time_machine'];")).toEqual(['A']);
		expect(
			aggregateExports("const P = {\n\ttable: 'matrix_time_machine',\n};\nexport const ALL = [P];"),
		).toEqual(['ALL']);
		expect(aggregateExports("const A = ['matrix_time_machine'];\nexport const B = ['x'];")).toEqual(
			[],
		);
		const found: Record<string, string[]> = {};
		for (const file of writePathSourceFiles()) {
			const bindings = aggregateExports(readFileSync(join(REPO_ROOT, file), 'utf8'));
			if (bindings.length > 0) found[file] = bindings;
		}
		expect(Object.keys(found).length).toBeGreaterThanOrEqual(1);
		expect(found).toEqual(
			Object.fromEntries(
				Object.entries(AGGREGATE_EXPORTS).map(([file, entry]) => [file, [...entry.bindings]]),
			),
		);
		for (const [file, entry] of Object.entries(AGGREGATE_EXPORTS)) {
			expect(entry.reason.length, `${file} carries no real reason`).toBeGreaterThan(40);
		}
	});

	test('the helpers are measured by what they EMIT, not by their names', () => {
		// The narrowing a call site declares is only worth what the helper returns.
		expect(tmVisiblePredicate()).toBe('matrix_time_machine.tm_role IS NULL');
		expect(tmVisiblePredicate('tm')).toBe('tm.tm_role IS NULL');
		const history = withTmHistory('tm.id = $1', 'tm');
		expect(history).toContain('tm.tm_role IS NULL');
		expect(history).toContain('tm.id = $1');
		// …and it is the epoch narrowing PLUS visibility, never instead of it.
		expect(history).toContain(tmEpochPredicate('tm'));
		expect(withTmEpoch('tm.id = $1', 'tm')).not.toContain('tm_role');
		// A caller's top-level OR (read_tm's multi-locator scope, a dd15 $or
		// filter) stays parenthesized: `a OR b AND tm_role IS NULL` would narrow b only.
		expect(withTmHistory('a = 1 OR b = 2', 'tm').startsWith('(a = 1 OR b = 2) AND ')).toBe(true);
	});
});
