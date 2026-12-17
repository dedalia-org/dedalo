/**
 * RCD-19 sibling — A USERNAME IS UNIQUE WHEN WRITTEN (WC-2026-11-28-username-unique-on-save;
 * section_record/username_rule.ts, record_write.ts §3l).
 *
 * Login fails closed on a username two dd128 records hold (RCD-19), so before this
 * rule anyone allowed to edit SOME user record could lock a non-root account out by
 * renaming that record to its username through the save door. The chokepoint now
 * refuses a write that ADDS a dd132 value another dd128 record holds.
 *
 * WHAT IS MEASURED — outcomes:
 *   1. the save door (saveComponentData): the rename to a taken name is refused
 *      (`resource.conflict`), nothing written, no TM row — and the victim STILL LOGS
 *      IN (the lockout the finding names); root's name likewise; the control rename
 *      to a free name lands;
 *   2. THE CHOKEPOINT CENSUS, TOTAL BY DERIVATION: every `persist*` export of
 *      record_write.ts is driven with a taken name and refuses, the stored value
 *      byte-identical; plus the INSERT doors' birth judge (assertBirthLocatorTargetsLive);
 *   3. only ADDED values are judged: re-saving a record that is part of a collision
 *      AT REST (made raw, as a PHP-era install might hold) is not refused;
 *   4. RACE: two transactions claiming one new name on two records — the second
 *      WAITS for the first's COMMIT and is refused; exactly one holder results.
 *
 * Situation: scratch dd128 records inserted on the marked suite database (dd128/dd132
 * are seed-shipped, no `test` twin), usernames `rcdu19s_*` unique per run, swept after.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import * as recordWrite from '../../src/core/section_record/record_write.ts';
import { login } from '../../src/core/security/auth.ts';
import {
	buildAccountThrottleKey,
	buildSourceThrottleKey,
	buildThrottleKey,
	clearAttempts,
} from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const RUN = `${process.pid}_${Date.now() % 100_000}`;
const USERS = 'dd128';
const TABLE = 'matrix_users';
const NAME = 'dd132';
const PASSWORD = 'Rcd19s-Conforming-Passw0rd!';
const IP = '198.51.100.132';
const DERIVED = { actor: -1 };

const ownedIds: number[] = [];
const usernames: string[] = [];
let hash = '';

function newUsername(tag: string): string {
	const name = `rcdu19s_${tag}_${RUN}`;
	usernames.push(name);
	return name;
}

const nameItems = (value: string) => [{ id: 1, lang: 'lg-nolan', value }];
const namePath = (value: string) => [
	{ column: 'string' as const, key: NAME, value: nameItems(value) },
];

/** A scratch active user (raw insert: the situation, not the door under test). */
async function scratchUser(username: string): Promise<number> {
	const id = await insertMatrixRecordWithCounter(TABLE, USERS, {
		string: {
			[NAME]: nameItems(username),
			dd133: [{ id: 1, lang: 'lg-nolan', value: hash }],
		},
		relation: {
			dd131: [
				{ id: 1, type: 'dd151', section_id: 1, section_tipo: 'dd64', from_component_tipo: 'dd131' },
			],
		},
		data: { label: username, section_tipo: USERS, created_by_user_id: -1 },
	});
	ownedIds.push(id);
	return id;
}

async function storedNames(id: number): Promise<string> {
	const rows = (await sql.unsafe(
		`SELECT string->'dd132' AS v FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`,
		[id],
	)) as { v: unknown }[];
	expect(rows).toHaveLength(1);
	return JSON.stringify(rows[0]?.v ?? null);
}

async function tmNameRows(id: number): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM matrix_time_machine
		  WHERE section_tipo = 'dd128' AND section_id = $1 AND tipo = 'dd132'`,
		[id],
	)) as { n: number }[];
	return Number(rows[0]?.n ?? 0);
}

/** `run` must throw the username refusal (resource.conflict naming the name). */
async function expectTaken(
	label: string,
	run: () => Promise<unknown>,
	name: string,
): Promise<void> {
	let caught: unknown = null;
	try {
		await run();
	} catch (error) {
		caught = error;
	}
	expect([label, isDedaloError(caught) ? caught.code : String(caught)]).toEqual([
		label,
		'resource.conflict',
	]);
	expect([label, (caught as { publicMessage?: string }).publicMessage ?? '']).toEqual([
		label,
		`The username '${name}' is already used by another account: choose another one`,
	]);
}

beforeAll(async () => {
	await assertTestDatabase('username_unique_save_native');
	hash = await Bun.password.hash(PASSWORD, 'argon2id');
}, 60_000);

afterEach(() => {
	for (const name of usernames) {
		clearAttempts(buildThrottleKey('login', name, IP));
		clearAttempts(buildAccountThrottleKey('login', name));
	}
	clearAttempts(buildSourceThrottleKey('login', IP));
});

afterAll(async () => {
	for (const id of ownedIds) {
		await sql.unsafe(`DELETE FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`, [
			id,
		]);
		await sql.unsafe(
			`DELETE FROM matrix_time_machine WHERE section_tipo = 'dd128' AND section_id = $1`,
			[id],
		);
	}
	await sql.unsafe(
		`DELETE FROM matrix_activity WHERE section_tipo = 'dd542'
		   AND (misc->'dd551'->0->'value'->>'username' = ANY($1::text[])
		     OR (misc->'dd551'->0->'value'->>'section_tipo' = 'dd128'
		         AND (misc->'dd551'->0->'value'->>'section_id')::int = ANY($2::int[])))`,
		[usernames, ownedIds],
	);
});

const saveName = (sectionId: number, value: string) =>
	saveComponentData({
		componentTipo: NAME,
		sectionTipo: USERS,
		sectionId,
		lang: 'lg-nolan',
		changedData: [{ action: 'set_data', value: [{ id: 1, value }] }] as never,
		userId: -1,
	});

describe('1. the save door refuses a rename onto a taken username', () => {
	test('refused, nothing written, no TM row, the victim still logs in; control lands', async () => {
		const victimName = newUsername('victim');
		const victim = await scratchUser(victimName);
		const editor = await scratchUser(newUsername('renamed'));
		const before = await storedNames(editor);

		await expectTaken('saveComponentData', () => saveName(editor, victimName), victimName);
		expect(await storedNames(editor)).toBe(before);
		expect(await tmNameRows(editor)).toBe(0);
		// THE LOCKOUT the finding names: the victim's name still answers the victim.
		const result = await login(victimName, PASSWORD, IP);
		expect(result.ok).toBe(true);
		expect(result.userId).toBe(victim);

		// control: a free name lands through the same door
		const free = newUsername('free');
		await saveName(editor, free);
		expect(await storedNames(editor)).toContain(free);
		expect(await tmNameRows(editor)).toBeGreaterThan(0);
	}, 60_000);

	test("ROOT's username is taken too", async () => {
		const rows = (await sql.unsafe(
			`SELECT string->'dd132'->0->>'value' AS name FROM matrix_users
			  WHERE section_tipo = 'dd128' AND section_id = -1`,
		)) as { name: string | null }[];
		const rootName = rows[0]?.name;
		expect(typeof rootName).toBe('string');
		const editor = await scratchUser(newUsername('rootsquat'));
		await expectTaken(
			'saveComponentData root',
			() => saveName(editor, rootName as string),
			rootName as string,
		);
	}, 60_000);
});

describe('2. every chokepoint entry refuses a taken username', () => {
	let victimName = '';
	let target = { table: TABLE, sectionTipo: USERS, sectionId: 0 };

	beforeAll(async () => {
		victimName = newUsername('census');
		await scratchUser(victimName);
		target = { ...target, sectionId: await scratchUser(newUsername('censusowner')) };
	});

	const PROBES: Record<string, (() => Promise<unknown>) | { reason: string }> = {
		persistRecordKeys: () =>
			recordWrite.persistRecordKeys(target, namePath(victimName), false, DERIVED),
		persistRestoredKeys: () =>
			recordWrite.persistRestoredKeys(target, namePath(victimName), false, DERIVED),
		persistRelationRemovalKeys: () =>
			recordWrite.persistRelationRemovalKeys(target, namePath(victimName), false, DERIVED),
		persistObserverMirrorKeys: () =>
			recordWrite.persistObserverMirrorKeys(target, namePath(victimName), false, DERIVED),
		persistRefreshedMirrorKeys: () =>
			recordWrite.persistRefreshedMirrorKeys(target, namePath(victimName), false, DERIVED),
		persistObserverResaveKeys: () =>
			recordWrite.persistObserverResaveKeys(target, namePath(victimName), false, DERIVED),
		persistAppendedKeyItems: () =>
			recordWrite.persistAppendedKeyItems(
				target,
				'string',
				NAME,
				[{ id: 2, lang: 'lg-nolan', value: victimName }],
				false,
				DERIVED,
			),
		persistRecordColumns: async () => {
			const rows = (await sql.unsafe(
				`SELECT string FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`,
				[target.sectionId],
			)) as { string: Record<string, unknown> }[];
			return recordWrite.persistRecordColumns(
				target,
				{ string: { ...(rows[0]?.string ?? {}), [NAME]: nameItems(victimName) } },
				false,
				DERIVED,
			);
		},
		persistRecordBirth: async () => {
			// a birth writes only where no row stands: a freshly allocated, emptied address
			const id = await scratchUser(newUsername('birth'));
			await sql.unsafe(
				`DELETE FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`,
				[id],
			);
			const born = { table: TABLE, sectionTipo: USERS, sectionId: id };
			try {
				await recordWrite.persistRecordBirth(
					born,
					{ string: { [NAME]: nameItems(victimName) } },
					false,
					DERIVED,
				);
			} finally {
				const left = (await sql.unsafe(
					`SELECT count(*)::int AS n FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`,
					[id],
				)) as { n: number }[];
				expect(Number(left[0]?.n)).toBe(0);
			}
		},
		persistModifiedStamp: {
			reason: 'writes the dd197/dd201 stamps only; it takes no key and no value.',
		},
	};

	test('the census is TOTAL: every persist* export has a probe', () => {
		const entries = Object.keys(recordWrite)
			.filter((name) => name.startsWith('persist'))
			.sort();
		expect(entries.length).toBeGreaterThan(5);
		expect(Object.keys(PROBES).sort()).toEqual(entries);
	});

	for (const [entry, probe] of Object.entries(PROBES)) {
		if (typeof probe !== 'function') continue;
		test(`${entry} refuses, the stored value unchanged`, async () => {
			const before = await storedNames(target.sectionId);
			await expectTaken(entry, probe, victimName);
			expect(await storedNames(target.sectionId)).toBe(before);
		}, 60_000);
	}

	test('the INSERT doors’ birth judge (assertBirthLocatorTargetsLive) refuses; a free name passes', async () => {
		const born = await scratchUser(newUsername('insertdoor'));
		const birth = { table: TABLE, sectionTipo: USERS, sectionId: born };
		await expectTaken(
			'assertBirthLocatorTargetsLive',
			() =>
				withTransaction(() =>
					recordWrite.assertBirthLocatorTargetsLive(
						birth,
						{ string: { [NAME]: nameItems(victimName) } },
						'createSectionRecord',
					),
				),
			victimName,
		);
		await withTransaction(() =>
			recordWrite.assertBirthLocatorTargetsLive(
				birth,
				{ string: { [NAME]: nameItems(newUsername('insertfree')) } },
				'createSectionRecord',
			),
		);
	}, 60_000);
});

describe('3. only ADDED values are judged', () => {
	test('re-saving a record of a collision AT REST is not refused; adding a taken second value is', async () => {
		const shared = newUsername('atrest');
		await scratchUser(shared);
		const twin = await scratchUser(shared); // raw: the at-rest collision
		const target = { table: TABLE, sectionTipo: USERS, sectionId: twin };
		await recordWrite.persistRecordKeys(target, namePath(shared), false, DERIVED);
		expect(await storedNames(twin)).toContain(shared);

		const other = newUsername('atrest_other');
		await scratchUser(other);
		await expectTaken(
			'second value',
			() =>
				recordWrite.persistRecordKeys(
					target,
					[
						{
							column: 'string',
							key: NAME,
							value: [...nameItems(shared), { id: 2, lang: 'lg-nolan', value: other }],
						},
					],
					false,
					DERIVED,
				),
			other,
		);
	}, 60_000);
});

describe('4. two concurrent claims of one new name serialise', () => {
	test('the second waits for the first COMMIT and is refused', async () => {
		const first = await scratchUser(newUsername('race_a'));
		const second = await scratchUser(newUsername('race_b'));
		const contested = newUsername('race_name');

		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let claimed: () => void = () => {};
		const firstClaimed = new Promise<void>((resolve) => {
			claimed = resolve;
		});
		const firstTx = withTransaction(async () => {
			await recordWrite.persistRecordKeys(
				{ table: TABLE, sectionTipo: USERS, sectionId: first },
				namePath(contested),
				false,
				DERIVED,
			);
			claimed();
			await held; // COMMIT withheld
		});
		await firstClaimed;
		let secondSettled = false;
		const secondTx = recordWrite
			.persistRecordKeys(
				{ table: TABLE, sectionTipo: USERS, sectionId: second },
				namePath(contested),
				false,
				DERIVED,
			)
			.finally(() => {
				secondSettled = true;
			});
		let waited = false;
		try {
			await Bun.sleep(400);
			waited = !secondSettled; // waiting on the claim lock
		} finally {
			release(); // never leave the first transaction open (afterAll would hang on it)
			await firstTx;
		}
		expect(waited).toBe(true);
		await expectTaken('second claimant', () => secondTx, contested);

		const holders = (await sql.unsafe(
			`SELECT section_id FROM matrix_users WHERE section_tipo = 'dd128'
			   AND string->'dd132' @> $1::text::jsonb ORDER BY section_id`,
			[JSON.stringify([{ value: contested }])],
		)) as { section_id: number }[];
		expect(holders.map((row) => Number(row.section_id))).toEqual([first]);
	}, 60_000);
});
