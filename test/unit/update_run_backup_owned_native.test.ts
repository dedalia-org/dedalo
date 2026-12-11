/**
 * RCY-081 — THE RUN OWNS ITS RESTORE ARTIFACT (src/core/update/run/run_backup.ts).
 *
 * The run's backup step adopts the newest proven dump — on a default install a
 * member of the nightly series that `deploy/dedalo-db-backup.sh --keep <n>`
 * prunes. An unclosed NEEDS_DB_RESTORE run tells the human to restore the path
 * its journal names; that path must survive the series' retention.
 *
 * Outcome legs, with the REAL pieces: the REAL production backup effect
 * (freshness seam pointing at a scratch series dump) journals the run's own
 * path; then the REAL retention script (fake pg_dump/pg_restore, pinned clock,
 * as db_backup_retention_native drives it) prunes the series past the adopted
 * dump — the run's path still holds the dump's bytes, the series name is gone
 * (anti-vacuity: the prune DID remove it). The next run's step reclaims the
 * earlier run's artifact, but never one an unclosed NEEDS_DB_RESTORE run names.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Freshness } from '../../src/core/update/preconditions.ts';
import {
	createRunJournal,
	type RunJournal,
	writeRunJournal,
} from '../../src/core/update/run/journal.ts';
import { productionRunEffects } from '../../src/core/update/run/production.ts';
import { RUN_BACKUP_DIR, runBackupPath } from '../../src/core/update/run/run_backup.ts';

const SCRIPT = resolve(import.meta.dir, '../../deploy/dedalo-db-backup.sh');
const ROOT = mkdtempSync(join(tmpdir(), 'dedalo-run-backup-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const DB = 'scratch_museum';
const series = (stamp: string) => `${stamp}.${DB}.postgresql_timer.custom.backup`;

/** The fake toolchain of db_backup_retention_native: pg_dump writes, pg_restore accepts, the clock is pinned. */
function toolchain(now: string): string {
	const bin = join(ROOT, `bin_${now}`);
	mkdirSync(bin, { recursive: true });
	writeFileSync(
		join(bin, 'pg_dump'),
		'#!/bin/sh\nfor a in "$@"; do case "$a" in --file=*) f=${a#--file=};; esac; done\nprintf NIGHTLY > "$f"\n',
	);
	writeFileSync(join(bin, 'pg_restore'), '#!/bin/sh\nexit 0\n');
	writeFileSync(join(bin, 'date'), `#!/bin/sh\necho ${now}\n`);
	for (const tool of ['pg_dump', 'pg_restore', 'date']) chmodSync(join(bin, tool), 0o755);
	return bin;
}

function nightly(dir: string, now: string) {
	const bin = toolchain(now);
	return spawnSync(
		'sh',
		[
			SCRIPT,
			...['--dir', dir, '--db', DB, '--keep', '1', '--keep-monthly', '0'],
			...['--pg-dump', join(bin, 'pg_dump'), '--pg-restore', join(bin, 'pg_restore')],
		],
		{ encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } },
	);
}

const runOf = (): RunJournal =>
	createRunJournal({
		from: { release: '7.0.1', data: '7.0.0', model: '7.0.0' },
		to: { release: '7.1.0', data: '7.1.0', model: '7.1.0' },
		plan: [{ release: '7.1.0', step: { kind: 'code' } }],
	});

/** The REAL production backup step over `dump` (the newest proven dump, per the freshness seam). */
function backupStep(dump: string, runs: string, journal: RunJournal) {
	const fresh = async () =>
		({
			newest: 1,
			hours: 1,
			stale: false,
			verified: true,
			verdict: { filePath: dump, mtimeMs: statSync(dump).mtimeMs },
			rejected: [],
		}) as unknown as Freshness;
	return productionRunEffects(
		{
			principal: { userId: -1, isGlobalAdmin: true, isDeveloper: true },
			codeRequest: null,
			waiveBackup: false,
		},
		null,
		undefined,
		{ freshness: fresh, runsRoot: runs },
	).backup(journal);
}

describe('RCY-081: the series retention never deletes the dump a run names', () => {
	test('the journaled path survives the nightly prune of the adopted dump', async () => {
		const dumps = join(ROOT, 'a', 'db');
		mkdirSync(dumps, { recursive: true });
		const adopted = join(dumps, series('2026-11-29_020000'));
		writeFileSync(adopted, 'PRE-RUN DUMP');
		const journal = runOf();
		const backup = await backupStep(adopted, join(ROOT, 'a', 'runs'), journal);
		expect(backup.path).toBe(runBackupPath(adopted, journal.run_id));
		expect(backup.path?.startsWith(join(dumps, RUN_BACKUP_DIR))).toBe(true);
		// the NEEDS_DB_RESTORE report names this path from here on; the timer runs on
		const result = nightly(dumps, '2026-11-30_030000');
		expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
		// anti-vacuity: the prune DID remove the series' name for the adopted dump
		expect(result.stdout).toContain(`removing ${series('2026-11-29_020000')}`);
		expect(existsSync(adopted)).toBe(false);
		// …and the run's own name still holds its bytes
		expect(readFileSync(backup.path as string, 'utf8')).toBe('PRE-RUN DUMP');
	});

	test('the next run reclaims the earlier run’s artifact — never an unclosed NEEDS_DB_RESTORE run’s', async () => {
		const dumps = join(ROOT, 'b', 'db');
		const runs = join(ROOT, 'b', 'runs');
		mkdirSync(dumps, { recursive: true });
		const dump = join(dumps, series('2026-11-29_020000'));
		writeFileSync(dump, 'DUMP');
		const first = runOf();
		const firstPath = (await backupStep(dump, runs, first)).path as string;
		// a run that ended (CONFIRMED-like terminal): its artifact is the next run's to reclaim
		const second = runOf();
		const secondPath = (await backupStep(dump, runs, second)).path as string;
		expect(existsSync(firstPath)).toBe(false);
		expect(existsSync(secondPath)).toBe(true);
		expect(existsSync(dump)).toBe(true); // the series' own file is never touched
		// an unclosed NEEDS_DB_RESTORE run keeps its artifact (fail-safe: the door refuses first)
		const pending: RunJournal = { ...second, state: 'NEEDS_DB_RESTORE' };
		await writeRunJournal(runs, pending);
		const third = runOf();
		await backupStep(dump, runs, third);
		expect(existsSync(secondPath)).toBe(true);
	});
});
