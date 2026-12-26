/**
 * THE STACK'S CONTAINERS AND VOLUMES AN --abort TAKES AWAY, MEASURED (RDA-1752).
 *
 * `docker volume rm` and `compose down` exit 1 both for "nothing there" (a repeated
 * abort: fine) and for "still in use" (nothing removed). The exit code alone cannot
 * tell them apart, so what is LEFT is asked afterwards: a leftover refuses the step,
 * and the install record, `.dedalo.env` (the only copy of the database password) and
 * the volume's entry in the record stay, so --abort can be run again.
 */

import type { ExecCommand, HostCtx } from '../contract.ts';
import { failedSentence, runExec } from '../execute.ts';
import { hostRefuse } from '../refuse.ts';
import type { RunResult } from '../runner.ts';
import { stackCreated } from './common.ts';
import { composeCommand, dockerCommand, dockerProbe } from './compose.ts';
import { STACK_PROJECT } from './layout.ts';

/** Why a command that may exit 1 did, for the refusal ('' when it answered 0). */
function whyOf(command: ExecCommand, result: RunResult | null): string {
	return result === null || result.exitCode === 0 ? '' : ` — ${failedSentence(command, result)}`;
}

/** The non-empty lines of a read-only docker listing (a listing that fails refuses the step). */
async function listed(ctx: HostCtx, args: readonly string[], label: string): Promise<string[]> {
	const probe = dockerProbe(ctx, args, label);
	const result = await runExec(probe, ctx);
	return (result?.stdout ?? '')
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '');
}

/** The stack's containers down (volumes kept); refused while one is still there. */
export async function stackDown(ctx: HostCtx): Promise<void> {
	const down = composeCommand(
		ctx,
		['down', '--remove-orphans'],
		'stop and remove the stack containers',
		{ okExit: [0, 1] },
	);
	const result = await runExec(down, ctx);
	if (result?.exitCode === 0) return;
	const label = `label=com.docker.compose.project=${STACK_PROJECT}`;
	const left = await listed(
		ctx,
		['ps', '--all', '--filter', label, '--format', '{{.Names}}'],
		"list the stack's containers",
	);
	if (left.length === 0) return;
	hostRefuse(
		'install.step_failed',
		`the stack's containers are still there (${left.join(', ')})${whyOf(down, result)}; nothing more was undone: remove them with docker rm -f ${left.join(' ')}, then run --abort again`,
	);
}

/**
 * Remove `names`, volumes this install created, and drop from the record the ones that are
 * gone (one already absent counts as removed). One still there refuses the step.
 */
export async function removeVolumes(
	ctx: HostCtx,
	names: readonly string[],
	label: string,
): Promise<void> {
	if (names.length === 0) return;
	const remove = dockerCommand(ctx, ['volume', 'rm', ...names], label, { okExit: [0, 1] });
	const result = await runExec(remove, ctx);
	const now = await listed(ctx, ['volume', 'ls', '--format', '{{.Name}}'], "list Docker's volumes");
	const left = names.filter((name) => now.includes(name));
	const created = stackCreated(ctx);
	created.volumes = created.volumes.filter((name) => !names.includes(name) || left.includes(name));
	if (left.length === 0) return;
	hostRefuse(
		'install.step_failed',
		`docker did not remove ${left.length === 1 ? 'the volume' : 'the volumes'} ${left.join(', ')}${whyOf(remove, result)}; the install record and its files are kept: a container still uses it (docker ps --all --filter volume=${left[0]} names it) — remove that container, then run --abort again`,
	);
}
