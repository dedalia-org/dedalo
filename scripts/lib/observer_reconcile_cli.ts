/**
 * The operator CLI of the observer mirror sweep (scripts/observer_reconcile.ts):
 * its closed argument list, the shrink-budget verdict and the exit code.
 *
 * Two laws, both about what runs BEFORE a write:
 *  - an argument nobody recognises never narrows to "no scope" (RDA-209): in the
 *    kernel a null scope IS the whole installation;
 *  - `--apply --budget` judges the budget on a dry run and applies only within it
 *    (RDA-198): judged on the applying sweep, the verdict came after the deletion.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	exceedsShrinkBudget,
	failedRecordsSentence,
	type ReconcileOptions,
	type ReconcileSummary,
	reconcileObserverMirrors,
	type ShrinkBudget,
} from '../../src/core/section/record/observer_reconcile.ts';

const BUDGET_PATH = join(import.meta.dir, '..', '..', 'engineering', 'observer_shrink_budget.json');

const SWITCHES = ['--apply', '--json', '--budget'] as const;
const SCOPES = ['--observer', '--section', '--id'] as const;

/** Exit code of a refused command line: nothing was read or written. */
export const EXIT_USAGE = 2;

/** One parsed command line. A null scope is the whole installation. */
export interface ReconcileCliRequest {
	apply: boolean;
	json: boolean;
	budget: boolean;
	onlyObserver: string | null;
	onlySection: string | null;
	onlyId: number | null;
}

/** What the CLI runs with (tests inject the sweep and the budget). */
export interface ReconcileCliDeps {
	sweep(options: ReconcileOptions): Promise<ReconcileSummary>;
	budget(): ShrinkBudget;
}

const realDeps: ReconcileCliDeps = {
	sweep: (options) => reconcileObserverMirrors(options),
	budget: () => JSON.parse(readFileSync(BUDGET_PATH, 'utf8')) as ShrinkBudget,
};

/** The command line, or the sentence that refuses it. */
export function parseReconcileArgs(argv: readonly string[]): ReconcileCliRequest | string {
	const given = new Map<string, string>();
	for (let at = 0; at < argv.length; at++) {
		const flag = argv[at] as string;
		if (given.has(flag)) return `${flag} is given twice`;
		if ((SWITCHES as readonly string[]).includes(flag)) {
			given.set(flag, '');
			continue;
		}
		if (!(SCOPES as readonly string[]).includes(flag)) return `unknown argument '${flag}'`;
		at += 1;
		const value = argv[at] ?? '';
		if (value.trim() === '' || value.startsWith('--')) return `${flag} needs a value`;
		given.set(flag, value);
	}
	const id = given.get('--id');
	if (id !== undefined && !/^[1-9][0-9]*$/.test(id)) return `--id '${id}' is not a record id`;
	return {
		apply: given.has('--apply'),
		json: given.has('--json'),
		budget: given.has('--budget'),
		onlyObserver: given.get('--observer') ?? null,
		onlySection: given.get('--section') ?? null,
		onlyId: id === undefined ? null : Number(id),
	};
}

/** A declared mirror the kernel could not judge. */
export type UnsweptMirror = Parameters<NonNullable<ReconcileOptions['onUnswept']>>[0];

/** What one sweep left behind that no exit 0 may cover. */
interface SweptCensus {
	summary: ReconcileSummary;
	/** The mirrors the sweep could not judge: a refused law, an unresolved host (RDA-1656). */
	unswept: UnsweptMirror[];
}

/** One sweep, reported. --json is a MACHINE channel: one object per line, no human lines. */
async function sweepAndReport(
	request: ReconcileCliRequest,
	apply: boolean,
	deps: ReconcileCliDeps,
): Promise<SweptCensus> {
	const unswept: UnsweptMirror[] = [];
	const summary = await deps.sweep({
		apply,
		onlyObserver: request.onlyObserver,
		onlySection: request.onlySection,
		onlyId: request.onlyId,
		log: request.json ? undefined : (line) => console.log(line),
		onRecord: request.json ? (record) => console.log(JSON.stringify(record)) : undefined,
		onUnswept: (mirror) => unswept.push(mirror),
	});
	// The records whose recompute THREW (RCZ-085): one JSON object each on the
	// machine channel — the human lines that name them are suppressed there.
	for (const failed of request.json ? summary.failedRecords : []) {
		console.log(JSON.stringify({ ...failed, refusal: 'recompute_failed' }));
	}
	for (const mirror of request.json ? unswept : []) {
		console.log(JSON.stringify({ ...mirror, refusal: 'not_swept' }));
	}
	// --json owns stdout; the human summary goes to stderr so a piped census stays
	// parseable while an operator still sees the totals.
	const report = `${totalsLine(summary, apply)}${unsweptNote(unswept)}`;
	if (request.json) console.error(report);
	else console.log(report);
	return { summary, unswept };
}

/** The mirrors nobody judged, by name: their stored values are neither right nor wrong here. */
function unsweptNote(unswept: readonly UnsweptMirror[]): string {
	if (unswept.length === 0) return '';
	const named = unswept.map(
		({ observerTipo, hostSection, reason }) =>
			`${observerTipo} @ ${hostSection ?? 'no section'} (${reason})`,
	);
	return `; NOT JUDGED: ${named.join(', ')} — fix the observer in the ontology, then run this again`;
}

/** The closing line: the counts that are always said, then each non-zero one. */
function totalsLine(summary: ReconcileSummary, apply: boolean): string {
	const outcome = apply
		? ` — ${summary.repaired} repaired, ${summary.shrinksSkipped} shrink(s) held`
		: ' — dry-run, pass --apply to repair';
	const notes: [number, string][] = [
		[
			summary.droppedRecords,
			`DROPS: ${summary.droppedLocators} locator(s) across ${summary.droppedRecords} record(s)`,
		],
		[
			summary.degradedSeedRecords,
			`${summary.degradedSeedRecords} record(s) with a DEGRADED SEED (drops withheld)`,
		],
		[
			summary.sublawRefused,
			`${summary.sublawRefused} tuple(s) REFUSED (external value law refused — not swept)`,
		],
		[
			summary.bigResultRefused,
			`${summary.bigResultRefused} record(s) at the >2000-reference FREEZE (computed, not written)`,
		],
		[
			summary.recomputeFailed,
			`${summary.recomputeFailed} record(s) whose recompute THREW — not reconciled: ${failedRecordsSentence(summary.failedRecords, 10)}`,
		],
	];
	const said = notes.filter(([count]) => count > 0).map(([, note]) => `; ${note}`);
	return `\nTOTAL: ${summary.tuples} tuple(s), ${summary.candidates} candidate(s), ${summary.drifted} drifted${outcome}${said.join('')}`;
}

/** Judge a dry run against the budget and say the verdict. */
function withinBudget(summary: ReconcileSummary, budget: ShrinkBudget): boolean {
	const reasons = exceedsShrinkBudget(summary, budget);
	if (reasons.length === 0) {
		console.error(
			`\nShrink budget OK: ${summary.droppedLocators}/${budget.maxDroppedLocators} locator(s), ${summary.droppedRecords}/${budget.maxDroppedRecords} record(s).`,
		);
		return true;
	}
	console.error(
		`\nSHRINK BUDGET BUSTED (${BUDGET_PATH}):\n  - ${reasons.join('\n  - ')}\n` +
			'Nothing was written. Do NOT --apply. Classify the drops by cause first (--json), and\n' +
			'raise the budget only once every drop is verified genuine.',
	);
	return false;
}

/** Run one command line; answers the process exit code. */
export async function runReconcileCli(
	argv: readonly string[],
	deps: ReconcileCliDeps = realDeps,
): Promise<number> {
	const request = parseReconcileArgs(argv);
	if (typeof request === 'string') {
		console.error(
			`observer_reconcile: ${request}. Nothing was read or written.\n` +
				'Usage: bun scripts/observer_reconcile.ts [--observer <tipo>] [--section <tipo>] [--id <n>] [--json] [--budget] [--apply]',
		);
		return EXIT_USAGE;
	}
	if (!request.budget) return exitOf(await sweepAndReport(request, request.apply, deps));
	const census = await sweepAndReport(request, false, deps);
	if (!withinBudget(census.summary, deps.budget())) return 1;
	// A recompute that threw is outside the census: its drops were not judged.
	if (!request.apply || census.summary.recomputeFailed > 0) return exitOf(census);
	return exitOf(await sweepAndReport({ ...request, json: false }, true, deps));
}

/** 0 only when every mirror asked about was judged, as `scripts/reconcile.ts run observer_mirrors`. */
function exitOf({ summary, unswept }: SweptCensus): number {
	const unjudged = summary.recomputeFailed + summary.sublawRefused + unswept.length;
	return unjudged > 0 ? 1 : 0;
}
