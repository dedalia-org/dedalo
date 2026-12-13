/**
 * CLIENT RUNNER LIFECYCLE — a suite runner never outlives its own server.
 *
 * A Bun.spawn child is NOT killed with its parent: `bun run test:client` timed
 * out through `process.exit(1)` inside main(), which skipped `finally` — the
 * browser, the run's fixtures and the run's own server (port, suite database)
 * all stayed behind (C11 leftover, measured: a spawned child survives
 * process.exit). Two layers, each gated here:
 *
 *  1. OUTCOME — scripts/client_test_server.ts killChildOnExit: a child the
 *     runner owns dies when the runner exits by ANY path, process.exit
 *     included (a real subprocess exits through process.exit; its real child
 *     must be gone). Its release removes the hook (stop() already killed it).
 *     startClientTestServer arms it for its server.
 *     The hook also removes the server's scratch (session store, state file,
 *     update dirs) — stop() cannot run on that path.
 *  2. THE RUNNER LEAVES THROUGH `finally` — main() holds no process.exit (an
 *     exit skips finally: no sweep, no stop); the signal handler stops the
 *     server and closes the browser it owns.
 *  3. THE RUNNER OWNS ITS SIGNALS (review of the C11 fix) — puppeteer's launch
 *     defaults install their own SIGINT/SIGTERM/SIGHUP handlers that exit at
 *     once, so the runner's async sweep never got past its first await. OUTCOME:
 *     armSignalSweep runs its sweep to the end, once, then exits with the
 *     signal's status; the runner launches with SUITE_BROWSER_SIGNALS (all
 *     false) and its `finally` yields to a running sweep.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = join(import.meta.dir, '..', '..');
const SERVER_MODULE = join(REPO, 'scripts', 'client_test_server.ts');

/**
 * Whether a process still RUNS. `kill(pid, 0)` alone also answers true for a
 * ZOMBIE — a process that is dead but not yet reaped. In a container whose PID 1
 * reaps nothing (the CI image: PID 1 is bun), a killed child whose owner left
 * stays a zombie forever. So where /proc exists (Linux), state `Z` is dead.
 */
const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	return !isZombie(pid);
};

function isZombie(pid: number): boolean {
	let stat: string;
	try {
		stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
	} catch {
		return false; // no /proc (macOS): kill(0) is the answer
	}
	// "<pid> (<comm>) <state> …" — comm may hold spaces or parens: read after the LAST ')'
	return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z';
}

/** Run a script that owns a `sleep` child, leaves through process.exit; answer the child's pid. */
async function childPidAfterExit(
	armHook: boolean,
	releaseFirst = false,
	scratchFile: string | null = null,
): Promise<number> {
	const dir = mkdtempSync(join(tmpdir(), 'dd-runner-lifecycle-'));
	try {
		const script = join(dir, 'owner.ts');
		writeFileSync(
			script,
			`import { killChildOnExit } from ${JSON.stringify(SERVER_MODULE)};
const child = Bun.spawn(['sleep', '30'], { stdio: ['ignore', 'ignore', 'ignore'] });
${armHook ? `const release = killChildOnExit(child${scratchFile === null ? '' : `, () => require('node:fs').rmSync(${JSON.stringify(scratchFile)}, { force: true })`});${releaseFirst ? ' release();' : ''}` : ''}
console.log(String(child.pid));
setTimeout(() => process.exit(1), 100);
`,
		);
		const owner = Bun.spawn([process.execPath, script], {
			cwd: REPO,
			stdout: 'pipe',
			stderr: 'inherit',
		});
		const out = await new Response(owner.stdout).text();
		await owner.exited;
		const pid = Number.parseInt(out.trim(), 10);
		expect(Number.isInteger(pid) && pid > 0).toBe(true);
		return pid;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Wait (bounded) for a pid to be gone; answer whether it is. */
async function gone(pid: number): Promise<boolean> {
	for (let i = 0; i < 40 && alive(pid); i++) await Bun.sleep(50);
	return !alive(pid);
}

describe('a runner never outlives its own server (killChildOnExit)', () => {
	test('CONTROL: an unhooked Bun.spawn child survives its parent’s process.exit (the leak is real)', async () => {
		const pid = await childPidAfterExit(false);
		try {
			expect(await gone(pid)).toBe(false);
		} finally {
			if (alive(pid)) process.kill(pid, 'SIGKILL');
		}
	});

	test('a hooked child dies when its owner leaves through process.exit', async () => {
		const pid = await childPidAfterExit(true);
		const dead = await gone(pid);
		if (!dead) process.kill(pid, 'SIGKILL');
		expect(dead).toBe(true);
	});

	test('the release removes the hook (stop() owns the kill once it ran)', async () => {
		const pid = await childPidAfterExit(true, true);
		try {
			expect(await gone(pid)).toBe(false);
		} finally {
			if (alive(pid)) process.kill(pid, 'SIGKILL');
		}
	});

	test('the hook removes the child’s scratch too (stop() cannot run on that path)', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'dd-runner-scratch-'));
		try {
			const scratch = join(dir, 'sessions.sqlite');
			writeFileSync(scratch, 'x');
			const pid = await childPidAfterExit(true, false, scratch);
			if (!(await gone(pid))) process.kill(pid, 'SIGKILL');
			expect(existsSync(scratch)).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('startClientTestServer arms the hook for its server and stop() releases it', () => {
		const src = readFileSync(SERVER_MODULE, 'utf8');
		const start = src.slice(src.indexOf('export async function startClientTestServer'));
		expect(start).toMatch(/const releaseExitHook = killChildOnExit\(child, removeScratch\);/);
		const stop = start.slice(start.indexOf('const stop = async'), start.indexOf('const deadline'));
		expect(stop).toMatch(/releaseExitHook\(\);/);
	});
});

describe('the client runner leaves through finally', () => {
	const runner = readFileSync(join(REPO, 'scripts', 'client_test_runner.ts'), 'utf8');

	test('main() holds no process.exit (an exit skips finally: no sweep, no stop)', () => {
		const start = runner.indexOf('async function main(): Promise<ScrapedRun> {');
		expect(start).toBeGreaterThan(-1);
		// main's body, by brace depth
		let depth = 0;
		let end = -1;
		for (let i = runner.indexOf('{', start); i < runner.length; i++) {
			if (runner[i] === '{') depth++;
			else if (runner[i] === '}' && --depth === 0) {
				end = i;
				break;
			}
		}
		const body = runner.slice(start, end);
		expect(body).toContain('} finally {');
		expect(body.match(/process\.exit\s*\(/g) ?? []).toEqual([]);
	});

	test('a signal stops the server and closes the browser the run owns', () => {
		const handler = runner.slice(
			runner.indexOf('function sweepOnSignal'),
			runner.indexOf('function report('),
		);
		expect(handler).toMatch(/await signalOwned\.server\?\.stop\(\)/);
		expect(handler).toMatch(/await signalOwned\.browser\?\.close\(\)/);
		expect(runner).toMatch(/signalOwned\.server = server;/);
		expect(runner).toMatch(/browser = signalOwned\.browser = await puppeteer\.launch\(/);
	});
});

describe('the runner owns its signals (armSignalSweep, SUITE_BROWSER_SIGNALS)', () => {
	/** Arm a sweep that marks its start, awaits, marks its end; signal it twice; answer exit code + lines. */
	async function signalledSweep(
		signal: 'SIGINT' | 'SIGTERM',
	): Promise<{ code: number; lines: string[] }> {
		const dir = mkdtempSync(join(tmpdir(), 'dd-runner-signal-'));
		try {
			const marker = join(dir, 'swept.txt');
			const script = join(dir, 'owner.ts');
			writeFileSync(
				script,
				`import { appendFileSync } from 'node:fs';
import { armSignalSweep } from ${JSON.stringify(SERVER_MODULE)};
armSignalSweep(async (signal) => {
	appendFileSync(${JSON.stringify(marker)}, 'start ' + signal + '\\n');
	await Bun.sleep(300);
	appendFileSync(${JSON.stringify(marker)}, 'end ' + signal + '\\n');
});
console.log('ready');
setInterval(() => {}, 1000);
`,
			);
			const owner = Bun.spawn([process.execPath, script], {
				cwd: REPO,
				stdout: 'pipe',
				stderr: 'inherit',
			});
			const reader = owner.stdout.getReader();
			const first = await reader.read();
			expect(new TextDecoder().decode(first.value)).toContain('ready');
			owner.kill(signal);
			await Bun.sleep(50);
			owner.kill(signal); // a second signal while the sweep runs: ignored
			const code = await owner.exited;
			const lines = existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n') : [];
			return { code, lines };
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	test('SIGINT: the sweep runs PAST its await, once, then the run exits 130', async () => {
		const { code, lines } = await signalledSweep('SIGINT');
		expect(lines).toEqual(['start SIGINT', 'end SIGINT']);
		expect(code).toBe(130);
	});

	test('SIGTERM: the same, exit 143', async () => {
		const { code, lines } = await signalledSweep('SIGTERM');
		expect(lines).toEqual(['start SIGTERM', 'end SIGTERM']);
		expect(code).toBe(143);
	});

	test('the browser is launched with puppeteer’s own signal handlers OFF', async () => {
		const { SUITE_BROWSER_SIGNALS } = await import(SERVER_MODULE);
		expect(SUITE_BROWSER_SIGNALS).toEqual({
			handleSIGINT: false,
			handleSIGTERM: false,
			handleSIGHUP: false,
		});
		const runner = readFileSync(join(REPO, 'scripts', 'client_test_runner.ts'), 'utf8');
		const launch = runner.slice(runner.indexOf('await puppeteer.launch({'));
		expect(launch.slice(0, launch.indexOf('});'))).toContain('...SUITE_BROWSER_SIGNALS,');
	});

	test('the run’s finally, its fulfilment and its rejection yield to a running sweep; a late signal waits for the cleanup', () => {
		const runner = readFileSync(join(REPO, 'scripts', 'client_test_runner.ts'), 'utf8');
		const fin = runner.slice(
			runner.indexOf('} finally {', runner.indexOf('async function main(): Promise<ScrapedRun> {')),
		);
		const firstStatement = fin.slice('} finally {'.length).replace(/^\s*(\/\/[^\n]*\n\s*)*/, '');
		expect(
			firstStatement.startsWith('if (runSignal?.signalling()) await new Promise<never>(() => {});'),
		).toBe(true);
		// the cleanup is ONE promise a late signal can wait on
		expect(fin).toMatch(/mainCleanup = \(async \(\) => \{[\s\S]*?\}\)\(\);\s*await mainCleanup;/);
		// both settlements of main() yield to a running sweep (no conclude/exit 1 over it)
		const settle = runner.slice(runner.indexOf('main().then('));
		const beforeExit = settle.slice(0, settle.indexOf('process.exit(1)'));
		expect(beforeExit.match(/if \(runSignal\?\.signalling\(\)\) return;/g) ?? []).toHaveLength(2);
		expect(beforeExit.indexOf('if (runSignal?.signalling()) return;')).toBeLessThan(
			beforeExit.indexOf('conclude(run)'),
		);
		// a signal during main's own cleanup waits for it, never sweeps alongside it
		const handler = runner.slice(
			runner.indexOf('function sweepOnSignal'),
			runner.indexOf('function report('),
		);
		const waits = handler.indexOf('await mainCleanup;');
		expect(waits).toBeGreaterThan(-1);
		expect(waits).toBeLessThan(handler.indexOf('await sweepRunCreatedRecords()'));
		expect(runner).toMatch(/runSignal = armSignalSweep\(/);
	});
});
