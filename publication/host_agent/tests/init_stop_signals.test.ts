/**
 * stop_signals.ts with the PROCESS'S OWN signals (beta9 review5 S2): a real Bun process arms the
 * production port, then receives SIGTERM / SIGHUP / SIGINT — the withdrawal runs, and the process
 * ends AS that signal (its exit says the signal: a shell sees 143 / 129 / 130). A SIGINT while a
 * question is open is left to the question (here: the process goes on).
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { removeScratchDir, scratchDir } from '../../../test/helpers/scratch_dir';
import { processStopSignals, type StopSignal } from '../src/provision/init/stop_signals';

const MODULE = join(import.meta.dir, '..', 'src', 'provision', 'init', 'stop_signals.ts');

/**
 * The child: arms the withdrawal (it writes `withdrawn`), says `armed`, then lives with NO deadline
 * (review of 5d5736d463 S3 #10: a 1500 ms self-exit raced the parent under load). With `asking`, it
 * also says `int seen` once a SIGINT reached it, and ends (exit 0) only on the parent's SIGUSR2 —
 * every step a marker, never a clock. With `say`, the run's stop line goes to stderr and the say then
 * THROWS (a terminal gone with the HUP): the withdrawal and the re-raise still follow.
 */
function child(dir: string, asking: boolean, say = false) {
	const script = join(dir, 'child.ts');
	writeFileSync(
		script,
		`import { armStopWithdrawal, processStopSignals } from ${JSON.stringify(MODULE)};
import { existsSync, writeFileSync } from 'node:fs';
armStopWithdrawal(processStopSignals, () => writeFileSync(${JSON.stringify(join(dir, 'withdrawn'))}, 'yes'), () => ${asking}${say ? `, (signal) => { process.stderr.write('STOPPED by ' + signal + ' withdrawn=' + existsSync(${JSON.stringify(join(dir, 'withdrawn'))}) + '\\n'); throw new Error('the terminal is gone'); }` : ''});
${asking ? "process.on('SIGINT', () => process.stdout.write('int seen\\n'));\nprocess.on('SIGUSR2', () => { process.stdout.write('lived\\n'); process.exit(0); });" : ''}
process.stdout.write('armed\\n');
setInterval(() => {}, 1 << 30);
`,
	);
	return Bun.spawn([process.execPath, script], { stdout: 'pipe', stderr: 'pipe' });
}

/** Reads the child's stdout up to (and including) the line `line`. */
async function until(
	reader: { read(): Promise<{ value?: Uint8Array; done: boolean }> },
	seen: { text: string },
	line: string,
): Promise<void> {
	while (!seen.text.split('\n').includes(line)) {
		const { value, done } = await reader.read();
		if (done)
			throw new Error(`the child ended before saying '${line}': ${JSON.stringify(seen.text)}`);
		seen.text += new TextDecoder().decode(value);
	}
}

describe('stop_signals: the real process', () => {
	for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) {
		test(`${signal}: the withdrawal ran, and the process ended as ${signal}`, async () => {
			const dir = scratchDir('init_stop_signals');
			const proc = child(dir, false);
			try {
				const seen = { text: '' };
				await until((proc.stdout as ReadableStream<Uint8Array>).getReader(), seen, 'armed');
				proc.kill(signal);
				await proc.exited;
				expect(proc.signalCode).toBe(signal);
				expect(existsSync(join(dir, 'withdrawn'))).toBe(true);
			} finally {
				proc.kill('SIGKILL'); // cleanup only: an ended child ignores it
				removeScratchDir(dir);
			}
		});
	}

	// C11 S4b F2: a TERM/HUP at a question is SAID before it ends the process — and a say that fails
	// (the terminal went with the HUP) keeps neither the rule nor the signal.
	for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
		test(`${signal} at an open question: said first (even by a say that throws), then withdrawn, then the process ends as ${signal}`, async () => {
			const dir = scratchDir('init_stop_signals');
			const proc = child(dir, true, true);
			try {
				const seen = { text: '' };
				await until((proc.stdout as ReadableStream<Uint8Array>).getReader(), seen, 'armed');
				proc.kill(signal);
				await proc.exited;
				expect(proc.signalCode).toBe(signal);
				expect(await new Response(proc.stderr as ReadableStream<Uint8Array>).text()).toBe(
					`STOPPED by ${signal} withdrawn=false\n`,
				); // said BEFORE the withdrawal (review #3/#7)
				expect(existsSync(join(dir, 'withdrawn'))).toBe(true);
			} finally {
				proc.kill('SIGKILL');
				removeScratchDir(dir);
			}
		});
	}

	test('SIGINT while a question is open: left to the question — nothing withdrawn here, the process goes on', async () => {
		const dir = scratchDir('init_stop_signals');
		const proc = child(dir, true);
		try {
			const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
			const seen = { text: '' };
			await until(reader, seen, 'armed');
			proc.kill('SIGINT');
			await until(reader, seen, 'int seen'); // delivered, and the process still here
			expect(existsSync(join(dir, 'withdrawn'))).toBe(false);
			proc.kill('SIGUSR2');
			await until(reader, seen, 'lived');
			await proc.exited;
			expect(proc.exitCode).toBe(0);
			expect(proc.signalCode).toBeNull();
			expect(existsSync(join(dir, 'withdrawn'))).toBe(false);
		} finally {
			proc.kill('SIGKILL');
			removeScratchDir(dir);
		}
	});
});

/**
 * The production port IN THIS PROCESS: the child legs above run it in another process, which this
 * suite's coverage never sees (Bun applies its threshold per file — the port's five members read
 * 40% functions). A SIGHUP with a listener of ours armed is caught, never the default disposition.
 */
describe('processStopSignals — the port on this process', () => {
	test('on / listenerCount / removeListener / later / raise reach the real process', async () => {
		const before = processStopSignals.listenerCount('SIGHUP');
		let delivered = null as StopSignal | null;
		let resolve!: () => void;
		const received = new Promise<void>((r) => {
			resolve = r;
		});
		const listener = (signal: StopSignal) => {
			delivered = signal;
			resolve();
		};
		processStopSignals.on('SIGHUP', listener);
		try {
			expect(processStopSignals.listenerCount('SIGHUP')).toBe(before + 1);
			// later: after the current turn, not inside it.
			const order: string[] = [];
			const ran = new Promise<void>((r) =>
				processStopSignals.later(() => {
					order.push('later');
					r();
				}),
			);
			order.push('now');
			await ran;
			expect(order).toEqual(['now', 'later']);
			// raise: the signal really reaches this process — our listener holds it.
			processStopSignals.raise('SIGHUP');
			await received;
			expect(delivered).toBe('SIGHUP');
		} finally {
			processStopSignals.removeListener('SIGHUP', listener);
		}
		expect(processStopSignals.listenerCount('SIGHUP')).toBe(before);
	});
});
