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
 *  2. THE RUNNER LEAVES THROUGH `finally` — main() holds no process.exit (an
 *     exit skips finally: no sweep, no stop); the signal handler stops the
 *     server and closes the browser it owns.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = join(import.meta.dir, '..', '..');
const SERVER_MODULE = join(REPO, 'scripts', 'client_test_server.ts');

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** Run a script that owns a `sleep` child, leaves through process.exit; answer the child's pid. */
async function childPidAfterExit(armHook: boolean, releaseFirst = false): Promise<number> {
	const dir = mkdtempSync(join(tmpdir(), 'dd-runner-lifecycle-'));
	try {
		const script = join(dir, 'owner.ts');
		writeFileSync(
			script,
			`import { killChildOnExit } from ${JSON.stringify(SERVER_MODULE)};
const child = Bun.spawn(['sleep', '30'], { stdio: ['ignore', 'ignore', 'ignore'] });
${armHook ? `const release = killChildOnExit(child);${releaseFirst ? ' release();' : ''}` : ''}
console.log(String(child.pid));
setTimeout(() => process.exit(1), 100);
`,
		);
		const owner = Bun.spawn(['bun', script], { cwd: REPO, stdout: 'pipe', stderr: 'inherit' });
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

	test('startClientTestServer arms the hook for its server and stop() releases it', () => {
		const src = readFileSync(SERVER_MODULE, 'utf8');
		const start = src.slice(src.indexOf('export async function startClientTestServer'));
		expect(start).toMatch(/const releaseExitHook = killChildOnExit\(child\);/);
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
