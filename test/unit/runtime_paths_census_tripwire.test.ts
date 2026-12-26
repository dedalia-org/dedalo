/**
 * RUNTIME-PATH CENSUS TRIPWIRE (DEC-12; 2026-08-23).
 *
 * THE INVARIANT: every filesystem path the engine writes at runtime is
 * declared in `src/core/install/runtime_paths.ts RUNTIME_PATH_CENSUS`, so the
 * code updater (`code_update.ts renameSwap()` — it renames the WHOLE
 * projectRoot to a backup and swaps a new tree in) can refuse a swap that
 * would silently carry runtime data away with the old tree. The measured
 * offenders this closes: the in-tree default media root (the entire media
 * library, `.publication` markers included), the hard-coded ontology recovery
 * dump, the ontology IO dir, the transform-definitions dir, and the
 * `ts_state.json` cwd fallback.
 *
 * THREE LEGS:
 *   1. STATIC — no src/ file constructs a path from `projectRoot` or
 *      `process.cwd()` unless it is exempted (with a reason) in the census
 *      module itself; the census and its exemptions travel together.
 *   2. RUNTIME — every census entry resolves without throwing, ids are
 *      unique, and every non-null envKey is a real config-catalog key (or a
 *      declared bootstrap key the catalog is loaded through).
 *   3. POSITIVE CONTROL — `runtimePathsInsideTree()` against a scratch root
 *      with a planted `media/` actually reports it: a gate that cannot fail
 *      is worse than none.
 *   4. CATALOG TOTALITY (RCY-182) — every config-catalog key whose NAME or
 *      TYPE LABEL marks it a filesystem path (pathKeyMarked) is a census
 *      envKey or a named not-a-writer exemption
 *      (runtime_paths.ts RUNTIME_PATH_KEY_EXEMPTIONS, beside the census); a
 *      stale exemption is red. Its outcome half: the writable-roots boot check
 *      (src/core/install/writable_roots.ts configuredWritablePaths — the census is its
 *      only list) JUDGES a moved UPDATE_LOG_FILE and an absolute
 *      DEDALO_TOOL_EXPORT_FOLDER_PATH outside the roots — the two writers the
 *      census missed.
 *
 * HONEST LIMITS: the static leg binds the SPELLINGS `join(projectRoot`,
 * `resolve(projectRoot`, `${projectRoot}`, `projectRoot +` and `process.cwd()`,
 * on one line or wrapped by the formatter (RDA-1572) — a path built
 * through an intermediate variable, or an operator key set to an in-tree path
 * by hand, is invisible to it (the census RESOLUTION covers the second: the
 * updater consults the effective value, not the default). And it proves the
 * census is CONSULTABLE and total over those spellings, not that the updater
 * consults it — that wiring is code_update's own gate. Leg 4 classifies by the
 * catalog's NAME / TYPE LABEL: a path key spelled like neither (no _DIR/_PATH/
 * _ROOT/_FOLDER/_FILE/_SOCKET/_STORE/_MANIFEST/_SUBDIR, no `path` label) is
 * invisible to it.
 */

import { describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { Glob } from 'bun';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import { privateDir } from '../../src/config/env.ts';
import {
	RUNTIME_PATH_BOOTSTRAP_KEYS,
	RUNTIME_PATH_CENSUS,
	RUNTIME_PATH_KEY_EXEMPTIONS,
	RUNTIME_PATH_SCAN_EXEMPTIONS,
	runtimePathsInsideTree,
} from '../../src/core/install/runtime_paths.ts';
import {
	configuredWritablePaths,
	writableRootsViolations,
} from '../../src/core/install/writable_roots.ts';
import { registryPath } from '../../src/core/publication_host/registry.ts';
import { secretsRoot } from '../../src/core/publication_host/secrets.ts';
import { updateLogPath } from '../../src/core/update/update_log_path.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';
import { stripComments } from '../helpers/strip_comments.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');

/** All non-test TS source files under src/, repo-relative paths. */
function sourceFiles(): string[] {
	const files: string[] = [];
	const glob = new Glob('**/*.ts');
	for (const match of glob.scanSync({ cwd: join(REPO_ROOT, 'src') })) {
		if (match.endsWith('.test.ts')) continue;
		files.push(relative(REPO_ROOT, join(REPO_ROOT, 'src', match)));
	}
	return files.sort();
}

/** The spellings that anchor a path INSIDE the code tree (or the cwd, which under systemd IS the tree). */
const TREE_ANCHOR_PATTERNS: readonly RegExp[] = [
	/\bjoin\(\s*projectRoot\b/,
	/\bresolve\(\s*projectRoot\b/,
	/\$\{\s*projectRoot\b/,
	/\bprojectRoot\s*\+/,
	/\bprocess\.cwd\(\)/,
];

/** The anchor spellings one file's CODE carries. */
function treeAnchors(source: string): RegExp[] {
	const code = stripComments(source);
	return TREE_ANCHOR_PATTERNS.filter((pattern) => pattern.test(code));
}

describe('runtime_paths_census_tripwire', () => {
	// -----------------------------------------------------------------------
	// Leg 1 — STATIC: tree-anchored path construction is censused or exempted.
	// -----------------------------------------------------------------------
	test('every projectRoot/process.cwd() path construction in src/ is exempted with a reason', async () => {
		const offenders: string[] = [];
		const scanned = sourceFiles();
		// floor bound to the walk (census_derivation: a TOTAL row floors what it walks)
		expect(scanned.length).toBeGreaterThan(1000);
		for (const file of scanned) {
			const hits = treeAnchors(await Bun.file(join(REPO_ROOT, file)).text());
			if (hits.length === 0) continue;
			if (RUNTIME_PATH_SCAN_EXEMPTIONS[file] !== undefined) continue;
			offenders.push(`${file} (${hits.map(String).join(', ')})`);
		}
		expect(
			offenders,
			'files constructing tree-anchored paths without a census exemption — a path the engine ' +
				'writes at runtime must default OUTSIDE projectRoot (a code update renames the whole ' +
				'tree away); register the path in RUNTIME_PATH_CENSUS and, if the construction is ' +
				'code/asset serving, add the file to RUNTIME_PATH_SCAN_EXEMPTIONS with a reason ' +
				'(src/core/install/runtime_paths.ts)',
		).toEqual([]);
	});

	test('control: the scan sees the anchor in every layout, and only in code (RDA-1572)', () => {
		for (const planted of [
			"join(projectRoot, 'data')",
			"join(\n\tprojectRoot,\n\t'data',\n)",
			"resolve(\n\t// the tree\n\tprojectRoot,\n\t'data',\n)",
			'`${projectRoot}/data`',
			"projectRoot\n\t+ '/data'",
			"join(process.cwd(), 'data')",
		]) {
			expect(treeAnchors(`const PATH = ${planted};`), planted).toHaveLength(1);
		}
		expect(treeAnchors("// join(projectRoot, 'data')\njoin(privateDir, 'data');")).toEqual([]);
	});

	test('every exemption is live (names an existing file that still matches) and carries a substantive reason', async () => {
		for (const [file, reason] of Object.entries(RUNTIME_PATH_SCAN_EXEMPTIONS)) {
			expect(reason.length, `exemption reason for ${file} must be substantive`).toBeGreaterThan(20);
			const bunFile = Bun.file(join(REPO_ROOT, file));
			expect(await bunFile.exists(), `stale exemption: ${file} does not exist`).toBe(true);
			expect(
				treeAnchors(await bunFile.text()).length > 0,
				`stale exemption: ${file} no longer constructs a tree-anchored path — remove its entry`,
			).toBe(true);
		}
	});

	// -----------------------------------------------------------------------
	// Leg 2 — RUNTIME: the census is well-formed and resolvable.
	// -----------------------------------------------------------------------
	test('census ids are unique and every entry carries a consumer', () => {
		const ids = RUNTIME_PATH_CENSUS.map((entry) => entry.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const entry of RUNTIME_PATH_CENSUS) {
			expect(
				entry.consumer.length,
				`census entry '${entry.id}' must name its consumer`,
			).toBeGreaterThan(5);
		}
	});

	test('every entry resolves without throwing, to an absolute path or null', () => {
		for (const entry of RUNTIME_PATH_CENSUS) {
			const path = entry.resolve(); // a throw here fails the test loudly
			if (path !== null) {
				expect(isAbsolute(path), `census entry '${entry.id}' resolved to '${path}'`).toBe(true);
			}
		}
	});

	test('every non-null envKey is a real registered config key (or a declared bootstrap key)', () => {
		for (const entry of RUNTIME_PATH_CENSUS) {
			if (entry.envKey === null) continue;
			const registered =
				CONFIG_CATALOG[entry.envKey] !== undefined ||
				RUNTIME_PATH_BOOTSTRAP_KEYS.includes(entry.envKey);
			expect(
				registered,
				`census entry '${entry.id}' names env key '${entry.envKey}', which is neither in the ` +
					'config catalog nor a declared bootstrap key — an unregistered key cannot be documented, ' +
					'so an operator could never follow the updater refusal that names it',
			).toBe(true);
		}
	});

	test('the publication-host stores are censused through their own resolvers (phase 3)', () => {
		const resolved = new Map(RUNTIME_PATH_CENSUS.map((entry) => [entry.id, entry.resolve()]));
		expect(resolved.get('publication_hosts_registry')).toBe(
			join(privateDir, 'publication_hosts.json'),
		);
		expect(resolved.get('publication_hosts_secrets')).toBe(join(privateDir, 'publication_hosts'));
		expect(resolved.get('publication_hosts_registry')).toBe(registryPath());
		expect(resolved.get('publication_hosts_secrets')).toBe(secretsRoot());
	});

	// -----------------------------------------------------------------------
	// Leg 3 — POSITIVE CONTROL: the containment question can answer YES.
	// -----------------------------------------------------------------------
	test('runtimePathsInsideTree reports a planted in-tree media root (the gate can fail)', () => {
		const scratch = scratchDir('runtime_paths_census');
		const planted = join(scratch, 'media');
		mkdirSync(planted, { recursive: true });
		// DEDALO_TEST_MEDIA_ROOT is the highest-precedence media root and the
		// census reads env LIVE (never the frozen config), so pointing it into
		// the scratch tree is exactly the defect shape: a media root inside the
		// tree that a swap would carry away.
		const previous = process.env.DEDALO_TEST_MEDIA_ROOT;
		try {
			process.env.DEDALO_TEST_MEDIA_ROOT = planted;
			const inside = runtimePathsInsideTree(scratch);
			const media = inside.find((hit) => hit.id === 'media_root');
			expect(
				media,
				'the planted in-tree media root was NOT reported — the census gate cannot fail',
			).toBeDefined();
			expect(media?.envKey).toBe('MEDIA_PATH');
			expect(media?.path).toBe(resolve(planted));
			// And the converse: against a root that holds nothing, it stays out.
			const other = join(scratch, 'elsewhere');
			mkdirSync(other, { recursive: true });
			expect(runtimePathsInsideTree(other).find((hit) => hit.id === 'media_root')).toBeUndefined();
		} finally {
			if (previous === undefined) delete process.env.DEDALO_TEST_MEDIA_ROOT;
			else process.env.DEDALO_TEST_MEDIA_ROOT = previous;
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	// Boundary exactness: a SIBLING whose name shares the root as a prefix is
	// NOT inside (the `root + sep` check, not a bare startsWith).
	test('containment is path-segment exact, not a string prefix', () => {
		const scratch = scratchDir('runtime_paths_prefix');
		const sibling = `${scratch}_sibling`;
		mkdirSync(join(sibling, 'media'), { recursive: true });
		const previous = process.env.DEDALO_TEST_MEDIA_ROOT;
		try {
			process.env.DEDALO_TEST_MEDIA_ROOT = join(sibling, 'media');
			expect(
				runtimePathsInsideTree(scratch).find((hit) => hit.id === 'media_root'),
			).toBeUndefined();
			expect(runtimePathsInsideTree(sibling).find((hit) => hit.id === 'media_root')).toBeDefined();
		} finally {
			if (previous === undefined) delete process.env.DEDALO_TEST_MEDIA_ROOT;
			else process.env.DEDALO_TEST_MEDIA_ROOT = previous;
			rmSync(sibling, { recursive: true, force: true });
		}
	});

	// -----------------------------------------------------------------------
	// Leg 4 — CATALOG TOTALITY (RCY-182): every path-marked catalog key is judged.
	// -----------------------------------------------------------------------
	test('every catalog key that names a filesystem path is a census envKey or a reasoned not-a-writer exemption', () => {
		const censusKeys = new Set(RUNTIME_PATH_CENSUS.map((entry) => entry.envKey));
		const unjudged = Object.keys(CONFIG_CATALOG)
			.filter(pathKeyMarked)
			.filter((key) => !censusKeys.has(key) && RUNTIME_PATH_KEY_EXEMPTIONS[key] === undefined);
		expect(
			unjudged,
			'catalog keys naming a filesystem path that the writable-roots boot check never judges — ' +
				'add a RUNTIME_PATH_CENSUS entry (an engine writer), or a RUNTIME_PATH_KEY_EXEMPTIONS ' +
				'entry saying why the engine never writes it (src/core/install/runtime_paths.ts)',
		).toEqual([]);
	});

	test('every path-key exemption is live: a path-marked catalog key, not a census key, with a reason', () => {
		const censusKeys = new Set(RUNTIME_PATH_CENSUS.map((entry) => entry.envKey));
		for (const [key, reason] of Object.entries(RUNTIME_PATH_KEY_EXEMPTIONS)) {
			expect(CONFIG_CATALOG[key], `stale exemption: ${key} is not a catalog key`).toBeDefined();
			expect(pathKeyMarked(key), `stale exemption: ${key} is not path-marked`).toBe(true);
			expect(censusKeys.has(key), `${key} is both censused and exempted`).toBe(false);
			expect(reason.length, `exemption ${key} needs a reason`).toBeGreaterThan(30);
		}
	});

	// Review round 2 #2/#3/#5: the boot must judge the directory the ENGINE appends to.
	// The census calls the leaf resolver; the engine's append path (resolveLogPath, no seam)
	// is held equal to it by outcome (unset, empty, set) — and the leaf is the ONE body:
	// no other production file reads UPDATE_LOG_FILE (C8: engine.ts's copy was removed).
	test('the census entry, the leaf resolver and the engine resolve update.log to ONE path', async () => {
		const { resolveLogPath } = await import('../../src/core/update/engine.ts');
		const entry = RUNTIME_PATH_CENSUS.find((candidate) => candidate.id === 'update_log_file');
		expect(entry?.envKey).toBe('UPDATE_LOG_FILE');
		const previous = process.env.UPDATE_LOG_FILE;
		try {
			for (const value of [undefined, '', '/zz_update_log/logs/update.log']) {
				if (value === undefined) delete process.env.UPDATE_LOG_FILE;
				else process.env.UPDATE_LOG_FILE = value;
				const leaf = updateLogPath();
				expect(entry?.resolve(), String(value)).toBe(leaf);
				expect(resolveLogPath({}), String(value)).toBe(leaf);
			}
			// anti-vacuity: the three answers are not all one path
			delete process.env.UPDATE_LOG_FILE;
			expect(updateLogPath()).toBe(join(privateDir, 'update.log'));
		} finally {
			if (previous === undefined) delete process.env.UPDATE_LOG_FILE;
			else process.env.UPDATE_LOG_FILE = previous;
		}
	});

	// C8 (engine.ts → update_log_path.ts): ONE body. Agreement by outcome above cannot see a
	// second copy that happens to agree today; a reader of the key outside the leaf (and the
	// config catalog/migration map, which declare it) is a second resolver waiting to drift.
	// Any quoted spelling of the key counts (an aliased readEnv, a helper taking the name):
	// only the leaf, the config declaration and the census entry (envKey: the key as DATA,
	// resolved through the leaf — the agreement leg above) may spell it.
	test('UPDATE_LOG_FILE is read by one production body: update/update_log_path.ts', async () => {
		const spellers: string[] = [];
		const scanned = sourceFiles();
		expect(scanned.length).toBeGreaterThan(1000);
		for (const file of scanned) {
			if (file.startsWith('src/config/')) continue; // the declaration, not a reader
			const source = stripComments(await Bun.file(join(REPO_ROOT, file)).text());
			if (/['"`]UPDATE_LOG_FILE['"`]/.test(source)) spellers.push(file);
		}
		expect(spellers).toEqual([
			'src/core/install/runtime_paths.ts',
			'src/core/update/update_log_path.ts',
		]);
	});

	test('the boot check judges a moved UPDATE_LOG_FILE and an absolute DEDALO_TOOL_EXPORT_FOLDER_PATH outside the roots', () => {
		const keys = ['UPDATE_LOG_FILE', 'DEDALO_TOOL_EXPORT_FOLDER_PATH'] as const;
		const previous = keys.map((key) => process.env[key]);
		try {
			process.env.UPDATE_LOG_FILE = '/zz_outside_roots/logs/update.log';
			process.env.DEDALO_TOOL_EXPORT_FOLDER_PATH = '/zz_outside_roots/exports';
			// Roots that hold everything else the engine writes: only the two moved paths are outside.
			const roots = configuredWritablePaths()
				.map((entry) => entry.path)
				.filter((path) => !path.startsWith('/zz_outside_roots'));
			expect(writableRootsViolations(roots, configuredWritablePaths())).toEqual([
				'UPDATE_LOG_FILE (its directory) /zz_outside_roots/logs',
				'DEDALO_TOOL_EXPORT_FOLDER_PATH /zz_outside_roots/exports',
			]);
			// A relative export path is media_tree's own refusal; unset, it lives in the media root.
			process.env.DEDALO_TOOL_EXPORT_FOLDER_PATH = 'exports';
			expect(
				RUNTIME_PATH_CENSUS.find((entry) => entry.id === 'tool_export_folder')?.resolve(),
			).toBeNull();
		} finally {
			keys.forEach((key, index) => {
				const value = previous[index];
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			});
		}
	});
});

/** Name tokens that mark a key as a filesystem path (the LAST token of the key). */
const PATH_NAME_TAILS: ReadonlySet<string> = new Set([
	'DIR',
	'DIRS',
	'PATH',
	'PATHS',
	'ROOT',
	'FOLDER',
	'FILE',
	'SOCKET',
	'STORE',
	'MANIFEST',
	'SUBDIR',
]);

/**
 * Does the catalog mark `key` as a filesystem path? A STRING key whose last name
 * token is a path word, that names a SOCKET anywhere (DEDALO_RAG_DB_SOCKET_CONN),
 * or whose type label says `path`.
 */
function pathKeyMarked(key: string): boolean {
	const entry = CONFIG_CATALOG[key];
	if (entry === undefined || entry.type !== 'string') return false;
	const tail = key.split('_').at(-1) ?? '';
	return (
		PATH_NAME_TAILS.has(tail) ||
		key.includes('_SOCKET') ||
		/\bpath\b/i.test(String(entry.typeLabel ?? ''))
	);
}
