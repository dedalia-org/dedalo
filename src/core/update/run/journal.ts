/**
 * THE UPDATE RUN JOURNAL (update audit 2026-10-29, design §3.1; owner decision
 * D-9: a file journal is enough).
 *
 * One JSON file per run, `<private>/update/runs/<run_id>.json` — outside the
 * code tree (a swap moves the tree) and outside the database (a run may have to
 * say "restore the database"). Every write is durable and atomic (temp + fsync
 * + rename + dir fsync, src/core/files/durable_async.ts), so after a crash the
 * file is the last state the run reached, never a torn one; an unreadable file
 * is reported as such, never taken as "no run".
 *
 * The journal is the run's memory: which release it walks to, the phases (the
 * release steps, D-1), what each phase did ({phase, started, finished,
 * outcome, evidence}), the backup it took or the waiver it recorded, and the
 * state (states.ts). Transitions go through `transition`, which refuses one the
 * state machine does not allow.
 *
 * The root is a parameter everywhere (tests pass a scratch dir); production
 * reads `updateRunsRoot()` (seam: DEDALO_UPDATE_RUNS_DIR, test runs only).
 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { privateDir, processEnvValue } from '../../../config/env.ts';
import { wireMessage } from '../../errors/convert.ts';
import { DedaloError, isDedaloError } from '../../errors/dedalo_error.ts';
import { mkdirDurablyAsync, writeTextFileDurablyAsync } from '../../files/durable_async.ts';
import { DEDALO_ENGINE_VERSION } from '../build_stamp.ts';
import type { ReleasePlan, ReleaseStep } from '../catalog_file.ts';
import { INSTALLED_DIGEST } from '../install_stamp.ts';
import type { DbRestoreReport } from './rollback.ts';
import { canTransition, isTerminal, PHASE_STATE, type RunState } from './states.ts';

export const RUN_JOURNAL_FORMAT = 1;

/**
 * The production root of the run journals. DEDALO_UPDATE_RUNS_DIR in the PROCESS
 * environment (a test_seam, C8 review B-F2) repoints it: the test preload sets it for
 * every run and the suite server owns its own, so a gate taking the production default
 * (the update door's run lock, status, boot) never reads or writes the installation's
 * journals — an open run there would change a verdict, and a gate's run would land in
 * them. On an installation it stays unset; a unit's `EnvironmentFile=` makes a file's
 * keys process environment, so it must not be in `.env` either.
 */
export function updateRunsRoot(): string {
	// `||`: an EMPTY seam is unset — never '' (readdir('') is ENOENT: "no run", silently).
	return processEnvValue('DEDALO_UPDATE_RUNS_DIR') || join(privateDir, 'update', 'runs');
}

/** One version the run moves between: release identity, data version, data model. */
export interface RunEndpoint {
	release: string;
	data: string;
	model: string;
	/**
	 * `to` only: the install digest the target tree will carry (the archive's
	 * sha256, stamped by the swap). What proves the swap landed — a developer
	 * build keeps its version, so only the digest tells the trees apart.
	 */
	digest?: string;
}

export type PhaseOutcome = 'running' | 'ok' | 'failed' | 'skipped';

/** One executed phase: a release step of one release. */
export interface PhaseRecord {
	release: string;
	step: ReleaseStep;
	started: string;
	finished: string | null;
	outcome: PhaseOutcome;
	/** What the phase can prove it did (applied files, imported TLDs, digests…). */
	evidence: Record<string, unknown>;
}

export interface RunBackup {
	/**
	 * The run's OWN name for the verified dump it adopted
	 * (`<dump dir>/update_runs/<run_id>/<dump>`, run_backup.ts — RCY-081: a
	 * pruner of the series never deletes it), or null when waived.
	 */
	path: string | null;
	/** When the dump's snapshot was taken (ISO) — the start of the loss window. */
	taken: string | null;
	/** Who waived it (user id) — journaled, never silent (U-29). */
	waivedBy: number | null;
}

export interface RunJournal {
	format: number;
	run_id: string;
	created: string;
	updated: string;
	from: RunEndpoint;
	to: RunEndpoint;
	/** The planned phases, in order: each release's steps along the walk. */
	plan: { release: string; step: ReleaseStep }[];
	/**
	 * The catalog plan of every release on the walk, as the run was PLANNED —
	 * from the master's manifest for releases this tree's catalog does not know
	 * yet. The rollback predicate reads it, so a resumed run judges its phases
	 * by the plans it ran, whichever tree resumes it.
	 */
	release_plans: Record<string, ReleasePlan>;
	/**
	 * An ontology-only run's NARROWING: the shared TLDs the operator asked for.
	 * It only ever narrows the server's set (run/ontology_phase.ts) — a TLD
	 * outside that set is never added. Absent = every TLD of the set.
	 */
	ontology_scope?: string[];
	/**
	 * An ontology-only run's SOURCE: the master the operator picked in the panel
	 * (its configured url, or `localhost`). Set, the scope is taken from that one
	 * master as selected (run/ontology_phase.ts). Absent = the unattended sources.
	 */
	ontology_source?: string;
	state: RunState;
	phases: PhaseRecord[];
	backup: RunBackup | null;
	/** Why the run is where it is, for the operator (the last refusal or failure). */
	note: string | null;
	/** Maintenance mode as the operator had it before the run (restored at the end). */
	maintenance_before?: boolean;
	/**
	 * The post-verify verdicts (verify.ts), once the run reached them. `offer`: a
	 * ROOT command the run names but never runs (C33: the host's systemd templates
	 * re-rendered from the install's plan) — an ok verdict with something to do.
	 */
	verify?: { id: string; ok: boolean; detail: string; offer?: string }[];
	/** NEEDS_DB_RESTORE: what the human is told (rollback.ts dbRestoreReport). */
	restore?: DbRestoreReport;
	/**
	 * NEEDS_DB_RESTORE closed by a human (`bun run update abort <note>` after the
	 * restore). Until then the run blocks every new run (unclosedRestore, D-2).
	 */
	restore_closed?: { at: string; note: string };
	/**
	 * ROLLED_BACK_CODE closed by a human (`bun run update abort <note>`) who keeps
	 * the run's target tree on purpose (RCX-152). Until then the order stands: the
	 * target tree boots red and never confirms (orderedRollback, run/boot.ts).
	 */
	rollback_closed?: { at: string; note: string };
	/**
	 * ROLLED_BACK_CODE: when maintenance mode went back to `maintenance_before` — ONCE,
	 * by the tree that stays (maintenanceToRestore). Absent: still owed.
	 */
	maintenance_restored?: { at: string };
}

/**
 * A sortable, collision-free id: the UTC instant TO THE MILLISECOND + a random
 * suffix (`20261102T115856123Z_0a350b84`). The milliseconds are load-bearing:
 * readRunJournals sorts by id and `update status` / the drill take the last as
 * the newest, so with a seconds-only stamp two runs started in the same second
 * (a refused submission, then the real one) ordered by their RANDOM suffix
 * (dev drill 2026-11-02: the refused run read as the newest).
 */
export function newRunId(now: Date = new Date()): string {
	const stamp = now.toISOString().replaceAll(/[-:.]/g, '');
	return `${stamp}_${crypto.randomUUID().slice(0, 8)}`;
}

/** A new run journal at PLANNED (not yet written). */
export function createRunJournal(input: {
	from: RunEndpoint;
	to: RunEndpoint;
	plan: RunJournal['plan'];
	releasePlans?: Record<string, ReleasePlan>;
	ontologyScope?: string[];
	ontologySource?: string;
	now?: Date;
}): RunJournal {
	const now = (input.now ?? new Date()).toISOString();
	return {
		format: RUN_JOURNAL_FORMAT,
		run_id: newRunId(input.now),
		created: now,
		updated: now,
		from: input.from,
		to: input.to,
		plan: input.plan,
		release_plans: input.releasePlans ?? {},
		...(input.ontologyScope === undefined ? {} : { ontology_scope: input.ontologyScope }),
		...(input.ontologySource === undefined ? {} : { ontology_source: input.ontologySource }),
		state: 'PLANNED',
		phases: [],
		backup: null,
		note: null,
	};
}

/**
 * The journal's sentence for a failure: the disclosure-laddered sentence of a
 * DedaloError, else a pointer to the log — the raw exception text goes to the
 * server log under `where`, never into the journal the panel shows (SEC-18).
 */
export function failureSentence(where: string, error: unknown): string {
	console.error(`[update run] ${where}:`, error);
	// THE disclosure ladder (convert.ts wireMessage): a public code's vetted
	// sentence; an operator/internal code's REGISTRY sentence — its publicMessage
	// never reaches the panel journal (W5 review 3 #4)
	if (isDedaloError(error) && error.publicMessage !== undefined) return wireMessage(error);
	return `${where} (see the server log)`;
}

/** Phases that finished `ok` — the state machine's progress counter. */
export function completedPhases(journal: RunJournal): number {
	return journal.phases.filter((phase) => phase.outcome === 'ok').length;
}

/** Throw unless the machine allows `journal.state → to` with `completed` phases done. */
function assertTransition(journal: RunJournal, completed: number, to: RunState): void {
	const kinds = journal.plan.map((entry) => entry.step.kind);
	if (!canTransition(kinds, completed, journal.state, to)) {
		throw new DedaloError('update.refused', {
			message: `update run ${journal.run_id}: ${journal.state} → ${to} is not a transition of this run`,
			coordinates: { rule: 'run_transition' },
		});
	}
}

/**
 * Move the run to `to` (a fixed state, VERIFIED/CONFIRMED, or a side exit), or
 * throw `update.refused` when the machine does not allow it. A PHASE state is
 * reached only by `finishPhase(…, 'ok', …)` — the phase's success IS the move.
 */
export function transition(
	journal: RunJournal,
	to: RunState,
	note: string | null = null,
): RunJournal {
	if (Object.values(PHASE_STATE).includes(to)) {
		throw new DedaloError('internal.invariant', {
			message: `update run ${journal.run_id}: ${to} is reached by finishing its phase, not by a transition`,
		});
	}
	assertTransition(journal, completedPhases(journal), to);
	return { ...journal, state: to, note: note ?? journal.note, updated: new Date().toISOString() };
}

/** Record a phase start (outcome `running`). */
export function startPhase(journal: RunJournal): RunJournal {
	const next = journal.plan[completedPhases(journal)];
	if (next === undefined || journal.phases.some((phase) => phase.outcome === 'running')) {
		throw new DedaloError('internal.invariant', {
			message: `update run ${journal.run_id}: no phase to start`,
		});
	}
	const record: PhaseRecord = {
		release: next.release,
		step: next.step,
		started: new Date().toISOString(),
		finished: null,
		outcome: 'running',
		evidence: {},
	};
	return { ...journal, phases: [...journal.phases, record], updated: record.started };
}

/**
 * Close the running phase with its outcome and evidence. An `ok` phase also
 * moves the run to the phase's state (checked against the machine with the
 * phases done BEFORE it); a failed one leaves the state for the caller's side
 * exit (rollback.ts decides which).
 */
export function finishPhase(
	journal: RunJournal,
	outcome: Exclude<PhaseOutcome, 'running'>,
	evidence: Record<string, unknown>,
): RunJournal {
	const index = journal.phases.findIndex((phase) => phase.outcome === 'running');
	if (index === -1) {
		throw new DedaloError('internal.invariant', {
			message: `update run ${journal.run_id}: no running phase to finish`,
		});
	}
	const running = journal.phases[index] as PhaseRecord;
	const state = outcome === 'ok' ? PHASE_STATE[running.step.kind] : journal.state;
	if (outcome === 'ok') assertTransition(journal, completedPhases(journal), state);
	const finished = new Date().toISOString();
	const phases = journal.phases.map((phase, at) =>
		at === index ? { ...phase, finished, outcome, evidence } : phase,
	);
	return { ...journal, phases, state, updated: finished };
}

/** Persist the journal durably and atomically under `root`. */
export async function writeRunJournal(root: string, journal: RunJournal): Promise<void> {
	await ensureRunsRoot(root);
	await writeTextFileDurablyAsync(
		join(root, `${journal.run_id}.json`),
		`${JSON.stringify(journal, null, '\t')}\n`,
	);
}

/**
 * The runs directory exists before the first journal: nothing else creates it,
 * and a fresh install's first run must not die on ENOENT. Private (0700); EVERY
 * level the mkdir created is made durable (C8 review: a first run creates both
 * `<private>/update` and `update/runs`, and syncing only `update` left `update`'s
 * own entry in `<private>` volatile — a power cut lost the journal and with it the
 * boot fence of a half-run update). Exported for its gate.
 */
export async function ensureRunsRoot(
	root: string,
	sync?: (path: string) => Promise<void>,
): Promise<void> {
	await mkdirDurablyAsync(root, { mode: 0o700, sync });
}

/** What reading a journal file found. */
export type JournalRead =
	| { ok: true; journal: RunJournal }
	| { ok: false; file: string; reason: string };

/** Read one journal file; an unreadable or foreign file is reported, never dropped. */
export async function readRunJournal(path: string): Promise<JournalRead> {
	try {
		const parsed = JSON.parse(await readFile(path, 'utf8')) as Partial<RunJournal>;
		if (parsed.format !== RUN_JOURNAL_FORMAT || typeof parsed.run_id !== 'string') {
			return { ok: false, file: path, reason: 'not a run journal of this format' };
		}
		return { ok: true, journal: parsed as RunJournal };
	} catch (error) {
		const code = (error as { code?: string }).code;
		return { ok: false, file: path, reason: code ?? 'not valid JSON' };
	}
}

/** Every journal under `root`, oldest first (run ids sort by time). A missing root = none. */
export async function readRunJournals(root: string): Promise<JournalRead[]> {
	let names: string[];
	try {
		names = await readdir(root);
	} catch (error) {
		if ((error as { code?: string }).code === 'ENOENT') return [];
		throw error;
	}
	const files = names.filter((name) => name.endsWith('.json')).sort();
	return Promise.all(files.map((name) => readRunJournal(join(root, name))));
}

/**
 * A NEEDS_DB_RESTORE run no human has closed, or null (drill 2026-10-30, B4).
 * The state is terminal — nothing resumes it — but D-2 says a human restores
 * the database: until one records that (closeRestore), a new run would start
 * over a database on a crossed model, so the start doors refuse.
 */
export async function unclosedRestore(root: string): Promise<RunJournal | null> {
	const reads = await readRunJournals(root);
	const open = reads.find(
		(read) =>
			read.ok &&
			read.journal.state === 'NEEDS_DB_RESTORE' &&
			read.journal.restore_closed === undefined,
	);
	return open?.ok === true ? open.journal : null;
}

/**
 * THE CODE ROLLBACK A RUN ORDERED AND NOBODY CARRIED OUT (RCX-152, RCY-078), or
 * null: the newest run that SWAPPED CODE (its code phase finished ok), when it
 * ended ROLLED_BACK_CODE and no human closed it. ONE POLICY with the unclosed
 * NEEDS_DB_RESTORE run (unclosedRestore): every journal is read, not the newest
 * file only — a later run that never swapped code (REFUSED at preflight,
 * FAILED_PRE_SWAP, an ontology-only run) or a torn file does not withdraw the
 * order; only the human's close (`bun run update abort`, closeRollback) or a
 * later run that actually swapped code off the tree does. The order lives in the
 * journal, not in the process that gave it — so a restart of the target tree
 * (Restart=always, a reboot) still boots red and never confirms. Whether THIS
 * tree is the one ordered out is {@link runsTargetTree}'s question.
 */
export async function orderedRollback(root: string): Promise<RunJournal | null> {
	const journal = await newestCodeRollback(root);
	return journal?.rollback_closed === undefined ? journal : null;
}

/**
 * THE ROLLBACK WHOSE MAINTENANCE THIS TREE PUTS BACK, or null (SEC7-221 / G2 update-1).
 * The run that ordered the rollback leaves maintenance ON: it may not lift it on the
 * tree that failed. The tree that STAYS lifts it, once — the previous tree when it
 * boots, or the target tree a human kept (`update abort`) at its next boot.
 */
export async function maintenanceToRestore(
	root: string,
	booted: BootedTree,
): Promise<RunJournal | null> {
	const journal = await newestCodeRollback(root);
	if (journal === null || journal.maintenance_restored !== undefined) return null;
	const stays = journal.rollback_closed !== undefined || !runsTargetTree(journal, booted);
	return stays ? journal : null;
}

/** `journal` with its maintenance put back now (pure; the caller writes it). */
export function maintenanceRestored(journal: RunJournal): RunJournal {
	return { ...journal, maintenance_restored: { at: new Date().toISOString() } };
}

/** The newest run that swapped code, when it ended ROLLED_BACK_CODE (closed or not). */
async function newestCodeRollback(root: string): Promise<RunJournal | null> {
	const reads = await readRunJournals(root);
	for (let at = reads.length - 1; at >= 0; at--) {
		const read = reads[at];
		if (read?.ok !== true || !swappedCode(read.journal)) continue;
		return read.journal.state === 'ROLLED_BACK_CODE' ? read.journal : null;
	}
	return null;
}

/** The run put its target tree in place (its code phase finished ok). */
function swappedCode(journal: RunJournal): boolean {
	return journal.phases.some((phase) => phase.step.kind === 'code' && phase.outcome === 'ok');
}

/** A code tree: its release identity and the archive digest it was installed from (null: none). */
export interface BootedTree {
	release: string;
	digest: string | null;
}

/** The tree THIS process runs. */
export function thisTree(): BootedTree {
	return { release: DEDALO_ENGINE_VERSION, digest: INSTALLED_DIGEST };
}

/**
 * Does the booted tree run what the run installs? The digest when the run
 * recorded one (it alone tells a developer build from the tree it replaced),
 * else the release identity.
 */
export function runsTargetTree(journal: RunJournal, booted: BootedTree): boolean {
	const digest = journal.to.digest;
	return digest === undefined ? booted.release === journal.to.release : booted.digest === digest;
}

/** The human's close of an ordered code rollback (pure; the caller writes it). */
export function closeRollback(journal: RunJournal, note: string): RunJournal {
	return { ...journal, rollback_closed: { at: new Date().toISOString(), note } };
}

/** The human's close of a NEEDS_DB_RESTORE run (pure; the caller writes it). */
export function closeRestore(journal: RunJournal, note: string): RunJournal {
	return { ...journal, restore_closed: { at: new Date().toISOString(), note } };
}

/**
 * WHY THE RUN DOOR REFUSES A NEW RUN NOW, or null (RCX-302) — the ONE answer both
 * the start door (executor.ts refuseWhileInFlight) and the panel's `update_run`
 * readiness line (status.ts) read, so the panel can never say ready while the
 * door refuses. Order is the door's: an unclosed database restore first (D-2),
 * then an open code-rollback order against this tree (RCY-078), then a torn
 * journal, then a run in flight.
 */
export interface RunDoorBlock {
	reason: 'restore_pending' | 'rollback_ordered' | 'journal_unreadable' | 'run_in_flight';
	run_id: string | null;
	state: RunState | null;
	/** journal_unreadable: the file and why. */
	file?: string;
	cause?: string;
}

export async function runDoorBlock(
	root: string,
	/** The tree the door runs on (a gate names another): an open order against it blocks. */
	booted: BootedTree = thisTree(),
): Promise<RunDoorBlock | null> {
	try {
		return await journalDoorBlock(root, booted);
	} catch (error) {
		// A runs root that cannot be LISTED (ENOTDIR, EACCES, EIO…) proves no run
		// is out of flight either: the door's own typed answer, never a raw fs
		// error escaping the start door (W9 review3 #11). A non-fs throw is a bug.
		const cause = (error as { code?: unknown }).code;
		if (typeof cause !== 'string') throw error;
		return { reason: 'journal_unreadable', run_id: null, state: null, file: root, cause };
	}
}

/** {@link runDoorBlock} over a listable root. */
async function journalDoorBlock(root: string, booted: BootedTree): Promise<RunDoorBlock | null> {
	const terminal = await terminalBlock(root, booted);
	if (terminal !== null) return terminal;
	const blocking = await blockingRun(root);
	if (blocking === null) return null;
	if (!blocking.ok) {
		return {
			reason: 'journal_unreadable',
			run_id: null,
			state: null,
			file: blocking.file,
			cause: blocking.reason,
		};
	}
	return {
		reason: 'run_in_flight',
		run_id: blocking.journal.run_id,
		state: blocking.journal.state,
	};
}

/**
 * A TERMINAL run that still blocks the door: the unclosed database restore (D-2),
 * then the open code-rollback order against the tree the door runs on (RCY-078):
 * a new run on the ordered-out tree would put a fresh journal beside the order
 * and run its phases with the failed code — only the supervisor's rollback or a
 * human's close (`bun run update abort`) ends the order. A door on another tree
 * (the previous one the supervisor put back) is not blocked by it.
 */
async function terminalBlock(root: string, booted: BootedTree): Promise<RunDoorBlock | null> {
	const pending = await unclosedRestore(root);
	if (pending !== null) {
		return { reason: 'restore_pending', run_id: pending.run_id, state: pending.state };
	}
	const ordered = await orderedRollback(root);
	if (ordered === null || !runsTargetTree(ordered, booted)) return null;
	return { reason: 'rollback_ordered', run_id: ordered.run_id, state: ordered.state };
}

/**
 * The run that blocks a new one (design §3.2: one non-terminal run at a time),
 * or null. An UNREADABLE journal blocks too — a torn or foreign file is not
 * proof that no run is in flight.
 */
export async function blockingRun(root: string): Promise<JournalRead | null> {
	const reads = await readRunJournals(root);
	return (
		reads.find((read) => !read.ok) ??
		reads.find((read) => read.ok && !isTerminal(read.journal.state)) ??
		null
	);
}

/** SEC7-219: find a readable non-terminal in-flight run even when a sibling journal is unreadable. */
export async function readableInFlightRun(
	root: string,
): Promise<Extract<JournalRead, { ok: true }> | null> {
	const reads = await readRunJournals(root);
	return (
		(reads.find((read) => read.ok && !isTerminal(read.journal.state)) as
			| Extract<JournalRead, { ok: true }>
			| undefined) ?? null
	);
}
