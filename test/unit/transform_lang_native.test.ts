/**
 * executeMoveLang — the change_data_lang / lang_to_nolan executor
 * (`src/core/update/transform/lang.ts`, UPDATE_PROCESS Phase 5, WC-025).
 *
 * WHY THIS GATE. The function re-keys one component's data from one language
 * to another across EVERY allowlisted matrix table × every typed JSONB column,
 * plus the matrix_time_machine `lang` column — with Time Machine suppressed by
 * construction (no TM write of its own), so there is NO undo. It had zero test
 * coverage. Everything here is asserted against real Postgres, on a private
 * scratch surface (section_tipo `zzt02s1`, tipos `zzt021..zzt024`, section
 * ids 902000-902999) that no other gate touches.
 *
 * D5 — FIXED 2026-08-09 (WC-2026-08-09-move-lang-collision-refused). Rewriting
 * this paragraph rather than deleting it, because it recorded the defect: when
 * the target language key already held a value, the move OVERWROTE it —
 * `jsonb_set(col #- [tipo,from], [tipo,to], …)` tested only the SOURCE key, so
 * the pre-existing target value was destroyed with no error and no report line,
 * on a write with no Time Machine snapshot to restore from. A row carrying BOTH
 * languages is now REFUSED (both values left in place) and reported through
 * `recorder.error` plus an `op: 'refuse_collision'` delta, identically in dry
 * run and execute. The collision test below pins the refusal.
 *
 * RCX-149 (2026-11-30): seeds are the v7 ITEM ARRAY (`items()` below) — the
 * gate used to seed a v6 lang-keyed object the engine never writes. The TM
 * tail is pinned to the moved addresses, and one case runs on a record the
 * engine's own save path wrote (zzmlang situation).
 *
 * Scratch hygiene: every write is under `section_tipo = 'zzt02s1'` (matrix_test)
 * or `tipo LIKE 'zzt02%'` (matrix_time_machine); `afterAll` deletes both ends and
 * FAILS LOUD if a full allowlist-wide sweep does not come back to zero. No
 * table-global count is ever asserted — the suite DB is shared and concurrent.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { MATRIX_JSONB_COLUMNS, MATRIX_TABLE_ALLOWLIST } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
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
import { executeMoveLang as executeMoveLangUnscoped } from '../../src/core/update/transform/lang.ts';
import { asTransformOperator } from '../helpers/transform_operator.ts';

/** The executor as its job door runs it: under the operator's principal. */
const executeMoveLang = (...args: Parameters<typeof executeMoveLangUnscoped>) =>
	asTransformOperator(() => executeMoveLangUnscoped(...args));

import { TransformRecorder } from '../../src/core/update/transform/report.ts';

const SECTION = 'zzt02s1';
const TIPOS = ['zzt021', 'zzt022', 'zzt023', 'zzt024'] as const;
/** The lang `to_nolan` (and every omitted from_lang) resolves to. */
const DEFAULT_LANG = config.lang.dataLangDefault;
/** Generous: one execute case is 22 tables × 11 columns + the TM tail. */
const SLOW = 180_000;

// --- scratch helpers -------------------------------------------------------

/** Wipe the whole scratch surface (both ends) — used before every seed. */
async function wipeScratch(): Promise<void> {
	await sql.unsafe('DELETE FROM matrix_test WHERE section_tipo = $1', [SECTION]);
	await sql.unsafe(
		"DELETE FROM matrix_time_machine WHERE tipo LIKE 'zzt02%' OR section_tipo = $1",
		[SECTION],
	);
}

/** Seed one matrix_test row; `data` is the per-tipo → per-lang component store. */
async function seedRow(sectionId: number, data: Record<string, unknown>): Promise<void> {
	await sql.unsafe(
		'INSERT INTO matrix_test (section_id, section_tipo, data) VALUES ($1, $2, $3::text::jsonb)',
		[sectionId, SECTION, JSON.stringify(data)],
	);
}

/**
 * The v7 item array (`[{id, lang, value}]`, docs/core/data_model) for a
 * lang → values map: the n-th value of every lang shares id n (translations
 * share their id by design), positions follow the map's key order. THE shape
 * the engine writes (RCX-149: this gate used to seed a v6 lang-keyed object
 * the engine never writes, and so proved the SQL against a fiction).
 */
function items(byLang: Record<string, unknown[]>): { id: number; lang: string; value: unknown }[] {
	return Object.entries(byLang).flatMap(([lang, values]) =>
		values.map((value, index) => ({ id: index + 1, lang, value })),
	);
}

/** Seed one matrix_time_machine row carrying (tipo, lang) and its items. Returns its id. */
async function seedTmRow(
	sectionId: number,
	tipo: string,
	lang: string,
	data: unknown = items({ [lang]: ['history'] }),
): Promise<number> {
	const rows = (await sql.unsafe(
		`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
		 VALUES ($1, $2, $3, $4, '2026-08-08 10:00:00', -1, $5::text::jsonb) RETURNING id`,
		[sectionId, SECTION, tipo, lang, JSON.stringify(data)],
	)) as { id: number }[];
	const id = rows[0]?.id;
	if (id === undefined) throw new Error('TM seed failed — no id returned');
	return id;
}

/** Read the raw jsonb text of `data` for one scratch row (byte-level compare). */
async function readDataText(sectionId: number): Promise<string> {
	const rows = (await sql.unsafe(
		'SELECT data::text AS t FROM matrix_test WHERE section_tipo = $1 AND section_id = $2',
		[SECTION, sectionId],
	)) as { t: string }[];
	const text = rows[0]?.t;
	// A missing row is a broken fixture (or a DB outage) — fail, never skip.
	if (text === undefined || text === null)
		throw new Error(`scratch row ${SECTION}/${sectionId} is missing or has null data`);
	return text;
}

async function readData(sectionId: number): Promise<Record<string, unknown>> {
	return JSON.parse(await readDataText(sectionId)) as Record<string, unknown>;
}

async function readTmData(tmId: number): Promise<unknown> {
	const rows = (await sql.unsafe('SELECT data FROM matrix_time_machine WHERE id = $1', [tmId])) as {
		data: unknown;
	}[];
	return rows[0]?.data;
}

async function readTmLang(tmId: number): Promise<string> {
	const rows = (await sql.unsafe('SELECT lang FROM matrix_time_machine WHERE id = $1', [tmId])) as {
		lang: string;
	}[];
	const lang = rows[0]?.lang;
	if (lang === undefined) throw new Error(`TM scratch row ${tmId} is missing`);
	return lang;
}

/**
 * Count every row, across the FULL allowlist × every JSONB column, whose
 * `<column> -> tipo` is present — i.e. exactly the surface executeMoveLang
 * sweeps. Used as the pre-flight zero check and the fail-loud cleanup proof.
 * (Scoped to our unique `zzt02*` tipos — never a table-global count.)
 */
async function sweepTipoRowCount(tipo: string): Promise<number> {
	let total = 0;
	for (const table of MATRIX_TABLE_ALLOWLIST) {
		if (table === 'matrix_counter' || table === 'matrix_counter_dd') continue;
		for (const column of MATRIX_JSONB_COLUMNS) {
			const rows = (await sql.unsafe(
				`SELECT count(*)::int AS c FROM "${table}" WHERE "${column}" -> $1 IS NOT NULL`,
				[tipo],
			)) as { c: number }[];
			total += rows[0]?.c ?? 0;
		}
	}
	const tm = (await sql.unsafe(
		'SELECT count(*)::int AS c FROM matrix_time_machine WHERE tipo = $1',
		[tipo],
	)) as { c: number }[];
	return total + (tm[0]?.c ?? 0);
}

beforeAll(async () => {
	// Fixture sanity: the to_nolan cases below depend on the default data lang
	// being a real lang code and NOT the 'lg-fra' decoy they also seed.
	expect(DEFAULT_LANG).toMatch(/^lg-[a-z]{2,}$/);
	expect(DEFAULT_LANG).not.toBe('lg-fra');
	expect(DEFAULT_LANG).not.toBe('lg-nolan');

	await wipeScratch();
	// Pre-flight: the scratch tipos must be absent from the WHOLE sweep surface
	// before any execute case, or a stray row would be rewritten silently.
	for (const tipo of TIPOS) expect(await sweepTipoRowCount(tipo)).toBe(0);
}, SLOW);

afterAll(async () => {
	await wipeScratch();
	// Fail loud if cleanup did not reach zero on BOTH ends.
	for (const tipo of TIPOS) {
		const left = await sweepTipoRowCount(tipo);
		if (left !== 0) throw new Error(`scratch cleanup failed: ${left} row(s) left for ${tipo}`);
	}
	const rows = (await sql.unsafe(
		'SELECT count(*)::int AS c FROM matrix_test WHERE section_tipo = $1',
		[SECTION],
	)) as { c: number }[];
	if ((rows[0]?.c ?? 0) !== 0) throw new Error('scratch cleanup failed: matrix_test rows remain');
}, SLOW);

// --- execute path ----------------------------------------------------------

describe('executeMoveLang — execute', () => {
	test(
		'the relabel is KEYSET-PAGED: every movable row moves, a page at a time',
		async () => {
			await wipeScratch();
			for (let id = 902201; id <= 902205; id += 1) {
				await seedRow(id, { zzt021: items({ 'lg-spa': [`v${id}`] }) });
			}
			const pages: number[] = [];
			const recorder = new TransformRecorder(false);
			await executeMoveLang(
				[{ component_tipo: 'zzt021', from_lang: 'lg-spa', to_lang: 'lg-cat' }],
				recorder,
				{ pageSize: 2, onPage: (rows) => pages.push(rows) },
			);
			expect(recorder.errors).toEqual([]);
			expect(pages.filter((rows) => rows > 0)).toEqual([2, 2, 1]);
			for (let id = 902201; id <= 902205; id += 1) {
				expect((await readData(id)).zzt021).toEqual(items({ 'lg-cat': [`v${id}`] }));
			}
			expect(recorder.sample).toContainEqual({
				op: 'update',
				table: 'matrix_test',
				target: 'data.zzt021',
				detail: 'lang lg-spa→lg-cat (5)',
			});
		},
		SLOW,
	);

	test(
		'a concurrent save holding the row first is WAITED for and kept — the page is relabelled from the locked row (W9 lock-mode follow-up)',
		async () => {
			await wipeScratch();
			await seedRow(902401, { zzt021: items({ 'lg-spa': ['aquí'] }) });
			// another session's save: it holds the row (uncommitted) before the move starts
			const writer = await sql.reserve();
			try {
				await writer.unsafe('BEGIN', []);
				await writer.unsafe(
					`UPDATE matrix_test SET data = jsonb_set(data, '{zzt029}', '["saved"]'::jsonb)
					  WHERE section_tipo = $1 AND section_id = $2`,
					[SECTION, 902401],
				);
				let settled = false;
				const moving = executeMoveLang(
					[{ component_tipo: 'zzt021', from_lang: 'lg-spa', to_lang: 'lg-cat' }],
					new TransformRecorder(false),
				).finally(() => {
					settled = true;
				});
				// commit only once the move is WAITING on the writer's row lock (scoped
				// to the writer's own pid: another lane's wait never satisfies it). No
				// clock: the move walks every matrix table before matrix_test, so how long
				// it takes to get here is the suite database's size, not the property. A
				// move that ENDS without ever waiting did not lock the row — that is the red.
				const pid = (
					(await writer.unsafe('SELECT pg_backend_pid() AS pid', [])) as { pid: number }[]
				)[0]?.pid;
				for (;;) {
					const [row] = (await sql.unsafe(
						`SELECT count(*)::int AS waiting FROM pg_stat_activity
						  WHERE $1 = ANY(pg_blocking_pids(pid))`,
						[pid],
					)) as { waiting: number }[];
					if ((row?.waiting ?? 0) > 0) break;
					if (settled) {
						await moving;
						throw new Error(
							'the move ended without waiting on the writer: it did not lock the row',
						);
					}
					await Bun.sleep(20);
				}
				await writer.unsafe('COMMIT', []);
				await moving;
			} finally {
				writer.release();
			}
			const data = await readData(902401);
			// unlocked, the move computed the page from its snapshot and wrote the save away
			expect(data.zzt029).toEqual(['saved']);
			expect(data.zzt021).toEqual(items({ 'lg-cat': ['aquí'] }));
		},
		SLOW,
	);

	test(
		'a row whose target-lang Time Machine LANE is occupied is refused: data and history left in place',
		async () => {
			await wipeScratch();
			await seedRow(902301, { zzt021: items({ 'lg-spa': ['aquí'] }) });
			const spaTm = await seedTmRow(902301, 'zzt021', 'lg-spa');
			const catTm = await seedTmRow(902301, 'zzt021', 'lg-cat');
			const before = await readDataText(902301);
			const recorder = new TransformRecorder(false);
			await executeMoveLang(
				[{ component_tipo: 'zzt021', from_lang: 'lg-spa', to_lang: 'lg-cat' }],
				recorder,
			);
			expect(recorder.errors).toEqual([
				'move_lang: 1 row(s) in matrix_test.data already have a lg-cat Time Machine history of zzt021 — lg-spa→lg-cat refused there (the histories would interleave), data and history left in place',
			]);
			expect(await readDataText(902301)).toBe(before);
			expect(await readTmLang(spaTm)).toBe('lg-spa');
			expect(await readTmLang(catTm)).toBe('lg-cat');
		},
		SLOW,
	);

	test(
		're-keys ONLY the named tipo/lang; sibling langs and sibling tipos are byte-identical',
		async () => {
			await wipeScratch();
			await seedRow(902001, {
				zzt021: items({ 'lg-spa': ['hola'], 'lg-fra': ['bonjour'] }),
				zzt022: items({ 'lg-spa': ['otro'] }),
			});
			const before = await readData(902001);
			expect(before.zzt021).toEqual(items({ 'lg-spa': ['hola'], 'lg-fra': ['bonjour'] }));

			const recorder = new TransformRecorder(false);
			await executeMoveLang(
				[{ component_tipo: 'zzt021', from_lang: 'lg-spa', to_lang: 'lg-eng' }],
				recorder,
			);

			expect(recorder.errors).toEqual([]);
			const after = await readData(902001);
			// moved: the value travels to the new key, the old key is gone
			expect(after.zzt021).toEqual(items({ 'lg-eng': ['hola'], 'lg-fra': ['bonjour'] }));
			// untouched sibling component in the SAME column of the SAME row
			expect(after.zzt022).toEqual(items({ 'lg-spa': ['otro'] }));
			expect(recorder.counts.update).toBeGreaterThanOrEqual(1);
			expect(recorder.sample).toContainEqual({
				op: 'update',
				table: 'matrix_test',
				target: 'data.zzt021',
				detail: 'lang lg-spa→lg-eng (1)',
			});
		},
		SLOW,
	);

	test(
		'to_nolan wins over from_lang/to_lang: moves <dataLangDefault> → lg-nolan',
		async () => {
			await wipeScratch();
			await seedRow(902002, {
				zzt022: items({ [DEFAULT_LANG]: ['default value'], 'lg-fra': ['bonjour'] }),
			});

			const recorder = new TransformRecorder(false);
			await executeMoveLang(
				[
					{
						component_tipo: 'zzt022',
						to_nolan: true,
						// Both are deliberately present and both must be IGNORED.
						from_lang: 'lg-fra',
						to_lang: 'lg-eng',
					},
				],
				recorder,
			);

			expect(recorder.errors).toEqual([]);
			const after = await readData(902002);
			expect(after.zzt022).toEqual(
				items({
					'lg-nolan': ['default value'],
					'lg-fra': ['bonjour'], // the from_lang decoy is untouched
				}),
			);
			expect(recorder.sample).toContainEqual({
				op: 'update',
				table: 'matrix_test',
				target: 'data.zzt022',
				detail: `lang ${DEFAULT_LANG}→lg-nolan (1)`,
			});
		},
		SLOW,
	);

	test(
		'D5 (FIXED 2026-08-09): a target-lang collision is REFUSED, both values survive',
		async () => {
			await wipeScratch();
			await seedRow(902003, {
				zzt023: items({ 'lg-spa': ['source'], 'lg-eng': ['PRE-EXISTING'] }),
			});

			const recorder = new TransformRecorder(false);
			await executeMoveLang(
				[{ component_tipo: 'zzt023', from_lang: 'lg-spa', to_lang: 'lg-eng' }],
				recorder,
			);

			const after = await readData(902003);
			// D5 FIXED — landing point (a), refusal. Before the fix 'PRE-EXISTING'
			// was gone (jsonb_set overwrote the target key unconditionally) and the
			// loss was silent: no error, and a delta reporting a plain successful
			// update. Both values now stay put, byte-identical…
			expect(after.zzt023).toEqual(items({ 'lg-spa': ['source'], 'lg-eng': ['PRE-EXISTING'] }));
			// …the refusal is NAMED, with the row count…
			expect(recorder.errors).toEqual([
				'move_lang: 1 row(s) in matrix_test.data already carry zzt023 lg-eng — ' +
					'lg-spa→lg-eng refused there, both values left in place',
			]);
			// …and it is a delta, so the report carries it, not just the error list.
			expect(recorder.sample).toContainEqual({
				op: 'refuse_collision',
				table: 'matrix_test',
				target: 'data.zzt023',
				detail: 'lang lg-spa→lg-eng collision (1)',
			});
			// The refused row is NOT also counted as a move.
			expect(recorder.sample).not.toContainEqual({
				op: 'update',
				table: 'matrix_test',
				target: 'data.zzt023',
				detail: 'lang lg-spa→lg-eng (1)',
			});
		},
		SLOW,
	);

	test(
		'D5: refusing is IDEMPOTENT — a second run refuses again, it never eventually overwrites',
		async () => {
			await wipeScratch();
			await seedRow(902014, {
				zzt023: items({ 'lg-spa': ['source'], 'lg-eng': ['PRE-EXISTING'] }),
			});
			const before = await readDataText(902014);

			for (const pass of [1, 2]) {
				const recorder = new TransformRecorder(false);
				await executeMoveLang(
					[{ component_tipo: 'zzt023', from_lang: 'lg-spa', to_lang: 'lg-eng' }],
					recorder,
				);
				expect(recorder.errors.length).toBe(1);
				expect(await readDataText(902014)).toBe(before);
				expect(pass).toBeLessThanOrEqual(2);
			}
		},
		SLOW,
	);

	test(
		'D5: a colliding row does not block a clean sibling row in the same run',
		async () => {
			await wipeScratch();
			await seedRow(902015, { zzt023: items({ 'lg-spa': ['clean'] }) });
			await seedRow(902016, { zzt023: items({ 'lg-spa': ['source'], 'lg-eng': ['KEEP'] }) });

			const recorder = new TransformRecorder(false);
			await executeMoveLang(
				[{ component_tipo: 'zzt023', from_lang: 'lg-spa', to_lang: 'lg-eng' }],
				recorder,
			);

			expect(await readData(902015)).toEqual({ zzt023: items({ 'lg-eng': ['clean'] }) });
			expect(await readData(902016)).toEqual({
				zzt023: items({ 'lg-spa': ['source'], 'lg-eng': ['KEEP'] }),
			});
			expect(recorder.errors.length).toBe(1);
			expect(recorder.sample).toContainEqual({
				op: 'update',
				table: 'matrix_test',
				target: 'data.zzt023',
				detail: 'lang lg-spa→lg-eng (1)',
			});
		},
		SLOW,
	);

	test(
		'D5: the DRY RUN predicts the refusal — the preview matches what the execute does',
		async () => {
			await wipeScratch();
			await seedRow(902017, { zzt023: items({ 'lg-spa': ['clean'] }) });
			await seedRow(902018, { zzt023: items({ 'lg-spa': ['source'], 'lg-eng': ['KEEP'] }) });
			const collidingBefore = await readDataText(902018);

			const recorder = new TransformRecorder(true);
			await executeMoveLang(
				[{ component_tipo: 'zzt023', from_lang: 'lg-spa', to_lang: 'lg-eng' }],
				recorder,
			);

			// An operator's whole safety gate is the preview: a dry run reporting N
			// moves where the execute refuses M of them is a second defect.
			expect(recorder.errors).toEqual([
				'move_lang: 1 row(s) in matrix_test.data already carry zzt023 lg-eng — ' +
					'lg-spa→lg-eng refused there, both values left in place',
			]);
			expect(recorder.counts.refuse_collision).toBe(1);
			expect(recorder.sample).toContainEqual({
				op: 'update',
				table: 'matrix_test',
				target: 'data.zzt023',
				detail: 'lang lg-spa→lg-eng (1)', // the ONE movable row, not two
			});
			expect(await readDataText(902018)).toBe(collidingBefore);
		},
		SLOW,
	);

	test(
		'D5: lg-nolan is guarded identically — an existing lg-nolan value is not overwritten',
		async () => {
			await wipeScratch();
			await seedRow(902019, {
				zzt023: items({ [DEFAULT_LANG]: ['source'], 'lg-nolan': ['PRE-EXISTING'] }),
			});

			const recorder = new TransformRecorder(false);
			await executeMoveLang([{ component_tipo: 'zzt023', to_nolan: true }], recorder);

			expect(await readData(902019)).toEqual({
				zzt023: items({ [DEFAULT_LANG]: ['source'], 'lg-nolan': ['PRE-EXISTING'] }),
			});
			expect(recorder.errors.length).toBe(1);
			expect(recorder.errors[0]).toContain('already carry zzt023 lg-nolan');
		},
		SLOW,
	);

	test(
		'RCX-149: the TM history moves WITH the data — only at moved addresses, row lang AND items',
		async () => {
			await wipeScratch();
			// 902010: data moves → its history moves (row lang + the items inside).
			await seedRow(902010, { zzt024: items({ 'lg-spa': ['hola'], 'lg-fra': ['salut'] }) });
			const movedId = await seedTmRow(902010, 'zzt024', 'lg-spa');
			// Same address, DIFFERENT lang row → its lang stays.
			const otherLangId = await seedTmRow(902010, 'zzt024', 'lg-fra');
			// Same tipo + lang, an address with NO data row: the old tail relabelled
			// it (every TM row of the component) — the RCX-149 corruption.
			const noDataId = await seedTmRow(902011, 'zzt024', 'lg-spa');
			// A COLLIDING row: refused, so its history is not touched either.
			await seedRow(902012, { zzt024: items({ 'lg-spa': ['src'], 'lg-eng': ['KEEP'] }) });
			const collidingId = await seedTmRow(902012, 'zzt024', 'lg-spa');
			// Same address + lang, DIFFERENT tipo → must not move.
			const otherTipoId = await seedTmRow(902010, 'zzt023', 'lg-spa');

			const recorder = new TransformRecorder(false);
			await executeMoveLang(
				[{ component_tipo: 'zzt024', from_lang: 'lg-spa', to_lang: 'lg-eng' }],
				recorder,
			);

			expect(recorder.errors.length).toBe(1); // the 902012 collision
			expect((await readData(902010)).zzt024).toEqual(
				items({ 'lg-eng': ['hola'], 'lg-fra': ['salut'] }),
			);
			expect(await readTmLang(movedId)).toBe('lg-eng');
			expect(await readTmData(movedId)).toEqual(items({ 'lg-eng': ['history'] }));
			expect(await readTmLang(otherLangId)).toBe('lg-fra');
			expect(await readTmData(otherLangId)).toEqual(items({ 'lg-fra': ['history'] }));
			expect(await readTmLang(noDataId)).toBe('lg-spa');
			expect(await readTmData(noDataId)).toEqual(items({ 'lg-spa': ['history'] }));
			expect(await readTmLang(collidingId)).toBe('lg-spa');
			expect(await readTmLang(otherTipoId)).toBe('lg-spa');
			expect(recorder.sample).toContainEqual({
				op: 'update',
				table: 'matrix_time_machine',
				target: 'zzt024',
				detail: 'lang lg-spa→lg-eng (1)',
			});
		},
		SLOW,
	);

	test(
		'RCX-149: no data row carries the lang → NOTHING moves, the history included',
		async () => {
			await wipeScratch();
			const tmId = await seedTmRow(902021, 'zzt024', 'lg-spa');
			for (const dryRun of [true, false]) {
				const recorder = new TransformRecorder(dryRun);
				await executeMoveLang(
					[{ component_tipo: 'zzt024', from_lang: 'lg-spa', to_lang: 'lg-eng' }],
					recorder,
				);
				expect(recorder.counts).toEqual({});
			}
			expect(await readTmLang(tmId)).toBe('lg-spa');
		},
		SLOW,
	);

	test(
		'processes every valid item in the list, and keeps going past an invalid one',
		async () => {
			await wipeScratch();
			await seedRow(902004, {
				zzt021: items({ 'lg-spa': ['uno'] }),
				zzt022: items({ 'lg-spa': ['dos'] }),
			});

			const recorder = new TransformRecorder(false);
			await executeMoveLang(
				[
					{ component_tipo: 'zzt021', from_lang: 'lg-spa', to_lang: 'lg-eng' },
					{ component_tipo: 'NOT A TIPO', from_lang: 'lg-spa', to_lang: 'lg-eng' },
					{ component_tipo: 'zzt022', from_lang: 'lg-spa', to_lang: 'lg-eng' },
				],
				recorder,
			);

			expect(recorder.errors).toEqual(['move_lang: invalid component tipo NOT A TIPO']);
			const after = await readData(902004);
			expect(after.zzt021).toEqual(items({ 'lg-eng': ['uno'] }));
			expect(after.zzt022).toEqual(items({ 'lg-eng': ['dos'] }));
			expect(recorder.counts.update).toBeGreaterThanOrEqual(2);
		},
		SLOW,
	);
});

// --- dry run ---------------------------------------------------------------

describe('executeMoveLang — dry run', () => {
	test(
		'reports the exact deltas and mutates NOTHING (matrix rows and TM tail)',
		async () => {
			await wipeScratch();
			await seedRow(902005, {
				zzt021: items({ 'lg-spa': ['hola'], 'lg-fra': ['bonjour'] }),
			});
			const tmId = await seedTmRow(902005, 'zzt021', 'lg-spa');
			const dataBefore = await readDataText(902005);

			const recorder = new TransformRecorder(true);
			await executeMoveLang(
				[{ component_tipo: 'zzt021', from_lang: 'lg-spa', to_lang: 'lg-eng' }],
				recorder,
			);

			expect(recorder.errors).toEqual([]);
			// byte-identical jsonb, and the TM lang is untouched
			expect(await readDataText(902005)).toBe(dataBefore);
			expect(await readTmLang(tmId)).toBe('lg-spa');
			// …but the report is complete: one data delta + one TM delta.
			expect(recorder.counts).toEqual({ update: 2 });
			expect(recorder.sample).toContainEqual({
				op: 'update',
				table: 'matrix_test',
				target: 'data.zzt021',
				detail: 'lang lg-spa→lg-eng (1)',
			});
			expect(recorder.sample).toContainEqual({
				op: 'update',
				table: 'matrix_time_machine',
				target: 'zzt021',
				detail: 'lang lg-spa→lg-eng (1)',
			});
		},
		SLOW,
	);

	test(
		'records nothing at all when no row carries the tipo/lang',
		async () => {
			await wipeScratch();
			await seedRow(902006, { zzt021: items({ 'lg-fra': ['bonjour'] }) });

			const recorder = new TransformRecorder(true);
			await executeMoveLang(
				[{ component_tipo: 'zzt021', from_lang: 'lg-spa', to_lang: 'lg-eng' }],
				recorder,
			);

			expect(recorder.errors).toEqual([]);
			expect(recorder.counts).toEqual({});
			expect(recorder.sample).toEqual([]);
		},
		SLOW,
	);
});

// --- guards ----------------------------------------------------------------

describe('executeMoveLang — guards', () => {
	test(
		'refuses a malformed component tipo and writes nothing',
		async () => {
			await wipeScratch();
			await seedRow(902007, { zzt021: items({ 'lg-spa': ['hola'] }) });
			const before = await readDataText(902007);

			const recorder = new TransformRecorder(false);
			await executeMoveLang(
				[
					{ component_tipo: 'BAD', from_lang: 'lg-spa', to_lang: 'lg-eng' },
					{ component_tipo: '', from_lang: 'lg-spa', to_lang: 'lg-eng' },
					{ component_tipo: 'zzt021; DROP TABLE matrix_test', from_lang: 'lg-spa' },
					{ from_lang: 'lg-spa' } as never,
				],
				recorder,
			);

			expect(recorder.errors).toEqual([
				'move_lang: invalid component tipo BAD',
				'move_lang: invalid component tipo ',
				'move_lang: invalid component tipo zzt021; DROP TABLE matrix_test',
				'move_lang: invalid component tipo undefined',
			]);
			expect(recorder.counts).toEqual({});
			expect(await readDataText(902007)).toBe(before);
		},
		SLOW,
	);

	test(
		'refuses malformed langs on BOTH ends and writes nothing',
		async () => {
			await wipeScratch();
			await seedRow(902008, { zzt021: items({ 'lg-spa': ['hola'], spa: ['raw'] }) });
			const before = await readDataText(902008);

			const recorder = new TransformRecorder(false);
			await executeMoveLang(
				[
					{ component_tipo: 'zzt021', from_lang: 'spa', to_lang: 'lg-eng' },
					{ component_tipo: 'zzt021', from_lang: 'lg-spa', to_lang: 'en' },
					{ component_tipo: 'zzt021', from_lang: 'LG-SPA', to_lang: 'lg-eng' },
				],
				recorder,
			);

			expect(recorder.errors).toEqual([
				'move_lang: invalid lang spa→lg-eng',
				'move_lang: invalid lang lg-spa→en',
				'move_lang: invalid lang LG-SPA→lg-eng',
			]);
			expect(recorder.counts).toEqual({});
			expect(await readDataText(902008)).toBe(before);
		},
		SLOW,
	);

	test(
		'omitted langs default to <dataLangDefault> → lg-nolan (and lg-nolan is an accepted target)',
		async () => {
			await wipeScratch();
			await seedRow(902009, { zzt021: items({ [DEFAULT_LANG]: ['implicit'] }) });

			const recorder = new TransformRecorder(false);
			// Neither from_lang nor to_lang nor to_nolan: the defaults must apply.
			await executeMoveLang([{ component_tipo: 'zzt021' }], recorder);

			expect(recorder.errors).toEqual([]);
			expect(await readData(902009)).toEqual({ zzt021: items({ 'lg-nolan': ['implicit'] }) });
		},
		SLOW,
	);

	test(
		'W9 review3 #20: an EXECUTE with no acting principal is refused before any write (never stamped -1)',
		async () => {
			await wipeScratch();
			await seedRow(902021, { zzt021: items({ 'lg-spa': ['hola'] }) });
			const before = await readDataText(902021);
			await expect(
				executeMoveLangUnscoped(
					[{ component_tipo: 'zzt021', from_lang: 'lg-spa', to_lang: 'lg-eng' }],
					new TransformRecorder(false),
				),
			).rejects.toMatchObject({
				code: 'update.refused',
				coordinates: { rule: 'move_lang_no_principal' },
			});
			expect(await readDataText(902021)).toBe(before);
			// FLOOR: the same move under the operator lands (the refusal was the principal)
			const recorder = new TransformRecorder(false);
			await executeMoveLang(
				[{ component_tipo: 'zzt021', from_lang: 'lg-spa', to_lang: 'lg-eng' }],
				recorder,
			);
			expect(recorder.errors).toEqual([]);
			expect(await readData(902021)).toEqual({ zzt021: items({ 'lg-eng': ['hola'] }) });
		},
		SLOW,
	);

	test(
		'non-array rawItems are a no-op, never a throw',
		async () => {
			await wipeScratch();
			await seedRow(902020, { zzt021: items({ 'lg-spa': ['hola'] }) });
			const before = await readDataText(902020);

			for (const raw of [null, undefined, {}, 'zzt021', 42]) {
				const recorder = new TransformRecorder(false);
				await executeMoveLang(raw, recorder);
				expect(recorder.errors).toEqual([]);
				expect(recorder.counts).toEqual({});
			}
			expect(await readDataText(902020)).toBe(before);
		},
		SLOW,
	);
});

// --- column reach ----------------------------------------------------------

describe('executeMoveLang — column reach', () => {
	test(
		'sweeps every typed JSONB column, not just `data`',
		async () => {
			await wipeScratch();
			// One row carrying the same tipo/lang in three different typed columns.
			await sql.unsafe(
				`INSERT INTO matrix_test (section_id, section_tipo, data, string, number)
				 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb, $5::text::jsonb)`,
				[
					902030,
					SECTION,
					JSON.stringify({ zzt021: items({ 'lg-spa': ['in data'] }) }),
					JSON.stringify({ zzt021: items({ 'lg-spa': ['in string'] }) }),
					JSON.stringify({ zzt021: items({ 'lg-spa': [7] }) }),
				],
			);

			const recorder = new TransformRecorder(false);
			await executeMoveLang(
				[{ component_tipo: 'zzt021', from_lang: 'lg-spa', to_lang: 'lg-eng' }],
				recorder,
			);

			const rows = (await sql.unsafe(
				'SELECT data, string, number FROM matrix_test WHERE section_tipo = $1 AND section_id = $2',
				[SECTION, 902030],
			)) as { data: unknown; string: unknown; number: unknown }[];
			const row = rows[0];
			if (row === undefined) throw new Error('scratch row 902030 is missing');
			expect(row.data).toEqual({ zzt021: items({ 'lg-eng': ['in data'] }) });
			expect(row.string).toEqual({ zzt021: items({ 'lg-eng': ['in string'] }) });
			expect(row.number).toEqual({ zzt021: items({ 'lg-eng': [7] }) });
			for (const column of ['data', 'string', 'number'])
				expect(recorder.sample).toContainEqual({
					op: 'update',
					table: 'matrix_test',
					target: `${column}.zzt021`,
					detail: 'lang lg-spa→lg-eng (1)',
				});
		},
		SLOW,
	);
});

// --- engine-written records (RCX-149) ---------------------------------------

describe('executeMoveLang — a record the ENGINE wrote (save path), not a hand seed', () => {
	// A scratch section + a translatable text component, materialized through the
	// engine's own write doors: the shape under test is the one the save path
	// writes, and the TM rows are the ones it writes — no fixture can drift from it.
	const ENGINE_SECTION = 'zzmlang1';
	const ENGINE_TEXT = 'zzmlang2';
	const S = situation({
		name: 'move_lang engine-written records',
		tld: 'zzmlang',
		nodes: [
			{ tipo: ENGINE_SECTION, parent: 'test1', model: 'section', term: { 'lg-eng': 'move_lang' } },
			{
				tipo: ENGINE_TEXT,
				parent: ENGINE_SECTION,
				model: 'component_input_text',
				is_translatable: true,
				term: { 'lg-eng': 'Text' },
			},
		],
	});

	afterAll(async () => {
		await dropSituation(S);
	}, SLOW);

	test(
		'data and its Time Machine history move together, items and row lang alike',
		async () => {
			await dropSituation(S);
			await ensureSituation(S);
			const sectionId = await createSectionRecord(ENGINE_SECTION, -1);
			const saved = await saveComponentData({
				componentTipo: ENGINE_TEXT,
				sectionTipo: ENGINE_SECTION,
				sectionId,
				lang: DEFAULT_LANG,
				changedData: [{ action: 'set_data', value: [{ value: 'engine value' }] }] as never,
				userId: -1,
			});
			expect(saved.ok).toBe(true);
			const tmBefore = (await sql.unsafe(
				`SELECT count(*)::int AS c FROM matrix_time_machine
				  WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3 AND lang = $4`,
				[ENGINE_SECTION, sectionId, ENGINE_TEXT, DEFAULT_LANG],
			)) as { c: number }[];
			// anti-vacuity: the save path DID write history in the moved lang
			expect(tmBefore[0]?.c ?? 0).toBeGreaterThan(0);

			const recorder = new TransformRecorder(false);
			await executeMoveLang([{ component_tipo: ENGINE_TEXT, to_nolan: true }], recorder);
			expect(recorder.errors).toEqual([]);

			const stored = (await sql.unsafe(
				`SELECT "string"->$1 AS items FROM matrix_test WHERE section_tipo = $2 AND section_id = $3`,
				[ENGINE_TEXT, ENGINE_SECTION, sectionId],
			)) as { items: { lang: string; value: unknown }[] }[];
			expect(stored[0]?.items.map((item) => [item.lang, item.value])).toEqual([
				['lg-nolan', 'engine value'],
			]);
			const tm = (await sql.unsafe(
				`SELECT lang, data FROM matrix_time_machine
				  WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3`,
				[ENGINE_SECTION, sectionId, ENGINE_TEXT],
			)) as { lang: string; data: unknown }[];
			expect(tm.length).toBe(tmBefore[0]?.c ?? 0);
			for (const row of tm) {
				expect(row.lang).toBe('lg-nolan');
				// floored: the history row IS an item array and holds items (a
				// non-array or an empty one would pass `every` having read nothing)
				expect(Array.isArray(row.data)).toBe(true);
				const langs = (row.data as { lang?: string }[]).map((item) => item.lang);
				expect(langs.length).toBeGreaterThan(0);
				expect(langs.every((lang) => lang === 'lg-nolan')).toBe(true);
			}
		},
		SLOW,
	);

	test(
		'each moved row is a record write: the section-data fan-out and the RAG index event fire for it',
		async () => {
			await dropSituation(S);
			await ensureSituation(S);
			const sectionId = await createSectionRecord(ENGINE_SECTION, -1);
			const saved = await saveComponentData({
				componentTipo: ENGINE_TEXT,
				sectionTipo: ENGINE_SECTION,
				sectionId,
				lang: DEFAULT_LANG,
				changedData: [{ action: 'set_data', value: [{ value: 'cached value' }] }] as never,
				userId: -1,
			});
			expect(saved.ok).toBe(true);
			const notified: string[] = [];
			const indexed: { kind: string; sectionTipo: string; sectionId: number }[] = [];
			// one named listener, unregistered after; the previous RAG hook restored (review3 #16)
			const listener = (tipo: string): void => {
				notified.push(tipo);
			};
			const previousRag = registeredRagRecordHook();
			registerSectionDataListener(listener);
			registerRagRecordHook(async (event) => {
				indexed.push({
					kind: event.kind,
					sectionTipo: event.sectionTipo,
					sectionId: Number(event.sectionId),
				});
			});
			try {
				const recorder = new TransformRecorder(false);
				await executeMoveLang([{ component_tipo: ENGINE_TEXT, to_nolan: true }], recorder);
				expect(recorder.errors).toEqual([]);
			} finally {
				unregisterSectionDataListener(listener);
				registerRagRecordHook(previousRag);
			}
			expect(notified).toContain(ENGINE_SECTION);
			expect(indexed).toContainEqual({ kind: 'index', sectionTipo: ENGINE_SECTION, sectionId });
		},
		SLOW,
	);
});
