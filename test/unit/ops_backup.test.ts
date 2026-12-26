/**
 * Backup hardening gate (audit S2-35, WS-E item 5).
 *
 * THE GUARANTEES under test (hermetic: a temp backup dir + a FAKE pg_dump
 * script injected through the overrides seam — no real dump runs):
 * - a fast-failing pg_dump (the fe_sendauth class) reports result:false WITH
 *   the log tail in the message — never "OK. backup process running";
 * - an empty artifact left by the failure is deleted (get_backup_files must
 *   never list a zero-byte "backup" as restorable);
 * - a succeeding pg_dump reports result:true and the artifact survives;
 * - PGPASSWORD reaches the child from config.db.password (asserted through
 *   the fake script echoing its environment);
 * - the default backup dir derives from privateDir, not the process cwd.
 *
 * P0-13 (2026-08-30) — A BACKUP COUNTS ONLY WHEN IT HAS BEEN VERIFIED:
 * - a dump that exits non-zero is RETIRED (`*.failed`), never left as a corpse
 *   that the widget lists and the update precondition counts;
 * - a file that only LOOKS like an archive is refused by `verifyBackupArtifact`
 *   and skipped by `newestUsableBackup`;
 * - an artifact still being written (fresh mtime, no verdict) is not a restore
 *   point;
 * - and the degradations NEVER refuse: no pg_restore on the host, or a foreign
 *   (non-custom-format) dump, still counts — a precondition that refuses a
 *   legitimate update because it could not LOOK is an outage.
 *
 * OPS-2 (2026-09-30): pg_dump writes `<final>.part`; a failure leaves neither
 * a `*.backup` nor a `.part` behind.
 *
 * WHAT IS NOT COVERED HERE, stated rather than implied: a REAL custom-format
 * archive truncated mid-data. Building one needs a live pg_dump against a
 * server, which this hermetic gate has no right to require — it lives in
 * backup_restorability_native / backup_freshness_deep_native /
 * backup_inflight_native. What IS gated below is that a legacy cached TOC
 * verdict (`verified_toc`, written by engines before OPS-1) is never trusted.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { config } from '../../src/config/config.ts';
import { privateDir } from '../../src/config/env.ts';
import {
	__test,
	getBackupDir,
	getBackupFiles,
	initBackupSequence,
	newestScheduledBackupName,
	newestUsableBackup,
	resolvePgRestore,
	verifyBackupArtifact,
} from '../../src/core/area_maintenance/backup.ts';
import { markProcessesDir } from '../helpers/test_media_root.ts';

const scratch = mkdtempSync(join(tmpdir(), 'dedalo_backup_'));
const backupDir = join(scratch, 'backups');

// The backup writes a process record (pfile) for the widget's status stream
// (S2-35/DEC-22a) — point the processes dir at scratch so the live
// ../private/processes tree is never touched (read per call via readEnv).
const previousProcessesDir = process.env.DEDALO_MEDIA_PROCESSES_DIR;
process.env.DEDALO_MEDIA_PROCESSES_DIR = markProcessesDir(join(scratch, 'processes'));

/** A fake pg_dump: scans argv for -f <file>, then behaves per the mode file. */
const fakePgDump = join(scratch, 'fake_pg_dump.sh');
writeFileSync(
	fakePgDump,
	`#!/bin/sh
# find the -f argument
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-f" ]; then out="$arg"; fi
  prev="$arg"
done
mode=$(cat "${scratch}/mode")
echo "PGPASSWORD_SEEN=\${PGPASSWORD:-none}" >> "${scratch}/env_seen"
echo "PGSSLMODE_SEEN=\${PGSSLMODE:-none}" >> "${scratch}/env_seen"
if [ "$mode" = "fail" ]; then
  : > "$out"                       # the empty artifact a failed dump leaves
  echo "pg_dump: error: connection to server failed: fe_sendauth: no password supplied" >&2
  exit 1
fi
if [ "$mode" = "fail_partial" ]; then
  # The P0-13 shape: a dump that died PART WAY leaves a big, fresh, non-empty
  # file — exactly what the old existsSync && size>0 check called usable.
  printf 'PGDMPnot-a-complete-archive' > "$out"
  echo "pg_dump: error: query failed: server closed the connection unexpectedly" >&2
  exit 1
fi
# The archive magic and nothing else: this hermetic gate has no real dump, so the
# success leg runs on a host that CANNOT verify (pgRestoreBin: null) — a
# \`.custom.backup\` name without the magic is not_an_archive (OPS-2 review).
printf 'PGDMP-not-a-real-dump-but-nonempty' > "$out"
exit 0
`,
);
chmodSync(fakePgDump, 0o755);

afterAll(() => {
	if (previousProcessesDir === undefined) {
		Reflect.deleteProperty(process.env, 'DEDALO_MEDIA_PROCESSES_DIR');
	} else {
		process.env.DEDALO_MEDIA_PROCESSES_DIR = previousProcessesDir;
	}
	rmSync(scratch, { recursive: true, force: true });
});

describe('backup directory derivation (S2-35)', () => {
	test('default dir derives from privateDir (unless DEDALO_BACKUP_DIR overrides)', () => {
		const dir = getBackupDir();
		if (config.ops.backupDir !== undefined && config.ops.backupDir !== '') {
			expect(dir).toBe(config.ops.backupDir);
		} else {
			expect(dir).toBe(join(privateDir, 'backups', 'db'));
		}
	});
});

describe('initBackupSequence verification (S2-35)', () => {
	test('a fast pg_dump failure reports FAILURE with the log tail, artifact deleted', async () => {
		writeFileSync(join(scratch, 'mode'), 'fail');
		const response = await initBackupSequence(-1, true, {
			backupDir,
			pgDumpBin: fakePgDump,
			fastFailWindowMs: 5000,
		});
		expect(response.ok).toBe(false);
		expect(response.msg).toContain('fe_sendauth'); // pg_dump's own words surfaced
		// The zero-byte artifact was removed → nothing restorable is listed, and no
		// in-flight part is left behind either.
		const leftover = readdirSync(backupDir).filter((name) => name.endsWith('.backup'));
		expect(leftover).toHaveLength(0);
		expect(readdirSync(backupDir).filter((name) => name.endsWith('.part'))).toHaveLength(0);
		expect(getBackupFiles(backupDir)).toEqual([]);
		// The process record ends 'error' with the log tail (the status stream
		// a re-attached widget would poll must not report a dead dump as live).
		const pfiles = readdirSync(join(scratch, 'processes')).filter((n) => n.startsWith('backup_'));
		expect(pfiles.length).toBeGreaterThan(0);
		const record = JSON.parse(
			await Bun.file(join(scratch, 'processes', pfiles[pfiles.length - 1] as string)).text(),
		) as { status: string; errors: string[] };
		expect(record.status).toBe('error');
		expect(record.errors.join('\n')).toContain('fe_sendauth');
	});

	test('a succeeding pg_dump reports success and leaves a non-empty artifact', async () => {
		writeFileSync(join(scratch, 'mode'), 'ok');
		const response = await initBackupSequence(-1, true, {
			backupDir,
			pgDumpBin: fakePgDump,
			// A host that cannot read the bytes back: exit 0 is the proof of
			// completion, and the dump is promoted unproven (the degradation).
			pgRestoreBin: null,
			fastFailWindowMs: 5000,
		});
		expect(response.ok).toBe(true);
		expect(response.file_path).toBeDefined();
		expect(existsSync(response.file_path as string)).toBe(true);
		// The response carries the pfile handle the copied make_backup widget
		// feeds into update_process_status (DEC-22a wire), and the record is
		// terminal 'done' once the artifact is verified.
		expect(typeof response.pfile).toBe('string');
		const pfilePath = join(scratch, 'processes', response.pfile as string);
		expect(existsSync(pfilePath)).toBe(true);
		const record = JSON.parse(await Bun.file(pfilePath).text()) as {
			status: string;
			data: { file_path?: string; msg?: string };
		};
		expect(record.status).toBe('done');
		expect(record.data.file_path).toBe(response.file_path as string);
		expect(record.data.msg ?? '').toContain('not verified (unverifiable_no_pg_restore)');
	});

	test('a dump that failed never blocks the next one under its name; its log is 0600 and follows no link (SEC7-228)', async () => {
		// THE FINDING (2026-12-22): the log was created O_EXCL over the one an earlier failure
		// left, so the next dump of that name answered "pg_dump could not be started". The
		// panel's (forced) name carries the second; the throttled one, used here, only the hour.
		const dir = join(scratch, 'retry_same_name');
		const now = new Date(2026, 5, 7, 8, 9, 10);
		const run = (mode: string, minute: number) => {
			writeFileSync(join(scratch, 'mode'), mode);
			const at = new Date(now);
			at.setMinutes(minute);
			return initBackupSequence(-1, false, {
				backupDir: dir,
				pgDumpBin: fakePgDump,
				pgRestoreBin: null,
				fastFailWindowMs: 5000,
				now: at,
			});
		};
		const failed = await run('fail', 9);
		expect(failed.ok).toBe(false);
		const log = readdirSync(dir).find((name) => name.endsWith('.log')) as string;
		expect(readFileSync(join(dir, log), 'utf-8')).toContain('fe_sendauth');
		// …and a link planted at the log's name: replaced, never written through
		const target = join(scratch, 'log_link_target');
		writeFileSync(target, 'untouched');
		rmSync(join(dir, log));
		symlinkSync(target, join(dir, log));
		const retried = await run('ok', 40);
		expect(retried.ok, retried.msg).toBe(true);
		expect(`${basename(retried.file_path as string)}.log`).toBe(log);
		expect(existsSync(retried.file_path as string)).toBe(true);
		expect(readFileSync(target, 'utf-8')).toBe('untouched');
		expect(lstatSync(join(dir, log)).isFile()).toBe(true);
		expect(statSync(join(dir, log)).mode & 0o777).toBe(0o600);
	});

	test('a link planted at the log name after the removal is refused, not followed (SEC7-228)', () => {
		// The case above plants its link before the removal, so it never reaches the open.
		const dir = mkdtempSync(join(scratch, 'log_race_'));
		const target = join(dir, 'target');
		const missing = join(dir, 'missing');
		writeFileSync(target, 'untouched');
		for (const [name, to] of [
			['to_a_file', target],
			['to_nothing', missing],
		] as const) {
			symlinkSync(to, join(dir, name));
			expect(() => __test.openDumpLog(join(dir, name)), name).toThrow();
		}
		// …nor a file already there: whoever put it may still hold it open
		expect(() => __test.openDumpLog(target)).toThrow();
		expect(readFileSync(target, 'utf-8')).toBe('untouched');
		expect(existsSync(missing)).toBe(false);
		// CONTROL: a free name is created
		__test.openDumpLog(missing);
		expect(statSync(missing).mode & 0o777).toBe(0o600);
	});

	test('RDA-250: a folder this account may write but not chmod still takes the dump; one it owns is tightened', async () => {
		writeFileSync(join(scratch, 'mode'), 'ok');
		const run = (dir: string, chmodDir?: () => void) => {
			mkdirSync(dir);
			chmodSync(dir, 0o770);
			return initBackupSequence(-1, true, {
				backupDir: dir,
				pgDumpBin: fakePgDump,
				pgRestoreBin: null,
				fastFailWindowMs: 5000,
				...(chmodDir === undefined ? {} : { chmodDir }),
			});
		};
		const foreign = join(scratch, 'foreign_dir');
		const taken = await run(foreign, () => {
			throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
		});
		expect(taken.ok, `${taken.msg} ${taken.errors.join()}`).toBe(true);
		expect(existsSync(taken.file_path as string)).toBe(true);
		const owned = join(scratch, 'owned_dir');
		expect((await run(owned)).ok).toBe(true);
		expect(statSync(owned).mode & 0o777).toBe(0o700);
	});

	test('PGPASSWORD threads from config.db.password when set', async () => {
		const seen = existsSync(join(scratch, 'env_seen'))
			? await Bun.file(join(scratch, 'env_seen')).text()
			: '';
		expect(seen.length).toBeGreaterThan(0);
		if (config.db.password !== '') {
			expect(seen).toContain(`PGPASSWORD_SEEN=${config.db.password}`);
		} else {
			// Trust/peer-auth dev box: the child must NOT receive a bogus value.
			expect(seen).toContain('PGPASSWORD_SEEN=none');
		}
		// …and DB_SSLMODE in every run, or a verify-full install dumps unverified (RDA-872)
		const modes = [...seen.matchAll(/PGSSLMODE_SEEN=(\S+)/g)].map((m) => m[1]);
		expect(new Set(modes)).toEqual(new Set([config.db.sslMode]));
	});

	test('getBackupFiles lists newest-first with human sizes (the widget surface)', () => {
		// Its OWN scratch dir (the directory seam, OPS-2) — never the previous
		// test's artifact, never the installation's backup dir. Newest-first is BY
		// NAME (the timestamp leads it, as PHP listed them): the mtimes are planted
		// in the OPPOSITE order, so a sort by mtime reds here. Only `*.backup`
		// names are listed — a running `.part` and a retired `.failed` are not.
		const dir = mkdtempSync(join(scratch, 'listing_'));
		const plant = (name: string, bytes: number, mtimeSeconds: number) => {
			const path = join(dir, name);
			writeFileSync(path, Buffer.alloc(bytes, 1));
			utimesSync(path, mtimeSeconds, mtimeSeconds);
		};
		plant(
			`2026-01-01_000000.${config.db.database}.postgresql_-1_forced_dbv7.custom.backup`,
			1,
			3_000_000,
		);
		plant(
			`2026-03-01_000000.${config.db.database}.postgresql_timer.custom.backup`,
			2048,
			1_000_000,
		);
		plant(
			`2026-02-01_000000.${config.db.database}.postgresql_-1_forced_dbv7.custom.backup`,
			1_572_864,
			2_000_000,
		);
		plant(
			`2026-04-01_000000.${config.db.database}.postgresql_timer.custom.backup.part`,
			10,
			4_000_000,
		);
		plant(
			`2026-05-01_000000.${config.db.database}.postgresql_timer.custom.backup.failed`,
			10,
			5_000_000,
		);
		expect(getBackupFiles(dir)).toEqual([
			{
				name: `2026-03-01_000000.${config.db.database}.postgresql_timer.custom.backup`,
				size: '2.00 KB',
			},
			{
				name: `2026-02-01_000000.${config.db.database}.postgresql_-1_forced_dbv7.custom.backup`,
				size: '1.50 MB',
			},
			{
				name: `2026-01-01_000000.${config.db.database}.postgresql_-1_forced_dbv7.custom.backup`,
				size: '1 byte',
			},
		]);
	});

	test('newestScheduledBackupName: scheduler evidence is a labelled dump of THIS database', () => {
		// The panel's "No scheduler, backups are manual" note reads this null. Each
		// plant below is a way the answer could lie: panel dumps (forced and
		// throttled) are not a scheduler's; another database's timer dump does not
		// back up this one (nor does a db whose name merely EXTENDS this one's); an
		// in-flight part and a retired failure are not dumps at all.
		const dir = mkdtempSync(join(scratch, 'scheduled_'));
		const plant = (name: string) => writeFileSync(join(dir, name), 'PGDMP');
		expect(newestScheduledBackupName('museum', dir)).toBeNull();
		plant('2026-01-01_000000.museum.postgresql_-1_forced_dbv7-0-0.custom.backup');
		plant('2026-01-02_03.museum.postgresql_5_dbv7-0-0.custom.backup');
		plant('2026-01-03_000000.other.postgresql_timer.custom.backup');
		plant('2026-01-04_000000.museum_mht.postgresql_timer.custom.backup');
		plant('2026-01-05_000000.museum.postgresql_timer.custom.backup.part');
		plant('2026-01-06_000000.museum.postgresql_timer.custom.backup.failed');
		expect(newestScheduledBackupName('museum', dir)).toBeNull();
		expect(newestScheduledBackupName('other', dir)).toBe(
			'2026-01-03_000000.other.postgresql_timer.custom.backup',
		);
		plant('2026-02-01_000000.museum.postgresql_timer.custom.backup');
		plant('2026-03-01_000000.museum.postgresql_compose.custom.backup');
		expect(newestScheduledBackupName('museum', dir)).toBe(
			'2026-03-01_000000.museum.postgresql_compose.custom.backup',
		);
		expect(newestScheduledBackupName('museum', join(dir, 'absent'))).toBeNull();
	});
});

/** Far enough ahead that the in-progress window is not what decides a verdict. */
const AFTER_THE_WRITE_WINDOW = Date.now() + 3_600_000;

/**
 * The legs that ask pg_restore itself gate at COLLECTION time — never an early
 * `return` in a body, which reports a PASS having asserted nothing (S2-40). A
 * host without pg_restore is covered by the degradation leg.
 */
const HAS_PG_RESTORE = resolvePgRestore() !== null;

describe('restore-point verification (P0-13)', () => {
	test('a dump that dies PART WAY is retired, not listed as a backup', async () => {
		writeFileSync(join(scratch, 'mode'), 'fail_partial');
		// Its OWN directory: the forced file name is timestamped to the SECOND,
		// and these tests run inside one second of each other.
		const partialDir = join(scratch, 'backups_partial');
		const response = await initBackupSequence(-1, true, {
			backupDir: partialDir,
			pgDumpBin: fakePgDump,
			fastFailWindowMs: 5000,
		});
		// The artifact is NON-EMPTY and fresh — `existsSync && size > 0`, the old
		// verdict, called this a backup and the operator swapped their code tree.
		expect(response.ok).toBe(false);
		const names = readdirSync(partialDir);
		expect(names.filter((name) => name.endsWith('.backup'))).toHaveLength(0);
		expect(names.some((name) => name.endsWith('.backup.failed'))).toBe(true);
		expect(names.filter((name) => name.endsWith('.part'))).toHaveLength(0);
		// …and nothing in the directory now counts as a restore point.
		expect((await newestUsableBackup(partialDir, { nowMs: AFTER_THE_WRITE_WINDOW })).mtimeMs).toBe(
			0,
		);
	});

	test.if(HAS_PG_RESTORE)(
		'a file that only LOOKS like an archive is refused (pg_restore is asked)',
		async () => {
			const fake = join(scratch, `20260101_000000.${config.db.database}.looks-real.custom.backup`);
			writeFileSync(fake, `PGDMP${'\u0000'.repeat(64)}`);
			const verdict = await verifyBackupArtifact(fake, { nowMs: AFTER_THE_WRITE_WINDOW });
			expect(verdict.usable).toBe(false);
			expect(verdict.reason).toBe('not_an_archive');
			// The decisive verdict is cached beside the artifact, so the panel and the
			// update precondition inherit it instead of re-reading the archive.
			expect(existsSync(`${fake}.verified`)).toBe(true);
			// A cached verdict is keyed on (size, mtime) and survives a pg_restore
			// that no longer exists — the cache, not the binary, answers the retry.
			const cached = await verifyBackupArtifact(fake, {
				pgRestoreBin: join(scratch, 'no-such-pg_restore'),
				nowMs: AFTER_THE_WRITE_WINDOW,
			});
			expect(cached.reason).toBe('not_an_archive');
		},
	);

	test.if(HAS_PG_RESTORE)(
		'an artifact being written RIGHT NOW is not a restore point',
		async () => {
			// A running pg_dump owns the freshest mtime in the directory, which is
			// precisely why recency cannot be the test — in EITHER direction. Recency
			// does not make an artifact good, and it does not make one bad: a blanket
			// "too fresh to count" window refused every finished backup for its first
			// 90 seconds, so an operator who took a backup and immediately tried to
			// update was told there was no restore point (2026-08-30).
			//
			// What is asserted is the PROPERTY — a partial write is not a restore
			// point — and the engine reports what it PROVED. A six-byte stub is not an
			// archive and is named as such; a genuinely truncated dump is named
			// `truncated` (backup_restorability_native covers that one against a real
			// pg_dump). `in_progress` remains only for the host that cannot verify.
			const growing = join(
				scratch,
				`20260101_000000.${config.db.database}.still-writing.custom.backup`,
			);
			writeFileSync(growing, 'PGDMP…');
			const verdict = await verifyBackupArtifact(growing, {});
			expect(verdict.usable).toBe(false);
			expect(verdict.reason).toBe('not_an_archive');
		},
	);

	test('DEGRADATION NEVER REFUSES: no pg_restore, and foreign formats, still count', async () => {
		// A host with no pg_restore cannot judge its dumps. Refusing every update
		// there would be an outage caused by the guard, not by a missing backup.
		const custom = join(scratch, `20260101_000000.${config.db.database}.unjudgeable.custom.backup`);
		writeFileSync(custom, 'PGDMP-whatever');
		const blind = await verifyBackupArtifact(custom, {
			pgRestoreBin: null,
			nowMs: AFTER_THE_WRITE_WINDOW,
		});
		expect(blind.usable).toBe(true);
		expect(blind.verified).toBe(false); // usable is NOT the same claim as proven
		expect(blind.reason).toBe('unverifiable_no_pg_restore');
		// Nor is a plain-SQL / foreign dump named *.backup refused for a format
		// this module never claimed to verify: it behaves exactly as before P0-13.
		// (Under any name but OUR `.custom.backup` suffix — that one promises the
		// custom format, and without its magic it is not_an_archive.)
		const foreign = join(scratch, `20260101_000000.${config.db.database}.plain-sql.backup`);
		writeFileSync(foreign, '-- PostgreSQL database dump\nSET statement_timeout = 0;\n');
		const verdict = await verifyBackupArtifact(foreign, { nowMs: AFTER_THE_WRITE_WINDOW });
		expect(verdict.usable).toBe(true);
		expect(verdict.verified).toBe(false);
		expect(verdict.reason).toBe('unverifiable_foreign_format');
		// …and it IS what a "do we have a backup" question finds.
		expect(
			(await newestUsableBackup(scratch, { nowMs: AFTER_THE_WRITE_WINDOW })).mtimeMs,
		).toBeGreaterThan(0);
	});

	test.if(HAS_PG_RESTORE)(
		'a legacy `verified_toc` sidecar is NOT trusted — the artifact is read again',
		async () => {
			// Engines before OPS-1 cached a cheap TOC verdict, and `pg_restore --list`
			// accepts an archive truncated to 60%. Field installs still carry those
			// sidecars: trusting one would bring the blindness straight back.
			const file = join(scratch, `20260101_000000.${config.db.database}.toc-only.custom.backup`);
			writeFileSync(file, `PGDMP${'\u0000'.repeat(32)}`);
			const stats = statSync(file);
			writeFileSync(
				`${file}.verified`,
				JSON.stringify({
					size: stats.size,
					mtimeMs: stats.mtimeMs,
					reason: 'verified_toc',
					verifiedAt: Date.now(),
				}),
			);
			const verdict = await verifyBackupArtifact(file, { nowMs: AFTER_THE_WRITE_WINDOW });
			// It re-ran instead of trusting the legacy sidecar, and the read decided.
			expect(verdict.reason).toBe('not_an_archive');
			expect(verdict.usable).toBe(false);
			const rewritten = JSON.parse(readFileSync(`${file}.verified`, 'utf-8')) as { reason: string };
			expect(rewritten.reason).toBe('not_an_archive');
		},
	);
});
