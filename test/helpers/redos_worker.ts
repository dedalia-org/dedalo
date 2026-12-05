/**
 * ONE ReDoS check per message, in a worker thread — the lint
 * (test/unit/redos_lint_tripwire.test.ts) fans the census out over a pool of
 * these so the whole server tree is checked in parallel.
 *
 * The checker is `recheck` (pinned devDependency), AUTOMATON mode only: its
 * "safe" is a proof over the regex's automaton (no ambiguity that backtracking
 * can blow up), never a fuzzing guess. Anything the automaton cannot decide —
 * lookaround/backreference ("unsupported"), a timeout — comes back as unknown,
 * and the lint treats unknown as UNPROVEN (red unless exempted with a proof).
 * The PURE backend (Scala.js in-process) is forced so every machine — this
 * desk, the CI image — runs the same checker with no native binary.
 */

declare const self: Worker;

process.env.RECHECK_BACKEND = 'pure';
// Loaded lazily, but the message handler is installed SYNCHRONOUSLY below: a
// top-level `await import` would install it late and drop the first request.
const recheck = import('recheck');

export interface RedosRequest {
	readonly id: number;
	readonly source: string;
	readonly flags: string;
	/** The checker's budget; null = none (the lint's serial re-check of a timed-out pattern). */
	readonly timeoutMs: number | null;
}

export interface RedosVerdict {
	readonly id: number;
	readonly status: 'safe' | 'vulnerable' | 'unknown';
	readonly detail: string;
}

/** `g`/`y`/`d` do not change the automaton; recheck refuses some of them. */
const IRRELEVANT_FLAGS = /[gyd]/g;

/**
 * A STICKY regex is checked UNANCHORED, exactly like a global one: the scanner
 * style that uses `y` re-runs it at position after position, which is the
 * per-start retry recheck's unanchored analysis models (`/\s+$/y` driven by such a
 * loop is quadratic, and `^(?:\s+$)` would have hidden it — 489c464d57 review #3).
 * Over-approximate for a regex tried at ONE index: that one is rewritten or exempted.
 */

self.onmessage = async (event: MessageEvent<RedosRequest>) => {
	const { id, source, flags, timeoutMs } = event.data;
	let verdict: RedosVerdict;
	try {
		const { checkSync } = await recheck;
		const diagnostics = checkSync(source, flags.replace(IRRELEVANT_FLAGS, ''), {
			checker: 'automaton',
			timeout: timeoutMs,
		});
		const detail =
			diagnostics.status === 'vulnerable'
				? `${diagnostics.complexity.type} (attack ${JSON.stringify(diagnostics.attack.pattern).slice(0, 80)})`
				: diagnostics.status === 'unknown'
					? diagnostics.error.kind
					: 'safe';
		verdict = { id, status: diagnostics.status, detail };
	} catch (error) {
		verdict = { id, status: 'unknown', detail: `checker threw: ${String(error).slice(0, 120)}` };
	}
	self.postMessage(verdict);
};
