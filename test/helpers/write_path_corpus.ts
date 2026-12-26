/**
 * THE write-path census corpus — one lister, shared by every gate that claims
 * a TOTAL census over "the code that can write the shared database":
 * `sql_confinement_tripwire` (T1/T3/T4), `ws_a_tripwires` (jsonb binds, the
 * locator law), `matrix_counter_monotonic_tripwire` (counter DML) and
 * `write_obligations_tripwire` (the raw matrix_write caller census).
 *
 * WHY ONE COPY. Each of those gates carried its own `['src', 'tools']` walk, and
 * the 2026-08-26 audit found what a per-gate root list does over time: ONE gate
 * had been widened to `scripts/` (the counter gate, because a script is exactly
 * where a "fix counter" one-off lives) and the other three had not — so a
 * script that mass-rewrites matrix jsonb (`scripts/migrate_section_id_locators.ts`)
 * sat outside the jsonb-bind law, the locator law and the SQL tiers at once.
 * A root list that exists in one place cannot drift between gates; the
 * `census_derivation_tripwire` asserts that the four gates import THIS module
 * and that `scripts/` is in the corpus.
 *
 * WHAT IS IN. Every non-test `.ts` file under `src/`, `tools/`, `scripts/`
 * (`scripts/ci/`, `scripts/lib/` included) and `install/` (2026-12-18): the boot
 * migration runner and its online steps UPDATE and TRUNCATE matrix tables in the
 * served process, and no gate here read them. `test/` is not the engine and is
 * not in; a `.test.ts` anywhere is a gate, not a writer.
 */

import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Glob } from 'bun';

export const REPO_ROOT = join(import.meta.dir, '..', '..');

/** The roots of the write-path census. Widening is a change to THIS line. */
export const WRITE_PATH_ROOTS = ['src', 'tools', 'scripts', 'install'] as const;

/**
 * Anti-vacuity floor for the corpus (780 files on 2026-09-02). A walk that
 * returns fewer than this is a broken walk, not a smaller engine.
 */
export const WRITE_PATH_CORPUS_FLOOR = 700;

/** All non-test TS source files under the write-path roots, repo-relative, sorted. */
export function writePathSourceFiles(): string[] {
	const files: string[] = [];
	for (const dir of WRITE_PATH_ROOTS) {
		const glob = new Glob('**/*.ts');
		for (const match of glob.scanSync({ cwd: join(REPO_ROOT, dir) })) {
			if (match.endsWith('.test.ts')) continue;
			files.push(relative(REPO_ROOT, join(REPO_ROOT, dir, match)));
		}
	}
	return files.sort();
}

/**
 * The tool server modules: a request loads them through a COMPUTED specifier
 * (src/core/tools/loader.ts) the walker of request_path_closure.ts cannot follow, so a gate that means "every
 * module a request can run" passes them as roots beside its REQUEST_PATH_ROOTS.
 */
export function toolServerRoots(): string[] {
	return writePathSourceFiles().filter((file) => /^tools\/[^/]+\/server\/.+\.ts$/.test(file));
}

/** The file a gate plants its offender in, to prove that its rule reaches `install/`. */
export const INSTALL_PLANT = 'install/db/migrate.ts';

/**
 * The corpus with its text, by path. A gate proves a rule on `planted`: text
 * added to a corpus file, so a plant in a tree the walk does not read throws.
 */
export function writePathSources(
	planted: Readonly<Record<string, string>> = {},
): Map<string, string> {
	const sources = new Map(
		writePathSourceFiles().map((file) => [file, readFileSync(join(REPO_ROOT, file), 'utf8')]),
	);
	if (sources.size < WRITE_PATH_CORPUS_FLOOR)
		throw new Error(`write-path corpus: ${sources.size} files read — a broken walk`);
	for (const [file, text] of Object.entries(planted)) {
		const own = sources.get(file);
		if (own === undefined) throw new Error(`write-path corpus: it does not read '${file}'`);
		sources.set(file, `${own}\n${text}\n`);
	}
	return sources;
}
