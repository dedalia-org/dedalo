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
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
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
