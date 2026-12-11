/**
 * P2 (Phase C) — `scripts/install_subpackages.ts` makes a fresh checkout or audit
 * worktree gate-ready: every TRACKED sub-package lockfile installed, frozen.
 *
 * Outcomes, measured: the set is derived from git (a tracked lockfile is in, an
 * untracked one and the root are out); the install argv really refuses a lockfile that
 * disagrees with its package.json (frozen, never a silent re-resolve) and really
 * installs one that agrees — both in a scratch package with no dependencies, so no
 * network. Wiring: the worktree helper and the package script call it.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { installArgv, lockedSubpackageDirs } from '../../scripts/install_subpackages.ts';
import { removeScratchDir, scratchDir } from '../helpers/scratch_dir.ts';

const REPO = join(import.meta.dir, '..', '..');
const scratch: string[] = [];
afterAll(() => {
	for (const dir of scratch) removeScratchDir(dir);
});

function git(cwd: string, ...args: string[]): void {
	const run = Bun.spawnSync(['git', '-C', cwd, ...args], { stdout: 'pipe', stderr: 'pipe' });
	if (run.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr.toString()}`);
}

describe('P2 — locked sub-packages install from a fresh checkout', () => {
	test('this checkout: the publication packages are in the set, the root is not', () => {
		const dirs = lockedSubpackageDirs();
		for (const dir of [
			'publication/host_agent',
			'publication/server_api/v2',
			'publication/site_builder',
		]) {
			expect(dirs).toContain(dir);
		}
		expect(dirs).not.toContain('.');
	});

	test('the set is what git TRACKS: an untracked lockfile and the root are left out', () => {
		const repo = scratchDir('subpkg_set', { realpath: true });
		scratch.push(repo);
		git(repo, 'init', '-q');
		for (const dir of ['.', 'tracked/pkg', 'untracked']) {
			mkdirSync(join(repo, dir), { recursive: true });
			writeFileSync(join(repo, dir, 'bun.lock'), '{}\n');
		}
		git(repo, 'add', 'bun.lock', 'tracked/pkg/bun.lock');
		expect(lockedSubpackageDirs(repo)).toEqual(['tracked/pkg']);
	});

	test('the install is FROZEN: an agreeing lockfile installs, a disagreeing one is refused', () => {
		const pkg = scratchDir('subpkg_frozen', { realpath: true });
		scratch.push(pkg);
		// local file: dependencies — a real lockfile, and no network
		for (const dep of ['dep_a', 'dep_b']) {
			mkdirSync(join(pkg, dep));
			writeFileSync(
				join(pkg, dep, 'package.json'),
				JSON.stringify({ name: `zz-${dep}`, version: '1.0.0' }),
			);
		}
		const manifest = (deps: Record<string, string>) =>
			writeFileSync(
				join(pkg, 'package.json'),
				JSON.stringify({ name: 'zz-subpkg', version: '0.0.0', dependencies: deps }),
			);
		manifest({ 'zz-dep_a': 'file:./dep_a' });
		expect(Bun.spawnSync([process.execPath, 'install', '--cwd', pkg]).exitCode).toBe(0);
		expect(readFileSync(join(pkg, 'bun.lock'), 'utf8')).toContain('zz-dep_a');
		expect(Bun.spawnSync(installArgv(pkg), { stdout: 'pipe', stderr: 'pipe' }).exitCode).toBe(0);

		// package.json now asks for a dependency the lockfile does not pin
		manifest({ 'zz-dep_a': 'file:./dep_a', 'zz-dep_b': 'file:./dep_b' });
		const refused = Bun.spawnSync(installArgv(pkg), { stdout: 'pipe', stderr: 'pipe' });
		expect(refused.exitCode).not.toBe(0);
		expect(`${refused.stdout}${refused.stderr}`).toMatch(/frozen/i);
	}, 60_000);

	test('wired: the worktree helper and the package script run it', () => {
		expect(readFileSync(join(REPO, 'scripts', 'new_session.sh'), 'utf8')).toContain(
			'bun run scripts/install_subpackages.ts',
		);
		const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as {
			scripts: Record<string, string>;
		};
		expect(pkg.scripts['deps:subpackages']).toBe('bun run scripts/install_subpackages.ts');
	});
});
