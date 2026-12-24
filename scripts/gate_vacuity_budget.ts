#!/usr/bin/env bun
/**
 * Regenerate the SHRINK-ONLY vacuity budget (P2-19).
 *
 *   bun run scripts/gate_vacuity_budget.ts                 # report
 *   bun run scripts/gate_vacuity_budget.ts --update        # bank a LOWER count
 *   bun run scripts/gate_vacuity_budget.ts --check --json  # the bank's verdict
 *                                                          # (scripts/lib/ratchet_check.ts RatchetCheck)
 *
 * The gate (test/unit/gate_vacuity_tripwire.test.ts) requires the count to EQUAL
 * the budget, so a fall is red until banked — which is what `baselines:bank`
 * does, through `--update` and never by writing the JSON itself.
 *
 * REFUSES to raise either number: a ratchet that records whatever it measured
 * this minute is not a ratchet, it is a diary. (P2-18 is the general form of
 * that rule; this generator is written to satisfy it from the start.)
 *
 * The ONE deliberate move other than a fall is a RECENSUS: the census rules changed
 * (P3-14 bound each floor to its own census). Every ledger line carries the fingerprint
 * of the rules that measured it (censusFingerprint: the parser version plus every repo
 * module the census imports, censusFiles). What the code CHECKS:
 *   - growth under the SAME rules is refused and red (it is new debt, whatever is said);
 *   - a line whose rules differ from its predecessor's — growth OR fall — needs
 *     `--reason "<12+ words>"` (growth also `--allow-regression`) and must be pinned in
 *     code first (VACUITY_RECENSUS), so every recensus is a reviewed code diff, and a
 *     weaker census cannot pass as burn-down;
 *   - the ledger starts at VACUITY_BIRTH, its recensus lines are exactly
 *     VACUITY_RECENSUS, the counts equal its last line, and that line was measured by
 *     the rules on disk.
 * What the fingerprint CANNOT prove: that the new rules are SHARPER rather than new debt
 * riding a rule edit. That is the reviewer's call on the VACUITY_RECENSUS pin, which
 * says what the census now sees and what the unchanged test tree measures under it.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseLinks, resolveSpecifier } from '../test/helpers/door_census.ts';
import { baselineOrNull, readBaselineFile } from './lib/baseline_file.ts';
import {
	classifyCount,
	emitRatchetCheck,
	type RatchetCheck,
	wantsCheckJson,
} from './lib/ratchet_check.ts';
import { readReasonArg, thinReasonProblem } from './lib/reason_validator.ts';
import {
	CORPUS_FLOOR,
	emptinessAssertions,
	testFilesScanned,
	vacuitySites,
} from './lib/vacuity_census.ts';

const REPO_ROOT = join(import.meta.dir, '..');
const BUDGET_PATH = join(REPO_ROOT, 'engineering', 'gate_vacuity_budget.json');

const NOTE =
	'SHRINK-ONLY budget for P2-19. silent_returns: test bodies that `return` before asserting ' +
	'anything — Bun counts each as a PASS. unfloored_emptiness: emptiness verdicts (toEqual([]) and every equivalent spelling) no floor reaches ' +
	'(a floor counts only for the census it asserts on — scripts/lib/emptiness_binding.ts, P3-14), ' +
	'which pass when the census feeding them read nothing. Both may only go DOWN. ' +
	'The honest idiom for a genuinely unrunnable test is test.skip with the reason in the test NAME. ' +
	'Regenerate with: bun run scripts/gate_vacuity_budget.ts --update (it REFUSES to raise). ledger is ' +
	'the history; each line carries the fingerprint of the census rules that measured it. A line whose ' +
	'rules changed (a recensus, up or down) needs --reason of 12+ words (growth also --allow-regression) ' +
	'and a pin in code (VACUITY_RECENSUS); growth under the same rules is refused. It starts at ' +
	'VACUITY_BIRTH and the counts equal its last line — gate_vacuity_tripwire reads it.';

/** The two budgeted counts — both debt, both meant to fall to zero. */
export interface VacuityCounts {
	silent_returns: number;
	unfloored_emptiness: number;
}

const KEYS = ['silent_returns', 'unfloored_emptiness'] as const;

/**
 * THE BANK'S VERDICT (`--check --json`, scripts/lib/ratchet_check.ts), pure so the
 * bank's gate plants it in both directions (test/unit/baselines_bank_native.test.ts).
 *
 * Both counts are BUDGETS (debt): lower is an improvement the `--update` writer banks
 * flaglessly, higher is growth it refuses. Two things are regressions no matter what
 * the counts say:
 *   - a walk at or under the corpus floor (`CORPUS_FLOOR`, scripts/lib/vacuity_census.ts —
 *     the ONE value the gate asserts too): both counts are meant to FALL to zero, so a
 *     census that read nothing looks like the best burn-down ever, and the bank must see
 *     a blind walk as a regression, never as an improvement to write down;
 *   - a missing budget (`budget === null`): not "no constraints" — a regression the bank
 *     must not paper over by minting one.
 */
export function vacuityVerdict(
	scanned: number,
	counts: VacuityCounts,
	budget: VacuityCounts | null,
): RatchetCheck {
	const verdict: RatchetCheck = {
		ratchet: 'gate_vacuity_budget',
		baselines: ['engineering/gate_vacuity_budget.json'],
		improvements: [],
		regressions: [],
	};
	if (scanned <= CORPUS_FLOOR) {
		verdict.regressions.push(
			`vacuity: only ${scanned} test files scanned (floor ${CORPUS_FLOOR}) — the walk went blind; fix the census, never the budget`,
		);
	}
	if (budget === null) {
		verdict.regressions.push(
			'engineering/gate_vacuity_budget.json is missing — the ratchet cannot run without it',
		);
	} else {
		for (const key of KEYS) classifyCount(verdict, key, budget[key], counts[key]);
	}
	return verdict;
}

/** One line of the budget's history: the counts after a change, the census rules that measured them, and why, when they grew. */
export interface BudgetLedgerLine extends VacuityCounts {
	measured: string;
	/** censusFingerprint() of the rules that measured this line (absent on the birth line). */
	census?: string;
	reason?: string;
	/** A RECENSUS line's proof: the commit before it, measured under the NEW rules. */
	base?: BaseMeasure;
}

/** A commit's test tree measured under the current census rules (measureCommit). */
export interface BaseMeasure extends VacuityCounts {
	commit: string;
}

/** A recensus as pinned in code: the line, its rules and its base proof. */
export type PinnedRecensus = Readonly<
	VacuityCounts & { measured: string; census: string; base: Readonly<BaseMeasure> }
>;

/** The budget file as written: the counts, and the APPEND-ONLY history that explains them. */
export interface BudgetFile extends VacuityCounts {
	measured: string;
	ledger: BudgetLedgerLine[];
}

/**
 * The history's FIRST line, pinned in CODE so the artifact cannot restart its own debt at
 * a number nobody reasoned for (the crap ratchet's LEDGER_BIRTH pattern): the budget as it
 * stood when the ledger began.
 */
export const VACUITY_BIRTH: Readonly<BudgetLedgerLine> = Object.freeze({
	measured: '2026-12-18',
	silent_returns: 148,
	unfloored_emptiness: 90,
});

/**
 * EVERY recensus the budget has ever taken (a line whose census rules differ from its
 * predecessor's — up or down), pinned in CODE, in order: a recensus is a reviewed diff of
 * this file, never only of the JSON, so a ledger line hand-added, rewritten or dropped is
 * red (budgetLedgerProblems). Each entry says what the rules now see and what the
 * UNCHANGED test tree measures under them — the reviewer's evidence that it is a sharper
 * census, not new debt.
 */
export const VACUITY_RECENSUS: readonly PinnedRecensus[] = [
	// P3-14 (2026-12-20): a floor counts only for the verdicts whose census it reaches; every
	// spelling of the verdict counts; `>= 0` is no floor; a world read over another argument,
	// another member of an import, a per-element call in a callback no longer excuses a
	// verdict. Its base — the commit before it — measures the same under these rules.
	{
		measured: '2026-12-20',
		silent_returns: 148,
		unfloored_emptiness: 701,
		census: 'ee341c3fc8914118',
		base: {
			commit: '54689c5d9562847b52fd1bf5acdc06f08844a32e',
			silent_returns: 148,
			unfloored_emptiness: 701,
		},
	},
];

/** Where the census rules begin: every repo module it imports is part of them. */
export const CENSUS_ENTRY = 'scripts/lib/vacuity_census.ts';

/** A repo path that is a file (a specifier candidate may name a directory). */
function isRepoFile(root: string, file: string): boolean {
	const path = join(root, file);
	return existsSync(path) && statSync(path).isFile();
}

/** The census rules: CENSUS_ENTRY and every repo module it imports, transitively, sorted. */
export function censusFiles(root = REPO_ROOT): string[] {
	const known = { has: (file: string) => isRepoFile(root, file) };
	const seen = new Set<string>([CENSUS_ENTRY]);
	const queue = [CENSUS_ENTRY];
	for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
		for (const edge of parseLinks(file, readFileSync(join(root, file), 'utf8')).edges) {
			const target = resolveSpecifier(file, edge.specifier, known);
			if (target === null || seen.has(target)) continue;
			seen.add(target);
			queue.push(target);
		}
	}
	return [...seen].sort();
}

/** Where the census parser declares its version (repo-relative). */
export const PARSER_MANIFEST = 'node_modules/@babel/parser/package.json';

/** The version of the parser the census reads code with — part of the rules too. */
function parserVersion(root: string): string {
	const manifest = join(root, PARSER_MANIFEST);
	return (JSON.parse(readFileSync(manifest, 'utf8')) as { version: string }).version;
}

/** A fingerprint of the census rules on disk: the parser version + censusFiles (sha-256, 16 hex). */
export function censusFingerprint(root = REPO_ROOT): string {
	const hash = createHash('sha256').update(`@babel/parser@${parserVersion(root)}\n`);
	for (const file of censusFiles(root))
		hash.update(`${file}\n`).update(readFileSync(join(root, file)));
	return hash.digest('hex').slice(0, 16);
}

/** The words a growth line's reason needs — the shared ledgered-growth floor (crap, shellcheck). */
export const RAISE_REASON_MIN_WORDS = 12;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function isCount(value: unknown): boolean {
	return Number.isInteger(value) && (value as number) >= 0;
}

/** A record's own fields, or none for anything that is not an object. */
function fieldsOf(value: unknown): Record<string, unknown> {
	return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function isCountLine(value: unknown): value is BudgetLedgerLine {
	const line = fieldsOf(value);
	const dated = typeof line.measured === 'string' && DATE.test(line.measured);
	const reasoned = [line.reason, line.census].every(
		(text) => text === undefined || typeof text === 'string',
	);
	return dated && reasoned && KEYS.every((key) => isCount(line[key]));
}

/** The budget's shape, or a throw readBaselineFile reports as CORRUPT (P3-17). */
export function validBudget(value: unknown): BudgetFile {
	const ledger = (value as { ledger?: unknown } | null)?.ledger;
	if (
		!isCountLine(value) ||
		!Array.isArray(ledger) ||
		ledger.length === 0 ||
		!ledger.every(isCountLine)
	) {
		throw new Error(
			'needs integer silent_returns/unfloored_emptiness, a measured date and a non-empty ledger of such lines',
		);
	}
	return value as BudgetFile;
}

/** The budget, null when absent; a present budget that does not parse or hold its shape THROWS. */
export function readBudget(path = BUDGET_PATH): BudgetFile | null {
	return baselineOrNull(
		readBaselineFile(path, 'engineering/gate_vacuity_budget.json', validBudget),
	);
}

function sameCounts(a: VacuityCounts, b: VacuityCounts): boolean {
	return KEYS.every((key) => a[key] === b[key]);
}

function grewOver(before: VacuityCounts, after: VacuityCounts): string[] {
	return KEYS.filter((key) => after[key] > before[key]).map(
		(key) => `${key} ${before[key]} → ${after[key]}`,
	);
}

function isRecensus(previous: BudgetLedgerLine, line: BudgetLedgerLine): boolean {
	return line.census !== previous.census;
}

function lineProblem(
	previous: BudgetLedgerLine,
	line: BudgetLedgerLine,
	index: number,
): string | null {
	const where = `ledger[${index}] (${line.measured})`;
	const growth = grewOver(previous, line);
	if (!isRecensus(previous, line))
		return growth.length === 0
			? null
			: `${where}: the budget GREW (${growth.join(', ')}) under the SAME census rules — that is new debt, no sharper census explains it`;
	const problem =
		thinReasonProblem(line.reason ?? null, RAISE_REASON_MIN_WORDS) ?? baseProblem(line);
	return problem === null ? null : `${where}: the census rules changed and the line ${problem}`;
}

function recensusLines(ledger: readonly BudgetLedgerLine[]): BudgetLedgerLine[] {
	return ledger.filter(
		(line, at) => at > 0 && isRecensus(ledger[at - 1] as BudgetLedgerLine, line),
	);
}

function pinnedKey(
	line: VacuityCounts & { measured: string; census?: string; base?: BaseMeasure },
): string {
	const base =
		line.base === undefined
			? '-'
			: `${line.base.commit} ${line.base.silent_returns}/${line.base.unfloored_emptiness}`;
	return `${line.measured} ${line.silent_returns}/${line.unfloored_emptiness} ${line.census ?? '-'} base ${base}`;
}

/** What a recensus line lacks in its base proof, or null: a base, and no growth over it. */
function baseProblem(line: BudgetLedgerLine): string | null {
	if (line.base === undefined)
		return 'names no base commit measured under the new rules (--base <sha>)';
	const over = grewOver(line.base, line);
	return over.length === 0
		? null
		: `measures MORE than its base tree under the same new rules (${over.join(', ')}) — that is new debt riding a rule change, not a sharper census`;
}

function birthProblem(first: BudgetLedgerLine | undefined): string | null {
	const born =
		first !== undefined &&
		first.measured === VACUITY_BIRTH.measured &&
		sameCounts(first, VACUITY_BIRTH);
	return born
		? null
		: `ledger[0]: the history must begin at its birth (${pinnedKey(VACUITY_BIRTH)}) — restore the committed ledger.`;
}

function pinnedProblem(
	ledger: readonly BudgetLedgerLine[],
	pinned: typeof VACUITY_RECENSUS,
): string | null {
	const found = recensusLines(ledger).map(pinnedKey);
	const expected = pinned.map(pinnedKey);
	return found.join('|') === expected.join('|')
		? null
		: `the ledger's recensus lines (${found.join(', ') || 'none'}) are not the ones pinned in code (VACUITY_RECENSUS: ${expected.join(', ') || 'none'}) — a recensus is a reviewed code change; a hand-added, rewritten or dropped line is not one.`;
}

/**
 * What is wrong with a budget's history (empty = sound):
 *   - it starts at VACUITY_BIRTH (pinned in code);
 *   - no line grew under the same census rules as its predecessor (that is new debt);
 *   - every recensus line (rules changed, up or down) carries a reason of
 *     RAISE_REASON_MIN_WORDS words, and the recensus lines are exactly VACUITY_RECENSUS;
 *   - the budget's counts equal its LAST line;
 *   - the last line was measured by the census rules on disk (`liveCensus`): a change to
 *     the rules is re-banked, so no count stands that the current rules did not measure.
 */
export function budgetLedgerProblems(
	budget: BudgetFile,
	liveCensus: string | null = null,
	pinned: typeof VACUITY_RECENSUS = VACUITY_RECENSUS,
): string[] {
	const ledger = budget.ledger;
	const problems = [birthProblem(ledger[0]), pinnedProblem(ledger, pinned)];
	ledger.forEach((line, at) => {
		if (at > 0) problems.push(lineProblem(ledger[at - 1] as BudgetLedgerLine, line, at));
	});
	const last = ledger.at(-1) as BudgetLedgerLine;
	if (!sameCounts(budget, last))
		problems.push(
			`the budget's counts (${budget.silent_returns}/${budget.unfloored_emptiness}) are not its ledger's last line (${last.silent_returns}/${last.unfloored_emptiness}) — a count changed without the generator; regenerate with --update.`,
		);
	if (liveCensus !== null && last.census !== liveCensus)
		problems.push(
			`the census rules on disk (${liveCensus}) are not the ones that measured the last line (${last.census ?? 'none'}) — re-bank with: bun run scripts/gate_vacuity_budget.ts --update --reason "<what the census now sees>"`,
		);
	return problems.filter((problem): problem is string => problem !== null);
}

/** Growth under the same rules, or growth without --allow-regression: the refusal, or null. */
function recensusFlagRefusal(
	last: BudgetLedgerLine,
	line: BudgetLedgerLine,
	argv: readonly string[],
): string | null {
	const shown = grewOver(last, line).join(', ');
	if (!isRecensus(last, line))
		return `REFUSED: ${shown} under the SAME census rules (${line.census}). This ratchet only shrinks — fix the new sites instead of recording them.`;
	return shown !== '' && !argv.includes('--allow-regression')
		? `REFUSED: ${shown} under new census rules — growth needs --allow-regression as well as --reason.`
		: null;
}

/** Why a line may not be written, or null: growth only as a recensus; a recensus reasoned and pinned. */
function lineRefusal(
	last: BudgetLedgerLine,
	line: BudgetLedgerLine,
	argv: readonly string[],
	pinned: typeof VACUITY_RECENSUS,
): string | null {
	const flagProblem = recensusFlagRefusal(last, line, argv);
	if (flagProblem !== null) return flagProblem;
	const problem = thinReasonProblem(line.reason ?? null, RAISE_REASON_MIN_WORDS);
	if (problem !== null)
		return `REFUSED: the census rules changed — the line needs --reason: ${problem}`;
	const unproven = baseProblem(line);
	if (unproven !== null) return `REFUSED: the recensus ${unproven}.`;
	if (!pinned.some((entry) => pinnedKey(entry) === pinnedKey(line)))
		return `REFUSED: pin this recensus in VACUITY_RECENSUS (scripts/gate_vacuity_budget.ts) first — ${JSON.stringify({ measured: line.measured, silent_returns: line.silent_returns, unfloored_emptiness: line.unfloored_emptiness, census: line.census, base: line.base })} — a recensus is a reviewed code change.`;
	return null;
}

/** Under the same rules: nothing changed appends nothing, a fall a bare line; else null. */
function bareLines(last: BudgetLedgerLine, line: BudgetLedgerLine): BudgetLedgerLine[] | null {
	if (last.census !== line.census || grewOver(last, line).length > 0) return null;
	return sameCounts(last, line) ? [] : [line];
}

/**
 * The line `--update` appends, or the refusal. Nothing changed (counts and rules) appends
 * nothing; a fall under the same rules appends a bare line; anything else must pass
 * lineRefusal, and its line carries the reason. No last line = no budget file: refused, for
 * `--update` never mints one.
 */
export function raiseLedger(
	last: BudgetLedgerLine | undefined,
	counts: VacuityCounts,
	census: string,
	argv: readonly string[],
	measured: string,
	pinned: typeof VACUITY_RECENSUS = VACUITY_RECENSUS,
	base: BaseMeasure | null = null,
): { lines: BudgetLedgerLine[] } | { refused: string } {
	if (last === undefined)
		return {
			refused:
				'REFUSED: engineering/gate_vacuity_budget.json is missing — restore it from git; --update never mints a budget.',
		};
	const { silent_returns, unfloored_emptiness } = counts;
	const line: BudgetLedgerLine = { measured, silent_returns, unfloored_emptiness, census };
	const bare = bareLines(last, line);
	if (bare !== null) return { lines: bare };
	const reasoned = { ...line, reason: readReasonArg(argv) ?? undefined, base: base ?? undefined };
	const refusal = lineRefusal(last, reasoned, argv, pinned);
	return refusal === null ? { lines: [reasoned] } : { refused: refusal };
}

/**
 * A commit's test tree measured under the census rules ON DISK — the base proof of a
 * recensus (the tree before the change, under the new rules). Read with `git archive`,
 * never a checkout; null when the commit is not in this clone.
 */
export function measureCommit(commit: string, root = REPO_ROOT): BaseMeasure | null {
	const resolved = Bun.spawnSync(
		['git', 'rev-parse', '--verify', '--quiet', `${commit}^{commit}`],
		{
			cwd: root,
		},
	);
	const sha = resolved.stdout.toString().trim();
	if (resolved.exitCode !== 0 || !/^[0-9a-f]{40}$/.test(sha)) return null;
	const dir = mkdtempSync(join(tmpdir(), 'vacuity-base-'));
	try {
		const extract = Bun.spawnSync(
			['sh', '-c', `git archive ${sha} test | tar -x -C "$1"`, 'sh', dir],
			{
				cwd: root,
			},
		);
		if (extract.exitCode !== 0)
			throw new Error(
				`measureCommit: cannot read ${sha}'s test tree: ${extract.stderr.toString().trim()}`,
			);
		return {
			commit: sha,
			silent_returns: vacuitySites(dir).length,
			unfloored_emptiness: emptinessAssertions(dir).length,
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** `--base <sha>` measured, or null when not given; throws when it names no commit here. */
function baseArg(argv: readonly string[]): BaseMeasure | null {
	const at = argv.indexOf('--base');
	if (at < 0) return null;
	const commit = argv[at + 1] ?? '';
	const measure = measureCommit(commit);
	if (measure === null) throw new Error(`--base ${commit}: no such commit in this clone`);
	return measure;
}

function main(): number {
	const counts: VacuityCounts = {
		silent_returns: vacuitySites(REPO_ROOT).length,
		unfloored_emptiness: emptinessAssertions(REPO_ROOT).length,
	};

	if (wantsCheckJson(process.argv)) {
		return emitRatchetCheck(vacuityVerdict(testFilesScanned(REPO_ROOT), counts, readBudget()));
	}

	if (!process.argv.includes('--update')) {
		console.log(JSON.stringify(counts, null, '\t'));
		return 0;
	}

	return update(counts);
}

/** `--update`: append the ledger line this measurement earns, or refuse. */
function update(counts: VacuityCounts): number {
	const current = readBudget();
	const measured = new Date().toISOString().slice(0, 10);
	const base = baseArg(process.argv);
	if (base !== null) console.log(`base ${base.commit}:`, base);
	const ledger = raiseLedger(
		current?.ledger.at(-1),
		counts,
		censusFingerprint(),
		process.argv,
		measured,
		VACUITY_RECENSUS,
		base,
	);
	if ('refused' in ledger) {
		console.error(ledger.refused);
		return 1;
	}
	if (current === null) return 1; // refused above: no last line
	const written = {
		_: NOTE,
		...counts,
		measured: ledger.lines.at(-1)?.measured ?? current.measured,
		ledger: [...current.ledger, ...ledger.lines],
	};
	writeFileSync(BUDGET_PATH, `${JSON.stringify(written, null, '\t')}\n`);
	console.log(`wrote ${BUDGET_PATH}:`, counts);
	return 0;
}

if (import.meta.main) process.exit(main());
