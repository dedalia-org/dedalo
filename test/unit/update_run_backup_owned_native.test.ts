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

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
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
import { copyFile, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { syncPathAsync } from '../../src/core/files/durable_async.ts';
import type { Freshness } from '../../src/core/update/preconditions.ts';
import {
	createRunJournal,
	ensureRunsRoot,
	type RunJournal,
	writeRunJournal,
} from '../../src/core/update/run/journal.ts';
import { productionRunEffects } from '../../src/core/update/run/production.ts';
import {
	ownRunBackup,
	RUN_BACKUP_DIR,
	type RunBackupFs,
	reclaimRunBackups,
	runBackupPath,
} from '../../src/core/update/run/run_backup.ts';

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
		// the REAL retention script runs once per pinned night (bash + fake pg tools):
		// seconds under a loaded host, past bun's 5 s default
	}, 60_000);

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

/**
 * AB2/AB8 — ownRunBackup's own branches, on a scratch dump directory, with the
 * filesystem doors planted where the host cannot be made to refuse (a hard link
 * across devices, a short copy): the copy fallback keeps the dump's times, a short
 * copy is refused and leaves nothing, a resumed step accepts its own published
 * name, and the name is DURABLE before the journal names it (every created level's
 * parent, the copy's temp before its rename, the run directory after).
 */
describe('AB2/AB8: ownRunBackup — copy fallback, short copy, resume, durability; reclaim never follows', () => {
	let seq = 0;
	/** A scratch dump directory holding one dump with an old mtime. */
	const plantDump = () => {
		const dir = join(ROOT, `branches_${++seq}`);
		mkdirSync(dir, { recursive: true });
		const dump = join(dir, `2026-01-01_000000.${DB}.postgresql_timer.custom.backup`);
		writeFileSync(dump, 'PGDMP planted dump bytes '.repeat(64));
		utimesSync(dump, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
		return { dir, dump };
	};
	/** The real doors, a refused link, and every fsync recorded in order. */
	const doors = (overrides: Partial<RunBackupFs> = {}) => {
		const synced: [string, boolean][] = [];
		const fs: RunBackupFs = {
			link: async (a, b) => link(a, b),
			copyFile: async (a, b, mode) => copyFile(a, b, mode),
			sync: async (path, directory) => {
				synced.push([path, directory]);
				await syncPathAsync(path, directory);
			},
			...overrides,
		};
		return { fs, synced };
	};
	const refused = (code: string) => async () => {
		throw Object.assign(new Error(`planted ${code}`), { code });
	};

	test("a refused link (EXDEV) copies: same bytes, the DUMP's mtime, its own inode, no temp left, durable", async () => {
		const { dir, dump } = plantDump();
		const { fs, synced } = doors({ link: refused('EXDEV') });
		const owned = await ownRunBackup(dump, 'R1', fs);
		expect(owned).toBe(runBackupPath(dump, 'R1'));
		expect(readFileSync(owned, 'utf8')).toBe(readFileSync(dump, 'utf8'));
		expect(statSync(owned).mtimeMs).toBe(statSync(dump).mtimeMs);
		expect(statSync(owned).ino).not.toBe(statSync(dump).ino);
		const runDir = join(dir, RUN_BACKUP_DIR, 'R1');
		expect(readdirSync(runDir)).toEqual([dump.split('/').pop() as string]);
		// durable: both created levels' parents, the temp before its rename, the run dir last
		const dirs = synced.filter(([, d]) => d).map(([p]) => p);
		expect(dirs).toEqual(
			expect.arrayContaining([resolve(dir), resolve(dir, RUN_BACKUP_DIR), runDir]),
		);
		const tempAt = synced.findIndex(([p, d]) => !d && p.startsWith(`${owned}`));
		expect(tempAt).toBeGreaterThan(-1);
		expect(synced.at(-1)).toEqual([runDir, true]);
	});

	test('a resumed step after a copy fallback: link → EEXIST (Linux reports it before EXDEV) accepts its own PUBLISHED copy; another file of the name is refused', async () => {
		const { dir, dump } = plantDump();
		const owned = await ownRunBackup(dump, 'R1b', doors({ link: refused('EXDEV') }).fs);
		const ino = statSync(owned).ino;
		expect(ino).not.toBe(statSync(dump).ino); // a copy, not a link: only size + mtime can match
		const noCopy: RunBackupFs['copyFile'] = async () => {
			throw new Error('planted: a resumed step must not copy again');
		};
		const resumed = doors({ link: refused('EEXIST'), copyFile: noCopy }).fs;
		expect(await ownRunBackup(dump, 'R1b', resumed)).toBe(owned);
		expect(statSync(owned).ino).toBe(ino);
		const runDir = join(dir, RUN_BACKUP_DIR, 'R1b');
		expect(readdirSync(runDir)).toEqual([dump.split('/').pop() as string]);
		// negative controls: the name holds another file — a different mtime, a different size
		utimesSync(owned, new Date('2025-01-01T00:00:00Z'), new Date('2025-01-01T00:00:00Z'));
		await expect(ownRunBackup(dump, 'R1b', resumed)).rejects.toMatchObject({ code: 'EEXIST' });
		writeFileSync(owned, 'short');
		utimesSync(owned, statSync(dump).atime, statSync(dump).mtime);
		await expect(ownRunBackup(dump, 'R1b', resumed)).rejects.toMatchObject({ code: 'EEXIST' });
	});

	test('EPERM and ENOTSUP copy too (never a failed step where a link is refused)', async () => {
		for (const code of ['EPERM', 'ENOTSUP']) {
			const { dump } = plantDump();
			const owned = await ownRunBackup(dump, `R_${code}`, doors({ link: refused(code) }).fs);
			expect(statSync(owned).size).toBe(statSync(dump).size);
		}
	});

	test('a link: the run directory is fsynced after it (the journal names the entry next)', async () => {
		const { dir, dump } = plantDump();
		const { fs, synced } = doors();
		const owned = await ownRunBackup(dump, 'R2', fs);
		expect(statSync(owned).ino).toBe(statSync(dump).ino);
		expect(synced.at(-1)).toEqual([join(dir, RUN_BACKUP_DIR, 'R2'), true]);
		expect(synced.map(([p]) => p)).toContain(resolve(dir));
	});

	test('a short copy (ENOSPC mid-write) is refused: internal.invariant, no name, no temp', async () => {
		const { dir, dump } = plantDump();
		const short: RunBackupFs['copyFile'] = async (_source, target) => {
			writeFileSync(target, 'PGDMP');
		};
		await expect(
			ownRunBackup(dump, 'R3', doors({ link: refused('EXDEV'), copyFile: short }).fs),
		).rejects.toMatchObject({ code: 'internal.invariant' });
		expect(readdirSync(join(dir, RUN_BACKUP_DIR, 'R3'))).toEqual([]);
	});

	test('a run id is never a path', async () => {
		const { dir, dump } = plantDump();
		for (const id of ['../x', 'a/b', '', '.']) {
			await expect(ownRunBackup(dump, id, doors().fs)).rejects.toMatchObject({
				code: 'internal.invariant',
			});
		}
		expect(existsSync(join(dir, RUN_BACKUP_DIR))).toBe(false);
	});

	test('reclaim: a symlink and a file under update_runs/ are left, their targets intact; a run directory goes', async () => {
		const { dir } = plantDump();
		const root = join(dir, RUN_BACKUP_DIR);
		mkdirSync(join(root, 'OLD'), { recursive: true });
		writeFileSync(join(root, 'OLD', 'x.backup'), 'old');
		const outside = join(dir, 'precious');
		mkdirSync(outside);
		writeFileSync(join(outside, 'keep.me'), 'keep');
		symlinkSync(outside, join(root, 'LINKED'));
		writeFileSync(join(root, 'FILE'), 'stray');
		const warn = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			expect(await reclaimRunBackups(dir, new Set())).toEqual(['OLD']);
		} finally {
			warn.mockRestore();
		}
		expect(readdirSync(root).sort()).toEqual(['FILE', 'LINKED']);
		expect(readFileSync(join(outside, 'keep.me'), 'utf8')).toBe('keep');
	});
});

/**
 * C8 review (round 3 F1): the RUN JOURNAL's root is recovery state too — a half-run update's
 * journal is the boot's fence. A first run creates `<private>/update` AND `update/runs`; the
 * old ensureRunsRoot fsynced only `update`, so `update`'s own entry in `<private>` was volatile
 * and a power cut lost the journal. Both now go through mkdirDurablyAsync (one level walk,
 * durable.ts createdLevelParents) — measured on the fsync seam, plus a census of the class:
 * no raw `mkdir(` from node:fs/promises in src/core/update/run/ (the recovery-state writers).
 */
describe('the run-journal root is durable at every level it creates (C8 review F1)', () => {
	test('a first run: every parent of a created level is fsynced, deepest first; an existing root syncs nothing', async () => {
		const priv = mkdtempSync(join(ROOT, 'private-'));
		const root = join(priv, 'update', 'runs');
		const synced: string[] = [];
		await ensureRunsRoot(root, async (path) => {
			synced.push(path);
		});
		expect(synced).toEqual([resolve(priv, 'update'), resolve(priv)]);
		expect(statSync(root).mode & 0o777).toBe(0o700);
		synced.length = 0;
		await ensureRunsRoot(root, async (path) => {
			synced.push(path);
		});
		expect(synced).toEqual([]);
	});

	test('no raw mkdir(…) from node:fs/promises in update/run/: every created level goes through the durable door', () => {
		const dir = resolve(import.meta.dir, '../../src/core/update/run');
		const files = readdirSync(dir).filter((name) => name.endsWith('.ts'));
		expect(files.length).toBeGreaterThan(5);
		const raw = files.filter((name) => {
			const code = readFileSync(join(dir, name), 'utf8');
			const promises = /import\s*\{([^}]*)\}\s*from\s*'node:fs\/promises'/.exec(code)?.[1] ?? '';
			return /\bmkdir\b/.test(promises) || /\bfs\.mkdir\(|\bpromises\.mkdir\(/.test(code);
		});
		expect(raw).toEqual([]);
	});
});
