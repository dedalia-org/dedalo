/**
 * W8 review3 #5/#6/#8 — THE TREE BACKUP'S NO-FLOCK LOCK EXCLUDES, FOR REAL.
 *
 * deploy/dedalo-tree-backup.sh holds one lock per --dest. Where flock(1) exists
 * the kernel does it; elsewhere a lock DIRECTORY (`.tree-backup.lock.d/pid`).
 * The fallback once read the pid, then `rm -f`'d the lock — a live holder could
 * be robbed between the two, two takers of one stale lock could both win, and an
 * EPERM from `kill -0` (another user's live run) read as "dead". Only one branch
 * ran per host, so the fallback had no gate.
 *
 * Every leg here FORCES the fallback with the script's documented `--pid-lock`
 * seam, so it runs on a Linux CI image that has flock as on a macOS desk that
 * does not. Driven for real (sh + the real rsync), outcomes only: refused or
 * not, what was copied, whether the lock remains.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, '..', '..', 'deploy', 'dedalo-tree-backup.sh');
const scratch = mkdtempSync(join(tmpdir(), 'dedalo_treelock_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const source = join(scratch, 'source');
mkdirSync(source);
writeFileSync(join(source, 'a.txt'), 'a');

// A host that HAS flock(1): a shim that always grants. With it first on PATH, a
// run that ignored --pid-lock would take the flock branch and walk past every
// planted lock directory — so each leg also proves the seam forces the fallback.
const flockShim = join(scratch, 'flock_shim');
mkdirSync(flockShim);
writeFileSync(join(flockShim, 'flock'), '#!/bin/sh\nexit 0\n');
chmodSync(join(flockShim, 'flock'), 0o755);
const WITH_FLOCK = `${flockShim}:${process.env.PATH ?? ''}`;

const GENERATION = /^\d{4}-\d{2}-\d{2}_\d{6}$/;
const generations = (dest: string) => readdirSync(dest).filter((name) => GENERATION.test(name));
const lockDir = (dest: string) => join(dest, '.tree-backup.lock.d');

let destCount = 0;
function freshDest(): string {
	destCount += 1;
	const dest = join(scratch, `dest_${destCount}`);
	mkdirSync(dest);
	return dest;
}

function plantLock(dest: string, pid: string): void {
	mkdirSync(lockDir(dest));
	writeFileSync(join(lockDir(dest), 'pid'), `${pid}\n`);
}

function runForced(dest: string, path = WITH_FLOCK) {
	return spawnSync('sh', [SCRIPT, '--pid-lock', '--source', source, '--dest', dest], {
		encoding: 'utf8',
		env: { ...process.env, PATH: path },
	});
}

/** A pid that existed and is gone: a child that has already exited and been reaped. */
function deadPid(): number {
	const child = spawnSync('sh', ['-c', 'echo $$'], { encoding: 'utf8' });
	const pid = Number(child.stdout.trim());
	expect(pid).toBeGreaterThan(1);
	// prove it is dead as the script will ask it: kill -0 says "No such process"
	const probe = spawnSync('sh', ['-c', `LC_ALL=C kill -0 ${pid}`], { encoding: 'utf8' });
	expect(probe.status).not.toBe(0);
	return pid;
}

describe('the tree backup fallback lock (forced with --pid-lock)', () => {
	test('a free destination: the run copies one generation and leaves no lock behind', () => {
		const dest = freshDest();
		const result = runForced(dest);
		expect(result.status, result.stderr).toBe(0);
		expect(generations(dest)).toHaveLength(1);
		expect(existsSync(lockDir(dest))).toBe(false);
	}, 30_000);

	test('a LIVE holder (this test process) is never robbed: refused, nothing copied, its lock intact', () => {
		const dest = freshDest();
		plantLock(dest, String(process.pid));
		const result = runForced(dest);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain('NOTHING was copied');
		expect(generations(dest)).toEqual([]);
		expect(readFileSync(join(lockDir(dest), 'pid'), 'utf8').trim()).toBe(String(process.pid));
	}, 30_000);

	// pid 1 (launchd / init) exists and belongs to root: `kill -0 1` fails with
	// EPERM for any other user. Under uid 0 kill -0 1 SUCCEEDS and there is no
	// EPERM to exercise, so the leg SKIPS there rather than pass on the
	// plain-alive path (the live-holder leg above owns that one). CI runs as uid
	// 1001, a desk as its user.
	test.skipIf(process.getuid?.() === 0)(
		'an EPERM holder (pid 1, another user) counts as ALIVE: refused, nothing copied — SKIPPED under uid 0: kill -0 1 cannot EPERM',
		() => {
			// the precondition is real: kill -0 1 fails, and with EPERM
			const probe = spawnSync('sh', ['-c', 'LC_ALL=C kill -0 1'], { encoding: 'utf8' });
			expect(probe.status).not.toBe(0);
			expect(probe.stderr).toContain('ot permitted');
			const dest = freshDest();
			plantLock(dest, '1');
			const result = runForced(dest);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain('NOTHING was copied');
			expect(generations(dest)).toEqual([]);
			expect(readFileSync(join(lockDir(dest), 'pid'), 'utf8').trim()).toBe('1');
		},
		30_000,
	);

	test('an empty pid (a taker between mkdir and write) counts as ALIVE: refused', () => {
		const dest = freshDest();
		mkdirSync(lockDir(dest));
		const result = runForced(dest);
		expect(result.status).not.toBe(0);
		expect(generations(dest)).toEqual([]);
		expect(existsSync(lockDir(dest))).toBe(true);
	}, 30_000);

	test('a DEAD holder is taken over: the run copies and leaves no lock (nothing stale left aside)', () => {
		const dest = freshDest();
		plantLock(dest, String(deadPid()));
		const result = runForced(dest);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain('took over the lock of dead pid');
		expect(generations(dest)).toHaveLength(1);
		expect(readdirSync(dest).filter((name) => name.startsWith('.tree-backup.lock'))).toEqual([]);
	}, 30_000);

	// The interleave is FORCED, not hoped for: a `cat` shim reads the pid for
	// each taker, then holds both until both have read it (a barrier), then hands
	// the first its read at once and the second its (now stale) read 0.5 s later. That is the exact window the old
	// read-then-`rm -f` lost: the late taker removed the early one's fresh lock
	// and took it too. The `rsync` shim keeps the winner holding the lock until
	// released, so a late loser cannot meet a finished, free destination.
	test('two concurrent takers of one stale lock: exactly one wins', async () => {
		const realRsync = spawnSync('sh', ['-c', 'command -v rsync'], {
			encoding: 'utf8',
		}).stdout.trim();
		const realCat = spawnSync('sh', ['-c', 'command -v cat'], { encoding: 'utf8' }).stdout.trim();
		expect(realRsync).not.toBe('');
		expect(realCat).not.toBe('');
		const shimDir = join(scratch, 'race_shim');
		const release = join(scratch, 'release_concurrent');
		mkdirSync(shimDir);
		writeFileSync(
			join(shimDir, 'rsync'),
			`#!/bin/sh\nn=0\nwhile [ ! -e '${release}' ]; do n=$((n+1)); [ "$n" -gt 200 ] && exit 1; sleep 0.1; done\n` +
				`exec '${realRsync}' "$@"\n`,
		);
		writeFileSync(
			join(shimDir, 'cat'),
			[
				'#!/bin/sh',
				'bar=$TREELOCK_BARRIER',
				'case "$1" in',
				'*/.tree-backup.lock.d/pid)',
				'  if [ -n "$bar" ] && [ ! -e "$bar/done" ]; then',
				`    held=$('${realCat}' "$@") || exit 1`,
				'    late=1',
				'    mkdir "$bar/first" 2>/dev/null && late=0',
				'    mktemp "$bar/arr.XXXXXX" >/dev/null',
				'    n=0',
				'    while [ "$(ls "$bar" | grep -c "^arr")" -lt 2 ] && [ "$n" -lt 100 ]; do n=$((n+1)); sleep 0.05; done',
				'    touch "$bar/done"',
				'    [ "$late" = 1 ] && sleep 0.5',
				'    printf \'%s\\n\' "$held"',
				'    exit 0',
				'  fi ;;',
				'esac',
				`exec '${realCat}' "$@"`,
				'',
			].join('\n'),
		);
		chmodSync(join(shimDir, 'rsync'), 0o755);
		chmodSync(join(shimDir, 'cat'), 0o755);
		const path = `${shimDir}:${WITH_FLOCK}`;
		for (let round = 0; round < 2; round++) {
			rmSync(release, { force: true });
			const dest = freshDest();
			const barrier = join(scratch, `barrier_${round}`);
			mkdirSync(barrier);
			plantLock(dest, String(deadPid()));
			const codes: (number | null)[] = [null, null];
			const takers = [0, 1].map(() =>
				spawn('sh', [SCRIPT, '--pid-lock', '--source', source, '--dest', dest], {
					env: { ...process.env, PATH: path, TREELOCK_BARRIER: barrier },
					stdio: 'ignore',
					detached: true,
				}),
			);
			const exits = takers.map(
				(child, index) =>
					new Promise<number>((resolve) =>
						child.on('exit', (code) => {
							codes[index] = code ?? -1;
							resolve(code ?? -1);
						}),
					),
			);
			try {
				// the loser refuses on its own; the winner waits in the rsync shim
				const deadline = Date.now() + 8_000;
				while (codes.every((code) => code === null) && Date.now() < deadline) await Bun.sleep(50);
				await Bun.sleep(300);
				const finished = codes.filter((code) => code !== null);
				expect(finished, 'exactly one taker must have refused while the other holds').toEqual([1]);
				writeFileSync(release, '');
				expect((await Promise.all(exits)).sort()).toEqual([0, 1]);
				expect(generations(dest)).toHaveLength(1);
				expect(existsSync(lockDir(dest))).toBe(false);
			} finally {
				writeFileSync(release, '');
				for (const child of takers) {
					if (child.exitCode === null && child.signalCode === null) {
						try {
							process.kill(-(child.pid as number), 'SIGKILL');
						} catch {
							child.kill('SIGKILL');
						}
					}
				}
				await Promise.all(exits);
			}
		}
	}, 60_000);
});
