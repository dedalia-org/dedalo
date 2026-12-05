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
	readonly timeoutMs: number;
}

export interface RedosVerdict {
	readonly id: number;
	readonly status: 'safe' | 'vulnerable' | 'unknown';
	readonly detail: string;
}

/** `g`/`y`/`d` do not change the automaton; recheck refuses some of them. */
const IRRELEVANT_FLAGS = /[gyd]/g;

/**
 * A STICKY regex makes ONE attempt, at lastIndex — modelled as `^(?:…)` (one
 * attempt at the start). Sound: with `m` the `^` admits every line start, i.e.
 * more attempts than sticky makes, so "safe" still implies safe. A caller that
 * loops a sticky regex over positions is a loop the timing proofs own.
 */
function checkedSource(source: string, flags: string): string {
	return flags.includes('y') ? `^(?:${source})` : source;
}

self.onmessage = async (event: MessageEvent<RedosRequest>) => {
	const { id, source, flags, timeoutMs } = event.data;
	let verdict: RedosVerdict;
	try {
		const { checkSync } = await recheck;
		const diagnostics = checkSync(
			checkedSource(source, flags),
			flags.replace(IRRELEVANT_FLAGS, ''),
			{
				checker: 'automaton',
				timeout: timeoutMs,
			},
		);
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
