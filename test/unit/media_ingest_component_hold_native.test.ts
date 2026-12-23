/**
 * One writer per media component, every media model (RCX-094; pdf since RCZ-032).
 *
 * The component claim began as av's (v6's build lock). An image, svg or 3d upload
 * took none, so two concurrent ingests of one component — or an ingest racing a
 * Regenerate, a version build or a rotation — interleaved their master moves,
 * derivative builds and files_info write-backs. The ingest now claims the
 * component like av does, and the ingest DOOR (ingestAndPersist) holds it THROUGH
 * its persist (holdThroughPersist; released by releaseBuildClaim); the synchronous rebuild doors
 * take the same claim (withAvComponentClaim). pdf too (RCZ-032 — it ran unheld,
 * and two concurrent pdf uploads interleaved move, web copy, covers and persist);
 * its live OCR job is NOT a holder of the component (own tier key), so a new
 * master still supersedes it (RCY-216) rather than being refused by it.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../../src/config/config.ts';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import {
	avComponentTarget,
	withAvComponentClaim,
} from '../../src/core/media/av_component_claim.ts';
import { resolveMagick } from '../../src/core/media/engine/binaries.ts';
import { runBinary } from '../../src/core/media/engine/spawn.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { ingestAndPersist } from '../../src/core/media/ingest/ingest_and_persist.ts';
import { processUploadedFile } from '../../src/core/media/ingest/process_uploaded_file.ts';
import { mediaJobs } from '../../src/core/media/jobs.ts';
import { resolveMediaPathOptions } from '../../src/core/media/ontology_path.ts';
import { buildMediaLocation, type MediaPathOptions } from '../../src/core/media/path.ts';
import * as toolSupport from '../../src/core/media/tool_support.ts';
import * as filesInfoPersist from '../../src/core/media/tools/files_info_persist.ts';
import * as rotation from '../../src/core/media/tools/rotation.ts';
import * as versions from '../../src/core/media/tools/versions.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import { mustGet } from '../helpers/assert.ts';
import { magickTestEnv } from '../helpers/magick_test_env.ts';
import { scratchMediaRoot } from '../helpers/media_scratch_root.ts';
import { refusalOf } from '../helpers/refusal.ts';

const ROOT = scratchMediaRoot('ingest_component_hold');
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const pathOpts: MediaPathOptions = { initialMediaPath: '', maxItemsFolder: null, mediaRoot: ROOT };
const image = mustGet(mediaTypeOf('component_image'), 'component_image');
const pdf = mustGet(mediaTypeOf('component_pdf'), 'component_pdf');
const identity = { componentTipo: 'test99', sectionTipo: 'test3', sectionId: 9_094, lang: null };
const USER = 77;
const KEY = 'kd_hold';
const HAVE_MAGICK = Bun.which(config.media.binaries.magick) !== null;

async function stageJpeg(name: string): Promise<void> {
	const dir = stagingDir(USER, KEY, ROOT);
	mkdirSync(dir, { recursive: true });
	await runBinary([resolveMagick(), '-size', '40x20', 'xc:green', join(dir, name)], {
		nice: false,
		env: magickTestEnv(),
	});
}

const upload = (tmpName: string, holdThroughPersist = true) =>
	processUploadedFile({
		holdThroughPersist,
		spec: image,
		identity,
		pathOpts,
		userId: USER,
		keyDir: KEY,
		tmpName,
		extension: 'jpg',
	});

describe('RCX-094: an image component has one writer at a time', () => {
	test('pdf holds its component too (RCZ-032): a held pdf refuses a second upload BEFORE the move, and every rebuild door', async () => {
		const pdfIdentity = { ...identity, componentTipo: 'test85', sectionId: 9_032 };
		const dir = stagingDir(USER, KEY, ROOT);
		mkdirSync(dir, { recursive: true });
		const staged = join(dir, 'second.pdf');
		writeFileSync(staged, '%PDF-1.4\n%%EOF\n');
		const held = mustGet(
			mediaJobs.claimTarget(avComponentTarget(pdfIdentity, 'ingest')),
			'pdf claim',
		);
		try {
			const refused = await refusalOf(
				processUploadedFile({
					holdThroughPersist: true,
					spec: pdf,
					identity: pdfIdentity,
					pathOpts,
					userId: USER,
					keyDir: KEY,
					tmpName: 'second.pdf',
					extension: 'pdf',
				}),
			);
			expect(refused.code).toBe('media.build_running');
			expect(existsSync(staged)).toBe(false); // discarded, as v6 did
			expect([...new Bun.Glob('pdf/**/test85_test3_9032*').scanSync({ cwd: ROOT })]).toEqual([]); // nothing moved into the media tree
			const rebuild = await refusalOf(
				withAvComponentClaim(pdf, pdfIdentity, 'regenerate', async () => 'ran'),
			);
			expect(rebuild.code).toBe('media.build_running');
		} finally {
			held.release();
		}
		expect(await withAvComponentClaim(pdf, pdfIdentity, 'regenerate', async () => 'ran')).toBe(
			'ran',
		);
	});

	test.if(HAVE_MAGICK)(
		'an ingest holds the component until its caller releases it (after the persist), refusing a second upload and every rebuild door',
		async () => {
			await stageJpeg('first.jpg');
			await stageJpeg('second.jpg');
			const first = await upload('first.jpg');
			try {
				// The ingest RETURNED, its persist not yet run: still held.
				expect((await refusalOf(upload('second.jpg'))).code).toBe('media.build_running');
				const rebuild = await refusalOf(
					withAvComponentClaim(image, identity, 'regenerate', async () => 'ran'),
				);
				expect(rebuild.code).toBe('media.build_running');
			} finally {
				first.releaseBuildClaim();
			}
			// Released: the next upload and rebuild proceed.
			await stageJpeg('third.jpg');
			const third = await upload('third.jpg');
			third.releaseBuildClaim();
			expect(await withAvComponentClaim(image, identity, 'regenerate', async () => 'ran')).toBe(
				'ran',
			);
		},
		60_000,
	);

	test.if(HAVE_MAGICK)(
		'THE DOOR holds it through the persist: an upload landing during the first one’s files_info write-back is refused',
		async () => {
			await stageJpeg('door_first.jpg');
			await stageJpeg('door_second.jpg');
			let during = null as string | null;
			// The persist is where the claim used to be gone already: try the second
			// upload from INSIDE it (no DB write — the leg is about the hold).
			const persist = spyOn(filesInfoPersist, 'persistUploadedMedia').mockImplementation(
				async () => {
					during = (await refusalOf(upload('door_second.jpg', false))).code;
				},
			);
			try {
				await ingestAndPersist(
					{
						spec: image,
						identity,
						pathOpts,
						userId: USER,
						keyDir: KEY,
						tmpName: 'door_first.jpg',
						extension: 'jpg',
					},
					{ originalFileName: 'door_first.jpg', bulkProcessId: null },
				);
			} finally {
				persist.mockRestore();
			}
			expect(during).toBe('media.build_running');
			// …and given back after it.
			expect(await withAvComponentClaim(image, identity, 'regenerate', async () => 'ran')).toBe(
				'ran',
			);
		},
		60_000,
	);
});

describe('RCX-094: the image tool doors refuse while the component is held, the disk untouched', () => {
	// A record id of its own under the configured (suite) media root: the tools
	// resolve their paths from config, and the hold is the in-process claim.
	const toolIdentity = { ...identity, sectionId: 9_095 };
	const toolRoot = () => mustGet(config.media.rootPath, 'suite media root');
	let toolPathOpts: MediaPathOptions | null = null;
	const tierPath = async (quality: string) => {
		toolPathOpts ??= await resolveMediaPathOptions(
			toolIdentity.componentTipo,
			toolIdentity.sectionTipo,
			toolIdentity.sectionId,
		);
		return buildMediaLocation(image, toolIdentity, quality, 'jpg', toolPathOpts).absolutePath;
	};
	const modified = mustGet(
		image.masterQualities.find((quality) => quality !== image.originalQuality),
		'retouched master tier',
	);
	const painted: string[] = [];
	/** Every file of the record under the suite root, with its BYTES (sha-free: equal bytes). */
	const diskOfRecord = () => {
		const stem = `${toolIdentity.componentTipo}_${toolIdentity.sectionTipo}_${toolIdentity.sectionId}`;
		return [...new Bun.Glob(`image/**/${stem}*`).scanSync({ cwd: toolRoot() })]
			.sort()
			.map((path) => [path, readFileSync(join(toolRoot(), path)).toString('base64')]);
	};

	// BUILD the situation: a derived tier and the retouched master on disk, so a
	// door that moved or rewrote a file before checking the claim would show.
	beforeAll(async () => {
		if (!HAVE_MAGICK) return;
		for (const quality of [image.defaultQuality, modified]) {
			const path = await tierPath(quality);
			mkdirSync(dirname(path), { recursive: true });
			await runBinary([resolveMagick(), '-size', '40x20', 'xc:blue', path], {
				nice: false,
				env: magickTestEnv(),
			});
			painted.push(path);
		}
	});
	afterAll(() => {
		for (const path of painted) rmSync(path, { force: true });
	});

	async function call(tool: string, action: string, options: Record<string, unknown>) {
		const loaded = await getLoadedTool(tool);
		const entry = mustGet(loaded?.module.apiActions[action], `${tool}.${action}`);
		return entry.handler({
			principal: await resolvePrincipal(-1),
			userId: -1,
			background: false,
			options: {
				tipo: toolIdentity.componentTipo,
				section_tipo: toolIdentity.sectionTipo,
				section_id: toolIdentity.sectionId,
				...options,
			},
		});
	}

	const doors: [string, string, string, Record<string, unknown>][] = [
		[
			'tool_media_versions build_version',
			'tool_media_versions',
			'build_version',
			{ quality: image.defaultQuality },
		],
		[
			'tool_media_versions rotate',
			'tool_media_versions',
			'rotate',
			{ quality: image.defaultQuality, degrees: 90 },
		],
		[
			'tool_image_rotation apply_rotation',
			'tool_image_rotation',
			'apply_rotation',
			{ rotation_degrees: 90 },
		],
	];
	for (const [label, tool, action, options] of doors) {
		test.if(HAVE_MAGICK)(label, async () => {
			const before = diskOfRecord();
			expect(before.length).toBeGreaterThanOrEqual(2); // the situation is built
			const held = mediaJobs.claimTarget(avComponentTarget(toolIdentity, 'held'));
			expect(held).not.toBeNull();
			try {
				expect((await refusalOf(call(tool, action, options))).code).toBe('media.build_running');
			} finally {
				held?.release();
			}
			expect(diskOfRecord()).toEqual(before); // names AND bytes
		});
	}

	// RDA-243: the crop overlay open with nothing drawn sent `{}`, and the whole rotation was refused.
	test('apply_rotation reads a crop with no selection as no crop; a broken box is still refused', async () => {
		const crops: unknown[] = [];
		const rotate = spyOn(rotation, 'applyRotationCore').mockImplementation(async (...args) => {
			crops.push(args[4].cropArea);
			return { rotated: [], cropped: [], errors: [] };
		});
		const apply = (crop_area: unknown) =>
			call('tool_image_rotation', 'apply_rotation', { rotation_degrees: 90, crop_area });
		try {
			for (const none of [null, {}, { x: 4, y: 4, width: 0, height: 0 }]) await apply(none);
			expect(crops).toEqual([null, null, null]);
			const broken = { x: -1, y: 0, width: 5, height: 5 };
			expect((await refusalOf(apply(broken))).code).toBe('request.invalid_options');
			expect(crops).toHaveLength(3);
		} finally {
			rotate.mockRestore();
		}
	});

	test.if(HAVE_MAGICK)(
		"apply_rotation scans THIS identity's files UNDER the claim — never the stored cache, never items[0] (RCZ-139)",
		async () => {
			const scans: { held: boolean; lang: string | null }[] = [];
			const real = versions.getFilesInfoCore;
			const scan = spyOn(versions, 'getFilesInfoCore').mockImplementation(
				(spec, identity, pathOpts) => {
					const probe = mediaJobs.claimTarget(avComponentTarget(toolIdentity, 'probe'));
					probe?.release();
					scans.push({ held: probe === null, lang: identity.lang });
					return real(spec, identity, pathOpts);
				},
			);
			const rotated: unknown[] = [];
			const realRotate = rotation.applyRotationCore;
			const rotate = spyOn(rotation, 'applyRotationCore').mockImplementation(
				(spec, identity, pathOpts, entries, options) => {
					rotated.push(entries);
					return realRotate(spec, identity, pathOpts, entries, options);
				},
			);
			// the stored key leads with ANOTHER language's item (a translatable [spa, eng] key):
			// reading items[0] would take spa's cached tier list and scan nothing
			const realContext = toolSupport.resolveMediaToolContext;
			const context = spyOn(toolSupport, 'resolveMediaToolContext').mockImplementation(
				async (options) => ({
					...(await realContext(options)),
					items: [{ lang: 'lg-spa', files_info: [{ quality: 'original', file_exist: false }] }],
				}),
			);
			try {
				await call('tool_image_rotation', 'apply_rotation', { rotation_degrees: 0 });
			} finally {
				scan.mockRestore();
				context.mockRestore();
				rotate.mockRestore();
			}
			// the tier list handed to the rotation is a live scan of the requested identity,
			// taken while it is held — never the injected other-language cache entry
			expect(scans[0]).toEqual({ held: true, lang: toolIdentity.lang });
			expect(rotated.length).toBe(1);
			expect(JSON.stringify(rotated[0])).not.toContain('"file_exist":false');
		},
	);
});
