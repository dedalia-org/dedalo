/**
 * SOURCE-CENSUS BASELINES — generator and drift checker for the engine's AST census
 * ratchets (scripts/lib/source_census.ts, plan CODE_QUALITY_PLAN.md Q1.2/Q1.5/Q3.2/Q3.4/Q5.3/Q5.7).
 *
 *   bun run scripts/source_census_baseline.ts <id>                  # report + drift (exit 1 on drift)
 *   bun run scripts/source_census_baseline.ts <id> --check --json   # the bank's verdict
 *   bun run scripts/source_census_baseline.ts <id> --update         # re-freeze (only shrinks)
 *   bun run scripts/source_census_baseline.ts <id> --update --allow-regression --reason "<why>"
 *   … --baseline <path>   read/write another artifact (the ratchet_integrity probes)
 *   … --own <path,prefix/> the uncommitted engine files that are YOURS to bank
 *
 * <id>: catch_disposition_baseline | console_baseline | dynamic_import_tag_baseline |
 *       json_parse_cast_baseline | double_cast_baseline | path_confinement_baseline |
 *       lazy_scc_allowlist
 *
 * The writer REFUSES growth without `--allow-regression` and a validated `--reason`
 * (scripts/lib/per_file_ratchet.ts updateDecision; the lazy SCC list: allowlistDecision),
 * refuses a conflicted artifact outright, and refuses a zero-tier raise flag or not.
 *
 * THE WRITER MEASURES THE WORKING TREE, so before it writes it refuses a tree holding
 * uncommitted or untracked engine files (src/, tools/) not named with `--own`: in a shared
 * checkout those are another lane's work, and banking them would freeze code that is not
 * yours and may never land. Freeze from a clean export of the commit (`git archive`), or
 * name your own files. The gates themselves read the working tree too, like every ratchet
 * here: on a clean clone (CI) that IS the commit.
 *
 * HERMETIC: working-tree reads of src/ + tools/, `git ls-files` / `git status`; no DB, no
 * network.
 */

import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENGINE_SERVER_FLOOR } from '../test/helpers/door_census.ts';
import {
	allowlistDecision,
	LAZY_SCC_ALLOWLIST,
	LAZY_SCC_FIX,
	LAZY_SCC_ID,
	loadAllowlist,
	readAllowlist,
	sccDrift,
	sccVerdict,
	serializeAllowlist,
} from './lib/lazy_scc_allowlist.ts';
import {
	checkVerdict,
	computeDrift,
	formatDrift,
	hasDrift,
	loadBaseline,
	REPO_ROOT,
	readPreviousBaseline,
	serializeBaseline,
	updateDecision,
} from './lib/per_file_ratchet.ts';
import { emitRatchetCheck, wantsCheckJson } from './lib/ratchet_check.ts';
import { readFlagValue, readReasonArg } from './lib/reason_validator.ts';
import {
	type CensusRun,
	lazySccs,
	type PerFileCensus,
	perFileCensus,
	runCensus,
} from './lib/source_census.ts';

interface Invocation {
	id: string;
	path: string;
	update: boolean;
	flags: { allowRegression: boolean; reason: string | null };
	/** `--own`: the paths (a trailing `/` = a prefix) of uncommitted engine files to bank. */
	own: readonly string[];
	argv: readonly string[];
}

function invocation(argv: readonly string[], defaultPath: (id: string) => string): Invocation {
	const id = argv[0];
	if (id === undefined || id.startsWith('--')) {
		throw new Error('usage: source_census_baseline.ts <id> [--check [--json] | --update]');
	}
	const override = readFlagValue(argv, '--baseline');
	return {
		id,
		path: override ?? join(REPO_ROOT, defaultPath(id)),
		update: argv.includes('--update'),
		flags: { allowRegression: argv.includes('--allow-regression'), reason: readReasonArg(argv) },
		own: (readFlagValue(argv, '--own') ?? '').split(',').filter((path) => path !== ''),
		argv,
	};
}

/**
 * The paths of a `git status --porcelain=v1 -z` listing (a rename's second, old path
 * included: it is gone from the tree, which is a change too).
 */
export function porcelainPaths(listing: string): string[] {
	const entries = listing.split('\0').filter((entry) => entry !== '');
	const paths: string[] = [];
	for (let at = 0; at < entries.length; at++) {
		const entry = entries[at] as string;
		paths.push(entry.slice(3));
		// A rename or copy in EITHER column (index `R `, worktree ` R`) carries its old path next.
		if (/^(?:[RC]|.[RC])/.test(entry)) paths.push(entries[++at] ?? '');
	}
	return paths.filter((path) => path !== '');
}

/** Dirty engine `.ts` files not covered by `own` (an exact path, or a prefix ending in `/`). */
export function unownedDirty(dirty: readonly string[], own: readonly string[]): string[] {
	const owned = (path: string) =>
		own.some((mine) => (mine.endsWith('/') ? path.startsWith(mine) : path === mine));
	return dirty.filter((path) => path.endsWith('.ts') && !owned(path)).sort();
}

/** Uncommitted or untracked files under src/ and tools/ of the checkout at `root`. */
export function dirtyEngineFiles(root: string = REPO_ROOT): string[] {
	const status = spawnSync(
		'git',
		['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', 'src', 'tools'],
		{ encoding: 'utf8' },
	);
	if (status.status !== 0) throw new Error(`git status failed in ${root}: ${status.stderr}`);
	return porcelainPaths(status.stdout);
}

/** The refusal a write over another lane's uncommitted files gets, or null. */
export function dirtyTreeRefusal(dirty: readonly string[], own: readonly string[]): string | null {
	const foreign = unownedDirty(dirty, own);
	if (foreign.length === 0) return null;
	const shown = foreign.slice(0, 10).join(', ');
	const more = foreign.length > 10 ? ` (+${foreign.length - 10} more)` : '';
	return (
		`REFUSED: the working tree holds ${foreign.length} uncommitted engine file(s) not named with --own: ${shown}${more}. ` +
		"The writer measures the working tree; banking another lane's uncommitted code freezes what is not yours. " +
		'Freeze from a clean export of the commit (git archive), or name your own files with --own <path,prefix/>.'
	);
}

function writeOrRefuse(
	decision: { write: true; text: string } | { write: false; refusal: string },
	path: string,
	own: readonly string[],
): number {
	const refusal = decision.write ? dirtyTreeRefusal(dirtyEngineFiles(), own) : decision.refusal;
	if (refusal !== null || !decision.write) {
		console.error(refusal);
		return 1;
	}
	writeFileSync(path, decision.text);
	console.log(`wrote ${path}`);
	return 0;
}

/** A run that measured nothing: what a refusal that needs no measure is decided over. */
function emptyRun(): CensusRun {
	return { counts: new Map(), problems: [], sites: [], fingerprints: new Map(), scanned: 0 };
}

function runPerFile(call: Invocation): number {
	const census = perFileCensus(call.id);
	if (call.update) return updatePerFile(census, call);
	const run = runCensus(census);
	const baseline = loadBaseline(census, call.path);
	if (wantsCheckJson(call.argv))
		return emitRatchetCheck(checkVerdict(census, run, baseline, ENGINE_SERVER_FLOOR));
	const drift = computeDrift(census, run, baseline, ENGINE_SERVER_FLOOR);
	const total = [...run.counts.values()].reduce((sum, count) => sum + count, 0);
	console.log(
		`${census.id}: ${run.scanned} files scanned, ${total} counted across ${run.counts.size} files.`,
	);
	if (!hasDrift(drift)) return 0;
	console.error(formatDrift(census, drift));
	return 1;
}

/** `--update`: read the artifact BEFORE measuring, so a conflicted one is refused without the scan. */
function updatePerFile(census: PerFileCensus, call: Invocation): number {
	const previous = readPreviousBaseline(call.path);
	const run = previous.kind === 'unparseable' ? emptyRun() : runCensus(census);
	const decision = updateDecision(census, previous, run, call.flags);
	return writeOrRefuse(
		decision.write ? { write: true, text: serializeBaseline(decision.baseline) } : decision,
		call.path,
		call.own,
	);
}

function runLazyScc(call: Invocation): number {
	if (call.update) return updateLazyScc(call);
	const measured = lazySccs();
	const allowlist = loadAllowlist(call.path);
	if (wantsCheckJson(call.argv)) return emitRatchetCheck(sccVerdict(measured, allowlist));
	const drift = sccDrift(measured, allowlist);
	console.log(
		`${LAZY_SCC_ID}: ${measured.length} lazy knot(s), ${measured.flatMap((knot) => knot.members).length} files, ${measured.flatMap((knot) => knot.lazy_edges).length} lazy edges inside them.`,
	);
	const lines = [...drift.regressions, ...drift.improvements, ...drift.problems];
	if (lines.length === 0) return 0;
	console.error(`${lines.join('\n')}\nRe-freeze a shrink with ${LAZY_SCC_FIX}.`);
	return 1;
}

/** `--update`: read the allowlist BEFORE measuring, so a conflicted one is refused without the scan. */
function updateLazyScc(call: Invocation): number {
	const previous = readAllowlist(call.path);
	const measured = previous.kind === 'unparseable' ? [] : lazySccs();
	const decision = allowlistDecision(previous, measured, call.flags);
	return writeOrRefuse(
		decision.write ? { write: true, text: serializeAllowlist(decision.allowlist) } : decision,
		call.path,
		call.own,
	);
}

if (import.meta.main) {
	const argv = process.argv.slice(2);
	const call = invocation(argv, (id) =>
		id === LAZY_SCC_ID ? LAZY_SCC_ALLOWLIST : perFileCensus(id).baseline,
	);
	process.exit(call.id === LAZY_SCC_ID ? runLazyScc(call) : runPerFile(call));
}
