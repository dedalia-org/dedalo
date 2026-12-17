/**
 * THE ONLINE UNIQUE ATTACH (RCZ-080, owner ruling 2026-12-17) —
 * install/db/attach_unique.ts, the `dedalo_attach_unique_constraint` directive.
 *
 * A declared UNIQUE (section_id, section_tipo) reaches an updated install with
 * duplicates present: per address the NEWEST row (highest id) is kept, every
 * other row is written IN FULL to the update log and only then deleted (no
 * deletion commits without its log line on disk), the index is built
 * CONCURRENTLY (a duplicate written meanwhile is removed in a further round),
 * and the constraint is attached USING the index — identical to the seed's
 * `ADD CONSTRAINT … UNIQUE`. A re-run is a no-op.
 *
 * Scratch surfaces on the marked suite DB: the `zz_rcz080_*` tables (dropped
 * after); the runner leg works on matrix_activity_diffusion itself (no
 * duplicates there: nothing reaches update.log) and leaves its constraint as
 * it found it.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { attachUniqueConstraint, MAX_ATTEMPTS } from '../../install/db/attach_unique.ts';
import { MIGRATIONS_DIR, runMigrations, runOnlineMigrations } from '../../install/db/migrate.ts';
import { ATTACH_UNIQUE_TARGETS, parseOnlineMigration } from '../../install/db/online_migration.ts';
import { sql, sqlStateOf } from '../../src/core/db/postgres.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

type Reserved = typeof sql;

const TABLE = 'zz_rcz080_attach';
const CONTROL = 'zz_rcz080_control';
const CONSTRAINT = `${TABLE}_section_id_section_tipo_key`;
const COLUMNS = ['section_id', 'section_tipo'] as const;
const FILE = '0021_activity_diffusion_address_unique_online.sql';
const REAL = 'matrix_activity_diffusion';
const REAL_CONSTRAINT = 'matrix_activity_diffusion_section_id_section_tipo_key';
const dir = scratchDir('rcz080_attach');

async function buildTable(name: string): Promise<void> {
	await sql.unsafe(`DROP TABLE IF EXISTS "${name}"`, []);
	await sql.unsafe(
		`CREATE TABLE "${name}" (id bigserial PRIMARY KEY, section_id integer NOT NULL,
		 section_tipo character varying NOT NULL, data jsonb)`,
		[],
	);
}

async function insert(rows: [number, string, number][]): Promise<void> {
	for (const [sectionId, sectionTipo, n] of rows) {
		await sql.unsafe(
			`INSERT INTO "${TABLE}" (section_id, section_tipo, data) VALUES ($1, $2, jsonb_build_object('n', $3::int))`,
			[sectionId, sectionTipo, n],
		);
	}
}

/** (section_id, section_tipo) → data.n of each surviving row, plus the ids. */
async function survivors(): Promise<{ id: number; key: string; n: number }[]> {
	const rows = (await sql.unsafe(
		`SELECT id, section_id || '/' || section_tipo AS key, (data->>'n')::int AS n FROM "${TABLE}" ORDER BY id`,
		[],
	)) as { id: number | string; key: string; n: number }[];
	return rows.map((row) => ({ id: Number(row.id), key: row.key, n: row.n }));
}

async function constraintDef(table: string, name: string): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = to_regclass($1) AND conname = $2`,
		[`public.${table}`, name],
	)) as { def: string }[];
	return rows[0]?.def ?? null;
}

async function indexDef(name: string): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT pg_get_indexdef(c.oid) AS def FROM pg_class c WHERE c.relname = $1 AND c.relkind = 'i'`,
		[name],
	)) as { def: string }[];
	return rows[0]?.def ?? null;
}

/** The attach on a reserved connection, as the online runner does. */
async function attach(hooks: Parameters<typeof attachUniqueConstraint>[2] = {}) {
	const reserved = (await sql.reserve()) as unknown as Reserved & { release(): void };
	try {
		return await attachUniqueConstraint(
			reserved,
			{ table: TABLE, constraint: CONSTRAINT, columns: COLUMNS },
			{ file: FILE, ...hooks },
		);
	} finally {
		reserved.release();
	}
}

const logText = (path: string) => {
	try {
		return readFileSync(path, 'utf8');
	} catch {
		return '';
	}
};

let realHadConstraint = true;

beforeAll(async () => {
	await assertTestDatabase('attach_unique_native');
	realHadConstraint = (await constraintDef(REAL, REAL_CONSTRAINT)) !== null;
});

afterAll(async () => {
	await sql.unsafe(`DROP TABLE IF EXISTS "${TABLE}"`, []);
	await sql.unsafe(`DROP TABLE IF EXISTS "${CONTROL}"`, []);
	// the runner leg leaves the real ledger as it found it (a failed leg too)
	const present = (await constraintDef(REAL, REAL_CONSTRAINT)) !== null;
	if (realHadConstraint && !present) {
		// a failed leg may leave the index without the constraint: drop it first
		await sql.unsafe(`DROP INDEX IF EXISTS "${REAL_CONSTRAINT}"`, []);
		await sql.unsafe(
			`ALTER TABLE "${REAL}" ADD CONSTRAINT "${REAL_CONSTRAINT}" UNIQUE (section_id, section_tipo)`,
			[],
		);
	}
	if (!realHadConstraint && present) {
		await sql.unsafe(`ALTER TABLE "${REAL}" DROP CONSTRAINT "${REAL_CONSTRAINT}"`, []);
	}
});

describe('online UNIQUE attach (RCZ-080)', () => {
	test('A1 duplicates: newest kept, every removed row logged in full, the constraint = the seed-declared one', async () => {
		await buildTable(TABLE);
		await insert([
			[1, 'test3', 1],
			[1, 'test3', 2],
			[1, 'test3', 3],
			[2, 'test3', 4],
			[2, 'test3', 5],
			[3, 'test3', 6],
			[1, 'test4', 7],
		]);
		const before = await survivors();
		const log = join(dir, 'a1_update.log');
		const outcome = await attach({ logPath: log });
		expect(outcome).toEqual({ state: 'attached', removed: 3 });
		// the NEWEST row (highest id) of each address survives, nothing else
		expect((await survivors()).map((row) => row.n)).toEqual([3, 5, 6, 7]);
		// every removed row is in the log IN FULL (its id and its whole content)
		const text = logText(log);
		const removed = before.filter((row) => [1, 2, 4].includes(row.n));
		for (const row of removed) {
			const line = text.split('\n').find((entry) => entry.includes(`${TABLE} id ${row.id} `));
			expect(line, `log line for id ${row.id}`).toBeDefined();
			const json = JSON.parse((line as string).slice((line as string).indexOf(': {') + 2));
			expect(json).toEqual({
				id: row.id,
				section_id: Number(row.key.split('/')[0]),
				section_tipo: 'test3',
				data: { n: row.n },
			});
		}
		expect(text.match(/ removing zz_rcz080_attach id /g)?.length).toBe(3);
		// the batch's delete is confirmed AFTER its commit (the lines above were its intent)
		expect(text).toMatch(/batch [0-9a-f-]{36} committed: 3 row\(s\) of zz_rcz080_attach deleted/);
		// identical to what the seed's `ADD CONSTRAINT … UNIQUE (…)` produces
		await buildTable(CONTROL);
		await sql.unsafe(
			`ALTER TABLE "${CONTROL}" ADD CONSTRAINT "${CONTROL}_section_id_section_tipo_key" UNIQUE (section_id, section_tipo)`,
			[],
		);
		expect(await constraintDef(TABLE, CONSTRAINT)).toBe(
			(await constraintDef(CONTROL, `${CONTROL}_section_id_section_tipo_key`)) as string,
		);
		const attached = await indexDef(CONSTRAINT);
		const declared = await indexDef(`${CONTROL}_section_id_section_tipo_key`);
		expect(attached).not.toBeNull();
		expect(attached?.replaceAll(TABLE, 'T')).toBe(declared?.replaceAll(CONTROL, 'T') as string);
		// and it holds
		const refused = await insert([[3, 'test3', 8]]).then(
			() => null,
			(error: unknown) => sqlStateOf(error),
		);
		expect(refused).toBe('23505');
	}, 60_000);

	test('A2 a re-run is a no-op: already_attached, the log untouched', async () => {
		await buildTable(TABLE);
		await insert([[1, 'test3', 1]]);
		expect(await attach({ logPath: join(dir, 'a2_first.log') })).toEqual({
			state: 'attached',
			removed: 0,
		});
		const log = join(dir, 'a2_update.log');
		expect(await attach({ logPath: log })).toEqual({ state: 'already_attached', removed: 0 });
		expect(logText(log)).toBe('');
	}, 60_000);

	test('A3 no deletion commits without its log line: an unwritable log deletes nothing', async () => {
		await buildTable(TABLE);
		await insert([
			[1, 'test3', 1],
			[1, 'test3', 2],
		]);
		// a DIRECTORY as the log: the append fails (EISDIR)
		const unwritable = join(dir, 'a3_not_a_file');
		mkdirSync(unwritable, { recursive: true });
		const failure = await attach({ logPath: unwritable }).then(
			() => null,
			(error: unknown) => String(error),
		);
		expect(failure).not.toBeNull();
		expect((await survivors()).map((row) => row.n)).toEqual([1, 2]);
		expect(await constraintDef(TABLE, CONSTRAINT)).toBeNull();
		// the next run (a writable log) finishes the job
		const log = join(dir, 'a3_update.log');
		expect(await attach({ logPath: log })).toEqual({ state: 'attached', removed: 1 });
		expect((await survivors()).map((row) => row.n)).toEqual([2]);
	}, 60_000);

	test('A4 a duplicate written between the dedupe and the build is removed in a further round', async () => {
		await buildTable(TABLE);
		await insert([
			[1, 'test3', 1],
			[1, 'test3', 2],
			[2, 'test3', 3],
		]);
		const log = join(dir, 'a4_update.log');
		const rounds: number[] = [];
		const outcome = await attach({
			logPath: log,
			afterDedupe: async (attempt) => {
				rounds.push(attempt);
				// a writer racing the build: a NEWER row at an address already kept
				if (attempt === 1) await insert([[1, 'test3', 9]]);
			},
		});
		expect(rounds).toEqual([1, 2]);
		expect(outcome).toEqual({ state: 'attached', removed: 2 });
		// the newest (the racer's) survives; the row kept by round 1 was logged and removed
		expect((await survivors()).map((row) => row.n)).toEqual([3, 9]);
		expect(logText(log)).toMatch(
			/ removing zz_rcz080_attach id \d+ \(kept id \d+\) batch [0-9a-f-]{36}: \{[^\n]*"data":\{"n": ?2\}/,
		);
		expect(await constraintDef(TABLE, CONSTRAINT)).toBe('UNIQUE (section_id, section_tipo)');
	}, 60_000);

	test('A7 re-entry from "index VALID, constraint absent" (stage 2 done): attached, nothing removed, no log', async () => {
		await buildTable(TABLE);
		await insert([
			[1, 'test3', 1],
			[2, 'test3', 2],
		]);
		await sql.unsafe(
			`CREATE UNIQUE INDEX CONCURRENTLY "${CONSTRAINT}" ON "${TABLE}" (section_id, section_tipo)`,
			[],
		);
		const log = join(dir, 'a7_update.log');
		expect(await attach({ logPath: log })).toEqual({ state: 'attached', removed: 0 });
		expect(logText(log)).toBe('');
		expect(await constraintDef(TABLE, CONSTRAINT)).toBe('UNIQUE (section_id, section_tipo)');
	}, 60_000);

	test('A8 a constraint of that name with ANOTHER definition is refused, nothing deleted', async () => {
		await buildTable(TABLE);
		await insert([[1, 'test3', 1]]);
		await sql.unsafe(
			`ALTER TABLE "${TABLE}" ADD CONSTRAINT "${CONSTRAINT}" UNIQUE (section_id)`,
			[],
		);
		const refusal = await attach({ logPath: join(dir, 'a8_update.log') }).then(
			() => null,
			(error: unknown) => String(error),
		);
		expect(refusal).toMatch(/exists as 'UNIQUE \(section_id\)'/);
		expect((await survivors()).map((row) => row.n)).toEqual([1]);
		expect(await constraintDef(TABLE, CONSTRAINT)).toBe('UNIQUE (section_id)');
	}, 60_000);

	test('A9 duplicates that keep reappearing: the run gives up after MAX_ATTEMPTS rounds, no constraint', async () => {
		await buildTable(TABLE);
		await insert([[1, 'test3', 1]]);
		const rounds: number[] = [];
		const refusal = await attach({
			logPath: join(dir, 'a9_update.log'),
			afterDedupe: async (attempt) => {
				rounds.push(attempt);
				await insert([[1, 'test3', 100 + attempt]]);
			},
		}).then(
			() => null,
			(error: unknown) => String(error),
		);
		expect(refusal).toMatch(new RegExp(`through ${MAX_ATTEMPTS} rounds`));
		expect(rounds).toEqual(Array.from({ length: MAX_ATTEMPTS }, (_, i) => i + 1));
		expect(await constraintDef(TABLE, CONSTRAINT)).toBeNull();
	}, 120_000);

	test('A10 the stop latch is asked between COMMITTED batches: a stop leaves the batch done and logged, the re-run finishes', async () => {
		await buildTable(TABLE);
		await insert([
			[1, 'test3', 1],
			[1, 'test3', 2],
		]);
		const log = join(dir, 'a10_update.log');
		let batches = 0;
		const stopped = await attach({
			logPath: log,
			afterBatch: () => {
				batches += 1;
				throw new Error('attach_unique_native: the run is stopping');
			},
		}).then(
			() => null,
			(error: unknown) => String(error),
		);
		expect(stopped).toMatch(/the run is stopping/);
		expect(batches).toBe(1);
		expect((await survivors()).map((row) => row.n)).toEqual([2]);
		expect(logText(log)).toMatch(/committed: 1 row\(s\)/);
		expect(await constraintDef(TABLE, CONSTRAINT)).toBeNull();
		expect(await attach({ logPath: log })).toEqual({ state: 'attached', removed: 0 });
	}, 60_000);

	test('A5 the grammar: the 0021 directive resolves to the declared columns; anything else is refused', () => {
		const text = readFileSync(join(MIGRATIONS_DIR, FILE), 'utf8');
		expect(parseOnlineMigration(FILE, text)).toEqual([
			{
				kind: 'attach_unique',
				table: REAL,
				constraint: REAL_CONSTRAINT,
				columns: ['section_id', 'section_tipo'],
				sql: `SELECT dedalo_attach_unique_constraint('${REAL}', '${REAL_CONSTRAINT}')`,
			},
		]);
		expect(ATTACH_UNIQUE_TARGETS[`${REAL}.${REAL_CONSTRAINT}`]).toEqual(COLUMNS);
		for (const foreign of [
			`SELECT dedalo_attach_unique_constraint('matrix_test', 'matrix_test_section_id_section_tipo_key')`,
			`SELECT dedalo_attach_unique_constraint('${REAL}', 'matrix_activity_diffusion_pkey')`,
		]) {
			expect(() =>
				parseOnlineMigration('x.sql', `-- ONLINE MIGRATION: probe\n${foreign};`),
			).toThrow(/ATTACH_UNIQUE_TARGETS/);
		}
	});

	test('A6 the online RUNNER dispatches the directive (never sent to Postgres): the real ledger regains its constraint', async () => {
		const versionTable = `dedalo_ts_test_migrations_rcz080_${process.pid}`;
		const runDir = scratchDir('rcz080_runner');
		copyFileSync(join(MIGRATIONS_DIR, FILE), join(runDir, FILE));
		await sql.unsafe(`DROP TABLE IF EXISTS "${versionTable}"`, []);
		try {
			// PRECONDITION (the leg writes to the installation's update.log only for a
			// duplicate): the suite's ledger holds none, so nothing is logged or removed
			const [dupes] = (await sql.unsafe(
				`SELECT count(*)::int AS n FROM (SELECT 1 FROM "${REAL}" GROUP BY section_id, section_tipo HAVING count(*) > 1) g`,
				[],
			)) as { n: number }[];
			expect(
				dupes?.n,
				'the suite ledger holds duplicate addresses — this leg would remove them',
			).toBe(0);
			// an updated install's state: the ledger without its address constraint
			await sql.unsafe(`ALTER TABLE "${REAL}" DROP CONSTRAINT IF EXISTS "${REAL_CONSTRAINT}"`, []);
			// the boot runner defers the ONLINE file (and creates the version table)
			expect((await runMigrations({ dir: runDir, versionTable })).deferred).toEqual([FILE]);
			const result = await runOnlineMigrations({ dir: runDir, versionTable });
			expect(result.applied).toEqual([FILE]);
			expect(await constraintDef(REAL, REAL_CONSTRAINT)).toBe('UNIQUE (section_id, section_tipo)');
		} finally {
			await sql.unsafe(`DROP TABLE IF EXISTS "${versionTable}"`, []);
		}
	}, 120_000);
});
