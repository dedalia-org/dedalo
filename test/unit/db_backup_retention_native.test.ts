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
 *      panel dump, a `.part`, another series' `.orphaned` file, a near-miss name, a
 *      symlink;
 *  (c) without --keep the dump is still made and kept, nothing is pruned, exit 3.
 *
 * RCY-361 — NEWEST is by the name's stamp, so a stamp LATER than the run's own
 * clock (a clock that once ran ahead) is not counted: it would take every keep and
 * monthly slot and each run would delete the previous genuine dump. Planted here,
 * they stay, are named on stderr, and yesterday's genuine dump survives.
 *
 * RCX-247 — what a failed run leaves is reclaimed by a later run: the `.orphaned`
 * files earlier runs kept aside from THIS series are removed by the next run —
 * a failing one included — while the ones a run keeps aside itself stay until the
 * run after; a stop while pg_dump writes removes the run's own `.part`.
 *
 * Leg G of deploy_env_contract_tripwire holds every shipped invocation to --keep.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
	utimesSync,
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

function toolchain(now = NOW): { dump: string; restore: string; bin: string } {
	const bin = join(ROOT, `bin_${now}`);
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
	writeFileSync(date, `#!/bin/sh\necho ${now}\n`);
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
	// RCX-247: another series' kept-aside files are not this job's to reclaim, and a
	// suffix off the `.orphaned[.<n>]` grammar is no kept-aside file at all
	`${series('2020-01-02_000000', 'manual')}.orphaned`,
	`${series('2020-01-02_000000', 'timer', 'other_db')}.orphaned`,
	`${series('2020-01-02_000000')}.orphaned.bak`,
	`${series('2020-01-02_000000')}.orphaned.`,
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
	// …nor in a kept-aside name (RCX-247 reclaims regular files only).
	symlinkSync('/etc/hosts', join(dir, `${series('2019-01-02_000000')}.orphaned`));
}

function run(dir: string, extra: string[], now = NOW) {
	const { dump, restore, bin } = toolchain(now);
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
		expect(files).toContain(`${series('2019-01-02_000000')}.orphaned`);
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

describe('a stamp later than the run’s own clock takes no slot (RCY-361)', () => {
	test('future-stamped dumps stay and are named; yesterday’s genuine dump survives --keep', () => {
		const dir = join(ROOT, 'future');
		plant(dir);
		// Written while the clock ran ahead: more of them than --keep + the monthlies.
		const FUTURE = [
			'2027-03-01_020000',
			'2027-02-28_020000',
			'2027-02-27_020000',
			'2027-01-31_020000',
		];
		for (const stamp of FUTURE) writeFileSync(join(dir, series(stamp)), 'FUTURE');
		const result = run(dir, ['--keep', '3', '--keep-monthly', '2']);
		expect(result.status).toBe(0);
		const files = readdirSync(dir);
		// counted from the run's clock as if the future names were not there: the new
		// dump + 11-29 + 11-28 (keep 3), November (the new dump) and October (monthlies)
		expect(OLD_SERIES.filter((stamp) => files.includes(series(stamp)))).toEqual([
			'2026-11-29_020000',
			'2026-11-28_020000',
			'2026-10-31_020000',
		]);
		expect(made(files).length).toBe(1);
		// …and the future ones are neither removed nor silent
		for (const stamp of FUTURE) expect(files, stamp).toContain(series(stamp));
		expect(result.stderr).toMatch(/stamped LATER than this run's clock \(2026-11-30_030000\)/);
		for (const stamp of FUTURE) expect(result.stderr).toContain(series(stamp));
		for (const name of FOREIGN) expect(files, name).toContain(name);
	});

	test('no future stamp, no warning (the clean run stays silent)', () => {
		const dir = join(ROOT, 'no_future');
		plant(dir);
		const result = run(dir, ['--keep', '3']);
		expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
	});
});

/** A pg_restore that disproves only the cut bytes (the engine's damage words): a file
 * starting HALF is damaged, one starting LOST cannot be read here (host-bound), the
 * rest reads back end to end. */
const DISPROVING =
	'#!/bin/sh\nfor a in "$@"; do f="$a"; done\ncase "$(head -c 4 "$f")" in HALF) echo "pg_restore: error: could not read from input file: end of file" >&2; exit 1 ;; LOST) echo "pg_restore: error: could not open input file: Permission denied" >&2; exit 1 ;; esac\nexit 0\n';

describe('a later run reclaims what earlier failed runs left (RCX-247)', () => {
	/** The kept-aside files of THIS series earlier runs left (both name shapes). */
	const KEPT_ASIDE = [
		`${series('2026-11-20_020000')}.orphaned`,
		`${series('2026-11-21_020000')}.orphaned`,
		`${series('2026-11-21_020000')}.orphaned.1`,
		`${series('2026-11-21_020000')}.orphaned.27`,
	];

	test('a FAILING run reclaims them too; nothing foreign is touched', () => {
		const dir = join(ROOT, 'reclaim_failing');
		plant(dir);
		for (const name of KEPT_ASIDE) writeFileSync(join(dir, name), 'HALF');
		// DAMAGED bytes: only the taken-name guard keeps it (a GOOD twin would survive
		// the re-read anyway — round 2 #8: the leg must fail without the guard)
		writeFileSync(
			join(dir, `${series('2026-11-29_020000')}.orphaned`),
			'HALF twin of a taken name',
		);
		const { restore, bin } = toolchain();
		writeFileSync(restore, DISPROVING);
		const failingDump = join(bin, 'pg_dump_fails');
		writeFileSync(failingDump, '#!/bin/sh\necho "connection refused" >&2\nexit 1\n');
		chmodSync(failingDump, 0o755);
		const result = spawnSync(
			'sh',
			[
				SCRIPT,
				'--dir',
				dir,
				'--db',
				DB,
				'--keep',
				'3',
				'--pg-dump',
				failingDump,
				'--pg-restore',
				restore,
			],
			{ encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } },
		);
		expect(result.status).toBe(1);
		const files = readdirSync(dir);
		for (const name of KEPT_ASIDE) expect(files, name).not.toContain(name);
		for (const name of FOREIGN) expect(files, name).toContain(name);
		// a kept-aside file whose final name is TAKEN may be the complete twin of a
		// part adopted into a taken name: it lives as long as that name does
		expect(files).toContain(`${series('2026-11-29_020000')}.orphaned`);
		expect(files).toContain(`${series('2019-01-02_000000')}.orphaned`); // the symlink
		for (const stamp of OLD_SERIES) expect(files, stamp).toContain(series(stamp)); // no prune on failure
		expect(result.stdout).toMatch(
			/reclaiming 2026-11-20_020000\.scratch_museum\.postgresql_timer\.custom\.backup\.orphaned/,
		);
	});

	test('what a run keeps aside itself stays as evidence until the next run', () => {
		const dir = join(ROOT, 'reclaim_next');
		mkdirSync(dir, { recursive: true });
		// a dump killed mid-write two days ago: its part, aged past the adoption threshold
		const part = join(dir, `${series('2026-11-28_020000')}.part`);
		writeFileSync(part, 'HALF a dump that died');
		const old = new Date(Date.now() - 3 * 24 * 3_600_000);
		utimesSync(part, old, old);
		const disproving = DISPROVING;
		const runDay = (now: string) => {
			const tools = toolchain(now);
			writeFileSync(tools.restore, disproving);
			return spawnSync(
				'sh',
				[
					SCRIPT,
					'--dir',
					dir,
					'--db',
					DB,
					'--keep',
					'3',
					'--pg-dump',
					tools.dump,
					'--pg-restore',
					tools.restore,
				],
				{ encoding: 'utf8', env: { PATH: `${tools.bin}:/usr/bin:/bin` } },
			);
		};
		const aside = `${series('2026-11-28_020000')}.orphaned`;
		expect(runDay('2026-11-30_030000').status).toBe(0);
		expect(readdirSync(dir)).toContain(aside); // kept aside by THIS run: evidence
		const second = runDay('2026-12-01_030000');
		expect(second.status).toBe(0);
		expect(readdirSync(dir)).not.toContain(aside); // reclaimed by the next one
		expect(existsSync(part)).toBe(false);
	});

	// Review #25: the ENGINE also keeps parts aside (adoptOrphanedParts), on a weaker
	// verdict than the bytes — the reclaim reads each again and deletes only damage.
	test('only bytes damaged NOW are reclaimed: a complete dump under an .orphaned name is adopted, an unreadable one left', () => {
		const dir = join(ROOT, 'reclaim_reread');
		mkdirSync(dir, { recursive: true });
		const complete = `${series('2026-11-22_020000')}.orphaned`;
		const unreadable = `${series('2026-11-23_020000')}.orphaned`;
		const damaged = `${series('2026-11-24_020000')}.orphaned`;
		writeFileSync(join(dir, complete), 'GOOD complete archive the engine kept aside');
		writeFileSync(join(dir, unreadable), 'LOST to this host for now');
		writeFileSync(join(dir, damaged), 'HALF a dump');
		const tools = toolchain();
		writeFileSync(tools.restore, DISPROVING);
		const result = spawnSync(
			'sh',
			[
				SCRIPT,
				'--dir',
				dir,
				'--db',
				DB,
				'--keep',
				'30',
				'--pg-dump',
				tools.dump,
				'--pg-restore',
				tools.restore,
			],
			{ encoding: 'utf8', env: { PATH: `${tools.bin}:/usr/bin:/bin` } },
		);
		expect(result.status, result.stderr).toBe(0);
		const files = readdirSync(dir);
		expect(files).not.toContain(damaged);
		expect(files).not.toContain(complete);
		expect(files).toContain(series('2026-11-22_020000')); // adopted under its final name
		expect(files).toContain(unreadable); // no verdict on its bytes: left
	});

	test('a stop while pg_dump writes removes the run’s own partial dump', async () => {
		const dir = join(ROOT, 'stopped');
		mkdirSync(dir, { recursive: true });
		const { restore, bin } = toolchain();
		const slowDump = join(bin, 'pg_dump_slow');
		// writes some bytes, then keeps "dumping" until the stop arrives
		writeFileSync(
			slowDump,
			'#!/bin/sh\nfor a in "$@"; do case "$a" in --file=*) f=${a#--file=};; esac; done\nprintf PARTIAL > "$f"\nexec sleep 30\n',
		);
		chmodSync(slowDump, 0o755);
		const child = spawn(
			'sh',
			[
				SCRIPT,
				'--dir',
				dir,
				'--db',
				DB,
				'--keep',
				'3',
				'--pg-dump',
				slowDump,
				'--pg-restore',
				restore,
			],
			{ env: { PATH: `${bin}:/usr/bin:/bin` }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
		);
		let stderr = '';
		child.stderr?.on('data', (chunk) => {
			stderr += String(chunk);
		});
		let done = false;
		const exited = new Promise<number | null>((resolve) =>
			child.on('exit', (code) => {
				done = true;
				resolve(code);
			}),
		);
		const partOf = () => readdirSync(dir).filter((name) => name.endsWith('.part'));
		try {
			for (let waited = 0; partOf().length === 0 && waited < 10_000; waited += 50)
				await Bun.sleep(50);
			expect(partOf()).toHaveLength(1);
			// systemd's stop: SIGTERM to the whole unit (here: the process group)
			process.kill(-(child.pid as number), 'SIGTERM');
			const code = await exited;
			expect(code).not.toBe(0);
			expect(readdirSync(dir)).toEqual([]);
			expect(stderr).toContain('stopped while dumping');
		} finally {
			// review C7a R3 #15: a red precondition never leaves the detached dump group
			// running past the test (writing into ROOT after afterAll removed it)
			if (!done) {
				try {
					process.kill(-(child.pid as number), 'SIGKILL');
				} catch {
					// ESRCH: the group is already gone
				}
			}
		}
	}, 20_000);
});
