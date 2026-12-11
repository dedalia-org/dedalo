/**
 * MCP UPLOAD KEEPS THE CURATOR'S FILE NAME (RCY-085 / RCX-090).
 *
 * `dedalo_upload_media` (in-app assistant, agent_apply, stdio MCP) knows the
 * name the caller gave the file — the base64 `filename`, or the drop-box file's
 * own name — but persisted the deterministic media identifier
 * ('test3_test99_12.jpg') as the record's `original_file_name`, the provenance
 * key the client offers as the download name. The door now states the human
 * name to the ingest; this gate reads the STORED key back through the real door
 * on a scratch test3 record, with a non-ASCII name and a path-shaped one (only
 * the last segment is a file name).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { uploadMedia } from '../../src/ai/mcp/tools/media.ts';
import { config } from '../../src/config/config.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { readComponentItems } from '../../src/core/resolve/component_data.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';

const SECTION = 'test3';
const IMAGE = 'test99';
const USER_ID = -1;

/** The smallest byte run the receiver's sniffer takes for a JPEG. */
function jpegBase64(): string {
	const head = [
		0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
		0x00, 0x01, 0x00, 0x00,
	];
	return Buffer.from([...head, ...new Array<number>(32).fill(0), 0xff, 0xd9]).toString('base64');
}

/** Every file under the suite media root (it is marked and test-only). */
function filesUnder(root: string): Set<string> {
	const found = new Set<string>();
	if (root === '') return found;
	const walk = (dir: string) => {
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = join(dir, entry);
			if (statSync(path).isDirectory()) walk(path);
			else found.add(path);
		}
	};
	walk(root);
	return found;
}

const scratch: number[] = [];
const MEDIA_ROOT = config.media.rootPath ?? '';
const mediaBefore = filesUnder(MEDIA_ROOT);

afterAll(async () => {
	for (const sectionId of scratch) {
		await deleteSectionRecord(SECTION, sectionId, USER_ID);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[SECTION, sectionId],
		);
	}
	for (const path of filesUnder(MEDIA_ROOT)) {
		if (!mediaBefore.has(path)) rmSync(path, { force: true });
	}
}, 60_000);

async function storedOriginalFileName(sectionId: number): Promise<unknown> {
	const table = await getMatrixTableFromTipo(SECTION);
	if (table === null) throw new Error('test3 has no matrix table');
	const record = await readMatrixRecord(table, SECTION, sectionId);
	if (record === null) throw new Error(`test3/${sectionId} not found`);
	const items = (readComponentItems(record, IMAGE, 'component_image') ?? []) as Array<
		Record<string, unknown>
	>;
	return items[0]?.original_file_name;
}

describe('dedalo_upload_media stores the caller’s file name (RCY-085)', () => {
	for (const [given, expected] of [
		['María Piñón.jpg', 'María Piñón.jpg'],
		['scans/2026/Moneda — anverso.jpg', 'Moneda — anverso.jpg'],
	] as const) {
		test(`base64 '${given}' → original_file_name '${expected}'`, async () => {
			const sectionId = await createSectionRecord(SECTION, USER_ID);
			scratch.push(sectionId);
			const result = await uploadMedia(await resolvePrincipal(USER_ID), {
				section_tipo: SECTION,
				section_id: sectionId,
				field: IMAGE,
				source: { kind: 'base64', data: jpegBase64(), filename: given },
			});
			expect(result.section_id).toBe(sectionId);
			const stored = await storedOriginalFileName(sectionId);
			// Not the deterministic identifier the record used to get.
			expect(stored).not.toMatch(/^test99_test3_\d+\.jpg$/);
			expect(stored).toBe(expected);
		}, 60_000);
	}
});

describe('dedalo_upload_media: the ontology decides the media language; notices reach the agent (RCY-062)', () => {
	test("a lang named for NON-translatable media is ignored: no '_lg-' file, no lang item", async () => {
		const sectionId = await createSectionRecord(SECTION, USER_ID);
		scratch.push(sectionId);
		const result = await uploadMedia(await resolvePrincipal(USER_ID), {
			section_tipo: SECTION,
			section_id: sectionId,
			field: IMAGE,
			source: { kind: 'base64', data: jpegBase64(), filename: 'any.jpg' },
			lang: 'lg-zzz',
		});
		// The result carries the notices channel (empty: a JPEG replaces no transcription).
		expect(result.notices).toEqual([]);
		const table = await getMatrixTableFromTipo(SECTION);
		const record = await readMatrixRecord(table as string, SECTION, sectionId);
		const items = (readComponentItems(record as never, IMAGE, 'component_image') ?? []) as Array<
			Record<string, unknown>
		>;
		expect(items.length).toBe(1);
		expect(items[0]?.lang ?? null).not.toBe('lg-zzz');
		const minted = [...filesUnder(MEDIA_ROOT)].filter(
			(path) => !mediaBefore.has(path) && path.includes(`_${sectionId}`),
		);
		expect(minted.length).toBeGreaterThan(0);
		expect(minted.filter((path) => path.includes('_lg-zzz'))).toEqual([]);
	}, 60_000);
});
