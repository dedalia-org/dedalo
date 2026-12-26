/**
 * The operator CLI of the observer mirror sweep (scripts/observer_reconcile.ts):
 * its closed argument list, the shrink-budget verdict and the exit code.
 *
 * Two laws, both about what runs BEFORE a write:
 *  - an argument nobody recognises never narrows to "no scope" (RDA-209): in the
 *    kernel a null scope IS the whole installation;
 *  - `--apply --budget` judges the budget on a dry run and applies only within it
 *    (RDA-198): judged on the applying sweep, the verdict came after the deletion.
 * And one about the output: with --json, stdout holds one JSON object per line in EVERY
 * pass, the applying one included (RDA-986); a run of two passes says which in `pass`.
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
import { registerCliWriteHooks } from './cli_write_hooks.ts';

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
	async sweep(options) {
		if (options.apply === true) await registerCliWriteHooks();
		return await reconcileObserverMirrors(options);
	},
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
	pass?: 'census' | 'apply',
): Promise<SweptCensus> {
	const say = (line: object) => console.log(JSON.stringify({ ...line, pass }));
	const unswept: UnsweptMirror[] = [];
	const summary = await deps.sweep({
		apply,
		onlyObserver: request.onlyObserver,
		onlySection: request.onlySection,
		onlyId: request.onlyId,
		log: request.json ? undefined : (line) => console.log(line),
		onRecord: request.json ? say : undefined,
		onUnswept: (mirror) => unswept.push(mirror),
	});
	// The records whose recompute THREW (RCZ-085): one JSON object each on the
	// machine channel — the human lines that name them are suppressed there.
	for (const failed of request.json ? summary.failedRecords : []) {
		say({ ...failed, refusal: 'recompute_failed' });
	}
	for (const mirror of request.json ? unswept : []) {
		say({ ...mirror, refusal: 'not_swept' });
	}
	// --json owns stdout; the human summary goes to stderr so a piped census stays
	// parseable while an operator still sees the totals.
	const report = `${totalsLine(summary, apply, pass)}${unsweptNote(unswept)}`;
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

type SummaryNote = (summary: ReconcileSummary, apply: boolean) => string;

/**
 * How the closing line says EACH field of the summary (RDA-1657: `reindexed` and
 * `notHostSlots` were counted and never said, so a sweep that rewrote only ancestor indexes
 * read as "0 drifted — 0 repaired"). Keyed by the summary's own fields: a new one does not
 * compile until it is said here, or named as part of another field's words.
 */
const SUMMARY_NOTES: Record<keyof ReconcileSummary, SummaryNote | 'always said' | 'said beside'> = {
	tuples: 'always said',
	candidates: 'always said',
	drifted: 'always said',
	repaired: 'always said',
	shrinksSkipped: 'always said',
	reindexed: ({ reindexed }, apply) =>
		`${reindexed} record(s) whose ancestor search index ${apply ? 'was rewritten' : 'would be rewritten'}`,
	droppedRecords: (summary) =>
		`DROPS: ${summary.droppedLocators} locator(s) across ${summary.droppedRecords} record(s)`,
	droppedLocators: 'said beside',
	degradedSeedRecords: (summary) =>
		`${summary.degradedSeedRecords} record(s) with a DEGRADED SEED (drops withheld)`,
	sublawRefused: (summary) =>
		`${summary.sublawRefused} tuple(s) REFUSED (external value law refused — not swept)`,
	bigResultRefused: (summary) =>
		`${summary.bigResultRefused} record(s) at the >2000-reference FREEZE (computed, not written)`,
	notHostSlots: (summary) =>
		`${summary.notHostSlots} stored slot(s) on sections that do not declare the observer (left untouched)`,
	recomputeFailed: (summary) =>
		`${summary.recomputeFailed} record(s) whose recompute THREW — not reconciled: ${failedRecordsSentence(summary.failedRecords, 10)}`,
	failedRecords: 'said beside',
};

/** The closing line: the counts that are always said, then each non-zero one. */
function totalsLine(summary: ReconcileSummary, apply: boolean, pass?: 'census' | 'apply'): string {
	const advice = pass === 'census' ? 'judged before anything is written' : 'pass --apply to repair';
	const outcome = apply
		? ` — ${summary.repaired} repaired, ${summary.shrinksSkipped} shrink(s) held`
		: ` — dry-run, ${advice}`;
	const said = Object.entries(SUMMARY_NOTES).flatMap(([field, note]) =>
		typeof note === 'function' && Number(summary[field as keyof ReconcileSummary]) > 0
			? [`; ${note(summary, apply)}`]
			: [],
	);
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
	const census = await sweepAndReport(request, false, deps, request.apply ? 'census' : undefined);
	if (!withinBudget(census.summary, deps.budget())) return 1;
	// A recompute that threw is outside the census: its drops were not judged.
	const failed = census.summary.recomputeFailed;
	if (request.apply && failed > 0)
		console.error(`\nNothing was written: ${failed} record(s) could not be judged.`);
	if (!request.apply || failed > 0) return exitOf(census);
	return exitOf(await sweepAndReport(request, true, deps, 'apply'));
}

/** 0 only when every mirror asked about was judged, as `scripts/reconcile.ts run observer_mirrors`. */
function exitOf({ summary, unswept }: SweptCensus): number {
	const unjudged = summary.recomputeFailed + summary.sublawRefused + unswept.length;
	return unjudged > 0 ? 1 : 0;
}
