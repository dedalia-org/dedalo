/**
 * PARITY TIER CENSUS — the ONE measure of which parity tests fail today.
 *
 * It RUNS the tier (scripts/lib/tier_run.ts: `bun test` on test/parity's sorted file list, ~7 s, credless: ORACLE_MODE
 * defaults to `fixtures`) under bun's JUnit reporter and parses the report
 * into a per-file, per-TEST-NAME result set. Nothing else in the repo may
 * measure this: the generator (scripts/parity_baseline.ts) and the gate
 * (test/unit/parity_baseline_tripwire.test.ts) both import from here, because
 * a second implementation of the measure makes the ratchet worthless.
 *
 * WHY A SUBPROCESS. The tier's reds are the observable fact being frozen, and
 * the only honest way to know them is to run it. Parsing bun's own JUnit output
 * (rather than re-implementing a runner) keeps the key identical to what bun
 * prints: `<describe> > <describe> > <test name>`, per file.
 *
 * NOT hermetic: it executes the parity tier, which reads the frozen fixture
 * store and, for some gates, the suite database. It never writes the baseline.
 */

import { join } from 'node:path';
import { testDatabaseName } from '../../test/helpers/test_database.ts';
import { TEST_TIMEOUT_FLAG } from './test_flags.ts';

export const REPO_ROOT = join(import.meta.dir, '..', '..');

/** The tier under ratchet. One string, so a re-point is one edit. */
export const TIER_PATH = 'test/parity';

/**
 * The exact command the census runs (also quoted in failure messages).
 *
 * THE TIMEOUT IS PART OF THE MEASURE. Bun 1.4.0 ignores bunfig.toml's
 * `[test] timeout`, so a bare `bun test` runs under the built-in 5000 ms cap
 * while `bun run test` (and verify, and the CI tiers) now pass 30000 ms. If the
 * census kept the 5000 ms cap, the frozen parity floor and a developer's own run
 * would disagree about which parity tests are red — a slow gate would be red in
 * the ratchet and green on the desk, which makes the ratchet a liar. Same
 * constant, one import: scripts/lib/test_flags.ts.
 *
 * SO IS THE ORDER. The files run as one codepoint-sorted `./` list (see
 * `tierArgv`), never as `bun test test/parity` (readdir order, per host), so the
 * quoted command expands the same list the census ran.
 */
export const TIER_COMMAND = `bun test ${TEST_TIMEOUT_FLAG} $(bun scripts/lib/test_order.ts ${TIER_PATH})`;

/** Status of one test case, as JUnit reports it. */
export type CaseStatus = 'pass' | 'fail' | 'skip';

export interface ParityCase {
	/** Repo-relative file, e.g. `test/parity/count_differential.test.ts`. */
	file: string;
	/** Full name path: describe chain + test name, ' > '-joined (bun's own display form). */
	name: string;
	status: CaseStatus;
	/**
	 * WHAT THE FAILURE SAID — the body bun writes inside `<failure>`/`<error>`
	 * (message + stack), entity-decoded. Present only on a failing case whose
	 * report carried it. Kept so a drift report can print the first failing
	 * assertion per file: a red that names only its test has thrown away the
	 * one line that tells a host failure from a desk failure, and the JUnit file
	 * is deleted when the census returns (measured 2026-10-02: 123 NEW reds on a
	 * hosted db run, not one failure line in the log).
	 */
	failure?: string;
	/**
	 * The `expect` calls this case executed (bun's per-testcase `assertions`
	 * attribute), when the report carried it. Read by the isolated-gate mirror
	 * (test/helpers/isolated_gate.ts), which carries a child's count into the
	 * parent so the per-file assertion floor still sees it.
	 */
	assertions?: number;
}

/**
 * What one FILE reported, from the attributes bun stamps on its outermost
 * `<testsuite>`: how many cases, how many were skipped, and how many `expect`
 * calls actually executed. The third is the one no pass/fail count can see — a
 * test that `return`s before its first assertion is a PASS with
 * `assertions="0"` (GATE-09/GATE-26), and only this number notices.
 */
export interface FileCounts {
	tests: number;
	skipped: number;
	assertions: number;
}

export interface ParityRun {
	cases: ParityCase[];
	/** Distinct files that reported at least one case. */
	files: string[];
	totals: { tests: number; pass: number; fail: number; skip: number };
	/**
	 * Per-FILE counts (see {@link FileCounts}), keyed by repo-relative path — the
	 * substrate of the shrink-only assertion floor (suite_assertion_floor_tripwire).
	 * Taken from the file-level `<testsuite>` attributes, never summed from cases,
	 * so it is exactly what bun measured.
	 */
	perFile: Record<string, FileCounts>;
	/**
	 * The tail of what the child RUNNER said, kept for the vacuity path only.
	 *
	 * A tier that reports FEWER cases than it should has already thrown away the
	 * only thing that explains it: bun's own stderr, where an import-time throw,
	 * a collection-time `describe.if` and a crashed file all announce themselves.
	 * The census used to surface this ONLY when zero cases came back, so a run
	 * that half-ran — 254 of 382 on the hosted db tier, 2026-08-31 — printed a
	 * count and nothing else, and diagnosing it cost a CI cycle per guess.
	 * Undefined when the census was handed a report rather than running one.
	 */
	stderrTail?: string;
	/**
	 * What went wrong in the RUNNER that no case above carries (RCZ-257): an error outside a
	 * named test, a failure bun counted and did not name, an exit code its tally does not
	 * explain — scripts/lib/bun_test_verdict.ts `bunRunnerFaults`. `[]` = nothing. REQUIRED:
	 * a JUnit report alone ({@link JunitReport}) is not a run, so a door that parses one and
	 * never asks the runner does not compile.
	 */
	runnerFaults: string[];
}

/** What a JUnit file says, and no more: not yet a run (see {@link ParityRun.runnerFaults}). */
export type JunitReport = Omit<ParityRun, 'runnerFaults'>;

// ── JUnit parsing ────────────────────────────────────────────────────────────
// bun emits nested <testsuite> elements (file → describe → describe …) with
// <testcase> leaves; a failing case carries a <failure> child, a skipped one a
// <skipped> child. We only need the nesting names + those two markers, so a
// tag scanner is enough — and it cannot be fooled by the assertion diffs dumped
// inside <failure>, because those live in CDATA/text, never in a tag position.

const TAG = /<(\/?)(testsuites|testsuite|testcase|failure|skipped|error)\b([^>]*)>/g;

/** Decode the XML entities bun emits (named + numeric — `&#10;` is every newline of a failure). */
function decodeXml(value: string): string {
	return value
		.replaceAll('&lt;', '<')
		.replaceAll('&gt;', '>')
		.replaceAll('&quot;', '"')
		.replaceAll('&apos;', "'")
		.replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
			String.fromCodePoint(Number.parseInt(hex, 16)),
		)
		.replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
		.replaceAll('&amp;', '&');
}

function attr(raw: string, key: string): string | undefined {
	// JUnit attribute values are XML-escaped; only the entities bun emits matter.
	const m = new RegExp(`\\b${key}="([^"]*)"`).exec(raw);
	const value = m?.[1];
	if (value === undefined) return undefined;
	return decodeXml(value);
}

/** How much of one failure body a case keeps — enough for the assertion + the first frames. */
export const FAILURE_TEXT_MAX = 1500;

/** The three file-level counts, or null when any of them is absent / not a number. */
function fileCounts(raw: string): FileCounts | null {
	const read = (key: string): number | null => {
		const value = attr(raw, key);
		if (value === undefined || !/^\d+$/.test(value)) return null;
		return Number(value);
	};
	const tests = read('tests');
	const skipped = read('skipped');
	const assertions = read('assertions');
	if (tests === null || skipped === null || assertions === null) return null;
	return { tests, skipped, assertions };
}

function clip(text: string): string {
	return text.length > FAILURE_TEXT_MAX ? `${text.slice(0, FAILURE_TEXT_MAX)}…` : text;
}

/**
 * Parse a bun JUnit report into cases. Exported so the gate can prove the
 * measure SEES a failure (anti-vacuity), without running the tier twice.
 */
export function parseJunit(xml: string): JunitReport {
	const cases: ParityCase[] = [];
	// Stack of open <testsuite> names. The OUTERMOST one is the file; the rest
	// are the describe chain.
	const suites: string[] = [];
	let currentFile = '';
	let open: ParityCase | null = null;
	// Where the body of an open <failure>/<error> starts, plus its `message`
	// attribute as the fallback when the body is empty (self-closing).
	let failureBodyStart = -1;
	const perFile: Record<string, FileCounts> = {};

	TAG.lastIndex = 0;
	for (let m = TAG.exec(xml); m !== null; m = TAG.exec(xml)) {
		const closing = m[1] ?? '';
		const tag = m[2] ?? '';
		const rawAttrs = (m[3] ?? '').trimEnd();
		const isClose = closing === '/';
		// `[^>]*` swallows the trailing slash of a self-closing tag — take it back.
		const isSelf = rawAttrs.endsWith('/');
		const raw = isSelf ? rawAttrs.slice(0, -1) : rawAttrs;

		if (tag === 'testsuite') {
			if (isClose) {
				suites.pop();
				if (suites.length === 0) currentFile = '';
				continue;
			}
			const name = attr(raw, 'name') ?? '';
			if (suites.length === 0) {
				currentFile = attr(raw, 'file') ?? name;
				// The file-level wrapper carries the counts. A missing or non-numeric
				// attribute is NOT zero: zero would read as "asserted nothing" and
				// satisfy a floor of 0, so such a file is simply not recorded — the
				// floor gate then reports it as UNRECORDED, which is the honest state.
				const counts = fileCounts(raw);
				if (counts !== null) perFile[currentFile] = counts;
			}
			suites.push(name);
			continue;
		}

		if (tag === 'testcase') {
			if (isClose) {
				if (open !== null) cases.push(open);
				open = null;
				continue;
			}
			// suites[0] is the file-level wrapper — its name is the path, not a describe.
			const path = [...suites.slice(1), attr(raw, 'name') ?? ''].filter((s) => s.length > 0);
			const parsed: ParityCase = {
				file: currentFile,
				name: path.join(' > '),
				status: 'pass',
			};
			const asserted = attr(raw, 'assertions');
			if (asserted !== undefined && /^\d+$/.test(asserted)) parsed.assertions = Number(asserted);
			if (isSelf) cases.push(parsed);
			else open = parsed;
			continue;
		}

		if (open !== null && (tag === 'failure' || tag === 'error')) {
			if (!isClose) {
				open.status = 'fail';
				// The FIRST failure of a case is the one kept (bun writes one).
				if (open.failure === undefined) {
					const message = attr(raw, 'message');
					if (message !== undefined && message.length > 0) open.failure = clip(message);
					failureBodyStart = isSelf ? -1 : TAG.lastIndex;
				}
			} else if (failureBodyStart >= 0) {
				const body = decodeXml(xml.slice(failureBodyStart, m.index)).trim();
				if (body.length > 0) open.failure = clip(body);
				failureBodyStart = -1;
			}
			continue;
		}

		if (open !== null && !isClose && tag === 'skipped') open.status = 'skip';
	}

	const files = [...new Set(cases.map((c) => c.file))].sort();
	return {
		cases,
		files,
		perFile,
		totals: {
			tests: cases.length,
			pass: cases.filter((c) => c.status === 'pass').length,
			fail: cases.filter((c) => c.status === 'fail').length,
			skip: cases.filter((c) => c.status === 'skip').length,
		},
	};
}

/**
 * Run the parity tier and return its result set.
 *
 * The tier exits non-zero while it has reds — that is the whole premise here —
 * so the exit code ALONE is not the signal; it is judged against bun's own tally
 * (`runnerFaults`). A missing/empty report throws: it means the runner never got
 * to write one (a crash, a bad path), never "nothing failed".
 */
/**
 * THE CHILD MUST MEASURE THE SAME TIER THE GENERATOR DOES.
 *
 * This census is spawned from two very different places: a plain
 * `bun run scripts/parity_baseline.ts`, and a GATE running inside `bun test`.
 * `Bun.spawnSync` inherits the parent env, and the unit tier's preload injects
 * PER-RUN seams — a session store path, a canonical-restore SKIP flag, run-scoped
 * diffusion table names. Inherited, those make the child replay against a corpus
 * that was never restored: measured 2026-08-24, the nested run reported 169 reds
 * the standalone run does not have, and 86 of the frozen ones as no longer
 * failing. A baseline is then only valid in the context it was cut in, which is
 * no baseline at all.
 *
 * So the per-run seams are STRIPPED and the child's own preload establishes them
 * freshly.
 *
 * THE ADDRESSING MUST BE STRIPPED TOO — and keeping it was the whole bug
 * (diagnosed 2026-08-24). `test/preload/test_database.ts` REWRITES `DB_NAME` to
 * the suite database. So when the parent is itself `bun test`, the child inherits
 * `DB_NAME=<app>_test` and `testDatabaseName()` derives `<app>_test_test` — a
 * database that does not exist. Every DB-backed parity gate then dies, some at
 * module scope, which is exactly the recorded signature: a flood of reds the
 * standalone run does not have, PLUS frozen ones reported as "no longer failing"
 * because their file never reported at all. `test_media_root.ts` doubles
 * identically; the stray `../private/test_media/<app>_test_test/` tree those runs
 * left behind is that bug's debris.
 *
 * That is why stripping the six seams alone never closed the gap: the offending
 * keys were in the KEPT set, protected by the reasoning below — which is sound
 * about the goal and wrong about the mechanism. Refusing to touch an
 * installation is enforced by the child's OWN preloads, which unconditionally
 * repoint away from the app DB and arm the media-marker guard. It was never the
 * inherited env doing it. An operator's explicit `DEDALO_TEST_DATABASE` survives
 * the strip and short-circuits the derivation, so that path is unchanged.
 *
 * `ORACLE_MODE` is PINNED rather than defaulted: it only defaults to `fixtures`,
 * so a shell that once ran a harvest would silently make the census measure a
 * different tier than the baseline was frozen against.
 *
 * EXPORTED because `scripts/test_baseline.ts` spawns child `bun test` runs with
 * exactly the same launch-context hazard (a parent test run's rewritten DB_NAME
 * derives `<app>_test_test` in the child) and must strip exactly the same keys.
 * One list, one strip function — a seam added here protects both spawners; a
 * second copy would drift the day the next seam key lands.
 */
export const PER_RUN_SEAMS = [
	'DEDALO_SESSION_DB_PATH',
	'DEDALO_TEST_SKIP_CANONICAL_RESTORE',
	'DEDALO_TEST_DB_DISABLE',
	'DIFFUSION_ACTIVITY_TABLE',
	'DIFFUSION_JOBS_TABLE',
	'DEDALO_TS_STATE_PATH',
	// The addressing keys. Stripped because the child is handed an EXPLICIT name
	// (DEDALO_TEST_DATABASE, set in childEnv below) rather than left to re-derive:
	// inherited from a parent `bun test` these are already the suite's, and
	// re-deriving on top of them doubles the `_test` suffix.
	'DB_NAME',
	'DEDALO_DATABASE_CONN',
	'DEDALO_TEST_MEDIA_ROOT',
] as const;

export function childEnv(): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env };
	for (const key of PER_RUN_SEAMS) delete env[key];
	// THE CHILD MAY NOT RE-DERIVE ITS DATABASE (2026-08-31).
	//
	// With the addressing keys stripped, the child's `testDatabaseName()` falls back to
	// `readEnv('DB_NAME')`, and readEnv's last resort is ../private/.env. A developer has
	// that file, so the child re-derived `<app>_test` and everything worked. The hosted db
	// tier has no such file BY DESIGN (scripts/ci/db_tier.sh composes its whole environment
	// in-process), so the same code reached the literal fallback `dedalo_ts_test` — a
	// database nothing creates. Every DB-backed parity gate then ran against a database
	// that does not exist: MEASURED 254 of 382 cases, 60 pass, and the tier's own size
	// floor was the only thing that noticed.
	//
	// So the address is resolved HERE, where the parent still knows which database it is
	// measuring, and passed explicitly. Safe in a `bun test` parent because the preload
	// pins the same key (test/preload/test_database.ts), so this reads the suite name back
	// instead of re-suffixing it — the double-suffix the seams exist to prevent.
	env.DEDALO_TEST_DATABASE = testDatabaseName();
	env.ORACLE_MODE = 'fixtures';
	// The marker the recursion guard in `runTier` reads. Set on the CHILD, so a census
	// that spawns a tier containing its own caller is refused one level down instead of
	// forking forever.
	env.DEDALO_TIER_CENSUS_RUNNING = '1';
	return env;
}
