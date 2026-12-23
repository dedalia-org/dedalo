/**
 * GATE — move_tld (changes_in_tipos) WRITES RECORDS ON THE SERVING ENGINE, SO EVERY ROW
 * IT RENAMES OR REWRITES OWES THE CHOKEPOINT'S POST-WRITE OBLIGATIONS (RCZ-128, the
 * RCY-235 class: an executed transform is a record write around the record chokepoint).
 *
 * Before the fix the section rename and the embedded-tipo rewrite were raw whole-table
 * UPDATEs: no section-data notification (a datalist built over the target section kept
 * serving the pre-move options), no RAG event (the moved records stayed indexed under
 * the old tipo, never under the new one), no observer obligation. Now each renamed row
 * is a DEATH at the old address and a BIRTH at the new one, and each rewritten row a
 * KEYS write with every changed key's before/after (a renamed component key = the old
 * key emptied AND the new key filled) — locators.ts dischargeAddressMove /
 * dischargeRebase, the move_locator dischargers, door 'move_tld'.
 *
 * ONE executing run (the bulk walk scans every record table's jsonb text — expensive),
 * observed through the REAL hooks: the section-data listener, the RAG record hook, and
 * the observer ledger's enqueue (called through). Then the refusal without an operator.
 *
 * SCRATCH: tipos zzttipa1 / zzttipb1 (the renamed section), zzttipk1 → zzttipk2 (the
 * renamed component key), zzttipr1 (a referencer), zzttipo1 (an unrelated decoy);
 * matrix_test section_ids 911000-911999. All swept before and after.
 *
 * The DECLARED MERGE of two link fields (merge_links.ts): zzttipm1 + zzttipm2 → zzttipm3,
 * with a frame slot zzttipf1.
 *
 * Mutants (checked red): drop the rename's dischargeAddressMove; drop the rewrite's
 * dischargeRebase; changedKeys over the NEW keys only (the old key's emptying lost).
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
import { runDetachedFromTransaction, sql, withTransaction } from '../../src/core/db/postgres.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { requireMediaRoot } from '../../src/core/media/path.ts';
import * as ledger from '../../src/core/section_record/obligation_ledger.ts';
import {
	type RagRecordEvent,
	registeredRagRecordHook,
	registerRagRecordHook,
	registerSectionDataListener,
	unregisterSectionDataListener,
} from '../../src/core/section_record/save_event.ts';
import type { TipoMoveItem } from '../../src/core/update/transform/definitions.ts';
import { __test as walkTest } from '../../src/core/update/transform/reference_walk.ts';
import { TransformRecorder } from '../../src/core/update/transform/report.ts';
import {
	executeChangesInTipos as executeChangesInTiposUnscoped,
	__test as tiposTest,
} from '../../src/core/update/transform/tipos.ts';
import { asTransformOperator } from '../helpers/transform_operator.ts';

const executeChangesInTipos = (...args: Parameters<typeof executeChangesInTiposUnscoped>) =>
	asTransformOperator(() => executeChangesInTiposUnscoped(...args));

const OLD_SECTION = 'zzttipa1';
const NEW_SECTION = 'zzttipb1';
const OLD_KEY = 'zzttipk1';
const NEW_KEY = 'zzttipk2';
const REF_SECTION = 'zzttipr1';
const RELATION_KEY = 'zzttipl1';
const DECOY_SECTION = 'zzttipo1';
/** A component the ontology does not know: it keeps its tipo, so its files keep their folder. */
const IMAGE = 'zzttipi1';
const RUN_TIMEOUT = 240_000;

async function cleanScratch(): Promise<void> {
	await sql.unsafe(`DELETE FROM matrix_test WHERE section_tipo LIKE 'zzttip%'`, []);
	await sql.unsafe(`DELETE FROM matrix_time_machine WHERE section_tipo LIKE 'zzttip%'`, []);
	await sql.unsafe(`DELETE FROM matrix_counter WHERE tipo LIKE 'zzttip%'`, []);
}

async function seedRow(sectionTipo: string, sectionId: number, columns: Record<string, unknown>) {
	await sql.unsafe(
		`INSERT INTO matrix_test (section_tipo, section_id, data, relation)
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)`,
		[
			sectionTipo,
			sectionId,
			columns.data === undefined ? null : JSON.stringify(columns.data),
			columns.relation === undefined ? null : JSON.stringify(columns.relation),
		] as (string | number | null)[],
	);
}

interface Observed {
	target: string;
	kind: string;
	changes: { column: string; tipo: string; before: unknown[]; after: unknown[] }[];
	actor: unknown;
}

interface RunState {
	rag: string[];
	notified: string[];
	observed: Observed[];
	errors: string[];
}

let state: RunState | null = null;
function requireState(): RunState {
	if (state === null) throw new Error('the executing run did not complete — see the first test');
	return state;
}

beforeAll(cleanScratch);
afterAll(cleanScratch);

describe('RCZ-128 — move_tld renames and rewrites through the record chokepoint', () => {
	test(
		'one executing run: a section rename + a component-key rename, observed through the real hooks',
		async () => {
			await seedRow(OLD_SECTION, 911001, { data: { [OLD_KEY]: ['alpha'] } });
			await seedRow(OLD_SECTION, 911002, { data: { [OLD_KEY]: ['beta'] } });
			await seedRow(REF_SECTION, 911009, {
				relation: {
					[RELATION_KEY]: [{ type: 'dd151', section_tipo: OLD_SECTION, section_id: '911002' }],
				},
			});
			await seedRow(DECOY_SECTION, 911011, { data: { other: ['untouched'] } });

			const rag: string[] = [];
			const notified: string[] = [];
			const observed: Observed[] = [];
			const listener = (tipo: string): void => {
				if (tipo.startsWith('zzttip')) notified.push(tipo);
			};
			const previousRag = registeredRagRecordHook();
			registerSectionDataListener(listener);
			registerRagRecordHook(async (event: RagRecordEvent) => {
				if (event.sectionTipo.startsWith('zzttip'))
					rag.push(`${event.kind} ${event.sectionTipo}/${event.sectionId}`);
			});
			const realEnqueue = ledger.enqueueObservedChange;
			const spy = spyOn(ledger, 'enqueueObservedChange').mockImplementation(
				async (target, declaration, ...rest) => {
					if (target.sectionTipo.startsWith('zzttip')) {
						const d = declaration as unknown as Observed;
						observed.push({
							target: `${target.sectionTipo}/${String(target.sectionId)}`,
							kind: d.kind,
							changes: d.changes ?? [],
							actor: d.actor,
						});
					}
					return realEnqueue(target, declaration, ...rest);
				},
			);
			const recorder = new TransformRecorder(false);
			try {
				await executeChangesInTipos(
					[
						{ old: OLD_SECTION, new: NEW_SECTION, type: 'section', perform: [] },
						{ old: OLD_KEY, new: NEW_KEY, type: 'component', perform: [] },
					],
					recorder,
				);
			} finally {
				spy.mockRestore();
				unregisterSectionDataListener(listener);
				registerRagRecordHook(previousRag);
			}
			state = { rag, notified, observed, errors: [...recorder.errors] };

			expect(state.rag.length, 'FLOOR: the RAG hook observed the run').toBeGreaterThan(0);
			expect(state.errors).toEqual([]);
			// FLOOR: the rename and the rewrite really happened
			const moved = (await sql.unsafe(
				`SELECT section_id, data::text AS data FROM matrix_test WHERE section_tipo = $1 ORDER BY section_id`,
				[NEW_SECTION],
			)) as { section_id: number; data: string }[];
			expect(moved.map((row) => [row.section_id, JSON.parse(row.data)])).toEqual([
				[911001, { [NEW_KEY]: ['alpha'] }],
				[911002, { [NEW_KEY]: ['beta'] }],
			]);
			const ref = (await sql.unsafe(
				`SELECT relation::text AS relation FROM matrix_test WHERE section_tipo = $1`,
				[REF_SECTION],
			)) as { relation: string }[];
			expect(JSON.parse(ref[0]?.relation ?? 'null')[RELATION_KEY][0].section_tipo).toBe(
				NEW_SECTION,
			);
		},
		RUN_TIMEOUT,
	);

	test('RAG: each renamed record forgotten at the old address and indexed at the new one; each rewritten record re-indexed', () => {
		expect(requireState().rag.sort()).toEqual(
			[
				`delete ${OLD_SECTION}/911001`,
				`delete ${OLD_SECTION}/911002`,
				`index ${NEW_SECTION}/911001`,
				`index ${NEW_SECTION}/911002`,
				// the referencer whose locator named the old section
				`index ${REF_SECTION}/911009`,
				// the component-key rename rewrote both moved records
				`index ${NEW_SECTION}/911001`,
				`index ${NEW_SECTION}/911002`,
			].sort(),
		);
	});

	test('section data: both sections and the referencer fan out; the decoy does not', () => {
		const { notified } = requireState();
		for (const tipo of [OLD_SECTION, NEW_SECTION, REF_SECTION]) {
			expect(notified, `the ${tipo} data caches were never told`).toContain(tipo);
		}
		expect(notified).not.toContain(DECOY_SECTION);
	});

	test('observers: a death + a birth per renamed record, and the renamed KEY is the old key emptied and the new key filled, by the operator', () => {
		const { observed } = requireState();
		const kinds = (target: string) =>
			observed.filter((entry) => entry.target === target).map((entry) => entry.kind);
		expect(kinds(`${OLD_SECTION}/911001`)).toEqual(['death']);
		expect(kinds(`${NEW_SECTION}/911001`)).toEqual(['birth', 'keys']);
		expect(kinds(`${REF_SECTION}/911009`)).toEqual(['keys']);
		const keyRename = observed.find(
			(entry) => entry.target === `${NEW_SECTION}/911001` && entry.kind === 'keys',
		);
		expect(keyRename?.changes).toEqual([
			{ column: 'data', tipo: OLD_KEY, before: ['alpha'], after: [] },
			{ column: 'data', tipo: NEW_KEY, before: [], after: ['alpha'] },
		]);
		// asTransformOperator: the suite's maintenance operator, root
		expect(new Set(observed.map((entry) => entry.actor))).toEqual(new Set([-1]));
	});

	test('an executing run with no operator is refused before any write (move_tld_no_principal)', async () => {
		await seedRow(OLD_SECTION, 911021, { data: { [OLD_KEY]: ['gamma'] } });
		const refusal = await executeChangesInTiposUnscoped(
			[{ old: OLD_SECTION, new: NEW_SECTION, type: 'section', perform: [] }],
			new TransformRecorder(false),
		).catch((error: unknown) => error);
		expect(isDedaloError(refusal) && refusal.coordinates?.rule).toBe('move_tld_no_principal');
		const left = (await sql.unsafe(
			'SELECT count(*)::int AS count FROM matrix_test WHERE section_tipo = $1 AND section_id = 911021',
			[OLD_SECTION],
		)) as { count: number }[];
		expect(left[0]?.count).toBe(1);
	});

	test('changedKeys: the union of keys — a value change, a key rename, an untouched key', () => {
		expect(
			walkTest.changedKeys(
				'relation',
				{ a1: [1], k1: [2], same: [3] },
				{ a1: [9], k2: [2], same: [3] },
			),
		).toEqual([
			{ column: 'relation', tipo: 'a1', before: [1], after: [9] },
			{ column: 'relation', tipo: 'k1', before: [2], after: [] },
			{ column: 'relation', tipo: 'k2', before: [], after: [2] },
		]);
		const none = walkTest.changedKeys('data', { same: [1] }, { same: [1] });
		expect(none.length, 'FLOOR: an unchanged column declares no key').toBe(0);
	});
});

// ---------------------------------------------------------------------------
// The address carriers (address_carriers.ts): RDA-036, 084, 070, 083, 020
// ---------------------------------------------------------------------------

test(
	'RDA-696: a file that renames only a media component carries the file names of a deleted record’s snapshot',
	async () => {
		await cleanScratch();
		const TO = 'zzttipi2';
		const file = (component: string) => `/image/original/${component}_${REF_SECTION}_911130.jpg`;
		const name = (component: string) => file(component).split('/').at(-1) as string;
		const media = (component: string) => ({
			[component]: [
				{
					id: 1,
					files_info: [
						{ file_exist: true, file_path: file(component), file_name: name(component) },
					],
				},
			],
		});
		const [row] = (await sql.unsafe(
			`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
			 VALUES (911130, $1, $1, 'lg-nolan', now(), 1, $2::text::jsonb) RETURNING id`,
			[REF_SECTION, JSON.stringify({ media: media(IMAGE) })],
		)) as { id: number }[];
		try {
			const recorder = new TransformRecorder(false);
			await executeChangesInTipos(
				[{ old: IMAGE, new: TO, type: 'component', perform: [] }],
				recorder,
			);
			expect(recorder.errors).toEqual([]);
			const [after] = (await sql.unsafe(
				'SELECT data::text AS data FROM matrix_time_machine WHERE id = $1',
				[row?.id ?? null],
			)) as { data: string }[];
			expect(JSON.parse(after?.data ?? 'null')).toEqual({ media: media(TO) });
		} finally {
			await cleanScratch();
		}
	},
	RUN_TIMEOUT,
);

const renameSection = { old: OLD_SECTION, new: NEW_SECTION, type: 'section', perform: [] };

/** Insert one row with any columns. */
async function seedColumns(
	sectionTipo: string,
	sectionId: number,
	columns: Record<string, unknown>,
): Promise<void> {
	await seedRow(sectionTipo, sectionId, {});
	for (const [column, value] of Object.entries(columns))
		await sql.unsafe(
			`UPDATE matrix_test SET "${column}" = $3::text::jsonb WHERE section_tipo = $1 AND section_id = $2`,
			[sectionTipo, sectionId, JSON.stringify(value)],
		);
}

async function columnOf(sectionTipo: string, sectionId: number, column: string): Promise<unknown> {
	const rows = (await sql.unsafe(
		`SELECT "${column}"::text AS value FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId],
	)) as { value: string | null }[];
	return JSON.parse(rows[0]?.value ?? 'null');
}

describe('RDA-084 — two values that would end at one address refuse the file, naming the record', () => {
	const rename = (old: string, to: string) => ({ old, new: to, type: 'component', perform: [] });
	const refusal = async (items: unknown[], dryRun: boolean): Promise<string> => {
		const outcome = await executeChangesInTipos(items, new TransformRecorder(dryRun)).catch(
			(error: unknown) => error,
		);
		expect(isDedaloError(outcome) && outcome.coordinates?.rule).toBe('move_tld_collision');
		return (outcome as Error).message;
	};

	test(
		'two sources onto one target, a target already in use, a chain, a deleted record and two sections',
		async () => {
			await cleanScratch();
			await seedRow(OLD_SECTION, 911101, { data: { zzttipk1: ['a'], zzttipk2: ['b'] } });
			const both = { data: { zzttipk1: ['a'], zzttipk2: ['b'] } };
			for (const dryRun of [true, false]) {
				// two sources, one target
				expect(
					await refusal([rename('zzttipk1', 'zzttipk9'), rename('zzttipk2', 'zzttipk9')], dryRun),
				).toContain(`${OLD_SECTION}/911101 (zzttipk1, zzttipk2 → zzttipk9`);
				// the record already uses the target
				expect(await refusal([rename('zzttipk1', 'zzttipk2')], dryRun)).toContain('911101');
				// through a chain
				expect(
					await refusal([rename('zzttipk1', 'zzttipk8'), rename('zzttipk8', 'zzttipk2')], dryRun),
				).toContain('911101');
			}
			expect(await columnOf(OLD_SECTION, 911101, 'data')).toEqual(both.data);

			// a deleted record's snapshot holds both: an undelete would lose one
			await cleanScratch();
			await sql.unsafe(
				`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
				 VALUES (911102, $1, $1, 'lg-nolan', '2026-08-09 10:00:00', -1, $2::text::jsonb)`,
				[OLD_SECTION, JSON.stringify(both)],
			);
			expect(await refusal([rename('zzttipk1', 'zzttipk2')], true)).toContain('911102');

			// one id in both sections
			await cleanScratch();
			await seedRow(OLD_SECTION, 911103, { data: {} });
			await seedRow(NEW_SECTION, 911103, { data: {} });
			await seedRow(NEW_SECTION, 911104, { data: {} });
			const message = await refusal([renameSection], false);
			expect(message).toContain('911103');
			expect(message).not.toContain('911104');
		},
		RUN_TIMEOUT,
	);

	test(
		'no refusal, no loss: an empty value beside a full one, and the item counters',
		async () => {
			await cleanScratch();
			await seedColumns(OLD_SECTION, 911105, {
				data: { zzttipk1: ['kept'], zzttipk2: [] },
				meta: { zzttipk1: [{ count: 4 }], zzttipk2: [{ count: 2 }] },
			});
			const recorder = new TransformRecorder(false);
			await executeChangesInTipos([rename('zzttipk1', 'zzttipk2')], recorder);
			expect(recorder.errors).toEqual([]);
			expect(await columnOf(OLD_SECTION, 911105, 'data')).toEqual({ zzttipk2: ['kept'] });
			expect(await columnOf(OLD_SECTION, 911105, 'meta')).toEqual({ zzttipk2: [{ count: 4 }] });
		},
		RUN_TIMEOUT,
	);
});

describe('two link fields declared ONE (merge_links): a record keeps both lists', () => {
	const FIRST = 'zzttipm1';
	const SECOND = 'zzttipm2';
	const MERGED = 'zzttipm3';
	const SLOT = 'zzttipf1';
	const entry = (old: string, ...more: string[]) => ({
		old,
		new: MERGED,
		type: 'component',
		perform: ['replace_tipo', ...more],
	});
	const declared = [entry(FIRST, 'merge_links'), entry(SECOND, 'merge_links')];
	const link = (id: number, target: number, from: string) => ({
		id,
		type: 'dd151',
		section_id: target,
		section_tipo: DECOY_SECTION,
		from_component_tipo: from,
	});
	const frame = (id: number, main: string, key: number, target: number) => ({
		id,
		type: 'dd490',
		id_key: key,
		section_id: target,
		section_tipo: REF_SECTION,
		from_component_tipo: SLOT,
		main_component_tipo: main,
	});
	const ancestor = (target: number, from: string) => {
		const { id, ...rest } = link(0, target, from);
		return rest;
	};
	/** Both lists count from 1; 71 is in both, as item 2 and as item 1. */
	const both: Record<'relation' | 'relation_search' | 'meta', Record<string, object[]>> = {
		relation: {
			[FIRST]: [link(1, 70, FIRST), link(2, 71, FIRST)],
			[SECOND]: [link(1, 71, SECOND), link(2, 80, SECOND), link(5, 81, SECOND)],
			[SLOT]: [
				frame(1, FIRST, 1, 90),
				frame(2, FIRST, 2, 91),
				// the same qualifier of the same link: kept once
				frame(3, SECOND, 1, 91),
				frame(4, SECOND, 1, 92),
				frame(5, SECOND, 2, 93),
				frame(6, SECOND, 5, 94),
				// saved before its item: the first list's item 1 is not it, nor is its item 6
				frame(7, FIRST, 6, 95),
				frame(8, SECOND, 6, 96),
			],
		},
		relation_search: {
			[FIRST]: [ancestor(60, FIRST), ancestor(61, FIRST)],
			[SECOND]: [ancestor(61, SECOND), ancestor(62, SECOND)],
		},
		meta: { [FIRST]: [{ count: 7 }], [SECOND]: [{ count: 5 }], [SLOT]: [{ count: 8 }] },
	};
	/** The new ids start past both counters (7): item 2 is 8, the frame's unsaved item 6 is 9. */
	const merged = {
		relation: {
			[MERGED]: [
				link(1, 70, MERGED),
				link(2, 71, MERGED),
				link(8, 80, MERGED),
				link(5, 81, MERGED),
			],
			[SLOT]: [
				frame(1, MERGED, 1, 90),
				frame(2, MERGED, 2, 91),
				frame(4, MERGED, 2, 92),
				frame(5, MERGED, 8, 93),
				frame(6, MERGED, 5, 94),
				frame(7, MERGED, 6, 95),
				frame(8, MERGED, 9, 96),
			],
		},
		relation_search: {
			[MERGED]: [ancestor(60, MERGED), ancestor(61, MERGED), ancestor(62, MERGED)],
		},
		meta: { [MERGED]: [{ count: 9 }], [SLOT]: [{ count: 8 }] },
	};
	const history = async (tipo: string, data: unknown): Promise<string> => {
		const rows = (await sql.unsafe(
			`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
			 VALUES (911201, $1, $2, 'lg-nolan', '2026-08-09 10:00:00', -1, $3::text::jsonb) RETURNING id::text AS id`,
			[OLD_SECTION, tipo, JSON.stringify(data)],
		)) as { id: string }[];
		return rows[0]?.id ?? '';
	};
	const historyRow = async (id: string): Promise<{ tipo: string; data: unknown }> => {
		const rows = (await sql.unsafe(
			'SELECT tipo, data::text AS data FROM matrix_time_machine WHERE id = $1',
			[id],
		)) as { tipo: string; data: string }[];
		return { tipo: rows[0]?.tipo ?? '', data: JSON.parse(rows[0]?.data ?? 'null') };
	};
	const stored = async (id: number) => ({
		relation: await columnOf(OLD_SECTION, id, 'relation'),
		relation_search: await columnOf(OLD_SECTION, id, 'relation_search'),
		meta: await columnOf(OLD_SECTION, id, 'meta'),
	});
	const run = async (items: unknown[], dryRun: boolean): Promise<TransformRecorder> => {
		const recorder = new TransformRecorder(dryRun);
		await withTransaction(() => executeChangesInTipos(items, recorder));
		expect(recorder.errors).toEqual([]);
		return recorder;
	};
	const refused = async (items: unknown[], rule: string): Promise<string> => {
		const outcome = await run(items, true).catch((error: unknown) => error);
		expect(isDedaloError(outcome) && outcome.coordinates?.rule).toBe(rule);
		return (outcome as Error).message;
	};

	test(
		'both lists, their frames, the counter, the search index and a deleted record; a rerun changes nothing',
		async () => {
			await cleanScratch();
			await seedColumns(OLD_SECTION, 911201, both);
			const snapshot = await history(OLD_SECTION, both);
			const slot = both.relation[SLOT] as { main_component_tipo: string }[];
			const firstRow = await history(FIRST, [...(both.relation[FIRST] ?? []), ...slot]);
			const secondRow = await history(SECOND, [...(both.relation[SECOND] ?? []), ...slot]);

			const preview = await run(declared, true);
			const lines = preview.sample.filter((delta) => delta.op === 'merge_links');
			expect(lines.map(({ table, target }) => [table, target])).toEqual([
				['matrix_test', MERGED],
				['matrix_time_machine', MERGED],
			]);
			expect(lines[0]?.detail).toContain(`${OLD_SECTION}/911201`);
			expect(await stored(911201), 'a dry run writes nothing').toEqual(both);

			await run(declared, false);
			expect(await stored(911201)).toEqual(merged);
			expect(await historyRow(snapshot)).toEqual({ tipo: OLD_SECTION, data: merged });
			// a field's own row: its list and its frames as written, never the other field's frames
			const own = (field: string) =>
				[
					...(both.relation[field] ?? []),
					...slot.filter((one) => one.main_component_tipo === field),
				].map((one) => JSON.parse(JSON.stringify(one).replaceAll(field, MERGED)));
			expect(await historyRow(firstRow)).toEqual({ tipo: MERGED, data: own(FIRST) });
			expect(await historyRow(secondRow)).toEqual({ tipo: MERGED, data: own(SECOND) });

			const again = await run(declared, false);
			expect(again.counts).toEqual({});
			expect(await stored(911201)).toEqual(merged);
		},
		RUN_TIMEOUT,
	);

	test(
		'the list the target already has comes first, and a counter nobody stored is written',
		async () => {
			await cleanScratch();
			await seedColumns(OLD_SECTION, 911202, {
				relation: {
					[MERGED]: [link(1, 72, MERGED)],
					[SECOND]: [link(1, 80, SECOND)],
				},
			});
			await run(declared, false);
			expect(await columnOf(OLD_SECTION, 911202, 'relation')).toEqual({
				[MERGED]: [link(1, 72, MERGED), link(2, 80, MERGED)],
			});
			expect(await columnOf(OLD_SECTION, 911202, 'meta')).toEqual({ [MERGED]: [{ count: 2 }] });
		},
		RUN_TIMEOUT,
	);

	test(
		'refused as before: an entry that does not declare it, a literal, a parent link; and a word the tool does not know',
		async () => {
			await cleanScratch();
			await seedColumns(OLD_SECTION, 911203, both);
			for (const items of [
				[entry(FIRST), entry(SECOND)],
				[entry(FIRST), entry(SECOND, 'merge_links')],
				[entry(FIRST, 'merge_links'), entry(SECOND)],
			])
				expect(await refused(items, 'move_tld_collision')).toContain('911203');

			await cleanScratch();
			const literal = (value: string) => [{ id: 1, lang: 'lg-nolan', value }];
			await seedColumns(OLD_SECTION, 911204, {
				string: { [FIRST]: literal('a'), [SECOND]: literal('b') },
			});
			expect(await refused(declared, 'move_tld_collision')).toContain('911204');

			await cleanScratch();
			const parent = (target: number, from: string) => ({ ...link(1, target, from), type: 'dd47' });
			await seedColumns(OLD_SECTION, 911205, {
				relation: { [FIRST]: [parent(70, FIRST)], [SECOND]: [parent(71, SECOND)] },
			});
			expect(await refused(declared, 'move_tld_collision')).toContain('911205');

			await cleanScratch();
			expect(await refused([entry(FIRST, 'merge_link')], 'move_tld_perform')).toContain(
				'"merge_link"',
			);
			await refused(
				[{ ...renameSection, perform: ['replace_tipo', 'merge_links'] }],
				'move_tld_perform',
			);
			await refused([{ ...entry(FIRST), perform: 'merge_links' }], 'move_tld_perform');
		},
		RUN_TIMEOUT,
	);

	test('every shipped move_tld file asks only for what the tool does, and a declared target is declared by all its entries', () => {
		const dir = join(
			import.meta.dir,
			'../../client/dedalo/core/base/transform_definition_files/move_tld',
		);
		const files = readdirSync(dir).filter(
			(name) => name.endsWith('.json') && name !== 'index.json',
		);
		let targets = 0;
		for (const name of files) {
			const entries = JSON.parse(readFileSync(join(dir, name), 'utf8')) as TipoMoveItem[];
			for (const one of entries)
				expect(tiposTest.performRefusal(one), `${name} ${one.old}`).toBeNull();
			const declares = (one: TipoMoveItem) => one.perform.includes('merge_links');
			for (const target of new Set(entries.filter(declares).map((one) => one.new))) {
				const sources = entries.filter((one) => one.new === target);
				expect(sources.filter(declares).length, `${name} ${target}`).toBe(sources.length);
				expect(sources.length).toBeGreaterThan(1);
				targets += 1;
			}
		}
		expect(targets, 'FLOOR: one shipped pair is declared').toBe(1);
	});
});

test(
	'RDA-036: a create of the renamed section waits for the rename, and a row left behind refuses the file',
	async () => {
		await cleanScratch();
		await seedRow(OLD_SECTION, 911110, { data: { [OLD_KEY]: ['row'] } });
		const aborted = new Error('zz abort after the fence probe');
		let creator: Promise<unknown> | null = null;
		let created = false;
		let waited = false;
		// the death of the first renamed row: inside the walk, before the section is judged
		const realEnqueue = ledger.enqueueObservedChange;
		const spy = spyOn(ledger, 'enqueueObservedChange').mockImplementation(
			async (target, ...rest) => {
				if (target.sectionTipo === OLD_SECTION && creator === null) {
					const [own] = (await sql.unsafe('SELECT pg_backend_pid() AS pid', [])) as {
						pid: number;
					}[];
					creator = runDetachedFromTransaction(() =>
						insertMatrixRecordWithCounter('matrix_test', OLD_SECTION, { data: {} }),
					).finally(() => {
						created = true;
					});
					const deadline = Date.now() + 10_000;
					while (!created && !waited && Date.now() < deadline) {
						const [row] = (await runDetachedFromTransaction(() =>
							sql.unsafe(
								'SELECT count(*)::int AS count FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
								[Number(own?.pid)],
							),
						)) as { count: number }[];
						waited = (row?.count ?? 0) > 0;
					}
					throw aborted;
				}
				return realEnqueue(target, ...rest);
			},
		);
		try {
			await expect(
				withTransaction(() => executeChangesInTipos([renameSection], new TransformRecorder(false))),
			).rejects.toBe(aborted);
			await creator;
			expect(waited, 'a record was born in the section while it was renamed').toBe(true);
		} finally {
			spy.mockRestore();
			await (creator as Promise<unknown> | null)?.catch(() => {});
		}
		// a row the walk can no longer reach
		let planted = false;
		const plant = spyOn(ledger, 'enqueueObservedChange').mockImplementation(
			async (target, ...rest) => {
				if (target.sectionTipo === NEW_SECTION && !planted) {
					planted = true;
					await sql.unsafe('UPDATE matrix_test SET section_tipo = $1 WHERE section_tipo = $2', [
						OLD_SECTION,
						NEW_SECTION,
					]);
				}
				return realEnqueue(target, ...rest);
			},
		);
		try {
			await expect(
				withTransaction(() => executeChangesInTipos([renameSection], new TransformRecorder(false))),
			).rejects.toMatchObject({
				code: 'update.refused',
				coordinates: { rule: 'move_locator_incomplete' },
			});
			expect(planted, 'FLOOR: the walk renamed a row').toBe(true);
		} finally {
			plant.mockRestore();
			await cleanScratch();
		}
	},
	RUN_TIMEOUT,
);

test(
	'RDA-020/070/083: a rename carries the text marks, the grants, the record lists and the media files',
	async () => {
		await cleanScratch();
		const root = requireMediaRoot();
		const file = (component: string, section: string) =>
			`/image/original/${component}_${section}_911120.jpg`;
		mkdirSync(`${root}/image/original`, { recursive: true });
		writeFileSync(`${root}${file(IMAGE, OLD_SECTION)}`, 'pixels');
		const stored = (component: string, section: string) => [
			{ id: 1, files_info: [{ file_exist: true, file_path: file(component, section) }] },
		];
		await seedColumns(OLD_SECTION, 911120, {
			media: { [IMAGE]: stored(IMAGE, OLD_SECTION) },
		});
		const mark = (section: string, component: string) =>
			`[note-a-1-n-data:{'section_tipo':'${section}','section_id':'911120','component_tipo':'${component}'}:data]`;
		await seedColumns(REF_SECTION, 911121, {
			string: { [RELATION_KEY]: [{ id: 1, value: `"x" ${mark(OLD_SECTION, OLD_KEY)}` }] },
			misc: {
				dd774: [
					{ id: 1, tipo: OLD_KEY, section_tipo: OLD_SECTION, value: 2 },
					{ id: 2, tipo: NEW_KEY, section_tipo: DECOY_SECTION, value: 1 },
				],
				dd478: [{ id: 1, tipo: OLD_SECTION, value: [911120] }],
			},
		});
		const recorder = new TransformRecorder(false);
		try {
			await withTransaction(() =>
				executeChangesInTipos(
					[renameSection, { old: OLD_KEY, new: NEW_KEY, type: 'component', perform: [] }],
					recorder,
				),
			);
			expect(recorder.errors).toEqual([]);
			expect(await columnOf(REF_SECTION, 911121, 'string')).toEqual({
				[RELATION_KEY]: [{ id: 1, value: `"x" ${mark(NEW_SECTION, NEW_KEY)}` }],
			});
			expect(await columnOf(REF_SECTION, 911121, 'misc')).toEqual({
				dd774: [
					{ id: 1, tipo: NEW_KEY, section_tipo: NEW_SECTION, value: 2 },
					{ id: 2, tipo: NEW_KEY, section_tipo: DECOY_SECTION, value: 1 },
				],
				dd478: [{ id: 1, tipo: NEW_SECTION, value: [911120] }],
			});
			expect(existsSync(`${root}${file(IMAGE, OLD_SECTION)}`)).toBe(false);
			expect(readFileSync(`${root}${file(IMAGE, NEW_SECTION)}`, 'utf8')).toBe('pixels');
			const [item] = ((await columnOf(NEW_SECTION, 911120, 'media')) as Record<string, unknown[]>)[
				IMAGE
			] as { files_info: { file_path: string }[] }[];
			expect(item?.files_info[0]?.file_path).toBe(file(IMAGE, NEW_SECTION));

			// a grant the profile already has at the destination wins, in either order
			await cleanScratch();
			const grants = [
				{ id: 1, tipo: NEW_KEY, section_tipo: DECOY_SECTION, value: 1 },
				{ id: 2, tipo: OLD_KEY, section_tipo: DECOY_SECTION, value: 3 },
			];
			await seedColumns(REF_SECTION, 911122, { misc: { dd774: grants } });
			const again = new TransformRecorder(false);
			await executeChangesInTipos(
				[{ old: OLD_KEY, new: NEW_KEY, type: 'component', perform: [] }],
				again,
			);
			expect(await columnOf(REF_SECTION, 911122, 'misc')).toEqual({ dd774: grants });
			expect(again.counts.grant_not_carried).toBe(1);
		} finally {
			for (const section of [OLD_SECTION, NEW_SECTION])
				rmSync(`${root}${file(IMAGE, section)}`, { force: true });
			await cleanScratch();
		}
	},
	RUN_TIMEOUT,
);
