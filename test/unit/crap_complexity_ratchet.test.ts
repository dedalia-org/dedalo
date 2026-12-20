/**
 * COMPLEXITY + FUNCTION-LENGTH RATCHET — src/ and every tools/<tool>/server/
 * may only get simpler and shorter.
 *
 * CRAP(m) = comp² × (1 − cov)³ + comp. At full coverage that collapses to
 * CRAP = comp, so a "CRAP ≤ 6" rule IS a hard CYCLOMATIC cap of 6 no matter how
 * well tested a function is. A large share of the engine's functions exceed 6
 * today (the exact census lives in the baseline's `summary`, not restated here
 * where it would go stale), so a flat CRAP ≤ 6 gate can NEVER pass and was
 * rejected. What is enforceable — and what this gate is — is a SHRINK-ONLY
 * RATCHET: every file over the cap is FROZEN at the complexity it has today.
 * This gate freezes the debt; it does not demand it be paid at once. The
 * SECOND dimension is function LENGTH (AST span; LENGTH_CAP lines): the same
 * per-file freeze (`lengths`), the same new-file cap, the same staleness.
 *
 * Coverage is deliberately not an input. There is no lcov artifact in CI
 * (verified: nothing in scripts/ci/ or the workflows produces one), so the
 * original "comp < 8 OR line coverage ≥ 25%" shape cannot back a fast gate —
 * gating on a stale committed lcov would be a lie, and a gate needing an
 * 8-minute coverage run is a gate nobody runs. (For the record: wherever
 * coverage IS discussed in this project it is LINE coverage — Bun emits no
 * BRDA branch records.)
 *
 * ── ONE IMPLEMENTATION OF THE METRIC ─────────────────────────────────────────
 * This gate COMPUTES NOTHING. It imports scripts/lib/complexity.ts (the metric)
 * through scripts/crap_baseline.ts (the generator/drift checker). A second
 * implementation of complexity would make the ratchet worthless: the number the
 * gate enforces must be, by construction, the number `--update` wrote. Every
 * edge-case decision (what counts as a decision node, why `?.` and `finally`
 * do not, why module-level code belongs to no function) lives in that module's
 * header — read it there, it is not restated here.
 *
 * ── THE RULES ────────────────────────────────────────────────────────────────
 *  1. SHRINK-ONLY (the forward gate): no file may EXCEED its recorded baseline
 *     max, and the frozen DEBT census (functionsOverCap / filesOverCap) may not
 *     move. A raised entry is a deliberate, reviewable diff whose reason is
 *     written into the baseline's ledger, and `--update` refuses to write one
 *     without `--allow-regression --reason "<why>"`. Deliberately NOT asserted: the `files` and
 *     `functions` totals. They carry no complexity information, and freezing
 *     them made this gate red on ANY added or removed file — a 4-complexity
 *     helper did it — whose only offered remedy was a blanket regeneration,
 *     training exactly the reflex that could absorb a real regression.
 *  2. STALENESS (what makes it a ratchet, not a floor): a file now BELOW its
 *     entry — or an entry for a file that no longer exists — is a FAILURE.
 *     Without this the ratchet silently loosens: a file improves 19 → 5, nobody
 *     re-freezes it, and it may later regress all the way back to 19 unseen.
 *     Same posture as INLINE_SECTION_ID_MATCH_RATCHET's self-test in
 *     ws_a_tripwires.test.ts, and a deleted/moved entry is stale, never skipped.
 *  3. NEW FILES ARE CAPPED: a file absent from the baseline may not exceed the
 *     complexity cap — it may not enter "population B", the
 *     untested-and-branchy set this whole program targets — nor the length
 *     cap. For complexity: simplify it, or add a NAMED exemption with a
 *     substantive reason. For length there is no exemption map: split it. (A
 *     file holding RELOCATED debt — a function moved or split there, or a trade,
 *     whose excess packs into the frozen debt mass — is listed by
 *     `--update --reason "<what moved where>"`, no flag, and is then no longer
 *     "absent"; debt that does not pack needs `--allow-regression --reason`.)
 *  5. NO SILENT SKIPS AT THE DISCOVERY LAYER: the set of source files under
 *     the scan roots that the metric does NOT measure is PINNED by name. The engine
 *     throws on anything it cannot parse, but a file the glob never returned
 *     throws nothing at all — so the glob follows symlinks and dot-directories
 *     (this repo has a symlink culture), and everything left over is listed.
 *  6. THE COVERAGE-EXEMPT LIST (2026-08-11, part three of the ratchet — its own
 *     describe at the bottom of this file, with its own header): which engine
 *     functions no gate may EXECUTE and why, indexed in
 *     engineering/crap_coverage_exempt.json and MARKED next to the code. It is
 *     about LINE coverage, changes nothing about complexity, and may never be
 *     used to silence a complexity regression.
 *  4. ANTI-VACUITY FLOOR: the scan must prove it actually saw a plausible
 *     corpus. A broken glob, a moved directory or a parser returning [] would
 *     otherwise make rules 1-3 pass having checked NOTHING. This project has
 *     shipped exactly that failure before (client_libs_tripwire's history), so
 *     the floor is not hypothetical hygiene. Rule 4 also asserts the engine's
 *     LOUD-FAILURE posture directly: an unparseable file THROWS, it is never
 *     skipped — a skipped file is a file outside the gate.
 *  7. THE GATE'S OWN PROSE NARRATES RULES, NEVER STATE (2026-08-18): this
 *     file's source, the exempt list and the baseline's `_` header must hold
 *     no status-prose — a sentence pairing a status word with a dated or
 *     sha-shaped instance marker (scripts/lib/status_prose.ts is the ONE
 *     detector; its header defines the pairing and why bare rule wording
 *     stays legal). The precedent was born in THIS file's comments: a
 *     parenthetical once described the ratchet's state at a moment in time,
 *     was load-bearing for nothing, and outlived the moment — teaching the
 *     next reader that a non-green ratchet is the normal condition here and
 *     that regeneration is the reflex. Transient state belongs in
 *     rewrite/LEDGER.md or in the commit message; only the rule belongs in
 *     the gate, and this rule enforces that on the gate itself.
 *
 * ── HONEST LIMITATIONS (stated, not hidden) ──────────────────────────────────
 *  - THIS IS NOT A CRAP SCORE, and no coverage is measured anywhere in it. The
 *    cap is derived from CRAP's BEST CASE (cov = 1); this tree sits at ~85%
 *    LINE coverage, so the gate is strictly WEAKER than a real CRAP ≤ 6 (a
 *    comp-6 function at 50% coverage scores CRAP 10.5, at 0% it scores 42).
 *    The naming is historical: what is enforced is cyclomatic complexity.
 *  - IT COVERS all of src/ and every tools/<tool>/server/, and inside them
 *    `*.ts` only. scripts/ (including the metric and generator this gate
 *    imports), test/, publication/ and client/ are UNGATED — a new branchy
 *    module in any of them passes untouched. Non-.ts source under the roots is
 *    enumerated and PINNED below rather than silently dropped.
 *  - A SPLIT OR A MOVE IS SEEN, AS DEBT MASS (scripts/crap_baseline.ts
 *    `packDebt`): every over-cap function's excess over the cap must pack into
 *    the frozen slots. A function moved to a new file fits its own slot; a god
 *    function split into pieces still over the cap fits the slot it vacated;
 *    a genuinely new over-cap function fits nowhere unless the same change
 *    retired that much debt. What it cannot tell apart, said out loud: such a
 *    TRADE inside one change (the mass does not grow; the per-file entries
 *    still refuse a worse function in an already-listed file). Proved on
 *    constructed measurements in the "debt mass" describe below.
 *  - Rule 3 is strictly weaker than rule 1 today and is a statement of the
 *    ENTRY rule rather than an independent net: an unlisted file at 7 already
 *    fails rule 1 at cap 6, and once `--update` freezes a new branchy file it
 *    is no longer "absent from the baseline" for either rule. What rule 3 buys
 *    is that the unthinking path is red BEFORE regeneration, with a message
 *    that names the two legitimate answers; what makes a regeneration visible
 *    is the baseline diff itself plus rule 1's census assertion.
 *  - The baseline is keyed by FILE (max complexity), so a NEW function below an
 *    already-listed file's max does not move that file's max. It is caught
 *    instead by the census (summary.functionsOverCap counts FUNCTIONS), which
 *    rule 1 asserts.
 *
 * HERMETIC: AST-only. No DB, no network, no coverage artifact, no clock, no
 * randomness — it imports nothing from src/, so the config catalog is never
 * even loaded. Every path it reads is version-controlled, so it runs on a bare
 * clone, and the whole scan is well under a second.
 *
 * Registered in engineering/TRIPWIRES.md + scripts/verify.ts + scripts/ci/hermetic.sh.
 */

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CoverageExemptEntry } from '../../scripts/crap_baseline.ts';
import {
	BASELINE_PATH,
	buildBaseline,
	CENSUS_FLOORS,
	COVERAGE_EXEMPT_MARKER,
	COVERAGE_EXEMPT_PATH,
	computeDrift,
	FIX_COMMAND,
	formatDrift,
	isUnderScanRoots,
	ledgerProblems,
	loadBaseline,
	loadCoverageExempt,
	measure,
	packDebt,
	RESCUED_CLASS,
	SCAN_ROOT,
	unmeasuredSources,
} from '../../scripts/crap_baseline.ts';
import {
	analyzeFile,
	COMPLEXITY_CAP,
	type FileComplexity,
	LENGTH_CAP,
	measureFunctions,
	summarize,
} from '../../scripts/lib/complexity.ts';
import { thinReasonProblem } from '../../scripts/lib/reason_validator.ts';
import { findStatusProse } from '../../scripts/lib/status_prose.ts';

/**
 * ONE scan, shared by all four tests. `measure()` throws on any unreadable or
 * unparseable file, and `loadBaseline()` throws on a missing or malformed
 * baseline — a missing baseline must fail the gate, never degrade into "no
 * constraints". Both throws happen HERE, at module load, so they surface as a
 * loud failure of the whole file rather than as a quiet green.
 */
const RESULTS = measure();
const BASELINE = loadBaseline();
const DRIFT = computeDrift(RESULTS, BASELINE);

/** Shared framing for the failure messages — the thing a reader gets wrong first. */
const METRIC_NOTE =
	'This is CYCLOMATIC COMPLEXITY (CRAP == comp at full coverage, so "CRAP <= 6" IS a cyclomatic cap of 6). ' +
	`A large share of the engine's functions exceed ${COMPLEXITY_CAP} (and some exceed ${LENGTH_CAP} lines) by construction, so a flat cap is unreachable: this gate FREEZES that debt rather than demanding it be paid at once.`;

// ---------------------------------------------------------------------------
// 1. SHRINK-ONLY — the forward gate.
// ---------------------------------------------------------------------------

/*
 * THE REASON VALIDATOR IS SHARED (P2-18 / GATE-23), imported from
 * scripts/lib/reason_validator.ts — the ONE blacklist and the ONE predicate,
 * used here at both sites and by the dependency-advisory and debt-ledger
 * ratchets. A local blacklist lived inside the coverage-exempt describe block
 * while the NEW-FILE exemption check 180 lines above validated by WORD COUNT
 * ALONE, though its failure message promised exactly that blacklist. So "This
 * is temporary and we will refactor it later on" was ACCEPTED by the rule whose
 * own message named it as rejected. ratchet_integrity_tripwire asserts that no
 * second declaration exists anywhere under scripts/ or test/.
 */

describe('crap ratchet — src/ + tools/*/server complexity and length may only shrink', () => {
	test('no file exceeds its frozen baseline max', () => {
		expect(
			DRIFT.regressions,
			`COMPLEXITY GREW past the frozen baseline in ${SCAN_ROOT}. ${METRIC_NOTE}\n` +
				`Each line names the file, its recorded value, the new value, and the offending function with its line:\n${formatDrift({ ...DRIFT, stale: [], summary: [], vacuity: [] })}\n` +
				`Two legitimate answers, and only two: SIMPLIFY the function (split it; extract the branchy part), or RAISE that file's entry DELIBERATELY — edit nothing by hand, run \`${FIX_COMMAND} --allow-regression --reason "<why>"\` (a plain \`${FIX_COMMAND}\` REFUSES to raise an entry, precisely so a red gate cannot be cleared by reflex; the reason is validated and written into the baseline ledger, where this gate reads it), and commit ${BASELINE_PATH} in the same change. Never raise a number to get green.`,
		).toEqual([]);

		// The per-file max cannot see a NEW over-cap function added below an
		// already-listed file's maximum. The DEBT census counts FUNCTIONS, so it can.
		expect(
			DRIFT.summary,
			`FROZEN DEBT CENSUS MISMATCH: the baseline's count of over-cap functions/files disagrees with the measurement. ${METRIC_NOTE}\n${formatDrift({ ...DRIFT, regressions: [], stale: [], vacuity: [] })}\n` +
				`If functionsOverCap GREW, a new over-cap function was added (this is what catches one hiding under an already-listed file's max) — simplify it. If it FELL, the change legitimately improved things: re-freeze with \`${FIX_COMMAND}\`. Only the DEBT numbers are frozen: the plain file/function totals are advisory, so adding or deleting an ordinary file never lands you here.`,
		).toEqual([]);
	});

	// -----------------------------------------------------------------------
	// 2. STALENESS SELF-TEST — what makes this a ratchet rather than a floor.
	// -----------------------------------------------------------------------

	test('ratchet stays honest — no stale entries above reality, and none for files that are gone (staleness self-test)', () => {
		// Precedent: ws_a_tripwires.test.ts's INLINE_SECTION_ID_MATCH_RATCHET
		// self-test. A stale entry makes the ratchet look STRICTER than it is: a
		// file simplified 19 -> 5 that keeps its 19 may climb all the way back to
		// 19 with no gate and no reviewer noticing. computeDrift classifies three
		// stale shapes: entry above the measured value, entry at/under the cap
		// (should not be listed at all), and an entry whose file no longer exists
		// in the scan — a deleted or moved file is STALE, never skipped.
		expect(
			DRIFT.stale,
			`STALE BASELINE ENTRIES in ${BASELINE_PATH} — these no longer match reality, and a too-high entry silently loosens the ratchet (an improved file could regress back to its old value undetected). ` +
				`This includes entries for files that were DELETED or MOVED.\n${formatDrift({ ...DRIFT, regressions: [], summary: [], vacuity: [] })}\n` +
				`The one command that fixes this: \`${FIX_COMMAND}\` — then commit ${BASELINE_PATH} with the change that improved the code.`,
		).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// 3. NEW FILES ARE CAPPED.
// ---------------------------------------------------------------------------

/**
 * A file arriving new under the scan roots may not be born branchy. Frozen debt is a
 * legacy fact; NEW debt is a choice.
 *
 * THIS MUST EQUAL `baseline.cap`. `computeDrift` scores an unlisted file with
 * `frozen ?? cap`, so the generator (`--check`) already refuses a new file above
 * the cap. An earlier draft set this to 7 ("< 8", the population-B threshold)
 * while the cap was 6: a file at exactly 7 then PASSED here and FAILED
 * `--check`, i.e. gate and generator disagreed on the boundary — the one
 * divergence that makes a two-tool ratchet untrustworthy. The population-B
 * threshold of 8 belonged to the coverage alternative ("comp < 8 OR coverage
 * >= 25%"), and that clause was dropped: no lcov artifact exists in CI, so
 * nothing could evaluate it honestly. With the escape hatch gone, the
 * principled number is the CRAP cap itself.
 */
const NEW_FILE_CAP = COMPLEXITY_CAP;

/**
 * NAMED exemptions — never a bare set, never a silent skip. Key = repo-relative
 * path, value = the substantive reason this file could not be written under
 * complexity ${NEW_FILE_CAP}. "Refactor is hard" and "temporary" are not
 * reasons; a reason names the irreducible structure (e.g. an exhaustive
 * dispatch over a wire enum whose arms have no shared shape).
 *
 * EMPTY BY CONSTRUCTION as of 2026-08-09 — nothing in the tree required one.
 * Adding an entry is a reviewable act; the tests below assert both that the
 * reason is substantive and that the exemption is not stale.
 */
const NEW_FILE_COMPLEXITY_EXEMPTIONS: Readonly<Record<string, string>> = {};

describe('crap ratchet — a NEW file may not be born over either cap', () => {
	// The gate and the generator must score an unlisted file IDENTICALLY.
	// computeDrift uses `frozen ?? baseline.cap`; this rule uses NEW_FILE_CAP. If
	// they ever differ, a file at the boundary passes one and fails the other, and
	// a developer gets a red `--check` from a green suite (or worse, the reverse).
	test('the new-file cap agrees with the baseline cap the generator scores against', () => {
		expect(
			BASELINE.cap,
			`Baseline cap ${BASELINE.cap} != the cap this rule enforces (${NEW_FILE_CAP}). ` +
				'An unlisted file would then be judged differently by `bun test` and by ' +
				'`scripts/crap_baseline.ts --check`. Fix the baseline, not this assertion.',
		).toBe(NEW_FILE_CAP);
	});

	test(`files absent from the baseline stay at or under complexity ${NEW_FILE_CAP}`, () => {
		const violations: string[] = [];
		for (const result of RESULTS) {
			if (BASELINE.files[result.file] !== undefined) continue; // frozen debt, rule 1 owns it
			if (NEW_FILE_COMPLEXITY_EXEMPTIONS[result.file] !== undefined) continue;
			if (result.maxComplexity <= NEW_FILE_CAP) continue;
			const worst = result.worst;
			violations.push(
				`${result.file}: ${result.maxComplexity}` +
					(worst ? ` (${worst.name} at line ${worst.line})` : ''),
			);
		}
		expect(
			violations,
			`A NEW file under ${SCAN_ROOT} is born over complexity ${NEW_FILE_CAP}. ${METRIC_NOTE} Frozen debt is a legacy fact; new debt is a choice, and a file at 8+ enters "population B" — the untested-and-branchy set this whole program targets.\n` +
				`Two legitimate answers, and only two: (a) SIMPLIFY it — extract the branchy part into its own named function; (b) add a NAMED entry to NEW_FILE_COMPLEXITY_EXEMPTIONS in this file with a SUBSTANTIVE reason naming the irreducible structure (an exhaustive dispatch over a wire enum, a generated table). "Temporary" or "will refactor later" is not a reason and the reason test below will reject a thin one. Do NOT add the file to ${BASELINE_PATH} to make this green.\nOffenders: ${violations.join(', ')}`,
		).toEqual([]);
	});

	test(`files absent from the length baseline stay at or under ${LENGTH_CAP} lines per function`, () => {
		const violations: string[] = [];
		for (const result of RESULTS) {
			if (BASELINE.lengths?.[result.file] !== undefined) continue; // frozen debt, rule 1 owns it
			if (result.maxLines <= LENGTH_CAP) continue;
			violations.push(
				`${result.file}: ${result.maxLines} lines` +
					(result.longest ? ` (${result.longest.name} at line ${result.longest.line})` : ''),
			);
		}
		expect(
			violations,
			`A NEW function longer than ${LENGTH_CAP} lines (AST span) in a file with no length entry. Split it: extract the phases into named functions — an orchestrator reads as a list of steps. There is no named exemption for length. Do NOT add the file to ${BASELINE_PATH} by hand; a function MOVED or SPLIT here from listed debt is listed by \`${FIX_COMMAND} --reason "<what moved where>"\` (no flag: it packs), new debt is refused without --allow-regression --reason.\nOffenders: ${violations.join(', ')}`,
		).toEqual([]);
		// The length dimension saw real code: the floor and the cap agree with the artifact.
		expect(BASELINE.lengthCap).toBe(LENGTH_CAP);
		expect(
			Object.keys(BASELINE.lengths ?? {}).length,
			'the length baseline lists implausibly few files — a truncated or hand-edited artifact',
		).toBeGreaterThanOrEqual(50);
	});

	test('every new-file exemption carries a substantive reason and is not stale', () => {
		// An exemption with no reason, or one for a file that no longer needs it,
		// is the same defect as a stale ratchet entry: the list looks like it is
		// doing work it is not.
		const thin: string[] = [];
		const stale: string[] = [];
		const measured = new Map(RESULTS.map((result) => [result.file, result]));
		for (const [file, reason] of Object.entries(NEW_FILE_COMPLEXITY_EXEMPTIONS)) {
			const problem = thinReasonProblem(reason, 8);
			if (problem !== null) {
				thin.push(`${file}: ${JSON.stringify(reason)} — ${problem}`);
			}
			const result = measured.get(file);
			if (!result) {
				stale.push(`${file}: exempted but not present in ${SCAN_ROOT} (deleted or moved)`);
			} else if (result.maxComplexity <= NEW_FILE_CAP) {
				stale.push(
					`${file}: exempted but now measures ${result.maxComplexity} (at or under ${NEW_FILE_CAP}) — the exemption is no longer needed`,
				);
			} else if (BASELINE.files[file] !== undefined) {
				stale.push(
					`${file}: exempted AND listed in ${BASELINE_PATH} — the baseline entry already governs it; delete the exemption`,
				);
			}
		}
		expect(
			thin,
			`Thin new-file exemption reason(s). A reason must name the IRREDUCIBLE structure that forces the complexity (at least a sentence); "temporary", "TODO", "hard to split" are not reasons: ${thin.join(', ')}`,
		).toEqual([]);
		expect(
			stale,
			`Stale NEW_FILE_COMPLEXITY_EXEMPTIONS entries — delete them (an exemption that no longer applies makes the gate look stricter than it is): ${stale.join(', ')}`,
		).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// 4. ANTI-VACUITY FLOOR.
// ---------------------------------------------------------------------------

/**
 * WHY THIS EXISTS: every assertion above is of the form "this list of
 * violations is empty". A broken glob, a renamed/moved scan root, a parser
 * returning no functions, or a scan root that silently resolves to nothing
 * would make ALL of them pass having inspected NOTHING — a green gate that
 * proves the opposite of what it claims. This project has already shipped that
 * exact failure (client_libs_tripwire quietly asserting over an absent tree),
 * which is why the floor is mandatory rather than decorative.
 *
 * The floor numbers (CENSUS_FLOORS, exported by the generator so the checker
 * and this gate cannot disagree) sit deliberately far BELOW the measured census
 * so ordinary churn — deleting a module, merging two files — never trips them.
 * They are a sanity floor, not a second baseline.
 */
/** A known-branchy, long-lived core file — the canary that the scan saw real code. */
const KNOWN_BRANCHY_FILE = 'src/core/api/dispatch.ts';
const KNOWN_BRANCHY_FLOOR = 10;
/** Sanity floors under the tools/<tool>/server leg — deliberately far below its measured census (`--report`). */
const TOOL_SERVER_FILE_FLOOR = 40;
const TOOL_SERVER_TOOL_FLOOR = 15;

describe('crap ratchet — the scan is not vacuous', () => {
	test('the measurement saw a plausible corpus, and an unparseable file fails LOUDLY', () => {
		// summarize() — the SAME aggregation the baseline and the checker use. A
		// second reduce here would be a second implementation of the census the
		// rest of the gate trusts.
		const totals = summarize(RESULTS);
		expect(
			totals.files,
			`Vacuous scan: only ${totals.files} files measured under ${SCAN_ROOT} (floor ${CENSUS_FLOORS.files}). Every "no violations" assertion in this file is meaningless at this size — the scan root moved, the glob broke, or the tree is not checked out. Fix the scanner, never the floor.`,
		).toBeGreaterThanOrEqual(CENSUS_FLOORS.files);
		expect(
			totals.functions,
			`Vacuous scan: only ${totals.functions} functions measured under ${SCAN_ROOT} (floor ${CENSUS_FLOORS.functions}). A parser that returns no function nodes makes this whole gate green while checking nothing. Fix the scanner, never the floor.`,
		).toBeGreaterThanOrEqual(CENSUS_FLOORS.functions);
		// The checker carries the same floor, so `--check` cannot be green over a
		// vacuous scan either (a vacuous regeneration would otherwise agree with
		// itself). Asserted here so the two can never drift apart.
		expect(
			DRIFT.vacuity,
			`The drift checker itself reports a vacuous measurement:\n${formatDrift({ ...DRIFT, regressions: [], stale: [], summary: [] })}`,
		).toEqual([]);

		// A named canary: the totals could in principle be met by junk, so pin one
		// long-lived, genuinely branchy file and require a non-trivial value.
		const canary = RESULTS.find((result) => result.file === KNOWN_BRANCHY_FILE);
		expect(
			canary === undefined ? null : canary.file,
			`Anti-vacuity canary missing: ${KNOWN_BRANCHY_FILE} was not in the measurement. Either the scan is not covering ${SCAN_ROOT}, or the file moved — if it genuinely moved, point KNOWN_BRANCHY_FILE at another long-lived branchy core file.`,
		).toBe(KNOWN_BRANCHY_FILE);
		expect(
			canary?.maxComplexity ?? 0,
			`Anti-vacuity canary ${KNOWN_BRANCHY_FILE} measures ${canary?.maxComplexity ?? 0}, under the floor ${KNOWN_BRANCHY_FLOOR}. A parser that produced empty/trivial function bodies would look exactly like this. Verify the measurement before touching this number.`,
		).toBeGreaterThanOrEqual(KNOWN_BRANCHY_FLOOR);
		expect(
			Object.keys(BASELINE.files).length,
			`${BASELINE_PATH} lists ${Object.keys(BASELINE.files).length} files — a baseline this small cannot be the frozen debt of a ${totals.files}-file tree. A truncated or hand-edited baseline would make the ratchet nearly free.`,
		).toBeGreaterThanOrEqual(200);

		// LOUD FAILURE, NEVER SKIP: a file the scanner cannot parse must fail the
		// gate, not be skipped — a skipped file is a file outside the gate. The
		// engine throws; this asserts that contract instead of trusting it.
		const dir = mkdtempSync(join(tmpdir(), 'crap-ratchet-'));
		try {
			const broken = join(dir, 'broken.ts');
			writeFileSync(broken, 'export function f(: { if (}\n', 'utf-8');
			expect(() => analyzeFile(broken, 'broken.ts')).toThrow();

			// A file that does not exist must throw too (never an empty result).
			expect(() => analyzeFile(join(dir, 'absent.ts'), 'absent.ts')).toThrow();

			// The plugin list is not self-validating (babel silently accepts unknown
			// plugin names), so assert the one load-bearing case behaviourally: a
			// decorated class method must PARSE. A plugin rename then shows up as a
			// red test here rather than as a mystery throw over the whole tree.
			const decorated = join(dir, 'decorated.ts');
			writeFileSync(
				decorated,
				'declare const dec: MethodDecorator;\nclass A { @dec m(x: number) { return x > 1 ? 1 : 2; } }\nexport default A;\n',
				'utf-8',
			);
			const result = analyzeFile(decorated, 'decorated.ts');
			expect(result.functionCount).toBe(1);
			expect(result.maxComplexity).toBe(2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('the tools/<tool>/server scope is MEASURED, and nothing else under tools/ is', () => {
		// src/ alone clears the corpus floor, so a prefix that silently matched
		// nothing under tools/ (or matched tools/<tool>/js) would pass every
		// assertion above — and a plain --update would bank the vanished tool
		// servers as a shrink. Positive control on the scope itself.
		const toolFiles = RESULTS.filter((result) => result.file.startsWith('tools/'));
		expect(
			toolFiles.length,
			`only ${toolFiles.length} tools/<tool>/server files measured — the tools/ leg of the scan (TOOL_SERVER_PREFIX) matched (nearly) nothing.`,
		).toBeGreaterThanOrEqual(TOOL_SERVER_FILE_FLOOR);
		expect(
			new Set(toolFiles.map((result) => result.file.split('/')[1])).size,
			'tools/ files measured come from too few tools — the prefix matched one tool, not every tool server.',
		).toBeGreaterThanOrEqual(TOOL_SERVER_TOOL_FLOOR);
		expect(
			toolFiles.filter((result) => !/^tools\/[^/]+\/server\//.test(result.file)).map((r) => r.file),
			'files under tools/ OUTSIDE a tool server were measured — the scope is src/ + tools/<tool>/server/ only',
		).toEqual([]);
	});

	test('the AST length span is the declaration, nested closures inside, the doc block outside (hand-counted)', () => {
		const dir = mkdtempSync(join(tmpdir(), 'crap-length-'));
		try {
			const path = join(dir, 'span.ts');
			const longBody = Array.from(
				{ length: LENGTH_CAP },
				(_, index) => `\tconst v${index} = ${index};`,
			);
			writeFileSync(
				path,
				[
					'/**', // 1 — the doc block is NOT part of the span
					' * outer: six lines, holding a three-line closure.', // 2
					' */', // 3
					'export function outer(a: number) {', // 4 — outer starts
					'\tconst inner = () => {', // 5 — inner starts
					'\t\treturn a > 1 ? 1 : 2;', // 6
					'\t};', // 7 — inner ends (3 lines)
					'\treturn inner();', // 8
					'}', // 9 — outer ends (6 lines)
					'export function long() {', // 10 — long starts
					...longBody, // 11 .. 10 + LENGTH_CAP
					'}', // 11 + LENGTH_CAP — long ends (LENGTH_CAP + 2 lines)
					'',
				].join('\n'),
				'utf-8',
			);
			const result = analyzeFile(path, 'span.ts');
			expect(result.functionCount).toBe(3);
			expect(result.maxLines).toBe(LENGTH_CAP + 2);
			expect(result.longest?.lines).toBe(LENGTH_CAP + 2);
			expect(result.functionsOverLength).toBe(1);
			expect(result.lengthExcess).toEqual([2]);
			// The two short functions: the closure's own span, and the outer span
			// that contains it (a nested function counts INSIDE its parent).
			const shortPath = join(dir, 'short.ts');
			writeFileSync(
				shortPath,
				readFileSync(path, 'utf-8').split('\n').slice(0, 9).join('\n'),
				'utf-8',
			);
			const short = analyzeFile(shortPath, 'short.ts');
			expect(short.functionCount).toBe(2);
			expect(short.maxLines).toBe(6);
			expect(short.lengthExcess).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// -----------------------------------------------------------------------
	// 5. WHAT THE SCAN DOES NOT MEASURE IS NAMED, NOT SILENT.
	// -----------------------------------------------------------------------

	/**
	 * Every source file under the scan roots that the metric does NOT measure —
	 * other code extensions, plus the `*.test.ts` / `*.d.ts` exclusions.
	 *
	 * WHY THIS IS A GATE AND NOT A COMMENT: "the scan root is src/" reads
	 * as "the directory is covered", and it is not — the metric is `*.ts` only.
	 * Left unpinned, a new `.tsx`/`.js` module (or an engine module named
	 * `foo.test.ts`, which would be excluded by shape) would enter the tree
	 * completely outside the gate with nothing to notice it. Pinned, it arrives
	 * as a red test naming the file.
	 *
	 * EMPTY since 2026-08-16: the three entries were the tools subsystem's
	 * CLIENT-SIDE browser JS, which moved out of src/ to
	 * client/dedalo/core/tools_common/ (WC-006) — src/core is engine TypeScript
	 * and nothing else again. To add a file here you must state which it is.
	 */
	const UNMEASURED_SOURCE_UNDER_SCAN_ROOT: string[] = [];

	test('the source under the scan root that is NOT measured is exactly the named set', () => {
		expect(
			unmeasuredSources(),
			`The set of source files under ${SCAN_ROOT} that this metric does NOT measure has changed. The scan measures *.ts only (minus *.test.ts and *.d.ts), so anything listed here is OUTSIDE the ratchet — which is fine only while it is DISCLOSED. ` +
				`If a new .tsx/.mts/.js module appeared: either bring it into the metric (scripts/lib/complexity.ts MEASURED_EXTENSION) or add it to UNMEASURED_SOURCE_UNDER_SCAN_ROOT in this file with a note saying what it is. If an engine module was named *.test.ts, rename it — that suffix is an undetectable escape hatch. Never delete this assertion to get green.`,
		).toEqual(UNMEASURED_SOURCE_UNDER_SCAN_ROOT);
	});
});

// ---------------------------------------------------------------------------
// 5b. THE DEBT MASS — a move or a split is seen; new debt is refused.
// ---------------------------------------------------------------------------

/**
 * Positive controls on CONSTRUCTED measurements, run through the real fold
 * (`measureFunctions`), the real writer (`buildBaseline`) and the real checker
 * (`computeDrift`): the identity-free rule must accept exactly a move and a
 * split, and refuse new debt wherever it hides. A checker mutated back to
 * "unlisted over-cap file = regression" turns the move/split legs red; one
 * mutated to "packing always ok" turns the new-debt legs green — red here.
 */
describe('crap ratchet — debt MASS: a move or a split is relocation, new debt is refused', () => {
	const fn = (name: string, complexity: number, lines: number) => ({
		name,
		line: 1,
		complexity,
		lines,
	});
	const file = (path: string, ...functions: ReturnType<typeof fn>[]): FileComplexity =>
		measureFunctions(path, [fn('small', 2, 5), ...functions]);
	const GOD = fn('god', COMPLEXITY_CAP + 13, LENGTH_CAP + 50);
	const frozenTree = [file('src/core/zz/a.ts', GOD), file('src/core/zz/b.ts')];
	const frozen = buildBaseline(frozenTree);
	const drift = (tree: FileComplexity[]) => computeDrift(tree, frozen);

	test('the planted baseline froze the god function in both dimensions', () => {
		expect(frozen.files['src/core/zz/a.ts']).toBe(COMPLEXITY_CAP + 13);
		expect(frozen.lengths?.['src/core/zz/a.ts']).toBe(LENGTH_CAP + 50);
		expect(drift(frozenTree).regressions).toEqual([]);
		expect(drift(frozenTree).stale).toEqual([]);
	});

	test('a MOVE to a new file is relocated debt: stale (bank it), never a regression', () => {
		const moved = drift([
			file('src/core/zz/a.ts'),
			file('src/core/zz/b.ts'),
			file('src/core/zz/new.ts', GOD),
		]);
		expect(moved.regressions).toEqual([]);
		expect(moved.stale.filter((line) => line.includes('RELOCATED'))).toHaveLength(2);
		expect(moved.stale.some((line) => line.startsWith('src/core/zz/a.ts:'))).toBe(true);
	});

	test('a SPLIT into pieces still over the caps packs into the vacated slot', () => {
		const split = drift([
			file('src/core/zz/a.ts', fn('god', COMPLEXITY_CAP + 4, LENGTH_CAP + 10)),
			file('src/core/zz/b.ts'),
			file('src/core/zz/piece.ts', fn('piece', COMPLEXITY_CAP + 5, LENGTH_CAP + 20)),
		]);
		expect(split.regressions).toEqual([]);
		expect(split.summary.some((line) => line.startsWith('summary.functionsOverCap'))).toBe(true);
	});

	test("NEW debt is refused — in a new file, and hidden under a listed file's max", () => {
		const inNewFile = drift([
			...frozenTree,
			file('src/core/zz/c.ts', fn('k', COMPLEXITY_CAP + 2, 10)),
		]);
		expect(inNewFile.regressions.some((line) => line.startsWith('src/core/zz/c.ts:'))).toBe(true);
		expect(inNewFile.regressions.some((line) => line.startsWith('debt.complexity:'))).toBe(true);
		const hidden = drift([
			file('src/core/zz/a.ts', GOD, fn('k', COMPLEXITY_CAP + 2, 10)),
			file('src/core/zz/b.ts'),
		]);
		expect(hidden.regressions).toEqual([
			expect.stringContaining('debt.complexity: 1 over-cap function'),
		]);
		const longer = drift([
			file('src/core/zz/a.ts', fn('god', COMPLEXITY_CAP + 13, LENGTH_CAP + 51)),
			file('src/core/zz/b.ts'),
		]);
		expect(longer.regressions.some((line) => line.includes('longest function'))).toBe(true);
		expect(longer.regressions.some((line) => line.startsWith('debt.lines:'))).toBe(true);
	});

	test('packing is best-fit: a set that only packs by pairing pieces is accepted, an overflow is named', () => {
		expect(packDebt({ '6': 1, '10': 1 }, { '5': 2, '6': 1 })).toEqual({ ok: true, unpacked: [] });
		expect(packDebt({ '6': 1 }, { '7': 1 })).toEqual({ ok: false, unpacked: [7] });
		expect(packDebt({}, { '1': 1 }).ok).toBe(false);
		expect(packDebt({ '3': 2 }, {}).ok).toBe(true);
	});

	test('the ledger between mass-carrying lines: a mass rise, a count rise (decomposition: what moved where) or a flat line needs a reason; a shrink does not', () => {
		const line = (functionsOverCap: number, complexityExcess: number, reason?: string) => ({
			generated: '2026-12-21',
			functionsOverCap,
			filesOverCap: 400,
			functionsOverLength: 200,
			complexityExcess,
			lengthExcess: 19000,
			...(reason === undefined ? {} : { reason }),
		});
		const opening = line(1200, 7800);
		const artifact = (next: ReturnType<typeof line>) => ({
			...frozen,
			summary: { ...frozen.summary, ...next },
			ledger: [
				{ generated: '2026-09-01', functionsOverCap: 688, filesOverCap: 268 },
				{
					...opening,
					reason:
						'The scope widened to the whole engine; every function newly measured is frozen debt that was always there but ungated.',
				},
				next,
			],
		});
		expect(ledgerProblems(artifact(line(1199, 7790)))).toEqual([]);
		expect(ledgerProblems(artifact(line(1203, 7790)))[0]).toContain(
			'functionsOverCap 1200 -> 1203 under a mass that did not rise',
		);
		expect(
			ledgerProblems(
				artifact(
					line(
						1203,
						7790,
						'Split the god resolver into three hop handlers in their own modules; each is still over the cap but far smaller.',
					),
				),
			),
		).toEqual([]);
		expect(ledgerProblems(artifact(line(1199, 7801)))[0]).toContain(
			'complexityExcess 7800 -> 7801',
		);
		expect(ledgerProblems(artifact(line(1200, 7800)))[0]).toContain('flat counters');
	});
});

// ---------------------------------------------------------------------------
// 6. THE COVERAGE-EXEMPT LIST — part three of the ratchet.
// ---------------------------------------------------------------------------

/**
 * WHAT THIS PART ADDS. Rules 1-5 above freeze CYCLOMATIC COMPLEXITY. They say
 * nothing about whether a function is exercised at all — and they cannot: there
 * is no lcov artifact in CI, and any COVERAGE figure discussed in this project
 * is LINE coverage, because Bun emits no BRDA branch records. So an engine
 * function absent from every suite raises a question this gate answers by
 * SHAPE rather than by measurement: is that a gap, or a decision?
 * `engineering/crap_coverage_exempt.json` is where a DECISION is recorded, with
 * a reason, and this describe is what makes the record honest.
 *
 * PER DEC-12, THE REASON MUST LIVE NEXT TO THE CODE. An invariant stated only in
 * a list is an invariant without a gate, so the load-bearing assertion here is
 * the MARKER check: the exempt source file must carry `COVERAGE-EXEMPT` next to
 * the exempted symbol. The JSON is the index over those markers, not a substitute
 * for them.
 *
 * IT IS NOT A SILENCER, AND THE GATE ENFORCES THAT. An exemption is for code that
 * CANNOT be covered (it destroys something no scratch surface contains, or it has
 * no decision to assert). It is never a way to quiet a complexity regression.
 * The rule is general — no file currently reporting a regression above may hold
 * an exemption — so nobody can clear a red ratchet by writing a paragraph here.
 *
 * WHAT IT CANNOT DO, said plainly: it cannot verify that a listed function is
 * genuinely uncovered, nor that an unlisted one is covered. That needs the
 * coverage run this project deliberately does not gate on.
 */
/**
 * A top-level DECLARATION of `symbol` in `source` — function / const / let /
 * class, exported or not — or null. An IMPORT of the symbol is not a
 * declaration: GATE-42(b) found an entry whose file only imported the symbol
 * after it had been extracted elsewhere, and `source.includes(symbol)` let it
 * pass; a substring check is not a declaration check.
 */
function findSymbolDeclaration(
	source: string,
	symbol: string,
): { start: number; line: number } | null {
	const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const declaration = new RegExp(
		`^(?:export\\s+)?(?:async\\s+)?(?:function\\s*\\*?\\s*|const\\s+|let\\s+|class\\s+)${escaped}\\b`,
		'm',
	);
	const match = declaration.exec(source);
	if (match === null) return null;
	return { start: match.index, line: source.slice(0, match.index).split('\n').length };
}

/** The next top-level declaration start AFTER `from`, or the end of the source. */
function nextTopLevelDeclarationStart(source: string, from: number): number {
	const next =
		/^(?:export\s+)?(?:async\s+)?(?:function\s*\*?\s*|const\s+|let\s+|class\s+|interface\s+|type\s+)[A-Za-z_$]/gm;
	next.lastIndex = from;
	const match = next.exec(source);
	return match === null ? source.length : match.index;
}

/**
 * The contiguous run of comment / blank lines that ENDS at `declarationStart`
 * (a declaration's own doc block), as [text, startOffset]. Empty when the line
 * above the declaration is code.
 */
function commentRunAbove(
	source: string,
	declarationStart: number,
): { text: string; start: number } {
	const before = source.slice(0, declarationStart);
	const lines = before.split('\n');
	lines.pop(); // the (empty) tail of the declaration's own line
	const block: string[] = [];
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index] ?? '';
		const isComment = /^\s*(\/\*|\*|\/\/)/.test(line) || /\*\/\s*$/.test(line);
		if (!isComment && line.trim() !== '') break;
		block.unshift(line);
	}
	const text = block.join('\n');
	return { text, start: declarationStart - text.length - (block.length > 0 ? 1 : 0) };
}

/**
 * Is the COVERAGE-EXEMPT marker ATTACHED to `symbol`, in one of the three
 * shapes the tree carries? (1) in the contiguous comment block IMMEDIATELY
 * above the declaration (only blank lines between); (2) inside the
 * declaration's own span — up to the NEXT declaration's doc block, which is
 * that declaration's, not this one's (an "arm" exemption: the marker sits on
 * the branch that cannot run); (3) in a REASONED BLOCK comment that NAMES the
 * symbol — a slash-star BLOCK comment of at least NAMING_BLOCK_MIN_LINES lines (one
 * header covering several passes of one file, the reason written out). A bare
 * `// COVERAGE-EXEMPT: see X below` line is a cross-reference, not an
 * attachment, and does not count: shape (3) has to carry the reason itself.
 * A marker elsewhere in the file — the "orphan" GATE-42(b) found, left above
 * a DIFFERENT function by an extraction — is not attached, and a whole-file
 * `source.includes(marker)` cannot tell.
 */
/** Shape (3): the naming block must be a block comment this many lines long. */
const NAMING_BLOCK_MIN_LINES = 4;
function markerAttachedToSymbol(source: string, symbol: string, marker: string): boolean {
	const declaration = findSymbolDeclaration(source, symbol);
	if (declaration === null) return false;
	// (1) the comment run ending at the declaration
	if (commentRunAbove(source, declaration.start).text.includes(marker)) return true;
	// (2) inside the declaration's span, minus the next declaration's own doc block
	const nextStart = nextTopLevelDeclarationStart(source, declaration.start + 1);
	const spanEnd =
		nextStart === source.length ? nextStart : commentRunAbove(source, nextStart).start;
	if (source.slice(declaration.start, Math.max(declaration.start, spanEnd)).includes(marker)) {
		return true;
	}
	// (3) a reasoned BLOCK comment naming the symbol
	const symbolWord = new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
	for (const comment of source.match(/\/\*[\s\S]*?\*\//g) ?? []) {
		if (comment.split('\n').length < NAMING_BLOCK_MIN_LINES) continue;
		if (comment.includes(marker) && symbolWord.test(comment)) return true;
	}
	return false;
}

/**
 * THE ENTRY VALIDATORS — the two per-entry checks the loops below apply,
 * extracted so the positive control runs THE SAME predicates on planted
 * entries (GATE-42(b)): a loop weakened back to `source.includes(symbol)`
 * turns the control red, instead of staying green until the next extraction
 * leaves an orphan behind.
 */
function symbolDeclarationProblem(source: string, symbol: string): string | null {
	if (findSymbolDeclaration(source, symbol) !== null) return null;
	return source.includes(symbol)
		? 'symbol is only REFERENCED in the file (an import, a call), not DECLARED there — it was extracted or renamed; point the entry at the file that declares it'
		: 'symbol not found in the file — renamed or removed, the entry is STALE';
}
function markerAttachmentProblem(source: string, symbol: string): string | null {
	if (!source.includes(COVERAGE_EXEMPT_MARKER)) return 'no marker anywhere in the file';
	if (markerAttachedToSymbol(source, symbol, COVERAGE_EXEMPT_MARKER)) return null;
	return 'the file carries a marker but NONE is attached to this symbol (not in the comment block above its declaration, not inside its body, not naming it) — an orphaned marker sits on some OTHER function';
}

/** The entry's source, or null when the file is gone (the STALE shape). */
function readSourceOrNull(file: string): string | null {
	try {
		return readFileSync(file, 'utf-8');
	} catch {
		return null;
	}
}

describe('crap ratchet — the scan-root predicate, both directions', () => {
	test('src/ and tools/<tool>/server/ are in scope; scripts/, publication/, tool clients and test/ are not', () => {
		for (const inside of [
			'src/core/a.ts',
			'src/diffusion/x/y.ts',
			'tools/tool_x/server/a.ts',
			'tools/tool_x/server/sub/b.ts',
		])
			expect(isUnderScanRoots(inside), inside).toBe(true);
		for (const outside of [
			'scripts/x.ts',
			'publication/x.ts',
			'tools/tool_x/js/a.ts',
			'tools/tool_x/a.ts',
			'tools/server/a.ts',
			'test/unit/x.test.ts',
			'client/dedalo/core/x.ts',
		])
			expect(isUnderScanRoots(outside), outside).toBe(false);
	});
});

/**
 * THE LIST WALKS, as functions of (entries, reader) rather than loops over the
 * real list: the positive control feeds them a PLANTED entry and a fake reader,
 * so the wiring — that each entry actually goes through the validators above —
 * is under the control too, not only the validators.
 */
function exemptEntryProblems(
	entries: readonly CoverageExemptEntry[],
	readSource: (file: string) => string | null,
): string[] {
	const problems: string[] = [];
	const seen = new Set<string>();
	for (const entry of entries) {
		const key = `${entry.file}::${entry.symbol}`;
		if (seen.has(key)) problems.push(`${key}: DUPLICATE entry`);
		seen.add(key);
		if (!isUnderScanRoots(entry.file)) {
			problems.push(`${key}: file is outside ${SCAN_ROOT} — this list covers the scan roots only`);
			continue;
		}
		const source = readSource(entry.file);
		if (source === null) {
			problems.push(`${key}: file does not exist (deleted or moved) — the entry is STALE`);
			continue;
		}
		const declarationProblem = symbolDeclarationProblem(source, entry.symbol);
		if (declarationProblem !== null) problems.push(`${key}: ${declarationProblem}`);
		const reasonProblem = thinReasonProblem(entry.reason, 12);
		if (reasonProblem !== null) {
			problems.push(`${key}: THIN reason ${JSON.stringify(entry.reason)} — ${reasonProblem}`);
		}
		if (typeof entry.class !== 'string' || entry.class.trim() === '') {
			problems.push(`${key}: no class`);
		}
	}
	return problems;
}

function unmarkedExemptEntries(
	entries: readonly CoverageExemptEntry[],
	readSource: (file: string) => string | null,
): string[] {
	const unmarked: string[] = [];
	for (const entry of entries) {
		if (entry.class === RESCUED_CLASS) continue; // handled by its own test below
		const source = readSource(entry.file);
		if (source === null) continue; // already reported as stale above
		const markerProblem = markerAttachmentProblem(source, entry.symbol);
		if (markerProblem !== null) unmarked.push(`${entry.file}::${entry.symbol}: ${markerProblem}`);
	}
	return unmarked;
}

describe('crap ratchet — the COVERAGE-EXEMPT list is named, reasoned, marked and honest', () => {
	const EXEMPT = loadCoverageExempt();
	/** Anti-vacuity: a truncated list would make every check below trivially green. */
	const MIN_ENTRIES = 20;

	test('the list is a plausible corpus (a truncated list checks nothing)', () => {
		expect(
			EXEMPT.entries.length,
			`${COVERAGE_EXEMPT_PATH} holds ${EXEMPT.entries.length} entries — below the floor ${MIN_ENTRIES}. Every assertion in this describe iterates the list, so a truncated or emptied file makes them all pass having inspected nothing. Restore the list; never lower the floor.`,
		).toBeGreaterThanOrEqual(MIN_ENTRIES);
	});

	test('every entry names a real file and symbol, is unique, and carries a substantive reason', () => {
		const problems = exemptEntryProblems(EXEMPT.entries, readSourceOrNull);
		expect(
			problems,
			`${COVERAGE_EXEMPT_PATH} is stale or thin. This list records which engine functions no test may execute, and why — it is about LINE COVERAGE (Bun emits no BRDA records, so nothing in this repo measures branch coverage) and has NO effect on the complexity ratchet. A reason must name the IRREDUCIBLE structure: what executing the function would destroy, or why there is no decision to assert. "Temporary" and "hard to test" are not reasons. If a symbol was renamed or deleted, update or remove the entry — a stale exemption makes the list look like it is doing work it is not.\n  ${problems.join('\n  ')}`,
		).toEqual([]);
	});

	test(`the reason lives NEXT TO THE CODE — every exempt file carries the ${COVERAGE_EXEMPT_MARKER} marker`, () => {
		// THE LOAD-BEARING ONE (DEC-12). A reason readable only in engineering/ is
		// invisible to the person editing the function, which is exactly who needs
		// it. The JSON indexes the markers; it does not replace them.
		const unmarked = unmarkedExemptEntries(EXEMPT.entries, readSourceOrNull);
		expect(
			unmarked,
			`These exempt symbols carry no ATTACHED ${COVERAGE_EXEMPT_MARKER} marker. Per DEC-12 an invariant stated without a mechanical gate is prohibited, and an exemption stated only in ${COVERAGE_EXEMPT_PATH} is exactly that: place the reason in a comment ON the function, then this gate holds the two together. (Again: this is LINE-coverage bookkeeping, not a complexity rule.)\n  ${unmarked.join('\n  ')}`,
		).toEqual([]);
	});

	test('positive controls: an imported-only symbol and an orphaned marker are REPORTED', () => {
		// The two GATE-42(b) shapes, planted. Without these the two checks above
		// could be weakened back to substring tests and stay green.
		const importedOnly = [
			"import { resolveUserName } from '../security/user_identity.ts';",
			'',
			'export function foldStatsRows(): void {',
			'\tresolveUserName(1, "lg-spa");',
			'}',
		].join('\n');
		expect(findSymbolDeclaration(importedOnly, 'resolveUserName')).toBeNull();
		expect(findSymbolDeclaration(importedOnly, 'foldStatsRows')?.line).toBe(3);
		// …through the validator the entry loop applies: the imported-only entry
		// is reported as REFERENCED-not-DECLARED, the declaring one is clean.
		expect(symbolDeclarationProblem(importedOnly, 'resolveUserName')).toContain('only REFERENCED');
		expect(symbolDeclarationProblem(importedOnly, 'foldStatsRows')).toBeNull();
		expect(symbolDeclarationProblem(importedOnly, 'neverMentioned')).toContain('STALE');
		// …and through the LIST WALK itself, with a planted entry + a fake reader:
		// the real list's shape (a src/core file naming an imported-only symbol).
		const plantedReason =
			'three dynamic imports and one component read turning an id into a display name; every branch is null-vs-value on its own read, asserted where its callers inject it';
		const planted: CoverageExemptEntry = {
			file: `src/core/zz_synthetic/importer.ts`,
			symbol: 'resolveUserName',
			class: 'vacuous-projection',
			reason: plantedReason,
		};
		const fakeReader = (file: string): string | null =>
			file === planted.file ? importedOnly : null;
		expect(exemptEntryProblems([planted], fakeReader)).toEqual([
			`${planted.file}::resolveUserName: symbol is only REFERENCED in the file (an import, a call), not DECLARED there — it was extracted or renamed; point the entry at the file that declares it`,
		]);
		expect(exemptEntryProblems([{ ...planted, symbol: 'foldStatsRows' }], fakeReader)).toEqual([]);
		expect(
			exemptEntryProblems([{ ...planted, file: `src/core/zz_synthetic/gone.ts` }], fakeReader),
		).toEqual([
			`src/core/zz_synthetic/gone.ts::resolveUserName: file does not exist (deleted or moved) — the entry is STALE`,
		]);

		const orphaned = [
			'/**',
			` * ${COVERAGE_EXEMPT_MARKER} (reason): a thin wrapper.`,
			' */',
			'/** A later insertion split the marker from its function. */',
			'async function deleteRestorePointOwned(): Promise<void> {}',
			'',
			'async function restoreCodeOwned(): Promise<void> {}',
		].join('\n');
		expect(markerAttachedToSymbol(orphaned, 'restoreCodeOwned', COVERAGE_EXEMPT_MARKER)).toBe(
			false,
		);
		// …and through the marker validator the loop applies: the file CARRIES a
		// marker (a whole-file substring check is green) yet the entry is reported.
		expect(markerAttachmentProblem(orphaned, 'restoreCodeOwned')).toContain('NONE is attached');
		expect(markerAttachmentProblem(orphaned, 'deleteRestorePointOwned')).toBeNull();
		expect(markerAttachmentProblem('export function x(): void {}', 'x')).toBe(
			'no marker anywhere in the file',
		);
		// …and through the marker walk with a planted entry: the orphan is listed,
		// the attached one is not, a RESCUED entry is skipped by its own rule.
		const orphanEntry: CoverageExemptEntry = {
			file: `src/core/zz_synthetic/orphan.ts`,
			symbol: 'restoreCodeOwned',
			class: 'shell',
			reason: 'a planted reason long enough to pass the thin-reason rule of twelve words here',
		};
		const orphanReader = (file: string): string | null =>
			file === orphanEntry.file ? orphaned : null;
		expect(unmarkedExemptEntries([orphanEntry], orphanReader)).toEqual([
			`${orphanEntry.file}::restoreCodeOwned: the file carries a marker but NONE is attached to this symbol (not in the comment block above its declaration, not inside its body, not naming it) — an orphaned marker sits on some OTHER function`,
		]);
		expect(
			unmarkedExemptEntries([{ ...orphanEntry, symbol: 'deleteRestorePointOwned' }], orphanReader),
		).toEqual([]);
		expect(unmarkedExemptEntries([{ ...orphanEntry, class: RESCUED_CLASS }], orphanReader)).toEqual(
			[],
		);
		// …and the three legitimate shapes are recognised.
		expect(
			markerAttachedToSymbol(orphaned, 'deleteRestorePointOwned', COVERAGE_EXEMPT_MARKER),
		).toBe(true);
		const arm = [
			'async function setScheduler(): Promise<void> {',
			`\t// ${COVERAGE_EXEMPT_MARKER}, this arm: needs a live drain.`,
			'\tif (x) throw new Error();',
			'}',
			'',
			'async function other(): Promise<void> {}',
		].join('\n');
		expect(markerAttachedToSymbol(arm, 'setScheduler', COVERAGE_EXEMPT_MARKER)).toBe(true);
		expect(markerAttachedToSymbol(arm, 'other', COVERAGE_EXEMPT_MARKER)).toBe(false);
		// the NEXT declaration's doc block is not part of this declaration's span
		const neighbour = [
			'async function unmarkedFirst(): Promise<void> {}',
			'',
			'/**',
			` * ${COVERAGE_EXEMPT_MARKER}: the second one is thin.`,
			' */',
			'async function markedSecond(): Promise<void> {}',
		].join('\n');
		expect(markerAttachedToSymbol(neighbour, 'unmarkedFirst', COVERAGE_EXEMPT_MARKER)).toBe(false);
		expect(markerAttachedToSymbol(neighbour, 'markedSecond', COVERAGE_EXEMPT_MARKER)).toBe(true);
		const named = [
			'/**',
			` * ${COVERAGE_EXEMPT_MARKER}: the passes rebuildTables / rebuildIndexes are never run —`,
			' * each one rewrites the live schema of the installation, which no suite',
			' * database may stand in for; the SQL they emit is gated by its own tripwire.',
			' */',
			'export async function ensure(): Promise<void> {}',
			'',
			'export function rebuildTables(): void {}',
			'export function rebuildTriggers(): void {}',
		].join('\n');
		expect(markerAttachedToSymbol(named, 'rebuildTables', COVERAGE_EXEMPT_MARKER)).toBe(true);
		expect(markerAttachedToSymbol(named, 'rebuildTriggers', COVERAGE_EXEMPT_MARKER)).toBe(false);
		// A CROSS-REFERENCE is not an attachment: a bare line naming the symbol
		// next to an unrelated declaration, or a block too short to hold a reason.
		const crossReference = [
			`// ${COVERAGE_EXEMPT_MARKER}: see resolveUserName below`,
			"const USER_NAME_COMPONENT = 'test5';",
			'',
			'export async function resolveUserName(): Promise<void> {}',
		].join('\n');
		expect(markerAttachedToSymbol(crossReference, 'resolveUserName', COVERAGE_EXEMPT_MARKER)).toBe(
			false,
		);
		const thinBlock = [
			`/* ${COVERAGE_EXEMPT_MARKER}: resolveUserName */`,
			"const USER_NAME_COMPONENT = 'test5';",
			'',
			'export async function resolveUserName(): Promise<void> {}',
		].join('\n');
		expect(markerAttachedToSymbol(thinBlock, 'resolveUserName', COVERAGE_EXEMPT_MARKER)).toBe(
			false,
		);
	});

	test('a RESCUED entry is a tombstone: it carries no exemption marker and stays classified as not exempt', () => {
		// The critics pulled buildPublicationApiValue back OUT of the exempt list:
		// its whole-body catch is an error-envelope CHOICE with a wrong-output
		// consequence (defect D7), not adapter plumbing. It stays in the file as a
		// tombstone so nobody re-exempts it, and this asserts the tombstone did not
		// quietly become an exemption.
		const rescued = EXEMPT.entries.filter((entry) => entry.class === RESCUED_CLASS);
		expect(
			rescued.length,
			`No ${RESCUED_CLASS} entry left in ${COVERAGE_EXEMPT_PATH}. The rescued shells are the ones most likely to be re-proposed as exemptions; keeping the tombstone is what stops that.`,
		).toBeGreaterThanOrEqual(1);
		const wrong: string[] = [];
		for (const entry of rescued) {
			const source = readFileSync(entry.file, 'utf-8');
			if (source.includes(COVERAGE_EXEMPT_MARKER)) {
				wrong.push(
					`${entry.file}::${entry.symbol}: carries a ${COVERAGE_EXEMPT_MARKER} marker although it was RESCUED from the exempt list — a shell that turned out to hold a decision must NOT carry an exemption`,
				);
			}
			if (!source.includes('RESCUED')) {
				wrong.push(
					`${entry.file}::${entry.symbol}: the ledger line naming it as rescued (and the open defect it carries) is gone from the source`,
				);
			}
		}
		expect(wrong, wrong.join('\n  ')).toEqual([]);
	});

	test('an exemption may NOT cover a file that is currently a complexity REGRESSION', () => {
		// The one abuse this list invites. An exemption is about coverage — about
		// code no test may execute. It says nothing about complexity, and it must
		// never become the quiet way to clear a red ratchet: the fix for a red
		// rule 1 is to simplify the code or to raise its entry deliberately with
		// `--allow-regression`, never to write a paragraph here.
		const regressed = new Set(DRIFT.regressions.map((line) => line.split(':')[0] ?? ''));
		const abuse = EXEMPT.entries
			.filter((entry) => regressed.has(entry.file))
			.map((entry) => `${entry.file}::${entry.symbol}`);
		expect(
			abuse,
			`These files are exempt from COVERAGE and are ALSO currently over their frozen complexity max. The two are unrelated and this list may not be used to soften the first gate: an exemption is for code that CANNOT be covered, not a silencer for a legitimate complexity regression. Fix rule 1 (simplify, or \`${FIX_COMMAND} --allow-regression --reason "<why>"\`, the reason written into the baseline ledger), then re-add the coverage exemption if it is still true.\n  ${abuse.join('\n  ')}`,
		).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// 7. THE GATE'S OWN PROSE — rules live here; state does not.
// ---------------------------------------------------------------------------

/**
 * WHY A GATE READS ITS OWN COMMENTS. The status-prose precedent was born in
 * this file: a dated parenthetical describing the ratchet's state at a moment
 * in time sat in a describe header, load-bearing for nothing (no gate reads
 * prose — the tripwire-index parser takes the first column only, and
 * scripts/verify.ts has no allowlist), and it outlived the moment. Prose like
 * that makes a non-green ratchet the EXPECTED condition and trains the
 * regeneration reflex rule 1 exists to starve. The detector lives in
 * scripts/lib/status_prose.ts — ONE implementation, shared with the
 * TRIPWIRES.md row scan in ci_workflow_tripwire.test.ts — and its pairing
 * design (status word + instance marker, see its header) is what keeps this
 * gate's genuine RULE wording legal without a whitelist.
 *
 * THE CORPUS IS THE GATE'S OWN VOICE, all three places it speaks from: this
 * test file's source, engineering/crap_coverage_exempt.json, and the `_`
 * prose header of engineering/crap_complexity_baseline.json. The baseline's
 * ENTRIES are numbers and are exactly where state belongs; only its prose
 * header is scanned.
 */
describe("crap ratchet — the gate's own prose narrates rules, never transient state", () => {
	/** Pinned two-way canary for the detector — see the last test in this block. */
	const STATUS_PROSE_VECTORS_PATH = 'test/unit/fixtures/status_prose_vectors.json';

	test('no status-prose in this file, the exempt list, or the baseline prose header', () => {
		const baselineHeader = (JSON.parse(readFileSync(BASELINE_PATH, 'utf-8')) as { _?: unknown })._;
		const corpus: Array<[string, string]> = [
			[
				'test/unit/crap_complexity_ratchet.test.ts (this file)',
				readFileSync(import.meta.path, 'utf-8'),
			],
			[COVERAGE_EXEMPT_PATH, readFileSync(COVERAGE_EXEMPT_PATH, 'utf-8')],
			[`${BASELINE_PATH} ("_" header)`, typeof baselineHeader === 'string' ? baselineHeader : ''],
		];
		// Anti-vacuity: an empty corpus member is a scan of nothing. readFileSync
		// already throws on a missing file; the baseline's `_` header could vanish
		// silently (JSON has no required keys), so its presence is asserted.
		for (const [name, text] of corpus) {
			expect(
				text.length,
				`${name}: empty — this scan just proved nothing about it`,
			).toBeGreaterThan(0);
		}
		const offenders = corpus.flatMap(([name, text]) =>
			findStatusProse(text).map((excerpt) => `${name}: “${excerpt}”`),
		);
		expect(
			offenders,
			"A gate's own prose is where a RULE lives, never where its current state lives. Transient state — which files the ratchet is over on, at which commit — belongs in rewrite/LEDGER.md (gitignored, not on a clone) or in the commit message of the change that opened it. Written into the gate, it makes a non-green ratchet read as the normal condition and hands the next reader the regeneration reflex rule 1 exists to starve. The general rule wording around such a sentence is usually correct — keep it; delete only the dated instance claim, after actually closing the gap it described (simplify the code, or `" +
				FIX_COMMAND +
				' --allow-regression --reason "<why>"`, the reason written into the baseline ledger). Each line quotes the offending excerpt:\n  ' +
				offenders.join('\n  '),
		).toEqual([]);
	});

	// ANTI-VACUITY FOR THE DETECTOR ITSELF. Every assertion above — and the
	// TRIPWIRES.md row scan in ci_workflow_tripwire.test.ts — is of the form
	// "this violation list is empty", which a broken detector satisfies
	// perfectly while inspecting nothing: the client_libs_tripwire failure
	// mode. A typo in a marker regex, or a normalizeProse regression, would
	// turn BOTH gates green and silently re-open the precedent. So the
	// detector is exercised in both directions against pinned vectors — the
	// real sentences deleted on 2026-08-18 must still be caught, and the real
	// RULE wording they were embedded in must still be legal.
	//
	// The vectors live in a fixture rather than inline because this file scans
	// its OWN source: a genuine offender written here as a string literal
	// would fail the test above, correctly.
	test('the detector still fires — pinned offenders are caught, rule wording is not', () => {
		const vectors = JSON.parse(readFileSync(STATUS_PROSE_VECTORS_PATH, 'utf-8')) as {
			must_fire: Array<{ origin: string; text: string }>;
			must_stay_clean: Array<{ origin: string; text: string }>;
		};
		// A truncated fixture would make both loops below vacuous in turn.
		expect(
			vectors.must_fire.length,
			`${STATUS_PROSE_VECTORS_PATH}: must_fire is thin — the canary itself checks nothing. Restore the vectors; never lower this floor.`,
		).toBeGreaterThanOrEqual(4);
		expect(
			vectors.must_stay_clean.length,
			`${STATUS_PROSE_VECTORS_PATH}: must_stay_clean is thin — without controls the canary passes for a detector that flags everything.`,
		).toBeGreaterThanOrEqual(3);

		const missed = vectors.must_fire
			.filter((vector) => findStatusProse(vector.text).length === 0)
			.map((vector) => `${vector.origin}: NOT flagged`);
		expect(
			missed,
			`scripts/lib/status_prose.ts no longer catches prose it was written to catch, so every "no status-prose" assertion in this repo is now green by accident. These vectors are the real sentences this change deleted — if one is deliberately no longer an offender, the detector's contract changed and that belongs in its header, not in a quietly edited fixture.\n  ${missed.join('\n  ')}`,
		).toEqual([]);

		const falsePositives = vectors.must_stay_clean.flatMap((vector) =>
			findStatusProse(vector.text).map((excerpt) => `${vector.origin}: “${excerpt}”`),
		);
		expect(
			falsePositives,
			`scripts/lib/status_prose.ts now flags legitimate RULE wording. A detector that reds on "un-gating = red" or on the anti-abuse rule's own "currently" is a detector people will delete — the pairing design (status word + instance marker, narrow window for adverbs) exists precisely to keep these legal.\n  ${falsePositives.join('\n  ')}`,
		).toEqual([]);
	});
});
