/**
 * RCY-184 gate — EVERY KEY THE INSTALLER WRITES INTO .env IS A CONFIG-CATALOG KEY.
 *
 * `../private/.env` holds documented keys only (AGENTS.md). The installer used
 * to mint, require and show DEDALO_SALT_STRING — a key no catalog entry declares
 * and no v7 code reads (security/password_hash.ts: the salt is per password,
 * inside the hash; config/migration_map.ts: v6's key seeded a session token,
 * DROPPED) — while telling operators "the stored passwords cannot be verified
 * without it".
 *
 * Measured as an OUTCOME: persistConfig (the real writer) runs into a scratch
 * private dir (DEDALO_INSTALL_PRIVATE_DIR — the live ../private/.env is never
 * touched) over every phase-1 answer case (base, diffusion, mailer, serving
 * keys, air-gapped, thesauri, ontologies) and the developer route; every key of
 * the written file is a CONFIG_CATALOG key or a declared bootstrap key. Then the
 * retirement: a prior .env's DEDALO_SALT_STRING line is KEPT verbatim among the
 * preserved keys (never regenerated, never owned), and persist_config's verify
 * (run_files.ts persistedConfigMatches) passes a .env with no salt at all.
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import { parseEnvFile } from '../../src/config/env.ts';
import { persistConfig } from '../../src/core/install/config_persist.ts';
import { buildInstallPlan } from '../../src/core/install/install_plan.ts';
import { persistedConfigMatches } from '../../src/core/install/run_files.ts';
import { buildPlanFile } from '../../src/core/install/run_files_core.ts';
import { RUNTIME_PATH_BOOTSTRAP_KEYS } from '../../src/core/install/runtime_paths.ts';
import { setServerState } from '../../src/core/resolve/server_state.ts';
import { BASE_RECORD, CASES } from '../helpers/install_answer_cases.ts';

const scratchRoot = mkdtempSync(join(tmpdir(), 'dedalo_install_env_catalog_'));
let privateDir = '';

beforeEach(() => {
	privateDir = mkdtempSync(join(scratchRoot, 'private_'));
	process.env.DEDALO_INSTALL_PRIVATE_DIR = privateDir;
});
afterEach(() => {
	delete process.env.DEDALO_INSTALL_PRIVATE_DIR;
	setServerState({ install_status: undefined, information: undefined, info_key: undefined });
});
afterAll(() => rmSync(scratchRoot, { recursive: true, force: true }));

const DOCUMENTED = new Set([...Object.keys(CONFIG_CATALOG), ...RUNTIME_PATH_BOOTSTRAP_KEYS]);

/** The written .env's keys. */
function writtenKeys(): string[] {
	return Object.keys(parseEnvFile(readFileSync(join(privateDir, '.env'), 'utf8')));
}

const ANSWER_SETS: readonly { name: string; record: Record<string, unknown> }[] = [
	...CASES.map((item) => ({ name: item.name, record: item.record })),
	{ name: 'developer route', record: { ...BASE_RECORD, route: 'developer' } },
];

/** The keys the manual's table says the installer owns; a `KEY_*` stands for its family. */
function manualOwnedKeys(): string[] {
	const page = readFileSync(
		join(import.meta.dir, '../../docs/install/installer_reference.md'),
		'utf8',
	);
	const section = page.slice(page.indexOf('**The installer rewrites the keys it owns**'));
	const rows = section
		.slice(0, section.indexOf('\n### '))
		.split('\n')
		.filter(
			(line) => line.startsWith('| ') && !line.startsWith('| Section') && !line.startsWith('| ---'),
		);
	// the keys are the second cell; a value (`KEY=true`) and an option (`--mailer`) are not keys
	return rows.flatMap((row) => {
		const named = [...(row.split(' | ')[1] ?? '').matchAll(/`([A-Z][A-Z0-9_]+\*?)(?:=[^`]*)?`/g)];
		expect(named.length, `a row that names no key: ${row}`).toBeGreaterThan(0);
		return named.map((match) => match[1] as string);
	});
}

test('the manual’s table of owned keys is the plans’ own set (RDA-1030)', () => {
	const owned = new Set<string>();
	for (const { record } of ANSWER_SETS)
		for (const key of buildInstallPlan({ ...record }).envKeys) owned.add(key);
	// the keys an answer or a host must give: the address, the backup and PostgreSQL places
	const placed = {
		server_name: 'dedalo.example.org',
		pg_bin_path: '/usr/bin',
		backup_dir: '/srv/b',
	};
	for (const route of ['production', 'docker', 'trial'])
		for (const key of buildInstallPlan({ ...BASE_RECORD, ...placed, route }).envKeys)
			owned.add(key);
	const listed = manualOwnedKeys();
	const covers = (entry: string, key: string) =>
		entry.endsWith('*') ? key.startsWith(entry.slice(0, -1)) : entry === key;
	const ownedKeys = [...owned].sort();
	expect(ownedKeys.length).toBeGreaterThan(20);
	expect(listed.length).toBeGreaterThan(20);
	expect(ownedKeys.filter((key) => !listed.some((entry) => covers(entry, key)))).toEqual([]);
	expect(listed.filter((entry) => ![...owned].some((key) => covers(entry, key)))).toEqual([]);
});

describe('install .env ⊆ the config catalog (RCY-184)', () => {
	for (const { name, record } of ANSWER_SETS) {
		test(`${name}: every key persistConfig writes into a fresh .env is a catalog key`, async () => {
			await persistConfig({ ...record });
			const keys = writtenKeys();
			expect(keys.length).toBeGreaterThan(10);
			expect(keys.filter((key) => !DOCUMENTED.has(key))).toEqual([]);
			expect(keys).not.toContain('DEDALO_SALT_STRING');
		}, 30000);
	}

	test('a prior DEDALO_SALT_STRING is RETIRED: kept verbatim among the preserved keys, never regenerated or owned', async () => {
		writeFileSync(join(privateDir, '.env'), 'DEDALO_SALT_STRING=feedface\n', { mode: 0o600 });
		await persistConfig({ ...BASE_RECORD });
		const body = readFileSync(join(privateDir, '.env'), 'utf8');
		const preserved = body.slice(body.indexOf('# --- Preserved from the previous .env'));
		expect(preserved).toContain('DEDALO_SALT_STRING=feedface');
		expect(body.match(/^DEDALO_SALT_STRING=/gm)?.length).toBe(1);
		expect(buildInstallPlan({ ...BASE_RECORD }).envKeys).not.toContain('DEDALO_SALT_STRING');
	}, 30000);

	test("persist_config's verify passes a .env that has no DEDALO_SALT_STRING (the key is never required)", async () => {
		await persistConfig({ ...BASE_RECORD });
		const plan = buildPlanFile(buildInstallPlan({ ...BASE_RECORD }), {});
		const verdict = persistedConfigMatches(plan, 'terminal_installing', join(privateDir, '.env'));
		expect(verdict.detail).not.toContain('SALT');
		expect(verdict.ok).toBe(true);
	}, 30000);
});
