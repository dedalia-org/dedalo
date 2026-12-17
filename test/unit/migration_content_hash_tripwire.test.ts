/**
 * TRIPWIRE — every migration is FROZEN in install/db/migrations.lock.json, and
 * its declared class is honest (update audit 2026-10-29, U-23; design §1/§5 1.5;
 * owner decisions D-2, D-4).
 *
 *  1. every install/db/migrations file is ledgered with its exact sha256, and
 *     every ledger entry names a file — an edit after release fails here before
 *     it can fail on an install (where migrate.ts refuses it at boot);
 *  2. a `compatible` claim is PROVEN by the lexer (migration_ledger.ts
 *     isProvablyCompatible) — an index, a new table, a nullable column; anything
 *     the lexer cannot prove must be declared `incompatible`;
 *  3. a migration shipped after the line start names a catalog release
 *     (install/update/catalog.json) that runs a `schema` step, and an
 *     `incompatible` one only an `incompatible` release (a minor at least, D-4:
 *     catalog_file.ts enforces compat ⇒ minor) — so a patch can never carry a
 *     schema change the previous code cannot run against (D-2's rollback ground).
 *
 * HERMETIC: tracked files only. The runtime leg (record / refuse / backfill) is
 * test/unit/ops_migrations.test.ts.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { MIGRATIONS_DIR, shippedMigrationFiles } from '../../install/db/migrate.ts';
import {
	isProvablyCompatible,
	ledgerMismatch,
	type MigrationLedger,
	migrationSha256,
	readMigrationLedger,
} from '../../install/db/migration_ledger.ts';
import {
	incompatibleFilesOf,
	MIGRATION_SEAL_PATH,
	type MigrationSeal,
	readMigrationSeal,
	releaseTripleOf,
	ruledFiles,
	rulingProblems,
	sealed,
	sealHistoryDrift,
	sealViolations,
} from '../../install/db/migration_seal.ts';
import { RELEASE_PLANS } from '../../src/core/update/catalog.ts';
import {
	compareVersionArrays,
	DATA_LINE_START,
	parseVersionString,
} from '../../src/core/update/version.ts';
import { trackedRepoFiles } from '../helpers/deploy_artifact_corpus.ts';

const REPO_ROOT = join(import.meta.dir, '../..');
const ledger: MigrationLedger = await readMigrationLedger();
const seal: MigrationSeal = readMigrationSeal();
// the runner's own enumeration (migrate.ts) — the ledger is checked against what boot applies
const files = shippedMigrationFiles();
const contentOf = (file: string) => readFileSync(join(MIGRATIONS_DIR, file), 'utf8');

type Plans = typeof RELEASE_PLANS;

/** Why a ledger entry's release does not carry its class; null when it does. */
function releaseViolation(
	file: string,
	within: MigrationLedger = ledger,
	plans: Plans = RELEASE_PLANS,
): string | null {
	const entry = within.migrations[file];
	if (entry === undefined) return null;
	const triple = parseVersionString(entry.release);
	if (triple.length !== 3 || triple.some(Number.isNaN))
		return `${file}: release '${entry.release}' is not a version`;
	if (compareVersionArrays(triple, DATA_LINE_START) <= 0) return null;
	const plan = plans[entry.release];
	if (plan === undefined)
		return `${file}: release ${entry.release} is not in install/update/catalog.json`;
	if (!plan.steps.some((step) => step.kind === 'schema')) {
		return `${file}: release ${entry.release} runs no schema step`;
	}
	if (entry.class === 'incompatible' && plan.compat !== 'incompatible') {
		return `${file}: an incompatible migration needs an incompatible release (${entry.release} is ${plan.compat ?? 'code-only'})`;
	}
	return plan.compat === null ? `${file}: release ${entry.release} declares no compat` : null;
}

describe('migration content-hash tripwire — install/db/migrations.lock.json', () => {
	test('anti-vacuity: the shipped migrations are scanned', () => {
		expect(files.length).toBeGreaterThanOrEqual(14);
		expect(files).toContain('0001_baseline.sql');
	});

	test('every migration file is ledgered with its exact hash; every entry names a file', () => {
		const mismatches = files
			.map((file) => ledgerMismatch(file, contentOf(file), ledger))
			.filter((line): line is string => line !== null);
		expect(mismatches).toEqual([]);
		expect(Object.keys(ledger.migrations).filter((file) => !files.includes(file))).toEqual([]);
	});

	test('every `compatible` claim is lexer-proven', () => {
		const unproven = files.filter(
			(file) =>
				ledger.migrations[file]?.class === 'compatible' && !isProvablyCompatible(contentOf(file)),
		);
		expect(unproven).toEqual([]);
	});

	test('a migration after the line start rides a catalog release whose compat carries its class', () => {
		expect(files.map((file) => releaseViolation(file)).filter((line) => line !== null)).toEqual([]);
	});

	test('anti-vacuity: the release rule refuses each planted violation (every shipped file is line-start today)', () => {
		const planted = (klass: 'compatible' | 'incompatible', release: string): MigrationLedger => ({
			format: ledger.format,
			migrations: { '0099_probe.sql': { sha256: '0'.repeat(64), class: klass, release } },
		});
		const plans = {
			'7.0.1': { version: '7.0.1', compat: null, steps: [{ kind: 'code' }], declared: true },
			'7.0.2': {
				version: '7.0.2',
				compat: 'compatible',
				steps: [{ kind: 'code' }, { kind: 'schema' }],
				declared: true,
			},
			'7.1.0': {
				version: '7.1.0',
				compat: 'incompatible',
				steps: [{ kind: 'code' }, { kind: 'schema' }],
				declared: true,
			},
		} as unknown as Plans;
		const verdict = (klass: 'compatible' | 'incompatible', release: string) =>
			releaseViolation('0099_probe.sql', planted(klass, release), plans);
		expect(verdict('compatible', '7.0.9')).toMatch(/is not in install\/update\/catalog\.json/);
		expect(verdict('compatible', '7.0.1')).toMatch(/runs no schema step/);
		expect(verdict('incompatible', '7.0.2')).toMatch(/needs an incompatible release/);
		expect(verdict('compatible', 'x.y')).toMatch(/is not a version/);
		expect(verdict('compatible', '7.0.2')).toBeNull();
		expect(verdict('incompatible', '7.1.0')).toBeNull();
	});

	test('anti-vacuity: the lexer proves only the additive shapes', () => {
		for (const compatible of [
			'CREATE INDEX IF NOT EXISTS a_idx ON dedalo_ts_x (id);',
			"SET LOCAL lock_timeout = '5s';\nCREATE INDEX CONCURRENTLY a_idx ON matrix USING gin (data);",
			'DROP INDEX IF EXISTS a_idx, b_idx; ANALYZE matrix_time_machine (tm_role);',
			"CREATE TABLE IF NOT EXISTS dedalo_ts_x (id int); COMMENT ON TABLE dedalo_ts_x IS 'x';",
			'ALTER TABLE matrix ADD COLUMN IF NOT EXISTS probe smallint NULL;',
			"-- don't panic: a quote in a comment\nCREATE INDEX a_idx ON matrix (id);",
			'CREATE SEQUENCE IF NOT EXISTS public.x_seq START WITH 1 INCREMENT BY 1 NO MINVALUE NO MAXVALUE CACHE 1;',
			'ALTER SEQUENCE public.x_seq OWNED BY public.x.id;',
		]) {
			expect(isProvablyCompatible(compatible), compatible).toBe(true);
		}
		for (const incompatible of [
			'CREATE UNIQUE INDEX a_idx ON matrix (id);',
			'ALTER TABLE matrix ADD COLUMN IF NOT EXISTS probe smallint DEFAULT 0;',
			'ALTER TABLE matrix ADD COLUMN IF NOT EXISTS probe smallint NOT NULL;',
			'ALTER TABLE matrix DROP COLUMN probe;',
			"UPDATE dedalo_ts_x SET data = '{}' WHERE id = 1;",
			'DO $$ BEGIN CREATE INDEX a_idx ON matrix (id); END $$;',
			'CREATE TABLE dedalo_ts_x (id int);',
			'-- only a comment',
			"COMMENT ON TABLE t IS '--'; DROP TABLE matrix_x;",
			"COMMENT ON TABLE t IS 'it''s -- fine'; DROP TABLE matrix_x;",
			"COMMENT ON TABLE t IS 'never closed",
			'/* never closed CREATE INDEX a ON b (c);',
			'CREATE SEQUENCE public.x_seq;',
			'CREATE SEQUENCE IF NOT EXISTS public.x_seq OWNED BY public.matrix.id;',
			'ALTER SEQUENCE public.x_seq RESTART WITH 1;',
			'ALTER SEQUENCE public.x_seq OWNED BY public.x.id, RESTART;',
			// RCX-239: an E-string takes backslash escapes the lexer does not —
			// Postgres reads E'\'' as one literal, then runs the DROP
			"COMMENT ON TABLE matrix IS E'\\''; DROP TABLE matrix_x; --'",
			"COMMENT ON TABLE matrix IS e'\\''; DROP TABLE matrix_x; --'",
			// a digit-bearing dollar tag is still a dollar-quoted (unlexed) body:
			// Postgres reads $q1$'$q1$ as the literal ', then runs the DROP
			"COMMENT ON TABLE t IS $q1$'$q1$; DROP TABLE matrix_x; --'",
			'DO $a1$ BEGIN DROP TABLE matrix_x; END $a1$;',
			// a new table that changes an existing one's reads/writes, or is not a plain definition
			'CREATE TABLE IF NOT EXISTS matrix_p PARTITION OF matrix FOR VALUES IN (1);',
			'CREATE TABLE IF NOT EXISTS matrix_copy AS SELECT * FROM matrix;',
			'CREATE TABLE IF NOT EXISTS matrix_copy (id, data) AS SELECT id, data FROM matrix;',
			'CREATE TABLE IF NOT EXISTS matrix_child (x int) INHERITS (matrix);',
		]) {
			expect(isProvablyCompatible(incompatible), incompatible).toBe(false);
		}
	});

	/**
	 * 4. THE SEAL (owner ruling C31, 2026-11-13 — install/db/migration_seal.ts): a
	 * triple whose first build was cut (`changes/<X.Y.Z>/` or `changes/<X.Y.Z>-<pre>/`
	 * exists) is SEALED, and no `incompatible` migration outside its seal set names
	 * it as release — the data model cannot move inside one triple (the 2026-11-11
	 * same-triple ruling, now a checked property instead of a convention).
	 */
	describe('the seal: no incompatible migration inside a built triple (C31)', () => {
		/** The triples with a release directory under changes/ (a cut happened). */
		const builtTriples = [
			...new Set(
				trackedRepoFiles()
					.map((path) => /^changes\/([^/]+)\/release\.json$/.exec(path)?.[1])
					.filter((version): version is string => version !== undefined)
					.map((version) => releaseTripleOf(version))
					.filter((triple): triple is string => triple !== null),
			),
		].sort();

		test('anti-vacuity: at least one triple has been built, and it is sealed with its incompatible set', () => {
			expect(builtTriples.length).toBeGreaterThanOrEqual(1);
			expect(builtTriples).toContain('7.0.0');
			expect(seal.triples['7.0.0']).toEqual(incompatibleFilesOf(ledger, '7.0.0'));
			expect((seal.triples['7.0.0'] ?? []).length).toBeGreaterThanOrEqual(7);
		});

		test('every triple that has been built is sealed (the release cut wrote it)', () => {
			expect(builtTriples.filter((triple) => seal.triples[triple] === undefined)).toEqual([]);
		});

		test('every sealed triple holds exactly its incompatible set — none added after the seal', () => {
			expect(sealViolations(ledger, seal)).toEqual([]);
		});

		/**
		 * The seal is not self-attested (review 2026-11-14): `sealViolations` compares
		 * the ledger with the seal FILE, so adding a file to BOTH silenced the gate — the
		 * 0015 incident wearing the seal. A triple's set is frozen at its first build,
		 * and git history is where that first build lives: every COMMITTED version of
		 * migrations.sealed.json must agree with the working tree on every triple it
		 * seals — no file added, none removed (full clones everywhere: CI checks out
		 * with fetch-depth 0, so the history is visible wherever this gate runs).
		 * The one admitted addition is a file an OWNER RULING in the seal names
		 * (`rulings`, append-only — a committed ruling can never be dropped or edited).
		 */
		test('a sealed set is FROZEN against every committed version of the seal (no addition, no removal — the law lives in history, not in the file)', () => {
			const sealFile = relative(REPO_ROOT, MIGRATION_SEAL_PATH);
			const shas = Bun.spawnSync(['git', 'log', '--format=%H', '--', sealFile], {
				cwd: REPO_ROOT,
			})
				.stdout.toString()
				.split('\n')
				.filter((sha) => sha !== '');
			expect(shas.length, 'no committed seal visible (shallow clone?)').toBeGreaterThan(0);
			const drift: string[] = [];
			let judged = 0;
			for (const sha of shas) {
				const run = Bun.spawnSync(['git', 'show', `${sha}:${sealFile}`], {
					cwd: REPO_ROOT,
				});
				if (run.exitCode !== 0) continue;
				const past = JSON.parse(run.stdout.toString()) as Partial<MigrationSeal>;
				judged += Object.keys(past.triples ?? {}).length;
				drift.push(...sealHistoryDrift(past, seal, sha.slice(0, 10)));
			}
			expect(judged).toBeGreaterThan(0);
			expect(drift).toEqual([]);
			// 7.0.0 was sealed retroactively at beta.8 with exactly 7 files; the owner's
			// E9 ruling (2026-12-13) admitted exactly two more and the RCZ-080 ruling
			// (2026-12-17) one more: these numbers are history now
			const ruled = ruledFiles(seal, '7.0.0');
			expect([...ruled].sort()).toEqual([
				'0018_record_generation_epoch_bigint.sql',
				'0019_log_ids_bigint_online.sql',
				'0021_activity_diffusion_address_unique_online.sql',
			]);
			expect(seal.triples['7.0.0']?.filter((file) => !ruled.has(file))).toHaveLength(7);
			expect(rulingProblems(seal)).toEqual([]);
		});

		test('anti-vacuity: the history freeze admits an addition only by a ruling, never a removal, and keeps every committed ruling', () => {
			const before: MigrationSeal = { format: 1, triples: { '7.0.0': ['a.sql'] } };
			const ruling = {
				triple: '7.0.0',
				files: ['b.sql'],
				date: '2026-12-13',
				ruling: 'probe ruling',
			};
			const added: MigrationSeal = { format: 1, triples: { '7.0.0': ['a.sql', 'b.sql'] } };
			expect(sealHistoryDrift(before, added, 'p')).toEqual([
				expect.stringMatching(/added without an owner ruling: b\.sql/),
			]);
			const ruledNow: MigrationSeal = { ...added, rulings: [ruling] };
			expect(sealHistoryDrift(before, ruledNow, 'p')).toEqual([]);
			// a ruling admits only the files it names
			const extra: MigrationSeal = {
				...ruledNow,
				triples: { '7.0.0': ['a.sql', 'b.sql', 'c.sql'] },
			};
			expect(sealHistoryDrift(before, extra, 'p')).toEqual([
				expect.stringMatching(/added without an owner ruling: c\.sql/),
			]);
			// a removal is never admitted, ruling or not
			const removed: MigrationSeal = {
				format: 1,
				triples: { '7.0.0': ['b.sql'] },
				rulings: [ruling],
			};
			expect(sealHistoryDrift(before, removed, 'p')).toEqual([
				expect.stringMatching(/removed a\.sql/),
			]);
			// a committed ruling dropped or edited is drift (rulings are append-only)
			expect(sealHistoryDrift(ruledNow, added, 'p')).toEqual([
				expect.stringMatching(/ruling of 2026-12-13 on 7\.0\.0 .* dropped or edited/),
			]);
			expect(
				sealHistoryDrift(ruledNow, { ...ruledNow, rulings: [{ ...ruling, ruling: 'other' }] }, 'p'),
			).toEqual([expect.stringMatching(/dropped or edited/)]);
			// ...but the same ruling re-rendered (key order) is the same ruling
			const reordered = Object.fromEntries(Object.entries(ruling).reverse()) as typeof ruling;
			expect(sealHistoryDrift(ruledNow, { ...ruledNow, rulings: [reordered] }, 'p')).toEqual([]);
			// a ruling must name files its triple's seal set carries, and be well formed
			expect(
				rulingProblems({ format: 1, triples: { '7.0.0': ['a.sql'] }, rulings: [ruling] }),
			).toEqual([
				expect.stringMatching(/admits b\.sql but the 7\.0\.0 seal set does not carry it/),
			]);
			expect(
				rulingProblems({ ...ruledNow, rulings: [{ ...ruling, date: 'today', ruling: '' }] }),
			).toEqual([expect.stringMatching(/YYYY-MM-DD date and the ruling/)]);
		});

		test('anti-vacuity: an incompatible file added to a sealed triple is red; a compatible one, or an unsealed triple, is not; a sealed file the ledger drops is red', () => {
			const planted = (klass: 'compatible' | 'incompatible', release: string): MigrationLedger => ({
				format: ledger.format,
				migrations: {
					...ledger.migrations,
					'0099_probe.sql': { sha256: '0'.repeat(64), class: klass, release },
				},
			});
			expect(sealViolations(planted('incompatible', '7.0.0'), seal)).toEqual([
				expect.stringMatching(/^0099_probe\.sql: release 7\.0\.0 is SEALED .*next minor/),
			]);
			expect(sealViolations(planted('compatible', '7.0.0'), seal)).toEqual([]);
			expect(sealViolations(planted('incompatible', '7.1.0'), seal)).toEqual([]);
			const dropped: MigrationLedger = {
				format: ledger.format,
				migrations: Object.fromEntries(
					Object.entries(ledger.migrations).filter(
						([file]) => file !== '0015_dd_ontology_machine_names.sql',
					),
				),
			};
			expect(sealViolations(dropped, seal)).toEqual([
				expect.stringMatching(
					/^0015_dd_ontology_machine_names\.sql: sealed under 7\.0\.0 but the ledger does not carry it/,
				),
			]);
			// The cut's hook: sealing a new triple freezes its current incompatible set; a sealed one is unchanged.
			const next = sealed(seal, planted('incompatible', '7.1.0'), '7.1.0');
			expect(next.triples['7.1.0']).toEqual(['0099_probe.sql']);
			expect(Object.keys(next.triples)).toEqual(['7.0.0', '7.1.0']);
			expect(sealed(seal, planted('incompatible', '7.0.0'), '7.0.0')).toBe(seal);
			expect(releaseTripleOf('7.0.1-beta.2')).toBe('7.0.1');
			expect(releaseTripleOf('7.0.1')).toBe('7.0.1');
			expect(releaseTripleOf('x.y')).toBeNull();
		});
	});

	test('anti-vacuity: an edited or unledgered file is caught, and the hash is of the exact bytes', () => {
		const [first] = files as [string];
		expect(ledgerMismatch(first, `${contentOf(first)}\n`, ledger)).toMatch(
			/does not match its frozen hash/,
		);
		expect(ledgerMismatch('9999_probe.sql', 'SELECT 1', ledger)).toMatch(
			/is not in install\/db\/migrations\.lock\.json/,
		);
		expect(migrationSha256('SELECT 1')).not.toBe(migrationSha256('SELECT 1\n'));
	});
});
