/**
 * TRIPWIRE — a gate that can pass while asserting nothing is not a gate
 * (P2-19; closes GATE-25, GATE-26, GATE-27, GATE-28, GATE-29, GATE-32).
 *
 * Bun counts a test that returns before asserting as a PASS. Measured
 * 2026-08-31: 325 such sites across 110 files, and 302 `toEqual([])` verdicts
 * whose feeding census has no floor — an emptiness assertion passes perfectly
 * when the scan that fed it read nothing at all.
 *
 * The sharpest instances the audit names:
 *   - the P5 install gate, whose header says it "Skips loudly when no admin
 *     Postgres connection is available" while its body returns bare with NO
 *     output — the whole PHP-free install path reported two green ticks having
 *     spawned nothing whenever the developer's role lacked CREATEDB;
 *   - `media_protection`'s escape guard, unconditionally true under the
 *     harness, so the assertion that a media mode with no root must THROW was
 *     unconditionally skipped and reported PASS;
 *   - `coex_tag_tripwire` and `client_caller_chain_tripwire`, which assert
 *     "this list is empty" over directory walks that can silently yield
 *     nothing — rename a directory and both pass having read zero bytes.
 *
 * THE HONEST IDIOM is `test.skip` with the reason in the test NAME, which the
 * runner then says out loud. This gate freezes today's debt SHRINK-ONLY so no
 * new silent return can land, and the burn-down proceeds as its own pass — the
 * same shape as the CRAP and browser-lint ratchets.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	type BaseMeasure,
	type BudgetFile,
	type BudgetLedgerLine,
	budgetLedgerProblems,
	CENSUS_ENTRY,
	censusFiles,
	censusFingerprint,
	measureCommit,
	PARSER_MANIFEST,
	RAISE_REASON_MIN_WORDS,
	raiseLedger,
	readBudget,
	VACUITY_BIRTH,
} from '../../scripts/gate_vacuity_budget.ts';
import { emptinessVerdicts } from '../../scripts/lib/emptiness_binding.ts';
import {
	CORPUS_FLOOR,
	emptinessAssertions,
	testFilesScanned,
	vacuitySites,
} from '../../scripts/lib/vacuity_census.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');

/** The committed budget, through the generator's own reader (a corrupt one throws, P3-17). */
function budget(): BudgetFile {
	const read = readBudget();
	if (read === null) throw new Error('engineering/gate_vacuity_budget.json is missing');
	return read;
}

describe('a gate must be able to fail', () => {
	const sites = vacuitySites(REPO_ROOT);
	const emptiness = emptinessAssertions(REPO_ROOT);
	const allowed = budget();

	test('the census actually reads the suite (anti-vacuity — this gate included)', () => {
		// This file asserts emptiness-shaped things itself. If the walker returned
		// nothing, every rule below would pass while reading zero bytes — the exact
		// defect being gated. So the scan must prove it saw the tree.
		// The CORPUS is the witness, not the offender set: both counts above are
		// meant to fall to zero, so flooring the offenders would turn a clean
		// suite into a red gate. The number of test files only grows.
		// The floor is the census's own constant, the one the bank's verdict reads too.
		expect(testFilesScanned(REPO_ROOT)).toBeGreaterThan(CORPUS_FLOOR);
		// NO floor on the offender set. `scanned.size > 20` was left here in an
		// earlier pass and is the same backwards ratchet in miniature: the
		// burn-down is meant to take the offenders to zero, and this gate would
		// go red on that success. A walker that degrades PARTIALLY is caught by
		// the banking test below, which requires the count to EQUAL the banked
		// number — 165 collapsing to 30 fails there, shrink-only or not.

		// What IS asserted about the sites: every one is REAL. Each names a file
		// that exists and a line that still holds the text it reports, so a census
		// that invented a row, or drifted by a line after an edit, is red here.
		// An empty suite asserts nothing in this loop and that is correct — the
		// corpus floor above is what proves the walk happened.
		for (const site of sites) {
			const line = readFileSync(join(REPO_ROOT, site.file), 'utf8').split('\n')[site.line - 1];
			expect(line?.trim(), `${site.file}:${site.line} is not where the census says`).toBe(
				site.text,
			);
		}
	});

	test('silent early returns may only SHRINK', () => {
		expect(
			sites.length,
			`${sites.length} test bodies return before asserting anything (budget ` +
				`${allowed.silent_returns}). Bun counts each as a PASS. Use test.skip with the ` +
				'reason in the test NAME so the runner says what did not run — never a bare ' +
				'`return`. The budget only falls.',
		).toBeLessThanOrEqual(allowed.silent_returns);
	});

	test('unfloored emptiness assertions may only SHRINK', () => {
		expect(
			emptiness.length,
			`${emptiness.length} toEqual([]) verdicts have no floor on THEIR census (budget ` +
				`${allowed.unfloored_emptiness}). Such a verdict passes when the census that fed ` +
				'it read NOTHING. Add a floor (expect(scanned.length).toBeGreaterThan(N)) and, ' +
				'better, a planted-offender positive control.',
		).toBeLessThanOrEqual(allowed.unfloored_emptiness);
	});

	test('the budget is banked when it falls', () => {
		// A budget left far above reality stops being a ratchet: it silently
		// re-admits everything already paid off. Bank progress in the same commit.
		const slackReturns = allowed.silent_returns - sites.length;
		const slackEmptiness = allowed.unfloored_emptiness - emptiness.length;
		expect(
			slackReturns,
			`The budget allows ${allowed.silent_returns} silent returns but there are ` +
				`${sites.length}. Lower it — regenerate with scripts/gate_vacuity_budget.ts --update.`,
		).toBeLessThanOrEqual(0);
		expect(slackEmptiness, 'Lower the unfloored-emptiness budget too.').toBeLessThanOrEqual(0);
	});

	test('the oracle canary tells the truth about what it did NOT verify', () => {
		// GATE-32. FIXTURE_EXEMPT_GATES is legitimately EMPTY — those 23 live-only
		// gates RETIRED with the PHP oracle. The defect is different and the first
		// draft of this test got it wrong: four parity files still hold blocks
		// gated on hasLivePhpOracle(), which is false FOREVER (ORACLE_MODE defaults
		// to fixtures and a re-harvest is impossible by definition). They are in
		// the tree, counted as passing files, and verify nothing. The canary — the
		// one gate whose entire job is to say what a run does not verify — could
		// not see them, because the only list it consulted was the empty one.
		const canary = readFileSync(join(REPO_ROOT, 'test/parity/oracle_canary.test.ts'), 'utf8');
		expect(
			canary,
			'oracle_canary must census the permanently-unreachable parity gates FROM THE TREE ' +
				'and say so out loud. A canary that reports zero skips is not a canary.',
		).toContain('permanentlyUnreachableParityGates');
		expect(canary, 'the census must be derived, not a hand-kept list').toMatch(
			/scanSync|readdirSync/,
		);
	});
});

/**
 * P3-14 — a floor counts only for the verdicts whose census it reaches. Each plant is a
 * small test file; `floored` is what emptiness_binding must say about its ONE verdict.
 */
interface BindingPlant {
	name: string;
	source: string;
	floored: boolean;
}

const BINDING_PLANTS: BindingPlant[] = [
	{
		name: 'a floor on ANOTHER census excuses nothing (the P3-14 defect)',
		source:
			'const files = listFiles(); const keys = readKeys();\n' +
			'expect(files.length).toBeGreaterThan(10);\n' +
			'expect(keys.filter((k) => k.bad)).toEqual([]);',
		floored: false,
	},
	{
		name: 'a floor on the SAME census, through a derived local, binds',
		source:
			'const files = listFiles();\nconst bad = files.filter((f) => f.bad);\n' +
			'expect(files.length).toBeGreaterThan(10);\nexpect(bad).toEqual([]);',
		floored: true,
	},
	{
		name: 'a census filled in a for…of loop binds to the floor on the loop source',
		source:
			'const offenders = [];\nfor (const file of listFiles()) { if (file.bad) offenders.push(file.name); }\n' +
			'expect(listFiles()).toHaveLength(3);\nexpect(offenders).toEqual([]);',
		floored: true,
	},
	{
		name: 'an awaited positive control on the same helper binds',
		source:
			"expect(await recordsWithKey('A')).toHaveLength(1);\nexpect(await recordsWithKey('B')).toEqual([]);",
		floored: true,
	},
	{
		name: 'a shared ARGUMENT is not a shared census (REPO_ROOT floors nothing)',
		source:
			"const ROOT = join(here, '..');\nexpect(walkA(ROOT).length).toBeGreaterThan(5);\n" +
			'expect(walkB(ROOT)).toEqual([]);',
		floored: false,
	},
	{
		name: 'a non-empty literal comparison is a positive control',
		source: "expect(census('ok')).toEqual(['ok']);\nexpect(census('bad')).toEqual([]);",
		floored: true,
	},
	{
		name: 'a floor through an arrow helper reaches the census it filters',
		source:
			'const hits = () => mock.requests.filter((r) => r.ok);\nexpect(hits()).toHaveLength(1);\n' +
			'expect(mock.requests.filter((r) => r.bad)).toEqual([]);',
		floored: true,
	},
	{
		name: 'an equality to a non-array value is no floor',
		source: "expect(census('a').length).toBe(before);\nexpect(census('b')).toEqual([]);",
		floored: false,
	},
	{
		name: 'a namespace census binds only to the same member',
		source:
			'expect(fs.readdirSync(a).length).toBeGreaterThan(0);\nexpect(fs.statSync(b).bad).toEqual([]);',
		floored: false,
	},
	{
		name: 'an imported call made per element inside a callback is not the census',
		source: [
			"const src = readFileSync(P, 'utf8');",
			'expect(src.length).toBeGreaterThan(0);',
			"const files = [...new Glob('**/*.ts').scanSync(root)];",
			"const offenders = files.filter((f) => /bad/.test(readFileSync(f, 'utf8')));",
			'expect(offenders).toEqual([]);',
		].join('\n'),
		floored: false,
	},
	{
		name: 'the same imported call floors itself',
		source:
			'expect(listTools().length).toBeGreaterThan(0);\nexpect(listTools().filter((t) => t.bad)).toEqual([]);',
		floored: true,
	},
	{
		name: "a callback's parameter is not the loop variable it shares a name with",
		source: [
			'const found = [];',
			'for (const f of listA()) found.push(f);',
			'expect(found.length).toBeGreaterThan(0);',
			'expect(readB().filter((f) => f.bad)).toEqual([]);',
		].join('\n'),
		floored: false,
	},
	{
		name: '>= 0 is no floor (it holds for an empty census)',
		source:
			'expect(keys.length).toBeGreaterThanOrEqual(0);\nexpect(keys.filter((k) => k.bad)).toEqual([]);',
		floored: false,
	},
	{
		name: '> -1 is no floor',
		source:
			'expect(keys.length).toBeGreaterThan(-1);\nexpect(keys.filter((k) => k.bad)).toEqual([]);',
		floored: false,
	},
	{
		name: '>= 1 is a floor',
		source:
			'expect(keys.length).toBeGreaterThanOrEqual(1);\nexpect(keys.filter((k) => k.bad)).toEqual([]);',
		floored: true,
	},
	...['toHaveLength(0)', 'toStrictEqual([])', 'toEqual(new Set())'].map((spelling) => ({
		name: `${spelling} is the same verdict (a respelling is not a fix)`,
		source: `const offenders = scan();\nexpect(offenders).${spelling};`,
		floored: false,
	})),
	{
		name: 'length toBe(0) is the same verdict',
		source: 'const offenders = scan();\nexpect(offenders.length).toBe(0);',
		floored: false,
	},
	...[
		'expect(offenders.size).toBe(0);',
		'expect(offenders.length).toEqual(0);',
		'expect(offenders).toBeEmpty();',
		'expect(offenders).toEqual({});',
		'await expect(offenders).resolves.toHaveLength(0);',
		'await expect(offenders).rejects.toEqual([]);',
		"expect(offenders.join('\\n')).toBe('');",
		'expect(offenders.some((f) => f.bad)).toBe(false);',
		'expect(offenders.every((f) => f.ok)).toBe(true);',
		'expect(offenders.length === 0).toBe(true);',
	].map((verdict) => ({
		name: `${verdict} is the same verdict`,
		source: `const offenders = scan();\n${verdict}`,
		floored: false,
	})),
	{
		name: 'the same I/O primitive over ANOTHER file is another census',
		source:
			"import { readdirSync, readFileSync } from 'node:fs';\n" +
			"const a = readFileSync(A, 'utf8');\nexpect(a.length).toBeGreaterThan(0);\n" +
			"expect(readFileSync(B, 'utf8').match(/bad/g) ?? []).toEqual([]);",
		floored: false,
	},
	{
		name: 'a directory walk is not floored by a floor on another directory',
		source:
			"import { readdirSync, readFileSync } from 'node:fs';\n" +
			'expect(readdirSync(dirA).length).toBeGreaterThan(0);\nexpect(readdirSync(dirB).filter((f) => f.bad)).toEqual([]);',
		floored: false,
	},
	{
		name: 'the same walk over the same argument binds',
		source:
			"import { readdirSync, readFileSync } from 'node:fs';\n" +
			'expect(readdirSync(dir).length).toBeGreaterThan(0);\nexpect(readdirSync(dir).filter((f) => f.bad)).toEqual([]);',
		floored: true,
	},
	{
		name: 'toContain on one source file does not floor a walk of a tree',
		source: [
			"import { readdirSync, readFileSync } from 'node:fs';",
			"const statusSrc = readFileSync(fileA, 'utf8');",
			"expect(statusSrc).toContain('x');",
			'const offenders = [];',
			"for (const rel of readdirSync(client, { recursive: true })) if (readFileSync(join(client, rel), 'utf8').includes('bad')) offenders.push(rel);",
			'expect(offenders).toEqual([]);',
		].join('\n'),
		floored: false,
	},
	{
		name: 'a world read through `Bun` is keyed by its argument too',
		source:
			'expect(await Bun.file(A).text()).toContain("x");\nexpect((await Bun.file(B).text()).match(/bad/g) ?? []).toEqual([]);',
		floored: false,
	},
	{
		name: 'a positive control over the same CODE helper, other argument, still floors',
		source:
			'expect(identityVerdict(broken).problems.length).toBeGreaterThan(0);\nexpect(identityVerdict(base).problems).toEqual([]);',
		floored: true,
	},
	{
		name: 'a namespace READ binds only to its own member',
		source:
			'expect(fixtures.items.length).toBeGreaterThan(0);\nexpect(fixtures.other.filter((x) => x.bad)).toEqual([]);',
		floored: false,
	},
	{
		name: 'a namespace member read does not floor a call on the namespace',
		source:
			'expect(registry.MODELS.length).toBeGreaterThan(0);\nexpect(registry.orphans()).toEqual([]);',
		floored: false,
	},
	{
		name: 'a deep call chain is keyed by its whole callee',
		source:
			'expect(fs.promises.listA().length).toBeGreaterThan(0);\nexpect(fs.promises.listB()).toEqual([]);',
		floored: false,
	},
];

const WORLD_PLANTS: readonly BindingPlant[] = [
	{
		name: 'a floor over the inner world read reaches a verdict on its chained result',
		source:
			"import { execSync } from 'node:child_process';\n" +
			'expect(execSync(cmd).length).toBeGreaterThan(0);\nexpect(execSync(cmd).toString().match(/bad/g) ?? []).toEqual([]);',
		floored: true,
	},
	{
		name: 'Bun.file over the same path: a size floor reaches its text verdict',
		source:
			'expect(Bun.file(p).size).toBeGreaterThan(0);\nexpect((await Bun.file(p).text()).match(/bad/g) ?? []).toEqual([]);',
		floored: true,
	},
	{
		name: 'a Glob held in a local is still keyed per root',
		source:
			"import { Glob } from 'bun';\nconst glob = new Glob('**/*.ts');\n" +
			'expect([...glob.scanSync(dirA)].length).toBeGreaterThan(0);\n' +
			'expect([...glob.scanSync(dirB)].filter((f) => f.bad)).toEqual([]);',
		floored: false,
	},
	{
		name: 'a Glob held in a local, the same root: binds',
		source:
			"import { Glob } from 'bun';\nconst glob = new Glob('**/*.ts');\n" +
			'expect([...glob.scanSync(dirA)].length).toBeGreaterThan(0);\n' +
			'expect([...glob.scanSync(dirA)].filter((f) => f.bad)).toEqual([]);',
		floored: true,
	},
	{
		name: 'fetch over another URL is another census',
		source:
			'expect((await (await fetch(A)).json()).length).toBeGreaterThan(0);\nexpect(await (await fetch(B)).json()).toEqual([]);',
		floored: false,
	},
	{
		name: 'a child process over another command is another census',
		source:
			"import { execSync } from 'node:child_process';\n" +
			"expect(execSync(cmdA).toString()).toContain('x');\nexpect(execSync(cmdB).toString().match(/bad/g) ?? []).toEqual([]);",
		floored: false,
	},
	{
		name: 'fs/promises over another directory is another census',
		source:
			"import { readdir } from 'node:fs/promises';\n" +
			'expect((await readdir(dirA)).length).toBeGreaterThan(0);\nexpect(await readdir(dirB)).toEqual([]);',
		floored: false,
	},
	{
		name: 'a Bun Glob walk is keyed by its root, not only its pattern',
		source:
			"import { Glob } from 'bun';\n" +
			"expect([...new Glob('**/*.ts').scanSync(dirA)].length).toBeGreaterThan(0);\n" +
			"expect([...new Glob('**/*.ts').scanSync(dirB)].filter((f) => f.bad)).toEqual([]);",
		floored: false,
	},
	{
		name: 'the same Glob walk over the same root binds',
		source:
			"import { Glob } from 'bun';\n" +
			"expect([...new Glob('**/*.ts').scanSync(dir)].length).toBeGreaterThan(0);\n" +
			"expect([...new Glob('**/*.ts').scanSync(dir)].filter((f) => f.bad)).toEqual([]);",
		floored: true,
	},
	...[
		'expect(offenders).toBeDefined();',
		'expect(offenders).toBeTruthy();',
		'expect(offenders).not.toBeNull();',
		'expect(Array.isArray(offenders)).toBe(true);',
	].map((vacuous) => ({
		name: `${vacuous} is no floor (it holds for an empty census)`,
		source: `const offenders = scan();\n${vacuous}\nexpect(offenders).toEqual([]);`,
		floored: false,
	})),
];

describe('P3-14: negated and promise-modified matchers', () => {
	for (const notAVerdict of [
		'expect(offenders).not.toEqual([]);',
		'await expect(offenders).resolves.not.toHaveLength(0);',
		'expect(offenders.some((f) => f.bad)).toBe(true);',
	]) {
		test(`${notAVerdict} is not an emptiness verdict`, () => {
			expect(
				emptinessVerdicts('plant.test.ts', `const offenders = scan();\n${notAVerdict}`),
			).toHaveLength(0);
		});
	}
	test('a positive control: the same census with a plain verdict is one verdict', () => {
		expect(
			emptinessVerdicts(
				'plant.test.ts',
				'const offenders = scan();\nexpect(offenders).toEqual([]);',
			),
		).toHaveLength(1);
	});
});

describe('P3-14: a floor counts only for the census it reaches (planted)', () => {
	for (const plant of [...BINDING_PLANTS, ...WORLD_PLANTS]) {
		test(plant.name, () => {
			const verdicts = emptinessVerdicts('plant.test.ts', plant.source);
			expect(verdicts).toHaveLength(1);
			expect(verdicts[0]?.floored).toBe(plant.floored);
		});
	}
});

describe('the budget moves only by a fall, or by a reasoned, code-pinned recensus', () => {
	const at = { measured: 'a', silent_returns: 5, unfloored_emptiness: 5, census: 'old' };
	const up = { silent_returns: 5, unfloored_emptiness: 9 };
	const down = { silent_returns: 5, unfloored_emptiness: 2 };
	/** The base proof: the tree before the change, measured under the NEW rules. */
	const baseUp = { commit: 'b'.repeat(40), ...up };
	const baseDown = { commit: 'b'.repeat(40), ...down };
	const pinned = [
		{ measured: '2026-12-20', ...up, census: 'new', base: baseUp },
		{ measured: '2026-12-20', ...down, census: 'new', base: baseDown },
	];
	const reason = 'the census now binds each floor to the census it actually reads, not its file';
	const move = (
		counts: typeof up,
		argv: string[],
		census = 'new',
		measured = '2026-12-20',
		base: typeof baseUp | null = counts === up ? baseUp : baseDown,
	) => raiseLedger(at, counts, census, argv, measured, pinned, base);
	test('growth under the SAME rules is refused, whatever flag or reason comes with it', () => {
		expect(move(up, ['--allow-regression', '--reason', reason], 'old')).toEqual({
			refused: expect.stringMatching(/SAME census rules/),
		});
	});
	test('growth under new rules needs --allow-regression', () => {
		expect(move(up, ['--reason', reason])).toEqual({
			refused: expect.stringMatching(/needs --allow-regression/),
		});
	});
	test(`a reason under ${RAISE_REASON_MIN_WORDS} words is refused (the shared ledgered-growth floor)`, () => {
		expect(RAISE_REASON_MIN_WORDS).toBe(12);
		const thin = 'census binds floors per verdict now, fine';
		expect(move(up, ['--allow-regression', '--reason', thin])).toEqual({
			refused: expect.stringMatching(/needs --reason/),
		});
		expect(move(up, ['--reason', '--allow-regression'])).toEqual({
			refused: expect.stringMatching(/needs --allow-regression|needs --reason/),
		});
	});
	test('a FALL under new rules is a recensus too: no reason, refused (a weaker census is not burn-down)', () => {
		expect(move(down, [])).toEqual({ refused: expect.stringMatching(/needs --reason/) });
	});
	test('a recensus with no base proof is refused (--base <sha>)', () => {
		expect(move(up, ['--allow-regression', '--reason', reason], 'new', '2026-12-20', null)).toEqual(
			{
				refused: expect.stringMatching(/names no base commit/),
			},
		);
	});
	test('a recensus measuring MORE than its base tree under the new rules is new debt: refused', () => {
		expect(
			move(up, ['--allow-regression', '--reason', reason], 'new', '2026-12-20', baseDown),
		).toEqual({
			refused: expect.stringMatching(/MORE than its base tree/),
		});
	});
	test('a recensus pinned under OTHER rules (census) is refused — the pin names the rules', () => {
		expect(move(up, ['--allow-regression', '--reason', reason], 'other')).toEqual({
			refused: expect.stringMatching(/pin this recensus/),
		});
	});
	test('a recensus not pinned in VACUITY_RECENSUS is refused, naming the pin to add', () => {
		expect(move(up, ['--allow-regression', '--reason', reason], 'new', '2026-12-21')).toEqual({
			refused: expect.stringMatching(/pin this recensus in VACUITY_RECENSUS/),
		});
	});
	test('a reasoned, pinned recensus becomes one line with counts, census and reason', () => {
		const line = { measured: '2026-12-20', ...up, census: 'new', reason, base: baseUp };
		expect(move(up, ['--allow-regression', '--reason', reason])).toEqual({ lines: [line] });
		expect(move(up, ['--allow-regression', `--reason=${reason}`])).toEqual({ lines: [line] });
		expect(move(down, ['--reason', reason])).toEqual({
			lines: [{ ...line, ...down, base: baseDown }],
		});
	});
	test('a fall under the same rules appends a bare line; nothing changed appends nothing', () => {
		expect(raiseLedger(at, down, 'old', [], 'd', pinned)).toEqual({
			lines: [{ measured: 'd', ...down, census: 'old' }],
		});
		expect(raiseLedger(at, at, 'old', [], 'd', pinned)).toEqual({ lines: [] });
	});
});

describe('the census fingerprint is the census rules (P3-14 review)', () => {
	const scratch: string[] = [];
	afterAll(() => {
		for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
	});
	test('the census files are derived: the entry and every repo module it imports', () => {
		const files = censusFiles();
		expect(files).toContain(CENSUS_ENTRY);
		expect(files).toContain('scripts/lib/emptiness_binding.ts');
		expect(files).toContain('test/helpers/ast_walk.ts');
		expect(files).toContain('scripts/lib/census_parse.ts');
		// The shared door census is NOT a census rule: editing it never forces a recensus.
		expect(files).not.toContain('test/helpers/door_census.ts');
	});
	test('one byte of ANY census file moves the fingerprint; an untouched copy does not', () => {
		const root = mkdtempSync(join(tmpdir(), 'vacuity-census-'));
		scratch.push(root);
		const files = censusFiles();
		for (const file of [...files, PARSER_MANIFEST]) {
			mkdirSync(join(root, dirname(file)), { recursive: true });
			copyFileSync(join(REPO_ROOT, file), join(root, file));
		}
		const untouched = censusFingerprint(root);
		expect(untouched).toMatch(/^[0-9a-f]{16}$/);
		expect(untouched).toBe(censusFingerprint());
		for (const file of files) {
			const original = readFileSync(join(root, file), 'utf8');
			writeFileSync(join(root, file), `${original} `);
			expect(censusFingerprint(root), file).not.toBe(untouched);
			writeFileSync(join(root, file), original);
		}
		expect(censusFingerprint(root)).toBe(untouched);
	});
	test('the parser version is a census rule: bumping it moves the fingerprint', () => {
		const root = mkdtempSync(join(tmpdir(), 'vacuity-parser-'));
		scratch.push(root);
		for (const file of [...censusFiles(), PARSER_MANIFEST]) {
			mkdirSync(join(root, dirname(file)), { recursive: true });
			copyFileSync(join(REPO_ROOT, file), join(root, file));
		}
		const untouched = censusFingerprint(root);
		const manifest = JSON.parse(readFileSync(join(root, PARSER_MANIFEST), 'utf8')) as {
			version: string;
		};
		writeFileSync(
			join(root, PARSER_MANIFEST),
			JSON.stringify({ ...manifest, version: `${manifest.version}-bumped` }),
		);
		expect(censusFingerprint(root)).not.toBe(untouched);
		writeFileSync(join(root, PARSER_MANIFEST), JSON.stringify(manifest));
		expect(censusFingerprint(root)).toBe(untouched);
	});
});

describe('each recensus PROVES no new debt: its base tree re-measures under the rules on disk', () => {
	const committed = readBudget() as BudgetFile;
	const live = censusFingerprint();
	const proven = committed.ledger.filter((line) => line.base !== undefined && line.census === live);
	test('the committed ledger carries a base proof under the rules on disk (anti-vacuity)', () => {
		expect(proven.length).toBeGreaterThan(0);
	});
	for (const line of proven) {
		test(`${line.measured}: base ${line.base?.commit.slice(0, 12)} measures what the line says`, () => {
			const measured = measureCommit(line.base?.commit ?? '');
			if (measured === null) {
				// Only a shallow clone may lack the base; a full clone that cannot reach it is red.
				const shallow = Bun.spawnSync(['git', 'rev-parse', '--is-shallow-repository'], {
					cwd: REPO_ROOT,
				});
				expect(shallow.stdout.toString().trim()).toBe('true');
				return;
			}
			expect(measured).toEqual(line.base as BaseMeasure);
		}, 120_000);
	}
});

describe('the COMMITTED budget explains itself (its ledger is read, not just written)', () => {
	const reason = 'the census now binds each floor to the census it actually reads, not its file';
	const committed = readBudget();
	test('the committed budget is present, its history sound, and measured by the census on disk', () => {
		expect(committed).not.toBeNull();
		expect(budgetLedgerProblems(committed as BudgetFile, censusFingerprint())).toEqual([]);
		expect((committed as BudgetFile).ledger.length).toBeGreaterThan(1);
	});
	const birth = { ...VACUITY_BIRTH };
	const base = { commit: 'b'.repeat(40), silent_returns: 148, unfloored_emptiness: 500 };
	const recensus = {
		...birth,
		measured: '2026-12-21',
		unfloored_emptiness: 500,
		census: 'c1',
		reason,
		base,
	};
	const pinned = [
		{ measured: '2026-12-21', silent_returns: 148, unfloored_emptiness: 500, census: 'c1', base },
	];
	const budgetOf = (ledger: BudgetLedgerLine[]): BudgetFile => {
		const last = ledger.at(-1) as BudgetLedgerLine;
		return {
			silent_returns: last.silent_returns,
			unfloored_emptiness: last.unfloored_emptiness,
			measured: last.measured,
			ledger,
		};
	};
	const problems = (ledger: BudgetLedgerLine[], live: string | null = null): string =>
		budgetLedgerProblems(budgetOf(ledger), live, pinned).join('\n');
	test('a hand-raised count with no ledger line is red', () => {
		const budget = { ...budgetOf([birth, recensus]), unfloored_emptiness: 501 };
		expect(budgetLedgerProblems(budget, null, pinned).join('\n')).toMatch(
			/not its ledger's last line/,
		);
	});
	test('a recensus line without a 12-word reason is red', () => {
		expect(problems([birth, { ...recensus, reason: 'tbd' }])).toMatch(/census rules changed/);
	});
	test('growth under the same census as its predecessor is red', () => {
		const grown = { ...recensus, measured: '2026-12-22', unfloored_emptiness: 510, reason };
		expect(problems([birth, recensus, grown])).toMatch(/SAME census rules/);
	});
	test('an existing recensus line REWRITTEN to another count is red (recensus is pinned in code)', () => {
		expect(problems([birth, { ...recensus, unfloored_emptiness: 560 }])).toMatch(/pinned in code/);
	});
	test('a hand-ADDED or DROPPED recensus line is red — a fall under new rules included', () => {
		const weaker = { ...recensus, measured: '2026-12-22', unfloored_emptiness: 300, census: 'c2' };
		expect(problems([birth, recensus, weaker])).toMatch(/pinned in code/);
		expect(problems([birth])).toMatch(/pinned in code/);
	});
	test('a recensus line whose census was rewritten (counts kept) is red — the pin names the rules', () => {
		expect(problems([birth, { ...recensus, census: 'c2' }], 'c2')).toMatch(/pinned in code/);
	});
	test('a recensus line without a base proof, or measuring more than its base, is red', () => {
		const { base: _dropped, ...unproven } = recensus;
		expect(problems([birth, unproven])).toMatch(/names no base commit/);
		const debt = { ...recensus, base: { ...base, unfloored_emptiness: 400 } };
		expect(problems([birth, debt])).toMatch(/MORE than its base tree/);
	});
	test('a history that does not begin at the birth pinned in code is red', () => {
		expect(problems([{ ...birth, unfloored_emptiness: 999 }, recensus])).toMatch(/ledger\[0\]/);
	});
	test('a last line measured by other census rules than those on disk is red', () => {
		expect(problems([birth, recensus], 'c9')).toMatch(/census rules on disk/);
	});
	test('a reasoned, pinned recensus and a bare fall under the same rules are sound', () => {
		const fell = {
			...recensus,
			measured: '2026-12-22',
			unfloored_emptiness: 400,
			reason: undefined,
		};
		expect(problems([birth, recensus, fell], 'c1')).toBe('');
	});
});

describe('P3-17: a corrupt budget is refused, never read as absent', () => {
	const dir = mkdtempSync(join(tmpdir(), 'vacuity-budget-'));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	const plant = (name: string, body: string): string => {
		const path = join(dir, name);
		writeFileSync(path, body);
		return path;
	};
	test('absent is null', () => {
		expect(readBudget(join(dir, 'absent.json'))).toBeNull();
	});
	test('truncated JSON is CORRUPT', () => {
		expect(() => readBudget(plant('cut.json', '{"silent_returns": 1'))).toThrow(
			/CORRUPT \(not valid JSON/,
		);
	});
	test('a budget missing a count is CORRUPT (a missing key would read as "no growth")', () => {
		const missing = { silent_returns: 1, measured: '2026-12-18', ledger: [{ ...VACUITY_BIRTH }] };
		expect(() => readBudget(plant('missing.json', JSON.stringify(missing)))).toThrow(
			/CORRUPT \(malformed/,
		);
	});
	test('a valid budget reads', () => {
		const valid = { ...VACUITY_BIRTH, ledger: [{ ...VACUITY_BIRTH }] };
		expect(readBudget(plant('valid.json', JSON.stringify(valid)))?.unfloored_emptiness).toBe(
			VACUITY_BIRTH.unfloored_emptiness,
		);
	});
});
