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
 * The legs: every daemon package a root test file imports from is declared by
 * the root preload; each declared env file is this run's own copy of the
 * package's `.env.test`, outside the checkout; and the package's own resolver
 * answers it with NO `.test-tmp` to lean on (a package dir that does not exist).
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { projectRoot } from '../../src/config/env.ts';
import { DAEMON_PACKAGES } from '../helpers/daemon_packages.ts';

/** Every `.ts` file under `dir` (repo-relative). */
function tsFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(join(projectRoot, dir), { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...tsFiles(path));
		else if (entry.name.endsWith('.ts')) out.push(path);
	}
	return out;
}

/** The daemon packages (`publication/<name>`) the root suite's files import from. */
function importedDaemonPackages(): Map<string, string[]> {
	const found = new Map<string, string[]>();
	for (const file of [
		...tsFiles('test/unit'),
		...tsFiles('test/integration'),
		...tsFiles('test/helpers'),
	]) {
		const text = readFileSync(join(projectRoot, file), 'utf8');
		for (const match of text.matchAll(/from\s+['"][./]*publication\/([a-z_]+)\/src\//g)) {
			const name = `publication/${match[1]}`;
			found.set(name, [...(found.get(name) ?? []), file]);
		}
	}
	return found;
}

describe('the daemon packages the root suite imports are declared by its preload', () => {
	test('every imported daemon package with an import-time config is declared', () => {
		const imported = importedDaemonPackages();
		expect(imported.size).toBeGreaterThan(0); // anti-vacuity: the census sees the imports
		const declared = new Set<string>(DAEMON_PACKAGES.map((entry) => entry.packageDir));
		const undeclared = [...imported.keys()].filter(
			(name) =>
				!declared.has(name) &&
				statSync(join(projectRoot, name, '.env.test'), { throwIfNoEntry: false }),
		);
		expect(
			undeclared,
			'a root test imports a daemon package the root preload does not declare',
		).toHaveLength(0);
	});

	for (const entry of DAEMON_PACKAGES) {
		test(`${entry.packageDir}: its env file is this run's copy of .env.test, outside the checkout`, () => {
			const named = process.env[entry.envFileVar];
			expect(named, `${entry.envFileVar} is set by the root preload`).toBeString();
			const file = named ?? '';
			expect(isAbsolute(file)).toBe(true);
			expect(relative(projectRoot, file).startsWith('..')).toBe(true);
			expect(readFileSync(file, 'utf8')).toBe(
				readFileSync(join(projectRoot, entry.packageDir, '.env.test'), 'utf8'),
			);
		});
	}

	test('host_agent resolves its env file with no .test-tmp anywhere to lean on', async () => {
		const { defaultEnvFilePath } = await import('../../publication/host_agent/src/config.ts');
		expect(defaultEnvFilePath(process.env, '/nonexistent/host_agent')).toBe(
			process.env.DEDALO_HOST_AGENT_ENV_FILE ?? 'unset',
		);
	});

	test('site_builder resolves its env file from the declared variable', async () => {
		const { defaultEnvFilePath } = await import('../../publication/site_builder/src/config.ts');
		expect(defaultEnvFilePath(process.env)).toBe(process.env.DEDALO_SITE_ENV_FILE ?? 'unset');
	});
});
