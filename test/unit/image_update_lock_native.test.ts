/**
 * The image-update LOCK (deploy/dedalo-image-lib.sh dedalo_lock_acquire /
 * dedalo_lock_release), EXECUTED — RCY-196. Both Docker-host programs take it:
 * deploy/dedalo-image-update.sh (one update at a time) and
 * deploy/dedalo-image-updater.sh (one timer pass at a time). Its protocol is the
 * one deploy/dedalo-tree-backup.sh holds (W8b reviews): an atomic mkdir; flock
 * first where the host has it; a stale lock taken over through a `takeover/`
 * mutex, the pid re-read, the lock renamed aside; an EMPTY lock judged dead only
 * under the flock and only once it is a minute old.
 *
 * HOW. Each case stages a stack directory and runs TAKERS — bash processes that
 * source the real library and call dedalo_lock_acquire — with a PATH holding only
 * the tools the protocol uses, so "the host has flock" is a fact the case chooses:
 *  - no flock: macOS, or a host without util-linux;
 *  - flock: the real util-linux flock(1) where the machine has one (CI's Linux
 *    image), else a perl shim of its `flock -n FD` form (flock(2) LOCK_EX|LOCK_NB
 *    on the inherited descriptor, held by the taker's shell after the shim exits —
 *    exactly what flock(1) does). No flock and no perl: those legs are skipped,
 *    and say so.
 * CONCURRENCY IS FORCED, not hoped for: `cat` is a stub that makes the first two
 * reads of the lock's pid file RENDEZVOUS (both takers have judged the same dead
 * holder) and then releases the second 0.5 s after the first — so the unsafe
 * takeover (`rm -rf` the stale lock, mkdir, write) of the first taker has
 * finished before the second one acts on its own stale judgement.
 *
 * RED BEFORE THE FIX (the library's previous dedalo_lock_acquire, 2026-12-11): two
 * takers over a dead pid BOTH held the lock (the second `rm -rf` removed the
 * first's fresh lock); an empty pid file refused every taker forever, under flock
 * too.
 */

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const LIB = join(REPO_ROOT, 'deploy', 'dedalo-image-lib.sh');
const SCRATCH = realpathSync(mkdtempSync(join(tmpdir(), 'dedalo-image-lock-')));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));
// a rendezvous a flock-refused taker never joins waits out its bound (3 s)
setDefaultTimeout(30_000);

const NAME = 'dedalo-image-update';
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const BASH = Bun.which('bash', { PATH: SYSTEM_PATH }) ?? '/bin/bash';
const REAL_CAT = Bun.which('cat', { PATH: SYSTEM_PATH }) ?? '/bin/cat';
const REAL_SLEEP = Bun.which('sleep', { PATH: SYSTEM_PATH }) ?? '/bin/sleep';
const REAL_FLOCK = Bun.which('flock', { PATH: SYSTEM_PATH });
const PERL = Bun.which('perl', { PATH: SYSTEM_PATH });
const FLOCK_AVAILABLE = REAL_FLOCK !== null || PERL !== null;
/** The tools the protocol (and the taker) uses — and nothing else on PATH. */
const TOOLS = ['mkdir', 'rm', 'rmdir', 'mv', 'find', 'sleep', 'head', 'sed', 'tr', 'ps'];

/** flock(1)'s `flock -n FD`, for a machine without util-linux. */
const FLOCK_SHIM = `#!${BASH}
[ "$1" = -n ] || exit 64
exec ${PERL} -e 'use Fcntl qw(:flock); open(my $fh, "<&=", $ARGV[0]) or exit 1; flock($fh, LOCK_EX | LOCK_NB) or exit 1; exit 0' "$2"
`;

/**
 * cat: in a two-taker race ($RENDEZVOUS), the first two reads of the lock's pid
 * file READ IT AT ONCE (both judge the same holder), then rendezvous; the first
 * answers when both have read, the second 0.5 s later — a taker acting on a
 * judgement the other has already acted on (bounded: 3 s, then on regardless — a
 * taker the flock shut out never reads). Every other read is the real cat.
 */
const CAT_STUB = `#!${BASH}
case "$RENDEZVOUS:$1" in
	1:*/.${NAME}.lock/pid)
		said="$(${REAL_CAT} "$1" 2>/dev/null)"; read_ok=$?
		if mkdir "$BARRIER/slot1" 2>/dev/null; then
			i=0; while [ ! -d "$BARRIER/slot2" ] && [ $i -lt 60 ]; do ${REAL_SLEEP} 0.05; i=$((i + 1)); done
		elif mkdir "$BARRIER/slot2" 2>/dev/null; then
			${REAL_SLEEP} 0.5
		else
			exec ${REAL_CAT} "$@"
		fi
		printf '%s' "$said"
		exit "$read_ok"
		;;
esac
exec ${REAL_CAT} "$@"
`;

/**
 * One taker: acquire; a winner records itself, holds the lock until the case says
 * `release`, checks the lock still names it, releases. A loser records itself.
 */
const TAKER = `
set -euo pipefail
. "$LIB"
if dedalo_lock_acquire "$DIR" "$NAME"; then
	echo "$$" >>"$STATE/won"
	i=0; while [ ! -e "$STATE/release" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i + 1)); done
	if [ "$(cat "$DIR/.$NAME.lock/pid" 2>/dev/null || true)" = "$$" ]; then echo "$$" >>"$STATE/still_held"; fi
	dedalo_lock_release "$DIR" "$NAME"
	exit 0
fi
echo "$$" >>"$STATE/lost"
exit 1
`;

let caseCount = 0;

interface Site {
	dir: string;
	state: string;
	lock: string;
	env: Record<string, string>;
}

/** A stack directory, a state dir and a PATH with (or without) flock. */
function site(withFlock: boolean): Site {
	caseCount += 1;
	const root = join(SCRATCH, `case-${caseCount}`);
	const dir = join(root, 'stack');
	const state = join(root, 'state');
	const bin = join(root, 'bin');
	const barrier = join(root, 'barrier');
	for (const path of [dir, state, bin, barrier]) mkdirSync(path, { recursive: true });
	for (const tool of TOOLS) {
		const real = Bun.which(tool, { PATH: SYSTEM_PATH });
		if (real !== null) symlinkSync(real, join(bin, tool));
	}
	writeFileSync(join(bin, 'cat'), CAT_STUB);
	chmodSync(join(bin, 'cat'), 0o755);
	if (withFlock) {
		if (REAL_FLOCK !== null) symlinkSync(REAL_FLOCK, join(bin, 'flock'));
		else {
			writeFileSync(join(bin, 'flock'), FLOCK_SHIM);
			chmodSync(join(bin, 'flock'), 0o755);
		}
	}
	return {
		dir,
		state,
		lock: join(dir, `.${NAME}.lock`),
		env: { PATH: bin, LIB, DIR: dir, NAME, STATE: state, BARRIER: barrier },
	};
}

/** A pid that WAS a process and is no more. */
function deadPid(): number {
	const gone = Bun.spawnSync([REAL_SLEEP, '0']);
	return gone.pid;
}

/** A stale lock left by `holder` ('' = an empty pid file), optionally a minute+ old. */
function staleLock(
	at: Site,
	holder: string,
	options: { aged?: boolean; mode?: string } = {},
): void {
	mkdirSync(at.lock);
	writeFileSync(join(at.lock, 'pid'), holder);
	if (options.mode !== undefined) writeFileSync(join(at.lock, 'mode'), options.mode);
	if (options.aged === true) age(at.lock);
}

/** Two minutes in the past: what `find -mmin +1` reads as "over a minute old". */
function age(path: string): void {
	const past = new Date(Date.now() - 120_000);
	utimesSync(path, past, past);
}

function lines(path: string): string[] {
	return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
}

interface Race {
	won: string[];
	lost: string[];
	stillHeld: string[];
	stderr: string;
}

/** `count` takers at once; released once every one of them has decided. */
async function race(at: Site, count: number): Promise<Race> {
	const takers = Array.from({ length: count }, () =>
		Bun.spawn([BASH, '-c', TAKER], {
			cwd: at.dir,
			env: { ...at.env, RENDEZVOUS: count > 1 ? '1' : '' },
			stdout: 'pipe',
			stderr: 'pipe',
		}),
	);
	const deadline = Date.now() + 10_000;
	while (
		lines(join(at.state, 'won')).length + lines(join(at.state, 'lost')).length < count &&
		Date.now() < deadline
	) {
		await Bun.sleep(25);
	}
	writeFileSync(join(at.state, 'release'), '');
	const stderr: string[] = [];
	for (const taker of takers) {
		await taker.exited;
		stderr.push(await new Response(taker.stderr).text());
	}
	return {
		won: lines(join(at.state, 'won')),
		lost: lines(join(at.state, 'lost')),
		stillHeld: lines(join(at.state, 'still_held')),
		stderr: stderr.join(''),
	};
}

/** Exactly one of the takers held the lock, the whole time, and released it. */
function expectOneHolder(result: Race, takers: number): void {
	expect({ won: result.won.length, lost: result.lost.length }, result.stderr).toEqual({
		won: 1,
		lost: takers - 1,
	});
	expect(result.stillHeld).toEqual(result.won);
}

const MODES = [
	{ label: 'no flock (macOS, a host without util-linux)', flock: false, skip: false },
	{
		label: `flock (${REAL_FLOCK ?? (PERL === null ? 'unavailable' : 'perl shim of flock -n')})`,
		flock: true,
		skip: !FLOCK_AVAILABLE,
	},
] as const;

for (const mode of MODES) {
	describe(`the image-update lock — ${mode.label}`, () => {
		test.skipIf(mode.skip)('a free lock: one taker holds it, release removes it', async () => {
			const at = site(mode.flock);
			const result = await race(at, 1);
			expectOneHolder(result, 1);
			expect(existsSync(at.lock)).toBe(false);
		});

		test.skipIf(mode.skip)(
			'TWO CONCURRENT TAKERS over a DEAD pid: exactly one holds the lock',
			async () => {
				const at = site(mode.flock);
				const dead = deadPid();
				staleLock(at, String(dead));
				const result = await race(at, 2);
				expectOneHolder(result, 2);
				expect(result.stderr).toContain(`of dead pid ${dead}`);
				// both contenders decided (the census floor), and the stale lock was renamed
				// aside and removed, never left beside the new one
				expect([...result.won, ...result.lost].length).toBe(2);
				expect(readdirSync(at.dir).filter((name) => name.includes('.stale.'))).toHaveLength(0);
			},
		);

		test.skipIf(mode.skip)('a LIVE holder (this test process) is never taken over', async () => {
			const at = site(mode.flock);
			staleLock(at, String(process.pid), { aged: true });
			const result = await race(at, 2);
			expect({ won: result.won.length, lost: result.lost.length }).toEqual({ won: 0, lost: 2 });
			expect(readFileSync(join(at.lock, 'pid'), 'utf8')).toBe(String(process.pid));
		});

		test.skipIf(mode.skip || process.getuid?.() === 0)(
			"another account's live run (kill -0 answers EPERM: pid 1) is alive",
			async () => {
				const at = site(mode.flock);
				staleLock(at, '1', { aged: true });
				const result = await race(at, 1);
				expect(result.lost).toHaveLength(1);
				expect(result.won).toHaveLength(0);
				expect(readFileSync(join(at.lock, 'pid'), 'utf8')).toBe('1');
			},
		);

		test.skipIf(mode.skip)(
			'a FRESH empty lock (a taker between its mkdir and its write) is refused',
			async () => {
				const at = site(mode.flock);
				staleLock(at, '');
				const result = await race(at, 2);
				expect({ won: result.won.length, lost: result.lost.length }).toEqual({ won: 0, lost: 2 });
				expect(existsSync(at.lock)).toBe(true);
			},
		);

		test.skipIf(mode.skip)('release by a process that does not hold the lock leaves it', () => {
			const at = site(mode.flock);
			staleLock(at, String(process.pid));
			const run = Bun.spawnSync([BASH, '-c', '. "$LIB"; dedalo_lock_release "$DIR" "$NAME"'], {
				env: at.env,
			});
			expect(run.exitCode).toBe(0);
			expect(readFileSync(join(at.lock, 'pid'), 'utf8')).toBe(String(process.pid));
		});
	});
}

describe('the image-update lock — what only the flock proves', () => {
	test.skipIf(!FLOCK_AVAILABLE)(
		'an EMPTY pid file over a minute old (a power cut lost it) is taken over — by exactly one of two concurrent takers',
		async () => {
			const at = site(true);
			staleLock(at, '', { aged: true });
			const result = await race(at, 2);
			expectOneHolder(result, 2);
		},
	);

	test.skipIf(!FLOCK_AVAILABLE)(
		'a lock marked `mode` = flock is stale by construction, whatever its pid names',
		async () => {
			const at = site(true);
			staleLock(at, String(process.pid), { mode: 'flock' });
			const result = await race(at, 1);
			expectOneHolder(result, 1);
		},
	);

	test.skipIf(!FLOCK_AVAILABLE)(
		'a `takeover/` mutex left by a taker killed mid-takeover: taken over once it is a minute old, refused while fresh',
		async () => {
			const fresh = site(true);
			staleLock(fresh, String(deadPid()));
			mkdirSync(join(fresh.lock, 'takeover'));
			const refused = await race(fresh, 1);
			expect(refused.lost).toHaveLength(1);
			expect(refused.won).toHaveLength(0);
			const old = site(true);
			staleLock(old, String(deadPid()));
			mkdirSync(join(old.lock, 'takeover'));
			age(join(old.lock, 'takeover'));
			expectOneHolder(await race(old, 1), 1);
		},
	);

	/**
	 * Review C#18: bash has no close-on-exec, so every child of a lock holder
	 * inherits fd 9 — and a child that DETACHES and outlives the run (git's
	 * auto-maintenance after a fetch daemonizes, closing only fds 0-2) kept the
	 * flock after its run released and exited: the next run was refused `locked`
	 * with nobody behind it. Here `git` and `docker` are stubs that leave such a
	 * child (a sleeper with every inherited descriptor) and return at once.
	 */
	for (const tool of ['git', 'docker'] as const) {
		test.skipIf(!FLOCK_AVAILABLE)(
			`a detached child a holder's \`${tool}\` leaves behind does not keep the lock after the run`,
			async () => {
				const at = site(true);
				const bin = at.env.PATH as string;
				writeFileSync(
					join(bin, tool),
					`#!${BASH}\n${REAL_SLEEP} 30 </dev/null >/dev/null 2>&1 &\necho "$!" >>"$STATE/orphans"\nexit 0\n`,
				);
				chmodSync(join(bin, tool), 0o755);
				const holder = Bun.spawnSync(
					[
						BASH,
						'-c',
						`set -euo pipefail; . "$LIB"; dedalo_lock_acquire "$DIR" "$NAME"; ${tool} fetch; dedalo_lock_release "$DIR" "$NAME"`,
					],
					{ cwd: at.dir, env: at.env, stdout: 'pipe', stderr: 'pipe' },
				);
				const orphans = lines(join(at.state, 'orphans'));
				try {
					expect(holder.exitCode, holder.stderr.toString()).toBe(0);
					// the child really outlives the run (the census floor of this leg)
					expect(orphans).toHaveLength(1);
					expect(Bun.spawnSync(['kill', '-0', orphans[0] as string]).exitCode).toBe(0);
					expectOneHolder(await race(at, 1), 1);
				} finally {
					for (const pid of orphans) Bun.spawnSync(['kill', pid]);
				}
			},
		);
	}

	test.skipIf(!FLOCK_AVAILABLE || process.getuid?.() === 0)(
		'a flock file this account cannot read (an operator root run made it) falls back to the pid judgement, never a refusal',
		async () => {
			const at = site(true);
			writeFileSync(join(at.dir, `.${NAME}.flock`), '');
			chmodSync(join(at.dir, `.${NAME}.flock`), 0o000);
			const dead = deadPid();
			staleLock(at, String(dead));
			const result = await race(at, 1);
			expectOneHolder(result, 1);
			chmodSync(join(at.dir, `.${NAME}.flock`), 0o600);
		},
	);
});

describe('the image-update lock — without flock an empty lock is never guessed dead', () => {
	test('an EMPTY pid file over a minute old is refused (a live taker may be in that window): the operator removes it', async () => {
		const at = site(false);
		staleLock(at, '', { aged: true });
		const result = await race(at, 2);
		expect({ won: result.won.length, lost: result.lost.length }).toEqual({ won: 0, lost: 2 });
		expect(existsSync(at.lock)).toBe(true);
	});

	test('a `takeover/` mutex is refused, however old', async () => {
		const at = site(false);
		staleLock(at, String(deadPid()));
		mkdirSync(join(at.lock, 'takeover'));
		age(join(at.lock, 'takeover'));
		const refused = await race(at, 1);
		expect(refused.lost).toHaveLength(1);
		expect(refused.won).toHaveLength(0);
		expect(existsSync(join(at.lock, 'takeover'))).toBe(true);
	});
});
