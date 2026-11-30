/**
 * RCX-188 — A RETENTION WINDOW IS MEASURED IN THE COLUMN'S OWN CLOCK.
 *
 * matrix_activity and the dd1758 ledger stamp `"timestamp" timestamp without
 * time zone DEFAULT now()`: wall clock in the Postgres SESSION zone. The prunes
 * bound a UTC instant raw, Postgres dropped its `Z`, and on a session west of
 * UTC an audit row was deleted up to the zone offset before its window ended.
 *
 * The situation is BUILT, independent of the machine's zone: for the lifetime
 * of ONE child process the suite role's default zone in the suite database is
 * America/Mexico_City (UTC−6; `ALTER ROLE … IN DATABASE … SET TimeZone`, the
 * previous setting restored the moment the child exits — the engine refuses a
 * session-level SET on a pooled connection). The child plants one row per store stamped at the instant
 * T0 (in that session's wall clock — what now() would write at T0), and asks
 * each prune (dry) for a cutoff ONE HOUR BEFORE T0. The row is younger than the
 * cutoff: 0 candidates. The old raw comparison read the cutoff as wall clock
 * 11:00 against the row's 06:00 and counted it (red on the old predicate).
 * T0 is in 1990, older than any row the suite writes, so the dry counts are
 * this run's rows only. The ledger is a `dedalo_ts_test_*` scratch twin
 * (DIFFUSION_ACTIVITY_TABLE seam); the matrix_activity row carries a per-run
 * marker and is deleted after. Marked suite DB only.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { childDriver, driverResult, repoModule } from '../helpers/child_driver.ts';

const TAG = `zzretentionclock_${process.pid}`;
const LEDGER = `dedalo_ts_test_zzretentionclock_${process.pid}`;
const T0 = '1990-06-01T12:00:00Z';
const HOUR_BEFORE = '1990-06-01T11:00:00Z';
const HOUR_AFTER = '1990-06-01T13:00:00Z';

const DRIVER = `
import { sql } from ${repoModule('src/core/db/postgres.ts')};
import { assertTestDatabase } from ${repoModule('src/core/test_data/test_database_marker.ts')};
import { pruneMatrixEventRowsByAge } from ${repoModule('src/core/db/matrix_write.ts')};
import {
	activityTable, DIFFUSION_ACTION, ensureDiffusionActivityTable, logDiffusionActivity, pruneSettledLedgerRows,
} from ${repoModule('src/core/diffusion_bridge/diffusion_delete.ts')};
await assertTestDatabase('retention_cutoff_session_clock_native');
const LEDGER = ${JSON.stringify(LEDGER)};
if (activityTable() !== LEDGER) throw new Error('dd1758 seam not active: ' + activityTable());
const DAY = 24 * 60 * 60 * 1000;
const zone = (await sql.unsafe('SHOW TimeZone', []))[0];
const wall = "($1::timestamptz AT TIME ZONE current_setting('TimeZone'))";
await sql.unsafe('INSERT INTO matrix_activity (section_tipo, "timestamp", misc) VALUES (\\'dd542\\', ' + wall + ', $2::text::jsonb)',
	[${JSON.stringify(T0)}, JSON.stringify({ [${JSON.stringify(TAG)}]: true })]);
await ensureDiffusionActivityTable();
const rowId = await logDiffusionActivity({ sectionTipo: 'zzretentionclock', sectionId: 1, elementTipo: null, action: DIFFUSION_ACTION.published });
await sql.unsafe('UPDATE "' + LEDGER + '" SET "timestamp" = ' + wall + ' WHERE id = $2', [${JSON.stringify(T0)}, rowId]);
const activity = async (cutoff) => (await pruneMatrixEventRowsByAge('matrix_activity', cutoff, { apply: false })).candidates;
const ledger = async (cutoff) => (await pruneSettledLedgerRows({ windowDays: 1, apply: false, now: new Date(Date.parse(cutoff) + DAY) })).candidates;
const result = {
	zone,
	activityBefore: await activity(${JSON.stringify(HOUR_BEFORE)}),
	activityAfter: await activity(${JSON.stringify(HOUR_AFTER)}),
	ledgerBefore: await ledger(${JSON.stringify(HOUR_BEFORE)}),
	ledgerAfter: await ledger(${JSON.stringify(HOUR_AFTER)}),
};
console.log('RESULT ' + JSON.stringify(result));
process.exit(0);
`;

const driver = childDriver('dedalo-retention-clock');
let result: Record<string, unknown> = {};

async function sweep(): Promise<void> {
	await sql.unsafe(`DELETE FROM matrix_activity WHERE section_tipo = 'dd542' AND misc ? $1`, [TAG]);
	await sql.unsafe(`DROP TABLE IF EXISTS "${LEDGER}"`, []);
	await sql.unsafe(`DROP SEQUENCE IF EXISTS "${LEDGER}_section_id_seq"`, []);
}

beforeAll(async () => {
	await assertTestDatabase('retention_cutoff_session_clock_native');
	await sweep();
	const who = (
		await sql.unsafe('SELECT current_user AS role, current_database() AS db', [])
	)[0] as {
		role: string;
		db: string;
	};
	const target = `ROLE "${who.role}" IN DATABASE "${who.db}"`;
	const before = (await sql.unsafe(
		`SELECT s.setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
		   JOIN pg_database d ON d.oid = s.setdatabase WHERE r.rolname = $1 AND d.datname = $2`,
		[who.role, who.db],
	)) as { setconfig: string[] }[];
	const previous = (before[0]?.setconfig ?? []).find((entry) => entry.startsWith('TimeZone='));
	await sql.unsafe(`ALTER ${target} SET TimeZone = 'America/Mexico_City'`, []);
	try {
		const { stdout, stderr } = await driver.run('clock_driver.ts', DRIVER, {
			DIFFUSION_ACTIVITY_TABLE: LEDGER,
		});
		result = driverResult<Record<string, unknown>>(stdout, stderr);
	} finally {
		await sql.unsafe(
			previous === undefined
				? `ALTER ${target} RESET TimeZone`
				: `ALTER ${target} SET TimeZone = '${previous.slice('TimeZone='.length).replaceAll("'", "''")}'`,
			[],
		);
	}
}, 120_000);

afterAll(async () => {
	await sweep();
	driver.dispose();
}, 60_000);

describe('the age cutoff is compared in the session wall clock (RCX-188)', () => {
	test('the session really is west of UTC (anti-vacuity)', () => {
		expect(result.zone).toEqual({ TimeZone: 'America/Mexico_City' });
	});

	test('matrix_activity: a row one hour younger than the cutoff is kept; one hour older is pruned', () => {
		expect(result.activityBefore).toBe(0);
		expect(result.activityAfter).toBe(1);
	});

	test('the dd1758 ledger: the same, through its own prune', () => {
		expect(result.ledgerBefore).toBe(0);
		expect(result.ledgerAfter).toBe(1);
	});
});
