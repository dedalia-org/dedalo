/**
 * COMPARE A CANDIDATE RUN TO THE RECORDED CAMPAIGN (`bun run test:baseline:compare`).
 *
 *   bun run test:baseline:compare <junit file|dir>… [--expect-fixed] [--out-dir <dir>]
 *
 * Applies the four acceptance assertions (engineering/test_baseline/README.md) to a
 * candidate's JUnit output — e.g. the per-bin XML of
 * `bun run test:shard --junit-dir=<dir>` — against a COMPLETE full-suite campaign
 * recorded at the SAME commit (`--out-dir` names it; default the committed home).
 * Exit 1 on any violation, on any runner fault in a bin, and on a report no runner
 * outcome judges (a bare JUnit file: P3-16 — `compareVerdict`). A fail → pass is red too: the README's assertion 4 needs a
 * human ledger line, which a tool cannot verify. `--expect-fixed` is the STRICT form
 * for a candidate that keeps each file's test order (the shard runner does): the
 * expectation is the FIXED-order runs alone and only FLAPPING keys are quarantined — an
 * ORDER_SENSITIVE key moved by `--randomize` is still a key the candidate must reproduce.
 *
 * Its own CLI, apart from scripts/test_baseline.ts, ON PURPOSE: the comparison lists a
 * directory of reports, and test_baseline_tripwire imports that library — a lister there
 * makes the gate a walker by reach (census_derivation_tripwire). The pure comparator
 * (`compareCandidate`) stays in the library, where the gate drives it.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { junitReportsIn } from './lib/junit_reports.ts';
import { SHARD_PLAN_LITERAL, shardedRunnerFaults, shardedRunReports } from './lib/tier_run.ts';
import {
	assertOrderSensitiveArtifact,
	assertRunsArtifact,
	compareCandidate,
	compareVerdict,
	DEFAULT_ARTIFACT_DIR,
	gitHead,
	keyFile,
	parseJunitCases,
	REPO_ROOT,
	readJsonIfExists,
} from './test_baseline.ts';

interface CompareOptions {
	compare: string[];
	expectFixed: boolean;
	outDir: string | null;
}

function parseArgs(argv: readonly string[]): CompareOptions {
	const options: CompareOptions = { compare: [], expectFixed: false, outDir: null };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] as string;
		if (arg === '--expect-fixed') options.expectFixed = true;
		else if (arg === '--out-dir') {
			const value = argv[++i];
			if (value === undefined) throw new Error('--out-dir needs a value');
			options.outDir = value;
		} else if (arg.startsWith('--')) throw new Error(`unknown argument: ${arg}`);
		else options.compare.push(arg);
	}
	if (options.compare.length === 0) throw new Error('name at least one JUnit file or directory');
	return options;
}

/** The candidate's reports, the runner faults of the judged ones, and the ones no judge could read. */
export interface Candidate {
	reports: string[];
	runnerFaults: string[];
	unjudged: string[];
}

/**
 * Every `*.xml` a --compare argument names: the file itself, or a directory's. Exported so
 * the gate plants it (tier_file_order_tripwire): a bare report is UNJUDGED, a shard
 * directory's faulted bin is a runner fault — either one withholds EQUAL (compareVerdict).
 */
export function candidateReports(paths: string[], cwd = process.cwd()): Candidate {
	const candidate: Candidate = { reports: [], runnerFaults: [], unjudged: [] };
	for (const raw of paths) {
		const path = resolve(cwd, raw);
		if (!statSync(path).isDirectory()) {
			candidate.reports.push(path);
			candidate.unjudged.push(raw);
			continue;
		}
		// A shard runner's directory is read through ITS protocol — planned bins only,
		// refused on a missing bin or an invalid verdict (template contact, interrupt),
		// and each bin judged by the shared runner judge (P3-16): an EQUAL here is the
		// licence to shard, so it must never be granted by a run the gate would refuse.
		const sharded = existsSync(join(path, SHARD_PLAN_LITERAL));
		const inDir = sharded ? shardedRunReports(path, `in ${raw}`) : junitReportsIn(path);
		if (inDir.length === 0)
			throw new Error(`--compare ${raw}: the directory holds no *.xml report`);
		candidate.reports.push(...inDir);
		if (sharded) candidate.runnerFaults.push(...shardedRunnerFaults(inDir));
		else candidate.unjudged.push(raw);
	}
	return candidate;
}

/** Print the verdict's lines and the files that moved; the exit code (0 only for EQUAL). */
export function printVerdict(
	result: ReturnType<typeof compareCandidate>,
	verdict: ReturnType<typeof compareVerdict>,
): number {
	for (const line of verdict.lines) console.log(`  ${line}`);
	const files = [...new Set(result.violations.map((v) => keyFile(v.key)))].sort();
	if (files.length > 0) {
		console.log(`\nNOT EQUAL — ${files.length} file(s) moved:`);
		for (const file of files) console.log(`  ${file}`);
	} else if (!verdict.equal) {
		console.log('\nNOT EQUAL — the keys match, but the run was not judged clean (see above).');
	}
	if (!verdict.equal) return 1;
	console.log('EQUAL — the candidate matches the baseline on every non-quarantined key.');
	return 0;
}

/**
 * Compare the candidate reports named on the command line with the expected baseline, and
 * JUDGE the run that produced them: matching keys are EQUAL only over a judged, fault-free
 * run (compareVerdict). Exported with printVerdict so the gate plants the whole path a
 * --compare takes (test_baseline_tripwire): a bare report, or a faulted shard bin, over
 * keys that all match must still exit 1.
 */
export function judgeCandidate(
	expected: Parameters<typeof compareCandidate>[0],
	quarantine: ReadonlySet<string>,
	paths: string[],
	cwd = process.cwd(),
) {
	const candidate = candidateReports(paths, cwd);
	const reports = candidate.reports;
	const cases = reports.flatMap((path) => parseJunitCases(readFileSync(path, 'utf8')));
	const result = compareCandidate(expected, quarantine, cases);
	const verdict = compareVerdict(result, candidate.runnerFaults, candidate.unjudged);
	return { reports, cases, result, verdict };
}

function runCompare(options: CompareOptions): number {
	const outDir =
		options.outDir === null ? DEFAULT_ARTIFACT_DIR : resolve(REPO_ROOT, options.outDir);
	const runsRaw = readJsonIfExists(join(outDir, 'runs.json'));
	if (runsRaw === undefined)
		throw new Error(`--compare: no runs.json in ${outDir} — record a campaign first`);
	const artifact = assertRunsArtifact(runsRaw);
	if (!artifact.complete)
		throw new Error('--compare: the recorded campaign is INCOMPLETE — finish it with --resume');
	if (artifact.files !== null)
		throw new Error('--compare: the recorded campaign is file-scoped, not the full suite');
	const commit = gitHead();
	if (artifact.commit !== commit) {
		throw new Error(
			`--compare: the campaign is at ${artifact.commit.slice(0, 12)} but HEAD is ${commit.slice(0, 12)} — a candidate compares against a baseline of the SAME commit.`,
		);
	}
	const orderRaw = readJsonIfExists(join(outDir, 'order_sensitive.json'));
	if (orderRaw === undefined) throw new Error(`--compare: no order_sensitive.json in ${outDir}`);
	const quarantine = new Set(
		assertOrderSensitiveArtifact(orderRaw)
			.entries.filter((e) => !options.expectFixed || e.classification === 'FLAPPING')
			.map((e) => e.key),
	);
	const expected = options.expectFixed
		? { keys: artifact.keys, runs: artifact.runs.filter((r) => r.kind === 'fixed') }
		: artifact;

	const { reports, cases, result, verdict } = judgeCandidate(expected, quarantine, options.compare);

	console.log(
		`compare: ${reports.length} report(s), ${cases.length} candidate cases vs ${artifact.keys.length} baseline keys at ${commit.slice(0, 12)}${options.expectFixed ? ' (expect-fixed)' : ''} — compared ${result.compared}, quarantined ${result.quarantined}, violations ${result.violations.length}`,
	);
	for (const v of result.violations) {
		console.log(`  ${v.assertion} ${v.baseline}→${v.candidate} ${v.key}`);
	}
	return printVerdict(result, verdict);
}

if (import.meta.main) {
	try {
		process.exit(runCompare(parseArgs(process.argv.slice(2))));
	} catch (error) {
		console.error(
			`test_baseline_compare: ${error instanceof Error ? error.message : String(error)}`,
		);
		process.exit(1);
	}
}
