/**
 * portalize_data move SELECTION (Tier 3.1) — gates the pure plan layer
 * `collectPortalizeMoves` (src/core/update/transform/portalize_plan.ts),
 * extracted out of `portalizeOne`'s inline loop, plus the REWIRE (the inline
 * loop must be gone), plus ONE db-scratch dry-run through `portalizeOne`
 * itself.
 *
 * THE LOAD-BEARING SEMANTIC. The presence test is `decoded[source_tipo] ===
 * undefined`, NOT truthiness. Step 3 of `portalizeOne` nulls the source key of
 * every collected move, so a truthy test would leave `[]` / `0` / `''` / `null`
 * behind on a record whose source key is then nulled — silent, TM-suppressed
 * data loss. Four cases below pin exactly that.
 *
 * SCRATCH SURFACES (this file's namespace only — other agents write the same DB
 * concurrently): the DRY-RUN and refusal legs use matrix_test rows with
 * section_tipo='test3' and section_id in 941000-941999 and component tipos
 * `zztportsrc1` / `zztporttgt1` (unique to this file, so no other row in test3
 * can contribute a move); the EXECUTED legs (section 9) run on the file's own
 * scratch situation `zztpx` (counter-allocated records, swept, residue 0). No
 * table-global count is asserted anywhere.
 *
 * ------------------------------------------------------------------------
 * STILL UNGATED after this file (stated per the plan's requirement):
 *  - the `getMatrixTableFromTipo(...) === null` guard at portalize.ts:53 (a
 *    zzt* tipo has no ontology node, so the ONLY way to reach the guard is a
 *    section that resolves for one side and not the other — not constructible
 *    on a scratch surface without an ontology write);
 *  - the EXECUTE path is gated in section 9 (RCY-235: the chokepoint for source
 *    and target, the actor, the paging, the walk ceiling) and by
 *    obligation_ledger_native 7h/7i (observer mirrors, the relocation posture);
 *    the TM relocation step's outcome is not asserted here;
 *  - PARTIAL: the four dry-run deltas ARE asserted below, but only for one
 *    scratch row (the delta ORDER and per-op detail strings are pinned; the
 *    multi-row accumulation is not).
 *
 * D6 FIXED 2026-08-09 (WC-2026-08-09-portalize-portal-merge). portalize.ts
 * step 2 used to write `{column:'relation', key:item.portal,
 * value:[portalLocator]}` — an UNCONDITIONAL REPLACE that clobbered any
 * pre-existing portal content on a TM-suppressed (unrecoverable) write. It is
 * now a READ-THEN-MERGE via `planPortalWrite`: absent/null → `[locator]`,
 * array → append UNLESS an equal locator is already there (in which case NO
 * write happens at all, which is what makes a re-run idempotent), anything else
 * → refuse the row untouched. Section 8 below pins the new law; the source
 * assertion in section 5 is flipped to assert the clobber is GONE.
 *
 * Same fix, two companions, also pinned below: `planPortalizeWrites` resolves
 * two moves claiming one (column, target_tipo) FIRST-WINS with the loser left
 * intact on the source (was: last-write-wins, silent loss), and the executor
 * catches a per-row JSON.parse failure instead of aborting the transform.
 */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { MATRIX_JSONB_COLUMNS, type MatrixJsonbColumn } from '../../src/core/db/matrix.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { requireMediaRoot } from '../../src/core/media/path.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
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
import { executePortalize, portalizeOne } from '../../src/core/update/transform/portalize.ts';
import {
	collectPortalizeMoves,
	decodeColumnText,
	planPortalizeWrites,
	planPortalWrite,
	planTmRelocations,
	portalValueRefusal,
} from '../../src/core/update/transform/portalize_plan.ts';
import { TransformRecorder } from '../../src/core/update/transform/report.ts';
import { countActivityRows, sweepRecordActivityRows } from '../helpers/activity_rows.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';
import { asTransformOperator } from '../helpers/transform_operator.ts';

const SRC = 'zztportsrc1';
const TGT = 'zztporttgt1';

/** Build the `::text` column bag the plan layer consumes. */
function cols(
	input: Partial<Record<MatrixJsonbColumn, unknown>>,
): Partial<Record<MatrixJsonbColumn, string | null>> {
	const out: Partial<Record<MatrixJsonbColumn, string | null>> = {};
	for (const [column, value] of Object.entries(input)) {
		out[column as MatrixJsonbColumn] = JSON.stringify(value);
	}
	return out;
}

const MAP = [{ source_tipo: SRC, target_tipo: TGT }];

// ---------------------------------------------------------------------------
// 1. pure: the value is picked from WHICHEVER column carries the source tipo
// ---------------------------------------------------------------------------

test('picks the value from whichever column carries the source tipo', () => {
	for (const column of MATRIX_JSONB_COLUMNS) {
		const moves = collectPortalizeMoves(cols({ [column]: { [SRC]: 'V' } }), MAP);
		expect(moves).toEqual([{ column, sourceTipo: SRC, targetTipo: TGT, value: 'V' }]);
	}
});

test('a tipo absent from every column produces no move', () => {
	const moves = collectPortalizeMoves(cols({ data: { other7: 'x' }, string: {} }), MAP);
	expect(moves).toEqual([]);
});

test('null and absent columns are skipped (no JSON.parse of null)', () => {
	const moves = collectPortalizeMoves({ data: null, string: undefined }, MAP);
	expect(moves).toEqual([]);
});

// ---------------------------------------------------------------------------
// 2. THE SEMANTIC: `=== undefined`, not truthiness
// ---------------------------------------------------------------------------

test('falsy-but-PRESENT values still move: [] / 0 / "" / null / false', () => {
	// NB `[]` is TRUTHY in JS — the discriminating values against a truthy
	// presence test are 0 / '' / null / false. `[]` is kept because an empty
	// relation array is the commonest cleared-component shape.
	const falsy: unknown[] = [[], 0, '', null, false];
	for (const value of falsy) {
		const moves = collectPortalizeMoves(cols({ data: { [SRC]: value } }), MAP);
		expect(moves.length).toBe(1);
		expect(moves[0]?.value).toEqual(value as never);
		expect(moves[0]?.targetTipo).toBe(TGT);
	}
});

test('an explicit undefined-shaped key (absent after JSON round-trip) does NOT move', () => {
	// JSON.stringify drops undefined values, so the key vanishes — the same
	// state the DB would hold. This is the ONE case the presence test rejects.
	const moves = collectPortalizeMoves(cols({ data: { [SRC]: undefined } }), MAP);
	expect(moves).toEqual([]);
});

// ---------------------------------------------------------------------------
// 3. from_component_tipo repointing — relation-like columns only
// ---------------------------------------------------------------------------

test('relation and relation_search array locators are repointed to the target tipo', () => {
	for (const column of ['relation', 'relation_search'] as const) {
		const moves = collectPortalizeMoves(
			cols({
				[column]: {
					[SRC]: [
						{ section_tipo: 'test3', section_id: 1, from_component_tipo: SRC, type: 'dd151' },
					],
				},
			}),
			MAP,
		);
		expect(moves.length).toBe(1);
		expect(moves[0]?.value).toEqual([
			{ section_tipo: 'test3', section_id: 1, from_component_tipo: TGT, type: 'dd151' },
		] as never);
	}
});

test('non-relation columns are NEVER repointed, even when the value looks like a locator', () => {
	const locator = [{ section_tipo: 'test3', section_id: 1, from_component_tipo: SRC }];
	for (const column of MATRIX_JSONB_COLUMNS.filter(
		(c) => c !== 'relation' && c !== 'relation_search',
	)) {
		const moves = collectPortalizeMoves(cols({ [column]: { [SRC]: locator } }), MAP);
		expect(moves[0]?.value).toEqual(locator as never);
	}
});

test('null array elements survive the repoint untouched', () => {
	const moves = collectPortalizeMoves(
		cols({ relation: { [SRC]: [null, { from_component_tipo: SRC }, null] } }),
		MAP,
	);
	expect(moves[0]?.value).toEqual([null, { from_component_tipo: TGT }, null] as never);
});

test('scalar array elements survive the repoint untouched (typeof guard)', () => {
	const moves = collectPortalizeMoves(cols({ relation: { [SRC]: ['a', 7, true] } }), MAP);
	expect(moves[0]?.value).toEqual(['a', 7, true] as never);
});

test('a NON-array payload in a relation column is untouched (Array.isArray guard)', () => {
	const object = { from_component_tipo: SRC, section_id: 9 };
	const moves = collectPortalizeMoves(cols({ relation: { [SRC]: object } }), MAP);
	expect(moves[0]?.value).toEqual(object as never);
	const scalar = collectPortalizeMoves(cols({ relation_search: { [SRC]: 'plain' } }), MAP);
	expect(scalar[0]?.value).toBe('plain');
});

test('repointing does not mutate the decoded input value (fresh objects)', () => {
	const source = { relation: JSON.stringify({ [SRC]: [{ from_component_tipo: SRC }] }) };
	collectPortalizeMoves(source, MAP);
	// the text is the source of truth and must be unchanged
	expect(source.relation).toBe(JSON.stringify({ [SRC]: [{ from_component_tipo: SRC }] }));
});

// ---------------------------------------------------------------------------
// 4. ordering / multiplicity
// ---------------------------------------------------------------------------

test('a tipo present in TWO columns yields 2 moves in MATRIX_JSONB_COLUMNS order', () => {
	// 'string' is declared BEFORE 'misc'; seed them in the reverse order so a
	// naive Object.keys iteration would produce the wrong order.
	const moves = collectPortalizeMoves(cols({ misc: { [SRC]: 'M' }, string: { [SRC]: 'S' } }), MAP);
	expect(moves.map((m) => m.column)).toEqual(['string', 'misc']);
	expect(moves.map((m) => m.value)).toEqual(['S', 'M']);
});

test('components iterate OUTER, columns INNER', () => {
	const moves = collectPortalizeMoves(
		cols({ data: { a1: 'A', b1: 'B' }, string: { a1: 'A2', b1: 'B2' } }),
		[
			{ source_tipo: 'b1', target_tipo: 'b9' },
			{ source_tipo: 'a1', target_tipo: 'a9' },
		],
	);
	expect(moves.map((m) => `${m.sourceTipo}.${m.column}`)).toEqual([
		'b1.data',
		'b1.string',
		'a1.data',
		'a1.string',
	]);
	expect(moves.map((m) => m.targetTipo)).toEqual(['b9', 'b9', 'a9', 'a9']);
});

test('an empty component list yields no moves and never parses a column', () => {
	expect(collectPortalizeMoves(cols({ data: { [SRC]: 'V' } }), [])).toEqual([]);
	// malformed JSON is not even reached when there is nothing to look for
	expect(collectPortalizeMoves({ data: '{not json' }, [])).toEqual([]);
});

test('malformed column JSON THROWS out of the PLAN layer', () => {
	// The plan layer still throws — that contract is unchanged. What changed with
	// D6 (2026-08-09) is the EXECUTOR: it catches per row, reports it and skips
	// that row, so one corrupt column no longer aborts the whole transform
	// mid-write (pinned in section 8 by a source assertion + a dry-run case).
	expect(() => collectPortalizeMoves({ data: '{not json' }, MAP)).toThrow();
});

// ---------------------------------------------------------------------------
// 5. REWIRE: the inline loop is gone and portalizeOne calls the extraction
// ---------------------------------------------------------------------------

const PORTALIZE_SRC = await Bun.file(
	new URL('../../src/core/update/transform/portalize.ts', import.meta.url).pathname,
).text();

test('portalizeOne calls collectPortalizeMoves', () => {
	expect(PORTALIZE_SRC).toContain("from './portalize_plan.ts'");
	expect(PORTALIZE_SRC).toContain('collectPortalizeMoves(');
});

test('the inline move-collection loop is DELETED from portalize.ts', () => {
	// Each marker is a line that existed ONLY inside the old :65-96 loop. If a
	// revert re-inlines it, this fails.
	for (const marker of [
		'decoded[component.source_tipo] === undefined',
		'const decoded = JSON.parse(text)',
		'RELATION_LIKE',
		'from_component_tipo: component.target_tipo',
		'for (const column of MATRIX_JSONB_COLUMNS) {',
	]) {
		expect(PORTALIZE_SRC).not.toContain(marker);
	}
});

test('D6 FIXED 2026-08-09: the unconditional portal REPLACE is gone, read-merge is in', () => {
	// The clobbering write must never come back.
	expect(PORTALIZE_SRC).not.toContain(
		"{ column: 'relation', key: item.portal, value: [portalLocator] }",
	);
	// the existing portal value is read from the row and merged through the plan.
	expect(PORTALIZE_SRC).toContain('existingPortalValue');
	expect(PORTALIZE_SRC).toContain('planPortalWrite(context.existingPortalValue, portalLocator)');
	// and the merged value is what is written.
	expect(PORTALIZE_SRC).toContain('const kept = portalPlan.value.slice(0, -1);');
});

test('D6 FIXED: the row write steps are transaction-wrapped and the parse is guarded', () => {
	expect(PORTALIZE_SRC).toContain('withTransaction(() =>');
	expect(PORTALIZE_SRC).toContain('applyPortalizeRow(');
	// per-row parse guard: a corrupt column skips its row, it does not abort.
	expect(PORTALIZE_SRC).toContain('portalize: unreadable jsonb on');
	// the target/source writes go through the deduped plan, never raw moves.
	expect(PORTALIZE_SRC).toContain('plan.targetWrites');
	expect(PORTALIZE_SRC).toContain('plan.sourceNulls');
	expect(PORTALIZE_SRC).not.toContain('moves.map(');
});

// ---------------------------------------------------------------------------
// 6. executePortalize item validation
// ---------------------------------------------------------------------------

test('executePortalize refuses 3 malformed items; the third names its info', async () => {
	const recorder = new TransformRecorder(true);
	await executePortalize(
		[
			{ source_section: 'BAD TIPO', target_section: 'test3', portal: 'test5', components: [] },
			{ source_section: 'test3', target_section: '', portal: 'test5', components: [] },
			{
				source_section: 'test3',
				target_section: 'test3',
				portal: 'nope',
				components: [],
				info: 'line 7 of move_to_portal.json',
			},
		],
		recorder,
	);
	expect(recorder.errors.length).toBe(3);
	for (const error of recorder.errors) {
		expect(error).toContain('portalize: invalid section/portal tipos');
	}
	expect(recorder.errors[0]).toContain('item'); // no info → the 'item' fallback
	expect(recorder.errors[2]).toContain('line 7 of move_to_portal.json');
	expect(recorder.counts).toEqual({});
});

test('executePortalize on a non-array raw input is a no-op', async () => {
	const recorder = new TransformRecorder(true);
	await executePortalize(null, recorder);
	await executePortalize({ source_section: 'test3' }, recorder);
	expect(recorder.errors).toEqual([]);
	expect(recorder.counts).toEqual({});
});

// ---------------------------------------------------------------------------
// 7. DB SCRATCH: one dry-run through portalizeOne itself
// ---------------------------------------------------------------------------

const SCRATCH_TIPO = 'test3';
const SCRATCH_ID = 941007;
let scratchRowId: number | null = null;

beforeAll(async () => {
	const rows = (await sql.unsafe(
		`INSERT INTO matrix_test (section_id, section_tipo, data, relation)
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb) RETURNING id`,
		[
			SCRATCH_ID,
			SCRATCH_TIPO,
			// an EMPTY STRING: present-but-FALSY, the exact value a truthy
			// presence test would drop while step 3 still nulls the source key.
			JSON.stringify({ [SRC]: '' }),
			JSON.stringify({
				[SRC]: [{ section_tipo: 'test3', section_id: 1, from_component_tipo: SRC }],
			}),
		] as (string | number)[],
	)) as { id: number }[];
	const id = rows[0]?.id;
	if (typeof id !== 'number') throw new Error('scratch seed failed — no id returned');
	scratchRowId = id;
}, 60_000);

afterAll(async () => {
	await sql.unsafe('DELETE FROM matrix_test WHERE section_tipo = $1 AND section_id = $2', [
		SCRATCH_TIPO,
		SCRATCH_ID,
	]);
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2', [
		SCRATCH_TIPO,
		SCRATCH_ID,
	]);
	const residue = (await sql.unsafe(
		`SELECT (SELECT count(*) FROM matrix_test WHERE section_tipo = $1 AND section_id = $2) AS rows,
		        (SELECT count(*) FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2) AS tm`,
		[SCRATCH_TIPO, SCRATCH_ID],
	)) as { rows: string | number; tm: string | number }[];
	const left = Number(residue[0]?.rows) + Number(residue[0]?.tm);
	if (left !== 0) throw new Error(`portalize scratch residue left behind: ${left}`);
}, 60_000);

test('portalizeOne dry-run: 4 deltas for the scratch row, nothing written', async () => {
	if (scratchRowId === null) throw new Error('scratch row missing — seed did not run');
	const recorder = new TransformRecorder(true);
	await portalizeOne(
		{
			source_section: SCRATCH_TIPO,
			target_section: SCRATCH_TIPO,
			portal: 'test99',
			components: [{ source_tipo: SRC, target_tipo: TGT }],
		},
		recorder,
	);
	expect(recorder.errors).toEqual([]);
	// SRC is unique to this file, so ONLY the scratch row can contribute.
	expect(recorder.counts).toEqual({
		insert: 1,
		link_portal: 1,
		null_component: 1,
		update: 1,
	});
	expect(recorder.sample.map((d) => d.op)).toEqual([
		'insert',
		'link_portal',
		'null_component',
		'update',
	]);
	// 2 moves: the falsy '' in `data` AND the locator in `relation`. A truthy
	// presence test would report 1 here.
	expect(recorder.sample[0]).toEqual({
		op: 'insert',
		table: 'matrix_test',
		target: `${SCRATCH_TIPO}/(new)`,
		detail: `2 flat component(s) from ${SCRATCH_TIPO}/${SCRATCH_ID}`,
	});
	expect(recorder.sample[1]?.target).toBe(`${SCRATCH_TIPO}/${SCRATCH_ID}`);
	expect(recorder.sample[1]?.detail).toBe(`portal test99 → new ${SCRATCH_TIPO}`);
	expect(recorder.sample[3]?.table).toBe('matrix_time_machine');

	// nothing was written: the scratch row is byte-identical.
	const after = (await sql.unsafe(
		'SELECT data::text AS data, relation::text AS relation FROM matrix_test WHERE id = $1',
		[scratchRowId],
	)) as { data: string; relation: string }[];
	expect(JSON.parse(after[0]?.data ?? 'null')).toEqual({ [SRC]: '' });
	expect(JSON.parse(after[0]?.relation ?? 'null')[SRC][0].from_component_tipo).toBe(SRC);
});

test('portalizeOne dry-run with an unmapped component records nothing', async () => {
	const recorder = new TransformRecorder(true);
	await portalizeOne(
		{
			source_section: SCRATCH_TIPO,
			target_section: SCRATCH_TIPO,
			portal: 'test99',
			components: [{ source_tipo: 'zztportabsent1', target_tipo: TGT }],
		},
		recorder,
	);
	expect(recorder.counts).toEqual({});
	expect(recorder.errors).toEqual([]);
});

// ---------------------------------------------------------------------------
// 8. D6 (FIXED 2026-08-09): the portal read-then-merge + the collision law
// ---------------------------------------------------------------------------

const NEW_LOCATOR = {
	section_id: 5001,
	section_tipo: 'test3',
	from_component_tipo: 'test99',
	type: 'dd151',
};

test('D6: an absent / null portal writes the single-locator array (happy path unchanged)', () => {
	expect(planPortalWrite(undefined, NEW_LOCATOR)).toEqual({
		action: 'write',
		value: [NEW_LOCATOR],
	});
	expect(planPortalWrite(null, NEW_LOCATOR)).toEqual({ action: 'write', value: [NEW_LOCATOR] });
});

test('D6: PRE-EXISTING portal content SURVIVES — the new locator is appended last', () => {
	const existing = [
		{ section_id: 77, section_tipo: 'test3', from_component_tipo: 'test99', type: 'dd151' },
		{ section_id: 78, section_tipo: 'test3', from_component_tipo: 'test99', type: 'dd151' },
	];
	const plan = planPortalWrite(existing, NEW_LOCATOR);
	expect(plan).toEqual({ action: 'write', value: [...existing, NEW_LOCATOR] });
	// the caller's array is not mutated (the row text stays the source of truth)
	expect(existing.length).toBe(2);
});

test('D6: IDEMPOTENT — feeding run 1 output back in writes NOTHING on run 2', () => {
	const before = [
		{ section_id: 77, section_tipo: 'test3', from_component_tipo: 'test99', type: 'dd151' },
	];
	const run1 = planPortalWrite(before, NEW_LOCATOR);
	if (run1.action !== 'write') throw new Error('run 1 must write');
	const run2 = planPortalWrite(run1.value, NEW_LOCATOR);
	expect(run2.action).toBe('skip');
	// nothing to write ⇒ the stored value after run 2 IS the value after run 1.
	expect(run1.value).toEqual([...before, NEW_LOCATOR]);
});

test('D6: the already-linked test ignores `type` and compares section_id loosely', () => {
	// a locator stored without `type`, or with section_id as a string, is still
	// the same link — appending it again would duplicate the portal row.
	expect(
		planPortalWrite(
			[{ section_id: '5001', section_tipo: 'test3', from_component_tipo: 'test99' }],
			NEW_LOCATOR,
		).action,
	).toBe('skip');
	// a DIFFERENT target record is not the same link — it appends.
	expect(
		planPortalWrite(
			[{ section_id: 5002, section_tipo: 'test3', from_component_tipo: 'test99' }],
			NEW_LOCATOR,
		).action,
	).toBe('write');
});

test('D6: null / scalar elements inside the existing array do not crash the merge', () => {
	const plan = planPortalWrite([null, 'x', 7], NEW_LOCATOR);
	expect(plan).toEqual({ action: 'write', value: [null, 'x', 7, NEW_LOCATOR] as never });
});

test('D6: a NON-ARRAY portal payload is REFUSED, never overwritten', () => {
	for (const corrupt of ['a string', 42, { section_id: 1 }, true]) {
		expect(portalValueRefusal(corrupt)).toContain('refusing to overwrite');
		expect(planPortalWrite(corrupt, NEW_LOCATOR).action).toBe('refuse');
	}
	// absent / null / array are all mergeable
	expect(portalValueRefusal(undefined)).toBeNull();
	expect(portalValueRefusal(null)).toBeNull();
	expect(portalValueRefusal([])).toBeNull();
});

test('D6: the single-move happy path plans exactly one target write and one null', () => {
	const moves = collectPortalizeMoves(cols({ data: { [SRC]: 'V' } }), MAP);
	expect(planPortalizeWrites(moves)).toEqual({
		targetWrites: [{ column: 'data', key: TGT, value: 'V' }],
		sourceNulls: [{ column: 'data', key: SRC, value: null }],
		collisions: [],
	});
});

test('D6: a shared target_tipo is DETERMINISTIC — first move in plan order wins', () => {
	// two source components mapped onto ONE target tipo in the SAME column.
	const row = cols({ data: { a1: 'A', b1: 'B' } });
	const forward = planPortalizeWrites(
		collectPortalizeMoves(row, [
			{ source_tipo: 'a1', target_tipo: 'z9' },
			{ source_tipo: 'b1', target_tipo: 'z9' },
		]),
	);
	expect(forward.targetWrites).toEqual([{ column: 'data', key: 'z9', value: 'A' }]);
	// the LOSER is not nulled — its data stays on the source, recoverable.
	expect(forward.sourceNulls).toEqual([{ column: 'data', key: 'a1', value: null }]);
	expect(forward.collisions).toEqual([
		{ column: 'data', targetTipo: 'z9', keptSourceTipo: 'a1', droppedSourceTipo: 'b1' },
	]);
	// reversing the mapping order reverses the winner — deterministically, from
	// the INPUT alone (never from row/DB iteration order).
	const reversed = planPortalizeWrites(
		collectPortalizeMoves(row, [
			{ source_tipo: 'b1', target_tipo: 'z9' },
			{ source_tipo: 'a1', target_tipo: 'z9' },
		]),
	);
	expect(reversed.targetWrites).toEqual([{ column: 'data', key: 'z9', value: 'B' }]);
	expect(reversed.collisions[0]?.droppedSourceTipo).toBe('a1');
});

test('D6: same target tipo in DIFFERENT columns is not a collision (distinct keys)', () => {
	const moves = collectPortalizeMoves(cols({ data: { [SRC]: 'D' }, string: { [SRC]: 'S' } }), MAP);
	const plan = planPortalizeWrites(moves);
	expect(plan.collisions).toEqual([]);
	expect(plan.targetWrites.map((w) => w.column)).toEqual(['data', 'string']);
	expect(plan.sourceNulls.map((w) => w.column)).toEqual(['data', 'string']);
});

test('D6: one source tipo fanned to TWO target tipos nulls the source key ONCE', () => {
	const plan = planPortalizeWrites(
		collectPortalizeMoves(cols({ data: { [SRC]: 'V' } }), [
			{ source_tipo: SRC, target_tipo: 't1' },
			{ source_tipo: SRC, target_tipo: 't2' },
		]),
	);
	expect(plan.targetWrites.map((w) => w.key)).toEqual(['t1', 't2']);
	expect(plan.sourceNulls).toEqual([{ column: 'data', key: SRC, value: null }]);
	expect(plan.collisions).toEqual([]);
});

test('D6: TM relocation drops a collision loser whose data never moved', () => {
	const components = [
		{ source_tipo: 'a1', target_tipo: 'z9' },
		{ source_tipo: 'b1', target_tipo: 'z9' },
	];
	const plan = planPortalizeWrites(
		collectPortalizeMoves(cols({ data: { a1: 'A', b1: 'B' } }), components),
	);
	expect(planTmRelocations(components, plan, {})).toEqual([
		{ source_tipo: 'a1', target_tipo: 'z9' },
	]);
	// with no collision every mapped component still relocates (unchanged).
	const clean = planPortalizeWrites(collectPortalizeMoves(cols({ data: { [SRC]: 'V' } }), MAP));
	expect(planTmRelocations(MAP, clean, {})).toEqual(MAP);
	// an emptied component stores nothing on the row, and its history still follows it
	const emptied = [...MAP, { source_tipo: 'a1', target_tipo: 'z9' }];
	expect(planTmRelocations(emptied, clean, {})).toEqual(emptied);
});

test('decodeColumnText: {} for null/absent, parsed object otherwise, throws on garbage', () => {
	expect(decodeColumnText(null)).toEqual({});
	expect(decodeColumnText(undefined)).toEqual({});
	expect(decodeColumnText('{"a1":1}')).toEqual({ a1: 1 });
	expect(() => decodeColumnText('{nope')).toThrow();
});

// ---------------------------------------------------------------------------
// 9. DB SCRATCH (D6): the executor REFUSES a row whose portal is not an array
//    Scratch namespace: section_tipo='test3', section_id 941008; component
//    tipo `zzpportsrc1` (unique to this file).
// ---------------------------------------------------------------------------

const REFUSE_ID = 941008;
const REFUSE_SRC = 'zzpportsrc1';

beforeAll(async () => {
	await sql.unsafe(
		`INSERT INTO matrix_test (section_id, section_tipo, data, relation)
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)`,
		[
			REFUSE_ID,
			SCRATCH_TIPO,
			JSON.stringify({ [REFUSE_SRC]: 'keep me' }),
			// the portal key holds a SCALAR — the pre-D6 code would have replaced
			// it (and any real content) with [portalLocator].
			JSON.stringify({ test99: 'not-a-locator-array' }),
		] as (string | number)[],
	);
}, 60_000);

afterAll(async () => {
	await sql.unsafe('DELETE FROM matrix_test WHERE section_tipo = $1 AND section_id = $2', [
		SCRATCH_TIPO,
		REFUSE_ID,
	]);
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2', [
		SCRATCH_TIPO,
		REFUSE_ID,
	]);
}, 60_000);

test('D6: a row whose portal holds a non-array is reported and SKIPPED, not clobbered', async () => {
	const recorder = new TransformRecorder(true);
	await portalizeOne(
		{
			source_section: SCRATCH_TIPO,
			target_section: SCRATCH_TIPO,
			portal: 'test99',
			components: [{ source_tipo: REFUSE_SRC, target_tipo: 'zzpporttgt1' }],
		},
		recorder,
	);
	// the row HAD a move (data.zzpportsrc1) — it is refused before any op.
	expect(recorder.counts).toEqual({});
	expect(recorder.errors.length).toBe(1);
	expect(recorder.errors[0]).toContain('refusing to overwrite');
	expect(recorder.errors[0]).toContain(`${SCRATCH_TIPO}/${REFUSE_ID}`);
	// and the row is untouched.
	const after = (await sql.unsafe(
		'SELECT data::text AS data, relation::text AS relation FROM matrix_test WHERE section_tipo = $1 AND section_id = $2',
		[SCRATCH_TIPO, REFUSE_ID],
	)) as { data: string; relation: string }[];
	expect(JSON.parse(after[0]?.data ?? 'null')).toEqual({ [REFUSE_SRC]: 'keep me' });
	expect(JSON.parse(after[0]?.relation ?? 'null')).toEqual({ test99: 'not-a-locator-array' });
});

// ---------------------------------------------------------------------------
// 9. RCY-235: an EXECUTED portalize is a record write — obligations, actor, paging
// ---------------------------------------------------------------------------

const EXEC_SRC = 'zztportx1';
const EXEC_TGT = 'zztportxt1';
const EXEC_PORTAL = 'zztportxp1';
/** A user id that is not root: the run's actor must be the operator's, never -1. */
const OPERATOR = 4242;
/**
 * The executed legs' OWN section (review C15): a scratch `zz` situation torn
 * down after — never the shared test3 playground, never a fixed section_id. Its
 * records are counter-allocated creates, every one swept with its history and
 * activity, residue asserted 0.
 */
const EXEC_SITUATION = situation({
	tld: 'zztpx',
	name: 'portalize executed legs',
	nodes: [
		{ tipo: 'zztpx1', parent: 'test1', model: 'section', term: { 'lg-eng': 'portalize exec' } },
		{ tipo: 'zztpx2', parent: 'zztpx1', model: 'component_image', term: { 'lg-eng': 'from' } },
		{ tipo: 'zztpx3', parent: 'zztpx1', model: 'component_image', term: { 'lg-eng': 'to' } },
		{ tipo: 'zztpx4', parent: 'zztpx1', model: 'component_portal', term: { 'lg-eng': 'link' } },
	],
});
const EXEC_SECTION = 'zztpx1';
let EXEC_TABLE = '';
/** Every record the executed legs created or seeded (swept: activity rows). */
const execRecords: number[] = [];
let execSeeds: number[] = [];

const EXEC_ITEM = {
	source_section: EXEC_SECTION,
	target_section: EXEC_SECTION,
	portal: EXEC_PORTAL,
	components: [{ source_tipo: EXEC_SRC, target_tipo: EXEC_TGT }],
};

beforeAll(async () => {
	await ensureSituation(EXEC_SITUATION);
	EXEC_TABLE = (await getMatrixTableFromTipo(EXEC_SECTION)) ?? '';
	expect(EXEC_TABLE, 'FLOOR: the scratch section resolves a matrix table').not.toBe('');
}, 60_000);

afterAll(async () => {
	await sweepRecordActivityRows(EXEC_SECTION, execRecords);
	expect(await countActivityRows(EXEC_SECTION, execRecords), 'activity residue').toBe(0);
	expect(await dropSituation(EXEC_SITUATION), 'zztpx residue after drop').toBe(0);
	const [history] = (await sql.unsafe(
		'SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = $1',
		[EXEC_SECTION],
	)) as { n: number }[];
	expect(history?.n, 'history residue').toBe(0);
}, 60_000);

/**
 * `count` source records of the scratch section, each holding `key` (counter-allocated)
 * in the `string` column — where a text component's value lives. Never in `data`:
 * that column is SECTION INFO (only the `section` model maps to it,
 * getColumnNameByModel), keyed by snake_case names, and the per-key writer
 * refuses a tipo key there (updateMatrixKeysData's data grammar, RCY-144).
 */
async function seedExecRows(count = 2, key = EXEC_SRC): Promise<number[]> {
	const ids: number[] = [];
	for (let index = 0; index < count; index++) {
		const id = await createSectionRecord(EXEC_SECTION, OPERATOR);
		await sql.unsafe(
			`UPDATE "${EXEC_TABLE}" SET string = COALESCE(string, '{}'::jsonb) || $3::text::jsonb
			  WHERE section_tipo = $1 AND section_id = $2`,
			[EXEC_SECTION, id, JSON.stringify({ [key]: [{ id: 1, value: `moved ${index}` }] })],
		);
		ids.push(id);
	}
	execRecords.push(...ids);
	execSeeds = ids;
	return ids;
}

/** The new records a portalize made: the ids its portal links on the source rows name. */
async function linkedTargets(): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT relation::text AS relation FROM "${EXEC_TABLE}"
		  WHERE section_tipo = $1 AND section_id = ANY(string_to_array($2, ',')::int[]) ORDER BY section_id`,
		[EXEC_SECTION, execSeeds.join(',')],
	)) as { relation: string | null }[];
	return rows.flatMap((row) =>
		((JSON.parse(row.relation ?? '{}')[EXEC_PORTAL] ?? []) as { section_id: number }[]).map(
			(locator) => Number(locator.section_id),
		),
	);
}

/** Every record of the scratch section (the walk's whole universe). */
async function execSectionIds(): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${EXEC_TABLE}" WHERE section_tipo = $1 ORDER BY section_id`,
		[EXEC_SECTION],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

/** Sweep the scratch section's records (rows + history) between legs; activity rows in afterAll. */
async function cleanExec(): Promise<void> {
	for (const id of await execSectionIds()) {
		if (!execRecords.includes(id)) execRecords.push(id);
		await cleanScratchRecord(EXEC_SECTION, id, EXEC_TABLE);
	}
	expect(await execSectionIds(), 'the scratch section is empty between legs').toEqual([]);
}

test('RCY-235: an executed portalize runs the record chokepoint for source AND target, as the operator', async () => {
	await cleanExec();
	const seeds = await seedExecRows();
	const ragEvents: RagRecordEvent[] = [];
	const notified: string[] = [];
	const listener = (tipo: string): void => void notified.push(tipo);
	const previousRag = registeredRagRecordHook();
	registerSectionDataListener(listener);
	registerRagRecordHook(async (event) => void ragEvents.push(event));
	const pages: number[] = [];
	let targets: number[] = [];
	try {
		const recorder = new TransformRecorder(false);
		await asTransformOperator(
			() =>
				withTransaction(() =>
					portalizeOne(EXEC_ITEM, recorder, {
						pageSize: 3,
						onPage: (rows) => void pages.push(rows),
					}),
				),
			OPERATOR,
		);
		targets = await linkedTargets();
		expect(recorder.errors).toEqual([]);
		// FLOOR: both rows moved — one new record each
		expect(targets.length).toBe(2);
		// the source rows lost the moved key; each new record holds it
		const sources = (await sql.unsafe(
			`SELECT string::text AS string FROM "${EXEC_TABLE}" WHERE section_tipo = $1 AND section_id = ANY(string_to_array($2, ',')::int[])`,
			[EXEC_SECTION, seeds.join(',')],
		)) as { string: string }[];
		for (const row of sources) expect(JSON.parse(row.string)[EXEC_SRC] ?? null).toBeNull();
		for (const id of targets) {
			const [born] = (await sql.unsafe(
				`SELECT string::text AS string, relation::text AS relation FROM "${EXEC_TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
				[EXEC_SECTION, id],
			)) as { string: string; relation: string }[];
			expect(JSON.parse(born?.string ?? '{}')[EXEC_TGT]?.[0]?.value).toMatch(/^moved /);
			// the actor is the OPERATOR the run carries, never the constant -1
			expect(JSON.parse(born?.relation ?? '{}').dd200?.[0]?.section_id).toBe(OPERATOR);
		}
		// THE OUTCOME: each source row and each new record was re-indexed, and the
		// section's data caches fanned out — the chokepoint's hook ran for both
		const indexed = ragEvents
			.filter((event) => event.kind === 'index' && event.sectionTipo === EXEC_SECTION)
			.map((event) => Number(event.sectionId));
		for (const id of [...seeds, ...targets]) expect(indexed).toContain(id);
		expect(notified).toContain(EXEC_SECTION);
		// paged: no page above the bound, and the walk ends on an EMPTY page
		expect(Math.max(...pages)).toBeLessThanOrEqual(3);
		expect(pages.at(-1)).toBe(0);
	} finally {
		unregisterSectionDataListener(listener);
		registerRagRecordHook(previousRag);
		await cleanExec();
	}
}, 60_000);

test('RCY-235: an EXECUTE with no acting principal is refused before any write', async () => {
	await cleanExec();
	await seedExecRows();
	try {
		await expect(portalizeOne(EXEC_ITEM, new TransformRecorder(false))).rejects.toMatchObject({
			code: 'update.refused',
			coordinates: { rule: 'move_to_portal_no_principal' },
		});
		expect(await linkedTargets()).toEqual([]);
		expect(await execSectionIds(), 'nothing was created').toEqual(execSeeds);
	} finally {
		await cleanExec();
	}
});

test('the walk CEILING: a record the run creates in the SAME section is never walked as a source (a component mapped onto itself)', async () => {
	await cleanExec();
	// the moved key IS the kept key: a born record holds what a source holds
	const seeds = await seedExecRows(3, EXEC_SRC);
	const pages: number[] = [];
	try {
		await asTransformOperator(
			() =>
				withTransaction(() =>
					portalizeOne(
						{ ...EXEC_ITEM, components: [{ source_tipo: EXEC_SRC, target_tipo: EXEC_SRC }] },
						new TransformRecorder(false),
						{
							pageSize: 1,
							onPage: (rows) => {
								pages.push(rows);
								// a walk feeding on its own births never ends: stop it, red
								if (pages.length > 20)
									throw new Error(`the walk did not end: ${pages.length} pages`);
							},
						},
					),
				),
			OPERATOR,
		);
		const targets = await linkedTargets();
		// exactly ONE new record per seeded source — none born from a born record
		expect(targets.length).toBe(seeds.length);
		expect((await execSectionIds()).length).toBe(seeds.length * 2);
		// the walk read the seeded rows only (one per page) and ended on an empty page
		expect(pages).toEqual([1, 1, 1, 0]);
		for (const id of targets) {
			const [born] = (await sql.unsafe(
				`SELECT string::text AS string, relation::text AS relation FROM "${EXEC_TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
				[EXEC_SECTION, id],
			)) as { string: string | null; relation: string | null }[];
			expect(JSON.parse(born?.string ?? '{}')[EXEC_SRC]?.[0]?.value).toMatch(/^moved /);
			expect(
				JSON.parse(born?.relation ?? '{}')[EXEC_PORTAL],
				'a born record was portalized again',
			).toBeUndefined();
		}
	} finally {
		await cleanExec();
	}
}, 60_000);

test('RDA-020/070: what names or holds a moved VALUE follows it — its files, an index locator, a text mark, its history', async () => {
	await cleanExec();
	const root = requireMediaRoot();
	const path = (component: string, id: number) =>
		`/image/original/${component}_${EXEC_SECTION}_${id}.jpg`;
	const [source, holder] = (await seedExecRows(2, 'zztportxh1')) as [number, number];
	// the walk reads both; only `source` holds the moved image
	const setColumn = (id: number, column: string, value: unknown) =>
		sql.unsafe(
			`UPDATE "${EXEC_TABLE}" SET "${column}" = $3::text::jsonb WHERE section_tipo = $1 AND section_id = $2`,
			[EXEC_SECTION, id, JSON.stringify(value)],
		);
	const reference = (component: string, id: number) => ({
		type: 'dd96',
		section_tipo: EXEC_SECTION,
		section_id: id,
		component_tipo: component,
		tag_id: 1,
	});
	const mark = (component: string, id: number) =>
		`[note-a-1-n-data:{'section_tipo':'${EXEC_SECTION}','section_id':'${id}','component_tipo':'${component}'}:data]`;
	const recordLink = { type: 'dd151', section_tipo: EXEC_SECTION, section_id: source };
	const item = {
		...EXEC_ITEM,
		components: [{ source_tipo: 'zztpx2', target_tipo: 'zztpx3' }],
	};
	let target = 0;
	try {
		mkdirSync(`${root}/image/original`, { recursive: true });
		writeFileSync(`${root}${path('zztpx2', source)}`, 'pixels');
		const files = [{ file_exist: true, file_path: path('zztpx2', source) }];
		await setColumn(source, 'media', { zztpx2: [{ id: 1, files_info: files }] });
		await setColumn(holder, 'relation', {
			zztportxr1: [reference('zztpx2', source), recordLink],
		});
		await setColumn(holder, 'string', { zztportxh1: [{ id: 1, value: mark('zztpx2', source) }] });
		const recorder = new TransformRecorder(false);
		await asTransformOperator(
			() => withTransaction(() => executePortalize([item], recorder)),
			OPERATOR,
		);
		expect(recorder.errors).toEqual([]);
		target = (await linkedTargets())[0] ?? 0;
		expect(target, 'FLOOR: the image moved to a new record').toBeGreaterThan(holder);
		expect(existsSync(`${root}${path('zztpx2', source)}`)).toBe(false);
		expect(readFileSync(`${root}${path('zztpx3', target)}`, 'utf8')).toBe('pixels');
		const [born] = (await sql.unsafe(
			`SELECT media::text AS media FROM "${EXEC_TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
			[EXEC_SECTION, target],
		)) as { media: string }[];
		expect(JSON.parse(born?.media ?? '{}').zztpx3[0].files_info[0].file_path).toBe(
			path('zztpx3', target),
		);
		const [held] = (await sql.unsafe(
			`SELECT relation::text AS relation, string::text AS string FROM "${EXEC_TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
			[EXEC_SECTION, holder],
		)) as { relation: string; string: string }[];
		// the locator to the VALUE follows; the one to the record stays with the record
		expect(JSON.parse(held?.relation ?? '{}').zztportxr1).toEqual([
			reference('zztpx3', target),
			recordLink,
		]);
		expect(JSON.parse(held?.string ?? '{}').zztportxh1[0].value).toBe(mark('zztpx3', target));
	} finally {
		for (const at of [path('zztpx2', source), path('zztpx3', target)])
			rmSync(`${root}${at}`, { force: true });
		await cleanExec();
	}
}, 240_000);

/** One jsonb column of a scratch record, decoded. */
async function execColumn(id: number, column: MatrixJsonbColumn): Promise<Record<string, unknown>> {
	const [row] = (await sql.unsafe(
		`SELECT "${column}"::text AS value FROM "${EXEC_TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[EXEC_SECTION, id],
	)) as { value: string | null }[];
	return JSON.parse(row?.value ?? '{}');
}

async function setExecColumn(id: number, column: MatrixJsonbColumn, value: unknown): Promise<void> {
	await sql.unsafe(
		`UPDATE "${EXEC_TABLE}" SET "${column}" = COALESCE("${column}", '{}'::jsonb) || $3::text::jsonb
		  WHERE section_tipo = $1 AND section_id = $2`,
		[EXEC_SECTION, id, JSON.stringify(value)],
	);
}

/** An executed move_to_portal of `items`, as the operator, in one unit. */
async function executed(items: unknown[]): Promise<TransformRecorder> {
	const recorder = new TransformRecorder(false);
	await asTransformOperator(
		() => withTransaction(() => executePortalize(items, recorder)),
		OPERATOR,
	);
	return recorder;
}

test('RDA-332: the link a move writes can be unlinked by the curator (it has an item id, above the kept ones)', async () => {
	await cleanExec();
	const [source] = (await seedExecRows(1)) as [number];
	const kept = {
		id: 7,
		type: 'dd151',
		section_tipo: EXEC_SECTION,
		section_id: source,
		from_component_tipo: 'zztpx4',
	};
	try {
		await setExecColumn(source, 'relation', { zztpx4: [kept] });
		expect((await executed([{ ...EXEC_ITEM, portal: 'zztpx4' }])).errors).toEqual([]);
		const links = (await execColumn(source, 'relation')).zztpx4 as { id: number }[];
		expect(links.map((link) => link.id)).toEqual([7, 8]);
		await saveComponentData({
			componentTipo: 'zztpx4',
			sectionTipo: EXEC_SECTION,
			sectionId: source,
			lang: 'lg-nolan',
			changedData: [{ action: 'remove', id: 8, value: null }],
			userId: OPERATOR,
		});
		expect((await execColumn(source, 'relation')).zztpx4).toEqual([kept]);
	} finally {
		await cleanExec();
	}
}, 120_000);

test('RDA-333: an emptied component (its counter, or an empty value) creates no target record and no link', async () => {
	await cleanExec();
	const [emptied, cleared, filled] = (await seedExecRows(3, 'zztportother1')) as [
		number,
		number,
		number,
	];
	try {
		await setExecColumn(emptied, 'meta', { [EXEC_SRC]: [{ count: 1 }] });
		await setExecColumn(cleared, 'string', { [EXEC_SRC]: [] });
		await setExecColumn(filled, 'string', { [EXEC_SRC]: [{ id: 3, value: 'kept' }] });
		await setExecColumn(filled, 'meta', { [EXEC_SRC]: [{ count: 3 }] });
		const dry = new TransformRecorder(true);
		await executePortalize([EXEC_ITEM], dry);
		expect(dry.counts.insert).toBe(1);
		expect((await executed([EXEC_ITEM])).errors).toEqual([]);
		const born = await linkedTargets();
		expect(born.length).toBe(1);
		expect((await execSectionIds()).length).toBe(4);
		// the counter goes WITH the value, and stays where nothing moved
		expect((await execColumn(born[0] as number, 'meta'))[EXEC_TGT]).toEqual([{ count: 3 }]);
		expect((await execColumn(emptied, 'meta'))[EXEC_SRC]).toEqual([{ count: 1 }]);
	} finally {
		await cleanExec();
	}
}, 120_000);

test('RDA-362: a moved value takes its frames when their slot is mapped; unmapped, the row is refused whole', async () => {
	await cleanExec();
	const [source] = (await seedExecRows(1)) as [number];
	const frame = {
		id: 1,
		type: 'dd490',
		section_tipo: EXEC_SECTION,
		section_id: source,
		from_component_tipo: 'zztportf1',
		main_component_tipo: EXEC_SRC,
		id_key: 1,
	};
	try {
		await setExecColumn(source, 'relation', { zztportf1: [frame] });
		const refused = await executed([EXEC_ITEM]);
		expect(refused.errors.length).toBe(1);
		expect(refused.errors[0]).toContain('zztportf1');
		expect(await execSectionIds(), 'nothing was created').toEqual([source]);
		expect((await execColumn(source, 'string'))[EXEC_SRC]).toBeDefined();
		const slots = { source_tipo: 'zztportf1', target_tipo: 'zztportg1' };
		const mapped = { ...EXEC_ITEM, components: [...EXEC_ITEM.components, slots] };
		expect((await executed([mapped])).errors).toEqual([]);
		const [born] = (await linkedTargets()) as [number];
		expect((await execColumn(born, 'relation')).zztportg1).toEqual([
			{ ...frame, from_component_tipo: 'zztportg1', main_component_tipo: EXEC_TGT },
		]);
	} finally {
		await cleanExec();
	}
}, 120_000);

test('RDA-598: a slot two mains share is split: each main takes its own frames, history and counter stay whole', async () => {
	await cleanExec();
	const [source] = (await seedExecRows(1)) as [number];
	const other = 'zztportx2';
	const frame = (id: number, main: string) => ({
		id,
		type: 'dd490',
		section_tipo: EXEC_SECTION,
		section_id: source,
		from_component_tipo: 'zztportf1',
		main_component_tipo: main,
		id_key: 1,
	});
	const item = (from: string, to: string, slot: string) => ({
		...EXEC_ITEM,
		components: [
			{ source_tipo: from, target_tipo: to },
			{ source_tipo: 'zztportf1', target_tipo: slot },
		],
	});
	const slotHistory = async (): Promise<unknown[]> =>
		await sql.unsafe(
			`SELECT section_id::int AS id FROM matrix_time_machine
			  WHERE section_tipo = $1 AND tipo = ANY(ARRAY['zztportf1','zztportg1'])`,
			[EXEC_SECTION],
		);
	try {
		const own = (await execColumn(source, 'string'))[EXEC_SRC];
		await setExecColumn(source, 'string', { [EXEC_SRC]: own, [other]: [{ id: 1, value: 'B' }] });
		await setExecColumn(source, 'relation', {
			zztportf1: [frame(1, EXEC_SRC), frame(2, other), frame(3, EXEC_SRC)],
		});
		await setExecColumn(source, 'meta', { zztportf1: [{ count: 3 }] });
		await sql.unsafe(
			`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
			 VALUES ($1, $2, 'zztportf1', 'lg-nolan', now(), $3, $4::text::jsonb)`,
			[source, EXEC_SECTION, OPERATOR, JSON.stringify([frame(1, EXEC_SRC), frame(2, other)])],
		);

		expect((await executed([item(EXEC_SRC, EXEC_TGT, 'zztportg1')])).errors).toEqual([]);
		const [born] = (await linkedTargets()) as [number];
		expect((await execColumn(born, 'relation')).zztportg1).toEqual([
			{ ...frame(1, EXEC_TGT), from_component_tipo: 'zztportg1' },
			{ ...frame(3, EXEC_TGT), from_component_tipo: 'zztportg1' },
		]);
		// the main that stays keeps its value, its frame, the slot's counter and its history
		expect((await execColumn(source, 'string'))[other]).toEqual([{ id: 1, value: 'B' }]);
		expect((await execColumn(source, 'relation')).zztportf1).toEqual([frame(2, other)]);
		expect((await execColumn(source, 'meta')).zztportf1).toEqual([{ count: 3 }]);
		expect(await slotHistory()).toEqual([{ id: source }]);

		// a second item of the same slot takes what is left, and then the slot is empty
		expect((await executed([item(other, 'zztportxt2', 'zztportg2')])).errors).toEqual([]);
		const next = (await linkedTargets()).filter((id) => id !== born) as [number];
		expect(next.length).toBe(1);
		expect((await execColumn(next[0], 'relation')).zztportg2).toEqual([
			{ ...frame(2, 'zztportxt2'), from_component_tipo: 'zztportg2' },
		]);
		expect((await execColumn(source, 'relation')).zztportf1 ?? null).toBeNull();
	} finally {
		await cleanExec();
	}
}, 120_000);

test('RDA-925: a slot whose frames all stay keeps its Time Machine history on the source record', async () => {
	await cleanExec();
	const [source] = (await seedExecRows(1)) as [number];
	const frame = {
		id: 1,
		type: 'dd490',
		section_tipo: EXEC_SECTION,
		section_id: source,
		from_component_tipo: 'zztportf1',
		main_component_tipo: 'zztportx2',
		id_key: 1,
	};
	const slot = { source_tipo: 'zztportf1', target_tipo: 'zztportg1' };
	try {
		await setExecColumn(source, 'relation', { zztportf1: [frame] });
		await sql.unsafe(
			`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
			 VALUES ($1, $2, 'zztportf1', 'lg-nolan', now(), $3, $4::text::jsonb)`,
			[source, EXEC_SECTION, OPERATOR, JSON.stringify([frame])],
		);
		const mapped = { ...EXEC_ITEM, components: [...EXEC_ITEM.components, slot] };
		expect((await executed([mapped])).errors).toEqual([]);
		expect((await linkedTargets()).length, 'the mapped value moved').toBe(1);
		expect((await execColumn(source, 'relation')).zztportf1).toEqual([frame]);
		const history = await sql.unsafe(
			`SELECT section_id::int AS id, tipo FROM matrix_time_machine
			  WHERE section_tipo = $1 AND tipo = ANY(ARRAY['zztportf1','zztportg1'])`,
			[EXEC_SECTION],
		);
		expect([...history]).toEqual([{ id: source, tipo: 'zztportf1' }]);
	} finally {
		await cleanExec();
	}
}, 120_000);

test('RDA-598: a slot none of whose mains move is not moved; a collision loser keeps its frames', () => {
	const frame = (main: string) => ({ type: 'dd490', main_component_tipo: main });
	const slot = { source_tipo: 'zztportf1', target_tipo: 'zztportg1' };
	const others = cols({ string: { [SRC]: 'V' }, relation: { zztportf1: [frame('zztportx2')] } });
	const moves = collectPortalizeMoves(others, [...MAP, slot]);
	expect(moves.map((move) => move.sourceTipo)).toEqual([SRC]);
	// RDA-925: nor does its history
	const relation = { zztportf1: [frame('zztportx2')] };
	const kept = planTmRelocations([...MAP, slot], planPortalizeWrites(moves), relation);
	expect(kept).toEqual([...MAP]);
	const loser = cols({
		string: { [SRC]: 'V', zztportx2: 'W' },
		relation: { zztportf1: [frame(SRC), frame('zztportx2')] },
	});
	const target = (MAP[0] as { target_tipo: string }).target_tipo;
	const both = [...MAP, { source_tipo: 'zztportx2', target_tipo: target }, slot];
	const plan = planPortalizeWrites(collectPortalizeMoves(loser, both));
	expect(plan.collisions.map((collision) => collision.droppedSourceTipo)).toEqual(['zztportx2']);
	expect(plan.sourceNulls).toContainEqual({
		column: 'relation',
		key: 'zztportf1',
		value: [frame('zztportx2')],
	});
	const stored = { zztportf1: [frame(SRC), frame('zztportx2')] };
	expect(planTmRelocations(both, plan, stored).map((one) => one.source_tipo)).toEqual([SRC]);
});

test('RDA-1192: a refused entry of the file does not hold back the others — they are applied, and it is named', async () => {
	await cleanExec();
	const seeds = await seedExecRows(1);
	try {
		const bad = { source_tipo: 'qdp 497', target_tipo: EXEC_TGT };
		const recorder = await executed([
			{ ...EXEC_ITEM, components: [...EXEC_ITEM.components, bad] },
			EXEC_ITEM,
		]);
		expect(recorder.errors.length).toBe(1);
		expect(recorder.errors[0]).toContain(bad.source_tipo);
		expect((await execSectionIds()).length).toBeGreaterThan(seeds.length);
	} finally {
		await cleanExec();
	}
}, 60_000);

test('RDA-375: one bad component mapping among good ones refuses the item, by name — no partial target', async () => {
	await cleanExec();
	const seeds = await seedExecRows(1);
	try {
		for (const bad of [
			{ source_tipo: 'qdp 497', target_tipo: EXEC_TGT },
			{ source_tipo: REFUSE_SRC },
		]) {
			const recorder = await executed([
				{ ...EXEC_ITEM, components: [...EXEC_ITEM.components, bad] },
			]);
			expect(recorder.errors.length).toBe(1);
			expect(recorder.errors[0]).toContain(bad.source_tipo);
			expect(recorder.counts).toEqual({});
		}
		expect(await execSectionIds()).toEqual(seeds);
	} finally {
		await cleanExec();
	}
}, 60_000);
