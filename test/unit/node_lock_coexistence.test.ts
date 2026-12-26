/**
 * The two advisory locks a tree or import write serializes on, seen from a
 * SECOND, independent database client — another engine process, or a maintenance
 * session that must wait for the engine: `acquireNodeLock` (one node) and
 * `acquireValueClaimLock` (one claimed value). Each is held by the engine's own
 * function and probed with the documented key (docs/core/system/db.md), so a key
 * that moves away from the documented one turns this red.
 */

import { afterAll, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { config } from '../../src/config/config.ts';
import { bunSqlTransportOptions, resolvePgTransport } from '../../src/config/pg_transport.ts';
import {
	acquireNodeLock,
	acquireValueClaimLock,
	withTransaction,
} from '../../src/core/db/postgres.ts';

/** The documented classes: node locks, value claims. */
const NODE = 17580009;
const VALUE_CLAIM = 17580010;

const { database, user, password } = config.db;
/** A second client over the engine's ONE transport rule (DB_SOCKET wins — C3-12). */
const other = new SQL({
	database,
	username: user,
	password: password || undefined,
	max: 1,
	...bunSqlTransportOptions(resolvePgTransport(config.db)),
});

afterAll(async () => {
	await other.end();
});

/** Can the other client take the lock now? (Taken and released at once when it can.) */
async function free(lockClass: number, key: string): Promise<boolean> {
	return other.begin(async (tx: SQL) => {
		const [row] = (await tx.unsafe(
			'SELECT pg_try_advisory_xact_lock($1::int, hashtext($2)) AS got',
			[lockClass, key],
		)) as { got: boolean }[];
		return row?.got === true;
	});
}

test.each([
	['node', NODE, 'zzcoexist1_9', () => acquireNodeLock('zzcoexist1', 9)],
	[
		'value claim',
		VALUE_CLAIM,
		'claim:zzcoexist1:zzcoexist2:x',
		() => acquireValueClaimLock('zzcoexist1', 'zzcoexist2', 'x'),
	],
] as const)(
	'an independent client is locked out of a held %s until COMMIT',
	async (_name, lockClass, key, acquire) => {
		expect(await free(lockClass, key)).toBe(true);
		await withTransaction(async () => {
			await acquire();
			expect(await free(lockClass, key), 'the engine holds it').toBe(false);
		});
		expect(await free(lockClass, key), 'released at COMMIT').toBe(true);
	},
);
