/**
 * JSON.PARSE CAST CENSUS (plan CODE_QUALITY_PLAN.md Q5.7, the freeze) — a parsed document
 * is DECODED at the boundary, never asserted to a type; the assertions that predate the
 * rule may only shrink.
 *
 * `JSON.parse` returns `any`. `JSON.parse(text) as Manifest` tells the compiler a shape
 * nobody checked: a truncated file, a hand-edited config or a hostile upload flows on
 * typed as valid until something downstream misreads it. The fix (Q5.7's later step) is
 * `decodeJson(text, schema)` with a typed outcome; this gate stops the debt growing first.
 *
 * WHAT IS MEASURED (scripts/lib/source_census.ts `jsonParseCastCensus`, Babel AST) over
 * src/** and tools/<tool>/server/**: the OUTCOME, not a spelling — every `JSON.parse(...)`
 * whose `any` is not made honest where it lands. Climbing through parentheses, `!` and
 * `satisfies` (which keep the type): a cast to anything but `unknown` ASSERTS a type (`as T`,
 * `<T>`, `as unknown as T`); otherwise the landing decides — a binding (`const v: T =`,
 * `const v =` with its implicit `any`, a class field), a return, a member read, an operand
 * all leak `any`. HONEST: `as unknown` / `: unknown`, a CALL ARGUMENT (handed to a decoder),
 * a discarded statement (a validity check). `JSON.parse` handed on as a function
 * (`.map(JSON.parse)`, `const p = JSON.parse`, `const { parse } = JSON`) counts too; `JSON?.parse`,
 * `JSON.parse?.()` and `globalThis.JSON.parse` are the same door. Splitting the cast onto a second
 * line (`const raw = JSON.parse(t); raw as T`) does not escape it: the untyped binding counts.
 *
 * SHRINK-ONLY per file (engineering/json_parse_cast_baseline.json); an unlisted file is
 * capped at 0; a stale entry is red; a site's identity is its fingerprint, so code that
 * MOVES between files is banked with a `--reason`, while a new site is growth. The total is
 * pinned in code (`totalCeiling`) and must EQUAL the frozen total.
 *
 * HONEST LIMITS: a call argument is presumed a decoder — the callee's parameter type is not
 * read, so `use(JSON.parse(x))` into a typed parameter leaks unseen; only the pass-throughs
 * `Object.freeze` / `structuredClone` / `Promise.resolve` are climbed through (their result
 * lands like the parse's own). The census is `JSON.parse` only (plan Q5.7): `await
 * res.json() as T` is the same unchecked assertion and is not counted. Once honest (`as
 * unknown`, `: unknown`), a later cast of that value is any other unchecked cast, not this
 * census's. A generic wrapper (`function parseJsonLine<T>(s): T { return JSON.parse(s) as T
 * }`) counts ONCE, at its parse: its callers each get an unchecked `T`, uncounted.
 *
 * HERMETIC: working-tree reads of src/ + tools/ (on a clean clone, the commit) + one
 * `git ls-files`. Imports nothing from src/.
 */

import { describe, expect, test } from 'bun:test';
import { computeDrift, loadBaseline } from '../../scripts/lib/per_file_ratchet.ts';
import { jsonParseCastCensus, perFileCensus, runCensus } from '../../scripts/lib/source_census.ts';
import {
	ENGINE_SERVER_FLOOR,
	engineServerFiles,
	isEngineServerPath,
	type PlantedCase,
	plantedMismatches,
	trackedEngineFiles,
	trackedGap,
} from '../helpers/door_census.ts';

const CENSUS = perFileCensus('json_parse_cast_baseline');
const CORPUS = engineServerFiles();
const RUN = runCensus(CENSUS, CORPUS);
const BASELINE = loadBaseline(CENSUS);
const DRIFT = computeDrift(CENSUS, RUN, BASELINE, ENGINE_SERVER_FLOOR);
const FIX = `bun run scripts/source_census_baseline.ts ${CENSUS.id} --update`;

function judge(sources: ReadonlyMap<string, string>): string[] {
	return [...sources].flatMap(([file, source]) =>
		jsonParseCastCensus(file, source).sites.map((site) => `${site.line}: ${site.what}`),
	);
}

const plant = (name: string, expect: PlantedCase['expect'], source: string): PlantedCase => ({
	name,
	expect,
	files: { 'src/core/zz_planted/parse.ts': source },
});

const PLANTED: readonly PlantedCase[] = [
	plant('as T', 'red', 'const m = JSON.parse(text) as Manifest;'),
	plant('angle-bracket assertion', 'red', 'const m = <Manifest>JSON.parse(text);'),
	plant('as unknown as T', 'red', 'const m = JSON.parse(text) as unknown as Manifest;'),
	plant('parenthesised', 'red', 'const m = (JSON.parse(text)) as Manifest;'),
	plant(
		'through Object.freeze, asserted',
		'red',
		'const m = Object.freeze(JSON.parse(text)) as Manifest;',
	),
	plant(
		'through structuredClone, bound untyped',
		'red',
		'const m = structuredClone(JSON.parse(text));',
	),
	plant(
		'through Promise.resolve, honest',
		'clean',
		'const m = Promise.resolve(JSON.parse(text)) as unknown;',
	),
	plant('as an inline object type', 'red', 'const m = JSON.parse(text) as { a: number };'),
	plant('as any', 'red', 'const m = JSON.parse(text) as any;'),
	plant('an annotated binding', 'red', 'const m: Manifest = JSON.parse(text);'),
	plant('an annotated class field', 'red', 'class X { m: Manifest = JSON.parse(text); }'),
	plant('a computed member read', 'red', "const m = JSON['parse'](text) as Manifest;"),
	plant('unannotated: implicit any flows on', 'red', 'const m = JSON.parse(text); use(m);'),
	plant(
		'the cast split onto a second line',
		'red',
		'const raw = JSON.parse(text); const m = raw as Manifest;',
	),
	plant('non-null then cast', 'red', 'const m = JSON.parse(text)! as Manifest;'),
	plant(
		'satisfies then cast',
		'red',
		'const m = (JSON.parse(text) satisfies unknown) as Manifest;',
	),
	plant('returned untyped', 'red', 'function f(t: string) { return JSON.parse(t); }'),
	plant('a member read off the parse', 'red', 'const v = JSON.parse(text).version;'),
	plant('JSON.parse aliased', 'red', 'const p = JSON.parse; p(text);'),
	plant('JSON.parse handed on as a callback', 'red', 'const rows = lines.map(JSON.parse);'),
	plant(
		'destructured off JSON',
		'red',
		'const { parse } = JSON; const m = parse(text) as Manifest;',
	),
	plant('destructured and renamed', 'red', 'const { parse: p } = JSON;'),
	plant('optional-chained', 'red', 'const m = JSON?.parse(text) as Manifest;'),
	plant('optional call', 'red', 'const m = JSON.parse?.(text) as Manifest;'),
	plant('read off globalThis', 'red', 'const m = globalThis.JSON.parse(text) as Manifest;'),
	plant('another member destructured', 'clean', 'const { stringify } = JSON;'),
	plant('as unknown alone', 'clean', 'const m = JSON.parse(text) as unknown;'),
	plant('non-null then as unknown', 'clean', 'const m = JSON.parse(text)! as unknown;'),
	plant(
		'satisfies then as unknown',
		'clean',
		'const m = (JSON.parse(text) satisfies unknown) as unknown;',
	),
	plant('annotated unknown', 'clean', 'const m: unknown = JSON.parse(text);'),
	plant(
		'returned as unknown',
		'clean',
		'function f(t: string) { return JSON.parse(t) as unknown; }',
	),
	plant('handed to a decoder', 'clean', 'const m = Manifest.parse(JSON.parse(text));'),
	plant('a discarded validity check', 'clean', 'try { JSON.parse(text); } catch {}'),
	plant(
		'decoded through a schema',
		'clean',
		'const m = Manifest.parse(JSON.parse(text) as unknown);',
	),
	plant('another parse', 'clean', 'const d = Date.parse(text) as number;'),
];

describe('JSON.parse cast census — the corpus', () => {
	test('the walk sees the engine server corpus (anti-vacuity floor), ⊇ git ls-files', () => {
		expect(CORPUS.length).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		expect(RUN.scanned).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		expect(trackedGap(CORPUS, trackedEngineFiles(), isEngineServerPath)).toEqual([]);
	});
});

describe('JSON.parse cast census — the ratchet', () => {
	test('no file holds more undecoded JSON.parse results than its frozen entry (new files: 0)', () => {
		expect(
			DRIFT.regressions,
			'A NEW `JSON.parse(...)` whose `any` leaks. Parse to `unknown` and decode it with a ' +
				'schema at the boundary (zod is in the tree). Raising an entry is a deliberate act: ' +
				`${FIX} --allow-regression --reason "<why>".`,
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

describe('JSON.parse cast census — planted violations', () => {
	test('every red tree goes red and every clean tree stays clean', () => {
		expect(PLANTED.filter((planted) => planted.expect === 'red').length).toBeGreaterThan(5);
		expect(plantedMismatches(PLANTED, judge)).toEqual([]);
	});
});
