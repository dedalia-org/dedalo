/**
 * A TRANSLATABLE IMAGE'S SVG ENVELOPE IS PER LANGUAGE (owner ruling 2026-12-06,
 * WC-2026-12-06-translatable-image-svg-envelope; follows
 * WC-2026-12-06-translatable-media-lanes).
 *
 * Every envelope WRITER already names the file by the item's own language, the
 * identity of the raster it wraps (`<tipo>_<section>_<id>_<lang>.svg`: the layer
 * save persistSvgEnvelopesForKeys, the regenerate createDefaultSvgFile, the
 * repair sweep, the duplicate clone). The READ (`base_svg_url`, the media emit)
 * asked for `lang: null` — the lang-less `<…>.svg` no translatable image has —
 * so a translatable image's edit view showed no envelope at all, and a stray
 * lang-less envelope (one drawn before the key was made translatable) would have
 * overlaid every language's raster.
 *
 * Contract: a translatable image's `base_svg_url` is the envelope of the item the
 * client edits (entries[0], the view language's item — viewLanguageFirst); an
 * untagged item's is the lang-less one (its files carry no language); a
 * language with no envelope of its own answers null, never another language's
 * or the lang-less one. A non-translatable image keeps the lang-less envelope.
 *
 * Scratch: TLD `zzmisvg` (dropped after), records created at runtime, envelopes
 * written through the ONE envelope write door into the suite's marked media
 * root and removed after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { resolveMediaPathOptions } from '../../src/core/media/ontology_path.ts';
import { svgOverlayLocation, writeSvgEnvelope } from '../../src/core/media/svg_overlay.ts';
import { persistUploadedMedia } from '../../src/core/media/tools/files_info_persist.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { readComponentData } from '../../src/core/section/read.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	countActivityRows,
	countRecordActivityRows,
	sweepActivityRows,
	sweepRecordActivityRows,
} from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';

const SECTION = 'zzmisvg1';
/** The translatable image. */
const TRANSLATABLE = 'zzmisvg3';
/** The non-translatable image (control). */
const PLAIN = 'zzmisvg4';
const USER_ID = -1;
const image = mustGet(mediaTypeOf('component_image'), 'the component_image spec');

const ONTOLOGY = situation({
	name: 'translatable image svg envelope',
	tld: 'zzmisvg',
	nodes: [
		{ tipo: SECTION, parent: 'test1', model: 'section', order_number: 97 },
		{ tipo: 'zzmisvg2', parent: SECTION, model: 'section_group', order_number: 1 },
		{
			tipo: TRANSLATABLE,
			parent: 'zzmisvg2',
			model: 'component_image',
			order_number: 1,
			is_translatable: true,
		},
		{ tipo: PLAIN, parent: 'zzmisvg2', model: 'component_image', order_number: 2 },
	],
});

const scratch: number[] = [];
const planted: string[] = [];

/** An envelope whose body names `marker` (a valid, inert svg). */
function envelope(marker: string): string {
	return `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10"><g id="${marker}"/></svg>`;
}

async function mint(): Promise<number> {
	const id = await createSectionRecord(SECTION, USER_ID);
	scratch.push(id);
	return id;
}

async function upload(tipo: string, sectionId: number, lang: string | null): Promise<void> {
	await persistUploadedMedia({
		sectionTipo: SECTION,
		sectionId,
		componentTipo: tipo,
		lang,
		audit: { userId: USER_ID, bulkProcessId: null },
		filesInfo: [],
		originalFileName: `${lang ?? 'none'}.jpg`,
		originalNormalizedName: `${tipo}_${SECTION}_${sectionId}.jpg`,
	});
}

/** Store `items` as the key's raw value (a shape no upload door writes), on the marked suite DB. */
async function storeItems(tipo: string, sectionId: number, items: unknown[]): Promise<void> {
	await assertTestDatabase('media_translatable_svg_envelope_native: raw item shape');
	const table = mustGet(await getMatrixTableFromTipo(SECTION), 'the matrix table');
	await sql.unsafe(
		`UPDATE ${table} SET media = jsonb_set(coalesce(media, '{}'::jsonb), ARRAY[$1], $2::text::jsonb)
		  WHERE section_tipo = $3 AND section_id = $4`,
		[tipo, JSON.stringify(items), SECTION, sectionId],
	);
}

/** Plant the envelope of `lang` through the one write door; answers its file name. */
async function plant(tipo: string, sectionId: number, lang: string | null): Promise<string> {
	const identity = { componentTipo: tipo, sectionTipo: SECTION, sectionId, lang };
	const pathOpts = await resolveMediaPathOptions(tipo, SECTION, sectionId);
	const path = await writeSvgEnvelope(image, identity, pathOpts, envelope(lang ?? 'none'));
	planted.push(path);
	return svgOverlayLocation(image, identity, pathOpts).relativePath.split('/').pop() as string;
}

/** The edit read's `base_svg_url` of `tipo`, viewed in `lang`. */
async function baseSvgUrl(tipo: string, sectionId: number, lang: string): Promise<string | null> {
	const read = (await readComponentData({
		source: { tipo, section_tipo: SECTION, section_id: sectionId, lang, mode: 'edit' },
	} as never)) as unknown;
	const list = (Array.isArray(read) ? read : ((read as { data?: unknown[] }).data ?? [])) as {
		tipo?: string;
		base_svg_url?: string | null;
	}[];
	return (
		mustGet(
			list.find((entry) => entry.tipo === tipo),
			'the component data item',
		).base_svg_url ?? null
	);
}

/** The file name a `base_svg_url` serves (`?dv=` dropped); null stays null. */
function served(url: string | null): string | null {
	return url === null ? null : (url.split('?')[0]?.split('/').pop() ?? null);
}

beforeAll(async () => {
	await ensureSituation(ONTOLOGY);
});

afterAll(async () => {
	for (const path of planted) rmSync(path, { force: true });
	for (const id of scratch) {
		await deleteSectionRecord(SECTION, id, USER_ID);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[SECTION, id],
		);
	}
	await sweepActivityRows(SECTION, scratch);
	await sweepRecordActivityRows(SECTION, scratch);
	expect(await countActivityRows(SECTION, scratch)).toBe(0);
	expect(await countRecordActivityRows(SECTION, scratch)).toBe(0);
	expect(await dropSituation(ONTOLOGY)).toBe(0);
	for (const path of planted) expect(existsSync(path)).toBe(false);
});

describe("a translatable image's svg envelope is its own language's", () => {
	test('each language is served its own envelope; never the lang-less one', async () => {
		const id = await mint();
		await upload(TRANSLATABLE, id, 'lg-eng');
		await upload(TRANSLATABLE, id, 'lg-spa');
		const eng = await plant(TRANSLATABLE, id, 'lg-eng');
		const spa = await plant(TRANSLATABLE, id, 'lg-spa');
		await plant(TRANSLATABLE, id, null); // a stray lang-less envelope: never served for a tagged item
		expect(eng).toBe(`${TRANSLATABLE}_${SECTION}_${id}_lg-eng.svg`); // FLOOR: the writers' naming
		expect(spa).toBe(`${TRANSLATABLE}_${SECTION}_${id}_lg-spa.svg`);

		expect(served(await baseSvgUrl(TRANSLATABLE, id, 'lg-eng'))).toBe(eng);
		expect(served(await baseSvgUrl(TRANSLATABLE, id, 'lg-spa'))).toBe(spa);
	});

	test("a language without its own envelope answers null — no other language's, no lang-less one", async () => {
		const id = await mint();
		await upload(TRANSLATABLE, id, 'lg-eng');
		await upload(TRANSLATABLE, id, 'lg-spa');
		await plant(TRANSLATABLE, id, 'lg-spa');
		await plant(TRANSLATABLE, id, null);
		expect(await baseSvgUrl(TRANSLATABLE, id, 'lg-eng')).toBeNull();
		expect(served(await baseSvgUrl(TRANSLATABLE, id, 'lg-spa'))).toBe(
			`${TRANSLATABLE}_${SECTION}_${id}_lg-spa.svg`,
		);
	});

	test("an untagged item's envelope is the lang-less one (its files carry no language)", async () => {
		const id = await mint();
		await storeItems(TRANSLATABLE, id, [
			{ id: 1, lib_data: null, files_info: [], original_file_name: 'none.jpg' },
		]);
		const none = await plant(TRANSLATABLE, id, null);
		expect(served(await baseSvgUrl(TRANSLATABLE, id, 'lg-eng'))).toBe(none);
	});

	test('control: a non-translatable image keeps its lang-less envelope, even when its item carries a lang', async () => {
		const id = await mint();
		await upload(PLAIN, id, null);
		// a lang-TAGGED item on a non-translatable key: the translatable guard, not
		// the item's tag, decides — its files (and envelope) carry no language
		await storeItems(PLAIN, id, [
			{ id: 1, lang: 'lg-eng', lib_data: null, files_info: [], original_file_name: 'plain.jpg' },
		]);
		const none = await plant(PLAIN, id, null);
		await plant(PLAIN, id, 'lg-eng'); // a stray tagged envelope: never served here
		expect(none).toBe(`${PLAIN}_${SECTION}_${id}.svg`);
		expect(served(await baseSvgUrl(PLAIN, id, 'lg-eng'))).toBe(none);
	});

	test('an lg-nolan-tagged item of a translatable image is served the envelope its writers name for it', async () => {
		const id = await mint();
		await storeItems(TRANSLATABLE, id, [
			{ id: 1, lang: 'lg-nolan', lib_data: null, files_info: [], original_file_name: 'nolan.jpg' },
		]);
		const nolan = await plant(TRANSLATABLE, id, 'lg-nolan');
		await plant(TRANSLATABLE, id, null);
		expect(nolan).toBe(`${TRANSLATABLE}_${SECTION}_${id}_lg-nolan.svg`);
		expect(served(await baseSvgUrl(TRANSLATABLE, id, 'lg-eng'))).toBe(nolan);
	});
});
