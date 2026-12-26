/**
 * TRIPWIRE — shellcheck runs on EVERY tracked shell script, and its findings only shrink
 * (code-quality plan Q9.1, 2026-12-20).
 *
 * Measured at 5b21869377: one of 31 tracked shell scripts was linted (the publication-host
 * installer, inside its own gate); the other 30 carried 126 findings. The ops scripts stay
 * shell by decision (they run before Bun exists, with no tree, as root), so the lint is
 * the floor of their discipline.
 *
 * WHAT IS HELD:
 *  1. THE CORPUS IS DERIVED and floored: `trackedShellScripts` (scripts/lib/shell_corpus.ts)
 *     ⊇ `git ls-files '*.sh'`, and each recognition kind is seen in the real tree (an
 *     extensionless shebang script — the pre-push hook; a directive-only library). The
 *     classifier is proved on planted heads (a Python shebang is NOT shell).
 *  2. NOTHING SWITCHES A CHECK OFF FOR EVERYONE: no tracked `.shellcheckrc`, and the one
 *     invocation passes `--norc` (a desk's personal rc cannot change the measurement).
 *  3. THE TOOL REALLY MEASURES: a planted script with one known finding and one reasonless
 *     disable directive is measured through the SAME `measure()` the record is — exactly
 *     `{SC2086: 1, DISABLE-NO-REASON: 1, suppressed:SC2034: 1}`. A broken parse, a wrong flag
 *     or a tool that never ran cannot pass this. And a suppression is banked by what it HIDES
 *     (a neutralised second pass), so widening a directive's scope is growth.
 *  4. THE TREE EQUALS THE RECORD (`engineering/shellcheck_baseline.json`) in BOTH
 *     directions: a new finding is red, and so is an unbanked fall (`bun run
 *     baselines:bank` writes it). The version is part of the record: the shellcheck the
 *     locked CI image ships. On a desk without that version the measurement runs in the
 *     image through docker; with neither, Linux is RED (CI must measure) and only Darwin
 *     skips, naming why.
 *  5. THE WRITER CANNOT LAUNDER: `computeDrift` and `updateDecision` proved on planted
 *     records (growth, a new file, a version change, a stale file, a conflict-marked
 *     record, a thin reason), and the writer run as a subprocess over a conflict-marked
 *     scratch record refuses before it measures anything.
 *
 * HERMETIC: git ls-files + shellcheck (or docker); scratch files under mkdtemp only.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lockedImageRef, readCiImageLock } from '../../scripts/lib/ci_image.ts';
import { classifyHead, trackedPaths, trackedShellScripts } from '../../scripts/lib/shell_corpus.ts';
import {
	BASELINE_REL,
	type Baseline,
	computeDrift,
	DISABLE_NO_REASON,
	growthOf,
	ledgerProblems,
	measure,
	neutralise,
	readBaseline,
	reasonlessDisables,
	SHELLCHECK_ARGS,
	shellcheckVersion,
	suppressedCounts,
	updateDecision,
} from '../../scripts/shellcheck_baseline.ts';

const ROOT = join(import.meta.dir, '..', '..');
const SCRATCH = mkdtempSync(join(tmpdir(), 'dedalo-shellcheck-tripwire-'));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

const LINUX = process.platform === 'linux';
const RECORD = readBaseline(join(ROOT, BASELINE_REL));
if (RECORD.kind !== 'ok') throw new Error(`${BASELINE_REL}: ${RECORD.kind}`);
const PINNED = RECORD.baseline.shellcheck;

/** Can this machine measure with the pinned version (PATH, or the locked image via docker)? */
function canMeasure(): { ok: true } | { ok: false; why: string } {
	const local = Bun.which('shellcheck');
	if (local !== null && shellcheckVersion(local) === PINNED) return { ok: true };
	const docker = Bun.which('docker');
	const image = lockedImageRef(readCiImageLock(ROOT));
	// The image must already be here: the measurement never pulls (`--pull never`).
	if (
		docker !== null &&
		spawnSync(docker, ['info'], { timeout: 20_000 }).status === 0 &&
		spawnSync(docker, ['image', 'inspect', image], { timeout: 20_000 }).status === 0
	) {
		return { ok: true };
	}
	return {
		ok: false,
		why: `shellcheck ${PINNED} is not on PATH (found: ${local === null ? 'none' : shellcheckVersion(local)}) and docker cannot run ${image} here (start docker; docker pull ${image})`,
	};
}
const MEASURABLE = canMeasure();

describe('the corpus is every tracked shell script, derived', () => {
	const corpus = trackedShellScripts(ROOT);
	const paths = new Set(corpus.map((script) => script.path));

	test('⊇ git ls-files *.sh (the floor), and every recognition kind is seen', () => {
		const dotSh = trackedPaths(ROOT).filter((path) => path.endsWith('.sh'));
		expect(dotSh.length).toBeGreaterThanOrEqual(30);
		expect(dotSh.filter((path) => !paths.has(path))).toEqual([]);
		// an extensionless script found by its shebang, and a library found by its directive
		expect(paths.has('scripts/hooks/pre-push')).toBe(true);
		const byKind = (kind: string) =>
			corpus.filter((script) => (script.recognisedBy as string[]).includes(kind));
		expect(byKind('shebang').length).toBeGreaterThanOrEqual(20);
		expect(byKind('directive').map((script) => script.path)).toContain(
			'deploy/dedalo-image-lib.sh',
		);
	});

	test('the classifier, on planted heads', () => {
		expect(classifyHead('x', '#!/usr/bin/env -S bash -e\n').dialect).toBe('bash');
		expect(classifyHead('x', '#!/bin/sh\n').isShell).toBe(true);
		expect(classifyHead('x', '#!/usr/bin/env python3\nimport os\n').isShell).toBe(false);
		expect(classifyHead('x', '#!/usr/bin/env bun\n').isShell).toBe(false);
		// a directive below a banner, in the leading comment block
		const lib = classifyHead(
			'x',
			'# GENERATED\n#\n# shellcheck shell=bash disable=SC2034 # why\nA=1\n',
		);
		expect(lib).toMatchObject({ isShell: true, dialect: 'bash', hasShebang: false });
		// …but not one after the first command
		expect(classifyHead('x', 'A=1\n# shellcheck shell=bash\n').isShell).toBe(false);
		expect(classifyHead('a.sh', 'echo hi\n').recognisedBy).toEqual(['extension']);
	});
});

describe('nothing switches a check off for everyone', () => {
	test('no tracked .shellcheckrc, and the invocation ignores every rc file', () => {
		const rcFiles = trackedPaths(ROOT).filter((path) => /(^|\/)\.?shellcheckrc$/.test(path));
		expect(rcFiles).toEqual([]);
		expect(SHELLCHECK_ARGS).toContain('--norc');
		// every severity: style is the lowest
		expect(SHELLCHECK_ARGS.join(' ')).toContain('-S style');
	});

	test('a disable directive needs its reason (DISABLE-NO-REASON), proved on planted lines', () => {
		const source = [
			'# shellcheck disable=SC2086 # the flags are one constant list',
			'# shellcheck disable=SC2086',
			'# shellcheck disable=SC2086 # two words',
			'  # shellcheck shell=bash disable=SC2034',
			'# shellcheck source=lib.sh',
			'echo "# shellcheck disable=SC2086"',
			'# shellcheck disable=SC2015 # todo: rewrite this as an if, later on',
		].join('\n');
		const found = reasonlessDisables('x.sh', source).map((line) => line.split(':')[1]);
		// the shared validator: too short, absent, or an intention ("todo", "later") — not a reason
		expect(found).toEqual(['2', '3', '4', '7']);
		// the second pass's input: every `disable=` gone, LINE FOR LINE, other keys kept, strings untouched
		const neutral = neutralise(source).split('\n');
		expect(neutral).toHaveLength(7);
		expect(neutral[0]).toBe('#');
		expect(neutral[3]).toBe('  # shellcheck shell=bash');
		expect(neutral.slice(4, 6)).toEqual(source.split('\n').slice(4, 6));
		expect(neutral.join('\n')).not.toMatch(/^\s*#\s*shellcheck\s[^#]*disable=/m);
		// what is banked is what the directives HIDE (neutralised minus real), per code FOUND
		expect(suppressedCounts(source, { SC2086: 1 }, { SC2086: 4, SC2034: 1 })).toEqual({
			'suppressed:SC2086': 3,
			'suppressed:SC2034': 1,
		});
		// …however the directive spells it: `all`, a range, a bare number (RDA-221)
		for (const spelled of ['all', 'SC2000-SC2999', '2086', 'sc2086']) {
			const directive = `# shellcheck disable=${spelled} # the flags are one constant list\necho $1\n`;
			expect(suppressedCounts(directive, {}, { SC2086: 1 }), spelled).toEqual({
				'suppressed:SC2086': 1,
			});
		}
		// a script with no directive hides nothing
		expect(suppressedCounts('echo $1\n', {}, { SC2086: 1 })).not.toHaveProperty([
			'suppressed:SC2086',
		]);
	});
});

if (!MEASURABLE.ok && !LINUX) {
	test.skip(`shellcheck legs — ${MEASURABLE.why} (RED on Linux, where CI measures)`, () => {});
} else {
	describe('the measurement', () => {
		test('measures: a planted finding and a planted reasonless disable, exactly', () => {
			expect(MEASURABLE.ok, MEASURABLE.ok ? '' : MEASURABLE.why).toBe(true);
			const planted = join(SCRATCH, 'planted');
			rmSync(planted, { recursive: true, force: true });
			spawnSync('mkdir', ['-p', planted]);
			writeFileSync(
				join(planted, 'probe.sh'),
				'#!/usr/bin/env bash\nset -euo pipefail\necho $1\n# shellcheck disable=SC2034\nunused=1\n',
			);
			writeFileSync(join(planted, 'clean.sh'), '#!/bin/sh\nset -eu\necho "$1"\n');
			const measured = measure(planted, PINNED, ['clean.sh', 'probe.sh'], ROOT);
			expect(measured.version).toBe(PINNED);
			expect(measured.files).toEqual({
				'probe.sh': { SC2086: 1, [DISABLE_NO_REASON]: 1, 'suppressed:SC2034': 1 },
			});
		}, 120_000);

		test('a line-level disable moved to the file head (scope: the whole file) is GROWTH, not a fall', () => {
			expect(MEASURABLE.ok, MEASURABLE.ok ? '' : MEASURABLE.why).toBe(true);
			const planted = join(SCRATCH, 'scope');
			rmSync(planted, { recursive: true, force: true });
			spawnSync('mkdir', ['-p', planted]);
			const why = '# the argument is split on purpose, one constant list';
			const body = ['echo $1', 'echo $2', 'echo $3'];
			writeFileSync(
				join(planted, 's.sh'),
				[
					'#!/usr/bin/env bash',
					'set -euo pipefail',
					`# shellcheck disable=SC2086 ${why}`,
					...body,
					'',
				].join('\n'),
			);
			const before = measure(planted, PINNED, ['s.sh'], ROOT);
			expect(before.files).toEqual({ 's.sh': { SC2086: 2, 'suppressed:SC2086': 1 } });
			// the SAME directive, moved above the first command, plus one new unquoted use
			writeFileSync(
				join(planted, 's.sh'),
				[
					'#!/usr/bin/env bash',
					`# shellcheck disable=SC2086 ${why}`,
					'set -euo pipefail',
					...body,
					'echo $5',
					'',
				].join('\n'),
			);
			const after = measure(planted, PINNED, ['s.sh'], ROOT);
			expect(after.files).toEqual({ 's.sh': { 'suppressed:SC2086': 4 } });
			expect(growthOf(before.files, after.files)).not.toEqual([]);
		}, 120_000);

		test('the tree equals the record, in both directions', () => {
			expect(MEASURABLE.ok, MEASURABLE.ok ? '' : MEASURABLE.why).toBe(true);
			if (RECORD.kind !== 'ok') throw new Error('unreachable');
			const corpus = trackedShellScripts(ROOT).map((script) => script.path);
			const measured = measure(ROOT, PINNED, corpus);
			expect(measured.corpus.length).toBeGreaterThanOrEqual(30);
			const drift = computeDrift(RECORD.baseline, measured);
			expect(
				drift.regressions,
				`new shellcheck findings — fix them (bun run scripts/shellcheck_baseline.ts --print <path>):\n${measured.findings.join('\n')}`,
			).toEqual([]);
			expect(
				drift.improvements,
				'fewer findings than recorded — bank them: bun run scripts/shellcheck_baseline.ts',
			).toEqual([]);
		}, 120_000);
	});
}

describe('the record proves itself (a hand edit that raises a count is red, even when the tree matches it)', () => {
	if (RECORD.kind !== 'ok') throw new Error('unreachable');
	const record = RECORD.baseline;
	const clone = (): Baseline => JSON.parse(JSON.stringify(record)) as Baseline;

	test('the committed record: born where LEDGER_BIRTH says, `files` = its last line, every growth reasoned', () => {
		expect(record.ledger.length).toBeGreaterThanOrEqual(1);
		expect(ledgerProblems(record)).toEqual([]);
	});

	test('planted: a count raised in `files` alone, or in `files` and the last line alike, is red', () => {
		const path = Object.keys(record.files)[0] as string;
		const code = Object.keys(record.files[path] ?? {})[0] as string;
		const raise = (files: Record<string, Record<string, number>>): void => {
			const codes = files[path] ?? {};
			codes[code] = (codes[code] ?? 0) + 1;
			files[path] = codes;
		};
		const raisedTop = clone();
		raise(raisedTop.files);
		expect(ledgerProblems(raisedTop).join('\n')).toContain('edited by hand');
		// raised in both: the last line now grew over the one before (or rewrote the birth)
		const raisedBoth = clone();
		raise(raisedBoth.files);
		raise((raisedBoth.ledger.at(-1) as Baseline['ledger'][number]).files);
		expect(ledgerProblems(raisedBoth)).not.toEqual([]);
		// an appended growth line: red without a reason, accepted with a substantive one
		const appended = clone();
		const grown = JSON.parse(JSON.stringify(record.files)) as Record<
			string,
			Record<string, number>
		>;
		grown['deploy/new.sh'] = { SC2086: 1 };
		appended.files = grown;
		appended.ledger.push({ date: '2026-12-21', shellcheck: record.shellcheck, files: grown });
		expect(ledgerProblems(appended).join('\n')).toContain('grew with no valid reason');
		(appended.ledger.at(-1) as { reason?: string }).reason =
			'the vendored helper splits a constant flag list on purpose and quoting it would pass one argument';
		expect(ledgerProblems(appended)).toEqual([]);
	});

	test('planted: a truncated history (a later line as the first) is not the birth', () => {
		const truncated = clone();
		truncated.ledger[0] = {
			...(truncated.ledger[0] as Baseline['ledger'][number]),
			date: '2027-01-01',
		};
		expect(ledgerProblems(truncated).join('\n')).toContain('birth');
		expect(ledgerProblems({ ...clone(), ledger: [] })).toEqual([
			'ledger is empty: the record has no history to prove it',
		]);
	});
});

describe('the writer cannot launder', () => {
	const frozen = { shellcheck: '0.10.0', files: { 'a.sh': { SC2086: 2 } } };
	const corpus = ['a.sh', 'b.sh'];

	test('drift: growth, a new file, a version change are regressions; a fall and a stale entry are improvements', () => {
		expect(
			computeDrift(frozen, { version: '0.10.0', files: { 'a.sh': { SC2086: 2 } }, corpus }),
		).toEqual({
			improvements: [],
			regressions: [],
		});
		expect(
			computeDrift(frozen, { version: '0.10.0', files: { 'a.sh': { SC2086: 3 } }, corpus })
				.regressions,
		).toEqual(['a.sh SC2086: 2 → 3']);
		// a code swap at the same total is still a regression (identity, not count)
		expect(
			computeDrift(frozen, {
				version: '0.10.0',
				files: { 'a.sh': { SC2086: 1, SC2015: 1 } },
				corpus,
			}).regressions,
		).toEqual(['a.sh SC2015: 0 → 1']);
		// a new file starts at zero
		expect(
			computeDrift(frozen, {
				version: '0.10.0',
				files: { 'a.sh': { SC2086: 2 }, 'b.sh': { SC2034: 1 } },
				corpus,
			}).regressions,
		).toEqual(['b.sh SC2034: 0 → 1']);
		expect(
			computeDrift(frozen, { version: '0.11.0', files: { 'a.sh': { SC2086: 2 } }, corpus })
				.regressions,
		).toHaveLength(1);
		expect(computeDrift(frozen, { version: '0.10.0', files: {}, corpus })).toEqual({
			improvements: ['a.sh SC2086: 2 → 0'],
			regressions: [],
		});
		expect(
			computeDrift(frozen, { version: '0.10.0', files: {}, corpus: ['b.sh'] }).improvements,
		).toEqual(['a.sh: no longer a tracked shell script — its entry is stale']);
	});

	test('the decision: growth needs --allow-regression AND a substantive reason; an unparseable record is refused outright', () => {
		const ok = { kind: 'ok' as const, baseline: { _: '', ledger: [], ...frozen } };
		const growth = { regressions: ['a.sh SC2086: 2 → 3'] };
		expect(updateDecision(ok, { regressions: [] }, false, null)).toEqual({ write: true });
		expect(updateDecision(ok, growth, false, null).write).toBe(false);
		expect(updateDecision(ok, growth, true, null).write).toBe(false);
		expect(
			updateDecision(ok, growth, true, 'temporary, we will refactor it later on soon enough ok')
				.write,
		).toBe(false);
		expect(
			updateDecision(
				ok,
				growth,
				true,
				'the new probe needs word splitting of a constant flag list that shellcheck cannot see is constant',
			),
		).toEqual({ write: true });
		expect(updateDecision({ kind: 'absent' }, null, false, null).write).toBe(false);
		expect(
			updateDecision({ kind: 'unparseable', error: 'x' }, null, true, 'a'.repeat(5)).write,
		).toBe(false);
	});

	test('a conflict-marked record is UNPARSEABLE (not absent), and the writer refuses it before measuring', () => {
		const record = join(SCRATCH, 'conflicted.json');
		writeFileSync(
			record,
			`<<<<<<< ours\n${readFileSync(join(ROOT, BASELINE_REL), 'utf8')}=======\n{}\n>>>>>>> theirs\n`,
		);
		expect(readBaseline(record).kind).toBe('unparseable');
		const before = readFileSync(record, 'utf8');
		const run = spawnSync(
			process.execPath,
			[
				'run',
				join(ROOT, 'scripts', 'shellcheck_baseline.ts'),
				'--baseline',
				record,
				'--allow-regression',
				'--reason',
				'x',
			],
			{ cwd: ROOT, encoding: 'utf8', timeout: 60_000 },
		);
		expect(run.status).toBe(1);
		expect(run.stderr).toContain('REFUSED');
		expect(readFileSync(record, 'utf8')).toBe(before);
	});
});
