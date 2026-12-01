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

const MODULE = join(import.meta.dir, '..', 'src', 'provision', 'init', 'stop_signals.ts');

/** The child: arms the withdrawal (it writes `withdrawn`), says `armed`, then waits. */
function child(dir: string, asking: boolean) {
  const script = join(dir, 'child.ts');
  writeFileSync(
    script,
    `import { armStopWithdrawal, processStopSignals } from ${JSON.stringify(MODULE)};
import { writeFileSync } from 'node:fs';
armStopWithdrawal(processStopSignals, () => writeFileSync(${JSON.stringify(join(dir, 'withdrawn'))}, 'yes'), () => ${asking});
process.stdout.write('armed\\n');
setTimeout(() => { process.stdout.write('lived\\n'); process.exit(0); }, 1500);
`,
  );
  return Bun.spawn([process.execPath, script], { stdout: 'pipe', stderr: 'pipe' });
}

async function armedLine(proc: ReturnType<typeof child>): Promise<string> {
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  return new TextDecoder().decode(value);
}

describe('stop_signals: the real process', () => {
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) {
    test(`${signal}: the withdrawal ran, and the process ended as ${signal}`, async () => {
      const dir = scratchDir('init_stop_signals');
      try {
        const proc = child(dir, false);
        expect(await armedLine(proc)).toStartWith('armed');
        proc.kill(signal);
        await proc.exited;
        expect(proc.signalCode).toBe(signal);
        expect(existsSync(join(dir, 'withdrawn'))).toBe(true);
      } finally {
        removeScratchDir(dir);
      }
    });
  }

  test('SIGINT while a question is open: left to the question — nothing withdrawn here, the process goes on', async () => {
    const dir = scratchDir('init_stop_signals');
    try {
      const proc = child(dir, true);
      expect(await armedLine(proc)).toStartWith('armed');
      proc.kill('SIGINT');
      await proc.exited;
      expect(proc.exitCode).toBe(0);
      expect(existsSync(join(dir, 'withdrawn'))).toBe(false);
    } finally {
      removeScratchDir(dir);
    }
  });
});
