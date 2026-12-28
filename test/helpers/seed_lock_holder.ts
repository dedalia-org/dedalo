/**
 * A psql session holding a seed compile lock for a gate — with the engine's own
 * bounds (seed_build_lock.ts): its answer is read within a deadline and its end
 * always settles (unlock + `\q`, SIGKILL past the deadline).
 *
 * The key is the GATE'S OWN, never the compile's: the shards of a run share one
 * cluster and a real compile holds the real key for 20 s and more, so a gate on
 * that key waits for a sibling's compile, or has it refused.
 */

import { resolvePgBinary } from '../../src/core/install/pg_bin.ts';
import { connArgs, type DbConnDescriptor, pgClientEnv } from '../../src/core/install/pg_exec.ts';
import {
	endLockSession,
	LOCK_KEY_NAME,
	LOCK_READ_DEADLINE_MS,
	SEED_BUILD_LOCK_KEY,
	settleWithin,
} from '../../src/core/install/seed_build_lock.ts';

export interface SeedLockHolder {
	/** psql's answer to the lock call: `t` taken, `f` held by another session. */
	answer: string;
	release: () => Promise<void>;
}

/**
 * Try the lock `key` in a separate session: answers at once. No answer within
 * LOCK_READ_DEADLINE_MS ends the session and fails the gate.
 */
export async function holdSeedBuildLock(
	conn: DbConnDescriptor,
	key: string,
): Promise<SeedLockHolder> {
	if (!LOCK_KEY_NAME.test(key)) throw new Error(`bad lock key '${key}'`);
	if (key === SEED_BUILD_LOCK_KEY) {
		throw new Error(`'${key}' is the compile's own lock: a sibling shard contends for it`);
	}
	const holder = Bun.spawn(
		[resolvePgBinary('psql'), '--dbname=postgres', ...connArgs(conn), '-X', '-w', '-q', '-tA'],
		{ stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: pgClientEnv(conn) },
	);
	holder.stdin.write(`SELECT pg_try_advisory_lock(hashtext('${key}'));\n`);
	await holder.stdin.flush();
	const reader = holder.stdout.getReader();
	const release = () => endLockSession(holder);
	try {
		const { value } = await settleWithin(
			reader.read(),
			LOCK_READ_DEADLINE_MS,
			'the gate holder of the seed compile lock',
		);
		return { answer: new TextDecoder().decode(value).trim(), release };
	} catch (error) {
		await release();
		throw error;
	} finally {
		reader.releaseLock();
	}
}
