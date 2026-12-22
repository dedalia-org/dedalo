/**
 * GATE — NO RECORD-WRITE DOOR WRITES INTO ITS CALLER'S VALUES (RCX-026, S1).
 *
 * A bulk door (propagate 'add'/'replace', CSV import, update_cache) builds ONE
 * value object and hands the SAME object to every record's save. A door that
 * stamps it in place (an item id allocated for record A, a lang, a date `time`)
 * makes record B store A's id — duplicate ids, foreign ids, a de-dup that
 * breaks. The law (section_record/owned_value.ts): every door works on its own
 * deep copy.
 *
 * How this gate fails closed BY CONSTRUCTION, not by reading source:
 *   1. THE DOOR LIST IS DERIVED — it is the key set of RECORD_WRITE_CHOKEPOINTS
 *      (test/helpers/matrix_writer_closure.ts), the registry write_obligations and
 *      tool_lossless already hold to the writer closure. A door added there with
 *      no case here is red; a case for a non-door is red.
 *   2. EACH CASE CALLS THE REAL EXPORT (resolved from the registry key at run
 *      time) with DEEP-FROZEN inputs, and must SUCCEED: a write into a frozen
 *      object throws TypeError in module code, so a mutating door cannot pass.
 *   3. THE S1 SHAPE, end to end: one shared, UNFROZEN candidate handed to two
 *      records' set_data — the ids each record stores are its own and unique,
 *      and the candidate is byte-unchanged afterwards.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { RECORD_WRITE_CHOKEPOINTS } from '../helpers/matrix_writer_closure.ts';
import { cleanScratchRecord, cleanScratchTipo, createScratchRecord } from '../helpers/test_data.ts';
import { REPO_ROOT } from '../helpers/write_path_corpus.ts';

const TABLE = 'matrix_test';
const SECTION = 'zzfrz1';
/** component_input_text, translatable → `string`, lang-sliced. */
const TEXT = 'zzfrz2';
/** component_date, NOT lang-sliced → the non-adopted branch of the S1 finding. */
const DATE = 'zzfrz3';
/** component_number, NOT lang-sliced. */
const NUMBER = 'zzfrz4';

const ANCHOR = 900200;
const A = 900201;
const B = 900202;
const C = 900203;
const BIRTH = 900204;

const SITUATION = situation({
	tld: 'zzfrz',
	name: 'write_door_frozen_input',
	nodes: [
		{
			tipo: SECTION,
			parent: 'test1',
			model: 'section',
			term: { 'lg-spa': 'Entrada congelada', 'lg-eng': 'Frozen input' },
			relations: [{ tipo: 'test24' }],
		},
		{
			tipo: TEXT,
			parent: SECTION,
			model: 'component_input_text',
			is_translatable: true,
			term: { 'lg-spa': 'Texto', 'lg-eng': 'Text' },
		},
		{
			tipo: DATE,
			parent: SECTION,
			model: 'component_date',
			term: { 'lg-spa': 'Fecha', 'lg-eng': 'Date' },
		},
		{
			tipo: NUMBER,
			parent: SECTION,
			model: 'component_number',
			term: { 'lg-spa': 'Número', 'lg-eng': 'Number' },
		},
	],
	records: [{ section_tipo: SECTION, section_id: ANCHOR }],
});

/** Freeze every object reachable from `value` (arrays, plain objects, Dates). */
function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
	}
	return value;
}

const target = (sectionId: number) => deepFreeze({ table: TABLE, sectionTipo: SECTION, sectionId });
const audit = () => deepFreeze({ userId: -1 });
/** `derived` carries the receipt OUT-PARAM by design (the drain fills it): not frozen. */
const derived = () => ({ actor: -1 });

// biome-ignore lint/suspicious/noExplicitAny: each driver receives the export it names.
type Door = (...args: any[]) => Promise<unknown>;

/**
 * One driver per chokepoint door, keyed EXACTLY like RECORD_WRITE_CHOKEPOINTS.
 * Every argument that carries a value is deep-frozen; each driver must return
 * normally (a refusal is not a pass: the driver asserts its door's success).
 */
const CASES: Record<string, (door: Door) => Promise<void>> = {
	'src/core/section_record/record_write.ts#persistRecordKeys': async (door) => {
		await door(
			target(A),
			deepFreeze([{ column: 'string', key: TEXT, value: [{ id: 1, lang: 'lg-spa', value: 'k' }] }]),
			audit(),
			derived(),
		);
	},
	'src/core/section_record/record_write.ts#persistModifiedStamp': async (door) => {
		await door(target(A), audit());
	},
	'src/core/section_record/record_write.ts#persistRecordColumns': async (door) => {
		await door(
			target(A),
			deepFreeze({ number: { [NUMBER]: [{ id: 1, value: 7 }] } }),
			audit(),
			derived(),
		);
	},
	'src/core/section/record/save_component.ts#saveComponentData': async (door) => {
		// set_data of an id-less date on the NON-sliced branch (the S1 path: the
		// id safety net and addTimeToDateItem), then an insert and an update.
		const setData = await door(
			deepFreeze({
				componentTipo: DATE,
				sectionTipo: SECTION,
				sectionId: A,
				lang: 'lg-nolan',
				userId: -1,
				changedData: [{ action: 'set_data', value: [{ start: { year: 1990 } }] }],
			}),
		);
		expect((setData as { ok: boolean }).ok).toBe(true);
		const insert = await door(
			deepFreeze({
				componentTipo: TEXT,
				sectionTipo: SECTION,
				sectionId: A,
				lang: 'lg-spa',
				userId: -1,
				changedData: [{ action: 'insert', value: { value: 'frozen' } }],
			}),
		);
		expect((insert as { ok: boolean }).ok).toBe(true);
		const update = await door(
			deepFreeze({
				componentTipo: NUMBER,
				sectionTipo: SECTION,
				sectionId: A,
				lang: 'lg-nolan',
				userId: -1,
				changedData: [{ action: 'update', id: 1, value: { id: 1, value: 8 } }],
			}),
		);
		expect((update as { ok: boolean }).ok).toBe(true);
	},
	'src/core/section/record/create_record.ts#createSectionRecord': async (door) => {
		const created = (await door(SECTION, -1, deepFreeze(new Date()), C, deepFreeze({}))) as number;
		expect(created).toBe(C);
	},
	'src/core/section/record/duplicate_record.ts#duplicateSectionRecord': async (door) => {
		const clone = (await door(
			SECTION,
			A,
			-1,
			deepFreeze(new Date()),
			new Set<string>(),
			deepFreeze({}),
		)) as number;
		expect(clone).toBeGreaterThan(0);
		await cleanScratchRecord(SECTION, clone, TABLE);
	},
	'src/core/section/record/delete_record.ts#deleteSectionRecord': async (door) => {
		const outcome = (await door(SECTION, C, -1, deepFreeze(new Date()), deepFreeze({}))) as {
			deleted?: boolean;
		};
		expect(await readMatrixRecord(TABLE, SECTION, C)).toBeNull();
		expect(outcome).toBeDefined();
	},
	'src/core/section_record/record_write.ts#persistRecordBirth': async (door) => {
		await door(
			target(BIRTH),
			deepFreeze({ number: { [NUMBER]: [{ id: 1, value: 3 }] } }),
			audit(),
			derived(),
		);
		expect(await readMatrixRecord(TABLE, SECTION, BIRTH)).not.toBeNull();
	},
	'src/core/section_record/record_write.ts#persistAppendedKeyItems': async (door) => {
		await door(
			target(A),
			'string',
			TEXT,
			deepFreeze([{ id: 90, lang: 'lg-eng', value: 'appended' }]),
			audit(),
			derived(),
		);
	},
	'src/core/section_record/record_write.ts#persistRelationRemovalKeys': async (door) => {
		await door(
			target(A),
			deepFreeze([{ column: 'number', key: NUMBER, value: [{ id: 1, value: 9 }] }]),
			audit(),
			derived(),
		);
	},
	'src/core/section_record/record_write.ts#persistRestoredKeys': async (door) => {
		await door(
			target(A),
			deepFreeze([{ column: 'number', key: NUMBER, value: [{ id: 1, value: 10 }] }]),
			audit(),
			derived(),
		);
	},
	'src/core/section_record/record_write.ts#requestCoveredSlotRecompute': async (door) => {
		// Takes no value: an address and the slots to queue. Frozen all the same.
		await door(target(A), audit(), derived(), deepFreeze([]));
	},
	'src/core/section_record/record_write.ts#persistObserverMirrorKeys': async (door) => {
		await door(
			target(A),
			deepFreeze([{ column: 'number', key: NUMBER, value: [{ id: 1, value: 11 }] }]),
			audit(),
			derived(),
		);
	},
	'src/core/section_record/record_write.ts#persistObserverResaveKeys': async (door) => {
		await door(
			target(A),
			deepFreeze([{ column: 'number', key: NUMBER, value: [{ id: 1, value: 12 }] }]),
			audit(),
			derived(),
		);
	},
};

/** The DATE component's stored items of a record read. */
function datesOf(record: { columns: Record<string, unknown> } | null): unknown[] | undefined {
	return (record?.columns.date as Record<string, unknown[]> | undefined)?.[DATE];
}

async function resolveDoor(key: string): Promise<Door> {
	const [file, name] = key.split('#') as [string, string];
	const module = (await import(`${REPO_ROOT}/${file}`)) as Record<string, unknown>;
	const door = module[name];
	if (typeof door !== 'function') throw new Error(`${key}: no such exported function`);
	return door as Door;
}

describe('write doors never write into their caller’s values (RCX-026)', () => {
	beforeAll(async () => {
		await ensureSituation(SITUATION);
		expect<unknown>(await getMatrixTableFromTipo(SECTION)).toBe(TABLE);
		await cleanScratchTipo(SECTION, TABLE);
		for (const id of [A, B]) {
			await createScratchRecord(
				SECTION,
				id,
				{
					number: { [NUMBER]: [{ id: 1, value: 1 }] },
					meta: { [NUMBER]: [{ count: 1 }] },
				},
				{ table: TABLE },
			);
		}
	});
	afterAll(async () => {
		await cleanScratchTipo(SECTION, TABLE);
		expect(await dropSituation(SITUATION)).toBe(0);
	});

	test('the door list is the chokepoint registry: one case per door, no case for a non-door', () => {
		expect(Object.keys(CASES).sort()).toEqual(Object.keys(RECORD_WRITE_CHOKEPOINTS).sort());
	});

	for (const key of Object.keys(CASES)) {
		test(`${key.split('#')[1]}: succeeds with deep-frozen inputs`, async () => {
			const drive = CASES[key];
			if (drive === undefined) throw new Error(`no case for ${key}`);
			await drive(await resolveDoor(key));
		});
	}

	test('the S1 shape: one shared candidate, two records — each stores its own unique ids, the candidate is untouched', async () => {
		// B already holds two dates (ids 1, 2) — exactly the finding's record B.
		await saveComponentData({
			componentTipo: DATE,
			sectionTipo: SECTION,
			sectionId: B,
			lang: 'lg-nolan',
			userId: -1,
			changedData: [
				{ action: 'set_data', value: [{ start: { year: 1700 } }, { start: { year: 1800 } }] },
			],
		});
		const candidate = { start: { year: 1990 } };
		const pristine = structuredClone(candidate);
		for (const id of [A, B]) {
			const stored = (datesOf(await readMatrixRecord(TABLE, SECTION, id)) ?? []) as unknown[];
			// propagate 'add': final = [...stored, candidate] — the SAME object each time.
			const outcome = await saveComponentData({
				componentTipo: DATE,
				sectionTipo: SECTION,
				sectionId: id,
				lang: 'lg-nolan',
				userId: -1,
				changedData: [{ action: 'set_data', value: [...stored, candidate] }],
			});
			expect(outcome.ok).toBe(true);
		}
		expect(candidate).toEqual(pristine);
		const bDates = (datesOf(await readMatrixRecord(TABLE, SECTION, B)) ?? []) as { id: number }[];
		expect(bDates).toHaveLength(3);
		const ids = bDates.map((item) => item.id);
		expect(new Set(ids).size).toBe(3);
	});
});

// Anti-vacuity: the TM rows this gate wrote are swept with the section.
afterAll(async () => {
	await sql`DELETE FROM matrix_time_machine WHERE section_tipo = ${SECTION}`;
});
