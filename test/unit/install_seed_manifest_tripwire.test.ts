/**
 * TRIPWIRE — the committed install seed is the one the compiler wrote, from the
 * sources in this checkout (2026-10-09).
 *
 * install/db/dedalo_install.pgsql.gz is a binary blob every fresh install
 * restores. Before this gate nothing tied it to anything: it was hand-patched,
 * then rebuilt from whatever database a button was pressed in (one such build
 * shipped a 2022 data typo that broke every fresh install). It is now COMPILED
 * from repo sources (src/core/install/seed_build.ts) and its manifest
 * (install/db/dedalo_install.manifest.json, seed_manifest.ts) records the seed's
 * sha256, its content digest and row counts, and a sha256 per source file.
 *
 * RED when: the seed is not the file the compiler wrote; its content or row
 * counts differ from the manifest; a DATA source changed, appeared (a new
 * migration) or vanished since the compile (STALE — run `bun run seed:build`);
 * the compiler's declared rules changed; the engine version moved.
 *
 * DATA, NOT CODE (P2-18 ruling B, 2026-12-20). The data sources are the compiler's
 * declared inputs plus every DATA module its import closure imports — DERIVED by
 * `compilerClosure` (a planted tree proves the walk), never a hand list. Its ~600
 * code files are recorded in the manifest for diagnostics only: a seed is stale
 * when rebuilding it gives other bytes, and that is seed_build_native's
 * REPRODUCIBLE leg on every DB-tier run (`reproducibleFindings`, planted here).
 *
 * HERMETIC: two files and the sources, no database. Planted controls prove
 * every finding fires.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { projectRoot } from '../../src/config/env.ts';
import { SEED_DUMP_PATH, SEED_MANIFEST_PATH } from '../../src/core/install/paths.ts';
import {
	compilerClosure,
	copyRowCounts,
	manifestFindings,
	observeCommittedSeed,
	reproducibleFindings,
	SEED_COMPILER_ENTRIES,
	type SeedManifest,
	type SeedObservation,
	seedContentDigest,
	seedSourceFiles,
} from '../../src/core/install/seed_manifest.ts';
import {
	ONTOLOGY_RELEASE_DIR,
	SEED_LANGS_PATH,
	SEED_ONTOLOGY_TLDS,
	SEED_REGISTRY_PATH,
	SEED_SCAFFOLD_PATH,
	SEED_SCHEMA_PATH,
} from '../../src/core/install/seed_sources.ts';

const manifest = (): SeedManifest =>
	JSON.parse(readFileSync(SEED_MANIFEST_PATH, 'utf8')) as SeedManifest;

describe('install seed manifest tripwire', () => {
	test('the manifest is vendored next to the seed', () => {
		expect(existsSync(SEED_DUMP_PATH)).toBe(true);
		expect(existsSync(SEED_MANIFEST_PATH), 'run `bun run seed:build`').toBe(true);
	});

	test('the committed seed agrees with its manifest and with the sources (no finding)', async () => {
		expect(manifestFindings(manifest(), await observeCommittedSeed(SEED_DUMP_PATH))).toEqual([]);
	});

	test('the manifest names every source the compiler reads (anti-vacuity)', async () => {
		const files = await seedSourceFiles();
		expect(files.length).toBeGreaterThan(20);
		// Derived from the compiler's own declarations — never a hand list of paths.
		const expected = [
			SEED_SCHEMA_PATH,
			SEED_LANGS_PATH,
			SEED_REGISTRY_PATH,
			SEED_SCAFFOLD_PATH,
			join(ONTOLOGY_RELEASE_DIR, 'ontology.json'),
			...SEED_ONTOLOGY_TLDS.map((tld) => join(ONTOLOGY_RELEASE_DIR, `${tld}.copy.gz`)),
		].map((path) => relative(projectRoot, path));
		for (const file of expected) expect(files).toContain(file);
		expect(files.some((file) => file.startsWith('install/db/migrations/'))).toBe(true);
		// the closure's data modules — the audit's named miss (P2-18) among them
		for (const data of (await compilerClosure()).data) expect(files).toContain(data);
		expect(files).toContain('src/core/db/db_pg_definitions.json');
		expect(Object.keys(manifest().sources)).toEqual(files);
	});

	test("the manifest records the compiler's code closure — shape only: drift is never a hermetic finding (ruling B)", async () => {
		const { code } = await compilerClosure();
		expect(code).toEqual(expect.arrayContaining([...SEED_COMPILER_ENTRIES]));
		expect(code).toContain('src/core/db/db_assets.ts');
		// What the compile recorded: its entries, a real closure, a digest. Whether the
		// list still matches HEAD is the DB tier's question (seed_build_native compares a
		// fresh compile's closure) — an import added anywhere in ~600 engine files does
		// not make the seed stale.
		const recorded = manifest().code_closure;
		expect(recorded.files).toEqual(expect.arrayContaining([...SEED_COMPILER_ENTRIES]));
		expect(recorded.files.length).toBeGreaterThan(100);
		expect(recorded.digest).toMatch(/^[0-9a-f]{64}$/);
	});

	test('planted: the closure walk follows static, dynamic and extensionless imports, sorts code from data, and refuses an import that resolves to nothing', async () => {
		const tree = mkdtempSync(join(tmpdir(), 'dedalo-seed-closure-'));
		try {
			const put = (path: string, text: string) => {
				mkdirSync(dirname(join(tree, path)), { recursive: true });
				writeFileSync(join(tree, path), text);
			};
			put(
				'entry.ts',
				"import a from './lib';\nimport type { T } from './types.ts';\nexport const x: T = a;\n",
			);
			put(
				'lib.ts',
				"import rows from './assets/rows.json';\nexport default async () => [rows, await import('./late/index.ts')];\n",
			);
			put(
				'types.ts',
				"import never from './never.json';\nexport type T = unknown;\nexport const n = never;\n",
			);
			put(
				'late/index.ts',
				"import sql from '../schema.sql' with { type: 'text' };\nexport { sql };\n",
			);
			put('assets/rows.json', '[]');
			put('schema.sql', 'select 1;');
			put('never.json', '{}');
			put('unrelated.json', '{}');
			expect(await compilerClosure(['entry.ts'], tree)).toEqual({
				code: ['entry.ts', 'late/index.ts', 'lib.ts'],
				data: ['assets/rows.json', 'schema.sql'],
			});
			put('lib.ts', "import gone from './gone.json';\nexport default gone;\n");
			await expect(compilerClosure(['entry.ts'], tree)).rejects.toThrow(
				/gone\.json resolves to no file/,
			);
		} finally {
			rmSync(tree, { recursive: true, force: true });
		}
	});

	test('planted: a code change that alters the seed is STALE with the fix; one that does not is green (ruling B)', () => {
		const committed = manifest();
		const closure = {
			digest: 'other',
			files: [...committed.code_closure.files, 'src/core/new.ts'],
		};
		const editedNoEffect = { ...committed, code_closure: closure };
		expect(reproducibleFindings(editedNoEffect, committed)).toEqual([]);
		const editedSeed = {
			...editedNoEffect,
			seed: { ...committed.seed, content_sha256: 'f'.repeat(64) },
		};
		const [finding, ...more] = reproducibleFindings(editedSeed, committed);
		expect(more).toEqual([]);
		expect(finding).toMatch(/STALE: the committed seed is not what HEAD compiles to/);
		expect(finding).toContain('bun run seed:build');
		expect(finding).toContain('added: src/core/new.ts');
		expect(
			reproducibleFindings(
				{ ...committed, tables: { ...committed.tables, matrix: -1 } },
				committed,
			),
		).toEqual([expect.stringMatching(/row counts .*bun run seed:build/)]);
	});

	test('planted: every disagreement is a finding', () => {
		const base = manifest();
		const observed: SeedObservation = {
			seedSha256: base.seed.sha256,
			contentSha256: base.seed.content_sha256,
			tables: base.tables,
			sources: base.sources,
			rulesDigest: base.rules_digest,
			engineVersion: base.engine_version,
		};
		expect(manifestFindings(base, observed)).toEqual([]);
		const [firstSource = ''] = Object.keys(base.sources);
		const { [firstSource]: _gone, ...withoutFirst } = base.sources;
		const cases: [Partial<SeedObservation>, RegExp][] = [
			[{ seedSha256: 'x' }, /not the one the compiler wrote/],
			[{ contentSha256: 'x' }, /content differs/],
			[{ tables: { ...base.tables, matrix: 1 } }, /row counts differ/],
			[{ sources: { ...base.sources, [firstSource]: 'x' } }, /STALE: source .* changed/],
			[
				{ sources: { ...base.sources, 'install/db/migrations/9999_new.sql': 'x' } },
				/STALE: source .* newer/,
			],
			[{ sources: withoutFirst }, /STALE: source .* gone/],
			[{ rulesDigest: 'x' }, /compiler rules changed/],
			[{ engineVersion: '9.9.9' }, /compiled for/],
		];
		for (const [mutation, finding] of cases) {
			const findings = manifestFindings(base, { ...observed, ...mutation });
			expect(findings.length, JSON.stringify(mutation)).toBe(1);
			expect(findings[0]).toMatch(finding);
		}
	});

	test('planted: the content digest ignores only pg_dump per-run noise; row counts read COPY blocks', () => {
		const dump = [
			'\\restrict AbC',
			'-- Dumped from database version 18.4',
			'-- Started on 2026-10-09',
			'COPY public.matrix_users (id, data) FROM stdin;',
			'1\t{}',
			'\\.',
			'COPY public.matrix (id) FROM stdin;',
			'\\.',
			'\\unrestrict AbC',
		].join('\n');
		const noise = dump
			.replace('AbC', 'XyZ')
			.replace('2026-10-09', '2027-01-01')
			.replace('18.4', '19.0');
		expect(seedContentDigest(noise)).toBe(seedContentDigest(dump));
		expect(seedContentDigest(dump.replace('1\t{}', '1\t{"a":1}'))).not.toBe(
			seedContentDigest(dump),
		);
		expect(copyRowCounts(dump)).toEqual({ matrix: 0, matrix_users: 1 });
	});
});
