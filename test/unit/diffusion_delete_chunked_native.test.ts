/**
 * A BULK UNPUBLISH IS CHUNKED — the record-delete executor
 * (targets/mariadb/delete_record.ts executeSqlDeleteTargets) and the
 * public-tier reconcile apply riding it (public_tier_reconcile.ts
 * unpublishGhosts) remove ANY number of section ids from one table (RC delta
 * audit RCD-14, S2).
 *
 * THE FINDING. The reconcile apply hands every ghost of one (table, section)
 * to ONE executor call, and the executor spelled them as ONE
 * `DELETE … IN (?, ?, …)`. MariaDB refuses a prepared statement with more than
 * 65,535 placeholders (ER_PS_MANY_PARAM, errno 1390): after a backup restore or a
 * bulk unpublish of 70k records, every apply failed and the unpublishable rows
 * stayed on the public site for good. The writer's own delete batches at 500.
 *
 * WHAT IS ASSERTED — outcomes on the suite MariaDB:
 *   C1. 70,001 source-table ghosts of one section through the REAL reconcile
 *       apply: every one removed, nothing failed, the table empty.
 *   C2. 70,001 GLOBAL-table ghosts (`<section_tipo>_<id>` keys): the same.
 *   C3. ALL OR NOTHING: a target is confirmed only when EVERY chunk succeeded,
 *       and a chunk that fails leaves the target untouched (one transaction) —
 *       the third chunk's row locked by another session (1 s lock-wait seam):
 *       the target in `errors`, not `deleted`, and every row still there (the
 *       retry queue re-runs the idempotent DELETE over the same state).
 *
 * WRITES: dedalo_ts_zzdelchunk_* tables in the zzdif suite MariaDB database
 * (dropped in afterAll; the dedalo_ts_* prefix keeps the marker store a no-op).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { withSqlTargetLockWaitForTests } from '../../src/core/diffusion_bridge/target_lock.ts';
import { closeAllTargetPools, getTargetPool } from '../../src/diffusion/targets/mariadb/db.ts';
import { executeSqlDeleteTargets } from '../../src/diffusion/targets/mariadb/delete_record.ts';
import {
	type PublicTierGhost,
	unpublishGhosts,
} from '../../src/diffusion/targets/mariadb/public_tier_reconcile.ts';
import { databasesOf, requireSuiteMariadb } from '../helpers/suite_mariadb.ts';
import { ZZDIF_SITUATION } from '../helpers/zzdif_diffusion_domain.ts';

const DATABASE = 'zzdif_publication_db';
const RUN = `${process.pid}_${Date.now().toString(36)}`;
const SOURCE_TABLE = `dedalo_ts_zzdelchunk_src_${RUN}`;
const GLOBAL_TABLE = `dedalo_ts_zzdelchunk_glb_${RUN}`;
const ATOMIC_TABLE = `dedalo_ts_zzdelchunk_atm_${RUN}`;
const SECTION_TIPO = 'test3';
/** Past MariaDB's 65,535-placeholder ceiling for one prepared statement. */
const BULK = 70_001;
/** Three chunks at any batch size ≤ 500 (the writer's own DELETE batch). */
const ATOMIC_IDS = 1_200;
/**
 * The table around them: large enough that each chunk's DELETE is a PRIMARY-key
 * range, locking only its own rows (on a small table the optimizer full-scans,
 * every chunk blocks on the locked row, and a non-transactional chunking would
 * look atomic).
 */
const ATOMIC_ROWS = 50_000;
/** A row of the THIRD 500-id chunk: the first two must not commit when it fails. */
const LOCKED_ID = 1_100;
/** Rows per literal INSERT while filling (no placeholders: fill is not under test). */
const FILL_BATCH = 5_000;

function pool(): ReturnType<typeof getTargetPool> {
	return getTargetPool(DATABASE);
}

function range(count: number): number[] {
	return Array.from({ length: count }, (_, index) => index + 1);
}

async function createTable(table: string, keyType: 'INT' | 'VARCHAR(64)'): Promise<void> {
	await pool().unsafe(`DROP TABLE IF EXISTS \`${table}\``, []);
	await pool().unsafe(
		`CREATE TABLE \`${table}\` (section_id ${keyType} NOT NULL PRIMARY KEY) ENGINE=InnoDB`,
		[],
	);
}

async function fill(table: string, keys: readonly (number | string)[]): Promise<void> {
	for (let offset = 0; offset < keys.length; offset += FILL_BATCH) {
		const values = keys
			.slice(offset, offset + FILL_BATCH)
			.map((key) => (typeof key === 'number' ? `(${key})` : `('${key}')`))
			.join(',');
		await pool().unsafe(`INSERT INTO \`${table}\` (section_id) VALUES ${values}`, []);
	}
}

async function rowCount(table: string): Promise<number> {
	const rows = (await pool().unsafe(`SELECT count(*) AS n FROM \`${table}\``, [])) as {
		n: number | string;
	}[];
	return Number(rows[0]?.n);
}

/**
 * The apply re-asks each ghost's verdict under the fence (RCY-251 — gated in
 * diffusion_unpublish_identity_native); these ghosts are PLANTED over test3 ids
 * the playground also holds, so the re-check answers the planted verdict and
 * this gate measures what it is about: the chunked removal.
 */
const PLANTED_ABSENT = {
	recheck: async (_sectionTipo: string, ids: number[]) =>
		new Map(ids.map((id) => [id, 'absent' as const])),
};

function ghostsOf(table: string, ids: readonly number[], global: boolean): PublicTierGhost[] {
	return ids.map((section_id) => ({
		store: 'mariadb',
		target: `${DATABASE}|${table}`,
		section_tipo: SECTION_TIPO,
		section_id,
		reason: 'record_absent',
		...(global ? { global: true as const } : {}),
	}));
}

beforeAll(async () => {
	await requireSuiteMariadb(import.meta.path, databasesOf(ZZDIF_SITUATION));
}, 120_000);

afterAll(async () => {
	try {
		for (const table of [SOURCE_TABLE, GLOBAL_TABLE, ATOMIC_TABLE]) {
			await pool().unsafe(`DROP TABLE IF EXISTS \`${table}\``, []);
		}
	} finally {
		await closeAllTargetPools();
	}
});

describe('a bulk unpublish past the placeholder ceiling', () => {
	test('C1 — 70,001 source-table ghosts of one section: all removed through the reconcile apply', async () => {
		await createTable(SOURCE_TABLE, 'INT');
		const ids = range(BULK);
		await fill(SOURCE_TABLE, ids);
		expect(await rowCount(SOURCE_TABLE)).toBe(BULK);
		const outcome = await unpublishGhosts(ghostsOf(SOURCE_TABLE, ids, false), PLANTED_ABSENT);
		expect(outcome.failed).toEqual([]);
		expect(outcome.removed).toBe(BULK);
		expect(await rowCount(SOURCE_TABLE)).toBe(0);
	}, 120_000);

	test('C2 — 70,001 global-table ghosts (<section_tipo>_<id> keys): all removed', async () => {
		await createTable(GLOBAL_TABLE, 'VARCHAR(64)');
		const ids = range(BULK);
		await fill(
			GLOBAL_TABLE,
			ids.map((id) => `${SECTION_TIPO}_${id}`),
		);
		const outcome = await unpublishGhosts(ghostsOf(GLOBAL_TABLE, ids, true), PLANTED_ABSENT);
		expect(outcome.failed).toEqual([]);
		expect(outcome.removed).toBe(BULK);
		expect(await rowCount(GLOBAL_TABLE)).toBe(0);
	}, 120_000);
});

describe('a chunked unpublish is all or nothing', () => {
	test('C3 — a later chunk blocked: target not confirmed, no row removed', async () => {
		await createTable(ATOMIC_TABLE, 'INT');
		await fill(ATOMIC_TABLE, range(ATOMIC_ROWS));
		const plan = (await pool().unsafe(
			`EXPLAIN DELETE FROM \`${ATOMIC_TABLE}\` WHERE section_id IN (${range(500).join(',')})`,
			[],
		)) as { key: string | null }[];
		expect(plan[0]?.key, 'a chunk would full-scan: the leg could not tell chunks apart').toBe(
			'PRIMARY',
		);
		const blocker = await pool().reserve();
		await blocker.unsafe('START TRANSACTION', []);
		await blocker.unsafe(
			`SELECT section_id FROM \`${ATOMIC_TABLE}\` WHERE section_id = ? FOR UPDATE`,
			[LOCKED_ID],
		);
		let outcome: Awaited<ReturnType<typeof executeSqlDeleteTargets>>;
		try {
			outcome = await withSqlTargetLockWaitForTests(1, () =>
				executeSqlDeleteTargets([
					{ database_name: DATABASE, table_name: ATOMIC_TABLE, section_ids: range(ATOMIC_IDS) },
				]),
			);
		} finally {
			await blocker.unsafe('ROLLBACK', []).catch(() => {});
			blocker.release();
		}
		expect(outcome.deleted, 'a target was confirmed although one of its chunks failed').toEqual([]);
		expect(outcome.errors).toHaveLength(1);
		// P2-23: the registered sentence + code on the line; the driver's text in the log only.
		expect(String(outcome.errors[0])).toContain(
			`${DATABASE}|${ATOMIC_TABLE}: rows not removed — An unexpected error occurred (internal.unexpected)`,
		);
		expect(JSON.stringify(outcome)).not.toContain('Lock wait timeout');
		expect(
			await rowCount(ATOMIC_TABLE),
			'the chunks before the failing one committed: the unpublish left a half-removed target',
		).toBe(ATOMIC_ROWS);

		// The retry over the same state then removes everything.
		const retry = await executeSqlDeleteTargets([
			{ database_name: DATABASE, table_name: ATOMIC_TABLE, section_ids: range(ATOMIC_IDS) },
		]);
		expect(retry.errors).toEqual([]);
		expect(retry.deleted).toEqual([`${DATABASE}|${ATOMIC_TABLE}`]);
		expect(await rowCount(ATOMIC_TABLE)).toBe(ATOMIC_ROWS - ATOMIC_IDS);
	}, 60_000);
});
