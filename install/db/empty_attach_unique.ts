/**
 * EMPTY + ATTACH UNIQUE — a declared UNIQUE constraint reaches an updated
 * install by EMPTYING the table first (RCZ-080, owner rulings 2026-12-17).
 *
 * WHY EMPTY. `matrix_activity_diffusion` (the dd1758 diffusion ledger) shipped
 * without the `UNIQUE (section_id, section_tipo)` every other matrix table
 * carries, so an install may hold duplicate addresses. Its rows are TS-era data
 * (v7 is beta, no production install runs it, and only PHP-era data is owed
 * compatibility), so the owner's ruling is to start fresh: "We are in beta, and
 * no production installations are working with this, so, we can delete all and
 * start fresh." No dedupe policy, no per-row log.
 *
 * WHAT IT DOES, idempotent:
 *   - the constraint already exists (a fresh install's seed ships it, or a
 *     finished run) → `already_attached`, nothing touched; a constraint of that
 *     name with ANOTHER definition is refused loudly;
 *   - else ONE transaction, its lock wait bounded by SWAP_LOCK_TIMEOUT and
 *     retried (id_widening's bound): count the rows, TRUNCATE the table, drop a
 *     leftover index of the constraint's name (an earlier attach that never
 *     finished), `ADD CONSTRAINT <constraint> UNIQUE (<columns>)` — on an empty
 *     table the index build is immediate, and the result is byte-identical to
 *     the seed's. The count removed is returned; the runner logs it.
 *
 * WHO RUNS IT: the online runner (migrate.ts), for a
 * `SELECT dedalo_empty_and_attach_unique('<table>', '<constraint>')` directive
 * (online_migration.ts — closed to EMPTY_ATTACH_UNIQUE_TARGETS, which also names
 * the columns). The seed compiler asserts the seed already declares it
 * (seed_build.ts); a fresh install answers `already_attached`.
 *
 * Gate: test/unit/empty_attach_unique_native.test.ts; seed_equals_migrated_native
 * (road A attaches it on the previous release's seed).
 */
import type { sql as SqlClient } from '../../src/core/db/postgres.ts';
import { inTransaction, SWAP_LOCK_TIMEOUT, withLockRetry } from './id_widening.ts';

type Reserved = typeof SqlClient;

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/** The constraint to attach, and the columns it makes unique. */
export interface EmptyAttachTarget {
	table: string;
	constraint: string;
	columns: readonly string[];
}

export interface EmptyAttachOutcome {
	state: 'already_attached' | 'attached';
	/** Rows the table held when it was emptied. */
	removed: number;
}

/** Empty `target.table` and attach the constraint (see the header). Idempotent. */
export async function emptyAndAttachUnique(
	reserved: Reserved,
	target: EmptyAttachTarget,
): Promise<EmptyAttachOutcome> {
	assertIdentifiers(target);
	if (await constraintPresent(reserved, target)) return { state: 'already_attached', removed: 0 };
	const removed = await withLockRetry(
		() => inTransaction(reserved, (tx) => emptyAndAttach(tx, target)),
		`empty + attach ${target.constraint}`,
	);
	return { state: 'attached', removed };
}

/** The one transaction: count, TRUNCATE, drop a leftover index, ADD CONSTRAINT. */
async function emptyAndAttach(tx: Reserved, target: EmptyAttachTarget): Promise<number> {
	await tx.unsafe(`SET LOCAL lock_timeout = '${SWAP_LOCK_TIMEOUT}'`, []);
	await tx.unsafe(`LOCK TABLE "${target.table}" IN ACCESS EXCLUSIVE MODE`, []);
	const [counted] = (await tx.unsafe(
		`SELECT count(*)::bigint::text AS n FROM "${target.table}"`,
		[],
	)) as {
		n: string;
	}[];
	await tx.unsafe(`TRUNCATE "${target.table}"`, []);
	await tx.unsafe(`DROP INDEX IF EXISTS "${target.constraint}"`, []);
	const columns = target.columns.map((column) => `"${column}"`).join(', ');
	await tx.unsafe(
		`ALTER TABLE "${target.table}" ADD CONSTRAINT "${target.constraint}" UNIQUE (${columns})`,
		[],
	);
	return Number(counted?.n ?? 0);
}

/** Present with the expected definition → true; absent → false; another definition → refused. */
async function constraintPresent(reserved: Reserved, target: EmptyAttachTarget): Promise<boolean> {
	const rows = (await reserved.unsafe(
		`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
		  WHERE conrelid = to_regclass($1) AND conname = $2`,
		[`public.${target.table}`, target.constraint],
	)) as { def: string }[];
	if (rows.length === 0) return false;
	const expected = `UNIQUE (${target.columns.join(', ')})`;
	if (rows[0]?.def !== expected) {
		throw new Error(
			`attach ${target.constraint}: a constraint of that name exists as '${rows[0]?.def}', not '${expected}'`,
		);
	}
	return true;
}

function assertIdentifiers(target: EmptyAttachTarget): void {
	for (const name of [target.table, target.constraint, ...target.columns]) {
		if (!IDENTIFIER.test(name)) throw new Error(`empty + attach unique: bad identifier '${name}'`);
	}
	if (target.columns.length === 0) throw new Error('empty + attach unique: no column');
}
