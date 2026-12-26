/**
 * The child tests/audit_chain_memory.test.ts measures: real rotations and chain walks on a scratch
 * audit directory, and nothing else in the process. argv: <dir> <MiB of each trail, comma-separated>.
 * Prints `{segments, problems, peakKib}` (peak resident memory, in KiB).
 */
import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { type ChainIo, rotateAudit, verifyChain } from '../../src/audit_chain';

const [dir = '', sizes = ''] = process.argv.slice(2);
const io: ChainIo = {
	attr: { appendOnly: () => {}, immutable: () => {} },
	seize: () => {},
	sync: () => {},
	now: () => new Date('2026-12-06T12:00:00.000Z'),
	settle: () => {},
	say: () => {},
};

/** Realistic media.put lines, one non-Latin-1 character each (a decoded trail doubles in memory). */
function fill(mib: number): void {
	const fd = openSync(join(dir, 'audit.jsonl'), 'a', 0o600);
	const block = Buffer.from(
		Array.from({ length: 4096 }, (_, i) =>
			JSON.stringify({ ts: '2026-12-06T11:59:59.000Z', actor: 'zz drill →', action: 'media.put', outcome: 'ok', detail: { path: `image/1.5MB/0/test99_test3_${i * 7919}.jpg`, sha256: Bun.hash(`${mib}:${i}`).toString(16) } }),
		).join('\n') + '\n',
	);
	for (let written = 0; written < mib * 1024 * 1024; ) written += writeSync(fd, block);
	closeSync(fd);
}

for (const mib of sizes.split(',').map(Number)) {
	fill(mib);
	if (rotateAudit(dir, io) === null) throw new Error(`the ${mib} MiB trail was not rotated`);
	Bun.gc(true); // each rotation is its own process on a host
}
const verdict = verifyChain(dir);

/**
 * This process's own peak, in KiB. On Linux ru_maxrss survives the exec, so it is at least the
 * peak of the test runner that spawned this child: VmHWM belongs to this program alone.
 */
function ownPeakKib(): number {
	if (process.platform !== 'linux') return process.resourceUsage().maxRSS;
	return Number(/^VmHWM:\s+(\d+) kB$/m.exec(readFileSync('/proc/self/status', 'utf8'))?.[1]);
}

const peakKib = ownPeakKib();
console.log(JSON.stringify({ segments: verdict.segments, problems: verdict.problems, peakKib }));
