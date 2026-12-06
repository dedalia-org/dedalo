/**
 * THE UPLOAD WRITE-BACK IS HISTORY (owner ruling 2026-12-06).
 *
 * `persistUploadedMedia` records what a person uploaded (the name keys, the
 * item it may create), so it writes the save path's Time Machine row — the
 * run's undo-log pair inside a run (gated in tool_import_files_bounds_native /
 * tool_numisdata_acquisition_commit_native), a plain visible row with
 * `bulk_process_id` null outside one. This gate is the OUTSIDE-a-run half and
 * what the Time Machine panel then does with such a row:
 *
 *   1. every upload writes ONE visible row, author = the uploader, bulk null;
 *   2. the panel's list (readTimeMachineData, per-component locator) lists them,
 *      its count twin agrees, and the preview (readComponentData data_source
 *      'tm') reads each one;
 *   3. apply_value of the FIRST upload's row restores that item — a well-formed
 *      stored media item (files_info array + the v1 name keys), audited by its
 *      own row — and touches no file: a restore puts back the record's account
 *      of the upload, never bytes (the replaced original lives in `deleted/`,
 *      tool_media_versions' sync_files reconciles files_info with the disk).
 *
 * Scratch: test3 records, torn down with their TM rows.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { readStoredMediaItems } from '../../src/core/media/tool_support.ts';
import { persistUploadedMedia } from '../../src/core/media/tools/files_info_persist.ts';
import { countTimeMachineData, readTimeMachineData } from '../../src/core/resolve/read_tm.ts';
import { readComponentData } from '../../src/core/section/read.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { toolTimeMachineApplyValue } from '../../tools/tool_time_machine/server/tool_time_machine.ts';

const SECTION = 'test3';
/** test99 — the playground's image component (non-translatable: item id 1). */
const IMAGE = 'test99';
const USER_ID = -1;
const scratchIds: number[] = [];

interface TmRow {
	id: number;
	user_id: number | null;
	bulk_process_id: number | null;
	data: unknown;
}

async function visibleMediaRows(sectionId: number): Promise<TmRow[]> {
	return (await sql.unsafe(
		`SELECT id, user_id, bulk_process_id, data FROM matrix_time_machine
		  WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3 AND tm_role IS NULL
		  ORDER BY id`,
		[SECTION, sectionId, IMAGE],
	)) as TmRow[];
}

async function upload(sectionId: number, name: string): Promise<void> {
	await persistUploadedMedia({
		sectionTipo: SECTION,
		sectionId,
		componentTipo: IMAGE,
		lang: null,
		audit: { userId: USER_ID, bulkProcessId: null },
		filesInfo: [],
		originalFileName: name,
		originalNormalizedName: `${IMAGE}_${SECTION}_${sectionId}.jpg`,
	});
}

afterAll(async () => {
	for (const id of scratchIds) {
		await deleteSectionRecord(SECTION, id, USER_ID);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[SECTION, id],
		);
	}
});

describe('the upload write-back outside a run — a Time Machine row the panel can list, preview and restore', () => {
	test('one visible row per upload (bulk null, author = uploader); listed, previewed, restorable', async () => {
		const sectionId = await createSectionRecord(SECTION, USER_ID);
		scratchIds.push(sectionId);

		await upload(sectionId, 'first.jpg');
		await upload(sectionId, 'second.jpg');

		// 1. One visible row per upload, attributed, no run.
		const rows = await visibleMediaRows(sectionId);
		expect(rows).toHaveLength(2);
		for (const row of rows) {
			expect(row.bulk_process_id).toBeNull();
			expect(Number(row.user_id)).toBe(USER_ID);
		}
		expect(JSON.stringify(rows[0]?.data)).toContain('first.jpg');
		expect(JSON.stringify(rows[1]?.data)).toContain('second.jpg');

		// 2. The panel's per-component list serves both, and its count agrees.
		const sqo = {
			filter_by_locators: [{ section_tipo: SECTION, section_id: sectionId, tipo: IMAGE }],
			limit: 50,
			offset: 0,
		};
		const { data } = await readTimeMachineData({ sqo, source: { lang: 'lg-nolan' } } as never);
		const listed = ((data[0] as { entries?: { section_id: number }[] }).entries ?? []).map(
			(entry) => Number(entry.section_id),
		);
		expect(listed.sort()).toEqual(rows.map((row) => Number(row.id)).sort());
		expect(await countTimeMachineData({ sqo } as never)).toBe(2);
		// The preview pane reads each row as the component's data.
		for (const row of rows) {
			const preview = (await readComponentData({
				source: {
					tipo: IMAGE,
					section_tipo: SECTION,
					section_id: sectionId,
					lang: 'lg-nolan',
					data_source: 'tm',
					matrix_id: row.id,
				},
			} as never)) as unknown[];
			expect(preview.length, `preview of TM row ${row.id} is empty`).toBeGreaterThan(0);
		}

		// 3. Restore the FIRST upload's row.
		await toolTimeMachineApplyValue({
			principal: await resolvePrincipal(USER_ID),
			userId: USER_ID,
			options: {
				section_tipo: SECTION,
				section_id: sectionId,
				tipo: IMAGE,
				lang: 'lg-nolan',
				matrix_id: Number(rows[0]?.id),
			},
			background: false,
		} as never);
		const items = await readStoredMediaItems(SECTION, sectionId, IMAGE);
		expect(items).toHaveLength(1);
		expect(items[0]?.id).toBe(1);
		expect(Array.isArray(items[0]?.files_info)).toBe(true);
		expect(JSON.stringify(items[0])).toContain('first.jpg');
		expect(JSON.stringify(items[0])).not.toContain('second.jpg');
		// The restore is history too: a third visible row, holding the restored item.
		const after = await visibleMediaRows(sectionId);
		expect(after).toHaveLength(3);
		expect(JSON.stringify(after[2]?.data)).toContain('first.jpg');
	}, 60000);
});
