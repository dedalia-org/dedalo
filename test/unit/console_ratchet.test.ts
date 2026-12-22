/**
 * CONSOLE RATCHET (plan CODE_QUALITY_PLAN.md Q1.5, gate only) — `console` use in the engine
 * may only SHRINK, per file.
 *
 * The engine has no single log sink: hundreds of `console.*` calls mix JSON and text on one
 * stream and none of them is counted. The structured logger that replaces them is a later
 * step (Q1.5); THIS gate freezes the debt so it stops growing meanwhile. A new line goes
 * through `logError` / `reportDegraded` (src/core/errors/), or waits for the logger.
 *
 * WHAT IS MEASURED (scripts/lib/source_census.ts `consoleCensus`, Babel AST): every
 * REFERENCE to the global `console` in src/** and tools/<tool>/server/** — `console.log(…)`,
 * `console.error.bind(console)`, `const { warn } = console`, a monkey-patch
 * `console.log = …` — and the console reached another way: `globalThis.console`
 * (`global`, `self`, `window`), `const { console } = globalThis`, an import of the
 * `console` / `node:console` module. A property merely NAMED `console` (`opts.console`)
 * is not one.
 *
 * THE RULES:
 *  1. SHRINK-ONLY per file (engineering/console_baseline.json); an unlisted file is capped
 *     at 0; a stale entry is red. Code that MOVES between files (the total conserved —
 *     packDebt, the CRAP ratchet's rule) is banked with a `--reason` naming what moved
 *     where, no flag. The total is pinned in code (`totalCeiling`).
 *  2. The ONLY files not counted are CLI/TTY ENTRYPOINTS whose terminal output IS their
 *     interface — `CONSOLE_ENTRYPOINTS`, built through the census toolkit's typed
 *     `exemption()` (a validated reason, a finding id). Each entry is held to still exist,
 *     still BE an entrypoint (a shebang or an `import.meta.main` guard) and still use the
 *     console (the stale leg). A process that LOGS (the server, the diffusion runner) or
 *     monkey-patches the console (the MCP stdio server, the install probe) is not one of
 *     those: its lines are the debt this ratchet freezes.
 *
 * HERMETIC: working-tree reads of src/ + tools/ (on a clean clone, the commit) + one
 * `git ls-files`. Imports nothing from src/.
 */

import { describe, expect, test } from 'bun:test';
import { computeDrift, loadBaseline } from '../../scripts/lib/per_file_ratchet.ts';
import {
	CONSOLE_ENTRYPOINTS,
	CONSOLE_ENTRYPOINTS_SIZE,
	CONSOLE_SINK,
	CONSOLE_SINK_BUDGET,
	consoleCensus,
	consoleRedirects,
	isEntrypoint,
	NEVER_CONSOLE_ENTRYPOINTS,
	perFileCensus,
	runCensus,
} from '../../scripts/lib/source_census.ts';
import {
	ENGINE_SERVER_FLOOR,
	engineServerFiles,
	isEngineServerPath,
	type PlantedCase,
	plantedMismatches,
	staleExemptions,
	trackedEngineFiles,
	trackedGap,
} from '../helpers/door_census.ts';

const CENSUS = perFileCensus('console_baseline');
const CORPUS = engineServerFiles();
const RUN = runCensus(CENSUS, CORPUS);
const BASELINE = loadBaseline(CENSUS);
const DRIFT = computeDrift(CENSUS, RUN, BASELINE, ENGINE_SERVER_FLOOR);
const FIX = `bun run scripts/source_census_baseline.ts ${CENSUS.id} --update`;

function judge(sources: ReadonlyMap<string, string>): string[] {
	return [...sources].flatMap(([file, source]) =>
		consoleCensus(file, source).sites.map((site) => `${site.line}: ${site.what}`),
	);
}

const plant = (name: string, expect: PlantedCase['expect'], source: string): PlantedCase => ({
	name,
	expect,
	files: { 'src/core/zz_planted/log.ts': source },
});

const PLANTED: readonly PlantedCase[] = [
	plant('a call', 'red', 'console.log("x");'),
	plant('an optional call', 'red', 'console?.warn?.("x");'),
	plant('a bound method', 'red', 'const toStderr = console.error.bind(console);'),
	plant('a destructured method', 'red', 'const { warn } = console;'),
	plant('a monkey-patch', 'red', 'console.log = (...args) => process.stderr.write(String(args));'),
	plant('a computed member', 'red', "console['info']('x');"),
	plant('read off globalThis', 'red', 'globalThis.console.log("x");'),
	plant('read off a cast globalThis', 'red', '(globalThis as any).console.log("x");'),
	plant('read off global, computed', 'red', "global['console'].warn('x');"),
	plant('destructured off globalThis', 'red', 'const { console: out } = globalThis;'),
	plant('the node:console module', 'red', "import { warn } from 'node:console';"),
	plant('the console module', 'red', "import * as out from 'console';"),
	plant(
		'a property named console',
		'clean',
		'const options = { console: false }; options.console = true;',
	),
	plant(
		'the word in a string and a comment',
		'clean',
		'// console.log is banned\nconst text = "console.log";',
	),
	plant('a type position', 'clean', 'type Sink = { console: string };'),
];

describe('console ratchet — the corpus', () => {
	test('the walk sees the engine server corpus (anti-vacuity floor), ⊇ git ls-files', () => {
		expect(CORPUS.length).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		expect(RUN.scanned).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		expect(trackedGap(CORPUS, trackedEngineFiles(), isEngineServerPath)).toEqual([]);
	});
});

describe('console ratchet — the rules', () => {
	test('no file holds more console references than its frozen entry (new files: 0)', () => {
		expect(
			DRIFT.regressions,
			'NEW console use in the engine. Report a typed failure through logError, an optional ' +
				'subsystem through reportDegraded (src/core/errors/swallow.ts); a raise is a ' +
				`deliberate act: ${FIX} --allow-regression --reason "<why>".`,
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

	test('every exemption is a live CLI/TTY entrypoint that still uses the console (stale leg)', () => {
		expect(
			CONSOLE_ENTRYPOINTS.size,
			'CONSOLE_ENTRYPOINTS_SIZE pins the table: a new row is a reviewed code change',
		).toBe(CONSOLE_ENTRYPOINTS_SIZE);
		const laundered = [...CONSOLE_ENTRYPOINTS.keys()].filter((key) =>
			NEVER_CONSOLE_ENTRYPOINTS.has(key),
		);
		expect(laundered, 'a long-running engine process logs; it is never an entrypoint').toEqual([]);
		for (const file of NEVER_CONSOLE_ENTRYPOINTS)
			expect(
				CORPUS.some((entry) => entry.file === file),
				`${file} moved: update the set`,
			).toBe(true);
		const live = CORPUS.filter(
			({ file, source }) => isEntrypoint(source) && consoleCensus(file, source).sites.length > 0,
		).map((entry) => entry.file);
		expect(
			staleExemptions(CONSOLE_ENTRYPOINTS, live),
			'An exempted file is gone, is no longer an entrypoint (shebang / import.meta.main), or ' +
				'no longer writes to the console: delete its CONSOLE_ENTRYPOINTS row.',
		).toEqual([]);
		for (const key of CONSOLE_ENTRYPOINTS.keys()) expect(BASELINE.files[key]).toBeUndefined();
	});
});

describe('THE ONE CONSOLE REDIRECT — only the log sink rewrites the console (Q1.5)', () => {
	const redirects = CORPUS.flatMap(({ file, source }) => consoleRedirects(file, source));

	test('the sink is live: it defines setLogSink and holds the bridge (stale leg, anti-vacuity)', () => {
		const sink = CORPUS.find((entry) => entry.file === CONSOLE_SINK);
		expect(sink, `${CONSOLE_SINK} moved: update CONSOLE_SINK`).toBeDefined();
		expect(sink?.source).toContain('export function setLogSink(');
		expect(redirects.filter((found) => found.file === CONSOLE_SINK).length).toBeGreaterThan(0);
		expect(BASELINE.files[CONSOLE_SINK]).toBeUndefined();
	});

	test('the sink is held to its EXACT console budget — not a whole-file exemption', () => {
		const sink = CORPUS.find((entry) => entry.file === CONSOLE_SINK);
		const measured = {
			references: consoleCensus(CONSOLE_SINK, sink?.source ?? '').sites.length,
			redirects: redirects.filter((found) => found.file === CONSOLE_SINK).length,
		};
		expect(
			measured,
			"The log sink's console use changed. A new console write belongs on emit() / a sink, not " +
				'hidden in the bridge; a fall lowers CONSOLE_SINK_BUDGET (scripts/lib/source_census.ts).',
		).toEqual({ ...CONSOLE_SINK_BUDGET });
		// Planted: one more console write in the sink is a different measure.
		const planted = `${sink?.source ?? ''}\nexport const zz = () => console.log('hidden');\n`;
		expect(consoleCensus(CONSOLE_SINK, planted).sites.length).toBe(
			CONSOLE_SINK_BUDGET.references + 1,
		);
	});

	test('no other engine file assigns to the console — redirect output with setLogSink', () => {
		expect(
			redirects.filter((found) => found.file !== CONSOLE_SINK),
			'A console monkey-patch outside the log sink. Install a sink instead: ' +
				'setLogSink((previous) => (record) => …) from src/core/log/sink.ts (it carries console ' +
				'calls AND structured events, composes, and gives the console back).',
		).toEqual([]);
	});

	const REDIRECT_PLANTS: readonly { source: string; redirects: number }[] = [
		{ source: 'console.log = (...a) => process.stderr.write(String(a));', redirects: 1 },
		{ source: "console['info'] = console.error;", redirects: 1 },
		{ source: 'for (const m of ms) console[m] = () => {};', redirects: 1 },
		{ source: '(globalThis as any).console.warn = () => {};', redirects: 1 },
		{ source: 'Object.assign(console, { log: () => {} });', redirects: 1 },
		{ source: "Object.defineProperty(globalThis.console, 'log', { value: f });", redirects: 1 },
		{ source: 'globalThis.console = { ...console, log: () => {} };', redirects: 1 },
		{ source: "Reflect.set(console, 'log', () => {});", redirects: 1 },
		{ source: "Reflect.defineProperty(console, 'warn', { value: f });", redirects: 1 },
		{ source: "Reflect.deleteProperty(console, 'log');", redirects: 1 },
		{ source: 'Object.setPrototypeOf(console, proxy);', redirects: 1 },
		{ source: "Reflect.set(options, 'log', f); Object.assign(target, console);", redirects: 0 },
		{ source: 'console.log("a call is not a redirect");', redirects: 0 },
		{ source: 'const options = { console: true }; options.console = false;', redirects: 0 },
	];
	for (const plant of REDIRECT_PLANTS) {
		test(`planted: ${plant.source}`, () => {
			expect(consoleRedirects('src/core/zz_planted/x.ts', plant.source)).toHaveLength(
				plant.redirects,
			);
		});
	}
});

describe('console ratchet — planted violations', () => {
	test('every red tree goes red and every clean tree stays clean', () => {
		expect(PLANTED.filter((planted) => planted.expect === 'red').length).toBeGreaterThan(4);
		expect(plantedMismatches(PLANTED, judge)).toEqual([]);
	});

	test('the entrypoint test reads a shebang and an import.meta.main guard, nothing else', () => {
		expect(isEntrypoint('#!/usr/bin/env bun\nconsole.log(1);')).toBe(true);
		expect(isEntrypoint('if (import.meta.main) run();')).toBe(true);
		expect(isEntrypoint('export function run() { console.log(1); }')).toBe(false);
		// Naming the guard in a comment or a string is not a guard.
		expect(isEntrypoint('// runs when import.meta.main is true\nexport const x = 1;')).toBe(false);
		expect(isEntrypoint("const doc = 'import.meta.main';")).toBe(false);
	});
});
