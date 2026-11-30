/**
 * RCX-086 — THE NIGHTLY DUMP SERIES IS PRUNED, AND ONLY ITS OWN FILES.
 *
 * deploy/dedalo-db-backup.sh adds one FULL dump per run; before RCX-086 nothing
 * removed one, so a default install filled its disk (and stopped Postgres on it).
 * The script is RUN here (fake pg_dump / pg_restore) over a planted series:
 *
 *  (a) `--keep N --keep-monthly M` leaves the N newest dumps of THIS series plus the
 *      newest of each of the last M months, and the dump just made;
 *  (b) nothing outside the series is touched: another label, another database, a
 *      panel dump, a `.part`, an `.orphaned` file, a near-miss name, a symlink;
 *  (c) without --keep the dump is still made and kept, nothing is pruned, exit 3.
 *
 * Leg G of deploy_env_contract_tripwire holds every shipped invocation to --keep.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve(import.meta.dir, '../../deploy/dedalo-db-backup.sh');
const ROOT = mkdtempSync(join(tmpdir(), 'dedalo-db-retention-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const DB = 'scratch_museum';
const series = (stamp: string, label = 'timer', db = DB) =>
	`${stamp}.${db}.postgresql_${label}.custom.backup`;

/** A fake toolchain: pg_dump writes a file, pg_restore accepts it. */
const NOW = '2026-11-30_030000';

function toolchain(): { dump: string; restore: string; bin: string } {
	const bin = join(ROOT, 'bin');
	mkdirSync(bin, { recursive: true });
	const dump = join(bin, 'pg_dump');
	const restore = join(bin, 'pg_restore');
	writeFileSync(
		dump,
		'#!/bin/sh\nfor a in "$@"; do case "$a" in --file=*) f=${a#--file=};; esac; done\nprintf DUMP > "$f"\n',
	);
	writeFileSync(restore, '#!/bin/sh\nexit 0\n');
	// The run's clock, pinned: the monthly arithmetic must not depend on today.
	const date = join(bin, 'date');
	writeFileSync(date, `#!/bin/sh\necho ${NOW}\n`);
	for (const file of [dump, restore, date]) chmodSync(file, 0o755);
	return { dump, restore, bin };
}

/** The planted series (all older than today), and the files that are not in it. */
const OLD_SERIES = [
	'2026-11-29_020000', // newest planted
	'2026-11-28_020000',
	'2026-11-27_020000',
	'2026-11-26_020000',
	'2026-10-31_020000', // newest of October
	'2026-10-30_020000',
	'2026-09-30_020000', // newest of September
	'2026-08-31_020000', // newest of August
	'2025-01-31_020000', // newest of an old month
];
const FOREIGN = [
	series('2020-01-01_000000', 'compose'), // another label
	series('2020-01-01_000000', 'timer', 'other_db'), // another database
	'2020-01-01_000000.scratch_museum.postgresql_manual.custom.backup', // a panel dump
	`${series('2020-01-01_000000')}.part`,
	`${series('2020-01-02_000000')}.orphaned`,
	`x${series('2020-01-03_000000')}`, // near miss: prefix
	series('2020-1-04_000000'), // near miss: stamp shape
	'notes.txt',
];

function plant(dir: string): void {
	mkdirSync(dir, { recursive: true });
	for (const stamp of OLD_SERIES) writeFileSync(join(dir, series(stamp)), 'OLD');
	for (const name of FOREIGN) writeFileSync(join(dir, name), 'FOREIGN');
	// A symlink in the series' name is never followed nor counted.
	symlinkSync('/etc/hosts', join(dir, series('2019-01-01_000000')));
}

function run(dir: string, extra: string[]) {
	const { dump, restore, bin } = toolchain();
	return spawnSync(
		'sh',
		[SCRIPT, '--dir', dir, '--db', DB, '--pg-dump', dump, '--pg-restore', restore, ...extra],
		{ encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } },
	);
}

/** The dump this run made (the pinned clock's name). */
const made = (files: string[]) => files.filter((f) => f === series(NOW));

describe('the dump series is pruned to --keep + --keep-monthly (RCX-086)', () => {
	test('(a)+(b) the N newest + the monthlies + the new dump stay; nothing foreign is touched', () => {
		const dir = join(ROOT, 'a');
		plant(dir);
		const result = run(dir, ['--keep', '3', '--keep-monthly', '3']);
		expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
		const files = readdirSync(dir).sort();
		expect(made(files).length).toBe(1);
		const kept = OLD_SERIES.filter((stamp) => files.includes(series(stamp)));
		// newest 3 of the whole series = the new dump + 11-29 + 11-28; monthlies (the
		// newest dump of each of the 3 newest months present: this month's new dump,
		// 2026-10-31, 2026-09-30) — August and the 2025 dump are gone.
		expect(kept).toEqual([
			'2026-11-29_020000',
			'2026-11-28_020000',
			'2026-10-31_020000',
			'2026-09-30_020000',
		]);
		for (const name of FOREIGN) expect(files, name).toContain(name);
		expect(files).toContain(series('2019-01-01_000000'));
		expect(result.stdout).toMatch(/retention: removing 2026-08-31_020000/);
	});

	test('(a) --keep 1 with no monthlies keeps only the dump just made', () => {
		const dir = join(ROOT, 'one');
		plant(dir);
		const result = run(dir, ['--keep', '1']);
		expect(result.status).toBe(0);
		const files = readdirSync(dir);
		expect(made(files).length).toBe(1);
		expect(OLD_SERIES.filter((stamp) => files.includes(series(stamp)))).toEqual([]);
		for (const name of FOREIGN) expect(files, name).toContain(name);
	});

	test('(c) without --keep: the dump is made and kept, nothing pruned, exit 3', () => {
		const dir = join(ROOT, 'c');
		plant(dir);
		const result = run(dir, []);
		expect(result.status).toBe(3);
		expect(result.stderr).toMatch(/NO --keep/);
		const files = readdirSync(dir);
		expect(made(files).length).toBe(1);
		for (const stamp of OLD_SERIES) expect(files).toContain(series(stamp));
	});

	test('a bad --keep or label is refused before anything is dumped', () => {
		for (const extra of [
			['--keep', '0'],
			['--keep', 'x'],
			['--keep', '2', '--keep-monthly', '-1'],
			['--keep', '2', '--label', 't*'],
		]) {
			const dir = join(ROOT, `bad_${extra.join('_').replace(/[^a-z0-9]/gi, '')}`);
			mkdirSync(dir);
			const result = run(dir, extra);
			expect(result.status, extra.join(' ')).toBe(1);
			expect(readdirSync(dir, { withFileTypes: true }).length, extra.join(' ')).toBe(0);
		}
	});
});
