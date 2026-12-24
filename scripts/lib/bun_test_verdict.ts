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
 * Green needs exit 0 AND a summary whose fail count is 0 AND at least one case that
 * RAN: a run whose every case was skipped proves nothing and is red (RDA-1276), and a
 * partly skipped one says how many. Nothing outside that block is read: a line a test
 * printed can never move the tally.
 *
 * FAIL-CLOSED. Exit 0 with no summary block (the suite never ran) is RED.
 *
 * ONE JUDGE FOR EVERY TIER RUN (RCZ-257). A ratcheted tier (scripts/lib/tier_run.ts) reads
 * bun's JUnit report, and that report has NO record for an error outside a named test: an
 * unhandled rejection between tests exits 1 with every testcase green. So what the RUNNER
 * said — {@link bunRunnerOutcome}: exit code, summary block, `# Unhandled error` blocks — is
 * carried beside the cases and judged by {@link bunRunnerFaults}, the same predicate
 * verify's neighbour stage uses.
 *
 * Gates: test/unit/verify_bun_test_verdict.test.ts, test/unit/tier_runner_outcome_native.test.ts
 * (real `bun test` runs).
 */
import { join } from 'node:path';
import { baselineOrNull, readBaselineFile } from './baseline_file.ts';

export interface BunTestSummary {
	readonly pass: number;
	readonly fail: number;
	/** bun's ` N error(s)` tally — errors OUTSIDE a named test (a load crash, an unhandled rejection between tests). 0 when absent. */
	readonly errors: number;
	/** bun's ` N skip` tally: cases that did NOT run (a missing service). 0 when absent. */
	readonly skip: number;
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
 * The header of bun's end-of-run RECAP (`3 tests failed:`, printed once a run has more than
 * 20 cases; `1 tests failed:` is bun's own plural). Every `(fail)` line after it repeats one
 * printed above. Shared with scripts/ci_local.ts's stage parser.
 */
export const FAIL_RECAP = /^\s*(\d+) tests? failed:?\s*$/;
/** The header of one error bun attributes to no test. */
const UNHANDLED_HEADER = '# Unhandled error between tests';
const UNHANDLED_RULE = /^-{10,}$/;
/** How many unattributed errors a fault quotes, and how much of each. */
const UNHANDLED_MAX = 5;
const UNHANDLED_TEXT_MAX = 1500;

function cleanLines(output: string): string[] {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: \x1b is the ANSI escape being stripped
	return output.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/);
}

/** Index of bun's closing `Ran …` line (the LAST one: a test may print a look-alike), or -1. */
function ranLineIndex(lines: readonly string[]): number {
	for (let i = lines.length - 1; i >= 0; i--) if (RAN_LINE.test(lines[i] ?? '')) return i;
	return -1;
}

/**
 * The summary block of a `bun test` output, or null. Located from the LAST
 * `Ran …` line upward, so a test that prints a look-alike earlier is not it.
 */
export function bunTestSummary(output: string): BunTestSummary | null {
	const lines = cleanLines(output);
	const ran = ranLineIndex(lines);
	if (ran < 0) return null;
	let pass: number | null = null;
	let fail: number | null = null;
	const extra = { errors: 0, skip: 0 };
	for (let i = ran - 1; i >= 0; i--) {
		const m = (lines[i] ?? '').match(TALLY_LINE);
		if (m === null) break;
		if (m[2] === 'pass' && pass === null) pass = Number(m[1]);
		if (m[2] === 'fail' && fail === null) fail = Number(m[1]);
		if (m[2] === 'error' || m[2] === 'errors') extra.errors = Number(m[1]);
		if (m[2] === 'skip') extra.skip = Number(m[1]);
	}
	// bun always prints both lines; a block without them is not a summary.
	if (pass === null || fail === null) return null;
	return { pass, fail, ...extra };
}

/** No case ran at all: every one was skipped. */
function nothingRan(summary: BunTestSummary): boolean {
	return summary.pass + summary.fail === 0;
}

/** What the verdict's detail says of the cases that did not run. */
function skipNote(summary: BunTestSummary): string {
	if (summary.skip === 0) return nothingRan(summary) ? ' — no case ran' : '';
	return ` / ${summary.skip} SKIPPED${nothingRan(summary) ? ' — no case ran' : ''}`;
}

/** The skipped cases bun named (`(skip) <name>`), in order. */
export function bunSkippedNames(output: string): string[] {
	return cleanLines(output)
		.filter((line) => line.startsWith('(skip) '))
		.map((line) => line.slice('(skip) '.length));
}

/** Judge one run from its exit code and its output. */
export function judgeBunTestRun(exitCode: number, output: string): BunTestVerdict {
	const summary = bunTestSummary(output);
	if (summary === null) {
		return { ok: false, summary, detail: `? pass / ? fail (exit ${exitCode}, no summary)` };
	}
	const ok = exitCode === 0 && summary.fail === 0 && !nothingRan(summary);
	const exitNote = exitCode !== 0 && summary.fail === 0 ? ` (exit ${exitCode})` : '';
	return {
		ok,
		summary,
		detail: `${summary.pass} pass / ${summary.fail} fail${skipNote(summary)}${exitNote}`,
	};
}

const isFailLine = (line: string): boolean => line.startsWith('(fail)');

/**
 * The output WITHOUT bun's recap (RCZ-224). The recap is the last `N tests failed:` header
 * whose N equals the `(fail)` lines between it and the closing line — a header-shaped line a
 * test printed has no such count under it, so it cuts nothing. Cut, never deduplicated: two
 * files may each hold a failing test of the same name, and both are failures.
 */
function withoutRecap(lines: readonly string[]): readonly string[] {
	const ran = ranLineIndex(lines);
	let failsBelow = 0;
	for (let i = ran - 1; i >= 0; i--) {
		const line = lines[i] ?? '';
		if (isFailLine(line)) failsBelow++;
		const header = line.match(FAIL_RECAP);
		if (header !== null) return Number(header[1]) === failsBelow ? lines.slice(0, i) : lines;
	}
	return lines;
}

/**
 * bun's per-file header, printed before a file's results (one file or many):
 * `<test-file>:`, or `::group::<test-file>:` under GitHub Actions. The
 * path is relative to bun's cwd — the repo root for verify, so it is the key the frozen
 * baselines use.
 */
const FILE_HEADER = /^(?:::group::)?(\S+\.(?:test|spec)\.[cm]?[jt]sx?):\s*$/;

/** One named failure and the file whose header it was printed under (null: before any header). */
export interface BunTestFailure {
	readonly file: string | null;
	readonly name: string;
}

function failName(line: string): string {
	return line
		.replace(/^\(fail\)\s*/, '')
		.replace(/\s*\[[\d.]+m?s\]\s*$/, '')
		.trim();
}

/** bun's `(fail) <name> [1.2ms]` lines, one per failure (recap excluded), each with its file. */
export function bunTestFailures(output: string): BunTestFailure[] {
	const failures: BunTestFailure[] = [];
	let file: string | null = null;
	for (const line of withoutRecap(cleanLines(output))) {
		const header = line.match(FILE_HEADER);
		if (header !== null) file = (header[1] as string).replace(/^\.\//, '');
		else if (isFailLine(line)) failures.push({ file, name: failName(line) });
	}
	return failures;
}

/** The names of bun's `(fail) <name> [1.2ms]` lines, one per failure (recap excluded), timing stripped. */
export function bunTestFailedNames(output: string): string[] {
	return bunTestFailures(output).map((failure) => failure.name);
}

/** What the RUNNER said about one `bun test` process, beside its per-test report. JSON-safe: a sharded bin writes it to disk. */
export interface BunRunnerOutcome {
	/** null when the child died on a signal. */
	readonly exitCode: number | null;
	readonly summary: BunTestSummary | null;
	/** The bodies of bun's `# Unhandled error between tests` blocks, clipped. */
	readonly unhandled: readonly string[];
}

function unhandledBlocks(lines: readonly string[]): string[] {
	const blocks: string[] = [];
	for (let i = 0; i < lines.length && blocks.length < UNHANDLED_MAX; i++) {
		if (lines[i] !== UNHANDLED_HEADER) continue;
		let start = i + 1;
		if (UNHANDLED_RULE.test(lines[start] ?? '')) start++;
		let end = start;
		while (end < lines.length && !UNHANDLED_RULE.test(lines[end] ?? '')) end++;
		blocks.push(lines.slice(start, end).join('\n').trim().slice(0, UNHANDLED_TEXT_MAX));
		i = end;
	}
	return blocks;
}

export function bunRunnerOutcome(exitCode: number | null, output: string): BunRunnerOutcome {
	return {
		exitCode,
		summary: bunTestSummary(output),
		unhandled: unhandledBlocks(cleanLines(output)),
	};
}

/** Where a sharded bin leaves its {@link BunRunnerOutcome}, beside its `bin<N>.xml`. */
export function shardOutcomeFile(bin: number): string {
	return `bin${bin}.runner.json`;
}

/**
 * THE RUNNER'S FAULTS — everything a run went wrong by that NO named failure accounts for.
 * `named` is the number of failures the caller can name (the JUnit cases, or the `(fail)`
 * lines); forgiving or ratcheting those is the caller's business. Empty means: whatever made
 * this run non-zero is in that named set. Four ways not to be empty:
 *   - no summary block: the run did not finish (fail-closed);
 *   - the summary counts errors outside a test;
 *   - the summary's fail count is not the number of named failures;
 *   - the exit code disagrees with the tally (non-zero over an all-green run, or zero over a red one).
 */
export function bunRunnerFaults(outcome: BunRunnerOutcome, named: number): string[] {
	const { exitCode, summary, unhandled } = outcome;
	const exit = `exit ${exitCode ?? 'by signal'}`;
	if (summary === null) return [`bun printed no summary block (${exit}) — the run did not finish`];
	if (summary.errors > 0)
		return [
			`${summary.errors} error(s) OUTSIDE a named test (${exit}) — a load crash or an unhandled rejection between tests; no test case carries it`,
			...unhandled.map((text) => `unhandled error between tests:\n${text}`),
		];
	if (summary.fail !== named)
		return [
			`bun counted ${summary.fail} failure(s) but ${named} are named (${exit}) — ${Math.abs(summary.fail - named)} failure(s) no test case accounts for`,
		];
	if ((exitCode !== 0) !== summary.fail > 0)
		return [`bun's ${exit} contradicts its own tally of ${summary.fail} failure(s)`];
	return [];
}

/**
 * A frozen red baseline: per test FILE, the failing names it forgives. A name listed twice
 * forgives two failures of that name in that file — and never one in any other file.
 */
export type FrozenFailures = ReadonlyMap<string, readonly string[]>;

/** The frozen red baselines whose names verify's neighbour stage forgives, per file. */
export const FROZEN_BASELINES: readonly string[] = [
	'engineering/parity_baseline.json',
	'engineering/unit_baseline.json',
];

function validRedBaseline(value: unknown): { files: Record<string, string[]> } {
	const files = (value as { files?: unknown } | null)?.files;
	const valid =
		typeof files === 'object' &&
		files !== null &&
		Object.values(files).every(
			(names) => Array.isArray(names) && names.every((n) => typeof n === 'string'),
		);
	if (!valid) throw new Error('needs `files`: { <test file>: <failing test names>[] }');
	return value as { files: Record<string, string[]> };
}

/**
 * The amnesty verify hands its neighbour stage, keyed by FILE as bun's header prints it
 * (repo-relative, no `./`; P3-15): every baseline's listed names merged per file. An ABSENT
 * baseline forgives nothing (fail-closed); a CORRUPT one throws (P3-17) — it is never
 * read as "nothing to forgive" silently, nor as a blanket amnesty.
 */
export function frozenFailuresFrom(paths: readonly string[], root = '.'): Map<string, string[]> {
	const out = new Map<string, string[]>();
	for (const path of paths) {
		const baseline = baselineOrNull(readBaselineFile(join(root, path), path, validRedBaseline));
		for (const [file, names] of Object.entries(baseline?.files ?? {}))
			out.set(file, [...(out.get(file) ?? []), ...names]);
	}
	return out;
}

export interface FrozenAwareVerdict extends BunTestVerdict {
	/** Failing tests NOT in the frozen baseline, as `<file> > <name>` (`<name>` when no header named the file). */
	readonly unfrozen: readonly string[];
	/** How many failures the baseline forgave. */
	readonly frozenSeen: number;
	/** How many failures the baseline forgave in each file — never above that file's listed count. */
	readonly frozenPerFile: Readonly<Record<string, number>>;
}

/** One (file, name) slot of the amnesty. NUL cannot occur in a path or a printed test name. */
function amnestyKey(file: string, name: string): string {
	return `${file}\u0000${name}`;
}

/**
 * Split the failures into forgiven and not (P3-15). Keyed by FILE + name, and counted:
 * each listed name forgives ONE failure in ITS file, so a frozen name cannot absorb the
 * same name failing in another file, nor a second failure of it in its own. A failure no
 * header attributes to a file is never forgiven.
 */
function applyAmnesty(
	failures: readonly BunTestFailure[],
	forgiven: FrozenFailures | undefined,
): { unfrozen: string[]; frozenPerFile: Record<string, number> } {
	const left = amnestySlots(forgiven);
	const unfrozen: string[] = [];
	const frozenPerFile: Record<string, number> = {};
	for (const failure of failures) {
		if (takeSlot(left, failure)) {
			const file = failure.file as string;
			frozenPerFile[file] = (frozenPerFile[file] ?? 0) + 1;
		} else
			unfrozen.push(failure.file === null ? failure.name : `${failure.file} > ${failure.name}`);
	}
	return { unfrozen, frozenPerFile };
}

/** How many failures each (file, name) slot forgives: one per listing. */
function amnestySlots(forgiven: FrozenFailures | undefined): Map<string, number> {
	const slots = new Map<string, number>();
	for (const [file, names] of forgiven ?? []) {
		for (const name of names)
			slots.set(amnestyKey(file, name), (slots.get(amnestyKey(file, name)) ?? 0) + 1);
	}
	return slots;
}

/** Spend one slot on this failure; false when its file + name has none left (or no file named it). */
function takeSlot(slots: Map<string, number>, failure: BunTestFailure): boolean {
	if (failure.file === null) return false;
	const key = amnestyKey(failure.file, failure.name);
	const left = slots.get(key) ?? 0;
	if (left === 0) return false;
	slots.set(key, left - 1);
	return true;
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
 * The law: no runner fault ({@link bunRunnerFaults}: the summary block exists, no error
 * outside a test, the summary's fail count equals the named `(fail)` lines — recap
 * excluded, RCZ-224 — and the exit code agrees), and every named failure is frozen FOR
 * ITS FILE, counted ({@link applyAmnesty}, P3-15).
 */
export function judgeBunTestRunWithFrozen(
	exitCode: number,
	output: string,
	forgiven: FrozenFailures | undefined,
): FrozenAwareVerdict {
	const base = judgeBunTestRun(exitCode, output);
	const failures = bunTestFailures(output);
	const { unfrozen, frozenPerFile } = applyAmnesty(failures, forgiven);
	const frozenSeen = failures.length - unfrozen.length;
	const summary = base.summary;
	if (summary === null) return { ...base, unfrozen, frozenSeen, frozenPerFile };
	const faults = bunRunnerFaults(bunRunnerOutcome(exitCode, output), failures.length);
	const ok = faults.length === 0 && unfrozen.length === 0 && !nothingRan(summary);
	const frozenNote = frozenSeen > 0 ? ` (${frozenSeen} frozen)` : '';
	const errorNote = summary.errors > 0 ? `, ${summary.errors} error(s) outside a test` : '';
	const unnamed = summary.fail - failures.length;
	const unnamedNote = unnamed > 0 ? `, ${unnamed} failure(s) with no (fail) line` : '';
	return {
		ok,
		summary,
		unfrozen,
		frozenSeen,
		frozenPerFile,
		detail: `${summary.pass} pass / ${unfrozen.length} fail${skipNote(summary)}${frozenNote}${errorNote}${unnamedNote}${ok || exitCode === 0 ? '' : ` (exit ${exitCode})`}`,
	};
}
