/**
 * TRIPWIRE — biome's own FILE SCOPE is a decision, and every decision in it is
 * written down (P1-17 / GATE-44).
 *
 * `bun run lint` is `biome check .`, and the linter only sees what
 * `biome.jsonc`'s `files.includes` lets it see. Nothing in this repo guarded
 * that list: `ci_workflow_tripwire` guards the TRIPWIRES array, so a new
 * `!**​/some_tree` was invisible to every mechanical check — the one edit that
 * can silently retire a whole subsystem from static analysis while lint stays
 * green.
 *
 * It had already happened. `!**​/client` excluded the tree AGENTS.md calls "the
 * PRIMARY, TS-OWNED client source" — ~315k lines, 1765 biome errors, including
 * the 157 a11y/noSvgWithoutTitle and the noAsyncPromiseExecutor hits that other
 * findings in this audit name by rule id. The file is JSONC precisely so rule
 * decisions can carry their justification inline, and two of the twenty-four
 * exclusions did.
 *
 * THE RULE. Every `!` entry carries an inline reason, and the browser trees are
 * not merely excluded and forgotten — they are measured by a shrink-only budget
 * (scripts/lint_browser_budget.ts), which this file pins as still armed.
 */

import { describe, expect, test } from 'bun:test';
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { shippableFiles } from '../../scripts/lib/production_corpus.ts';
import {
	BROWSER_EXCLUSIONS,
	materializeScopeConfig,
	parseBiomeSummary,
	readBudget,
} from '../../scripts/lint_browser_budget.ts';
import { daemonPackages } from '../helpers/daemon_package_corpus.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const CONFIG = join(REPO_ROOT, 'biome.jsonc');
const BIOME = join(REPO_ROOT, 'node_modules', '.bin', 'biome');
/**
 * The .gitignore files that can reach `directory`: the root's and each ancestor's —
 * git applies no other, so these are biome's whole ignore input the day
 * `vcs.useIgnoreFile` is on. A path computation, not a walk.
 */
function ignoreFilesFor(directory: string, sourceRoot: string = REPO_ROOT): string[] {
	const parts = directory.split('/');
	const candidates = [...parts.keys(), parts.length].map((depth) =>
		join(...parts.slice(0, depth), '.gitignore'),
	);
	return candidates.filter((relative) => existsSync(join(sourceRoot, relative)));
}

/**
 * Every file name biome 2.6.9 reads as a NESTED configuration (RCY-417). Measured
 * 2026-12-11, one scratch tree per name: a `{"root": false, "linter": {"enabled":
 * false}}` under that name in src/core/security — or in an ancestor (src/) — made
 * `biome lint` answer "Checked 0 files" for a probe beside it; under
 * `src/core/security/.config/biome.json[c]` it did not (still 2 errors) — a
 * `.config/` file rules only the `.config/` directory, which the census still names.
 */
const BIOME_CONFIG_NAMES = ['biome.json', 'biome.jsonc', '.biome.json', '.biome.jsonc'] as const;

/** The root configuration — the one file biome reads that is NOT a nested config. */
const ROOT_CONFIG = 'biome.jsonc';

/**
 * The NESTED biome configs that can reach `directory`: one in each ancestor below
 * the root, and in the directory itself — biome applies a nested config to every
 * file under it, so these are the rest of biome's config input for a probe there.
 * The root's is excluded: the mirror's root config is the one the caller hands
 * isLinted (the budget probes hand a DERIVED one). A path computation, not a walk.
 */
function configFilesFor(directory: string, sourceRoot: string = REPO_ROOT): string[] {
	const parts = directory.split('/');
	const candidates = [...parts.keys()].flatMap((index) =>
		BIOME_CONFIG_NAMES.map((name) => join(...parts.slice(0, index + 1), name)),
	);
	return candidates.filter((relative) => existsSync(join(sourceRoot, relative)));
}

/**
 * The NESTED biome configs this tree ships, each with WHY it may change biome's
 * scope or rules under its directory — EXACT and SHRINK-ONLY (RCY-417). A nested
 * `{"root": false, "linter": {"enabled": false}}` is a FIFTH door out of static
 * analysis that moves no `!` pattern, no override and no .gitignore line: `bun run
 * lint` silences the tree beneath it and stays green. Measured empty 2026-12-11
 * (`git ls-files` names biome.jsonc only). The census reads shippableFiles() —
 * tracked plus untracked-not-ignored, so a new config is red before its `git add`
 * (what `bun run lint` in this checkout already obeys). Adding one is a decision: name it here
 * with its reason, in the same commit; removing one deletes its entry.
 */
const NESTED_BIOME_CONFIGS: Readonly<Record<string, string>> = {};

/** The biome config files among `files` that are not the root's, sorted — the census. */
function nestedBiomeConfigs(files: readonly string[]): string[] {
	return files
		.filter((file) => file !== ROOT_CONFIG)
		.filter((file) => (BIOME_CONFIG_NAMES as readonly string[]).includes(basename(file)))
		.sort();
}

/**
 * The closed census of what biome does not read. Grouped as biome.jsonc groups
 * them, so the two lists read the same way.
 */
const EXPECTED_EXCLUSIONS = [
	// Not ours, not edited here.
	'!**/node_modules',
	'!**/vendor',
	// Tooling and editor state.
	'!**/.agents',
	'!**/.claude',
	'!**/.vscode',
	'!**/.venv',
	// Generated output and prose.
	'!**/docs_site',
	// Local-only, gitignored, never on a clone.
	'!**/audits',
	'!**/.cache',
	'!**/dev',
	'!**/dev_tools',
	'!**/rewrite',
	'!**/.superpowers',
	'!**/.test-tmp',
	// `.tmp_*` developer scratch (gitignored, never on a clone).
	'!**/.tmp_*',
	'!**/docs',
	// Frozen fixture bytes — reformatting one is a wire-contract edit.
	'!**/test/parity/fixtures/**/*.response.json',
	'!**/test/parity/fixtures/oracle_harvest',
	'!**/src/core/components/**/*/samples/**/*.json',
	'!**/.claude_migration_component_alias_preimage.json',
	'!**/test/fixtures/builder_shallow_snapshot.json',
	// Install seed data and generated registries.
	'!**/install/import',
	'!**/tools/**/*/register.json',
	// Static assets with no JS/TS in them.
	'!**/tools/**/*/css',
	'!**/tools/**/*/img',
	// The client suite's scratch tools (never shipped): the same built css as a tools/ sheet.
	'!**/test/client/fixtures/tool_*/css',
	// The publication daemons — excluded from lint, but carried by the shrink-only
	// per-package budget below (PUBLICATION_BUDGETS).
	'!**/publication/site_builder',
	'!**/publication/host_agent',
	'!**/publication/server_api/v2',
	// The legacy PHP v1 Publication API and its vendored swagger-ui bundle.
	'!**/publication/server_api/v1',
	// The browser trees — excluded from lint, but carried by the shrink-only
	// budget in scripts/lint_browser_budget.ts.
	'!**/client',
	'!**/tools/**/*/js',
	// Generated data over biome's 1 MiB cap (these two already carried their
	// reason before this gate existed).
	'!**/src/core/test_data/test_tld_ontology.json',
	'!**/src/core/test_data/test_corpus/**/*.json',
] as const;

interface Exclusion {
	pattern: string;
	line: number;
	reasoned: boolean;
}

/**
 * Every `!`-prefixed entry, with whether a comment sits directly above it (or
 * above the run of exclusions it belongs to — one reason may cover a group, the
 * way the generated-data pair is already written).
 */
function exclusions(): Exclusion[] {
	const lines = readFileSync(CONFIG, 'utf8').split('\n');
	const found: Exclusion[] = [];
	let reasonedSinceComment = false;
	for (const [index, raw] of lines.entries()) {
		const text = raw.trim();
		if (text.startsWith('//')) {
			reasonedSinceComment = true;
			continue;
		}
		// EVERY quoted "!" pattern on the line, not just a line that IS one entry:
		// `"**", "!**/src/core/security",` is valid JSONC that biome honours, and a
		// whole-line regex never sees the second pattern. Measured — that evaded
		// both this test and the closed census below.
		const patterns = text.match(/"![^"]+"/g) ?? [];
		if (patterns.length === 0) {
			// A blank line does NOT end a reason's run (the groups in biome.jsonc are
			// separated by blanks); any other content does.
			if (text !== '') reasonedSinceComment = false;
			continue;
		}
		for (const quoted of patterns) {
			found.push({
				pattern: quoted.slice(1, -1),
				line: index + 1,
				// A reason must be the NEAREST preceding comment with no unrelated
				// content between. One comment may license a contiguous group, which
				// is how biome.jsonc is written.
				reasoned: reasonedSinceComment,
			});
		}
	}
	return found;
}

/**
 * THE TREES THAT MUST ACTUALLY BE LINTED — one representative directory per
 * subsystem `bun run lint` is believed to cover.
 */
const MUST_BE_LINTED = [
	'src/core/security',
	'src/core/db',
	'src/core/api',
	'src/external',
	'src/diffusion',
	'tools/tool_time_machine/server',
	'tools/tool_lang/translators/browser_transformer',
	'tools/tool_transcription/transcribers/browser_whisper',
	'tools/tool_transcription/transcribers/lib',
	'scripts',
	'test/unit',
] as const;

/**
 * Does biome REALLY lint this directory? Writes a file with a violation biome's
 * recommended rules certainly flag, asks biome, removes it.
 *
 * WHY MEASURE INSTEAD OF READING THE CONFIG. Reading `files.includes` checks one
 * of the FOUR independent ways a tree leaves static analysis, and an adversarial
 * review drove a truck through the other three while this gate stayed green:
 *   - narrowing the positive include (`"**"` → `"src"`) retires every other tree;
 *   - an `overrides` entry with `"linter": {"enabled": false}` silences a path
 *     without touching the exclusion list at all;
 *   - `vcs.useIgnoreFile: true` hands biome's scope to .gitignore, where a single
 *     appended line removes a TRACKED tree.
 * None of those moves a `!` pattern. Asking biome what it actually does is the
 * only question with one answer. A FIFTH door (RCY-417): a NESTED biome config
 * (`src/core/security/biome.json`, `"root": false`, linter off) — biome reads it
 * for every file beneath, so the mirror carries every nested config on the
 * probe's path too (configFilesFor), and NESTED_BIOME_CONFIGS censuses the ones
 * off any probed path.
 *
 * `sourceRoot` is where the mirror's ignore and nested-config files are copied
 * FROM — the checkout, or a scratch tree a control plants a config in (never the
 * checkout).
 */
function isLinted(
	directory: string,
	configPath: string = CONFIG,
	sourceRoot: string = REPO_ROOT,
): boolean {
	const dir = join(sourceRoot, directory);
	// A tree that MOVED is not a tree that is linted — say so, rather than dying
	// on an ENOENT that reads like a broken test.
	if (!existsSync(dir)) throw new Error(`${directory} does not exist — fix MUST_BE_LINTED`);
	// THE PROBE NEVER TOUCHES THE CHECKOUT (RC deep audit, W8): biome's scope is
	// path-based and its stdin mode neither names the rule nor honours the excludes
	// (measured 2026-10-21), so the probe must exist on disk — but not in src/, where
	// a tree-walking gate in a concurrent worker (job_lane_census, the hermetic
	// parallel batch) read it mid-delete. It sits at the SAME relative path in a
	// scratch MIRROR of everything biome's scope reads: the config, the .gitignore
	// files that reach the path (`vcs.useIgnoreFile` would hand scope to them), the
	// NESTED biome configs on the path (each rules every file beneath it) and a git
	// root.
	const mirror = mkdtempSync(join(tmpdir(), 'dedalo-lint-scope-'));
	try {
		copyFileSync(configPath, join(mirror, ROOT_CONFIG));
		for (const scopeFile of [
			...ignoreFilesFor(directory, sourceRoot),
			...configFilesFor(directory, sourceRoot),
		]) {
			mkdirSync(dirname(join(mirror, scopeFile)), { recursive: true });
			copyFileSync(join(sourceRoot, scopeFile), join(mirror, scopeFile));
		}
		Bun.spawnSync(['git', 'init', '-q'], { cwd: mirror });
		mkdirSync(join(mirror, directory), { recursive: true });
		const probe = join(mirror, directory, 'zz_lint_scope_probe.ts');
		// `var` (style/noVar) and `debugger` (suspicious/noDebugger) are both
		// recommended-preset rules this repo declares explicitly.
		writeFileSync(probe, 'var zzProbe = 1;\ndebugger;\nexport default zzProbe;\n');
		// The repo's own biome (bunx from the mirror would resolve another one), run BY BUN:
		// node_modules/.bin/biome is a `#!/usr/bin/env node` shim and the CI image has no node —
		// spawned bare it died ENOENT there, every probe read "not linted".
		const run = Bun.spawnSync([process.execPath, BIOME, 'lint', `--config-path=${mirror}`, probe], {
			cwd: mirror,
			stdout: 'pipe',
			stderr: 'pipe',
		});
		// biome exits NON-ZERO when it finds the violation — that is the good case,
		// so the exit code is not the signal; the rule name is.
		const output = run.stdout.toString() + run.stderr.toString();
		return /noVar|noDebugger/.test(output);
	} finally {
		rmSync(mirror, { force: true, recursive: true });
	}
}

describe('lint scope is a written-down decision', () => {
	const all = exclusions();

	test('the parse actually finds the exclusion list (anti-vacuity)', () => {
		// A regex that matched nothing would make every assertion below pass.
		expect(all.length).toBeGreaterThan(15);
		expect(all.map((e) => e.pattern)).toContain('!**/node_modules');
	});

	test('every exclusion carries an inline reason', () => {
		const bare = all.filter((entry) => !entry.reasoned);
		expect(
			bare.map((entry) => `biome.jsonc:${entry.line}  ${entry.pattern}`),
			'An unexplained exclusion is a subsystem silently retired from static analysis. ' +
				'This file is JSONC so the reason can sit right above the pattern — write it: ' +
				'what the tree is, and why biome must not read it.\n  ' +
				bare.map((entry) => `${entry.pattern} (line ${entry.line})`).join('\n  '),
		).toEqual([]);
	});

	test('the exclusion SET is closed — a new one cannot ride an existing reason', () => {
		// The reason-above-the-line rule alone is not enough: a comment licenses the
		// contiguous run beneath it, so a new pattern dropped INTO a reasoned group
		// inherits a justification written about something else. Measured — that is
		// exactly how `"!**/src/core/security"` slipped past the first draft of this
		// file. So the set is frozen here too: excluding a new tree takes an edit in
		// BOTH places, which is the point at which somebody has to justify it.
		expect(
			all.map((entry) => entry.pattern).sort(),
			'The biome exclusion list changed. If a tree genuinely must leave static ' +
				'analysis, write the reason inline in biome.jsonc AND add the pattern here — ' +
				'deliberately, in the same commit. If one was REMOVED, delete it here too.',
		).toEqual([...EXPECTED_EXCLUSIONS].sort());
	});

	test('the browser trees are excluded from lint but NOT from measurement', () => {
		// The exclusion is allowed to stand — a flag day would leave verify red for
		// the length of the burn-down, which is how a gate gets switched off. What
		// is NOT allowed is for it to stand unmeasured.
		const config = readFileSync(CONFIG, 'utf8');
		for (const exclusion of BROWSER_EXCLUSIONS) {
			expect(
				config,
				`${exclusion} is gone from biome.jsonc. If the browser tree is genuinely linted ` +
					'now, DELETE the budget script and this test rather than leaving them ' +
					'measuring an empty scope.',
			).toContain(exclusion);
		}
	});

	test('the budget is real, current, and non-trivial', () => {
		const budget = readBudget();
		// It must actually cover the client tree — a budget over 3 files would pass
		// forever while saying nothing.
		expect(budget.files).toBeGreaterThan(900);
		expect(budget.errors).toBeGreaterThan(0);
		expect(budget.measured).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	});

	test('the summary parser reads biome real output shape', () => {
		// The ratchet is only as good as this parse: a silent 0 would make every
		// future run look like a total win.
		const sample =
			'Checked 1,123 files in 3s. No fixes applied.\n' +
			'Found 2,148 errors.\nFound 6,921 warnings.\n';
		expect(parseBiomeSummary(sample)).toEqual({ files: 1123, errors: 2148, warnings: 6921 });
		// A clean tree prints no "Found …" line at all — that must read as zero,
		// not as a parse failure.
		expect(parseBiomeSummary('Checked 12 files in 1s. No fixes applied.\n')).toEqual({
			files: 12,
			errors: 0,
			warnings: 0,
		});
	});

	test('biome REALLY lints every tree lint is believed to cover', () => {
		// The outcome test. A config-reading gate checks one of four doors; this
		// one asks biome. Slower (a biome run per tree) and worth it: three of the
		// four evasions an adversarial review found leave every `!` pattern intact.
		const dark = MUST_BE_LINTED.filter((directory) => !isLinted(directory));
		expect(
			dark,
			'These trees are NOT actually linted, however biome.jsonc reads. Check for a ' +
				'narrowed positive include, an `overrides` entry disabling the linter, or ' +
				'`vcs.useIgnoreFile` handing scope to .gitignore.\n  ' +
				dark.join('\n  '),
		).toEqual([]);
	});

	test('the probe itself can detect an unlinted tree (anti-vacuity)', () => {
		// If isLinted() returned true unconditionally the test above proves nothing.
		// client/ is EXCLUDED by design, so it must read as not-linted.
		expect(isLinted('client/dedalo/core/common/js')).toBe(false);
	});

	test('the BUDGET config really lints the browser trees it counts', () => {
		// The compensating control needs its own control. The derived config is a
		// COPY of biome.jsonc with two exclusion lines removed — so an `overrides`
		// entry disabling the linter over `**/client/**` is copied in with it. The
		// file count stays ~1123, assertMeasured's floor passes, the error count
		// collapses to nothing, and `--update` (which only refuses a HIGHER number)
		// banks the collapse permanently. A zeroed shrink-only ratchet cannot be
		// un-zeroed. So: prove the budget's own config still LINTS what it counts.
		const configPath = materializeScopeConfig();
		try {
			expect(isLinted('client/dedalo/core/common/js', configPath)).toBe(true);
		} finally {
			rmSync(dirname(configPath), { force: true, recursive: true });
		}
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// NESTED BIOME CONFIGS (RCY-417).
//
// biome 2 reads a `biome.json[c]` / `.biome.json[c]` below the root as a NESTED
// config ruling every file beneath it. `{"root": false, "linter": {"enabled":
// false}}` in src/core/security silences `bun run lint` there; the probe above
// used to mirror only the root config and the .gitignore files, so it never saw
// it and stayed green. Two legs close it: the probe copies every nested config on
// its path (configFilesFor), and a CENSUS names every nested config anywhere —
// the probe only visits the MUST_BE_LINTED representatives, the census covers the
// trees between them.
//
// THE BROWSER BUDGET (scripts/lint_browser_budget.ts) needs no change: its run
// hands biome a config OUTSIDE the checkout (`--config-path=<tmp>`), and biome
// 2.6.9 then reads NO nested config (measured 2026-12-11: a linter-off
// `client/b/biome.json` left client/b's errors counted) — so a nested config cannot
// collapse its count today, and the census below makes any nested config under
// client/ a reviewed decision should that ever change.
// ─────────────────────────────────────────────────────────────────────────────

/** A nested config that turns the linter off beneath it — the RCY-417 evasion. */
const SILENCING_CONFIG = '{ "root": false, "linter": { "enabled": false } }\n';

describe('a nested biome config cannot silence a tree unseen (RCY-417)', () => {
	const shipped = shippableFiles();
	const nested = nestedBiomeConfigs(shipped);

	test('the census reads the real tree (anti-vacuity)', () => {
		// An empty listing would make the census below pass vacuously.
		expect(shipped.length).toBeGreaterThan(1000);
		expect(shipped).toContain(ROOT_CONFIG);
		// …and the census filter recognises every nested spelling, and not the root.
		expect(
			nestedBiomeConfigs([
				ROOT_CONFIG,
				'src/core/security/biome.json',
				'src/biome.jsonc',
				'client/.biome.json',
				'tools/x/.biome.jsonc',
				'src/core/security/.config/biome.json',
				'src/not_biome.json',
			]),
		).toEqual([
			'client/.biome.json',
			'src/biome.jsonc',
			// A config in a `.config/` directory is still a nested config — of that directory.
			'src/core/security/.config/biome.json',
			'src/core/security/biome.json',
			'tools/x/.biome.jsonc',
		]);
	});

	test('every nested biome config is named in NESTED_BIOME_CONFIGS with its reason (exact, shrink-only)', () => {
		expect(
			nested,
			'A nested biome config changes biome scope or rules for the whole tree beneath it — ' +
				'one with "linter": {"enabled": false} retires that tree from `bun run lint` while ' +
				'lint stays green. If it is genuinely needed, add it to NESTED_BIOME_CONFIGS with its ' +
				'reason in the same commit; if one was REMOVED, delete its entry.',
		).toEqual(Object.keys(NESTED_BIOME_CONFIGS).sort());
		for (const [path, reason] of Object.entries(NESTED_BIOME_CONFIGS)) {
			expect(reason.trim().length, `${path}: the reason is empty`).toBeGreaterThan(20);
		}
	});

	test('the probe sees a nested config: one planted on the path darkens the tree', () => {
		// Planted in a SCRATCH source tree, never the checkout: isLinted copies its
		// scope files from `sourceRoot`, so this exercises the same copy the real
		// probe makes. Mutation-checked: drop configFilesFor from the copy and every
		// planted case below reads "linted".
		const plantings = [
			...BIOME_CONFIG_NAMES.map((name) => `src/core/security/${name}`),
			// An ANCESTOR's config rules the tree too.
			'src/biome.json',
		];
		for (const planted of plantings) {
			const source = mkdtempSync(join(tmpdir(), 'dedalo-lint-nested-'));
			try {
				mkdirSync(join(source, 'src', 'core', 'security'), { recursive: true });
				// Control: the scratch tree with no nested config IS linted — else a dark
				// result below would prove nothing about the planted file.
				expect(isLinted('src/core/security', CONFIG, source), `control for ${planted}`).toBe(true);
				writeFileSync(join(source, planted), SILENCING_CONFIG);
				expect(isLinted('src/core/security', CONFIG, source), planted).toBe(false);
			} finally {
				rmSync(source, { force: true, recursive: true });
			}
		}
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// THE PUBLICATION DAEMONS (audit 2026-09-26 W4 residual, 2026-10-21).
//
// `!**/publication` sat in biome.jsonc with the reason "publication/ is read-only
// and gated separately (`bun run test:publication` runs its own tsc + suite)".
// Measured false on both counts: site_builder and host_agent are WRITERS (sites,
// web-server rules, provisioning as root), and their separate gate — the hermetic
// daemon block, `test:sitebuilder`, `hostagent:test` — is tsc + bun test with no
// lint at all. `biome check publication/site_builder` answered "Checked 0 files".
// So ~530 files of first-party TypeScript had NO static analysis while lint was
// green: 350 errors in site_builder, 436 in host_agent, 126 in server_api/v2.
//
// Same remedy as the browser trees, same reason (a flag day would leave lint red
// for the length of the burn-down): each daemon package is excluded from `bun run
// lint` but measured under a SHRINK-ONLY error ceiling with the SAME rule set —
// the budget config is biome.jsonc with exactly the three budget exclusions
// removed, never a second rule list. The package census is DERIVED (every
// directory under publication/ with a package.json and a tsconfig.json —
// test/helpers/daemon_package_corpus.ts), so a
// fourth daemon cannot be born dark: it is either linted by `bun run lint` or
// budgeted here.
// ─────────────────────────────────────────────────────────────────────────────

/** The exclusion lines the publication budget removes (exactly as biome.jsonc spells them). */
const PUBLICATION_BUDGET_EXCLUSIONS = [
	'"!**/publication/site_builder",',
	'"!**/publication/host_agent",',
	'"!**/publication/server_api/v2",',
] as const;

/**
 * Error ceilings per package — SHRINK-ONLY. Measured 2026-12-23.
 * When a burn-down lowers a count by more than PUBLICATION_SLACK, lower the
 * ceiling in the same commit; raising one is never the fix.
 */
const PUBLICATION_BUDGETS: Record<string, number> = {
	'publication/host_agent': 330,
	'publication/server_api/v2': 84,
	'publication/site_builder': 252,
};

/** How far below its ceiling a package may fall before the ceiling must follow. */
const PUBLICATION_SLACK = 20;

/** A budget run that saw fewer files than this did not measure the package. */
const PUBLICATION_MIN_FILES = 40;

/** biome.jsonc minus the publication budget exclusions, outside the repo (see materializeScopeConfig). */
function materializePublicationConfig(): string {
	let scoped = readFileSync(CONFIG, 'utf8');
	for (const exclusion of PUBLICATION_BUDGET_EXCLUSIONS) {
		if (!scoped.includes(exclusion)) {
			throw new Error(
				`biome.jsonc no longer excludes ${exclusion} — if that package is linted for real ` +
					'now, delete its budget here rather than measuring nothing.',
			);
		}
		scoped = scoped.replace(exclusion, '');
	}
	// `scratchDir`, not `dir`: hermetic_parallel_safety_tripwire resolves names file-wide,
	// and a second `dir` (this mkdtemp) would hide isLinted's in-tree probe from its anchor.
	const scratchDir = mkdtempSync(join(tmpdir(), 'dedalo-lint-publication-'));
	const path = join(scratchDir, 'biome.jsonc');
	writeFileSync(path, scoped);
	return path;
}

function measurePackage(pkg: string, configPath: string) {
	const run = Bun.spawnSync(
		['bunx', 'biome', 'check', `--config-path=${configPath}`, '--reporter=summary', pkg],
		{ cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
	);
	return parseBiomeSummary(run.stdout.toString() + run.stderr.toString());
}

describe('the publication daemons are linted, or measured under a shrink-only budget', () => {
	const packages = daemonPackages();

	test('the package census is derived and real (anti-vacuity)', () => {
		expect(packages.length).toBeGreaterThan(2);
		expect(packages).toContain('publication/site_builder');
		expect(packages).toContain('publication/host_agent');
		expect(packages).toContain('publication/server_api/v2');
	});

	test('every daemon package is either linted by `bun run lint` or budgeted', () => {
		const dark = packages.filter(
			(pkg) => PUBLICATION_BUDGETS[pkg] === undefined && !isLinted(`${pkg}/src`),
		);
		expect(
			dark,
			'These daemon packages are read by NO static analysis: excluded from biome.jsonc and ' +
				'not budgeted. Lint them (remove the exclusion and fix), or add a shrink-only ' +
				'ceiling to PUBLICATION_BUDGETS with its exclusion in PUBLICATION_BUDGET_EXCLUSIONS.',
		).toEqual([]);
		// And a budget names a package that exists (a stale ceiling measures nothing),
		// whose exclusion is exactly the one the budget config removes.
		for (const pkg of Object.keys(PUBLICATION_BUDGETS)) {
			expect(packages).toContain(pkg);
			expect(PUBLICATION_BUDGET_EXCLUSIONS as readonly string[]).toContain(`"!**/${pkg}",`);
		}
	});

	test('each budgeted package stays within its ceiling, and the ceiling follows a burn-down', () => {
		const configPath = materializePublicationConfig();
		try {
			for (const [pkg, ceiling] of Object.entries(PUBLICATION_BUDGETS)) {
				const counts = measurePackage(pkg, configPath);
				// A run that measured nothing is an error, never a perfect score.
				expect(counts.files, `${pkg}: biome measured almost nothing`).toBeGreaterThanOrEqual(
					PUBLICATION_MIN_FILES,
				);
				expect(
					counts.errors,
					`${pkg}: ${counts.errors} biome errors > ceiling ${ceiling}. The budget only SHRINKS — ` +
						`fix the new finding (bunx biome check --config-path=<biome.jsonc minus the ` +
						`publication exclusions> ${pkg}).`,
				).toBeLessThanOrEqual(ceiling);
				expect(
					ceiling - counts.errors,
					`${pkg}: ${counts.errors} errors is far below the ceiling ${ceiling} — lower it in PUBLICATION_BUDGETS so the gain is banked.`,
				).toBeLessThan(PUBLICATION_SLACK);
			}
		} finally {
			rmSync(dirname(configPath), { force: true, recursive: true });
		}
	});

	test('the BUDGET config really lints every budgeted package (the control has its own control)', () => {
		const configPath = materializePublicationConfig();
		try {
			for (const pkg of Object.keys(PUBLICATION_BUDGETS)) {
				expect(isLinted(`${pkg}/src`, configPath), pkg).toBe(true);
				// …while `bun run lint` does not (else the budget is a stale double count).
				expect(isLinted(`${pkg}/src`), `${pkg} is linted for real — delete its budget`).toBe(false);
			}
		} finally {
			rmSync(dirname(configPath), { force: true, recursive: true });
		}
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// EVERY SOURCE FILE, NOT EVERY PATTERN (RDA-1324). The checks above ask whether an
// exclusion is written down with a reason; a FALSE reason satisfies them. Six workers
// of our own (3,866 lines, one imported by the server) sat for months under "vendored
// third-party libraries", read by no lint and counted by no budget. So biome is asked
// for the files it read under the lint and under each budget, and every other source
// file of the tree must be named here.
// ─────────────────────────────────────────────────────────────────────────────

/** The source no lint and no budget reads: path prefix → why. */
const UNREAD_SOURCE: Readonly<Record<string, string>> = {
	'vendor/': 'third-party releases, held byte for byte by vendor/vendor_manifest.json',
	'publication/server_api/v1/': 'the legacy PHP API and its vendored swagger-ui bundle',
	'docs/': 'the manual: its one script belongs to the site theme',
	'.agents/': 'agent workflows, never part of the product',
};

/** The files biome reads for `targets` under `configPath`, by its own list. */
function filesReadByBiome(configPath: string, targets: readonly string[]): string[] {
	const run = Bun.spawnSync(
		[
			'bunx',
			'biome',
			'lint',
			`--config-path=${configPath}`,
			'--verbose',
			'--max-diagnostics=0',
		].concat(targets),
		{ cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
	);
	return [...`${run.stdout}${run.stderr}`.matchAll(/^ {2}- (\S.*)$/gm)].map((m) => m[1] as string);
}

test('every source file of the tree is linted, or measured under a budget, or named with its reason (RDA-1324)', () => {
	const configs = [CONFIG, materializeScopeConfig(), materializePublicationConfig()] as const;
	try {
		const linted = filesReadByBiome(configs[0], ['.']);
		const browser = filesReadByBiome(configs[1], ['client', 'tools']);
		const daemons = filesReadByBiome(configs[2], Object.keys(PUBLICATION_BUDGETS));
		// anti-vacuity: each of the three answered with a real list
		expect(linted.length).toBeGreaterThan(1000);
		expect(browser.length).toBeGreaterThan(500);
		expect(daemons.length).toBeGreaterThan(PUBLICATION_MIN_FILES);
		const read = new Set([...linted, ...browser, ...daemons]);
		const unread = shippableFiles().filter(
			(file) => /\.(?:[cm]?js|ts)$/.test(file) && !read.has(file),
		);
		const reasons = Object.keys(UNREAD_SOURCE);
		expect(unread.filter((file) => !reasons.some((prefix) => file.startsWith(prefix)))).toEqual([]);
		// shrink-only: a prefix that excuses nothing leaves the list
		expect(reasons.filter((prefix) => !unread.some((file) => file.startsWith(prefix)))).toEqual([]);
	} finally {
		for (const path of configs.slice(1)) rmSync(dirname(path), { force: true, recursive: true });
	}
}, 300_000);
