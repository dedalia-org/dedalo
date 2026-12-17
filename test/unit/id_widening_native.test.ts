/**
 * E9 — THE ONLINE ID WIDENING (install/db/id_widening.ts): an append-only
 * log's `id integer` becomes `bigint` with the table serving throughout.
 *
 * THE UPGRADE PATH, on a scratch twin of the time machine's shape (a table
 * LIKE matrix_time_machine INCLUDING ALL, with its own int4 id, sequence and
 * every index the TM declares) in the marked suite DB:
 *   W1 widened: the id is bigint, every row keeps its id, the index set is the
 *      same (names and definitions, `id` now the wide column), the primary key
 *      is back, the default draws from the sequence, an id past 2^31 inserts;
 *   W2 rows written DURING the backfill (between batches) carry their twin and
 *      survive the swap;
 *   W3 a run stopped before the swap resumes: twins reused, the swap lands;
 *   W4 a re-run on a wide column changes nothing ('already_wide');
 *   W5 the grammar: the directive parses only for a WIDEN_ID_TARGETS column;
 *      twinDefinition keeps a quoted 'id' and a longer identifier (section_id);
 *   W6 (RCZ-017) statements returning the id, prepared on pooled connections
 *      before the swap, never fail inside a transaction after it (the swap
 *      recycles this process's pool generations);
 *   W7 a type change another process made heals after ONE failed transaction
 *      (the first 0A000 recycles the pools).
 * Mutants (each red): the trigger dropped (W2), the backfill dropped (W1 —
 * VALIDATE refuses), a twin missed (W1 index set), the swap not idempotent
 * (W4), the allow-list dropped (W5), the swap's recycle dropped (W6), the
 * 0A000 recycle dropped (W7: one failure per stale statement).
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { twinDefinition, widenIdColumn } from '../../install/db/id_widening.ts';
import { runMigrations, runOnlineMigrations } from '../../install/db/migrate.ts';
import { parseOnlineMigration } from '../../install/db/online_migration.ts';
import { DEDICATED_SESSION_CONNECTIONS } from '../../src/core/db/connection_budget.ts';
import {
	isStaleCachedPlan,
	recyclePoolConnections,
	sql,
	sqlStateOf,
	withDedicatedSession,
	withTransaction,
	withUnboundedStatements,
} from '../../src/core/db/postgres.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const TABLE = 'zz_e9_widen_drill';
const SEQUENCE = `${TABLE}_id_seq`;

type Reserved = typeof sql;

/** The index set as the catalogue states it: name → definition. */
async function indexSet(table: string): Promise<Record<string, string>> {
	const rows = (await sql.unsafe(
		`SELECT c.relname AS name, pg_get_indexdef(i.indexrelid) AS definition
		   FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
		  WHERE i.indrelid = to_regclass($1) ORDER BY c.relname`,
		[`public.${table}`],
	)) as { name: string; definition: string }[];
	return Object.fromEntries(rows.map((row) => [row.name, row.definition]));
}

async function idType(): Promise<string> {
	const rows = (await sql.unsafe(
		`SELECT format_type(atttypid, atttypmod) AS t FROM pg_attribute
		  WHERE attrelid = to_regclass($1) AND attname = 'id' AND NOT attisdropped`,
		[`public.${TABLE}`],
	)) as { t: string }[];
	return rows[0]?.t ?? 'absent';
}

/** Drop and rebuild the scratch table: the TM's columns and indexes, an int4 id, `rows` rows. */
async function buildDrillTable(rows: number): Promise<void> {
	await sql.unsafe(`DROP TABLE IF EXISTS "${TABLE}"`, []);
	await sql.unsafe(`DROP SEQUENCE IF EXISTS "${SEQUENCE}"`, []);
	await sql.unsafe(`CREATE SEQUENCE "${SEQUENCE}" MINVALUE 0 NO MAXVALUE`, []);
	await sql.unsafe(
		`CREATE TABLE "${TABLE}" (LIKE matrix_time_machine INCLUDING DEFAULTS EXCLUDING INDEXES)`,
		[],
	);
	await sql.unsafe(`ALTER TABLE "${TABLE}" ALTER COLUMN id TYPE integer`, []);
	await sql.unsafe(
		`ALTER TABLE "${TABLE}" ALTER COLUMN id SET DEFAULT nextval('${SEQUENCE}'::regclass)`,
		[],
	);
	await sql.unsafe(`ALTER SEQUENCE "${SEQUENCE}" OWNED BY "${TABLE}".id`, []);
	await sql.unsafe(`ALTER TABLE "${TABLE}" ADD CONSTRAINT "${TABLE}_pkey" PRIMARY KEY (id)`, []);
	// every TM index, re-aimed at the drill table under the drill's own names
	for (const [name, definition] of Object.entries(await indexSet('matrix_time_machine'))) {
		if (name === 'matrix_time_machine_pkey') continue;
		const own = name.replace('matrix_time_machine', TABLE);
		await sql.unsafe(
			definition.replace(
				`INDEX ${name} ON public.matrix_time_machine`,
				`INDEX ${own} ON public."${TABLE}"`,
			),
			[],
		);
	}
	await sql.unsafe(
		`INSERT INTO "${TABLE}" (section_tipo, section_id, tipo, lang, "timestamp", data)
		 SELECT 'zzdrill', g % 97, 'zzdrill1', 'lg-nolan', now(), jsonb_build_object('n', g)
		   FROM generate_series(1, $1) g`,
		[rows],
	);
}

/** id → data.n, the whole table (the drill is small). */
async function rowsById(): Promise<Map<number, number>> {
	const rows = (await sql.unsafe(`SELECT id, (data->>'n')::int AS n FROM "${TABLE}"`, [])) as {
		id: number | string;
		n: number;
	}[];
	return new Map(rows.map((row) => [Number(row.id), row.n]));
}

/** Run the widening on a reserved connection, as the online runner does. */
async function widen(hooks: Parameters<typeof widenIdColumn>[2] = {}) {
	const reserved = (await sql.reserve()) as unknown as Reserved & { release(): void };
	try {
		await reserved.unsafe('SET statement_timeout = 0', []);
		return await widenIdColumn(reserved, { table: TABLE, column: 'id' }, hooks);
	} finally {
		await reserved.unsafe('RESET statement_timeout', []);
		reserved.release();
	}
}

beforeAll(async () => {
	await assertTestDatabase('id_widening_native');
});

afterAll(async () => {
	await sql.unsafe(`DROP TABLE IF EXISTS "${TABLE}"`, []);
	await sql.unsafe(`DROP SEQUENCE IF EXISTS "${SEQUENCE}"`, []);
	await sql.unsafe(`DROP FUNCTION IF EXISTS "dedalo_${TABLE}_id_wide_sync"()`, []);
});

describe('E9: an int4 log id widens online', () => {
	test('W1 + W2 widened in place; rows written during the backfill survive', async () => {
		await buildDrillTable(45_000);
		const before = await rowsById();
		const indexesBefore = await indexSet(TABLE);
		expect(await idType()).toBe('integer');
		const during: number[] = [];
		const outcome = await widen({
			afterBatch: async () => {
				const [row] = (await sql.unsafe(
					`INSERT INTO "${TABLE}" (section_tipo, section_id, data) VALUES ('zzdrill', 1, '{"n": -1}') RETURNING id`,
					[],
				)) as { id: number }[];
				during.push(Number(row?.id));
			},
		});
		expect(outcome).toBe('widened');
		expect(await idType()).toBe('bigint');
		const after = await rowsById();
		expect(during.length, 'FLOOR: rows were written during the backfill').toBeGreaterThan(1);
		for (const id of during) expect(after.get(id), `row ${id} written mid-backfill`).toBe(-1);
		for (const [id, n] of before) expect(after.get(id)).toBe(n);
		expect(after.size).toBe(before.size + during.length);
		// the SAME index set: names and definitions (the column keeps its name)
		expect(await indexSet(TABLE)).toEqual(indexesBefore);
		// the default still draws from the (owned, now bigint) sequence; 2^31 fits
		await sql.unsafe(`SELECT setval('${SEQUENCE}', 3000000000)`, []);
		const [big] = (await sql.unsafe(
			`INSERT INTO "${TABLE}" (section_tipo, section_id) VALUES ('zzdrill', 1) RETURNING id`,
			[],
		)) as { id: string }[];
		expect(Number(big?.id)).toBe(3_000_000_001);
		const [owned] = (await sql.unsafe(`SELECT pg_get_serial_sequence($1, 'id') AS s`, [
			`public.${TABLE}`,
		])) as { s: string | null }[];
		expect(owned?.s).toBe(`public.${SEQUENCE}`);
		// W4 a re-run changes nothing
		expect(await widen()).toBe('already_wide');
		expect(await indexSet(TABLE)).toEqual(indexesBefore);
	}, 300_000);

	test('W3 a run stopped before the swap resumes', async () => {
		await buildDrillTable(5_000);
		const indexesBefore = await indexSet(TABLE);
		expect(await widen({ stopBeforeSwap: () => true })).toBe('stopped_before_swap');
		expect(await idType()).toBe('integer');
		// rows written while stopped still get their twin (the trigger stays)
		await sql.unsafe(
			`INSERT INTO "${TABLE}" (section_tipo, section_id, data) VALUES ('zzdrill', 1, '{"n": -2}')`,
			[],
		);
		expect(await widen()).toBe('widened');
		expect(await idType()).toBe('bigint');
		expect(await indexSet(TABLE)).toEqual(indexesBefore);
		const [orphans] = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE $1`,
			[`${TABLE}%_wide%`],
		)) as { n: number }[];
		expect(orphans?.n, 'no twin index or column left').toBe(0);
	}, 300_000);
});

/** Run `statements` in ONE transaction; the SQLSTATE it failed with, or 'ok'. */
/** The errors txOutcome caught, in order (W7 reads the real 0A000's fields). */
const caughtTxErrors: unknown[] = [];

async function txOutcome(statements: readonly string[]): Promise<string> {
	try {
		await withTransaction(async () => {
			for (const statement of statements) await sql.unsafe(statement, ['zzdrill']);
		});
		return 'ok';
	} catch (error) {
		caughtTxErrors.push(error);
		return sqlStateOf(error) ?? String(error);
	}
}

/** Two statements whose RESULT carries the id (the shape a TM read / RETURNING has). */
const ID_STATEMENTS = [
	`SELECT id, section_id FROM "${TABLE}" WHERE section_tipo = $1 ORDER BY id LIMIT 1`,
	`SELECT max(id) AS id FROM "${TABLE}" WHERE section_tipo = $1`,
];

describe('E9 / RCZ-017: prepared statements across the id type change', () => {
	test("W6 the swap recycles this process's pools: no stale statement fails in a transaction", async () => {
		await buildDrillTable(500);
		// warm: every pooled connection the transactions reach prepares both statements
		for (let i = 0; i < 25; i++) await txOutcome(ID_STATEMENTS);
		expect(await txOutcome(ID_STATEMENTS)).toBe('ok');
		expect(await widen()).toBe('widened');
		const outcomes: string[] = [];
		for (let i = 0; i < 25; i++) outcomes.push(await txOutcome(ID_STATEMENTS));
		expect(
			outcomes.filter((outcome) => outcome !== 'ok'),
			'no 0A000 after the swap',
		).toEqual([]);
	}, 300_000);

	test('W7 a type change made by ANOTHER process heals after one failed transaction', async () => {
		await buildDrillTable(50);
		// warm (the rebuilt table itself retypes statements an earlier leg prepared)
		for (let i = 0; i < 25; i++) await txOutcome(ID_STATEMENTS);
		expect(await txOutcome(ID_STATEMENTS)).toBe('ok');
		// the peer's swap, as this process sees it: the type changes, nobody here recycled
		await sql.unsafe(`ALTER TABLE "${TABLE}" ALTER COLUMN id TYPE bigint`, []);
		const outcomes: string[] = [];
		caughtTxErrors.length = 0;
		for (let i = 0; i < 25; i++) outcomes.push(await txOutcome(ID_STATEMENTS));
		const failed = outcomes.filter((outcome) => outcome !== 'ok');
		// The REAL stale-plan error carries the routine W10 judges by (review of
		// 359d3cddd6): the locale-proof branch, not the English fallback, is the
		// path a live server takes — the same fields with a translated text still recycle.
		for (const error of caughtTxErrors) {
			const level = levelWithRoutine(error);
			expect(level?.routine, 'the real 0A000 carries no routine').toBe('RevalidateCachedQuery');
			expect(isStaleCachedPlan({ ...level, message: 'texto traducido' })).toBe(true);
		}
		// the first 0A000 recycles the pools: ONE failure, never one per stale statement
		expect(failed.length, `outcomes ${outcomes.join(',')}`).toBeLessThanOrEqual(1);
		for (const outcome of failed) expect(outcome).toBe('0A000');
		expect(outcomes.slice(-20).every((outcome) => outcome === 'ok')).toBe(true);
	}, 300_000);
});

describe('E9: the online run holds no lane generation (review of a9c88e7ffa)', () => {
	/**
	 * W8 — the online run recycles the lanes mid-run. On a LANE reservation the
	 * retired main generation kept a holder for the whole run, so every idle
	 * connection it had stayed open while the new generation opened its own.
	 * On the dedicated session (migrate.ts runOnlineMigrations →
	 * withDedicatedSession) the retired generation has no holder and closes at
	 * once. Mutant (the door reserves from the lane) → red: the warmed main
	 * connections are still there after the recycle.
	 *
	 * NO WAITING (wave-2, load-sensitive at 5.3 s): the warmed backends are TAGGED
	 * — each holds a SESSION advisory lock, which only its backend's exit frees —
	 * and the dedicated session then TAKES those locks: each is granted the moment
	 * its backend is gone. No sleep, no poll, no count by application_name (the
	 * NEW generation, or any other main work in the process, opens backends under
	 * the same name, so a name count need never reach 0). `lock_timeout` bounds
	 * only the refusal: a backend still open is a 55P03, never a slow pass.
	 */
	test('W8 a recycle inside the dedicated session closes the retired main generation at once', async () => {
		const tags = Array.from({ length: 4 }, (_, index) => `dedalo_w8:${process.pid}:${index}`);
		// warm: main connections reserved TOGETHER (so each is its own backend),
		// each tagged, then handed back to the pool idle
		const reserved = await Promise.all(tags.map(() => sql.reserve()));
		try {
			await Promise.all(
				reserved.map((connection, index) =>
					connection.unsafe('SELECT pg_advisory_lock(hashtextextended($1, 0))', [tags[index]]),
				),
			);
		} finally {
			for (const connection of reserved) connection.release();
		}
		const outcome = await withDedicatedSession(`dedalo_w8:${process.pid}`, async (session) => {
			const taken = async (tag: string) =>
				(
					(await session.unsafe('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok', [
						tag,
					])) as { ok: boolean }[]
				)[0]?.ok === true;
			const heldElsewhere: string[] = [];
			for (const tag of tags) if (!(await taken(tag))) heldElsewhere.push(tag);
			recyclePoolConnections('W8 drill');
			await session.unsafe(`SET lock_timeout = '20s'`, []);
			// The FIRST still-open backend spends the bound; the rest are then only
			// probed (one pool closes them all, or none).
			const stillOpen: string[] = [];
			const granted = async (tag: string) => {
				if (stillOpen.length > 0) return taken(tag);
				try {
					await session.unsafe('SELECT pg_advisory_lock(hashtextextended($1, 0))', [tag]);
					return true;
				} catch (error) {
					if (sqlStateOf(error) !== '55P03') throw error;
					return false;
				}
			};
			for (const tag of heldElsewhere) if (!(await granted(tag))) stillOpen.push(tag);
			await session.unsafe('SELECT pg_advisory_unlock_all()', []);
			return { heldElsewhere, stillOpen };
		});
		// FLOOR: every tagged backend was a live main connection for the recycle to retire
		expect(outcome.heldElsewhere).toHaveLength(4);
		expect(outcome.heldElsewhere).toEqual(tags);
		expect(outcome.stillOpen, 'retired main connections still open after the recycle').toEqual([]);
	}, 60_000);
});

describe('E9: the REAL online runner runs on the dedicated session (review of 1c97d16a18)', () => {
	/**
	 * W8b — W8 drills the helper; this drives the DOOR. runOnlineMigrations over a
	 * scratch online file (`CREATE INDEX CONCURRENTLY` on a table a maintenance-lane
	 * connection is WRITING, uncommitted: the build waits for that writer, so the
	 * run blocks mid-file). While it waits: its backend
	 * is the dedicated session (`dedalo_online_migrations:<pid>`), and a recycle
	 * closes the retired main generation at once — nothing of the run holds it.
	 * Mutant (migrate.ts back to a lane `sql.reserve()`) → red: no backend of
	 * that name (and the retired main connections stay).
	 */
	test('W8b a recycle during a real online run closes the retired main generation at once', async () => {
		await assertTestDatabase('id_widening_native W8b');
		const blocked = 'zz_e9_w8b_blocked';
		const versionTable = `dedalo_ts_test_migrations_w8b_${process.pid}`;
		const dir = scratchDir('e9_w8b');
		await sql.unsafe(`DROP TABLE IF EXISTS "${blocked}"`, []);
		await sql.unsafe(`CREATE TABLE "${blocked}" (x int)`, []);
		writeFileSync(
			join(dir, '0001_w8b.sql'),
			`-- ONLINE MIGRATION: W8b drill.\nCREATE INDEX CONCURRENTLY IF NOT EXISTS ${blocked}_x_idx ON "${blocked}" (x);\n`,
		);
		const [own] = (await sql.unsafe(
			'SELECT application_name AS name FROM pg_stat_activity WHERE pid = pg_backend_pid()',
			[],
		)) as { name: string }[];
		const mainName = own?.name ?? '';
		const runName = `dedalo_online_migrations:${process.pid}`;
		// the blocker: a MAINTENANCE-lane connection (never the main lane it measures)
		const blocker = await withUnboundedStatements(() => sql.reserve());
		let run: Promise<unknown> | null = null;
		try {
			const boot = await runMigrations({ dir, versionTable });
			expect(boot.deferred).toEqual(['0001_w8b.sql']);
			await blocker.unsafe('BEGIN', []);
			await blocker.unsafe(`INSERT INTO "${blocked}" (x) VALUES (1)`, []);
			// warm: several main-pool connections open at once
			await Promise.all(Array.from({ length: 6 }, () => sql.unsafe('SELECT pg_sleep(0.1)', [])));
			run = runOnlineMigrations({ dir, versionTable });
			run.catch(() => undefined);
			// The blocker is IN a transaction: pg_stat_activity is a per-transaction
			// snapshot there, so every read clears it first.
			const count = async (where: string, param: string) => {
				await blocker.unsafe('SELECT pg_stat_clear_snapshot()', []);
				return Number(
					(
						(await blocker.unsafe(
							`SELECT count(*)::int AS n FROM pg_stat_activity
							  WHERE datname = current_database() AND ${where}`,
							[param],
						)) as { n: number }[]
					)[0]?.n ?? -1,
				);
			};
			let runWaiting = 0;
			for (let i = 0; i < 100 && runWaiting === 0; i++) {
				runWaiting = await count(`application_name = $1 AND wait_event_type = 'Lock'`, runName);
				if (runWaiting === 0) await Bun.sleep(50);
			}
			expect(runWaiting, `no '${runName}' backend waiting: the run is not on its session`).toBe(1);
			// FLOOR: the warm-up left main connections for the recycle to retire
			expect(await count('application_name = $1', mainName)).toBeGreaterThan(1);
			recyclePoolConnections('W8b drill');
			let left = -1;
			for (let i = 0; i < 50 && left !== 0; i++) {
				left = await count('application_name = $1', mainName);
				if (left !== 0) await Bun.sleep(100);
			}
			expect(left, 'retired main connections still open while the run holds its session').toBe(0);
		} finally {
			await blocker.unsafe('ROLLBACK', []).catch(() => undefined);
			blocker.release();
			if (run !== null) await run.catch(() => undefined);
			await sql.unsafe(`DROP TABLE IF EXISTS "${blocked}"`, []);
			await sql.unsafe(`DROP TABLE IF EXISTS "${versionTable}"`, []);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});

describe('E9: only the STALE PLAN recycles (review of a9c88e7ffa)', () => {
	/**
	 * W9 — 0A000 is the whole feature_not_supported class. A caller-repeatable
	 * shape (FOR UPDATE with an aggregate) must not recycle every
	 * lane; only "cached plan must not change result type" does (W7). Mutant
	 * (the SQLSTATE alone) → red: the recycle line is logged.
	 */
	test('W9 a non-plan 0A000 in a transaction recycles nothing', async () => {
		const lines: string[] = [];
		const spy = spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
			lines.push(args.map(String).join(' '));
		});
		let state: string;
		try {
			state = await txOutcome(['SELECT count(*) FROM pg_class FOR UPDATE']);
		} finally {
			spy.mockRestore();
		}
		expect(state).toBe('0A000');
		expect(lines.filter((line) => line.includes('pool connections recycled'))).toEqual([]);
	});

	/**
	 * The stale-plan judgement reads the server's ROUTINE, which no lc_messages
	 * translates (review of 1c97d16a18): a peer on a Spanish-locale server must
	 * recycle too. The shapes are the PostgresError fields Bun exposes (W7's real
	 * error: errno 0A000, file plancache.c, routine RevalidateCachedQuery).
	 */
	test('W10 the stale plan is judged by routine, never by the translated text', () => {
		const stale = (message: string, routine?: string) => ({
			name: 'PostgresError',
			errno: '0A000',
			message,
			...(routine === undefined ? {} : { routine }),
		});
		expect(
			isStaleCachedPlan(
				stale('el plan almacenado no debe cambiar el tipo de resultado', 'RevalidateCachedQuery'),
			),
		).toBe(true);
		// another routine's 0A000 never recycles, whatever its text says
		expect(
			isStaleCachedPlan(stale('cached plan must not change result type', 'CheckSelectLocking')),
		).toBe(false);
		// no routine at all: the English text is the fallback
		expect(isStaleCachedPlan(stale('cached plan must not change result type'))).toBe(true);
		expect(
			isStaleCachedPlan({ cause: stale('…', 'RevalidateCachedQuery'), message: 'wrapped' }),
		).toBe(true);
	});
});

/** The first error level (walking `cause`) that carries a server `routine`. */
function levelWithRoutine(error: unknown): Record<string, unknown> | undefined {
	let current: unknown = error;
	for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth++) {
		const level = current as Record<string, unknown>;
		if (typeof level.routine === 'string') return { ...level };
		current = level.cause;
	}
	return undefined;
}

describe('E9: the dedicated session is ONE counted slot (review of 359d3cddd6)', () => {
	/**
	 * W11 — connection_budget.ts counts DEDICATED_SESSION_CONNECTIONS per process;
	 * the counter makes it true: concurrent callers WAIT, never open one more.
	 * Mutant (no acquire/release in withDedicatedSession) → red: the peak is 3.
	 */
	test('W11 three concurrent dedicated sessions: at most DEDICATED_SESSION_CONNECTIONS open, every caller served', async () => {
		const name = `dedalo_w11:${process.pid}`;
		let peak = 0;
		let sampling = true;
		const sampler = (async () => {
			while (sampling) {
				const [row] = (await sql.unsafe(
					'SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1',
					[name],
				)) as { n: number }[];
				peak = Math.max(peak, row?.n ?? 0);
				await Bun.sleep(20);
			}
		})();
		const served = await Promise.all(
			Array.from({ length: 3 }, () =>
				withDedicatedSession(name, async (session) => {
					await session.unsafe('SELECT pg_sleep(0.3)', []);
					return true;
				}),
			),
		);
		sampling = false;
		await sampler;
		expect(served).toEqual([true, true, true]);
		// FLOOR: the sampler saw a session open (else the bound proves nothing)
		expect(peak).toBeGreaterThan(0);
		expect(peak).toBeLessThanOrEqual(DEDICATED_SESSION_CONNECTIONS);
	}, 30_000);
});

describe('E9: the grammar', () => {
	test('W5 the directive is closed to the append-only log ids', () => {
		const ok = parseOnlineMigration(
			'x.sql',
			"-- ONLINE MIGRATION: t\nSELECT dedalo_widen_id_column('matrix_time_machine', 'id');",
		);
		expect(ok).toEqual([
			{
				kind: 'widen_id',
				table: 'matrix_time_machine',
				column: 'id',
				sql: "SELECT dedalo_widen_id_column('matrix_time_machine', 'id')",
			},
		]);
		expect(() =>
			parseOnlineMigration('x.sql', "SELECT dedalo_widen_id_column('matrix', 'section_id')"),
		).toThrow(/not an append-only log id/);
		expect(
			twinDefinition(
				"CREATE INDEX a_idx ON public.t USING btree (section_id, id DESC) WHERE ((data ->> 'id'::text) IS NOT NULL)",
				'a_idx',
				'a_idx_wide',
				'id',
				'id_wide',
			),
		).toBe(
			`CREATE INDEX CONCURRENTLY "a_idx_wide" ON public.t USING btree (section_id, "id_wide" DESC) WHERE ((data ->> 'id'::text) IS NOT NULL)`,
		);
	});
});
