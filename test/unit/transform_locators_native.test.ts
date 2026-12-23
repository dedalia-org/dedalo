/**
 * executeChangesInLocators (move_locator, UPDATE_PROCESS Phase 5) — the most
 * destructive function in the engine: for every `{type:'section', old, new}`
 * item it re-keys EVERY row of the old section across all 24 allowlisted
 * matrix tables (section_tipo → new, section_id += destination counter) and
 * then rewrites every referencing locator in every jsonb column of every
 * table. There is no transaction around it and no rollback. Before this file
 * it had ZERO coverage.
 *
 * SCRATCH SURFACES (this file's namespace only — other agents write the same
 * DB concurrently):
 *   tipos    zztlocmva1 / zztlocmvb1 / zztlocref1 / zztlock1 / zztlocother1
 *   ids      matrix_test.section_id 901000-901999
 *   counter  matrix_counter row tipo='zztlocmvb1'
 * Every count in this file is scoped to those tipos or to a row id captured in
 * the same test body — never a table-global count.
 *
 * COST. Phase 2 is a `::text LIKE` scan of 11 jsonb columns over every
 * allowlisted table, and matrix_hierarchy holds ~2.3M rows in the suite DB, so
 * ONE executor call costs ~15s. The executing cases therefore run once and
 * publish their measured state to the assertions that follow (`requireMain`
 * throws if the run did not happen, so a skipped setup cannot fake a pass).
 *
 * D1/D2/D3 ARE FIXED (2026-08-09, one wire entry:
 * WC-2026-08-09-changes-in-locators-integrity). Rewriting this header's earlier
 * paragraph rather than deleting it, because it recorded WHY a case was dropped
 * and that reason no longer holds: the `{old:'BAD TIPO'}` sub-case used to be
 * vacuous (invalid items were filtered SILENTLY, so `counts === {}` held whether
 * or not TIPO_RE regressed). D3 turned that silent drop into a recorded
 * `recorder.error`, so the malformed-items case below now asserts the ERRORS and
 * can fail. D1 (the destination counter is advanced past the ids the move
 * consumed) and D2 (the matrix_time_machine tail moves with the section) are
 * pinned by their own cases.
 * The plan's "SQL injection" framing is still wrong: `old`/`new` are bound
 * params; only table names are interpolated, from a constant allowlist.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { config } from '../../src/config/config.ts';
import { readEnv } from '../../src/config/env.ts';
import { MATRIX_TABLE_ALLOWLIST } from '../../src/core/db/matrix.ts';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
import { runDetachedFromTransaction, sql, withTransaction } from '../../src/core/db/postgres.ts';
import { ensureRecordGenerationTable } from '../../src/core/db/record_generation.ts';
import {
	activityTable,
	registerNativeDiffusionSqlDelete,
	resetNativeDiffusionSqlDeleteForTests,
} from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import {
	drainMediaMoves,
	pendingMediaMoves,
	recordMediaMoves,
} from '../../src/core/media/address_moves.ts';
import { requireMediaRoot } from '../../src/core/media/path.ts';
import {
	type RagRecordEvent,
	registeredRagRecordHook,
	registerRagRecordHook,
	registerSectionDataListener,
	unregisterSectionDataListener,
} from '../../src/core/section_record/save_event.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import {
	executeChangesInLocators as executeChangesInLocatorsUnscoped,
	movePrimaryRows as movePrimaryRowsUnscoped,
	rebaseReferencingLocators as rebaseReferencingLocatorsUnscoped,
} from '../../src/core/update/transform/locators.ts';
import { REBASE_PAGE_SIZE } from '../../src/core/update/transform/reference_walk.ts';
import { TransformRecorder } from '../../src/core/update/transform/report.ts';
import { executeChangesInTipos } from '../../src/core/update/transform/tipos.ts';
import { ensureDiffusionScratchTables } from '../helpers/diffusion_scratch_tables.ts';
import { asTransformOperator } from '../helpers/transform_operator.ts';

/** The executors as their job door runs them: under the operator's principal. */
const executeChangesInLocators = (...args: Parameters<typeof executeChangesInLocatorsUnscoped>) =>
	asTransformOperator(() => executeChangesInLocatorsUnscoped(...args));
const rebaseReferencingLocators = (...args: Parameters<typeof rebaseReferencingLocatorsUnscoped>) =>
	asTransformOperator(() => rebaseReferencingLocatorsUnscoped(...args));
const movePrimaryRows = (...args: Parameters<typeof movePrimaryRowsUnscoped>) =>
	asTransformOperator(() => movePrimaryRowsUnscoped(...args));

const OLD_TIPO = 'zztlocmva1';
const NEW_TIPO = 'zztlocmvb1';
const REF_TIPO = 'zztlocref1';
const KEY_TIPO = 'zztlock1';
const OTHER_TIPO = 'zztlocother1';
const BASE = 500;

const RUN_TIMEOUT = 240_000;

// ---------------------------------------------------------------------------
// scratch helpers
// ---------------------------------------------------------------------------

interface ScratchRow {
	id: number;
	section_id: number;
	section_tipo: string;
	data: string | null;
	relation: string | null;
	string: string | null;
}

/** Insert one matrix_test scratch row; returns its primary key. */
async function seedRow(input: {
	section_id: number;
	section_tipo: string;
	data?: unknown;
	relation?: unknown;
	string?: unknown;
}): Promise<number> {
	const rows = (await sql.unsafe(
		`INSERT INTO matrix_test (section_id, section_tipo, data, relation, "string")
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb, $5::text::jsonb) RETURNING id`,
		[
			input.section_id,
			input.section_tipo,
			input.data === undefined ? null : JSON.stringify(input.data),
			input.relation === undefined ? null : JSON.stringify(input.relation),
			input.string === undefined ? null : JSON.stringify(input.string),
		] as (string | number)[],
	)) as { id: number }[];
	const id = rows[0]?.id;
	if (typeof id !== 'number') throw new Error('seedRow: no id returned — DB write failed');
	return id;
}

/** Read one scratch row by primary key, jsonb projected as TEXT for byte compares. */
async function readRow(id: number): Promise<ScratchRow> {
	const rows = (await sql.unsafe(
		`SELECT id, section_id, section_tipo, data::text AS data, relation::text AS relation,
		        "string"::text AS "string"
		 FROM matrix_test WHERE id = $1`,
		[id],
	)) as ScratchRow[];
	const row = rows[0];
	// Never `if (!row) return;` — a vanished row is the bug this file hunts.
	if (row === undefined) throw new Error(`readRow: matrix_test id ${id} is gone`);
	return row;
}

/** Rows of one scratch section, ordered — scoped to this file's tipos only. */
async function readSection(sectionTipo: string): Promise<ScratchRow[]> {
	return (await sql.unsafe(
		`SELECT id, section_id, section_tipo, data::text AS data, relation::text AS relation,
		        "string"::text AS "string"
		 FROM matrix_test WHERE section_tipo = $1 ORDER BY section_id`,
		[sectionTipo],
	)) as ScratchRow[];
}

/** Seed one matrix_time_machine row at the given coordinates (D2 fixture). */
async function seedTmRow(sectionId: number, sectionTipo: string, tipo: string): Promise<number> {
	const rows = (await sql.unsafe(
		`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id)
		 VALUES ($1, $2, $3, 'lg-eng', '2026-08-09 10:00:00', -1) RETURNING id`,
		[sectionId, sectionTipo, tipo],
	)) as { id: number | string }[];
	// matrix_time_machine.id is bigint (E9): the driver answers a string
	const id = rows[0]?.id === undefined ? undefined : Number(rows[0].id);
	if (id === undefined || !Number.isSafeInteger(id))
		throw new Error('seedTmRow: no id returned — DB write failed');
	return id;
}

async function readTmRow(id: number): Promise<{ section_id: number; section_tipo: string }> {
	const rows = (await sql.unsafe(
		'SELECT section_id, section_tipo FROM matrix_time_machine WHERE id = $1',
		[id],
	)) as { section_id: number; section_tipo: string }[];
	const row = rows[0];
	if (row === undefined) throw new Error(`readTmRow: matrix_time_machine id ${id} is gone`);
	return row;
}

async function setCounter(tipo: string, value: number): Promise<void> {
	await sql.unsafe('DELETE FROM matrix_counter WHERE tipo = $1', [tipo]);
	await sql.unsafe('INSERT INTO matrix_counter (tipo, value) VALUES ($1, $2)', [tipo, value]);
}

async function counterValue(tipo: string): Promise<number | null> {
	const rows = (await sql.unsafe('SELECT value FROM matrix_counter WHERE tipo = $1', [tipo])) as {
		value: number;
	}[];
	return rows.length === 0 ? null : Number(rows[0]?.value);
}

/** Delete every scratch surface this file owns, in matrix_test + the TM tail. */
async function cleanScratch(): Promise<void> {
	await sql.unsafe(`DELETE FROM matrix_test WHERE section_tipo LIKE 'zztloc%'`, []);
	await sql.unsafe(
		`DELETE FROM matrix_test WHERE section_id BETWEEN 901000 AND 901999
		   AND section_tipo LIKE 'zztloc%'`,
		[],
	);
	await sql.unsafe(`DELETE FROM matrix_time_machine WHERE section_tipo LIKE 'zztloc%'`, []);
	await sql.unsafe(`DELETE FROM matrix_counter WHERE tipo LIKE 'zztloc%'`, []);
}

/** How many `zztloc*` rows exist across EVERY allowlisted matrix table + the TM. */
async function scratchRowCount(): Promise<number> {
	let total = 0;
	for (const table of [...MATRIX_TABLE_ALLOWLIST, 'matrix_time_machine']) {
		if (table === 'matrix_counter' || table === 'matrix_counter_dd') continue;
		const rows = (await sql.unsafe(
			`SELECT count(*)::int AS count FROM "${table}" WHERE section_tipo LIKE 'zztloc%'`,
			[],
		)) as { count: number }[];
		total += rows[0]?.count ?? 0;
	}
	return total;
}

function moveItem(extra: Record<string, unknown> = {}): unknown {
	return { old: OLD_TIPO, new: NEW_TIPO, type: 'section', perform: [], ...extra };
}

beforeAll(async () => {
	await cleanScratch();
	// Pre-condition for every EXECUTE case below: phase 1 sweeps all tables, so
	// a stray leftover would be swept into the assertions.
	expect(await scratchRowCount()).toBe(0);
}, RUN_TIMEOUT);

afterAll(async () => {
	await cleanScratch();
	const left = await scratchRowCount();
	if (left !== 0) throw new Error(`transform_locators scratch cleanup left ${left} zztloc* row(s)`);
	expect(await counterValue(NEW_TIPO)).toBeNull();
}, RUN_TIMEOUT);

// ---------------------------------------------------------------------------
// the one EXECUTE run — re-key, offset, rebase, decoy, counter
// ---------------------------------------------------------------------------

interface MainState {
	ragEvents: RagRecordEvent[];
	notified: string[];
	moved: ScratchRow[];
	movedById: Map<number, ScratchRow>;
	ref: ScratchRow;
	decoy: ScratchRow;
	decoyBefore: ScratchRow;
	oldTipoRows: ScratchRow[];
	counterAfter: number | null;
	counts: Record<string, number>;
	errors: string[];
	sample: { op: string; table: string; target: string; detail?: string }[];
	idA: number;
	idB: number;
}

let main: MainState | null = null;

function requireMain(): MainState {
	if (main === null) throw new Error('the execute run did not complete — see the first test');
	return main;
}

test(
	'execute: re-keys the section and offsets every id by the destination counter',
	async () => {
		await setCounter(NEW_TIPO, BASE);
		const idA = await seedRow({
			section_id: 901001,
			section_tipo: OLD_TIPO,
			data: { [KEY_TIPO]: ['alpha'] },
		});
		const idB = await seedRow({
			section_id: 901002,
			section_tipo: OLD_TIPO,
			data: { [KEY_TIPO]: ['beta'] },
		});
		// A record in ANOTHER section referencing the moving one: locator 1 must
		// be rebased, locator 2 (a different section) must survive byte-identical.
		const idRef = await seedRow({
			section_id: 901009,
			section_tipo: REF_TIPO,
			relation: {
				[KEY_TIPO]: [
					{
						type: 'dd150',
						section_tipo: OLD_TIPO,
						section_id: '901002',
						component_tipo: KEY_TIPO,
						from_component_tipo: KEY_TIPO,
					},
					{ type: 'dd150', section_tipo: OTHER_TIPO, section_id: '901002' },
				],
			},
		});
		// A row whose jsonb only MENTIONS the old tipo (as an object key) — it is
		// selected by the LIKE prefilter but carries no locator, so the executor
		// must leave it byte-identical and record nothing for it.
		const idDecoy = await seedRow({
			section_id: 901011,
			section_tipo: OTHER_TIPO,
			data: { [OLD_TIPO]: ['not a locator, just a key'] },
		});
		const decoyBefore = await readRow(idDecoy);

		// W9 review3 S2-1: every written row is a record write — observe its RAG
		// events and data-cache fan-out (both restored after, never leaked)
		const ragEvents: RagRecordEvent[] = [];
		const notified: string[] = [];
		const listener = (tipo: string): void => {
			notified.push(tipo);
		};
		const previousRag = registeredRagRecordHook();
		registerSectionDataListener(listener);
		registerRagRecordHook(async (event) => {
			ragEvents.push(event);
		});
		const recorder = new TransformRecorder(false);
		try {
			await executeChangesInLocators([moveItem()], recorder);
		} finally {
			unregisterSectionDataListener(listener);
			registerRagRecordHook(previousRag);
		}

		main = {
			ragEvents,
			notified,
			moved: await readSection(NEW_TIPO),
			movedById: new Map(
				await Promise.all([idA, idB].map(async (id) => [id, await readRow(id)] as const)),
			),
			ref: await readRow(idRef),
			decoy: await readRow(idDecoy),
			decoyBefore,
			oldTipoRows: await readSection(OLD_TIPO),
			counterAfter: await counterValue(NEW_TIPO),
			counts: { ...recorder.counts },
			errors: [...recorder.errors],
			sample: [...recorder.sample],
			idA,
			idB,
		};

		expect(main.errors).toEqual([]);
		expect(main.oldTipoRows).toEqual([]);
		expect(main.moved.map((row) => row.section_id)).toEqual([901501, 901502]);
		// the SAME physical rows were re-keyed — not copies
		expect(main.moved.map((row) => row.id).sort()).toEqual([idA, idB].sort());
		expect(main.movedById.get(idA)?.section_id).toBe(901001 + BASE);
		expect(main.movedById.get(idB)?.section_id).toBe(901002 + BASE);
		// payload untouched by the re-key
		expect(JSON.parse(main.movedById.get(idA)?.data ?? 'null')).toEqual({ [KEY_TIPO]: ['alpha'] });
	},
	RUN_TIMEOUT,
);

test('W9 review3 S2-1: every written row is a RECORD WRITE — a moved row dies at the old address and is born at the new one, a rebased row is re-indexed, both sections fan out', () => {
	const state = requireMain();
	const key = (event: RagRecordEvent): string =>
		`${event.kind} ${event.sectionTipo}/${event.sectionId}`;
	expect(state.ragEvents.map(key).sort()).toEqual(
		[
			// the moved rows: the old address forgotten, the new one indexed
			`delete ${OLD_TIPO}/901001`,
			`delete ${OLD_TIPO}/901002`,
			`index ${NEW_TIPO}/901501`,
			`index ${NEW_TIPO}/901502`,
			// the rebased referencer; the decoy (no locator rewritten) is no write
			`index ${REF_TIPO}/901009`,
		].sort(),
	);
	for (const tipo of [OLD_TIPO, NEW_TIPO, REF_TIPO]) {
		expect(state.notified, `the ${tipo} data caches were never told`).toContain(tipo);
	}
	expect(state.notified).not.toContain(OTHER_TIPO);
});

test('execute: records exactly one update delta, on the one table that held rows', () => {
	const state = requireMain();
	// 24 allowlisted tables are swept; only matrix_test had rows, so exactly one
	// 'update' delta must be recorded (a per-table record on empty tables would
	// flood an operator's report).
	expect(state.counts.update).toBe(1);
	const update = state.sample.find((delta) => delta.op === 'update');
	expect(update).toBeDefined();
	expect(update?.table).toBe('matrix_test');
	expect(update?.target).toBe(OLD_TIPO);
	expect(update?.detail).toBe(`→${NEW_TIPO}, id+=${BASE} (2 rows)`);
});

test('execute: rebases the referencing locator and leaves a foreign locator byte-identical', () => {
	const state = requireMain();
	const relation = JSON.parse(state.ref.relation ?? 'null') as Record<
		string,
		Record<string, unknown>[]
	>;
	const entries = relation[KEY_TIPO];
	expect(entries).toHaveLength(2);
	// rebased: tipo swapped AND id offset, string shape preserved (PHP parity)
	expect(entries?.[0]).toEqual({
		type: 'dd150',
		section_tipo: NEW_TIPO,
		section_id: '901502',
		component_tipo: KEY_TIPO,
		from_component_tipo: KEY_TIPO,
	});
	// untouched: a same-id locator in a DIFFERENT section must not be offset
	expect(entries?.[1]).toEqual({ type: 'dd150', section_tipo: OTHER_TIPO, section_id: '901002' });
	// the referencing record itself is not moved
	expect(state.ref.section_tipo).toBe(REF_TIPO);
	expect(state.ref.section_id).toBe(901009);
});

test('execute: a row that only mentions the old tipo is selected but never rewritten', () => {
	const state = requireMain();
	expect(state.decoy.data).toBe(state.decoyBefore.data);
	expect(state.decoy.section_tipo).toBe(OTHER_TIPO);
	expect(state.decoy.section_id).toBe(901011);
	// exactly one rewrite: the referencing row. The decoy matched the LIKE
	// prefilter and was skipped by the changed-columns guard.
	expect(state.counts.rewrite_locator).toBe(1);
	const rewrite = state.sample.find((delta) => delta.op === 'rewrite_locator');
	expect(rewrite?.table).toBe('matrix_test');
	expect(rewrite?.detail).toBe('rebase relation');
});

test('D1 (FIXED 2026-08-09): the destination counter is advanced to the top id consumed', () => {
	const state = requireMain();
	// D1 FIXED. The two records landed at 901501/901502, so the destination
	// counter is raised to the highest section_id the move consumed. Before the
	// fix it stayed at the pre-move base (500) and a SECOND entry into the same
	// destination re-read that same base, overlapped this entry's id range, and
	// left the section PARTIALLY moved when the unique index threw mid-sweep.
	// (The comment this replaces prescribed `toBeGreaterThanOrEqual(902)`; that
	// was arithmetically wrong for this fixture — it read `BASE + record count`
	// where the rule is MAX(section_id) of the moved rows.)
	expect(state.counterAfter).toBe(901502);
	// GREATEST semantics: never lowered below the pre-move base.
	expect(state.counterAfter).toBeGreaterThanOrEqual(BASE);
	// …and it is reported, so an operator sees it in the run's deltas.
	const advance = state.sample.find((delta) => delta.op === 'advance_counter');
	expect(advance?.table).toBe('matrix_counter');
	expect(advance?.target).toBe(NEW_TIPO);
	expect(advance?.detail).toBe(`value ≥ 901502 (was ${BASE})`);
});

// ---------------------------------------------------------------------------
// dry run
// ---------------------------------------------------------------------------

test(
	'dry run: reports the identical deltas and mutates nothing',
	async () => {
		await cleanScratch();
		expect(await scratchRowCount()).toBe(0);
		await setCounter(NEW_TIPO, BASE);
		const idA = await seedRow({
			section_id: 901021,
			section_tipo: OLD_TIPO,
			data: { [KEY_TIPO]: ['alpha'] },
		});
		const idRef = await seedRow({
			section_id: 901029,
			section_tipo: REF_TIPO,
			relation: { [KEY_TIPO]: [{ type: 'dd150', section_tipo: OLD_TIPO, section_id: '901021' }] },
		});
		const beforeA = await readRow(idA);
		const beforeRef = await readRow(idRef);

		const recorder = new TransformRecorder(true);
		await executeChangesInLocators([moveItem()], recorder);

		expect(recorder.errors).toEqual([]);
		// D1 (2026-08-09): the counter advance is PREDICTED by the dry run — an
		// operator's preview would otherwise omit a write the execute performs.
		expect(recorder.counts).toEqual({ update: 1, advance_counter: 1, rewrite_locator: 1 });
		const update = recorder.sample.find((delta) => delta.op === 'update');
		expect(update?.table).toBe('matrix_test');
		expect(update?.detail).toBe(`→${NEW_TIPO}, id+=${BASE} (1 rows)`);
		expect(recorder.sample.find((delta) => delta.op === 'advance_counter')?.detail).toBe(
			`value ≥ ${901021 + BASE} (was ${BASE})`,
		);
		expect(recorder.sample.find((delta) => delta.op === 'rewrite_locator')?.detail).toBe(
			'rebase relation',
		);

		// nothing moved, nothing rewritten
		expect(await readRow(idA)).toEqual(beforeA);
		expect(await readRow(idRef)).toEqual(beforeRef);
		expect(await readSection(NEW_TIPO)).toEqual([]);
		expect(await counterValue(NEW_TIPO)).toBe(BASE);
	},
	RUN_TIMEOUT,
);

// ---------------------------------------------------------------------------
// missing destination counter → base 0
// ---------------------------------------------------------------------------

test(
	'execute: a destination section with no counter row moves rows with a zero offset',
	async () => {
		await cleanScratch();
		expect(await scratchRowCount()).toBe(0);
		expect(await counterValue(NEW_TIPO)).toBeNull();
		const idA = await seedRow({ section_id: 901031, section_tipo: OLD_TIPO });

		const recorder = new TransformRecorder(false);
		await executeChangesInLocators([moveItem()], recorder);

		expect(recorder.errors).toEqual([]);
		const moved = await readRow(idA);
		expect(moved.section_tipo).toBe(NEW_TIPO);
		expect(moved.section_id).toBe(901031);
		expect(recorder.sample.find((delta) => delta.op === 'update')?.detail).toBe(
			`→${NEW_TIPO}, id+=0 (1 rows)`,
		);
	},
	RUN_TIMEOUT,
);

// ---------------------------------------------------------------------------
// C8 review round 2 — a source id below 1 is not movable: the move refuses
// ---------------------------------------------------------------------------

/** The code + rule a refused move threw (or a failure naming that nothing threw). */
async function refusedRule(run: () => Promise<void>): Promise<string> {
	try {
		await run();
	} catch (error) {
		const typed = error as { code?: string; coordinates?: Record<string, unknown> };
		return `${typed.code}/${String(typed.coordinates?.rule)}/${String(typed.coordinates?.table)}`;
	}
	return 'not refused';
}

test(
	'a source record, history or generation-fence row at a section_id below 1 refuses the move (execute and dry run) BEFORE the destination counter is fenced — nothing written',
	async () => {
		// `section_id += base` with base = the destination's highest id: a 0 or a -1 lands ON
		// or BELOW the destination's newest record. Refused before the first write.
		await ensureRecordGenerationTable();
		const sweepGeneration = () =>
			sql.unsafe(`DELETE FROM dedalo_ts_record_generation WHERE section_tipo LIKE 'zztloc%'`, []);
		for (const [where, low] of [
			['matrix_test', 0],
			['matrix_test', -1],
			['matrix_time_machine', 0],
			['dedalo_ts_record_generation', 0],
		] as const) {
			await cleanScratch();
			await sweepGeneration();
			expect(await scratchRowCount()).toBe(0);
			await setCounter(NEW_TIPO, BASE);
			// PLACEMENT PIN: the destination's history reaches 901500, so destinationBase —
			// which FENCES (writes) the destination counter at its floor — would leave it at
			// 901500. The counter still at BASE proves the refusal ran first.
			await seedTmRow(901500, NEW_TIPO, KEY_TIPO);
			await seedRow({ section_id: 901081, section_tipo: OLD_TIPO });
			if (where === 'matrix_test') await seedRow({ section_id: low, section_tipo: OLD_TIPO });
			else if (where === 'matrix_time_machine') await seedTmRow(low, OLD_TIPO, KEY_TIPO);
			else
				await sql.unsafe(
					'INSERT INTO dedalo_ts_record_generation (section_tipo, section_id, epoch_tm_id) VALUES ($1, $2, 1)',
					[OLD_TIPO, low],
				);
			const before = await readSection(OLD_TIPO);
			for (const dryRun of [true, false]) {
				const recorder = new TransformRecorder(dryRun);
				expect(
					await refusedRule(() => executeChangesInLocators([moveItem()], recorder)),
					`${where} ${low} dryRun=${dryRun}`,
				).toBe(`update.refused/move_locator_nonpositive_id/${where}`);
				expect(await readSection(OLD_TIPO)).toEqual(before);
				expect(await readSection(NEW_TIPO)).toEqual([]);
				expect(await counterValue(NEW_TIPO)).toBe(BASE);
			}
		}
		await cleanScratch();
		await sweepGeneration();
	},
	RUN_TIMEOUT,
);

// ---------------------------------------------------------------------------
// D2 — the matrix_time_machine tail moves WITH the section
// ---------------------------------------------------------------------------

test(
	'D2 (FIXED 2026-08-09): the TM history re-keys with the move, a foreign TM row does not',
	async () => {
		await cleanScratch();
		expect(await scratchRowCount()).toBe(0);
		await setCounter(NEW_TIPO, BASE);
		await seedRow({ section_id: 901051, section_tipo: OLD_TIPO });
		// The moved record's own history…
		const movedTm = await seedTmRow(901051, OLD_TIPO, KEY_TIPO);
		// …and a TM row of a DIFFERENT section, which must stay byte-identical.
		const foreignTm = await seedTmRow(901051, OTHER_TIPO, KEY_TIPO);
		const foreignBefore = await readTmRow(foreignTm);

		const recorder = new TransformRecorder(false);
		await executeChangesInLocators([moveItem()], recorder);

		expect(recorder.errors).toEqual([]);
		// BEFORE the fix, matrix_time_machine was absent from MATRIX_TABLE_ALLOWLIST
		// and no statement named it, so this row kept (zztlocmva1, 901051) — a dead
		// coordinate, and the record's whole audit trail was orphaned. It now moves
		// with the SAME base as the primary rows.
		const moved = await readTmRow(movedTm);
		expect(moved.section_tipo).toBe(NEW_TIPO);
		expect(moved.section_id).toBe(901051 + BASE);
		expect(await readTmRow(foreignTm)).toEqual(foreignBefore);
		// and it is reported, not silent
		expect(recorder.sample.find((delta) => delta.table === 'matrix_time_machine')?.detail).toBe(
			`→${NEW_TIPO}, id+=${BASE} (1 rows)`,
		);
	},
	RUN_TIMEOUT,
);

test(
	'D2: the dry run predicts the TM re-key and moves nothing',
	async () => {
		await cleanScratch();
		expect(await scratchRowCount()).toBe(0);
		await setCounter(NEW_TIPO, BASE);
		await seedRow({ section_id: 901061, section_tipo: OLD_TIPO });
		const tmId = await seedTmRow(901061, OLD_TIPO, KEY_TIPO);
		const before = await readTmRow(tmId);

		const recorder = new TransformRecorder(true);
		await executeChangesInLocators([moveItem()], recorder);

		expect(recorder.errors).toEqual([]);
		expect(recorder.sample.find((delta) => delta.table === 'matrix_time_machine')?.detail).toBe(
			`→${NEW_TIPO}, id+=${BASE} (1 rows)`,
		);
		expect(await readTmRow(tmId)).toEqual(before);
	},
	RUN_TIMEOUT,
);

// ---------------------------------------------------------------------------
// malformed input — the filter is the only thing protecting the seeded rows
// ---------------------------------------------------------------------------

test(
	'malformed items are REPORTED, not silently dropped, and no row is touched',
	async () => {
		await cleanScratch();
		expect(await scratchRowCount()).toBe(0);
		const idA = await seedRow({
			section_id: 901041,
			section_tipo: OLD_TIPO,
			data: { [KEY_TIPO]: ['alpha'] },
		});
		const before = await readRow(idA);

		const recorder = new TransformRecorder(false);
		await executeChangesInLocators(
			[
				// empty destination tipo — would blank section_tipo if it survived
				{ old: OLD_TIPO, new: '', type: 'section', perform: [] },
				// component moves are handled elsewhere; this executor must skip them
				{ old: OLD_TIPO, new: NEW_TIPO, type: 'component', perform: [] },
				// destination is not a tipo at all
				{ old: OLD_TIPO, new: 'ZZTLOC MVB1', type: 'section', perform: [] },
			],
			recorder,
		);

		expect(recorder.counts).toEqual({});
		// D3 FIXED (2026-08-09): an operator's malformed `type:'section'` line is
		// reported, so a typo can no longer read as a clean run. TWO errors, not
		// three — the `type:'component'` entry is legitimate definition-file content
		// (handled by move_tld) and MUST stay silent, or every real run floods.
		expect(recorder.errors).toEqual([
			`changes_in_locators: invalid item ${OLD_TIPO}→`,
			`changes_in_locators: invalid item ${OLD_TIPO}→ZZTLOC MVB1`,
		]);
		expect(await readRow(idA)).toEqual(before);
	},
	RUN_TIMEOUT,
);

test(
	'D3: an invalid item does not abort the batch — the valid sibling still moves',
	async () => {
		await cleanScratch();
		expect(await scratchRowCount()).toBe(0);
		const idA = await seedRow({ section_id: 901071, section_tipo: OLD_TIPO });

		const recorder = new TransformRecorder(false);
		await executeChangesInLocators(
			[{ old: OLD_TIPO, new: 'ZZTLOC MVB1', type: 'section', perform: [] }, moveItem()],
			recorder,
		);

		expect(recorder.errors).toEqual([`changes_in_locators: invalid item ${OLD_TIPO}→ZZTLOC MVB1`]);
		expect((await readRow(idA)).section_tipo).toBe(NEW_TIPO);
	},
	RUN_TIMEOUT,
);

test(
	'W9 review4 #1/#5: a SELF-move (old === new) over more than a page of rows is refused — no row changes, the walk never starts',
	async () => {
		await cleanScratch();
		// a REAL offset (W9 review5 #3): a re-key would move every row by it, so the
		// byte-identical check below can see one — and the counter must not move
		await setCounter(OLD_TIPO, BASE);
		// more rows than one page: the old page-by-tipo walk re-took the same page forever
		await sql.unsafe(
			`INSERT INTO matrix_test (section_id, section_tipo, data)
			 SELECT 902100 + n, $1, '{}'::jsonb FROM generate_series(1, $2::int) n`,
			[OLD_TIPO, REBASE_PAGE_SIZE + 20],
		);
		const before = await readSection(OLD_TIPO);
		expect(before).toHaveLength(REBASE_PAGE_SIZE + 20);

		const recorder = new TransformRecorder(false);
		await executeChangesInLocators(
			[{ old: OLD_TIPO, new: OLD_TIPO, type: 'section', perform: [] }],
			recorder,
		);
		expect(recorder.errors).toEqual([
			`changes_in_locators: self-move ${OLD_TIPO}→${OLD_TIPO} refused`,
		]);
		expect(recorder.counts).toEqual({});
		expect(await readSection(OLD_TIPO)).toEqual(before);
		expect(await counterValue(OLD_TIPO)).toBe(BASE);
	},
	RUN_TIMEOUT,
);

test(
	'W9 review5 #1: a REAL move over more than one page lands EVERY row — the keyset cursor reaches page 2',
	async () => {
		await cleanScratch();
		await setCounter(NEW_TIPO, BASE);
		const seeded = REBASE_PAGE_SIZE + 20;
		// section_ids far above any row id: a cursor read from section_id (not id)
		// would jump past every remaining row and leave page 2 under the old tipo
		const FIRST = 1_900_000_000;
		await sql.unsafe(
			`INSERT INTO matrix_test (section_id, section_tipo, data)
			 SELECT $3::int + n, $1, '{}'::jsonb FROM generate_series(1, $2::int) n`,
			[OLD_TIPO, seeded, FIRST],
		);
		const before = (await readSection(OLD_TIPO)).map((row) => [
			Number(row.id),
			Number(row.section_id),
		]);
		expect(before).toHaveLength(seeded);

		const recorder = new TransformRecorder(false);
		await executeChangesInLocators([moveItem()], recorder);
		expect(recorder.errors).toEqual([]);
		expect(await readSection(OLD_TIPO), 'rows left under the old tipo').toEqual([]);
		const after = (await readSection(NEW_TIPO)).map((row) => [
			Number(row.id),
			Number(row.section_id),
		]);
		expect(after).toHaveLength(seeded);
		expect(after).toEqual(before.map(([id, sectionId]) => [Number(id), Number(sectionId) + BASE]));
	},
	RUN_TIMEOUT,
);

test('non-array rawItems is a no-op, not a throw', async () => {
	for (const raw of [null, undefined, {}, 'section', 7]) {
		const recorder = new TransformRecorder(false);
		await executeChangesInLocators(raw, recorder);
		expect(recorder.counts).toEqual({});
		expect(recorder.errors).toEqual([]);
		expect(recorder.sample).toEqual([]);
	}
});

// ---------------------------------------------------------------------------
// set_move_identification_value hooks
// ---------------------------------------------------------------------------

test(
	'hooks: only set_move_identification_value fires; a malformed one is REPORTED on a dry run, nothing written',
	async () => {
		await cleanScratch();
		expect(await scratchRowCount()).toBe(0);

		// RCX-148: the hook now WRITES (move_identification.ts, its own gate
		// transform_move_identification_native). Here: the dispatch and the
		// validation, on a dry run (an execute REFUSES a malformed hook).
		const valid = {
			action: 'new_only_once',
			section_tipo: REF_TIPO,
			component_tipo: KEY_TIPO,
			from_component_tipo: KEY_TIPO,
			type: 'dd151',
			q: 'Moved from ZZT',
			value: { 'lg-eng': ['Moved from ZZT'] },
		};
		const recorder = new TransformRecorder(true);
		await executeChangesInLocators(
			[
				moveItem({
					add_data_to_new_section: [
						{
							fn: 'transform_data::set_move_identification_value',
							options: { ...valid, section_tipo: 'NOT A TIPO' },
						},
						{
							fn: 'transform_data::set_move_identification_value',
							options: { ...valid, action: 'other' },
						},
						{
							fn: 'transform_data::set_move_identification_value',
							options: { ...valid, q: '' },
						},
						// an unknown fn must be ignored silently, not dispatched
						{ fn: 'transform_data::some_other_hook', options: valid },
					],
				}),
			],
			recorder,
		);

		expect(recorder.errors).toEqual([
			'set_move_identification_value: invalid section_tipo NOT A TIPO',
			'set_move_identification_value: unsupported action other',
			'set_move_identification_value: missing q',
		]);
		expect(recorder.counts.link_portal).toBeUndefined();
		expect(await readSection(REF_TIPO)).toEqual([]);
	},
	RUN_TIMEOUT,
);

// ---------------------------------------------------------------------------
// RCX-303 — the rebase walk is keyset-paged: its resident set is bounded
// ---------------------------------------------------------------------------

test('RCX-303: the rebase walk fetches at most pageSize rows at a time and still rebases every one', async () => {
	await cleanScratch();
	const ids: number[] = [];
	for (let index = 0; index < 5; index++) {
		ids.push(
			await seedRow({
				section_id: 901040 + index,
				section_tipo: REF_TIPO,
				relation: {
					[KEY_TIPO]: [
						{ type: 'dd150', section_tipo: OLD_TIPO, section_id: String(901050 + index) },
					],
				},
			}),
		);
	}
	const pages: number[] = [];
	const recorder = new TransformRecorder(false);
	await rebaseReferencingLocators('matrix_test', OLD_TIPO, NEW_TIPO, 100, recorder, {
		pageSize: 2,
		onPage: (rows) => {
			pages.push(rows);
		},
	});
	// The bound: no page above 2 rows; the 5 rows took 3 pages (2+2+1).
	expect(pages).toEqual([2, 2, 1]);
	expect(recorder.counts.rewrite_locator).toBe(5);
	for (const [index, id] of ids.entries()) {
		const row = await readRow(id);
		const locator = (
			JSON.parse(row.relation ?? '{}') as Record<
				string,
				{ section_tipo: string; section_id: unknown }[]
			>
		)[KEY_TIPO]?.[0];
		expect(locator?.section_tipo).toBe(NEW_TIPO);
		expect(Number(locator?.section_id)).toBe(901050 + index + 100);
	}
	await cleanScratch();
});

test('RCX-303: a DRY-RUN walk (rows never change) still advances page by page and ends', async () => {
	await cleanScratch();
	for (let index = 0; index < 5; index++) {
		await seedRow({
			section_id: 901060 + index,
			section_tipo: REF_TIPO,
			relation: {
				[KEY_TIPO]: [{ type: 'dd150', section_tipo: OLD_TIPO, section_id: String(901070 + index) }],
			},
		});
	}
	const pages: number[] = [];
	const recorder = new TransformRecorder(true);
	await rebaseReferencingLocators('matrix_test', OLD_TIPO, NEW_TIPO, 100, recorder, {
		pageSize: 2,
		onPage: (rows) => {
			pages.push(rows);
			// a walk that re-reads its first page never ends: fail it, do not hang
			if (pages.length > 3) throw new Error(`rebase walk did not advance: pages ${pages}`);
		},
	});
	expect(pages).toEqual([2, 2, 1]);
	expect(recorder.counts.rewrite_locator).toBe(5);
	await cleanScratch();
}, 30_000);

// ---------------------------------------------------------------------------
// W9 review S2-1 — a save that commits between the page read and the write-back survives
// ---------------------------------------------------------------------------

test('S2-1: an executing walk locks its page — a concurrent save to the same column is never overwritten', async () => {
	await cleanScratch();
	const id = await seedRow({
		section_id: 901090,
		section_tipo: REF_TIPO,
		relation: {
			[KEY_TIPO]: [{ type: 'dd150', section_tipo: OLD_TIPO, section_id: '901091' }],
		},
	});
	// The concurrent "save": another connection (outside the walk's transaction)
	// writes a sibling key of the SAME column, atomically, as a live save would.
	let save: Promise<unknown> | null = null;
	const recorder = new TransformRecorder(false);
	await withTransaction(async () => {
		await rebaseReferencingLocators('matrix_test', OLD_TIPO, NEW_TIPO, 100, recorder, {
			onPage: async (rows) => {
				// the FIRST non-empty page only (no early return: gate_vacuity census)
				if (rows > 0 && save === null) {
					save = runDetachedFromTransaction(() =>
						sql.unsafe(
							`UPDATE matrix_test SET relation = jsonb_set(relation, '{zztlocsaved}', '["user"]'::jsonb) WHERE id = $1`,
							[id],
						),
					);
					// unlocked, the save COMMITS here — and the write-back below then
					// overwrites it; locked, it WAITS on the walk's backend until its
					// COMMIT. Decided on observed state, never a timer (review3 #17):
					// the save settled, or its backend is blocked by the walk's pid.
					let settled = false;
					save.then(
						() => {
							settled = true;
						},
						() => {
							settled = true;
						},
					);
					const walkPid = (
						(await sql.unsafe('SELECT pg_backend_pid() AS pid', [])) as { pid: number }[]
					)[0]?.pid;
					const deadline = Date.now() + 10_000;
					for (;;) {
						const [blocked] = (await sql.unsafe(
							`SELECT count(*)::int AS waiting FROM pg_stat_activity
							  WHERE $1 = ANY(pg_blocking_pids(pid))`,
							[walkPid],
						)) as { waiting: number }[];
						if (settled || (blocked?.waiting ?? 0) > 0) break;
						if (Date.now() > deadline)
							throw new Error('within 10 s the save neither committed nor waited on the walk');
						await Bun.sleep(20);
					}
				}
			},
		});
	});
	expect(save).not.toBeNull();
	await save;
	const relation = JSON.parse((await readRow(id)).relation ?? '{}') as Record<
		string,
		{ section_tipo: string; section_id: unknown }[] | string[]
	>;
	expect(relation.zztlocsaved).toEqual(['user']);
	const locator = relation[KEY_TIPO]?.[0] as { section_tipo: string; section_id: unknown };
	expect(locator.section_tipo).toBe(NEW_TIPO);
	expect(Number(locator.section_id)).toBe(901091 + 100);
	await cleanScratch();
}, 30_000);

test('W9 review3 #20: an EXECUTE with no acting principal is refused before any write; a dry run needs none', async () => {
	await cleanScratch();
	await setCounter(NEW_TIPO, BASE);
	const id = await seedRow({
		section_id: 901095,
		section_tipo: OLD_TIPO,
		data: { [KEY_TIPO]: ['x'] },
	});
	try {
		const dry = new TransformRecorder(true);
		await executeChangesInLocatorsUnscoped([moveItem()], dry);
		// FLOOR: the dry run saw the row it would move
		expect(dry.sample).toContainEqual(expect.objectContaining({ op: 'update', target: OLD_TIPO }));
		await expect(
			executeChangesInLocatorsUnscoped([moveItem()], new TransformRecorder(false)),
		).rejects.toMatchObject({
			code: 'update.refused',
			coordinates: { rule: 'move_locator_no_principal' },
		});
		const row = await readRow(id);
		expect(row.section_tipo).toBe(OLD_TIPO);
		expect(row.section_id).toBe(901095);
	} finally {
		await cleanScratch();
	}
}, 60_000);

// ---------------------------------------------------------------------------
// RCY-077 — a concurrent delete never ends the primary walk early
// ---------------------------------------------------------------------------

/** Wait (observed state, never a timer) until some backend is blocked by `pid`. */
async function waitBlockedBy(pid: number, settled: () => boolean): Promise<void> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const [blocked] = (await sql.unsafe(
			`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`,
			[pid],
		)) as { waiting: number }[];
		if (settled() || (blocked?.waiting ?? 0) > 0) return;
		if (Date.now() > deadline) throw new Error('within 10 s the walk neither ended nor waited');
		await Bun.sleep(20);
	}
}

test('RCY-077: a page row deleted under the walk is skipped and the page refilled — every other row moves', async () => {
	await cleanScratch();
	const ids: number[] = [];
	for (let index = 0; index < 5; index++) {
		ids.push(
			await seedRow({
				section_id: 901100 + index,
				section_tipo: OLD_TIPO,
				data: { [KEY_TIPO]: [`row ${index}`] },
			}),
		);
	}
	// Connection 2: deletes the SECOND row of the first page and holds its lock.
	let release: () => void = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let deleterPid = 0;
	let deleted: () => void = () => {};
	const deleting = new Promise<void>((resolve) => {
		deleted = resolve;
	});
	const deleter = runDetachedFromTransaction(() =>
		withTransaction(async () => {
			const [own] = (await sql.unsafe('SELECT pg_backend_pid() AS pid', [])) as { pid: number }[];
			deleterPid = Number(own?.pid);
			await sql.unsafe('DELETE FROM matrix_test WHERE id = $1', [ids[1]]);
			deleted();
			await held;
		}),
	);
	try {
		await deleting;
		const movedIds: number[] = [];
		const pages: number[] = [];
		let done = false;
		const move = runDetachedFromTransaction(() =>
			withTransaction(() =>
				movePrimaryRows(
					'matrix_test',
					{ oldTipo: OLD_TIPO, newTipo: NEW_TIPO, base: 100 },
					movedIds,
					{ pageSize: 2, onPage: (rows) => void pages.push(rows) },
				),
			),
		).finally(() => {
			done = true;
		});
		// the walk's first page waits on the deleted row's lock — then the delete commits
		await waitBlockedBy(deleterPid, () => done);
		release();
		await deleter;
		const moved = await move;
		expect(moved).toBe(4);
		// nothing of the old section is left behind: the walk did not stop on the thinned page
		expect(await readSection(OLD_TIPO)).toEqual([]);
		expect((await readSection(NEW_TIPO)).map((row) => row.section_id)).toEqual([
			901200, 901202, 901203, 901204,
		]);
		expect(movedIds.sort()).toEqual([901200, 901202, 901203, 901204]);
		// the walk ended on an EMPTY page, not on a short one
		expect(pages.at(-1)).toBe(0);
	} finally {
		release();
		await deleter.catch(() => {});
		await cleanScratch();
	}
}, 60_000);

test(
	'RCY-077: the FILE refuses a section left partly unmoved — move_locator_incomplete, no rebase, everything rolled back',
	async () => {
		await cleanScratch();
		const ids: number[] = [];
		for (let index = 0; index < 3; index++) {
			ids.push(
				await seedRow({
					section_id: 901130 + index,
					section_tipo: OLD_TIPO,
					data: { [KEY_TIPO]: ['row'] },
				}),
			);
		}
		const refId = await seedRow({
			section_id: 901139,
			section_tipo: REF_TIPO,
			relation: {
				[KEY_TIPO]: [
					{
						type: 'dd151',
						section_tipo: OLD_TIPO,
						section_id: 901130,
						from_component_tipo: KEY_TIPO,
					},
				],
			},
		});
		const refBefore = (await readRow(refId)).relation;
		const recorder = new TransformRecorder(false);
		let planted = false;
		try {
			await expect(
				withTransaction(() =>
					executeChangesInLocators([moveItem()], recorder, {
						onPrimaryPage: async (rows) => {
							// after the first page that moved rows, one MOVED row is back in the old
							// section below the walk's keyset: a row the walk can no longer move
							if (!planted && rows > 0) {
								planted = true;
								await sql.unsafe('UPDATE matrix_test SET section_tipo = $1 WHERE id = $2', [
									OLD_TIPO,
									ids[0],
								]);
							}
						},
					}),
				),
			).rejects.toMatchObject({
				code: 'update.refused',
				coordinates: { rule: 'move_locator_incomplete', table: 'matrix_test', remaining: 1 },
			});
			expect(planted, 'FLOOR: the walk moved a page').toBe(true);
			// refused BEFORE step 2: no locator was rebased, no counter advanced
			expect(recorder.counts.rewrite_locator ?? 0).toBe(0);
			expect(recorder.counts.advance_counter ?? 0).toBe(0);
			// and the file rolled back: every row where it was, the reference untouched
			expect((await readSection(OLD_TIPO)).map((row) => row.section_id)).toEqual([
				901130, 901131, 901132,
			]);
			expect(await readSection(NEW_TIPO)).toEqual([]);
			expect((await readRow(refId)).relation).toBe(refBefore);
		} finally {
			await cleanScratch();
		}
	},
	RUN_TIMEOUT,
);

test(
	'RCY-077: a create of the SOURCE section waits for the move — the counter fence, materialized when the section has no counter row',
	async () => {
		await cleanScratch();
		await seedRow({ section_id: 901140, section_tipo: OLD_TIPO, data: { [KEY_TIPO]: ['row'] } });
		// FLOOR (review C16): rows that never went through the allocator — no counter row to lock
		expect(await counterValue(OLD_TIPO)).toBeNull();
		const aborted = new Error('zz abort after the fence probe');
		let creator: Promise<void> | null = null;
		let creatorDone = false;
		let blockedWhileMoving = false;
		try {
			await expect(
				withTransaction(() =>
					executeChangesInLocators([moveItem()], new TransformRecorder(false), {
						onPrimaryPage: async () => {
							if (creator !== null) return;
							const [own] = (await sql.unsafe('SELECT pg_backend_pid() AS pid', [])) as {
								pid: number;
							}[];
							// connection 2: a counter-allocated create of the section being moved
							creator = runDetachedFromTransaction(async () => {
								await insertMatrixRecordWithCounter('matrix_test', OLD_TIPO, {
									data: { [KEY_TIPO]: ['born during the move'] },
								});
							}).finally(() => {
								creatorDone = true;
							});
							await waitBlockedBy(Number(own?.pid), () => creatorDone);
							blockedWhileMoving = !creatorDone;
							throw aborted;
						},
					}),
				),
			).rejects.toBe(aborted);
			await creator;
			expect(
				blockedWhileMoving,
				'a create of the source section committed while it moved — the fence locked nothing, so the walk could pass its row',
			).toBe(true);
		} finally {
			await (creator as Promise<void> | null)?.catch(() => {});
			await cleanScratch();
		}
	},
	RUN_TIMEOUT,
);

test(
	'RCZ-293: a section moved within a _dd table advances matrix_counter_dd — the counter that governs it — and writes no matrix_counter row',
	async () => {
		await cleanScratch();
		const dropDd = async (): Promise<void> => {
			await sql.unsafe(`DELETE FROM matrix_dd WHERE section_tipo LIKE 'zztloc%'`, []);
			await sql.unsafe(`DELETE FROM matrix_counter_dd WHERE tipo LIKE 'zztloc%'`, []);
		};
		await dropDd();
		// the source lives in matrix_dd (a dd-family section); its destination's counter
		// is matrix_counter_dd's, standing at 500
		await sql.unsafe(
			`INSERT INTO matrix_dd (section_id, section_tipo, data) VALUES (901170, $1, $2::text::jsonb)`,
			[OLD_TIPO, JSON.stringify({ [KEY_TIPO]: ['dd row'] })],
		);
		await sql.unsafe('INSERT INTO matrix_counter_dd (tipo, value) VALUES ($1, 500)', [NEW_TIPO]);
		const ddCounter = async (): Promise<number | null> => {
			const rows = (await sql.unsafe('SELECT value FROM matrix_counter_dd WHERE tipo = $1', [
				NEW_TIPO,
			])) as { value: number }[];
			return rows.length === 0 ? null : Number(rows[0]?.value);
		};
		try {
			const recorder = new TransformRecorder(false);
			await withTransaction(() => executeChangesInLocators([moveItem()], recorder));
			expect(recorder.errors).toEqual([]);
			const moved = (await sql.unsafe('SELECT section_id FROM matrix_dd WHERE section_tipo = $1', [
				NEW_TIPO,
			])) as { section_id: number }[];
			// FLOOR: the record moved, offset by the governing counter
			expect(moved.map((row) => Number(row.section_id))).toEqual([901170 + 500]);
			expect(await ddCounter(), 'matrix_counter_dd left below the moved range').toBe(901170 + 500);
			expect(await counterValue(NEW_TIPO), 'a stray matrix_counter row').toBeNull();
		} finally {
			await dropDd();
			await cleanScratch();
		}
	},
	RUN_TIMEOUT,
);

test(
	'C8 review (43eab97cfe sibling): the move base is the DESTINATION counter FLOOR — a record never lands on a dead destination id',
	async () => {
		await cleanScratch();
		// The destination has NO counter row but Time Machine history up to 901160 (a record
		// deleted there, seeded past the allocator): the raw counter said base 0, so the source
		// row 901160 landed ON that dead id and inherited its history (P0-14).
		await seedRow({ section_id: 901160, section_tipo: OLD_TIPO, data: { [KEY_TIPO]: ['row'] } });
		await seedTmRow(901160, NEW_TIPO, KEY_TIPO);
		expect(await counterValue(NEW_TIPO)).toBeNull();
		try {
			// dry run: reads the floor, writes no counter row
			await withTransaction(() =>
				executeChangesInLocators([moveItem()], new TransformRecorder(true)),
			);
			expect(await counterValue(NEW_TIPO)).toBeNull();
			await withTransaction(() =>
				executeChangesInLocators([moveItem()], new TransformRecorder(false)),
			);
			const moved = await readSection(NEW_TIPO);
			expect(moved.map((row) => row.section_id)).toEqual([901160 + 901160]);
			// the counter stands at the consumed top (D1), never below the floor
			expect(await counterValue(NEW_TIPO)).toBe(901160 + 901160);
		} finally {
			await cleanScratch();
		}
	},
	RUN_TIMEOUT,
);

// ---------------------------------------------------------------------------
// The address carriers (address_carriers.ts): RDA-069, 070, 083, 020
// ---------------------------------------------------------------------------

/** Insert one row with a `misc` column (the access stores live there). */
async function seedMisc(sectionId: number, misc: unknown): Promise<number> {
	const id = await seedRow({ section_id: sectionId, section_tipo: REF_TIPO });
	await sql.unsafe('UPDATE matrix_test SET misc = $2::text::jsonb WHERE id = $1', [
		id,
		JSON.stringify(misc),
	]);
	return id;
}

async function miscOf(id: number): Promise<Record<string, unknown[]>> {
	const rows = (await sql.unsafe('SELECT misc::text AS misc FROM matrix_test WHERE id = $1', [
		id,
	])) as { misc: string }[];
	return JSON.parse(rows[0]?.misc ?? 'null');
}

test(
	'RDA-069/070/083: a section move carries the deleted-record history, the text marks, the grants and the record lists',
	async () => {
		await cleanScratch();
		await setCounter(NEW_TIPO, BASE);
		await seedRow({ section_id: 901201, section_tipo: OLD_TIPO, data: { [KEY_TIPO]: ['row'] } });
		// 069: a record deleted BEFORE the move — its snapshot row is about the section itself
		const snapshotRow = await seedTmRow(901202, OLD_TIPO, OLD_TIPO);
		const valueRow = await seedTmRow(901202, OLD_TIPO, KEY_TIPO);
		// 070: a person mark of the moved section, one of another, one that cannot be read
		const mark = (tipo: string, id: string) =>
			`[person-a-1-Ana-data:{'section_tipo':'${tipo}','section_id':'${id}','component_tipo':'${KEY_TIPO}'}:data]`;
		const text = (moved: string, id: string) =>
			`<p>${mark(moved, id)} said "yes" ${mark(OTHER_TIPO, '901201')}</p>`;
		const refId = await seedRow({
			section_id: 901209,
			section_tipo: REF_TIPO,
			string: { [KEY_TIPO]: [{ id: 1, lang: 'lg-eng', value: text(OLD_TIPO, '901201') }] },
		});
		const markHistory = await seedTmRow(901209, REF_TIPO, KEY_TIPO);
		await sql.unsafe('UPDATE matrix_time_machine SET data = $2::text::jsonb WHERE id = $1', [
			markHistory,
			JSON.stringify([{ id: 1, lang: 'lg-eng', value: text(OLD_TIPO, '901201') }]),
		]);
		// 083: a profile that already grants the destination, one that does not; a user limited
		// to two records of the moved section and one of the destination
		const grant = (tipo: string, section: string, value: number, id: number) => ({
			id,
			tipo,
			section_tipo: section,
			value,
		});
		const granted = [
			grant(NEW_TIPO, NEW_TIPO, 1, 1),
			grant(OLD_TIPO, OLD_TIPO, 3, 2),
			grant(KEY_TIPO, OLD_TIPO, 2, 3),
		];
		const holder = await seedMisc(901210, { dd774: granted });
		const free = await seedMisc(901211, { dd774: granted.slice(1) });
		const limited = await seedMisc(901212, {
			dd478: [
				{ id: 1, tipo: OLD_TIPO, value: [901201, '901202'] },
				{ id: 2, tipo: NEW_TIPO, value: [7] },
				{ id: 3, tipo: OTHER_TIPO, value: [901201] },
			],
		});
		const recorder = new TransformRecorder(false);
		try {
			await withTransaction(() => executeChangesInLocators([moveItem()], recorder));
			expect(recorder.errors).toEqual([]);

			const tm = (await sql.unsafe(
				'SELECT id::int AS id, section_tipo, section_id::int AS section_id, tipo FROM matrix_time_machine WHERE id IN ($1, $2) ORDER BY id',
				[snapshotRow, valueRow],
			)) as unknown[];
			expect([...tm]).toEqual([
				{ id: snapshotRow, section_tipo: NEW_TIPO, section_id: 901702, tipo: NEW_TIPO },
				{ id: valueRow, section_tipo: NEW_TIPO, section_id: 901702, tipo: KEY_TIPO },
			]);

			const moved = [{ id: 1, lang: 'lg-eng', value: text(NEW_TIPO, '901701') }];
			expect(JSON.parse((await readRow(refId)).string ?? 'null')).toEqual({ [KEY_TIPO]: moved });
			const [history] = (await sql.unsafe(
				'SELECT data::text AS data FROM matrix_time_machine WHERE id = $1',
				[markHistory],
			)) as { data: string }[];
			expect(JSON.parse(history?.data ?? 'null')).toEqual(moved);

			// what the profile grants at the destination is untouched; the rest stays, inert
			expect(await miscOf(holder)).toEqual({ dd774: granted });
			expect(await miscOf(free)).toEqual({
				dd774: [grant(NEW_TIPO, NEW_TIPO, 3, 2), grant(KEY_TIPO, NEW_TIPO, 2, 3)],
			});
			expect(recorder.counts.grant_not_carried).toBe(1);
			// the same records, at their new ids, joined to the list the user had there
			expect((await miscOf(limited)).dd478).toEqual([
				{ id: 1, tipo: NEW_TIPO, value: [901701, 901702, 7] },
				{ id: 3, tipo: OTHER_TIPO, value: [901201] },
			]);
		} finally {
			await cleanScratch();
		}
	},
	RUN_TIMEOUT,
);

const MEDIA_SITUATION = situation({
	tld: 'zztlocf',
	name: 'move_locator media',
	nodes: [
		{ tipo: 'zztlocf1', parent: 'test1', model: 'section', term: { 'lg-eng': 'from' } },
		{ tipo: 'zztlocf2', parent: 'test1', model: 'section', term: { 'lg-eng': 'to' } },
		{
			tipo: 'zztlocf3',
			parent: 'zztlocf2',
			model: 'component_image',
			term: { 'lg-eng': 'image' },
			properties: { max_items_folder: 1000 },
		},
	],
});
const FROM = 'zztlocf3_zztlocf1_5';
const TO = 'zztlocf3_zztlocf2_1005';

/** The files of the media situation: old path → content. */
const MEDIA_FILES: Record<string, string> = {
	[`/image/original/0/${FROM}.tif`]: 'master',
	[`/image/1.5MB/0/${FROM}.jpg`]: 'derivative',
	[`/image/svg/0/${FROM}.svg`]: `<svg><g id="raster"><image xlink:href="/dedalo/${config.mediaDir}/image/1.5MB/0/${FROM}.jpg"/></g><g id="layer"/></svg>`,
	[`/image/original/0/deleted/${FROM}_deleted_2026-01-02_1010_fzztlocf1_5.tif`]: 'older master',
};
/** …and where each one must be. */
const MEDIA_MOVED: Record<string, string> = {
	[`/image/original/1000/${TO}.tif`]: 'master',
	[`/image/1.5MB/1000/${TO}.jpg`]: 'derivative',
	[`/image/svg/1000/${TO}.svg`]: `<svg><g id="raster"><image xlink:href="/dedalo/${config.mediaDir}/image/1.5MB/1000/${TO}.jpg"/></g><g id="layer"/></svg>`,
	[`/image/original/1000/deleted/${TO}_deleted_2026-01-02_1010_fzztlocf2_1005.tif`]: 'older master',
};

/** Every scratch file of the suite's image tree, path → content. */
function scratchMedia(): Record<string, string> {
	const root = requireMediaRoot();
	const found: Record<string, string> = {};
	for (const entry of readdirSync(join(root, 'image'), { recursive: true, withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.startsWith('zztlocf')) continue;
		const path = join(entry.parentPath, entry.name);
		found[path.slice(root.length)] = readFileSync(path, 'utf8');
	}
	return found;
}

function dropScratchMedia(): void {
	for (const path of Object.keys(scratchMedia())) unlinkSync(`${requireMediaRoot()}${path}`);
}

function seedMedia(files: Record<string, string>): void {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(`${requireMediaRoot()}${path}`), { recursive: true });
		writeFileSync(`${requireMediaRoot()}${path}`, content);
	}
}

/** The record's stored item at `stem` in `bucket`. */
function mediaItem(stem: string, bucket: number) {
	return {
		id: 1,
		original_normalized_name: `${stem}.tif`,
		files_info: [
			{
				quality: 'original',
				file_exist: true,
				file_name: `${stem}.tif`,
				file_path: `/image/original/${bucket}/${stem}.tif`,
				extension: 'tif',
			},
		],
	};
}

test(
	'RDA-610: an indexation follows its moved TOP record, live and in Time Machine',
	async () => {
		await cleanScratch();
		await setCounter('zztloctop2', 100);
		// the interview moves; the audiovisual record that holds the tag does not
		const index = {
			type: 'dd96',
			tag_id: '58',
			section_tipo: REF_TIPO,
			section_id: 901009,
			section_top_tipo: 'zztloctop1',
			section_top_id: '7',
		};
		await seedRow({ section_id: 7, section_tipo: 'zztloctop1' });
		const holder = await seedRow({
			section_id: 901010,
			section_tipo: OTHER_TIPO,
			relation: { [KEY_TIPO]: [index] },
		});
		const history = await seedTmRow(901010, OTHER_TIPO, KEY_TIPO);
		await sql.unsafe('UPDATE matrix_time_machine SET data = $2::text::jsonb WHERE id = $1', [
			history,
			JSON.stringify([index]),
		]);
		try {
			const item = { old: 'zztloctop1', new: 'zztloctop2', type: 'section', perform: [] };
			const recorder = new TransformRecorder(false);
			await executeChangesInLocators([item], recorder);
			expect(recorder.errors).toEqual([]);
			expect((await readSection('zztloctop2')).map((row) => row.section_id)).toEqual([107]);
			const moved = [{ ...index, section_top_tipo: 'zztloctop2', section_top_id: '107' }];
			expect(JSON.parse((await readRow(holder)).relation ?? 'null')).toEqual({ [KEY_TIPO]: moved });
			const [row] = (await sql.unsafe(
				'SELECT data::text AS data FROM matrix_time_machine WHERE id = $1',
				[history],
			)) as { data: string }[];
			expect(JSON.parse(row?.data ?? 'null')).toEqual(moved);
		} finally {
			await cleanScratch();
		}
	},
	RUN_TIMEOUT,
);

describe('RDA-020: the media files follow their record', () => {
	const item = { old: 'zztlocf1', new: 'zztlocf2', type: 'section', perform: [] };
	const seed = async (): Promise<void> => {
		await cleanScratch();
		dropScratchMedia();
		await sql.unsafe(`DELETE FROM matrix_pending_task WHERE misc::text LIKE '%zztlocf%'`, []);
		await setCounter('zztlocf2', 1000);
		seedMedia(MEDIA_FILES);
		const id = await seedRow({ section_id: 5, section_tipo: 'zztlocf1' });
		await sql.unsafe('UPDATE matrix_test SET media = $2::text::jsonb WHERE id = $1', [
			id,
			JSON.stringify({ zztlocf3: [mediaItem(FROM, 0)] }),
		]);
		const history = await seedTmRow(5, 'zztlocf1', 'zztlocf3');
		await sql.unsafe('UPDATE matrix_time_machine SET data = $2::text::jsonb WHERE id = $1', [
			history,
			JSON.stringify([mediaItem(FROM, 0)]),
		]);
	};
	const storedMedia = async (): Promise<{ record: unknown; history: unknown }> => {
		const [row] = (await sql.unsafe(
			`SELECT (SELECT media->'zztlocf3'->0 FROM matrix_test WHERE section_tipo LIKE 'zztlocf%')::text AS record,
			        (SELECT data->0 FROM matrix_time_machine WHERE section_tipo LIKE 'zztlocf%')::text AS history`,
			[],
		)) as { record: string; history: string }[];
		return {
			record: JSON.parse(row?.record ?? 'null'),
			history: JSON.parse(row?.history ?? 'null'),
		};
	};

	beforeAll(async () => {
		await ensureSituation(MEDIA_SITUATION);
	}, 60_000);
	afterAll(async () => {
		dropScratchMedia();
		await cleanScratch();
		expect(await dropSituation(MEDIA_SITUATION), 'zztlocf residue after drop').toBe(0);
	}, 60_000);

	test(
		'a dry run plans every rename and touches nothing; the run renames, refolders and repoints them all',
		async () => {
			await seed();
			const dry = new TransformRecorder(true);
			await executeChangesInLocators([item], dry);
			expect(dry.counts.rename_media_file).toBe(Object.keys(MEDIA_FILES).length);
			expect(scratchMedia()).toEqual(MEDIA_FILES);

			const recorder = new TransformRecorder(false);
			await withTransaction(async () => {
				await executeChangesInLocators([item], recorder);
				// nothing on disk before the COMMIT: the plan waits as a Pending task
				expect(scratchMedia()).toEqual(MEDIA_FILES);
				expect(await pendingMediaMoves()).toBe(1);
			});
			expect(recorder.errors).toEqual([]);
			expect(scratchMedia()).toEqual(MEDIA_MOVED);
			expect(await pendingMediaMoves()).toBe(0);
			const moved = mediaItem(TO, 1000);
			expect(await storedMedia()).toEqual({ record: moved, history: moved });
		},
		RUN_TIMEOUT,
	);

	test(
		'a run that rolls back leaves files and tasks as they were; a taken name refuses the file',
		async () => {
			await seed();
			const stop = new Error('zz stop before the commit');
			await expect(
				withTransaction(async () => {
					await executeChangesInLocators([item], new TransformRecorder(false));
					throw stop;
				}),
			).rejects.toBe(stop);
			expect(scratchMedia()).toEqual(MEDIA_FILES);
			expect(await pendingMediaMoves()).toBe(0);

			const taken = { [`/image/original/1000/${TO}.tif`]: 'another record' };
			seedMedia(taken);
			await expect(
				withTransaction(() => executeChangesInLocators([item], new TransformRecorder(false))),
			).rejects.toMatchObject({
				code: 'update.refused',
				coordinates: { rule: 'media_move_collision' },
			});
			expect(scratchMedia()).toEqual({ ...MEDIA_FILES, ...taken });
			expect((await readSection('zztlocf1')).length).toBe(1);
		},
		RUN_TIMEOUT,
	);

	test(
		'a moved file behind a linked folder refuses the run by name; what the system keeps on a volume does not',
		async () => {
			await seed();
			const bucket = join(requireMediaRoot(), 'image/original/zztlocf_link');
			const volume = mkdtempSync(join(tmpdir(), 'zztlocf-volume-'));
			const lost = join(requireMediaRoot(), 'image/lost+found');
			writeFileSync(join(volume, 'zztlocf9_zztlocf9_1.tif'), 'nobody moves');
			symlinkSync(volume, bucket);
			const run = async (): Promise<void> => {
				const made = !existsSync(lost);
				if (made) mkdirSync(lost, { mode: 0 });
				// a link back into its own folder must not be walked for ever
				symlinkSync(volume, join(volume, 'again'));
				try {
					await withTransaction(() =>
						executeChangesInLocators([item], new TransformRecorder(false)),
					);
				} finally {
					unlinkSync(join(volume, 'again'));
					if (made) rmdirSync(lost);
				}
			};
			try {
				writeFileSync(join(volume, `${FROM}.tif`), 'on another volume');
				await expect(run()).rejects.toMatchObject({
					code: 'update.refused',
					coordinates: { rule: 'media_move_linked' },
				});
				expect(scratchMedia()).toMatchObject(MEDIA_FILES);
				unlinkSync(join(volume, `${FROM}.tif`));
				await run();
				expect(scratchMedia()).toMatchObject(MEDIA_MOVED);
			} finally {
				unlinkSync(bucket);
				rmSync(volume, { recursive: true, force: true });
			}
		},
		RUN_TIMEOUT,
	);

	test('one file that cannot be renamed holds no other back, and its task waits', async () => {
		dropScratchMedia();
		const [first, second] = Object.keys(MEDIA_FILES) as [string, string];
		const [one, two] = Object.keys(MEDIA_MOVED) as [string, string];
		seedMedia({ [first]: 'mine', [second]: 'derivative', [one]: 'another file' });
		await asTransformOperator(() =>
			recordMediaMoves(
				[
					{ from: first, to: one },
					{ from: second, to: two },
				],
				{ sectionTipo: 'zztlocf2', sectionId: 1005 },
				-1,
			),
		);
		const outcome = await drainMediaMoves();
		expect(outcome.renamed).toBe(1);
		expect(outcome.failures.length).toBe(1);
		expect(scratchMedia()).toEqual({ [first]: 'mine', [one]: 'another file', [two]: 'derivative' });
		expect(await pendingMediaMoves()).toBe(1);
		unlinkSync(`${requireMediaRoot()}${one}`);
		expect((await drainMediaMoves()).failures).toEqual([]);
		expect(scratchMedia()).toEqual({ [one]: 'mine', [two]: 'derivative' });
		expect(await pendingMediaMoves()).toBe(0);
		dropScratchMedia();
	});

	test('a process that dies part-way: the next drain finishes, whatever step it reached', async () => {
		dropScratchMedia();
		seedMedia(MEDIA_FILES);
		const [first, second, svg, last] = Object.keys(MEDIA_FILES) as [string, string, string, string];
		const targets = Object.keys(MEDIA_MOVED) as [string, string, string, string];
		const raster = `/dedalo/${config.mediaDir}/image/1.5MB/1000/${TO}.jpg`;
		const root = requireMediaRoot();
		mkdirSync(join(root, 'image/original/1000'), { recursive: true });
		mkdirSync(join(root, 'image/svg/1000'), { recursive: true });
		// died after the new name was taken, before the old one was given up
		linkSync(`${root}${first}`, `${root}${targets[0]}`);
		// died after the rename, before the raster was repointed
		renameSync(`${root}${svg}`, `${root}${targets[2]}`);
		await asTransformOperator(() =>
			recordMediaMoves(
				[
					{ from: first, to: targets[0] },
					{ from: second, to: targets[1] },
					{ from: svg, to: targets[2], raster },
					{ from: last, to: targets[3] },
				],
				{ sectionTipo: 'zztlocf2', sectionId: 1005 },
				-1,
			),
		);
		expect(await drainMediaMoves()).toEqual({ renamed: 4, failures: [] });
		expect(scratchMedia()).toEqual(MEDIA_MOVED);
		expect(await pendingMediaMoves()).toBe(0);
		dropScratchMedia();
	});
});

const PUBLISHED_SITUATION = situation({
	tld: 'zztlocp',
	name: 'moved records with a public copy',
	nodes: [
		{
			tipo: 'zztlocp0',
			parent: 'dd1190',
			model: 'diffusion_domain',
			term: { 'lg-spa': readEnv('DEDALO_DIFFUSION_DOMAIN') ?? '' },
		},
		{ tipo: 'zztlocp1', parent: 'test1', model: 'section', term: { 'lg-eng': 'from' } },
		{ tipo: 'zztlocp2', parent: 'test1', model: 'section', term: { 'lg-eng': 'to' } },
		{
			tipo: 'zztlocp5',
			parent: 'zztlocp0',
			model: 'diffusion_element',
			term: { 'lg-spa': 'zztlocp element' },
			properties: { diffusion: { type: 'sql' } },
		},
		{ tipo: 'zztlocp6', parent: 'zztlocp5', model: 'database', term: { 'lg-spa': 'zztlocp_db' } },
		{
			tipo: 'zztlocp7',
			parent: 'zztlocp6',
			model: 'table',
			term: { 'lg-spa': 'zztlocp_rows' },
			relations: [{ tipo: 'zztlocp1' }],
		},
	],
});

describe('RDA-311: a moved record does not leave its public copy behind', () => {
	const item = { old: 'zztlocp1', new: 'zztlocp2', type: 'section', perform: [] };
	const swept = `relation->'dd1763'->0->>'section_tipo' LIKE 'zztlocp%'`;
	const clean = async (): Promise<void> => {
		await cleanScratch();
		await sql.unsafe(`DELETE FROM "${activityTable()}" WHERE ${swept}`, []);
		await sql.unsafe(`DELETE FROM matrix_activity_diffusion WHERE ${swept}`, []);
	};
	/** The unpublishes on the ledger: address and action (2 = unpublished, 3 = owed). */
	const ledger = async (): Promise<string[]> => {
		const rows = (await sql.unsafe(
			`SELECT concat_ws('/', relation->'dd1763'->0->>'section_tipo', relation->'dd1763'->0->>'section_id',
			                  relation->'dd1767'->0->>'diffusion_action') AS row
			   FROM "${activityTable()}" WHERE ${swept} ORDER BY 1`,
			[],
		)) as { row: string }[];
		return rows.map(({ row }) => row);
	};
	beforeAll(async () => {
		await ensureDiffusionScratchTables();
		await ensureSituation(PUBLISHED_SITUATION);
		await clean();
	}, 60_000);
	afterAll(async () => {
		resetNativeDiffusionSqlDeleteForTests();
		await clean();
		expect(await dropSituation(PUBLISHED_SITUATION), 'zztlocp residue after drop').toBe(0);
	}, 60_000);

	for (const [door, move] of [
		['move_locator', executeChangesInLocators],
		[
			'move_tld',
			(items: unknown, recorder: TransformRecorder) =>
				asTransformOperator(() => executeChangesInTipos(items, recorder)),
		],
	] as const) {
		test(
			`${door}: the old address is withdrawn after the COMMIT; an unreachable tier leaves it owed; a rolled-back file owes nothing`,
			async () => {
				await clean();
				await seedRow({ section_id: 901801, section_tipo: 'zztlocp1' });
				await seedRow({ section_id: 901802, section_tipo: 'zztlocp1' });
				const asked: string[] = [];
				registerNativeDiffusionSqlDelete(async (targets) => {
					for (const target of targets)
						for (const id of target.section_ids) asked.push(`${target.section_tipo}/${id}`);
					return { deleted: targets.map((t) => `${t.database_name}|${t.table_name}`), errors: [] };
				});
				const dry = new TransformRecorder(true);
				await move([item], dry);
				expect(dry.counts.unpublish_old_address).toBe(1);
				expect(await ledger()).toEqual([]);

				const stop = new Error('zz stop before the commit');
				await expect(
					withTransaction(async () => {
						await move([item], new TransformRecorder(false));
						throw stop;
					}),
				).rejects.toBe(stop);
				expect(await ledger()).toEqual([]);

				// an unpublish already owed at the old address, and a published row of its history
				const [owedRow, historyRow] = (await sql.unsafe(
					`INSERT INTO matrix_activity_diffusion (section_id, section_tipo, relation)
					 SELECT (SELECT coalesce(max(section_id), 0) FROM matrix_activity_diffusion) + n, 'dd1758', jsonb_build_object(
					   'dd1763', jsonb_build_array(jsonb_build_object('section_tipo', 'zztlocp1', 'section_id', 901801)),
					   'dd1767', jsonb_build_array(jsonb_build_object('section_tipo', 'dd1774', 'diffusion_action', a)))
					   FROM (VALUES (1, 3), (2, 1)) v(n, a) ORDER BY n
					 RETURNING id`,
					[],
				)) as { id: number | string }[];
				const recorder = new TransformRecorder(false);
				await withTransaction(async () => {
					await move([item], recorder);
					expect(asked, 'nothing is withdrawn before the COMMIT').toEqual([]);
				});
				expect(recorder.errors).toEqual([]);
				expect(asked.sort()).toEqual(['zztlocp1/901801', 'zztlocp1/901802']);
				expect(await ledger()).toEqual(['zztlocp1/901801/2', 'zztlocp1/901802/2']);
				const addressOf = async (id: number | string | undefined) => {
					const [row] = (await sql.unsafe(
						`SELECT relation->'dd1763'->0->>'section_tipo' AS tipo FROM matrix_activity_diffusion WHERE id = $1`,
						[Number(id)],
					)) as { tipo: string }[];
					return row?.tipo;
				};
				expect(await addressOf(owedRow?.id), 'the debt keeps the public address').toBe('zztlocp1');
				expect(await addressOf(historyRow?.id), 'the history follows the record').toBe('zztlocp2');

				await clean();
				resetNativeDiffusionSqlDeleteForTests();
				await seedRow({ section_id: 901803, section_tipo: 'zztlocp1' });
				await withTransaction(() => move([item], new TransformRecorder(false)));
				expect(await ledger()).toEqual(['zztlocp1/901803/3']);
			},
			RUN_TIMEOUT,
		);
	}
});
