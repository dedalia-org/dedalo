/**
 * A TIME MACHINE WHOLE-RECORD RESTORE OF ROOT KEEPS ROOT'S PASSWORD (S07-Q7 —
 * owner ruling 2026-11-27, WC-2026-11-27-root-account-operator).
 *
 * Before: a whole-record restore of the root user record (dd128/-1) whose
 * snapshot carried a password (dd133) different from the stored one was refused
 * WHOLE (`record.root_password_write_refused`) — every other field of the
 * snapshot was lost with it. The ruling: strip dd133 from the restore and restore
 * every other field. The password is judged against the LIVE row under its lock
 * (section_record/record_write.ts persistRecordColumns, `keepRootPassword`), so a
 * concurrent operator reset cannot be undone by a racing restore.
 *
 * WHAT IS MEASURED — outcomes:
 *   1. apply_value (section) as root and restoreSection directly: ok, the other
 *      field restored, dd133 byte-identical to live.
 *   2. a snapshot WITHOUT a dd133 key keeps live dd133 (not removed).
 *   3. a snapshot whose dd133 equals live: control, nothing kept.
 *   4. the bare chokepoint without the flag still refuses (the strip is scoped).
 *   5. a NON-root account's whole-record restore writes the snapshot's dd133.
 *   6. a component-level apply_value of root's dd133 alone is still refused.
 *   7. the RECOVER SECTION activity row names kept_keys ['dd133'] and the answer
 *      carries the notice `record.root_password_kept`.
 *
 * SITUATION. The engine writes no Time Machine rows for a non-positive id
 * (db/time_machine.ts isTmAuditedAddress), so the whole-record row is planted
 * raw here — the shape a migrated / pre-existing history row has — and deleted
 * in afterAll; root's columns are captured first and put back verbatim.
 */
// Generic `test` TLD law (AGENTS.md): dd128/dd133/dd452 are seed-shipped (every
// installation has them) and have no `test` twin; the scratch account is created
// here and deleted in afterAll.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import {
	deleteMatrixRecord,
	insertMatrixRecordWithCounter,
} from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { persistRecordColumns } from '../../src/core/section_record/record_write.ts';
import { ARGON2_OPTIONS } from '../../src/core/security/argon2_params.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import type { ToolActionContext } from '../../src/core/tools/module.ts';
import {
	restoreSection,
	toolTimeMachineApplyValue,
} from '../../tools/tool_time_machine/server/tool_time_machine.ts';

const USERS_TABLE = 'matrix_users';
const USERS = 'dd128';
const PASSWORD = 'dd133';
const FULL_NAME = 'dd452';
const ROOT_ID = -1;
const RUN_TAG = `roottm_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const FOREIGN_HASH =
	'$argon2id$v=19$m=65536,t=3,p=1$c2NyYXRjaHNhbHRzY3JhdGNo$3q2+7wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const FOREIGN_ITEMS = [{ id: 1, lang: 'lg-nolan', value: FOREIGN_HASH }];
const NAME_ITEMS = [{ id: 1, lang: 'lg-nolan', value: `Restored-${RUN_TAG}` }];
const ROW_COLUMNS = [
	'data',
	'relation',
	'string',
	'date',
	'iri',
	'geo',
	'number',
	'media',
	'misc',
	'relation_search',
	'meta',
] as const;

let originalRoot: Record<string, unknown> | null = null;
let tmWatermark = 0;
let activityWatermark = 0;
let scratchUserId = 0;
let superuser: Principal;
const plantedTmIds: number[] = [];

async function rootRow(): Promise<Record<string, unknown>> {
	const rows = (await sql.unsafe(
		`SELECT ${ROW_COLUMNS.join(', ')} FROM matrix_users WHERE section_tipo = $1 AND section_id = $2`,
		[USERS, ROOT_ID],
	)) as Record<string, unknown>[];
	expect(rows.length, 'the suite database holds the root record').toBe(1);
	return rows[0] ?? {};
}

async function putRootRowBack(row: Record<string, unknown>): Promise<void> {
	await assertTestDatabase('root_tm_restore_strip_password_native');
	const sets = ROW_COLUMNS.map((column, index) => `${column} = $${index + 3}::text::jsonb`);
	await sql.unsafe(
		`UPDATE matrix_users SET ${sets.join(', ')} WHERE section_tipo = $1 AND section_id = $2`,
		[
			USERS,
			ROOT_ID,
			...ROW_COLUMNS.map((column) => (row[column] == null ? null : JSON.stringify(row[column]))),
		],
	);
}

async function stringOf(sectionId: number): Promise<Record<string, unknown>> {
	const rows = (await sql.unsafe(
		'SELECT string FROM matrix_users WHERE section_tipo = $1 AND section_id = $2',
		[USERS, sectionId],
	)) as { string: Record<string, unknown> | null }[];
	return rows[0]?.string ?? {};
}

/** Plant a whole-record TM row for `sectionId` whose `string` is `string`. */
async function plantSnapshot(sectionId: number, string: Record<string, unknown>): Promise<number> {
	await assertTestDatabase('root_tm_restore_strip_password_native');
	const live = await readMatrixRecord(USERS_TABLE, USERS, sectionId);
	if (live === null) throw new Error(`no ${USERS}/${sectionId}`);
	const snapshot = { ...structuredClone(live.columns), string };
	const rows = (await sql.unsafe(
		`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
		 VALUES ($1, $2, $2, 'lg-nolan', '2026-07-01 10:00:00', -1, $3::text::jsonb) RETURNING id`,
		[sectionId, USERS, JSON.stringify(snapshot)],
	)) as { id: number }[];
	const id = Number(rows[0]?.id);
	plantedTmIds.push(id);
	return id;
}

function applyValue(principal: Principal, sectionId: number, tipo: string, matrixId: number) {
	return toolTimeMachineApplyValue({
		principal,
		userId: principal.userId,
		options: {
			section_tipo: USERS,
			section_id: sectionId,
			tipo,
			lang: 'lg-nolan',
			matrix_id: matrixId,
		},
		background: false,
	} as unknown as ToolActionContext);
}

async function recoverActivity(): Promise<Record<string, unknown>[]> {
	const rows = (await sql.unsafe(
		`SELECT misc->'dd551'->0->'value' AS data FROM matrix_activity
		  WHERE section_tipo = 'dd542' AND section_id > $1
		    AND string->'dd546'->0->>'value' = $2
		  ORDER BY section_id`,
		[activityWatermark, USERS],
	)) as { data: Record<string, unknown> }[];
	return rows.map((row) => row.data);
}

beforeAll(async () => {
	await assertTestDatabase('root_tm_restore_strip_password_native');
	tmWatermark = Number(
		(
			(await sql.unsafe('SELECT COALESCE(max(id), 0) AS id FROM matrix_time_machine')) as {
				id: unknown;
			}[]
		)[0]?.id,
	);
	activityWatermark = Number(
		(
			(await sql.unsafe(
				"SELECT COALESCE(max(section_id), 0) AS id FROM matrix_activity WHERE section_tipo = 'dd542'",
			)) as { id: unknown }[]
		)[0]?.id,
	);
	originalRoot = structuredClone(await rootRow());
	// Root's credential is BUILT (the seed ships root passwordless): a live hash the
	// foreign snapshot differs from.
	await sql.unsafe(
		`UPDATE matrix_users SET string = jsonb_set(COALESCE(string, '{}'::jsonb), '{dd133}', $3::text::jsonb, true)
		  WHERE section_tipo = $1 AND section_id = $2`,
		[
			USERS,
			ROOT_ID,
			JSON.stringify([
				{
					id: 1,
					lang: 'lg-nolan',
					value: await Bun.password.hash(`root-${RUN_TAG}`, ARGON2_OPTIONS),
				},
			]),
		],
	);
	scratchUserId = await insertMatrixRecordWithCounter(USERS_TABLE, USERS, {
		string: {
			dd132: [{ id: 1, lang: 'lg-nolan', value: RUN_TAG }],
			[PASSWORD]: [
				{ id: 1, lang: 'lg-nolan', value: await Bun.password.hash(`u-${RUN_TAG}`, ARGON2_OPTIONS) },
			],
		},
		data: { label: RUN_TAG, section_tipo: USERS, created_by_user_id: ROOT_ID },
	});
	clearPermissionsCache();
	clearPrincipalCache();
	superuser = await resolvePrincipal(ROOT_ID);
}, 60000);

afterAll(async () => {
	if (originalRoot !== null) await putRootRowBack(originalRoot);
	if (scratchUserId > 0) {
		await deleteMatrixRecord(USERS_TABLE, USERS, scratchUserId);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[USERS, scratchUserId],
		);
	}
	await sql.unsafe(
		'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2 AND id > $3',
		[USERS, ROOT_ID, tmWatermark],
	);
	await sql.unsafe(
		`DELETE FROM matrix_activity WHERE section_tipo = 'dd542' AND section_id > $1
		    AND string->'dd546'->0->>'value' = $2`,
		[activityWatermark, USERS],
	);
	clearPermissionsCache();
	clearPrincipalCache();
});

describe('a whole-record restore of root strips the password and restores the rest', () => {
	test('apply_value (section) as root: ok, the name restored, the password kept from live, the notice carried', async () => {
		const liveBefore = await stringOf(ROOT_ID);
		const tmId = await plantSnapshot(ROOT_ID, {
			...liveBefore,
			[PASSWORD]: FOREIGN_ITEMS,
			[FULL_NAME]: NAME_ITEMS,
		});
		const response = (await applyValue(superuser, ROOT_ID, USERS, tmId)) as {
			ok: boolean;
			notices?: { code: string }[];
		};
		expect(response.ok).toBe(true);
		expect(response.notices?.map((notice) => notice.code)).toEqual(['record.root_password_kept']);
		const after = await stringOf(ROOT_ID);
		expect(after[FULL_NAME]).toEqual(NAME_ITEMS);
		expect(JSON.stringify(after[PASSWORD])).toBe(JSON.stringify(liveBefore[PASSWORD]));
		// The audit names what was kept — and never a credential.
		const recover = (await recoverActivity()).filter(
			(data) => data.msg === 'Recovered section record from time machine',
		);
		expect(recover.length).toBe(1);
		expect(recover[0]?.kept_keys).toEqual([PASSWORD]);
		expect(JSON.stringify(recover)).not.toContain('$argon2');
	}, 60000);

	test('restoreSection directly: the same strip (the door is the chokepoint flag, not the handler)', async () => {
		const liveBefore = await stringOf(ROOT_ID);
		const name = [{ id: 1, lang: 'lg-nolan', value: `Direct-${RUN_TAG}` }];
		const tmId = await plantSnapshot(ROOT_ID, {
			...liveBefore,
			[PASSWORD]: FOREIGN_ITEMS,
			[FULL_NAME]: name,
		});
		const snapshot = (
			(await sql.unsafe('SELECT data FROM matrix_time_machine WHERE id = $1', [tmId])) as {
				data: unknown;
			}[]
		)[0]?.data;
		const outcome = await restoreSection(snapshot, tmId, USERS, ROOT_ID, ROOT_ID, {
			judgedBy: 'caller',
		});
		expect(outcome.keptKeys).toEqual([PASSWORD]);
		const after = await stringOf(ROOT_ID);
		expect(after[FULL_NAME]).toEqual(name);
		expect(JSON.stringify(after[PASSWORD])).toBe(JSON.stringify(liveBefore[PASSWORD]));
	}, 60000);

	test('a snapshot WITHOUT a password key keeps live’s (it is not removed)', async () => {
		const liveBefore = await stringOf(ROOT_ID);
		const { [PASSWORD]: _dropped, ...withoutPassword } = liveBefore;
		const tmId = await plantSnapshot(ROOT_ID, withoutPassword);
		const response = (await applyValue(superuser, ROOT_ID, USERS, tmId)) as { ok: boolean };
		expect(response.ok).toBe(true);
		expect(JSON.stringify((await stringOf(ROOT_ID))[PASSWORD])).toBe(
			JSON.stringify(liveBefore[PASSWORD]),
		);
	}, 60000);

	test('CONTROL: a snapshot whose password equals live keeps nothing (no notice)', async () => {
		const liveBefore = await stringOf(ROOT_ID);
		const tmId = await plantSnapshot(ROOT_ID, { ...liveBefore, [FULL_NAME]: NAME_ITEMS });
		const response = (await applyValue(superuser, ROOT_ID, USERS, tmId)) as {
			ok: boolean;
			notices?: unknown[];
		};
		expect(response.ok).toBe(true);
		expect(response.notices ?? []).toEqual([]);
		expect(JSON.stringify((await stringOf(ROOT_ID))[PASSWORD])).toBe(
			JSON.stringify(liveBefore[PASSWORD]),
		);
	}, 60000);

	test('the bare chokepoint WITHOUT the flag still refuses (the strip is the restore’s, not a general hole)', async () => {
		const liveBefore = await stringOf(ROOT_ID);
		let thrown: unknown = null;
		try {
			await persistRecordColumns(
				{ table: USERS_TABLE, sectionTipo: USERS, sectionId: ROOT_ID },
				{ string: { ...liveBefore, [PASSWORD]: FOREIGN_ITEMS } },
				false,
				{ actor: ROOT_ID },
			);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(DedaloError);
		expect((thrown as DedaloError).code).toBe('record.root_password_write_refused');
		expect(JSON.stringify((await stringOf(ROOT_ID))[PASSWORD])).toBe(
			JSON.stringify(liveBefore[PASSWORD]),
		);
	}, 60000);

	test('CONTROL: a NON-root account’s whole-record restore writes the snapshot’s password', async () => {
		const liveBefore = await stringOf(scratchUserId);
		const tmId = await plantSnapshot(scratchUserId, { ...liveBefore, [PASSWORD]: FOREIGN_ITEMS });
		const response = (await applyValue(superuser, scratchUserId, USERS, tmId)) as {
			ok: boolean;
			notices?: unknown[];
		};
		expect(response.ok).toBe(true);
		expect(response.notices ?? []).toEqual([]);
		expect((await stringOf(scratchUserId))[PASSWORD]).toEqual(FOREIGN_ITEMS);
	}, 60000);

	test('a COMPONENT-level restore of root’s password alone is still refused', async () => {
		const liveBefore = await stringOf(ROOT_ID);
		const rows = (await sql.unsafe(
			`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
			 VALUES ($1, $2, $3, 'lg-nolan', '2026-07-01 10:00:00', -1, $4::text::jsonb) RETURNING id`,
			[ROOT_ID, USERS, PASSWORD, JSON.stringify(FOREIGN_ITEMS)],
		)) as { id: number }[];
		const tmId = Number(rows[0]?.id);
		plantedTmIds.push(tmId);
		let thrown: unknown = null;
		try {
			await applyValue(superuser, ROOT_ID, PASSWORD, tmId);
		} catch (error) {
			thrown = error;
		}
		// Root's own level on (dd128, dd133) is 1 (S07-Q1): the TM component door asks
		// level 2, so it refuses BEFORE the chokepoint — perm.denied, not
		// record.root_password_write_refused (the bare-chokepoint test above pins that one).
		expect(thrown).toBeInstanceOf(DedaloError);
		expect((thrown as DedaloError).code).toBe('perm.denied');
		expect(JSON.stringify((await stringOf(ROOT_ID))[PASSWORD])).toBe(
			JSON.stringify(liveBefore[PASSWORD]),
		);
	}, 60000);

	test('a NON-root caller cannot whole-record-restore root even when only the password differs (nothing else changes, so no component door is asked)', async () => {
		// After `bun run root:password` (no modified stamps written), root's latest
		// snapshot equals live except dd133. The kept password leaves ZERO changed
		// keys — the restore must still be refused for anyone but root itself: it
		// would stamp the caller's modified-by on root and end every root session.
		const before = await rootRow();
		const tmId = await plantSnapshot(ROOT_ID, {
			...(await stringOf(ROOT_ID)),
			[PASSWORD]: FOREIGN_ITEMS,
		});
		clearPermissionsCache();
		clearPrincipalCache();
		const outsider = await resolvePrincipal(scratchUserId);
		let thrown: unknown = null;
		try {
			await applyValue(outsider, ROOT_ID, USERS, tmId);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(DedaloError);
		expect((thrown as DedaloError).code).toBe('perm.out_of_scope');
		const after = await rootRow();
		expect(JSON.stringify(after.relation)).toBe(JSON.stringify(before.relation));
		expect(JSON.stringify(after.date)).toBe(JSON.stringify(before.date));
		expect(JSON.stringify(after.string)).toBe(JSON.stringify(before.string));
	}, 60000);
});
