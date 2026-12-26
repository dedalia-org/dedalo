/**
 * NEIGHBOUR SELECTION — the test files a changed source file obliges you to run.
 *
 * ONE IMPLEMENTATION, in a lib rather than inside scripts/verify.ts, because
 * verify.ts executes on import (top-level await) and therefore cannot be
 * imported by a gate. This selector is the developer's main local feedback
 * loop, and it silently selected NOTHING for every change until 2026-08-27
 * (audit 2026-08-26, GATE-04) — so it now has a behavioural gate of its own:
 * test/unit/verify_selector_selftest.test.ts.
 */

import { existsSync } from 'node:fs';
import { $ } from 'bun';

/**
 * The roots the tests of `test/` import from (RDA-1116: `src/` alone left a change in a tool's
 * server, an installer script or a repo script with no gate, and verify green). `src` and
 * `test` paths are named without their root (`test/unit/x` writes `../helpers/y.ts`), the
 * others whole.
 */
const NAMED_WITHOUT_ROOT = /^(?:src|test)\//;
const IMPORTED_ROOTS = /^(?:src|test|tools|install|scripts|publication)\//;

/** A changed source file's import-tail — the substring test files import it by,
 *  e.g. src/core/section/record/save_component.ts → core/section/record/save_component */
export function importTail(file: string): string | null {
	if (!IMPORTED_ROOTS.test(file) || !/\.ts$/.test(file) || /\.(?:test|d)\.ts$/.test(file))
		return null;
	// A tool's server is loaded by name at run time, so its gates name its folder.
	const toolServer = /^tools\/[^/]+\/server(?=\/)/.exec(file);
	if (toolServer !== null) return toolServer[0];
	return file.replace(NAMED_WITHOUT_ROOT, '').slice(0, -'.ts'.length);
}

export interface NeighbourSelection {
	/** The test files to run. */
	readonly files: string[];
	/** Changed source files no test names, outside every daemon package (whose own suite runs for
	 *  them): nothing ran for them, and verify says so. */
	readonly uncovered: string[];
}

/** Test files (unit + parity) that import any changed source file, plus changed
 *  test files themselves. Targeted — never the whole suite. `ownStage`: the packages whose
 *  own tsc + suite the caller runs (daemon_stage.ts), so a file there is never uncovered. */
export async function neighbourTests(
	changed: string[],
	ownStage: readonly string[] = [],
): Promise<NeighbourSelection> {
	const out = new Set<string>();
	const uncovered: string[] = [];

	// A changed test file is its own neighbour — IF IT STILL EXISTS. `git diff
	// --name-only` lists deleted files and a rename's old path; a deleted test
	// is a legitimate absence here, and the runner's file expansion
	// (scripts/lib/test_order.ts) throws on a missing path by design (bun drops
	// a missing `./path` silently with exit 0), so the selector filters it.
	for (const f of changed) {
		if (f.startsWith('test/') && f.endsWith('.test.ts') && existsSync(f)) out.add(f);
	}

	// Source files: find every test that imports their module tail.
	for (const file of changed) {
		const tail = importTail(file);
		if (tail === null) continue;
		// grep the test tree for the import tail.
		//
		// THE GLOB IS QUOTED ON PURPOSE. Unquoted, Bun's shell expands
		// `*.test.ts` against the CWD before grep is spawned, finds nothing,
		// and fails the whole command — which the old blanket
		// `.catch(() => '')` turned into "no neighbours". The stage then
		// reported ok:true having selected ZERO tests for EVERY change, so the
		// developer's main local feedback loop asserted nothing at all
		// (audit 2026-08-26, GATE-04). Measured: quoted, the same call returns
		// 23 files for `core/media/engine/spawn.ts`; unquoted, it throws.
		//
		// Exit 1 is grep's "no match" and is legitimate; anything above 1 is a
		// real failure (unreadable path, bad pattern) and must not be silently
		// read as an empty selection.
		const found = await $`grep -rl --include="*.test.ts" ${tail} test/`.nothrow().quiet();
		if (found.exitCode > 1) {
			throw new Error(
				`neighbour selection failed for '${tail}': grep exited ${found.exitCode} — ` +
					`${found.stderr.toString().trim() || 'no stderr'}`,
			);
		}
		const hits = found.stdout.toString().split('\n').filter(Boolean);
		const staged = ownStage.some((dir) => file.startsWith(`${dir}/`));
		if (hits.length === 0 && existsSync(file) && !staged) uncovered.push(file);
		for (const hit of hits) out.add(hit);
	}
	return { files: [...out], uncovered };
}
