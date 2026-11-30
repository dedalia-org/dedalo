/**
 * RCX-247 — A FAILED TREE BACKUP LEAVES ONE PIECE OF EVIDENCE, NOT A PILE.
 *
 * deploy/dedalo-tree-backup.sh builds each generation under `.incomplete_<stamp>`
 * and promotes it only when rsync succeeds; a failure keeps that tree as
 * evidence. The cleanup once removed only THIS run's name (which never exists),
 * so every failed night added a partial tree forever. Driven for real: rsync is
 * shimmed to fail (exit 23) for two runs, then the real rsync runs once.
 *
 * W8 review2 #6/#7: the sweep is safe only because one run holds the
 * destination: a second run started while the first is mid-copy must refuse,
 * write nothing, and leave the first's work tree alone (driven with a shim rsync
 * that blocks until released, then hands over to the real one). #9: a failure
 * AFTER a finished generation leaves that generation byte-identical, and an
 * operator's own dotfile survives.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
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

const REAL_RSYNC = spawnSync('sh', ['-c', 'command -v rsync'], { encoding: 'utf8' }).stdout.trim();
const generations = () =>
	readdirSync(dest).filter((name) => /^\d{4}-\d{2}-\d{2}_\d{6}$/.test(name));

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

	test('#9: a failure after a finished generation leaves it identical; an operator dotfile survives', () => {
		const [kept] = generations();
		expect(kept).toBeDefined();
		writeFileSync(join(dest, '.operator_note'), 'mine');
		expect(run(true)).not.toBe(0);
		expect(generations()).toEqual([kept as string]);
		expect(readFileSync(join(dest, kept as string, 'a.txt'), 'utf8')).toBe('a');
		expect(incomplete()).toHaveLength(1);
		expect(readFileSync(join(dest, '.operator_note'), 'utf8')).toBe('mine');
	}, 30_000);

	test('#6/#7: a second run while the first is mid-copy refuses and leaves its work tree alone', async () => {
		expect(REAL_RSYNC).not.toBe('');
		const blockShim = join(scratch, 'block_shim');
		const release = join(scratch, 'release');
		mkdirSync(blockShim);
		writeFileSync(
			join(blockShim, 'rsync'),
			`#!/bin/sh\nlast=$(eval echo \\\${$#})\nmkdir -p "$last" && echo live >"$last/in_progress.txt"\n` +
				// own deadline (~20 s): an orphan can never outlive the suite
				`n=0\nwhile [ ! -e '${release}' ]; do n=$((n+1)); [ "$n" -gt 200 ] && exit 1; sleep 0.1; done\n` +
				`exec '${REAL_RSYNC}' "$@"\n`,
		);
		chmodSync(join(blockShim, 'rsync'), 0o755);
		Bun.sleepSync(1100);
		const first = spawn('sh', [SCRIPT, '--source', source, '--dest', dest], {
			env: { ...process.env, PATH: `${blockShim}:${process.env.PATH ?? ''}` },
			stdio: 'ignore',
			// own process group: the finally kills the shim with its parent
			detached: true,
		});
		const firstExit = new Promise<number>((resolve) =>
			first.on('exit', (code) => resolve(code ?? -1)),
		);
		try {
			const deadline = Date.now() + 10_000;
			let live: string | undefined;
			while (live === undefined && Date.now() < deadline) {
				live = incomplete().find((name) => existsSync(join(dest, name, 'in_progress.txt')));
				if (live === undefined) await Bun.sleep(50);
			}
			expect(live).toBeDefined();
			const before = generations();
			// the second run (rsync would succeed for it) must refuse and touch nothing
			expect(run(false)).not.toBe(0);
			expect(existsSync(join(dest, live as string, 'in_progress.txt'))).toBe(true);
			expect(generations()).toEqual(before);
			writeFileSync(release, '');
			expect(await firstExit).toBe(0);
			const promoted = generations().filter((name) => !before.includes(name));
			expect(promoted).toHaveLength(1);
			expect(readFileSync(join(dest, promoted[0] as string, 'a.txt'), 'utf8')).toBe('a');
			expect(incomplete()).toEqual([]);
		} finally {
			// #7: the release and the kill run on the red path too — a blocked
			// first run must never outlive this test (it holds the dest lock)
			writeFileSync(release, '');
			if (first.exitCode === null && first.signalCode === null) {
				try {
					process.kill(-(first.pid as number), 'SIGKILL');
				} catch {
					first.kill('SIGKILL');
				}
			}
			await firstExit;
		}
	}, 30_000);
});
