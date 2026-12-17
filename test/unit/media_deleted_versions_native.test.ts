/**
 * The deleted/ store keeps EVERY previous version, and gives them back in time order.
 *
 * RCX-089 — the soft-delete stamp is minute-granular (`Y-m-d_Hi`) and the move was a
 * `rename`, so two overwrites of one master within a minute named the same deleted/
 * file and the second silently replaced the first: the archival original was gone.
 * moveToDeleted now claims the name exclusively and ladders `-1`, `-2`, ….
 *
 * RCX-249 — versions were ordered by NAME (natural sort), and a PHP-era `Gis` stamp
 * (5–6 digits) ranked above every `Hi` stamp (3–4 digits) of the same day, so an
 * undelete restored the wrong version. They are ordered by the time the stamp names.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import {
	listDeletedVersions,
	moveToDeleted,
	renameOldFiles,
} from '../../src/core/media/file_ops.ts';
import {
	buildMediaLocation,
	type MediaIdentity,
	type MediaPathOptions,
} from '../../src/core/media/path.ts';
import { mustGet } from '../helpers/assert.ts';
import { resetMediaRoot } from '../helpers/media_scratch_root.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const ROOT = scratchDir('media_deleted_versions');
const image = mustGet(mediaTypeOf('component_image'), 'image spec');
const pathOpts: MediaPathOptions = { initialMediaPath: '', maxItemsFolder: null, mediaRoot: ROOT };
const identity: MediaIdentity = {
	componentTipo: 'test99',
	sectionTipo: 'test3',
	sectionId: 7,
	lang: null,
};

beforeAll(() => resetMediaRoot(ROOT));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

function master(): string {
	return buildMediaLocation(image, identity, 'original', 'jpg', pathOpts).absolutePath;
}

describe('no backup replaces another (RCX-089)', () => {
	test('three overwrites of one master in ONE minute keep all three previous versions', () => {
		const path = master();
		mkdirSync(dirname(path), { recursive: true });
		const now = new Date(2026, 11, 11, 10, 30, 5);
		const moved: string[] = [];
		for (const bytes of ['first', 'second', 'third']) {
			writeFileSync(path, bytes);
			// the upload's pre-overwrite backup and the plain soft-delete share the door
			const target =
				bytes === 'second'
					? renameOldFiles(path, now, ROOT)
					: moveToDeleted(path, { now, mediaRoot: ROOT, owner: null });
			moved.push(mustGet(target, 'moved'));
		}
		expect(new Set(moved).size).toBe(3);
		expect(moved.map((p) => readFileSync(p, 'utf8'))).toEqual(['first', 'second', 'third']);
		expect(moved[1]).toEndWith('_deleted_2026-12-11_1030-1.jpg');
		// every one of them is a listed version (the scan's grammar knows the suffix)
		expect(listDeletedVersions(image, identity, 'original', 'jpg', pathOpts)).toEqual(moved);
		rmSync(join(dirname(path), 'deleted'), { recursive: true });
	});
});

describe('deleted versions are ordered by time, not by name (RCX-249)', () => {
	test('a PHP-era Gis stamp of 09:05:00 is OLDER than this engine’s Hi stamp of 21:00', () => {
		const path = master();
		const deleted = join(dirname(path), 'deleted');
		mkdirSync(deleted, { recursive: true });
		const stem = 'test99_test3_7';
		const at = (name: string, mtime: number): string => {
			const p = join(deleted, name);
			writeFileSync(p, name);
			utimesSync(p, new Date(mtime), new Date(mtime));
			return p;
		};
		const t = Date.UTC(2026, 0, 1);
		const morningGis = at(`${stem}_deleted_2026-03-04_90500.jpg`, t + 1000);
		const eveningHi = at(`${stem}_deleted_2026-03-04_2100.jpg`, t);
		const eveningHiSecond = at(`${stem}_deleted_2026-03-04_2100-1.jpg`, t);
		const noonGis = at(`${stem}_deleted_2026-03-04_120000.jpg`, t);
		const earlyHi = at(`${stem}_deleted_2026-03-04_905.jpg`, t);
		// a later day sorts after every stamp of the day before it
		const tieOld = at(`${stem}_deleted_2026-03-05_1000.jpg`, t);
		const previousDay = at(`${stem}_deleted_2026-03-03_2359.jpg`, t);
		expect(readdirSync(deleted)).toHaveLength(7);
		expect(listDeletedVersions(image, identity, 'original', 'jpg', pathOpts)).toEqual([
			previousDay,
			earlyHi, // 09:05:00 — Hi; ties with morningGis on time, then the suffix, then mtime
			morningGis,
			noonGis,
			eveningHi,
			eveningHiSecond,
			tieOld,
		]);
	});
});
