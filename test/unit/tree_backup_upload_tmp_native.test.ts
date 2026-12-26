/**
 * THE MEDIA BACKUP LEAVES THE TEMPORARY UPLOADS OUT (2026-12-26).
 *
 * `<media root>/<DEDALO_UPLOAD_TMP_SUBDIR>` holds uploads in flight: chunks half written,
 * files somebody has not imported yet, swept by the engine. The nightly media store copied
 * them all into fourteen generations. It leaves that ONE folder out now:
 *
 *  A. the folder is the engine's own (stagingBaseOf): the same value read the same way
 *     resolves to the same directory, and a value the engine refuses excludes NOTHING;
 *  B. only that folder: a similar name, the same name elsewhere, the name as a glob, all
 *     stay in the copy; a linked `upload` folder is judged like a real one;
 *  C. the rest of the run is as before: hard links, earlier generations, retention;
 *  D. a value that is, or holds, another folder the engine keeps in the media root leaves
 *     nothing out: the script's list is the engine's (mediaTreeEntries), each one run.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { catalogEntry } from '../../src/config/catalog/index.ts';
import { config } from '../../src/config/config.ts';
import { readOptionalString } from '../../src/config/readers.ts';
import { mediaTreeEntries } from '../../src/core/install/media_tree.ts';
import { stagingBaseOf } from '../../src/core/media/ingest/add_file.ts';
import { TEST_MEDIA_MARKER } from '../../src/core/media/test_media_root.ts';
import { mediaTypeFolderNames } from '../../src/core/media/type_folders.ts';
import { markMediaRoot } from '../helpers/media_scratch_root.ts';
import { removeScratchDir, scratchDir } from '../helpers/scratch_dir.ts';

const REPO = join(import.meta.dir, '..', '..');
const SCRIPT = join(REPO, 'deploy', 'dedalo-tree-backup.sh');
const ROOT = scratchDir('tree-upload-tmp-');
afterAll(() => removeScratchDir(ROOT));

const clock = join(ROOT, 'clock');
mkdirSync(clock);
writeFileSync(join(clock, 'date'), '#!/bin/sh\necho "$FAKE_NOW"\n');
chmodSync(join(clock, 'date'), 0o755);

let sites = 0;
/** A media root of its own, holding `files`. */
function site(files: readonly string[]): string {
	const media = join(ROOT, `site_${++sites}`, 'media');
	for (const file of files) put(join(media, file));
	return markMediaRoot(media);
}

function put(path: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, 'bytes');
}

/** One nightly run of the media store; `subdir` undefined leaves the key out of the file. */
function night(
	media: string,
	subdir: string | undefined,
	day = 1,
	extra: string[] = [],
	settings: Record<string, string> = {},
) {
	const env = join(dirname(media), '.env');
	const line = subdir === undefined ? '' : `DEDALO_UPLOAD_TMP_SUBDIR='${subdir}'\n`;
	writeFileSync(env, `MEDIA_PATH='${media}'\n${line}`);
	const dest = join(dirname(media), 'dest');
	const stamp = `2026-12-0${day}_030000`;
	const done = spawnSync(
		SCRIPT,
		[
			...['--env-file', env, '--label', 'media', '--source-key', 'MEDIA_PATH', '--dest', dest],
			...extra,
		],
		{
			env: { PATH: `${clock}:${process.env.PATH ?? ''}`, FAKE_NOW: stamp, ...settings },
			encoding: 'utf8',
		},
	);
	return {
		status: done.status,
		stdout: done.stdout,
		stderr: done.stderr,
		dest,
		generation: join(dest, stamp),
	};
}

/** Every file of a tree, relative and sorted, without the suite's marker. */
function filesOf(root: string, at = root): string[] {
	return readdirSync(at, { withFileTypes: true })
		.flatMap((entry) => {
			const path = join(at, entry.name);
			return entry.isDirectory() ? filesOf(root, path) : [relative(root, path)];
		})
		.filter((file) => file !== TEST_MEDIA_MARKER)
		.sort();
}

const DEFAULT = 'upload/service_upload/tmp';
const PHOTO = 'image/original/a.jpg';

describe('A. the folder is the engine’s', () => {
	test('unset: the catalog default', () => {
		expect(catalogEntry('DEDALO_UPLOAD_TMP_SUBDIR').default).toBe(DEFAULT);
		const run = night(
			site([PHOTO, `${DEFAULT}/7/k/a.part`, 'upload/service_upload/keep']),
			undefined,
		);
		expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' });
		expect(filesOf(run.generation)).toEqual([PHOTO, 'upload/service_upload/keep']);
	});

	/** value → the folder it means, null when the engine refuses it. MEDIA is the media root. */
	const VALUES: Readonly<Record<string, string | null>> = {
		staging: 'staging',
		'staging/': 'staging',
		'./a//b/./c/': 'a/b/c',
		'a/../staging/b': 'staging/b',
		'MEDIA/staging/x': 'staging/x',
		'a b/$HOME "c"': 'a b/$HOME "c"',
		'we[ir]d*/t?mp': 'we[ir]d*/t?mp',
		'back\\slash': 'back\\slash',
		'back\\sl*sh': 'back\\sl*sh',
		'': null,
		'.': null,
		'./': null,
		'/': null,
		'..': null,
		'a/..': null,
		'../media': null,
		'../media2/tmp': null,
		'../../elsewhere': null,
		MEDIA2: null,
		image: null,
		'image/tmp': null,
		'x/../av/tmp': null,
	};

	for (const [spelling, folder] of Object.entries(VALUES)) {
		test(`'${spelling}' → ${folder ?? 'nothing is left out, and the run says so'}`, () => {
			const media = site([PHOTO, 'av/tmp/x.mp4', 'image/tmp/x.jpg', 'other/tmp/f']);
			const value = spelling.replace(/^MEDIA/, media);
			if (folder !== null) put(join(media, folder, '7/k/a.part'));
			let engine: string | null = null;
			try {
				engine = relative(media, stagingBaseOf(media, value));
			} catch {
				engine = null;
			}
			expect(engine).toBe(folder);
			const run = night(media, value);
			expect(run.status, run.stderr).toBe(0);
			expect(filesOf(run.generation)).toEqual([
				'av/tmp/x.mp4',
				PHOTO,
				'image/tmp/x.jpg',
				'other/tmp/f',
			]);
			expect(run.stderr.includes('DEDALO_UPLOAD_TMP_SUBDIR')).toBe(folder === null);
		});
	}

	test('a renamed type folder is still a type folder', () => {
		const media = site(['pictures/tmp/a.jpg']);
		const env = join(dirname(media), '.env');
		writeFileSync(
			env,
			`MEDIA_PATH='${media}'\nDEDALO_IMAGE_FOLDER=/pictures\nDEDALO_UPLOAD_TMP_SUBDIR=pictures/tmp\n`,
		);
		const dest = join(dirname(media), 'dest');
		const done = spawnSync(
			SCRIPT,
			['--env-file', env, '--label', 'media', '--source-key', 'MEDIA_PATH', '--dest', dest],
			{ env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8' },
		);
		expect(done.status, done.stderr).toBe(0);
		expect(filesOf(join(dest, 'latest'))).toEqual(['pictures/tmp/a.jpg']);
	});
});

describe('B. only that folder', () => {
	test('similar names, and the same name elsewhere, are copied', () => {
		const kept = [
			PHOTO,
			'upload/service_upload/tmp.bak/f',
			'upload/service_upload/tmp2/f',
			'upload/service_upload/atmp/f',
			'upload/tmp/f',
			'tmp/f',
			'image/upload/service_upload/tmp/f',
			'other/upload/service_upload/tmp/f',
		];
		const run = night(site([...kept, `${DEFAULT}/f`]), undefined);
		expect(run.status).toBe(0);
		expect(filesOf(run.generation)).toEqual([...kept].sort());
	});

	test('a value with wildcards matches itself alone', () => {
		const media = site([PHOTO, 'st*[ab]?/f', 'stxa1/f', 'st*a1/f']);
		const run = night(media, 'st*[ab]?');
		expect(run.status).toBe(0);
		expect(filesOf(run.generation)).toEqual([PHOTO, 'st*a1/f', 'stxa1/f']);
	});

	test('a folder linked from another volume: the uploads stay out, the rest is copied', () => {
		for (const [name, linked, value] of [
			['upload', 'upload', DEFAULT],
			['wildcards', 'up[l]*', 'up[l]*/tmp'],
		] as const) {
			const media = site([PHOTO]);
			const volume = join(dirname(media), 'volume');
			const inner = value.slice(linked.length + 1);
			put(join(volume, inner, 'a.part'));
			put(join(volume, 'keep/f'));
			symlinkSync(volume, join(media, linked));
			const run = night(media, value);
			expect({ name, status: run.status, stderr: run.stderr }).toEqual({
				name,
				status: 0,
				stderr: '',
			});
			expect(filesOf(run.generation)).toEqual([PHOTO, `${linked}/keep/f`].sort());
		}
	});

	test('the staging folder itself a link to an empty directory is no missing volume', () => {
		const media = site([PHOTO]);
		mkdirSync(join(dirname(media), 'volume'));
		symlinkSync(join(dirname(media), 'volume'), join(media, 'staging'));
		const run = night(media, 'staging');
		expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' });
		expect(filesOf(run.generation)).toEqual([PHOTO]);
		expect(existsSync(join(run.generation, 'staging'))).toBe(false);
	});

	test('any other store is copied whole', () => {
		const media = site([`${DEFAULT}/f`]);
		const dest = join(dirname(media), 'private_copy');
		const done = spawnSync(SCRIPT, ['--label', 'private', '--source', media, '--dest', dest], {
			env: { PATH: process.env.PATH ?? '', DEDALO_UPLOAD_TMP_SUBDIR: DEFAULT },
		});
		expect(done.status).toBe(0);
		expect(filesOf(join(dest, 'latest'))).toEqual([`${DEFAULT}/f`]);
	});
});

describe('C. the rest of the run', () => {
	test('a generation that holds uploads keeps them, and still lends its files', () => {
		const media = site([PHOTO, `${DEFAULT}/f`]);
		const old = join(dirname(media), 'dest', '2026-12-01_030000');
		mkdirSync(dirname(old), { recursive: true });
		expect(spawnSync('cp', ['-pR', media, old]).status).toBe(0);
		const run = night(media, undefined, 2);
		expect(run.status, run.stderr).toBe(0);
		expect(filesOf(old)).toEqual([PHOTO, `${DEFAULT}/f`]);
		expect(filesOf(run.generation)).toEqual([PHOTO]);
		expect(statSync(join(run.generation, PHOTO)).ino).toBe(statSync(join(old, PHOTO)).ino);
		expect(lstatSync(join(media, DEFAULT, 'f')).isFile()).toBe(true);
	});

	test('retention counts as before, and --exclude still works beside it', () => {
		const media = site([PHOTO, 'image/thumb/a.jpg', `${DEFAULT}/f`]);
		for (const day of [1, 2, 3])
			expect(
				night(media, undefined, day, ['--keep', '2', '--exclude', '/image/thumb']).status,
			).toBe(0);
		const dest = join(dirname(media), 'dest');
		expect(
			readdirSync(dest)
				.filter((name) => /^\d{4}-/.test(name))
				.sort(),
		).toEqual(['2026-12-02_030000', '2026-12-03_030000']);
		expect(filesOf(join(dest, 'latest'))).toEqual([PHOTO]);
	});
});

describe('D. the engine’s other folders are never left out', () => {
	/** `[KEY]:<default folder>`, as the script lists them. */
	const listed = (/^OTHER_FOLDERS='([^']*)'$/m.exec(readFileSync(SCRIPT, 'utf8'))?.[1] ?? '')
		.split(/\s+/)
		.filter((pair) => pair !== '')
		.map((pair) => pair.split(':') as [string, string]);
	const media = join(ROOT, 'tree', 'media');
	const staging = config.media.upload.tmpSubdir;
	const types = mediaTypeFolderNames();
	/** The tree the engine provisions, without the type folders and the staging folder. */
	const engine = mediaTreeEntries(media)
		.filter((entry) => entry.base === 'media' && entry.path !== '')
		.map((entry) => entry.path)
		.filter((path) => !types.includes(path.split('/')[0] ?? '') && path !== staging);

	test('the script’s list is the engine’s', () => {
		// A folder its parent entry stands for (`export` of `export/files`) is not listed.
		const parents = new Set(
			[...engine, staging].flatMap((path) =>
				path.split('/').flatMap((_, at, all) => (at === 0 ? [] : [all.slice(0, at).join('/')])),
			),
		);
		const own = engine.filter((path) => path === 'import' || !parents.has(path));
		const script = listed.map(([key, folder]) =>
			(key === '' ? folder : readOptionalString(key) || folder).replace(/^\/+|\/+$/g, ''),
		);
		expect(own.length).toBeGreaterThanOrEqual(4);
		// `import/files`: the CSV import's own folder, made by the tool, not by the tree.
		expect(
			readFileSync(join(REPO, 'tools/tool_import_dedalo_csv/server/index.ts'), 'utf8'),
		).toContain("resolve(root, 'import/files'");
		expect([...script].sort()).toEqual([...own, 'import/files'].sort());
	});

	const VALUES = ['import/files', '.publication', ...engine];
	for (const value of VALUES) {
		test(`'${value}' → nothing is left out, and the run says so`, () => {
			const root = site([PHOTO, `${value}/f`, 'upload/other/f', 'import/history/run/log']);
			const run = night(root, value);
			expect(run.status, run.stderr).toBe(0);
			expect(run.stderr).toContain('leaves nothing out');
			const kept = filesOf(run.generation);
			expect(kept).toContain('import/history/run/log');
			expect(kept).toContain('upload/other/f');
			expect(kept.includes(`${value}/f`)).toBe(value !== '.publication');
		});
	}

	test('a renamed folder is protected under its new name, an export folder by its absolute path', () => {
		const root = site([PHOTO, 'pages/f', 'out/bundles/f']);
		const env = {
			DEDALO_HTML_FILES_FOLDER: '/pages',
			DEDALO_TOOL_EXPORT_FOLDER_PATH: `${root}/out/bundles`,
		};
		for (const value of ['pages', 'out']) {
			const run = night(root, value, value === 'out' ? 2 : 1, [], env);
			expect(run.stderr).toContain('leaves nothing out');
			expect(filesOf(run.generation)).toEqual([PHOTO, 'out/bundles/f', 'pages/f'].sort());
		}
		expect(night(root, 'html_files', 3, [], env).stderr).toBe('');
	});

	test('a folder inside or beside them is left out, and every run names what it left out', () => {
		const root = site([PHOTO, 'import/tmp/f', 'import/history/f', 'imports/f']);
		for (const [day, value, kept] of [
			[1, 'import/tmp', ['import/history/f', 'imports/f']],
			[2, 'imports', ['import/history/f', 'import/tmp/f']],
			[3, undefined, ['import/history/f', 'import/tmp/f', 'imports/f']],
		] as const) {
			const run = night(root, value, day);
			expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' });
			expect(filesOf(run.generation)).toEqual([PHOTO, ...kept].sort());
			expect(run.stdout).toContain(`left out: the temporary uploads, /${value ?? DEFAULT}\n`);
		}
	});
});
