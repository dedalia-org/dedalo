/**
 * RCX-088 — NO HOST-STEP CHILD HOLDS ROOT'S TERMINAL, AND NONE OUTLIVES ITS STEP.
 *
 * The installer runs as root on the operator's terminal and asks for secrets on
 * it. Its children include code the SERVICE USER can replace (`install.ts
 * --status`, boot_status, `bun install`). The one spawner (host/runner.ts
 * systemRunner) starts each in a new session, so neither it nor a grandchild can
 * open /dev/tty (read the prompts, paint past sanitizeLine, TIOCSTI), and kills
 * the child's process group when the command ends.
 *
 * (a) Under a REAL pseudo-terminal (python3 pty.fork — the operator's terminal),
 *     a runner child that opens /dev/tty fails; the CONTROL, a plain Bun.spawn in
 *     the same pty, opens it — so the refusal is the runner's, not a missing tty.
 * (b) A grandchild that closed its stdio and kept running is gone when run() returns.
 * (c) On timeout the whole group dies, not only the child.
 * (d) RCY-201 — the READS are bounded, not only the child: a grandchild that LEFT the
 *     group (setsid) and keeps stdout/stderr open does not hold run() past the child's
 *     end (or its timeout) plus PIPE_DRAIN_GRACE_MS; the closed pipe is said on stderr.
 * (e) RCY-204 — a listener's line is capped: a newline-free 200 MiB stream reaches the
 *     listener as ONE cut line (LINE_CAP_CHARS + the mark), linearly, and the lines after
 *     it arrive intact.
 * (f) RCY-186 — the synchronous door (the --refresh-units verb's runRootCommand) kills
 *     the child's whole group too, at its timeout and after a normal exit: no orphaned
 *     root grandchild (a script's `cat`) runs on; and it runs with FIXED_CHILD_ENV in
 *     cwd '/', never the operator's environment or directory.
 * (g) RCX-088 in the bootstrap (install.sh deps_as_owner): the tree owner's `bun install`
 *     runs in a new session and holds no descriptor of root's terminal — under a REAL
 *     pty it cannot open /dev/tty, none of its fds 0-2 is a terminal, and the escape
 *     sequences it prints never reach the operator's screen. The CONTROL (the same probe
 *     spawned plainly in the same pty) sees the terminal.
 *
 * python3 is REQUIRED on Linux (the CI image has it: ocrmypdf); elsewhere a skip.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { Subprocess } from 'bun';
import {
	ROOT_COMMAND_TIMED_OUT,
	runRootCommand,
} from '../../src/core/install/host/production/refresh_units_cli.ts';
import {
	FIXED_CHILD_ENV,
	LINE_CAP_CHARS,
	LINE_TRUNCATED_MARK,
	PIPE_DRAIN_GRACE_MS,
	STREAM_HELD_NOTE,
	systemRunner,
} from '../../src/core/install/host/runner.ts';

const LINUX = process.platform === 'linux';
const PYTHON = Bun.which('python3');

/**
 * Review C7a R3 #17: a skipped drill names why in its own title — the runner lists a
 * skipped block by name, and a bare name reads as coverage that did not run.
 */
const SKIP_REASON =
	PYTHON === null && !LINUX ? ' (SKIPPED here: python3 not on PATH, required on Linux only)' : '';
const DIR = mkdtempSync(join(tmpdir(), 'zz-runner-session-'));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const RUNNER = resolve(import.meta.dir, '../../src/core/install/host/runner.ts');
const TTY_PROBE = 'if (exec 3</dev/tty) 2>/dev/null; then echo TTY=OPEN; else echo TTY=NONE; fi';

function runner() {
	return systemRunner({ children: new Set<Subprocess>(), redactions: () => [] });
}

/**
 * Still RUNNING. kill(pid, 0) also succeeds on a zombie — a killed grandchild reparented to a PID 1
 * that has not reaped it yet (a container's init under a loaded tier) — so on Linux the process
 * state decides: 'Z' (zombie) and 'X' (dead) are gone.
 */
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	if (!LINUX) return true;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
		const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
		return state !== 'Z' && state !== 'X';
	} catch {
		return false; // reaped between the two reads
	}
}

/** Polls until `pid` is gone, up to 5 s (a loaded tier) — returns as soon as it is. */
async function gone(pid: number): Promise<boolean> {
	for (let i = 0; i < 250 && alive(pid); i++) await Bun.sleep(20);
	return !alive(pid);
}

/** Run `script` (a bun file) as the session leader of a fresh pty; its whole output. */
function underPty(script: string): string {
	return underPtyArgv([process.execPath, script]);
}

/** Run `argv` (absolute argv[0]) as the session leader of a fresh pty; its whole output. */
function underPtyArgv(argv: readonly string[]): string {
	const py = [
		'import os, pty, sys',
		'pid, fd = pty.fork()',
		'if pid == 0:',
		'    os.execv(sys.argv[1], sys.argv[1:])',
		'out = b""',
		'while True:',
		'    try:',
		'        d = os.read(fd, 4096)',
		'    except OSError:',
		'        break',
		'    if not d:',
		'        break',
		'    out += d',
		'os.waitpid(pid, 0)',
		'sys.stdout.write(out.decode())',
	].join('\n');
	const run = Bun.spawnSync([PYTHON as string, '-c', py, ...argv], {
		stdout: 'pipe',
		stderr: 'pipe',
	});
	return `${run.stdout.toString()}${run.stderr.toString()}`;
}

describe.skipIf(PYTHON === null && !LINUX)(
	`a runner child has no controlling terminal (RCX-088)${SKIP_REASON}`,
	() => {
		test('python3 is present (required on Linux)', () => {
			expect(PYTHON === null ? 'python3 missing' : 'present').toBe('present');
		});

		test('(a) under a real pty: the runner child cannot open /dev/tty; a plain spawn can', () => {
			const script = join(DIR, 'probe.ts');
			writeFileSync(
				script,
				[
					`import { systemRunner } from ${JSON.stringify(RUNNER)};`,
					`const probe = ${JSON.stringify(TTY_PROBE)};`,
					"const control = Bun.spawn(['/bin/sh', '-c', probe], { stdin: 'ignore', stdout: 'pipe' });",
					"console.log('CONTROL', (await new Response(control.stdout).text()).trim());",
					'const runner = systemRunner({ children: new Set(), redactions: () => [] });',
					"const result = await runner.run({ argv: ['/bin/sh', '-c', probe] });",
					"console.log('RUNNER', result.stdout.trim());",
				].join('\n'),
			);
			const out = underPty(script);
			expect(out).toContain('CONTROL TTY=OPEN');
			expect(out).toContain('RUNNER TTY=NONE');
		}, 30_000);
	},
);

/** RDA-079: the archive the service user reads, made by a real root child under a strict login umask. */
describe("a root installer's files do not take the login's umask (RDA-079)", () => {
	const archiveMode = async (uid: number): Promise<number> => {
		const archive = join(DIR, `release_${uid}.tar`);
		const previous = process.umask(0o077);
		try {
			const real = systemRunner({ children: new Set<Subprocess>(), redactions: () => [], uid });
			const argv = [
				Bun.which('tar') as string,
				'-C',
				import.meta.dir,
				'-cf',
				archive,
				basename(import.meta.path),
			];
			expect((await real.run({ argv })).exitCode).toBe(0);
		} finally {
			process.umask(previous);
		}
		return statSync(archive).mode & 0o777;
	};

	test('umask 077: root leaves the archive readable; another user keeps their umask', async () => {
		expect(await archiveMode(0)).toBe(0o644);
		expect(await archiveMode(501)).toBe(0o600);
	});
});

describe('a runner child takes its process group with it (RCX-088)', () => {
	test('(b) a grandchild that closed its stdio is gone when run() returns', async () => {
		const result = await runner().run({
			argv: ['/bin/sh', '-c', '(exec </dev/null >/dev/null 2>&1; sleep 30) & echo $!'],
		});
		const grandchild = Number(result.stdout.trim());
		expect(grandchild).toBeGreaterThan(1);
		// SIGKILL is asynchronous to the reaper: give the kernel a moment.
		expect(await gone(grandchild)).toBe(true);
	});

	test('(c) on timeout the whole group dies, not only the child', async () => {
		const marker = join(DIR, 'grandchild.pid');
		const result = await runner().run({
			argv: ['/bin/sh', '-c', `sleep 30 & echo $! > ${marker}; wait`],
			timeoutMs: 300,
		});
		expect(result.timedOut).toBe(true);
		const grandchild = Number((await Bun.file(marker).text()).trim());
		expect(await gone(grandchild)).toBe(true);
	});
});

// ── (d) RCY-201: the reads are bounded, not only the child ─────────────────────

/** How long the escaped grandchild lives: far past any bound below, so a held run is unmistakable. */
const ESCAPED_LIFETIME_S = 60;

/**
 * Bounded = well under the grandchild's lifetime (a run that waits for its pipe takes the
 * full 60 s), with room for a loaded tier's child start-up — a timing assertion with no
 * tight slack. The grace itself is held as a LOWER bound, which cannot flake.
 */
const HELD_BOUND_MS = 20_000;

/**
 * A Bun child that starts a grandchild in its OWN session (setsid: it leaves the
 * step's group, so no group kill reaches it) holding the inherited stdout/stderr,
 * records its pid, prints a status line, then exits — or, with `hang`, sleeps on
 * itself until the runner's timeout kills it.
 */
function escapingChild(pidFile: string, hang: boolean): string[] {
	const code = [
		`const g = Bun.spawn(['/bin/sleep', '${ESCAPED_LIFETIME_S}'], { detached: true, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' });`,
		'g.unref();',
		`require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
		"console.log('status line');",
		hang ? 'await Bun.sleep(90_000);' : 'process.exit(0);',
	].join('\n');
	return [process.execPath, '-e', code];
}

/** The escaped grandchild's pid (0 when the child never recorded one). */
function escapedPid(pidFile: string): number {
	try {
		return Number(readFileSync(pidFile, 'utf8').trim()) || 0;
	} catch {
		return 0;
	}
}

/** Kill the escaped grandchild (a finally: a failed leg leaves no sleeper behind). */
function reapEscaped(pidFile: string): void {
	const pid = escapedPid(pidFile);
	if (pid <= 1) return;
	try {
		process.kill(pid, 'SIGKILL');
	} catch {
		// already gone
	}
}

/** One run of an escaping child: its result, its duration, and whether the grandchild still held the pipe. */
async function runEscaping(
	pidFile: string,
	hang: boolean,
	timeoutMs: number,
): Promise<{
	result: Awaited<ReturnType<ReturnType<typeof runner>['run']>>;
	ms: number;
	held: boolean;
}> {
	const started = performance.now();
	const result = await runner().run({ argv: escapingChild(pidFile, hang), timeoutMs });
	const ms = performance.now() - started;
	const pid = escapedPid(pidFile);
	return { result, ms, held: pid > 1 && alive(pid) };
}

describe('a held pipe does not hold the step (RCY-201)', () => {
	test('(d1) the child exited; a setsid grandchild keeps stdout open → run() returns at the grace', async () => {
		const pidFile = join(DIR, 'escaped-exit.pid');
		try {
			const { result, ms, held } = await runEscaping(pidFile, false, 15_000);
			// anti-vacuity: the grandchild was alive, holding the pipe, when run() returned
			expect(held).toBe(true);
			expect(ms).toBeGreaterThanOrEqual(PIPE_DRAIN_GRACE_MS);
			expect(ms).toBeLessThan(HELD_BOUND_MS);
			expect(result).toMatchObject({ exitCode: 0, stdout: 'status line\n', timedOut: false });
			expect(result.stderr).toContain(STREAM_HELD_NOTE);
		} finally {
			reapEscaped(pidFile);
		}
	}, 90_000);

	test('(d2) the child hangs and the grandchild holds the pipe → a timedOut result at timeout + grace', async () => {
		const pidFile = join(DIR, 'escaped-hang.pid');
		const timeoutMs = 500;
		try {
			const { result, ms, held } = await runEscaping(pidFile, true, timeoutMs);
			expect(held).toBe(true);
			expect(ms).toBeGreaterThanOrEqual(timeoutMs + PIPE_DRAIN_GRACE_MS);
			expect(ms).toBeLessThan(HELD_BOUND_MS);
			expect(result.timedOut).toBe(true);
			expect(result.stdout).toBe('status line\n');
			expect(result.stderr).toContain(STREAM_HELD_NOTE);
		} finally {
			reapEscaped(pidFile);
		}
	}, 90_000);

	test('(d3) control: an ordinary command keeps its whole output and gets no note', async () => {
		const result = await runner().run({
			argv: ['/bin/sh', '-c', 'echo out; echo err >&2; exit 4'],
		});
		expect(result).toEqual({ exitCode: 4, stdout: 'out\n', stderr: 'err\n', timedOut: false });
	});
});

// ── (e) RCY-204: a listener's line is capped ────────────────────────────────────

/** 'first\n', then 200 MiB of 'x' with no newline (3200 × 64 KiB, flushed), then '\nafter\nlast'. */
const NEWLINE_FREE_200_MIB = [
	'const w = Bun.stdout.writer();',
	"w.write('first\\n');",
	'const chunk = Buffer.alloc(65536, 120);',
	'for (let i = 0; i < 3200; i++) { w.write(chunk); await w.flush(); }',
	"w.write('\\nafter\\nlast');",
	'await w.end();',
].join('\n');

describe("a listener's line never grows without bound (RCY-204)", () => {
	test('(e) a newline-free 200 MiB stream: one cut line, linear time, the next lines intact', async () => {
		const lines: string[] = [];
		const started = performance.now();
		const result = await runner().run({
			argv: [process.execPath, '-e', NEWLINE_FREE_200_MIB],
			onStdoutLine: (line) => lines.push(line),
			timeoutMs: 120_000,
		});
		const ms = performance.now() - started;
		expect(result.exitCode).toBe(0);
		expect(lines.length).toBe(4);
		expect(lines[0]).toBe('first');
		expect(lines[1]).toBe(`${'x'.repeat(LINE_CAP_CHARS)}${LINE_TRUNCATED_MARK}`);
		expect(lines.slice(2)).toEqual(['after', 'last']);
		// Linear: the unbounded splitter re-scanned the whole open line per chunk (quadratic);
		// the capped one only splits what arrives (measured ~0.6 s here).
		expect(ms).toBeLessThan(20_000);
	}, 120_000);

	test('(e2) control: lines at the cap pass whole; short lines and an unterminated tail as before', async () => {
		const lines: string[] = [];
		await runner().run({
			argv: [
				'/bin/sh',
				'-c',
				`head -c ${LINE_CAP_CHARS} /dev/zero | tr '\\000' y; printf '\\n\\nb\\nc'`,
			],
			onStdoutLine: (line) => lines.push(line),
		});
		expect(lines).toEqual(['y'.repeat(LINE_CAP_CHARS), '', 'b', 'c']);
	});
});

// ── (f) RCY-186: the synchronous door kills the group ───────────────────────────

describe("the --refresh-units verb's root commands take their group with them (RCY-186)", () => {
	test('(f1) at the timeout: 124, and the forked grandchild is gone', async () => {
		const marker = join(DIR, 'sync-timeout.pid');
		const run = runRootCommand(['/bin/sh', '-c', `sleep 30 & echo $! > ${marker}; wait`], 300);
		expect(run.exitCode).toBe(ROOT_COMMAND_TIMED_OUT);
		const grandchild = Number(readFileSync(marker, 'utf8').trim());
		expect(grandchild).toBeGreaterThan(1);
		expect(await gone(grandchild)).toBe(true);
	});

	test("(f3) the fixed environment and cwd '/', never the operator's", () => {
		/** The variable NAMES of an `env` listing (never their values: the operator's may be secret). */
		const keysOf = (listing: string) =>
			listing
				.trim()
				.split('\n')
				.map((line) => line.slice(0, line.indexOf('=')))
				.sort();
		// anti-vacuity: a plain spawn from this process carries this process's own environ
		const inherited = keysOf(Bun.spawnSync(['/usr/bin/env']).stdout.toString());
		expect(inherited.filter((key) => !(key in FIXED_CHILD_ENV)).length).toBeGreaterThan(0);
		const env = runRootCommand(['/usr/bin/env']);
		expect(env.exitCode).toBe(0);
		expect(keysOf(env.output)).toEqual(Object.keys(FIXED_CHILD_ENV).sort());
		expect(env.output).toContain(`PATH=${FIXED_CHILD_ENV.PATH}\n`);
		expect(runRootCommand(['/bin/pwd'])).toEqual({ exitCode: 0, output: '/\n' });
	});

	test('(f2) after a normal exit: a grandchild left running (a copy on its own) is gone', async () => {
		const run = runRootCommand([
			'/bin/sh',
			'-c',
			'(exec </dev/null >/dev/null 2>&1; sleep 30) & echo $!',
		]);
		expect(run.exitCode).toBe(0);
		const grandchild = Number(run.output.trim());
		expect(grandchild).toBeGreaterThan(1);
		expect(await gone(grandchild)).toBe(true);
	});
});

// ── (g) RCX-088 in the bootstrap: the owner's `bun install` holds nothing of root's terminal ──

const INSTALL_SH = resolve(import.meta.dir, '../../install.sh');
const PIN = '1.4.2';

/**
 * The bootstrap's dependency install as root in a tree another account owns, under a real
 * pty. Stubs: getent (the owner's name), runuser (drops `-u <user> --`, execs), and the
 * verified Bun — the PROBE: it records whether it can open /dev/tty and whether fd 0-2 is
 * a terminal, then prints an escape sequence. A host without setsid(1) (macOS) gets a
 * python3 one (os.setsid + exec): the gate measures install.sh's wiring, under it.
 */
function bootstrapDepsUnderPty(): { probe: string; screen: string; control: string } {
	const work = mkdtempSync(join(DIR, 'deps-'));
	const bin = join(work, 'bin');
	const tree = join(work, 'tree');
	const cache = join(work, 'cache');
	for (const dir of [bin, tree, cache]) mkdirSync(dir);
	const record = join(work, 'probe.txt');
	const stub = (name: string, body: string) => {
		writeFileSync(join(bin, name), body);
		chmodSync(join(bin, name), 0o755);
	};
	stub('getent', '#!/bin/sh\necho "operator:x:$2:$2::/home/operator:/bin/sh"\n');
	stub('runuser', '#!/bin/sh\n[ "$1" = -u ] && shift 2\n[ "$1" = -- ] && shift\nexec "$@"\n');
	if (Bun.which('setsid') === null) {
		stub(
			'setsid',
			`#!${PYTHON}\nimport os, sys\nargs = sys.argv[1:]\nif args and args[0] in ('-w', '--wait'):\n    args = args[1:]\nos.setsid()\nos.execvp(args[0], args)\n`,
		);
	}
	const bun = join(work, 'bun-verified');
	writeFileSync(
		bun,
		[
			'#!/bin/sh',
			// fds tested in the probe's own shell (a redirected block would test the record)
			`r=$(${TTY_PROBE})`,
			'for fd in 0 1 2; do if [ -t $fd ]; then r="$r FD$fd=TTY"; else r="$r FD$fd=NOTTY"; fi; done',
			`echo "$r" > "${record}"`,
			"printf 'painted\\033]52;c;ZXZpbA==\\007\\033[2J done\\n'",
			'',
		].join('\n'),
	);
	chmodSync(bun, 0o755);
	const script = [
		`PATH="${bin}:/usr/bin:/bin:/usr/sbin:/sbin"; export PATH`,
		`set -- --lib; . "${INSTALL_SH}"`,
		`install_deps "${bun}" "${tree}" 0 "${cache}" Linux ${PIN}`,
		'echo "deps rc=$?"',
	].join('\n');
	const screen = underPtyArgv(['/bin/sh', '-c', script]);
	const probe = readFileSync(record, 'utf8');
	// CONTROL: the same probe spawned plainly in the same kind of pty sees the terminal.
	const control = underPtyArgv(['/bin/sh', '-c', `"${bun}"; cat "${record}"`]);
	return { probe, screen, control };
}

describe.skipIf(PYTHON === null && !LINUX)(
	`the bootstrap's owner \`bun install\` holds nothing of root's terminal (RCX-088, install.sh)${SKIP_REASON}`,
	() => {
		test('(g) no controlling terminal, no terminal fd, no escape sequence on the screen', () => {
			const { probe, screen, control } = bootstrapDepsUnderPty();
			// the control proves the pty is real: a plain child sees it on every fd
			expect(control).toContain('TTY=OPEN');
			expect(control).toContain('FD1=TTY');
			expect(screen).toContain('deps rc=0');
			expect(probe.trim().split(' ')).toEqual(['TTY=NONE', 'FD0=NOTTY', 'FD1=NOTTY', 'FD2=NOTTY']);
			// the output is shown, its control characters removed
			expect(screen).toContain('painted');
			expect(screen).toContain('done');
			expect(screen).not.toContain('\u001b');
			expect(screen).not.toContain('\u0007');
		}, 30_000);
	},
);
