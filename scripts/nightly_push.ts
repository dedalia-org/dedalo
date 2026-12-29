#!/usr/bin/env bun
/**
 * THE NIGHTLY PUSH — gitdedalo/master to GitHub's `nightly` branch, and on to GitHub's
 * `master` once GitHub ran every tier green on it (owner ruling 2026-12-28).
 *
 *   bun run push:nightly                     # land what is verified, push the new, wait, land it
 *   bun run push:nightly --dry-run           # say what it would do; push nothing
 *   bun run push:nightly --verified <sha>    # exit 0 iff GitHub's ci.yml AND db.yml are green on it
 *
 * GitHub never reaches the internal remote and holds no key to it: this program runs on
 * the owner's machine, which already has access to both. One night:
 *
 *   1. fetch both remotes; refuse when the histories diverged (nothing is ever forced);
 *   2. an earlier nightly GitHub finished green meanwhile lands on master first;
 *   3. push gitdedalo/master to `nightly`, from a throwaway worktree of that commit (the
 *      desk may be dirty or elsewhere): the pre-push hook gates it hermetic;
 *   4. wait for ci.yml and db.yml. Green: the same commit goes to GitHub's master. Red:
 *      master stays, and the run is named. The next night starts again from step 1.
 *
 * NOT A BYPASS: every push here goes through the pre-push hook, which asks GitHub itself
 * (`--verified`) before it lets a landing branch skip the full gate.
 *
 * Exit: 0 landed, or nothing to do · 1 refused, red, or still unfinished · 2 usage.
 */

import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FULL_GATE_WORKFLOWS } from './ci/image_release.ts';
import { gitScrubbedEnv } from './ci_local.ts';

/** `bun run` starts a package script in the checkout that holds package.json. */
const REPO_ROOT = process.cwd();
const REPOSITORY = 'dedalia-org/dedalo';
const SOURCE = 'gitdedalo';
const TARGET = 'github';
const POLL_MS = Number(process.env.DEDALO_NIGHTLY_POLL_MS ?? 300_000);
const WAIT_MS = Number(process.env.DEDALO_NIGHTLY_WAIT_MS ?? 6 * 3_600_000);

type Verdict = 'green' | 'red' | 'pending' | 'unreadable';

interface WorkflowRun {
	status: string;
	conclusion: string | null;
	html_url: string;
}

function say(message: string): void {
	console.log(`nightly: ${message}`);
}

class Refused extends Error {}

/** A command's stdout, or null when it failed. */
function output(argv: string[], cwd = REPO_ROOT): string | null {
	const done = Bun.spawnSync(argv, {
		cwd,
		env: gitScrubbedEnv(),
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'inherit',
	});
	return done.exitCode === 0 ? done.stdout.toString().trim() : null;
}

function git(args: string[]): string {
	const out = output(['git', ...args]);
	if (out === null) throw new Refused(`git ${args.join(' ')} failed`);
	return out;
}

/** The commit `remote`'s `branch` names now, fetched; null when the branch does not exist. */
function fetchTip(remote: string, branch: string): string | null {
	if (git(['ls-remote', '--heads', remote, `refs/heads/${branch}`]) === '') return null;
	git([
		'fetch',
		'--quiet',
		'--no-tags',
		remote,
		`+refs/heads/${branch}:refs/remotes/${remote}/${branch}`,
	]);
	return git(['rev-parse', '--verify', `refs/remotes/${remote}/${branch}^{commit}`]);
}

function contains(descendant: string, ancestor: string): boolean {
	return output(['git', 'merge-base', '--is-ancestor', ancestor, descendant]) !== null;
}

/** One workflow's verdict over its push runs of a commit: any success is green. Pure. */
function workflowVerdict(runs: WorkflowRun[]): Verdict {
	if (runs.some((run) => run.conclusion === 'success')) return 'green';
	if (runs.length === 0 || runs.some((run) => run.status !== 'completed')) return 'pending';
	return 'red';
}

function pushRuns(workflow: string, sha: string): WorkflowRun[] | null {
	const query = `head_sha=${sha}&event=push&per_page=100`;
	const out = output([
		'gh',
		'api',
		`repos/${REPOSITORY}/actions/workflows/${workflow}/runs?${query}`,
	]);
	if (out === null) return null;
	try {
		const runs = (JSON.parse(out) as { workflow_runs?: WorkflowRun[] }).workflow_runs;
		return Array.isArray(runs) ? runs : null;
	} catch {
		return null;
	}
}

/** What GitHub's full gate says of a commit; a red wins over what is still running. */
function githubVerdict(sha: string): Verdict {
	const seen = FULL_GATE_WORKFLOWS.map((workflow) => {
		const runs = pushRuns(workflow, sha);
		const verdict = runs === null ? 'unreadable' : workflowVerdict(runs);
		if (verdict === 'red') say(`${workflow} is RED: ${runs?.[0]?.html_url}`);
		return verdict;
	});
	for (const verdict of ['red', 'unreadable', 'pending'] as const)
		if (seen.includes(verdict)) return verdict;
	return 'green';
}

/** Lend the installed dependencies to `tree`, as a linked worktree's are (the hook does the same). */
function lendDependencies(tree: string): void {
	const listed = git(['ls-files', '--others', '--directory']).split('\n');
	for (const entry of listed.filter((path) => /(^|\/)node_modules\/?$/.test(path))) {
		const path = entry.replace(/\/$/, '');
		if (existsSync(join(tree, dirname(path))) && !existsSync(join(tree, path)))
			symlinkSync(join(REPO_ROOT, path), join(tree, path));
	}
}

/** Push `sha` to GitHub's `branch` through the pre-push hook, from a worktree of that commit. */
function pushCommit(sha: string, branch: string): void {
	const tree = mkdtempSync(join(tmpdir(), 'dedalo-nightly-'));
	try {
		git(['worktree', 'add', '--quiet', '--detach', tree, sha]);
		lendDependencies(tree);
		// Its output is the hook's whole report: into the log, never captured and lost.
		const pushed = Bun.spawnSync(['git', 'push', TARGET, `HEAD:refs/heads/${branch}`], {
			cwd: tree,
			env: gitScrubbedEnv(),
			stdin: 'ignore',
			stdout: 'inherit',
			stderr: 'inherit',
		});
		if (pushed.exitCode !== 0)
			throw new Refused(`the push of ${sha} to ${TARGET} ${branch} was refused`);
		say(`${TARGET} ${branch} is ${sha}`);
	} finally {
		output(['git', 'worktree', 'remove', '--force', tree]);
		rmSync(tree, { recursive: true, force: true });
		output(['git', 'worktree', 'prune']);
	}
}

/** GitHub's verdict once it has one, or the last answer when the wait ends. */
async function waitForVerdict(sha: string): Promise<Verdict> {
	const deadline = Date.now() + WAIT_MS;
	let verdict = githubVerdict(sha);
	while ((verdict === 'pending' || verdict === 'unreadable') && Date.now() < deadline) {
		await Bun.sleep(POLL_MS);
		verdict = githubVerdict(sha);
	}
	return verdict;
}

interface Tips {
	source: string;
	master: string;
	nightly: string | null;
}

function readTips(): Tips {
	const source = fetchTip(SOURCE, 'master');
	const master = fetchTip(TARGET, 'master');
	if (source === null || master === null) throw new Refused('a remote has no master branch');
	const nightly = fetchTip(TARGET, 'nightly');
	for (const [name, sha] of [
		['master', master],
		['nightly', nightly],
	] as const)
		if (sha !== null && !contains(source, sha))
			throw new Refused(
				`${TARGET} ${name} (${sha}) holds commits ${SOURCE}/master does not — bring them in first; nothing is forced`,
			);
	return { source, master, nightly };
}

/** An earlier nightly GitHub finished green since (a re-run, a long night): land it. */
function landEarlier(tips: Tips, dryRun: boolean): void {
	const { nightly, master, source } = tips;
	if (nightly === null || nightly === source || contains(master, nightly)) return;
	if (githubVerdict(nightly) !== 'green') return;
	say(`the earlier nightly ${nightly} is green on GitHub`);
	if (!dryRun) pushCommit(nightly, 'master');
}

async function nightly(dryRun: boolean): Promise<number> {
	const tips = readTips();
	landEarlier(tips, dryRun);
	if (tips.source === tips.master) {
		say(`nothing new: ${TARGET} master is already ${tips.master}`);
		return 0;
	}
	if (dryRun) {
		say(`would push ${tips.source} to ${TARGET} nightly, and to master once it is green there`);
		return 0;
	}
	if (tips.source !== tips.nightly) pushCommit(tips.source, 'nightly');
	const verdict = await waitForVerdict(tips.source);
	if (verdict !== 'green')
		throw new Refused(`GitHub is ${verdict} on ${tips.source}; ${TARGET} master did not move`);
	pushCommit(tips.source, 'master');
	return 0;
}

/** An unattended run that failed must be seen: a notice on the desk (macOS), the reason in the log. */
function announce(message: string): void {
	console.error(`nightly: ${message}`);
	if (process.stdout.isTTY || process.platform !== 'darwin') return;
	const script =
		'on run argv\ndisplay notification (item 1 of argv) with title "Dédalo nightly"\nend run';
	output(['osascript', '-e', script, message]);
}

async function main(args: string[]): Promise<number> {
	const [flag, sha] = args;
	if (flag === '--verified' && /^[0-9a-f]{40}$/.test(sha ?? '') && args.length === 2)
		return githubVerdict(sha as string) === 'green' ? 0 : 1;
	if (args.length > 1 || (flag !== undefined && flag !== '--dry-run')) {
		console.error('bun run push:nightly [--dry-run | --verified <sha>]');
		return 2;
	}
	try {
		return await nightly(flag === '--dry-run');
	} catch (error) {
		announce(error instanceof Error ? error.message : String(error));
		return 1;
	}
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
