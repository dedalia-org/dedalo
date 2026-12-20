/**
 * DOUBLE-CAST CENSUS (plan CODE_QUALITY_PLAN.md Q3.4, the freeze) — a value is never
 * re-typed with the type system switched off; the type-erasing assertions that predate the
 * rule may only shrink, and the read path's may never grow at all.
 *
 * `x as T` is checked: the compiler refuses an assertion between two unrelated types.
 * `x as unknown as T` is not: the first step erases what the compiler knows, so the second
 * can name any type. `x as never` / `x as any` do the same in ONE step — both assign
 * anywhere. Every such site is a place the type system was switched off rather than
 * consulted; the read path carried a dozen where two ddo shapes met, and Q3.4's GoverningDdo
 * removed them by giving the internal shape its own type.
 *
 * WHAT IS MEASURED (scripts/lib/source_census.ts `doubleCastCensus`, Babel AST) over
 * src/** and tools/<tool>/server/**, both assertion forms (`as T`, `<T>`):
 *   - a DOUBLE CAST — a cast to a type whose operand, below the parentheses, `!` and
 *     `satisfies` that keep a type, is a cast to an ERASING type: `x as unknown as T`,
 *     `<T>(<unknown>x)`, `(x as any) as T`, `(x as never)! as T`;
 *   - a SINGLE cast to `any` or `never` — `use(x as never)`, `const d: T = <any>x` — or to a
 *     type holding `any` (`as any[]`, `as Record<string, any>`);
 *   - an ERASURE DOOR — a declared type that exists to be cast through: an alias of an erasing
 *     type or of one holding `any` (`type Raw = unknown`), an identity generic (`type Box<T> =
 *     T`), an empty interface. The census reads one file, so a door imported from another
 *     module is invisible at the cast; the DECLARATION is the site.
 * An ERASING type is `unknown`, `any`, `never`, a top object type (`{}`, `object`, `Object`
 * — every object type is comparable with it), a union / intersection that reduces to one
 * (`unknown | null`, `T & never`, `unknown & {}`), a built-in wrapper or array of one
 * (`Partial<unknown>`, `NonNullable<unknown>`, `unknown[]`, `Array<unknown>`), or the file's
 * own alias of one, resolved by SCOPE (the nearest declaring block outward; a type parameter
 * of the same name shadows it), chains followed, a generic alias read with its arguments
 * substituted (`type Nullable<T> = T | null` passed unknown), an alias cycle solved to a
 * fixpoint; an empty interface that merges with a declaration ADDING members is not `{}`
 * (a merge of empties, a class with only statics or a bare constructor, or a namespace still
 * is). A chain
 * counts once per re-typing step: the inner step of a double cast is not counted again, unless
 * the cast around it only erases to `unknown` / `{}` (honest alone) — wrapping an erasure never
 * hides it. HONEST: `x as unknown` / `x as {}` alone (it must be narrowed before use), and a
 * double cast INTO a type that is not `any` / `never` (`x as unknown as {}`).
 *
 * SHRINK-ONLY per file (engineering/double_cast_baseline.json); an unlisted file is capped
 * at 0; a stale entry is red; a site's identity is its fingerprint, so code that MOVES
 * between files is banked with a `--reason`, while a new site is growth — and trading a
 * double cast for a single `as never` is a new site, not a fix. The total is pinned in code
 * (`totalCeiling`) and must EQUAL the frozen total. ZERO-TIER: src/core/section/read.ts — its
 * count is pinned in code (`zeroTierCeiling`) and the writer refuses to raise it even with
 * `--allow-regression`.
 *
 * HONEST LIMITS: the census is the erasure as ONE expression. Erasing into a binding or an
 * `unknown` parameter and asserting later (`const u: unknown = x; u as T`) is the ordinary
 * decode-then-narrow shape and is not counted — telling the two apart needs the checker, not
 * the AST. Likewise the checker's other territory: a cast through a WIDER real type (`x as
 * Record<string, unknown> as T`, a base interface — a step the compiler checked for
 * comparability), a value already typed `any` (`declare const a: any; x as typeof a as T`, a
 * parameter typed `any`), and a generic helper `function cast<T>(x: unknown): T { return x
 * as T }` whose callers are laundered through one uncounted site. `JSON.parse(text) as
 * unknown as T` is counted here AND by json_parse_cast_census: two different debts on one site.
 *
 * HERMETIC: working-tree reads of src/ + tools/ (on a clean clone, the commit) + one
 * `git ls-files`. Imports nothing from src/.
 */

import { describe, expect, test } from 'bun:test';
import {
	computeDrift,
	loadBaseline,
	type PerFileBaseline,
	updateDecision,
} from '../../scripts/lib/per_file_ratchet.ts';
import {
	type CensusRun,
	doubleCastCensus,
	perFileCensus,
	runCensus,
} from '../../scripts/lib/source_census.ts';
import {
	ENGINE_SERVER_FLOOR,
	engineServerFiles,
	isEngineServerPath,
	type PlantedCase,
	plantedMismatches,
	trackedEngineFiles,
	trackedGap,
} from '../helpers/door_census.ts';

const CENSUS = perFileCensus('double_cast_baseline');
const CORPUS = engineServerFiles();
const RUN = runCensus(CENSUS, CORPUS);
const BASELINE = loadBaseline(CENSUS);
const DRIFT = computeDrift(CENSUS, RUN, BASELINE, ENGINE_SERVER_FLOOR);
const FIX = `bun run scripts/source_census_baseline.ts ${CENSUS.id} --update`;
const READ_PATH = 'src/core/section/read.ts';

function judge(sources: ReadonlyMap<string, string>): string[] {
	return [...sources].flatMap(([file, source]) =>
		doubleCastCensus(file, source).sites.map((site) => `${site.line}: ${site.what}`),
	);
}

const plant = (name: string, expect: PlantedCase['expect'], source: string): PlantedCase => ({
	name,
	expect,
	files: { 'src/core/planted/cast.ts': source },
});

const PLANTED: readonly PlantedCase[] = [
	plant('as unknown as T', 'red', 'const d = row as unknown as Ddo;'),
	plant('angle brackets, both steps', 'red', 'const d = <Ddo>(<unknown>row);'),
	plant('angle bracket over as unknown', 'red', 'const d = <Ddo>(row as unknown);'),
	plant('as T over angle-bracket unknown', 'red', 'const d = (<unknown>row) as Ddo;'),
	plant('parenthesised', 'red', 'const d = (row as unknown) as Ddo;'),
	plant('through any', 'red', 'const d = row as any as Ddo;'),
	plant('through never', 'red', 'const d = row as never as Ddo;'),
	plant('a non-null between the steps', 'red', 'const d = (row as unknown)! as Ddo;'),
	plant(
		'a satisfies between the steps',
		'red',
		'const d = ((row as unknown) satisfies unknown) as Ddo;',
	),
	plant('into an inline object type', 'red', 'const d = row as unknown as { tipo: string };'),
	plant('as a call argument', 'red', 'use(row as unknown as Ddo);'),
	plant('returned', 'red', 'function f(r: Row) { return r as unknown as Ddo; }'),
	plant('in a class field', 'red', 'class X { d = row as unknown as Ddo; }'),
	plant('a member read off it', 'red', 'const t = (row as unknown as Ddo).tipo;'),
	plant('the null-row shape', 'red', 'const r = { section_id: null as unknown as number };'),
	plant('a single cast to never', 'red', 'use(row as never);'),
	plant('a single cast to any', 'red', 'const d: Ddo = row as any;'),
	plant('a single angle-bracket never', 'red', 'const d: Ddo = <never>row;'),
	plant('into any through unknown', 'red', 'const a = row as unknown as any;'),
	plant('through an empty object type', 'red', 'const d = row as {} as Ddo;'),
	plant('through object', 'red', 'const d = row as object as Ddo;'),
	plant('through Object', 'red', 'const d = row as Object as Ddo;'),
	plant('through a union holding unknown', 'red', 'const d = row as (unknown | null) as Ddo;'),
	plant('a single cast to an array of any', 'red', 'const rows = list as any[];'),
	plant('a single cast to a record of any', 'red', 'const m = row as Record<string, any>;'),
	plant('a single cast to an intersection with never', 'red', 'use(row as Ddo & never);'),
	plant('through an all-erasing intersection', 'red', 'const d = row as (unknown & {}) as Ddo;'),
	plant('through unknown & unknown', 'red', 'const d = row as (unknown & unknown) as Ddo;'),
	plant('through a record of any', 'red', 'const d = row as Record<string, any> as Ddo;'),
	plant('through an array of any', 'red', 'const d = row as any[] as Ddo[];'),
	plant('never wrapped in an honest unknown', 'red', 'const u = row as never as unknown;'),
	plant(
		'an erasing alias declared (a door another module can import)',
		'red',
		'export type Raw = unknown;',
	),
	plant('an any-holding alias declared', 'red', 'export type Loose = Record<string, any>;'),
	plant('an identity generic declared', 'red', 'export type Box<T> = T;'),
	plant('an empty interface declared', 'red', 'export interface Bag {}'),
	plant('through Partial of unknown', 'red', 'const d = row as Partial<unknown> as Ddo;'),
	plant('through NonNullable of unknown', 'red', 'const d = row as NonNullable<unknown> as Ddo;'),
	plant('through an array of unknown', 'red', 'const d = rows as unknown[] as Ddo[];'),
	plant(
		'through a readonly array of unknown',
		'red',
		'const d = rows as readonly unknown[] as Ddo[];',
	),
	plant('through Array of unknown', 'red', 'const d = rows as Array<unknown> as Ddo[];'),
	plant('a single cast', 'clean', 'const d = row as Ddo;'),
	plant('erased only', 'clean', 'const u = row as unknown;'),
	plant('angle-bracket erased only', 'clean', 'const u = <unknown>row;'),
	plant('unknown twice', 'clean', 'const u = row as unknown as unknown;'),
	plant('an alias of a real type', 'clean', 'type D = Ddo; const d = row as D;'),
	plant('an array of unknown alone', 'clean', 'const u = rows as unknown[];'),
	plant(
		'a generic alias that is not identity',
		'clean',
		'type Pair<T> = [T, T]; const p = row as Pair<string>;',
	),
	plant('Partial of a real type', 'clean', 'const r = row as Partial<Ddo>;'),
	plant('an interface with members', 'clean', 'interface Bag { a: number } const b = row as Bag;'),
	plant(
		'a recursive alias (terminates, not erasing)',
		'clean',
		'type Json = string | Json[] | { [k: string]: Json }; const j = row as Json;',
	),
	plant(
		'mutually recursive aliases (terminate)',
		'clean',
		'type A = B | A[]; type B = A | string; const x = row as A as Ddo;',
	),
	plant('erased to an empty object type alone', 'clean', 'const o = row as {};'),
	plant('double cast INTO a top object type', 'clean', 'const o = row as unknown as {};'),
	plant('through a real object type', 'clean', 'const d = row as { tipo: string } as Ddo;'),
	plant('through an intersection with a real type', 'clean', 'const d = row as (Ddo & {}) as X;'),
	plant('as const', 'clean', "const k = ['a', 'b'] as const;"),
	plant('a generic argument, not a cast', 'clean', 'const d = parse<unknown>(row) as Ddo;'),
	plant('an unknown type position', 'clean', 'let p: Promise<unknown>; const d = p as Ddo;'),
	plant(
		'erased into a binding, narrowed later (an honest limit)',
		'clean',
		'const u: unknown = row; const d = u as Ddo;',
	),
];

describe('double-cast census — the corpus', () => {
	test('the walk sees the engine server corpus (anti-vacuity floor), ⊇ git ls-files', () => {
		expect(CORPUS.length).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		expect(RUN.scanned).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		expect(trackedGap(CORPUS, trackedEngineFiles(), isEngineServerPath)).toEqual([]);
	});
});

describe('double-cast census — the ratchet', () => {
	test('no file holds more type-erasing assertions than its frozen entry (new files: 0)', () => {
		expect(
			DRIFT.regressions,
			'A NEW type-erasing assertion (`x as unknown as T`, `x as never`). Give the value its real type — a shared ' +
				'interface both sides satisfy (src/core/concepts/governing_ddo.ts is the model), a ' +
				'type guard, or a schema decode. Raising an entry is a deliberate act: ' +
				`${FIX} --allow-regression --reason "<why>" — refused outright for ${READ_PATH}.`,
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

	test('zero-tier: the read path is reported and equals its ceiling pinned in code', () => {
		const ceiling = CENSUS.zeroTierCeiling ?? {};
		const frozen = BASELINE.summary.zero_tier ?? {};
		expect(Object.keys(ceiling)).toEqual([READ_PATH]);
		expect(Object.keys(frozen)).toEqual([READ_PATH]);
		expect(
			frozen[READ_PATH],
			'the read-path ceiling pinned in code must EQUAL the frozen count: lower it when it shrinks',
		).toBe(ceiling[READ_PATH]);
		expect(RUN.counts.get(READ_PATH) ?? 0).toBe(ceiling[READ_PATH] ?? -1);
	});
});

describe('double-cast census — planted violations', () => {
	test('every red tree goes red and every clean tree stays clean', () => {
		expect(PLANTED.filter((planted) => planted.expect === 'red').length).toBeGreaterThan(10);
		expect(PLANTED.filter((planted) => planted.expect === 'clean').length).toBeGreaterThan(5);
		expect(plantedMismatches(PLANTED, judge)).toEqual([]);
	});

	test('a chain counts once per re-typing step; the inner step of a double cast is not recounted', () => {
		const sites = (source: string) => judge(new Map([['src/a.ts', source]]));
		expect(sites('const d = row as unknown as A as unknown as B;')).toEqual([
			'1: double cast through unknown',
			'1: double cast through unknown',
		]);
		expect(sites('const d = row as any as Ddo;')).toEqual(['1: double cast through any']);
		expect(sites('const a = row as never as any;')).toEqual([
			'1: cast to any (assignable anywhere)',
		]);
	});
	// Alias resolution is judged on the EXACT site list: an erasing alias's declaration is a
	// site of its own (a door), so "red" alone would pass on the door with the cast unresolved.
	const DOOR = '1: erasure door: a type that is unknown';
	const DOUBLE = '1: double cast through unknown';
	const RESOLVED: readonly (readonly [string, string, readonly string[]])[] = [
		['a local alias', 'type Raw = unknown; const d = row as Raw as Ddo;', [DOOR, DOUBLE]],
		[
			'an alias chain',
			'type A = unknown; type B = A; const d = row as B as Ddo;',
			[DOOR, DOOR, DOUBLE],
		],
		[
			'a local alias of never',
			'type Nothing = never; use(row as Nothing);',
			['1: erasure door: a type that is never', '1: cast to never (assignable anywhere)'],
		],
		[
			'an alias shadowed later in the file',
			'type Raw = unknown; const d = row as Raw as Ddo; function g() { type Raw = Ddo; }',
			[DOOR, DOUBLE],
		],
		[
			'an alias declared in a function body',
			'function g() { type Raw = unknown; return row as Raw as Ddo; }',
			[DOOR, DOUBLE],
		],
		[
			'a generic alias, its argument substituted',
			'type Nullable<T> = T | null; const d = row as Nullable<unknown> as Ddo;',
			[DOUBLE],
		],
		[
			'a generic alias of an array',
			'type List<T> = T[]; const d = row as List<unknown> as Ddo[];',
			[DOUBLE],
		],
		[
			'a generic alias of a built-in wrapper',
			'type R<T> = Readonly<T>; const d = row as R<unknown> as Ddo;',
			[DOUBLE],
		],
		[
			'an alias of an identity generic',
			'type Box<T> = T; type Wrap<T> = Box<T>; const d = row as Wrap<unknown> as Ddo;',
			['1: erasure door: an identity generic', DOUBLE],
		],
		[
			'an identity generic used bare, its default taken',
			'type Box<T = unknown> = T; const d = row as Box as Ddo;',
			['1: erasure door: an identity generic', DOUBLE],
		],
		[
			'an erasing mutual cycle, reached A first',
			'const d = row as A as Ddo; const e = row as B as Ddo; type A = B | unknown; type B = A | string;',
			[DOUBLE, DOUBLE, DOOR, DOOR],
		],
		[
			'an erasing mutual cycle, reached B first',
			'const e = row as B as Ddo; const d = row as A as Ddo; type A = B | unknown; type B = A | string;',
			[DOUBLE, DOUBLE, DOOR, DOOR],
		],
		[
			'an any-holding mutual cycle',
			'type A = B | Record<string, any>; type B = A | string; const m = row as B;',
			[
				'1: erasure door: a type holding any',
				'1: erasure door: a type holding any',
				'1: cast to a type holding any',
			],
		],
		[
			'a generic alias passed a real type',
			'type Nullable<T> = T | null; const d = row as Nullable<Ddo>;',
			[],
		],
		[
			'an empty interface merged with a full one',
			'interface Foo { a: number } interface Foo {} const d = row as Foo as Ddo;',
			[],
		],
		['an empty interface merged with a class', 'interface C {} class C { a = 1 }', []],
		[
			'two empty interfaces merged (still {})',
			'interface R {} interface R {} const d = row as R as Ddo;',
			[
				'1: erasure door: a type that is object',
				'1: erasure door: a type that is object',
				'1: double cast through object',
			],
		],
		[
			'an empty interface merged with an empty class (still {})',
			'interface R {} class R {} const d = row as R as Ddo;',
			['1: erasure door: a type that is object', '1: double cast through object'],
		],
		[
			'an empty interface merged with a namespace (values only: still {})',
			'interface R {} namespace R { export const k = 1; } const d = row as R as Ddo;',
			['1: erasure door: a type that is object', '1: double cast through object'],
		],
		[
			'merging is per scope: a full interface elsewhere does not merge',
			'interface R { a: number } function g() { interface R {} return row as R as Ddo; }',
			['1: erasure door: a type that is object', '1: double cast through object'],
		],
		[
			'an empty interface merged with a constructor-only class (still {})',
			'interface R {} class R { constructor() {} } const d = row as R as Ddo;',
			['1: erasure door: a type that is object', '1: double cast through object'],
		],
		[
			'an empty interface merged with a statics-only class (still {})',
			'interface R {} class R { static k = 1 } const d = row as R as Ddo;',
			['1: erasure door: a type that is object', '1: double cast through object'],
		],
		[
			'an empty interface merged with a parameter-property constructor',
			'interface R {} class R { constructor(public a: number) {} } const d = row as R as Ddo;',
			[],
		],
		[
			'an empty interface merged with a subclass',
			'interface R {} class R extends B {} const d = row as R as Ddo;',
			[],
		],
		[
			'an empty interface merged with an extending interface',
			'interface R {} interface R extends X {} const d = row as R as Ddo;',
			[],
		],
		[
			'a default that names an earlier parameter',
			'type P<T, U = T> = U | null; const d = row as P<unknown> as Ddo;',
			[DOUBLE],
		],
		[
			'a default that is a real type',
			'type P<T, U = Ddo> = U | T; const d = row as P<Ddo> as Ddo;',
			[],
		],
	];
	test('alias resolution: the exact sites, the cast through the alias included', () => {
		const wrong = RESOLVED.flatMap(([name, source, expected]) => {
			const got = judge(new Map([['src/a.ts', source]]));
			return JSON.stringify(got) === JSON.stringify(expected)
				? []
				: [`${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`];
		});
		expect(wrong).toEqual([]);
	});

	test('scope: only the DECLARATION counts where the cast does not resolve to the door', () => {
		const sites = (source: string) => judge(new Map([['src/a.ts', source]]));
		const door = '1: erasure door: a type that is unknown';
		// A type parameter of the same name shadows the erasing alias at the cast.
		expect(sites('type Raw = unknown; function f<Raw>(x: X) { return x as Raw as Ddo; }')).toEqual([
			door,
		]);
		// An alias declared in a function body is out of scope outside it.
		expect(sites('function g() { type Raw = unknown; } const d = row as Raw as Ddo;')).toEqual([
			door,
		]);
		// In scope, both count: the door and the cast through it.
		expect(sites('type Raw = unknown; const d = row as Raw as Ddo;')).toEqual([
			door,
			'1: double cast through unknown',
		]);
	});

	const OTHER = 'src/core/planted/other.ts';
	const PLANTED_BASELINE: PerFileBaseline = {
		generated_by: 'planted',
		rule: 'planted',
		files: { [READ_PATH]: 1, [OTHER]: 2 },
		summary: { files: 2, total: 3, zero_tier: { [READ_PATH]: 1 } },
		fingerprints: { [READ_PATH]: ['r1'], [OTHER]: ['o1', 'o2'] },
		raises: [],
	};
	const plantedRun = (files: [string, string[]][]): CensusRun => ({
		counts: new Map(files.map(([file, prints]) => [file, prints.length])),
		fingerprints: new Map(files),
		problems: [],
		sites: [],
		scanned: ENGINE_SERVER_FLOOR + 1,
	});

	test('the gate: a planted double cast in the read path or a new file is a regression', () => {
		const grown = plantedRun([
			[READ_PATH, ['r1', 'r2']],
			[OTHER, ['o1', 'o2']],
			['src/core/planted/new.ts', ['n1']],
		]);
		const drift = computeDrift(CENSUS, grown, PLANTED_BASELINE, ENGINE_SERVER_FLOOR);
		expect(drift.regressions.map((line) => line.split(':')[0])).toEqual([
			'src/core/planted/new.ts',
			READ_PATH,
			`zero-tier ${READ_PATH}`,
		]);
		const flat = plantedRun([
			[READ_PATH, ['r1']],
			[OTHER, ['o1', 'o2']],
		]);
		const clean = computeDrift(CENSUS, flat, PLANTED_BASELINE, ENGINE_SERVER_FLOOR);
		expect(clean.regressions).toEqual([]);
	});

	test('the writer: growth needs the flag and a reason; read-path growth is refused even then', () => {
		const previous = { kind: 'ok' as const, baseline: PLANTED_BASELINE };
		const reason = 'a planted relocation of the null-row helper into the planted module';
		const flagged = { allowRegression: true, reason };
		const elsewhere = plantedRun([
			[READ_PATH, ['r1']],
			[OTHER, ['o1', 'o2', 'o3']],
		]);
		expect(
			updateDecision(CENSUS, previous, elsewhere, { allowRegression: false, reason: null }).write,
		).toBe(false);
		expect(updateDecision(CENSUS, previous, elsewhere, flagged).write).toBe(true);
		const inReadPath = plantedRun([
			[READ_PATH, ['r1', 'r2']],
			[OTHER, ['o1', 'o2']],
		]);
		const refused = updateDecision(CENSUS, previous, inReadPath, flagged);
		expect(refused.write).toBe(false);
		expect(refused.write === false && refused.refusal.includes('zero-tier')).toBe(true);
	});
});
