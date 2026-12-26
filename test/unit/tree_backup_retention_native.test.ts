/**
 * RCZ-268 — THE TREE BACKUP'S RETENTION COUNTS ONLY GENERATIONS ITS OWN CLOCK HAS REACHED.
 *
 * deploy/dedalo-tree-backup.sh keeps the N newest generations by NAME stamp. A host whose
 * clock once ran ahead leaves future-stamped generations; counted, they took every slot and
 * each later run removed every genuine generation, the one it had just made included, while
 * `latest` dangled and the run said "complete". The database dumps got this rule first
 * (RCY-361, db_backup_retention_native).
 *
 * Driven for real: the shipped script, the real rsync, and a pinned `date`.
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
	readlinkSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { mediaTypeFolderNames } from '../../src/core/media/type_folders.ts';
import { removeScratchDir, scratchDir } from '../helpers/scratch_dir.ts';

const SCRIPT = join(import.meta.dir, '..', '..', 'deploy', 'dedalo-tree-backup.sh');
const ROOT = scratchDir('tree-retention-');
afterAll(() => removeScratchDir(ROOT));

const NOW = '2026-11-30_030000';
const GENUINE = [
	'2026-11-26_030000',
	'2026-11-27_030000',
	'2026-11-28_030000',
	'2026-11-29_030000',
];
/** More of them than any --keep below. */
const FUTURE = ['2027-02-25_030000', '2027-02-26_030000', '2027-02-27_030000', '2027-02-28_030000'];

const source = join(ROOT, 'source');
mkdirSync(source);
writeFileSync(join(source, 'a.txt'), 'original');
const bin = join(ROOT, 'bin');
mkdirSync(bin);
writeFileSync(join(bin, 'date'), `#!/bin/sh\necho ${NOW}\n`);
chmodSync(join(bin, 'date'), 0o755);

/** A destination holding `stamps`, each a copy of the source (same bytes and mtime). */
function plant(name: string, stamps: string[]): string {
	const dest = join(ROOT, name);
	for (const stamp of stamps) {
		mkdirSync(join(dest, stamp), { recursive: true });
		spawnSync('cp', ['-p', join(source, 'a.txt'), join(dest, stamp, 'a.txt')]);
	}
	return dest;
}

function run(dest: string, keep: number, first = bin) {
	const done = spawnSync(
		'sh',
		[SCRIPT, '--source', source, '--dest', dest, '--label', 'media', '--keep', String(keep)],
		{
			encoding: 'utf8',
			env: { ...process.env, PATH: `${first}:${bin}:${process.env.PATH ?? ''}` },
		},
	);
	const generations = readdirSync(dest)
		.filter((name) => /^\d{4}-\d{2}-\d{2}_\d{6}$/.test(name))
		.sort();
	return { status: done.status, stdout: done.stdout, stderr: done.stderr, generations };
}

describe('a generation stamped later than the run takes no slot (RCZ-268)', () => {
	test('the new generation and the genuine ones survive; the future ones stay and are named', () => {
		const dest = plant('future', [...GENUINE, ...FUTURE]);
		const result = run(dest, 3);
		expect(result.status).toBe(0);
		expect(result.generations).toEqual(['2026-11-28_030000', '2026-11-29_030000', NOW, ...FUTURE]);
		expect(readlinkSync(join(dest, 'latest'))).toBe(NOW);
		expect(readFileSync(join(dest, 'latest', 'a.txt'), 'utf8')).toBe('original');
		expect(result.stderr).toContain(`stamped LATER than this run's clock (${NOW})`);
		for (const stamp of FUTURE) expect(result.stderr).toContain(stamp);
		// linked against yesterday, not against a generation from the skewed period
		expect(result.stdout).toContain('linked against 2026-11-29_030000');
		expect(statSync(join(dest, NOW, 'a.txt')).ino).toBe(
			statSync(join(dest, '2026-11-29_030000', 'a.txt')).ino,
		);
	});

	test('only future generations present: the run keeps its own and links against the newest, never a second full copy', () => {
		const dest = plant('only_future', FUTURE);
		const result = run(dest, 1);
		expect(result.status).toBe(0);
		expect(result.generations).toEqual([NOW, ...FUTURE]);
		expect(result.stdout).toContain(`linked against ${FUTURE.at(-1)}`);
		expect(statSync(join(dest, NOW, 'a.txt')).ino).toBe(
			statSync(join(dest, FUTURE.at(-1) as string, 'a.txt')).ino,
		);
	});

	test('a copy that fails still names the future generations holding the space', () => {
		const dest = plant('enospc', FUTURE);
		const failing = join(ROOT, 'bin_enospc');
		mkdirSync(failing);
		writeFileSync(
			join(failing, 'rsync'),
			'#!/bin/sh\necho "No space left on device" >&2\nexit 11\n',
		);
		chmodSync(join(failing, 'rsync'), 0o755);
		const result = run(dest, 1, failing);
		expect(result.status).not.toBe(0);
		expect(result.generations).toEqual(FUTURE);
		expect(result.stderr).toContain('rsync exited 11');
		for (const stamp of FUTURE) expect(result.stderr).toContain(stamp);
	});

	test('no future stamp: the N newest stay, nothing is said on stderr', () => {
		const dest = plant('clean', GENUINE);
		const result = run(dest, 2);
		expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
		expect(result.generations).toEqual(['2026-11-29_030000', NOW]);
		expect(existsSync(join(dest, '2026-11-26_030000'))).toBe(false);
	});
});

/**
 * THE MEDIA STORE — what `--source-key MEDIA_PATH` adds, on the layouts the manual allows:
 * a type folder that is a link to another volume (RDA-600), and a volume that is not
 * mounted (RDA-601).
 */
describe('the media store copies what the museum has, or fails', () => {
	const clock = join(ROOT, 'bin_clock');
	mkdirSync(clock);
	writeFileSync(join(clock, 'date'), '#!/bin/sh\necho "$FAKE_NOW"\n');
	chmodSync(join(clock, 'date'), 0o755);

	/** One nightly run of the media store on day `day`. */
	function night(root: string, day: number, extra: string[] = []) {
		const dest = join(root, 'dest');
		const stamp = `2026-12-${String(day).padStart(2, '0')}_030000`;
		const args = ['--source-key', 'MEDIA_PATH', '--dest', dest, '--label', 'media', '--keep', '14'];
		const done = spawnSync('sh', [SCRIPT, ...args, ...extra], {
			encoding: 'utf8',
			env: {
				PATH: `${clock}:${process.env.PATH ?? ''}`,
				MEDIA_PATH: join(root, 'media'),
				FAKE_NOW: stamp,
			},
		});
		return {
			status: done.status,
			stdout: done.stdout,
			stderr: done.stderr,
			generation: join(dest, stamp),
			names: existsSync(dest) ? readdirSync(dest).filter((name) => /^\d{4}-/.test(name)) : [],
		};
	}

	/** A file with its parents. */
	function put(path: string, text = 'bytes') {
		mkdirSync(join(path, '..'), { recursive: true });
		writeFileSync(path, text);
	}
	const inode = (path: string) => statSync(path).ino;

	test('RDA-600: a linked type folder is copied as files, and hard linked the next night', () => {
		const root = join(ROOT, 'linked');
		put(join(root, 'media/av/original/x.mp4'));
		put(join(root, 'volume two/original/a.jpg'), 'the only copy');
		symlinkSync(join(root, 'volume two'), join(root, 'media/image'));
		// an alias of a folder of the tree stays a link: its content is already copied
		symlinkSync('av', join(root, 'media/video'));
		const first = night(root, 1);
		expect(first.stderr).toBe('');
		expect(first.status).toBe(0);
		expect(lstatSync(join(first.generation, 'image')).isDirectory()).toBe(true);
		const copied = join(first.generation, 'image/original/a.jpg');
		expect(readFileSync(copied, 'utf8')).toBe('the only copy');
		expect(inode(copied)).not.toBe(inode(join(root, 'volume two/original/a.jpg')));
		expect(existsSync(join(first.generation, 'av/original/x.mp4'))).toBe(true);
		expect(readlinkSync(join(first.generation, 'video'))).toBe('av');
		const second = night(root, 2);
		expect(second.status).toBe(0);
		expect(inode(join(second.generation, 'image/original/a.jpg'))).toBe(inode(copied));
		expect(inode(join(second.generation, 'av/original/x.mp4'))).toBe(
			inode(join(first.generation, 'av/original/x.mp4')),
		);
	});

	test('RDA-600: a generation that holds the bare link never lends the live file to the next one', () => {
		for (const [name, linkedNow] of [
			['old_link_kept', true],
			['old_link_replaced', false],
		] as const) {
			const root = join(ROOT, name);
			const volume = join(root, 'volume');
			put(join(volume, 'original/a.jpg'));
			mkdirSync(join(root, 'media'), { recursive: true });
			if (linkedNow) symlinkSync(volume, join(root, 'media/image'));
			else spawnSync('cp', ['-pR', volume, join(root, 'media/image')]);
			mkdirSync(join(root, 'dest/2026-12-01_030000'), { recursive: true });
			symlinkSync(volume, join(root, 'dest/2026-12-01_030000/image'));
			const run = night(root, 2);
			expect(run.status).toBe(0);
			const copied = join(run.generation, 'image/original/a.jpg');
			expect(lstatSync(copied).isFile()).toBe(true);
			expect(inode(copied)).not.toBe(inode(join(volume, 'original/a.jpg')));
		}
	});

	test('RDA-600: an anchored --exclude means the same inside a linked folder', () => {
		const root = join(ROOT, 'linked_exclude');
		put(join(root, 'volume/original/a.jpg'));
		put(join(root, 'volume/thumb/a.jpg'));
		put(join(root, 'volume/av/b.jpg'));
		put(join(root, 'media/av/x.mp4'));
		symlinkSync(join(root, 'volume'), join(root, 'media/image'));
		const run = night(root, 1, ['--exclude', '/image/thumb', '--exclude', '/av']);
		expect(run.status).toBe(0);
		expect(readdirSync(join(run.generation, 'image')).sort()).toEqual(['av', 'original']);
		expect(existsSync(join(run.generation, 'av'))).toBe(false);
	});

	test('RDA-600: a link that leads nowhere, or to an empty directory, fails the run and is named', () => {
		for (const [name, target] of [
			['dangling', 'gone'],
			['empty_target', 'empty'],
		] as const) {
			const root = join(ROOT, name);
			put(join(root, 'media/av/original/x.mp4'));
			mkdirSync(join(root, 'empty'));
			symlinkSync(join(root, target), join(root, 'media/image'));
			const run = night(root, 1);
			expect(run.status).not.toBe(0);
			expect(run.stderr).toContain('image');
			expect(run.stderr).toContain('NOT MOUNTED');
			expect(run.names).toEqual([]);
		}
	});

	test('RDA-601: an empty source after a full generation fails, and the next good run still links', () => {
		const root = join(ROOT, 'unmounted');
		put(join(root, 'media/image/original/a.jpg'));
		const first = night(root, 1);
		expect(first.status).toBe(0);
		renameSync(join(root, 'media'), join(root, 'unplugged'));
		mkdirSync(join(root, 'media/lost+found'), { recursive: true });
		const outage = night(root, 2);
		expect(outage.status).not.toBe(0);
		expect(outage.stderr).toContain('NOT MOUNTED');
		expect(outage.names).toEqual(['2026-12-01_030000']);
		rmSync(join(root, 'media'), { recursive: true });
		renameSync(join(root, 'unplugged'), join(root, 'media'));
		// an empty generation recorded by an earlier release is not linked against
		mkdirSync(join(root, 'dest/2026-12-03_030000'));
		const back = night(root, 4);
		expect(back.status).toBe(0);
		expect(inode(join(back.generation, 'image/original/a.jpg'))).toBe(
			inode(join(first.generation, 'image/original/a.jpg')),
		);
	});

	test('RDA-601: every media type folder of the engine is asked; other folders may empty', () => {
		for (const folder of mediaTypeFolderNames()) {
			const root = join(ROOT, `one_volume_${folder}`);
			for (const each of mediaTypeFolderNames()) put(join(root, 'media', each, 'original/f'));
			put(join(root, 'media/staging/f'));
			expect(night(root, 1).status).toBe(0);
			rmSync(join(root, 'media/staging/f'));
			expect(night(root, 2).status).toBe(0);
			rmSync(join(root, 'media', folder, 'original'), { recursive: true });
			const outage = night(root, 3);
			expect(outage.status).not.toBe(0);
			expect(outage.stderr).toContain(`the media folder(s) ${folder} of`);
			expect(outage.names).toHaveLength(2);
			// RDA-937: the engine's boot fills the bare mount point with empty quality folders
			mkdirSync(join(root, 'media', folder, 'original/0'), { recursive: true });
			mkdirSync(join(root, 'media', folder, 'thumb'));
			// …and what a volume's own check recovered is not the museum's file
			put(join(root, 'media', folder, 'lost+found/#12'));
			const booted = night(root, 4);
			expect(booted.status).not.toBe(0);
			expect(booted.stderr).toContain(`the media folder(s) ${folder} of`);
			expect(booted.names).toHaveLength(2);
		}
	}, 30_000);

	test('RDA-937: generations of an outage already recorded do not hide the one that holds the images', () => {
		const root = join(ROOT, 'recorded_outage');
		put(join(root, 'media/image/original/a.jpg'));
		put(join(root, 'media/av/original/x.mp4'));
		expect(night(root, 1).status).toBe(0);
		// what an earlier release wrote on the nights after: the folders, without a file
		for (const day of ['02', '03'])
			mkdirSync(join(root, `dest/2026-12-${day}_030000/image/original`), { recursive: true });
		rmSync(join(root, 'media/image/original/a.jpg'));
		expect(night(root, 4).stderr).toContain('NOT MOUNTED');
	});

	test('RDA-937: a museum with no image yet is not an outage: the empty quality folders are backed up every night', () => {
		const root = join(ROOT, 'no_image_yet');
		mkdirSync(join(root, 'media/image/original'), { recursive: true });
		put(join(root, 'media/av/original/x.mp4'));
		for (const day of [1, 2, 3]) {
			const run = night(root, day);
			expect(run.status, run.stderr).toBe(0);
			expect(run.names).toHaveLength(day);
		}
	});

	// RDF-15/16: the old copies were copied again, in full, every night.
	test('a destination inside its own source is never copied, wherever it is and however it is named', () => {
		const shapes: { name: string; dest: string; via?: string }[] = [
			{ name: 'in_a_folder', dest: 'media/copies/media' },
			{ name: 'at_the_root', dest: 'media/media' },
			{ name: 'odd names', dest: 'media/my [old] *copies?/me\\dia' },
			{ name: 'a backslash alone', dest: 'media/co\\pies/media' },
			{ name: 'in_a_linked_folder', dest: 'volume/copies/media' },
			{ name: 'reached_through_a_link', dest: 'media/copies/media', via: 'shortcut/media' },
		];
		for (const { name, dest, via } of shapes) {
			const root = join(ROOT, `inside ${name}`);
			put(join(root, 'media/av/original/x.mp4'));
			put(join(root, 'media/av/copies/media/x.mp4'));
			put(join(root, 'volume/original/a.jpg'));
			symlinkSync(join(root, 'volume'), join(root, 'media/image'));
			mkdirSync(join(root, dest), { recursive: true });
			symlinkSync(join(root, 'media/copies'), join(root, 'shortcut'));
			// links in the media folder to the newest copy, and to all of them: not copied either
			symlinkSync(join(root, dest, 'latest'), join(root, 'media/newest'));
			symlinkSync(join(root, dest), join(root, 'media/all_the_copies'));
			const extra = ['--dest', join(root, via ?? dest)];
			const listing = (day: number) => {
				const run = night(root, day, extra);
				expect(run.status, `${name}: ${run.stderr}`).toBe(0);
				expect(run.stdout, name).toContain('— left out: ');
				const stamp = `2026-12-0${day}_030000`;
				// find follows no link, as rsync does
				const found = spawnSync('find', ['.'], { cwd: join(root, dest, stamp), encoding: 'utf8' });
				return found.stdout
					.split('\n')
					.map((path) => path.slice(2))
					.sort();
			};
			mkdirSync(join(root, dest, '2026-11-30_030000'));
			symlinkSync('2026-11-30_030000', join(root, dest, 'latest'));
			const first = listing(1);
			expect(first, name).toContain('av/original/x.mp4');
			expect(first, name).toContain('image/original/a.jpg');
			// RDA-1629: the same path deeper in the tree is not the backup folder
			expect(first, name).toContain('av/copies/media/x.mp4');
			expect(first.join('\n'), name).not.toMatch(/\d{4}-\d{2}-\d{2}_\d{6}/);
			expect(listing(2), name).toEqual(first);
			expect(listing(3), name).toEqual(first);
		}
	}, 30_000);

	// RDF-48/56/58: the store NAME alone never leaves a folder out: what it holds does.
	// Each name in turn is a real store, by another kind of evidence; the other four are the
	// museum's own folders of that name.
	test('beside a destination in the source only a real store is left out: a folder that just has the name of one is copied', () => {
		const evidence = {
			db: '2026-11-30_030000.dedalo.custom.backup',
			rag: '.incomplete_2026-11-30_030000/x',
			media: '2026-11-30_030000/a.jpg',
			private: 'BACKUP_FAILED',
			state: 'LAST_OK',
		};
		const names = Object.keys(evidence);
		for (const [store, held] of Object.entries(evidence)) {
			const root = join(ROOT, `only_${store}_is_a_store`);
			put(join(root, 'media/av/original/x.mp4'));
			put(join(root, 'media', store, held));
			const own = names
				.filter((name) => name !== store)
				// a stamped name deeper down is the museum's too: a store has it at its first level
				.flatMap((name) => [`${name}/plan.pdf`, `${name}/scans/2026-11-30_030000.jpg`]);
			for (const file of own) put(join(root, 'media', file));
			const run = night(root, 1, ['--dest', join(root, 'media/copies')]);
			expect(run.status, `${store}: ${run.stderr}`).toBe(0);
			const copy = join(root, 'media/copies/2026-12-01_030000');
			expect(readdirSync(copy).sort(), store).toEqual(
				['av', ...names.filter((name) => name !== store)].sort(),
			);
			for (const file of own) expect(existsSync(join(copy, file)), `${store}: ${file}`).toBe(true);
		}
	}, 30_000);

	// Leaving out the destination must not leave out the only copy of the originals.
	test('a linked media folder that lies in the destination folder, and is no backup, is copied', () => {
		for (const dest of ['dest', 'media/copies']) {
			const root = join(ROOT, `originals_beside_the_copies_${basename(dest)}`);
			put(join(root, 'media/av/original/x.mp4'));
			put(join(root, dest, 'image/original/a.jpg'));
			symlinkSync(join(root, dest, 'image'), join(root, 'media/image'));
			for (const day of [1, 2]) {
				const run = night(root, day, ['--dest', join(root, dest)]);
				expect(run.status, run.stderr).toBe(0);
				const copy = join(root, dest, `2026-12-0${day}_030000/image`);
				expect(lstatSync(copy).isDirectory(), dest).toBe(true);
				expect(existsSync(join(copy, 'original/a.jpg')), dest).toBe(true);
			}
		}
	});

	test('only the media store leaves the publication markers out: another tree keeps a folder of that name', () => {
		const own = join(source, '.publication/x');
		put(own);
		try {
			const result = run(join(ROOT, 'not_media'), 1);
			expect(result.status, result.stderr).toBe(0);
			expect(existsSync(join(ROOT, 'not_media', NOW, '.publication/x'))).toBe(true);
		} finally {
			rmSync(join(source, '.publication'), { recursive: true });
		}
	});

	test('a destination that is a link: the other stores beside the link are left out too', () => {
		const root = join(ROOT, 'linked_store');
		put(join(root, 'media/av/original/x.mp4'));
		put(join(root, 'media/backups/private/2026-11-30_030000/.env'));
		put(join(root, 'media/backups/ontology/kept.json'));
		mkdirSync(join(root, 'volume/media'), { recursive: true });
		symlinkSync(join(root, 'volume/media'), join(root, 'media/backups/media'));
		const run = night(root, 1, ['--dest', join(root, 'media/backups/media')]);
		expect(run.status, run.stderr).toBe(0);
		const copy = join(root, 'volume/media/2026-12-01_030000');
		expect(existsSync(join(copy, 'backups/private'))).toBe(false);
		expect(existsSync(join(copy, 'backups/ontology/kept.json'))).toBe(true);
	});

	test('a destination that is a link: the other stores beside its REAL folder are left out too', () => {
		const root = join(ROOT, 'linked_from_outside');
		put(join(root, 'media/av/original/x.mp4'));
		put(join(root, 'media/backups/private/2026-11-30_030000/.env'));
		put(join(root, 'media/backups/ontology/kept.json'));
		mkdirSync(join(root, 'media/backups/media'));
		symlinkSync(join(root, 'media/backups/media'), join(root, 'copies'));
		const run = night(root, 1, ['--dest', join(root, 'copies')]);
		expect(run.status, run.stderr).toBe(0);
		const copy = join(root, 'media/backups/media/2026-12-01_030000');
		expect(readdirSync(join(copy, 'backups'))).toEqual(['ontology']);
	});

	test('a link to the tree a failed night left is not followed: the run removes that tree', () => {
		const root = join(ROOT, 'link_to_unfinished');
		const unfinished = join(root, 'dest/.incomplete_2026-11-30_030000');
		put(join(root, 'media/av/original/x.mp4'));
		put(join(unfinished, 'av/original/x.mp4'));
		symlinkSync(unfinished, join(root, 'media/unfinished'));
		const run = night(root, 1);
		expect(run.status, run.stderr).toBe(0);
		expect(existsSync(unfinished)).toBe(false);
		expect(lstatSync(join(run.generation, 'unfinished')).isSymbolicLink()).toBe(true);
	});

	test('a destination that IS the source is refused', () => {
		const root = join(ROOT, 'same_folder');
		put(join(root, 'media/av/original/x.mp4'));
		const run = night(root, 1, ['--dest', join(root, 'media/')]);
		expect(run.status).not.toBe(0);
		expect(run.stderr).toContain('is the source itself');
		expect(readdirSync(join(root, 'media'))).toEqual(['av']);
	});

	// root enters any folder, so there is no such case for it
	test.skipIf(process.getuid?.() === 0)(
		'a destination that cannot be entered is refused by name',
		() => {
			const root = join(ROOT, 'closed');
			put(join(root, 'media/av/original/x.mp4'));
			mkdirSync(join(root, 'dest'));
			chmodSync(join(root, 'dest'), 0o600);
			const run = night(root, 1);
			chmodSync(join(root, 'dest'), 0o755);
			expect(run.status).not.toBe(0);
			expect(run.stderr).toContain('cannot enter the destination');
			expect(readdirSync(join(root, 'dest'))).toEqual([]);
		},
	);

	// The markers say what is public NOW: a copy of them, put back, opened again the media of
	// a record unpublished since.
	test('RDA-902: the publication markers are in no generation, and the documented restore leaves the live ones', () => {
		const root = join(ROOT, 'markers');
		const marker = 'media/.publication/pub/test3_7';
		put(join(root, 'media/image/original/a.jpg'));
		put(join(root, marker));
		const first = night(root, 1);
		expect(first.status).toBe(0);
		expect(readdirSync(first.generation)).toEqual(['image']);
		// a generation of an earlier release holds them; unpublished since; the page's command
		put(join(first.generation, '.publication/pub/test3_7'));
		rmSync(join(root, marker));
		rmSync(join(root, 'media/image/original/a.jpg'));
		const page = readFileSync(join(import.meta.dir, '../../docs/administration/backup.md'), 'utf8');
		const command = /^\s*(rsync -a .*<generation>.*)$/m.exec(page)?.[1];
		expect(command, 'the media restore command of backup.md').toBeDefined();
		const restored = spawnSync(
			'sh',
			[
				'-c',
				(command as string)
					.replace('<backup directory>/media/<generation>', first.generation)
					.replace('<media directory>', join(root, 'media')),
			],
			{ encoding: 'utf8' },
		);
		expect(restored.stderr).toBe('');
		expect(existsSync(join(root, 'media/image/original/a.jpg'))).toBe(true);
		expect(existsSync(join(root, marker))).toBe(false);
	});
});
