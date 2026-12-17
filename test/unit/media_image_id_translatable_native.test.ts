/**
 * A TRANSLATABLE component_image DECLARING `properties.image_id` IS REFUSED (owner ruling
 * 2026-12-07, WC-2026-12-07-image-id-translatable-refused; src/core/media/image_id_siblings.ts
 * assertImageIdNotTranslatable).
 *
 * `image_id` names a record's image FILES by one sibling value; a file name is never per
 * language. A translatable image with it would put every language under one `<stem>` — an
 * upload in a second language replacing the first's master and cross-wiring its derivatives and
 * SVG envelope. No per-language stem, no rename: the SETTING is a configuration error, refused
 * loudly (`ontology.invalid_node`) at every door that resolves the stem, and shown by the
 * maintenance area's check_config before any upload. OUTCOMES:
 *  T1 the upload (the ingest's own options completion, the tool_upload call shape) is refused
 *     before anything is written: the staged file stays staged, no file lands under the media
 *     root, the record's image data and its Time Machine stay empty;
 *  T2 every other door that resolves the stem refuses it the same way: the sibling's save (the
 *     stem rules judge it against the files under the stem), the media path options
 *     (section- and record-scoped), the stem resolver, regenerate/repair's tool context, the
 *     emit (base_svg_url — never the catch's "no envelope" null);
 *  T3 check_config names the node (and only it), from the same predicate — and the SHIPPED
 *     ontology (every non-scratch image_id image the suite DB installs, at least one) has none;
 *  T5 the record media passes (delete, restore, duplicate) refuse that component: no file is
 *     touched, the refusal is reported in the pass's errors, and the record delete completes;
 *  T4 CONTROL, the core image’s shape: the same image NOT translatable resolves its stem and
 *     uploads.
 *
 * SITUATION: scratch TLD `zzmiit` (section, a translatable image + a non-translatable image, each
 * with its own image_id sibling), records created here and deleted, media under a marked scratch
 * root; all swept after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { widget as checkConfigWidget } from '../../src/core/area_maintenance/widgets/check_config.ts';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { mediaEmitHook } from '../../src/core/media/component_emit.ts';
import { resolveMagick } from '../../src/core/media/engine/binaries.ts';
import { runBinary } from '../../src/core/media/engine/spawn.ts';
import {
	duplicateSectionMediaFiles,
	removeSectionMediaFiles,
	restoreDeletedSectionMediaFiles,
} from '../../src/core/media/file_ops.ts';
import { imageIdTranslatableErrors } from '../../src/core/media/image_id_siblings.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { processUploadedFile } from '../../src/core/media/ingest/process_uploaded_file.ts';
import {
	completeMediaPathOptions,
	resolveFileIdOverride,
	resolveMediaPathOptions,
} from '../../src/core/media/ontology_path.ts';
import type { MediaIdentity } from '../../src/core/media/path.ts';
import { resolveMediaToolContext } from '../../src/core/media/tool_support.ts';
import {
	getMatrixTableFromTipo,
	getModelByTipo,
	getNodesWithProperty,
} from '../../src/core/ontology/resolver.ts';
import { EmissionContext } from '../../src/core/resolve/component_data.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	dropSituation,
	ensureSituation,
	RESERVED_TLD,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { magickTestEnv } from '../helpers/magick_test_env.ts';
import { resetMediaRoot } from '../helpers/media_scratch_root.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';
import { requireSuiteMariadb, SUITE_MARIADB_DATABASES } from '../helpers/suite_mariadb.ts';

const ROOT = scratchDir('media_image_id_translatable');
const USER_ID = -1;
const image = mediaTypeOf('component_image');
if (image === null) throw new Error('component_image spec missing');

const SECTION = 'zzmiit1';
/** The refused setting: a TRANSLATABLE component_image declaring image_id → STEM. */
const TRANSLATABLE = 'zzmiit3';
const STEM = 'zzmiit4';
/** The control (the core image’s shape): the same image, NOT translatable, image_id → CONTROL_STEM. */
const CONTROL = 'zzmiit5';
const CONTROL_STEM = 'zzmiit6';

const ONTOLOGY = situation({
	name: 'image_id on a translatable image',
	tld: 'zzmiit',
	nodes: [
		{
			tipo: SECTION,
			parent: 'test1',
			model: 'section',
			order_number: 93,
			term: { 'lg-eng': 'image_id translatable — section' },
			relations: [{ tipo: 'test24' }],
		},
		{ tipo: 'zzmiit2', parent: SECTION, model: 'section_group', order_number: 1 },
		{
			tipo: TRANSLATABLE,
			parent: 'zzmiit2',
			model: 'component_image',
			order_number: 1,
			is_translatable: true,
			properties: { max_items_folder: 1000, image_id: STEM },
		},
		{
			tipo: STEM,
			parent: 'zzmiit2',
			model: 'component_input_text',
			order_number: 2,
			term: { 'lg-eng': 'Filename' },
		},
		{
			tipo: CONTROL,
			parent: 'zzmiit2',
			model: 'component_image',
			order_number: 3,
			properties: { max_items_folder: 1000, image_id: CONTROL_STEM },
		},
		{
			tipo: CONTROL_STEM,
			parent: 'zzmiit2',
			model: 'component_input_text',
			order_number: 4,
			term: { 'lg-eng': 'Filename (control)' },
		},
	],
});

/**
 * A scratch tipo: its alphabetic head is a reserved scratch TLD — situation.ts's
 * RESERVED_TLD, the one definition of the namespace (any suite file's, not only ours).
 */
function isScratchTipo(tipo: string): boolean {
	return RESERVED_TLD.test(tipo.replace(/\d+$/, ''));
}

/** Does a check_config line name a scratch tipo (quoted, as the line spells tipos)? */
function namesScratchTipo(line: string): boolean {
	return [...line.matchAll(/'([a-z]+\d+)'/g)].some((match) => isScratchTipo(match[1] ?? ''));
}

/** A phrase of the refusal (image_id_siblings.ts imageIdTranslatableProblem). */
const REFUSAL = 'is translatable AND declares properties.image_id';

const scratch: number[] = [];

async function scratchRecord(): Promise<number> {
	const sectionId = await createSectionRecord(SECTION, USER_ID);
	scratch.push(sectionId);
	return sectionId;
}

async function saveStem(stemTipo: string, sectionId: number, stem: string): Promise<void> {
	const result = await saveComponentData({
		componentTipo: stemTipo,
		sectionTipo: SECTION,
		sectionId,
		lang: 'lg-nolan',
		changedData: [{ action: 'set_data', id: null, value: [{ value: stem, lang: 'lg-nolan' }] }],
		userId: USER_ID,
	});
	if (!result.ok) throw new Error(`stem ${stemTipo}: ${result.message}`);
}

async function stemRecord(stemTipo: string): Promise<{ sectionId: number; stem: string }> {
	const sectionId = await scratchRecord();
	const stem = `photo_${sectionId}`;
	await saveStem(stemTipo, sectionId, stem);
	return { sectionId, stem };
}

function identityOf(sectionId: number, componentTipo: string, lang: string | null = null) {
	return { componentTipo, sectionTipo: SECTION, sectionId, lang } satisfies MediaIdentity;
}

async function makeJpeg(absolute: string): Promise<void> {
	mkdirSync(dirname(absolute), { recursive: true });
	await runBinary([resolveMagick(), '-size', '16x16', 'xc:red', absolute], {
		nice: false,
		env: magickTestEnv(),
	});
}

/** The refusal a promise ends with, or null when it resolved. */
async function refusalOf(
	work: () => Promise<unknown>,
): Promise<{ code?: string; message?: string } | null> {
	try {
		await work();
		return null;
	} catch (error) {
		return error as { code?: string; message?: string };
	}
}

function expectRefused(failure: { code?: string; message?: string } | null, where: string): void {
	expect(failure?.code, where).toBe('ontology.invalid_node');
	expect(failure?.message ?? '', where).toContain(REFUSAL);
	expect(failure?.message ?? '', where).toContain(TRANSLATABLE);
}

/** Every file under a directory, recursively ([] when it does not exist). */
function filesUnder(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => entry.name);
}

beforeAll(async () => {
	await ensureSituation(ONTOLOGY);
	resetMediaRoot(ROOT);
});

afterAll(async () => {
	const failures: string[] = [];
	for (const sectionId of scratch) {
		try {
			const outcome = await deleteSectionRecord(SECTION, sectionId, USER_ID);
			if (outcome.removed !== true) failures.push(`${sectionId}: ${JSON.stringify(outcome)}`);
		} catch (error) {
			// a refused image's record delete resolves its stem too — sweep the row by hand
			failures.push(`${sectionId}: ${(error as Error).message}`);
		}
	}
	const table = await getMatrixTableFromTipo(SECTION);
	if (table !== null && scratch.length > 0) {
		await sql.unsafe(`DELETE FROM ${table} WHERE section_tipo = $1 AND section_id = ANY($2)`, [
			SECTION,
			scratch,
		]);
	}
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1', [SECTION]);
	rmSync(ROOT, { recursive: true, force: true });
	expect(await dropSituation(ONTOLOGY)).toBe(0);
	const unexpected = failures.filter((failure) => !failure.includes(REFUSAL));
	if (unexpected.length > 0) throw new Error(`scratch records: ${unexpected.join(' | ')}`);
});

// check_config's panel read probes the diffusion lang coherence (and the widget registry
// the diffusion server control), opening a pool per diffusion target: acquire the lane's
// suite MariaDB first (PUB-05) so those pools are proved to land there.
beforeAll(async () => {
	await requireSuiteMariadb(import.meta.path, SUITE_MARIADB_DATABASES());
}, 120_000); // a cold suite MariaDB lane installs and starts a server

describe('a translatable component_image declaring image_id is refused at every stem door', () => {
	test('T1 the upload is refused before anything is written — disk and database untouched', async () => {
		const sectionId = await scratchRecord();
		const keyDir = `kd_translatable_${sectionId}`;
		const staged = `${stagingDir(USER_ID, keyDir, ROOT)}/staged.jpg`;
		await makeJpeg(staged);
		const before = filesUnder(`${ROOT}/image`).sort();
		const failure = await refusalOf(() =>
			processUploadedFile({
				spec: image,
				identity: identityOf(sectionId, TRANSLATABLE, 'lg-spa'),
				// hand-built, section-scoped options: the INGEST's own completion is the door here
				pathOpts: { initialMediaPath: '', maxItemsFolder: 1000, mediaRoot: ROOT },
				userId: USER_ID,
				keyDir,
				tmpName: 'staged.jpg',
				extension: 'jpg',
			}),
		);
		expectRefused(failure, 'processUploadedFile');
		expect(existsSync(staged)).toBe(true); // still staged
		// the image tree is exactly as it was (in any test order), and nothing names this record
		expect(filesUnder(`${ROOT}/image`).sort()).toEqual(before);
		const ours = filesUnder(`${ROOT}/image`).filter((name) => name.includes(`_${sectionId}`));
		expect(ours.length).toBe(0);
		const table = await getMatrixTableFromTipo(SECTION);
		const record = await readMatrixRecord(table ?? '', SECTION, sectionId);
		const media = (record?.columns.media ?? {}) as Record<string, unknown>;
		expect(media[TRANSLATABLE]).toBeUndefined();
		const tm = (await sql.unsafe(
			'SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3',
			[SECTION, sectionId, TRANSLATABLE],
		)) as { n: number }[];
		expect(tm[0]?.n).toBe(0);
	}, 60_000);

	test('T2 the path options, the stem resolver, regenerate and the emit refuse it too', async () => {
		const sectionId = await scratchRecord();
		// the stem rules judge a write of the image's sibling against the files under its stem
		expectRefused(
			await refusalOf(() => saveStem(STEM, sectionId, `photo_${sectionId}`)),
			'the sibling save (stem rules)',
		);
		expectRefused(
			await refusalOf(() => resolveMediaPathOptions(TRANSLATABLE, SECTION)),
			'section-scoped options',
		);
		expectRefused(
			await refusalOf(() => resolveMediaPathOptions(TRANSLATABLE, SECTION, sectionId)),
			'record-scoped options',
		);
		expectRefused(
			await refusalOf(() => resolveFileIdOverride(TRANSLATABLE, SECTION, sectionId)),
			'resolveFileIdOverride',
		);
		expectRefused(
			await refusalOf(() =>
				completeMediaPathOptions(identityOf(sectionId, TRANSLATABLE), {
					initialMediaPath: '',
					maxItemsFolder: 1000,
					fileIdOverride: null,
					additionalPathOverride: null,
				}),
			),
			'completeMediaPathOptions (options already complete)',
		);
		expectRefused(
			await refusalOf(() =>
				resolveMediaToolContext({
					tipo: TRANSLATABLE,
					section_tipo: SECTION,
					section_id: sectionId,
				}),
			),
			'regenerate / repair tool context',
		);
		const table = await getMatrixTableFromTipo(SECTION);
		const record = await readMatrixRecord(table ?? '', SECTION, sectionId);
		if (record === null) throw new Error('record missing');
		expectRefused(
			await refusalOf(async () =>
				mediaEmitHook.emitItem?.({
					ddo: { tipo: TRANSLATABLE, section_tipo: SECTION } as never,
					record,
					row: { section_tipo: SECTION, section_id: sectionId },
					model: 'component_image',
					ddoMode: 'edit',
					ddoLang: 'lg-spa',
					defaultMode: 'edit',
					defaultLang: 'lg-spa',
					callerTipo: SECTION,
					emission: new EmissionContext(),
					door: 'read',
					principal: undefined,
				}),
			),
			'emit (edit)',
		);
	});

	test('T5 the record media passes (delete, restore, duplicate) refuse that component: its files untouched, the refusal REPORTED, the record delete still completes', async () => {
		const sectionId = await scratchRecord();
		const mediaColumn = { [TRANSLATABLE]: [{ id: 1, lang: 'lg-spa' }] };
		const snapshot = { media: mediaColumn };
		// The passes' errors reach the WIRE (the delete/restore/duplicate reports, RCZ-121
		// wire class): the component and the code's PUBLIC sentence — the internal
		// refusal text stays in the server log.
		const reported = (errors: readonly string[], where: string) => {
			expect(errors.length, where).toBe(1);
			expect(errors[0], where).toContain(TRANSLATABLE);
			expect(errors[0], where).toContain('An ontology node definition is unusable');
			expect(errors[0], where).not.toContain(REFUSAL);
		};
		const removed = await removeSectionMediaFiles(SECTION, sectionId, mediaColumn, {
			mediaRoot: ROOT,
			snapshot,
		});
		reported(removed.errors, 'delete pass');
		expect(removed.files.length).toBe(0);
		expect(removed.components.length).toBe(0);
		const restored = await restoreDeletedSectionMediaFiles(SECTION, sectionId, mediaColumn, {
			mediaRoot: ROOT,
			snapshot,
		});
		reported(restored.errors, 'restore pass');
		expect(restored.files.length).toBe(0);
		const { perComponent } = await duplicateSectionMediaFiles(
			SECTION,
			sectionId,
			sectionId + 1,
			snapshot,
			{
				mediaRoot: ROOT,
			},
		);
		expect(perComponent.length).toBe(1);
		expect(perComponent[0]?.copiedFiles).toBe(0);
		reported([perComponent[0]?.error ?? ''], 'duplicate pass');
		// the record delete itself completes (the media pass runs after COMMIT and reports, never
		// rolls the delete back): the row is gone
		const outcome = await deleteSectionRecord(SECTION, sectionId, USER_ID);
		expect(outcome.removed).toBe(true);
		scratch.splice(scratch.indexOf(sectionId), 1);
		const table = await getMatrixTableFromTipo(SECTION);
		expect(await readMatrixRecord(table ?? '', SECTION, sectionId)).toBeNull();
	});

	test('T3 check_config names the setting — that node only — before any upload', async () => {
		const errors = await imageIdTranslatableErrors();
		const ours = errors.filter((error) => error.includes("'zzmiit"));
		expect(ours).toHaveLength(1);
		expect(ours[0]).toContain(TRANSLATABLE);
		expect(ours[0]).not.toContain(`'${CONTROL}'`);
		// THE SHIPPED ONTOLOGY (the suite DB = the core seed + the vendored release) has no such
		// node: every image_id image it installs is sound. FLOOR: it does install one (the core
		// Images component), so this leg reads real shipped nodes.
		const shipped: string[] = [];
		for (const node of await getNodesWithProperty('image_id')) {
			if (isScratchTipo(node.tipo)) continue;
			if ((await getModelByTipo(node.tipo)) === 'component_image') shipped.push(node.tipo);
		}
		expect(shipped.length).toBeGreaterThanOrEqual(1);
		const shippedProblems = errors.filter((error) => !namesScratchTipo(error));
		expect(shippedProblems.length, shippedProblems.join(' | ')).toBe(0);
		const panel = (await checkConfigWidget.getValue?.({}, {} as never)) as { errors?: string[] };
		expect(
			(panel.errors ?? []).filter(
				(error) => error.includes(REFUSAL) && error.includes(TRANSLATABLE),
			),
		).toHaveLength(1);
	});

	test('T4 CONTROL (the core image’s shape): the same image NOT translatable resolves its stem and uploads', async () => {
		const { sectionId, stem } = await stemRecord(CONTROL_STEM);
		expect(await resolveFileIdOverride(CONTROL, SECTION, sectionId)).toBe(stem);
		const keyDir = `kd_control_${sectionId}`;
		await makeJpeg(`${stagingDir(USER_ID, keyDir, ROOT)}/staged.jpg`);
		const result = await processUploadedFile({
			spec: image,
			identity: identityOf(sectionId, CONTROL),
			pathOpts: { ...(await resolveMediaPathOptions(CONTROL, SECTION)), mediaRoot: ROOT },
			userId: USER_ID,
			keyDir,
			tmpName: 'staged.jpg',
			extension: 'jpg',
		});
		expect(result.originalFileName).toBe(`${stem}.jpg`);
		expect(filesUnder(`${ROOT}/image`)).toContain(`${stem}.jpg`);
	}, 60_000);
});
