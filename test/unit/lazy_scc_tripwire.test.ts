/**
 * LAZY-SCC TRIPWIRE (plan CODE_QUALITY_PLAN.md Q3.2) — the module cycles `await import()`
 * hides, frozen; and every dynamic import states its rationale.
 *
 * `import_scc_tripwire` reads STATIC value edges only — a lazy edge cannot throw at module
 * evaluation — and its allowlist is empty. But a knot fused by `await import()` is still a
 * knot: no member can be extracted or reasoned about alone, and the write path's lazy
 * cycles (record_write → observers, observers ↔ obligation_ledger) are exactly the ones the
 * 2026-12-19 audit found the static gate cannot see. CONVENTIONS §2 required a written
 * rationale for every dynamic import, with no gate across ~1,500 sites.
 *
 * LEG A — THE KNOTS. The strongly connected components of the module graph over src/** and
 * tools/<tool>/server/** WITH static, re-export, `import()` and `require()` edges
 * (test/helpers/door_census.ts `moduleGraph` + `stronglyConnected`). Each must lie within
 * one entry of engineering/lazy_scc_allowlist.json — a reasoned, shrink-only list frozen on
 * 2026-12-20 (one 290-file core knot and three small pairs/triples) — and its lazy edges
 * (`import()`/`require()` with both ends inside the knot) within the entry's `lazy_edges`
 * SET. A new knot, one that grew or merged two, or a NEW lazy edge between two files already
 * in a knot, is red; a knot that shrank, dissolved or lost a lazy edge is red until
 * re-frozen (`bun run scripts/source_census_baseline.ts lazy_scc_allowlist --update`,
 * flagless).
 *
 * LEG B — THE TAG. A dynamic import carries `lazy:<cycle|boundary|cold|warmup> <reason>`
 * (CONVENTIONS §2 rationales 1–4) in the comment run directly above the statement (or
 * object/class member) that holds it — comments alone on their line; one trailing the
 * PREVIOUS statement belongs to that statement — or on one of its lines. A malformed tag is red;
 * `warmup` lives in one file at most. The untagged sites that predate the grammar are
 * frozen per file (engineering/dynamic_import_tag_baseline.json, shrink-only, an unlisted
 * file capped at 0).
 *
 * HONEST LIMITS: a non-literal `import(x)` adds no edge (the census cannot resolve it — it
 * is still a site that needs a tag); package specifiers are outside the graph.
 *
 * HERMETIC: working-tree reads of src/ + tools/ (on a clean clone, the commit) + one
 * `git ls-files`; one child process (the writer over
 * scratch artifacts). Imports nothing from src/.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	allowlistDecision,
	allowlistProblems,
	buildAllowlist,
	ceilingProblems,
	LAZY_SCC_CEILING,
	type LazyKnot,
	type LazySccAllowlist,
	type LazySccEntry,
	loadAllowlist,
	readAllowlist,
	sccDrift,
} from '../../scripts/lib/lazy_scc_allowlist.ts';
import { computeDrift, loadBaseline } from '../../scripts/lib/per_file_ratchet.ts';
import {
	dynamicImportSites,
	dynamicImportTagCensus,
	lazySccs,
	mistaggedRationales,
	perFileCensus,
	runCensus,
} from '../../scripts/lib/source_census.ts';
import {
	ENGINE_SERVER_FLOOR,
	engineServerFiles,
	isEngineServerPath,
	type PlantedCase,
	plantedMismatches,
	REPO_ROOT,
	trackedEngineFiles,
	trackedGap,
} from '../helpers/door_census.ts';

const CORPUS = engineServerFiles();
const MEASURED = lazySccs(CORPUS);
const ALLOWLIST = loadAllowlist();
const SCC_DRIFT = sccDrift(MEASURED, ALLOWLIST);
const SCC_FIX = 'bun run scripts/source_census_baseline.ts lazy_scc_allowlist --update';

const TAGS = perFileCensus('dynamic_import_tag_baseline');
const TAG_RUN = runCensus(TAGS, CORPUS);
const TAG_BASELINE = loadBaseline(TAGS);
const TAG_DRIFT = computeDrift(TAGS, TAG_RUN, TAG_BASELINE, ENGINE_SERVER_FLOOR);
const TAG_FIX = `bun run scripts/source_census_baseline.ts ${TAGS.id} --update`;

/** The knot judge over a planted tree, against a given allowlist. */
function knotJudge(allowlist: LazySccAllowlist) {
	return (sources: ReadonlyMap<string, string>): string[] => {
		const corpus = [...sources].map(([file, source]) => ({ file, source }));
		return sccDrift(lazySccs(corpus), allowlist).regressions;
	};
}

const A = 'src/core/zz/a.ts';
const B = 'src/core/zz/b.ts';
const C = 'src/core/zz/c.ts';
const EMPTY = buildAllowlist([]);
const KNOT_REASON = 'a planted knot of two files, allowlisted with a reason long enough to pass';
const B_TO_A = `${B} -> ${A}`;
const AB = buildAllowlist([{ members: [A, B], lazy_edges: [B_TO_A], reason: KNOT_REASON }]);
const knot = (members: string[], lazy_edges: string[] = []): LazyKnot => ({ members, lazy_edges });

const KNOTS_UNLISTED: readonly PlantedCase[] = [
	{
		name: 'static there, import() back',
		expect: 'red',
		files: {
			[A]: "import { b } from './b.ts';",
			[B]: "export const b = 1; export async function f() { await import('./a.ts'); }",
		},
	},
	{
		name: 'import() both ways',
		expect: 'red',
		files: {
			[A]: "export const f = () => import('./b.ts');",
			[B]: "export const g = () => import('./a.ts');",
		},
	},
	{
		name: 'require() back',
		expect: 'red',
		files: {
			[A]: "import { b } from './b.ts';",
			[B]: "export const b = 1; const a = () => require('./a.ts');",
		},
	},
	{
		name: 're-export there, import() back',
		expect: 'red',
		files: {
			[A]: "export { b } from './b.ts';",
			[B]: "export const b = 1; const a = () => import('./a');",
		},
	},
	{
		name: 'a self-import',
		expect: 'red',
		files: { [A]: "export const f = () => import('./a.ts');" },
	},
	{
		name: 'no cycle',
		expect: 'clean',
		files: {
			[A]: "import { b } from './b.ts';",
			[B]: "export const b = 1; const x = () => import('./c.ts');",
			[C]: 'export const c = 1;',
		},
	},
	{
		name: 'a type-only edge back is no edge',
		expect: 'clean',
		files: {
			[A]: "import { b } from './b.ts';",
			[B]: "import type { A } from './a.ts'; export const b = 1;",
		},
	},
];
const KNOTS_LISTED: readonly PlantedCase[] = [
	{
		name: 'the allowlisted knot itself',
		expect: 'clean',
		files: {
			[A]: "import { b } from './b.ts';",
			[B]: "export const b = 1; const a = () => import('./a.ts');",
		},
	},
	{
		name: 'a NEW lazy edge between two files already in the knot',
		expect: 'red',
		files: {
			[A]: "import { b } from './b.ts'; const again = () => import('./b.ts');",
			[B]: "export const b = 1; const a = () => import('./a.ts');",
		},
	},
	{
		name: 'the allowlisted knot grew by one file',
		expect: 'red',
		files: {
			[A]: "import { b } from './b.ts';",
			[B]: "import { c } from './c.ts'; export const b = 1;",
			[C]: "export const c = 1; const a = () => import('./a.ts');",
		},
	},
];

function tagJudge(sources: ReadonlyMap<string, string>): string[] {
	return [...sources].flatMap(([file, source]) => {
		const census = dynamicImportTagCensus(file, source);
		return [...census.problems, ...census.sites].map((site) => `${site.line}: ${site.what}`);
	});
}

const plantTag = (name: string, expect: PlantedCase['expect'], source: string): PlantedCase => ({
	name,
	expect,
	files: { 'src/core/zz_planted/lazy.ts': source },
});

const TAG_PLANTS: readonly PlantedCase[] = [
	plantTag('untagged', 'red', "const m = await import('./m.ts');"),
	plantTag(
		'unknown rationale',
		'red',
		"// lazy:habit we always did it this way\nconst m = await import('./m.ts');",
	),
	plantTag('thin reason', 'red', "// lazy:cold later\nconst m = await import('./m.ts');"),
	plantTag(
		'a blank line breaks the run',
		'red',
		"// lazy:cold first use only, on a rare path\n\nconst m = await import('./m.ts');",
	),
	plantTag(
		'a tag on ANOTHER statement',
		'red',
		"// lazy:cold first use only, on a rare path\nconst x = 1;\nconst m = await import('./m.ts');",
	),
	plantTag('a non-literal import still needs a tag', 'red', 'const m = await import(path);'),
	plantTag(
		"a tag trailing the PREVIOUS statement is that statement's",
		'red',
		"const a = await import('./a.ts'); // lazy:cold only the export path needs it\nconst b = await import('./b.ts');",
	),
	plantTag(
		'tag directly above',
		'clean',
		"// lazy:cold first use only, on a rare path\nconst m = await import('./m.ts');",
	),
	plantTag(
		'tag first in a run of two comments',
		'clean',
		"// lazy:boundary core reaches diffusion lazily\n// (the facade is the only door)\nconst m = await import('./m.ts');",
	),
	plantTag(
		'block comment',
		'clean',
		"/* lazy:cycle the chokepoint calls up-stack once */\nconst m = await import('./m.ts');",
	),
	plantTag(
		'trailing on the line',
		'clean',
		"const m = await import('./m.ts'); // lazy:cold only the delete path needs it\n",
	),
	plantTag(
		'one tag covers one statement with two imports',
		'clean',
		"// lazy:cold both load on first export only\nconst [a, b] = await Promise.all([import('./a.ts'), import('./b.ts')]);",
	),
	plantTag(
		'a tag inside a nested callback covers only the import it holds',
		'red',
		"const x = await import('./a.ts').then(() => {\n\t// lazy:cold the module loads on first use\n\treturn import('./b.ts');\n});",
	),
	plantTag(
		'the outer import tagged on its own, the inner by the callback tag',
		'clean',
		"// lazy:cold the export path loads it on demand\nconst x = await import('./a.ts').then(() => {\n\t// lazy:cold the module loads on first use\n\treturn import('./b.ts');\n});",
	),
	plantTag(
		'a tag on a table member',
		'clean',
		"const LOADERS = {\n\t// lazy:cold a tool handler loads on first call\n\tx: () => import('./x.ts'),\n};",
	),
	plantTag(
		'a tag trailing the LAST line of a multi-line statement',
		'clean',
		"const m = await import('./x.ts')\n\t.then((mod) => mod.default); // lazy:cold loaded only on demand here\n",
	),
	plantTag(
		'a tag above a private-field loader',
		'clean',
		"class C {\n\tconstructor() {}\n\t// lazy:cold the codec loads on first decode only\n\t#load = () => import('./codec.ts');\n}",
	),
	plantTag(
		"a tag on one private-field loader is not the next one's",
		'red',
		"class C {\n\t// lazy:cold the codec loads on first decode only\n\t#a = () => import('./a.ts');\n\t#b = () => import('./b.ts');\n}",
	),
	plantTag(
		'a tag trailing the end of a function does not tag an import in its body',
		'red',
		"function f() {\n\treturn import('./x.ts');\n} // lazy:cold this trails the function, not the import\n",
	),
	plantTag(
		'a multi-line statement tagged above',
		'clean',
		"// lazy:cold loaded only when a report is asked for\nconst { a } = await import(\n\t'./report.ts'\n);",
	),
];

describe('lazy SCC — the corpus', () => {
	test('the walk sees the engine server corpus (anti-vacuity floor), ⊇ git ls-files', () => {
		expect(CORPUS.length).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		expect(TAG_RUN.scanned).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		expect(trackedGap(CORPUS, trackedEngineFiles(), isEngineServerPath)).toEqual([]);
	});
});

describe('lazy SCC — leg A: the knots', () => {
	test('every lazy knot lies within one allowlisted entry', () => {
		expect(
			SCC_DRIFT.regressions,
			'A NEW module cycle through import()/require() — or an allowlisted knot grew. A lazy ' +
				'edge breaks the evaluation cycle, not the dependency: fix the layering (a leaf ' +
				'module, a registration seam). Admitting it is a deliberate act: ' +
				`${SCC_FIX} --allow-regression --reason "<why it is irreducible>".`,
		).toEqual([]);
	});

	test('the allowlist matches the measure exactly (a shrunk or dissolved knot is re-frozen)', () => {
		expect(SCC_DRIFT.improvements, `A knot shrank — bank it: ${SCC_FIX}`).toEqual([]);
		expect(ALLOWLIST.summary.components).toBe(ALLOWLIST.components.length);
	});

	test('every entry carries a substantive reason, and no file is in two entries', () => {
		expect(SCC_DRIFT.problems).toEqual([]);
		const thin = buildAllowlist([{ members: [A], lazy_edges: [], reason: 'temporary' }]);
		expect(allowlistProblems(thin).length).toBe(1);
		const doubled = buildAllowlist([
			{ members: [A, B], lazy_edges: [], reason: KNOT_REASON },
			{ members: [B, C], lazy_edges: [], reason: KNOT_REASON },
		]);
		expect(allowlistProblems(doubled).length).toBe(1);
	});

	test('the freeze is pinned in code: a hand-grown entry is red', () => {
		expect(ALLOWLIST.summary).toEqual(buildAllowlist(ALLOWLIST.components).summary);
		for (const key of ['components', 'members', 'lazy_edges'] as const)
			expect(ALLOWLIST.summary[key]).toBe(LAZY_SCC_CEILING[key]);
		const [first, ...rest] = ALLOWLIST.components as [LazySccEntry, ...LazySccEntry[]];
		const grown = { ...first, lazy_edges: [...first.lazy_edges, `${A} -> ${B}`] };
		// Typed into the JSON, summary left alone: the summary disagrees.
		const handEdited = { ...ALLOWLIST, components: [grown, ...rest] };
		expect(ceilingProblems(handEdited).some((line) => line.includes('summary.lazy_edges'))).toBe(
			true,
		);
		// Summary "fixed" too: the code-pinned ceiling still holds.
		const rebuilt = buildAllowlist([grown, ...rest], ALLOWLIST.raises);
		expect(ceilingProblems(rebuilt).some((line) => line.includes('code-pinned ceiling'))).toBe(
			true,
		);
		// A shrink must lower the ceiling too: slack would admit a hand-raise up to it.
		const shrunk = buildAllowlist(rest, ALLOWLIST.raises);
		expect(ceilingProblems(shrunk).some((line) => line.includes('lower it'))).toBe(true);
	});

	test('planted: a lazy cycle goes red unless allowlisted; growth past the entry goes red', () => {
		expect(KNOTS_UNLISTED.filter((planted) => planted.expect === 'red').length).toBeGreaterThan(3);
		expect(plantedMismatches(KNOTS_UNLISTED, knotJudge(EMPTY))).toEqual([]);
		expect(plantedMismatches(KNOTS_LISTED, knotJudge(AB))).toEqual([]);
	});

	test('the writer: a shrunk knot keeps its reason flaglessly; a new one needs the flag and a reason', () => {
		const previous = { kind: 'ok' as const, allowlist: AB };
		const shrunk = allowlistDecision(previous, [], { allowRegression: false, reason: null });
		expect(shrunk.write && shrunk.allowlist.components.length).toBe(0);
		const kept = allowlistDecision(previous, [knot([A, B], [B_TO_A])], {
			allowRegression: false,
			reason: null,
		});
		expect(kept.write && kept.allowlist.components[0]?.reason).toBe(KNOT_REASON);
		const lostEdge = sccDrift([knot([A, B], [])], AB);
		expect(lostEdge.improvements.length).toBe(1);
		const edged = [knot([A, B], [B_TO_A, `${A} -> ${B}`])];
		expect(sccDrift(edged, AB).regressions.length).toBe(1);
		expect(allowlistDecision(previous, edged, { allowRegression: false, reason: null }).write).toBe(
			false,
		);
		const admitted = allowlistDecision(previous, edged, {
			allowRegression: true,
			reason: KNOT_REASON,
		});
		expect(admitted.write && admitted.allowlist.raises.length).toBe(1);
		const fresh = [knot([A, C])];
		expect(allowlistDecision(previous, fresh, { allowRegression: false, reason: null }).write).toBe(
			false,
		);
		expect(
			allowlistDecision(previous, fresh, { allowRegression: true, reason: 'later' }).write,
		).toBe(false);
		expect(
			allowlistDecision(previous, fresh, { allowRegression: true, reason: KNOT_REASON }).write,
		).toBe(true);
		const conflicted = allowlistDecision({ kind: 'unparseable', error: 'x' }, [], {
			allowRegression: true,
			reason: KNOT_REASON,
		});
		expect(conflicted.write).toBe(false);
	});
});

const CYCLE_TAG = '// lazy:cycle the chokepoint calls up-stack once per request\n';
const CYCLE_PLANTS: readonly PlantedCase[] = [
	{
		name: 'lazy:cycle on an edge that closes a static cycle',
		expect: 'clean',
		files: {
			[A]: `${CYCLE_TAG}export const f = () => import('./b.ts');`,
			[B]: "import { a } from './c.ts'; export const b = 1;",
			[C]: "export { f as a } from './a.ts';",
		},
	},
	{
		name: 'lazy:cycle on an acyclic edge (a static import would do)',
		expect: 'red',
		files: {
			[A]: `${CYCLE_TAG}export const f = () => import('./b.ts');`,
			[B]: 'export const b = 1;',
		},
	},
	{
		name: 'lazy:cycle whose only way back is itself lazy',
		expect: 'red',
		files: {
			[A]: `${CYCLE_TAG}export const f = () => import('./b.ts');`,
			[B]: "export const g = () => import('./a.ts');",
		},
	},
	{
		name: 'lazy:boundary on an import that crosses into another subsystem',
		expect: 'clean',
		files: {
			[A]: "// lazy:boundary core reaches the diffusion facade lazily\nexport const f = () => import('../../diffusion/api/zz.ts');",
			'src/diffusion/api/zz.ts': 'export const z = 1;',
		},
	},
	{
		name: 'lazy:boundary on an intra-core import (no boundary crossed)',
		expect: 'red',
		files: {
			[A]: "// lazy:boundary the sibling module is loaded lazily\nexport const f = () => import('./b.ts');",
			[B]: 'export const b = 1;',
		},
	},
	{
		name: 'lazy:warmup outside src/server.ts',
		expect: 'red',
		files: {
			[A]: "// lazy:warmup evaluate the graph before listening\nexport const f = () => import('./b.ts');",
			[B]: 'export const b = 1;',
		},
	},
	{
		name: 'lazy:warmup in src/server.ts',
		expect: 'clean',
		files: {
			'src/server.ts':
				"// lazy:warmup evaluate the graph before listening\nexport const f = () => import('./core/zz/b.ts');",
			[B]: 'export const b = 1;',
		},
	},
];

describe('lazy SCC — leg C: a verifiable rationale is TRUE (cycle, boundary, warmup)', () => {
	test('zero tolerance: every lazy:cycle closes a static cycle, every lazy:boundary crosses a subsystem, lazy:warmup lives in src/server.ts', () => {
		expect(
			mistaggedRationales(CORPUS),
			'A `lazy:cycle` tag on an import whose target never reaches the importer statically: ' +
				'no cycle would close — import it statically, or name the real rationale.',
		).toEqual([]);
	});

	test('planted: a false cycle, boundary or warmup tag is red; a true one is clean', () => {
		const judge = (sources: ReadonlyMap<string, string>) =>
			mistaggedRationales([...sources].map(([file, source]) => ({ file, source })));
		expect(plantedMismatches(CYCLE_PLANTS, judge)).toEqual([]);
	});
});

describe('lazy SCC — leg B: every dynamic import states its rationale', () => {
	test('zero tolerance: no malformed lazy: tag', () => {
		expect(
			TAG_DRIFT.problems,
			'A lazy: tag outside the grammar (engineering/CONVENTIONS.md §2): ' +
				'`lazy:<cycle|boundary|cold|warmup> <reason of three words or more>`.',
		).toEqual([]);
	});

	test('no file holds more untagged import() sites than its frozen entry (new files: 0)', () => {
		expect(
			TAG_DRIFT.regressions,
			'A NEW dynamic import without a rationale tag. Import statically, or tag it with the ' +
				'CONVENTIONS §2 rationale it serves.',
		).toEqual([]);
		expect(
			TAG_DRIFT.relocated,
			`Moved sites — bank with ${TAG_FIX} --reason "<what moved where>"`,
		).toEqual([]);
		expect(TAG_DRIFT.stale, `Re-freeze: ${TAG_FIX}`).toEqual([]);
		expect(TAG_DRIFT.summary, `Re-freeze: ${TAG_FIX}`).toEqual([]);
		expect(TAG_DRIFT.vacuity).toEqual([]);
	});

	test('rationale 4 (boot warm-up) lives in one file at most', () => {
		const warmup = new Set(
			CORPUS.flatMap(({ file, source }) =>
				dynamicImportSites(file, source)
					.filter((site) => site.rationale === 'warmup')
					.map((site) => site.file),
			),
		);
		expect([...warmup].length).toBeLessThanOrEqual(1);
	});

	test('planted: the tag grammar and its placement', () => {
		expect(TAG_PLANTS.filter((planted) => planted.expect === 'red').length).toBeGreaterThan(4);
		expect(plantedMismatches(TAG_PLANTS, tagJudge)).toEqual([]);
	});
});

describe('lazy SCC — the writer refuses by exit code', () => {
	const scratch = mkdtempSync(join(tmpdir(), 'lazy_scc_'));
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));

	test('a conflicted allowlist is read as unparseable and refused, flag or not, without writing', () => {
		const conflicted = join(scratch, 'conflicted.json');
		const conflict = '<<<<<<< HEAD\n{"components":[]}\n=======\n{}\n>>>>>>> theirs\n';
		writeFileSync(conflicted, conflict);
		expect(readAllowlist(conflicted).kind).toBe('unparseable');
		const absent = join(scratch, 'absent.json');
		expect(readAllowlist(absent).kind).toBe('absent');
		const writer = (path: string, ...flags: string[]) =>
			Bun.spawnSync(
				[
					'bun',
					'run',
					'scripts/source_census_baseline.ts',
					'lazy_scc_allowlist',
					'--update',
					'--own',
					'src/,tools/',
					...flags,
					'--baseline',
					path,
				],
				{ cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
			);
		const forced = writer(conflicted, '--allow-regression', '--reason', KNOT_REASON);
		expect(forced.exitCode).toBe(1);
		expect(forced.stderr.toString()).toContain('is unparseable');
		expect(readFileSync(conflicted, 'utf8')).toBe(conflict);
		// An absent allowlist is a bootstrap: every knot is new, so a flagless write refuses.
		const bootstrap = writer(absent);
		expect(bootstrap.exitCode).toBe(1);
		expect(bootstrap.stderr.toString()).toContain('new or grown lazy knot');
		expect(existsSync(absent)).toBe(false);
	}, 60_000);
});
