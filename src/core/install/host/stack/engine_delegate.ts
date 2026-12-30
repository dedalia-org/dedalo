/**
 * stack_engine — THE ENGINE STEPS, INSIDE THE CONTAINER (terminal installer
 * phase 4, 2026-10-12): the host never runs an engine step itself. It starts
 * ONE child in the image this install verified, through the SAME headless
 * executor every route runs:
 *
 *     docker compose -f <stack> -f compose.override.yaml --env-file .dedalo.env \
 *         run --rm -T dedalo bun run scripts/install.ts \
 *         --request-stdin --execute --events-jsonl [--resume]
 *
 * Its request is ONE JSON object on stdin — the engine answers (the host's
 * minus the host-only keys, plus `engine_only`) AND the secrets (the root
 * password, the generated database password read back from .dedalo.env, the
 * services' passwords). Never `-e NAME=value` (an environment value shows in
 * `docker inspect` while the container runs — F5), never argv, never a bind
 * mount of a file the image's user cannot read (critique B10). The child keeps
 * its own plan and state in the `private` volume (/private/install).
 *
 * Its progress comes back as JSON lines and is relayed (the production
 * delegate's relay — no secret comes back: RCY-184). VERIFY asks the child
 * (`--status --json`, in a throw-away container); UNDO is the child's own
 * --abort (it refuses a sealed install unless the host attests the stack
 * never started serving — C3-11) — run first in the reverse order, its events
 * as JSON lines (its own closing sentence never leaks into the host's: C3-52).
 * Before the child runs, the image tag must still be the verified digest (A16).
 *
 * The child's container is NAMED (campaign 3 C3-29): an interrupted run
 * stops it (`docker stop`, so the child's own interrupt path runs, then
 * `docker rm -f` — a killed `compose run` client leaves its container
 * working), and a resume refuses while one of an earlier run is
 * still running.
 */

import { configCarried, engineStepsSummary, existingProject } from '../../existing_project.ts';
import { HOST_ONLY_ANSWER_KEYS, type InstallAnswers } from '../../install_plan.ts';
import {
	type ExecCommand,
	engineSecretKeys,
	type HostCtx,
	type HostPlanCtx,
	type HostStepDefinition,
} from '../contract.ts';
import { requestOf, succeeded } from '../execute.ts';
import { confirmFlags, probeText, ran } from '../production/common.ts';
import {
	abortRequest,
	childFailure,
	childReport,
	type EngineStatus,
	relay,
	stillNeeded,
} from '../production/engine_delegate.ts';
import {
	backupHandedOver,
	dropStagedBackup,
	PROJECT_ENGINE_TIMEOUT_MS,
	STAGED_BACKUP,
	stageBackup,
} from '../project_files.ts';
import { hostRefuse } from '../refuse.ts';
import { databasePassword, rememberNewVolumes, stackCreated } from './common.ts';
import { composeCommand, composeProbe, dockerCommand, dockerProbe } from './compose.ts';
import { stackFactsOf } from './facts.ts';
import { assertPinnedImage } from './image_verify.ts';
import { ENGINE_VOLUMES, PRIVATE_VOLUME } from './layout.ts';

/** The request schema of scripts/install.ts --request-stdin. */
const REQUEST_SCHEMA = 'dedalo.install.request/1';

/** The installer inside the image (its WORKDIR is the release tree). */
const CHILD = ['dedalo', 'bun', 'run', 'scripts/install.ts'] as const;

/** The engine child's answers: the host's minus the host-only keys (critique A14). */
export function stackEngineAnswers(ctx: HostPlanCtx): Partial<InstallAnswers> {
	const answers: Record<string, unknown> = { ...ctx.plan.answers };
	for (const key of HOST_ONLY_ANSWER_KEYS) delete answers[key];
	return {
		...answers,
		engine_only: true,
		// The copy in the private volume: no host path exists in the container (project_files.ts).
		...(backupHandedOver(ctx.plan.answers) ? { project_backup: STAGED } : {}),
	} as Partial<InstallAnswers>;
}

const STAGED = `/private/${STAGED_BACKUP}`;

/** One shell line in a throw-away engine container, over the private volume. */
function inPrivateVolume(
	ctx: HostPlanCtx,
	script: string,
	label: string,
	options: Partial<ExecCommand> = {},
): ExecCommand {
	return composeCommand(
		ctx,
		['run', '--rm', '-T', '--no-deps', 'dedalo', 'sh', '-c', script, STAGED],
		label,
		options,
	);
}

/** Copy the project's backup into the private volume ([]: none to copy). */
function stageCommands(ctx: HostPlanCtx): ExecCommand[] {
	if (!backupHandedOver(ctx.answers)) return [];
	return [
		inPrivateVolume(
			ctx,
			'umask 077; cat > "$0.part" && mv -f "$0.part" "$0"',
			"copy the project's backup into the private volume",
			{
				stdin: { file: ctx.answers.project_backup },
				timeoutMs: PROJECT_ENGINE_TIMEOUT_MS,
			},
		),
	];
}

function dropCommand(ctx: HostPlanCtx): ExecCommand {
	return inPrivateVolume(ctx, 'rm -f "$0" "$0.part"', 'remove the copy of the backup');
}

/** Every command of the step, in order: what the Review lists and the run executes. */
function stackEngineCommands(ctx: HostPlanCtx): ExecCommand[] {
	const staged = stageCommands(ctx);
	return [...staged, stackEngineCommand(ctx), ...(staged.length === 0 ? [] : [dropCommand(ctx)])];
}

/**
 * The engine child's container name (C3-29) — one per host, like the stack's
 * own volume names (layout.ts): one docker/trial stack per Docker host.
 */
export const ENGINE_CONTAINER = 'dedalo-install-engine';

/** The delegated run (fresh or resumed) — what the Review lists. */
export function stackEngineCommand(ctx: HostPlanCtx, resume = false): ExecCommand {
	return composeCommand(
		ctx,
		[
			'run',
			'--rm',
			'--name',
			ENGINE_CONTAINER,
			'-T',
			...CHILD,
			'--request-stdin',
			'--execute',
			'--events-jsonl',
			...(resume ? ['--resume'] : []),
		],
		`the engine steps (${engineStepsSummary(ctx.answers)}), inside the container`,
		{
			stdin: {
				// the plan's own (the database password is the generated one)
				secrets: engineSecretKeys(ctx.plan.answers),
				with: { schema: REQUEST_SCHEMA, answers: stackEngineAnswers(ctx) },
				...(configCarried(ctx.answers) ? { settings: true as const } : {}),
			},
			timeoutMs: existingProject(ctx.answers) ? PROJECT_ENGINE_TIMEOUT_MS : 6 * 3600 * 1000,
		},
	);
}

/** `--status --json` in a throw-away container (no dependency started). */
function statusProbe(ctx: HostPlanCtx): ExecCommand {
	return composeProbe(
		ctx,
		['run', '--rm', '-T', '--no-deps', ...CHILD, '--status', '--json'],
		'the engine record',
		{ timeoutMs: 300_000 },
	);
}

/** The child's record (null: it could not answer). */
export async function stackEngineStatus(ctx: HostCtx): Promise<EngineStatus | null> {
	const text = await probeText(ctx, statusProbe(ctx));
	try {
		return JSON.parse(text.trim().split('\n').at(-1) ?? '') as EngineStatus;
	} catch {
		return null;
	}
}

/** The context the child's request is built from: the generated database password joins the secrets. */
function withDatabasePassword(ctx: HostCtx): HostCtx {
	return { ...ctx, secrets: { ...ctx.secrets, db_password: databasePassword(ctx) } };
}

/** The relay's context: the child's private dir is the volume's, not a host path. */
function relayContext(ctx: HostCtx): HostCtx {
	return { ...ctx, paths: { ...ctx.paths, privateDir: `/private (volume ${PRIVATE_VOLUME})` } };
}

/**
 * Run one child command with its events relayed; when it fails, refuse with
 * `<what>: <the child's own reason> — <consequence>` (campaign 3e F4).
 */
async function runChild(
	ctx: HostCtx,
	command: ExecCommand,
	what: string,
	consequence: string,
): Promise<void> {
	const relayed = relayContext(ctx);
	// A signal death names the container (campaign 3f F1: `docker kill` read as compose chatter).
	const report = childReport('the engine container');
	const result = await ctx.runner.run({
		...requestOf(command, withDatabasePassword(ctx)),
		onStdoutLine: (line) => relay(relayed, line, report),
	});
	if (!succeeded(command, result))
		hostRefuse('install.step_failed', childFailure(what, consequence, report, result));
}

/** The id of the RUNNING engine container ('' when none). */
async function liveEngineContainer(ctx: HostCtx): Promise<string> {
	const filter = `name=^/?${ENGINE_CONTAINER}$`;
	const text = await probeText(
		ctx,
		dockerProbe(ctx, ['ps', '-q', '--filter', filter], 'a running engine container'),
	);
	return text.trim();
}

/** Refuse while the engine container of an earlier run still works (C3-29). */
async function refuseLiveContainer(ctx: HostCtx): Promise<void> {
	const id = await liveEngineContainer(ctx);
	if (id === '') return;
	hostRefuse(
		'install.state_conflict',
		`the engine steps of an earlier run are still running (container ${ENGINE_CONTAINER}, ${id}) — wait for them to end (or docker stop ${ENGINE_CONTAINER}), then --resume`,
	);
}

/**
 * Seconds the engine child gets to stop itself on an interrupt: its own
 * SIGTERM path ends its seed restore's database session, stops its psql
 * children and releases its locks (executor.ts interrupted) — measured at
 * ~100–250 ms (campaign 3e). Only a child that hangs makes Ctrl-C wait this long.
 */
export const ENGINE_STOP_GRACE_SECONDS = 15;

/**
 * Stop the engine child's container (an interrupted run — C3-29): `docker
 * stop` FIRST, so the child's own interrupt path runs (campaign 3e F5: a bare
 * `rm -f` SIGKILLed it mid-COPY, and its restore's session outlived the
 * container's network on the server for hours), then `rm -f` for whatever is
 * left (`compose run --rm` usually removed it already).
 *
 * The child's LAST WORDS (campaign 3f F2): the Ctrl-C ends the `compose run`
 * client at once — it does not wait for, nor relay, its container — so what
 * the child says while it stops ("ended the seed restore's database session")
 * reached nobody. `docker logs --follow` from this moment, started before the
 * stop, relays it (the host keeps it for its ✖ block); it ends when the
 * container does.
 */
async function removeEngineContainer(ctx: HostCtx): Promise<void> {
	const since = (ctx.now() / 1000).toFixed(3);
	const bound = (ENGINE_STOP_GRACE_SECONDS + 30) * 1000;
	const lastWords = ctx.runner
		.run({
			...requestOf(
				dockerProbe(
					ctx,
					['logs', '--follow', '--since', since, ENGINE_CONTAINER],
					"the engine container's last lines",
					{ timeoutMs: bound },
				),
				ctx,
			),
			onStdoutLine: (line) => relay(relayContext(ctx), line, childReport()),
		})
		.catch(() => null);
	const stop = dockerCommand(
		ctx,
		['stop', '--time', String(ENGINE_STOP_GRACE_SECONDS), ENGINE_CONTAINER],
		'let the engine container stop itself',
		{ okExit: [0, 1], timeoutMs: bound },
	);
	await ctx.runner.run(requestOf(stop, ctx));
	await lastWords;
	await ctx.runner.run(
		requestOf(
			dockerCommand(ctx, ['rm', '-f', ENGINE_CONTAINER], 'stop the engine container', {
				okExit: [0, 1],
			}),
			ctx,
		),
	);
}

async function runStackEngine(ctx: HostCtx) {
	await assertPinnedImage(ctx);
	await refuseLiveContainer(ctx);
	const status = await stackEngineStatus(ctx);
	if (status?.outcome === 'complete') {
		await dropStagedBackup(ctx, dropCommand(ctx));
		return ran('engine install already complete');
	}
	const resumed = status?.exists === true;
	await stageBackup(ctx, { stage: stageCommands(ctx), drop: dropCommand(ctx) }, status);
	await runChild(
		ctx,
		stackEngineCommand(ctx, resumed),
		'the engine steps failed',
		`their record is in /private/install (volume ${PRIVATE_VOLUME}); the host install resumes them`,
	);
	await dropStagedBackup(ctx, dropCommand(ctx));
	return ran('engine steps complete');
}

/** The child's own --abort (it refuses a sealed install). */
async function undoStackEngine(ctx: HostCtx): Promise<string> {
	const status = await stackEngineStatus(ctx);
	if (status === null || !status.exists) {
		await dropStagedBackup(ctx, dropCommand(ctx));
		return 'no engine record';
	}
	const command = composeCommand(
		ctx,
		[
			'run',
			'--rm',
			'--name',
			ENGINE_CONTAINER,
			'-T',
			...CHILD,
			'--abort',
			// The OPERATOR's confirmation, never the plan's name: the child's own gate decides.
			...confirmFlags(ctx),
			'--request-stdin',
			'--events-jsonl',
		],
		'undo the engine steps (its own --abort)',
		{
			stdin: {
				secrets: ['db_password'],
				with: abortRequest(stackEngineAnswers(ctx), ctx.created.served),
				...(configCarried(ctx.answers) ? { settings: true as const } : {}),
			},
			timeoutMs: 3600 * 1000,
		},
	);
	await runChild(
		ctx,
		command,
		'the engine child refused its --abort',
		'nothing before it was undone',
	);
	await dropStagedBackup(ctx, dropCommand(ctx));
	return 'engine steps undone';
}

export const stack_engine: HostStepDefinition = {
	id: 'stack_engine',
	privilege: 'operator',
	kind: 'action',
	needs: ['root_password', 'mysql_password', 'smtp_pass', 'v6_information', 'v6_info_key'],
	label: (plan) => `the engine steps (${engineStepsSummary(plan.answers)}), inside the container`,
	commands: stackEngineCommands,
	neverAdopt: ({ answers }) => backupHandedOver(answers),
	verify: async (ctx) => {
		const status = await stackEngineStatus(ctx);
		return status?.outcome === 'complete'
			? { ok: true, detail: 'the engine record is complete' }
			: { ok: false, detail: `the engine record is ${status?.outcome ?? 'not readable'}` };
	},
	run: runStackEngine,
	intent: (ctx) => {
		ctx.created.engine_run_dir = `/private/install (volume ${PRIVATE_VOLUME})`;
		rememberNewVolumes(ctx, ENGINE_VOLUMES, stackFactsOf(ctx).volumes);
		stackCreated(ctx);
	},
	undo: undoStackEngine,
	onInterrupt: removeEngineContainer,
	secretsStillNeeded: async (ctx) => stillNeeded(await stackEngineStatus(ctx)),
};
