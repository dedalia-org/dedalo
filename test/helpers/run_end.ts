/**
 * RUN-END CLEANUP — the ONE way a test helper or preload says "undo this when
 * the run ends", in BOTH kinds of process that load the helpers.
 *
 * WHY. `bun test` never emits the process `exit` (nor `beforeExit`) event —
 * measured on Bun 1.4.5 (a preload's `exit` listener never ran; its run-wide
 * `afterAll` did). Every cleanup hung on `process.once('exit')` therefore ran
 * only in a plain `bun` script and NEVER in a test run (RCY-377): the session
 * preload left one `dedalo_ts_test_sessions-*` dir (sessions.sqlite +
 * ts_state.json) per run — 3 843 in one temp dir — dev_serve_isolation one
 * `zzserve_*` per process, and the suite run lock its lock file (reclaimed only
 * because a dead holder is stale). The gate that "proved" the session cleanup
 * spawned `bun -e`, the one process kind where `exit` does fire.
 *
 * HOW. {@link atRunEnd} queues a task, run ONCE, at whichever end comes first:
 *  - under `bun test`: the run-wide `afterAll` the session preload registers
 *    (test/preload/session_db.ts calls {@link drainRunEnd}; a preload's
 *    `afterAll` fires once, after the last file);
 *  - in a plain process (a script importing the helper): the `exit` event.
 * A run that is KILLED leaves its leftovers to the OS — nothing in-process can
 * run then. A task that throws is reported (console.warn, naming it) and the
 * queue goes on: one failed removal must not keep the others.
 *
 * Gate: test/unit/test_tooling_socket_native.test.ts §F — a REAL child
 * `bun test` (preload: the session seam) creates each kind of leftover and
 * must leave none behind.
 */

/** A queued task: its label (for the warning) and the once-guarded body. */
interface RunEndTask {
	readonly label: string;
	readonly run: () => void;
}

/**
 * The process's queue. Module state by necessity (it IS the process's run-end
 * list); this helper is test infrastructure, outside src/'s module-state law.
 */
const queue: RunEndTask[] = [];
/** What must wait for all of those: the directory they clean up in. */
const lastQueue: RunEndTask[] = [];
let exitHooked = false;

/**
 * Run `task` once when this run ends (see the header). `label` names it in a
 * warning if it throws; `when` 'last' runs it after every other task.
 */
export function atRunEnd(label: string, task: () => void, when?: 'last'): void {
	let done = false;
	(when === 'last' ? lastQueue : queue).push({
		label,
		run: () => {
			if (done) return;
			done = true;
			task();
		},
	});
	if (!exitHooked) {
		exitHooked = true;
		process.once('exit', drainRunEnd);
	}
}

/** Run (and empty) the queue — the session preload's run-wide `afterAll`, or the `exit` event. */
export function drainRunEnd(): void {
	for (const task of [...queue.splice(0), ...lastQueue.splice(0)]) {
		try {
			task.run();
		} catch (error) {
			console.warn(`[run-end] cleanup '${task.label}' failed: ${(error as Error).message}`);
		}
	}
}
