/**
 * THE ONE STEP LOOP (terminal installer phase 4, 2026-10-12) — the resumable
 * loop both executors drive: the ENGINE executor (executor.ts — the engine
 * steps, its database claim) and the HOST executor (host/host_executor.ts —
 * the production/docker host steps, in the root or operator process). One
 * implementation of the rules, so a host step resumes exactly as an engine
 * step does:
 *
 *  - recorded `done`: a step with a verify must still verify (else DRIFT — the
 *    install was changed outside the installer — refused); one without a verify
 *    is skipped. A RESTARTABLE step (a service it started and that stopped
 *    since: campaign 3 C3-8/C3-10) whose verify fails is run again instead;
 *    a PROBE after a step that ran again in this run is run again in full,
 *    never only verified (it measured what that step has since redone);
 *  - recorded `running`/`failed`: a verify that passes means the work landed
 *    before the checkpoint — ADOPTED (marked done, skipped), unless the step is
 *    `neverAdopt`; otherwise it runs again;
 *  - pending: intent → run → created → verify → done, checkpointed around it.
 *
 * The loop knows nothing of WHAT a step does: the driver's `perform` runs it
 * (the engine's step table with its accept/details; a host step's commands)
 * and answers its message and warnings, or throws the refusal.
 *
 * CONFIG-FREE: imports the run-file core, the plan's step ids and the event
 * types only — the host executor's root process loads it (the privilege gate).
 * Also here, shared by both executors: the fault seam (DEDALO_INSTALL_FAULT),
 * the event emitter, the console redaction and the children stop.
 */

import type { Subprocess } from 'bun';
import { processEnvValue } from '../../config/env.ts';
import { renderEvent } from '../log/emit.ts';
import { type LogEvent, type LogRecord, setLogSink } from '../log/sink.ts';
import { existingProject } from './existing_project.ts';
import { hostRefuse } from './host/refuse.ts';
import { ALL_STEP_IDS, type StepId } from './install_plan.ts';
import type { RunIo, StepPhase } from './run_events.ts';
import {
	type InstallState,
	type PlanFile,
	pendingStep,
	redactSecrets,
	type StepRecord,
} from './run_files_core.ts';

/** A step's verdict on whether its work landed. */
export interface VerifyResult {
	ok: boolean;
	detail: string;
	/** The outcome is present but CONTRADICTS the plan (e.g. another root password): refuse, never re-run. */
	conflict?: boolean;
}

/** What the loop needs of a step definition (both tables' rows satisfy it). */
export interface LoopStep {
	label(plan: PlanFile): string;
	/** The step whose verified outcome proves this one (staged files consumed by an import). */
	readonly consumedBy?: string;
	readonly neverAdopt?: true | ((plan: PlanFile) => boolean);
	/** Recorded done but its outcome gone: run again, never refused as drift (contract.ts). */
	readonly restartable?: true;
	/** A probe measures what the steps before it left (both tables' rows carry it). */
	readonly kind?: 'probe' | 'action';
}

/**
 * THE ONE "START AGAIN" ADVICE (campaign 3 C3-8/C3-10): --abort is never
 * offered without its data consequence — on an install that has not served it
 * deletes the database this install created; on one that has, it keeps it.
 */
const ABORT_AND_START_AGAIN =
	'or undo the install with --abort and start again — that DELETES the database this install created (an instance that has already served keeps its database: --abort never removes a live one)';

/** The same advice for `answers`: an existing project's database is never deleted (existing_project.ts). */
export function startAgainAdvice(answers: { readonly project?: unknown }): string {
	return existingProject(answers)
		? "or undo the install with --abort and start again — the project's database is never deleted"
		: ABORT_AND_START_AGAIN;
}

/**
 * What a resume of an install that was ALREADY complete says at its end —
 * both executors (campaign 3b N7: the docs promised it, only the engine
 * printed it, and "every step verified" overstated a loop that re-checks the
 * steps that HAVE a check). installer_reference.md quotes it verbatim.
 */
export const ALREADY_COMPLETE_LINE =
	'install already complete — every done step that has a check was verified again';

/** The refusal of a done step whose outcome is gone (not restartable). */
export function driftSentence(
	step: string,
	detail: string,
	answers: { readonly project?: unknown } = {},
): string {
	return `step ${step} was recorded done but its outcome is missing (${detail}) — something changed it outside the installer: put that back, then --resume; ${startAgainAdvice(answers)}`;
}

/** What a step's work answered. */
export interface Performed {
	message: unknown;
	warnings: string[];
}

/**
 * One run of a loop: the state the loop checkpoints and the driver's hooks.
 * Both executors' contexts extend it (one per call — never module state).
 */
export interface LoopContext {
	readonly io: RunIo;
	readonly children: Set<Subprocess>;
	plan: PlanFile | null;
	state: InstallState | null;
	fault: InstallFault | null;
	redactions: string[];
	currentStep: StepId | null;
	ranAny: boolean;
	/** The run's interruption once a SIGINT/SIGTERM arrived (interruptOnce), else null. */
	interruption: Promise<never> | null;
	stepOf(step: StepId): LoopStep;
	/** The step's own verify (null = it has none). */
	verifyOwn(step: StepId): Promise<VerifyResult | null>;
	/** Run the step's work; throws the refusal. */
	perform(step: StepId): Promise<Performed>;
	/** The intent a step records BEFORE its work (what --abort must clean even without a checkpoint). */
	intent(step: StepId): void;
	/** What the step created, recorded with its checkpoint. */
	created(step: StepId): void;
	save(): void;
}

// ── the crash seam ───────────────────────────────────────────────────────────

/** DEDALO_INSTALL_FAULT=<step>:<before|after> — the resume drills' SIGKILL point. */
export interface InstallFault {
	step: StepId;
	when: 'before' | 'after';
}

/** Is `value` a `<step id>:before|after` seam value (any step: engine or host)? */
function faultShape(step: string | undefined, when: string | undefined): boolean {
	const knownStep = (ALL_STEP_IDS as readonly string[]).includes(step ?? '');
	return knownStep && (when === 'before' || when === 'after');
}

/**
 * The fault seam, from the PROCESS environment only (never ../private/.env — a
 * stray line there must never kill a real install). Any malformed value refuses.
 */
export function readInstallFault(): InstallFault | null {
	const raw = processEnvValue('DEDALO_INSTALL_FAULT') ?? '';
	if (raw === '') return null;
	const [step, when] = raw.split(':');
	if (!faultShape(step, when)) {
		hostRefuse(
			'install.invalid_input',
			`DEDALO_INSTALL_FAULT must be <step id>:before|after (got '${raw}')`,
		);
	}
	return { step: step as StepId, when: when as 'before' | 'after' };
}

/** SIGKILL this process at the seam point (the resume drills). */
function maybeFault(ctx: LoopContext, step: StepId, when: 'before' | 'after'): void {
	if (ctx.fault?.step === step && ctx.fault.when === when) process.kill(process.pid, 'SIGKILL');
}

// ── output ───────────────────────────────────────────────────────────────────

export function redact(ctx: LoopContext, text: string): string {
	return redactSecrets(text, ctx.redactions);
}

export function say(ctx: LoopContext, line: string): void {
	ctx.io.log(redact(ctx, line));
}

export function warnLine(ctx: LoopContext, line: string): void {
	ctx.io.warn(redact(ctx, line));
}

/** The phases whose event carries the step's recorded duration. */
const TIMED_PHASES: ReadonlySet<StepPhase> = new Set(['done', 'adopted', 'skipped', 'failed']);

/** finished_at − started_at of a step's record (ms), or null. */
function elapsedOf(record: StepRecord | undefined): number | null {
	if (!record?.started_at || !record.finished_at) return null;
	const ms = Date.parse(record.finished_at) - Date.parse(record.started_at);
	return Number.isFinite(ms) ? Math.max(0, ms) : null;
}

/**
 * Tell the front end a step's progress (when it listens — the headless CLI
 * does not, and its log/warn transcript is the same either way). Every text
 * is redacted here, like every logged line.
 */
export function emit(
	ctx: LoopContext,
	step: StepId,
	phase: StepPhase,
	extra: { message?: string | null; warnings?: readonly string[] } = {},
): void {
	if (ctx.io.step === undefined) return;
	const record = ctx.state?.steps[step];
	ctx.io.step({
		step,
		label: ctx.plan === null ? step : ctx.stepOf(step).label(ctx.plan),
		phase,
		elapsedMs: TIMED_PHASES.has(phase) ? elapsedOf(record) : null,
		...(typeof extra.message === 'string' ? { message: redact(ctx, extra.message) } : {}),
		...(extra.warnings === undefined
			? {}
			: { warnings: extra.warnings.map((warning) => redact(ctx, warning)) }),
	});
}

export function nowIso(): string {
	return new Date().toISOString();
}

/** The step's record (created pending when the state predates it). */
export function recordOf(ctx: LoopContext, step: StepId): StepRecord {
	const state = ctx.state as InstallState;
	state.steps[step] ??= pendingStep();
	return state.steps[step] as StepRecord;
}

// ── the loop ─────────────────────────────────────────────────────────────────

/** The consumer whose verdict may stand in for `step`'s, when it has run; else null. */
function activeConsumer(ctx: LoopContext, step: StepId): StepId | null {
	const consumer = ctx.stepOf(step).consumedBy as StepId | undefined;
	if (consumer === undefined || !ctx.plan?.steps.includes(consumer)) return null;
	return recordOf(ctx, consumer).status === 'pending' ? null : consumer;
}

/**
 * The step's verdict: its own verify; failing that, for a step another one
 * CONSUMES, the consumer's — once the consumer has itself run. Null = no verify.
 */
export async function verifyStep(ctx: LoopContext, step: StepId): Promise<VerifyResult | null> {
	const own = await ctx.verifyOwn(step);
	if (own === null) return null;
	const consumer = own.ok || own.conflict ? null : activeConsumer(ctx, step);
	if (consumer === null) return own;
	const consumed = await verifyStep(ctx, consumer);
	return consumed?.ok === true
		? { ok: true, detail: `consumed by ${consumer}: ${consumed.detail}` }
		: own;
}

function recordVerdict(record: StepRecord, verdict: VerifyResult): void {
	record.verify = { ok: verdict.ok, detail: verdict.detail, at: nowIso() };
}

/** Mark the step running (attempts, intent) and checkpoint. */
function markRunning(ctx: LoopContext, step: StepId): void {
	const record = recordOf(ctx, step);
	record.status = 'running';
	record.attempts += 1;
	record.started_at = nowIso();
	record.finished_at = null;
	record.error = null;
	ctx.intent(step);
	ctx.save();
}

/** The post-run verify: a step that reported success must also VERIFY. */
async function verifyAfterRun(ctx: LoopContext, step: StepId): Promise<void> {
	const verdict = await ctx.verifyOwn(step);
	if (verdict === null) return;
	recordVerdict(recordOf(ctx, step), verdict);
	if (!verdict.ok) {
		hostRefuse(
			'install.step_failed',
			`step reported success but its outcome does not verify: ${verdict.detail}`,
		);
	}
}

/** Mark the step done with its redacted message + warnings, checkpoint, print. */
function markDone(ctx: LoopContext, step: StepId, done: Performed): void {
	const record = recordOf(ctx, step);
	record.status = 'done';
	record.finished_at = nowIso();
	record.message =
		typeof done.message === 'string' && done.message !== '' ? redact(ctx, done.message) : null;
	record.warnings = done.warnings.map((warning) => redact(ctx, warning));
	ctx.save();
	if (record.message !== null) say(ctx, `  ${record.message}`);
	for (const warning of record.warnings) warnLine(ctx, `  ⚠ ${warning}`);
}

/** Run ONE step (it is not done): running → perform → created → verify → done. */
async function runStep(ctx: LoopContext, step: StepId): Promise<void> {
	markRunning(ctx, step);
	maybeFault(ctx, step, 'before');
	ctx.ranAny = true;
	const done = await ctx.perform(step);
	ctx.created(step);
	await verifyAfterRun(ctx, step);
	markDone(ctx, step, done);
	const record = recordOf(ctx, step);
	emit(ctx, step, 'done', { message: record.message, warnings: record.warnings });
	maybeFault(ctx, step, 'after');
}

/**
 * A step recorded done whose outcome is gone: a RESTARTABLE one runs again
 * (answers true), any other is refused as drift.
 */
function restartOrRefuse(ctx: LoopContext, step: StepId, verdict: VerifyResult): true {
	if (ctx.stepOf(step).restartable !== true) {
		hostRefuse('install.state_conflict', driftSentence(step, verdict.detail, ctx.plan?.answers));
	}
	say(ctx, `  done in an earlier run, but ${verdict.detail} — started again`);
	return true;
}

/**
 * A PROBE with nothing to verify measured what the steps before it left: when
 * one of them ran again in this run (an abort undid it, a stopped service was
 * started again), its old verdict proves nothing — it runs again (campaign 3b
 * N6: a resume after an abort of a served instance re-ran the web steps and
 * said "install complete" over a public address nobody probed).
 */
function staleProbe(ctx: LoopContext, step: StepId): boolean {
	return ctx.ranAny && ctx.stepOf(step).kind === 'probe';
}

/** A stale probe (staleProbe) runs again, in full: the same probes as a fresh install. */
function probeAgainInFull(ctx: LoopContext, step: StepId): Promise<void> {
	say(ctx, '  done in an earlier run, but a step before it ran again in this run — checked again');
	return runStep(ctx, step);
}

/** A done step with nothing to verify (a stale probe never gets here): not re-run. */
async function confirmUnverifiable(ctx: LoopContext, step: StepId): Promise<void> {
	// Say WHICH (campaign 3b N7): a re-checked step read "skipped", as if a resume
	// trusted the record, against the docs that promise the check.
	say(ctx, '  done in an earlier run — nothing to re-check, not run again');
	emit(ctx, step, 'skipped');
}

/** A step recorded done: it must still verify (when it has a verify), else drift — or a restart. */
async function confirmDone(ctx: LoopContext, step: StepId): Promise<void> {
	// A stale probe is never only verified (campaign 3c D24: after an abort of a
	// served stack, the resume re-ran stack_up, then stack_health's read-only
	// verify re-probed /health and took the media gate on trust).
	if (staleProbe(ctx, step)) return probeAgainInFull(ctx, step);
	const verdict = await verifyStep(ctx, step);
	if (verdict === null) return confirmUnverifiable(ctx, step);
	recordVerdict(recordOf(ctx, step), verdict);
	if (verdict.conflict === true) hostRefuse('install.state_conflict', verdict.detail);
	if (!verdict.ok && restartOrRefuse(ctx, step, verdict)) return runStep(ctx, step);
	say(ctx, `  done in an earlier run — verified again: ${verdict.detail}`);
	emit(ctx, step, 'skipped');
}

/** Is a step left unfinished always run again (`neverAdopt`, on this plan)? */
function reRuns(ctx: LoopContext, step: StepId): boolean {
	const { neverAdopt } = ctx.stepOf(step);
	return typeof neverAdopt === 'function' ? neverAdopt(ctx.plan as PlanFile) : neverAdopt === true;
}

/** A step left running/failed whose work LANDED before its checkpoint: adopt it. */
async function adoptLanded(ctx: LoopContext, step: StepId): Promise<boolean> {
	if (reRuns(ctx, step)) return false;
	const verdict = await verifyStep(ctx, step);
	if (verdict?.conflict === true) hostRefuse('install.state_conflict', verdict.detail);
	if (verdict?.ok !== true) return false;
	const record = recordOf(ctx, step);
	recordVerdict(record, verdict);
	ctx.created(step);
	record.status = 'done';
	record.finished_at = nowIso();
	record.error = null;
	ctx.save();
	say(ctx, `  verified (completed in an earlier run): ${verdict.detail}`);
	emit(ctx, step, 'adopted', { message: verdict.detail });
	return true;
}

/** One step through the loop's rules (the header): skip, adopt, refuse as drift, or run. */
export async function advanceStep(ctx: LoopContext, step: StepId): Promise<void> {
	const status = recordOf(ctx, step).status;
	say(ctx, `→ [${step}] ${ctx.stepOf(step).label(ctx.plan as PlanFile)}`);
	ctx.currentStep = step;
	emit(ctx, step, 'start');
	if (status === 'done') return confirmDone(ctx, step);
	if (status !== 'pending' && (await adoptLanded(ctx, step))) return;
	await runStep(ctx, step);
}

/** Every plan step through the loop, in order. */
export async function runPlanSteps(ctx: LoopContext): Promise<void> {
	for (const step of (ctx.plan as PlanFile).steps) await advanceStep(ctx, step);
}

/** Mark the current step failed with a redacted error (the checkpoint a resume reads). */
export function recordFailure(ctx: LoopContext, code: string, message: string): void {
	if (ctx.state === null || ctx.currentStep === null) return;
	const record = recordOf(ctx, ctx.currentStep);
	if (record.status !== 'running') return;
	record.status = 'failed';
	record.finished_at = nowIso();
	record.error = { code, message: redact(ctx, message) };
}

/**
 * Did this process START its run (its run record appended)? A run that ends
 * before it did changed nothing: it is REFUSED, never worded "install failed"
 * (campaign 3b N24 — an --abort of a sealed install, a resume whose answers differ).
 */
export function runStarted(ctx: { state: InstallState | null; run: unknown }): boolean {
	return ctx.state !== null && ctx.run !== null;
}

// ── the interruption ─────────────────────────────────────────────────────────

/**
 * THE ONE INTERRUPTION of a run (campaign 3b N12). Ctrl-C reaches the whole
 * foreground process group: the step's child (the engine child, apt, a
 * build) dies of it too, and its failure races the installer's own signal
 * handler — the run then printed BOTH "install failed … (exit 130)" and
 * "install interrupted", or only the failure with exit 1 and a run recorded
 * `failed`. The signal handler starts the interruption ONCE (here), and a
 * run that fails while one is under way ends as that interruption — one
 * block, exit 130/143, the run recorded `interrupted` — never as a failure.
 */
export function interruptOnce(ctx: LoopContext, interrupt: () => Promise<never>): Promise<never> {
	if (ctx.interruption === null) {
		ctx.interruption = interrupt();
		// Awaited by the run's own failure path; never an unhandled rejection meanwhile.
		ctx.interruption.catch(() => undefined);
	}
	return ctx.interruption;
}

// ── the console and the children ─────────────────────────────────────────────

/**
 * One console argument redacted: a string, or an Error — its stack (message
 * included) becomes redacted TEXT, since a connection error can quote a
 * credential. Other values pass as they are.
 */
function cleanArg(ctx: LoopContext, arg: unknown): unknown {
	if (typeof arg === 'string') return redact(ctx, arg);
	if (arg instanceof Error) return redact(ctx, arg.stack ?? `${arg.name}: ${arg.message}`);
	return arg;
}

/**
 * One log record redacted: a console call's every argument; an event's RAW values (its
 * fields, request id and error — before the logger escapes and caps them, where a secret
 * still matches its own text: an escaped `\\` or a value cut at 256 would not), rendered
 * again; and the line itself, for a record that carries no event.
 */
export function redactRecord(ctx: LoopContext, record: LogRecord): LogRecord {
	if (record.kind === 'console')
		return { ...record, args: record.args.map((arg) => cleanArg(ctx, arg)) };
	const error = record.error === undefined ? undefined : cleanArg(ctx, record.error);
	if (record.event === undefined || record.format === undefined)
		return { ...record, line: redact(ctx, record.line), error };
	const event = redactEvent(ctx, record.event);
	return { ...record, event, line: redact(ctx, renderEvent(event, record.format)), error };
}

/** An event with every raw text value redacted: field strings, the request id, the error chain. */
function redactEvent(ctx: LoopContext, event: LogEvent): LogEvent {
	const fields = Object.fromEntries(
		Object.entries(event.fields ?? {}).map(([key, value]) => [
			key,
			typeof value === 'string' ? redact(ctx, value) : value,
		]),
	);
	const requestId = event.requestId === undefined ? undefined : redact(ctx, event.requestId);
	return { ...event, fields, requestId, error: redactThrown(ctx, event.error, 0) };
}

/** How deep a redacted error copy follows `cause` (the JSON record shows four links). */
const REDACTED_CAUSE_DEPTH = 5;

/**
 * A thrown value redacted for the JSON record: an Error becomes a COPY (name, code, message,
 * stack redacted; its cause the same way, bounded), anything else its redacted text.
 */
function redactThrown(ctx: LoopContext, thrown: unknown, depth: number): unknown {
	if (thrown === undefined || depth > REDACTED_CAUSE_DEPTH) return undefined;
	if (thrown instanceof Error) return redactedErrorCopy(ctx, thrown, depth);
	return redact(ctx, typeof thrown === 'string' ? thrown : Bun.inspect(thrown));
}

function redactedErrorCopy(ctx: LoopContext, thrown: Error, depth: number): Error {
	const cause = redactThrown(ctx, thrown.cause, depth + 1);
	const copy = new Error(redact(ctx, thrown.message), { cause });
	copy.name = thrown.name;
	copy.stack = redact(ctx, thrown.stack ?? `${thrown.name}: ${thrown.message}`);
	const code = (thrown as { code?: unknown }).code;
	if (typeof code === 'string') Object.assign(copy, { code });
	return copy;
}

/**
 * Redact every log record — console calls and structured events — for the run's
 * duration; answers the restorer. A sink over the current one (core/log/sink.ts), so
 * a UI's console ring installed before the run receives the record already redacted.
 */
export function redactConsole(ctx: LoopContext): () => void {
	return setLogSink((previous) => (record) => previous(redactRecord(ctx, record)));
}

/** Kill the run's children (psql, apt, certbot, the engine child…) and wait (bounded). */
export async function stopChildren(ctx: LoopContext): Promise<void> {
	const children = [...ctx.children];
	for (const child of children) child.kill('SIGTERM');
	await Promise.race([
		Promise.all(children.map((child) => child.exited)),
		new Promise((done) => setTimeout(done, 10_000)),
	]);
}
