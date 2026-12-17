/**
 * RCZ-076 (RCY-135) — THE INT4 LAW AT THE ROW DOORS: an id past the int4
 * `section_id` column names no row, so it is ABSENT, never a `::int[]` cast that
 * aborts the statement (22003) as an untyped 500.
 *
 *   L1 a relation save whose locator section_id is past int4 — the save door's
 *      locator-target pre-lock (locator_targets.ts addressOf →
 *      matrix_write.ts lockMatrixRowsForKeyShare) — saves the dangling locator
 *      (save never refuses a locator to a missing record) instead of dying;
 *   L2 the lock door itself (groupRowsForLocking) drops such an id as a
 *      missing row: FOR UPDATE and FOR KEY SHARE answer, nothing locked;
 *   L3 the batch readers (matrix.ts readExistingSectionIds /
 *      readMatrixRecordBatch — a CSV import's id set) answer it absent.
 * Mutants (each red): addressOf without the int4 bound AND the lock door
 * without its drop (L1), the lock door's drop removed (L2), the readers' filter
 * removed (L3).
 *
 * Situation: a scratch test3 record (the canonical playground section; its
 * portal test80 targets test3), created and swept by this file.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	readExistingSectionIds,
	readMatrixRecord,
	readMatrixRecordBatch,
} from '../../src/core/db/matrix.ts';
import {
	lockMatrixRowsForKeyShare,
	lockMatrixRowsForUpdate,
} from '../../src/core/db/matrix_write.ts';
import { withTransaction } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const SECTION = 'test3';
const PORTAL = 'test80';
const PAST_INT4 = 3_000_000_000;
let host = 0;
let table = '';

beforeAll(async () => {
	await assertTestDatabase('locator_int4_bound_native');
	table = (await getMatrixTableFromTipo(SECTION)) ?? '';
	host = await createSectionRecord(SECTION, -1);
});

afterAll(async () => {
	if (host > 0) await deleteSectionRecord(SECTION, host, -1);
});

describe('RCZ-076: an id past int4 names no row', () => {
	test('L1 a relation save with a locator past int4 saves the dangling locator', async () => {
		const outcome = await saveComponentData({
			componentTipo: PORTAL,
			sectionTipo: SECTION,
			sectionId: host,
			lang: 'lg-nolan',
			changedData: [
				{
					action: 'insert',
					id: null,
					value: { type: 'dd151', section_tipo: SECTION, section_id: String(PAST_INT4) },
				} as never,
			],
			userId: -1,
		});
		expect(outcome.ok).toBe(true);
		// the stored row holds the dangling locator (never refused, never dropped)
		const stored = await readMatrixRecord(table, SECTION, host);
		const links = ((stored?.columns.relation as Record<string, unknown[]> | null)?.[PORTAL] ??
			[]) as { section_tipo?: unknown; section_id?: unknown }[];
		expect(
			links.some(
				(link) => link.section_tipo === SECTION && String(link.section_id) === String(PAST_INT4),
			),
		).toBe(true);
	});

	test('L2 the row lock doors drop it like a missing row', async () => {
		const rows = [
			{ table, sectionTipo: SECTION, sectionId: PAST_INT4 },
			{ table, sectionTipo: SECTION, sectionId: host },
		];
		const present = await withTransaction(async () => {
			await lockMatrixRowsForUpdate(rows);
			return lockMatrixRowsForKeyShare(rows);
		});
		expect(present.map((row) => row.sectionId)).toEqual([host]);
	});

	test('L3 the batch readers answer it absent', async () => {
		expect([...(await readExistingSectionIds(table, SECTION, [PAST_INT4, host]))]).toEqual([host]);
		expect([...(await readMatrixRecordBatch(table, SECTION, [PAST_INT4, host])).keys()]).toEqual([
			host,
		]);
	});
});
