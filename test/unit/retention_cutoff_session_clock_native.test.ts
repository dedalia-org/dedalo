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
 * `LEAK_ZONE`, America/Mexico_City (UTC−6; `ALTER ROLE … IN DATABASE … SET TimeZone`, the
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
 *
 * LEAK RECOVERY (W8 review2 #8). The role default is catalog state: a run
 * killed while the child runs (Ctrl-C, the hook timeout) never reaches the
 * restore, and the next run would read the leaked zone as "previous" and put it
 * back forever. So the planted zone is this gate's OWN value (`LEAK_ZONE`, a
 * zone no suite or install sets): found at the start, it is a leak from an
 * earlier run and is RESET before anything else; afterAll proves the setting is
 * back to what this run found (a leg plants a leak and heals it).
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
// The newest 'published' row is never pruned (RDA-1195): a later one leaves the row above prunable.
await logDiffusionActivity({ sectionTipo: 'zzretentionclock', sectionId: 2, elementTipo: null, action: DIFFUSION_ACTION.published });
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

/** This gate's planted zone — only this gate ever sets it, so finding it is a leak. */
const LEAK_ZONE = 'America/Mexico_City';

interface RoleTarget {
	role: string;
	db: string;
	clause: string;
}

async function roleTarget(): Promise<RoleTarget> {
	const who = (
		await sql.unsafe('SELECT current_user AS role, current_database() AS db', [])
	)[0] as { role: string; db: string };
	return { ...who, clause: `ROLE "${who.role}" IN DATABASE "${who.db}"` };
}

/** The role-in-database TimeZone default (`TimeZone=<zone>`), undefined when none. */
async function roleTimeZone(target: RoleTarget): Promise<string | undefined> {
	const rows = (await sql.unsafe(
		`SELECT s.setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
		   JOIN pg_database d ON d.oid = s.setdatabase WHERE r.rolname = $1 AND d.datname = $2`,
		[target.role, target.db],
	)) as { setconfig: string[] }[];
	return (rows[0]?.setconfig ?? []).find((entry) => entry.startsWith('TimeZone='));
}

/** A setting equal to this gate's own zone is an earlier run's leak: reset it. Answers whether it healed one. */
async function healLeakedZone(target: RoleTarget): Promise<boolean> {
	if ((await roleTimeZone(target)) !== `TimeZone=${LEAK_ZONE}`) return false;
	await sql.unsafe(`ALTER ${target.clause} RESET TimeZone`, []);
	return true;
}

/** Put the role default back to `zone` (undefined = no setting). */
async function restoreRoleZone(target: RoleTarget, zone: string | undefined): Promise<void> {
	await sql.unsafe(
		zone === undefined
			? `ALTER ${target.clause} RESET TimeZone`
			: `ALTER ${target.clause} SET TimeZone = '${zone.slice('TimeZone='.length).replaceAll("'", "''")}'`,
		[],
	);
}

// typed as assigned; at runtime it is undefined until beforeAll reaches roleTarget()
let target: RoleTarget;
let previous: string | undefined;

beforeAll(async () => {
	await assertTestDatabase('retention_cutoff_session_clock_native');
	await sweep();
	target = await roleTarget();
	if (await healLeakedZone(target))
		console.warn(
			`[retention_cutoff] reset a TimeZone=${LEAK_ZONE} role default an earlier, killed run left`,
		);
	previous = await roleTimeZone(target);
	await sql.unsafe(`ALTER ${target.clause} SET TimeZone = '${LEAK_ZONE}'`, []);
	try {
		const { stdout, stderr } = await driver.run('clock_driver.ts', DRIVER, {
			DIFFUSION_ACTIVITY_TABLE: LEDGER,
		});
		result = driverResult<Record<string, unknown>>(stdout, stderr);
	} finally {
		await restoreRoleZone(target, previous);
	}
}, 120_000);

afterAll(async () => {
	// dispose FIRST (W8b #9): a red residue check, or a beforeAll that threw before
	// roleTarget(), must never leave the child driver alive past this file
	const reached = (target as RoleTarget | undefined) !== undefined;
	let found: string | undefined;
	try {
		await sweep();
		if (reached) {
			found = await roleTimeZone(target);
			// heal what the check detects, so later files on the suite DB do not inherit it
			if (found !== previous) await restoreRoleZone(target, previous);
		}
	} finally {
		driver.dispose();
	}
	// a beforeAll failure is reported by beforeAll itself; no TypeError masks it here
	if (reached) expect(found).toBe(previous); // zero residue: the role default is what this run found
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

describe('a leaked zone from a killed run is healed, never preserved (W8 review2 #8)', () => {
	test('planted leak: reset to none; a foreign setting is left alone', async () => {
		await sql.unsafe(`ALTER ${target.clause} SET TimeZone = '${LEAK_ZONE}'`, []);
		try {
			expect(await healLeakedZone(target)).toBe(true);
			expect(await roleTimeZone(target)).toBeUndefined();
			await sql.unsafe(`ALTER ${target.clause} SET TimeZone = 'UTC'`, []);
			expect(await healLeakedZone(target)).toBe(false);
			expect(await roleTimeZone(target)).toBe('TimeZone=UTC');
		} finally {
			await restoreRoleZone(target, previous);
		}
	});
});
