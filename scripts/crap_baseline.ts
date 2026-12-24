/**
 * CRAP / CYCLOMATIC-COMPLEXITY BASELINE — generator and drift checker.
 *
 *   bun run scripts/crap_baseline.ts --check    # print drift, exit 1 if any
 *   bun run scripts/crap_baseline.ts --update   # rewrite the JSON baseline
 *   bun run scripts/crap_baseline.ts --report   # human view, never fails
 *   bun run scripts/crap_baseline.ts --check --json   # the bank's verdict (checkVerdict)
 *
 * ── WHAT THIS IS ─────────────────────────────────────────────────────────────
 * CRAP(m) = comp² × (1 − cov)³ + comp, so at full coverage CRAP == comp and a
 * "CRAP ≤ 6" rule is a HARD cyclomatic cap of 6. A large share of the engine's
 * functions exceed 6 today (exact census: the `summary` block of the baseline),
 * so a flat cap can never pass. What is enforceable is a SHRINK-ONLY RATCHET:
 * every file over the cap is frozen at the complexity it has today, and may
 * only get simpler. A SECOND DIMENSION rides the same machinery: function
 * LENGTH (AST span, LENGTH_CAP lines) — a god function is long before it is
 * branchy, and slicing a god FILE by line count fixes no god function.
 *
 * ── WHAT IT DOES NOT DO (say this out loud, it is the part readers assume) ───
 *  - It does NOT compute a CRAP score and it measures NO coverage. The cap is
 *    derived from CRAP's BEST CASE (cov = 1); this tree is at ~85% LINE
 *    coverage, so the gate is strictly WEAKER than a real CRAP ≤ 6.
 *  - It does NOT cover the whole repo. The scan roots are all of `src/` and every
 *    `tools/<tool>/server/`. scripts/ (including THIS file and the metric it
 *    imports), test/, publication/ and client/ are UNGATED — a new branchy
 *    module in any of them passes untouched.
 *  - It measures `*.ts` only. Other source under the roots is outside the
 *    metric; that set is enumerated by `unmeasuredSources()` and PINNED by the
 *    gate, so it is disclosed rather than silent.
 *  - A MOVE or a SPLIT is recognized, not escaped (packDebt): the debt is an
 *    identity-free MASS — every over-cap function's excess over the cap — and a
 *    new state is accepted without the flag only if each of its over-cap
 *    functions packs into a frozen slot. A function moved to a new file fits its
 *    own slot; a god function decomposed into pieces still over the cap fits
 *    the slot it vacated. Packing only proves nothing GREW; the numbers cannot
 *    tell a move or a split from a TRADE (one function simplified, an
 *    unrelated one made worse or born over the cap, paid for by the first).
 *    So a change that only packs — a newly listed file, a count that rose, a
 *    value that rose at its rank (relocationEvents) — is admitted WITHOUT the
 *    flag but NOT without `--reason` naming what moved where, written into the
 *    ledger. What still passes silently, said out loud: a trade the sorted
 *    histogram cannot see — a listed function made worse below its file's
 *    max while another over-cap function of at least that excess vanished.
 *
 * The measurement lives in ONE place — scripts/lib/complexity.ts. This
 * generator and the tripwire gate both import it, so the number the gate
 * enforces is by construction the number this file wrote. Read that module's
 * header for the metric and every edge-case decision.
 *
 * ── COMPLIANCE IS ONE COMMAND ────────────────────────────────────────────────
 * Lowered a function's complexity? Run:
 *
 *     bun run scripts/crap_baseline.ts --update
 *
 * and commit the baseline alongside the refactor. That is the whole workflow.
 * `--check` is red for BOTH directions on purpose:
 *   - a file ABOVE its entry is a REGRESSION — fix the code, never the number;
 *   - a file BELOW its entry (or gone, or now at/under the cap) is a STALE
 *     entry — it makes the ratchet look stricter than it is and would let the
 *     file silently regress back up. Prune it with --update.
 *
 * `--update` REFUSES to launder a regression. Plain `--update` may only lower
 * or remove entries; raising one, or freezing a brand-new over-cap file,
 * requires the explicit `--allow-regression` flag. That is what keeps the
 * reflexive "gate is red, run the fix command" path from silently absorbing the
 * very growth this ratchet exists to stop: the developer has to type the word
 * regression, and the diff then carries a raised number that a reviewer sees.
 * `--allow-regression` also REQUIRES `--reason "<text>"`: the reason is
 * validated by the one shared validator and written into the baseline's
 * `ledger`, where the gate reads it (a commit message is read by no gate).
 *
 * ── WHAT THE BASELINE IS KEYED BY, AND WHAT THAT DOES NOT CATCH ─────────────
 * Entries are keyed by FILE, not by function, and hold that file's MAXIMUM
 * function complexity (`files`) or LONGEST function span (`lengths`). Function names are unstable (anonymous callbacks, IIFEs,
 * class-property arrows) and reordering or renaming inside a file must not
 * churn the baseline — so names and line numbers are message-only and never
 * baseline material.
 *
 * The honest limitation of that choice, stated rather than hidden: inside a
 * file already listed at N, a NEW function at complexity < N does not move the
 * per-file max and so passes the per-file rule. What still catches it is the
 * DEBT MASS (packDebt): a new over-cap function is excess that must fit in a
 * frozen slot, and with nothing retired in the same change it fits nowhere.
 * The two together are the gate: per-file max stops any single listed file's
 * worst function getting worse, the mass stops the debt growing anywhere.
 *
 * ── WHICH CENSUS NUMBERS ARE ASSERTED, AND WHY NOT ALL ──────────────────────
 * `functionsOverCap`, `filesOverCap`, `functionsOverLength` and the two mass
 * totals (`complexityExcess`, `lengthExcess`) are ASSERTED exactly against the
 * measurement, and the `debt` histograms too. A rise in a COUNT is growth only
 * when the mass does not pack — a decomposition legitimately raises counts
 * while it lowers the mass. `files`, `functions` and `filesOverLength` are
 * ADVISORY — recorded for the human reading the artifact, never compared.
 * They carry no debt information at all, and asserting them made the gate
 * red on ANY added or removed file or function (a 4-complexity helper did it),
 * whose only offered remedy was a blanket regeneration — training exactly the
 * reflex that could absorb a real regression. Vacuity, the reason the census
 * existed, is covered directly instead by CENSUS_FLOORS below.
 *
 * ── HERMETIC ────────────────────────────────────────────────────────────────
 * AST-only: no DB, no network, no coverage run, no clock, no randomness. It
 * reads only tracked source under the scan roots and finishes in a few
 * seconds, so it is eligible for the hermetic CI tier. Deterministic across
 * machines: paths are repo-relative with forward slashes and every list is
 * sorted, so a macOS run and a debian-slim container write identical bytes.
 */

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	byPath,
	COMPLEXITY_CAP,
	type ComplexitySummary,
	type FileComplexity,
	LENGTH_CAP,
	REPO_ROOT,
	scanTree,
	summarize,
	unmeasuredSourceFiles,
} from './lib/complexity.ts';
import {
	classifyCount,
	emitRatchetCheck,
	type RatchetCheck,
	wantsCheckJson,
} from './lib/ratchet_check.ts';
import { readFlagValue, readReasonArg, thinReasonProblem } from './lib/reason_validator.ts';

/**
 * The measured trees: ALL of the engine (`src/` — core, ai, config, diffusion,
 * external, tld, the boot files) and every tool's server (`tools/<tool>/server/`:
 * the walk is rooted at `tools/` and narrowed by TOOL_SERVER_PREFIX, because a
 * tool's js/, css/ and register.json are client and data, not engine code).
 * Widened from `src/core` on 2026-12-20 (plan Q3.1): the worst functions of the
 * engine lived outside the old root, ungated. The two walks are written out in
 * `measure()` / `unmeasuredSources()` as literal roots, so the census registry
 * (census_derivation_tripwire) reads exactly what they are fed.
 */
export const TOOL_SERVER_PREFIX = '*/server/';

/** The scope as the artifact records it (`root`). */
export const SCAN_ROOT = 'src + tools/*/server';

/** True when a repo-relative file lies under one of the expanded scan roots. */
export function isUnderScanRoots(file: string): boolean {
	return file.startsWith('src/') || /^tools\/[^/]+\/server\//.test(file);
}

/**
 * Anti-vacuity floors, deliberately far BELOW the measured census so ordinary
 * churn never trips them. They exist because every other check here is of the
 * form "this violation list is empty": a broken glob or a moved scan root would
 * make all of them pass having inspected nothing. Fix the scanner, never the
 * floor.
 */
export const CENSUS_FLOORS = { files: 900, functions: 18000 } as const;

/** Source under the scan roots that the metric does NOT measure. See computeDrift. */
export function unmeasuredSources(): string[] {
	return [
		...unmeasuredSourceFiles(join(REPO_ROOT, 'src')),
		...unmeasuredSourceFiles(join(REPO_ROOT, 'tools'), TOOL_SERVER_PREFIX),
	].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * A multiset of excess values as the artifact stores it: `{ "<excess>": count }`.
 * Integer-like keys enumerate in ascending numeric order in every JS engine, so
 * the serialized bytes are deterministic.
 */
export type DebtHistogram = Record<string, number>;

/** The debt MASS, per dimension: every over-cap function's excess, as a histogram. */
export interface DebtMass {
	complexity: DebtHistogram;
	lines: DebtHistogram;
}

/** The two dimensions, by the names the artifact uses. */
export type DebtDimension = keyof DebtMass;
export const DEBT_DIMENSIONS: readonly DebtDimension[] = ['complexity', 'lines'];

/** A histogram from excess values (any order). */
export function histogramOf(values: readonly number[]): DebtHistogram {
	const counts = new Map<number, number>();
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
	const histogram: DebtHistogram = {};
	for (const value of [...counts.keys()].sort((a, b) => a - b))
		histogram[String(value)] = counts.get(value) as number;
	return histogram;
}

/** The excess values of a histogram, largest first. */
export function valuesOf(histogram: DebtHistogram | undefined): number[] {
	const values: number[] = [];
	for (const [key, count] of Object.entries(histogram ?? {})) {
		for (let index = 0; index < count; index++) values.push(Number(key));
	}
	return values.sort((a, b) => b - a);
}

/** The measured debt mass of a scan. */
export function debtOf(results: readonly FileComplexity[]): DebtMass {
	return {
		complexity: histogramOf(results.flatMap((result) => result.complexityExcess)),
		lines: histogramOf(results.flatMap((result) => result.lengthExcess)),
	};
}

/**
 * THE IDENTITY-FREE RATCHET — why a function MOVED or SPLIT into a new file is
 * no longer an escape, and no longer a false regression either.
 *
 * The per-file entries key debt by FILE, so before this a function moved out of
 * a listed file into a new one looked like two unrelated events (a stale entry
 * and a NEW over-cap file), and a god function decomposed into several pieces
 * still over the cap looked like new debt. Either the refactor needed
 * `--allow-regression` (training the reflex) or, worse, the flag made a move
 * and a genuine growth indistinguishable. Names cannot fix it (they churn, and
 * a split renames by construction).
 *
 * What the ratchet asserts instead is that DEBT MASS only shrinks: every
 * over-cap function of the new state must be PACKED into the over-cap slots of
 * the frozen state, a slot holding at most its own excess (`complexity - cap`,
 * `lines - cap`). A move fits its own slot exactly; a split's pieces fit the
 * slot their parent vacated (their excess together is far below the parent's);
 * a genuinely NEW over-cap function fits nowhere unless the SAME change retired
 * at least that much debt elsewhere — and because every retirement must be
 * banked at once (a stale entry is red), retired capacity never outlives the
 * change that freed it.
 *
 * Packing is best-fit decreasing: each new value, largest first, takes the
 * smallest slot that still holds it. It is SOUND (a packing it finds is a real
 * one) but not complete: a contrived set may fail to pack when a packing
 * exists, and that answer is a red gate naming the values, cleared by the
 * reasoned `--allow-regression` path. It never errs toward green.
 */
export function packDebt(
	frozen: DebtHistogram | undefined,
	measured: DebtHistogram | undefined,
): { ok: boolean; unpacked: number[] } {
	const slots = valuesOf(frozen).sort((a, b) => a - b); // ascending capacities
	const unpacked: number[] = [];
	for (const value of valuesOf(measured)) {
		// smallest slot with capacity >= value (binary search over the ascending list)
		let low = 0;
		let high = slots.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if ((slots[middle] as number) < value) low = middle + 1;
			else high = middle;
		}
		if (low === slots.length) {
			unpacked.push(value);
			continue;
		}
		const remaining = (slots[low] as number) - value;
		slots.splice(low, 1);
		if (remaining > 0) {
			let at = 0;
			while (at < slots.length && (slots[at] as number) < remaining) at++;
			slots.splice(at, 0, remaining);
		}
	}
	return { ok: unpacked.length === 0, unpacked };
}

/** The frozen baseline. In engineering/ because a gate reads it (rewrite/ may not be read). */
export const BASELINE_PATH = 'engineering/crap_complexity_baseline.json';

export interface ComplexityBaseline {
	_: string;
	generated: string;
	cap: number;
	/** LENGTH_CAP at generation; must equal the code constant. Absent before 2026-12-20. */
	lengthCap?: number;
	root: string;
	summary: {
		files: number;
		functions: number;
		functionsOverCap: number;
		filesOverCap: number;
		/** Length dimension and the debt MASS totals; absent on artifacts before 2026-12-20. */
		functionsOverLength?: number;
		filesOverLength?: number;
		complexityExcess?: number;
		lengthExcess?: number;
	};
	/** The debt's history, inside the artifact. See LedgerEntry. */
	ledger: LedgerEntry[];
	/** file → its MAXIMUM function complexity, for files above COMPLEXITY_CAP. */
	files: Record<string, number>;
	/** file → its LONGEST function span in lines, for files above LENGTH_CAP. */
	lengths?: Record<string, number>;
	/** The debt mass, per dimension (see packDebt). */
	debt?: DebtMass;
}

/**
 * One line of the debt's history — APPEND-ONLY, written by --update whenever
 * either asserted counter changed.
 *
 * WHY THE HISTORY LIVES IN THE ARTIFACT (P2-18 / GATE-22). The generator
 * guards the write IT performs; a merge resolution or a hand edit writes the
 * file without invoking it, and measured across this ratchet's life the frozen
 * debt GREW that way (+19 over-cap functions net, under a bare merge message).
 * The reference a working tree must be compared against cannot be ONLY git:
 * the hermetic CI tier checks out shallow, inside a container, so a merge-base
 * comparison would be vacuous exactly where it must run. The hermetic
 * reference is therefore the file's own ledger, anchored at `LEDGER_BIRTH`
 * (a constant in CODE, so the artifact cannot restart its own history):
 * `ledger[0]` MUST be the birth line, `summary` MUST equal the last line, and
 * every line that grew over its predecessor MUST carry a reason the shared
 * validator accepts. Hence every counter value above the birth is reachable
 * only through a reasoned line — a merge that raises the counters without
 * appending one is RED with no git at all.
 *
 * WHAT THAT DOES NOT CATCH, said out loud: a hand edit that REWRITES an
 * existing line's numbers (and summary to match) passes the hermetic
 * predicate — the birth pin stops it only for the first line. That edit is
 * visible in the diff of a history that is otherwise append-only, and where
 * history exists (`--check --reference <git-rev>`: verify.ts's `crap:ledger`
 * stage against the merge-base, hermetic.sh's `crap ledger` stage against a
 * reference it fetches)
 * `ledgerPrefixProblems` proves the append-only property itself: the
 * reference's ledger must be a PREFIX of the working ledger, line for line.
 *
 * `generated` is the one clock read in this generator, taken only when a line
 * is appended; an unchanged census re-writes byte-identical output.
 */
export interface LedgerEntry {
	generated: string;
	functionsOverCap: number;
	filesOverCap: number;
	/** The length dimension and the two debt MASSES — on every line from 2026-12-20. */
	functionsOverLength?: number;
	complexityExcess?: number;
	lengthExcess?: number;
	reason?: string;
}

/** The ledger's optional counters, in the order a line is written. */
const MASS_COUNTERS = ['functionsOverLength', 'complexityExcess', 'lengthExcess'] as const;

/** True when a line carries the debt masses (every line written since 2026-12-20). */
function carriesMass(line: Partial<LedgerEntry> | undefined): boolean {
	return typeof line?.complexityExcess === 'number' && typeof line?.lengthExcess === 'number';
}

/**
 * The FIRST line of the ledger, forever. The day the history began and the debt
 * it began with; a constant here for the same reason `cap` is compared against
 * COMPLEXITY_CAP — the artifact does not get to redefine the gate, and a
 * ledger truncated to a fresh opener at today's census would otherwise be a
 * clean history. Never edit: history is not a setting.
 */
export const LEDGER_BIRTH: Readonly<LedgerEntry> = Object.freeze({
	generated: '2026-09-01',
	functionsOverCap: 688,
	filesOverCap: 268,
});

/** A ledgered growth is a decision about the engine's debt: a full sentence. */
export const LEDGER_REASON_MIN_WORDS = 12;

const PROSE = [
	`SHRINK-ONLY complexity AND function-length ratchet over ${SCAN_ROOT}.`,
	`files: each entry is that file's MAXIMUM function cyclomatic complexity, frozen at today's value; every file absent from the list is capped at ${COMPLEXITY_CAP}. lengths: each entry is that file's LONGEST function AST span in lines; every file absent is capped at ${LENGTH_CAP}.`,
	`Why ${COMPLEXITY_CAP}: CRAP(m) = comp^2 * (1 - cov)^3 + comp collapses to CRAP = comp at full coverage, so "CRAP <= ${COMPLEXITY_CAP}" IS a cyclomatic cap of ${COMPLEXITY_CAP}. Why ${LENGTH_CAP}: the size a hub's orchestrator may be. A flat cap can never pass here (see summary), which is exactly why this is a ratchet and not a threshold.`,
	'The metric has ONE implementation, scripts/lib/complexity.ts (AST-only, @babel/parser pinned EXACT because these numbers are a function of the parser taxonomy). Coverage is deliberately not an input: there is no lcov artifact in CI, and a gate needing an 8-minute coverage run is a gate nobody runs.',
	'DO NOT hand-edit. Regenerate with: bun run scripts/crap_baseline.ts --update — that is the entire compliance workflow after a refactor lowers complexity or length.',
	'An entry may only go DOWN. Raising one means a function got worse: that is a deliberate act, taken with --allow-regression --reason "<text>", and the reason is written into the ledger below. Lowering or removing an entry needs no justification, only the regenerated file in the same change.',
	`debt is the debt MASS per dimension: a histogram of every over-cap function's excess (complexity - ${COMPLEXITY_CAP}, lines - ${LENGTH_CAP}). It is identity-free on purpose: a new state is accepted without the flag only if each of its over-cap functions PACKS into the frozen slots (best-fit decreasing, a slot holding at most its own excess). A function MOVED to a new file fits its own slot; a god function SPLIT into pieces fits the slot it vacated; a genuinely new over-cap function fits only if the same change retired that much debt. Debt that does not pack needs --allow-regression. Debt that packs but RELOCATED (a newly listed file, a count that rose, a value that rose at its rank) needs no flag but a --reason naming what moved where: the numbers cannot tell a move or a split from a trade, so the ledger line says which it was.`,
	'Stale entries are a gate failure, not a nuisance: an entry higher than reality makes the ratchet look stricter than it is and lets a simplified file quietly regress back up.',
	`ledger is the APPEND-ONLY history of the asserted counters, written by --update whenever one changed. Its first line is pinned in code (LEDGER_BIRTH: ${LEDGER_BIRTH.generated}, ${LEDGER_BIRTH.functionsOverCap}/${LEDGER_BIRTH.filesOverCap}), summary must equal its last line, and a line that is not a shrink over the previous one must carry a reason (validated by scripts/lib/reason_validator.ts). Between two lines that carry the debt masses, a reason is required when a MASS rose (growth), when an over-cap COUNT rose under a mass that did not (a decomposition or relocation: what moved where), or when every counter is flat (a per-file raise). Between older lines, growth means an over-cap count rose. A rewritten line is the one edit the hermetic predicate cannot see; it shows in the diff, and --check --reference <git-rev> proves the prefix where history exists.`,
	'summary is the census of the frozen debt. functionsOverCap, filesOverCap, functionsOverLength and the two excess totals are ASSERTED exactly; files, functions and filesOverLength are ADVISORY — they carry no debt information.',
	`SCOPE, so nobody assumes more: this measures *.ts under ${SCAN_ROOT} (minus *.test.ts and *.d.ts). scripts/, test/, publication/ and client/ are UNGATED, and non-.ts source under the roots is enumerated and pinned by the gate rather than silently skipped.`,
	"It is NOT a CRAP score and it measures NO coverage: the cap comes from CRAP's best case (cov = 1), so this gate is strictly WEAKER than a real CRAP <= 6.",
].join(' ');

const GENERATED_BY = `bun run scripts/crap_baseline.ts --update (AST-only scan of ${SCAN_ROOT} via scripts/lib/complexity.ts)`;

/** Measure the tree. The single scan both --check and --update use. */
export function measure(): FileComplexity[] {
	return [
		...scanTree(join(REPO_ROOT, 'src')),
		...scanTree(join(REPO_ROOT, 'tools'), TOOL_SERVER_PREFIX),
	].sort(byPath);
}

/** Build the baseline object from a measurement. Keys sorted ⇒ idempotent bytes. */
export function buildBaseline(results: readonly FileComplexity[]): ComplexityBaseline {
	const files: Record<string, number> = {};
	const lengths: Record<string, number> = {};
	for (const result of [...results].sort(byPath)) {
		if (result.maxComplexity > COMPLEXITY_CAP) files[result.file] = result.maxComplexity;
		if (result.maxLines > LENGTH_CAP) lengths[result.file] = result.maxLines;
	}
	return {
		_: PROSE,
		generated: GENERATED_BY,
		cap: COMPLEXITY_CAP,
		lengthCap: LENGTH_CAP,
		root: SCAN_ROOT,
		summary: summarize(results),
		ledger: [],
		files,
		lengths,
		debt: debtOf(results),
	};
}

/**
 * The counters the ledger tracks, taken from a summary or an entry: the two
 * historical counts always, the length count and the two masses when present.
 */
function counters(of: Partial<LedgerEntry> & { functionsOverCap: number; filesOverCap: number }) {
	const tracked: Omit<LedgerEntry, 'generated' | 'reason'> = {
		functionsOverCap: of.functionsOverCap,
		filesOverCap: of.filesOverCap,
	};
	for (const key of MASS_COUNTERS) {
		if (typeof of[key] === 'number') tracked[key] = of[key];
	}
	return tracked;
}

/** Same tracked counters, same values (an absent counter equals only an absent one). */
function sameCounters(a: ReturnType<typeof counters>, b: ReturnType<typeof counters>): boolean {
	return (
		a.functionsOverCap === b.functionsOverCap &&
		a.filesOverCap === b.filesOverCap &&
		MASS_COUNTERS.every((key) => a[key] === b[key])
	);
}

/**
 * Carry the previous ledger onto a fresh measurement and append a line when a
 * tracked counter moved — OR when `regression` says the write raises a per-file
 * entry with the counters flat (a function already over the cap got worse: no
 * counter sees it, but it is a growth decision and its reason must land
 * somewhere a gate reads). `reason` (from --reason) is attached to the appended
 * line whenever given; `ledgerProblems` decides whether one was REQUIRED. The
 * writer then validates its own output with the same predicate the gate uses,
 * so a generator can never write a file the gate would refuse.
 */
export function appendLedger(
	previous: ComplexityBaseline | null,
	next: ComplexityBaseline,
	reason: string | null,
	today: string,
	regression = false,
): ComplexityBaseline {
	const carried = Array.isArray(previous?.ledger) ? [...previous.ledger] : [];
	const last = carried.at(-1);
	const fresh = counters(next.summary);
	const unchanged = last !== undefined && sameCounters(counters(last), fresh);
	if (!unchanged || regression) {
		carried.push(
			reason === null ? { generated: today, ...fresh } : { generated: today, ...fresh, reason },
		);
	}
	return { ...next, ledger: carried };
}

/**
 * Everything wrong with a baseline's ledger, as message lines. Empty is green.
 *   - the ledger exists and has at least one line, and its first line IS
 *     `LEDGER_BIRTH` (a truncated history is not a clean one);
 *   - every line's counters are numbers and `generated` a date;
 *   - `summary` equals the LAST line (a hand edit or merge that raised the
 *     counters without the generator leaves them apart);
 *   - every line that is not a SHRINK over the previous line (counters up, or
 *     flat — a per-file raise) carries a reason the shared validator accepts.
 */
export function ledgerProblems(baseline: ComplexityBaseline): string[] {
	const problems: string[] = [];
	const ledger = baseline.ledger;
	if (!Array.isArray(ledger) || ledger.length === 0) {
		return [
			`${BASELINE_PATH}: no ledger — the debt's history is missing, so nothing pins summary to a reasoned line. Regenerate (${FIX_COMMAND}).`,
		];
	}
	const first = ledger[0] as LedgerEntry;
	if (
		first.generated !== LEDGER_BIRTH.generated ||
		first.functionsOverCap !== LEDGER_BIRTH.functionsOverCap ||
		first.filesOverCap !== LEDGER_BIRTH.filesOverCap
	) {
		problems.push(
			`ledger[0]: the history must begin at its birth (${LEDGER_BIRTH.generated}, ${LEDGER_BIRTH.functionsOverCap}/${LEDGER_BIRTH.filesOverCap} over-cap functions/files), found ${String(first.generated)}, ${String(first.functionsOverCap)}/${String(first.filesOverCap)} — a truncated or rewritten opening line restarts the debt's history at a number nobody reasoned for. Restore the committed ledger.`,
		);
	}
	ledger.forEach((entry, index) => {
		const where = `ledger[${index}]`;
		if (
			typeof entry.functionsOverCap !== 'number' ||
			typeof entry.filesOverCap !== 'number' ||
			!/^\d{4}-\d{2}-\d{2}$/.test(String(entry.generated))
		) {
			problems.push(
				`${where}: malformed (numeric functionsOverCap/filesOverCap and a YYYY-MM-DD generated are required)`,
			);
			return;
		}
		const before = index === 0 ? undefined : ledger[index - 1];
		if (before === undefined) return;
		const growth = lineGrowth(before, entry);
		if (growth !== null) {
			const problem = thinReasonProblem(entry.reason, LEDGER_REASON_MIN_WORDS);
			if (problem !== null)
				problems.push(
					`${where} (${entry.generated}): the debt GREW (${growth}) and the line ${problem}`,
				);
		}
	});
	const last = ledger.at(-1) as LedgerEntry;
	const fresh = counters(
		baseline.summary ?? { functionsOverCap: Number.NaN, filesOverCap: Number.NaN },
	);
	if (!sameCounters(counters(last), fresh)) {
		problems.push(
			`summary (${describeCounters(fresh)}) does not equal the last ledger line (${describeCounters(counters(last))}, ${last.generated}) — the counters were written WITHOUT the generator (a merge resolution or a hand edit). Regenerate (${FIX_COMMAND}); growth needs --allow-regression --reason "<text>".`,
		);
	}
	return problems;
}

/** Message text for a counter set. */
function describeCounters(tracked: ReturnType<typeof counters>): string {
	const parts = [`${tracked.functionsOverCap}/${tracked.filesOverCap} over-cap functions/files`];
	for (const key of MASS_COUNTERS) {
		if (tracked[key] !== undefined) parts.push(`${key} ${tracked[key]}`);
	}
	return parts.join(', ');
}

/**
 * Is the step `before -> entry` a GROWTH decision (which must carry a reason)?
 * Null when it is not; otherwise the message fragment saying why.
 *
 * Between two lines that both carry the debt MASSES (every line since the
 * 2026-12-20 widening), a step needs a reason when either mass rose (growth,
 * which also took the flag) OR any over-cap count rose under a mass that did
 * not: a DECOMPOSITION (a god function split into pieces still over the cap)
 * or a relocation — not growth, but a decision whose reason (what moved
 * where) the ledger keeps. The counts stay the floor a line can carry.
 * Between older lines (or across the widening) the historical rule holds:
 * anything that is not a shrink of the two over-cap counts is growth.
 * In BOTH regimes a step with EVERY counter flat is growth: the generator
 * appends a flat line only for a per-file raise, which no counter sees.
 */
function lineGrowth(before: LedgerEntry, entry: LedgerEntry): string | null {
	const flat = sameCounters(counters(before), counters(entry));
	const counts = `${before.functionsOverCap}/${before.filesOverCap} -> ${entry.functionsOverCap}/${entry.filesOverCap} over-cap functions/files`;
	if (flat) return `${counts}; flat counters mean a per-file entry was raised`;
	if (carriesMass(before) && carriesMass(entry)) {
		const rose = (
			[
				'complexityExcess',
				'lengthExcess',
				'functionsOverCap',
				'filesOverCap',
				'functionsOverLength',
			] as const
		).filter((key) => (entry[key] as number) > (before[key] as number));
		if (rose.length === 0) return null;
		const masses = rose.some((key) => key === 'complexityExcess' || key === 'lengthExcess');
		return `${rose.map((key) => `${key} ${before[key]} -> ${entry[key]}`).join(', ')}${masses ? '' : ' under a mass that did not rise (a decomposition or a relocation: say what moved where)'}; ${counts}`;
	}
	const shrank =
		entry.functionsOverCap <= before.functionsOverCap &&
		entry.filesOverCap <= before.filesOverCap &&
		(entry.functionsOverCap < before.functionsOverCap || entry.filesOverCap < before.filesOverCap);
	return shrank ? null : counts;
}

/**
 * APPEND-ONLY, proved where history exists. `reference` is the artifact at a
 * git revision (the merge-base, on a tier that checks out full history) and
 * `current` the working tree's: every line of the reference must reappear,
 * byte-for-byte in its counters, reason and date, at the same index. A
 * rewritten, reordered or dropped line is the edit the hermetic predicate
 * cannot see, and this one can. Empty is green.
 */
export function ledgerPrefixProblems(
	reference: ComplexityBaseline,
	current: ComplexityBaseline,
): string[] {
	const problems: string[] = [];
	const before = Array.isArray(reference.ledger) ? reference.ledger : [];
	const after = Array.isArray(current.ledger) ? current.ledger : [];
	if (after.length < before.length) {
		problems.push(
			`ledger: the reference holds ${before.length} lines and the working tree ${after.length} — history was truncated; the ledger is append-only.`,
		);
	}
	// A per-file entry raised over the reference (counters flat or not) is a
	// growth decision, and a growth decision is a ledger line: the working
	// ledger must have grown past the reference's, and ledgerProblems holds
	// every such line to a reason.
	// A RELOCATION (relocationEvents: admitted without the flag, never without a
	// reason) needs a reasoned line exactly like a raise: against the reference,
	// a newly listed file or a histogram that only packs is a decision.
	const raised = [...raisedEntries(reference, current), ...relocationEvents(reference, current)];
	if (raised.length > 0) {
		const summary = `${raised.length} entr${raised.length === 1 ? 'y is' : 'ies are'} raised over the reference or relocated against it (${raised[0]}${raised.length > 1 ? ', …' : ''})`;
		if (after.length <= before.length) {
			problems.push(
				`ledger: ${summary} but no line was appended to the history — a raised number without a reasoned line is the hand edit this ratchet exists to refuse.`,
			);
		} else if (
			// The appended lines must carry the raise's reason. A SHRINK line needs
			// none by design, so "a line was appended" is not enough: a hand-raised
			// entry paired with a simplification elsewhere appended an unreasoned
			// net-shrink line and passed both legs (measured, 2026-09-02 review of
			// P2-18). At least one line past the reference's prefix must be reasoned.
			!after
				.slice(before.length)
				.some((line) => thinReasonProblem(line.reason, LEDGER_REASON_MIN_WORDS) === null)
		) {
			problems.push(
				`ledger: ${summary} and the ${after.length - before.length} line(s) appended since the reference carry no validated reason — a raise is a growth decision whatever the counters did elsewhere (it needs --allow-regression --reason "<text>"), a relocation needs --reason "<what moved where>", on the line that records it.`,
			);
		}
	}
	before.forEach((line, index) => {
		const now = after[index];
		if (now === undefined) return;
		if (
			now.generated !== line.generated ||
			!sameCounters(counters(now), counters(line)) ||
			(now.reason ?? null) !== (line.reason ?? null)
		) {
			problems.push(
				`ledger[${index}]: rewritten (reference ${line.generated} ${describeCounters(counters(line))}${line.reason === undefined ? '' : ' with reason'}; working tree ${String(now.generated)} ${describeCounters(counters(now))}${now.reason === undefined ? '' : ' with reason'}) — a history line is never edited, only followed.`,
			);
		}
	});
	return problems;
}

/**
 * Read the baseline. THROWS loudly if it is missing or malformed — a missing
 * baseline must fail the gate, never silently become "no constraints".
 * `path` defaults to the committed artifact; the gate hands a scratch copy.
 */
export function loadBaseline(
	path = join(REPO_ROOT, BASELINE_PATH),
	scope: 'strict' | 'any' = 'strict',
): ComplexityBaseline {
	let raw: string;
	try {
		raw = readFileSync(path, 'utf-8');
	} catch (error) {
		throw new Error(
			`crap_baseline: ${BASELINE_PATH} is missing or unreadable — the ratchet cannot run without it. Regenerate with: bun run scripts/crap_baseline.ts --update. (${String(error)})`,
		);
	}
	let parsed: ComplexityBaseline;
	try {
		parsed = JSON.parse(raw) as ComplexityBaseline;
	} catch (error) {
		throw new Error(`crap_baseline: ${BASELINE_PATH} is not valid JSON: ${String(error)}`);
	}
	if (typeof parsed.cap !== 'number' || parsed.files === null || typeof parsed.files !== 'object') {
		throw new Error(
			`crap_baseline: ${BASELINE_PATH} is malformed (expected numeric "cap" and an object "files").`,
		);
	}
	// The artifact does not get to redefine the gate. `cap` is compared against
	// every unlisted file, so a hand-raised cap would loosen the ratchet tree-wide;
	// `root` would otherwise be decorative, letting a baseline for one tree be
	// checked against another.
	if (parsed.cap !== COMPLEXITY_CAP) {
		throw new Error(
			`crap_baseline: ${BASELINE_PATH} declares cap ${parsed.cap} but the metric's COMPLEXITY_CAP is ${COMPLEXITY_CAP}. The cap is code, not data — change scripts/lib/complexity.ts and regenerate, never edit the JSON.`,
		);
	}
	// `any`: the --update path reading the artifact it is about to replace. A
	// SCOPE change (root, lengthCap, the length/debt fields' first appearance) is
	// a decision the writer still refuses without the flag — raisedEntries names
	// it — but it is not an unreadable file.
	if (scope === 'any') return parsed;
	if (parsed.root !== SCAN_ROOT) {
		throw new Error(
			`crap_baseline: ${BASELINE_PATH} was generated for root "${parsed.root}" but this checker measures "${SCAN_ROOT}" — regenerate it (${FIX_COMMAND}).`,
		);
	}
	// The length dimension is part of the gate: an artifact without it (or with
	// a hand-moved cap) would leave every function length unconstrained.
	if (parsed.lengthCap !== LENGTH_CAP) {
		throw new Error(
			`crap_baseline: ${BASELINE_PATH} declares lengthCap ${String(parsed.lengthCap)} but the metric's LENGTH_CAP is ${LENGTH_CAP}. The cap is code, not data — regenerate (${FIX_COMMAND}), never edit the JSON.`,
		);
	}
	if (
		parsed.lengths === null ||
		typeof parsed.lengths !== 'object' ||
		parsed.debt === null ||
		typeof parsed.debt !== 'object' ||
		DEBT_DIMENSIONS.some((dimension) => typeof parsed.debt?.[dimension] !== 'object')
	) {
		throw new Error(
			`crap_baseline: ${BASELINE_PATH} is malformed (expected an object "lengths" and a "debt" with "complexity" and "lines" histograms).`,
		);
	}
	return parsed;
}

// ---------------------------------------------------------------------------
// PART THREE OF THE RATCHET — the COVERAGE-EXEMPT list.
// ---------------------------------------------------------------------------

/**
 * Where the exemptions live. In engineering/ for the same reason the baseline
 * is: a GATE reads it, and rewrite/ is not on a clone.
 *
 * It is a COVERAGE list, and coverage here means LINE coverage (Bun emits no
 * BRDA branch records). It has NO effect on the complexity ratchet above: an
 * exempt function is still measured, still counts toward functionsOverCap, and
 * still may not exceed its file's frozen max. AN EXEMPTION IS FOR CODE THAT
 * CANNOT BE COVERED — never a way to silence a complexity regression.
 */
export const COVERAGE_EXEMPT_PATH = 'engineering/crap_coverage_exempt.json';

/** The marker every exempt function must carry NEXT TO THE CODE (DEC-12). */
export const COVERAGE_EXEMPT_MARKER = 'COVERAGE-EXEMPT';

/** Class for an entry the critics RESCUED — kept as a tombstone, NOT exempt. */
export const RESCUED_CLASS = 'NOT-EXEMPT-RESCUED';

export interface CoverageExemptEntry {
	file: string;
	symbol: string;
	class: string;
	reason: string;
}

export interface CoverageExemptList {
	marker: string;
	entries: CoverageExemptEntry[];
	[prose: string]: unknown;
}

/** Read the exempt list. THROWS — a missing list must be red, never "no rules". */
export function loadCoverageExempt(): CoverageExemptList {
	const path = join(REPO_ROOT, COVERAGE_EXEMPT_PATH);
	let parsed: CoverageExemptList;
	try {
		parsed = JSON.parse(readFileSync(path, 'utf-8')) as CoverageExemptList;
	} catch (error) {
		throw new Error(
			`crap_baseline: ${COVERAGE_EXEMPT_PATH} is missing or not valid JSON — the coverage-exemption gate cannot run without it, and it must never degrade into "nothing is exempt, nothing is checked". (${String(error)})`,
		);
	}
	if (!Array.isArray(parsed.entries) || parsed.marker !== COVERAGE_EXEMPT_MARKER) {
		throw new Error(
			`crap_baseline: ${COVERAGE_EXEMPT_PATH} is malformed (expected an "entries" array and marker "${COVERAGE_EXEMPT_MARKER}").`,
		);
	}
	return parsed;
}

export interface Drift {
	/** Files whose max complexity EXCEEDS their frozen entry (or the cap). */
	regressions: string[];
	/** Entries that no longer match reality and must be pruned or lowered. */
	stale: string[];
	/** Debt-census mismatches: the asserted summary counters and the debt histograms. */
	summary: string[];
	/**
	 * The subset of `summary` a plain `--update` banks: a debt histogram that
	 * differs from the measured one but still HOLDS it (an inflated slot — a
	 * merge, a hand edit, or debt the change retired). A histogram the
	 * measurement does not pack into is a regression line instead.
	 */
	refreezable: string[];
	/** The scan itself is implausible — a broken glob or a moved root. */
	vacuity: string[];
}

export function hasDrift(drift: Drift): boolean {
	return (
		drift.regressions.length > 0 ||
		drift.stale.length > 0 ||
		drift.summary.length > 0 ||
		drift.vacuity.length > 0
	);
}

/** The one instruction most failure messages end with. */
export const FIX_COMMAND = 'bun run scripts/crap_baseline.ts --update';

/** One dimension of the per-file ratchet: its map, its cap, and how a result reads it. */
interface FileDimension {
	label: string;
	unit: string;
	debt: DebtDimension;
	cap: number;
	entries: (baseline: ComplexityBaseline) => Record<string, number>;
	value: (result: FileComplexity) => number;
	worst: (result: FileComplexity) => string;
}

const FILE_DIMENSIONS: readonly FileDimension[] = [
	{
		label: 'max complexity',
		unit: 'complexity',
		debt: 'complexity',
		cap: COMPLEXITY_CAP,
		entries: (baseline) => baseline.files,
		value: (result) => result.maxComplexity,
		worst: (result) =>
			result.worst
				? ` (worst: ${result.worst.name} at line ${result.worst.line}, complexity ${result.worst.complexity})`
				: '',
	},
	{
		label: 'longest function',
		unit: 'lines',
		debt: 'lines',
		cap: LENGTH_CAP,
		entries: (baseline) => baseline.lengths ?? {},
		value: (result) => result.maxLines,
		worst: (result) =>
			result.longest
				? ` (longest: ${result.longest.name} at line ${result.longest.line}, ${result.longest.lines} lines)`
				: '',
	},
];

/** The summary keys --check asserts exactly, and whether a rise is a decomposition. */
const ASSERTED_SUMMARY = [
	{ key: 'functionsOverCap', dimension: 'complexity' },
	{ key: 'filesOverCap', dimension: 'complexity' },
	{ key: 'functionsOverLength', dimension: 'lines' },
	{ key: 'complexityExcess', dimension: null },
	{ key: 'lengthExcess', dimension: null },
] as const satisfies readonly { key: keyof ComplexitySummary; dimension: DebtDimension | null }[];

/**
 * Compare a fresh measurement against the frozen baseline.
 *
 * Both directions are drift, deliberately — see this file's header. A file
 * absent from a map and over that map's cap is a REGRESSION unless the measured
 * debt PACKS into the frozen debt (packDebt): then it holds relocated or
 * decomposed debt and is STALE — `--update` lists it without the flag.
 */
export function computeDrift(
	results: readonly FileComplexity[],
	baseline: ComplexityBaseline,
): Drift {
	const measured = new Map(results.map((result) => [result.file, result]));
	const measuredDebt = debtOf(results);
	const regressions: string[] = [];
	const stale: string[] = [];
	const packs = new Map(
		DEBT_DIMENSIONS.map((dimension) => [
			dimension,
			packDebt(baseline.debt?.[dimension], measuredDebt[dimension]),
		]),
	);

	for (const dimension of FILE_DIMENSIONS) {
		const entries = dimension.entries(baseline);
		const packed = packs.get(dimension.debt)?.ok === true;
		for (const result of results) {
			const frozen = entries[result.file];
			const value = dimension.value(result);
			const allowed = frozen ?? dimension.cap;
			if (value <= allowed) continue;
			if (frozen === undefined && packed) {
				// A function moved or split here from somewhere the frozen debt
				// already holds: not new debt, but the artifact must list it.
				stale.push(
					`${result.file}: ${dimension.label} ${value} > cap ${dimension.cap} with no entry — RELOCATED debt (the measured over-cap ${dimension.unit} packs into the frozen debt: a move, a split or a trade — not growth); freeze it with \`${FIX_COMMAND} --reason "<what moved where>"\` (no flag: nothing grew; the reason is required)${dimension.worst(result)}`,
				);
				continue;
			}
			// A file with NO entry is a NEW over-cap file, and the remedy is NOT the
			// same: freezing it is precisely how new debt gets laundered in. Say so
			// here, so the two cases never share one misleading instruction.
			const remedy =
				frozen === undefined
					? ' — NEW over-cap file (no baseline entry, and the measured debt does not pack into the frozen debt): SIMPLIFY it, or freeze it deliberately with --update --allow-regression. A plain --update will REFUSE'
					: '';
			regressions.push(
				`${result.file}: ${dimension.label} ${value} > allowed ${allowed}${dimension.worst(result)}${remedy}`,
			);
		}

		for (const [file, allowed] of Object.entries(entries).sort(([a], [b]) =>
			a < b ? -1 : a > b ? 1 : 0,
		)) {
			const result = measured.get(file);
			if (!result) {
				stale.push(
					`${file}: listed (${dimension.label}) in the baseline but no longer present in ${SCAN_ROOT}`,
				);
				continue;
			}
			if (allowed <= dimension.cap) {
				stale.push(
					`${file}: ${dimension.label} entry ${allowed} is at or under the cap ${dimension.cap} — it should not be listed`,
				);
				continue;
			}
			if (dimension.value(result) < allowed) {
				stale.push(
					`${file}: ${dimension.label} entry ${allowed} but the file now measures ${dimension.value(result)} — the ratchet must match reality`,
				);
			}
		}
	}

	// The debt mass: any over-cap function that fits in no frozen slot is NEW
	// DEBT, whether it sits in a new file or under a listed file's max.
	for (const [dimension, pack] of packs) {
		if (!pack.ok) {
			regressions.push(
				`debt.${dimension}: ${pack.unpacked.length} over-cap function(s) whose excess fits in no frozen slot (excess ${pack.unpacked.slice(0, 12).join(', ')}${pack.unpacked.length > 12 ? ', …' : ''}) — NEW debt, not a move or a split`,
			);
		}
	}

	const fresh = summarize(results);
	// ONLY the debt numbers are asserted. `files`, `functions` and
	// `filesOverLength` are advisory — they carry no debt information, and
	// freezing them made every added or removed helper red.
	const summary: string[] = [];
	for (const { key, dimension } of ASSERTED_SUMMARY) {
		const recorded = baseline.summary?.[key];
		if (recorded === fresh[key]) continue;
		const moved =
			dimension !== null &&
			typeof recorded === 'number' &&
			fresh[key] > recorded &&
			packs.get(dimension)?.ok
				? ' (a count rose under a debt mass that packs: a decomposition or a move — re-freeze)'
				: '';
		summary.push(`summary.${key}: baseline ${recorded} vs measured ${fresh[key]}${moved}`);
	}
	const refreezable: string[] = [];
	for (const dimension of DEBT_DIMENSIONS) {
		if (sameHistogram(baseline.debt?.[dimension], measuredDebt[dimension])) continue;
		const packsInto = packs.get(dimension)?.ok === true;
		const line = `debt.${dimension}: the frozen histogram differs from the measured one${packsInto ? ' (the measurement packs into it — re-freeze)' : ''}`;
		summary.push(line);
		if (packsInto) refreezable.push(line);
	}

	// Vacuity is what the census used to guard. Guard it directly, against the
	// MEASUREMENT rather than against the artifact, so a vacuous regeneration
	// cannot make a vacuous check green (the artifact would agree with itself).
	const vacuity: string[] = [];
	if (fresh.files < CENSUS_FLOORS.files)
		vacuity.push(
			`only ${fresh.files} files measured under ${SCAN_ROOT} (floor ${CENSUS_FLOORS.files}) — the scan root moved, the glob broke, or the tree is not checked out. Fix the scanner, never the floor.`,
		);
	if (fresh.functions < CENSUS_FLOORS.functions)
		vacuity.push(
			`only ${fresh.functions} functions measured under ${SCAN_ROOT} (floor ${CENSUS_FLOORS.functions}) — a parser returning no function nodes makes every check here green while checking nothing.`,
		);

	return { regressions, stale, summary, refreezable, vacuity };
}

/** Two histograms hold the same multiset. */
function sameHistogram(a: DebtHistogram | undefined, b: DebtHistogram | undefined): boolean {
	const left = valuesOf(a);
	const right = valuesOf(b);
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** Human-readable drift report, ready to print or embed in a test message. */
export function formatDrift(drift: Drift): string {
	const lines: string[] = [];
	if (drift.regressions.length > 0) {
		lines.push(
			`COMPLEXITY/LENGTH REGRESSION (${drift.regressions.length}) — a function got MORE complex or LONGER than the frozen baseline, or new over-cap debt appeared. Split it; do NOT raise the number:`,
		);
		for (const entry of drift.regressions) lines.push(`  + ${entry}`);
	}
	if (drift.stale.length > 0) {
		lines.push(
			`STALE BASELINE ENTRIES (${drift.stale.length}) — these no longer match reality; a too-high entry lets the file silently regress back up. Prune with \`${FIX_COMMAND}\`:`,
		);
		for (const entry of drift.stale) lines.push(`  - ${entry}`);
	}
	if (drift.summary.length > 0) {
		lines.push(
			`DEBT CENSUS MISMATCH (${drift.summary.length}) — the frozen counts / debt mass disagree with the measurement. This is what catches a new over-cap function hiding under an already-listed file's max. If the mass GREW, simplify; if it fell (or a count rose under a mass that packs — a decomposition), re-freeze:`,
		);
		for (const entry of drift.summary) lines.push(`  ! ${entry}`);
	}
	if (drift.vacuity.length > 0) {
		lines.push(
			`VACUOUS SCAN (${drift.vacuity.length}) — the measurement is too small to mean anything, so every other check here is trivially green:`,
		);
		for (const entry of drift.vacuity) lines.push(`  # ${entry}`);
	}
	return lines.join('\n');
}

/**
 * THE BANK'S VERDICT (`--check --json`, scripts/lib/ratchet_check.ts): the same
 * drift `--check` prints, sorted by what `--update` would do with it.
 *
 *   regressions  — a file above its entry or a new over-cap file (computeDrift's
 *                  own list), a debt counter that GREW, a vacuous scan, a ledger
 *                  the gate refuses — and, as the last word, anything
 *                  {@link updateDecision} itself would refuse flaglessly. The
 *                  writer is asked, not paraphrased: a classification that
 *                  disagreed with the writer is the one failure a bank must not have.
 *   improvements — stale entries (lowered, gone, now at/under the cap), a
 *                  counter that FELL, and a debt histogram that differs from
 *                  the measured one but still holds it (Drift.refreezable):
 *                  exactly what a plain `--update` prunes or re-freezes.
 */
export function checkVerdict(
	results: readonly FileComplexity[],
	committed: ComplexityBaseline,
	previous: PreviousBaseline,
): RatchetCheck {
	const verdict: RatchetCheck = {
		ratchet: 'crap_complexity_baseline',
		baselines: [BASELINE_PATH],
		improvements: [],
		regressions: [],
	};
	const drift = computeDrift(results, committed);
	verdict.regressions.push(...drift.regressions, ...drift.vacuity.map((l) => `vacuity: ${l}`));
	verdict.regressions.push(...ledgerProblems(committed).map((l) => `ledger: ${l}`));
	verdict.improvements.push(...drift.stale);
	// A frozen debt HISTOGRAM that differs from the measured one but still holds
	// it is drift --check reports: a plain --update re-freezes it downward, so it
	// is bankable. One the measurement does NOT pack into is already a regression.
	verdict.improvements.push(...drift.refreezable);
	const fresh = summarize(results);
	const measuredDebt = debtOf(results);
	for (const { key, dimension } of ASSERTED_SUMMARY) {
		const frozen = committed.summary?.[key] ?? 0;
		// A COUNT that rose while its dimension's debt packs is a decomposition or
		// a move (computeDrift reports unpacked debt as a regression on its own):
		// bankable. A MASS that rose is growth, always.
		if (
			dimension !== null &&
			fresh[key] > frozen &&
			packDebt(committed.debt?.[dimension], measuredDebt[dimension]).ok
		) {
			verdict.improvements.push(
				`summary.${key}: ${frozen} → ${fresh[key]} (decomposed or relocated debt)`,
			);
			continue;
		}
		classifyCount(verdict, `summary.${key}`, frozen, fresh[key]);
	}
	if (verdict.regressions.length === 0 && verdict.improvements.length > 0) {
		const decision = updateDecision(previous, buildBaseline(results), {
			allowRegression: false,
			reason: null,
			today: new Date().toISOString().slice(0, 10),
		});
		if (decision.kind === 'refuse')
			verdict.regressions.push(`--update refuses: ${decision.message}`);
	}
	return verdict;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function serialize(baseline: ComplexityBaseline): string {
	return `${JSON.stringify(baseline, null, '\t')}\n`;
}

/**
 * The committed baseline in THREE states — never a null that means "compare
 * against nothing" (P2-18 / GATE-22, second round). The first draft returned
 * null on ANY load failure and `--update` then skipped `raisedEntries` and
 * opened a fresh one-line ledger AT the measurement: a merge-conflicted file
 * (unparseable JSON) DISABLED the guard, so "resolve the conflict by running
 * the fix command" froze whatever src/core had grown to, reason-less.
 *   - `present`: the parsed, validated artifact;
 *   - `absent`: no file — a bootstrap, compared against the EMPTY baseline
 *     (every over-cap file is new, the counters grow from 0), so it takes
 *     --allow-regression --reason like any other growth;
 *   - `unparseable`: a file that is not the artifact — the generator REFUSES.
 * Only the --update path may consume this; every read path that GATES uses
 * loadBaseline(), which throws.
 */
export type PreviousBaseline =
	| { kind: 'present'; baseline: ComplexityBaseline }
	| { kind: 'absent' }
	| { kind: 'unparseable'; error: string };

export function readPreviousBaseline(path = join(REPO_ROOT, BASELINE_PATH)): PreviousBaseline {
	if (!existsSync(path)) return { kind: 'absent' };
	try {
		return { kind: 'present', baseline: loadBaseline(path, 'any') };
	} catch (error) {
		return { kind: 'unparseable', error: String(error) };
	}
}

/** The baseline a bootstrap is compared against: no files, no debt, the birth line. */
function emptyBaseline(): ComplexityBaseline {
	return {
		_: '',
		generated: '',
		cap: COMPLEXITY_CAP,
		lengthCap: LENGTH_CAP,
		root: SCAN_ROOT,
		summary: { files: 0, functions: 0, functionsOverCap: 0, filesOverCap: 0 },
		ledger: [{ ...LEDGER_BIRTH }],
		files: {},
		lengths: {},
		debt: { complexity: {}, lines: {} },
	};
}

/** Entries the new baseline would RAISE, or add above the cap. Message text. */
export function raisedEntries(previous: ComplexityBaseline, next: ComplexityBaseline): string[] {
	const raised: string[] = [];
	// A SCOPE change re-measures a different corpus: every number moves for a
	// reason no counter states. It is a decision, taken with the flag.
	if (previous.root !== next.root)
		raised.push(`root: "${previous.root}" -> "${next.root}" — the scanned scope changed`);
	if (previous.lengthCap !== next.lengthCap)
		raised.push(
			`lengthCap: ${String(previous.lengthCap)} -> ${String(next.lengthCap)} — the length dimension's cap changed`,
		);
	// Relocation is PROVED only when both artifacts carry the dimension's debt
	// mass and the new one packs into the old (packDebt). A reference from before
	// the debt existed proves nothing, so every new entry against it is raised.
	const packs = (dimension: DebtDimension): ReturnType<typeof packDebt> | null =>
		previous.debt?.[dimension] !== undefined && next.debt?.[dimension] !== undefined
			? packDebt(previous.debt[dimension], next.debt[dimension])
			: null;

	for (const dimension of FILE_DIMENSIONS) {
		const before = dimension.entries(previous);
		const relocated = packs(dimension.debt)?.ok === true;
		for (const [file, value] of Object.entries(dimension.entries(next)).sort(([a], [b]) =>
			a < b ? -1 : a > b ? 1 : 0,
		)) {
			const was = before[file];
			if (was === undefined) {
				if (!relocated)
					raised.push(
						`${file}: NEW over-cap file at ${dimension.label} ${value} (cap ${dimension.cap})`,
					);
			} else if (value > was) {
				raised.push(`${file}: ${dimension.label} ${was} -> ${value}`);
			}
		}
	}

	// THE SUMMARY COUNTERS ARE PART OF THE GUARD (P2-18 / GATE-07).
	//
	// The loop above compares each file's MAXIMUM plus "new over-cap file". It
	// cannot see the case the census exists for: a NEW over-cap function
	// appearing UNDER a file that is already listed, whose max does not move.
	// That is why the frozen debt grew — measured across this ratchet's life,
	// functionsOverCap went 672 -> 701 -> 697 -> 702 -> 691, a net +19 over-cap
	// functions and +1 over-cap file since the day it was created.
	//
	// Where both artifacts carry the debt MASS, the mass is the guard: an
	// over-cap function that packs into no frozen slot is new debt wherever it
	// sits, and a count (functionsOverCap, filesOverCap, functionsOverLength)
	// that rose while everything packs is a decomposition or a move — not
	// growth. Against an artifact without the mass, the counts are the guard.
	for (const dimension of DEBT_DIMENSIONS) {
		const pack = packs(dimension);
		if (pack !== null && !pack.ok) {
			raised.push(
				`debt.${dimension}: ${pack.unpacked.length} over-cap function(s) fit in no frozen slot (excess ${pack.unpacked.slice(0, 12).join(', ')}${pack.unpacked.length > 12 ? ', …' : ''}) — new debt, not a move or a split`,
			);
		}
	}
	const counted = [
		['functionsOverCap', 'complexity', 'FUNCTION'],
		['filesOverCap', 'complexity', 'FILE'],
		['functionsOverLength', 'lines', 'over-length FUNCTION'],
	] as const;
	for (const [counter, dimension, noun] of counted) {
		if (packs(dimension) !== null) continue; // the mass guarded it above
		const before = previous.summary[counter];
		const after = next.summary[counter];
		if (typeof after === 'number' && after > (typeof before === 'number' ? before : 0)) {
			raised.push(
				`summary.${counter}: ${String(before ?? 0)} -> ${after} — a new over-cap ${noun} appeared. If it hides under a file already at its frozen max, no per-file ` +
					'entry moves and only this counter says so.',
			);
		}
	}
	return raised;
}

/**
 * Changes the writer ADMITS WITHOUT THE FLAG but not without a REASON: the debt
 * did not grow (everything packs), yet the change is not a plain shrink either,
 * and identity-free packing cannot tell a move or a split from a TRADE (one
 * function simplified, an unrelated one made worse or born over the cap, paid
 * for by the first). So the change must SAY what moved where — a ledger line
 * whose reason the gate reads and the diff shows. Empty = a plain shrink (or a
 * pair packDebt cannot judge: a reference without the debt mass, where
 * raisedEntries' legacy guards apply instead). Message text.
 *
 *   - a file NEWLY listed in either map, admitted only because the debt packs;
 *   - a dimension whose histogram packs but is not ELEMENT-WISE dominated by
 *     the frozen one (sorted largest first, no more values and none larger at
 *     its rank): a value went UP somewhere, or a count rose — a split, a trade.
 */
export function relocationEvents(previous: ComplexityBaseline, next: ComplexityBaseline): string[] {
	const events: string[] = [];
	for (const dimension of FILE_DIMENSIONS) {
		const frozenDebt = previous.debt?.[dimension.debt];
		const nextDebt = next.debt?.[dimension.debt];
		if (frozenDebt === undefined || nextDebt === undefined) continue;
		if (!packDebt(frozenDebt, nextDebt).ok) continue; // growth: raisedEntries owns it
		const before = dimension.entries(previous);
		for (const [file, value] of Object.entries(dimension.entries(next)).sort(([a], [b]) =>
			a < b ? -1 : a > b ? 1 : 0,
		)) {
			if (before[file] === undefined)
				events.push(
					`${file}: newly listed at ${dimension.label} ${value} — relocated debt (a move or a split lands here)`,
				);
		}
		const was = valuesOf(frozenDebt);
		const now = valuesOf(nextDebt);
		const dominated =
			now.length <= was.length && now.every((value, rank) => value <= (was[rank] as number));
		if (!dominated)
			events.push(
				`debt.${dimension.debt}: the excess histogram packs into the frozen one but is not element-wise below it (${was.length} -> ${now.length} over-cap functions) — a decomposition, a move, or a trade`,
			);
	}
	return events;
}

/** What `--update` decided: a refusal (message, exit 1) or the baseline to write. */
export type UpdateDecision =
	| { kind: 'refuse'; message: string }
	| { kind: 'write'; baseline: ComplexityBaseline };

/**
 * THE --update DECISION, pure and exported so the gate proves the OUTCOME on
 * constructed fixtures — a conflicted file, a missing file, a growth with and
 * without a reason — instead of grepping the block that calls it.
 *
 * THE ANTI-LAUNDERING GUARD. Every failure message points at --update, so
 * --update must never be able to absorb growth by itself: a shrink-only
 * ratchet whose regeneration silently raises entries is not a ratchet. A
 * regression is a DECISION, and the decision's reason lives in the artifact
 * (the ledger), not in a commit message no gate reads. The writer refuses what
 * the gate would refuse — one predicate (`ledgerProblems`), two doors.
 */
export function updateDecision(
	previous: PreviousBaseline,
	measured: ComplexityBaseline,
	options: { allowRegression: boolean; reason: string | null; today: string },
): UpdateDecision {
	if (previous.kind === 'unparseable') {
		return {
			kind: 'refuse',
			message: [
				`REFUSING to write ${BASELINE_PATH}: the file exists but is not the artifact — ${previous.error}`,
				'A conflict marker or a truncated merge is not "no baseline": resolve the file to the version you mean (the merge-base copy, or one side), then re-run. The generator never compares against a baseline it could not read.',
			].join('\n'),
		};
	}
	const reference = previous.kind === 'present' ? previous.baseline : emptyBaseline();
	const raised = raisedEntries(reference, measured);
	if (!options.allowRegression) {
		if (raised.length > 0) {
			return {
				kind: 'refuse',
				message: [
					`REFUSING to write ${BASELINE_PATH}: this would RAISE ${raised.length} entr${raised.length === 1 ? 'y' : 'ies'} — i.e. freeze a complexity INCREASE${previous.kind === 'absent' ? ' (there is no committed baseline: every over-cap file is new)' : ''}. That is the one thing this ratchet exists to stop, and it must never happen as a side effect of "the gate was red so I ran the fix command".`,
					...raised.map((entry) => `  ^ ${entry}`),
					'',
					'Two legitimate answers, and only two:',
					'  (a) SIMPLIFY the function — split it, extract the branchy part; then --update writes cleanly;',
					`  (b) if the complexity is genuinely irreducible, say so out loud: ${FIX_COMMAND} --allow-regression --reason "<why>" — the reason is written into the baseline ledger, where the gate reads it, and the raised number is a visible, reviewable diff.`,
				].join('\n'),
			};
		}
	}
	if (options.allowRegression) {
		const problem =
			options.reason === null
				? 'none given'
				: thinReasonProblem(options.reason, LEDGER_REASON_MIN_WORDS);
		if (problem !== null) {
			return {
				kind: 'refuse',
				message: `REFUSING: --allow-regression needs --reason "<text>": ${problem}. A reason names the IRREDUCIBLE structure that forces the growth (at least ${LEDGER_REASON_MIN_WORDS} words; "temporary" and "later" are not reasons). It is written into ${BASELINE_PATH}'s ledger.`,
			};
		}
	}
	const relocations = relocationEvents(reference, measured);
	if (relocations.length > 0 && raised.length === 0) {
		const problem =
			options.reason === null
				? 'none given'
				: thinReasonProblem(options.reason, LEDGER_REASON_MIN_WORDS);
		if (problem !== null) {
			return {
				kind: 'refuse',
				message: [
					`REFUSING to write ${BASELINE_PATH} without a reason: the debt did not grow (every over-cap function packs into the frozen debt), but the change RELOCATED it — and a move or a split cannot be told from a trade by the numbers alone:`,
					...relocations.map((entry) => `  ~ ${entry}`),
					'',
					`Say what moved where: ${FIX_COMMAND} --reason "<which function moved or was split, from where to where>" (no --allow-regression: nothing grew). The reason (${problem}) is written into the ledger line this change appends, where the gate reads it.`,
				].join('\n'),
			};
		}
	}
	const baseline = appendLedger(
		reference,
		measured,
		options.reason,
		options.today,
		raised.length > 0 || relocations.length > 0,
	);
	const ledgerRed = ledgerProblems(baseline);
	if (ledgerRed.length > 0) {
		return {
			kind: 'refuse',
			message: [
				`REFUSING to write ${BASELINE_PATH}: its ledger would not pass the gate:`,
				...ledgerRed.map((line) => `  ^ ${line}`),
			].join('\n'),
		};
	}
	return { kind: 'write', baseline };
}

/**
 * The artifact at a git revision, for `--check --reference <rev>`. Throws when
 * the revision or the file cannot be read: an EXPLICIT reference that cannot be
 * resolved is a red gate, never a skipped leg.
 *
 * A value that names an EXISTING FILE is read as the reference artifact itself
 * (the gate's scratch probes, like `--baseline <path>`): that is how the
 * `--check --reference` EXIT CODE is proved on a rewritten history without
 * planting objects in the repository. CI passes a merge-base sha, never a path.
 */
export function loadReferenceBaseline(rev: string): ComplexityBaseline {
	if (rev.trim() === '') {
		// `git show ':<path>'` reads the INDEX, so an empty reference compared the
		// working tree against itself and every prefix leg was vacuous — exactly
		// what `--reference "$(git merge-base …)"` produces when merge-base fails.
		throw new Error(
			`crap_baseline: --reference is empty — the caller's revision lookup (merge-base, base branch fetch) produced nothing. An explicit reference that does not resolve is a red gate, not a comparison against the index.`,
		);
	}
	if (existsSync(rev) && statSync(rev).isFile()) {
		return JSON.parse(readFileSync(rev, 'utf-8')) as ComplexityBaseline;
	}
	const proc = Bun.spawnSync(['git', 'show', `${rev}:${BASELINE_PATH}`], {
		cwd: REPO_ROOT,
		stdout: 'pipe',
		stderr: 'pipe',
	});
	if (proc.exitCode !== 0) {
		throw new Error(
			`crap_baseline: cannot read ${BASELINE_PATH} at --reference ${rev}: ${proc.stderr.toString().trim()}. An explicit reference that does not resolve is a red gate, not a skipped one.`,
		);
	}
	return JSON.parse(proc.stdout.toString()) as ComplexityBaseline;
}

/** The `--reference <rev>` (or `--reference=<rev>`) argument, or null when absent. */
export function readReferenceArg(argv: readonly string[]): string | null {
	const value = readFlagValue(argv, '--reference');
	const named = argv.some((arg) => arg === '--reference' || arg.startsWith('--reference='));
	if (named && (value === null || value.trim() === '')) {
		// The flag was GIVEN and its value is missing or blank (an unquoted
		// `$(git merge-base …)` that printed nothing): that is an explicit reference
		// that did not resolve, never "no reference asked for".
		throw new Error(
			'crap_baseline: --reference was given without a revision — an explicit reference that does not resolve is a red gate, not an absent one.',
		);
	}
	return value;
}

function main(): number {
	const args = new Set(process.argv.slice(2));
	const update = args.has('--update');
	const check = args.has('--check');
	const report = args.has('--report');
	const allowRegression = args.has('--allow-regression');
	const reason = readReasonArg(process.argv.slice(2));
	const referenceRev = readReferenceArg(process.argv.slice(2));
	// `--baseline <path>`: the artifact to read (and on --update, write) instead
	// of the committed one — for the gate's subprocess probes over a scratch
	// copy (a conflict marker, a missing file). CI never passes it.
	const baselinePath =
		readFlagValue(process.argv.slice(2), '--baseline') ?? join(REPO_ROOT, BASELINE_PATH);

	if (!update && !check && !report) {
		console.error(
			[
				'usage: bun run scripts/crap_baseline.ts (--check [--reference <git-rev>] | --update [--allow-regression --reason "<text>"] | --report)',
				`  --check   compare ${SCAN_ROOT} against the frozen baseline; exit 1 on any drift`,
				'  --update  rewrite engineering/crap_complexity_baseline.json from the measurement',
				'  --report  print the census and the worst offenders; never fails',
				'  --allow-regression  with --update: permit RAISING an entry or freezing new debt (an',
				'                      over-cap function the frozen debt mass cannot hold). Without it',
				'                      --update may only lower, remove, or (with --reason) list relocated debt.',
				'  --reason "<text>"   with --allow-regression: WHY the debt grows; alone: WHAT MOVED WHERE',
				'                      when debt was relocated (a move, a split). Written into the baseline',
				'                      ledger where the gate reads it (a commit message is not).',
				'  --reference <rev>   with --check: ALSO prove the ledger is append-only against the',
				'                      artifact at that git revision (the merge-base, where history exists;',
				"                      an existing file path is read as the artifact — the gate's probes).",
				'  --baseline <path>   read/write the artifact at <path> instead of the committed one',
				"                      (the gate's scratch probes; never passed by CI).",
			].join('\n'),
		);
		return 2;
	}

	const results = measure();
	const census = summarize(results);

	if (report) {
		console.log(
			`${SCAN_ROOT}: ${census.files} files, ${census.functions} functions; ${census.functionsOverCap} over complexity ${COMPLEXITY_CAP} across ${census.filesOverCap} files (excess ${census.complexityExcess}); ${census.functionsOverLength} over ${LENGTH_CAP} lines across ${census.filesOverLength} files (excess ${census.lengthExcess}).`,
		);
		const worst = [...results]
			.filter((result) => result.worst !== null)
			.sort((a, b) => b.maxComplexity - a.maxComplexity || byPath(a, b))
			.slice(0, 20);
		console.log('most complex:');
		for (const result of worst) {
			console.log(
				`  ${String(result.maxComplexity).padStart(4)}  ${result.file}  (${result.worst?.name})`,
			);
		}
		const longest = [...results]
			.filter((result) => result.longest !== null)
			.sort((a, b) => b.maxLines - a.maxLines || byPath(a, b))
			.slice(0, 20);
		console.log('longest:');
		for (const result of longest) {
			console.log(
				`  ${String(result.maxLines).padStart(5)}  ${result.file}  (${result.longest?.name})`,
			);
		}
		if (!update && !check) return 0;
	}

	if (update) {
		// The decision is `updateDecision` — pure, exported, proved by the gate on
		// a conflicted file, a missing file and a growth. This block carries it out.
		const decision = updateDecision(readPreviousBaseline(baselinePath), buildBaseline(results), {
			allowRegression,
			reason,
			today: new Date().toISOString().slice(0, 10),
		});
		if (decision.kind === 'refuse') {
			console.error(decision.message);
			return 1;
		}
		writeFileSync(baselinePath, serialize(decision.baseline), 'utf-8');
		console.log(
			`wrote ${baselinePath === join(REPO_ROOT, BASELINE_PATH) ? BASELINE_PATH : baselinePath}: ${Object.keys(decision.baseline.files).length} files over complexity ${COMPLEXITY_CAP}, ${Object.keys(decision.baseline.lengths ?? {}).length} over ${LENGTH_CAP} lines (of ${census.files} scanned, ${census.functions} functions; ${census.functionsOverCap} over the complexity cap, ${census.functionsOverLength} over the length cap).`,
		);
		return 0;
	}

	const committed = loadBaseline(baselinePath);
	if (wantsCheckJson(process.argv)) {
		return emitRatchetCheck(checkVerdict(results, committed, readPreviousBaseline(baselinePath)));
	}
	const ledgerRed = ledgerProblems(committed);
	if (referenceRev !== null) {
		// Where history exists, prove append-only against it (verify.ts: the
		// merge-base; hermetic.sh: the PR's base tip / the push's `before`). An
		// unresolvable or EMPTY reference throws: loud, never skipped.
		ledgerRed.push(...ledgerPrefixProblems(loadReferenceBaseline(referenceRev), committed));
	}
	if (ledgerRed.length > 0) {
		console.error(
			[
				'DEBT LEDGER (the history inside the baseline) is inconsistent:',
				...ledgerRed.map((line) => `  ! ${line}`),
			].join('\n'),
		);
		return 1;
	}
	const drift = computeDrift(results, committed);
	if (!hasDrift(drift)) {
		console.log(
			`crap baseline clean: ${census.files} files, ${census.functions} functions, ${census.functionsOverCap} over complexity ${COMPLEXITY_CAP}, ${census.functionsOverLength} over ${LENGTH_CAP} lines.`,
		);
		return 0;
	}
	console.error(formatDrift(drift));
	console.error(
		`\nIf the change legitimately LOWERED complexity, regenerate and commit the baseline: ${FIX_COMMAND}`,
	);
	return 1;
}

if (import.meta.main) process.exit(main());
