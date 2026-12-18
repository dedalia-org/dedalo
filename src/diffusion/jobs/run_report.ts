/**
 * The error lines a publication job's `result` keeps, whoever ends the run.
 *
 * A run's committed batches are published, so what they reported (a field that did not
 * publish, an unpublish still owed, media markers not written) is owed however the run ends:
 * completed, cancelled or failed by its runner (runner.ts), cancelled while queued, failed
 * by the sweeper after its runner was lost (queue.ts), or failed because its runner could not
 * be started (scheduler.ts). The last three have no session to ask: they read the lines the
 * last committed batch left in the job's checkpoint.
 *
 * Gates: diffusion_runner_native ("run report"), diffusion_jobs (the two queue endings).
 */

/** Cap on error strings persisted to the job row (full detail goes to stderr). */
export const MAX_PERSISTED_ERRORS = 50;

/**
 * The run's own lines, then the writer's, capped. The writer's hold up to half of the cap
 * when both overflow: they name debts of the whole run, and appended after per-record field
 * errors they were the first to be cut. A line both hold is kept once.
 */
export function persistedErrorLines(run: readonly string[], writer: readonly string[]): string[] {
	const added = writer.filter((line) => !run.includes(line));
	const reserved = MAX_PERSISTED_ERRORS - Math.min(run.length, MAX_PERSISTED_ERRORS / 2);
	const kept = added.slice(0, reserved);
	return [...run.slice(0, MAX_PERSISTED_ERRORS - kept.length), ...kept];
}

function lines(value: unknown): string[] {
	return Array.isArray(value) ? value.map(String) : [];
}

/** What the committed batches of a job reported, from its checkpoint (runner.ts RunCheckpoint). */
export function checkpointErrorLines(checkpoint: unknown): string[] {
	const stored = checkpoint as {
		v?: unknown;
		errors?: unknown;
		writer?: { errors?: unknown };
	} | null;
	// pre-ledger checkpoints cannot say what was published: the run restarts from zero
	if (stored?.v !== 2) return [];
	return persistedErrorLines(lines(stored.errors), lines(stored.writer?.errors));
}
