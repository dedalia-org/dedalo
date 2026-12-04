/**
 * A psql session holding the seed compile's cluster lock for a gate — with the
 * engine's own bounds (seed_build_lock.ts): its answer is read within a
 * deadline and its end always settles (unlock + `\q`, SIGKILL past the
 * deadline). The shards of a run share one cluster, so a holder that hangs
 * blocks every other shard's compile: it must fail loudly instead.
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
	/** psql's answer to the lock call (`t`/`f` for try; empty for a blocking take). */
	answer: string;
	release: () => Promise<void>;
}

/**
 * Take the lock in a separate session. `try` answers at once (`t`/`f`);
 * `wait` blocks until the lock is free — within LOCK_READ_DEADLINE_MS, or the
 * session is ended and the gate fails.
 */
export async function holdSeedBuildLock(
	conn: DbConnDescriptor,
	mode: 'try' | 'wait',
	/** A gate-scoped key (no sibling shard contends for it). Default: the compile's own key. */
	key: string = SEED_BUILD_LOCK_KEY,
): Promise<SeedLockHolder> {
	if (!LOCK_KEY_NAME.test(key)) throw new Error(`bad lock key '${key}'`);
	const holder = Bun.spawn(
		[resolvePgBinary('psql'), '--dbname=postgres', ...connArgs(conn), '-X', '-w', '-q', '-tA'],
		{ stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: pgClientEnv(conn) },
	);
	const call = mode === 'try' ? 'pg_try_advisory_lock' : 'pg_advisory_lock';
	holder.stdin.write(`SELECT ${call}(hashtext('${key}'));\n`);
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
