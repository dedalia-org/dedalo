#!/usr/bin/env bun
/**
 * Install every locked sub-package of this checkout — the packages with their OWN
 * `bun.lock` (publication/server_api/v2, publication/host_agent,
 * publication/site_builder, its site template, …) — exactly as the lockfile pins them.
 *
 * Why it exists (Phase C P2): a root `bun install` does not descend into them, so a
 * FRESH checkout or an audit worktree has no node_modules there, and every gate that
 * imports one of them (the daemon suites, the publication-host drills, the v2 API
 * tests) dies on a missing module instead of testing anything. Both RC audits lost
 * time to it. One command now makes a worktree gate-ready:
 *
 *   bun install && bun run deps:subpackages
 *
 * THE SET IS DERIVED, never listed: every TRACKED `bun.lock` except the root's
 * (`git ls-files`), so a new locked package is installed the day it lands and an
 * untracked scratch lockfile never is. `--frozen-lockfile`: a lockfile that disagrees
 * with its package.json is a red, not a silent re-resolve. Each package is installed
 * even when an earlier one failed; the exit status is 1 when any failed.
 *
 *   --dry-run   print the packages and the commands, install nothing
 *
 * Wired: scripts/new_session.sh (a new session worktree) and `bun run deps:subpackages`.
 * Gate: test/unit/install_subpackages_native.test.ts.
 */
import { dirname, join } from 'node:path';

const REPO = join(import.meta.dir, '..');

/** The repo-relative directory of every tracked bun.lock except the root's, sorted. */
export function lockedSubpackageDirs(repo: string = REPO): string[] {
	const listed = Bun.spawnSync(['git', '-C', repo, 'ls-files', '-z', '--', '*bun.lock'], {
		stdout: 'pipe',
		stderr: 'pipe',
	});
	if (listed.exitCode !== 0) {
		throw new Error(`git ls-files failed in ${repo}: ${listed.stderr.toString().trim()}`);
	}
	return listed.stdout
		.toString()
		.split('\0')
		.filter((path) => path === 'bun.lock' || path.endsWith('/bun.lock'))
		.map((path) => dirname(path))
		.filter((dir) => dir !== '.')
		.sort();
}

/** The argv that installs one package, exactly as its lockfile pins it. */
export function installArgv(dir: string): string[] {
	return [process.execPath, 'install', '--frozen-lockfile', '--cwd', dir];
}

if (import.meta.main) {
	const dryRun = process.argv.includes('--dry-run');
	const unknown = process.argv.slice(2).filter((arg) => arg !== '--dry-run');
	if (unknown.length > 0) {
		console.error(`unknown argument(s): ${unknown.join(' ')} (the only flag is --dry-run)`);
		process.exit(2);
	}
	const dirs = lockedSubpackageDirs();
	if (dirs.length === 0) {
		console.error('no tracked sub-package bun.lock found — is this a Dédalo checkout?');
		process.exit(1);
	}
	const failed: string[] = [];
	for (const dir of dirs) {
		const argv = installArgv(dir);
		console.log(`\n== ${dir}: bun install --frozen-lockfile`);
		if (dryRun) continue;
		const run = Bun.spawnSync(argv, { cwd: REPO, stdout: 'inherit', stderr: 'inherit' });
		if (run.exitCode !== 0) failed.push(`${dir} (exit ${run.exitCode})`);
	}
	if (failed.length > 0) {
		console.error(`\nFAILED: ${failed.join(', ')}`);
		process.exit(1);
	}
	console.log(`\n${dryRun ? 'would install' : 'installed'}: ${dirs.join(', ')}`);
}
