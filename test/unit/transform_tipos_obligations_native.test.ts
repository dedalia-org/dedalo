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
 * Mutants (checked red): drop the rename's dischargeAddressMove; drop the rewrite's
 * dischargeRebase; renamedKeyChanges over the NEW keys only (the old key's emptying lost).
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import * as ledger from '../../src/core/section_record/obligation_ledger.ts';
import {
	type RagRecordEvent,
	registeredRagRecordHook,
	registerRagRecordHook,
	registerSectionDataListener,
	unregisterSectionDataListener,
} from '../../src/core/section_record/save_event.ts';
import { TransformRecorder } from '../../src/core/update/transform/report.ts';
import {
	executeChangesInTipos as executeChangesInTiposUnscoped,
	renamedKeyChanges,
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

	test('renamedKeyChanges: the union of keys — a value change, a key rename, an untouched key', () => {
		expect(
			renamedKeyChanges(
				'relation',
				{ a1: [1], k1: [2], same: [3] },
				{ a1: [9], k2: [2], same: [3] },
			),
		).toEqual([
			{ column: 'relation', tipo: 'a1', before: [1], after: [9] },
			{ column: 'relation', tipo: 'k1', before: [2], after: [] },
			{ column: 'relation', tipo: 'k2', before: [], after: [2] },
		]);
		const none = renamedKeyChanges('data', { same: [1] }, { same: [1] });
		expect(none.length, 'FLOOR: an unchanged column declares no key').toBe(0);
	});
});
