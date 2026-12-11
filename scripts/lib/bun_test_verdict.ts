/**
 * THE VERDICT OF ONE `bun test` RUN — read from the runner, never from its log.
 *
 * WHY THIS EXISTS. scripts/verify.ts's daemon stages (site_builder, host_agent)
 * judged a run with `text.match(/(\d+) fail/)` over the WHOLE output. A test
 * that logs `reloading apache2 failed` (host_agent's reload-refusal cases print
 * exactly that) made the regex read "2 fail" out of `apache2 failed`, and a
 * clean run reported VERIFY RED. The same class was fixed once already in
 * `runTestFiles` (a media case logging `ffmpeg pass 1 failed`); this is the one
 * judge both daemon stages now share, in a lib because verify.ts executes on
 * import and cannot be imported by a gate.
 *
 * THE LAW. Two witnesses, both the runner's own:
 *   1. the EXIT CODE of the command (tsc + bun test);
 *   2. bun's SUMMARY BLOCK — the contiguous tally lines directly above its
 *      final `Ran N tests across M files.` line (` 12 pass`, ` 0 fail`, …).
 * Green needs exit 0 AND a summary whose fail count is 0. Nothing outside that
 * block is read: a line a test printed can never move the tally.
 *
 * FAIL-CLOSED. Exit 0 with no summary block (the suite never ran) is RED.
 *
 * Gate: test/unit/verify_bun_test_verdict.test.ts (real `bun test` runs).
 */

export interface BunTestSummary {
	readonly pass: number;
	readonly fail: number;
	/** bun's ` N error(s)` tally — errors OUTSIDE a named test (a load crash, an unhandled rejection between tests). 0 when absent. */
	readonly errors: number;
}

export interface BunTestVerdict {
	readonly ok: boolean;
	/** null when the output carries no summary block (tsc died first, bun crashed). */
	readonly summary: BunTestSummary | null;
	/** `12 pass / 0 fail`, or `? pass / ? fail (exit N, no summary)`. */
	readonly detail: string;
}

/** bun's closing line: `Ran 12 tests across 3 files. [1.20s]`. */
const RAN_LINE = /^Ran \d+ tests? across \d+ files?\./;
/** One tally line of the block above it: ` 12 pass`, ` 0 fail`, ` 3 skip`, ` 40 expect() calls`. */
const TALLY_LINE =
	/^\s*(\d+) (pass|fail|skip|todo|errors?|filtered out|expect\(\) calls|snapshots?\b.*)$/;

/**
 * The summary block of a `bun test` output, or null. Located from the LAST
 * `Ran …` line upward, so a test that prints a look-alike earlier is not it.
 */
export function bunTestSummary(output: string): BunTestSummary | null {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: \x1b is the ANSI escape being stripped
	const lines = output.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/);
	let ran = -1;
	for (let i = lines.length - 1; i >= 0; i--) {
		if (RAN_LINE.test(lines[i] ?? '')) {
			ran = i;
			break;
		}
	}
	if (ran < 0) return null;
	let pass: number | null = null;
	let fail: number | null = null;
	let errors = 0;
	for (let i = ran - 1; i >= 0; i--) {
		const m = (lines[i] ?? '').match(TALLY_LINE);
		if (m === null) break;
		if (m[2] === 'pass' && pass === null) pass = Number(m[1]);
		if (m[2] === 'fail' && fail === null) fail = Number(m[1]);
		if (m[2] === 'error' || m[2] === 'errors') errors = Number(m[1]);
	}
	// bun always prints both lines; a block without them is not a summary.
	if (pass === null || fail === null) return null;
	return { pass, fail, errors };
}

/** Judge one run from its exit code and its output. */
export function judgeBunTestRun(exitCode: number, output: string): BunTestVerdict {
	const summary = bunTestSummary(output);
	if (summary === null) {
		return { ok: false, summary, detail: `? pass / ? fail (exit ${exitCode}, no summary)` };
	}
	const ok = exitCode === 0 && summary.fail === 0;
	const exitNote = exitCode !== 0 && summary.fail === 0 ? ` (exit ${exitCode})` : '';
	return { ok, summary, detail: `${summary.pass} pass / ${summary.fail} fail${exitNote}` };
}

/** The names of bun's `(fail) <name> [1.2ms]` lines, timing stripped. */
export function bunTestFailedNames(output: string): string[] {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: \x1b is the ANSI escape being stripped
	const clean = output.replace(/\x1b\[[0-9;]*m/g, '');
	return clean
		.split('\n')
		.filter((line) => line.startsWith('(fail)'))
		.map((line) =>
			line
				.replace(/^\(fail\)\s*/, '')
				.replace(/\s*\[[\d.]+m?s\]\s*$/, '')
				.trim(),
		);
}

export interface FrozenAwareVerdict extends BunTestVerdict {
	/** Failing test names NOT in the frozen baseline. */
	readonly unfrozen: readonly string[];
	/** How many failing names the baseline forgave. */
	readonly frozenSeen: number;
}

/**
 * THE NEIGHBOUR-STAGE VERDICT (RCY-366) — a run judged against a FROZEN baseline of known
 * failing test names, without letting the baseline absorb anything else.
 *
 * The amnesty used to be `exit === 0 || every (fail) name is frozen`: it overrode the
 * EXIT CODE wholesale, so any other reason bun exits 1 — a file that crashes at load, an
 * error thrown between tests, a failure bun reports without a named `(fail)` line — went
 * green whenever one frozen red happened to be in the same batch. Measured on bun 1.4.5: a
 * load crash beside one frozen red prints ONE `(fail)` line, a summary of ` 2 fail` and
 * ` 1 error`, and exits 1 — the old judge called it green.
 *
 * The law: the summary block must exist (fail-closed); green when the run is clean
 * (judgeBunTestRun), or when it exited non-zero ONLY for frozen failures — the summary's
 * fail count equals the number of named `(fail)` lines, every one of them is frozen, and
 * the summary's error tally is 0.
 */
export function judgeBunTestRunWithFrozen(
	exitCode: number,
	output: string,
	forgiven: ReadonlySet<string> | undefined,
): FrozenAwareVerdict {
	const base = judgeBunTestRun(exitCode, output);
	const failedNames = bunTestFailedNames(output);
	const unfrozen =
		forgiven === undefined ? failedNames : failedNames.filter((n) => !forgiven.has(n));
	const frozenSeen = failedNames.length - unfrozen.length;
	const summary = base.summary;
	if (summary === null) return { ...base, unfrozen, frozenSeen };
	const onlyFrozen =
		failedNames.length > 0 &&
		unfrozen.length === 0 &&
		summary.fail === failedNames.length &&
		summary.errors === 0;
	const ok = (base.ok && summary.errors === 0) || onlyFrozen;
	const frozenNote = frozenSeen > 0 ? ` (${frozenSeen} frozen)` : '';
	const errorNote = summary.errors > 0 ? `, ${summary.errors} error(s) outside a test` : '';
	const unnamed = summary.fail - failedNames.length;
	const unnamedNote = unnamed > 0 ? `, ${unnamed} failure(s) with no (fail) line` : '';
	return {
		ok,
		summary,
		unfrozen,
		frozenSeen,
		detail: `${summary.pass} pass / ${unfrozen.length} fail${frozenNote}${errorNote}${unnamedNote}${ok || exitCode === 0 ? '' : ` (exit ${exitCode})`}`,
	};
}
