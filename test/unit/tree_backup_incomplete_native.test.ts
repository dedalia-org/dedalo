/**
 * RCX-247 — A FAILED TREE BACKUP LEAVES ONE PIECE OF EVIDENCE, NOT A PILE.
 *
 * deploy/dedalo-tree-backup.sh builds each generation under `.incomplete_<stamp>`
 * and promotes it only when rsync succeeds; a failure keeps that tree as
 * evidence. The cleanup once removed only THIS run's name (which never exists),
 * so every failed night added a partial tree forever. Driven for real: rsync is
 * shimmed to fail (exit 23) for two runs, then the real rsync runs once.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, '..', '..', 'deploy', 'dedalo-tree-backup.sh');
const scratch = mkdtempSync(join(tmpdir(), 'dedalo_rcx247_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const source = join(scratch, 'source');
const dest = join(scratch, 'dest');
const shim = join(scratch, 'shim');
mkdirSync(source);
writeFileSync(join(source, 'a.txt'), 'a');
mkdirSync(shim);
writeFileSync(join(shim, 'rsync'), '#!/bin/sh\nmkdir -p "$(eval echo \\${$#})"\nexit 23\n');
chmodSync(join(shim, 'rsync'), 0o755);

function run(failing: boolean): number {
	const path = failing ? `${shim}:${process.env.PATH ?? ''}` : (process.env.PATH ?? '');
	// one stamp per second: never two runs in the same second
	Bun.sleepSync(1100);
	return spawnSync('sh', [SCRIPT, '--source', source, '--dest', dest], {
		encoding: 'utf8',
		env: { ...process.env, PATH: path },
	}).status as number;
}

const incomplete = () => readdirSync(dest).filter((name) => name.startsWith('.incomplete_'));

describe('the tree backup keeps one failed tree at most (RCX-247)', () => {
	test('two failures leave one .incomplete_ tree; a success leaves none and a generation', () => {
		expect(run(true)).not.toBe(0);
		expect(incomplete()).toHaveLength(1);
		expect(run(true)).not.toBe(0);
		expect(incomplete()).toHaveLength(1);
		expect(run(false)).toBe(0);
		expect(incomplete()).toEqual([]);
		expect(readdirSync(dest).filter((name) => /^\d{4}-\d{2}-\d{2}_\d{6}$/.test(name))).toHaveLength(
			1,
		);
	}, 30_000);
});
