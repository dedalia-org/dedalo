/**
 * RDA-412 / RDA-507: the root rotator seals, chains and verifies trails of any size inside its own unit's
 * memory limits. The unit's MemoryHigh is a promise about a process, so a process is measured: a child
 * rotates a trail past the old 128 MiB cap and three full ones, walks the chain, and reports its peak.
 * Before: the first trail was refused for good after it was set aside, and a walk over six full segments
 * passed 512 MB, so the hourly unit was killed on every run.
 */
import { afterAll, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { derive } from '../src/provision/layout';
import { auditRotateUnitBody } from '../src/provision/render/audit_rotate';
import { unixDeclaration } from './fixtures/provision_declaration';

const CHILD = join(import.meta.dir, 'fixtures/audit_memory_child.ts');
const dir = mkdtempSync(join(tmpdir(), 'zz-audit-memory-'));
afterAll(() => {
	for (const name of readdirSync(join(dir, 'segments'))) chmodSync(join(dir, 'segments', name), 0o600);
	rmSync(dir, { recursive: true, force: true });
});

test('a 200 MiB trail and three full ones are sealed, chained and verified below the unit\u2019s MemoryHigh', () => {
	const high = /^MemoryHigh=(\d+)M$/m.exec(auditRotateUnitBody(derive(unixDeclaration() as never)))?.[1];
	expect(Number(high)).toBeGreaterThan(0);
	writeFileSync(join(dir, 'audit.jsonl'), '', { mode: 0o600 });
	const child = Bun.spawnSync([process.execPath, '--config=/dev/null', CHILD, dir, '200,65,65,65'], { cwd: tmpdir(), env: { PATH: process.env.PATH ?? '' } });
	expect(child.stderr.toString()).toBe('');
	const said = JSON.parse(child.stdout.toString()) as { segments: number; problems: string[]; peakKib: number };
	expect([said.segments, said.problems]).toEqual([4, []]);
	expect(said.peakKib / 1024).toBeLessThan(Number(high));
}, 60_000);
