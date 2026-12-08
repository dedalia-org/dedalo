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
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stampOf } from '../../src/core/install/host/production/common.ts';
import {
	instanceDropins,
	renderTemplate,
	UNIT_TEMPLATES,
} from '../../src/core/install/host/systemd/render.ts';
import { DEFAULT_BODY_CAPS } from '../../src/core/install/host/web/body_limits.ts';
import {
	HOST_VARIANTS,
	productionPlanCtx,
	REPO_ROOT,
	systemdWords,
} from '../helpers/install_host_scratch.ts';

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

// Does pid 1 answer `kill -0` with EPERM here (another user's process)? Probed
// once: the EPERM-holder leg below runs only where it can.
const PID1_PROBE = spawnSync('sh', ['-c', 'LC_ALL=C kill -0 1'], { encoding: 'utf8' });
const PID1_ANSWERS_EPERM = PID1_PROBE.status !== 0 && PID1_PROBE.stderr.includes('ot permitted');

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
	// EPERM for any other user. Whether it does is PROBED, not inferred from our
	// uid: under uid 0 kill -0 1 succeeds, and so it does in a container whose
	// PID 1 is our own uid (GitHub's job container before --pid=host, owner ruling
	// 2026-12-08). There is no EPERM to exercise there, so the leg SKIPS rather
	// than pass on the plain-alive path (the live-holder leg above owns that one).
	// Every CI host has a root PID 1 — ci:local --docker its perl wrapper, GitHub's
	// db job the runner VM's init (--pid=host, pinned by ci_workflow_tripwire) —
	// so the per-file floor counts this leg as RUN; a skip there is a floor red.
	test.skipIf(!PID1_ANSWERS_EPERM)(
		'an EPERM holder (pid 1, another user) counts as ALIVE: refused, nothing copied — SKIPPED where kill -0 1 cannot EPERM',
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
		// the work tree exists while the holder copies (as with the real rsync), so a
		// taker that walked past the lock would sweep it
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

/**
 * W8b review3 #5/#12 — ONE EXCLUSION FOR EVERY MODE. The flock branch used to
 * lock `.tree-backup.lock` and --pid-lock `.tree-backup.lock.d`: two disjoint
 * locks on one --dest, so a by-hand --pid-lock run walked past a nightly unit
 * holding the flock, and its stale-tree sweep deleted the unit's live work tree.
 * Every mode now takes the lock DIRECTORY; flock is an extra in front of it.
 *
 * The flock-mode run here takes the flock branch through an always-granting
 * shim (macOS has no flock(1); what is under test is flock-mode vs pid-mode,
 * not the kernel's flock-vs-flock). A holder is held mid-copy by an `rsync`
 * shim that announces itself and waits for a release file.
 */
describe('a flock-mode run and a --pid-lock run on one --dest exclude each other', () => {
	const realRsync = spawnSync('sh', ['-c', 'command -v rsync'], { encoding: 'utf8' }).stdout.trim();
	let holdCount = 0;

	/** Start a run that holds its lock inside rsync until released; resolves once it is copying. */
	async function startHolder(dest: string, pidLock: boolean) {
		holdCount += 1;
		const shimDir = join(scratch, `hold_shim_${holdCount}`);
		const started = join(scratch, `hold_started_${holdCount}`);
		const release = join(scratch, `hold_release_${holdCount}`);
		mkdirSync(shimDir);
		// the work tree exists while the holder copies (as with the real rsync), so a
		// taker that walked past the lock would sweep it
		writeFileSync(
			join(shimDir, 'rsync'),
			`#!/bin/sh\nfor last; do :; done\nmkdir -p "$last"\n: > '${started}'\nn=0\nwhile [ ! -e '${release}' ]; do n=$((n+1)); [ "$n" -gt 300 ] && exit 1; sleep 0.1; done\nexec '${realRsync}' "$@"\n`,
		);
		chmodSync(join(shimDir, 'rsync'), 0o755);
		const child = spawn(
			'sh',
			[SCRIPT, ...(pidLock ? ['--pid-lock'] : []), '--source', source, '--dest', dest],
			{
				env: { ...process.env, PATH: `${shimDir}:${WITH_FLOCK}` },
				stdio: 'ignore',
				detached: true,
			},
		);
		const exited = new Promise<number>((resolve) =>
			child.on('exit', (code) => resolve(code ?? -1)),
		);
		/** SIGKILL the holder's whole process group (sh + the rsync shim): no trap runs. */
		const killGroup = () => {
			if (child.exitCode === null && child.signalCode === null) {
				try {
					process.kill(-(child.pid as number), 'SIGKILL');
				} catch {
					child.kill('SIGKILL');
				}
			}
		};
		const kill = () => {
			writeFileSync(release, '');
			killGroup();
		};
		// W8b review4 #4: a failed precondition still tears down what was started —
		// the detached holder (own process group) would otherwise outlive the test,
		// holding a lock under a scratch dir afterAll removes beneath it.
		try {
			const deadline = Date.now() + 10_000;
			while (!existsSync(started) && child.exitCode === null && Date.now() < deadline) {
				await Bun.sleep(50);
			}
			expect(existsSync(started), 'the holder must be copying (it holds the lock)').toBe(true);
		} catch (error) {
			kill();
			await exited;
			throw error;
		}
		const finish = async () => {
			writeFileSync(release, '');
			return exited;
		};
		/** Die mid-copy as an OOM kill would: no release, no EXIT trap, the lock dir stays. */
		const crash = async () => {
			killGroup();
			return exited;
		};
		return { pid: child.pid as number, finish, kill, crash };
	}

	function runAuto(dest: string) {
		return spawnSync('sh', [SCRIPT, '--source', source, '--dest', dest], {
			encoding: 'utf8',
			env: { ...process.env, PATH: WITH_FLOCK },
		});
	}

	for (const order of [
		'flock holder, --pid-lock taker',
		'--pid-lock holder, flock taker',
	] as const) {
		test(`${order}: the taker is refused, copies nothing; the holder completes`, async () => {
			expect(realRsync).not.toBe('');
			const dest = freshDest();
			const holderIsPid = order.startsWith('--pid-lock');
			const holder = await startHolder(dest, holderIsPid);
			try {
				// W8b review4 #1: the SCRIPT marks its own lock (never the test): a
				// flock-mode holder writes mode=flock, a --pid-lock holder no mode
				const held = lockDir(dest);
				expect(readFileSync(join(held, 'pid'), 'utf8').trim()).toBe(String(holder.pid));
				if (holderIsPid) expect(existsSync(join(held, 'mode'))).toBe(false);
				else expect(readFileSync(join(held, 'mode'), 'utf8').trim()).toBe('flock');
				const taker = holderIsPid ? runAuto(dest) : runForced(dest);
				expect(taker.status).not.toBe(0);
				expect(taker.stderr).toContain('NOTHING was copied');
				expect(generations(dest)).toEqual([]);
				// the holder's live work tree survived the taker (no sweep ran)
				expect(readdirSync(dest).filter((name) => name.startsWith('.incomplete_'))).toHaveLength(1);
				expect(await holder.finish()).toBe(0);
				expect(generations(dest)).toHaveLength(1);
				expect(existsSync(lockDir(dest))).toBe(false);
			} finally {
				holder.kill();
			}
		}, 40_000);
	}

	// Under the flock a lock directory LEFT BY A FLOCK-MODE RUN is stale by
	// construction (a live flock-mode run would still hold the flock), whatever
	// its pid now names — so the kernel's auto-release still holds for flock
	// hosts, pid reuse included. The same directory blocks a --pid-lock run,
	// which cannot know the flock is free.
	test('a lock directory left by a flock-mode run (pid since reused) is taken over under the flock, refused by --pid-lock', () => {
		const dest = freshDest();
		plantLock(dest, String(process.pid));
		writeFileSync(join(lockDir(dest), 'mode'), 'flock\n');
		const forced = runForced(dest);
		expect(forced.status).not.toBe(0);
		expect(generations(dest)).toEqual([]);
		const auto = runAuto(dest);
		expect(auto.status, auto.stderr).toBe(0);
		expect(generations(dest)).toHaveLength(1);
		expect(readdirSync(dest).filter((name) => name.startsWith('.tree-backup.lock.'))).toEqual([]);
	}, 30_000);
	// W8b review4 #1 — the same, END TO END: nothing planted. A REAL flock-mode run
	// is SIGKILLed mid-copy (no trap: its lock dir stays), its pid is then reused
	// by a live process, and the next nightly run must take over — which holds
	// only if the script itself marked its lock mode=flock.
	test('a SIGKILLed flock-mode run whose pid is since reused: the next flock run takes over and copies', async () => {
		expect(realRsync).not.toBe('');
		const dest = freshDest();
		const holder = await startHolder(dest, false);
		try {
			expect(await holder.crash()).toBe(-1);
			expect(existsSync(lockDir(dest)), 'SIGKILL ran no trap: the lock dir is left').toBe(true);
			writeFileSync(join(lockDir(dest), 'pid'), `${process.pid}\n`);
			const next = runAuto(dest);
			expect(next.status, next.stderr).toBe(0);
			expect(next.stdout).toContain('took over the lock');
			expect(generations(dest)).toHaveLength(1);
			// the crashed run's .incomplete_ tree was swept, the lock released
			expect(readdirSync(dest).filter((name) => name.startsWith('.incomplete_'))).toEqual([]);
			expect(readdirSync(dest).filter((name) => name.startsWith('.tree-backup.lock.'))).toEqual([]);
		} finally {
			holder.kill();
		}
	}, 40_000);

	// W8b review4 #3 — a run killed between its mkdir and its first write leaves
	// an EMPTY lock dir (no pid, no mode). DECIDED: under the flock it is stale
	// once more than a minute old — no live taker sits between mkdir and write
	// that long, and a live flock-mode run would still hold the flock — so the
	// kernel's auto-release holds for this window too. A FRESH empty dir may be
	// a --pid-lock taker mid-write: refused. --pid-lock keeps its law unchanged:
	// an empty pid counts as ALIVE, whatever its age (it cannot know that no
	// flock-mode run is alive).
	test('an empty lock dir (killed between mkdir and write): taken over under the flock once a minute old; fresh, or under --pid-lock, refused', () => {
		const dest = freshDest();
		mkdirSync(lockDir(dest));
		const fresh = runAuto(dest);
		expect(fresh.status).not.toBe(0);
		expect(fresh.stderr).toContain('NOTHING was copied');
		expect(generations(dest)).toEqual([]);
		const old = new Date(Date.now() - 10 * 60_000);
		utimesSync(lockDir(dest), old, old);
		const forced = runForced(dest);
		expect(forced.status).not.toBe(0);
		expect(forced.stderr).toContain('NOTHING was copied');
		expect(generations(dest)).toEqual([]);
		expect(existsSync(lockDir(dest))).toBe(true);
		const auto = runAuto(dest);
		expect(auto.status, auto.stderr).toBe(0);
		expect(auto.stdout).toContain('took over the lock');
		expect(generations(dest)).toHaveLength(1);
		expect(readdirSync(dest).filter((name) => name.startsWith('.tree-backup.lock.'))).toEqual([]);
	}, 30_000);

	// W8b review5 S2 — the minute rule is for an EMPTY dir only. A REAL, LIVE
	// --pid-lock holder whose lock dir is old (a long copy) names its pid: the
	// nightly flock run must refuse, never take over and sweep its work tree.
	test('a LIVE --pid-lock holder whose lock dir is ten minutes old: the flock run is refused, the holder keeps lock and work tree', async () => {
		expect(realRsync).not.toBe('');
		const dest = freshDest();
		const holder = await startHolder(dest, true);
		try {
			const pidFile = join(lockDir(dest), 'pid');
			const before = readFileSync(pidFile, 'utf8');
			expect(before.trim()).toBe(String(holder.pid));
			const old = new Date(Date.now() - 10 * 60_000);
			utimesSync(lockDir(dest), old, old);
			const taker = runAuto(dest);
			expect(taker.status).not.toBe(0);
			expect(taker.stderr).toContain('NOTHING was copied');
			expect(taker.stderr).toContain(`pid ${holder.pid}`);
			expect(readFileSync(pidFile, 'utf8')).toBe(before);
			expect(generations(dest)).toEqual([]);
			expect(readdirSync(dest).filter((name) => name.startsWith('.incomplete_'))).toHaveLength(1);
			expect(await holder.finish()).toBe(0);
			expect(generations(dest)).toHaveLength(1);
		} finally {
			holder.kill();
		}
	}, 40_000);

	// W8b review5 #3 — "empty" is judged by size, not by what cat could read: a
	// pid file the run cannot read names a holder it cannot judge, so it counts as
	// ALIVE however old. Under uid 0 a mode-000 file is still readable: SKIPPED.
	test.skipIf(process.getuid?.() === 0)(
		'an old lock dir whose pid file is unreadable (mode 000) is refused, not taken as empty — SKIPPED under uid 0: root reads mode 000',
		() => {
			const dest = freshDest();
			plantLock(dest, String(process.pid));
			const pidFile = join(lockDir(dest), 'pid');
			chmodSync(pidFile, 0o000);
			try {
				const probe = spawnSync('cat', [pidFile], { encoding: 'utf8' });
				expect(probe.status, 'the precondition: cat cannot read it').not.toBe(0);
				const old = new Date(Date.now() - 10 * 60_000);
				utimesSync(lockDir(dest), old, old);
				const auto = runAuto(dest);
				expect(auto.status).not.toBe(0);
				expect(auto.stderr).toContain('NOTHING was copied');
				expect(auto.stderr).toContain('pid unknown');
				expect(generations(dest)).toEqual([]);
				expect(existsSync(pidFile)).toBe(true);
			} finally {
				chmodSync(pidFile, 0o644);
			}
		},
		30_000,
	);

	// W8b review5 #4 — a takeover already in progress on an EMPTY stale lock: the
	// refusal names no blank pid ('pid  is dead'), it says unknown.
	test('an old empty lock dir already being taken over: refused, the message says pid unknown', () => {
		const dest = freshDest();
		mkdirSync(join(lockDir(dest), 'takeover'), { recursive: true });
		const old = new Date(Date.now() - 10 * 60_000);
		utimesSync(lockDir(dest), old, old);
		const auto = runAuto(dest);
		expect(auto.status).not.toBe(0);
		expect(auto.stderr).toContain('(pid unknown is dead)');
		expect(auto.stderr).toContain('NOTHING was copied');
		expect(generations(dest)).toEqual([]);
	}, 30_000);
});

/**
 * W8b review3 #5 — "units never pass --pid-lock", gated. Every invocation of
 * the tree backup the installer RENDERS (each unit template plus the instance's
 * drop-ins, every supported host variant, site-builder store on) and every one
 * the compose stacks ship, word-split as the shell/systemd would: none carries
 * the seam. Floored, so an empty census cannot pass.
 */
describe('no shipped or installer-rendered unit passes --pid-lock', () => {
	const TREE = /\/dedalo-tree-backup\.sh$/;

	/** Logical code lines (continuations joined, comment lines dropped). */
	function codeLines(text: string): string[] {
		const out: string[] = [];
		let carry = '';
		for (const raw of text.split('\n')) {
			const line = raw.trim();
			if (carry === '' && line.startsWith('#')) continue;
			if (line.endsWith('\\')) {
				carry += `${line.slice(0, -1)} `;
				continue;
			}
			out.push(carry + line);
			carry = '';
		}
		return out;
	}

	/** The argv after the script of every tree-backup invocation in `text`. */
	function invocations(text: string): string[][] {
		const found: string[][] = [];
		for (const line of codeLines(text)) {
			const words = systemdWords(line.replace(/^ExecStart=[-+@!:]*/, ''));
			const at = words.findIndex((word) => TREE.test(word));
			if (at !== -1) found.push(words.slice(at + 1));
		}
		return found;
	}

	test('every rendered unit and every compose stack: no tree-backup argv carries --pid-lock', () => {
		const census: { where: string; argv: string[] }[] = [];
		for (const variant of HOST_VARIANTS) {
			const ctx = productionPlanCtx(variant, REPO_ROOT, { backup_site_builder: true });
			const texts = [
				...UNIT_TEMPLATES.map((name) => renderTemplate(name, ctx.row, ctx.source)),
				...instanceDropins(ctx.paths, ctx.row, ctx.answers, stampOf(ctx), DEFAULT_BODY_CAPS).map(
					(d) => d.content,
				),
			];
			for (const text of texts) {
				for (const argv of invocations(text)) {
					census.push({ where: `${variant.os}/${variant.web}/${variant.tls}`, argv });
				}
			}
		}
		const rendered = census.length;
		const composeFiles = readdirSync(REPO_ROOT).filter((name) =>
			/^docker-compose.*\.ya?ml$/.test(name),
		);
		expect(composeFiles.length).toBeGreaterThanOrEqual(2);
		for (const file of composeFiles) {
			for (const argv of invocations(readFileSync(join(REPO_ROOT, file), 'utf8'))) {
				census.push({ where: file, argv });
			}
		}
		// the media + private stores of every variant, and both of each compose stack
		expect(rendered).toBeGreaterThanOrEqual(HOST_VARIANTS.length * 2);
		expect(census.length - rendered).toBeGreaterThanOrEqual(4);
		expect(census.filter((entry) => entry.argv.includes('--pid-lock'))).toEqual([]);
	});
});
