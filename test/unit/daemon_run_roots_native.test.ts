/**
 * THE ROOT SUITE DECLARES THE DAEMON PACKAGES' TEST ENV (test/preload/daemon_run_roots.ts).
 *
 * CI 2026-12-04: every large single-process `bun test` (the unit census, the
 * MariaDB tier's no-contact population) died mid-suite with exit 1 and no JUnit
 * report. `publication_host_widget_native` imports
 * `publication/host_agent/src/media/probe.ts` → `../config`, which resolves the
 * agent's config AT IMPORT and `process.exit(1)`s under NODE_ENV=test unless its
 * env file is named or the checkout carries the package's `.test-tmp` scratch
 * tree — which only the PACKAGE's own preload plants. A root run therefore
 * lived or died by whether another tier had planted it first.
 *
 * The legs:
 *  - the REQUIRED set is derived from the filesystem: every `publication/**​/src/config.ts`
 *    package is declared (DAEMON_PACKAGES) or exempt with a reason;
 *  - an exempt package is OUT of the root suite's transitive import closure —
 *    every file under test/ (bunfig `root = "test"`), followed through static,
 *    re-export, dynamic and require edges as Bun's parser reads them (so a helper
 *    in src/ or scripts/ that imports a daemon counts); a planted dynamic import
 *    of an undeclared package must be reported (the control);
 *  - per declared package: its env file is this run's copy of `.env.test`,
 *    outside the checkout, under the variable the PACKAGE itself names
 *    (ENV_FILE_VAR), and its own resolver answers it with no `.test-tmp`.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { projectRoot } from '../../src/config/env.ts';
import { DAEMON_PACKAGES, UNDECLARED_DAEMON_PACKAGES } from '../helpers/daemon_packages.ts';

/** Every file under `dir` (repo-relative) whose name matches `pattern`. */
function filesUnder(dir: string, pattern: RegExp): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(join(projectRoot, dir), { withFileTypes: true })) {
		if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...filesUnder(path, pattern));
		else if (pattern.test(entry.name)) out.push(path);
	}
	return out;
}

/** `publication/<path>` of a repo-relative file under a daemon package's src/, else null. */
function daemonPackageOf(rel: string): string | null {
	const match = /^(publication\/(?:[a-z0-9_]+\/)*?[a-z0-9_]+)\/src\//.exec(rel);
	return match ? (match[1] as string) : null;
}

const SCANNER = new Bun.Transpiler({ loader: 'tsx' });
const SOURCE = /\.(ts|tsx|js|mjs)$/;

/** The repo file a relative specifier lands on (extension/index probing), else null. */
function landing(target: string, isFile: (rel: string) => boolean): string | null {
	for (const candidate of [target, `${target}.ts`, `${target}.js`, join(target, 'index.ts')]) {
		if (isFile(candidate)) return candidate;
	}
	return null;
}

/** The repo's own files: what the closure reads and follows. */
const REPO_FILES = {
	read: (rel: string) => readFileSync(join(projectRoot, rel), 'utf8'),
	isFile: (rel: string) => {
		const absolute = join(projectRoot, rel);
		return existsSync(absolute) && statSync(absolute).isFile();
	},
};

/**
 * The daemon packages the transitive import closure of `entries` reaches — each with
 * the first importer seen. `read` is injectable for the planted control. A specifier
 * that lands under a package's src/ counts even when the file is absent (so the
 * control needs no file on disk); only files that exist are followed further.
 */
function reachedDaemonPackages(
	entries: readonly string[],
	files: { read: (rel: string) => string; isFile: (rel: string) => boolean } = REPO_FILES,
	/** Filled with every file the closure walked (the caller may inspect it). */
	seen: Set<string> = new Set<string>(),
): Map<string, string> {
	const reached = new Map<string, string>();
	const queue = [...entries];
	while (queue.length > 0) {
		const rel = queue.pop() as string;
		if (seen.has(rel)) continue;
		seen.add(rel);
		let imports: { path: string }[];
		try {
			imports = SCANNER.scanImports(files.read(rel));
		} catch {
			continue; // not parseable as source (a fixture): it imports nothing at run time
		}
		for (const { path: specifier } of imports) {
			if (!specifier.startsWith('.')) continue; // bare packages / builtins: never a daemon src
			const target = relative(projectRoot, resolve(projectRoot, dirname(rel), specifier));
			const pkg = daemonPackageOf(target);
			if (pkg && !reached.has(pkg)) reached.set(pkg, rel);
			const next =
				SOURCE.test(target) || !target.includes('.') ? landing(target, files.isFile) : null;
			if (next && SOURCE.test(next) && !next.includes('node_modules')) queue.push(next);
		}
	}
	return reached;
}

/** Every `publication/**​/src/config.ts` package on disk. */
function packagesWithConfig(): string[] {
	return filesUnder('publication', /^config\.ts$/)
		.filter((rel) => rel.endsWith('/src/config.ts'))
		.map((rel) => daemonPackageOf(rel) as string)
		.sort();
}

const DECLARED = new Set<string>(DAEMON_PACKAGES.map((entry) => entry.packageDir));

describe('every daemon package with an import-time config is declared, or exempt and unreached', () => {
	test('the required set is the filesystem: every publication/**/src/config.ts is declared or exempt', () => {
		const onDisk = packagesWithConfig();
		expect(onDisk.length).toBeGreaterThanOrEqual(DAEMON_PACKAGES.length); // anti-vacuity
		const neither = onDisk.filter(
			(pkg) => !DECLARED.has(pkg) && !(pkg in UNDECLARED_DAEMON_PACKAGES),
		);
		expect(
			neither,
			'a daemon package with an import-time config is neither declared nor exempt',
		).toHaveLength(0);
		const staleExemptions = Object.keys(UNDECLARED_DAEMON_PACKAGES).filter(
			(pkg) => !onDisk.includes(pkg),
		);
		expect(staleExemptions, 'an exemption names no package on disk').toHaveLength(0);
		for (const pkg of DECLARED)
			expect(onDisk, `${pkg} is declared but has no src/config.ts`).toContain(pkg);
	});

	test("the root suite's transitive import closure reaches no undeclared daemon package", () => {
		const reached = reachedDaemonPackages(filesUnder('test', SOURCE));
		// anti-vacuity: the closure sees the imports the CI death came through
		expect(reached.has('publication/host_agent')).toBe(true);
		const undeclared = [...reached]
			.filter(([pkg]) => !DECLARED.has(pkg))
			.map(([pkg, by]) => `${pkg} (via ${by})`);
		expect(
			undeclared,
			'the root suite reaches a daemon package the root preload does not declare',
		).toHaveLength(0);
	});

	test('control: a planted dynamic import and a bare import of an undeclared package are reported', () => {
		const planted: Record<string, string> = {
			'test/unit/planted_a.test.ts': "await import('../../publication/zz_planted/src/x.ts');",
			'test/unit/planted_b.test.ts': "import '../helpers/planted_wrapper.ts';",
			'test/helpers/planted_wrapper.ts': "import '../../publication/zz_wrapped/v9/src/config.ts';",
		};
		const files = {
			read: (rel: string) => planted[rel] ?? '',
			isFile: (rel: string) => rel in planted,
		};
		const reached = reachedDaemonPackages(
			['test/unit/planted_a.test.ts', 'test/unit/planted_b.test.ts'],
			files,
		);
		expect([...reached.keys()].sort()).toEqual([
			'publication/zz_planted',
			'publication/zz_wrapped/v9',
		]);
	});

	test('the root preload is src-free, so it may precede test_media (bunfig entry 0)', () => {
		const walked = new Set<string>();
		reachedDaemonPackages(['test/preload/daemon_run_roots.ts'], REPO_FILES, walked);
		expect(walked.has('test/helpers/suite_run_root.ts')).toBe(true); // anti-vacuity: it was followed
		expect([...walked].filter((rel) => rel.startsWith('src/'))).toHaveLength(0);
	});

	test('control: the known dynamic import in tool_sitebuilder_stream_codes is seen', () => {
		const reached = reachedDaemonPackages(['test/unit/tool_sitebuilder_stream_codes.test.ts']);
		expect(reached.has('publication/site_builder')).toBe(true);
	});
});

describe('each declared package: its env file is named by the root preload under its OWN variable', () => {
	for (const entry of DAEMON_PACKAGES) {
		test(`${entry.packageDir}: the variable is the package's ENV_FILE_VAR; the file is this run's copy of .env.test, outside the checkout`, async () => {
			const pkg = (await import(join(projectRoot, entry.packageDir, 'src/config.ts'))) as {
				ENV_FILE_VAR: string;
			};
			expect<string>(entry.envFileVar).toBe(pkg.ENV_FILE_VAR);
			const named = process.env[entry.envFileVar];
			expect(named, `${entry.envFileVar} is set by the root preload`).toBeString();
			const file = named ?? '';
			expect(isAbsolute(file)).toBe(true);
			expect(relative(projectRoot, file).startsWith('..')).toBe(true);
			expect(readFileSync(file, 'utf8')).toBe(
				readFileSync(join(projectRoot, entry.packageDir, '.env.test'), 'utf8'),
			);
		});

		test(`${entry.packageDir}: its own resolver answers the declared file with no .test-tmp to lean on`, async () => {
			const pkg = (await import(join(projectRoot, entry.packageDir, 'src/config.ts'))) as {
				defaultEnvFilePath: (
					ambient: Record<string, string | undefined>,
					packageDir?: string,
				) => string;
			};
			// a package dir that does not exist: no .test-tmp, no .env.test fallback
			expect(pkg.defaultEnvFilePath(process.env, '/nonexistent/daemon_package')).toBe(
				process.env[entry.envFileVar] ?? 'unset',
			);
		});
	}
});
