/**
 * PATH-CONFINEMENT CENSUS (plan CODE_QUALITY_PLAN.md Q5.3, the freeze) — "is this path
 * inside that directory?" has ONE judge, `resolveInside` (src/core/security/path_confinement.ts);
 * the inline answers that predate it may only shrink.
 *
 * Each inline `full.startsWith(root + sep)` decides for itself whether symlinks count,
 * whether the root itself does, and WHEN to ask — and P2-3 was exactly that: the static
 * server asked before it appended `index.html`, so the file it opened was never judged.
 *
 * WHAT IS MEASURED (scripts/lib/source_census.ts `pathConfinementCensus`, Babel AST) over
 * src/** and tools/<tool>/server/**, the judge itself exempt: every `startsWith` whose
 * argument (below parentheses / `!` / casts) is a prefix ENDING IN THE PATH SEPARATOR —
 * `root + sep`, `` `${root}${sep}` ``, `path.sep`, `sep` imported under any alias from
 * node:path (posix / win32 included) — and every `startsWith('..')` / `` `..${sep}` ``, the
 * `relative()`-escape test.
 *
 * SHRINK-ONLY per file (engineering/path_confinement_baseline.json); an unlisted file is
 * capped at 0; a stale entry is red; relocation is banked by fingerprint with a `--reason`.
 * The total is pinned in code (`totalCeiling`) and must EQUAL the frozen total.
 *
 * A `const` bound to such a prefix (`const prefix = root + sep; f.startsWith(prefix)` — the
 * judge's own idiom) counts at the `startsWith`; the binding is matched by NAME across the
 * file (a shadowing name is over-read, never missed).
 *
 * HONEST LIMITS: a prefix ending in a LITERAL '/' (`` `${root}/` ``) is not counted — that
 * spelling is overwhelmingly URL routing and manifest-key matching in this tree, and a
 * census that counts routes would be a census of noise; a SEPARATOR-LESS prefix
 * (`source.startsWith(dir)` — also open to a sibling-prefix escape; e.g.
 * src/core/media/ingest/staged_thumbnail.ts) is indistinguishable from any string prefix
 * test and is not seen; `const S = sep` re-bound locally, a `let` prefix,
 * `relative(...).split(sep)[0] === '..'`, `indexOf(root) === 0` and a regex test are not
 * seen. The census stops the visible debt growing; the judge's own truth table
 * (path_confinement_native.test.ts) is what proves the rule.
 *
 * HERMETIC: working-tree reads of src/ + tools/ (on a clean clone, the commit) + one
 * `git ls-files`. Imports nothing from src/.
 */

import { describe, expect, test } from 'bun:test';
import { parse } from '@babel/parser';
import { computeDrift, loadBaseline } from '../../scripts/lib/per_file_ratchet.ts';
import {
	PATH_CONFINEMENT_JUDGE,
	pathConfinementCensus,
	perFileCensus,
	runCensus,
} from '../../scripts/lib/source_census.ts';
import { walkAst } from '../helpers/ast_walk.ts';
import {
	ENGINE_SERVER_FLOOR,
	engineServerFiles,
	isEngineServerPath,
	type PlantedCase,
	plantedMismatches,
	trackedEngineFiles,
	trackedGap,
} from '../helpers/door_census.ts';

const CENSUS = perFileCensus('path_confinement_baseline');
const CORPUS = engineServerFiles();
const RUN = runCensus(CENSUS, CORPUS);
const BASELINE = loadBaseline(CENSUS);
const DRIFT = computeDrift(CENSUS, RUN, BASELINE, ENGINE_SERVER_FLOOR);
const FIX = `bun run scripts/source_census_baseline.ts ${CENSUS.id} --update`;

function judge(sources: ReadonlyMap<string, string>): string[] {
	return [...sources].flatMap(([file, source]) =>
		pathConfinementCensus(file, source).sites.map((site) => `${site.line}: ${site.what}`),
	);
}

const plant = (name: string, expect: PlantedCase['expect'], source: string): PlantedCase => ({
	name,
	expect,
	files: { 'src/core/zz_planted/confine.ts': source },
});

const SEP = "import { join, sep } from 'node:path';\n";

const PLANTED: readonly PlantedCase[] = [
	plant('root + sep', 'red', `${SEP}if (!full.startsWith(root + sep)) throw x;`),
	plant('template root/sep', 'red', `${SEP}const ok = full.startsWith(\`\${root}\${sep}\`);`),
	plant('path.sep', 'red', "import path from 'node:path';\nconst ok = f.startsWith(r + path.sep);"),
	plant(
		'aliased sep import',
		'red',
		"import { sep as S } from 'node:path';\nconst ok = f.startsWith(r + S);",
	),
	plant(
		'posix sep',
		'red',
		"import { sep } from 'node:path/posix';\nconst ok = f.startsWith(r + sep);",
	),
	plant('parenthesised + cast', 'red', `${SEP}const ok = f.startsWith((r + sep) as string);`),
	plant('optional call', 'red', `${SEP}const ok = f?.startsWith(r + sep);`),
	plant(
		'resolved inline',
		'red',
		`${SEP}const ok = resolve(f).startsWith(\`\${resolve(d)}\${sep}\`);`,
	),
	plant('relative escape', 'red', "const out = relative(root, p).startsWith('..');"),
	plant(
		'relative escape, bound',
		'red',
		"const rel = relative(root, p);\nconst out = rel.startsWith('..');",
	),
	plant('relative escape, template', 'red', `${SEP}const out = rel.startsWith(\`..\${sep}\`);`),
	plant(
		'a local named sep that is not the separator',
		'clean',
		"const sep = '-';\nconst ok = f.startsWith(r + sep);",
	),
	plant('a URL prefix', 'clean', "const ok = url.pathname.startsWith('/dedalo/lib/');"),
	plant(
		'a literal slash prefix (an honest limit)',
		'clean',
		'const ok = key.startsWith(`${root}/`);',
	),
	plant('sep not last', 'clean', `${SEP}const ok = f.startsWith(sep + r);`),
	plant('the judge', 'clean', 'const p = resolveInside(root, rel, { realpath: true });'),
	plant('a dotted name', 'clean', "const ok = name.startsWith('.');"),
];

describe('path-confinement census — the corpus', () => {
	test('the walk sees the engine server corpus (anti-vacuity floor), ⊇ git ls-files', () => {
		expect(CORPUS.length).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		expect(RUN.scanned).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		expect(trackedGap(CORPUS, trackedEngineFiles(), isEngineServerPath)).toEqual([]);
	});

	test('the judge is the one exemption, and it exists in the corpus', () => {
		expect([...(CENSUS.exempt ?? [])]).toEqual([PATH_CONFINEMENT_JUDGE]);
		expect(CORPUS.some((entry) => entry.file === PATH_CONFINEMENT_JUDGE)).toBe(true);
	});

	test('the P2-3 lib site holds no inline test (its behaviour: path_confinement_native)', () => {
		expect(RUN.counts.get('src/core/client_libs/serving.ts') ?? 0).toBe(0);
	});
});

describe('path-confinement census — the ratchet', () => {
	test('no file holds more inline confinement tests than its frozen entry (new files: 0)', () => {
		expect(
			DRIFT.regressions,
			'A NEW inline path-confinement test. Ask the one judge instead: ' +
				'resolveInside(root, target, { realpath }) from src/core/security/path_confinement.ts ' +
				`(judge the FINAL path). Raising an entry is a deliberate act: ${FIX} --allow-regression --reason "<why>".`,
		).toEqual([]);
	});

	test('the baseline matches reality: no stale entry, the frozen summary agrees', () => {
		expect(DRIFT.relocated, `Moved sites — bank with ${FIX} --reason "<what moved where>"`).toEqual(
			[],
		);
		expect(DRIFT.stale, `Re-freeze: ${FIX}`).toEqual([]);
		expect(DRIFT.summary, `Re-freeze: ${FIX}`).toEqual([]);
		expect(DRIFT.vacuity).toEqual([]);
		expect(BASELINE.summary.total, 'the ceiling equals the frozen total').toBe(CENSUS.totalCeiling);
	});
});

describe('path-confinement census — planted violations', () => {
	test('every red tree goes red and every clean tree stays clean', () => {
		expect(PLANTED.filter((planted) => planted.expect === 'red').length).toBeGreaterThan(5);
		expect(plantedMismatches(PLANTED, judge)).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// Q5.5 — NAME GRAMMAR CENSUS (inline anchored identifier regex literals)
// ---------------------------------------------------------------------------

const NAME_GRAMMAR_REGISTRY = 'src/core/security/name_grammar.ts';

/** Shrink-only ceiling of inline anchored identifier regex literals outside the registry. */
const NAME_GRAMMAR_INLINE_CEILING = 146;

/** Pure anchored character-class identifier regex literals (`^[...]+$`, `^[...]{n}$`, ...). */
const INLINE_NAME_GRAMMAR_RE = /^\^(\[[A-Za-z0-9_.\-:]+](?:\+|\*|\{\d+(?:,\d*)?\})?)+\$$/;

function inlineNameGrammarHits(file: string, source: string): string[] {
	if (file === NAME_GRAMMAR_REGISTRY) return [];
	const hits: string[] = [];
	const ast = parse(source, { sourceType: 'module', plugins: ['typescript'] });
	walkAst(ast, [], (node) => {
		if (
			node.type === 'RegExpLiteral' &&
			typeof node.pattern === 'string' &&
			INLINE_NAME_GRAMMAR_RE.test(node.pattern)
		) {
			const line = (node as { loc?: { start?: { line?: number } } }).loc?.start?.line ?? 0;
			hits.push(`${file}:${line}: /${node.pattern}/${String(node.flags ?? '')}`);
		}
	});
	return hits;
}

function judgeNameGrammar(sources: ReadonlyMap<string, string>): string[] {
	return [...sources].flatMap(([file, source]) => inlineNameGrammarHits(file, source));
}

const NAME_GRAMMAR_PLANTED: readonly PlantedCase[] = [
	{
		name: 'inline sha256 regex outside registry',
		expect: 'red',
		files: { 'src/core/zz_planted/name.ts': 'export const ok = /^[0-9a-f]{64}$/.test(v);' },
	},
	{
		name: 'inline segment regex outside registry',
		expect: 'red',
		files: { 'src/core/zz_planted/seg.ts': 'const RE = /^[A-Za-z0-9_.-]+$/;\nexport { RE };' },
	},
	{
		name: 'inline instance regex outside registry',
		expect: 'red',
		files: {
			'tools/tool_zz_planted/server/index.ts':
				'export const check = (s: string) => /^[a-z][a-z0-9_]{1,31}$/.test(s);',
		},
	},
	{
		name: 'registry file itself is exempt',
		expect: 'clean',
		files: {
			[NAME_GRAMMAR_REGISTRY]: 'export const NAME_GRAMMARS = { sha256Hex: /^[0-9a-f]{64}$/ };',
		},
	},
	{
		name: 'using isValidName helper stays clean',
		expect: 'clean',
		files: { 'src/core/zz_planted/ok.ts': "export const ok = isValidName('sha256Hex', v);" },
	},
	{
		name: 'non-identifier anchored path regex stays clean',
		expect: 'clean',
		files: { 'src/core/zz_planted/url.ts': 'export const ok = /^\\/api\\/v1\\//.test(p);' },
	},
];

describe('name-grammar census (Q5.5) — inline anchored identifier regexes', () => {
	test('inline anchored identifier regex count stays at or below the shrink-only ceiling', () => {
		expect(CORPUS.length).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		expect(CORPUS.some((entry) => entry.file === NAME_GRAMMAR_REGISTRY)).toBe(true);
		const hits = CORPUS.flatMap(({ file, source }) => inlineNameGrammarHits(file, source));
		expect(
			hits.length,
			`Inline anchored identifier regexes (${hits.length}) exceeded NAME_GRAMMAR_INLINE_CEILING (${NAME_GRAMMAR_INLINE_CEILING}). ` +
				`Reuse src/core/security/name_grammar.ts (isValidName / NAME_GRAMMARS). First hits:\n${hits.slice(0, 10).join('\n')}`,
		).toBeLessThanOrEqual(NAME_GRAMMAR_INLINE_CEILING);
	});

	test('planted inline regex is caught while name_grammar.ts is exempt', () => {
		expect(NAME_GRAMMAR_PLANTED.filter((c) => c.expect === 'red').length).toBeGreaterThan(2);
		expect(plantedMismatches(NAME_GRAMMAR_PLANTED, judgeNameGrammar)).toEqual([]);
	});
});
