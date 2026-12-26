/**
 * SUITE ASSERTION FLOOR — a test tier may not silently assert less than it did.
 *
 * ── WHAT IT GUARDS (P0-2 / GATE-09, GATE-26) ─────────────────────────────────
 * bun reports a test that `return`s before its first `expect` as a PASS. Five
 * media-lifecycle guards — the annotated-envelope preservation guard among
 * them, the one that keeps a curator's drawing layer through a raster
 * regeneration — did exactly that on every suite run: their sample files can
 * never exist under the suite's own media root, so they returned early with
 * `assertions="0"` and the tier reported green over nothing. No pass/fail count
 * can see that class. The number that CAN is the one bun stamps on each file's
 * outermost JUnit `<testsuite>`: `assertions`, the `expect` calls that
 * EXECUTED — with `tests` and `skipped` beside it.
 *
 * ── THE RECORD ───────────────────────────────────────────────────────────────
 * Those three counts are frozen PER FILE, for EVERY file of both ratcheted
 * tiers, inside the tiers' existing red baselines — `per_file` in
 * `engineering/unit_baseline.json` and `engineering/parity_baseline.json`,
 * written by the same generators from the same junit run (one census, one
 * `--check`, one refusal; `scripts/lib/red_baseline.ts` explains why it is not a
 * third artifact). The rule per file:
 *
 *   - `skipped`    may only SHRINK  (a rise = a gate stopped running),
 *   - `assertions` may only RISE    (a fall = something asserts less),
 *   - `tests`      may only RISE    (a fall = a case vanished).
 *
 * A fall / rise-of-skips is a REGRESSION: `computeDrift` puts it in `floors`,
 * the generator REFUSES to absorb it without `--allow-regression`, and the
 * commit message must say why. A file with no record, a record for a file that
 * no longer reports, or skips that fell, is STALE (`floorsStale`): re-freeze.
 *
 * ── WHERE EACH HALF IS ENFORCED ──────────────────────────────────────────────
 * The LIVE comparison needs the tier to run, and the unit tier cannot be run
 * from inside a unit-tier gate (scripts/lib/parity_census.ts, the recursion
 * guard), so:
 *   - the parity tier's live per-file legs run in parity_baseline_tripwire and
 *     in `bun run scripts/parity_baseline.ts --check` (db tier, blocking);
 *   - the unit tier's live per-file legs run in
 *     `bun run scripts/unit_baseline.ts --check` (db tier, blocking).
 * THIS gate is the HERMETIC half, and the ONE OWNER of the rule's proof: the
 * census that every test file on disk has a record in exactly one tier (TOTAL,
 * derived from the tree, floored), the record's own sanity, the parser's proof
 * that it reads the attributes, and the planted drift legs in both directions.
 *
 * ── HONEST LIMITS ────────────────────────────────────────────────────────────
 *  - A record is a FLOOR, not a truth: a file recorded at 3 assertions was
 *    never asserting much, and this only stops it asserting LESS. What it
 *    should assert is review work, not a number.
 *  - `skipped` is machine-shaped when a gate is `test.if(<binary present>)`: a
 *    runner without ImageMagick/ffmpeg skips what a desk with them runs, and
 *    `--check` there reports SKIPS ROSE. That is the truth about that runner —
 *    the heritage guards are not executing on it — and the fix is to provision
 *    the tier, never to loosen the record.
 *  - A file whose assertion count VARIES between identical runs is reading
 *    ambient state. Fix its determinism; there is deliberately no exemption
 *    for it.
 *
 * HERMETIC: reads the two committed artifacts and walks the tree. No DB, no
 * network. The one child process is the GENERATOR itself, run over a planted
 * measurement (never a tier) against a scratch baseline — because the writer's
 * refusal is only real where it bites, and a pure predicate the CLI could
 * ignore proved nothing (adversarial review of P0-2 neutered the CLI's
 * `if (refusal !== null)` with every gate green).
 *
 * Registered in engineering/TRIPWIRES.md + scripts/verify.ts.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Glob } from 'bun';
import { ciImageFingerprint } from '../../scripts/lib/ci_image.ts';
import {
	type FileCounts,
	type ParityRun,
	parseJunit,
	REPO_ROOT,
} from '../../scripts/lib/parity_census.ts';
import {
	type BaselineCliIo,
	baselineBytesDigest,
	baselineCiImageStamp,
	baselineFile,
	buildBaseline,
	CI_IMAGE_MARKER,
	ciImageMarkerMatches,
	ciImageStampVerdict,
	computeDrift,
	driftCount,
	emptyDrift,
	formatDrift,
	loadBaseline,
	type RunningCiImage,
	runBaselineCli,
	runningCiImage,
	type TierSpec,
	writeRefusal,
} from '../../scripts/lib/red_baseline.ts';
import { PARITY_TIER } from '../../scripts/parity_baseline.ts';
import { UNIT_TIER } from '../../scripts/unit_baseline.ts';

/** The two ratcheted tiers — the SAME specs the generators and the CI runner use. */
const TIERS: TierSpec[] = [UNIT_TIER, PARITY_TIER];

/**
 * Files under `test/` that are allowed to have NO per-file record. ENUMERATED,
 * a reason per entry, shrink-only. EMPTY IS THE HEALTHY STATE: every test file
 * belongs to a tier (tier_assignment_tripwire), and a file that belongs to a
 * tier reports counts when that tier runs.
 */
const UNRECORDED_EXEMPT: Record<string, string> = {};
const EXEMPT_COUNT = 0;

/** Anti-vacuity floor on the walk. The tree held 862 test files on 2026-09-02. */
const TREE_FLOOR = 800;

/** Every `*.test.ts` under test/, repo-relative, sorted. */
function onDiskTestFiles(): string[] {
	return [...new Glob('**/*.test.ts').scanSync({ cwd: join(REPO_ROOT, 'test') })]
		.map((rel) => `test/${rel}`)
		.sort();
}

/** The tier whose `paths` contain the file, by prefix — the runner's own rule. */
function tierOf(file: string): TierSpec | undefined {
	return TIERS.find((tier) => tier.paths.some((path) => file.startsWith(`${path}/`)));
}

/**
 * The census over ONE set of records: which on-disk files lack a record, which
 * records name a file that is gone. Pure, so the planted controls below drive
 * it over synthetic input.
 */
function censusFindings(
	onDisk: string[],
	recorded: Map<string, Record<string, FileCounts>>,
): { unrecorded: string[]; gone: string[]; wrongTier: string[] } {
	const unrecorded: string[] = [];
	const wrongTier: string[] = [];
	for (const file of onDisk) {
		if (UNRECORDED_EXEMPT[file] !== undefined) continue;
		const tier = tierOf(file);
		if (tier === undefined) {
			unrecorded.push(`${file}: under no ratcheted tier's paths`);
			continue;
		}
		if (recorded.get(tier.id)?.[file] === undefined) unrecorded.push(`${file} (${tier.id})`);
		for (const [id, records] of recorded) {
			if (id !== tier.id && records[file] !== undefined) {
				wrongTier.push(`${file}: recorded under ${id}, but its path belongs to ${tier.id}`);
			}
		}
	}
	const onDiskSet = new Set(onDisk);
	const gone: string[] = [];
	for (const [id, records] of recorded) {
		for (const file of Object.keys(records)) {
			if (!onDiskSet.has(file)) gone.push(`${file} (${id})`);
		}
	}
	return { unrecorded, gone, wrongTier };
}

/** A record that could not be a real measurement of a real test file. */
function recordFindings(records: Record<string, FileCounts>): string[] {
	const findings: string[] = [];
	for (const [file, counts] of Object.entries(records)) {
		let malformed = false;
		for (const key of ['tests', 'skipped', 'assertions'] as const) {
			const value = counts[key];
			if (!Number.isInteger(value) || value < 0) {
				findings.push(`${file}: ${key} is ${String(value)}, not a non-negative integer`);
				malformed = true;
			}
		}
		if (malformed) continue;
		if (counts.tests < 1) findings.push(`${file}: records ZERO cases — the file runs nothing`);
		if (counts.skipped > counts.tests) {
			findings.push(`${file}: skipped ${counts.skipped} > tests ${counts.tests}`);
		}
		// A file all of whose cases skipped has no assertions to floor; any file
		// with a running case must have executed at least one expect.
		if (counts.assertions < 1 && counts.skipped < counts.tests) {
			findings.push(
				`${file}: ${counts.tests - counts.skipped} case(s) ran and ZERO assertions executed — a green file that asserts nothing`,
			);
		}
	}
	return findings;
}

/**
 * NOT INSIDE THE TIER CENSUS THAT WRITES THE RECORD. `bun run scripts/unit_baseline.ts`
 * runs this file with `DEDALO_TIER_CENSUS_RUNNING=1` while producing the very
 * `per_file` records the two census legs below compare against. Measured
 * 2026-09-02: a test file added to the tree reddened the "unrecorded" leg during
 * the census, the writer classified that red as NEW and REFUSED to write — so
 * the only door that records a file was shut by the file being unrecorded, and
 * every new test needed `--allow-regression`. Under the census those two legs
 * are skipped with the reason in their name; the writer's own `floorsStale`
 * re-freezes an unrecorded file, and the hermetic tier (no census flag) is where
 * a stale record is red. The parser, drift and generator legs run everywhere.
 */
const IN_TIER_CENSUS = process.env.DEDALO_TIER_CENSUS_RUNNING === '1';

const BASELINES = new Map(TIERS.map((tier) => [tier.id, loadBaseline(tier)]));
const RECORDS = new Map([...BASELINES].map(([id, baseline]) => [id, baseline.per_file]));
const ON_DISK = onDiskTestFiles();

describe('suite assertion floor — census: every test file has a per-file record', () => {
	test('the walk sees the tree (anti-vacuity)', () => {
		expect(ON_DISK.length).toBeGreaterThan(TREE_FLOOR);
		// Named anchors, so a walk that found "many files" in the wrong place is not a walk.
		expect(ON_DISK).toContain('test/unit/media_lifecycle_native.test.ts');
		expect(ON_DISK).toContain('test/unit/parity_baseline_tripwire.test.ts');
		expect(ON_DISK.some((file) => file.startsWith('test/parity/'))).toBe(true);
		expect(ON_DISK.some((file) => file.startsWith('test/integration/'))).toBe(true);
	});

	test.if(!IN_TIER_CENSUS)(
		'every on-disk test file is recorded in its own tier, and no record names a gone file (skipped INSIDE the tier census that writes the record — the writer re-freezes there)',
		() => {
			const { unrecorded, gone, wrongTier } = censusFindings(ON_DISK, RECORDS);
			expect(
				unrecorded,
				'Test files with NO per-file assertion record. A file without a floor can lose ' +
					'every assertion it has and stay green. Regenerate the tier it belongs to — ' +
					`\`${UNIT_TIER.fixCommand}\` / \`${PARITY_TIER.fixCommand}\` (a NEW unit file alone: ` +
					'`bun run ci:local --docker --record-unit-baseline --new <file>` — in the CI image) — and commit the JSON ' +
					`with the file.\n  ${unrecorded.join('\n  ')}`,
			).toEqual([]);
			expect(
				gone,
				`Records for files that no longer exist — re-freeze the tier:\n  ${gone.join('\n  ')}`,
			).toEqual([]);
			expect(wrongTier, `Records under the wrong tier:\n  ${wrongTier.join('\n  ')}`).toEqual([]);
		},
	);

	test.if(!IN_TIER_CENSUS)(
		'the tiers hold the whole tree between them (floors on the records) (skipped INSIDE the tier census that writes the record)',
		() => {
			const unit = Object.keys(RECORDS.get('unit') ?? {}).length;
			const parity = Object.keys(RECORDS.get('parity') ?? {}).length;
			expect(unit).toBeGreaterThanOrEqual(UNIT_TIER.fileFloor);
			expect(parity).toBeGreaterThanOrEqual(PARITY_TIER.fileFloor);
			expect(unit + parity + EXEMPT_COUNT).toBeGreaterThanOrEqual(ON_DISK.length);
			// The assertion mass itself: a record of mostly-zero files would pass every
			// per-file rule and floor nothing.
			let assertions = 0;
			for (const records of RECORDS.values()) {
				for (const counts of Object.values(records)) assertions += counts.assertions;
			}
			expect(assertions).toBeGreaterThan(50000);
		},
	);

	test('every record is a real measurement (integers; cases ran; something asserted)', () => {
		for (const [id, records] of RECORDS) {
			const findings = recordFindings(records);
			expect(
				findings,
				`${id} per_file holds records no real test file can produce:\n  ${findings.join('\n  ')}`,
			).toEqual([]);
		}
	});

	test('the exemption list is enumerated, reasoned, shrink-only, and never stale', () => {
		expect(Object.keys(UNRECORDED_EXEMPT).length).toBe(EXEMPT_COUNT);
		for (const [file, reason] of Object.entries(UNRECORDED_EXEMPT)) {
			expect(reason.length, `${file}: an exemption needs a real reason`).toBeGreaterThan(40);
			expect(existsSync(join(REPO_ROOT, file)), `${file}: exempts a file that is gone`).toBe(true);
			const tier = tierOf(file);
			expect(
				tier !== undefined && RECORDS.get(tier.id)?.[file] !== undefined,
				`${file}: exempted, but its tier now records it — drop the row`,
			).toBe(false);
		}
	});

	test('positive controls: the census sees an unrecorded file, a gone record, a bad record', () => {
		const planted = new Map(RECORDS);
		const { 'test/unit/media_lifecycle_native.test.ts': _dropped, ...unit } =
			RECORDS.get('unit') ?? {};
		unit['test/unit/zz_planted_gone.test.ts'] = { tests: 1, skipped: 0, assertions: 1 };
		planted.set('unit', unit);
		const found = censusFindings(ON_DISK, planted);
		// The PLANTED findings, exactly — measured against the live census so a
		// genuinely unrecorded new file (the census leg above reddens on it) does
		// not also turn this control red.
		const live = censusFindings(ON_DISK, RECORDS);
		const added = (now: string[], before: string[]) => now.filter((f) => !before.includes(f));
		expect(added(found.unrecorded, live.unrecorded)).toEqual([
			'test/unit/media_lifecycle_native.test.ts (unit)',
		]);
		expect(added(found.gone, live.gone)).toEqual(['test/unit/zz_planted_gone.test.ts (unit)']);
		// A parity file recorded under the unit tier is seen as mis-tiered.
		const crossed = new Map(RECORDS);
		const firstParity = ON_DISK.find((f) => f.startsWith('test/parity/')) ?? '';
		crossed.set('unit', {
			...(RECORDS.get('unit') ?? {}),
			[firstParity]: { tests: 1, skipped: 0, assertions: 1 },
		});
		expect(censusFindings(ON_DISK, crossed).wrongTier.length).toBe(1);

		expect(
			recordFindings({
				'a.test.ts': { tests: 0, skipped: 0, assertions: 0 },
				'b.test.ts': { tests: 2, skipped: 0, assertions: 0 },
				'c.test.ts': { tests: 2, skipped: 3, assertions: 1 },
				'd.test.ts': { tests: 2, skipped: 2, assertions: 0 }, // all skipped: legal
				'e.test.ts': { tests: 1, skipped: 0, assertions: -1 },
			}).map((line) => line.split(':')[0]),
		).toEqual(['a.test.ts', 'b.test.ts', 'c.test.ts', 'e.test.ts']);
	});
});

describe('suite assertion floor — the measure reads the counts bun stamps', () => {
	test('per-file tests / skipped / assertions come off the file-level testsuite', () => {
		const xml = [
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<testsuites name="bun test" tests="3" assertions="9" failures="0" skipped="1">',
			'  <testsuite name="test/unit/x.test.ts" file="test/unit/x.test.ts" tests="3" assertions="9" failures="0" skipped="1">',
			// The nested describe carries DIFFERENT counts on purpose: a parser that
			// let every nested <testsuite> overwrite the file's record would freeze
			// this file at 2/5/0 — the last describe's partial view — not 3/9/1.
			'    <testsuite name="outer" file="test/unit/x.test.ts" tests="2" assertions="5" failures="0" skipped="0">',
			'      <testcase name="a" classname="outer" assertions="4" />',
			'      <testcase name="b" classname="outer" assertions="5" />',
			'      <testcase name="c" classname="outer" assertions="0"><skipped /></testcase>',
			'    </testsuite>',
			'  </testsuite>',
			// A wrapper WITHOUT the attributes is not recorded — never read as zero.
			'  <testsuite name="test/unit/y.test.ts" file="test/unit/y.test.ts">',
			'    <testcase name="d" classname="" />',
			'  </testsuite>',
			'</testsuites>',
		].join('\n');
		const parsed = parseJunit(xml);
		expect(parsed.perFile).toEqual({
			'test/unit/x.test.ts': { tests: 3, skipped: 1, assertions: 9 },
		});
		expect(parsed.perFile['test/unit/y.test.ts']).toBeUndefined();
		// The nested describe's own counts (2/5/0) did not overwrite the file's (3/9/1).
		expect(parsed.perFile['test/unit/x.test.ts']).not.toEqual({
			tests: 2,
			skipped: 0,
			assertions: 5,
		});
		expect(parsed.files).toEqual(['test/unit/x.test.ts', 'test/unit/y.test.ts']);
		expect(parsed.totals).toEqual({ tests: 4, pass: 3, fail: 0, skip: 1 });
	});
});

describe('suite assertion floor — the drift rules bite in the right direction (planted)', () => {
	// Driven over the REAL parity baseline (78 files, committed, deterministic
	// across runs), with a synthetic run that reproduces it exactly as the control.
	const baseline = BASELINES.get('parity') as NonNullable<ReturnType<typeof loadBaseline>>;
	const controlRun = () => ({
		files: Object.keys(baseline.per_file),
		totals: {
			tests: baseline.measured.tier_tests,
			pass: baseline.measured.tier_pass,
			fail: baseline.measured.failing_tests,
			skip: baseline.measured.tier_skip,
		},
		cases: Object.entries(baseline.files).flatMap(([file, names]) =>
			names.map((name) => ({ file, name, status: 'fail' as const })),
		),
		perFile: { ...baseline.per_file },
		runnerFaults: [],
	});
	const [firstFile, firstCounts] = Object.entries(baseline.per_file)[0] as [string, FileCounts];
	const withCounts = (patch: Partial<FileCounts>) => {
		const run = controlRun();
		run.perFile[firstFile] = { ...firstCounts, ...patch };
		return run;
	};
	const floorsOf = (run: ReturnType<typeof controlRun>) => {
		const drift = computeDrift(PARITY_TIER, run, baseline);
		return { floors: drift.floors, stale: drift.floorsStale };
	};

	test('the control drifts in neither direction', () => {
		expect(Object.keys(baseline.per_file).length).toBeGreaterThan(50);
		expect(floorsOf(controlRun())).toEqual({ floors: [], stale: [] });
	});

	test('a skip that APPEARS is a regression', () => {
		const found = floorsOf(withCounts({ skipped: firstCounts.skipped + 1 }));
		expect(found.floors.length).toBe(1);
		expect(found.floors[0]).toContain('SKIPS ROSE');
		expect(found.stale).toEqual([]);
	});

	test('an assertion that DISAPPEARS is a regression', () => {
		expect(firstCounts.assertions).toBeGreaterThan(0);
		const found = floorsOf(withCounts({ assertions: firstCounts.assertions - 1 }));
		expect(found.floors.length).toBe(1);
		expect(found.floors[0]).toContain('ASSERTIONS FELL');
	});

	test('a case that DISAPPEARS is a regression', () => {
		const found = floorsOf(withCounts({ tests: firstCounts.tests - 1 }));
		expect(found.floors.length).toBe(1);
		expect(found.floors[0]).toContain('CASES FELL');
	});

	test('a rise in assertions or cases is green (a floor, not an equality)', () => {
		expect(
			floorsOf(
				withCounts({ assertions: firstCounts.assertions + 5, tests: firstCounts.tests + 1 }),
			),
		).toEqual({ floors: [], stale: [] });
	});

	test('skips that FALL, an unrecorded file, and a gone file are stale (re-freeze), not regressions', () => {
		const fewerSkips = withCounts({ skipped: firstCounts.skipped + 1 });
		const withOneMoreSkipFrozen = {
			...baseline,
			per_file: {
				...baseline.per_file,
				[firstFile]: { ...firstCounts, skipped: firstCounts.skipped + 2 },
			},
		};
		const fell = computeDrift(PARITY_TIER, fewerSkips, withOneMoreSkipFrozen);
		expect(fell.floors).toEqual([]);
		expect(fell.floorsStale.length).toBe(1);
		expect(fell.floorsStale[0]).toContain('skips FELL');

		const unrecorded = controlRun();
		unrecorded.perFile['test/parity/zz_planted_new.test.ts'] = {
			tests: 1,
			skipped: 0,
			assertions: 1,
		};
		const fresh = floorsOf(unrecorded);
		expect(fresh.floors).toEqual([]);
		expect(fresh.stale.length).toBe(1);
		expect(fresh.stale[0]).toContain('no per_file record');

		const gone = controlRun();
		const { [firstFile]: _removed, ...rest } = gone.perFile;
		gone.perFile = rest;
		const missing = floorsOf(gone);
		expect(missing.floors).toEqual([]);
		expect(missing.stale.length).toBe(1);
		expect(missing.stale[0]).toContain('reported nothing this run');
	});

	test('a floor line is DRIFT: `--check` exits on it, and a re-freeze line too', () => {
		// `driftCount` is what `--check` exits non-zero on. If a floor finding did
		// not count, the whole rule would print and never fail.
		expect(driftCount({ ...emptyDrift(), floors: ['planted'] })).toBe(1);
		expect(driftCount({ ...emptyDrift(), floorsStale: ['planted'] })).toBe(1);
		expect(driftCount(emptyDrift())).toBe(0);
		// And it is PRINTED under its own heading, so the operator sees which file.
		expect(
			formatDrift({ ...emptyDrift(), floors: ['x.test.ts: ASSERTIONS FELL 3 → 1'] }),
		).toContain('PER-FILE FLOORS (regressions)');
	});

	test('the GENERATOR refuses to absorb a floor drop, exactly like a new red', () => {
		// `writeRefusal` is the decision `runBaselineCli` exits on before writing.
		// Without this leg only `--check` was proved, and the regenerate command
		// every red points at could quietly bank the lowered floor.
		const floorDrop = { ...emptyDrift(), floors: ['x.test.ts: ASSERTIONS FELL 3 → 1'] };
		const refusal = writeRefusal(PARITY_TIER, floorDrop, false);
		expect(refusal).not.toBeNull();
		expect(refusal).toContain('REFUSING to write');
		expect(refusal).toContain('ASSERTIONS FELL 3 → 1');
		expect(
			writeRefusal(
				PARITY_TIER,
				{ ...emptyDrift(), regressions: ['x.test.ts: NEW red — y'] },
				false,
			),
		).toContain('REFUSING to write');
		// Staleness (a re-freeze) and summary drift are what the writer is FOR.
		expect(
			writeRefusal(
				PARITY_TIER,
				{ ...emptyDrift(), stale: ['s'], floorsStale: ['f'], summary: ['m'], vacuity: [] },
				false,
			),
		).toBeNull();
		expect(writeRefusal(PARITY_TIER, emptyDrift(), false)).toBeNull();
		// The named escape, and only it.
		expect(writeRefusal(PARITY_TIER, floorDrop, true)).toBeNull();
	});
});

describe('suite assertion floor — the GENERATOR ITSELF, over a planted floor drop', () => {
	// A planted tier: one file, two cases, five assertions. The spec's `paths`
	// name a directory that does not exist, so the on-disk census contributes
	// nothing and the measurement is exactly the planted run. `measure` is
	// injected (a real `runTier` here would spawn `bun test` from inside a
	// `bun test`, which the census's recursion guard refuses on purpose).
	const FILE = 'test/zz_planted_tier/planted.test.ts';
	const dir = mkdtempSync(join(tmpdir(), 'suite_assertion_floor_cli_'));
	const spec = (name: string): TierSpec => ({
		id: 'planted',
		paths: ['test/zz_planted_tier'],
		baselinePath: join(dir, `${name}.json`),
		fixCommand: 'bun run planted',
		fileFloor: 1,
		testFloor: 1,
		whyRed: 'planted',
		exactCounts: false,
	});
	const run = (assertions: number, extra: Partial<ParityRun> = {}): ParityRun => ({
		files: [FILE],
		totals: { tests: 2, pass: 2, fail: 0, skip: 0 },
		cases: [
			{ file: FILE, name: 'a', status: 'pass' },
			{ file: FILE, name: 'b', status: 'pass' },
		],
		perFile: { [FILE]: { tests: 2, skipped: 0, assertions } },
		runnerFaults: [],
		...extra,
	});
	/** Freeze the record at 5 assertions on disk, exactly as the generator writes it. */
	const freeze = (tier: TierSpec) =>
		writeFileSync(tier.baselinePath, `${JSON.stringify(buildBaseline(tier, run(5)))}\n`);
	class Exit extends Error {
		constructor(public readonly code: number) {
			super(`exit ${code}`);
		}
	}
	/** Drive the CLI in-process: the exit code it asked for, what it wrote, what it said. */
	const drive = (tier: TierSpec, argv: string[], measured: ParityRun) => {
		const written: string[] = [];
		const said: string[] = [];
		const io: BaselineCliIo = {
			argv,
			measure: () => measured,
			writeFile: (path, text) => {
				written.push(path);
				writeFileSync(path, text);
			},
			format: () => {},
			exit: (code) => {
				throw new Exit(code);
			},
			log: (line) => said.push(line),
			error: (line) => said.push(line),
		};
		let exitCode: number | null = null;
		try {
			runBaselineCli(tier, io);
		} catch (err) {
			if (!(err instanceof Exit)) throw err;
			exitCode = err.code;
		}
		return { exitCode, written, said: said.join('\n') };
	};
	const frozenAssertions = (tier: TierSpec) =>
		(JSON.parse(readFileSync(tier.baselinePath, 'utf8')) as ReturnType<typeof buildBaseline>)
			.per_file[FILE]?.assertions;

	test('control: a measurement AT the record re-writes it and exits 0', () => {
		const tier = spec('control');
		freeze(tier);
		const r = drive(tier, [], run(5));
		expect(r.exitCode).toBeNull(); // no exit call: the write path runs to the end
		expect(r.written).toEqual([tier.baselinePath]);
		expect(r.said).toContain('wrote');
		expect(frozenAssertions(tier)).toBe(5);
	});

	test('a LOWERED floor is REFUSED by the CLI: exit 1, the record on disk untouched', () => {
		const tier = spec('drop');
		freeze(tier);
		const before = readFileSync(tier.baselinePath, 'utf8');
		const r = drive(tier, [], run(4));
		expect(r.exitCode).toBe(1);
		expect(r.written).toEqual([]);
		expect(r.said).toContain('REFUSING to write');
		expect(r.said).toContain('ASSERTIONS FELL 5 → 4');
		expect(readFileSync(tier.baselinePath, 'utf8')).toBe(before);
		expect(frozenAssertions(tier)).toBe(5);
	});

	// RDA-367: the full writer read a corrupt artifact as absent and froze whatever was red.
	test('a CORRUPT record (conflict markers, a truncated write, a wrong shape) is refused, never re-minted', () => {
		const tier = spec('corrupt');
		freeze(tier);
		const whole = readFileSync(tier.baselinePath, 'utf8');
		for (const [damage, text] of Object.entries({
			conflict: `<<<<<<< HEAD\n${whole}=======\n${whole}>>>>>>> lane\n`,
			truncated: whole.slice(0, whole.length / 2),
			empty: '',
			'wrong shape': '{"files":{},"measured":{}}',
		})) {
			writeFileSync(tier.baselinePath, text);
			for (const flags of [[], ['--allow-regression']])
				expect(() => drive(tier, flags, run(5)), damage).toThrow('is CORRUPT');
			expect({ damage, text: readFileSync(tier.baselinePath, 'utf8') }).toEqual({ damage, text });
		}
	});

	test('NO record yet: a measurement mints one; a tier that did not run, or a runner fault, does not', () => {
		const minted = spec('first');
		expect(drive(minted, [], run(5)).written).toEqual([minted.baselinePath]);
		expect(frozenAssertions(minted)).toBe(5);
		for (const [name, refused] of Object.entries({
			unrun: { ...spec('unrun'), testFloor: 1_000 },
			fault: spec('fault'),
		})) {
			const measured =
				name === 'fault' ? run(5, { runnerFaults: ['error: outside a test'] }) : run(5);
			const r = drive(refused, ['--allow-regression'], measured);
			expect({ name, exit: r.exitCode, written: r.written }).toEqual({
				name,
				exit: 1,
				written: [],
			});
			expect(r.said).toContain('--allow-regression does not apply');
		}
	});

	const redRun = () =>
		run(5, {
			totals: { tests: 2, pass: 1, fail: 1, skip: 0 },
			cases: [
				{ file: FILE, name: 'a', status: 'pass' },
				{ file: FILE, name: 'b', status: 'fail' },
			],
		});

	test('a NEW red is refused by the same door (the two are one guard)', () => {
		const tier = spec('red');
		freeze(tier);
		const r = drive(tier, [], redRun());
		expect(r.exitCode).toBe(1);
		expect(r.written).toEqual([]);
		expect(r.said).toContain('REFUSING to write');
	});

	test('NO record and a red run: every red would be new, so it needs the flag (RDA-1579)', () => {
		const tier = spec('absent_red');
		const r = drive(tier, [], redRun());
		expect({ exit: r.exitCode, written: r.written }).toEqual({ exit: 1, written: [] });
		expect(r.said).toContain('is absent');
		expect(drive(tier, ['--allow-regression'], redRun()).written).toEqual([tier.baselinePath]);
	});

	test('--allow-regression is the ONE escape: the lowered floor is banked, exit 0', () => {
		const tier = spec('allow');
		freeze(tier);
		const r = drive(tier, ['--allow-regression'], run(4));
		expect(r.exitCode).toBeNull();
		expect(r.written).toEqual([tier.baselinePath]);
		expect(frozenAssertions(tier)).toBe(4);
	});

	test('staleness (a risen floor, an unrecorded file) is what the writer is FOR: re-frozen, never refused', () => {
		const tier = spec('stale');
		freeze(tier);
		const grown = run(9);
		grown.files = [FILE, 'test/zz_planted_tier/new.test.ts'];
		grown.perFile['test/zz_planted_tier/new.test.ts'] = { tests: 1, skipped: 0, assertions: 1 };
		const r = drive(tier, [], grown);
		expect(r.exitCode).toBeNull();
		expect(r.written).toEqual([tier.baselinePath]);
		expect(frozenAssertions(tier)).toBe(9);
	});

	test('--check reports the drop and exits 1 without writing', () => {
		const tier = spec('check');
		freeze(tier);
		const r = drive(tier, ['--check'], run(4));
		expect(r.exitCode).toBe(1);
		expect(r.written).toEqual([]);
		expect(r.said).toContain('ASSERTIONS FELL 5 → 4');
	});

	test('as a REAL PROCESS through the default io: the floor drop exits 1 and the file does not move', () => {
		// The in-process legs above prove the branches; this one proves the
		// default seam — process.exit, the real filesystem — is what the script
		// `bun run scripts/unit_baseline.ts` / `parity_baseline.ts` goes through.
		// The probe imports the SAME module and injects only the measurement.
		const tier = spec('process');
		freeze(tier);
		const before = readFileSync(tier.baselinePath, 'utf8');
		const probe = join(dir, 'probe.ts');
		writeFileSync(
			probe,
			[
				`import { realBaselineCliIo, runBaselineCli } from ${JSON.stringify(join(REPO_ROOT, 'scripts/lib/red_baseline.ts'))};`,
				`const measured = ${JSON.stringify(run(4))};`,
				`runBaselineCli(${JSON.stringify(tier)}, { ...realBaselineCliIo(), measure: () => measured, format: () => {} });`,
				`console.log('REACHED THE END');`,
				'',
			].join('\n'),
		);
		const spawn = (argv: string[]) =>
			Bun.spawnSync(['bun', probe, ...argv], {
				cwd: REPO_ROOT,
				stdout: 'pipe',
				stderr: 'pipe',
				env: { ...process.env, DB_PORT: '1' },
			});
		const refused = spawn([]);
		expect(refused.stderr.toString()).toContain('REFUSING to write');
		expect(refused.stdout.toString()).not.toContain('REACHED THE END');
		expect(refused.exitCode).toBe(1);
		expect(readFileSync(tier.baselinePath, 'utf8')).toBe(before);
		// And the escape, through the same process: banked, exit 0.
		const allowed = spawn(['--allow-regression']);
		expect(allowed.stdout.toString()).toContain('wrote');
		expect(allowed.exitCode).toBe(0);
		expect(frozenAssertions(tier)).toBe(4);
		rmSync(dir, { recursive: true, force: true });
	});
});

describe('the unit writer records IN THE CI IMAGE only — a desk recording freezes the desk', () => {
	// The unit tier's floors and red set are facts about the platform (media toolchain,
	// uid, files a clone lacks), so UNIT_TIER.recordOnlyInCiImage makes its full writer
	// refuse anywhere the image's own fingerprint marker does not match this checkout.
	const FILE = 'test/zz_planted_tier/planted.test.ts';
	const dir = mkdtempSync(join(tmpdir(), 'suite_assertion_floor_image_'));
	const spec = (recordOnlyInCiImage: boolean): TierSpec => ({
		id: 'planted',
		paths: ['test/zz_planted_tier'],
		baselinePath: join(dir, `image_${recordOnlyInCiImage}.json`),
		fixCommand: 'bun run planted',
		fileFloor: 1,
		testFloor: 1,
		whyRed: 'planted',
		exactCounts: false,
		recordOnlyInCiImage,
	});
	const run = (assertions: number): ParityRun => ({
		files: [FILE],
		totals: { tests: 1, pass: 1, fail: 0, skip: 0 },
		cases: [{ file: FILE, name: 'a', status: 'pass' }],
		perFile: { [FILE]: { tests: 1, skipped: 0, assertions } },
		runnerFaults: [],
	});
	class Exit extends Error {
		constructor(public readonly code: number) {
			super(`exit ${code}`);
		}
	}
	const drive = (tier: TierSpec, argv: string[], inCiImage: boolean, measured = run(5)) => {
		const said: string[] = [];
		const written: string[] = [];
		let measures = 0;
		const io: BaselineCliIo = {
			argv,
			measure: () => {
				measures++;
				return measured;
			},
			writeFile: (path, text) => {
				written.push(path);
				writeFileSync(path, text);
			},
			format: () => {},
			exit: (code) => {
				throw new Exit(code);
			},
			log: (line) => said.push(line),
			error: (line) => said.push(line),
			inCiImage: () => inCiImage,
		};
		let exitCode: number | null = null;
		try {
			runBaselineCli(tier, io);
		} catch (err) {
			if (!(err instanceof Exit)) throw err;
			exitCode = err.code;
		}
		return { exitCode, written, measures, said: said.join('\n') };
	};

	test('UNIT_TIER carries the flag; the parity tier does not', () => {
		expect(UNIT_TIER.recordOnlyInCiImage).toBe(true);
		expect(PARITY_TIER.recordOnlyInCiImage).toBeUndefined();
	});

	test('off the image: the writer refuses BEFORE measuring and writes nothing; the image writes', () => {
		const tier = spec(true);
		const off = drive(tier, [], false);
		expect(off.exitCode).toBe(1);
		expect(off.measures).toBe(0);
		expect(off.written).toEqual([]);
		expect(off.said).toContain('not the CI image');
		expect(off.said).toContain('ci:local --docker --record-unit-baseline');
		// --allow-regression is no way round it.
		expect(drive(tier, ['--allow-regression'], false).written).toEqual([]);
		// In the image the same call writes.
		const on = drive(tier, [], true);
		expect(on.written).toEqual([tier.baselinePath]);
		// A tier without the flag ignores the probe.
		expect(drive(spec(false), [], false).written).toEqual([spec(false).baselinePath]);
	});

	test('--record-new is a WRITE too: off the image it refuses before measuring; in it, it records', () => {
		// 2026-10-02 review: --record-new returned ABOVE the guard, so a desk could still
		// freeze a new file's floor — a desk number, like any other floor written there.
		const tier = { ...spec(true), baselinePath: join(dir, 'record_new.json') };
		drive(tier, [], true); // the frozen baseline (records FILE)
		const NEW = 'test/zz_planted_tier/planted_new.test.ts';
		const measured: ParityRun = {
			files: [NEW],
			totals: { tests: 1, pass: 1, fail: 0, skip: 0 },
			cases: [{ file: NEW, name: 'b', status: 'pass' }],
			perFile: { [NEW]: { tests: 1, skipped: 0, assertions: 3 } },
			runnerFaults: [],
		};
		const off = drive(tier, ['--record-new', NEW], false, measured);
		expect(off.exitCode).toBe(1);
		expect(off.measures).toBe(0);
		expect(off.written).toEqual([]);
		expect(off.said).toContain('not the CI image');
		expect(off.said).toContain('ci:local --docker --record-unit-baseline --new');
		// A read flag beside it is no way round the guard (--record-new is dispatched first).
		for (const read of [['--check'], ['--report'], ['--check', '--json']]) {
			const sneak = drive(tier, ['--record-new', NEW, ...read], false, measured);
			expect(sneak.written, read.join(' ')).toEqual([]);
			expect(sneak.exitCode, read.join(' ')).toBe(1);
		}
		const recordedOf = () =>
			(JSON.parse(readFileSync(tier.baselinePath, 'utf8')) as { per_file: Record<string, unknown> })
				.per_file[NEW];
		expect(recordedOf()).toBeUndefined();
		// In the image the same call records exactly that file.
		const on = drive(tier, ['--record-new', NEW], true, measured);
		expect(on.exitCode).toBe(0);
		expect(on.written).toEqual([tier.baselinePath]);
		expect(recordedOf()).toEqual({ tests: 1, skipped: 0, assertions: 3 });
		// A tier without the flag keeps the desk door (parity refuses --record-new on its own).
		const free = { ...spec(false), baselinePath: join(dir, 'record_new_free.json') };
		drive(free, [], false);
		expect(drive(free, ['--record-new', NEW], false, measured).exitCode).toBe(0);
	});

	test('the READ doors stay open off the image: --check, --check --json, --report', () => {
		const tier = spec(true);
		drive(tier, [], true); // a baseline to check against
		for (const argv of [['--check'], ['--check', '--json'], ['--report']]) {
			const r = drive(tier, argv, false);
			expect(r.measures, argv.join(' ')).toBe(1);
			expect(r.written, argv.join(' ')).toEqual([]);
			expect(r.exitCode, argv.join(' ')).toBe(0);
		}
	});

	test('--allow-regression PRINTS what it accepted (the commit message must give each a reason)', () => {
		const tier = spec(true);
		drive(tier, [], true, run(5));
		const r = drive(tier, ['--allow-regression'], true, run(4));
		expect(r.written).toEqual([tier.baselinePath]);
		expect(r.said).toContain('ACCEPTED under --allow-regression (1)');
		expect(r.said).toContain('ASSERTIONS FELL 5 → 4');
		// Nothing accepted, nothing printed.
		expect(drive(tier, ['--allow-regression'], true, run(4)).said).not.toContain('ACCEPTED');
	});

	test('the marker probe: absent, foreign and matching', () => {
		const marker = join(dir, 'dedalo-ci-image');
		expect(CI_IMAGE_MARKER).toBe('/etc/dedalo-ci-image');
		expect(ciImageMarkerMatches(marker, REPO_ROOT)).toBe(false);
		writeFileSync(marker, `${'0'.repeat(64)}\n`);
		expect(ciImageMarkerMatches(marker, REPO_ROOT)).toBe(false);
		writeFileSync(marker, `${ciImageFingerprint(REPO_ROOT)}\n`);
		expect(ciImageMarkerMatches(marker, REPO_ROOT)).toBe(true);
	});

	test("as a REAL PROCESS through the default io: the verdict is the real marker's", () => {
		const tier = { ...spec(true), baselinePath: join(dir, 'process.json') };
		const probe = join(dir, 'probe.ts');
		writeFileSync(
			probe,
			[
				`import { realBaselineCliIo, runBaselineCli } from ${JSON.stringify(join(REPO_ROOT, 'scripts/lib/red_baseline.ts'))};`,
				`const measured = ${JSON.stringify(run(5))};`,
				`runBaselineCli(${JSON.stringify(tier)}, { ...realBaselineCliIo(), measure: () => measured, format: () => {} });`,
				'',
			].join('\n'),
		);
		const proc = Bun.spawnSync(['bun', probe], { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' });
		if (ciImageMarkerMatches()) {
			expect(proc.exitCode).toBe(0);
			expect(existsSync(tier.baselinePath)).toBe(true);
		} else {
			expect(proc.stderr.toString()).toContain('not the CI image');
			expect(proc.exitCode).toBe(1);
			expect(existsSync(tier.baselinePath)).toBe(false);
		}
		rmSync(dir, { recursive: true, force: true });
	});
});

describe('the unit baseline carries the CI image it was recorded in — --check refuses another image', () => {
	// W2a / GATE-1 provenance stamp (CLOSURE_PLAN Step 1C): floors are platform facts, so
	// the artifact names the image that measured them (/etc/dedalo-ci-image = sha256(ci/
	// Dockerfile ++ .bun-version), the same value ci/image.json locks beside its digest), and
	// a check in any other image refuses it BEFORE measuring — never compares the floors.
	const FILE = 'test/zz_planted_tier/planted.test.ts';
	const NEW = 'test/zz_planted_tier/planted_new.test.ts';
	const dir = mkdtempSync(join(tmpdir(), 'suite_assertion_floor_stamp_'));
	// The scratch root goes whatever test fails or is filtered out (`-t`), never only at
	// the end of the last one.
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	const HERE = 'a'.repeat(64);
	const THERE = 'b'.repeat(64);
	const image = (fingerprint: string, source: RunningCiImage['source'] = 'marker') => ({
		fingerprint,
		source,
	});
	let seq = 0;
	const spec = (extra: Partial<TierSpec> = {}): TierSpec => ({
		id: 'planted',
		paths: ['test/zz_planted_tier'],
		baselinePath: join(dir, `stamp_${seq++}.json`),
		fixCommand: 'bun run planted',
		fileFloor: 1,
		testFloor: 1,
		whyRed: 'planted',
		exactCounts: false,
		recordOnlyInCiImage: true,
		...extra,
	});
	const run = (files: Record<string, number>): ParityRun => ({
		files: Object.keys(files),
		totals: { tests: Object.keys(files).length, pass: Object.keys(files).length, fail: 0, skip: 0 },
		cases: Object.keys(files).map((file) => ({ file, name: 'a', status: 'pass' as const })),
		runnerFaults: [],
		perFile: Object.fromEntries(
			Object.entries(files).map(([file, assertions]) => [
				file,
				{ tests: 1, skipped: 0, assertions },
			]),
		),
	});
	class Exit extends Error {
		constructor(public readonly code: number) {
			super(`exit ${code}`);
		}
	}
	const drive = (
		tier: TierSpec,
		argv: string[],
		running: RunningCiImage,
		measured = run({ [FILE]: 5 }),
	) => {
		const out: string[] = [];
		const err: string[] = [];
		const written: string[] = [];
		let measures = 0;
		const io: BaselineCliIo = {
			argv,
			measure: () => {
				measures++;
				return measured;
			},
			writeFile: (path, text) => {
				written.push(path);
				writeFileSync(path, text);
			},
			format: () => {},
			exit: (code) => {
				throw new Exit(code);
			},
			log: (line) => out.push(line),
			error: (line) => err.push(line),
			inCiImage: () => true,
			runningCiImage: () => running,
		};
		let exitCode: number | null = null;
		try {
			runBaselineCli(tier, io);
		} catch (error) {
			if (!(error instanceof Exit)) throw error;
			exitCode = error.code;
		}
		return { exitCode, written, measures, out, said: [...out, ...err].join('\n') };
	};
	const read = (tier: TierSpec) => readFileSync(baselineFile(tier), 'utf8');
	const stampOf = (tier: TierSpec) =>
		(JSON.parse(read(tier)) as { ci_image?: { fingerprint?: string } }).ci_image?.fingerprint;
	/** A recorded artifact with its stamp removed — what a pre-stamp record looks like. */
	const unstamp = (tier: TierSpec) => {
		const { ci_image: _gone, ...rest } = JSON.parse(read(tier)) as Record<string, unknown>;
		writeFileSync(baselineFile(tier), `${JSON.stringify(rest, null, '\t')}\n`);
		return read(tier);
	};

	test('the writer stamps the image it measured in — after `rule`; a tier not recorded in the image carries none', () => {
		const tier = spec();
		const wrote = drive(tier, [], image(HERE));
		expect(wrote.exitCode).toBeNull();
		expect(stampOf(tier)).toBe(HERE);
		expect(Object.keys(JSON.parse(read(tier)) as object).slice(0, 3)).toEqual([
			'generated_by',
			'rule',
			'ci_image',
		]);
		expect(wrote.said).toContain(`stamped CI image ${HERE.slice(0, 12)}`);
		// Re-recording in ANOTHER image is the re-stamp door (the full census re-measures all).
		drive(tier, [], image(THERE));
		expect(stampOf(tier)).toBe(THERE);
		const free = spec({ recordOnlyInCiImage: false });
		drive(free, [], image(HERE));
		expect(stampOf(free)).toBeUndefined();
	});

	test('--check: a matching stamp passes and measures; a FOREIGN stamp is refused before measuring', () => {
		const tier = spec();
		drive(tier, [], image(HERE));
		const match = drive(tier, ['--check'], image(HERE));
		expect(match.exitCode).toBe(0);
		expect(match.measures).toBe(1);
		expect(match.said).toContain('no drift');
		expect(match.said).toContain(`CI-image stamp ${HERE.slice(0, 12)}`);
		for (const source of ['marker', 'checkout'] as const) {
			const foreign = drive(tier, ['--check'], image(THERE, source));
			expect(foreign.exitCode, source).toBe(1);
			expect(foreign.measures, source).toBe(0);
			expect(foreign.written, source).toEqual([]);
			expect(foreign.said, source).toContain('FOREIGN CI IMAGE');
			expect(foreign.said, source).toContain(HERE.slice(0, 12));
			expect(foreign.said, source).toContain(THERE.slice(0, 12));
			expect(foreign.said, source).toContain('ci:local --docker --record-unit-baseline');
		}
		// --check --json: the same refusal, as a REGRESSION the bank may not write away.
		const json = drive(tier, ['--check', '--json'], image(THERE));
		expect(json.exitCode).toBe(1);
		expect(json.measures).toBe(0);
		expect(json.out).toHaveLength(1);
		const verdict = JSON.parse(json.out[0] as string) as {
			regressions: string[];
			improvements: string[];
		};
		expect(verdict.improvements).toEqual([]);
		expect(verdict.regressions).toHaveLength(1);
		expect(verdict.regressions[0]).toContain('FOREIGN CI IMAGE');
		// A matching --check --json keeps stdout to the ONE verdict line.
		const jsonMatch = drive(tier, ['--check', '--json'], image(HERE));
		expect(jsonMatch.exitCode).toBe(0);
		expect(jsonMatch.out).toHaveLength(1);
		// --report is a read with no verdict to give: it measures regardless.
		expect(drive(tier, ['--report'], image(THERE)).measures).toBe(1);
	});

	test('--check: a MISSING stamp is refused — no transition, or not the pinned pre-stamp artifact', () => {
		const tier = spec();
		drive(tier, [], image(HERE));
		const bytes = unstamp(tier);
		for (const argv of [['--check'], ['--check', '--json']]) {
			const missing = drive(tier, argv, image(HERE));
			expect(missing.exitCode, argv.join(' ')).toBe(1);
			expect(missing.measures, argv.join(' ')).toBe(0);
			expect(missing.said, argv.join(' ')).toContain('NO CI-image stamp');
		}
		// The transition vouches for ONE artifact, by its exact bytes: honoured (loudly)…
		const pinned = {
			...tier,
			unstampedTransition: {
				sha256: baselineBytesDigest(bytes),
				fingerprint: HERE,
				reason: 'planted pre-stamp record',
			},
		};
		const legacy = drive(pinned, ['--check'], image(HERE));
		expect(legacy.exitCode).toBe(0);
		expect(legacy.measures).toBe(1);
		expect(legacy.said).toContain('UNSTAMPED (transition)');
		expect(legacy.said).toContain('planted pre-stamp record');
		expect(legacy.said).toContain(HERE.slice(0, 12));
		// …and any edit of it is no longer that artifact.
		writeFileSync(baselineFile(tier), bytes.replace('"assertions": 5', '"assertions": 4'));
		const edited = drive(pinned, ['--check'], image(HERE));
		expect(edited.exitCode).toBe(1);
		expect(edited.measures).toBe(0);
		expect(edited.said).toContain('not the pre-stamp artifact');
		// A stamped file beside a LIVE transition: the transition outlived its artifact.
		drive(tier, [], image(HERE));
		const stale = drive(pinned, ['--check'], image(HERE));
		expect(stale.exitCode).toBe(1);
		expect(stale.measures).toBe(0);
		expect(stale.said).toContain('unstampedTransition');
	});

	test('the pure verdict: every branch, by name', () => {
		const tier = spec();
		const doc = (ci?: unknown) => `${JSON.stringify({ ci_image: ci, files: {} })}\n`;
		expect(ciImageStampVerdict(tier, doc({ fingerprint: HERE }), image(HERE)).kind).toBe('match');
		expect(ciImageStampVerdict(tier, doc({ fingerprint: THERE }), image(HERE)).kind).toBe('refuse');
		expect(ciImageStampVerdict(tier, doc({ fingerprint: 'abc' }), image('abc')).kind).toBe(
			'refuse',
		);
		expect(ciImageStampVerdict(tier, doc('x'), image(HERE)).kind).toBe('refuse');
		expect(ciImageStampVerdict(tier, doc(), image(HERE)).kind).toBe('refuse');
		expect(ciImageStampVerdict(tier, '{', image(HERE)).kind).toBe('refuse');
		const legacyBytes = doc();
		const pinned = {
			...tier,
			unstampedTransition: {
				sha256: baselineBytesDigest(legacyBytes),
				fingerprint: HERE,
				reason: 'r',
			},
		};
		expect(ciImageStampVerdict(pinned, legacyBytes, image(HERE)).kind).toBe('legacy');
		// The transition is bound to the image its floors were measured in, like a stamp.
		for (const source of ['marker', 'checkout'] as const)
			expect(ciImageStampVerdict(pinned, legacyBytes, image(THERE, source)).kind, source).toBe(
				'refuse',
			);
		const malformedPin = {
			...tier,
			unstampedTransition: { ...pinned.unstampedTransition, fingerprint: 'abc' },
		};
		expect(ciImageStampVerdict(malformedPin, legacyBytes, image('abc')).kind).toBe('refuse');
		expect(ciImageStampVerdict(pinned, doc({ fingerprint: HERE }), image(HERE)).kind).toBe(
			'refuse',
		);
		expect(ciImageStampVerdict(pinned, `${legacyBytes} `, image(HERE)).kind).toBe('refuse');
		// A tier not recorded in the image has no stamp to check.
		expect(ciImageStampVerdict(PARITY_TIER, doc(), image(HERE)).kind).toBe('none');
	});

	test("--record-new carries THIS image's stamp, extends the pinned pre-stamp artifact ONLY in its own image (no stamp, repin reported), and refuses a foreign or missing one", () => {
		const tier = spec();
		drive(tier, [], image(HERE));
		const measured = run({ [NEW]: 3 });
		const foreign = drive(tier, ['--record-new', NEW], image(THERE), measured);
		expect(foreign.exitCode).toBe(1);
		expect(foreign.measures).toBe(0);
		expect(foreign.written).toEqual([]);
		expect(foreign.said).toContain('FOREIGN CI IMAGE');
		const on = drive(tier, ['--record-new', NEW], image(HERE), measured);
		expect(on.exitCode).toBe(0);
		expect(stampOf(tier)).toBe(HERE);
		expect(on.said).not.toContain('REPIN');
		expect((JSON.parse(read(tier)) as { per_file: Record<string, unknown> }).per_file[NEW]).toEqual(
			{
				tests: 1,
				skipped: 0,
				assertions: 3,
			},
		);
		// The pre-stamp artifact (owner-approved 2026-10-23): extended ONLY in the image the
		// transition is pinned to; a foreign image, or a missing stamp with no transition, is
		// refused before measuring and the bytes stay.
		const bytes = unstamp(tier);
		const NEWER = 'test/zz_planted_tier/planted_newer.test.ts';
		const pinned = {
			...tier,
			unstampedTransition: { sha256: baselineBytesDigest(bytes), fingerprint: HERE, reason: 'r' },
		};
		const refusals = [
			{ what: 'missing (no transition)', t: tier, running: image(HERE), says: 'NO CI-image stamp' },
			{ what: 'foreign (marker)', t: pinned, running: image(THERE), says: 'FOREIGN CI IMAGE' },
			{
				what: 'foreign (checkout)',
				t: pinned,
				running: image(THERE, 'checkout'),
				says: 'FOREIGN CI IMAGE',
			},
		];
		for (const { what, t, running, says } of refusals) {
			const refused = drive(t, ['--record-new', NEWER], running, run({ [NEWER]: 2 }));
			expect(refused.exitCode, what).toBe(1);
			expect(refused.measures, what).toBe(0);
			expect(refused.written, what).toEqual([]);
			expect(refused.said, what).toContain(says);
			expect(read(tier), what).toBe(bytes);
		}
		// Same image as the pin: accepted — the floor lands, NO stamp is written (it would
		// launder the old floors as this image's), and the new digest is reported for the
		// same commit to repin; the repinned transition reads the new artifact, the old pin
		// no longer does.
		const same = drive(pinned, ['--record-new', NEWER], image(HERE), run({ [NEWER]: 2 }));
		expect(same.exitCode, same.said).toBe(0);
		expect(same.measures).toBe(1);
		expect(stampOf(tier)).toBeUndefined();
		const after = read(tier);
		expect(after).not.toBe(bytes);
		const doc = JSON.parse(after) as { per_file: Record<string, unknown> };
		expect(doc.per_file[NEWER]).toEqual({ tests: 1, skipped: 0, assertions: 2 });
		expect(doc.per_file[NEW]).toEqual({ tests: 1, skipped: 0, assertions: 3 });
		const digest = baselineBytesDigest(after);
		expect(same.said).toContain(
			`REPIN in this same commit: unstampedTransition.sha256 = '${digest}'`,
		);
		const repinned = {
			...pinned,
			unstampedTransition: { ...pinned.unstampedTransition, sha256: digest },
		};
		expect(ciImageStampVerdict(repinned, after, image(HERE)).kind).toBe('legacy');
		expect(ciImageStampVerdict(pinned, after, image(HERE)).kind).toBe('refuse');
		// …and --check under the repin passes the stamp door to the measure (loudly).
		const check = drive(
			repinned,
			['--check'],
			image(HERE),
			run({ [FILE]: 5, [NEW]: 3, [NEWER]: 2 }),
		);
		expect(check.measures).toBe(1);
		expect(check.said).toContain('UNSTAMPED (transition)');
	});

	test('a pre-stamp artifact is honoured ONLY in the image its floors were recorded in — a foreign image is refused during the transition too', () => {
		const tier = spec();
		drive(tier, [], image(HERE));
		const bytes = unstamp(tier);
		const pinned = {
			...tier,
			unstampedTransition: {
				sha256: baselineBytesDigest(bytes),
				fingerprint: HERE,
				reason: 'planted pre-stamp record',
			},
		};
		// A .bun-version / ci/Dockerfile bump while the transition lives is a new image: the
		// pinned floors are the OLD image's facts, refused before measuring, both fingerprints
		// named — on the image (marker) and off it (this checkout's definition) alike.
		for (const argv of [['--check'], ['--check', '--json']])
			for (const source of ['marker', 'checkout'] as const) {
				const what = `${argv.join(' ')} ${source}`;
				const foreign = drive(pinned, argv, image(THERE, source));
				expect(foreign.exitCode, what).toBe(1);
				expect(foreign.measures, what).toBe(0);
				expect(foreign.written, what).toEqual([]);
				expect(foreign.said, what).toContain('FOREIGN CI IMAGE');
				expect(foreign.said, what).toContain(HERE.slice(0, 12));
				expect(foreign.said, what).toContain(THERE.slice(0, 12));
			}
		const json = drive(pinned, ['--check', '--json'], image(THERE));
		expect(
			(JSON.parse(json.out[0] as string) as { regressions: string[] }).regressions[0],
		).toContain('FOREIGN CI IMAGE');
		// The recording image still reads it (loudly), and the file is untouched.
		expect(drive(pinned, ['--check'], image(HERE)).exitCode).toBe(0);
		expect(read(tier)).toBe(bytes);
	});

	test('runningCiImage: the marker, when present, IS the running image (trimmed); absent, the checkout definition', () => {
		// The seam is the marker path: a planted marker that DIFFERS from this checkout's
		// definition proves the marker branch is read, not re-derived from the tree.
		const marker = join(dir, 'dedalo-ci-image');
		writeFileSync(marker, `  ${THERE}\n`);
		expect(runningCiImage(marker)).toEqual({ fingerprint: THERE, source: 'marker' });
		expect(runningCiImage(marker).fingerprint).not.toBe(ciImageFingerprint(REPO_ROOT));
		const absent = join(dir, 'no-marker');
		expect(existsSync(absent)).toBe(false);
		expect(runningCiImage(absent, REPO_ROOT)).toEqual({
			fingerprint: ciImageFingerprint(REPO_ROOT),
			source: 'checkout',
		});
		// The default reads the REAL marker path: the image's own, never a repo file.
		expect(CI_IMAGE_MARKER).toBe('/etc/dedalo-ci-image');
	});

	test('LIVE: the real unit baseline is stamped, or IS the pinned pre-stamp artifact — never a hand edit', () => {
		const bytes = readFileSync(baselineFile(UNIT_TIER), 'utf8');
		// Read through THE reader of the stamp the writer writes — never a key spelled here.
		const stamp = baselineCiImageStamp(JSON.parse(bytes) as { ci_image?: unknown });
		const transition = UNIT_TIER.unstampedTransition ?? null;
		// Compared with the image the artifact NAMES (its stamp, or the transition's pin): the
		// hermetic tier proves the artifact's shape and its binding; the running image's
		// identity is the db tier's `unit_baseline.ts --check`, in the image.
		const named = (typeof stamp === 'string' ? stamp : undefined) ?? transition?.fingerprint ?? '';
		const verdict = ciImageStampVerdict(UNIT_TIER, bytes, image(named, 'checkout'));
		expect(verdict.kind === 'refuse' ? verdict.message : verdict.kind).toMatch(/^(match|legacy)$/);
		// …and bound to it: any other image refuses the live artifact.
		const other = named.replace(/^./, (c) => (c === '0' ? '1' : '0'));
		expect(ciImageStampVerdict(UNIT_TIER, bytes, image(other, 'marker')).kind).toBe('refuse');
		if (stamp === undefined) {
			expect(transition?.sha256).toBe(baselineBytesDigest(bytes));
			expect(transition?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
			// The pin is hand-typed (no writer records it), so it is held to the one image that
			// can still read it: the image THIS checkout defines (in the image the marker equals
			// it — ci_workflow_tripwire's in-image rule). A pin naming any other image is a dead
			// transition: no build of this tree reads the artifact, so re-record it.
			expect(transition?.fingerprint).toBe(ciImageFingerprint(REPO_ROOT));
		} else {
			// The stamp itself, held to the same two facts as the pin: a well-formed fingerprint
			// (what the writer writes), and the image THIS checkout defines — a stamp naming any
			// other image is a foreign record (floors measured on another runner); re-record it.
			expect(stamp).toMatch(/^[0-9a-f]{64}$/);
			expect(stamp).toBe(ciImageFingerprint(REPO_ROOT));
			// …and the pre-stamp transition is over: a live pin beside a stamp vouches for gone bytes.
			expect(transition).toBeNull();
		}
	});
});
