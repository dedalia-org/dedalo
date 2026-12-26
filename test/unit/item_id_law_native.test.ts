/**
 * GATE — THE ITEM-ID LAW (RCX-155, RCX-306, RCX-309; item_id_law.ts,
 * WC-2026-11-30-item-id-law).
 *
 *   A. A client id outside 1..ITEM_ID_MAX (or not an integer) is refused
 *      `request.invalid_data` before the transaction — the counter does not move.
 *      2147483647 used to raise it to int4 max and wedge every later insert.
 *   B. A save never leaves two items holding one (lang, id): an insert naming a
 *      stored id, an update re-addressing onto a sibling's id, a set_data that
 *      repeats an id — refused, nothing written. A duplicate ALREADY stored is
 *      not the save's doing: re-sending it is accepted. Translations share ids.
 *   C. add_new_element mints the link's id from the counter: a portal whose
 *      counter stands at 5 over one surviving item gets id 6, never max+1 = 2.
 *   D. A duplicate's counter never drops below its source's, nor below an id_key
 *      a copied frame pairs to (cloneItemCounters).
 *   E. allocateComponentItemId refuses a counter at the int4 ceiling TYPED,
 *      never Postgres 22003.
 *   F. An id-less update whose VALUE names a stored item addresses that item
 *      (the MCP door's documented shape) — replaced, never appended as a
 *      second item holding one id.
 *   G. (P3-29) An id-less item of a save is never minted an id a LATER change
 *      of the same save names: the save's own ids are absorbed before the first
 *      allocation. Red before: the id-less insert took counter+1, the next
 *      insert named counter+1, and leg B refused the whole save.
 *   H. (RDA-022) sort_data names the item to move; its value is never written.
 *   I. (RDA-039) The id-less items of a save take their ids in one statement.
 *   J. (RDA-204) The absent targets a save links are asked of the history in one statement.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { allocateComponentItemId, updateMatrixKeyData } from '../../src/core/db/matrix_write.ts';
import { runWithQueryTap } from '../../src/core/db/query_tap.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { cloneItemCounters } from '../../src/core/section/record/duplicate_record.ts';
import { ITEM_ID_MAX } from '../../src/core/section/record/item_id_law.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { cleanScratchRecord, createScratchRecord } from '../helpers/test_data.ts';

const TABLE = 'matrix_test';
const SECTION = 'test3'; // playground → matrix_test
const PORTAL = 'test80'; // component_portal → test3
const TEXT = 'test52'; // see beforeAll: proven translatable input_text below
const HOST = 900301;
const TARGET = 900302;
const OTHER_TARGET = 900303;
const created: number[] = [];

const linkTo = (id: number, sectionId: number) => ({
	id,
	type: 'dd151',
	section_id: sectionId,
	section_tipo: SECTION,
	from_component_tipo: PORTAL,
});

async function refusal(run: Promise<unknown>): Promise<string> {
	try {
		await run;
	} catch (error) {
		if (isDedaloError(error)) return error.code;
		throw error;
	}
	return 'no refusal';
}

async function stored(tipo: string, column: 'relation' | 'string') {
	const record = await readMatrixRecord(TABLE, SECTION, HOST);
	return {
		items: ((record?.columns[column] as Record<string, unknown[]> | null)?.[tipo] ?? []) as {
			id?: number;
			lang?: string;
			section_id?: number | string;
		}[],
		count: ((record?.columns.meta as Record<string, { count: number }[]> | null)?.[tipo]?.[0]
			?.count ?? null) as number | null,
	};
}

async function seedHost(): Promise<void> {
	await cleanScratchRecord(SECTION, HOST);
	await createScratchRecord(SECTION, HOST, {
		relation: { [PORTAL]: [linkTo(1, TARGET)] },
		string: {
			[TEXT]: [
				{ id: 1, lang: 'lg-spa', value: 'uno' },
				{ id: 2, lang: 'lg-spa', value: 'dos' },
			],
		},
		meta: { [PORTAL]: [{ count: 5 }], [TEXT]: [{ count: 2 }] },
	});
}

/** Replace the host's stored links (the seed holds one). */
async function createLinks(links: unknown[]): Promise<void> {
	await updateMatrixKeyData(TABLE, SECTION, HOST, 'relation', PORTAL, links);
}

const save = (tipo: string, lang: string, changedData: unknown[]) =>
	saveComponentData({
		componentTipo: tipo,
		sectionTipo: SECTION,
		sectionId: HOST,
		lang,
		userId: -1,
		changedData: changedData as never,
	});

describe('the item-id law', () => {
	beforeAll(async () => {
		for (const id of [TARGET, OTHER_TARGET]) {
			await cleanScratchRecord(SECTION, id);
			await createScratchRecord(SECTION, id);
		}
	});
	afterAll(async () => {
		for (const id of [...created, HOST, TARGET, OTHER_TARGET])
			await cleanScratchRecord(SECTION, id);
	});

	test('A. a client id outside 1..ITEM_ID_MAX is refused and the counter does not move', async () => {
		await seedHost();
		for (const id of [2147483647, ITEM_ID_MAX + 1, 0, -3, 1.5, 'abc']) {
			expect(
				await refusal(save(TEXT, 'lg-spa', [{ action: 'insert', value: { id, value: 'x' } }])),
			).toBe('request.invalid_data');
			expect(
				await refusal(save(TEXT, 'lg-spa', [{ action: 'set_data', value: [{ id, value: 'x' }] }])),
			).toBe('request.invalid_data');
		}
		expect((await stored(TEXT, 'string')).count).toBe(2);
		// The bound itself and a PHP-era numeric string are names a caller may use.
		expect(
			(await save(TEXT, 'lg-eng', [{ action: 'insert', value: { id: '7', value: 'seven' } }])).ok,
		).toBe(true);
		expect(
			(await save(TEXT, 'lg-eng', [{ action: 'insert', value: { id: ITEM_ID_MAX, value: 'max' } }]))
				.ok,
		).toBe(true);
		// …and the counter can still mint after the largest name a caller may use.
		expect(
			(await save(TEXT, 'lg-eng', [{ action: 'insert', value: { value: 'minted' } }])).ok,
		).toBe(true);
		const minted = (await stored(TEXT, 'string')).items.find(
			(item) => (item as { value?: string }).value === 'minted',
		);
		expect(minted?.id).toBe(ITEM_ID_MAX + 1);
	});

	test('B. no save introduces a duplicate (lang, id); a stored one may be re-sent; translations share', async () => {
		await seedHost();
		// insert naming a stored id of the same lang
		expect(
			await refusal(save(TEXT, 'lg-spa', [{ action: 'insert', value: { id: 1, value: 'x' } }])),
		).toBe('request.invalid_data');
		// update re-addressing item 1 onto item 2's id
		expect(
			await refusal(
				save(TEXT, 'lg-spa', [{ action: 'update', id: 1, value: { id: 2, value: 'x' } }]),
			),
		).toBe('request.invalid_data');
		// set_data repeating an id
		expect(
			await refusal(
				save(TEXT, 'lg-spa', [
					{
						action: 'set_data',
						value: [
							{ id: 3, value: 'a' },
							{ id: 3, value: 'b' },
						],
					},
				]),
			),
		).toBe('request.invalid_data');
		// relation insert naming the stored link's id
		expect(
			await refusal(
				save(PORTAL, 'lg-nolan', [{ action: 'insert', value: linkTo(1, OTHER_TARGET) }]),
			),
		).toBe('request.invalid_data');
		const after = await stored(TEXT, 'string');
		expect(after.items.map((item) => item.id)).toEqual([1, 2]);
		// A translation sharing id 1 in another language is the design, not a duplicate.
		expect(
			(await save(TEXT, 'lg-eng', [{ action: 'insert', value: { id: 1, value: 'one' } }])).ok,
		).toBe(true);
		// A duplicate already stored (legacy) is re-sent untouched: not this save's doing.
		await createScratchRecord(SECTION, HOST, {
			string: {
				[TEXT]: [
					{ id: 4, lang: 'lg-spa', value: 'a' },
					{ id: 4, lang: 'lg-spa', value: 'b' },
				],
			},
			meta: { [TEXT]: [{ count: 4 }] },
		});
		expect(
			(
				await save(TEXT, 'lg-spa', [
					{
						action: 'set_data',
						value: [
							{ id: 4, value: 'a' },
							{ id: 4, value: 'b2' },
						],
					},
				])
			).ok,
		).toBe(true);
	});

	test('C. add_new_element mints the link id from the counter, never max(stored)+1', async () => {
		await seedHost();
		const outcome = await saveComponentData({
			componentTipo: PORTAL,
			sectionTipo: SECTION,
			sectionId: HOST,
			lang: 'lg-nolan',
			userId: -1,
			principal: await resolvePrincipal(-1),
			changedData: [{ action: 'add_new_element', value: SECTION }] as never,
		});
		expect(outcome.ok).toBe(true);
		const newId = Number(outcome.created_section_id);
		created.push(newId);
		const link = (await stored(PORTAL, 'relation')).items.find(
			(item) => Number(item.section_id) === newId,
		);
		expect(link?.id).toBe(6);
	});

	test('D. a clone counts from max(source counter, copied ids, paired id_keys)', () => {
		const counters = cloneItemCounters({ [PORTAL]: [{ count: 5 }], test81: [{ count: 1 }] }, [
			{ column: 'relation', tipo: PORTAL, items: [{ id: 1 }] },
			{
				column: 'relation',
				tipo: 'test81',
				items: [
					{ id: 1, main_component_tipo: 'test82', id_key: 9 } as never,
					{ id: 2, main_component_tipo: PORTAL, id_key: 4 } as never,
				],
			},
			{ column: 'relation', tipo: 'test82', items: [{ id: 3 }] },
		]);
		expect(counters[PORTAL]).toEqual([{ count: 5 }]);
		expect(counters.test81).toEqual([{ count: 2 }]);
		expect(counters.test82).toEqual([{ count: 9 }]);
	});

	test('E. a counter at the int4 ceiling is refused typed, never Postgres 22003', async () => {
		await seedHost();
		await createScratchRecord(SECTION, HOST, { meta: { [TEXT]: [{ count: 2147483647 }] } });
		expect(await refusal(allocateComponentItemId(TABLE, SECTION, HOST, TEXT))).toBe(
			'internal.invariant',
		);
	});

	test('F. an id-less update whose value names a stored id replaces that item', async () => {
		await seedHost();
		const outcome = await save(TEXT, 'lg-spa', [
			{ action: 'update', id: null, value: { id: 2, lang: 'lg-spa', value: 'DOS' } },
		]);
		expect(outcome.ok).toBe(true);
		const after = await stored(TEXT, 'string');
		expect(after.items.map((item) => [item.id, (item as { value?: string }).value])).toEqual([
			[1, 'uno'],
			[2, 'DOS'],
		]);
		// A value naming NO stored item still appends, keeping its id.
		expect(
			(
				await save(TEXT, 'lg-spa', [
					{ action: 'update', id: null, value: { id: 9, value: 'nueve' } },
				])
			).ok,
		).toBe(true);
		expect((await stored(TEXT, 'string')).items.map((item) => item.id)).toEqual([1, 2, 9]);
	});

	test('G. the ids a save names are absorbed before it mints one (P3-29)', async () => {
		await seedHost(); // TEXT: items 1, 2; counter 2
		const outcome = await save(TEXT, 'lg-spa', [
			{ action: 'insert', value: { value: 'minted' } },
			{ action: 'insert', value: { id: 3, value: 'named' } },
		]);
		expect(outcome.ok, outcome.message).toBe(true);
		const after = await stored(TEXT, 'string');
		const idOf = (value: string) =>
			after.items.find((item) => (item as { value?: string }).value === value)?.id;
		expect(idOf('named')).toBe(3);
		expect(idOf('minted')).toBe(4); // past the named 3 — never re-minted
		expect(after.count).toBe(4);
		// set_data: the safety net's allocation for an id-less item skips the ids
		// the same array names, wherever they sit in it.
		const reset = await save(TEXT, 'lg-spa', [
			{
				action: 'set_data',
				value: [{ value: 'first' }, { id: 6, value: 'sixth' }],
			},
		]);
		expect(reset.ok, reset.message).toBe(true);
		const written = (await stored(TEXT, 'string')).items.filter(
			(item) => item.lang === 'lg-spa' || item.lang === undefined,
		);
		const ids = written.map((item) => item.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect(written.find((item) => (item as { value?: string }).value === 'first')?.id).toBe(7);
	});

	test('H. a reorder moves the STORED item: nothing the client wrote on it is kept (RDA-022)', async () => {
		await seedHost();
		await createLinks([linkTo(1, TARGET), linkTo(2, OTHER_TARGET)]);
		const before = await stored(PORTAL, 'relation');
		const outcome = await save(PORTAL, 'lg-nolan', [
			{
				action: 'sort_data',
				source_key: 0,
				target_key: 1,
				value: { ...linkTo(2147483647, TARGET), type: 'dd48', lang: 'lg-spa', value: 'planted' },
			},
		]);
		expect(outcome.ok, outcome.message).toBe(true);
		const after = await stored(PORTAL, 'relation');
		expect(after.items).toEqual([before.items[1], before.items[0]] as never);
		expect(after.count).toBe(5); // 2147483647 raised it to the int4 ceiling
		// …and the component can still mint an item.
		expect(
			(
				await save(PORTAL, 'lg-nolan', [
					{ action: 'insert', value: { ...linkTo(1, HOST), id: undefined } },
				])
			).ok,
		).toBe(true);
		// A literal has no reorder: the arm wrote the client's object into it.
		await seedHost();
		const texts = await stored(TEXT, 'string');
		expect(
			await refusal(
				save(TEXT, 'lg-spa', [
					{ action: 'sort_data', source_key: 0, target_key: 1, value: { id: 2147483647 } },
				]),
			),
		).toBe('request.invalid_data');
		expect(await stored(TEXT, 'string')).toEqual(texts);
	});

	test('I. the ids of one save cost ONE statement, however many items need one (RDA-039)', async () => {
		const statements = async (changedData: unknown[]) => {
			await seedHost();
			const { result, report } = await runWithQueryTap('rda039', () =>
				save(TEXT, 'lg-eng', changedData),
			);
			expect(result.ok, result.message).toBe(true);
			return report.count;
		};
		const texts = (count: number) =>
			Array.from({ length: count }, (_, index) => ({ value: `t${index}` }));
		const shapes: Record<string, (count: number) => unknown[]> = {
			set_data: (count) => [{ action: 'set_data', value: texts(count) }],
			insert: (count) => texts(count).map((value) => ({ action: 'insert', value })),
		};
		for (const [shape, changes] of Object.entries(shapes)) {
			await statements(changes(3)); // warm the caches
			const few = await statements(changes(3)); // more than the two Spanish texts: one mints
			expect(await statements(changes(60)), shape).toBe(few);
			// FLOOR: the 60 items were stored: a set_data names the first two as their Spanish
			// texts are (RDF-34); every other item has its own id past the counter.
			const shared = shape === 'set_data' ? 2 : 0;
			const { items, count } = await stored(TEXT, 'string');
			const minted = items.filter((item) => item.lang === 'lg-eng').map((item) => item.id);
			expect(minted).toEqual(Array.from({ length: 60 }, (_, index) => 3 - shared + index));
			expect(count).toBe(62 - shared);
		}
	});

	test('J. links to records that do not exist yet are asked of the history in ONE statement (RDA-204)', async () => {
		const FIRST = 940_000_000;
		const dangling = (count: number) =>
			Array.from({ length: count }, (_, index) => linkTo(index + 1, FIRST + index));
		const historyReads = async (count: number) => {
			await seedHost();
			const { result, report } = await runWithQueryTap(`rda204 ${count}`, () =>
				save(PORTAL, 'lg-nolan', [{ action: 'set_data', value: dangling(count) }]),
			);
			expect(result.ok, result.message).toBe(true);
			expect((await stored(PORTAL, 'relation')).items).toHaveLength(count); // allowed, all stored
			return report.callers
				.filter((caller) => caller.frames.includes('assertAddedLocatorTargetsLive'))
				.reduce((sum, caller) => sum + caller.count, 0);
		};
		const few = await historyReads(2);
		expect(few).toBeGreaterThan(0); // FLOOR: the filter finds the check
		expect(await historyReads(60)).toBe(few);

		// One DELETED record among them still refuses the save, wherever it sits.
		await seedHost();
		const gone = await createSectionRecord(SECTION, -1);
		await deleteSectionRecord(SECTION, gone, -1);
		created.push(gone);
		const links = dangling(5);
		links.splice(3, 0, linkTo(9, gone));
		expect(await refusal(save(PORTAL, 'lg-nolan', [{ action: 'set_data', value: links }]))).toBe(
			'relation.target_deleted',
		);
		expect((await stored(PORTAL, 'relation')).items).toHaveLength(1); // the seed's
	}, 60_000);
});
