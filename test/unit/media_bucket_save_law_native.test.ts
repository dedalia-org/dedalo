/**
 * RCZ-124 residual — THE PATH LAW AT THE SAVE DOOR for every media component's
 * `properties.additional_path` sibling (stem_rules.ts assertMediaBucketValues).
 *
 * Before: only an image_id image's bucket sibling reached a judge. An av / 3d
 * declaring `additional_path` let an editor store 'box#1' or '../x', and every later
 * read of the record failed on the path (the emit now falls soft — RCZ-124 — and
 * this stops the value at the write). The sibling is also routed off the atomic
 * append (`isImageIdSibling` — the routing question), so an INSERT is judged too.
 *
 * Situation: scratch TLD `zzmbk` (a section with an av and a 3d, each naming an
 * input_text sibling as its folder), built here, torn down after.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { resolveMediaPathOptions } from '../../src/core/media/ontology_path.ts';
import { buildMediaLocation } from '../../src/core/media/path.ts';
import { isImageIdSibling } from '../../src/core/media/stem_rules.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import {
	deleteSectionData,
	deleteSectionRecord,
} from '../../src/core/section/record/delete_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { assertColumnStemRules } from '../../src/core/section_record/record_write.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { refusalOf } from '../helpers/refusal.ts';

const USER_ID = -1;
const SECTION = 'zzmbk1';
const AV = 'zzmbk3';
const AV_FOLDER = 'zzmbk4';
const MODEL_3D = 'zzmbk5';
const FOLDER_3D = 'zzmbk6';
const PLAIN_TEXT = 'zzmbk7';
const IMAGE = 'zzmbk8';
const IMAGE_STEM = 'zzmbk9';
const IMAGE_FOLDER = 'zzmbk10';

const ONTOLOGY = situation({
	name: 'media bucket save law',
	tld: 'zzmbk',
	nodes: [
		{
			tipo: SECTION,
			parent: 'test1',
			model: 'section',
			order_number: 94,
			term: { 'lg-eng': 'media bucket law — section' },
			relations: [{ tipo: 'test24' }],
		},
		{ tipo: 'zzmbk2', parent: SECTION, model: 'section_group', order_number: 1 },
		{
			tipo: AV,
			parent: 'zzmbk2',
			model: 'component_av',
			order_number: 1,
			properties: { max_items_folder: 1000, additional_path: AV_FOLDER },
		},
		{ tipo: AV_FOLDER, parent: 'zzmbk2', model: 'component_input_text', order_number: 2 },
		{
			tipo: MODEL_3D,
			parent: 'zzmbk2',
			model: 'component_3d',
			order_number: 3,
			properties: { max_items_folder: 1000, additional_path: FOLDER_3D },
		},
		{ tipo: FOLDER_3D, parent: 'zzmbk2', model: 'component_input_text', order_number: 4 },
		{ tipo: PLAIN_TEXT, parent: 'zzmbk2', model: 'component_input_text', order_number: 5 },
		{
			tipo: IMAGE,
			parent: 'zzmbk2',
			model: 'component_image',
			order_number: 6,
			properties: { max_items_folder: 1000, image_id: IMAGE_STEM, additional_path: IMAGE_FOLDER },
		},
		{ tipo: IMAGE_STEM, parent: 'zzmbk2', model: 'component_input_text', order_number: 7 },
		{ tipo: IMAGE_FOLDER, parent: 'zzmbk2', model: 'component_input_text', order_number: 8 },
	],
});

const scratch: number[] = [];

beforeAll(async () => {
	await ensureSituation(ONTOLOGY);
});

afterAll(async () => {
	for (const sectionId of scratch) {
		await deleteSectionRecord(SECTION, sectionId, USER_ID);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[SECTION, sectionId],
		);
	}
	expect(await dropSituation(ONTOLOGY)).toBe(0);
});

function save(sectionId: number, tipo: string, action: 'set_data' | 'insert', value: string) {
	const item = { value, lang: 'lg-nolan' };
	return saveComponentData({
		componentTipo: tipo,
		sectionTipo: SECTION,
		sectionId,
		lang: 'lg-nolan',
		changedData: [
			action === 'set_data'
				? { action, id: null, value: [item] }
				: { action, id: null, value: item },
		],
		userId: USER_ID,
	});
}

async function stored(sectionId: number, tipo: string): Promise<unknown> {
	const table = await getMatrixTableFromTipo(SECTION);
	if (table === null) throw new Error('no matrix table');
	const record = await readMatrixRecord(table, SECTION, sectionId);
	return (record?.columns.string as Record<string, unknown> | null)?.[tipo] ?? null;
}

describe('RCZ-124 residual: an additional_path sibling of ANY media component obeys the path law at the save', () => {
	test('av and 3d folders the path builder refuses are never stored — set_data AND insert', async () => {
		const sectionId = await createSectionRecord(SECTION, USER_ID);
		scratch.push(sectionId);
		for (const [tipo, bad] of [
			[AV_FOLDER, 'box#1'],
			[AV_FOLDER, '../x'],
			[AV_FOLDER, 'a"b'],
			[FOLDER_3D, '50%'],
			[FOLDER_3D, 'x/../../y'],
		] as const) {
			const refusal = await refusalOf(save(sectionId, tipo, 'set_data', bad));
			expect(refusal.code, `${tipo} '${bad}'`).toBe('media.invalid_identifier');
			// the INSERT is routed off the atomic append and judged the same way
			expect((await refusalOf(save(sectionId, tipo, 'insert', bad))).code).toBe(
				'media.invalid_identifier',
			);
			expect(await stored(sectionId, tipo)).toBeNull();
		}
	});

	test('a folder the law admits saves; a plain text (no media names it) is not judged', async () => {
		const sectionId = await createSectionRecord(SECTION, USER_ID);
		scratch.push(sectionId);
		await save(sectionId, AV_FOLDER, 'set_data', 'box_1/inv 2');
		expect(JSON.stringify(await stored(sectionId, AV_FOLDER))).toContain('box_1/inv 2');
		await save(sectionId, PLAIN_TEXT, 'set_data', 'box#1');
		expect(JSON.stringify(await stored(sectionId, PLAIN_TEXT))).toContain('box#1');
		expect(await isImageIdSibling(SECTION, AV_FOLDER)).toBe(true);
		expect(await isImageIdSibling(SECTION, FOLDER_3D)).toBe(true);
		expect(await isImageIdSibling(SECTION, PLAIN_TEXT)).toBe(false);
	});

	test("an image_id image's folder is judged at the save too; a WHOLE-COLUMN door puts a held value back unjudged", async () => {
		const sectionId = await createSectionRecord(SECTION, USER_ID);
		scratch.push(sectionId);
		expect((await refusalOf(save(sectionId, IMAGE_FOLDER, 'set_data', 'box#1'))).code).toBe(
			'media.invalid_identifier',
		);
		// The TM section restore / undelete / archive restore carry a value the record HELD
		// (PHP-era, or stored before this law): never refused for it (emit reads it soft).
		const table = await getMatrixTableFromTipo(SECTION);
		if (table === null) throw new Error('no matrix table');
		const held = { string: { [IMAGE_FOLDER]: [{ value: 'box#1', lang: 'lg-nolan' }] } };
		await withTransaction(() =>
			assertColumnStemRules({ table, sectionTipo: SECTION, sectionId }, held as never, 'test'),
		);
	});
});

/** Plant a file at a component's address of the record, and the item that says so. */
async function plantMedia(sectionId: number, tipo: string, model: string, quality: string) {
	const spec = mediaTypeOf(model);
	if (spec === null) throw new Error(`no media type for ${model}`);
	const identity = { componentTipo: tipo, sectionTipo: SECTION, sectionId, lang: null };
	const pathOpts = await resolveMediaPathOptions(tipo, SECTION, sectionId);
	const file = buildMediaLocation(spec, identity, quality, spec.defaultExtension, pathOpts);
	if (existsSync(file.absolutePath)) throw new Error(`not adopting ${file.absolutePath}`);
	mkdirSync(dirname(file.absolutePath), { recursive: true });
	writeFileSync(file.absolutePath, 'the lock asks only whether the file exists');
	const table = await getMatrixTableFromTipo(SECTION);
	await sql.unsafe(
		`UPDATE "${table}" SET media = coalesce(media, '{}'::jsonb) || $3::text::jsonb WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, JSON.stringify({ [tipo]: [{ id: 1, files_info: [] }] })],
	);
	return file;
}

describe('RDA-686: a media folder does not change under existing files, whatever the model', () => {
	test.each([
		[AV, 'component_av', AV_FOLDER, 'original'],
		[AV, 'component_av', AV_FOLDER, '404'],
		[MODEL_3D, 'component_3d', FOLDER_3D, 'web'],
	])(
		'%s (%s): the folder is locked while a file exists, and free after',
		async (tipo, model, folder, quality) => {
			const sectionId = await createSectionRecord(SECTION, USER_ID);
			scratch.push(sectionId);
			await save(sectionId, folder, 'set_data', 'cession_2025');
			const file = await plantMedia(sectionId, tipo, model, quality);
			try {
				expect(file.relativePath).toContain('/cession_2025/');
				const refusal = await refusalOf(save(sectionId, folder, 'set_data', 'cession_2026'));
				expect(refusal.code).toBe('media.stem_locked');
				expect(JSON.stringify(await stored(sectionId, folder))).toContain('cession_2025');
				// the same folder in another spelling is no change; another field is not judged
				await save(sectionId, folder, 'set_data', '/cession_2025/');
				await save(sectionId, PLAIN_TEXT, 'set_data', 'free');
			} finally {
				rmSync(file.absolutePath, { force: true });
			}
			await save(sectionId, folder, 'set_data', 'cession_2026');
			expect(JSON.stringify(await stored(sectionId, folder))).toContain('cession_2026');
		},
	);

	test('a data wipe empties the folder with the files it retires', async () => {
		const sectionId = await createSectionRecord(SECTION, USER_ID);
		scratch.push(sectionId);
		await save(sectionId, AV_FOLDER, 'set_data', 'wipe_box');
		await save(sectionId, IMAGE_STEM, 'set_data', `wiped_${sectionId}`);
		const files = [
			await plantMedia(sectionId, AV, 'component_av', '404'),
			await plantMedia(sectionId, IMAGE, 'component_image', 'original'),
		];
		await deleteSectionData(SECTION, sectionId, USER_ID);
		expect(files.map((file) => existsSync(file.absolutePath))).toEqual([false, false]);
		expect(await stored(sectionId, AV_FOLDER)).toBeNull();
	});
});
