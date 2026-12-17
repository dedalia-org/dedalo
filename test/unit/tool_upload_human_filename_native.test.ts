/**
 * TOOL_UPLOAD AND THE INGEST DOOR KEEP THE CURATOR'S FILE NAME (RCY-085 / RCX-090).
 *
 * The receiver records the name a file arrived with (staged_name_record.ts) and
 * the ingest answers it as `result.humanFileName`. Two doors still persisted
 * something else as the record's `original_file_name` (the provenance key the
 * client offers as the download name):
 *   - `tool_upload` passed `file_data.tmp_name` — the SANITIZED staged segment
 *     ('Mar_a_Pi_n.jpg');
 *   - `ingestAndPersist`'s record half, for a caller that states no name, fell
 *     back to `result.originalFileName` — the media identifier
 *     ('test99_test3_12.jpg').
 * Both legs stage the bytes through the REAL receiver (`receiveUpload`) with a
 * non-ASCII name, ingest through the real door, and read the STORED key back on
 * a scratch test3 record. Mutants: the tmp_name override restored → leg 1 red;
 * the record half defaulting to `result.originalFileName` → leg 2 red.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { ingestAndPersist } from '../../src/core/media/ingest/ingest_and_persist.ts';
import { receiveUpload } from '../../src/core/media/ingest/upload.ts';
import { resolveMediaPathOptions } from '../../src/core/media/ontology_path.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { readComponentItems } from '../../src/core/resolve/component_data.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import { mustGet } from '../helpers/assert.ts';

const SECTION = 'test3';
const IMAGE = 'test99';
const USER_ID = -1;
const ROOT: Principal = { userId: USER_ID, isGlobalAdmin: true, isDeveloper: true };
const HUMAN = 'María Piñón — anverso.jpg';
const KEY_DIRS: string[] = [];
const scratch: number[] = [];

/** The smallest byte run the receiver's sniffer takes for a JPEG. */
function jpegBytes(): Uint8Array {
	const head = [
		0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
		0x00, 0x01, 0x00, 0x00,
	];
	return new Uint8Array([...head, ...new Array<number>(32).fill(0), 0xff, 0xd9]);
}

/** Stage HUMAN through the real single-shot receiver; its answer is what the client relays. */
async function stage(): Promise<{
	keyDir: string;
	tmpName: string;
	extension: string;
	name: string;
}> {
	const keyDir = `rcy085_${crypto.randomUUID()}`;
	KEY_DIRS.push(keyDir);
	const staged = await receiveUpload(
		{
			keyDir,
			fileName: HUMAN,
			chunked: false,
			chunkIndex: 0,
			totalChunks: 1,
			blob: jpegBytes(),
			uploadId: crypto.randomUUID().replace(/-/g, ''),
			csrfToken: null,
		},
		USER_ID,
	);
	const tmpName = mustGet(staged.tmpName, 'staged tmp name');
	// The sanitized segment is NOT the name: the defect stored this.
	expect(tmpName).not.toBe(HUMAN);
	return {
		keyDir,
		tmpName,
		extension: mustGet(staged.extension, 'staged extension'),
		name: staged.name ?? '',
	};
}

async function storedOriginalFileName(sectionId: number): Promise<unknown> {
	const table = mustGet(await getMatrixTableFromTipo(SECTION), 'test3 table');
	const record = mustGet(await readMatrixRecord(table, SECTION, sectionId), 'scratch record');
	const items = (readComponentItems(record, IMAGE, 'component_image') ?? []) as Array<
		Record<string, unknown>
	>;
	return items[0]?.original_file_name;
}

beforeAll(async () => {
	await assertTestDatabase('tool_upload_human_filename_native');
});

afterAll(async () => {
	for (const sectionId of scratch) {
		await deleteSectionRecord(SECTION, sectionId, USER_ID);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[SECTION, sectionId],
		);
	}
	for (const keyDir of KEY_DIRS)
		rmSync(stagingDir(USER_ID, keyDir), { recursive: true, force: true });
}, 60_000);

describe('the stored original_file_name is the name the file arrived with (RCY-085)', () => {
	test('tool_upload process_uploaded_file — exactly the file_data the client relays', async () => {
		const sectionId = await createSectionRecord(SECTION, USER_ID);
		scratch.push(sectionId);
		const staged = await stage();
		const action = (await getLoadedTool('tool_upload'))?.module.apiActions.process_uploaded_file;
		if (action === undefined) throw new Error('tool_upload process_uploaded_file not loaded');
		const response = (await action.handler({
			principal: ROOT,
			userId: USER_ID,
			background: false,
			options: {
				tipo: IMAGE,
				section_tipo: SECTION,
				section_id: sectionId,
				file_data: {
					key_dir: staged.keyDir,
					tmp_name: staged.tmpName,
					extension: staged.extension,
					name: staged.name,
				},
			},
		})) as { ok?: boolean };
		expect(response.ok).toBe(true);
		expect(await storedOriginalFileName(sectionId)).toBe(HUMAN);
	}, 60_000);

	test('ingestAndPersist with no stated name — the record half reads the ingest’s answer', async () => {
		const sectionId = await createSectionRecord(SECTION, USER_ID);
		scratch.push(sectionId);
		const staged = await stage();
		const spec = mustGet(mediaTypeOf('component_image'), 'component_image spec');
		const pathOpts = await resolveMediaPathOptions(IMAGE, SECTION, sectionId);
		const result = await ingestAndPersist(
			{
				spec,
				identity: { componentTipo: IMAGE, sectionTipo: SECTION, sectionId, lang: null },
				pathOpts,
				userId: USER_ID,
				keyDir: staged.keyDir,
				tmpName: staged.tmpName,
				extension: staged.extension,
			},
			{ bulkProcessId: null },
		);
		// The two answers differ (the identifier vs the curator's name) …
		expect(result.originalFileName).toMatch(new RegExp(`^${IMAGE}_${SECTION}_${sectionId}\\.jpg$`));
		expect(result.humanFileName).toBe(HUMAN);
		// … and the provenance key carries the human one.
		expect(await storedOriginalFileName(sectionId)).toBe(HUMAN);
	}, 60_000);
});
