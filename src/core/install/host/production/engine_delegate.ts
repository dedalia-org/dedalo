/**
 * host_engine — THE ENGINE STEPS, DELEGATED (terminal installer phase 4,
 * 2026-10-12): the root process never runs an engine step itself (it would
 * freeze the engine configuration for the wrong private dir and run psql as
 * root). It starts ONE child, AS THE SERVICE USER (with the service group),
 * in the instance's own release tree:
 *
 *     runuser -u <service user> -g <service group> -- /opt/dedalo/bun/<pin>/bun \
 *         run scripts/install.ts --request-stdin --execute --events-jsonl [--resume]
 *
 * — the SAME headless executor (executor.ts) every route runs, with its own
 * plan and state under <install folder>/private/install/. Its request is ONE
 * JSON object on stdin: the engine answers (the host answers minus the
 * host-only keys, plus `engine_only`, the OS row's PostgreSQL binaries and the
 * NORMALIZED database role — the service user: the child has no service_user
 * to derive it from, critique B3) AND the secrets — never argv, never a file
 * root writes into a directory the instance owns (critique B10/A5).
 *
 * Its progress comes back as JSON lines (--events-jsonl): each log line and
 * step event is relayed, redacted. No secret comes back: the child mints none
 * (RCY-184 retired the DEDALO_SALT_STRING it once generated and the host showed
 * once — no v7 code reads that key).
 *
 * The child DIES WITH THE INSTALLER (C3-29): `setpriv --pdeathsig KILL` at
 * both ends of the runuser chain (execute.ts) — and a resume refuses while
 * the child of an earlier run still holds its own install lock (`--status`
 * names a live holder).
 *
 * The engine checks the backup directory the instance's units write to
 * (DEDALO_BACKUP_DIR = <backup dir>/db — C3-55), never a second one under
 * its private dir.
 *
 * VERIFY asks the child itself (`--status --json`, as the instance user):
 * done = its record says `complete`. UNDO is the child's own --abort — run
 * first in the reverse order. It refuses a sealed install unless the host
 * attests the instance never served (`unserved` in its request: the step that
 * first starts it as a server never started — C3-11); even then the child
 * refuses when its database changed since it sealed.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isObjectLike } from '../../../concepts/guards.ts';
import { emit } from '../../../log/emit.ts';
import { configCarried, engineStepsSummary, existingProject } from '../../existing_project.ts';
import { HOST_ONLY_ANSWER_KEYS, type InstallAnswers } from '../../install_plan.ts';
import { type SecretKey, STATE_FILE } from '../../run_files_core.ts';
import {
	type ExecCommand,
	engineSecretKeys,
	type HostCtx,
	type HostPlanCtx,
	type HostStepDefinition,
} from '../contract.ts';
import { requestOf, succeeded } from '../execute.ts';
import {
	backupHandedOver,
	dropStagedBackup,
	PROJECT_ENGINE_TIMEOUT_MS,
	STAGED_BACKUP,
	stageBackup,
} from '../project_files.ts';
import { hostRefuse } from '../refuse.ts';
import { confirmFlags, exec, probeAnswer, ran } from './common.ts';

const stagedPath = (ctx: HostPlanCtx): string => `${ctx.paths.privateDir}/${STAGED_BACKUP}`;

/** Copy the project's backup into the instance's private folder, as its user ([]: none to copy). */
function stageCommands(ctx: HostPlanCtx): ExecCommand[] {
	if (!backupHandedOver(ctx.answers)) return [];
	const path = stagedPath(ctx);
	const part = `${path}.part`;
	return [
		// Made closed first: the copy holds every record of the project.
		exec(ctx, 'install', ['-m', '600', '/dev/null', part], 'make the copy, closed to others', {
			as: 'instance',
		}),
		exec(
			ctx,
			'dd',
			[`of=${part}`, 'bs=1M', 'conv=notrunc', 'status=none'],
			"copy the project's backup in",
			{
				as: 'instance',
				stdin: { file: ctx.answers.project_backup },
				timeoutMs: PROJECT_ENGINE_TIMEOUT_MS,
			},
		),
		exec(ctx, 'mv', ['-f', '--', part, path], 'give the copy its name', { as: 'instance' }),
	];
}

function dropCommand(ctx: HostPlanCtx): ExecCommand {
	const path = stagedPath(ctx);
	return exec(ctx, 'rm', ['-f', '--', path, `${path}.part`], 'remove the copy of the backup', {
		as: 'instance',
	});
}

/** Every command of the step, in order: what the Review lists and the run executes. */
function engineCommands(ctx: HostPlanCtx): ExecCommand[] {
	const staged = stageCommands(ctx);
	return [...staged, engineCommand(ctx), ...(staged.length === 0 ? [] : [dropCommand(ctx)])];
}

/**
 * The engine child's answers: the host's minus the host-only keys (critique
 * A14) — with the role the HOST normalized (= the service user on a created
 * database): the child never re-derives it (critique B3).
 */
export function engineAnswers(ctx: HostPlanCtx): Partial<InstallAnswers> {
	const answers: Record<string, unknown> = { ...ctx.plan.answers };
	for (const key of HOST_ONLY_ANSWER_KEYS) delete answers[key];
	return {
		...answers,
		db_username: ctx.answers.db_username,
		engine_only: true,
		pg_bin_path: ctx.row.pgBinDir,
		// The units' backup dir: the engine writes DEDALO_BACKUP_DIR=<it>/db (C3-55).
		backup_dir: ctx.answers.backup_dir,
		// The child's own copy: the operator's folder may be closed to it (project_files.ts).
		...(backupHandedOver(ctx.answers) ? { project_backup: stagedPath(ctx) } : {}),
	} as Partial<InstallAnswers>;
}

/** The child's argv (run as the instance, in its tree). */
function childCommand(
	ctx: HostPlanCtx,
	extra: readonly string[],
	options: Partial<ExecCommand>,
): ExecCommand {
	return {
		kind: 'exec',
		argv: [ctx.paths.bun, 'run', `${ctx.paths.tree}/scripts/install.ts`, ...extra],
		as: 'instance',
		label: 'the engine steps, as the instance user',
		mutates: true,
		cwd: ctx.paths.tree,
		// The backups the units write (C3-55): the engine checks that directory, not <private>/backups.
		env: { HOME: ctx.paths.instanceDir, DEDALO_BACKUP_DIR: `${ctx.paths.backupDir}/db` },
		timeoutMs: 6 * 3600 * 1000,
		...options,
	};
}

/** The delegated run (fresh or resumed) — what the Review lists. */
export function engineCommand(ctx: HostPlanCtx, resume = false): ExecCommand {
	return childCommand(
		ctx,
		['--request-stdin', '--execute', '--events-jsonl', ...(resume ? ['--resume'] : [])],
		{
			stdin: {
				secrets: engineSecretKeys(ctx.plan.answers),
				with: { schema: 'dedalo.install.request/1', answers: engineAnswers(ctx) },
				...(configCarried(ctx.answers) ? { settings: true as const } : {}),
			},
			pdeathsig: true,
			...(existingProject(ctx.answers) ? { timeoutMs: PROJECT_ENGINE_TIMEOUT_MS } : {}),
		},
	);
}

/** The child's record, as `--status --json` answers it. */
export interface EngineStatus {
	exists: boolean;
	outcome: 'in_progress' | 'complete' | 'aborted' | null;
	failed_step: string | null;
	/** The secrets a resume of the child still needs (C3-51); absent from an older child. */
	needs?: string[];
	/** A LIVE process holding the child's install lock (C3-29), or null. */
	running?: { pid: number; started_at: string } | null;
	/** The project's backup is in the database already: its copy is not needed again. */
	restored?: boolean;
}

/** Ask the child for its record (null: it could not answer). */
export async function engineStatus(ctx: HostCtx): Promise<EngineStatus | null> {
	const command = childCommand(ctx, ['--status', '--json'], {
		mutates: false,
		label: 'the engine record',
		timeoutMs: 120_000,
	});
	return statusIn(await probeAnswer(ctx, command));
}

/** The live process a status names, or null. */
function runningIn(value: unknown): EngineStatus['running'] {
	if (!isObjectLike(value) || typeof value.pid !== 'number') return null;
	return { pid: value.pid, started_at: String(value.started_at) };
}

const OUTCOMES = ['in_progress', 'complete', 'aborted'] as const;

/** The record in a child's answer (null: none that can be read — it always says `exists`). */
export function statusIn(answer: unknown): EngineStatus | null {
	if (!isObjectLike(answer) || typeof answer.exists !== 'boolean') return null;
	const { needs } = answer;
	return {
		exists: answer.exists,
		outcome: OUTCOMES.find((outcome) => outcome === answer.outcome) ?? null,
		failed_step: typeof answer.failed_step === 'string' ? answer.failed_step : null,
		...(Array.isArray(needs) ? { needs: needs.map(String) } : {}),
		running: runningIn(answer.running),
		restored: answer.restored === true,
	};
}

/**
 * The record a run or an abort acts on. A child that cannot answer is not a child
 * without a record: when its state file is there, acting as if it were not would start
 * the engine steps again, or leave them out of an abort.
 */
async function knownStatus(ctx: HostCtx): Promise<EngineStatus | null> {
	const status = await engineStatus(ctx);
	const file = join(ctx.paths.privateDir, 'install', STATE_FILE);
	if (status === null && existsSync(ctx.fs.real(file))) {
		hostRefuse(
			'install.state_conflict',
			`the engine steps have a record (${file}) but could not say what it holds — nothing was changed. Ask it as the instance user: ${ctx.paths.bun} run ${ctx.paths.tree}/scripts/install.ts --status --json`,
		);
	}
	return status;
}

/** One event of the child's stream (--events-jsonl). */
interface ChildEvent {
	event?: string;
	line?: string;
	step?: string;
	phase?: string;
	label?: string;
	/** `outcome`: the child's refusal/failure sentence (redacted by the child), or null. */
	message?: string | null;
}

/**
 * What the child SAID about how it ended (campaign 3e F4): its `outcome`
 * event's sentence — a refusal such as "a seed restore … is still running" is
 * printed nowhere else, so the host's ✖ block must carry it. `who` names the
 * child in a signal-death sentence (campaign 3f F1): the instance's process,
 * or the docker route's container.
 */
export interface ChildReport {
	message: string | null;
	who: string;
}

/** A fresh, empty report for one child run. */
export function childReport(who = 'the engine child'): ChildReport {
	return { message: null, who };
}

/** The longest child reason quoted into a ✖ line. */
const REASON_MAX = 400;

/**
 * Lines a child's stderr carries that are NEVER a reason (campaign 3f F1: a
 * `docker kill -s KILL` of the engine container was reported as "Container
 * dedalo-install-engine Created"): Docker Compose's progress chatter and
 * runuser's own words when it ends its child on a signal.
 */
const NOT_A_REASON: readonly RegExp[] = [
	/^(Container|Network|Volume|Image)\s+\S+\s+(Creating|Created|Recreate|Recreated|Starting|Started|Stopping|Stopped|Removing|Removed|Running|Waiting|Healthy|Exited|Pulling|Pulled|Building|Built)$/,
	/^\[\+\]\s/,
	/^Session terminated, killing shell/,
	/^\.\.\.\s*killed\.?$/,
];

/** A child's stderr without its progress chatter. */
function reasonLines(stderr: string): string[] {
	return stderr
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '' && !NOT_A_REASON.some((pattern) => pattern.test(line)));
}

/** The last stderr line that can be a reason ('' when none). */
function stderrReason(stderr: string): string {
	return reasonLines(stderr).at(-1) ?? '';
}

/** The most lines of a failed child's stderr handed on (its last ones: the error is there). */
const CHILD_STDERR_LINES = 200;

/**
 * Hand a FAILED child's stderr to this process's own (RDA-320): the child logs the
 * error whole there and its sentence says "the full error is on stderr" — a pipe
 * only this process reads (the docker route's container is gone with it). Already
 * redacted by the runner, and again by the run's sink; nothing said, nothing printed.
 */
function tellChildStderr(who: string, stderr: string): void {
	const lines = reasonLines(stderr).slice(-CHILD_STDERR_LINES);
	for (const said of stderrPieces(lines)) {
		emit({
			severity: 'error',
			subsystem: 'install',
			event: 'child_stderr',
			fields: { who },
			error: said,
		});
	}
}

/** The longest text one log record keeps whole (the logger cuts an error at 8192). */
const STDERR_PIECE_CHARS = 8000;

/** The lines, in order, as texts no log record cuts: the reason is at the end. */
function stderrPieces(lines: readonly string[]): string[] {
	const pieces: string[] = [];
	let piece = '';
	for (const line of lines.flatMap(cutLine)) {
		if (piece.length + line.length + 1 > STDERR_PIECE_CHARS) {
			pieces.push(piece);
			piece = '';
		}
		piece += piece === '' ? line : `\n${line}`;
	}
	return piece === '' ? pieces : [...pieces, piece];
}

/** A line longer than one piece, cut into several. */
function cutLine(line: string): string[] {
	const parts: string[] = [];
	for (let at = 0; at < line.length; at += STDERR_PIECE_CHARS)
		parts.push(line.slice(at, at + STDERR_PIECE_CHARS));
	return parts;
}

/** Linux signal numbers (the hosts this installer supports). */
const SIGNAL_NAMES: Readonly<Record<number, string>> = Object.freeze({
	1: 'SIGHUP',
	2: 'SIGINT',
	3: 'SIGQUIT',
	6: 'SIGABRT',
	9: 'SIGKILL',
	11: 'SIGSEGV',
	13: 'SIGPIPE',
	15: 'SIGTERM',
});

/**
 * A death by signal, in words (exit 128+N — a shell's, runuser's and
 * `compose run`'s spelling of it), or null for an ordinary exit. SIGKILL says
 * who sends one: the kernel out of memory, or a kill.
 */
export function signalDeath(who: string, exitCode: number): string | null {
	const signal = exitCode - 128;
	if (signal < 1 || signal > 64) return null;
	const name = SIGNAL_NAMES[signal] ?? `signal ${signal}`;
	const cause = signal === 9 ? ' — out of memory, or a kill' : '';
	return `${who} was killed by ${name}${cause}`;
}

/**
 * Why the child failed, in its own words: its outcome sentence; else a death
 * by signal, named; else the last line of its stderr that is not progress
 * chatter (a crash, a compose/docker error — already redacted by the runner);
 * else null.
 */
function childReason(report: ChildReport, exitCode: number, stderr: string): string | null {
	const said = report.message?.trim() ?? '';
	const reason = said !== '' ? said : (signalDeath(report.who, exitCode) ?? stderrReason(stderr));
	if (reason === '') return null;
	return reason.length > REASON_MAX ? `${reason.slice(0, REASON_MAX)}…` : reason;
}

/**
 * The host's ✖ sentence for a failed child: `<what>: <the child's reason> —
 * <consequence> (exit N)`. Never "see above": the reason is quoted here, or the
 * sentence says the child gave none. The child's whole stderr goes to this process's
 * (tellChildStderr).
 */
export function childFailure(
	what: string,
	consequence: string,
	report: ChildReport,
	result: { exitCode: number; stderr: string },
): string {
	tellChildStderr(report.who, result.stderr);
	const reason = childReason(report, result.exitCode, result.stderr);
	const said = reason === null ? ' (the engine child gave no reason)' : `: ${reason}`;
	return `${what}${said} — ${consequence} (exit ${result.exitCode})`;
}

/**
 * The events the host relays. Any other is DROPPED, never printed: an older
 * child's `show_once` (the retired salt line — RCY-184) included.
 */
const RELAY: Readonly<Record<string, (ctx: HostCtx, event: ChildEvent) => void>> = Object.freeze({
	warn: (ctx: HostCtx, event: ChildEvent) => ctx.warn(`    ${event.line ?? ''}`),
	log: (ctx: HostCtx, event: ChildEvent) => ctx.say(`    ${event.line ?? ''}`),
	step: (ctx: HostCtx, event: ChildEvent) =>
		ctx.say(`    engine ${event.phase ?? ''}: ${event.label ?? event.step ?? ''}`),
});

/**
 * One JSON line of the child's event stream, relayed (never stored) — the
 * docker delegate's too. Its `outcome` sentence goes to `report` (the host's ✖
 * block quotes it), never to the transcript as a line of its own.
 */
export function relay(ctx: HostCtx, line: string, report?: ChildReport): void {
	let event: ChildEvent;
	try {
		event = JSON.parse(line) as ChildEvent;
	} catch {
		ctx.say(`    ${line}`);
		return;
	}
	if (event.event === 'outcome') {
		if (report !== undefined) report.message = event.message ?? null;
		return;
	}
	RELAY[event.event ?? '']?.(ctx, event);
}

/**
 * Refuse while the child of an earlier run still works (C3-29): its own
 * install lock is held by a live process — a second child would race it.
 */
export function refuseLiveChild(status: EngineStatus | null, where: string): void {
	const running = status?.running ?? null;
	if (running === null) return;
	hostRefuse(
		'install.state_conflict',
		`the engine steps of an earlier run are still running (pid ${running.pid}${where}, since ${running.started_at}) — wait for them to end (or stop that process), then --resume`,
	);
}

async function runEngine(ctx: HostCtx) {
	const status = await knownStatus(ctx);
	refuseLiveChild(status, ` as ${ctx.paths.user}`);
	if (status?.outcome === 'complete') {
		await dropStagedBackup(ctx, dropCommand(ctx));
		return ran('engine install already complete');
	}
	const resumed = status?.exists === true;
	await stageBackup(ctx, { stage: stageCommands(ctx), drop: dropCommand(ctx) }, status);
	const command = engineCommand(ctx, resumed);
	const report = childReport();
	const result = await ctx.runner.run({
		...requestOf(command, ctx),
		onStdoutLine: (line) => relay(ctx, line, report),
	});
	if (!succeeded(command, result)) {
		hostRefuse(
			'install.step_failed',
			childFailure(
				'the engine steps failed',
				`their record is in ${ctx.paths.privateDir}/install; the host install resumes them`,
				report,
				result,
			),
		);
	}
	await dropStagedBackup(ctx, dropCommand(ctx));
	return ran('engine steps complete');
}

/**
 * The child's request on an abort: answers, and — when the instance never
 * served — the host's attestation (C3-11). The child still proves it.
 */
export function abortRequest(
	answers: Partial<InstallAnswers>,
	served: boolean,
): Readonly<Record<string, unknown>> {
	return {
		schema: 'dedalo.install.request/1',
		answers,
		...(served ? {} : { unserved: true }),
	};
}

/** The child's own --abort (events as JSON lines: no sentence of its own leaks into the host's). */
async function undoEngine(ctx: HostCtx): Promise<string> {
	const status = await knownStatus(ctx);
	if (status === null || !status.exists) {
		await dropStagedBackup(ctx, dropCommand(ctx));
		return 'no engine record';
	}
	refuseLiveChild(status, ` as ${ctx.paths.user}`);
	const command = childCommand(
		ctx,
		// The OPERATOR's confirmation, never the plan's name: the child's own gate decides.
		['--abort', ...confirmFlags(ctx), '--request-stdin', '--events-jsonl'],
		{
			label: 'undo the engine steps (its own --abort)',
			stdin: {
				secrets: ['db_password'],
				with: abortRequest(engineAnswers(ctx), ctx.created.served),
				// Its configuration does not start without them until they are in its .env.
				...(configCarried(ctx.answers) ? { settings: true as const } : {}),
			},
			pdeathsig: true,
		},
	);
	const report = childReport();
	const result = await ctx.runner.run({
		...requestOf(command, ctx),
		onStdoutLine: (line) => relay(ctx, line, report),
	});
	if (!succeeded(command, result)) {
		hostRefuse(
			'install.state_conflict',
			childFailure(
				'the engine child refused its --abort',
				'nothing before it was undone',
				report,
				result,
			),
		);
	}
	await dropStagedBackup(ctx, dropCommand(ctx));
	return 'engine steps undone';
}

/** Which of the engine secrets the child still needs (null: it cannot say — C3-51). */
export function stillNeeded(status: EngineStatus | null): SecretKey[] | null {
	if (status === null || !status.exists) return null;
	if (status.outcome === 'complete') return [];
	return Array.isArray(status.needs) ? (status.needs as SecretKey[]) : null;
}

export const host_engine: HostStepDefinition = {
	id: 'host_engine',
	privilege: 'root',
	kind: 'action',
	needs: [
		'root_password',
		'mysql_password',
		'smtp_pass',
		'db_password',
		'v6_information',
		'v6_info_key',
	],
	label: (plan) => `the engine steps (${engineStepsSummary(plan.answers)}), as the instance user`,
	commands: engineCommands,
	// Run again when it was cut short: a finished engine answers so, and its copy of the backup goes.
	neverAdopt: ({ answers }) => backupHandedOver(answers),
	verify: async (ctx) => {
		const status = await engineStatus(ctx);
		return status?.outcome === 'complete'
			? { ok: true, detail: 'the engine record is complete' }
			: { ok: false, detail: `the engine record is ${status?.outcome ?? 'not readable'}` };
	},
	run: runEngine,
	intent: (ctx) => {
		ctx.created.engine_run_dir = ctx.paths.privateDir;
	},
	undo: undoEngine,
	secretsStillNeeded: async (ctx) => stillNeeded(await engineStatus(ctx)),
};
