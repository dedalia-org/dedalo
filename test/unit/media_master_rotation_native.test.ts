/**
 * Rotate / crop never rewrite a MASTER tier without keeping the previous one
 * (RCX-098, the No-hard-delete law).
 *
 * applyRotationCore (tool_media_versions rotate, the image editor's apply) skips the
 * original but rewrote the retouched master (`modified`) in place: the curator's
 * previous file was unrecoverable. The master now goes to deleted/ in the last step
 * before the rename, and the rewrite gets a 'NEW VERSION' Activity row naming the
 * actor; derived tiers stay rebuildable and are rewritten as before. The payload's
 * paths are media-root-relative (RCY-215).
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { resolveMagick } from '../../src/core/media/engine/binaries.ts';
import { runBinary } from '../../src/core/media/engine/spawn.ts';
import { runWithJobHold } from '../../src/core/media/job_scope.ts';
import { buildMediaLocation, type MediaPathOptions } from '../../src/core/media/path.ts';
import { applyRotationCore } from '../../src/core/media/tools/rotation.ts';
import { applied_files as appliedFiles } from '../../tools/tool_image_rotation/js/rotation_outcome.js';
import { mustGet } from '../helpers/assert.ts';
import { magickTestEnv } from '../helpers/magick_test_env.ts';
import { scratchMediaRoot } from '../helpers/media_scratch_root.ts';

const ROOT = scratchMediaRoot('master_rotation');
const ACTOR = 942_098;
/** This file's Activity rows, addressed through the payload (misc->dd551). */
const ACTIVITY_WHERE = `section_tipo = 'dd542' AND misc->'dd551'->0->'value'->>'section_id' = '7098'
	AND misc->'dd551'->0->'value'->>'tipo' = 'test99'`;
const clearActivity = () => sql.unsafe(`DELETE FROM matrix_activity WHERE ${ACTIVITY_WHERE}`);
// a prior run's rows (a crash before afterAll) must not count toward this one's
beforeAll(clearActivity);
afterAll(async () => {
	rmSync(ROOT, { recursive: true, force: true });
	await clearActivity();
});
const activityCount = async (): Promise<number> =>
	Number(
		(
			(await sql.unsafe(`SELECT count(*) AS n FROM matrix_activity WHERE ${ACTIVITY_WHERE}`)) as {
				n: string;
			}[]
		)[0]?.n,
	);
const pathOpts: MediaPathOptions = { initialMediaPath: '', maxItemsFolder: null, mediaRoot: ROOT };
const image = mustGet(mediaTypeOf('component_image'), 'image');
const identity = { componentTipo: 'test99', sectionTipo: 'test3', sectionId: 7_098, lang: null };
const MAGICK = (() => {
	try {
		return resolveMagick();
	} catch {
		return null;
	}
})();

const pathOf = (quality: string): string =>
	buildMediaLocation(image, identity, quality, 'jpg', pathOpts).absolutePath;

async function paint(quality: string): Promise<Buffer> {
	const path = pathOf(quality);
	mkdirSync(dirname(path), { recursive: true });
	await runBinary([MAGICK as string, '-size', '40x20', 'xc:green', path], {
		nice: false,
		env: magickTestEnv(),
	});
	return readFileSync(path);
}

describe('applyRotationCore on a master tier', () => {
	const modified = image.masterQualities.find((quality) => quality !== image.originalQuality);

	test.if(MAGICK !== null && modified !== undefined)(
		'rotating the retouched master keeps its previous bytes in deleted/; a derived tier is just rewritten',
		async () => {
			const master = mustGet(modified, 'retouched master tier');
			const derived = image.defaultQuality;
			const masterBefore = await paint(master);
			await paint(derived);
			const result = await applyRotationCore(
				image,
				identity,
				pathOpts,
				[
					{ quality: master, extension: 'jpg', file_exist: true },
					{ quality: derived, extension: 'jpg', file_exist: true },
				],
				{ degrees: 90, audit: { userId: ACTOR, host: '127.0.0.1' } },
			);
			expect(result.errors).toEqual([]);
			expect(result.rotated).toEqual([
				pathOf(master).slice(ROOT.length),
				pathOf(derived).slice(ROOT.length),
			]);
			const masterDeleted = join(dirname(pathOf(master)), 'deleted');
			const kept = readdirSync(masterDeleted);
			expect(kept).toHaveLength(1);
			expect(readFileSync(join(masterDeleted, String(kept[0]))).equals(masterBefore)).toBe(true);
			expect(readFileSync(pathOf(master)).equals(masterBefore)).toBe(false); // rotated
			expect(existsSync(join(dirname(pathOf(derived)), 'deleted'))).toBe(false);
			// ONE 'NEW VERSION' row (dd42 code 16), for the master only, by the actor.
			const rows = (await sql.unsafe(
				`SELECT relation->'dd543'->0->>'section_id' AS actor,
				        relation->'dd545'->0->>'section_id' AS what,
				        misc->'dd551'->0->'value'->>'quality' AS quality
				 FROM matrix_activity WHERE ${ACTIVITY_WHERE}`,
			)) as { actor: string; what: string; quality: string }[];
			expect(rows).toEqual([{ actor: String(ACTOR), what: '16', quality: master }]);
		},
		60_000,
	);

	// RDA-264: the layered master failed, its .jpg copy and the derived tiers turned — and
	// the next rebuild from the layered file undid the rotation the curator had seen.
	for (const [name, options] of [
		['rotate', { degrees: 90 }],
		['crop', { degrees: 0, cropArea: { x: 0, y: 0, width: 10, height: 10 } }],
	] as const) {
		test.if(MAGICK !== null && modified !== undefined)(
			`${name}: a layered master beside its .jpg copy changes NOTHING, and says why`,
			async () => {
				const master = mustGet(modified, 'retouched master tier');
				const derived = image.defaultQuality;
				const deletedDir = join(dirname(pathOf(master)), 'deleted');
				rmSync(deletedDir, { recursive: true, force: true });
				await paint(master);
				await paint(derived);
				const layered = pathOf(master).replace(/jpg$/, 'tif');
				await runBinary(
					[MAGICK as string, '-size', '40x20', 'xc:red', 'xc:blue', 'xc:green', layered],
					{ nice: false, env: magickTestEnv() },
				);
				const bytes = () => [pathOf(master), pathOf(derived), layered].map((p) => readFileSync(p));
				const before = bytes();
				try {
					const result = await applyRotationCore(
						image,
						identity,
						pathOpts,
						[
							{ quality: derived, extension: 'jpg', file_exist: true },
							{ quality: master, extension: 'jpg', file_exist: true },
							{ quality: master, extension: 'tif', file_exist: true },
						],
						options,
					);
					expect([result.rotated, result.cropped]).toEqual([[], []]);
					expect(result.errors.join()).toContain('holds 3 layers or pages');
					expect(bytes().map((file, i) => file.equals(before[i] as Buffer))).toEqual([
						true,
						true,
						true,
					]);
					expect(existsSync(deletedDir) ? readdirSync(deletedDir) : []).toEqual([]);
				} finally {
					rmSync(layered, { force: true });
				}
			},
			60_000,
		);
	}

	test('RDA-345: a crop with the angle at 0 is an applied operation for the client', () => {
		expect(appliedFiles({ rotated: [], cropped: ['/image/a.jpg'], errors: [] })).toHaveLength(1);
		expect(appliedFiles({ rotated: [], cropped: [], errors: ['modified: …'] })).toEqual([]);
	});

	test.if(MAGICK !== null && modified !== undefined)(
		'a rename that fails AFTER the backup puts the master back: never an empty master path, no Activity row (C5 review)',
		async () => {
			const master = mustGet(modified, 'retouched master tier');
			rmSync(join(dirname(pathOf(master)), 'deleted'), { recursive: true, force: true });
			const masterBefore = await paint(master);
			const rowsBefore = await activityCount();
			const real = fs.renameSync;
			const rename = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
				// only the publication rename (temp → tier) fails; the backup moves work
				if (String(from).includes('.tmp.') && String(to) === pathOf(master)) {
					throw Object.assign(new Error('forced EIO'), { code: 'EIO' });
				}
				return real(from, to);
			});
			let result: Awaited<ReturnType<typeof applyRotationCore>>;
			try {
				result = await applyRotationCore(
					image,
					identity,
					pathOpts,
					[{ quality: master, extension: 'jpg', file_exist: true }],
					{ degrees: 90, audit: { userId: ACTOR, host: '127.0.0.1' } },
				);
			} finally {
				rename.mockRestore();
			}
			expect(result.errors).toHaveLength(1);
			expect(result.rotated).toEqual([]);
			// the master is AT its path with its previous bytes; deleted/ holds nothing
			expect(readFileSync(pathOf(master)).equals(masterBefore)).toBe(true);
			const deletedDir = join(dirname(pathOf(master)), 'deleted');
			expect(existsSync(deletedDir) ? readdirSync(deletedDir) : []).toEqual([]);
			expect(await activityCount()).toBe(rowsBefore);
		},
		60_000,
	);

	test.if(MAGICK !== null && modified !== undefined)(
		"a hold lost at the LAST check (after the backup step's own) moves nothing: atomic checks before the backup hook (C5 review)",
		async () => {
			const master = mustGet(modified, 'retouched master tier');
			const deletedDir = join(dirname(pathOf(master)), 'deleted');
			const rotate = (check: () => void) =>
				runWithJobHold(check, () =>
					applyRotationCore(
						image,
						identity,
						pathOpts,
						[{ quality: master, extension: 'jpg', file_exist: true }],
						{ degrees: 90, audit: { userId: ACTOR, host: '127.0.0.1' } },
					),
				);
			// 1. a clean run COUNTS the hold checks of one master rewrite: writeAtomically's
			//    own and the backup's (moveToDeleted). Deterministic for this situation.
			await paint(master);
			let checks = 0;
			expect((await rotate(() => void checks++)).errors).toEqual([]);
			expect(checks).toBeGreaterThanOrEqual(2);
			// 2. the same rewrite with the hold lost at the LAST check. Checked first by
			//    atomic, the last one is the backup's, BEFORE it moves anything; checked
			//    after the hook (the pre-fix order), the master is already in deleted/.
			rmSync(deletedDir, { recursive: true, force: true });
			const masterBefore = await paint(master);
			const intoDeleted: string[] = [];
			const realLink = fs.linkSync;
			const realRename = fs.renameSync;
			const link = spyOn(fs, 'linkSync').mockImplementation((from, to) => {
				if (String(to).includes('/deleted/')) intoDeleted.push(String(to));
				return realLink(from, to);
			});
			const rename = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
				if (String(to).includes('/deleted/')) intoDeleted.push(String(to));
				return realRename(from, to);
			});
			let seen = 0;
			let result: Awaited<ReturnType<typeof applyRotationCore>>;
			try {
				result = await rotate(() => {
					seen++;
					if (seen === checks) {
						throw new DedaloError('media.build_running', { message: 'hold lost (test)' });
					}
				});
			} finally {
				link.mockRestore();
				rename.mockRestore();
			}
			expect(result.errors).toHaveLength(1);
			// the master never left its path, not even for a restore
			expect(intoDeleted).toEqual([]);
			expect(readFileSync(pathOf(master)).equals(masterBefore)).toBe(true);
		},
		60_000,
	);
});
