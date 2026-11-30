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
 *
 * python3 is REQUIRED on Linux (the CI image has it: ocrmypdf); elsewhere a skip.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Subprocess } from 'bun';
import { systemRunner } from '../../src/core/install/host/runner.ts';

const LINUX = process.platform === 'linux';
const PYTHON = Bun.which('python3');
const DIR = mkdtempSync(join(tmpdir(), 'zz-runner-session-'));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const RUNNER = resolve(import.meta.dir, '../../src/core/install/host/runner.ts');
const TTY_PROBE = 'if (exec 3</dev/tty) 2>/dev/null; then echo TTY=OPEN; else echo TTY=NONE; fi';

function runner() {
	return systemRunner({ children: new Set<Subprocess>(), redactions: () => [] });
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Run `script` (a bun file) as the session leader of a fresh pty; its whole output. */
function underPty(script: string): string {
	const py = [
		'import os, pty, sys',
		'pid, fd = pty.fork()',
		'if pid == 0:',
		'    os.execv(sys.argv[1], [sys.argv[1], sys.argv[2]])',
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
	const run = Bun.spawnSync([PYTHON as string, '-c', py, process.execPath, script], {
		stdout: 'pipe',
		stderr: 'pipe',
	});
	return `${run.stdout.toString()}${run.stderr.toString()}`;
}

describe.skipIf(PYTHON === null && !LINUX)(
	'a runner child has no controlling terminal (RCX-088)',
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

describe('a runner child takes its process group with it (RCX-088)', () => {
	test('(b) a grandchild that closed its stdio is gone when run() returns', async () => {
		const result = await runner().run({
			argv: ['/bin/sh', '-c', '(exec </dev/null >/dev/null 2>&1; sleep 30) & echo $!'],
		});
		const grandchild = Number(result.stdout.trim());
		expect(grandchild).toBeGreaterThan(1);
		// SIGKILL is asynchronous to the reaper: give the kernel a moment.
		for (let i = 0; i < 50 && alive(grandchild); i++) await Bun.sleep(20);
		expect(alive(grandchild)).toBe(false);
	});

	test('(c) on timeout the whole group dies, not only the child', async () => {
		const marker = join(DIR, 'grandchild.pid');
		const result = await runner().run({
			argv: ['/bin/sh', '-c', `sleep 30 & echo $! > ${marker}; wait`],
			timeoutMs: 300,
		});
		expect(result.timedOut).toBe(true);
		const grandchild = Number((await Bun.file(marker).text()).trim());
		for (let i = 0; i < 50 && alive(grandchild); i++) await Bun.sleep(20);
		expect(alive(grandchild)).toBe(false);
	});
});
