/**
 * DEAD MODULE TRIPWIRE (plan Q6.1; audit P3-25, P3-27, owned by the
 * code-quality program): every module of `src/`, `tools/` and `scripts/` is
 * REACHABLE from something that runs it.
 *
 * WHAT RUNS A MODULE — the entry set, DERIVED, never a hand list of modules:
 *   - a `package.json` script that names it;
 *   - an operator manifest git tracks that names it: a CI workflow, a shell
 *     script, a Dockerfile, a deploy/ unit or stack;
 *   - the tool loader: every `tools/<tool>/server/index.ts` whose directory
 *     matches the loader's own TOOL_NAME_PATTERN (core/tools/loader.ts);
 *   - the suite: every `.ts` of the test tree but its helpers (the test files,
 *     the preloads, the fixtures) — a helper is alive only if a test reaches it;
 *   - the CLI TABLE below: a script an operator or a developer runs BY HAND.
 *     Each row names the document that tells a reader to run it, and that
 *     document must name the script's path (a row whose doc does not is red), and
 *     a row whose script is reached anyway is stale (red).
 *
 * WHAT REACHES — `referenceGraph` (door_census): import, re-export, `import()`,
 * `require()`, TYPE-only imports (a type module is alive while a type is read
 * from it), `import('x')` in a type position, and a file named to run
 * (`new URL(lit, import.meta.url)` for a Worker, `join(import.meta.dir, …lits)`
 * for a spawned child, a repository-root `join('scripts', …lits)` and an argv
 * `[…, 'run', 'scripts/x.ts']` for a child spawned from the repository root).
 * A path a file merely SPELLS (an exemption table) reaches nothing. A module reached only by a computed specifier (the
 * boot warm-up's glob) is NOT reached: the warm-up evaluates what exists, it is
 * no reason for a module to exist.
 *
 * A manifest's whole-line `#` comment names nothing: a retired script a workflow
 * only MENTIONS stays an orphan.
 *
 * DEAD CODE INSIDE A LIVE MODULE (plan Q6.2): biome's `noUnusedImports` and
 * `noUnusedVariables` are declared ERRORS in biome.jsonc (the preset ships them as
 * warnings, which `bun run lint` passes). This gate runs the repo's biome with the
 * repo's config over one probe per JUDGED TREE: `src/`, `tools/<tool>/server/` and
 * `scripts/`. Each probe holds one unused import and one unused variable, and both
 * must be reported at error level, so a top-level demotion and a path-scoped override
 * are both red. The one override that keeps them at warning is held to exactly
 * the budgeted trees (DEMOTED_TREES).
 *
 * Corpus: the TRACKED modules of `engineTreeFiles()` + `scriptTreeFiles()`
 * (door_census), `.d.ts` and tests out, floored and proved ⊇ the git index. An
 * untracked file is neither judged nor a reason for another to live, so a
 * developer's scratch file cannot red the desk while CI stays green, or the reverse.
 * Red-on-plant: an orphan,
 * a type-only reach, a Worker URL, a spawned child, a package script, a tool
 * entry, a CLI row without its doc.
 */

import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expectJsonObject, isJsonObject, isObjectLike } from '../../src/core/concepts/guards.ts';
import { TOOL_NAME_PATTERN } from '../../src/core/tools/loader.ts';
import type { AstNode } from '../helpers/ast_walk.ts';
import { browserSources } from '../helpers/browser_corpus.ts';
import { trackedRepoFiles } from '../helpers/deploy_artifact_corpus.ts';
import {
	ENGINE_SERVER_FLOOR,
	engineServerFiles,
	engineTreeFiles,
	exemption,
	type PlantedCase,
	parseModule,
	plantedMismatches,
	REPO_ROOT,
	referenceGraph,
	SCRIPT_TREE_FLOOR,
	scriptTreeFiles,
	trackedEngineFiles,
	trackedGap,
	trackedScriptFiles,
} from '../helpers/door_census.ts';
import { testTreeSourceFiles } from '../helpers/test_tree_corpus.ts';

/** A script run by hand: its path, the document that says to run it, and why it stays. */
interface CliEntry {
	readonly path: string;
	readonly doc: string;
	readonly reason: string;
}

function cli(path: string, doc: string, reason: string): CliEntry {
	exemption({ key: path, reason }); // the reason validator: THROWS on a thin reason
	return Object.freeze({ path, doc, reason });
}

/**
 * THE CLI TABLE. A row is a script nothing else runs: an operator repair, a
 * developer census, a fixture capture. Its `doc` is where a reader is told to
 * run it, and must name its path.
 */
const CLI_TABLE: readonly CliEntry[] = [
	cli(
		'scripts/archive.ts',
		'docs/using/exporting_data.md',
		'the archive CLI: an operator extracts or restores a verified section set by hand',
	),
	cli(
		'scripts/census_section_id.ts',
		'engineering/PRODUCTION.md',
		'read-only operator scan of section_id shapes across every matrix table, run when auditing an install',
	),
	cli(
		'scripts/detect_csv_import_damage.ts',
		'engineering/PRODUCTION.md',
		'read-only operator scan for the DATA-04/DATA-09 CSV import corruption signatures',
	),
	cli(
		'scripts/media_repair_files_info.ts',
		'engineering/PRODUCTION.md',
		'operator repair of the media files_info column against the media tree',
	),
	cli(
		'scripts/client_compat_census.ts',
		'engineering/TRIPWIRES.md',
		'developer census of client compat reads; the client error contract gate points a reader at it',
	),
	cli(
		'scripts/create_tool.ts',
		'docs/development/extending/index.md',
		'the tool scaffolder a developer runs to start a new tool',
	),
	cli(
		'scripts/fetch_ai_models.ts',
		'docs/administration/configuration/config.md',
		'an operator downloads the local AI model files with it before enabling a local model',
	),
	cli(
		'scripts/labels_fill.ts',
		'docs/development/internationalization.md',
		'the translation backlog filler a developer runs over the label catalogs',
	),
	cli(
		'scripts/ontology_recover.ts',
		'docs/administration/recovery_mode.md',
		"the operator's ontology recovery path when the server cannot boot on a broken ontology",
	),
	cli(
		'scripts/reconcile.ts',
		'docs/administration/backup.md',
		'the command-line twin of the maintenance reconcile panel, for an operator after a restore',
	),
	cli(
		'scripts/relation_children_orphan_sweep.ts',
		'docs/core/components/component_relation_children.md',
		'operator sweep of relation_children pointers left orphaned, dry run unless --apply',
	),
	cli(
		'scripts/render_door_classes.ts',
		'docs/core/areas/area_maintenance.md',
		're-renders the generated per-operation rule table in that document after a door_class change',
	),
	cli(
		'scripts/site_builder_pair.ts',
		'docs/administration/site_builder.md',
		'an operator pairs the site builder daemon with the work system',
	),
	cli(
		'scripts/vendor_fetch.ts',
		'docs/development/vendored_library_versions.md',
		'a developer fetches and pins a vendored client library with it',
	),
	cli(
		'scripts/derive_test_corpus.ts',
		'engineering/ORACLE_HARVEST.md',
		'derives the generic test corpus from the frozen fixture store; hermetic, rerun when the corpus derivation changes',
	),
	cli(
		'scripts/clone_into_test_tld.ts',
		'engineering/wire_contract/WC-2026-11-30-test-tld-clone-database-names.md',
		"grows the suite's test TLD ontology file by cloning install subtrees; run by a developer adding a test situation",
	),
	cli(
		'scripts/diffusion_harness_publish.ts',
		'engineering/wire_contract/WC-2026-11-22-diffusion-excluded-elements.md',
		'the full-element diffusion publisher of the v6/v7 byte-parity harness, run by hand against a scratch target',
	),
	cli(
		'scripts/migrate_component_alias.ts',
		'engineering/wire_contract/WC-020-component-alias-first-class-tipo-level.md',
		'one-shot component_alias migration an operator runs on a v5/v6-era ontology, dry run by default',
	),
	cli(
		'scripts/repair_tm_timestamps.ts',
		'engineering/wire_contract/WC-2026-12-13-log-ids-bigint.md',
		'DEC-03 Time Machine timestamp repair; owner approval required before running, kept as the record of that repair',
	),
	cli(
		'scripts/seed_bootstrap_extract.ts',
		'engineering/wire_contract/WC-2026-10-10-hierarchy-json-manifest.md',
		"the one-time extraction of the seed's repo-owned sources; the record of how install/db/seed/ was first produced",
	),
	cli(
		'scripts/capture_fixture.ts',
		'engineering/ORACLE_HARVEST.md',
		'provenance of the frozen parity fixtures: captured them from the PHP oracle, which is decommissioned',
	),
	cli(
		'scripts/oracle_harvest.ts',
		'engineering/ORACLE_HARVEST.md',
		'provenance of the frozen oracle store: the harvest orchestrator, which cannot rerun now the PHP oracle is gone',
	),
	cli(
		'scripts/capture_diffusion_old_cells.ts',
		'test/integration/diffusion_publish_e2e.test.ts',
		'freezes the old-engine MariaDB cells the diffusion e2e gate reads; that gate tells a reader to rerun it',
	),
	cli(
		'scripts/capture_test3_fixture.ts',
		'test/unit/test3_canonical_fixture.test.ts',
		'recaptures the canonical test3 fixture; the fixture gate tells a reader to rerun it on a deliberate change',
	),
	cli(
		'scripts/shipped_digests_update.ts',
		'test/unit/install_host_render_tripwire.test.ts',
		'appends template render digests to the shipped-digest ledger after a deploy template edit; the render gate prints the command',
	),
];

/** Is `file` a module this gate judges: src/, tools/, scripts/ `.ts`, no tests, no `.d.ts`? */
function isJudgedModule(file: string): boolean {
	if (!file.endsWith('.ts') || file.endsWith('.d.ts') || file.endsWith('.test.ts')) return false;
	return /^(src|tools|scripts)\//.test(file);
}

/** Is `file` an operator manifest (a carrier of `bun run <path>` lines)? */
function isOperatorManifest(file: string): boolean {
	return (
		/^\.github\/workflows\/[^/]+\.ya?ml$/.test(file) ||
		file.endsWith('.sh') ||
		/(^|\/)(Dockerfile|Containerfile)[^/]*$/.test(file) ||
		/^deploy\/.+\.(service|timer|ya?ml|conf)$/.test(file)
	);
}

/** Repo paths a text names: `src/…ts`, `scripts/…ts`, `tools/…ts` tokens (a leading dir or `./` allowed). */
function namedPaths(text: string): string[] {
	return [...text.matchAll(/(?<![\w.-])((?:src|scripts|tools)\/[\w./-]+?\.ts)(?![\w/])/g)].map(
		(match) => match[1] as string,
	);
}

/** A manifest's text without its whole-line `#` comments (shell, YAML, Dockerfile, units). */
function withoutLineComments(text: string): string {
	return text
		.split('\n')
		.filter((line) => !line.trimStart().startsWith('#'))
		.join('\n');
}

/** Is `file` a suite entry: any test-tree `.ts` but a helper? */
function isSuiteEntry(file: string): boolean {
	return file.startsWith('test/') && file.endsWith('.ts') && !file.startsWith('test/helpers/');
}

/** Is `file` a tool server entry the loader imports? */
function isToolEntry(file: string): boolean {
	const match = /^tools\/([^/]+)\/server\/index\.ts$/.exec(file);
	return match !== null && TOOL_NAME_PATTERN.test(match[1] as string);
}

interface LivenessVerdict {
	/** Judged modules nothing reaches. */
	orphans: string[];
	/** CLI rows whose doc is missing or does not name the script. */
	undocumented: string[];
	/** CLI rows whose script is reached anyway, or is gone. */
	stale: string[];
}

/**
 * The verdict over `files` (repo path → text: code, `package.json`, manifests,
 * docs) with `table` as the CLI table.
 */
function judgeLiveness(
	files: ReadonlyMap<string, string>,
	table: readonly CliEntry[],
): LivenessVerdict {
	const code = new Map([...files].filter(([file]) => file.endsWith('.ts')));
	const graph = referenceGraph(code);
	const derived = new Set<string>();
	const mark = (path: string) => {
		const clean = path.replace(/^\.\//, '');
		if (code.has(clean)) derived.add(clean);
	};
	const manifest = files.get('package.json');
	if (manifest !== undefined) {
		const scripts = (JSON.parse(manifest) as { scripts?: Record<string, string> }).scripts ?? {};
		for (const command of Object.values(scripts))
			for (const path of namedPaths(command)) mark(path);
	}
	for (const [file, text] of files) {
		if (isOperatorManifest(file))
			for (const path of namedPaths(withoutLineComments(text))) mark(path);
		if (isSuiteEntry(file) || isToolEntry(file)) derived.add(file);
	}
	const reach = (roots: Iterable<string>) => {
		const seen = new Set<string>();
		const pending = [...roots];
		while (pending.length > 0) {
			const file = pending.pop() as string;
			if (seen.has(file)) continue;
			seen.add(file);
			for (const to of graph.get(file) ?? []) pending.push(to);
		}
		return seen;
	};
	const reachedWithoutTable = reach(derived);
	const reached = reach([...derived, ...table.map((row) => row.path)]);
	return {
		orphans: [...code.keys()].filter((file) => isJudgedModule(file) && !reached.has(file)).sort(),
		undocumented: table
			.filter((row) => !(files.get(row.doc) ?? '').includes(row.path))
			.map((row) => `${row.path} (doc: ${row.doc})`),
		stale: table
			.filter((row) => !code.has(row.path) || reachedWithoutTable.has(row.path))
			.map((row) => row.path),
	};
}

/** The real repository, as the judge reads it. */
function repositoryFiles(): Map<string, string> {
	const files = new Map<string, string>();
	const tracked = new Set(trackedRepoFiles());
	for (const entry of [...engineTreeFiles(), ...scriptTreeFiles()]) {
		if (tracked.has(entry.file)) files.set(entry.file, entry.source);
	}
	for (const file of testTreeSourceFiles()) {
		if (tracked.has(file)) files.set(file, readFileSync(join(REPO_ROOT, file), 'utf8'));
	}
	files.set('package.json', readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
	const docs = new Set(CLI_TABLE.map((row) => row.doc));
	for (const file of trackedRepoFiles()) {
		if (!isOperatorManifest(file) && !docs.has(file)) continue;
		if (files.has(file) || !existsSync(join(REPO_ROOT, file))) continue;
		files.set(file, readFileSync(join(REPO_ROOT, file), 'utf8'));
	}
	return files;
}

/** The repo's biome, run by Bun (its bin is a node shim; the CI image has no node). */
const BIOME = join(REPO_ROOT, 'node_modules', '@biomejs', 'biome', 'bin', 'biome');

/** One probe per judged tree: a path every path-scoped override over that tree reaches. */
const PROBE_PATHS = [
	'src/core/zz_dead_code_probe.ts',
	'tools/tool_zz_probe/server/zz_dead_code_probe.ts',
	'scripts/zz_dead_code_probe.ts',
] as const;

/**
 * The trees biome.jsonc may keep at WARNING for the two rules: each is outside `bun run
 * lint` under its own shrink-only error budget (scripts/lint_browser_budget.ts; the
 * publication budgets in lint_scope_tripwire). A tree leaves this list when its
 * burn-down lands. A judged tree is never on it.
 */
const DEMOTED_TREES = [
	'**/client/**',
	'**/tools/**/*/js/**',
	'**/publication/host_agent/**',
	'**/publication/site_builder/**',
	'**/publication/server_api/v2/**',
] as const;

const UNUSED_RULES = ['noUnusedImports', 'noUnusedVariables'] as const;

/** Each probe path → the rules biome reports at ERROR level there. */
function unusedRulesAtErrorLevel(
	config: string = readFileSync(join(REPO_ROOT, 'biome.jsonc'), 'utf8'),
): Record<string, string[]> {
	const mirror = mkdtempSync(join(tmpdir(), 'dedalo-dead-code-'));
	try {
		writeFileSync(join(mirror, 'biome.jsonc'), config);
		const verdict: Record<string, string[]> = {};
		for (const path of PROBE_PATHS) {
			mkdirSync(dirname(join(mirror, path)), { recursive: true });
			writeFileSync(
				join(mirror, path),
				"import { join } from 'node:path';\nexport function f(): number {\n\tconst unused = 1;\n\treturn 2;\n}\n",
			);
			const run = Bun.spawnSync(
				[
					process.execPath,
					BIOME,
					'lint',
					'--diagnostic-level=error',
					`--config-path=${mirror}`,
					path,
				],
				{ cwd: mirror, stdout: 'pipe', stderr: 'pipe' },
			);
			const output = run.stdout.toString() + run.stderr.toString();
			verdict[path] = UNUSED_RULES.filter((rule) => output.includes(`lint/correctness/${rule}`));
		}
		return verdict;
	} finally {
		rmSync(mirror, { force: true, recursive: true });
	}
}

/** The `includes` of every biome.jsonc override that names one of the two rules. */
/**
 * Does an override's linter section touch the two rules? STRUCTURAL, not by name: the
 * linter switched off, a whole `correctness` group set (`"correctness": "warn"`), or either
 * rule named inside the group all count.
 */
function touchesUnusedRules(linter: unknown): boolean {
	if (linter === null || typeof linter !== 'object') return false;
	const section = linter as { enabled?: unknown; rules?: unknown };
	if (section.enabled === false) return true;
	const rules = section.rules as Record<string, unknown> | undefined;
	if (rules === undefined || rules === null || typeof rules !== 'object') return false;
	const group = rules.correctness;
	if (group === undefined) return false;
	if (typeof group !== 'object' || group === null) return true;
	return Object.keys(group).some(
		(key) =>
			(UNUSED_RULES as readonly string[]).includes(key) || key === 'recommended' || key === 'all',
	);
}

/** The `includes` of every biome.jsonc override that touches the two rules. */
function demotedTrees(config: string): string[] {
	const parsed = Bun.JSONC.parse(config) as {
		overrides?: { includes?: string[]; linter?: unknown }[];
	};
	return (parsed.overrides ?? [])
		.filter((override) => touchesUnusedRules(override.linter))
		.flatMap((override) => override.includes ?? []);
}

describe('dead module tripwire (Q6.1): every module of src/, tools/, scripts/ is reachable', () => {
	const files = repositoryFiles();
	const judged = [...files.keys()].filter(isJudgedModule);

	test('the corpus is the real tree: floored, and it holds every tracked module', () => {
		expect(judged.length).toBeGreaterThan(ENGINE_SERVER_FLOOR + SCRIPT_TREE_FLOOR);
		const listed = judged.map((file) => ({ file, source: '' }));
		expect(
			trackedGap(listed, [...trackedEngineFiles(), ...trackedScriptFiles()], isJudgedModule),
		).toEqual([]);
		// The entry carriers are really read (non-vacuity).
		expect([...files.keys()].filter(isOperatorManifest).length).toBeGreaterThan(20);
		expect([...files.keys()].filter(isToolEntry).length).toBeGreaterThan(20);
	});

	const verdict = judgeLiveness(files, CLI_TABLE);

	test('no module is an orphan (delete it, or give it the entry that runs it)', () => {
		expect(verdict.orphans).toEqual([]);
	});

	test('every CLI row names its document, and that document names the script', () => {
		expect(verdict.undocumented).toEqual([]);
	});

	test('no CLI row is stale (its script exists and nothing else reaches it)', () => {
		expect(verdict.stale).toEqual([]);
	});

	test('dead code inside a module is a lint ERROR in every judged tree (Q6.2)', () => {
		const both = [...UNUSED_RULES];
		const everywhere = Object.fromEntries(PROBE_PATHS.map((path) => [path, both]));
		expect(unusedRulesAtErrorLevel()).toEqual(everywhere);
		const repo = readFileSync(join(REPO_ROOT, 'biome.jsonc'), 'utf8');
		// The warning override is held to the budgeted trees: widening it is red.
		const demoted = demotedTrees(repo);
		expect(demoted.length).toBeGreaterThan(0);
		// EXACTLY the budgeted trees: a stale row would allow a silent re-demotion.
		expect([...new Set(demoted)].sort()).toEqual([...DEMOTED_TREES].sort());
		// A group-level demotion of a src/ subtree is seen by structure, not by a rule name.
		const groupLevel = repo.replace(
			'"overrides": [',
			'"overrides": [\n\t\t{ "includes": ["**/src/core/section/**"], "linter": { "rules": { "correctness": "warn" } } },',
		);
		expect(demotedTrees(groupLevel)).toContain('**/src/core/section/**');
		// Red on plant: a top-level demotion loses the rule in every tree…
		const topLevel = repo.replace('"noUnusedImports": "error"', '"noUnusedImports": "warn"');
		expect(topLevel).not.toBe(repo);
		expect(unusedRulesAtErrorLevel(topLevel)).toEqual(
			Object.fromEntries(PROBE_PATHS.map((path) => [path, ['noUnusedVariables']])),
		);
		// …and a path-scoped override over src/ loses it in src/ alone.
		const scoped = repo.replace(
			'"overrides": [',
			'"overrides": [\n\t\t{ "includes": ["**/src/**"], "linter": { "rules": { "correctness": { "noUnusedVariables": "warn" } } } },',
		);
		expect(scoped).not.toBe(repo);
		expect(unusedRulesAtErrorLevel(scoped)).toEqual({
			...everywhere,
			'src/core/zz_dead_code_probe.ts': ['noUnusedImports'],
		});
		expect(demotedTrees(scoped)).toContain('**/src/**');
	});

	test('red on plant: the judge sees each shape of reach and each orphan', () => {
		const PKG = JSON.stringify({ scripts: { go: 'bun run scripts/go.ts --flag' } });
		const cases: PlantedCase[] = [
			{
				name: 'an unreached module is an orphan',
				files: { 'src/core/x.ts': 'export const a = 1;' },
				expect: 'red',
			},
			{
				name: 'a package script reaches its module and what it imports',
				files: {
					'package.json': PKG,
					'scripts/go.ts': "import { a } from '../src/core/x.ts'; console.log(a);",
					'src/core/x.ts': 'export const a = 1;',
				},
				expect: 'clean',
			},
			{
				name: 'a module reached only by a TYPE import is alive',
				files: {
					'package.json': PKG,
					'scripts/go.ts': "import type { A } from '../src/core/types.ts'; export const b: A = 1;",
					'src/core/types.ts': 'export type A = number;',
				},
				expect: 'clean',
			},
			{
				name: 'a Worker named by URL and a child spawned by path are alive',
				files: {
					'package.json': PKG,
					'scripts/go.ts':
						"import { join } from 'node:path'; new Worker(new URL('./worker.ts', import.meta.url).href); Bun.spawn(['bun', join(import.meta.dir, 'lib', 'child.ts')]);",
					'scripts/worker.ts': 'export {};',
					'scripts/lib/child.ts': 'export {};',
				},
				expect: 'clean',
			},
			{
				name: 'a tool server entry is alive; its unreached sibling is not',
				files: {
					'tools/tool_zz/server/index.ts': "export { a } from './lib.ts';",
					'tools/tool_zz/server/lib.ts': 'export const a = 1;',
					'tools/tool_zz/server/dead.ts': 'export const d = 1;',
				},
				expect: 'red',
			},
			{
				name: 'a tool server entry and what it reaches are alive',
				files: {
					'tools/tool_zz/server/index.ts': "export { a } from './lib.ts';",
					'tools/tool_zz/server/lib.ts': 'export const a = 1;',
				},
				expect: 'clean',
			},
			{
				name: "a server/index.ts in a directory the loader's TOOL_NAME_PATTERN refuses is no entry",
				files: { 'tools/zz/server/index.ts': 'export const a = 1;' },
				expect: 'red',
			},
			{
				name: 'a workflow that only MENTIONS a script in a comment does not run it',
				files: {
					'.github/workflows/ci.yml':
						'# scripts/old_probe.ts was replaced by the new tier\nrun: echo ok',
					'scripts/old_probe.ts': 'export {};',
				},
				expect: 'red',
			},
			{
				name: 'a shell manifest naming a script runs it',
				files: {
					'scripts/ci/run.sh': 'bun run "$ROOT/scripts/go.ts"',
					'scripts/go.ts': 'export {};',
				},
				expect: 'clean',
			},
			{
				name: 'a child joined from the repository root and an argv `run` path are alive',
				files: {
					'package.json': PKG,
					'scripts/go.ts':
						"import { join } from 'node:path'; Bun.spawn(['bun', join('scripts', 'ops', 'a.ts')]); Bun.spawn(['bun', 'run', 'scripts/b.ts', '--json']);",
					'scripts/ops/a.ts': 'export {};',
					'scripts/b.ts': 'export {};',
				},
				expect: 'clean',
			},
			{
				name: 'a script a TEST only names as data (an exemption table) is still an orphan',
				files: {
					'test/unit/x.test.ts':
						"const TABLE = { 'scripts/gone.ts': { reason: 'r' }, k: [ 'scripts/gone.ts' ] };",
					'scripts/gone.ts': 'export {};',
				},
				expect: 'red',
			},
			{
				name: 'a module only a test HELPER reaches is an orphan when no test reaches the helper',
				files: {
					'test/helpers/h.ts': "export { a } from '../../src/core/x.ts';",
					'src/core/x.ts': 'export const a = 1;',
				},
				expect: 'red',
			},
		];
		// Anti-vacuity: the planted table is real (each shape of reach, each orphan).
		expect(cases.length).toBeGreaterThan(10);
		expect(plantedMismatches(cases, (sources) => judgeLiveness(sources, []).orphans)).toEqual([]);
		// The CLI table: a row whose doc does not name the script is red; one that does is clean.
		const row = cli(
			'scripts/fix.ts',
			'docs/fix.md',
			'an operator repair run by hand after a failed upgrade',
		);
		const withDoc = new Map([
			['scripts/fix.ts', 'export {};'],
			['docs/fix.md', 'Run `bun run scripts/fix.ts`.'],
		]);
		expect(judgeLiveness(withDoc, [row])).toEqual({ orphans: [], undocumented: [], stale: [] });
		const withoutDoc = new Map([
			['scripts/fix.ts', 'export {};'],
			['docs/fix.md', 'Nothing here.'],
		]);
		expect(judgeLiveness(withoutDoc, [row]).undocumented).toEqual([
			'scripts/fix.ts (doc: docs/fix.md)',
		]);
		// A row whose script a package script also runs is stale.
		const reached = new Map([
			...withDoc,
			['package.json', JSON.stringify({ scripts: { f: 'bun scripts/fix.ts' } })],
		]);
		expect(judgeLiveness(reached, [row]).stale).toEqual(['scripts/fix.ts']);
	});
});

/**
 * Q6.4 — NO BYTE-DUPLICATE JS MODULES UNDER `client/` + `tools/**\/js`.
 * Copies of a first-party browser helper drift silently (security fixes land in
 * one copy and miss the other). Vendored duplicates require an allowlist entry
 * keyed by sorted pair/group (`a | b`) with a stated reason.
 */
const VENDORED_DUPLICATE_ALLOWLIST: Readonly<Record<string, string>> = {};

interface ByteDuplicateReport {
	readonly duplicates: readonly string[];
	readonly staleAllowlist: readonly string[];
}

function findByteDuplicateFiles(
	files: ReadonlyMap<string, string | Buffer>,
	allowlist: Readonly<Record<string, string>>,
): ByteDuplicateReport {
	const byHash = new Map<string, string[]>();
	for (const [path, content] of files) {
		const buf = typeof content === 'string' ? Buffer.from(content) : content;
		if (buf.length === 0) continue;
		const hash = createHash('sha256').update(buf).digest('hex');
		const list = byHash.get(hash);
		if (list) list.push(path);
		else byHash.set(hash, [path]);
	}
	const foundGroups = new Set<string>();
	const duplicates: string[] = [];
	for (const group of byHash.values()) {
		if (group.length < 2) continue;
		const key = [...group].sort().join(' | ');
		foundGroups.add(key);
		if (!(key in allowlist)) duplicates.push(key);
	}
	duplicates.sort();
	const staleAllowlist = Object.keys(allowlist)
		.filter((key) => !foundGroups.has(key))
		.sort();
	return { duplicates, staleAllowlist };
}

describe('Q6.4 — no byte-duplicate JS modules under client/ + tools/**/js', () => {
	test('no unallowlisted byte-duplicate browser JS files exist', () => {
		const paths = browserSources();
		expect(paths.length).toBeGreaterThan(600);
		const contents = new Map<string, Buffer>();
		for (const rel of paths) {
			contents.set(rel, readFileSync(join(REPO_ROOT, rel)));
		}
		expect(findByteDuplicateFiles(contents, VENDORED_DUPLICATE_ALLOWLIST)).toEqual({
			duplicates: [],
			staleAllowlist: [],
		});
	});

	test('planted controls: duplicate pair, unique file, allowlisted pair, stale allowlist', () => {
		const dup = new Map([
			['tools/tool_a/js/helper.js', 'export const x = 1;\n'],
			['tools/tool_b/js/helper.js', 'export const x = 1;\n'],
			['client/dedalo/unique.js', 'export const y = 2;\n'],
		]);
		expect(findByteDuplicateFiles(dup, {})).toEqual({
			duplicates: ['tools/tool_a/js/helper.js | tools/tool_b/js/helper.js'],
			staleAllowlist: [],
		});
		expect(
			findByteDuplicateFiles(dup, {
				'tools/tool_a/js/helper.js | tools/tool_b/js/helper.js': 'vendored copy reason',
			}),
		).toEqual({ duplicates: [], staleAllowlist: [] });
		const uniqueOnly = new Map([
			['tools/tool_a/js/helper.js', 'export const x = 1;\n'],
			['tools/tool_b/js/helper.js', 'export const x = 2;\n'],
			['client/dedalo/empty_a.js', ''],
			['client/dedalo/empty_b.js', ''],
		]);
		expect(findByteDuplicateFiles(uniqueOnly, {})).toEqual({
			duplicates: [],
			staleAllowlist: [],
		});
		expect(
			findByteDuplicateFiles(uniqueOnly, {
				'tools/tool_a/js/helper.js | tools/tool_b/js/helper.js': 'stale allowlist entry',
			}),
		).toEqual({
			duplicates: [],
			staleAllowlist: ['tools/tool_a/js/helper.js | tools/tool_b/js/helper.js'],
		});
	});
});

/**
 * Q5.8 — OBJECT GUARDS: ONE LEAF (`src/core/concepts/guards.ts`), ZERO
 * BODY-EQUIVALENT DUPLICATES ACROSS `src/` AND `tools/*\/server/`.
 * Matches any function declaration, function expression, or arrow function
 * (under ANY name) whose single-expression body is an `&&`-conjunction (any
 * order) of `typeof p === 'object'` (or `==`), a null/truthy check (`p !== null`,
 * `p != null`, bare `p`, or `Boolean(p)`), and an optional `!Array.isArray(p)`
 * on its sole identifier parameter `p`.
 */
const GUARDS_HOME = 'src/core/concepts/guards.ts';

function isIdentNamed(node: AstNode | null | undefined, name: string): boolean {
	return node?.type === 'Identifier' && node.name === name;
}

function isTypeofObjectCheck(node: AstNode, param: string): boolean {
	if (node.type !== 'BinaryExpression' || (node.operator !== '===' && node.operator !== '==')) {
		return false;
	}
	const left = node.left as AstNode;
	const right = node.right as AstNode;
	const side = (a: AstNode, b: AstNode): boolean =>
		a.type === 'UnaryExpression' &&
		a.operator === 'typeof' &&
		isIdentNamed(a.argument as AstNode, param) &&
		b.type === 'StringLiteral' &&
		b.value === 'object';
	return side(left, right) || side(right, left);
}

function isNotNullCheck(node: AstNode, param: string): boolean {
	if (node.type === 'BinaryExpression' && (node.operator === '!==' || node.operator === '!=')) {
		const left = node.left as AstNode;
		const right = node.right as AstNode;
		return (
			(isIdentNamed(left, param) && right.type === 'NullLiteral') ||
			(left.type === 'NullLiteral' && isIdentNamed(right, param))
		);
	}
	if (isIdentNamed(node, param)) return true;
	const args = node.arguments as AstNode[] | undefined;
	return (
		node.type === 'CallExpression' &&
		isIdentNamed(node.callee as AstNode, 'Boolean') &&
		args?.length === 1 &&
		isIdentNamed(args[0], param)
	);
}

function isNotArrayCheck(node: AstNode, param: string): boolean {
	if (node.type !== 'UnaryExpression' || node.operator !== '!') return false;
	const call = node.argument as AstNode | undefined;
	if (call?.type !== 'CallExpression') return false;
	const callee = call.callee as AstNode | undefined;
	const args = call.arguments as AstNode[] | undefined;
	return (
		callee?.type === 'MemberExpression' &&
		isIdentNamed(callee.object as AstNode, 'Array') &&
		isIdentNamed(callee.property as AstNode, 'isArray') &&
		args?.length === 1 &&
		isIdentNamed(args[0], param)
	);
}

function unwrapGuardExpr(node: AstNode): AstNode {
	let cur = node;
	while (
		cur.type === 'ParenthesizedExpression' ||
		cur.type === 'TSAsExpression' ||
		cur.type === 'TSSatisfiesExpression'
	) {
		cur = cur.expression as AstNode;
	}
	return cur;
}

function flattenAndConjuncts(node: AstNode, out: AstNode[] = []): AstNode[] {
	const unwrapped = unwrapGuardExpr(node);
	if (unwrapped.type === 'LogicalExpression' && unwrapped.operator === '&&') {
		flattenAndConjuncts(unwrapped.left as AstNode, out);
		flattenAndConjuncts(unwrapped.right as AstNode, out);
	} else {
		out.push(unwrapped);
	}
	return out;
}

function classifyObjectGuardBody(expr: AstNode | null | undefined, param: string): string | null {
	if (!expr) return null;
	const parts = flattenAndConjuncts(expr);
	if (parts.length < 2 || parts.length > 3) return null;
	let hasTypeof = false;
	let hasNotNull = false;
	let hasNotArray = false;
	for (const part of parts) {
		if (isTypeofObjectCheck(part, param)) hasTypeof = true;
		else if (isNotNullCheck(part, param)) hasNotNull = true;
		else if (isNotArrayCheck(part, param)) hasNotArray = true;
		else return null;
	}
	if (!hasTypeof || !hasNotNull) return null;
	return hasNotArray ? 'isJsonObject' : 'isObjectLike';
}

function singleReturnExpression(body: AstNode | null | undefined): AstNode | null {
	if (!body) return null;
	if (body.type !== 'BlockStatement') return body;
	const stmts = (body.body ?? []) as AstNode[];
	if (stmts.length === 1 && stmts[0]?.type === 'ReturnStatement') {
		return (stmts[0].argument as AstNode | null | undefined) ?? null;
	}
	return null;
}

function findObjectGuardDuplicates(sources: ReadonlyMap<string, string>): string[] {
	const offenders: string[] = [];
	for (const [file, source] of sources) {
		if (file === GUARDS_HOME) continue;
		const parsed = parseModule(file, source);
		const program = (parsed.program ?? parsed) as AstNode;
		const visit = (node: unknown, label?: string): void => {
			if (Array.isArray(node)) {
				for (const item of node) visit(item);
				return;
			}
			if (node === null || typeof node !== 'object') return;
			const ast = node as AstNode;
			const params = ast.params as AstNode[] | undefined;
			if (
				(ast.type === 'FunctionDeclaration' ||
					ast.type === 'FunctionExpression' ||
					ast.type === 'ArrowFunctionExpression') &&
				params?.length === 1 &&
				params[0]?.type === 'Identifier'
			) {
				const paramName = String(params[0].name);
				const expr = singleReturnExpression(ast.body as AstNode | undefined);
				const sem = classifyObjectGuardBody(expr, paramName);
				if (sem !== null) {
					const loc = ast.loc as { start: { line: number } } | undefined;
					const fnName =
						label ?? String((ast.id as AstNode | null | undefined)?.name ?? '<anonymous>');
					offenders.push(`${file}:${loc?.start.line ?? '?'} ${fnName} (${sem})`);
				}
			}
			if (
				ast.type === 'VariableDeclarator' &&
				ast.id &&
				(ast.id as AstNode).type === 'Identifier'
			) {
				const init = ast.init as AstNode | null | undefined;
				if (init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression') {
					visit(init, String((ast.id as AstNode).name));
					return;
				}
			}
			for (const [key, value] of Object.entries(ast)) {
				if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra') continue;
				if (typeof value === 'object') visit(value);
			}
		};
		visit(program);
	}
	return offenders.sort();
}

describe('Q5.8 — object guards: one leaf (src/core/concepts/guards.ts), zero body-equivalent duplicates', () => {
	test('truth table: isJsonObject, isObjectLike, and expectJsonObject', () => {
		const plain = { a: 1 };
		const nullProto = Object.create(null) as Record<string, unknown>;
		const arr = [1, 2];
		const fn = () => 1;
		expect(isJsonObject(plain)).toBe(true);
		expect(isJsonObject(nullProto)).toBe(true);
		expect(isJsonObject(arr)).toBe(false);
		expect(isJsonObject(null)).toBe(false);
		expect(isJsonObject(undefined)).toBe(false);
		expect(isJsonObject('x')).toBe(false);
		expect(isJsonObject(1)).toBe(false);
		expect(isJsonObject(true)).toBe(false);
		expect(isJsonObject(fn)).toBe(false);

		expect(isObjectLike(plain)).toBe(true);
		expect(isObjectLike(nullProto)).toBe(true);
		expect(isObjectLike(arr)).toBe(true);
		expect(isObjectLike(null)).toBe(false);
		expect(isObjectLike(undefined)).toBe(false);
		expect(isObjectLike('x')).toBe(false);
		expect(isObjectLike(1)).toBe(false);
		expect(isObjectLike(true)).toBe(false);
		expect(isObjectLike(fn)).toBe(false);

		expect(expectJsonObject(plain)).toBe(plain);
		expect(() => expectJsonObject(arr, 'payload')).toThrow(TypeError);
		expect(() => expectJsonObject(null, 'payload')).toThrow('payload: expected a JSON object');
		class CustomErr extends Error {}
		expect(() => expectJsonObject([], () => new CustomErr('nope'))).toThrow(CustomErr);
	});

	test('no body-equivalent duplicate object guard exists outside src/core/concepts/guards.ts', () => {
		const corpus = engineServerFiles();
		expect(corpus.length).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		const map = new Map(corpus.map((entry) => [entry.file, entry.source]));
		expect(findObjectGuardDuplicates(map)).toEqual([]);
	});

	test('planted controls: every guard spelling is caught; delegating and extra checks stay clean', () => {
		const cases: PlantedCase[] = [
			{
				name: 'isPlainObject function declaration',
				files: {
					'src/core/a.ts':
						"function isPlainObject(v: unknown) { return v !== null && typeof v === 'object' && !Array.isArray(v); }",
				},
				expect: 'red',
			},
			{
				name: 'isRecord with reordered conjuncts',
				files: {
					'src/core/b.ts':
						"function isRecord(v: unknown) { return !Array.isArray(v) && typeof v === 'object' && v !== null; }",
				},
				expect: 'red',
			},
			{
				name: 'arbitrary name arrow function',
				files: {
					'src/core/c.ts':
						"const checkThing = (x: unknown) => typeof x === 'object' && x !== null && !Array.isArray(x);",
				},
				expect: 'red',
			},
			{
				name: 'truthy check object_like',
				files: {
					'src/core/d.ts': "const check = (x: unknown) => x && typeof x === 'object';",
				},
				expect: 'red',
			},
			{
				name: 'delegating wrapper stays clean',
				files: {
					'src/core/e.ts':
						"import { isJsonObject } from './concepts/guards.ts'; function isItem(x: unknown) { return isJsonObject(x); }",
				},
				expect: 'clean',
			},
			{
				name: 'extra property check stays clean',
				files: {
					'src/core/f.ts':
						"function hasId(x: unknown) { return x !== null && typeof x === 'object' && 'id' in x; }",
				},
				expect: 'clean',
			},
			{
				name: 'canonical leaf itself stays clean',
				files: {
					[GUARDS_HOME]:
						"export function isJsonObject(v: unknown) { return v !== null && typeof v === 'object' && !Array.isArray(v); }",
				},
				expect: 'clean',
			},
		];
		expect(cases.length).toBeGreaterThanOrEqual(7);
		expect(plantedMismatches(cases, findObjectGuardDuplicates)).toEqual([]);
	});
});
